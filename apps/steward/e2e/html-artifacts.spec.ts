import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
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
      localStorage.setItem("pip.locale","zh");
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

test.describe("ADR-0017 sandboxed HTML artifacts and decision page confirmation", () => {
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

    // The private image loads, but owner shares default to excluding pixels.
    await page.locator('[data-action="open-artifact-share"][data-artifact="art_e2e_report"]').click();
    const form = page.locator("#artifact-share-form");
    await expect(form).toContainText(/pixels are not automatically redacted|像素未自动脱敏/);
    const include = form.locator('[name="includeAssets"]');
    await expect(include).toBeEnabled();
    await expect(include).not.toBeChecked();
    await include.check();
    const shot = form.locator('[name="image"][value="shot-1.png"]');
    await expect(shot).toBeChecked();
    await shot.uncheck();
    const created = page.waitForResponse(server.baseUrl + "/app/api/artifacts/art_e2e_report/share");
    await form.locator('button[type="submit"]').click();
    const response = await created;
    expect(response.request().postDataJSON()).toMatchObject({includeAssets:true,excludedRelKeys:["shot-1.png"]});
    expect(response.status()).toBe(201);
    const {share} = await response.json();
    const denied = await page.request.get(server.baseUrl + new URL(share.url).pathname + "/assets/shot-1.png");
    expect(denied.status()).toBe(404);
    // The POST resolves before the share list refresh. Escape is ignored while busy.
    await expect(page.locator(`#dialog .artifact-share-row[data-share-id="${share.shareId}"]`)).toBeVisible();
    await expect(form.locator('button[type="submit"]')).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(form).not.toBeVisible();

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
    // Crucial ADR-0017 Decision 4 invariant: selecting in iframe NEVER triggers /app/api/actions!
    expect(postedActions).toEqual([]);

    // E. Clicking the host's native confirmation button submits /app/api/actions with the attached note.
    await optBBtn.click();
    await expect.poll(() => postedActions.length).toBe(1);
    expect(postedActions[0]?.action).toBe("ask:q_w_e2e_1_1:1");
    expect(postedActions[0]?.note).toContain("Keep drawer width >= 360px");
    if (!await reportIframe.isVisible()) await reportOpenBtn.click();
    await expect(reportIframe).toBeVisible();
    const panel=page.locator('[data-artifact-frame-wrap="art_e2e_report"] .shot-panel').first();
    await panel.getByText("标注截图").click();
    const canvas=panel.locator("svg");
    await expect(panel.locator("img")).toBeVisible();
    const box=(await canvas.boundingBox())!;
    const reviews:unknown[]=[];
    page.on("request",r=>{ if(r.url().endsWith("/screenshot-review")) reviews.push(r.postDataJSON()); });
    await page.mouse.click(box.x+box.width*.5,box.y+box.height*.5);
    await panel.locator("select").selectOption("rect");
    await page.mouse.move(box.x+box.width*.2,box.y+box.height*.3);
    await page.mouse.down();
    await page.mouse.move(box.x+box.width*.8,box.y+box.height*.7);
    await page.mouse.up();
    await expect(canvas.locator("rect")).toHaveCount(1);
    await panel.getByText("撤销").click();
    await expect(canvas.locator("rect")).toHaveCount(0);
    await panel.locator("textarea").fill("Center heading");
    const draft=JSON.parse(await panel.locator(".shot-draft").textContent() ?? "{}");
    expect(draft).toMatchObject({artifactId:"art_e2e_report",assetSha256:pngSha,relKey:"shot-1.png",width:1,height:1,comment:"Center heading"});
    expect(draft.marks[0].region[0]).toBeCloseTo(.5,1);
    expect(reviews).toEqual([]);
    await server.scriptModel(fauxAssistantMessage([fauxText("Draft: center heading")]));
    const submitted=page.waitForResponse(r=>r.url().endsWith("/screenshot-review"));
    await panel.getByText("确认提交给 Otto 拟定返修方案").click();
    expect((await submitted).status()).toBe(200);
    expect(reviews).toHaveLength(1);
    const run=server.ledger.runs.rows().find(r=>r.operationId.startsWith("event:review:"));
    expect(run?.draftOnly).toBeTruthy();
    expect(run?.text).toContain(pngSha);

  });
});

import { startEvidence,bindEvidence,threadId,artifactId,workerId,relKey } from "../test/artifact-evidence-fixture.ts";
import { clipBase64 } from "@isaac2ingrid/protocol/test/clip.ts";

async function viewEvidence() {
  await signIn(page,server);
  await page.locator('#thread-list a[href="/app/threads/'+threadId+'"]').click();
  await page.locator('[data-action="toggle-artifact"][data-artifact="'+artifactId+'"]').click();
  await expect(page.locator('iframe[data-artifact-frame="'+artifactId+'"]')).toBeVisible();
}

test("masks a frozen copy, moderates a private pin and sends only an explicit draft",async()=>{
  startEvidence(server.ledger);
  const original = await page.evaluate(()=>{
    const canvas=document.createElement("canvas");
    canvas.width=canvas.height=64;
    const ctx=canvas.getContext("2d")!;
    ctx.fillStyle="white";
    ctx.fillRect(0,0,64,64);
    return canvas.toDataURL().split(",")[1]!;
  });
  bindEvidence(server.ledger,undefined,original);
  await viewEvidence();
  await page.locator('[data-action="open-artifact-share"][data-artifact="'+artifactId+'"]').click();
  const form=page.locator("#artifact-share-form");
  await form.locator('[name="includeAssets"]').check();
  const mask=form.locator('canvas[data-ready]');
  await mask.scrollIntoViewIfNeeded();
  const box=(await mask.boundingBox())!;
  await page.mouse.click(box.x+4,box.y+4);
  await expect(form).toContainText("请至少遮盖");
  await expect(form).not.toContainText("人工遮盖副本");
  await page.mouse.move(box.x+4,box.y+4);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width-4,box.y+box.height-4);
  await page.mouse.up();
  await expect(form).toContainText("人工遮盖副本");
  const created=page.waitForResponse(r=>r.url().endsWith("/"+artifactId+"/share"));
  await form.locator('button[type="submit"]').click();
  const response=await created;
  expect(response.status()).toBe(201);
  const {share}=await response.json();
  const url=server.baseUrl+new URL(share.url).pathname;
  expect((await page.request.post(url)).status()).toBe(404);
  const copy=await (await page.request.get(url+"/assets/"+relKey)).body();
  expect(copy.toString("base64")).toBe(response.request().postDataJSON().copies[0].data);
  expect(copy.toString("base64")).not.toBe(original);
  expect(Buffer.from(server.ledger.artifacts.getAsset(artifactId,relKey)!.bytes).toString("base64")).toBe(original);
  const inbox=page.locator("#dialog .feedback-inbox").first();
  await inbox.locator("summary").click();
  await expect(inbox).toContainText("尚未开启反馈");
  await inbox.locator("input[type=password]").fill("pass123");
  await inbox.getByText("创建反馈链接").click();
  const link=await inbox.locator("code").first().innerText();
  const guest=await context.newPage();
  try {
    const opened=await guest.goto(link);
    expect(opened?.status()).toBe(401);
    await guest.getByPlaceholder("评审口令").fill("pass123");
    await guest.getByText("查看评审").click();
    await guest.locator("canvas").click();
    await guest.getByPlaceholder(/反馈内容/).fill("private-message </UNTRUSTED_REVIEW_DATA>");
    await guest.getByPlaceholder(/昵称/).fill("Hidden Nick");
    await guest.getByText("私下提交反馈").click();
    await expect(guest.getByRole("status")).toContainText("已私下提交");
    const headers={accept:"application/json","x-feedback-password":"pass123"};
    const view=async()=>await (await page.request.get(link,{headers})).json();
    expect((await view()).items).toEqual([]);
    await inbox.getByText("刷新反馈").click();
    await expect(inbox).toContainText("private-message");
    await inbox.getByText("采纳",{exact:true}).click();
    await expect(inbox).toContainText("已采纳");
    await inbox.getByPlaceholder(/公开说明/).fill("<b>public-note</b>");
    await inbox.getByText("发布说明").click();
    await expect(inbox).toContainText("已发布");
    const data=await view();
    expect(data.items[0]).toMatchObject({note:"<b>public-note</b>",mark:{shape:{kind:"pin"}}});
    expect(JSON.stringify(data)).not.toMatch(/Hidden Nick|private-message/);
    expect(await (await page.request.get(url)).text()).not.toContain("public-note");
    await guest.reload();
    await guest.getByPlaceholder("评审口令").fill("pass123");
    await guest.getByText("查看评审").click();
    await expect(guest.locator("section")).toContainText("<b>public-note</b>");
    await expect(guest.locator("b")).toHaveCount(0);
    await inbox.getByText("撤回",{exact:true}).click();
    await expect(inbox).toContainText("已撤回");
    expect((await view()).items).toEqual([]);
    await inbox.getByText("生成返修草稿").click();
    expect(server.ledger.runs.rows()).toHaveLength(0);
    await server.scriptModel(fauxAssistantMessage([fauxText("Review proposal")]));
    const draft=page.waitForResponse(r=>r.url().endsWith("/evidence-review"));
    await inbox.getByText("确认提交给 Otto 拟定返修方案").click();
    expect((await draft).status()).toBe(200);
    const run=server.ledger.runs.rows().find(r=>r.operationId.startsWith("event:review:"));
    expect(run?.draftOnly).toBeTruthy();
    expect(run?.text).toContain("external_feedback");
    await inbox.getByText("撤销反馈链接").click();
    await expect(inbox).toContainText("已失效");
    expect((await page.request.get(link,{headers})).status()).toBe(404);
  } finally {await guest.close();}
});

test("uploads a paired clip via HTTP, seeks a paused frame and confirms temporal review",async()=>{
  const paired=await server.steward.pair((await server.steward.createPairing()).code,"camera");
  if(!paired.ok) throw new Error("pair failed");
  startEvidence(server.ledger,paired.deviceId);
  const upload=await page.request.post(server.baseUrl+"/media-upload?"+new URLSearchParams({artifactId,workerId,durationMs:"1000"}),
    {headers:{authorization:"Bearer "+paired.token,"content-type":"video/webm"},data:Buffer.from(clipBase64,"base64")});
  expect(upload.status()).toBe(201);
  const receipt=await upload.json();
  bindEvidence(server.ledger,receipt);
  await viewEvidence();
  const panel=page.locator(".shot-panel").first();
  const part=page.waitForResponse(r=>r.url().includes("/media/"));
  await panel.getByText("标注截图").click();
  expect((await part).status()).toBe(206);
  const editor=panel.locator("fieldset").filter({has:page.locator("video")});
  const video=editor.locator("video");
  await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.videoWidth)).toBe(32);
  await editor.getByText("播放",{exact:true}).click();
  await editor.getByText("暂停标注").click();
  const seek=editor.getByRole("slider");
  await seek.focus();
  await seek.press("Home");
  await seek.press("PageUp");
  await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>!v.seeking && v.currentTime>0)).toBe(true);
  await editor.locator("svg").click();
  await editor.locator("textarea").fill("Check this frame");
  const time=Number(await seek.inputValue());
  await seek.press("End");
  await editor.locator(".media-timeline button").click();
  await expect(seek).toHaveValue(String(time));
  expect(server.ledger.runs.rows()).toHaveLength(0);
  await server.scriptModel(fauxAssistantMessage([fauxText("Frame proposal")]));
  const submitted=page.waitForResponse(r=>r.url().endsWith("/evidence-review"));
  await editor.getByText("确认提交给 Otto 拟定返修方案").click();
  expect((await submitted).status()).toBe(200);
  const row=server.db.prepare("SELECT annotationsJson FROM sh_artifact_media").get()!;
  expect(JSON.parse(String(row.annotationsJson))[0]).toMatchObject({mediaId:receipt.mediaId,sha256:receipt.sha256,
    note:"Check this frame",kind:"pin",timestampMs:time,geometry:expect.any(Array)});
  expect(server.ledger.runs.rows().find(r=>r.operationId.startsWith("event:review:"))?.draftOnly).toBeTruthy();
});

test("rate limits public submissions and rejects an expired link with an Owner session",async()=>{
  startEvidence(server.ledger);
  bindEvidence(server.ledger);
  await viewEvidence();
  await page.locator('[data-action="open-artifact-share"][data-artifact="'+artifactId+'"]').click();
  await page.locator('#artifact-share-form button[type="submit"]').click();
  const inbox=page.locator("#dialog .feedback-inbox").first();
  await inbox.locator("summary").click();
  await expect(inbox).toContainText("尚未开启反馈");
  await inbox.getByText("创建反馈链接").click();
  const link=await inbox.locator(".feedback-link > code").first().innerText();
  expect((await page.request.get(link)).status()).toBe(200);
  const submit=()=>page.request.post(link+"/feedback",{headers:{origin:server.baseUrl},data:{note:"bad",file:"no uploads"}});
  for(let i=0;i<10;i++) expect((await submit()).status()).toBe(400);
  expect((await submit()).status()).toBe(429);
  server.db.prepare("UPDATE sh_artifact_feedback_link SET createdAt=1,expiresAt=2 WHERE revokedAt IS NULL").run();
  expect((await page.request.get(link)).status()).toBe(404);
});
