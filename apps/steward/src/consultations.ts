// ADR-0028. The only inputs to this store are Steward-owned bindings. No wire
// message, tool argument or role session can supply a grant, limit or origin.
import { digestQuestion, type CouncilEvidenceManifest } from "./council.ts";
import { isSupersededOutcome } from "./auto-handoff-policy.ts";
import { MAX_AUTO_HOPS, type WorkerRow, type ThreadRow, type ReportRow } from "./ledger-types.ts";
import { roleCoversRepo } from "./role-templates.ts";
import type { ResidentRoleRow } from "./ledger-roles.ts";
import type { SqlExecutor } from "./schema.ts";
import type { StoreArtifactInput } from "./profiles-artifacts.ts";

export type ResultKind =
  | "answered"
  | "insufficient_evidence"
  | "conflict"
  | "out_of_scope"
  | "unavailable"
  | "expired";
type Kind = "fact_query" | "contract_clarify" | "reproduce" | "consult" | "review";
type Policy = {
  maxDepth: number;
  maxActive: number;
  maxRequests: number;
  maxReviews: number;
  maxCost: number;
};
const limits: Policy = { maxDepth: 1, maxActive: 2, maxRequests: 4, maxReviews: 2, maxCost: 20 };
export const workerReserve = 5;
export type ConsultScope = {
  commandId: string | null;
  workerId: string;
  repoId: string;
  deviceId: string;
  constraintRevision: number;
  purpose: Kind;
  ownerRoleId: string | null;
  reportSeq: number | null;
  topic?: string;
  reviewer?: string;
  manifest?: CouncilEvidenceManifest;
  patchId?: string;
  diagnosisId?: string;
};
export type ConsultBinding = {
  requestId: string;
  rootRequestId: string;
  subjectRevision: string | null;
};
export type ConsultRequest = ConsultBinding & {
  kind: Kind;
  sourceKind: "role" | "worker" | "steward";
  sourceId: string;
  targetKind: "worker" | "role" | "artifact" | "readonly_worker";
  targetId: string;
  scopeSnapshotJson: string;
  executionIdempotencyKey: string;
  status: "pending" | "running" | "settled" | "expired" | "cancelled";
  costSettlementState: "reserved" | "released" | "unknown_held" | "settled";
  reservedCost: number;
  settledCost: number | null;
  costReceiptRef: string | null;
  resultKind: ResultKind | null;
  resultArtifactId: string | null;
};
type Root = PolicySnapshot & {
  usedRequests: number;
  activeRequests: number;
  usedReviewRounds: number;
  reservedCost: number;
  settledCost: number;
  expiresAt: number;
  stoppedAt: number | null;
};
type PolicySnapshot = {
  rootRequestId: string;
  threadId: string;
  originRef: string;
  policySnapshotJson: string;
};
export type Admission = Pick<
  ConsultRequest,
  | "requestId"
  | "kind"
  | "sourceKind"
  | "sourceId"
  | "targetId"
  | "targetKind"
  | "subjectRevision"
  | "reservedCost"
> & {
  rootRequestId?: string;
  threadId: string;
  scope: ConsultScope;
  parentRequestId?: string;
  depth?: number;
};
type Deps = {
  sql: SqlExecutor;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  worker: (id: string) => WorkerRow | null;
  thread: (id: string) => ThreadRow | null;
  role: (id: string) => ResidentRoleRow | null;
  report: (id: string) => ReportRow | null;
  site: (repo: string, device: string) => boolean;
  takeover: (id: string) => boolean;
  withdraw: (id: string) => boolean;
  artifact: (input: StoreArtifactInput) => { artifactId: string };
  note: (thread: string, text: string, refs: Record<string, unknown>) => void;
  ask: (thread: string, id: string, text: string) => void;
};
// Free-text legacy advisors lack a typed response. Never relay an explicit
// request to expand permissions or change an approved constraint as advice.
export function consultationResult(text: string): ResultKind {
  if (/out_of_scope|扩大权限|扩权|未授权仓库|unauthori[sz]ed repo|additional permissions/i.test(text))
    return "out_of_scope";
  if (
    /conflict|(?:新增|添加|增加|修改).{0,16}(?:字段|表结构|已确认约束)|(?:更改|改写|变更|推翻).{0,20}约束|(?:add|alter|change).{0,32}(?:column|schema|field|constraint)/i.test(
      text,
    )
  )
    return "conflict";
  return text.trim() ? "answered" : "insufficient_evidence";
}

export function parseConsultationAnswer(text: string): { kind: ResultKind; body: string } {
  try {
    const reply = JSON.parse(text);
    if (
      typeof reply.answer === "string" &&
      ["answered", "conflict", "out_of_scope", "insufficient_evidence", "unavailable"].includes(
        reply.resultKind,
      )
    ) {
      const kind =
        reply.requiresPermission === true
          ? "out_of_scope"
          : reply.changesConstraints === true
            ? "conflict"
            : reply.resultKind === "answered"
              ? consultationResult(reply.answer)
              : reply.resultKind;
      return { kind, body: reply.answer };
    }
  } catch {
    /* Unstructured output is never accepted as a positive result. */
  }
  return { kind: "insufficient_evidence", body: "未收到可校验的结构化结论。" };
}

export function scopeOf(r: ConsultRequest): ConsultScope {
  return JSON.parse(r.scopeSnapshotJson);
}
export function revisionOf(report: ReportRow | null) {
  return report?.git?.head ?? null;
}
export function consultScope(
  worker: WorkerRow,
  thread: ThreadRow,
  report: ReportRow | null,
  purpose: Kind,
): ConsultScope {
  return {
    commandId: worker.cmdId,
    workerId: worker.workerId,
    repoId: worker.repoId!,
    deviceId: worker.deviceId,
    purpose,
    ownerRoleId: thread.ownerRoleId ?? null,
    constraintRevision: thread.constraintRevision ?? 0,
    reportSeq: report?.seq ?? null,
  };
}

export function createConsultations(d: Deps) {
  const { sql, tx, now } = d;
  const root = (id: string) => sql<Root>`SELECT * FROM sh_consult_root WHERE rootRequestId=${id}`[0];
  const get = (id: string) => sql<ConsultRequest>`SELECT * FROM sh_consult_request WHERE requestId=${id}`[0];
  // All new isolated workers are registered with their execution key. Reuse
  // its UNIQUE index on the status hot path rather than scanning every root.
  const forWorker = (id: string) =>
    sql<ConsultRequest>`SELECT * FROM sh_consult_request
    WHERE executionIdempotencyKey=(SELECT cmdId FROM sh_worker WHERE workerId=${id})
      AND targetKind='readonly_worker' AND targetId=${id}`[0];

  function allowed(
    threadId: string,
    r: Pick<Admission, "kind" | "sourceKind" | "sourceId" | "targetKind" | "targetId" | "subjectRevision">,
    s: ConsultScope,
    creating = false,
  ) {
    const t = d.thread(threadId),
      w = d.worker(s.workerId);
    if (
      !t ||
      t.archived ||
      t.archiving ||
      d.takeover(threadId) ||
      (t.constraintRevision ?? 0) !== s.constraintRevision ||
      (t.ownerRoleId ?? null) !== s.ownerRoleId ||
      !w ||
      w.threadId !== threadId ||
      w.workerRelation === "sibling" ||
      w.cmdId !== s.commandId ||
      w.mode !== "write" ||
      w.proposalDepth ||
      isSupersededOutcome(w.lastOutcome) ||
      ["lost", "broken"].includes(w.state) ||
      w.lastOutcome === "cancelled" ||
      w.worktreeStatus === "cleaned" ||
      w.unreachable ||
      !s.repoId ||
      w.repoId !== s.repoId ||
      w.deviceId !== s.deviceId ||
      !d.site(s.repoId, s.deviceId) ||
      sql`SELECT 1 FROM device WHERE deviceId=${s.deviceId} AND revoked=1`.length ||
      sql`SELECT 1 FROM sh_context_state WHERE scopeKind='worker' AND scopeId=${s.workerId}`.length
    )
      return false;
    const report = d.report(w.workerId);
    if (
      s.purpose !== r.kind ||
      (report?.seq ?? null) !== s.reportSeq ||
      revisionOf(report) !== r.subjectRevision ||
      (r.kind === "review" &&
        (!r.subjectRevision || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(r.subjectRevision)))
    )
      return false;
    const covers = (id: string) => {
      const role = d.role(id);
      return !!role && role.status === "active" && roleCoversRepo(role, s.repoId);
    };
    if (s.ownerRoleId && !covers(s.ownerRoleId)) return false;
    if (
      s.patchId &&
      !sql`SELECT 1 FROM sh_artifact WHERE artifactId=${s.patchId} AND kind='patch'
        AND workerId=${w.workerId} AND threadId=${threadId} AND headSha=${r.subjectRevision}`.length
    )
      return false;
    if (
      s.reviewer &&
      (w.state !== "idle" ||
        w.lastOutcome !== "reported:done" ||
        !r.subjectRevision ||
        !sql`SELECT 1 FROM sh_thread_repo
      WHERE threadId=${threadId} AND repoId=${s.repoId}`.length)
    )
      return false;
    if (
      r.sourceKind === "role"
        ? r.sourceId !== s.ownerRoleId || !covers(r.sourceId)
        : r.sourceKind === "worker"
          ? r.sourceId !== w.workerId
          : r.sourceKind !== "steward" || r.sourceId !== "steward"
    )
      return false;
    if (
      !r.targetId ||
      r.sourceId === r.targetId ||
      (s.reviewer && (!covers(s.reviewer) || s.reviewer === s.ownerRoleId))
    )
      return false;
    if (r.targetKind === "role") return covers(r.targetId) && s.reviewer === r.targetId;
    if (r.targetKind === "artifact") {
      if (!s.reviewer) return false;
      if (s.diagnosisId) return r.targetId === s.diagnosisId && diagnosis(threadId, r, s) === s.diagnosisId;
      return r.targetId === "report:" + s.workerId + ":" + s.reportSeq || s.patchId === r.targetId;
    }
    const peer = d.worker(r.targetId);
    if (!peer && creating && r.targetKind === "readonly_worker") return true;
    return (
      !!peer &&
      peer.mode === "readonly" &&
      peer.threadId === threadId &&
      peer.repoId === s.repoId &&
      peer.deviceId === s.deviceId &&
      peer.workerId !== w.workerId &&
      !isSupersededOutcome(peer.lastOutcome) &&
      !sql`SELECT 1 FROM sh_context_state WHERE scopeKind='worker' AND scopeId=${peer.workerId}`.length &&
      (r.targetKind === "readonly_worker"
        ? peer.workerRelation === "sibling" && peer.parentWorker === w.workerId
        : r.targetKind === "worker" && peer.workerRelation !== "sibling")
    );
  }

  // Never carry a float remainder across releases. The bounded request set is the
  // source of truth, including holds attached to already terminal requests.
  function reconcile(id: string) {
    sql`UPDATE sh_consult_root SET (activeRequests,reservedCost,settledCost)=(
      SELECT COUNT(*) FILTER (WHERE status IN ('pending','running')),
        ROUND(COALESCE(SUM(reservedCost) FILTER (WHERE costSettlementState IN ('reserved','unknown_held')),0),9),
        ROUND(COALESCE(SUM(settledCost),0),9)
      FROM sh_consult_request WHERE rootRequestId=${id}) WHERE rootRequestId=${id}`;
  }

  function reserve(a: Admission) {
    return tx(() => {
      const t = d.thread(a.threadId);
      if (
        !t ||
        a.parentRequestId != null ||
        (a.depth ?? 1) !== 1 ||
        !a.requestId ||
        !Number.isFinite(a.reservedCost) ||
        a.reservedCost < 0 ||
        (a.targetKind !== "artifact" && a.reservedCost <= 0)
      )
        return null;
      // A new session, model, target or role cannot mint a fresh budget. A second
      // Thread derived from the same Owner message cannot adopt its authority.
      const origin = t.createdFromMsg ? "owner:" + t.createdFromMsg : "thread:" + t.threadId;
      const id = "consult:" + digestQuestion(origin);
      if (a.rootRequestId !== undefined && a.rootRequestId !== id) return null;
      const old = get(a.requestId);
      const scope = JSON.stringify(a.scope);
      if (old)
        return old.rootRequestId === id &&
          root(id)?.threadId === a.threadId &&
          old.sourceId === a.sourceId &&
          old.sourceKind === a.sourceKind &&
          old.targetId === a.targetId &&
          old.targetKind === a.targetKind &&
          old.kind === a.kind &&
          old.subjectRevision === a.subjectRevision &&
          old.scopeSnapshotJson === scope
          ? old
          : null;
      if (!allowed(t.threadId, a, a.scope, true) || (t.autoHops ?? 0) >= MAX_AUTO_HOPS) return null;
      if (
        a.targetKind === "readonly_worker" &&
        (d.worker(a.targetId) ||
          sql`SELECT 1 FROM sh_consult_request
        WHERE targetKind='readonly_worker' AND targetId=${a.targetId}`.length)
      )
        return null;
      const at = now();
      if (a.reservedCost > limits.maxCost) return null;
      sql`INSERT OR IGNORE INTO sh_consult_root(rootRequestId,threadId,originRef,policySnapshotJson,expiresAt)
        VALUES(${id},${t.threadId},${origin},${JSON.stringify(limits)},${at + 30 * 60_000})`;
      const b = root(id)!;
      const p: Policy = JSON.parse(b.policySnapshotJson);
      const reviews = Number(a.kind === "review");
      if (
        b.threadId !== t.threadId ||
        b.originRef !== origin ||
        b.stoppedAt !== null ||
        b.expiresAt <= at ||
        !(
          1 <= p.maxDepth &&
          b.activeRequests < p.maxActive &&
          b.usedRequests < p.maxRequests &&
          b.usedReviewRounds + reviews <= p.maxReviews &&
          b.reservedCost + b.settledCost + a.reservedCost <= p.maxCost
        )
      )
        return null;
      const refs = [
        a.scope.patchId,
        a.scope.diagnosisId,
        a.scope.reportSeq != null ? "report:" + a.scope.workerId + ":" + a.scope.reportSeq : null,
      ].filter(Boolean);
      sql`INSERT INTO sh_consult_request(requestId,rootRequestId,kind,sourceKind,sourceId,targetKind,targetId,
          subjectRevision,scopeSnapshotJson,evidenceRefsJson,status,reservedCost,executionIdempotencyKey,costSettlementState,createdAt)
          VALUES (${a.requestId},${id},${a.kind},${a.sourceKind},${a.sourceId},${a.targetKind},${a.targetId},
          ${a.subjectRevision},${scope},${JSON.stringify(refs)},'pending',${a.reservedCost},${"consult:" + a.requestId},'reserved',${at})`;
      sql`UPDATE sh_consult_root SET usedRequests=usedRequests+1, usedReviewRounds=usedReviewRounds+${reviews}
        WHERE rootRequestId=${id}`;
      reconcile(id);
      return get(a.requestId)!;
    });
  }

  function current(r: ConsultRequest) {
    const b = root(r.rootRequestId);
    return !!b && b.stoppedAt === null && b.expiresAt > now() && allowed(b.threadId, r, scopeOf(r));
  }
  function matching(key: ConsultBinding) {
    const r = get(key.requestId);
    return r && r.rootRequestId === key.rootRequestId && r.subjectRevision === key.subjectRevision ? r : null;
  }

  // 'pending' means no downstream side effects are possible. Consume this
  // single-use ticket immediately before the first external call/send.
  function claim(key: ConsultBinding) {
    return tx(() => {
      const r = matching(key);
      if (!r || r.status !== "pending" || r.costSettlementState !== "reserved") return false;
      if (!current(r)) {
        cancel(r.requestId);
        return false;
      }
      return (
        sql`UPDATE sh_consult_request SET status='running'
        WHERE requestId=${r.requestId} AND status='pending' AND costSettlementState='reserved' RETURNING requestId`
          .length === 1
      );
    });
  }

  function cancel(id: string) {
    return tx(() => {
      const r = get(id);
      if (!r || !["pending", "running"].includes(r.status)) return false;
      const expired = root(r.rootRequestId)!.expiresAt <= now();
      sql`UPDATE sh_consult_request SET status=${expired ? "expired" : "cancelled"},settledAt=${now()},
        resultKind=${expired ? "expired" : "unavailable"},
        costSettlementState=CASE WHEN costSettlementState='settled' THEN 'settled'
          WHEN status='pending' THEN 'released' ELSE 'unknown_held' END
        WHERE requestId=${id} AND status IN ('pending','running')`;
      if (r.targetKind === "readonly_worker") {
        sql`UPDATE outbox SET state='expired',failReason='consult_closed' WHERE workerId=${r.targetId}
          AND kind='start_worker' AND state IN ('queued','sent')`;
        if (r.status === "pending") {
          sql`UPDATE sh_proposal SET status='declined' WHERE id=${id} AND status IN ('auto_approved','approved','dispatched')`;
          d.withdraw(r.targetId);
        }
      }
      reconcile(r.rootRequestId);
      return true;
    });
  }

  // Metering and the business result are independent streams. A receipt may
  // arrive before the answer or after cancellation. Neither reopens work.
  function hold(id: string) {
    sql`UPDATE sh_consult_request SET costSettlementState='unknown_held'
      WHERE requestId=${id} AND status='running' AND costSettlementState='reserved'`;
  }

  function charge(key: ConsultBinding, cost: number, ref: string) {
    return tx(() => {
      const r = matching(key);
      if (!r || !ref?.trim() || !Number.isFinite(cost) || cost < 0) return false;
      const changed = sql`UPDATE sh_consult_request SET costSettlementState='settled',costReceiptRef=${ref},
          settledCost=${cost} WHERE requestId=${r.requestId} AND status!='pending'
          AND costSettlementState IN ('reserved','unknown_held') AND costReceiptRef IS NULL
          AND NOT EXISTS (SELECT 1 FROM sh_consult_request WHERE costReceiptRef=${ref}) RETURNING requestId`;
      if (changed.length) {
        reconcile(r.rootRequestId);
        if (cost > r.reservedCost) {
          const b = root(r.rootRequestId)!;
          stop(b.threadId);
          d.ask(
            b.threadId,
            "consult-cost:" + r.requestId,
            "实际费用超过预留上限，已停止会诊，请核对费用凭证。",
          );
        }
      }
      return changed.length === 1;
    });
  }

  function finish(key: ConsultBinding, kind: ResultKind, body: string, measuredReceiptRef?: string) {
    return tx(() => {
      const r = matching(key);
      if (!r) return null;
      const b = root(r.rootRequestId)!;
      if (r.status !== "running" || !current(r)) {
        if (r.status === "running") cancel(r.requestId);
        d.note(b.threadId, "会诊迟到回执，仅记历史", { requestId: r.requestId, kind });
        return null;
      }
      if (
        kind === "answered" &&
        (!body.trim() || (r.kind === "review" && (!scopeOf(r).manifest || !measuredReceiptRef)))
      )
        kind = "insufficient_evidence";
      const artifact = d.artifact({
        threadId: b.threadId,
        kind: "diagnosis",
        headSha: r.subjectRevision,
        summary: "会诊 · " + r.kind + " · " + kind,
        content: body.slice(0, 1000),
        metadata: {
          internalConsult: true,
          measuredReceiptRef,
          requestId: r.requestId,
          rootRequestId: r.rootRequestId,
          subjectRevision: r.subjectRevision,
          resultKind: kind,
          reviewer: scopeOf(r).reviewer ?? null,
          independent:
            kind === "answered" &&
            r.kind === "review" &&
            !!scopeOf(r).manifest &&
            r.targetKind === "readonly_worker",
        },
      });
      sql`UPDATE sh_consult_request SET status='settled',resultKind=${kind},resultArtifactId=${artifact.artifactId},
          settledAt=${now()},costSettlementState=CASE WHEN costSettlementState='settled' THEN 'settled' ELSE 'unknown_held' END
          WHERE requestId=${r.requestId} AND status='running'`;
      reconcile(r.rootRequestId);
      d.note(b.threadId, "会诊结束 · " + kind, { requestId: r.requestId, artifactId: artifact.artifactId });
      if (
        kind === "conflict" ||
        kind === "out_of_scope" ||
        kind === "unavailable" ||
        kind === "insufficient_evidence"
      )
        d.ask(
          b.threadId,
          "consult:" + r.requestId,
          "会诊（" + kind + "）需要你决定是否调整方案或补充证据。现有范围保持不变。\n" + body.slice(0, 500),
        );
      return get(r.requestId)!;
    });
  }

  function usable(key: ConsultBinding) {
    const r = matching(key);
    return (
      !!r &&
      r.status === "settled" &&
      r.resultKind === "answered" &&
      current(r) &&
      !!sql`SELECT 1 FROM sh_artifact WHERE artifactId=${r.resultArtifactId} AND headSha IS ${r.subjectRevision}
        AND json_extract(metadataJson,'$.requestId')=${r.requestId}
        AND json_extract(metadataJson,'$.rootRequestId')=${r.rootRequestId}`.length
    );
  }
  // Fixed topics have identical questions. Only a direct, still-usable answer
  // with the very same evidence, requester and reviewer can satisfy a repeat.
  // Never chain caches or substitute a previous review for a fresh round.
  function diagnosis(
    threadId: string,
    r: Pick<Admission, "kind" | "sourceKind" | "sourceId" | "subjectRevision">,
    scope: ConsultScope,
  ): string | null {
    if (!scope.reviewer || !scope.topic || !r.subjectRevision || r.kind === "review") return null;
    const rows = sql<ConsultRequest>`SELECT q.* FROM sh_consult_request q JOIN sh_consult_root b USING(rootRequestId)
      WHERE b.threadId=${threadId} AND q.kind=${r.kind} AND q.sourceKind=${r.sourceKind}
        AND q.sourceId=${r.sourceId} AND q.subjectRevision=${r.subjectRevision}
        AND q.targetKind IN ('role','readonly_worker') AND q.resultKind='answered'
      ORDER BY q.settledAt DESC`;
    for (const prior of rows) {
      const s = scopeOf(prior);
      if (
        s.workerId === scope.workerId &&
        s.reviewer === scope.reviewer &&
        s.topic === scope.topic &&
        s.patchId === scope.patchId &&
        usable(prior)
      )
        return prior.resultArtifactId;
    }
    return null;
  }

  function stop(threadId: string) {
    return tx(() => {
      const runningWorkers: string[] = [];
      sql`UPDATE sh_consult_root SET stoppedAt=${now()} WHERE threadId=${threadId} AND stoppedAt IS NULL`;
      for (const r of sql<ConsultRequest>`SELECT q.* FROM sh_consult_request q JOIN sh_consult_root b USING(rootRequestId)
          WHERE b.threadId=${threadId} AND q.status IN ('pending','running')`) {
        if (r.targetKind === "readonly_worker" && r.status === "running") runningWorkers.push(r.targetId);
        cancel(r.requestId);
      }
      return runningWorkers;
    });
  }
  function sweep(restarting = false) {
    tx(() => {
      for (const r of sql<ConsultRequest>`SELECT q.* FROM sh_consult_request q JOIN sh_consult_root b USING(rootRequestId)
          WHERE q.status IN ('pending','running') AND (${+restarting}=1 OR b.expiresAt<=${now()} OR b.stoppedAt IS NOT NULL)`) {
        const b = root(r.rootRequestId)!;
        if (r.status === "pending" || b.stoppedAt !== null || b.expiresAt <= now()) cancel(r.requestId);
        else {
          hold(r.requestId);
          // A lost stateless invocation has no session to recover.
          if (r.targetKind !== "readonly_worker") cancel(r.requestId);
          else
            sql`UPDATE outbox SET state='ambiguous',failReason='consult_unknown' WHERE workerId=${r.targetId}
            AND kind='start_worker' AND state IN ('queued','sent')`;
        }
      }
    });
  }
  return {
    reserve,
    root,
    get,
    diagnosis,
    forWorker,
    claim,
    hold,
    charge,
    finish,
    usable,
    current,
    cancel,
    stop,
    sweep,
  };
}
export type Consultations = ReturnType<typeof createConsultations>;
