// ADR-0011 Stage 4: End-to-end Chromium Playwright verification for sessionless multi-repo
// Projects, `?project=<slug>` workspace lens, prioritized repo picker, deterministic Thread
// dependency unlocking (`report_done` -> `#slug`-badged `depready:` card -> `Start now` write
// Worker dispatch), Control Plane DAG two-step confirmation, and 7-day project spend roll-up.
import { test, expect, chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { writeFile } from "node:fs/promises";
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

test.afterEach(async ({}, testInfo) => {
  try {
    if (process.env.OTTO_VERIFY_EVIDENCE === "1" && server && !page.isClosed()) {
      const screenshot = testInfo.outputPath("final-ui.png");
      await page.screenshot({ path: screenshot });
      await testInfo.attach("final-ui", { path: screenshot, contentType: "image/png" });
      const response = await context.request.get(`${server.baseUrl}/app/api/workspace`);
      expect(response.ok()).toBe(true);
      const statePath = testInfo.outputPath("workspace-state.json");
      await writeFile(statePath, `${JSON.stringify({ title: testInfo.title, ...(await response.json()) }, null, 2)}\n`);
      await testInfo.attach("workspace-state", { path: statePath, contentType: "application/json" });
    }
  } finally {
    await page.goto("about:blank").catch(() => {});
    if (server) await server.close();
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

async function pairThreeRepoConnector(srv: BrowserTestServer) {
  const { code } = await srv.steward.createPairing();
  const paired = await srv.steward.pair(code, "Auth V2 Builder");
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
        t: "hello", id: "hello-projects-e2e", protocol: { min: 1, max: 1 },
        deviceId: paired.deviceId, bootId: "boot-projects-e2e", connEpoch: 1,
        connector: { version: "1.0.0-e2e", os: "test", arch: "x64", node: "v24" },
        machine: { name: "Auth V2 Builder", memTotalMB: 32768, memFreeMB: 16384 },
        agents: [{ kind: "pi", version: "1.0.0-e2e", capabilities: {} }, { kind: "codex", version: "1.0.0-e2e", capabilities: {} }],
        repos: [
          { repoId: "repo-a-docs", name: "a-docs", path: "/srv/a-docs", defaultBranch: "main", remote: "git@github.com:acme/a-docs.git" },
          { repoId: "repo-m-api", name: "m-api", path: "/srv/m-api", defaultBranch: "main", remote: "git@github.com:acme/m-api.git" },
          { repoId: "repo-z-web", name: "z-web", path: "/srv/z-web", defaultBranch: "main", remote: "git@github.com:acme/z-web.git" },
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
    completeWriteWorker(cmd: StartWorkerCmdFrame, opts: { branch: string; summary: string; inputTokens: number; outputTokens: number; costUsd: number }) {
      const { workerId, repoId } = cmd.args;
      ws.send(JSON.stringify({ t: "cmd_ack", re: cmd.id, status: "accepted" }));
      ws.send(JSON.stringify({ t: "cmd_result", re: cmd.id, ok: true, data: { sessionId: workerId, branch: opts.branch, cwd: `/srv/${repoId}` } }));
      emitEvent(workerId, "started", { sessionId: workerId, cwd: `/srv/${repoId}`, branch: opts.branch });
      emitEvent(workerId, "report", {
        status: "done", summary: opts.summary,
        git: { branch: opts.branch, base: "main", commit: "2222bbbb", ahead: 2, dirty: 0, filesChanged: 3, insertions: 48, deletions: 6, pushed: true },
      });
      emitEvent(workerId, "settled", {
        outcome: "reported",
        usage: { tokens: { input: opts.inputTokens, output: opts.outputTokens }, cost: opts.costUsd },
      });
    },
    close() { ws.close(); },
  };
}

test.describe("ADR-0011 Stage 4: Projects & Thread dependencies browser E2E", () => {
  test("creates #auth-v2, guards spec edits with expectedUpdatedAt, prioritizes repos under ?project= lens, unlocks depready card on upstream write done, dispatches downstream Start now, and rolls up 7d spend", async () => {
    const connector = await pairThreeRepoConnector(server);
    try {
      await signInToWorkspace(page, server);
      const dialog = page.locator("#dialog");

      // 1. Control Plane -> Projects tab: create #auth-v2 linked to m-api & z-web (excluding a-docs).
      await page.locator('#threads-panel [data-action="control-plane"]').click();
      await page.locator("#cp-tab-projects").click();
      await expect(dialog.locator(".cp-projects-root")).toBeVisible();
      await dialog.locator('button[data-focus="cp-projects-new"]').click();
      await dialog.locator('input[data-focus="proj-ed-name"]').fill("Auth V2 Rollout");
      await dialog.locator('input[data-focus="proj-ed-slug"]').fill("auth-v2");
      await dialog.locator('input[data-focus="proj-ed-goal"]').fill("Ship token signer API before switching web client");
      await dialog.locator('input[data-focus="proj-ed-repo:repo-m-api"]').check();
      await dialog.locator('input[data-focus="proj-ed-repo:repo-z-web"]').check();
      await dialog.locator('textarea[data-focus="proj-ed-spec"]').fill("## V1 Spec\nKeep legacy session cookies valid.");
      await dialog.locator('.cp-projects-root form.cp-create-form button[type="submit"]').click();

      const projectCard = dialog.locator(".cp-projects-root .cp-card", { hasText: "#auth-v2" });
      await expect(projectCard).toContainText("m-api, z-web");

      // 2. expectedUpdatedAt spec editing: verify stale conflict reload, then save V2 shared spec.
      await projectCard.locator('button[data-focus^="cp-proj-spec:"]').click();
      const specForm = dialog.locator("form.cp-spec-editor");
      await expect(specForm).toBeVisible();

      const wsSnap1 = await (await context.request.get(`${server.baseUrl}/app/api/workspace`)).json();
      const projectId = wsSnap1.projects.find((p: { slug: string }) => p.slug === "auth-v2").projectId as string;
      const cpBefore = await (await context.request.get(`${server.baseUrl}/app/api/projects`)).json();
      const currentUpdatedAt = cpBefore.projects.find((p: { projectId: string }) => p.projectId === projectId).updatedAt as number;

      const concurrentRes = await context.request.post(`${server.baseUrl}/app/api/projects`, {
        headers: { "x-csrf-token": wsSnap1.csrf, origin: server.baseUrl },
        data: { id: "e2e-concurrent-spec-1", action: "set_spec", projectId, specText: "## Concurrent Spec", expectedUpdatedAt: currentUpdatedAt },
      });
      expect(concurrentRes.status()).toBe(200);

      const specTextarea = specForm.locator(`textarea[data-focus="proj-spec-textarea:${projectId}"]`);
      await specTextarea.fill("## Stale Draft");
      await specForm.locator(`button[data-focus="proj-spec-save:${projectId}"]`).click();
      await expect(specForm.locator('[role="alert"]')).toContainText("updated elsewhere");
      await expect(specTextarea).toHaveValue("## Stale Draft");
      await expect(specForm.locator(`button[data-focus="proj-spec-save:${projectId}"]`)).toBeDisabled();
      await specForm.locator('button[type="button"]').click();
      await projectCard.locator('button[data-focus^="cp-proj-spec:"]').click();
      await expect(specTextarea).toHaveValue("## Concurrent Spec");

      const finalSpec = "## V2 Shared Contract\n1. m-api exposes Ed25519 JWKS.\n2. z-web switches login after API settles.";
      await specTextarea.fill(finalSpec);
      await specForm.locator(`button[data-focus="proj-spec-save:${projectId}"]`).click();
      await expect(specForm).toBeHidden();
      await expect(projectCard.locator("pre.cp-project-spec-preview")).toContainText("m-api exposes Ed25519 JWKS.");

      // 3. Filter in workspace -> activates ?project=auth-v2 lens & read-only spec banner.
      await projectCard.locator(`button[data-focus="cp-proj-lens:${projectId}"]`).click();
      await expect(dialog).toBeHidden();
      await expect(page).toHaveURL(/\/app\?project=auth-v2$/);

      const projBanner = page.locator("#project-banner");
      const lens = page.locator("#sidebar-projects select");
      await expect(lens).toHaveValue("auth-v2");
      await lens.selectOption("");
      await expect(page).toHaveURL(/\/app$/);
      await lens.selectOption("auth-v2");
      await expect(page).toHaveURL(/\/app\?project=auth-v2$/);
      await page.locator("#context-strip > summary").click();
      await expect(projBanner).toBeVisible();
      await expect(projBanner).toContainText("#auth-v2");
      await expect(projBanner).toContainText("Auth V2 Rollout");
      await projBanner.locator(`summary[data-focus="project-spec-toggle:${projectId}"]`).click();
      await expect(projBanner.locator("pre.project-spec-pre")).toHaveText(finalSpec);

      // 4. New Thread modal auto-prefills #auth-v2 and prioritizes m-api & z-web before a-docs.
      await page.locator('#scope-banner button[data-action="new"]').click();
      await expect(dialog.locator("#subtopic-project-select")).toHaveValue(projectId);
      const repoOptionValues = await dialog
        .locator("#subtopic-repo-select option")
        .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
      expect(repoOptionValues).toEqual(["", "repo-m-api", "repo-z-web", "repo-a-docs"]);

      await dialog.locator("#subtopic-title-input").fill("Stage A API");
      await dialog.locator("#subtopic-goal-input").fill("Publish Ed25519 token signer endpoints");
      await dialog.locator("#subtopic-repo-select").selectOption("repo-m-api");
      await dialog.locator('form.subtopic-form button[type="submit"]').click();
      await expect(dialog).toBeHidden();
      await expect(page).toHaveURL(/\/app\/threads\/[^?]+\?project=auth-v2$/);
      const stageAId = /\/app\/threads\/([^?]+)/.exec(page.url())![1]!;

      await page.locator('#threads-panel button[data-action="new"]').click();
      await expect(dialog.locator("#subtopic-project-select")).toHaveValue(projectId);
      await dialog.locator("#subtopic-title-input").fill("Stage B Web");
      await dialog.locator("#subtopic-goal-input").fill("Adopt Ed25519 token verification in web login");
      // Leave Stage B Web unpinned so Slice 1 requires explicit repo choice from Project (#auth-v2: m-api, z-web).
      await expect(dialog.locator("#subtopic-repo-select")).toHaveValue("");
      await dialog.locator('form.subtopic-form button[type="submit"]').click();
      await expect(dialog).toBeHidden();
      await expect(page.locator("#conversation-title")).toHaveText("Stage B Web");
      const stageBId = /\/app\/threads\/([^?]+)/.exec(page.url())![1]!;

      // 5. Stage B Web right-rail details: add report_done edge on Stage A API -> blocked pill, reload durability & DAG two-step confirm.
      const depsSection = page.locator("#context-panel .thread-deps-section");
      const more = page.locator("#context-panel .inspector-more");
      await expect(depsSection).toHaveCount(0);
      await expect(more.locator(".thread-dep-form")).toBeHidden();
      await more.locator(":scope > summary").click();
      await more.locator(`select[data-focus="dep-up:${stageBId}"]`).selectOption(stageAId);
      await expect(more.locator(`select[data-focus="dep-cond:${stageBId}"]`)).toHaveValue("report_done");
      await more.locator(`button[data-focus="dep-submit:${stageBId}"]`).click();

      const stageBRow = page.locator("#thread-list .thread-item", { hasText: "Stage B Web" });
      await expect(depsSection.locator(".section-title .dep-status-pill.is-blocked")).toHaveText("blocked");
      await expect(stageBRow.locator(".dep-status-pill.is-blocked")).toHaveText("blocked");
      await page.locator("#context-strip > summary").click();
      await expect(projBanner).toBeVisible();
      await expect(projBanner).toContainText("blocked 1");

      await page.reload();
      await expect(page.locator("#workspace")).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/app/threads/${stageBId}\\?project=auth-v2$`));
      await page.locator("#context-strip > summary").click();
      await expect(projBanner).toBeVisible();
      await expect(page.locator("#project-banner")).toContainText("blocked 1");
      await expect(stageBRow.locator(".dep-status-pill.is-blocked")).toHaveText("blocked");

      await more.locator(":scope > summary").click();
      await page.locator(`#context-panel button[data-focus="dep-cp:${stageBId}"]`).click();
      const dagSection = dialog.locator('[data-project-section="dag"]');
      await expect(dagSection.locator('select[data-focus="cp-dag-down"]')).toHaveValue(stageBId);
      await dagSection.locator("form.cp-create-form button", { hasText: "Cancel" }).click();
      await expect(dagSection.locator('select[data-focus="cp-dag-down"]')).toBeHidden();

      const dagRow = dagSection.locator("tbody tr", { hasText: "Stage B Web" });
      await expect(dagRow).toContainText("Stage A API");
      await dagRow.locator('button[data-focus^="cp-dag-sat:"]').click();
      const confirmBtn = dagRow.locator('button[data-focus^="cp-dag-confirm:"]');
      await expect(confirmBtn).toHaveText("Confirm satisfy");
      await dagRow.locator("button", { hasText: "Cancel" }).click();
      await expect(confirmBtn).toBeHidden();

      await dagRow.locator('button[data-focus^="cp-dag-rem:"]').click();
      await expect(confirmBtn).toHaveText("Confirm remove");
      await dagRow.locator("button", { hasText: "Cancel" }).click();
      await expect(dagRow.locator(".dep-status-pill.is-blocked")).toHaveText("blocking");

      await dialog.locator('button[data-action="close-dialog"]').click();
      await expect(dialog).toBeHidden();

      // 6. Upstream start_worker(write) reports done -> unlocks #auth-v2-badged depready card.
      await server.scriptModel(
        fauxAssistantMessage(
          [fauxToolCall("start_worker", {
            prompt: "Implement Ed25519 token signer endpoints in m-api", repoRef: "m-api",
            threadId: stageAId, mode: "write", basis: "user_explicit",
            routing: { confidence: "high", reason: "active Stage A API thread" },
          })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Dispatched write worker on m-api for Stage A API.")]),
        fauxAssistantMessage([fauxText("Stage A API finished and reported done.")]),
        fauxAssistantMessage([fauxText("Stage B Web write worker finished cleanly.")]),
      );

      await page.locator("#thread-list .thread-item", { hasText: "Stage A API" }).click();
      await expect(page.locator("#conversation-title")).toHaveText("Stage A API");
      await page.locator("#message-input").fill("Ship the Ed25519 token signer endpoints in m-api.");
      await page.locator("#send-button").click();

      const upstreamCmd = await connector.waitForCmdCount(1);
      expect(upstreamCmd.args).toMatchObject({ threadId: stageAId, repoId: "repo-m-api", mode: "write" });
      const stop = page.locator('#context-panel .inspector-outputs [data-action="stop-thread-workers"]');
      await expect(stop).toBeVisible();
      await expect(more).toHaveJSProperty("open", false);
      connector.completeWriteWorker(upstreamCmd, {
        branch: "otto/stage-a-api", summary: "Published Ed25519 token signer and JWKS route",
        inputTokens: 1200, outputTokens: 300, costUsd: 0.02,
      });

      await expect(stageBRow.locator(".dep-status-pill.is-ready")).toHaveText("ready");
      await expect(projBanner).toContainText("blocked 0");
      await expect(projBanner).toContainText("ready 1");
      await expect(stop).toHaveCount(0);
      await stageBRow.click();
      await expect(page.locator("#context-panel .inspector-waiting + .activity-timeline")).toBeVisible();
      await expect(page.locator("#context-panel .inspector-waiting")).toContainText("Stage A API");
      await expect(more).toHaveJSProperty("open", false);

      await page.locator("#context-strip > summary").click();
      await page.locator('#scope-banner button[data-action="all"]').click();
      await expect(page).toHaveURL(/\/app\?project=auth-v2$/);

      // Slice 3 Project home shows Stage B Web under "Ready to confirm & start" (choose from 2 candidate repos).
      await page.locator("#context-strip > summary").click();
      await expect(projBanner).toBeVisible();
      await expect(projBanner.locator('[data-project-group="ready"]')).toContainText("Stage B Web");
      await expect(projBanner.locator('[data-project-group="ready"]')).toContainText("Choose target repository (2)");

      const startNowBtn = page.locator('#feed button[data-action="depready:start"]');
      await expect(startNowBtn).toBeVisible();
      await expect(startNowBtn).toHaveText("Select repository & start");
      await expect(startNowBtn).toBeDisabled();
      const readyMsg = page.locator("#feed article.message", {
        has: page.locator('button[data-action="depready:start"]'),
      });
      await expect(readyMsg.locator(".card-kind .project-slug-pill")).toHaveText("#auth-v2");
      await expect(readyMsg.locator(".thread-reference")).toContainText("Stage B Web");
      await expect(readyMsg.locator(".card")).toContainText("Stage A API");

      // 7. Slice 1: Owner explicitly chooses z-web -> button shows "Start in z-web" -> dispatches ONLY to repo-z-web.
      await readyMsg.locator('select[data-focus^="depready-repo:"]').selectOption("repo-z-web");
      await expect(startNowBtn).toHaveText("Start in z-web");
      await expect(startNowBtn).toBeEnabled();
      // A write dispatch requires the native confirmation in addition to repository selection.
      const confirmation = page.waitForEvent("dialog").then(async dialog => {
        const prompt = { type: dialog.type(), message: dialog.message() };
        await dialog.accept();
        return prompt;
      });
      await startNowBtn.click();
      expect(await confirmation).toMatchObject({ type: "confirm", message: expect.stringContaining("Start in z-web") });
      const downstreamCmd = await connector.waitForCmdCount(2);
      expect(downstreamCmd.args).toMatchObject({ threadId: stageBId, repoId: "repo-z-web", mode: "write" });
      expect(downstreamCmd.args.prompt).toContain("Published Ed25519 token signer and JWKS route");
      await expect(startNowBtn).toHaveCount(0);

      // Already-started ready Thread leaves "Ready to confirm & start", moves to "Running now", and shows "No to-dos in this project".
      await expect(projBanner.locator('[data-project-group="ready"]')).toHaveCount(0);
      await expect(projBanner.locator('[data-project-group="running"]')).toContainText("Stage B Web");
      await expect(projBanner).toContainText("No to-dos in this project");

      connector.completeWriteWorker(downstreamCmd, {
        branch: "otto/stage-b-web", summary: "Switched z-web login verification to Ed25519 JWKS",
        inputTokens: 800, outputTokens: 200, costUsd: 0.01,
      });

      await expect.poll(async () => {
        const cp = await (await context.request.get(`${server.baseUrl}/app/api/projects`)).json();
        return cp.projects.find((p: { projectId: string }) => p.projectId === projectId)?.spend7d?.workerTokens ?? 0;
      }).toBe(2500);

      const cpAfter = await (await context.request.get(`${server.baseUrl}/app/api/projects`)).json();
      const projAfter = cpAfter.projects.find((p: { projectId: string }) => p.projectId === projectId);
      expect(projAfter.spend7d).toMatchObject({ workerTokens: 2500, workerReportedCostUsd: 0.03 });
      expect(projAfter.spend7d.stewardTokens).toBeGreaterThan(0);

      await page.locator('#threads-panel [data-action="control-plane"]').click();
      await page.locator("#cp-tab-projects").click();
      await expect(dialog.locator(".cp-projects-root .cp-card", { hasText: "#auth-v2" })).toContainText("Agents 2.5k ($0.03)");
    } finally {
      connector.close();
    }
  });

  test("surfaces PR/MR observer states & Follow-until-merged recovery without Watch on GitLab, and isolates Project empty state from All to-dos (2)", async () => {
    const connector = await pairThreeRepoConnector(server);
    try {
      await signInToWorkspace(page, server);
      const ws0 = await (await context.request.get(`${server.baseUrl}/app/api/workspace`)).json();
      const csrfHeaders = { "x-csrf-token": ws0.csrf as string, origin: server.baseUrl };

      // Configure GitLab platform webhook secret only (delivery to target repo remains unconfirmed).
      server.ledger.inboundSources.upsert("gitlab", "sealed-gitlab-e2e-platform-secret");

      const mkProj = async (slug: string, name: string, repoIds: string[]) =>
        ((await (await context.request.post(`${server.baseUrl}/app/api/projects`, {
          headers: csrfHeaders,
          data: { id: `e2e-p-${slug}`, action: "upsert", slug, name, repoIds },
        })).json()) as { project: { projectId: string } }).project.projectId;
      const projA = await mkProj("proj-a", "Project A", ["repo-m-api"]);
      const projB = await mkProj("proj-b", "Project B", ["repo-z-web"]);

      const mkThread = async (key: string, title: string, projectId: string | null, pinnedRepoId: string | null) =>
        ((await (await context.request.post(`${server.baseUrl}/app/api/threads`, {
          headers: csrfHeaders,
          data: { id: `e2e-t-${key}`, title, goal: title, projectId, pinnedRepoId },
        })).json()) as { thread: { id: string } }).thread.id;

      const tAUp = await mkThread("a-up", "A Upstream", projA, "repo-m-api");
      const tAStarted = await mkThread("a-started", "A Started Ready", projA, "repo-m-api");
      const tAPrWait = await mkThread("a-pr", "A PR Consumer", projA, "repo-m-api");
      const tBUp = await mkThread("b-up", "B Upstream", projB, "repo-z-web");
      const tBReady = await mkThread("b-ready", "B Ready Task", projB, "repo-z-web");
      const tUnUp = await mkThread("u-up", "Unassigned Up", null, "repo-a-docs");
      const tUnReady = await mkThread("u-ready", "Unassigned Ready", null, "repo-a-docs");

      const addDep = async (key: string, threadId: string, dependsOnThreadId: string, satisfyOn: string, prUrl?: string) =>
        ((await (await context.request.post(`${server.baseUrl}/app/api/thread-deps`, {
          headers: csrfHeaders,
          data: { id: `e2e-d-${key}`, action: "add", threadId, dependsOnThreadId, satisfyOn, ...(prUrl ? { prUrl } : {}) },
        })).json()) as { edge: { edgeId: string } }).edge.edgeId;

      const eAStarted = await addDep("a1", tAStarted, tAUp, "report_done");
      const eGh = await addDep("gh", tAPrWait, tAUp, "pr_merged", "https://github.com/acme/m-api/pull/55");
      const eGl = await addDep("gl", tAPrWait, tAStarted, "pr_merged", "https://gitlab.com/acme/platform/core/-/merge_requests/12");
      const eB = await addDep("b1", tBReady, tBUp, "report_done");
      const eUn = await addDep("u1", tUnReady, tUnUp, "report_done");

      for (const [k, eid] of [["sa", eAStarted], ["sb", eB], ["su", eUn]] as const) {
        await context.request.post(`${server.baseUrl}/app/api/thread-deps`, {
          headers: csrfHeaders,
          data: { id: `e2e-sat-${k}`, action: "satisfy_manual", edgeId: eid },
        });
      }
      await expect.poll(async () => {
        const wsReady = await (await context.request.get(`${server.baseUrl}/app/api/workspace`)).json();
        return (wsReady.attention as Array<{ id: string }>).length;
      }).toBe(3);
      // Start Project A's ready card so A has a `depStatus=ready` Thread that is already started.
      const startARes = await context.request.post(`${server.baseUrl}/app/api/actions`, {
        headers: csrfHeaders,
        data: { id: "e2e-act-a-start", cardId: `depready:${tAStarted}:${eAStarted}`, action: "depready:start", repoId: "repo-m-api", targetMode: "pinned" },
      });
      expect(startARes.status()).toBe(202);
      const cmdA = await connector.waitForCmdCount(1);
      expect(cmdA.args).toMatchObject({ threadId: tAStarted, repoId: "repo-m-api", mode: "write" });

      // Inspect `A PR Consumer` dependencies: GitHub PR shows "Follow until merged"; GitLab MR shows unconfirmed Webhook & NO Watch button.
      await page.goto(`${server.baseUrl}/app/threads/${tAPrWait}?project=proj-a`);
      const ghBox = page.locator(`#context-panel [data-edge-observer="${eGh}"]`);
      const glBox = page.locator(`#context-panel [data-edge-observer="${eGl}"]`);
      await expect(ghBox).toContainText("No active observer");
      await expect(ghBox.locator(`button[data-focus="dep-obs-start-watch:${eGh}"]`)).toHaveText("Follow until merged");
      await expect(glBox).toContainText("platform configured, target repo delivery unconfirmed");
      await expect(glBox.locator(`button[data-focus^="dep-obs-start-watch:"]`)).toHaveCount(0);

      await ghBox.locator(`button[data-focus="dep-obs-start-watch:${eGh}"]`).click();
      await expect(ghBox).toContainText("Watch following to merge · not checked yet");
      await expect(page.locator("#context-panel .thread-deps-section .section-title .dep-status-pill.is-blocked")).toHaveText("blocked");

      // Now remove `tAPrWait`'s two PR edges so Project A has ZERO to-dos (while `tAStarted` remains `depStatus=ready` & running).
      for (const [k, eid] of [["rmgh", eGh], ["rmgl", eGl]] as const) {
        await context.request.post(`${server.baseUrl}/app/api/thread-deps`, {
          headers: csrfHeaders,
          data: { id: `e2e-${k}`, action: "remove", edgeId: eid },
        });
      }

      await page.goto(`${server.baseUrl}/app?project=proj-a`);
      await page.locator("#context-strip > summary").click();
      const projBanner = page.locator("#project-banner");
      await expect(projBanner).toContainText("No to-dos in this project");
      await expect(projBanner.locator('[data-project-group="ready"]')).toHaveCount(0);
      const allTodosBtn = projBanner.locator('button[data-focus="project-all-todos"]');
      await expect(allTodosBtn).toHaveText("All to-dos (2)");

      await allTodosBtn.click();
      await expect(page).toHaveURL(/\/app$/);
      await expect(page.locator("#context-panel")).toContainText("B Ready Task");
      await expect(page.locator("#context-panel")).toContainText("Unassigned Ready");
    } finally {
      connector.close();
    }
  });
});
