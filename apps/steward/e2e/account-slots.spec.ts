import { rejectNativeDialogs, respondToModal } from "./modal.ts";
// ADR-0014 Stage 4: End-to-end Chromium Playwright verification for Named Local Agent Account Slots
// (Machines modal slot onboarding, Codex device-code prerequisite/URL/code card, async
// `account_status` completion flipping slot badge to ready, Claude Code local CLI hint without
// remote `login_start`, disable/remove confirmation, Control Plane Profile account binding, and
// real connector `start_worker` dispatch carrying `args.account` with zero outbox persistence).
import { test, expect, chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import WebSocket from "ws";
import type { AccountOpArgs, AgentAccountSummary } from "@isaac2ingrid/protocol";
import { startBrowserTestServer, type BrowserTestServer } from "./server-fixture.ts";

let browser: Browser;
let context: BrowserContext;
let page: Page;
let server: BrowserTestServer;
let blockedBrowserRequests: string[] = [];
let accountGetRequests: string[] = [];

const FULL_CAPS = {
  steer: true,
  followUp: true,
  interrupt: true,
  resume: true,
  history: true,
  images: true,
  structuredReport: true,
  readonly: true,
};

test.beforeAll(async () => {
  browser = await chromium.launch({
    headless: true,
    args: process.platform === "darwin" ? ["--single-process", "--no-zygote", "--no-sandbox"] : [],
  });
  context = await browser.newContext();
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === server?.baseUrl) {
      if (route.request().method() === "GET" && /^\/app\/api\/machines\/[^/]+\/accounts$/.test(url.pathname)) {
        accountGetRequests.push(url.pathname);
      }
      return route.continue();
    }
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
  rejectNativeDialogs(page);
});

test.afterAll(async () => {
  await browser?.close().catch(() => {});
});

test.beforeEach(async () => {
  blockedBrowserRequests = [];
  accountGetRequests = [];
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
  args: {
    workerId: string;
    threadId: string;
    repoId: string;
    agent?: string;
    account?: string;
    mode?: string;
    prompt: string;
  };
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

async function pairAccountSlotsConnector(srv: BrowserTestServer, inPlaceHandoff = false) {
  const { code } = await srv.steward.createPairing();
  const paired = await srv.steward.pair(code, "Slots Box");
  if (!paired.ok) throw new Error("Fixture pairing failed");

  const accounts: AgentAccountSummary[] = [
    { agent: "codex", slot: "default", managed: false, enabled: true, needsSignIn: false, priority: 0, authStatus: "ready" },
    { agent: "claude-code", slot: "default", managed: false, enabled: true, needsSignIn: false, priority: 0, authStatus: "unauthenticated" },
  ];
  const ops: AccountOpArgs[] = [];
  const cmds: StartWorkerCmdFrame[] = [];
  const seqs = new Map<string, number>();
  let loginSeq = 0;

  const wsUrl = `${srv.baseUrl.replace("http:", "ws:")}/agents/steward/owner?role=connector`;
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${paired.token}` } });

  const snapshotAccounts = (): AgentAccountSummary[] => accounts.map((a) => ({ ...a }));
  const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify(frame));
  const replyOk = (re: string, data: Record<string, unknown>) =>
    send({ t: "account_op_result", re, ok: true, data: { ...data, accounts: snapshotAccounts() } });
  const replyErr = (re: string, code: string, message?: string) =>
    send({ t: "account_op_result", re, ok: false, code, ...(message ? { message } : {}) });

  await new Promise<void>((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (frame.t === "welcome") resolve();
      if (frame.t === "cmd" && frame.kind === "start_worker") {
        cmds.push(frame as unknown as StartWorkerCmdFrame);
        return;
      }
      if (frame.t !== "account_op") return;
      const id = String(frame.id);
      const op = frame.op as AccountOpArgs;
      ops.push(op);

      if (op.action === "upsert") {
        const idx = accounts.findIndex((a) => a.agent === op.agent && a.slot === op.slot);
        let created = false;
        let target: AgentAccountSummary;
        if (idx === -1) {
          created = true;
          target = { agent: op.agent, slot: op.slot, managed: true, enabled: op.enabled ?? true, needsSignIn: true, priority: op.priority ?? 100, authStatus: "unauthenticated" };
          accounts.push(target);
        } else {
          if (op.agent === "claude-code" && op.slot === "work" && op.enabled === false && !op.force) {
            return replyErr(id, "slot_in_use", "1 parked worker on claude-code:work; pass --force");
          }
          target = { ...accounts[idx]!, ...(op.enabled !== undefined ? { enabled: op.enabled } : {}), ...(op.priority !== undefined ? { priority: op.priority } : {}) };
          accounts[idx] = target;
        }
        return replyOk(id, { action: "upsert", created, account: { ...target }, ...(created ? { autoSelectionNotice: true } : {}) });
      }
      if (op.action === "login_start") {
        const target = accounts.find((a) => a.agent === op.agent && a.slot === op.slot);
        if (!target) return replyErr(id, "not_found");
        target.loginActive = true;
        return replyOk(id, {
          action: "login_start",
          loginId: `login-e2e-${++loginSeq}`,
          verificationUrl: "https://auth.openai.com/codex/device",
          userCode: "ABCD-12345",
          expiresAt: Date.now() + 15 * 60_000,
        });
      }
      if (op.action === "login_cancel") {
        const target = accounts.find((a) => a.agent === op.agent && a.slot === op.slot);
        if (target) delete target.loginActive;
        return replyOk(id, { action: "login_cancel", cancelled: true });
      }
      if (op.action === "remove") {
        const idx = accounts.findIndex((a) => a.agent === op.agent && a.slot === op.slot);
        if (idx === -1) return replyErr(id, "not_found");
        accounts.splice(idx, 1);
        return replyOk(id, { action: "remove", removed: true });
      }
    });
    ws.on("open", () => {
      ws.send(JSON.stringify({
        t: "hello",
        id: "hello-account-slots-e2e",
        protocol: { min: 1, max: 1 },
        deviceId: paired.deviceId,
        bootId: "boot-account-slots-e2e",
        connEpoch: 1,
        capabilities: { accountOps: true, inPlaceHandoff },
        connector: { version: "1.0.0-e2e", os: "test", arch: "x64", node: "v24" },
        machine: { name: "Slots Box", memTotalMB: 16384, memFreeMB: 8192 },
        agents: [
          { kind: "codex", version: "0.170.0", authStatus: "ready", capabilities: FULL_CAPS },
          { kind: "claude-code", version: "1.0.0", authStatus: "unauthenticated", capabilities: FULL_CAPS },
        ],
        accounts: snapshotAccounts(),
        repos: [
          { repoId: "repo-core", name: "core", path: "/srv/core", defaultBranch: "main", remote: "git@github.com:acme/core.git" },
        ],
        workers: [],
        pendingAcks: [],
        limits: { maxWorkers: 4, running: 0 },
      }));
    });
  });

  const emitEvent = (workerId: string, type: string, fields: Record<string, unknown>) => {
    const seq = (seqs.get(workerId) ?? 0) + 1;
    seqs.set(workerId, seq);
    ws.send(JSON.stringify({ t: "events", id: `evt-${workerId}-${seq}`, batch: [{ workerId, seq, ts: Date.now(), type, ...fields }] }));
  };

  return {
    deviceId: paired.deviceId,
    ops,
    completeCodexLogin(slot: string, loginId: string) {
      const target = accounts.find((a) => a.agent === "codex" && a.slot === slot);
      if (!target) throw new Error(`Slot codex:${slot} not found`);
      target.needsSignIn = false;
      target.authStatus = "ready";
      delete target.loginActive;
      ws.send(JSON.stringify({
        t: "account_status",
        loginId,
        agent: "codex",
        slot,
        status: "completed",
        accounts: snapshotAccounts(),
      }));
    },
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

test.describe("ADR-0014 Stage 4: Local Agent Account Slots browser E2E", () => {
  test("onboards Codex slot via device code, settles via account_status, guides Claude local login, toggles/removes slot, binds Profile, and dispatches with args.account", async () => {
    const connector = await pairAccountSlotsConnector(server);
    try {
      await signInToWorkspace(page, server);
      const dialog = page.locator("#dialog");

      const samples: string[] = [];
      page.on("request", req => { if (req.url().includes("/machine-stats?")) samples.push(req.url()); });
      // 1. Open Machines modal and verify existing default slots render.
      await page.locator('#threads-panel [data-action="machines"]').click();
      await expect(dialog).toBeVisible();
      const acctSection = dialog.locator(`[data-machine-accounts="${connector.deviceId}"]`);
      await expect(dialog.locator(".fleet-card.machine-card")).toHaveCount(1);
      await dialog.locator('[data-disclosure^="accounts:"] > summary').click();
      await expect(acctSection).toBeVisible();
      await expect(acctSection.locator('[data-slot-agent="codex"][data-slot-name="default"]'))
        .toHaveAttribute("data-slot-status", "ready");

      // 2. Add Codex slot `plus-b`: prereq hint is shown BEFORE clicking add; chains upsert -> login_start.
      const codexInput = acctSection.locator(`#acct-new-${connector.deviceId}-codex`);
      await expect(codexInput).toBeHidden();
      await acctSection.locator('[data-add-account="codex"]').click();
      await expect(codexInput).toBeVisible();
      await expect(acctSection.locator(".acct-prereq-hint").first()).toBeVisible();
      await codexInput.fill("plus-b");
      await acctSection.locator(`button[data-action="account-add"][data-machine="${connector.deviceId}"][data-agent="codex"]`).click();

      const pendingCard = acctSection.locator('.acct-login-card.is-pending[data-login-id="login-e2e-1"]');
      await expect(pendingCard).toBeVisible();
      await expect(pendingCard.locator('a[href="https://auth.openai.com/codex/device"][rel="noopener noreferrer"]')).toBeVisible();
      await expect(pendingCard.locator("code.acct-login-code-value")).toHaveText("ABCD-12345");
      await expect(pendingCard.locator(".dialog-hint").first()).toBeVisible();
      await expect(pendingCard.locator('button[data-action="account-login-cancel"]')).toBeVisible();

      const plusBadge = acctSection.locator('[data-slot-agent="codex"][data-slot-name="plus-b"]');
      await expect(plusBadge).toHaveAttribute("data-slot-status", "needsSignIn");

      // Account ops are online-only RPCs and must never land in the durable outbox.
      const outboxCount = server.db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number };
      expect(outboxCount.n).toBe(0);

      // 3. Emit async `account_status` (completed) from Connector -> badge & login card settle via WS push (0 HTTP polls).
      connector.completeCodexLogin("plus-b", "login-e2e-1");
      await expect(plusBadge).toHaveAttribute("data-slot-status", "ready", { timeout: 5_000 });
      await expect(acctSection.locator(".acct-login-card.is-ok")).toBeVisible();
      expect(accountGetRequests).toEqual([]);

      // 4. Add Claude Code slot `work`: never starts remote login, renders copyable local CLI hint.
      const claudeInput = acctSection.locator(`#acct-new-${connector.deviceId}-claude-code`);
      await acctSection.locator('[data-add-account="claude-code"]').click();
      await claudeInput.fill("work");
      await acctSection.locator(`button[data-action="account-add"][data-machine="${connector.deviceId}"][data-agent="claude-code"]`).click();

      const claudeWorkRow = acctSection.locator(`[data-slot-row="${connector.deviceId}:claude-code:work"]`);
      await expect(claudeWorkRow).toBeVisible();
      await expect(claudeWorkRow.locator(".acct-local-hint code.pairing-command")).toHaveText("otto account login claude-code work");
      expect(connector.ops.filter((o) => o.agent === "claude-code").map((o) => o.action)).toEqual(["upsert"]);

      // 5. Disable `claude-code:work` -> hits `409 slot_in_use`, escalates to force-disable confirm,
      //    then confirm sends `force: true` and succeeds; afterwards remove via two-step confirmation.
      await claudeWorkRow.locator('button[data-action="account-toggle"]').click();
      await expect(claudeWorkRow.locator('button[data-action="account-disable-yes"]')).toBeVisible();
      await claudeWorkRow.locator('button[data-action="account-disable-yes"]').click();
      await expect(acctSection.locator('[data-slot-agent="claude-code"][data-slot-name="work"]'))
        .toHaveAttribute("data-slot-status", "disabled");
      expect(connector.ops.some((o) => o.action === "upsert" && o.agent === "claude-code" && o.slot === "work" && o.enabled === false && o.force === true)).toBe(true);

      await claudeWorkRow.locator('button[data-action="account-remove-ask"]').click();
      await claudeWorkRow.locator('button[data-action="account-remove-yes"]').click();
      await expect(claudeWorkRow).toHaveCount(0);

      const directory = dialog.locator('[data-action="directory-open"]');
      await page.route("**/directories/browse", route => route.fulfill({ json: {
        path: "/home/test", home: "/home/test", directories: Array.from({length: 48}, (_, n) =>
          ({ name: "folder-" + n, path: "/home/test/folder-" + n })),
      } }));
      await directory.click();
      await expect(dialog.locator(".directory-entry")).toHaveCount(48);
      const header = dialog.locator(".dialog-header");
      const y = (await header.boundingBox())!.y;
      await dialog.locator(".directory-entry").last().scrollIntoViewIfNeeded();
      expect((await header.boundingBox())!.y).toBe(y);
      expect(await dialog.evaluate(el => el.scrollTop)).toBe(0);
      await page.keyboard.press("Escape");
      await expect(directory).toBeFocused();
      await expect(acctSection).toBeVisible();
      expect(samples).toHaveLength(0);
      await page.route("**/machine-stats?*", route => route.fulfill({ status: 503 }));
      await dialog.locator('[data-focus^="sample:"]').click();
      await expect(dialog.locator(".resource-report .dialog-error")).toBeVisible();
      expect(samples).toHaveLength(1);
      await dialog.locator('button[data-action="close-dialog"]').click();
      await expect(dialog).toBeHidden();
      // Opening Machines, adding slots, Codex device-code login, async settlement, disable & remove emit 0 GET /accounts polls.
      expect(accountGetRequests).toEqual([]);

      // 6. Open Control Plane -> Profiles tab -> create Codex profile bound to `plus-b`.
      await page.locator('#threads-panel [data-action="control-plane"]').click();
      await expect(dialog).toBeVisible();
      // Inspect the deletion gate using a read-only audit fixture.
      await page.route("**/worktrees/audit?*", route => route.fulfill({ json: {
        repos: [], totals: { managedCount: 1, safeReclaimableCount: 0, orphanedCount: 0, prunableCount: 0,
          dirtyCount: 1, staleUnmergedCount: 1, managedDiskBytes: 200, safeReclaimableBytes: 0 },
        staleDays: 7, items: [{ itemKey: "risk", managedByOtto: true, selectable: true, cleanupTarget: { id: "risk" },
          category: "stale_unmerged", dirty: true, modifiedCount: 3, untrackedCount: 2, unmerged: true, ahead: 5,
          path: "/home/test/.otto/worktrees/risk", branch: "fix-branch", baseBranch: "main", repoName: "core" }],
      } }));
      await dialog.locator("#cp-tab-worktrees").click();
      await dialog.locator(".wt-item-check input").check();
      await dialog.locator(".wt-review-risk-btn").click();
      const risk = dialog.getByRole("alertdialog");
      await expect(risk.locator(".wt-path-code")).toHaveText("/home/test/.otto/worktrees/risk");
      for (const value of ["fix-branch", "3 modified", "2 untracked", "5 commit(s) ahead of main", "permanent deletion"]) {
        await expect(risk).toContainText(value);
      }
      await expect(risk.locator(".wt-danger-solid")).toBeDisabled();
      await risk.getByRole("checkbox").check();
      await expect(risk.locator(".wt-danger-solid")).toBeEnabled();
      await risk.locator(".cp-mini-btn").click();
      await dialog.locator("#cp-tab-profiles").click();
      await dialog.locator(".cp-toolbar .cp-primary-btn").click();

      await dialog.locator('input[data-focus="cp-prof-id"]').fill("codex-plus-b");
      await dialog.locator('input[data-focus="cp-prof-label"]').fill("Codex Plus B");
      const agentSelect = dialog.locator("form.cp-create-form select").filter({
        has: page.locator('option[value="codex"]'),
      });
      await agentSelect.selectOption("codex");
      const accountSelect = dialog.locator('select[data-focus="cp-prof-account"]');
      await expect(accountSelect.locator('option[value="plus-b"]')).toHaveCount(1);
      await accountSelect.selectOption("plus-b");
      await dialog.locator('textarea[data-focus="cp-prof-notes"]').fill("Use Codex Plus B subscription for isolated audit tasks.");
      await dialog.locator('form.cp-create-form button[type="submit"]').click();

      const profileCard = dialog.locator(".cp-card", { hasText: "codex-plus-b" });
      await expect(profileCard).toBeVisible();
      await expect(profileCard).toContainText("codex@plus-b");

      await dialog.locator('button[data-action="close-dialog"]').click();
      await expect(dialog).toBeHidden();

      // 7. Dispatch a readonly worker via the new profile and verify connector receives `args.account === "plus-b"`.
      await server.scriptModel(
        fauxAssistantMessage(
          [fauxToolCall("start_worker", {
            prompt: "Inspect core with Codex plus-b slot",
            repoRef: "core",
            newTitle: "Codex plus-b audit",
            mode: "readonly",
            profile: "codex-plus-b",
            basis: "user_explicit",
          })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Dispatched readonly audit on codex@plus-b.")]),
        fauxAssistantMessage([fauxText("Audit completed.")]),
      );

      await page.locator("#message-input").fill("Run a quick readonly audit on core using codex-plus-b.");
      await page.locator("#send-button").click();

      const cmd = await connector.waitForCmdCount(1);
      expect(cmd.args.repoId).toBe("repo-core");
      expect(cmd.args.agent).toBe("codex");
      expect(cmd.args.account).toBe("plus-b");

      // 8. Complete worker and verify the Thread view surfaces the `plus-b` slot attribution.
      connector.completeReadonlyWorker(cmd, "Verified on plus-b.");
      await page.goto(`${server.baseUrl}/app/threads/${cmd.args.threadId}`);
      await expect(page.locator("#workspace")).toBeVisible();
      await expect(page.locator("#workspace")).toContainText("plus-b");
    } finally {
      connector.close();
    }
  });
});

for (const mobile of [false, true]) {
  const mode = mobile ? "mobile" : "desktop";
  test("Thread inspector keeps automatic work compact across live updates on " + mode, async ({}, info) => {
    const connector = await pairAccountSlotsConnector(server, true);
    const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 };
    const session = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
    try {
      await session.route("**/*", route => new URL(route.request().url()).origin === server.baseUrl
        ? route.continue() : route.abort("blockedbyclient"));
      await session.addInitScript(() => {
        localStorage.setItem("otto.setup.securitySkipped", "true");
        localStorage.setItem("pip.locale", "zh");
      });
      const view = await session.newPage();
      rejectNativeDialogs(view);
      const ledger = server.ledger;
      const { threadId } = ledger.threads.create({ title: "检查登录流程", goal: "确认登录后能恢复上次会话" });
      const upstream = ledger.threads.create({ title: "更新接口文档", goal: "" });
      ledger.workers.register({ workerId: "w_inspect", threadId, deviceId: connector.deviceId,
        mode: "readonly", repoId: "repo-core", agent: "claude-code" });
      server.db.prepare("UPDATE sh_worker SET state='idle', sessionId='s_inspect', lastOutcome='unreported', lastObservedModel=? WHERE workerId='w_inspect'")
        .run(JSON.stringify({ id: "sonnet", source: "init", observedAt: Date.now() - 864000000 }));
      ledger.recomputeThreadState(threadId);
      ledger.timeline.add(threadId, "note", "登录验证已结束，等待汇报。", null);
      await signInToWorkspace(view, server);
      await view.goto(server.baseUrl + "/app/threads/" + threadId);
      await expect(view.locator("#connection")).toHaveAttribute("data-state", "live");
      const panel = view.locator("#context-panel");
      if (mobile) {
        await view.locator(".detail-toggle:visible").tap();
        await expect(panel).toHaveAttribute("role", "dialog");
      }
      const more = panel.locator(".inspector-more");
      const handoff = panel.locator(".worker-handoff-disclosure");
      const card = panel.locator(".worker-card");
      const checkLayout = async () => {
        expect(await panel.evaluate(el => ({
          width: innerWidth, height: innerHeight,
          overflow: el.scrollWidth > el.clientWidth || document.documentElement.scrollWidth > innerWidth,
          small: [...el.querySelectorAll("button, summary, select, input:not([type=checkbox]), a")]
            .filter(node => node.getClientRects().length && node.getBoundingClientRect().height <
              (node.matches("select") && innerWidth > 1180 && !matchMedia("(pointer: coarse)").matches ? 34 : 44))
            .map(node => node.outerHTML.slice(0, 80)),
        }))).toEqual({ ...viewport, overflow: false, small: [] });
      };
      await expect(panel.locator(".inspector-section > .section-title")).toHaveText([/最近动态/, /执行与产出/]);
      await expect(panel.locator(".thread-deps-section, .auto-handoff-history, .auto-handoff-list")).toHaveCount(0);
      await expect(panel.locator('[data-action="stop-thread-workers"], [data-action="cancel-thread-orchestration"]')).toHaveCount(0);
      await expect(more).toHaveJSProperty("open", false);
      await expect(more.locator(".thread-dep-form")).toBeHidden();
      await expect(more.locator(".handoff-quota")).toBeHidden();
      await expect(handoff).toHaveJSProperty("open", false);
      await expect(handoff.locator(".worker-handoff-controls")).toBeHidden();
      await expect(card).toContainText("未提交正式汇报");
      await expect(card).toContainText("sonnet");
      await expect(card).not.toContainText(/unreported|init|请求模型|分支/);
      await expect(panel.locator(".inspector-more .primary, .worker-handoff-disclosure .primary")).toHaveCount(0);
      await checkLayout();
      await expect(more.locator(":scope > summary")).toBeInViewport({ ratio: 1 });
      await view.screenshot({ path: info.outputPath(mode + "-overview.png") });
      await handoff.locator("summary").click();
      await more.locator(":scope > summary").click();
      await expect(more.locator(".handoff-quota")).toHaveText(/24H 跨引擎额度：剩余 \d+\/\d+/);
      ledger.timeline.add(threadId, "note", "完成状态同步", null);
      await expect(panel.locator(".activity-item").first()).toContainText("完成状态同步");
      await expect(more.locator(".thread-dep-form")).toBeVisible();
      await expect(handoff.locator(".worker-handoff-controls")).toBeVisible();
      await checkLayout();
      const choices = more.locator(".thread-dep-form select");
      await expect(choices).toHaveCount(2);
      await expect(choices.first().locator("option:checked")).toHaveText("选择上游事项");
      for (const choice of await choices.all()) {
        await expect(choice).toHaveCSS("appearance", "none");
        await expect(choice).toHaveCSS("font-size", mobile ? "16px" : "13px");
        const height = (await choice.boundingBox())!.height;
        if (mobile) expect(height).toBeGreaterThanOrEqual(44);
        else expect(height).toBeLessThanOrEqual(36);
      }
      await more.locator(".thread-dep-form").evaluate(el => el.scrollIntoView({ block: "center" }));
      await view.screenshot({ path: info.outputPath(mode + "-actions.png") });
      const requests: string[] = [];
      view.on("request", request => {
        if (request.url().endsWith("/w_inspect/handoff")) requests.push(request.method());
      });
      await handoff.locator('[data-action="handoff-worker"]').click();
      await expect(view.locator('#confirm-dialog [data-response="cancel"]')).toBeFocused();
      await view.screenshot({ path: info.outputPath(mode + "-confirm.png"), animations: "disabled" });
      await respondToModal(view, "cancel", "w_inspect");
      await handoff.locator("input").fill("继续检查");
      await more.locator(".council-form > summary").click();
      const topic = more.getByPlaceholder("议题", { exact: true });
      await topic.fill("复核权限");
      const select = more.locator('select[data-focus^="dep-up:"]');
      await select.selectOption(upstream.threadId);
      await more.locator(":scope > summary").click();
      await handoff.locator("summary").click();
      ledger.timeline.add(threadId, "dispatch", "自动接力完成", {
        auto: true, handoffReason: "engine_handoff", fromAgent: "codex", agent: "claude-code", tier: "B",
      });
      const history = panel.locator(".auto-handoff-history");
      await expect(history).toContainText("codex → claude-code");
      await expect(history.locator(".section-title")).toHaveText("自动接力记录");
      await expect(history.locator(".handoff-quota")).toContainText("24H 跨引擎额度");
      await expect(more.locator(".handoff-quota")).toHaveCount(0);
      await expect(handoff.locator("input")).toBeVisible();
      await expect(handoff.locator("input")).toHaveValue("继续检查");
      await expect(topic).toBeVisible();
      await expect(topic).toHaveValue("复核权限");
      await expect(select).toHaveValue(upstream.threadId);
      await checkLayout();
      await history.scrollIntoViewIfNeeded();
      for (const label of [".section-title", ".handoff-quota"]) {
        expect(await history.locator(label).evaluate(el => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return new Set([...range.getClientRects()].map(rect => rect.top)).size;
        })).toBe(1);
      }
      await view.screenshot({ path: info.outputPath(mode + "-history.png") });
      expect(requests).toEqual([]);
      if (!mobile) {
        const rotate = more.locator('[data-action="rotate-thread-session"]');
        await expect(rotate).toContainText("Gen 1");
        await rotate.click();
        await expect(rotate).toContainText("Gen 2");
        await more.locator('[data-action="archive-thread"]').click();
        await expect.poll(() => ledger.threads.get(threadId)?.archived).toBe(true);
      }
      if (mobile) {
        await view.keyboard.press("Escape");
        await expect(panel).toBeHidden();
      }
    } finally {
      connector.close();
      await session.close();
    }
  });
}
