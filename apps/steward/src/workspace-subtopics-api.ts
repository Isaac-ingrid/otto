// ADR-0023 & ADR-0025 Stage 1: Workspace HTTP handlers for cursor-paginated message feeds,
// explicit sub-topic Thread creation & metadata editing (including Project attachment),
// and tool-less `/btw` side-ask requests.
import { PROJECT_ID_RE, ROLE_ID_RE } from "@isaac2ingrid/protocol";
import type { Ledger } from "./ledger.ts";
import { mapProjectStoreError } from "./projects-api.ts";
import { WorkspaceError, workspaceMessagesPage, type WorkspaceMessagesPageResult } from "./workspace.ts";
import { CARD_ID, REQUEST_ID, THREAD_ID, readJson, type WorkspaceApiDeps } from "./workspace-api.ts";

export function parseBeforeCursor(raw: string | null): { beforeAt?: number; beforeId?: string } {
  if (raw === null || raw.trim() === "") return {};
  const sep = raw.indexOf(":");
  if (sep <= 0) throw new WorkspaceError("bad_request", 400);
  const atPart = raw.slice(0, sep);
  const idPart = raw.slice(sep + 1);
  if (!/^\d+$/.test(atPart) || !idPart || !CARD_ID.test(idPart)) {
    throw new WorkspaceError("bad_request", 400);
  }
  const beforeAt = Number(atPart);
  if (!Number.isSafeInteger(beforeAt) || beforeAt < 0) throw new WorkspaceError("bad_request", 400);
  return { beforeAt, beforeId: idPart };
}

export function readWorkspaceMessagesPage(
  ledger: Ledger,
  searchParams: URLSearchParams,
  threadId: string | null,
  parseBoundedIntParam: (raw: string | null, min: number, max: number, fallback: number) => number,
): WorkspaceMessagesPageResult {
  if (threadId !== null && !ledger.threads.get(threadId)) {
    throw new WorkspaceError("thread_not_found", 404);
  }
  const rawMode = searchParams.get("mode");
  if (rawMode !== null && rawMode !== "" && rawMode !== "focused" && rawMode !== "all") {
    throw new WorkspaceError("bad_request", 400);
  }
  const mode: "focused" | "all" = threadId !== null ? "all" : (rawMode === "all" ? "all" : "focused");
  const cursor = parseBeforeCursor(searchParams.get("before"));
  const limit = parseBoundedIntParam(searchParams.get("limit"), 5, 100, threadId !== null ? 50 : 60);
  return workspaceMessagesPage({
    ledger,
    threadId,
    mode,
    ...cursor,
    limit,
  });
}

export async function handleCreateThreadRequest(
  request: Request,
  deps: WorkspaceApiDeps,
): Promise<{ status: number; body: unknown }> {
  const body = await readJson(request);
  const { id, title, goal, pinnedRepoId, projectId } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id)) throw new WorkspaceError("bad_request", 400);
  if (typeof title !== "string" || !title.trim() || [...title.trim()].length > 160) {
    throw new WorkspaceError("bad_request", 400);
  }
  if (goal !== undefined && goal !== null && (typeof goal !== "string" || [...goal].length > 2000)) {
    throw new WorkspaceError("bad_request", 400);
  }
  let resolvedRepoId: string | null = null;
  if (pinnedRepoId !== undefined && pinnedRepoId !== null && pinnedRepoId !== "") {
    if (typeof pinnedRepoId !== "string" || pinnedRepoId.length > 512) {
      throw new WorkspaceError("bad_request", 400);
    }
    if (!deps.ledger.repos.list().some((r) => r.repoId === pinnedRepoId)) {
      throw new WorkspaceError("repo_not_found", 404);
    }
    resolvedRepoId = pinnedRepoId;
  }
  let resolvedProjectId: string | null = null;
  if (projectId !== undefined && projectId !== null && projectId !== "") {
    if (typeof projectId !== "string" || !PROJECT_ID_RE.test(projectId)) {
      throw new WorkspaceError("bad_request", 400);
    }
    resolvedProjectId = projectId;
  }
  const cleanTitle = title.trim();
  const cleanGoal = typeof goal === "string" ? goal.trim() : "";
  const key = `thread-create:${id}`;
  const reqSig = JSON.stringify({
    title: cleanTitle,
    goal: cleanGoal,
    pinnedRepoId: resolvedRepoId,
    projectId: resolvedProjectId,
  });
  const previous = deps.ledger.webRequests.get(key);
  if (previous) {
    const parsedPrev = JSON.parse(previous.payload) as { req?: string; res?: unknown };
    if (parsedPrev.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
    if (previous.status === "done" && parsedPrev.res !== undefined) return { status: 201, body: parsedPrev.res };
  }
  const tx = deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn());
  const res = tx(() => {
    if (resolvedProjectId !== null) {
      const proj = deps.ledger.projects.get(resolvedProjectId);
      if (!proj) throw new WorkspaceError("project_not_found", 404);
      if (proj.status === "archived") throw new WorkspaceError("project_archived", 409);
    }
    const created = deps.ledger.threads.create({
      title: cleanTitle,
      goal: cleanGoal,
      kind: "topic",
      pinnedRepoId: resolvedRepoId,
      projectId: resolvedProjectId,
    });
    const payload = {
      ok: true,
      id,
      thread: {
        id: created.threadId,
        title: created.title,
        goal: created.goal,
        kind: created.kind ?? "topic",
        pinnedRepoId: created.pinnedRepoId ?? null,
        ...(projectId !== undefined || created.projectId
          ? { projectId: created.projectId ?? null }
          : {}),
      },
    };
    deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig, res: payload }));
    deps.ledger.webRequests.complete(key);
    return payload;
  });
  deps.controlPlane?.onChanged?.();
  deps.audit("web_thread_created", `${res.thread.id}:${cleanTitle}`);
  return { status: 201, body: res };
}

export async function handlePatchThreadRequest(
  request: Request,
  targetId: string,
  deps: WorkspaceApiDeps,
): Promise<{ status: number; body: unknown }> {
  if (request.method !== "PATCH") return { status: 405, body: { error: "method_not_allowed" } };
  if (!deps.ledger.threads.get(targetId)) return { status: 404, body: { error: "thread_not_found" } };
  const body = await readJson(request);
  const { id, title, goal, pinnedRepoId, projectId } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id)) throw new WorkspaceError("bad_request", 400);
  const patch: {
    title?: string;
    goal?: string | null;
    pinnedRepoId?: string | null;
    projectId?: string | null;
  } = {};
  if (title !== undefined) {
    if (typeof title !== "string" || !title.trim() || [...title.trim()].length > 160) {
      throw new WorkspaceError("bad_request", 400);
    }
    patch.title = title.trim();
  }
  if (goal !== undefined) {
    if (goal !== null && (typeof goal !== "string" || [...goal].length > 2000)) {
      throw new WorkspaceError("bad_request", 400);
    }
    patch.goal = typeof goal === "string" ? goal.trim() : null;
  }
  if (pinnedRepoId !== undefined) {
    if (pinnedRepoId === null || pinnedRepoId === "") {
      patch.pinnedRepoId = null;
    } else if (typeof pinnedRepoId === "string" && pinnedRepoId.length <= 512) {
      if (!deps.ledger.repos.list().some((r) => r.repoId === pinnedRepoId)) {
        throw new WorkspaceError("repo_not_found", 404);
      }
      patch.pinnedRepoId = pinnedRepoId;
    } else {
      throw new WorkspaceError("bad_request", 400);
    }
  }
  if (projectId !== undefined) {
    if (projectId === null || projectId === "") {
      patch.projectId = null;
    } else if (typeof projectId === "string" && PROJECT_ID_RE.test(projectId)) {
      patch.projectId = projectId;
    } else {
      throw new WorkspaceError("bad_request", 400);
    }
  }
  if (Object.keys(patch).length === 0) throw new WorkspaceError("bad_request", 400);
  const key = `thread-patch:${id}`;
  const reqSig = JSON.stringify({ threadId: targetId, patch });
  const previous = deps.ledger.webRequests.get(key);
  if (previous) {
    const parsedPrev = JSON.parse(previous.payload) as { req?: string; res?: unknown };
    if (parsedPrev.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
    if (previous.status === "done" && parsedPrev.res !== undefined) return { status: 200, body: parsedPrev.res };
  }
  const tx = deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn());
  let res: unknown;
  try {
    res = tx(() => {
      const before = deps.ledger.threads.get(targetId);
      if (!before) throw new WorkspaceError("thread_not_found", 404);
      const { projectId: nextProjectId, ...metaPatch } = patch;
      if (Object.keys(metaPatch).length > 0) {
        deps.ledger.threads.update(targetId, metaPatch);
      }
      if (nextProjectId !== undefined) {
        const actor = `user:web:${id}`;
        if (nextProjectId !== null) {
          if (nextProjectId !== before.projectId) deps.ledger.projects.attachThread(nextProjectId, targetId, actor);
        } else if (before.projectId) {
          if (deps.ledger.projects.get(before.projectId)) {
            deps.ledger.projects.detachThread(before.projectId, targetId, actor);
          } else {
            deps.ledger.threads.update(targetId, { projectId: null });
          }
        }
      }
      const updated = deps.ledger.threads.get(targetId)!;
      const payload = {
        ok: true,
        id,
        thread: {
          id: updated.threadId,
          title: updated.title,
          goal: updated.goal,
          kind: updated.kind ?? "matter",
          pinnedRepoId: updated.pinnedRepoId ?? null,
          ...(projectId !== undefined || updated.projectId
            ? { projectId: updated.projectId ?? null }
            : {}),
        },
      };
      deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig, res: payload }));
      deps.ledger.webRequests.complete(key);
      return payload;
    });
  } catch (err) {
    mapProjectStoreError(err);
  }
  deps.controlPlane?.onChanged?.();
  deps.audit("web_thread_updated", targetId);
  return { status: 200, body: res };
}

export async function handleSideAskRequest(
  request: Request,
  deps: WorkspaceApiDeps,
): Promise<{ status: number; body: unknown }> {
  const { id, threadId, roleId, question } = await readJson(request);
  if (typeof id !== "string" || !REQUEST_ID.test(id)) throw new WorkspaceError("bad_request");
  if (typeof question !== "string" || !question.trim() || [...question.trim()].length > 4_000) {
    throw new WorkspaceError("bad_request");
  }
  let cleanThreadId: string | null = null;
  if (threadId !== undefined && threadId !== null && threadId !== "") {
    if (typeof threadId !== "string" || !THREAD_ID.test(threadId)) throw new WorkspaceError("bad_request");
    if (!deps.ledger.threads.get(threadId)) throw new WorkspaceError("thread_not_found", 404);
    cleanThreadId = threadId;
  }
  let cleanRoleId: string | null = null;
  if (roleId !== undefined && roleId !== null && roleId !== "") {
    if (typeof roleId !== "string" || !ROLE_ID_RE.test(roleId)) throw new WorkspaceError("bad_request");
    const role = deps.ledger.roles.get(roleId);
    if (!role) throw new WorkspaceError("role_not_found", 404);
    if (role.status === "archived") throw new WorkspaceError("role_archived", 409);
    cleanRoleId = roleId;
  }
  if (cleanThreadId && cleanRoleId) throw new WorkspaceError("bad_request");
  return {
    status: 200,
    body: await deps.sideAsk!(
      { id, threadId: cleanThreadId, ...(cleanRoleId ? { roleId: cleanRoleId } : {}), question: question.trim() },
      request.signal,
    ),
  };
}
