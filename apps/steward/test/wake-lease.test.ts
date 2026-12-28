// ADR-0015 Stage 1: leased sh_wake retries/dead-letter, non-folding on live leases,
// and atomic Thread/Role piSessionId rotation + auto-rotation.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CompactionEntry, UserEntry, type ConversationId } from "@earendil-works/pi-durable";
import type { Steward } from "../src/steward.ts";
import type { Ledger, LedgerSql, WakeRow } from "../src/ledger.ts";
import {
  configureAndBind,
  ownerStub,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
} from "./helpers.ts";

const sqlOf = (instance: Steward): LedgerSql =>
  (instance as unknown as { sql: LedgerSql }).sql.bind(instance) as LedgerSql;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0015 sh_wake lease, backoff, dead-letter & crash idempotency", () => {
  it("claims under a lease, prevents concurrent double-claim, excludes leased wakes from folding, and reclaims after expiry", async () => {
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const sql = sqlOf(instance);

      const base = Date.now() - 10_000;
      ledger.wakes.queue("event", "k_lease_1", "wake body 1", { operationId: "op_lease_1", dueAt: base });
      const due1 = ledger.wakes.due(base + 1_000);
      expect(due1).toHaveLength(1);

      // First claim succeeds, increments attempts to 1.
      const c1 = ledger.wakes.claim(due1[0]!.id, base + 1_000, 60_000);
      expect(c1).not.toBeNull();
      expect(c1!.row.attempts).toBe(1);
      expect(c1!.row.status).toBe("pending");

      // Second concurrent claim & due() both see nothing while lease is live.
      expect(ledger.wakes.claim(due1[0]!.id, base + 2_000, 60_000)).toBeNull();
      expect(ledger.wakes.due(base + 2_000)).toHaveLength(0);

      // Folding must not fold into a wake holding a live lease.
      const nowMs = Date.now();
      ledger.wakes.queue("event", "k_fold_a", "part A", { mergeMs: 30_000 });
      const foldRow = sql<WakeRow>`SELECT * FROM sh_wake WHERE dedupeKey = 'k_fold_a'`[0]!;
      sql`UPDATE sh_wake SET leaseToken = 'tok_live', leaseExpiresAt = ${nowMs + 60_000} WHERE id = ${foldRow.id}`;
      ledger.wakes.queue("event", "k_fold_b", "part B", { mergeMs: 30_000 });
      const foldB = sql<WakeRow>`SELECT * FROM sh_wake WHERE dedupeKey = 'k_fold_b'`[0]!;
      expect(foldB.status).toBe("pending");
      expect(foldB.mergedInto).toBeNull();

      // After lease expiry, the original wake is claimable again and attempts increments to 2.
      const c2 = ledger.wakes.claim(due1[0]!.id, base + 62_000, 60_000);
      expect(c2).not.toBeNull();
      expect(c2!.row.attempts).toBe(2);

      // Release with refundAttempt = true gives the attempt back and sets nextAttemptAt.
      ledger.wakes.release(due1[0]!.id, c2!.leaseToken, 15_000, true, base + 62_000);
      const afterRelease = sql<WakeRow>`SELECT * FROM sh_wake WHERE id = ${due1[0]!.id}`[0]!;
      expect(afterRelease.attempts).toBe(1);
      expect(afterRelease.leaseToken).toBeNull();
      expect(afterRelease.nextAttemptAt).toBe(base + 77_000);
      expect(ledger.wakes.due(base + 76_999).some((w) => w.id === due1[0]!.id)).toBe(false);
      expect(ledger.wakes.due(base + 77_000).some((w) => w.id === due1[0]!.id)).toBe(true);
    });
  });

  it("backs off 15s -> 30s -> 60s on submit errors, transitions to dead on 4th failure, and never blocks subsequent wakes", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const sql = sqlOf(instance);

      const t0 = 1_700_000_000_000;
      ledger.wakes.queue("event", "k_poison", "poison wake", { operationId: "op_poison", dueAt: t0 });
      const rowId = sql<{ id: number }>`SELECT id FROM sh_wake WHERE operationId = 'op_poison'`[0]!.id;

      // Attempt 1 -> 15s backoff
      const c1 = ledger.wakes.claim(rowId, t0)!;
      const f1 = ledger.wakes.fail(rowId, c1.leaseToken, "boom 1", t0);
      expect(f1).toEqual({ dead: false, attempts: 1, nextAttemptAt: t0 + 15_000 });
      expect(ledger.wakes.earliestDue()).toBe(t0 + 15_000);

      // Attempt 2 -> 30s backoff
      const c2 = ledger.wakes.claim(rowId, t0 + 15_000)!;
      const f2 = ledger.wakes.fail(rowId, c2.leaseToken, "boom 2", t0 + 15_000);
      expect(f2).toEqual({ dead: false, attempts: 2, nextAttemptAt: t0 + 45_000 });

      // Attempt 3 -> 60s backoff
      const c3 = ledger.wakes.claim(rowId, t0 + 45_000)!;
      const f3 = ledger.wakes.fail(rowId, c3.leaseToken, "boom 3", t0 + 45_000);
      expect(f3).toEqual({ dead: false, attempts: 3, nextAttemptAt: t0 + 105_000 });

      // Attempt 4 -> dead
      const c4 = ledger.wakes.claim(rowId, t0 + 105_000)!;
      const f4 = ledger.wakes.fail(rowId, c4.leaseToken, "boom 4", t0 + 105_000);
      expect(f4).toEqual({ dead: true, attempts: 4, nextAttemptAt: null });

      const deadRow = sql<WakeRow>`SELECT * FROM sh_wake WHERE id = ${rowId}`[0]!;
      expect(deadRow.status).toBe("dead");
      expect(deadRow.lastError).toBe("boom 4");
      expect(ledger.wakes.due(t0 + 500_000)).toHaveLength(0);
    });

    // Live drainWakes integration: a healthy wake still submits cleanly after a dead wake exists.
    await scriptModel(
      fauxAssistantMessage([fauxToolCall("no_action", { reason: "healthy wake ok" })], { stopReason: "toolUse" }),
    );
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      ledger.wakes.queue("event", "k_healthy", "⟦event⟧ healthy follow-up", {
        operationId: "op_healthy",
        dueAt: Date.now() - 1_000,
      });
      await instance.drainWakes();
    });
    await waitRunsSettled();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = sqlOf(instance);
      const healthy = sql<WakeRow>`SELECT * FROM sh_wake WHERE operationId = 'op_healthy'`[0]!;
      expect(healthy.status).toBe("submitted");
    });
  });

  it("handles crash between piHarness.submit() and markSubmitted() idempotently without creating a second sh_run", async () => {
    await scriptModel(
      fauxAssistantMessage([fauxToolCall("no_action", { reason: "idempotent ok" })], { stopReason: "toolUse" }),
    );
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const sql = sqlOf(instance);
      // Simulate: wake was claimed, sh_run was opened, submit ran, isolate crashed before markSubmitted -> lease expired.
      const past = Date.now() - 120_000;
      ledger.wakes.queue("event", "k_crash", "⟦event⟧ crash test", { operationId: "op_crash_1", dueAt: past });
      ledger.runs.open("op_crash_1", "event", "⟦event⟧ crash test", { piSessionId: "1" });
      sql`UPDATE sh_wake SET leaseToken = 'old_tok', leaseExpiresAt = ${past + 60_000}, attempts = 1 WHERE operationId = 'op_crash_1'`;

      await instance.drainWakes();
      const runs = sql<{ operationId: string }>`SELECT operationId FROM sh_run WHERE operationId = 'op_crash_1'`;
      expect(runs).toHaveLength(1);
      const wake = sql<WakeRow>`SELECT * FROM sh_wake WHERE operationId = 'op_crash_1'`[0]!;
      expect(wake.status).toBe("submitted");
    });
    await waitRunsSettled();
  });

  it("releases lease with delay and refunds attempt when ensureSessionModel returns false", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const sql = sqlOf(instance);
      const orig = (instance as unknown as { ensureSessionModel: (s: string) => Promise<boolean> }).ensureSessionModel;
      (instance as unknown as { ensureSessionModel: (s: string) => Promise<boolean> }).ensureSessionModel = async () => false;
      try {
        ledger.wakes.queue("event", "k_nomodel", "⟦event⟧ waiting model", {
          operationId: "op_nomodel",
          dueAt: Date.now() - 1_000,
        });
        const before = Date.now();
        await instance.drainWakes();
        const row = sql<WakeRow>`SELECT * FROM sh_wake WHERE operationId = 'op_nomodel'`[0]!;
        expect(row.status).toBe("pending");
        expect(row.attempts).toBe(0);
        expect(row.leaseToken).toBeNull();
        expect(row.nextAttemptAt).toBeGreaterThanOrEqual(before + 14_000);
      } finally {
        (instance as unknown as { ensureSessionModel: (s: string) => Promise<boolean> }).ensureSessionModel = orig;
      }
    });
  });
});

describe("ADR-0015 Thread & Role piSessionId rotation", () => {
  it("refuses rotation with 409 when an open run exists, rotates when idle, retargets pending wakes, and seeds the new session", async () => {
    let threadId = "";
    let firstSessionId = "";
    let rotatedSessionId = "";

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      threadId = ledger.threads.create({ title: "长程任务", goal: "多日演进" }).threadId;
      const subtopics = (instance as unknown as {
        subtopicsSvc: { ensureThreadSession: (tid: string) => Promise<{ sessionId: string }> };
      }).subtopicsSvc;
      const sql = sqlOf(instance);

      const ensured = await subtopics.ensureThreadSession(threadId);
      firstSessionId = ensured.sessionId;
      expect(firstSessionId).not.toBe("1");

      // Open run on firstSessionId -> rotation must fail with 409 run_in_progress.
      ledger.runs.open("op_busy_rot", "user", "busy", { piSessionId: firstSessionId, routedThreadId: threadId });
      const refused = await instance.rotateThreadSessionForTest(threadId, "manual");
      expect(refused).toEqual({ ok: false, status: 409, code: "run_in_progress" });

      // Settle the run and queue a pending wake targeting firstSessionId.
      ledger.runs.settle("op_busy_rot", { status: "completed", text: "done" });
      ledger.wakes.queue("event", "k_retarget", "⟦event⟧ after rotate", {
        operationId: "op_retarget",
        targetSession: firstSessionId,
        threadId,
        dueAt: Date.now() + 60_000,
      });

      const rotated = await instance.rotateThreadSessionForTest(threadId, "manual");
      expect(rotated.ok).toBe(true);
      if (!rotated.ok) throw new Error("expected ok");
      rotatedSessionId = rotated.sessionId;
      expect(rotatedSessionId).not.toBe(firstSessionId);
      expect(rotated.generation).toBe(2);

      // Pending wake was retargeted to rotatedSessionId in the same transaction.
      const wake = sql<WakeRow>`SELECT * FROM sh_wake WHERE operationId = 'op_retarget'`[0]!;
      expect(wake.targetSession).toBe(rotatedSessionId);

      // Timeline records session_rotated.
      const tl = ledger.timeline.list(threadId);
      expect(tl.some((e) => e.kind === "session_rotated" && e.text.includes("Gen 2"))).toBe(true);
    });

    // Auto-rotation on >= 5 days age & >= 25 settled runs.
    await scriptModel(fauxAssistantMessage([fauxText("新代际会话已就绪。")]));
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const sql = sqlOf(instance);
      const sixDaysAgo = Date.now() - 6 * 86_400_000;
      sql`UPDATE sh_thread SET sessionRotatedAt = ${sixDaysAgo} WHERE threadId = ${threadId}`;
      for (let i = 0; i < 25; i++) {
        const opId = `op_settled_${i}`;
        ledger.runs.open(opId, "user", `turn ${i}`, { piSessionId: rotatedSessionId, routedThreadId: threadId });
        ledger.runs.settle(opId, { status: "completed", text: "ok" });
      }
      const autoRotated = await (instance as unknown as {
        maybeAutoRotateSession: (t: { kind: "thread"; threadId: string }) => Promise<boolean>;
      }).maybeAutoRotateSession({ kind: "thread", threadId });
      expect(autoRotated).toBe(true);
      const tAfter = ledger.threads.get(threadId)!;
      expect(tAfter.sessionGeneration).toBe(3);
      expect(tAfter.piSessionId).not.toBe(rotatedSessionId);
    });
  });

  it("rotates a Role session when idle and refuses when open run exists", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const rolesRuntime = (instance as unknown as {
        rolesRuntime: { ensureRoleSession: (rid: string) => Promise<{ sessionId: string }> };
      }).rolesRuntime;

      const role = ledger.roles.upsert({
        slug: "qa-rot",
        name: "QA Rotator",
        soulText: "Verify regressions",
        scopeMode: "all_repos",
        allowedToolPreset: "observer",
      });
      const ensured = await rolesRuntime.ensureRoleSession(role.roleId);
      const oldSession = ensured.sessionId;

      ledger.runs.open("op_role_busy", "user", "busy", { piSessionId: oldSession, roleId: role.roleId });
      expect(await instance.rotateRoleSessionForTest(role.roleId, "manual")).toEqual({
        ok: false,
        status: 409,
        code: "run_in_progress",
      });

      ledger.runs.settle("op_role_busy", { status: "completed", text: "done" });
      const res = await instance.rotateRoleSessionForTest(role.roleId, "manual");
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.sessionId).not.toBe(oldSession);
        expect(res.generation).toBe(2);
      }

      // Auto-rotation on compaction_drift using REAL pi-durable CompactionEntry records & incremental cursor.
      const latestRole = ledger.roles.get(role.roleId)!;
      const roleSessionId = latestRole.piSessionId!;
      const piHarness = (instance as unknown as {
        piHarness: { pi: () => Promise<import("@earendil-works/pi-durable").Harness>; messages: (opts: { session: string }) => Promise<unknown[]> };
      }).piHarness;
      const bgCtx = Object.freeze({ name: "test", abortSignal: new AbortController().signal, value: () => undefined }) as Parameters<
        import("@earendil-works/pi-durable").Harness["conversation"]
      >[1];
      const pi = await piHarness.pi();
      const conv = (await pi.conversation(Number(roleSessionId) as ConversationId, bgCtx))!;
      expect(conv).toBeTruthy();

      // Append user entry + 1st real CompactionEntry -> scan counts 1, advances cursor, does NOT rotate yet.
      const e1 = await conv.commit(
        (tx) =>
          tx.appendEntry(UserEntry, conv.id, {
            model: [{ role: "user", content: [{ type: "text", text: "turn 1" }], timestamp: Date.now() }],
          }),
        bgCtx,
      );
      const c1Entry = await conv.commit(
        (tx) =>
          tx.appendEntry(CompactionEntry, conv.id, {
            head: e1.id,
            model: [{ role: "user", content: [{ type: "text", text: "compaction summary 1" }], timestamp: Date.now() }],
            data: { reason: "threshold" },
          }),
        bgCtx,
      );

      const maybeAutoRotate = (instance as unknown as {
        maybeAutoRotateSession: (t: { kind: "role"; roleId: string } | { kind: "thread"; threadId: string }) => Promise<boolean>;
      }).maybeAutoRotateSession.bind(instance);
      const scanSessionCompactions = (instance as unknown as {
        scanSessionCompactions: (sid: string, prevComp: number, prevCursor: number | null, th?: number) => Promise<{ compactions: number; entryCursor: number | null; scannedEntries: number }>;
      }).scanSessionCompactions.bind(instance);

      expect(await maybeAutoRotate({ kind: "role", roleId: role.roleId })).toBe(false);
      const afterFirst = ledger.roles.get(role.roleId)!;
      expect(afterFirst.sessionGeneration).toBe(2);
      expect(afterFirst.sessionCompactions).toBe(1);
      expect(afterFirst.sessionEntryCursor).toBe(Number(c1Entry.id));

      // Second incremental scan with no new entries scans 0 entries (proving cursor avoids rescanning old history).
      const noopScan = await scanSessionCompactions(roleSessionId, afterFirst.sessionCompactions, afterFirst.sessionEntryCursor);
      expect(noopScan.scannedEntries).toBe(0);
      expect(noopScan.compactions).toBe(1);

      // Append another user entry + 2nd real CompactionEntry.
      const e2 = await conv.commit(
        (tx) =>
          tx.appendEntry(UserEntry, conv.id, {
            model: [{ role: "user", content: [{ type: "text", text: "turn 2" }], timestamp: Date.now() }],
          }),
        bgCtx,
      );
      await conv.commit(
        (tx) =>
          tx.appendEntry(CompactionEntry, conv.id, {
            head: e2.id,
            model: [{ role: "user", content: [{ type: "text", text: "compaction summary 2" }], timestamp: Date.now() }],
            data: { reason: "threshold" },
          }),
        bgCtx,
      );

      // piHarness.messages() only sees 1 pi.compaction (conv.context() slices from newest head marker!).
      const activeMsgs = (await piHarness.messages({ session: roleSessionId })) as Array<{ kind?: string }>;
      expect(activeMsgs.filter((m) => m.kind === "pi.compaction")).toHaveLength(1);

      // Incremental scan reads only the 2 new entries after sessionEntryCursor, reaches 2, rotates, and resets cursor/count.
      const rotatedOnCompaction = await maybeAutoRotate({ kind: "role", roleId: role.roleId });
      expect(rotatedOnCompaction).toBe(true);
      const afterSecond = ledger.roles.get(role.roleId)!;
      expect(afterSecond.sessionGeneration).toBe(3);
      expect(afterSecond.piSessionId).not.toBe(roleSessionId);
      expect(afterSecond.sessionCompactions).toBe(0);
      expect(afterSecond.sessionEntryCursor).toBeNull();

      // Root session "1" is never scanned or auto-rotated.
      const rootScan = await scanSessionCompactions("1", 0, null);
      expect(rootScan).toEqual({ compactions: 0, entryCursor: null, scannedEntries: 0 });
    });
  });

  it("cancels orphan sh_run on dead wake, prevents pollRuns() from bypassing backoff, and auto-rotates Role-owned Thread wakes", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const sql = sqlOf(instance);
      const rolesRuntime = (instance as unknown as {
        rolesRuntime: { ensureRoleSession: (rid: string) => Promise<{ sessionId: string }> };
      }).rolesRuntime;

      const role = ledger.roles.upsert({
        slug: "poison-guard",
        name: "Poison Guard",
        soulText: "Guard wakes",
        scopeMode: "all_repos",
        allowedToolPreset: "observer",
      });
      const { sessionId: roleSession } = await rolesRuntime.ensureRoleSession(role.roleId);
      const thread = ledger.threads.create({ title: "岗位子任务", goal: "g", ownerRoleId: role.roleId });

      // Simulate submit() failing 4 times on a Role-owned Thread wake (wake.targetRoleId is null, resolved via thread.ownerRoleId).
      const piHarness = (instance as unknown as {
        piHarness: { submit: (...args: unknown[]) => Promise<unknown> };
      }).piHarness;
      const origSubmit = piHarness.submit.bind(piHarness);
      let submitCalls = 0;
      piHarness.submit = async () => {
        submitCalls++;
        throw new Error("simulated provider 503");
      };
      try {
        ledger.wakes.queue("event", "k_poison_live", "⟦event⟧ poison live", {
          operationId: "op_poison_live",
          threadId: thread.threadId,
          dueAt: Date.now() - 1_000,
        });
        // Attempt 1 -> fails & backs off; sh_run is open, pollRuns() must NOT bypass backoff!
        await instance.drainWakes();
        expect(submitCalls).toBe(1);
        await instance.pollRuns();
        expect(submitCalls).toBe(1);

        // Drive attempts 2, 3, 4 by pulling nextAttemptAt to the past.
        for (let i = 0; i < 3; i++) {
          sql`UPDATE sh_wake SET nextAttemptAt = ${Date.now() - 1_000} WHERE operationId = 'op_poison_live'`;
          await instance.drainWakes();
        }
        expect(submitCalls).toBe(4);
        const deadWake = sql<WakeRow>`SELECT * FROM sh_wake WHERE operationId = 'op_poison_live'`[0]!;
        expect(deadWake.status).toBe("dead");
        const deadRun = ledger.runs.get("op_poison_live")!;
        expect(deadRun.status).toBe("cancelled");
        expect(deadRun.resultReason).toBe("wake_dead");

        // pollRuns() does not retry dead wake's run, and Role rotation is NOT blocked with 409!
        await instance.pollRuns();
        expect(submitCalls).toBe(4);
        const rot = await instance.rotateRoleSessionForTest(role.roleId, "after_dead_wake");
        expect(rot.ok).toBe(true);
        if (rot.ok) expect(rot.sessionId).not.toBe(roleSession);
      } finally {
        piHarness.submit = origSubmit;
      }
    });
  });
});
