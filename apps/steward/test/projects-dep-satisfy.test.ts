// ADR-0025 Stage 2 Step 2 regression tests (§5.2.1 & §5.2.2):
// - `report_done`: single write Worker (ungated vs quality-gated), readonly/committee/leg exclusions,
//   non-retroactive `createdAt < eventAt`, `split`/`pipeline` premerge pass, and `race` winner pick.
// - `pr_merged`: `no_merge_observer` warning, `PrWatchService` merged observation across Threads,
//   GitHub & GitLab merge webhooks (`depSignal`), mixed-case repo matching without changing `externalRef`,
//   zero Home/Role wakes on merge webhooks, and `pausedUntil` -> `depOnly` replay causal timestamping.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { EvidenceResult, PrEvidence } from "../src/pr-evidence.ts";
import type { PrWatchService } from "../src/pr-watch.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, pairFakeConnector, resetLedgerState, webLogin } from "./helpers.ts";

const BASE = `${"https"}://example.com`;
const SERVER_AUTH = { "content-type": "application/json", Authorization: "Bearer test-server-key-not-a-secret" };
const httpsUrl = (host: string, path: string) => `${"https"}://${host}/${path}`;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function signGitHub(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return `sha256=${[...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function browser() {
  const cookie = await webLogin();
  const { csrf } = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as { csrf: string };
  const headers = { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf };
  return { post: (path: string, body: unknown) => SELF.fetch(`${BASE}/app/api/${path}`, { method: "POST", headers, body: JSON.stringify(body) }) };
}

describe("ADR-0025 Stage 2 Step 2: deterministic report_done and pr_merged satisfaction triggers", () => {
  it("uses the report event timestamp when a connector delivers an older report after edge creation", async () => {
    const mac = await pairFakeConnector("mac-delayed-report", {
      autorun: false, agents: ["pi"],
      repos: [{ repoId: "repo-delayed", name: "delayed", remote: "git@github.com:acme/delayed.git" }],
    });
    await mac.connect();
    const upstream = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      return ledger.threads.create({ title: "Current milestone", goal: "" }).threadId;
    });
    const outcome = await ownerStub().dispatchForTest({ prompt: "Implement milestone", repoRef: "delayed", threadId: upstream, mode: "write" });
    if (outcome.kind !== "dispatched") throw new Error(`Unexpected dispatch: ${outcome.kind === "refused" ? outcome.reason : outcome.kind}`);
    const edge = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const down = ledger.threads.create({ title: "Next milestone", goal: "" });
      return ledger.deps.add({ threadId: down.threadId, dependsOnThreadId: outcome.threadId, createdBy: "user:m1" });
    });
    await mac.emit("report", outcome.workerId, { ts: edge.createdAt - 1, status: "done", summary: "Previous milestone" });
    await mac.waitForEventsAck(outcome.workerId);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.applyPendingEvents();
      expect(ledger.workers.reportsForWorker(outcome.workerId).at(-1)?.summary).toBe("Previous milestone");
      expect(ledger.deps.get(edge.edgeId)?.status).toBe("blocking");
    });
    await mac.emit("report", outcome.workerId, { ts: edge.createdAt + 1, status: "done", summary: "New milestone" });
    await mac.waitForEventsAck(outcome.workerId);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.applyPendingEvents();
      expect(ledger.deps.get(edge.edgeId)?.satisfiedAt).toBe(edge.createdAt + 1);
    });
  });

  it("satisfies report_done only on post-edge write Worker done (after gate), split/pipeline premerge pass, and gated race winner", async () => {
    const mac = await pairFakeConnector("mac-sat", {
      autorun: false, agents: ["pi", "codex"],
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    mac.patchRelay = true;
    mac.premergeVerify = true;
    await mac.connect();

    let tUp = "";
    let tDown = "";
    let edgeId = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      tUp = ledger.threads.create({ title: "Upstream API", goal: "" }).threadId;
      tDown = ledger.threads.create({ title: "Downstream Consumer", goal: "" }).threadId;
      edgeId = ledger.deps.add({ threadId: tDown, dependsOnThreadId: tUp, satisfyOn: "report_done", createdBy: "user:m1" }).edgeId;
    });

    // 1. Readonly worker `done` report NEVER satisfies `report_done`
    const roStart = await ownerStub().dispatchForTest({ prompt: "Readonly check", repoRef: "core", threadId: tUp, mode: "readonly" });
    expect(roStart.kind).toBe("dispatched");
    const roWid = roStart.kind === "dispatched" ? roStart.workerId : "";
    await mac.emit("started", roWid, { sessionId: "s_ro" });
    await mac.emit("report", roWid, { status: "done", summary: "Readonly finished" });
    await mac.emit("settled", roWid, { outcome: "ok" });
    await ownerStub().drainWakes();
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.deps.get(edgeId)?.status).toBe("blocking");
    });

    // 2. Quality-gated write worker: `blocked` report & `pending_review` hold stay blocking; `releaseGatedDoneReport` satisfies
    const gatedStart = await ownerStub().dispatchForTest({
      prompt: "Gated write implementation", repoRef: "core", threadId: tUp,
      mode: "write", recipe: "gated-standard", contract: { verifyCommands: ["pnpm test"] },
    });
    expect(gatedStart.kind).toBe("dispatched");
    const gatedWid = gatedStart.kind === "dispatched" ? gatedStart.workerId : "";
    await mac.emit("started", gatedWid, { sessionId: "s_gw", branch: "otto/gated-up" });
    await mac.emit("report", gatedWid, { status: "blocked", summary: "Need input", question: "Continue?" });
    await ownerStub().drainWakes();
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      expect((instance as unknown as { ledger: Steward["ledger"] }).ledger.deps.get(edgeId)?.status).toBe("blocking");
    });

    await mac.emit("report", gatedWid, {
      status: "done", summary: "Implemented API",
      git: { branch: "otto/gated-up", base: "abc1234", commit: "2222222", dirty: 0 },
      gateReceipt: { passed: true, summary: "1/1 passed", commands: [{ command: "pnpm test", exitCode: 0, durationMs: 10 }] },
    });
    await mac.waitForEventsAck(gatedWid);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.applyPendingEvents();
      expect(ledger.workers.get(gatedWid)?.gateStatus).toBe("pending_review");
      expect(ledger.deps.get(edgeId)?.status).toBe("blocking");

      ledger.workers.releaseGatedDoneReport(gatedWid);
      const sat = ledger.deps.get(edgeId)!;
      expect(sat.status).toBe("satisfied");
      expect(sat.satisfiedReason).toBe(`report:${gatedWid}:3`);
      expect(ledger.deps.statusOf(tDown).depStatus).toBe("ready");
      expect(ledger.timeline.list(tDown).some((n) => n.text.includes("依赖已全部满足"))).toBe(true);

      // Adding a new edge AFTER tUp already finished is not retroactively satisfied
      const tLate = ledger.threads.create({ title: "Late Downstream", goal: "" }).threadId;
      const lateEdge = ledger.deps.add({ threadId: tLate, dependsOnThreadId: tUp, satisfyOn: "report_done", createdBy: "user:m2" });
      expect(lateEdge.status).toBe("blocking");
      const retroAttempt = ledger.deps.satisfyByReportDone({ upstreamThreadId: tUp, eventAt: lateEdge.createdAt, satisfiedReason: "report:retro:1" });
      expect(retroAttempt.satisfied).toHaveLength(0);
      expect(ledger.deps.get(lateEdge.edgeId)?.status).toBe("blocking");
    });

    // 3. `split` parallel group: individual leg reports do NOT satisfy; `premerge_verify` pass satisfies with `group:<groupId>`
    let tSplitUp = "";
    let splitEdgeId = "";
    let splitGroupId = "";
    let splitLegs: string[] = [];
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      tSplitUp = ledger.threads.create({ title: "Split Upstream", goal: "" }).threadId;
      const tSplitDown = ledger.threads.create({ title: "Split Downstream", goal: "" }).threadId;
      splitEdgeId = ledger.deps.add({ threadId: tSplitDown, dependsOnThreadId: tSplitUp, createdBy: "user:s1" }).edgeId;
      const planOut = await dispatcher.dispatchPlan({
        topology: "split", repoRef: "core", threadId: tSplitUp,
        legs: [
          { legId: "a", prompt: "Leg A", contract: { inScope: ["src/a/**"] } },
          { legId: "b", prompt: "Leg B", contract: { inScope: ["src/b/**"] } },
        ],
        provenance: "user:s2", cmdId: "test:split:sat",
      });
      expect(planOut.kind).toBe("dispatched");
      if (planOut.kind === "dispatched") {
        splitGroupId = planOut.groupId;
        splitLegs = planOut.legs.map((l) => l.workerId);
      }
    });

    const samplePatch = "diff --git a/src/a/x.ts b/src/a/x.ts\n--- /dev/null\n+++ b/src/a/x.ts\n@@ -0,0 +1 @@\n+export const x = 1;\n";
    const patchSha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(samplePatch)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    mac.exportPatchResponder = (req) => ({
      ok: true,
      export: {
        workerId: String(req.workerId), baseSha: "a".repeat(40), headSha: "b".repeat(40),
        files: [{ path: "src/a/x.ts", status: "A", insertions: 1, deletions: 0 }],
        patch: samplePatch, byteLength: samplePatch.length, sha256: patchSha, truncated: false,
      },
    });
    mac.premergeVerifyResponder = () => ({
      ok: true,
      result: { passed: true, headSha: "c".repeat(40), combinedPatch: samplePatch, combinedFiles: [{ path: "src/a/x.ts", status: "A" }], summary: "Clean merge" },
    });
    for (const wid of splitLegs) {
      await mac.emit("started", wid, { sessionId: `s_${wid}`, branch: `otto/${wid}` });
      await mac.emit("report", wid, { status: "done", summary: "Leg done", git: { branch: `otto/${wid}`, base: "a".repeat(40), commit: "b".repeat(40), dirty: 0 } });
    }
    for (const wid of splitLegs) {
      await mac.waitForEventsAck(wid);
    }
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.applyPendingEvents();
      expect(ledger.deps.get(splitEdgeId)?.status).toBe("blocking");
    });
    for (const wid of splitLegs) {
      await mac.emit("settled", wid, { outcome: "reported" });
    }
    for (const wid of splitLegs) {
      await mac.waitForEventsAck(wid);
    }
    const splitDeadline = Date.now() + 5000;
    for (;;) {
      await ownerStub().drainWakes();
      const status = await runInDurableObject(ownerStub(), (instance: Steward) => {
        const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
        return ledger.deps.get(splitEdgeId)?.status;
      });
      if (status === "satisfied" || Date.now() >= splitDeadline) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const edge = ledger.deps.get(splitEdgeId)!;
      expect(edge.status).toBe("satisfied");
      expect(edge.satisfiedReason).toBe(`group:${splitGroupId}`);
    });

    // 4. `race` group: unpicked or winner with pending gate does NOT satisfy; valid write winner satisfies
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);

      const tRaceBad = ledger.threads.create({ title: "Race Gated Winner", goal: "" }).threadId;
      const tRaceBadDown = ledger.threads.create({ title: "Down Bad", goal: "" }).threadId;
      const eRaceBad = ledger.deps.add({ threadId: tRaceBadDown, dependsOnThreadId: tRaceBad, createdBy: "user:r1" });
      ledger.workers.register({ workerId: "w_rg1", threadId: tRaceBad, deviceId: mac.deviceId, repoId: "repo-core", agent: "pi", mode: "write", cmdId: "c_rg1", workerRelation: "parallel_leg" });
      sql`INSERT INTO sh_report (workerId, seq, threadId, status, summary, receivedAt) VALUES ('w_rg1', 1, ${tRaceBad}, 'done', 'Candidate 1', ${Date.now()})`;
      ledger.workers.setGateState("w_rg1", { gateStatus: "pending_review" });
      ledger.parallelGroups.create({ groupId: "pgrp_race_bad", threadId: tRaceBad, repoRef: "core", topology: "race", status: "running", legWorkerIds: ["w_rg1"], verifyCommands: [] });
      ledger.parallelGroups.setWinner("pgrp_race_bad", "w_rg1");
      expect(ledger.deps.get(eRaceBad.edgeId)?.status).toBe("blocking");

      const tRaceOk = ledger.threads.create({ title: "Race Valid Winner", goal: "" }).threadId;
      const tRaceOkDown = ledger.threads.create({ title: "Down Ok", goal: "" }).threadId;
      const eRaceOk = ledger.deps.add({ threadId: tRaceOkDown, dependsOnThreadId: tRaceOk, createdBy: "user:r2" });
      ledger.workers.register({ workerId: "w_rok1", threadId: tRaceOk, deviceId: mac.deviceId, repoId: "repo-core", agent: "pi", mode: "write", cmdId: "c_rok1", workerRelation: "parallel_leg" });
      ledger.workers.register({ workerId: "w_rok2", threadId: tRaceOk, deviceId: mac.deviceId, repoId: "repo-core", agent: "codex", mode: "write", cmdId: "c_rok2", workerRelation: "parallel_leg" });
      sql`INSERT INTO sh_report (workerId, seq, threadId, status, summary, receivedAt) VALUES ('w_rok1', 1, ${tRaceOk}, 'done', 'Winner solution', ${Date.now()})`;
      ledger.parallelGroups.create({ groupId: "pgrp_race_ok", threadId: tRaceOk, repoRef: "core", topology: "race", status: "running", legWorkerIds: ["w_rok1", "w_rok2"], verifyCommands: [] });
      expect(ledger.deps.get(eRaceOk.edgeId)?.status).toBe("blocking");

      ledger.parallelGroups.setWinner("pgrp_race_ok", "w_rok1");
      const satRace = ledger.deps.get(eRaceOk.edgeId)!;
      expect(satRace.status).toBe("satisfied");
      expect(satRace.satisfiedReason).toBe("group:pgrp_race_ok:winner:w_rok1");
    });
  });

  it("emits no_merge_observer warning and satisfies pr_merged via PrWatchService, mixed-case webhooks, and depOnly paused replay without waking Home or Role", async () => {
    const { post } = await browser();

    let tUp = "";
    let tWatchHost = "";
    let tDownWatch = "";
    let tDownGh = "";
    let tDownGl = "";
    let tDownPausedPre = "";
    let tDownPausedLate = "";

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      tUp = ledger.threads.create({ title: "PR Upstream", goal: "" }).threadId;
      tWatchHost = ledger.threads.create({ title: "Separate Watch Thread", goal: "" }).threadId;
      tDownWatch = ledger.threads.create({ title: "Downstream Watch", goal: "" }).threadId;
      tDownGh = ledger.threads.create({ title: "Downstream GitHub", goal: "" }).threadId;
      tDownGl = ledger.threads.create({ title: "Downstream GitLab", goal: "" }).threadId;
      tDownPausedPre = ledger.threads.create({ title: "Downstream Paused Pre", goal: "" }).threadId;
      tDownPausedLate = ledger.threads.create({ title: "Downstream Paused Late", goal: "" }).threadId;
    });

    // 1. Adding `pr_merged` without watch or inbound source returns `warning: "no_merge_observer"`
    const pr44Url = httpsUrl("github.com", "Example-Org/Otto-Core/pull/44");
    const addNoObsRes = await post("thread-deps", {
      id: "req-pr-no-obs", action: "add", threadId: tDownWatch, dependsOnThreadId: tUp, satisfyOn: "pr_merged", prUrl: pr44Url,
    });
    expect(addNoObsRes.status).toBe(200);
    const noObsBody = (await addNoObsRes.json()) as { edge: { edgeId: string }; warning?: string };
    expect(noObsBody.warning).toBe("no_merge_observer");

    // 2. Active `watchGoal: "ci_pass"` watch still warns; `watchGoal: "merged"` watch clears warning and satisfies on merge
    let mockWatchState: PrEvidence["state"] = "success";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const watches = (instance as unknown as { prWatches: PrWatchService }).prWatches;
      (watches as unknown as { deps: { read: () => Promise<EvidenceResult> } }).deps.read = async () => ({
        ok: true,
        evidence: {
          state: mockWatchState,
          head: "deadbeef1234",
          checks: 3,
          failed: 0,
          pending: 0,
          ...(mockWatchState === "merged" ? { mergedAt: Date.now() + 1_000 } : {}),
        },
      });
      watches.create({ id: "watch_cipass_44", threadId: tWatchHost, url: pr44Url, watchGoal: "ci_pass" });
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.deps.hasMergeObserver("github:example-org/otto-core#pr:44")).toBe(false);

      watches.cancel("watch_cipass_44");
      watches.create({ id: "watch_merge_44", threadId: tWatchHost, url: pr44Url, watchGoal: "merged" });
      expect(ledger.deps.hasMergeObserver("github:example-org/otto-core#pr:44")).toBe(true);

      await watches.tick();
      expect(ledger.deps.get(noObsBody.edge.edgeId)?.status).toBe("blocking");

      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      sql`UPDATE sh_pr_watch SET nextCheckAt = 0 WHERE id = 'watch_merge_44'`;
      mockWatchState = "merged";
      await watches.tick();
      const satWatchEdge = ledger.deps.get(noObsBody.edge.edgeId)!;
      expect(satWatchEdge.status).toBe("satisfied");
      expect(satWatchEdge.satisfiedReason).toBe("pr:watch_merge_44");
    });

    // 3. Configure Role wildcard `pull_request` route + GitHub/GitLab inbound sources
    expect((await post("roles", { id: "req-role-pr", action: "seed_template", templateId: "pr-gatekeeper" })).status).toBe(200);
    const ghSecret = "gh-webhook-secret-test";
    const glSecret = "gl-webhook-secret-test";
    expect((await SELF.fetch(`${BASE}/api/inbound-sources`, { method: "POST", headers: SERVER_AUTH, body: JSON.stringify({ action: "configure", source: "github", secret: ghSecret }) })).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/api/inbound-sources`, { method: "POST", headers: SERVER_AUTH, body: JSON.stringify({ action: "configure", source: "gitlab", secret: glSecret }) })).status).toBe(200);

    const addGhDepRes = await post("thread-deps", {
      id: "req-pr-gh-88", action: "add", threadId: tDownGh, dependsOnThreadId: tUp,
      satisfyOn: "pr_merged", prUrl: httpsUrl("github.com", "example-org/otto-core/pull/88"),
    });
    expect(addGhDepRes.status).toBe(200);
    const ghDepBody = (await addGhDepRes.json()) as { edge: { edgeId: string }; warning?: string };
    expect(ghDepBody.warning).toBeUndefined();

    const addGlDepRes = await post("thread-deps", {
      id: "req-mr-gl-19", action: "add", threadId: tDownGl, dependsOnThreadId: tUp,
      satisfyOn: "pr_merged", prUrl: httpsUrl("gitlab.com", "acme-group/sub/service/-/merge_requests/19"),
    });
    expect(addGlDepRes.status).toBe(200);
    const glEdgeId = ((await addGlDepRes.json()) as { edge: { edgeId: string } }).edge.edgeId;

    // Actionable `opened` PR with mixed-case repo preserves mixed-case `externalRef` for Role aggregation
    const openedBody = JSON.stringify({
      action: "opened", number: 88, repository: { full_name: "Example-Org/Otto-Core" },
      pull_request: { number: 88, title: "Feat", merged: false, head: { sha: "111122223333" }, html_url: httpsUrl("github.com", "Example-Org/Otto-Core/pull/88") },
    });
    expect(
      (await SELF.fetch(`${BASE}/owner/in/github`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "deliv-open-88", "x-hub-signature-256": await signGitHub(ghSecret, openedBody) },
        body: openedBody,
      })).status,
    ).toBe(202);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray) => T[] }).sql.bind(instance);
      expect(ledger.threads.byExternalRef("github:Example-Org/Otto-Core#pr:88")).not.toBeNull();
      expect(ledger.deps.get(ghDepBody.edge.edgeId)?.status).toBe("blocking");
      sql`DELETE FROM sh_wake`;
    });

    // Unmerged `closed` PR does NOT satisfy
    const closedUnmerged = JSON.stringify({
      action: "closed", number: 88, repository: { full_name: "Example-Org/Otto-Core" },
      pull_request: { number: 88, title: "Feat", merged: false, head: { sha: "111122223333" } },
    });
    const unmergedRes = await SELF.fetch(`${BASE}/owner/in/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "deliv-close-unmerged", "x-hub-signature-256": await signGitHub(ghSecret, closedUnmerged) },
      body: closedUnmerged,
    });
    expect((await unmergedRes.json()) as Record<string, unknown>).toMatchObject({ status: "ignored" });
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.deps.get(ghDepBody.edge.edgeId)?.status).toBe("blocking");
    });

    // Merged `closed` PR with mixed-case `Example-Org/Otto-Core` satisfies lowercase `satisfyRef` and queues ZERO wakes
    const closedMerged = JSON.stringify({
      action: "closed", number: 88, repository: { full_name: "Example-Org/Otto-Core" },
      pull_request: { number: 88, title: "Feat", merged: true, head: { sha: "111122223333" } },
    });
    const mergedRes = await SELF.fetch(`${BASE}/owner/in/github`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "deliv-merge-88", "x-hub-signature-256": await signGitHub(ghSecret, closedMerged) },
      body: closedMerged,
    });
    expect(mergedRes.status).toBe(200);
    expect((await mergedRes.json()) as Record<string, unknown>).toMatchObject({ ok: true, status: "ignored", satisfiedEdges: 1 });

    // GitLab merged MR (`state: "merged"`) with mixed-case namespace satisfies `glEdgeId` and queues ZERO wakes
    const glMergedBody = JSON.stringify({
      object_kind: "merge_request", project: { path_with_namespace: "Acme-Group/Sub/Service" },
      object_attributes: {
        iid: 19, action: "close", state: "merged", title: "GL Feat", last_commit: { id: "aaaa1111" },
        url: httpsUrl("gitlab.com", "Acme-Group/Sub/Service/-/merge_requests/19"),
      },
    });
    const glMergedRes = await SELF.fetch(`${BASE}/owner/in/gitlab`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-gitlab-event": "Merge Request Hook", "x-gitlab-token": glSecret },
      body: glMergedBody,
    });
    expect((await glMergedRes.json()) as Record<string, unknown>).toMatchObject({ ok: true, status: "ignored", satisfiedEdges: 1 });

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray) => T[] }).sql.bind(instance);
      expect(ledger.deps.get(ghDepBody.edge.edgeId)?.status).toBe("satisfied");
      expect(ledger.deps.get(glEdgeId)?.status).toBe("satisfied");
      expect(sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_wake`[0]!.n).toBe(0);
    });

    // 4. Pause `github` -> pre-existing edge #91 vs post-webhook edge #92 -> replay satisfies #91 ONLY & queues ZERO wakes
    const prePausedEdgeRes = await post("thread-deps", {
      id: "req-pr-paused-91", action: "add", threadId: tDownPausedPre, dependsOnThreadId: tUp,
      satisfyOn: "pr_merged", prUrl: httpsUrl("github.com", "Example-Org/Otto-Core/pull/91"),
    });
    const edge91Id = ((await prePausedEdgeRes.json()) as { edge: { edgeId: string } }).edge.edgeId;

    expect((await SELF.fetch(`${BASE}/api/inbound-sources`, { method: "POST", headers: SERVER_AUTH, body: JSON.stringify({ action: "pause", source: "github", pausedUntil: Date.now() + 600_000 }) })).status).toBe(200);

    for (const num of [91, 92]) {
      const body = JSON.stringify({
        action: "closed", number: num, repository: { full_name: "Example-Org/Otto-Core" },
        pull_request: { number: num, title: `PR ${num}`, merged: true, head: { sha: `sha${num}0000` } },
      });
      const r = await SELF.fetch(`${BASE}/owner/in/github`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": `deliv-${num}`, "x-hub-signature-256": await signGitHub(ghSecret, body) },
        body,
      });
      expect(r.status).toBe(202);
      expect((await r.json()) as Record<string, unknown>).toMatchObject({ status: "paused_recorded", depOnly: true });
    }

    const latePausedEdgeRes = await post("thread-deps", {
      id: "req-pr-paused-92", action: "add", threadId: tDownPausedLate, dependsOnThreadId: tUp,
      satisfyOn: "pr_merged", prUrl: httpsUrl("github.com", "Example-Org/Otto-Core/pull/92"),
    });
    const edge92Id = ((await latePausedEdgeRes.json()) as { edge: { edgeId: string } }).edge.edgeId;

    await SELF.fetch(`${BASE}/api/inbound-sources`, { method: "POST", headers: SERVER_AUTH, body: JSON.stringify({ action: "pause", source: "github", pausedUntil: null }) });
    const replayRes = await SELF.fetch(`${BASE}/api/inbound-sources`, { method: "POST", headers: SERVER_AUTH, body: JSON.stringify({ action: "replay", source: "github" }) });
    expect(replayRes.status).toBe(200);
    expect(((await replayRes.json()) as { replayed: number }).replayed).toBe(2);

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray) => T[] }).sql.bind(instance);
      expect(ledger.deps.get(edge91Id)?.status).toBe("satisfied");
      expect(ledger.deps.get(edge92Id)?.status).toBe("blocking");
      expect(sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_wake`[0]!.n).toBe(0);
    });
  });
});
