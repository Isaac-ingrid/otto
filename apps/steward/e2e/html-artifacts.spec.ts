import { createHash } from "node:crypto";
import { test, expect, chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { startBrowserTestServer, type BrowserTestServer } from "./server-fixture.ts";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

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
  } finally {
    if (server) await server.close().catch(() => {});
  }
  // Review MF-6: Assert network-isolation invariant OUTSIDE try/catch so sandbox escapes fail loudly!
  expect(blockedBrowserRequests).toEqual([]);
});

async function signIn(p: Page, srv: BrowserTestServer): Promise<void> {
  await p.goto(`${srv.baseUrl}/`);
  await expect(p.locator("#password-form")).toBeVisible();
  await p.locator("#login-password").fill(srv.loginSecret);
  await p.locator("#password-signin").click();
  await expect(p).toHaveURL(/\/app$/);
  await expect(p.locator("#workspace")).toBeVisible();
  await expect(p.locator("#connection")).toHaveAttribute("data-state", "live");
}

test.describe("ADR-0031 sandboxed HTML artifacts and decision page confirmation", () => {
  test("renders html_report screenshot inside sandboxed iframe, blocks forged postMessage, pre-selects without auto-submit, and submits note on native click", async () => {
    const pngBytes = Buffer.from(PNG_1X1_B64, "base64");
    const pngSha = createHash("sha256").update(pngBytes).digest("hex");

    const reportHtml = Buffer.from(
      '<!doctype html><html><body><h1>Visual Check</h1><img id="shot" src="./assets/shot-1.png" alt="Home" /></body></html>',
      "utf8",
    );
    const reportSha = createHash("sha256").update(reportHtml).digest("hex");

    const decisionHtml = Buffer.from(
      [
        "<!doctype html><html><body>",
        "<h1>Pick Layout</h1>",
        '<button id="pick-a" data-otto-option="opt_a">Compact Grid</button>',
        '<button id="pick-b" data-otto-option="opt_b">Split Drawer</button>',
        "</body></html>",
      ].join("\n"),
      "utf8",
    );
    const decisionSha = createHash("sha256").update(decisionHtml).digest("hex");

    const thread = server.ledger.threads.create({
      threadId: "t_art_e2e",
      title: "Visual E2E",
      goal: "Verify HTML report and decision card",
    });
    server.ledger.workers.register({
      workerId: "w_e2e_1",
      threadId: thread.threadId,
      deviceId: "dev_e2e",
      repoId: "repo_e2e",
      agent: "pi",
      mode: "write",
      cmdId: "cmd_e2e_1",
    });

    // 1. Seed html_report + screenshot asset
    server.ledger.artifacts.stageUpload({
      workerId: "w_e2e_1",
      artifactId: "art_e2e_report",
      threadId: thread.threadId,
      itemKind: "html",
      artifactKind: "html_report",
      mimeType: "text/html",
      byteLength: reportHtml.byteLength,
      sha256: reportSha,
      contentBase64: reportHtml.toString("base64"),
    });
    server.ledger.artifacts.stageUpload({
      workerId: "w_e2e_1",
      artifactId: "art_e2e_report",
      threadId: thread.threadId,
      itemKind: "asset",
      relKey: "shot-1.png",
      mimeType: "image/png",
      byteLength: pngBytes.byteLength,
      sha256: pngSha,
      contentBase64: PNG_1X1_B64,
    });
    server.ledger.artifacts.bindStagedReportArtifact({
      workerId: "w_e2e_1",
      threadId: thread.threadId,
      status: "done",
      summary: "Playwright visual report",
      manifest: {
        artifactId: "art_e2e_report",
        kind: "html_report",
        sha256: reportSha,
        relKeys: ["shot-1.png"],
        captions: { "shot-1.png": "Home" },
        omitted: [],
      },
    });

    // 2. Seed needs_decision html_decision report + fallback question card
    server.ledger.artifacts.stageUpload({
      workerId: "w_e2e_1",
      artifactId: "art_e2e_decision",
      threadId: thread.threadId,
      itemKind: "html",
      artifactKind: "html_decision",
      mimeType: "text/html",
      byteLength: decisionHtml.byteLength,
      sha256: decisionSha,
      contentBase64: decisionHtml.toString("base64"),
    });
    const nowTs = Date.now();
    const decReportEvent = {
      workerId: "w_e2e_1",
      seq: 1,
      type: "report",
      ts: nowTs,
      status: "needs_decision",
      summary: "Choose layout mode",
      question: "Which layout do you prefer?",
      artifactManifest: {
        artifactId: "art_e2e_decision",
        kind: "html_decision",
        sha256: decisionSha,
        relKeys: [],
        captions: {},
        decisionOptions: [
          { id: "opt_a", label: "Compact Grid", summary: "Dense view" },
          { id: "opt_b", label: "Split Drawer", summary: "Spacious view" },
        ],
        omitted: [],
      },
    };
    const stewardSql = (server.steward as unknown as {
      sql: (strings: TemplateStringsArray, ...values: unknown[]) => unknown[];
    }).sql.bind(server.steward);
    stewardSql`INSERT OR REPLACE INTO event_inbox (workerId, seq, payload, receivedAt) VALUES ('w_e2e_1', 1, ${JSON.stringify(decReportEvent)}, ${nowTs})`;
    stewardSql`INSERT OR REPLACE INTO worker_ack (workerId, upTo, processedUpTo) VALUES ('w_e2e_1', 1, 0)`;
    server.ledger.applyPendingEvents();
    server.ledger.notifications.queue("q:q_w_e2e_1_1", "attention_report", thread.threadId, "w_e2e_1", "q_w_e2e_1_1");
    await (server.steward as unknown as { drainNotifications: () => Promise<void> }).drainNotifications();

    const postedActions: Array<{ action?: string; note?: string }> = [];
    await page.route("**/app/api/actions", async (route) => {
      try {
        postedActions.push(route.request().postDataJSON() as { action?: string; note?: string });
      } catch {
        // ignore
      }
      await route.continue();
    });

    await signIn(page, server);
    // Navigate directly into the seeded thread so both chat card and context artifacts are visible.
    await page.locator(`#thread-list a[href="/app/threads/${thread.threadId}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/app/threads/${thread.threadId}$`));

    // A. Open html_report in Thread context panel and confirm sandboxed iframe + signed PNG screenshot load.
    const reportOpenBtn = page.locator('button[data-action="toggle-artifact"][data-artifact="art_e2e_report"]');
    await expect(reportOpenBtn).toBeVisible();
    const minted = page.waitForResponse(server.baseUrl + "/app/api/artifacts/art_e2e_report/frame-url");
    await reportOpenBtn.click();
    const { url: signedUrl } = await (await minted).json();
    expect(signedUrl).toMatch(/\/artifact-frame\/art_e2e_report\?exp=\d+&sig=[0-9a-f]{64}$/);

    const reportIframe = page.locator('iframe[data-artifact-frame="art_e2e_report"]');
    await expect(reportIframe).toBeVisible();
    await expect(reportIframe).toHaveAttribute("sandbox", "allow-scripts");
    const language = await page.locator("html").getAttribute("lang");
    expect(["en", "zh-CN"]).toContain(language);
    await expect(reportIframe).toHaveAttribute("src", signedUrl + "&lang=" + (language === "zh-CN" ? "zh" : "en"));
    const reportFrame = page.frameLocator('iframe[data-artifact-frame="art_e2e_report"]');
    await expect(reportFrame.locator("#shot")).toBeVisible();
    const imgLoaded = await reportFrame.locator("#shot").evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth === 1);
    expect(imgLoaded).toBe(true);

    // B. Open html_decision page inside the decision card in the chat feed.
    const decCard = page.locator('#feed .card[data-decision-card]').first();
    await expect(decCard).toBeVisible();
    const openDecisionBtn = decCard.locator('button[data-card-frame-action="toggle-card-frame"]');
    await expect(openDecisionBtn).toBeVisible();
    await openDecisionBtn.click();

    const decIframe = decCard.locator('iframe[data-artifact-frame="art_e2e_decision"]');
    await expect(decIframe).toBeVisible();
    await expect(decIframe).toHaveAttribute("sandbox", "allow-scripts");
    await decIframe.scrollIntoViewIfNeeded();

    const decFrame = page.frameLocator('#feed iframe[data-artifact-frame="art_e2e_decision"]');
    await expect(decFrame.locator("#pick-b")).toBeVisible();

    // C. Forged postMessage from parent window (wrong event.source) & unknown option must be ignored.
    await page.evaluate(() => {
      window.postMessage({ type: "otto:artifact-choice", artifactId: "art_e2e_decision", optionId: "opt_a" }, window.location.origin);
    });
    await page.waitForTimeout(100);
    await expect(decCard.locator('button.is-preselected')).toHaveCount(0);
    expect(postedActions).toEqual([]);

    // D. Click option inside the real sandboxed iframe + add an annotation -> pre-selects ONLY, NEVER auto-submits!
    await decFrame.locator("#pick-b").click();
    await decFrame.locator("#__otto_annot_bar button").first().click();
    await decFrame.locator("#__otto_annot_bar input").fill("Keep drawer width >= 360px");
    await decFrame.locator("#__otto_annot_bar button").nth(1).click();

    const optBBtn = decCard.locator('button[data-action="ask:q_w_e2e_1_1:1"]');
    await expect(optBBtn).toHaveClass(/is-preselected/);
    await expect(decCard.locator("[data-artifact-draft-box]")).toBeVisible();
    await expect(decCard.locator("[data-artifact-draft-notes]")).toContainText("Keep drawer width >= 360px");
    // Crucial ADR-0031 Decision 4 invariant: selecting in iframe NEVER triggers /app/api/actions!
    expect(postedActions).toEqual([]);

    // E. Clicking the host's native confirmation button submits /app/api/actions with the attached note.
    await optBBtn.click();
    await expect.poll(() => postedActions.length).toBe(1);
    expect(postedActions[0]?.action).toBe("ask:q_w_e2e_1_1:1");
    expect(postedActions[0]?.note).toContain("Keep drawer width >= 360px");
  });
});
