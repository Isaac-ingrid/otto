// ADR-0018 Decision 4: Append-only monotonic event projection (`sh_api_event`) for hibernation-friendly
// polling (`GET /api/v1/events?after=<seq>`) and bounded SSE streaming.
// Rows are written inside the same transaction at four choke points:
// 1. `timeline.add()`
// 2. Worker state transitions in `ledger-events.ts`
// 3. Cooldown upserts/clears in `ledger-cooldowns.ts`
// 4. Outbound settlement in `ledger.ts` (`outbound.settleSent` / `outbound.settleFailure`)
import { clampUtf16Prefix, redactSensitiveData, redactSensitiveText } from "./profiles-artifacts.ts";
import type { SqlExecutor } from "./schema.ts";

export const API_EVENT_RETENTION_DAYS = 14;
export const API_EVENT_MAX_SUMMARY_CHARS = 500;
export const API_EVENT_MAX_DATA_BYTES = 4096;
export const API_EVENT_DEFAULT_LIMIT = 100;
export const API_EVENT_MAX_LIMIT = 200;

export interface ApiEventRecord {
  seq: number;
  ts: number;
  kind: string;
  threadId: string | null;
  workerId: string | null;
  roleId: string | null;
  isPrivate: boolean;
  summary: string;
  data: Record<string, unknown>;
}

export interface AppendApiEventInput {
  kind: string;
  ts?: number;
  threadId?: string | null;
  workerId?: string | null;
  roleId?: string | null;
  isPrivate?: boolean;
  summary: string;
  data?: Record<string, unknown> | null;
}

export interface QueryApiEventsInput {
  after: number;
  limit?: number;
  includePrivate: boolean;
  /** When true, enforces `410 cursor_expired` if `after` falls before retained history. */
  checkExpiry?: boolean;
}

export type QueryApiEventsResult =
  | {
      ok: true;
      events: ApiEventRecord[];
      nextCursor: number;
      hasMore: boolean;
      headCursor: number;
    }
  | {
      ok: false;
      code: "cursor_expired";
      headCursor: number;
      oldestSeq: number | null;
    };

const enc = new TextEncoder();

function sanitizeSummary(raw: string): string {
  const redacted = redactSensitiveText(raw).replace(/\s+/g, " ").trim();
  if (redacted.length <= API_EVENT_MAX_SUMMARY_CHARS) return redacted;
  return `${clampUtf16Prefix(redacted, API_EVENT_MAX_SUMMARY_CHARS - 1)}…`;
}

function sanitizeDataJson(data: Record<string, unknown> | null | undefined): string {
  if (!data) return "{}";
  try {
    const cleaned = redactSensitiveData(data);
    const raw = JSON.stringify(cleaned);
    if (enc.encode(raw).byteLength <= API_EVENT_MAX_DATA_BYTES) {
      return raw;
    }
    const keys = Object.keys(data)
      .slice(0, 16)
      .map((k) => clampUtf16Prefix(redactSensitiveText(k), 64));
    for (let take = keys.length; take >= 0; take -= 1) {
      const fallback = JSON.stringify({ truncated: true, keys: keys.slice(0, take) });
      if (enc.encode(fallback).byteLength <= API_EVENT_MAX_DATA_BYTES) {
        return fallback;
      }
    }
    return JSON.stringify({ truncated: true });
  } catch {
    return "{}";
  }
}

interface RawApiEventRow {
  seq: number;
  ts: number;
  kind: string;
  threadId: string | null;
  workerId: string | null;
  roleId: string | null;
  isPrivate: number;
  summary: string;
  dataJson: string;
}

function toRecord(row: RawApiEventRow): ApiEventRecord {
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(row.dataJson)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = {};
  }
  return {
    seq: Number(row.seq),
    ts: Number(row.ts),
    kind: String(row.kind),
    threadId: row.threadId === null ? null : String(row.threadId),
    workerId: row.workerId === null ? null : String(row.workerId),
    roleId: row.roleId === null ? null : String(row.roleId),
    isPrivate: Number(row.isPrivate) !== 0,
    summary: String(row.summary),
    data,
  };
}

export function createApiEventStore(deps: { sql: SqlExecutor; now: () => number; isInTx?: () => boolean }) {
  const { sql, now, isInTx } = deps;
  let tablePresent: boolean | null = null;
  const listeners = new Set<() => void>();
  let notifyQueued = false;
  let pendingTxNotify = false;

  const ensureTablePresent = (): boolean => {
    if (tablePresent === true) return true;
    try {
      const n =
        sql<{ n: number }>`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sh_api_event'`[0]
          ?.n ?? 0;
      if (n > 0) {
        tablePresent = true;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const scheduleNotify = (): void => {
    if (listeners.size === 0 || notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      for (const listener of Array.from(listeners)) {
        try {
          listener();
        } catch {
          // Never allow one broken SSE subscriber to affect other listeners.
        }
      }
    });
  };

  const bounds = (): { minSeq: number | null; headSeq: number } => {
    if (!ensureTablePresent()) return { minSeq: null, headSeq: 0 };
    const agg = sql<{ minSeq: number | null; maxSeq: number | null }>`
      SELECT MIN(seq) AS minSeq, MAX(seq) AS maxSeq FROM sh_api_event
    `[0];
    let sqliteSeq = 0;
    try {
      const seqRow = sql<{ seq: number }>`
        SELECT seq FROM sqlite_sequence WHERE name = 'sh_api_event'
      `[0];
      if (seqRow && Number.isFinite(Number(seqRow.seq))) {
        sqliteSeq = Number(seqRow.seq);
      }
    } catch {
      sqliteSeq = 0;
    }
    const maxSeq = agg?.maxSeq === null || agg?.maxSeq === undefined ? 0 : Number(agg.maxSeq);
    const minSeq = agg?.minSeq === null || agg?.minSeq === undefined ? null : Number(agg.minSeq);
    return { minSeq, headSeq: Math.max(maxSeq, sqliteSeq) };
  };

  return {
    append(input: AppendApiEventInput): number | null {
      if (!ensureTablePresent()) return null;
      // Always stamp sh_api_event.ts with the DO's own monotonic clock (never a remote connector
      // clock) so 14-day `WHERE ts < cutoff` pruning can only ever remove a contiguous seq prefix.
      const ts = Math.trunc(now());
      const summary = sanitizeSummary(input.summary);
      const dataJson = sanitizeDataJson(input.data);
      const isPrivate = input.isPrivate ? 1 : 0;
      sql`
        INSERT INTO sh_api_event (ts, kind, threadId, workerId, roleId, isPrivate, summary, dataJson)
        VALUES (
          ${ts},
          ${input.kind},
          ${input.threadId ?? null},
          ${input.workerId ?? null},
          ${input.roleId ?? null},
          ${isPrivate},
          ${summary},
          ${dataJson}
        )
      `;
      const seq = Number(sql<{ id: number }>`SELECT last_insert_rowid() AS id`[0]?.id ?? 0);
      if (isInTx?.()) {
        pendingTxNotify = true;
      } else {
        scheduleNotify();
      }
      return seq > 0 ? seq : null;
    },

    /** Called by `ledger.tx()` only after the outermost transaction commits cleanly. */
    flushPendingNotify(): void {
      if (!pendingTxNotify) return;
      pendingTxNotify = false;
      scheduleNotify();
    },

    /** Called by `ledger.tx()` if the outermost transaction rolls back. */
    discardPendingNotify(): void {
      pendingTxNotify = false;
    },

    headSeq(): number {
      return bounds().headSeq;
    },

    minRetainedSeq(): number | null {
      return bounds().minSeq;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    query(input: QueryApiEventsInput): QueryApiEventsResult {
      const { minSeq, headSeq } = bounds();
      const limit = Math.max(
        1,
        Math.min(API_EVENT_MAX_LIMIT, Math.trunc(input.limit ?? API_EVENT_DEFAULT_LIMIT)),
      );
      const after = Math.max(0, Math.trunc(input.after));

      if (input.checkExpiry !== false) {
        if (after > headSeq) {
          return { ok: false, code: "cursor_expired", headCursor: headSeq, oldestSeq: minSeq };
        }
        if (minSeq !== null && after + 1 < minSeq) {
          return { ok: false, code: "cursor_expired", headCursor: headSeq, oldestSeq: minSeq };
        }
        if (minSeq === null && headSeq > 0 && after < headSeq) {
          return { ok: false, code: "cursor_expired", headCursor: headSeq, oldestSeq: null };
        }
      }

      if (!ensureTablePresent()) {
        return { ok: true, events: [], nextCursor: 0, hasMore: false, headCursor: 0 };
      }

      const rows = input.includePrivate
        ? sql<RawApiEventRow>`
            SELECT seq, ts, kind, threadId, workerId, roleId, isPrivate, summary, dataJson
            FROM sh_api_event
            WHERE seq > ${after}
            ORDER BY seq ASC
            LIMIT ${limit + 1}
          `
        : sql<RawApiEventRow>`
            SELECT seq, ts, kind, threadId, workerId, roleId, isPrivate, summary, dataJson
            FROM sh_api_event
            WHERE seq > ${after} AND isPrivate = 0
            ORDER BY seq ASC
            LIMIT ${limit + 1}
          `;

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const events = page.map(toRecord);
      const nextCursor = hasMore
        ? events[events.length - 1]!.seq
        : headSeq;

      return {
        ok: true,
        events,
        nextCursor,
        hasMore,
        headCursor: headSeq,
      };
    },
  };
}

export type ApiEventStore = ReturnType<typeof createApiEventStore>;
