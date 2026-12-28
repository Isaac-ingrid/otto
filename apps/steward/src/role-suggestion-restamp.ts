// UX-3b: Owner-explicit "re-confirm with latest" for pending Role suggestions. Re-stamps ONLY
// server-stamped fields (launch_plan targets / skill versions / planTargetToken, start_worker
// skillVersions) against live state, bumps the suggestion generation, and never dispatches.
// Model-authored fields (prompts, scopes, topology, titles) are preserved verbatim, so this does not
// conflict with ADR-0024 Decision 7 (model refreshes may never swap a pending card's action).
import { ProposedRoleActionSchema, type ProposedRoleAction } from "@isaac2ingrid/protocol";
import { saveReplay } from "./control-plane-replay.ts";
import { parseDepReadySuggestionDedupeKey } from "./dep-ready-target.ts";
import { diffSkillVersionRefs, resolveDispatchSkills, skillVersionRefsEqual, type SkillRefChange } from "./dispatch-skills.ts";
import { restampLaunchPlanAction, type LaunchPlanChange } from "./fanout-plan-confirm.ts";
import type { Ledger, ResidentRoleRow } from "./ledger.ts";
import { WorkspaceError } from "./workspace.ts";

export interface SuggestionSkillDrift {
  reason: string;
  changes: SkillRefChange[];
  /** False when the live skill set cannot resolve at all (e.g. named skill unbound): re-stamping cannot fix it. */
  restampable: boolean;
}

/** Live drift between a `start_worker` suggestion's stamped `skillVersions` and the Role's current skills. */
export function inspectStartWorkerSkillDrift(
  ledger: Ledger,
  role: ResidentRoleRow,
  act: Extract<ProposedRoleAction, { kind: "start_worker" }>,
): SuggestionSkillDrift | null {
  if (act.skillVersions === undefined) return null;
  const live = resolveDispatchSkills(ledger, {
    purpose: "worker",
    roleId: role.roleId,
    fromRoleSession: true,
    explicitSlugs: act.skillSlugs,
  });
  if (!live.ok) return { reason: live.reason, changes: [], restampable: false };
  if (skillVersionRefsEqual(act.skillVersions, live.resolved.refs)) return null;
  return {
    reason: "建议绑定的托管技能版本已发生变化。",
    changes: diffSkillVersionRefs(act.skillVersions, live.resolved.refs),
    restampable: true,
  };
}

export interface RestampDeps {
  ledger: Ledger;
  tx: <T>(fn: () => T) => T;
  audit: (reason: string, detail: string) => void;
  onChanged?: () => void;
  isDeviceOnline?: (deviceId: string) => boolean;
}

export function executeRestampSuggestion(
  deps: RestampDeps,
  args: { roleId: string; id: string; key: string; reqSig: string; suggestionId: string; expectedCreatedAt: number },
  mapStoreError: (err: unknown) => never,
): { ok: true; id: string; suggestion: unknown; changes: Array<LaunchPlanChange | SkillRefChange> } {
  const { roleId, id, key, reqSig, suggestionId, expectedCreatedAt } = args;
  const role = deps.ledger.roles.get(roleId);
  if (!role) throw new WorkspaceError("role_not_found", 404);
  if (role.status === "archived") throw new WorkspaceError("role_archived", 409);

  const suggestion = deps.ledger.roleSuggestions.get(suggestionId);
  if (!suggestion || suggestion.roleId !== roleId) throw new WorkspaceError("suggestion_not_found", 404);
  if (suggestion.status !== "pending" && suggestion.status !== "snoozed") {
    throw new WorkspaceError("suggestion_not_open", 409, { status: suggestion.status });
  }
  if (suggestion.createdAt !== expectedCreatedAt) {
    throw new WorkspaceError("suggestion_stale", 409, { expectedCreatedAt, currentCreatedAt: suggestion.createdAt });
  }
  if (suggestion.provenance.startsWith("inspection:") ||
      parseDepReadySuggestionDedupeKey(suggestion.dedupeKey) || !suggestion.proposedActionJson) {
    throw new WorkspaceError("restamp_unsupported", 409);
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(suggestion.proposedActionJson);
  } catch {
    throw new WorkspaceError("invalid_proposed_action", 400);
  }
  const parsed = ProposedRoleActionSchema.safeParse(parsedRaw);
  if (!parsed.success) throw new WorkspaceError("invalid_proposed_action", 400);
  const act = parsed.data;

  let next: ProposedRoleAction;
  let changes: Array<LaunchPlanChange | SkillRefChange>;
  if (act.kind === "launch_plan") {
    const res = restampLaunchPlanAction(deps.ledger, role, act, deps.isDeviceOnline);
    if (!res.ok) throw new WorkspaceError(res.code, 409, { message: res.reason });
    next = res.stamped;
    changes = res.changes;
  } else if (act.kind === "start_worker" && act.skillVersions !== undefined) {
    const live = resolveDispatchSkills(deps.ledger, {
      purpose: "worker",
      roleId: role.roleId,
      fromRoleSession: true,
      explicitSlugs: act.skillSlugs,
    });
    if (!live.ok) throw new WorkspaceError("skill_invalid", 409, { message: live.reason });
    changes = diffSkillVersionRefs(act.skillVersions, live.resolved.refs);
    next = { ...act, skillVersions: live.resolved.refs };
  } else {
    throw new WorkspaceError("restamp_unsupported", 409);
  }

  try {
    const out = deps.tx(() => {
      const updated = deps.ledger.roleSuggestions.restampAction(roleId, suggestionId, expectedCreatedAt, next);
      const res = { ok: true as const, id, suggestion: updated, changes };
      saveReplay(deps.ledger, key, reqSig, res);
      return res;
    });
    deps.onChanged?.();
    deps.audit("role_suggestion_restamped", `${roleId}:${suggestionId}:${act.kind}:${changes.length}`);
    return out;
  } catch (err) {
    return mapStoreError(err);
  }
}
