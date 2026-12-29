import { rejectNativeDialogs, respondToModal } from "./modal.ts";
import { writeFile } from "node:fs/promises";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import WebSocket from "ws";
import { startBrowserTestServer } from "./server-fixture.ts";

test.use({ launchOptions: { args: [] } });

test.beforeEach(({ page }) => { rejectNativeDialogs(page); });

test("a newer follow-up protects drafts, invalidates review and keeps artifact versions accessible", async ({ page }, testInfo) => {
  const server = await startBrowserTestServer();
  const { ledger, baseUrl } = server;
  const faults: string[] = [];
  const actions: string[] = [];
  page.on("pageerror", error => faults.push(error.message));
  await page.context().route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== baseUrl) return route.abort();
    if (url.pathname === "/app/api/actions") actions.push(route.request().postData()!);
    return route.continue();
  });
  try {
    const { threadId } = ledger.threads.create({ title: "订单服务 · 超时排查", goal: "定位结算接口超时原因，评估重试方案。" });
    const questionId = "q_retry", failure = "notify:settled:orders", ask = "ask:orders";
    const sql = ledger.takeovers.sql;
    const now = Date.now();
    const options = ["缩小范围重试", "暂停排查"];
    ledger.questions.insert({ qid: questionId, threadId, text: "如何继续排查？", options });
    function card(id: string, text: string, at: number) {
      ledger.outbound.enqueue({ id, threadId, questionId, kind: "card", to: "owner", urgency: "push",
        card: { text, buttons: options.map((label, i) => ({ action: "ask:" + questionId + ":" + i, label })) } });
      sql`UPDATE sh_outbound SET status='sent',providerMsgId=id,sentAt=${at},createdAt=${at} WHERE id=${id}`;
    }
    card(failure, "❌ 运行出错，需要你决定下一步\n\n需要你：结算接口连续三次超时，已保留本次排查记录。\n" +
      "TimeoutError: GET /orders/checkout exceeded 30000 ms.\n" +
      "等待库存服务返回结果时连接中断。上一次请求已取消，未写入订单数据。请先核对库存查询耗时和连接池水位。", now - 180000);
    const reports = [
      ["依赖服务清单", "梳理库存、定价与支付服务的调用顺序，标记结算流程中的同步依赖。"],
      ["采样结果", "对比高峰与低峰时段的请求，发现库存查询耗时随并发量升高。"],
      ["超时原因", "结算请求的主要耗时集中在库存查询。建议先限制并发，再对慢查询进行分批验证。"],
      ["隔离方案", "为库存查询设置独立连接池，并在入口限制并发，避免占满结算线程。"],
    ];
    const ids = reports.map(([title, summary], index) => {
      const { artifactId } = ledger.artifacts.store({ threadId, kind: "blueprint", summary: summary!,
        metadata: { blueprintSource: index === 3 ? "architect" : "research" },
        content: "# " + title + "\n\n" + summary + "\n\n## 采样明细\n" +
          Array.from({ length: 80 }, (_, i) => "样本 " + (i + 1) + " · 结算请求等待库存查询返回").join("\n") });
      sql`UPDATE sh_artifact SET createdAt=${now - (5 - index) * 3600000} WHERE artifactId=${artifactId}`;
      return artifactId;
    });
    await page.context().addInitScript(() => {
      localStorage.setItem("otto.setup.securitySkipped", "true");
      localStorage.setItem("pip.locale", "zh");
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(baseUrl + "/");
    await page.locator("#login-password").fill(server.loginSecret);
    await page.locator("#password-signin").click();
    await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");
    await page.locator('#thread-list a[href="/app/threads/' + threadId + '"]').click();
    await page.locator('#feed [data-reply="' + failure + '"]').click();
    const draft = "先保留日志，再按库存服务筛选。";
    await page.locator("#message-input").fill(draft);

    const reviewer = await page.context().newPage();
    await reviewer.goto(baseUrl + "/app?view=activity&filter=needs");
    await reviewer.locator('[data-decision="' + failure + '"] button').click();
    const dialog = reviewer.locator("#decision-dialog");
    await expect(dialog.locator("[data-reply]")).toBeEnabled();
    const refresh = (p: Page) => p.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    card(ask, "❓ 如何继续排查？\n\n可以只重试库存查询，或先暂停，等连接池恢复后再继续。", now - 60000);
    await refresh(reviewer);
    await expect(dialog.locator("[data-reply]")).toBeDisabled();
    await expect(dialog.getByRole("alert")).toContainText("已有新追问");
    await dialog.getByRole("button", { name: "查看追问 →" }).click();
    await expect(reviewer.locator('#feed [id="' + ask + '"]')).toBeInViewport();
    await reviewer.close();
    await refresh(page);
    const old = page.locator("#feed .card-superseded");
    await expect(old).toContainText("↓ 已由下方追问接管");
    await expect(old.locator("[data-reply], [data-action]")).toHaveCount(0);
    await expect(page.locator("#waiting-count")).toHaveText("1");
    await expect(page.locator("#message-input")).toHaveValue(draft);
    await expect(page.locator("#reply-chip")).toContainText("如何继续排查");
    await old.locator("summary").click();
    await expect(old.locator("pre")).toContainText("TimeoutError");
    await old.locator("summary").click();
    await old.getByRole("button").click();
    await expect(page.locator('#feed [id="' + ask + '"].flash')).toBeInViewport();
    await expect(page.locator("#feed .flash")).toHaveCount(0);

    const panel = page.locator("#context-panel");
    const reportsView = panel.locator(".thread-artifacts");
    const history = reportsView.locator(".artifact-history");
    const align = () => reportsView.evaluate(el => el.scrollIntoView({ block: "start" }));
    async function capture(name: string, width: number, height: number) {
      await align();
      await expect(panel).toHaveCSS("width", width + "px");
      const metrics = await reportsView.evaluate(root => {
        const all = (selector: string) => [...root.querySelectorAll<HTMLElement>(selector)];
        const meta = all(".artifact-meta");
        const buttons = all(".artifact-actions button");
        const overflows = [document.documentElement, root.parentElement!, root.closest("#context-panel")!, root,
          ...all(".artifact-card, .artifact-meta, .artifact-actions, .artifact-content, button")]
          .filter(el => el.scrollWidth > el.clientWidth).map(el => el.className || el.tagName);
        return { overflows, sizes: meta.map(el => el.textContent), heights: buttons.map(el => el.offsetHeight),
          nowrap: [...meta, ...buttons].every(el => getComputedStyle(el).whiteSpace === "nowrap") };
      });
      await writeFile(testInfo.outputPath(name + ".json"), JSON.stringify({ width, ...metrics }, null, 2) + "\n");
      expect(metrics.overflows).toEqual([]);
      expect(metrics.nowrap).toBe(true);
      expect(metrics.sizes.every(text => /\d\.\d\u00a0KB$/.test(text!))).toBe(true);
      expect([...new Set(metrics.heights)]).toEqual([height]);
      await page.screenshot({ path: testInfo.outputPath(name + ".png") });
    }
    await expect(history).toHaveText("▸ 历史报告 (2)");
    await expect(reportsView.locator(".artifact-latest")).toHaveCount(1);
    await capture("desktop", 312, 34);
    await page.setViewportSize({ width: 1280, height: 1000 });
    const preview = (index: number) => reportsView.locator('[data-action="toggle-artifact"][data-artifact="' + ids[index] + '"]');
    await history.click();
    await preview(2).click();
    await expect(reportsView.locator("pre")).toContainText("超时原因");
    await preview(1).click();
    await expect(reportsView.locator(".artifact-previous pre")).toContainText("采样结果");
    await history.click();
    await history.click();
    await expect(reportsView.locator("pre")).toHaveCount(2);
    await preview(1).click();
    await reportsView.locator('[data-action="open-artifact-share"][data-artifact="' + ids[1] + '"]').click();
    await expect(page.locator(".artifact-share-dialog")).toContainText("调研报告");
    await expect(page.locator("#artifact-share-title")).toHaveAttribute("placeholder", reports[1]![1]!);
    await page.keyboard.press("Escape");
    ledger.timeline.add(threadId, "note", "排查记录已更新", null);
    await refresh(page);
    await expect(panel).toContainText("排查记录已更新");
    await expect(history).toHaveAttribute("aria-expanded", "true");
    await expect(reportsView.locator("pre")).toContainText("超时原因");
    await capture("narrow", 280, 34);
    await page.setViewportSize({ width: 360, height: 960 });
    await old.evaluate(el => el.scrollIntoView({ block: "start" }));
    expect(await page.locator("#feed").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("mobile-chat.png") });
    await page.locator(".conversation .detail-toggle").click();
    await capture("mobile", 330, 44);
    await page.keyboard.press("Escape");
    expect(actions).toEqual([]);
    ledger.questions.close(questionId, "暂停排查");
    await page.reload();
    await expect(old).toBeVisible();
    await expect(page.locator("#feed .card-state")).toHaveText("已处理");
    await expect(page.locator("#waiting-count")).toHaveText("0");
    expect(faults).toEqual([]);
  } finally {
    for (const tab of page.context().pages()) await tab.goto("about:blank").catch(() => {});
    await server.close();
  }
});

test("ADR-0024 locked mobile decisions, live invalidation and on-demand full-width review", async ({ page }, testInfo) => {
  const server = await startBrowserTestServer();
  let ws: WebSocket | undefined;
  const faults: string[] = [];
  const requests: string[] = [];
  const reviews: Array<{ route: string; anchors: Array<{ line: number; oldPath: string }>; requestId: string }> = [];
  let version = "legacy";
  let delayed: (() => void) | undefined;
  const commands: unknown[] = [];
  page.on("pageerror", e => faults.push(e.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== server.baseUrl) return route.abort();
    if (url.pathname.endsWith("/review")) reviews.push(route.request().postDataJSON());
    if (url.pathname === "/app/api/actions") requests.push(route.request().postData()!);
    return route.continue();
  });
  try {
    const pair = await server.steward.pair((await server.steward.createPairing()).code, "Review");
    if (!pair.ok) throw new Error("pairing failed");
    const deviceId = pair.deviceId;
    const socket = ws = new WebSocket(server.baseUrl.replace("http:", "ws:") + "/agents/steward/owner?role=connector",
      { headers: { authorization: "Bearer " + pair.token } });
    const reads: string[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.on("error", reject);
      socket.on("open", () => socket.send(JSON.stringify({
        t: "hello", id: "review", deviceId, bootId: "fixture", connEpoch: 1, protocol: { min: 1, max: 1 },
        connector: { version: "fixture", os: "test", arch: "test", node: "test" },
        machine: { name: "Review", memTotalMB: 1024, memFreeMB: 512 }, capabilities: { workerDiff: true, reviewGuardV1: true },
        agents: [{ kind: "pi", version: "test", capabilities: { readonly: true, write: true } }],
        repos: [{ repoId: "repo", name: "repo", path: "/repo", defaultBranch: "main", remote: "https://github.com/test/repo.git" }],
        workers: [], pendingAcks: [], limits: { maxWorkers: 2, running: 0 },
      })));
      socket.on("message", raw => {
        const msg = JSON.parse(raw.toString());
        if (msg.t === "welcome") resolve();
        if (msg.t === "cmd" && msg.kind === "send") {
          commands.push(msg.args);
          socket.send(JSON.stringify({ t: "cmd_ack", re: msg.id, status: "accepted" }));
          socket.send(JSON.stringify({ t: "cmd_result", re: msg.id, ok: false, error: { code: "stale_diff" } }));
        }
        if (msg.t !== "worker_diff") return;
        reads.push(msg.workerId);
        const file = { insertions: 1, deletions: 1, binary: false };
        const line = version === "moved" ? 8 : 1;
        const patch = `@@ -${line} +${line} @@\n-old\n+${version === "changed" ? "different" : "<img src=x>"}\n`;
        const digest = version === "legacy" ? {} : { patchDigestVersion: 1,
          patchDigest: ({ first: "a", moved: "b", changed: "c", duplicate: "d" }[version] ?? "e").repeat(64) };
        const respond = () => socket.send(JSON.stringify({ t: "worker_diff_result", re: msg.id, ok: true, diff: {
          base: "a".repeat(40), branch: "otto/test", dirty: 2, ahead: 1, pushed: false, commits: [],
          files: [{ ...file, ...digest, path: "new.ts", oldPath: "old.ts", status: "R" },
            { ...file, path: "binary", binary: true, status: "U" }],
          filesTruncated: false, patchTruncated: false,
          patch: "diff --git a/old.ts b/new.ts\nrename to new.ts\n" + patch +
            (version === "duplicate" ? "@@ -9 +9 @@\n-old\n+<img src=x>\n" : ""),
        } }));
        if (version === "offline") delayed = respond;
        else respond();
      });
    });
    const l = server.ledger;
    const tid = "t_review";
    l.threads.create({ threadId: tid, title: "Review fixture", goal: "inspect" });
    l.workers.register({ threadId: tid, workerId: "w_review", deviceId, agent: "pi", mode: "write", branch: "otto/test", repoId: "repo" });
    const now = Date.now();
    const sql = l.takeovers.sql;
    sql`INSERT INTO sh_report(workerId,seq,threadId,status,summary,receivedAt) VALUES ('w_review',1,${tid},'done','ready',${now})`;
    sql`UPDATE sh_worker SET state='idle',lastOutcome='reported:done',lastEventAt=${now} WHERE workerId='w_review'`;
    sql`UPDATE sh_thread SET unread=1 WHERE threadId=${tid}`;
    const ask = (qid: string, deferred = false) => {
      l.questions.insert({ qid, threadId: tid, text: qid, options: ["ok"], deferredActionJson: deferred ? "{}" : null });
      l.outbound.enqueue({ id: "ask:" + qid, threadId: tid, questionId: qid, kind: "card", to: "owner", urgency: "push",
        card: { text: qid, buttons: [{ action: "ask:" + qid + ":0", label: "ok" }] } });
      sql`UPDATE sh_outbound SET status='sent',providerMsgId=id,sentAt=${now} WHERE questionId=${qid}`;
    };
    ask("q_plain");
    await page.addInitScript(() => localStorage.setItem("otto.setup.securitySkipped", "true"));
    await page.goto(server.baseUrl + "/");
    await page.locator("#login-password").fill(server.loginSecret);
    await page.locator("#password-signin").click();
    await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");
    await page.locator(".activity-link").click();
    await expect(page.locator("#context-panel")).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('[data-mobile-view="activity"] #mobile-count')).toHaveText("1");
    const root = page.locator("#activity-view");
    const plain = root.locator('[data-card="ask:q_plain"][data-action]');
    await plain.scrollIntoViewIfNeeded();
    const top = (await plain.boundingBox())!.y;
    ask("q_route", true);
    ask("q_next");
    const update = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await update();
    const approval = root.locator('.activity-pinned [data-card="ask:q_route"][data-action]');
    await expect(approval).toBeVisible();
    await expect(page.locator("#mobile-count")).toHaveText("3");
    await expect(page.locator("#waiting-count")).toContainText("3");
    await expect(page).toHaveTitle(/^\(3\)/);
    expect((await plain.boundingBox())!.y).toBeCloseTo(top, 0);
    await expect(root.locator(".activity-new")).toContainText("1");
    await approval.click();
    await respondToModal(page, "cancel");
    await expect(page.locator(".decision-undo")).toBeHidden();
    await plain.click();
    await expect(page.locator(".decision-undo")).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect(page.locator(".decision-undo")).toBeHidden();
    l.questions.close("q_plain", "elsewhere");
    await update();
    await expect(plain).toHaveCount(0);
    await expect(root.locator(".activity-stale")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("mobile.png") });
    await root.locator('[data-filter="review"]').click();
    await expect(page).toHaveURL(/view=activity&filter=review/);
    await page.setViewportSize({ width: 1360, height: 900 });
    expect(reads).toEqual([]);
    const sidebar = page.locator(".sidebar");
    const sidebarVisible = await sidebar.isVisible();
    await root.locator('[data-action="review-changes"]').click();
    await expect(sidebar).toBeHidden();
    const review = page.locator("#review-view");
    await expect(review.locator(".diff-pair")).toHaveCount(1);
    await expect(review).toContainText("old.ts → new.ts");
    await expect(review.locator(".diff-code").last()).toHaveText("+<img src=x>");
    await expect(review.locator("img")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("review.png") });
    await review.getByRole("button", { name: "Unified" }).click();
    await expect(review.locator(".diff-add")).toContainText("+<img src=x>");
    await expect(review.locator(".review-line")).toHaveCount(0);
    await review.locator('[data-path="binary"]').click();
    await expect(review.locator(".diff-note")).toContainText("Binary");
    expect(reads).toEqual(["w_review"]);
    await review.getByRole("button", { name: "Close" }).click();
    expect(await sidebar.isVisible()).toBe(sidebarVisible);
    await root.getByRole("button", { name: "Edit workflow" }).click();
    await page.locator("#workflow-dialog textarea").first().fill("Review and merge");
    await page.locator("#workflow-dialog textarea").last().fill("Check tests");
    await page.locator("#workflow-dialog").getByRole("button", { name: "Save" }).click();
    await expect(root).toContainText("Review and merge");
    await expect(root).toContainText("Check tests");
    const legs = ["w_a", "w_b"];
    for (const [i, workerId] of legs.entries()) {
      l.workers.register({ threadId: tid, workerId, deviceId: i ? "other" : deviceId, agent: "pi",
        mode: "write", branch: "otto/" + workerId, repoId: "repo" });
      const git = JSON.stringify({ base: (i ? "b" : "a").repeat(40), filesChanged: 1,
        changedFiles: ["shared.ts"], insertions: 2, deletions: 1 });
      sql`INSERT INTO sh_report(workerId,seq,threadId,status,summary,receivedAt,git)
        VALUES (${workerId},1,${tid},'done','review risks',${now},${git})`;
      sql`UPDATE sh_worker SET state='idle',lastOutcome='reported:done' WHERE workerId=${workerId}`;
    }
    for (const topology of ["split", "race"] as const) {
      l.parallelGroups.create({ groupId: topology, threadId: tid, topology, repoRef: "repo", status: "completed", legWorkerIds: legs });
    }
    l.questions.insert({ qid: "race:race", threadId: tid, text: "pick" });
    l.outbound.enqueue({ id: "race:race", kind: "card", threadId: tid, to: "owner", urgency: "push",
      card: { text: "pick", buttons: legs.map(label => ({ label, action: "racepick:race:" + label })) } });
    await update();
    await root.locator('.activity-pinned [data-group="race"]').click();
    await expect(review).toContainText("Different bases");
    await expect(review).toContainText("Different machines");
    await expect(review.locator('[data-action^="racepick:"]')).toHaveCount(2);
    await review.locator('[data-action^="racepick:"]').first().click();
    await respondToModal(page, "cancel");
    await review.locator('nav [data-group="split"]').click();
    await expect(review).toContainText("Overlapping files");
    await expect(review).toContainText("shared.ts");
    await expect(review.locator('[data-action^="racepick:"]')).toHaveCount(0);
    expect(reads).toEqual(["w_review"]);
    expect(requests).toEqual([]);
    version = "first";
    await review.locator('nav [data-worker="w_review"]').click();
    await review.locator('[data-path="new.ts"]').click();
    await review.getByRole("button", { name: "Comment on new line 1" }).click();
    const editor = review.locator(".review-comment textarea");
    await editor.fill("Handle missing values");
    await expect(review.locator(".review-line.is-anchored")).toHaveCount(1);
    await page.setViewportSize({ width: 1440, height: 900 });
    const columns = await review.locator(".studio-grid > *").evaluateAll(nodes => nodes.map(n => n.clientWidth));
    expect(columns[0]).toBeGreaterThan(220);
    expect(columns[1]).toBeGreaterThan(800);
    expect(columns[2]).toBeGreaterThan(290);
    await page.screenshot({ path: testInfo.outputPath("studio.png") });
    const otto = review.getByRole("button", { name: "Ask Otto to revise" });
    const error = review.locator(".review-comments [role=alert]");
    // Takeover blocks comment checks, but the selected file must still reload.
    sql`INSERT INTO sh_owner_takeover(takeoverId,threadId,workerId,deviceId,repoId,branch,status,createdAt,updatedAt)
      VALUES ('review_hold',${tid},'w_review',${deviceId},'repo','otto/test','ACTIVE',${now},${now})`;
    await update();
    await expect(otto).toBeDisabled();
    const priorReads = reads.length;
    await review.locator('[data-action="refresh-diff"]').click();
    await expect.poll(() => reads.length).toBe(priorReads + 2);
    await expect(review.locator(".review-line.is-anchored")).toHaveCount(1);
    await expect(editor).toHaveValue("Handle missing values");
    await expect(otto).toBeDisabled();
    sql`DELETE FROM sh_owner_takeover WHERE takeoverId='review_hold'`;
    await update();
    await expect(otto).toBeEnabled();
    version = "offline";
    await otto.click();
    await expect.poll(() => Boolean(delayed)).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    delayed!();
    await expect(error).toContainText("Sending stopped");
    await expect(editor).toHaveValue("Handle missing values");
    expect(reviews).toHaveLength(0);
    version = "changed";
    await otto.click();
    await expect(error).toContainText("Stale diff");
    await expect(editor).toHaveValue("Handle missing values");
    await page.setViewportSize({ width: 390, height: 844 });
    await error.scrollIntoViewIfNeeded();
    await expect(error).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("stale-mobile.png"), fullPage: true });
    const direct = review.getByRole("button", { name: "Send to original Agent" });
    const check = review.getByRole("button", { name: "Recheck anchors" });
    await expect(otto).toBeDisabled();
    await expect(direct).toBeDisabled();
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    version = "duplicate";
    const before = reads.length;
    await check.click();
    await expect.poll(() => reads.length).toBe(before + 1);
    await expect(error).toContainText("Stale diff");
    expect(reviews).toHaveLength(0);
    version = "moved";
    await check.click();
    await expect(review.locator(".review-comment")).toContainText("1 → 8");
    await expect(otto).toBeDisabled();
    await expect(direct).toBeDisabled();
    await expect(editor).toHaveValue("Handle missing values");
    expect(reviews).toHaveLength(0);
    await review.getByRole("button", { name: "Confirm line 8" }).click();
    await expect(direct).toBeEnabled();
    await direct.click();
    await expect(error).toContainText("Stale diff");
    await expect(editor).toHaveValue("Handle missing values");
    expect(commands).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ route: "direct", anchors: [{ line: 8, oldPath: "old.ts" }] });
    await server.scriptModel(fauxAssistantMessage([fauxText("Please confirm the revision plan.")]));
    await expect(otto).toBeDisabled();
    await check.click();
    await otto.click();
    await expect(editor).toHaveCount(0);
    expect(reviews[1]).toMatchObject({ route: "otto", anchors: [{ line: 8 }] });
    const run = l.runs.get("event:review:" + reviews[1]!.requestId);
    expect(run?.kind).toBe("event");
    expect(Boolean(run?.draftOnly)).toBe(true);
    expect(run?.text).toContain("UNTRUSTED_REVIEW_DATA");
    expect(commands).toHaveLength(1);
    expect(faults).toEqual([]);
  } finally {
    ws?.close();
    await page.goto("about:blank").catch(() => {});
    await server.close();
  }
});

async function exerciseFleet(server: Awaited<ReturnType<typeof startBrowserTestServer>>, page: Page, info: TestInfo) {
  const pair = await server.steward.pair((await server.steward.createPairing()).code, "build-mac");
  const offline = await server.steward.pair((await server.steward.createPairing()).code, "linux-ci");
  if (!pair.ok || !offline.ok) throw new Error("pairing failed");
  const socket = new WebSocket(server.baseUrl.replace("http:", "ws:") + "/agents/steward/owner?role=connector",
    { headers: { authorization: "Bearer " + pair.token } });
  const samples: string[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      socket.on("error", reject);
      socket.on("open", () => socket.send(JSON.stringify({
        t: "hello", id: "fleet", deviceId: pair.deviceId, bootId: "fixture", connEpoch: 1, protocol: { min: 1, max: 1 },
        connector: { version: "fixture", os: "test", arch: "test", node: "test" },
        machine: { name: "build-mac", memTotalMB: 32768, memFreeMB: 5939 },
        pressure: "high", pressureAt: Date.now(), capabilities: { machineStats: true },
        agents: [{ kind: "pi", version: "test", capabilities: { readonly: true, write: true } }],
        repos: [], workers: [], pendingAcks: [], limits: { maxWorkers: 4, running: 2 },
      })));
      socket.on("message", raw => {
        const msg = JSON.parse(raw.toString());
        if (msg.t === "welcome") resolve();
        if (msg.t === "machine_stats") samples.push(msg.id);
      });
    });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const drawer = page.locator("#dialog.fleet-dialog");
    const open = page.locator("#activity-view .activity-fleet");
    await open.click();
    const active = drawer.locator('[data-device="' + pair.deviceId + '"]');
    const down = drawer.locator('[data-device="' + offline.deviceId + '"]');
    await expect(down).toContainText("Unknown pressure");
    await expect(down.getByRole("button", { name: "View resources" })).toBeDisabled();
    await expect(active).toContainText("High pressure");
    await expect(active.locator(".resource-report")).toHaveCount(0);
    expect(samples).toEqual([]);
    const sample = active.locator('[data-focus^="sample:"]');
    await expect(sample).toHaveText("View resources");
    await sample.dblclick();
    await expect(sample).toBeDisabled();
    await expect.poll(() => samples.length).toBe(1);
    const reply = (re: string) => socket.send(JSON.stringify({
      t: "machine_stats_result", re, sampledAt: Date.now(), cpuPercent: 34,
      memory: { totalMB: 32768, availableMB: 5939 }, disks: [{ scope: "volume-1", freeMB: 96256, totalMB: 524288 }],
      workers: [{ workerId: "codex", cpuPercent: 18, rssMB: 840 }, { workerId: "pi", cpuPercent: 11, rssMB: 510 }],
    }));
    reply(samples[0]!);
    await expect(active.locator("time")).toHaveText(/Sampled \d\d:\d\d:\d\d$/);
    await expect(active.locator("progress")).toHaveCount(3);
    await active.locator(".resource-report summary").click();
    await expect(active.locator("tbody")).toBeVisible();
    await expect(active.locator("tbody")).toContainText("840 MB");
    await expect(sample).toHaveText("Refresh");
    await drawer.locator('[data-action="create-pairing"]').scrollIntoViewIfNeeded();
    await expect(active.locator("time")).toBeInViewport();
    await page.screenshot({ path: info.outputPath("fleet.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await drawer.locator("#dialog-body").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("fleet-mobile.png") });
    await active.locator('[data-disclosure^="models:"] > summary').click();
    for (const button of [active.getByRole("button", { name: "Restore agent default" }).first(),
      drawer.getByRole("button", { name: "Add a machine" })]) {
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport();
      if (await button.isEnabled()) {
        await button.focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(button).toBeFocused();
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    const aborted = page.waitForEvent("requestfailed", req => req.url().includes("/machine-stats?"));
    await sample.click();
    await expect.poll(() => samples.length).toBe(2);
    await page.keyboard.press("Escape");
    await aborted;
    reply(samples[1]!);
    await open.click();
    await expect(sample).toHaveText("View resources");
    await expect(active.locator(".resource-report")).toHaveCount(0);
    expect(samples).toHaveLength(2);
    await page.keyboard.press("Escape");
  } finally {
    socket.close();
  }
}

// Pin insertion and removal must preserve the exact position of a live target,
// including when a scope banner, a second approval and new ordinary rows arrive.
for (const mobile of [false, true]) {
  test.describe(mobile ? "Mobile Activity" : "Desktop Activity", () => {
    test.use({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile });
    test("keeps targets fixed and refuses a changed approval during review", async ({ page }, testInfo) => {
      const server = await startBrowserTestServer();
      const faults: string[] = [];
      const writes: string[] = [];
      page.on("pageerror", error => faults.push(error.message));
      page.on("request", req => { if (req.url().endsWith("/app/api/actions")) writes.push(req.url()); });
      try {
        const l = server.ledger;
        const sql = l.takeovers.sql;
        const role = l.roles.upsert({ slug: "audit", name: "Audit", soulText: "Check references" });
        l.projects.upsert({ slug: "release", name: "Release", goal: "Ship", repoIds: [] });
        const { threadId } = l.threads.create({ title: "Benchmark search latency", goal: "Measure hybrid search" });
        const ask = (qid: string, text: string, deferred = false) => {
          const options = deferred ? ["Confirm", "Decline"] : ["10k messages (Recommended)", "50k messages"];
          l.questions.insert({ qid, threadId, text, options, deferredActionJson: deferred ? "{}" : null });
          l.outbound.enqueue({ id: "ask:" + qid, threadId, questionId: qid, kind: "card", to: "owner", urgency: "push",
            card: { text, buttons: options.map((label, i) => ({ action: "ask:" + qid + ":" + i, label })) } });
          sql`UPDATE sh_outbound SET status='sent',providerMsgId=id,sentAt=${Date.now()} WHERE questionId=${qid}`;
        };
        ask("benchmark", "Which corpus size should the local benchmark target?");
        await page.addInitScript(() => localStorage.setItem("otto.setup.securitySkipped", "true"));
        await page.goto(server.baseUrl + "/");
        await page.locator("#login-password").fill(server.loginSecret);
        await page.locator("#password-signin").click();
        await expect(page.locator("#connection")).toHaveAttribute("data-state", "live");
        await page.locator(mobile ? '[data-mobile-view="activity"]' : '#threads-panel [data-nav="activity"]').click();
        const root = page.locator("#activity-view");
        const target = root.locator('[data-action="ask:benchmark:0"]');
        const update = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await expect(root.locator(".decision-summary")).toContainText("External waits");
        await expect(target).toBeInViewport();
        await page.screenshot({ path: testInfo.outputPath("summary.png") });
        const before = (await target.boundingBox())!.y;
        ask("route", "Route to the release thread?", true);
        await update();
        await expect(root.locator('[data-action="ask:route:0"]')).toBeVisible();
        const short = (await target.boundingBox())!.y;
        ask("plan", "Dispatch a three-leg migration plan\nChanges two worktrees and the schema migration gate. " +
          "The migration requires a maintenance window. Drain active jobs, verify the backup and check the new index. " +
          "Roll back before reopening writes.", true);
        ask("extra", "Run the larger benchmark too?");
        await update();
        const pinned = root.locator('[data-decision="ask:plan"]');
        await expect(pinned.locator("[data-action]")).toHaveCount(0);
        await expect(pinned.getByRole("button")).toHaveText("Review & decide");
        await expect(root.locator(".activity-new")).toContainText("1 new update");
        const after = (await target.boundingBox())!.y;
        const zone = (await root.locator(".decision-zone").boundingBox())!.height;
        expect(short).toBe(before);
        expect(after).toBe(before);
        expect(zone).toBe(mobile ? 164 : 172);
        expect((await page.locator(".topbar").boundingBox())!.height).toBe(48);
        if (mobile) {
          await expect(page.locator(".mobile-tabs button")).toHaveCount(4);
          expect(await root.locator("button:visible").evaluateAll(nodes =>
            nodes.every(n => n.getBoundingClientRect().height >= 44))).toBe(true);
          expect(await root.locator(".activity-tabs").evaluate(n => n.scrollWidth > n.clientWidth)).toBe(true);
        }
        await page.screenshot({ path: testInfo.outputPath("activity.png") });
        if (!mobile) await exerciseFleet(server, page, testInfo);
        await root.getByRole("button", { name: "Next approval" }).press("Enter");
        await expect(root.locator(".decision-index")).toHaveText("2 / 2");
        await root.getByRole("button", { name: "Previous approval" }).press("Space");
        await expect(root.locator(".decision-index")).toHaveText("1 / 2");
        await pinned.getByRole("button").click();
        const dialog = page.locator("#decision-dialog");
        await expect(dialog).toContainText("Roll back before reopening writes.");
        await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
        await page.keyboard.press("Tab");
        expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
        await page.keyboard.press("Shift+Tab");
        await expect(dialog).toHaveCSS("opacity", "1");
        await page.screenshot({ path: testInfo.outputPath("decision.png") });
        await expect(dialog.locator('[data-action="ask:plan:0"]')).toBeEnabled();
        sql`UPDATE sh_outbound SET createdAt=createdAt+1 WHERE questionId='plan'`;
        await update();
        await expect(dialog.locator('[data-action="ask:plan:0"]')).toBeDisabled();
        await expect(dialog.getByRole("alert")).toContainText("changed");
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await pinned.getByRole("button").click();
        l.questions.close("plan", "elsewhere");
        await update();
        await expect(dialog.locator('[data-action="ask:plan:0"]')).toBeDisabled();
        await dialog.getByRole("button", { name: "Close" }).click();
        expect((await target.boundingBox())!.y).toBe(before);
        await root.locator(".activity-project select").selectOption("release");
        await root.locator(".activity-filters select").selectOption(role.roleId);
        await expect(root.locator(".activity-range")).toContainText("0 here · 3 in other scopes");
        await root.getByRole("button", { name: "View all" }).click();
        await expect(target).toBeVisible();
        await expect(page).toHaveURL(/view=activity&filter=needs$/);
        if (mobile) {
          await target.click();
          const undo = page.locator(".decision-undo");
          await expect(undo).toBeVisible();
          const bounds = (await undo.boundingBox())!;
          expect(bounds.y + bounds.height).toBeLessThanOrEqual((await page.locator(".mobile-tabs").boundingBox())!.y);
          await page.screenshot({ path: testInfo.outputPath("undo.png") });
          await undo.getByRole("button").click();
          await expect(undo).toBeHidden();
          await page.evaluate(() => localStorage.setItem("pip.locale", "zh"));
          await page.reload();
          await expect(root.locator(".decision-bar")).toContainText("阻塞决策");
          await page.screenshot({ path: testInfo.outputPath("zh.png") });
        }
        expect(writes).toEqual([]);
        expect(faults).toEqual([]);
      } finally {
        await page.goto("about:blank").catch(() => {});
        await server.close();
      }
    });
  });
}
