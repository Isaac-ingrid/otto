import { rejectNativeDialogs, respondToModal } from "./modal.ts";
import { expect, test } from "@playwright/test";
import { startBrowserTestServer } from "./server-fixture.ts";
test.use({ launchOptions: { args: [] } });

test.beforeEach(({ page }) => { rejectNativeDialogs(page); });

test("ADR-0026 Council Matrix keeps a minority warning visible and drafting locked until synthesis", async ({
  page,
}) => {
  const server = await startBrowserTestServer();
  try {
    const l = server.ledger;
    const role = l.roles.upsert({ slug: "audit", name: "Audit", soulText: "Check references" });
    const { threadId } = l.threads.create({ title: "Matrix", goal: "Decide", ownerRoleId: role.roleId });
    const members = ["a", "b"].map((memberId) => {
      const workerId = "w_" + memberId;
      l.workers.register({
        threadId,
        workerId,
        deviceId: "d",
        repoId: "repo",
        agent: "pi",
        mode: "readonly",
        workerRelation: "sibling",
      });
      return {
        workerId,
        memberId,
        repoId: "repo",
        agent: "pi",
        machineName: "box",
        lensSummary: "risk",
        identity: { requestedModel: null, account: "default", writeLineage: [], fallback: false },
      };
    });
    const c = l.committees.create({
      topic: "Matrix",
      threadId,
      members,
      memberWorkerIds: members.map((m) => m.workerId),
    });
    const id = c.committeeId;
    l.committees.council.start(
      id,
      {
        label: "Review",
        rounds: 2,
        strict: false,
        members: members.map((m) => ({ memberId: m.memberId, lens: "risk" })),
      },
      {
        schemaVersion: 1,
        questionDigest: "question",
        repositories: [{ repoId: "repo", baseSha: "a".repeat(40), dirtyPolicy: "reject" }],
      },
      members,
    );
    const sql = (server.steward as unknown as { sql: import("../src/ledger.ts").LedgerSql }).sql.bind(server.steward);
    sql`UPDATE sh_worker SET state='idle' WHERE workerId='w_a'`;
    sql`INSERT INTO sh_report(workerId,seq,threadId,status,summary,answer,receivedAt) VALUES('w_a',1,${threadId},'done','risk',
      ${JSON.stringify({ schemaVersion: 2, stance: "oppose", evidenceRefs: ["code.ts:10"], findings: [{ severity: "blocker", title: "Unsafe path", detail: "edge case" }] })},1)`;
    l.committees.council.settle(l.committees.get(id)!, "w_a");
    l.committees.council.settle(l.committees.get(id)!, "w_b", undefined, true);
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === server.baseUrl ? route.continue() : route.abort(),
    );
    await page.addInitScript(() => localStorage.setItem("otto.setup.securitySkipped", "true"));
    await page.goto(server.baseUrl + "/");
    await page.locator("#login-password").fill(server.loginSecret);
    await page.locator("#password-signin").click();
    await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");
    await page.goto(server.baseUrl + "/app/threads/" + threadId);
    await page.locator("#context-strip > summary").click();
    const matrix = page.locator(".council-matrix");
    await expect(matrix).toContainText("Incomparable");
    await expect(matrix).toContainText("Absent");
    await expect(matrix.locator(".council-warning")).toContainText("code.ts:10");
    const draft = page.locator('[data-focus^="fanout-draft-plan:"]');
    await expect(draft).toHaveCount(0);
    await matrix.getByRole("button", { name: "Finalize" }).click();
    await expect(draft).toBeVisible();
    await expect(matrix).toContainText("Degraded");
    expect(l.committees.get(id)?.phase).toBe("completed");
  } finally {
    await page.goto("about:blank").catch(() => {});
    await server.close();
  }
});

test("ADR-0026 role correction requires adoption and undo creates a new revision", async ({ page }) => {
  const server = await startBrowserTestServer();
  try {
    const l = server.ledger;
    const role = l.roles.upsert({ slug: "coach", name: "Coach", soulText: "Review carefully" });
    l.threads.create({title:"Coach review",goal:"Check",ownerRoleId:role.roleId});
    l.threads.create({title:"Unassigned",goal:"Check"});
    const body = "Compare alternatives";
    l.playbook.propose(role.roleId, { category: "workflow", body }, "user:test", body);
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === server.baseUrl ? route.continue() : route.abort(),
    );
    await page.addInitScript(() => localStorage.setItem("otto.setup.securitySkipped", "true"));
    await page.goto(server.baseUrl + "/");
    await page.locator("#login-password").fill(server.loginSecret);
    await page.locator("#password-signin").click();
    await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");
    await page.locator('#threads-panel [data-nav="activity"]').click();
    const activity=page.locator("#activity-view");
    await activity.locator('[data-filter="all"]').click();
    await expect(activity).toContainText("Unassigned");
    await activity.locator(".activity-filters select").selectOption(role.roleId);
    await expect(page).toHaveURL(/roleId=role_coach/);
    await page.reload();
    await expect(activity).toContainText("Coach review");
    await expect(activity).not.toContainText("Unassigned");
    await page.locator("#sidebar-roles summary").click();
    await page.locator('[data-nav-role="role_coach"]').first().click();
    const panel = page.locator("#context-panel .playbook");
    await expect(panel.locator("ins")).toHaveText(body);
    expect(l.playbook.active(role.roleId)).toHaveLength(0);
    await panel.getByRole("button", { name: "Adopt update" }).click();
    await expect(panel).toContainText("Adopted");
    expect(l.playbook.active(role.roleId)[0]?.approvedBy).toMatch(/^user:/);
    await panel.getByRole("button", { name: "Undo" }).click();
    await expect(panel).toContainText("v2");
    expect(l.playbook.active(role.roleId)).toHaveLength(0);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await server.close();
  }
});

test("Control Plane preserves drafts and routes Playbook decisions and backup settings to the right scope", async ({ page }) => {
  const server = await startBrowserTestServer();
  try {
    const { roles, roleSkills, playbook } = server.ledger;
    const { roleId } = roles.upsert({ slug: "release-steward", name: "Release steward",
      soulText: "Review release readiness and verify build evidence. Never merge or publish a release without Owner approval." });
    const skill = roleSkills.upsert({ slug: "verify-otto", name: "Verify Otto",
      description: "Verify workspace changes", markdown: "# Verification\nRun isolated browser checks." });
    roleSkills.setBindings(roleId, [{ skillId: skill.skillId, attachMode: "always_worker", priority: 10 }]);
    const propose = (body: string) => playbook.propose(roleId, { category: "workflow", body }, "user:test", body);
    const original = "Check the build log before tagging a release.";
    const update = "Check the build log and attach the verification receipt before tagging a release.";
    playbook.decide(roleId, propose(original), 0, "adopt", "user:test");
    propose(update);
    // Seed a priced, verified fixture with a different primary. No provider call.
    await server.steward.setModelConfig("openai", "fixture-key", "gpt-4o");
    const store = (server.steward as unknown as { modelConfigStore: import("../src/model-config.ts").ModelConfigStore }).modelConfigStore;
    const hash = await store.modelCredentialHash("fixture-key");
    server.db.prepare("INSERT INTO sh_verified_model VALUES(?,?,?,?,?)").run("openai", "gpt-4o", "", hash, Date.now());
    await server.steward.setModelConfig("openai", "fixture-key", "gpt-4o-mini");
    server.db.prepare("INSERT INTO sh_verified_model VALUES(?,?,?,?,?)").run("openai", "gpt-4o-mini", "", hash, Date.now());
    await server.steward.setModelConfig("deepseek", "fixture-primary", "deepseek-flash");
    await page.route("**/*", route => new URL(route.request().url()).origin === server.baseUrl ? route.continue() : route.abort());
    await page.addInitScript(() => localStorage.setItem("otto.setup.securitySkipped", "true"));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.baseUrl + "/");
    await page.locator("#login-password").fill(server.loginSecret);
    await page.locator("#password-signin").click();
    await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");

    const manage = page.locator('#threads-panel [data-action="control-plane"]');
    const dialog = page.locator("#dialog");
    const tabs = dialog.locator(".cp-tabs");
    const pane = dialog.getByRole("tabpanel");
    const proposal = pane.locator(".cp-proposal");
    await manage.click();
    await expect(tabs).toHaveAttribute("aria-orientation", "vertical");
    for (const [key, tab] of [["End", "ops"], ["ArrowDown", "memory"], ["ArrowUp", "ops"],
      ["Home", "memory"], ["ArrowLeft", "ops"], ["ArrowRight", "memory"], ["ArrowDown", "roles"]] as const) {
      await page.keyboard.press(key);
      await expect(tabs.locator('[aria-selected="true"]')).toHaveId("cp-tab-" + tab);
      await expect(page.locator("#cp-tab-" + tab)).toBeFocused();
    }
    await expect(proposal.locator("del")).toContainText(original);
    await expect(proposal.locator("ins")).toContainText(update);
    await expect(pane.getByRole("table")).toContainText(skill.sha256.slice(0, 12));
    await expect(dialog).toHaveCSS("width", "1160px");
    await page.screenshot({ path: test.info().outputPath("control-plane-desktop.png") });
    const checkDryRunAccess = async () => {
      const dryRun = pane.getByRole("button", { name: "Run dry-run" });
      await pane.locator('[data-focus="role-dryrun-sample"]').focus();
      await page.keyboard.press("Tab");
      await expect(dryRun).toBeFocused();
      await expect(dryRun).toBeInViewport();
      await page.locator("#cp-tab-roles").focus();
    };
    await checkDryRunAccess();
    await pane.evaluate(el => el.scrollTop = 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(tabs).toHaveAttribute("aria-orientation", "horizontal");
    expect(await pane.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await tabs.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await tabs.getByRole("tab").evaluateAll(items =>
      items.filter(el => el.scrollWidth > el.clientWidth).map(el => el.id))).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("control-plane-mobile.png") });
    await checkDryRunAccess();
    await page.keyboard.press("End");
    await expect(page.locator("#cp-tab-ops")).toBeInViewport();
    await page.locator("#cp-tab-roles").click();
    await proposal.getByRole("button", { name: "Collapse" }).click();
    await expect(proposal.locator("ins")).toBeHidden();
    await proposal.locator("summary").click();
    await proposal.getByRole("button", { name: "Accept" }).click();
    await expect(pane.locator(".cp-rules")).toContainText(update);
    expect(playbook.active(roleId)[0]?.revision).toBe(2);
    await pane.getByRole("button", { name: "Undo v2" }).click();
    await expect(pane.locator(".cp-rules")).toContainText(original);
    expect(playbook.active(roleId)[0]?.revision).toBe(3);

    await page.setViewportSize({ width: 1440, height: 900 });
    await pane.locator('[data-focus="cp-roles-new"]').click();
    const name = pane.locator('[data-focus="role-ed-name"]');
    await name.fill("Temporary");
    await name.clear();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator("#confirm-dialog")).toBeHidden();
    await manage.click();
    await page.locator("#cp-tab-roles").click();
    await pane.locator('[data-focus="cp-roles-new"]').click();
    await name.fill("Unsaved");
    const resilience = dialog.locator('[data-focus="cp-backup"]');
    await resilience.click();
    await respondToModal(page, "cancel");
    await expect(name).toHaveValue("Unsaved");
    await resilience.click();
    await respondToModal(page, "accept");
    const form = dialog.locator(".backup-settings");
    await expect(form).toBeFocused();
    await expect(form).toBeInViewport();
    await expect(form).toContainText("deepseek-flash");
    await form.getByRole("spinbutton").fill("2.50");
    await form.getByRole("switch").check();
    await dialog.locator('[data-locale="zh"]').click();
    await dialog.locator('[data-locale="en"]').click();
    await expect(form.getByRole("spinbutton")).toHaveValue("2.50");
    await expect(form.getByRole("switch")).toBeChecked();
    await expect(form.locator('[data-focus="backup-thinking"] option')).toHaveText(["Auto (provider default)", "Off"]);
    await dialog.locator('[data-action="telemetry"]').click();
    await respondToModal(page, "cancel");
    await expect(form.getByRole("spinbutton")).toHaveValue("2.50");
    await form.getByRole("button", { name: "Save backup settings" }).click();
    await expect(form.getByRole("checkbox")).toBeFocused();
    await form.getByRole("checkbox").check();
    const candidate = form.locator('[data-focus="backup-model"]');
    const initial = await candidate.inputValue();
    await candidate.selectOption(initial === "0" ? "1" : "0");
    await expect(form.getByRole("checkbox")).not.toBeChecked();
    await candidate.selectOption(initial);
    await expect(form.getByRole("checkbox")).not.toBeChecked();
    await form.getByRole("checkbox").check();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/app/api/settings/model/backup", async route => {
      await gate;
      await route.fulfill({ status: 409, json: { error: "model_not_available" } });
    }, { times: 1 });
    const save = form.getByRole("button", { name: "Save backup settings" });
    await save.click();
    try {
      await expect(save).toBeDisabled();
      // A workspace refresh changes working() and replaces the Account body mid-save.
      const oldForm = await form.elementHandle();
      await page.route("**/app/api/workspace", async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), busy: true } });
      }, { times: 1 });
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect.poll(() => oldForm.evaluate(el => el.isConnected)).toBe(false);
      await expect(save).toBeDisabled();
      await expect(form.getByRole("spinbutton")).toHaveValue("2.50");
      await expect(form.getByRole("checkbox")).toBeChecked();
      await dialog.locator('[data-action="telemetry"]').click();
      await expect(form).toBeVisible();
    } finally {
      release();
    }
    await expect(form.getByRole("status")).toContainText("verified model with catalog pricing");
    await form.getByRole("button", { name: "Save backup settings" }).click();
    await expect(form.getByRole("status")).toContainText("saved");
    await page.keyboard.press("Escape");
    await expect(manage).toBeFocused();
    await page.reload();
    await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");
    await manage.click();
    await resilience.click();
    await expect(form.getByRole("switch")).toBeChecked();
    await expect(form.getByRole("checkbox")).toBeChecked();
    await expect(form.getByRole("spinbutton")).toHaveValue("2.5");
    await expect(page.locator("#toast")).toBeHidden();
    await page.screenshot({ path: test.info().outputPath("model-resilience.png") });
    await form.getByRole("button", { name: "Remove backup settings" }).click();
    await expect(form.getByRole("status")).toContainText("removed");
    expect((await server.steward.modelConfig())?.modelId).toBe("deepseek-flash");
    await page.keyboard.press("Escape");
    await manage.click();
    await dialog.locator('[data-focus="cp-fleet"]').click();
    await expect(dialog).toHaveClass(/fleet-dialog/);
    await expect(dialog).not.toHaveClass(/control-plane-dialog/);
    await page.keyboard.press("Escape");

    propose("Attach the test output to this reply.");
    await page.reload();
    await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");
    await manage.click();
    await page.locator("#cp-tab-roles").click();
    const once = proposal.getByRole("button", { name: "This session only" });
    await page.route("**/app/api/playbook", route => route.fulfill({ status: 409,
      json: { category: "workflow", current: original, proposed: "conflicting proposal" } }), { times: 1 });
    await once.click();
    await respondToModal(page, "notice", "conflicting proposal");
    await expect(once).toBeVisible();
    await expect(page.locator("#message-input")).toHaveValue("");
    await once.click();
    await expect(page).toHaveURL(new RegExp("/roles/" + roleId));
    await expect(page.locator("#message-input")).toHaveValue(/Attach the test output/);
    expect(playbook.active(roleId)[0]?.body).toBe(original);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await server.close();
  }
});
