import { expect, test } from "@playwright/test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import WebSocket from "ws";
import { startBrowserTestServer } from "./server-fixture.ts";

test.use({ launchOptions: { args: [] } });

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
    let prompted = false;
    page.once("dialog", async d => { prompted = true; await d.dismiss(); });
    await approval.click();
    expect(prompted).toBe(true);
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
    await root.locator('[data-action="review-changes"]').click();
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
    page.once("dialog", d => d.dismiss());
    await review.locator('[data-action^="racepick:"]').first().click();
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
    const otto = review.getByRole("button", { name: "Ask Otto to revise" });
    const error = review.locator(".review-comments [role=alert]");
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
    version = "duplicate";
    const before = reads.length;
    await otto.click();
    await expect.poll(() => reads.length).toBe(before + 1);
    await expect(error).toContainText("Stale diff");
    expect(reviews).toHaveLength(0);
    version = "moved";
    let relocation = "";
    page.once("dialog", async d => { relocation = d.message(); await d.dismiss(); });
    await otto.click();
    await expect.poll(() => relocation).toContain("1 → 8");
    await expect(editor).toHaveValue("Handle missing values");
    expect(reviews).toHaveLength(0);
    page.once("dialog", d => d.accept());
    await review.getByRole("button", { name: "Send to original Agent" }).click();
    await expect(error).toContainText("Stale diff");
    await expect(editor).toHaveValue("Handle missing values");
    expect(commands).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ route: "direct", anchors: [{ line: 8, oldPath: "old.ts" }] });
    await server.scriptModel(fauxAssistantMessage([fauxText("Please confirm the revision plan.")]));
    page.once("dialog", d => d.accept());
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
