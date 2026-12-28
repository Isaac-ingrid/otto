// ADR-0016 verification suite (workerd & STEWARD_TEST_RUNTIME=node):
// - Migration 078 idempotency, sh_worker.lineageEnginesJson, sh_auto_handoff_policy defaults
// - Tier A rate-limit threshold (19m stays parked vs 21m auto-hands off), target order
//   (same-agent alternate slot -> fallbackProfiles -> agentOrder), 24h budget exhaustion -> one
//   decision card, ping-pong exclusion, autoHops increment & breaker, enabled=false, legacy degradation
// - State matrix accept/refuse, concurrent CAS, model reset/validation, device pinning, readonly lock
// - Atomic outbox settlement (send/interrupt -> worker_superseded) & direct WS worker_cmd refusal
// - Tier B/C handoff_worker tool authorization (warm requires live user:<msgId> provenance)
// - Decision 4 step 4 handoff_source_missing automatic fallback via decideContinuation()
// - Decision 7 cumulative write lineage union & heterogeneous blind-gate verifier exclusion
// - Decision 5 terminal superseded:* event fence across every event type + both exceptions
// - Decision 8 Web API (/app/api/workers/:id/handoff, /app/api/settings/auto-handoff, workspace snapshot)
import { quotaSettlement, quotaSettlements } from "@isaac2ingrid/protocol/test/quota-settlements.ts";
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { L1_CHECKPOINT_MARKER } from "@isaac2ingrid/protocol";
import type { Dispatcher } from "../src/dispatch.ts";
import { MAX_AUTO_HOPS, type Ledger } from "../src/ledger.ts";
import { MIGRATIONS, type SqlExecutor } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import {
  FULL_AGENT_CAPS,
  configureAndBind,
  connectAndHello,
  messageEvent,
  modelRequests,
  openBrowserSession,
  ownerStub,
  pairDevice,
  postEvent,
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
  sql: SqlExecutor;
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function connectHandoffMachine(opts?: {
  name?: string;
  inPlaceHandoff?: boolean;
  includeClaude?: boolean;
  includePi?: boolean;
  codexSlots?: Array<{ slot: string; enabled?: boolean; needsSignIn?: boolean; priority?: number }>;
  modelCatalogs?: Record<string, {
    capabilities: {
      selection: "none" | "launch" | "idle";
      discovery: "none" | "suggested" | "enumerated";
      customModelInput: boolean;
      actualModelObservation: boolean;
      thinkingSelection: boolean;
    };
    status: "ready" | "unavailable";
    models: Array<{ id: string; name: string }>;
  }>;
  claudeReadonlyOnly?: boolean;
}) {
  const name = opts?.name ?? "handoff-box";
  const { deviceId, token } = await pairDevice(name);
  const agents: Array<Record<string, unknown>> = [];
  if (opts?.includePi !== false) {
    agents.push({
      kind: "pi",
      version: "1.4.0",
      authStatus: "ready",
      capabilities: FULL_AGENT_CAPS,
      ...(opts?.modelCatalogs?.pi ? { modelCatalog: opts.modelCatalogs.pi } : {}),
    });
  }
  agents.push({
    kind: "codex",
    version: "0.180.0",
    authStatus: "ready",
    capabilities: FULL_AGENT_CAPS,
    ...(opts?.modelCatalogs?.codex ? { modelCatalog: opts.modelCatalogs.codex } : {}),
  });
  if (opts?.includeClaude !== false) {
    agents.push({
      kind: "claude-code",
      version: "1.1.0",
      authStatus: "ready",
      capabilities: opts?.claudeReadonlyOnly
        ? { ...FULL_AGENT_CAPS, write: false }
        : FULL_AGENT_CAPS,
      ...(opts?.modelCatalogs?.["claude-code"] ? { modelCatalog: opts.modelCatalogs["claude-code"] } : {}),
    });
  }
  const slots = opts?.codexSlots ?? [
    { slot: "default", enabled: true, needsSignIn: false, priority: 0 },
    { slot: "plus-a", enabled: true, needsSignIn: false, priority: 100 },
  ];
  const accounts = slots.map((s) => ({
    agent: "codex",
    slot: s.slot,
    managed: s.slot !== "default",
    enabled: s.enabled ?? true,
    needsSignIn: s.needsSignIn ?? false,
    priority: s.priority ?? 0,
    authStatus: (s.needsSignIn ?? false) ? "unauthenticated" : "ready",
  }));
  const conn = await connectAndHello(deviceId, token, 1, {
    machine: { name, memTotalMB: 65536, memFreeMB: 32768 },
    agents,
    accounts,

    ...(opts?.inPlaceHandoff !== false ? { capabilities: { inPlaceHandoff: true } } : {}),
    repos: [
      {
        repoId: "/srv/otto",
        name: "otto",
        path: "/srv/otto",
        defaultBranch: "main",
        remote: "git@example:otto.git",
      },
    ],
    limits: { maxWorkers: 8, running: 0 },
  });
  return { deviceId, token, ...conn };
}

async function dispatchAndStart(
  ws: WebSocket,
  reader: { nextWhere: (pred: (m: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>> },
  input: {
    prompt: string;
    agent?: string;
    account?: string;
    profileId?: string;
    model?: string;
    mode?: "write" | "readonly";
    recipe?: "solo-fast" | "gated-standard";
    newTitle?: string;
    branch?: string;
    threadId?: string;
    machineHint?: string;
  },
) {
  const out = await ownerStub().dispatchForTest({
    prompt: input.prompt,
    repoRef: "otto",
    ...(input.machineHint ? { machineHint: input.machineHint } : {}),
    ...(input.threadId ? { threadId: input.threadId } : { newTitle: input.newTitle ?? input.prompt }),
    ...(input.agent ? { agent: input.agent } : {}),
    ...(input.account ? { account: input.account } : {}),
    ...(input.profileId ? { profile: input.profileId } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.recipe ? { recipe: input.recipe } : {}),
  });
  expect(out.kind, JSON.stringify(out)).toBe("dispatched");
  const cmd = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker");
  const args = cmd.args as Record<string, unknown>;
  const workerId = String(args.workerId);
  const threadId = String(args.threadId);
  const branch = input.branch ?? `otto/${workerId}`;
  ws.send(JSON.stringify({ t: "cmd_ack", re: cmd.id, status: "accepted" }));
  ws.send(JSON.stringify({ t: "cmd_result", re: cmd.id, ok: true, data: { sessionId: `sess-${workerId}`, branch } }));
  sendEvents(ws, [
    { workerId, seq: 1, ts: Date.now(), type: "started", sessionId: `sess-${workerId}`, branch },
  ]);
  await waitFor(
    () =>
      runInDurableObject(ownerStub(), (raw: Steward) =>
        (raw as unknown as InternalSteward).ledger.workers.get(workerId)?.state,
      ),
    (s) => s === "running",
    `worker ${workerId} running`,
  );
  return { workerId, threadId, branch, cmdId: String(cmd.id), args };
}

describe("ADR-0016 — Cross-Engine In-Place Handoff & Guards", () => {
  it("applies migration 078 idempotently, defaults autoHandoff policy, and reads legacy NULL lineageEnginesJson as [agent]", async () => {
    const { deviceId, ws, reader } = await connectHandoffMachine();
    const { workerId } = await dispatchAndStart(ws, reader, {
      prompt: "Check migration 078",
      agent: "codex",
      account: "plus-a",
    });

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const boundSql = s.sql.bind(raw);
      const mig078 = MIGRATIONS.find((m) => m.id === "078_in_place_engine_handoff");
      expect(mig078).toBeDefined();
      expect(() => mig078!.up(boundSql)).not.toThrow();
      expect(() => mig078!.up(boundSql)).not.toThrow();

      expect(s.ledger.autoHandoffPolicy.get()).toMatchObject({
        enabled: true,
        minWaitMinutes: 20,
        maxEngineSwitchesPer24h: 2,
        agentOrder: null,
      });

      expect(s.ledger.workers.get(workerId)?.lineageEngines).toEqual(["codex"]);
      // Legacy row with NULL lineageEnginesJson falls back to [agent].
      boundSql`UPDATE sh_worker SET lineageEnginesJson = NULL WHERE workerId = ${workerId}`;
      expect(s.ledger.workers.get(workerId)?.lineageEngines).toEqual(["codex"]);

      const saved = s.ledger.autoHandoffPolicy.save({
        enabled: false,
        minWaitMinutes: 30,
        maxEngineSwitchesPer24h: 4,
        agentOrder: ["claude-code", "pi"],
      });
      expect(saved).toMatchObject({
        enabled: false,
        minWaitMinutes: 30,
        maxEngineSwitchesPer24h: 4,
        agentOrder: ["claude-code", "pi"],
      });
      expect(deviceId).toBeTruthy();
    });
  });

  it("Tier A threshold (19m stays parked vs 21m auto-hands off), target resolution order (slot -> fallbackProfiles -> agentOrder), enabled=false, and legacy connector degradation", async () => {
    const { deviceId, ws, reader } = await connectHandoffMachine({
      codexSlots: [
        { slot: "default", priority: 0 },
        { slot: "plus-a", priority: 100 },
      ],
    });

    // 1) 19 minutes left (< 20m default) -> stays parked, NO auto handoff.
    const wShort = await dispatchAndStart(ws, reader, {
      prompt: "Short cooldown stays parked",
      agent: "codex",
      account: "plus-a",
    });
    sendEvents(ws, [
      {
        workerId: wShort.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 19 * 60_000,
        errorMessage: "HTTP 429, reset in 19 minutes",
      },
    ]);
    await waitFor(
      () =>
        runInDurableObject(ownerStub(), (raw: Steward) =>
          (raw as unknown as InternalSteward).ledger.workers.get(wShort.workerId)?.lastOutcome,
        ),
      (o) => o === "error:rate_limited",
      "19m worker parked",
    );
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.workers.listByThread(wShort.threadId)).toHaveLength(1);
    });

    expect(await ownerStub().attemptAutoRateLimitHandoffForTest({
      workerId:wShort.workerId,deviceId,limitedUntil:Date.now()+5*60_000,
      scopeKey:"agent:codex:plus-a",scopeLabel:"codex",reason:"HTTP 429"
    })).toMatchObject({action:"skipped",reason:"below_threshold"});

    // 2) 21 minutes left (> 20m default) -> Tier A fires automatically to same-agent alternate slot (default),
    //    and same-agent slot switch does NOT consume 24h cross-engine budget.
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      (raw as unknown as InternalSteward).ledger.cooldowns.clear(deviceId, "agent:codex:plus-a");
    });
    const wLongSlot = await dispatchAndStart(ws, reader, {
      prompt: "Long cooldown picks alternate slot first",
      agent: "codex",
      account: "plus-a",
    });
    sendEvents(ws, [
      {
        workerId: wLongSlot.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 21 * 60_000,
        errorMessage: "21m cooldown",
      },
    ]);
    const slotHandoffCmd = await reader.nextWhere(
      (m) =>
        m.t === "cmd" &&
        m.kind === "start_worker" &&
        (m.args as Record<string, unknown>).handoffFromWorkerId === wLongSlot.workerId,
    );
    const slotArgs = slotHandoffCmd.args as Record<string, unknown>;
    expect(slotArgs.agent).toBe("codex");
    expect(slotArgs.handoffReason).toBe("account_handoff");
    expect(slotArgs.account).toBeUndefined(); // default slot
    expect(String(slotArgs.prompt)).toContain(L1_CHECKPOINT_MARKER);

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.workers.get(wLongSlot.workerId)?.lastOutcome).toBe("superseded:account_handoff");
      expect(s.ledger.workers.countAutoEngineHandoffs24h(wLongSlot.threadId)).toBe(0);
      expect(s.ledger.threads.get(wLongSlot.threadId)?.autoHops).toBe(1);
    });

    // 3) Profile fallbackProfiles: cool BOTH codex slots -> falls back to builder-claude profile!
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.profiles.upsert({
        profileId: "builder-claude",
        label: "Claude Builder",
        roleKind: "builder",
        notes: "Fallback builder",
        agent: "claude-code",
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });
      s.ledger.profiles.upsert({
        profileId: "builder-codex",
        label: "Codex Builder",
        roleKind: "builder",
        notes: "Primary builder",
        agent: "codex",
        account: "plus-a",
        defaultMode: "write",
        fallbackProfiles: ["builder-claude"],
        enabled: true,
      });
      // Clear plus-a cooldown so we can start wProf, then cool default slot ('agent:codex').
      s.ledger.cooldowns.clear(deviceId, "agent:codex:plus-a");
      s.ledger.cooldowns.record({
        deviceId,
        agent: "codex",
        scopeKey: "agent:codex",
        limitedUntil: Date.now() + 45 * 60_000,
        reason: "default cooling",
      });
    });

    const wProf = await dispatchAndStart(ws, reader, {
      prompt: "Profile fallback cross-engine",
      profileId: "builder-codex",
    });
    sendEvents(ws, [
      {
        workerId: wProf.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 30 * 60_000,
        errorMessage: "codex plus-a exhausted",
      },
    ]);
    const profHandoffCmd = await reader.nextWhere(
      (m) =>
        m.t === "cmd" &&
        m.kind === "start_worker" &&
        (m.args as Record<string, unknown>).handoffFromWorkerId === wProf.workerId,
    );
    const profArgs = profHandoffCmd.args as Record<string, unknown>;
    expect(profArgs.agent).toBe("claude-code");
    expect(profArgs.handoffReason).toBe("engine_handoff");
    expect(profArgs.base).toBe(wProf.branch);
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.workers.get(wProf.workerId)?.lastOutcome).toBe("superseded:engine_handoff");
      expect(s.ledger.workers.countAutoEngineHandoffs24h(wProf.threadId)).toBe(1);
      const succ = s.ledger.workers.get(String(profArgs.workerId));
      expect(succ?.lineageEngines).toEqual(["codex", "claude-code"]);
    });

    // 4) No Profile + no agentOrder -> slot-only (stays parked when all same-agent slots cooling);
    //    with agentOrder configured -> hands off to first uncooled engine in agentOrder.
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.cooldowns.clear(deviceId, "agent:codex:plus-a");
    });
    const wNoOrder = await dispatchAndStart(ws, reader, {
      prompt: "No profile no agentOrder",
      agent: "codex",
      account: "plus-a",
    });
    sendEvents(ws, [
      {
        workerId: wNoOrder.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 30 * 60_000,
        errorMessage: "no agentOrder",
      },
    ]);
    await waitFor(
      () =>
        runInDurableObject(ownerStub(), (raw: Steward) =>
          (raw as unknown as InternalSteward).ledger.workers.get(wNoOrder.workerId)?.lastOutcome,
        ),
      (o) => o === "error:rate_limited",
      "no agentOrder worker parked",
    );
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.workers.listByThread(wNoOrder.threadId)).toHaveLength(1);
    });

    // Configure agentOrder and verify Tier A picks claude-code for profile-less worker.
    await ownerStub().setAutoHandoffPolicyForTest({ agentOrder: ["claude-code", "pi"] });
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      (raw as unknown as InternalSteward).ledger.cooldowns.clear(deviceId, "agent:codex:plus-a");
    });
    const wWithOrder = await dispatchAndStart(ws, reader, {
      prompt: "Uses agentOrder fallback",
      agent: "codex",
      account: "plus-a",
    });
    sendEvents(ws, [
      {
        workerId: wWithOrder.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 30 * 60_000,
        errorMessage: "with agentOrder",
      },
    ]);
    const orderCmd = await reader.nextWhere(
      (m) =>
        m.t === "cmd" &&
        m.kind === "start_worker" &&
        (m.args as Record<string, unknown>).handoffFromWorkerId === wWithOrder.workerId,
    );
    expect((orderCmd.args as Record<string, unknown>).agent).toBe("claude-code");

    // 5) autoHandoff.enabled = false disables auto-handoff completely.
    await ownerStub().setAutoHandoffPolicyForTest({ enabled: false });
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.cooldowns.clear(deviceId, "agent:codex:plus-a");
      s.ledger.cooldowns.clear(deviceId, "agent:codex");
    });
    const wDisabled = await dispatchAndStart(ws, reader, {
      prompt: "Auto handoff disabled",
      agent: "codex",
      account: "plus-a",
    });
    sendEvents(ws, [
      {
        workerId: wDisabled.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 45 * 60_000,
        errorMessage: "auto disabled",
      },
    ]);
    await waitFor(
      () =>
        runInDurableObject(ownerStub(), (raw: Steward) =>
          (raw as unknown as InternalSteward).ledger.workers.get(wDisabled.workerId)?.lastOutcome,
        ),
      (o) => o === "error:rate_limited",
      "disabled autoHandoff stays parked",
    );
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.workers.listByThread(wDisabled.threadId)).toHaveLength(1);
    });
  });

  it("enforces 24h budget exhaustion (one decision card), ping-pong exclusion, autoHops circuit breaker, and legacy connector degradation", async () => {
    const { deviceId, ws, reader } = await connectHandoffMachine({
      codexSlots: [{ slot: "default", priority: 0 }],
    });
    await ownerStub().setAutoHandoffPolicyForTest({
      enabled: true,
      minWaitMinutes: 20,
      maxEngineSwitchesPer24h: 2,
      agentOrder: ["codex", "claude-code", "pi"],
    });

    // Start on codex -> rate-limited -> auto switches to claude-code (hop 1, lineage=[codex, claude-code])
    const w1 = await dispatchAndStart(ws, reader, {
      prompt: "Chain ping-pong and budget",
      agent: "codex",
    });
    sendEvents(ws, [
      {
        workerId: w1.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 40 * 60_000,
        errorMessage: "codex cooling",
      },
    ]);
    const hop1Cmd = await reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).handoffFromWorkerId === w1.workerId,
    );
    const w2Id = String((hop1Cmd.args as Record<string, unknown>).workerId);
    expect((hop1Cmd.args as Record<string, unknown>).agent).toBe("claude-code");

    // Start w2 (claude-code), then rate-limit w2 while codex is STILL cooling -> ping-pong guard MUST skip codex and pick pi!
    sendEvents(ws, [
      { workerId: w2Id, seq: 1, ts: Date.now(), type: "started", sessionId: "sess-w2", branch: w1.branch },
      {
        workerId: w2Id,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 40 * 60_000,
        errorMessage: "claude cooling",
      },
    ]);
    const hop2Cmd = await reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).handoffFromWorkerId === w2Id,
    );
    const w3Id = String((hop2Cmd.args as Record<string, unknown>).workerId);
    // Protocol omits 'agent' when it equals the default 'pi'.
    expect((hop2Cmd.args as Record<string, unknown>).agent ?? "pi").toBe("pi");

    // Start w3 (pi), clear codex cooldown ('agent:codex'), then rate-limit w3 -> 24h budget (2/2) exhausted -> NO 3rd handoff, emits ONE decision card!
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      (raw as unknown as InternalSteward).ledger.cooldowns.clear(deviceId, "agent:codex");
    });
    sendEvents(ws, [
      { workerId: w3Id, seq: 1, ts: Date.now(), type: "started", sessionId: "sess-w3", branch: w1.branch },
      {
        workerId: w3Id,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 40 * 60_000,
        errorMessage: "pi cooling",
      },
    ]);
    await waitFor(
      () =>
        runInDurableObject(ownerStub(), (raw: Steward) =>
          Boolean((raw as unknown as InternalSteward).ledger.questions.openForThread(w1.threadId)),
        ),
      (open) => open === true,
      "budget exhaustion decision card",
    );

    // Calling Tier A again for the same parked worker does NOT emit a duplicate card.
    const dupRes = await ownerStub().attemptAutoRateLimitHandoffForTest({
      workerId: w3Id,
      deviceId,
      scopeKey: "pi:default",
      scopeLabel: "pi",
      limitedUntil: Date.now() + 40 * 60_000,
      reason: "pi cooling",
    });
    expect(dupRes).toMatchObject({ action: "budget_exhausted", used24h: 2, limit24h: 2 });
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const openCount = s.sql.bind(raw)<{ n: number }>`
        SELECT COUNT(*) AS n FROM sh_question WHERE threadId = ${w1.threadId} AND status = 'open'
      `[0]!.n;
      expect(openCount).toBe(1);
      expect(s.ledger.workers.listByThread(w1.threadId)).toHaveLength(3);
      expect(s.ledger.threads.get(w1.threadId)?.autoHops).toBe(2);
    });

    // autoHops circuit breaker: when thread.autoHops >= MAX_AUTO_HOPS, Tier A refuses to switch.
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      (raw as unknown as InternalSteward).ledger.cooldowns.clear(deviceId, "agent:claude-code");
    });
    const wHop = await dispatchAndStart(ws, reader, {
      prompt: "AutoHops breaker check",
      agent: "codex",
    });
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      (raw as unknown as InternalSteward).ledger.threads.setAutoHops(wHop.threadId, MAX_AUTO_HOPS);
    });
    sendEvents(ws, [
      {
        workerId: wHop.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 40 * 60_000,
        errorMessage: "breaker hit",
      },
    ]);
    await waitFor(
      () =>
        runInDurableObject(ownerStub(), (raw: Steward) =>
          (raw as unknown as InternalSteward).ledger.workers.get(wHop.workerId)?.lastOutcome,
        ),
      (o) => o === "error:rate_limited",
      "breaker worker stays parked",
    );
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.workers.listByThread(wHop.threadId)).toHaveLength(1);
    });

    // Legacy Connector (no capabilities.inPlaceHandoff): cross-engine & warm refuse with capability_missing,
    // while Tier A degrades to same-agent slot switch only.
    const legacy = await connectHandoffMachine({
      name: "legacy-box",
      inPlaceHandoff: false,
      codexSlots: [
        { slot: "default", priority: 0 },
        { slot: "plus-a", priority: 100 },
      ],
    });
    const wLegacy = await dispatchAndStart(legacy.ws, legacy.reader, {
      prompt: "Legacy connector task",
      machineHint: "legacy-box",
      agent: "codex",
      account: "plus-a",
    });
    const legacyCross = await ownerStub().handoffWorkerForTest({
      workerId: wLegacy.workerId,
      targetAgent: "claude-code",
      warm: true,
      cmdId: "legacy:cross",
      provenance: "user:web:legacy",
    });
    expect(legacyCross).toMatchObject({ kind: "refused", code: "capability_missing" });

    // Rate-limit wLegacy (> 20m) -> Tier A degrades to ADR-0014 same-agent slot change (default).
    sendEvents(legacy.ws, [
      {
        workerId: wLegacy.workerId,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 30 * 60_000,
        errorMessage: "legacy slot hit",
      },
    ]);
    const legacySlotCmd = await legacy.reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).handoffFromWorkerId === wLegacy.workerId,
    );
    expect((legacySlotCmd.args as Record<string, unknown>).agent).toBe("codex");
    expect((legacySlotCmd.args as Record<string, unknown>).handoffReason).toBeUndefined();
  });

  it("enforces full source state matrix, concurrent CAS, model reset/validation, device pinning, readonly lock, atomic outbox settlement, and direct WS refusal", async () => {
    const m1 = await connectHandoffMachine({
      name: "box-1",
      modelCatalogs: {
        "claude-code": {
          capabilities: { selection: "launch", discovery: "enumerated", customModelInput: false, actualModelObservation: true, thinkingSelection: false },
          status: "ready",
          models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
        },
        codex: {
          capabilities: { selection: "launch", discovery: "enumerated", customModelInput: false, actualModelObservation: true, thinkingSelection: false },
          status: "ready",
          models: [{ id: "gpt-5.3", name: "GPT-5.3" }],
        },
      },
      codexSlots: [
        { slot: "default", priority: 0 },
        { slot: "plus-a", priority: 100 },
      ],
    });
    const m2 = await connectHandoffMachine({ name: "box-2" });

    // Dispatch a running write worker on m1 with requestedModel gpt-5.3.
    const wRun = await dispatchAndStart(m1.ws, m1.reader, {
      prompt: "Running write worker",
      machineHint: "box-1",
      agent: "codex",
      account: "plus-a",
      model: "gpt-5.3",
    });

    // Seed profiles for machine mismatch and readonly-locked tests.
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.profiles.upsert({
        profileId: "other-box-builder",
        label: "Other Box",
        roleKind: "builder",
        notes: "Pinned to box-2",
        deviceHint: m2.deviceId,
        agent: "claude-code",
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });
      s.ledger.profiles.upsert({
        profileId: "ro-verifier",
        label: "RO Verifier",
        roleKind: "verifier",
        notes: "Readonly locked",
        agent: "claude-code",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
    });

    // Refusals on running source:
    expect(
      await ownerStub().handoffWorkerForTest({
        workerId: "w_does_not_exist",
        targetAgent: "claude-code",
        cmdId: "ref:404",
        provenance: "user:web:1",
      }),
    ).toMatchObject({ kind: "refused", code: "worker_not_found" });

    expect(
      await ownerStub().handoffWorkerForTest({
        workerId: wRun.workerId,
        targetProfileId: "ro-verifier",
        targetAgent: "claude-code",
        warm: true,
        cmdId: "ref:both",
        provenance: "user:web:1",
      }),
    ).toMatchObject({ kind: "refused", code: "invalid_target" });

    // Running without warm: true -> worker_not_handoffable
    expect(
      await ownerStub().handoffWorkerForTest({
        workerId: wRun.workerId,
        targetAgent: "claude-code",
        cmdId: "ref:nowarm",
        provenance: "user:web:1",
      }),
    ).toMatchObject({ kind: "refused", code: "worker_not_handoffable" });

    // Profile pinned to another machine -> profile_machine_mismatch
    expect(
      await ownerStub().handoffWorkerForTest({
        workerId: wRun.workerId,
        targetProfileId: "other-box-builder",
        warm: true,
        cmdId: "ref:mismatch",
        provenance: "user:web:1",
      }),
    ).toMatchObject({ kind: "refused", code: "profile_machine_mismatch" });

    // Readonly-locked profile for write worker -> profile_readonly_locked
    expect(
      await ownerStub().handoffWorkerForTest({
        workerId: wRun.workerId,
        targetProfileId: "ro-verifier",
        warm: true,
        cmdId: "ref:readonly",
        provenance: "user:web:1",
      }),
    ).toMatchObject({ kind: "refused", code: "profile_readonly_locked" });

    // Foreign model rejected against targetAgent catalog -> model_not_accepted
    expect(
      await ownerStub().handoffWorkerForTest({
        workerId: wRun.workerId,
        targetAgent: "claude-code",
        targetModel: "gpt-5.3",
        warm: true,
        cmdId: "ref:badmodel",
        provenance: "user:web:1",
      }),
    ).toMatchObject({ kind: "refused", code: "model_not_accepted" });

    // Uninstalled agent -> agent_unavailable
    expect(
      await ownerStub().handoffWorkerForTest({
        workerId: wRun.workerId,
        targetAgent: "opencode",
        warm: true,
        cmdId: "ref:unavail",
        provenance: "user:web:1",
      }),
    ).toMatchObject({ kind: "refused", code: "agent_unavailable" });

    // State refusals: starting, queued, recovering, lost, broken(error:crash), sibling, cancelled parallel leg, gate_active
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const boundSql = s.sql.bind(raw);
      const makeW = (id: string, state: string, opts?: { sessionId?: string | null; outcome?: string | null; relation?: "relay" | "sibling" }) => {
        s.ledger.workers.register({
          workerId: id,
          threadId: wRun.threadId,
          deviceId: m1.deviceId,
          repoId: "/srv/otto",
          agent: "codex",
          mode: "write",
          workerRelation: opts?.relation ?? "relay",
        });
        boundSql`
          UPDATE sh_worker
          SET state = ${state},
              sessionId = ${opts?.sessionId === undefined ? `sess-${id}` : opts.sessionId},
              branch = ${`otto/${id}`},
              lastOutcome = ${opts?.outcome ?? null}
          WHERE workerId = ${id}
        `;
      };
      makeW("w_st_starting", "starting");
      makeW("w_st_queued", "queued");
      makeW("w_st_recovering", "recovering");
      makeW("w_st_lost", "lost");
      makeW("w_st_crash", "broken", { outcome: "error:crash" });
      makeW("w_st_nosess", "idle", { sessionId: null });
      makeW("w_st_sibling", "idle", { relation: "sibling" });
      makeW("w_st_stall", "broken", { outcome: "error:stall" });
      makeW("w_st_idle", "idle", { outcome: "reported" });

      // Cancelled parallel group leg
      makeW("w_st_par_cancelled", "idle", { outcome: "reported" });
      boundSql`UPDATE sh_worker SET groupId = 'pg_cancelled' WHERE workerId = 'w_st_par_cancelled'`;
      s.ledger.parallelGroups.create({
        groupId: "pg_cancelled",
        threadId: wRun.threadId,
        repoRef: "otto",
        topology: "split",
        status: "cancelled",
        legWorkerIds: ["w_st_par_cancelled"],
      });

      // Active gate review protecting builder (warm gateStatus) & running verifier
      makeW("w_st_gate_builder", "idle", { outcome: "reported" });
      boundSql`UPDATE sh_worker SET gateStatus = 'pending_review' WHERE workerId = 'w_st_gate_builder'`;
      makeW("w_st_gate_verifier", "running");
      s.ledger.qualityGates.createReview({
        reviewId: "gate_active_1",
        threadId: wRun.threadId,
        builderWorkerId: "w_st_gate_builder",
        builderSeq: 2,
        verifierWorkerId: "w_st_gate_verifier",
        round: 1,
      });

      for (const badId of [
        "w_st_starting",
        "w_st_queued",
        "w_st_recovering",
        "w_st_lost",
        "w_st_crash",
        "w_st_nosess",
        "w_st_sibling",
        "w_st_par_cancelled",
      ]) {
        const r = await s.dispatcher.handoffWorker({
          workerId: badId,
          targetAgent: "claude-code",
          cmdId: `ref:${badId}`,
          provenance: "user:web:1",
        });
        expect(r, badId).toMatchObject({ kind: "refused", code: "worker_not_handoffable" });
      }
      for (const gatedId of ["w_st_gate_builder", "w_st_gate_verifier"]) {
        const r = await s.dispatcher.handoffWorker({
          workerId: gatedId,
          targetAgent: "pi",
          warm: true,
          cmdId: `ref:${gatedId}`,
          provenance: "user:web:1",
        });
        expect(r, gatedId).toMatchObject({ kind: "refused", code: "gate_active" });
      }

      // Accept stall_rescue and idle_pivot!
      const stallOk = await s.dispatcher.handoffWorker({
        workerId: "w_st_stall",
        targetAgent: "claude-code",
        cmdId: "ok:stall",
        provenance: "auto:tier_b",
      });
      expect(stallOk).toMatchObject({ kind: "dispatched", handoffCase: "stall_rescue", handoffReason: "engine_handoff", agent: "claude-code" });

      const idleOk = await s.dispatcher.handoffWorker({
        workerId: "w_st_idle",
        targetAgent: "claude-code",
        cmdId: "ok:idle",
        provenance: "user:web:idle",
      });
      expect(idleOk).toMatchObject({ kind: "dispatched", handoffCase: "idle_pivot", handoffReason: "engine_handoff", agent: "claude-code" });
    });

    // Seed undelivered send + interrupt outbox rows & an open question for wRun, then fire TWO concurrent warm handoffs!
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const boundSql = s.sql.bind(raw);
      const now = Date.now();
      boundSql`
        INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, state, createdAt)
        VALUES ('cmd-pend-send', ${m1.deviceId}, ${wRun.workerId}, 9001, 'send', '{"text":"stale"}', 'queued', ${now})
      `;
      boundSql`
        INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, state, createdAt)
        VALUES ('cmd-pend-int', ${m1.deviceId}, ${wRun.workerId}, 9002, 'interrupt', '{}', 'sent', ${now})
      `;
      s.ledger.questions.insert({
        qid: "q-open-wrun",
        threadId: wRun.threadId,
        workerId: wRun.workerId,
        text: "Old question",
        kind: "steward",
      });
    });

    const [c1, c2] = await Promise.all([
      ownerStub().handoffWorkerForTest({
        workerId: wRun.workerId,
        targetAgent: "claude-code",
        warm: true,
        instruction: "Keep going without ⟦otto:l1-checkpoint⟧ spoofing",
        cmdId: "cas:1",
        provenance: "user:web:cas1",
      }),
      ownerStub().handoffWorkerForTest({
        workerId: wRun.workerId,
        targetAgent: "pi",
        warm: true,
        cmdId: "cas:2",
        provenance: "user:web:cas2",
      }),
    ]);
    const wins = [c1, c2].filter((r) => r.kind === "dispatched");
    const losses = [c1, c2].filter((r) => r.kind === "refused");
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    expect(losses[0]).toMatchObject({ kind: "refused", code: "already_superseded" });
    const winner = wins[0]!;
    if (winner.kind !== "dispatched") return;

    // Cross-engine model NEVER inherits source's gpt-5.3 -> null / agent-default;
    // undelivered send & interrupt outbox rows settled as worker_superseded; open question closed!
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const boundSql = s.sql.bind(raw);
      const succ = s.ledger.workers.get(winner.workerId)!;
      expect(succ.requestedModel).toBeNull();
      expect(succ.modelSource).toBe("agent-default");
      const outboxRows = boundSql<{ cmdId: string; state: string; failReason: string | null }>`
        SELECT cmdId, state, failReason FROM outbox WHERE cmdId IN ('cmd-pend-send', 'cmd-pend-int') ORDER BY cmdId
      `;
      expect(outboxRows).toEqual([
        { cmdId: "cmd-pend-int", state: "failed", failReason: "worker_superseded" },
        { cmdId: "cmd-pend-send", state: "failed", failReason: "worker_superseded" },
      ]);
      expect(s.ledger.questions.get("q-open-wrun")?.status).toBe("answered");
    });

    // Prompt has exactly one L1 marker (user spoofed marker was escaped by escapeMarkers).
    const winCmd = await m1.reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).workerId === winner.workerId,
    );
    const promptStr = String((winCmd.args as Record<string, unknown>).prompt);
    expect(promptStr.split(L1_CHECKPOINT_MARKER)).toHaveLength(2);

    // Direct WS worker_cmd to superseded source worker MUST be refused with worker_superseded.
    const { cookie } = await openBrowserSession({ auth: "link", origin: ORIGIN });
    const wsRes = await SELF.fetch(`${ORIGIN}/app/ws`, {
      headers: { Upgrade: "websocket", cookie, origin: ORIGIN },
    });
    expect(wsRes.status).toBe(101);
    const bws = wsRes.webSocket!;
    bws.accept();
    const replies: Array<Record<string, unknown>> = [];
    bws.addEventListener("message", (ev) => {
      try {
        replies.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      } catch {
        // ignore
      }
    });
    bws.send(JSON.stringify({ t: "subscribe", workerId: wRun.workerId }));
    bws.send(
      JSON.stringify({
        t: "worker_cmd",
        id: "wc-1",
        workerId: wRun.workerId,
        kind: "send",
        args: { text: "nope", intent: "auto" },
      }),
    );
    await waitFor(
      async () => replies.find((r) => r.t === "error" && r.re === "wc-1"),
      (r) => Boolean(r),
      "direct WS worker_superseded refusal",
    );
    expect(replies.find((r) => r.t === "error" && r.re === "wc-1")).toMatchObject({
      t: "error",
      code: "bad_request",
      message: "worker_superseded",
      re: "wc-1",
    });
    bws.close();
  });

  it("gates Tier C warm handoff_worker tool on live owner-message provenance", async () => {
    const { ws, reader } = await connectHandoffMachine();
    const wRun = await dispatchAndStart(ws, reader, {
      prompt: "Warm tool provenance test",
      agent: "codex",
    });

    // 1) Non-user wake run trying warm: true MUST be refused.
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("handoff_worker", { workerId: wRun.workerId, targetAgent: "claude-code", warm: true, basis: "user_explicit" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("不会中途擅自切换。")]),
    );
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.wakes.queue("event", "wake:test:warm-deny", "检查进展", {
        operationId: "wake:test:warm-deny",
        threadId: wRun.threadId,
        dueAt: Date.now() - 10,
      });
      await s.drainWakes();
    });
    await waitRunsSettled();
    const denyResults = (await modelRequests()).map((r) => r.lastToolResult);
    expect(denyResults.some((r) => r.includes("Tier C") || r.includes("温接力") || r.includes("用户消息"))).toBe(true);
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      expect(s.ledger.workers.get(wRun.workerId)?.state).toBe("running");
      expect(s.ledger.workers.listByThread(wRun.threadId)).toHaveLength(1);
    });

    // 2) Live owner message (user run) with explicit warm request SUCCEEDS!
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("handoff_worker", { workerId: wRun.workerId, targetAgent: "claude-code", warm: true, basis: "user_explicit" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("已按你的要求温切换到 claude-code。")]),
    );
    const dmRes = await postEvent(messageEvent({ msgId: "om_warm_ok_1", text: "中途直接换成 claude-code 继续干" }));
    expect(dmRes.status).toBe(200);
    const warmCmd = await reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).handoffFromWorkerId === wRun.workerId,
    );
    expect((warmCmd.args as Record<string, unknown>).agent).toBe("claude-code");
    expect((warmCmd.args as Record<string, unknown>).handoffReason).toBe("engine_handoff");
    await waitRunsSettled();
  });

  it("falls back automatically to decideContinuation() new session on handoff_source_missing with no owner question", async () => {
    const { ws, reader } = await connectHandoffMachine();
    const wSrc = await dispatchAndStart(ws, reader, {
      prompt: "Source worktree vanishes",
      agent: "codex",
      branch: "otto/vanished-branch",
    });

    const handoff = await ownerStub().handoffWorkerForTest({
      workerId: wSrc.workerId,
      targetAgent: "claude-code",
      warm: true,
      cmdId: "handoff:missing-1",
      provenance: "user:web:miss",
    });
    expect(handoff.kind).toBe("dispatched");
    if (handoff.kind !== "dispatched") return;

    const handoffCmd = await reader.nextWhere((m) => m.t === "cmd" && m.id === "handoff:missing-1");
    ws.send(JSON.stringify({ t: "cmd_ack", re: handoffCmd.id, status: "accepted" }));
    ws.send(
      JSON.stringify({
        t: "cmd_result",
        re: handoffCmd.id,
        ok: false,
        error: { code: "handoff_source_missing", message: "worktree and branch gone" },
      }),
    );

    // Steward automatically dispatches a fresh-session fallback without handoffFromWorkerId and without local base!
    const fallbackCmd = await reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && String(m.id).startsWith("handoff_fallback:"),
    );
    const fbArgs = fallbackCmd.args as Record<string, unknown>;
    expect(fbArgs.agent).toBe("claude-code");
    expect(fbArgs.handoffFromWorkerId).toBeUndefined();
    expect(fbArgs.base).toBeUndefined();

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      // No owner failure question raised!
      expect(s.ledger.questions.openForThread(wSrc.threadId)).toBeNull();
      // Lineage preserved on the fallback worker!
      expect(s.ledger.workers.get(String(fbArgs.workerId))?.lineageEngines).toEqual(["codex", "claude-code"]);
    });
  });

  it("unions cumulative write lineage and excludes every lineage engine from blind-gate verifier selection", async () => {
    const { ws, reader } = await connectHandoffMachine({
      includeClaude: true,
      includePi: true,
    });

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      s.ledger.profiles.upsert({
        profileId: "v-codex",
        label: "Codex Verifier",
        roleKind: "verifier",
        notes: "Codex verifier",
        agent: "codex",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
      s.ledger.profiles.upsert({
        profileId: "v-claude",
        label: "Claude Verifier",
        roleKind: "verifier",
        notes: "Claude verifier",
        agent: "claude-code",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
      s.ledger.profiles.upsert({
        profileId: "v-pi",
        label: "Pi Verifier",
        roleKind: "verifier",
        notes: "Pi verifier",
        agent: "pi",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
    });

    const w1 = await dispatchAndStart(ws, reader, {
      prompt: "Gated feature across engines",
      agent: "codex",
      recipe: "gated-standard",
      branch: "otto/lineage-feat",
    });

    // Hand off in-place from codex -> claude-code (lineage becomes [codex, claude-code]).
    const h = await ownerStub().handoffWorkerForTest({
      workerId: w1.workerId,
      targetAgent: "claude-code",
      warm: true,
      cmdId: "handoff:lineage-1",
      provenance: "user:web:lin",
    });
    expect(h.kind).toBe("dispatched");
    if (h.kind !== "dispatched") return;
    await reader.nextWhere((m) => m.t === "cmd" && m.id === "handoff:lineage-1");

    // Finish w2 (claude-code) -> blind gate MUST skip BOTH codex AND claude-code and select pi!
    sendEvents(ws, [
      { workerId: h.workerId, seq: 1, ts: Date.now(), type: "started", sessionId: "sess-lin-2", branch: w1.branch },
      {
        workerId: h.workerId,
        seq: 2,
        ts: Date.now(),
        type: "report",
        status: "done",
        summary: "Implemented across codex + claude-code",
        git: { branch: w1.branch, base: "main", ahead: 2, dirty: 0, filesChanged: 2, insertions: 10, deletions: 1, pushed: false },
      },
      { workerId: h.workerId, seq: 3, ts: Date.now(), type: "settled", outcome: "reported" },
    ]);

    const verifierCmd = await reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && String(m.id).startsWith("gate-verify:"),
    );
    // Protocol omits 'agent' when it equals default 'pi'.
    expect((verifierCmd.args as Record<string, unknown>).agent ?? "pi").toBe("pi");
  });

  it("enforces terminal superseded:* event fence for every late event type (with late-report note & rate_limited cooldown exceptions) and records adoption=recreated note", async () => {
    const { deviceId, ws, reader } = await connectHandoffMachine();
    const wSrc = await dispatchAndStart(ws, reader, {
      prompt: "Fence test worker",
      agent: "codex",
      account: "plus-a",
      branch: "otto/fence-branch",
    });

    const h = await ownerStub().handoffWorkerForTest({
      workerId: wSrc.workerId,
      targetAgent: "claude-code",
      warm: true,
      cmdId: "handoff:fence-1",
      provenance: "user:web:fence",
    });
    expect(h.kind).toBe("dispatched");
    if (h.kind !== "dispatched") return;
    await reader.nextWhere((m) => m.t === "cmd" && m.id === "handoff:fence-1");

    // Mark thread read before late events arrive so we can verify fence never marks it unread.
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      (raw as unknown as InternalSteward).ledger.threads.markRead(wSrc.threadId);
    });

    const lateCooldownUntil = Date.now() + 25 * 60_000;
    // Deliver EVERY late event type on the superseded worker!
    sendEvents(ws, [
      { workerId: wSrc.workerId, seq: 2, ts: Date.now(), type: "started", sessionId: "sess-late", branch: wSrc.branch },
      { workerId: wSrc.workerId, seq: 3, ts: Date.now(), type: "progress", phase: "tool", tool: "Bash" },
      { workerId: wSrc.workerId, seq: 4, ts: Date.now(), type: "report", status: "done", summary: "Late summary after supersede" },
      { workerId: wSrc.workerId, seq: 5, ts: Date.now(), type: "settled", outcome: "reported" },
      { workerId: wSrc.workerId, seq: 6, ts: Date.now(), type: "settled", outcome: "error", errorClass: "rate_limited", limitedUntil: lateCooldownUntil, errorMessage: "late 429 on plus-a" },
      { workerId: wSrc.workerId, seq: 7, ts: Date.now(), type: "broken", errorClass: "crash", errorMessage: "late crash" },
      { workerId: wSrc.workerId, seq: 8, ts: Date.now(), type: "lost", reason: "late lost" },
      { workerId: wSrc.workerId, seq: 9, ts: Date.now(), type: "resumed", sessionId: "sess-late", reason: "late resume" },
      { workerId: wSrc.workerId, seq: 10, ts: Date.now(), type: "process_exit", exitCode: 1, signal: "SIGTERM" },
      { workerId: wSrc.workerId, seq: 11, ts: Date.now(), type: "proposal", proposalId: "p_late", title: "Late prop", kind: "follow_up", prompt: "do x" },
    ]);

    await waitFor(
      () =>
        runInDurableObject(ownerStub(), (raw: Steward) => {
          const boundSql = (raw as unknown as InternalSteward).sql.bind(raw);
          return boundSql<{ processedUpTo: number }>`SELECT processedUpTo FROM worker_ack WHERE workerId = ${wSrc.workerId}`[0]?.processedUpTo ?? 0;
        }),
      (n) => n >= 11,
      "superseded worker processedUpTo reaches 11",
    );

    // Also emit successor started with adoption="recreated" and verify timeline note.
    sendEvents(ws, [
      { workerId: h.workerId, seq: 1, ts: Date.now(), type: "started", sessionId: "sess-succ", branch: wSrc.branch, adoption: "recreated" },
    ]);
    await waitFor(
      () =>
        runInDurableObject(ownerStub(), (raw: Steward) =>
          (raw as unknown as InternalSteward).ledger.workers.get(h.workerId)?.state,
        ),
      (s) => s === "running",
      "successor started with recreated adoption",
    );

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as InternalSteward;
      const srcRow = s.ledger.workers.get(wSrc.workerId)!;
      expect(srcRow.state).toBe("idle");
      expect(srcRow.lastOutcome).toBe("superseded:engine_handoff");
      expect(s.ledger.threads.get(wSrc.threadId)?.unread).toBe(false);
      expect(s.ledger.questions.openForThread(wSrc.threadId)).toBeNull();
      expect(s.ledger.proposals.listByThread(wSrc.threadId)).toHaveLength(0);

      // Exception 1: late report recorded as non-authoritative timeline note.
      const timeline = s.ledger.timeline.list(wSrc.threadId);
      expect(timeline.some((e) => e.kind === "note" && e.text.includes("Late summary after supersede"))).toBe(true);
      // adoption="recreated" recorded as timeline note.
      expect(timeline.some((e) => e.kind === "note" && e.text.includes("重建"))).toBe(true);

      // Exception 2: late settled(rate_limited) still recorded cooldown for source slot without parking superseded worker.
      const cd = s.ledger.cooldowns.activeFor(deviceId, "agent:codex:plus-a");
      expect(cd).not.toBeNull();
      expect(cd!.limitedUntil).toBeGreaterThanOrEqual(lateCooldownUntil - 1000);
      expect(cd!.parkedWorkerIds).not.toContain(wSrc.workerId);
    });
  });

  it("serves POST /app/api/workers/:id/handoff, GET/PUT /app/api/settings/auto-handoff, and snapshot handoff metadata", async () => {
    const { deviceId, ws, reader } = await connectHandoffMachine();
    const { cookie, csrf, getJson, postJson } = await openBrowserSession({ auth: "link", origin: ORIGIN });

    // GET & PUT /app/api/settings/auto-handoff
    const g0 = await getJson<{ ok: boolean; policy: { enabled: boolean; minWaitMinutes: number; maxEngineSwitchesPer24h: number; agentOrder: string[] | null } }>(
      "/app/api/settings/auto-handoff",
    );
    expect(g0.status).toBe(200);
    expect(g0.data.policy).toMatchObject({ enabled: true, minWaitMinutes: 20, maxEngineSwitchesPer24h: 2, agentOrder: null });

    // Missing Origin on PUT -> 403
    const badPut = await SELF.fetch(`${ORIGIN}/app/api/settings/auto-handoff`, {
      method: "PUT",
      headers: { cookie, "x-csrf-token": csrf, "content-type": "application/json" },
      body: JSON.stringify({ minWaitMinutes: 25 }),
    });
    expect(badPut.status).toBe(403);

    // Valid PUT
    const okPut = await SELF.fetch(`${ORIGIN}/app/api/settings/auto-handoff`, {
      method: "PUT",
      headers: { cookie, origin: ORIGIN, "x-csrf-token": csrf, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, minWaitMinutes: 25, maxEngineSwitchesPer24h: 3, agentOrder: ["claude-code", "pi"] }),
    });
    expect(okPut.status).toBe(200);
    expect(await okPut.json()).toMatchObject({
      ok: true,
      policy: { enabled: true, minWaitMinutes: 25, maxEngineSwitchesPer24h: 3, agentOrder: ["claude-code", "pi"] },
    });

    // Dispatch running worker and verify workspace snapshot exposes handoff metadata & capability
    const wRun = await dispatchAndStart(ws, reader, {
      prompt: "Web API handoff task",
      agent: "codex",
      account: "plus-a",
    });

    const snap = await getJson<{
      machines: Array<{ id: string; inPlaceHandoff: boolean }>;
      autoHandoffPolicy: { minWaitMinutes: number };
      threads: Array<{
        id: string;
        autoHandoffBudget: { used24h: number; limit24h: number; remaining24h: number };
        workers: Array<{
          id: string;
          lineageEngines: string[];
          handoff: { eligible: boolean; case: string; warmRequired: boolean; canCrossEngine: boolean; agentSlots: Array<{ agent: string; slot: string }> } | null;
        }>;
      }>;
    }>("/app/api/workspace");
    expect(snap.status).toBe(200);
    expect(snap.data.autoHandoffPolicy.minWaitMinutes).toBe(25);
    expect(snap.data.machines.find((m) => m.id === deviceId)?.inPlaceHandoff).toBe(true);
    const tView = snap.data.threads.find((t) => t.id === wRun.threadId)!;
    expect(tView.autoHandoffBudget).toEqual({ used24h: 0, limit24h: 3, remaining24h: 3 });
    const wView = tView.workers.find((w) => w.id === wRun.workerId)!;
    expect(wView.lineageEngines).toEqual(["codex"]);
    expect(wView.handoff).toMatchObject({
      eligible: true,
      case: "warm",
      warmRequired: true,
      canCrossEngine: true,
    });
    expect(wView.handoff?.agentSlots.some((s) => s.agent === "claude-code")).toBe(true);

    // Validation errors: mutually exclusive targets (400), > 500 chars instruction (400), missing warm (409)
    const mutEx = await postJson(`/app/api/workers/${wRun.workerId}/handoff`, {
      id: "web-ho-mutex-1",
      targetProfileId: "p1",
      targetAgent: "claude-code",
      warm: true,
    });
    expect(mutEx.status).toBe(400);
    expect(mutEx.data.error).toBe("invalid_target");

    const tooLong = await postJson(`/app/api/workers/${wRun.workerId}/handoff`, {
      id: "web-ho-long-1",
      targetAgent: "claude-code",
      warm: true,
      instruction: "x".repeat(501),
    });
    expect(tooLong.status).toBe(400);
    expect(tooLong.data.error).toBe("invalid_instruction");

    const noWarm = await postJson(`/app/api/workers/${wRun.workerId}/handoff`, {
      id: "web-ho-nowarm-1",
      targetAgent: "claude-code",
    });
    expect(noWarm.status).toBe(409);
    expect(noWarm.data.error).toBe("worker_not_handoffable");

    // Successful warm handoff + idempotent replay on same request id
    const h1 = await postJson<{ ok: boolean; workerId: string; agent: string; handoffReason: string }>(
      `/app/api/workers/${wRun.workerId}/handoff`,
      {
        id: "web-ho-ok-1",
        targetAgent: "claude-code",
        instruction: "Finish tests",
        warm: true,
      },
    );
    expect(h1.status).toBe(200);
    expect(h1.data).toMatchObject({ ok: true, agent: "claude-code", handoffReason: "engine_handoff" });

    const replay = await postJson<{ ok: boolean; workerId: string }>(
      `/app/api/workers/${wRun.workerId}/handoff`,
      {
        id: "web-ho-ok-1",
        targetAgent: "claude-code",
        instruction: "Finish tests",
        warm: true,
      },
    );
    expect(replay.status).toBe(200);
    expect(replay.data.workerId).toBe(h1.data.workerId);
  });
});

it.each(quotaSettlements)("preserves the Connector reset classification through handoff: $errorMessage", async input => {
  const {deviceId,ws,reader}=await connectHandoffMachine();
  const {workerId}=await dispatchAndStart(ws,reader,{prompt:"quota",agent:"codex",account:"plus-a"});
  const ts=Date.now();
  const settlement=quotaSettlement(input,ts);
  const observed: {bare429?:boolean; limitedUntil:number; reason?:string}[]=[];
  await runInDurableObject(ownerStub(), raw=>{
    const {dispatcher}=raw as unknown as InternalSteward;
    const attempt=dispatcher.attemptAutoRateLimitHandoff;
    dispatcher.attemptAutoRateLimitHandoff=async info=>{
      dispatcher.attemptAutoRateLimitHandoff=attempt;
      const outcome=await attempt.call(dispatcher,info);
      observed.push({bare429:info.bare429,limitedUntil:info.limitedUntil,
        reason:outcome.action==="skipped"?outcome.reason:outcome.action});
      return outcome;
    };
  });
  sendEvents(ws,[{workerId,seq:2,ts,type:"settled",...settlement}]);
  await waitFor(()=>Promise.resolve(observed.length), n=>n===1, "Steward quota decision");
  const decision=observed[0]!;
  if(input.waitMs !== null) {
    expect(decision).toEqual({bare429:false,limitedUntil:ts+60_000,reason:"below_threshold"});
  } else {
    expect(decision.bare429).toBe(true);
    expect(decision.limitedUntil).toBeGreaterThanOrEqual(ts+180_000);
  }
  await runInDurableObject(ownerStub(),raw=>{
    const {ledger}=raw as unknown as InternalSteward;
    expect(ledger.cooldowns.activeFor(deviceId,"agent:codex:plus-a")?.limitedUntil).toBe(decision.limitedUntil);
  });
  ws.close();
});

it("keeps the current slot even with another free and selects the first accepted explicit model after a bare 429",async()=>{
  const {ws,reader}=await connectHandoffMachine({codexSlots:[{slot:"default"},{slot:"other"}],modelCatalogs:{codex:{
    capabilities:{selection:"launch",discovery:"enumerated",customModelInput:false,actualModelObservation:true,thinkingSelection:false},
    status:"ready",models:[{id:"large",name:"Large"},{id:"small",name:"Small"}]}}});
  await runInDurableObject(ownerStub(),raw=>{
    (raw as unknown as InternalSteward).ledger.profiles.upsert({profileId:"fast",label:"Fast",roleKind:"builder",
      notes:"alternate",agent:"codex",model:"large",fallbackModels:["missing","small"],fallbackProfiles:[],defaultMode:"write",enabled:true});
  });
  const source=await dispatchAndStart(ws,reader,{prompt:"model recovery",profileId:"fast"});
  sendEvents(ws,[{workerId:source.workerId,seq:2,ts:Date.now(),type:"settled",outcome:"error",
    errorClass:"rate_limited",errorMessage:"429 too many requests"}]);
  const cmd=await reader.nextWhere(m=>m.t==="cmd" && m.kind==="start_worker");
  expect(cmd.args).toMatchObject({model:"small",agent:"codex",handoffFromWorkerId:source.workerId});
  expect((cmd.args as Record<string,unknown>).account).toBe(source.args.account);
  ws.close();
});
