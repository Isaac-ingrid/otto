import { expect, test } from "@playwright/test";
import { startBrowserTestServer } from "./server-fixture.ts";
test.use({ launchOptions: { args: [] } });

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
    await page.locator(".activity-link").click();
    const activity=page.locator("#activity-view");
    await activity.locator('[data-filter="all"]').click();
    await expect(activity).toContainText("Unassigned");
    await activity.locator(".activity-filters select").selectOption(role.roleId);
    await expect(page).toHaveURL(/roleId=role_coach/);
    await page.reload();
    await expect(activity).toContainText("Coach review");
    await expect(activity).not.toContainText("Unassigned");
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
