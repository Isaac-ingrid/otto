// ADR-0043 B. No owner principal, user inputs, cards, run or wake capability.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readJson } from "./http-json.ts";
import type { Ledger } from "./ledger.ts";
import type { SqlExecutor } from "./schema.ts";
import { redactSensitiveText } from "./profiles-artifacts.ts";

type Body = Record<string, unknown>;
type Bot = { botId: string; credentialVerifier: string; revision: number; scopeJson: string; quotaPolicyJson: string };
type Ticket = {
  requestDigest: string; responseJson: string; status: string; threadId: string | null;
  botRevision: number; subjectRevision: string; resultSubmissionAllowed: number;
  resultDigest: string | null; resultReceivedAt: number | null; expiresAt: number;
};

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
export const invalid = () => reply({ error: "bad_request" }, 400);
const denied = () => reply({ error: "unauthorized" }, 401);
const missing = () => reply({ error: "not_found" }, 404);
const conflict = () => reply({ error: "conflict" }, 409);
const only = (body: Body, ...names: string[]) => Object.keys(body).every(k => names.includes(k));
const id = (v: unknown): v is string => typeof v === "string" && /^[\w-]{1,128}$/.test(v);

function subject(sql: SqlExecutor, ledger: Ledger, threadId: string | null) {
  const t = threadId && ledger.threads.get(threadId);
  if (!t || t.archived || t.archiving || ledger.isThreadTakenOver(t.threadId)) return null;
  return { state: t.state, revision: digest(JSON.stringify([t.threadId, t.createdAt, t.lastActivityAt,
    sql`SELECT workflowRevision FROM sh_thread WHERE threadId=${t.threadId}`[0]?.workflowRevision, t.constraintRevision, t.ownerRoleId, t.pinnedRepoId, t.state])) };
}

export class ExternalBots {
  constructor(private sql: SqlExecutor, private ledger: Ledger) {}

  view() {
    return {
      bots: this.sql`SELECT botId,label,scopeJson,quotaPolicyJson,revision,enabled,revokedAt
        FROM sh_external_bot ORDER BY createdAt DESC`,
      requests: this.sql`SELECT r.botId,b.label,r.requestId,r.requestJson,r.status,r.resultReceivedAt,
        r.resultDigest,r.createdAt FROM sh_external_request r JOIN sh_external_bot b USING(botId)
        WHERE r.status='pending_owner' OR r.resultReceivedAt IS NOT NULL ORDER BY r.createdAt DESC LIMIT 100`,
    };
  }

  manage(body: Body) {
    const { action, botId, label, threadId, allowResults, dailyLimit, requestId } = body;
    const now = Date.now();
    if (action === "dismiss" && id(botId) && id(requestId)) {
      this.sql`UPDATE sh_external_request SET status='dismissed'
        WHERE botId=${botId} AND requestId=${requestId} AND status='pending_owner'`;
      return reply({ ok: true });
    }
    if (action === "revoke_bot" && id(botId)) {
      this.sql`UPDATE sh_external_bot SET enabled=0,revokedAt=${now},revision=revision+1
        WHERE botId=${botId} AND revokedAt IS NULL`;
      return reply({ ok: true });
    }
    if (typeof dailyLimit !== "number" || !Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1000 ||
        typeof allowResults !== "boolean" || (threadId !== null && (!id(threadId) || !subject(this.sql, this.ledger, threadId))) ||
        (allowResults && !threadId)) return invalid();
    const scope = JSON.stringify({ threadId, allowResults });
    const quota = JSON.stringify({ dailyLimit });
    if (action === "update_bot" && id(botId)) {
      const updated = this.sql`UPDATE sh_external_bot SET scopeJson=${scope},quotaPolicyJson=${quota},
        revision=revision+1 WHERE botId=${botId} AND enabled=1 AND revokedAt IS NULL RETURNING revision`[0];
      return updated ? reply(updated) : missing();
    }
    if (action !== "create_bot" || typeof label !== "string" || !label.trim() || label.length > 80) return invalid();
    const key = randomBytes(16).toString("hex");
    const credential = "eb1." + key + "." + randomBytes(32).toString("hex");
    this.sql`INSERT INTO sh_external_bot(botId,label,credentialVerifier,scopeJson,quotaPolicyJson,createdAt)
      VALUES(${key},${label.trim()},${digest(credential)},${scope},${quota},${now})`;
    return reply({ botId: key, credential, revision: 1 });
  }

  async handle(request: Request, operation: string) {
    const match = /^Bearer (eb1\.([a-f0-9]{32})\.[a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "");
    if (!match) return denied();
    let body: Body;
    try { body = await readJson(request, 8192); } catch { return invalid(); }
    // Authenticate after the last await so a concurrent policy change cannot race admission.
    return this.ledger.tx(() => {
      const bot = this.sql<Bot>`SELECT * FROM sh_external_bot WHERE botId=${match[2]!}
        AND enabled=1 AND revokedAt IS NULL`[0];
      if (!bot || !/^[a-f0-9]{64}$/.test(bot.credentialVerifier) || !timingSafeEqual(Buffer.from(bot.credentialVerifier), Buffer.from(digest(match[1]!)))) return denied();
      const { requestId } = body;
      if (!id(requestId)) return invalid();
      const ticket = this.sql<Ticket>`SELECT * FROM sh_external_request
        WHERE botId=${bot.botId} AND requestId=${requestId}`[0];
      if (operation === "submit_request") return this.submit(bot, requestId, body, ticket);
      if (!ticket) return missing();
      if (operation === "get_request_status" && only(body, "requestId")) {
        return reply({ requestId, status: ticket.resultDigest ? "received" : ticket.status,
          resultReceivedAt: ticket.resultReceivedAt, botRevision: bot.revision });
      }
      if (operation !== "submit_result" || !only(body, "requestId", "subjectRevision", "botRevision", "result")) return invalid();
      if (!ticket.resultSubmissionAllowed || ticket.botRevision !== bot.revision || body.botRevision !== bot.revision ||
          ticket.subjectRevision !== body.subjectRevision || Date.now() >= ticket.expiresAt ||
          subject(this.sql, this.ledger, ticket.threadId)?.revision !== ticket.subjectRevision) return reply({ error: "not_allowed" }, 403);
      const r = body.result as Body;
      if (!r || typeof r !== "object" || !only(r, "outcome", "checks") ||
          !["passed", "failed", "inconclusive"].some(x => x === r.outcome) ||
          typeof r.checks !== "number" || !Number.isSafeInteger(r.checks) || r.checks < 0 || r.checks > 1000000) return invalid();
      const evidence = JSON.stringify({ outcome: r.outcome, checks: r.checks });
      const hash = digest(evidence);
      if (ticket.resultDigest && ticket.resultDigest !== hash) return conflict();
      const received = ticket.resultReceivedAt ?? Date.now();
      if (!ticket.resultDigest) {
        this.sql`UPDATE sh_external_request SET resultDigest=${hash},resultReceivedAt=${received}
          WHERE botId=${bot.botId} AND requestId=${requestId} AND resultDigest IS NULL`;
      }
      return reply({ requestId, resultReceivedAt: received });
    });
  }

  private submit(bot: Bot, requestId: string, body: Body, ticket?: Ticket) {
    const { kind, threadId, text } = body;
    if (!only(body, "requestId", "kind", "threadId", "text") || (kind !== "suggestion" && kind !== "thread_status") ||
        (threadId !== undefined && !id(threadId)) || (text !== undefined && (typeof text !== "string" || text.length > 2000)) ||
        (kind === "suggestion" && !text) || (kind === "thread_status" && (!threadId || text !== undefined))) return invalid();
    const hash = digest(JSON.stringify({ kind, threadId, text }));
    if (ticket) {
      if (ticket.requestDigest !== hash) return conflict();
      // Never replay an old scoped read after that authority has been withdrawn.
      if (ticket.threadId && JSON.parse(bot.scopeJson).threadId !== ticket.threadId) return reply({ error: "scope_changed" }, 403);
      return reply(JSON.parse(ticket.responseJson));
    }
    const now = Date.now();
    const used = this.sql<{ n: number }>`SELECT count(*) n FROM sh_external_request
      WHERE botId=${bot.botId} AND createdAt >= ${now - 86_400_000}`[0]!.n;
    if (used >= JSON.parse(bot.quotaPolicyJson).dailyLimit) return reply({ error: "quota" }, 429);
    const scope = JSON.parse(bot.scopeJson);
    const read = kind === "thread_status" && threadId === scope.threadId ? subject(this.sql, this.ledger, threadId!) : null;
    const allowed = Boolean(read && scope.allowResults);
    const response = { requestId, status: read ? "answered" : "pending_owner", botRevision: bot.revision,
      resultSubmissionAllowed: allowed, ...(read ? { state: read.state, subjectRevision: read.revision } : {}) };
    const material = JSON.stringify({ kind, threadId, text: text ? redactSensitiveText(text) : undefined });
    this.sql`INSERT INTO sh_external_request(botId,requestId,requestDigest,threadId,subjectRevision,botRevision,
      resultSubmissionAllowed,status,createdAt,expiresAt,requestJson,responseJson)
      VALUES(${bot.botId},${requestId},${hash},${read ? threadId! : null},${read?.revision ?? null},${bot.revision},
        ${Number(allowed)},${response.status},${now},${now + 86_400_000},${material},${JSON.stringify(response)})`;
    return reply(response);
  }
}
