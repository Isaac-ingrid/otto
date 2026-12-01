// Fault-injection & recovery suite for Next-Iteration orchestration hardening:
// - F3: Verifier / parallel leg / committee member start_failed or reaped (`lost`) never wedges barriers.
// - F4: DO restart mid-`premerging` or mid-`pending_review` is recovered idempotently by `sweepOrchestration`.
// - F5: Refused `sendToWorker` during gate/premerge repair escalates immediately; gate `abort` notifies parallel groups.
// - F6: Same-machine dirty-edit blind review fails closed on patch export failure; verifier prompt includes baseSha & diff excerpt.
// - Feature F1: `POST /app/api/threads/:id/stop { cancelOrchestration: true }` acts as an escape hatch and unlocks archiveThread.
import { createHash } from "node:crypto";
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import type { ThreadArchiveInput, ThreadArchiveResult } from "../src/workspace-api.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  webLogin,
} from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  sweepOrchestration: (now?: number) => Promise<{
    committees: number;
    gates: number;
    parallelGroups: number;
  }>;
  archiveThread: (input: ThreadArchiveInput) => Promise<ThreadArchiveResult>;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

const ORIGIN = "https://example.com";

async function pollUntil(check: () => Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("pollUntil timed out");
}

function makePatch(file: string, content: string): { patch: string; sha256: string } {
  const patch =
    `diff --git a/${file} b/${file}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${content}\n`;
  return { patch, sha256: createHash("sha256").update(patch, "utf8").digest("hex") };
}

function seedWorkerEvent(
  instance: InternalSteward,
  ev: Record<string, unknown> & { workerId: string; seq: number; ts: number; type: string },
): void {
  instance.sql`
    INSERT OR IGNORE INTO worker_ack (workerId, upTo, processedUpTo)
    VALUES (${ev.workerId}, 0, 0)
  `;
  instance.sql`
    INSERT OR IGNORE INTO event_inbox (workerId, seq, payload, receivedAt)
    VALUES (${ev.workerId}, ${ev.seq}, ${JSON.stringify(ev)}, ${ev.ts})
  `;
  instance.sql`
    UPDATE worker_ack SET upTo = MAX(upTo, ${ev.seq}) WHERE workerId = ${ev.workerId}
  `;
  instance.ledger.applyPendingEvents();
}

describe("Orchestration Watchdog, Fail-Closed Blind Review & Escape Hatch (F3/F4/F5/F6/Feature F1)", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("F3: verifier start_failed triggers sweepOrchestration and escalates builder out of pending_review; reaped lost verifier also escalates", async () => {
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

    const p1 = makePatch("src/guard.ts", "export const guard = true;");
    win.exportPatchResponder = (req) => ({
      ok: true,
      export: {
        workerId: String(req.workerId),
        baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        files: [{ path: "src/guard.ts", status: "A", insertions: 1, deletions: 0 }],
        patch: p1.patch,
        byteLength: p1.patch.length,
        sha256: p1.sha256,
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
        notes: "blind review",
        deviceHint: "macbook",
        agent: "codex",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });

      const out = await instance.dispatcher.startWorker({
        prompt: "实现 guard.ts",
        repoRef: "otto",
        newTitle: "Verifier 启动失败测试",
        machineHint: "win-pc",
        agent: "pi",
        mode: "write",
        recipe: "gated-standard",
        contract: { inScope: ["src/**"], maxRepairRounds: 1 },
        provenance: "user:msg_f3_v1",
        cmdId: "tool:f3_v1",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind !== "dispatched") return;
      builderId = out.workerId;
      threadId = out.threadId;
    });

    await win.waitForCmds(1);
    await win.emit("started", builderId, { sessionId: "s-b1", cwd: "/tmp/b1", branch: "otto/f3-b1" });
    await win.emit("report", builderId, {
      status: "done",
      summary: "完成 guard.ts",
      changes: ["src/guard.ts"],
      git: { branch: "otto/f3-b1", base: "main", ahead: 1, dirty: 1, filesChanged: 1, insertions: 1, deletions: 0, pushed: false },
    });
    await win.emit("settled", builderId, { outcome: "reported" });

    // Blind verifier dispatched to macbook
    await mac.waitForCmds(1);
    const vCmd = mac.cmds[0]!;
    const vArgs = vCmd.args as Record<string, unknown>;
    const verifierId = String(vArgs.workerId);
    // F6 prompt check: includes baseSha and diff excerpt
    expect(String(vArgs.prompt)).toContain("## 待审基准与差异快照");
    expect(String(vArgs.prompt)).toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(String(vArgs.prompt)).toContain("+export const guard = true;");

    // Simulate start_failed on verifier!
    mac.send({
      t: "cmd_result",
      re: String(vCmd.id),
      ok: false,
      error: { code: "spawn_failed", message: "codex binary missing" },
    });

    // ConnectorProtocol.onWorkerStartFailed -> sweepOrchestration -> escalates builder out of pending_review!
    await pollUntil(async () => {
      return runInDurableObject(ownerStub(), async (raw: Steward) => {
        const instance = raw as unknown as InternalSteward;
        return instance.ledger.workers.get(builderId)?.gateStatus === "escalated";
      });
    });

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(verifierId)?.state).toBe("broken");
      expect(instance.ledger.workers.get(builderId)?.gateStatus).toBe("escalated");
      expect(instance.ledger.qualityGates.listRunning()).toHaveLength(0);
      expect(instance.ledger.questions.openForThread(threadId)?.qid).toBe(`gate:${builderId}`);
      // N10: verifier's q_start_* card was superseded so only the single gate card stays open.
      const openQids = instance.sql<{ qid: string }>`
        SELECT qid FROM sh_question WHERE threadId = ${threadId} AND status = 'open'
      `.map((r) => r.qid);
      expect(openQids).toEqual([`gate:${builderId}`]);

      // Also verify reaped (`lost`) verifier gets adjudicated by sweepOrchestration
      const lostVerifier = "w_lost_verifier_test";
      instance.ledger.workers.register({
        workerId: lostVerifier,
        threadId,
        deviceId: mac.deviceId,
        repoId: "repo-mac",
        agent: "codex",
        mode: "readonly",
        cmdId: "cmd:lost-v",
        parentWorker: builderId,
        workerRelation: "sibling",
      });
      instance.ledger.workers.reapWorker(lostVerifier, true);
      expect(instance.ledger.workers.get(lostVerifier)?.state).toBe("lost");
      instance.ledger.workers.setGateState(builderId, { gateStatus: "pending_review" });
      instance.ledger.questions.close(`gate:${builderId}`, "reset");
      instance.ledger.qualityGates.createReview({
        threadId,
        builderWorkerId: builderId,
        builderSeq: 99,
        verifierWorkerId: lostVerifier,
        round: 2,
      });

      const swept = await instance.sweepOrchestration(Date.now());
      expect(swept.gates).toBeGreaterThanOrEqual(1);
      expect(instance.ledger.workers.get(builderId)?.gateStatus).toBe("escalated");
      expect(instance.ledger.qualityGates.listRunning()).toHaveLength(0);
    });
  });

  it("F3 + F5: parallel group escalates cleanly when a leg is reaped (`lost`); committee advances when a member is `lost`", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    mac.patchRelay = true;
    mac.premergeVerify = true;
    await mac.connect();

    let threadId = "";
    let groupId = "";
    let legIds: string[] = [];

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const dispatched = await instance.dispatcher.dispatchPlan({
        topology: "split",
        repoRef: "otto",
        newTitle: "并行腿失联恢复测试",
        legs: [
          { legId: "api", prompt: "改 api", contract: { inScope: ["src/api/**"] } },
          { legId: "ui", prompt: "改 ui", contract: { inScope: ["src/ui/**"] } },
        ],
        provenance: "user:msg_f3_par",
        cmdId: "tool:f3_par",
      });
      expect(dispatched.kind).toBe("dispatched");
      if (dispatched.kind !== "dispatched") return;
      threadId = dispatched.threadId;
      groupId = dispatched.groupId;
      legIds = dispatched.legs.map((l) => l.workerId);
    });

    await mac.waitForCmds(2);
    // Leg 0 finishes cleanly
    await mac.emit("started", legIds[0]!, { sessionId: "s-leg0", cwd: "/tmp/l0", branch: "otto/l0" });
    await mac.emit("report", legIds[0]!, { status: "done", summary: "api done", changes: ["src/api/a.ts"] });
    await mac.emit("settled", legIds[0]!, { outcome: "reported" });
    await pollUntil(async () => {
      return runInDurableObject(ownerStub(), async (raw: Steward) => {
        const instance = raw as unknown as InternalSteward;
        const w = instance.ledger.workers.get(legIds[0]!);
        return w?.state === "idle" && w.gateStatus !== "pending_review";
      });
    });

    // Leg 1 is reaped as `lost`
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.ledger.workers.reapWorker(legIds[1]!, true);
      expect(instance.ledger.workers.get(legIds[1]!)?.state).toBe("lost");

      const swept = await instance.sweepOrchestration(Date.now());
      expect(swept.parallelGroups).toBeGreaterThanOrEqual(1);
      expect(instance.ledger.parallelGroups.get(groupId)?.status).toBe("failed");
      // Thread is no longer trapped in `running`
      expect(instance.ledger.threads.get(threadId)?.state).not.toBe("running");

      // Also verify a gated leg marked gate_aborted escalates its parallel group cleanly
      const abortThread = instance.ledger.threads.create({ title: "门禁中止通知并行组", goal: "gate abort", repoIds: ["repo-mac"] });
      const aLeg = "w_gate_abort_leg";
      instance.ledger.workers.register({
        workerId: aLeg,
        threadId: abortThread.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-mac",
        agent: "pi",
        mode: "write",
        cmdId: "cmd:aLeg",
      });
      seedWorkerEvent(instance, { workerId: aLeg, seq: 1, ts: Date.now(), type: "report", status: "done", summary: "done" });
      seedWorkerEvent(instance, { workerId: aLeg, seq: 2, ts: Date.now(), type: "settled", outcome: "reported" });
      instance.ledger.workers.markOutcome(aLeg, "gate_aborted");
      const abortGrp = instance.ledger.parallelGroups.create({
        threadId: abortThread.threadId,
        repoRef: "otto",
        topology: "split",
        status: "running",
        legWorkerIds: [aLeg],
        integrationDeviceId: mac.deviceId,
        integrationRepoId: "repo-mac",
      });
      instance.sql`UPDATE sh_worker SET groupId = ${abortGrp.groupId}, legRole = 'api', workerRelation = 'parallel_leg' WHERE workerId = ${aLeg}`;
      await instance.dispatcher.onParallelGroupWorkerSettled(aLeg);
      expect(instance.ledger.parallelGroups.get(abortGrp.groupId)?.status).toBe("escalated");

      // Also verify committee advances when one of its members is `lost`
      const cmtThread = instance.ledger.threads.create({ title: "会诊失联测试", goal: "诊断故障", repoIds: ["repo-mac"] });
      const m1 = "w_cmt_m1";
      const m2 = "w_cmt_m2";
      for (const id of [m1, m2]) {
        instance.ledger.workers.register({
          workerId: id,
          threadId: cmtThread.threadId,
          deviceId: mac.deviceId,
          repoId: "repo-mac",
          agent: "pi",
          mode: "readonly",
          cmdId: `cmd:${id}`,
        });
      }
      seedWorkerEvent(instance, {
        workerId: m1,
        seq: 1,
        ts: Date.now(),
        type: "settled",
        outcome: "reported",
      });
      instance.ledger.workers.reapWorker(m2, true);
      const cmt = instance.ledger.committees.create({
        threadId: cmtThread.threadId,
        repoId: "repo-mac",
        topic: "诊断故障",
        memberWorkerIds: [m1, m2],
      });
      const sweptCmt = await instance.sweepOrchestration(Date.now());
      expect(sweptCmt.committees).toBe(1);
      expect(instance.ledger.committees.get(cmt.committeeId)?.status).toBe("completed");
    });
  });

  it("F4: sweepOrchestration recovers DO restart mid-premerging and mid-pending_review idempotently", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    mac.patchRelay = true;
    mac.premergeVerify = true;

    const pApi = makePatch("src/api/a.ts", "export const a = 1;");
    const pUi = makePatch("src/ui/u.ts", "export const u = 2;");
    mac.exportPatchResponder = (req) => {
      const p = String(req.workerId).endsWith("1") ? pApi : pUi;
      return {
        ok: true,
        export: {
          workerId: String(req.workerId),
          baseSha: "1111111111111111111111111111111111111111",
          headSha: "2222222222222222222222222222222222222222",
          files: [{ path: "src/file.ts", status: "A", insertions: 1, deletions: 0 }],
          patch: p.patch,
          byteLength: p.patch.length,
          sha256: p.sha256,
          truncated: false,
        },
      };
    };
    let premergeCalls = 0;
    mac.premergeVerifyResponder = () => {
      premergeCalls += 1;
      return {
        ok: true,
        result: {
          passed: true,
          headSha: "3333333333333333333333333333333333333333",
          combinedPatch: `${pApi.patch}${pUi.patch}`,
          combinedFiles: [{ path: "src/api/a.ts", status: "A" }],
          summary: "Recovered premerge passed.",
        },
      };
    };

    await mac.connect();

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      // 1. Seed a parallel group stranded in `premerging` (simulating DO crash wiping inFlightPremerges)
      const t = instance.ledger.threads.create({ title: "DO 重启 premerging 恢复", goal: "premerge recovery", repoIds: ["repo-mac"] });
      const l1 = "w_pm_leg_1";
      const l2 = "w_pm_leg_2";
      for (const id of [l1, l2]) {
        instance.ledger.workers.register({
          workerId: id,
          threadId: t.threadId,
          deviceId: mac.deviceId,
          repoId: "repo-mac",
          agent: "pi",
          mode: "write",
          cmdId: `cmd:${id}`,
        });
        seedWorkerEvent(instance, {
          workerId: id,
          seq: 1,
          ts: Date.now(),
          type: "report",
          status: "done",
          summary: "done",
        });
        seedWorkerEvent(instance, {
          workerId: id,
          seq: 2,
          ts: Date.now(),
          type: "settled",
          outcome: "reported",
        });
      }
      const grp = instance.ledger.parallelGroups.create({
        threadId: t.threadId,
        repoRef: "otto",
        topology: "split",
        legWorkerIds: [l1, l2],
        status: "running",
        integrationDeviceId: mac.deviceId,
        integrationRepoId: "repo-mac",
      });
      instance.sql`UPDATE sh_worker SET groupId = ${grp.groupId}, legRole = 'api', workerRelation = 'parallel_leg' WHERE workerId = ${l1}`;
      instance.sql`UPDATE sh_worker SET groupId = ${grp.groupId}, legRole = 'ui', workerRelation = 'parallel_leg' WHERE workerId = ${l2}`;
      expect(instance.ledger.parallelGroups.claimPremerge(grp.groupId)).toBe(true);
      expect(instance.ledger.parallelGroups.get(grp.groupId)?.status).toBe("premerging");

      // Sweep detects non-in-flight `premerging`, reopens and drives premerge_verify to completion!
      const swept = await instance.sweepOrchestration(Date.now());
      expect(swept.parallelGroups).toBeGreaterThanOrEqual(1);
      expect(premergeCalls).toBe(1);
      expect(instance.ledger.parallelGroups.get(grp.groupId)?.status).toBe("completed");

      // 2. Seed a builder stranded in `pending_review` with no sh_gate_review row (DO crashed during exportWorkerPatch)
      instance.ledger.profiles.upsert({
        profileId: "verifier",
        label: "Codex Verifier",
        roleKind: "verifier",
        notes: "blind review",
        deviceHint: "macbook",
        agent: "codex",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
      const t2 = instance.ledger.threads.create({ title: "DO 重启 pending_review 恢复", goal: "pending_review recovery", repoIds: ["repo-mac"] });
      const bId = "w_pr_crash_1";
      instance.ledger.workers.register({
        workerId: bId,
        threadId: t2.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-mac",
        agent: "pi",
        mode: "write",
        cmdId: `cmd:${bId}`,
        recipe: "gated-standard",
        contract: { inScope: ["src/**"] },
        gateStatus: "pending_review",
      });
      seedWorkerEvent(instance, {
        workerId: bId,
        seq: 1,
        ts: Date.now(),
        type: "started",
        sessionId: "s-bpr",
        cwd: "/tmp/bpr",
        branch: "otto/bpr",
      });
      seedWorkerEvent(instance, {
        workerId: bId,
        seq: 2,
        ts: Date.now(),
        type: "report",
        status: "done",
        summary: "done",
        git: { branch: "otto/bpr", base: "main", ahead: 1, dirty: 1, filesChanged: 1, insertions: 1, deletions: 0, pushed: false },
      });
      seedWorkerEvent(instance, {
        workerId: bId,
        seq: 3,
        ts: Date.now(),
        type: "settled",
        outcome: "reported",
      });

      const swept2 = await instance.sweepOrchestration(Date.now());
      expect(swept2.gates).toBeGreaterThanOrEqual(1);
      expect(instance.ledger.qualityGates.listRunning()).toHaveLength(1);
      expect(instance.ledger.qualityGates.latestForBuilder(bId)?.status).toBe("running");
    });
  });

  it("F6 + F5: same-machine dirty builder fails closed when exportWorkerPatch fails; refused gate repair escalates instead of hanging", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    mac.patchRelay = true;
    mac.exportPatchResponder = () => ({
      ok: false,
      code: "patch_too_large",
      message: "diff exceeds 512KB limit",
    });
    await mac.connect();

    let builderId = "";
    let threadId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.ledger.profiles.upsert({
        profileId: "verifier",
        label: "Same-machine Verifier",
        roleKind: "verifier",
        notes: "same-machine blind review",
        deviceHint: "macbook",
        agent: "codex",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
      const out = await instance.dispatcher.startWorker({
        prompt: "大补丁脏改动",
        repoRef: "otto",
        newTitle: "F6 脏改动降级阻断",
        machineHint: "macbook",
        agent: "pi",
        mode: "write",
        recipe: "gated-standard",
        contract: { inScope: ["src/**"], maxRepairRounds: 1 },
        provenance: "user:msg_f6",
        cmdId: "tool:f6",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind !== "dispatched") return;
      builderId = out.workerId;
      threadId = out.threadId;
    });

    await mac.waitForCmds(1);
    await mac.emit("started", builderId, { sessionId: "s-f6", cwd: "/tmp/f6", branch: "otto/f6" });
    await mac.emit("report", builderId, {
      status: "done",
      summary: "dirty edits",
      changes: ["src/big.ts"],
      git: { branch: "otto/f6", base: "main", ahead: 0, dirty: 2, filesChanged: 2, insertions: 50, deletions: 0, pushed: false },
    });
    await mac.emit("settled", builderId, { outcome: "reported" });

    // MUST escalate immediately and MUST NOT spawn a verifier on stale `otto/f6` branch!
    await pollUntil(async () => {
      return runInDurableObject(ownerStub(), async (raw: Steward) => {
        const instance = raw as unknown as InternalSteward;
        return instance.ledger.workers.get(builderId)?.gateStatus === "escalated";
      });
    });

    expect(mac.cmds.filter((c) => c.kind === "start_worker")).toHaveLength(1);

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const q = instance.ledger.questions.openForThread(threadId);
      expect(q?.qid).toBe(`gate:${builderId}`);
      expect(q?.text).toContain("patch_too_large");

      // F5: Local gate failure when builder cannot accept sendToWorker refuses auto-repair and escalates immediately
      const t2 = instance.ledger.threads.create({ title: "F5 返修被拒测试", goal: "refused repair", repoIds: ["repo-mac"] });
      const b2 = "w_f5_refused";
      instance.ledger.workers.register({
        workerId: b2,
        threadId: t2.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-mac",
        agent: "pi",
        mode: "write",
        cmdId: "cmd:f5_ref",
        recipe: "gated-standard",
        contract: { inScope: ["src/**"], maxRepairRounds: 2 },
        gateStatus: "pending_review",
      });
      seedWorkerEvent(instance, {
        workerId: b2,
        seq: 1,
        ts: Date.now(),
        type: "report",
        status: "done",
        summary: "failed gate",
        gateReceipt: {
          passed: false,
          checkedAt: Date.now(),
          attempt: 2,
          changedFiles: ["src/a.ts"],
          outOfScopeFiles: [],
          doNotEditViolations: [],
          commands: [{ command: "pnpm test", exitCode: 1, durationMs: 50, passed: false, outputTail: "FAIL" }],
          failureCode: "verify_command_failed",
          summary: "pnpm test failed",
        },
      });
      seedWorkerEvent(instance, {
        workerId: b2,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "reported",
      });
      // Spy sendToWorker to simulate a runtime refusal -> must escalate immediately instead of sticking in repairing!
      const spy = vi.spyOn(instance.dispatcher, "sendToWorker").mockResolvedValueOnce({
        kind: "refused",
        reason: "worker_broken_during_repair",
      });
      try {
        await instance.dispatcher.runBuilderQualityGate(b2, 1);
      } finally {
        spy.mockRestore();
      }
      expect(instance.ledger.workers.get(b2)?.gateStatus).toBe("escalated");
    });
  });

  it("Feature F1: POST /app/api/threads/:id/stop { cancelOrchestration: true } clears stuck gates/groups/committees and unlocks archiveThread", async () => {
    const mac = await pairFakeConnector("macbook", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-mac", name: "otto" }],
    });
    await mac.connect();

    let threadId = "";
    let groupId = "";
    let builderId = "";
    let committeeId = "";

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "逃生阀解锁测试", goal: "escape hatch", repoIds: ["repo-mac"] });
      threadId = t.threadId;
      builderId = "w_escape_builder";
      const verifierId = "w_escape_verifier";
      instance.ledger.workers.register({
        workerId: builderId,
        threadId,
        deviceId: mac.deviceId,
        repoId: "repo-mac",
        agent: "pi",
        mode: "write",
        cmdId: "cmd:esc_b",
        recipe: "gated-standard",
        gateStatus: "pending_review",
      });
      seedWorkerEvent(instance, { workerId: builderId, seq: 1, ts: Date.now(), type: "settled", outcome: "reported" });

      instance.ledger.workers.register({
        workerId: verifierId,
        threadId,
        deviceId: mac.deviceId,
        repoId: "repo-mac",
        agent: "pi",
        mode: "readonly",
        cmdId: "cmd:esc_v",
        parentWorker: builderId,
        workerRelation: "sibling",
      });
      seedWorkerEvent(instance, { workerId: verifierId, seq: 1, ts: Date.now(), type: "settled", outcome: "reported" });

      instance.ledger.qualityGates.createReview({
        threadId,
        builderWorkerId: builderId,
        builderSeq: 1,
        verifierWorkerId: verifierId,
        round: 1,
      });

      const grp = instance.ledger.parallelGroups.create({
        threadId,
        repoRef: "otto",
        topology: "split",
        legWorkerIds: [builderId],
        status: "running",
        integrationDeviceId: mac.deviceId,
        integrationRepoId: "repo-mac",
      });
      groupId = grp.groupId;

      const cmt = instance.ledger.committees.create({
        threadId,
        repoId: "repo-mac",
        topic: "卡住的会诊",
        memberWorkerIds: [verifierId],
      });
      committeeId = cmt.committeeId;

      instance.ledger.questions.insert({
        qid: `gate:${builderId}`,
        threadId,
        workerId: builderId,
        text: "门禁卡住",
      });

      // Before escape hatch, archiveThread MUST refuse with thread_active
      await expect(
        instance.archiveThread({
          id: "arch-before-escape",
          threadId,
          archived: true,
          cleanupPolicy: "keep",
        }),
      ).rejects.toMatchObject({ code: "thread_active" });
    });

    const cookie = await webLogin();
    const wsRes = await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } });
    expect(wsRes.status).toBe(200);
    const { csrf } = (await wsRes.json()) as { csrf: string };

    const stopRes = await SELF.fetch(`${ORIGIN}/app/api/threads/${encodeURIComponent(threadId)}/stop`, {
      method: "POST",
      headers: {
        cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({ id: "stop-escape-1", cancelOrchestration: true }),
    });
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as {
      ok: boolean;
      cancelledGates?: string[];
      cancelledParallelGroups?: string[];
      cancelledCommittees?: string[];
    };
    expect(stopBody.ok).toBe(true);
    expect(stopBody.cancelledGates).toEqual([builderId]);
    expect(stopBody.cancelledParallelGroups).toEqual([groupId]);
    expect(stopBody.cancelledCommittees).toEqual([committeeId]);

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(builderId)?.gateStatus).toBe("none");
      expect(instance.ledger.qualityGates.listRunning()).toHaveLength(0);
      expect(instance.ledger.parallelGroups.get(groupId)?.status).toBe("failed");
      expect(instance.ledger.committees.get(committeeId)?.status).toBe("completed");
      expect(instance.ledger.questions.openForThread(threadId)).toBeNull();

      // Now archiveThread succeeds!
      const archived = await instance.archiveThread({
        id: "arch-after-escape",
        threadId,
        archived: true,
        cleanupPolicy: "keep",
      });
      expect(archived.archived).toBe(true);
    });
  });

  it("N4 + N5: watchdog never adjudicates warm-reused verifier with round-1 verdict, and dirty round-2 edits cold-start with initialPatch", async () => {
    const mac = await pairFakeConnector("mac-n45", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-n45", name: "otto" }],
    });
    mac.patchRelay = true;
    const pDirty = makePatch("src/fix.ts", "export const fixed = true;");
    mac.exportPatchResponder = (req) => ({
      ok: true,
      export: {
        workerId: String(req.workerId),
        baseSha: "1111111111111111111111111111111111111111",
        headSha: "2222222222222222222222222222222222222222",
        files: [{ path: "src/fix.ts", status: "M", insertions: 1, deletions: 0 }],
        patch: pDirty.patch,
        byteLength: pDirty.patch.length,
        sha256: pDirty.sha256,
        truncated: false,
      },
    });
    await mac.connect();

    let builderCleanId = "";
    let builderDirtyId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.ledger.profiles.upsert({
        profileId: "verifier",
        label: "Codex Verifier",
        roleKind: "verifier",
        notes: "blind review",
        deviceHint: "mac-n45",
        agent: "codex",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
      const rClean = await instance.dispatcher.startWorker({
        prompt: "N4 干净分支复审",
        repoRef: "otto",
        newTitle: "N4 复用防误裁",
        machineHint: "mac-n45",
        agent: "pi",
        mode: "write",
        recipe: "gated-standard",
        contract: { inScope: ["src/**"], maxRepairRounds: 2 },
        provenance: "user:msg_n4",
        cmdId: "tool:n4",
      });
      if (rClean.kind === "dispatched") builderCleanId = rClean.workerId;

      const rDirty = await instance.dispatcher.startWorker({
        prompt: "N5 脏工作树复审",
        repoRef: "otto",
        newTitle: "N5 脏改动禁复用",
        machineHint: "mac-n45",
        agent: "pi",
        mode: "write",
        recipe: "gated-standard",
        contract: { inScope: ["src/**"], maxRepairRounds: 2 },
        provenance: "user:msg_n5",
        cmdId: "tool:n5",
      });
      if (rDirty.kind === "dispatched") builderDirtyId = rDirty.workerId;
    });
    await mac.waitForCmds(2);

    // --- Part A (N4): clean branch reuses warm verifier; immediate watchdog sweep MUST NOT adjudicate with round 1!
    await mac.emit("started", builderCleanId, { sessionId: "s-bc", cwd: "/tmp/bc", branch: "otto/n4-clean" });
    await mac.emit("report", builderCleanId, {
      status: "done",
      summary: "round 1",
      changes: ["src/a.ts"],
      git: { branch: "otto/n4-clean", base: "main", ahead: 1, dirty: 0, filesChanged: 1, insertions: 5, deletions: 0, pushed: false },
    });
    await mac.emit("settled", builderCleanId, { outcome: "reported" });

    await mac.waitForCmds(3);
    const vCleanId = String((mac.cmds[2]!.args as Record<string, unknown>).workerId);
    await mac.emit("started", vCleanId, { sessionId: "s-vc", cwd: "/tmp/vc" });
    await mac.emit("report", vCleanId, {
      status: "done",
      summary: "round 1 needs revision",
      answer: JSON.stringify({
        verdict: "needs_revision",
        summary: "round 1 finding",
        findings: [{ id: "F1", severity: "high", file: "src/a.ts", problem: "bug", requiredFix: "fix it" }],
      }),
    });
    await mac.emit("settled", vCleanId, { outcome: "reported" });

    // Builder gets repair send (#4), completes round 2 cleanly -> warm reuse send (#5) to vCleanId while vCleanId is still idle
    await mac.waitForCmds(4);
    await mac.emit("started", builderCleanId, { sessionId: "s-bc", cwd: "/tmp/bc", branch: "otto/n4-clean" });
    await mac.emit("report", builderCleanId, {
      status: "done",
      summary: "round 2 fixed",
      changes: ["src/a.ts"],
      git: { branch: "otto/n4-clean", base: "main", ahead: 2, dirty: 0, filesChanged: 1, insertions: 7, deletions: 1, pushed: false },
    });
    await mac.emit("settled", builderCleanId, { outcome: "reported" });
    await mac.waitForCmds(5);
    expect(mac.cmds[4]!.kind).toBe("send");
    expect((mac.cmds[4]!.args as Record<string, unknown>).workerId).toBe(vCleanId);

    // Run watchdog sweep IMMEDIATELY while warm vCleanId is STILL `idle` awaiting round-2 execution!
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(vCleanId)?.state).toBe("idle");
      await instance.sweepOrchestration(Date.now());
      // Review MUST remain `running` and builder MUST remain `pending_review` (never adjudicated with Round 1!)
      const running = instance.ledger.qualityGates.listRunning().filter((r) => r.builderWorkerId === builderCleanId);
      expect(running).toHaveLength(1);
      expect(running[0]!.verifierBaseSeq).toBeGreaterThan(0);
      expect(instance.ledger.workers.get(builderCleanId)?.gateStatus).toBe("pending_review");
    });

    // Now vCleanId emits round-2 pass -> builder passes!
    await mac.emit("started", vCleanId, { sessionId: "s-vc", cwd: "/tmp/vc" });
    await mac.emit("report", vCleanId, {
      status: "done",
      summary: "round 2 passed",
      answer: JSON.stringify({ verdict: "pass", summary: "all fixed", findings: [] }),
    });
    await mac.emit("settled", vCleanId, { outcome: "reported" });
    await pollUntil(async () =>
      runInDurableObject(ownerStub(), (raw: Steward) => {
        const instance = raw as unknown as InternalSteward;
        return instance.ledger.workers.get(builderCleanId)?.gateStatus === "passed";
      }),
    );

    // --- Part B (N5): dirty round-2 edits MUST NOT reuse warm verifier; MUST cold-start with initialPatch!
    await mac.emit("started", builderDirtyId, { sessionId: "s-bd", cwd: "/tmp/bd", branch: "otto/n5-dirty" });
    await mac.emit("report", builderDirtyId, {
      status: "done",
      summary: "r1 clean",
      changes: ["src/fix.ts"],
      git: { branch: "otto/n5-dirty", base: "main", ahead: 1, dirty: 0, filesChanged: 1, insertions: 2, deletions: 0, pushed: false },
    });
    await mac.emit("settled", builderDirtyId, { outcome: "reported" });
    await mac.waitForCmds(6);
    const vDirtyR1Id = String((mac.cmds[5]!.args as Record<string, unknown>).workerId);
    await mac.emit("started", vDirtyR1Id, { sessionId: "s-vd1", cwd: "/tmp/vd1" });
    await mac.emit("report", vDirtyR1Id, {
      status: "done",
      summary: "r1 needs fix",
      answer: JSON.stringify({
        verdict: "needs_revision",
        summary: "fix dirty bug",
        findings: [{ id: "F1", severity: "high", file: "src/fix.ts", problem: "missing check", requiredFix: "add check" }],
      }),
    });
    await mac.emit("settled", vDirtyR1Id, { outcome: "reported" });

    await mac.waitForCmds(7); // repair send to builderDirtyId
    await mac.emit("started", builderDirtyId, { sessionId: "s-bd", cwd: "/tmp/bd", branch: "otto/n5-dirty" });
    await mac.emit("report", builderDirtyId, {
      status: "done",
      summary: "r2 dirty uncommitted edits",
      changes: ["src/fix.ts"],
      git: { branch: "otto/n5-dirty", base: "main", ahead: 1, dirty: 1, filesChanged: 1, insertions: 4, deletions: 0, pushed: false },
    });
    await mac.emit("settled", builderDirtyId, { outcome: "reported" });

    // Round 2 MUST spawn a fresh `start_worker` with `initialPatch` (NOT `send` to vDirtyR1Id!)
    await mac.waitForCmds(8);
    const r2Cmd = mac.cmds[7]!;
    expect(r2Cmd.kind).toBe("start_worker");
    const r2Args = r2Cmd.args as Record<string, unknown>;
    expect(r2Args.workerId).not.toBe(vDirtyR1Id);
    expect(r2Args.initialPatch).toBeTruthy();
    mac.close();
  });

  it("N7 + N8 + N9: waits for offline machines before escalating, prevents cancelled group overwrite, keeps parallel group open on gate escalation, and survives >256KiB combinedPatch", async () => {
    const mac = await pairFakeConnector("mac-n789", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-n789", name: "otto" }],
    });
    mac.patchRelay = true;
    mac.premergeVerify = true;
    const pLeg = makePatch("src/leg.ts", "export const leg = 1;");
    mac.exportPatchResponder = (req) => ({
      ok: true,
      export: {
        workerId: String(req.workerId),
        baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        files: [{ path: "src/leg.ts", status: "A", insertions: 1, deletions: 0 }],
        patch: pLeg.patch,
        byteLength: pLeg.patch.length,
        sha256: pLeg.sha256,
        truncated: false,
      },
    });
    // Return a combinedPatch within the Zod char limit (<=262,144 chars) whose UTF-8 byte length exceeds 256KiB
    // (100,000 CJK chars = 300,000 UTF-8 bytes) so `artifacts.store()` throws — verifying N9 never fails a passing premerge!
    const hugeCombinedPatch = `diff --git a/src/leg.ts b/src/leg.ts\n+${"汉".repeat(100_000)}\n`;
    mac.premergeVerifyResponder = () => ({
      ok: true,
      result: {
        passed: true,
        headSha: "cccccccccccccccccccccccccccccccccccccccc",
        keptBranch: "otto/n9-integrated",
        combinedPatch: hugeCombinedPatch,
        combinedFiles: [{ path: "src/leg.ts", status: "A" }],
        summary: "Passing premerge with >256KiB combinedPatch",
      },
    });

    // N7: seed a pending_review builder and a premerging group BEFORE mac connects (simulating DO boot)
    let offlineBuilderId = "";
    let offlinePremergeGroupId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      // Register machine as offline
      instance.ledger.machines.setOnline(mac.deviceId, true, "mac-n789");
      instance.ledger.machines.setOnline(mac.deviceId, false);
      const tOff = instance.ledger.threads.create({ title: "N7 启动宽限测试", goal: "boot grace", repoIds: ["repo-n789"] });
      offlineBuilderId = "w_n7_builder";
      instance.ledger.workers.register({
        workerId: offlineBuilderId,
        threadId: tOff.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-n789",
        agent: "pi",
        mode: "write",
        cmdId: "cmd:n7b",
        recipe: "gated-standard",
        gateStatus: "pending_review",
      });
      seedWorkerEvent(instance, { workerId: offlineBuilderId, seq: 1, ts: Date.now(), type: "report", status: "done", summary: "done" });
      seedWorkerEvent(instance, { workerId: offlineBuilderId, seq: 2, ts: Date.now(), type: "settled", outcome: "reported" });

      const gOff = instance.ledger.parallelGroups.create({
        threadId: tOff.threadId,
        repoRef: "otto",
        topology: "split",
        status: "running",
        legWorkerIds: [offlineBuilderId],
        integrationDeviceId: mac.deviceId,
        integrationRepoId: "repo-n789",
      });
      offlinePremergeGroupId = gOff.groupId;
      expect(instance.ledger.parallelGroups.claimPremerge(offlinePremergeGroupId)).toBe(true);

      // Immediate sweep while machine is offline MUST skip escalating (N7)!
      await instance.sweepOrchestration(Date.now());
      expect(instance.ledger.workers.get(offlineBuilderId)?.gateStatus).toBe("pending_review");
      expect(instance.ledger.parallelGroups.get(offlinePremergeGroupId)?.status).toBe("premerging");

      // N8: cancelling a premerging group prevents stale `complete` or `reopenRunningAfterRepair` from reverting it
      instance.ledger.parallelGroups.cancelActiveForThread(tOff.threadId);
      expect(instance.ledger.parallelGroups.get(offlinePremergeGroupId)?.status).toBe("failed");
      expect(instance.ledger.parallelGroups.complete(offlinePremergeGroupId, { status: "completed" })).toBeNull();
      expect(
        instance.ledger.parallelGroups.reopenRunningAfterRepair(offlinePremergeGroupId, { passed: false, summary: "stale" }),
      ).toBe(false);
      expect(instance.ledger.parallelGroups.get(offlinePremergeGroupId)?.status).toBe("failed");
    });

    // Now connect mac and verify N9: parallel leg gate escalation keeps group open; accept_as_is completes premerge even with >256KiB combinedPatch!
    await mac.connect();
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const tPar = instance.ledger.threads.create({ title: "N9 并行门禁接受测试", goal: "n9 gate accept", repoIds: ["repo-n789"] });
      const legId = "w_n9_leg";
      instance.ledger.workers.register({
        workerId: legId,
        threadId: tPar.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-n789",
        agent: "pi",
        mode: "write",
        cmdId: "cmd:n9_leg",
        recipe: "gated-standard",
        gateStatus: "pending_review",
      });
      seedWorkerEvent(instance, { workerId: legId, seq: 1, ts: Date.now(), type: "started", sessionId: "s-n9", cwd: "/tmp/n9", branch: "otto/n9-leg" });
      seedWorkerEvent(instance, { workerId: legId, seq: 2, ts: Date.now(), type: "report", status: "done", summary: "leg done" });
      seedWorkerEvent(instance, { workerId: legId, seq: 3, ts: Date.now(), type: "settled", outcome: "reported" });

      const grp = instance.ledger.parallelGroups.create({
        threadId: tPar.threadId,
        repoRef: "otto",
        topology: "split",
        status: "running",
        legWorkerIds: [legId],
        integrationDeviceId: mac.deviceId,
        integrationRepoId: "repo-n789",
      });
      instance.sql`UPDATE sh_worker SET groupId = ${grp.groupId}, legRole = 'core', workerRelation = 'parallel_leg' WHERE workerId = ${legId}`;

      // Escalate leg's quality gate -> group MUST remain `running` (awaiting owner decision on gate card)
      await instance.dispatcher.escalateStuckGate(legId, "盲审升级测试");
      expect(instance.ledger.workers.get(legId)?.gateStatus).toBe("escalated");
      expect(instance.ledger.parallelGroups.get(grp.groupId)?.status).toBe("running");

      // Sweep while gate card is open MUST still keep the group `running`
      await instance.sweepOrchestration(Date.now());
      expect(instance.ledger.parallelGroups.get(grp.groupId)?.status).toBe("running");

      // Settle outbound delivery so the gate card receives its providerMsgId
      await raw.deliverOutbound();
      const gateCardRow = instance.sql<{ id: string; providerMsgId: string | null }>`
        SELECT id, providerMsgId FROM sh_outbound WHERE id LIKE ${`gate:${legId}:%`} LIMIT 1
      `[0];
      expect(gateCardRow?.providerMsgId).toBeTruthy();

      // Owner taps `accept_as_is` on the gate card -> releases leg and runs premerge_verify to `completed` despite >256KiB combinedPatch!
      await instance.dispatcher.handleCardAction({
        operatorId: "owner",
        action: `gate:${legId}:accept_as_is`,
        cardMsgId: gateCardRow!.providerMsgId!,
      });
      offlinePremergeGroupId = grp.groupId;
    });

    await pollUntil(async () =>
      runInDurableObject(ownerStub(), (raw: Steward) => {
        const instance = raw as unknown as InternalSteward;
        return instance.ledger.parallelGroups.get(offlinePremergeGroupId)?.status === "completed";
      }),
    );

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.parallelGroups.get(offlinePremergeGroupId)?.status).toBe("completed");
      expect(instance.ledger.parallelGroups.get(offlinePremergeGroupId)?.premergeResult?.keptBranch).toBe("otto/n9-integrated");
    });
    mac.close();
  });

  it("N10: gate escalation supersedes only gate verifier q_start_* cards and preserves unrelated advisor/probe sibling cards", async () => {
    const mac = await pairFakeConnector("mac-n10-scope", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-n10-scope", name: "otto" }],
    });
    await mac.connect();

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "N10 仅关闭盲审卡片", goal: "scope check", repoIds: ["repo-n10-scope"] });
      const builderId = "w_n10_builder";
      const verifierId = "w_n10_verifier";
      const advisorId = "w_n10_advisor";

      instance.ledger.workers.register({
        workerId: builderId,
        threadId: t.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-n10-scope",
        agent: "pi",
        mode: "write",
        cmdId: "cmd:n10-builder",
        recipe: "gated-standard",
        gateStatus: "pending_review",
      });
      instance.ledger.workers.register({
        workerId: verifierId,
        threadId: t.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-n10-scope",
        agent: "codex",
        mode: "readonly",
        cmdId: "gate-verify:grv_n10_1",
        parentWorker: builderId,
        workerRelation: "sibling",
      });
      instance.ledger.workers.register({
        workerId: advisorId,
        threadId: t.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-n10-scope",
        agent: "codex",
        mode: "readonly",
        cmdId: "proposal:prop_n10_advisor",
        parentWorker: builderId,
        workerRelation: "sibling",
      });
      instance.ledger.qualityGates.createReview({
        reviewId: "grv_n10_1",
        threadId: t.threadId,
        builderWorkerId: builderId,
        builderSeq: 1,
        verifierWorkerId: verifierId,
        round: 1,
      });

      // Both the gate verifier and the unrelated advisor sibling hit start failure and open q_start_* cards.
      instance.ledger.workers.markStartFailed(verifierId, "gate-verify:grv_n10_1", "verifier spawn failed");
      instance.ledger.workers.markStartFailed(advisorId, "proposal:prop_n10_advisor", "advisor spawn failed");

      await instance.dispatcher.escalateStuckGate(builderId, "盲审启动失败升级");

      const openQids = instance.sql<{ qid: string }>`
        SELECT qid FROM sh_question WHERE threadId = ${t.threadId} AND status = 'open' ORDER BY qid
      `.map((r) => r.qid);
      expect(openQids).toEqual([`gate:${builderId}`, "q_start_proposal:prop_n10_advisor"]);
      expect(instance.ledger.questions.get("q_start_gate-verify:grv_n10_1")?.status).toBe("answered");
    });

    mac.close();
  });
});
