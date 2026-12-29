import { createHash } from "node:crypto";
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
  handleApiProfiles: (req: Request) => Promise<Response>;
  handleApiArtifacts: (url: URL) => Response;
}

describe("Stage 1 (054): Agent Role Profiles & Cloud Blueprint / Patch Relay", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind();
  });

  it("persists the source of readonly reports without reclassifying a repeated capture", async () => {
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const { ledger } = raw as unknown as InternalSteward;
      const threadId = "t_research";
      ledger.threads.create({ threadId, title: "Research", goal: "Compare" });
      const worker = { workerId: "w_read", threadId, mode: "readonly" };
      const report = { worker, status: "done", summary: "Findings", answer: "Evidence ".repeat(20) };
      const first = ledger.artifacts.captureBlueprintFromReport(report);
      expect(first?.metadata).toEqual({ blueprintSource: "research" });
      ledger.artifacts.captureBlueprintFromReport({ ...report, worker: { ...worker, legRole: "architect" } });
      expect(ledger.artifacts.listByThread(threadId, "blueprint")).toMatchObject([
        { artifactId: first!.artifactId, metadata: { blueprintSource: "research" } },
      ]);
    });
  });

  it("enforces readonly lock on architect/verifier/advisor, walks fallbackProfiles on cooldown, and serves /api/profiles", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["codex", "pi"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    const win = await pairFakeConnector("win-pc", {
      autorun: false,
      agents: ["pi", "dsh"],
      repos: [{ repoId: "repo-win", name: "otto" }],
    });
    await mac.connect();
    await win.connect();

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const arch = instance.ledger.profiles.upsert({
        profileId: "architect",
        label: "Codex Architect",
        roleKind: "architect",
        notes: "全仓扫描与架构蓝图设计",
        deviceHint: "macbook",
        agent: "codex",
        reasoningEffort: "high",
        defaultMode: "write", // hard-locked to readonly
        fallbackProfiles: [],
        enabled: true,
      });
      expect(arch.defaultMode).toBe("readonly");

      instance.ledger.profiles.upsert({
        profileId: "builder-primary",
        label: "Mac Pi Builder",
        roleKind: "builder",
        notes: "主力施工",
        deviceHint: "macbook",
        agent: "pi",
        defaultMode: "write",
        fallbackProfiles: ["builder-win"],
        enabled: true,
      });
      instance.ledger.profiles.upsert({
        profileId: "builder-win",
        label: "Win DSH Builder",
        roleKind: "builder",
        notes: "Windows 备选快速施工",
        deviceHint: "win-pc",
        agent: "dsh",
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });

      const scope = instance.ledger.cooldowns.scopeFor({ agent: "pi", model: null });
      instance.ledger.cooldowns.record({
        deviceId: mac.deviceId,
        scopeKey: scope.scopeKey,
        agent: "pi",
        limitedUntil: Date.now() + 600_000,
        reason: "429 quota exceeded",
      });

      const outcome = await instance.dispatcher.startWorker({
        prompt: "实现补丁导出命令",
        repoRef: "otto",
        newTitle: "补丁导出实现",
        profile: "builder-primary",
        mode: "write",
        provenance: "user:msg_1",
        cmdId: "tool:t1",
      });

      expect(outcome.kind).toBe("dispatched");
      if (outcome.kind !== "dispatched") return;
      expect(outcome.machineName).toBe("win-pc");
      expect(outcome.continuation?.profileId).toBe("builder-win");
      expect(outcome.continuation?.fallbackFrom).toBe("builder-primary");

      const tl = instance.ledger.timeline.list(outcome.threadId);
      expect(tl.some((e) => e.text.includes("角色画像自动回退：builder-primary -> builder-win"))).toBe(true);

      const listRes = await instance.handleApiProfiles(new Request("http://localhost/api/profiles"));
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { profiles: Array<{ profileId: string }> };
      expect(listBody.profiles.map((p) => p.profileId)).toContain("architect");
    });

    mac.close();
    win.close();
  });

  it("auto-captures architect readonly blueprint and relays cross-machine initialPatch without pushing branches", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["codex", "claude-code"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    mac.patchRelay = true;

    const win = await pairFakeConnector("win-pc", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-win", name: "otto" }],
    });
    win.patchRelay = true;

    await mac.connect();
    await win.connect();

    let threadId = "";
    let archWorkerId = "";
    let macWriteWorkerId = "";

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.ledger.profiles.upsert({
        profileId: "architect",
        label: "Codex Architect",
        roleKind: "architect",
        notes: "架构设计",
        deviceHint: "macbook",
        agent: "codex",
        reasoningEffort: "high",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });

      const archOut = await instance.dispatcher.startWorker({
        prompt: "调研跨机补丁接力边界并给出分步方案",
        repoRef: "otto",
        newTitle: "跨机补丁方案",
        profile: "architect",
        mode: "write", // locked to readonly by architect profile
        provenance: "user:msg_arch",
        cmdId: "tool:arch_1",
      });
      expect(archOut.kind).toBe("dispatched");
      if (archOut.kind !== "dispatched") return;
      threadId = archOut.threadId;
      archWorkerId = archOut.workerId;
      const archRow = instance.ledger.workers.get(archWorkerId)!;
      expect(archRow.mode).toBe("readonly");
      expect(archRow.profileId).toBe("architect");
    });

    await mac.waitForCmds(1);
    const archCmd = mac.cmds[0]!;
    expect((archCmd.args as Record<string, unknown>).reasoningEffort).toBe("high");

    await mac.emit("started", archWorkerId, { sessionId: "sess-arch", cwd: "/tmp/repo-mac" });
    await mac.emit("report", archWorkerId, {
      status: "done",
      summary: "已完成跨机补丁接力架构设计",
      decisions: ["采用 <=256KB Unified Diff + git apply --3way"],
      changes: ["packages/protocol/src/orchestration.ts", "apps/connector/src/patch-relay.ts"],
      answer:
        "1. 在 Steward 新增 sh_artifact 表保存 blueprint 与 patch。\n2. 跨机续跑时由 Steward 拉取前序机器未推送 diff 并注入 initialPatch。",
    });
    await mac.emit("settled", archWorkerId, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 80));

    let bpArtifactId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const blueprints = instance.ledger.artifacts.listByThread(threadId, "blueprint");
      expect(blueprints.length).toBe(1);
      expect(blueprints[0]!.metadata).toMatchObject({ blueprintSource: "architect" });
      bpArtifactId = blueprints[0]!.artifactId;

      const artRes = instance.handleApiArtifacts(
        new URL(`http://localhost/api/artifacts?artifactId=${encodeURIComponent(bpArtifactId)}`),
      );
      expect(artRes.status).toBe(200);
      const artJson = (await artRes.json()) as { artifact: { artifactId: string; content: string } };
      expect(artJson.artifact.content).toContain("sh_artifact");

      const step2 = await instance.dispatcher.startWorker({
        prompt: "按前序蓝图先在 Mac 上写出第一版骨架",
        repoRef: "otto",
        threadId,
        machineHint: "macbook",
        agent: "claude-code",
        mode: "write",
        provenance: "user:msg_step2",
        cmdId: "tool:step2_1",
      });
      expect(step2.kind).toBe("dispatched");
      if (step2.kind !== "dispatched") return;
      macWriteWorkerId = step2.workerId;
      expect(step2.continuation?.blueprintId).toBe(bpArtifactId);
    });

    await mac.waitForCmds(2);
    const macStep2Args = mac.cmds[1]!.args as Record<string, unknown>;
    expect(String(macStep2Args.prompt)).toContain("【前序架构与调研蓝图");
    expect(String(macStep2Args.prompt)).toContain("采用 <=256KB Unified Diff + git apply --3way");

    await mac.emit("started", macWriteWorkerId, {
      sessionId: "sess-mac-wr",
      cwd: "/tmp/wt-mac",
      branch: "otto/mac-leg",
    });
    await mac.emit("report", macWriteWorkerId, {
      status: "done",
      summary: "已完成协议骨架修改",
      git: {
        branch: "otto/mac-leg",
        base: "main",
        ahead: 1,
        dirty: 1,
        filesChanged: 1,
        insertions: 2,
        deletions: 1,
        pushed: false,
      },
    });
    await mac.emit("settled", macWriteWorkerId, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 80));

    const fakePatch =
      "diff --git a/hello.txt b/hello.txt\nindex 1111111..2222222 100644\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-old\n+new\n";
    const realSha = createHash("sha256").update(fakePatch, "utf8").digest("hex");
    mac.exportPatchResponder = (req) => ({
      ok: true,
      export: {
        workerId: String(req.workerId),
        baseSha: "1111111111111111111111111111111111111111",
        headSha: "2222222222222222222222222222222222222222",
        files: [{ path: "hello.txt", status: "M", insertions: 1, deletions: 1 }],
        patch: fakePatch,
        byteLength: new TextEncoder().encode(fakePatch).byteLength,
        sha256: realSha,
        truncated: false,
      },
    });

    let winWorkerId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const step3 = await instance.dispatcher.startWorker({
        prompt: "在 Windows 机器上继续补齐单测",
        repoRef: "otto",
        threadId,
        machineHint: "win-pc",
        agent: "pi",
        mode: "write",
        provenance: "user:msg_step3",
        cmdId: "tool:step3_1",
      });
      expect(step3.kind).toBe("dispatched");
      if (step3.kind !== "dispatched") return;
      winWorkerId = step3.workerId;
      expect(step3.continuation?.patchRelayed).toBe(true);
      expect(step3.continuation?.crossMachine).toBe(false);
    });

    await win.waitForCmds(1);
    const winArgs = win.cmds[0]!.args as Record<string, unknown>;
    expect(winArgs.workerId).toBe(winWorkerId);
    expect(winArgs.base).toBeUndefined();
    expect(winArgs.initialPatch).toMatchObject({
      baseSha: "1111111111111111111111111111111111111111",
      patch: fakePatch,
      sha256: realSha,
    });

    mac.close();
    win.close();
  });
});
