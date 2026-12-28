import { writeLineage } from "../src/review-independence.ts";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { PrWatchService, type PrWatchDeps, type PrWatchStuckAlert } from "../src/pr-watch.ts";
import type { EvidenceResult } from "../src/pr-evidence.ts";
import type { SqlExecutor } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import { buildAuthorIsolatedBlindReviewPrompt, selectBlindReviewerAgent } from "../src/pr-blind-review.ts";
import { configureAndBind, ownerStub, pairFakeConnector, postEvent, resetLedgerState, waitWhileOutboundPending } from "./helpers.ts";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

const SAMPLE_HEAD = "a".repeat(40);
const SAMPLE_NEXT_HEAD = "b".repeat(40);
const SAMPLE_PR_URL = ["https:", "", "github.com", "example", "project", "pull", "42"].join("/");

describe("052_pr_watch_stuck_and_review — Stage 4 PR Watch Stuck Card & Blind Review", () => {
  it("excludes Codex after handoff to Claude and a second independent writer", () => {
    const authors = writeLineage([
      {agent:"claude-code",mode:"write",lineageEngines:["codex","claude-code"],requestedModel:"sonnet"},
      {agent:"opencode",mode:"write",requestedModel:"deepseek-chat"},
      {agent:"pi",mode:"readonly"},
    ]);
    const agents=["codex","claude-code","pi","opencode","agentica"];
    const models=new Map([["pi","anthropic/claude-opus-4-6"],["agentica","gemini-2.5-pro"]]);
    expect(selectBlindReviewerAgent("claude-code",agents,authors,models)).toMatchObject({
      agent:"agentica", independence:{cleanSession:true,distinctEngine:true,outsideWriteLineage:false},
    });
    expect(selectBlindReviewerAgent("claude-code",agents.slice(0,2),authors)?.independence)
      .toMatchObject({cleanSession:true,distinctEngine:false,outsideWriteLineage:false});
  });

  it("selects a cross-engine blind reviewer when available and strips author reasoning", () => {
    expect(selectBlindReviewerAgent("claude-code", ["claude-code", "codex"])).toEqual({
      agent: "codex",
      crossEngine: true,
      independence: {cleanSession:true,distinctEngine:true,distinctModelFamily:false,outsideWriteLineage:false,baselineVerified:false},
    });
    expect(selectBlindReviewerAgent("codex", ["codex", "claude-code", "pi"])).toEqual({
      agent: "claude-code",
      crossEngine: true,
      independence: {cleanSession:true,distinctEngine:true,distinctModelFamily:false,outsideWriteLineage:false,baselineVerified:false},
    });
    // Single-engine fallback uses a clean readonly session (`crossEngine: false`)
    expect(selectBlindReviewerAgent("pi", ["pi"])).toEqual({
      agent: "pi",
      crossEngine: false,
      independence: {cleanSession:true,distinctEngine:false,distinctModelFamily:false,outsideWriteLineage:false,baselineVerified:false},
    });
    expect(selectBlindReviewerAgent("pi", [])).toBeNull();

    const prompt = buildAuthorIsolatedBlindReviewPrompt({
      prUrl: SAMPLE_PR_URL,
      prNumber: 42,
      diff: {
        headSha: SAMPLE_HEAD,
        baseSha: "c".repeat(40),
        parentCount: 1,
        filesChanged: 1,
        changedFiles: ["src/auth.ts"],
        patch: "@@ -1,2 +1,3 @@\n+export const check = true;",
        truncated: false,
      },
    });
    expect(prompt).toContain("零上下文 PR 盲审");
    expect(prompt).toContain("src/auth.ts");
    expect(prompt).toContain("+export const check = true;");
  });

  it("emits at most one stuck consent card per (watchId, head) after threshold without auto-merging, and resets on new head", async () => {
    const alerts: PrWatchStuckAlert[] = [];
    await runInDurableObject(ownerStub(), async (raw) => {
      const instance = raw as unknown as Steward & {
        sql: SqlExecutor;
        ctx: { storage: { transactionSync<T>(fn: () => T): T } };
      };
      const sql = instance.sql.bind(instance);
      let nowMs = 1_000_000;
      let currentEvidence: EvidenceResult = {
        ok: true,
        evidence: { head: SAMPLE_HEAD, state: "waiting", checks: 2, failed: 0, pending: 2 },
      };

      const deps: PrWatchDeps = {
        sql,
        tx: (fn) => instance.ctx.storage.transactionSync(fn),
        now: () => nowMs,
        threadExists: (id) => id === "t_stuck_1",
        read: async () => currentEvidence,
        notify: async () => {},
        notifyStuck: async (alert) => {
          alerts.push(alert);
        },
        stuckThresholdMs: 2 * 3_600_000,
      };
      const service = new PrWatchService(deps);
      service.create({ id: "w_stuck_1", threadId: "t_stuck_1", url: SAMPLE_PR_URL });

      // 1. Initial check at t=0 -> stateSince recorded, not stuck yet
      await service.tick();
      expect(alerts).toHaveLength(0);

      // 2. +1 hour -> still below 2h threshold
      nowMs += 3_600_000;
      await service.tick();
      expect(alerts).toHaveLength(0);

      // 3. +2h 5m -> crosses 2h threshold -> emits stuck alert ONCE
      nowMs += 3_900_000;
      await service.tick();
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.head).toBe(SAMPLE_HEAD);
      expect(alerts[0]!.reason).toContain("pending");

      // 4. +3h on same head -> deduplicated (`stuckNotifiedHead === SAMPLE_HEAD`)
      nowMs += 3_600_000;
      await service.tick();
      expect(alerts).toHaveLength(1);

      // 5. New commit pushed (`SAMPLE_NEXT_HEAD`) resets `stateSince` and `stuckNotifiedHead`
      currentEvidence = {
        ok: true,
        evidence: { head: SAMPLE_NEXT_HEAD, state: "waiting", checks: 2, failed: 0, pending: 2 },
      };
      nowMs += 900_000;
      await service.tick();
      expect(alerts).toHaveLength(1);

      nowMs += 2 * 3_600_000 + 60_000;
      await service.tick();
      expect(alerts).toHaveLength(2);
      expect(alerts[1]!.head).toBe(SAMPLE_NEXT_HEAD);
    });
  });

  it("handles stuck consent card probe/cancel taps and refuses octopus merges during zero-checkout blind review", async () => {
    const connector = await pairFakeConnector("mac-studio", {
      repos: [{ repoId: "/srv/repo-a", name: "repo-a" }],
      agents: ["claude-code", "codex", "pi"],
      autorun: false,
    });
    connector.gitPrDiff = true;
    let simulateOctopus = true;
    connector.gitPrDiffResponder = () =>
      simulateOctopus
        ? { ok: false, code: "octopus_merge_refused", message: "PR commit has 3 parents" }
        : {
            ok: true,
            diff: {
              headSha: SAMPLE_HEAD,
              baseSha: "d".repeat(40),
              parentCount: 2,
              filesChanged: 2,
              changedFiles: ["src/core.ts", "test/core.test.ts"],
              patch: "@@ -10,2 +10,4 @@\n+export function safeCheck() { return 1; }",
              truncated: false,
            },
          };
    await connector.connect();

    // Dispatch an initial author worker on `claude-code` so the Thread has repo + authorAgent context
    const d = await ownerStub().dispatchForTest({
      prompt: "Author PR work",
      repoRef: "repo-a",
      newTitle: "Auth Refactor PR",
      agent: "claude-code",
    });
    expect(d.kind).toBe("dispatched");
    if (d.kind !== "dispatched") throw new Error("expected dispatch");
    const [authorCmd] = await connector.waitForCmds(1);
    const authorWorkerId = String((authorCmd!.args as Record<string, unknown>).workerId);
    connector.send({ t: "cmd_ack", re: authorCmd!.id, status: "accepted" });
    connector.send({ t: "cmd_result", re: authorCmd!.id, ok: true, data: { sessionId: authorWorkerId } });
    await connector.emit("started", authorWorkerId, { sessionId: authorWorkerId });
    await connector.emit("report", authorWorkerId, {
      type: "report",
      status: "done",
      summary: "Author claims everything is fine",
    });
    await connector.emit("settled", authorWorkerId, { type: "settled", outcome: "reported" });

    // Create a PR watch on that thread and test octopus merge refusal first
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const watches = (instance as unknown as { prWatches: PrWatchService }).prWatches;
      watches.create({
        id: "pw_blind_1",
        threadId: d.threadId,
        url: SAMPLE_PR_URL,
      });
    });

    const octoOutcome = await runInDurableObject(ownerStub(), (instance: Steward) =>
      instance.runBlindPrReviewForWatch("pw_blind_1"),
    );
    expect(octoOutcome.ok).toBe(false);
    if (!octoOutcome.ok) {
      expect(octoOutcome.code).toBe("octopus_merge_refused");
    }

    // Now switch responder to normal 2-parent PR, emit stuck card, and tap `prstuck:pw_blind_1:probe`!
    simulateOctopus = false;
    const cardMsgId = "prstuck:pw_blind_1:" + SAMPLE_HEAD;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await (instance as unknown as {
        enqueueOutbound: (arg: Record<string, unknown>) => Promise<unknown>;
      }).enqueueOutbound({
        id: cardMsgId,
        kind: "card",
        to: "owner",
        threadId: d.threadId,
        urgency: "push",
        card: {
          text: "PR stalled",
          buttons: [
            { label: "派发只读探针诊断", action: "prstuck:pw_blind_1:probe", primary: true },
            { label: "取消此 PR 跟进", action: "prstuck:pw_blind_1:cancel" },
          ],
        },
      });
    });
    await waitWhileOutboundPending();

    const probeTapRes = await postEvent({
      cardMsgId,
      action: "prstuck:pw_blind_1:probe",
    });
    expect(probeTapRes.status).toBe(200);

    // Connector receives a cross-engine (`codex`, NOT `claude-code`) readonly sibling `start_worker`
    // whose prompt contains the diff and does NOT contain `"Author claims everything is fine"`!
    const cmds = await connector.waitForCmds(2);
    const reviewCmd = cmds[1]!;
    const reviewArgs = reviewCmd.args as Record<string, unknown>;
    expect(reviewArgs.agent).toBe("codex");
    expect(reviewArgs.mode).toBe("readonly");
    expect(String(reviewArgs.prompt)).toContain("src/core.ts");
    expect(String(reviewArgs.prompt)).not.toContain("Author claims everything is fine");

    // A superseded Codex author can be known only from the successor's
    // cumulative lineage. A newer readonly worker cannot replace that evidence.
    const afterHandoff = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const sql = (instance as unknown as {sql:SqlExecutor}).sql.bind(instance);
      const evidence = () => sql`SELECT * FROM sh_pr_blind_review WHERE watchId='pw_blind_1'`;
      const original = evidence();
      expect(original).toMatchObject([{reviewerAgent:"codex",status:"dispatched"}]);
      sql`UPDATE sh_worker SET lineageEnginesJson='["codex","claude-code"]' WHERE workerId=${authorWorkerId}`;
      sql`UPDATE sh_worker SET workerRelation='relay' WHERE workerId=${String(reviewArgs.workerId)}`;
      // Only the new plan knows the watched head. Its verified baseline
      // must not be retroactively attributed to the original worker.
      sql`UPDATE sh_pr_watch SET head=${SAMPLE_HEAD} WHERE id='pw_blind_1'`;
      const plan = await instance.runBlindPrReviewForWatch("pw_blind_1");
      expect(evidence()).toEqual(original);
      return plan;
    });
    expect(afterHandoff).toMatchObject({ok:true,reviewer:{agent:"pi",independence:{
      distinctEngine:true,cleanSession:true,distinctModelFamily:false,outsideWriteLineage:false,baselineVerified:true,
    }}});
    const replay = await ownerStub().runBlindPrReviewForWatch("pw_blind_1", {
      dispatchReadonlyWorker:true, provenanceMsgId:"repeat-probe",
    });
    expect(replay).toMatchObject({ok:true,dispatchedWorkerId:reviewArgs.workerId,
      reviewer:{agent:"codex",crossEngine:true,independence:{distinctEngine:true,baselineVerified:false}},
      record:{reviewerAgent:"codex",status:"dispatched"}});
    const replies = () => runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as {sql:SqlExecutor}).sql.bind(instance);
      return sql<{payload:string}>`SELECT payload FROM sh_outbound WHERE threadId=${d.threadId}
        AND kind='text' AND payload LIKE '%零检出只读探针%' ORDER BY rowid`.map(row=>row.payload);
    });
    await waitWhileOutboundPending();
    const before = await replies();
    expect((await postEvent({cardMsgId,action:"prstuck:pw_blind_1:probe"})).status).toBe(200);
    await waitWhileOutboundPending();
    const after = await replies();
    expect(after).toHaveLength(before.length+1);
    expect(after.at(-1)).toContain("codex，worker "+String(reviewArgs.workerId));
    expect(after.at(-1)).not.toContain("pi，worker");
    // Tapping cancel cancels the watch deterministically
    const cancelTapRes = await postEvent({
      cardMsgId,
      action: "prstuck:pw_blind_1:cancel",
    });
    expect(cancelTapRes.status).toBe(200);
    const finalWatchStatus = await runInDurableObject(ownerStub(), (instance: Steward) =>
      (instance as unknown as { prWatches: PrWatchService }).prWatches.get("pw_blind_1")?.status,
    );
    expect(finalWatchStatus).toBe("cancelled");
    connector.close();
  });
});
