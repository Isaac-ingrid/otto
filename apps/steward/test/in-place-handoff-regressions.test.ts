// ADR-0030 review regression suite (MF-1..MF-8, SF-1..SF-6, WF-3, WS-1, WS-3, CS-2):
// Kept in a dedicated test file (WS-4) and run on both `workerd` and `STEWARD_TEST_RUNTIME=node`.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { L1_CHECKPOINT_MARKER } from "@isaac2ingrid/protocol";
import { classifyHandoffSource } from "../src/cold-handoff.ts";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { SqlExecutor } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import {
  FULL_AGENT_CAPS,
  configureAndBind,
  connectAndHello,
  modelRequests,
  openBrowserSession,
  ownerStub,
  pairDevice,
  resetLedgerState,
  scriptModel,
  sendWorkerEvents as sendEvents,
  waitForCondition as waitFor,
  waitRunsSettled,
} from "./helpers.ts";

const ORIGIN = "https://example.com";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  drainWakes: () => Promise<void>;
  drainNotifications: () => Promise<void>;
  sql: SqlExecutor;
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function connectTestBox(opts?: {
  claudeAuthStatus?: "ready" | "unauthenticated";
  includePi?: boolean;
}) {
  const { deviceId, token } = await pairDevice("reg-box");
  const agents: Array<Record<string, unknown>> = [
    ...(opts?.includePi !== false
      ? [{ kind: "pi", version: "1.4.0", authStatus: "ready", capabilities: FULL_AGENT_CAPS }]
      : []),
    { kind: "codex", version: "0.180.0", authStatus: "ready", capabilities: FULL_AGENT_CAPS },
    {
      kind: "claude-code",
      version: "1.1.0",
      authStatus: opts?.claudeAuthStatus ?? "ready",
      capabilities: FULL_AGENT_CAPS,
    },
  ];
  const conn = await connectAndHello(deviceId, token, 1, {
    machine: { name: "reg-box", memTotalMB: 65536, memFreeMB: 32768 },
    agents,
    accounts: [
      { agent: "codex", slot: "default", managed: false, enabled: true, needsSignIn: false, priority: 0, authStatus: "ready" },
      { agent: "codex", slot: "plus-a", managed: true, enabled: true, needsSignIn: false, priority: 100, authStatus: "ready" },
    ],
    capabilities: { inPlaceHandoff: true },
    repos: [
      { repoId: "/srv/otto", name: "otto", path: "/srv/otto", defaultBranch: "main", remote: "git@example:otto.git" },
    ],
    limits: { maxWorkers: 8, running: 0 },
  });
  return { deviceId, token, ...conn };
}

async function startRunningWorker(
  ws: WebSocket,
  reader: { nextWhere: (pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>> },
  opts: { prompt: string; agent?: string; account?: string; threadId?: string; branch?: string; profile?: string },
) {
  const out = await ownerStub().dispatchForTest({
    prompt: opts.prompt,
    repoRef: "otto",
    ...(opts.threadId ? { threadId: opts.threadId } : { newTitle: opts.prompt }),
    ...(opts.agent ? { agent: opts.agent } : {}),
    ...(opts.account ? { account: opts.account } : {}),
    ...(opts.profile ? { profile: opts.profile } : {}),
  });
  expect(out.kind, JSON.stringify(out)).toBe("dispatched");
  const cmd = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker");
  const args = cmd.args as Record<string, unknown>;
  const workerId = String(args.workerId);
  const threadId = String(args.threadId);
  const branch = opts.branch ?? `otto/${workerId}`;
  ws.send(JSON.stringify({ t: "cmd_ack", re: cmd.id, status: "accepted" }));
  ws.send(JSON.stringify({ t: "cmd_result", re: cmd.id, ok: true, data: { sessionId: `sess-${workerId}`, branch } }));
  sendEvents(ws, [{ workerId, seq: 1, ts: Date.now(), type: "started", sessionId: `sess-${workerId}`, branch }]);
  await waitFor(
    () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(workerId)?.state),
    (s) => s === "running",
    `worker ${workerId} running`,
  );
  return { workerId, threadId, branch, cmdArgs: args };
}

describe("ADR-0030 review regressions", () => {
  it("MF-1: 24h budget-exhausted decision card uses colon-free qid, attaches questionId (critical), shows in Needs You, and handles button clicks", async () => {
    const { ws, reader } = await connectTestBox();
    const { getJson, postJson } = await openBrowserSession({ auth: "link", origin: ORIGIN });
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.autoHandoffPolicy.save({ enabled: true, minWaitMinutes: 20, maxEngineSwitchesPer24h: 0, agentOrder: ["claude-code"] });
      // Enable all-day quiet hours to confirm the card stays `critical` via questionId.
      s.ledger.quietPolicy.save({ enabled: true, timeZone: "UTC", startHour: 0, endHour: 23, allowCriticalPush: true });
    });

    const w = await startRunningWorker(ws, reader, { prompt: "Budget card test", agent: "codex", account: "plus-a" });
    // Also cool `default` slot so Priority 1 (same-agent slot switch) doesn't apply and Tier A hits budget cap.
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const defaultScope = s.ledger.cooldowns.scopeFor({ agent: "codex", account: "default" });
      s.ledger.cooldowns.record({
        deviceId: s.ledger.workers.get(w.workerId)!.deviceId,
        agent: "codex",
        provider: defaultScope.provider,
        scopeKey: defaultScope.scopeKey,
        limitedUntil: Date.now() + 60 * 60_000,
        reason: "default cooling",
      });
    });

    sendEvents(ws, [
      {
        workerId: w.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 45 * 60_000,
        errorMessage: "429 window",
      },
    ]);

    const qid = `q_handoff_budget_${w.threadId}_${w.workerId}`;
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.questions.get(qid)?.status ?? null),
      (st) => st === "open",
      "budget exhausted question opened with colon-free qid",
    );

    // Outbound card row must carry `questionId` and NOT be held under quiet hours!
    let cardMsgId = "";
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const boundSql = s.sql.bind(raw);
      const outRow = boundSql<{ id: string; questionId: string | null; holdReason: string | null }>`
        SELECT id, questionId, holdReason FROM sh_outbound WHERE id = ${qid}
      `[0];
      expect(outRow).toBeDefined();
      expect(outRow!.questionId).toBe(qid);
      expect(outRow!.holdReason).toBeNull();
      cardMsgId = outRow!.id;
    });

    // Workspace snapshot lists the card under `attention` (Needs You)!
    const snap = await getJson<{ attention: Array<{ id: string }> }>("/app/api/workspace");
    expect(snap.status).toBe(200);
    expect(snap.data.attention.some((c) => c.id === cardMsgId)).toBe(true);

    // Clicking button `ask:${qid}:0` succeeds and answers the question (instead of "does not exist").
    await scriptModel(fauxAssistantMessage([fauxText("好的，继续等待额度恢复。")]));
    const clickRes = await postJson("/app/api/actions", {
      id: "act-budget-1",
      action: `ask:${qid}:0`,
      cardId: cardMsgId,
    });
    expect(clickRes.status).toBe(202);
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.questions.get(qid)?.status ?? null),
      (st) => st === "answered",
      "budget question answered via button click",
    );
  });

  it("MF-2 & MF-6 & SF-4: Tier B autonomous handoff_worker increments autoHops by exactly 1, marks unread on quiet notice, and enforces atomic 24h budget through fallbackProfiles + ping-pong exclusion", async () => {
    const { deviceId, ws, reader } = await connectTestBox();
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.autoHandoffPolicy.save({ enabled: true, minWaitMinutes: 20, maxEngineSwitchesPer24h: 1, agentOrder: ["claude-code", "pi"] });
      s.ledger.profiles.upsert({
        profileId: "b-claude",
        label: "Claude Builder",
        roleKind: "builder",
        notes: "Claude",
        agent: "claude-code",
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });
      s.ledger.profiles.upsert({
        profileId: "b-pi",
        label: "Pi Builder",
        roleKind: "builder",
        notes: "Pi",
        agent: "pi",
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });
      // Root profile uses same engine `codex`, with cross-engine fallback `b-pi`.
      s.ledger.profiles.upsert({
        profileId: "b-codex-fb",
        label: "Codex with Pi fallback",
        roleKind: "builder",
        notes: "Codex -> Pi",
        agent: "codex",
        defaultMode: "write",
        fallbackProfiles: ["b-pi"],
        enabled: true,
      });
    });

    const w1 = await startRunningWorker(ws, reader, { prompt: "Tier B stall task", agent: "codex", account: "plus-a" });
    // Put w1 into broken + error:stall and mark thread read beforehand to verify SF-4 unread mark.
    sendEvents(ws, [
      { workerId: w1.workerId, seq: 2, ts: Date.now(), type: "settled", outcome: "error", errorClass: "stall", errorMessage: "stalled" },
    ]);
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(w1.workerId)?.state),
      (st) => st === "broken",
      "w1 broken error:stall",
    );
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.threads.resetAutoHops(w1.threadId);
      s.ledger.threads.markRead(w1.threadId);
    });

    // 1. Trigger a real Tier B event-wake run calling `handoff_worker` on w1 -> claude-code.
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("handoff_worker", { workerId: w1.workerId, targetProfileId: "b-claude", reason: "stall rescue" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("已自动救援切至 claude-code。")]),
    );
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.wakes.queue("event", "wake:tierb:rescue1", "处理卡死 worker", {
        operationId: "wake:tierb:rescue1",
        threadId: w1.threadId,
        dueAt: Date.now() - 10,
      });
      await s.drainWakes();
    });
    const cmdB1 = await reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).handoffFromWorkerId === w1.workerId,
    );
    await waitRunsSettled();

    const w2Id = String((cmdB1.args as Record<string, unknown>).workerId);
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      // MF-2: autoHops MUST be incremented by EXACTLY 1 (never 3!).
      expect(s.ledger.threads.get(w1.threadId)?.autoHops).toBe(1);
      // SF-4: quiet auto-handoff notice marked thread unread for morning digest visibility.
      expect(s.ledger.threads.get(w1.threadId)?.unread).toBe(true);
      expect(s.ledger.workers.countAutoEngineHandoffs24h(w1.threadId)).toBe(1);
    });

    // 2. Now start w2 and stall it; cool all codex slots so `b-codex-fb` walks fallbackProfiles to `b-pi`.
    // Because maxEngineSwitchesPer24h = 1 is ALREADY consumed, Tier B MUST be refused atomically (`auto_budget_exhausted`)!
    sendEvents(ws, [
      { workerId: w2Id, seq: 1, ts: Date.now(), type: "started", sessionId: "sess-w2", branch: w1.branch },
      { workerId: w2Id, seq: 2, ts: Date.now(), type: "settled", outcome: "error", errorClass: "stall", errorMessage: "stalled again" },
    ]);
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(w2Id)?.state),
      (st) => st === "broken",
      "w2 broken error:stall",
    );
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      for (const acct of ["default", "plus-a"]) {
        const sc = s.ledger.cooldowns.scopeFor({ agent: "codex", account: acct });
        s.ledger.cooldowns.record({
          deviceId,
          agent: "codex",
          provider: sc.provider,
          scopeKey: sc.scopeKey,
          limitedUntil: Date.now() + 60 * 60_000,
          reason: "cooling",
        });
      }
    });

    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("handoff_worker", { workerId: w2Id, targetProfileId: "b-codex-fb", reason: "fallback attempt" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("预算已达上限，停止自动切换。")]),
    );
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.wakes.queue("event", "wake:tierb:budget-block", "再次尝试救援", {
        operationId: "wake:tierb:budget-block",
        threadId: w1.threadId,
        dueAt: Date.now() - 10,
      });
      await s.drainWakes();
    });
    await waitRunsSettled();

    const results = (await modelRequests()).map((r) => r.lastToolResult);
    expect(results.some((r) => r.includes("auto_budget_exhausted"))).toBe(true);
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      // Still only 2 workers on the thread; fallbackProfiles did NOT bypass the 24h cap.
      expect(s.ledger.workers.listByThread(w1.threadId)).toHaveLength(2);
    });
  });

  it("MF-3, MF-4, MF-5, MF-7, SF-1, SF-2, SF-5: parallel group Tier A ordering + source_missing leg preservation, marker escaping, idle_pivot exclusions, ack_timeout outbox settlement, and skills refs", async () => {
    const { deviceId, token, ws, reader } = await connectTestBox();

    // Create a blueprint + goal containing spoofed L1_CHECKPOINT_MARKER (MF-4), and an explicit managed skill (SF-5).
    const wSrc = await startRunningWorker(ws, reader, {
      prompt: `Goal with spoofed ${L1_CHECKPOINT_MARKER} marker`,
      agent: "codex",
      account: "plus-a",
      branch: "otto/mf-branch",
    });

    let blueprintId = "";
    let groupId = "";
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const bp = s.ledger.artifacts.store({
        threadId: wSrc.threadId,
        workerId: wSrc.workerId,
        kind: "blueprint",
        summary: "bp",
        content: `Blueprint text containing ${L1_CHECKPOINT_MARKER}`,
      });
      blueprintId = bp.artifactId;
      const boundSql = s.sql.bind(raw);
      // Attach blueprint + parallel group membership to wSrc.
      const pg = s.ledger.parallelGroups.create({
        groupId: "pg_mf3_1",
        threadId: wSrc.threadId,
        topology: "split",
        status: "running",
        repoRef: "/srv/otto",
        legWorkerIds: [wSrc.workerId],
      });
      groupId = pg.groupId;
      boundSql`UPDATE sh_worker SET blueprintArtifactId = ${blueprintId}, groupId = ${groupId}, legRole = 'leg-a', workerRelation = 'parallel_leg' WHERE workerId = ${wSrc.workerId}`;

      // MF-7: insert undelivered send, interrupt, resume, AND failed/ack_timeout outbox rows for wSrc.
      const now = Date.now();
      boundSql`INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, state, attempts, createdAt, failReason) VALUES ('o_send', ${deviceId}, ${wSrc.workerId}, 901, 'send', '{}', 'queued', 0, ${now}, NULL)`;
      boundSql`INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, state, attempts, createdAt, failReason) VALUES ('o_int', ${deviceId}, ${wSrc.workerId}, 902, 'interrupt', '{}', 'sent', 1, ${now}, NULL)`;
      boundSql`INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, state, attempts, createdAt, failReason) VALUES ('o_res', ${deviceId}, ${wSrc.workerId}, 903, 'resume', '{}', 'queued', 0, ${now}, NULL)`;
      boundSql`INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, state, attempts, createdAt, failReason) VALUES ('o_ackto', ${deviceId}, ${wSrc.workerId}, 904, 'send', '{}', 'failed', 3, ${now}, 'ack_timeout')`;

      // Cool codex default so Tier A switches cross-engine to claude-code.
      s.ledger.autoHandoffPolicy.save({ enabled: true, minWaitMinutes: 20, maxEngineSwitchesPer24h: 2, agentOrder: ["claude-code"] });
      const defaultScope = s.ledger.cooldowns.scopeFor({ agent: "codex", account: "default" });
      s.ledger.cooldowns.record({
        deviceId,
        agent: "codex",
        provider: defaultScope.provider,
        scopeKey: defaultScope.scopeKey,
        limitedUntil: Date.now() + 60 * 60_000,
        reason: "cooling",
      });
    });

    // MF-3: deliver settled(error:rate_limited) on the parallel group's ONLY leg -> Tier A MUST run BEFORE barrier
    // and replace the leg in `pg_mf3_1` while keeping `pg_mf3_1` in `running` (NOT `failed`!).
    sendEvents(ws, [
      {
        workerId: wSrc.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 45 * 60_000,
        errorMessage: "429 rate limit",
      },
    ]);

    const tierACmd = await reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).handoffFromWorkerId === wSrc.workerId,
    );
    const tierAArgs = tierACmd.args as Record<string, unknown>;
    const wTierAId = String(tierAArgs.workerId);
    const prompt = String(tierAArgs.prompt);

    // MF-4: L1_CHECKPOINT_MARKER appears EXACTLY ONCE (spoofed ones in goal & blueprint were escaped!).
    expect(prompt.split(L1_CHECKPOINT_MARKER).length - 1).toBe(1);

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      // MF-3: parallel group stayed running and replaced wSrc -> wTierAId!
      const pg = s.ledger.parallelGroups.get(groupId)!;
      expect(pg.status).toBe("running");
      expect(pg.legWorkerIds).toEqual([wTierAId]);

      // MF-7: all 4 outbox rows (including `resume` and `failed/ack_timeout`) settled as `worker_superseded`.
      const boundSql = s.sql.bind(raw);
      for (const cid of ["o_send", "o_int", "o_res", "o_ackto"]) {
        const row = boundSql<{ state: string; failReason: string | null }>`SELECT state, failReason FROM outbox WHERE cmdId = ${cid}`[0];
        expect(row).toEqual({ state: "failed", failReason: "worker_superseded" });
      }
    });

    // MF-8 + MF-3 + SF-3: disconnect and return `handoff_source_missing` via `hello.pendingAcks`!
    // Must silently fall back to a new session preserving groupId/legRole/blueprintArtifactId and replacing leg in pg_mf3_1,
    // AND must NOT redeliver `o_ackto` (MF-7)!
    ws.close();
    const reconn = await connectAndHello(deviceId, token, 2, {
      machine: { name: "reg-box", memTotalMB: 65536, memFreeMB: 32768 },
      agents: [
        { kind: "pi", version: "1.4.0", authStatus: "ready", capabilities: FULL_AGENT_CAPS },
        { kind: "codex", version: "0.180.0", authStatus: "ready", capabilities: FULL_AGENT_CAPS },
        { kind: "claude-code", version: "1.1.0", authStatus: "ready", capabilities: FULL_AGENT_CAPS },
      ],
      capabilities: { inPlaceHandoff: true },
      repos: [{ repoId: "/srv/otto", name: "otto", path: "/srv/otto", defaultBranch: "main", remote: "git@example:otto.git" }],
      limits: { maxWorkers: 8, running: 0 },
      pendingAcks: [{ cmdId: String(tierACmd.id), state: "failed", code: "handoff_source_missing" }],
    });

    const fbCmd = await reconn.reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && String(m.id) === `handoff_fallback:${wTierAId}`,
    );
    const fbWorkerId = String((fbCmd.args as Record<string, unknown>).workerId);

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const fbRow = s.ledger.workers.get(fbWorkerId)!;
      expect(fbRow.groupId).toBe(groupId);
      expect(fbRow.legRole).toBe("leg-a");
      expect(fbRow.blueprintArtifactId).toBe(blueprintId);
      expect(s.ledger.parallelGroups.get(groupId)?.legWorkerIds).toEqual([fbWorkerId]);
      // MF-7: o_ackto stayed failed/worker_superseded after hello reconnect.
      const boundSql = s.sql.bind(raw);
      expect(boundSql<{ state: string; failReason: string | null }>`SELECT state, failReason FROM outbox WHERE cmdId = 'o_ackto'`[0]).toEqual({
        state: "failed",
        failReason: "worker_superseded",
      });
      // SF-3: timeline does NOT falsely claim starting from the deleted branch.
      const fbDispatchNote = s.ledger.timeline.list(wSrc.threadId).find((e) => e.kind === "dispatch" && e.refs?.includes(fbWorkerId));
      expect(fbDispatchNote?.text).not.toContain(`从分支 ${wSrc.branch} 起跑`);

      // MF-5: idle_pivot refuses account_missing, cancelled*, start_failed*, and handoff_source_missing.
      for (const badOutcome of ["account_missing", "cancelled", "start_failed:err", "handoff_source_missing"]) {
        const fakeIdle = { ...fbRow, state: "idle" as const, sessionId: "sess-x", lastOutcome: badOutcome, groupId: null };
        const res = classifyHandoffSource(s.ledger, fakeIdle);
        expect(res.ok, `idle_pivot must reject ${badOutcome}`).toBe(false);
      }

      // MF-3: classifyHandoffSource rejects terminal parallel group statuses (completed/failed/escalated/premerging).
      s.ledger.parallelGroups.complete(groupId, { status: "completed" });
      const termCheck = classifyHandoffSource(s.ledger, { ...fbRow, state: "idle", sessionId: "sess-y", lastOutcome: "settled:reported" });
      expect(termCheck.ok).toBe(false);
    });
    reconn.ws.close();
  });

  it("MF-8 (duplicate ack) & CS-2 (coded settled) trigger silent handoff_source_missing fallback; SF-1 drops superseded quota_hold", async () => {
    const { ws, reader } = await connectTestBox();
    const w1 = await startRunningWorker(ws, reader, { prompt: "Dup ack missing test", agent: "codex", account: "plus-a" });

    // 1. Trigger via cmd_ack(status: "duplicate", result: { ok: false, error: { code: "handoff_source_missing" } }).
    const h1 = await ownerStub().handoffWorkerForTest({
      workerId: w1.workerId,
      targetAgent: "claude-code",
      warm: true,
      cmdId: "ho:dup-miss-1",
      provenance: "user:test",
    });
    expect(h1.kind).toBe("dispatched");
    if (h1.kind !== "dispatched") return;
    await reader.nextWhere((m) => m.t === "cmd" && m.id === "ho:dup-miss-1");
    ws.send(
      JSON.stringify({
        t: "cmd_ack",
        re: "ho:dup-miss-1",
        status: "duplicate",
        result: { ok: false, error: { code: "handoff_source_missing", message: "missing" } },
      }),
    );
    const fb1 = await reader.nextWhere((m) => m.t === "cmd" && m.id === `handoff_fallback:${h1.workerId}`);
    expect((fb1.args as Record<string, unknown>).handoffFromWorkerId).toBeUndefined();

    // 2. CS-2: trigger via coded settled event on a queued handoff worker.
    const w2 = await startRunningWorker(ws, reader, { prompt: "Queued settled missing test", agent: "codex", account: "plus-a" });
    const h2 = await ownerStub().handoffWorkerForTest({
      workerId: w2.workerId,
      targetAgent: "claude-code",
      warm: true,
      cmdId: "ho:q-miss-2",
      provenance: "user:test",
    });
    expect(h2.kind).toBe("dispatched");
    if (h2.kind !== "dispatched") return;
    await reader.nextWhere((m) => m.t === "cmd" && m.id === "ho:q-miss-2");
    sendEvents(ws, [
      { workerId: h2.workerId, seq: 1, ts: Date.now(), type: "queued", behind: "other-w" },
      { workerId: h2.workerId, seq: 2, ts: Date.now(), type: "settled", outcome: "error", errorClass: "unknown", code: "handoff_source_missing", errorMessage: "gone" },
    ]);
    const fb2 = await reader.nextWhere((m) => m.t === "cmd" && m.id === `handoff_fallback:${h2.workerId}`);
    expect((fb2.args as Record<string, unknown>).handoffFromWorkerId).toBeUndefined();

    // 3. SF-1: a pending quota_hold notification for an already-superseded worker is dropped on drain.
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.notifications.queue(`stale:qh:${w1.workerId}`, "quota_hold", w1.threadId, w1.workerId, null, JSON.stringify({ scopeLabel: "codex" }));
      await s.drainNotifications();
      const boundSql = s.sql.bind(raw);
      expect(boundSql<{ id: string }>`SELECT id FROM sh_outbound WHERE id LIKE ${`%stale:qh:${w1.workerId}%`}`).toHaveLength(0);
    });
  });

  it("WF-3, WS-1, WS-3, SF-6: workspace snapshot matches backend auth/dep-gate guards, API validates CSRF/id_conflict/whitespace model/PUT 400, and same-branch continuation + advisor consult union write lineage", async () => {
    const { ws, reader } = await connectTestBox({ claudeAuthStatus: "unauthenticated" });
    const { cookie, csrf, getJson, postJson } = await openBrowserSession({ auth: "link", origin: ORIGIN });

    // WF-3: claude-code is unauthenticated with no ready managed slot -> snapshot MUST NOT list claude-code!
    const wRun = await startRunningWorker(ws, reader, { prompt: "Snapshot & API guards", agent: "codex", account: "plus-a" });
    const snap1 = await getJson<{
      threads: Array<{ id: string; workers: Array<{ id: string; handoff: { agentSlots: Array<{ agent: string }> } | null }> }>;
    }>("/app/api/workspace");
    const wView1 = snap1.data.threads.find((t) => t.id === wRun.threadId)!.workers.find((w) => w.id === wRun.workerId)!;
    expect(wView1.handoff?.agentSlots.some((s) => s.agent === "claude-code")).toBe(false);
    expect(wView1.handoff?.agentSlots.some((s) => s.agent === "pi")).toBe(true);

    // WS-1: PUT /app/api/settings/auto-handoff invalid values -> 400.
    const badPolicy = await SELF.fetch(`${ORIGIN}/app/api/settings/auto-handoff`, {
      method: "PUT",
      headers: { cookie, origin: ORIGIN, "x-csrf-token": csrf, "content-type": "application/json" },
      body: JSON.stringify({ minWaitMinutes: 0 }),
    });
    expect(badPolicy.status).toBe(400);

    // WS-1: POST /app/api/workers/:id/handoff missing Origin/CSRF -> 403.
    const noOrigin = await SELF.fetch(`${ORIGIN}/app/api/workers/${wRun.workerId}/handoff`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ id: "csrf-1", targetAgent: "pi", warm: true }),
    });
    expect(noOrigin.status).toBe(403);

    // WS-3: whitespace-only targetModel ("   ") resolves to null / agent-default and succeeds!
    const wsModelOk = await postJson<{ ok: boolean; workerId: string; agent: string }>(
      `/app/api/workers/${wRun.workerId}/handoff`,
      { id: "ws-model-1", targetAgent: "pi", targetModel: "   ", warm: true },
    );
    expect(wsModelOk.status).toBe(200);
    expect(wsModelOk.data.agent).toBe("pi");

    // WS-1: reusing same id with different payload -> 409 id_conflict.
    const conflict = await postJson<{ error: string }>(
      `/app/api/workers/${wRun.workerId}/handoff`,
      { id: "ws-model-1", targetAgent: "pi", instruction: "different payload", warm: true },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.data.error).toBe("id_conflict");

    // SF-6 / WS-1: same-branch continuation (`decideContinuation` new session) unions write lineage!
    const wPiId = wsModelOk.data.workerId;
    await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).workerId === wPiId);
    sendEvents(ws, [
      { workerId: wPiId, seq: 1, ts: Date.now(), type: "started", sessionId: "sess-pi-1", branch: wRun.branch },
      { workerId: wPiId, seq: 2, ts: Date.now(), type: "settled", outcome: "reported" },
    ]);
    await waitFor(
      () => runInDurableObject(ownerStub(), (raw: Steward) => (raw as unknown as InternalSteward).ledger.workers.get(wPiId)?.state),
      (st) => st === "idle",
      "pi worker settled",
    );

    const wCont = await startRunningWorker(ws, reader, {
      prompt: "Follow-up same branch on codex",
      agent: "codex",
      account: "default",
      threadId: wRun.threadId,
      branch: wRun.branch,
    });
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      // Cumulative lineage across codex -> pi -> codex preserves both engines!
      expect(s.ledger.workers.get(wCont.workerId)?.lineageEngines).toEqual(["codex", "pi"]);
    });
  });
});
