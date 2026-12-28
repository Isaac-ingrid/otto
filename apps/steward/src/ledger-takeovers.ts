import { createHash } from "node:crypto";
import { TakeoverRequest, takeoverCommandId, takeoverKind, type TakeoverIdentity, type TakeoverReceipt } from "@isaac2ingrid/protocol";
import type { LedgerSql } from "./ledger-types.ts";

export type TakeoverRow = TakeoverIdentity & {
  status: Exclude<TakeoverReceipt["status"],"REFUSED">; initialHead: string | null;
  returnHead: string | null; releasedAt: number | null; updatedAt: number;
};
type Phase = {
  cmdId: string; payload: string; payloadDigest: string; seq: number; receipt: string | null;
  syncError:string|null;
};
export function identity({takeoverId,threadId,workerId,deviceId,repoId,branch}: TakeoverIdentity) {
  return {takeoverId,threadId,workerId,deviceId,repoId,branch};
}

// Older connectors use absolute repo roots as IDs. Only store a fingerprint
// in takeover records. Resolve the original identity from the pinned worker.
export function repositoryKey(value:string) {
  return /^(?:[a-z]:|[\\/])/i.test(value) ?
    "repo:" + createHash("sha256").update(value).digest("hex") : value;
}

export function createTakeovers(sql: LedgerSql, now: () => number) {
  function wire<T extends TakeoverIdentity>(r:T):T {
    const source = sql<{repoId:string}>`SELECT repoId FROM sh_worker
      WHERE workerId=${r.workerId} AND threadId=${r.threadId} AND deviceId=${r.deviceId}`[0];
    if (!source?.repoId || repositoryKey(source.repoId) !== r.repoId) throw new Error("takeover identity mismatch");
    return {...r,repoId:source.repoId};
  }
  const current = (threadId: string) => sql<TakeoverRow>`
    SELECT * FROM sh_owner_takeover WHERE threadId=${threadId} AND releasedAt IS NULL`[0];
  const phase = (id: string) => sql<Phase>`
    SELECT * FROM sh_takeover_phase WHERE takeoverId=${id} ORDER BY seq DESC LIMIT 1`[0];
  const occupied = (threadId?: string | null) => !!threadId && !!current(threadId);
  const branchTaken = (deviceId:string,repoId:string,branch?:string|null) => !!branch && !!sql`
    SELECT 1 FROM sh_owner_takeover WHERE deviceId=${deviceId} AND repoId=${repositoryKey(repoId)}
    AND branch=${branch} AND releasedAt IS NULL`.length;
  // Same outbox and monotonically increasing per-device cseq as Steward.enqueue,
  // but no I/O until the enclosing lifecycle transaction has committed.
  function queue(deviceId:string,workerId:string,cmdId:string,kind:string,payload:string) {
    const cseq = sql<{n:number}>`SELECT MAX(
      COALESCE((SELECT MAX(cseq) FROM outbox WHERE deviceId=${deviceId}),0),
      COALESCE((SELECT lastOutboxCseq FROM device WHERE deviceId=${deviceId}),0))+1 AS n`[0]!.n;
    sql`INSERT INTO outbox(cmdId,deviceId,workerId,cseq,kind,payload,state,createdAt)
        VALUES(${cmdId},${deviceId},${workerId},${cseq},${kind},${payload},'queued',${now()})`;
    sql`UPDATE device SET lastOutboxCseq=${cseq} WHERE deviceId=${deviceId}`;
    return cmdId;
  }
  function intent(c:TakeoverIdentity, step: Pick<TakeoverRequest,"phase"|"expectedHead"|"pr">) {
    const last = phase(c.takeoverId);
    if (last && !last.receipt) throw new Error("unfinished takeover phase");
    const request = TakeoverRequest.parse({...identity(c),seq:(last?.seq ?? 0)+1,...step});
    const payload = JSON.stringify(request);
    const digest = createHash("sha256").update(JSON.stringify(wire(request))).digest("hex");
    const cmdId = takeoverCommandId(request);
    sql`INSERT INTO sh_takeover_phase(cmdId,takeoverId,seq,payload,payloadDigest)
      VALUES(${cmdId},${c.takeoverId},${request.seq},${payload},${digest})`;
    return queue(c.deviceId,c.workerId,cmdId,takeoverKind(request),payload);
  }
  function blocked(kind:string, workerId:string|null|undefined, raw:unknown,deviceId:string) {
    if (!["start_worker","send","interrupt","resume","cleanup_worktree","pr_worker"].includes(kind)) return false;
    const args = (typeof raw === "string" ? JSON.parse(raw) : raw) ?? {};
    if (kind === "interrupt" && !args.then) return false;
    if (occupied(args.threadId) || (args.repoId && branchTaken(deviceId,args.repoId,args.base))) return true;
    for (const id of [workerId,args.workerId,args.handoffFromWorkerId]) {
      if (typeof id !== "string") continue;
      const w = sql<{threadId:string;lastOutcome:string|null}>`SELECT threadId,lastOutcome FROM sh_worker WHERE workerId=${id}`[0];
      if (w && (occupied(w.threadId) || (kind !== "cleanup_worktree" && w.lastOutcome === "superseded:attended_handoff"))) return true;
    }
    return false;
  }
  const active = (deviceId:string) => sql<TakeoverRow>`
    SELECT * FROM sh_owner_takeover WHERE deviceId=${deviceId} AND releasedAt IS NULL`;
  function reminder(id:string) {
    return sql<{head:string|null;enabled:number;dismissed:number;remindAt:number|null}>`
      SELECT * FROM sh_takeover_reminder WHERE takeoverId=${id}`[0];
  }
  function summary(threadId:string) {
    const refusal = sql<Phase>`SELECT * FROM sh_takeover_phase WHERE refusedThread=${threadId}`[0];
    if (refusal?.receipt) {
      const {takeoverId,workerId,deviceId,branch} = TakeoverRequest.parse(JSON.parse(refusal.payload));
      const {error} = JSON.parse(refusal.receipt) as TakeoverReceipt;
      return {takeoverId,workerId,deviceId,branch,error,status:"REFUSED" as const,
        canCancel:false,initialHead:null,returnHead:null,syncError:null,reviewPending:false,enabled:false,reminder:null};
    }
    const c = sql<TakeoverRow>`SELECT * FROM sh_owner_takeover WHERE threadId=${threadId} ORDER BY rowid DESC LIMIT 1`[0];
    if (!c) return null;
    const p = phase(c.takeoverId);
    const receipt: TakeoverReceipt | null = p?.receipt ? JSON.parse(p.receipt) : null;
    const rem = reminder(c.takeoverId);
    const review = sql<{workerId:string|null}>`SELECT workerId FROM sh_takeover_review WHERE takeoverId=${c.takeoverId}`[0];
    return { takeoverId:c.takeoverId, workerId:c.workerId, deviceId:c.deviceId, branch:c.branch,
      canCancel:c.status === "PREPARING" && receipt?.status === "PREPARING" && receipt.stopped,
      status:c.status, initialHead:c.initialHead, returnHead:c.returnHead, error:receipt?.error,
      syncError:p?.syncError,
      reviewPending:!!review && !review.workerId, enabled:rem?.enabled !== 0,
      reminder:c.status === "ACTIVE" && rem?.enabled && !rem.dismissed && (rem.remindAt ?? 0)<=now() ? rem.head : null };
  }
  return { sql, wire, current, phase, occupied, branchTaken, intent, queue, blocked, active, reminder, summary,
    conflicts(threadId:string) {
      return sql<{cmdId:string; state:string; attempts:number}>`
        SELECT cmdId,state,attempts FROM outbox
        WHERE kind IN ('start_worker','send','interrupt','resume','cleanup_worktree','pr_worker')
          AND (state IN ('queued','sent','accepted','ambiguous') OR failReason='ack_timeout')
          AND (workerId IN (SELECT workerId FROM sh_worker WHERE threadId=${threadId})
            OR json_extract(payload,'$.threadId')=${threadId}
            OR json_extract(payload,'$.workerId') IN (SELECT workerId FROM sh_worker WHERE threadId=${threadId})
            OR json_extract(payload,'$.handoffFromWorkerId') IN (SELECT workerId FROM sh_worker WHERE threadId=${threadId}))`;
    },
    expire(cmdId:string) {
      sql`UPDATE outbox SET state='expired',failReason='owner_takeover',held=0
          WHERE cmdId=${cmdId} AND state IN ('queued','sent')`;
    },
  };
}
