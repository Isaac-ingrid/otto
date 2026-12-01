import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRacePickAction } from "../src/parallel-groups.ts";
import type { Steward } from "../src/steward.ts";
import type { Ledger } from "../src/ledger.ts";
import { configureAndBind, ownerStub, pairFakeConnector, resetLedgerState } from "./helpers.ts";

describe("Review followup regressions (durable event_gap, maintenance retry, premerge offline wait)", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("gap recovery persists remaining evicted range across a transient failure on a buffered event", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward, state) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const thread = ledger.threads.create({ title: "gap plus reducer failure", goal: "gap recovery" });
      const workerId = "w_review_gap";
      ledger.workers.register({
        workerId,
        threadId: thread.threadId,
        deviceId: "review-device",
        repoId: "review-repo",
        agent: "pi",
        mode: "readonly",
      });
      const frames: Array<Record<string, unknown>> = [];
      const connection = {
        state: { deviceId: "review-device" },
        send: (frame: string) => frames.push(JSON.parse(frame)),
      };
      await instance.onMessage(
        connection as never,
        JSON.stringify({
          t: "events",
          id: "seed",
          batch: [
            { workerId, seq: 1, ts: Date.now(), type: "started", sessionId: "review-session" },
            { workerId, seq: 3, ts: Date.now(), type: "report", status: "done", summary: "retained report" },
            { workerId, seq: 5, ts: Date.now(), type: "settled", outcome: "reported" },
          ],
        }),
      );
      state.storage.sql.exec(
        "CREATE TRIGGER review_refuse_report BEFORE INSERT ON sh_report BEGIN SELECT RAISE(ABORT, 'transient review fault'); END",
      );
      try {
        await instance.onMessage(
          connection as never,
          JSON.stringify({ t: "events_gap", workerId, from: 2, to: 4 }),
        );
      } finally {
        state.storage.sql.exec("DROP TRIGGER review_refuse_report");
      }

      // Connector has been acked through 5; seq 2 was skipped, seq 3 failed transiently (processedUpTo=2),
      // and the remaining evicted range [2..4] MUST remain durably persisted in event_gap.
      expect(frames.some((frame) => frame.t === "events_ack" && frame.upTo === 5)).toBe(true);
      const midAck = state.storage.sql
        .exec("SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ?", workerId)
        .toArray()[0];
      expect(midAck).toEqual({ upTo: 5, processedUpTo: 2 });
      const persistedGaps = state.storage.sql
        .exec("SELECT fromSeq, toSeq FROM event_gap WHERE workerId = ?", workerId)
        .toArray();
      expect(persistedGaps).toEqual([{ fromSeq: 2, toSeq: 4 }]);

      // Recovery drains MUST apply seq 3 (report), skip persisted gap seq 4, and apply seq 5 (settled).
      ledger.applyPendingEvents();
      const ack = state.storage.sql
        .exec("SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ?", workerId)
        .toArray()[0];
      expect(ack).toEqual({ upTo: 5, processedUpTo: 5 });
      expect(ledger.workers.get(workerId)?.state).toBe("idle");
      expect(ledger.workers.reportsForWorker(workerId).at(-1)?.summary).toBe("retained report");
      expect(
        state.storage.sql.exec("SELECT COUNT(*) AS n FROM event_gap WHERE workerId = ?", workerId).toArray()[0],
      ).toEqual({ n: 0 });
    });
  });

  it("transient reducer failure is retried automatically by sweepWorkers and drainWakes without a new event", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward, state) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const thread = ledger.threads.create({ title: "retry without new events", goal: "maintenance retry" });
      const wSweep = "w_review_retry_sweep";
      const wWake = "w_review_retry_wake";
      for (const workerId of [wSweep, wWake]) {
        ledger.workers.register({
          workerId,
          threadId: thread.threadId,
          deviceId: "retry-device",
          repoId: "review-repo",
          agent: "pi",
          mode: "readonly",
        });
      }
      const connection = { state: { deviceId: "retry-device" }, send: (_frame: string) => {} };
      await instance.onMessage(
        connection as never,
        JSON.stringify({
          t: "events",
          id: "start",
          batch: [
            { workerId: wSweep, seq: 1, ts: Date.now(), type: "started", sessionId: "retry-s1" },
            { workerId: wWake, seq: 1, ts: Date.now(), type: "started", sessionId: "retry-s2" },
          ],
        }),
      );

      // Part A: failure recovered by sweepWorkers() without any new connector frame.
      state.storage.sql.exec(
        "CREATE TRIGGER review_retry_report BEFORE INSERT ON sh_report BEGIN SELECT RAISE(ABORT, 'transient retry fault'); END",
      );
      try {
        await instance.onMessage(
          connection as never,
          JSON.stringify({
            t: "events",
            id: "end-sweep",
            batch: [
              { workerId: wSweep, seq: 2, ts: Date.now(), type: "report", status: "done", summary: "last report sweep" },
              { workerId: wSweep, seq: 3, ts: Date.now(), type: "settled", outcome: "reported" },
            ],
          }),
        );
      } finally {
        state.storage.sql.exec("DROP TRIGGER review_retry_report");
      }
      expect(
        state.storage.sql.exec("SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ?", wSweep).toArray()[0],
      ).toEqual({ upTo: 3, processedUpTo: 1 });

      await instance.sweepWorkers();
      expect(
        state.storage.sql.exec("SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ?", wSweep).toArray()[0],
      ).toEqual({ upTo: 3, processedUpTo: 3 });
      expect(ledger.workers.get(wSweep)?.state).toBe("idle");
      expect(ledger.workers.reportsForWorker(wSweep).at(-1)?.summary).toBe("last report sweep");

      // Part B: failure recovered by drainWakes() alone without any new connector frame.
      state.storage.sql.exec(
        "CREATE TRIGGER review_retry_report BEFORE INSERT ON sh_report BEGIN SELECT RAISE(ABORT, 'transient retry fault'); END",
      );
      try {
        await instance.onMessage(
          connection as never,
          JSON.stringify({
            t: "events",
            id: "end-wake",
            batch: [
              { workerId: wWake, seq: 2, ts: Date.now(), type: "report", status: "done", summary: "last report wake" },
              { workerId: wWake, seq: 3, ts: Date.now(), type: "settled", outcome: "reported" },
            ],
          }),
        );
      } finally {
        state.storage.sql.exec("DROP TRIGGER review_retry_report");
      }
      expect(
        state.storage.sql.exec("SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ?", wWake).toArray()[0],
      ).toEqual({ upTo: 3, processedUpTo: 1 });

      await instance.drainWakes();
      expect(
        state.storage.sql.exec("SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ?", wWake).toArray()[0],
      ).toEqual({ upTo: 3, processedUpTo: 3 });
      expect(ledger.workers.get(wWake)?.state).toBe("idle");
      expect(ledger.workers.reportsForWorker(wWake).at(-1)?.summary).toBe("last report wake");
    });
  });

  it("an old parallel group that freshly entered premerging waits for its offline connector, then escalates once premergeStartedAt exceeds stuck threshold", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward, state) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const thread = ledger.threads.create({ title: "old premerge restart", goal: "offline premerge grace" });
      const workerId = "w_review_old";
      ledger.workers.register({
        workerId,
        threadId: thread.threadId,
        deviceId: "offline-review-device",
        repoId: "review-repo",
        agent: "pi",
        mode: "write",
      });
      const ts = Date.now();
      state.storage.sql.exec("INSERT INTO worker_ack (workerId, upTo, processedUpTo) VALUES (?, 3, 0)", workerId);
      for (const event of [
        { workerId, seq: 1, ts, type: "started", sessionId: "review-session", branch: "otto/review-old" },
        { workerId, seq: 2, ts, type: "report", status: "done", summary: "done" },
        { workerId, seq: 3, ts, type: "settled", outcome: "reported" },
      ]) {
        state.storage.sql.exec(
          "INSERT INTO event_inbox (workerId, seq, payload, receivedAt) VALUES (?, ?, ?, ?)",
          workerId,
          event.seq,
          JSON.stringify(event),
          ts,
        );
      }
      ledger.applyPendingEvents();

      const group = ledger.parallelGroups.create({
        threadId: thread.threadId,
        repoRef: "review-repo",
        topology: "split",
        status: "running",
        legWorkerIds: [workerId],
        integrationDeviceId: "offline-review-device",
        integrationRepoId: "review-repo",
      });
      expect(ledger.parallelGroups.claimPremerge(group.groupId)).toBe(true);
      // Group itself was created 20 minutes ago (long-running leg), but only just entered premerging.
      state.storage.sql.exec("UPDATE sh_parallel_group SET createdAt = ? WHERE groupId = ?", ts - 20 * 60_000, group.groupId);

      // Immediately after restart while connector is still offline -> MUST keep waiting in `premerging`.
      await instance.sweepOrchestration(ts);
      expect(ledger.parallelGroups.get(group.groupId)?.status).toBe("premerging");

      // Legacy row fallback: even with premergeStartedAt NULL, recent leg activity still grants wait grace.
      state.storage.sql.exec("UPDATE sh_parallel_group SET premergeStartedAt = NULL WHERE groupId = ?", group.groupId);
      await instance.sweepOrchestration(ts);
      expect(ledger.parallelGroups.get(group.groupId)?.status).toBe("premerging");

      // Liveness: if connector remains offline >15m past premergeStartedAt / latest leg activity, it escalates cleanly.
      state.storage.sql.exec("UPDATE sh_parallel_group SET premergeStartedAt = ? WHERE groupId = ?", ts, group.groupId);
      await instance.sweepOrchestration(ts + 20 * 60_000);
      expect(ledger.parallelGroups.get(group.groupId)?.status).toBe("escalated");
    });
  });

  it("audit regressions: race cleanup rolls back cleaning on enqueue error, rejected advisor consults do not burn quota, and retention prunes terminal ambiguous outbox rows", async () => {
    const advMac = await pairFakeConnector("adv-mac", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-adv", name: "otto" }],
    });
    await advMac.connect();

    await runInDurableObject(ownerStub(), async (instance: Steward, state) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const thread = ledger.threads.create({ title: "audit P3 regressions", goal: "p3 checks" });

      // 1. Race loser worktreeStatus rolls back from `cleaning` to `active` if enqueueCommand throws
      const wWin = "w_race_win";
      const wLose = "w_race_lose";
      for (const workerId of [wWin, wLose]) {
        ledger.workers.register({
          workerId,
          threadId: thread.threadId,
          deviceId: "dev-race",
          repoId: "repo-race",
          agent: "pi",
          mode: "write",
          hasWorktree: true,
        });
      }
      const raceGrp = ledger.parallelGroups.create({
        threadId: thread.threadId,
        repoRef: "repo-race",
        topology: "race",
        status: "completed",
        legWorkerIds: [wWin, wLose],
      });
      await handleRacePickAction(
        {
          ledger,
          sendText: async () => {},
          enqueueCommand: async () => {
            throw new Error("simulated enqueue failure");
          },
        },
        `racepick:${raceGrp.groupId}:${wWin}`,
        thread.threadId,
      );
      expect(ledger.workers.get(wLose)?.worktreeStatus).toBe("active");

      // 2. Rejected advisor_consult proposals do NOT burn the worker's consult quota
      const wAdv = "w_adv_quota";
      ledger.workers.register({
        workerId: wAdv,
        threadId: thread.threadId,
        deviceId: advMac.deviceId,
        repoId: "repo-adv",
        agent: "pi",
        mode: "write",
      });
      const nowMs = Date.now();
      for (let i = 1; i <= 3; i++) {
        state.storage.sql.exec(
          `INSERT INTO sh_proposal (id, workerId, seq, threadId, kind, proposalKey, dedupeKey, targetRepoRef, prompt, reason, status, rejectCode, createdAt, decidedBy, decidedAt)
           VALUES (?, ?, ?, ?, 'advisor_consult', ?, ?, 'otto', 'q', 'advisor_consult', 'rejected', 'no_eligible_agent', ?, 'steward_core', ?)`,
          `prop_rej_${i}`,
          wAdv,
          i,
          thread.threadId,
          `k${i}`,
          `d${i}`,
          nowMs,
          nowMs,
        );
      }
      state.storage.sql.exec("INSERT INTO worker_ack (workerId, upTo, processedUpTo) VALUES (?, 1, 0)", wAdv);
      state.storage.sql.exec(
        "INSERT INTO event_inbox (workerId, seq, payload, receivedAt) VALUES (?, 1, ?, ?)",
        wAdv,
        JSON.stringify({
          workerId: wAdv,
          seq: 1,
          ts: nowMs,
          type: "proposal",
          kind: "advisor_consult",
          proposalKey: "real-consult-1",
          question: "Check boundary?",
        }),
        nowMs,
      );
      ledger.applyPendingEvents();
      const approved = state.storage.sql
        .exec("SELECT status, rejectCode FROM sh_proposal WHERE workerId = ? AND proposalKey = 'real-consult-1'", wAdv)
        .toArray()[0];
      expect(approved).toEqual({ status: "auto_approved", rejectCode: null });

      // 3. Retention prune cleans terminal `ambiguous` outbox rows older than 30d
      const oldTs = nowMs - 40 * 86_400_000;
      state.storage.sql.exec(
        "INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, notAfter, held, state, createdAt) VALUES ('cmd-amb-old', 'dev-race', NULL, 99, 'stop_worker', '{}', NULL, 0, 'ambiguous', ?)",
        oldTs,
      );
      const dry = ledger.retention.prune({ nowMs, dryRun: true });
      expect(dry.outbox).toBeGreaterThanOrEqual(1);
      const pruned = ledger.retention.prune({ nowMs });
      expect(pruned.outbox).toBeGreaterThanOrEqual(1);
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM outbox WHERE cmdId = 'cmd-amb-old'").toArray()[0]).toEqual({ n: 0 });
    });
    advMac.close();
  });
});
