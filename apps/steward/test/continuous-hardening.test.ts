// Regression tests for continuous-hardening wave:
// - Migration 059: sh_report/retention indexes + O(log N) rowid-based sh_thread_fts triggers.
// - Watermark-safe operational retention (`ledger.retention.prune`).
// - Search `includeArchived: false` pre-filtering before `LIMIT 80` (active threads never crowded out).
// - Artifact store secret redaction (`profiles-artifacts.ts`).
// - Deterministic inline `/停止` & `/stop` command (ADR-0017 / Feature F9) with zero LLM tokens.
// - Bounded in-memory rate limiter sweep (`node-host/env.ts`).
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createRateLimiter } from "../node-host/env.ts";
import { parseOwnerCommand } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  modelRequests,
  ownerStub,
  resetLedgerState,
  webLogin,
} from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

const ORIGIN = "https://example.com";

describe("Continuous Hardening (059 FTS/indexes, retention, search pre-filter, artifact redaction, inline /stop, rate limiter)", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("Migration 059: creates retention/report indexes and maintains sh_thread_fts via sh_thread.rowid without duplicates", async () => {
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const indexes = instance.sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
          'idx_sh_report_thread_received',
          'idx_event_inbox_received',
          'idx_outbox_state_created',
          'idx_sh_channel_log_ts'
        )
      `.map((r) => r.name);
      expect(indexes.sort()).toEqual([
        "idx_event_inbox_received",
        "idx_outbox_state_created",
        "idx_sh_channel_log_ts",
        "idx_sh_report_thread_received",
      ]);

      const t = instance.ledger.threads.create({ title: "原始标题 alpha", goal: "rowid fts check" });
      const rowid = instance.sql<{ rowid: number }>`SELECT rowid FROM sh_thread WHERE threadId = ${t.threadId}`[0]!.rowid;
      const ftsBefore = instance.sql<{ rowid: number; body: string }>`
        SELECT rowid, body FROM sh_thread_fts WHERE threadId = ${t.threadId}
      `;
      expect(ftsBefore).toHaveLength(1);
      expect(ftsBefore[0]!.rowid).toBe(rowid);

      instance.sql`UPDATE sh_thread SET title = ${"更新后标题 beta"} WHERE threadId = ${t.threadId}`;
      const ftsAfterUpdate = instance.sql<{ rowid: number; body: string }>`
        SELECT rowid, body FROM sh_thread_fts WHERE threadId = ${t.threadId}
      `;
      expect(ftsAfterUpdate).toHaveLength(1);
      expect(ftsAfterUpdate[0]!.rowid).toBe(rowid);
      expect(ftsAfterUpdate[0]!.body).toContain("更新后标题 beta");

      instance.sql`
        INSERT INTO sh_report (workerId, seq, threadId, status, summary, receivedAt)
        VALUES (${"w_fts_1"}, 1, ${t.threadId}, 'done', ${"报告摘要 gamma"}, ${Date.now()})
      `;
      const ftsAfterReport = instance.sql<{ rowid: number; body: string }>`
        SELECT rowid, body FROM sh_thread_fts WHERE threadId = ${t.threadId}
      `;
      expect(ftsAfterReport).toHaveLength(1);
      expect(ftsAfterReport[0]!.body).toContain("报告摘要 gamma");
    });
  });

  it("retention.prune removes only old processed/terminal rows while preserving unprocessed inbox, queued outbox, and recent rows", async () => {
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const now = Date.now();
      const old20d = now - 20 * 86_400_000;
      const old40d = now - 40 * 86_400_000;
      const old100d = now - 100 * 86_400_000;

      // event_inbox: seq 1 processed (old -> prune), seq 2 unprocessed (old -> KEEP), seq 3 processed (recent -> KEEP)
      instance.sql`INSERT INTO worker_ack (workerId, upTo, processedUpTo) VALUES (${"w_ret"}, 1, 1)`;
      instance.sql`INSERT INTO event_inbox (workerId, seq, payload, receivedAt) VALUES (${"w_ret"}, 1, ${"{}"}, ${old20d})`;
      instance.sql`INSERT INTO event_inbox (workerId, seq, payload, receivedAt) VALUES (${"w_ret"}, 2, ${"{}"}, ${old20d})`;
      instance.sql`INSERT INTO worker_ack (workerId, upTo, processedUpTo) VALUES (${"w_ret_recent"}, 1, 1)`;
      instance.sql`INSERT INTO event_inbox (workerId, seq, payload, receivedAt) VALUES (${"w_ret_recent"}, 1, ${"{}"}, ${now})`;

      // outbox: old done (prune) vs old queued (KEEP)
      instance.sql`
        INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, state, createdAt)
        VALUES (${"cmd_old_done"}, ${"dev1"}, ${"w1"}, 1, 'send', ${"{}"}, 'done', ${old40d})
      `;
      instance.sql`
        INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, state, createdAt)
        VALUES (${"cmd_old_queued"}, ${"dev1"}, ${"w1"}, 2, 'send', ${"{}"}, 'queued', ${old40d})
      `;

      // channel_log & web_request
      instance.sql`INSERT INTO sh_channel_log (ts, channel, reason, detail) VALUES (${old40d}, 'local', 'test', 'old')`;
      instance.sql`INSERT INTO sh_channel_log (ts, channel, reason, detail) VALUES (${now}, 'local', 'test', 'fresh')`;
      instance.sql`INSERT INTO sh_web_request (id, payload, status, createdAt) VALUES (${"req_old_done"}, ${"{}"}, 'done', ${old20d})`;
      instance.sql`INSERT INTO sh_web_request (id, payload, status, createdAt) VALUES (${"req_old_pending"}, ${"{}"}, 'pending', ${old20d})`;
      instance.sql`
        INSERT INTO sh_inbound (channel, msgId, eventId, eventType, receivedAt, ownerAuthorized, text)
        VALUES ('local', ${"msg_old_100d"}, NULL, 'api', ${old100d}, 1, 'old')
      `;

      const pruned = instance.ledger.retention.prune(now);
      expect(pruned.eventInbox).toBe(1);
      expect(pruned.outbox).toBe(1);
      expect(pruned.channelLog).toBeGreaterThanOrEqual(1);
      expect(pruned.webRequests).toBe(1);
      expect(pruned.inbound).toBe(1);

      expect(
        instance.sql<{ seq: number }>`SELECT seq FROM event_inbox WHERE workerId = ${"w_ret"}`.map((r) => r.seq),
      ).toEqual([2]);
      expect(instance.sql<{ n: number }>`SELECT COUNT(*) AS n FROM event_inbox WHERE workerId = ${"w_ret_recent"}`[0]!.n).toBe(1);
      expect(instance.sql<{ cmdId: string }>`SELECT cmdId FROM outbox`.map((r) => r.cmdId)).toEqual(["cmd_old_queued"]);
      expect(instance.sql<{ id: string }>`SELECT id FROM sh_web_request WHERE id LIKE 'req_old_%'`.map((r) => r.id)).toEqual([
        "req_old_pending",
      ]);
    });
  });

  it("search with includeArchived: false filters archived threads before LIMIT 80 so active threads are never crowded out", async () => {
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const needle = "uniquePhoenixToken99";
      for (let i = 0; i < 85; i++) {
        const archived = instance.ledger.threads.create({
          title: `归档任务 ${i} ${needle}`,
          goal: `archived goal ${needle}`,
        });
        instance.sql`UPDATE sh_thread SET archived = 1 WHERE threadId = ${archived.threadId}`;
      }
      const active = instance.ledger.threads.create({
        title: `活跃任务 ${needle}`,
        goal: "active work",
      });

      const res = instance.ledger.search.query({
        q: needle,
        scope: "threads",
        includeArchived: false,
        limit: 10,
      });
      expect(res.items.some((item) => item.threadId === active.threadId)).toBe(true);
      expect(res.items.every((item) => !item.threadArchived)).toBe(true);
    });
  });

  it("artifacts.store redacts tokens, API keys, and one-time login links before persisting to SQLite", async () => {
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "制品脱敏测试", goal: "redact artifacts" });
      const gh = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";
      const apiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
      const link = "https://example.com/link/wl1.t.secret.abcdef1234567890";

      const stored = instance.ledger.artifacts.store({
        threadId: t.threadId,
        kind: "blueprint",
        summary: `Blueprint carrying ${gh}`,
        content: `token=${gh}\nkey=${apiKey}\nurl=${link}\n`,
      });

      expect(stored.summary).not.toContain(gh);
      expect(stored.content).not.toContain(gh);
      expect(stored.content).not.toContain(apiKey);
      expect(stored.content).not.toContain("wl1.t.secret");
      expect(stored.content).toContain("[REDACTED_GH_TOKEN]");
      expect(stored.content).toContain("[REDACTED_API_KEY]");
      expect(stored.content).toContain("/link/[REDACTED]");
    });
  });

  it("Feature F9: deterministic inline /停止 and /stop execute with zero LLM calls via web workspace and owner API", async () => {
    expect(parseOwnerCommand("/停止")).toEqual({ kind: "stop" });
    expect(parseOwnerCommand("  /STOP  ")).toEqual({ kind: "stop" });
    expect(parseOwnerCommand("请帮我停止")).toBeNull();

    const cookie = await webLogin();
    const ws1 = (await (await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })).json()) as {
      csrf: string;
    };

    const webRes = await SELF.fetch(`${ORIGIN}/app/api/messages`, {
      method: "POST",
      headers: {
        cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-csrf-token": ws1.csrf,
      },
      body: JSON.stringify({ id: "inline-stop-web-1", text: "/停止" }),
    });
    expect(webRes.status).toBe(202);

    const apiRes = await SELF.fetch(`${ORIGIN}/api/messages`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-server-key-not-a-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "inline-stop-api-1", text: "/stop" }),
    });
    expect(apiRes.status).toBe(200);

    // Zero LLM requests should have been made for deterministic /停止 and /stop
    expect(await modelRequests()).toHaveLength(0);

    const ws2 = (await (await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })).json()) as {
      messages: Array<{ text?: string }>;
    };
    expect(ws2.messages.some((m) => typeof m.text === "string" && m.text.includes("当前没有正在进行的回复"))).toBe(true);
  });

  it("node-host createRateLimiter enforces limits, sweeps expired keys, and respects maxEntries cap", async () => {
    const limiter = createRateLimiter({ limit: 2, periodMs: 40, maxEntries: 3 });
    expect((await limiter.limit({ key: "ip:1" })).success).toBe(true);
    expect((await limiter.limit({ key: "ip:1" })).success).toBe(true);
    expect((await limiter.limit({ key: "ip:1" })).success).toBe(false);

    // Adding more keys respects maxEntries without throwing or growing unbounded
    expect((await limiter.limit({ key: "ip:2" })).success).toBe(true);
    expect((await limiter.limit({ key: "ip:3" })).success).toBe(true);
    expect((await limiter.limit({ key: "ip:4" })).success).toBe(true);

    // After window expires, ip:1 is allowed again
    await new Promise((r) => setTimeout(r, 60));
    expect((await limiter.limit({ key: "ip:1" })).success).toBe(true);
  });
});
