import { createHash } from "node:crypto";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import type { ThreadArchiveInput, ThreadArchiveResult } from "../src/workspace-api.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
} from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  archiveThread: (input: ThreadArchiveInput) => Promise<ThreadArchiveResult>;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

describe("Stage 3 (056): Pending Review Warm-Hold, Blind Verifier & Auto-Repair Loop", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind();
  });

  it("holds done_report in pending_review, blocks archiveThread, downgrades pass-with-high finding to warm repair, and releases done_report after clean pass", async () => {
    const win = await pairFakeConnector("win-pc", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-win", name: "otto" }],
    });
    win.patchRelay = true;

    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["codex"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    mac.patchRelay = true;

    const patchV1 =
      "diff --git a/src/auth.ts b/src/auth.ts\nindex 1111111..2222222 100644\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1 @@\n-export const ok = false;\n+export const ok = true;\n";
    const shaV1 = createHash("sha256").update(patchV1, "utf8").digest("hex");
    win.exportPatchResponder = (req) => ({
      ok: true,
      export: {
        workerId: String(req.workerId),
        baseSha: "1111111111111111111111111111111111111111",
        headSha: "2222222222222222222222222222222222222222",
        files: [{ path: "src/auth.ts", status: "M", insertions: 1, deletions: 1 }],
        patch: patchV1,
        byteLength: new TextEncoder().encode(patchV1).byteLength,
        sha256: shaV1,
        truncated: false,
      },
    });

    await win.connect();
    await mac.connect();

    let builderId = "";
    let threadId = "";

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.ledger.profiles.upsert({
        profileId: "verifier",
        label: "Codex Blind Verifier",
        roleKind: "verifier",
        notes: "跨引擎独立只读盲审",
        deviceHint: "macbook",
        agent: "codex",
        reasoningEffort: "high",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });

      const out = await instance.dispatcher.startWorker({
        prompt: "在 src/auth.ts 实现令牌过期校验",
        repoRef: "otto",
        newTitle: "令牌过期校验",
        machineHint: "win-pc",
        agent: "pi",
        mode: "write",
        recipe: "gated-standard",
        contract: {
          inScope: ["src/**"],
          doNotEdit: ["schema.sql"],
          verifyCommands: ["npm test"],
          acceptance: ["过期令牌必须拒绝访问"],
          maxRepairRounds: 2,
        },
        provenance: "user:msg_gate_1",
        cmdId: "tool:gate_1",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind !== "dispatched") return;
      builderId = out.workerId;
      threadId = out.threadId;
    });

    await win.waitForCmds(1);
    const startArgs = win.cmds[0]!.args as Record<string, unknown>;
    expect(startArgs.contract).toMatchObject({
      inScope: ["src/**"],
      doNotEdit: ["schema.sql"],
    });

    // Builder reports done (attempt 1) with passing local gateReceipt
    await win.emit("started", builderId, {
      sessionId: "sess-win-b1",
      cwd: "/tmp/wt-b1",
      branch: "otto/auth-exp",
    });
    await win.emit("report", builderId, {
      status: "done",
      summary: "已实现初版校验",
      changes: ["src/auth.ts"],
      git: {
        branch: "otto/auth-exp",
        base: "main",
        ahead: 1,
        dirty: 1,
        filesChanged: 1,
        insertions: 1,
        deletions: 1,
        pushed: false,
      },
      gateReceipt: {
        passed: true,
        checkedAt: Date.now(),
        attempt: 1,
        changedFiles: ["src/auth.ts"],
        outOfScopeFiles: [],
        doNotEditViolations: [],
        commands: [{ command: "npm test", exitCode: 0, durationMs: 120, passed: true }],
        summary: "Scope verified and 1 command passed.",
      },
    });
    await win.emit("settled", builderId, { outcome: "reported" });

    // Cross-machine blind verifier (`codex` on `macbook`) is spawned with `initialPatch`!
    await mac.waitForCmds(1);
    const verifierCmd1 = mac.cmds[0]!;
    expect(verifierCmd1.kind).toBe("start_worker");
    const vArgs1 = verifierCmd1.args as Record<string, unknown>;
    const verifier1Id = String(vArgs1.workerId);
    expect(vArgs1.mode).toBe("readonly");
    expect(vArgs1.agent).toBe("codex");
    expect(vArgs1.initialPatch).toMatchObject({
      baseSha: "1111111111111111111111111111111111111111",
      patch: patchV1,
    });
    expect(String(vArgs1.prompt)).toContain("独立盲审门禁");
    expect(String(vArgs1.prompt)).not.toContain("已实现初版校验"); // context-blind!

    // Premature `done_report` MUST be suppressed, Thread stays `running`, and `archiveThread` refuses!
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const bRow = instance.ledger.workers.get(builderId)!;
      expect(bRow.gateStatus).toBe("pending_review");
      expect(instance.ledger.threads.get(threadId)?.state).toBe("running");

      const doneNotices = instance.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM sh_notify WHERE threadId = ${threadId} AND kind = 'done_report'
      `[0]!.n;
      expect(doneNotices).toBe(0);

      await expect(
        instance.archiveThread({
          id: "req-arch-blocked",
          threadId,
          archived: true,
          cleanupPolicy: "auto",
        }),
      ).rejects.toMatchObject({ code: "thread_active" });
    });

    // Blind verifier #1 claims "pass" while reporting a HIGH severity finding -> downgraded to `needs_revision`!
    await mac.emit("started", verifier1Id, { sessionId: "sess-v1", cwd: "/tmp/ro-v1" });
    await mac.emit("report", verifier1Id, {
      status: "done",
      summary: "基本可用但存在空时间戳绕过",
      answer: JSON.stringify({
        verdict: "pass",
        summary: "exp=0 时会跳过过期判断",
        findings: [
          {
            id: "F1",
            severity: "high",
            file: "src/auth.ts",
            line: 14,
            problem: "if (token.exp) 在 exp=0 时为假值跳过校验",
            requiredFix: "改为 typeof token.exp !== 'number' || token.exp <= now",
          },
        ],
      }),
    });
    await mac.emit("settled", verifier1Id, { outcome: "reported" });

    // Steward automatically sends warm repair prompt (`[PEER_AGENT_REVIEW round=1]`) to `builderId` on `win-pc`!
    await win.waitForCmds(2);
    const repairCmd = win.cmds[1]!;
    expect(repairCmd.kind).toBe("send");
    const repairArgs = repairCmd.args as Record<string, unknown>;
    expect(repairArgs.workerId).toBe(builderId);
    expect(repairArgs.intent).toBe("after");
    expect(String(repairArgs.text)).toContain("[PEER_AGENT_REVIEW round=1]");
    expect(String(repairArgs.text)).toContain("exp=0 时为假值跳过校验");

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const bRow = instance.ledger.workers.get(builderId)!;
      expect(bRow.gateStatus).toBe("repairing");
      expect(bRow.repairRound).toBe(1);
    });

    // Warm builder repairs in place and emits second `report(status="done")`
    await win.emit("started", builderId, { sessionId: "sess-win-b1", cwd: "/tmp/wt-b1" });
    await win.emit("report", builderId, {
      status: "done",
      summary: "已修复 exp=0 绕过并补齐单测",
      changes: ["src/auth.ts"],
      git: {
        branch: "otto/auth-exp",
        base: "main",
        ahead: 2,
        dirty: 0,
        filesChanged: 1,
        insertions: 4,
        deletions: 1,
        pushed: false,
      },
      gateReceipt: {
        passed: true,
        checkedAt: Date.now(),
        attempt: 1,
        changedFiles: ["src/auth.ts"],
        outOfScopeFiles: [],
        doNotEditViolations: [],
        commands: [{ command: "npm test", exitCode: 0, durationMs: 110, passed: true }],
        summary: "Passed.",
      },
    });
    await win.emit("settled", builderId, { outcome: "reported" });

    // Second blind verifier spawns and passes cleanly!
    await mac.waitForCmds(2);
    const verifier2Id = String((mac.cmds[1]!.args as Record<string, unknown>).workerId);
    await mac.emit("started", verifier2Id, { sessionId: "sess-v2", cwd: "/tmp/ro-v2" });
    await mac.emit("report", verifier2Id, {
      status: "done",
      summary: "盲审通过",
      answer: JSON.stringify({
        verdict: "pass",
        summary: "边界校验完整，符合契约。",
        findings: [],
      }),
    });
    await mac.emit("settled", verifier2Id, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 80));

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const bRow = instance.ledger.workers.get(builderId)!;
      expect(bRow.gateStatus).toBe("passed");
      expect(bRow.repairRound).toBe(1);
      expect(instance.ledger.threads.get(threadId)?.state).toBe("idle");

      const doneNotices = instance.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM sh_notify WHERE threadId = ${threadId} AND kind = 'done_report'
      `[0]!.n;
      expect(doneNotices).toBe(1);

      const verdicts = instance.ledger.artifacts.listByThread(threadId, "review_verdict");
      expect(verdicts).toHaveLength(2);
      expect(instance.ledger.artifacts.get(verdicts[1]!.artifactId)?.metadata).toMatchObject({
        independence: {cleanSession:true, outsideWriteLineage:false, baselineVerified:false},
      });
    });

    win.close();
    mac.close();
  });

  it("escalates reject/exhausted gate to waiting_you decision card and handles accept_as_is deterministically", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    await mac.connect();

    let builderId = "";
    let threadId = "";

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const out = await instance.dispatcher.startWorker({
        prompt: "重构核心模块",
        repoRef: "otto",
        newTitle: "重构核心模块",
        agent: "pi",
        mode: "write",
        recipe: "gated-standard",
        contract: {
          maxRepairRounds: 0,
        },
        provenance: "user:msg_esc",
        cmdId: "tool:esc_1",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind !== "dispatched") return;
      builderId = out.workerId;
      threadId = out.threadId;
    });

    await mac.waitForCmds(1);
    await mac.emit("started", builderId, {
      sessionId: "s-esc-b",
      cwd: "/tmp/wt-esc",
      branch: "otto/refactor",
    });
    await mac.emit("report", builderId, {
      status: "done",
      summary: "完成重构",
      git: {
        branch: "otto/refactor",
        base: "main",
        ahead: 1,
        dirty: 0,
        filesChanged: 2,
        insertions: 10,
        deletions: 4,
        pushed: false,
      },
    });
    await mac.emit("settled", builderId, { outcome: "reported" });

    // Same-machine cross-family blind verifier (`codex` on branch `otto/refactor`)
    await mac.waitForCmds(2);
    const vArgs = mac.cmds[1]!.args as Record<string, unknown>;
    const verifierId = String(vArgs.workerId);
    expect(vArgs.agent).toBe("codex");
    expect(vArgs.base).toBe("otto/refactor");

    await mac.emit("started", verifierId, { sessionId: "s-esc-v", cwd: "/tmp/ro-esc" });
    await mac.emit("report", verifierId, {
      status: "done",
      summary: "方向不符",
      answer: JSON.stringify({
        verdict: "reject",
        summary: "改动破坏了现有向后兼容接口",
        findings: [
          {
            id: "F1",
            severity: "blocker",
            file: "src/index.ts",
            problem: "删除了公开导出函数",
            requiredFix: "保留兼容导出并走弃用过渡",
          },
        ],
      }),
    });
    await mac.emit("settled", verifierId, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 80));

    let gateCardProviderMsgId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(builderId)?.gateStatus).toBe("escalated");
      expect(instance.ledger.threads.get(threadId)?.state).toBe("waiting_you");

      const cardRow = instance.sql<{ id: string; providerMsgId: string | null }>`
        SELECT id, providerMsgId FROM sh_outbound
        WHERE threadId = ${threadId} AND kind = 'card' AND id LIKE ${`gate:${builderId}:%`}
        ORDER BY createdAt DESC LIMIT 1
      `[0];
      expect(cardRow).toBeDefined();
      gateCardProviderMsgId = cardRow!.providerMsgId ?? cardRow!.id;

      await instance.dispatcher.handleCardAction({
        operatorId: "owner",
        action: `gate:${builderId}:accept_as_is`,
        cardMsgId: gateCardProviderMsgId,
      });

      expect(instance.ledger.workers.get(builderId)?.gateStatus).toBe("passed");
      expect(instance.ledger.threads.get(threadId)?.state).toBe("idle");
      const doneNotices = instance.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM sh_notify WHERE threadId = ${threadId} AND kind = 'done_report'
      `[0]!.n;
      expect(doneNotices).toBe(1);
    });

    mac.close();
  });
});
