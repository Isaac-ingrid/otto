// ADR-0027 Stage 2 (§4.3): Single source of truth for Resident Role fan-out brakes
// (`autoFanout`, member caps by origin, optional `maxConcurrentWorkers`, and Role status).
// Strictly excludes Worker token telemetry from enforcement (§4.2).
import {
  MAX_AUTO_COMMITTEE_MEMBERS,
  MAX_COMMITTEE_MEMBERS,
  MAX_PARALLEL_LEGS,
  MAX_RACE_LEGS,
  MIN_COMMITTEE_MEMBERS,
  type ParallelTopology,
  type RoleStatus,
} from "@isaac2ingrid/protocol";

export type FanoutGuardOrigin = "route" | "routine" | "user" | "launch_plan_accept";
export type FanoutGuardAction = "spawn_committee" | "start_worker" | "dispatch_plan" | "launch_plan";

export interface FanoutGuardRole {
  roleId: string;
  name: string;
  status: RoleStatus;
  autoFanout: boolean;
  maxConcurrentWorkers: number | null;
}

export interface FanoutGuardInput {
  origin: FanoutGuardOrigin;
  action: FanoutGuardAction;
  role: FanoutGuardRole | null;
  incomingCount: number;
  topology?: ParallelTopology;
  /** Non-terminal / gate-held worker count on Threads owned by `role.roleId`. Only read when `role.maxConcurrentWorkers !== null`. */
  activeRoleWorkers: number;
}

export type FanoutGuardCode =
  | "role_archived"
  | "role_not_active"
  | "auto_fanout_disabled"
  | "write_disallowed_in_auto_turn"
  | "invalid_member_count"
  | "member_limit_exceeded"
  | "role_concurrency_exceeded";

export type FanoutGuardDecision =
  | { allowed: true }
  | { allowed: false; code: FanoutGuardCode; reason: string };

export function classifyFanoutOrigin(
  provenance: string,
  opts?: { runKind?: string; operationId?: string; isLaunchPlanAccept?: boolean },
): FanoutGuardOrigin {
  if (opts?.isLaunchPlanAccept) return "launch_plan_accept";
  if (provenance.startsWith("route:")) return "route";
  if (
    provenance.startsWith("routine:") ||
    provenance.startsWith("followup:") ||
    opts?.runKind === "routine" ||
    opts?.runKind === "followup" ||
    opts?.runKind === "event" ||
    opts?.operationId?.startsWith("routine:") ||
    opts?.operationId?.startsWith("followup:") ||
    opts?.operationId?.startsWith("event:") ||
    opts?.operationId?.startsWith("webhook:")
  ) {
    return "routine";
  }
  if (provenance.startsWith("user:")) {
    return "user";
  }
  // Fail-closed: unknown/unattributed origins are treated as automatic (guarded by autoFanout & 3-member cap).
  return "routine";
}

export function evaluateRoleFanoutGuard(input: FanoutGuardInput): FanoutGuardDecision {
  const { origin, action, role, incomingCount, topology, activeRoleWorkers } = input;
  const isAuto = origin === "route" || origin === "routine";

  if (role) {
    if (role.status === "archived") {
      return {
        allowed: false,
        code: "role_archived",
        reason: `岗位「${role.name}」已归档（role_archived），禁止发起派发或扇出。`,
      };
    }
    if (role.status === "paused" && (isAuto || origin === "launch_plan_accept")) {
      return {
        allowed: false,
        code: "role_not_active",
        reason: `岗位「${role.name}」当前处于暂停状态（role_not_active），禁止自动扇出或批准施工方案。`,
      };
    }
  }

  if (action === "spawn_committee") {
    if (!Number.isInteger(incomingCount) || incomingCount < MIN_COMMITTEE_MEMBERS) {
      return {
        allowed: false,
        code: "invalid_member_count",
        reason: `只读会诊至少需要 ${MIN_COMMITTEE_MEMBERS} 名成员（当前为 ${incomingCount}）。`,
      };
    }
    if (isAuto) {
      if (role && !role.autoFanout) {
        return {
          allowed: false,
          code: "auto_fanout_disabled",
          reason: `岗位「${role.name}」未开启自动会诊扇出（autoFanout=false），在 ${origin}: 回合禁止自动调用 spawn_committee；请改用 suggest_role_action 提交建议，或请 Owner 在岗位设置中开启 autoFanout。`,
        };
      }
      if (incomingCount > MAX_AUTO_COMMITTEE_MEMBERS) {
        return {
          allowed: false,
          code: "member_limit_exceeded",
          reason: `自动回合（${origin}:）的并行只读会诊最多允许 ${MAX_AUTO_COMMITTEE_MEMBERS} 名成员（请求 ${incomingCount} 名）。`,
        };
      }
    } else if (incomingCount > MAX_COMMITTEE_MEMBERS) {
      return {
        allowed: false,
        code: "member_limit_exceeded",
        reason: `并行只读会诊最多允许 ${MAX_COMMITTEE_MEMBERS} 名成员（请求 ${incomingCount} 名）。`,
      };
    }
  } else if (action === "dispatch_plan" || action === "launch_plan") {
    if (isAuto) {
      return {
        allowed: false,
        code: "write_disallowed_in_auto_turn",
        reason: `非用户回合（${origin}:）禁止直接发起写扇出；请改用 suggest_role_action(kind='launch_plan') 提交施工建议交由 Owner 批准。`,
      };
    }
    const maxLegs = topology === "race" ? MAX_RACE_LEGS : MAX_PARALLEL_LEGS;
    const minLegs = topology === "pipeline" ? 1 : 2;
    if (!Number.isInteger(incomingCount) || incomingCount < minLegs || incomingCount > maxLegs) {
      return {
        allowed: false,
        code: "member_limit_exceeded",
        reason: `${topology ?? "split"} 拓扑分片数需在 ${minLegs} 到 ${maxLegs} 之间（请求 ${incomingCount}）。`,
      };
    }
  } else if (action === "start_worker") {
    if (!Number.isInteger(incomingCount) || incomingCount < 1) {
      return {
        allowed: false,
        code: "invalid_member_count",
        reason: "start_worker 至少需要启动 1 个 Worker。",
      };
    }
  }

  // Optional Role concurrency cap (§4.3): NULL = unlimited (only machine maxWorkers applies).
  if (role && role.maxConcurrentWorkers !== null) {
    if (activeRoleWorkers + incomingCount > role.maxConcurrentWorkers) {
      return {
        allowed: false,
        code: "role_concurrency_exceeded",
        reason: `岗位「${role.name}」当前已有 ${activeRoleWorkers} 个运行中/门禁中 Worker，本次拟新增 ${incomingCount} 个，超出上限 ${role.maxConcurrentWorkers}（role_concurrency_exceeded）。`,
      };
    }
  }

  return { allowed: true };
}
