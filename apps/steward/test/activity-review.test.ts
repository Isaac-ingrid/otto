import { env, runInDurableObject, SELF } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { configureAndBind, openBrowserSession, ownerStub, resetLedgerState } from "./helpers.ts";
import { MIGRATIONS, runMigrations, type SqlExecutor } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import type { Ledger } from "../src/ledger.ts";
import type { workspaceSnapshot } from "../src/workspace.ts";
import { needsWebPush } from "../src/quiet-policy.ts";
import { requiresReview, activityRows, canUndo, createUndoWindow, decisionVersion, liveDecision, mergeVisit, readyWorkers } from "../ui/activity-view.js";
import { comparison } from "../ui/diff-review-view.js";
import { parseDiffLines, splitPatchByFile, summarize } from "../ui/model.js";

it("084 upgrades a populated 083 database and leaves a single source of waiting facts", async () => {
  const stub = env.Steward.get(env.Steward.idFromName("upgrade-" + crypto.randomUUID()));
  await runInDurableObject(stub, (s: Steward) => {
    const sql = (s as unknown as { sql: SqlExecutor }).sql.bind(s);
    const tx = <T>(fn: () => T) => (s as unknown as { ctx: DurableObjectState }).ctx.storage.transactionSync(fn);
    runMigrations(sql, MIGRATIONS.filter(m => m.id < "084"), tx);
    sql`INSERT INTO sh_thread(threadId,title,state,lastActivityAt,createdAt) VALUES ('old','Legacy','idle',1,1)`;
    expect(sql`SELECT name FROM pragma_table_info('sh_thread') WHERE name='workflowRevision'`).toEqual([]);
    runMigrations(sql, MIGRATIONS, tx);
    runMigrations(sql, MIGRATIONS, tx);
    expect(sql`SELECT threadId,doneMeans,nextAction,workflowRevision FROM sh_thread`).toEqual([
      { threadId: "old", doneMeans: null, nextAction: null, workflowRevision: 0 },
    ]);
    expect(sql`SELECT name FROM pragma_table_info('sh_thread') WHERE name='waitingOn'`).toEqual([]);
    expect(sql`SELECT name FROM sqlite_master WHERE name = 'sh_item'`).toEqual([]);
  });
});

it("projects all nine waits and guards display-only updates, deferred actions and takeover", async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
  const { cookie, csrf, getJson, postJson } = await openBrowserSession();
  const tid = "t_flow";
  const origin = "https://example.com";
  const patch = (body: unknown, from = origin, token = csrf) => SELF.fetch(origin + "/app/api/threads/t_flow/workflow", {
    method: "PATCH", headers: { cookie, origin: from, "x-csrf-token": token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await runInDurableObject(ownerStub(), (s: Steward) => {
    const l = (s as unknown as { ledger: Ledger }).ledger;
    const sql = l.takeovers.sql;
    const now = Date.now();
    l.threads.create({ threadId: tid, title: "Workflow", goal: "read" });
    l.threads.create({ threadId: "t_up", title: "Upstream", goal: "read" });
    l.workers.register({ threadId: tid, workerId: "w_hold", deviceId: "dev", agent: "pi", mode: "readonly" });
    sql`UPDATE sh_worker SET state='idle', lastOutcome='error:rate_limited', gateStatus='pending_review'
      WHERE workerId='w_hold'`;
    l.cooldowns.record({ deviceId: "dev", agent: "pi", workerId: "w_hold", limitedUntil: now + 600000 });
    sql`INSERT INTO sh_thread_dep(edgeId,threadId,dependsOnThreadId,createdAt,createdBy)
      VALUES ('dep_1',${tid},'t_up',${now},'user')`;
    sql`INSERT INTO sh_pr_watch(id,threadId,url,status,createdAt,expiresAt,intervalMs,nextCheckAt)
      VALUES ('pr1',${tid},'https://github.com/a/b/pull/1','active',${now},${now+600000},30000,${now+30000})`;
    l.parallelGroups.create({ groupId: "g", threadId: tid, topology: "race", repoRef: "repo", status: "completed" });
    l.questions.insert({ threadId: tid, qid: "race:g", text: "pick" });
    l.questions.insert({ threadId: tid, qid: "q_plain", text: "plain" });
    l.questions.insert({ threadId: tid, qid: "q_route", text: "route", deferredActionJson: '{"secret":"do-not-leak"}',
      candidates: [{ threadId: tid, label: "route" }] });
    l.outbound.enqueue({ kind: "card", to: "owner", id: "ask:route", threadId: tid, urgency: "push",
      card: { text: "route", buttons: [{ label: "route", action: "ask:q_route:0" }] } });
    sql`UPDATE sh_outbound SET status='sent',providerMsgId=id WHERE id='ask:route'`;
    sql`INSERT INTO sh_owner_takeover(takeoverId,threadId,workerId,deviceId,repoId,branch,status,createdAt,updatedAt)
      VALUES ('take',${tid},'w_hold','dev','repo','work','ACTIVE',${now},${now})`;
  });
  const body = { doneMeans: "review", nextAction: "start_worker write", workflowRevision: 0 };
  expect((await patch(body, "https://wrong.invalid")).status).toBe(403);
  expect((await patch(body, origin, "wrong")).status).toBe(403);
  expect((await patch({ ...body, waitingOn: "text" })).status).toBe(400);
  expect((await patch({ ...body, nextAction: 5 })).status).toBe(400);
  expect((await patch(body)).status).toBe(200);
  expect((await patch(body)).status).toBe(409);
  const { data } = await getJson<ReturnType<typeof workspaceSnapshot>>("/app/api/workspace");
  const thread = data.threads.find(th => th.id === tid)!;
  expect(thread.workflow).toMatchObject({ ...body, workflowRevision: 1 });
  expect(thread.workers).toHaveLength(1);
  expect(thread.workers[0]).toMatchObject({ mode: "readonly", canTakeOver: false });
  expect(thread.workflow.waitingOn.map(w => w.kind).sort()).toEqual([
    "owner_question", "owner_approval", "dependency", "pr_external", "quota_cooldown",
    "machine_offline", "owner_takeover", "quality_gate", "race_pick",
  ].sort());
  expect(data.attention.find(c => c.id === "ask:route")).toMatchObject({ hasDeferredAction: true, readOnlyQuestion: false });
  expect(JSON.stringify(data)).not.toContain("do-not-leak");
  expect((await postJson("/app/api/actions", { id: "test_3865", cardId: "ask:route", action: "ask:q_route:0" })).status).toBe(409);
});

it("promotes only consent, intervention and failure, never report text or private messages", () => {
  const eligible = (id: string, questionId: string | null, payload: unknown = {}) =>
    needsWebPush({ kind: "card", id, questionId, payload: JSON.stringify(payload) });
  expect(eligible("notify:report:w:1", null, { card: { text: "pr_approve" } })).toBe(false);
  expect(eligible("notify:report:w:2", null, { card: { buttons: [{ action: "pr_approve" }] } })).toBe(true);
  expect(eligible("ask:q", "q")).toBe(true);
  expect(eligible("ask:threadless", null, { card: { buttons: [{ action: "ask:q_route:0" }] } })).toBe(true);
  expect(eligible("notify:resume_failed:c", null)).toBe(true);
  expect(eligible("race:g", null)).toBe(true);
  expect(eligible("race:g", "q", { private: true })).toBe(false);
});

const plain = { id: "ask:q", threadId: "t", kind: "question", hasDeferredAction: false, readOnlyQuestion: true,
  buttons: [{ action: "ask:q:0" }] };
it("counts local needs, external waits and ready threads independently of the active tab", () => {
  const thread = { id: "t", projectId: "p", ownerRoleId: "r", workers: [], state: "running",
    workflow: { waitingOn: [{ kind: "pr_external" }, { kind: "machine_offline" }] } };
  const snapshot = { threads: [thread, { ...thread, id: "u", workflow: { waitingOn: [{ kind: "owner_question" }] } }],
    attention: [plain, { ...plain, id: "ask:other", roleId: "other" }] };
  expect(activityRows(snapshot, "review", "p", "r")).toMatchObject({
    external: 1, counts: { needs: 1, running: 2, waiting: 2, review: 0, all: 2 }, rows: [],
  });
  const short = { ...plain, hasDeferredAction: true, title: "Route", body: [] };
  expect(requiresReview(short)).toBe(false);
  expect(requiresReview({ ...short, id: "roleurgent:sug_plan:1" })).toBe(true);
  expect(requiresReview({ ...short, body: ["launch_plan"] })).toBe(true);
  expect(requiresReview({ ...short, body: ["risk".repeat(40)] })).toBe(true);
  expect(liveDecision(snapshot, plain.id, decisionVersion({ ...plain, note: "New risk" }))).toBeNull();
});

it("locks slots while refreshing decisions and displaying new approvals immediately", () => {
  const thread = { id: "t", unread: true, state: "running", workers: [] };
  const snapshot = { threads: [thread], machines: [], attention: [plain, { ...plain, threadId: null, id: "ask:2" }] };
  expect(summarize(snapshot).needs).toBe(2);
  const { order } = mergeVisit(null, activityRows(snapshot, "needs", null).rows);
  const approval = { ...plain, id: "race:g" };
  const changed = { ...plain, at: 12 };
  const incoming = activityRows({ ...snapshot, attention: [approval, changed, { ...plain, id: "ask:3" }] }, "needs", null);
  expect(incoming.pinned).toEqual([approval]);
  const merged = mergeVisit(order, incoming.rows);
  expect(merged.slots.map((s: { key: string }) => s.key)).toEqual(order.map((s: { key: string }) => s.key));
  expect(merged.slots.find((s: { key: string }) => s.key === "card:ask:q")).toMatchObject({ stale: true });
  expect(merged.count).toBe(2);
  const newWorker = activityRows({ ...snapshot, threads: [{ ...thread, workers: [{ id: "later" }] }] }, "needs", null);
  const locked = mergeVisit(order, newWorker.rows);
  expect(locked.count).toBe(1);
  expect(locked.slots.find((r: { key: string }) => r.key === "thread:t").thread.workers).toEqual([]);
  expect(liveDecision(snapshot, plain.id, decisionVersion(changed))).toBeNull();
  expect(liveDecision({ ...snapshot, attention: [] }, plain.id)).toBeNull();
  expect(liveDecision({ ...snapshot, threads: [{ ...thread, frozen: true }] }, plain.id)).toBeNull();
  expect(canUndo(plain, "ask:q:0")).toBe(true);
  expect(canUndo({ ...plain, hasDeferredAction: true }, "ask:q:0")).toBe(false);
  for (const action of ["racepick:g:w", "depready:start", "pr_approve", "asknew:q", "skill_offer_accept"]) {
    expect(canUndo(plain, action)).toBe(false);
  }
});

it("cancels pending answers on hide, pagehide and offline without resume", () => {
  vi.useFakeTimers();
  try {
    const events = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const timer = createUndoWindow(events, doc, () => true, vi.fn());
    const submit = vi.fn();
    for (const reason of ["visibilitychange", "pagehide", "offline"]) {
      timer.stage(submit);
      if (reason === "visibilitychange") {
        doc.visibilityState = "hidden";
        doc.dispatchEvent(new Event(reason));
        doc.visibilityState = "visible";
      } else events.dispatchEvent(new Event(reason));
      vi.advanceTimersByTime(5000);
      expect(submit).not.toHaveBeenCalled();
    }
    timer.stage(submit);
    vi.advanceTimersByTime(4000);
    expect(submit).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("expires review candidates on read, age or takeover", () => {
  const thread = { unread: true, workers: [{ state: "idle", reportStatus: "done", outcome: "reported:done", lastEventAt: 1, gateStatus: "passed" }] };
  expect(readyWorkers(thread, 2)).toHaveLength(1);
  expect(readyWorkers({ ...thread, unread: false }, 2)).toHaveLength(0);
  expect(readyWorkers({ ...thread, frozen: true }, 2)).toHaveLength(0);
  expect(readyWorkers(thread, 8 * 86400000)).toHaveLength(0);
});

it("pairs changes within a hunk only, keeps file metadata and reports clipping", () => {
  const patch = "diff --git a/old b/new\nrename from old\nrename to new\n@@ -1,2 +1 @@\n-a\n-b\n+c\n@@ -3,0 +2 @@\n+d\n";
  const files = splitPatchByFile(patch + "diff --git a/u b/u\nnew file mode 100644\n--- /dev/null\n+++ b/u\n@@ -0,0 +1 @@\n+new\n" +
    "diff --git a/blob b/blob\nBinary files a/blob and b/blob differ\n");
  expect([...files.keys()]).toEqual(["new", "u", "blob"]);
  expect(parseDiffLines(files.get("blob")).lines.every(l => l.kind === "meta")).toBe(true);
  expect(parseDiffLines(files.get("u")).lines.at(-1)).toMatchObject({ kind: "add", newLine: 1 });
  expect(parseDiffLines(patch, 5).truncated).toBe(true);
  expect(parseDiffLines(patch).pairs.filter(p => !p.header).map(p => [p.left?.text, p.right?.text]))
    .toEqual([["-a", "+c"], ["-b", undefined], [undefined, "+d"]]);
});

it("distinguishes cross-machine races from overlapping complementary legs", () => {
  const thread = { workers: ["A", "B"].map(id => ({ id, deviceId: id, git: { base: id, changedFiles: ["shared", id] } })) };
  const members = thread.workers.map(w => ({ workerId: w.id }));
  const race = comparison(thread, { topology: "race", members });
  expect(race).toMatchObject({ differentBases: true, differentMachines: true });
  expect(race).not.toHaveProperty("overlap");
  const split = comparison(thread, { topology: "split", members, integration: { passed: false } });
  expect(split).toMatchObject({ overlap: ["shared"], integration: { passed: false } });
  expect(split).not.toHaveProperty("differentBases");
});
