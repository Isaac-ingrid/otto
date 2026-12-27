// ADR-0031 Steward dual-runtime integration tests (`workerd` and Node 24):
// - Migration 079 (`sh_artifact_asset`, `sh_artifact_upload_staging`) + 7d archived asset retention + active-share exemption
// - Staging quotas (magic bytes, sha256, 6-asset limit, per-worker ceiling), cross-thread hijack prevention, dedup, replay `missing`
// - `html_decision` rejection without `needs_decision` or 2..6 unique options
// - Authenticated `GET /app/api/artifacts/:id/frame-url` -> `/artifact-frame/:id` -> `/artifact-asset/:id/:relKey` round-trip, CSP, malformed `%` 403, burst non-429
// - End-to-end `needs_decision` + `html_decision` report card buttons, snapshot `htmlDecision` metadata, `note` relay to worker, and `done_report` zero `/link/wl1.*` leak
// - `formatIncrementalBlindReReviewPrompt` Round >= 2 visual report manifest propagation
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createRetentionStore } from "../src/ledger-retention.ts";
import { formatIncrementalBlindReReviewPrompt } from "../src/quality-gates.ts";
import { MIGRATIONS, runMigrations, type SqlExecutor } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import { eventWakeText } from "../src/wake-text.ts";
import { configureAndBind, ownerStub, resetLedgerState, webLogin } from "./helpers.ts";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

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

describe("ADR-0031 sandboxed HTML artifacts, storage security, signed preview routes, and decision cards", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("migration 079 retention prunes 7d archived assets & 24h staging while exempting assets referenced by an active share", async () => {
    const id = env.Steward.idFromName(`test-079-ret-${crypto.randomUUID()}`);
    const stub = env.Steward.get(id);
    await runInDurableObject(stub, async (instance: Steward) => {
      const sql = (instance as unknown as { sql: SqlExecutor }).sql.bind(instance);
      const execSql = (instance as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      const tx = <T>(fn: () => T): T =>
        (instance as unknown as { ctx: DurableObjectState }).ctx.storage.transactionSync(fn);
      runMigrations(sql, MIGRATIONS, tx);

      const now = Date.now();
      const old8d = now - 8 * 86_400_000;
      const old25h = now - 25 * 3_600_000;

      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const tArchived = ledger.threads.create({ title: "已归档事项", goal: "test retention" });
      sql`UPDATE sh_thread SET archived = 1, archivedAt = ${old8d} WHERE threadId = ${tArchived.threadId}`;

      sql`
        INSERT INTO sh_artifact (artifactId, threadId, kind, summary, content, byteLength, sha256, createdAt)
        VALUES
          ('art_079_unshared', ${tArchived.threadId}, 'html_report', 'unshared html', '<html><body>ok</body></html>', 28, ${"a".repeat(64)}, ${old8d}),
          ('art_079_shared', ${tArchived.threadId}, 'html_report', 'shared html', '<html><body>ok</body></html>', 28, ${"b".repeat(64)}, ${old8d})
      `;
      sql`
        INSERT INTO sh_artifact_share (
          shareId, artifactId, threadId, tokenSha256, tokenEnc, frozenSnapshotJson,
          includeAssets, origin, expiresAt, revokedAt, createdAt
        )
        VALUES (
          'shr_active_1', 'art_079_shared', ${tArchived.threadId}, ${"9".repeat(64)}, 'v2.enc', '{}',
          1, 'owner', ${now + 86_400_000}, NULL, ${old8d}
        )
      `;
      const pngBytes = Uint8Array.from(atob(PNG_1X1_B64), (c) => c.charCodeAt(0));
      const hiBytes = new TextEncoder().encode("hi");
      execSql.exec(
        "INSERT INTO sh_artifact_asset (assetId, artifactId, threadId, relKey, mimeType, caption, byteLength, sha256, contentBlob, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "ast_unshared", "art_079_unshared", tArchived.threadId, "shot-1.png", "image/png", "cap", pngBytes.byteLength, "c".repeat(64), pngBytes, old8d,
      );
      execSql.exec(
        "INSERT INTO sh_artifact_asset (assetId, artifactId, threadId, relKey, mimeType, caption, byteLength, sha256, contentBlob, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "ast_shared", "art_079_shared", tArchived.threadId, "shot-1.png", "image/png", "cap", pngBytes.byteLength, "d".repeat(64), pngBytes, old8d,
      );
      execSql.exec(
        "INSERT INTO sh_artifact_upload_staging (workerId, artifactId, itemKey, itemKind, relKey, mimeType, caption, byteLength, sha256, contentBlob, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "w_old", "art_079_stg", "html", "html", null, "text/html", null, 2, "e".repeat(64), hiBytes, old25h,
      );

      const retention = createRetentionStore({ sql, tx, now: () => now });
      const dry = retention.prune({ nowMs: now, dryRun: true });
      expect(dry.archivedArtifactAssets).toBe(1);
      expect(dry.expiredArtifactStaging).toBe(1);

      const pruned = retention.prune({ nowMs: now, dryRun: false });
      expect(pruned.archivedArtifactAssets).toBe(1);
      expect(pruned.expiredArtifactStaging).toBe(1);

      // Shared asset survives; unshared asset pruned; both HTML rows stay.
      expect(sql<{ assetId: string }>`SELECT assetId FROM sh_artifact_asset`.map((r) => r.assetId)).toEqual(["ast_shared"]);
      expect(sql<{ artifactId: string }>`SELECT artifactId FROM sh_artifact`).toHaveLength(2);
    });
  });

  it("enforces stageUpload raster magic/sha/quotas/staging ceiling, prevents cross-thread hijack, and rejects invalid html_decision", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const t1 = ledger.threads.create({ title: "T1", goal: "g1" });
      const t2 = ledger.threads.create({ title: "T2", goal: "g2" });
      ledger.workers.register({ workerId: "w_sec_1", threadId: t1.threadId, deviceId: "dev_1", repoId: "r_1", agent: "pi", mode: "write", cmdId: "c1" });
      ledger.workers.register({ workerId: "w_sec_2", threadId: t2.threadId, deviceId: "dev_1", repoId: "r_1", agent: "pi", mode: "write", cmdId: "c2" });

      // Invalid magic (SVG disguised as image/png) rejected
      const svgBytes = new TextEncoder().encode("<svg></svg>");
      const badMagic = ledger.artifacts.stageUpload({
        workerId: "w_sec_1",
        artifactId: "art_079_sec1",
        threadId: t1.threadId,
        itemKind: "asset",
        relKey: "shot-1.png",
        mimeType: "image/png",
        byteLength: svgBytes.byteLength,
        sha256: await sha256Hex(svgBytes),
        contentBase64: bytesToBase64(svgBytes),
      });
      expect(badMagic).toMatchObject({ ok: false, code: "invalid_magic" });

      // sha256 mismatch rejected
      const pngBytes = Uint8Array.from(atob(PNG_1X1_B64), (c) => c.charCodeAt(0));
      const pngSha = await sha256Hex(pngBytes);
      const badSha = ledger.artifacts.stageUpload({
        workerId: "w_sec_1",
        artifactId: "art_079_sec1",
        threadId: t1.threadId,
        itemKind: "asset",
        relKey: "shot-1.png",
        mimeType: "image/png",
        byteLength: pngBytes.byteLength,
        sha256: "f".repeat(64),
        contentBase64: PNG_1X1_B64,
      });
      expect(badSha).toMatchObject({ ok: false, code: "sha256_mismatch" });

      // Valid HTML (with secret redacted on Steward side) + 1 asset + duplicate relKey dedup
      const htmlRaw = new TextEncoder().encode('<html><body><img src="./assets/shot-1.png"/> AKIAIOSFODNN7EXAMPLE</body></html>');
      const htmlSha = await sha256Hex(htmlRaw);
      expect(
        ledger.artifacts.stageUpload({
          workerId: "w_sec_1",
          artifactId: "art_079_sec1",
          threadId: t1.threadId,
          itemKind: "html",
          artifactKind: "html_report",
          mimeType: "text/html",
          byteLength: htmlRaw.byteLength,
          sha256: htmlSha,
          contentBase64: bytesToBase64(htmlRaw),
        }).ok,
      ).toBe(true);
      expect(
        ledger.artifacts.stageUpload({
          workerId: "w_sec_1",
          artifactId: "art_079_sec1",
          threadId: t1.threadId,
          itemKind: "asset",
          relKey: "shot-1.png",
          mimeType: "image/png",
          byteLength: pngBytes.byteLength,
          sha256: pngSha,
          contentBase64: PNG_1X1_B64,
        }).ok,
      ).toBe(true);

      const bound = ledger.artifacts.bindStagedReportArtifact({
        workerId: "w_sec_1",
        threadId: t1.threadId,
        status: "done",
        summary: "bound",
        manifest: {
          artifactId: "art_079_sec1",
          kind: "html_report",
          sha256: htmlSha,
          relKeys: ["shot-1.png", "shot-1.png", "shot-2.png"], // dup + missing
          captions: {},
          omitted: [],
        },
      });
      expect(bound.rejected).toBe(false);
      expect(bound.artifact?.content).toContain("[REDACTED_AWS_KEY]");
      expect(bound.manifest.relKeys).toEqual(["shot-1.png"]);
      expect(bound.manifest.missing).toEqual(["shot-2.png"]);
      // Metadata hash matches report manifest hash after redaction.
      expect((bound.artifact?.metadata as { sha256?: string })?.sha256).toBe(bound.manifest.sha256);

      // Cross-thread artifactId hijack refused.
      const hijack = ledger.artifacts.bindStagedReportArtifact({
        workerId: "w_sec_2",
        threadId: t2.threadId,
        status: "done",
        summary: "hijack",
        manifest: {
          artifactId: "art_079_sec1",
          kind: "html_report",
          sha256: htmlSha,
          relKeys: [],
          captions: {},
          omitted: [],
        },
      });
      expect(hijack.rejected).toBe(true);
      expect(hijack.artifact).toBeNull();
      expect(hijack.manifest.rejectedReason).toBe("artifact_id_conflict");

      // html_decision rejected when status !== needs_decision or options invalid.
      const badDecStatus = ledger.artifacts.bindStagedReportArtifact({
        workerId: "w_sec_2",
        threadId: t2.threadId,
        status: "done",
        summary: "bad dec",
        manifest: {
          artifactId: "art_079_baddec1",
          kind: "html_decision",
          sha256: htmlSha,
          relKeys: [],
          captions: {},
          decisionOptions: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
          omitted: [],
        },
      });
      expect(badDecStatus.rejected).toBe(true);
      expect(badDecStatus.manifest.rejectedReason).toContain("needs_decision");

      const badDecOpts = ledger.artifacts.bindStagedReportArtifact({
        workerId: "w_sec_2",
        threadId: t2.threadId,
        status: "needs_decision",
        summary: "dup opts",
        manifest: {
          artifactId: "art_079_baddec2",
          kind: "html_decision",
          sha256: htmlSha,
          relKeys: [],
          captions: {},
          decisionOptions: [{ id: "dup", label: "A" }, { id: "dup", label: "B" }],
          omitted: [],
        },
      });
      expect(badDecOpts.rejected).toBe(true);
      expect(badDecOpts.manifest.rejectedReason).toContain("2..6");

      // Per-worker staging row ceiling (16 rows max across distinct artifactIds).
      const smallHtml = new TextEncoder().encode("<html></html>");
      const smallSha = await sha256Hex(smallHtml);
      const smallB64 = bytesToBase64(smallHtml);
      for (let i = 0; i < 16; i++) {
        expect(
          ledger.artifacts.stageUpload({
            workerId: "w_sec_2",
            artifactId: `art_079_flood_${i}`,
            threadId: t2.threadId,
            itemKind: "html",
            artifactKind: "html_report",
            mimeType: "text/html",
            byteLength: smallHtml.byteLength,
            sha256: smallSha,
            contentBase64: smallB64,
          }).ok,
        ).toBe(true);
      }
      const flooded = ledger.artifacts.stageUpload({
        workerId: "w_sec_2",
        artifactId: "art_079_flood_16",
        threadId: t2.threadId,
        itemKind: "html",
        artifactKind: "html_report",
        mimeType: "text/html",
        byteLength: smallHtml.byteLength,
        sha256: smallSha,
        contentBase64: smallB64,
      });
      expect(flooded).toMatchObject({ ok: false, code: "over_count_limit" });
    });
  });

  it("authenticated /app/api/artifacts/:id/frame-url -> /artifact-frame -> /artifact-asset round-trip works with strict CSP, malformed-% 403, and >10 burst", async () => {
    const pngBytes = Uint8Array.from(atob(PNG_1X1_B64), (c) => c.charCodeAt(0));
    const pngSha = await sha256Hex(pngBytes);
    const htmlBytes = new TextEncoder().encode('<!doctype html><html><body><img src="./assets/shot-1.png"/></body></html>');
    const htmlSha = await sha256Hex(htmlBytes);

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const t = ledger.threads.create({ title: "Roundtrip", goal: "test preview" });
      ledger.workers.register({ workerId: "w_rt", threadId: t.threadId, deviceId: "dev_rt", repoId: "r_1", agent: "pi", mode: "write", cmdId: "c_rt" });
      ledger.artifacts.stageUpload({
        workerId: "w_rt",
        artifactId: "art_079_rt",
        threadId: t.threadId,
        itemKind: "html",
        artifactKind: "html_report",
        mimeType: "text/html",
        byteLength: htmlBytes.byteLength,
        sha256: htmlSha,
        contentBase64: bytesToBase64(htmlBytes),
      });
      ledger.artifacts.stageUpload({
        workerId: "w_rt",
        artifactId: "art_079_rt",
        threadId: t.threadId,
        itemKind: "asset",
        relKey: "shot-1.png",
        mimeType: "image/png",
        byteLength: pngBytes.byteLength,
        sha256: pngSha,
        contentBase64: PNG_1X1_B64,
      });
      ledger.artifacts.bindStagedReportArtifact({
        workerId: "w_rt",
        threadId: t.threadId,
        status: "done",
        summary: "visual ok",
        manifest: {
          artifactId: "art_079_rt",
          kind: "html_report",
          sha256: htmlSha,
          relKeys: ["shot-1.png"],
          captions: { "shot-1.png": "Main" },
          omitted: [],
        },
      });
    });

    const cookie = await webLogin();
    const mintRes = await SELF.fetch("https://example.com/app/api/artifacts/art_079_rt/frame-url", {
      headers: { cookie },
    });
    expect(mintRes.status).toBe(200);
    const minted = (await mintRes.json()) as { artifactId: string; url: string; expiresAt: number };
    expect(minted.artifactId).toBe("art_079_rt");
    expect(minted.url).toMatch(/^https:\/\/example\.com\/artifact-frame\/art_079_rt\?exp=\d+&sig=[0-9a-f]{64}$/);

    // Fetch frame WITHOUT cookies (cookie-blind).
    const frameRes = await SELF.fetch(minted.url);
    expect(frameRes.status).toBe(200);
    expect(frameRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    expect(frameRes.headers.get("content-security-policy")).toContain("connect-src 'none'");
    expect(frameRes.headers.get("content-security-policy")).toContain("img-src https://example.com/artifact-asset/art_079_rt/ data:");
    expect(frameRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(frameRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(frameRes.headers.get("cache-control")).toBe("no-store");

    const frameHtml = await frameRes.text();
    const assetUrlMatch = /(https:\/\/example\.com\/artifact-asset\/art_079_rt\/shot-1\.png\?exp=\d+&sig=[0-9a-f]{64})/.exec(frameHtml);
    expect(assetUrlMatch).not.toBeNull();

    // Fetch asset 12 times in a row -> must NOT hit the 10/60s LOGIN_RATE_LIMITER.
    for (let i = 0; i < 12; i++) {
      const assetRes = await SELF.fetch(assetUrlMatch![1]!);
      expect(assetRes.status).toBe(200);
      if (i === 0) {
        expect(assetRes.headers.get("content-type")).toBe("image/png");
        expect(assetRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
        const buf = new Uint8Array(await assetRes.arrayBuffer());
        expect(buf.byteLength).toBe(pngBytes.byteLength);
      }
    }

    // Malformed percent-encoding on public preview routes returns 403 (never 500 URIError).
    const badPctFrame = await SELF.fetch("https://example.com/artifact-frame/%E0%A4%A");
    expect(badPctFrame.status).toBe(403);
    const badPctAsset = await SELF.fetch("https://example.com/artifact-asset/art_079_rt/%ZZ");
    expect(badPctAsset.status).toBe(403);
  });

  it("wires needs_decision html_decision buttons + snapshot htmlDecision + note relay, prevents /link/wl1.* leak in done_report, and feeds Round 2 verifier", async () => {
    const htmlDecBytes = new TextEncoder().encode('<html><body><button data-otto-option="opt_a">Fast</button><button data-otto-option="opt_b">Safe</button></body></html>');
    const htmlDecSha = await sha256Hex(htmlDecBytes);
    const htmlRepBytes = new TextEncoder().encode("<html><body><h1>Done</h1></body></html>");
    const htmlRepSha = await sha256Hex(htmlRepBytes);

    let decisionThreadId = "";
    let doneThreadId = "";

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const tDec = ledger.threads.create({ title: "Decision Thread", goal: "pick architecture" });
      const tDone = ledger.threads.create({ title: "Done Visual Thread", goal: "verify UI" });
      decisionThreadId = tDec.threadId;
      doneThreadId = tDone.threadId;

      ledger.workers.register({ workerId: "w_dec", threadId: tDec.threadId, deviceId: "dev_1", repoId: "r_1", agent: "pi", mode: "write", cmdId: "c_dec" });
      ledger.workers.register({ workerId: "w_done", threadId: tDone.threadId, deviceId: "dev_1", repoId: "r_1", agent: "pi", mode: "write", cmdId: "c_done" });

      const sql = (instance as unknown as { sql: SqlExecutor }).sql.bind(instance);
      const emitInboxEvent = (workerId: string, seq: number, event: Record<string, unknown>) => {
        const ts = Date.now();
        sql`INSERT OR REPLACE INTO event_inbox (workerId, seq, payload, receivedAt) VALUES (${workerId}, ${seq}, ${JSON.stringify({ workerId, seq, ts, ...event })}, ${ts})`;
        sql`INSERT OR REPLACE INTO worker_ack (workerId, upTo, processedUpTo) VALUES (${workerId}, ${seq}, 0)`;
        ledger.applyPendingEvents();
      };

      ledger.artifacts.stageUpload({
        workerId: "w_dec",
        artifactId: "art_079_dec",
        threadId: tDec.threadId,
        itemKind: "html",
        artifactKind: "html_decision",
        mimeType: "text/html",
        byteLength: htmlDecBytes.byteLength,
        sha256: htmlDecSha,
        contentBase64: bytesToBase64(htmlDecBytes),
      });
      emitInboxEvent("w_dec", 1, {
        type: "report",
        status: "needs_decision",
        summary: "Choose layout strategy",
        question: "Which layout should we adopt?",
        artifactManifest: {
          artifactId: "art_079_dec",
          kind: "html_decision",
          sha256: htmlDecSha,
          relKeys: [],
          captions: {},
          decisionOptions: [
            { id: "opt_a", label: "Compact grid", summary: "Higher density" },
            { id: "opt_b", label: "Split drawer", summary: "More breathing room" },
          ],
          omitted: [],
        },
      });

      // Verify viewReport() parses artifactManifest and wake text includes decisionOptions.
      const storedDecReport = ledger.workers.reportBySeq("w_dec", 1);
      expect(storedDecReport?.artifactManifest?.artifactId).toBe("art_079_dec");
      const wake = eventWakeText({
        thread: ledger.threads.get(tDec.threadId),
        worker: ledger.workers.get("w_dec")!,
        machine: null,
        report: {
          status: "needs_decision",
          summary: "Choose layout strategy",
          changes: null,
          decisions: null,
          leftovers: null,
          tests: null,
          question: "Which layout should we adopt?",
          git: null,
          artifactManifest: storedDecReport?.artifactManifest ?? null,
        },
        notified: false,
        questionId: "q_w_dec_1",
      });
      expect(wake).toContain("opt_a=Compact grid");
      expect(wake).toContain("opt_b=Split drawer");

      // Fire fallback attention_report notification for w_dec.
      ledger.notifications.queue("q:q_w_dec_1", "attention_report", tDec.threadId, "w_dec", "q_w_dec_1");

      // Done report with html_report.
      ledger.artifacts.stageUpload({
        workerId: "w_done",
        artifactId: "art_079_done",
        threadId: tDone.threadId,
        itemKind: "html",
        artifactKind: "html_report",
        mimeType: "text/html",
        byteLength: htmlRepBytes.byteLength,
        sha256: htmlRepSha,
        contentBase64: bytesToBase64(htmlRepBytes),
      });
      emitInboxEvent("w_done", 1, {
        type: "report",
        status: "done",
        summary: "UI polish complete",
        artifactManifest: {
          artifactId: "art_079_done",
          kind: "html_report",
          sha256: htmlRepSha,
          relKeys: [],
          captions: {},
          omitted: [],
        },
      });

      await (instance as unknown as { drainNotifications: () => Promise<void> }).drainNotifications();
    });

    const cookie = await webLogin();
    const wsRes = await SELF.fetch("https://example.com/app/api/workspace", { headers: { cookie } });
    expect(wsRes.status).toBe(200);
    const snap = (await wsRes.json()) as {
      csrf: string;
      messages: Array<{ id: string; threadId: string | null; text?: string; card?: { buttons: Array<{ label: string; action?: string }> }; htmlDecision?: { artifactId: string; options: Array<{ id: string; label: string; action: string }> } }>;
      attention: Array<{ id: string; buttons: Array<{ label: string; action?: string }>; htmlDecision?: { artifactId: string; options: Array<{ id: string; action: string }> } }>;
    };

    // Done report message must mention visual report WITHOUT leaking /link/wl1.* token.
    const doneMsg = snap.messages.find((m) => m.threadId === doneThreadId && (m.text ?? "").includes("art_079_done"));
    expect(doneMsg).toBeDefined();
    expect(doneMsg?.text ?? "").not.toContain("/link/wl1.");

    // Decision card has native option buttons AND htmlDecision metadata in both messages[] and attention[].
    const decMsg = snap.messages.find((m) => m.threadId === decisionThreadId && m.htmlDecision?.artifactId === "art_079_dec");
    expect(decMsg).toBeDefined();
    expect(decMsg?.card?.buttons.map((b) => b.label)).toEqual(["Compact grid", "Split drawer"]);
    expect(decMsg?.htmlDecision?.options).toEqual([
      { id: "opt_a", label: "Compact grid", summary: "Higher density", action: "ask:q_w_dec_1:0" },
      { id: "opt_b", label: "Split drawer", summary: "More breathing room", action: "ask:q_w_dec_1:1" },
    ]);
    const decAttn = snap.attention.find((a) => a.id === decMsg!.id);
    expect(decAttn?.htmlDecision?.artifactId).toBe("art_079_dec");

    // Submit native card action WITH iframe annotation note -> must relay both option & note to worker outbox.
    const actRes = await SELF.fetch("https://example.com/app/api/actions", {
      method: "POST",
      headers: {
        cookie,
        origin: "https://example.com",
        "x-csrf-token": snap.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: "act_note_relay_1",
        cardId: decMsg!.id,
        action: "ask:q_w_dec_1:1",
        note: "- [button#opt_b] prefer wider drawer on desktop",
      }),
    });
    expect(actRes.status).toBe(202);

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const sql = (instance as unknown as { sql: SqlExecutor }).sql.bind(instance);
      const outbox = sql<{ payload: string }>`
        SELECT payload FROM outbox WHERE workerId = 'w_dec' ORDER BY cseq DESC LIMIT 5
      `;
      const combinedPayloads = outbox.map((r) => r.payload).join("\n");
      expect(combinedPayloads).toContain("Split drawer");
      expect(combinedPayloads).toContain("prefer wider drawer on desktop");
    });

    // Round >= 2 incremental blind re-review prompt carries visual report manifest.
    const r2Prompt = formatIncrementalBlindReReviewPrompt({
      round: 2,
      previousFindings: [
        { id: "F1", severity: "high", file: "ui/app.js", problem: "missing screenshot", requiredFix: "attach html_report" },
      ],
      contract: { requireVisualReport: true },
      visualReportSummary: "Updated UI screenshots",
      artifactManifest: {
        artifactId: "art_079_done",
        kind: "html_report",
        sha256: htmlRepSha,
        relKeys: ["shot-1.png"],
        captions: { "shot-1.png": "Fixed" },
        omitted: [],
      },
    });
    expect(r2Prompt).toContain("art_079_done");
    expect(r2Prompt).toContain("shot-1.png");

    // Review M5: public/signed `/artifact-frame/` and `/artifact-asset/` hits with a spoofed Host
    // MUST NOT overwrite the Steward's recorded `deployOrigin`.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      (instance as unknown as { web: { recordOrigin: (o: string) => void } }).web.recordOrigin("https://trusted.example.com");
    });
    const forgedFrame = await ownerStub().fetch(
      new Request("https://evil-spoof.example/artifact-frame/art_079_done?exp=1&sig=bad"),
    );
    expect(forgedFrame.status).toBe(403);
    const forgedAsset = await ownerStub().fetch(
      new Request("https://evil-spoof.example/artifact-asset/art_079_done/shot-1.png?exp=1&sig=bad"),
    );
    expect(forgedAsset.status).toBe(403);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const origin = (instance as unknown as { web: { origin: () => string | null } }).web.origin();
      expect(origin).toBe("https://trusted.example.com");
    });
  });
});
