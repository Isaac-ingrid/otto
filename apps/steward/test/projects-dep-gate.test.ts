// ADR-0011 Stage 2 Step 1 regression tests (§5.1 & §5.4):
// - Dispatcher write-dispatch gate across startWorker, dispatchPlan, sendToWorker, interruptWorker,
//   Role suggestion accepts (start_worker & add_thread_dep), and web_direct WebSocket commands.
// - Server-verified `inFlight` tokens (`answer`, `advisor`, `premerge`) and gateStatus exemptions.
// - Overlap timeline note when adding an edge to a Thread with an in-flight write Worker.
import { INTERRUPT_THEN } from "@isaac2ingrid/protocol";
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { buildStewardExtension } from "../src/llm/extension.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  connectWeb,
  messageEvent,
  ownerStub,
  pairFakeConnector,
  postEvent,
  resetLedgerState,
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";

const BASE = `${"https"}://example.com`;
const httpsUrl = (host: string, path: string) => `${"https"}://${host}/${path}`;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const wsRes = await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } });
  const { csrf } = (await wsRes.json()) as { csrf: string };
  const post = (path: string, body: unknown) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(body),
    });
  return { cookie, csrf, post };
}

describe("ADR-0011 Stage 2 Step 1: Dispatcher write gate, inFlight verification, and add_thread_dep suggestions", () => {
  it("does not launch Pipeline write legs when a dependency is added during the readonly architect phase", async () => {
    const mac = await pairFakeConnector("mac-pipeline", {
      autorun: false, agents: ["pi", "codex"],
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    await mac.connect();
    const launched = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const { dispatcher, ledger } = instance as unknown as { dispatcher: Steward["dispatcher"]; ledger: Steward["ledger"] };
      const up = ledger.threads.create({ title: "Prerequisite", goal: "" });
      const down = ledger.threads.create({ title: "Pipeline", goal: "" });
      const plan = await dispatcher.dispatchPlan({
        topology: "pipeline", repoRef: "core", threadId: down.threadId, architectPrompt: "Draft plan",
        legs: [
          { legId: "l1", prompt: "Part 1", contract: { inScope: ["src/a/**"] } },
          { legId: "l2", prompt: "Part 2", contract: { inScope: ["src/b/**"] } },
        ],
        provenance: "user:m1", cmdId: "test:pipeline:pending",
      });
      expect(plan.kind).toBe("dispatched");
      if (plan.kind !== "dispatched" || !plan.architectWorkerId) throw new Error(JSON.stringify(plan));
      ledger.deps.add({ threadId: down.threadId, dependsOnThreadId: up.threadId, createdBy: "user:m2" });
      return { workerId: plan.architectWorkerId, groupId: plan.groupId };
    });
    await mac.emit("report", launched.workerId, { status: "done", summary: "Design finished" });
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const { dispatcher, ledger } = instance as unknown as { dispatcher: Steward["dispatcher"]; ledger: Steward["ledger"] };
      ledger.applyPendingEvents();
      await dispatcher.onParallelGroupWorkerSettled(launched.workerId);
      const group = ledger.parallelGroups.get(launched.groupId);
      expect(group?.status).toBe("failed");
      expect(group?.legWorkerIds).toEqual([]);
    });
  });

  it("blocks write startWorker & all dispatchPlan topologies while allowing readonly, verifier profile, spawnCommittee, and overlap audit", async () => {
    const mac = await pairFakeConnector("mac-gate", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    await mac.connect();

    let upId = "";
    let downId = "";
    let archBlockedId = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.profiles.seedDefaultsFromMachines();
      upId = ledger.threads.create({ title: "Milestone A: Protocol", goal: "Ship schema" }).threadId;
      downId = ledger.threads.create({ title: "Milestone B: Steward", goal: "Implement store" }).threadId;
      archBlockedId = ledger.threads.create({ title: "Archived Blocked", goal: "" }).threadId;
      ledger.deps.add({
        threadId: archBlockedId, dependsOnThreadId: upId, satisfyOn: "pr_merged",
        prUrl: httpsUrl("github.com", "acme/core/pull/77"), createdBy: "user:m0",
      });
      ledger.threads.setArchived(archBlockedId, true);
    });

    // Start a write worker on downId BEFORE adding a blocking edge -> adding edge logs overlap note
    const preWrite = await ownerStub().dispatchForTest({ prompt: "Pre-existing write round", repoRef: "core", threadId: downId, mode: "write" });
    expect(preWrite.kind).toBe("dispatched");
    const preWorkerId = preWrite.kind === "dispatched" ? preWrite.workerId : "";

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.deps.add({ threadId: downId, dependsOnThreadId: upId, satisfyOn: "report_done", createdBy: "user:m1" });
      const notes = ledger.timeline.list(downId).map((n) => n.text);
      expect(notes.some((t) => t.includes(`依赖建立时已有写 Worker 在运行（${preWorkerId}）`))).toBe(true);
    });

    // Refuses write startWorker (default write, explicit write, builder profile) & keeps archived Thread archived
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;

      for (const extra of [{}, { mode: "write" as const }, { profile: "builder-fast" }]) {
        const res = await dispatcher.startWorker({
          prompt: "Try new write", repoRef: "core", threadId: downId,
          provenance: "user:m2", cmdId: `test:block:${JSON.stringify(extra)}`, ...extra,
        });
        expect(res.kind).toBe("refused");
        if (res.kind === "refused") {
          expect(res.error).toBe("blocked_by_dependencies");
          expect(res.blocking).toEqual([{ threadId: upId, title: "Milestone A: Protocol", satisfyOn: "report_done" }]);
          expect(res.reason).toContain("Milestone A: Protocol");
        }
      }

      const archRes = await dispatcher.startWorker({
        prompt: "Try unarchiving blocked write", repoRef: "core", threadId: archBlockedId,
        mode: "write", provenance: "user:m3", cmdId: "test:arch-blocked",
      });
      expect(archRes.kind).toBe("refused");
      const isolated = ledger.threads.create({ title: "Archived without dependencies", goal: "" }).threadId;
      ledger.threads.setArchived(isolated, true);
      const refused = { kind: "refused", reason: expect.stringContaining("thread_archived") };
      expect(await dispatcher.startWorker({ prompt: "Continue", repoRef: "core", threadId: isolated,
        mode: "readonly", provenance: "user:m3", cmdId: "test:archived-worker" })).toMatchObject(refused);
      expect(await dispatcher.spawnCommittee({ topic: "Arch", prompt: "Compare", repoRef: "core", threadId: isolated,
        provenance: "user:m3", cmdId: "test:archived-committee" })).toMatchObject(refused);
      expect(await dispatcher.dispatchPlan({ topology: "split", repoRef: "core", threadId: isolated,
        legs: [
          { legId: "l1", prompt: "Part 1", contract: { inScope: ["src/a/**"] } },
          { legId: "l2", prompt: "Part 2", contract: { inScope: ["src/b/**"] } },
        ], provenance: "user:m3", cmdId: "test:archived-plan" })).toMatchObject(refused);
      expect(ledger.threads.get(isolated)?.archived).toBe(true);
      expect(ledger.threads.get(archBlockedId)?.archived).toBe(true);

      // Refuses all 3 dispatchPlan topologies (`split`, `pipeline`, `race`)
      for (const topology of ["split", "pipeline", "race"] as const) {
        const planOut = await dispatcher.dispatchPlan({
          topology, repoRef: "core", threadId: downId,
          ...(topology === "pipeline" ? { architectPrompt: "Draft plan" } : {}),
          legs: [
            { legId: "l1", prompt: "Part 1", contract: { inScope: ["src/a/**"] } },
            { legId: "l2", prompt: "Part 2", contract: { inScope: ["src/b/**"] } },
          ],
          provenance: "user:m4", cmdId: `test:plan:${topology}`,
        });
        expect(planOut.kind).toBe("refused");
        if (planOut.kind === "refused") {
          expect(planOut.error).toBe("blocked_by_dependencies");
          expect(planOut.blocking?.[0]?.threadId).toBe(upId);
        }
      }

      // Allows readonly startWorker, readonly-locked verifier profile, and spawnCommittee
      expect((await dispatcher.startWorker({ prompt: "Readonly", repoRef: "core", threadId: downId, mode: "readonly", provenance: "user:m5", cmdId: "test:ro-1" })).kind).toBe("dispatched");
      expect((await dispatcher.startWorker({ prompt: "Verifier", repoRef: "core", threadId: downId, profile: "verifier", provenance: "user:m6", cmdId: "test:ro-verifier" })).kind).toBe("dispatched");
      expect((await dispatcher.spawnCommittee({ topic: "Arch", prompt: "Compare", repoRef: "core", threadId: downId, provenance: "user:m7", cmdId: "test:committee-1" })).kind).toBe("spawned");
    });
  });

  it("enforces sendToWorker & web_direct write gate while allowing active/gate/verified-inFlight continuations", async () => {
    const mac = await pairFakeConnector("mac-send", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    mac.historySilent = true;
    await mac.connect();

    // Verify send_to_worker LLM tool schema never exposes `inFlight`
    const ext = buildStewardExtension({} as never);
    const sendTool = ext.tools?.find((t: { name: string }) => t.name === "send_to_worker");
    expect(sendTool).toBeDefined();
    const schemaProps = (sendTool!.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    expect("inFlight" in schemaProps).toBe(false);

    let upId = "";
    let downId = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      upId = ledger.threads.create({ title: "Upstream Foundation", goal: "" }).threadId;
      downId = ledger.threads.create({ title: "Downstream Consumer", goal: "" }).threadId;
    });

    const startedWrite = await ownerStub().dispatchForTest({ prompt: "Initial write", repoRef: "core", threadId: downId, mode: "write" });
    const startedRo = await ownerStub().dispatchForTest({ prompt: "Readonly helper", repoRef: "core", threadId: downId, mode: "readonly" });
    expect(startedWrite.kind).toBe("dispatched");
    expect(startedRo.kind).toBe("dispatched");
    const writeWorkerId = startedWrite.kind === "dispatched" ? startedWrite.workerId : "";
    const roWorkerId = startedRo.kind === "dispatched" ? startedRo.workerId : "";

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      ledger.deps.add({ threadId: downId, dependsOnThreadId: upId, createdBy: "user:dep1" });

      // 1. Active write worker is allowed
      expect((await dispatcher.sendToWorker({ workerId: writeWorkerId, text: "Steer", intent: "after", provenance: "user:s1", cmdId: "test:send-active" })).kind).toBe("sent");

      sql`UPDATE sh_worker SET state = 'idle', sessionId = 'sess_w1' WHERE workerId = ${writeWorkerId}`;
      sql`UPDATE sh_worker SET state = 'idle', sessionId = 'sess_ro1' WHERE workerId = ${roWorkerId}`;

      // Readonly idle worker allowed; idle write worker WITHOUT gate/inFlight REFUSED
      expect((await dispatcher.sendToWorker({ workerId: roWorkerId, text: "Continue ro", intent: "auto", provenance: "user:s2", cmdId: "test:send-ro-idle" })).kind).toBe("sent");
      const coldSend = await dispatcher.sendToWorker({ workerId: writeWorkerId, text: "Cold", intent: "auto", provenance: "user:s3", cmdId: "test:send-cold" });
      expect(coldSend).toMatchObject({ kind: "refused", error: "blocked_by_dependencies" });
      expect((await dispatcher.interruptWorker({ workerId: writeWorkerId, [INTERRUPT_THEN]: "Sneak", provenance: "user:s3b", cmdId: "test:interrupt-then-cold" })).kind).toBe("refused");

      // 2. Gate statuses (`checking_local`, `pending_review`, `repairing`) allowed; `passed`/`none` refused
      for (const gs of ["checking_local", "pending_review", "repairing"] as const) {
        ledger.workers.setGateState(writeWorkerId, { gateStatus: gs });
        expect((await dispatcher.sendToWorker({ workerId: writeWorkerId, text: `Gate ${gs}`, intent: "after", provenance: "evt:gate", cmdId: `test:gate-${gs}` })).kind).toBe("sent");
      }
      ledger.workers.setGateState(writeWorkerId, { gateStatus: "passed" });
      expect((await dispatcher.sendToWorker({ workerId: writeWorkerId, text: "After passed", intent: "after", provenance: "user:s4", cmdId: "test:after-passed" })).kind).toBe("refused");
      ledger.workers.setGateState(writeWorkerId, { gateStatus: "none" });

      // 3a. `inFlight: { kind: "answer", qid }`
      const qid = `q_${writeWorkerId}_1`;
      ledger.questions.insert({ qid, threadId: downId, workerId: writeWorkerId, text: "Strict mode?", kind: "report" });
      expect((await dispatcher.sendToWorker({ workerId: writeWorkerId, text: "Spoof", intent: "now", provenance: "user:ans-bad", cmdId: "test:ans-missing", inFlight: { kind: "answer", qid: "q_nonexistent" } })).kind).toBe("refused");

      const answerWorkerFn = (
        instance as unknown as {
          answerWorker: (inp: { workerId: string; questionId: string; text: string; provenance: string; cmdId: string }) => Promise<{ kind: string }>;
        }
      ).answerWorker.bind(instance);
      expect((await answerWorkerFn({ workerId: writeWorkerId, questionId: qid, text: "Yes", provenance: "user:ans-1", cmdId: "test:ans-ok-1" })).kind).toBe("answered");
      expect((await dispatcher.sendToWorker({ workerId: writeWorkerId, text: "Reuse", intent: "now", provenance: "user:ans-replay", cmdId: "test:ans-closed-reuse", inFlight: { kind: "answer", qid } })).kind).toBe("refused");

      // 3b. `inFlight: { kind: "advisor", consultId }`
      const consultId = "prop_adv_test1";
      const advWorkerId = "w_adv_test1";
      ledger.workers.register({
        workerId: advWorkerId, threadId: downId, deviceId: mac.deviceId, repoId: "repo-core",
        agent: "codex", mode: "readonly", cmdId: `proposal:${consultId}`, parentWorker: writeWorkerId,
        workerRelation: "sibling", proposalDepth: 1,
      });
      sql`
        INSERT INTO sh_proposal (
          id, workerId, seq, threadId, kind, proposalKey, dedupeKey, targetRepoRef,
          targetRepoId, targetDeviceId, selectedAgent, prompt, reason, status, spawnedWorkerId, cmdId, createdAt
        ) VALUES (
          ${consultId}, ${writeWorkerId}, 1, ${downId}, 'advisor_consult', 'adv-1', 'adv:1', 'core',
          'repo-core', ${mac.deviceId}, 'codex', 'Check race', 'Second opinion', 'dispatched',
          ${advWorkerId}, ${`proposal:${consultId}`}, ${Date.now()}
        )
      `;
      expect((await dispatcher.sendToWorker({ workerId: writeWorkerId, text: "Premature", intent: "after", provenance: `evt:advisor:${consultId}`, cmdId: "test:adv-premature", inFlight: { kind: "advisor", consultId } })).kind).toBe("refused");

      sql`INSERT INTO sh_report (workerId, seq, threadId, status, summary, receivedAt) VALUES (${advWorkerId}, 1, ${downId}, 'done', 'Use transactionSync', ${Date.now()})`;
      expect(await dispatcher.relayCompletedAdvisor(advWorkerId)).toBe(true);
      expect((await dispatcher.sendToWorker({ workerId: writeWorkerId, text: "Replay", intent: "after", provenance: "user:spoof", cmdId: "test:adv-reuse-spoof", inFlight: { kind: "advisor", consultId } })).kind).toBe("refused");

      // 3c. `inFlight: { kind: "premerge", groupId }`
      const grp = ledger.parallelGroups.create({
        groupId: "pgrp_gate_test", threadId: downId, repoRef: "core", topology: "split",
        status: "running", legWorkerIds: [writeWorkerId], verifyCommands: [],
      });
      expect((await dispatcher.sendToWorker({ workerId: writeWorkerId, text: "Premerge repair", intent: "after", provenance: `evt:premerge:${grp.groupId}:1`, cmdId: "test:premerge-ok", inFlight: { kind: "premerge", groupId: grp.groupId } })).kind).toBe("sent");
      ledger.parallelGroups.complete(grp.groupId, { status: "completed" });
      expect((await dispatcher.sendToWorker({ workerId: writeWorkerId, text: "Premerge closed", intent: "after", provenance: "user:spoof", cmdId: "test:premerge-closed", inFlight: { kind: "premerge", groupId: grp.groupId } })).kind).toBe("refused");
    });

    // Owner direct reply to a second open worker report question via `/api/messages` succeeds
    const qid2 = `q_${writeWorkerId}_2`;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.questions.insert({ qid: qid2, threadId: downId, workerId: writeWorkerId, text: "Target branch?", kind: "report" });
      await (
        instance as unknown as {
          enqueueOutbound: (inp: { id: string; kind: "text"; to: string; threadId: string; questionId: string; text: string; urgency: "push" }) => Promise<unknown>;
        }
      ).enqueueOutbound({ id: `qcard:${qid2}`, kind: "text", to: "ou_owner", threadId: downId, questionId: qid2, text: "Target branch?", urgency: "push" });
    });
    await waitWhileOutboundPending();
    const outRows = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      return sql<{ providerMsgId: string }>`SELECT providerMsgId FROM sh_outbound WHERE id = ${`qcard:${qid2}`} LIMIT 1`;
    });
    const replyRes = await postEvent(messageEvent({ text: "main", parentId: outRows[0]!.providerMsgId }));
    expect(replyRes.status).toBe(200);
    await waitWhileOutboundPending();
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.questions.get(qid2)?.status).toBe("answered");
    });

    // Session-view `web_direct` WebSocket refuses waking the idle write worker
    const { cookie } = await browser();
    const { ws, reader } = await connectWeb(cookie);
    ws.send(JSON.stringify({ t: "subscribe", workerId: writeWorkerId }));
    ws.send(JSON.stringify({ t: "worker_cmd", id: "webcmd_blocked_1", workerId: writeWorkerId, kind: "send", args: { text: "Direct wake", intent: "auto" } }));
    const errFrame = await reader.nextWhere((m) => m.t === "error" && m.re === "webcmd_blocked_1");
    ws.close();
    expect(errFrame.code).toBe("bad_request");
    expect(String(errFrame.message ?? "")).toContain("blocked_by_dependencies");
  });

  it("handles add_thread_dep Role suggestions (approval, cycle failure marking) and blocks write start_worker suggestions", async () => {
    const mac = await pairFakeConnector("mac-sug", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    await mac.connect();
    const { post } = await browser();

    const seedRes = await post("roles", { id: "req-seed-role", action: "seed_template", templateId: "pr-gatekeeper" });
    expect(seedRes.status).toBe(200);
    const { role } = (await seedRes.json()) as { role: { roleId: string } };

    let tA = "";
    let tB = "";
    let sugAddBA = { id: "", ts: 0 };
    let sugCycleAB = { id: "", ts: 0 };
    let sugWriteB = { id: "", ts: 0 };

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      tA = ledger.threads.create({ title: "Stage A", goal: "", pinnedRepoId: "repo-core", ownerRoleId: role.roleId }).threadId;
      tB = ledger.threads.create({ title: "Stage B", goal: "", pinnedRepoId: "repo-core", ownerRoleId: role.roleId }).threadId;

      const s1 = ledger.roleSuggestions.record({
        roleId: role.roleId, dedupeKey: "sug:dep:ba", title: "Stage B 依赖 Stage A", rationale: "等 Stage A 完成",
        threadId: tB, proposedAction: { kind: "add_thread_dep", threadId: tB, dependsOnThreadId: tA, satisfyOn: "report_done" }, provenance: "route:r1",
      });
      sugAddBA = { id: s1.suggestion.suggestionId, ts: s1.suggestion.createdAt };

      const s2 = ledger.roleSuggestions.record({
        roleId: role.roleId, dedupeKey: "sug:dep:ab-cycle", title: "Stage A 依赖 Stage B", rationale: "将成环",
        threadId: tA, proposedAction: { kind: "add_thread_dep", threadId: tA, dependsOnThreadId: tB, satisfyOn: "report_done" }, provenance: "route:r1",
      });
      sugCycleAB = { id: s2.suggestion.suggestionId, ts: s2.suggestion.createdAt };

      const s3 = ledger.roleSuggestions.record({
        roleId: role.roleId, dedupeKey: `dep-ready:${tB}:fake_edge`, title: "启动 Stage B 写任务", rationale: "阻塞下尝试启动",
        threadId: tB, proposedAction: { kind: "start_worker", threadId: tB, repoRef: "core", prompt: "Implement Stage B", mode: "write" }, provenance: "event:dep-ready",
      });
      sugWriteB = { id: s3.suggestion.suggestionId, ts: s3.suggestion.createdAt };
    });

    const acceptBA = await post(`roles/${role.roleId}/suggestions`, {
      id: "req-accept-dep-ba", action: "accept", suggestionId: sugAddBA.id, expectedCreatedAt: sugAddBA.ts,
    });
    expect(acceptBA.status).toBe(200);
    const acceptBAJson = (await acceptBA.json()) as { edge: { createdBy: string; status: string }; renderedSummary: string };
    expect(acceptBAJson.edge.createdBy).toBe("user:web:req-accept-dep-ba");
    expect(acceptBAJson.edge.status).toBe("blocking");
    expect(acceptBAJson.renderedSummary).toContain("添加前置依赖");

    const acceptWriteBlocked = await post(`roles/${role.roleId}/suggestions`, {
      id: "req-accept-write-blocked", action: "accept", suggestionId: sugWriteB.id, expectedCreatedAt: sugWriteB.ts,
    });
    expect(acceptWriteBlocked.status).toBe(409);
    const blockedBody = (await acceptWriteBlocked.json()) as { error: string; blocking: Array<{ threadId: string; title: string; satisfyOn: string }> };
    expect(blockedBody.error).toBe("blocked_by_dependencies");
    expect(blockedBody.blocking).toEqual([{ threadId: tA, title: "Stage A", satisfyOn: "report_done" }]);

    const acceptCycle = await post(`roles/${role.roleId}/suggestions`, {
      id: "req-accept-dep-cycle", action: "accept", suggestionId: sugCycleAB.id, expectedCreatedAt: sugCycleAB.ts,
    });
    expect(acceptCycle.status).toBe(409);
    const acceptCycleBody = (await acceptCycle.json()) as { error: string; cyclePath?: string[] };
    expect(acceptCycleBody.error).toBe("dependency_cycle_detected");
    expect(acceptCycleBody.cyclePath).toEqual([tA, tB, tA]);

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const failedSug = ledger.roleSuggestions.get(sugCycleAB.id);
      expect(failedSug?.status).toBe("failed");
      expect(failedSug?.rationale).toContain(`dependency_cycle_detected (${tA} -> ${tB} -> ${tA})`);
      const [edge] = ledger.deps.forThread(tB).dependsOn;
      expect(edge).toBeDefined();
      ledger.deps.satisfyManual(edge!.edgeId, "test-manual");
      ledger.deps.remove(edge!.edgeId, "test-remove");
      expect(ledger.deps.statusOf(tB).depStatus).toBe("none");
    });
    const acceptStale = await post(`roles/${role.roleId}/suggestions`, {
      id: "req-accept-no-longer-ready", action: "accept", suggestionId: sugWriteB.id, expectedCreatedAt: sugWriteB.ts,
    });
    expect(acceptStale.status).toBe(409);
    expect(await acceptStale.json()).toMatchObject({ error: "suggestion_stale" });
  });
});
