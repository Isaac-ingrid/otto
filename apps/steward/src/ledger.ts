import { createPlaybook } from "./playbook.ts";
import { createContinuation } from "./continuation.ts";
import { createTakeovers } from "./ledger-takeovers.ts";
// The memory module's ledger half (issue #5, steward.md §2): every sh_* table belongs to this
// module family and callers reach it only through the returned interface — never with raw SQL.
// Cohesive slices live in sibling modules: ledger-types.ts, ledger-machines.ts, ledger-events.ts,
// ledger-views.ts, and ledger-retention.ts. Notes (the knowledge half, issue #18) live in notes.ts.
import {
  ulid,
  AgentModelObservationSchema,
  MAX_IN_FLIGHT_SIBLINGS_PER_THREAD,
  MAX_PROPOSAL_DEPTH,
  type HandoffReason,
  type HelloMessage,
  type ProposalRejectCode,
  type RepoSkillTarget,
  type SquadRecipe,
  type SquadRecipeSpec,
  type WorkerContract,
  type WorkerGateStatus,
} from "@isaac2ingrid/protocol";
import { createApiEventStore, type ApiEventRecord, type ApiEventStore } from "./api-events.ts";
import { createApiTokenStore, type ApiTokenScope, type ApiTokenStore, type ApiTokenView } from "./api-tokens.ts";
import {
  createArtifactShareStore,
  type ArtifactShareRow,
  type ArtifactShareStore,
} from "./artifact-shares.ts";
import type { AutoSharePolicy, AutoSharePolicyUpdateInput } from "./artifact-share-scan.ts";
import { createBudget } from "./budget.ts";
import { createTelemetry } from "./telemetry.ts";
import { consultScope, createConsultations, revisionOf, workerReserve } from "./consultations.ts";
import { createCommitteesAndAdvisor } from "./committee.ts";
import { createNotes } from "./notes.ts";
import { createParallelGroups } from "./parallel-groups.ts";
import { createProfilesAndArtifacts } from "./profiles-artifacts.ts";
import { createQualityGates } from "./quality-gates.ts";
import { createSquadRecipeStore } from "./recipes.ts";
import { createWorkspaceSearch } from "./search.ts";
import { assembleBrief } from "./handoff.ts";
import { escapeMarkers, eventWakeText } from "./wake-text.ts";
import { createMachineStatus } from "./machine-status.ts";
import type { QuietSection } from "./report-template.ts";
import { toPersistedAccount } from "./account-slots.ts";
import { createMachineRepoStores } from "./ledger-machines.ts";
import { createLedgerEventReducer } from "./ledger-events.ts";
import { createLedgerViews } from "./ledger-views.ts";
import { createIntentStore } from "./intent-watches.ts";
import { createRetentionStore } from "./ledger-retention.ts";
import {
  DEFAULT_QUIET_POLICY,
  type QuietPolicy,
  type QuietPolicyUpdateInput,
} from "./quiet-policy.ts";
import {
  DEFAULT_AUTO_HANDOFF_POLICY,
  isSupersededOutcome,
  normalizeLineageEngines,
  type AutoHandoffPolicy,
  type AutoHandoffPolicyUpdateInput,
} from "./auto-handoff-policy.ts";
import {
  ROLE_BUILTIN_TEMPLATES,
  RoleStoreError,
  createRoleStores,
  resolveRepoForSlugOrId,
  roleCoversRepo,
  type InboundRouteRow,
  type ResidentRoleRow,
  type RoleBuiltinTemplate,
  type RoleSuggestionRow,
} from "./ledger-roles.ts";
import {
  ProjectStoreError,
  createProjectStores,
  type ProjectRow,
  type ProjectSpendSummary,
  type ThreadDepRef,
  type ThreadDepRow,
} from "./ledger-projects.ts";
import {
  RoleSkillStoreError,
  createRoleSkillsStore,
  type ManagedSkillRow,
  type ManagedSkillSummaryRow,
  type RoleBoundSkillRow,
  type RoleSkillBindingUsageRow,
} from "./ledger-role-skills.ts";
import {
  ACTIVE_WORKER_STATES,
  CANDIDATE_CAP,
  EXTERNAL_ACTIVITY_MERGE_MS,
  FTS_RECALL_LIMIT,
  MAX_AUTO_HOPS,
  MAX_THREAD_SUMMARY,
  QUESTION_WINDOW_MS,
  QUIET_MERGE_MS,
  RECALL_SCORE_CUTOFF,
  RECALL_WEAK_BELOW,
  RECENT_RECALL_LIMIT,
  SUMMARY_REWRITE_EVERY,
  SUMMARY_VERSIONS_KEPT,
  WAKE_MERGE_MS,
  WORKSPACE_DECISION_WINDOW_MS,
  WORKSPACE_MESSAGES,
  WORKSPACE_TIMELINE,
  ftsMatchExpression,
  jsonOrNull,
  recallScore,
  routeSummaryOf,
  threadFromRow,
  viewFollowup,
  viewOffer,
  viewPrConsent,
  viewProposal,
  viewQuestion,
  viewReport,
  viewRoutine,
  viewWorker,
  wakeQuestionId,
  type AskCandidates,
  type BriefDecision,
  type FollowupRow,
  type FollowupStatus,
  type GitFacts,
  type HandoffBrief,
  type LedgerDeps,
  type LedgerSql,
  type MachineDiagnostic,
  type MachineRow,
  type NewThreadInput,
  type NewWorkerInput,
  type NotifyRow,
  type OfflineDispatchRow,
  type OutboundDeliveryRow,
  type PrConsentRow,
  type ProposalDecisionOutcome,
  type ProposalRow,
  type QuestionRow,
  type RepoContextRow,
  type RepoSessionReportRow,
  type RepoSummaryRow,
  type ReportRow,
  type RouteCandidate,
  type RouteCandidates,
  type RoutineKind,
  type RoutineOfferRow,
  type RoutineRow,
  type RoutineSpecStored,
  type RoutineStatus,
  type RunRow,
  type SilentWorker,
  type SkillOfferKind,
  type SkillOfferRow,
  type SkillOfferStatus,
  type SurfaceScope,
  type ThreadKind,
  type ThreadListEntry,
  type ThreadRow,
  type ThreadState,
  type TimelineRow,
  type TimelineView,
  type WakeRow,
  type WorkerEventGap,
  type WorkerRow,
  type WorktreeStatus,
} from "./ledger-types.ts";

export {
  ACTIVE_WORKER_STATES,
  CANDIDATE_CAP,
  EXTERNAL_ACTIVITY_MERGE_MS,
  FTS_RECALL_LIMIT,
  MAX_AUTO_HOPS,
  MAX_THREAD_SUMMARY,
  QUESTION_WINDOW_MS,
  QUIET_MERGE_MS,
  RECALL_SCORE_CUTOFF,
  RECALL_WEAK_BELOW,
  RECENT_RECALL_LIMIT,
  SUMMARY_REWRITE_EVERY,
  SUMMARY_VERSIONS_KEPT,
  WAKE_MERGE_MS,
  WORKSPACE_DECISION_WINDOW_MS,
  WORKSPACE_MESSAGES,
  WORKSPACE_TIMELINE,
  ftsMatchExpression,
  recallScore,
  wakeQuestionId,
  ROLE_BUILTIN_TEMPLATES,
  RoleStoreError,
  ProjectStoreError,
  RoleSkillStoreError,
  resolveRepoForSlugOrId,
  roleCoversRepo,
};

export type {
  AskCandidates,
  BriefDecision,
  FollowupRow,
  FollowupStatus,
  GitFacts,
  HandoffBrief,
  LedgerDeps,
  LedgerSql,
  MachineDiagnostic,
  MachineRow,
  NewThreadInput,
  NewWorkerInput,
  NotifyRow,
  OfflineDispatchRow,
  OutboundDeliveryRow,
  PrConsentRow,
  ProposalDecisionOutcome,
  ProposalRow,
  QuestionRow,
  RepoContextRow,
  RepoSessionReportRow,
  RepoSummaryRow,
  ReportRow,
  RouteCandidate,
  RouteCandidates,
  RoutineKind,
  RoutineOfferRow,
  RoutineRow,
  RoutineSpecStored,
  RoutineStatus,
  RunRow,
  SilentWorker,
  SkillOfferKind,
  SkillOfferRow,
  SkillOfferStatus,
  SurfaceScope,
  ThreadKind,
  ThreadListEntry,
  ThreadRow,
  ThreadState,
  TimelineRow,
  TimelineView,
  WakeRow,
  WorkerEventGap,
  WorkerRow,
  WorktreeStatus,
  InboundRouteRow,
  ResidentRoleRow,
  RoleBuiltinTemplate,
  RoleSuggestionRow,
  ProjectRow,
  ProjectSpendSummary,
  ThreadDepRef,
  ThreadDepRow,
  ManagedSkillRow,
  ManagedSkillSummaryRow,
  RoleBoundSkillRow,
  RoleSkillBindingUsageRow,
  ApiEventRecord,
  ApiEventStore,
  ApiTokenScope,
  ApiTokenStore,
  ApiTokenView,
  ArtifactShareRow,
  ArtifactShareStore,
  AutoSharePolicy,
  AutoSharePolicyUpdateInput,
};

// ADR-0023 applies to the owner's direct commands only. Model-dispatched
// read-only workers still use the normal wake and recovery paths.
export function isDirectReadonlyWorker(worker: WorkerRow | null): boolean {
  return worker?.cmdId?.startsWith("readonly:") === true;
}

export function createLedger(deps: LedgerDeps) {
  const core = createCoreLedger(deps);
  return { ...core, intentWatches: createIntentStore(deps.sql, deps.now ?? Date.now, core) };
}

export type CoreLedger = ReturnType<typeof createCoreLedger>;
function createCoreLedger(deps: LedgerDeps) {
  const { sql } = deps;
  const now = deps.now ?? Date.now;
  const takeovers = createTakeovers(sql,now);
  let txDepth = 0;
  const apiTokens = createApiTokenStore({ sql, now });
  const apiEvents = createApiEventStore({ sql, now, isInTx: () => txDepth > 0 });
  const artifactStoredListeners = new Set<(artifactId: string) => void>();
  let pendingStoredArtifactIds: string[] = [];
  const flushStoredArtifacts = (): void => {
    if (pendingStoredArtifactIds.length === 0) return;
    const ids = pendingStoredArtifactIds;
    pendingStoredArtifactIds = [];
    if (artifactStoredListeners.size === 0) return;
    queueMicrotask(() => {
      for (const id of ids) {
        for (const listener of Array.from(artifactStoredListeners)) {
          try {
            listener(id);
          } catch {
            // Never allow one post-commit artifact listener to fail others.
          }
        }
      }
    });
  };
  const tx = <T>(fn: () => T): T => {
    if (txDepth > 0) return fn();
    txDepth += 1;
    let committed = false;
    try {
      const result = deps.tx(fn);
      committed = true;
      return result;
    } finally {
      txDepth -= 1;
      if (committed) {
        apiEvents.flushPendingNotify();
        flushStoredArtifacts();
      } else {
        apiEvents.discardPendingNotify();
        pendingStoredArtifactIds = [];
      }
    }
  };
  const artifactShares = createArtifactShareStore({ sql, tx, now });
  const quietWindowMs = deps.quietWindowMs ?? (() => QUIET_MERGE_MS);

  const emitWorkerStateChange = (
    w: Pick<WorkerRow, "workerId" | "threadId" | "deviceId" | "agent" | "account">,
    fromState: string | null,
    toState: string,
    extra: Record<string, unknown>,
    summary: string,
  ): void => {
    const ownerRoleId =
      sql<{ ownerRoleId: string | null }>`SELECT ownerRoleId FROM sh_thread WHERE threadId = ${w.threadId}`[0]
        ?.ownerRoleId ?? null;
    apiEvents.append({
      kind: "worker.state_changed",
      threadId: w.threadId,
      workerId: w.workerId,
      roleId: ownerRoleId,
      isPrivate: false,
      summary,
      data: {
        workerId: w.workerId,
        deviceId: w.deviceId,
        agent: w.agent,
        account: w.account ?? null,
        fromState,
        toState,
        ...extra,
      },
    });
  };

  // The notes half of the memory module (issue #18, steward.md §2.3-§2.5): layered
  // knowledge with a two-phase write. Same SQL handle, same transaction wrapper.
  const playbook = createPlaybook({sql,tx,now});
  const continuation = createContinuation(sql,tx,now);
  const notes = createNotes({ sql, tx, now });
  const search = createWorkspaceSearch({ sql, notes, now });
  const machineStatus = createMachineStatus({
    sql,
    tx,
    now,
    timelineAdd: (threadId, kind, text, refs) => timeline.add(threadId, kind, text, refs),
  });

  // The daily budget counter (issue #28, steward.md §12): sh_usage_day / sh_usage_cursor.
  // Same SQL handle, same transaction wrapper.
  const budget = createBudget({ sql, tx, now });
  const telemetry = createTelemetry({ sql, now });

  /** §2.6 (issue #8): records one landed summary version, keeping the last
   *  SUMMARY_VERSIONS_KEPT. The version number is also the cumulative update count;
   *  `previous` (the summary before this update) backfills history for threads that
   *  predate versioning. */
  const recordSummaryVersion = (threadId: string, summary: string, previous: string | null): void => {
    tx(() => {
      const max =
        sql<{ m: number }>`SELECT COALESCE(MAX(version), 0) AS m FROM sh_thread_summary WHERE threadId = ${threadId}`[0]!.m;
      // Backfill: a thread that predates versioning enters history with its prior summary
      // as version 1, so the counter never lies about how many updates landed.
      if (max === 0 && previous !== null) {
        sql`INSERT OR IGNORE INTO sh_thread_summary (threadId, version, summary, at) VALUES (${threadId}, 1, ${previous}, ${now()})`;
      }
      const next =
        sql<{ m: number }>`SELECT COALESCE(MAX(version), 0) AS m FROM sh_thread_summary WHERE threadId = ${threadId}`[0]!.m + 1;
      sql`INSERT INTO sh_thread_summary (threadId, version, summary, at) VALUES (${threadId}, ${next}, ${summary}, ${now()})`;
      const stale = sql<{ version: number }>`
        SELECT version FROM sh_thread_summary WHERE threadId = ${threadId} ORDER BY version DESC LIMIT -1 OFFSET ${SUMMARY_VERSIONS_KEPT}
      `;
      for (const row of stale) {
        sql`DELETE FROM sh_thread_summary WHERE threadId = ${threadId} AND version = ${row.version}`;
      }
    });
  };


  function recordModelObservations(workerId: string, values: { launchObservedModel?: unknown; lastObservedModel?: unknown }): void {
    const launch = AgentModelObservationSchema.safeParse(values.launchObservedModel);
    const latest = AgentModelObservationSchema.safeParse(values.lastObservedModel);
    const previous = workers.get(workerId)?.lastObservedModel;
    const updateLatest = latest.success && (!previous || latest.data.observedAt >= previous.observedAt);
    if (launch.success || updateLatest) sql`UPDATE sh_worker
      SET launchObservedModel = COALESCE(launchObservedModel, ${launch.success ? JSON.stringify(launch.data) : null}),
          lastObservedModel = COALESCE(${updateLatest ? JSON.stringify(latest.data) : null}, lastObservedModel)
      WHERE workerId = ${workerId}`;
  }


  const { machines, repos, offlineDispatches, cooldowns, inboundSources, skippedEvents } = createMachineRepoStores({
    sql,
    tx,
    now,
    machineStatus,
    getWorker: (workerId) => workers.get(workerId),
    recordModelObservations,
    timelineAdd: (threadId, kind, text, refs) => timeline.add(threadId, kind, text, refs),
    appendApiEvent: (ev) => { apiEvents.append(ev); },
  });

  const { roles, roleSuggestions, inboundRoutes } = createRoleStores({
    sql,
    tx,
    now,
    timelineAdd: (threadId, kind, text, refs) => timeline.add(threadId, kind, text, refs ?? null),
    resolveReposBySlug: (slug) => repos.resolveBySlug(slug),
  });

  // ---- threads / workers -----------------------------------------------------------------------

  const threads = {
    // Display-only metadata. Never modify dispatch state, read markers or routing order.
    updateWorkflow(threadId: string, revision: number, doneMeans: string | null, nextAction: string | null) {
      return sql`UPDATE sh_thread SET doneMeans = ${doneMeans}, nextAction = ${nextAction},
          workflowRevision = workflowRevision + 1
        WHERE threadId = ${threadId} AND workflowRevision = ${revision} AND archived = 0 AND archiving = 0
          AND (doneMeans IS ${doneMeans} OR NOT EXISTS (SELECT 1 FROM sh_thread_constraint
            WHERE threadId = ${threadId} AND kind = 'acceptance' AND status = 'active'))
        RETURNING workflowRevision`.length === 1;
    },
    create(input: NewThreadInput): ThreadRow {
      const threadId = input.threadId ?? `t_${ulid()}`;
      const ts = now();
      const kind: ThreadKind = input.kind === "topic" ? "topic" : "matter";
      const pinnedRepoId = input.pinnedRepoId ?? null;
      const ownerRoleId = input.ownerRoleId ?? null;
      const projectId = input.projectId ?? null;
      const externalRef = input.externalRef ?? null;
      const cleanLabels = input.labels
        ? [...new Set(input.labels.map((l) => l.trim()).filter(Boolean))].slice(0, 24)
        : [];
      const labelsJson = cleanLabels.length > 0 ? JSON.stringify(cleanLabels) : null;
      return tx(() => {
        let supersededArchivedIds: string[] = [];
        if (externalRef) {
          supersededArchivedIds = sql<{ threadId: string }>`
            SELECT threadId FROM sh_thread WHERE externalRef = ${externalRef} AND archived = 1
          `.map((r) => r.threadId);
          // Clear any previously archived holder so manual unarchive later never trips idx_sh_thread_external_ref.
          if (supersededArchivedIds.length > 0) {
            sql`UPDATE sh_thread SET externalRef = NULL WHERE externalRef = ${externalRef} AND archived = 1`;
          }
        }
        sql`
          INSERT INTO sh_thread (threadId, title, goal, state, kind, pinnedRepoId, ownerRoleId, projectId, externalRef, labelsJson, unread, lastActivityAt, createdFromMsg, createdAt)
          VALUES (${threadId}, ${input.title}, ${input.goal}, 'idle', ${kind}, ${pinnedRepoId}, ${ownerRoleId}, ${projectId}, ${externalRef}, ${labelsJson}, 0, ${ts}, ${input.createdFromMsg ?? null}, ${ts})
        `;
        const allRepos = new Set<string>(input.repoIds ?? []);
        if (pinnedRepoId) allRepos.add(pinnedRepoId);
        for (const repoId of allRepos) {
          sql`INSERT OR IGNORE INTO sh_thread_repo (threadId, repoId) VALUES (${threadId}, ${repoId})`;
        }
        if (supersededArchivedIds.length > 0) {
          timeline.add(
            threadId,
            "note",
            `接管外部引用 ${externalRef}，前序已归档事项：${supersededArchivedIds.join(", ")}`,
            { externalRef, previousArchivedThreadIds: supersededArchivedIds },
          );
        }
        return threads.get(threadId)!;
      });
    },
    get(threadId: string): ThreadRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_thread WHERE threadId = ${threadId}`[0];
      return row ? threadFromRow(row) : null;
    },
    list(opts?: { includeArchived?: boolean; forRouting?: boolean; now?: number }): ThreadRow[] {
      if (opts?.forRouting) {
        const cutoff = (opts.now ?? now()) - 7 * 86_400_000;
        return sql<Record<string, unknown>>`
          SELECT * FROM sh_thread WHERE archived = 0 AND archiving = 0 AND deleting = 0 AND (
            lastActivityAt > ${cutoff} OR unread = 1 OR state <> 'idle'
            OR threadId IN (SELECT threadId FROM sh_followup WHERE status = 'open')
            OR threadId IN (SELECT threadId FROM sh_wake WHERE kind = 'followup' AND status = 'pending')
            OR threadId IN (SELECT threadId FROM sh_pr_watch WHERE status = 'active')
            OR threadId IN (SELECT threadId FROM sh_question WHERE status = 'open')
            OR threadId IN (SELECT threadId FROM sh_proposal WHERE status = 'pending_owner')
            OR threadId IN (SELECT threadId FROM sh_committee_run WHERE status = 'running')
            OR threadId IN (SELECT threadId FROM sh_owner_takeover WHERE releasedAt IS NULL)
            OR threadId IN (SELECT threadId FROM sh_parallel_group WHERE status IN ('running','premerging','awaiting_architect','pending_review'))
            OR threadId IN (SELECT threadId FROM sh_worker WHERE state IN ('queued','starting','running','recovering')
                OR gateStatus IN ('checking_local','pending_review','repairing','escalated'))
            OR threadId IN (SELECT routedThreadId FROM sh_run WHERE status = 'open')
            OR piSessionId IN (SELECT piSessionId FROM sh_run WHERE status = 'open')
          ) ORDER BY lastActivityAt DESC, threadId
        `.map(threadFromRow);
      }
      const rows = opts?.includeArchived
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_thread ORDER BY lastActivityAt DESC, threadId
          `
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_thread WHERE archived = 0 ORDER BY lastActivityAt DESC, threadId
          `;
      return rows.map(threadFromRow);
    },
    archivedCount(): number {
      return sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_thread WHERE archived = 1`[0]!.n;
    },
    setArchived(threadId: string, archived: boolean): boolean {
      if (threads.get(threadId)?.deleting) return false;
      const flag = archived ? 1 : 0;
      if (!archived) {
        const before = threads.get(threadId);
        if (before?.externalRef) {
          const occupied = sql<{ threadId: string }>`
            SELECT threadId FROM sh_thread
            WHERE externalRef = ${before.externalRef} AND archived = 0 AND threadId != ${threadId}
            LIMIT 1
          `[0];
          if (occupied) {
            sql`UPDATE sh_thread SET externalRef = NULL WHERE threadId = ${threadId}`;
            timeline.add(threadId, "note", `外部关联 ${before.externalRef} 已由新 Thread（${occupied.threadId}）接管，恢复为独立 Thread`, {
              detachedExternalRef: before.externalRef,
              supersededByThreadId: occupied.threadId,
            });
          }
        }
      }
      sql`
        UPDATE sh_thread
        SET archived = ${flag},
            archivedAt = CASE WHEN ${flag} = 1 THEN COALESCE(archivedAt, ${now()}) ELSE NULL END,
            archiving = 0,
            unread = CASE WHEN ${flag} = 1 THEN 0 ELSE unread END,
            lastActivityAt = ${now()}
        WHERE threadId = ${threadId}
      `;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },
    setArchiving(threadId: string, archiving: boolean): boolean {
      const flag = archiving ? 1 : 0;
      sql`
        UPDATE sh_thread
        SET archiving = ${flag}
        WHERE threadId = ${threadId} AND archived = 0 AND deleting = 0
      `;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },
    listArchiving(): ThreadRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_thread WHERE archiving = 1 AND archived = 0 AND deleting = 0 ORDER BY lastActivityAt, threadId
      `.map(threadFromRow);
    },
    repoIds(threadId: string): string[] {
      return sql<{ repoId: string }>`SELECT repoId FROM sh_thread_repo WHERE threadId = ${threadId}`.map((r) => r.repoId);
    },
    addRepo(threadId: string, repoId: string): void {
      sql`INSERT OR IGNORE INTO sh_thread_repo (threadId, repoId) VALUES (${threadId}, ${repoId})`;
    },
    /** Bug 4: dispatch affinity — the machine the Thread last ran on. */
    setLastMachine(threadId: string, deviceId: string): void {
      sql`UPDATE sh_thread SET lastMachine = ${deviceId}, lastActivityAt = ${now()} WHERE threadId = ${threadId}`;
    },
    /** Reply or card click on the Thread's message = the user has seen it (§6.5). */
    markRead(threadId: string): void {
      sql`UPDATE sh_thread SET unread = 0 WHERE threadId = ${threadId}`;
    },
    setAutoHops(threadId: string, hops: number): void {
      sql`UPDATE sh_thread SET autoHops = ${Math.max(0, Math.trunc(hops))} WHERE threadId = ${threadId}`;
    },
    resetAutoHops(threadId: string): void {
      sql`UPDATE sh_thread SET autoHops = 0 WHERE threadId = ${threadId}`;
    },
    /** ADR-0009 Stage 2b: atomically bind a dedicated PiSessionId only if still active & not archiving/archived. */
    setPiSessionId(threadId: string, piSessionId: string): string | null {
      sql`
        UPDATE sh_thread
        SET piSessionId = ${piSessionId}
        WHERE threadId = ${threadId}
          AND piSessionId IS NULL
          AND archived = 0
          AND archiving = 0
      `;
      const row = threads.get(threadId);
      if (!row || row.archived || row.archiving) return null;
      if (row.piSessionId === piSessionId) {
        // M4: pre-seed brand-new Thread sessions at (0, 0) so concurrent syncUsage never drops first-turn spend.
        sql`
          INSERT OR IGNORE INTO sh_session_usage_cursor (piSessionId, costUsd, tokens, updatedAt)
          VALUES (${piSessionId}, 0, 0, ${now()})
        `;
      }
      return row.piSessionId ?? null;
    },
    /** ADR-0015: atomically rotate a Thread's PiSessionId when idle, retargeting pending wakes. */
    rotatePiSession(
      threadId: string,
      nextSessionId: string,
      nowMs = now(),
    ):
      | { ok: true; thread: ThreadRow; previousSessionId: string | null }
      | { ok: false; code: "thread_not_found" | "thread_archived" | "run_in_progress" } {
      return tx(() => {
        const current = threads.get(threadId);
        if (!current) return { ok: false as const, code: "thread_not_found" as const };
        if (current.archived || current.archiving) return { ok: false as const, code: "thread_archived" as const };
        const oldSessionId = current.piSessionId ?? null;
        if (oldSessionId) {
          const openRun = sql`SELECT 1 FROM sh_run WHERE piSessionId = ${oldSessionId} AND status = 'open' LIMIT 1`;
          if (openRun.length > 0) return { ok: false as const, code: "run_in_progress" as const };
        }
        sql`
          UPDATE sh_thread
          SET piSessionId = ${nextSessionId},
              sessionGeneration = sessionGeneration + 1,
              sessionRotatedAt = ${nowMs},
              sessionCompactions = 0,
              sessionEntryCursor = NULL
          WHERE threadId = ${threadId} AND archived = 0 AND archiving = 0
        `;
        sql`
          INSERT OR IGNORE INTO sh_session_usage_cursor (piSessionId, costUsd, tokens, updatedAt)
          VALUES (${nextSessionId}, 0, 0, ${nowMs})
        `;
        if (oldSessionId) {
          sql`
            UPDATE sh_wake
            SET targetSession = ${nextSessionId}
            WHERE status = 'pending' AND targetSession = ${oldSessionId}
          `;
        }
        return { ok: true as const, thread: threads.get(threadId)!, previousSessionId: oldSessionId };
      });
    },
    /** ADR-0015: persist incremental compaction-scan progress guarded by current piSessionId. */
    saveCompactionScan(threadId: string, expectedSessionId: string, compactions: number, entryCursor: number | null): void {
      sql`
        UPDATE sh_thread
        SET sessionCompactions = ${Math.max(0, Math.trunc(compactions))},
            sessionEntryCursor = ${entryCursor}
        WHERE threadId = ${threadId} AND piSessionId = ${expectedSessionId}
      `;
    },
    hasRunsForSession(piSessionId: string): boolean {
      return sql`SELECT 1 FROM sh_run WHERE piSessionId = ${piSessionId} LIMIT 1`.length > 0;
    },
    byPiSessionId(piSessionId: string): ThreadRow | null {
      if (!piSessionId || piSessionId === "1") return null;
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_thread WHERE piSessionId = ${piSessionId} LIMIT 1`[0];
      return row ? threadFromRow(row) : null;
    },
    byExternalRef(externalRef: string): ThreadRow | null {
      if (!externalRef) return null;
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_thread WHERE externalRef = ${externalRef} AND archived = 0 LIMIT 1
      `[0];
      return row ? threadFromRow(row) : null;
    },
    listAutoHops(): Array<{
      threadId: string;
      title: string;
      state: ThreadState;
      archived: boolean;
      autoHops: number;
      maxAutoHops: number;
      tripped: boolean;
      lastActivityAt: number;
    }> {
      return sql<Record<string, unknown>>`
        SELECT threadId, title, state, archived, autoHops, lastActivityAt
        FROM sh_thread
        WHERE autoHops > 0
        ORDER BY autoHops DESC, lastActivityAt DESC
        LIMIT 50
      `.map((r) => {
        const autoHops = typeof r.autoHops === "number" ? r.autoHops : 0;
        return {
          threadId: String(r.threadId),
          title: String(r.title ?? ""),
          state: r.state as ThreadState,
          archived: !!r.archived,
          autoHops,
          maxAutoHops: MAX_AUTO_HOPS,
          tripped: autoHops >= MAX_AUTO_HOPS,
          lastActivityAt: Number(r.lastActivityAt ?? 0),
        };
      });
    },
    /** The steward's bookkeeping update (§2.6): summaries capped at 600 characters; each
     *  landed summary is versioned (last 5 kept) and the Nth-bounded updates trigger the
     *  from-scratch rewrite prompt. A blank or unchanged summary does not count as an
     *  update — only real rewrites move the counter. */
    update(threadId: string, patch: { title?: string; goal?: string | null; summary?: string; pinnedRepoId?: string | null; kind?: ThreadKind; ownerRoleId?: string | null; projectId?: string | null; externalRef?: string | null; labels?: string[] | null }): boolean {
      if (patch.summary !== undefined && patch.summary.length > MAX_THREAD_SUMMARY) return false;
      if (patch.summary !== undefined && patch.summary.trim().length === 0) return false;
      const before = sql<Record<string, unknown>>`SELECT * FROM sh_thread WHERE threadId = ${threadId}`[0];
      if (!before) return false;
      const beforeSummary = typeof before.summary === "string" ? before.summary : null;
      const changedSummary = patch.summary !== undefined && patch.summary !== beforeSummary;
      const nextGoal = patch.goal !== undefined ? patch.goal : (typeof before.goal === "string" ? before.goal : null);
      const nextPinnedRepoId = patch.pinnedRepoId !== undefined ? patch.pinnedRepoId : (typeof before.pinnedRepoId === "string" ? before.pinnedRepoId : null);
      const nextOwnerRoleId = patch.ownerRoleId !== undefined ? patch.ownerRoleId : (typeof before.ownerRoleId === "string" ? before.ownerRoleId : null);
      const nextProjectId = patch.projectId !== undefined ? patch.projectId : (typeof before.projectId === "string" ? before.projectId : null);
      const nextExternalRef = patch.externalRef !== undefined ? patch.externalRef : (typeof before.externalRef === "string" ? before.externalRef : null);
      const nextLabelsJson =
        patch.labels !== undefined
          ? (() => {
              const cleaned = patch.labels
                ? [...new Set(patch.labels.map((l) => l.trim()).filter(Boolean))].slice(0, 24)
                : [];
              return cleaned.length > 0 ? JSON.stringify(cleaned) : null;
            })()
          : (typeof before.labelsJson === "string" ? before.labelsJson : null);
      const nextKind: ThreadKind = patch.kind !== undefined ? patch.kind : (before.kind === "topic" ? "topic" : "matter");
      sql`
        UPDATE sh_thread SET
          title = COALESCE(${patch.title ?? null}, title),
          goal = ${nextGoal},
          summary = COALESCE(${patch.summary ?? null}, summary),
          summaryAt = CASE WHEN ${patch.summary ?? null} IS NULL THEN summaryAt ELSE ${now()} END,
          pinnedRepoId = ${nextPinnedRepoId},
          ownerRoleId = ${nextOwnerRoleId},
          projectId = ${nextProjectId},
          externalRef = ${nextExternalRef},
          labelsJson = ${nextLabelsJson},
          kind = ${nextKind}
        WHERE threadId = ${threadId}
      `;
      if (nextPinnedRepoId) {
        sql`INSERT OR IGNORE INTO sh_thread_repo (threadId, repoId) VALUES (${threadId}, ${nextPinnedRepoId})`;
      }
      if (nextPinnedRepoId !== (typeof before.pinnedRepoId === "string" ? before.pinnedRepoId : null)) {
        const pinMetaKey = `meta:pinrev:${threadId}`;
        const nextNonce = ulid();
        sql`
          INSERT INTO sh_web_request (id, payload, status, createdAt)
          VALUES (${pinMetaKey}, ${nextNonce}, 'meta', ${now()})
          ON CONFLICT (id) DO UPDATE SET payload = excluded.payload, createdAt = excluded.createdAt
        `;
      }
      if (changedSummary) recordSummaryVersion(threadId, patch.summary!, beforeSummary);
      return true;
    },
    pinNonce(threadId: string): string {
      return (
        sql<{ payload: string }>`
          SELECT payload FROM sh_web_request WHERE id = ${`meta:pinrev:${threadId}`} AND status = 'meta'
        `[0]?.payload ?? "0"
      );
    },
    markUnread(threadId: string): void {
      sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${threadId}`;
    },
    recordPinBinding(bindingKey: string, nonce: string): void {
      sql`
        INSERT INTO sh_web_request (id, payload, status, createdAt)
        VALUES (${`meta:pinbind:${bindingKey}`}, ${nonce}, 'meta', ${now()})
        ON CONFLICT (id) DO UPDATE SET payload = excluded.payload, createdAt = excluded.createdAt
      `;
    },
    readPinBinding(bindingKey: string): string | null {
      return (
        sql<{ payload: string }>`
          SELECT payload FROM sh_web_request WHERE id = ${`meta:pinbind:${bindingKey}`} AND status = 'meta'
        `[0]?.payload ?? null
      );
    },
    /** §2.6 (issue #8): the retained summary versions, newest first. */
    summaryVersions(threadId: string): Array<{ version: number; summary: string; at: number }> {
      return sql<{ version: number; summary: string; at: number }>`
        SELECT version, summary, at FROM sh_thread_summary WHERE threadId = ${threadId} ORDER BY version DESC
      `;
    },
    /** §2.6 (issue #8): cumulative summary updates so far, and whether the NEXT one lands on
     *  the every-10th boundary that must be written from scratch (timeline + reports), not
     *  edited out of the current summary — the anti-drift rule. */
    summaryStatus(threadId: string): { updates: number; rewriteDue: boolean } {
      const updates =
        sql<{ m: number }>`SELECT COALESCE(MAX(version), 0) AS m FROM sh_thread_summary WHERE threadId = ${threadId}`[0]!.m;
      return { updates, rewriteDue: (updates + 1) % SUMMARY_REWRITE_EVERY === 0 };
    },

    /**
     * threads.findCandidates (§3.2, issue #7): routing candidates for one utterance.
     *
     * 1. Signal 1 (reply-to / card click) never reaches here in production — the input is
     *    routed before the model — but `explicitThreadId` short-circuits the same way when
     *    the caller knows it. Signal 2 (explicit mention): the text contains exactly one
     *    thread's title or a thread id (or `hints` name repos/machines that pin one thread).
     *    A unique hit returns as `confidence: "explicit"` with just that thread.
     * 2. Otherwise: all running + waiting-you threads, then the FTS-recalled top 8 over the
     *    text (trigram index, ranked by the bigram scorer so 2-char queries count too), then
     *    the 5 most recent — deduped, capped at 12, each with a match reason.
     */
    findCandidates(input: { text: string; hints?: string[]; explicitThreadId?: string | null }): RouteCandidates {
      const all = threads.list().filter(t => !t.archiving && !t.deleting);
      const reposOf = (threadId: string): string[] =>
        sql<{ repoId: string }>`SELECT repoId FROM sh_thread_repo WHERE threadId = ${threadId}`.map((r) => r.repoId);
      const toCandidate = (thread: ThreadRow, matchReason: string, weak = false): RouteCandidate => ({
        threadId: thread.threadId,
        title: thread.title,
        summary: routeSummaryOf(thread.summary),
        repos: reposOf(thread.threadId),
        state: thread.state,
        lastActivityAt: thread.lastActivityAt,
        matchReason,
        weak,
      });

      // ---- signal 1: the caller already resolved the thread (reply / card click) ----
      if (input.explicitThreadId) {
        const routed = all.find((t) => t.threadId === input.explicitThreadId);
        if (routed) {
          return {
            confidence: "explicit",
            explicitThread: toCandidate(routed, "回复/按钮显式指向"),
            candidates: [toCandidate(routed, "回复/按钮显式指向")],
          };
        }
      }

      // ---- signal 2: explicit mention — the text names exactly one thread ----
      const lower = input.text.toLowerCase();
      const mentioned = all.filter((t) => t.title.length > 1 && lower.includes(t.title.toLowerCase()));
      const byId = all.filter((t) => lower.includes(t.threadId.toLowerCase()));
      const proactive = threads.list({ forRouting: true });
      const proactiveIds = new Set(proactive.map(t => t.threadId));
      // Hints (§3.1 signal 2): repo or machine names pin the thread set.
      const hintThreads = new Set<string>();
      for (const hint of input.hints ?? []) {
        for (const row of repos.machinesHaving(hint)) {
          for (const t of proactive) if (reposOf(t.threadId).includes(row.repoId)) hintThreads.add(t.threadId);
        }
        for (const machine of machines.list()) {
          if (machine.name === hint || machine.deviceId === hint) {
            for (const w of sql<{ threadId: string }>`SELECT DISTINCT threadId FROM sh_worker WHERE deviceId = ${machine.deviceId}`) {
              if (proactiveIds.has(w.threadId)) hintThreads.add(w.threadId);
            }
          }
        }
      }
      const explicitPicks = [...new Set([...mentioned, ...byId].map((t) => t.threadId))];
      const explicitUnique =
        explicitPicks.length === 1
          ? (all.find((t) => t.threadId === explicitPicks[0]) ?? null)
          : !explicitPicks.length && hintThreads.size === 1
            ? (all.find((t) => t.threadId === [...hintThreads][0]) ?? null)
            : null;
      if (explicitUnique) {
        const reason = mentioned.some((t) => t.threadId === explicitUnique.threadId)
          ? "消息里点名了它的标题"
          : byId.some((t) => t.threadId === explicitUnique.threadId)
            ? "消息里带了它的 id"
            : "仓库/机器指向它";
        const candidate = toCandidate(explicitUnique, reason);
        return { confidence: "explicit", explicitThread: candidate, candidates: [candidate] };
      }

      if (explicitPicks.length > 1) {
        const candidates = all.filter(t => explicitPicks.includes(t.threadId))
          .map(t => toCandidate(t, "消息里点名了它的标题或 id"));
        return { confidence: "candidates", explicitThread: null, candidates };
      }
      // ---- assembly (§3.2 step 2) ----
      const active = proactive.filter((t) => t.state === "running" || t.state === "waiting_you");
      const picked = new Set<string>(active.map((t) => t.threadId));
      const candidates: RouteCandidate[] = active
        .sort((a, b) => (a.state === b.state ? b.lastActivityAt - a.lastActivityAt : a.state === "running" ? -1 : 1))
        .map((t) => toCandidate(t, t.state === "running" ? "进行中" : "等你拍板"));

      // Recall: FTS over the text (trigram index), ranked by the bigram scorer; the scorer
      // alone stands in when the index has no ≥3-char segment to match (or the runtime's
      // SQLite lacks FTS5 — findCandidates must never throw over recall).
      const scored = proactive
        .map((thread) => {
          const report = sql<{ summary: string | null }>`
            SELECT summary FROM sh_report WHERE threadId = ${thread.threadId} ORDER BY receivedAt DESC, seq DESC LIMIT 1
          `[0]?.summary;
          const hay = `${thread.title} ${thread.goal ?? ""} ${thread.summary ?? ""} ${report ?? ""}`;
          return { thread, score: recallScore(input.text, hay) + (thread.state !== "idle" ? 1 : 0) };
        })
        .filter((entry) => entry.score >= RECALL_SCORE_CUTOFF)
        .sort((a, b) => b.score - a.score || b.thread.lastActivityAt - a.thread.lastActivityAt);

      let ftsIds: string[] = [];
      const match = ftsMatchExpression(input.text);
      if (match !== null) {
        try {
          ftsIds = sql<{ threadId: string }>`
            SELECT threadId FROM sh_thread_fts WHERE sh_thread_fts MATCH ${match} ORDER BY bm25(sh_thread_fts) LIMIT 32
          `.map((r) => r.threadId);
        } catch {
          ftsIds = []; // no FTS5 / tokenizer in this runtime: the scorer above is the recall
        }
      }
      const recallOrder = new Map<string, number>();
      ftsIds.forEach((id, index) => recallOrder.set(id, index));
      const recalled = [...scored]
        .sort((a, b) => {
          // The bigram scorer ranks (spike-eval-tuned); FTS presence is the recall net and
          // bm25 order only breaks scorer ties — bm25 over OR'd trigrams is too noisy to lead.
          const sa = recallOrder.has(a.thread.threadId) ? recallOrder.get(a.thread.threadId)! : 999;
          const sb = recallOrder.has(b.thread.threadId) ? recallOrder.get(b.thread.threadId)! : 999;
          return b.score - a.score || sa - sb || b.thread.lastActivityAt - a.thread.lastActivityAt;
        })
        .slice(0, FTS_RECALL_LIMIT);
      for (const entry of recalled) {
        if (picked.has(entry.thread.threadId)) continue;
        if (candidates.length >= CANDIDATE_CAP) break;
        picked.add(entry.thread.threadId);
        candidates.push(toCandidate(entry.thread, `关键词命中（${entry.score}）`, entry.score < RECALL_WEAK_BELOW));
      }

      for (const thread of proactive.slice(0, RECENT_RECALL_LIMIT)) {
        if (picked.has(thread.threadId)) continue;
        if (candidates.length >= CANDIDATE_CAP) break;
        picked.add(thread.threadId);
        candidates.push(toCandidate(thread, "最近活跃", true));
      }

      return { confidence: "candidates", explicitThread: null, candidates };
    },
  };

  const hasSurvivingBranch = (worker: WorkerRow): boolean => {
    if (!worker.branch) return false;
    if (worker.worktreeStatus !== "cleaned" && worker.worktreeStatus !== "cleaning") return true;
    const latestGit = reports.latestForWorker(worker.workerId)?.git ?? null;
    const pushed = latestGit?.pushed === true || prConsent.branchState(worker.workerId).url !== null;
    return pushed && (latestGit?.ahead ?? 0) > 0;
  };

  const workers = {
    register(input: NewWorkerInput): WorkerRow {
      const ts = now();
      const workerRelation = input.workerRelation ?? "relay";
      const proposalDepth = input.proposalDepth ?? (workerRelation === "sibling" ? 1 : 0);
      const repoCap = input.repoId ? repos.get(input.repoId, input.deviceId)?.capabilityKind : null;
      const initialWorktreeStatus: WorktreeStatus =
        repoCap === "plain" || !input.repoId
          ? "none"
          : input.hasWorktree !== undefined
            ? input.hasWorktree
              ? "active"
              : "none"
            : input.mode === "readonly"
              ? "none"
              : "active";
      const normAccount = toPersistedAccount(input.account);
      const initialState = input.initialState ?? "starting";
      const lineageEnginesJson =
        input.mode === "write"
          ? JSON.stringify(normalizeLineageEngines(input.lineageEngines, input.agent))
          : null;
      return tx(() => {
        if (takeovers.occupied(input.threadId)) throw new Error("owner_takeover");
        sql`
          INSERT INTO sh_worker (
            workerId, threadId, deviceId, repoId, agent, account, branch, mode, state, worktreeStatus, cmdId, parentWorker,
            profileId, blueprintArtifactId, gateStatus, repairRound, contractJson, recipe, recipeSpecJson,
            groupId, legRole,
            workerRelation, proposalDepth, createdAt, updatedAt, requestedModel, modelSource, lineageEnginesJson
          )
          VALUES (
            ${input.workerId}, ${input.threadId}, ${input.deviceId}, ${input.repoId ?? null},
            ${input.agent}, ${normAccount}, ${input.branch ?? null}, ${input.mode}, ${initialState}, ${initialWorktreeStatus}, ${input.cmdId ?? null}, ${input.parentWorker ?? null},
            ${input.profileId ?? null}, ${input.blueprintArtifactId ?? null},
            ${input.gateStatus ?? 'none'}, ${input.repairRound ?? 0},
            ${input.contract ? JSON.stringify(input.contract) : null}, ${input.recipe ?? null}, ${input.recipeSpec ? JSON.stringify(input.recipeSpec) : null},
            ${input.groupId ?? null}, ${input.legRole ?? null},
            ${workerRelation}, ${proposalDepth}, ${ts}, ${ts}, ${input.requestedModel ?? null}, ${input.modelSource ?? 'agent-default'}, ${lineageEnginesJson}
          )
        `;
        // A fresh run of this id: any deferred reap-reconcile verdict is void.
        sql`DELETE FROM sh_reap_pending WHERE workerId = ${input.workerId}`;
        sql`UPDATE sh_thread SET kind = 'matter' WHERE threadId = ${input.threadId} AND kind = 'topic'`;
        const created = workers.get(input.workerId)!;
        emitWorkerStateChange(
          created,
          null,
          initialState,
          { mode: input.mode, cmdId: input.cmdId ?? null },
          `Worker ${created.workerId} ${initialState} (${created.agent})`,
        );
        return created;
      });
    },
    /** ADR-0021: parks a `starting` worker back into `queued` when a draining machine refuses `start_worker`. */
    setQueuedForDrain(workerId: string): boolean {
      return tx(() => {
        const existing = workers.get(workerId);
        if (!existing || (existing.state !== "starting" && existing.state !== "queued")) return false;
        if (existing.state === "queued") return true;
        sql`UPDATE sh_worker SET state = 'queued', updatedAt = ${now()} WHERE workerId = ${workerId} AND state = 'starting'`;
        const changed = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
        if (changed) {
          emitWorkerStateChange(
            existing,
            existing.state,
            "queued",
            { reason: "machine_draining" },
            `Worker ${existing.workerId} queued (machine draining)`,
          );
          recomputeThreadState(existing.threadId);
        }
        return changed;
      });
    },
    /** ADR-0021 review MF-8: transitions a pre-delivery drain-held `queued` worker back to
     *  `starting` as soon as its `start_worker` command leaves the outbox over the wire. */
    markDeliveringStart(workerId: string): boolean {
      return tx(() => {
        const existing = workers.get(workerId);
        if (!existing || existing.state !== "queued" || existing.sessionId !== null || existing.lastEventAt !== null) {
          return false;
        }
        sql`
          UPDATE sh_worker SET state = 'starting', updatedAt = ${now()}
          WHERE workerId = ${workerId} AND state = 'queued' AND sessionId IS NULL AND lastEventAt IS NULL
        `;
        const changed = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
        if (changed) {
          emitWorkerStateChange(
            existing,
            "queued",
            "starting",
            { reason: "drain_released" },
            `Worker ${existing.workerId} starting (drain released)`,
          );
          recomputeThreadState(existing.threadId);
        }
        return changed;
      });
    },
    setGateState(
      workerId: string,
      patch: {
        gateStatus?: WorkerGateStatus;
        repairRound?: number;
        contract?: WorkerContract | null;
        recipe?: SquadRecipe | null;
        recipeSpec?: SquadRecipeSpec | null;
      },
    ): WorkerRow | null {
      return tx(() => {
        const existing = workers.get(workerId);
        if (!existing) return null;
        const nextGate = patch.gateStatus ?? existing.gateStatus ?? "none";
        const nextRound = patch.repairRound ?? existing.repairRound ?? 0;
        const nextContract = patch.contract !== undefined ? patch.contract : (existing.contract ?? null);
        const nextRecipe = patch.recipe !== undefined ? patch.recipe : (existing.recipe ?? null);
        const nextRecipeSpec = patch.recipeSpec !== undefined ? patch.recipeSpec : (existing.recipeSpec ?? null);
        sql`
          UPDATE sh_worker
          SET gateStatus = ${nextGate},
              repairRound = ${nextRound},
              contractJson = ${nextContract ? JSON.stringify(nextContract) : null},
              recipe = ${nextRecipe},
              recipeSpecJson = ${nextRecipeSpec ? JSON.stringify(nextRecipeSpec) : null},
              updatedAt = ${now()}
          WHERE workerId = ${workerId}
        `;
        if (nextGate !== (existing.gateStatus ?? "none")) {
          emitWorkerStateChange(
            existing,
            existing.state,
            existing.state,
            { gateStatus: nextGate, repairRound: nextRound },
            `Worker ${existing.workerId} gate status -> ${nextGate}`,
          );
        }
        recomputeThreadState(existing.threadId);
        return workers.get(workerId);
      });
    },
    releaseGatedDoneReport(workerId: string): boolean {
      return tx(() => {
        const worker = workers.get(workerId);
        if (!worker) return false;
        const latest = reports.latestForWorker(workerId);
        sql`
          UPDATE sh_worker
          SET gateStatus = 'passed', updatedAt = ${now()}
          WHERE workerId = ${workerId}
        `;
        emitWorkerStateChange(
          worker,
          worker.state,
          worker.state,
          { gateStatus: "passed" },
          `Worker ${worker.workerId} gate passed`,
        );
        if (latest && latest.status === "done" && (worker.workerRelation ?? "relay") === "relay") {
          sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
          notifications.queue(`report:${workerId}:${latest.seq}`, "done_report", worker.threadId, workerId);
          if (worker.mode === "write" && !worker.legRole) {
            threadDeps.satisfyByReportDone({
              upstreamThreadId: worker.threadId,
              satisfiedReason: `report:${workerId}:${latest.seq}`,
              inTx: true,
            });
          }
          const currentThreadRow = threads.get(worker.threadId);
          wakes.queue(
            "event",
            `report:${workerId}:${latest.seq}`,
            eventWakeText({
              thread: currentThreadRow,
              worker: workers.get(workerId)!,
              machine: machines.get(worker.deviceId),
              report: {
                status: "done",
                summary: latest.summary,
                changes: latest.changes,
                decisions: latest.decisions,
                leftovers: latest.leftovers,
                labels: latest.labels ?? null,
                tests: latest.tests,
                question: latest.question,
                answer: latest.answer,
                git: latest.git,
              },
              notified: true,
              ...(threads.summaryStatus(worker.threadId).rewriteDue ? { summaryRewriteDue: true } : {}),
            }),
            { priority: "normal", autoHops: (currentThreadRow?.autoHops ?? 0) + 1, threadId: worker.threadId },
          );
        }
        recomputeThreadState(worker.threadId);
        return true;
      });
    },
    hasSurvivingBranch,
    markOutcome(workerId: string, outcome: string): void {
      sql`UPDATE sh_worker SET lastOutcome = ${outcome}, updatedAt = ${now()} WHERE workerId = ${workerId}`;
    },
    /** Atomically marks a source worker superseded during in-place handoff (ADR-0016 Decision 1). */
    supersedeForHandoff(
      workerId: string,
      reason: HandoffReason,
      allowedCase: "parked_cold" | "idle_pivot" | "stall_rescue" | "warm",
    ): boolean {
      return tx(() => {
        const before = workers.get(workerId);
        const outcome = `superseded:${reason}`;
        if (allowedCase === "parked_cold") {
          sql`
            UPDATE sh_worker
            SET state = 'idle',
                lastOutcome = ${outcome},
                worktreeStatus = 'none',
                updatedAt = ${now()}
            WHERE workerId = ${workerId}
              AND state = 'idle'
              AND lastOutcome = 'error:rate_limited'
          `;
        } else if (allowedCase === "idle_pivot") {
          sql`
            UPDATE sh_worker
            SET state = 'idle',
                lastOutcome = ${outcome},
                worktreeStatus = 'none',
                updatedAt = ${now()}
            WHERE workerId = ${workerId}
              AND state = 'idle'
              AND sessionId IS NOT NULL
              AND (
                lastOutcome IS NULL
                OR (
                  lastOutcome NOT LIKE 'superseded:%'
                  AND lastOutcome NOT LIKE 'cancelled%'
                  AND lastOutcome NOT LIKE 'start_failed%'
                  AND lastOutcome NOT IN ('account_missing', 'handoff_source_missing')
                )
              )
          `;
        } else if (allowedCase === "stall_rescue") {
          sql`
            UPDATE sh_worker
            SET state = 'idle',
                lastOutcome = ${outcome},
                worktreeStatus = 'none',
                updatedAt = ${now()}
            WHERE workerId = ${workerId}
              AND state = 'broken'
              AND lastOutcome = 'error:stall'
              AND sessionId IS NOT NULL
          `;
        } else {
          sql`
            UPDATE sh_worker
            SET state = 'idle',
                lastOutcome = ${outcome},
                worktreeStatus = 'none',
                updatedAt = ${now()}
            WHERE workerId = ${workerId}
              AND state = 'running'
              AND sessionId IS NOT NULL
          `;
        }
        const changed = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
        if (changed && before) {
          emitWorkerStateChange(
            before,
            before.state,
            "idle",
            { lastOutcome: outcome, handoffReason: reason },
            `Worker ${before.workerId} superseded (${reason})`,
          );
        }
        return changed;
      });
    },
    /** Atomically marks a rate-limit-parked worker superseded during cold account handoff (ADR-0014 Decision 5). */
    supersedeForAccountHandoff(workerId: string): boolean {
      return workers.supersedeForHandoff(workerId, "account_handoff", "parked_cold");
    },
    /** Settles undelivered `send`/`interrupt`/`resume` outbox rows targeting a superseded worker (ADR-0016 Decision 1). */
    settleSupersededOutbox(workerId: string): string[] {
      const rows = sql<{ cmdId: string }>`
        SELECT cmdId FROM outbox
        WHERE workerId = ${workerId}
          AND kind IN ('send', 'interrupt', 'resume')
          AND (
            state IN ('queued', 'sent')
            OR (state = 'failed' AND failReason = 'ack_timeout')
          )
      `;
      if (rows.length === 0) return [];
      sql`
        UPDATE outbox
        SET state = 'failed',
            failReason = 'worker_superseded',
            held = 0
        WHERE workerId = ${workerId}
          AND kind IN ('send', 'interrupt', 'resume')
          AND (
            state IN ('queued', 'sent')
            OR (state = 'failed' AND failReason = 'ack_timeout')
          )
      `;
      return rows.map((r) => r.cmdId);
    },
    /** Quietly settles a failed in-place handoff start when the source worktree/branch was missing (ADR-0016 Decision 4). */
    markHandoffSourceMissing(workerId: string): boolean {
      return tx(() => {
        const worker = workers.get(workerId);
        if (!worker || (worker.state !== "starting" && worker.state !== "queued")) return false;
        sql`
          UPDATE sh_worker
          SET state = 'idle',
              lastOutcome = 'handoff_source_missing',
              worktreeStatus = 'none',
              updatedAt = ${now()}
          WHERE workerId = ${workerId} AND state IN ('starting', 'queued')
        `;
        const changed = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
        if (changed) {
          emitWorkerStateChange(
            worker,
            worker.state,
            "idle",
            { lastOutcome: "handoff_source_missing" },
            `Worker ${worker.workerId} handoff source missing`,
          );
          recomputeThreadState(worker.threadId);
        }
        return changed;
      });
    },
    /** Counts automatic cross-engine handoffs (`auto: true`, `handoffReason: 'engine_handoff'`) on a Thread in the rolling 24h window. */
    countAutoEngineHandoffs24h(threadId: string, nowMs = now()): number {
      const cutoff = nowMs - 86_400_000;
      const rows = sql<{ refs: string | null }>`
        SELECT refs FROM sh_timeline
        WHERE threadId = ${threadId}
          AND kind = 'dispatch'
          AND ts >= ${cutoff}
          AND refs IS NOT NULL
      `;
      let count = 0;
      for (const row of rows) {
        const parsed = jsonOrNull<Record<string, unknown>>(row.refs);
        if (parsed && parsed.auto === true && parsed.handoffReason === "engine_handoff") {
          count += 1;
        }
      }
      return count;
    },
    /** Counts all automatic handoffs (`auto: true`) across every Thread in the rolling 24h window. */
    countAutoHandoffs24h(nowMs = now()): number {
      const cutoff = nowMs - 86_400_000;
      const rows = sql<{ refs: string | null }>`
        SELECT refs FROM sh_timeline
        WHERE kind = 'dispatch'
          AND ts >= ${cutoff}
          AND refs LIKE '%"handoffReason"%'
          AND refs LIKE '%"auto":true%'
      `;
      let count = 0;
      for (const row of rows) {
        const parsed = jsonOrNull<Record<string, unknown>>(row.refs);
        if (parsed && parsed.auto === true && typeof parsed.handoffReason === "string") {
          count += 1;
        }
      }
      return count;
    },
    /** Lists recent automatic handoffs recorded in a Thread's timeline (newest first). */
    listAutoHandoffsForThread(
      threadId: string,
      limit = 20,
    ): Array<{
      id: number;
      ts: number;
      tier: string;
      handoffReason: string;
      handoffCase: string | null;
      reasonText: string | null;
      fromWorkerId: string | null;
      toWorkerId: string | null;
      fromAgent: string | null;
      toAgent: string | null;
      fromAccount: string | null;
      toAccount: string | null;
      targetProfileId: string | null;
    }> {
      const bounded = Math.max(1, Math.min(50, Math.trunc(limit)));
      const rows = sql<{ id: number; ts: number; refs: string | null }>`
        SELECT id, ts, refs FROM sh_timeline
        WHERE threadId = ${threadId}
          AND kind = 'dispatch'
          AND refs LIKE '%"handoffReason"%'
          AND refs LIKE '%"auto":true%'
        ORDER BY ts DESC, id DESC
        LIMIT ${bounded * 2}
      `;
      const result: Array<{
        id: number;
        ts: number;
        tier: string;
        handoffReason: string;
        handoffCase: string | null;
        reasonText: string | null;
        fromWorkerId: string | null;
        toWorkerId: string | null;
        fromAgent: string | null;
        toAgent: string | null;
        fromAccount: string | null;
        toAccount: string | null;
        targetProfileId: string | null;
      }> = [];
      for (const row of rows) {
        const refs = jsonOrNull<Record<string, unknown>>(row.refs);
        if (!refs || refs.auto !== true || typeof refs.handoffReason !== "string") continue;
        result.push({
          id: row.id,
          ts: row.ts,
          tier: typeof refs.tier === "string" ? refs.tier : "A",
          handoffReason: refs.handoffReason,
          handoffCase: typeof refs.handoffCase === "string" ? refs.handoffCase : null,
          reasonText: typeof refs.reasonText === "string" ? refs.reasonText : null,
          fromWorkerId: typeof refs.supersededWorkerId === "string" ? refs.supersededWorkerId : null,
          toWorkerId: typeof refs.workerId === "string" ? refs.workerId : null,
          fromAgent: typeof refs.fromAgent === "string" ? refs.fromAgent : null,
          toAgent: typeof refs.agent === "string" ? refs.agent : null,
          fromAccount: typeof refs.fromAccount === "string" ? refs.fromAccount : null,
          toAccount: typeof refs.toAccount === "string" ? refs.toAccount : null,
          targetProfileId: typeof refs.profileId === "string" ? refs.profileId : null,
        });
        if (result.length >= bounded) break;
      }
      return result;
    },
    setWorktreeStatus(workerId: string, status: WorktreeStatus): boolean {
      sql`UPDATE sh_worker SET worktreeStatus = ${status}, updatedAt = ${now()} WHERE workerId = ${workerId}`;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },
    /** Clears stuck `cleaning` states on unarchive when no active `cleanup_worktree` outbox row exists. */
    resetUnqueuedCleaningWorktrees(threadId: string): number {
      sql`
        UPDATE sh_worker
        SET worktreeStatus = 'active', updatedAt = ${now()}
        WHERE threadId = ${threadId}
          AND worktreeStatus = 'cleaning'
          AND NOT EXISTS (
            SELECT 1 FROM outbox
            WHERE outbox.workerId = sh_worker.workerId
              AND outbox.kind = 'cleanup_worktree'
              AND outbox.state IN ('queued', 'sent', 'done')
          )
      `;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;
    },
    get(workerId: string): WorkerRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_worker WHERE workerId = ${workerId}`[0];
      return row ? viewWorker(row) : null;
    },
    listGatedActive(): WorkerRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_worker
        WHERE gateStatus IN ('checking_local', 'pending_review', 'repairing')
        ORDER BY updatedAt ASC, workerId ASC
      `.map(viewWorker);
    },
    listByThread(threadId: string): WorkerRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_worker WHERE threadId = ${threadId} ORDER BY createdAt, workerId
      `.map(viewWorker);
    },
    /** The Thread's most recent main-chain (`relay`) worker — continuation target and relay-base
     *  source (spec §5.3; ADR-0008 Decision 6: `sibling` probes never hijack main-chain continuations). */
    latestOnThread(threadId: string): WorkerRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_worker
        WHERE threadId = ${threadId} AND workerRelation = 'relay'
        ORDER BY createdAt DESC, workerId DESC LIMIT 1
      `[0];
      return row ? viewWorker(row) : null;
    },
    /** The Thread's most recent main-chain (`relay`) worker that actually has a surviving branch — the relay
     *  base when the latest leg ran readonly or never started (issue #8, spec §5.3). `target`
     *  filters out same-machine/different-repo rows: relaying repo-A's branch name into repo-B's
     *  clone would just fail the start (PR #54 review finding 3); cross-machine rows stay — the
     *  branch may exist there after a push+fetch, and the dispatch flags `crossMachine`. */
    latestBranchOnThread(threadId: string, target?: { deviceId: string; repoId: string | null }): WorkerRow | null {
      const rows = target
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_worker WHERE threadId = ${threadId} AND workerRelation = 'relay' AND branch IS NOT NULL
              AND NOT (deviceId = ${target.deviceId} AND repoId IS NOT NULL AND ${target.repoId} IS NOT NULL AND repoId != ${target.repoId})
            ORDER BY createdAt DESC, workerId DESC
          `
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_worker WHERE threadId = ${threadId} AND workerRelation = 'relay' AND branch IS NOT NULL
            ORDER BY createdAt DESC, workerId DESC
          `;
      return rows.map(viewWorker).find(hasSurvivingBranch) ?? null;
    },
    /** The worker a new relay session continues FROM (issue #8): the previous leg. Same
     *  machine must also mean same repo — continuing a thread into another repository of
     *  one machine silently relays the wrong repo's branch, so such a worker yields null
     *  and the session starts fresh. */
    relaySource(threadId: string, target: { deviceId: string; repoId: string | null }): WorkerRow | null {
      const previous = workers.latestOnThread(threadId);
      if (!previous) return null;
      if (previous.deviceId === target.deviceId && previous.repoId !== null && target.repoId !== null && previous.repoId !== target.repoId) {
        return null;
      }
      return previous;
    },
    reportsForWorker(workerId: string): ReportRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_report WHERE workerId = ${workerId} ORDER BY seq
      `.map(viewReport);
    },
    reportBySeq(workerId: string, seq: number): ReportRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_report WHERE workerId = ${workerId} AND seq = ${seq}
      `[0];
      return row ? viewReport(row) : null;
    },
    byCommand(cmdId: string): WorkerRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_worker WHERE cmdId = ${cmdId}`[0];
      return row ? viewWorker(row) : null;
    },
    /** Backfills the start_worker cmdId once the command exists (registration precedes it). */
    setCmdId(workerId: string, cmdId: string): void {
      sql`UPDATE sh_worker SET cmdId = ${cmdId}, updatedAt = ${now()} WHERE workerId = ${workerId}`;
    },
    setModelRequest(workerId: string, requestedModel: string | null, modelSource: NonNullable<WorkerRow['modelSource']>): void {
      sql`UPDATE sh_worker SET requestedModel = ${requestedModel}, modelSource = ${modelSource}, updatedAt = ${now()} WHERE workerId = ${workerId}`;
    },

    /**
     * Reconciles this device's workers against the hello.workers snapshot (issue #12,
     * connector-pi.md §9.1 step 4 / protocol §6.1): the backstop for states the event stream
     * never delivered (events lost beyond the connector's retention, or never emitted).
     *
     * Gated per worker on `lastSeq <= processedUpTo`: while events are still in flight the
     * stream is authoritative and reconciliation must not write under it. Transitions land
     * on the timeline but NEVER push — lost/resumed are facts, not interruptions of the
     * user's day (spec §9: “lost contact, not failed”). Idempotent by construction: once the
     * ledger matches the snapshot, later hellos take no branch.
     */
    reconcileFromSnapshot(deviceId: string, snapshots: HelloMessage["workers"]): void {
      const rows = sql<Record<string, unknown>>`
        SELECT * FROM sh_worker WHERE deviceId = ${deviceId}
      `.map(viewWorker);
      for (const worker of rows) {
        if (isSupersededOutcome(worker.lastOutcome) || takeovers.current(worker.threadId)?.workerId === worker.workerId) continue;
        const snap = snapshots.find((s) => s.workerId === worker.workerId);
        if (!snap) continue; // not this deployment's business (pruned / other device)
        if (typeof snap.hasWorktree === "boolean") {
          if (snap.hasWorktree) {
            if (worker.worktreeStatus !== "active" && worker.worktreeStatus !== "cleaning") {
              sql`UPDATE sh_worker SET worktreeStatus = 'active', updatedAt = ${now()} WHERE workerId = ${worker.workerId}`;
            }
          } else if (
            worker.worktreeStatus === "active" ||
            worker.worktreeStatus === "cleaning" ||
            worker.worktreeStatus === "cleanup_blocked"
          ) {
            const nextStatus: WorktreeStatus =
              worker.branch !== null || worker.worktreeStatus === "cleaning" ? "cleaned" : "none";
            sql`UPDATE sh_worker SET worktreeStatus = ${nextStatus}, updatedAt = ${now()} WHERE workerId = ${worker.workerId}`;
          }
        }
        const processed =
          sql<{ processedUpTo: number }>`SELECT processedUpTo FROM worker_ack WHERE workerId = ${worker.workerId}`[0]
            ?.processedUpTo ?? 0;
        if (snap.lastSeq > processed) {
          // The event stream is still telling the story — but if this worker was reaped by
          // the DO while its machine was offline, park the snapshot's verdict: once the
          // stream catches up (resolveReapPending), the verdict applies without waiting for
          // another hello that may never come (issue #13 review finding 2).
          if (worker.state === "lost" && worker.lastOutcome === "reaped") {
            sql`
              INSERT OR REPLACE INTO sh_reap_pending (workerId, threadId, snapState, lastSeq, createdAt)
              VALUES (${worker.workerId}, ${worker.threadId}, ${snap.state}, ${snap.lastSeq}, ${now()})
            `;
          }
          continue;
        }
        if (snap.state === 'broken' && worker.state !== 'broken') {
          recordBrokenQuestion(worker, `q_broken_${worker.workerId}_${processed}`, '自动恢复未成功（连接器对账），需要你决定下一步。');
        }
        // Back online (issue #14): the connector's snapshot re-states this worker's truth —
        // the DO-side unreachable mark from the drop must not outlive the reconnection.
        sql`UPDATE sh_worker SET unreachable = 0 WHERE workerId = ${worker.workerId}`;
        const ledgerActive = (ACTIVE_WORKER_STATES as readonly string[]).includes(worker.state);
        const snapActive = (ACTIVE_WORKER_STATES as readonly string[]).includes(snap.state);
        if (ledgerActive && !snapActive) {
          sql`UPDATE sh_worker SET state = ${snap.state}, updatedAt = ${now()} WHERE workerId = ${worker.workerId}`;
          emitWorkerStateChange(worker, worker.state, snap.state, { reconciled: true }, `Worker ${worker.workerId} reconciled -> ${snap.state}`);
          timeline.add(
            worker.threadId,
            snap.state === "lost" ? "lost" : "note",
            snap.state === "lost"
              ? "失去联系（连接器重启后对账）"
              : snap.state === "broken"
                ? "自动恢复未成功（连接器对账）"
                : "运行已结束（连接器重启后对账）",
            { workerId: worker.workerId, reconciled: true },
          );
          recomputeThreadState(worker.threadId);
        } else if (worker.state === "lost" && snapActive) {
          sql`
            UPDATE sh_worker SET state = ${snap.state},
                                lastOutcome = CASE WHEN lastOutcome = 'reaped' THEN NULL ELSE lastOutcome END,
                                updatedAt = ${now()}
            WHERE workerId = ${worker.workerId}
          `;
          emitWorkerStateChange(worker, worker.state, snap.state, { reconciled: true }, `Worker ${worker.workerId} reconciled -> ${snap.state}`);
          timeline.add(worker.threadId, "resumed", "已恢复运行（连接器重启后对账）", {
            workerId: worker.workerId,
            reconciled: true,
          });
          recomputeThreadState(worker.threadId);
        } else if (worker.state === "lost" && (snap.state === "broken" || snap.state === "idle")) {
          sql`UPDATE sh_worker SET state = ${snap.state}, updatedAt = ${now()} WHERE workerId = ${worker.workerId}`;
          emitWorkerStateChange(worker, worker.state, snap.state, { reconciled: true }, `Worker ${worker.workerId} reconciled -> ${snap.state}`);
          timeline.add(
            worker.threadId,
            "note",
            snap.state === "broken" ? "自动恢复未成功（对账），需要你决定下一步" : "运行已结束（对账）",
            { workerId: worker.workerId, reconciled: true },
          );
          recomputeThreadState(worker.threadId);
        }
      }
    },

    /**
     * A resume dispatch in flight (issue #8): the ledger flips an idle worker to `starting`
     * when the continuation reuses its session, so the Thread reads running-shaped right
     * away. `lost` stays lost — the connector's §9.2 resume owns that state, and the
     * pending send queues behind it.
     */
    markResumePending(workerId: string, cmdId: string): void {
      tx(() => {
        const before = workers.get(workerId);
        sql`
          UPDATE sh_worker SET state = CASE WHEN state = 'idle' THEN 'starting' ELSE state END,
                              cmdId = ${cmdId}, lastEventAt = ${now()}, updatedAt = ${now()}
          WHERE workerId = ${workerId}
        `;
        if (before && before.state === "idle") {
          emitWorkerStateChange(before, "idle", "starting", { cmdId, resumePending: true }, `Worker ${before.workerId} resuming (${before.agent})`);
        }
      });
    },

    /**
     * A still-queued resume was withdrawn (the user cancelled, issue #8): revert the
     * resume-pending `starting` back to `idle` silently — the user's own click, nothing to
     * report. Same cmdId guard as markResumeFailed.
     */
    markResumeCancelled(workerId: string, cmdId: string): boolean {
      return tx(() => {
        const worker = workers.get(workerId);
        if (!worker || worker.cmdId !== cmdId || worker.state !== "starting") return false;
        sql`UPDATE sh_worker SET state = 'idle', updatedAt = ${now()} WHERE workerId = ${workerId}`;
        emitWorkerStateChange(worker, "starting", "idle", { cmdId, cancelled: true }, `Worker ${worker.workerId} resume cancelled`);
        timeline.add(worker.threadId, "note", "用户取消：接续指令在送出前撤回，原会话未受影响", { workerId, cmdId });
        recomputeThreadState(worker.threadId);
        return true;
      });
    },

    /**
     * The resume send failed at the connector (rejected / failed cmd_result / sweep, issue
     * 8): a resume-pending `starting` worker reverts to `idle` — the session itself is intact
     * — and the failure is surfaced. A resume sent into a still-`running` worker (intent
     * "after") cannot revert the state (the run goes on); the undelivered task is still
     * recorded on the timeline and pushed to the user — the promise "会汇报" must not
     * silently evaporate (PR #54 review finding 8). Idempotent on the cmdId; only the
     * command that the worker row still points at may settle it.
     */
    markResumeFailed(workerId: string, cmdId: string, reason: string): boolean {
      return tx(() => {
        const worker = workers.get(workerId);
        if (!worker || worker.cmdId !== cmdId) return false;
        if (reason.includes("account_missing")) {
          if (worker.state !== "starting" && worker.state !== "running" && worker.state !== "recovering") {
            return false;
          }
          sql`
            UPDATE sh_worker SET state = 'broken', lastOutcome = 'account_missing', updatedAt = ${now()}
            WHERE workerId = ${workerId}
          `;
          emitWorkerStateChange(worker, worker.state, "broken", { cmdId, lastOutcome: "account_missing" }, `Worker ${worker.workerId} broken (account_missing)`);
          timeline.add(
            worker.threadId,
            "note",
            `接续原会话被拒绝（绑定账号槽位缺失或已停用，未回落至 default）：${reason}`,
            { workerId, cmdId, code: "account_missing" },
          );
          sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
          notifications.queue(`resume_failed:${cmdId}`, "failure_push", worker.threadId, workerId);
          recomputeThreadState(worker.threadId);
          return true;
        }
        if (worker.state === "starting") {
          const lastOutcome = cmdId.startsWith("cooldown_resume:") && worker.lastOutcome === "error:rate_limited"
            ? worker.lastOutcome : `resume_failed:${reason}`;
          sql`
            UPDATE sh_worker SET state = 'idle', lastOutcome = ${lastOutcome}, updatedAt = ${now()}
            WHERE workerId = ${workerId}
          `;
          emitWorkerStateChange(worker, "starting", "idle", { cmdId, lastOutcome }, `Worker ${worker.workerId} resume failed`);
          timeline.add(worker.threadId, "note", `接续原会话失败（${reason}）；原会话未受影响，重新派发即可`, {
            workerId,
            cmdId,
          });
          sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
          notifications.queue(`resume_failed:${cmdId}`, "failure_push", worker.threadId, workerId);
          recomputeThreadState(worker.threadId);
          return true;
        }
        if (worker.state === "running" || worker.state === "recovering") {
          // The current run is unaffected; only the queued-in task was lost. State stays; the
          // outcome marker routes the deterministic failure card (and the next report/settled
          // overwrites it).
          sql`UPDATE sh_worker SET lastOutcome = ${`resume_failed:${reason}`}, updatedAt = ${now()} WHERE workerId = ${workerId}`;
          timeline.add(worker.threadId, "note", `接续指令未送达（${reason}）；当前运行不受影响，但新任务没有交给它`, {
            workerId,
            cmdId,
          });
          sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
          notifications.queue(`resume_failed:${cmdId}`, "failure_push", worker.threadId, workerId);
          recomputeThreadState(worker.threadId);
          return true;
        }
        return false;
      });
    },

    /**
     * A start_worker the connector rejected or that failed (cmd_ack rejected / cmd_result
     * ok:false). Marks the worker broken, records it on the timeline, and queues a failure
     * push — deterministic, idempotent (duplicate cmd_results re-settle the same command).
     * `cmdId` may be null when the command row never came to exist (enqueue threw): the
     * dedupe key then falls back to the workerId.
     */
    markStartFailed(workerId: string, cmdId: string | null, reason: string): boolean {
      return tx(() => {
        const worker = workers.get(workerId);
        if (!worker || worker.state === "broken") return false;
        if (worker.workerRelation==="sibling") {
          const ticket=consults.forWorker(workerId);
          if (ticket) {
            consults.cancel(ticket.requestId);
            sql`UPDATE sh_worker SET state='idle',lastOutcome='cancelled' WHERE workerId=${workerId}`;
            recomputeThreadState(worker.threadId);
            return true;
          }
        }
        // Issue #14: a start that dies while an offline ask was open settles the ask too —
        // the offer row must not sit `offered`/`waiting` on top of a broken worker, and the
        // `offline:` question would otherwise pin the Thread in waiting_you forever.
        const askCmdId = cmdId ?? worker.cmdId;
        if (askCmdId !== null && offlineDispatches.transition(askCmdId, "offered", "cancelled")) {
          questions.close(`offline:${askCmdId}`, "派发未能开始");
        }
        if (askCmdId !== null && offlineDispatches.transition(askCmdId, "waiting", "cancelled")) {
          questions.close(`offline:${askCmdId}`, "派发未能开始");
        }
        sql`
          UPDATE sh_worker SET state = 'broken', lastOutcome = ${`start_failed:${reason}`}, updatedAt = ${now()}
          WHERE workerId = ${workerId}
        `;
        emitWorkerStateChange(worker, worker.state, "broken", { cmdId, lastOutcome: `start_failed:${reason}` }, `Worker ${worker.workerId} start failed (${reason})`);
        timeline.add(worker.threadId, "note", `派发失败（${reason}）`, { workerId, cmdId });
        sql`UPDATE sh_thread SET unread = 1, lastActivityAt = ${now()} WHERE threadId = ${worker.threadId}`;
        recordBrokenQuestion(worker, `q_start_${cmdId ?? workerId}`, `派发失败：${reason}。需要你决定下一步。`);
        recomputeThreadState(worker.threadId);
        return true;
      });
    },

    /**
     * Active workers silent for at least `silentMs` (silence counts from lastEventAt, or
     * createdAt when no event ever arrived), with their machine's online flag — the shared
     * query of the DO-side stall alarm (§8.4) and the reap sweep (spike-conclusions §2).
     */
    silentSince(silentMs: number): SilentWorker[] {
      const cutoff = now() - silentMs;
      return sql<Record<string, unknown>>`
        SELECT w.*, CASE WHEN m.online = 1 THEN 1 ELSE 0 END AS machineOnline,
               COALESCE(m.lastSeen, 0) AS machineLastSeen
        FROM sh_worker w LEFT JOIN sh_machine m ON m.deviceId = w.deviceId
        WHERE w.state IN ('queued', 'starting', 'running', 'recovering')
          AND COALESCE(w.lastEventAt, w.createdAt) <= ${cutoff}
        ORDER BY w.workerId
      `.map((r) => ({ ...viewWorker(r), machineOnline: r.machineOnline === 1, machineLastSeen: Number(r.machineLastSeen ?? 0) }));
    },

    /**
     * The §8.4 stall alarm firing for one worker: one timeline entry and one stall_notice
     * intent — "a given stall notifies only once". The dedupe key carries lastEventAt, so the
     * next event (which rewrites that timestamp) arms a fresh stall naturally. Idempotent.
     */
    notifyStall(workerId: string, silentMs: number): boolean {
      const worker = workers.get(workerId);
      if (!worker || !(ACTIVE_WORKER_STATES as readonly string[]).includes(worker.state)) return false;
      const dedupeKey = `stall:${workerId}:${worker.lastEventAt ?? 0}`;
      if (notifications.seen(dedupeKey)) return false;
      return tx(() => {
        if (notifications.seen(dedupeKey)) return false; // re-check inside the transaction
        const minutes = Math.max(1, Math.round(silentMs / 60_000));
        timeline.add(worker.threadId, "stall", `worker 已经 ${minutes} 分钟没有任何动静`, { workerId, silentMs });
        sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
        notifications.queue(dedupeKey, "stall_notice", worker.threadId, workerId);
        return true;
      });
    },

    /**
     * The reap sweep's verdict (issue #13): a worker wedged in an active state — its machine
     * offline, or online but long silent — becomes `lost` so the Thread stops pretending to
     * be running. Timeline only, never a push (spec §9: lost contact, not failed). Idempotent;
     * when the machine returns, hello.workers reconciliation decides resumed vs ended.
     */
    reapWorker(workerId: string, online: boolean): boolean {
      const worker = workers.get(workerId);
      if (!worker || !(ACTIVE_WORKER_STATES as readonly string[]).includes(worker.state)) return false;
      return tx(() => {
        sql`UPDATE sh_worker SET state = 'lost', lastOutcome = 'reaped', updatedAt = ${now()} WHERE workerId = ${workerId}`;
        emitWorkerStateChange(worker, worker.state, "lost", { lastOutcome: "reaped", online }, `Worker ${worker.workerId} reaped (lost)`);
        timeline.add(
          worker.threadId,
          "lost",
          online ? "机器在线但 worker 长时间无事件，视为失联（DO 兜底回收）" : "机器离线超过 10 分钟，worker 视为失联（DO 兜底回收）",
          { workerId, reaped: true },
        );
        recomputeThreadState(worker.threadId);
        return true;
      });
    },

    /**
     * Applies deferred hello-workers verdicts whose event stream has caught up (see
     * reconcileFromSnapshot's gated branch). A `lost`+`reaped` worker whose parked snapshot
     * is active resumes; one whose snapshot says the run ended accepts that verdict. Ordered
     * by seq only — never by connector timestamps, which may skew. Idempotent.
     */
    resolveReapPending(): number {
      let resolved = 0;
      for (const pending of sql<{ workerId: string; threadId: string; snapState: string; lastSeq: number }>`
        SELECT workerId, threadId, snapState, lastSeq FROM sh_reap_pending
      `) {
        const processed =
          sql<{ processedUpTo: number }>`SELECT processedUpTo FROM worker_ack WHERE workerId = ${pending.workerId}`[0]
            ?.processedUpTo ?? 0;
        if (pending.lastSeq > processed) continue; // still gated
        const worker = workers.get(pending.workerId);
        // One verdict, one transaction (PR #46 review finding 3): the delete and the state
        // writes commit together — a crash between them would lose the parked verdict and
        // leave the worker lost+reaped with nothing left to resolve it.
        tx(() => {
          sql`DELETE FROM sh_reap_pending WHERE workerId = ${pending.workerId}`;
          resolved += 1;
          if (!worker || worker.state !== "lost" || worker.lastOutcome !== "reaped") return; // the story moved on
          const snapActive = (ACTIVE_WORKER_STATES as readonly string[]).includes(pending.snapState);
          if (snapActive) {
            sql`
              UPDATE sh_worker SET state = 'running', lastOutcome = NULL, updatedAt = ${now()}
              WHERE workerId = ${pending.workerId}
            `;
            emitWorkerStateChange(worker, "lost", "running", { reconciled: true }, `Worker ${worker.workerId} resumed (reap reconciled)`);
            timeline.add(pending.threadId, "resumed", "已恢复运行（回收后按连接器快照对账）", {
              workerId: pending.workerId,
              reconciled: true,
            });
          } else {
            // The connector says the run ended while it was unreachable: take its word for it.
            sql`
              UPDATE sh_worker SET state = ${pending.snapState}, updatedAt = ${now()}
              WHERE workerId = ${pending.workerId}
            `;
            emitWorkerStateChange(worker, "lost", pending.snapState, { reconciled: true }, `Worker ${worker.workerId} reconciled -> ${pending.snapState}`);
            timeline.add(pending.threadId, "note", `对账：连接器报告运行已结束（${pending.snapState}）`, {
              workerId: pending.workerId,
              reconciled: true,
            });
          }
          if (pending.snapState === 'broken') {
            recordBrokenQuestion(worker, `q_broken_${worker.workerId}_${processed}`, '自动恢复未成功（回收后对账），需要你决定下一步。');
          }
          recomputeThreadState(pending.threadId);
        });
      }
      return resolved;
    },

    /**
     * A start_worker the user withdrew (the dispatcher's `expired` — its only writer) ends
     * its still-`starting` worker quietly — timeline only, no push: the user already knows
     * they cancelled. Opens the Thread for a fresh dispatch instead of wedging it behind a
     * worker that will never run. (notAfter queue timeouts are `failed/not_after` and route
     * through markStartFailed with a push — the owner did NOT ask for that one.)
     */
    settleWithdrawnStart(workerId: string): boolean {
      return tx(() => {
        const worker = workers.get(workerId);
        // ADR-0021 review MF-8: allow withdrawing both `starting` and pre-delivery drain-held
        // `queued` workers (`sessionId === null`) so user stop/cancel never wedges the thread.
        if (!worker || (worker.state !== "starting" && !(worker.state === "queued" && worker.sessionId === null))) {
          return false;
        }
        sql`UPDATE sh_worker SET state = 'idle', lastOutcome = 'cancelled', worktreeStatus = 'none', updatedAt = ${now()} WHERE workerId = ${workerId}`;
        emitWorkerStateChange(worker, worker.state, "idle", { lastOutcome: "cancelled", withdrawn: true }, `Worker ${worker.workerId} start withdrawn`);
        timeline.add(worker.threadId, "note", "派发命令已撤回，worker 未启动", { workerId, withdrawn: true });
        recomputeThreadState(worker.threadId);
        return true;
      });
    },

    /**
     * ADR-0013 §3.4 (Solution A): counts active non-committee sibling workers on `threadId`
     * (advisor consults + readonly probes), excluding members of running `sh_committee_run` rows
     * so an active committee never starves in-thread advisor second-opinions.
     */
    activeAdvisorSiblings(threadId: string): number {
      const committeeMembers = new Set<string>();
      // Exclude both `running` and `cancelled` committee members so stopping a 3–4 member committee
      // never momentarily starves advisor_consult while cancelled members finish shutting down.
      const threadCommittees = sql<{ memberWorkerIdsJson: string }>`
        SELECT memberWorkerIdsJson FROM sh_committee_run
        WHERE threadId = ${threadId} AND status IN ('running', 'cancelled')
      `;
      for (const row of threadCommittees) {
        try {
          const parsed = JSON.parse(row.memberWorkerIdsJson);
          if (Array.isArray(parsed)) {
            for (const wid of parsed) {
              if (typeof wid === "string") committeeMembers.add(wid);
            }
          }
        } catch {
          // ignore malformed legacy json
        }
      }
      const rows = sql<{ workerId: string }>`
        SELECT workerId FROM sh_worker
        WHERE threadId = ${threadId} AND workerRelation = 'sibling'
          AND state IN ('queued', 'starting', 'running', 'recovering')
      `;
      let count = 0;
      for (const row of rows) {
        if (!committeeMembers.has(row.workerId)) count += 1;
      }
      return count;
    },

    /**
     * ADR-0013 §4.3: counts non-terminal or gate-held workers across all Threads currently
     * owned by `roleId` (`queued | starting | running | recovering` or gate `pending_review | repairing`).
     * Excludes internal `sh_gate_review` verifier workers whose builder already holds the logical slot
     * via `gateStatus IN ('pending_review', 'repairing')` so `maxConcurrentWorkers=1` never deadlocks.
     */
    activeCountForRole(roleId: string): number {
      return sql<{ n: number }>`
        SELECT COUNT(*) AS n
        FROM sh_worker w
        JOIN sh_thread t ON t.threadId = w.threadId
        WHERE t.ownerRoleId = ${roleId}
          AND (
            w.state IN ('queued', 'starting', 'running', 'recovering')
            OR w.gateStatus IN ('pending_review', 'repairing')
          )
          AND NOT EXISTS (
            SELECT 1 FROM sh_gate_review gr
            WHERE gr.verifierWorkerId = w.workerId
          )
      `[0]!.n;
    },
    /** Returns the managed role skill version refs injected when `workerId` started (M1 / SOL-M5). */
    appliedSkillRefs(threadId: string, workerId: string): Array<{ slug: string; sha256: string }> {
      const rows = sql<{ refs: string | null }>`
        SELECT refs FROM sh_timeline
        WHERE threadId = ${threadId} AND kind = 'dispatch' AND refs IS NOT NULL
        ORDER BY id ASC
      `;
      for (const row of rows) {
        if (!row.refs || !row.refs.includes(workerId)) continue;
        try {
          const parsed = JSON.parse(row.refs) as { workerId?: unknown; skills?: unknown };
          if (parsed.workerId !== workerId) continue;
          // Resume dispatch rows omit `skills`; only the initial startNewSession row records applied skills.
          if (!Array.isArray(parsed.skills)) continue;
          return parsed.skills.filter(
            (s): s is { slug: string; sha256: string } =>
              s !== null &&
              typeof s === "object" &&
              typeof (s as { slug?: unknown }).slug === "string" &&
              typeof (s as { sha256?: unknown }).sha256 === "string",
          );
        } catch {
          // ignore malformed legacy refs
        }
      }
      return [];
    },
    recordEventGap(workerId: string, gap: WorkerEventGap): void {
      sql`UPDATE sh_worker SET lastEventGapJson = ${JSON.stringify(gap)}, updatedAt = ${now()} WHERE workerId = ${workerId}`;
    },
    clearEventGap(workerId: string): void {
      sql`UPDATE sh_worker SET lastEventGapJson = NULL, updatedAt = ${now()} WHERE workerId = ${workerId}`;
    },
  };

  const reports = {
    latestForWorker(workerId: string): ReportRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_report WHERE workerId = ${workerId} ORDER BY seq DESC LIMIT 1
      `[0];
      return row ? viewReport(row) : null;
    },
    /** The Thread's reports, oldest first (receivedAt then arrival order — a same-ms burst
     *  stays in the order the connector sent it). Raw material for handoff briefs (§2.6). */
    listByThread(threadId: string): ReportRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_report WHERE threadId = ${threadId} ORDER BY receivedAt, rowid
      `.map(viewReport);
    },
    /** Recent worker reports across all Threads for a repository (newest first), used for
     *  cross-session recurring pattern detection in skill triage. */
    recentByRepo(repoId: string, limit = 12): RepoSessionReportRow[] {
      const bounded = Math.max(1, Math.min(30, Math.trunc(limit)));
      return sql<Record<string, unknown>>`
        SELECT r.*, w.deviceId, w.repoId, w.agent, w.lastOutcome
        FROM sh_report r
        JOIN sh_worker w ON w.workerId = r.workerId
        WHERE w.repoId = ${repoId}
          AND COALESCE(w.workerRelation, 'relay') = 'relay'
        ORDER BY r.receivedAt DESC, r.rowid DESC
        LIMIT ${bounded}
      `.map((row) => ({
        ...viewReport(row),
        deviceId: String(row.deviceId),
        repoId: String(row.repoId),
        agent: String(row.agent),
        lastOutcome: (row.lastOutcome as string | null) ?? null,
        receivedAt: Number(row.receivedAt ?? 0),
      }));
    },
  };

  // ---- handoff briefs (steward.md §2.6, issue #8) -------------------------------------------------

  const handoff = {
    /**
     * Assembles the deterministic brief for a new session on a Thread (§2.6): goal,
     * current state, deduped decisions with their source worker, the latest leftovers, and
     * git pointers — pointers, not content. The steward adds only the task at hand
     * afterwards (handoff.renderHandoffBrief leaves the section open for exactly that).
     *
     * `fromWorker` names the leg to continue from; it defaults to the Thread's latest
     * `relay` worker (`sibling` probes never override main-chain relay state, ADR-0008).
     * Pointers fall back to the Thread's latest reported git facts when that leg
     * reported none (connector-pi.md §7.2: facts come from git, never the model).
     */
    build(threadId: string, fromWorker?: string): HandoffBrief | null {
      const thread = threads.get(threadId);
      if (!thread) return null;
      const all = workers.listByThread(threadId);
      if (all.length === 0) return null;
      const relayWorkers = all.filter((w) => (w.workerRelation ?? "relay") === "relay");
      const named = fromWorker !== undefined ? all.find((w) => w.workerId === fromWorker) : undefined;
      const fromWorkerRow = named ?? relayWorkers.at(-1);
      if (!fromWorkerRow) return null;
      const allReports = reports.listByThread(threadId);
      const relayWorkerIds = new Set(relayWorkers.map((w) => w.workerId));
      const threadReports =
        (fromWorkerRow.workerRelation ?? "relay") === "relay"
          ? allReports.filter((r) => relayWorkerIds.has(r.workerId))
          : allReports;
      const latestGit = threadReports.filter((r): r is ReportRow & { git: GitFacts } => r.git !== null).at(-1) ?? null;
      // A readonly from-leg has no branch of its own: its predecessor's pointers carry the
      // relay (finding 4) — same resolution the dispatcher uses for the base.
      const pointerWorker = fromWorkerRow.branch ? fromWorkerRow : workers.latestBranchOnThread(threadId);
      return assembleBrief({
        constraints: continuation.hard("thread",threadId).text,
        threadId,
        goal: thread.goal ?? thread.title,
        state: thread.summary,
        fromWorker: fromWorkerRow,
        ...(pointerWorker ? { pointerWorker } : {}),
        reports: threadReports,
        latestGit,
      });
    },
  };


  const proposals = {
    get(id: string): ProposalRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_proposal WHERE id = ${id}`[0];
      return row ? viewProposal(row) : null;
    },
    byDedupeKey(dedupeKey: string): ProposalRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_proposal WHERE dedupeKey = ${dedupeKey}`[0];
      return row ? viewProposal(row) : null;
    },
    list(): ProposalRow[] {
      return sql<Record<string, unknown>>`SELECT * FROM sh_proposal ORDER BY createdAt, id`.map(viewProposal);
    },
    listByThread(threadId: string): ProposalRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_proposal WHERE threadId = ${threadId} ORDER BY createdAt, id
      `.map(viewProposal);
    },
    listByWorker(workerId: string): ProposalRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_proposal WHERE workerId = ${workerId} ORDER BY createdAt, id
      `.map(viewProposal);
    },
    pendingDispatch(): ProposalRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_proposal WHERE status IN ('auto_approved', 'approved') ORDER BY createdAt, id
      `.map(viewProposal);
    },
    markDispatched(id: string, cmdId: string): boolean {
      sql`UPDATE sh_proposal SET status = 'dispatched', cmdId = ${cmdId} WHERE id = ${id} AND status IN ('auto_approved', 'approved')`;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },
    /** Withdraws an unstarted sibling proposal when its spawned worker is cancelled pre-flight. */
    markWithdrawnBySpawnedWorker(spawnedWorkerId: string, actor = 'user:worker_stop'): boolean {
      sql`
        UPDATE sh_proposal
        SET status = 'declined', decidedBy = ${actor}, decidedAt = ${now()}
        WHERE spawnedWorkerId = ${spawnedWorkerId} AND status IN ('auto_approved', 'approved', 'dispatched')
      `;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },
    /** Cancels all still-open cross-machine probe confirmation cards on a Thread. */
    cancelOpenForThread(threadId: string, reason: string, actor = 'user:thread_stop'): string[] {
      return tx(() => {
        const tsNow = now();
        const open = sql<Record<string, unknown>>`
          SELECT * FROM sh_proposal
          WHERE threadId = ${threadId} AND status = 'pending_owner' AND (expiresAt IS NULL OR expiresAt > ${tsNow})
          ORDER BY createdAt, id
        `.map(viewProposal);
        if (open.length === 0) return [];
        for (const p of open) {
          sql`
            UPDATE sh_proposal
            SET status = 'declined', decidedBy = ${actor}, decidedAt = ${tsNow}
            WHERE id = ${p.id} AND status = 'pending_owner'
          `;
          questions.close(p.id, reason);
        }
        recomputeThreadState(threadId);
        return open.map((p) => p.id);
      });
    },
    expireDue(nowMs: number = now()): number {
      return tx(() => {
        const due = sql<Record<string, unknown>>`
          SELECT * FROM sh_proposal
          WHERE status = 'pending_owner' AND expiresAt IS NOT NULL AND expiresAt <= ${nowMs}
          ORDER BY createdAt, id
        `.map(viewProposal);
        for (const p of due) {
          sql`
            UPDATE sh_proposal
            SET status = 'expired', decidedBy = 'ttl_expired', decidedAt = ${nowMs}
            WHERE id = ${p.id} AND status = 'pending_owner'
          `;
          questions.close(p.id, "跨机只读探针确认已过期");
          timeline.add(p.threadId, "note", `跨机只读探针确认已过期（${p.targetRepoRef}）`, {
            proposalId: p.id,
            proposalKey: p.proposalKey,
            workerId: p.workerId,
          });
          recomputeThreadState(p.threadId);
        }
        return due.length;
      });
    },
    decide(id: string, approve: boolean, ownerRef: string): ProposalDecisionOutcome {
      if (!ownerRef.startsWith("user:")) throw new Error("owner_action_required");
      return tx(() => {
        const current = proposals.get(id);
        if (!current) return { status: "not_found", appliedNow: false, proposal: null };
        const tsNow = now();
        if (current.status === "declined") {
          return { status: "declined", appliedNow: false, proposal: current };
        }
        if (current.status === "expired") {
          return { status: "expired", appliedNow: false, proposal: current };
        }
        if (current.status !== "pending_owner") {
          return { status: "already_decided", appliedNow: false, proposal: current };
        }
        if ((current.expiresAt !== null && current.expiresAt <= tsNow) || questions.get(id)?.status !== "open") {
          sql`
            UPDATE sh_proposal
            SET status = 'expired', decidedBy = 'ttl_expired', decidedAt = ${tsNow}
            WHERE id = ${id}
          `;
          questions.close(id, "跨机只读探针确认已过期");
          timeline.add(current.threadId, "note", `跨机只读探针确认已过期（${current.targetRepoRef}）`, {
            proposalId: id,
            proposalKey: current.proposalKey,
            workerId: current.workerId,
          });
          recomputeThreadState(current.threadId);
          return { status: "expired", appliedNow: true, proposal: proposals.get(id)! };
        }
        if (!approve) {
          sql`
            UPDATE sh_proposal
            SET status = 'declined', decidedBy = ${ownerRef}, decidedAt = ${tsNow}
            WHERE id = ${id}
          `;
          questions.close(id, "暂不探测");
          timeline.add(current.threadId, "answer", `拒绝跨机只读探针（${current.targetRepoRef}）`, {
            proposalId: id,
            proposalKey: current.proposalKey,
            workerId: current.workerId,
          });
          recomputeThreadState(current.threadId);
          return { status: "declined", appliedNow: true, proposal: proposals.get(id)! };
        }

        const rejectLive = (rejectCode: ProposalRejectCode, noteText: string): ProposalDecisionOutcome => {
          sql`
            UPDATE sh_proposal
            SET status = 'rejected', rejectCode = ${rejectCode}, decidedBy = ${ownerRef}, decidedAt = ${tsNow}
            WHERE id = ${id}
          `;
          questions.close(id, noteText);
          timeline.add(current.threadId, "note", noteText, {
            proposalId: id,
            proposalKey: current.proposalKey,
            workerId: current.workerId,
            rejectCode,
          });
          if (threads.get(current.threadId)) recomputeThreadState(current.threadId);
          return { status: "rejected", appliedNow: true, rejectCode, proposal: proposals.get(id)! };
        };

        const thread = threads.get(current.threadId);
        if (!thread || thread.archived || thread.archiving) {
          return rejectLive(
            "thread_archived",
            thread?.archiving
              ? "批准跨机只读探针失败（thread_archiving）：所属 Thread 正在归档清理中"
              : "批准跨机只读探针失败（thread_archived）：所属 Thread 已归档或不存在",
          );
        }
        const machine = current.targetDeviceId ? machines.get(current.targetDeviceId) : null;
        if (!machine || !machine.online) {
          return rejectLive(
            "machine_offline",
            `批准跨机只读探针失败（machine_offline）：目标机器已离线（${current.targetRepoRef}）`,
          );
        }
        const repoSummary =
          current.targetRepoId && current.targetDeviceId
            ? repos.get(current.targetRepoId, current.targetDeviceId)
            : null;
        if (!repoSummary) {
          return rejectLive(
            "repo_not_found",
            `批准跨机只读探针失败（repo_not_found）：目标仓库已不在该机器登记（${current.targetRepoRef}）`,
          );
        }
        const agent = current.selectedAgent;
        if (!agent || !machine.agents.includes(agent) || machine.agentCapabilities?.[agent]?.readonly !== true) {
          return rejectLive(
            "no_readonly_agent",
            `批准跨机只读探针失败（no_readonly_agent）：目标机器 ${machine.name} 的只读代理能力已变化`,
          );
        }
        const activeThreadSiblings = workers.activeAdvisorSiblings(current.threadId);
        if (activeThreadSiblings >= MAX_IN_FLIGHT_SIBLINGS_PER_THREAD) {
          return rejectLive("quota_exceeded", "批准跨机只读探针失败（quota_exceeded）：当前 Thread 运行中的只读探针已达上限");
        }

        const parent = workers.get(current.workerId);
        const spawnedWorkerId = `w_${ulid()}`;
        const cmdId = `proposal:${id}`;
        workers.register({
          workerId: spawnedWorkerId,
          threadId: current.threadId,
          deviceId: machine.deviceId,
          repoId: repoSummary.repoId,
          agent,
          mode: "readonly",
          cmdId,
          parentWorker: current.workerId,
          workerRelation: "sibling",
          proposalDepth: Math.min(MAX_PROPOSAL_DEPTH, (parent?.proposalDepth ?? 0) + 1),
        });
        sql`
          UPDATE sh_proposal
          SET status = 'approved', spawnedWorkerId = ${spawnedWorkerId}, cmdId = ${cmdId},
              decidedBy = ${ownerRef}, decidedAt = ${tsNow}
          WHERE id = ${id}
        `;
        questions.close(id, "批准只读探针");
        timeline.add(
          current.threadId,
          "dispatch",
          `已批准跨机只读探针 ${spawnedWorkerId}（${agent}@${machine.name}，仓库 ${escapeMarkers(repoSummary.name)}）：${current.reason}`,
          {
            workerId: spawnedWorkerId,
            parentWorker: current.workerId,
            proposalId: id,
            proposalKey: current.proposalKey,
            cmdId,
            repoId: repoSummary.repoId,
            workerRelation: "sibling",
            crossMachine: true,
          },
        );
        recomputeThreadState(current.threadId);
        return {
          status: "approved",
          appliedNow: true,
          proposal: proposals.get(id)!,
          spawnedWorkerId,
          cmdId,
        };
      });
    },
  };

  const questions = {
    openForThread(threadId: string): QuestionRow | null {
      // N10: tie-break by rowid DESC so same-millisecond questions return deterministic newest-first order.
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_question WHERE threadId = ${threadId} AND status = 'open'
        ORDER BY askedAt DESC, rowid DESC LIMIT 1
      `[0];
      return row ? viewQuestion(row) : null;
    },
    /** N10: supersedes any open `q_start_*` card for a worker (e.g. when a gate verifier start failure is owned by the gate card). */
    closeOpenStartForWorker(workerId: string, _reason = "superseded"): number {
      const openRows = sql<{ qid: string; threadId: string | null }>`
        SELECT qid, threadId FROM sh_question
        WHERE workerId = ${workerId} AND status = 'open' AND qid LIKE 'q_start_%'
      `;
      if (openRows.length === 0) return 0;
      sql`
        UPDATE sh_question
        SET status = 'answered', answeredAt = ${now()}
        WHERE workerId = ${workerId} AND status = 'open' AND qid LIKE 'q_start_%'
      `;
      for (const r of openRows) {
        if (r.threadId) recomputeThreadState(r.threadId);
      }
      return openRows.length;
    },
    /** Closes all open questions/pending decision cards attached to a superseded worker (ADR-0016 Decision 1). */
    closeOpenForWorker(workerId: string, _reason = "superseded_by_handoff"): number {
      const openRows = sql<{ qid: string; threadId: string | null }>`
        SELECT qid, threadId FROM sh_question
        WHERE workerId = ${workerId} AND status = 'open'
      `;
      if (openRows.length === 0) return 0;
      const tsNow = now();
      sql`
        UPDATE sh_question
        SET status = 'answered',
            answeredAt = ${tsNow},
            handledAt = COALESCE(handledAt, ${tsNow})
        WHERE workerId = ${workerId} AND status = 'open'
      `;
      const threadsSeen = new Set<string>();
      for (const r of openRows) {
        if (r.threadId && !threadsSeen.has(r.threadId)) {
          threadsSeen.add(r.threadId);
          recomputeThreadState(r.threadId);
        }
      }
      return openRows.length;
    },
    get(qid: string): QuestionRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_question WHERE qid = ${qid}`[0];
      return row ? viewQuestion(row) : null;
    },
    openForWorker(workerId: string): QuestionRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_question WHERE workerId = ${workerId} AND status = 'open' ORDER BY askedAt, qid
      `.map(viewQuestion);
    },
    markHandled(qid: string): void {
      sql`UPDATE sh_question SET handledAt = COALESCE(handledAt, ${now()}) WHERE qid = ${qid}`;
    },
    setOptions(qid: string, options: string[]): void {
      sql`UPDATE sh_question SET options = ${JSON.stringify(options)} WHERE qid = ${qid} AND status = 'open'`;
    },
    /** Atomic timeout → intent. A reset can only replay the same durable intent. */
    queueFallbacks(): void {
      tx(() => {
        for (const q of sql<QuestionRow>`
          SELECT * FROM sh_question WHERE status = 'open' AND handledAt IS NULL AND fallbackDueAt <= ${now()}
        `) {
          if (q.threadId) notifications.queue(`question:${q.qid}`, 'attention_report', q.threadId, q.workerId, q.qid);
          questions.markHandled(q.qid);
        }
      });
    },
    nextFallback(): number | null {
      return sql<{ at: number | null }>`
        SELECT MIN(fallbackDueAt) AS at FROM sh_question WHERE status = 'open' AND handledAt IS NULL
      `[0]?.at ?? null;
    },
    /** Open, unhandled questions — the sweep's working set (§5.3). */
    unhandled(): QuestionRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_question WHERE status = 'open' AND handledAt IS NULL AND fallbackDueAt IS NOT NULL ORDER BY fallbackDueAt, qid
      `.map(viewQuestion);
    },
    /** Test seam: shrink/extend the window of an already-open question (mirrors the reducer). */
    setFallbackWindow(qid: string, ms: number): void {
      const q = questions.get(qid);
      if (!q) return;
      sql`UPDATE sh_question SET fallbackDueAt = ${q.askedAt + ms} WHERE qid = ${qid} AND status = 'open'`;
    },
    /**
     * Issue #28: the daily cap skipped the wake that would have handled this question inside
     * its window. Expire the window NOW and queue the very same §5.3 forward the 90-second
     * timeout would have queued — one deterministic `attention_report`, rendered from the
     * question text verbatim, no model. Used only when the owner has had no card at all for
     * this event (a failure push already reached them, so those are left alone).
     */
    forwardNow(qid: string): boolean {
      const q = questions.get(qid);
      if (!q || q.status !== "open" || q.handledAt !== null || q.threadId === null) return false;
      notifications.queue(`question:${qid}`, "attention_report", q.threadId, q.workerId, qid);
      questions.markHandled(qid);
      return true;
    },
    /** The ask_user button mapping (issue #7): plain options + routing candidates. */
    payload(qid: string): AskCandidates | null {
      const row = sql<{ options: string | null; candidates: string | null }>`
        SELECT options, candidates FROM sh_question WHERE qid = ${qid}
      `[0];
      if (!row) return null;
      return {
        options: jsonOrNull<string[]>(row.options) ?? [],
        candidates: jsonOrNull<AskCandidates["candidates"]>(row.candidates) ?? [],
      };
    },
    /** ask_user's insert (issue #7 / ADR-0015): threadId null for a threadless routing ask. */
    insert(input: {
      qid: string;
      threadId: string | null;
      workerId?: string | null;
      text: string;
      options?: string[];
      candidates?: AskCandidates["candidates"];
      kind?: QuestionRow["kind"];
      fallbackDueAt?: number;
      deferredActionJson?: string | null;
      deferredExpiresAt?: number | null;
    }): void {
      sql`
        INSERT OR IGNORE INTO sh_question (qid, threadId, workerId, text, options, candidates, status, askedAt, kind, fallbackDueAt, deferredActionJson, deferredExpiresAt)
        VALUES (${input.qid}, ${input.threadId}, ${input.workerId ?? null}, ${input.text},
                ${JSON.stringify(input.options ?? [])}, ${JSON.stringify(input.candidates ?? [])}, 'open', ${now()},
                ${input.kind ?? 'steward'}, ${input.fallbackDueAt ?? null}, ${input.deferredActionJson ?? null}, ${input.deferredExpiresAt ?? null})
      `;
      if (input.threadId) recomputeThreadState(input.threadId);
    },
    /** Marks one question answered with what settled it (a click's chosen label). */
    close(qid: string, answer: string): boolean {
      sql`
        UPDATE sh_question SET status = 'answered', answeredAt = ${now()}
        WHERE qid = ${qid} AND status = 'open'
      `;
      const changed = sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
      const row = changed ? questions.get(qid) : null;
      if (row?.threadId) {
        timeline.add(row.threadId, "note", `问题已回答：${answer.slice(0, 120)}`, { qid });
        recomputeThreadState(row.threadId);
      }
      return changed;
    },
    /** A fresh dispatch supersedes what the Thread was waiting on (the user moved on). */
    closeOpen(threadId: string, reason: string): void {
      sql`
        UPDATE sh_question SET status = 'answered', answeredAt = ${now()}
        WHERE threadId = ${threadId} AND status = 'open'
      `;
      if (sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0) {
        timeline.add(threadId, "note", `问题已关闭：${reason}`, null);
        recomputeThreadState(threadId);
      }
    },
  };

  const timeline = {
    /** A summary event. `threadId` null = a Thread-less record (a routine fire, §8.6) — kept
     *  for audit; thread pages filter by id so it never leaks into a Thread's timeline. */
    add(threadId: string | null, kind: string, text: string, refs: Record<string, unknown> | null): void {
      tx(() => {
        const tsNow = now();
        sql`
          INSERT INTO sh_timeline (threadId, ts, kind, text, refs)
          VALUES (${threadId}, ${tsNow}, ${kind}, ${text}, ${refs ? JSON.stringify(refs) : null})
        `;
        if (kind === "started" && typeof refs?.workerId === "string") {
          roleSuggestions.workerStarted(workers.get(refs.workerId)?.cmdId ?? null, tsNow);
        }
        if (threadId !== null) sql`UPDATE sh_thread SET lastActivityAt = ${tsNow} WHERE threadId = ${threadId}`;
        const ownerRoleId =
          threadId !== null
            ? (sql<{ ownerRoleId: string | null }>`SELECT ownerRoleId FROM sh_thread WHERE threadId = ${threadId}`[0]
                ?.ownerRoleId ?? null)
            : null;
        // Review S10: mark raw user prompts & questions private so `read:status`-only event feeds
        // never expose owner conversation text without `write:conversations`.
        const isPrivateTimeline = kind === "user_instruction" || kind === "question";
        apiEvents.append({
          kind: `timeline.${kind}`,
          threadId,
          workerId: typeof refs?.workerId === "string" ? refs.workerId : null,
          roleId: ownerRoleId,
          isPrivate: isPrivateTimeline,
          summary: text,
          data: { timelineKind: kind, ...refs },
        });
      });
    },
    list(threadId: string): TimelineRow[] {
      return sql<TimelineRow>`SELECT id, threadId, ts, kind, text, refs FROM sh_timeline WHERE threadId = ${threadId} ORDER BY id`;
    },
    /** The newest `limit` entries, oldest first — the workspace's compact view of a Thread. */
    recent(threadId: string, limit: number, opts?: { includePrivate?: boolean }): TimelineRow[] {
      if (opts?.includePrivate === false) {
        return sql<TimelineRow>`
          SELECT id, threadId, ts, kind, text, refs
          FROM sh_timeline
          WHERE threadId = ${threadId} AND kind NOT IN ('user_instruction', 'question')
          ORDER BY id DESC LIMIT ${limit}
        `.reverse();
      }
      return sql<TimelineRow>`
        SELECT id, threadId, ts, kind, text, refs FROM sh_timeline WHERE threadId = ${threadId} ORDER BY id DESC LIMIT ${limit}
      `.reverse();
    },
  };


  // ---- notification intents (§5.1 step 4) --------------------------------------------------------

  const notifications = {
    /** INSERT OR IGNORE on dedupeKey: the reducer transaction may be re-entered after a crash.
     *  `questionId` links #10's resolution window to its question row; `dueAt` is the
     *  machine-status debounce (§5.3) — such intents are data until the state has held for
     *  the window, and the drain re-checks them, not a timer promise. `payload` is #21's
     *  pr-intent render input (url/stage/message) — data the renderer reads, not state. */
    queue(
      dedupeKey: string,
      kind: NotifyRow["kind"],
      threadId: string,
      workerId: string | null,
      questionId: string | null = null,
      payload: string | null = null,
      dueAt?: number,
    ): void {
      // The debounced variants add the dueAt column; interpolation would bind a parameter,
      // not SQL text, so the statement is chosen before the template runs. Both variants
      // write payload — the column exists for everyone once migration 018 has run.
      const stmt =
        dueAt === undefined
          ? sql`INSERT OR IGNORE INTO sh_notify (dedupeKey, kind, threadId, workerId, createdAt, questionId, payload)
                VALUES (${dedupeKey}, ${kind}, ${threadId}, ${workerId}, ${now()}, ${questionId}, ${payload})`
          : sql`INSERT OR IGNORE INTO sh_notify (dedupeKey, kind, threadId, workerId, questionId, dueAt, createdAt, payload)
                VALUES (${dedupeKey}, ${kind}, ${threadId}, ${workerId}, ${questionId}, ${dueAt}, ${now()}, ${payload})`;
      void stmt;
    },
    /** Whether a row with this dedupeKey exists (sent or pending) — "already notified". */
    seen(dedupeKey: string): boolean {
      return sql`SELECT 1 AS one FROM sh_notify WHERE dedupeKey = ${dedupeKey}`.length > 0;
    },
    pending(): NotifyRow[] {
      return sql<NotifyRow>`SELECT id, dedupeKey, kind, threadId, workerId, questionId, payload FROM sh_notify WHERE sentAt IS NULL AND (dueAt IS NULL OR dueAt <= ${now()}) ORDER BY id`;
    },
    markSent(id: number): void {
      sql`UPDATE sh_notify SET sentAt = ${now()} WHERE id = ${id} AND sentAt IS NULL`;
    },
    /** Cancels still-unsent notification intents for a superseded worker (e.g., stale `quota_hold`). */
    cancelUnsentForWorker(workerId: string, kinds?: readonly NotifyRow["kind"][]): number {
      const tsNow = now();
      if (!kinds || kinds.length === 0) {
        sql`UPDATE sh_notify SET sentAt = ${tsNow} WHERE workerId = ${workerId} AND sentAt IS NULL`;
        return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;
      }
      let total = 0;
      for (const kind of kinds) {
        sql`UPDATE sh_notify SET sentAt = ${tsNow} WHERE workerId = ${workerId} AND kind = ${kind} AND sentAt IS NULL`;
        total += sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;
      }
      return total;
    },
    /** A dropped intent (its news evaporated — a healed blip) is REMOVED, not marked sent:
     *  sentAt means "the owner was told", and later notices key off exactly that. */
    drop(id: number): void {
      sql`DELETE FROM sh_notify WHERE id = ${id} AND sentAt IS NULL`;
    },
  };

  // ---- PR consent gate (issue #21, spike-conclusions §2) ---------------------------------------

  const prConsent = {
    get(workerId: string, seq: number): PrConsentRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_pr_consent WHERE workerId = ${workerId} AND seq = ${seq}
      `[0];
      return row ? viewPrConsent(row) : null;
    },
    byCmd(cmdId: string): PrConsentRow | null {
      if (!cmdId) return null;
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_pr_consent WHERE cmdId = ${cmdId} ORDER BY updatedAt DESC LIMIT 1
      `[0];
      return row ? viewPrConsent(row) : null;
    },
    latestForWorker(workerId: string): PrConsentRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_pr_consent WHERE workerId = ${workerId} ORDER BY updatedAt DESC, seq DESC LIMIT 1
      `[0];
      return row ? viewPrConsent(row) : null;
    },
    /** Cross-card view of one worker's PR (review finding 5): consent rows are per report,
     *  but the PR is per worker/branch — any row's url answers for every card of that worker,
     *  and any approved-but-unresolved row means a dispatch is in flight. `pendingCmdId`
     *  names the in-flight command so a tap can prove liveness against the outbox. */
    branchState(workerId: string): { url: string | null; pending: boolean; pendingCmdId: string | null } {
      const rows = sql<{ url: string | null; decision: string; failure: string | null; cmdId: string | null }>`
        SELECT url, decision, failure, cmdId FROM sh_pr_consent WHERE workerId = ${workerId}
      `;
      const pendingRow = rows.find((r) => r.decision === "approved" && r.url === null && r.failure === null);
      return {
        url: rows.find((r) => r.url !== null)?.url ?? null,
        pending: pendingRow !== undefined,
        pendingCmdId: pendingRow?.cmdId ?? null,
      };
    },
    /** Records the user's tap. An upsert, never a silent re-create: a declined row may be
     *  approved later, and a failed approved row re-approved for another attempt (which
     *  clears the failure — the retry gets a fresh command id). */
    record(input: {
      workerId: string;
      seq: number;
      threadId: string;
      decision: "approved" | "declined";
      cmdId?: string | null;
      attempts?: number;
    }): void {
      sql`
        INSERT INTO sh_pr_consent (workerId, seq, threadId, decision, cmdId, attempts, url, failure, decidedAt, updatedAt)
        VALUES (${input.workerId}, ${input.seq}, ${input.threadId}, ${input.decision}, ${input.cmdId ?? null},
                ${input.attempts ?? 0}, NULL, NULL, ${now()}, ${now()})
        ON CONFLICT (workerId, seq) DO UPDATE SET
          decision = excluded.decision, cmdId = excluded.cmdId, attempts = excluded.attempts,
          url = NULL, failure = NULL, updatedAt = ${now()}
      `;
    },
    /** The pr_created landing: the loop's async answer (issue #21 AC2). */
    settleUrl(workerId: string, seq: number, url: string): void {
      sql`
        UPDATE sh_pr_consent SET url = ${url}, failure = NULL, updatedAt = ${now()}
        WHERE workerId = ${workerId} AND seq = ${seq}
      `;
    },
    /** The cmd_result(ok) backstop (review finding 4): the connector settles pr_worker with
     *  the URL even when the pr_created event was lost (its emit raced a shutdown). This
     *  delivers the card without the event; idempotent against the event path — whichever
     *  lands first wins, the other no-ops on the already-set url. */
    settleFromCommand(cmdId: string, url: string, branch: string): boolean {
      const row = prConsent.byCmd(cmdId);
      if (!row || (row.url !== null && row.url !== "")) return false;
      prConsent.settleUrl(row.workerId, row.seq, url);
      notifications.queue(
        `pr_created:cmd:${cmdId}`,
        "pr_created",
        row.threadId,
        row.workerId,
        null,
        JSON.stringify({ url, branch }),
      );
      timeline.add(row.threadId, "note", `PR 已创建：${url}${branch ? `（分支 ${branch}）` : ""}`, { workerId: row.workerId, cmdId });
      sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${row.threadId}`;
      recomputeThreadState(row.threadId);
      return true;
    },
    /** The failure sink both paths share — the pr_failed event AND a failed pr_worker
     *  command row (rejected at the door, or never delivered to an offline machine).
     *  Idempotent: only the FIRST failure on a decided row notifies; the duplicate that
     *  can follow (cmd_result after the event, or the event after the cmd path) must not
     *  push a second card. */
    fail(input: { workerId: string; cmdId?: string | null; stage: string; message: string }): boolean {
      const row = (input.cmdId ? prConsent.byCmd(input.cmdId) : null) ?? prConsent.latestForWorker(input.workerId);
      // url set = the PR exists: not a failure, whatever a racing duplicate says (it would
      // also clobber the good url with failure/NULL).
      if (!row || row.failure !== null || row.url !== null) return false;
      const message = input.message.slice(0, 280);
      sql`
        UPDATE sh_pr_consent SET failure = ${message}, url = NULL, updatedAt = ${now()}
        WHERE workerId = ${row.workerId} AND seq = ${row.seq}
      `;
      notifications.queue(
        // Attempt-scoped (review finding 1): the retry's failure must reach the owner too —
        // the row-level `failure IS NULL` guard alone deduped both attempts onto one card
        // because record() clears the marker between them. Both sinks of ONE attempt (the
        // pr_failed event and the failed cmd_result) still share this key: one card each.
        `prfail:${row.workerId}:${row.seq}:${row.attempts}`,
        "pr_failed",
        row.threadId,
        row.workerId,
        null,
        JSON.stringify({ stage: input.stage, message }),
      );
      timeline.add(
        row.threadId,
        "note",
        `推送/创建 PR 失败（${input.stage}）：${message}`,
        { workerId: row.workerId, ...(input.cmdId ? { cmdId: input.cmdId } : {}) },
      );
      sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${row.threadId}`;
      recomputeThreadState(row.threadId);
      return true;
    },
  };

  // ---- outbound queue rows (sh_outbound is ledger-owned; delivery policy lives in steward.ts)

  const outbound = {
    enqueue(input: {
      kind: "text" | "card";
      to: string;
      threadId?: string | null;
      questionId?: string | null;
      text?: string;
      card?: unknown;
      urgency?: "push" | "quiet";
      /** Structured merge section (issue #11): carried in the payload so a quiet group folds
       *  into one card that keeps each thread's three parts. */
      part?: QuietSection;
      /** The text carries a credential or is channel setup chatter: delivered, but kept out of
       *  the workspace's conversation. */
      private?: boolean;
      /** Side-ask (/btw) read-only answer: shown with a badge in UI, never enters pi transcripts. */
      sideAsk?: boolean;
      /** Stable dedupe key (review #6): same id → same row (INSERT OR IGNORE), never a second
       *  message; the id doubles as the provider-side uuid. Omitted: a fresh one-of message. */
      id?: string;
      /** ADR-0009 / ADR-0010: `'thread'` and `'role'` keep non-Home replies out of Home's focused feed. */
      surfaceScope?: SurfaceScope;
      /** ADR-0010: Resident Role owner when scoped to a Role Home feed. */
      roleId?: string | null;
    }): string {
      // Issue #11 (steward.md §6.4): `urgency: push` is due NOW; a quiet row holds for the
      // merge window, ANCHORED at the oldest still-open quiet row for this channel+receiver —
      // arrivals inside an open window join it, later ones start their own.
      let dueAt = now();
      if ((input.urgency ?? "quiet") === "quiet") {
        const windowMs = quietWindowMs();
        const anchor = sql<{ at: number | null }>`
          SELECT MIN(createdAt) AS at FROM sh_outbound
          WHERE channel = 'local' AND receiveId = ${input.to} AND urgency = 'quiet'
            AND status = 'queued' AND createdAt > ${now() - windowMs}
        `[0]?.at;
        dueAt = anchor !== null && anchor !== undefined ? anchor + windowMs : now() + windowMs;
      }
      const surfaceScope: SurfaceScope =
        input.surfaceScope === "role" ? "role" : input.surfaceScope === "thread" ? "thread" : "both";
      const payload = JSON.stringify({
        text: input.text,
        card: input.card,
        part: input.part,
        ...(input.private ? { private: true } : {}),
        ...(input.sideAsk ? { sideAsk: true } : {}),
      });
      if (input.id !== undefined) {
        sql`
          INSERT OR IGNORE INTO sh_outbound (id, channel, kind, receiveId, threadId, questionId, payload, urgency, surfaceScope, roleId, status, attempts, nextAttemptAt, createdAt)
          VALUES (${input.id}, 'local', ${input.kind}, ${input.to}, ${input.threadId ?? null}, ${input.questionId ?? null},
                  ${payload}, ${input.urgency ?? "quiet"}, ${surfaceScope}, ${input.roleId ?? null}, 'queued', 0, ${dueAt}, ${now()})
        `;
        return input.id;
      }
      const id = ulid(); // stable across retries; doubles as the provider-side uuid
      sql`
        INSERT INTO sh_outbound (id, channel, kind, receiveId, threadId, questionId, payload, urgency, surfaceScope, roleId, status, attempts, nextAttemptAt, createdAt)
        VALUES (${id}, 'local', ${input.kind}, ${input.to}, ${input.threadId ?? null}, ${input.questionId ?? null},
                ${payload}, ${input.urgency ?? "quiet"}, ${surfaceScope}, ${input.roleId ?? null}, 'queued', 0, ${dueAt}, ${now()})
      `;
      return id;
    },
    /** §3.1 signal 1: reply-to / card-callback routing, never data stuffed into the card.
     *  A MERGED card (issue #11) spans several threads — no single owner — so it routes to
     *  the conversation and the steward decides which matter the reply belongs to. */
    threadIdForProviderMsg(providerMsgId: string): string | null {
      const rows = outbound.threadIdsForProviderMsg(providerMsgId);
      return rows.length === 1 ? rows[0]! : null;
    },
    /** Every thread bound to a provider message (issue #11): one for single cards, several
     *  for a merged card — a reply to it means ALL of them were seen (§6.5). */
    threadIdsForProviderMsg(providerMsgId: string): string[] {
      return sql<{ threadId: string }>`
        SELECT DISTINCT threadId FROM sh_outbound WHERE providerMsgId = ${providerMsgId} AND threadId IS NOT NULL
      `.map((row) => row.threadId);
    },
    /** The full routing row behind a provider message: id (button actions key off it — e.g.
     *  `offer:` ids resolve a routine suggestion) plus its Thread, when bound. */
    rowForProviderMsg(providerMsgId: string): { id: string; threadId: string | null; questionId: string | null; roleId: string | null } | null {
      return sql<{ id: string; threadId: string | null; questionId: string | null; roleId: string | null }>`
        SELECT id, threadId, questionId, roleId FROM sh_outbound WHERE providerMsgId = ${providerMsgId}
      `[0] ?? null;
    },
    row(id: string): Record<string, unknown> | null {
      return sql<Record<string, unknown>>`SELECT * FROM sh_outbound WHERE id = ${id}`[0] ?? null;
    },
    /** Cards that may still hold a decision for the owner (the workspace's "Needs you"):
     *  questions, routine offers, offline asks, memory suggestions and PR consent. The
     *  caller decides which are still open; this only narrows the scan to what could be. */
    decisionCards(sinceMs: number): Record<string, unknown>[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_outbound
        WHERE kind = 'card' AND createdAt > ${sinceMs} AND (
          id LIKE 'offer:%' OR id LIKE 'offline:%' OR id LIKE 'switch:%' OR id LIKE 'noteask:%'
          OR id LIKE 'noteconfirm:%' OR id LIKE 'skilloffer:%'
          OR id LIKE 'proposalapproval:%' OR id LIKE 'prwatchapproval:%' OR id LIKE 'roleurgent:%'
          OR id LIKE 'depready:%' OR id LIKE 'depstale:%'
          OR id LIKE 'gate:%' OR id LIKE 'race:%'
          OR (id LIKE 'notify:report:%' AND payload LIKE '%pr_approve%')
          OR questionId IS NOT NULL OR payload LIKE '%"action":"ask:%' OR payload LIKE '%"action":"asknew:%'
        )
        ORDER BY createdAt, id
      `;
    },
    rows(limit: number): Record<string, unknown>[] {
      return sql<Record<string, unknown>>`SELECT * FROM sh_outbound ORDER BY createdAt, id LIMIT ${limit}`;
    },

    // The rest are the delivery pass's state transitions on the same table (claims, retry
    // bookkeeping) — ledger-owned SQL so no caller ever writes sh_outbound by hand.

    /** Rows whose delivery pass died mid-send (claim expired): back to queued. */
    reclaimExpiredClaims(nowMs: number): void {
      sql`UPDATE sh_outbound SET status = 'queued' WHERE status = 'sending' AND claimExpiresAt <= ${nowMs}`;
    },
    dueIds(nowMs: number, batch: number): string[] {
      return sql<{ id: string }>`
        SELECT id FROM sh_outbound WHERE status = 'queued' AND nextAttemptAt <= ${nowMs}
        ORDER BY createdAt, id LIMIT ${batch}
      `.map((row) => row.id);
    },
    /** Due rows WITH their routing keys (issue #11): the delivery pass groups quiet rows by
     *  channel+receiver so one window leaves as one merged message. */
    dueRows(nowMs: number, batch: number): Array<{ id: string; urgency: string; channel: string; receiveId: string }> {
      return sql<{ id: string; urgency: string; channel: string; receiveId: string }>`
        SELECT id, urgency, channel, receiveId FROM sh_outbound
        WHERE status = 'queued' AND nextAttemptAt <= ${nowMs}
        ORDER BY createdAt, id LIMIT ${batch}
      `;
    },
    /** The claim (spike bug 1): one conditional UPDATE hands a row to exactly one pass. */
    claimForDelivery(id: string, nowMs: number, claimMs: number): OutboundDeliveryRow | null {
      const claim = crypto.randomUUID();
      sql`
        UPDATE sh_outbound SET status = 'sending', claimToken = ${claim}, claimExpiresAt = ${nowMs + claimMs}
        WHERE id = ${id} AND (status = 'queued' OR (status = 'sending' AND claimExpiresAt <= ${nowMs}))
      `;
      const row = sql<Omit<OutboundDeliveryRow, "claim">>`
        SELECT id, kind, channel, receiveId, attempts, payload, threadId, questionId, roleId
        FROM sh_outbound WHERE id = ${id} AND claimToken = ${claim}
      `[0];
      return row ? { ...row, claim } : null;
    },
    stillOwns(id: string, claim: string): boolean {
      return sql<{ claimToken: string | null }>`SELECT claimToken FROM sh_outbound WHERE id = ${id}`[0]?.claimToken === claim;
    },
    settleSent(id: string, claim: string, providerMsgId: string, nowMs: number): void {
      tx(() => {
        if (!outbound.stillOwns(id, claim)) return;
        const settled = sql<{
          kind: string;
          threadId: string | null;
          questionId: string | null;
          roleId: string | null;
          payload: string;
        }>`SELECT kind, threadId, questionId, roleId, payload FROM sh_outbound WHERE id = ${id}`[0];
        sql`
          UPDATE sh_outbound SET status = 'sent', providerMsgId = ${providerMsgId}, sentAt = ${nowMs},
                                 attempts = attempts + 1, claimToken = NULL, claimExpiresAt = NULL, lastError = NULL
          WHERE id = ${id}
        `;
        if (settled) {
          let isCredential = false;
          let isPrivate = true; // fail-closed on malformed payload
          let text = "";
          let hasButtons = false;
          try {
            const parsed = JSON.parse(settled.payload) as {
              text?: unknown;
              private?: unknown;
              sideAsk?: unknown;
              card?: { text?: unknown; title?: unknown; summary?: unknown; buttons?: unknown };
            };
            // ADR-0018 security fence: credential/setup chatter (`private: true`, e.g. `/add-machine`
            // pairing commands and `/login` links) must NEVER be projected into `sh_api_event`.
            if (parsed.private === true || parsed.private === 1) {
              isCredential = true;
            }
            const isConversationReply =
              settled.kind === "text" ||
              parsed.sideAsk === true ||
              id.startsWith("reply:") ||
              id.startsWith("relay-notice:") ||
              id.startsWith("delegate-notice:") ||
              id.startsWith("handoff-notice:");
            isPrivate = isConversationReply;
            if (typeof parsed.card?.text === "string" && parsed.card.text.trim()) text = parsed.card.text;
            else if (typeof parsed.card?.summary === "string" && parsed.card.summary.trim()) text = parsed.card.summary;
            else if (typeof parsed.card?.title === "string" && parsed.card.title.trim()) text = parsed.card.title;
            else if (typeof parsed.text === "string") text = parsed.text;
            hasButtons = Array.isArray(parsed.card?.buttons) && parsed.card.buttons.length > 0;
          } catch {
            // Fail-closed: keep isPrivate = true and omit unparsed text.
            isPrivate = true;
            text = "";
          }
          if (!isCredential) {
            apiEvents.append({
              kind: "outbound.sent",
              threadId: settled.threadId,
              workerId: null,
              roleId: settled.roleId,
              isPrivate,
              summary: text || `outbound:${id}`,
              data: {
                outboundId: id,
                providerMsgId,
                outboundKind: settled.kind,
                questionId: settled.questionId,
                hasButtons,
              },
            });
          }
        }
      });
    },
    /** `nextAttemptAt: null` settles the row permanently as failed. */
    settleFailure(id: string, claim: string, attempts: number, error: string, nextAttemptAt: number | null, _nowMs: number): void {
      tx(() => {
        if (!outbound.stillOwns(id, claim)) return;
        if (nextAttemptAt === null) {
          const failed = sql<{
            kind: string;
            threadId: string | null;
            questionId: string | null;
            roleId: string | null;
            payload: string;
          }>`SELECT kind, threadId, questionId, roleId, payload FROM sh_outbound WHERE id = ${id}`[0];
          sql`
            UPDATE sh_outbound SET status = 'failed', attempts = ${attempts}, lastError = ${error},
                                   claimToken = NULL, claimExpiresAt = NULL
            WHERE id = ${id}
          `;
          if (failed) {
            let isCredential = false;
            let isPrivate = true; // fail-closed on malformed payload
            try {
              const parsed = JSON.parse(failed.payload) as { private?: unknown; sideAsk?: unknown };
              if (parsed.private === true || parsed.private === 1) {
                isCredential = true;
              }
              isPrivate =
                failed.kind === "text" ||
                parsed.sideAsk === true ||
                id.startsWith("reply:") ||
                id.startsWith("relay-notice:") ||
                id.startsWith("delegate-notice:") ||
                id.startsWith("handoff-notice:");
            } catch {
              isPrivate = true;
            }
            if (!isCredential) {
              apiEvents.append({
                kind: "outbound.failed",
                threadId: failed.threadId,
                workerId: null,
                roleId: failed.roleId,
                isPrivate,
                summary: `Outbound delivery failed (${id}): ${error}`,
                data: {
                  outboundId: id,
                  outboundKind: failed.kind,
                  questionId: failed.questionId,
                  attempts,
                  error,
                },
              });
            }
          }
          return;
        }
        sql`
          UPDATE sh_outbound SET status = 'queued', attempts = ${attempts}, nextAttemptAt = ${nextAttemptAt},
                                 lastError = ${error}, claimToken = NULL, claimExpiresAt = NULL
          WHERE id = ${id}
        `;
      });
    },
    /** Earliest moment the delivery alarm should fire again, or null when nothing is pending. */
    nextWake(_nowMs: number): number | null {
      const nextDue = sql<{ at: number | null }>`
        SELECT MIN(nextAttemptAt) AS at FROM sh_outbound WHERE status = 'queued'
      `[0]?.at ?? null;
      const nextReclaim = sql<{ at: number | null }>`
        SELECT MIN(claimExpiresAt) AS at FROM sh_outbound WHERE status = 'sending'
      `[0]?.at ?? null;
      const nextHeld = outbound.nextHeldWake();
      const candidates = [nextDue, nextReclaim, nextHeld].filter((v): v is number => v !== null);
      return candidates.length === 0 ? null : Math.min(...candidates);
    },
    /** ADR-0015: mark a settled outbound row's external side-effects as held until quiet window end. */
    markHeld(id: string, holdReason: "quiet_hours" | "quiet_hours:push" | "quiet_hours:webhook", heldUntil: number): void {
      sql`UPDATE sh_outbound SET holdReason = ${holdReason}, heldUntil = ${heldUntil} WHERE id = ${id}`;
    },
    /** ADR-0015: list held rows (optionally only those whose heldUntil <= nowMs). */
    listHeld(nowMs?: number): Array<OutboundDeliveryRow & { holdReason: string; heldUntil: number | null }> {
      const rows =
        nowMs === undefined
          ? sql<Record<string, unknown>>`
              SELECT id, kind, channel, receiveId, attempts, payload, threadId, questionId, roleId, holdReason, heldUntil
              FROM sh_outbound
              WHERE holdReason IS NOT NULL
              ORDER BY createdAt ASC, id ASC
            `
          : sql<Record<string, unknown>>`
              SELECT id, kind, channel, receiveId, attempts, payload, threadId, questionId, roleId, holdReason, heldUntil
              FROM sh_outbound
              WHERE holdReason IS NOT NULL AND (heldUntil IS NULL OR heldUntil <= ${nowMs})
              ORDER BY createdAt ASC, id ASC
            `;
      return rows.map((r) => ({
        id: String(r.id),
        kind: String(r.kind),
        channel: String(r.channel),
        receiveId: String(r.receiveId),
        attempts: Number(r.attempts ?? 0),
        payload: String(r.payload),
        threadId: (r.threadId as string | null) ?? null,
        questionId: (r.questionId as string | null) ?? null,
        roleId: (r.roleId as string | null) ?? null,
        claim: "",
        holdReason: String(r.holdReason),
        heldUntil: typeof r.heldUntil === "number" ? r.heldUntil : null,
      }));
    },
    clearHold(ids: readonly string[]): void {
      for (const id of ids) {
        sql`UPDATE sh_outbound SET holdReason = NULL, heldUntil = NULL WHERE id = ${id}`;
      }
    },
    nextHeldWake(): number | null {
      return (
        sql<{ at: number | null }>`
          SELECT MIN(heldUntil) AS at FROM sh_outbound WHERE holdReason IS NOT NULL AND heldUntil IS NOT NULL
        `[0]?.at ?? null
      );
    },
  };

  /** ADR-0015: single-row unified quiet-hours policy (`sh_quiet_policy`). */
  const quietPolicy = {
    get(): QuietPolicy {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_quiet_policy WHERE id = 1`[0];
      if (!row) return { ...DEFAULT_QUIET_POLICY };
      return {
        enabled: Number(row.enabled ?? 0) === 1,
        timeZone: typeof row.timeZone === "string" && row.timeZone ? row.timeZone : "UTC",
        startHour: typeof row.startHour === "number" ? row.startHour : 22,
        endHour: typeof row.endHour === "number" ? row.endHour : 8,
        allowCriticalPush: Number(row.allowCriticalPush ?? 1) === 1,
        allowCriticalWebhook: Number(row.allowCriticalWebhook ?? 1) === 1,
        morningDigestEnabled: Number(row.morningDigestEnabled ?? 1) === 1,
        lastDigestFlushedAt: typeof row.lastDigestFlushedAt === "number" ? row.lastDigestFlushedAt : null,
        updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 0,
      };
    },
    save(input: QuietPolicyUpdateInput, nowMs = now()): { policy: QuietPolicy; turnedOff: boolean } {
      return tx(() => {
        const prev = quietPolicy.get();
        const next: QuietPolicy = {
          enabled: input.enabled ?? prev.enabled,
          timeZone: input.timeZone ?? prev.timeZone,
          startHour: input.startHour ?? prev.startHour,
          endHour: input.endHour ?? prev.endHour,
          allowCriticalPush: input.allowCriticalPush ?? prev.allowCriticalPush,
          allowCriticalWebhook: input.allowCriticalWebhook ?? prev.allowCriticalWebhook,
          morningDigestEnabled: input.morningDigestEnabled ?? prev.morningDigestEnabled,
          lastDigestFlushedAt: prev.lastDigestFlushedAt,
          updatedAt: nowMs,
        };
        sql`
          INSERT INTO sh_quiet_policy (
            id, enabled, timeZone, startHour, endHour,
            allowCriticalPush, allowCriticalWebhook, morningDigestEnabled,
            lastDigestFlushedAt, updatedAt
          ) VALUES (
            1, ${next.enabled ? 1 : 0}, ${next.timeZone}, ${next.startHour}, ${next.endHour},
            ${next.allowCriticalPush ? 1 : 0}, ${next.allowCriticalWebhook ? 1 : 0}, ${next.morningDigestEnabled ? 1 : 0},
            ${next.lastDigestFlushedAt}, ${next.updatedAt}
          )
          ON CONFLICT(id) DO UPDATE SET
            enabled = excluded.enabled,
            timeZone = excluded.timeZone,
            startHour = excluded.startHour,
            endHour = excluded.endHour,
            allowCriticalPush = excluded.allowCriticalPush,
            allowCriticalWebhook = excluded.allowCriticalWebhook,
            morningDigestEnabled = excluded.morningDigestEnabled,
            updatedAt = excluded.updatedAt
        `;
        return { policy: quietPolicy.get(), turnedOff: prev.enabled && !next.enabled };
      });
    },
    markDigestFlushed(nowMs = now()): void {
      sql`UPDATE sh_quiet_policy SET lastDigestFlushedAt = ${nowMs} WHERE id = 1`;
    },
  };

  /** ADR-0016: single-row automatic in-place handoff settings (`sh_auto_handoff_policy`). */
  const autoHandoffPolicy = {
    get(): AutoHandoffPolicy {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_auto_handoff_policy WHERE id = 1`[0];
      if (!row) return { ...DEFAULT_AUTO_HANDOFF_POLICY };
      const parsedOrder = jsonOrNull<unknown>(row.agentOrderJson as string | null);
      const agentOrder = Array.isArray(parsedOrder)
        ? parsedOrder.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : null;
      return {
        enabled: Number(row.enabled ?? 1) === 1,
        minWaitMinutes:
          typeof row.minWaitMinutes === "number" && Number.isInteger(row.minWaitMinutes)
            ? row.minWaitMinutes
            : DEFAULT_AUTO_HANDOFF_POLICY.minWaitMinutes,
        maxEngineSwitchesPer24h:
          typeof row.maxEngineSwitchesPer24h === "number" && Number.isInteger(row.maxEngineSwitchesPer24h)
            ? row.maxEngineSwitchesPer24h
            : DEFAULT_AUTO_HANDOFF_POLICY.maxEngineSwitchesPer24h,
        agentOrder: agentOrder && agentOrder.length > 0 ? agentOrder : null,
        updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 0,
      };
    },
    save(input: AutoHandoffPolicyUpdateInput, nowMs = now()): AutoHandoffPolicy {
      return tx(() => {
        const prev = autoHandoffPolicy.get();
        const next: AutoHandoffPolicy = {
          enabled: input.enabled ?? prev.enabled,
          minWaitMinutes: input.minWaitMinutes ?? prev.minWaitMinutes,
          maxEngineSwitchesPer24h: input.maxEngineSwitchesPer24h ?? prev.maxEngineSwitchesPer24h,
          agentOrder: input.agentOrder !== undefined ? input.agentOrder : prev.agentOrder,
          updatedAt: nowMs,
        };
        const orderJson = next.agentOrder && next.agentOrder.length > 0 ? JSON.stringify(next.agentOrder) : null;
        sql`
          INSERT INTO sh_auto_handoff_policy (
            id, enabled, minWaitMinutes, maxEngineSwitchesPer24h, agentOrderJson, updatedAt
          )
          VALUES (
            1, ${next.enabled ? 1 : 0}, ${next.minWaitMinutes}, ${next.maxEngineSwitchesPer24h}, ${orderJson}, ${next.updatedAt}
          )
          ON CONFLICT(id) DO UPDATE SET
            enabled = excluded.enabled,
            minWaitMinutes = excluded.minWaitMinutes,
            maxEngineSwitchesPer24h = excluded.maxEngineSwitchesPer24h,
            agentOrderJson = excluded.agentOrderJson,
            updatedAt = excluded.updatedAt
        `;
        return autoHandoffPolicy.get();
      });
    },
  };

  // ---- steward runs and wake_requests (steward.md §5.1 step 4, §6.3) --------------------------

  /** `mergeMs` is the 3-second merge window (§5.4); rows merge into a still-pending wake of
   *  the same kind without extending its dueAt, so wake latency stays bounded.
   *  `opts.operationId` (routine/follow-up fires): a fixed id with NO merging — each fire is
   *  its own steward input, and the operationId itself is the dedup (§8.2/§11). */
  const wakes = {
    queue(
      kind: WakeRow["kind"],
      dedupeKey: string,
      text: string,
      opts: {
        priority?: WakeRow["priority"];
        mergeMs?: number;
        operationId?: string;
        dueAt?: number;
        autoHops?: number;
        threadId?: string | null;
        targetSession?: string;
        targetRoleId?: string | null;
        relaySource?: string | null;
        routeRepoId?: string | null;
      } = {},
    ): void {
      const ts = now();
      // ADR-0023: the deterministic notification already carries the evidence.
      // Suppress the bookkeeping wake before it can merge into a model turn.
      const directWorker = kind === "event" && /^(?:report|settled|corrupt_event|event_apply_failed|queue_returned|external_activity):([^:]+):/.exec(dedupeKey);
      if (directWorker && isDirectReadonlyWorker(workers.get(directWorker[1]!))) return;
      if (kind === "followup" && dedupeKey.startsWith("cooldown_due:") && opts.dueAt !== undefined) {
        // A device/slot cooldown can cover both direct and model-managed sessions.
        // Keep the actual hold and deterministic resume list intact.
        const hold = cooldowns.listActive(undefined, opts.dueAt - 1).find(row =>
          dedupeKey === `cooldown_due:${row.deviceId}:${row.scopeKey}:${Math.floor(row.limitedUntil / 60000)}`);
        if (hold?.parkedWorkerIds.length) {
          const managed = hold.parkedWorkerIds.filter(id => !isDirectReadonlyWorker(workers.get(id)));
          if (!managed.length) return;
          if (managed.length !== hold.parkedWorkerIds.length) {
            const name = machines.get(hold.deviceId)?.name ?? hold.deviceId;
            text = `【额度冷却恢复】机器 ${name} 上的 ${hold.scopeKey} 冷却窗口已到期，挂起会话：${managed.join(", ")}`;
          }
        }
      }
      const autoHops = Math.max(0, Math.trunc(opts.autoHops ?? 0));
      let resolvedSession = opts.targetSession;
      let resolvedRoleId = opts.targetRoleId ?? null;
      const wakeThreadId = opts.threadId ?? null;
      const routeRepoId = opts.routeRepoId ?? null;
      if (!resolvedSession && opts.threadId) {
        const bound = threads.get(opts.threadId);
        if (bound && !bound.archived && !bound.archiving) {
          if (bound.piSessionId) {
            resolvedSession = bound.piSessionId;
          } else if (!resolvedRoleId && bound.ownerRoleId) {
            const ownerRole = roles.get(bound.ownerRoleId);
            if (ownerRole && ownerRole.status !== "archived") {
              resolvedRoleId = ownerRole.roleId;
            }
          }
        }
      }
      const targetSession = resolvedSession || "1";
      const relaySource = opts.relaySource ?? null;
      if (sql`SELECT 1 FROM sh_wake WHERE dedupeKey = ${dedupeKey}`.length > 0) return;
      if (opts.operationId !== undefined) {
        sql`
          INSERT OR IGNORE INTO sh_wake (operationId, kind, dedupeKey, text, priority, status, autoHops, targetSession, targetRoleId, relaySource, threadId, routeRepoId, dueAt, createdAt)
          VALUES (${opts.operationId}, ${kind}, ${dedupeKey}, ${text}, ${opts.priority ?? "normal"}, 'pending', ${autoHops}, ${targetSession}, ${resolvedRoleId}, ${relaySource}, ${wakeThreadId}, ${routeRepoId}, ${opts.dueAt ?? ts}, ${ts})
        `;
        return;
      }
      const mergeMs = opts.mergeMs ?? WAKE_MERGE_MS;
      // Merge only within the same window class AND same (targetSession, targetRoleId) (§5.4 / ADR-0010);
      // for Role-owned wakes, also match threadId so handing off one Thread never drags another Thread's
      // merged wake along with it (M5). ADR-0015: never fold into a wake holding a live lease.
      const open = sql<{ id: number; text: string }>`
        SELECT id, text FROM sh_wake
        WHERE kind = ${kind} AND status = 'pending' AND targetSession = ${targetSession}
          AND COALESCE(relaySource, '') = ${relaySource ?? ""}
          AND COALESCE(targetRoleId, '') = ${resolvedRoleId ?? ""}
          AND (${resolvedRoleId === null ? 1 : 0} = 1 OR COALESCE(threadId, '') = ${wakeThreadId ?? ""})
          AND (leaseExpiresAt IS NULL OR leaseExpiresAt <= ${ts})
          AND dueAt > ${ts}
          AND dueAt - createdAt >= ${Math.max(mergeMs - 1, 1)} AND dueAt - createdAt <= ${mergeMs + 1}
        ORDER BY id LIMIT 1
      `[0];
      if (open) {
        sql`UPDATE sh_wake SET text = ${open.text + "\n" + text},
          priority = CASE WHEN ${opts.priority ?? 'normal'} = 'high' THEN 'high' ELSE priority END,
          autoHops = MAX(autoHops, ${autoHops}),
          relaySource = COALESCE(relaySource, ${relaySource}),
          threadId = COALESCE(threadId, ${wakeThreadId}),
          routeRepoId = COALESCE(routeRepoId, ${routeRepoId}),
          dueAt = MIN(dueAt, ${ts + mergeMs}) WHERE id = ${open.id}`;
        sql`
          INSERT OR IGNORE INTO sh_wake (operationId, kind, dedupeKey, text, priority, status, autoHops, targetSession, targetRoleId, relaySource, threadId, routeRepoId, dueAt, mergedInto, createdAt)
          VALUES (${"evt:" + ulid()}, ${kind}, ${dedupeKey}, ${text}, ${opts.priority ?? "normal"}, 'merged', ${autoHops}, ${targetSession}, ${resolvedRoleId}, ${relaySource}, ${wakeThreadId}, ${routeRepoId}, ${ts + mergeMs}, ${open.id}, ${ts})
        `;
        return;
      }
      sql`
        INSERT OR IGNORE INTO sh_wake (operationId, kind, dedupeKey, text, priority, status, autoHops, targetSession, targetRoleId, relaySource, threadId, routeRepoId, dueAt, createdAt)
        VALUES (${"evt:" + ulid()}, ${kind}, ${dedupeKey}, ${text}, ${opts.priority ?? "normal"}, 'pending', ${autoHops}, ${targetSession}, ${resolvedRoleId}, ${relaySource}, ${wakeThreadId}, ${routeRepoId}, ${ts + mergeMs}, ${ts})
      `;
    },
    due(nowMs: number): WakeRow[] {
      return sql<WakeRow>`
        SELECT * FROM sh_wake
        WHERE status = 'pending'
          AND dueAt <= ${nowMs}
          AND nextAttemptAt <= ${nowMs}
          AND (leaseExpiresAt IS NULL OR leaseExpiresAt <= ${nowMs})
        ORDER BY CASE priority WHEN 'high' THEN 0 ELSE 1 END, dueAt, id
      `;
    },
    byOperationId(operationId: string): WakeRow | null {
      return sql<WakeRow>`SELECT * FROM sh_wake WHERE operationId = ${operationId} LIMIT 1`[0] ?? null;
    },
    /** ADR-0015: atomically claim a due pending wake under a timed lease, incrementing attempts. */
    claim(id: number, nowMs: number, leaseMs = 60_000): { row: WakeRow; leaseToken: string } | null {
      return tx(() => {
        const leaseToken = ulid();
        const leaseExpiresAt = nowMs + Math.max(1_000, Math.trunc(leaseMs));
        sql`
          UPDATE sh_wake
          SET leaseToken = ${leaseToken},
              leaseExpiresAt = ${leaseExpiresAt},
              attempts = attempts + 1
          WHERE id = ${id}
            AND status = 'pending'
            AND dueAt <= ${nowMs}
            AND nextAttemptAt <= ${nowMs}
            AND (leaseExpiresAt IS NULL OR leaseExpiresAt <= ${nowMs})
        `;
        const changed = sql<{ changes: number }>`SELECT changes() AS changes`[0]?.changes ?? 0;
        if (changed === 0) return null;
        const row = sql<WakeRow>`SELECT * FROM sh_wake WHERE id = ${id}`[0];
        return row ? { row, leaseToken } : null;
      });
    },
    /** Earliest moment a pending wake becomes due, exits backoff, or has its lease expire. */
    earliestDue(_nowMs?: number): number | null {
      return (
        sql<{ at: number | null }>`
          SELECT MIN(MAX(dueAt, nextAttemptAt, COALESCE(leaseExpiresAt, 0))) AS at
          FROM sh_wake
          WHERE status = 'pending'
        `[0]?.at ?? null
      );
    },
    markSubmitted(id: number, leaseToken?: string): void {
      if (leaseToken !== undefined) {
        sql`
          UPDATE sh_wake
          SET status = 'submitted', submittedAt = ${now()}, leaseToken = NULL, leaseExpiresAt = NULL
          WHERE id = ${id} AND status = 'pending' AND leaseToken = ${leaseToken}
        `;
      } else {
        sql`
          UPDATE sh_wake
          SET status = 'submitted', submittedAt = ${now()}, leaseToken = NULL, leaseExpiresAt = NULL
          WHERE id = ${id} AND status = 'pending'
        `;
      }
    },
    /** Issue #28 (steward.md §12): the daily budget cap kept this wake from the model. The
     *  row is done — 'skipped' never re-drains — and its audit trail stays in sh_channel_log
     *  (plus sh_routine/sh_followup.lastResult for fires, which own an outcome either way). */
    markSkipped(id: number, leaseToken?: string): void {
      if (leaseToken !== undefined) {
        sql`
          UPDATE sh_wake
          SET status = 'skipped', submittedAt = ${now()}, leaseToken = NULL, leaseExpiresAt = NULL
          WHERE id = ${id} AND status = 'pending' AND leaseToken = ${leaseToken}
        `;
      } else {
        sql`
          UPDATE sh_wake
          SET status = 'skipped', submittedAt = ${now()}, leaseToken = NULL, leaseExpiresAt = NULL
          WHERE id = ${id} AND status = 'pending'
        `;
      }
    },
    /** ADR-0015: release a lease for non-failure readiness exits (optionally refunding the attempt). */
    release(id: number, leaseToken: string, delayMs: number, refundAttempt: boolean, nowMs = now()): void {
      const nextAt = nowMs + Math.max(0, Math.trunc(delayMs));
      const refund = refundAttempt ? 1 : 0;
      sql`
        UPDATE sh_wake
        SET leaseToken = NULL,
            leaseExpiresAt = NULL,
            nextAttemptAt = ${nextAt},
            attempts = CASE WHEN ${refund} = 1 AND attempts > 0 THEN attempts - 1 ELSE attempts END
        WHERE id = ${id} AND status = 'pending' AND leaseToken = ${leaseToken}
      `;
    },
    /** ADR-0015: record a submit failure with exponential backoff (15s, 30s, 60s) or transition to 'dead'. */
    fail(
      id: number,
      leaseToken: string,
      errorText: string,
      nowMs = now(),
      maxAttempts = 4,
    ): { dead: boolean; attempts: number; nextAttemptAt: number | null } {
      return tx(() => {
        const row = sql<{ attempts: number }>`
          SELECT attempts FROM sh_wake
          WHERE id = ${id} AND status = 'pending' AND leaseToken = ${leaseToken}
        `[0];
        if (!row) return { dead: false, attempts: 0, nextAttemptAt: null };
        const attempts = Number(row.attempts ?? 0);
        const truncated = errorText.slice(0, 300);
        if (attempts < maxAttempts) {
          const backoffMs = 15_000 * 2 ** Math.max(0, attempts - 1);
          const nextAt = nowMs + backoffMs;
          sql`
            UPDATE sh_wake
            SET leaseToken = NULL,
                leaseExpiresAt = NULL,
                nextAttemptAt = ${nextAt},
                lastError = ${truncated}
            WHERE id = ${id} AND status = 'pending' AND leaseToken = ${leaseToken}
          `;
          return { dead: false, attempts, nextAttemptAt: nextAt };
        }
        sql`
          UPDATE sh_wake
          SET status = 'dead',
              leaseToken = NULL,
              leaseExpiresAt = NULL,
              lastError = ${truncated},
              submittedAt = ${nowMs}
          WHERE id = ${id} AND status = 'pending' AND leaseToken = ${leaseToken}
        `;
        return { dead: true, attempts, nextAttemptAt: null };
      });
    },
    /** Reassign pending non-auto Thread-bound wakes after Role handoff so queued reports reach the new owner (M5). */
    reassignThreadWakes(threadId: string, nextRoleId: string | null): void {
      sql`
        UPDATE sh_wake
        SET targetRoleId = ${nextRoleId}
        WHERE status = 'pending'
          AND threadId = ${threadId}
          AND targetSession = '1'
          AND operationId NOT LIKE 'webhook:%'
          AND operationId NOT LIKE 'routine:%'
          AND (relaySource IS NULL OR relaySource NOT LIKE 'route:%')
      `;
    },
  };

  const ownerInputs = {
    record(
      channel: "local" | "web" | "feishu",
      msgId: string,
      text: string | null,
      threadId: string | null = null,
      surfaceScope: SurfaceScope = "both",
      eventType: "message" | "api" | "sideask" = "message",
      roleId: string | null = null,
      draftOnly = false,
    ): void {
      const draftOnlyInt = draftOnly ? 1 : 0;
      sql`
        INSERT INTO sh_inbound (channel, msgId, eventId, eventType, receivedAt, ownerAuthorized, text, threadId, surfaceScope, roleId, draftOnly)
        VALUES (${channel}, ${msgId}, ${msgId}, ${eventType}, ${now()}, 1, ${text}, ${threadId}, ${surfaceScope}, ${roleId}, ${draftOnlyInt})
        ON CONFLICT(channel, msgId) DO UPDATE SET text = COALESCE(sh_inbound.text, excluded.text),
          threadId = COALESCE(sh_inbound.threadId, excluded.threadId),
          roleId = COALESCE(sh_inbound.roleId, excluded.roleId),
          draftOnly = MAX(sh_inbound.draftOnly, excluded.draftOnly),
          surfaceScope = CASE
            WHEN sh_inbound.surfaceScope IN ('thread', 'role') THEN sh_inbound.surfaceScope
            ELSE excluded.surfaceScope
          END,
          eventType = CASE
            WHEN sh_inbound.eventType IN ('message', 'api') THEN sh_inbound.eventType
            ELSE excluded.eventType
          END,
          ownerAuthorized = 1
      `;
    },
    surfaceScopeOf(msgId: string): SurfaceScope {
      const row = sql<{ surfaceScope: string | null }>`
        SELECT surfaceScope FROM sh_inbound
        WHERE msgId = ${msgId}
        ORDER BY (channel = 'local') DESC, receivedAt DESC
        LIMIT 1
      `[0];
      return row?.surfaceScope === "role" ? "role" : row?.surfaceScope === "thread" ? "thread" : "both";
    },
    backfillThread(msgId: string, threadId: string): void {
      sql`UPDATE sh_inbound SET threadId = ${threadId} WHERE msgId = ${msgId} AND threadId IS NULL`;
    },
  };

  const webRequests = {
    get(id: string): { payload: string; status: string } | null {
      return sql<{ payload: string; status: string }>`SELECT payload, status FROM sh_web_request WHERE id = ${id}`[0] ?? null;
    },
    start(id: string, payload: string): void {
      sql`INSERT OR IGNORE INTO sh_web_request (id, payload, createdAt) VALUES (${id}, ${payload}, ${now()})`;
    },
    finish(id: string, payload: string): void {
      sql`
        INSERT INTO sh_web_request (id, payload, status, createdAt) VALUES (${id}, ${payload}, 'done', ${now()})
        ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, status = 'done'
      `;
    },
    abandon(id: string): void {
      sql`DELETE FROM sh_web_request WHERE id = ${id} AND status = 'pending'`;
    },
    complete(id: string): void {
      sql`UPDATE sh_web_request SET status = 'done' WHERE id = ${id}`;
    },
    pending(): Array<{ id: string; payload: string }> {
      return sql<{ id: string; payload: string }>`SELECT id, payload FROM sh_web_request WHERE status = 'pending' ORDER BY createdAt`;
    },
  };

  const runs = {
    /** False when the operationId already ran/queued — the idempotency answer (§11). */
    open(
      operationId: string,
      kind: RunRow["kind"],
      text: string,
      opts: { replyTo?: string; channel?: string; routedThreadId?: string | null; autoHops?: number; piSessionId?: string; relaySource?: string | null; roleId?: string | null; routeRepoId?: string | null; draftOnly?: boolean } = {},
    ): boolean {
      const exists = sql`SELECT 1 AS one FROM sh_run WHERE operationId = ${operationId}`;
      if (exists.length > 0) return false;
      const autoHops = kind === "user" ? 0 : Math.max(0, Math.trunc(opts.autoHops ?? 0));
      const piSessionId = opts.piSessionId ?? "1";
      const draftOnlyInt = opts.draftOnly ? 1 : 0;
      sql`
        INSERT INTO sh_run (operationId, kind, replyTo, channel, routedThreadId, piSessionId, relaySource, roleId, routeRepoId, draftOnly, text, status, autoHops, createdAt)
        VALUES (${operationId}, ${kind}, ${opts.replyTo ?? null}, ${opts.channel ?? null}, ${opts.routedThreadId ?? null},
                ${piSessionId}, ${opts.relaySource ?? null}, ${opts.roleId ?? null}, ${opts.routeRepoId ?? null}, ${draftOnlyInt}, ${text}, 'open', ${autoHops}, ${now()})
      `;
      return true;
    },
    openRows(piSessionId?: string): RunRow[] {
      if (piSessionId !== undefined) {
        return sql<RunRow>`SELECT * FROM sh_run WHERE status = 'open' AND piSessionId = ${piSessionId} ORDER BY createdAt, operationId`;
      }
      return sql<RunRow>`SELECT * FROM sh_run WHERE status = 'open' ORDER BY createdAt, operationId`;
    },
    get(operationId: string): RunRow | null {
      return (sql<RunRow>`SELECT * FROM sh_run WHERE operationId = ${operationId}`[0] ?? null);
    },
    hasOpenForSession(piSessionId: string): boolean {
      return sql`SELECT 1 FROM sh_run WHERE piSessionId = ${piSessionId} AND status = 'open' LIMIT 1`.length > 0;
    },
    settledCountForSession(piSessionId: string): number {
      return sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_run WHERE piSessionId = ${piSessionId} AND status = 'settled'`[0]?.n ?? 0;
    },
    /** One more real dispatch happened inside this run (settle-time verification, issue #7). */
    countDispatch(operationId: string): void {
      sql`UPDATE sh_run SET dispatchCount = dispatchCount + 1 WHERE operationId = ${operationId}`;
    },
    rows(): RunRow[] {
      return sql<RunRow>`SELECT * FROM sh_run ORDER BY createdAt, operationId`;
    },
    recent(limit = 30): RunRow[] {
      const cap = Math.max(1, Math.min(100, Math.trunc(limit)));
      return sql<RunRow>`SELECT * FROM sh_run ORDER BY createdAt DESC, operationId DESC LIMIT ${cap}`;
    },
    /** Records the outcome. For kind=user the caller already queued the reply text. */
    settle(operationId: string, result: { status: string; reason?: string; text?: string }, replyOutboundId?: string): void {
      sql`
        UPDATE sh_run SET status = 'settled', resultStatus = ${result.status}, resultReason = ${result.reason ?? null},
                          resultText = ${result.text ?? null}, replyOutboundId = ${replyOutboundId ?? null}, settledAt = ${now()}
        WHERE operationId = ${operationId} AND status = 'open'
      `;
    },
    /**
     * ADR-0003: the owner stopped this turn. Its own terminal state, not `settled`, so nothing
     * downstream mistakes the withdrawal for a failed run and the row is never resubmitted (the
     * settler only re-submits `not_found`, and only for `open` rows). Idempotent: a turn already
     * settled or cancelled keeps its row.
     */
    cancel(operationId: string, reason: string, replyOutboundId?: string): void {
      sql`
        UPDATE sh_run SET status = 'cancelled', resultStatus = 'cancelled', resultReason = ${reason},
                          replyOutboundId = COALESCE(${replyOutboundId ?? null}, replyOutboundId), settledAt = ${now()}
        WHERE operationId = ${operationId} AND status = 'open'
      `;
    },
  };

  // ---- routines / follow-ups / offers (issue #20, steward.md §8) -------------------------------

  const routines = {
    create(input: {
      routineId: string;
      kind: RoutineKind;
      createdFromMsg: string;
      scheduleKind: "cron" | "once";
      cron?: string | null;
      onceAt?: number | null;
      instruction: string;
      notifyOnly?: "quiet"|"push";
      probeName?: string | null;
      deviceId?: string | null;
      pausedUntil?: number | null;
      threadId?: string | null;
      repoId?: string | null;
      roleId?: string | null;
    }): RoutineRow {
      const ts = now();
      sql`
        INSERT OR IGNORE INTO sh_routine (routineId, kind, createdFromMsg, scheduleKind, cron, onceAt, instruction, notifyOnly, probeName, deviceId, pausedUntil, repoId, threadId, roleId, status, createdAt)
        VALUES (${input.routineId}, ${input.kind}, ${input.createdFromMsg}, ${input.scheduleKind}, ${input.cron ?? null}, ${input.onceAt ?? null},
                ${input.instruction}, ${input.notifyOnly ?? null}, ${input.probeName ?? null}, ${input.deviceId ?? null}, ${input.pausedUntil ?? null}, ${input.repoId ?? null}, ${input.threadId ?? null}, ${input.roleId ?? null}, 'active', ${ts})
      `;
      return routines.get(input.routineId)!;
    },
    get(routineId: string): RoutineRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_routine WHERE routineId = ${routineId}`[0];
      return row ? viewRoutine(row) : null;
    },
    list(): RoutineRow[] {
      return sql<Record<string, unknown>>`SELECT * FROM sh_routine ORDER BY createdAt, routineId`.map(viewRoutine);
    },
    exists(routineId: string): boolean {
      return sql`SELECT 1 AS one FROM sh_routine WHERE routineId = ${routineId}`.length > 0;
    },
    setScheduleId(routineId: string, scheduleId: string): void {
      sql`UPDATE sh_routine SET scheduleId = ${scheduleId} WHERE routineId = ${routineId}`;
    },
    setStatus(routineId: string, status: RoutineStatus): boolean {
      sql`UPDATE sh_routine SET status = ${status} WHERE routineId = ${routineId}`;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },
    setPausedUntil(routineId: string, pausedUntil: number | null): boolean {
      sql`UPDATE sh_routine SET pausedUntil = ${pausedUntil} WHERE routineId = ${routineId}`;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },
    /** ADR-0021 review SF-8: re-arms a `once` probe routine that hit `machine_draining` so it
     *  retries after drain finishes instead of being permanently retired as `done`. */
    rearmOnce(routineId: string, nextOnceAt: number, resultNote: string): RoutineRow | null {
      return tx(() => {
        const existing = routines.get(routineId);
        if (!existing || existing.scheduleKind !== "once") return null;
        sql`
          UPDATE sh_routine
          SET status = 'active', onceAt = ${nextOnceAt}, lastResult = ${resultNote}
          WHERE routineId = ${routineId} AND scheduleKind = 'once'
        `;
        return routines.get(routineId);
      });
    },
    /**
     * The fire-level gate (§8.2/§11): claims this exact fire (`routine:<id>:<fireTime>`)
     * atomically. False = already processed — the SDK re-dispatched the job, or the alarm
     * replayed it — and the caller must do nothing. Also stamps lastRunAt/lastResult and
     * retires once-routines (a re-armed past onceAt must never fire twice).
     */
    beginFire(routineId: string, operationId: string, initialResult: string): boolean {
      return tx(() => {
        const row = sql<{ status: string; lastFireKey: string | null; scheduleKind: string }>`
          SELECT status, lastFireKey, scheduleKind FROM sh_routine WHERE routineId = ${routineId}
        `[0];
        if (!row || row.status !== "active" || row.lastFireKey === operationId) return false;
        sql`
          UPDATE sh_routine SET lastFireKey = ${operationId}, lastRunAt = ${now()}, lastResult = ${initialResult},
                                outcomeRecorded = 0,
                                status = CASE WHEN scheduleKind = 'once' THEN 'done' ELSE status END
          WHERE routineId = ${routineId}
        `;
        return true;
      });
    },
    /** The run's outcome (explicit no_action, or the settle fallback). Explicit wins. */
    recordOutcome(routineId: string, outcome: string): void {
      sql`
        UPDATE sh_routine SET lastResult = ${outcome}, outcomeRecorded = 1
        WHERE routineId = ${routineId} AND outcomeRecorded = 0
      `;
    },
  };

  const followups = {
    create(input: {
      followupId: string;
      threadId: string;
      dueAt: number;
      reason: string;
      createdBy: "user" | "steward";
      sourceRef: string;
    }): FollowupRow {
      sql`
        INSERT OR IGNORE INTO sh_followup (followupId, threadId, dueAt, reason, createdBy, sourceRef, status, createdAt)
        VALUES (${input.followupId}, ${input.threadId}, ${input.dueAt}, ${input.reason}, ${input.createdBy}, ${input.sourceRef}, 'open', ${now()})
      `;
      return followups.get(input.followupId)!;
    },
    /** ADR-0015: atomic dedup + per-Thread/global/24h-steward cap enforcement inside one tx(). */
    createGuarded(
      input: {
        followupId: string;
        threadId: string;
        dueAt: number;
        reason: string;
        createdBy: "user" | "steward";
        sourceRef: string;
      },
      limits: {
        dedupWindowMs: number;
        maxOpenPerThread: number;
        maxOpenGlobal: number;
        maxStewardPerThread24h: number;
        nowMs: number;
      },
    ):
      | { ok: true; followup: FollowupRow; deduped: boolean }
      | { ok: false; code: "thread_cap" | "global_cap" | "steward_24h_cap" } {
      const normalizeReason = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
      const targetNorm = normalizeReason(input.reason);
      return tx(() => {
        const openOnThread = sql<Record<string, unknown>>`
          SELECT * FROM sh_followup
          WHERE threadId = ${input.threadId} AND status = 'open'
          ORDER BY createdAt, followupId
        `.map(viewFollowup);
        const dup = openOnThread.find(
          (f) => Math.abs(f.dueAt - input.dueAt) <= limits.dedupWindowMs && normalizeReason(f.reason) === targetNorm,
        );
        if (dup) return { ok: true as const, followup: dup, deduped: true };
        if (openOnThread.length >= limits.maxOpenPerThread) {
          return { ok: false as const, code: "thread_cap" as const };
        }
        const openGlobal =
          sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_followup WHERE status = 'open'`[0]?.n ?? 0;
        if (openGlobal >= limits.maxOpenGlobal) {
          return { ok: false as const, code: "global_cap" as const };
        }
        if (input.createdBy === "steward") {
          const since = limits.nowMs - 24 * 3_600_000;
          const steward24h =
            sql<{ n: number }>`
              SELECT COUNT(*) AS n FROM sh_followup
              WHERE threadId = ${input.threadId} AND createdBy = 'steward' AND createdAt >= ${since}
            `[0]?.n ?? 0;
          if (steward24h >= limits.maxStewardPerThread24h) {
            return { ok: false as const, code: "steward_24h_cap" as const };
          }
        }
        sql`
          INSERT OR IGNORE INTO sh_followup (followupId, threadId, dueAt, reason, createdBy, sourceRef, status, createdAt)
          VALUES (${input.followupId}, ${input.threadId}, ${input.dueAt}, ${input.reason}, ${input.createdBy}, ${input.sourceRef}, 'open', ${limits.nowMs})
        `;
        return { ok: true as const, followup: followups.get(input.followupId)!, deduped: false };
      });
    },
    get(followupId: string): FollowupRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_followup WHERE followupId = ${followupId}`[0];
      return row ? viewFollowup(row) : null;
    },
    listByThread(threadId: string): FollowupRow[] {
      return sql<Record<string, unknown>>`SELECT * FROM sh_followup WHERE threadId = ${threadId} ORDER BY createdAt`.map(viewFollowup);
    },
    list(): FollowupRow[] {
      return sql<Record<string, unknown>>`SELECT * FROM sh_followup ORDER BY createdAt, followupId`.map(viewFollowup);
    },
    exists(followupId: string): boolean {
      return sql`SELECT 1 AS one FROM sh_followup WHERE followupId = ${followupId}`.length > 0;
    },
    setScheduleId(followupId: string, scheduleId: string): void {
      sql`UPDATE sh_followup SET scheduleId = ${scheduleId} WHERE followupId = ${followupId}`;
    },
    setStatus(followupId: string, status: FollowupStatus): boolean {
      sql`UPDATE sh_followup SET status = ${status} WHERE followupId = ${followupId}`;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },
    /** The fire gate: only an `open` follow-up fires exactly once (status flips to `fired`). */
    beginFire(followupId: string, initialResult: string): boolean {
      return tx(() => {
        sql`
          UPDATE sh_followup SET status = 'fired', firedAt = ${now()}, lastResult = ${initialResult}, outcomeRecorded = 0
          WHERE followupId = ${followupId} AND status = 'open'
        `;
        return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
      });
    },
    recordOutcome(followupId: string, outcome: string): void {
      sql`
        UPDATE sh_followup SET lastResult = ${outcome}, outcomeRecorded = 1
        WHERE followupId = ${followupId} AND outcomeRecorded = 0
      `;
    },
  };

  const offers = {
    create(input: { offerId: string; spec: RoutineSpecStored; sourceMsg: string; outboundId: string }): RoutineOfferRow {
      sql`
        INSERT OR IGNORE INTO sh_routine_offer (offerId, spec, sourceMsg, status, outboundId, createdAt)
        VALUES (${input.offerId}, ${JSON.stringify(input.spec)}, ${input.sourceMsg}, 'offered', ${input.outboundId}, ${now()})
      `;
      return offers.get(input.offerId)!;
    },
    get(offerId: string): RoutineOfferRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_routine_offer WHERE offerId = ${offerId}`[0];
      return row ? viewOffer(row) : null;
    },
    /** The tap consumes the offer exactly once; false = already handled or unknown. */
    consume(offerId: string, status: "accepted" | "dismissed"): RoutineOfferRow | null {
      const row = offers.get(offerId);
      if (!row || row.status !== "offered") return null;
      sql`UPDATE sh_routine_offer SET status = ${status} WHERE offerId = ${offerId} AND status = 'offered'`;
      return { ...row, status };
    },
  };

  const viewSkillOffer = (r: Record<string, unknown>): SkillOfferRow => ({
    id: r.id as string,
    workerId: r.workerId as string,
    threadId: r.threadId as string,
    deviceId: r.deviceId as string,
    repoId: r.repoId as string,
    target: (r.target === "claude-skill" || r.target === "claude-command" ? r.target : "agents-skill") as RepoSkillTarget,
    offerKind: r.offerKind === "update" ? "update" : "create",
    slug: r.slug as string,
    name: r.name as string,
    description: r.description as string,
    summaryBullets: jsonOrNull<string[]>(r.summaryJson as string | null) ?? [],
    markdown: r.markdown as string,
    evidenceCount: typeof r.evidenceCount === "number" && r.evidenceCount >= 1 ? Math.trunc(r.evidenceCount) : 1,
    evidenceSummary: (r.evidenceSummary as string | null) ?? null,
    baseSha256: (r.baseSha256 as string | null) ?? null,
    status: r.status as SkillOfferStatus,
    savedPath: (r.savedPath as string | null) ?? null,
    savedSha256: (r.savedSha256 as string | null) ?? null,
    failureReason: (r.failureReason as string | null) ?? null,
    createdAt: r.createdAt as number,
    decidedAt: (r.decidedAt as number | null) ?? null,
  });

  const skillOffers = {
    create(input: {
      id?: string;
      workerId: string;
      threadId: string;
      deviceId: string;
      repoId: string;
      target?: RepoSkillTarget;
      offerKind?: SkillOfferKind;
      slug: string;
      name: string;
      description: string;
      summaryBullets: string[];
      markdown: string;
      evidenceCount?: number;
      evidenceSummary?: string | null;
      baseSha256?: string | null;
    }): SkillOfferRow | null {
      const id = input.id ?? `so_${ulid()}`;
      const offerKind: SkillOfferKind = input.offerKind === "update" ? "update" : "create";
      const evidenceCount = Math.max(1, Math.trunc(input.evidenceCount ?? 1));
      sql`
        INSERT OR IGNORE INTO sh_skill_offer (
          id, workerId, threadId, deviceId, repoId, target, offerKind, slug, name, description,
          summaryJson, markdown, evidenceCount, evidenceSummary, baseSha256, status, createdAt
        )
        VALUES (
          ${id}, ${input.workerId}, ${input.threadId}, ${input.deviceId}, ${input.repoId},
          ${input.target ?? "agents-skill"}, ${offerKind}, ${input.slug}, ${input.name}, ${input.description},
          ${JSON.stringify(input.summaryBullets.slice(0, 3))}, ${input.markdown},
          ${evidenceCount}, ${input.evidenceSummary ?? null}, ${input.baseSha256 ?? null}, 'offered', ${now()}
        )
      `;
      return skillOffers.byWorker(input.workerId);
    },
    get(id: string): SkillOfferRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_skill_offer WHERE id = ${id}`[0];
      return row ? viewSkillOffer(row) : null;
    },
    byWorker(workerId: string): SkillOfferRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_skill_offer WHERE workerId = ${workerId}`[0];
      return row ? viewSkillOffer(row) : null;
    },
    listByThread(threadId: string): SkillOfferRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_skill_offer WHERE threadId = ${threadId} ORDER BY createdAt, id
      `.map(viewSkillOffer);
    },
    cooldownStatus(
      threadId: string,
      repoId: string,
      nowMs: number = now(),
    ): { allowed: boolean; reason?: "thread_already_offered" | "repo_24h_cooldown" | "repo_72h_dismiss_backoff" } {
      const onThread = sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_skill_offer WHERE threadId = ${threadId}`[0]!.n;
      if (onThread > 0) return { allowed: false, reason: "thread_already_offered" };
      const recent = sql<Record<string, unknown>>`
        SELECT * FROM sh_skill_offer WHERE repoId = ${repoId} ORDER BY createdAt DESC, id DESC LIMIT 2
      `.map(viewSkillOffer);
      if (recent.length > 0) {
        const latest = recent[0]!;
        if (recent.length >= 2 && recent[0]!.status === "dismissed" && recent[1]!.status === "dismissed") {
          if (nowMs - latest.createdAt < 72 * 3_600_000) {
            return { allowed: false, reason: "repo_72h_dismiss_backoff" };
          }
        }
        if (nowMs - latest.createdAt < 24 * 3_600_000) {
          return { allowed: false, reason: "repo_24h_cooldown" };
        }
      }
      return { allowed: true };
    },
    beginSave(id: string): SkillOfferRow | null {
      sql`
        UPDATE sh_skill_offer SET status = 'saving', failureReason = NULL
        WHERE id = ${id} AND status IN ('offered', 'failed')
      `;
      if (sql<{ n: number }>`SELECT changes() AS n`[0]!.n === 0) return null;
      return skillOffers.get(id);
    },
    markSaved(id: string, savedPath: string, savedSha256: string): SkillOfferRow | null {
      sql`
        UPDATE sh_skill_offer
        SET status = 'saved', savedPath = ${savedPath}, savedSha256 = ${savedSha256},
            failureReason = NULL, decidedAt = ${now()}
        WHERE id = ${id}
      `;
      return skillOffers.get(id);
    },
    markFailed(id: string, failureReason: string): SkillOfferRow | null {
      sql`
        UPDATE sh_skill_offer
        SET status = 'failed', failureReason = ${failureReason.slice(0, 240)}, decidedAt = ${now()}
        WHERE id = ${id}
      `;
      return skillOffers.get(id);
    },
    dismiss(id: string): SkillOfferRow | null {
      sql`
        UPDATE sh_skill_offer SET status = 'dismissed', decidedAt = ${now()}
        WHERE id = ${id} AND status IN ('offered', 'failed')
      `;
      if (sql<{ n: number }>`SELECT changes() AS n`[0]!.n === 0) return null;
      return skillOffers.get(id);
    },
  };

  // ---- the reducer (steward.md §5) ----------------------------------------------------------------


  /** The terminal broken paths (event, rejected start, and snapshot reconciliation) agree. */
  function recordBrokenQuestion(worker: WorkerRow, qid: string, text: string): void {
    // A cmd_result and its failure event can describe the same terminal transition.
    if (questions.openForWorker(worker.workerId).some(q => q.kind === 'failure')) return;
    questions.insert({ qid, threadId: worker.threadId, workerId: worker.workerId, text, kind: 'failure' });
    timeline.add(worker.threadId, 'question', text, { qid, workerId: worker.workerId });
    sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
    notifications.queue(`question:${qid}`, 'failure_push', worker.threadId, worker.workerId, qid);
    if (isDirectReadonlyWorker(worker)) return;
    wakes.queue('event', `question:${qid}`, eventWakeText({
      thread: threads.get(worker.threadId), worker, machine: machines.get(worker.deviceId),
      report: null, settled: { outcome: 'broken', errorClass: null, text }, notified: true, questionId: qid,
    }), { priority: 'high', threadId: worker.threadId });
  }

  /**
   * Thread derived state (steward.md §5.2): a pure function recomputed after every change,
   * never set by the LLM or the user. `unread` is set where the news lands, cleared on read.
   */
  function recomputeThreadState(threadId: string): void {
    const tsNow = now();
    sql`
      UPDATE sh_thread SET state = CASE
        WHEN EXISTS (
          SELECT 1 FROM sh_worker w
          WHERE w.threadId = sh_thread.threadId
            AND (
              w.state IN ('queued', 'starting', 'running', 'recovering')
              OR w.gateStatus IN ('checking_local', 'pending_review', 'repairing')
            )
        ) OR EXISTS (
          SELECT 1 FROM sh_parallel_group pg
          WHERE pg.threadId = sh_thread.threadId
            AND pg.status IN ('awaiting_architect', 'running', 'premerging')
        ) THEN 'running'
        WHEN EXISTS (
          SELECT 1 FROM sh_question q WHERE q.threadId = sh_thread.threadId AND q.status = 'open'
        ) OR EXISTS (
          SELECT 1 FROM sh_proposal pr WHERE pr.threadId = sh_thread.threadId AND pr.status = 'pending_owner' AND pr.expiresAt > ${tsNow}
        ) THEN 'waiting_you'
        ELSE 'idle'
      END, lastActivityAt = ${tsNow}
      WHERE threadId = ${threadId}
    `;
  }


  const profilesAndArtifacts = createProfilesAndArtifacts({
    sql,
    tx,
    now,
    machines,
    repos,
    cooldowns,
    isDeviceDraining: deps.isDeviceDraining,
    onArtifactStored: (stored) => {
      pendingStoredArtifactIds.push(stored.artifactId);
      if (txDepth === 0) flushStoredArtifacts();
    },
  });

  const consults = createConsultations({
    sql,
    tx,
    now,
    worker: workers.get,
    thread: threads.get,
    role: roles.get,
    report: reports.latestForWorker,
    site: (repo, device) => !!repos.get(repo, device) && !!machines.get(device)?.online,
    withdraw: workers.settleWithdrawnStart,
    takeover: takeovers.occupied,
    artifact: profilesAndArtifacts.artifacts.store,
    note: (id, text, refs) => timeline.add(id, "note", text, refs),
    ask: (threadId, qid, text) => questions.insert({ threadId, qid, text }),
  });
  const committeesAndAdvisor = createCommitteesAndAdvisor({
    reserveAdvisor(workerId, requestId, targetId) {
      const w = workers.get(workerId)!;
      const t = threads.get(w.threadId)!;
      const report = reports.latestForWorker(workerId);
      return !!consults.reserve({
        threadId: t.threadId,
        requestId,
        kind: "consult",
        sourceKind: "worker",
        sourceId: workerId,
        targetKind: "readonly_worker",
        targetId,
        subjectRevision: revisionOf(report),
        reservedCost: workerReserve,
        scope: consultScope(w, t, report, "consult"),
      });
    },
    tx,
    queueCouncil(threadId,id,text) {
      wakes.queue("event","committee:"+id,text,{priority:"normal",threadId,operationId:"event:council:"+id,autoHops:(threads.get(threadId)?.autoHops ?? 0)+1});
      timeline.add(threadId,"note","Council · "+id+" 已完成",{committeeId:id});
    },
    sql,
    now,
    machines,
    repos,
    cooldowns,
    profiles: profilesAndArtifacts.profiles,
    isDeviceDraining: deps.isDeviceDraining,
    artifacts: profilesAndArtifacts.artifacts,
    workers,
    threads,
    timelineAdd: (threadId, kind, text, refs) => timeline.add(threadId, kind, text, refs ?? null),
  });

  const qualityGates = createQualityGates({ sql, now });
  const baseParallelGroups = createParallelGroups({ sql, now });
  const parallelGroups = {
    ...baseParallelGroups,
    setLegWorkerIds(groupId: string, legWorkerIds: string[]): void {
      sql`UPDATE sh_parallel_group SET legWorkerIdsJson = ${JSON.stringify(legWorkerIds)} WHERE groupId = ${groupId}`;
    },
    replaceLegWorker(groupId: string, oldWorkerId: string, newWorkerId: string): boolean {
      const g = baseParallelGroups.get(groupId);
      if (!g) return false;
      if (g.architectWorkerId === oldWorkerId) {
        sql`UPDATE sh_parallel_group SET architectWorkerId = ${newWorkerId} WHERE groupId = ${groupId}`;
        return true;
      }
      if (!g.legWorkerIds.includes(oldWorkerId)) return false;
      const next = g.legWorkerIds.map((id) => (id === oldWorkerId ? newWorkerId : id));
      sql`UPDATE sh_parallel_group SET legWorkerIdsJson = ${JSON.stringify(next)} WHERE groupId = ${groupId}`;
      return true;
    },
    setWinner(groupId: string, winnerWorkerId: string) {
      return tx(() => {
        const before = baseParallelGroups.get(groupId);
        if (!before || before.status === "cancelled") return null;
        if (before.winnerWorkerId) return before;
        const updated = baseParallelGroups.setWinner(groupId, winnerWorkerId);
        if (!updated) return null;
        const winner = workers.get(winnerWorkerId);
        const latestReport = reports.latestForWorker(winnerWorkerId);
        const gateStatus = winner?.gateStatus ?? "none";
        if (
          winner &&
          winner.mode === "write" &&
          latestReport?.status === "done" &&
          (gateStatus === "none" || gateStatus === "passed")
        ) {
          threadDeps.satisfyByReportDone({
            upstreamThreadId: updated.threadId,
            satisfiedReason: `group:${groupId}:winner:${winnerWorkerId}`,
            inTx: true,
          });
        }
        return updated;
      });
    },
  };


  const recipes = createSquadRecipeStore({ sql, tx, now });

  const { applyPendingEvents } = createLedgerEventReducer({
    consults,
    sql,
    tx,
    now,
    machines,
    repos,
    cooldowns,
    telemetry,
    committeesAndAdvisor,
    profilesAndArtifacts,
    qualityGates,
    recipes,
    parallelGroups,
    threads,
    workers,
    proposals,
    questions,
    timeline,
    notifications,
    wakes,
    prConsent,
    recordModelObservations,
    recordBrokenQuestion,
    recomputeThreadState,
    satisfyReportDoneDeps: (upstreamThreadId, satisfiedReason, eventAt) => {
      threadDeps.satisfyByReportDone({ upstreamThreadId, satisfiedReason, eventAt, inTx: true });
    },
    isDeviceDraining: deps.isDeviceDraining,
    appendApiEvent: (ev) => { apiEvents.append(ev); },
  });

  const { views, debug } = createLedgerViews({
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
  });

  const retention = createRetentionStore({ sql, tx, now });

  const { projects, deps: threadDeps } = createProjectStores({
    sql,
    tx,
    now,
    getThread: (threadId) => threads.get(threadId),
    getRoleStatus: (roleId) => roles.get(roleId)?.status ?? null,
    hasProfile: (profileId) => profilesAndArtifacts.profiles.get(profileId) !== null,
    getArtifactKind: (artifactId) => profilesAndArtifacts.artifacts.get(artifactId)?.kind ?? null,
    timelineAdd: (threadId, kind, text, refs) => timeline.add(threadId, kind, text, refs ?? null),
  });

  const roleSkills = createRoleSkillsStore({
    sql,
    tx,
    now,
    getRoleStatus: (roleId) => roles.get(roleId)?.status ?? null,
  });

  return {
    playbook,
    continuation,
    takeovers, isThreadTakenOver: takeovers.occupied,
    machines, machineStatus, offlineDispatches, repos, threads, workers, reports, questions, timeline, notifications, outbound, retention,
    runs, ownerInputs, webRequests, wakes, notes, budget, telemetry, routines, followups, offers, skillOffers, handoff, proposals, cooldowns, inboundSources, skippedEvents, views, applyPendingEvents, recomputeThreadState, debug,
    prConsent, search,
    profiles: profilesAndArtifacts.profiles,
    artifacts: profilesAndArtifacts.artifacts,
    consults,
    committees: committeesAndAdvisor.committees,
    advisorProposalForSpawnedWorker: committeesAndAdvisor.advisorProposalForSpawnedWorker,
    qualityGates,
    parallelGroups,
    roles,
    roleSuggestions,
    inboundRoutes,
    projects,
    deps: threadDeps,
    roleSkills,
    quietPolicy,
    autoHandoffPolicy,
    apiTokens,
    apiEvents,
    artifactShares,
    evidenceSql: sql,
    recipes,
    onArtifactStored(listener: (artifactId: string) => void): () => void {
      artifactStoredListeners.add(listener);
      return () => {
        artifactStoredListeners.delete(listener);
      };
    },
    tx,
  };
}

export type Ledger = ReturnType<typeof createLedger>;
