// Owner /api/* and /owner/in/* HTTP handlers extracted from steward.ts.
import { createHash } from "node:crypto";
import { AgentProfileSchema, ARTIFACT_KINDS, isValidInboundSource, ROLE_ID_RE, ulid, type ArtifactKind, type ServerKey, type SurfaceScope } from "@isaac2ingrid/protocol";
import type { OutboundWebhookKind, OutboundWebhookStore } from "./channel/webhooks.ts";
import { ownerAuthorized } from "./deployment-auth.ts";
import { externalHandoffDraft } from "./owner-handoff.ts";
import { parseOwnerCommand, type Dispatcher } from "./dispatch.ts";
import {
  GENERIC_WEBHOOK_MAX_BYTES,
  normalizeGenericWebhook,
  normalizeLinearWebhook,
  parseOttoTimestampMs,
  readBoundedText,
  verifyGenericSignedWebhook,
  verifyLinearSignature,
  verifyLinearTimestamp,
  WEBHOOK_TIMESTAMP_MAX_SKEW_MS,
} from "./inbound-adapters.ts";
import {
  normalizeGitHubWebhook,
  normalizeGitLabWebhook,
  verifyGitHubSignature256,
  verifyGitLabToken,
  type InboundWebhookSource,
  type NormalizedWebhookEvent,
} from "./inbound-sources.ts";
import type { Ledger, LedgerSql } from "./ledger.ts";
import { PrWatchInputError, type PrWatchService } from "./pr-watch.ts";
import { SquadRecipeStoreError } from "./recipes.ts";
import type { PushService } from "./push.ts";
import { mergeQuietOutbound, sectionFromPayload, type LocalMessage, type QuietSection } from "./report-template.ts";
import { openSecret, sealSecret } from "./secretbox.ts";
import { MAX_OPEN_USER_RUNS, readJsonObject, type EnqueueOutboundInput } from "./steward-types.ts";
import { routeInboundWebhookEvent } from "./roles-routing.ts";
import { escapeMarkers, escapeUntrustedWebhookText } from "./wake-text.ts";
import type { WebApp } from "./web.ts";
import { resolveMessageTarget, WorkspaceError } from "./workspace.ts";
import { MAX_BODY_BYTES, parseApiMessage, readJson, THREAD_ID } from "./workspace-api.ts";

export interface StewardOwnerApiDeps {
  ctx: DurableObjectState;
  sql: LedgerSql;
  ledger: Ledger;
  dispatcher: Dispatcher;
  prWatches: PrWatchService;
  outboundWebhooks: OutboundWebhookStore;
  web: WebApp;
  push: PushService;
  webInputs: Map<string, Promise<void>>;
  serverKeys: () => Promise<ServerKey[]>;
  ownerOpenIdSync: () => string | null;
  createPairing: () => Promise<{ code: string }>;
  armPrWatches: () => Promise<void>;
  drainPush: () => Promise<void>;
  drainWakes: () => Promise<void>;
  enqueueOutbound: (input: EnqueueOutboundInput) => Promise<{ id: string }>;
  submitUserMessage: (input: {
    msgId: string;
    text: string;
    parentId?: string;
    prefilledNote?: string;
    routedThreadId?: string | null;
    roleId?: string | null;
    surfaceScope?: SurfaceScope;
  }) => Promise<void>;
  handleInlineStopCommand: (reqId: string, threadId: string | null, roleId?: string | null) => Promise<void>;
  preflightLocalCardAction?: (input: {
    cardMsgId: string;
    action: string;
    repoId?: string;
    targetMode?: "pinned" | "selected";
    targetToken?: string;
  }) => void;
  dispatchCardAction: (input: {
    msgId: string;
    action: string;
    cardMsgId: string;
    repoId?: string;
    targetMode?: "pinned" | "selected";
    targetToken?: string;
    throwOnRefused?: boolean;
  }) => Promise<void>;
  configureInboundSource: (source: InboundWebhookSource, secret: string, pausedUntil?: number | null) => Promise<void> | void;
  pauseInboundSource: (source: InboundWebhookSource, pausedUntil: number | null) => boolean;
  replaySkippedEvents: (opts?: { source?: InboundWebhookSource; limit?: number }) => Promise<{ replayed: number; eventKeys: string[] }>;
  onDepEdgesSatisfied?: () => void;
  logChannel: (reason: string, detail: string) => void;
}

const INBOUND_WEBHOOK_WINDOW_MS = 60_000;
const INBOUND_WEBHOOK_MAX_BURST_PER_IP = 120;
const INBOUND_WEBHOOK_MAX_BAD_SIG_PER_IP = 10;
const INBOUND_WEBHOOK_MAX_TRACKED_IPS = 2_048;

interface RateWindow {
  count: number;
  resetAt: number;
}

export class StewardOwnerApiService {
  private readonly webhookBurstWindows = new Map<string, RateWindow>();
  private readonly webhookBadSigWindows = new Map<string, RateWindow>();

  constructor(private readonly deps: StewardOwnerApiDeps) {}

  resetWebhookRateLimitsForTests(): void {
    this.webhookBurstWindows.clear();
    this.webhookBadSigWindows.clear();
  }

  private sweepRateMap(map: Map<string, RateWindow>, now: number): void {
    for (const [k, entry] of map) {
      if (entry.resetAt <= now) map.delete(k);
    }
    while (map.size >= INBOUND_WEBHOOK_MAX_TRACKED_IPS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private rateWindowRetryAfterSec(map: Map<string, RateWindow>, key: string, limit: number, now: number): number {
    const entry = map.get(key);
    if (!entry) return 0;
    if (entry.resetAt <= now) {
      map.delete(key);
      return 0;
    }
    return entry.count >= limit ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) : 0;
  }

  private bumpRateWindow(map: Map<string, RateWindow>, key: string, now: number): void {
    const entry = map.get(key);
    if (!entry || entry.resetAt <= now) {
      if (map.size >= INBOUND_WEBHOOK_MAX_TRACKED_IPS) this.sweepRateMap(map, now);
      map.set(key, { count: 1, resetAt: now + INBOUND_WEBHOOK_WINDOW_MS });
      return;
    }
    entry.count += 1;
  }

  async handlePrWatches(request: Request): Promise<Response> {
    const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
    if (request.method === "GET") return json({ watches: this.deps.prWatches.list() });
    let body: Record<string, unknown>;
    try { body = await readJsonObject(request, 4096); } catch { return json({ error: "bad_request" }, 400); }
    if (!this.deps.ownerOpenIdSync()) return json({ error: "not_ready" }, 503);
    if (body.action === "cancel") {
      if (typeof body.id !== "string") return json({ error: "invalid_id" }, 400);
      return this.deps.prWatches.cancel(body.id) ? json({ ok: true }) : json({ error: "not_found" }, 404);
    }
    if (body.action !== "create") return json({ error: "invalid_action" }, 400);
    try {
      const watch = this.deps.prWatches.create({ id: body.id, threadId: body.threadId, url: body.url,
        expiresAt: body.expiresAt, intervalSeconds: body.intervalSeconds, evidenceMode: body.evidenceMode,
        ...(body.watchGoal !== undefined ? { watchGoal: body.watchGoal } : {}) });
      // Persist first; retrying the same owner id repairs a failed schedule write.
      await this.deps.armPrWatches();
      return json({ watch });
    } catch (error) {
      return error instanceof PrWatchInputError ? json({ error: error.message }, error.message === "id_conflict" ? 409 : 400)
        : json({ error: "schedule_unavailable_retry_same_id" }, 503);
    }
  }

  /** Trusted monitor input becomes a deterministic local notice, never an agent turn. */
  async handleHealthNotice(request: Request): Promise<Response> {
    const raw = await request.text();
    if (raw.length > 4096) return new Response("too large", { status: 413 });
    let input: { id?: string; issue?: string; event?: string };
    try { input = JSON.parse(raw); } catch { return new Response("bad JSON", { status: 400 }); }
    if (!input || typeof input.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id) ||
        typeof input.issue !== "string" || !/^[A-Za-z0-9 ()'.,:_/-]{1,180}$/.test(input.issue) ||
        !["failure", "reminder", "recovery"].includes(input.event ?? "")) return new Response("bad notice", { status: 400 });
    const owner = this.deps.ownerOpenIdSync();
    if (!owner) return new Response("not ready", { status: 503 });
    const id = `health:${input.id}`;
    const label = input.event === "recovery" ? "自检恢复" : input.event === "reminder" ? "自检故障持续" : "自检发现故障";
    await this.deps.enqueueOutbound({ id, kind: "text", to: owner, text: `${label}：${input.issue}\n这是只读检查结果，未自动重派任务。`, urgency: "push" });
    this.deps.push.queue(id, "health");
    void this.deps.drainPush();
    return Response.json({ ok: true });
  }

  /** POST /api/messages — the owner's text. `replyTo` quotes one of our sent messages (the
   *  outbound row id / merged group id), which routes deterministically before the model ever
   *  sees the text (§3.1 signal 1). Idempotent on the client-chosen `id`. */
  async handleApiMessage(request: Request): Promise<Response> {
    let parsed: { id?: string; text: string; replyTo?: string; threadId?: string; roleId?: string };
    try {
      parsed = parseApiMessage(await readJson(request, MAX_BODY_BYTES));
    } catch (error) {
      if (error instanceof WorkspaceError) return Response.json({ error: error.code }, { status: error.status });
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    return this.submitParsedApiMessage(parsed);
  }

  /** Shared idempotent message submission used by both `/api/messages` and `/api/v1/messages`. */
  async submitParsedApiMessage(
    parsed: {
      id?: string;
      text: string;
      replyTo?: string;
      threadId?: string;
      roleId?: string;
    },
    options?: {
      /** Only root-key callers may run admin slash commands (`/add-machine`, `/login`). Defaults to true for legacy `/api/messages`. */
      allowAdminCommands?: boolean;
      /** Inline `/stop` slash command requires `write:control` (or root key) on `/api/v1/messages`. Defaults to true for legacy `/api/messages`. */
      allowStopCommand?: boolean;
    },
  ): Promise<Response> {
    const draft = externalHandoffDraft(parsed.text);
    if (draft) return draft;
    const noStore = { "cache-control": "no-store" } as const;
    let targetThread: ReturnType<Ledger["threads"]["get"]> = null;
    let targetRole: ReturnType<Ledger["roles"]["get"]> = null;
    let surfaceScope: SurfaceScope = "both";
    try {
      const resolved = resolveMessageTarget(this.deps.ledger, {
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
        ...(parsed.roleId ? { roleId: parsed.roleId } : {}),
        ...(parsed.replyTo ? { replyTo: parsed.replyTo } : {}),
      });
      targetThread = resolved.thread;
      targetRole = resolved.role;
      surfaceScope = resolved.surfaceScope;
    } catch (error) {
      if (error instanceof WorkspaceError) {
        return Response.json({ error: error.code, ...(error.details ?? {}) }, { status: error.status, headers: noStore });
      }
      throw error;
    }
    const id = parsed.id ?? ulid();
    const key = `api:${id}`;
    const effectiveRoleId = targetRole?.roleId;
    const payload = JSON.stringify({
      text: parsed.text,
      ...(parsed.replyTo ? { replyTo: parsed.replyTo } : {}),
      ...(targetThread ? { threadId: targetThread.threadId } : {}),
      ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
    });
    const previous = this.deps.ledger.webRequests.get(key);
    if (previous && previous.payload !== payload) {
      return Response.json({ error: "id_conflict" }, { status: 409, headers: noStore });
    }
    if (previous?.status === "done") return Response.json({ id, deduped: true }, { headers: noStore });
    const inflight = this.deps.webInputs.get(key);
    if (inflight) {
      await inflight;
      return Response.json({ id, deduped: true }, { headers: noStore });
    }
    const existingInbound = this.deps.sql<{ text: string | null }>`
      SELECT text FROM sh_inbound WHERE channel = 'local' AND msgId = ${id}
    `[0];
    if (existingInbound) {
      if (existingInbound.text !== parsed.text) {
        return Response.json({ error: "id_conflict" }, { status: 409, headers: noStore });
      }
      return Response.json({ id, deduped: true }, { headers: noStore });
    }
    // The spend readout stays deterministic (issue #28): it must answer with the model gone and
    // must not be blocked by the user-turn queue limit.
    const command = parseOwnerCommand(parsed.text);
    if (command) {
      if ((command.kind === "add_machine" || command.kind === "web_link") && options?.allowAdminCommands === false) {
        return Response.json(
          { error: "insufficient_scope", requiredScope: "root_key" },
          { status: 403, headers: noStore },
        );
      }
      if (command.kind === "stop" && options?.allowStopCommand === false) {
        return Response.json(
          { error: "insufficient_scope", requiredScope: "write:control" },
          { status: 403, headers: noStore },
        );
      }
      const cmdScope: SurfaceScope =
        command.kind === "stop" && targetThread ? "thread" : targetRole ? "role" : "both";
      this.deps.sql`
        INSERT INTO sh_inbound (channel, msgId, eventId, eventType, receivedAt, ownerAuthorized, text, threadId, roleId, surfaceScope)
        VALUES ('local', ${id}, NULL, 'api', ${Date.now()}, 1, ${parsed.text}, ${targetThread?.threadId ?? null}, ${targetRole?.roleId ?? null}, ${cmdScope})
      `;
      this.deps.logChannel("owner_command", `${id} ${command.kind}`);
      if (command.kind === "stop") {
        await this.deps.handleInlineStopCommand(id, targetThread?.threadId ?? null, targetRole?.roleId ?? null);
      } else {
        await this.deps.dispatcher.handleOwnerCommand(command);
      }
      return Response.json({ id }, { headers: noStore });
    }
    try {
      const admitted = this.admitMessageRequest(key, payload, () => {
        this.deps.sql`
          INSERT INTO sh_inbound (channel, msgId, eventId, eventType, receivedAt, ownerAuthorized, text, threadId, roleId, surfaceScope)
          VALUES ('local', ${id}, NULL, 'api', ${Date.now()}, 1, ${parsed.text}, ${targetThread?.threadId ?? null}, ${effectiveRoleId ?? null}, ${surfaceScope})
        `;
      });
      if (admitted === "duplicate") return Response.json({ id, deduped: true }, { headers: noStore });
    } catch (error) {
      if (error instanceof WorkspaceError) {
        return Response.json({ error: error.code }, { status: error.status, headers: noStore });
      }
      throw error;
    }
    this.deps.logChannel("owner_message", `${id} thread=${targetThread?.threadId ?? "-"} role=${effectiveRoleId ?? "-"} replyTo=${parsed.replyTo ?? "-"} ${parsed.text}`.slice(0, 500));
    const work = this.deps.submitUserMessage({
      msgId: id,
      text: parsed.text,
      parentId: parsed.replyTo,
      routedThreadId: targetThread?.threadId ?? null,
      roleId: effectiveRoleId ?? null,
      surfaceScope,
      ...(targetThread ? { prefilledNote: `（系统注：用户指定这条消息归属 Thread「${escapeMarkers(targetThread.title)}」（${targetThread.threadId}）。）\n` } : {}),
    })
      .then(() => { this.deps.ledger.webRequests.complete(key); })
      .finally(() => { this.deps.webInputs.delete(key); });
    this.deps.webInputs.set(key, work);
    await work;
    return Response.json({ id }, { headers: noStore });
  }

  /** Shared atomic queue-admission gate for both workspace and Owner API user turns. */
  admitMessageRequest(key: string, payload: string, onAdmit?: () => void): "admitted" | "duplicate" {
    return this.deps.ledger.tx(() => {
      const previous = this.deps.ledger.webRequests.get(key);
      if (previous) {
        if (previous.payload !== payload) throw new WorkspaceError("id_conflict", 409);
        return "duplicate";
      }
      if (this.deps.ledger.runs.openRows().filter((r) => r.kind === "user").length >= MAX_OPEN_USER_RUNS) {
        throw new WorkspaceError("queue_full", 429);
      }
      this.deps.ledger.webRequests.start(key, payload);
      onAdmit?.();
      return "admitted";
    });
  }

  /** GET /api/messages?after=<sentAt-ms>&limit=N — the owner's read side: sent rows grouped
   *  by providerMsgId (a quiet-merged group shares one id and re-renders as one message). */
  handleApiListMessages(url: URL): Response {
    const after = Number(url.searchParams.get("after") ?? 0) || 0;
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50) || 50));
    const rawThreadId = url.searchParams.get("threadId");
    if (rawThreadId !== null && rawThreadId !== "" && !THREAD_ID.test(rawThreadId)) {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    const rawRoleId = url.searchParams.get("roleId");
    if (rawRoleId !== null && rawRoleId !== "" && !ROLE_ID_RE.test(rawRoleId)) {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    const filterThreadId = rawThreadId && rawThreadId !== "" ? rawThreadId : null;
    const filterRoleId = rawRoleId && rawRoleId !== "" ? rawRoleId : null;
    if (filterThreadId && filterRoleId) {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    type SentRow = { id: string; providerMsgId: string | null; kind: string; payload: string; threadId: string | null; questionId: string | null; sentAt: number };
    const rows = filterRoleId
      ? this.deps.sql<SentRow>`
          SELECT id, providerMsgId, kind, payload, threadId, questionId, sentAt FROM sh_outbound
          WHERE status = 'sent' AND roleId = ${filterRoleId} AND surfaceScope = 'role' AND sentAt > ${after}
          ORDER BY sentAt, id LIMIT ${limit + 1}
        `
      : filterThreadId
        ? this.deps.sql<SentRow>`
            SELECT id, providerMsgId, kind, payload, threadId, questionId, sentAt FROM sh_outbound
            WHERE status = 'sent' AND threadId = ${filterThreadId}
              AND COALESCE(surfaceScope, 'both') != 'role' AND sentAt > ${after}
            ORDER BY sentAt, id LIMIT ${limit + 1}
          `
        : this.deps.sql<SentRow>`
            SELECT id, providerMsgId, kind, payload, threadId, questionId, sentAt FROM sh_outbound
            WHERE status = 'sent' AND COALESCE(surfaceScope, 'both') != 'role' AND sentAt > ${after}
            ORDER BY sentAt, id LIMIT ${limit + 1}
          `;
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    // A merged quiet group shares one providerMsgId across text AND card members — the group
    // is one message (the old wire behavior: texts ride along inside the merged card).
    const groups = new Map<string, SentRow[]>();
    for (const row of page) {
      const key = row.providerMsgId ?? row.id;
      const members = groups.get(key);
      if (members) members.push(row);
      else groups.set(key, [row]);
    }
    const messages = [...groups.entries()].map(([id, members]) => {
      if (members.length > 1) {
        const sections = members
          .map((row) => sectionFromPayload(JSON.parse(row.payload) as { text?: string; card?: unknown; part?: QuietSection }))
          .filter((section): section is QuietSection => section !== null);
        return { id, text: mergeQuietOutbound(sections).text, threadId: null, questionId: null, buttons: [], sentAt: members[0]!.sentAt };
      }
      const row = members[0]!;
      const payload = JSON.parse(row.payload) as { text?: string; card?: LocalMessage };
      if (row.kind === "card" && payload.card) {
        return { id, text: payload.card.text ?? "", buttons: payload.card.buttons ?? [], threadId: row.threadId, questionId: row.questionId, sentAt: row.sentAt };
      }
      return { id, text: payload.text ?? "", buttons: [], threadId: row.threadId, questionId: row.questionId, sentAt: row.sentAt };
    });
    return Response.json({ messages, cursor: page.length > 0 ? page[page.length - 1]!.sentAt : after, hasMore });
  }

  /** POST /api/actions — a button callback on one of our messages (ask options, PR consent,
   *  note decisions, offline asks). Idempotent on (message, action). */
  async handleApiActions(request: Request): Promise<Response> {
    let body: { cardMsgId?: unknown; action?: unknown; repoId?: unknown; targetMode?: unknown; targetToken?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch (error) {
      if (error instanceof WorkspaceError) return Response.json({ error: error.code }, { status: error.status });
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    if (typeof body.cardMsgId !== "string" || typeof body.action !== "string" || body.action.length === 0) {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    let cleanRepoId: string | undefined;
    if (body.repoId !== undefined && body.repoId !== null && body.repoId !== "") {
      if (typeof body.repoId !== "string" || !body.repoId.trim() || body.repoId.length > 512) {
        return Response.json({ error: "bad_request" }, { status: 400 });
      }
      cleanRepoId = body.repoId.trim();
    }
    let cleanTargetMode: "pinned" | "selected" | undefined;
    if (body.targetMode !== undefined && body.targetMode !== null && body.targetMode !== "") {
      if (body.targetMode !== "pinned" && body.targetMode !== "selected") {
        return Response.json({ error: "bad_request" }, { status: 400 });
      }
      cleanTargetMode = body.targetMode;
    }
    let cleanTargetToken: string | undefined;
    if (body.targetToken !== undefined && body.targetToken !== null && body.targetToken !== "") {
      if (typeof body.targetToken !== "string" || !body.targetToken.trim() || body.targetToken.length > 128) {
        return Response.json({ error: "bad_request" }, { status: 400 });
      }
      cleanTargetToken = body.targetToken.trim();
    }
    if (
      (cleanRepoId !== undefined) !== (cleanTargetMode !== undefined) ||
      (cleanTargetToken !== undefined && cleanTargetMode === undefined)
    ) {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    try {
      this.deps.preflightLocalCardAction?.({
        cardMsgId: body.cardMsgId,
        action: body.action,
        ...(cleanRepoId ? { repoId: cleanRepoId } : {}),
        ...(cleanTargetMode ? { targetMode: cleanTargetMode } : {}),
        ...(cleanTargetToken ? { targetToken: cleanTargetToken } : {}),
      });
    } catch (error) {
      if (error instanceof WorkspaceError) {
        return Response.json({ error: error.code, ...(error.details ?? {}) }, { status: error.status });
      }
      throw error;
    }
    const msgId = `act:${body.cardMsgId}:${body.action}:${ulid()}`;
    this.deps.sql`
      INSERT INTO sh_inbound (channel, msgId, eventId, eventType, receivedAt, ownerAuthorized)
      VALUES ('local', ${msgId}, NULL, 'action', ${Date.now()}, 1)
    `;
    this.deps.logChannel("owner_action", `${body.cardMsgId} ${body.action}`);
    try {
      await this.deps.dispatchCardAction({
        msgId,
        action: body.action,
        cardMsgId: body.cardMsgId,
        ...(cleanRepoId ? { repoId: cleanRepoId } : {}),
        ...(cleanTargetMode ? { targetMode: cleanTargetMode } : {}),
        ...(cleanTargetToken ? { targetToken: cleanTargetToken } : {}),
        ...(body.action === "depready:start" ? { throwOnRefused: true } : {}),
      });
    } catch (error) {
      if (error instanceof WorkspaceError) {
        return Response.json({ error: error.code, ...(error.details ?? {}) }, { status: error.status });
      }
      throw error;
    }
    return Response.json({ ok: true });
  }

  /** POST /api/pairing — the machine-add flow (was the chat /加机器 command): mints a
   *  one-time code and returns the exact connect command to run on the new machine. */
  async handleApiPairing(): Promise<Response> {
    const origin = this.deps.web.origin();
    if (!origin) return Response.json({ error: "origin_unknown" }, { status: 409 });
    const { code } = await this.deps.createPairing();
    this.deps.logChannel("pairing_minted", "api");
    return Response.json({ code, command: `npx @isaac2ingrid/otto connect ${origin} ${code}` });
  }

  /** POST /api/login-link — a fresh one-time web login link (was the chat /网页 command). */
  async handleApiLoginLink(): Promise<Response> {
    const url = await this.deps.web.linkUrl("home");
    if (!url) return Response.json({ error: "origin_unknown" }, { status: 409 });
    return Response.json({ url });
  }

  async handleInboundWebhook(source: InboundWebhookSource, request: Request): Promise<Response> {
    if (source === "slack") return new Response("unauthorized", { status: 401 });
    const nowCheck = Date.now();
    const clientIp = request.headers.get("CF-Connecting-IP")?.trim() || "unknown";
    const badSigRetry = this.rateWindowRetryAfterSec(
      this.webhookBadSigWindows,
      clientIp,
      INBOUND_WEBHOOK_MAX_BAD_SIG_PER_IP,
      nowCheck,
    );
    if (badSigRetry > 0) {
      return Response.json(
        { error: "rate_limited" },
        { status: 429, headers: { "retry-after": String(badSigRetry), "cache-control": "no-store" } },
      );
    }
    const burstRetry = this.rateWindowRetryAfterSec(
      this.webhookBurstWindows,
      clientIp,
      INBOUND_WEBHOOK_MAX_BURST_PER_IP,
      nowCheck,
    );
    if (burstRetry > 0) {
      return Response.json(
        { error: "rate_limited" },
        { status: 429, headers: { "retry-after": String(burstRetry), "cache-control": "no-store" } },
      );
    }
    this.bumpRateWindow(this.webhookBurstWindows, clientIp, nowCheck);

    const maxBodyBytes = source.startsWith("generic:") ? GENERIC_WEBHOOK_MAX_BYTES : 256 * 1024;
    const bodyRead = await readBoundedText(request, maxBodyBytes);
    if (!bodyRead.ok) {
      return Response.json({ error: bodyRead.error }, { status: bodyRead.error === "too_large" ? 413 : 400 });
    }
    const rawBody = bodyRead.text;
    // MF-13: Validate generic webhook timestamp BEFORE checking whether the slug is configured
    // so expired timestamps cannot distinguish configured vs unconfigured `generic:<slug>` endpoints.
    if (source.startsWith("generic:")) {
      const tsMs = parseOttoTimestampMs(request.headers.get("x-otto-timestamp"));
      if (tsMs === null || Math.abs(Date.now() - tsMs) > WEBHOOK_TIMESTAMP_MAX_SKEW_MS) {
        this.bumpRateWindow(this.webhookBadSigWindows, clientIp, Date.now());
        this.deps.logChannel("inbound_webhook_rejected", `${source}:invalid_timestamp`);
        return Response.json({ error: "invalid_timestamp" }, { status: 401 });
      }
    }
    const cfg = this.deps.ledger.inboundSources.get(source);
    const rawSecret = cfg?.secretEnc ?? "";
    if (!rawSecret) {
      this.bumpRateWindow(this.webhookBadSigWindows, clientIp, Date.now());
      return Response.json(
        { error: source.startsWith("generic:") ? "invalid_signature" : "source_not_configured" },
        { status: 401 },
      );
    }
    const keys = await this.deps.serverKeys();
    const primaryKey = keys[0];
    let secret: string;
    if (rawSecret.startsWith("v2.") || rawSecret.startsWith("v1.")) {
      const opened = await openSecret(keys, rawSecret);
      if (!opened) {
        this.deps.logChannel("inbound_webhook_secret_unopenable", source);
        return Response.json({ error: "source_secret_unavailable" }, { status: 401 });
      }
      secret = opened.text;
      if (primaryKey && opened.keyId !== primaryKey.id) {
        const resealed = await sealSecret(primaryKey, opened.text);
        this.deps.ledger.inboundSources.updateSecretEnc(source, resealed);
      }
    } else {
      // Legacy unencrypted row stored before S9: verify with it and lazily seal in place.
      secret = rawSecret;
      if (primaryKey) {
        const sealed = await sealSecret(primaryKey, rawSecret);
        this.deps.ledger.inboundSources.updateSecretEnc(source, sealed);
      }
    }
    if (source === "github") {
      const ok = await verifyGitHubSignature256(secret, rawBody, request.headers.get("x-hub-signature-256"));
      if (!ok) {
        this.bumpRateWindow(this.webhookBadSigWindows, clientIp, Date.now());
        this.deps.logChannel("inbound_webhook_rejected", source);
        return Response.json({ error: "invalid_signature" }, { status: 401 });
      }
    } else if (source === "gitlab") {
      if (!verifyGitLabToken(secret, request.headers.get("x-gitlab-token"))) {
        this.bumpRateWindow(this.webhookBadSigWindows, clientIp, Date.now());
        this.deps.logChannel("inbound_webhook_rejected", source);
        return Response.json({ error: "invalid_signature" }, { status: 401 });
      }
    } else if (source === "linear") {
      const ok = await verifyLinearSignature(secret, rawBody, request.headers.get("linear-signature"));
      if (!ok) {
        this.bumpRateWindow(this.webhookBadSigWindows, clientIp, Date.now());
        this.deps.logChannel("inbound_webhook_rejected", source);
        return Response.json({ error: "invalid_signature" }, { status: 401 });
      }
    } else if (source.startsWith("generic:")) {
      const check = await verifyGenericSignedWebhook(
        secret,
        rawBody,
        request.headers.get("x-otto-timestamp"),
        request.headers.get("x-otto-signature-256"),
        Date.now(),
      );
      if (!check.ok) {
        this.bumpRateWindow(this.webhookBadSigWindows, clientIp, Date.now());
        this.deps.logChannel("inbound_webhook_rejected", `${source}:${check.reason}`);
        return Response.json({ error: check.reason }, { status: 401 });
      }
    } else {
      return Response.json({ error: "invalid_source" }, { status: 400 });
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return Response.json({ error: "invalid_json" }, { status: 400 });
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ error: "invalid_json" }, { status: 400 });
    }

    let normalized: NormalizedWebhookEvent;
    if (source === "github") {
      normalized = normalizeGitHubWebhook(
        request.headers.get("x-github-event"),
        request.headers.get("x-github-delivery"),
        payload,
      );
    } else if (source === "gitlab") {
      normalized = normalizeGitLabWebhook(request.headers.get("x-gitlab-event"), payload);
    } else if (source === "linear") {
      if (!verifyLinearTimestamp(payload, Date.now())) {
        this.bumpRateWindow(this.webhookBadSigWindows, clientIp, Date.now());
        this.deps.logChannel("inbound_webhook_rejected", "linear:invalid_timestamp");
        return Response.json({ error: "invalid_timestamp" }, { status: 401 });
      }
      normalized = normalizeLinearWebhook(payload);
    } else {
      const res = normalizeGenericWebhook(source, payload);
      if (!res.ok) {
        return Response.json({ error: res.error }, { status: 400 });
      }
      normalized = res.event;
    }

    const nowMs = Date.now();
    let isPaused = false;
    if (cfg && cfg.pausedUntil !== null) {
      if (cfg.pausedUntil > nowMs) {
        isPaused = true;
      } else {
        this.deps.ledger.inboundSources.setPausedUntil(source, null);
      }
    }

    let satisfiedEdges = 0;
    if (normalized.depSignal?.kind === "pr_merged" || normalized.depSignal?.kind === "issue_closed") {
      if (isPaused && !normalized.actionable) {
        const saved = this.deps.ledger.skippedEvents.record({
          source,
          eventKey: normalized.eventKey,
          summary: normalized.summary,
          payloadJson: JSON.stringify({
            ...normalized.payloadSummary,
            eventType: normalized.eventType,
            externalRef: normalized.externalRef,
            url: normalized.url,
            depSignal: normalized.depSignal,
            depOnly: true,
          }),
        });
        return Response.json(
          {
            ok: true,
            status: "paused_recorded",
            id: saved.id,
            duplicate: saved.duplicate,
            eventKey: normalized.eventKey,
            depOnly: true,
          },
          { status: 202 },
        );
      }
      if (!isPaused) {
        // Review S18: Hash long keys with SHA-256 instead of truncating at 220 chars (which could
        // collide Linear eventKeys), and persist dedup + satisfyBy* atomically inside `ledger.tx()`.
        const rawDedup = `dep_sig:${source}:${normalized.eventKey}`;
        const depDedupKey =
          rawDedup.length <= 180
            ? rawDedup
            : `dep_sig:sha256:${createHash("sha256").update(rawDedup, "utf8").digest("hex")}`;
        const depSignal = normalized.depSignal;
        let unlockedAny = false;
        this.deps.ledger.tx(() => {
          const alreadySeen = this.deps.ledger.webRequests.get(depDedupKey);
          if (alreadySeen) return;
          this.deps.ledger.webRequests.finish(
            depDedupKey,
            JSON.stringify({ kind: depSignal.kind, ref: depSignal.ref }),
          );
          const sat =
            depSignal.kind === "pr_merged"
              ? this.deps.ledger.deps.satisfyByPrMerged({
                  canonicalPrRef: depSignal.ref,
                  satisfiedReason: `pr:${normalized.eventKey}`,
                })
              : this.deps.ledger.deps.satisfyByIssueClosed({
                  canonicalIssueRef: depSignal.ref,
                  satisfiedReason: `issue:${normalized.eventKey}`,
                });
          satisfiedEdges = sat.satisfied.length;
          if (sat.unlockedDownstreams.length > 0) unlockedAny = true;
        });
        if (unlockedAny) {
          this.deps.onDepEdgesSatisfied?.();
        }
      }
    }

    if (!normalized.actionable) {
      return Response.json({
        ok: true,
        status: "ignored",
        eventKey: normalized.eventKey,
        ...(normalized.depSignal ? { satisfiedEdges } : {}),
      });
    }

    if (isPaused) {
      const saved = this.deps.ledger.skippedEvents.record({
        source,
        eventKey: normalized.eventKey,
        summary: normalized.summary,
        payloadJson: JSON.stringify({
          ...normalized.payloadSummary,
          eventType: normalized.eventType,
          externalRef: normalized.externalRef,
          url: normalized.url,
          ...(normalized.depSignal ? { depSignal: normalized.depSignal } : {}),
          ...(normalized.routeOnly ? { routeOnly: true } : {}),
        }),
      });
      return Response.json(
        { ok: true, status: "paused_recorded", id: saved.id, duplicate: saved.duplicate, eventKey: normalized.eventKey },
        { status: 202 },
      );
    }

    const routed = routeInboundWebhookEvent(this.deps.ledger, {
      source,
      eventKey: normalized.eventKey,
      eventType: normalized.eventType,
      repoFullName: normalized.repoFullName,
      summary: normalized.summary,
      url: normalized.url,
      externalRef: normalized.externalRef,
      payloadSummary: normalized.payloadSummary,
    });
    if (routed.matched) {
      if (!routed.queued) {
        return Response.json(
          { ok: true, status: routed.reason, eventKey: normalized.eventKey, routeId: routed.routeId, roleId: routed.roleId },
          { status: 202 },
        );
      }
      void this.deps.drainWakes();
      return Response.json(
        {
          ok: true,
          status: "routed",
          eventKey: normalized.eventKey,
          routeId: routed.routeId,
          roleId: routed.roleId,
          threadId: routed.threadId,
        },
        { status: 202 },
      );
    }

    if (normalized.routeOnly) {
      return Response.json(
        { ok: true, status: "ignored", reason: "unrouted_review_event", eventType: normalized.eventType },
        { status: 202 },
      );
    }

    // Review M4: Wrap unrouted Home fallback webhook wakes in the same untrusted fence with escaped markers.
    const wakeText = [
      "⟦event webhook⟧",
      "[UNTRUSTED_EXTERNAL_WEBHOOK_DATA]",
      `来源：${escapeUntrustedWebhookText(source)}`,
      `仓库：${escapeUntrustedWebhookText(normalized.repoFullName)}`,
      `事件：${escapeUntrustedWebhookText(normalized.eventType)}`,
      `摘要：${escapeUntrustedWebhookText(normalized.summary)}`,
      ...(normalized.url ? [`链接：${escapeUntrustedWebhookText(normalized.url)}`] : []),
      "[/UNTRUSTED_EXTERNAL_WEBHOOK_DATA]",
    ].join("\n");
    this.deps.ledger.wakes.queue("event", `webhook:${normalized.eventKey}`, wakeText, {
      operationId: `webhook:${normalized.eventKey}`,
      priority: "normal",
      autoHops: 1,
    });
    this.deps.ledger.timeline.add(null, "note", `收到已验签外部事件：${normalized.summary}`, {
      source,
      eventKey: normalized.eventKey,
      eventType: normalized.eventType,
      ...(normalized.url ? { url: normalized.url } : {}),
    });
    void this.deps.drainWakes();
    return Response.json({ ok: true, status: "queued", eventKey: normalized.eventKey }, { status: 202 });
  }

  async handleApiInboundSources(request: Request): Promise<Response> {
    if (request.method === "GET") {
      return Response.json({
        sources: this.deps.ledger.inboundSources.list(),
        skippedPending: this.deps.ledger.skippedEvents.listPending(undefined, 50).map(({ id, source, eventKey, summary, receivedAt }) => ({
          id,
          source,
          eventKey,
          summary,
          receivedAt,
        })),
      });
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonObject(request, 16 * 1024);
    } catch {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    const action = typeof body.action === "string" ? body.action : "";
    const rawSource = typeof body.source === "string" ? body.source.trim().toLowerCase() : "";
    const source: InboundWebhookSource | undefined = isValidInboundSource(rawSource) && rawSource !== "slack" ? rawSource : undefined;
    if (action === "configure") {
      if (!source || typeof body.secret !== "string" || body.secret.trim().length < 8) {
        return Response.json({ error: "invalid_source_or_secret" }, { status: 400 });
      }
      const pausedUntil = typeof body.pausedUntil === "number" ? body.pausedUntil : undefined;
      await this.deps.configureInboundSource(source, body.secret, pausedUntil);
      return Response.json({ ok: true, source });
    }
    if (action === "pause") {
      if (!source) return Response.json({ error: "invalid_source" }, { status: 400 });
      const pausedUntil = body.pausedUntil === null ? null : typeof body.pausedUntil === "number" ? body.pausedUntil : NaN;
      if (pausedUntil !== null && (!Number.isFinite(pausedUntil) || pausedUntil <= Date.now())) {
        return Response.json({ error: "invalid_paused_until" }, { status: 400 });
      }
      const ok = this.deps.pauseInboundSource(source, pausedUntil);
      return Response.json({ ok, source, pausedUntil }, { status: ok ? 200 : 404 });
    }
    if (action === "replay") {
      const limit = typeof body.limit === "number" ? body.limit : 50;
      const res = await this.deps.replaySkippedEvents({ ...(source ? { source } : {}), limit });
      return Response.json({ ok: true, ...res });
    }
    return Response.json({ error: "unknown_action" }, { status: 400 });
  }

  async handleApiOutboundWebhooks(request: Request): Promise<Response> {
    if (request.method === "GET") {
      return Response.json({ webhooks: this.deps.outboundWebhooks.list() });
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonObject(request, 16 * 1024);
    } catch {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    const action = typeof body.action === "string" ? body.action : "upsert";
    if (action === "delete" || action === "remove") {
      const id = typeof body.id === "string" ? body.id : "";
      const removed = this.deps.outboundWebhooks.remove(id);
      return Response.json({ ok: removed, id }, { status: removed ? 200 : 404 });
    }
    const id = typeof body.id === "string" ? body.id : "";
    const kind = typeof body.kind === "string" ? (body.kind as OutboundWebhookKind) : ("" as OutboundWebhookKind);
    const url = typeof body.url === "string" ? body.url : "";
    const secret = body.secret === null ? null : typeof body.secret === "string" ? body.secret : undefined;
    const events = Array.isArray(body.events) ? body.events.filter((e): e is string => typeof e === "string") : undefined;
    let roleFilter: string[] | null | undefined;
    if (body.roleFilter === undefined) {
      roleFilter = undefined;
    } else if (body.roleFilter === null) {
      roleFilter = null;
    } else if (Array.isArray(body.roleFilter) && body.roleFilter.every((r): r is string => typeof r === "string" && r.trim().length > 0)) {
      roleFilter = body.roleFilter;
    } else {
      return Response.json({ error: "invalid_role_filter" }, { status: 400 });
    }
    const enabled = typeof body.enabled === "boolean" ? body.enabled : undefined;
    const [primaryKey] = await this.deps.serverKeys();
    const upserted = await this.deps.outboundWebhooks.upsertSealed(
      {
        id,
        kind,
        url,
        ...(secret !== undefined ? { secret } : {}),
        ...(events !== undefined ? { events } : {}),
        ...(roleFilter !== undefined ? { roleFilter } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      },
      primaryKey!,
    );
    if (!upserted.ok) {
      return Response.json({ error: upserted.reason }, { status: 400 });
    }
    this.deps.logChannel("outbound_webhook_upserted", `${id} (${kind})`);
    return Response.json({ ok: true, webhook: upserted.view });
  }

  async handleApiProfiles(request: Request): Promise<Response> {
    if (request.method === "GET") {
      return Response.json({ profiles: this.deps.ledger.profiles.list() });
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonObject(request, 32 * 1024);
    } catch {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    const action = typeof body.action === "string" ? body.action : "upsert";
    if (action === "seed_defaults") {
      const profiles = this.deps.ledger.profiles.seedDefaultsFromMachines();
      return Response.json({ ok: true, profiles });
    }
    if (action === "delete" || action === "remove") {
      const profileId = typeof body.profileId === "string" ? body.profileId : "";
      const removed = this.deps.ledger.profiles.remove(profileId);
      return Response.json({ ok: removed, profileId }, { status: removed ? 200 : 404 });
    }
    const candidate = typeof body.profile === "object" && body.profile !== null ? body.profile : body;
    const parsed = AgentProfileSchema.safeParse(candidate);
    if (!parsed.success) {
      return Response.json({ error: "invalid_profile", issues: parsed.error.issues.map((i) => i.message) }, { status: 400 });
    }
    const saved = this.deps.ledger.profiles.upsert(parsed.data);
    return Response.json({ ok: true, profile: saved });
  }

  async handleApiRecipes(request: Request): Promise<Response> {
    if (request.method === "GET") {
      return Response.json({
        recipes: this.deps.ledger.recipes.list({ includeBuiltIns: true }),
      });
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonObject(request, 32 * 1024);
    } catch {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    const action = typeof body.action === "string" ? body.action : "upsert";
    try {
      if (action === "delete" || action === "remove") {
        const recipeId = typeof body.recipeId === "string" ? body.recipeId : "";
        const removed = this.deps.ledger.recipes.remove(recipeId);
        return Response.json({ ok: removed, recipeId }, { status: removed ? 200 : 404 });
      }
      if (action === "toggle" || action === "toggle_enabled") {
        const recipeId = typeof body.recipeId === "string" ? body.recipeId : "";
        if (typeof body.enabled !== "boolean") {
          return Response.json({ error: "invalid_enabled" }, { status: 400 });
        }
        const saved = this.deps.ledger.recipes.setEnabled(recipeId, body.enabled);
        return Response.json({ ok: true, recipe: saved });
      }
      if (action !== "upsert") {
        return Response.json({ error: "unknown_action" }, { status: 400 });
      }
      const candidate =
        typeof body.recipe === "object" && body.recipe !== null
          ? (body.recipe as Record<string, unknown>)
          : (() => {
              const { action: _ignoredAction, ...fields } = body;
              return fields;
            })();
      const saved = this.deps.ledger.recipes.upsert(candidate);
      return Response.json({ ok: true, recipe: saved });
    } catch (err) {
      if (err instanceof SquadRecipeStoreError) {
        const status =
          err.code === "builtin_immutable" || err.code === "recipe_in_use"
            ? 409
            : err.code === "recipe_not_found"
              ? 404
              : 400;
        return Response.json(
          { error: err.code, ...(err.issues ? { issues: err.issues } : {}) },
          { status },
        );
      }
      throw err;
    }
  }

  handleApiArtifacts(url: URL): Response {
    const artifactId = url.searchParams.get("artifactId")?.trim();
    if (artifactId) {
      const art = this.deps.ledger.artifacts.get(artifactId);
      if (!art) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json({ artifact: art });
    }
    const threadId = url.searchParams.get("threadId")?.trim();
    if (!threadId) {
      return Response.json({ error: "missing_thread_or_artifact_id" }, { status: 400 });
    }
    const rawKind = url.searchParams.get("kind")?.trim();
    const kind = rawKind && (ARTIFACT_KINDS as readonly string[]).includes(rawKind) ? (rawKind as ArtifactKind) : undefined;
    return Response.json({ artifacts: this.deps.ledger.artifacts.listByThread(threadId, kind) });
  }
}
