// ADR-0027 Stage 3 (§5.2–§5.4): Pure target resolution, finding-reference validation,
// machine capacity pre-flight, and SHA-256 `planTargetToken` computation for `launch_plan`.
import { createHash } from "node:crypto";
import {
  ADDRESSES_FINDING_REF_RE,
  detectInScopeOverlaps,
  isSafeOttoBranchName,
  MAX_PARALLEL_LEGS,
  MAX_RACE_LEGS,
  type FanoutFinding,
  type ProposedLaunchPlanAction,
  type ResolvedLaunchPlanLegSummary,
  type SkillVersionRef,
} from "@isaac2ingrid/protocol";
import { checkThreadWriteBlocked, type BlockingDepSummary } from "./dispatch-dep-gate.ts";
import { resolveDispatchSkills } from "./dispatch-skills.ts";
import type { Ledger, ResidentRoleRow } from "./ledger.ts";
import { resolveStartWorkerRepoTarget, roleCoversRepo } from "./role-templates.ts";

export type LaunchPlanErrorCode =
  | "invalid_plan"
  | "committee_not_found"
  | "committee_not_completed"
  | "committee_thread_mismatch"
  | "committee_repo_mismatch"
  | "finding_not_found"
  | "thread_not_found"
  | "thread_archived"
  | "thread_owner_mismatch"
  | "repo_out_of_scope"
  | "repo_not_found"
  | "scope_overlap"
  | "skill_invalid"
  | "skill_changed"
  | "machine_offline"
  | "capacity_exceeded"
  | "blocked_by_dependencies"
  | "role_concurrency_exceeded"
  | "plan_target_changed";

export interface ResolvedFindingQuote {
  ref: string;
  artifactId: string;
  index: number;
  memberId: string;
  committeeId: string | null;
  finding: FanoutFinding;
}

export interface ResolvedArchitectTarget {
  deviceId: string;
  repoId: string;
  agent: string;
  profileId: string | null;
}

export interface LaunchPlanResolutionOk {
  ok: true;
  threadId: string | null;
  pinnedRepoId: string | null;
  resolvedRepoId: string;
  resolvedArchitectProfile: string | null;
  resolvedArchitect: ResolvedArchitectTarget | null;
  fromExternalRoute: boolean;
  architectSkills: SkillVersionRef[];
  legSkillsByLegId: Record<string, SkillVersionRef[]>;
  legSummaries: ResolvedLaunchPlanLegSummary[];
  findingsByLegId: Record<string, ResolvedFindingQuote[]>;
  planTargetToken: string;
}

export interface LaunchPlanResolutionErr {
  ok: false;
  code: LaunchPlanErrorCode;
  reason: string;
  blocking?: BlockingDepSummary[];
}

export type LaunchPlanResolution = LaunchPlanResolutionOk | LaunchPlanResolutionErr;

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Stamped per-leg / architect machines preferred over load-based selection (UX-2). */
export interface PreferredLaunchPlanTargets {
  byLegId?: Record<string, string>;
  architectDeviceId?: string | null;
}

/** Extracts stamped (Owner-visible) machines from a previously prepared `launch_plan` action. */
export function preferredTargetsFromStamped(action: ProposedLaunchPlanAction): PreferredLaunchPlanTargets | undefined {
  const legs = action.resolvedPlanSummary ?? [];
  if (legs.length === 0 && !action.resolvedArchitectDeviceId) return undefined;
  return {
    byLegId: Object.fromEntries(legs.map((l) => [l.legId, l.deviceId])),
    architectDeviceId: action.resolvedArchitectDeviceId ?? null,
  };
}

/** Strips server-stamped metadata so model/tool input can never forge `fromExternalRoute` or `planTargetToken`. */
export function stripServerStampedLaunchPlanFields(action: ProposedLaunchPlanAction): ProposedLaunchPlanAction {
  const {
    resolvedRepoId: _r,
    resolvedThreadPinnedRepoId: _p,
    resolvedArchitectSkills: _as,
    resolvedLegSkills: _ls,
    resolvedPlanSummary: _ps,
    resolvedArchitectDeviceId: _ad,
    planTargetToken: _tok,
    fromExternalRoute: _ext,
    ...clean
  } = action;
  return clean;
}

function resolveFindingRef(
  ledger: Ledger,
  ref: string,
  expectedThreadId: string | null,
  expectedCommitteeId: string | null,
): { ok: true; quote: ResolvedFindingQuote; fromExternalRoute: boolean } | { ok: false; code: LaunchPlanErrorCode; reason: string } {
  if (!ADDRESSES_FINDING_REF_RE.test(ref)) {
    return { ok: false, code: "finding_not_found", reason: `发现引用格式非法：${ref}（需为 <artifactId>#<index>）` };
  }
  const hashIdx = ref.lastIndexOf("#");
  const artifactId = ref.slice(0, hashIdx);
  const index = Number(ref.slice(hashIdx + 1));
  const art = ledger.artifacts.get(artifactId);
  if (!art || art.kind !== "diagnosis") {
    return { ok: false, code: "finding_not_found", reason: `引用的诊断发现制品 ${artifactId} 不存在。` };
  }
  if (expectedThreadId && art.threadId !== expectedThreadId) {
    return { ok: false, code: "finding_not_found", reason: `引用的诊断制品 ${artifactId} 不属于当前 Thread（${expectedThreadId}）。` };
  }
  const artCommitteeId = typeof art.metadata?.committeeId === "string" ? art.metadata.committeeId : null;
  if (expectedCommitteeId && artCommitteeId !== expectedCommitteeId) {
    return { ok: false, code: "finding_not_found", reason: `引用的诊断制品 ${artifactId} 不属于会诊 ${expectedCommitteeId}。` };
  }
  let fromExternalRoute = false;
  if (artCommitteeId) {
    const srcCmt = ledger.committees.get(artCommitteeId);
    if (srcCmt) {
      if (srcCmt.status !== "completed" || (srcCmt.phase && srcCmt.phase !== "completed") || ledger.isThreadTakenOver(srcCmt.threadId)) {
        return {
          ok: false,
          code: "committee_not_completed",
          reason: `引用的诊断制品 ${artifactId} 来自未完成或已取消会诊 ${artCommitteeId}（当前状态：${srcCmt.status}）。`,
        };
      }
      if (srcCmt.provenance?.startsWith("route:")) {
        fromExternalRoute = true;
      }
    }
  }
  let findings: FanoutFinding[] = [];
  try {
    const parsed = JSON.parse(art.content) as { findings?: unknown };
    if (Array.isArray(parsed?.findings)) {
      findings = parsed.findings.filter(
        (f): f is FanoutFinding =>
          f !== null &&
          typeof f === "object" &&
          typeof (f as FanoutFinding).title === "string" &&
          typeof (f as FanoutFinding).severity === "string" &&
          typeof (f as FanoutFinding).detail === "string",
      );
    }
  } catch {
    findings = [];
  }
  if (!Number.isInteger(index) || index < 0 || index >= findings.length) {
    return { ok: false, code: "finding_not_found", reason: `引用的发现条目 ${ref} 越界（共 ${findings.length} 条）。` };
  }
  const memberId = typeof art.metadata?.memberId === "string" ? art.metadata.memberId : (art.workerId ?? "member");
  return {
    ok: true,
    fromExternalRoute,
    quote: { ref, artifactId, index, memberId, committeeId: artCommitteeId, finding: findings[index]! },
  };
}

export function resolveLaunchPlanTarget(
  ledger: Ledger,
  role: ResidentRoleRow,
  action: ProposedLaunchPlanAction,
  opts: {
    requireOnlineAndCapacity: boolean;
    checkDeps?: boolean;
    isDeviceOnline?: (deviceId: string) => boolean;
    /**
     * UX-2: Owner-visible machines already stamped on the approval card. When the stamped machine
     * still hosts the repo/agent it is reused verbatim (no load-based reshuffle); if it is offline
     * the resolution fails with an explicit `machine_offline` instead of silently re-targeting.
     */
    preferredTargets?: PreferredLaunchPlanTargets;
  },
): LaunchPlanResolution {
  const isOnline = (deviceId: string): boolean => {
    const m = ledger.machines.get(deviceId);
    if (!m) return false;
    return opts.isDeviceOnline ? opts.isDeviceOnline(deviceId) && m.online : m.online;
  };

  let effectiveThreadId = action.threadId?.trim() || null;
  let fromExternalRoute = Boolean(action.fromExternalRoute);
  let committeeRepoIds: Set<string> | null = null;

  if (action.sourceCommitteeId) {
    const cmt = ledger.committees.get(action.sourceCommitteeId);
    if (!cmt) {
      return { ok: false, code: "committee_not_found", reason: `来源会诊 ${action.sourceCommitteeId} 不存在。` };
    }
    if (cmt.status !== "completed" || (cmt.phase && cmt.phase !== "completed") || ledger.isThreadTakenOver(cmt.threadId)) {
      return {
        ok: false,
        code: "committee_not_completed",
        reason: `来源会诊 ${action.sourceCommitteeId} 尚未完成（当前状态：${cmt.status}），禁止基于未完成会诊起草施工方案。`,
      };
    }
    if (effectiveThreadId && effectiveThreadId !== cmt.threadId) {
      return {
        ok: false,
        code: "committee_thread_mismatch",
        reason: `建议目标 Thread（${effectiveThreadId}）与来源会诊所在 Thread（${cmt.threadId}）不一致。`,
      };
    }
    effectiveThreadId = cmt.threadId;
    if (cmt.provenance?.startsWith("route:")) {
      fromExternalRoute = true;
    }
    committeeRepoIds = new Set<string>();
    if (cmt.repoId) committeeRepoIds.add(cmt.repoId);
    for (const mem of cmt.members) {
      if (mem.repoId) committeeRepoIds.add(mem.repoId);
    }
    for (const wid of cmt.memberWorkerIds) {
      const w = ledger.workers.get(wid);
      if (w?.repoId) committeeRepoIds.add(w.repoId);
    }
  }

  if (!effectiveThreadId && !action.newTitle?.trim()) {
    return { ok: false, code: "invalid_plan", reason: "launch_plan 必须指定 threadId 或 newTitle 之一。" };
  }

  let pinnedRepoId: string | null = null;
  if (effectiveThreadId) {
    const thread = ledger.threads.get(effectiveThreadId);
    if (!thread) {
      return { ok: false, code: "thread_not_found", reason: `目标 Thread ${effectiveThreadId} 不存在。` };
    }
    if (thread.archived || thread.archiving) {
      return { ok: false, code: "thread_archived", reason: `目标 Thread ${effectiveThreadId} 已归档或正在归档清理中。` };
    }
    if (thread.ownerRoleId && thread.ownerRoleId !== role.roleId) {
      const other = ledger.roles.get(thread.ownerRoleId);
      if (other && other.status !== "archived") {
        return {
          ok: false,
          code: "thread_owner_mismatch",
          reason: `目标 Thread ${effectiveThreadId} 归属其他活跃岗位（${other.roleId}）。`,
        };
      }
    }
    // Check existing thread repos against Role scope (prevents selected_repos Role from hijacking unrelated Home threads).
    const existingThreadRepos = new Set<string>(ledger.threads.repoIds(thread.threadId));
    if (thread.pinnedRepoId) existingThreadRepos.add(thread.pinnedRepoId);
    for (const rid of existingThreadRepos) {
      if (!roleCoversRepo(role, rid)) {
        return {
          ok: false,
          code: "repo_out_of_scope",
          reason: `目标 Thread ${effectiveThreadId} 关联仓库 ${rid} 超出岗位「${role.name}」授权作用域。`,
        };
      }
    }
    pinnedRepoId = thread.pinnedRepoId ?? null;
    if (opts.checkDeps) {
      const depGate = checkThreadWriteBlocked(ledger, thread.threadId);
      if (depGate.blocked) {
        return {
          ok: false,
          code: "blocked_by_dependencies",
          reason: depGate.reason,
          blocking: depGate.blocking,
        };
      }
    }
  }

  if (action.keepBranchName !== undefined && !isSafeOttoBranchName(action.keepBranchName)) {
    return { ok: false, code: "invalid_plan", reason: "keepBranchName 必须以 otto/ 开头且为合法安全分支名。" };
  }

  // Topology structural bounds & unique legId
  if (action.topology === "race") {
    if (action.legs.length < 2 || action.legs.length > MAX_RACE_LEGS) {
      return { ok: false, code: "invalid_plan", reason: `race 拓扑需要 2–${MAX_RACE_LEGS} 个分片。` };
    }
  } else if (action.topology === "split") {
    if (action.legs.length < 2 || action.legs.length > MAX_PARALLEL_LEGS) {
      return { ok: false, code: "invalid_plan", reason: `split 拓扑需要 2–${MAX_PARALLEL_LEGS} 个分片。` };
    }
  } else {
    if (!action.architectPrompt?.trim()) {
      return { ok: false, code: "invalid_plan", reason: "pipeline 拓扑必须提供 architectPrompt。" };
    }
    if (action.legs.length < 1 || action.legs.length > MAX_PARALLEL_LEGS) {
      return { ok: false, code: "invalid_plan", reason: `pipeline 拓扑需要 1–${MAX_PARALLEL_LEGS} 个施工分片。` };
    }
  }

  const seenLegIds = new Set<string>();
  for (const leg of action.legs) {
    if (seenLegIds.has(leg.legId)) {
      return { ok: false, code: "invalid_plan", reason: `分片标识 legId '${leg.legId}' 重复。` };
    }
    seenLegIds.add(leg.legId);
  }

  // Match parallel-groups.ts:800: BOTH `split` AND multi-leg `pipeline` require non-empty disjoint inScope.
  if (action.topology === "split" || (action.topology === "pipeline" && action.legs.length > 1)) {
    const missing = action.legs.find((l) => !l.contract?.inScope || l.contract.inScope.length === 0);
    if (missing) {
      return {
        ok: false,
        code: "invalid_plan",
        reason: `${action.topology} 多路分片「${missing.legId}」必须声明非空的 contract.inScope。`,
      };
    }
  }
  if (action.topology === "split" || action.topology === "pipeline") {
    const scopedLegs = action.legs
      .filter((l) => l.contract?.inScope && l.contract.inScope.length > 0)
      .map((l) => ({ legId: l.legId, inScope: l.contract!.inScope! }));
    const conflicts = detectInScopeOverlaps(scopedLegs);
    if (conflicts.length > 0) {
      const c = conflicts[0]!;
      return {
        ok: false,
        code: "scope_overlap",
        reason: `分片「${c.legA}」(${c.scopeA}) 与「${c.legB}」(${c.scopeB}) 的 inScope 存在重叠。`,
      };
    }
  }

  // Role repo scope & committee repo membership
  const repoTarget = resolveStartWorkerRepoTarget(ledger, role, action.repoRef);
  if (!repoTarget.ok) {
    return {
      ok: false,
      code: "repo_out_of_scope",
      reason: `目标仓库「${action.repoRef}」不在岗位「${role.name}」授权作用域内。`,
    };
  }
  const effectiveRepoRef = repoTarget.dispatchRepoRef || action.repoRef;
  const rawRepoMatches = ledger.repos.machinesHaving(effectiveRepoRef);
  if (rawRepoMatches.length === 0) {
    return { ok: false, code: "repo_not_found", reason: `没有机器登记过仓库「${action.repoRef}」。` };
  }
  // SOL-S10: Disambiguate same-basename repos across machines up front so preview and execution
  // always resolve every leg and architect against the exact same single `resolvedRepoId`.
  const distinctRepoIds = [...new Set(rawRepoMatches.map((r) => r.repoId))];
  let resolvedRepoId: string;
  if (repoTarget.checkRepoId && distinctRepoIds.includes(repoTarget.checkRepoId)) {
    resolvedRepoId = repoTarget.checkRepoId;
  } else if (distinctRepoIds.length === 1) {
    resolvedRepoId = distinctRepoIds[0]!;
  } else if (distinctRepoIds.includes(effectiveRepoRef)) {
    resolvedRepoId = effectiveRepoRef;
  } else {
    return {
      ok: false,
      code: "invalid_plan",
      reason: `目标仓库名「${action.repoRef}」对应多个不同 repoId（${distinctRepoIds.join(", ")}），请使用精确 repoId 指定唯一目标仓库。`,
    };
  }
  const repoMatches = rawRepoMatches.filter((r) => r.repoId === resolvedRepoId);
  const exactRepoRef = resolvedRepoId;

  if (committeeRepoIds && !committeeRepoIds.has(resolvedRepoId)) {
    return {
      ok: false,
      code: "committee_repo_mismatch",
      reason: `施工目标仓库 ${resolvedRepoId} 不在来源会诊 ${action.sourceCommitteeId} 的成员仓库集合内（${[...committeeRepoIds].join(", ")}）。`,
    };
  }

  // Validate findings references on all legs (and propagate external-route provenance even without sourceCommitteeId).
  const findingsByLegId: Record<string, ResolvedFindingQuote[]> = {};
  for (const leg of action.legs) {
    const refs = leg.addressesFindings ?? [];
    if (refs.length === 0) continue;
    if (!effectiveThreadId) {
      return {
        ok: false,
        code: "finding_not_found",
        reason: `分片「${leg.legId}」引用了诊断发现，但建议未绑定到所属 Thread。`,
      };
    }
    const quotes: ResolvedFindingQuote[] = [];
    for (const ref of refs) {
      const resolved = resolveFindingRef(ledger, ref, effectiveThreadId, action.sourceCommitteeId ?? null);
      if (!resolved.ok) {
        return { ok: false, code: resolved.code, reason: resolved.reason };
      }
      if (resolved.fromExternalRoute) fromExternalRoute = true;
      quotes.push(resolved.quote);
    }
    findingsByLegId[leg.legId] = quotes;
  }

  // Resolve skills for architect (if pipeline) and each leg
  let architectSkills: SkillVersionRef[] = [];
  if (action.topology === "pipeline") {
    const archSk = resolveDispatchSkills(ledger, {
      purpose: "architect",
      roleId: role.roleId,
      fromRoleSession: true,
      explicitSlugs: action.architectSkillSlugs,
    });
    if (!archSk.ok) {
      return { ok: false, code: "skill_invalid", reason: `蓝图阶段托管技能校验失败：${archSk.reason}` };
    }
    architectSkills = archSk.resolved.refs;
  }

  const legSkillsByLegId: Record<string, SkillVersionRef[]> = {};
  const legSummaries: ResolvedLaunchPlanLegSummary[] = [];
  const incomingByDevice = new Map<string, number>();

  const freeSlotsFor = (devId: string): number => {
    const m = ledger.machines.get(devId);
    if (!m) return 0;
    const running = ledger.machines.runningCount(devId);
    const allocated = incomingByDevice.get(devId) ?? 0;
    return m.maxWorkers - running - allocated;
  };

  // Pipeline architect resolution (SOL-M7: resolve exact {deviceId, repoId, agent, profileId}
  // and bind into planTargetToken so execution always hits the exact approved architect target).
  let resolvedArchitectProfile: string | null = null;
  let resolvedArchitect: ResolvedArchitectTarget | null = null;
  if (action.topology === "pipeline") {
    const effectiveArchProfile =
      action.architectProfile ?? (ledger.profiles.get("architect") ? "architect" : undefined);
    if (effectiveArchProfile) {
      const archRes = ledger.profiles.resolveForDispatch({
        profileId: effectiveArchProfile,
        repoRef: exactRepoRef,
        requestedMode: "readonly",
      });
      if (!archRes.ok) {
        return { ok: false, code: "invalid_plan", reason: `蓝图画像解析失败：${archRes.reason}` };
      }
      if (opts.requireOnlineAndCapacity && !isOnline(archRes.deviceId)) {
        return { ok: false, code: "machine_offline", reason: `蓝图画像「${effectiveArchProfile}」所在机器当前离线。` };
      }
      resolvedArchitectProfile = archRes.profile.profileId;
      resolvedArchitect = {
        deviceId: archRes.deviceId,
        repoId: archRes.repoId,
        agent: archRes.agent,
        profileId: archRes.profile.profileId,
      };
      if (opts.requireOnlineAndCapacity) {
        const archMachine = ledger.machines.get(archRes.deviceId);
        if (archMachine && ledger.machines.runningCount(archRes.deviceId) + 1 > archMachine.maxWorkers) {
          return {
            ok: false,
            code: "capacity_exceeded",
            reason: `蓝图机器「${archMachine.name}」已达容量上限 ${archMachine.maxWorkers}（capacity_exceeded）。`,
          };
        }
      }
    } else {
      const archCandidates = repoMatches
        .map((rm) => ({ rm, m: ledger.machines.get(rm.deviceId) }))
        .filter((x): x is { rm: (typeof repoMatches)[number]; m: NonNullable<ReturnType<Ledger["machines"]["get"]>> } => Boolean(x.m));
      const archOnline = archCandidates.filter(({ m }) => isOnline(m.deviceId));
      const preferredArchId = opts.preferredTargets?.architectDeviceId ?? null;
      const preferredArch = preferredArchId ? archCandidates.find(({ m }) => m.deviceId === preferredArchId) : undefined;
      if (preferredArch && opts.requireOnlineAndCapacity && !isOnline(preferredArch.m.deviceId)) {
        return {
          ok: false,
          code: "machine_offline",
          reason: `蓝图阶段已批准的目标机器「${preferredArch.m.name}」当前离线。`,
        };
      }
      if (opts.requireOnlineAndCapacity && archOnline.length === 0) {
        return { ok: false, code: "machine_offline", reason: `目标仓库「${action.repoRef}」当前没有在线机器可执行蓝图阶段。` };
      }
      const archPool = [...(archOnline.length > 0 ? archOnline : archCandidates)].sort(
        (a, b) => freeSlotsFor(b.m.deviceId) - freeSlotsFor(a.m.deviceId) || a.m.deviceId.localeCompare(b.m.deviceId),
      );
      const pickedArch = preferredArch ?? archPool[0];
      if (!pickedArch) {
        return { ok: false, code: "repo_not_found", reason: `目标仓库「${action.repoRef}」没有可执行蓝图阶段的机器。` };
      }
      const archAgent = pickedArch.m.agents.includes("pi") ? "pi" : (pickedArch.m.agents[0] ?? "pi");
      resolvedArchitect = {
        deviceId: pickedArch.m.deviceId,
        repoId: pickedArch.rm.repoId,
        agent: archAgent,
        profileId: null,
      };
      if (opts.requireOnlineAndCapacity && ledger.machines.runningCount(pickedArch.m.deviceId) + 1 > pickedArch.m.maxWorkers) {
        return { ok: false, code: "capacity_exceeded", reason: `目标仓库「${action.repoRef}」所有在线机器均已满载，无法启动蓝图阶段。` };
      }
    }
  }

  for (const leg of action.legs) {
    const skRes = resolveDispatchSkills(ledger, {
      purpose: "leg",
      roleId: role.roleId,
      fromRoleSession: true,
      explicitSlugs: leg.skillSlugs,
    });
    if (!skRes.ok) {
      return { ok: false, code: "skill_invalid", reason: `分片「${leg.legId}」托管技能校验失败：${skRes.reason}` };
    }
    legSkillsByLegId[leg.legId] = skRes.resolved.refs;

    let deviceId: string;
    let machineName: string;
    let legRepoId: string;
    let agent: string;
    let profileId: string | null = null;

    if (leg.profile) {
      const res = ledger.profiles.resolveForDispatch({
        profileId: leg.profile,
        repoRef: exactRepoRef,
        requestedMode: "write",
        ...(leg.machineHint ? { machineHint: leg.machineHint } : {}),
      });
      if (!res.ok) {
        return { ok: false, code: "invalid_plan", reason: `分片「${leg.legId}」画像解析失败：${res.reason}` };
      }
      if (res.mode !== "write") {
        return { ok: false, code: "invalid_plan", reason: `分片「${leg.legId}」画像「${leg.profile}」锁定只读，不可用于写分片。` };
      }
      if (opts.requireOnlineAndCapacity && !isOnline(res.deviceId)) {
        return { ok: false, code: "machine_offline", reason: `分片「${leg.legId}」画像「${leg.profile}」所在机器当前离线。` };
      }
      deviceId = res.deviceId;
      machineName = res.machineName;
      legRepoId = res.repoId;
      agent = res.agent;
      profileId = res.profile.profileId;
    } else {
      const hint = leg.machineHint?.trim().toLowerCase();
      const candidates = repoMatches
        .map((rm) => ({ rm, m: ledger.machines.get(rm.deviceId) }))
        .filter((x): x is { rm: (typeof repoMatches)[number]; m: NonNullable<ReturnType<Ledger["machines"]["get"]>> } => Boolean(x.m))
        .filter(({ m }) => !hint || m.name.toLowerCase() === hint || m.deviceId.toLowerCase() === hint);
      if (candidates.length === 0) {
        return { ok: false, code: "repo_not_found", reason: `分片「${leg.legId}」未找到匹配的机器或仓库「${action.repoRef}」。` };
      }
      const onlineCandidates = candidates.filter(({ m }) => isOnline(m.deviceId));
      if (opts.requireOnlineAndCapacity && onlineCandidates.length === 0) {
        return { ok: false, code: "machine_offline", reason: `分片「${leg.legId}」目标仓库所在机器全部离线，拒绝排队。` };
      }
      const basePool = onlineCandidates.length > 0 ? onlineCandidates : candidates;
      const requestedAgent = leg.agent?.trim();
      const agentPool = requestedAgent ? basePool.filter(({ m }) => m.agents.includes(requestedAgent)) : basePool;
      if (requestedAgent && agentPool.length === 0) {
        return {
          ok: false,
          code: "invalid_plan",
          reason: `分片「${leg.legId}」未找到支持 agent「${requestedAgent}」的目标机器。`,
        };
      }
      // UX-2: Reuse the Owner-visible stamped machine whenever it still hosts the repo (and agent).
      const preferredDeviceId = opts.preferredTargets?.byLegId?.[leg.legId];
      const preferredCandidate = preferredDeviceId
        ? candidates.find(
            ({ m }) => m.deviceId === preferredDeviceId && (!requestedAgent || m.agents.includes(requestedAgent)),
          )
        : undefined;
      if (preferredCandidate && opts.requireOnlineAndCapacity && !isOnline(preferredCandidate.m.deviceId)) {
        return {
          ok: false,
          code: "machine_offline",
          reason: `分片「${leg.legId}」已批准的目标机器「${preferredCandidate.m.name}」当前离线。`,
        };
      }
      // Spread legs across multi-machine pools by sorting on remaining free slots descending, then deviceId.
      const sortedPool = [...agentPool].sort(
        (a, b) => freeSlotsFor(b.m.deviceId) - freeSlotsFor(a.m.deviceId) || a.m.deviceId.localeCompare(b.m.deviceId),
      );
      const matched = preferredCandidate ?? sortedPool[0]!;
      deviceId = matched.m.deviceId;
      machineName = matched.m.name;
      legRepoId = matched.rm.repoId;
      agent = requestedAgent ?? (matched.m.agents.includes("pi") ? "pi" : (matched.m.agents[0] ?? "pi"));
    }

    incomingByDevice.set(deviceId, (incomingByDevice.get(deviceId) ?? 0) + 1);
    legSummaries.push({
      legId: leg.legId,
      repoId: legRepoId,
      deviceId,
      machineName,
      agent,
      profileId,
      mode: "write",
      inScope: [...(leg.contract?.inScope ?? [])],
      doNotEdit: [...(leg.contract?.doNotEdit ?? [])],
      skillRefs: skRes.resolved.refs,
      addressesFindings: [...(leg.addressesFindings ?? [])],
    });
  }

  if (opts.requireOnlineAndCapacity) {
    for (const [devId, incoming] of incomingByDevice.entries()) {
      const machine = ledger.machines.get(devId);
      if (!machine || !isOnline(devId)) {
        return { ok: false, code: "machine_offline", reason: `目标机器 ${machine?.name ?? devId} 当前离线。` };
      }
      const running = ledger.machines.runningCount(devId);
      if (running + incoming > machine.maxWorkers) {
        return {
          ok: false,
          code: "capacity_exceeded",
          reason: `机器「${machine.name}」当前已有 ${running} 个运行中 Worker，拟新增 ${incoming} 个，超出容量上限 ${machine.maxWorkers}（capacity_exceeded）。`,
        };
      }
    }
  }

  const tokenPayload = {
    roleId: role.roleId,
    threadId: effectiveThreadId,
    pinnedRepoId,
    topology: action.topology,
    resolvedRepoId,
    architectProfile: resolvedArchitectProfile,
    architectTarget: resolvedArchitect,
    keepBranchName: action.keepBranchName ?? null,
    verifyCommands: action.verifyCommands ?? [],
    sourceCommitteeId: action.sourceCommitteeId ?? null,
    architectSkills,
    legs: legSummaries.map((l) => ({
      legId: l.legId,
      repoId: l.repoId,
      deviceId: l.deviceId,
      agent: l.agent,
      profileId: l.profileId ?? null,
      inScope: l.inScope,
      doNotEdit: l.doNotEdit,
      skillRefs: l.skillRefs,
      addressesFindings: l.addressesFindings,
    })),
  };
  const planTargetToken = `lpt_${sha256Hex(JSON.stringify(tokenPayload)).slice(0, 32)}`;

  return {
    ok: true,
    threadId: effectiveThreadId,
    pinnedRepoId,
    resolvedRepoId,
    resolvedArchitectProfile,
    resolvedArchitect,
    fromExternalRoute,
    architectSkills,
    legSkillsByLegId,
    legSummaries,
    findingsByLegId,
    planTargetToken,
  };
}
