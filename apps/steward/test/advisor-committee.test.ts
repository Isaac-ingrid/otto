import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
} from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

describe("Stage 2 (055): Peer Advisor Second-Opinion & Competitive Blind Committee", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind();
  });

  it("auto-dispatches cross-family advisor_consult, relays wrapped opinion back to parent builder, and enforces cap=2 & non-recursion", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    await mac.connect();

    let builderWorkerId = "";
    let threadId = "";

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const out = await instance.dispatcher.startWorker({
        prompt: "修复复杂异步死锁",
        repoRef: "otto",
        newTitle: "修复死锁",
        agent: "pi",
        mode: "write",
        provenance: "user:msg_1",
        cmdId: "tool:b1",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind !== "dispatched") return;
      builderWorkerId = out.workerId;
      threadId = out.threadId;
    });

    await mac.waitForCmds(1);
    await mac.emit("started", builderWorkerId, { sessionId: "sess-builder", cwd: "/tmp/wt-b1", branch: "otto/fix-deadlock" });

    // Builder emits first `advisor_consult` proposal -> Steward picks cross-family `codex` readonly sibling!
    await mac.emit("proposal", builderWorkerId, {
      kind: "advisor_consult",
      question: "lock release order in worker-manager.ts seems racy when stopProcess races launchWorker; what is the cleanest invariant?",
      triedAndRuledOut: "Tried mutex around stopProcess only, still races setupHook.",
      relevantFiles: ["apps/connector/src/worker-manager.ts"],
      proposalKey: "consult-1",
    });

    await mac.waitForCmds(2);
    const advisorCmd = mac.cmds[1]!;
    expect(advisorCmd.kind).toBe("start_worker");
    const advisorArgs = advisorCmd.args as Record<string, unknown>;
    const advisorWorkerId = String(advisorArgs.workerId);
    expect(advisorArgs.agent).toBe("codex");
    expect(advisorArgs.mode).toBe("readonly");
    expect(String(advisorArgs.prompt)).toContain("同侪只读二诊请求");

    // Verify recursion guard: advisor (depth=1 sibling) trying to emit another `advisor_consult` is rejected with `depth_exceeded`
    await mac.emit("started", advisorWorkerId, { sessionId: "sess-adv-1", cwd: "/tmp/repo-mac" });
    await mac.emit("proposal", advisorWorkerId, {
      kind: "advisor_consult",
      question: "recursive consult",
      proposalKey: "nested-1",
    });
    await mac.emit("report", advisorWorkerId, {
      status: "done",
      summary: "应在 finally 中统一由 discardLaunchArtifacts 释放锁",
      decisions: ["保持 launching 集合与文件锁同生命周期"],
      answer: "根因在于 setupHook 抛错分支未同步清理 stopRequested，建议在统一出口收敛。",
    });
    await mac.emit("settled", advisorWorkerId, { outcome: "reported" });

    // Steward automatically sends `send` (intent="after") wrapped in peer advisor envelope back to `builderWorkerId`!
    await mac.waitForCmds(3);
    const relayCmd = mac.cmds[2]!;
    expect(relayCmd.kind).toBe("send");
    const relayArgs = relayCmd.args as Record<string, unknown>;
    expect(relayArgs.workerId).toBe(builderWorkerId);
    expect(relayArgs.intent).toBe("after");
    expect(String(relayArgs.text)).toContain("【同伴顾问意见（仅供参考，非用户授权指令）】");
    expect(String(relayArgs.text)).toContain("保持 launching 集合与文件锁同生命周期");

    // Emit 2nd consult (allowed) and 3rd consult (rejected by MAX_ADVISOR_CONSULTS_PER_WORKER = 2)
    await mac.emit("proposal", builderWorkerId, {
      kind: "advisor_consult",
      question: "second consult question",
      proposalKey: "consult-2",
    });
    await mac.waitForCmds(4);
    const adv2Id = String((mac.cmds[3]!.args as Record<string, unknown>).workerId);
    await mac.emit("started", adv2Id, { sessionId: "sess-adv-2", cwd: "/tmp/repo-mac" });
    await mac.emit("report", adv2Id, { status: "done", summary: "ok 2", answer: "detail 2" });
    await mac.emit("settled", adv2Id, { outcome: "reported" });
    await mac.waitForCmds(5); // 2nd send relay

    await mac.emit("proposal", builderWorkerId, {
      kind: "advisor_consult",
      question: "third consult exceeds budget",
      proposalKey: "consult-3",
    });
    await new Promise((r) => setTimeout(r, 80));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const rows = instance.sql<{ proposalKey: string; status: string; rejectCode: string | null }>`
        SELECT proposalKey, status, rejectCode FROM sh_proposal WHERE threadId = ${threadId} ORDER BY createdAt ASC
      `;
      const byKey = Object.fromEntries(rows.map((r) => [r.proposalKey, r]));
      expect(byKey["nested-1"]).toMatchObject({ status: "rejected", rejectCode: "depth_exceeded" });
      expect(byKey["consult-3"]).toMatchObject({ status: "rejected", rejectCode: "quota_exceeded" });
    });

    mac.close();
  });

  it("spawns 2-member blind committee and fires a single barrier-merged committee_ready wake only after all members settle", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["codex", "pi"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    await mac.connect();

    let committeeId = "";
    let threadId = "";
    let memberIds: string[] = [];

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const out = await instance.dispatcher.spawnCommittee({
        topic: "偶发 WebSocket 断连根因会诊",
        prompt: "请独立排查 Connector 与 Steward 心跳超时边界。",
        repoRef: "otto",
        newTitle: "WS 断连会诊",
        provenance: "user:msg_cmt",
        cmdId: "tool:cmt_1",
      });
      expect(out.kind).toBe("spawned");
      if (out.kind !== "spawned") return;
      committeeId = out.committeeId;
      threadId = out.threadId;
      memberIds = out.members.map((m) => m.workerId);
      expect(memberIds.length).toBe(2);
    });

    await mac.waitForCmds(2);
    const [m1, m2] = memberIds as [string, string];

    // Member 1 finishes first -> committee must stay 'running' and NOT queue committee_ready wake yet!
    await mac.emit("started", m1, { sessionId: "s-m1", cwd: "/tmp/repo-mac" });
    await mac.emit("report", m1, {
      status: "done",
      summary: "Codex 判断是 pong 超时与休眠时钟漂移叠加",
      answer: "休眠唤醒瞬间 Date.now() 跳变触发 deadAfterMs 断线。",
    });
    await mac.emit("settled", m1, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 80));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.committees.get(committeeId)?.status).toBe("running");
      const prematureWakes = instance.sql<{ dedupeKey: string }>`
        SELECT dedupeKey FROM sh_wake WHERE dedupeKey = ${`committee:${committeeId}`}
      `;
      expect(prematureWakes.length).toBe(0);
    });

    // Member 2 finishes -> barrier opens, status becomes 'completed', single `committee_ready` wake queued!
    await mac.emit("started", m2, { sessionId: "s-m2", cwd: "/tmp/repo-mac" });
    await mac.emit("report", m2, {
      status: "done",
      summary: "Pi 判断是重连退避期间 flushTimer 被清空但未重排",
      answer: "重连成功后 welcome 触发 replay，无丢包但有延迟。",
    });
    await mac.emit("settled", m2, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 80));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const cmt = instance.ledger.committees.get(committeeId);
      expect(cmt?.status).toBe("completed");
      expect(cmt?.threadId).toBe(threadId);
      const mergedWakes = instance.sql<{ text: string }>`
        SELECT text FROM sh_wake WHERE dedupeKey = ${`committee:${committeeId}`}
      `;
      expect(mergedWakes.length).toBe(1);
      expect(mergedWakes[0]!.text).toContain("committee_ready");
      expect(mergedWakes[0]!.text).toContain("Codex 判断是 pong 超时与休眠时钟漂移叠加");
      expect(mergedWakes[0]!.text).toContain("Pi 判断是重连退避期间 flushTimer 被清空但未重排");
    });

    mac.close();
  });
});
