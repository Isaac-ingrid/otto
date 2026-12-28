import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ServerKey } from "@isaac2ingrid/protocol";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, pairFakeConnector, resetLedgerState, webLogin } from "./helpers.ts";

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

describe("event inbox recovery", () => {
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
