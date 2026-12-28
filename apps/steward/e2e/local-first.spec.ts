import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import WebSocket from "ws";
import { startBrowserTestServer } from "./server-fixture.ts";

test.use({ launchOptions: { args: [] } });

test("ADR-0037 no-key owner selects a read-only task and downloads exactly the diagnostic preview", async ({ page }) => {
  const server = await startBrowserTestServer(true);
  const requests: string[] = [];
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === server.baseUrl) return route.continue();
    requests.push(url.origin);
    await route.abort();
  });
  let ws: WebSocket | undefined;
  try {
    const { code } = await server.steward.createPairing();
    const paired = await server.steward.pair(code, "Local fixture");
    if (!paired.ok) throw new Error("Pair failed");
    const socket = new WebSocket(server.baseUrl.replace("http:", "ws:") + "/agents/steward/owner?role=connector",
      { headers: { authorization: "Bearer " + paired.token } });
    ws = socket;
    const starts: string[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.on("error", reject);
      socket.once("close", () => reject(new Error("Connector closed during hello")));
      socket.on("open", () => socket.send(JSON.stringify({
        t: "hello", id: "test", deviceId: paired.deviceId, bootId: "test", connEpoch: 1, protocol: { min: 1, max: 1 },
        connector: { version: "1.0.0", os: "linux", arch: "x64", node: "24.0.0" },
        machine: { name: "Local fixture", memTotalMB: 1024, memFreeMB: 512 },
        agents: [{ kind: "codex", version: "test", authStatus: "ready", capabilities: { readonly: true } }],
        repos: [{ repoId: "repo", name: "repo", path: "/private/secret", defaultBranch: "main", remote: "" }],
        workers: [], pendingAcks: [], limits: { maxWorkers: 2, running: 0 },
      })));
      socket.on("message", raw => {
        const msg = JSON.parse(raw.toString());
        if (msg.t === "welcome") resolve();
        if (msg.kind === "start_worker") starts.push(msg.args.mode);
      });
    });
    await page.goto(server.baseUrl);
    await page.locator("#login-password").fill(server.loginSecret);
    await page.locator("#password-signin").click();
    await expect(page.locator("#workspace")).toBeVisible();
    const panel = page.locator(".local-panel");
    await expect(panel.locator("select").first()).toBeVisible();
    await expect(panel).toContainText("Local fixture");
    await panel.locator("button").last().click();
    const preview = await panel.locator("pre").textContent();
    expect(preview).not.toContain("/private");
    const download = page.waitForEvent("download");
    await panel.locator("button").last().click();
    expect(await readFile(await (await download).path(), "utf8")).toBe(preview);
    await panel.locator(".button.primary").click();
    await expect.poll(() => starts).toEqual(["readonly"]);
    await expect(page).toHaveURL(/\/app\/threads?\//);
    expect(requests).toEqual([]);
  } finally {
    ws?.close();
    await page.close().catch(() => {});
    await server.close();
  }
});
