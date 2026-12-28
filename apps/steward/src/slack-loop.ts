// Native Slack is an independent principal. Only this adapter can admit its
// event namespace. Raw Slack inputs and triage drafts never seed a pi session.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ServerKey } from "@isaac2ingrid/protocol";
import { readBoundedBytes, WEBHOOK_TIMESTAMP_MAX_SKEW_MS } from "./inbound-adapters.ts";
import type { Ledger, WakeRow } from "./ledger.ts";
import { roleCoversRepo } from "./role-templates.ts";
import { routeMatchesFilter } from "./roles-routing.ts";
import { openSecret, sealSecret } from "./secretbox.ts";
import type { SqlExecutor } from "./schema.ts";
import { escapeUntrustedWebhookText } from "./wake-text.ts";
import { redactSensitiveText } from "./profiles-artifacts.ts";
import { invalid, reply } from "./external-bots.ts";
import { SlackSender } from "./slack-sender.ts";

type Body = Record<string, unknown>;
type Installation = {
  installationId: string; teamId: string; appId: string; botUserId: string; channelId: string;
  roleId: string; repoId: string; routeId: string; workspaceOrigin: string;
  sealedBotToken: string; sealedSigningSecret: string; revision: number;
};
type Binding = { bindingId: string; threadId: string; rootTs: string; installationId: string;
  routeId: string; channelId: string; disabledAt: number | null };
const slackId = (v: unknown): v is string => typeof v === "string" && /^[A-Z0-9]{2,48}$/.test(v);
const timestamp = (v: unknown): v is string => typeof v === "string" && /^\d{1,16}\.\d{1,12}$/.test(v);
const forbidden = () => reply({ error: "unauthorized" }, 401);
const ack = () => reply({ ok: true });

export class SlackLoop {
  readonly sender: SlackSender;
  constructor(private sql: SqlExecutor, private ledger: Ledger, private keys: () => Promise<ServerKey[]>,
    transport: typeof fetch = (input, init) => fetch(input, init)) {
    this.sender = new SlackSender(sql, ledger, keys, id => this.destination(id),
      id => this.revoke(id), transport);
  }

  view() {
    const sql = this.sql;
    return {
      installations: sql`SELECT installationId,teamId,appId,botUserId,channelId,roleId,repoId,routeId,enabled,revokedAt
        FROM sh_slack_installation ORDER BY createdAt DESC`,
      bindings: sql`SELECT * FROM sh_slack_reply_binding ORDER BY createdAt DESC`,
      deliveries: sql`SELECT bindingId,replyKind,status,lastError,updatedAt FROM sh_slack_reply_outbox
        WHERE status IN ('uncertain','failed','cancelled') ORDER BY updatedAt DESC LIMIT 50`,
      inbox: sql`SELECT threadId,text,receivedAt FROM sh_inbound WHERE channel='slack' AND text IS NOT NULL ORDER BY receivedAt DESC LIMIT 50`,
      roles: this.ledger.roles.list().filter(r => r.status === "active").map(r => ({ id: r.roleId, name: r.name })),
      repos: [...new Set(this.ledger.repos.list().map(r => r.repoId))],
    };
  }

  async manage(body: Body, origin: string) {
    const { installationId, bindingId, teamId, appId, botUserId, channelId, repoId, roleId, token, signingSecret } = body;
    if (body.action === "revoke_slack" && typeof installationId === "string") {
      this.revoke(installationId);
      return ack();
    }
    if (body.action === "disable_binding" && typeof bindingId === "string") {
      this.ledger.tx(() => {
        this.sql`UPDATE sh_slack_reply_binding SET disabledAt=${Date.now()} WHERE bindingId=${bindingId} AND disabledAt IS NULL`;
        this.sender.cancel(bindingId);
      });
      return ack();
    }
    if (body.action !== "install_slack" || !slackId(teamId) || !slackId(appId) || !slackId(botUserId) ||
        !slackId(channelId) || typeof repoId !== "string" || typeof roleId !== "string" ||
        typeof token !== "string" || !/^xoxb-[\w-]{8,512}$/.test(token) ||
        typeof signingSecret !== "string" || !/^[\w-]{16,256}$/.test(signingSecret)) return invalid();
    const key = (await this.keys())[0]!;
    const [bot, secret] = await Promise.all([sealSecret(key, token), sealSecret(key, signingSecret)]);
    const id = crypto.randomUUID().replaceAll("-", "");
    const routeId = "slack_" + id;
    return this.ledger.tx(() => {
      const role = this.ledger.roles.get(roleId);
      if (role?.status !== "active" || !roleCoversRepo(role, repoId) ||
          !this.ledger.repos.list().some(r => r.repoId === repoId)) return invalid();
      if (this.sql`SELECT 1 FROM sh_slack_installation WHERE teamId=${teamId} AND revokedAt IS NULL`.length)
        return reply({ error: "team_installed" }, 409);
      this.ledger.inboundRoutes.upsert({ routeId, source: "slack", targetRoleId: roleId, repoId, repoPattern: "*",
        eventTypes: ["app_mention", "message.im"], filter: { teams: [teamId], projects: [channelId] },
        threadStrategy: "by_external_ref", priority: 100, enabled: true });
      this.sql`INSERT INTO sh_slack_installation(installationId,teamId,appId,botUserId,sealedBotToken,
        sealedSigningSecret,channelId,routeId,roleId,repoId,workspaceOrigin,createdAt)
        VALUES(${id},${teamId},${appId},${botUserId},${bot},${secret},${channelId},${routeId},${roleId},${repoId},${origin},${Date.now()})`;
      return reply({ installationId: id, routeId });
    });
  }

  private revoke(id: string) {
    this.ledger.tx(() => {
      const now = Date.now();
      const row = this.sql<Installation>`UPDATE sh_slack_installation SET enabled=0,revision=revision+1,
        revokedAt=${now},sealedBotToken='',sealedSigningSecret='' WHERE installationId=${id} AND revokedAt IS NULL RETURNING routeId`[0];
      if (!row) return;
      this.ledger.inboundRoutes.setEnabled(row.routeId, false);
      for (const binding of this.sql<Binding>`UPDATE sh_slack_reply_binding SET disabledAt=${now}
        WHERE installationId=${id} AND disabledAt IS NULL RETURNING bindingId`) this.sender.cancel(binding.bindingId);
    });
  }

  private installation(id: string) {
    return this.sql<Installation>`SELECT * FROM sh_slack_installation WHERE installationId=${id}
      AND enabled=1 AND revokedAt IS NULL`[0];
  }

  private permitted(i: Installation, eventType?: string) {
    const route = this.ledger.inboundRoutes.get(i.routeId);
    const role = this.ledger.roles.get(i.roleId);
    return route?.enabled && route.source === "slack" && route.threadStrategy === "by_external_ref" &&
      route.repoId === i.repoId && route.targetRoleId === i.roleId && role?.status === "active" &&
      roleCoversRepo(role, i.repoId) && this.ledger.repos.list().some(r => r.repoId === i.repoId) &&
      (!eventType || route.eventTypes.includes(eventType)) &&
      routeMatchesFilter(route.filter, { team: i.teamId, project: i.channelId });
  }

  // Re-run immediately before each send, including after opening the secret.
  private destination(bindingId: string) {
    const b = this.sql<Binding>`SELECT * FROM sh_slack_reply_binding WHERE bindingId=${bindingId} AND disabledAt IS NULL`[0];
    if (!b) return null;
    const i = this.installation(b.installationId);
    const t = this.ledger.threads.get(b.threadId);
    if (!i || !this.permitted(i) || i.routeId !== b.routeId || i.channelId !== b.channelId ||
        !t || t.archived || t.archiving || t.ownerRoleId !== i.roleId || t.pinnedRepoId !== i.repoId ||
        t.externalRef !== ["slack", i.teamId, b.channelId, b.rootTs].join(":") ||
        this.ledger.threads.repoIds(b.threadId).some(id => id !== i.repoId)) return null;
    return { ...i, threadId: b.threadId, rootTs: b.rootTs };
  }

  async receive(request: Request, id: string, onQueued?: () => void) {
    const ts = request.headers.get("x-slack-request-timestamp") ?? "";
    const signature = request.headers.get("x-slack-signature") ?? "";
    if (!/^\d{10}$/.test(ts) || !/^v0=[a-f0-9]{64}$/.test(signature)) return forbidden();
    const raw = await readBoundedBytes(request, 65_536);
    if (!raw.ok) return reply({ error: raw.error }, 413);
    const initial = this.installation(id);
    if (!initial) return forbidden();
    const secret = await openSecret(await this.keys(), initial.sealedSigningSecret);
    if (!secret || Math.abs(Date.now() - Number(ts) * 1000) > WEBHOOK_TIMESTAMP_MAX_SKEW_MS) return forbidden();
    const mac = createHmac("sha256", secret.text).update("v0:" + ts + ":").update(raw.bytes).digest();
    if (!timingSafeEqual(mac, Buffer.from(signature.slice(3), "hex"))) return forbidden();
    const i = this.installation(id);
    if (!i || i.revision !== initial.revision) return forbidden();
    let body: Body;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.bytes)); } catch { return invalid(); }
    if (body?.type === "url_verification" && typeof body.challenge === "string") return reply({ challenge: body.challenge });
    if (body?.type !== "event_callback" || body.team_id !== i.teamId || body.api_app_id !== i.appId ||
        !slackId(body.event_id)) return invalid();
    const e = body.event as Body;
    if (!e || e.subtype != null || e.bot_id || e.bot_profile || !slackId(e.user) || e.user === i.botUserId ||
        e.channel !== i.channelId || body.is_ext_shared_channel === true ||
        (e.type !== "app_mention" && !(e.type === "message" && e.channel_type === "im" && i.channelId.startsWith("D"))) ||
        !timestamp(e.ts) || (e.thread_ts != null && !timestamp(e.thread_ts)) || typeof e.text !== "string") return ack();
    const type = e.type === "message" ? "message.im" : "app_mention";
    if (!this.permitted(i, type)) return ack();
    const root = e.thread_ts ?? e.ts;
    const eventKey = ["slack", i.teamId, body.event_id].join(":");
    const ref = ["slack", i.teamId, i.channelId, root].join(":");
    const material = escapeUntrustedWebhookText(redactSensitiveText(e.text.slice(0, 4000)));
    const now = Date.now();
    const accepted = this.ledger.tx(() => {
      if (this.sql`SELECT 1 FROM sh_inbound WHERE channel='slack' AND msgId=${eventKey}`.length ||
          this.ledger.wakes.byOperationId('webhook:' + eventKey)) return false;
      let thread = this.ledger.threads.byExternalRef(ref);
      if (!thread) {
        thread = this.ledger.threads.create({ title: "Slack · " + i.channelId, goal: "Slack · " + type, kind: "topic",
          ownerRoleId: i.roleId, pinnedRepoId: i.repoId, externalRef: ref });
        this.sql`INSERT INTO sh_slack_reply_binding(bindingId,threadId,installationId,channelId,rootTs,routeId,createdAt)
          VALUES(${crypto.randomUUID()},${thread.threadId},${id},${i.channelId},${root},${i.routeId},${now})`;
      }
      const binding = this.sql<Binding>`SELECT * FROM sh_slack_reply_binding WHERE threadId=${thread.threadId}`[0];
      if (!binding || binding.installationId !== id || !this.destination(binding.bindingId)) return false;
      const operationId = "webhook:" + eventKey;
      this.sql`INSERT INTO sh_inbound(channel,msgId,eventId,eventType,receivedAt,ownerAuthorized,text,threadId,roleId)
        VALUES('slack',${eventKey},${eventKey},${type},${now},0,${JSON.stringify({ external: material })},${thread.threadId},${i.roleId})`;
      this.ledger.wakes.queue("event", eventKey, material, { operationId, threadId: thread.threadId,
        targetRoleId: i.roleId, routeRepoId: i.repoId, relaySource: "route:" + i.routeId, autoHops: 1 });
      const wake = this.ledger.wakes.byOperationId(operationId);
      if (!wake || wake.threadId !== thread.threadId || wake.dedupeKey !== eventKey || wake.relaySource !== 'route:' + i.routeId)
        throw new Error("slack_wake_missing");
      this.sender.queue(binding.bindingId, "ack", eventKey);
      return true;
    });
    if (accepted) onQueued?.();
    return ack();
  }

  // Private, tool-free analysis. No role history, notes, commands or outbound
  // model text. All disposition changes require a separate Workspace action.
  async triage(w: WakeRow, lease: string, complete?: (prompt: string) => Promise<string>) {
    const b = this.sql<Binding>`SELECT * FROM sh_slack_reply_binding WHERE threadId=${w.threadId ?? null}`[0];
    const live = () => {
      const d = b && this.destination(b.bindingId);
      return d && w.operationId === "webhook:" + w.dedupeKey && w.dedupeKey.startsWith("slack:") &&
        w.relaySource === "route:" + d.routeId && w.routeRepoId === d.repoId && w.targetRoleId === d.roleId &&
        !this.ledger.isThreadTakenOver(d.threadId);
    };
    if (!b || !live()) return this.ledger.wakes.markSkipped(w.id, lease);
    const role = this.ledger.roles.get(w.targetRoleId!)!;
    const cap = role.dailyTokenCap;
    let draft = "";
    if (complete && (cap == null || cap < 0 || this.ledger.telemetry.roleTokensToday(role.roleId) < cap)) {
      const prompt = JSON.stringify({ source: w.relaySource, role: role.name,
        state: this.ledger.threads.get(b.threadId)?.state, untrustedSlackText: w.text });
      draft = await complete(prompt).catch(() => "");
    }
    this.ledger.tx(() => {
      if (this.ledger.wakes.byOperationId(w.operationId)?.leaseToken !== lease) return;
      if (!live()) return this.ledger.wakes.markSkipped(w.id, lease);
      // Record only a settled receipt, never an open operation recoverable by pi.
      if (this.ledger.runs.open(w.operationId, "event", "Slack · " + w.dedupeKey, {
        channel: "slack", roleId: role.roleId, relaySource: w.relaySource, routeRepoId: w.routeRepoId,
        routedThreadId: b.threadId, draftOnly: true,
      })) {
        this.ledger.runs.settle(w.operationId, { status: "completed" });
        const text = JSON.stringify({ external: w.text, draft: redactSensitiveText(draft.slice(0, 1600)) });
        this.sql`UPDATE sh_inbound SET text=${text} WHERE channel='slack' AND msgId=${w.dedupeKey}`;
        this.ledger.timeline.add(b.threadId, "note", "Slack · 外部建议待审 / Review in Workspace → Security", { eventKey: w.dedupeKey });
        this.sender.queue(b.bindingId, "needs_owner", w.dedupeKey);
      }
      this.ledger.wakes.markSubmitted(w.id, lease);
    });
  }
}
