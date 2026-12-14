// ADR-0027 Stage 3 (§5.2–§5.4): Lifecycle helpers (`prepare`, `inspect`, `execute`) for
// target-bound `launch_plan` Role suggestions. Target/capacity/token computation lives in
// `./fanout-plan-target.ts` so preview and execution share one authoritative contract.
import {
  wrapPeerAgentMessage,
  type ProposedLaunchPlanAction,
  type ResolvedLaunchPlanLegSummary,
  type SkillVersionRef,
} from "@isaac2ingrid/protocol";
import { diffSkillVersionRefs, resolveDispatchSkills, skillVersionRefsEqual, type SkillRefChange } from "./dispatch-skills.ts";
import { evaluateRoleFanoutGuard } from "./fanout-guards.ts";
import {
  preferredTargetsFromStamped,
  resolveLaunchPlanTarget,
  stripServerStampedLaunchPlanFields,
  type LaunchPlanErrorCode,
  type LaunchPlanResolution,
  type LaunchPlanResolutionOk,
  type ResolvedFindingQuote,
} from "./fanout-plan-target.ts";
import type { Ledger, ResidentRoleRow } from "./ledger.ts";
import type { DispatchPlanInput, DispatchPlanOutcome } from "./parallel-groups.ts";
import { WorkspaceError } from "./workspace.ts";

export {
  resolveLaunchPlanTarget,
  type LaunchPlanErrorCode,
  type LaunchPlanResolution,
  type LaunchPlanResolutionOk,
  type ResolvedFindingQuote,
};

export interface LaunchPlanLiveStatus {
  ready: boolean;
  code: LaunchPlanErrorCode | null;
  reason: string | null;
  planTargetToken: string | null;
  sourceCommitteeId: string | null;
  fromExternalRoute: boolean;
  legs: ResolvedLaunchPlanLegSummary[];
  architectSkills: SkillVersionRef[];
  /** UX-3: what changed since the card was stamped (skill versions / per-leg targets). */
  changes?: LaunchPlanChange[];
}

/** UX-3: one Owner-visible difference between the stamped approval card and live state. */
export type LaunchPlanChange =
  | ({ kind: "skill"; scope: "leg" | "architect"; legId?: string } & SkillRefChange)
  | {
      kind: "target";
      scope: "leg" | "architect";
      legId?: string;
      field: "deviceId" | "agent" | "repoId" | "profileId";
      from: string | null;
      to: string | null;
      fromLabel?: string | null;
      toLabel?: string | null;
    };

/** Shared skill-drift precheck (checked before online/capacity errors so callers always see `skill_changed`). */
function detectLaunchPlanSkillDrift(
  ledger: Ledger,
  role: ResidentRoleRow,
  action: ProposedLaunchPlanAction,
): { drifted: false } | { drifted: true; reason: string; changes: LaunchPlanChange[] } {
  const changes: LaunchPlanChange[] = [];
  let firstReason: string | null = null;
  if (action.topology === "pipeline" && action.resolvedArchitectSkills) {
    const liveArch = resolveDispatchSkills(ledger, {
      purpose: "architect",
      roleId: role.roleId,
      fromRoleSession: true,
      explicitSlugs: action.architectSkillSlugs,
    });
    if (!liveArch.ok) {
      firstReason ??= liveArch.reason;
    } else if (!skillVersionRefsEqual(action.resolvedArchitectSkills, liveArch.resolved.refs)) {
      firstReason ??= "蓝图阶段引用的托管技能内容已变更，原施工建议已失效。";
      for (const c of diffSkillVersionRefs(action.resolvedArchitectSkills, liveArch.resolved.refs)) {
        changes.push({ kind: "skill", scope: "architect", ...c });
      }
    }
  }
  if (action.resolvedLegSkills) {
    for (const leg of action.legs) {
      const expected = action.resolvedLegSkills[leg.legId] ?? [];
      const liveLeg = resolveDispatchSkills(ledger, {
        purpose: "leg",
        roleId: role.roleId,
        fromRoleSession: true,
        explicitSlugs: leg.skillSlugs,
      });
      if (!liveLeg.ok) {
        firstReason ??= liveLeg.reason;
      } else if (!skillVersionRefsEqual(expected, liveLeg.resolved.refs)) {
        firstReason ??= `分片「${leg.legId}」引用的托管技能内容已变更，原施工建议已失效。`;
        for (const c of diffSkillVersionRefs(expected, liveLeg.resolved.refs)) {
          changes.push({ kind: "skill", scope: "leg", legId: leg.legId, ...c });
        }
      }
    }
  }
  return firstReason === null ? { drifted: false } : { drifted: true, reason: firstReason, changes };
}

/** UX-3: per-leg (and architect) target differences between the stamped card and a live resolution. */
export function diffLaunchPlanTargets(
  ledger: Ledger,
  stamped: ProposedLaunchPlanAction,
  live: LaunchPlanResolutionOk,
): LaunchPlanChange[] {
  const machineLabel = (deviceId: string | null): string | null =>
    deviceId ? (ledger.machines.get(deviceId)?.name ?? deviceId) : null;
  const changes: LaunchPlanChange[] = [];
  const liveById = new Map(live.legSummaries.map((l) => [l.legId, l]));
  for (const before of stamped.resolvedPlanSummary ?? []) {
    const after = liveById.get(before.legId);
    if (!after) continue;
    for (const field of ["deviceId", "agent", "repoId", "profileId"] as const) {
      const from = (before[field] ?? null) as string | null;
      const to = (after[field] ?? null) as string | null;
      if (from === to) continue;
      changes.push({
        kind: "target",
        scope: "leg",
        legId: before.legId,
        field,
        from,
        to,
        ...(field === "deviceId" ? { fromLabel: machineLabel(from), toLabel: machineLabel(to) } : {}),
      });
    }
  }
  const beforeArch = stamped.resolvedArchitectDeviceId ?? null;
  const afterArch = live.resolvedArchitect?.deviceId ?? null;
  if (beforeArch && afterArch && beforeArch !== afterArch) {
    changes.push({
      kind: "target",
      scope: "architect",
      field: "deviceId",
      from: beforeArch,
      to: afterArch,
      fromLabel: machineLabel(beforeArch),
      toLabel: machineLabel(afterArch),
    });
  }
  return changes;
}

function stampLaunchPlanAction(action: ProposedLaunchPlanAction, res: LaunchPlanResolutionOk): ProposedLaunchPlanAction {
  return {
    ...action,
    ...(res.threadId ? { threadId: res.threadId } : {}),
    resolvedRepoId: res.resolvedRepoId,
    resolvedThreadPinnedRepoId: res.pinnedRepoId,
    resolvedArchitectSkills: res.architectSkills,
    resolvedLegSkills: res.legSkillsByLegId,
    resolvedPlanSummary: res.legSummaries,
    resolvedArchitectDeviceId: res.resolvedArchitect?.deviceId ?? null,
    planTargetToken: res.planTargetToken,
    fromExternalRoute: res.fromExternalRoute,
  };
}

/** Validates and stamps resolved target/skill/token metadata onto a `launch_plan` action at suggestion persist time. */
export function prepareLaunchPlanSuggestion(
  ledger: Ledger,
  role: ResidentRoleRow,
  rawAction: ProposedLaunchPlanAction,
): { ok: true; stamped: ProposedLaunchPlanAction; resolvedRepoId: string; threadId: string | null } | { ok: false; reason: string } {
  const action = stripServerStampedLaunchPlanFields(rawAction);
  const res = resolveLaunchPlanTarget(ledger, role, action, { requireOnlineAndCapacity: false });
  if (!res.ok) {
    return { ok: false, reason: res.reason };
  }
  return {
    ok: true,
    stamped: stampLaunchPlanAction(action, res),
    resolvedRepoId: res.resolvedRepoId,
    threadId: res.threadId,
  };
}

/**
 * UX-3b: Owner-explicit re-stamp of server-stamped fields ONLY (targets, skill versions, token)
 * against live state. Model-authored fields (prompts, scopes, topology) are preserved verbatim.
 * Prefers the previously stamped machines; when one is offline or full, re-picks among live machines.
 * Never dispatches.
 */
export function restampLaunchPlanAction(
  ledger: Ledger,
  role: ResidentRoleRow,
  stored: ProposedLaunchPlanAction,
  isDeviceOnline?: (deviceId: string) => boolean,
):
  | { ok: true; stamped: ProposedLaunchPlanAction; changes: LaunchPlanChange[] }
  | { ok: false; code: LaunchPlanErrorCode; reason: string } {
  const drift = detectLaunchPlanSkillDrift(ledger, role, stored);
  const base = stripServerStampedLaunchPlanFields(stored);
  const resolveWith = (preferred: boolean) =>
    resolveLaunchPlanTarget(ledger, role, base, {
      requireOnlineAndCapacity: true,
      checkDeps: true,
      ...(isDeviceOnline ? { isDeviceOnline } : {}),
      ...(preferred ? { preferredTargets: preferredTargetsFromStamped(stored) } : {}),
    });
  let live = resolveWith(true);
  if (!live.ok && (live.code === "machine_offline" || live.code === "capacity_exceeded")) {
    live = resolveWith(false);
  }
  if (!live.ok) return { ok: false, code: live.code, reason: live.reason };
  const changes = [...(drift.drifted ? drift.changes : []), ...diffLaunchPlanTargets(ledger, stored, live)];
  return { ok: true, stamped: stampLaunchPlanAction(base, live), changes };
}

/** Live status snapshot for Control Plane & Role approval cards (ADR-0027 Stage 4). */
export function inspectLaunchPlanSuggestion(
  ledger: Ledger,
  role: ResidentRoleRow,
  action: ProposedLaunchPlanAction,
  isDeviceOnline?: (deviceId: string) => boolean,
): LaunchPlanLiveStatus {
  const baseLegs = action.resolvedPlanSummary ?? [];
  const baseArchSkills = action.resolvedArchitectSkills ?? [];
  const baseMeta = {
    planTargetToken: action.planTargetToken ?? null,
    sourceCommitteeId: action.sourceCommitteeId ?? null,
    fromExternalRoute: Boolean(action.fromExternalRoute),
    legs: baseLegs,
    architectSkills: baseArchSkills,
  };

  const drift = detectLaunchPlanSkillDrift(ledger, role, action);
  if (drift.drifted) {
    return { ...baseMeta, ready: false, code: "skill_changed", reason: drift.reason, changes: drift.changes };
  }

  const live = resolveLaunchPlanTarget(ledger, role, action, {
    requireOnlineAndCapacity: true,
    checkDeps: true,
    ...(isDeviceOnline ? { isDeviceOnline } : {}),
    preferredTargets: preferredTargetsFromStamped(action),
  });
  if (!live.ok) {
    return { ...baseMeta, ready: false, code: live.code, reason: live.reason };
  }
  if (!action.planTargetToken || live.planTargetToken !== action.planTargetToken) {
    return {
      ...baseMeta,
      ready: false,
      code: "plan_target_changed",
      reason: "施工目标、固定仓库或编队配置已发生变化，请刷新或重新生成建议。",
      changes: diffLaunchPlanTargets(ledger, action, live),
    };
  }

  const activeRoleWorkers =
    role.maxConcurrentWorkers !== null ? ledger.workers.activeCountForRole(role.roleId) : 0;
  const guard = evaluateRoleFanoutGuard({
    origin: "launch_plan_accept",
    action: "launch_plan",
    role,
    topology: action.topology,
    incomingCount: action.legs.length,
    activeRoleWorkers,
  });
  if (!guard.allowed) {
    return {
      ...baseMeta,
      ready: false,
      code: guard.code === "role_concurrency_exceeded" ? "role_concurrency_exceeded" : "invalid_plan",
      reason: guard.reason,
    };
  }

  return {
    ready: true,
    code: null,
    reason: null,
    planTargetToken: live.planTargetToken,
    sourceCommitteeId: action.sourceCommitteeId ?? null,
    fromExternalRoute: live.fromExternalRoute,
    legs: live.legSummaries,
    architectSkills: live.architectSkills,
  };
}

/**
 * Atomic fail-closed acceptance of a `launch_plan` Role suggestion (ADR-0027 §5.2 & §5.4).
 * Verifies every invariant BEFORE calling `dispatchPlan` so a failure leaves zero partial
 * dispatches and zero offline-queued commands.
 */
export async function executeLaunchPlanSuggestionAccept(args: {
  ledger: Ledger;
  role: ResidentRoleRow;
  suggestionId: string;
  suggestionCreatedAt?: number;
  action: ProposedLaunchPlanAction;
  requestId: string;
  requestedTargetToken?: string;
  isDeviceOnline?: (deviceId: string) => boolean;
  dispatchPlan?: (input: DispatchPlanInput, session?: string) => Promise<DispatchPlanOutcome>;
}): Promise<DispatchPlanOutcome> {
  const {
    ledger,
    role,
    suggestionId,
    suggestionCreatedAt,
    action,
    requestId,
    requestedTargetToken,
    isDeviceOnline,
    dispatchPlan,
  } = args;
  if (!dispatchPlan) {
    throw new WorkspaceError("dispatch_unavailable", 503);
  }
  if (!action.planTargetToken) {
    throw new WorkspaceError("plan_target_changed", 409, { message: "建议缺少目标绑定令牌（planTargetToken）。" });
  }
  if (!requestedTargetToken || requestedTargetToken !== action.planTargetToken) {
    throw new WorkspaceError("plan_target_changed", 409, {
      message: "客户端提交的 planTargetToken 与建议记录不一致，请刷新页面后确认。",
    });
  }

  // 1. Check skill hash drift explicitly before online/capacity/token checks so callers see `skill_changed`.
  const drift = detectLaunchPlanSkillDrift(ledger, role, action);
  if (drift.drifted) {
    throw new WorkspaceError("skill_changed", 409, { message: drift.reason, changes: drift.changes });
  }

  // 2. Single authoritative live pre-flight: dependencies, inScope, machines online, capacity, and token recomputation.
  const live = resolveLaunchPlanTarget(ledger, role, action, {
    requireOnlineAndCapacity: true,
    checkDeps: true,
    ...(isDeviceOnline ? { isDeviceOnline } : {}),
    preferredTargets: preferredTargetsFromStamped(action),
  });
  if (!live.ok) {
    throw new WorkspaceError(live.code, 409, {
      message: live.reason,
      ...(live.blocking ? { blocking: live.blocking } : {}),
    });
  }
  if (live.planTargetToken !== action.planTargetToken) {
    throw new WorkspaceError("plan_target_changed", 409, {
      message: "施工目标、Thread 固定仓库或编队绑定已发生变化，请刷新确认后再批准。",
      changes: diffLaunchPlanTargets(ledger, action, live),
    });
  }

  // 3. Role fan-out brake (`maxConcurrentWorkers`, role status).
  const activeRoleWorkers =
    role.maxConcurrentWorkers !== null ? ledger.workers.activeCountForRole(role.roleId) : 0;
  const guard = evaluateRoleFanoutGuard({
    origin: "launch_plan_accept",
    action: "launch_plan",
    role,
    topology: action.topology,
    incomingCount: action.legs.length,
    activeRoleWorkers,
  });
  if (!guard.allowed) {
    throw new WorkspaceError(guard.code, 409, { message: guard.reason });
  }

  // 4. Lock each leg to its verified target (`deviceId`, `agent`) and wrap quoted findings (§5.4).
  const summaryByLegId = new Map(live.legSummaries.map((s) => [s.legId, s]));
  const legsWithHandoff = action.legs.map((leg) => {
    const resolvedLeg = summaryByLegId.get(leg.legId);
    const quotes = live.findingsByLegId[leg.legId] ?? [];
    let prompt = leg.prompt;
    if (quotes.length > 0) {
      const quoteBody = quotes
        .map((q) => `- [${q.ref}] (${q.finding.severity}) ${q.finding.title}\n  ${q.finding.detail}`)
        .join("\n");
      const wrapped = wrapPeerAgentMessage({
        kind: "handoff",
        fromLabel: action.sourceCommitteeId
          ? `committee ${action.sourceCommitteeId}`
          : `diagnosis (${quotes.map((q) => q.memberId).join(", ")})`,
        body: `本分片需解决以下前序会诊发现：\n${quoteBody}`,
      });
      prompt = `${wrapped}\n\n${leg.prompt}`;
    }
    return {
      ...leg,
      prompt,
      ...(resolvedLeg ? { agent: resolvedLeg.agent, machineHint: resolvedLeg.deviceId } : {}),
    };
  });

  // 5. Execute via `dispatchPlan` with owner provenance `user:web:<reqId>` and per-generation suggestion cmdId.
  const cmdId =
    suggestionCreatedAt !== undefined
      ? `suggest:${suggestionId}:${suggestionCreatedAt}`
      : `suggest:${suggestionId}`;
  const outcome = await dispatchPlan({
    topology: action.topology,
    repoRef: live.resolvedRepoId,
    ...(live.threadId ? { threadId: live.threadId } : {}),
    ...(!live.threadId && action.newTitle ? { newTitle: action.newTitle } : {}),
    ...(action.goal ? { goal: action.goal } : {}),
    ...(action.architectPrompt ? { architectPrompt: action.architectPrompt } : {}),
    ...(live.resolvedArchitectProfile
      ? { architectProfile: live.resolvedArchitectProfile }
      : action.architectProfile
        ? { architectProfile: action.architectProfile }
        : {}),
    ...(live.resolvedArchitect
      ? {
          architectMachineHint: live.resolvedArchitect.deviceId,
          architectAgent: live.resolvedArchitect.agent,
        }
      : {}),
    ...(action.architectSkillSlugs ? { architectSkillSlugs: action.architectSkillSlugs } : {}),
    legs: legsWithHandoff,
    ...(action.verifyCommands ? { verifyCommands: action.verifyCommands } : {}),
    ...(action.keepBranchName ? { keepBranchName: action.keepBranchName } : {}),
    ownerRoleId: role.roleId,
    fromRoleSession: true,
    provenance: `user:web:${requestId}`,
    cmdId,
    createdFromMsg: null,
  });

  if (outcome.kind === "refused") {
    throw new WorkspaceError(outcome.error ?? "dispatch_refused", 409, {
      message: outcome.reason,
      ...(outcome.blocking ? { blocking: outcome.blocking } : {}),
    });
  }
  return outcome;
}
