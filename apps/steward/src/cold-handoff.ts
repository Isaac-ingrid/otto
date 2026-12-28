// ADR-0016 Decisions 1–3, 5, 7 + ADR-0014 Decision 5:
// Atomic single-writer in-place handoff (same-agent account switch OR cross-engine switch)
// adopting the source worker's existing worktree/branch on the same machine via `handoffFromWorkerId`.
import {
  acceptsAgentModel,
  agentModelCatalogFor,
  L1_CHECKPOINT_MARKER,
  ulid,
  type HandoffReason,
  type ReasoningEffort,
} from "@isaac2ingrid/protocol";
import { normalizeSlotName, toPersistedAccount } from "./account-slots.ts";
import {
  isSupersededOutcome,
  isUnpivotableIdleOutcome,
  normalizeLineageEngines,
} from "./auto-handoff-policy.ts";
import { renderHandoffBrief } from "./handoff.ts";
import { isAgentAuthenticatedOnMachine } from "./in-place-handoff-targets.ts";
import { MAX_AUTO_HOPS, type Ledger, type WorkerRow } from "./ledger.ts";
import { checkThreadWriteBlocked } from "./dispatch-dep-gate.ts";
import { isWarmGateActive } from "./quality-gates.ts";
import { escapeMarkers } from "./wake-text.ts";
import {
  resolveDispatchSkills,
  resolveEffectiveSkillRoleId,
  type RepoContextPurpose,
  type ResolvedDispatchSkills,
} from "./dispatch-skills.ts";

const DEFAULT_AGENT = "pi";
export const MAX_HANDOFF_INSTRUCTION_CHARS = 500;

export type InPlaceHandoffCase = "parked_cold" | "idle_pivot" | "stall_rescue" | "warm";

export type InPlaceHandoffRefusalCode =
  | "worker_not_found"
  | "already_superseded"
  | "worker_not_handoffable"
  | "gate_active"
  | "profile_machine_mismatch"
  | "profile_readonly_locked"
  | "model_not_accepted"
  | "agent_unavailable"
  | "no_alternate_slot"
  | "machine_offline"
  | "machine_draining"
  | "capability_missing"
  | "thread_unavailable"
  | "auto_budget_exhausted"
  | "auto_hops_tripped"
  | "invalid_target";

export interface InPlaceHandoffInput {
  workerId: string;
  /** Mutually exclusive with `targetAgent`. Pinned to `source.deviceId`. */
  targetProfileId?: string;
  /** Mutually exclusive with `targetProfileId`. Defaults to `source.agent` (same-agent slot switch). */
  targetAgent?: string;
  /** Optional explicit slot; omitted or 'auto' selects the best healthy uncooled slot. */
  targetAccount?: string;
  /** Optional model override. Cross-engine handoff NEVER inherits `source.requestedModel`. */
  targetModel?: string | null;
  /** Optional 1-line continuation hint (<= 500 chars, escaped through `escapeMarkers`). */
  instruction?: string;
  /** Required to hand off a currently `running` worker (Tier C warm handoff). */
  warm?: boolean;
  /** Trigger tier metadata recorded on the timeline (`"A"` | `"B"` | `"C"` | `"manual"`). */
  tier?: "A" | "B" | "C" | "manual";
  /** True for autonomous handoffs (counts toward 24h cross-engine budget when `engine_handoff`). */
  auto?: boolean;
  /** Human-readable reason stored in timeline refs for Thread drawer audit trail. */
  reasonText?: string;
  /** Optional set of agents to exclude when resolving a profile fallback chain (e.g. ping-pong guard). */
  excludeAgents?: ReadonlySet<string>;
  cmdId: string;
  provenance: string;
}

export type InPlaceHandoffOutcome =
  | {
      kind: "dispatched";
      threadId: string;
      supersededWorkerId: string;
      workerId: string;
      deviceId: string;
      machineName: string;
      fromAgent: string;
      agent: string;
      fromAccount: string;
      toAccount: string;
      targetProfileId: string | null;
      handoffReason: HandoffReason;
      handoffCase: InPlaceHandoffCase;
      settledOutboxCmdIds: string[];
    }
  | {
      kind: "refused";
      code: InPlaceHandoffRefusalCode;
      reason: string;
    };

export interface ColdHandoffWorkerInput {
  workerId: string;
  /** Optional explicit alternate slot; omitted or 'auto' selects the best healthy uncooled alternate slot. */
  targetAccount?: string;
  cmdId: string;
  provenance: string;
}

export type ColdHandoffWorkerOutcome =
  | {
      kind: "dispatched";
      threadId: string;
      supersededWorkerId: string;
      workerId: string;
      deviceId: string;
      machineName: string;
      agent: string;
      fromAccount: string;
      toAccount: string;
    }
  | {
      kind: "refused";
      code:
        | "worker_not_found"
        | "already_superseded"
        | "worker_not_rate_limited"
        | "thread_unavailable"
        | "machine_offline"
        | "machine_draining"
        | "no_alternate_slot";
      reason: string;
    };

export interface ColdHandoffDeps {
  ledger: Ledger;
  enqueueCommand: (
    deviceId: string,
    kind: string,
    args: Record<string, unknown>,
    opts: { workerId?: string; notAfter?: number | null; cmdId?: string; held?: boolean },
  ) => Promise<{ cmdId: string }>;
  isDeviceOnline?: (deviceId: string) => boolean;
  /** ADR-0021 review MF-12: refuse in-place handoff while the host is draining rather than superseding the source. */
  isDeviceDraining?: (deviceId: string) => boolean;
  /** ADR-0016: whether the connected connector advertised `capabilities.inPlaceHandoff: true`. */
  hasInPlaceHandoffCapability?: (deviceId: string) => boolean;
  /** Called for each undelivered outbox command settled as `worker_superseded` inside the atomic tx. */
  onOutboxSuperseded?: (cmdId: string) => void;
  buildRepoContextPrefix: (
    repoId: string,
    deviceId: string,
    opts: { purpose: RepoContextPurpose; resolved?: ResolvedDispatchSkills },
  ) => string;
}

/** Classifies whether `source` is eligible for an in-place handoff and returns the exact refusal code otherwise. */
export function classifyHandoffSource(
  ledger: Ledger,
  source: WorkerRow,
  opts: { warm?: boolean } = {},
):
  | { ok: true; handoffCase: InPlaceHandoffCase }
  | { ok: false; code: "already_superseded" | "worker_not_handoffable" | "gate_active"; reason: string } {
  if (ledger.isThreadTakenOver(source.threadId)) {
    return {ok:false,code:"worker_not_handoffable",reason:"owner_takeover"};
  }
  if (isSupersededOutcome(source.lastOutcome)) {
    return {
      ok: false,
      code: "already_superseded",
      reason: `worker ${source.workerId} 已完成原地接力替代（${source.lastOutcome}），不可重复触发。`,
    };
  }
  if ((source.workerRelation ?? "relay") === "sibling") {
    return {
      ok: false,
      code: "worker_not_handoffable",
      reason: `只读探针子会话 ${source.workerId}（sibling）不支持原地接力。`,
    };
  }
  if (
    source.state === "starting" ||
    source.state === "queued" ||
    source.state === "recovering" ||
    source.state === "lost"
  ) {
    return {
      ok: false,
      code: "worker_not_handoffable",
      reason: `worker ${source.workerId} 当前状态为 ${source.state}，处于未就绪/失联态，不可原地接力。`,
    };
  }
  if (ledger.qualityGates.getByVerifier(source.workerId)?.status === "running") {
    return {
      ok: false,
      code: "gate_active",
      reason: `worker ${source.workerId} 正作为运行中的质量门禁盲审员，不可原地接力。`,
    };
  }
  if (isWarmGateActive(source.gateStatus)) {
    return {
      ok: false,
      code: "gate_active",
      reason: `worker ${source.workerId} 正处于活跃质量门禁周期（gateStatus=${source.gateStatus}），不可原地接力。`,
    };
  }
  if (source.groupId) {
    const group = ledger.parallelGroups.get(source.groupId);
    if (group && group.status !== "running" && group.status !== "awaiting_architect") {
      return {
        ok: false,
        code: "worker_not_handoffable",
        reason: `worker ${source.workerId} 所属并行扇出（${source.groupId}）已进入不可接力状态（${group.status}），不可原地接力。`,
      };
    }
  }

  const worktreeIntact =
    source.mode === "readonly" && !source.branch
      ? true
      : source.worktreeStatus !== "cleaned" && source.worktreeStatus !== "cleaning";

  if (source.state === "idle" && source.lastOutcome === "error:rate_limited") {
    return { ok: true, handoffCase: "parked_cold" };
  }
  if (source.state === "idle") {
    if (isUnpivotableIdleOutcome(source.lastOutcome)) {
      return {
        ok: false,
        code: "worker_not_handoffable",
        reason: `worker ${source.workerId} 结束态为 ${source.lastOutcome}，不可原地切换。`,
      };
    }
    if (!source.sessionId) {
      return {
        ok: false,
        code: "worker_not_handoffable",
        reason: `worker ${source.workerId} 尚未建立有效会话（sessionId 为空），不可原地切换。`,
      };
    }
    if (!worktreeIntact) {
      return {
        ok: false,
        code: "worker_not_handoffable",
        reason: `worker ${source.workerId} 的工作区已清理（worktreeStatus=${source.worktreeStatus}），不可原地切换。`,
      };
    }
    return { ok: true, handoffCase: "idle_pivot" };
  }
  if (source.state === "broken") {
    if (source.lastOutcome !== "error:stall") {
      return {
        ok: false,
        code: "worker_not_handoffable",
        reason: `worker ${source.workerId} 为非卡死终态故障（${source.lastOutcome ?? "broken"}），不可原地接力。`,
      };
    }
    if (!source.sessionId || !worktreeIntact) {
      return {
        ok: false,
        code: "worker_not_handoffable",
        reason: `worker ${source.workerId} 缺少会话记录或工作区已清理，不可原地卡死救援。`,
      };
    }
    return { ok: true, handoffCase: "stall_rescue" };
  }
  if (source.state === "running") {
    if (!opts.warm) {
      return {
        ok: false,
        code: "worker_not_handoffable",
        reason: `worker ${source.workerId} 正在运行中，需显式确认温接力（warm=true）才能中断并原地切换。`,
      };
    }
    if (!source.sessionId) {
      return {
        ok: false,
        code: "worker_not_handoffable",
        reason: `worker ${source.workerId} 尚未报告 sessionId，暂不可执行温接力。`,
      };
    }
    return { ok: true, handoffCase: "warm" };
  }
  return {
    ok: false,
    code: "worker_not_handoffable",
    reason: `worker ${source.workerId} 当前状态（state=${source.state}, outcome=${source.lastOutcome ?? "none"}）不支持原地接力。`,
  };
}

function buildContinuationTask(
  handoffCase: InPlaceHandoffCase,
  handoffReason: HandoffReason,
  safeInstruction: string | null,
): string {
  let base: string;
  if (handoffCase === "parked_cold" && handoffReason === "account_handoff") {
    base =
      "原会话因本地账号额度到达窗口上限挂起，现已切换至同机备用账号槽位开启新会话冷接力。请先检查当前工作区代码与 git 状态，确认前序已完成与未完成的部分，接着完成原定任务并在结束时调用 report 汇报。";
  } else if (handoffCase === "parked_cold") {
    base =
      "原会话因额度限流挂起，现已原地切换至当前引擎继续在同一工作区接力施工。请先核对本机交接检查点与当前 git 工作区状态，确认已完成与未完成的部分，接着完成原定任务并在结束时调用 report 汇报。";
  } else if (handoffCase === "stall_rescue") {
    base =
      "原会话因长时间卡死停滞（error:stall），现已原地切换至当前引擎接管同一工作区救援。请先核对本机交接检查点与当前 git 工作区状态，排查卡点并完成原定任务，结束时调用 report 汇报。";
  } else if (handoffCase === "warm") {
    base =
      "Owner 要求将当前运行中的会话原地温切换至当前引擎继续同一工作区施工。请先核对本机交接检查点与工作区未提交改动，无缝承接原定任务并在结束时调用 report 汇报。";
  } else {
    base =
      "现已在当前工作区原地切换至当前引擎继续施工。请先核对本机交接检查点与当前 git 工作区状态，承接前序进展完成任务并在结束时调用 report 汇报。";
  }
  return safeInstruction ? `${base}\n\n补充指令：${safeInstruction}` : base;
}

export async function executeInPlaceHandoff(
  deps: ColdHandoffDeps,
  input: InPlaceHandoffInput,
): Promise<InPlaceHandoffOutcome> {
  const { ledger } = deps;

  // Idempotent retry on the same cmdId.
  const existing = ledger.workers.byCommand(input.cmdId);
  if (existing) {
    const prev = existing.parentWorker ? ledger.workers.get(existing.parentWorker) : null;
    const machineName = ledger.machines.get(existing.deviceId)?.name ?? existing.deviceId;
    const fromAgent = prev?.agent ?? existing.agent;
    const handoffReason: HandoffReason = fromAgent === existing.agent ? "account_handoff" : "engine_handoff";
    let recordedCase: InPlaceHandoffCase = input.warm ? "warm" : "parked_cold";
    const dispatchRows = ledger.timeline.recent(existing.threadId, 30);
    for (let i = dispatchRows.length - 1; i >= 0; i -= 1) {
      const r = dispatchRows[i]!;
      if (r.kind !== "dispatch" || !r.refs) continue;
      try {
        const parsed = JSON.parse(r.refs) as Record<string, unknown>;
        if (parsed.workerId === existing.workerId && typeof parsed.handoffCase === "string") {
          const c = parsed.handoffCase;
          if (c === "parked_cold" || c === "idle_pivot" || c === "stall_rescue" || c === "warm") {
            recordedCase = c;
            break;
          }
        }
      } catch {
        // ignore malformed refs JSON
      }
    }
    return {
      kind: "dispatched",
      threadId: existing.threadId,
      supersededWorkerId: existing.parentWorker ?? input.workerId,
      workerId: existing.workerId,
      deviceId: existing.deviceId,
      machineName,
      fromAgent,
      agent: existing.agent,
      fromAccount: normalizeSlotName(prev?.account),
      toAccount: normalizeSlotName(existing.account),
      targetProfileId: existing.profileId ?? null,
      handoffReason,
      handoffCase: recordedCase,
      settledOutboxCmdIds: [],
    };
  }

  if (input.targetProfileId && input.targetAgent) {
    return {
      kind: "refused",
      code: "invalid_target",
      reason: "targetProfileId 与 targetAgent 互斥，请仅指定其中之一。",
    };
  }

  let safeInstruction: string | null = null;
  if (input.instruction !== undefined) {
    const trimmed = input.instruction.trim();
    if (trimmed.length > MAX_HANDOFF_INSTRUCTION_CHARS) {
      return {
        kind: "refused",
        code: "invalid_target",
        reason: `补充指令 instruction 长度超过 ${MAX_HANDOFF_INSTRUCTION_CHARS} 字符上限。`,
      };
    }
    if (trimmed.length > 0) {
      safeInstruction = escapeMarkers(trimmed);
    }
  }

  const source = ledger.workers.get(input.workerId);
  if (!source) {
    return {
      kind: "refused",
      code: "worker_not_found",
      reason: `worker ${input.workerId} 不存在。`,
    };
  }

  const classified = classifyHandoffSource(ledger, source, { warm: input.warm });
  if (!classified.ok) {
    return {
      kind: "refused",
      code: classified.code,
      reason: classified.reason,
    };
  }
  const { handoffCase } = classified;

  const thread = ledger.threads.get(source.threadId);
  if (!thread || thread.archived || thread.archiving || !source.repoId) {
    return {
      kind: "refused",
      code: "thread_unavailable",
      reason: `Thread ${source.threadId} 已归档、清理中或缺少绑定仓库，无法执行原地接力。`,
    };
  }
  const mode: "write" | "readonly" = source.mode === "readonly" ? "readonly" : "write";
  if (mode === "write") {
    const depGate = checkThreadWriteBlocked(ledger, thread.threadId);
    if (depGate.blocked) {
      return {
        kind: "refused",
        code: "thread_unavailable",
        reason: depGate.reason,
      };
    }
  }

  const machine = ledger.machines.get(source.deviceId);
  const isOnline =
    Boolean(machine?.online) &&
    (deps.isDeviceOnline ? deps.isDeviceOnline(source.deviceId) : true);
  if (!machine || !isOnline) {
    return {
      kind: "refused",
      code: "machine_offline",
      reason: `机器「${machine?.name ?? source.deviceId}」当前离线，无法执行原地接力。`,
    };
  }
  if (deps.isDeviceDraining?.(source.deviceId)) {
    return {
      kind: "refused",
      code: "machine_draining",
      reason: `机器「${machine.name}」正在排水维护中，暂不可执行原地接力，请待维护完成后再试。`,
    };
  }

  // Resolve target agent / profile / model / slot constraints (ADR-0016 Decision 3).
  let targetAgent = input.targetAgent?.trim() || source.agent;
  let targetProfileId: string | null = null;
  let profileResolvedModel: string | null = null;
  let targetReasoningEffort: ReasoningEffort | null = null;
  let requestedAccount: string = input.targetAccount?.trim() || "auto";

  if (input.targetProfileId) {
    const resolved = ledger.profiles.resolveForDispatch({
      profileId: input.targetProfileId.trim(),
      repoRef: source.repoId,
      exactRepoId: true,
      requestedMode: mode,
      pinDeviceId: source.deviceId,
      strictWriteMode: mode === "write",
      ...(input.excludeAgents ? { excludeAgents: input.excludeAgents } : {}),
    });
    if (!resolved.ok) {
      let code: InPlaceHandoffRefusalCode = "agent_unavailable";
      if (resolved.code === "profile_machine_mismatch") code = "profile_machine_mismatch";
      else if (resolved.code === "profile_readonly_locked") code = "profile_readonly_locked";
      else if (resolved.code === "model_not_accepted") code = "model_not_accepted";
      else if (resolved.code === "no_alternate_slot") code = "no_alternate_slot";
      return { kind: "refused", code, reason: resolved.reason };
    }
    if (!resolved.online || resolved.draining || resolved.deviceId !== source.deviceId) {
      return {
        kind: "refused",
        code:
          resolved.deviceId !== source.deviceId
            ? "profile_machine_mismatch"
            : resolved.draining
              ? "machine_draining"
              : "machine_offline",
        reason:
          resolved.deviceId !== source.deviceId
            ? `角色画像「${input.targetProfileId}」未落在源机器「${machine.name}」上，原地接力禁止跨机。`
            : resolved.draining
              ? `机器「${machine.name}」正在排水维护中，暂不可执行原地接力。`
              : `机器「${machine.name}」当前离线。`,
      };
    }
    targetAgent = resolved.agent;
    targetProfileId = resolved.profile.profileId;
    profileResolvedModel = resolved.model;
    targetReasoningEffort = resolved.reasoningEffort;
    if (!input.targetAccount && resolved.account) {
      requestedAccount = resolved.account;
    }
  } else {
    targetProfileId = targetAgent === source.agent ? (source.profileId ?? null) : null;
    if (input.excludeAgents?.has(targetAgent)) {
      return {
        kind: "refused",
        code: "agent_unavailable",
        reason: `目标引擎「${targetAgent}」位于本次接力排除列表中（仍在冷却或防乒乓护栏内）。`,
      };
    }
  }

  const sameEngine = targetAgent === source.agent;
  const handoffReason: HandoffReason = sameEngine ? "account_handoff" : "engine_handoff";

  // Pre-check autonomous guardrails BEFORE prompt assembly (also re-verified atomically inside `ledger.tx()`).
  if (input.auto === true) {
    const policy = ledger.autoHandoffPolicy.get();
    if (!policy.enabled) {
      return {
        kind: "refused",
        code: "worker_not_handoffable",
        reason: "autoHandoff.enabled 为 false，已停用自动接力。",
      };
    }
    if ((thread.autoHops ?? 0) >= MAX_AUTO_HOPS) {
      return {
        kind: "refused",
        code: "auto_hops_tripped",
        reason: `Thread ${thread.threadId} 已达自主循环熔断上限（autoHops=${thread.autoHops}/${MAX_AUTO_HOPS}）。`,
      };
    }
    if (!sameEngine) {
      const used24h = ledger.workers.countAutoEngineHandoffs24h(thread.threadId);
      if (used24h >= policy.maxEngineSwitchesPer24h) {
        return {
          kind: "refused",
          code: "auto_budget_exhausted",
          reason: `本 Thread 24 小时内自动跨引擎接力已达上限（${used24h}/${policy.maxEngineSwitchesPer24h}）。`,
        };
      }
    }
  }

  // ADR-0016 Decision 1 & 5: connector capability check.
  // Legacy connectors without `inPlaceHandoff` only support ADR-0014 same-agent parked cold handoff.
  const hasInPlaceCap = deps.hasInPlaceHandoffCapability
    ? deps.hasInPlaceHandoffCapability(source.deviceId)
    : false;
  if (!hasInPlaceCap && (handoffCase !== "parked_cold" || !sameEngine)) {
    return {
      kind: "refused",
      code: "capability_missing",
      reason: `机器「${machine.name}」的连接器尚未升级支持跨引擎/原地接力能力（inPlaceHandoff），请升级连接器后重试。`,
    };
  }

  // Verify target agent installation, mode capability, and authentication.
  const installed = machine.agents.length > 0 ? machine.agents : [DEFAULT_AGENT];
  if (!installed.includes(targetAgent)) {
    return {
      kind: "refused",
      code: "agent_unavailable",
      reason: `机器「${machine.name}」未安装引擎「${targetAgent}」。`,
    };
  }
  const targetCaps = machine.agentCapabilities?.[targetAgent];
  if (targetCaps) {
    if (mode === "write" && targetCaps.write === false) {
      return {
        kind: "refused",
        code: "agent_unavailable",
        reason: `机器「${machine.name}」上的引擎「${targetAgent}」不支持写模式（write）。`,
      };
    }
    if (mode === "readonly" && targetCaps.readonly === false) {
      return {
        kind: "refused",
        code: "agent_unavailable",
        reason: `机器「${machine.name}」上的引擎「${targetAgent}」不支持只读模式（readonly）。`,
      };
    }
  }
  if (!isAgentAuthenticatedOnMachine(machine, targetAgent)) {
    return {
      kind: "refused",
      code: "agent_unavailable",
      reason: `机器「${machine.name}」上的引擎「${targetAgent}」尚未登录认证。`,
    };
  }

  // ADR-0016 Decision 3: Model reset on cross-engine handoff; explicit `targetModel` validated.
  let finalModel: string | null = null;
  let finalModelSource: "agent-default" | "task-default" | "override" = "agent-default";
  const targetCatalog = agentModelCatalogFor(machine.modelCatalogs, targetAgent);
  if (sameEngine) {
    if (input.targetModel !== undefined) {
      if (input.targetModel !== null && !acceptsAgentModel(targetCatalog, input.targetModel)) {
        return {
          kind: "refused",
          code: "model_not_accepted",
          reason: `机器「${machine.name}」上的 ${targetAgent} 不接受模型「${input.targetModel}」。`,
        };
      }
      finalModel = input.targetModel;
      finalModelSource = input.targetModel ? "override" : "agent-default";
    } else if (input.targetProfileId) {
      finalModel = profileResolvedModel;
      finalModelSource = profileResolvedModel ? "override" : "agent-default";
    } else {
      finalModel = source.requestedModel ?? null;
      finalModelSource = source.modelSource ?? "agent-default";
    }
  } else {
    // Cross-engine: NEVER inherit `source.requestedModel`.
    const candidateModel =
      input.targetModel !== undefined ? input.targetModel : profileResolvedModel;
    if (candidateModel !== null) {
      if (!acceptsAgentModel(targetCatalog, candidateModel)) {
        return {
          kind: "refused",
          code: "model_not_accepted",
          reason: `机器「${machine.name}」上的 ${targetAgent} 不接受模型「${candidateModel}」。`,
        };
      }
      finalModel = candidateModel;
      finalModelSource = "override";
    } else {
      finalModel = null;
      finalModelSource = "agent-default";
    }
  }

  const fromSlot = normalizeSlotName(source.account);
  const downgrade = sameEngine && input.auto && input.tier==="A" && !!finalModel && !!source.profileId &&
    ledger.profiles.get(source.profileId)?.fallbackModels?.includes(finalModel) && finalModel!==source.requestedModel;
  if (sameEngine && input.auto && !targetProfileId) targetProfileId=source.profileId ?? null;
  const excludeSlots = sameEngine && !downgrade ? new Set([fromSlot]) : undefined;
  const observedModelId = sameEngine && !downgrade
    ? (source.lastObservedModel?.id ?? source.launchObservedModel?.id ?? null)
    : null;

  const downgradeOptions = downgrade ? {
    activeCooldown:(dev:string,scope:string)=>ledger.cooldowns.modelAllowed(dev,scope,finalModel!) ? null : ledger.cooldowns.activeFor(dev,scope)
  } : {};
  // Read-only pre-check BEFORE prompt assembly so refused handoffs avoid wasted I/O.
  const precheck = ledger.cooldowns.hasAvailableSlotOnMachine(machine, targetAgent, {
    model: finalModel,
    ...(sameEngine ? { observedModelId, excludeSlots, ...downgradeOptions } : {}),
    requestedAccount,
  });
  if (!precheck.ok) {
    const code: InPlaceHandoffRefusalCode =
      !sameEngine && precheck.code === "unauthenticated" ? "agent_unavailable" : "no_alternate_slot";
    return { kind: "refused", code, reason: precheck.reason };
  }

  // Assemble handoff prompt BEFORE the atomic `tx()`.
  const appliedSkills = ledger.workers.appliedSkillRefs(thread.threadId, source.workerId);
  const skillPurpose: RepoContextPurpose = source.groupId ? "leg" : "worker";
  const skillRes = resolveDispatchSkills(ledger, {
    purpose: skillPurpose,
    roleId: resolveEffectiveSkillRoleId(ledger, { threadOwnerRoleId: thread.ownerRoleId }),
    ...(appliedSkills.length > 0 ? { explicitSlugs: appliedSkills.map((s) => s.slug) } : {}),
  });
  const brief = ledger.handoff.build(thread.threadId, source.workerId);
  const blueprint = source.blueprintArtifactId
    ? ledger.artifacts.get(source.blueprintArtifactId)
    : null;
  const blueprintBlock = blueprint
    ? `【前序架构与调研蓝图（${blueprint.artifactId}）】\n${escapeMarkers(blueprint.content)}\n【/前序架构与调研蓝图】\n\n`
    : "";
  const l1MarkerBlock = hasInPlaceCap ? `${L1_CHECKPOINT_MARKER}\n\n` : "";
  const continuationTask = buildContinuationTask(handoffCase, handoffReason, safeInstruction);
  const safeBriefBlock = brief ? `${escapeMarkers(renderHandoffBrief(brief))}\n` : "";
  const taskPrompt = `${safeBriefBlock}${blueprintBlock}${l1MarkerBlock}${continuationTask}`;
  const rawRepoContext = deps.buildRepoContextPrefix(source.repoId, source.deviceId, {
    purpose: skillPurpose,
    ...(skillRes.ok ? { resolved: skillRes.resolved } : {}),
  });
  const repoContext = rawRepoContext ? escapeMarkers(rawRepoContext) : "";
  const fullPrompt = repoContext ? `${repoContext}\n\n${taskPrompt}` : taskPrompt;

  // Single atomic transaction (ADR-0016 Decision 1):
  // CAS re-verify -> pickSlot -> supersede -> clear parked -> close open cards/questions ->
  // settle undelivered outbox commands -> register successor -> replace parallel leg ->
  // recompute thread state -> write dispatch timeline entry.
  const txResult = ledger.tx(() => {
    const freshSource = ledger.workers.get(source.workerId);
    if (!freshSource) {
      return {
        ok: false as const,
        code: "worker_not_found" as const,
        reason: `worker ${source.workerId} 不存在。`,
      };
    }
    const freshCheck = classifyHandoffSource(ledger, freshSource, { warm: input.warm });
    if (!freshCheck.ok) {
      return {
        ok: false as const,
        code: freshCheck.code,
        reason: freshCheck.reason,
      };
    }
    if (input.auto === true) {
      const freshPolicy = ledger.autoHandoffPolicy.get();
      if (!freshPolicy.enabled) {
        return {
          ok: false as const,
          code: "worker_not_handoffable" as const,
          reason: "autoHandoff.enabled 为 false，已停用自动接力。",
        };
      }
      const freshThread = ledger.threads.get(freshSource.threadId);
      if (freshThread && (freshThread.autoHops ?? 0) >= MAX_AUTO_HOPS) {
        return {
          ok: false as const,
          code: "auto_hops_tripped" as const,
          reason: `Thread ${freshSource.threadId} 已达自主循环熔断上限（autoHops=${freshThread.autoHops}/${MAX_AUTO_HOPS}）。`,
        };
      }
      if (!sameEngine) {
        const used24h = ledger.workers.countAutoEngineHandoffs24h(freshSource.threadId);
        if (used24h >= freshPolicy.maxEngineSwitchesPer24h) {
          return {
            ok: false as const,
            code: "auto_budget_exhausted" as const,
            reason: `本 Thread 24 小时内自动跨引擎接力已达上限（${used24h}/${freshPolicy.maxEngineSwitchesPer24h}）。`,
          };
        }
      }
    }
    const slotPick = ledger.cooldowns.pickSlot(machine, {
      agent: targetAgent,
      model: finalModel,
      ...(sameEngine ? { observedModelId, excludeSlots, ...downgradeOptions } : {}),
      requestedAccount,
    });
    if (!slotPick.ok) {
      const code: InPlaceHandoffRefusalCode =
        !sameEngine && slotPick.code === "unauthenticated" ? "agent_unavailable" : "no_alternate_slot";
      return { ok: false as const, code, reason: slotPick.reason };
    }
    if (!ledger.workers.supersedeForHandoff(freshSource.workerId, handoffReason, freshCheck.handoffCase)) {
      const latest = ledger.workers.get(freshSource.workerId);
      return {
        ok: false as const,
        code: isSupersededOutcome(latest?.lastOutcome)
          ? ("already_superseded" as const)
          : ("worker_not_handoffable" as const),
        reason: `worker ${input.workerId} 状态已并发变更，未能执行原地接力替换。`,
      };
    }
    ledger.cooldowns.removeParkedWorker(freshSource.deviceId, freshSource.workerId);
    ledger.questions.closeOpenForWorker(freshSource.workerId, "superseded_by_handoff");
    ledger.notifications.cancelUnsentForWorker(freshSource.workerId, [
      "quota_hold",
      "failure_push",
      "stall_notice",
    ]);
    const settledOutboxCmdIds = ledger.workers.settleSupersededOutbox(freshSource.workerId);

    const newWorkerId = `w_${ulid()}`;
    const chosenAccount = toPersistedAccount(slotPick.slot);
    const lineageEngines =
      mode === "write"
        ? normalizeLineageEngines(freshSource.lineageEngines, targetAgent)
        : undefined;

    ledger.workers.register({
      workerId: newWorkerId,
      threadId: freshSource.threadId,
      deviceId: freshSource.deviceId,
      repoId: freshSource.repoId!,
      agent: targetAgent,
      account: chosenAccount,
      branch: freshSource.branch,
      mode,
      cmdId: input.cmdId,
      hasWorktree: mode === "write" || Boolean(freshSource.branch),
      requestedModel: finalModel,
      modelSource: finalModelSource,
      parentWorker: freshSource.workerId,
      profileId: targetProfileId,
      blueprintArtifactId: freshSource.blueprintArtifactId ?? null,
      recipe: freshSource.recipe ?? null,
      recipeSpec: freshSource.recipeSpec ?? null,
      contract: freshSource.contract ?? null,
      gateStatus: "none",
      repairRound: 0,
      ...(lineageEngines ? { lineageEngines } : {}),
      ...(freshSource.groupId ? { groupId: freshSource.groupId } : {}),
      ...(freshSource.legRole ? { legRole: freshSource.legRole } : {}),
      ...(freshSource.workerRelation ? { workerRelation: freshSource.workerRelation } : {}),
      ...(typeof freshSource.proposalDepth === "number" ? { proposalDepth: freshSource.proposalDepth } : {}),
    });
    if (freshSource.groupId) {
      ledger.parallelGroups.replaceLegWorker(freshSource.groupId, freshSource.workerId, newWorkerId);
    }
    if (input.auto === true) {
      const currentHops = ledger.threads.get(freshSource.threadId)?.autoHops ?? 0;
      ledger.threads.setAutoHops(freshSource.threadId, currentHops + 1);
    }
    ledger.threads.setLastMachine(freshSource.threadId, freshSource.deviceId);
    ledger.recomputeThreadState(freshSource.threadId);

    const label = sameEngine
      ? "换号冷接力"
      : freshCheck.handoffCase === "warm"
        ? "跨引擎原地温切换"
        : freshCheck.handoffCase === "stall_rescue"
          ? "跨引擎卡死原地救援"
          : "跨引擎原地接力";
    const autoPrefix = input.auto ? `自动（${input.tier ?? "A"}档）` : "";
    const reasonSuffix = input.reasonText ? `；原因：${input.reasonText}` : "";
    const resolvedSkillRefs = skillRes.ok ? skillRes.resolved.refs : [];
    ledger.timeline.add(
      freshSource.threadId,
      "dispatch",
      `${autoPrefix}${label}：原会话 ${freshSource.workerId}（${freshSource.agent} @ ${fromSlot}）已替代，由 ${newWorkerId}（${targetAgent} @ ${slotPick.slot}${targetProfileId ? ` · ${targetProfileId}` : ""}）在同一工作区接续${reasonSuffix}`,
      {
        workerId: newWorkerId,
        supersededWorkerId: freshSource.workerId,
        cmdId: input.cmdId,
        repoId: freshSource.repoId,
        fromAgent: freshSource.agent,
        agent: targetAgent,
        fromAccount: fromSlot,
        toAccount: slotPick.slot,
        account: slotPick.slot,
        handoffReason,
        handoffCase: freshCheck.handoffCase,
        tier: input.tier ?? "manual",
        auto: input.auto === true,
        ...(input.reasonText ? { reasonText: input.reasonText } : {}),
        ...(targetProfileId ? { profileId: targetProfileId } : {}),
        ...(resolvedSkillRefs.length > 0 ? { skills: resolvedSkillRefs } : {}),
        provenance: input.provenance,
        ...(freshSource.branch ? { base: freshSource.branch } : {}),
      },
    );

    return {
      ok: true as const,
      newWorkerId,
      fromSlot,
      toSlot: slotPick.slot,
      chosenAccount,
      fresh: freshSource,
      handoffCase: freshCheck.handoffCase,
      machineName: machine.name,
      settledOutboxCmdIds,
    };
  });

  if (!txResult.ok) {
    return {
      kind: "refused",
      code: txResult.code,
      reason: txResult.reason,
    };
  }

  for (const settledCmdId of txResult.settledOutboxCmdIds) {
    deps.onOutboxSuperseded?.(settledCmdId);
  }

  const { cmdId: finalCmdId } = await deps.enqueueCommand(
    txResult.fresh.deviceId,
    "start_worker",
    {
      workerId: txResult.newWorkerId,
      threadId: txResult.fresh.threadId,
      repoId: txResult.fresh.repoId!,
      mode,
      prompt: fullPrompt,
      handoffFromWorkerId: txResult.fresh.workerId,
      ...(hasInPlaceCap ? { handoffReason } : {}),
      ...(targetAgent !== DEFAULT_AGENT ? { agent: targetAgent } : {}),
      ...(txResult.chosenAccount ? { account: txResult.chosenAccount } : {}),
      ...(finalModel ? { model: finalModel, modelSource: finalModelSource } : {}),
      ...(targetReasoningEffort ? { reasoningEffort: targetReasoningEffort } : {}),
      ...(txResult.fresh.contract && mode === "write" ? { contract: txResult.fresh.contract } : {}),
      ...(txResult.fresh.branch ? { base: txResult.fresh.branch } : {}),
    },
    { workerId: txResult.newWorkerId, cmdId: input.cmdId },
  );
  if (finalCmdId !== input.cmdId) {
    ledger.workers.setCmdId(txResult.newWorkerId, finalCmdId);
  }

  return {
    kind: "dispatched",
    threadId: txResult.fresh.threadId,
    supersededWorkerId: txResult.fresh.workerId,
    workerId: txResult.newWorkerId,
    deviceId: txResult.fresh.deviceId,
    machineName: txResult.machineName,
    fromAgent: txResult.fresh.agent,
    agent: targetAgent,
    fromAccount: txResult.fromSlot,
    toAccount: txResult.toSlot,
    targetProfileId,
    handoffReason,
    handoffCase: txResult.handoffCase,
    settledOutboxCmdIds: txResult.settledOutboxCmdIds,
  };
}

/**
 * Backward-compatible ADR-0014 same-agent cold account handoff wrapper (`POST /cold-handoff`).
 * Restricts source to rate-limit parked (`idle` + `error:rate_limited`) and same-agent slot change.
 */
export async function executeColdHandoffWorker(
  deps: ColdHandoffDeps,
  input: ColdHandoffWorkerInput,
): Promise<ColdHandoffWorkerOutcome> {
  const source = deps.ledger.workers.get(input.workerId);
  if (!source) {
    return {
      kind: "refused",
      code: "worker_not_found",
      reason: `worker ${input.workerId} 不存在。`,
    };
  }
  if (isSupersededOutcome(source.lastOutcome)) {
    return {
      kind: "refused",
      code: "already_superseded",
      reason: `worker ${input.workerId} 已完成换号冷接力，不可重复触发。`,
    };
  }
  if (source.state !== "idle" || source.lastOutcome !== "error:rate_limited") {
    return {
      kind: "refused",
      code: "worker_not_rate_limited",
      reason: `worker ${input.workerId} 当前并非额度限流挂起状态（state=${source.state}, outcome=${source.lastOutcome ?? "none"}）。`,
    };
  }

  const res = await executeInPlaceHandoff(deps, {
    workerId: input.workerId,
    ...(input.targetAccount !== undefined ? { targetAccount: input.targetAccount } : {}),
    cmdId: input.cmdId,
    provenance: input.provenance,
    tier: "manual",
  });
  if (res.kind === "dispatched") {
    return {
      kind: "dispatched",
      threadId: res.threadId,
      supersededWorkerId: res.supersededWorkerId,
      workerId: res.workerId,
      deviceId: res.deviceId,
      machineName: res.machineName,
      agent: res.agent,
      fromAccount: res.fromAccount,
      toAccount: res.toAccount,
    };
  }
  const mappedCode:
    | "worker_not_found"
    | "already_superseded"
    | "worker_not_rate_limited"
    | "thread_unavailable"
    | "machine_offline"
    | "machine_draining"
    | "no_alternate_slot" =
    res.code === "worker_not_found" ||
    res.code === "already_superseded" ||
    res.code === "thread_unavailable" ||
    res.code === "machine_offline" ||
    res.code === "machine_draining" ||
    res.code === "no_alternate_slot"
      ? res.code
      : "worker_not_rate_limited";
  return {
    kind: "refused",
    code: mappedCode,
    reason: res.reason,
  };
}
