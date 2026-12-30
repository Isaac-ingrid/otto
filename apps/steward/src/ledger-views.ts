// Read-model views and whole-ledger debug snapshot extracted from ledger.ts.
import type { NoteRow } from "./notes.ts";
import type { createProfilesAndArtifacts } from "./profiles-artifacts.ts";
import type { MachineRepoStores } from "./ledger-machines.ts";
import type { PrFailureSnapshot, PrFeedbackSnapshot, PrMergeState, PrReviewDecision, PrWatchGoal } from "./pr-evidence.ts";
import {
  buildDeterministicPrDiagnosis,
  buildDeterministicPrFeedbackTriage,
  hasActionablePrFeedback,
  type PrDiagnosisStatus,
  type PrFailureDiagnosis,
  type PrFeedbackTriage,
} from "./pr-failure-diagnoser.ts";
import {
  WORKSPACE_DECISION_WINDOW_MS,
  WORKSPACE_MESSAGES,
  WORKSPACE_TIMELINE,
  jsonOrNull,
  viewOffer,
  viewPrConsent,
  viewReport,
  viewRoutine,
  type FollowupRow,
  type LedgerSql,
  type MachineRow,
  type NotifyRow,
  type PrConsentRow,
  type ProposalRow,
  type QuestionRow,
  type RepoSummaryRow,
  type ReportRow,
  type RoutineOfferRow,
  type RoutineRow,
  type RunRow,
  type SurfaceScope,
  type ThreadListEntry,
  type ThreadRow,
  type TimelineRow,
  type TimelineView,
  type WakeRow,
  type WorkerRow,
} from "./ledger-types.ts";

export interface LedgerViewsDeps {
  sql: LedgerSql;
  now: () => number;
  machines: MachineRepoStores["machines"];
  repos: MachineRepoStores["repos"];
  profilesAndArtifacts: ReturnType<typeof createProfilesAndArtifacts>;
  threads: {
    archivedCount: () => number;
    get: (threadId: string) => ThreadRow | null;
    list: (opts?: { includeArchived?: boolean }) => ThreadRow[];
    repoIds: (threadId: string) => string[];
  };
  workers: {
    listByThread: (threadId: string) => WorkerRow[];
    latestOnThread: (threadId: string) => WorkerRow | null;
  };
  reports: {
    latestForWorker: (workerId: string) => ReportRow | null;
  };
  prConsent: {
    latestForWorker: (workerId: string) => PrConsentRow | null;
  };
  proposals: {
    list: () => ProposalRow[];
  };
  questions: {
    openForThread: (threadId: string) => QuestionRow | null;
  };
  timeline: {
    list: (threadId: string) => TimelineRow[];
    recent: (threadId: string, limit: number) => TimelineRow[];
  };
  notifications: {
    pending: () => NotifyRow[];
  };
  outbound: {
    decisionCards: (sinceMs: number) => Record<string, unknown>[];
  };
  runs: {
    openRows: () => RunRow[];
    rows: () => RunRow[];
  };
  routines: {
    list: () => RoutineRow[];
  };
  followups: {
    list: () => FollowupRow[];
    listByThread: (threadId: string) => FollowupRow[];
  };
}

export function createLedgerViews(deps: LedgerViewsDeps) {
  const {
    sql,
    now,
    machines,
    repos,
    profilesAndArtifacts,
    threads,
    workers,
    reports,
    prConsent,
    proposals,
    questions,
    timeline,
    notifications,
    outbound,
    runs,
    routines,
    followups,
  } = deps;

  // ---- views: the web read model (steward.md §10) ------------------------------------------------

  const withMachineName = (worker: WorkerRow): WorkerRow & { machineName: string } => ({
    ...worker,
    machineName: machines.get(worker.deviceId)?.name ?? worker.deviceId,
  });

  const views = {
    /** A historical slice can end before the decision, even outside the attention window. */
    latestWorkspaceAsk(threadId: string, questionId: string, since: number) {
      return sql<{ id: string; createdAt: number }>`
        SELECT id, createdAt FROM sh_outbound
        WHERE threadId = ${threadId} AND createdAt >= ${since} AND questionId = ${questionId}
          AND kind = 'card' AND id GLOB 'ask:*' AND COALESCE(surfaceScope, 'both') != 'role'
          AND json_valid(payload) AND COALESCE(json_extract(payload, '$.private'), 0) = 0
        ORDER BY createdAt DESC, id DESC LIMIT 1
      `[0];
    },

    /** Owner-facing data only: internal wake/run text and worker transcripts stay out. */
    workspace(opts?: { includeArchived?: boolean }) {
      const machineList = machines.list();
      const machineNameById = new Map(machineList.map((m) => [m.deviceId, m.name]));
      const activeParallelGroupsByThread = new Map<string, number>();
      for (const row of sql<{ threadId: string; n: number }>`
        SELECT threadId, COUNT(*) AS n
        FROM sh_parallel_group
        WHERE status IN ('awaiting_architect', 'running', 'premerging')
        GROUP BY threadId
      `) {
        activeParallelGroupsByThread.set(row.threadId, row.n);
      }
      const activeCommitteesByThread = new Map<string, number>();
      for (const row of sql<{ threadId: string; n: number }>`
        SELECT threadId, COUNT(*) AS n
        FROM sh_committee_run
        WHERE status = 'running'
        GROUP BY threadId
      `) {
        activeCommitteesByThread.set(row.threadId, row.n);
      }
      return {
        // Keep presentation hints out of the model-facing ThreadRow.
        workflowFacets: sql<{ threadId: string; doneMeans: string | null; nextAction: string | null; workflowRevision: number }>`
          SELECT threadId, doneMeans, nextAction, workflowRevision FROM sh_thread
          WHERE workflowRevision <> 0 OR doneMeans IS NOT NULL OR nextAction IS NOT NULL`,
        openQuestions: sql<{ threadId: string; qid: string; askedAt: number }>`
          SELECT threadId, qid, askedAt FROM sh_question WHERE status = 'open' AND threadId IS NOT NULL
          ORDER BY askedAt, qid`,
        archivedCount: threads.archivedCount(),
        archivedCountsByProject: Object.fromEntries(sql<{ projectId: string; n: number }>`
          SELECT projectId, COUNT(*) AS n FROM sh_thread WHERE archived = 1 AND projectId IS NOT NULL GROUP BY projectId
        `.map(row => [row.projectId, row.n])),
        activePrWatches: sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_pr_watch WHERE status = 'active'`[0]!.n,
        threads: threads.list(opts).map((thread) => {
          const threadWorkers = workers.listByThread(thread.threadId).map((worker) => ({
            ...worker,
            machineName: machineNameById.get(worker.deviceId) ?? worker.deviceId,
            report: reports.latestForWorker(worker.workerId),
            consent: prConsent.latestForWorker(worker.workerId),
          }));
          const activeGates = threadWorkers.filter(
            (w) => w.gateStatus && w.gateStatus !== "none" && w.gateStatus !== "passed",
          ).length;
          return {
            ...thread,
            repoIds: threads.repoIds(thread.threadId),
            orchestration: {
              activeGates,
              activeParallelGroups: activeParallelGroupsByThread.get(thread.threadId) ?? 0,
              activeCommittees: activeCommitteesByThread.get(thread.threadId) ?? 0,
            },
            workers: threadWorkers,
          plans: {
            followups: followups
              .listByThread(thread.threadId)
              .filter((f) => f.status === 'open')
              .sort((a, b) => a.dueAt - b.dueAt)
              .map((f) => ({ id: f.followupId, dueAt: f.dueAt, reason: f.reason })),
            prWatches: sql<{
              id: string;
              url: string;
              observedAt: number;
              nextCheckAt: number;
              head: string | null;
              observedState: string | null;
              failed: number;
              pending: number;
              watchGoal: PrWatchGoal | null;
              snapshotJson: string | null;
              diagnosisJson: string | null;
              diagnosisStatus: PrDiagnosisStatus | null;
              fbHead: string | null;
              fbMergeState: string | null;
              fbReviewDecision: string | null;
              fbSnapshotJson: string | null;
              fbTriageJson: string | null;
              fbTriageStatus: PrDiagnosisStatus | null;
            }>`
              SELECT w.id, w.url, w.nextCheckAt, COALESCE(w.checkedAt, w.createdAt) AS observedAt, w.head, w.observedState, w.failed, w.pending, w.watchGoal,
                     d.snapshotJson, d.diagnosisJson, d.diagnosisStatus,
                     f.head AS fbHead, f.mergeState AS fbMergeState, f.reviewDecision AS fbReviewDecision,
                     f.snapshotJson AS fbSnapshotJson, f.triageJson AS fbTriageJson, f.triageStatus AS fbTriageStatus
              FROM sh_pr_watch w
              LEFT JOIN sh_pr_watch_diagnosis d ON d.watchId = w.id AND d.head = w.head
              LEFT JOIN sh_pr_watch_feedback f ON f.watchId = w.id
              WHERE w.threadId = ${thread.threadId} AND w.status = 'active'
              ORDER BY w.nextCheckAt, w.id
            `.map((r) => {
              const snap = r.observedState === 'failure' ? jsonOrNull<PrFailureSnapshot>(r.snapshotJson) : null;
              const diag = snap ? jsonOrNull<PrFailureDiagnosis>(r.diagnosisJson) : null;
              const fbMatchesHead = r.fbHead !== null && (!r.head || r.fbHead === r.head);
              const fbSnap = fbMatchesHead ? jsonOrNull<PrFeedbackSnapshot>(r.fbSnapshotJson) : null;
              const fbTriage = fbSnap ? jsonOrNull<PrFeedbackTriage>(r.fbTriageJson) : null;
              const mergeState: PrMergeState =
                fbMatchesHead && (r.fbMergeState === 'mergeable' || r.fbMergeState === 'conflicted')
                  ? r.fbMergeState
                  : 'unknown';
              const reviewDecision: PrReviewDecision =
                fbMatchesHead &&
                (r.fbReviewDecision === 'changes_requested' ||
                  r.fbReviewDecision === 'approved' ||
                  r.fbReviewDecision === 'commented')
                  ? r.fbReviewDecision
                  : 'none';
              const failureHeadline = snap ? (diag?.headline ?? buildDeterministicPrDiagnosis(snap, r.url).headline) : null;
              const fbActionable = fbSnap ? hasActionablePrFeedback(fbSnap) : false;
              const fbHeadline = fbSnap ? (fbTriage?.headline ?? buildDeterministicPrFeedbackTriage(fbSnap, r.url).headline) : null;
              const hasActionableFeedback = snap !== null || fbActionable;
              let attentionHeadline: string | null = null;
              if (mergeState === 'conflicted' && fbHeadline) {
                attentionHeadline = failureHeadline ? `${fbHeadline} · ${failureHeadline}`.slice(0, 140) : fbHeadline;
              } else if (failureHeadline) {
                attentionHeadline = failureHeadline;
              } else if (fbActionable && fbHeadline) {
                attentionHeadline = fbHeadline;
              }
              return {
                id: r.id,
                url: r.url,
                observedAt: r.observedAt,
                nextCheckAt: r.nextCheckAt,
                head: r.head,
                observedState: r.observedState,
                failed: r.failed,
                pending: r.pending,
                watchGoal: r.watchGoal === 'merged' ? 'merged' : 'ci_pass',
                mergeState,
                reviewDecision,
                hasFailureDetail: snap !== null,
                hasActionableFeedback,
                failureHeadline,
                attentionHeadline,
                diagnosisStatus: snap
                  ? (r.diagnosisStatus ?? 'skipped_no_model')
                  : fbActionable
                    ? (r.fbTriageStatus ?? 'skipped_no_model')
                    : null,
              };
            }),
            routines: sql<Record<string, unknown>>`
              SELECT * FROM sh_routine
              WHERE threadId = ${thread.threadId} AND status = 'active'
              ORDER BY createdAt, routineId
            `.map(viewRoutine).map((r) => ({
              id: r.routineId,
              kind: r.kind,
              scheduleKind: r.scheduleKind,
              cron: r.cron,
              onceAt: r.onceAt,
              instruction: r.instruction,
            })),
          },
          artifacts: profilesAndArtifacts.artifacts.listByThread(thread.threadId),
          timeline: timeline.recent(thread.threadId, WORKSPACE_TIMELINE),
        };
        }),
        machines: machineList.map((machine) => ({ ...machine, running: machines.runningCount(machine.deviceId) })),
        repos: repos.list(),
        inputs: sql<{ id: string; text: string; threadId: string | null; at: number; channel: string; surfaceScope: SurfaceScope }>`
          SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel,
                 CASE WHEN i.surfaceScope = 'thread' THEN 'thread' ELSE 'both' END AS surfaceScope
          FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
          WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL AND COALESCE(i.surfaceScope, 'both') != 'role'
          ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${WORKSPACE_MESSAGES}
        `.reverse(),
        outbound: sql<Record<string, unknown>>`
          SELECT * FROM sh_outbound WHERE COALESCE(surfaceScope, 'both') != 'role' ORDER BY createdAt DESC, id DESC LIMIT ${WORKSPACE_MESSAGES}
        `.reverse(),
        threadFolds: sql<{ threadId: string; count: number; lastAt: number }>`
          SELECT threadId, SUM(cnt) AS count, MAX(lastAt) AS lastAt
          FROM (
            SELECT COALESCE(r.routedThreadId, i.threadId) AS threadId, COUNT(*) AS cnt, MAX(i.receivedAt) AS lastAt
            FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
            WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL AND i.surfaceScope = 'thread'
              AND COALESCE(r.routedThreadId, i.threadId) IS NOT NULL
            GROUP BY COALESCE(r.routedThreadId, i.threadId)
            UNION ALL
            SELECT threadId, COUNT(*) AS cnt, MAX(createdAt) AS lastAt
            FROM sh_outbound
            WHERE surfaceScope = 'thread' AND threadId IS NOT NULL
              AND json_valid(payload) AND COALESCE(json_extract(payload, '$.private'), 0) = 0
            GROUP BY threadId
          )
          GROUP BY threadId
        `,
        decisionCards: outbound.decisionCards(now() - WORKSPACE_DECISION_WINDOW_MS),
        activity: sql<TimelineRow>`SELECT id, threadId, ts, kind, text FROM sh_timeline ORDER BY id DESC LIMIT 20`.reverse(),
        /** The steward is working on something the owner asked for (globally and per scope). */
        ...(() => {
          const allOpenRuns = runs.openRows();
          const openUserRuns = allOpenRuns.filter((run) => run.kind === "user" || run.kind === "verify");
          const sessionToThread = new Map<string, string>();
          for (const t of threads.list({ includeArchived: true })) {
            if (t.piSessionId) sessionToThread.set(t.piSessionId, t.threadId);
          }
          const sessionToRole = new Map<string, string>();
          for (const roleRow of sql<{ roleId: string; piSessionId: string }>`
            SELECT roleId, piSessionId FROM sh_resident_role WHERE piSessionId IS NOT NULL AND status != 'archived'
          `) {
            sessionToRole.set(roleRow.piSessionId, roleRow.roleId);
          }
          const scopes = new Set<string>();
          for (const run of openUserRuns) {
            const sid = run.piSessionId ?? "1";
            if (sid === "1") {
              scopes.add("home");
            } else {
              const tid = run.routedThreadId ?? sessionToThread.get(sid);
              const rid = run.roleId ?? sessionToRole.get(sid);
              if (tid) scopes.add(tid);
              if (rid && !tid) scopes.add(rid);
              else if (rid && sessionToRole.get(sid) === rid) scopes.add(rid);
              if (!tid && !rid) scopes.add("home");
            }
          }
          // Independent active-role indicator for automatic patrol/route/routine runs (does NOT pollute `/stop` busyScopes).
          const runningAutoRoles = new Set<string>();
          for (const run of allOpenRuns) {
            if (run.kind === "user" || run.kind === "verify") continue;
            const rid = run.roleId ?? (run.piSessionId ? sessionToRole.get(run.piSessionId) : undefined);
            if (rid) runningAutoRoles.add(rid);
          }
          return {
            busy: openUserRuns.length > 0,
            busyScopes: [...scopes],
            runningAutoRoleIds: [...runningAutoRoles],
          };
        })(),
      };
    },
    /** `views.timeline` — the L2 page: thread, summary events, workers, the open question. */
    timeline(threadId: string): TimelineView | null {
      const thread = threads.get(threadId);
      if (!thread) return null;
      return {
        thread,
        entries: timeline.list(threadId),
        workers: workers.listByThread(threadId).map(withMachineName),
        openQuestion: questions.openForThread(threadId),
      };
    },
    /** The L1 index: threads.list plus each one's latest worker and situation bits. */
    threadList(): ThreadListEntry[] {
      return threads.list().map((thread) => ({
        thread,
        lastWorker: (worker => (worker ? withMachineName(worker) : null))(workers.latestOnThread(thread.threadId)),
        workerCount: workers.listByThread(thread.threadId).length,
      }));
    },
    /**
     * Historical message context window around `messageId` (`GET /app/api/messages/around`).
     * Resolves `user:<msgId>` (owner-authorized inbound) or `<outboundId>` (non-private outbound),
     * returning up to `limit` chronological visible rows plus `hasOlder` / `hasNewer` flags.
     */
    messagesAround(input: { messageId: string; threadId?: string | null; limit?: number }) {
      type InputSliceRow = { id: string; text: string; threadId: string | null; at: number; channel: string };
      type MergedItem =
        | { sortId: string; at: number; kind: "in"; inRow: InputSliceRow }
        | { sortId: string; at: number; kind: "out"; outRow: Record<string, unknown> };

      const limit = Math.max(5, Math.min(60, Math.trunc(input.limit ?? 30)));
      const scopeThreadId = input.threadId?.trim() ? input.threadId.trim() : null;

      let anchorItem: MergedItem | null = null;
      let resolvedThreadId: string | null = null;

      if (input.messageId.startsWith("user:")) {
        const rawMsgId = input.messageId.slice("user:".length);
        if (!rawMsgId) return null;
        const inRow = sql<InputSliceRow>`
          SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel
          FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
          WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL AND i.msgId = ${rawMsgId}
            AND COALESCE(i.surfaceScope, 'both') != 'role'
          ORDER BY (i.channel = 'local') DESC, i.receivedAt DESC LIMIT 1
        `[0];
        if (!inRow) return null;
        resolvedThreadId = inRow.threadId ?? null;
        anchorItem = { sortId: `user:${inRow.id}`, at: Number(inRow.at), kind: "in", inRow };
      } else {
        const outRow = sql<Record<string, unknown>>`
          SELECT * FROM sh_outbound
          WHERE id = ${input.messageId}
            AND COALESCE(surfaceScope, 'both') != 'role'
            AND json_valid(payload)
            AND COALESCE(json_extract(payload, '$.private'), 0) = 0
          LIMIT 1
        `[0];
        if (!outRow) return null;
        resolvedThreadId = (outRow.threadId as string | null) ?? null;
        anchorItem = { sortId: String(outRow.id), at: Number(outRow.createdAt), kind: "out", outRow };
      }

      if (scopeThreadId !== null && resolvedThreadId !== scopeThreadId) {
        return null;
      }

      const anchorAt = anchorItem.at;
      const anchorId = anchorItem.sortId;
      const fetchCap = limit + 1;
      const cmpAsc = (a: MergedItem, b: MergedItem): number =>
        a.at - b.at || (a.sortId < b.sortId ? -1 : a.sortId > b.sortId ? 1 : 0);

      const olderInputs = scopeThreadId !== null
        ? sql<InputSliceRow>`
            SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel
            FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
            WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
              AND COALESCE(i.surfaceScope, 'both') != 'role'
              AND COALESCE(r.routedThreadId, i.threadId) = ${scopeThreadId}
              AND (i.receivedAt < ${anchorAt} OR (i.receivedAt = ${anchorAt} AND ('user:' || i.msgId) < ${anchorId}))
            ORDER BY i.receivedAt DESC, ('user:' || i.msgId) DESC LIMIT ${fetchCap}
          `
        : sql<InputSliceRow>`
            SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel
            FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
            WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
              AND COALESCE(i.surfaceScope, 'both') != 'role'
              AND (i.receivedAt < ${anchorAt} OR (i.receivedAt = ${anchorAt} AND ('user:' || i.msgId) < ${anchorId}))
            ORDER BY i.receivedAt DESC, ('user:' || i.msgId) DESC LIMIT ${fetchCap}
          `;

      const olderOutbound = scopeThreadId !== null
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_outbound
            WHERE threadId = ${scopeThreadId}
              AND COALESCE(surfaceScope, 'both') != 'role'
              AND json_valid(payload)
              AND COALESCE(json_extract(payload, '$.private'), 0) = 0
              AND (createdAt < ${anchorAt} OR (createdAt = ${anchorAt} AND id < ${anchorId}))
            ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
          `
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_outbound
            WHERE COALESCE(surfaceScope, 'both') != 'role'
              AND json_valid(payload)
              AND COALESCE(json_extract(payload, '$.private'), 0) = 0
              AND (createdAt < ${anchorAt} OR (createdAt = ${anchorAt} AND id < ${anchorId}))
            ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
          `;

      const olderMerged: MergedItem[] = [
        ...olderInputs.map((inRow): MergedItem => ({ sortId: `user:${inRow.id}`, at: Number(inRow.at), kind: "in", inRow })),
        ...olderOutbound.map((outRow): MergedItem => ({ sortId: String(outRow.id), at: Number(outRow.createdAt), kind: "out", outRow })),
      ]
        .sort((a, b) => cmpAsc(b, a))
        .slice(0, fetchCap);

      const newerInputs = scopeThreadId !== null
        ? sql<InputSliceRow>`
            SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel
            FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
            WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
              AND COALESCE(i.surfaceScope, 'both') != 'role'
              AND COALESCE(r.routedThreadId, i.threadId) = ${scopeThreadId}
              AND (i.receivedAt > ${anchorAt} OR (i.receivedAt = ${anchorAt} AND ('user:' || i.msgId) > ${anchorId}))
            ORDER BY i.receivedAt ASC, ('user:' || i.msgId) ASC LIMIT ${fetchCap}
          `
        : sql<InputSliceRow>`
            SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel
            FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
            WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
              AND COALESCE(i.surfaceScope, 'both') != 'role'
              AND (i.receivedAt > ${anchorAt} OR (i.receivedAt = ${anchorAt} AND ('user:' || i.msgId) > ${anchorId}))
            ORDER BY i.receivedAt ASC, ('user:' || i.msgId) ASC LIMIT ${fetchCap}
          `;

      const newerOutbound = scopeThreadId !== null
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_outbound
            WHERE threadId = ${scopeThreadId}
              AND COALESCE(surfaceScope, 'both') != 'role'
              AND json_valid(payload)
              AND COALESCE(json_extract(payload, '$.private'), 0) = 0
              AND (createdAt > ${anchorAt} OR (createdAt = ${anchorAt} AND id > ${anchorId}))
            ORDER BY createdAt ASC, id ASC LIMIT ${fetchCap}
          `
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_outbound
            WHERE COALESCE(surfaceScope, 'both') != 'role'
              AND json_valid(payload)
              AND COALESCE(json_extract(payload, '$.private'), 0) = 0
              AND (createdAt > ${anchorAt} OR (createdAt = ${anchorAt} AND id > ${anchorId}))
            ORDER BY createdAt ASC, id ASC LIMIT ${fetchCap}
          `;

      const newerMerged: MergedItem[] = [
        ...newerInputs.map((inRow): MergedItem => ({ sortId: `user:${inRow.id}`, at: Number(inRow.at), kind: "in", inRow })),
        ...newerOutbound.map((outRow): MergedItem => ({ sortId: String(outRow.id), at: Number(outRow.createdAt), kind: "out", outRow })),
      ]
        .sort(cmpAsc)
        .slice(0, fetchCap);

      const sideBudget = limit - 1;
      const targetBefore = Math.floor(sideBudget / 2);
      const targetAfter = sideBudget - targetBefore;

      let beforeTake = Math.min(olderMerged.length, targetBefore);
      let afterTake = Math.min(newerMerged.length, targetAfter);
      if (beforeTake < targetBefore) {
        afterTake = Math.min(newerMerged.length, sideBudget - beforeTake);
      }
      if (afterTake < targetAfter) {
        beforeTake = Math.min(olderMerged.length, sideBudget - afterTake);
      }

      const windowItems = [
        ...olderMerged.slice(0, beforeTake).reverse(),
        anchorItem,
        ...newerMerged.slice(0, afterTake),
      ];

      const inputs: InputSliceRow[] = [];
      const outbound: Array<Record<string, unknown>> = [];
      for (const item of windowItems) {
        if (item.kind === "in") inputs.push(item.inRow);
        else outbound.push(item.outRow);
      }

      return {
        anchorId,
        threadId: resolvedThreadId,
        inputs,
        outbound,
        hasOlder: olderMerged.length > beforeTake,
        hasNewer: newerMerged.length > afterTake,
      };
    },
    /**
     * Cursor-paginated message history (`GET /app/api/threads/:id/messages` and `GET /app/api/messages`).
     * Fetches up to `limit` chronological visible messages strictly before `(beforeAt, beforeId)` (or the
     * newest page when cursor is omitted), plus `hasOlder`.
     */
    messagesPage(input: {
      threadId?: string | null;
      roleId?: string | null;
      mode?: "focused" | "all";
      beforeAt?: number;
      beforeId?: string;
      limit?: number;
    }) {
      type InputPageRow = {
        id: string;
        text: string;
        threadId: string | null;
        roleId?: string | null;
        at: number;
        channel: string;
        surfaceScope: SurfaceScope;
      };
      type MergedItem =
        | { sortId: string; at: number; kind: "in"; inRow: InputPageRow }
        | { sortId: string; at: number; kind: "out"; outRow: Record<string, unknown> };

      const limit = Math.max(5, Math.min(100, Math.trunc(input.limit ?? 50)));
      const fetchCap = limit + 1;
      const scopeRoleId = input.roleId?.trim() ? input.roleId.trim() : null;
      const scopeThreadId = scopeRoleId === null && input.threadId?.trim() ? input.threadId.trim() : null;
      const focused = scopeThreadId === null && scopeRoleId === null && input.mode === "focused";
      const hasCursor =
        typeof input.beforeAt === "number" &&
        Number.isFinite(input.beforeAt) &&
        typeof input.beforeId === "string" &&
        input.beforeId.length > 0;
      const cursorAt = hasCursor ? Math.trunc(input.beforeAt!) : 0;
      const cursorId = hasCursor ? input.beforeId! : "";
      const effectiveInCursorAt = !hasCursor
        ? 0
        : cursorId.startsWith("user:") || cursorId < "user:"
          ? cursorAt
          : cursorAt + 1;
      const effectiveInCursorMsgId = !hasCursor
        ? ""
        : cursorId.startsWith("user:")
          ? cursorId.slice("user:".length)
          : "";

      let inRows: InputPageRow[];
      let outRows: Array<Record<string, unknown>>;

      if (scopeRoleId !== null) {
        inRows = hasCursor
          ? sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.roleId AS roleId,
                     i.receivedAt AS at, i.channel, 'role' AS surfaceScope
              FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
              WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
                AND i.roleId = ${scopeRoleId} AND i.surfaceScope = 'role'
                AND (i.receivedAt, i.msgId) < (${effectiveInCursorAt}, ${effectiveInCursorMsgId})
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `
          : sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.roleId AS roleId,
                     i.receivedAt AS at, i.channel, 'role' AS surfaceScope
              FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
              WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
                AND i.roleId = ${scopeRoleId} AND i.surfaceScope = 'role'
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `;
        outRows = hasCursor
          ? sql<Record<string, unknown>>`
              SELECT * FROM sh_outbound
              WHERE roleId = ${scopeRoleId} AND surfaceScope = 'role'
                AND json_valid(payload)
                AND COALESCE(json_extract(payload, '$.private'), 0) = 0
                AND (createdAt, id) < (${cursorAt}, ${cursorId})
              ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
            `
          : sql<Record<string, unknown>>`
              SELECT * FROM sh_outbound
              WHERE roleId = ${scopeRoleId} AND surfaceScope = 'role'
                AND json_valid(payload)
                AND COALESCE(json_extract(payload, '$.private'), 0) = 0
              ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
            `;
      } else if (scopeThreadId !== null) {
        const directInRows = hasCursor
          ? sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, ${scopeThreadId} AS threadId, i.receivedAt AS at, i.channel,
                     CASE WHEN i.surfaceScope = 'thread' THEN 'thread' ELSE 'both' END AS surfaceScope
              FROM sh_inbound i
              WHERE i.threadId = ${scopeThreadId}
                AND COALESCE(i.surfaceScope, 'both') != 'role'
                AND i.ownerAuthorized = 1 AND i.text IS NOT NULL
                AND (i.receivedAt, i.msgId) < (${effectiveInCursorAt}, ${effectiveInCursorMsgId})
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `
          : sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, ${scopeThreadId} AS threadId, i.receivedAt AS at, i.channel,
                     CASE WHEN i.surfaceScope = 'thread' THEN 'thread' ELSE 'both' END AS surfaceScope
              FROM sh_inbound i
              WHERE i.threadId = ${scopeThreadId}
                AND COALESCE(i.surfaceScope, 'both') != 'role'
                AND i.ownerAuthorized = 1 AND i.text IS NOT NULL
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `;
        const unbackfilledInRows = hasCursor
          ? sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, ${scopeThreadId} AS threadId, i.receivedAt AS at, i.channel,
                     CASE WHEN i.surfaceScope = 'thread' THEN 'thread' ELSE 'both' END AS surfaceScope
              FROM sh_run r
              CROSS JOIN sh_inbound i ON i.msgId = substr(r.operationId, 6)
              WHERE r.routedThreadId = ${scopeThreadId}
                AND r.operationId LIKE 'user:%'
                AND +i.threadId IS NULL
                AND COALESCE(i.surfaceScope, 'both') != 'role'
                AND i.ownerAuthorized = 1 AND i.text IS NOT NULL
                AND (i.receivedAt, i.msgId) < (${effectiveInCursorAt}, ${effectiveInCursorMsgId})
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `
          : sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, ${scopeThreadId} AS threadId, i.receivedAt AS at, i.channel,
                     CASE WHEN i.surfaceScope = 'thread' THEN 'thread' ELSE 'both' END AS surfaceScope
              FROM sh_run r
              CROSS JOIN sh_inbound i ON i.msgId = substr(r.operationId, 6)
              WHERE r.routedThreadId = ${scopeThreadId}
                AND r.operationId LIKE 'user:%'
                AND +i.threadId IS NULL
                AND COALESCE(i.surfaceScope, 'both') != 'role'
                AND i.ownerAuthorized = 1 AND i.text IS NOT NULL
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `;
        inRows = [...directInRows, ...unbackfilledInRows];
        outRows = hasCursor
          ? sql<Record<string, unknown>>`
              SELECT * FROM sh_outbound
              WHERE threadId = ${scopeThreadId}
                AND COALESCE(surfaceScope, 'both') != 'role'
                AND json_valid(payload)
                AND COALESCE(json_extract(payload, '$.private'), 0) = 0
                AND (createdAt, id) < (${cursorAt}, ${cursorId})
              ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
            `
          : sql<Record<string, unknown>>`
              SELECT * FROM sh_outbound
              WHERE threadId = ${scopeThreadId}
                AND COALESCE(surfaceScope, 'both') != 'role'
                AND json_valid(payload)
                AND COALESCE(json_extract(payload, '$.private'), 0) = 0
              ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
            `;
      } else if (focused) {
        inRows = hasCursor
          ? sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel,
                     'both' AS surfaceScope
              FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
              WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
                AND i.surfaceScope = 'both'
                AND (i.receivedAt, i.msgId) < (${effectiveInCursorAt}, ${effectiveInCursorMsgId})
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `
          : sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel,
                     'both' AS surfaceScope
              FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
              WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
                AND i.surfaceScope = 'both'
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `;
        outRows = hasCursor
          ? sql<Record<string, unknown>>`
              SELECT * FROM sh_outbound
              WHERE surfaceScope = 'both'
                AND json_valid(payload)
                AND COALESCE(json_extract(payload, '$.private'), 0) = 0
                AND (createdAt, id) < (${cursorAt}, ${cursorId})
              ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
            `
          : sql<Record<string, unknown>>`
              SELECT * FROM sh_outbound
              WHERE surfaceScope = 'both'
                AND json_valid(payload)
                AND COALESCE(json_extract(payload, '$.private'), 0) = 0
              ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
            `;
      } else {
        inRows = hasCursor
          ? sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel,
                     CASE WHEN i.surfaceScope = 'thread' THEN 'thread' ELSE 'both' END AS surfaceScope
              FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
              WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
                AND COALESCE(i.surfaceScope, 'both') != 'role'
                AND (i.receivedAt, i.msgId) < (${effectiveInCursorAt}, ${effectiveInCursorMsgId})
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `
          : sql<InputPageRow>`
              SELECT i.msgId AS id, i.text, COALESCE(r.routedThreadId, i.threadId) AS threadId, i.receivedAt AS at, i.channel,
                     CASE WHEN i.surfaceScope = 'thread' THEN 'thread' ELSE 'both' END AS surfaceScope
              FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId = 'user:' || i.msgId
              WHERE i.ownerAuthorized = 1 AND i.text IS NOT NULL
                AND COALESCE(i.surfaceScope, 'both') != 'role'
              ORDER BY i.receivedAt DESC, i.msgId DESC LIMIT ${fetchCap}
            `;
        outRows = hasCursor
          ? sql<Record<string, unknown>>`
              SELECT * FROM sh_outbound
              WHERE COALESCE(surfaceScope, 'both') != 'role'
                AND json_valid(payload)
                AND COALESCE(json_extract(payload, '$.private'), 0) = 0
                AND (createdAt, id) < (${cursorAt}, ${cursorId})
              ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
            `
          : sql<Record<string, unknown>>`
              SELECT * FROM sh_outbound
              WHERE COALESCE(surfaceScope, 'both') != 'role'
                AND json_valid(payload)
                AND COALESCE(json_extract(payload, '$.private'), 0) = 0
              ORDER BY createdAt DESC, id DESC LIMIT ${fetchCap}
            `;
      }

      const cmpDesc = (a: MergedItem, b: MergedItem): number =>
        b.at - a.at || (a.sortId < b.sortId ? 1 : a.sortId > b.sortId ? -1 : 0);

      const mergedDesc: MergedItem[] = [
        ...inRows.map((inRow): MergedItem => ({ sortId: `user:${inRow.id}`, at: Number(inRow.at), kind: "in", inRow })),
        ...outRows.map((outRow): MergedItem => ({ sortId: String(outRow.id), at: Number(outRow.createdAt), kind: "out", outRow })),
      ]
        .sort(cmpDesc)
        .slice(0, fetchCap);

      const hasOlder = mergedDesc.length > limit;
      const pageItems = mergedDesc.slice(0, limit).reverse();
      const inputs: InputPageRow[] = [];
      const outboundRows: Array<Record<string, unknown>> = [];
      for (const item of pageItems) {
        if (item.kind === "in") inputs.push(item.inRow);
        else outboundRows.push(item.outRow);
      }
      const oldest = pageItems[0] ?? null;
      return {
        threadId: scopeThreadId,
        mode: focused ? ("focused" as const) : ("all" as const),
        inputs,
        outbound: outboundRows,
        hasOlder,
        nextCursor: hasOlder && oldest ? `${oldest.at}:${oldest.sortId}` : null,
      };
    },
  };

  // ---- whole-ledger debug view for tests (read-only) ---------------------------------------------

  const debug = {
    snapshot(): {
      machines: MachineRow[];
      repos: RepoSummaryRow[];
      threads: Array<ThreadRow & { repoIds: string[]; workers: WorkerRow[]; questions: QuestionRow[]; timeline: TimelineRow[] }>;
      reports: ReportRow[];
      /** Every question row, threadless routing asks included (issue #7). */
      questions: QuestionRow[];
      /** The consent gate's rows (issue #21) — what the user tapped and what came back. */
      prConsent: PrConsentRow[];
      /** ADR-0008 Stage 3: worker read-only proposals and their deterministic verdicts. */
      proposals: ProposalRow[];
      pendingNotifications: NotifyRow[];
      runs: RunRow[];
      wakes: WakeRow[];
      notes: NoteRow[];
      noteLog: Array<{ id: number; ts: number; op: string; noteId: string; text: string; reason: string | null; reportedAt: number | null }>;
      routines: RoutineRow[];
      followups: FollowupRow[];
      offers: RoutineOfferRow[];
      /** The newest timeline entries across ALL threads — routine fires may be Thread-less. */
      timelineRecent: Array<{ id: number; threadId: string | null; ts: number; kind: string; text: string }>;
      /** The open/answered offline asks (issue #14): cmdId → status + machine choices. */
      offlineDispatches: Array<{ cmdId: string; threadId: string; deviceId: string; status: string; choices: string[] }>;
    } {
      return {
        machines: machines.list(),
        repos: repos.list(),
        threads: threads.list().map((t) => ({
          ...t,
          repoIds: threads.repoIds(t.threadId),
          workers: workers.listByThread(t.threadId),
          questions: sql<QuestionRow>`
            SELECT * FROM sh_question WHERE threadId = ${t.threadId} ORDER BY askedAt
          `,
          timeline: timeline.list(t.threadId),
        })),
        reports: sql<Record<string, unknown>>`SELECT * FROM sh_report ORDER BY receivedAt, seq`.map(viewReport),
        questions: sql<QuestionRow>`
          SELECT * FROM sh_question ORDER BY askedAt
        `,
        prConsent: sql<Record<string, unknown>>`SELECT * FROM sh_pr_consent ORDER BY decidedAt`.map(viewPrConsent),
        proposals: proposals.list(),
        pendingNotifications: notifications.pending(),
        runs: runs.rows(),
        wakes: sql<WakeRow>`SELECT * FROM sh_wake ORDER BY id`,
        notes: sql<Record<string, unknown>>`SELECT * FROM sh_note ORDER BY createdAt, noteId`.map((r) => ({
          ...r,
          confirmed: !!r.confirmed,
          pinned: !!r.pinned,
        })) as unknown as NoteRow[],
        noteLog: sql<{ id: number; ts: number; op: string; noteId: string; text: string; reason: string | null; reportedAt: number | null }>`
          SELECT id, ts, op, noteId, text, reason, reportedAt FROM sh_note_log ORDER BY id
        `,
        routines: routines.list(),
        followups: followups.list(),
        offers: sql<Record<string, unknown>>`SELECT * FROM sh_routine_offer ORDER BY createdAt`.map(viewOffer),
        timelineRecent: sql<{ id: number; threadId: string | null; ts: number; kind: string; text: string }>`
          SELECT id, threadId, ts, kind, text FROM sh_timeline ORDER BY id DESC LIMIT 20
        `.reverse(),
        offlineDispatches: sql<{ cmdId: string; threadId: string; deviceId: string; status: string; choices: string | null }>`
          SELECT cmdId, threadId, deviceId, status, choices FROM sh_offline_dispatch ORDER BY cmdId
        `.map((r) => ({ ...r, choices: JSON.parse(r.choices ?? "[]") })),
      };
    },
  };

  return { views, debug };
}
