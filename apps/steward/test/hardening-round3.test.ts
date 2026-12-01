// Focused regression tests for Round 3 hardening:
// - F9: `events_gap` cross-device guard, monotonic gap skip, buffered post-gap apply & idempotency.
// - Per-event isolated `applyPendingEvents` (corrupt/poison inbox row does not poison other workers).
// - S7: Outbound webhook SSRF hardening (IPv4/IPv6 mapped/ULA/NAT64/6to4/single-label/credentials/redirect:manual, no false-positive on fcm.googleapis.com).
// - S9: Outbound webhook `secretEnc` AES-GCM sealing via secretbox + lazy migration of legacy plaintext rows.
// - UI escape hatch snapshot (`thread.orchestration`), workspace.js safeUrl & 4401 guard, and Push F10 thread deep-link.
import { env, SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerKey } from "@isaac2ingrid/protocol";
import {
  computeGenericWebhookSignature,
  fanOutOutboundWebhooks,
  validateWebhookTargetUrl,
} from "../src/channel/webhooks.ts";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  webLogin,
} from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  serverKeys: () => Promise<ServerKey[]>;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

const ORIGIN = "https://example.com";

async function pollUntil(check: () => Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("pollUntil timed out");
}

describe("Round 3 Hardening (F9 events_gap, per-event isolation, S7 SSRF, S9 secretbox, UI & Push F10)", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("F9: handles events_gap with cross-device guard, advances ack past evicted range, applies buffered post-gap events, and stays idempotent", async () => {
    const macA = await pairFakeConnector("mac-a", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-a", name: "otto" }],
    });
    const macB = await pairFakeConnector("mac-b", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-b", name: "other" }],
    });

    const framesA: Array<Record<string, unknown>> = [];
    const framesB: Array<Record<string, unknown>> = [];
    await macA.connect();
    await macB.connect();
    macA.ws!.addEventListener("message", (ev) => {
      try {
        framesA.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      } catch {
        // ignore
      }
    });
    macB.ws!.addEventListener("message", (ev) => {
      try {
        framesB.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      } catch {
        // ignore
      }
    });

    let workerId = "";
    let threadId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const out = await instance.dispatcher.startWorker({
        prompt: "测试事件缺口恢复",
        repoRef: "otto",
        newTitle: "F9 缺口恢复",
        machineHint: "mac-a",
        agent: "pi",
        mode: "readonly",
        provenance: "user:msg_f9",
        cmdId: "tool:f9",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind !== "dispatched") return;
      workerId = out.workerId;
      threadId = out.threadId;
    });
    await macA.waitForCmds(1);

    // Send seq 1 (started), then skip seq 2..4 and send seq 5 (report) + seq 6 (settled)
    macA.send({
      t: "events",
      id: "ev-batch-1",
      batch: [
        { workerId, seq: 1, ts: Date.now(), type: "started", sessionId: "s-f9", cwd: "/tmp/f9" },
        { workerId, seq: 5, ts: Date.now(), type: "report", status: "done", summary: "缺口后完成汇总" },
        { workerId, seq: 6, ts: Date.now(), type: "settled", outcome: "reported" },
      ],
    });

    await pollUntil(async () =>
      framesA.some((f) => f.t === "resync" && f.workerId === workerId && f.from === 2),
    );

    // Worker is still running because seq 2..4 are missing
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(workerId)?.state).toBe("running");
    });

    // Cross-device events_gap from macB MUST be rejected with forbidden
    macB.send({ t: "events_gap", workerId, from: 2, to: 4 });
    await pollUntil(async () => framesB.some((f) => f.t === "error" && f.code === "forbidden"));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(workerId)?.state).toBe("running");
    });

    // Now owning connector macA reports evicted gap [2..4]
    macA.send({ t: "events_gap", workerId, from: 2, to: 4 });
    await pollUntil(async () =>
      framesA.some((f) => f.t === "events_ack" && f.workerId === workerId && f.upTo === 6),
    );

    let gapNotesCount = 0;
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(workerId)?.state).toBe("idle");
      const reports = instance.ledger.workers.reportsForWorker(workerId);
      expect(reports.at(-1)?.summary).toBe("缺口后完成汇总");
      const tl = instance.ledger.timeline.recent(threadId, 20);
      gapNotesCount = tl.filter((e) => e.text.includes("seq 2-4")).length;
      expect(gapNotesCount).toBe(1);
    });

    // Duplicate events_gap [2..4] is idempotent and does not spam timeline
    macA.send({ t: "events_gap", workerId, from: 2, to: 4 });
    await new Promise((r) => setTimeout(r, 80));
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const tl = instance.ledger.timeline.recent(threadId, 20);
      expect(tl.filter((e) => e.text.includes("seq 2-4")).length).toBe(gapNotesCount);
    });
  });

  it("isolates corrupt event_inbox rows per event so other workers and later seqs are never wedged", async () => {
    const mac = await pairFakeConnector("mac-iso", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-iso", name: "otto" }],
    });
    await mac.connect();

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "单条毒事件隔离", goal: "isolation", repoIds: ["repo-iso"] });
      const wBad = "w_iso_bad";
      const wGood = "w_iso_good";
      for (const wid of [wBad, wGood]) {
        instance.ledger.workers.register({
          workerId: wid,
          threadId: t.threadId,
          deviceId: mac.deviceId,
          repoId: "repo-iso",
          agent: "pi",
          mode: "readonly",
          cmdId: `cmd:${wid}`,
        });
        instance.sql`INSERT OR IGNORE INTO worker_ack (workerId, upTo, processedUpTo) VALUES (${wid}, 2, 0)`;
      }
      // Poison malformed JSON at seq 1 for wBad, followed by valid settled at seq 2
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wBad}, 1, ${"{not-valid-json"}, ${Date.now()})
      `;
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wBad}, 2, ${JSON.stringify({ workerId: wBad, seq: 2, ts: Date.now(), type: "settled", outcome: "reported" })}, ${Date.now()})
      `;
      // Valid events for wGood
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wGood}, 1, ${JSON.stringify({ workerId: wGood, seq: 1, ts: Date.now(), type: "started", sessionId: "s-good", cwd: "/tmp/g" })}, ${Date.now()})
      `;
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wGood}, 2, ${JSON.stringify({ workerId: wGood, seq: 2, ts: Date.now(), type: "settled", outcome: "reported" })}, ${Date.now()})
      `;

      const res = instance.ledger.applyPendingEvents();
      expect(res.applied).toBe(3); // wBad seq 2 + wGood seq 1 & 2
      expect(instance.ledger.workers.get(wGood)?.state).toBe("idle");
      expect(instance.ledger.workers.get(wBad)?.state).toBe("idle");
      const tl = instance.ledger.timeline.recent(t.threadId, 20);
      expect(tl.some((e) => e.text.includes("损坏的 worker 事件") && e.text.includes(wBad))).toBe(true);
      const wakes = instance.sql<{ dedupeKey: string }>`SELECT dedupeKey FROM sh_wake WHERE dedupeKey = ${`corrupt_event:${wBad}:1`}`;
      expect(wakes).toHaveLength(1);
    });
  });

  it("N2: never advances processedUpTo on runtime/SQLite errors inside applyEvent, isolates other workers, and retries cleanly after recovery", async () => {
    const mac = await pairFakeConnector("mac-n2", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-n2", name: "otto" }],
    });
    await mac.connect();

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "N2 运行期错误不丢事件", goal: "n2 retry" });
      const wFail = "w_n2_fail";
      const wOther = "w_n2_other";
      for (const wid of [wFail, wOther]) {
        instance.ledger.workers.register({
          workerId: wid,
          threadId: t.threadId,
          deviceId: mac.deviceId,
          repoId: "repo-n2",
          agent: "pi",
          mode: "readonly",
          cmdId: `cmd:${wid}`,
        });
      }
      instance.sql`INSERT OR IGNORE INTO worker_ack (workerId, upTo, processedUpTo) VALUES (${wFail}, 3, 0)`;
      instance.sql`INSERT OR IGNORE INTO worker_ack (workerId, upTo, processedUpTo) VALUES (${wOther}, 2, 0)`;

      const now = Date.now();
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wFail}, 1, ${JSON.stringify({ workerId: wFail, seq: 1, ts: now, type: "started", sessionId: "s-n2", cwd: "/tmp/n2" })}, ${now})
      `;
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wFail}, 2, ${JSON.stringify({ workerId: wFail, seq: 2, ts: now, type: "report", status: "done", summary: "绝不能被吞掉的合法报告" })}, ${now})
      `;
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wFail}, 3, ${JSON.stringify({ workerId: wFail, seq: 3, ts: now, type: "settled", outcome: "reported" })}, ${now})
      `;

      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wOther}, 1, ${JSON.stringify({ workerId: wOther, seq: 1, ts: now, type: "started", sessionId: "s-other", cwd: "/tmp/other" })}, ${now})
      `;
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wOther}, 2, ${JSON.stringify({ workerId: wOther, seq: 2, ts: now, type: "settled", outcome: "reported" })}, ${now})
      `;

      // Inject a transient storage fault on sh_report INSERT so wFail seq 2 fails inside applyEvent
      instance.sql`
        CREATE TRIGGER test_fail_report_insert
        BEFORE INSERT ON sh_report
        WHEN NEW.workerId = 'w_n2_fail'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_transient_sqlite_busy');
        END
      `;

      try {
        // Attempt 1: wOther drains fully; wFail applies seq 1 and stops at seq 2 without skipping it
        const res1 = instance.ledger.applyPendingEvents();
        expect(res1.applied).toBe(3); // wFail seq 1 + wOther seq 1, 2
        expect(instance.ledger.workers.get(wOther)?.state).toBe("idle");
        expect(instance.ledger.workers.get(wFail)?.state).toBe("running");
        expect(
          instance.sql<{ processedUpTo: number }>`SELECT processedUpTo FROM worker_ack WHERE workerId = ${wFail}`[0]!.processedUpTo,
        ).toBe(1);

        // Attempts 2 & 3: still does NOT skip seq 2, and raises a high-priority wake on the 3rd consecutive failure
        instance.ledger.applyPendingEvents();
        instance.ledger.applyPendingEvents();
        expect(
          instance.sql<{ processedUpTo: number }>`SELECT processedUpTo FROM worker_ack WHERE workerId = ${wFail}`[0]!.processedUpTo,
        ).toBe(1);
        const alertWakes = instance.sql<{ dedupeKey: string }>`
          SELECT dedupeKey FROM sh_wake WHERE dedupeKey = ${`event_apply_failed:${wFail}:2`}
        `;
        expect(alertWakes).toHaveLength(1);
      } finally {
        instance.sql`DROP TRIGGER IF EXISTS test_fail_report_insert`;
      }

      // After transient fault clears, seq 2 (report) and seq 3 (settled) apply cleanly with zero event loss
      const resRecover = instance.ledger.applyPendingEvents();
      expect(resRecover.applied).toBe(2);
      expect(instance.ledger.workers.get(wFail)?.state).toBe("idle");
      expect(instance.ledger.workers.reportsForWorker(wFail).at(-1)?.summary).toBe("绝不能被吞掉的合法报告");
      expect(
        instance.sql<{ processedUpTo: number }>`SELECT processedUpTo FROM worker_ack WHERE workerId = ${wFail}`[0]!.processedUpTo,
      ).toBe(3);
    });
  });

  it("N3: events_gap skips only missing seqs and still applies already-buffered out-of-order events within [from..to]", async () => {
    const mac = await pairFakeConnector("mac-n3", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-n3", name: "otto" }],
    });
    const frames: Array<Record<string, unknown>> = [];
    await mac.connect();
    mac.ws!.addEventListener("message", (ev) => {
      try {
        frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      } catch {
        // ignore
      }
    });

    let workerId = "";
    let threadId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const out = await instance.dispatcher.startWorker({
        prompt: "测试缺口区间重叠已到达事件",
        repoRef: "otto",
        newTitle: "N3 重叠缺口不丢事件",
        machineHint: "mac-n3",
        agent: "pi",
        mode: "readonly",
        provenance: "user:msg_n3",
        cmdId: "tool:n3",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind !== "dispatched") return;
      workerId = out.workerId;
      threadId = out.threadId;
    });
    await mac.waitForCmds(1);

    // Deliver seq 1 (started), skip 2, deliver out-of-order seq 3 (report), skip 4, deliver seq 5 (settled)
    mac.send({
      t: "events",
      id: "ev-n3-batch",
      batch: [
        { workerId, seq: 1, ts: Date.now(), type: "started", sessionId: "s-n3", cwd: "/tmp/n3" },
        { workerId, seq: 3, ts: Date.now(), type: "report", status: "done", summary: "区间内已收到的关键报告" },
        { workerId, seq: 5, ts: Date.now(), type: "settled", outcome: "reported" },
      ],
    });
    await pollUntil(async () => frames.some((f) => f.t === "resync" && f.workerId === workerId && f.from === 2));

    // A non-contiguous events_gap [4..5] while seq 2 is still un-evicted must NOT skip seq 2..3
    mac.send({ t: "events_gap", workerId, from: 4, to: 5 });
    await new Promise((r) => setTimeout(r, 80));
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const ack = instance.sql<{ upTo: number; processedUpTo: number }>`
        SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ${workerId}
      `[0]!;
      expect(ack.upTo).toBe(1);
      expect(ack.processedUpTo).toBe(1);
    });

    // Now connector reports evicted range [2..5] overlapping already-buffered seq 3 and seq 5
    mac.send({ t: "events_gap", workerId, from: 2, to: 5 });
    await pollUntil(async () =>
      frames.some((f) => f.t === "events_ack" && f.workerId === workerId && f.upTo === 5),
    );

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(workerId)?.state).toBe("idle");
      const reports = instance.ledger.workers.reportsForWorker(workerId);
      expect(reports).toHaveLength(1);
      expect(reports[0]!.summary).toBe("区间内已收到的关键报告");
      const ack = instance.sql<{ upTo: number; processedUpTo: number }>`
        SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ${workerId}
      `[0]!;
      expect(ack).toEqual({ upTo: 5, processedUpTo: 5 });
      const tl = instance.ledger.timeline.recent(threadId, 20);
      expect(tl.some((e) => e.text.includes("seq 2, 4"))).toBe(true);
    });
  });

  it("S7: blocks IPv6 mapped/ULA/NAT64/6to4, single-label, credentialed URLs and 3xx redirects without false-positiving fcm.googleapis.com", async () => {
    const blocked = [
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:169.254.169.254]/latest/meta-data/",
      "https://[::]/hook",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[fd12:3456::1]/hook",
      "https://[fe80::1]/hook",
      "https://[64:ff9b::127.0.0.1]/hook",
      "https://[2002:7f00:1::1]/hook",
      "https://localhost./hook",
      "https://metadata/computeMetadata/v1/",
      "https://user:pass@hooks.public.example/hook",
    ];
    for (const url of blocked) {
      expect(validateWebhookTargetUrl(url).ok, `expected blocked: ${url}`).toBe(false);
    }

    const allowed = [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://fd-webhook.example.com/hook",
      "https://[2606:4700:4700::1111]/hook",
    ];
    for (const url of allowed) {
      expect(validateWebhookTargetUrl(url).ok, `expected allowed: ${url}`).toBe(true);
    }

    // fanOutOutboundWebhooks uses redirect: "manual" and rejects 302 redirects
    const logs: Array<[string, string]> = [];
    let observedRedirect: RequestRedirect | undefined;
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      observedRedirect = init?.redirect;
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
    });

    const out = await fanOutOutboundWebhooks({
      hooks: [
        {
          id: "wh_redir",
          kind: "generic",
          url: "https://hooks.public.example/redirect",
          secretEnc: null,
          eventsJson: '["*"]',
          enabled: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      event: { id: "o1", eventType: "worker_report", threadId: "t_1", card: { text: "hi" } },
      fetchImpl: mockFetch as typeof fetch,
      onLog: (reason, detail) => logs.push([reason, detail]),
    });
    expect(observedRedirect).toBe("manual");
    expect(out).toEqual({ delivered: 0, failed: 1 });
    expect(logs.some(([reason]) => reason === "outbound_webhook_redirect_blocked")).toBe(true);
  });

  it("S9: seals outbound webhook secrets with secretbox v2 at rest, verifies decrypted HMAC signature, and lazily seals legacy plaintext rows", async () => {
    const plaintextSecret = "webhook-super-secret-phrase-s9";
    const createRes = await SELF.fetch(`${ORIGIN}/api/outbound-webhooks`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-server-key-not-a-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: "wh_s9_enc",
        kind: "generic",
        url: "https://hooks.public.example/s9-generic",
        secret: plaintextSecret,
        events: ["worker_report"],
      }),
    });
    expect(createRes.status).toBe(200);

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const row = instance.sql<{ secretEnc: string | null }>`
        SELECT secretEnc FROM sh_outbound_webhook WHERE id = ${"wh_s9_enc"}
      `[0]!;
      expect(row.secretEnc).toBeTruthy();
      expect(row.secretEnc!.startsWith("v2.")).toBe(true);
      expect(row.secretEnc).not.toContain(plaintextSecret);

      // Delivery decrypts v2 ciphertext and signs with the original plaintext secret!
      const keys = await instance.serverKeys();
      let capturedHeaders: Record<string, string> = {};
      let capturedBody = "";
      const delivery = await fanOutOutboundWebhooks({
        hooks: [
          {
            id: "wh_s9_enc",
            kind: "generic",
            url: "https://hooks.public.example/s9-generic",
            secretEnc: row.secretEnc,
            eventsJson: '["*"]',
            enabled: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
        event: {
          id: "out_s9_1",
          eventType: "worker_report",
          threadId: "t_s9",
          card: { text: "done" },
          timestampMs: 1_700_000_123_000,
        },
        secretKeys: keys,
        fetchImpl: (async (_u: RequestInfo | URL, init?: RequestInit) => {
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
          capturedBody = String(init?.body ?? "");
          return new Response("ok", { status: 200 });
        }) as typeof fetch,
      });
      expect(delivery).toEqual({ delivered: 1, failed: 0 });
      const expectedSig = await computeGenericWebhookSignature(1_700_000_123, plaintextSecret, capturedBody);
      expect(capturedHeaders["x-otto-signature-256"]).toBe(expectedSig);

      // Legacy plaintext row is lazily sealed in place on delivery
      const legacyPlain = "legacy-unsealed-secret-01";
      instance.sql`
        INSERT INTO sh_outbound_webhook (id, kind, url, secretEnc, eventsJson, enabled, createdAt, updatedAt)
        VALUES (${"wh_legacy"}, ${"generic"}, ${"https://hooks.public.example/legacy"}, ${legacyPlain}, ${'["*"]'}, 1, ${Date.now()}, ${Date.now()})
      `;
      let resealedValue = "";
      const legacyDelivery = await fanOutOutboundWebhooks({
        hooks: [
          {
            id: "wh_legacy",
            kind: "generic",
            url: "https://hooks.public.example/legacy",
            secretEnc: legacyPlain,
            eventsJson: '["*"]',
            enabled: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
        event: { id: "out_leg", eventType: "worker_report", threadId: "t_s9", card: { text: "legacy" } },
        secretKeys: keys,
        onReseal: (id, sealed) => {
          resealedValue = sealed;
          instance.sql`UPDATE sh_outbound_webhook SET secretEnc = ${sealed} WHERE id = ${id}`;
        },
        fetchImpl: (async () => new Response("ok", { status: 200 })) as typeof fetch,
      });
      expect(legacyDelivery).toEqual({ delivered: 1, failed: 0 });
      expect(resealedValue.startsWith("v2.")).toBe(true);
      const migrated = instance.sql<{ secretEnc: string | null }>`
        SELECT secretEnc FROM sh_outbound_webhook WHERE id = ${"wh_legacy"}
      `[0]!;
      expect(migrated.secretEnc?.startsWith("v2.")).toBe(true);
      expect(migrated.secretEnc).not.toContain(legacyPlain);
    });
  });

  it("exposes thread.orchestration counts in /app/api/workspace and clears them via cancelOrchestration", async () => {
    const mac = await pairFakeConnector("mac-ui", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-ui", name: "otto" }],
    });
    await mac.connect();

    let threadId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "UI 编排状态暴露", goal: "ui orch", repoIds: ["repo-ui"] });
      threadId = t.threadId;
      instance.ledger.workers.register({
        workerId: "w_ui_gate",
        threadId,
        deviceId: mac.deviceId,
        repoId: "repo-ui",
        agent: "pi",
        mode: "write",
        cmdId: "cmd:ui_g",
        recipe: "gated-standard",
        gateStatus: "pending_review",
      });
      instance.ledger.parallelGroups.create({
        threadId,
        repoRef: "otto",
        topology: "split",
        status: "running",
        legWorkerIds: ["w_ui_gate"],
      });
      instance.ledger.committees.create({
        threadId,
        repoId: "repo-ui",
        topic: "UI 会诊",
        memberWorkerIds: ["w_ui_gate"],
      });
    });

    const cookie = await webLogin();
    const ws1 = (await (await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })).json()) as {
      csrf: string;
      threads: Array<{
        id: string;
        orchestration?: { activeGates: number; activeParallelGroups: number; activeCommittees: number };
      }>;
    };
    const t1 = ws1.threads.find((t) => t.id === threadId)!;
    expect(t1.orchestration).toEqual({ activeGates: 1, activeParallelGroups: 1, activeCommittees: 1 });

    const stopRes = await SELF.fetch(`${ORIGIN}/app/api/threads/${encodeURIComponent(threadId)}/stop`, {
      method: "POST",
      headers: {
        cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-csrf-token": ws1.csrf,
      },
      body: JSON.stringify({ id: "stop-ui-orch-1", cancelOrchestration: true }),
    });
    expect(stopRes.status).toBe(200);

    const ws2 = (await (await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })).json()) as typeof ws1;
    const t2 = ws2.threads.find((t) => t.id === threadId)!;
    expect(t2.orchestration).toEqual({ activeGates: 0, activeParallelGroups: 0, activeCommittees: 0 });
  });

  it("F10 + UI hardening: push-sw.js validates thread deep-links and workspace.js guards 4401 + safeUrl + cancel-thread-orchestration", async () => {
    const cookie = await webLogin();
    const swRes = await SELF.fetch(`${ORIGIN}/app/push-sw.js`, { headers: { cookie } });
    expect(swRes.status).toBe(200);
    const swSrc = await swRes.text();
    expect(swSrc).toContain(String.raw`^\/app(?:\/threads\/[A-Za-z0-9_-]{1,64})?$`);
    expect(swSrc).toContain("existing.navigate(targetUrl)");

    const wsJsRes = await SELF.fetch(`${ORIGIN}/app/assets/workspace.js`, { headers: { cookie } });
    expect(wsJsRes.status).toBe(200);
    const wsSrc = await wsJsRes.text();
    expect(wsSrc).toContain("event?.code === 4401");
    expect(wsSrc).toContain("cancel-thread-orchestration");
    expect(wsSrc).toContain("!thread.archived && hasActiveOrchestration ?");
    expect(wsSrc).toContain("safeUrl(button.url)");
    expect(wsSrc).toContain("safeUrl(pr.url)");
    expect(wsSrc).toContain("safeUrl(w.url)");

    const wsCssRes = await SELF.fetch(`${ORIGIN}/app/assets/workspace.css`, { headers: { cookie } });
    expect(wsCssRes.status).toBe(200);
    const cssSrc = await wsCssRes.text();
    expect(cssSrc).toContain(".badge {");
    expect(cssSrc).toContain(".badge.ok {");
    expect(cssSrc).toContain(".badge.warn {");
    expect(cssSrc).toContain(".link-btn {");
  });

  it("S9 + N13: inbound webhook secrets are sealed at rest, valid bursts are decoupled from login limiter, bad signatures throttle per IP, legacy plaintext migrates, and outbound fails closed without keys", async () => {
    const authHeader = "Bearer test-server-key-not-a-secret";
    const ghSecret = "github-inbound-secret-phrase-s9";

    // 1. Configure GitHub inbound source via Owner API -> stored as v2. ciphertext in SQLite
    const cfgRes = await SELF.fetch(`${ORIGIN}/api/inbound-sources`, {
      method: "POST",
      headers: { authorization: authHeader, "content-type": "application/json" },
      body: JSON.stringify({ action: "configure", source: "github", secret: ghSecret }),
    });
    expect(cfgRes.status).toBe(200);

    const rawStored = await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      return instance.sql<{ secretEnc: string }>`SELECT secretEnc FROM sh_inbound_source WHERE source = 'github'`[0]?.secretEnc ?? "";
    });
    expect(rawStored.startsWith("v2.")).toBe(true);
    expect(rawStored).not.toContain(ghSecret);

    // Helper to sign GitHub payload with HMAC-SHA256
    const signGitHub = async (secret: string, body: string): Promise<string> => {
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
      return "sha256=" + Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
    };

    // 1b. Cloudflare Workers deployment manifest must bind WEBHOOK_RATE_LIMITER so edge throttling stays active
    expect((env as unknown as Record<string, unknown>).WEBHOOK_RATE_LIMITER).toBeDefined();

    // 2. N13: 15 valid signed ping webhooks in a burst from one IP must ALL succeed (not capped at 10/min LOGIN_RATE_LIMITER)
    const pingBody = JSON.stringify({ repository: { full_name: "acme/otto" } });
    const pingSig = await signGitHub(ghSecret, pingBody);
    for (let i = 0; i < 15; i++) {
      const res = await SELF.fetch(`${ORIGIN}/owner/in/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "CF-Connecting-IP": "198.51.100.10",
          "x-github-event": "ping",
          "x-github-delivery": `burst-${i}`,
          "x-hub-signature-256": pingSig,
        },
        body: pingBody,
      });
      expect(res.status, `valid webhook burst #${i}`).toBe(200);
    }

    // 3. Forged signatures from another IP get 401 up to 10 times, then 429 rate_limited on the 11th
    for (let i = 0; i < 10; i++) {
      const bad = await SELF.fetch(`${ORIGIN}/owner/in/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "CF-Connecting-IP": "198.51.100.99",
          "x-github-event": "ping",
          "x-hub-signature-256": "sha256=" + "00".repeat(32),
        },
        body: pingBody,
      });
      expect(bad.status).toBe(401);
    }
    const throttled = await SELF.fetch(`${ORIGIN}/owner/in/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "CF-Connecting-IP": "198.51.100.99",
        "x-github-event": "ping",
        "x-hub-signature-256": pingSig,
      },
      body: pingBody,
    });
    expect(throttled.status).toBe(429);

    // 4. Legacy plaintext GitLab row verifies cleanly and lazily re-seals to v2. in place
    const legacyGlSecret = "legacy-gitlab-token-plaintext";
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.ledger.inboundSources.upsert("gitlab", legacyGlSecret, null);
    });
    const glRes = await SELF.fetch(`${ORIGIN}/owner/in/gitlab`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "CF-Connecting-IP": "198.51.100.12",
        "x-gitlab-event": "System Hook",
        "x-gitlab-token": legacyGlSecret,
      },
      body: JSON.stringify({ object_kind: "tag_push" }),
    });
    expect(glRes.status).toBe(200);
    const migratedGl = await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      return instance.sql<{ secretEnc: string }>`SELECT secretEnc FROM sh_inbound_source WHERE source = 'gitlab'`[0]?.secretEnc ?? "";
    });
    expect(migratedGl.startsWith("v2.")).toBe(true);

    // 5. S9 outbound fail-closed: encrypted secretEnc with missing secretKeys must NOT sign with ciphertext
    const fetchSpy = vi.fn();
    const logs: string[] = [];
    const outRes = await fanOutOutboundWebhooks({
      hooks: [
        {
          id: "wh-s9-failclosed",
          kind: "generic",
          url: "https://hooks.example.com/otto",
          secretEnc: rawStored,
          eventsJson: '["*"]',
          enabled: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      event: {
        id: "ev-s9",
        eventType: "report.done",
        threadId: null,
        card: { text: "b" },
      },
      fetchImpl: fetchSpy as unknown as typeof fetch,
      onLog: (reason) => logs.push(reason),
    });
    expect(outRes).toEqual({ delivered: 0, failed: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logs).toContain("outbound_webhook_secret_unopenable");
  });

  it("P3 reconcileWorker: dry resync (applied=0) preserves lastEventGap until an actual post-gap event arrives", async () => {
    const cookie = await webLogin();
    const ws = (await (await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })).json()) as {
      csrf: string;
    };
    const mac = await pairFakeConnector("reconcile-gap-mac", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-gap-p3", name: "otto" }],
    });
    await mac.connect();

    let workerId = "";
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "Reconcile Gap P3", goal: "test dry resync" });
      workerId = "w-reconcile-dry-1";
      instance.ledger.workers.register({
        workerId,
        threadId: t.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-gap-p3",
        agent: "pi",
        mode: "write",
      });
    });

    await mac.emit("started", workerId, { sessionId: "s-p3", cwd: "/tmp/p3" });

    // Connector reports events_gap [2..4] with no buffered post-gap events yet
    mac.ws!.send(JSON.stringify({ t: "events_gap", workerId, from: 2, to: 4 }));
    await pollUntil(async () =>
      runInDurableObject(ownerStub(), (raw: Steward) => {
        const instance = raw as unknown as InternalSteward;
        return instance.ledger.workers.get(workerId)?.lastEventGap?.to === 4;
      }),
    );

    // Owner clicks reconcile while no post-gap events are buffered (applied=0) -> gap MUST stay visible
    const recRes = await SELF.fetch(`${ORIGIN}/app/api/workers/${workerId}/reconcile`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie,
        "x-csrf-token": ws.csrf,
      },
      body: JSON.stringify({}),
    });
    expect(recRes.status).toBe(200);
    expect(await recRes.json()).toMatchObject({ ok: true, status: "resync_sent", applied: 0 });
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(workerId)?.lastEventGap).toMatchObject({ from: 2, to: 4 });
    });

    // Once connector actually delivers post-gap seq 5, handleEvents applies it and clears lastEventGap
    mac.ws!.send(
      JSON.stringify({
        t: "events",
        id: "ev-post-gap-5",
        batch: [{ workerId, seq: 5, ts: Date.now(), type: "progress", phase: "editing", target: "src/a.ts" }],
      }),
    );
    await pollUntil(async () =>
      runInDurableObject(ownerStub(), (raw: Steward) => {
        const instance = raw as unknown as InternalSteward;
        return instance.ledger.workers.get(workerId)?.lastEventGap === null;
      }),
    );
    mac.close();
  });

  it("drains high-priority corrupt_event alert wakes even when a pass quarantines only malformed events", async () => {
    const mac = await pairFakeConnector("mac-corrupt-only", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-corrupt-only", name: "otto" }],
    });
    await mac.connect();

    const drainSpyCalls = await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward & {
        connectorProto: { applyLedgerEvents: () => number };
        drainWakes: () => Promise<void>;
      };
      const t = instance.ledger.threads.create({ title: "仅损坏事件触发告警排空", goal: "corrupt wake drain" });
      const wid = "w_corrupt_only_1";
      instance.ledger.workers.register({
        workerId: wid,
        threadId: t.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-corrupt-only",
        agent: "pi",
        mode: "readonly",
        cmdId: `cmd:${wid}`,
      });
      instance.sql`INSERT OR IGNORE INTO worker_ack (workerId, upTo, processedUpTo) VALUES (${wid}, 1, 0)`;
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${wid}, 1, ${"{malformed-only-json"}, ${Date.now()})
      `;

      let drainCalls = 0;
      const origDrain = instance.drainWakes.bind(instance);
      instance.drainWakes = async () => {
        drainCalls += 1;
        await origDrain();
      };
      try {
        const applied = instance.connectorProto.applyLedgerEvents();
        expect(applied).toBe(0);
        const ack = instance.sql<{ processedUpTo: number }>`SELECT processedUpTo FROM worker_ack WHERE workerId = ${wid}`[0];
        expect(ack?.processedUpTo).toBe(1);
        const wakes = instance.sql<{ dedupeKey: string; priority: string }>`
          SELECT dedupeKey, priority FROM sh_wake WHERE dedupeKey = ${`corrupt_event:${wid}:1`}
        `;
        expect(wakes).toEqual([{ dedupeKey: `corrupt_event:${wid}:1`, priority: "high" }]);
      } finally {
        instance.drainWakes = origDrain;
      }
      return drainCalls;
    });

    expect(drainSpyCalls).toBe(1);
    mac.close();
  });
});
