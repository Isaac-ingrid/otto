// ADR-0016 Decisions 2, 3, 4:
// Extracted deterministic automatic in-place handoff orchestration (Tier A rate-limit auto-handoff
// and Decision 4 step 4 `handoff_source_missing` silent new-session fallback).
import { normalizeSlotName } from "./account-slots.ts";
import { askUserCard } from "./report-template.ts";
import {
  classifyHandoffSource,
  type InPlaceHandoffInput,
  type InPlaceHandoffOutcome,
} from "./cold-handoff.ts";
import { checkThreadWriteBlocked } from "./dispatch-dep-gate.ts";
import { resolveDispatchSkills, resolveEffectiveSkillRoleId, type RepoContextPurpose } from "./dispatch-skills.ts";
import { decideContinuation, type NewSessionReason } from "./handoff.ts";
import { computeCoolingLineageAgents, isAgentAuthenticatedOnMachine } from "./in-place-handoff-targets.ts";
import { MAX_AUTO_HOPS, type Ledger, type ThreadRow, type WorkerRow } from "./ledger.ts";
import type { ResolvedDispatchSkills } from "./dispatch-skills.ts";
import type { StoredArtifact } from "./profiles-artifacts.ts";
import type { SquadRecipe, WorkerContract } from "@isaac2ingrid/protocol";

const DEFAULT_AGENT = "pi";

const NON_CANDIDATE_REFUSAL_CODES = new Set([
  "worker_not_found",
  "already_superseded",
  "worker_not_handoffable",
  "gate_active",
  "machine_offline",
  "capability_missing",
  "thread_unavailable",
  "auto_hops_tripped",
]);

export interface AutoHandoffOrchestratorDeps {
  ledger: Ledger;
  agentModelDefault?: (deviceId: string, agent: string) => string | null;
  isDeviceOnline?: (deviceId: string) => boolean;
  isDeviceDraining?: (deviceId: string) => boolean;
  hasInPlaceHandoffCapability?: (deviceId: string) => boolean;
  handoffWorker: (input: InPlaceHandoffInput) => Promise<InPlaceHandoffOutcome>;
  sendCard: (card: unknown, threadId: string, id?: string, opts?: { questionId?: string }) => Promise<void>;
  sendQuietNotice?: (args: { id: string; threadId: string; text: string }) => Promise<void>;
  drainWakesAndNotices?: () => void;
  onParallelGroupWorkerSettled?: (workerId: string) => Promise<void>;
  startFallbackNewSession: (args: {
    thread: ThreadRow;
    deviceId: string;
    repoId: string;
    prompt: string;
    provenance: string;
    cmdId: string;
    mode: "write" | "readonly";
    decision: { from: WorkerRow | null; reason?: NewSessionReason };
    agent: string;
    selection: { model?: string; modelSource: "agent-default" | "task-default" | "override" };
    orchestration: {
      profileId?: string;
      requestedAccount?: string;
      explicitBlueprint?: StoredArtifact | null;
      recipe?: SquadRecipe;
      contract?: WorkerContract;
      resolvedSkills?: ResolvedDispatchSkills;
      skipLocalBase: true;
      inheritLineage?: readonly string[];
      groupId?: string | null;
      legRole?: string | null;
      workerRelation?: WorkerRow["workerRelation"];
      proposalDepth?: number | null;
      replaceParallelGroupWorkerId?: string | null;
    };
  }) => Promise<{ action: "new_session"; workerId?: string } | { refusedReason: string }>;
}

export async function runAutoRateLimitHandoff(
  deps: AutoHandoffOrchestratorDeps,
  info: {
    workerId: string;
    deviceId: string;
    limitedUntil: number;
    scopeKey: string;
    scopeLabel: string;
    bare429?: boolean;
    reason: string | null;
  },
): Promise<
  | { action: "dispatched"; outcome: Extract<InPlaceHandoffOutcome, { kind: "dispatched" }> }
  | { action: "budget_exhausted"; used24h: number; limit24h: number }
  | { action: "skipped"; reason: string }
> {
  const { ledger } = deps;
  const policy = ledger.autoHandoffPolicy.get();
  if (!policy.enabled) {
    return { action: "skipped", reason: "disabled" };
  }
  if (deps.isDeviceDraining?.(info.deviceId)) {
    // ADR-0021 Decision 3: rate-limit-parked workers on a draining machine stay untouched;
    // their cooldown state lives in Steward and resumes cleanly after reconnect.
    return { action: "skipped", reason: "machine_draining" };
  }
  const nowMs = Date.now();
  const waitMs = info.limitedUntil - nowMs;
  const shortWait = waitMs <= policy.minWaitMinutes * 60_000;
  if (shortWait && !info.bare429) {
    return { action: "skipped", reason: "below_threshold" };
  }
  const source = ledger.workers.get(info.workerId);
  if (source && ledger.isThreadTakenOver(source.threadId)) return { action:"skipped",reason:"owner_takeover" };
  if (!source || source.state !== "idle" || source.lastOutcome !== "error:rate_limited") {
    return { action: "skipped", reason: "source_not_parked" };
  }
  if (!source.repoId) {
    return { action: "skipped", reason: "missing_repo" };
  }
  const classified = classifyHandoffSource(ledger, source);
  if (!classified.ok) {
    return { action: "skipped", reason: classified.code };
  }
  const thread = ledger.threads.get(source.threadId);
  if (!thread || thread.archived || thread.archiving) {
    return { action: "skipped", reason: "thread_unavailable" };
  }
  const mode: "write" | "readonly" = source.mode === "readonly" ? "readonly" : "write";
  if (mode === "write") {
    const depGate = checkThreadWriteBlocked(ledger, thread.threadId);
    if (depGate.blocked) {
      return { action: "skipped", reason: "thread_unavailable" };
    }
  }
  if ((thread.autoHops ?? 0) >= MAX_AUTO_HOPS) {
    ledger.timeline.add(
      thread.threadId,
      "note",
      `自动接力已触发循环熔断（autoHops=${thread.autoHops}/${MAX_AUTO_HOPS}），保留挂起会话 ${source.workerId} 等待手动干预`,
      { workerId: source.workerId, autoHopsTripped: true },
    );
    return { action: "skipped", reason: "auto_hops_tripped" };
  }
  const machine = ledger.machines.get(source.deviceId);
  const online = Boolean(machine?.online) && (deps.isDeviceOnline ? deps.isDeviceOnline(source.deviceId) : true);
  if (!machine || !online) {
    return { action: "skipped", reason: "machine_offline" };
  }

  const waitMinutes = Math.max(1, Math.ceil(waitMs / 60_000));

  // Priority 1: Same-agent uncooled alternate slot (never counts against 24h engine-switch budget).
  // Pre-check synchronously so a cross-engine handoff executes its `ledger.tx()` on tick 0 without
  // yielding a microtask to a doomed same-agent attempt.
  const fromSlot = normalizeSlotName(source.account);
  const observedModelId = source.lastObservedModel?.id ?? source.launchObservedModel?.id ?? null;
  const sameAgentPrecheck = ledger.cooldowns.hasAvailableSlotOnMachine(machine, source.agent, {
    model: source.requestedModel,
    observedModelId,
    excludeSlots: new Set([fromSlot]),
    requestedAccount: "auto",
    nowMs,
  });
  if (!shortWait && sameAgentPrecheck.ok) {
    const slotAttempt = await deps.handoffWorker({
      workerId: source.workerId,
      cmdId: `autohandoff:${source.workerId}:${info.limitedUntil}:slot`,
      provenance: "auto:tier_a",
      tier: "A",
      auto: true,
      reasonText: `${info.scopeLabel} 限流预计等待约 ${waitMinutes} 分钟，同引擎自动换槽`,
    });
    if (slotAttempt.kind === "dispatched") {
      await deps.sendQuietNotice?.({
        id: `handoff:auto:${slotAttempt.workerId}`,
        threadId: thread.threadId,
        text: `Thread「${thread.title}」已自动换槽原地接力：${slotAttempt.fromAgent}@${slotAttempt.fromAccount} → ${slotAttempt.agent}@${slotAttempt.toAccount}（原槽限流约 ${waitMinutes} 分钟）。`,
      });
      return { action: "dispatched", outcome: slotAttempt };
    }
    if (NON_CANDIDATE_REFUSAL_CODES.has(slotAttempt.code)) {
      return { action: "skipped", reason: slotAttempt.code };
    }
  }

  // Legacy connectors without `inPlaceHandoff` degrade Tier A to same-agent slot switch only.
  const hasInPlaceCap = deps.hasInPlaceHandoffCapability
    ? deps.hasInPlaceHandoffCapability(source.deviceId)
    : false;
  if (!hasInPlaceCap) {
    return { action: "skipped", reason: "legacy_connector_no_alt_slot" };
  }

  const profile = source.profileId ? ledger.profiles.get(source.profileId) : null;
  if (profile?.enabled && profile.agent===source.agent) {
    const chain = [...new Set(profile.fallbackModels ?? [])];
    const current = observedModelId ?? source.requestedModel;
    for (const model of chain.slice(chain.indexOf(current ?? "")+1)) {
      if (model===current || model===source.requestedModel) continue;
      const attempt = await deps.handoffWorker({
        workerId:source.workerId,cmdId:`autohandoff:${source.workerId}:${info.limitedUntil}:model:${chain.indexOf(model)}`,
        provenance:"auto:tier_a",tier:"A",auto:true,targetAgent:source.agent,targetModel:model,
        ...(shortWait ? {targetAccount:fromSlot} : {}),
        reasonText:`同引擎限流，使用已配置备用模型 ${model}`,
      });
      if (attempt.kind==="dispatched") return {action:"dispatched",outcome:attempt};
      if (NON_CANDIDATE_REFUSAL_CODES.has(attempt.code)) return {action:"skipped",reason:attempt.code};
    }
  }

  if (shortWait) return { action: "skipped", reason: "below_threshold" };

  // Ping-pong exclusion: exclude source.agent AND any engine already in write lineage still cooling.
  const pingPongExcluded = computeCoolingLineageAgents(ledger, machine, source, {
    includeSourceAgent: true,
    agentModelDefault: deps.agentModelDefault,
    nowMs,
  });

  // Build cross-engine candidate queue per Decision 3:
  // Priority 2: Profile's `fallbackProfiles` (same machine);
  // Priority 3: Global `autoHandoff.agentOrder` (unset => slot change only).
  type CrossCandidate = { targetProfileId?: string; targetAgent?: string };
  const candidates: CrossCandidate[] = [];
  if (source.profileId) {
    const srcProfile = ledger.profiles.get(source.profileId);
    for (const fbId of srcProfile?.fallbackProfiles ?? []) {
      const res = ledger.profiles.resolveForDispatch({
        profileId: fbId,
        repoRef: source.repoId,
        exactRepoId: true,
        requestedMode: mode,
        pinDeviceId: source.deviceId,
        strictWriteMode: mode === "write",
        excludeAgents: pingPongExcluded,
        walkFallbacks: false,
      });
      if (
        res.ok &&
        res.online &&
        res.deviceId === source.deviceId &&
        !pingPongExcluded.has(res.agent) &&
        isAgentAuthenticatedOnMachine(machine, res.agent)
      ) {
        candidates.push({ targetProfileId: res.profile.profileId });
      }
    }
  }
  if (policy.agentOrder && policy.agentOrder.length > 0) {
    const installed = machine.agents.length > 0 ? machine.agents : [DEFAULT_AGENT];
    for (const ag of policy.agentOrder) {
      if (pingPongExcluded.has(ag)) continue;
      if (!installed.includes(ag)) continue;
      const caps = machine.agentCapabilities?.[ag];
      if (caps) {
        if (mode === "write" && caps.write === false) continue;
        if (mode === "readonly" && caps.readonly === false) continue;
      }
      if (!isAgentAuthenticatedOnMachine(machine, ag)) continue;
      const defaultModel = deps.agentModelDefault?.(machine.deviceId, ag) ?? null;
      if (ledger.cooldowns.hasAvailableSlotOnMachine(machine, ag, { model: defaultModel, nowMs }).ok) {
        candidates.push({ targetAgent: ag });
      }
    }
  }

  if (candidates.length === 0) {
    return { action: "skipped", reason: "no_cross_engine_candidate" };
  }

  const emitBudgetExhaustedCard = async (used24h: number): Promise<void> => {
    // Colon-free qid so `ask:${qid}:0` parses cleanly in `handleAskCardAction` & `isOpenDecisionCard`.
    const qid = `q_handoff_budget_${thread.threadId}_${source.workerId}`;
    if (!ledger.questions.get(qid)) {
      const qText = `自动跨引擎接力已达 24 小时上限（${used24h}/${policy.maxEngineSwitchesPer24h} 次），原会话 ${source.workerId}（${source.agent}）现因限流挂起（预计等待约 ${waitMinutes} 分钟）。请决定继续等待额度恢复，或在工作台手动切换引擎。`;
      ledger.questions.insert({
        qid,
        threadId: thread.threadId,
        workerId: source.workerId,
        text: qText,
        options: ["等待额度恢复", "去工作台手动切换"],
        kind: "steward",
      });
      ledger.threads.markUnread(thread.threadId);
      ledger.timeline.add(thread.threadId, "question", qText, {
        qid,
        workerId: source.workerId,
        handoffBudgetExhausted: true,
        used24h,
        limit24h: policy.maxEngineSwitchesPer24h,
      });
      await deps.sendCard(
        askUserCard({
          question: qText,
          buttons: [
            { label: "等待额度恢复", action: `ask:${qid}:0`, primary: true },
            { label: "去工作台手动切换", action: `ask:${qid}:1` },
          ],
          threadTitle: thread.title,
        }),
        thread.threadId,
        qid,
        { questionId: qid },
      );
    }
  };

  // Check rolling 24h automatic cross-engine switch budget per Thread.
  const used24h = ledger.workers.countAutoEngineHandoffs24h(thread.threadId, nowMs);
  if (used24h >= policy.maxEngineSwitchesPer24h) {
    await emitBudgetExhaustedCard(used24h);
    return { action: "budget_exhausted", used24h, limit24h: policy.maxEngineSwitchesPer24h };
  }

  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i]!;
    const attempt = await deps.handoffWorker({
      workerId: source.workerId,
      ...(cand.targetProfileId ? { targetProfileId: cand.targetProfileId } : {}),
      ...(cand.targetAgent ? { targetAgent: cand.targetAgent } : {}),
      excludeAgents: pingPongExcluded,
      cmdId: `autohandoff:${source.workerId}:${info.limitedUntil}:engine:${i}`,
      provenance: "auto:tier_a",
      tier: "A",
      auto: true,
      reasonText: `${info.scopeLabel} 限流预计等待约 ${waitMinutes} 分钟，自动跨引擎接力`,
    });
    if (attempt.kind === "dispatched") {
      await deps.sendQuietNotice?.({
        id: `handoff:auto:${attempt.workerId}`,
        threadId: thread.threadId,
        text: `Thread「${thread.title}」已自动跨引擎原地接力：${attempt.fromAgent}@${attempt.fromAccount} → ${attempt.agent}@${attempt.toAccount}${attempt.targetProfileId ? ` (${attempt.targetProfileId})` : ""}（原引擎限流约 ${waitMinutes} 分钟）。`,
      });
      return { action: "dispatched", outcome: attempt };
    }
    if (attempt.code === "auto_budget_exhausted") {
      const latestUsed = ledger.workers.countAutoEngineHandoffs24h(thread.threadId);
      await emitBudgetExhaustedCard(latestUsed);
      return { action: "budget_exhausted", used24h: latestUsed, limit24h: policy.maxEngineSwitchesPer24h };
    }
    if (NON_CANDIDATE_REFUSAL_CODES.has(attempt.code)) {
      return { action: "skipped", reason: attempt.code };
    }
  }

  return { action: "skipped", reason: "all_cross_engine_attempts_refused" };
}

/**
 * ADR-0016 Decision 4 step 4: when the connector rejects/fails a handoff `start_worker` with
 * `handoff_source_missing` (neither local worktree nor branch exists), settle the failed start
 * quietly and fall back automatically to an ordinary new-session continuation via
 * `decideContinuation()` with a `quiet`-tier notice — preserving blueprint, skills, write dep-gate,
 * and parallel-group membership.
 */
export async function runHandoffSourceMissingFallback(
  deps: AutoHandoffOrchestratorDeps,
  failedWorkerId: string,
): Promise<{ ok: boolean; fallbackWorkerId?: string }> {
  const { ledger } = deps;
  const failedWorker = ledger.workers.get(failedWorkerId);
  if (!failedWorker || !failedWorker.repoId) return { ok: false };
  if (ledger.isThreadTakenOver(failedWorker.threadId)) return {ok:false};
  if (!ledger.workers.markHandoffSourceMissing(failedWorkerId)) {
    return { ok: false };
  }
  const thread = ledger.threads.get(failedWorker.threadId);
  if (!thread || thread.archived || thread.archiving) {
    return { ok: false };
  }
  const notifyFallbackUnavailable = async (reason: string): Promise<void> => {
    ledger.timeline.add(
      thread.threadId,
      "note",
      `原地接力源工作区缺失后自动降级新会话未启动：${reason}`,
      { workerId: failedWorkerId, handoffFallbackRefused: true },
    );
    await deps.sendQuietNotice?.({
      id: `handoff:fallback_refused:${failedWorkerId}`,
      threadId: thread.threadId,
      text: `Thread「${thread.title}」的原地接力源工作区/分支已缺失，且自动降级新会话未能启动（${reason}），请稍后重试。`,
    });
    if (failedWorker.groupId) {
      await deps.onParallelGroupWorkerSettled?.(failedWorkerId);
    }
    deps.drainWakesAndNotices?.();
  };

  const machine = ledger.machines.get(failedWorker.deviceId);
  const online = Boolean(machine?.online) && (deps.isDeviceOnline ? deps.isDeviceOnline(failedWorker.deviceId) : true);
  if (!machine || !online) {
    await notifyFallbackUnavailable(`机器「${machine?.name ?? failedWorker.deviceId}」当前离线`);
    return { ok: false };
  }
  const draining = Boolean(deps.isDeviceDraining?.(failedWorker.deviceId));
  const mode: "write" | "readonly" = failedWorker.mode === "readonly" ? "readonly" : "write";
  if (mode === "write") {
    const depGate = checkThreadWriteBlocked(ledger, thread.threadId);
    if (depGate.blocked) {
      await notifyFallbackUnavailable(depGate.reason);
      return { ok: false };
    }
  }

  ledger.timeline.add(
    thread.threadId,
    "note",
    `原地接力源工作区与分支在机器「${machine.name}」上均已缺失（handoff_source_missing），自动降级为普通新会话续接`,
    { workerId: failedWorkerId, parentWorker: failedWorker.parentWorker, handoffSourceMissing: true },
  );

  // Preserve blueprint artifact and applied managed skills from the failed handoff worker (or its parent).
  const appliedSkills = ledger.workers.appliedSkillRefs(
    thread.threadId,
    failedWorker.parentWorker ?? failedWorker.workerId,
  );
  const skillPurpose: RepoContextPurpose = failedWorker.groupId ? "leg" : "worker";
  const skillRes = resolveDispatchSkills(ledger, {
    purpose: skillPurpose,
    roleId: resolveEffectiveSkillRoleId(ledger, { threadOwnerRoleId: thread.ownerRoleId }),
    ...(appliedSkills.length > 0 ? { explicitSlugs: appliedSkills.map((s) => s.slug) } : {}),
  });
  const explicitBlueprint = failedWorker.blueprintArtifactId
    ? ledger.artifacts.get(failedWorker.blueprintArtifactId)
    : null;

  const decision = decideContinuation({
    previous: ledger.workers.get(failedWorkerId),
    next: {
      agent: failedWorker.agent,
      deviceId: failedWorker.deviceId,
      repoId: failedWorker.repoId,
      mode,
      ...(failedWorker.account ? { account: failedWorker.account } : {}),
    },
    freshReview: false,
  });
  const fallbackPrompt =
    "原会话的本地工作区目录与分支均已不存在，现已自动开启干净新会话承接该 Thread 的未完成工作。请先阅读交接简报与仓库当前状态，继续完成原定任务并在结束时调用 report 汇报。";
  if (ledger.isThreadTakenOver(thread.threadId)) return {ok:false};
  const res = await deps.startFallbackNewSession({
    thread,
    deviceId: failedWorker.deviceId,
    repoId: failedWorker.repoId,
    prompt: fallbackPrompt,
    provenance: `auto:handoff_fallback:${failedWorkerId}`,
    cmdId: `handoff_fallback:${failedWorkerId}`,
    mode,
    decision:
      decision.action === "new_session"
        ? decision
        : { from: failedWorker, reason: "session_unusable" },
    agent: failedWorker.agent,
    selection: {
      ...(failedWorker.requestedModel ? { model: failedWorker.requestedModel } : {}),
      modelSource: failedWorker.modelSource ?? "agent-default",
    },
    orchestration: {
      ...(failedWorker.profileId ? { profileId: failedWorker.profileId } : {}),
      ...(failedWorker.account ? { requestedAccount: failedWorker.account } : {}),
      ...(explicitBlueprint ? { explicitBlueprint } : {}),
      ...(failedWorker.recipe ? { recipe: failedWorker.recipe } : {}),
      ...(failedWorker.contract ? { contract: failedWorker.contract } : {}),
      ...(skillRes.ok ? { resolvedSkills: skillRes.resolved } : {}),
      skipLocalBase: true,
      inheritLineage: failedWorker.lineageEngines,
      ...(failedWorker.groupId ? { groupId: failedWorker.groupId, replaceParallelGroupWorkerId: failedWorkerId } : {}),
      ...(failedWorker.legRole ? { legRole: failedWorker.legRole } : {}),
      ...(failedWorker.workerRelation ? { workerRelation: failedWorker.workerRelation } : {}),
      ...(typeof failedWorker.proposalDepth === "number" ? { proposalDepth: failedWorker.proposalDepth } : {}),
      ...(draining ? { drainingHold: true } : {}),
    },
  });
  if ("refusedReason" in res) {
    await notifyFallbackUnavailable(res.refusedReason);
    return { ok: false };
  }
  const fallbackWorkerId = res.workerId ?? ledger.workers.latestOnThread(thread.threadId)?.workerId;
  await deps.sendQuietNotice?.({
    id: `handoff:fallback:${failedWorkerId}`,
    threadId: thread.threadId,
    text: `Thread「${thread.title}」的原地接力源工作区/分支已缺失，已自动改用新会话（${fallbackWorkerId ?? failedWorker.agent}）带交接简报继续。`,
  });
  deps.drainWakesAndNotices?.();
  return { ok: true, fallbackWorkerId };
}
