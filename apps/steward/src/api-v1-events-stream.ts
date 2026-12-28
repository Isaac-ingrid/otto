// ADR-0018 Decision 4: Hibernation-friendly JSON polling (Mode A) and bounded SSE streaming
// (Mode B) for `GET /api/v1/events`.
import {
  API_EVENT_DEFAULT_LIMIT,
  API_EVENT_MAX_LIMIT,
  type ApiEventRecord,
} from "./api-events.ts";
import {
  API_V1_POLL_INTERVAL_MS,
  json,
  parseBoundedInt,
  parseNonNegInt,
  type ApiV1Principal,
  type ApiV1SseOptions,
  type StewardApiV1Deps,
} from "./api-v1.ts";

const API_V1_SSE_RETRY_MS = 3_000;
const API_V1_SSE_CLOUDFLARE_TTL_MS = 300_000;
const API_V1_SSE_NODE_TTL_MS = 3_600_000;
const API_V1_SSE_KEEPALIVE_MS = 25_000;
const API_V1_SSE_TOKEN_RECHECK_MS = 5_000;
const API_V1_MAX_SSE_STREAMS = 32;
const API_V1_SSE_BURST_PAGES = 20;

const enc = new TextEncoder();

function isCloudflareWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

function formatSseEventFrame(ev: ApiEventRecord): string {
  const safeKind = ev.kind.replace(/[\r\n]+/g, "_");
  return `id: ${ev.seq}\nevent: ${safeKind}\ndata: ${JSON.stringify(ev)}\n\n`;
}

interface ActiveSseStreamHandle {
  tokenId: string | null;
  terminate: (reason: "revoked" | "expired") => void;
}

export class ApiV1EventsStreamHandler {
  private activeSseStreams = 0;
  private readonly liveStreams = new Set<ActiveSseStreamHandle>();
  private sseOptionsOverride: ApiV1SseOptions | null = null;

  constructor(private readonly deps: StewardApiV1Deps) {}

  setSseOptionsForTest(opts: ApiV1SseOptions | null): void {
    this.sseOptionsOverride = opts;
  }

  activeStreamCountForTest(): number {
    return this.activeSseStreams;
  }

  /** Immediately terminates every active SSE stream opened by `tokenId` (Review M6). */
  closeStreamsForToken(tokenId: string): number {
    let closedCount = 0;
    for (const handle of Array.from(this.liveStreams)) {
      if (handle.tokenId === tokenId) {
        handle.terminate("revoked");
        closedCount += 1;
      }
    }
    return closedCount;
  }

  handleEvents(request: Request, url: URL, principal: ApiV1Principal): Response {
    const accept = (request.headers.get("accept") ?? "").toLowerCase();
    const wantsSse = accept.includes("text/event-stream");
    const includePrivate = principal.isRootKey || principal.scopes.has("write:conversations");

    const rawAfterParam = url.searchParams.get("after");
    const rawLastEventId = request.headers.get("last-event-id");
    // ADR-0018 Decision 4: for SSE reconnects (e.g. after 300s Cloudflare TTL), standard
    // `EventSource` keeps the original URL `?after=...` and sends the latest received seq in
    // `Last-Event-ID`. `Last-Event-ID` MUST take strict precedence over `?after=` in SSE mode.
    const explicitCursorRaw = wantsSse
      ? rawLastEventId !== null && rawLastEventId.trim() !== ""
        ? rawLastEventId
        : rawAfterParam !== null && rawAfterParam.trim() !== ""
          ? rawAfterParam
          : null
      : rawAfterParam !== null && rawAfterParam.trim() !== ""
        ? rawAfterParam
        : null;

    let explicitCursor: number | null = null;
    if (explicitCursorRaw !== null) {
      explicitCursor = parseNonNegInt(explicitCursorRaw);
      if (explicitCursor === null) {
        return json({ error: "bad_request" }, 400);
      }
    }

    const limit = parseBoundedInt(
      url.searchParams.get("limit"),
      1,
      API_EVENT_MAX_LIMIT,
      API_EVENT_DEFAULT_LIMIT,
    );
    if (limit === null) return json({ error: "bad_request" }, 400);

    // Mode A — hibernation-friendly JSON polling (default).
    if (!wantsSse) {
      const startCursor =
        explicitCursor !== null
          ? explicitCursor
          : Math.max(0, (this.deps.ledger.apiEvents.minRetainedSeq() ?? 1) - 1);
      const queried = this.deps.ledger.apiEvents.query({
        after: startCursor,
        limit,
        includePrivate,
        checkExpiry: explicitCursor !== null,
      });
      if (!queried.ok) {
        return json(
          {
            error: "cursor_expired",
            cursor: queried.headCursor,
            oldestSeq: queried.oldestSeq,
          },
          410,
        );
      }
      return json(
        {
          events: queried.events,
          nextCursor: queried.nextCursor,
          hasMore: queried.hasMore,
          pollIntervalMs: API_V1_POLL_INTERVAL_MS,
        },
        200,
        { "x-otto-poll-interval-ms": String(API_V1_POLL_INTERVAL_MS) },
      );
    }

    // Mode B — bounded SSE (`Accept: text/event-stream`).
    if (this.activeSseStreams >= API_V1_MAX_SSE_STREAMS) {
      return json({ error: "rate_limited" }, 429, { "retry-after": "5" });
    }

    const startCursor =
      explicitCursor !== null ? explicitCursor : this.deps.ledger.apiEvents.headSeq();
    if (explicitCursor !== null) {
      // Validate cursor expiry before switching into 200 text/event-stream so expired clients get HTTP 410.
      const check = this.deps.ledger.apiEvents.query({
        after: explicitCursor,
        limit: 1,
        includePrivate,
        checkExpiry: true,
      });
      if (!check.ok) {
        return json(
          {
            error: "cursor_expired",
            cursor: check.headCursor,
            oldestSeq: check.oldestSeq,
          },
          410,
        );
      }
    }

    const defaultTtlMs = isCloudflareWorkersRuntime()
      ? API_V1_SSE_CLOUDFLARE_TTL_MS
      : API_V1_SSE_NODE_TTL_MS;
    const ttlMs = Math.max(20, this.sseOptionsOverride?.ttlMs ?? defaultTtlMs);
    const keepaliveMs = Math.max(10, this.sseOptionsOverride?.keepaliveMs ?? API_V1_SSE_KEEPALIVE_MS);

    let lastSentCursor = startCursor;
    let closed = false;
    let waitingForPull = false;
    let pendingEvents: ApiEventRecord[] = [];
    let pendingIdx = 0;
    let pendingNextCursor = startCursor;
    let pendingHasMore = false;
    let dirtyDuringBackpressure = false;
    let lastTokenCheckAt = this.deps.now?.() ?? Date.now();
    let unsubscribe: (() => void) | null = null;
    let ttlTimer: ReturnType<typeof setTimeout> | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let continuationTimer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    this.activeSseStreams += 1;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.liveStreams.delete(streamHandle);
      this.activeSseStreams = Math.max(0, this.activeSseStreams - 1);
      pendingEvents = [];
      pendingIdx = 0;
      pendingHasMore = false;
      dirtyDuringBackpressure = false;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (ttlTimer !== null) {
        clearTimeout(ttlTimer);
        ttlTimer = null;
      }
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (continuationTimer !== null) {
        clearTimeout(continuationTimer);
        continuationTimer = null;
      }
      if (onAbort) {
        request.signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
    };

    const closeWithEndFrame = (reason: "ttl" | "revoked" | "expired") => {
      if (closed) return;
      const ctrl = streamController;
      if (ctrl) {
        try {
          ctrl.enqueue(
            enc.encode(
              `id: ${lastSentCursor}\nretry: ${API_V1_SSE_RETRY_MS}\nevent: stream_end\ndata: ${JSON.stringify({
                reason,
                cursor: lastSentCursor,
              })}\n\n`,
            ),
          );
        } catch {
          // Stream already closed.
        }
      }
      cleanup();
      if (ctrl) {
        try {
          ctrl.close();
        } catch {
          // Stream already closed.
        }
      }
    };

    const streamHandle: ActiveSseStreamHandle = {
      tokenId: principal.tokenId,
      terminate: (reason) => closeWithEndFrame(reason),
    };
    this.liveStreams.add(streamHandle);

    /** Verifies a scoped token has not been revoked or expired since connection open (Review M6). */
    const ensureTokenStillActive = (force = false): boolean => {
      if (principal.isRootKey || !principal.tokenId) return true;
      const nowMs = this.deps.now?.() ?? Date.now();
      if (!force && nowMs - lastTokenCheckAt < API_V1_SSE_TOKEN_RECHECK_MS) return true;
      lastTokenCheckAt = nowMs;
      const record = this.deps.ledger.apiTokens.get(principal.tokenId, nowMs);
      if (!record || record.revokedAt !== null) {
        closeWithEndFrame("revoked");
        return false;
      }
      if (!record.active) {
        closeWithEndFrame("expired");
        return false;
      }
      return true;
    };

    const send = (chunk: string): boolean => {
      if (closed || !streamController) return false;
      try {
        streamController.enqueue(enc.encode(chunk));
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    const flushEvents = (forceTokenCheck = false): void => {
      if (closed || !streamController) return;
      if (!ensureTokenStillActive(forceTokenCheck)) return;
      // Review S8: Honor ReadableStream backpressure (`desiredSize <= 0`) so slow readers or
      // multi-day backlog replays never grow isolate/Node heap unboundedly.
      if (streamController.desiredSize !== null && streamController.desiredSize <= 0) {
        waitingForPull = true;
        return;
      }
      waitingForPull = false;
      let morePending = false;
      let pagesFetched = 0;
      while (true) {
        if (closed || !streamController) return;
        if (streamController.desiredSize !== null && streamController.desiredSize <= 0) {
          waitingForPull = true;
          morePending = false;
          break;
        }
        // MF-8: Drain any already-fetched page before querying SQLite again so backpressure
        // (`desiredSize <= 0`) never re-reads the same 100-row batch on every `pull()`.
        if (pendingIdx >= pendingEvents.length) {
          if (pagesFetched >= API_V1_SSE_BURST_PAGES) {
            morePending = true;
            break;
          }
          dirtyDuringBackpressure = false;
          const batch = this.deps.ledger.apiEvents.query({
            after: lastSentCursor,
            limit: API_EVENT_DEFAULT_LIMIT,
            includePrivate,
            checkExpiry: false,
          });
          pagesFetched += 1;
          if (!batch.ok) {
            pendingEvents = [];
            pendingIdx = 0;
            pendingHasMore = false;
            morePending = false;
            break;
          }
          pendingEvents = batch.events;
          pendingIdx = 0;
          pendingNextCursor = batch.nextCursor;
          pendingHasMore = batch.hasMore;
        }
        while (pendingIdx < pendingEvents.length) {
          const ev = pendingEvents[pendingIdx++]!;
          if (!send(formatSseEventFrame(ev))) return;
          lastSentCursor = ev.seq;
          if (streamController.desiredSize !== null && streamController.desiredSize <= 0) {
            waitingForPull = true;
            return;
          }
        }
        if (pendingNextCursor > lastSentCursor) {
          lastSentCursor = pendingNextCursor;
        }
        pendingEvents = [];
        pendingIdx = 0;
        if (!pendingHasMore && !dirtyDuringBackpressure) {
          morePending = false;
          break;
        }
        morePending = true;
      }
      if (morePending && !waitingForPull && !closed && continuationTimer === null) {
        continuationTimer = setTimeout(() => {
          continuationTimer = null;
          flushEvents(false);
        }, 0);
      }
    };

    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          streamController = controller;
          try {
            // Anchor EventSource.lastEventId immediately so even an idle stream resumes with zero gap.
            if (!send(`retry: ${API_V1_SSE_RETRY_MS}\nid: ${lastSentCursor}\n\n`)) return;
            flushEvents(true);
            if (closed) return;

            unsubscribe = this.deps.ledger.apiEvents.subscribe(() => {
              dirtyDuringBackpressure = true;
              flushEvents(true);
            });

            keepaliveTimer = setInterval(() => {
              if (!ensureTokenStillActive(true)) return;
              if (streamController && (streamController.desiredSize === null || streamController.desiredSize > 0)) {
                send(": keepalive\n\n");
              }
            }, keepaliveMs);

            ttlTimer = setTimeout(() => {
              if (closed) return;
              if (!ensureTokenStillActive(true)) return;
              flushEvents(false);
              closeWithEndFrame("ttl");
            }, ttlMs);

            onAbort = () => {
              cleanup();
              try {
                controller.close();
              } catch {
                // Stream already closed.
              }
            };
            if (request.signal.aborted) {
              onAbort();
            } else {
              request.signal.addEventListener("abort", onAbort, { once: true });
            }
          } catch (err) {
            cleanup();
            throw err;
          }
        },
        pull: () => {
          if (!closed && waitingForPull) {
            flushEvents(false);
          }
        },
        cancel: () => {
          cleanup();
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
    );

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }
}
