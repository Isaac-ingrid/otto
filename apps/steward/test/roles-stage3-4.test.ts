// Stage 3 & Stage 4 Resident Roles integration tests:
// - Stage 3: /app/roles/:roleId whitelist, workspaceSnapshot roles + ownerRoleSlug, Memory tab role-layer filter,
//   dry_run read-only verification, and pure UI helpers (parseAtMentionRole, roleDotColor, messagesFor, pageKeyFor).
// - Stage 4: per-Role dailyTokenCap skipping ONLY that Role's automatic wakes (leaving Home, other Roles, and direct
//   owner chats unaffected), and outbound webhook roleFilterJson fan-out partitioning.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { Steward } from "../src/steward.ts";
import { messagesFor } from "../ui/model.js";
import { parseAtMentionRole, roleDotColor } from "../ui/roles-view.js";
import { pageKeyFor } from "../ui/subtopics.js";
import {
  configureAndBind,
  modelRequests,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";

const BASE = "https://example.com";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const getRaw = (path: string) => SELF.fetch(`${BASE}${path}`, { headers: { cookie } });
  const getJson = async <T>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  const ws = await getJson<{ csrf: string }>("workspace");
  const post = async (path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": ws.data.csrf },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  };
  return { getRaw, getJson, post };
}

describe("Resident Roles Stage 3 & Stage 4", () => {
  it("Stage 3 pure UI helpers: @slug parsing, sidebar status dots, page keys, and Home focused vs Role feed isolation", () => {
    const roles = [
      { roleId: "pr_gate", slug: "pr-gate", name: "PR Gate", status: "active", pendingSuggestions: 0, hasOpenAttention: false },
      { roleId: "ci_watch", slug: "ci-watch", name: "CI Watch", status: "paused", pendingSuggestions: 2, hasOpenAttention: false },
      { roleId: "old_role", slug: "old-role", name: "Old", status: "archived", pendingSuggestions: 0, hasOpenAttention: false },
    ];
    expect(parseAtMentionRole("@pr-gate check PR #12", roles)).toEqual({ role: roles[0], strippedText: "check PR #12" });
    expect(parseAtMentionRole("@ci-watch   ", roles)).toEqual({ role: roles[1], strippedText: "" });
    expect(parseAtMentionRole("@old-role hi", roles)).toBeNull();
    expect(parseAtMentionRole("hello @pr-gate", roles)).toBeNull();

    expect(roleDotColor(roles[0], ["pr_gate"], [])).toBe("green pulse");
    expect(roleDotColor(roles[1], [], [])).toBe("amber");
    expect(roleDotColor(roles[0], [], [{ id: "c1", roleId: "pr_gate" }])).toBe("amber");
    expect(roleDotColor(roles[0], [], [])).toBe("gray");

    expect(pageKeyFor(null, "focused", "pr_gate")).toBe("role:pr_gate");
    expect(pageKeyFor("t_1", "focused", null)).toBe("thread:t_1");
    expect(pageKeyFor(null, "focused", null)).toBe("home:focused");

    const msgs = [
      { id: "m1", surfaceScope: "both", threadId: null, roleId: null },
      { id: "m2", surfaceScope: "role", threadId: null, roleId: "pr_gate" },
      { id: "m3", surfaceScope: "thread", threadId: "t_1", roleId: "pr_gate" },
    ];
    expect(messagesFor(msgs, null, "focused", null).map((m) => m.id)).toEqual(["m1"]);
    expect(messagesFor(msgs, null, "all", "pr_gate").map((m) => m.id)).toEqual(["m2"]);
    expect(messagesFor(msgs, "t_1", "focused", null).map((m) => m.id)).toEqual(["m3"]);
  });

  it("Stage 3 routes & APIs: /app/roles/:roleId whitelist, snapshot roles, Memory role-layer filter, and read-only dry-run", async () => {
    const mac = await pairFakeConnector("box-s3", {
      autorun: false,
      repos: [{ repoId: "repo-s3", name: "s3-app", remote: "git@github.com:acme/s3.git" }],
    });
    await mac.connect();
    const b = await browser();

    // Non-existent role URL returns 404
    expect((await b.getRaw("/app/roles/nonexistent_role")).status).toBe(404);

    // Seed built-in template + role-layer note + owned thread
    const seeded = await b.post("roles", { id: "req-s3-seed", action: "seed_template", templateId: "pr-gatekeeper", withRoute: true });
    expect(seeded.status).toBe(200);
    const roleId = String((seeded.data.role as { roleId: string }).roleId);

    // Existing role URL passes whitelist and returns workspace shell
    const rolePageRes = await b.getRaw(`/app/roles/${roleId}`);
    expect(rolePageRes.status).toBe(200);
    expect(await rolePageRes.text()).toContain("sidebar-roles");

    // UM5: one-time login link targeting linkTargetForRole(roleId) redirects to /app/roles/:roleId (NOT /app/threads/r/...)
    const roleLinkUrl = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const web = (instance as unknown as { web: { linkUrl: (t: string) => Promise<string | null> } }).web;
      return web.linkUrl(`r/${roleId}`);
    });
    expect(roleLinkUrl).toBeTruthy();
    const linkUrlObj = new URL(roleLinkUrl!);
    const linkPost = await SELF.fetch(linkUrlObj.toString(), {
      method: "POST",
      headers: { origin: linkUrlObj.origin },
      redirect: "manual",
    });
    expect(linkPost.status).toBe(303);
    expect(linkPost.headers.get("location")).toBe(`/app/roles/${roleId}`);

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.notes.commit({
        text: "PR Gatekeeper private checklist note",
        kind: "convention",
        source: "user_said",
        layer: "role",
        scopeRoleId: roleId,
      });
      ledger.threads.create({
        title: "Owned PR Thread",
        goal: "review",
        ownerRoleId: roleId,
        pinnedRepoId: "repo-s3",
        repoIds: ["repo-s3"],
      });
    });

    const ws = (
      await b.getJson<{
        roles: Array<{ roleId: string; slug: string; routeCount: number; todayTokens: number }>;
        threads: Array<{ title: string; ownerRoleId?: string | null; ownerRoleSlug?: string | null }>;
      }>("workspace")
    ).data;
    expect(ws.roles.find((r) => r.roleId === roleId)).toMatchObject({
      roleId,
      slug: "pr-gatekeeper",
      routeCount: 1,
      todayTokens: 0,
      updatedAt: expect.any(Number),
    });
    expect(ws.threads.find((t) => t.title === "Owned PR Thread")).toMatchObject({ ownerRoleId: roleId, ownerRoleSlug: "pr-gatekeeper" });

    // Memory control plane supports layer=role and returns roles list for filter selector
    const memAllRoles = (
      await b.getJson<{ notes: Array<{ layer: string; scopeRoleId?: string | null }>; roles: Array<{ roleId: string }> }>(
        "memory?layer=role",
      )
    ).data;
    expect(memAllRoles.roles.some((r) => r.roleId === roleId)).toBe(true);
    expect(memAllRoles.notes.some((n) => n.layer === "role" && n.scopeRoleId === roleId)).toBe(true);

    // Dry-run executes read-only without creating sh_run or sh_thread
    const runCountBefore = await runInDurableObject(ownerStub(), (instance: Steward) =>
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.runs.rows().length,
    );
    const dry = await b.post("roles", {
      action: "dry_run",
      roleId,
      sampleEvent: "PR #99 opened: touch auth.ts",
    });
    expect(dry.status).toBe(200);
    expect(dry.data.readOnly).toBe(true);
    const runCountAfter = await runInDurableObject(ownerStub(), (instance: Steward) =>
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.runs.rows().length,
    );
    expect(runCountAfter).toBe(runCountBefore);
  });

  it("Stage 4: per-Role dailyTokenCap skips ONLY that Role's automatic wakes while leaving other Roles, Home, and direct chat working", async () => {
    const b = await browser();
    expect(
      (
        await b.post("roles", {
          id: "req-s4-cap-a",
          action: "upsert",
          roleId: "role_capped",
          slug: "capped",
          name: "限额岗位",
          soulText: "每日限额测试。",
          scopeMode: "all_repos",
          allowedToolPreset: "observer",
          dailyTokenCap: 500,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await b.post("roles", {
          id: "req-s4-cap-b",
          action: "upsert",
          roleId: "role_free",
          slug: "free",
          name: "无限额岗位",
          soulText: "正常自动唤醒。",
          scopeMode: "all_repos",
          allowedToolPreset: "observer",
          dailyTokenCap: null,
        })
      ).status,
    ).toBe(200);

    // BM4 (REAL piHarness + unattributed syncUsageQuietly): run a real turn on role_capped whose
    // model usage is 600 tokens ($0.001, far below global DAILY_BUDGET_USD). Even if an unattributed
    // syncUsageQuietly() runs before/during wake drain, per-session cursor attribution MUST retain
    // all 600 tokens on role_capped so dailyTokenCap reliably trips!
    await ownerStub().resetBudgetForTest();
    await scriptModel({
      ...fauxAssistantMessage([fauxText("CappedInitialTurn")]),
      usage: {
        input: 300,
        output: 300,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 600,
        cost: { input: 0.0005, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.001 },
      },
    });
    expect((await b.post("messages", { id: "req-s4-seed-spend", roleId: "role_capped", text: "消耗 600 tokens" })).status).toBe(202);
    await waitRunsSettled();
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // Explicitly fire unattributed syncUsageQuietly (same call drainWakes makes) and verify zero token loss.
      await (instance as unknown as { syncUsageQuietly: () => Promise<void> }).syncUsageQuietly();
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.telemetry.roleTokensToday("role_capped", Date.now())).toBeGreaterThanOrEqual(600);
    });

    // Queue automatic wakes for role_capped (should SKIP), role_free (should RUN), Home (should RUN),
    // PLUS an in-flight Worker report wake for role_capped (non-automatic — must NOT be blocked by dailyTokenCap).
    await scriptModel(
      fauxAssistantMessage([fauxText("RoleFreeWakeOK")]),
      fauxAssistantMessage([fauxText("HomeWakeOK")]),
      fauxAssistantMessage([fauxText("InflightWorkerReportOK")]),
    );
    const reqBeforeWakes = (await modelRequests()).length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.wakes.queue("event", "auto:capped:1", "⟦event⟧ capped wake", {
        operationId: "webhook:capped:1",
        targetRoleId: "role_capped",
        relaySource: "route:rt_capped",
      });
      ledger.wakes.queue("event", "auto:free:1", "⟦event⟧ free wake", {
        operationId: "webhook:free:1",
        targetRoleId: "role_free",
      });
      ledger.wakes.queue("event", "auto:home:1", "⟦event⟧ home wake", {
        operationId: "webhook:home:1",
      });
      ledger.wakes.queue("event", "worker:w_inflight:done", "⟦event⟧ inflight worker report", {
        operationId: "worker:w_inflight:done",
        targetRoleId: "role_capped",
      });
      await instance.drainWakes();
    });
    await waitRunsSettled();

    const wakeChecks = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const budget = (instance as unknown as { budgetState: () => { over: boolean } }).budgetState();
      return {
        cappedRun: ledger.runs.get("webhook:capped:1"),
        freeRun: ledger.runs.get("webhook:free:1"),
        homeRun: ledger.runs.get("webhook:home:1"),
        inflightRun: ledger.runs.get("worker:w_inflight:done"),
        globalOver: budget.over,
      };
    });
    expect(wakeChecks.globalOver).toBe(false);
    expect(wakeChecks.cappedRun).toBeNull();
    expect(wakeChecks.freeRun?.status).toBe("settled");
    expect(wakeChecks.homeRun?.status).toBe("settled");
    expect(wakeChecks.inflightRun?.status).toBe("settled");
    expect((await modelRequests()).length - reqBeforeWakes).toBe(3);

    // Direct owner chat to role_capped STILL works despite dailyTokenCap reached!
    await scriptModel(fauxAssistantMessage([fauxText("DirectChatStillWorks")]));
    expect((await b.post("messages", { id: "req-s4-direct-cap", roleId: "role_capped", text: "人工直聊仍应可用" })).status).toBe(202);
    await waitRunsSettled();

    // M4: concurrent syncUsage interleaving — if a newly created Role session spends 600 tokens and
    // global pi.usage() already advances by 600 BEFORE that new session enters sessionIds (so the
    // following sync sees globalTokenDelta === 0), pre-seeding sh_session_usage_cursor(sid, 0, 0) in
    // setPiSession ensures those 600 tokens are NEVER clamped to 0 and still trip dailyTokenCap!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const nowMs = Date.now();
      ledger.roles.upsert({
        roleId: "role_m4_race",
        slug: "m4-race",
        name: "M4 并发预算测试岗",
        soulText: "测试并发首次用量归因。",
        scopeMode: "all_repos",
        scopedRepoIds: [],
        allowedToolPreset: "observer",
        dailyTokenCap: 500,
      });
      // Establish baseline global cursor at 1000 tokens
      ledger.budget.observeSessions({ costUsd: 0.01, tokens: 1000 }, [{ piSessionId: "1", total: { costUsd: 0.01, tokens: 1000 } }], nowMs);
      // Brand-new Role session created mid-sync -> setPiSession pre-seeds cursor at (0, 0)
      expect(ledger.roles.setPiSession("role_m4_race", "904")).toBe("904");
      ledger.runs.open("u_m4_first", "user", "first turn", { piSessionId: "904", roleId: "role_m4_race" });
      const m4Attr = ledger.telemetry.resolveRunAttribution(ledger.runs.get("u_m4_first")!);
      ledger.runs.settle("u_m4_first", { status: "done", text: "ok" });
      // Sync #1: global total already includes session 904's 600 tokens, but 904 was not in Sync #1's sessionEntries!
      ledger.budget.observeSessions({ costUsd: 0.016, tokens: 1600 }, [{ piSessionId: "1", total: { costUsd: 0.01, tokens: 1000 } }], nowMs + 10);
      // Sync #2: session 904 now appears in sessionEntries while globalTokenDelta === 0 -> MUST still attribute all 600 tokens!
      ledger.budget.observeSessions(
        { costUsd: 0.016, tokens: 1600 },
        [
          { piSessionId: "1", total: { costUsd: 0.01, tokens: 1000 } },
          {
            piSessionId: "904",
            total: { costUsd: 0.006, tokens: 600 },
            attribution: m4Attr,
          },
        ],
        nowMs + 20,
      );
      expect(ledger.telemetry.roleTokensToday("role_m4_race", nowMs + 20)).toBe(600);
    });
    await waitRunsSettled();
    await waitWhileOutboundPending();
    const roleFeed = await b.getJson<{ messages: Array<{ text?: string }> }>("roles/role_capped/messages");
    expect(roleFeed.data.messages.some((m) => (m.text ?? "").includes("DirectChatStillWorks"))).toBe(true);
  });

  it("Stage 4: outbound webhook roleFilterJson partitions deliveries cleanly by roleId", async () => {
    const b = await browser();
    await b.post("roles", {
      id: "req-s4-wh-a",
      action: "upsert",
      roleId: "role_alpha",
      slug: "alpha",
      name: "Alpha",
      soulText: "Alpha role.",
      scopeMode: "all_repos",
      allowedToolPreset: "observer",
    });
    await b.post("roles", {
      id: "req-s4-wh-b",
      action: "upsert",
      roleId: "role_beta",
      slug: "beta",
      name: "Beta",
      soulText: "Beta role.",
      scopeMode: "all_repos",
      allowedToolPreset: "observer",
    });

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const store = (instance as unknown as { outboundWebhooks: { upsert: (i: Record<string, unknown>) => unknown } }).outboundWebhooks;
      const notif = (instance as unknown as { notificationsSvc: { setOutboundWebhookCaptureForTest: (v: boolean) => void } }).notificationsSvc;
      notif.setOutboundWebhookCaptureForTest(true);
      expect(
        store.upsert({
          id: "wh_all",
          kind: "generic",
          url: "https://hooks.example.com/all",
          events: ["*"],
          roleFilter: null,
          enabled: true,
        }),
      ).toMatchObject({ ok: true, view: { roleFilter: null } });
      expect(
        store.upsert({
          id: "wh_alpha",
          kind: "generic",
          url: "https://hooks.example.com/alpha",
          events: ["*"],
          roleFilter: ["role_alpha"],
          enabled: true,
        }),
      ).toMatchObject({ ok: true, view: { roleFilter: ["role_alpha"] } });
      expect(
        store.upsert({
          id: "wh_beta",
          kind: "generic",
          url: "https://hooks.example.com/beta",
          events: ["*"],
          roleFilter: ["role_beta"],
          enabled: true,
        }),
      ).toMatchObject({ ok: true, view: { roleFilter: ["role_beta"] } });

      await instance.enqueueOutbound({ kind: "text", to: "ou_owner", text: "From Alpha", roleId: "role_alpha", surfaceScope: "role", urgency: "push" });
      await instance.enqueueOutbound({ kind: "text", to: "ou_owner", text: "From Beta", roleId: "role_beta", surfaceScope: "role", urgency: "push" });
      await instance.enqueueOutbound({ kind: "text", to: "ou_owner", text: "From Home", roleId: null, surfaceScope: "both", urgency: "push" });
    });
    await waitWhileOutboundPending();

    const delivered = await runInDurableObject(ownerStub(), (instance: Steward) =>
      (instance as unknown as {
        notificationsSvc: { recordedOutboundWebhooksForTest: () => Array<{ url: string; body: string }> };
      }).notificationsSvc.recordedOutboundWebhooksForTest(),
    );

    const byUrl = (url: string) =>
      delivered
        .filter((d) => d.url === url)
        .map((d) => JSON.parse(d.body) as { text: string; roleId: string | null });

    expect(byUrl("https://hooks.example.com/all").map((p) => p.text).sort()).toEqual(["From Alpha", "From Beta", "From Home"]);
    expect(byUrl("https://hooks.example.com/alpha")).toEqual([expect.objectContaining({ text: "From Alpha", roleId: "role_alpha" })]);
    expect(byUrl("https://hooks.example.com/beta")).toEqual([expect.objectContaining({ text: "From Beta", roleId: "role_beta" })]);

    // BS2: invalid roleFilter types return 400; malformed roleFilterJson in SQL fails closed!
    const apiKey = env.SERVER_KEY!;
    expect(
      (
        await SELF.fetch(`${BASE}/api/outbound-webhooks`, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ id: "wh-bad-1", kind: "generic", url: "https://hooks.example.com/bad", roleFilter: "role_alpha" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await SELF.fetch(`${BASE}/api/outbound-webhooks`, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ id: "wh-bad-2", kind: "generic", url: "https://hooks.example.com/bad2", roleFilter: [123] }),
        })
      ).status,
    ).toBe(400);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown[] }).sql.bind(instance);
      const hooks = (instance as unknown as { outboundWebhooks: { listEnabledForEvent: (e: string, r?: string | null) => Array<{ id: string }> } }).outboundWebhooks;
      sql`UPDATE sh_outbound_webhook SET roleFilterJson = '{corrupt' WHERE id = 'wh_alpha'`;
      expect(hooks.listEnabledForEvent("message", "role_alpha").some((h) => h.id === "wh_alpha")).toBe(false);
      expect(hooks.listEnabledForEvent("message", null).some((h) => h.id === "wh_alpha")).toBe(false);
    });
  });
});
