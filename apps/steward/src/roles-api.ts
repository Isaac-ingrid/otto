// Stage 1 Resident Roles and Inbound Routes HTTP handlers behind /app/api/*
// (session + CSRF + same-origin + sh_web_request idempotency).
import {
  InboundRouteUpsertSchema,
  ROLE_ID_RE,
  ResidentRoleUpsertSchema,
  RoleStatusSchema,
} from "@isaac2ingrid/protocol";
import { checkReplay, ENTITY_ID, REQUEST_ID, saveReplay } from "./control-plane-replay.ts";
import { inspectLaunchPlanSuggestion, type LaunchPlanLiveStatus } from "./fanout-plan-confirm.ts";
import { inspectStartWorkerSkillDrift, type SuggestionSkillDrift } from "./role-suggestion-restamp.ts";
import {
  extractSuggestionStoredProfileId,
  isRoleDepReadySuggestionLive,
  parseDepReadySuggestionDedupeKey,
  resolveDepReadyTarget,
  type DepReadyTargetView,
} from "./dep-ready-target.ts";
import {
  ROLE_BUILTIN_TEMPLATES,
  roleCoversRepo,
  type InboundRouteRow,
  type Ledger,
  type ResidentRoleRow,
  type RoleSuggestionRow,
} from "./ledger.ts";
import {
  formatRoleSuggestionSummary,
  mapRoleStoreError,
  mutateRoleSuggestionControlPlane,
  type RolesApiDeps,
} from "./role-suggestions-api.ts";
import { WorkspaceError, workspaceMessagesPage, type WorkspaceMessagesPageResult } from "./workspace.ts";
import { parseBeforeCursor } from "./workspace-subtopics-api.ts";

export { formatRoleSuggestionSummary, mutateRoleSuggestionControlPlane, type RolesApiDeps };

export function readRolesControlPlane(ledger: Ledger, isDeviceOnline?: (deviceId: string) => boolean) {
  const roleRows = ledger.roles.list({ includeArchived: true });
  const pendingCounts = ledger.roleSuggestions.pendingCountsByRole();
  const routes = ledger.inboundRoutes.list();
  const routines = ledger.routines.list();
  const allRoleNotes = ledger.notes.list({ layer: "role", includeAllRoles: true });
  const usageByRole = ledger.telemetry.roleUsageToday();
  const workerTokensByRole = ledger.telemetry.roleWorkerTokensToday();
  const routesByRole = new Map<string, InboundRouteRow[]>();
  for (const rt of routes) {
    const list = routesByRole.get(rt.targetRoleId) ?? [];
    list.push(rt);
    routesByRole.set(rt.targetRoleId, list);
  }
  const routinesMap = new Map<string, ReturnType<Ledger["routines"]["list"]>>();
  for (const rtn of routines) {
    if (!rtn.roleId || rtn.status === "cancelled") continue;
    const list = routinesMap.get(rtn.roleId) ?? [];
    list.push(rtn);
    routinesMap.set(rtn.roleId, list);
  }
  const notesMap = new Map<string, ReturnType<Ledger["notes"]["list"]>>();
  for (const note of allRoleNotes) {
    if (!note.scopeRoleId) continue;
    const list = notesMap.get(note.scopeRoleId) ?? [];
    list.push(note);
    notesMap.set(note.scopeRoleId, list);
  }
  const suggestionsByRole: Record<
    string,
    Array<
      RoleSuggestionRow & {
        actionSummary: ReturnType<typeof formatRoleSuggestionSummary> | null;
        depReady?: DepReadyTargetView;
        launchPlan?: LaunchPlanLiveStatus;
        skillDrift?: SuggestionSkillDrift;
      }
    >
  > = {};
  const notesByRole: Record<string, ReturnType<Ledger["notes"]["list"]>> = {};
  const routinesByRole: Record<string, ReturnType<Ledger["routines"]["list"]>> = {};

  const roles = roleRows.map((role) => {
    const roleSuggestions = ledger.roleSuggestions.list(role.roleId).map((s) => {
      const depKey = parseDepReadySuggestionDedupeKey(s.dedupeKey);
      const depThread = depKey ? ledger.threads.get(depKey.threadId) : null;
      const depLive = depKey ? isRoleDepReadySuggestionLive(ledger, role, depThread, depKey.edgeId) : false;
      const depReady =
        depKey && depLive && depThread
          ? resolveDepReadyTarget({
              ledger,
              thread: depThread,
              edgeId: depKey.edgeId,
              role,
              preferredProfileId: extractSuggestionStoredProfileId(s),
              isDeviceOnline,
            })
          : undefined;
      const hideStaleDepAction = Boolean(depKey && s.status === "pending" && !depLive);
      const launchPlan =
        s.proposedAction?.kind === "launch_plan" && (s.status === "pending" || s.status === "snoozed")
          ? inspectLaunchPlanSuggestion(ledger, role, s.proposedAction, isDeviceOnline)
          : undefined;
      const skillDrift =
        !depKey && s.proposedAction?.kind === "start_worker" && (s.status === "pending" || s.status === "snoozed")
          ? inspectStartWorkerSkillDrift(ledger, role, s.proposedAction)
          : null;
      return {
        ...s,
        actionSummary:
          !hideStaleDepAction && s.proposedAction ? formatRoleSuggestionSummary(ledger, role, s.proposedAction) : null,
        ...(depReady ? { depReady } : {}),
        ...(launchPlan ? { launchPlan } : {}),
        ...(skillDrift ? { skillDrift } : {}),
      };
    });
    suggestionsByRole[role.roleId] = roleSuggestions;
    const roleRoutes = routesByRole.get(role.roleId) ?? [];
    const roleRoutines = routinesMap.get(role.roleId) ?? [];
    routinesByRole[role.roleId] = roleRoutines;
    notesByRole[role.roleId] = notesMap.get(role.roleId) ?? [];
    const today = usageByRole.get(role.roleId) ?? { costUsd: 0, tokens: 0 };
    return {
      ...role,
      playbook:ledger.playbook.list(role.roleId).filter(e => e.status==='active' || e.status==='proposed'),
      pendingSuggestions: pendingCounts.get(role.roleId) ?? 0,
      routeCount: roleRoutes.length,
      routineCount: roleRoutines.length,
      todayTokens: today.tokens,
      todayCostUsd: today.costUsd,
      todayWorkerTokens: workerTokensByRole.get(role.roleId) ?? 0,
      skillBindings: ledger.roleSkills
        .bindingsRawForRole(role.roleId)
        .map(({ markdown: _omit, ...rest }) => rest),
    };
  });

  return {
    roles,
    suggestionsByRole,
    notesByRole,
    routinesByRole,
    routes,
    templates: ROLE_BUILTIN_TEMPLATES,
    repos: ledger.repos.list(),
    profiles: ledger.profiles.list(),
    managedSkills: ledger.roleSkills.list(),
  };
}

export function readRoleMessagesPage(
  ledger: Ledger,
  roleId: string,
  searchParams: URLSearchParams,
  parseBoundedIntParam: (raw: string | null, min: number, max: number, fallback: number) => number,
): WorkspaceMessagesPageResult {
  if (!ROLE_ID_RE.test(roleId) || !ledger.roles.get(roleId)) {
    throw new WorkspaceError("role_not_found", 404);
  }
  const cursor = parseBeforeCursor(searchParams.get("before"));
  const limit = parseBoundedIntParam(searchParams.get("limit"), 5, 100, 50);
  return workspaceMessagesPage({
    ledger,
    roleId,
    mode: "all",
    ...cursor,
    limit,
  });
}

export async function mutateRolesControlPlane(deps: RolesApiDeps, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const { id, action } = body;
  if (typeof action !== "string") throw new WorkspaceError("bad_request", 400);

  // Dry-run executes read-only without ledger writes or sh_web_request persistence (§6).
  if (action === "dry_run") {
    const { roleId, soulText, name, sampleEvent } = body;
    if (typeof sampleEvent !== "string" || !sampleEvent.trim() || sampleEvent.length > 8_000) {
      throw new WorkspaceError("bad_request", 400);
    }
    let roleName = typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : "Otto Role";
    let charter = typeof soulText === "string" ? soulText.trim() : "";
    let cleanRoleId: string | null = null;
    if (typeof roleId === "string" && roleId.trim()) {
      cleanRoleId = roleId.trim();
      if (!ROLE_ID_RE.test(cleanRoleId)) throw new WorkspaceError("bad_request", 400);
      const found = deps.ledger.roles.get(cleanRoleId);
      if (!found) throw new WorkspaceError("role_not_found", 404);
      roleName = found.name;
      if (!charter) charter = found.soulText;
    }
    if (!charter || charter.length > 4_000) throw new WorkspaceError("bad_request", 400);
    if (deps.budget?.().over) {
      throw new WorkspaceError("budget_exceeded", 409);
    }
    if (deps.completeBackgroundText) {
      const output = await deps.completeBackgroundText({
        systemPrompt: `你是 Otto · ${roleName}。以下只是演练推演，不调用任何工具也不修改账本。\n岗位职责：${charter}`,
        userPrompt: sampleEvent.trim(),
        signal: signal ?? new AbortController().signal,
        maxTokens: 600,
        telemetry: {
          category: "chat",
          kind: "other",
          operationId: cleanRoleId ? `role-dryrun:${cleanRoleId}` : "role-dryrun",
        },
      });
      return { ok: true, dryRun: true, output: output ?? "", readOnly: true };
    }
    return {
      ok: true,
      dryRun: true,
      readOnly: true,
      output: `[dry-run · ${roleName}] charterChars=${charter.length} sampleChars=${sampleEvent.trim().length}`,
    };
  }

  if (typeof id !== "string" || !REQUEST_ID.test(id)) throw new WorkspaceError("bad_request", 400);
  const { id: _ignored, ...rest } = body;
  const key = `roles:${id}`;
  const reqSig = JSON.stringify(rest);
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  let postCommitAbortSessionId: string | null = null;
  let postCommitCancelledSubRuns: Array<{ piSessionId: string; operationId: string }> = [];
  let result: unknown;

  try {
    result = deps.tx(() => {
      switch (action) {
        case "upsert": {
          const payloadObj =
            body.role !== undefined && typeof body.role === "object" && body.role !== null
              ? body.role
              : (() => {
                  const { action: _a, id: _i, ...fields } = body;
                  return fields;
                })();
          const validated = ResidentRoleUpsertSchema.safeParse(payloadObj);
          if (!validated.success) {
            throw new WorkspaceError("bad_request", 400, { issues: validated.error.issues });
          }
          const data = validated.data;
          if (data.scopeMode === "selected_repos") {
            const knownRepos = new Set(deps.ledger.repos.list().map((r) => r.repoId));
            for (const repoId of data.scopedRepoIds) {
              if (!knownRepos.has(repoId)) throw new WorkspaceError("repo_not_found", 404, { repoId });
            }
          }
          if (data.workerProfileId && !deps.ledger.profiles.get(data.workerProfileId)) {
            throw new WorkspaceError("profile_not_found", 404, { profileId: data.workerProfileId });
          }
          const role = deps.ledger.roles.upsert(data);
          const out = { ok: true, id, role };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        case "seed_template": {
          const { templateId, withRoute } = body;
          if (templateId !== "pr-gatekeeper" && templateId !== "ci-sentinel") {
            throw new WorkspaceError("template_not_found", 404);
          }
          if (withRoute !== undefined && typeof withRoute !== "boolean") {
            throw new WorkspaceError("bad_request", 400);
          }
          const seeded = deps.ledger.roles.seedTemplate(templateId, { ...(withRoute !== undefined ? { withRoute } : {}) });
          const out = { ok: true, id, ...seeded };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        case "set_status": {
          const { roleId, status, successorRoleId, expandScope } = body;
          if (typeof roleId !== "string" || !ROLE_ID_RE.test(roleId)) throw new WorkspaceError("bad_request", 400);
          const parsedStatus = RoleStatusSchema.safeParse(status);
          if (!parsedStatus.success) throw new WorkspaceError("bad_request", 400);
          if (successorRoleId !== undefined && successorRoleId !== null && (typeof successorRoleId !== "string" || !ROLE_ID_RE.test(successorRoleId))) {
            throw new WorkspaceError("bad_request", 400);
          }
          if (expandScope !== undefined && typeof expandScope !== "boolean") throw new WorkspaceError("bad_request", 400);
          const transition = deps.ledger.roles.setStatus({
            roleId,
            status: parsedStatus.data,
            ...(typeof successorRoleId === "string" ? { successorRoleId } : {}),
            ...(expandScope === true ? { expandScope: true } : {}),
          });
          postCommitAbortSessionId = transition.abortedSessionId;
          postCommitCancelledSubRuns = transition.cancelledSubSessionRuns;
          const out = {
            ok: true,
            id,
            role: transition.role,
            transferredThreadIds: transition.transferredThreadIds,
          };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        default:
          throw new WorkspaceError("bad_request", 400);
      }
    });
  } catch (err) {
    mapRoleStoreError(err);
  }

  if (postCommitAbortSessionId && deps.abortPiSession) {
    await deps.abortPiSession(postCommitAbortSessionId);
  }
  if (postCommitCancelledSubRuns.length > 0 && deps.abortPiOperation) {
    for (const sub of postCommitCancelledSubRuns) {
      await deps.abortPiOperation(sub.piSessionId, sub.operationId);
    }
  }
  deps.onChanged?.();
  deps.audit("web_roles_mutated", action);
  return result;
}

export function readInboundRoutesControlPlane(ledger: Ledger): {
  routes: InboundRouteRow[];
  roles: ResidentRoleRow[];
  repos: ReturnType<Ledger["repos"]["list"]>;
} {
  return {
    routes: ledger.inboundRoutes.list(),
    roles: ledger.roles.list({ includeArchived: true }),
    repos: ledger.repos.list(),
  };
}

export function mutateInboundRoutesControlPlane(deps: RolesApiDeps, body: Record<string, unknown>): unknown {
  const { id, action } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof action !== "string") {
    throw new WorkspaceError("bad_request", 400);
  }
  const key = `routes:${id}`;
  const { id: _ignored, ...rest } = body;
  const reqSig = JSON.stringify(rest);
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  try {
    const result = deps.tx(() => {
      switch (action) {
        case "upsert": {
          const payloadObj =
            body.route !== undefined && typeof body.route === "object" && body.route !== null
              ? body.route
              : (() => {
                  const { action: _a, id: _i, ...fields } = body;
                  return fields;
                })();
          const validated = InboundRouteUpsertSchema.safeParse(payloadObj);
          if (!validated.success) {
            throw new WorkspaceError("bad_request", 400, { issues: validated.error.issues });
          }
          const data = validated.data;
          // Slack routes are minted with an installation and cannot be repurposed.
          if (data.source === "slack" || data.routeId?.startsWith("slack_")) throw new WorkspaceError("bad_request", 400);
          if (data.repoId) {
            const known = deps.ledger.repos.list().some((r) => r.repoId === data.repoId);
            if (!known) throw new WorkspaceError("repo_not_found", 404, { repoId: data.repoId });
          }
          const role = deps.ledger.roles.get(data.targetRoleId);
          if (!role || role.status === "archived") {
            throw new WorkspaceError("role_not_found", 404, { roleId: data.targetRoleId });
          }
          if (data.repoId) {
            if (!roleCoversRepo(role, data.repoId)) {
              throw new WorkspaceError("scope_violation", 403, { repoId: data.repoId, roleId: role.roleId });
            }
          } else if (
            !(data.source === "linear" || (data.source.startsWith("generic:") && data.repoPattern.trim() === "*")) &&
            role.scopeMode === "selected_repos" &&
            !data.repoPattern.includes("*")
          ) {
            // Exact slug patterns across 1+ machines must cover all matching repos or bind repoId explicitly.
            const matchedRepoIds = deps.ledger.repos.resolveBySlug(data.repoPattern);
            const uncovered = matchedRepoIds.filter((repoId) => !roleCoversRepo(role, repoId));
            if (uncovered.length > 0) {
              throw new WorkspaceError("scope_violation", 403, { repoIds: uncovered, roleId: role.roleId });
            }
          }
          const route = deps.ledger.inboundRoutes.upsert(data);
          const out = { ok: true, id, route };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        case "toggle": {
          const { routeId, enabled } = body;
          if (typeof routeId !== "string" || !ENTITY_ID.test(routeId) || typeof enabled !== "boolean") {
            throw new WorkspaceError("bad_request", 400);
          }
          const route = deps.ledger.inboundRoutes.setEnabled(routeId, enabled);
          const out = { ok: true, id, route };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        case "delete": {
          const { routeId } = body;
          if (typeof routeId !== "string" || !ENTITY_ID.test(routeId)) {
            throw new WorkspaceError("bad_request", 400);
          }
          const deleted = deps.ledger.inboundRoutes.delete(routeId);
          if (!deleted) throw new WorkspaceError("route_not_found", 404);
          const out = { ok: true, id, deleted: true, routeId };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        default:
          throw new WorkspaceError("bad_request", 400);
      }
    });
    deps.onChanged?.();
    deps.audit("web_inbound_routes_mutated", action);
    return result;
  } catch (err) {
    mapRoleStoreError(err);
  }
}
