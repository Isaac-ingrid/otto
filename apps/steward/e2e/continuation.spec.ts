import { expect, test } from "@playwright/test";
import { startBrowserTestServer } from "./server-fixture.ts";

test.use({ launchOptions: { args: [] } });

test("ADR-0025 owner confirms and forgets acceptance and selects free preparation independently", async ({ page }) => {
  const server = await startBrowserTestServer();
  try {
    const l = server.ledger;
    const t = l.threads.create({ title: "Session context", goal: "Test rollover" });
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === server.baseUrl ? route.continue() : route.abort(),
    );
    await page.addInitScript(() => localStorage.setItem("otto.setup.securitySkipped", "true"));
    await page.goto(server.baseUrl + "/");
    await page.locator("#login-password").fill(server.loginSecret);
    await page.locator("#password-signin").click();
    await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");
    await page.locator('[data-action="account"]').click();
    await page.locator('[data-action="settings-tab"][data-tab="automation"]').click();
    const mode = page.locator("#context-mode");
    await expect(mode).toHaveValue("idle_prepare");
    await mode.selectOption("on_demand");
    const panel = page.locator("section").filter({ has: mode }).last();
    await panel.getByRole("checkbox").check();
    await panel.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => l.continuation.policy()).toMatchObject({ mode: "on_demand", preferFresh: true });
    await page.goto(server.baseUrl + "/app?view=activity&filter=all");
    const edit = page.getByRole("button", { name: "Edit workflow" });
    await edit.click();
    const dialog = page.locator("#workflow-dialog");
    await dialog.locator("summary").click();
    await dialog.locator("select").selectOption("acceptance");
    await dialog.locator("input").fill("All checks pass");
    await dialog.getByRole("button", { name: "Confirm constraint" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator("#activity-view")).toContainText("All checks pass");
    expect(l.continuation.list(t.threadId)).toHaveLength(1);
    await edit.click();
    await dialog.locator("summary").click();
    await expect(dialog.locator("textarea").first()).not.toBeEditable();
    page.once("dialog", (prompt) => prompt.accept());
    await dialog.getByRole("button", { name: "Forget text" }).click();
    await expect(dialog).toBeHidden();
    expect(l.continuation.list(t.threadId)).toEqual([]);
    await expect(page.locator("#activity-view")).not.toContainText("All checks pass");
  } finally {
    await page.goto("about:blank").catch(() => {});
    await server.close();
  }
});
