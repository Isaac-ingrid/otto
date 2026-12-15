// ADR-0028 Decision 5: atomic single-writer cold handoff from a rate-limit-parked worker onto
// a healthy uncooled alternate slot on the same machine, adopting the existing worktree/branch
// via `handoffFromWorkerId` rather than starting a fresh checkout.
import { ulid } from "@isaac2ingrid/protocol";
import { normalizeSlotName, pickAccountSlot } from "./account-slots.ts";
import { renderHandoffBrief } from "./handoff.ts";
import type { Ledger } from "./ledger.ts";
import { checkThreadWriteBlocked } from "./dispatch-dep-gate.ts";
import {
  resolveDispatchSkills,
  resolveEffectiveSkillRoleId,
  type RepoContextPurpose,
  type ResolvedDispatchSkills,
} from "./dispatch-skills.ts";

const DEFAULT_AGENT = "pi";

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
  buildRepoContextPrefix: (
    repoId: string,
    deviceId: string,
    opts: { purpose: RepoContextPurpose; resolved?: ResolvedDispatchSkills },
  ) => string;
}

export async function executeColdHandoffWorker(
  deps: ColdHandoffDeps,
  input: ColdHandoffWorkerInput,
): Promise<ColdHandoffWorkerOutcome> {
  const { ledger } = deps;
  const existing = ledger.workers.byCommand(input.cmdId);
  if (existing) {
    const prev = existing.parentWorker ? ledger.workers.get(existing.parentWorker) : null;
    const machineName = ledger.machines.get(existing.deviceId)?.name ?? existing.deviceId;
    return {
      kind: "dispatched",
      threadId: existing.threadId,
      supersededWorkerId: existing.parentWorker ?? input.workerId,
      workerId: existing.workerId,
      deviceId: existing.deviceId,
      machineName,
      agent: existing.agent,
      fromAccount: normalizeSlotName(prev?.account),
      toAccount: normalizeSlotName(existing.account),
    };
  }

  const source = ledger.workers.get(input.workerId);
  if (!source) {
    return {
      kind: "refused",
      code: "worker_not_found",
      reason: `worker ${input.workerId} 不存在。`,
    };
  }
  if (source.lastOutcome === "superseded:account_handoff") {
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

  const thread = ledger.threads.get(source.threadId);
  if (!thread || thread.archived || thread.archiving || !source.repoId) {
    return {
      kind: "refused",
      code: "thread_unavailable",
      reason: `Thread ${source.threadId} 已归档、清理中或缺少绑定仓库，无法执行换号冷接力。`,
    };
  }
  if (source.mode === "write") {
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
      reason: `机器「${machine?.name ?? source.deviceId}」当前离线，无法执行换号冷接力。`,
    };
  }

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
    ? `【前序架构与调研蓝图（${blueprint.artifactId}）】\n${blueprint.content}\n【/前序架构与调研蓝图】\n\n`
    : "";
  const continuationTask =
    "原会话因本地账号额度到达窗口上限挂起，现已切换至同机备用账号槽位开启新会话冷接力。请先检查当前工作区代码与 git 状态，确认前序已完成与未完成的部分，接着完成原定任务并在结束时调用 report 汇报。";
  const taskPrompt = brief
    ? `${renderHandoffBrief(brief)}${blueprintBlock}${continuationTask}`
    : `${blueprintBlock}${continuationTask}`;
  const repoContext = deps.buildRepoContextPrefix(source.repoId, source.deviceId, {
    purpose: skillPurpose,
    ...(skillRes.ok ? { resolved: skillRes.resolved } : {}),
  });
  const fullPrompt = repoContext ? `${repoContext}\n\n${taskPrompt}` : taskPrompt;

  const txResult = ledger.tx(() => {
    const fresh = ledger.workers.get(input.workerId);
    if (!fresh) {
      return { ok: false as const, code: "worker_not_found" as const, reason: `worker ${input.workerId} 不存在。` };
    }
    if (fresh.lastOutcome === "superseded:account_handoff") {
      return {
        ok: false as const,
        code: "already_superseded" as const,
        reason: `worker ${input.workerId} 已完成换号冷接力，不可重复触发。`,
      };
    }
    if (fresh.state !== "idle" || fresh.lastOutcome !== "error:rate_limited") {
      return {
        ok: false as const,
        code: "worker_not_rate_limited" as const,
        reason: `worker ${input.workerId} 当前并非额度限流挂起状态。`,
      };
    }
    const freshMachine = ledger.machines.get(fresh.deviceId);
    if (!freshMachine || !freshMachine.online) {
      return {
        ok: false as const,
        code: "machine_offline" as const,
        reason: `机器「${freshMachine?.name ?? fresh.deviceId}」当前离线，无法执行换号冷接力。`,
      };
    }
    const fromSlot = normalizeSlotName(fresh.account);
    const slotPick = pickAccountSlot({
      machine: freshMachine,
      agent: fresh.agent,
      model: fresh.requestedModel ?? null,
      observedModelId: fresh.lastObservedModel?.id ?? fresh.launchObservedModel?.id ?? null,
      requestedAccount: input.targetAccount ?? "auto",
      excludeSlots: new Set([fromSlot]),
      activeSlotCounts: (d, a) => ledger.machines.activeAccountCounts(d, a),
      scopeFor: (x) => ledger.cooldowns.scopeFor(x),
      activeCooldown: (d, sk) => ledger.cooldowns.activeFor(d, sk),
    });
    if (!slotPick.ok) {
      return {
        ok: false as const,
        code: "no_alternate_slot" as const,
        reason: slotPick.reason,
      };
    }
    if (!ledger.workers.supersedeForAccountHandoff(fresh.workerId)) {
      return {
        ok: false as const,
        code: "worker_not_rate_limited" as const,
        reason: `worker ${input.workerId} 状态已变更，未能执行冷接力替换。`,
      };
    }
    ledger.cooldowns.removeParkedWorker(fresh.deviceId, fresh.workerId);
    const newWorkerId = `w_${ulid()}`;
    const chosenAccount = slotPick.slot === "default" ? null : slotPick.slot;
    const mode: "write" | "readonly" = fresh.mode === "readonly" ? "readonly" : "write";
    ledger.workers.register({
      workerId: newWorkerId,
      threadId: fresh.threadId,
      deviceId: fresh.deviceId,
      repoId: fresh.repoId!,
      agent: fresh.agent,
      account: chosenAccount,
      branch: fresh.branch,
      mode,
      cmdId: input.cmdId,
      hasWorktree: mode === "write" || Boolean(fresh.branch),
      requestedModel: fresh.requestedModel ?? null,
      modelSource: fresh.modelSource ?? "agent-default",
      parentWorker: fresh.workerId,
      profileId: fresh.profileId ?? null,
      blueprintArtifactId: fresh.blueprintArtifactId ?? null,
      recipe: fresh.recipe ?? null,
      contract: fresh.contract ?? null,
      gateStatus: "none",
      repairRound: 0,
      ...(fresh.groupId ? { groupId: fresh.groupId } : {}),
      ...(fresh.legRole ? { legRole: fresh.legRole } : {}),
      ...(fresh.workerRelation ? { workerRelation: fresh.workerRelation } : {}),
      ...(typeof fresh.proposalDepth === "number" ? { proposalDepth: fresh.proposalDepth } : {}),
    });
    if (fresh.groupId) {
      ledger.parallelGroups.replaceLegWorker(fresh.groupId, fresh.workerId, newWorkerId);
    }
    ledger.threads.setLastMachine(fresh.threadId, fresh.deviceId);
    ledger.recomputeThreadState(fresh.threadId);
    return {
      ok: true as const,
      newWorkerId,
      fromSlot,
      toSlot: slotPick.slot,
      chosenAccount,
      fresh,
      machineName: freshMachine.name,
    };
  });

  if (!txResult.ok) {
    return {
      kind: "refused",
      code: txResult.code,
      reason: txResult.reason,
    };
  }

  const mode: "write" | "readonly" = txResult.fresh.mode === "readonly" ? "readonly" : "write";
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
      ...(txResult.fresh.agent !== DEFAULT_AGENT ? { agent: txResult.fresh.agent } : {}),
      ...(txResult.chosenAccount ? { account: txResult.chosenAccount } : {}),
      ...(txResult.fresh.requestedModel
        ? { model: txResult.fresh.requestedModel, modelSource: txResult.fresh.modelSource }
        : {}),
      ...(txResult.fresh.contract && mode === "write" ? { contract: txResult.fresh.contract } : {}),
      ...(txResult.fresh.branch ? { base: txResult.fresh.branch } : {}),
    },
    { workerId: txResult.newWorkerId, cmdId: input.cmdId },
  );
  ledger.workers.setCmdId(txResult.newWorkerId, finalCmdId);
  ledger.timeline.add(
    txResult.fresh.threadId,
    "dispatch",
    `换号冷接力：原会话 ${txResult.fresh.workerId}（${txResult.fresh.agent} @ ${txResult.fromSlot}）已替代，由 ${txResult.newWorkerId}（${txResult.fresh.agent} @ ${txResult.toSlot}）在同一工作区接续`,
    {
      workerId: txResult.newWorkerId,
      supersededWorkerId: txResult.fresh.workerId,
      cmdId: finalCmdId,
      repoId: txResult.fresh.repoId,
      agent: txResult.fresh.agent,
      fromAccount: txResult.fromSlot,
      toAccount: txResult.toSlot,
      account: txResult.toSlot,
      provenance: input.provenance,
      ...(txResult.fresh.branch ? { base: txResult.fresh.branch } : {}),
    },
  );
  return {
    kind: "dispatched",
    threadId: txResult.fresh.threadId,
    supersededWorkerId: txResult.fresh.workerId,
    workerId: txResult.newWorkerId,
    deviceId: txResult.fresh.deviceId,
    machineName: txResult.machineName,
    agent: txResult.fresh.agent,
    fromAccount: txResult.fromSlot,
    toAccount: txResult.toSlot,
  };
}
