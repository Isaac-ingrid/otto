// ADR-0013 Stage 4: End-to-end Chromium Playwright verification for Bounded Role Fan-out
// (Role editor autoFanout + maxConcurrentWorkers + Steward/Worker token display, heterogeneous
// readonly committee -> Thread Fan-out Command Card & severity-grouped Findings Board ->
// one-click Draft build plan (`draftOnly` zero write commands) -> launch_plan approval card
// squad table -> Approve dispatches N real write `start_worker` commands to connector; plus
// mid-flight Stop fan-out cancellation).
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

interface CmdFrame {
  id: string;
  kind: string;
  args: Record<string, unknown>;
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

async function pairFanoutConnector(srv: BrowserTestServer) {
  const { code } = await srv.steward.createPairing();
  const paired = await srv.steward.pair(code, "Fanout Box");
  if (!paired.ok) throw new Error("Fixture pairing failed");

  const startCmds: CmdFrame[] = [];
  const interruptCmds: CmdFrame[] = [];
  const seqs = new Map<string, number>();
  const wsUrl = `${srv.baseUrl.replace("http:", "ws:")}/agents/steward/owner?role=connector`;
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${paired.token}` } });

  await new Promise<void>((resolve, reject) => {
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (frame.t === "welcome") resolve();
      if (frame.t === "cmd" && frame.kind === "start_worker") startCmds.push(frame as unknown as CmdFrame);
      if (frame.t === "cmd" && frame.kind === "interrupt") interruptCmds.push(frame as unknown as CmdFrame);
    });
    ws.on("open", () => {
      ws.send(JSON.stringify({
        t: "hello", id: "hello-fanout-e2e", protocol: { min: 1, max: 1 },
        deviceId: paired.deviceId, bootId: "boot-fanout-e2e", connEpoch: 1,
        connector: { version: "1.0.0-e2e", os: "test", arch: "x64", node: "v24" },
        machine: { name: "Fanout Box", memTotalMB: 32768, memFreeMB: 16384 },
        agents: [
          { kind: "pi", version: "1.0.0-e2e", capabilities: { readonly: true } },
          { kind: "codex", version: "1.0.0-e2e", capabilities: { readonly: true } },
        ],
        repos: [
          { repoId: "repo-core", name: "core", path: "/srv/core", defaultBranch: "main", remote: "git@github.com:acme/core.git" },
        ],
        workers: [], pendingAcks: [], limits: { maxWorkers: 6, running: 0 },
      }));
    });
  });

  const emitEvent = (workerId: string, type: string, fields: Record<string, unknown>) => {
    const seq = (seqs.get(workerId) ?? 0) + 1;
    seqs.set(workerId, seq);
    ws.send(JSON.stringify({ t: "events", id: `evt-${workerId}-${seq}`, batch: [{ workerId, seq, ts: Date.now(), type, ...fields }] }));
  };

  return {
    startCmds,
    interruptCmds,
    async waitForStartCount(count: number): Promise<CmdFrame[]> {
      await expect.poll(() => startCmds.length).toBeGreaterThanOrEqual(count);
      return startCmds;
    },
    startMember(cmd: CmdFrame) {
      const workerId = String(cmd.args.workerId);
      ws.send(JSON.stringify({ t: "cmd_ack", re: cmd.id, status: "accepted" }));
      ws.send(JSON.stringify({ t: "cmd_result", re: cmd.id, ok: true, data: { sessionId: workerId, branch: "main", cwd: "/srv/core" } }));
      emitEvent(workerId, "started", { sessionId: workerId, cwd: "/srv/core", branch: "main" });
    },
    finishMember(cmd: CmdFrame, summary: string, answer: string) {
      const workerId = String(cmd.args.workerId);
      emitEvent(workerId, "report", { status: "done", summary, answer });
      emitEvent(workerId, "settled", {
        outcome: "reported",
        usage: { tokens: { input: 300, output: 150 }, cost: 0.002 },
      });
    },
    close() { ws.close(); },
  };
}

test.describe("ADR-0013 Stage 4: Bounded Role Fan-out browser E2E", () => {
  test("runs committee -> Fan-out Command Card & Findings -> Draft build plan (0 write cmds) -> launch_plan approval dispatches 2 write start_worker cmds, and stops a second committee mid-flight", async () => {
    const connector = await pairFanoutConnector(server);
    try {
      await signInToWorkspace(page, server);
      const dialog = page.locator("#dialog");

      // 1. Control Plane -> Roles tab: configure Role with autoFanout + maxConcurrentWorkers = 4.
      await page.locator('#threads-panel [data-action="control-plane"]').click();
      await page.locator("#cp-tab-roles").click();
      await expect(dialog.locator(".cp-roles-root")).toBeVisible();
      await dialog.locator('button[data-focus="cp-roles-new"]').click();
      await dialog.locator('input[data-focus="role-ed-id"]').fill("role_fanout_e2e");
      await dialog.locator('input[data-focus="role-ed-slug"]').fill("fanout");
      await dialog.locator('input[data-focus="role-ed-name"]').fill("Fanout Architect");
      await dialog.locator('input[data-focus="role-ed-maxconc"]').fill("4");
      await dialog.locator('input[data-focus="role-ed-autofanout"]').check();
      await dialog.locator('textarea[data-focus="role-ed-charter"]').fill("Coordinate heterogeneous audits and bounded build plans.");
      await dialog.locator('button[data-focus="role-ed-save"]').click();

      const roleCard = dialog.locator(".cp-roles-root .cp-card", { hasText: "@fanout" });
      await expect(roleCard).toBeVisible();
      await expect(roleCard).toContainText("Steward");
      await expect(roleCard).toContainText("Worker");

      await dialog.locator('button[data-action="close-dialog"]').click();
      await expect(dialog).toBeHidden();

      // Bind an always_worker managed skill (V1) so Step 5 can verify UX-3 skill-drift diff + restamp in the browser.
      const stewardInternal = server.steward as unknown as {
        ledger: {
          roleSkills: {
            upsert: (input: Record<string, unknown>) => { skillId: string; sha256: string };
            setBindings: (roleId: string, bindings: Array<{ skillId: string; attachMode: string; priority: number }>) => void;
          };
        };
      };
      const ux3Skill = stewardInternal.ledger.roleSkills.upsert({
        slug: "e2e-ux3-guard",
        name: "E2E UX3 Guard",
        description: "Browser restamp guard",
        markdown: "# E2E Guard V1\nUX3_E2E_SKILL_V1\n",
      });
      stewardInternal.ledger.roleSkills.setBindings("role_fanout_e2e", [
        { skillId: ux3Skill.skillId, attachMode: "always_worker", priority: 10 },
      ]);

      // 2. Open @fanout Role view and launch a 2-member heterogeneous committee.
      await page.locator("#sidebar-roles summary").click();
      await page.locator('a[data-nav-role="role_fanout_e2e"]').click();
      await expect(page).toHaveURL(/\/app\/roles\/role_fanout_e2e$/);

      await server.scriptModel(
        fauxAssistantMessage(
          [fauxToolCall("spawn_committee", {
            topic: "Auth & Perf Dual Audit",
            prompt: "Audit core service for auth and perf issues.",
            repoRef: "core",
            newTitle: "Auth & Perf Audit",
            members: [
              { memberId: "sec", lens: "Audit CSRF and auth middleware." },
              { memberId: "perf", lens: "Audit SQL query indexes." },
            ],
            basis: "user_explicit",
          })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Started 2-member heterogeneous audit committee.")]),
        fauxAssistantMessage(
          [fauxToolCall("notify_user", { conclusion: "Committee audit synthesized.", tone: "info", urgency: "quiet" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Committee audit finished.")]),
      );

      await page.locator("#message-input").fill("Run a 2-member security & perf audit on core.");
      await page.locator("#send-button").click();

      await connector.waitForStartCount(2);
      const [mSec, mPerf] = connector.startCmds as [CmdFrame, CmdFrame];
      const auditThreadId = String(mSec.args.threadId);
      expect(mSec.args.mode).toBe("readonly");
      expect(mPerf.args.mode).toBe("readonly");

      // Complete both committee members with structured JSON findings.
      connector.startMember(mSec);
      connector.startMember(mPerf);
      connector.finishMember(
        mSec,
        "CSRF guard missing on fallback endpoint",
        '```json\n{"findings":[{"title":"Missing CSRF on fallback","severity":"blocker","detail":"E2E_FINDING_CSRF_TOKEN in api.ts:88"}]}\n```',
      );
      connector.finishMember(
        mPerf,
        "Unindexed thread lookup",
        '```json\n{"findings":[{"title":"Slow thread scan","severity":"high","detail":"Add index on sh_worker(threadId)"}]}\n```',
      );

      // 3. Navigate to Thread -> verify Fan-out Command Card, member rows, Findings Board, and Draft build plan button.
      await page.goto(`${server.baseUrl}/app/threads/${auditThreadId}`);
      await page.locator("#context-strip > summary").click();
      await expect(page.locator("#workspace")).toBeVisible();
      const commandCard = page.locator('[data-fanout-command-card="1"]');
      await expect(commandCard).toBeVisible();
      await expect(commandCard).toContainText("Auth & Perf Dual Audit");
      await expect(commandCard.locator('[data-fanout-member$=":sec"]')).toBeVisible();
      await expect(commandCard.locator('[data-fanout-member$=":perf"]')).toBeVisible();
      await expect(commandCard.locator('[data-finding-severity="blocker"]')).toContainText("Missing CSRF on fallback");
      await expect(commandCard.locator('[data-finding-severity="high"]')).toContainText("Slow thread scan");

      // Read committeeId and finding ref directly from the rendered DOM attributes!
      const committeeEl = commandCard.locator("[data-fanout-committee-id]").first();
      const committeeId = (await committeeEl.getAttribute("data-fanout-committee-id"))!;
      const blockerFindingRef = (await commandCard.locator('[data-finding-severity="blocker"] [data-finding-ref]').first().getAttribute("data-finding-ref"))!;
      expect(blockerFindingRef).toMatch(/^art_.*#0$/);

      // Wait for the asynchronous `committee_ready` wake turn to emit its notify_user message and settle
      // BEFORE scripting the next `draftOnly` model turn so it can never race against `scriptModel`.
      await page.goto(`${server.baseUrl}/app/roles/role_fanout_e2e`);
      await expect(page.locator("#feed")).toContainText("Committee audit synthesized.");
      await page.goto(`${server.baseUrl}/app/threads/${auditThreadId}`);
      await page.locator("#context-strip > summary").click();
      await expect(page.locator('[data-fanout-command-card="1"]')).toBeVisible();

      // 4. Script the draftOnly Role turn: attempts write start_worker (MUST BE BLOCKED) + drafts launch_plan suggestion!
      await server.scriptModel(
        fauxAssistantMessage(
          [
            fauxToolCall("start_worker", {
              prompt: "Unauthorized direct write during draftOnly",
              repoRef: "core",
              threadId: auditThreadId,
              mode: "write",
              basis: "user_explicit",
            }),
            fauxToolCall("suggest_role_action", {
              dedupeKey: `fanout-plan:${committeeId}`,
              severity: "urgent",
              title: "Fix CSRF & index findings",
              rationale: "Parallel disjoint remediation plan",
              threadId: auditThreadId,
              proposedAction: {
                kind: "launch_plan",
                topology: "split",
                repoRef: "core",
                threadId: auditThreadId,
                sourceCommitteeId: committeeId,
                legs: [
                  { legId: "fix-csrf", prompt: "Add CSRF guard on fallback", contract: { inScope: ["src/api/"] }, addressesFindings: [blockerFindingRef] },
                  { legId: "add-idx", prompt: "Add SQLite worker index", contract: { inScope: ["src/db/"] } },
                ],
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Drafted launch_plan suggestion for your approval.")]),
      );

      // Click Draft build plan -> wait for button to flip to View build suggestion, verifying ZERO write cmds were queued!
      await commandCard.locator(`button[data-focus="fanout-draft-plan:${committeeId}"]`).click();
      const viewPlanBtn = commandCard.locator(`button[data-focus="fanout-view-plan:${committeeId}"]`);
      await expect(viewPlanBtn).toBeVisible();
      expect(connector.startCmds).toHaveLength(2); // ZERO write commands dispatched!

      // The urgent channel summary must never expose approval before both legs are reviewed.
      await page.locator('#threads-panel [data-nav="activity"]').click();
      const preview = page.locator('.activity-pinned [data-decision^="roleurgent:"]');
      await expect(preview.getByRole("button")).toHaveText("Review & decide");
      await preview.getByRole("button").click();
      const decision = page.locator("#decision-dialog");
      await expect(decision.locator("[data-plan-leg-id]")).toHaveCount(2);
      await expect(decision).toContainText("Add CSRF guard on fallback");
      await expect(decision).toContainText("Add SQLite worker index");
      await expect(decision.getByRole("button", { name: "Approve & run" })).toBeEnabled();
      await page.keyboard.press("Escape");
      expect(connector.startCmds).toHaveLength(2);
      await page.goBack();
      await page.locator("#context-strip > summary").click();
      await expect(viewPlanBtn).toBeVisible();

      // 5. Click View build suggestion -> lands on Role view -> inspect squad table & approve -> verify 2 REAL write start_worker cmds!
      await viewPlanBtn.click();
      await page.locator("#context-strip > summary").click();
      await expect(page).toHaveURL(/\/app\/roles\/role_fanout_e2e$/);
      const planCard = page.locator('[data-launch-plan-card="1"]');
      await expect(planCard).toBeVisible();
      await expect(planCard.locator('tr[data-plan-leg-id="fix-csrf"]')).toContainText("src/api/");
      await expect(planCard.locator('tr[data-plan-leg-id="fix-csrf"]')).toContainText(blockerFindingRef);
      await expect(planCard.locator('tr[data-plan-leg-id="add-idx"]')).toContainText("src/db/");

      // 5a (UX-3): Edit bound managed skill to V2 -> card shows exact diff & disables Approve -> Re-confirm with latest (0 dispatch) -> Approve dispatches V2!
      const ux3SkillV2 = stewardInternal.ledger.roleSkills.upsert({
        skillId: ux3Skill.skillId,
        slug: "e2e-ux3-guard",
        name: "E2E UX3 Guard",
        description: "Browser restamp guard v2",
        markdown: "# E2E Guard V2\nUX3_E2E_SKILL_V2\n",
        expectedSha256: ux3Skill.sha256,
      });
      await page.reload();
      await page.locator("#context-strip > summary").click();
      await expect(planCard).toBeVisible();
      const changeBox = planCard.locator("[data-sug-changes]");
      await expect(changeBox).toBeVisible();
      await expect(changeBox).toContainText("e2e-ux3-guard");
      await expect(changeBox).toContainText(ux3Skill.sha256.slice(0, 7));
      await expect(changeBox).toContainText(ux3SkillV2.sha256.slice(0, 7));
      const acceptBtn = planCard.locator('button[data-focus^="sug-accept:"]');
      const restampBtn = planCard.locator('button[data-focus^="sug-restamp:"]');
      await expect(acceptBtn).toBeDisabled();
      await expect(restampBtn).toBeVisible();

      await restampBtn.click();
      await expect(changeBox).toBeHidden();
      await expect(acceptBtn).toBeEnabled();
      expect(connector.startCmds).toHaveLength(2); // Re-confirm NEVER dispatches!

      await acceptBtn.click();
      await connector.waitForStartCount(4);
      const writeCmds = connector.startCmds.slice(2);
      expect(writeCmds).toHaveLength(2);
      expect(writeCmds.every((c) => c.args.mode === "write" && c.args.repoId === "repo-core")).toBe(true);
      const csrfCmd = writeCmds.find((c) => String(c.args.prompt).includes("Add CSRF guard on fallback"))!;
      expect(String(csrfCmd.args.prompt)).toContain("[PEER_AGENT_HANDOFF]");
      expect(String(csrfCmd.args.prompt)).toContain("E2E_FINDING_CSRF_TOKEN");
      expect(String(csrfCmd.args.prompt)).toContain("UX3_E2E_SKILL_V2");
      expect(String(csrfCmd.args.prompt)).not.toContain("UX3_E2E_SKILL_V1");

      // 5b (UX-4): Write parallel group Stop asks for confirmation (dismiss keeps running; accept stops & interrupts).
      connector.startMember(writeCmds[0]!);
      connector.startMember(writeCmds[1]!);
      await page.goto(`${server.baseUrl}/app/threads/${auditThreadId}`);
      await page.locator("#context-strip > summary").click();
      const groupCard = page.locator("[data-fanout-group-id]").first();
      await expect(groupCard).toBeVisible();
      await expect(groupCard).toHaveAttribute("data-fanout-status", "running");
      const groupId = (await groupCard.getAttribute("data-fanout-group-id"))!;
      const groupStopBtn = groupCard.locator(`button[data-focus="fanout-stop:${groupId}"]`);

      let seenConfirmMsg = "";
      page.once("dialog", (d) => {
        seenConfirmMsg = d.message();
        void d.dismiss();
      });
      await groupStopBtn.click();
      expect(seenConfirmMsg).toMatch(/worktree/i);
      await expect(groupCard).toHaveAttribute("data-fanout-status", "running");
      expect(connector.interruptCmds).toHaveLength(0);

      page.once("dialog", (d) => {
        void d.accept();
      });
      await groupStopBtn.click();
      await expect(groupCard).toHaveAttribute("data-fanout-status", "cancelled");
      await expect.poll(() => connector.interruptCmds.length).toBeGreaterThanOrEqual(2);
      const interruptsAfterGroup = connector.interruptCmds.length;

      // 6. Start a second running committee and stop it mid-flight via one-click Stop (no confirm dialog for read-only)!
      const stopCmt = await (
        server.steward as unknown as {
          dispatcher: {
            spawnCommittee: (input: Record<string, unknown>) => Promise<
              { kind: "spawned"; committeeId: string; threadId: string } | { kind: "refused"; reason: string }
            >;
          };
        }
      ).dispatcher.spawnCommittee({
        topic: "Cancellable Audit",
        prompt: "Long running audit",
        repoRef: "core",
        newTitle: "Cancel Audit",
        members: [
          { memberId: "m1", lens: "Lens 1" },
          { memberId: "m2", lens: "Lens 2" },
        ],
        ownerRoleId: "role_fanout_e2e",
        fromRoleSession: true,
        provenance: "user:e2e-cancel",
        cmdId: "cmt-e2e-cancel-1",
      });
      expect(stopCmt.kind).toBe("spawned");
      if (stopCmt.kind !== "spawned") return;
      await connector.waitForStartCount(6);
      connector.startMember(connector.startCmds[4]!);
      connector.startMember(connector.startCmds[5]!);

      await page.goto(`${server.baseUrl}/app/threads/${stopCmt.threadId}`);
      await page.locator("#context-strip > summary").click();
      const stopCard = page.locator(`[data-fanout-committee-id="${stopCmt.committeeId}"]`);
      await expect(stopCard).toBeVisible();
      await expect(stopCard).toHaveAttribute("data-fanout-status", "running");

      await stopCard.locator(`button[data-focus="fanout-stop:${stopCmt.committeeId}"]`).click();
      await expect(stopCard).toHaveAttribute("data-fanout-status", "cancelled");
      await expect.poll(() => connector.interruptCmds.length).toBeGreaterThanOrEqual(interruptsAfterGroup + 2);
    } finally {
      connector.close();
    }
  });
});
