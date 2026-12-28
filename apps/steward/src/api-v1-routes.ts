// ADR-0018 Decision 2 & 3: Exact `/api/v1/*` route allowlist shared between the edge Worker
// (`index.ts`) and the Owner Durable Object (`api-v1.ts`). Unregistered paths or verbs return
// 404 at the edge without waking the DO.
import type { ApiTokenScope } from "./api-tokens.ts";

export type ApiV1RouteMatch =
  | { route: "status"; requiredScope: ApiTokenScope }
  | { route: "machines"; requiredScope: ApiTokenScope }
  | { route: "threads_list"; requiredScope: ApiTokenScope }
  | { route: "threads_create"; requiredScope: ApiTokenScope }
  | { route: "thread_detail"; requiredScope: ApiTokenScope; threadId: string }
  | { route: "workers_list"; requiredScope: ApiTokenScope }
  | { route: "artifact_detail"; requiredScope: ApiTokenScope; artifactId: string }
  | { route: "events"; requiredScope: ApiTokenScope }
  | { route: "worker_handoff"; requiredScope: ApiTokenScope; workerId: string }
  | { route: "worker_stop"; requiredScope: ApiTokenScope; workerId: string }
  | { route: "thread_stop"; requiredScope: ApiTokenScope; threadId: string }
  | { route: "turn_stop"; requiredScope: ApiTokenScope }
  | { route: "actions"; requiredScope: "dynamic_action" }
  | { route: "messages"; requiredScope: ApiTokenScope };

const THREAD_DETAIL_RE = /^\/api\/v1\/threads\/([\w-]{1,128})$/;
const THREAD_STOP_RE = /^\/api\/v1\/threads\/([\w-]{1,128})\/stop$/;
const WORKER_HANDOFF_RE = /^\/api\/v1\/workers\/([\w.-]{1,128})\/handoff$/;
const WORKER_STOP_RE = /^\/api\/v1\/workers\/([\w.-]{1,128})\/stop$/;
const ARTIFACT_DETAIL_RE = /^\/api\/v1\/artifacts\/([A-Za-z0-9_-]{1,128})$/;

export function matchApiV1Route(method: string, pathname: string): ApiV1RouteMatch | null {
  if (!pathname.startsWith("/api/v1/")) return null;
  const verb = method.toUpperCase();
  if (verb === "GET") {
    if (pathname === "/api/v1/status") return { route: "status", requiredScope: "read:status" };
    if (pathname === "/api/v1/machines") return { route: "machines", requiredScope: "read:status" };
    if (pathname === "/api/v1/threads") return { route: "threads_list", requiredScope: "read:status" };
    if (pathname === "/api/v1/workers") return { route: "workers_list", requiredScope: "read:status" };
    if (pathname === "/api/v1/events") return { route: "events", requiredScope: "read:status" };
    const threadMatch = THREAD_DETAIL_RE.exec(pathname);
    if (threadMatch) return { route: "thread_detail", requiredScope: "read:status", threadId: threadMatch[1]! };
    const artifactMatch = ARTIFACT_DETAIL_RE.exec(pathname);
    if (artifactMatch) return { route: "artifact_detail", requiredScope: "read:status", artifactId: artifactMatch[1]! };
    return null;
  }
  if (verb === "POST") {
    if (pathname === "/api/v1/threads") return { route: "threads_create", requiredScope: "write:conversations" };
    if (pathname === "/api/v1/messages") return { route: "messages", requiredScope: "write:conversations" };
    if (pathname === "/api/v1/actions") return { route: "actions", requiredScope: "dynamic_action" };
    if (pathname === "/api/v1/turn/stop") return { route: "turn_stop", requiredScope: "write:control" };
    const workerHandoff = WORKER_HANDOFF_RE.exec(pathname);
    if (workerHandoff) return { route: "worker_handoff", requiredScope: "write:control", workerId: workerHandoff[1]! };
    const workerStop = WORKER_STOP_RE.exec(pathname);
    if (workerStop) return { route: "worker_stop", requiredScope: "write:control", workerId: workerStop[1]! };
    const threadStop = THREAD_STOP_RE.exec(pathname);
    if (threadStop) return { route: "thread_stop", requiredScope: "write:control", threadId: threadStop[1]! };
    return null;
  }
  return null;
}

/** Checks if `pathname` matches any registered `/api/v1/*` path regardless of HTTP verb (for 405 vs 404). */
export function isKnownApiV1Path(pathname: string): boolean {
  return Boolean(matchApiV1Route("GET", pathname) || matchApiV1Route("POST", pathname));
}
