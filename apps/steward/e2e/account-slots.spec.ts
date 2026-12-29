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

async function pairAccountSlotsConnector(srv: BrowserTestServer) {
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
        capabilities: { accountOps: true },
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
