import { createHash } from "node:crypto";
import type { Ledger, ThreadRow } from "./ledger.ts";
import { ACTIVE_WORKER_STATES } from "./ledger-types.ts";
import type { ThreadArchiveInput, ThreadArchiveResult } from "./workspace-api.ts";
import { hasThreadDecision, WorkspaceError } from "./workspace.ts";

// Only sessions with a durable ownership record can be removed. A routed run
// alone is insufficient evidence (Home and Role sessions also handle threads).
export function dedicatedSessions(ledger: Ledger, thread: ThreadRow) {
  const sql = ledger.evidenceSql;
  const ids = new Set([thread.piSessionId, sql<{ staleSession: string | null }>`SELECT staleSession FROM sh_context_state
    WHERE scopeKind='thread' AND scopeId=${thread.threadId}`[0]?.staleSession]);
  for (const row of sql<{previous:string}>`SELECT json_extract(refs,'$.previousSessionId') AS previous FROM sh_timeline
    WHERE threadId=${thread.threadId} AND kind='session_rotated' AND json_valid(refs)`) ids.add(row.previous);
  return [...ids].filter((id): id is string => !!id && /^[1-9]\d*$/.test(id) && id !== "1" &&
    Number.isSafeInteger(Number(id)) &&
    !sql`SELECT 1 FROM sh_resident_role WHERE piSessionId=${id}`.length &&
    !sql`SELECT 1 FROM sh_context_state WHERE scopeKind='role' AND staleSession=${id}`.length &&
    !sql`SELECT 1 FROM sh_run WHERE piSessionId=${id} AND routedThreadId IS NOT NULL AND routedThreadId!=${thread.threadId} LIMIT 1`.length &&
    !sql`SELECT 1 FROM sh_thread WHERE piSessionId=${id} AND threadId!=${thread.threadId}`.length);
}

// Read only ledger evidence. The connector still makes the final safety check.
export function cleanupImpact(ledger: Ledger, thread: ThreadRow, now: number, online?: (deviceId: string) => boolean) {
  const { threadId, unread } = thread;
  const sql = ledger.evidenceSql;
  const workers = ledger.workers.listByThread(threadId);
  const activeWorkers = workers.filter(w => ACTIVE_WORKER_STATES.some(state => state === w.state) ||
    ["checking_local", "pending_review", "repairing"].includes(w.gateStatus ?? "")).length;
  const worktrees = workers.flatMap(w => {
    const repo = w.repoId ? ledger.repos.get(w.repoId, w.deviceId) : null;
    if (!w.repoId || (w.sessionId === null && w.branch === null) || w.worktreeStatus === "cleaned" || w.worktreeStatus === "none" ||
        repo?.capabilityKind === "plain" || repo?.writeIsolation === "in-place") return [];
    const blocked = w.worktreeStatus === "cleanup_blocked" || w.worktreeStatus === "cleaning";
    const git = ledger.reports.latestForWorker(w.workerId)?.git;
    const risk = blocked ? "blocked" : git?.dirty ? "dirty" :
      git && git.ahead > 0 && !git.pushed ? "unpushed" :
      w.mode !== "readonly" && (!git || git.dirty !== 0 || (!git.pushed && git.ahead !== 0)) ? "unknown" : null;
    return [{ workerId: w.workerId, deviceId: w.deviceId, branch: w.branch, risk }];
  });
  const sessions = dedicatedSessions(ledger, thread);
  const impact = {
    messages: sql<{ n: number }>`SELECT count(*) n FROM sh_inbound i LEFT JOIN sh_run r ON r.operationId='user:'||i.msgId
      WHERE COALESCE(r.routedThreadId,i.threadId)=${threadId}`[0]!.n +
      sql<{ n: number }>`SELECT count(*) n FROM sh_outbound WHERE threadId=${threadId} OR id IN
        (SELECT replyOutboundId FROM sh_run WHERE routedThreadId=${threadId})`[0]!.n,
    reports: sql<{ n: number }>`SELECT count(*) n FROM sh_report WHERE threadId=${threadId}`[0]!.n,
    artifacts: sql<{ n: number }>`SELECT count(*) n FROM sh_artifact WHERE threadId=${threadId}`[0]!.n,
    media: sql<{ n: number }>`SELECT count(*) n FROM sh_artifact_media WHERE threadId=${threadId}`[0]!.n,
    feedbackItems: sql<{ n: number }>`SELECT count(*) n FROM sh_artifact_feedback_item i
      JOIN sh_artifact_feedback_link l USING(linkId) JOIN sh_artifact_share s USING(shareId) WHERE s.threadId=${threadId}`[0]!.n,
    cleanWorktrees: worktrees.filter(w => !w.risk).length,
    unread,
    questions: sql<{ n: number }>`SELECT count(*) n FROM sh_question WHERE threadId=${threadId} AND status='open'`[0]!.n,
    proposals: sql<{ n: number }>`SELECT count(*) n FROM sh_proposal WHERE threadId=${threadId} AND status='pending_owner'
      AND (expiresAt IS NULL OR expiresAt > ${now})`[0]!.n,
    followups: sql<{ n: number }>`SELECT count(*) n FROM sh_followup WHERE threadId=${threadId} AND status='open'`[0]!.n,
    prWatches: sql<{ n: number }>`SELECT count(*) n FROM sh_pr_watch WHERE threadId=${threadId} AND status='active'`[0]!.n,
    downstream: ledger.deps.blockingByUpstream(threadId).length,
    dependencies: sql<{ n: number }>`SELECT count(*) n FROM sh_thread_dep WHERE threadId=${threadId} AND status='blocking'`[0]!.n,
    shares: sql<{ n: number }>`SELECT count(*) n FROM sh_artifact_share WHERE threadId=${threadId}
      AND revokedAt IS NULL AND expiresAt > ${now}`[0]!.n,
    feedback: sql<{ n: number }>`SELECT count(*) n FROM sh_artifact_feedback_link l JOIN sh_artifact_share s USING(shareId)
      WHERE s.threadId=${threadId} AND l.revokedAt IS NULL AND l.expiresAt > ${now}
      AND s.revokedAt IS NULL AND s.expiresAt > ${now}`[0]!.n,
    activeWorkers,
    orchestration: ledger.committees.activeForThread(threadId).length +
      ledger.parallelGroups.listByThread(threadId).filter(g => ["awaiting_architect","running","premerging","pending_review"].includes(g.status)).length,
    running: thread.state === "running" || sql`SELECT 1 FROM sh_run WHERE status='open'
      AND (routedThreadId=${threadId} OR piSessionId=${thread.piSessionId ?? null}) LIMIT 1`.length > 0,
    takeover: ledger.isThreadTakenOver(threadId),
    pending: thread.state === "waiting_you" || workers.some(w => w.gateStatus === "escalated") ||
      hasThreadDecision(ledger, threadId, now) ||
      sql`SELECT 1 FROM sh_wake WHERE status='pending' AND threadId=${threadId} LIMIT 1`.length > 0,
    worktrees,
    riskyWorktrees: worktrees.filter(w => w.risk).length,
  };
  const blockers: string[] = [];
  if (thread.archived) blockers.push("archived");
  if (thread.archiving) blockers.push("archiving");
  if (impact.running || activeWorkers || impact.orchestration) blockers.push("running");
  if (impact.takeover) blockers.push("takeover");
  const deleteBlockers = blockers.filter(reason => reason !== "archived");
  if (thread.deleting) deleteBlockers.push("deleting");
  if (sql`SELECT 1 FROM sh_web_request WHERE status='pending' AND json_valid(payload)
    AND (json_extract(payload,'$.threadId')=${threadId} OR
      (id LIKE 'sideask:%' AND json_extract(json_extract(payload,'$.req'),'$.threadId')=${threadId})) LIMIT 1`.length)
    deleteBlockers.push("conversation");
  if (sql`SELECT 1 FROM worker_ack a JOIN sh_worker w USING(workerId)
    WHERE w.threadId=${threadId} AND a.processedUpTo<a.upTo LIMIT 1`.length)
    deleteBlockers.push("command");
  if (workers.some(w => w.gateStatus === "escalated") || sql`SELECT 1 FROM sh_gate_review WHERE threadId=${threadId} AND status='running'`.length) deleteBlockers.push("gate");
  if (sql`SELECT 1 FROM sh_consult_root WHERE threadId=${threadId} AND (activeRequests>0 OR rootRequestId IN
    (SELECT rootRequestId FROM sh_consult_request WHERE status IN ('pending','running')))`.length) deleteBlockers.push("consult");
  if (sql`SELECT 1 FROM sh_routine WHERE threadId=${threadId} AND status IN ('active','paused')`.length) deleteBlockers.push("routine");
  if (sql`SELECT 1 FROM sh_project p JOIN sh_artifact a ON a.artifactId=p.blueprintArtifactId
    WHERE a.threadId=${threadId}`.length) deleteBlockers.push("blueprint");
  if (sql`SELECT 1 FROM outbox WHERE workerId IN (SELECT workerId FROM sh_worker WHERE threadId=${threadId})
    AND state NOT IN ('done','failed','expired','cancelled','ambiguous') LIMIT 1`.length ||
    sql`SELECT 1 FROM sh_offline_dispatch WHERE threadId=${threadId} AND status IN ('waiting','offered','switching')`.length)
    deleteBlockers.push("command");
  if (sql`SELECT 1 FROM sh_artifact_media WHERE threadId=${threadId} AND state='uploading' AND expiresAt>${now}`.length)
    deleteBlockers.push("upload");
  if (sessions.some(id => sql`SELECT 1 FROM sh_run WHERE piSessionId=${id} AND status='open' LIMIT 1`.length))
    deleteBlockers.push("conversation");
  if (sql`SELECT 1 FROM sh_outbound WHERE threadId=${threadId} AND status='sending' LIMIT 1`.length)
    deleteBlockers.push("command");
  if (sessions.length && sql`SELECT 1 FROM sqlite_master WHERE name='pi_tasks'`.length &&
      sessions.some(id => sql`SELECT 1 FROM pi_tasks WHERE conversation_id=${id} AND status!='terminal' LIMIT 1`.length ||
        sql`SELECT 1 FROM pi_submissions WHERE conversation_id=${id} AND status IN ('queued','placed') LIMIT 1`.length))
    deleteBlockers.push("conversation");
  for (const tree of worktrees) {
    if (tree.risk && !deleteBlockers.includes(tree.risk)) deleteBlockers.push(tree.risk);
    if (!(online ? online(tree.deviceId) : ledger.machines.get(tree.deviceId)?.online) && !deleteBlockers.includes("offline"))
      deleteBlockers.push("offline");
  }
  const revision = createHash("sha256").update(JSON.stringify([
    workers.map(w => [w.workerId,w.state,w.worktreeStatus,w.gateStatus,w.lastEventAt]),
    threadId, thread.lastActivityAt, thread.projectId, thread.title, sql`SELECT workflowRevision FROM sh_thread WHERE threadId=${threadId}`[0], thread.constraintRevision, sessions, blockers,
    // Liveness is checked again at delete time. It does not change archive impact.
    deleteBlockers.filter(reason => reason !== "offline"), impact,
    sql`SELECT shareId,revokedAt,expiresAt FROM sh_artifact_share WHERE threadId=${threadId} ORDER BY shareId`,
    sql`SELECT artifactId,sha256 FROM sh_artifact WHERE threadId=${threadId} ORDER BY artifactId`,
  ])).digest("hex");
  return { threadId, title: thread.title, revision, canArchive: !blockers.length, canDelete: !deleteBlockers.length,
    deleteBlockers: [...new Set(deleteBlockers)], blockers, impact };
}

interface ArchiveScope {
  olderThanDays: number;
  projectId: string | null;
  threadIds?: string[];
}

export function archiveScope(body: Record<string, unknown>, batch: boolean): ArchiveScope {
  const { olderThanDays, projectId = null, threadIds } = body;
  if (typeof olderThanDays !== "number" || ![7, 14, 30].includes(olderThanDays) ||
      (projectId !== null && (typeof projectId !== "string" || !/^[\w-]{1,128}$/.test(projectId))) ||
      (threadIds !== undefined && (!batch || !Array.isArray(threadIds) || threadIds.length > 200 ||
        threadIds.some(id => typeof id !== "string" || !/^[\w-]{1,128}$/.test(id))))) {
    throw new WorkspaceError("bad_request", 400);
  }
  return { olderThanDays, projectId, ...(threadIds ? { threadIds: [...new Set<string>(threadIds)] } : {}) };
}

export function archiveTargets(ledger: Ledger, scope: ArchiveScope, now: number) {
  return scope.threadIds ?? ledger.threads.list()
    .filter(t => (!scope.projectId || t.projectId === scope.projectId) && t.lastActivityAt <= now - scope.olderThanDays * 86_400_000)
    .map(t => t.threadId);
}

type Entry = { threadId: string; title: string };
type Skipped = Entry & { reasons: string[] };

export async function archiveSelection(ledger: Ledger, scope: ArchiveScope, targets: string[], now: () => number,
  batch?: { id: string; archive: (input: ThreadArchiveInput) => Promise<ThreadArchiveResult> }) {
  const eligible: Entry[] = [], skipped: Skipped[] = [], archived: Entry[] = [], failed: Skipped[] = [];
  for (const threadId of targets) {
    const thread = ledger.threads.get(threadId);
    const entry = { threadId, title: thread?.title ?? threadId };
    const id = batch ? `batch:${batch.id}:${threadId}` : "";
    if (batch && ledger.webRequests.get("archive:" + id)?.status === "done") {
      archived.push(entry);
      continue;
    }
    if (!thread || (scope.projectId && thread.projectId !== scope.projectId)) {
      skipped.push({ threadId, title: threadId, reasons: ["outOfScope"] });
      continue;
    }
    const at = now();
    const { impact, blockers, revision } = cleanupImpact(ledger, thread, at);
    const reasons = [...blockers];
    if (thread.lastActivityAt > at - scope.olderThanDays * 86_400_000) reasons.push("recent");
    for (const key of ["unread", "questions", "proposals", "followups", "prWatches", "downstream",
      "dependencies", "pending", "shares", "feedback", "riskyWorktrees"] as const) {
      if (impact[key]) reasons.push(key);
    }
    if (reasons.length) skipped.push({ ...entry, reasons });
    else if (!batch) eligible.push(entry);
    else {
      try {
        await batch.archive({ id, threadId, archived: true, cleanupPolicy: "auto", revision });
        archived.push(entry);
      } catch (error) {
        const conflict = error instanceof WorkspaceError && error.status === 409;
        (conflict ? skipped : failed).push({ ...entry, reasons: [conflict ? "changed" : "failed"] });
      }
    }
  }
  return batch ? { archived, skipped, failed } : { eligible, skipped };
}
