// Exact route registry for `/app/api/*` (Batch 1 §3.1).
// Used prior to session authentication in `web.ts` so unauthenticated probes to unknown `/app/api/*`
// paths or unsupported HTTP verbs return 404 rather than a false-positive 401 `auth_required`,
// while authenticated requests continue through `handleWorkspaceApi` (preserving 405 semantics).

export interface WorkspaceApiRouteProbe {
  readonly method: "GET" | "POST" | "PATCH" | "PUT";
  readonly path: string;
}

const WORKSPACE_API_GET_PATHS = new Set<string>([
  "/app/api/workspace",
  "/app/api/diagnostics/bundle",
  "/app/api/search",
  "/app/api/telemetry",
  "/app/api/messages/around",
  "/app/api/messages/page",
  "/app/api/settings",
  "/app/api/settings/continuation",
  "/app/api/settings/quiet-policy",
  "/app/api/settings/auto-handoff",
  "/app/api/settings/auto-share",
  "/app/api/settings/api-tokens",
  "/app/api/settings/external",
  "/app/api/sessions",
  "/app/api/memory",
  "/app/api/profiles",
  "/app/api/recipes",
  "/app/api/roles",
  "/app/api/role-skills",
  "/app/api/inbound-routes",
  "/app/api/inbound-sources",
  "/app/api/projects",
  "/app/api/thread-deps",
  "/app/api/ops",
  "/app/api/machine-stats",
  "/app/api/runs",
  "/app/api/artifacts",
  "/app/api/artifacts/shares",
  "/app/api/schedules",
]);

const WORKSPACE_API_GET_PATTERNS: readonly RegExp[] = [
  /^\/app\/api\/thread-cleanups\/[\w-]{1,128}$/,
  /^\/app\/api\/threads\/[\w-]{1,128}\/cleanup-impact$/,
  /^\/app\/api\/threads\/[\w-]{1,128}\/constraints$/,
  /^\/app\/api\/threads\/[\w-]{1,128}\/messages$/,
  /^\/app\/api\/roles\/[\w-]{1,128}\/messages$/,
  /^\/app\/api\/role-skills\/[A-Za-z0-9_-]{1,128}$/,
  /^\/app\/api\/machines\/[\w-]{1,128}\/worktrees\/audit$/,
  /^\/app\/api\/machines\/[\w-]{1,128}\/accounts$/,
  /^\/app\/api\/artifacts\/[A-Za-z0-9_-]{1,128}\/frame-url$/,
];

const WORKSPACE_API_PATCH_PATTERNS: readonly RegExp[] = [
  /^\/app\/api\/threads\/[\w-]{1,128}\/workflow$/,
  /^\/app\/api\/threads\/[\w-]{1,128}$/,
];

const WORKSPACE_API_PUT_PATHS = new Set<string>([
  "/app/api/settings/continuation",
  "/app/api/settings/quiet-policy",
  "/app/api/settings/auto-handoff",
  "/app/api/settings/auto-share",
]);

const WORKSPACE_API_POST_PATHS = new Set<string>([
  "/app/api/delegations/readonly",
  "/app/api/threads",
  "/app/api/threads/archive-preview",
  "/app/api/threads/archive-batch",
  "/app/api/settings/webauthn/register/options",
  "/app/api/settings/webauthn/register/verify",
  "/app/api/settings/webauthn/remove",
  "/app/api/settings/api-tokens",
  "/app/api/settings/external",
  "/app/api/push/subscribe",
  "/app/api/push/unsubscribe",
  "/app/api/push/test",
  "/app/api/pairing",
  "/app/api/screenshot-review",
  "/app/api/artifacts/feedback",
  "/app/api/artifacts/evidence-review",
  "/app/api/settings/model/backup",
  "/app/api/settings/model/selection",
  "/app/api/settings/model/import",
  "/app/api/settings/model/test",
  "/app/api/settings/agent-model",
  "/app/api/settings/agent-model/refresh",
  "/app/api/settings/model/draft",
  "/app/api/settings/model",
  "/app/api/machines/revoke",
  "/app/api/machines/directories",
  "/app/api/machines/directories/browse",
  "/app/api/sessions/revoke",
  "/app/api/messages",
  "/app/api/handoff",
  "/app/api/actions",
  "/app/api/turn/stop",
  "/app/api/side-ask",
  "/app/api/logout",
  "/app/api/memory",
  "/app/api/profiles",
  "/app/api/recipes",
  "/app/api/roles",
  "/app/api/role-skills",
  "/app/api/inbound-routes",
  "/app/api/inbound-sources",
  "/app/api/projects",
  "/app/api/thread-deps",
  "/app/api/playbook",
  "/app/api/council",
  "/app/api/intent-watches",
  "/app/api/fanouts/cancel",
  "/app/api/fanouts/draft-plan",
  "/app/api/ops",
  "/app/api/schedules",
]);

const WORKSPACE_API_POST_PATTERNS: readonly RegExp[] = [
  /^\/app\/api\/workers\/[\w.-]{1,128}\/(?:diff|review|stop|reconcile|checkpoint|distill|cold-handoff|handoff)$/,
  /^\/app\/api\/threads\/[\w-]{1,128}\/(?:archive|delete|stop|read|rotate-session|takeover|constraints)$/,
  /^\/app\/api\/repos\/skills\/(?:list|read|write|delete)$/,
  /^\/app\/api\/pr-watches\/[A-Za-z0-9_-]{1,80}\/diagnosis$/,
  /^\/app\/api\/machines\/[\w-]{1,128}\/worktrees\/cleanup$/,
  /^\/app\/api\/machines\/[\w-]{1,128}\/accounts$/,
  /^\/app\/api\/roles\/[\w-]{1,128}\/(?:suggestions|skills|rotate-session)$/,
  /^\/app\/api\/projects\/[\w-]{1,128}\/threads$/,
  /^\/app\/api\/artifacts\/[A-Za-z0-9_-]{1,128}\/share$/,
  /^\/app\/api\/artifacts\/shares\/[A-Za-z0-9_-]{1,128}\/revoke$/,
];

/** Canonical sample probes covering every static and dynamic route registered in `workspace-api.ts`. */
export const WORKSPACE_API_ROUTE_PROBES: readonly WorkspaceApiRouteProbe[] = [
  ...[...WORKSPACE_API_GET_PATHS].map((path): WorkspaceApiRouteProbe => ({ method: "GET", path })),
  { method: "GET", path: "/app/api/thread-cleanups/job_probe" },
  { method: "POST", path: "/app/api/threads/t_probe/delete" },
  { method: "GET", path: "/app/api/threads/t_probe/cleanup-impact" },
  { method: "GET", path: "/app/api/threads/t_probe/constraints" },
  { method: "POST", path: "/app/api/threads/t_probe/constraints" },
  { method: "GET", path: "/app/api/threads/t_probe/messages" },
  { method: "GET", path: "/app/api/roles/role_probe/messages" },
  { method: "GET", path: "/app/api/role-skills/skl_probe" },
  { method: "GET", path: "/app/api/machines/dev_probe/worktrees/audit" },
  { method: "GET", path: "/app/api/machines/dev_probe/accounts" },
  { method: "GET", path: "/app/api/artifacts/art_probe/frame-url" },
  { method: "PATCH", path: "/app/api/threads/t_probe/workflow" },
  { method: "PATCH", path: "/app/api/threads/t_probe" },
  ...[...WORKSPACE_API_POST_PATHS]
    .filter((path) => path !== "/app/api/logout")
    .map((path): WorkspaceApiRouteProbe => ({ method: "POST", path })),
  { method: "POST", path: "/app/api/workers/w_probe/diff" },
  { method: "POST", path: "/app/api/workers/w_probe/review" },
  { method: "POST", path: "/app/api/workers/w_probe/stop" },
  { method: "POST", path: "/app/api/workers/w_probe/reconcile" },
  { method: "POST", path: "/app/api/workers/w_probe/checkpoint" },
  { method: "POST", path: "/app/api/workers/w_probe/distill" },
  { method: "POST", path: "/app/api/workers/w_probe/cold-handoff" },
  { method: "POST", path: "/app/api/workers/w_probe/handoff" },
  { method: "POST", path: "/app/api/threads/t_probe/takeover" },
  { method: "POST", path: "/app/api/threads/t_probe/archive" },
  { method: "POST", path: "/app/api/threads/t_probe/stop" },
  { method: "POST", path: "/app/api/threads/t_probe/read" },
  { method: "POST", path: "/app/api/threads/t_probe/rotate-session" },
  { method: "POST", path: "/app/api/repos/skills/list" },
  { method: "POST", path: "/app/api/repos/skills/read" },
  { method: "POST", path: "/app/api/repos/skills/write" },
  { method: "POST", path: "/app/api/repos/skills/delete" },
  { method: "POST", path: "/app/api/pr-watches/watch_probe/diagnosis" },
  { method: "POST", path: "/app/api/machines/dev_probe/worktrees/cleanup" },
  { method: "POST", path: "/app/api/machines/dev_probe/accounts" },
  { method: "POST", path: "/app/api/roles/role_probe/suggestions" },
  { method: "POST", path: "/app/api/roles/role_probe/skills" },
  { method: "POST", path: "/app/api/roles/role_probe/rotate-session" },
  { method: "POST", path: "/app/api/projects/prj_probe/threads" },
  { method: "POST", path: "/app/api/artifacts/art_probe/share" },
  { method: "POST", path: "/app/api/artifacts/shares/shr_probe/revoke" },
  ...[...WORKSPACE_API_PUT_PATHS].map((path): WorkspaceApiRouteProbe => ({ method: "PUT", path })),
  // Kept last so authenticated contract sweeps do not end their session mid-loop.
  { method: "POST", path: "/app/api/logout" },
];

export function isKnownWorkspaceApiRoute(method: string, pathname: string): boolean {
  if (!pathname.startsWith("/app/api/")) return false;
  const verb = method.toUpperCase();
  if (verb === "GET") {
    return (
      WORKSPACE_API_GET_PATHS.has(pathname) ||
      WORKSPACE_API_GET_PATTERNS.some((re) => re.test(pathname))
    );
  }
  if (verb === "POST") {
    return (
      WORKSPACE_API_POST_PATHS.has(pathname) ||
      WORKSPACE_API_POST_PATTERNS.some((re) => re.test(pathname))
    );
  }
  if (verb === "PATCH") {
    return WORKSPACE_API_PATCH_PATTERNS.some((re) => re.test(pathname));
  }
  if (verb === "PUT") {
    return WORKSPACE_API_PUT_PATHS.has(pathname);
  }
  return false;
}
