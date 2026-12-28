// ADR-0015 Stage 2 regressions:
// 1. Quiet-hours timezone math (overnight, same-day, DST transitions, invalid TZ fail-closed).
// 2. Three-tier classification & CRITICAL_OUTBOUND_PREFIXES producer consistency.
// 3. Unified quiet-hours holding for Web Push + Outbound Webhooks, critical breakthrough,
//    reconcile() exclusion of held rows, single-alarm morning digest coalescing, overnight
//    read/answered filtering, private suppression, and immediate flush on disabling policy.
// 4. Control-plane APIs: GET/PUT /app/api/settings/quiet-policy (400 on invalid TZ),
//    POST /app/api/threads/:id/rotate-session, POST /app/api/roles/:id/rotate-session.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";
import type { Ledger, LedgerSql } from "../src/ledger.ts";
import {
  CRITICAL_OUTBOUND_PREFIXES,
  classifyOutboundTier,
  isInQuietWindow,
  nextQuietWindowEndMs,
  validateQuietPolicyUpdate,
  DEFAULT_QUIET_POLICY,
} from "../src/quiet-policy.ts";
import {
  configureAndBind,
  ownerStub,
  resetLedgerState,
  webLogin,
} from "./helpers.ts";

const BASE = "https://example.com";
const TEST_WEBHOOK_URL = `${BASE}/otto-hook`;
const sqlOf = (instance: Steward): LedgerSql =>
  (instance as unknown as { sql: LedgerSql }).sql.bind(instance) as LedgerSql;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0015 Stage 2: pure quiet-policy window & tier classification", () => {
  it("evaluates overnight, same-day, equal-hour, and DST fall-back boundaries accurately", () => {
    const overnight = { enabled: true, timeZone: "UTC", startHour: 22, endHour: 8 };
    const t2330 = Date.UTC(2026, 11, 15, 23, 30, 0);
    expect(isInQuietWindow(overnight, t2330)).toBe(true);
    const endUtc = nextQuietWindowEndMs(overnight, t2330);
    expect(Math.abs(endUtc - Date.UTC(2026, 11, 16, 8, 0, 0))).toBeLessThanOrEqual(1_000);

    expect(isInQuietWindow(overnight, Date.UTC(2026, 11, 16, 8, 0, 0))).toBe(false);
    expect(isInQuietWindow({ ...overnight, enabled: false }, t2330)).toBe(false);

    const sameDay = { enabled: true, timeZone: "UTC", startHour: 13, endHour: 15 };
    expect(isInQuietWindow(sameDay, Date.UTC(2026, 11, 15, 13, 15, 0))).toBe(true);
    expect(isInQuietWindow(sameDay, Date.UTC(2026, 11, 15, 15, 0, 0))).toBe(false);

    expect(isInQuietWindow({ enabled: true, timeZone: "UTC", startHour: 9, endHour: 9 }, Date.UTC(2026, 11, 15, 9, 30, 0))).toBe(false);

    // DST fall-back day in America/New_York (2026-11-01): 22:30 EDT (02:30 UTC Nov 1) -> 08:00 EST (13:00 UTC Nov 1).
    const nyFallBack = { enabled: true, timeZone: "America/New_York", startHour: 22, endHour: 8 };
    const startEdt = Date.UTC(2026, 10, 1, 2, 30, 0);
    expect(isInQuietWindow(nyFallBack, startEdt)).toBe(true);
    const nyEnd = nextQuietWindowEndMs(nyFallBack, startEdt);
    expect(Math.abs(nyEnd - Date.UTC(2026, 10, 1, 13, 0, 0))).toBeLessThanOrEqual(1_000);
  });

  it("classifies silent/critical/quiet tiers independently of urgency and validates producer prefixes", () => {
    expect(classifyOutboundTier({ id: "notify:report:w1:1", questionId: null }, { private: true })).toBe("silent");
    expect(classifyOutboundTier({ id: "proposalapproval:prop_1", questionId: null }, { private: true })).toBe("silent");
    expect(classifyOutboundTier({ id: "notify:report:w1:1", questionId: "q_1" }, {})).toBe("critical");
    for (const prefix of CRITICAL_OUTBOUND_PREFIXES) {
      expect(classifyOutboundTier({ id: `${prefix}abc`, questionId: null }, {})).toBe("critical");
    }
    expect(classifyOutboundTier({ id: "notify:report:w1:1", questionId: null }, {})).toBe("quiet");
    expect(classifyOutboundTier({ id: "notify:cooldown:dev1:k:1", questionId: null }, {})).toBe("quiet");
    expect(classifyOutboundTier({ id: "notify:quota_hold:w1:1", questionId: null }, {})).toBe("quiet");
    expect(classifyOutboundTier({ id: "digest:routine:r1:100", questionId: null }, {})).toBe("quiet");
    expect(classifyOutboundTier({ id: "notechg:42", questionId: null }, {})).toBe("quiet");
    expect(classifyOutboundTier({ id: "notify:stall:w1:100", questionId: null }, {})).toBe("critical");
    expect(classifyOutboundTier({ id: "notify:resume_failed:cmd1", questionId: null }, {})).toBe("critical");
    expect(classifyOutboundTier({ id: "notify:prfail:w1:1:1", questionId: null }, {})).toBe("critical");
    expect(classifyOutboundTier({ id: "security:passkey-add:1", questionId: null }, {})).toBe("critical");
    expect(classifyOutboundTier({ id: "autohops:op_1", questionId: null }, {})).toBe("critical");
  });

  it("rejects invalid IANA time zones and out-of-range hours", () => {
    expect(validateQuietPolicyUpdate({ timeZone: "Mars/Olympus" }, DEFAULT_QUIET_POLICY)).toEqual({
      ok: false,
      error: "invalid_timezone",
    });
    expect(validateQuietPolicyUpdate({ startHour: 24 }, DEFAULT_QUIET_POLICY)).toEqual({
      ok: false,
      error: "invalid_hour",
    });
    expect(validateQuietPolicyUpdate({ enabled: true, timeZone: "Asia/Shanghai", startHour: 23, endHour: 7 }, DEFAULT_QUIET_POLICY)).toEqual({
      ok: true,
      next: { enabled: true, timeZone: "Asia/Shanghai", startHour: 23, endHour: 7 },
    });
  });
});

describe("ADR-0015 Stage 2: quiet-hours holding, critical breakthrough, and morning digest", () => {
  it("holds quiet reports during quiet hours, allows critical breakthrough, excludes overnight-read threads, and folds remaining into 1 digest webhook", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const sql = sqlOf(instance);
      const notificationsSvc = (instance as unknown as {
        notificationsSvc: import("../src/steward-notifications.ts").StewardNotificationService;
      }).notificationsSvc;
      const outboundWebhooks = (instance as unknown as {
        outboundWebhooks: import("../src/channel/webhooks.ts").OutboundWebhookStore;
      }).outboundWebhooks;

      notificationsSvc.setOutboundWebhookCaptureForTest(true);
      const addedHook = outboundWebhooks.upsert({
        id: "wh_quiet_test",
        kind: "generic",
        url: TEST_WEBHOOK_URL,
        events: ["*"],
        enabled: true,
      });
      expect(addedHook.ok).toBe(true);

      const nowHour = new Date().getUTCHours();
      const endHour = (nowHour + 2) % 24;
      ledger.quietPolicy.save({
        enabled: true,
        timeZone: "UTC",
        startHour: nowHour,
        endHour,
        allowCriticalPush: true,
        allowCriticalWebhook: true,
        morningDigestEnabled: true,
      });

      const t1 = ledger.threads.create({ title: "修复鉴权", goal: "g1" });
      const t2 = ledger.threads.create({ title: "重构日志", goal: "g2" });
      const t3 = ledger.threads.create({ title: "夜间已读事项", goal: "g3" });
      for (const tid of [t1.threadId, t2.threadId, t3.threadId]) {
        sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${tid}`;
      }

      for (const [idx, tid] of [t1.threadId, t2.threadId, t3.threadId].entries()) {
        ledger.outbound.enqueue({
          id: `notify:report:w_${idx + 1}:1`,
          kind: "card",
          to: "owner",
          threadId: tid,
          urgency: "push",
          card: { text: `完成报告 #${idx + 1}` },
          part: { kind: "report", tone: "success", conclusion: `结论 ${idx + 1}`, did: [`改动 ${idx + 1}`], threadTitle: `事项 ${idx + 1}` },
        });
      }
      ledger.outbound.enqueue({
        id: "proposalapproval:prop_crit_1",
        kind: "card",
        to: "owner",
        threadId: t1.threadId,
        urgency: "push",
        card: { text: "需要你批准跨机探针" },
      });
      ledger.outbound.enqueue({
        id: "priv_cred_1",
        kind: "text",
        to: "owner",
        urgency: "push",
        text: "secret token",
        private: true,
      });

      await notificationsSvc.deliverOutboundPass();

      const capturedDuringQuiet = notificationsSvc.recordedOutboundWebhooksForTest();
      expect(capturedDuringQuiet).toHaveLength(1);
      expect(capturedDuringQuiet[0]!.headers["x-otto-event"]).toBe("proposal_approval");

      const heldRows = ledger.outbound.listHeld();
      expect(heldRows.map((r) => r.id).sort()).toEqual([
        "notify:report:w_1:1",
        "notify:report:w_2:1",
        "notify:report:w_3:1",
      ]);

      // Owner reads t3 overnight before morning flush.
      ledger.threads.markRead(t3.threadId);

      // Simulate quiet window end by backdating heldUntil and running flush.
      sql`UPDATE sh_outbound SET heldUntil = ${Date.now() - 1_000} WHERE holdReason IS NOT NULL`;
      const flushed = await notificationsSvc.flushHeldQuietOutbound();
      expect(flushed).toEqual({ flushed: 2, digested: 2 });
      expect(ledger.outbound.listHeld()).toHaveLength(0);

      const allCaptured = notificationsSvc.recordedOutboundWebhooksForTest();
      expect(allCaptured).toHaveLength(2);
      expect(allCaptured[1]!.headers["x-otto-event"]).toBe("quiet_digest");
      expect(allCaptured[1]!.body).toContain("结论 1");
      expect(allCaptured[1]!.body).toContain("结论 2");
      expect(allCaptured[1]!.body).not.toContain("结论 3");
      expect(allCaptured[1]!.body).not.toContain("secret token");
    });
  });
});

describe("ADR-0015 Stage 2: control-plane HTTP APIs", () => {
  it("GET/PUT /app/api/settings/quiet-policy validates input, persists, and rotates sessions idempotently", async () => {
    const cookie = await webLogin();
    const ws = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as { csrf: string };
    const headers = { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": ws.csrf };

    const r0 = await SELF.fetch(`${BASE}/app/api/settings/quiet-policy`, { headers: { cookie } });
    expect(r0.status).toBe(200);
    const d0 = (await r0.json()) as { policy: { enabled: boolean; startHour: number; endHour: number } };
    expect(d0.policy.enabled).toBe(false);

    const bad = await SELF.fetch(`${BASE}/app/api/settings/quiet-policy`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: true, timeZone: "Not/A_Zone" }),
    });
    expect(bad.status).toBe(400);

    const ok = await SELF.fetch(`${BASE}/app/api/settings/quiet-policy`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        enabled: true,
        timeZone: "Asia/Shanghai",
        startHour: 23,
        endHour: 7,
        allowCriticalPush: true,
        allowCriticalWebhook: false,
        morningDigestEnabled: true,
      }),
    });
    expect(ok.status).toBe(200);
    const d1 = (await ok.json()) as { policy: { enabled: boolean; timeZone: string; startHour: number; endHour: number; allowCriticalWebhook: boolean } };
    expect(d1.policy).toMatchObject({
      enabled: true,
      timeZone: "Asia/Shanghai",
      startHour: 23,
      endHour: 7,
      allowCriticalWebhook: false,
    });

    let threadId = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      threadId = ledger.threads.create({ title: "API 轮换测试", goal: "g" }).threadId;
    });
    const rotBad = await SELF.fetch(`${BASE}/app/api/threads/${threadId}/rotate-session`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(rotBad.status).toBe(400);

    const rot1 = await SELF.fetch(`${BASE}/app/api/threads/${threadId}/rotate-session`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "req_rotate_thread_1" }),
    });
    expect(rot1.status).toBe(200);
    const rotData1 = (await rot1.json()) as { ok: boolean; generation: number; sessionId: string };
    expect(rotData1.ok).toBe(true);
    expect(rotData1.generation).toBe(2);

    const rotReplay = await SELF.fetch(`${BASE}/app/api/threads/${threadId}/rotate-session`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "req_rotate_thread_1" }),
    });
    expect(rotReplay.status).toBe(200);
    expect(await rotReplay.json()).toEqual(rotData1);

    // Role session rotation API + workspace snapshot exposes updated sessionGeneration.
    let roleId = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      roleId = ledger.roles.upsert({
        slug: "quiet-api-role",
        name: "Quiet API Role",
        soulText: "Verify role rotate API",
        scopeMode: "all_repos",
        allowedToolPreset: "observer",
      }).roleId;
    });
    const rotRole = await SELF.fetch(`${BASE}/app/api/roles/${roleId}/rotate-session`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "req_rotate_role_1" }),
    });
    expect(rotRole.status).toBe(200);
    const rotRoleData = (await rotRole.json()) as { ok: boolean; generation: number; sessionId: string };
    expect(rotRoleData.ok).toBe(true);
    expect(rotRoleData.generation).toBe(2);

    const wsAfter = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as {
      roles: Array<{ roleId: string; sessionGeneration?: number }>;
    };
    expect(wsAfter.roles.find((r) => r.roleId === roleId)?.sessionGeneration).toBe(2);
  });

  it("holds critical webhook when allowCriticalWebhook=false, excludes held rows in push.reconcile(), and flushes immediately when policy is disabled", async () => {
    const cookie = await webLogin();
    const ws = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as { csrf: string };
    const headers = { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": ws.csrf };

    const nowHour = new Date().getUTCHours();
    const endHour = (nowHour + 2) % 24;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const sql = sqlOf(instance);
      const notificationsSvc = (instance as unknown as {
        notificationsSvc: import("../src/steward-notifications.ts").StewardNotificationService;
      }).notificationsSvc;
      const outboundWebhooks = (instance as unknown as {
        outboundWebhooks: import("../src/channel/webhooks.ts").OutboundWebhookStore;
      }).outboundWebhooks;
      const push = (instance as unknown as { push: import("../src/push.ts").PushService }).push;

      notificationsSvc.setOutboundWebhookCaptureForTest(true);
      outboundWebhooks.upsert({
        id: "wh_crit_hold",
        kind: "generic",
        url: TEST_WEBHOOK_URL,
        events: ["*"],
        enabled: true,
      });
      ledger.quietPolicy.save({
        enabled: true,
        timeZone: "UTC",
        startHour: nowHour,
        endHour,
        allowCriticalPush: true,
        allowCriticalWebhook: false,
        morningDigestEnabled: true,
      });

      const t = ledger.threads.create({ title: "审批穿透测试", goal: "g" });
      sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${t.threadId}`;
      ledger.outbound.enqueue({
        id: "proposalapproval:prop_hold_wh",
        kind: "card",
        to: "owner",
        threadId: t.threadId,
        urgency: "push",
        card: { text: "等待批准" },
      });
      ledger.outbound.enqueue({
        id: "notify:report:w_hold_rec:1",
        kind: "card",
        to: "owner",
        threadId: t.threadId,
        urgency: "push",
        card: { text: "普通报告" },
      });

      await notificationsSvc.deliverOutboundPass();
      // Webhook was held for both critical (allowCriticalWebhook=false) and quiet rows.
      expect(notificationsSvc.recordedOutboundWebhooksForTest()).toHaveLength(0);
      const held = ledger.outbound.listHeld();
      expect(held.find((r) => r.id === "proposalapproval:prop_hold_wh")?.holdReason).toBe("quiet_hours:webhook");
      expect(held.find((r) => r.id === "notify:report:w_hold_rec:1")?.holdReason).toBe("quiet_hours");

      // PushService.reconcile() must NOT re-create push jobs for held rows.
      push.reconcile();
      const jobs = sql<{ outboundId: string }>`SELECT outboundId FROM sh_push_job WHERE outboundId = 'notify:report:w_hold_rec:1'`;
      expect(jobs).toHaveLength(0);
    });

    // Turning quiet policy OFF via PUT immediately flushes held rows!
    const offRes = await SELF.fetch(`${BASE}/app/api/settings/quiet-policy`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(offRes.status).toBe(200);

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const notificationsSvc = (instance as unknown as {
        notificationsSvc: import("../src/steward-notifications.ts").StewardNotificationService;
      }).notificationsSvc;
      expect(ledger.outbound.listHeld()).toHaveLength(0);
      const webhooks = notificationsSvc.recordedOutboundWebhooksForTest();
      expect(webhooks.some((w) => w.headers["x-otto-event"] === "proposal_approval")).toBe(true);
      expect(webhooks.some((w) => w.headers["x-otto-event"] === "worker_report")).toBe(true);
    });
  });
});
