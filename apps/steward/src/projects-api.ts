// Stage 1 Projects and Thread dependency DAG HTTP handlers behind /app/api/*
// (session + CSRF + same-origin + sh_web_request idempotency; ADR-0011 §4.4).
import {
  DEP_EDGE_ID_RE,
  PROJECT_ID_RE,
  ProjectSetSpecSchema,
  ProjectSetStatusSchema,
  ProjectStatusSchema,
  ProjectUpsertSchema,
  ThreadDepAddSchema,
} from "@isaac2ingrid/protocol";
import { checkReplay, REQUEST_ID, saveReplay } from "./control-plane-replay.ts";
import type { PrDepObserverView } from "./dep-pr-observer.ts";
import {
  ProjectStoreError,
  type Ledger,
  type ProjectRow,
  type ProjectSpendSummary,
  type ThreadRow,
} from "./ledger.ts";
import { WorkspaceError } from "./workspace.ts";

const THREAD_ID_RE = /^[\w-]{1,128}$/;

export interface ProjectsApiDeps {
  ledger: Ledger;
  tx: <T>(fn: () => T) => T;
  now?: () => number;
  onChanged?: () => void;
  audit: (reason: string, detail: string) => void;
}

export interface ProjectThreadCounts {
  total: number;
  running: number;
  waiting_you: number;
  idle: number;
  archived: number;
  blocked: number;
  ready: number;
}

export interface ProjectControlPlaneItem extends ProjectRow {
  threadCounts: ProjectThreadCounts;
  associatedRoleIds: string[];
  /** Associated `active` Resident Roles currently skipping automatic wakes due to `dailyTokenCap` (ADR-0011 Decision 5). */
  cappedRoleIds: string[];
  spend7d: ProjectSpendSummary;
}

export function mapProjectStoreError(err: unknown): never {
  if (!(err instanceof ProjectStoreError)) throw err;
  switch (err.code) {
    case "project_not_found":
    case "role_not_found":
    case "profile_not_found":
    case "artifact_not_found":
    case "thread_not_found":
    case "dep_not_found":
      throw new WorkspaceError(err.code, 404, err.details);
    case "project_archived":
    case "project_stale":
    case "slug_conflict":
    case "role_archived":
    case "upstream_thread_archived":
    case "duplicate_dependency":
    case "dependency_cycle_detected":
    case "thread_project_mismatch":
      throw new WorkspaceError(err.code, 409, err.details);
    case "max_deps_exceeded":
    case "invalid_pr_url":
    case "invalid_blueprint_artifact":
    case "invalid_input":
    default:
      throw new WorkspaceError(err.code, 400, err.details);
  }
}

export interface ProjectControlPlaneEdge {
  edgeId: string;
  threadId: string;
  downstreamTitle: string;
  downstreamState: string;
  downstreamArchived: boolean;
  downstreamProjectId: string | null;
  dependsOnThreadId: string;
  upstreamTitle: string;
  upstreamState: string;
  upstreamArchived: boolean;
  upstreamProjectId: string | null;
  satisfyOn: "report_done" | "pr_merged" | "issue_closed" | "manual";
  satisfyRef: string | null;
  status: "blocking" | "satisfied";
  createdAt: number;
  createdBy: string;
  satisfiedAt: number | null;
  satisfiedReason: string | null;
  prObserver?: PrDepObserverView;
}

export function readProjectsControlPlane(
  ledger: Ledger,
  searchParams?: URLSearchParams,
  nowMs?: number,
) {
  const rawStatus = searchParams?.get("status");
  let projectRows: ProjectRow[];
  if (rawStatus !== null && rawStatus !== undefined && rawStatus !== "") {
    const parsedStatus = ProjectStatusSchema.safeParse(rawStatus);
    if (!parsedStatus.success) throw new WorkspaceError("bad_request", 400);
    projectRows = ledger.projects.list({ status: parsedStatus.data });
  } else {
    projectRows = ledger.projects.list({ includeArchived: true });
  }

  const allThreads = ledger.threads.list({ includeArchived: true });
  const threadsByProject = new Map<string, ThreadRow[]>();
  for (const thread of allThreads) {
    if (!thread.projectId) continue;
    const bucket = threadsByProject.get(thread.projectId);
    if (bucket) bucket.push(thread);
    else threadsByProject.set(thread.projectId, [thread]);
  }

  const depStatusByThread = ledger.deps.statusByThreads();
  const nonArchivedRoles = new Map(ledger.roles.list({ includeArchived: false }).map((r) => [r.roleId, r]));
  const roleUsageToday = ledger.telemetry.roleUsageToday(nowMs);
  const spendMap = ledger.projects.spend7dByProject(nowMs);
  const zeroSpend: ProjectSpendSummary = { stewardTokens: 0, stewardCostUsd: 0, workerTokens: 0, workerReportedCostUsd: 0 };

  const projects: ProjectControlPlaneItem[] = projectRows.map((project) => {
    const projectThreads = threadsByProject.get(project.projectId) ?? [];
    const counts: ProjectThreadCounts = { total: 0, running: 0, waiting_you: 0, idle: 0, archived: 0, blocked: 0, ready: 0 };
    const ownedRoleIds = new Set<string>();
    for (const thread of projectThreads) {
      if (thread.archived) {
        counts.archived += 1;
        continue;
      }
      counts.total += 1;
      if (thread.state === "running") counts.running += 1;
      else if (thread.state === "waiting_you") counts.waiting_you += 1;
      else counts.idle += 1;
      if (thread.ownerRoleId) ownedRoleIds.add(thread.ownerRoleId);
      const depStatus = depStatusByThread.get(thread.threadId);
      if (depStatus === "blocked") counts.blocked += 1;
      else if (depStatus === "ready") counts.ready += 1;
    }

    const associatedSet = new Set<string>();
    if (project.leadRoleId && nonArchivedRoles.has(project.leadRoleId)) associatedSet.add(project.leadRoleId);
    for (const roleId of [...ownedRoleIds].sort()) {
      if (nonArchivedRoles.has(roleId)) associatedSet.add(roleId);
    }
    const associatedRoleIds = [...associatedSet];
    const cappedRoleIds = associatedRoleIds.filter((roleId) => {
      const role = nonArchivedRoles.get(roleId);
      if (!role || role.status !== "active" || role.dailyTokenCap === null || role.dailyTokenCap < 0) return false;
      return (roleUsageToday.get(roleId)?.tokens ?? 0) >= role.dailyTokenCap;
    });

    return {
      ...project,
      threadCounts: counts,
      associatedRoleIds,
      cappedRoleIds,
      spend7d: spendMap.get(project.projectId) ?? { ...zeroSpend },
    };
  });

  const threadById = new Map(allThreads.map((t) => [t.threadId, t]));
  const allEdges = typeof ledger.deps?.listAll === "function" ? ledger.deps.listAll() : [];
  const prObservers =
    typeof ledger.deps?.describePrObservers === "function"
      ? ledger.deps.describePrObservers(allEdges, nowMs)
      : new Map<string, PrDepObserverView>();

  return {
    now: nowMs ?? Date.now(),
    projects,
    edges: allEdges.map((edge): ProjectControlPlaneEdge => {
      const down = threadById.get(edge.threadId) ?? ledger.threads.get(edge.threadId);
      const up = threadById.get(edge.dependsOnThreadId) ?? ledger.threads.get(edge.dependsOnThreadId);
      const prObserver = prObservers.get(edge.edgeId);
      return {
        edgeId: edge.edgeId,
        threadId: edge.threadId,
        downstreamTitle: down?.title ?? edge.threadId,
        downstreamState: down?.state ?? "idle",
        downstreamArchived: Boolean(down?.archived),
        downstreamProjectId: down?.projectId ?? null,
        dependsOnThreadId: edge.dependsOnThreadId,
        upstreamTitle: up?.title ?? edge.dependsOnThreadId,
        upstreamState: up?.state ?? "idle",
        upstreamArchived: Boolean(up?.archived),
        upstreamProjectId: up?.projectId ?? null,
        satisfyOn: edge.satisfyOn,
        satisfyRef: edge.satisfyRef,
        status: edge.status,
        createdAt: edge.createdAt,
        createdBy: edge.createdBy,
        satisfiedAt: edge.satisfiedAt,
        satisfiedReason: edge.satisfiedReason,
        ...(prObserver ? { prObserver } : {}),
      };
    }),
    threads: allThreads.map((t) => ({
      id: t.threadId,
      title: t.title,
      state: t.state,
      archived: Boolean(t.archived),
      projectId: t.projectId ?? null,
      pinnedRepoId: t.pinnedRepoId ?? null,
      ownerRoleId: t.ownerRoleId ?? null,
    })),
    repos: ledger.repos.list().map((r) => ({ repoId: r.repoId, name: r.name, deviceId: r.deviceId })),
    roles: [...nonArchivedRoles.values()].map((r) => ({
      roleId: r.roleId,
      slug: r.slug,
      name: r.name,
      status: r.status,
    })),
    profiles: (typeof ledger.profiles?.list === "function" ? ledger.profiles.list() : []).map((p) => ({
      profileId: p.profileId,
      label: p.label,
      roleKind: p.roleKind,
      enabled: p.enabled,
    })),
  };
}

export function mutateProjectsControlPlane(deps: ProjectsApiDeps, body: Record<string, unknown>): unknown {
  const { id, action } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof action !== "string") {
    throw new WorkspaceError("bad_request", 400);
  }
  const { id: _ignored, ...rest } = body;
  const key = `projects:${id}`;
  const reqSig = JSON.stringify(rest);
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  let result: unknown;
  try {
    result = deps.tx(() => {
      switch (action) {
        case "upsert": {
          const payloadObj =
            body.project !== undefined && typeof body.project === "object" && body.project !== null
              ? body.project
              : (() => {
                  const { action: _a, id: _i, ...fields } = body;
                  return fields;
                })();
          const validated = ProjectUpsertSchema.safeParse(payloadObj);
          if (!validated.success) throw new WorkspaceError("bad_request", 400, { issues: validated.error.issues });
          const hasRepoIds = (payloadObj as Record<string, unknown>).repoIds !== undefined;
          const { repoIds: _defaultedRepoIds, ...withoutRepoIds } = validated.data;
          const out = {
            ok: true,
            id,
            project: deps.ledger.projects.upsert(hasRepoIds ? validated.data : withoutRepoIds),
          };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        case "set_status": {
          const { action: _a, id: _i, ...fields } = body;
          const validated = ProjectSetStatusSchema.safeParse(fields);
          if (!validated.success) throw new WorkspaceError("bad_request", 400, { issues: validated.error.issues });
          const out = { ok: true, id, project: deps.ledger.projects.setStatus(validated.data) };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        case "set_spec": {
          const { action: _a, id: _i, ...fields } = body;
          const validated = ProjectSetSpecSchema.safeParse(fields);
          if (!validated.success) throw new WorkspaceError("bad_request", 400, { issues: validated.error.issues });
          const out = { ok: true, id, project: deps.ledger.projects.setSpec(validated.data) };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        default:
          throw new WorkspaceError("bad_request", 400);
      }
    });
  } catch (err) {
    mapProjectStoreError(err);
  }

  deps.onChanged?.();
  deps.audit("web_projects_mutated", action);
  return result;
}

export function mutateProjectThreadsControlPlane(
  deps: ProjectsApiDeps,
  projectId: string,
  body: Record<string, unknown>,
): unknown {
  if (!PROJECT_ID_RE.test(projectId)) throw new WorkspaceError("bad_request", 400);
  const { id, action, threadId } = body;
  if (
    typeof id !== "string" ||
    !REQUEST_ID.test(id) ||
    (action !== "attach" && action !== "detach") ||
    typeof threadId !== "string" ||
    !THREAD_ID_RE.test(threadId)
  ) {
    throw new WorkspaceError("bad_request", 400);
  }
  const { id: _ignored, ...rest } = body;
  const key = `project-threads:${id}`;
  const reqSig = JSON.stringify({ projectId, ...rest });
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  let result: unknown;
  try {
    result = deps.tx(() => {
      const actor = `user:web:${id}`;
      const updated =
        action === "attach"
          ? deps.ledger.projects.attachThread(projectId, threadId, actor)
          : deps.ledger.projects.detachThread(projectId, threadId, actor);
      const out = {
        ok: true,
        id,
        projectId,
        thread: { id: updated.threadId, title: updated.title, projectId: updated.projectId ?? null },
      };
      saveReplay(deps.ledger, key, reqSig, out);
      return out;
    });
  } catch (err) {
    mapProjectStoreError(err);
  }

  deps.onChanged?.();
  deps.audit("web_project_threads_mutated", `${projectId}:${action}:${threadId}`);
  return result;
}

export function readThreadDepsControlPlane(ledger: Ledger, searchParams: URLSearchParams) {
  const threadId = searchParams.get("threadId")?.trim() ?? "";
  if (!threadId || !THREAD_ID_RE.test(threadId)) throw new WorkspaceError("bad_request", 400);
  if (!ledger.threads.get(threadId)) throw new WorkspaceError("thread_not_found", 404);
  return { threadId, ...ledger.deps.forThread(threadId) };
}

export function mutateThreadDepsControlPlane(deps: ProjectsApiDeps, body: Record<string, unknown>): unknown {
  const { id, action } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof action !== "string") {
    throw new WorkspaceError("bad_request", 400);
  }
  const { id: _ignored, ...rest } = body;
  const key = `thread-deps:${id}`;
  const reqSig = JSON.stringify(rest);
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  let result: unknown;
  try {
    result = deps.tx(() => {
      switch (action) {
        case "add": {
          const { action: _a, id: _i, ...fields } = body;
          const validated = ThreadDepAddSchema.safeParse(fields);
          if (!validated.success) throw new WorkspaceError("bad_request", 400, { issues: validated.error.issues });
          const edge = deps.ledger.deps.add({
            threadId: validated.data.threadId,
            dependsOnThreadId: validated.data.dependsOnThreadId,
            satisfyOn: validated.data.satisfyOn,
            ...(validated.data.prUrl !== undefined ? { prUrl: validated.data.prUrl } : {}),
            ...(validated.data.satisfyRef !== undefined ? { satisfyRef: validated.data.satisfyRef } : {}),
            createdBy: `user:web:${id}`,
          });
          const status = deps.ledger.deps.statusOf(edge.threadId);
          const warning =
            edge.satisfyOn === "pr_merged" &&
            edge.satisfyRef &&
            !deps.ledger.deps.hasMergeObserver(edge.satisfyRef)
              ? ("no_merge_observer" as const)
              : undefined;
          const out = {
            ok: true,
            id,
            edge,
            depStatus: status.depStatus,
            blocking: status.blocking,
            ...(warning ? { warning } : {}),
          };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        case "remove": {
          const { edgeId } = body;
          if (typeof edgeId !== "string" || !DEP_EDGE_ID_RE.test(edgeId)) throw new WorkspaceError("bad_request", 400);
          const removed = deps.ledger.deps.remove(edgeId, id);
          const status = deps.ledger.deps.statusOf(removed.threadId);
          const out = { ok: true, id, removed, depStatus: status.depStatus, blocking: status.blocking };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        case "satisfy_manual": {
          const { edgeId } = body;
          if (typeof edgeId !== "string" || !DEP_EDGE_ID_RE.test(edgeId)) throw new WorkspaceError("bad_request", 400);
          const edge = deps.ledger.deps.satisfyManual(edgeId, id);
          const status = deps.ledger.deps.statusOf(edge.threadId);
          const out = { ok: true, id, edge, depStatus: status.depStatus, blocking: status.blocking };
          saveReplay(deps.ledger, key, reqSig, out);
          return out;
        }
        default:
          throw new WorkspaceError("bad_request", 400);
      }
    });
  } catch (err) {
    mapProjectStoreError(err);
  }

  deps.onChanged?.();
  deps.audit("web_thread_deps_mutated", action);
  return result;
}
