import { createHash, randomUUID } from "node:crypto";
import type { Ledger } from "./ledger.ts";
import type { MediaStore } from "./media-store.ts";
import { cleanupImpact, dedicatedSessions } from "./thread-cleanup.ts";
import { WorkspaceError } from "./workspace.ts";

type Cleanup = {
  workerId: string;
  deviceId: string;
  cmdId: string;
  kind?: "stop_process" | "cleanup_worktree";
  stopped?: boolean;
};
type Usage = { costUsd: number; tokens: number };
const terminalFailures = new Set(["failed", "expired", "cancelled", "ambiguous"]);
type Job = {
  jobId: string; requestId: string; threadId: string; reqSig: string;
  status: "pending" | "incomplete" | "completed"; step: string; error: string | null;
  pendingCleanupCmds: string; pendingMediaKeys: string; updatedAt: number; completedAt: number | null;
};
interface Dependencies {
  ledger: Ledger;
  online(deviceId: string): boolean;
  enqueue(command: Cleanup): Promise<unknown>;
  redeliver?(cmdId: string): void;
  armTimeout?(): void;
  cancelFollowup(id: string): Promise<unknown>;
  cancelWatch(id: string): void;
  media(): MediaStore | null;
  settleUsage(sessions: string[], purge: (usage: Map<string, Usage>) => void): Promise<void>;
  notify(): void;
}

function progress({jobId, requestId, threadId, status, step, error, completedAt}: Job) {
  return { jobId, requestId, threadId, status, step, error, completedAt };
}

export class ThreadDeletion {
  private readonly rerun = new Map<string, boolean>();
  private readonly active = new Map<string, Promise<void>>();
  constructor(private readonly deps: Dependencies) {}
  private get sql() { return this.deps.ledger.evidenceSql; }
  private get(jobId: string) {
    return this.sql<Job>`SELECT * FROM sh_thread_deletion WHERE jobId=${jobId}`[0];
  }

  async start(threadId: string, requestId: string, expectedRevision: string, revokeShares?: boolean) {
    const { ledger, online } = this.deps;
    const signature = (revoke: boolean | null) =>
      createHash("sha256").update(JSON.stringify([threadId, expectedRevision, revoke])).digest("hex");
    const previous = this.sql<Job>`SELECT * FROM sh_thread_deletion WHERE requestId=${requestId}`[0];
    if (previous) {
      // A null signature component records that there were no links to revoke.
      if (previous.reqSig !== signature(null) && previous.reqSig !== signature(revokeShares === true)) throw new WorkspaceError("id_conflict", 409);
      return this.resume(previous.jobId, true);
    }
    const thread = ledger.threads.get(threadId);
    if (!thread) throw new WorkspaceError("thread_not_found", 404);
    const now = Date.now();
    const current = cleanupImpact(ledger, thread, now, online);
    if (current.revision !== expectedRevision) throw new WorkspaceError("impact_changed", 409, current);
    if (!current.canDelete) throw new WorkspaceError("delete_blocked", 409, current);
    const needsRevocation = current.impact.shares > 0 || current.impact.feedback > 0;
    const reqSig = signature(needsRevocation ? true : null);
    if (needsRevocation && revokeShares !== true) throw new WorkspaceError("revoke_required", 409, current);

    // No await between the second preflight and the durable exclusion barrier.
    const jobId = randomUUID();
    const cmds = current.impact.worktrees.map(({workerId,deviceId}) => ({workerId,deviceId,cmdId:randomUUID()}));
    const keys = this.sql<{mediaId:string}>`SELECT mediaId FROM sh_artifact_media WHERE threadId=${threadId}`.map(r=>r.mediaId);
    ledger.tx(() => {
      this.sql`INSERT INTO sh_thread_deletion(jobId,requestId,threadId,reqSig,revision,status,step,pendingCleanupCmds,pendingMediaKeys,createdAt,updatedAt)
        VALUES(${jobId},${requestId},${threadId},${reqSig},${expectedRevision},'pending','worktrees',${JSON.stringify(cmds)},${JSON.stringify(keys)},${now},${now})`;
      this.sql`UPDATE sh_thread SET deleting=1, archiving=1 WHERE threadId=${threadId}`;
      this.sql`UPDATE sh_artifact_feedback_link SET revokedAt=${now} WHERE revokedAt IS NULL AND
        shareId IN (SELECT shareId FROM sh_artifact_share WHERE threadId=${threadId})`;
      this.sql`UPDATE sh_artifact_share SET revokedAt=${now} WHERE threadId=${threadId} AND revokedAt IS NULL`;
      this.sql`UPDATE sh_artifact_media SET state='deleting', expiresAt=0 WHERE threadId=${threadId}`;
      this.sql`UPDATE sh_slack_reply_binding SET disabledAt=${now} WHERE threadId=${threadId}`;
      this.sql`DELETE FROM sh_wake WHERE threadId=${threadId} AND status='pending'`;
      this.sql`INSERT INTO sh_deleted_worker SELECT workerId,deviceId FROM sh_worker WHERE threadId=${threadId}`;
      for (const cmd of cmds) ledger.workers.setWorktreeStatus(cmd.workerId, "cleaning");
      invalidateCards(ledger, threadId);
    });
    if (cmds.length) this.deps.armTimeout?.();
    this.deps.notify();
    return this.resume(jobId);
  }

  status(jobId: string) {
    const job = this.get(jobId);
    if (!job) throw new WorkspaceError("not_found",404);
    if (job.status === "pending" && job.step === "worktrees" && Date.now() - job.updatedAt >= 60_000)
      return progress({...job,status:"incomplete",error:"timeout"});
    return progress(job);
  }

  async recover() {
    for (const row of this.sql<{jobId:string}>`SELECT jobId FROM sh_thread_deletion WHERE status='pending'`)
      await this.resume(row.jobId);
  }

  async resume(jobId: string, retry = false) {
    const job = this.get(jobId);
    if (!job) throw new WorkspaceError("not_found", 404);
    if (job.status === "pending" && job.step === "worktrees" && Date.now()-job.updatedAt >= 60_000 && retry)
      job.status = "incomplete";
    if (job.status === "completed" || (job.status === "incomplete" && !retry)) return progress(job);
    let running = this.active.get(jobId);
    if (running) {
      this.rerun.set(jobId, Boolean(this.rerun.get(jobId)) || retry);
    } else {
      running = Promise.resolve().then(async () => {
        try {
          let current = job;
          let shouldRetry = retry;
          for (;;) {
            this.rerun.delete(jobId);
            const timedOut = current.status === "pending" && current.step === "worktrees" && Date.now() - current.updatedAt >= 60_000;
            await this.advance(current, shouldRetry && (current.status === "incomplete" || timedOut));
            current = this.get(jobId)!;
            if (!this.rerun.has(jobId)) break;
            shouldRetry = Boolean(this.rerun.get(jobId));
            if (current.status === "completed") break;
            if (current.status === "incomplete" && !shouldRetry) break;
          }
        } catch {
          this.fail(jobId, "cleanup_failed");
        } finally {
          this.active.delete(jobId);
          this.rerun.delete(jobId);
        }
      });
      this.active.set(jobId, running);
    }
    await running;
    return progress(this.get(jobId)!);
  }

  private fail(jobId: string, error: string) {
    this.sql`UPDATE sh_thread_deletion SET status='incomplete',error=${error},updatedAt=${Date.now()}
      WHERE jobId=${jobId} AND status!='completed'`;
    this.deps.notify();
  }

  private receipt(cmd: Cleanup) {
    const row = this.sql<{state: string; result: string | null}>`
      SELECT state, result FROM outbox WHERE cmdId=${cmd.cmdId}
        AND kind=${cmd.kind ?? "cleanup_worktree"} AND workerId=${cmd.workerId} AND deviceId=${cmd.deviceId}`[0];
    if (!row) return;
    const result = row.state === "failed" && row.result ? JSON.parse(row.result) : null;
    const error = result?.error ?? result;
    const code = error?.code;
    // Connector also uses worker_running for a live task. Never terminate one
    // solely on the strength of a potentially stale idle ledger row.
    const idleHot = code === "worker_running" && typeof error.message === "string" &&
      error.message.includes("stop_process first");
    const cleaned = cmd.kind !== "stop_process" && (code === "no_worktree" || code === "not_found");
    return { done: row.state === "done" || cleaned, failed: terminalFailures.has(row.state), idleHot };
  }

  private async advance(job: Job, retry: boolean) {
    const { jobId, threadId } = job;
    const { ledger, online } = this.deps;
    const cmds: Cleanup[] = JSON.parse(job.pendingCleanupCmds);
    if (retry) {
      for (const cmd of cmds) {
        const row = this.receipt(cmd);
        if (row?.done) continue;
        if (row?.failed) cmd.cmdId = randomUUID();
        else if (row && online(cmd.deviceId)) {
          // An accepted command can lose its result. Ask for the cached receipt with the same id.
          this.sql`UPDATE outbox SET state='queued',attempts=0 WHERE cmdId=${cmd.cmdId}`;
          this.deps.redeliver?.(cmd.cmdId);
        }
      }
      if (cmds.length) this.deps.armTimeout?.();
      job.updatedAt = Date.now();
      this.sql`UPDATE sh_thread_deletion SET status='pending',error=NULL,pendingCleanupCmds=${JSON.stringify(cmds)},
        updatedAt=${job.updatedAt} WHERE jobId=${jobId}`;
    }
    for (const f of ledger.followups.listByThread(threadId)) {
      if (f.status === "open") await this.deps.cancelFollowup(f.followupId);
    }
    for (const w of this.sql<{id:string}>`SELECT id FROM sh_pr_watch WHERE threadId=${threadId} AND status='active'`)
      this.deps.cancelWatch(w.id);
    if (this.sql`SELECT 1 FROM sh_followup WHERE threadId=${threadId} AND status='open' LIMIT 1`.length ||
        this.sql`SELECT 1 FROM sh_pr_watch WHERE threadId=${threadId} AND status='active' LIMIT 1`.length)
      return this.fail(jobId, "cleanup_failed");
    if (job.step === "worktrees") {
      let waiting = false;
      for (const cmd of cmds) {
        // Only a settled worker can have an idle-hot process reclaimed. Persist each
        // transition before enqueue so restart can replay the exact command safely.
        for (;;) {
          let receipt = this.receipt(cmd);
          if (!receipt) {
            if (!online(cmd.deviceId)) return this.fail(jobId, "offline");
            await this.deps.enqueue(cmd);
            receipt = this.receipt(cmd);
          }
          if (receipt?.done) {
            if (cmd.kind !== "stop_process") break;
            cmd.kind = "cleanup_worktree";
            cmd.stopped = true;
          } else if (receipt?.failed) {
            if (cmd.kind === "stop_process" || cmd.stopped || !receipt.idleHot ||
                ledger.workers.get(cmd.workerId)?.state !== "idle") return this.fail(jobId, "worktree_failed");
            cmd.kind = "stop_process";
          } else {
            if (!online(cmd.deviceId)) return this.fail(jobId, "offline");
            waiting = true;
            break;
          }
          cmd.cmdId = randomUUID();
          job.updatedAt = Date.now();
          this.sql`UPDATE sh_thread_deletion SET pendingCleanupCmds=${JSON.stringify(cmds)},updatedAt=${job.updatedAt}
            WHERE jobId=${jobId}`;
          this.deps.armTimeout?.();
        }
      }
      if (waiting) {
        if (Date.now() - job.updatedAt >= 60_000) this.fail(jobId, "timeout");
        return;
      }
      this.sql`UPDATE sh_thread_deletion SET step='media',pendingCleanupCmds='[]' WHERE jobId=${jobId}`;
    }

    const keys: string[] = JSON.parse(job.pendingMediaKeys);
    while (keys.length) {
      const store = this.deps.media();
      if (!store) return this.fail(jobId, "media_unavailable");
      try { await store.delete(keys[0]!); }
      catch { return this.fail(jobId, "media_unavailable"); }
      keys.shift();
      this.sql`UPDATE sh_thread_deletion SET pendingMediaKeys=${JSON.stringify(keys)} WHERE jobId=${jobId}`;
    }
    this.sql`UPDATE sh_thread_deletion SET step='ledger' WHERE jobId=${jobId}`;
    const sessions = dedicatedSessions(ledger, ledger.threads.get(threadId)!);
    const purge = (usage: Map<string, Usage>) => ledger.tx(() => {
      for (const id of sessions) {
        const contribution = usage.get(id);
        if (!contribution) throw new Error("Missing usage snapshot");
        purgeSession(ledger, id, contribution);
      }
      purgeThread(ledger, threadId);
      this.sql`UPDATE sh_thread_deletion SET status='completed',step='done',error=NULL,revision=NULL,
        completedAt=${Date.now()},updatedAt=${Date.now()} WHERE jobId=${jobId}`;
    });
    if (sessions.length) await this.deps.settleUsage(sessions, purge);
    else purge(new Map());
    this.deps.notify();
  }
}

function invalidateCards(ledger: Ledger, threadId: string) {
  const sql = ledger.evidenceSql;
  for (const row of sql<{qid:string; candidates:string}>`SELECT qid,candidates FROM sh_question
    WHERE candidates IS NOT NULL AND instr(candidates,${threadId})>0`) {
    const candidates: {threadId:string;label:string}[] = JSON.parse(row.candidates);
    if (!candidates.some(c => c.threadId === threadId)) continue;
    // Preserve each button's original index. The missing id fails closed on old clients.
    const replacement = candidates.map(c => c.threadId === threadId ? {threadId, label:"已删除"} : c);
    sql`UPDATE sh_question SET candidates=${JSON.stringify(replacement)} WHERE qid=${row.qid}`;
    const targets = new Set(candidates.flatMap((c,i) => c.threadId === threadId ? ["ask:"+row.qid+":"+i] : []));
    for (const out of sql<{id:string;payload:string}>`SELECT id,payload FROM sh_outbound
      WHERE kind='card' AND instr(payload,${"ask:"+row.qid+":"})>0`) {
      const body = JSON.parse(out.payload);
      for (const button of body.card?.buttons ?? []) if (targets.has(button.action)) button.label = "已删除";
      sql`UPDATE sh_outbound SET payload=${JSON.stringify(body)} WHERE id=${out.id}`;
    }
  }
}

function purgeSession(ledger: Ledger, id: string, usage: Usage) {
  const sql = ledger.evidenceSql;
  sql`DELETE FROM sh_wake WHERE targetSession=${id}`;
  sql`DELETE FROM sh_run WHERE piSessionId=${id} AND routedThreadId IS NULL`;
  // pi.usage() sums live conversations. Rebase only the observation cursor,
  // leaving daily budgets and attributed historical spend intact.
  sql`UPDATE sh_usage_cursor SET costUsd=max(0,costUsd-${usage.costUsd}),
    tokens=max(0,tokens-${usage.tokens}) WHERE id=1`;
  sql`DELETE FROM sh_session_usage_cursor WHERE piSessionId=${id}`;
  if (!sql`SELECT 1 FROM sqlite_master WHERE name='pi_conversations'`.length) return;
  sql`DELETE FROM pi_document_revisions WHERE document_id IN (SELECT id FROM pi_documents
    WHERE (scope_kind='conversation' AND owner_id=${id}) OR
      (scope_kind='task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id=${id})))`;
  sql`DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_documents
    WHERE (scope_kind='conversation' AND owner_id=${id}) OR
      (scope_kind='task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id=${id})))`;
  sql`DELETE FROM pi_documents WHERE (scope_kind='conversation' AND owner_id=${id}) OR
    (scope_kind='task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id=${id}))`;
  sql`DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_entries WHERE conversation_id=${id})`;
  sql`DELETE FROM pi_entries WHERE conversation_id=${id}`;
  sql`DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_submissions WHERE conversation_id=${id})`;
  sql`DELETE FROM pi_submissions WHERE conversation_id=${id}`;
  sql`DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_tasks WHERE conversation_id=${id})`;
  sql`DELETE FROM pi_tasks WHERE conversation_id=${id}`;
  sql`DELETE FROM pi_conversations WHERE id=${id}`;
  sql`DELETE FROM pi_record_ids WHERE id=${id} AND record_type='conversation'`;
}

/** All selectors that depend on a parent run before that parent is removed. */
function purgeThread(ledger: Ledger, threadId: string) {
  const sql = ledger.evidenceSql;
  const inbound = sql<{channel:string;msgId:string}>`SELECT i.channel,i.msgId FROM sh_inbound i
    LEFT JOIN sh_run r ON r.operationId='user:'||i.msgId WHERE COALESCE(r.routedThreadId,i.threadId)=${threadId}`;
  for (const {channel,msgId} of inbound) {
    sql`DELETE FROM sh_inbound WHERE channel=${channel} AND msgId=${msgId}`;
    sql`UPDATE sh_note SET confirmedBy=NULL WHERE confirmedBy='user:'||${msgId}`;
    sql`UPDATE sh_note SET evidence=NULL WHERE evidence='user:'||${msgId}`;
    sql`UPDATE sh_web_request SET payload='{}',status='done'
      WHERE id='api:'||${msgId} OR (id=${msgId} AND id LIKE 'sideask:%') OR id=CASE WHEN substr(${msgId},1,4)='web:' THEN substr(${msgId},5) END`;
    sql`UPDATE sh_run SET routedThreadId=${threadId} WHERE operationId='user:'||${msgId} AND routedThreadId IS NULL`;
  }
  sql`UPDATE sh_inbound SET threadId=NULL WHERE threadId=${threadId}`;
  sql`UPDATE sh_web_request SET payload='{}',status='done' WHERE json_valid(payload)
    AND (json_extract(payload,'$.threadId')=${threadId} OR json_extract(payload,'$.res.threadId')=${threadId}
      OR json_extract(payload,'$.thread.id')=${threadId} OR json_extract(payload,'$.res.thread.id')=${threadId}
      OR CASE WHEN json_valid(json_extract(payload,'$.req')) THEN json_extract(json_extract(payload,'$.req'),'$.threadId')=${threadId} ELSE 0 END
      OR json_extract(payload,'$.workerId') IN (SELECT workerId FROM sh_worker WHERE threadId=${threadId}))`;
  // Retain a batch's replay boundary, but never replay an erased title.
  for (const batch of sql<{id:string;payload:string}>`SELECT id,payload FROM sh_web_request
    WHERE id LIKE 'archive-batch:%' AND status='done' AND instr(payload,${threadId})>0`) {
    const record = JSON.parse(batch.payload);
    const body = record.res?.body;
    for (const list of [body?.archived, body?.failed, body?.skipped]) {
      for (const item of list ?? []) if (item.threadId === threadId) item.title = "已删除";
    }
    sql`UPDATE sh_web_request SET payload=${JSON.stringify(record)} WHERE id=${batch.id}`;
  }
  sql`DELETE FROM sh_web_link WHERE target='t/'||${threadId}`;
  sql`DELETE FROM sh_routine_offer WHERE (json_valid(spec) AND json_extract(spec,'$.threadId')=${threadId})
    OR outboundId IN (SELECT id FROM sh_outbound WHERE threadId=${threadId})
    OR outboundId IN (SELECT replyOutboundId FROM sh_run WHERE routedThreadId=${threadId})`;
  sql`DELETE FROM sh_push_job WHERE outboundId IN (SELECT id FROM sh_outbound WHERE threadId=${threadId})
    OR outboundId IN (SELECT replyOutboundId FROM sh_run WHERE routedThreadId=${threadId})`;
  sql`DELETE FROM sh_outbound WHERE threadId=${threadId} OR id IN
    (SELECT replyOutboundId FROM sh_run WHERE routedThreadId=${threadId})`;
  sql`DELETE FROM sh_wake WHERE threadId=${threadId} OR operationId IN
    (SELECT operationId FROM sh_run WHERE routedThreadId=${threadId})`;
  sql`UPDATE sh_usage_event SET threadId=NULL WHERE threadId=${threadId}`;
  sql`UPDATE sh_worker_usage SET threadId=NULL WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_run WHERE routedThreadId=${threadId}`;
  sql`UPDATE sh_note SET evidence=NULL WHERE evidence=${threadId} OR evidence='thread:'||${threadId}`;
  for (const {workerId} of ledger.workers.listByThread(threadId)) {
    sql`UPDATE sh_note SET evidence=NULL WHERE evidence IN (${workerId},'worker:'||${workerId},'report:'||${workerId})
      OR instr(evidence,'report:'||${workerId}||':')=1`;
    sql`UPDATE sh_agent_cooldown SET probeWorkerId=NULL WHERE probeWorkerId=${workerId}`;
    sql`UPDATE sh_agent_cooldown SET parkedWorkerIdsJson=(
      SELECT json_group_array(value) FROM json_each(parkedWorkerIdsJson) WHERE value!=${workerId})
      WHERE EXISTS (SELECT 1 FROM json_each(parkedWorkerIdsJson) WHERE value=${workerId})`;
    sql`DELETE FROM web_cmd_relay WHERE cmdId IN (SELECT cmdId FROM outbox WHERE workerId=${workerId})`;
    sql`INSERT OR IGNORE INTO event_gap(workerId,fromSeq,toSeq,recordedAt)
      SELECT workerId,seq,seq,receivedAt FROM event_inbox WHERE workerId=${workerId}
      AND seq>COALESCE((SELECT upTo FROM worker_ack WHERE workerId=${workerId}),0)`;
    sql`DELETE FROM event_gap WHERE workerId=${workerId} AND toSeq<=(SELECT upTo FROM worker_ack WHERE workerId=${workerId})`;
    sql`UPDATE worker_ack SET processedUpTo=upTo WHERE workerId=${workerId}`;
    sql`DELETE FROM event_inbox WHERE workerId=${workerId}`;
    sql`DELETE FROM history_relay WHERE workerId=${workerId}`;
    sql`DELETE FROM outbox WHERE workerId=${workerId}`;
    sql`DELETE FROM sh_artifact_upload_staging WHERE workerId=${workerId}`;
    sql`DELETE FROM sh_context_state WHERE scopeKind='worker' AND scopeId=${workerId}`;
  }
  sql`DELETE FROM sh_pr_watch_approval WHERE json_extract(command,'$.threadId')=${threadId}
    OR json_extract(command,'$.watch.threadId')=${threadId}`;
  sql`DELETE FROM sh_pr_watch_diagnosis WHERE watchId IN (SELECT id FROM sh_pr_watch WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_pr_watch_feedback WHERE watchId IN (SELECT id FROM sh_pr_watch WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_pr_blind_review WHERE watchId IN (SELECT id FROM sh_pr_watch WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_takeover_phase WHERE takeoverId IN (SELECT takeoverId FROM sh_owner_takeover WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_takeover_review WHERE takeoverId IN (SELECT takeoverId FROM sh_owner_takeover WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_takeover_reminder WHERE takeoverId IN (SELECT takeoverId FROM sh_owner_takeover WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_consult_request WHERE rootRequestId IN (SELECT rootRequestId FROM sh_consult_root WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_council_round_member WHERE committeeId IN (SELECT committeeId FROM sh_committee_run WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_slack_reply_outbox WHERE bindingId IN (SELECT bindingId FROM sh_slack_reply_binding WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_artifact_feedback_item WHERE linkId IN (SELECT linkId FROM sh_artifact_feedback_link
    WHERE shareId IN (SELECT shareId FROM sh_artifact_share WHERE threadId=${threadId}))`;
  sql`DELETE FROM sh_artifact_feedback_link WHERE shareId IN (SELECT shareId FROM sh_artifact_share WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_artifact_share_copy WHERE shareId IN (SELECT shareId FROM sh_artifact_share WHERE threadId=${threadId})`;
  sql`DELETE FROM sh_continuation_brief WHERE (scopeKind='thread' AND scopeId=${threadId})
    OR (scopeKind='role' AND instr(dependencyManifestJson,${JSON.stringify(threadId)})>0)`;
  sql`DELETE FROM sh_context_state WHERE scopeKind='thread' AND scopeId=${threadId}`;
  const downstream = ledger.deps.blockingByUpstream(threadId);
  sql`DELETE FROM sh_thread_dep WHERE threadId=${threadId} OR dependsOnThreadId=${threadId}`;
  for (const edge of downstream) ledger.recomputeThreadState(edge.threadId);
  sql`UPDATE sh_role_suggestion SET resolvedThreadId=NULL WHERE resolvedThreadId=${threadId}`;
  sql`DELETE FROM sh_thread_repo WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_thread_summary WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_thread_constraint WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_report WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_timeline WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_reap_pending WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_offline_dispatch WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_question WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_notify WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_proposal WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_skill_offer WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_pr_consent WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_parallel_group WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_committee_run WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_gate_review WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_followup WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_pr_watch_notice WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_pr_watch WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_artifact_share WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_artifact_asset WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_artifact_media WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_artifact WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_owner_takeover WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_consult_root WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_slack_reply_binding WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_api_event WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_role_suggestion WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_external_request WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_routine WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_worker WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_thread WHERE threadId=${threadId}`;
  // Triggers remove the normal rows. Also scrub any orphaned pre-migration documents.
  sql`DELETE FROM sh_thread_fts WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_message_fts WHERE threadId=${threadId}`;
  sql`DELETE FROM sh_report_fts WHERE threadId=${threadId}`;
}
