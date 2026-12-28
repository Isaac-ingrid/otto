import { expect, test } from "@playwright/test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { startBrowserTestServer } from "./server-fixture.ts";

test.use({ launchOptions: { args: [] } });

test("ADR-0027 confirms, pauses and revokes a watch and only prefills an editable draft", async ({ page }) => {
  const server = await startBrowserTestServer();
  try {
    await server.scriptModel(fauxAssistantMessage([fauxText("Reviewed final instruction.")]));
    const l = server.ledger;
    const th = l.threads.create({ title: "Review deployment", goal: "Review" });
    for (const slug of ["alpha", "beta"]) {
      const roleId = "role_" + slug;
      l.roles.upsert({ roleId, slug, name: slug, soulText: "Read", allowedToolPreset: "observer" });
      l.roleSuggestions.record({ roleId, title: "CI", rationale: "external <img src=x>", dedupeKey: "ci",
        provenance: "inspection:iw_fixture", subjectKey: "pr:example", issueKey: "ci", subjectRevision: "abc" });
    }
    await page.route("**/*", route => new URL(route.request().url()).origin === server.baseUrl ? route.continue() : route.abort());
    await page.addInitScript(() => localStorage.setItem("otto.setup.securitySkipped", "true"));
    await page.goto(server.baseUrl + "/");
    await page.locator("#login-password").fill(server.loginSecret);
    await page.locator("#password-signin").click();
    await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");
    await page.locator('[data-action="control-plane"]:visible').first().click();
    await page.getByRole("tab", { name: /Automations/ }).click();
    const pane = page.locator("#intent-watches");
    const button = (name: string) => pane.getByRole("button", { name, exact: true });
    await button("Create a watch").click();
    await pane.locator('[name="intent"]').selectOption("stuck");
    await pane.locator('[name="target"]').selectOption(th.threadId);
    await button("Review permissions").click();
    await expect(page.locator("#watch-confirm")).toContainText("0 tokens");
    await expect(page.locator("#watch-confirm")).toContainText("No code edits");
    expect(l.intentWatches.list()).toEqual([]);
    await button("Confirm this watch").click();
    await button("Pause").click();
    await expect(pane).toContainText("Paused");
    expect(l.intentWatches.list()[0]?.status).toBe("paused");
    await button("Revoke").click();
    await expect(button("Revoke")).toHaveCount(0);
    expect(l.intentWatches.list()).toEqual([]);
    await expect(button("Fill editable draft")).toHaveCount(1);
    await expect(pane.locator("img")).toHaveCount(0);
    const writes: string[] = [];
    page.on("request", r => { if (r.method() === "POST") writes.push(new URL(r.url()).pathname); });
    await button("Fill editable draft").click();
    const input = page.locator("#message-input");
    await expect(input).toHaveValue(/pr:example/);
    await input.fill("Changed before sending");
    expect(writes).not.toContain("/app/api/messages");
    for (const table of ["sh_run","sh_worker","sh_note"]) {
      expect(server.db.prepare("SELECT * FROM " + table).all()).toHaveLength(0);
    }
    const authorized = () => server.db.prepare("SELECT text FROM sh_inbound WHERE ownerAuthorized = 1").all();
    expect(authorized()).toEqual([]);
    await page.locator("#send-button").click();
    await expect(page.locator("#feed")).toContainText("Reviewed final instruction.");
    expect(authorized()).toEqual([{ text: "Changed before sending" }]);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await server.close();
  }
});
