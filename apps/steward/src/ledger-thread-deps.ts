// Thread dependency DAG (`sh_thread_dep`) ledger store and synchronous blocking-edge
// cycle detection (ADR-0025 Stage 1, §4.3).
import {
  MAX_DEPS_PER_THREAD,
  resolveCanonicalIssueRef,
  resolveCanonicalPrRef,
  ulid,
  type DepSatisfyOn,
  type DepStatus,
  type ThreadDepStatus,
} from "@isaac2ingrid/protocol";
import type { PrDepObserverView } from "./dep-pr-observer.ts";
import {
  createThreadDepRuntimeMethods,
  type ThreadDepSatisfactionResult,
  type UnlockedDownstreamSignal,
} from "./ledger-thread-deps-runtime.ts";
import type { LedgerSql, ThreadRow } from "./ledger-types.ts";

export type { ThreadDepSatisfactionResult, UnlockedDownstreamSignal };

export interface ThreadDepRow {
  edgeId: string;
  threadId: string;
  dependsOnThreadId: string;
  satisfyOn: DepSatisfyOn;
  satisfyRef: string | null;
  status: DepStatus;
  createdAt: number;
  createdBy: string;
  satisfiedAt: number | null;
  satisfiedReason: string | null;
  readySignalAt: number | null;
}

export interface ThreadDepRef {
  edgeId: string;
  threadId: string;
  title: string;
  state: string;
  archived: boolean;
  satisfyOn: DepSatisfyOn;
  satisfyRef: string | null;
  status: DepStatus;
  createdAt: number;
  createdBy: string;
  satisfiedAt: number | null;
  satisfiedReason: string | null;
  prObserver?: PrDepObserverView;
}

export type ProjectStoreErrorCode =
  | "project_not_found"
  | "project_archived"
  | "project_stale"
  | "slug_conflict"
  | "role_not_found"
  | "role_archived"
  | "profile_not_found"
  | "artifact_not_found"
  | "invalid_blueprint_artifact"
  | "thread_not_found"
  | "thread_project_mismatch"
  | "upstream_thread_archived"
  | "duplicate_dependency"
  | "max_deps_exceeded"
  | "dependency_cycle_detected"
  | "dep_not_found"
  | "invalid_pr_url"
  | "invalid_input";

export class ProjectStoreError extends Error {
  readonly code: ProjectStoreErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ProjectStoreErrorCode, details?: Record<string, unknown>) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

export interface ThreadDepStoreDeps {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  getThread: (threadId: string) => ThreadRow | null;
  timelineAdd: (
    threadId: string | null,
    kind: string,
    text: string,
    refs?: Record<string, unknown> | null,
  ) => void;
}

const viewDep = (r: Record<string, unknown>): ThreadDepRow => ({
  edgeId: String(r.edgeId),
  threadId: String(r.threadId),
  dependsOnThreadId: String(r.dependsOnThreadId),
  satisfyOn:
    r.satisfyOn === "pr_merged" || r.satisfyOn === "issue_closed" || r.satisfyOn === "manual"
      ? r.satisfyOn
      : "report_done",
  satisfyRef:
    typeof r.satisfyRef === "string" && r.satisfyRef.length > 0
      ? r.satisfyRef
      : null,
  status: r.status === "satisfied" ? "satisfied" : "blocking",
  createdAt: Number(r.createdAt ?? 0),
  createdBy: String(r.createdBy ?? ""),
  satisfiedAt: typeof r.satisfiedAt === "number" ? r.satisfiedAt : null,
  satisfiedReason:
    typeof r.satisfiedReason === "string" && r.satisfiedReason.length > 0
      ? r.satisfiedReason
      : null,
  readySignalAt: typeof r.readySignalAt === "number" ? r.readySignalAt : null,
});

export function createThreadDepStore(storeDeps: ThreadDepStoreDeps) {
  const { sql, tx, now, getThread, timelineAdd } = storeDeps;
  const runtimeMethods = createThreadDepRuntimeMethods({
    sql,
    tx,
    now,
    getThread,
    viewDep,
    timelineAdd,
  });

  /** Finds a path along `status = 'blocking'` edges from `startThreadId` to `targetThreadId`. */
  function findBlockingPath(startThreadId: string, targetThreadId: string): string[] | null {
    if (startThreadId === targetThreadId) return [startThreadId];
    const blockingEdges = sql<{ threadId: string; dependsOnThreadId: string }>`
      SELECT threadId, dependsOnThreadId FROM sh_thread_dep WHERE status = 'blocking'
    `;
    const adj = new Map<string, string[]>();
    for (const edge of blockingEdges) {
      const list = adj.get(edge.threadId);
      if (list) list.push(edge.dependsOnThreadId);
      else adj.set(edge.threadId, [edge.dependsOnThreadId]);
    }

    const visited = new Set<string>();
    const stack: Array<{ node: string; path: string[] }> = [
      { node: startThreadId, path: [startThreadId] },
    ];
    while (stack.length > 0) {
      const { node, path } = stack.pop()!;
      if (visited.has(node)) continue;
      visited.add(node);
      for (const next of adj.get(node) ?? []) {
        if (next === targetThreadId) {
          return [...path, next];
        }
        if (!visited.has(next)) {
          stack.push({ node: next, path: [...path, next] });
        }
      }
    }
    return null;
  }

  const toDepRef = (edge: ThreadDepRow, peerThreadId: string): ThreadDepRef => {
    const peer = getThread(peerThreadId);
    return {
      edgeId: edge.edgeId,
      threadId: peerThreadId,
      title: peer?.title ?? peerThreadId,
      state: peer?.state ?? "idle",
      archived: Boolean(peer?.archived),
      satisfyOn: edge.satisfyOn,
      satisfyRef: edge.satisfyRef,
      status: edge.status,
      createdAt: edge.createdAt,
      createdBy: edge.createdBy,
      satisfiedAt: edge.satisfiedAt,
      satisfiedReason: edge.satisfiedReason,
    };
  };

  const deps = {
    get(edgeId: string): ThreadDepRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_thread_dep WHERE edgeId = ${edgeId} LIMIT 1
      `[0];
      return row ? viewDep(row) : null;
    },

    listAll(): ThreadDepRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_thread_dep
        ORDER BY createdAt ASC, edgeId ASC
      `.map(viewDep);
    },

    add(input: {
      edgeId?: string;
      threadId: string;
      dependsOnThreadId: string;
      satisfyOn?: DepSatisfyOn;
      prUrl?: string;
      satisfyRef?: string | null;
      createdBy: string;
      createdAt?: number;
    }): ThreadDepRow {
      return tx(() => {
        const downThread = getThread(input.threadId);
        if (!downThread) {
          throw new ProjectStoreError("thread_not_found", { threadId: input.threadId });
        }
        const upThread = getThread(input.dependsOnThreadId);
        if (!upThread) {
          throw new ProjectStoreError("thread_not_found", { threadId: input.dependsOnThreadId });
        }
        if (input.threadId === input.dependsOnThreadId) {
          throw new ProjectStoreError("dependency_cycle_detected", {
            cyclePath: [input.threadId, input.dependsOnThreadId],
          });
        }
        if (upThread.archived || upThread.archiving) {
          throw new ProjectStoreError("upstream_thread_archived", {
            dependsOnThreadId: input.dependsOnThreadId,
          });
        }

        const existingEdge = sql<{ edgeId: string }>`
          SELECT edgeId FROM sh_thread_dep
          WHERE threadId = ${input.threadId} AND dependsOnThreadId = ${input.dependsOnThreadId}
          LIMIT 1
        `[0];
        if (existingEdge) {
          throw new ProjectStoreError("duplicate_dependency", {
            edgeId: existingEdge.edgeId,
            threadId: input.threadId,
            dependsOnThreadId: input.dependsOnThreadId,
          });
        }

        const satisfyOn: DepSatisfyOn = input.satisfyOn ?? "report_done";
        let satisfyRef: string | null = null;
        if (satisfyOn === "pr_merged") {
          const resolved = resolveCanonicalPrRef(input.prUrl ?? input.satisfyRef ?? null);
          if (!resolved) {
            throw new ProjectStoreError("invalid_pr_url", {
              prUrl: input.prUrl ?? input.satisfyRef ?? null,
            });
          }
          satisfyRef = resolved;
        } else if (satisfyOn === "issue_closed") {
          if (input.prUrl !== undefined) {
            throw new ProjectStoreError("invalid_input", {
              reason: "pr_url_not_allowed_for_issue_closed",
            });
          }
          const resolved = resolveCanonicalIssueRef(input.satisfyRef ?? null);
          if (!resolved) {
            throw new ProjectStoreError("invalid_input", {
              reason: "invalid_issue_ref",
              satisfyRef: input.satisfyRef ?? null,
            });
          }
          satisfyRef = resolved;
        } else if (
          input.prUrl !== undefined ||
          (input.satisfyRef !== undefined && input.satisfyRef !== null)
        ) {
          throw new ProjectStoreError("invalid_pr_url", {
            reason: "pr_ref_only_allowed_for_pr_merged",
          });
        }

        const blockingCount = sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM sh_thread_dep
          WHERE threadId = ${input.threadId} AND status = 'blocking'
        `[0]!.n;
        if (blockingCount >= MAX_DEPS_PER_THREAD) {
          throw new ProjectStoreError("max_deps_exceeded", {
            threadId: input.threadId,
            max: MAX_DEPS_PER_THREAD,
            current: blockingCount,
          });
        }

        const pathToSelf = findBlockingPath(input.dependsOnThreadId, input.threadId);
        if (pathToSelf) {
          throw new ProjectStoreError("dependency_cycle_detected", {
            cyclePath: [input.threadId, ...pathToSelf],
          });
        }

        const edgeId = input.edgeId ?? `dep_${ulid()}`;
        const ts = runtimeMethods.nextEdgeCreatedAt(input.createdAt);
        sql`
          INSERT INTO sh_thread_dep (
            edgeId, threadId, dependsOnThreadId, satisfyOn, satisfyRef,
            status, createdAt, createdBy, satisfiedAt, satisfiedReason, readySignalAt
          )
          VALUES (
            ${edgeId}, ${input.threadId}, ${input.dependsOnThreadId}, ${satisfyOn}, ${satisfyRef},
            'blocking', ${ts}, ${input.createdBy}, NULL, NULL, NULL
          )
        `;

        timelineAdd(
          input.threadId,
          "note",
          `新增前置依赖：「${upThread.title}」（${upThread.threadId}，满足条件=${satisfyOn}${satisfyRef ? `，${satisfyRef}` : ""}）`,
          {
            edgeId,
            dependsOnThreadId: upThread.threadId,
            satisfyOn,
            ...(satisfyRef ? { satisfyRef } : {}),
            createdBy: input.createdBy,
          },
        );

        const inFlightWrite = sql<{ workerId: string }>`
          SELECT workerId FROM sh_worker
          WHERE threadId = ${input.threadId}
            AND mode = 'write'
            AND (
              state IN ('queued', 'starting', 'running', 'recovering')
              OR gateStatus IN ('checking_local', 'pending_review', 'repairing')
            )
          ORDER BY createdAt ASC, workerId ASC
        `;
        if (inFlightWrite.length > 0) {
          const workerIds = inFlightWrite.map((r) => r.workerId);
          timelineAdd(
            input.threadId,
            "note",
            `依赖建立时已有写 Worker 在运行（${workerIds.join("、")}）`,
            { edgeId, workerIds },
          );
        }

        return deps.get(edgeId)!;
      });
    },

    remove(edgeId: string, reqId: string): ThreadDepRow {
      return tx(() => {
        const existing = deps.get(edgeId);
        if (!existing) {
          throw new ProjectStoreError("dep_not_found", { edgeId });
        }
        sql`DELETE FROM sh_thread_dep WHERE edgeId = ${edgeId}`;
        timelineAdd(
          existing.threadId,
          "note",
          `删除前置依赖 ${existing.dependsOnThreadId}（edgeId=${edgeId}）`,
          {
            edgeId,
            dependsOnThreadId: existing.dependsOnThreadId,
            removedBy: `user:web:${reqId}`,
          },
        );
        if (existing.status === "blocking") {
          const remainingBlocking = sql<{ n: number }>`
            SELECT COUNT(*) AS n FROM sh_thread_dep
            WHERE threadId = ${existing.threadId} AND status = 'blocking'
          `[0]!.n;
          if (remainingBlocking === 0) {
            const latestSat = runtimeMethods.latestSatisfiedEdgeForThread(existing.threadId);
            if (latestSat && latestSat.readySignalAt === null) {
              runtimeMethods.onEdgesSatisfiedInTx([latestSat]);
            }
          }
        }
        return existing;
      });
    },

    satisfyManual(edgeId: string, reqId: string): ThreadDepRow {
      return tx(() => {
        const existing = deps.get(edgeId);
        if (!existing) {
          throw new ProjectStoreError("dep_not_found", { edgeId });
        }
        if (existing.status === "satisfied") {
          return existing;
        }
        const ts = now();
        const reason = `manual:${reqId}`;
        sql`
          UPDATE sh_thread_dep SET
            status = 'satisfied',
            satisfiedAt = ${ts},
            satisfiedReason = ${reason}
          WHERE edgeId = ${edgeId}
        `;
        timelineAdd(
          existing.threadId,
          "note",
          `手动标记前置依赖已满足：${existing.dependsOnThreadId}（${reason}）`,
          {
            edgeId,
            dependsOnThreadId: existing.dependsOnThreadId,
            satisfiedReason: reason,
          },
        );
        const satisfied = deps.get(edgeId)!;
        runtimeMethods.onEdgesSatisfiedInTx([satisfied]);
        return satisfied;
      });
    },

    statusOf(threadId: string): { depStatus: ThreadDepStatus; blocking: ThreadDepRef[] } {
      const edges = sql<Record<string, unknown>>`
        SELECT * FROM sh_thread_dep
        WHERE threadId = ${threadId}
        ORDER BY createdAt ASC, edgeId ASC
      `.map(viewDep);
      if (edges.length === 0) {
        return { depStatus: "none", blocking: [] };
      }
      const blocking = edges
        .filter((e) => e.status === "blocking")
        .map((e) => toDepRef(e, e.dependsOnThreadId));
      return {
        depStatus: blocking.length > 0 ? "blocked" : "ready",
        blocking,
      };
    },

    /**
     * Batch read-time projection of `depStatus` across all downstream Threads in a single query,
     * avoiding N+1 lookups on control-plane or workspace summaries. Threads without edges are
     * omitted from the returned map (implicitly `"none"`).
     */
    statusByThreads(): Map<string, Exclude<ThreadDepStatus, "none">> {
      const rows = sql<{ threadId: string; blockingCount: number }>`
        SELECT
          threadId,
          SUM(CASE WHEN status = 'blocking' THEN 1 ELSE 0 END) AS blockingCount
        FROM sh_thread_dep
        GROUP BY threadId
      `;
      const out = new Map<string, Exclude<ThreadDepStatus, "none">>();
      for (const row of rows) {
        out.set(row.threadId, Number(row.blockingCount) > 0 ? "blocked" : "ready");
      }
      return out;
    },

    forThread(threadId: string): {
      depStatus: ThreadDepStatus;
      blocking: ThreadDepRef[];
      dependsOn: ThreadDepRef[];
      dependents: ThreadDepRef[];
    } {
      const upstreamEdges = sql<Record<string, unknown>>`
        SELECT * FROM sh_thread_dep
        WHERE threadId = ${threadId}
        ORDER BY createdAt ASC, edgeId ASC
      `.map(viewDep);
      const downstreamEdges = sql<Record<string, unknown>>`
        SELECT * FROM sh_thread_dep
        WHERE dependsOnThreadId = ${threadId}
        ORDER BY createdAt ASC, edgeId ASC
      `.map(viewDep);

      const obsMap = runtimeMethods.describePrObservers([...upstreamEdges, ...downstreamEdges]);
      const withObs = (ref: ThreadDepRef): ThreadDepRef => {
        const obs = obsMap.get(ref.edgeId);
        return obs ? { ...ref, prObserver: obs } : ref;
      };
      const dependsOn = upstreamEdges.map((e) => withObs(toDepRef(e, e.dependsOnThreadId)));
      const blocking = dependsOn.filter((e) => e.status === "blocking");
      const depStatus: ThreadDepStatus =
        dependsOn.length === 0 ? "none" : blocking.length > 0 ? "blocked" : "ready";
      const dependents = downstreamEdges.map((e) => withObs(toDepRef(e, e.threadId)));

      return { depStatus, blocking, dependsOn, dependents };
    },
    ...runtimeMethods,
  };

  return deps;
}
