// Role suggestion approval/snooze/dismiss HTTP handler with single-flight and replay safety (ADR-0010).
import {
  ProposedRoleActionSchema,
  ROLE_ID_RE,
  ROLE_SUGGESTION_QUIET_MS,
  ROLE_SUGGESTION_SNOOZE_MS,
} from "@isaac2ingrid/protocol";
import type { BudgetState } from "./budget.ts";
import { checkReplay, ENTITY_ID, REQUEST_ID, saveReplay } from "./control-plane-replay.ts";
import { executeDepReadyRoleSuggestionAccept } from "./dep-ready-confirm.ts";
import { parseDepReadySuggestionDedupeKey } from "./dep-ready-target.ts";
import type { StartWorkerInput, StartWorkerOutcome } from "./dispatch.ts";
import { diffSkillVersionRefs, resolveDispatchSkills, skillVersionRefsEqual } from "./dispatch-skills.ts";
import { executeLaunchPlanSuggestionAccept } from "./fanout-plan-confirm.ts";
import { executeRestampSuggestion } from "./role-suggestion-restamp.ts";
import { ProjectStoreError, RoleStoreError, roleCoversRepo, type Ledger } from "./ledger.ts";
import type { DispatchPlanInput, DispatchPlanOutcome } from "./parallel-groups.ts";
import { PrWatchInputError } from "./pr-watch.ts";
import { mapProjectStoreError } from "./projects-api.ts";
import { URGENT_CARD_ACTION_INLINE_LIMIT } from "./report-template.ts";
import { formatRoleSuggestionSummary, resolveStartWorkerRepoTarget } from "./role-templates.ts";
import { buildDepReadyPrompt } from "./steward-projects-runtime.ts";
import type { SpendAttribution } from "./telemetry.ts";
import { WorkspaceError } from "./workspace.ts";

export { formatRoleSuggestionSummary };

export interface RolesApiDeps {
  ledger: Ledger;
  tx: <T>(fn: () => T) => T;
  budget?: () => BudgetState;
  audit: (reason: string, detail: string) => void;
  onChanged?: () => void;
  isDeviceOnline?: (deviceId: string) => boolean;
  startWorker?: (input: StartWorkerInput, session?: string) => Promise<StartWorkerOutcome>;
  dispatchPlan?: (input: DispatchPlanInput, session?: string) => Promise<DispatchPlanOutcome>;
  createPrWatch?: (input: {
    id: string;
    threadId: string;
    url: string;
    evidenceMode?: "checks-and-statuses" | "statuses-only";
  }) => unknown;
  armPrWatches?: () => Promise<void>;
  abortPiSession?: (sessionId: string) => Promise<void>;
  abortPiOperation?: (sessionId: string, operationId: string) => Promise<void>;
  completeBackgroundText?: (input: {
    systemPrompt: string;
    userPrompt: string;
    signal: AbortSignal;
    maxTokens?: number;
    telemetry?: SpendAttribution;
  }) => Promise<string>;
}

export function mapRoleStoreError(err: unknown): never {
  if (!(err instanceof RoleStoreError)) throw err;
  switch (err.code) {
    case "role_not_found":
    case "template_not_found":
    case "route_not_found":
    case "suggestion_not_found":
      throw new WorkspaceError(err.code, 404, err.details);
    case "role_archived":
    case "slug_conflict":
    case "successor_scope_mismatch":
    case "suggestion_not_open":
    case "suggestion_stale":
      throw new WorkspaceError(err.code, 409, err.details);
    default:
      throw new WorkspaceError(err.code, 400, err.details);
  }
}

const inFlightByRequest = new WeakMap<object, Map<string, { reqSig: string; promise: Promise<unknown> }>>();
const inFlightBySuggestion = new WeakMap<object, Map<string, Promise<unknown>>>();

function ledgerMap<V>(store: WeakMap<object, Map<string, V>>, ledger: Ledger): Map<string, V> {
  let map = store.get(ledger);
  if (!map) {
    map = new Map<string, V>();
    store.set(ledger, map);
  }
  return map;
}

export async function mutateRoleSuggestionControlPlane(
  deps: RolesApiDeps,
  roleId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  if (!ROLE_ID_RE.test(roleId)) throw new WorkspaceError("bad_request", 400);
  if (!deps.ledger.roles.get(roleId)) throw new WorkspaceError("role_not_found", 404);

  const { id, action, suggestionId } = body;
  if (
    typeof id !== "string" ||
    !REQUEST_ID.test(id) ||
    typeof suggestionId !== "string" ||
    !ENTITY_ID.test(suggestionId) ||
    (action !== "accept" && action !== "snooze" && action !== "dismiss" && action !== "restamp")
  ) {
    throw new WorkspaceError("bad_request", 400);
  }
  const rawExpected = body.expectedCreatedAt;
  let expectedCreatedAt: number | undefined;
  if (rawExpected !== undefined) {
    if (typeof rawExpected !== "number" || !Number.isSafeInteger(rawExpected) || rawExpected <= 0) {
      throw new WorkspaceError("bad_request", 400);
    }
    expectedCreatedAt = rawExpected;
  }
  if ((action === "accept" || action === "restamp") && expectedCreatedAt === undefined) {
    throw new WorkspaceError("missing_expected_version", 400);
  }
  let requestedRepoId: string | undefined;
  if (body.repoId !== undefined && body.repoId !== null && body.repoId !== "") {
    if (typeof body.repoId !== "string" || !body.repoId.trim() || body.repoId.length > 512) {
      throw new WorkspaceError("bad_request", 400);
    }
    requestedRepoId = body.repoId.trim();
  }
  let requestedTargetMode: "pinned" | "selected" | undefined;
  if (body.targetMode !== undefined && body.targetMode !== null && body.targetMode !== "") {
    if (body.targetMode !== "pinned" && body.targetMode !== "selected") {
      throw new WorkspaceError("bad_request", 400);
    }
    requestedTargetMode = body.targetMode;
  }
  let requestedTargetToken: string | undefined;
  if (body.targetToken !== undefined && body.targetToken !== null && body.targetToken !== "") {
    if (typeof body.targetToken !== "string" || !body.targetToken.trim() || body.targetToken.length > 128) {
      throw new WorkspaceError("bad_request", 400);
    }
    requestedTargetToken = body.targetToken.trim();
  }
  let requestedPlanTargetToken: string | undefined;
  if (body.planTargetToken !== undefined && body.planTargetToken !== null && body.planTargetToken !== "") {
    if (typeof body.planTargetToken !== "string" || !body.planTargetToken.trim() || body.planTargetToken.length > 128) {
      throw new WorkspaceError("bad_request", 400);
    }
    requestedPlanTargetToken = body.planTargetToken.trim();
  }
  if (
    (requestedRepoId !== undefined) !== (requestedTargetMode !== undefined) ||
    (requestedTargetToken !== undefined && requestedTargetMode === undefined)
  ) {
    throw new WorkspaceError("bad_request", 400);
  }

  const key = `role-sug:${id}`;
  const { id: _ignored, ...rest } = body;
  const reqSig = JSON.stringify({ roleId, ...rest });
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  const reqMap = ledgerMap(inFlightByRequest, deps.ledger);
  const activeReq = reqMap.get(key);
  if (activeReq) {
    if (activeReq.reqSig !== reqSig) throw new WorkspaceError("id_conflict", 409);
    return await activeReq.promise;
  }

  const withSuggestionLock = async (fn: () => Promise<unknown>): Promise<unknown> => {
    const sugMap = ledgerMap(inFlightBySuggestion, deps.ledger);
    while (sugMap.has(suggestionId)) {
      await sugMap.get(suggestionId)!.catch(() => undefined);
    }
    const exec = fn();
    sugMap.set(suggestionId, exec);
    try {
      return await exec;
    } finally {
      if (sugMap.get(suggestionId) === exec) sugMap.delete(suggestionId);
    }
  };

  const runPromise = withSuggestionLock(async () => {
    if (action === "snooze") {
      const durationMs = typeof body.durationMs === "number" && Number.isFinite(body.durationMs)
        ? Math.max(60_000, Math.min(30 * 86_400_000, Math.trunc(body.durationMs)))
        : ROLE_SUGGESTION_SNOOZE_MS;
      try {
        const res = deps.tx(() => {
          const suggestion = deps.ledger.roleSuggestions.snooze(roleId, suggestionId, durationMs, expectedCreatedAt);
          const out = { ok: true, id, suggestion };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        });
        deps.onChanged?.();
        return res;
      } catch (err) {
        mapRoleStoreError(err);
      }
    }

    if (action === "dismiss") {
      const quietMs = typeof body.quietMs === "number" && Number.isFinite(body.quietMs)
        ? Math.max(0, Math.min(365 * 86_400_000, Math.trunc(body.quietMs)))
        : ROLE_SUGGESTION_QUIET_MS;
      try {
        const out = deps.tx(() => {
          const suggestion = deps.ledger.roleSuggestions.dismiss(roleId, suggestionId, quietMs, expectedCreatedAt);
          const res = { ok: true, id, suggestion };
          saveReplay(deps.ledger, key, reqSig, res);
          return res;
        });
        deps.onChanged?.();
        return out;
      } catch (err) {
        mapRoleStoreError(err);
      }
    }

    if (action === "restamp") {
      const replayedRestamp = checkReplay<unknown>(deps.ledger, key, reqSig);
      if (replayedRestamp !== null) return replayedRestamp;
      return executeRestampSuggestion(
        deps,
        { roleId, id, key, reqSig, suggestionId, expectedCreatedAt: expectedCreatedAt! },
        mapRoleStoreError,
      );
    }

    return executeAcceptSuggestion(deps, roleId, id, key, reqSig, suggestionId, expectedCreatedAt!, {
      ...(requestedRepoId ? { requestedRepoId } : {}),
      ...(requestedTargetMode ? { requestedTargetMode } : {}),
      ...(requestedTargetToken ? { requestedTargetToken } : {}),
      ...(requestedPlanTargetToken ? { requestedPlanTargetToken } : {}),
    });
  });

  reqMap.set(key, { reqSig, promise: runPromise });
  try {
    return await runPromise;
  } finally {
    if (reqMap.get(key)?.promise === runPromise) reqMap.delete(key);
  }
}

async function executeAcceptSuggestion(
  deps: RolesApiDeps,
  roleId: string,
  id: string,
  key: string,
  reqSig: string,
  suggestionId: string,
  expectedCreatedAt: number,
  targetOpts?: {
    requestedRepoId?: string;
    requestedTargetMode?: "pinned" | "selected";
    requestedTargetToken?: string;
    requestedPlanTargetToken?: string;
  },
): Promise<unknown> {
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  const role = deps.ledger.roles.get(roleId);
  if (!role) throw new WorkspaceError("role_not_found", 404);

  const suggestion = deps.ledger.roleSuggestions.get(suggestionId);
  if (!suggestion || suggestion.roleId !== roleId) throw new WorkspaceError("suggestion_not_found", 404);
  if (suggestion.status !== "pending" && suggestion.status !== "snoozed") {
    throw new WorkspaceError("suggestion_not_open", 409, { status: suggestion.status });
  }
  if (suggestion.createdAt !== expectedCreatedAt) {
    throw new WorkspaceError("suggestion_stale", 409, { expectedCreatedAt, currentCreatedAt: suggestion.createdAt });
  }
  if (role.status !== "active") {
    throw new WorkspaceError("role_not_active", 409, { status: role.status });
  }

  const depReadyKey = parseDepReadySuggestionDedupeKey(suggestion.dedupeKey);
  if (depReadyKey) {
    return executeDepReadyRoleSuggestionAccept({
      ledger: deps.ledger,
      tx: deps.tx,
      ...(deps.startWorker ? { startWorker: deps.startWorker } : {}),
      ...(deps.isDeviceOnline ? { isDeviceOnline: deps.isDeviceOnline } : {}),
      ...(deps.onChanged ? { onChanged: deps.onChanged } : {}),
      audit: deps.audit,
      buildPrompt: (ledger, th, eid) => {
        const edge = ledger.deps.get(eid);
        return edge
          ? buildDepReadyPrompt(ledger, th, edge)
          : `前置依赖已满足，请推进事项「${th.title}」：${th.goal || th.title}`;
      },
      role,
      suggestion,
      depReadyKey,
      id,
      key,
      reqSig,
      expectedCreatedAt,
      ...(targetOpts?.requestedRepoId ? { requestedRepoId: targetOpts.requestedRepoId } : {}),
      ...(targetOpts?.requestedTargetMode ? { requestedTargetMode: targetOpts.requestedTargetMode } : {}),
      ...(targetOpts?.requestedTargetToken ? { requestedTargetToken: targetOpts.requestedTargetToken } : {}),
    });
  }

  if (!suggestion.proposedActionJson) throw new WorkspaceError("invalid_proposed_action", 400);

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(suggestion.proposedActionJson);
  } catch {
    throw new WorkspaceError("invalid_proposed_action", 400);
  }
  const parsedAction = ProposedRoleActionSchema.safeParse(parsedRaw);
  if (!parsedAction.success) {
    throw new WorkspaceError("invalid_proposed_action", 400, { issues: parsedAction.error.issues });
  }
  const act = parsedAction.data;
  const rendered = formatRoleSuggestionSummary(deps.ledger, role, act);

  if (act.kind === "start_worker") {
    if (!act.threadId && !act.newTitle) {
      throw new WorkspaceError("invalid_proposed_action", 400, { reason: "thread_or_title_required" });
    }
    if (act.threadId) {
      const target = deps.ledger.threads.get(act.threadId);
      if (!target) throw new WorkspaceError("thread_not_found", 404);
      if (target.archived || target.archiving) throw new WorkspaceError("thread_archived", 409);
      if (target.ownerRoleId && target.ownerRoleId !== role.roleId) {
        const other = deps.ledger.roles.get(target.ownerRoleId);
        if (other && other.status !== "archived") {
          throw new WorkspaceError("scope_violation", 403, { threadId: target.threadId, ownerRoleId: other.roleId });
        }
      }
    }
    const repoTarget = resolveStartWorkerRepoTarget(deps.ledger, role, act.repoRef);
    if (!repoTarget.ok) {
      throw new WorkspaceError(repoTarget.code, repoTarget.status, repoTarget.details);
    }
    if (act.profileId && !deps.ledger.profiles.get(act.profileId)) {
      throw new WorkspaceError("profile_not_found", 404, { profileId: act.profileId });
    }
    const liveSkills = resolveDispatchSkills(deps.ledger, {
      purpose: "worker",
      roleId: role.roleId,
      fromRoleSession: true,
      explicitSlugs: act.skillSlugs,
    });
    if (!liveSkills.ok) {
      throw new WorkspaceError("skill_changed", 409, {
        reason: liveSkills.reason,
        expected: act.skillVersions ?? [],
        current: [],
      });
    }
    if (act.skillVersions !== undefined && !skillVersionRefsEqual(act.skillVersions, liveSkills.resolved.refs)) {
      throw new WorkspaceError("skill_changed", 409, {
        reason: "建议绑定的托管技能版本已发生变化，请刷新并重新确认建议。",
        expected: act.skillVersions,
        current: liveSkills.resolved.refs,
        changes: diffSkillVersionRefs(act.skillVersions, liveSkills.resolved.refs),
      });
    }
    if (!deps.startWorker) throw new WorkspaceError("dispatch_unavailable", 503);

    deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig }));
    let outcome: StartWorkerOutcome;
    try {
      outcome = await deps.startWorker({
        prompt: act.prompt,
        repoRef: repoTarget.dispatchRepoRef,
        ...(act.threadId ? { threadId: act.threadId } : {}),
        ...(act.newTitle ? { newTitle: act.newTitle } : {}),
        ...(act.profileId ? { profile: act.profileId } : {}),
        ...(act.recipe ? { recipe: act.recipe } : {}),
        ...(act.skillSlugs ? { skillSlugs: act.skillSlugs } : {}),
        ...(act.skillVersions !== undefined ? { expectedSkillVersions: act.skillVersions } : {}),
        ownerRoleId: role.roleId,
        fromRoleSession: true,
        mode: act.mode,
        provenance: `user:web:${id}`,
        cmdId: `role-sug:${suggestion.suggestionId}:${suggestion.createdAt}`,
        createdFromMsg: null,
      });
    } catch (err) {
      deps.ledger.webRequests.abandon(key);
      throw err;
    }
    if (outcome.kind === "refused") {
      deps.ledger.webRequests.abandon(key);
      if (outcome.error === "skill_changed") {
        throw new WorkspaceError("skill_changed", 409, { reason: outcome.reason });
      }
      if (outcome.error === "blocked_by_dependencies") {
        throw new WorkspaceError("blocked_by_dependencies", 409, {
          blocking: outcome.blocking ?? [],
          reason: outcome.reason,
        });
      }
      throw new WorkspaceError("dispatch_refused", 409, { reason: outcome.reason });
    }
    const resolvedThreadId = outcome.threadId;
    const accepted = deps.tx(() => {
      if (!act.threadId) {
        const th = deps.ledger.threads.get(resolvedThreadId);
        if (th && !th.ownerRoleId) {
          deps.ledger.threads.update(resolvedThreadId, { ownerRoleId: role.roleId });
        }
      }
      const updated = deps.ledger.roleSuggestions.markAccepted(roleId, suggestionId, resolvedThreadId, expectedCreatedAt);
      const out = { ok: true, id, suggestion: updated, renderedSummary: rendered.summary, outcome };
      saveReplay(deps.ledger, key, reqSig, out);
      return out;
    });
    deps.onChanged?.();
    deps.audit("role_suggestion_accepted", `${roleId}:${suggestionId}:${act.kind}`);
    return accepted;
  }

  if (act.kind === "create_thread") {
    if (act.repoId) {
      const known = deps.ledger.repos.list().some((r) => r.repoId === act.repoId);
      if (!known) throw new WorkspaceError("repo_not_found", 404);
      if (!roleCoversRepo(role, act.repoId)) throw new WorkspaceError("scope_violation", 403, { repoId: act.repoId });
    }
    const accepted = deps.tx(() => {
      const created = deps.ledger.threads.create({
        title: act.title,
        goal: act.goal ?? "",
        kind: "topic",
        pinnedRepoId: act.repoId ?? null,
        ownerRoleId: role.roleId,
        createdFromMsg: `user:web:${id}`,
      });
      const updated = deps.ledger.roleSuggestions.markAccepted(roleId, suggestionId, created.threadId, expectedCreatedAt, "applied");
      const out = { ok: true, id, suggestion: updated, renderedSummary: rendered.summary, thread: created };
      saveReplay(deps.ledger, key, reqSig, out);
      return out;
    });
    deps.onChanged?.();
    deps.audit("role_suggestion_accepted", `${roleId}:${suggestionId}:${act.kind}`);
    return accepted;
  }

  if (act.kind === "confirm_note") {
    const note = deps.ledger.notes.get(act.noteId);
    if (!note || note.status !== "active") throw new WorkspaceError("note_not_found", 404);
    if (note.layer === "role" && (note.scopeRoleId ?? null) !== role.roleId) {
      throw new WorkspaceError("scope_violation", 403);
    }
    if (note.layer === "project" && !roleCoversRepo(role, note.scopeRepoId)) {
      throw new WorkspaceError("scope_violation", 403);
    }
    const accepted = deps.tx(() => {
      deps.ledger.notes.confirm(note.noteId, `user:web:${id}`, { reported: true });
      const updated = deps.ledger.roleSuggestions.markAccepted(roleId, suggestionId, suggestion.threadId, expectedCreatedAt, "applied");
      const out = { ok: true, id, suggestion: updated, renderedSummary: rendered.summary, noteId: note.noteId };
      saveReplay(deps.ledger, key, reqSig, out);
      return out;
    });
    deps.onChanged?.();
    deps.audit("role_suggestion_accepted", `${roleId}:${suggestionId}:${act.kind}`);
    return accepted;
  }

  if (act.kind === "add_thread_dep") {
    const target = deps.ledger.threads.get(act.threadId);
    if (!target) throw new WorkspaceError("thread_not_found", 404);
    if (target.archived || target.archiving) {
      try {
        deps.ledger.roleSuggestions.markFailed(roleId, suggestionId, "thread_archived", expectedCreatedAt);
        deps.onChanged?.();
      } catch {
        // Ignore secondary stale/closed state while surfacing thread_archived.
      }
      throw new WorkspaceError("thread_archived", 409);
    }
    if (target.ownerRoleId && target.ownerRoleId !== role.roleId) {
      const other = deps.ledger.roles.get(target.ownerRoleId);
      if (other && other.status !== "archived") {
        throw new WorkspaceError("scope_violation", 403, { threadId: target.threadId, ownerRoleId: other.roleId });
      }
    }
    const threadRepos = new Set<string>(deps.ledger.threads.repoIds(target.threadId));
    if (target.pinnedRepoId) threadRepos.add(target.pinnedRepoId);
    if (threadRepos.size === 0 && target.ownerRoleId !== role.roleId && !roleCoversRepo(role, null)) {
      throw new WorkspaceError("scope_violation", 403, { threadId: target.threadId, repoId: null });
    }
    for (const rid of threadRepos) {
      if (!roleCoversRepo(role, rid)) {
        throw new WorkspaceError("scope_violation", 403, { repoId: rid });
      }
    }
    let accepted: unknown;
    try {
      accepted = deps.tx(() => {
        const edge = deps.ledger.deps.add({
          threadId: act.threadId,
          dependsOnThreadId: act.dependsOnThreadId,
          satisfyOn: act.satisfyOn,
          ...(act.prUrl !== undefined ? { prUrl: act.prUrl } : {}),
          ...(act.satisfyRef !== undefined ? { satisfyRef: act.satisfyRef } : {}),
          createdBy: `user:web:${id}`,
        });
        const status = deps.ledger.deps.statusOf(edge.threadId);
        const warning =
          edge.satisfyOn === "pr_merged" &&
          edge.satisfyRef &&
          !deps.ledger.deps.hasMergeObserver(edge.satisfyRef)
            ? ("no_merge_observer" as const)
            : undefined;
        const updated = deps.ledger.roleSuggestions.markAccepted(roleId, suggestionId, act.threadId, expectedCreatedAt, "applied");
        const out = {
          ok: true,
          id,
          suggestion: updated,
          renderedSummary: rendered.summary,
          edge,
          depStatus: status.depStatus,
          blocking: status.blocking,
          ...(warning ? { warning } : {}),
        };
        saveReplay(deps.ledger, key, reqSig, out);
        return out;
      });
    } catch (err) {
      if (err instanceof ProjectStoreError) {
        const cyclePath = err.details?.cyclePath ?? err.details?.cycle;
        const failureDetail =
          err.code === "dependency_cycle_detected" && Array.isArray(cyclePath)
            ? `${err.code} (${(cyclePath as string[]).join(" -> ")})`
            : err.code === "max_deps_exceeded" && typeof err.details?.max === "number"
              ? `${err.code} (max=${err.details.max})`
              : err.code;
        try {
          deps.ledger.roleSuggestions.markFailed(roleId, suggestionId, failureDetail, expectedCreatedAt);
          deps.onChanged?.();
        } catch {
          // Ignore secondary stale/closed state while surfacing the primary validation error.
        }
        mapProjectStoreError(err);
      }
      throw err;
    }
    deps.onChanged?.();
    deps.audit("role_suggestion_accepted", `${roleId}:${suggestionId}:${act.kind}`);
    return accepted;
  }

  if (act.kind === "launch_plan") {
    deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig }));
    let outcome: DispatchPlanOutcome;
    try {
      outcome = await executeLaunchPlanSuggestionAccept({
        ledger: deps.ledger,
        role,
        suggestionId,
        suggestionCreatedAt: expectedCreatedAt,
        action: act,
        requestId: id,
        requestedTargetToken: targetOpts?.requestedPlanTargetToken,
        ...(deps.isDeviceOnline ? { isDeviceOnline: deps.isDeviceOnline } : {}),
        ...(deps.dispatchPlan ? { dispatchPlan: deps.dispatchPlan } : {}),
      });
    } catch (err) {
      deps.ledger.webRequests.abandon(key);
      throw err;
    }
    const accepted = deps.tx(() => {
      const updated = deps.ledger.roleSuggestions.markAccepted(
        roleId,
        suggestionId,
        outcome.kind === "dispatched" ? outcome.threadId : suggestion.threadId,
        expectedCreatedAt,
      );
      const out = { ok: true, id, suggestion: updated, renderedSummary: rendered.summary, outcome };
      saveReplay(deps.ledger, key, reqSig, out);
      return out;
    });
    deps.onChanged?.();
    deps.audit("role_suggestion_accepted", `${roleId}:${suggestionId}:${act.kind}`);
    return accepted;
  }

  // act.kind === "create_pr_watch" (`PrWatchService.create` requires `^[A-Za-z0-9_-]{1,80}$` id)
  const target = deps.ledger.threads.get(act.threadId);
  if (!target) throw new WorkspaceError("thread_not_found", 404);
  if (target.archived || target.archiving) throw new WorkspaceError("thread_archived", 409);
  if (target.ownerRoleId && target.ownerRoleId !== role.roleId) {
    const other = deps.ledger.roles.get(target.ownerRoleId);
    if (other && other.status !== "archived") {
      throw new WorkspaceError("scope_violation", 403, { threadId: target.threadId, ownerRoleId: other.roleId });
    }
  }
  const threadRepos = new Set<string>(deps.ledger.threads.repoIds(target.threadId));
  if (target.pinnedRepoId) threadRepos.add(target.pinnedRepoId);
  for (const rid of threadRepos) {
    if (!roleCoversRepo(role, rid)) {
      throw new WorkspaceError("scope_violation", 403, { repoId: rid });
    }
  }
  if (!deps.createPrWatch) throw new WorkspaceError("pr_watch_unavailable", 503);

  deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig }));
  let watch: unknown;
  try {
    watch = deps.createPrWatch({
      id: `role-sug_${suggestion.suggestionId}_${suggestion.createdAt}`,
      threadId: act.threadId,
      url: act.url,
      ...(act.evidenceMode ? { evidenceMode: act.evidenceMode } : {}),
    });
  } catch (err) {
    deps.ledger.webRequests.abandon(key);
    if (err instanceof PrWatchInputError) {
      throw new WorkspaceError(err.message, err.message === "id_conflict" ? 409 : 400);
    }
    throw err;
  }
  await deps.armPrWatches?.();
  const accepted = deps.tx(() => {
    const updated = deps.ledger.roleSuggestions.markAccepted(roleId, suggestionId, act.threadId, expectedCreatedAt, "applied");
    const out = { ok: true, id, suggestion: updated, renderedSummary: rendered.summary, watch };
    saveReplay(deps.ledger, key, reqSig, out);
    return out;
  });
  deps.onChanged?.();
  deps.audit("role_suggestion_accepted", `${roleId}:${suggestionId}:${act.kind}`);
  return accepted;
}

/** Interactive Needs-you card button handler (`rolesug:<id>:accept|snooze|dismiss`). */
export async function handleRoleSuggestionCardAction(
  deps: RolesApiDeps,
  enqueueOutbound: (input: {
    kind: "text";
    to: string;
    text: string;
    threadId?: string | null;
    roleId?: string | null;
    surfaceScope?: "both" | "thread" | "role";
    urgency: "push";
  }) => Promise<unknown>,
  ownerId: string,
  input: { msgId: string; suggestionId: string; action: "accept" | "snooze" | "dismiss"; expectedCreatedAt?: number },
): Promise<void> {
  const sug = deps.ledger.roleSuggestions.get(input.suggestionId);
  if (!sug) {
    await enqueueOutbound({ kind: "text", to: ownerId, text: "这张岗位建议卡片已失效。", urgency: "push" });
    return;
  }
  const expectedCreatedAt = input.expectedCreatedAt ?? sug.createdAt;
  if (input.action === "accept" && sug.proposedAction) {
    if (sug.proposedAction.kind === "launch_plan") {
      await enqueueOutbound({
        kind: "text",
        to: ownerId,
        text: `岗位建议「${sug.title}」为多路并行施工方案（launch_plan），需在工作台岗位详情页核对各分片目标仓库、机器容量与技能版本后再批准执行。`,
        threadId: sug.threadId ?? null,
        roleId: sug.roleId,
        surfaceScope: "both",
        urgency: "push",
      });
      return;
    }
    const role = deps.ledger.roles.get(sug.roleId);
    if (role) {
      const rendered = formatRoleSuggestionSummary(deps.ledger, role, sug.proposedAction);
      if (rendered.summary.length > URGENT_CARD_ACTION_INLINE_LIMIT) {
        await enqueueOutbound({
          kind: "text",
          to: ownerId,
          text: `岗位建议「${sug.title}」的指令较长，未在卡片内完整展示；请打开岗位详情页核对完整指令后再批准。`,
          threadId: sug.threadId ?? null,
          roleId: sug.roleId,
          surfaceScope: "both",
          urgency: "push",
        });
        return;
      }
    }
  }
  try {
    const safeReqId = `card_${input.msgId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 128);
    await mutateRoleSuggestionControlPlane(deps, sug.roleId, {
      id: safeReqId,
      suggestionId: input.suggestionId,
      action: input.action,
      expectedCreatedAt,
    });
    const label =
      input.action === "accept" ? "已批准并执行" : input.action === "snooze" ? "已暂缓 24 小时" : "已忽略（30 天内不再提醒）";
    await enqueueOutbound({
      kind: "text",
      to: ownerId,
      text: `岗位建议「${sug.title}」${label}。`,
      threadId: sug.threadId ?? null,
      roleId: sug.roleId,
      surfaceScope: "both",
      urgency: "push",
    });
  } catch (err) {
    let msg = err instanceof WorkspaceError ? err.code : err instanceof Error ? err.message : String(err);
    if (err instanceof WorkspaceError) {
      const cyclePath = err.details?.cyclePath ?? err.details?.cycle;
      if (err.code === "dependency_cycle_detected" && Array.isArray(cyclePath)) {
        msg = `${err.code}（检测到依赖成环：${(cyclePath as string[]).join(" → ")}）`;
      } else if (err.code === "max_deps_exceeded") {
        msg = `${err.code}（超过单事项未满足前置依赖上限）`;
      } else if (err.code === "upstream_thread_archived") {
        msg = `${err.code}（上游前置事项已归档）`;
      }
    }
    await enqueueOutbound({
      kind: "text",
      to: ownerId,
      text: `处理岗位建议「${sug.title}」失败：${msg}`,
      threadId: sug.threadId ?? null,
      roleId: sug.roleId,
      surfaceScope: "both",
      urgency: "push",
    });
  }
}
