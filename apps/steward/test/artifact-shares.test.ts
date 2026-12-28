// ADR-0019: Expiring, Revocable, Redacted Read-Only Artifact Share Links (`/s/:token`)
// Dual-runtime (`workerd` + Node 24) regression suite:
// - Pre-share scan classification (`clean` baseline stripping vs `flagged` high-risk patterns)
// - Owner share creation, flagged preview confirmation, recent strong-auth gate (`reauth_required`),
//   CSRF/Origin enforcement, `secretbox` URL recovery, and one-click revocation
// - Public cookie-blind delivery (`GET /s/:token` & `GET /s/:token/assets/:relKey`), text static
//   dark-instrument-panel rendering, sealed HTML sandbox without decision bridge, `includeAssets` toggle
// - Snapshot immutability after live artifact or Thread mutation/deletion
// - 60s `viewCount`/`lastViewedAt` throttling, generic `404` parity (malformed/unknown/revoked/expired),
//   and edge `LOGIN_RATE_LIMITER` (`share:<ip>`) throttling
// - Active-share asset retention exemption + 14-day expired/revoked share retention cleanup
// - Opt-in `autoShare` (default off, PR comment + outbound webhook, ADR-0015 quiet-hours hold,
//   flagged-scan owner card fallback, and 20-active-auto cap enforcement)
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  AUTO_SHARE_MAX_ACTIVE,
  SHARE_TOKEN_RE,
  isShareableArtifactKind,
  scanAndFreezeArtifactForShare,
  validateAutoSharePolicyUpdate,
} from "../src/artifact-share-scan.ts";
import { renderSharedHtmlArtifactResponse } from "../src/artifact-share-render.ts";
import { classifyOutboundTier } from "../src/quiet-policy.ts";
import type { Ledger, LedgerSql } from "../src/ledger.ts";
import { createRetentionStore } from "../src/ledger-retention.ts";
import type { PrWatchDeps, PrWatchService } from "../src/pr-watch.ts";
import type { EvidenceResult } from "../src/pr-evidence.ts";
import { MIGRATIONS, runMigrations, type SqlExecutor } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  resetLedgerState,
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";

const BASE = "https://example.com";
const PASSWORD = "correct horse battery staple 47!";
const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

let ipCounter = 50;
function nextIp(): string {
  ipCounter += 1;
  const o3 = Math.floor(ipCounter / 200) + 10;
  const o4 = (ipCounter % 200) + 1;
  return `198.51.${o3}.${o4}`;
}

const sqlOf = (instance: Steward): LedgerSql =>
  (instance as unknown as { sql: LedgerSql }).sql.bind(instance) as LedgerSql;

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

async function passwordLogin(): Promise<{ cookie: string; csrf: string; sid: string }> {
  await ownerStub().configureBrowserPasswordForTests(PASSWORD);
  const res = await SELF.fetch(`${BASE}/auth/password`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", "CF-Connecting-IP": nextIp() },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const sid = cookie.split(".")[1]!;
  const ws = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as {
    csrf: string;
  };
  return { cookie, csrf: ws.csrf, sid };
}

async function linkLogin(): Promise<{ cookie: string; csrf: string }> {
  const cookie = await webLogin();
  const ws = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as {
    csrf: string;
  };
  return { cookie, csrf: ws.csrf };
}

function assertShareHeaders(res: Response) {
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

async function waitForAutoShare(artifactId: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let found = false;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      found = ledger.artifactShares.list({ artifactId }).some((r) => r.origin === "auto");
    });
    if (found) return;
    if (Date.now() > deadline) throw new Error(`autoShare did not land for ${artifactId}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0019: pre-share scan classification & autoShare policy validation", () => {
  it("strips baseline internal markers cleanly without flagging, flags all high-risk categories, and rejects patch", () => {
    expect(isShareableArtifactKind("blueprint")).toBe(true);
    expect(isShareableArtifactKind("diagnosis")).toBe(true);
    expect(isShareableArtifactKind("review_verdict")).toBe(true);
    expect(isShareableArtifactKind("html_report")).toBe(true);
    expect(isShareableArtifactKind("html_decision")).toBe(true);
    expect(isShareableArtifactKind("patch")).toBe(false);

    const baseArtifact = {
      artifactId: "art_clean_1",
      threadId: "th_secret_internal",
      workerId: "w_secret_1",
      kind: "blueprint" as const,
      summary: "Architecture on mac-studio-prod for alice@corp.internal",
      content: [
        "Built on mac-studio-prod (dev_abc12345).",
        "Paths: /Users/alice/repo/src/app.ts, /home/bob/work/main.ts, /var/folders/ab/tmp/out.log,",
        "Windows: C:\\Users\\Alice\\proj\\a.ts and D:\\project\\otto\\b.ts.",
        "Login link: https://otto.example.com/link/wl1.t/th_1.1700000000.abcd.ef01",
        "Pair: otto connect https://otto.example.com PAIRCODE99",
        "Placeholder: API_KEY=YOUR_PLACEHOLDER_KEY_HERE",
      ].join("\n"),
      baseSha: "1111111111111111111111111111111111111111",
      headSha: "2222222222222222222222222222222222222222",
      files: [{ path: "/Users/alice/repo/src/app.ts", status: "M", insertions: 12, deletions: 3 }],
      metadata: { round: 1 },
      byteLength: 300,
      sha256: "a".repeat(64),
      createdAt: 1_700_000_000_000,
    };

    const clean = scanAndFreezeArtifactForShare({
      artifact: baseArtifact,
      machineNames: ["mac-studio-prod"],
      deviceIds: ["dev_abc12345"],
      nowMs: 1_700_000_010_000,
    });
    expect(clean.status).toBe("clean");
    expect(clean.findings).toEqual([]);
    expect(clean.snapshot.redactedHighRisk).toBe(false);
    expect(clean.snapshot.content).not.toContain("mac-studio-prod");
    expect(clean.snapshot.content).not.toContain("dev_abc12345");
    expect(clean.snapshot.content).not.toContain("/Users/alice");
    expect(clean.snapshot.content).not.toContain("/home/bob");
    expect(clean.snapshot.content).not.toContain("/var/folders/");
    expect(clean.snapshot.content).not.toContain("C:\\Users\\Alice");
    expect(clean.snapshot.content).not.toContain("D:\\project\\otto");
    expect(clean.snapshot.content).not.toContain("wl1.t/");
    expect(clean.snapshot.content).not.toContain("PAIRCODE99");
    expect(clean.snapshot.summary).not.toContain("alice@corp.internal");
    expect(clean.snapshot.files[0]?.path).toBe("[REDACTED_PATH]");
    expect(clean.snapshot.files[0]?.insertions).toBe(12);
    expect(clean.snapshot.files[0]?.deletions).toBe(3);
    // Snapshot never embeds threadId/workerId/deviceId.
    const frozenRaw = JSON.stringify(clean.snapshot);
    expect(frozenRaw).not.toContain("th_secret_internal");
    expect(frozenRaw).not.toContain("w_secret_1");
    expect(frozenRaw).not.toContain("dev_abc12345");

    // Flagged scan covers all 5 high-risk categories.
    const rawPem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeybody123456\n-----END RSA PRIVATE KEY-----";
    const rawSk = `sk-proj-${"AbCdEf0123456789".repeat(2)}`;
    const rawGlpat = "glpat-XyZ9876543210abcdef";
    const rawXoxb = "xoxb-1234567890-abcdef123456";
    const rawBearer = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payloadtoken1234567890";
    const rawUrlCred = "https://admin:s3cretP4ssWord@db.internal/prod";
    const rawEnvVal = "Tr9$kLm2#xQ8vPz4!wN7qB5";

    const flagged = scanAndFreezeArtifactForShare({
      artifact: {
        ...baseArtifact,
        artifactId: "art_flagged_1",
        content: [
          rawPem,
          `openai=${rawSk}`,
          `gitlab=${rawGlpat}`,
          `slack=${rawXoxb}`,
          `Authorization: Bearer ${rawBearer}`,
          `db=${rawUrlCred}`,
          `DATABASE_PASSWORD=${rawEnvVal}`,
        ].join("\n"),
      },
      nowMs: 1_700_000_020_000,
    });
    expect(flagged.status).toBe("flagged");
    expect(flagged.snapshot.redactedHighRisk).toBe(true);
    const categories = new Set(flagged.findings.map((f) => f.category));
    expect(categories.has("pem_private_key")).toBe(true);
    expect(categories.has("provider_token")).toBe(true);
    expect(categories.has("auth_header")).toBe(true);
    expect(categories.has("url_credentials")).toBe(true);
    expect(categories.has("high_entropy_assignment")).toBe(true);
    for (const secret of [rawPem, rawSk, rawGlpat, rawXoxb, rawBearer, "s3cretP4ssWord", rawEnvVal]) {
      expect(flagged.snapshot.content).not.toContain(secret);
      expect(flagged.previewText).not.toContain(secret);
    }
    expect(flagged.previewText).toContain("[REDACTED]");

    // Non-shareable patch throws.
    expect(() =>
      scanAndFreezeArtifactForShare({
        artifact: { ...baseArtifact, kind: "patch" },
      }),
    ).toThrow("artifact_not_shareable:patch");

    // Policy validation rejects invalid inputs.
    expect(validateAutoSharePolicyUpdate({ enabled: "yes" })).toEqual({ ok: false, error: "invalid_enabled" });
    expect(validateAutoSharePolicyUpdate({ kinds: [] })).toEqual({ ok: false, error: "invalid_kinds" });
    expect(validateAutoSharePolicyUpdate({ kinds: ["patch"] })).toEqual({ ok: false, error: "invalid_kinds" });
    expect(validateAutoSharePolicyUpdate({ ttl: "90d" })).toEqual({ ok: false, error: "invalid_ttl" });
    expect(validateAutoSharePolicyUpdate({ targets: [] })).toEqual({ ok: false, error: "invalid_targets" });
    expect(validateAutoSharePolicyUpdate({ targets: ["sms"] })).toEqual({ ok: false, error: "invalid_targets" });
    expect(
      validateAutoSharePolicyUpdate({
        enabled: true,
        kinds: ["html_report", "review_verdict"],
        ttl: "24h",
        targets: ["pr_comment"],
      }),
    ).toEqual({
      ok: true,
      next: { enabled: true, kinds: ["html_report", "review_verdict"], ttl: "24h", targets: ["pr_comment"] },
    });
  });
});

describe("ADR-0019: owner share API, flagged reauth gate, public delivery, immutability & 404 parity", () => {
  it("enforces shareable kinds, TTL bounds, Origin check, flagged preview + reauth, secretbox listing, and revocation", async () => {
    let bpId = "";
    let patchId = "";
    let liveFlaggedId = "";
    let legacyFlaggedId = "";
    const liveSecret = "Tr9$kLm2#xQ8vPz4!wN7qB5";
    const legacyPem = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKY=\n-----END PRIVATE KEY-----";

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const t = ledger.threads.create({ title: "Share Lifecycle", goal: "test share API" });
      bpId = ledger.artifacts.store({
        threadId: t.threadId,
        kind: "blueprint",
        summary: "Clean blueprint",
        content: "Design summary for /Users/alice/repo/index.ts",
      }).artifactId;
      patchId = ledger.artifacts.store({
        threadId: t.threadId,
        kind: "patch",
        summary: "Diff patch",
        content: "diff --git a/x b/x",
      }).artifactId;
      // High-entropy .env value survives `artifacts.store()` and is caught by pre-share scan,
      // while S16 unified credential rules already scrub `glpat-...` at storage time!
      liveFlaggedId = ledger.artifacts.store({
        threadId: t.threadId,
        kind: "diagnosis",
        summary: "Env leak diagnosis",
        content: `Found config: DATABASE_PASSWORD=${liveSecret}\nToken: glpat-XyZ9876543210abcdef`,
      }).artifactId;
      expect(ledger.artifacts.get(liveFlaggedId)?.content).not.toContain("glpat-XyZ9876543210abcdef");
      // Pre-existing unredacted PEM + glpat row in sh_artifact (simulating legacy unredacted storage).
      legacyFlaggedId = "art_legacy_pem_1";
      const legacyPayload = `${legacyPem}\nToken: glpat-XyZ9876543210abcdef`;
      sqlOf(instance)`
        INSERT INTO sh_artifact (artifactId, threadId, kind, summary, content, byteLength, sha256, createdAt)
        VALUES (${legacyFlaggedId}, ${t.threadId}, 'diagnosis', 'Legacy key dump', ${legacyPayload}, ${legacyPayload.length}, ${"b".repeat(64)}, ${Date.now()})
      `;
    });

    // Configure password login first (configureBrowserPasswordForTests rotates prior sessions),
    // then open a separate one-time link session for non-recent-auth assertions.
    const fresh = await passwordLogin();
    const link = await linkLogin();

    // Missing Origin on mutations is rejected with 403.
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/artifacts/${bpId}/share`, {
          method: "POST",
          headers: { cookie: fresh.cookie, "content-type": "application/json", "x-csrf-token": fresh.csrf },
          body: JSON.stringify({ ttl: "7d" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/settings/auto-share`, {
          method: "PUT",
          headers: { cookie: fresh.cookie, "content-type": "application/json", "x-csrf-token": fresh.csrf },
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(403);

    // Non-shareable patch rejected (400 artifact_not_shareable).
    const patchRes = await SELF.fetch(`${BASE}/app/api/artifacts/${patchId}/share`, {
      method: "POST",
      headers: { cookie: fresh.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": fresh.csrf },
      body: JSON.stringify({ ttl: "7d" }),
    });
    expect(patchRes.status).toBe(400);
    expect(await patchRes.json()).toEqual({ error: "artifact_not_shareable" });

    // Invalid TTL rejected (400 invalid_ttl).
    const badTtl = await SELF.fetch(`${BASE}/app/api/artifacts/${bpId}/share`, {
      method: "POST",
      headers: { cookie: fresh.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": fresh.csrf },
      body: JSON.stringify({ ttl: "90d" }),
    });
    expect(badTtl.status).toBe(400);
    expect(await badTtl.json()).toEqual({ error: "invalid_ttl" });

    // Clean blueprint share succeeds even on link session (201) and token is recoverable via list API.
    const cleanRes = await SELF.fetch(`${BASE}/app/api/artifacts/${bpId}/share`, {
      method: "POST",
      headers: { cookie: link.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": link.csrf },
      body: JSON.stringify({ ttl: "24h", titleOverride: "Public Blueprint" }),
    });
    expect(cleanRes.status).toBe(201);
    const cleanBody = (await cleanRes.json()) as {
      ok: true;
      status: string;
      share: { shareId: string; url: string; title: string; origin: string; active: boolean; redactedHighRisk: boolean };
    };
    expect(cleanBody.ok).toBe(true);
    expect(cleanBody.status).toBe("clean");
    expect(cleanBody.share.origin).toBe("owner");
    expect(cleanBody.share.title).toBe("Public Blueprint");
    expect(cleanBody.share.active).toBe(true);
    expect(cleanBody.share.redactedHighRisk).toBe(false);
    const cleanToken = cleanBody.share.url.split("/s/")[1]!;
    expect(cleanToken).toMatch(SHARE_TOKEN_RE);

    // Listing decrypts tokenEnc back to full URL without exposing tokenSha256 or tokenEnc.
    const listRes = await SELF.fetch(`${BASE}/app/api/artifacts/shares?artifactId=${bpId}`, {
      headers: { cookie: link.cookie },
    });
    expect(listRes.status).toBe(200);
    const listRaw = await listRes.text();
    expect(listRaw).not.toContain("tokenSha256");
    expect(listRaw).not.toContain("tokenEnc");
    const listData = JSON.parse(listRaw) as { shares: Array<{ shareId: string; url: string }> };
    expect(listData.shares).toHaveLength(1);
    expect(listData.shares[0]!.url).toBe(cleanBody.share.url);

    // Flagged artifact (live .env + glpat) without confirmation returns 409 preview with zero raw secrets.
    const flagged409 = await SELF.fetch(`${BASE}/app/api/artifacts/${liveFlaggedId}/share`, {
      method: "POST",
      headers: { cookie: link.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": link.csrf },
      body: JSON.stringify({ ttl: "1h" }),
    });
    expect(flagged409.status).toBe(409);
    const flaggedBody = (await flagged409.json()) as {
      error: string;
      status: string;
      requiresConfirmation: boolean;
      requiresReauth: boolean;
      findings: Array<{ category: string; count: number }>;
      preview: string;
    };
    expect(flaggedBody.error).toBe("redaction_confirmation_required");
    expect(flaggedBody.status).toBe("flagged");
    expect(flaggedBody.requiresConfirmation).toBe(true);
    expect(flaggedBody.requiresReauth).toBe(true); // link session lacks recent strong auth
    expect(flaggedBody.findings.some((f) => f.category === "high_entropy_assignment")).toBe(true);
    expect(flaggedBody.preview).toContain("[REDACTED]");
    expect(flaggedBody.preview).not.toContain(liveSecret);
    expect(flaggedBody.preview).not.toContain("glpat-XyZ9876543210abcdef");

    // Pre-existing unredacted row triggers BOTH pem_private_key and provider_token on pre-share scan.
    const legacy409 = await SELF.fetch(`${BASE}/app/api/artifacts/${legacyFlaggedId}/share`, {
      method: "POST",
      headers: { cookie: link.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": link.csrf },
      body: JSON.stringify({ ttl: "1h" }),
    });
    expect(legacy409.status).toBe(409);
    const legacyBody = (await legacy409.json()) as { findings: Array<{ category: string; count: number }>; preview: string };
    expect(legacyBody.findings.some((f) => f.category === "pem_private_key")).toBe(true);
    expect(legacyBody.findings.some((f) => f.category === "provider_token")).toBe(true);
    expect(legacyBody.preview).not.toContain("glpat-XyZ9876543210abcdef");

    // Confirming flagged share on link session OR stale password session (>10min) -> 403 reauth_required.
    const linkConfirm = await SELF.fetch(`${BASE}/app/api/artifacts/${liveFlaggedId}/share`, {
      method: "POST",
      headers: { cookie: link.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": link.csrf },
      body: JSON.stringify({ ttl: "1h", confirmHighRiskRedaction: true }),
    });
    expect(linkConfirm.status).toBe(403);
    expect(await linkConfirm.json()).toEqual({ error: "reauth_required" });

    // Backdate fresh password session by 11 minutes -> stale -> 403 reauth_required.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      sqlOf(instance)`UPDATE sh_web_session SET createdAt = ${Date.now() - 11 * 60_000} WHERE sid = ${fresh.sid}`;
    });
    const staleConfirm = await SELF.fetch(`${BASE}/app/api/artifacts/${legacyFlaggedId}/share`, {
      method: "POST",
      headers: { cookie: fresh.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": fresh.csrf },
      body: JSON.stringify({ ttl: "1h", confirmHighRiskRedaction: true }),
    });
    expect(staleConfirm.status).toBe(403);
    expect(await staleConfirm.json()).toEqual({ error: "reauth_required" });

    // Fresh password session + confirmHighRiskRedaction creates redacted share (201).
    const recent = await passwordLogin();
    const confirmed = await SELF.fetch(`${BASE}/app/api/artifacts/${liveFlaggedId}/share`, {
      method: "POST",
      headers: { cookie: recent.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": recent.csrf },
      body: JSON.stringify({ ttl: "1h", confirmHighRiskRedaction: true }),
    });
    expect(confirmed.status).toBe(201);
    const confirmedData = (await confirmed.json()) as {
      ok: true;
      status: string;
      share: { shareId: string; url: string; redactedHighRisk: boolean };
    };
    expect(confirmedData.status).toBe("flagged");
    expect(confirmedData.share.redactedHighRisk).toBe(true);

    // Public read of the confirmed flagged share never contains raw secrets.
    const pubFlagged = await SELF.fetch(confirmedData.share.url, { headers: { "CF-Connecting-IP": nextIp() } });
    expect(pubFlagged.status).toBe(200);
    const pubFlaggedHtml = await pubFlagged.text();
    expect(pubFlaggedHtml).toContain("[REDACTED]");
    expect(pubFlaggedHtml).toContain("Sensitive matches redacted");
    expect(pubFlaggedHtml).not.toContain(liveSecret);
    expect(pubFlaggedHtml).not.toContain("glpat-XyZ9876543210abcdef");

    // Revocation without Origin fails (403); with Origin succeeds and second revoke is idempotent.
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/artifacts/shares/${cleanBody.share.shareId}/revoke`, {
          method: "POST",
          headers: { cookie: recent.cookie, "content-type": "application/json", "x-csrf-token": recent.csrf },
          body: "{}",
        })
      ).status,
    ).toBe(403);

    const rev1 = await SELF.fetch(`${BASE}/app/api/artifacts/shares/${cleanBody.share.shareId}/revoke`, {
      method: "POST",
      headers: { cookie: recent.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": recent.csrf },
      body: "{}",
    });
    expect(rev1.status).toBe(200);
    expect(await rev1.json()).toMatchObject({ ok: true, revoked: true, alreadyRevoked: false });

    const rev2 = await SELF.fetch(`${BASE}/app/api/artifacts/shares/${cleanBody.share.shareId}/revoke`, {
      method: "POST",
      headers: { cookie: recent.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": recent.csrf },
      body: "{}",
    });
    expect(rev2.status).toBe(200);
    expect(await rev2.json()).toMatchObject({ ok: true, revoked: false, alreadyRevoked: true });
  });

  it("renders text and sandboxed HTML shares without bridge, preserves frozen snapshots, throttles views, enforces 404 parity & edge rate limit", async () => {
    let threadId = "";
    let verdictId = "";
    const htmlReportId = "art_share_html_rep_1";
    const htmlDecisionId = "art_share_html_dec_1";
    const pngBytes = Uint8Array.from(atob(PNG_1X1_B64), (c) => c.charCodeAt(0));
    const pngSha = await sha256Hex(pngBytes);

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const t = ledger.threads.create({ title: "Original Thread Title", goal: "immutable snapshot test" });
      threadId = t.threadId;
      ledger.workers.register({
        workerId: "w_share_1",
        threadId,
        deviceId: "dev_share_1",
        repoId: "r_share_1",
        agent: "pi",
        mode: "write",
        cmdId: "c_share_1",
      });

      verdictId = ledger.artifacts.store({
        threadId,
        kind: "review_verdict",
        summary: "Original verdict summary",
        content: "Original verdict body — all 12 checks passed.",
        files: [{ path: "src/foo.ts", status: "M", insertions: 10, deletions: 2 }],
      }).artifactId;

      const reportHtml = new TextEncoder().encode(
        '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.example"></head><body><h1>Visual QA</h1><img src="./assets/shot-1.png" alt="shot"><img src="./assets/private.png"></body></html>',
      );
      const reportSha = await sha256Hex(reportHtml);
      expect(
        ledger.artifacts.stageUpload({
          workerId: "w_share_1",
          artifactId: htmlReportId,
          threadId,
          itemKind: "html",
          artifactKind: "html_report",
          mimeType: "text/html",
          byteLength: reportHtml.byteLength,
          sha256: reportSha,
          contentBase64: bytesToBase64(reportHtml),
        }).ok,
      ).toBe(true);
      expect(
        ledger.artifacts.stageUpload({
          workerId: "w_share_1",
          artifactId: htmlReportId,
          threadId,
          itemKind: "asset",
          relKey: "shot-1.png",
          mimeType: "image/png",
          byteLength: pngBytes.byteLength,
          sha256: pngSha,
          contentBase64: PNG_1X1_B64,
        }).ok,
      ).toBe(true);
      expect(ledger.artifacts.stageUpload({
        workerId:"w_share_1", artifactId:htmlReportId, threadId, itemKind:"asset",
        relKey:"private.png", mimeType:"image/png", byteLength:pngBytes.byteLength,
        sha256:pngSha, contentBase64:PNG_1X1_B64,
      }).ok).toBe(true);
      const boundRep = ledger.artifacts.bindStagedReportArtifact({
        workerId: "w_share_1",
        threadId,
        status: "done",
        summary: "Visual QA Report",
        manifest: {
          artifactId: htmlReportId,
          kind: "html_report",
          sha256: reportSha,
          relKeys: ["shot-1.png","private.png"],
          captions: { "shot-1.png": "Dashboard screenshot" },
          omitted: [],
        },
      });
      expect(boundRep.rejected).toBe(false);

      const decisionHtml = new TextEncoder().encode(
        '<!doctype html><html><body><h1>Pick Variant</h1><button data-otto-decision="opt_a">Variant A</button></body></html>',
      );
      const decisionSha = await sha256Hex(decisionHtml);
      expect(
        ledger.artifacts.stageUpload({
          workerId: "w_share_1",
          artifactId: htmlDecisionId,
          threadId,
          itemKind: "html",
          artifactKind: "html_decision",
          mimeType: "text/html",
          byteLength: decisionHtml.byteLength,
          sha256: decisionSha,
          contentBase64: bytesToBase64(decisionHtml),
        }).ok,
      ).toBe(true);
      const boundDec = ledger.artifacts.bindStagedReportArtifact({
        workerId: "w_share_1",
        threadId,
        status: "needs_decision",
        summary: "Pick Variant",
        manifest: {
          artifactId: htmlDecisionId,
          kind: "html_decision",
          sha256: decisionSha,
          relKeys: [],
          captions: {},
          decisionOptions: [
            { id: "opt_a", label: "Variant A" },
            { id: "opt_b", label: "Variant B" },
          ],
          omitted: [],
        },
      });
      expect(boundDec.rejected).toBe(false);
    });

    const { cookie, csrf } = await passwordLogin();
    const createShare = async (artifactId: string, body: Record<string, unknown>) => {
      const res = await SELF.fetch(`${BASE}/app/api/artifacts/${artifactId}/share`, {
        method: "POST",
        headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as { share: { shareId: string; url: string } };
    };

    const textShare = await createShare(verdictId, { ttl: "7d" });
    const preview = await SELF.fetch(BASE + "/app/api/artifacts/shares?artifactId=" + htmlReportId, {headers:{cookie}});
    expect(await preview.json()).toMatchObject({pixelsRedacted:false,images:expect.arrayContaining([
      expect.objectContaining({relKey:"private.png"}), expect.objectContaining({relKey:"shot-1.png"}),
    ])});
    const htmlWithAssets = await createShare(htmlReportId, { ttl: "7d", includeAssets: true, excludedRelKeys:["private.png"] });
    expect((await SELF.fetch(htmlWithAssets.share.url + "/assets/private.png")).status).toBe(404);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const rows=sqlOf(instance)`SELECT frozenSnapshotJson FROM sh_artifact_share WHERE shareId=${htmlWithAssets.share.shareId}`;
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain("private.png");
    });
    const htmlNoAssets = await createShare(htmlReportId, { ttl: "7d", includeAssets: false });
    const decShare = await createShare(htmlDecisionId, { ttl: "7d" });

    // Mutate and delete live text artifact + mutate Thread title AFTER sharing to verify snapshot immutability.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      sqlOf(instance)`UPDATE sh_thread SET title = 'MUTATED THREAD TITLE' WHERE threadId = ${threadId}`;
      sqlOf(instance)`UPDATE sh_artifact SET summary = 'MUTATED SUMMARY', content = 'MUTATED BODY' WHERE artifactId = ${htmlReportId}`;
      sqlOf(instance)`DELETE FROM sh_artifact WHERE artifactId = ${verdictId}`;
    });

    // 1. Text share serves dark-instrument-panel static HTML with original frozen content.
    const textToken = textShare.share.url.split("/s/")[1]!;
    const textRes = await SELF.fetch(textShare.share.url, { headers: { "CF-Connecting-IP": nextIp() } });
    expect(textRes.status).toBe(200);
    assertShareHeaders(textRes);
    const textCsp = textRes.headers.get("content-security-policy")!;
    expect(textCsp).toContain("default-src 'none'");
    expect(textCsp).toContain("style-src 'unsafe-inline'");
    expect(textCsp).toContain(`img-src ${BASE}/s/${textToken}/assets/;`);
    expect(textCsp).not.toContain("data:");
    expect(textCsp).toContain("frame-ancestors 'none'");
    expect(textCsp).not.toContain("script-src");
    const textHtml = await textRes.text();
    expect(textHtml).toContain("Original verdict summary");
    expect(textHtml).toContain("Original verdict body — all 12 checks passed.");
    expect(textHtml).not.toContain("MUTATED");

    // 2. HTML report share strips meta-refresh, rewrites ./assets/shot-1.png, adds read-only banner, no bridge.
    const htmlToken = htmlWithAssets.share.url.split("/s/")[1]!;
    const htmlRes = await SELF.fetch(htmlWithAssets.share.url, { headers: { "CF-Connecting-IP": nextIp() } });
    expect(htmlRes.status).toBe(200);
    assertShareHeaders(htmlRes);
    const htmlCsp = htmlRes.headers.get("content-security-policy")!;
    expect(htmlCsp).toContain("sandbox allow-scripts");
    expect(htmlCsp).toContain("default-src 'none'");
    expect(htmlCsp).toContain(`img-src ${BASE}/s/${htmlToken}/assets/;`);
    expect(htmlCsp).not.toContain("data:");
    expect(htmlCsp).toContain("frame-ancestors 'none'");
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain("__otto_ro_share_banner");
    expect(htmlBody).toContain(`${BASE}/s/${htmlToken}/assets/shot-1.png`);
    expect(htmlBody).not.toContain("http-equiv");
    expect(htmlBody).not.toContain("ottoArtifactBridge");
    expect(htmlBody).not.toContain("postMessage");
    expect(htmlBody).not.toContain("MUTATED BODY");

    // Asset endpoint returns exact PNG bytes + sandbox CSP + share headers.
    const assetRes = await SELF.fetch(`${BASE}/s/${htmlToken}/assets/shot-1.png`, {
      headers: { "CF-Connecting-IP": nextIp() },
    });
    expect(assetRes.status).toBe(200);
    assertShareHeaders(assetRes);
    expect(assetRes.headers.get("content-type")).toBe("image/png");
    expect(assetRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(new Uint8Array(await assetRes.arrayBuffer())).toEqual(pngBytes);

    // Share with `includeAssets: false` does NOT rewrite asset path and refuses `/assets/shot-1.png` with 404.
    const noAssetToken = htmlNoAssets.share.url.split("/s/")[1]!;
    const noAssetHtml = await (
      await SELF.fetch(htmlNoAssets.share.url, { headers: { "CF-Connecting-IP": nextIp() } })
    ).text();
    expect(noAssetHtml).not.toContain("shot-1.png");
    expect(noAssetHtml).not.toContain(`/s/${noAssetToken}/assets/shot-1.png`);
    const deniedAsset = await SELF.fetch(`${BASE}/s/${noAssetToken}/assets/shot-1.png`, {
      headers: { "CF-Connecting-IP": nextIp() },
    });
    expect(deniedAsset.status).toBe(404);
    assertShareHeaders(deniedAsset);

    // `html_decision` share renders read-only without decision bridge script.
    const decRes = await SELF.fetch(decShare.share.url, { headers: { "CF-Connecting-IP": nextIp() } });
    expect(decRes.status).toBe(200);
    const decBody = await decRes.text();
    expect(decBody).toContain("Decision Snapshot (Read-Only)");
    expect(decBody).not.toContain("ottoArtifactBridge");
    expect(decBody).not.toContain("otto_decision");

    // 3. viewCount / lastViewedAt 60s throttle.
    let firstViewedAt = 0;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const row = (instance as unknown as { ledger: Ledger }).ledger.artifactShares.getById(textShare.share.shareId)!;
      expect(row.viewCount).toBe(1);
      expect(row.lastViewedAt).not.toBeNull();
      firstViewedAt = row.lastViewedAt!;
    });
    // Immediate second view does not increment viewCount.
    expect((await SELF.fetch(textShare.share.url, { headers: { "CF-Connecting-IP": nextIp() } })).status).toBe(200);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const row = (instance as unknown as { ledger: Ledger }).ledger.artifactShares.getById(textShare.share.shareId)!;
      expect(row.viewCount).toBe(1);
      expect(row.lastViewedAt).toBe(firstViewedAt);
      // Backdate > 60s -> next view increments.
      sqlOf(instance)`UPDATE sh_artifact_share SET lastViewedAt = ${Date.now() - 65_000} WHERE shareId = ${textShare.share.shareId}`;
    });
    expect((await SELF.fetch(textShare.share.url, { headers: { "CF-Connecting-IP": nextIp() } })).status).toBe(200);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const row = (instance as unknown as { ledger: Ledger }).ledger.artifactShares.getById(textShare.share.shareId)!;
      expect(row.viewCount).toBe(2);
    });

    // 4. Generic 404 parity: malformed edge token, unknown well-formed token, revoked token, expired token.
    const revokeRes = await SELF.fetch(`${BASE}/app/api/artifacts/shares/${textShare.share.shareId}/revoke`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: "{}",
    });
    expect(revokeRes.status).toBe(200);

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      sqlOf(instance)`UPDATE sh_artifact_share SET expiresAt = ${Date.now() - 1_000} WHERE shareId = ${decShare.share.shareId}`;
    });

    const fourOhFours = await Promise.all([
      SELF.fetch(`${BASE}/s/not-a-valid-token`, { headers: { "CF-Connecting-IP": nextIp() } }),
      SELF.fetch(`${BASE}/s/sh1_${"B".repeat(43)}`, { headers: { "CF-Connecting-IP": nextIp() } }),
      SELF.fetch(textShare.share.url, { headers: { "CF-Connecting-IP": nextIp() } }),
      SELF.fetch(decShare.share.url, { headers: { "CF-Connecting-IP": nextIp() } }),
      SELF.fetch(htmlWithAssets.share.url, { method: "POST", headers: { "CF-Connecting-IP": nextIp() } }),
    ]);
    for (const res of fourOhFours) {
      expect(res.status).toBe(404);
      assertShareHeaders(res);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await res.text()).toBe("Not Found");
    }

    // 5. Edge LOGIN_RATE_LIMITER (`share:<ip>`) throttles bursts past 10/60s with 429.
    const burstIp = nextIp();
    let hit429 = false;
    for (let i = 0; i < 15; i++) {
      const r = await SELF.fetch(`${BASE}/s/sh1_${"C".repeat(43)}`, { headers: { "CF-Connecting-IP": burstIp } });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
      expect(r.status).toBe(404);
    }
    expect(hit429).toBe(true);
  });
});

describe("ADR-0019: retention exemption for active shares & 14-day share pruning", () => {
  it("exempts archived sh_artifact_asset while share is active, deletes after revoke, and prunes >14d expired/revoked shares", async () => {
    const id = env.Steward.idFromName(`test-081-ret-${crypto.randomUUID()}`);
    const stub = env.Steward.get(id);
    await runInDurableObject(stub, (instance: Steward) => {
      const sql = (instance as unknown as { sql: SqlExecutor }).sql.bind(instance);
      const execSql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      const tx = <T>(fn: () => T): T =>
        (instance as unknown as { ctx: DurableObjectState }).ctx.storage.transactionSync(fn);
      runMigrations(sql, MIGRATIONS, tx);

      const now = Date.now();
      const old8d = now - 8 * 86_400_000;
      const old15d = now - 15 * 86_400_000;
      const old5d = now - 5 * 86_400_000;

      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const tArch = ledger.threads.create({ title: "Archived Share Thread", goal: "retention test" });
      sql`UPDATE sh_thread SET archived = 1, archivedAt = ${old8d} WHERE threadId = ${tArch.threadId}`;
      sql`
        INSERT INTO sh_artifact (artifactId, threadId, kind, summary, content, byteLength, sha256, createdAt)
        VALUES ('art_ret_shared', ${tArch.threadId}, 'html_report', 'shared html', '<html></html>', 13, ${"a".repeat(64)}, ${old8d})
      `;
      const pngBytes = Uint8Array.from(atob(PNG_1X1_B64), (c) => c.charCodeAt(0));
      execSql.exec(
        "INSERT INTO sh_artifact_asset (assetId, artifactId, threadId, relKey, mimeType, caption, byteLength, sha256, contentBlob, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "ast_ret_shared", "art_ret_shared", tArch.threadId, "shot-1.png", "image/png", null, pngBytes.byteLength, "b".repeat(64), pngBytes, old8d,
      );

      const snapJson = JSON.stringify({
        version: 1,
        artifactId: "art_ret_shared",
        kind: "html_report",
        title: "shared html",
        summary: "shared html",
        content: "<html></html>",
        baseSha: null,
        headSha: null,
        files: [],
        assets: [],
        artifactCreatedAt: old8d,
        frozenAt: old8d,
        redactedHighRisk: false,
      });

      // 1 active share, 1 recent revoked (<14d), 1 old revoked (>14d), 1 old expired (>14d).
      sql`
        INSERT INTO sh_artifact_share (shareId, artifactId, threadId, tokenSha256, tokenEnc, titleOverride, frozenSnapshotJson, includeAssets, origin, expiresAt, viewCount, lastViewedAt, revokedAt, createdAt)
        VALUES
          ('shr_active', 'art_ret_shared', ${tArch.threadId}, ${"1".repeat(64)}, 'v2.enc', NULL, ${snapJson}, 1, 'owner', ${now + 86_400_000}, 0, NULL, NULL, ${old8d}),
          ('shr_rev_recent', 'art_ret_shared', ${tArch.threadId}, ${"2".repeat(64)}, 'v2.enc', NULL, ${snapJson}, 1, 'owner', ${now + 86_400_000}, 0, NULL, ${old5d}, ${old8d}),
          ('shr_rev_old', 'art_ret_shared', ${tArch.threadId}, ${"3".repeat(64)}, 'v2.enc', NULL, ${snapJson}, 1, 'owner', ${now + 86_400_000}, 0, NULL, ${old15d}, ${old15d}),
          ('shr_exp_old', 'art_ret_shared', ${tArch.threadId}, ${"4".repeat(64)}, 'v2.enc', NULL, ${snapJson}, 1, 'auto', ${old15d}, 0, NULL, NULL, ${old15d})
      `;

      const retention = createRetentionStore({ sql, tx, now: () => now });
      const health = retention.storageHealth();
      const shareMetric = health.tables.find((m) => m.table === "sh_artifact_share");
      expect(shareMetric).toBeDefined();
      expect(shareMetric!.rows).toBe(4);

      const dry = retention.prune({ nowMs: now, dryRun: true });
      expect(dry.archivedArtifactAssets).toBe(0); // protected by shr_active
      expect(dry.artifactShares).toBe(2); // shr_rev_old + shr_exp_old

      const firstPrune = retention.prune({ nowMs: now, dryRun: false });
      expect(firstPrune.archivedArtifactAssets).toBe(0);
      expect(firstPrune.artifactShares).toBe(2);
      expect(sql<{ assetId: string }>`SELECT assetId FROM sh_artifact_asset`).toHaveLength(1);
      expect(
        sql<{ shareId: string }>`SELECT shareId FROM sh_artifact_share ORDER BY shareId`.map((r) => r.shareId),
      ).toEqual(["shr_active", "shr_rev_recent"]);

      // Revoke the active share -> archived asset is now pruned on next pass!
      sql`UPDATE sh_artifact_share SET revokedAt = ${now} WHERE shareId = 'shr_active'`;
      const secondPrune = retention.prune({ nowMs: now, dryRun: false });
      expect(secondPrune.archivedArtifactAssets).toBe(1);
      expect(sql<{ assetId: string }>`SELECT assetId FROM sh_artifact_asset`).toHaveLength(0);
    });
  });
});

describe("ADR-0019 Decision 4: opt-in autoShare, PR comments, quiet-hours webhook routing, flagged fallback & 20-cap", () => {
  it("defaults off, auto-shares clean artifacts to PR + webhook, holds webhook during quiet hours, never auto-shares flagged, and enforces cap=20", async () => {
    const { cookie, csrf } = await passwordLogin();

    // 1. Default policy is disabled.
    const defaultRes = await SELF.fetch(`${BASE}/app/api/settings/auto-share`, { headers: { cookie } });
    expect(defaultRes.status).toBe(200);
    const defaultBody = (await defaultRes.json()) as {
      policy: { enabled: boolean; kinds: string[]; ttl: string; targets: string[] };
      activeAutoCount: number;
      maxAutoActive: number;
    };
    expect(defaultBody.policy).toMatchObject({
      enabled: false,
      kinds: ["html_report", "review_verdict"],
      ttl: "7d",
      targets: ["pr_comment", "outbound_webhook"],
    });
    expect(defaultBody.maxAutoActive).toBe(AUTO_SHARE_MAX_ACTIVE);

    let threadId = "";
    const publicWebhookUrl = ["https:", "", "hooks.public.example", "autoshare-hook"].join("/");
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const t = ledger.threads.create({ title: "AutoShare PR Thread", goal: "test autoShare" });
      threadId = t.threadId;

      // Stub PR watch network read and create active PR watch on this thread.
      const prWatches = (instance as unknown as { prWatches: PrWatchService }).prWatches;
      const deps = (prWatches as unknown as { deps: PrWatchDeps }).deps;
      deps.read = async (): Promise<EvidenceResult> => ({
        ok: true,
        evidence: { head: "a".repeat(40), state: "success", checks: 1, failed: 0, pending: 0 },
      });
      await prWatches.create({
        id: "pw_autoshare_1",
        threadId,
        url: "https://github.com/example/otto/pull/99",
      });

      // Configure enabled outbound webhook + test captures.
      expect(
        instance.outboundWebhooks.upsert({
          id: "wh_autoshare",
          kind: "generic",
          url: publicWebhookUrl,
          secret: "autoshare-test-secret",
          events: ["*"],
        }).ok,
      ).toBe(true);
      await instance.setOutboundWebhookCaptureForTest(true);
      instance.setAutoSharePrCommentCaptureForTest(true);

      // While disabled, storing review_verdict produces no auto share.
      const disabledArt = ledger.artifacts.store({
        threadId,
        kind: "review_verdict",
        summary: "Disabled verdict",
        content: "Clean content while autoShare disabled",
      });
      const disabledRes = await instance.triggerAutoShareForTest(disabledArt.artifactId);
      expect(disabledRes).toEqual({ action: "disabled" });
    });

    // 2. Enable autoShare via Settings API.
    const enableRes = await SELF.fetch(`${BASE}/app/api/settings/auto-share`, {
      method: "PUT",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({
        enabled: true,
        kinds: ["html_report", "review_verdict"],
        ttl: "7d",
        targets: ["pr_comment", "outbound_webhook"],
      }),
    });
    expect(enableRes.status).toBe(200);
    expect((await enableRes.json()) as { policy: { enabled: boolean } }).toMatchObject({
      policy: { enabled: true },
    });

    // Storing a clean review_verdict triggers post-commit autoShare automatically!
    let cleanArtId = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      cleanArtId = ledger.artifacts.store({
        threadId,
        kind: "review_verdict",
        summary: "Blind Review Verdict #1",
        content: "All checks passed cleanly.",
      }).artifactId;
    });
    await waitForAutoShare(cleanArtId);
    await waitWhileOutboundPending();

    // Verify PR comment capture + outbound webhook delivery + idempotent re-trigger.
    const prComments = await ownerStub().recordedAutoSharePrCommentsForTest();
    expect(prComments).toHaveLength(1);
    expect(prComments[0]!.artifactId).toBe(cleanArtId);
    expect(prComments[0]!.prUrl).toBe("https://github.com/example/otto/pull/99");
    expect(prComments[0]!.body).toContain(`${BASE}/s/sh1_`);

    const webhooks1 = await ownerStub().recordedOutboundWebhooksForTest();
    expect(webhooks1.some((w) => w.url === publicWebhookUrl && w.body.includes("/s/sh1_"))).toBe(true);

    const dupOutcome = await ownerStub().triggerAutoShareForTest(cleanArtId);
    expect(dupOutcome).toEqual({ action: "already_shared" });

    // 3. Quiet hours active: autoShare still creates share & PR comment, but holds outbound webhook card (`quiet_hours`).
    const utcHour = new Date().getUTCHours();
    let quietArtId = "";
    const webhooksBeforeQuiet = webhooks1.length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      ledger.quietPolicy.save({
        enabled: true,
        timeZone: "UTC",
        startHour: utcHour,
        endHour: (utcHour + 2) % 24,
        allowCriticalPush: true,
        allowCriticalWebhook: true,
        morningDigestEnabled: true,
      });
      quietArtId = ledger.artifacts.store({
        threadId,
        kind: "review_verdict",
        summary: "Overnight Review Verdict",
        content: "Clean overnight verdict.",
      }).artifactId;
    });
    await waitForAutoShare(quietArtId);
    await waitWhileOutboundPending();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const heldRow = sqlOf(instance)<{ id: string; holdReason: string | null }>`
        SELECT id, holdReason FROM sh_outbound WHERE id = ${`autoshare:webhook:${quietArtId}`}
      `[0];
      expect(heldRow?.holdReason).toBe("quiet_hours");
    });
    const webhooksDuringQuiet = await ownerStub().recordedOutboundWebhooksForTest();
    expect(webhooksDuringQuiet.length).toBe(webhooksBeforeQuiet);

    // Disable quiet hours for remaining assertions.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      (instance as unknown as { ledger: Ledger }).ledger.quietPolicy.save({ enabled: false });
    });

    // 4. Flagged artifact NEVER creates an auto share; emits single `shareflagged:<artifactId>` owner card with redacted preview.
    const leakedSecret = "Tr9$kLm2#xQ8vPz4!wN7qB5";
    let flaggedArtId = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      flaggedArtId = ledger.artifacts.store({
        threadId,
        kind: "review_verdict",
        summary: "Flagged Review Verdict",
        content: `Leaked env: STRIPE_LIVE_SECRET=${leakedSecret}`,
      }).artifactId;
      // Call directly so we assert the exact return synchronously (onArtifactStored also dedupes cleanly).
      const outcome = await instance.triggerAutoShareForTest(flaggedArtId);
      expect(outcome.action === "flagged_card" || outcome.action === "already_shared").toBe(true);
    });
    await waitWhileOutboundPending();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      expect(ledger.artifactShares.list({ artifactId: flaggedArtId })).toHaveLength(0);
      const cardRow = sqlOf(instance)<{ id: string; payload: string }>`
        SELECT id, payload FROM sh_outbound WHERE id = ${`shareflagged:${flaggedArtId}`}
      `[0];
      expect(cardRow).toBeDefined();
      expect(cardRow!.payload).toContain("[REDACTED]");
      expect(cardRow!.payload).not.toContain(leakedSecret);
    });
    const prCommentsAfterFlagged = await ownerStub().recordedAutoSharePrCommentsForTest();
    expect(prCommentsAfterFlagged.some((c) => c.artifactId === flaggedArtId)).toBe(false);

    // 5. Active auto-share cap (`AUTO_SHARE_MAX_ACTIVE = 20`) blocks the 21st auto share, while owner shares still work,
    //    and revoking 1 auto share frees a slot.
    let overflowArtId = "";
    let manualArtId = "";
    let firstAutoShareId = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const existingAuto = ledger.artifactShares.countActiveAuto();
      const needed = AUTO_SHARE_MAX_ACTIVE - existingAuto;
      for (let i = 0; i < needed; i++) {
        const art = ledger.artifacts.store({
          threadId,
          kind: "blueprint",
          summary: `Seed auto #${i}`,
          content: `Clean seed #${i}`,
        });
        const scan = scanAndFreezeArtifactForShare({ artifact: art });
        const row = ledger.artifactShares.create({
          artifactId: art.artifactId,
          threadId,
          rawToken: `sh1_${String(i).padStart(4, "0")}${"A".repeat(39)}`,
          tokenEnc: "v2.00000000.aaaa.bbbb",
          snapshot: scan.snapshot,
          includeAssets: true,
          origin: "auto",
          expiresAt: Date.now() + 86_400_000,
        });
        if (!firstAutoShareId) firstAutoShareId = row.shareId;
      }
      expect(ledger.artifactShares.countActiveAuto()).toBe(AUTO_SHARE_MAX_ACTIVE);

      overflowArtId = ledger.artifacts.store({
        threadId,
        kind: "review_verdict",
        summary: "21st verdict",
        content: "Clean 21st verdict.",
      }).artifactId;
      const capRes = await instance.triggerAutoShareForTest(overflowArtId);
      expect(capRes).toEqual({ action: "cap_reached" });
      expect(ledger.artifactShares.list({ artifactId: overflowArtId })).toHaveLength(0);

      manualArtId = ledger.artifacts.store({
        threadId,
        kind: "blueprint",
        summary: "Manual share at cap",
        content: "Owner manual shares are unaffected by auto cap.",
      }).artifactId;
    });

    // Owner manual share still succeeds when auto-share cap is full.
    const manualShareRes = await SELF.fetch(`${BASE}/app/api/artifacts/${manualArtId}/share`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ ttl: "7d" }),
    });
    expect(manualShareRes.status).toBe(201);

    // Revoking 1 auto share opens a slot so overflowArtId can now auto-share.
    const freeRes = await SELF.fetch(`${BASE}/app/api/artifacts/shares/${firstAutoShareId}/revoke`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: "{}",
    });
    expect(freeRes.status).toBe(200);
    const afterFree = await ownerStub().triggerAutoShareForTest(overflowArtId);
    expect(afterFree).toMatchObject({ action: "shared", prCommentsPosted: 1, webhookQueued: true });
  });
});

describe("ADR-0019 hardening regressions (M1–M8, S1–S12, U1–U2)", () => {
  it("catches JSON/quoted high-entropy keys, DB/Redis URLs, cross-120-char summary secrets without double-count, prevents ReDoS, and preserves HTML/assets against common machine names", () => {
    const jsonSecret = "Tr9$kLm2#xQ8vPz4!wN7qB5";
    const apiKeyVal = "Xy7#mK9$vP2qL5!nW8rT3aB";
    const boundaryToken = "ghp_1234567890abcdefghijklmnopQR";
    const longSummary = `${"A".repeat(107)} ${boundaryToken} tail`;
    const emojiSummary = `${"B".repeat(119)}🚀 done`;

    const scan1 = scanAndFreezeArtifactForShare({
      artifact: {
        artifactId: "art_hard_1",
        threadId: "th_h1",
        workerId: null,
        kind: "diagnosis",
        summary: longSummary,
        content: JSON.stringify({
          DATABASE_PASSWORD: jsonSecret,
          "x-api-key": apiKeyVal,
          db: "postgres://admin:S3cr3tP4ss@db.internal:5432/prod",
          redis: "redis://:R3d1sP4ssW0rd!@cache.internal:6379",
          winPath: "D:/project/otto/src/index.ts",
          rootPath: "/root/.ssh/id_rsa",
        }),
        baseSha: null,
        headSha: null,
        files: [],
        metadata: { captions: { "shot-1.png": "ok" } },
        byteLength: 300,
        sha256: "a".repeat(64),
        createdAt: 1_700_000_000_000,
      },
    });
    expect(scan1.status).toBe("flagged");
    // Cross-120 boundary token in summary is redacted BEFORE truncation and NOT double-counted.
    expect(scan1.snapshot.title).toContain("[REDACTED]");
    expect(scan1.snapshot.title).not.toContain("ghp_12345");
    expect(scan1.findings.find((f) => f.category === "provider_token")?.count).toBe(1);
    expect(scan1.findings.find((f) => f.category === "high_entropy_assignment")?.count).toBe(2);
    expect(scan1.findings.find((f) => f.category === "url_credentials")?.count).toBe(2);
    expect(scan1.snapshot.content).not.toContain(jsonSecret);
    expect(scan1.snapshot.content).not.toContain(apiKeyVal);
    expect(scan1.snapshot.content).toContain("postgres://[REDACTED]@[REDACTED_HOST]/prod");
    expect(scan1.snapshot.content).toContain("redis://[REDACTED]@[REDACTED_HOST]");
    expect(scan1.snapshot.content).not.toContain("db.internal");
    expect(scan1.snapshot.content).not.toContain("cache.internal");
    expect(scan1.snapshot.content).not.toContain("D:/project/otto");
    expect(scan1.snapshot.content).not.toContain("/root/.ssh");
    // Summary finding appears in preview header too.
    expect(scan1.previewText).toContain("Summary:");

    // Emoji at UTF-16 boundary 119-120 does not leave a lone high surrogate.
    const emojiScan = scanAndFreezeArtifactForShare({
      artifact: {
        artifactId: "art_hard_emoji",
        threadId: "th_h1",
        workerId: null,
        kind: "blueprint",
        summary: emojiSummary,
        content: "clean",
        baseSha: null,
        headSha: null,
        files: [],
        metadata: null,
        byteLength: 5,
        sha256: "b".repeat(64),
        createdAt: 1_700_000_000_000,
      },
    });
    const lastCode = emojiScan.snapshot.title.charCodeAt(emojiScan.snapshot.title.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);

    // S3: Common machine names (`assets`, `png`, `main`, `body`) never corrupt HTML tags or `./assets/`,
    // and longest-first ordering prevents `mac.prod` -> `mac.[REDACTED_MACHINE]`.
    const htmlScan = scanAndFreezeArtifactForShare({
      artifact: {
        artifactId: "art_hard_html",
        threadId: "th_h1",
        workerId: null,
        kind: "html_report",
        summary: "UI report",
        content:
          '<!doctype html><html><head><!-- <body> --><script>const s = "<body>";</script><meta name="a>b" http-equiv=" &#114;efresh " content="0;url=https://evil.example"></head><body data-x="1>2"><main><img src=./assets/shot-1.png><img srcset="./assets/shot-1.png, ./assets/shot-1.png 2x"><p>Built on mac.prod</p></main></body></html>',
        baseSha: null,
        headSha: null,
        files: [],
        metadata: { captions: { "shot-1.png": "ok" } },
        byteLength: 350,
        sha256: "c".repeat(64),
        createdAt: 1_700_000_000_000,
      },
      machineNames: ["prod", "mac.prod", "assets", "png", "main", "body"],
      assetMetas: [
        {
          assetId: "ast_1",
          artifactId: "art_hard_html",
          threadId: "th_h1",
          relKey: "shot-1.png",
          mimeType: "image/png",
          caption: "ok",
          byteLength: 68,
          sha256: "d".repeat(64),
          createdAt: 1_700_000_000_000,
        },
      ],
    });
    expect(htmlScan.status).toBe("clean");
    expect(htmlScan.snapshot.content).toContain("<main>");
    expect(htmlScan.snapshot.content).toContain("./assets/shot-1.png");
    expect(htmlScan.snapshot.content).toContain("Built on [REDACTED_MACHINE]");
    expect(htmlScan.snapshot.content).not.toContain("mac.[REDACTED_MACHINE]");

    // M4 + S4: HTML renderer strips entity/quoted-`>` refresh meta, rewrites unquoted & srcset assets,
    // injects banner ONLY after real `<body data-x="1>2">` (not inside comment or `<script>`).
    const tok = `sh1_${"Z".repeat(43)}`;
    const rendered = renderSharedHtmlArtifactResponse({
      snapshot: htmlScan.snapshot,
      includeAssets: true,
      origin: BASE,
      token: tok,
      expiresAt: Date.now() + 3_600_000,
    });
    expect(rendered.status).toBe(200);
    return rendered.text().then((body) => {
      expect(body).not.toContain("http-equiv");
      expect(body).toContain(`src=${BASE}/s/${tok}/assets/shot-1.png>`);
      expect(body).toContain(`srcset="${BASE}/s/${tok}/assets/shot-1.png, ${BASE}/s/${tok}/assets/shot-1.png 2x"`);
      expect(body).toContain('<!-- <body> --><script>const s = "<body>";</script>');
      expect(body).toContain('<body data-x="1>2"><div id="__otto_ro_share_banner"');

      // Body-less HTML5 document places banner after `</head>`, never before `<!doctype html>`.
      const bodyless = renderSharedHtmlArtifactResponse({
        snapshot: {
          ...htmlScan.snapshot,
          content: "<!doctype html><html><head><title>X</title></head><h1>No body tag</h1></html>",
        },
        includeAssets: false,
        origin: BASE,
        token: tok,
        expiresAt: Date.now() + 3_600_000,
      });
      return bodyless.text().then((blHtml) => {
        expect(blHtml.startsWith("<!doctype html>")).toBe(true);
        expect(blHtml).toContain("</head><div id=\"__otto_ro_share_banner\"");
      });
    }).then(() => {
      // M3: Linear-time ReDoS guard on 60 KiB adversarial inputs completes well under 500ms.
      const started = Date.now();
      const redosPayload = `https://${"a:".repeat(15_000)}\n${"a.".repeat(15_000)}`;
      const res = scanAndFreezeArtifactForShare({
        artifact: {
          artifactId: "art_redos",
          threadId: "th_h1",
          workerId: null,
          kind: "blueprint",
          summary: "ReDoS guard",
          content: redosPayload,
          baseSha: null,
          headSha: null,
          files: [],
          metadata: null,
          byteLength: redosPayload.length,
          sha256: "e".repeat(64),
          createdAt: 1_700_000_000_000,
        },
      });
      expect(res.status).toBe("clean");
      expect(Date.now() - started).toBeLessThan(500);
    });
  });

  it("enforces S1 origin immutability, U2 separate asset rate limit, S6 redacted titleOverride, S8 includeAssets=0 retention, and negative HTTP 400/403/404 paths", async () => {
    const pngBytes = Uint8Array.from(atob(PNG_1X1_B64), (c) => c.charCodeAt(0));
    const pngSha = await sha256Hex(pngBytes);
    const htmlId = "art_hard_asset_1";
    let flaggedId = "";
    let threadId = "";
    const envSecret = "Tr9$kLm2#xQ8vPz4!wN7qB5";

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const t = ledger.threads.create({ title: "Hardening HTTP", goal: "http & retention checks" });
      threadId = t.threadId;
      ledger.workers.register({
        workerId: "w_hard_1",
        threadId,
        deviceId: "dev_h1",
        repoId: "r_h1",
        agent: "pi",
        mode: "write",
        cmdId: "c_h1",
      });
      const htmlRaw = new TextEncoder().encode('<html><body><img src="./assets/shot-1.png"></body></html>');
      const htmlSha = await sha256Hex(htmlRaw);
      ledger.artifacts.stageUpload({
        workerId: "w_hard_1",
        artifactId: htmlId,
        threadId,
        itemKind: "html",
        artifactKind: "html_report",
        mimeType: "text/html",
        byteLength: htmlRaw.byteLength,
        sha256: htmlSha,
        contentBase64: bytesToBase64(htmlRaw),
      });
      ledger.artifacts.stageUpload({
        workerId: "w_hard_1",
        artifactId: htmlId,
        threadId,
        itemKind: "asset",
        relKey: "shot-1.png",
        mimeType: "image/png",
        byteLength: pngBytes.byteLength,
        sha256: pngSha,
        contentBase64: PNG_1X1_B64,
      });
      ledger.artifacts.bindStagedReportArtifact({
        workerId: "w_hard_1",
        threadId,
        status: "done",
        summary: "Asset limit test",
        manifest: { artifactId: htmlId, kind: "html_report", sha256: htmlSha, relKeys: ["shot-1.png"], captions: {}, omitted: [] },
      });

      // S9: metadata with PEM markers across fields does not corrupt metadataJson.
      const pemMetaArt = ledger.artifacts.store({
        threadId,
        kind: "blueprint",
        summary: "Safe metadata",
        content: "Clean body",
        metadata: {
          a: "-----BEGIN PRIVATE KEY-----part1",
          b: { c: "part2-----END PRIVATE KEY-----", api_key: "supersecret" },
        },
      });
      expect(pemMetaArt.metadata).not.toBeNull();
      expect((pemMetaArt.metadata as { b?: { api_key?: string } })?.b?.api_key).toBe("[REDACTED]");

      flaggedId = ledger.artifacts.store({
        threadId,
        kind: "diagnosis",
        summary: "Flagged for recent auth check",
        content: `DATABASE_PASSWORD=${envSecret}`,
      }).artifactId;
    });

    const { cookie, csrf } = await passwordLogin();

    // Negative HTTP checks: missing CSRF -> 403, missing artifact -> 404, invalid shareId -> 400, missing ULID shareId -> 404.
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/artifacts/${htmlId}/share`, {
          method: "POST",
          headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": "wrong-csrf" },
          body: JSON.stringify({ ttl: "7d" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/artifacts/art_does_not_exist/share`, {
          method: "POST",
          headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
          body: JSON.stringify({ ttl: "7d" }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/artifacts/shares/shr_bad/revoke`, {
          method: "POST",
          headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
          body: "{}",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/artifacts/shares/shr_01ARZ3NDEKTSV4RRFFQ69G5FAV/revoke`, {
          method: "POST",
          headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
          body: "{}",
        })
      ).status,
    ).toBe(404);

    // Recent password session receives `requiresReauth: false` on 409 flagged preview.
    const recent409 = await SELF.fetch(`${BASE}/app/api/artifacts/${flaggedId}/share`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ ttl: "1h", titleOverride: `Leak ${envSecret} title` }),
    });
    expect(recent409.status).toBe(409);
    const recent409Body = (await recent409.json()) as { requiresReauth: boolean; preview: string };
    expect(recent409Body.requiresReauth).toBe(false);

    // S6: Confirming with a sensitive `titleOverride` persists the REDACTED title in DB and view.
    const confirmedWithTitle = await SELF.fetch(`${BASE}/app/api/artifacts/${flaggedId}/share`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({
        ttl: "1h",
        titleOverride: `DATABASE_PASSWORD=${envSecret}`,
        confirmHighRiskRedaction: true,
      }),
    });
    expect(confirmedWithTitle.status).toBe(201);
    const confirmedJson = (await confirmedWithTitle.json()) as { share: { shareId: string; title: string } };
    expect(confirmedJson.share.title).toContain("[REDACTED]");
    expect(confirmedJson.share.title).not.toContain(envSecret);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const row = (instance as unknown as { ledger: Ledger }).ledger.artifactShares.getById(confirmedJson.share.shareId)!;
      expect(row.titleOverride).not.toContain(envSecret);
      expect(row.titleOverride).toContain("[REDACTED]");
    });

    // S1: Anonymous `/s/:token` probe with another Host MUST NOT mutate `sh_deploy.origin`.
    const rogueProbe = await SELF.fetch(`https://evil-attacker.example/s/sh1_${"E".repeat(43)}`, {
      headers: { "CF-Connecting-IP": nextIp() },
    });
    expect(rogueProbe.status).toBe(404);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const row = sqlOf(instance)<{ origin: string }>`SELECT origin FROM sh_deploy WHERE id = 1`[0];
      expect(row?.origin).toBe(BASE);
    });

    // U2: Image assets use WEBHOOK_RATE_LIMITER (`share-asset:<ip>`, 120/60s), so 15 image loads from
    // a single IP succeed without hitting the 10/60s page rate limit.
    const htmlShareRes = await SELF.fetch(`${BASE}/app/api/artifacts/${htmlId}/share`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ ttl: "7d", includeAssets: true }),
    });
    expect(htmlShareRes.status).toBe(201);
    const htmlShareUrl = ((await htmlShareRes.json()) as { share: { url: string } }).share.url;
    const htmlTok = htmlShareUrl.split("/s/")[1]!;
    const sharedClientIp = nextIp();
    for (let i = 0; i < 15; i++) {
      const r = await SELF.fetch(`${BASE}/s/${htmlTok}/assets/shot-1.png`, {
        headers: { "CF-Connecting-IP": sharedClientIp },
      });
      expect(r.status).toBe(200);
    }

    // S8: Active share with `includeAssets = 0` does NOT exempt archived thread assets from retention pruning.
    const retId = env.Steward.idFromName(`test-081-noasset-ret-${crypto.randomUUID()}`);
    await runInDurableObject(env.Steward.get(retId), (instance: Steward) => {
      const sql = (instance as unknown as { sql: SqlExecutor }).sql.bind(instance);
      const execSql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      const tx = <T>(fn: () => T): T =>
        (instance as unknown as { ctx: DurableObjectState }).ctx.storage.transactionSync(fn);
      runMigrations(sql, MIGRATIONS, tx);
      const now = Date.now();
      const old8d = now - 8 * 86_400_000;
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const tArch = ledger.threads.create({ title: "NoAsset Archived", goal: "test" });
      sql`UPDATE sh_thread SET archived = 1, archivedAt = ${old8d} WHERE threadId = ${tArch.threadId}`;
      sql`INSERT INTO sh_artifact (artifactId, threadId, kind, summary, content, byteLength, sha256, createdAt) VALUES ('art_na', ${tArch.threadId}, 'html_report', 's', '<html></html>', 13, ${"a".repeat(64)}, ${old8d})`;
      execSql.exec(
        "INSERT INTO sh_artifact_asset (assetId, artifactId, threadId, relKey, mimeType, caption, byteLength, sha256, contentBlob, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "ast_na", "art_na", tArch.threadId, "shot-1.png", "image/png", null, pngBytes.byteLength, "b".repeat(64), pngBytes, old8d,
      );
      sql`
        INSERT INTO sh_artifact_share (shareId, artifactId, threadId, tokenSha256, tokenEnc, frozenSnapshotJson, includeAssets, origin, expiresAt, createdAt)
        VALUES ('shr_na', 'art_na', ${tArch.threadId}, ${"7".repeat(64)}, 'v2.enc', '{}', 0, 'owner', ${now + 86_400_000}, ${old8d})
      `;
      const retention = createRetentionStore({ sql, tx, now: () => now });
      expect(retention.prune({ nowMs: now, dryRun: false }).archivedArtifactAssets).toBe(1);
    });
  });

  it("enforces M5 webhook event filter, M8/U1 no orphan share without write token, M6 shareflagged unread+critical+no external snippet leak, and html_report autoShare", async () => {
    const { cookie, csrf } = await passwordLogin();
    const enableRes = await SELF.fetch(`${BASE}/app/api/settings/auto-share`, {
      method: "PUT",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({
        enabled: true,
        kinds: ["html_report", "review_verdict"],
        ttl: "7d",
        targets: ["pr_comment", "outbound_webhook"],
      }),
    });
    expect(enableRes.status).toBe(200);

    // M5 + M8/U1: Webhook subscribed ONLY to `worker_report` (not `card`/`*`) + PR watch WITHOUT write token
    // creates ZERO orphan shares and returns `no_target`.
    let threadId = "";
    const publicWebhookUrl = ["https:", "", "hooks.public.example", "hardening-hook"].join("/");
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const t = ledger.threads.create({ title: "No-Orphan Thread", goal: "verify target gating" });
      threadId = t.threadId;

      const prWatches = (instance as unknown as { prWatches: PrWatchService }).prWatches;
      const deps = (prWatches as unknown as { deps: PrWatchDeps }).deps;
      deps.read = async (): Promise<EvidenceResult> => ({
        ok: true,
        evidence: { head: "a".repeat(40), state: "success", checks: 1, failed: 0, pending: 0 },
      });
      await prWatches.create({
        id: "pw_no_token",
        threadId,
        url: "https://github.com/example/otto/pull/101",
      });

      instance.outboundWebhooks.upsert({
        id: "wh_report_only",
        kind: "generic",
        url: publicWebhookUrl,
        secret: "sec-1",
        events: ["worker_report"],
      });

      const art = ledger.artifacts.store({
        threadId,
        kind: "review_verdict",
        summary: "No matching target",
        content: "Clean body",
      });
      const res = await instance.triggerAutoShareForTest(art.artifactId);
      expect(res).toEqual({ action: "no_target" });
      expect(ledger.artifactShares.list({ artifactId: art.artifactId })).toHaveLength(0);
    });

    // M6: `shareflagged:` is critical tier, marks thread unread, and strips `脱敏预览摘录：` from external webhooks!
    expect(classifyOutboundTier({ id: "shareflagged:art_1", questionId: null }, {})).toBe("critical");
    const secretVal = "Tr9$kLm2#xQ8vPz4!wN7qB5";
    let flaggedId = "";
    const htmlReportId = "art_auto_html_rep_1";
    const pngBytes = Uint8Array.from(atob(PNG_1X1_B64), (c) => c.charCodeAt(0));
    const pngSha = await sha256Hex(pngBytes);

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      instance.outboundWebhooks.upsert({
        id: "wh_report_only",
        kind: "generic",
        url: publicWebhookUrl,
        secret: "sec-1",
        events: ["*"],
      });
      await instance.setOutboundWebhookCaptureForTest(true);
      instance.setAutoSharePrCommentCaptureForTest(true);
      ledger.threads.markRead(threadId);

      flaggedId = ledger.artifacts.store({
        threadId,
        kind: "review_verdict",
        summary: "Flagged verdict for leak check",
        content: `Sensitive context markers around STRIPE_LIVE_SECRET=${secretVal}`,
      }).artifactId;
      const flagRes = await instance.triggerAutoShareForTest(flaggedId);
      expect(flagRes.action === "flagged_card" || flagRes.action === "already_shared").toBe(true);
      expect(ledger.threads.get(threadId)?.unread).toBe(true);

      // Auto-share must not expose screenshots even if staged successfully.
      ledger.workers.register({
        workerId: "w_auto_html",
        threadId,
        deviceId: "dev_ah1",
        repoId: "r_ah1",
        agent: "pi",
        mode: "write",
        cmdId: "c_ah1",
      });
      const htmlRaw = new TextEncoder().encode('<!doctype html><html><body><img src="./assets/shot-1.png"></body></html>');
      const htmlSha = await sha256Hex(htmlRaw);
      ledger.artifacts.stageUpload({
        workerId: "w_auto_html",
        artifactId: htmlReportId,
        threadId,
        itemKind: "html",
        artifactKind: "html_report",
        mimeType: "text/html",
        byteLength: htmlRaw.byteLength,
        sha256: htmlSha,
        contentBase64: bytesToBase64(htmlRaw),
      });
      ledger.artifacts.stageUpload({
        workerId: "w_auto_html",
        artifactId: htmlReportId,
        threadId,
        itemKind: "asset",
        relKey: "shot-1.png",
        mimeType: "image/png",
        byteLength: pngBytes.byteLength,
        sha256: pngSha,
        contentBase64: PNG_1X1_B64,
      });
      const bound = ledger.artifacts.bindStagedReportArtifact({
        workerId: "w_auto_html",
        threadId,
        status: "done",
        summary: "Auto-shared visual report",
        manifest: { artifactId: htmlReportId, kind: "html_report", sha256: htmlSha, relKeys: ["shot-1.png"], captions: {}, omitted: [] },
      });
      expect(bound.rejected).toBe(false);
    });

    await waitForAutoShare(htmlReportId);
    await waitWhileOutboundPending();

    // External webhook for `shareflagged:` MUST NOT contain the `脱敏预览摘录：` excerpt or raw secret!
    const deliveries = await ownerStub().recordedOutboundWebhooksForTest();
    const flaggedHook = deliveries.find((d) => d.body.includes(flaggedId));
    expect(flaggedHook).toBeDefined();
    expect(flaggedHook!.body).not.toContain("脱敏预览摘录：");
    expect(flaggedHook!.body).not.toContain("Sensitive context markers");
    expect(flaggedHook!.body).not.toContain(secretVal);

    // Local sh_outbound row still keeps the redacted preview for the authenticated Owner Workspace!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const localCard = sqlOf(instance)<{ payload: string }>`SELECT payload FROM sh_outbound WHERE id = ${`shareflagged:${flaggedId}`}`[0];
      expect(localCard?.payload).toContain("脱敏预览摘录：");
      expect(localCard?.payload).toContain("[REDACTED]");
      expect(localCard?.payload).not.toContain(secretVal);
    });

    // The automatic snapshot excludes attached screenshots.
    const sharesRes = await SELF.fetch(`${BASE}/app/api/artifacts/shares?artifactId=${htmlReportId}`, {
      headers: { cookie },
    });
    const sharesJson = (await sharesRes.json()) as { shares: Array<{ url: string; origin: string }> };
    expect(sharesJson.shares).toHaveLength(1);
    expect(sharesJson.shares[0]!.origin).toBe("auto");
    const autoTok = sharesJson.shares[0]!.url.split("/s/")[1]!;
    const autoAssetRes = await SELF.fetch(`${BASE}/s/${autoTok}/assets/shot-1.png`, {
      headers: { "CF-Connecting-IP": nextIp() },
    });
    expect(autoAssetRes.status).toBe(404);
    const page = await SELF.fetch(BASE + "/s/" + autoTok);
    expect(page.headers.get("content-security-policy")).toContain("img-src 'none'");
    expect(await page.text()).not.toContain("shot-1.png");
  });

  it("enforces ADR-0019 review fixes (M1 anchored placeholder, M2 HTML attr stripping, M3 auto-share reauth, S11/S12/S13/S14)", async () => {
    // M1: mixed-class high-entropy value containing placeholder substring (`example_...`) is FLAGGED!
    const m1Scan = scanAndFreezeArtifactForShare({
      artifact: {
        artifactId: "art_rev_m1",
        threadId: "th_rev",
        workerId: null,
        kind: "diagnosis",
        summary: "M1 placeholder bypass check",
        content: [
          "API_SECRET=example_Pr0d$9xL2#qW8vPz4!",
          "JWT=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
          `STRIPE=${["sk", "live", "51AbCdEfGhIjKlMnOpQrStUv"].join("_")}`,
          "TMP=/tmp/otto-secret/config.json",
          "LAN=http://10.0.0.5:8080/health",
        ].join("\n"),
        baseSha: null,
        headSha: null,
        files: [{ path: "/Users/alice/repo/secret.ts", status: "M", insertions: 2, deletions: 0 }],
        metadata: null,
        byteLength: 260,
        sha256: "d".repeat(64),
        createdAt: 1_700_000_000_000,
      },
    });
    expect(m1Scan.status).toBe("flagged");
    expect(m1Scan.findings.some((f) => f.category === "high_entropy_assignment")).toBe(true);
    expect(m1Scan.findings.some((f) => f.category === "provider_token")).toBe(true);
    expect(m1Scan.snapshot.content).not.toContain("example_Pr0d");
    expect(m1Scan.snapshot.content).not.toContain("sk_live_51");
    expect(m1Scan.snapshot.content).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(m1Scan.snapshot.content).not.toContain("/tmp/otto-secret");
    expect(m1Scan.snapshot.content).not.toContain("10.0.0.5");
    // S13: files[] appear in flagged confirmation preview!
    expect(m1Scan.previewText).toContain("Files:");
    expect(m1Scan.previewText).toContain("[REDACTED_PATH]");

    // M2: HTML machine-name stripping redacts human attributes (`title`, `alt`) while preserving `<script>` code and bare `<`.
    const m2Scan = scanAndFreezeArtifactForShare({
      artifact: {
        artifactId: "art_rev_m2",
        threadId: "th_rev",
        workerId: null,
        kind: "html_report",
        summary: "M2 HTML scan",
        content:
          '<!doctype html><html><body><p title="mac-prod">x < y on mac-prod</p><script>const x = "mac-prod";</script></body></html>',
        baseSha: null,
        headSha: null,
        files: [],
        metadata: null,
        byteLength: 120,
        sha256: "e".repeat(64),
        createdAt: 1_700_000_000_000,
      },
      machineNames: ["mac-prod"],
    });
    expect(m2Scan.snapshot.content).toContain('title="[REDACTED_MACHINE]"');
    expect(m2Scan.snapshot.content).toContain("x < y on [REDACTED_MACHINE]");
    expect(m2Scan.snapshot.content).toContain('<script>const x = "mac-prod";</script>');

    // S12: `</script foo>` closes raw-text mode so trailing `<meta http-equiv="refresh">` is stripped!
    const s12Resp = renderSharedHtmlArtifactResponse({
      token: "sh1_" + "A".repeat(43),
      includeAssets: false,
      snapshot: {
        version: 1,
        artifactId: "art_rev_s12",
        kind: "html_report",
        title: "S12",
        summary: "S12",
        content:
          '<html><head><script>1</script foo><meta http-equiv="refresh" content="0;url=https://evil.example"></head><body>ok</body></html>',
        baseSha: null,
        headSha: null,
        files: [],
        assets: [],
        artifactCreatedAt: 1_700_000_000_000,
        frozenAt: 1_700_000_000_000,
        redactedHighRisk: false,
      },
      expiresAt: 1_800_000_000_000,
      origin: BASE,
    });
    const s12Html = await s12Resp.text();
    expect(s12Html).not.toContain("evil.example");
    expect(s12Html).not.toMatch(/http-equiv\s*=\s*["']?refresh/i);

    // M3: `PUT /app/api/settings/auto-share` requires recent strong sign-in (403 reauth_required on link session).
    const recent = await passwordLogin();
    const link = await linkLogin();
    const linkAutoShare = await SELF.fetch(`${BASE}/app/api/settings/auto-share`, {
      method: "PUT",
      headers: { cookie: link.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": link.csrf },
      body: JSON.stringify({ enabled: true, kinds: ["html_report"], ttl: "7d", targets: ["outbound_webhook"] }),
    });
    expect(linkAutoShare.status).toBe(403);
    expect(await linkAutoShare.json()).toEqual({ error: "reauth_required" });
    const recentAutoShare = await SELF.fetch(`${BASE}/app/api/settings/auto-share`, {
      method: "PUT",
      headers: { cookie: recent.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": recent.csrf },
      body: JSON.stringify({ enabled: false, kinds: ["html_report"], ttl: "7d", targets: ["outbound_webhook"] }),
    });
    expect(recentAutoShare.status).toBe(200);

    // S14: >100 newer revoked shares never push an older active share off `artifactShares.list()`.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const now = Date.now();
      const sql = sqlOf(instance);
      const snapStub = JSON.stringify({
        version: 1,
        artifactId: "art_s14",
        kind: "blueprint",
        title: "Old Active",
        summary: "Old Active",
        content: "clean",
        baseSha: null,
        headSha: null,
        files: [],
        assets: [],
        artifactCreatedAt: now,
        frozenAt: now,
        redactedHighRisk: false,
      });
      sql`INSERT INTO sh_artifact_share (shareId, artifactId, threadId, tokenSha256, tokenEnc, titleOverride, frozenSnapshotJson, includeAssets, origin, expiresAt, viewCount, lastViewedAt, revokedAt, createdAt)
          VALUES ('shr_active_old', 'art_s14', 'th_s14', ${"a".repeat(64)}, 'enc', NULL, ${snapStub}, 1, 'owner', ${now + 3_600_000}, 0, NULL, NULL, ${now - 500_000})`;
      for (let i = 0; i < 105; i++) {
        const sid = `shr_rev_${String(i).padStart(3, "0")}`;
        const hash = String(i).padStart(64, "b");
        sql`INSERT INTO sh_artifact_share (shareId, artifactId, threadId, tokenSha256, tokenEnc, titleOverride, frozenSnapshotJson, includeAssets, origin, expiresAt, viewCount, lastViewedAt, revokedAt, createdAt)
            VALUES (${sid}, 'art_s14', 'th_s14', ${hash}, 'enc', NULL, ${snapStub}, 1, 'owner', ${now + 3_600_000}, 0, NULL, ${now}, ${now - 1000 + i})`;
      }
      const listed = ledger.artifactShares.list({ nowMs: now });
      expect(listed[0]?.shareId).toBe("shr_active_old");
    });
  });

  it("enforces ADR-0019 security hardening: linear-time ReDoS immunity (MF-9), HTML5 parser differentials (MF-10), entity-encoded secret bypasses (MF-11), strict placeholders & script-safe viewport injection", async () => {
    const now = 1_750_000_000_000;
    // MF-9: Adversarial backtracking inputs complete in linear time (<250 ms).
    const redosHost = "a.".repeat(1_500) + "notinternal";
    const redosData = "data:image/svg+xml;" + "a;".repeat(2_000) + "nocomma";
    const t0 = Date.now();
    for (const kind of ["html_report","html_decision"] as const) {
      const scan = scanAndFreezeArtifactForShare({ includeAssets:false, artifact:{
        artifactId:"inline",threadId:"t",workerId:null,kind,summary:"Safe",
        content:'<img src="data:image/png;base64,cGl4ZWxz">',baseSha:null,headSha:null,files:[],
        byteLength:50,sha256:"a".repeat(64),createdAt:now,
      }});
      expect(scan.status).toBe("flagged");
      expect(scan.previewText).toContain("截图像素未自动脱敏");
      expect(scan.findings).toContainEqual({category:"embedded_image",count:1});
      expect(scan.snapshot.content).not.toContain("cGl4ZWxz");
    }
    const perfScan = scanAndFreezeArtifactForShare({
      artifact: {
        artifactId: "art_mf9_perf",
        threadId: "th_mf9",
        workerId: null,
        kind: "html_report",
        summary: "Perf",
        content: `<p>${redosHost}</p><p>${redosData}</p><p>db.prod.internal:5432</p>`,
        baseSha: null,
        headSha: null,
        files: [],
        byteLength: 5000,
        sha256: "a".repeat(64),
        createdAt: now,
      },
      nowMs: now,
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(perfScan.snapshot.content).toContain("[REDACTED_HOST]");
    expect(perfScan.snapshot.content).not.toContain("db.prod.internal");

    // MF-11 + SF-5: HTML-encoded `&amp;X-Amz-Signature=`, `data&#58;image/svg+xml`, and hex-tailed `example_<hex>` are ALL flagged & redacted!
    const bypassScan = scanAndFreezeArtifactForShare({
      artifact: {
        artifactId: "art_mf11",
        threadId: "th_mf11",
        workerId: null,
        kind: "html_report",
        summary: "Bypass test",
        content: [
          '<a href="https://bucket.example/obj?foo=1&amp;X-Amz-Signature=abcdef0123456789abcdef">dl</a>',
          '<img src="data&#58;image/svg+xml;base64,PHN2Zz4=">',
          'API_TOKEN="example_9f8e7d6c5b4a3210"',
          'SAFE_TOKEN="EXAMPLE_PLACEHOLDER_VALUE"',
          '<!-->mac-secret-box<div x=a">mac-secret-box</div>',
          '<script/>const mac_secret_box = "mac-secret-box";</script>',
        ].join("\n"),
        baseSha: null,
        headSha: null,
        files: [],
        byteLength: 400,
        sha256: "b".repeat(64),
        createdAt: now,
      },
      machineNames: ["mac-secret-box"],
      nowMs: now,
    });
    expect(bypassScan.status).toBe("flagged");
    expect(bypassScan.snapshot.content).not.toContain("abcdef0123456789abcdef");
    expect(bypassScan.snapshot.content).not.toContain("PHN2Zz4=");
    expect(bypassScan.snapshot.content).not.toContain("example_9f8e7d6c5b4a3210");
    expect(bypassScan.snapshot.content).toContain("EXAMPLE_PLACEHOLDER_VALUE");
    // MF-10 in share scanner: machine name after `<!-->` and `<div x=a">` IS stripped, while `<script/>...` raw-text is preserved!
    expect(bypassScan.snapshot.content).toContain('<!-->[REDACTED_MACHINE]<div x=a">[REDACTED_MACHINE]</div>');
    expect(bypassScan.snapshot.content).toContain('<script/>const mac_secret_box = "mac-secret-box";</script>');

    // MF-10 + SF-4 in renderSharedHtmlArtifactResponse: strips refresh after HTML5 differentials and never corrupts `<script>"<head>"</script>`.
    const renderResp = renderSharedHtmlArtifactResponse({
      token: "sh1_" + "B".repeat(43),
      includeAssets: false,
      snapshot: {
        version: 1,
        artifactId: "art_mf10_render",
        kind: "html_report",
        title: "MF10",
        summary: "MF10",
        content: [
          "<!doctype html><html><head>",
          '<script>const tpl = "<head><body>";</script>',
          '<!--><meta http-equiv="refresh" content="0;url=https://evil-a.example">',
          '<!-- c --!><meta http-equiv="refresh" content="0;url=https://evil-b.example">',
          '<div x=a"><meta http-equiv="refresh" content="0;url=https://evil-c.example"></div>',
          "</head><body><p>ok</p></body></html>",
        ].join(""),
        baseSha: null,
        headSha: null,
        files: [],
        assets: [],
        artifactCreatedAt: now,
        frozenAt: now,
        redactedHighRisk: false,
      },
      expiresAt: now + 3_600_000,
      origin: BASE,
    });
    const renderedHtml = await renderResp.text();
    expect(renderedHtml).not.toContain("evil-a.example");
    expect(renderedHtml).not.toContain("evil-b.example");
    expect(renderedHtml).not.toContain("evil-c.example");
    // Script literal `"<head><body>"` stays completely intact!
    expect(renderedHtml).toContain('const tpl = "<head><body>";');
    expect(renderedHtml).toContain('<head><meta name="viewport" content="width=device-width,initial-scale=1">');
  });
});
