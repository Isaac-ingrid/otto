// PR failure/feedback diagnosis, zero-checkout blind review, ambient repo skill triage,
// and worktree audit/cleanup helpers extracted from steward.ts.
import { ulid, type WorktreeCleanupArgs } from "@isaac2ingrid/protocol";
import { writeLineage } from "./review-independence.ts";
import { validTaskModel } from "./dispatch-model.ts";
import { toPersistedAccount } from "./account-slots.ts";
import type { BudgetState } from "./budget.ts";
import type { ConnectorProtocol } from "./connector-protocol.ts";
import { triageRepoSkillCandidate } from "./distiller.ts";
import { ACTIVE_WORKER_STATES, type Ledger, type LedgerSql } from "./ledger.ts";
import { dispatchedReviewer, recordBlindDispatch, prepareZeroCheckoutBlindReview, type PrepareBlindReviewOutcome, type PrBlindReviewRow } from "./pr-blind-review.ts";
import { parsePrUrl, type PrFailureSnapshot, type PrFeedbackSnapshot } from "./pr-evidence.ts";
import { diagnosePrFailureWithLlm, diagnosePrFeedbackWithLlm } from "./pr-failure-diagnoser.ts";
import type { PrWatchService } from "./pr-watch.ts";
import { skillOfferCard } from "./report-template.ts";
import { OWNER_ID, errorText, type EnqueueOutboundInput, type StewardEnqueueFn } from "./steward-types.ts";
import type { SpendAttribution } from "./telemetry.ts";
import { WorkspaceError } from "./workspace.ts";
import type { PrWatchDiagnosisInput, PrWatchDiagnosisResponse } from "./workspace-api.ts";
import {
  buildMachineWorktreeAuditResponse,
  reconcileWorktreeCleanupOutcomes,
  type MachineWorktreeAuditResponse,
  type ReconciledWorktreeCleanupResponse,
} from "./worktree-audit.ts";

export interface StewardPrIntelligenceDeps {
  ctx: DurableObjectState;
  sql: LedgerSql;
  ledger: Ledger;
  connectorProto: ConnectorProtocol;
  prWatches: PrWatchService;
  agentModelDefault?: (deviceId: string, agent:string) => string | null;
  budgetState: () => BudgetState;
  syncUsageQuietly: (reason?: string, attribution?: SpendAttribution) => Promise<void>;
  completeBackgroundText: (input: {
    systemPrompt: string;
    userPrompt: string;
    signal: AbortSignal;
    maxTokens?: number;
    telemetry?: SpendAttribution;
  }) => Promise<string>;
  enqueue: StewardEnqueueFn;
  enqueueOutbound: (input: EnqueueOutboundInput) => Promise<{ id: string }>;
  notifyWorkspaces: () => void;
  logChannel: (reason: string, detail: string) => void;
}

export class StewardPrIntelligenceService {
  private readonly skillTriageInFlight = new Map<string, Promise<void>>();
  private ambientSkillRepliesForTest: string[] | null = null;
  private prDiagnosisRepliesForTest: string[] | null = null;
  private prFeedbackRepliesForTest: string[] | null = null;

  constructor(private readonly deps: StewardPrIntelligenceDeps) {}

  setAmbientSkillRepliesForTest(replies: string[] | null): void {
    this.ambientSkillRepliesForTest = replies ? [...replies] : null;
  }

  setPrDiagnosisRepliesForTest(replies: string[] | null): void {
    this.prDiagnosisRepliesForTest = replies ? [...replies] : null;
  }

  setPrFeedbackRepliesForTest(replies: string[] | null): void {
    this.prFeedbackRepliesForTest = replies ? [...replies] : null;
  }

  async waitSkillTriageIdleForTest(): Promise<void> {
    while (this.skillTriageInFlight.size > 0) {
      await Promise.allSettled(this.skillTriageInFlight.values());
    }
  }

  async diagnosePrFailure(
    snapshot: PrFailureSnapshot,
    prUrl: string,
    signal: AbortSignal = AbortSignal.timeout(15_000),
  ) {
    await this.deps.syncUsageQuietly();
    return diagnosePrFailureWithLlm(
      {
        budget: () => this.deps.budgetState(),
        completeText: async ({ systemPrompt, userPrompt, signal: sig, maxTokens }) => {
          if (this.prDiagnosisRepliesForTest !== null) {
            const scripted = this.prDiagnosisRepliesForTest.shift();
            if (scripted === undefined) throw new WorkspaceError("distill_failed", 502);
            return scripted;
          }
          return this.deps.completeBackgroundText({
            systemPrompt,
            userPrompt,
            signal: sig,
            maxTokens,
            telemetry: this.deps.ledger.telemetry.resolvePrAttribution(prUrl, "pr_ci"),
          });
        },
        audit: (reason, detail) => this.deps.logChannel(reason, detail),
      },
      snapshot,
      prUrl,
      signal,
    );
  }

  async diagnosePrFeedback(
    snapshot: PrFeedbackSnapshot,
    prUrl: string,
    signal: AbortSignal = AbortSignal.timeout(15_000),
  ) {
    await this.deps.syncUsageQuietly();
    return diagnosePrFeedbackWithLlm(
      {
        budget: () => this.deps.budgetState(),
        completeText: async ({ systemPrompt, userPrompt, signal: sig, maxTokens }) => {
          if (this.prFeedbackRepliesForTest !== null) {
            const scripted = this.prFeedbackRepliesForTest.shift();
            if (scripted === undefined) throw new WorkspaceError("distill_failed", 502);
            return scripted;
          }
          if (this.prDiagnosisRepliesForTest !== null) {
            const scripted = this.prDiagnosisRepliesForTest.shift();
            if (scripted === undefined) throw new WorkspaceError("distill_failed", 502);
            return scripted;
          }
          return this.deps.completeBackgroundText({
            systemPrompt,
            userPrompt,
            signal: sig,
            maxTokens,
            telemetry: this.deps.ledger.telemetry.resolvePrAttribution(prUrl, "pr_review"),
          });
        },
        audit: (reason, detail) => this.deps.logChannel(reason, detail),
      },
      snapshot,
      prUrl,
      signal,
    );
  }

  private buildDiagnosisResponse(
    watch: ReturnType<PrWatchService["get"]> & object,
    targetHead: string | null,
  ): PrWatchDiagnosisResponse {
    const record = targetHead ? this.deps.prWatches.getDiagnosis(watch.id, targetHead) : null;
    const fb = this.deps.prWatches.getFeedback(watch.id);
    const activeFb = fb && (!targetHead || fb.head === targetHead) ? fb : null;
    const combined = this.deps.prWatches.buildCombinedAction(watch, targetHead);
    const actionPrompt = this.deps.ledger.isThreadTakenOver(watch.threadId) ? null : combined.prompt ?? record?.repairPrompt ?? null;
    return {
      ok: true,
      watch,
      head: targetHead ?? activeFb?.head ?? null,
      snapshot: record?.snapshot ?? null,
      diagnosis: record?.diagnosis ?? null,
      diagnosisStatus: record?.diagnosisStatus ?? (activeFb ? activeFb.triageStatus : null),
      effectiveDiagnosis: record?.effectiveDiagnosis ?? null,
      feedback: activeFb
        ? {
            head: activeFb.head,
            baseRef: activeFb.baseRef,
            baseSha: activeFb.baseSha,
            headRef: activeFb.headRef,
            mergeState: activeFb.mergeState,
            reviewDecision: activeFb.reviewDecision,
            reviewCursor: activeFb.reviewCursor,
            snapshot: activeFb.snapshot,
            triage: activeFb.triage,
            triageStatus: activeFb.triageStatus,
            effectiveTriage: activeFb.effectiveTriage,
          }
        : null,
      actionKind: combined.kind ?? (record?.repairPrompt ? "fix_ci" : null),
      actionPrompt,
      repairPrompt: actionPrompt,
    };
  }

  async diagnosePrWatchForWorkspace(
    input: PrWatchDiagnosisInput,
    signal: AbortSignal,
  ): Promise<PrWatchDiagnosisResponse> {
    const watch = this.deps.prWatches.get(input.watchId);
    if (!watch) throw new WorkspaceError("not_found", 404);
    const targetHead = input.head ?? watch.head;
    if (input.refreshDiagnosis !== true) {
      return this.buildDiagnosisResponse(watch, targetHead);
    }

    if (!input.id) throw new WorkspaceError("bad_request", 400);
    const key = `prdiag:${input.id}`;
    const reqSig = JSON.stringify({ watchId: watch.id, head: targetHead ?? null });
    const previous = this.deps.ledger.webRequests.get(key);
    if (previous) {
      const parsedPrev = JSON.parse(previous.payload) as { req?: string; res?: PrWatchDiagnosisResponse };
      if (parsedPrev.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
      if (previous.status === "done" && parsedPrev.res !== undefined) return parsedPrev.res;
    }

    const existingDiag = targetHead ? this.deps.prWatches.getDiagnosis(watch.id, targetHead) : null;
    const existingFb = this.deps.prWatches.getFeedback(watch.id);
    const hasFb = Boolean(existingFb && (!targetHead || existingFb.head === targetHead));
    if (!existingDiag && !hasFb) throw new WorkspaceError("no_failure_snapshot", 404);
    if (signal.aborted) throw new WorkspaceError("aborted", 499);

    const refreshed = await this.deps.prWatches.refreshDiagnosis(watch.id, targetHead);
    if (!refreshed.ok) {
      if (refreshed.code === "not_found") throw new WorkspaceError("not_found", 404);
      if (refreshed.code === "no_snapshot") throw new WorkspaceError("no_failure_snapshot", 404);
      if (refreshed.code === "over_budget") throw new WorkspaceError("over_budget", 409);
      if (refreshed.code === "no_model") throw new WorkspaceError("model_not_configured", 409);
      throw new WorkspaceError("distill_failed", 502);
    }

    const latestWatch = this.deps.prWatches.get(watch.id) ?? watch;
    const effectiveHead = refreshed.record?.head ?? refreshed.feedback?.head ?? targetHead;
    const res = this.buildDiagnosisResponse(latestWatch, effectiveHead);
    this.deps.ledger.tx(() => {
      this.deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig, res }));
      this.deps.ledger.webRequests.complete(key);
    });
    this.deps.logChannel("web_pr_watch_diagnosed", `${watch.id}:${(effectiveHead ?? "none").slice(0, 12)}`);
    this.deps.notifyWorkspaces();
    return res;
  }

  maybeOfferRepoSkill(workerId: string): Promise<void> {
    const existing = this.skillTriageInFlight.get(workerId);
    if (existing) return existing;
    const work = this.runAmbientSkillTriage(workerId)
      .catch((err) => this.deps.logChannel("ambient_skill_error", `${workerId} ${errorText(err)}`))
      .finally(() => {
        this.skillTriageInFlight.delete(workerId);
      });
    this.skillTriageInFlight.set(workerId, work);
    return work;
  }

  private async runAmbientSkillTriage(workerId: string): Promise<void> {
    await this.deps.syncUsageQuietly();
    const candidate = await triageRepoSkillCandidate(
      {
        ledger: this.deps.ledger,
        budget: () => this.deps.budgetState(),
        canSyncRepoSkills: (deviceId) => this.deps.connectorProto.canSyncRepoSkills(deviceId),
        readCheckpoint: (wid, sig) => this.deps.connectorProto.checkpointWorker(wid, sig),
        readRepoSkill: async (deviceId, repoId, target, slug, sig) => {
          const res = await this.deps.connectorProto.repoSkillOp(
            deviceId,
            { action: "read", scope: { kind: "repo", repoId }, target, slug },
            AbortSignal.any([sig, AbortSignal.timeout(4_000)]),
          );
          return res.action === "read" ? { markdown: res.markdown, sha256: res.summary.sha256 } : null;
        },
        completeText: async ({ systemPrompt, userPrompt, signal }) => {
          if (this.ambientSkillRepliesForTest !== null) {
            const scripted = this.ambientSkillRepliesForTest.shift();
            if (scripted === undefined) throw new WorkspaceError("distill_failed", 502);
            return scripted;
          }
          const targetWorker = this.deps.ledger.workers.get(workerId);
          return this.deps.completeBackgroundText({
            systemPrompt,
            userPrompt,
            signal,
            telemetry: {
              category: "memory_skill",
              kind: "skill_triage",
              threadId: targetWorker?.threadId ?? null,
              repoId: targetWorker?.repoId ?? null,
              workerId,
            },
          });
        },
        audit: (reason, detail) => this.deps.logChannel(reason, detail),
      },
      workerId,
      AbortSignal.timeout(60_000),
    );
    if (!candidate) return;
    const worker = this.deps.ledger.workers.get(workerId);
    if (!worker || !worker.repoId) return;
    if (!this.deps.ledger.skillOffers.cooldownStatus(worker.threadId, worker.repoId).allowed) {
      this.deps.logChannel("ambient_skill_skipped", `${workerId}:cooldown_race`);
      return;
    }
    const offer = this.deps.ledger.skillOffers.create({
      workerId,
      threadId: worker.threadId,
      deviceId: worker.deviceId,
      repoId: worker.repoId,
      target: "agents-skill",
      offerKind: candidate.offerKind,
      slug: candidate.slug,
      name: candidate.name,
      description: candidate.description,
      summaryBullets: candidate.summaryBullets,
      markdown: candidate.markdown,
      evidenceCount: candidate.evidenceCount,
      evidenceSummary: candidate.evidenceSummary,
      baseSha256: candidate.baseSha256,
    });
    if (!offer) return;
    const thread = this.deps.ledger.threads.get(worker.threadId);
    const repo = this.deps.ledger.repos.get(worker.repoId, worker.deviceId);
    const ctx = this.deps.ledger.repos.contextFor(worker.repoId, worker.deviceId);
    const relativePath = `.agents/skills/${offer.slug}/SKILL.md`;
    await this.deps.enqueueOutbound({
      id: `skilloffer:${offer.id}`,
      kind: "card",
      to: OWNER_ID,
      threadId: worker.threadId,
      urgency: "push",
      card: skillOfferCard({
        repoName: repo?.name ?? worker.repoId,
        name: offer.name,
        slug: offer.slug,
        relativePath,
        description: offer.description,
        summaryBullets: offer.summaryBullets,
        projectApproved: ctx.projectApproved,
        offerKind: offer.offerKind,
        evidenceCount: offer.evidenceCount,
        evidenceSummary: offer.evidenceSummary,
        ...(thread ? { threadTitle: thread.title } : {}),
      }),
    });
    const verb = offer.offerKind === "update" ? "仓库技能更新提议" : "高摩擦排障技能提议";
    this.deps.ledger.timeline.add(
      worker.threadId,
      "note",
      `已生成${verb}：${offer.name}（${relativePath}，待确认写入）`,
      { offerId: offer.id, workerId, slug: offer.slug, offerKind: offer.offerKind, evidenceCount: offer.evidenceCount, friction: candidate.frictionReason },
    );
    this.deps.logChannel("ambient_skill_offered", `${workerId}:${offer.id}:${offer.offerKind}:${offer.slug}:${candidate.frictionReason}`);
  }

  async setWorkerDiffTimeoutForTest(ms: number): Promise<void> {
    this.deps.connectorProto.setWorkerDiffTimeoutForTest(ms);
  }

  async setWorktreeAuditTimeoutForTest(ms: number): Promise<void> {
    this.deps.connectorProto.setWorktreeAuditTimeoutForTest(ms);
  }

  async auditWorktreesForWorkspace(
    input: { deviceId: string; staleDays: number; repoId?: string },
    signal: AbortSignal,
  ): Promise<MachineWorktreeAuditResponse> {
    const devRow = this.deps.sql<{ name: string | null; revoked: number }>`
      SELECT name, revoked FROM device WHERE deviceId = ${input.deviceId}
    `[0];
    if (!devRow || devRow.revoked) throw new WorkspaceError("not_found", 404);
    const audit = await this.deps.connectorProto.auditMachineWorktrees(
      input.deviceId,
      input.repoId !== undefined ? { repoId: input.repoId } : {},
      signal,
    );
    const machine = this.deps.ledger.machines.get(input.deviceId);
    return buildMachineWorktreeAuditResponse({
      ledger: this.deps.ledger,
      deviceId: input.deviceId,
      machineName: machine?.name ?? devRow.name ?? input.deviceId,
      audit,
      staleDays: input.staleDays,
      now: Date.now(),
    });
  }

  async cleanupWorktreesForWorkspace(
    input: { id: string; deviceId: string; op: WorktreeCleanupArgs },
    signal: AbortSignal,
  ): Promise<ReconciledWorktreeCleanupResponse> {
    const key = `worktree-cleanup:${input.id}`;
    const reqSig = JSON.stringify({ deviceId: input.deviceId, op: input.op });
    const previous = this.deps.ledger.webRequests.get(key);
    if (previous) {
      const parsedPrev = JSON.parse(previous.payload) as { req?: string; res?: ReconciledWorktreeCleanupResponse };
      if (parsedPrev.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
      if (previous.status === "done" && parsedPrev.res !== undefined) return parsedPrev.res;
    }
    if (input.op.targets.some((t) => t.force) && input.op.confirmedRisks !== true) {
      throw new WorkspaceError("risk_confirmation_required", 400);
    }
    for (const target of input.op.targets) {
      if (target.kind === "worker") {
        const worker = this.deps.ledger.workers.get(target.workerId);
        if (worker && (ACTIVE_WORKER_STATES as readonly string[]).includes(worker.state)) {
          throw new WorkspaceError("worker_active", 409, { workerId: worker.workerId });
        }
      }
    }
    const payload = await this.deps.connectorProto.cleanupMachineWorktrees(input.deviceId, input.op, signal);
    const res = this.deps.ledger.tx(() => {
      const reconciled = reconcileWorktreeCleanupOutcomes(this.deps.ledger, input.deviceId, input.id, payload);
      for (const item of payload.items) {
        if ((item.status === "cleaned" || item.status === "already_gone") && item.workerId) {
          this.deps.sql`
            UPDATE outbox SET state = 'expired', held = 0
            WHERE deviceId = ${input.deviceId}
              AND workerId = ${item.workerId}
              AND kind = 'cleanup_worktree'
              AND state = 'queued'
          `;
        }
      }
      this.deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig, res: reconciled }));
      this.deps.ledger.webRequests.complete(key);
      return reconciled;
    });
    this.deps.logChannel(
      "web_worktrees_cleaned",
      `${input.deviceId} cleaned=${res.cleanedCount} pruned=${res.prunedRepoIds.length}`,
    );
    this.deps.notifyWorkspaces();
    return res;
  }

  async runBlindPrReviewForWatch(
    watchId: string,
    opts?: { dispatchReadonlyWorker?: boolean; provenanceMsgId?: string },
  ): Promise<PrepareBlindReviewOutcome & { dispatchedWorkerId?: string }> {
    const watch = this.deps.prWatches.get(watchId);
    if (!watch) {
      return { ok: false, code: "git_failed", message: `未找到 PR 跟进记录 ${watchId}` };
    }
    const target = parsePrUrl(watch.url);
    // Include all branches, superseded relays and other threads watching this PR.
    const writers = () => this.deps.sql<{threadId:string}>`
      SELECT DISTINCT threadId FROM sh_pr_watch WHERE url=${watch.url} OR threadId=${watch.threadId}`
      .flatMap(t => this.deps.ledger.workers.listByThread(t.threadId)).filter(w => w.mode === "write");
    const allWriters = writers();
    const authors = writeLineage(allWriters);
    const latestWorker = allWriters.filter(w => w.threadId === watch.threadId && w.repoId).at(-1);
    const threadRepos = this.deps.sql<{ repoId: string; deviceId: string }>`
      SELECT tr.repoId, r.deviceId
      FROM sh_thread_repo tr
      JOIN sh_repo r ON r.repoId = tr.repoId
      WHERE tr.threadId = ${watch.threadId}
      LIMIT 1
    `;
    let deviceId = latestWorker?.deviceId ?? threadRepos[0]?.deviceId ?? null;
    let repoId = latestWorker?.repoId ?? threadRepos[0]?.repoId ?? null;
    if (!deviceId || !repoId) {
      return { ok: false, code: "git_failed", message: "该 Thread 未关联本地机器仓库，无法执行零检出盲审。" };
    }
    // ADR-0021 review MF-12: avoid draining hosts when another healthy online machine holds the repo.
    if (this.deps.connectorProto.isDeviceDraining(deviceId)) {
      const repoRef = this.deps.ledger.repos.get(repoId, deviceId)?.name ?? repoId;
      const alt = this.deps.ledger.repos.machinesHaving(repoRef).find((r) => {
        if (r.deviceId === deviceId) return false;
        const m = this.deps.ledger.machines.get(r.deviceId);
        return Boolean(m?.online) && !this.deps.connectorProto.isDeviceDraining(r.deviceId);
      });
      if (alt) {
        deviceId = alt.deviceId;
        repoId = alt.repoId;
      }
    }
    const targetDraining = this.deps.connectorProto.isDeviceDraining(deviceId);
    const machine = this.deps.ledger.machines.get(deviceId);
    const allAvailableAgents = (machine?.agents ?? []).filter(a =>
      machine?.agentCapabilities?.[a]?.readonly ?? a !== "command");
    const models = new Map(allAvailableAgents.map(a => [a, validTaskModel(machine!,a,this.deps.agentModelDefault)]));
    const activeCooldown = machine ? this.deps.ledger.cooldowns.activeLookup(deviceId) : undefined;
    const usableAgents = machine
      ? allAvailableAgents.filter(
          (ag) => this.deps.ledger.cooldowns.hasAvailableSlotOnMachine(machine, ag, { model:models.get(ag), activeCooldown }).ok,
        )
      : [];
    const availableAgents = usableAgents.length > 0 ? usableAgents : allAvailableAgents;
    const fb = this.deps.prWatches.getFeedback(watchId);

    const prepared = await prepareZeroCheckoutBlindReview({
      watchId,
      prUrl: watch.url,
      ...(target ? { prNumber: target.number } : {}),
      ...(watch.head ? { headSha: watch.head } : {}),
      ...(fb?.baseRef ? { baseRef: fb.baseRef } : {}),
      deviceId,
      repoId,
      authorAgent: latestWorker?.agent ?? null,
      authors, models,
      availableAgents,
      readGitPrDiff: (dev, args) => this.deps.connectorProto.readGitPrDiff(dev, args),
    });
    if (!prepared.ok) return prepared;
    if (JSON.stringify(writeLineage(writers())) !== JSON.stringify(authors))
      return {ok:false,code:"git_failed",message:"write_lineage_changed"};

    if (opts?.dispatchReadonlyWorker && this.deps.ledger.isThreadTakenOver(watch.threadId))
      return {ok:false,code:"git_failed",message:"owner_takeover"};
    if (opts?.dispatchReadonlyWorker && opts.provenanceMsgId) {
      const cmdId = `blindreview:${watchId}:${prepared.diff.headSha.slice(0, 12)}`;
      const dispatchRecord = () => this.deps.sql<PrBlindReviewRow>
        `SELECT * FROM sh_pr_blind_review WHERE watchId=${watchId} AND head=${prepared.diff.headSha}`[0];
      const existingWorker = this.deps.ledger.workers.byCommand(cmdId);
      const frozen = dispatchRecord();
      if (existingWorker || frozen?.status === "dispatched") {
        if (!frozen) return {ok:false, code:"git_failed", message:"缺少该提交的盲审派发记录，未重复派发。"};
        return { ...prepared, record:frozen, reviewer:dispatchedReviewer(frozen, existingWorker),
          ...(existingWorker ? {dispatchedWorkerId:existingWorker.workerId} : {}) };
      }
      const spawnedWorkerId = `w_${ulid()}`;
      const holdForDrain = targetDraining || this.deps.connectorProto.isDeviceDraining(deviceId);
      const regTx = this.deps.ledger.tx(() => {
        if (this.deps.ledger.isThreadTakenOver(watch.threadId)) return {ok:false as const,reason:"owner_takeover"};
        const freshMachine = this.deps.ledger.machines.get(deviceId);
        if (!freshMachine) {
          return { ok: false as const, reason: `机器 ${deviceId} 已不存在，无法派发零检出 PR 盲审。` };
        }
        const slotPick = this.deps.ledger.cooldowns.pickSlot(freshMachine, {
          agent: prepared.reviewer.agent,
          model: prepared.reviewer.model,
          requestedAccount: "auto",
        });
        if (!slotPick.ok) {
          return { ok: false as const, reason: slotPick.reason };
        }
        if (!recordBlindDispatch(this.deps.sql.bind(this), prepared.record))
          return {ok:false as const,reason:"review_already_recorded"};
        const chosenAccount = toPersistedAccount(slotPick.slot);
        this.deps.ledger.workers.register({
          workerId: spawnedWorkerId,
          threadId: watch.threadId,
          deviceId,
          repoId,
          agent: prepared.reviewer.agent,
          requestedModel: prepared.reviewer.model,
          modelSource: prepared.reviewer.model ? "task-default" : "agent-default",
          account: chosenAccount,
          mode: "readonly",
          hasWorktree: false,
          workerRelation: "sibling",
          proposalDepth: 1,
          parentWorker: latestWorker?.workerId,
          ...(holdForDrain ? { initialState: "queued" as const } : {}),
        });
        this.deps.ledger.workers.setCmdId(spawnedWorkerId, cmdId);
        return { ok: true as const, chosenSlot: slotPick.slot, chosenAccount };
      });
      if (!regTx.ok) {
        return { ok: false, code: "git_failed", message: regTx.reason };
      }
      await this.deps.enqueue(
        deviceId,
        "start_worker",
        {
          workerId: spawnedWorkerId,
          threadId: watch.threadId,
          repoId,
          mode: "readonly",
          prompt: prepared.prompt,
          ...(prepared.reviewer.model ? {model:prepared.reviewer.model} : {}),
          ...(prepared.reviewer.agent !== "pi" ? { agent: prepared.reviewer.agent } : {}),
          ...(regTx.chosenAccount ? { account: regTx.chosenAccount } : {}),
        },
        {
          workerId: spawnedWorkerId,
          cmdId,
          ...(holdForDrain ? { held: true, holdReason: "machine_draining" as const, notAfter: null } : {}),
        },
      );
      this.deps.ledger.timeline.add(
        watch.threadId,
        "dispatch",
        holdForDrain
          ? `机器「${machine?.name ?? deviceId}」正在排水维护中，零检出 PR 盲审只读探针 ${spawnedWorkerId} 已暂挂排队，待维护完成后自动启动`
          : `已派发零检出 PR 盲审只读探针 ${spawnedWorkerId}（${prepared.reviewer.independence.outsideWriteLineage ? `跨引擎 ${prepared.reviewer.agent}` : `净空会话 ${prepared.reviewer.agent}`} @ ${regTx.chosenSlot}）`,
        {
          workerId: spawnedWorkerId,
          cmdId,
          watchId,
          account: regTx.chosenSlot,
          head: prepared.diff.headSha,
          provenance: `user:${opts.provenanceMsgId}`,
          blindReview: true,
        },
      );
      return { ...prepared, record:dispatchRecord()!, dispatchedWorkerId: spawnedWorkerId };
    }
    return prepared;
  }
}
