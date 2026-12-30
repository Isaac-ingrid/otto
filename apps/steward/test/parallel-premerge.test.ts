import { createHash } from "node:crypto";
import { runInDurableObject } from "cloudflare:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  messageEvent,
  modelRequests,
  ownerStub,
  pairFakeConnector,
  postEvent,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
} from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

function makePatch(file: string, content: string): { patch: string; sha256: string } {
  const patch =
    `diff --git a/${file} b/${file}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${content}\n`;
  return { patch, sha256: createHash("sha256").update(patch, "utf8").digest("hex") };
}

describe("Stage 4 (057): Multi-Topology Parallel Fan-Out & Pre-Merge Integration Trial", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind();
  });

  it("refuses overlapping split inScope upfront, fans out non-overlapping cross-machine split legs, and runs premerge_verify barrier", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    mac.patchRelay = true;
    mac.premergeVerify = true;

    const win = await pairFakeConnector("win-pc", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-win", name: "otto" }],
    });
    win.patchRelay = true;

    const pMac = makePatch("src/api/routes.ts", "export const api = 1;");
    const pWin = makePatch("src/ui/panel.tsx", "export const ui = 2;");

    mac.exportPatchResponder = (req) => ({
      ok: true,
      export: {
        workerId: String(req.workerId),
        baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        files: [{ path: "src/api/routes.ts", status: "A", insertions: 1, deletions: 0 }],
        patch: pMac.patch,
        byteLength: pMac.patch.length,
        sha256: pMac.sha256,
        truncated: false,
      },
    });
    win.exportPatchResponder = (req) => ({
      ok: true,
      export: {
        workerId: String(req.workerId),
        baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        headSha: "cccccccccccccccccccccccccccccccccccccccc",
        files: [{ path: "src/ui/panel.tsx", status: "A", insertions: 1, deletions: 0 }],
        patch: pWin.patch,
        byteLength: pWin.patch.length,
        sha256: pWin.sha256,
        truncated: false,
      },
    });
    mac.premergeVerifyResponder = () => ({
      ok: true,
      result: {
        passed: true,
        headSha: "dddddddddddddddddddddddddddddddddddddddd",
        combinedPatch: `${pMac.patch}${pWin.patch}`,
        combinedFiles: [
          { path: "src/api/routes.ts", status: "A" },
          { path: "src/ui/panel.tsx", status: "A" },
        ],
        keptBranch: "otto/integrated/split-1",
        summary: "Pre-merge integration passed across 2 legs.",
      },
    });

    await mac.connect();
    await win.connect();

    let groupId = "";
    let threadId = "";
    let legIds: string[] = [];

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;

      // 1. Overlapping scope MUST be refused upfront with zero spawned workers!
      const refused = await instance.dispatcher.dispatchPlan({
        topology: "split",
        repoRef: "otto",
        newTitle: "重叠拦截测试",
        legs: [
          { legId: "backend", prompt: "改接口", contract: { inScope: ["src/api/"] } },
          { legId: "routes", prompt: "改路由", contract: { inScope: ["src/api/routes.ts"] } },
        ],
        provenance: "user:msg_ov",
        cmdId: "tool:ov_1",
      });
      expect(refused.kind).toBe("refused");
      if (refused.kind === "refused") {
        expect(refused.reason).toContain("inScope 路径冲突拦截");
      }

      // 1b. Non-otto keepBranchName must be refused upfront before any worker spawns
      const refusedBranch = await instance.dispatcher.dispatchPlan({
        topology: "split",
        repoRef: "otto",
        newTitle: "非法分支拦截测试",
        legs: [
          { legId: "api", prompt: "改后端", contract: { inScope: ["src/api/**"] } },
          { legId: "ui", prompt: "改前端", contract: { inScope: ["src/ui/**"] } },
        ],
        keepBranchName: "develop",
        provenance: "user:msg_bad_branch",
        cmdId: "tool:bad_branch_1",
      });
      expect(refusedBranch.kind).toBe("refused");
      if (refusedBranch.kind === "refused") {
        expect(refusedBranch.reason).toContain("otto/");
      }

      // 2. Non-overlapping cross-machine split fan-out (`macbook` + `win-pc`)
      const out = await instance.dispatcher.dispatchPlan({
        topology: "split",
        repoRef: "otto",
        newTitle: "前后端并行开发",
        legs: [
          {
            legId: "api",
            prompt: "实现后端路由",
            machineHint: "macbook",
            agent: "codex",
            contract: { inScope: ["src/api/**"] },
          },
          {
            legId: "ui",
            prompt: "实现前端面板",
            machineHint: "win-pc",
            agent: "pi",
            contract: { inScope: ["src/ui/**"] },
          },
        ],
        verifyCommands: ["npm test"],
        integrationMachineHint: "macbook",
        keepBranchName: "otto/integrated/split-1",
        provenance: "user:msg_sp",
        cmdId: "tool:sp_1",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind !== "dispatched") return;
      groupId = out.groupId;
      threadId = out.threadId;
      legIds = out.legs.map((l) => l.workerId);
      expect(legIds).toHaveLength(2);
    });

    await mac.waitForCmds(1);
    await win.waitForCmds(1);
    const [macLegId, winLegId] = legIds as [string, string];

    // Leg 1 (`macbook`) finishes first -> group stays `running`
    await mac.emit("started", macLegId, { sessionId: "s-mac-l1", cwd: "/tmp/wt-m1", branch: "otto/leg-api" });
    await mac.emit("report", macLegId, { status: "done", summary: "API 完成" });
    await mac.emit("settled", macLegId, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 60));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.parallelGroups.get(groupId)?.status).toBe("running");
    });

    // Leg 2 (`win-pc`) finishes -> barrier triggers patch export from both machines + `premerge_verify` on `macbook`!
    await win.emit("started", winLegId, { sessionId: "s-win-l2", cwd: "/tmp/wt-w2", branch: "otto/leg-ui" });
    await win.emit("report", winLegId, { status: "done", summary: "UI 完成" });
    await win.emit("settled", winLegId, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 120));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const grp = instance.ledger.parallelGroups.get(groupId)!;
      expect(grp.status).toBe("completed");
      expect(grp.premergeResult?.passed).toBe(true);
      expect(grp.premergeResult?.keptBranch).toBe("otto/integrated/split-1");
      expect(instance.ledger.threads.get(threadId)?.state).toBe("idle");

      const wakes = instance.sql<{ text: string }>`
        SELECT text FROM sh_wake WHERE dedupeKey = ${`pgroup:${groupId}:passed`}
      `;
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.text).toContain("parallel_group_ready");
    });

    mac.close();
    win.close();
  });

  it("supports pipeline (architect -> auto-fanout builders) and race (competing legs + winner selection)", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["codex", "pi"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    await mac.connect();

    let pipeGroupId = "";
    let archWorkerId = "";
    let raceGroupId = "";
    let raceThreadId = "";
    let raceLegIds: string[] = [];

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const pipeOut = await instance.dispatcher.dispatchPlan({
        topology: "pipeline",
        repoRef: "otto",
        newTitle: "蓝图流水线",
        architectPrompt: "输出缓存重构蓝图",
        legs: [
          { legId: "cache-core", prompt: "按蓝图重构缓存层", agent: "pi", contract: { inScope: ["src/cache/**"] } },
        ],
        provenance: "user:msg_pipe",
        cmdId: "tool:pipe_1",
      });
      expect(pipeOut.kind).toBe("dispatched");
      if (pipeOut.kind === "dispatched") {
        pipeGroupId = pipeOut.groupId;
        archWorkerId = pipeOut.architectWorkerId!;
        expect(pipeOut.status).toBe("awaiting_architect");
      }
    });

    await mac.waitForCmds(1);
    await mac.emit("started", archWorkerId, { sessionId: "s-arch", cwd: "/tmp/ro" });
    await mac.emit("report", archWorkerId, {
      status: "done",
      summary: "已完成缓存重构蓝图",
      answer: "步骤 1：使用 LRU 结构替换全局 Map。",
    });
    await mac.emit("settled", archWorkerId, { outcome: "reported" });

    // Architect completion automatically fans out the downstream write leg with the blueprint injected!
    await mac.waitForCmds(2);
    const builderArgs = mac.cmds[1]!.args as Record<string, unknown>;
    expect(builderArgs.mode).toBe("write");
    expect(String(builderArgs.prompt)).toContain("使用 LRU 结构替换全局 Map");

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const pipeGroup = instance.ledger.parallelGroups.get(pipeGroupId)!;
      expect(pipeGroup.status).toBe("running");
      // Even without an explicit `architectProfile`, pipeline architect MUST persist a `sh_artifact(kind='blueprint')` row!
      const bpArtifacts = instance.ledger.artifacts.listByThread(pipeGroup.threadId).filter((a) => a.kind === "blueprint");
      expect(bpArtifacts).toHaveLength(1);
      expect(bpArtifacts[0]?.summary).toContain("已完成缓存重构蓝图");

      // Launch a 2-leg `race`
      const raceOut = await instance.dispatcher.dispatchPlan({
        topology: "race",
        repoRef: "otto",
        newTitle: "解析器性能优化赛马",
        legs: [
          { legId: "plan-a", prompt: "状态机方案", agent: "codex" },
          { legId: "plan-b", prompt: "流式分块方案", agent: "pi" },
        ],
        provenance: "user:msg_race",
        cmdId: "tool:race_1",
      });
      expect(raceOut.kind).toBe("dispatched");
      if (raceOut.kind === "dispatched") {
        raceGroupId = raceOut.groupId;
        raceThreadId = raceOut.threadId;
        raceLegIds = raceOut.legs.map((l) => l.workerId);
      }
    });

    await mac.waitForCmds(4);
    for (const rid of raceLegIds) {
      await mac.emit("started", rid, { sessionId: `s-${rid}`, cwd: `/tmp/${rid}`, branch: `otto/${rid}` });
      await mac.emit("report", rid, { status: "done", summary: `方案 ${rid} 基准测试提升 40%` });
      await mac.emit("settled", rid, { outcome: "reported" });
    }
    await new Promise((r) => setTimeout(r, 80));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const cardRow = instance.sql<{ id: string; providerMsgId: string | null }>`
        SELECT id, providerMsgId FROM sh_outbound
        WHERE threadId = ${raceThreadId} AND kind = 'card' AND id = ${`race:${raceGroupId}`}
        LIMIT 1
      `[0];
      expect(cardRow).toBeDefined();

      await instance.dispatcher.handleCardAction({
        operatorId: "owner",
        action: `racepick:${raceGroupId}:${raceLegIds[0]!}`,
        cardMsgId: cardRow!.providerMsgId ?? cardRow!.id,
      });

      expect(instance.ledger.parallelGroups.get(raceGroupId)?.winnerWorkerId).toBe(raceLegIds[0]);
      expect(instance.ledger.threads.get(raceThreadId)?.state).toBe("idle");
    });

    mac.close();
  });

  it("sends 1 automatic [PEER_AGENT_INTEGRATION] warm repair to the colliding leg on premerge conflict and re-verifies cleanly", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    mac.patchRelay = true;
    mac.premergeVerify = true;

    const pLeg1 = makePatch("src/modA/index.ts", "export const a = 1;");
    const pLeg2 = makePatch("src/modB/index.ts", "export const b = 2;");
    mac.exportPatchResponder = (req) => {
      const p = String(req.workerId).endsWith("1") ? pLeg1 : pLeg2;
      return {
        ok: true,
        export: {
          workerId: String(req.workerId),
          baseSha: "1111111111111111111111111111111111111111",
          headSha: "2222222222222222222222222222222222222222",
          files: [{ path: "src/modB/index.ts", status: "A", insertions: 1, deletions: 0 }],
          patch: p.patch,
          byteLength: p.patch.length,
          sha256: p.sha256,
          truncated: false,
        },
      };
    };

    let premergeCount = 0;
    let collidingLegId = "";
    mac.premergeVerifyResponder = () => {
      premergeCount += 1;
      if (premergeCount === 1) {
        return {
          ok: true,
          result: {
            passed: false,
            conflictLegWorkerId: collidingLegId,
            conflictFiles: ["src/modB/index.ts"],
            summary: `Three-way patch conflict while applying leg ${collidingLegId}`,
          },
        };
      }
      return {
        ok: true,
        result: {
          passed: true,
          headSha: "3333333333333333333333333333333333333333",
          summary: "Pre-merge integration passed after warm repair.",
        },
      };
    };

    await mac.connect();

    let groupId = "";
    let legIds: string[] = [];

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const out = await instance.dispatcher.dispatchPlan({
        topology: "split",
        repoRef: "otto",
        newTitle: "冲突自动返修预合并",
        legs: [
          { legId: "modA", prompt: "实现 modA", agent: "codex", contract: { inScope: ["src/modA/**"] } },
          { legId: "modB", prompt: "实现 modB", agent: "pi", contract: { inScope: ["src/modB/**"] } },
        ],
        provenance: "user:msg_crepair",
        cmdId: "tool:crepair_1",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind === "dispatched") {
        groupId = out.groupId;
        legIds = out.legs.map((l) => l.workerId);
        collidingLegId = legIds[1]!;
      }
    });

    await mac.waitForCmds(2);
    for (const wid of legIds) {
      await mac.emit("started", wid, { sessionId: `s-${wid}`, cwd: `/tmp/${wid}`, branch: `otto/${wid}` });
      await mac.emit("report", wid, { status: "done", summary: "初版实现完成" });
      await mac.emit("settled", wid, { outcome: "reported" });
    }

    // First premerge fails on `collidingLegId` -> Steward sends `[PEER_AGENT_INTEGRATION]` warm repair `send`!
    await mac.waitForCmds(3);
    const repairCmd = mac.cmds[2]!;
    expect(repairCmd.kind).toBe("send");
    const repairArgs = repairCmd.args as Record<string, unknown>;
    expect(repairArgs.workerId).toBe(collidingLegId);
    expect(String(repairArgs.text)).toContain("[PEER_AGENT_INTEGRATION]");
    expect(String(repairArgs.text)).toContain("src/modB/index.ts");

    // Colliding leg repairs in place and settles again -> 2nd premerge_verify runs and passes!
    await mac.emit("started", collidingLegId, { sessionId: `s-${collidingLegId}`, cwd: `/tmp/${collidingLegId}` });
    await mac.emit("report", collidingLegId, { status: "done", summary: "已消除冲突并重报" });
    await mac.emit("settled", collidingLegId, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 120));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const grp = instance.ledger.parallelGroups.get(groupId)!;
      expect(grp.status).toBe("completed");
      expect(grp.premergeResult?.passed).toBe(true);
      expect(premergeCount).toBe(2);
    });

    mac.close();
  });

  it("enforces beforeTool routing confidence & single-dispatch guard on dispatch_plan and spawn_committee", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    await mac.connect();

    const seeded = await ownerStub().dispatchForTest({
      prompt: "初始化基线事项",
      repoRef: "otto",
      newTitle: "基线事项",
    });
    expect(seeded.kind).toBe("dispatched");
    if (seeded.kind !== "dispatched") return;

    // Model tries to attach `dispatch_plan` to an existing thread without `routing: { confidence: 'high', reason }`
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("dispatch_plan", {
            topology: "race",
            repoRef: "otto",
            threadId: seeded.threadId,
            legs: [
              { legId: "a", prompt: "方案 A", agent: "pi" },
              { legId: "b", prompt: "方案 B", agent: "codex" },
            ],
            basis: "user_explicit",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("需要先向您确认归属 Thread。")]),
    );

    await postEvent(messageEvent({ msgId: "om_guard_dp", text: "给它跑个双路赛马" }));
    await waitRunsSettled();

    const reqs = await modelRequests();
    const blocked = reqs.some((r) => r.lastToolResult.includes("不是显式路由") && r.lastToolResult.includes("routing: {confidence, reason}"));
    expect(blocked).toBe(true);
    expect(mac.cmds).toHaveLength(1); // Only the initial `seeded` worker was dispatched

    mac.close();
  });

  it("skips storing combined patch artifact or completing premerge if cancelled/archiving while premerge_verify is in flight", async () => {
    const mac = await pairFakeConnector("macbook-cancel-premerge", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    mac.patchRelay = true;
    mac.premergeVerify = true;

    const pLeg1 = makePatch("src/a.ts", "export const a = 1;");
    const pLeg2 = makePatch("src/b.ts", "export const b = 2;");
    mac.exportPatchResponder = (req) => {
      const p = String(req.workerId).endsWith("1") ? pLeg1 : pLeg2;
      return {
        ok: true,
        export: {
          workerId: String(req.workerId),
          baseSha: "1111111111111111111111111111111111111111",
          headSha: "2222222222222222222222222222222222222222",
          files: [{ path: "src/a.ts", status: "A", insertions: 1, deletions: 0 }],
          patch: p.patch,
          byteLength: p.patch.length,
          sha256: p.sha256,
          truncated: false,
        },
      };
    };
    // Leave `mac.premergeVerifyResponder` unset so we can cancel mid-flight before replying.
    await mac.connect();

    let groupId = "";
    let threadId = "";
    let legIds: string[] = [];
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const out = await instance.dispatcher.dispatchPlan({
        topology: "split",
        repoRef: "otto",
        newTitle: "预合并期间取消",
        legs: [
          { legId: "legA", prompt: "实现 A", agent: "codex", contract: { inScope: ["src/a.ts"] } },
          { legId: "legB", prompt: "实现 B", agent: "pi", contract: { inScope: ["src/b.ts"] } },
        ],
        provenance: "user:msg_cancel_premerge",
        cmdId: "tool:cancel_premerge_1",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind === "dispatched") {
        groupId = out.groupId;
        threadId = out.threadId;
        legIds = out.legs.map((l) => l.workerId);
      }
    });

    await mac.waitForCmds(2);
    for (const wid of legIds) {
      await mac.emit("started", wid, { sessionId: `s-${wid}`, cwd: `/tmp/${wid}`, branch: `otto/${wid}` });
      await mac.emit("report", wid, { status: "done", summary: "已完成" });
      await mac.emit("settled", wid, { outcome: "reported" });
    }

    const deadline = Date.now() + 5_000;
    while (mac.premergeVerifyRequests.length === 0) {
      if (Date.now() > deadline) throw new Error("timed out waiting for premerge_verify request");
      await new Promise((r) => setTimeout(r, 15));
    }
    const verifyReq = mac.premergeVerifyRequests[0]!;

    // Cancel the parallel group while `premerge_verify` is still in flight on the connector.
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      await (raw as unknown as {
        lifecycleSvc: { stopThreadByOwner(i: { id: string; threadId: string; cancelOrchestration: boolean }): Promise<unknown> };
      }).lifecycleSvc.stopThreadByOwner({
        id: "stop-mid-premerge",
        threadId,
        cancelOrchestration: true,
      });
    });

    mac.send({
      t: "premerge_verify_result",
      re: String(verifyReq.id),
      ok: true,
      result: {
        passed: true,
        headSha: "3333333333333333333333333333333333333333",
        combinedPatch: `${pLeg1.patch}${pLeg2.patch}`,
        combinedFiles: [
          { path: "src/a.ts", status: "A" },
          { path: "src/b.ts", status: "A" },
        ],
        summary: "Late pre-merge result after cancellation",
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const grp = instance.ledger.parallelGroups.get(groupId)!;
      expect(grp.status).toBe("failed");
      const patches = instance.ledger.artifacts.listByThread(threadId, "patch");
      expect(patches.some((a) => a.summary.includes("总补丁"))).toBe(false);
      const passedWake = instance.sql<{ dedupeKey: string }>`
        SELECT dedupeKey FROM sh_wake WHERE dedupeKey = ${`pgroup:${groupId}:passed`}
      `;
      expect(passedWake).toHaveLength(0);
    });

    mac.close();
  });

  it.each([false, true])("revalidates split, architect and delayed pipeline models (catalog changed: %s)", async (changed) => {
    const mac = await pairFakeConnector("mac-plan-model", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-pm", name: "otto" }],
    });
    const baseHello = mac.helloOverrides.bind(mac);
    mac.helloOverrides = () => ({
      ...baseHello(),
      agents: [
        {
          kind: "pi",
          version: "1.0.0-test",
          capabilities: { steer: true, followUp: true, interrupt: true, resume: true, history: true, images: true, structuredReport: true, readonly: true },
          modelCatalog: {
            capabilities: { selection: "launch", discovery: "suggested", customModelInput: true, actualModelObservation: true, thinkingSelection: false },
            models: [{ id: "anthropic/claude-sonnet-4-6", name: "Sonnet" }],
            status: "ready",
          },
        },
        {
          kind: "codex",
          version: "1.0.0-test",
          capabilities: { steer: false, followUp: false, interrupt: true, resume: true, history: true, images: true, structuredReport: true, readonly: true },
          modelCatalog: {
            capabilities: { selection: "launch", discovery: "suggested", customModelInput: true, actualModelObservation: true, thinkingSelection: false },
            models: [
              { id: "gpt-6.3-astra", name: "GPT-6.3-Astra" },
              { id: "gpt-6.2-sol", name: "GPT-6.2-Sol" },
            ],
            status: "ready",
          },
        },
      ],
    });
    await mac.connect();

    try {
      let splitWorkers: string[] = [];
      let pipeGroupId = "";
      let archWorkerId = "";

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const instance = raw as unknown as InternalSteward;
        instance.ledger.profiles.upsert({
          profileId: "arch-astra",
          label: "Arch Astra",
          roleKind: "architect",
          notes: "Pipeline architect with pinned model",
          agent: "codex",
          model: "gpt-6.3-astra",
          reasoningEffort: "high",
          defaultMode: "readonly",
          fallbackProfiles: [],
          enabled: true,
        });
        instance.ledger.profiles.upsert({
          profileId: "build-sonnet",
          label: "Builder Sonnet",
          roleKind: "builder",
          notes: "Pi builder with pinned model",
          agent: "pi",
          model: "anthropic/claude-sonnet-4-6",
          defaultMode: "write",
          fallbackProfiles: [],
          enabled: true,
        });
        instance.ledger.profiles.upsert({
          profileId: "build-sol",
          label: "Builder Sol",
          roleKind: "builder",
          notes: "Codex builder with pinned model",
          agent: "codex",
          model: "gpt-6.2-sol",
          defaultMode: "write",
          fallbackProfiles: [],
          enabled: true,
        });

        // 1. Split legs carry their profile models into sh_worker and start_worker.
        const splitRes = await instance.dispatcher.dispatchPlan({
          topology: "split",
          repoRef: "otto",
          newTitle: "Split model propagation",
          legs: [
            { legId: "fe", prompt: "Update UI", profile: "build-sonnet", contract: { inScope: ["src/ui/"] } },
            { legId: "be", prompt: "Update API", profile: "build-sol", contract: { inScope: ["src/api/"] } },
          ],
          provenance: "user:msg_split_m",
          cmdId: "tool:split_m_1",
        });
        expect(splitRes.kind).toBe("dispatched");
        if (splitRes.kind !== "dispatched") return;
        splitWorkers = splitRes.legs.map((l) => l.workerId);
        expect(instance.ledger.workers.get(splitWorkers[0]!)!.requestedModel).toBe("anthropic/claude-sonnet-4-6");
        expect(instance.ledger.workers.get(splitWorkers[0]!)!.modelSource).toBe("override");
        expect(instance.ledger.workers.get(splitWorkers[1]!)!.requestedModel).toBe("gpt-6.2-sol");
        expect(instance.ledger.workers.get(splitWorkers[1]!)!.modelSource).toBe("override");

        // 2. Pipeline architect AND delayed builder legs preserve their profile models across StoredPendingPlanLeg.
        const pipeRes = await instance.dispatcher.dispatchPlan({
          topology: "pipeline",
          repoRef: "otto",
          newTitle: "Pipeline model propagation",
          architectPrompt: "Design the blueprint",
          architectProfile: "arch-astra",
          legs: [
            { legId: "impl-a", prompt: "Build A", profile: "build-sonnet", contract: { inScope: ["src/a/"] } },
            { legId: "impl-b", prompt: "Build B", profile: "build-sol", contract: { inScope: ["src/b/"] } },
          ],
          provenance: "user:msg_pipe_m",
          cmdId: "tool:pipe_m_1",
        });
        expect(pipeRes.kind).toBe("dispatched");
        if (pipeRes.kind !== "dispatched") return;
        pipeGroupId = pipeRes.groupId;
        archWorkerId = pipeRes.architectWorkerId!;

        const archRow = instance.ledger.workers.get(archWorkerId)!;
        expect(archRow.requestedModel).toBe("gpt-6.3-astra");
        expect(archRow.modelSource).toBe("override");

        const grp = instance.ledger.parallelGroups.get(pipeGroupId)!;
        expect(grp.pendingLegs[0]).toMatchObject({ model: "anthropic/claude-sonnet-4-6", modelSource: "override" });
        expect(grp.pendingLegs[1]).toMatchObject({ model: "gpt-6.2-sol", modelSource: "override" });
      });

      // Wait for 2 split legs + 1 pipeline architect start_worker commands.
      await mac.waitForCmds(3);

      if (changed) {
        await runInDurableObject(ownerStub(), async (raw: Steward) => {
          const { ledger, dispatcher } = raw as unknown as InternalSteward;
          const catalog = ledger.machines.get(mac.deviceId)!.modelCatalogs!.pi!;
          ledger.machines.setModelCatalog(mac.deviceId, "pi", {
            ...catalog, capabilities: { ...catalog.capabilities, customModelInput: false }, models: [],
          });
          const archived = ledger.threads.create({ goal: "keep archived", title: "archive", repoIds: ["repo-pm"] });
          ledger.threads.setArchived(archived.threadId, true);
          const before = ledger.threads.list();
          for (const cooled of [false, true]) {
            if (cooled) {
              // Profile preflight sees pi:default free. Only final batch selection
              // knows this unpinned profile inherits the cooled provider.
              ledger.machines.setModelCatalog(mac.deviceId, "pi", catalog);
              ledger.profiles.upsert({
                profileId: "unbound", label: "Default", roleKind: "builder", agent: "pi",
                notes: "Inherit default", defaultMode: "write", fallbackProfiles: [], enabled: true,
              });
              (raw as unknown as { agentModelConfig: import("../src/agent-model-config.ts").AgentModelConfig })
                .agentModelConfig.set(mac.deviceId, "pi", "anthropic/claude-sonnet-4-6");
              ledger.cooldowns.record({
                deviceId: mac.deviceId, agent: "pi", scopeKey: "pi:anthropic",
                reason: "full", limitedUntil: Date.now() + 60000,
              });
            }
            for (const threadId of [undefined, archived.threadId]) {
              const result = await dispatcher.dispatchPlan({
                topology: "split", repoRef: "otto", threadId, newTitle: threadId ? undefined : "refused",
                legs: [
                  { legId: "fe", prompt: "Update UI", profile: cooled ? "unbound" : "build-sonnet", contract: { inScope: ["src/ui/"] } },
                  { legId: "be", prompt: "Update API", profile: "build-sol", contract: { inScope: ["src/api/"] } },
                ],
                provenance: "user:msg_refused", cmdId: `tool:refused:${cooled}:${threadId}`,
              });
              expect(result).toMatchObject({
                kind: "refused",
                reason: expect.stringContaining(threadId ? "thread_archived" : cooled ? "冷却" : "不支持模型"),
              });
            }
          }
          ledger.cooldowns.clear(mac.deviceId, "pi:anthropic");
          ledger.machines.setModelCatalog(mac.deviceId, "pi", {
            ...catalog, capabilities: { ...catalog.capabilities, customModelInput: false }, models: [],
          });
          expect(ledger.threads.list()).toEqual(before);
          expect(ledger.threads.get(archived.threadId)?.archived).toBe(true);
        });
      }
      // Complete the pipeline architect so delayed builder legs dispatch from StoredPendingPlanLeg.
      await mac.emit("started", archWorkerId, { sessionId: "s-arch-m", cwd: "/tmp/arch" });
      await mac.emit("report", archWorkerId, {
        status: "done",
        summary: "Blueprint ready",
        answer: "# Blueprint\nBuild A and Build B independently.",
      });
      await mac.emit("settled", archWorkerId, { outcome: "reported" });

      if (changed) {
        await expect.poll(async () => runInDurableObject(ownerStub(), (raw: Steward) =>
          (raw as unknown as InternalSteward).ledger.parallelGroups.get(pipeGroupId))).toMatchObject({ status: "failed", legWorkerIds: [] });
        expect(mac.cmds.filter(c => c.kind === "start_worker")).toHaveLength(3);
        return;
      }
      // Wait for the 2 delayed pipeline builder start_worker commands (total 5).
      await mac.waitForCmds(5);

      let pipeLegIds: string[] = [];
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const instance = raw as unknown as InternalSteward;
        const grp = instance.ledger.parallelGroups.get(pipeGroupId)!;
        pipeLegIds = grp.legWorkerIds;
        expect(pipeLegIds).toHaveLength(2);
        expect(instance.ledger.workers.get(pipeLegIds[0]!)!.requestedModel).toBe("anthropic/claude-sonnet-4-6");
        expect(instance.ledger.workers.get(pipeLegIds[0]!)!.modelSource).toBe("override");
        expect(instance.ledger.workers.get(pipeLegIds[1]!)!.requestedModel).toBe("gpt-6.2-sol");
        expect(instance.ledger.workers.get(pipeLegIds[1]!)!.modelSource).toBe("override");
      });

      const byWorker = new Map(
        mac.cmds
          .filter((c) => c.kind === "start_worker")
          .map((c) => [String((c.args as Record<string, unknown>).workerId), c.args as Record<string, unknown>]),
      );
      expect(byWorker.get(splitWorkers[0]!)).toMatchObject({ model: "anthropic/claude-sonnet-4-6", modelSource: "override" });
      expect(byWorker.get(splitWorkers[1]!)).toMatchObject({ agent: "codex", model: "gpt-6.2-sol", modelSource: "override" });
      expect(byWorker.get(archWorkerId)).toMatchObject({ agent: "codex", model: "gpt-6.3-astra", modelSource: "override", reasoningEffort: "high" });
      expect(byWorker.get(pipeLegIds[0]!)).toMatchObject({ model: "anthropic/claude-sonnet-4-6", modelSource: "override" });
      expect(byWorker.get(pipeLegIds[1]!)).toMatchObject({ agent: "codex", model: "gpt-6.2-sol", modelSource: "override" });
    } finally {
      mac.close();
    }
  });
});
