// Watermark-safe periodic retention, storage health metrics, and FTS5 integrity/rebuild (Feature F3).
import { API_EVENT_RETENTION_DAYS } from "./api-events.ts";
import { ARTIFACT_SHARE_RETENTION_DAYS } from "./artifact-share-scan.ts";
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
  roleSuggestions: number;
  skippedEvents: number;
  archivedDiagnosisArtifacts: number;
  archivedArtifactAssets: number;
  expiredArtifactStaging: number;
  apiEvents: number;
  artifactShares: number;
  dryRun: boolean;
  includeConversationHistory: boolean;
}

type SqlParam = string | number | boolean | null;

type PrunableTable =
  | "event_inbox"
  | "outbox"
  | "sh_channel_log"
  | "sh_inbound"
  | "sh_outbound"
  | "sh_web_request"
  | "sh_role_suggestion"
  | "sh_skipped_event"
  | "sh_artifact"
  | "sh_artifact_asset"
  | "sh_artifact_upload_staging"
  | "sh_api_event"
  | "sh_artifact_share";

interface WhereFragment {
  readonly parts: readonly string[];
  readonly values: readonly SqlParam[];
}

const where = (strings: TemplateStringsArray, ...values: SqlParam[]): WhereFragment => ({
  parts: [...strings],
  values,
});

function joinAnd(fragments: readonly (WhereFragment | false)[]): WhereFragment {
  const active = fragments.filter((f): f is WhereFragment => Boolean(f));
  if (active.length === 0) return where`1 = 1`;
  const parts: string[] = [];
  const values: SqlParam[] = [];
  active.forEach((frag, idx) => {
    if (idx === 0) {
      parts.push(`(${frag.parts[0]!}`);
    } else {
      parts[parts.length - 1] += `) AND (${frag.parts[0]!}`;
    }
    for (let i = 1; i < frag.parts.length; i += 1) {
      parts.push(frag.parts[i]!);
    }
    values.push(...frag.values);
  });
  parts[parts.length - 1] += ")";
  return { parts, values };
}

function makeTemplateStrings(parts: readonly string[]): TemplateStringsArray {
  return Object.assign([...parts], { raw: [...parts] }) as TemplateStringsArray;
}

export function createRetentionStore(deps: RetentionStoreDeps) {
  const { sql, tx, now } = deps;
  const DAY_MS = 86_400_000;

  const hasTable = (name: string): boolean => {
    try {
      return (
        (sql<{ n: number }>`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ${name}`[0]?.n ??
          0) > 0
      );
    } catch {
      return false;
    }
  };

  const countOrDelete = (isDry: boolean, table: PrunableTable, clause: WhereFragment): number => {
    const prefix = isDry ? `SELECT COUNT(*) AS n FROM ${table} WHERE ` : `DELETE FROM ${table} WHERE `;
    const tpl = makeTemplateStrings([prefix + clause.parts[0]!, ...clause.parts.slice(1)]);
    if (isDry) {
      return Number(sql<{ n: number }>(tpl, ...clause.values)[0]?.n ?? 0);
    }
    sql(tpl, ...clause.values);
    return Number(sql<{ changes: number }>`SELECT changes() AS changes`[0]?.changes ?? 0);
  };

  // First attempts precede retries, even after hibernation. Persisting
  // `deleteAttempt` rotates the retry queue across restarts so a full batch of
  // persistent failures cannot starve later rows.
  const retention = {
    async pruneMedia(store:import("./media-store.ts").MediaStore|null,ts=now(),onError?: (err:unknown)=>void) {
      if (!store || !hasTable("sh_artifact_media")) return 0;
      let count=0;
      const expired=sql<{mediaId:string}>`SELECT mediaId FROM sh_artifact_media WHERE expiresAt<=${ts}
        ORDER BY deleteAttempt ASC, state='deleting', mediaId ASC LIMIT 32`;
      for(const {mediaId} of expired) {
        try {
          if (!sql`SELECT 1 FROM sh_artifact_media WHERE mediaId=${mediaId} AND expiresAt<=${ts}`.length) continue;
          sql`UPDATE sh_artifact_media SET state='deleting', deleteAttempt=deleteAttempt+1 WHERE mediaId=${mediaId}`;
          await store.delete(mediaId);
          sql`DELETE FROM sh_artifact_media WHERE mediaId=${mediaId} AND state='deleting'`;
          count++;
        } catch (err) {
          // The row remains private and eligible for the next maintenance pass.
          onError?.(err);
        }
      }
      return count;
    },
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
      const apiEventCutoff = nowMs - API_EVENT_RETENTION_DAYS * DAY_MS;
      const shareCutoff = nowMs - ARTIFACT_SHARE_RETENTION_DAYS * DAY_MS;
      const cutoff7d = nowMs - 7 * DAY_MS;
      const cutoff24h = nowMs - DAY_MS;
      const cutoff30d = nowMs - 30 * DAY_MS;
      const msgCutoff = nowMs - 90 * DAY_MS;
      const webReqCutoff = nowMs - 14 * DAY_MS;

      const hasEventGap = hasTable("event_gap");
      const hasRoleSuggestions = hasTable("sh_role_suggestion");
      const hasSkippedEvents = hasTable("sh_skipped_event");
      const hasArtifact = hasTable("sh_artifact");
      const hasArtifactAsset = hasTable("sh_artifact_asset");
      const hasArtifactStaging = hasTable("sh_artifact_upload_staging");
      const hasArtifactShare = hasTable("sh_artifact_share");
      const hasApiEvent = hasTable("sh_api_event");
      const hasThread = hasTable("sh_thread");
      const hasThreadArchivedAt =
        hasThread &&
        (() => {
          try {
            return sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_thread')`.some(
              (r) => r.name === "archivedAt",
            );
          } catch {
            return false;
          }
        })();
      const hasProject = hasTable("sh_project");

      const executePass = (isDry: boolean): RetentionPruneResult => {
        if (!isDry && hasTable("sh_continuation_brief")) {
          sql`DELETE FROM sh_continuation_brief WHERE expiresAt <= ${nowMs}`;
        }
        const eventInbox = countOrDelete(
          isDry,
          "event_inbox",
          where`receivedAt < ${inboxCutoff} AND seq <= COALESCE((SELECT wa.processedUpTo FROM worker_ack wa WHERE wa.workerId = event_inbox.workerId), 0)`,
        );
        if (!isDry && hasEventGap) {
          sql`
            DELETE FROM event_gap
            WHERE EXISTS (
              SELECT 1 FROM worker_ack wa
              WHERE wa.workerId = event_gap.workerId AND event_gap.toSeq <= wa.processedUpTo
            )
          `;
        }

        const outbox = countOrDelete(
          isDry,
          "outbox",
          where`createdAt < ${cutoff30d} AND state IN ('acked', 'done', 'failed', 'cancelled', 'expired', 'ambiguous')`,
        );
        const channelLog = countOrDelete(isDry, "sh_channel_log", where`ts < ${cutoff30d}`);

        const inbound = includeConversationHistory
          ? countOrDelete(
              isDry,
              "sh_inbound",
              where`receivedAt < ${msgCutoff} AND msgId NOT IN (SELECT replyTo FROM sh_run WHERE status = 'open' AND replyTo IS NOT NULL)`,
            )
          : 0;
        const outbound = includeConversationHistory
          ? countOrDelete(
              isDry,
              "sh_outbound",
              where`createdAt < ${msgCutoff} AND status IN ('sent', 'failed') AND (questionId IS NULL OR questionId NOT IN (SELECT qid FROM sh_question WHERE status = 'open'))`,
            )
          : 0;

        const webRequests = countOrDelete(
          isDry,
          "sh_web_request",
          // Confirmed handoffs hold both the original external references and replay identity.
          where`createdAt < ${webReqCutoff} AND status = 'done' AND id NOT LIKE 'readonly:%' AND id NOT LIKE 'handoff:%'`,
        );

        const roleSuggestions = hasRoleSuggestions
          ? countOrDelete(
              isDry,
              "sh_role_suggestion",
              where`status IN ('accepted', 'dismissed', 'failed') AND COALESCE(decidedAt, createdAt) < ${cutoff30d} AND (quietUntil IS NULL OR quietUntil <= ${nowMs})`,
            )
          : 0;

        const skippedEvents = hasSkippedEvents
          ? countOrDelete(
              isDry,
              "sh_skipped_event",
              where`replayedAt IS NOT NULL AND replayedAt < ${cutoff30d}`,
            )
          : 0;

        const archivedDiagnosisArtifacts =
          hasArtifact && hasThread
            ? countOrDelete(
                isDry,
                "sh_artifact",
                joinAnd([
                  where`kind = 'diagnosis' AND createdAt < ${cutoff30d} AND threadId IN (SELECT threadId FROM sh_thread WHERE archived = 1)`,
                  hasProject &&
                    where`artifactId NOT IN (SELECT blueprintArtifactId FROM sh_project WHERE blueprintArtifactId IS NOT NULL)`,
                  hasRoleSuggestions &&
                    where`NOT EXISTS (
                      SELECT 1 FROM sh_role_suggestion s
                      WHERE s.status IN ('pending', 'snoozed')
                        AND (
                          s.threadId = sh_artifact.threadId
                          OR instr(COALESCE(s.proposedActionJson, ''), sh_artifact.artifactId) > 0
                        )
                    )`,
                ]),
              )
            : 0;

        // ADR-0017 Decision 1: prune raster assets of Threads archived >= 7 days while keeping
        // `sh_artifact` rows/HTML, and exempting rows referenced by an active `sh_artifact_share`
        // (`revokedAt IS NULL AND expiresAt > now`).
        const archivedArtifactAssets =
          hasArtifactAsset && hasThread
            ? countOrDelete(
                isDry,
                "sh_artifact_asset",
                joinAnd([
                  hasThreadArchivedAt
                    ? where`threadId IN (SELECT threadId FROM sh_thread WHERE archived = 1 AND COALESCE(archivedAt, lastActivityAt, 0) < ${cutoff7d})`
                    : where`createdAt < ${cutoff7d} AND threadId IN (SELECT threadId FROM sh_thread WHERE archived = 1 AND COALESCE(lastActivityAt, 0) < ${cutoff7d})`,
                  hasArtifactShare &&
                    where`NOT EXISTS (
                      SELECT 1 FROM sh_artifact_share s
                      WHERE s.artifactId = sh_artifact_asset.artifactId
                        AND s.includeAssets = 1
                        AND s.revokedAt IS NULL
                        AND s.expiresAt > ${nowMs}
                    )`,
                ]),
              )
            : 0;

        // ADR-0017 Decision 2: prune unbound upload staging rows older than 24 hours.
        const expiredArtifactStaging = hasArtifactStaging
          ? countOrDelete(isDry, "sh_artifact_upload_staging", where`createdAt < ${cutoff24h}`)
          : 0;

        // ADR-0018 Decision 4: prune append-only Owner API event feed rows older than 14 days.
        const apiEvents = hasApiEvent
          ? countOrDelete(isDry, "sh_api_event", where`ts < ${apiEventCutoff}`)
          : 0;

        // ADR-0019 Decision 3: delete expired or revoked artifact share rows older than 14 days.
        const artifactShares = hasArtifactShare
          ? countOrDelete(
              isDry,
              "sh_artifact_share",
              where`(revokedAt IS NOT NULL AND revokedAt < ${shareCutoff}) OR (expiresAt < ${shareCutoff})`,
            )
          : 0;

        return {
          eventInbox,
          outbox,
          channelLog,
          inbound,
          outbound,
          webRequests,
          roleSuggestions,
          skippedEvents,
          archivedDiagnosisArtifacts,
          archivedArtifactAssets,
          expiredArtifactStaging,
          apiEvents,
          artifactShares,
          dryRun: isDry,
          includeConversationHistory,
        };
      };

      return dryRun ? executePass(true) : tx(() => executePass(false));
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
        stat("sh_artifact_asset", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(byteLength + LENGTH(relKey) + LENGTH(COALESCE(caption,''))), 0) AS b FROM sh_artifact_asset
        `[0]!),
        stat("sh_artifact_upload_staging", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(byteLength + LENGTH(itemKey)), 0) AS b FROM sh_artifact_upload_staging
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
        stat("sh_usage_event", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(day) + LENGTH(category) + LENGTH(kind) +
            LENGTH(COALESCE(operationId,'')) + LENGTH(COALESCE(threadId,'')) +
            LENGTH(COALESCE(repoId,'')) + LENGTH(COALESCE(provider,'')) + LENGTH(COALESCE(modelId,''))
          ), 0) AS b FROM sh_usage_event
        `[0]!),
        stat("sh_role_suggestion", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(title) + LENGTH(rationale) + LENGTH(dedupeKey) + LENGTH(COALESCE(proposedActionJson,''))
          ), 0) AS b FROM sh_role_suggestion
        `[0]!),
        stat("sh_skipped_event", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(eventKey) + LENGTH(summary) + LENGTH(payloadJson)
          ), 0) AS b FROM sh_skipped_event
        `[0]!),
        stat("sh_resident_role", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(slug) + LENGTH(name) + LENGTH(soulText) + LENGTH(COALESCE(scopedRepoIdsJson,''))
          ), 0) AS b FROM sh_resident_role
        `[0]!),
        stat("sh_project", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(slug) + LENGTH(name) + LENGTH(COALESCE(goal,'')) + LENGTH(specText) + LENGTH(COALESCE(repoIdsJson,''))
          ), 0) AS b FROM sh_project
        `[0]!),
        stat("sh_managed_skill", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(slug) + LENGTH(name) + LENGTH(description) + LENGTH(markdown) + LENGTH(sha256)
          ), 0) AS b FROM sh_managed_skill
        `[0]!),
        stat("sh_thread_dep", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(threadId) + LENGTH(dependsOnThreadId) + LENGTH(satisfyOn) +
            LENGTH(COALESCE(satisfyRef,'')) + LENGTH(COALESCE(satisfiedReason,''))
          ), 0) AS b FROM sh_thread_dep
        `[0]!),
        stat("sh_api_token", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(tokenId) + LENGTH(label) + LENGTH(tokenPrefix) + LENGTH(secretSha256) + LENGTH(scopesJson)
          ), 0) AS b FROM sh_api_token
        `[0]!),
        stat("sh_api_event", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(kind) + LENGTH(summary) + LENGTH(dataJson)
          ), 0) AS b FROM sh_api_event
        `[0]!),
        stat("sh_artifact_share", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(shareId) + LENGTH(tokenSha256) + LENGTH(tokenEnc) + LENGTH(frozenSnapshotJson)
          ), 0) AS b FROM sh_artifact_share
        `[0]!),
        stat("sh_squad_recipe", () => sql<{ n: number; b: number }>`
          SELECT COUNT(*) AS n, COALESCE(SUM(
            LENGTH(recipeId) + LENGTH(label) + LENGTH(description) + LENGTH(specJson)
          ), 0) AS b FROM sh_squad_recipe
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
