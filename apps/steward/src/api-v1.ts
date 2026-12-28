// ADR-0018 Decisions 2–4: Scoped Owner API (`/api/v1/*`) entry coordinator — handles DO token
// verification, bounded per-IP bad-token throttling, scope checks, and dispatch to cohesive
// read (`api-v1-reads.ts`), mutation (`api-v1-mutations.ts`), and event-feed (`api-v1-events-stream.ts`) modules.
import {
  ALL_API_TOKEN_SCOPES,
  extractBearerToken,
  type ApiTokenScope,
} from "./api-tokens.ts";
import { ApiV1EventsStreamHandler } from "./api-v1-events-stream.ts";
import { ApiV1MutationHandlers } from "./api-v1-mutations.ts";
import {
  handleApiV1ArtifactDetail,
  handleApiV1ListThreads,
  handleApiV1ListWorkers,
  handleApiV1Machines,
  handleApiV1Status,
  handleApiV1ThreadDetail,
} from "./api-v1-reads.ts";
import { isKnownApiV1Path, matchApiV1Route, type ApiV1RouteMatch } from "./api-v1-routes.ts";
import type { InPlaceHandoffInput, InPlaceHandoffOutcome } from "./cold-handoff.ts";
import { ownerAuthorized } from "./deployment-auth.ts";
import type { Ledger, LedgerSql } from "./ledger.ts";
import { WorkspaceError, type WorkspaceActionInput, type WorkspaceDevice } from "./workspace.ts";
import type {
  ThreadStopInput,
  ThreadStopResult,
  WorkerStopInput,
  WorkerStopResult,
} from "./workspace-api.ts";

const API_V1_BAD_TOKEN_WINDOW_MS = 60_000;
const API_V1_MAX_BAD_TOKEN_PER_IP = 10;
const API_V1_MAX_TRACKED_IPS = 2_048;

export const API_V1_POLL_INTERVAL_MS = 15_000;

interface RateWindow {
  count: number;
  resetAt: number;
}

export interface ApiV1Principal {
  isRootKey: boolean;
  tokenId: string | null;
  scopes: ReadonlySet<ApiTokenScope>;
}

export interface ApiV1SseOptions {
  ttlMs?: number;
  keepaliveMs?: number;
}

export interface StewardApiV1Deps {
  env: { SERVER_KEY?: string; SERVER_KEY_PREVIOUS?: string };
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now?: () => number;
  ledger: Ledger;
  listDevices: () => WorkspaceDevice[];
  isDeviceOnline: (deviceId: string) => boolean;
  getMachineDrainState?: (deviceId: string) => { draining: boolean; drainingSince: number | null };
  hasInPlaceHandoffCapability: (deviceId: string) => boolean;
  handoffWorker: (input: InPlaceHandoffInput) => Promise<InPlaceHandoffOutcome>;
  stopWorker: (input: WorkerStopInput) => Promise<WorkerStopResult>;
  stopThread: (input: ThreadStopInput) => Promise<ThreadStopResult>;
  stopTurn: (input: {
    id: string;
    threadId?: string | null;
    roleId?: string | null;
    stopSharedHome?: boolean;
  }) => Promise<{ stopped: "running" | "queued" | "none"; cancelled: string[] }>;
  submitAction: (input: WorkspaceActionInput) => Promise<void>;
  submitApiMessage: (
    input: {
      id?: string;
      text: string;
      replyTo?: string;
      threadId?: string;
      roleId?: string;
    },
    options?: {
      allowAdminCommands?: boolean;
      allowStopCommand?: boolean;
    },
  ) => Promise<Response>;
  notifyWorkspaces: () => void;
  logChannel: (reason: string, detail: string) => void;
}

export function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...extraHeaders },
  });
}

export function hasScope(principal: ApiV1Principal, scope: ApiTokenScope): boolean {
  return principal.isRootKey || principal.scopes.has(scope);
}

export function parseNonNegInt(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function parseBoundedInt(raw: string | null, min: number, max: number, fallback: number): number | null {
  if (raw === null || raw.trim() === "") return fallback;
  const parsed = parseNonNegInt(raw);
  if (parsed === null || parsed < min || parsed > max) return null;
  return parsed;
}

export class StewardApiV1Service {
  private readonly badTokenWindows = new Map<string, RateWindow>();
  private readonly mutations: ApiV1MutationHandlers;
  private readonly events: ApiV1EventsStreamHandler;

  constructor(private readonly deps: StewardApiV1Deps) {
    this.mutations = new ApiV1MutationHandlers(deps);
    this.events = new ApiV1EventsStreamHandler(deps);
  }

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }

  setSseOptionsForTest(opts: ApiV1SseOptions | null): void {
    this.events.setSseOptionsForTest(opts);
  }

  activeSseStreamCountForTest(): number {
    return this.events.activeStreamCountForTest();
  }

  closeStreamsForToken(tokenId: string): number {
    return this.events.closeStreamsForToken(tokenId);
  }

  resetThrottleForTest(): void {
    this.badTokenWindows.clear();
  }

  private sweepRateMap(now: number): void {
    for (const [k, entry] of this.badTokenWindows) {
      if (entry.resetAt <= now) this.badTokenWindows.delete(k);
    }
    while (this.badTokenWindows.size >= API_V1_MAX_TRACKED_IPS) {
      const oldest = this.badTokenWindows.keys().next().value;
      if (oldest === undefined) break;
      this.badTokenWindows.delete(oldest);
    }
  }

  private badTokenRetryAfterSec(ip: string, now: number): number {
    const entry = this.badTokenWindows.get(ip);
    if (!entry) return 0;
    if (entry.resetAt <= now) {
      this.badTokenWindows.delete(ip);
      return 0;
    }
    return entry.count >= API_V1_MAX_BAD_TOKEN_PER_IP
      ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
      : 0;
  }

  private bumpBadTokenWindow(ip: string, now: number): void {
    const entry = this.badTokenWindows.get(ip);
    if (!entry || entry.resetAt <= now) {
      if (this.badTokenWindows.size >= API_V1_MAX_TRACKED_IPS) this.sweepRateMap(now);
      this.badTokenWindows.set(ip, { count: 1, resetAt: now + API_V1_BAD_TOKEN_WINDOW_MS });
      return;
    }
    entry.count += 1;
  }

  private authenticate(request: Request): { ok: true; principal: ApiV1Principal } | { ok: false; response: Response } {
    if (ownerAuthorized(request, this.deps.env)) {
      return {
        ok: true,
        principal: { isRootKey: true, tokenId: null, scopes: ALL_API_TOKEN_SCOPES },
      };
    }
    const now = this.nowMs();
    const clientIp = request.headers.get("CF-Connecting-IP")?.trim() || "unknown";
    const retryAfter = this.badTokenRetryAfterSec(clientIp, now);
    if (retryAfter > 0) {
      return {
        ok: false,
        response: json({ error: "rate_limited" }, 429, { "retry-after": String(retryAfter) }),
      };
    }

    const rawToken = extractBearerToken(request);
    if (!rawToken) {
      this.bumpBadTokenWindow(clientIp, now);
      return { ok: false, response: json({ error: "unauthorized" }, 401) };
    }
    const verified = this.deps.ledger.apiTokens.verify(rawToken, clientIp, now);
    if (!verified.ok) {
      this.bumpBadTokenWindow(clientIp, now);
      this.deps.logChannel("api_v1_token_rejected", `${verified.reason} ip=${clientIp}`);
      const error =
        verified.reason === "revoked"
          ? "token_revoked"
          : verified.reason === "expired"
            ? "token_expired"
            : "unauthorized";
      return { ok: false, response: json({ error }, 401) };
    }
    return {
      ok: true,
      principal: { isRootKey: false, tokenId: verified.tokenId, scopes: verified.scopes },
    };
  }

  async handle(request: Request, url: URL): Promise<Response> {
    const match = matchApiV1Route(request.method, url.pathname);
    if (!match) {
      return isKnownApiV1Path(url.pathname)
        ? json({ error: "method_not_allowed" }, 405)
        : json({ error: "not_found" }, 404);
    }

    const auth = this.authenticate(request);
    if (!auth.ok) return auth.response;
    const { principal } = auth;

    if (match.requiredScope !== "dynamic_action" && !hasScope(principal, match.requiredScope)) {
      return json({ error: "insufficient_scope", requiredScope: match.requiredScope }, 403);
    }

    try {
      return await this.dispatchRoute(request, url, match, principal);
    } catch (error) {
      if (error instanceof WorkspaceError) {
        return json({ error: error.code, ...(error.details ?? {}) }, error.status);
      }
      throw error;
    }
  }

  private async dispatchRoute(
    request: Request,
    url: URL,
    match: ApiV1RouteMatch,
    principal: ApiV1Principal,
  ): Promise<Response> {
    const now = this.nowMs();
    switch (match.route) {
      case "status":
        return handleApiV1Status(this.deps, now);
      case "machines":
        return handleApiV1Machines(this.deps, now);
      case "threads_list":
        return handleApiV1ListThreads(this.deps, url, now);
      case "threads_create":
        return this.mutations.handleCreateThread(request);
      case "thread_detail":
        return handleApiV1ThreadDetail(this.deps, match.threadId, now, hasScope(principal, "write:conversations"));
      case "workers_list":
        return handleApiV1ListWorkers(this.deps, url, now);
      case "artifact_detail":
        return handleApiV1ArtifactDetail(this.deps, match.artifactId, now);
      case "events":
        return this.events.handleEvents(request, url, principal);
      case "worker_handoff":
        return this.mutations.handleWorkerHandoff(request, match.workerId);
      case "worker_stop":
        return this.mutations.handleWorkerStop(request, match.workerId);
      case "thread_stop":
        return this.mutations.handleThreadStop(request, match.threadId);
      case "turn_stop":
        return this.mutations.handleTurnStop(request);
      case "actions":
        return this.mutations.handleActions(request, principal);
      case "messages":
        return this.mutations.handleMessages(request, principal);
    }
  }
}
