// Runtime edge-satisfaction, unlock-signal tracking, merge-observer detection, and
// upstream-archive queries for `sh_thread_dep` (ADR-0011 Stage 2, §5.2–§5.3).
import { normalizePrUrl, resolveCanonicalIssueRef, resolveCanonicalPrRef } from "@isaac2ingrid/protocol";
import { inspectBlockingPrEdgeObservers, type PrDepObserverView } from "./dep-pr-observer.ts";
import type { ThreadDepRow } from "./ledger-thread-deps.ts";
import type { LedgerSql, ThreadRow } from "./ledger-types.ts";

export interface UnlockedDownstreamSignal {
  threadId: string;
  lastEdge: ThreadDepRow;
}

export interface ThreadDepSatisfactionResult {
  satisfied: ThreadDepRow[];
  unlockedDownstreams: UnlockedDownstreamSignal[];
}

export interface ThreadDepRuntimeDeps {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  getThread: (threadId: string) => ThreadRow | null;
  viewDep: (row: Record<string, unknown>) => ThreadDepRow;
  timelineAdd: (
    threadId: string | null,
    kind: string,
    text: string,
    refs?: Record<string, unknown> | null,
  ) => void;
}

export function createThreadDepRuntimeMethods(runtimeDeps: ThreadDepRuntimeDeps) {
  const { sql, tx, now, getThread, viewDep, timelineAdd } = runtimeDeps;

  function hasTable(tableName: string): boolean {
    return (
      sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName}
      `.length > 0
    );
  }

  function latestSatisfiedEdgeForThread(threadId: string): ThreadDepRow | null {
    const row = sql<Record<string, unknown>>`
      SELECT * FROM sh_thread_dep
      WHERE threadId = ${threadId} AND status = 'satisfied'
      ORDER BY COALESCE(satisfiedAt, 0) DESC, createdAt DESC, edgeId DESC
      LIMIT 1
    `[0];
    return row ? viewDep(row) : null;
  }

  /**
   * Same-transaction unlock check (§5.3.1 `onEdgesSatisfied`): for each affected downstream
   * Thread `B`, if `B` is unarchived and has zero remaining `blocking` edges, records a
   * zero-token timeline note on `B` and returns `B`'s latest satisfied edge for post-commit
   * `deliverReadySignal`.
   */
  function onEdgesSatisfiedInTx(satisfiedEdges: ThreadDepRow[]): UnlockedDownstreamSignal[] {
    if (satisfiedEdges.length === 0) return [];
    const seenDownstreams = new Set<string>();
    const unlocked: UnlockedDownstreamSignal[] = [];

    for (const edge of satisfiedEdges) {
      if (seenDownstreams.has(edge.threadId)) continue;
      seenDownstreams.add(edge.threadId);

      const downstream = getThread(edge.threadId);
      if (!downstream || downstream.archived || downstream.archiving) continue;

      const remainingBlocking = sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM sh_thread_dep
        WHERE threadId = ${edge.threadId} AND status = 'blocking'
      `[0]!.n;
      if (remainingBlocking > 0) continue;

      const lastEdge = latestSatisfiedEdgeForThread(edge.threadId) ?? edge;
      const maxWriteWorkerRowId = hasTable("sh_worker")
        ? (sql<{ m: number | null }>`
            SELECT MAX(rowid) AS m FROM sh_worker
            WHERE threadId = ${edge.threadId} AND mode = 'write'
          `[0]?.m ?? 0)
        : 0;
      timelineAdd(
        edge.threadId,
        "note",
        `依赖已全部满足，当前事项已解锁（ready，最后满足边=${lastEdge.edgeId}）`,
        {
          edgeId: lastEdge.edgeId,
          dependsOnThreadId: lastEdge.dependsOnThreadId,
          satisfiedReason: lastEdge.satisfiedReason,
          maxWriteWorkerRowId,
        },
      );
      unlocked.push({ threadId: edge.threadId, lastEdge });
    }
    return unlocked;
  }

  function satisfyMatchingEdgesInTx(
    candidates: ThreadDepRow[],
    eventAt: number,
    satisfiedReason: string,
    noteFormatter: (edge: ThreadDepRow) => string,
  ): ThreadDepSatisfactionResult {
    if (candidates.length === 0) {
      return { satisfied: [], unlockedDownstreams: [] };
    }
    const satisfied: ThreadDepRow[] = [];
    for (const cand of candidates) {
      sql`
        UPDATE sh_thread_dep SET
          status = 'satisfied',
          satisfiedAt = ${eventAt},
          satisfiedReason = ${satisfiedReason}
        WHERE edgeId = ${cand.edgeId} AND status = 'blocking'
      `;
      const updatedRow = sql<Record<string, unknown>>`
        SELECT * FROM sh_thread_dep WHERE edgeId = ${cand.edgeId} LIMIT 1
      `[0];
      if (!updatedRow) continue;
      const updated = viewDep(updatedRow);
      if (updated.status !== "satisfied") continue;
      timelineAdd(updated.threadId, "note", noteFormatter(updated), {
        edgeId: updated.edgeId,
        dependsOnThreadId: updated.dependsOnThreadId,
        satisfyOn: updated.satisfyOn,
        ...(updated.satisfyRef ? { satisfyRef: updated.satisfyRef } : {}),
        satisfiedReason,
      });
      satisfied.push(updated);
    }
    const unlockedDownstreams = onEdgesSatisfiedInTx(satisfied);
    return { satisfied, unlockedDownstreams };
  }

  return {
    onEdgesSatisfiedInTx,

    /**
     * Preserves strict causal ordering (`skippedEvent.receivedAt < edge.createdAt`) when an edge
     * is added in the same frozen-clock millisecond after a paused webhook was recorded.
     */
    nextEdgeCreatedAt(explicitCreatedAt?: number): number {
      if (explicitCreatedAt !== undefined) return explicitCreatedAt;
      const baseNow = now();
      if (!hasTable("sh_skipped_event")) return baseNow;
      const maxSkipped =
        sql<{ m: number | null }>`SELECT MAX(receivedAt) AS m FROM sh_skipped_event`[0]?.m ?? 0;
      return maxSkipped >= baseNow ? maxSkipped + 1 : baseNow;
    },

    /**
     * Satisfies `report_done` blocking edges pointing at `upstreamThreadId` whose `createdAt`
     * strictly precedes `eventAt` (§5.2.1 — never retroactive). When `eventAt` is omitted for
     * a live event occurring after already-persisted edges, advances past frozen-clock ties.
     */
    satisfyByReportDone(input: {
      upstreamThreadId: string;
      eventAt?: number;
      satisfiedReason: string;
      inTx?: boolean;
    }): ThreadDepSatisfactionResult {
      const run = input.inTx ? <T>(fn: () => T): T => fn() : tx;
      return run(() => {
        let eventAt: number;
        if (input.eventAt !== undefined) {
          eventAt = input.eventAt;
        } else {
          const liveNow = now();
          const maxCreated =
            sql<{ m: number | null }>`
              SELECT MAX(createdAt) AS m FROM sh_thread_dep
              WHERE dependsOnThreadId = ${input.upstreamThreadId}
                AND status = 'blocking'
                AND satisfyOn = 'report_done'
            `[0]?.m ?? 0;
          eventAt = maxCreated >= liveNow ? maxCreated + 1 : liveNow;
        }
        const rows = sql<Record<string, unknown>>`
          SELECT * FROM sh_thread_dep
          WHERE dependsOnThreadId = ${input.upstreamThreadId}
            AND status = 'blocking'
            AND satisfyOn = 'report_done'
            AND createdAt < ${eventAt}
          ORDER BY createdAt ASC, edgeId ASC
        `.map(viewDep);
        const upTitle = getThread(input.upstreamThreadId)?.title ?? input.upstreamThreadId;
        return satisfyMatchingEdgesInTx(
          rows,
          eventAt,
          input.satisfiedReason,
          () => `前置依赖已满足：「${upTitle}」（${input.upstreamThreadId}，${input.satisfiedReason}）`,
        );
      });
    },

    /**
     * Satisfies `pr_merged` blocking edges matching lowercase `canonicalPrRef` whose `createdAt`
     * strictly precedes `eventAt` (§5.2.2 — case-insensitive match via lowercase index).
     */
    satisfyByPrMerged(input: {
      canonicalPrRef: string;
      eventAt?: number;
      satisfiedReason: string;
      inTx?: boolean;
    }): ThreadDepSatisfactionResult {
      // Legacy hostless GitLab keys are ambiguous; only the owner may resolve those edges.
      const cleanRef = resolveCanonicalPrRef(input.canonicalPrRef.trim().toLowerCase());
      if (!cleanRef) return { satisfied: [], unlockedDownstreams: [] };
      const run = input.inTx ? <T>(fn: () => T): T => fn() : tx;
      return run(() => {
        let eventAt: number;
        if (input.eventAt !== undefined) {
          eventAt = input.eventAt;
        } else {
          const liveNow = now();
          const maxCreated =
            sql<{ m: number | null }>`
              SELECT MAX(createdAt) AS m FROM sh_thread_dep
              WHERE satisfyRef = ${cleanRef}
                AND status = 'blocking'
                AND satisfyOn = 'pr_merged'
            `[0]?.m ?? 0;
          eventAt = maxCreated >= liveNow ? maxCreated + 1 : liveNow;
        }
        const rows = sql<Record<string, unknown>>`
          SELECT * FROM sh_thread_dep
          WHERE satisfyRef = ${cleanRef}
            AND status = 'blocking'
            AND satisfyOn = 'pr_merged'
            AND createdAt < ${eventAt}
          ORDER BY createdAt ASC, edgeId ASC
        `.map(viewDep);
        return satisfyMatchingEdgesInTx(
          rows,
          eventAt,
          input.satisfiedReason,
          (edge) =>
            `前置 PR/MR 已合并满足依赖：${cleanRef}（上游 ${edge.dependsOnThreadId}，${input.satisfiedReason}）`,
        );
      });
    },

    /**
     * ADR-0020 Decision 1: Satisfies `issue_closed` blocking edges matching lowercase
     * `canonicalIssueRef` (e.g. `linear:eng#issue:eng-142`) whose `createdAt` precedes `eventAt`.
     */
    satisfyByIssueClosed(input: {
      canonicalIssueRef: string;
      eventAt?: number;
      satisfiedReason: string;
      inTx?: boolean;
    }): ThreadDepSatisfactionResult {
      const cleanRef = resolveCanonicalIssueRef(input.canonicalIssueRef);
      if (!cleanRef) return { satisfied: [], unlockedDownstreams: [] };
      const run = input.inTx ? <T>(fn: () => T): T => fn() : tx;
      return run(() => {
        let eventAt: number;
        if (input.eventAt !== undefined) {
          eventAt = input.eventAt;
        } else {
          const liveNow = now();
          const maxCreated =
            sql<{ m: number | null }>`
              SELECT MAX(createdAt) AS m FROM sh_thread_dep
              WHERE satisfyRef = ${cleanRef}
                AND status = 'blocking'
                AND satisfyOn = 'issue_closed'
            `[0]?.m ?? 0;
          eventAt = maxCreated >= liveNow ? maxCreated + 1 : liveNow;
        }
        const rows = sql<Record<string, unknown>>`
          SELECT * FROM sh_thread_dep
          WHERE satisfyRef = ${cleanRef}
            AND status = 'blocking'
            AND satisfyOn = 'issue_closed'
            AND createdAt < ${eventAt}
          ORDER BY createdAt ASC, edgeId ASC
        `.map(viewDep);
        return satisfyMatchingEdgesInTx(
          rows,
          eventAt,
          input.satisfiedReason,
          (edge) =>
            `前置工单已关闭满足依赖：${cleanRef}（上游 ${edge.dependsOnThreadId}，${input.satisfiedReason}）`,
        );
      });
    },

    /**
     * Checks whether `canonicalPrRef` is currently observed by either an active `sh_pr_watch`
     * with `watchGoal = 'merged'` or an enabled `sh_inbound_source` for that platform (§5.2.2).
     */
    hasMergeObserver(canonicalPrRef: string): boolean {
      const cleanRef = resolveCanonicalPrRef(canonicalPrRef.trim().toLowerCase());
      if (!cleanRef) return false;
      const nowMs = now();
      if (hasTable("sh_pr_watch")) {
        const watches = sql<{ url: string }>`
          SELECT url FROM sh_pr_watch
          WHERE status = 'active' AND watchGoal = 'merged' AND expiresAt > ${nowMs}
        `;
        if (watches.some((w) => normalizePrUrl(w.url) === cleanRef)) {
          return true;
        }
      }
      const source = cleanRef.startsWith("github:")
        ? "github"
        : cleanRef.startsWith("gitlab://")
          ? "gitlab"
          : null;
      if (!source || !hasTable("sh_inbound_source")) return false;
      const srcRow = sql<{ secretEnc: string; pausedUntil: number | null }>`
        SELECT secretEnc, pausedUntil FROM sh_inbound_source WHERE source = ${source} LIMIT 1
      `[0];
      if (!srcRow || srcRow.secretEnc.length === 0) return false;
      return srcRow.pausedUntil === null || srcRow.pausedUntil <= nowMs;
    },

    describePrObservers(
      edges: ReadonlyArray<Pick<ThreadDepRow, "edgeId" | "satisfyOn" | "satisfyRef" | "status">>,
      explicitNowMs?: number,
    ): Map<string, PrDepObserverView> {
      return inspectBlockingPrEdgeObservers({
        sql,
        edges,
        nowMs: explicitNowMs ?? now(),
      });
    },

    /**
     * Scans unarchived downstream Threads currently in `depStatus = 'ready'` whose latest
     * satisfied edge still has `readySignalAt IS NULL` (§5.3.3 crash-safe redelivery scan).
     */
    pendingReadySignals(): UnlockedDownstreamSignal[] {
      const readyThreadRows = sql<{ threadId: string }>`
        SELECT d.threadId AS threadId
        FROM sh_thread_dep d
        INNER JOIN sh_thread t ON t.threadId = d.threadId
        WHERE t.archived = 0
        GROUP BY d.threadId
        HAVING SUM(CASE WHEN d.status = 'blocking' THEN 1 ELSE 0 END) = 0
        ORDER BY d.threadId ASC
      `;
      const pending: UnlockedDownstreamSignal[] = [];
      for (const row of readyThreadRows) {
        const down = getThread(row.threadId);
        if (!down || down.archived || down.archiving) continue;
        const lastEdge = latestSatisfiedEdgeForThread(row.threadId);
        if (lastEdge && lastEdge.readySignalAt === null) {
          pending.push({ threadId: row.threadId, lastEdge });
        }
      }
      return pending;
    },

    latestSatisfiedEdgeForThread,

    markReadySignalDelivered(edgeId: string, deliveredAt = now()): boolean {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_thread_dep WHERE edgeId = ${edgeId} LIMIT 1`[0];
      if (!row) return false;
      const edge = viewDep(row);
      sql`
        UPDATE sh_thread_dep
        SET readySignalAt = ${deliveredAt}
        WHERE edgeId = ${edgeId} AND status = 'satisfied' AND readySignalAt IS NULL
      `;
      const changed = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
      if (changed && hasTable("sh_timeline")) {
        const hasUnlockRef =
          sql<{ n: number }>`
            SELECT 1 AS n FROM sh_timeline
            WHERE threadId = ${edge.threadId}
              AND kind = 'note'
              AND refs LIKE ${`%"edgeId":${JSON.stringify(edgeId)}%`}
              AND refs LIKE '%"maxWriteWorkerRowId":%'
            LIMIT 1
          `.length > 0;
        if (!hasUnlockRef) {
          const maxWriteWorkerRowId = hasTable("sh_worker")
            ? (sql<{ m: number | null }>`
                SELECT MAX(rowid) AS m FROM sh_worker
                WHERE threadId = ${edge.threadId} AND mode = 'write'
              `[0]?.m ?? 0)
            : 0;
          timelineAdd(
            edge.threadId,
            "note",
            `依赖已全部满足，当前事项已解锁（ready，最后满足边=${edge.edgeId}）`,
            {
              edgeId: edge.edgeId,
              dependsOnThreadId: edge.dependsOnThreadId,
              satisfiedReason: edge.satisfiedReason,
              maxWriteWorkerRowId,
            },
          );
        }
      }
      return changed;
    },

    blockingByUpstream(upstreamThreadId: string): ThreadDepRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_thread_dep
        WHERE dependsOnThreadId = ${upstreamThreadId} AND status = 'blocking'
        ORDER BY createdAt ASC, edgeId ASC
      `.map(viewDep);
    },

    /**
     * Auto-close truth for `depready:<B>:<edgeId>` (§5.3.4): closed once `B` is archived, has a
     * new `blocking` edge, was superseded by a newer satisfied edge, or started a write Worker
     * after this unlock occurred.
     */
    isReadyCardOpen(threadId: string, edgeId: string): boolean {
      const thread = getThread(threadId);
      if (!thread || thread.archived || thread.archiving) return false;
      const edgeRow = sql<Record<string, unknown>>`
        SELECT * FROM sh_thread_dep WHERE edgeId = ${edgeId} AND threadId = ${threadId} LIMIT 1
      `[0];
      if (!edgeRow) return false;
      const edge = viewDep(edgeRow);
      if (edge.status !== "satisfied") return false;
      const remainingBlocking = sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM sh_thread_dep WHERE threadId = ${threadId} AND status = 'blocking'
      `[0]!.n;
      if (remainingBlocking > 0) return false;
      const latest = latestSatisfiedEdgeForThread(threadId);
      if (latest && latest.edgeId !== edgeId) return false;

      if (!hasTable("sh_worker")) return true;
      const activeWrite = sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM sh_worker
        WHERE threadId = ${threadId}
          AND mode = 'write'
          AND (
            state IN ('queued', 'starting', 'running', 'recovering')
            OR gateStatus IN ('checking_local', 'pending_review', 'repairing')
          )
      `[0]!.n;
      if (activeWrite > 0) return false;

      if (hasTable("sh_timeline")) {
        const unlockRef = sql<{ refs: string | null }>`
          SELECT refs FROM sh_timeline
          WHERE threadId = ${threadId}
            AND kind = 'note'
            AND refs LIKE ${`%"edgeId":${JSON.stringify(edgeId)}%`}
            AND refs LIKE '%"maxWriteWorkerRowId":%'
          ORDER BY id DESC
          LIMIT 1
        `[0];
        if (unlockRef?.refs) {
          try {
            const parsed = JSON.parse(unlockRef.refs) as { maxWriteWorkerRowId?: unknown };
            if (typeof parsed.maxWriteWorkerRowId === "number") {
              const newerByRowId = sql<{ n: number }>`
                SELECT COUNT(*) AS n FROM sh_worker
                WHERE threadId = ${threadId} AND mode = 'write' AND rowid > ${parsed.maxWriteWorkerRowId}
              `[0]!.n;
              return newerByRowId === 0;
            }
          } catch {
            // Fall through to timestamp comparison.
          }
        }
      }
      const unlockedAt = edge.satisfiedAt ?? edge.createdAt;
      const newerByTime = sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM sh_worker
        WHERE threadId = ${threadId} AND mode = 'write' AND createdAt > ${unlockedAt}
      `[0]!.n;
      return newerByTime === 0;
    },

    /**
     * Auto-close truth for `depstale:<B>:<edgeId>` (§5.3.5): open only while `B` is unarchived,
     * the edge is still `blocking`, and its upstream Thread remains archived.
     */
    isStaleCardOpen(threadId: string, edgeId: string): boolean {
      const down = getThread(threadId);
      if (!down || down.archived || down.archiving) return false;
      const edgeRow = sql<Record<string, unknown>>`
        SELECT * FROM sh_thread_dep WHERE edgeId = ${edgeId} AND threadId = ${threadId} LIMIT 1
      `[0];
      if (!edgeRow) return false;
      const edge = viewDep(edgeRow);
      if (edge.status !== "blocking") return false;
      const up = getThread(edge.dependsOnThreadId);
      return Boolean(up && (up.archived || up.archiving));
    },
  };
}
