// ADR-0012 Stage 3: End-to-end Chromium Playwright verification for Managed Role Skills
// (Control Plane Managed Skills CRUD inside existing 9-tab Skills pane, Role skill binding +
// live index budget, skill_in_use delete guard, Role -> Worker deterministic prompt injection
// verified on the real connector start_worker command, and slug@sha7 timeline audit pill).
import { test, expect, chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import WebSocket from "ws";
import { startBrowserTestServer, type BrowserTestServer } from "./server-fixture.ts";

let browser: Browser;
let context: BrowserContext;
let page: Page;
let server: BrowserTestServer;
let blockedBrowserRequests: string[] = [];

test.beforeAll(async () => {
  browser = await chromium.launch({
    headless: true,
    args: process.platform === "darwin" ? ["--single-process", "--no-zygote", "--no-sandbox"] : [],
  });
  context = await browser.newContext();
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === server?.baseUrl) return route.continue();
    blockedBrowserRequests.push(`${url.origin}${url.pathname}`);
    await route.abort("blockedbyclient");
  });
  await context.addInitScript(() => {
    try {
      localStorage.setItem("otto.setup.securitySkipped", "true");
    } catch {
      // ignore
    }
  });
  page = await context.newPage();
});

test.afterAll(async () => {
  await browser?.close().catch(() => {});
});

test.beforeEach(async () => {
  blockedBrowserRequests = [];
  server = await startBrowserTestServer();
  await context.clearCookies();
});

test.afterEach(async () => {
  try {
    await page.goto("about:blank").catch(() => {});
    if (server) await server.close();
  } finally {
    expect(blockedBrowserRequests).toEqual([]);
  }
});

interface StartWorkerCmdFrame {
  id: string;
  kind: string;
  args: { workerId: string; threadId: string; repoId: string; mode?: string; prompt: string };
}

async function signInToWorkspace(p: Page, srv: BrowserTestServer): Promise<void> {
  await p.goto(`${srv.baseUrl}/`);
  await expect(p.locator("#password-form")).toBeVisible();
  await p.locator("#login-password").fill(srv.loginSecret);
  await p.locator("#password-signin").click();
  await expect(p).toHaveURL(/\/app$/);
  await expect(p.locator("#workspace")).toBeVisible();
  await expect(p.locator("#connection")).toHaveAttribute("data-state", "live");
}

async function pairCoreConnector(srv: BrowserTestServer) {
  const { code } = await srv.steward.createPairing();
  const paired = await srv.steward.pair(code, "Role Skills Box");
  if (!paired.ok) throw new Error("Fixture pairing failed");

  const cmds: StartWorkerCmdFrame[] = [];
  const seqs = new Map<string, number>();
  const wsUrl = `${srv.baseUrl.replace("http:", "ws:")}/agents/steward/owner?role=connector`;
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${paired.token}` } });

  await new Promise<void>((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (frame.t === "welcome") resolve();
      if (frame.t === "cmd" && frame.kind === "start_worker") cmds.push(frame as unknown as StartWorkerCmdFrame);
    });
    ws.on("open", () => {
      ws.send(JSON.stringify({
        t: "hello", id: "hello-role-skills-e2e", protocol: { min: 1, max: 1 },
        deviceId: paired.deviceId, bootId: "boot-role-skills-e2e", connEpoch: 1,
        connector: { version: "1.0.0-e2e", os: "test", arch: "x64", node: "v24" },
        machine: { name: "Role Skills Box", memTotalMB: 16384, memFreeMB: 8192 },
        agents: [{ kind: "pi", version: "1.0.0-e2e", capabilities: {} }],
        repos: [
          { repoId: "repo-core", name: "core", path: "/srv/core", defaultBranch: "main", remote: "git@github.com:acme/core.git" },
        ],
        workers: [], pendingAcks: [], limits: { maxWorkers: 4, running: 0 },
      }));
    });
  });

  const emitEvent = (workerId: string, type: string, fields: Record<string, unknown>) => {
    const seq = (seqs.get(workerId) ?? 0) + 1;
    seqs.set(workerId, seq);
    ws.send(JSON.stringify({ t: "events", id: `evt-${workerId}-${seq}`, batch: [{ workerId, seq, ts: Date.now(), type, ...fields }] }));
  };

  return {
    async waitForCmdCount(count: number): Promise<StartWorkerCmdFrame> {
      await expect.poll(() => cmds.length).toBeGreaterThanOrEqual(count);
      return cmds[count - 1]!;
    },
    completeReadonlyWorker(cmd: StartWorkerCmdFrame, summary: string) {
      const { workerId, repoId } = cmd.args;
      ws.send(JSON.stringify({ t: "cmd_ack", re: cmd.id, status: "accepted" }));
      ws.send(JSON.stringify({ t: "cmd_result", re: cmd.id, ok: true, data: { sessionId: workerId, branch: "main", cwd: `/srv/${repoId}` } }));
      emitEvent(workerId, "started", { sessionId: workerId, cwd: `/srv/${repoId}`, branch: "main" });
      emitEvent(workerId, "report", { status: "done", summary, answer: summary });
      emitEvent(workerId, "settled", {
        outcome: "reported",
        usage: { tokens: { input: 200, output: 100 }, cost: 0.001 },
      });
    },
    close() { ws.close(); },
  };
}

test.describe("ADR-0012 Stage 3: Managed Role Skills browser E2E", () => {
  test("creates managed skill, binds to Role with always_worker, guards in-use deletion, injects skill markdown into real connector start_worker prompt, and shows slug@sha7 badge", async () => {
    const connector = await pairCoreConnector(server);
    try {
      await signInToWorkspace(page, server);
      const dialog = page.locator("#dialog");

      // 1. Open Control Plane -> Skills tab; verify all tabs including Recipes and Managed Skills pane renders.
      await page.locator('#threads-panel [data-action="control-plane"]').click();
      const tabs = dialog.locator(".cp-tabs button");
      await expect(tabs).toHaveCount(10);
      expect(await tabs.evaluateAll(buttons => buttons.map(b => b.id))).toEqual(
        ["memory", "roles", "projects", "profiles", "recipes", "schedules", "telemetry", "skills", "worktrees", "ops"]
          .map(tab => "cp-tab-" + tab),
      );
      await dialog.locator("#cp-tab-skills").click();
      const managedSection = dialog.locator('[data-managed-skills-section="1"]');
      await expect(managedSection).toBeVisible();

      // 2. Create a Managed Role Skill `e2e-audit`.
      await managedSection.locator('button[data-focus="ms-new-btn"]').click();
      await managedSection.locator('input[data-focus="ms-slug"]').fill("e2e-audit");
      await managedSection.locator('input[data-focus="ms-name"]').fill("E2E Security Audit");
      await managedSection.locator('input[data-focus="ms-desc"]').fill("Check auth boundaries and CSRF guards.");
      await managedSection.locator('textarea[data-focus="ms-body"]').fill("# Audit Checklist\n- E2E_SKILL_BODY_TOKEN: verify authz on every endpoint.\n");
      await managedSection.locator('button[data-focus="ms-save"]').click();

      const skillCard = managedSection.locator('article[data-managed-skill-slug="e2e-audit"]');
      await expect(skillCard).toBeVisible();
      const pillText = (await skillCard.locator("code.skill-sha-pill").textContent())?.trim() ?? "";
      expect(pillText).toMatch(/^e2e-audit@[0-9a-f]{7}$/);

      // 3. Switch to Roles tab -> create Role `role_e2e_sk` and bind `e2e-audit` as `always_worker`.
      await dialog.locator("#cp-tab-roles").click();
      await expect(dialog.locator(".cp-roles-root")).toBeVisible();
      await dialog.locator('button[data-focus="cp-roles-new"]').click();
      await dialog.locator('input[data-focus="role-ed-id"]').fill("role_e2e_sk");
      await dialog.locator('input[data-focus="role-ed-slug"]').fill("e2e-sk");
      await dialog.locator('input[data-focus="role-ed-name"]').fill("Security Reviewer");
      await dialog.locator('textarea[data-focus="role-ed-charter"]').fill("Audit incoming changes for security invariants.");

      const bindRow = dialog.locator('[data-bind-skill-slug="e2e-audit"]');
      await expect(bindRow).toBeVisible();
      await bindRow.locator('input[type="checkbox"]').check();
      await bindRow.locator("select").selectOption("always_worker");
      await expect(dialog.locator('[data-role-skills-binder="1"]')).toContainText("/ 800");
      await dialog.locator('button[data-focus="role-ed-save"]').click();

      await expect(dialog.locator(".cp-roles-root .cp-card", { hasText: "@e2e-sk" })).toBeVisible();

      // 4. Switch back to Skills tab: verify bound role badge and `skill_in_use` guard on delete.
      await dialog.locator("#cp-tab-skills").click();
      await expect(skillCard).toContainText("@e2e-sk");
      await skillCard.locator('button[data-focus^="ms-del:"]').click();
      await skillCard.locator('button[data-focus^="ms-del-confirm:"]').click();
      await expect(managedSection.locator('[role="alert"]')).toContainText("@e2e-sk");

      // 5. Close dialog and open `@e2e-sk` Role view from sidebar.
      await dialog.locator('button[data-action="close-dialog"]').click();
      await expect(dialog).toBeHidden();
      await page.locator("#sidebar-roles summary").click();
      await page.locator('a[data-nav-role="role_e2e_sk"]').click();
      await expect(page).toHaveURL(/\/app\/roles\/role_e2e_sk$/);

      // 6. Script Role to dispatch a readonly Worker; verify real connector start_worker prompt receives skill markdown.
      await server.scriptModel(
        fauxAssistantMessage(
          [fauxToolCall("start_worker", {
            prompt: "Inspect core auth handlers for missing guards",
            repoRef: "core",
            newTitle: "Core auth audit",
            mode: "readonly",
            basis: "user_explicit",
          })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Started readonly audit worker on core.")]),
        fauxAssistantMessage([fauxText("Audit completed cleanly.")]),
      );

      await page.locator("#message-input").fill("Audit core auth handlers now.");
      await page.locator("#send-button").click();

      const cmd = await connector.waitForCmdCount(1);
      expect(cmd.args.repoId).toBe("repo-core");
      expect(cmd.args.prompt).toContain("E2E_SKILL_BODY_TOKEN");
      expect(cmd.args.prompt).toContain(`[MANAGED_ROLE_SKILL slug=e2e-audit name="E2E Security Audit" sha256=${pillText.split("@")[1]}`);

      // 7. Complete the worker and navigate to the created Thread -> assert slug@sha7 pill renders in timeline.
      connector.completeReadonlyWorker(cmd, "All auth handlers verified.");
      await page.goto(`${server.baseUrl}/app/threads/${cmd.args.threadId}`);
      await expect(page.locator("#workspace")).toBeVisible();
      const dispatch = page.locator("#context-panel .activity-item").filter({
        has: page.locator("code.skill-sha-pill", { hasText: pillText }),
      }).first();
      await expect(dispatch).toBeAttached();
      if (!(await dispatch.isVisible())) await page.locator("#context-panel .activity-history > summary").click();
      await dispatch.locator("summary").click();
      await expect(dispatch.locator("code.skill-sha-pill", { hasText: pillText }).first()).toBeVisible();
    } finally {
      connector.close();
    }
  });
});
