// ADR-0031 Steward sandbox security & postMessage bridge unit tests:
// - HMAC signing (<= 15m TTL clamp, tamper/expiry rejection, domain separation)
// - Bounded `./assets/<relKey>` rewriting (`allowedRelKeys`, boundary safety, single importKey)
// - `<meta http-equiv="refresh">` stripping, last-`</body>` bridge injection, fail-closed `targetOrigin`
// - UTF-8 byte-length cap alignment between bridge script and parent validator
import { describe, expect, it } from "vitest";
import {
  buildArtifactFrameCsp,
  buildArtifactFrameHeaders,
  buildFrozenDecisionBridgeScript,
  mintSignedArtifactFrameUrl,
  renderSandboxedArtifactFrameHtml,
  validateParentArtifactMessage,
  verifyArtifactAssetSignature,
  verifyArtifactFrameSignature,
} from "../src/artifact-sandbox.ts";

describe("ADR-0031 sandbox signing, CSP, HTML hardening, and postMessage bridge validation", () => {
  it("mints <=15m signed frame URLs, rejects tampering and expiry, enforces strict CSP, and restricts asset signing to allowedRelKeys", async () => {
    const secret = "test-deployment-key-secret-value";
    const now = 1_700_000_000_000;
    const signed = await mintSignedArtifactFrameUrl({
      secret,
      origin: "https://otto.example.test",
      artifactId: "art_01JTESTARTIFACT001",
      nowMs: now,
      ttlMs: 60 * 60_000, // clamped to 15 min
    });
    expect(signed.expiresAt - now).toBe(15 * 60_000);

    const parsed = new URL(signed.url);
    expect(parsed.pathname).toBe("/artifact-frame/art_01JTESTARTIFACT001");
    const exp = parsed.searchParams.get("exp");
    const sig = parsed.searchParams.get("sig");

    expect(await verifyArtifactFrameSignature([secret], "art_01JTESTARTIFACT001", exp, sig, now + 1000)).not.toBeNull();
    expect(await verifyArtifactFrameSignature([secret], "art_01JTESTARTIFACT001", exp, sig, signed.expiresAt + 1)).toBeNull();
    expect(await verifyArtifactFrameSignature([secret], "art_01JOTHERARTIFACT002", exp, sig, now + 1000)).toBeNull();

    // Hostile HTML with:
    // - 30 fake ./assets/fake-N.png placeholders (must NOT be signed when allowedRelKeys is provided)
    // - ../assets/shot-1.png and ./assets/shot-1.png.bak (must NOT be corrupted)
    // - <meta http-equiv="refresh"> (must be stripped)
    // - a fake "</body>" literal inside an inline script before the real closing </body>
    const fakePlaceholders = Array.from({ length: 30 }, (_, i) => `<img src="./assets/fake-${i}.png" />`).join("");
    const hostileHtml = [
      '<html><head><meta http-equiv="refresh" content="0;url=https://evil.example"></head><body>',
      '<img src="./assets/shot-1.png" />',
      '<img src="../assets/shot-1.png" />',
      '<img src="./assets/shot-1.png.bak" />',
      fakePlaceholders,
      '<script>var x = "</body>";</script>',
      '<button data-otto-option="opt_a">A</button>',
      "</body></html>",
    ].join("\n");

    const rendered = await renderSandboxedArtifactFrameHtml({
      html: hostileHtml,
      kind: "html_decision",
      artifactId: "art_01JTESTARTIFACT001",
      origin: "https://otto.example.test",
      exp: signed.expiresAt,
      signingSecret: secret,
      allowedRelKeys: ["shot-1.png"],
    });

    // Only stored shot-1.png gets rewritten & signed.
    expect(rendered).toContain("https://otto.example.test/artifact-asset/art_01JTESTARTIFACT001/shot-1.png?exp=");
    expect(rendered).not.toContain("/artifact-asset/art_01JTESTARTIFACT001/fake-0.png");
    // Boundary safety: parent traversal & suffix paths stay untouched.
    expect(rendered).toContain('src="../assets/shot-1.png"');
    expect(rendered).toContain('src="./assets/shot-1.png.bak"');
    // Meta refresh stripped.
    expect(rendered).not.toMatch(/http-equiv\s*=\s*["']?refresh/i);
    // Bridge injected before the LAST </body>, not inside var x = "</body>".
    expect(rendered).toContain('var x = "</body>";</script>');
    const lastBodyIdx = rendered.lastIndexOf("</body>");
    const bridgeIdx = rendered.indexOf("otto:artifact-choice");
    expect(bridgeIdx).toBeGreaterThan(rendered.indexOf('var x = "</body>"'));
    expect(bridgeIdx).toBeLessThan(lastBodyIdx);
    // Bridge enforces UTF-8 byte count matching parent validator.
    expect(rendered).toContain("notesBlockBytes(");
    // Review S3 + UX #9: default dark canvas style injected before author styles; annotation bar supports sync + locale.
    expect(rendered).toContain('id="__otto_default_canvas"');
    expect(rendered).toContain("otto:artifact-sync-notes");

    const renderedZh = await renderSandboxedArtifactFrameHtml({
      html: "<!doctype html><html><body><p>Minimal report</p></body></html>",
      kind: "html_decision",
      artifactId: "art_01JTESTARTIFACT001",
      origin: "https://otto.example.test",
      exp: signed.expiresAt,
      signingSecret: secret,
      allowedRelKeys: [],
      locale: "zh",
    });
    expect(renderedZh).toContain('"annotate":"批注"');
    expect(renderedZh).toContain("为选中元素添加批注");

    const assetMatch = /\/artifact-asset\/art_01JTESTARTIFACT001\/shot-1\.png\?exp=(\d+)&sig=([0-9a-f]{64})/.exec(rendered);
    expect(assetMatch).not.toBeNull();
    expect(
      await verifyArtifactAssetSignature([secret], "art_01JTESTARTIFACT001", "shot-1.png", assetMatch![1]!, assetMatch![2]!, now + 1000),
    ).not.toBeNull();
    expect(
      await verifyArtifactAssetSignature([secret], "art_01JTESTARTIFACT001", "shot-2.png", assetMatch![1]!, assetMatch![2]!, now + 1000),
    ).toBeNull();

    const csp = buildArtifactFrameCsp("https://otto.example.test", "art_01JTESTARTIFACT001");
    expect(csp).toBe(
      "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https://otto.example.test/artifact-asset/art_01JTESTARTIFACT001/ data:; font-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    );
    const headers = buildArtifactFrameHeaders("https://otto.example.test", "art_01JTESTARTIFACT001");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("no-referrer");
    expect(headers["cache-control"]).toBe("no-store");

    // Bridge refuses empty or wildcard targetOrigin (fail-closed).
    expect(() => buildFrozenDecisionBridgeScript({ artifactId: "art_01JTESTARTIFACT001", targetOrigin: "" })).toThrow();
    expect(() => buildFrozenDecisionBridgeScript({ artifactId: "art_01JTESTARTIFACT001", targetOrigin: "*" })).toThrow();
  });

  it("validates postMessage choice and annotation payloads and rejects unknown options or oversized UTF-8 notes", () => {
    const allowed = new Set(["opt_a", "opt_b"]);
    expect(
      validateParentArtifactMessage({
        data: { type: "otto:artifact-choice", artifactId: "art_01JTESTARTIFACT001", optionId: "opt_a" },
        expectedArtifactId: "art_01JTESTARTIFACT001",
        allowedOptionIds: allowed,
      }),
    ).toEqual({ kind: "choice", artifactId: "art_01JTESTARTIFACT001", optionId: "opt_a" });

    expect(
      validateParentArtifactMessage({
        data: { type: "otto:artifact-choice", artifactId: "art_01JTESTARTIFACT001", optionId: "opt_evil" },
        expectedArtifactId: "art_01JTESTARTIFACT001",
        allowedOptionIds: allowed,
      }),
    ).toBeNull();

    // ~700 CJK chars = ~2100 UTF-8 bytes (> 2048 B) even though UTF-16 length < 2048.
    const cjkNotes = [
      { selectorSummary: "section#a", comment: "中".repeat(350) },
      { selectorSummary: "section#b", comment: "文".repeat(350) },
    ];
    expect(
      validateParentArtifactMessage({
        data: { type: "otto:artifact-annotations", artifactId: "art_01JTESTARTIFACT001", notes: cjkNotes },
        expectedArtifactId: "art_01JTESTARTIFACT001",
      }),
    ).toBeNull();
  });

  it("neutralizes HTML5 parser differentials (MF-10), checks origin on sync-notes, and ignores ?-suffixed asset paths", async () => {
    const secret = "test-artifact-signing-secret-mf10";
    const now = 1_750_000_000_000;
    const signed = await mintSignedArtifactFrameUrl({
      secret,
      origin: "https://otto.example.test",
      artifactId: "art_01JTESTMF1000001",
      nowMs: now,
    });
    const hostileHtml = [
      "<!doctype html><html><head>",
      '<!--><meta http-equiv="refresh" content="0;url=https://evil1.example">',
      '<!---><meta http-equiv="refresh" content="0;url=https://evil2.example">',
      '<!-- ok --!><meta http-equiv="refresh" content="0;url=https://evil3.example">',
      '<div x=a"><meta http-equiv="refresh" content="0;url=https://evil4.example"></div>',
      '<script/>const x = "</body>";</script><meta http-equiv="refresh" content="0;url=https://evil5.example">',
      "</head><body>",
      '<img src="./assets/shot-1.png?v=1">',
      '<img src="./assets/shot-1.png">',
      "</body></html>",
    ].join("\n");
    const rendered = await renderSandboxedArtifactFrameHtml({
      html: hostileHtml,
      kind: "html_decision",
      artifactId: "art_01JTESTMF1000001",
      origin: "https://otto.example.test",
      exp: signed.expiresAt,
      signingSecret: secret,
      allowedRelKeys: ["shot-1.png"],
    });
    expect(rendered).not.toContain("evil1.example");
    expect(rendered).not.toContain("evil2.example");
    expect(rendered).not.toContain("evil3.example");
    expect(rendered).not.toContain("evil4.example");
    expect(rendered).not.toContain("evil5.example");
    // `?v=1` query-suffixed path is NOT rewritten; clean placeholder IS rewritten.
    expect(rendered).toContain('src="./assets/shot-1.png?v=1"');
    expect(rendered).toContain("/artifact-asset/art_01JTESTMF1000001/shot-1.png?exp=");
    // Parent-to-iframe sync listener checks e.origin === TARGET_ORIGIN.
    expect(rendered).toContain("e.origin!==TARGET_ORIGIN");
  });
});
