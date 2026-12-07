import { SELF, runInDurableObject } from "cloudflare:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  messageEvent,
  ownerStub,
  pairFakeConnector,
  postEvent,
  resetLedgerState,
  scriptModel,
  waitForWorkerState,
  waitRunsSettled,
  webLogin,
} from "./helpers.ts";

const ORIGIN = "https://example.com";

async function openSession() {
  const cookie = await webLogin();
  const getWorkspace = async (includeArchived = false) => {
    const url = `${ORIGIN}/app/api/workspace${includeArchived ? "?includeArchived=1" : ""}`;
    const res = await SELF.fetch(url, { headers: { cookie } });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      csrf: string;
      archivedCount: number;
      threads: Array<{
        id: string;
        archived: boolean;
        workers: Array<{ id: string; branch: string | null; worktreeStatus: string }>;
      }>;
    };
  };
  const snap = await getWorkspace();
  const archive = (threadId: string, body: Record<string, unknown>) =>
    SELF.fetch(`${ORIGIN}/app/api/threads/${threadId}/archive`, {
      method: "POST",
      headers: {
        cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-csrf-token": snap.csrf,
      },
      body: JSON.stringify(body),
    });
  return { cookie, csrf: snap.csrf, getWorkspace, archive };
}

describe("Thread 5-state archive & cleanup_worktree Outbox loop", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind();
  });

  it("resumes the original cleanup plan after only its first outbox row was committed", async () => {
    const { deviceId } = await pairFakeConnector("mac-archive-replay", { autorun: false });
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger access for deterministic crash fixture
      const ledger = instance.ledger;
      const threadId = ledger.threads.create({ title: "Archive replay", goal: "" }).threadId;
      const workers = ["archive-replay-a", "archive-replay-b", "archive-replay-c"];
      for (const workerId of workers) {
        ledger.workers.register({ workerId, threadId, deviceId, repoId: "repo-a", agent: "pi", mode: "write" });
        instance.sql`UPDATE sh_worker SET state = 'idle', branch = 'otto/unmerged' WHERE workerId = ${workerId}`;
      }
      const req = { id: "archive-replay", threadId, archived: true, cleanupPolicy: "force" } as const;
      const cmdId = (workerId: string) => `cleanup:${threadId}:${workerId}:${req.id}`;
      const enqueue = instance.enqueue;
      let calls = 0;
      instance.enqueue = async (...args: Parameters<typeof enqueue>) => {
        if (++calls === 2) throw new Error("interrupted cleanup");
        return enqueue.apply(instance, args);
      };
      try {
        await expect(instance.archiveThread(req)).rejects.toThrow("interrupted cleanup");
      } finally {
        instance.enqueue = enqueue;
      }
      const first = (await Promise.all(workers.map((id) => instance.outboxRow(cmdId(id))))).filter(Boolean);
      expect(first).toHaveLength(1);
      await expect(instance.archiveThread({ ...req, id: "competing-archive", cleanupPolicy: "keep" }))
        .rejects.toMatchObject({ code: "thread_archived", status: 409 });
      // @ts-expect-error internal recovery hook
      await instance.lifecycleSvc.recoverPendingArchives();
      const out = await Promise.all(workers.map((id) => instance.outboxRow(cmdId(id))));
      expect(out.every((row) => row?.state === "queued" && JSON.parse(row.payload).force === true)).toBe(true);
      expect(out.find((row) => row?.cmdId === first[0]?.cmdId)?.cseq).toBe(first[0]?.cseq);
      expect(await instance.archiveThread(req)).toMatchObject({ archived: true, queuedWorkers: expect.arrayContaining(workers) });
      expect(ledger.threads.get(threadId)).toMatchObject({ archived: true, archiving: false });
    });
  });

  it("rejects archiving active threads (409 thread_active) and auto-cleans pushed or zero-change write worktrees", async () => {
    const connector = await pairFakeConnector("mac-archive", { autorun: false });
    await connector.connect();
    const d1 = await ownerStub().dispatchForTest({
      prompt: "active task",
      repoRef: "repo-a",
      newTitle: "运行中任务",
    });
    expect(d1.kind).toBe("dispatched");
    const threadId = d1.kind === "dispatched" ? d1.threadId : "";
    const workerId = d1.kind === "dispatched" ? d1.workerId : "";
    const [startCmd] = await connector.waitForCmds(1);

    const { archive, getWorkspace } = await openSession();
    // State 1: active worker rejects with 409 thread_active
    const activeRes = await archive(threadId, { id: "req-active-01", archived: true });
    expect(activeRes.status).toBe(409);
    expect(await activeRes.json()).toMatchObject({ error: "thread_active", activeWorkers: [workerId] });

    // Finish worker as pushed & clean -> State 4 auto-cleans with force: false
    connector.send({ t: "cmd_ack", re: startCmd!.id, status: "accepted" });
    connector.send({ t: "cmd_result", re: startCmd!.id, ok: true, data: { sessionId: workerId, branch: "otto/clean-1" } });
    await connector.emit("started", workerId, { sessionId: workerId, branch: "otto/clean-1" });
    await connector.emit("report", workerId, {
      status: "done",
      summary: "已推送",
      git: { branch: "otto/clean-1", base: "main", ahead: 2, dirty: 0, filesChanged: 1, insertions: 4, deletions: 0, pushed: true },
    });
    await connector.emit("settled", workerId, { outcome: "reported" });
    await waitForWorkerState("idle");

    const okRes = await archive(threadId, { id: "req-clean-01", archived: true });
    expect(okRes.status).toBe(200);
    const archivedJson = await okRes.json();
    expect(archivedJson).toEqual({
      id: "req-clean-01",
      threadId,
      archived: true,
      cleanedWorkers: [workerId],
      queuedWorkers: [],
      keptWorkers: [],
    });
    // Idempotent retry returns exact same result without a second command
    expect(await (await archive(threadId, { id: "req-clean-01", archived: true })).json()).toEqual(archivedJson);

    const [, cleanupCmd] = await connector.waitForCmds(2);
    expect(cleanupCmd).toMatchObject({ kind: "cleanup_worktree", workerId, args: { workerId } });
    connector.send({ t: "cmd_ack", re: cleanupCmd!.id, status: "accepted" });
    connector.send({ t: "cmd_result", re: cleanupCmd!.id, ok: true, data: {} });
    await new Promise((r) => setTimeout(r, 30));

    const activeView = await getWorkspace(false);
    expect(activeView.threads).toHaveLength(0);
    expect(activeView.archivedCount).toBe(1);
    const allView = await getWorkspace(true);
    expect(allView.threads).toHaveLength(1);
    expect(allView.threads[0]).toMatchObject({ id: threadId, archived: true });
    expect(allView.threads[0]!.workers[0]!.worktreeStatus).toBe("cleaned");
  });

  it("blocks unmerged worktrees on auto (409 worktree_unmerged), supports keep/force, queues offline, and handles cmd_result secondary guard", async () => {
    const connector = await pairFakeConnector("mac-unmerged", { run: { pushed: false, ahead: 2, dirty: 1 } });
    await connector.connect();
    const d1 = await ownerStub().dispatchForTest({
      prompt: "unmerged work",
      repoRef: "repo-a",
      newTitle: "未合并分支",
    });
    expect(d1.kind).toBe("dispatched");
    const { threadId, workerId } = await waitForWorkerState("idle");
    const { archive, getWorkspace } = await openSession();

    // State 5: auto rejects with 409 worktree_unmerged + structured unmergedWorkers
    const autoRes = await archive(threadId, { id: "req-unmerged-auto", archived: true });
    expect(autoRes.status).toBe(409);
    expect(await autoRes.json()).toMatchObject({
      error: "worktree_unmerged",
      unmergedWorkers: [{ workerId, ahead: 2, dirty: 1, cleanupBlocked: false }],
    });

    // Offline machine + force: queues cleanup_worktree(force: true) in Outbox, survives sweepIdle, delivers on reconnect
    connector.close();
    await new Promise((r) => setTimeout(r, 30));
    const forceOfflineRes = await archive(threadId, {
      id: "req-unmerged-force",
      archived: true,
      cleanupPolicy: "force",
    });
    expect(forceOfflineRes.status).toBe(200);
    expect(await forceOfflineRes.json()).toMatchObject({
      archived: true,
      cleanedWorkers: [],
      queuedWorkers: [workerId],
      keptWorkers: [],
    });
    await ownerStub().sweepIdle();
    const outboxBefore = await ownerStub().outboxRow(`cleanup:${threadId}:${workerId}:req-unmerged-force`);
    expect(outboxBefore?.state).toBe("queued");

    // Reconnect: hello redelivers cleanup_worktree while keeping worktreeStatus='cleaning'
    connector.workers = [
      { workerId, agent: "pi", state: "idle", lastSeq: 4, sessionId: workerId, lastOutcome: "reported:done", hasWorktree: true },
    ];
    await connector.connect();
    const [, forceCmd] = await connector.waitForCmds(2);
    expect(forceCmd).toMatchObject({
      kind: "cleanup_worktree",
      workerId,
      args: { workerId, force: true },
    });

    // Secondary guard: if archive_hook_failed or worktree_dirty comes back, worktreeStatus -> 'cleanup_blocked'
    connector.send({ t: "cmd_ack", re: forceCmd!.id, status: "accepted" });
    connector.send({
      t: "cmd_result",
      re: forceCmd!.id,
      ok: false,
      error: { code: "archive_hook_failed", message: "hook exited 1" },
    });
    await new Promise((r) => setTimeout(r, 30));
    const blockedView = await getWorkspace(true);
    expect(blockedView.threads[0]!.workers[0]!.worktreeStatus).toBe("cleanup_blocked");

    // Unarchive then re-archive with keep -> 0 new commands, keptWorkers=[workerId]
    expect((await archive(threadId, { id: "req-unarchive-01", archived: false })).status).toBe(200);
    const keepRes = await archive(threadId, { id: "req-keep-01", archived: true, cleanupPolicy: "keep" });
    expect(keepRes.status).toBe(200);
    expect(await keepRes.json()).toMatchObject({ archived: true, keptWorkers: [workerId], cleanedWorkers: [] });
  });

  it("opens a new session with handoff brief after unarchiving a cleaned worktree, and guards archive_thread tool", async () => {
    const connector = await pairFakeConnector("mac-relay", {
      run: { pushed: false, ahead: 1, dirty: 0, branch: "otto/discarded-1" },
    });
    connector.queueRun({ pushed: true, ahead: 1, dirty: 0, branch: "otto/fresh-2" });
    await connector.connect();

    await ownerStub().dispatchForTest({
      prompt: "first attempt",
      repoRef: "repo-a",
      newTitle: "归档后续派",
    });
    const { threadId, workerId } = await waitForWorkerState("idle");
    await runInDurableObject(ownerStub(), (inst) => {
      (inst as unknown as { ctx: { storage: { sql: { exec: (q: string) => void } } } }).ctx.storage.sql.exec("DELETE FROM sh_wake");
    });
    const { archive } = await openSession();

    // LLM archive_thread refuses force when owner message did NOT ask to discard/force
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("archive_thread", {
            threadId,
            archived: true,
            cleanupPolicy: "force",
            basis: "user_explicit",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("需要你先确认是否丢弃未合并变更。"),
    );
    await postEvent(messageEvent({ msgId: "om_arch_plain", text: `把 ${threadId} 归档吧` }));
    await waitRunsSettled();
    expect((await ownerStub().debugSnapshot()).threads).toHaveLength(1); // still NOT archived

    // Owner explicitly authorizes discarding unmerged changes -> archive_thread(force) succeeds
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("archive_thread", {
            threadId,
            archived: true,
            cleanupPolicy: "force",
            basis: "user_explicit",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("已按你的要求强制清理工作树并归档。"),
    );
    await postEvent(messageEvent({ msgId: "om_arch_force", text: `把 ${threadId} 强制清理丢弃未合并变更并归档` }));
    await waitRunsSettled();

    const [, cleanupCmd] = await connector.waitForCmds(2);
    connector.send({ t: "cmd_ack", re: cleanupCmd!.id, status: "accepted" });
    connector.send({ t: "cmd_result", re: cleanupCmd!.id, ok: true, data: {} });
    await new Promise((r) => setTimeout(r, 30));

    // Unarchive and continue on the same Thread: MUST start a new session (reason: worktree_cleaned)
    // and omit the force-deleted branch from `base` while still prefixing 【交接简报】
    await archive(threadId, { id: "req-reopen-02", archived: false });
    const cont = await ownerStub().dispatchForTest({
      prompt: "start fresh leg",
      repoRef: "repo-a",
      threadId,
    });
    expect(cont).toMatchObject({
      kind: "dispatched",
      threadId,
      continuation: {
        action: "new_session",
        reason: "worktree_cleaned",
        parentWorker: workerId,
        brief: true,
      },
    });
    const [, , secondStartCmd] = await connector.waitForCmds(3);
    expect(secondStartCmd!.kind).toBe("start_worker");
    expect((secondStartCmd!.args as Record<string, unknown>).base).toBeUndefined();
    expect(String((secondStartCmd!.args as Record<string, unknown>).prompt)).toContain("【交接简报】");
  });

  it("auto-cleans readonly relay worktrees and preserves pushed branches as base after unarchiving", async () => {
    const connector = await pairFakeConnector("mac-ro", {
      run: { pushed: true, ahead: 2, dirty: 0, branch: "otto/pushed-1" },
    });
    connector.queueRun({ noBranch: true, summary: "评审通过" }); // readonly review leg on base otto/pushed-1
    connector.queueRun({ pushed: false, ahead: 1, dirty: 0, branch: "otto/next-3" });
    await connector.connect();

    const w1 = await ownerStub().dispatchForTest({
      prompt: "write leg",
      repoRef: "repo-a",
      newTitle: "读写接力归档",
    });
    const threadId = w1.kind === "dispatched" ? w1.threadId : "";
    const writeWorkerId = w1.kind === "dispatched" ? w1.workerId : "";
    await waitForWorkerState("idle");

    const w2 = await ownerStub().dispatchForTest({
      prompt: "review leg",
      repoRef: "repo-a",
      threadId,
      mode: "readonly",
    });
    expect(w2.kind).toBe("dispatched");
    const roWorkerId = w2.kind === "dispatched" ? w2.workerId : "";
    await new Promise((r) => setTimeout(r, 80));

    const { archive } = await openSession();
    // Both pushed write leg and readonly detached-worktree leg auto-clean with force: false!
    const archRes = await archive(threadId, { id: "req-ro-clean", archived: true });
    expect(archRes.status).toBe(200);
    expect(await archRes.json()).toMatchObject({
      archived: true,
      cleanedWorkers: [writeWorkerId, roWorkerId],
      queuedWorkers: [],
      keptWorkers: [],
    });

    const cmds = await connector.waitForCmds(4);
    for (const c of cmds.slice(2)) {
      connector.send({ t: "cmd_ack", re: c.id, status: "accepted" });
      connector.send({ t: "cmd_result", re: c.id, ok: true, data: {} });
    }
    await new Promise((r) => setTimeout(r, 30));

    // Unarchive and continue write work: new session branches from surviving otto/pushed-1!
    await archive(threadId, { id: "req-ro-reopen", archived: false });
    const w3 = await ownerStub().dispatchForTest({
      prompt: "continue on pushed branch",
      repoRef: "repo-a",
      threadId,
      mode: "write",
    });
    expect(w3).toMatchObject({
      kind: "dispatched",
      continuation: {
        action: "new_session",
        base: "otto/pushed-1",
        brief: true,
      },
    });
  });

  it("blocks Home write tools and direct worker dispatch/send while thread.archiving cleanup is in flight", async () => {
    const connector = await pairFakeConnector("mac-arch-guard", {
      run: { pushed: true, ahead: 1, dirty: 0 },
    });
    await connector.connect();
    const d1 = await ownerStub().dispatchForTest({
      prompt: "pushed work before archive guard check",
      repoRef: "repo-a",
      newTitle: "归档期间禁止派发",
    });
    expect(d1.kind).toBe("dispatched");
    const { threadId, workerId } = await waitForWorkerState("idle");

    let notifyCleanupEntered!: () => void;
    const cleanupEntered = new Promise<void>((r) => {
      notifyCleanupEntered = r;
    });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((r) => {
      releaseCleanup = r;
    });

    let origEnqueue: Steward["enqueue"] | undefined;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      origEnqueue = instance.enqueue;
      const baseEnqueue = instance.enqueue;
      instance.enqueue = async (...args: Parameters<typeof baseEnqueue>) => {
        if (args[1] === "cleanup_worktree") {
          notifyCleanupEntered();
          await cleanupGate;
        }
        return baseEnqueue.apply(instance, args);
      };
    });

    const { cookie, csrf, getWorkspace } = await openSession();
    const archivePromise = runInDurableObject(ownerStub(), async (instance: Steward) =>
      instance.archiveThread({ id: "req-mid-arch-guard", threadId, archived: true }),
    );
    try {
      await cleanupEntered;

      // Home LLM run attempting `start_worker` onto an `archiving` Thread without a `piSessionId`
      // MUST be blocked by scope-guard (`!targetThread.archiving` bypass regression).
      await scriptModel(
        fauxAssistantMessage(
          [
            fauxToolCall(
              "start_worker",
              {
                threadId,
                prompt: "Sneak worker onto archiving thread from Home",
                repoRef: "repo-a",
                basis: "user_explicit",
              },
              { id: "tc_home_arch_start" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("归档清理期间禁止继续派发新任务。"),
      );
      const msgRes = await SELF.fetch(`${ORIGIN}/app/api/messages`, {
        method: "POST",
        headers: {
          cookie,
          origin: ORIGIN,
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({ id: "msg-home-while-archiving", text: "给这个正在归档的事项加一个 worker" }),
      });
      expect(msgRes.status).toBe(202);
      await waitRunsSettled();

      const fauxReqs = await ownerStub().fauxRequests();
      expect(JSON.stringify(fauxReqs)).toContain("正在归档清理中");

      // Direct service entrypoints (dispatch.ts & parallel-groups.ts) MUST also refuse while archiving=true.
      const directChecks = await runInDurableObject(ownerStub(), async (instance: Steward) => {
        // @ts-expect-error inspect internal ledger & dispatcher during archiving pause
        const ledger = instance.ledger;
        // @ts-expect-error inspect internal dispatcher
        const dispatcher = instance.dispatcher;
        const startRes = await dispatcher.startWorker({
          threadId,
          prompt: "Direct start during archiving",
          repoRef: "repo-a",
          provenance: "user:web:msg-home-while-archiving",
          cmdId: "direct-start-archiving",
        });
        const sendRes = await dispatcher.sendToWorker({
          workerId,
          text: "Direct send during archiving",
          intent: "auto",
          provenance: "user:web:msg-home-while-archiving",
          cmdId: "direct-send-archiving",
        });
        const commRes = await dispatcher.spawnCommittee({
          threadId,
          topic: "archiving guard",
          prompt: "Direct committee during archiving",
          repoRef: "repo-a",
          provenance: "user:web:msg-home-while-archiving",
          cmdId: "direct-comm-archiving",
        });
        const planRes = await dispatcher.dispatchPlan({
          threadId,
          repoRef: "repo-a",
          topology: "split",
          legs: [
            { legId: "leg-1", prompt: "leg 1" },
            { legId: "leg-2", prompt: "leg 2" },
          ],
          provenance: "user:web:msg-home-while-archiving",
          cmdId: "direct-plan-archiving",
        });
        const workerCount = ledger.workers.listByThread(threadId).length;
        const threadState = ledger.threads.get(threadId);
        const blockedOutbox = await Promise.all([
          instance.outboxRow("direct-start-archiving"),
          instance.outboxRow("direct-send-archiving"),
          instance.outboxRow("direct-comm-archiving"),
          instance.outboxRow("direct-plan-archiving"),
        ]);
        return {
          startRes,
          sendRes,
          commRes,
          planRes,
          workerCount,
          archiving: threadState?.archiving,
          archived: threadState?.archived,
          blockedOutbox: blockedOutbox.filter(Boolean),
        };
      });

      expect(directChecks.archiving).toBe(true);
      expect(directChecks.archived).toBe(false);
      expect(directChecks.startRes).toMatchObject({ kind: "refused", reason: expect.stringContaining("正在归档清理中") });
      expect(directChecks.sendRes).toMatchObject({ kind: "refused", reason: expect.stringContaining("正在归档清理中") });
      expect(directChecks.commRes).toMatchObject({ kind: "refused", reason: expect.stringContaining("正在归档清理中") });
      expect(directChecks.planRes).toMatchObject({ kind: "refused", reason: expect.stringContaining("正在归档清理中") });
      expect(directChecks.workerCount).toBe(1);
      expect(directChecks.blockedOutbox).toHaveLength(0);
    } finally {
      releaseCleanup();
      if (origEnqueue) {
        await runInDurableObject(ownerStub(), async (instance: Steward) => {
          instance.enqueue = origEnqueue!;
        });
      }
    }

    const archResult = await archivePromise;
    expect(archResult).toMatchObject({
      archived: true,
      cleanedWorkers: [workerId],
    });

    const cmds = await connector.waitForCmds(2);
    expect(cmds).toHaveLength(2);
    expect(cmds[1]).toMatchObject({ kind: "cleanup_worktree", workerId });

    const settledState = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error inspect internal ledger after cleanup finishes
      return instance.ledger.threads.get(threadId);
    });
    expect(settledState).toMatchObject({ archived: true, archiving: false });
    const allView = await getWorkspace(true);
    expect(allView.threads.find((t) => t.id === threadId)).toMatchObject({ id: threadId, archived: true });
    connector.close();
  });

  it("refuses cross-machine startWorker when archive completes while export_worker_patch is in flight", async () => {
    const macSrc = await pairFakeConnector("mac-export-src", {
      run: { pushed: true, ahead: 1, dirty: 0 },
      repos: [{ repoId: "/srv/src/repo-a", name: "repo-a" }],
    });
    macSrc.patchRelay = true;
    await macSrc.connect();

    const macDst = await pairFakeConnector("mac-export-dst", {
      run: null,
      autorun: false,
      repos: [{ repoId: "/srv/dst/repo-a", name: "repo-a" }],
    });
    macDst.patchRelay = true;
    await macDst.connect();

    const d1 = await ownerStub().dispatchForTest({
      prompt: "initial pushed work on src machine",
      repoRef: "repo-a",
      machineHint: "mac-export-src",
      newTitle: "跨机导出与已完成归档竞争",
    });
    expect(d1.kind).toBe("dispatched");
    const { threadId, workerId } = await waitForWorkerState("idle");

    // Leave macSrc.exportPatchResponder unset so export_worker_patch suspends in flight.
    const crossCmdId = "cross-race-completed-arch";
    const crossDispatchPromise = ownerStub().dispatchForTest({
      threadId,
      prompt: "Relay to mac-export-dst while archiving completes",
      repoRef: "repo-a",
      machineHint: "mac-export-dst",
      cmdId: crossCmdId,
    });

    const deadline = Date.now() + 5_000;
    while (macSrc.exportPatchRequests.length === 0) {
      if (Date.now() > deadline) throw new Error("timed out waiting for export_worker_patch request");
      await new Promise((r) => setTimeout(r, 15));
    }
    const exportReq = macSrc.exportPatchRequests[0]!;
    expect(exportReq.workerId).toBe(workerId);

    // Archive starts and completes cleanup while startWorker is still awaiting export_worker_patch.
    const { archive } = await openSession();
    const archRes = await archive(threadId, { id: "req-arch-completed-mid-export", archived: true });
    expect(archRes.status).toBe(200);
    expect(await archRes.json()).toMatchObject({ archived: true, cleanedWorkers: [workerId] });

    const srcCmds = await macSrc.waitForCmds(2);
    expect(srcCmds[1]).toMatchObject({ kind: "cleanup_worktree", workerId });
    macSrc.send({ t: "cmd_ack", re: srcCmds[1]!.id, status: "accepted" });
    macSrc.send({ t: "cmd_result", re: srcCmds[1]!.id, ok: true, data: {} });
    await new Promise((r) => setTimeout(r, 30));

    // Now release the pending export_worker_patch with ok=true.
    const patch =
      "diff --git a/src/race.ts b/src/race.ts\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/src/race.ts\n@@ -0,0 +1 @@\n+export const race = 1;\n";
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(patch))))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    macSrc.send({
      t: "export_worker_patch_result",
      re: String(exportReq.id),
      ok: true,
      export: {
        workerId,
        baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        files: [{ path: "src/race.ts", status: "A", insertions: 1, deletions: 0 }],
        patch,
        byteLength: patch.length,
        sha256,
        truncated: false,
      },
    });

    const raceOutcome = await crossDispatchPromise;
    expect(raceOutcome).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("已完成归档"),
    });

    const dbChecks = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error inspect internal ledger after post-await refusal
      const ledger = instance.ledger;
      return {
        thread: ledger.threads.get(threadId),
        patchArtifacts: ledger.artifacts.listByThread(threadId, "patch"),
        workers: ledger.workers.listByThread(threadId),
        outbox: await instance.outboxRow(crossCmdId),
      };
    });
    expect(dbChecks.thread).toMatchObject({ archived: true, archiving: false });
    expect(dbChecks.patchArtifacts).toHaveLength(0);
    expect(dbChecks.workers).toHaveLength(1);
    expect(dbChecks.outbox).toBeNull();
    expect(macDst.cmds).toHaveLength(0);

    macSrc.close();
    macDst.close();
  });

  it("refuses cross-machine startWorker when archive enters archiving=true while export_worker_patch is in flight", async () => {
    const macSrc = await pairFakeConnector("mac-export-src-2", {
      run: { pushed: true, ahead: 1, dirty: 0 },
      repos: [{ repoId: "/srv/src2/repo-a", name: "repo-a" }],
    });
    macSrc.patchRelay = true;
    await macSrc.connect();

    const macDst = await pairFakeConnector("mac-export-dst-2", {
      run: null,
      autorun: false,
      repos: [{ repoId: "/srv/dst2/repo-a", name: "repo-a" }],
    });
    macDst.patchRelay = true;
    await macDst.connect();

    const d1 = await ownerStub().dispatchForTest({
      prompt: "initial pushed work on src2",
      repoRef: "repo-a",
      machineHint: "mac-export-src-2",
      newTitle: "跨机导出与归档中竞争",
    });
    expect(d1.kind).toBe("dispatched");
    const { threadId, workerId } = await waitForWorkerState("idle");

    const crossCmdId = "cross-race-inflight-arch";
    const crossDispatchPromise = ownerStub().dispatchForTest({
      threadId,
      prompt: "Relay to mac-export-dst-2 while archiving is in flight",
      repoRef: "repo-a",
      machineHint: "mac-export-dst-2",
      cmdId: crossCmdId,
    });

    const deadline = Date.now() + 5_000;
    while (macSrc.exportPatchRequests.length === 0) {
      if (Date.now() > deadline) throw new Error("timed out waiting for export_worker_patch request");
      await new Promise((r) => setTimeout(r, 15));
    }
    const exportReq = macSrc.exportPatchRequests[0]!;

    // Pause archive cleanup in flight so thread remains archiving=true, archived=false when export completes.
    let notifyCleanupEntered!: () => void;
    const cleanupEntered = new Promise<void>((r) => {
      notifyCleanupEntered = r;
    });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((r) => {
      releaseCleanup = r;
    });
    let origEnqueue: Steward["enqueue"] | undefined;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      origEnqueue = instance.enqueue;
      const baseEnqueue = instance.enqueue;
      instance.enqueue = async (...args: Parameters<typeof baseEnqueue>) => {
        if (args[1] === "cleanup_worktree") {
          notifyCleanupEntered();
          await cleanupGate;
        }
        return baseEnqueue.apply(instance, args);
      };
    });

    const archivePromise = runInDurableObject(ownerStub(), async (instance: Steward) =>
      instance.archiveThread({ id: "req-arch-inflight-mid-export", threadId, archived: true }),
    );
    try {
      await cleanupEntered;

      const patch =
        "diff --git a/src/inflight.ts b/src/inflight.ts\nnew file mode 100644\nindex 0000000..2222222\n--- /dev/null\n+++ b/src/inflight.ts\n@@ -0,0 +1 @@\n+export const inflight = true;\n";
      const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(patch))))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      macSrc.send({
        t: "export_worker_patch_result",
        re: String(exportReq.id),
        ok: true,
        export: {
          workerId,
          baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          headSha: "cccccccccccccccccccccccccccccccccccccccc",
          files: [{ path: "src/inflight.ts", status: "A", insertions: 1, deletions: 0 }],
          patch,
          byteLength: patch.length,
          sha256,
          truncated: false,
        },
      });

      const raceOutcome = await crossDispatchPromise;
      expect(raceOutcome).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("正在归档清理中"),
      });

      const midChecks = await runInDurableObject(ownerStub(), async (instance: Steward) => {
        // @ts-expect-error inspect internal ledger while archiving is paused
        const ledger = instance.ledger;
        return {
          thread: ledger.threads.get(threadId),
          patchArtifacts: ledger.artifacts.listByThread(threadId, "patch"),
          workers: ledger.workers.listByThread(threadId),
          outbox: await instance.outboxRow(crossCmdId),
        };
      });
      expect(midChecks.thread).toMatchObject({ archived: false, archiving: true });
      expect(midChecks.patchArtifacts).toHaveLength(0);
      expect(midChecks.workers).toHaveLength(1);
      expect(midChecks.outbox).toBeNull();
      expect(macDst.cmds).toHaveLength(0);
    } finally {
      releaseCleanup();
      if (origEnqueue) {
        await runInDurableObject(ownerStub(), async (instance: Steward) => {
          instance.enqueue = origEnqueue!;
        });
      }
    }

    expect(await archivePromise).toMatchObject({ archived: true, cleanedWorkers: [workerId] });
    macSrc.close();
    macDst.close();
  });

  it("allows unarchiving a thread stuck in archiving=true, resets unqueued cleaning worktrees, and clears stale archive requests", async () => {
    const { deviceId } = await pairFakeConnector("mac-unarchive-stuck", { autorun: false });
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger access for deterministic crash fixture
      const ledger = instance.ledger;
      const threadId = ledger.threads.create({ title: "Stuck archiving recovery", goal: "" }).threadId;
      const workers = ["stuck-w-1", "stuck-w-2", "stuck-w-3"];
      for (const workerId of workers) {
        ledger.workers.register({ workerId, threadId, deviceId, repoId: "repo-a", agent: "pi", mode: "write" });
        instance.sql`UPDATE sh_worker SET state = 'idle', branch = 'otto/unmerged' WHERE workerId = ${workerId}`;
      }
      const crashReq = { id: "archive-stuck-1", threadId, archived: true, cleanupPolicy: "force" } as const;
      const origEnqueue = instance.enqueue;
      let calls = 0;
      instance.enqueue = async (...args: Parameters<typeof origEnqueue>) => {
        if (++calls === 2) throw new Error("simulated crash before 2nd cleanup_worktree");
        return origEnqueue.apply(instance, args);
      };
      try {
        await expect(instance.archiveThread(crashReq)).rejects.toThrow("simulated crash before 2nd cleanup_worktree");
      } finally {
        instance.enqueue = origEnqueue;
      }

      // Competing `archived: true` request MUST still be refused while pending cleanupPlan exists.
      await expect(instance.archiveThread({ id: "competing-arch-2", threadId, archived: true, cleanupPolicy: "keep" }))
        .rejects.toMatchObject({ code: "thread_archived", status: 409 });

      // Explicit `archived: false` MUST rescue the stuck archiving thread cleanly.
      const unarchiveRes = await instance.archiveThread({ id: "unarchive-stuck-1", threadId, archived: false });
      expect(unarchiveRes).toMatchObject({ archived: false, threadId });
      expect(ledger.threads.get(threadId)).toMatchObject({ archived: false, archiving: false });

      // `stuck-w-1` already had a queued `cleanup_worktree` in outbox -> stays `cleaning`;
      // `stuck-w-2` & `stuck-w-3` had no outbox row -> reset back to `active`.
      expect(ledger.workers.get("stuck-w-1")?.worktreeStatus).toBe("cleaning");
      expect(ledger.workers.get("stuck-w-2")?.worktreeStatus).toBe("active");
      expect(ledger.workers.get("stuck-w-3")?.worktreeStatus).toBe("active");

      // Stale pending `archive:*` request was abandoned so reboot recovery never re-archives the thread.
      expect(ledger.webRequests.pending().some((r) => r.id === `archive:${crashReq.id}`)).toBe(false);
      // @ts-expect-error internal recovery hook
      await instance.lifecycleSvc.recoverPendingArchives();
      expect(ledger.threads.get(threadId)).toMatchObject({ archived: false, archiving: false });
      expect(await instance.outboxRow(`cleanup:${threadId}:stuck-w-2:${crashReq.id}`)).toBeNull();
      expect(await instance.outboxRow(`cleanup:${threadId}:stuck-w-3:${crashReq.id}`)).toBeNull();
    });
  });
});
