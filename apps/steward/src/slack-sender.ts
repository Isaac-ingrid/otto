import type { ServerKey } from "@isaac2ingrid/protocol";
import type { Ledger } from "./ledger.ts";
import type { SqlExecutor } from "./schema.ts";
import { openSecret } from "./secretbox.ts";

type Kind = "ack" | "needs_owner" | "summary";
type Destination = {
  installationId: string; sealedBotToken: string; workspaceOrigin: string;
  threadId: string; rootTs: string; channelId: string;
};
type Delivery = { deliveryKey: string; bindingId: string; replyKind: Kind; attempts: number;
  claimToken: string; leaseUntil: number; payloadJson: string };

const labels = {
  ack: "Otto · Received / 已接单",
  needs_owner: "Otto · Review in Workspace / 请负责人在工作台确认",
  race: "Otto · Winner selected / 已选定胜出方案",
  split: "Otto · Integration verified / 集成验证通过",
  council: "Otto · Council synthesis ready / 会审汇总已就绪",
};

// Outbound content is generated from a closed vocabulary. Never send titles,
// evidence, provider errors, approval tokens, user input or model output.
export class SlackSender {
  constructor(private sql: SqlExecutor, private ledger: Ledger, private keys: () => Promise<ServerKey[]>,
    private destination: (bindingId: string) => Destination | null, private revoke: (id: string) => void,
    private transport: typeof fetch) {}

  cancel(bindingId: string) {
    const sql = this.sql;
    sql`UPDATE sh_slack_reply_outbox SET status='cancelled',updatedAt=${Date.now()},lastError='disabled'
      WHERE bindingId=${bindingId} AND status IN ('pending','sending')`;
  }

  queue(bindingId: string, kind: Kind, ref: string) {
    const now = Date.now();
    const status = this.destination(bindingId) ? "pending" : "cancelled";
    this.sql`INSERT OR IGNORE INTO sh_slack_reply_outbox
      (deliveryKey,bindingId,replyKind,payloadJson,status,createdAt,updatedAt)
      VALUES(${[bindingId,kind,ref].join(":")},${bindingId},${kind},${JSON.stringify({ref})},${status},${now},${now})`;
  }

  // Read the authoritative aggregate rows, never a worker exit or a leg report.
  private terminal(threadId: string, ref: string) {
    if (ref.startsWith("council:")) {
      const row = this.sql`SELECT 1 FROM sh_committee_run WHERE threadId=${threadId}
        AND committeeId=${ref.slice(8)} AND status='completed' AND phase='completed' AND synthesisArtifactId IS NOT NULL`;
      return row.length ? labels.council : null;
    }
    const group = this.ledger.parallelGroups.get(ref.slice(6));
    if (!group || group.threadId !== threadId || group.status !== "completed") return null;
    if (group.topology === "race") return group.winnerWorkerId && group.legWorkerIds.includes(group.winnerWorkerId) ? labels.race : null;
    return group.topology === "split" && group.premergeResult?.passed === true ? labels.split : null;
  }

  reconcile() {
    const now = Date.now();
    for (const row of this.sql<{bindingId:string}>`SELECT DISTINCT bindingId FROM sh_slack_reply_outbox
      WHERE status IN ('pending','sending')`) {
      if (!this.destination(row.bindingId)) this.cancel(row.bindingId);
    }
    this.sql`UPDATE sh_slack_reply_outbox SET status='uncertain',lastError='lease_expired',updatedAt=${now}
      WHERE status='sending' AND leaseUntil<=${now}`;
    const candidates = this.sql<{bindingId:string;threadId:string;ref:string}>`
      SELECT b.bindingId,b.threadId,'group:'||g.groupId AS ref FROM sh_slack_reply_binding b
      JOIN sh_parallel_group g ON g.threadId=b.threadId AND g.createdAt>=b.createdAt
      WHERE g.status='completed' AND (g.topology='split' OR g.winnerWorkerId IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM sh_slack_reply_outbox o WHERE o.deliveryKey=b.bindingId||':summary:group:'||g.groupId)
      UNION ALL
      SELECT b.bindingId,b.threadId,'council:'||c.committeeId FROM sh_slack_reply_binding b
      JOIN sh_committee_run c ON c.threadId=b.threadId AND c.createdAt>=b.createdAt
      WHERE c.phase='completed' AND c.synthesisArtifactId IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sh_slack_reply_outbox o WHERE o.deliveryKey=b.bindingId||':summary:council:'||c.committeeId)`;
    for (const c of candidates) {
      if (this.terminal(c.threadId, c.ref)) this.queue(c.bindingId, "summary", c.ref);
    }
  }

  async drain() {
    this.reconcile();
    const batch = this.sql<Delivery>`SELECT deliveryKey FROM sh_slack_reply_outbox
      WHERE status='pending' AND nextAttemptAt<=${Date.now()} ORDER BY createdAt,rowid LIMIT 12`;
    for (const row of batch) await this.send(row.deliveryKey);
  }

  async send(key: string) {
    const now = Date.now();
    const claim = crypto.randomUUID();
    const d = this.sql<Delivery>`UPDATE sh_slack_reply_outbox SET status='sending',claimToken=${claim},
      leaseUntil=${now + 30_000},attempts=attempts+1,updatedAt=${now}
      WHERE deliveryKey=${key} AND status='pending' AND nextAttemptAt<=${now} RETURNING *`[0];
    if (!d) return;
    const finish = (status: "pending" | "cancelled" | "sent" | "failed" | "uncertain",
        error: string | null, providerTs: string | null = null, retry = 0) => {
      const at = Date.now();
      this.sql`UPDATE sh_slack_reply_outbox SET status=${status},lastError=${error},updatedAt=${at},
        providerTs=${providerTs},nextAttemptAt=${retry},leaseUntil=NULL,claimToken=NULL
        WHERE deliveryKey=${key} AND claimToken=${claim} AND status='sending' AND leaseUntil>${at}`;
    };
    const target = this.destination(d.bindingId);
    if (!target) return finish("cancelled", "disabled");
    const token = await openSecret(await this.keys(), target.sealedBotToken);
    if (!token) return finish("failed", "secret_unavailable");
    const active = () => {
      const dest = this.destination(d.bindingId);
      return dest && dest.installationId === target.installationId && dest.channelId === target.channelId &&
        dest.rootTs === target.rootTs && dest.threadId === target.threadId && dest.sealedBotToken === target.sealedBotToken;
    };
    if (!active()) return finish("cancelled", "disabled");
    const label = d.replyKind === "summary" ? this.terminal(target.threadId, JSON.parse(d.payloadJson).ref) : labels[d.replyKind];
    if (!label) return finish("cancelled", "invalid_aggregate");
    const link = new URL("/app/threads/" + encodeURIComponent(target.threadId), target.workspaceOrigin);
    const text = label + (d.replyKind === "ack" ? "" : " " + link.href);
    if (!this.sql`SELECT 1 FROM sh_slack_reply_outbox WHERE deliveryKey=${key} AND claimToken=${claim}
      AND status='sending' AND leaseUntil>${Date.now()}`.length) return;
    let res: Response;
    let data: { ok?: boolean; error?: string; ts?: string } | null = null;
    try {
      res = await this.transport("https://slack.com/api/chat.postMessage", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { authorization: "Bearer " + token.text, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ channel: target.channelId, thread_ts: target.rootTs, text,
          unfurl_links: false, unfurl_media: false, mrkdwn: false }),
      });
      if (res.status !== 429 && res.status !== 401) data = await res.json();
    } catch {
      // No reliable negative receipt. Keep the claim until lease expiry.
      this.sql`UPDATE sh_slack_reply_outbox SET lastError='network_unknown'
        WHERE deliveryKey=${key} AND status='sending' AND claimToken=${claim}`;
      return;
    }
    if (!active()) return finish("cancelled", "disabled");
    if (Date.now() >= d.leaseUntil) return;
    if (res.status === 429 || data?.error === "ratelimited") {
      const seconds = Math.max(1, Math.min(86400, Number(res.headers.get("retry-after")) || 60));
      return d.attempts >= 5 ? finish("failed", "rate_limited") :
        finish("pending", "rate_limited", null, Date.now() + seconds * 1000);
    }
    if (res.ok && data?.ok === true && typeof data.ts === "string" && /^\d+\.\d+$/.test(data.ts))
      return finish("sent", null, data.ts);
    if (res.status >= 500 || (res.ok && data?.ok !== false)) return finish("uncertain", "invalid_receipt");
    const error = data?.error;
    if (error === "token_revoked" || error === "invalid_auth" || error === "account_inactive" || res.status === 401) {
      this.ledger.tx(() => {
        finish("failed", "token_revoked");
        this.revoke(target.installationId);
      });
      return;
    }
    finish("failed", error === "channel_not_found" || error === "not_in_channel" || error === "is_archived"
      ? "channel_unreachable" : "slack_rejected");
  }
}
