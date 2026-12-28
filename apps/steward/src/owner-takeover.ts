import { checkReplay, saveReplay } from "./control-plane-replay.ts";
import type { TakeoverAction as Action } from "@isaac2ingrid/protocol";
import { TakeoverRequest, TakeoverReceipt, TakeoverStatus, settledWriter, ulid } from "@isaac2ingrid/protocol";
import type { Connection } from "agents";
import type { Ledger, WorkerRow } from "./ledger.ts";
import type { ConnState } from "./steward-types.ts";
import { WorkspaceError } from "./workspace.ts";
import { identity, repositoryKey, type TakeoverRow } from "./ledger-takeovers.ts";
import { toPersistedAccount } from "./account-slots.ts";
import { renderOwnerBrief } from "./handoff.ts";

type Deps = {
  ledger:Ledger; conn:(deviceId:string)=>Connection|undefined; deliver:(cmdId:string)=>boolean;
  cleaning:(device:string,repo:string)=>boolean;
  notify:()=>void; arm:()=>void; draining:(deviceId:string)=>boolean;
};
function refuse(code:string):never { throw new WorkspaceError(code,409); }

export function eligibleSource(ledger:Ledger,w:WorkerRow) {
  const thread = ledger.threads.get(w.threadId);
  return !!(thread && !thread.archived && !thread.archiving && settledWriter(w) && !w.unreachable &&
    !w.groupId && (!w.workerRelation || w.workerRelation === "relay") && w.repoId && w.branch &&
    ["active","cleanup_blocked"].includes(w.worktreeStatus ?? "") &&
    ledger.repos.get(w.repoId,w.deviceId)?.capabilityKind === "git" &&
    ledger.repos.get(w.repoId,w.deviceId)?.writeIsolation === "worktree" &&
    !ledger.isThreadTakenOver(w.threadId) && !ledger.takeovers.branchTaken(w.deviceId,w.repoId,w.branch));
}

export class OwnerTakeovers {
  private readonly reads = new Map<string,{ device:string; resolve:(data:unknown)=>void }>();
  private readonly lastSync = new Map<string,number>();
  constructor(private readonly deps:Deps) {}
  private get ledger() { return this.deps.ledger; }
  capable(device:string) {
    const conn = this.deps.conn(device);
    return !!conn && (conn.state as ConnState|null)?.ownerTakeover === true;
  }

  private prepare(threadId:string,workerId:string) {
    const l = this.ledger, t = l.takeovers, sql = t.sql;
    const w = l.workers.get(workerId);
    if (!w || w.threadId !== threadId || !eligibleSource(l,w)) refuse("invalid_source");
    if (!this.capable(w.deviceId) || this.deps.draining(w.deviceId)) refuse("takeover_unavailable");
    if (this.deps.cleaning(w.deviceId,w.repoId!)) refuse("thread_busy");
    if (l.workers.listByThread(threadId).some(x => !["idle","broken"].includes(x.state) ||
      x.worktreeStatus === "cleaning" || !["none","passed"].includes(x.gateStatus ?? "none")) ||
      sql`SELECT 1 FROM sh_gate_review WHERE threadId=${threadId} AND status='running'`.length ||
      sql`SELECT 1 FROM sh_parallel_group WHERE threadId=${threadId} AND status IN
        ('running','awaiting_architect','premerging','pending_review')`.length) refuse("thread_busy");
    const conflicts = t.conflicts(threadId);
    if (conflicts.some(x => x.state !== "queued" || x.attempts > 0)) refuse("command_unknown");
    const takeoverId = ulid(), now = Date.now();
    const c = { takeoverId,threadId,workerId,deviceId:w.deviceId,repoId:repositoryKey(w.repoId!),branch:w.branch! };
    sql`INSERT INTO sh_owner_takeover(takeoverId,threadId,workerId,deviceId,repoId,branch,status,createdAt,updatedAt)
      VALUES(${takeoverId},${threadId},${workerId},${w.deviceId},${c.repoId},${c.branch},'PREPARING',${now},${now})`;
    l.consults.stop(threadId);
    sql`UPDATE sh_takeover_phase SET refusedThread=NULL WHERE refusedThread=${threadId}`;
    sql`INSERT INTO sh_takeover_reminder(takeoverId) VALUES(${takeoverId})`;
    l.cooldowns.removeParkedWorker(w.deviceId,workerId);
    for (const x of conflicts) t.expire(x.cmdId);
    sql`UPDATE sh_wake SET status='skipped' WHERE threadId=${threadId} AND status='pending'`;
    return t.intent(c,{phase:"prepare"});
  }

  async action(threadId:string,a:Action) {
    const l = this.ledger, t = l.takeovers, sql = t.sql;
    const key = "owner-takeover:" + a.id, signature = JSON.stringify([threadId,a]);
    const replay = checkReplay<{takeover:ReturnType<typeof t.summary>}>(l,key,signature);
    if (replay) return replay;
    const c = t.current(threadId);
    if (a.action !== "prepare" && (!c || c.takeoverId !== a.takeoverId)) refuse("stale_takeover");
    if (a.action === "detail" && c) {
      const view = await this.query(c,true);
      const phase = t.phase(c.takeoverId);
      if (!view || !this.matches(c,view) || !phase || view.pending || view.seq !== phase.seq ||
          view.receipt?.cmdId !== phase.cmdId || view.receipt.payloadDigest !== phase.payloadDigest ||
          view.receipt.initialHead !== c.initialHead || !view.receipt.stopped ||
          c.status !== "ACTIVE" || view.status !== "ACTIVE" ||
          typeof view.path !== "string" || !view.receipt || view.receipt.status !== "ACTIVE" ||
          t.current(threadId)?.takeoverId !== c.takeoverId || t.current(threadId)?.status !== "ACTIVE") refuse("takeover_unavailable");
      const brief = l.handoff.build(threadId,c.workerId);
      // dispatch.startWorker falls back to the complete original prompt as thread.goal.
      // A timeline instruction is never a safe goal for a copied brief.
      const thread = l.threads.get(threadId);
      if (brief && thread && sql`SELECT 1 FROM sh_timeline WHERE threadId=${threadId}
          AND kind='user_instruction' AND text=${thread.goal ?? thread.title} LIMIT 1`.length)
        brief.goal = thread.title !== thread.goal ? thread.title : c.branch;
      const first = sql<{receipt:string}>`SELECT receipt FROM sh_takeover_phase WHERE takeoverId=${c.takeoverId} AND seq=1`[0];
      const files = first ? TakeoverReceipt.parse(JSON.parse(first.receipt)).files ?? [] : [];
      return {path:view.path,brief:brief ? renderOwnerBrief(brief,l.repos.get(t.wire(c).repoId,c.deviceId)?.name ?? "",c.branch,c.initialHead!,files,l.workers.get(c.workerId)?.contract) : ""};
    }
    if (a.action === "reconcile" && c) {
      await this.sync(c);
      return {takeover:t.summary(threadId)};
    }
    const mutate = () => {
      if (a.action === "prepare") return this.prepare(threadId,a.workerId ?? "");
      const cancelStopped = c && a.action === "abandon" && c.status === "PREPARING" && t.summary(threadId)?.canCancel;
      if (!c || (c.status !== "ACTIVE" && !cancelStopped)) refuse("stale_takeover");
      const id = c.takeoverId;
      if (a.action === "return" || a.action === "abandon") {
        if (a.confirmed !== true || !this.capable(c.deviceId)) refuse("takeover_unavailable");
        if (a.action === "return" && t.phase(id)?.syncError) refuse("takeover_unavailable");
        const phase = a.action === "return" ? "verify" : "abandon";
        if (!TakeoverRequest.safeParse({...identity(c),seq:2,phase,pr:a.pr}).success) refuse("invalid_pr");
        sql`UPDATE sh_owner_takeover SET status='RETURNING',updatedAt=${Date.now()} WHERE takeoverId=${id}`;
        sql`UPDATE sh_takeover_reminder SET dismissed=1 WHERE takeoverId=${id}`;
        return t.intent(c,{phase,pr:a.pr});
      }
      if (a.action === "disable" || a.action === "enable") {
        sql`UPDATE sh_takeover_reminder SET enabled=${a.action === "enable" ? 1 : 0} WHERE takeoverId=${id}`;
      } else {
        if (!a.head || t.reminder(id)?.head !== a.head) refuse("stale_takeover");
        sql`UPDATE sh_takeover_reminder SET dismissed=${a.action === "continue" ? 1 : 0},
          remindAt=${a.action === "later" ? Date.now()+7200000 : null} WHERE takeoverId=${id}`;
      }
    };
    const {cmd,body} = l.tx(() => {
      const cmd = mutate();
      const body = {takeover:t.summary(threadId)};
      saveReplay(l,key,signature,body);
      return {cmd,body};
    });
    this.deps.notify();
    if (cmd) this.deps.deliver(cmd);
    return body;
  }

  result(device:string|undefined,cmdId:string,data:unknown) {
    const read = this.reads.get(cmdId);
    if (read && read.device === device) { read.resolve(data); return; }
    if (!device || !this.capable(device)) return;
    const parsed = TakeoverReceipt.safeParse(data);
    if (!parsed.success || parsed.data.cmdId !== cmdId) return;
    const l = this.ledger,t = l.takeovers,sql = t.sql, receipt = parsed.data;
    const next = l.tx(() => {
      const c = sql<TakeoverRow>`SELECT c.* FROM sh_owner_takeover c JOIN sh_takeover_phase p
        ON c.takeoverId=p.takeoverId WHERE p.cmdId=${cmdId} AND c.deviceId=${device} AND c.releasedAt IS NULL`[0];
      if (!c) return;
      const p = t.phase(c.takeoverId);
      if (!p || p.receipt || p.cmdId !== cmdId || receipt.payloadDigest !== p.payloadDigest) return;
      const r = TakeoverRequest.parse(JSON.parse(p.payload));
      const {status,initialHead,returnHead,error,stopped} = receipt;
      const id = c.takeoverId, now = Date.now();
      if (JSON.stringify(identity(c)) !== JSON.stringify(identity(r))) return;
      if (r.phase === "prepare") {
        if (c.status !== "PREPARING") return;
        if (status === "PREPARING" && error && stopped && !initialHead) {
          sql`UPDATE sh_worker SET state='idle',lastOutcome='superseded:attended_handoff',updatedAt=${now} WHERE workerId=${c.workerId}`;
          l.recomputeThreadState(c.threadId);
        } else if (status === "REFUSED" && error && !stopped && !initialHead && !returnHead) {
          // Preflight never acquired the directory or touched the process. Roll back
          // only the tentative reservation. The negative receipt remains a tombstone.
          sql`UPDATE sh_takeover_phase SET refusedThread=${c.threadId} WHERE cmdId=${cmdId}`;
          sql`DELETE FROM sh_takeover_reminder WHERE takeoverId=${id}`;
          sql`DELETE FROM sh_owner_takeover WHERE takeoverId=${id} AND status='PREPARING'`;
        } else {
          if (!stopped || status !== "ACTIVE" || !initialHead || error) return;
          const w = l.workers.get(c.workerId);
          if (!w || w.threadId !== c.threadId || !w.repoId || repositoryKey(w.repoId) !== c.repoId || w.deviceId !== device || w.branch !== c.branch) return;
          const lineage = [...new Set([...(w.lineageEngines ?? []),w.agent,"human"])];
          sql`UPDATE sh_worker SET state='idle',lastOutcome='superseded:attended_handoff',
            lineageEnginesJson=${JSON.stringify(lineage)},updatedAt=${now} WHERE workerId=${w.workerId}`;
          sql`UPDATE sh_owner_takeover SET status='ACTIVE',initialHead=${initialHead},updatedAt=${now} WHERE takeoverId=${id}`;
          l.cooldowns.removeParkedWorker(device,w.workerId);
          l.questions.closeOpenForWorker(w.workerId,"superseded_by_handoff");
          l.notifications.cancelUnsentForWorker(w.workerId,["quota_hold","failure_push","stall_notice"]);
          l.recomputeThreadState(c.threadId);
        }
      } else {
        if (c.status !== "RETURNING" || !stopped || (initialHead ?? null) !== c.initialHead ||
            (!initialHead && r.phase !== "abandon")) return;
        if (error && status === "ACTIVE" && !returnHead && r.phase !== "abandon") {
          sql`DELETE FROM sh_takeover_review WHERE takeoverId=${id} AND workerId IS NULL`;
          sql`UPDATE sh_owner_takeover SET status='ACTIVE',returnHead=NULL,updatedAt=${now} WHERE takeoverId=${id}`;
        } else if (error) return;
        else if (r.phase === "verify" && status === "RETURNING" && returnHead) {
          sql`UPDATE sh_owner_takeover SET returnHead=${returnHead},updatedAt=${now} WHERE takeoverId=${id}`;
          sql`INSERT INTO sh_takeover_review(takeoverId,head) VALUES(${id},${returnHead})`;
        } else if ((r.phase === "confirm" && status === "RELEASED" && returnHead === r.expectedHead && returnHead === c.returnHead) ||
                   (r.phase === "abandon" && status === "ABANDONED" && !returnHead)) {
          sql`UPDATE sh_owner_takeover SET status=${status},releasedAt=${now},updatedAt=${now} WHERE takeoverId=${id}`;
        } else return;
      }
      const saved = JSON.stringify(receipt);
      sql`UPDATE sh_takeover_phase SET receipt=${saved},syncError=NULL WHERE cmdId=${cmdId}`;
      sql`UPDATE outbox SET state='done',result=${saved},failReason=NULL WHERE cmdId=${cmdId}`;
      if (status === "RETURNING") return t.intent(c,{phase:"confirm",expectedHead:returnHead,pr:r.pr});
    });
    this.deps.notify();
    if (next) this.deps.deliver(next);
    this.reviews(device);
  }

  // Registration, pinned launch and dedup key commit together. A missing alternate
  // agent leaves a visible pending review, never an implicit same-engine fallback.
  private reviews(device:string) {
    const l = this.ledger, t = l.takeovers, sql = t.sql;
    if (!this.capable(device) || this.deps.draining(device)) return;
    for (const c of sql<TakeoverRow>`SELECT c.* FROM sh_owner_takeover c JOIN sh_takeover_review r
        ON r.takeoverId=c.takeoverId WHERE c.deviceId=${device} AND c.status='RELEASED'
        AND r.workerId IS NULL AND c.returnHead=r.head`) {
      const cmd = l.tx(() => {
        const m = l.machines.get(device), w = l.workers.get(c.workerId), thread = l.threads.get(c.threadId);
        if (!m || !w || !thread || thread.archived || thread.archiving || t.occupied(c.threadId)) return;
        for (const agent of m.agents) {
          if (agent === "human" || agent === w.agent || w.lineageEngines?.includes(agent) ||
              !m.agentCapabilities?.[agent]?.readonly) continue;
          const slot = l.cooldowns.pickSlot(m,{agent,requestedAccount:"auto"});
          if (!slot.ok) continue;
          const cmdId = "takeover-review:" + c.takeoverId, workerId = "w_" + ulid(), account = toPersistedAccount(slot.slot);
          const input = {threadId:c.threadId,workerId,mode:"readonly",agent,account,repoId:t.wire(c).repoId};
          l.workers.register({...input,deviceId:device,cmdId,parentWorker:w.workerId,workerRelation:"sibling",hasWorktree:true});
          sql`UPDATE sh_takeover_review SET workerId=${workerId} WHERE takeoverId=${c.takeoverId}`;
          l.recomputeThreadState(c.threadId);
          return t.queue(device,workerId,cmdId,"start_worker",JSON.stringify({...input,base:c.returnHead,reviewHead:c.returnHead,
            prompt:`只读验收提交 ${c.returnHead}。人工阶段引擎未知，无法确认异构。核对目标、运行验证并报告问题，失败时另开修复。目标：${thread.title}`}));
        }
      });
      if (cmd) { this.deps.arm(); this.deps.deliver(cmd); this.deps.notify(); }
    }
  }

  private query(c:TakeoverRow,detail=false):Promise<TakeoverStatus|null> {
    const p = this.ledger.takeovers.phase(c.takeoverId), conn = this.deps.conn(c.deviceId);
    if (!p || !conn || !this.capable(c.deviceId)) return Promise.resolve(null);
    const id = "status:" + ulid();
    return new Promise(resolve => {
      const done = (value:unknown) => { clearTimeout(timer); this.reads.delete(id); resolve(TakeoverStatus.safeParse(value).data ?? null); };
      const timer = setTimeout(() => done(null),5000);
      this.reads.set(id,{device:c.deviceId,resolve:done});
      try {
        conn.send(JSON.stringify({t:"cmd",kind:"takeover_status",cseq:0,id,
          args:{...identity(this.ledger.takeovers.wire(c)),cmdId:p.cmdId,payloadDigest:p.payloadDigest,detail}}));
      } catch { done(null); }
    });
  }

  private matches(c:TakeoverRow,view:TakeoverStatus) {
    const p = this.ledger.takeovers.phase(c.takeoverId);
    return p && view && p.cmdId === view.cmdId && p.payloadDigest === view.payloadDigest &&
      JSON.stringify(identity(c)) === JSON.stringify(identity({...view,repoId:repositoryKey(view.repoId)})) &&
      (!c.initialHead || c.initialHead === view.initialHead);
  }

  private async sync(c:TakeoverRow) {
    const view = await this.query(c);
    const t = this.ledger.takeovers,p = t.phase(c.takeoverId);
    if (!p || t.current(c.threadId)?.takeoverId !== c.takeoverId) return;
    if (view && view.cmdId !== p.cmdId) return; // phase advanced while the query was in flight
    const problem = !view || !this.matches(c,view) ? "status_unavailable"
      : view.receipt && (view.seq !== p.seq || view.receipt.cmdId !== p.cmdId ||
          view.receipt.payloadDigest !== p.payloadDigest ||
          (view.status !== view.receipt.status && !(view.status === null && view.receipt.status === "REFUSED")) ||
          (view.initialHead ?? null) !== (view.receipt.initialHead ?? null) ||
          (view.returnHead ?? null) !== (view.receipt.returnHead ?? null)) ? "status_mismatch"
      : p.receipt && (view.status !== c.status || view.seq !== p.seq ||
          !view.receipt || view.receipt.payloadDigest !== p.payloadDigest || view.receipt.cmdId !== p.cmdId ||
          view.receipt.status !== c.status || !view.receipt.stopped ||
          (view.receipt.initialHead ?? null) !== c.initialHead || (view.returnHead ?? null) !== c.returnHead)
        ? "status_mismatch" : null;
    if (problem !== p.syncError) {
      t.sql`UPDATE sh_takeover_phase SET syncError=${problem} WHERE cmdId=${p.cmdId}`;
      this.deps.notify();
    }
    if (!view || problem || p.receipt || view.pending) return;
    if (view.receipt) {
      this.result(c.deviceId,p.cmdId,view.receipt);
      return;
    }
    const r = TakeoverRequest.parse(JSON.parse(p.payload));
    if (view.seq !== p.seq-1 && view.seq !== p.seq) return;
    if (r.phase === "prepare" ? !(view.status === null && view.seq === 0 || view.status === "PREPARING" && view.seq === 1)
        : r.phase === "confirm" ? view.status !== "RETURNING" || view.returnHead !== r.expectedHead
        : view.status !== "ACTIVE" && !(r.phase === "abandon" && view.status === "PREPARING" && !c.initialHead)) return;
    t.sql`UPDATE outbox SET state='queued',attempts=0,failReason=NULL WHERE cmdId=${p.cmdId}`;
    this.deps.deliver(p.cmdId);
  }

  heartbeat(device:string, ready:Array<{takeoverId:string;head:string}>=[], hello=false) {
    const t = this.ledger.takeovers, now = Date.now();
    const first = !this.lastSync.has(device);
    const due = hello || now - (this.lastSync.get(device) ?? 0) >= 60_000;
    if (due) { this.lastSync.set(device,now); this.reviews(device); }
    const enabled:string[] = [];
    for (const c of t.active(device)) {
      if (due && (hello || first || c.status !== "ACTIVE" || t.phase(c.takeoverId)?.syncError))
        void this.sync(c).catch(() => {});
      const id = c.takeoverId, rem = t.reminder(id);
      if (c.status !== "ACTIVE" || !rem?.enabled) continue;
      enabled.push(id);
      const item = ready.find(x => x.takeoverId === id);
      if (item && rem.remindAt && now >= rem.remindAt && item.head === rem.head) {
        t.sql`UPDATE sh_takeover_reminder SET remindAt=NULL WHERE takeoverId=${id}`;
        this.deps.notify();
      }
      if (item && item.head !== rem.head && item.head !== c.initialHead) {
        t.sql`UPDATE sh_takeover_reminder SET head=${item.head},dismissed=0,remindAt=NULL WHERE takeoverId=${id}`;
        this.deps.notify();
      }
    }
    return enabled;
  }
}
