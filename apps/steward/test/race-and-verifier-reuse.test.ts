import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, pairFakeConnector, resetLedgerState, waitForCondition } from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

describe("race and verifier reuse", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("F8: enriches race comparison cards with patch/gate/duration metrics and auto-cleans losing worktrees on winner pick", async () => {
    const mac = await pairFakeConnector("race-mac", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-race", name: "otto" }],
    });
    await mac.connect();

    let groupId = "";
    let legIds: string[] = [];

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const plan = await instance.dispatcher.dispatchPlan({
        repoRef: "otto",
        topology: "race",
        newTitle: "赛马指标与自动清理",
        provenance: "user:msg_race_f8",
        cmdId: "tool:race_f8_1",
        legs: [
          { legId: "leg_a", prompt: "方案 A", agent: "pi" },
          { legId: "leg_b", prompt: "方案 B", agent: "codex" },
        ],
      });
      expect(plan.kind).toBe("dispatched");
      if (plan.kind === "dispatched") {
        groupId = plan.groupId;
        legIds = plan.legs.map((l) => l.workerId);
      }
    });

    await mac.waitForCmds(2);
    for (const [idx, lid] of legIds.entries()) {
      await mac.emit("started", lid, { sessionId: `s-${lid}`, cwd: `/tmp/${lid}`, branch: `otto/${lid}` });
      await mac.emit("report", lid, {
        status: "done",
        summary: `候选实现 #${idx + 1}`,
        git: {
          branch: `otto/${lid}`,
          base: "main",
          ahead: 1,
          pushed: false,
          dirty: 0,
          filesChanged: idx === 0 ? 3 : 5,
          insertions: idx === 0 ? 42 : 90,
          deletions: idx === 0 ? 10 : 25,
        },
        gateReceipt: {
          passed: true,
          checkedAt: Date.now(),
          attempt: 1,
          summary: "1/1 commands passed",
          changedFiles: ["src/a.ts"],
          outOfScopeFiles: [],
          doNotEditViolations: [],
          commands: [{ command: "pnpm test", exitCode: 0, passed: true, durationMs: 420 }],
        },
      });
      await mac.emit("settled", lid, { outcome: "reported" });
    }

    const cardRow = await waitForCondition(
      () =>
        runInDurableObject(ownerStub(), (raw: Steward) => {
          const instance = raw as unknown as InternalSteward;
          return (
            instance.sql<{ id: string; providerMsgId: string | null; payload: string }>`
              SELECT id, providerMsgId, payload FROM sh_outbound WHERE id = ${`race:${groupId}`} LIMIT 1
            `[0] ?? null
          );
        }),
      (row) => row !== null,
      `race comparison card race:${groupId}`,
    );
    expect(cardRow).toBeDefined();
    expect(cardRow!.payload).toContain("3 文件 +42/-10");
    expect(cardRow!.payload).toContain("门禁通过(1条)");
    expect(cardRow!.payload).toContain("耗时");
    const cardMsgId = cardRow!.providerMsgId ?? cardRow!.id;

    // Pick winner legIds[0] -> losing legIds[1] gets automatic cleanup_worktree!
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      await instance.dispatcher.handleCardAction({
        operatorId: "owner",
        action: `racepick:${groupId}:${legIds[0]!}`,
        cardMsgId,
      });
      expect(instance.ledger.workers.get(legIds[0]!)?.worktreeStatus).toBe("active");
      expect(instance.ledger.workers.get(legIds[1]!)?.worktreeStatus).toBe("cleaning");
    });

    await mac.waitForCmds(3);
    const cleanupCmd = mac.cmds.find((c) => c.kind === "cleanup_worktree");
    expect(cleanupCmd).toBeDefined();
    expect((cleanupCmd!.args as { workerId: string }).workerId).toBe(legIds[1]);
    mac.close();
  });

  it.each(["same", "changed", "default", "lineage", "unsupported"])("F8: verifies model selection and warm reuse (%s)", async (scenario) => {
    const agent = scenario === "lineage" ? "pi" : "codex";
    const model = "anthropic/review";
    const modelSource = scenario === "default" ? "task-default" : "override";
    const mac = await pairFakeConnector("gate-mac", {
      autorun: false,
      agents: agent === "pi" ? ["pi"] : ["pi", "codex"],
      repos: [{ repoId: "repo-gate-f8", name: "otto" }],
    });
    await mac.connect();

    let threadId = "";
    let builderId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.ledger.profiles.upsert({
        profileId: "builder",
        label: "Builder",
        roleKind: "builder",
        notes: "Builder role",
        agent: "pi",
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });
      instance.ledger.profiles.upsert({
        profileId: "verifier",
        label: "Verifier",
        roleKind: "verifier",
        notes: "Verifier role",
        agent,
        ...(scenario === "default" ? {} : { model }),
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
      instance.ledger.machines.setModelCatalog(mac.deviceId, agent, {
        capabilities: { selection: "launch", discovery: "suggested", customModelInput: false, actualModelObservation: true, thinkingSelection: false },
        models: scenario === "unsupported" ? [] : [{ id: model, name: "Review" }, { id: "anthropic/next", name: "Next" }],
        status: "ready",
      });
      if (scenario === "default") {
        (raw as unknown as { agentModelConfig: import("../src/agent-model-config.ts").AgentModelConfig })
          .agentModelConfig.set(mac.deviceId, agent, model);
      }
      const res = await instance.dispatcher.startWorker({
        repoRef: "otto",
        newTitle: "增量盲审复查",
        prompt: "实现特性 X",
        provenance: "user:msg_gate_f8",
        cmdId: "tool:gate_f8_1",
        profile: "builder",
        recipe: "gated-standard",
        contract: {
          inScope: ["src/**"],
          doNotEdit: [],
          verifyCommands: [],
          acceptance: ["特性 X 正常运行"],
          maxRepairRounds: 2,
        },
      });
      expect(res.kind).toBe("dispatched");
      if (res.kind === "dispatched") {
        builderId = res.workerId;
        threadId = res.threadId;
      }
    });

    await mac.waitForCmds(1);
    await mac.emit("started", builderId, { sessionId: "s-builder-f8", cwd: "/tmp/b-f8", branch: "otto/f8-feature" });
    if (scenario === "lineage") {
      await runInDurableObject(ownerStub(), (raw: Steward) => {
        (raw as unknown as InternalSteward).ledger.cooldowns.record({
          deviceId: mac.deviceId, agent, scopeKey: "pi:default", reason: "default full", limitedUntil: Date.now() + 60000,
        });
      });
    }
    await mac.emit("report", builderId, {
      status: "done",
      summary: "首轮实现完成",
      changes: ["src/feature.ts"],
      git: { branch: "otto/f8-feature", base: "main", ahead: 1, pushed: false, dirty: 0, filesChanged: 1, insertions: 20, deletions: 0 },
    });
    await mac.emit("settled", builderId, { outcome: "reported" });

    if (scenario === "unsupported") {
      await expect.poll(async () => runInDurableObject(ownerStub(), (raw: Steward) =>
        (raw as unknown as InternalSteward).ledger.workers.get(builderId)?.gateStatus)).toBe("escalated");
      expect(mac.cmds).toHaveLength(1);
      mac.close();
      return;
    }
    // Round 1 spawns verifier v1 on the same machine.
    await mac.waitForCmds(2);
    const v1Cmd = mac.cmds[1]!;
    expect(v1Cmd.kind).toBe("start_worker");
    const v1Id = String((v1Cmd.args as Record<string, unknown>).workerId);

    expect(v1Cmd.args).toMatchObject({ model, modelSource });
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      expect((raw as unknown as InternalSteward).ledger.workers.get(v1Id)).toMatchObject({ requestedModel: model, modelSource });
    });
    if (scenario === "lineage" || scenario === "default") {
      mac.close();
      return;
    }
    await mac.emit("started", v1Id, { sessionId: "s-verifier-f8", cwd: "/tmp/v-f8" });
    await mac.emit("report", v1Id, {
      status: "done",
      summary: "发现空指针风险",
      answer: JSON.stringify({
        verdict: "needs_revision",
        summary: "存在 1 项高危空值检查遗漏",
        findings: [
          {
            id: "F1",
            severity: "high",
            file: "src/feature.ts",
            line: 14,
            problem: "未检查 config 为 null",
            requiredFix: "添加显式 null 防护并补充单测",
          },
        ],
      }),
    });
    await mac.emit("settled", v1Id, { outcome: "reported" });

    // Builder receives warm repair envelope (cmd #3)
    await mac.waitForCmds(3);
    expect(mac.cmds[2]!.kind).toBe("send");

    if (scenario === "changed") {
      await runInDurableObject(ownerStub(), (raw: Steward) => {
        const profiles = (raw as unknown as InternalSteward).ledger.profiles;
        profiles.upsert({ ...profiles.get("verifier")!, model: "anthropic/next" });
      });
    }
    // Builder completes round-2 fix
    await mac.emit("started", builderId, { sessionId: "s-builder-f8", cwd: "/tmp/b-f8", branch: "otto/f8-feature" });
    await mac.emit("report", builderId, {
      status: "done",
      summary: "已修复空值检查",
      changes: ["src/feature.ts"],
      git: { branch: "otto/f8-feature", base: "main", ahead: 2, pushed: false, dirty: 0, filesChanged: 1, insertions: 25, deletions: 2 },
    });
    await mac.emit("settled", builderId, { outcome: "reported" });

    // Only the same model may reuse a warm verifier.
    await mac.waitForCmds(4);
    const v2Cmd = mac.cmds[3]!;
    if (scenario === "changed") {
      expect(v2Cmd).toMatchObject({ kind: "start_worker", args: { model: "anthropic/next", modelSource: "override" } });
      expect((v2Cmd.args as Record<string, unknown>).workerId).not.toBe(v1Id);
      mac.close();
      return;
    }
    expect(v2Cmd.kind).toBe("send");
    const v2Args = v2Cmd.args as Record<string, unknown>;
    expect(v2Args.workerId).toBe(v1Id);
    expect(String(v2Args.text)).toContain("上轮待核销问题清单");
    expect(String(v2Args.text)).toContain("[F1][HIGH]");

    // Warm verifier v1 reports pass -> builder gate transitions to passed!
    await mac.emit("started", v1Id, { sessionId: "s-verifier-f8", cwd: "/tmp/v-f8" });
    await mac.emit("report", v1Id, {
      status: "done",
      summary: "F1 已核销通过",
      answer: JSON.stringify({ verdict: "pass", summary: "上轮 F1 已彻底修复，无新回归", findings: [] }),
    });
    await mac.emit("settled", v1Id, { outcome: "reported" });

    const finalState = await waitForCondition(
      () =>
        runInDurableObject(ownerStub(), (raw: Steward) => {
          const instance = raw as unknown as InternalSteward;
          return {
            gateStatus: instance.ledger.workers.get(builderId)?.gateStatus ?? null,
            threadState: instance.ledger.threads.get(threadId)?.state ?? null,
          };
        }),
      (s) => s.gateStatus === "passed" && s.threadState === "idle",
      "verifier reuse gate passed and thread idle",
    );
    expect(finalState.gateStatus).toBe("passed");
    expect(finalState.threadState).toBe("idle");

    mac.close();
  });
});
