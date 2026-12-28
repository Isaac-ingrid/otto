// ADR-0014 Stage 2 verification: migration 075 idempotency, slot-scoped cooldowns & precise
// clear, `auto` sticky-fill + parallel spread, account pinning + `account_missing` fail-closed,
// same-family blind-review invariance, and single-writer atomic cold handoff.
import { INTERRUPT_THEN } from "@isaac2ingrid/protocol";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import { MIGRATIONS, type SqlExecutor } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import {
  FULL_AGENT_CAPS,
  configureAndBind,
  connectAndHello,
  ownerStub,
  pairDevice,
  resetLedgerState,
  sendWorkerEvents as sendEvents,
  waitForCondition as waitFor,
} from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  drainWakes: () => Promise<void>;
  sql: SqlExecutor;
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function connectSlotMachine(opts?: { name?: string; includeNamedSlots?: boolean; includeClaude?: boolean }) {
  const name = opts?.name ?? "workstation";
  const { deviceId, token } = await pairDevice(name);
  const agents: Array<Record<string, unknown>> = [
    { kind: "pi", version: "1.3.0", capabilities: FULL_AGENT_CAPS },
    { kind: "codex", version: "0.170.0", authStatus: "ready", capabilities: FULL_AGENT_CAPS },
  ];
  if (opts?.includeClaude) {
    agents.push({ kind: "claude-code", version: "1.0.0", authStatus: "ready", capabilities: FULL_AGENT_CAPS });
  }
  const accounts =
    opts?.includeNamedSlots === false
      ? undefined
      : [
          { agent: "codex", slot: "default", managed: false, enabled: true, needsSignIn: false, priority: 0, authStatus: "ready" },
          { agent: "codex", slot: "plus-a", managed: true, enabled: true, needsSignIn: false, priority: 100, authStatus: "ready" },
          { agent: "codex", slot: "plus-b", managed: true, enabled: true, needsSignIn: false, priority: 200, authStatus: "ready" },
          { agent: "codex", slot: "pending-c", managed: true, enabled: true, needsSignIn: true, priority: 50, authStatus: "unauthenticated" },
        ];
  const conn = await connectAndHello(deviceId, token, 1, {
    machine: { name, memTotalMB: 65536, memFreeMB: 32768 },
    agents,
    ...(accounts ? { accounts } : {}),
    repos: [{ repoId: "/srv/otto", name: "otto", path: "/srv/otto", defaultBranch: "main", remote: "git@example:otto.git" }],
    limits: { maxWorkers: 6, running: 0 },
  });
  return { deviceId, ...conn };
}

describe("ADR-0014 Stage 2 — local agent account slots, cooldowns, scheduling & cold handoff", () => {
  it("applies migrations 075 & 076 idempotently with covering partial indexes and preserves single-account behavior", async () => {
    const { deviceId, ws, reader } = await connectSlotMachine({ name: "single-box", includeNamedSlots: false });

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const boundSql = s.sql.bind(raw);
      const mig075 = MIGRATIONS.find((m) => m.id === "075_agent_account_slots");
      const mig076 = MIGRATIONS.find((m) => m.id === "076_agent_account_slot_indexes");
      expect(mig075).toBeDefined();
      expect(mig076).toBeDefined();
      expect(() => mig075!.up(boundSql)).not.toThrow();
      expect(() => mig076!.up(boundSql)).not.toThrow();
      expect(() => mig076!.up(boundSql)).not.toThrow();

      const idxNames = new Set(
        boundSql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sh_worker'`.map(
          (r) => r.name,
        ),
      );
      expect(idxNames.has("idx_sh_worker_active_slot")).toBe(true);
      expect(idxNames.has("idx_sh_worker_parked_slot")).toBe(true);

      const activePlan = boundSql<{ detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT COALESCE(NULLIF(account, ''), 'default') AS slot, COUNT(*) AS n
        FROM sh_worker
        WHERE deviceId = ${deviceId} AND agent = 'codex'
          AND state IN ('starting', 'running', 'recovering', 'queued')
        GROUP BY COALESCE(NULLIF(account, ''), 'default')
      `.map((r) => r.detail).join(" | ");
      const parkedPlan = boundSql<{ detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT COALESCE(NULLIF(account, ''), 'default') AS slot, COUNT(*) AS n
        FROM sh_worker
        WHERE deviceId = ${deviceId} AND agent = 'codex'
          AND (state = 'lost' OR (state = 'idle' AND lastOutcome = 'error:rate_limited'))
        GROUP BY COALESCE(NULLIF(account, ''), 'default')
      `.map((r) => r.detail).join(" | ");
      expect(activePlan).toContain("idx_sh_worker_active_slot");
      expect(parkedPlan).toContain("idx_sh_worker_parked_slot");
      const unionPlan = boundSql<{ detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT deviceId, agent, COALESCE(NULLIF(account, ''), 'default') AS slot, 'active' AS bucket, COUNT(*) AS n
        FROM sh_worker
        WHERE state IN ('starting', 'running', 'recovering', 'queued')
        GROUP BY deviceId, agent, COALESCE(NULLIF(account, ''), 'default')
        UNION ALL
        SELECT deviceId, agent, COALESCE(NULLIF(account, ''), 'default') AS slot, 'parked' AS bucket, COUNT(*) AS n
        FROM sh_worker
        WHERE state = 'lost' OR (state = 'idle' AND lastOutcome = 'error:rate_limited')
        GROUP BY deviceId, agent, COALESCE(NULLIF(account, ''), 'default')
      `.map((r) => r.detail).join(" | ");
      expect(unionPlan).toContain("idx_sh_worker_active_slot");
      expect(unionPlan).toContain("idx_sh_worker_parked_slot");
      expect(s.ledger.machines.get(deviceId)?.accounts).toEqual([]);

      // S2: malformed elements inside accountsJson must be filtered out instead of crashing viewMachine / pickSlot.
      const malformedJson = JSON.stringify([
        null,
        { bad: 1 },
        { agent: "codex", slot: 123, managed: false, enabled: true, needsSignIn: false, priority: 0, authStatus: "ready" },
        { agent: "codex", slot: "default", managed: false, enabled: true, needsSignIn: false, priority: 0, authStatus: "ready" },
      ]);
      boundSql`UPDATE sh_machine SET accountsJson = ${malformedJson} WHERE deviceId = ${deviceId}`;
      const sanitized = s.ledger.machines.get(deviceId)!;
      expect(sanitized.accounts).toHaveLength(1);
      expect(sanitized.accounts?.[0]?.slot).toBe("default");
      expect(s.ledger.cooldowns.pickSlot(sanitized, { agent: "codex" })).toMatchObject({ ok: true, slot: "default" });
      boundSql`UPDATE sh_machine SET accountsJson = '[]' WHERE deviceId = ${deviceId}`;
    });

    const out = await ownerStub().dispatchForTest({
      prompt: "Single-slot regression check",
      repoRef: "otto",
      newTitle: "Single-slot task",
      agent: "codex",
    });
    expect(out.kind).toBe("dispatched");
    const cmd = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker");
    const args = cmd.args as Record<string, unknown>;
    expect(args.agent).toBe("codex");
    expect(args.account).toBeUndefined();

    const wId = String(args.workerId);
    sendEvents(ws, [
      { workerId: wId, seq: 1, ts: Date.now(), type: "started", sessionId: "s-single", branch: "otto/single" },
      { workerId: wId, seq: 2, ts: Date.now(), type: "settled", outcome: "error", errorClass: "rate_limited", limitedUntil: Date.now() + 20 * 60_000, errorMessage: "5h window exhausted" },
    ]);
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.cooldowns.listActive(deviceId)),
      (list) => list.length === 1,
      "single-slot agent:codex cooldown",
    );
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.workers.get(wId)?.account).toBeNull();
      expect(s.ledger.cooldowns.listActive(deviceId)[0]?.scopeKey).toBe("agent:codex");
    });
    ws.close();
  });

  it("isolates slot cooldowns and ensures plus-b started/reported clears ONLY plus-b (never default or plus-a)", async () => {
    const { deviceId, ws, reader } = await connectSlotMachine();
    const until = Date.now() + 30 * 60_000;

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.cooldowns.record({ deviceId, agent: "codex", scopeKey: "agent:codex", limitedUntil: until, reason: "default full" });
      s.ledger.cooldowns.record({ deviceId, agent: "codex", scopeKey: "agent:codex:plus-a", limitedUntil: until, reason: "plus-a full" });
      s.ledger.profiles.upsert({
        profileId: "codex-a",
        label: "Codex A",
        roleKind: "builder",
        notes: "Pinned to plus-a with plus-b fallback",
        agent: "codex",
        account: "plus-a",
        defaultMode: "write",
        fallbackProfiles: ["codex-b"],
        enabled: true,
      });
      s.ledger.profiles.upsert({
        profileId: "codex-b",
        label: "Codex B",
        roleKind: "builder",
        notes: "Pinned to plus-b",
        agent: "codex",
        account: "plus-b",
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });
    });

    const d1 = await ownerStub().dispatchForTest({ prompt: "Build on healthy slot", repoRef: "otto", newTitle: "Slot isolation", profile: "codex-a" });
    expect(d1.kind).toBe("dispatched");
    const cmd = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker");
    const wB = String((cmd.args as Record<string, unknown>).workerId);
    expect((cmd.args as Record<string, unknown>).account).toBe("plus-b");

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      (raw as unknown as InternalSteward).ledger.cooldowns.record({ deviceId, agent: "codex", scopeKey: "agent:codex:plus-b", limitedUntil: until, reason: "transient plus-b" });
    });
    sendEvents(ws, [{ workerId: wB, seq: 1, ts: Date.now(), type: "started", sessionId: "sess-b", branch: "otto/slot-b" }]);

    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(wB)?.state),
      (st) => st === "running",
      "plus-b started",
    );
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.cooldowns.activeFor(deviceId, "agent:codex:plus-b")).toBeNull();
      expect(s.ledger.cooldowns.activeFor(deviceId, "agent:codex")).not.toBeNull();
      expect(s.ledger.cooldowns.activeFor(deviceId, "agent:codex:plus-a")).not.toBeNull();
      s.ledger.cooldowns.record({ deviceId, agent: "codex", scopeKey: "agent:codex:plus-b", limitedUntil: until, reason: "transient before report" });
    });

    sendEvents(ws, [
      { workerId: wB, seq: 2, ts: Date.now(), type: "report", status: "done", summary: "Done on plus-b" },
      { workerId: wB, seq: 3, ts: Date.now(), type: "settled", outcome: "reported" },
    ]);
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(wB)?.state),
      (st) => st === "idle",
      "plus-b settled reported",
    );
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.cooldowns.activeFor(deviceId, "agent:codex:plus-b")).toBeNull();
      expect(s.ledger.cooldowns.activeFor(deviceId, "agent:codex")).not.toBeNull();
      expect(s.ledger.cooldowns.activeFor(deviceId, "agent:codex:plus-a")).not.toBeNull();
    });
    ws.close();
  });

  it("sticky-fills sequential `auto` runs, spreads parallel dispatches/committees, pins resume, and fails closed on `account_missing`", async () => {
    const { ws, reader } = await connectSlotMachine();

    const r1 = await ownerStub().dispatchForTest({ prompt: "Seq 1", repoRef: "otto", newTitle: "Seq 1", agent: "codex" });
    expect(r1.kind).toBe("dispatched");
    const c1 = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker");
    const w1 = String((c1.args as Record<string, unknown>).workerId);
    expect((c1.args as Record<string, unknown>).account).toBeUndefined();
    sendEvents(ws, [
      { workerId: w1, seq: 1, ts: Date.now(), type: "started", sessionId: "s-seq1", branch: "otto/seq1" },
      { workerId: w1, seq: 2, ts: Date.now(), type: "report", status: "done", summary: "ok" },
      { workerId: w1, seq: 3, ts: Date.now(), type: "settled", outcome: "reported" },
    ]);
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(w1)?.state),
      (st) => st === "idle",
      "w1 idle",
    );

    const r2 = await ownerStub().dispatchForTest({ prompt: "Seq 2", repoRef: "otto", newTitle: "Seq 2", agent: "codex" });
    expect(r2.kind).toBe("dispatched");
    const c2 = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).workerId !== w1);
    const w2 = String((c2.args as Record<string, unknown>).workerId);
    expect((c2.args as Record<string, unknown>).account).toBeUndefined();

    const [pA, pB] = await runInDurableObject(ownerStub(), (raw: Steward) => {
      const d = (raw as unknown as InternalSteward).dispatcher;
      return Promise.all([
        d.startWorker({ prompt: "Par A", repoRef: "otto", newTitle: "Par A", agent: "codex", provenance: "test", cmdId: "par:a" }),
        d.startWorker({ prompt: "Par B", repoRef: "otto", newTitle: "Par B", agent: "codex", provenance: "test", cmdId: "par:b" }),
      ]);
    });
    expect(pA.kind).toBe("dispatched");
    expect(pB.kind).toBe("dispatched");
    const cA = await reader.nextWhere((m) => m.t === "cmd" && m.id === "par:a");
    const cB = await reader.nextWhere((m) => m.t === "cmd" && m.id === "par:b");
    expect([(cA.args as Record<string, unknown>).account, (cB.args as Record<string, unknown>).account].sort()).toEqual(["plus-a", "plus-b"]);

    const wA = String((cA.args as Record<string, unknown>).workerId);
    const wB = String((cB.args as Record<string, unknown>).workerId);
    for (const [wid, sid] of [[w2, "s-2"], [wA, "s-a"], [wB, "s-b"]] as const) {
      sendEvents(ws, [
        { workerId: wid, seq: 1, ts: Date.now(), type: "started", sessionId: sid, branch: `otto/${sid}` },
        { workerId: wid, seq: 2, ts: Date.now(), type: "report", status: "done", summary: "ok" },
        { workerId: wid, seq: 3, ts: Date.now(), type: "settled", outcome: "reported" },
      ]);
    }
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(wB)?.state),
      (st) => st === "idle",
      "wB idle",
    );

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.profiles.upsert({
        profileId: "ro-codex",
        label: "Codex RO",
        roleKind: "advisor",
        notes: "Readonly codex",
        agent: "codex",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
      const cmt = await s.dispatcher.spawnCommittee({
        topic: "Audit auth",
        prompt: "Inspect auth boundaries",
        repoRef: "otto",
        newTitle: "Committee spread",
        members: [
          { memberId: "sec", lens: "Security lens", profile: "ro-codex" },
          { memberId: "perf", lens: "Latency lens", profile: "ro-codex" },
        ],
        provenance: "user:msg_cmt",
        cmdId: "cmt:spread",
      });
      expect(cmt.kind).toBe("spawned");
      if (cmt.kind === "spawned") {
        const slots = cmt.members.map((m) => s.ledger.workers.get(m.workerId)?.account ?? "default").sort();
        expect(slots).toEqual(["default", "plus-a"]);
      }
    });

    const threadA = pA.kind === "dispatched" ? pA.threadId : "";
    const resumed = await ownerStub().dispatchForTest({ prompt: "Continue on plus-a", repoRef: "otto", threadId: threadA, agent: "codex" });
    expect(resumed.kind).toBe("dispatched");
    if (resumed.kind === "dispatched") {
      expect(resumed.continuation?.action).toBe("resume");
      expect(resumed.continuation?.account).toBe("plus-a");
    }
    const resumeSend = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "send" && m.workerId === wA);
    expect(resumeSend.workerId).toBe(wA);

    sendEvents(ws, [{ workerId: wA, seq: 4, ts: Date.now(), type: "settled", outcome: "error", code: "account_missing", errorMessage: "slot plus-a disabled" }]);
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(wA)?.lastOutcome),
      (out) => out === "account_missing",
      "wA account_missing",
    );
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.workers.get(wA)?.state).toBe("broken");
      const sendAfterMissing = await s.dispatcher.sendToWorker({ workerId: wA, text: "Should fail closed", intent: "auto", provenance: "test", cmdId: "send:missing" });
      expect(sendAfterMissing.kind).toBe("refused");
    });
    ws.close();
  });

  it("enforces same-family invariance across codex slots and executes atomic single-writer cold handoff", async () => {
    const { deviceId, ws, reader } = await connectSlotMachine({ includeClaude: true });

    const bOut = await ownerStub().dispatchForTest({
      prompt: "Gated codex build",
      repoRef: "otto",
      newTitle: "Handoff & blind gate",
      agent: "codex",
      account: "plus-a",
      recipe: "gated-standard",
      contract: { maxRepairRounds: 1 },
    });
    expect(bOut.kind).toBe("dispatched");
    const bCmd = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker");
    const wTarget = String((bCmd.args as Record<string, unknown>).workerId);

    const kOut = await ownerStub().dispatchForTest({ prompt: "Keep parked on plus-a", repoRef: "otto", newTitle: "Keep parked", agent: "codex", account: "plus-a" });
    expect(kOut.kind).toBe("dispatched");
    const kCmd = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).workerId !== wTarget);
    const wKeep = String((kCmd.args as Record<string, unknown>).workerId);

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.profiles.upsert({ profileId: "same-family-codex-verifier", label: "Codex Plus-B Verifier", roleKind: "verifier", notes: "Same family", agent: "codex", account: "plus-b", defaultMode: "readonly", fallbackProfiles: [], enabled: true });
      s.ledger.profiles.upsert({ profileId: "cross-family-claude-verifier", label: "Claude Verifier", roleKind: "verifier", notes: "Cross family", agent: "claude-code", defaultMode: "readonly", fallbackProfiles: [], enabled: true });
    });

    // Short cooldown (< default 20m Tier A threshold) stays parked for manual cold handoff & auto-resume.
    const until = Date.now() + 15 * 60_000;
    for (const [wid, br] of [[wTarget, "otto/handoff-target"], [wKeep, "otto/keep-parked"]] as const) {
      sendEvents(ws, [
        { workerId: wid, seq: 1, ts: Date.now(), type: "started", sessionId: `sess-${wid}`, branch: br },
        { workerId: wid, seq: 2, ts: Date.now(), type: "settled", outcome: "error", errorClass: "rate_limited", limitedUntil: until, errorMessage: "plus-a 5h quota hit" },
      ]);
    }
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(wKeep)?.lastOutcome),
      (o) => o === "error:rate_limited",
      "both plus-a workers parked",
    );

    let wReplacement = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const handoff = await s.dispatcher.coldHandoffWorker({ workerId: wTarget, cmdId: "handoff:target", provenance: "owner:web" });
      expect(handoff.kind).toBe("dispatched");
      if (handoff.kind !== "dispatched") return;
      wReplacement = handoff.workerId;
      expect(handoff.fromAccount).toBe("plus-a");
      expect(handoff.toAccount).toBe("default");
      expect(s.ledger.workers.get(wTarget)?.lastOutcome).toBe("superseded:account_handoff");
      expect(s.ledger.workers.get(wTarget)?.worktreeStatus).toBe("none");
      expect((await s.dispatcher.sendToWorker({ workerId: wTarget, text: "hi", intent: "auto", provenance: "test", cmdId: "old:send" })).kind).toBe("refused");
      expect((await s.dispatcher.interruptWorker({ workerId: wTarget, [INTERRUPT_THEN]: "hi", provenance: "test", cmdId: "old:int" })).kind).toBe("refused");
    });

    const handoffCmd = await reader.nextWhere((m) => m.t === "cmd" && m.id === "handoff:target");
    expect((handoffCmd.args as Record<string, unknown>).base).toBe("otto/handoff-target");
    expect((handoffCmd.args as Record<string, unknown>).handoffFromWorkerId).toBe(wTarget);
    expect((handoffCmd.args as Record<string, unknown>).account).toBeUndefined();

    sendEvents(ws, [
      { workerId: wReplacement, seq: 1, ts: Date.now(), type: "started", sessionId: "sess-repl", branch: "otto/handoff-target" },
      { workerId: wReplacement, seq: 2, ts: Date.now(), type: "report", status: "done", summary: "Finished", git: { branch: "otto/handoff-target", base: "main", ahead: 1, dirty: 0, filesChanged: 1, insertions: 3, deletions: 0, pushed: false } },
      { workerId: wReplacement, seq: 3, ts: Date.now(), type: "settled", outcome: "reported" },
    ]);
    const verifierCmd = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker" && String(m.id).startsWith("gate-verify:"));
    expect((verifierCmd.args as Record<string, unknown>).agent).toBe("claude-code");

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const boundSql = s.sql.bind(raw);
      const past = Date.now() - 1000;
      boundSql`UPDATE sh_agent_cooldown SET limitedUntil = ${past} WHERE deviceId = ${deviceId} AND scopeKey = 'agent:codex:plus-a'`;
      boundSql`UPDATE sh_wake SET dueAt = ${past} WHERE operationId LIKE 'cooldown:%'`;
      await s.drainWakes();
    });
    const wakeSend = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "send");
    expect(String(wakeSend.workerId)).toBe(wKeep);
    ws.close();
  });

  it("refuses parallel write plans when slots are unavailable (never falling back to default), keeps markResumeFailed idempotent on account_missing, preserves unknown default while named slot awaits sign-in, and picks uncooled slots for PR blind review", async () => {
    const { deviceId, ws, reader } = await connectSlotMachine({ name: "guard-box", includeClaude: true });

    // 1. MF2: parallel split refuses cleanly when explicit profile account is cooling, leaving zero registered legs/groups.
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.profiles.upsert({
        profileId: "codex-plus-a-pinned",
        label: "Codex Plus-A",
        roleKind: "builder",
        notes: "Pinned to plus-a",
        agent: "codex",
        account: "plus-a",
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });
      s.ledger.cooldowns.record({
        deviceId,
        scopeKey: "agent:codex:plus-a",
        agent: "codex",
        limitedUntil: Date.now() + 20 * 60_000,
        reason: "plus-a cooling",
      });
      const out = await s.dispatcher.dispatchPlan({
        topology: "split",
        repoRef: "otto",
        newTitle: "Cooling split should fail closed",
        provenance: "user:msg_1",
        cmdId: "plan:fail-closed:1",
        legs: [
          { legId: "leg-a", prompt: "Edit A", profile: "codex-plus-a-pinned", contract: { inScope: ["a.ts"] } },
          { legId: "leg-b", prompt: "Edit B", profile: "codex-plus-a-pinned", contract: { inScope: ["b.ts"] } },
        ],
      });
      expect(out.kind).toBe("refused");
      expect(s.sql.bind(raw)`SELECT workerId FROM sh_worker`).toHaveLength(0);
    });
    expect(reader.has((m) => m.t === "cmd" && m.kind === "start_worker")).toBe(false);

    // 2. MF3: markResumeFailed("account_missing") is idempotent when worker already settled broken or retried.
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const th = s.ledger.threads.create({ title: "Account missing idempotency", goal: "Verify idempotent markResumeFailed" });
      s.ledger.workers.register({
        workerId: "w-am-1",
        threadId: th.threadId,
        deviceId,
        repoId: "/srv/otto",
        agent: "codex",
        account: "plus-a",
        mode: "write",
        cmdId: "cmd-am-1",
        hasWorktree: true,
      });
      // First call while `starting` settles broken + 1 timeline note + 1 failure_push.
      expect(s.ledger.workers.markResumeFailed("w-am-1", "cmd-am-1", "account_missing: removed")).toBe(true);
      expect(s.ledger.workers.get("w-am-1")).toMatchObject({ state: "broken", lastOutcome: "account_missing" });
      const notesAfterFirst = s.ledger.timeline.list(th.threadId).filter((e) => e.kind === "note").length;
      // Second call (network retry or post-settled cmd_result) must be a no-op!
      expect(s.ledger.workers.markResumeFailed("w-am-1", "cmd-am-1", "account_missing: removed")).toBe(false);
      const notesAfterSecond = s.ledger.timeline.list(th.threadId).filter((e) => e.kind === "note").length;
      expect(notesAfterSecond).toBe(notesAfterFirst);
    });

    // 3. SF2: adding an unauthenticated named slot keeps an existing `unknown` default slot usable until a ready named slot exists.
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.machines.setAccounts(deviceId, [
        { agent: "codex", slot: "default", managed: false, enabled: true, needsSignIn: false, priority: 0, authStatus: "unknown" },
        { agent: "codex", slot: "new-pending", managed: true, enabled: true, needsSignIn: true, priority: 100, authStatus: "unauthenticated" },
      ]);
      const avail = s.ledger.cooldowns.hasAvailableSlot(deviceId, "codex", { requestedAccount: "auto" });
      expect(avail).toEqual({ ok: true, slot: "default" });
    });

    // 4. SF4: PR blind review selects healthy uncooled alternate slot (`plus-b`) when `default` is cooling.
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward & {
        prWatches: { create(input: { id: string; threadId: string; url: string }): { id: string } };
        prIntelSvc: { runBlindPrReviewForWatch(watchId: string, opts?: { dispatchReadonlyWorker?: boolean; provenanceMsgId?: string }): Promise<{ ok: boolean; dispatchedWorkerId?: string }> };
        connectorProto: { readGitPrDiff: (...args: unknown[]) => Promise<unknown> };
      };
      s.ledger.machines.setAccounts(deviceId, [
        { agent: "codex", slot: "default", managed: false, enabled: true, needsSignIn: false, priority: 0, authStatus: "ready" },
        { agent: "codex", slot: "plus-b", managed: true, enabled: true, needsSignIn: false, priority: 100, authStatus: "ready" },
      ]);
      s.ledger.cooldowns.clear(deviceId, "agent:codex:plus-a");
      s.ledger.cooldowns.record({
        deviceId,
        scopeKey: "agent:codex",
        agent: "codex",
        limitedUntil: Date.now() + 20 * 60_000,
        reason: "default cooling",
      });
      // Cooldown pi & claude-code so codex is selected as cross-family reviewer for a pi author.
      s.ledger.cooldowns.record({
        deviceId,
        scopeKey: "agent:claude-code",
        agent: "claude-code",
        limitedUntil: Date.now() + 20 * 60_000,
        reason: "claude cooling",
      });
      const th = s.ledger.threads.create({ title: "Blind review slot pick", goal: "Verify PR blind review selects alternate slot" });
      s.ledger.threads.addRepo(th.threadId, "/srv/otto");
      s.ledger.workers.register({
        workerId: "w-author-pi",
        threadId: th.threadId,
        deviceId,
        repoId: "/srv/otto",
        agent: "pi",
        mode: "write",
        hasWorktree: true,
      });
      const watch = s.prWatches.create({
        id: "pw_blind_1",
        threadId: th.threadId,
        url: "https://github.com/acme/otto/pull/42",
      });
      s.connectorProto.readGitPrDiff = async () => ({
        ok: true,
        diff: {
          headSha: "1234567890abcdef1234567890abcdef12345678",
          baseSha: "abcdef1234567890abcdef1234567890abcdef12",
          parentCount: 1,
          filesChanged: 1,
          changedFiles: ["a.ts"],
          insertions: 1,
          deletions: 0,
          patch: "diff --git a/a.ts b/a.ts\n+export const x = 1;\n",
          truncated: false,
        },
      });
      const rev = await s.prIntelSvc.runBlindPrReviewForWatch(watch.id, {
        dispatchReadonlyWorker: true,
        provenanceMsgId: "user:msg_pr_1",
      });
      expect(rev.ok).toBe(true);
      expect(rev.dispatchedWorkerId).toBeTruthy();
      expect(s.ledger.workers.get(rev.dispatchedWorkerId!)?.account).toBe("plus-b");

      // S5: availabilityOnly must NOT mutate claimedInBatch even for explicit slots; mixed pinned+auto batch picker spreads cleanly.
      s.ledger.cooldowns.clear(deviceId, "agent:codex");
      const machine = s.ledger.machines.get(deviceId)!;
      const probeClaims = new Map<string, number>();
      expect(
        s.ledger.cooldowns.pickSlot(machine, {
          agent: "codex",
          requestedAccount: "plus-b",
          claimedInBatch: probeClaims,
          availabilityOnly: true,
        }),
      ).toMatchObject({ ok: true, slot: "plus-b" });
      expect(probeClaims.size).toBe(0);

      const batch = s.ledger.cooldowns.createBatchPicker();
      const leg1 = batch.pick(machine, { agent: "codex", requestedAccount: "plus-b" });
      const leg2 = batch.pick(machine, { agent: "codex", requestedAccount: "auto" });
      expect(leg1).toMatchObject({ ok: true, slot: "plus-b" });
      expect(leg2).toMatchObject({ ok: true, slot: "default" });
    });

    const blindCmd = await reader.nextWhere((m) => m.t === "cmd" && String(m.id).startsWith("blindreview:"));
    expect((blindCmd.args as Record<string, unknown>).agent).toBe("codex");
    expect((blindCmd.args as Record<string, unknown>).account).toBe("plus-b");

    ws.close();
  });
});
