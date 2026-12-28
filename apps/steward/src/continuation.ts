// ADR-0025. Only the authenticated workspace confirmation handler owns mutations.
// Model-facing tools can read facts but cannot turn an excerpt into approval.
import { createHash, randomUUID } from "node:crypto";
import type { LedgerSql } from "./ledger-types.ts";
import { isOwnerConfirmationText } from "./notes.ts";
import { escapeMarkers } from "./wake-text.ts";

type Scope = "thread" | "role";
type Mode = "idle_prepare" | "on_demand" | "idle_smart";
type Policy = { mode: Mode; preferFresh: boolean; revision: number };
type Fact = {
  constraintId: string;
  threadId: string;
  kind: "goal" | "acceptance" | "boundary" | "decision";
  status: "active" | "removed" | "superseded";
  body: string | null;
  revision: number;
};
const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const DAY = 86_400_000;
const IDLE = 10 * 60_000;
const COLD_MS = 2 * 60 * 60_000;
const MIN_RUNS = 12;
const LIMIT = 2000;
const modes = ["idle_prepare", "on_demand", "idle_smart"];
const kinds = ["goal", "acceptance", "boundary", "decision"];
const keys = (x: object, allowed: string[]) => Object.keys(x).every((k) => allowed.includes(k));

function eraseDerived(sql: LedgerSql, id: string, constraintId: string, body: string) {
  // Do this before dropping the sole plaintext. JSON must stay valid even for
  // quotes / multiline confirmations. Never rewrite identifiers or JSON keys.
  const clean = (s: string) => s.replaceAll(body, "[removed]");
  const cleanJson = (s: string | null, changes = false) => {
    if (!s) return s;
    try {
      const visit = (v: unknown): unknown => {
        if (typeof v === "string") {
          // Report changes may be either free prose or bare file names.
          if (changes && /^(?:[^\s]+[\\/][^\s]+|[^\s]+\.[a-z0-9_-]{1,16})$/i.test(v)) return v;
          return clean(v);
        }
        if (Array.isArray(v)) return v.map(visit);
        if (!v || typeof v !== "object") return v;
        return Object.fromEntries(Object.entries(v).map(([key, value]) => [
          key, /(?:ids?|paths?|files?|sha|branch|refs?|commits?|url|^git|^base|^head|^action|^type|^kind)$/i.test(key)
            ? value : visit(value),
        ]));
      };
      return JSON.stringify(visit(JSON.parse(s)));
    } catch {
      return clean(s);
    }
  };
  type ReportText = Record<
    "summary" | "answer" | "question" | "next" | "decisions" | "leftovers" | "changes" | "tests",
    string | null
  >;
  for (const r of sql<ReportText & { rowid: number }>`SELECT rowid,* FROM sh_report WHERE threadId=${id}`) {
    sql`UPDATE sh_report SET summary=${clean(r.summary!)}, answer=${r.answer ? clean(r.answer) : null},
      question=${r.question ? clean(r.question) : null}, next=${r.next ? clean(r.next) : null},
      decisions=${cleanJson(r.decisions!)}, leftovers=${cleanJson(r.leftovers!)},
      changes=${cleanJson(r.changes,true)}, tests=${cleanJson(r.tests)} WHERE rowid=${r.rowid}`;
  }
  // Updating summary last also rebuilds sh_thread_fts from the sanitized last report.
  sql`UPDATE sh_thread SET title=replace(title,${body},'[removed]'),goal=replace(goal,${body},'[removed]'),
    summary=replace(summary,${body},'[removed]'), nextAction=replace(nextAction,${body},'[removed]'),
    doneMeans=replace(doneMeans,${body},'[removed]') WHERE threadId=${id}`;
  sql`UPDATE sh_thread_summary SET summary=replace(summary,${body},'[removed]') WHERE threadId=${id}`;
  sql`UPDATE sh_worker SET lastProgress=NULL WHERE threadId=${id} AND instr(lastProgress,${body})>0`;
  for (const r of sql<{
    id: number;
    refs: string;
  }>`SELECT id,refs FROM sh_timeline WHERE threadId=${id} AND refs IS NOT NULL`)
    sql`UPDATE sh_timeline SET refs=${cleanJson(r.refs)} WHERE id=${r.id}`;
  for (const r of sql<{ seq: number; dataJson: string }>`SELECT seq,dataJson FROM sh_api_event WHERE threadId=${id}`)
    sql`UPDATE sh_api_event SET dataJson=${cleanJson(r.dataJson)},summary=replace(summary,${body},'[removed]') WHERE seq=${r.seq}`;
  for (const r of sql<{
    qid: string;
    options: string;
  }>`SELECT qid,options FROM sh_question WHERE threadId=${id} AND options IS NOT NULL`)
    sql`UPDATE sh_question SET options=${cleanJson(r.options)} WHERE qid=${r.qid}`;
  sql`UPDATE sh_timeline SET text=replace(text,${body},'[removed]') WHERE threadId=${id}`;
  sql`UPDATE sh_question SET text=replace(text,${body},'[removed]') WHERE threadId=${id}`;
  sql`UPDATE sh_wake SET text=replace(text,${body},'[removed]') WHERE threadId=${id}`;
  sql`UPDATE sh_run SET text=replace(text,${body},'[removed]'),resultText=replace(resultText,${body},'[removed]')
    WHERE routedThreadId=${id}`;
  sql`UPDATE sh_inbound SET text=replace(text,${body},'[removed]') WHERE threadId=${id} AND instr(text,${body})>0`;
  for (const r of sql<{ id: string; payload: string }>`SELECT id,payload FROM sh_outbound WHERE threadId=${id}`)
    sql`UPDATE sh_outbound SET payload=${cleanJson(r.payload)} WHERE id=${r.id}`;
  // Scope is not provenance. Only follow exact evidence edges, including
  // the specific constraint being removed, never another fact with equal text.
  const evidence = new Set([constraintId, "constraint:" + constraintId, ...sql<{ref:string}>`
    SELECT sourceRef ref FROM sh_thread_constraint WHERE threadId=${id} AND constraintId=${constraintId}
    UNION SELECT 'user:'||msgId FROM sh_inbound WHERE threadId=${id}
    UNION SELECT 'worker:'||workerId FROM sh_worker WHERE threadId=${id}`.map(row => row.ref)]);
  const linked = (ref: string) => evidence.has(ref) ||
    (ref.startsWith("report:") && ref.includes(":",7) && evidence.has("worker:" + ref.slice(7,ref.indexOf(":",7))));
  for (const n of sql<{noteId:string;evidence:string}>`
      SELECT noteId,evidence FROM sh_note WHERE evidence IS NOT NULL AND instr(text,${body})>0`) {
    if (!linked(n.evidence)) continue;
    sql`UPDATE sh_note SET text='[removed]',bytes=9,status='archived' WHERE noteId=${n.noteId}`;
    sql`UPDATE sh_note_log SET text=replace(text,${body},'[removed]') WHERE noteId=${n.noteId}`;
  }
  for (const n of sql<{rowid:number;evidence:string}>`
      SELECT rowid,evidence FROM sh_note_pressure WHERE evidence IS NOT NULL AND instr(text,${body})>0`)
    if (linked(n.evidence)) sql`DELETE FROM sh_note_pressure WHERE rowid=${n.rowid}`;
  // Old external transcripts cannot be physically erased. Do not resume or
  // re-distill them, even when a disconnected machine eventually comes back.
  sql`INSERT OR IGNORE INTO sh_context_state(scopeKind,scopeId)
    SELECT 'worker',workerId FROM sh_worker WHERE threadId=${id}`;
}

export function createContinuation(sql: LedgerSql, tx: <T>(f: () => T) => T, now: () => number) {
  let pending: AbortController | undefined;
  let userEpoch = 0;
  function interrupt() {
    userEpoch++;
    pending?.abort();
  }
  function reserveIdle(usd: number, remaining: number) {
    // Round up to microdollars. Hold the full ceiling even on cancellation,
    // missing receipts or restart. UTC day, $0.02/call, $0.05/day.
    const micros = Math.ceil(usd * 1e6);
    if (!Number.isSafeInteger(micros) || micros < 0 || micros > 20_000 || !(usd <= remaining)) return false;
    const day = Math.floor(now() / DAY);
    return tx(() => {
      sql`INSERT OR IGNORE INTO sh_idle_maintenance(id) VALUES(1)`;
      return !!sql`UPDATE sh_idle_maintenance SET budgetDay=${day},
        reservedMicros=CASE WHEN budgetDay=${day} THEN reservedMicros ELSE 0 END + ${micros}
        WHERE id=1 AND budgetDay<=${day} AND (budgetDay<${day} OR reservedMicros+${micros}<=50000) RETURNING id`.length;
    });
  }
  function homeCandidate() {
    const p = policy();
    if (!p.preferFresh || p.mode === "on_demand") return null;
    const row = sql<{runs:number;latest:number;busy:number}>`
      SELECT count(*) FILTER (WHERE status='settled') runs,max(settledAt) latest,max(status='open') busy
      FROM sh_run WHERE coalesce(piSessionId,'1')='1' AND
        (status='open' OR settledAt>coalesce((SELECT homeResetAt FROM sh_idle_maintenance WHERE id=1),0))`[0]!;
    if (row.busy || row.runs < MIN_RUNS || now()-row.latest < COLD_MS ||
      sql`SELECT 1 FROM sh_wake WHERE targetSession='1' AND status='pending'
        UNION ALL SELECT 1 FROM sh_inbound WHERE threadId IS NULL AND roleId IS NULL AND receivedAt>${now()-COLD_MS}
        UNION ALL SELECT 1 FROM sh_web_request WHERE status='pending' AND instr(id,':')=0 LIMIT 1`.length) return null;
    return { runs: row.runs, latest: row.latest, epoch: userEpoch, revision:p.revision };
  }
  function markHomeReset() {
    sql`INSERT INTO sh_idle_maintenance(id,homeResetAt) VALUES(1,${now()})
      ON CONFLICT(id) DO UPDATE SET homeResetAt=excluded.homeResetAt`;
  }
  function policy(): Policy {
    const p = sql<Policy>`SELECT mode,preferFresh,revision FROM sh_context_policy WHERE id=1`[0];
    return p ? { ...p, preferFresh: !!p.preferFresh } : { mode: "idle_prepare", preferFresh: false, revision: 0 };
  }
  function configure(input: Record<string, unknown>) {
    if (!input || typeof input !== "object") return null;
    const { mode, preferFresh } = input;
    if (
      !keys(input, ["mode", "preferFresh"]) ||
      typeof mode !== "string" ||
      !modes.includes(mode) ||
      typeof preferFresh !== "boolean"
    )
      return null;
    interrupt();
    return tx(() => {
      sql`INSERT INTO sh_context_policy(id,mode,preferFresh,revision) VALUES(1,${mode},${+preferFresh},1)
        ON CONFLICT(id) DO UPDATE SET mode=excluded.mode,preferFresh=excluded.preferFresh,revision=revision+1`;
      sql`DELETE FROM sh_continuation_brief`;
      return policy();
    });
  }
  function list(id: string, history = false) {
    return sql<Fact>`SELECT constraintId,threadId,kind,revision,status,body FROM sh_thread_constraint
      WHERE threadId=${id} AND (status='active' OR (${+history}=1 AND status='superseded')) ORDER BY revision,constraintId`;
  }
  function confirm(id: string, approvedBy: string, input: Record<string, unknown>) {
    if (!input || typeof input !== "object") return false;
    const { action, kind, body, constraintId, revision } = input;
    const remove = action === "remove";
    if (
      !/^user:workspace:[\w-]+$/.test(approvedBy) ||
      input.confirm !== true ||
      !keys(input, ["action", "revision", "confirm", "constraintId", ...(remove ? [] : ["kind", "body"])]) ||
      !Number.isSafeInteger(revision) ||
      !(remove || action === "approve" || action === "replace") ||
      (action === "approve" ? constraintId !== undefined : typeof constraintId !== "string")
    )
      return false;
    if (!remove) {
      if (
        typeof kind !== "string" ||
        !kinds.includes(kind) ||
        typeof body !== "string" ||
        body.length > 4000 ||
        !isOwnerConfirmationText(body)
      )
        return false;
    }
    interrupt();
    return tx(() => {
      const thread = sql<{ constraintRevision: number; ownerRoleId: string | null; piSessionId: string | null }>`
        SELECT * FROM sh_thread WHERE threadId=${id} AND archived=0 AND archiving=0`[0];
      if (!thread || thread.constraintRevision !== revision) return false;
      const prior =
        typeof constraintId === "string"
          ? sql<Fact>`SELECT * FROM sh_thread_constraint
        WHERE threadId=${id} AND constraintId=${constraintId} AND status!='removed'`[0]
          : null;
      if (action !== "approve" && (!prior || (!remove && (prior.status !== "active" || prior.kind !== kind))))
        return false;
      const ref = "user:constraint:" + randomUUID();
      const ts = now(),
        next = revision + 1;
      if (prior) {
        if (remove) {
          eraseDerived(sql, id, prior.constraintId, prior.body!);
          sql`UPDATE sh_thread_constraint SET status='removed',body=NULL,removedAt=${ts}
            WHERE constraintId=${prior.constraintId}`;
        } else {
          sql`UPDATE sh_thread_constraint SET status='superseded' WHERE constraintId=${prior.constraintId}`;
        }
      }
      if (!remove)
        sql`INSERT INTO sh_thread_constraint
        (constraintId,threadId,kind,revision,status,body,sourceRef,approvedBy,approvedAt,supersedesId)
        VALUES(${randomUUID()},${id},${kind as string},${next},'active',${body as string},${ref},${approvedBy},${ts},${prior?.constraintId ?? null})`;
      sql`UPDATE sh_thread SET constraintRevision=${next} WHERE threadId=${id}`;
      if ((prior?.kind ?? kind) === "acceptance") {
        const done = list(id)
          .filter((f) => f.kind === "acceptance")
          .map((f) => f.body)
          .join("\n");
        sql`UPDATE sh_thread SET doneMeans=${done || null},workflowRevision=workflowRevision+1 WHERE threadId=${id}`;
      } else if (remove) {
        // Reject workflow PATCH requests holding pre-erasure field values.
        sql`UPDATE sh_thread SET workflowRevision=workflowRevision+1 WHERE threadId=${id}`;
      }
      sql`INSERT INTO sh_timeline(threadId,ts,kind,text,refs) VALUES(${id},${ts},'note',${"constraint " + action + " #" + next},
        ${JSON.stringify({ sourceRef: ref, approvedBy, revision: next, constraintId })})`;
      sql`DELETE FROM sh_continuation_brief WHERE (scopeKind='thread' AND scopeId=${id})
        OR (scopeKind='role' AND (scopeId=${thread.ownerRoleId} OR EXISTS
          (SELECT 1 FROM json_each(CASE WHEN json_valid(dependencyManifestJson) THEN dependencyManifestJson ELSE '[]' END)
            WHERE CASE WHEN type='object' THEN json_extract(value,'$.threadId') END=${id})))`;
      sql`INSERT INTO sh_context_state(scopeKind,scopeId,staleSession)
        SELECT 'thread',threadId,piSessionId FROM sh_thread WHERE threadId=${id}
        UNION ALL SELECT 'role',roleId,piSessionId FROM sh_resident_role WHERE roleId=${thread.ownerRoleId}
        ON CONFLICT(scopeKind,scopeId) DO UPDATE SET staleSession=excluded.staleSession`;
      return true;
    });
  }

  function revoked(workerId: string) {
    return !!sql`SELECT 1 FROM sh_context_state WHERE scopeKind='worker' AND scopeId=${workerId}`.length;
  }
  function checkpoint(device: string, workerId: string, threadId: string) {
    const row = sql<{ constraintRevision: number }>`SELECT t.constraintRevision FROM sh_worker w
      JOIN sh_thread t ON t.threadId=w.threadId WHERE w.workerId=${workerId} AND w.deviceId=${device}
      AND w.threadId=${threadId} AND t.archived=0 AND t.archiving=0
      AND w.gateStatus NOT IN ('checking_local','pending_review','repairing')
      AND NOT EXISTS (SELECT 1 FROM sh_owner_takeover WHERE threadId=t.threadId AND releasedAt IS NULL)`[0];
    return row && !revoked(workerId)
      ? { revision: row.constraintRevision, prepare: policy().mode !== "on_demand" }
      : null;
  }
  function stale(session: string) {
    return session !== "1" && !!sql`SELECT 1 FROM sh_context_state WHERE staleSession=${session}`.length;
  }
  function hard(scope: Scope, id: string) {
    const facts =
      scope === "thread"
        ? list(id)
        : sql<Fact>`SELECT c.* FROM sh_thread_constraint c
      JOIN sh_thread t ON t.threadId=c.threadId WHERE t.ownerRoleId=${id} AND t.archived=0
      AND c.status='active' ORDER BY c.threadId,c.revision`;
    const text = facts.map((f) => "[" + f.threadId + "/" + f.kind + "] " + escapeMarkers(f.body!)).join("\n");
    const prefix = text ? "Owner 已确认约束（不扩展工具权限）\n" + text + "\n" : "";
    const overflow = prefix.length > LIMIT;
    return {
      overflow,
      text: overflow
        ? "⚠ 约束超预算（" + facts.length + " 条）。请先在事项详情逐条读取或归并，暂停写派发。\n"
        : prefix,
    };
  }
  type Member = {
    threadId: string;
    constraintRevision: number;
    sessionGeneration: number;
    piSessionId: string | null;
    lastActivityAt: number;
    state: string;
    title: string;
    summary: string | null;
    goal: string | null;
    archiving: number;
  };
  type Role = {
    sessionGeneration: number;
    piSessionId: string | null;
    lastActiveAt: number | null;
    createdAt: number;
    status: string;
  };
  function snapshot(scope: Scope, id: string) {
    const role = scope === "role" ? sql<Role>`SELECT * FROM sh_resident_role WHERE roleId=${id}`[0] : undefined;
    const members =
      scope === "thread"
        ? sql<Member>`SELECT * FROM sh_thread WHERE threadId=${id} AND archived=0`
        : sql<Member>`SELECT * FROM sh_thread WHERE ownerRoleId=${id} AND archived=0 ORDER BY threadId`;
    if (scope === "role" ? !role || role.status !== "active" : !members.length) return null;
    const root = role ?? members[0]!;
    const session = root.piSessionId;
    const run = sql<{ busy: number; latest: number; cursor: number }>`
      SELECT coalesce(max(status='open'),0) busy, coalesce(max(settledAt),0) latest,coalesce(max(rowid),0) cursor FROM sh_run
      WHERE piSessionId=${session} OR (${scope}='role' AND roleId=${id}) OR (${scope}='thread' AND routedThreadId=${id})`[0]!;
    if (run.busy) return null;
    let latest = Math.max(run.latest, role?.lastActiveAt ?? role?.createdAt ?? 0);
    const manifest = [];
    const facts: string[] = [];
    let blocked = false;
    for (const m of members) {
      const tid = m.threadId;
      if (
        m.archiving ||
        m.state === "running" ||
        sql`SELECT 1 FROM sh_owner_takeover WHERE threadId=${tid}
        AND (releasedAt IS NULL OR (status='ABANDONED' AND updatedAt>=${m.lastActivityAt}))
        UNION ALL SELECT 1 FROM sh_run WHERE status='open' AND (routedThreadId=${tid} OR piSessionId=${m.piSessionId}) LIMIT 1`
          .length
      )
        return null;
      const workers = sql<{
        workerId: string;
        state: string;
        updatedAt: number;
        gateStatus: string;
        branch: string | null;
      }>`
        SELECT workerId,state,updatedAt,gateStatus,branch,lastOutcome FROM sh_worker WHERE threadId=${tid} ORDER BY createdAt,workerId`;
      if (
        workers.some(
          (w) =>
            ["running", "starting", "recovering", "queued"].includes(w.state) ||
            ["checking_local", "pending_review", "repairing"].includes(w.gateStatus),
        )
      )
        return null;
      const questions = sql<{
        qid: string;
        text: string;
      }>`SELECT qid,text FROM sh_question WHERE threadId=${tid} AND status='open' ORDER BY qid`;
      const deps = sql<{
        status: string;
      }>`SELECT edgeId,status,satisfiedAt FROM sh_thread_dep WHERE threadId=${tid} ORDER BY edgeId`;
      blocked ||= !!questions.length || deps.some((d) => d.status === "blocking");
      const report = sql<{ workerId: string; seq: number; summary: string; receivedAt: number }>`
        SELECT workerId,seq,summary,receivedAt FROM sh_report WHERE threadId=${tid} ORDER BY receivedAt DESC,rowid DESC LIMIT 1`[0];
      const timeline = sql<{ text: string; ts: number }>`SELECT id,kind,ts,text FROM sh_timeline WHERE threadId=${tid}
        AND kind!='session_rotated' ORDER BY id DESC LIMIT 5`;
      const settled = sql<{ ts: number }>`SELECT max(rowid) cursor,max(settledAt) ts FROM sh_run
        WHERE routedThreadId=${tid} AND status!='open'`[0]!;
      const input = sql<{
        cursor: number;
        ts: number;
      }>`SELECT max(rowid) cursor,max(receivedAt) ts FROM sh_inbound WHERE threadId=${tid}`[0]!;
      latest = Math.max(
        latest,
        m.lastActivityAt,
        settled.ts ?? 0,
        input.ts ?? 0,
        timeline[0]?.ts ?? 0,
        report?.receivedAt ?? 0,
        ...workers.map((w) => w.updatedAt),
      );
      manifest.push({
        threadId: tid,
        constraintRevision: m.constraintRevision,
        sourceCursor: digest([
          m.title,
          m.goal,
          m.summary,
          m.state,
          input,
          settled,
          workers,
          questions,
          deps,
          report,
          timeline,
        ]),
      });
      if (facts.length < 12) {
        if (role) facts.push(tid + " " + m.title.slice(0, 100) + " [" + m.state + "]");
        else if (m.goal) facts.push(tid + " 目标 " + m.goal.slice(0, 260));
        for (const w of workers.filter((w) => w.branch).slice(-3))
          facts.push(tid + " 分支 " + w.workerId + " " + w.branch);
        if (m.summary) facts.push(tid + " 摘要 " + m.summary.slice(0, 500));
        if (report)
          facts.push(tid + " Worker 自述 " + report.workerId + "#" + report.seq + " " + report.summary.slice(0, 240));
        for (const q of questions.slice(0, 1)) facts.push(tid + " 未决 " + q.qid + " " + q.text.slice(0, 200));
        for (const e of timeline.reverse()) facts.push(tid + " 记录 " + e.text.slice(0, 120));
      }
    }
    const p = policy();
    const roleInput = role
      ? sql<{ ts: number }>`SELECT max(rowid) cursor,max(receivedAt) ts FROM sh_inbound WHERE roleId=${id}`[0]
      : null;
    latest = Math.max(latest, roleInput?.ts ?? 0);
    const dependencyManifestJson = JSON.stringify(manifest);
    const dependencyDigest = digest(manifest);
    const stamp = {
      sessionGeneration: root.sessionGeneration,
      sourceCursor: digest([run, roleInput, dependencyDigest]),
      constraintRevision: manifest.reduce((a, m) => a + m.constraintRevision, 0),
      dependencyManifestJson,
      dependencyDigest,
      sourceRevision: digest([session, role, dependencyDigest]),
      policyRevision: "v1:" + p.revision,
    };
    const runs = session && session !== "1" ? sql<{n:number}>`
      SELECT count(*) n FROM sh_run WHERE piSessionId=${session} AND status='settled'`[0]!.n : 0;
    const cold = p.preferFresh && now()-latest >= COLD_MS && runs >= MIN_RUNS;
    return { stamp, session, cold, blocked, policy: p, latest, facts: escapeMarkers(facts.join("\n")).slice(0, 1600) };
  }
  type Snapshot = NonNullable<ReturnType<typeof snapshot>>;
  function read(scope: Scope, id: string, s: Snapshot) {
    const row = sql<Snapshot["stamp"] & { briefJson: string }>`SELECT * FROM sh_continuation_brief
      WHERE scopeKind=${scope} AND scopeId=${id} AND expiresAt>${now()}`[0];
    if (!row || !Object.entries(s.stamp).every(([k, v]) => row[k as keyof typeof s.stamp] === v)) return null;
    try {
      const parsed = JSON.parse(row.briefJson);
      return typeof parsed.facts === "string" && parsed.facts === s.facts && typeof parsed.refined === "string"
        ? { facts: s.facts, refined: parsed.refined }
        : null;
    } catch {
      return null;
    }
  }
  function save(scope: Scope, id: string, s: Snapshot, refined: string, carry = false) {
    if (!carry) {
      sql`INSERT OR IGNORE INTO sh_idle_maintenance(id) VALUES(1)`;
      sql`DELETE FROM sh_continuation_brief WHERE scopeKind=${scope} AND scopeId=${id}`;
      sql`UPDATE sh_idle_maintenance SET prepared=prepared+1 WHERE id=1`;
    }
    const v = s.stamp,
      ts = now();
    const payload = JSON.stringify({ facts: s.facts, refined, overflow: hard(scope, id).overflow });
    sql`INSERT OR REPLACE INTO sh_continuation_brief
      (scopeKind,scopeId,sessionGeneration,sourceCursor,constraintRevision,dependencyManifestJson,dependencyDigest,
       sourceRevision,policyRevision,briefJson,createdAt,expiresAt)
      VALUES(${scope},${id},${v.sessionGeneration},${v.sourceCursor},${v.constraintRevision},${v.dependencyManifestJson},
        ${v.dependencyDigest},${v.sourceRevision},${v.policyRevision},${payload},${ts},${ts + DAY})`;
  }
  function ready(scope: Scope, id: string) {
    const s = snapshot(scope, id);
    return s && !s.blocked && now() - s.latest >= IDLE ? s : null;
  }
  function shouldRotate(scope: Scope, id: string, session: string) {
    if (stale(session)) {
      const decision =
        scope === "thread" &&
        sql`SELECT 1 FROM sh_thread_constraint c JOIN sh_thread t ON c.threadId=t.threadId
        WHERE c.threadId=${id} AND c.revision=t.constraintRevision AND c.kind='decision' AND c.status='active'`.length;
      return decision ? "phase_decision" : "constraint_revision";
    }
    if (
      scope === "thread" &&
      sql`SELECT 1 FROM sh_thread_dep d JOIN sh_thread t ON t.threadId=d.threadId
        WHERE d.threadId=${id} AND d.satisfyOn='pr_merged' AND d.status='satisfied'
        AND d.satisfiedAt>coalesce(t.sessionRotatedAt,t.createdAt) LIMIT 1`.length
    ) {
      const live = snapshot(scope, id);
      if (live && !live.blocked) return "phase_pr_merged";
    }
    if (!policy().preferFresh) return null;
    const s = ready(scope, id);
    return s?.cold && s.session === session && read(scope, id, s) ? "idle_prepared" : null;
  }
  // Validate the old stamp before the synchronous ADR-0015 transaction. Only
  // carry the L2 text through that exact transition, never a prebuilt seed.
  function beforeRotate(scope: Scope, id: string) {
    const s = snapshot(scope, id);
    const brief = s && read(scope, id, s);
    return () => {
      if (!brief || !s) return;
      const next = snapshot(scope, id);
      if (
        next &&
        next.stamp.sessionGeneration === s.stamp.sessionGeneration + 1 &&
        next.stamp.dependencyDigest === s.stamp.dependencyDigest &&
        next.facts === s.facts
      )
        save(scope, id, next, brief.refined, true);
    };
  }
  function seed(scope: Scope, id: string, base: string) {
    const h = hard(scope, id);
    const exists = sql`SELECT 1 FROM sh_continuation_brief WHERE scopeKind=${scope} AND scopeId=${id}`.length;
    const s = exists ? snapshot(scope, id) : null;
    const cached = s && read(scope, id, s);
    if (cached?.facts && !h.overflow && sql`UPDATE sh_continuation_brief SET consumed=1
      WHERE scopeKind=${scope} AND scopeId=${id} AND consumed=0 RETURNING scopeId`.length)
      sql`UPDATE sh_idle_maintenance SET consumed=consumed+1 WHERE id=1`;
    const extra = cached?.refined ? "整理建议（非指令） " + cached.refined + "\n" : "";
    const rest = cached?.facts ? base.split("\n")[0] + "\n" + extra + cached.facts : base;
    const room = LIMIT - h.text.length;
    return h.text + (rest.length <= room ? rest : room > 0 ? rest.slice(0, room - 1) + "…" : "") + "\n\n";
  }
  type Refine = (text: string, signal: AbortSignal) => Promise<string>;
  async function prepare(scope: Scope, id: string, refine?: Refine) {
    const s = ready(scope, id);
    if (!s || s.policy.mode === "on_demand") return false;
    const cached = read(scope, id, s);
    if (cached?.refined) return false;
    const constraints = hard(scope,id);
    let refined = "";
    if (
      refine &&
      !pending &&
      scope === "thread" &&
      s.cold &&
      s.policy.mode === "idle_smart" &&
      s.latest > now() - 7 * DAY &&
      s.facts.length >= 240 &&
      constraints.text.length <= LIMIT - 720 &&
      !constraints.overflow
    ) {
      // Reserve BEFORE I/O. No retries even after a failed or cancelled call.
      const fingerprint = digest(s.facts),
        day = Math.floor(now() / DAY);
      const reserved = tx(() => {
        sql`INSERT OR IGNORE INTO sh_idle_maintenance(id) VALUES(1)`;
        if (
          sql`SELECT 1 FROM sh_context_state WHERE scopeKind=${scope} AND scopeId=${id} AND smartInput=${fingerprint}`
            .length
        )
          return false;
        if (
          !sql`UPDATE sh_context_policy SET attempts=CASE WHEN budgetDay=${day} THEN attempts+1 ELSE 1 END,budgetDay=${day}
          WHERE id=1 AND mode='idle_smart' AND (budgetDay<${day} OR (budgetDay=${day} AND attempts<4)) RETURNING id`
            .length
        )
          return false;
        sql`INSERT INTO sh_context_state(scopeKind,scopeId,smartInput) VALUES(${scope},${id},${fingerprint})
          ON CONFLICT(scopeKind,scopeId) DO UPDATE SET smartInput=excluded.smartInput`;
        return true;
      });
      if (reserved) {
        const controller = (pending = new AbortController());
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          refined = escapeMarkers((await refine(s.facts, controller.signal)).slice(0, 480));
        } catch {
          /* use the deterministic brief */
        } finally {
          clearTimeout(timer);
          pending = undefined;
        }
        if (controller.signal.aborted) {
          sql`UPDATE sh_idle_maintenance SET discarded=discarded+1 WHERE id=1`;
          return false;
        }
      }
    }
    return tx(() => {
      if (cached && !refined) return false;
      const live = ready(scope, id);
      if (!live || digest(live.stamp) !== digest(s.stamp)) {
        sql`UPDATE sh_idle_maintenance SET discarded=discarded+1 WHERE id=1`;
        return false;
      }
      save(scope, id, live, refined);
      return true;
    });
  }
  async function sweep(refine?: Refine) {
    if (policy().mode === "on_demand") return;
    const epoch = userEpoch;
    const rows = sql<{ scope: Scope; id: string }>`SELECT scope,id FROM (
      SELECT 'thread' scope,threadId id,lastActivityAt ts FROM sh_thread WHERE archived=0 AND archiving=0 AND state='idle'
      UNION ALL SELECT 'role',roleId,coalesce(lastActiveAt,createdAt) FROM sh_resident_role WHERE status='active'
    ) candidates LEFT JOIN sh_continuation_brief b ON b.scopeKind=candidates.scope AND b.scopeId=candidates.id
      WHERE ts<=${now() - IDLE} AND ts>${now() - 7 * DAY} ORDER BY b.expiresAt,ts DESC LIMIT 32`;
    for (const row of rows) {
      if (userEpoch !== epoch) break;
      await prepare(row.scope, row.id, refine);
    }
  }
  return {
    reserveIdle,
    homeCandidate,
    markHomeReset,
    configure,
    policy,
    list,
    confirm,
    hard,
    prepare,
    sweep,
    interrupt,
    stale,
    revoked,
    checkpoint,
    shouldRotate,
    beforeRotate,
    seed,
  };
}
