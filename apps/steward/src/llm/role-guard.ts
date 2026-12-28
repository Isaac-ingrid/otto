// Resident Roles Stage 2 tool exposure filtering and preset/repo hard guards (ADR-0010 §5.2).
import type { Ledger, ResidentRoleRow, ThreadRow } from "../ledger.ts";
import { classifyFanoutOrigin, evaluateRoleFanoutGuard } from "../fanout-guards.ts";
import { resolveStartWorkerRepoTarget, roleCoversRepo } from "../role-templates.ts";
import { verifyRouteForRole } from "../roles-routing.ts";
import { resolveSessionRoleBinding } from "./role-brief.ts";

// Inspection has no general-purpose tools, even for an all-repos triage Role.
// Inputs are capabilities bound by the host. There are no model-controlled
// repository IDs, action payloads, urgency flags or arbitrary commands.
export const INSPECTION_TOOLS = ["read_watch_evidence", "read_approved_probe", "record_finding"] as const;
export function isToolPermittedInInspectionTurn(name: string, args: Record<string, unknown>) {
  return INSPECTION_TOOLS.some(tool => tool === name) && Object.keys(args).length === 0;
}

// Admission mints route:slack_<installationId>. The marker survives deletion
// of the route and must win even over a claimed user ref in a derived turn.
export function slackRestricted(run?: {
  operationId: string; provenance?: string; relaySource?: string | null;
} | null) {
  return Boolean(run && (run.operationId.startsWith("webhook:slack:") ||
    run.provenance?.startsWith("route:slack_") || run.relaySource?.startsWith("route:slack_")));
}

export const SLACK_BOUNDARY = "Slack · read-only triage. Continue in Otto Workspace / 仅限分诊，请回工作台操作。";

export const OBSERVER_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  "consult_role",
  "start_worker",
  "spawn_committee",
  "dispatch_plan",
  "send_to_worker",
  "interrupt_worker",
  "handoff_worker",
  "update_thread",
  "archive_thread",
  "create_pr_watch",
  "cancel_pr_watch",
  "notes_confirm",
  "notes_pin",
  "notes_remove",
  "create_routine",
  "suggest_routine",
  "set_followup",
  "cancel_schedule",
  "pause_schedule",
  "relay_to_thread",
  "project_create",
  "project_attach_thread",
  "thread_dep_add",
]);

export const TRIAGE_EVENT_BLOCKED_TOOLS: ReadonlySet<string> = new Set([
  "dispatch_plan",
  "send_to_worker",
  "interrupt_worker",
  "handoff_worker",
  "archive_thread",
  "create_pr_watch",
  "cancel_pr_watch",
  "notes_confirm",
  "notes_pin",
  "notes_remove",
  "create_routine",
  "suggest_routine",
  "set_followup",
  "cancel_schedule",
  "pause_schedule",
  "project_create",
  "project_attach_thread",
  "thread_dep_add",
]);

/** Tool names removed from model exposure for `session` (`conv.configure({ tools: { remove } })`). */
export function exposedToolRemovalNames(ledger: Ledger, session: string, tools: readonly { name: string }[] = []): ReadonlySet<string> {
  const remove = new Set<string>();
  if (ledger.runs.openRows(session).some(slackRestricted)) {
    for (const tool of tools) remove.add(tool.name);
  }
  const { boundThread, boundRole } = resolveSessionRoleBinding(ledger, session);

  if (session !== "1") {
    remove.add("delegate_to_role");
  }
  if (!boundRole || boundRole.status === "archived") {
    remove.add("suggest_role_action");
    remove.add("propose_playbook");
    remove.add("read_role_skill");
  } else {
    remove.add("thread_dep_add");
    // ADR-0015: when a Role has zero bound managed skills, `read_role_skill` is unconditionally
    // rejected by `enforceRoleToolBoundary` — hide its schema until a skill is bound.
    if (ledger.roleSkills.forRole(boundRole.roleId).length === 0) {
      remove.add("read_role_skill");
    }
  }
  if (!boundRole || boundRole.status === "archived" || boundThread !== null) {
    remove.add("handoff_to_role");
  }
  if (boundThread !== null) {
    remove.add("relay_to_thread");
    remove.add("project_create");
  }
  if (boundRole && boundRole.allowedToolPreset === "observer") {
    for (const toolName of OBSERVER_BLOCKED_TOOLS) {
      remove.add(toolName);
    }
  }
  return remove;
}

/** Strict whitelist for `route:<id>` webhook turns bypassing the generic `webhook:` wall (§5.3). */
export function isToolPermittedInRouteTurn(callName: string, args: Record<string, unknown>): boolean {
  if (
    callName === "situation" ||
    callName === "find_threads" ||
    callName === "get_thread" ||
    callName === "project_info" ||
    callName === "inspect_worker_checkpoint" ||
    callName === "list_repo_skills" ||
    callName === "read_role_skill" ||
    (callName === "list_profiles" && !args.seedDefaults) ||
    callName === "list_schedules" ||
    callName === "list_pr_watches" ||
    callName === "notes_list" ||
    callName === "notes_search" ||
    callName === "no_action" ||
    callName === "notify_user" ||
    callName === "ask_user" ||
    callName === "answer_worker" ||
    callName === "update_thread" ||
    callName === "suggest_role_action" ||
    callName === "handoff_to_role" ||
    callName === "relay_to_thread" ||
    callName === "spawn_committee" ||
    callName === "cancel_fanout"
  ) {
    return true;
  }
  if (callName === "start_worker") {
    return args.mode === "readonly";
  }
  if (callName === "notes_propose" || callName === "notes_commit") {
    const src = typeof args.source === "string" ? args.source : "";
    return (
      (args.layer === "role" || args.layer === "project") &&
      (src === "inferred" || src === "worker_reported")
    );
  }
  return false;
}

/** Strict whitelist for ADR-0013 §5.4 `draftOnly` committee-to-plan turns:
 *  ONLY readonly inspection, `suggest_role_action`, user communication, and readonly `start_worker`
 *  are permitted; `relay_to_thread`, `dispatch_plan`, write `start_worker`, and all mutating tools are blocked. */
export function isToolPermittedInDraftOnlyTurn(callName: string, args: Record<string, unknown>): boolean {
  if (
    callName === "situation" ||
    callName === "find_threads" ||
    callName === "get_thread" ||
    callName === "project_info" ||
    callName === "inspect_worker_checkpoint" ||
    callName === "list_repo_skills" ||
    callName === "read_role_skill" ||
    (callName === "list_profiles" && !args.seedDefaults) ||
    callName === "list_schedules" ||
    callName === "list_pr_watches" ||
    callName === "notes_list" ||
    callName === "notes_search" ||
    callName === "suggest_role_action" ||
    callName === "notify_user" ||
    callName === "ask_user" ||
    callName === "no_action"
  ) {
    return true;
  }
  if (callName === "start_worker") {
    return args.mode === "readonly";
  }
  return false;
}

/** Defense-in-depth preset & repo-scope enforcement inside `guard.beforeTool`. */
export function enforceRoleToolBoundary(
  ledger: Ledger,
  session: string,
  callName: string,
  rawArgs: Record<string, unknown>,
  run: { kind: string; provenance: string; operationId: string; routeRepoId?: string | null; draftOnly?: boolean } | null,
  boundThread: ThreadRow | null,
  boundRole: ResidentRoleRow | null,
): { block?: string; args?: Record<string, unknown> } {
  if (slackRestricted(run)) return { block: SLACK_BOUNDARY };
  if (run?.provenance.startsWith("consult:") || run?.operationId.startsWith("consult:"))
    return {block:"consultation_has_no_tools"};
  if (callName === "list_profiles" && rawArgs.seedDefaults &&
      (run?.kind !== "user" || !run.provenance.startsWith("user:") || boundRole?.allowedToolPreset === "observer"))
    return {block:"profile_initialization_requires_owner"};
  if (callName==="consult_role" && (run?.kind!=="user" || !run.provenance.startsWith("user:") ||
      run.draftOnly || (boundRole && boundRole.allowedToolPreset==="observer")))
    return {block:"consultation_requires_owner_turn"};
  if (run?.provenance.startsWith("inspection:")) {
    return isToolPermittedInInspectionTurn(callName, rawArgs) ? {} : { block: "inspection_boundary" };
  }
  if (run?.draftOnly && !isToolPermittedInDraftOnlyTurn(callName, rawArgs)) {
    return {
      block: `refused: 当前回合为「起草施工方案」只读草案模式（draftOnly），禁止调用 ${callName}${callName === "start_worker" ? "（写模式）" : ""}；请调用 suggest_role_action(kind='launch_plan') 提交待审建议交由 Owner 批准。`,
    };
  }
  if (callName === "delegate_to_role" && session !== "1") {
    return { block: "refused: delegate_to_role 只能在 Home 主对话中调用。" };
  }
  if (callName === "suggest_role_action" && (!boundRole || boundRole.status === "archived")) {
    return { block: "refused: suggest_role_action 只能在活跃或暂停状态的常驻岗位会话内调用。" };
  }
  if (callName === "read_role_skill") {
    if (!boundRole || boundRole.status === "archived") {
      return { block: "refused: read_role_skill 只能在活跃或暂停状态的常驻岗位会话内调用。" };
    }
    const slug = typeof rawArgs.slug === "string" ? rawArgs.slug.trim().toLowerCase() : "";
    const bound = ledger.roleSkills.forRole(boundRole.roleId);
    if (!slug || !bound.some((s) => s.slug === slug)) {
      return {
        block: `refused: 技能「${slug || "(空)"}」未绑定到当前岗位 ${boundRole.name}（@${boundRole.slug}），禁止跨岗位读取。`,
      };
    }
  }
  if (callName === "handoff_to_role" && (!boundRole || boundRole.status === "archived" || boundThread !== null)) {
    return { block: "refused: handoff_to_role 只能在常驻岗位主会话内调用。" };
  }
  if (callName === "thread_dep_add" && boundRole && boundRole.status !== "archived") {
    return {
      block:
        "refused: 常驻岗位（Role）在任何回合均禁止直接调用 thread_dep_add；请改用 suggest_role_action 提交 kind='add_thread_dep' 建议交由 Owner 批准。",
    };
  }
  if (
    callName === "project_create" ||
    callName === "project_attach_thread" ||
    callName === "thread_dep_add"
  ) {
    const isDirectUser = Boolean(
      run &&
        (run.kind === "user" || (run.kind === "verify" && run.provenance.startsWith("user:"))) &&
        run.provenance.startsWith("user:") &&
        !run.provenance.startsWith("route:") &&
        !run.operationId.startsWith("webhook:") &&
        !run.operationId.startsWith("routine:"),
    );
    if (!isDirectUser) {
      return {
        block: `权限限制：${callName} 仅允许在 Owner 主动发起的 user: 回合调用；非用户或外部事件回合只允许调用只读的 project_info。`,
      };
    }
  }

  let args = rawArgs;
  let mutated = false;

  if (callName === "notes_list" && args.layer === "role" && (!boundRole || boundRole.status === "archived")) {
    return { block: "refused: layer='role' 工作记忆仅所属常驻岗位会话可访问。" };
  }

  const isRouteTurn = Boolean(run?.provenance.startsWith("route:"));
  const isWebhookTurn = Boolean(run?.operationId.startsWith("webhook:"));
  const routeId = isRouteTurn ? run!.provenance.slice("route:".length) : null;

  if (callName === "notes_propose" || callName === "notes_commit") {
    const src = typeof args.source === "string" ? args.source : "";
    if ((boundRole || isRouteTurn || isWebhookTurn) && src === "connector") {
      return { block: "权限限制：常驻岗位或外部事件回合禁止伪造 source='connector' 已确认记忆；请改用 inferred 或 worker_reported。" };
    }
    const mustBeLowTrust =
      boundRole?.allowedToolPreset === "observer" ||
      isRouteTurn ||
      isWebhookTurn ||
      Boolean(boundRole && run && run.kind !== "user");
    if (mustBeLowTrust && src !== "inferred" && src !== "worker_reported") {
      return { block: "权限限制：observer 岗位或非用户/外部路由回合仅允许写入未确认低信任记忆（source 须为 inferred 或 worker_reported）。" };
    }
    if (args.layer === "role") {
      if (!boundRole || boundRole.status === "archived") {
        return { block: "refused: layer='role' 工作记忆只能在所属常驻岗位会话内操作，禁止在 Home 或无关会话写入。" };
      }
      if (typeof args.roleId === "string" && args.roleId.trim() !== "" && args.roleId.trim() !== boundRole.roleId) {
        return { block: `作用域限制：当前岗位为 ${boundRole.roleId}，禁止读写其他岗位（${args.roleId}）的 role 记忆。` };
      }
      if (args.roleId !== boundRole.roleId) {
        args = { ...args, roleId: boundRole.roleId };
        mutated = true;
      }
    }
    if (boundRole && args.layer === "resident") {
      if (boundRole.allowedToolPreset === "observer") {
        return { block: "预设限制（observer）：禁止写入或提升 resident 常驻层记忆；请写 role/project 未确认笔记或用 suggest_role_action 提议。" };
      }
      if (run && (run.kind !== "user" || run.provenance.startsWith("route:"))) {
        return { block: "事件/route 授权限制：禁止在非用户回合直接写入或提升 resident 常驻层记忆。" };
      }
    }
    if (boundRole && args.layer === "project") {
      const repoId = typeof args.repoId === "string" ? args.repoId.trim() : "";
      if (boundRole.scopeMode === "selected_repos" && (!repoId || !roleCoversRepo(boundRole, repoId))) {
        return { block: `作用域限制：仓库「${repoId || "未指定"}」不在岗位 ${boundRole.roleId} 的授权范围内，禁止写入该仓库记忆。` };
      }
      if (routeId && !verifyRouteForRole(ledger, routeId, boundRole, repoId || null, run?.routeRepoId)) {
        return { block: `路由作用域限制：仓库「${repoId || "未指定"}」与当前入站路由 ${routeId} 触发仓库不匹配，禁止跨仓写入项目记忆（fail-closed）。` };
      }
    }
    if ((boundRole || routeId) && (Array.isArray(args.supersedes) || Array.isArray(args.evicts))) {
      const refIds = [
        ...(Array.isArray(args.supersedes) ? args.supersedes : []),
        ...(Array.isArray(args.evicts) ? args.evicts : []),
      ];
      for (const rawId of refIds) {
        if (typeof rawId !== "string" || !rawId.trim()) continue;
        const target = ledger.notes.get(rawId.trim());
        if (!target) continue;
        if (target.layer === "role" && (!boundRole || target.scopeRoleId !== boundRole.roleId)) {
          return { block: `作用域限制：记忆 ${target.noteId} 属于其他常驻岗位，禁止覆盖或腾挪。` };
        }
        if (boundRole && boundRole.scopeMode === "selected_repos" && target.scopeRepoId !== null && !roleCoversRepo(boundRole, target.scopeRepoId)) {
          return { block: `作用域限制：记忆 ${target.noteId} 属于未授权仓库 ${target.scopeRepoId}，禁止覆盖或腾挪。` };
        }
        if (routeId) {
          if (target.layer === "resident") {
            return { block: `路由作用域限制：禁止在入站路由 ${routeId} 回合覆盖或腾挪 resident 常驻层记忆。` };
          }
          if (target.scopeRepoId !== null && !verifyRouteForRole(ledger, routeId, boundRole, target.scopeRepoId, run?.routeRepoId)) {
            return { block: `路由作用域限制：记忆 ${target.noteId} 属于仓库 ${target.scopeRepoId}，与当前入站路由 ${routeId} 触发仓库不匹配，禁止跨仓覆盖或腾挪（fail-closed）。` };
          }
        }
      }
    }
  }

  if (!boundRole) {
    // SOL-M1: Even without a bound Role (Home session), automatic/event/routine turns may NEVER
    // launch multi-leg write `dispatch_plan` via a historical `provenanceRef`.
    if (callName === "dispatch_plan" && run) {
      const origin = classifyFanoutOrigin(run.provenance, {
        runKind: run.kind,
        operationId: run.operationId,
      });
      const guardDecision = evaluateRoleFanoutGuard({
        origin,
        action: "dispatch_plan",
        role: null,
        incomingCount: Array.isArray(args.legs) ? args.legs.length : 0,
        ...(args.topology === "split" || args.topology === "pipeline" || args.topology === "race"
          ? { topology: args.topology }
          : {}),
        activeRoleWorkers: 0,
      });
      if (!guardDecision.allowed) {
        return { block: `refused: ${guardDecision.reason}` };
      }
    }
    return mutated ? { args } : {};
  }

  if (boundRole.allowedToolPreset === "observer" && OBSERVER_BLOCKED_TOOLS.has(callName)) {
    return {
      block: `预设限制（observer）：当前岗位处于只读观察预设，禁止调用 ${callName}；如需执行任务或修改状态，请调用 suggest_role_action 生成岗位建议。`,
    };
  }

  const isRouteOrEvent = Boolean(run && (run.provenance.startsWith("route:") || run.kind === "event"));
  if (boundRole.allowedToolPreset === "triage_readonly" && isRouteOrEvent) {
    if (TRIAGE_EVENT_BLOCKED_TOOLS.has(callName)) {
      return {
        block: `权限限制（triage_readonly 在 ${run?.provenance.startsWith("route:") ? "route:" : "event"} 回合）：禁止调用 ${callName}；请改用 suggest_role_action 交由 Owner 批准或 ask_user 询问。`,
      };
    }
    if (callName === "start_worker" && args.mode !== "readonly") {
      return {
        block: "权限限制（triage_readonly 在 route:/event 回合）：start_worker 必须显式指定 mode='readonly'；如需改动代码请改用 suggest_role_action(mode='write')。",
      };
    }
  }

  // ADR-0013 §4.3: defense-in-depth Role fan-out brakes in beforeTool.
  if (callName === "spawn_committee" || callName === "start_worker" || callName === "dispatch_plan") {
    const origin = classifyFanoutOrigin(run?.provenance ?? "user:", {
      runKind: run?.kind,
      operationId: run?.operationId,
    });
    const incomingCount =
      callName === "spawn_committee"
        ? Array.isArray(args.members)
          ? args.members.length
          : Array.isArray(args.profiles)
            ? args.profiles.length
            : 2
        : callName === "dispatch_plan"
          ? Array.isArray(args.legs)
            ? args.legs.length
            : 0
          : 1;
    const activeRoleWorkers =
      boundRole.maxConcurrentWorkers !== null ? ledger.workers.activeCountForRole(boundRole.roleId) : 0;
    const guardDecision = evaluateRoleFanoutGuard({
      origin,
      action: callName,
      role: boundRole,
      incomingCount,
      ...(callName === "dispatch_plan" && (args.topology === "split" || args.topology === "pipeline" || args.topology === "race")
        ? { topology: args.topology }
        : {}),
      activeRoleWorkers,
    });
    if (!guardDecision.allowed) {
      return { block: `refused: ${guardDecision.reason}` };
    }
  }

  if (
    boundRole.scopeMode === "selected_repos" &&
    (callName === "start_worker" || callName === "spawn_committee" || callName === "dispatch_plan" || callName === "list_repo_skills")
  ) {
    const repoRef = typeof args.repoRef === "string" ? args.repoRef.trim() : "";
    if (repoRef || callName !== "spawn_committee" || !Array.isArray(args.members)) {
      const resolved = resolveStartWorkerRepoTarget(ledger, boundRole, repoRef);
      if (!resolved.ok) {
        return {
          block: `作用域限制：仓库「${repoRef}」不在岗位 ${boundRole.name}（@${boundRole.slug}）授权作用域内（allowed=${boundRole.scopedRepoIds.join(", ") || "无"}）。`,
        };
      }
      if (resolved.dispatchRepoRef && resolved.dispatchRepoRef !== repoRef) {
        args = { ...args, repoRef: resolved.dispatchRepoRef };
        mutated = true;
      }
    }
    if (callName === "spawn_committee" && Array.isArray(args.members)) {
      for (const rawMem of args.members) {
        if (!rawMem || typeof rawMem !== "object") continue;
        const memRepo = typeof (rawMem as Record<string, unknown>).repoRef === "string"
          ? String((rawMem as Record<string, unknown>).repoRef).trim()
          : "";
        if (!memRepo) continue;
        const resolved = resolveStartWorkerRepoTarget(ledger, boundRole, memRepo);
        if (!resolved.ok) {
          return {
            block: `作用域限制：会诊成员仓库「${memRepo}」不在岗位 ${boundRole.name}（@${boundRole.slug}）授权作用域内（allowed=${boundRole.scopedRepoIds.join(", ") || "无"}）。`,
          };
        }
      }
    }
  }

  if (routeId && callName === "list_repo_skills") {
    const repoRef = typeof args.repoRef === "string" ? args.repoRef.trim() : "";
    const matching = ledger.repos
      .machinesHaving(repoRef)
      .filter((m) => verifyRouteForRole(ledger, routeId, boundRole, m.repoId, run?.routeRepoId));
    if (matching.length === 0) {
      return { block: `路由作用域限制：仓库「${repoRef}」与入站路由 ${routeId} 触发仓库不匹配，禁止跨仓读取技能列表（fail-closed）。` };
    }
    const distinctIds = [...new Set(matching.map((m) => m.repoId))];
    if (distinctIds.length === 1 && distinctIds[0] !== repoRef) {
      args = { ...args, repoRef: distinctIds[0] };
      mutated = true;
    }
  }

  if (boundRole.scopeMode === "selected_repos") {
    if (callName === "project_create" && Array.isArray(args.repoIds)) {
      for (const rawRepo of args.repoIds) {
        if (typeof rawRepo !== "string" || !rawRepo.trim()) continue;
        const resolved = resolveStartWorkerRepoTarget(ledger, boundRole, rawRepo.trim());
        if (!resolved.ok) {
          return {
            block: `作用域限制：仓库「${rawRepo}」不在岗位 ${boundRole.name}（@${boundRole.slug}）授权作用域内。`,
          };
        }
      }
    }
    if (callName === "handoff_worker" && typeof args.workerId === "string" && args.workerId.trim()) {
      const targetWorker = ledger.workers.get(args.workerId.trim());
      if (targetWorker?.repoId && !roleCoversRepo(boundRole, targetWorker.repoId)) {
        return {
          block: `作用域限制：worker ${targetWorker.workerId} 所属仓库「${targetWorker.repoId}」不在岗位 ${boundRole.name} 授权作用域内。`,
        };
      }
    }
    if (callName === "project_attach_thread") {
      if (typeof args.pinnedRepoId === "string" && args.pinnedRepoId.trim()) {
        const resolved = resolveStartWorkerRepoTarget(ledger, boundRole, args.pinnedRepoId.trim());
        if (!resolved.ok) {
          return {
            block: `作用域限制：仓库「${args.pinnedRepoId}」不在岗位 ${boundRole.name}（@${boundRole.slug}）授权作用域内。`,
          };
        }
      }
      if (typeof args.threadId === "string" && args.threadId.trim()) {
        const target = ledger.threads.get(args.threadId.trim());
        if (target) {
          const tRepos = new Set<string>(ledger.threads.repoIds(target.threadId));
          if (target.pinnedRepoId) tRepos.add(target.pinnedRepoId);
          for (const rid of tRepos) {
            if (!roleCoversRepo(boundRole, rid)) {
              return {
                block: `作用域限制：Thread ${target.threadId} 关联仓库「${rid}」不在岗位 ${boundRole.name} 授权作用域内。`,
              };
            }
          }
        }
      }
    }
  }

  return mutated ? { args } : {};
}
