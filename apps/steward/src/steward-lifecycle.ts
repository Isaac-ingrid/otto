// Thread archiving and three-way stop orchestration extracted from steward.ts (ADR-0001/0003).
import { cleanupImpact } from "./thread-cleanup.ts";
import type { Dispatcher } from "./dispatch.ts";
import { ACTIVE_WORKER_STATES, type Ledger, type WorkerRow } from "./ledger.ts";
import type { PrWatchService } from "./pr-watch.ts";
import { isWarmGateActive } from "./quality-gates.ts";
import type { RoutineService } from "./routines.ts";
import type { StewardEnqueueFn } from "./steward-types.ts";
import { WorkspaceError } from "./workspace.ts";
import type {
  ThreadArchiveInput,
  ThreadArchiveResult,
  ThreadCleanupPolicy,
  ThreadStopInput,
  ThreadStopResult,
  WorkerStopInput,
  WorkerStopOutcome,
  WorkerStopResult,
} from "./workspace-api.ts";

export interface ArchiveSessionAbortOptions {
  preserveSession?: string;
  preserveOperationId?: string;
}

export interface StewardLifecycleDeps {
  isDeviceOnline(deviceId: string): boolean;
  ctx: DurableObjectState;
  ledger: Ledger;
  dispatcher: Dispatcher;
  prWatches: PrWatchService;
  routineService: RoutineService;
  enqueue: StewardEnqueueFn;
  notifyWorkspaces: () => void;
  logChannel: (reason: string, detail: string) => void;
  abortThreadSession?: (threadId: string, piSessionId: string, opts?: ArchiveSessionAbortOptions) => Promise<void>;
  onThreadArchivedBlockingDownstreams?: (upstreamThreadId: string, edges: import("./ledger.ts").ThreadDepRow[]) => Promise<void> | void;
}

interface ArchiveCleanupPlan {
  commands: Array<{ cmdId: string; workerId: string; deviceId: string; force: boolean }>;
  alreadyQueued: string[];
  keptWorkers: string[];
}

export class StewardLifecycleService {
  readonly #archiveInFlightByKey = new Map<string, { reqSig: string; promise: Promise<ThreadArchiveResult> }>();
  readonly #archiveInFlightByThread = new Map<string, Promise<unknown>>();
  readonly #stopWorkerInFlight = new Map<string, { reqSig: string; promise: Promise<WorkerStopResult> }>();
  readonly #stopThreadInFlight = new Map<string, { reqSig: string; promise: Promise<ThreadStopResult> }>();

  constructor(private readonly deps: StewardLifecycleDeps) {}

  private pendingArchiveRequestsFor(threadId: string, excludeKey?: string): Array<{ id: string; hasPlan: boolean }> {
    const matches: Array<{ id: string; hasPlan: boolean }> = [];
    for (const row of this.deps.ledger.webRequests.pending()) {
      if (!row.id.startsWith("archive:") || row.id === excludeKey) continue;
      try {
        const pending = JSON.parse(row.payload) as { req?: string; cleanupPlan?: ArchiveCleanupPlan };
        if (!pending.req) continue;
        const req = JSON.parse(pending.req) as { threadId?: string; archived?: boolean };
        if (req.threadId === threadId && req.archived === true) {
          matches.push({ id: row.id, hasPlan: Boolean(pending.cleanupPlan) });
        }
      } catch {
        // Ignore malformed pending archive payloads.
      }
    }
    return matches;
  }

  async archiveThread(input: ThreadArchiveInput, opts?: ArchiveSessionAbortOptions): Promise<ThreadArchiveResult> {
    const key = `archive:${input.id}`;
    const policy: ThreadCleanupPolicy = input.cleanupPolicy ?? "auto";
    const reqSig = JSON.stringify({
      threadId: input.threadId,
      archived: input.archived,
      cleanupPolicy: policy,
    });

    const existingKey = this.#archiveInFlightByKey.get(key);
    if (existingKey) {
      if (existingKey.reqSig !== reqSig) throw new WorkspaceError("id_conflict", 409);
      return existingKey.promise;
    }

    while (this.#archiveInFlightByThread.has(input.threadId)) {
      await this.#archiveInFlightByThread.get(input.threadId)?.catch(() => {});
    }

    const previous = this.deps.ledger.webRequests.get(key);
    let savedPlan: ArchiveCleanupPlan | undefined;
    if (previous) {
      const parsed = JSON.parse(previous.payload) as { req?: string; res?: ThreadArchiveResult; cleanupPlan?: ArchiveCleanupPlan };
      if (parsed.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
      if (previous.status === "done" && parsed.res) return parsed.res;
      savedPlan = parsed.cleanupPlan;
    }

    if (input.archived && this.deps.ledger.isThreadTakenOver(input.threadId)) throw new WorkspaceError("owner_takeover",409);
    const thread = this.deps.ledger.threads.get(input.threadId);
    if (!thread) throw new WorkspaceError("thread_not_found", 404);
    if (thread.deleting) throw new WorkspaceError("thread_deleting", 409);
    if (input.archived && input.revision && !savedPlan) {
      const current = cleanupImpact(this.deps.ledger, thread, Date.now(), this.deps.isDeviceOnline);
      if (!current.canArchive || input.revision !== current.revision) throw new WorkspaceError("impact_changed", 409);
    }
    if (input.archived && thread.archiving && !savedPlan && this.pendingArchiveRequestsFor(thread.threadId, key).some((r) => r.hasPlan)) {
      throw new WorkspaceError("thread_archived", 409);
    }

    if (!input.archived) {
      const res: ThreadArchiveResult = {
        id: input.id,
        threadId: thread.threadId,
        archived: false,
        cleanedWorkers: [],
        queuedWorkers: [],
        keptWorkers: [],
      };
      const changed = Boolean(thread.archived || thread.archiving);
      this.deps.ledger.tx(() => {
        if (changed) {
          this.deps.ledger.threads.setArchived(thread.threadId, false);
          if (thread.archiving) {
            for (const pending of this.pendingArchiveRequestsFor(thread.threadId, key)) {
              this.deps.ledger.webRequests.abandon(pending.id);
            }
            this.deps.ledger.workers.resetUnqueuedCleaningWorktrees(thread.threadId);
          }
          this.deps.ledger.timeline.add(
            thread.threadId,
            "note",
            "Thread 已取消归档（后续派发将自动开启新棒会话）",
            { unarchived: true },
          );
        }
        this.deps.ledger.webRequests.finish(key, JSON.stringify({ req: reqSig, res }));
      });
      this.deps.logChannel("thread_unarchived", thread.threadId);
      if (changed) this.deps.notifyWorkspaces();
      return res;
    }

    if (thread.archived) {
      const res: ThreadArchiveResult = {
        id: input.id,
        threadId: thread.threadId,
        archived: true,
        cleanedWorkers: [],
        queuedWorkers: [],
        keptWorkers: [],
      };
      this.deps.ledger.tx(() => {
        this.deps.ledger.webRequests.finish(key, JSON.stringify({ req: reqSig, res }));
      });
      return res;
    }

    const planCleanup = (): ArchiveCleanupPlan => {
      const workers = this.deps.ledger.workers.listByThread(thread.threadId);
      const activeWorkers = workers.filter(
        (w) =>
          (ACTIVE_WORKER_STATES as readonly string[]).includes(w.state) ||
          w.gateStatus === "checking_local" ||
          w.gateStatus === "pending_review" ||
          w.gateStatus === "repairing",
      );
      const activeGroups = this.deps.ledger.parallelGroups
        .listByThread(thread.threadId)
        .filter((g) => g.status === "awaiting_architect" || g.status === "running" || g.status === "premerging");
      if (activeWorkers.length > 0 || activeGroups.length > 0) {
        throw new WorkspaceError("thread_active", 409, {
          activeWorkers: activeWorkers.map((w) => w.workerId),
          ...(activeGroups.length > 0 ? { activeParallelGroups: activeGroups.map((g) => g.groupId) } : {}),
        });
      }

      const toClean: Array<{ worker: WorkerRow; force: boolean }> = [];
      const keptWorkers: string[] = [];
      const alreadyQueued: string[] = [];
      const unmergedWorkers: Array<{
        workerId: string;
        branch: string | null;
        ahead: number | null;
        dirty: number | null;
        cleanupBlocked: boolean;
      }> = [];

      for (const w of workers) {
        const repo = w.repoId ? this.deps.ledger.repos.get(w.repoId, w.deviceId) : null;
        if (!w.repoId || repo?.capabilityKind === "plain" || repo?.writeIsolation === "in-place") {
          if (w.worktreeStatus !== "none") this.deps.ledger.workers.setWorktreeStatus(w.workerId, "none");
          continue;
        }
        const status = w.worktreeStatus ?? "active";
        if (status === "cleaned" || status === "none") continue;
        if (status === "cleaning") {
          alreadyQueued.push(w.workerId);
          continue;
        }
        if (w.mode === "readonly") {
          toClean.push({ worker: w, force: false });
          continue;
        }
        if (w.sessionId === null && w.branch === null) {
          this.deps.ledger.workers.setWorktreeStatus(w.workerId, "none");
          continue;
        }
        const latestGit = this.deps.ledger.reports.latestForWorker(w.workerId)?.git ?? null;
        const prUrl = this.deps.ledger.prConsent.branchState(w.workerId).url;
        const isPushedClean =
          (latestGit?.pushed === true && latestGit.dirty === 0) ||
          (prUrl !== null && (latestGit?.dirty ?? 0) === 0);
        const isZeroChanges = latestGit !== null && latestGit.ahead === 0 && latestGit.dirty === 0;
        if (status !== "cleanup_blocked" && (isPushedClean || isZeroChanges)) {
          toClean.push({ worker: w, force: false });
          continue;
        }
        if (policy === "auto") {
          unmergedWorkers.push({
            workerId: w.workerId,
            branch: w.branch,
            ahead: latestGit?.ahead ?? null,
            dirty: latestGit?.dirty ?? null,
            cleanupBlocked: status === "cleanup_blocked",
          });
        } else if (policy === "force") {
          toClean.push({ worker: w, force: true });
        } else {
          keptWorkers.push(w.workerId);
        }
      }

      if (unmergedWorkers.length > 0) {
        throw new WorkspaceError("worktree_unmerged", 409, { unmergedWorkers });
      }

      return {
        commands: toClean.map(({ worker, force }) => ({
          cmdId: `cleanup:${thread.threadId}:${worker.workerId}:${input.id}`,
          workerId: worker.workerId,
          deviceId: worker.deviceId,
          force,
        })),
        alreadyQueued,
        keptWorkers,
      };
    };

    const runArchive = async (): Promise<ThreadArchiveResult> => {
      const cleanupPlan = savedPlan ?? planCleanup();
      if (!savedPlan) {
        // Reserve admission and record cleanup intent before marking any Worker as cleaning.
        this.deps.ledger.tx(() => {
          this.deps.ledger.threads.setArchiving(thread.threadId, true);
          this.deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig, cleanupPlan }));
          for (const item of cleanupPlan.commands) {
            this.deps.ledger.workers.setWorktreeStatus(item.workerId, "cleaning");
          }
        });
      }

      const cleanedWorkers: string[] = [];
      const queuedWorkers: string[] = [...cleanupPlan.alreadyQueued];
      const keptWorkers = cleanupPlan.keptWorkers;
      // enqueue looks up cmdId first: replay skips existing rows and inserts only missing work.
      for (const { cmdId, workerId, deviceId, force } of cleanupPlan.commands) {
        const { state } = await this.deps.enqueue(
          deviceId,
          "cleanup_worktree",
          { workerId, ...(force ? { force: true } : {}) },
          { workerId, notAfter: null, cmdId },
        );
        if (state === "queued") queuedWorkers.push(workerId);
        else cleanedWorkers.push(workerId);
      }

      const cancelledFollowups: string[] = [];
      for (const f of this.deps.ledger.followups.listByThread(thread.threadId)) {
        if (f.status !== "open") continue;
        const cancelled = await this.deps.routineService.cancel(f.followupId);
        if (cancelled.ok) cancelledFollowups.push(f.followupId);
      }
      const cancelledPrWatches: string[] = [];
      for (const w of this.deps.prWatches.list()) {
        if (w.threadId !== thread.threadId || w.status !== "active") continue;
        if (this.deps.prWatches.cancel(w.id)) cancelledPrWatches.push(w.id);
      }
      const expiredProposals = this.deps.ledger.proposals.cancelOpenForThread(
        thread.threadId,
        "Thread 已归档",
        "user:thread_archive",
      );

      // Re-read the latest Thread binding (an in-flight create before `setArchiving` may have just committed).
      const latestThread = this.deps.ledger.threads.get(thread.threadId);
      if (latestThread?.piSessionId && this.deps.abortThreadSession) {
        await this.deps.abortThreadSession(latestThread.threadId, latestThread.piSessionId, opts);
      }

      const res: ThreadArchiveResult = {
        id: input.id,
        threadId: thread.threadId,
        archived: true,
        cleanedWorkers,
        queuedWorkers,
        keptWorkers,
        ...(cancelledFollowups.length > 0 ? { cancelledFollowups } : {}),
        ...(cancelledPrWatches.length > 0 ? { cancelledPrWatches } : {}),
        ...(expiredProposals.length > 0 ? { expiredProposals } : {}),
      };
      const notes: string[] = [];
      if (cleanedWorkers.length > 0) notes.push(`下发清理 ${cleanedWorkers.length} 个工作树`);
      if (queuedWorkers.length > 0) notes.push(`离线排队清理 ${queuedWorkers.length} 个工作树`);
      if (keptWorkers.length > 0) notes.push(`保留 ${keptWorkers.length} 个工作树`);
      if (cancelledFollowups.length > 0) notes.push(`取消 ${cancelledFollowups.length} 条挂起跟进`);
      if (cancelledPrWatches.length > 0) notes.push(`停止 ${cancelledPrWatches.length} 项 PR 盯盘`);
      if (expiredProposals.length > 0) notes.push(`关闭 ${expiredProposals.length} 项待确认探针`);

      let staleDownstreamEdges: import("./ledger.ts").ThreadDepRow[] = [];
      this.deps.ledger.tx(() => {
        staleDownstreamEdges = this.deps.ledger.deps.blockingByUpstream(thread.threadId);
        this.deps.ledger.questions.closeOpen(thread.threadId, "Thread 已归档");
        this.deps.ledger.threads.setArchived(thread.threadId, true);
        this.deps.ledger.timeline.add(
          thread.threadId,
          "note",
          `Thread 已归档${notes.length > 0 ? `（${notes.join("，")}）` : ""}`,
          {
            archived: true,
            policy,
            cleanedWorkers,
            queuedWorkers,
            keptWorkers,
            cancelledFollowups,
            cancelledPrWatches,
            expiredProposals,
          },
        );
        this.deps.ledger.webRequests.finish(key, JSON.stringify({ req: reqSig, res }));
      });
      if (staleDownstreamEdges.length > 0 && this.deps.onThreadArchivedBlockingDownstreams) {
        await this.deps.onThreadArchivedBlockingDownstreams(thread.threadId, staleDownstreamEdges);
      }
      this.deps.logChannel("thread_archived", `${thread.threadId} policy=${policy}`);
      this.deps.notifyWorkspaces();
      return res;
    };

    const promise = runArchive().finally(() => {
      this.#archiveInFlightByKey.delete(key);
      if (this.#archiveInFlightByThread.get(input.threadId) === promise) {
        this.#archiveInFlightByThread.delete(input.threadId);
      }
    });
    this.#archiveInFlightByKey.set(key, { reqSig, promise });
    this.#archiveInFlightByThread.set(input.threadId, promise);
    return promise;
  }

  /** Boot-time recovery for Threads left in `archiving = 1` across a crash/eviction (B1). */
  async recoverPendingArchives(): Promise<void> {
    const claimedThreads = new Set<string>();
    for (const pending of this.deps.ledger.webRequests.pending()) {
      if (!pending.id.startsWith("archive:")) continue;
      const reqId = pending.id.slice("archive:".length);
      try {
        const parsed = JSON.parse(pending.payload) as {
          req?: string;
        };
        if (!parsed.req) continue;
        const req = JSON.parse(parsed.req) as { threadId?: string; archived?: boolean; cleanupPolicy?: ThreadCleanupPolicy };
        if (!req.threadId || req.archived !== true) continue;
        if (this.deps.ledger.isThreadTakenOver(req.threadId)) continue;
        claimedThreads.add(req.threadId);
        await this.archiveThread({ id: reqId, threadId: req.threadId, archived: true, cleanupPolicy: req.cleanupPolicy ?? "auto" });
      } catch (err) {
        this.deps.logChannel("archive_recover_failed", `${pending.id} ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const thread of this.deps.ledger.threads.listArchiving()) {
      // A failed replay must not be finalized by a different request with a different plan.
      if (this.deps.ledger.isThreadTakenOver(thread.threadId)) continue;
      if (claimedThreads.has(thread.threadId)) continue;
      try {
        await this.archiveThread({
          id: `recover-${thread.threadId}`,
          threadId: thread.threadId,
          archived: true,
          cleanupPolicy: "keep",
        });
      } catch (err) {
        this.deps.logChannel("archive_recover_failed", `${thread.threadId} ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async stopWorkerCore(worker: WorkerRow, cmdId: string): Promise<WorkerStopOutcome> {
    if (worker.state === "idle" || worker.state === "broken") return "already_stopped";
    if (worker.state === "lost") return "unreachable";
    const outcome = await this.deps.dispatcher.interruptWorker({
      workerId: worker.workerId,
      provenance: "web_direct",
      cmdId,
    });
    if (outcome.kind === "refused") return "already_stopped";
    if (outcome.withdrawn) return "withdrawn";
    return outcome.machineOffline ? "interrupt_queued_offline" : "interrupt_sent";
  }

  async stopWorkerByOwner(input: WorkerStopInput): Promise<WorkerStopResult> {
    const key = `wstop:${input.id}`;
    const reqSig = JSON.stringify({ workerId: input.workerId });
    const existing = this.#stopWorkerInFlight.get(key);
    if (existing) {
      if (existing.reqSig !== reqSig) throw new WorkspaceError("id_conflict", 409);
      return existing.promise;
    }
    const previous = this.deps.ledger.webRequests.get(key);
    if (previous) {
      const parsed = JSON.parse(previous.payload) as { req?: string; res?: WorkerStopResult };
      if (parsed.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
      if (previous.status === "done" && parsed.res) return parsed.res;
    }
    const worker = this.deps.ledger.workers.get(input.workerId);
    if (!worker) throw new WorkspaceError("worker_not_found", 404);
    const work = (async (): Promise<WorkerStopResult> => {
      const outcome = await this.stopWorkerCore(worker, key);
      const res: WorkerStopResult = {
        ok: true,
        id: input.id,
        workerId: worker.workerId,
        threadId: worker.threadId,
        outcome,
      };
      this.deps.ledger.tx(() => {
        this.deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig, res }));
        this.deps.ledger.webRequests.complete(key);
      });
      this.deps.logChannel("web_worker_stopped", `${worker.workerId}:${outcome}`);
      this.deps.notifyWorkspaces();
      return res;
    })().finally(() => {
      this.#stopWorkerInFlight.delete(key);
    });
    this.#stopWorkerInFlight.set(key, { reqSig, promise: work });
    return work;
  }

  async stopThreadByOwner(input: ThreadStopInput): Promise<ThreadStopResult> {
    const key = `tstop:${input.id}`;
    const reqSig = JSON.stringify({
      threadId: input.threadId,
      stopWorkers: Boolean(input.stopWorkers),
      cancelFollowups: Boolean(input.cancelFollowups),
      cancelPrWatches: Boolean(input.cancelPrWatches),
      expireProposals: Boolean(input.expireProposals),
      pauseRoutines: Boolean(input.pauseRoutines),
      ...(input.cancelOrchestration !== undefined ? { cancelOrchestration: Boolean(input.cancelOrchestration) } : {}),
    });
    const existing = this.#stopThreadInFlight.get(key);
    if (existing) {
      if (existing.reqSig !== reqSig) throw new WorkspaceError("id_conflict", 409);
      return existing.promise;
    }
    const previous = this.deps.ledger.webRequests.get(key);
    if (previous) {
      const parsed = JSON.parse(previous.payload) as { req?: string; res?: ThreadStopResult };
      if (parsed.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
      if (previous.status === "done" && parsed.res) return parsed.res;
    }
    const thread = this.deps.ledger.threads.get(input.threadId);
    if (!thread) throw new WorkspaceError("thread_not_found", 404);

    const consultWorkers = (input.stopWorkers || input.cancelOrchestration)
      ? this.deps.ledger.consults.stop(thread.threadId) : [];
    const work = (async (): Promise<ThreadStopResult> => {
      const workers: Array<{ workerId: string; outcome: WorkerStopOutcome }> = [];
      if (input.stopWorkers || consultWorkers.length) {
        for (const w of this.deps.ledger.workers.listByThread(thread.threadId)) {
          if (!input.stopWorkers && !consultWorkers.includes(w.workerId)) continue;
          if (!(ACTIVE_WORKER_STATES as readonly string[]).includes(w.state)) continue;
          const outcome = await this.stopWorkerCore(w, `${key}:${w.workerId}`);
          workers.push({ workerId: w.workerId, outcome });
        }
      }

      const cancelledFollowups: string[] = [];
      if (input.cancelFollowups) {
        for (const f of this.deps.ledger.followups.listByThread(thread.threadId)) {
          if (f.status !== "open") continue;
          const cancelled = await this.deps.routineService.cancel(f.followupId);
          if (cancelled.ok) cancelledFollowups.push(f.followupId);
        }
      }

      const cancelledPrWatches: string[] = [];
      if (input.cancelPrWatches) {
        for (const w of this.deps.prWatches.list()) {
          if (w.threadId !== thread.threadId || w.status !== "active") continue;
          if (this.deps.prWatches.cancel(w.id)) cancelledPrWatches.push(w.id);
        }
      }

      const expiredProposals = input.expireProposals
        ? this.deps.ledger.proposals.cancelOpenForThread(thread.threadId, "已手动取消挂起探针确认", "user:thread_stop")
        : [];

      const pausedRoutines: string[] = [];
      if (input.pauseRoutines) {
        for (const r of this.deps.ledger.routines.list()) {
          if (r.threadId !== thread.threadId || r.status !== "active") continue;
          const paused = await this.deps.routineService.pause(r.routineId, true);
          if (paused.ok) pausedRoutines.push(r.routineId);
        }
      }

      const cancelledGates: string[] = [];
      const cancelledParallelGroups: string[] = [];
      const cancelledCommittees: string[] = [];
      if (input.cancelOrchestration) {
        for (const w of this.deps.ledger.workers.listByThread(thread.threadId)) {
          if (isWarmGateActive(w.gateStatus) || w.gateStatus === "escalated") {
            this.deps.ledger.workers.setGateState(w.workerId, { gateStatus: "none" });
            this.deps.ledger.questions.close(`gate:${w.workerId}`, "owner_cancelled");
            cancelledGates.push(w.workerId);
          }
        }
        this.deps.ledger.qualityGates.cancelForThread(thread.threadId);
        for (const gid of this.deps.ledger.parallelGroups.cancelActiveForThread(thread.threadId)) {
          this.deps.ledger.questions.close(`race:${gid}`, "owner_cancelled");
          cancelledParallelGroups.push(gid);
        }
        for (const cid of this.deps.ledger.committees.cancelActiveForThread(thread.threadId)) {
          cancelledCommittees.push(cid);
        }
        this.deps.ledger.recomputeThreadState(thread.threadId);
      }

      const planNotes: string[] = [];
      if (cancelledGates.length > 0) planNotes.push(`强制结束 ${cancelledGates.length} 项质量门禁`);
      if (cancelledParallelGroups.length > 0) planNotes.push(`强制结束 ${cancelledParallelGroups.length} 个并行编排组`);
      if (cancelledCommittees.length > 0) planNotes.push(`结束 ${cancelledCommittees.length} 项会诊`);
      if (cancelledFollowups.length > 0) planNotes.push(`取消 ${cancelledFollowups.length} 条待触发跟进`);
      if (cancelledPrWatches.length > 0) planNotes.push(`停止 ${cancelledPrWatches.length} 项 PR 盯盘`);
      if (expiredProposals.length > 0) planNotes.push(`关闭 ${expiredProposals.length} 项待确认探针`);
      if (pausedRoutines.length > 0) planNotes.push(`暂停 ${pausedRoutines.length} 项关联例行任务`);
      if (planNotes.length > 0) {
        this.deps.ledger.timeline.add(thread.threadId, "note", `已手动收口事项计划：${planNotes.join("，")}`, {
          cancelledFollowups,
          cancelledPrWatches,
          expiredProposals,
          pausedRoutines,
        });
      }

      const res: ThreadStopResult = {
        ok: true,
        id: input.id,
        threadId: thread.threadId,
        workers,
        cancelledFollowups,
        cancelledPrWatches,
        expiredProposals,
        pausedRoutines,
        ...(input.cancelOrchestration ? { cancelledGates, cancelledParallelGroups, cancelledCommittees } : {}),
      };
      this.deps.ledger.tx(() => {
        this.deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig, res }));
        this.deps.ledger.webRequests.complete(key);
      });
      this.deps.logChannel(
        "web_thread_stopped",
        `${thread.threadId} workers=${workers.length} followups=${cancelledFollowups.length} watches=${cancelledPrWatches.length} routines=${pausedRoutines.length}`,
      );
      this.deps.notifyWorkspaces();
      return res;
    })().finally(() => {
      this.#stopThreadInFlight.delete(key);
    });
    this.#stopThreadInFlight.set(key, { reqSig, promise: work });
    return work;
  }
}
