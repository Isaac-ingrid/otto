// Watermark-safe periodic retention, storage health metrics, and FTS5 integrity/rebuild (Feature F3).
import type { LedgerSql } from "./ledger-types.ts";

export interface RetentionStoreDeps {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
}

export interface StorageTableMetric {
  table: string;
  rows: number;
  estimatedBytes: number;
}

export interface StorageHealthReport {
  tables: StorageTableMetric[];
  totalRows: number;
  totalEstimatedBytes: number;
  unprocessedInbox: number;
}

export interface FtsIntegrityResult {
  ok: boolean;
  ftsRows: number;
  threadRows: number;
  error: string | null;
}

export interface RetentionPruneOptions {
  nowMs?: number;
  /** Off by default (N1): never silently delete owner conversation history (`sh_inbound`/`sh_outbound`). */
  includeConversationHistory?: boolean;
  /** When true, computes exact prunable row counts without deleting any data. */
  dryRun?: boolean;
}

export interface RetentionPruneResult {
  eventInbox: number;
  outbox: number;
  channelLog: number;
  inbound: number;
  outbound: number;
  webRequests: number;
  dryRun: boolean;
  includeConversationHistory: boolean;
}

export function createRetentionStore(deps: RetentionStoreDeps) {
  const { sql, tx, now } = deps;
  const DAY_MS = 86_400_000;

  const retention = {
    /**
     * Watermark-safe periodic cleanup for high-churn operational tables (Feature F3 / N1).
     * Never removes unprocessed inbox events, in-flight outbox commands, open questions, or active runs.
     * Owner conversation history (`sh_inbound`, `sh_outbound`) is preserved by default unless explicitly opted in.
     */
    prune(nowOrOptions?: number | RetentionPruneOptions): RetentionPruneResult {
      const opts: RetentionPruneOptions =
        typeof nowOrOptions === "number" ? { nowMs: nowOrOptions } : (nowOrOptions ?? {});
      const nowMs = opts.nowMs ?? now();
      const includeConversationHistory = opts.includeConversationHistory === true;
      const dryRun = opts.dryRun === true;
      const inboxCutoff = nowMs - 14 * DAY_MS;
      const outboxCutoff = nowMs - 30 * DAY_MS;
      const logCutoff = nowMs - 30 * DAY_MS;
      const msgCutoff = nowMs - 90 * DAY_MS;
      const webReqCutoff = nowMs - 14 * DAY_MS;

      if (dryRun) {
        const eventInbox = sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM event_inbox
          WHERE receivedAt < ${inboxCutoff}
            AND seq <= COALESCE((SELECT wa.processedUpTo FROM worker_ack wa WHERE wa.workerId = event_inbox.workerId), 0)
        `[0]!.n;
        const outbox = sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM outbox
          WHERE createdAt < ${outboxCutoff}
            AND state IN ('acked', 'done', 'failed', 'cancelled', 'expired', 'ambiguous')
        `[0]!.n;
        const channelLog = sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM sh_channel_log WHERE ts < ${logCutoff}
        `[0]!.n;
        const inbound = includeConversationHistory
          ? sql<{ n: number }>`
              SELECT COUNT(*) AS n FROM sh_inbound
              WHERE receivedAt < ${msgCutoff}
                AND msgId NOT IN (SELECT replyTo FROM sh_run WHERE status = 'open' AND replyTo IS NOT NULL)
            `[0]!.n
          : 0;
        const outbound = includeConversationHistory
          ? sql<{ n: number }>`
              SELECT COUNT(*) AS n FROM sh_outbound
              WHERE createdAt < ${msgCutoff}
                AND status IN ('sent', 'failed')
                AND (questionId IS NULL OR questionId NOT IN (SELECT qid FROM sh_question WHERE status = 'open'))
            `[0]!.n
          : 0;
        const webRequests = sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM sh_web_request
          WHERE createdAt < ${webReqCutoff}
            AND status = 'done'
        `[0]!.n;
        return { eventInbox, outbox, channelLog, inbound, outbound, webRequests, dryRun: true, includeConversationHistory };
      }

      return tx(() => {
        sql`
          DELETE FROM event_inbox
          WHERE receivedAt < ${inboxCutoff}
            AND seq <= COALESCE((SELECT wa.processedUpTo FROM worker_ack wa WHERE wa.workerId = event_inbox.workerId), 0)
        `;
        const eventInbox = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;

        sql`
          DELETE FROM event_gap
          WHERE EXISTS (
            SELECT 1 FROM worker_ack wa
            WHERE wa.workerId = event_gap.workerId AND event_gap.toSeq <= wa.processedUpTo
          )
        `;

        sql`
          DELETE FROM outbox
          WHERE createdAt < ${outboxCutoff}
            AND state IN ('acked', 'done', 'failed', 'cancelled', 'expired', 'ambiguous')
        `;
        const outbox = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;

        sql`DELETE FROM sh_channel_log WHERE ts < ${logCutoff}`;
        const channelLog = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;

        let inbound = 0;
        let outbound = 0;
        if (includeConversationHistory) {
          sql`
            DELETE FROM sh_inbound
            WHERE receivedAt < ${msgCutoff}
              AND msgId NOT IN (SELECT replyTo FROM sh_run WHERE status = 'open' AND replyTo IS NOT NULL)
          `;
          inbound = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;

          sql`
            DELETE FROM sh_outbound
            WHERE createdAt < ${msgCutoff}
              AND status IN ('sent', 'failed')
              AND (questionId IS NULL OR questionId NOT IN (SELECT qid FROM sh_question WHERE status = 'open'))
          `;
          outbound = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;
        }

        sql`
          DELETE FROM sh_web_request
          WHERE createdAt < ${webReqCutoff}
            AND status = 'done'
        `;
        const webRequests = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;

        return { eventInbox, outbox, channelLog, inbound, outbound, webRequests, dryRun: false, includeConversationHistory };
      });
    },

    /** Row counts and estimated payload byte sizes for core operational tables (Feature F3). */
    storageHealth(): StorageHealthReport {
      const stat = (
        table: string,
        fn: () => { n: number; b: number },
      ): StorageTableMetric => {
        try {
          const r = fn();
          return { table, rows: Number(r.n ?? 0), estimatedBytes: Number(r.b ?? 0) };
        } catch {
          return { table, rows: 0, estimatedBytes: 0 };
        }
      };

      const tables: StorageTableMetric[] = [
        stat("sh_thread", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(title) + LENGTH(COALESCE(goal,'')) + LENGTH(COALESCE(summary,''))), 0) AS b FROM sh_thread
        `[0]!),
        stat("sh_worker", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(workerId) + LENGTH(COALESCE(lastProgress,'')) + LENGTH(COALESCE(contractJson,''))), 0) AS b FROM sh_worker
        `[0]!),
        stat("sh_report", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(summary) + LENGTH(COALESCE(changes,'')) + LENGTH(COALESCE(git,''))), 0) AS b FROM sh_report
        `[0]!),
        stat("sh_timeline", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(text) + LENGTH(COALESCE(refs,''))), 0) AS b FROM sh_timeline
        `[0]!),
        stat("event_inbox", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(payload)), 0) AS b FROM event_inbox
        `[0]!),
        stat("outbox", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(payload) + LENGTH(COALESCE(result,''))), 0) AS b FROM outbox
        `[0]!),
        stat("sh_artifact", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(content) + LENGTH(COALESCE(summary,''))), 0) AS b FROM sh_artifact
        `[0]!),
        stat("sh_channel_log", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(reason) + LENGTH(COALESCE(detail,''))), 0) AS b FROM sh_channel_log
        `[0]!),
        stat("sh_inbound", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(COALESCE(text,''))), 0) AS b FROM sh_inbound
        `[0]!),
        stat("sh_outbound", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(payload)), 0) AS b FROM sh_outbound
        `[0]!),
        stat("sh_run", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(text) + LENGTH(COALESCE(resultText,''))), 0) AS b FROM sh_run
        `[0]!),
        stat("sh_web_request", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(COALESCE(payload,''))), 0) AS b FROM sh_web_request
        `[0]!),
      ];

      let unprocessedInbox = 0;
      try {
        unprocessedInbox =
          sql<{ n: number }>`
            SELECT COUNT(*) AS n
            FROM event_inbox ei
            WHERE ei.seq > COALESCE((SELECT wa.processedUpTo FROM worker_ack wa WHERE wa.workerId = ei.workerId), 0)
          `[0]?.n ?? 0;
      } catch {
        unprocessedInbox = 0;
      }

      return {
        tables,
        totalRows: tables.reduce((sum, item) => sum + item.rows, 0),
        totalEstimatedBytes: tables.reduce((sum, item) => sum + item.estimatedBytes, 0),
        unprocessedInbox,
      };
    },

    /** Verifies SQLite FTS5 structural integrity and row parity with `sh_thread` (Feature F3). */
    checkFtsIntegrity(): FtsIntegrityResult {
      let threadRows = 0;
      let ftsRows = 0;
      try {
        threadRows = sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_thread`[0]?.n ?? 0;
        ftsRows = sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_thread_fts`[0]?.n ?? 0;
        sql`INSERT INTO sh_thread_fts(sh_thread_fts) VALUES('integrity-check')`;
        const misalignedRows =
          sql<{ n: number }>`
            SELECT COUNT(*) AS n
            FROM sh_thread t
            LEFT JOIN sh_thread_fts f ON f.rowid = t.rowid AND f.threadId = t.threadId
            WHERE f.threadId IS NULL
          `[0]?.n ?? 0;
        const ok = ftsRows === threadRows && misalignedRows === 0;
        const error = ok
          ? null
          : ftsRows !== threadRows
            ? `row_count_mismatch(fts=${ftsRows},threads=${threadRows})`
            : `rowid_alignment_mismatch(misaligned=${misalignedRows},threads=${threadRows})`;
        return {
          ok,
          ftsRows,
          threadRows,
          error,
        };
      } catch (err) {
        return {
          ok: false,
          ftsRows,
          threadRows,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    /** Rebuilds `sh_thread_fts` keyed by `sh_thread.rowid` inside one transaction (Feature F3). */
    rebuildThreadFts(): { indexedThreads: number; integrity: FtsIntegrityResult } {
      const indexedThreads = tx(() => {
        sql`DELETE FROM sh_thread_fts`;
        sql`
          INSERT INTO sh_thread_fts (rowid, threadId, body)
          SELECT th.rowid, th.threadId,
            COALESCE(th.title, '') || ' ' || COALESCE(th.goal, '') || ' ' || COALESCE(th.summary, '') || ' ' ||
            COALESCE((SELECT r.summary FROM sh_report r WHERE r.threadId = th.threadId ORDER BY r.receivedAt DESC, r.seq DESC LIMIT 1), '')
          FROM sh_thread th
        `;
        return sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_thread_fts`[0]?.n ?? 0;
      });
      return { indexedThreads, integrity: retention.checkFtsIntegrity() };
    },
  };
  return retention;
}

export type RetentionStore = ReturnType<typeof createRetentionStore>;
