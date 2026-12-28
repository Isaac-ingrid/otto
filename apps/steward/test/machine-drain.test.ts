// ADR-0021: Steward-side machine drain state, placement avoidance with fallbackProfiles,
// race-guard `machine_draining` hold (never `markStartFailed`), drain-end release without
// prematurely releasing offline-ask holds, queued-start replay skip while draining, and
// Connector `updateAvailable` / `upgradeReport` quiet-routing & timeline recording.
// Dual-runtime: runs identically on Cloudflare `workerd` and Node 24 (`test:node`).
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";

const BASE = "https://example.com";

type DebugSnap = Awaited<ReturnType<ReturnType<typeof ownerStub>["debugSnapshot"]>>;

async function snapshotWhere(pred: (snap: DebugSnap) => boolean, what: string, timeoutMs = 10_000): Promise<DebugSnap> {
  const startedAt = Date.now();
  for (;;) {
    const snap = await ownerStub().debugSnapshot();
    if (pred(snap)) return snap;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`timed out waiting for: ${what}\n${JSON.stringify(snap, null, 2)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForMachineDrain(deviceId: string, expected: boolean, timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    let draining = false;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      draining = (instance as unknown as { connectorProto: { isDeviceDraining: (id: string) => boolean } })
        .connectorProto.isDeviceDraining(deviceId);
    });
    if (draining === expected) return;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`timed out waiting for ${deviceId} draining=${expected}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0021: Steward machine drain mode (dual-runtime)", () => {
  it("advertises features.machineStatus (and quietHours when enabled) in welcome, and surfaces draining in Workspace + /api/v1/machines", async () => {
    // Enable quiet hours so welcome carries features.quietHours too.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      ledger.quietPolicy.save({ enabled: true, timeZone: "Asia/Shanghai", startHour: 23, endHour: 8 });
    });

    const machine = await pairFakeConnector("drain-view-1", {
      run: null,
      autorun: false,
      machineName: "mac-studio",
      repos: [{ repoId: "/srv/repo-a", name: "repo-a" }],
    });
    await machine.connect();

    expect(machine.lastWelcome?.features).toEqual({
      machineStatus: true,
      quietHours: { enabled: true, timeZone: "Asia/Shanghai", startHour: 23, endHour: 8 },
    });

    const since = Date.now() - 1000;
    machine.send({ t: "machine_status", draining: true, drainingSince: since, reason: "upgrade" });
    await waitForMachineDrain(machine.deviceId, true);

    // 1. Workspace API reflects `online: true, draining: true, drainingSince`.
    const cookie = await webLogin();
    const wsRes = await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } });
    expect(wsRes.status).toBe(200);
    const wsJson = (await wsRes.json()) as {
      machines: Array<{ id: string; online: boolean; draining: boolean; drainingSince: number | null }>;
    };
    const wsMachine = wsJson.machines.find((m) => m.id === machine.deviceId);
    expect(wsMachine).toMatchObject({ online: true, draining: true, drainingSince: since });

    // 2. `/api/v1/machines` also exposes `draining` & `drainingSince`.
    let token = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      token = ledger.apiTokens.create({ label: "drain-reader", scopes: ["read:status"] }).token;
    });
    const v1Res = await SELF.fetch(`${BASE}/api/v1/machines`, {
      headers: { authorization: `Bearer ${token}`, "CF-Connecting-IP": "198.51.100.77" },
    });
    expect(v1Res.status).toBe(200);
    const v1Json = (await v1Res.json()) as {
      machines: Array<{ deviceId: string; online: boolean; draining: boolean; drainingSince: number | null }>;
    };
    expect(v1Json.machines.find((m) => m.deviceId === machine.deviceId)).toMatchObject({
      online: true,
      draining: true,
      drainingSince: since,
    });

    // Clear draining -> both views update back to false.
    machine.send({ t: "machine_status", draining: false });
    await waitForMachineDrain(machine.deviceId, false);
    const wsAfter = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as {
      machines: Array<{ id: string; online: boolean; draining: boolean; drainingSince: number | null }>;
    };
    expect(wsAfter.machines.find((m) => m.id === machine.deviceId)).toMatchObject({
      online: true,
      draining: false,
      drainingSince: null,
    });
    machine.close();
  });

  it("walks profile fallbackProfiles past a draining primary machine to a healthy secondary machine", async () => {
    const primary = await pairFakeConnector("primary-dev", {
      run: null,
      autorun: false,
      machineName: "mac-primary",
      repos: [{ repoId: "/srv/repo-a", name: "repo-a" }],
    });
    const backup = await pairFakeConnector("backup-dev", {
      run: null,
      autorun: false,
      machineName: "mac-backup",
      repos: [{ repoId: "/srv2/repo-a", name: "repo-a" }],
    });
    await primary.connect();
    await backup.connect();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      ledger.profiles.upsert({
        profileId: "prof-backup",
        label: "Backup Pi",
        roleKind: "builder",
        notes: "Secondary machine builder",
        agent: "pi",
        deviceHint: backup.deviceId,
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });
      ledger.profiles.upsert({
        profileId: "prof-primary",
        label: "Primary Pi",
        roleKind: "builder",
        notes: "Primary machine builder with fallback",
        agent: "pi",
        deviceHint: primary.deviceId,
        defaultMode: "write",
        fallbackProfiles: ["prof-backup"],
        enabled: true,
      });
    });

    primary.send({ t: "machine_status", draining: true, drainingSince: Date.now(), reason: "upgrade" });
    await waitForMachineDrain(primary.deviceId, true);

    const outcome = await ownerStub().dispatchForTest({
      prompt: "Implement feature",
      repoRef: "repo-a",
      newTitle: "Fallback past draining",
      profile: "prof-primary",
    });
    expect(outcome.kind).toBe("dispatched");
    const [cmd] = await backup.waitForCmds(1);
    expect(cmd!.kind).toBe("start_worker");
    expect(primary.cmds).toHaveLength(0);
    // Verify the profile resolver actually walked fallbackProfiles from prof-primary -> prof-backup!
    let workerProfileId: string | null = null;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as {
        sql: <T = Record<string, unknown>>(s: TemplateStringsArray, ...v: unknown[]) => T[];
      }).sql.bind(instance);
      workerProfileId = sql<{ profileId: string | null }>`SELECT profileId FROM sh_worker LIMIT 1`[0]?.profileId ?? null;
    });
    expect(workerProfileId).toBe("prof-backup");

    primary.close();
    backup.close();
  });

  it("holds start_worker with failReason=machine_draining (no offline ask card), skips probes/premerge, permits in-flight send, and releases on drain end", async () => {
    const machine = await pairFakeConnector("solo-drain", {
      run: null,
      autorun: false,
      machineName: "mac-solo",
      repos: [{ repoId: "/srv/repo-a", name: "repo-a" }],
    });
    machine.localProbes = true;
    machine.approvedProbes = ["check-site"];
    machine.premergeVerify = true;
    await machine.connect();

    // Start one running worker BEFORE drain begins.
    const first = await ownerStub().dispatchForTest({
      prompt: "Long task",
      repoRef: "repo-a",
      newTitle: "Already running",
    });
    expect(first.kind).toBe("dispatched");
    const [firstCmd] = await machine.waitForCmds(1);
    const runningWorkerId = String((firstCmd!.args as Record<string, unknown>).workerId);
    machine.send({ t: "cmd_ack", re: firstCmd!.id, status: "accepted" });
    await machine.emit("started", runningWorkerId, { sessionId: runningWorkerId, branch: "otto/run-1" });
    await snapshotWhere((s) => s.threads[0]?.workers[0]?.state === "running", "first worker running");

    // Enter drain mode.
    machine.send({ t: "machine_status", draining: true, drainingSince: Date.now(), reason: "maintenance" });
    await waitForMachineDrain(machine.deviceId, true);

    // 1. Commands for already-running workers (send) still deliver immediately!
    const followUp = await ownerStub().dispatchForTest({
      prompt: "also check edge case",
      repoRef: "repo-a",
      threadId: first.kind === "dispatched" ? first.threadId : undefined,
    });
    expect(followUp.kind).toBe("dispatched");
    const cmdsAfterSend = await machine.waitForCmds(2);
    expect(cmdsAfterSend[1]!.kind).toBe("send");

    // 2. Probes and premergeVerify avoid draining machine with code: "machine_draining".
    let probeCode: string | undefined;
    let premergeCode: string | undefined;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const proto = (
        instance as unknown as {
          connectorProto: {
            runMachineProbe: (
              deviceId: string,
              args: { probeName: string; repoId?: string; timeoutMs?: number },
            ) => Promise<{ ok: boolean; code?: string }>;
            premergeVerify: (
              deviceId: string,
              args: { repoId: string; groupId: string; baseSha: string; legs: Array<{ legWorkerId: string; patch: string }>; verifyCommands?: string[] },
            ) => Promise<{ ok: boolean; code?: string }>;
          };
        }
      ).connectorProto;
      probeCode = (await proto.runMachineProbe(machine.deviceId, { probeName: "check-site" })).code;
      premergeCode = (
        await proto.premergeVerify(machine.deviceId, {
          repoId: "/srv/repo-a",
          groupId: "grp-1",
          baseSha: "0".repeat(40),
          legs: [{ legWorkerId: "w-leg-1", patch: "" }],
          verifyCommands: [],
        })
      ).code;
    });
    expect(probeCode).toBe("machine_draining");
    expect(premergeCode).toBe("machine_draining");
    expect(machine.probeRequests).toHaveLength(0);
    expect(machine.premergeVerifyRequests).toHaveLength(0);

    // 3. New start_worker on a separate thread is held (`held = 1, failReason = 'machine_draining'`),
    // worker is registered as `queued`, and NO offline ask card is sent!
    const heldOutcome = await ownerStub().dispatchForTest({
      prompt: "New work during drain",
      repoRef: "repo-a",
      newTitle: "Queued during drain",
    });
    expect(heldOutcome).toMatchObject({ kind: "dispatched", queued: true });
    const snap = await snapshotWhere(
      (s) => s.threads.some((t) => t.title === "Queued during drain" && t.workers[0]?.state === "queued"),
      "queued worker during drain",
    );
    const heldThread = snap.threads.find((t) => t.title === "Queued during drain")!;
    const heldCmdId = heldThread.workers[0]!.cmdId!;
    const outbox = await ownerStub().outboxRow(heldCmdId);
    expect(outbox).toMatchObject({ state: "queued", held: 1, failReason: "machine_draining", notAfter: null });
    expect(machine.cmds).toHaveLength(2); // held start_worker NOT delivered yet

    await waitWhileOutboundPending();
    const outbound = await ownerStub().outboundRows(40);
    expect(outbound.some((r) => r.id === `offline:${heldCmdId}`)).toBe(false); // NO offline ask card!
    expect(outbound.some((r) => r.id === `drainhold:${heldCmdId}`)).toBe(true); // quiet notice queued/sent

    // 4. Seed an unrelated offline-ask held row (`held = 1, failReason IS NULL`) on the same device
    // to prove drain-end release NEVER prematurely releases offline-ask holds!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown }).sql.bind(instance);
      sql`INSERT INTO outbox (cmdId, cseq, deviceId, kind, payload, state, createdAt, notAfter, held, failReason)
          VALUES ('cmd_offline_guard', 9901, ${machine.deviceId}, 'start_worker',
                  '{"t":"cmd","id":"cmd_offline_guard","kind":"start_worker","args":{"workerId":"w-off"}}',
                  'queued', ${Date.now()}, ${Date.now() + 600_000}, 1, NULL)`;
    });

    // 5. Machine leaves drain mode -> drain-held command releases & delivers, offline-ask row stays held!
    machine.send({ t: "machine_status", draining: false });
    const afterRelease = await machine.waitForCmds(3);
    expect(afterRelease[2]!.id).toBe(heldCmdId);
    expect(afterRelease[2]!.kind).toBe("start_worker");

    const offlineGuardRow = await ownerStub().outboxRow("cmd_offline_guard");
    expect(offlineGuardRow).toMatchObject({ state: "queued", held: 1, failReason: null });

    machine.close();
  });

  it("race guard: start_worker refused with machine_draining parks outbox+worker as queued (never markStartFailed) and releases after drain", async () => {
    const machine = await pairFakeConnector("race-drain", {
      run: null,
      autorun: false,
      machineName: "mac-race",
      repos: [{ repoId: "/srv/repo-a", name: "repo-a" }],
    });
    await machine.connect();

    const outcome = await ownerStub().dispatchForTest({
      prompt: "Race window task",
      repoRef: "repo-a",
      newTitle: "Race guard test",
    });
    expect(outcome.kind).toBe("dispatched");
    const [cmd] = await machine.waitForCmds(1);
    const cmdId = String(cmd!.id);

    // Connector rejects at the door with `machine_draining` before Steward heard `machine_status`.
    machine.send({ t: "cmd_ack", re: cmdId, status: "accepted" });
    machine.send({
      t: "cmd_result",
      re: cmdId,
      ok: false,
      error: { code: "machine_draining", message: "connector is draining", retriable: true },
    });

    // Worker MUST become `queued` (NEVER `broken` / `markStartFailed`), outbox parked as drain-held!
    const snap = await snapshotWhere(
      (s) => s.threads[0]?.workers[0]?.state === "queued",
      "worker parked as queued on machine_draining race",
    );
    expect(snap.threads[0]!.workers[0]!.state).toBe("queued");
    expect(snap.threads[0]!.workers[0]!.lastOutcome).toBeNull();
    expect(snap.threads[0]!.questions).toHaveLength(0);
    const parked = await ownerStub().outboxRow(cmdId);
    expect(parked).toMatchObject({ state: "queued", held: 1, failReason: "machine_draining", notAfter: null });
    await waitForMachineDrain(machine.deviceId, true);

    // Reconnect WITHOUT draining (simulates post-upgrade boot) -> parked start_worker replays cleanly!
    machine.close();
    await snapshotWhere((s) => !s.machines.find((m) => m.deviceId === machine.deviceId)?.online, "offline before reboot");
    machine.draining = false;
    await machine.connect();

    const cmdsAfterReboot = await machine.waitForCmds(2);
    expect(cmdsAfterReboot[1]!.id).toBe(cmdId);
    expect(cmdsAfterReboot[1]!.kind).toBe("start_worker");
    machine.close();
  });

  it("queued-start replay on reconnect skips start_worker while hello carries draining: true", async () => {
    const machine = await pairFakeConnector("replay-drain", {
      run: null,
      autorun: false,
      machineName: "mac-replay",
      repos: [{ repoId: "/srv/repo-a", name: "repo-a" }],
    });
    await machine.connect();

    // Seed an unheld queued start_worker + an unheld queued send directly in outbox while offline.
    machine.close();
    await snapshotWhere((s) => !s.machines.find((m) => m.deviceId === machine.deviceId)?.online, "offline");
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown }).sql.bind(instance);
      sql`INSERT INTO outbox (cmdId, cseq, deviceId, kind, payload, state, createdAt, notAfter, held)
          VALUES ('cmd_q_start', 9902, ${machine.deviceId}, 'start_worker',
                  '{"t":"cmd","id":"cmd_q_start","kind":"start_worker","args":{"workerId":"w-q1"}}',
                  'queued', ${Date.now()}, NULL, 0)`;
      sql`INSERT INTO outbox (cmdId, cseq, deviceId, kind, payload, state, createdAt, notAfter, held)
          VALUES ('cmd_q_send', 9903, ${machine.deviceId}, 'send',
                  '{"t":"cmd","id":"cmd_q_send","kind":"send","args":{"workerId":"w-existing","text":"hi"}}',
                  'queued', ${Date.now()}, NULL, 0)`;
    });

    // Reconnect with draining: true -> send replays, start_worker is SKIPPED!
    machine.draining = true;
    machine.drainingSince = Date.now() - 5000;
    await machine.connect();

    const [firstDelivered] = await machine.waitForCmds(1);
    expect(firstDelivered!.id).toBe("cmd_q_send");
    expect(firstDelivered!.kind).toBe("send");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(machine.cmds.map((c) => c.id)).toEqual(["cmd_q_send"]); // start_worker skipped while draining

    // Leave drain -> queued start_worker now delivers!
    machine.send({ t: "machine_status", draining: false });
    const afterDrain = await machine.waitForCmds(2);
    expect(afterDrain[1]!.id).toBe("cmd_q_start");
    machine.close();
  });

  it("records updateAvailable and upgradeReport as deduped quiet notices and a machine_status timeline entry", async () => {
    const machine = await pairFakeConnector("report-dev", {
      run: null,
      autorun: false,
      machineName: "mac-auto",
      repos: [{ repoId: "/srv/repo-a", name: "repo-a" }],
    });
    await machine.connect();

    const completedAt = Date.now();
    const updateId = `connector-update:${machine.deviceId}:0.3.0`;
    const upgradeId = `connector-upgrade:${machine.deviceId}:0.2.0:0.3.0:${completedAt}`;

    machine.send({
      t: "machine_status",
      draining: false,
      updateAvailable: { current: "0.2.0", latest: "0.3.0" },
      upgradeReport: { from: "0.2.0", to: "0.3.0", durationMs: 3500, drainedWorkers: 2, automatic: true, completedAt },
    });

    // Send a duplicate frame to verify dedup on both outbound notices and timeline/notice ids.
    machine.send({
      t: "machine_status",
      draining: false,
      updateAvailable: { current: "0.2.0", latest: "0.3.0" },
      upgradeReport: { from: "0.2.0", to: "0.3.0", durationMs: 3500, drainedWorkers: 2, automatic: true, completedAt },
    });

    // Wait for async WebSocket frame handling to enqueue both outbound notices.
    const startedWait = Date.now();
    for (;;) {
      const rows = await ownerStub().outboundRows(40);
      if (rows.some((r) => r.id === updateId) && rows.some((r) => r.id === upgradeId)) break;
      if (Date.now() - startedWait > 5_000) {
        throw new Error(`timed out waiting for update/upgrade notices: ${JSON.stringify(rows.map((r) => r.id))}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    await waitWhileOutboundPending();
    const outbound = await ownerStub().outboundRows(40);
    const updateNotices = outbound.filter((r) => r.id === updateId);
    const upgradeNotices = outbound.filter((r) => r.id === upgradeId);
    expect(updateNotices).toHaveLength(1);
    expect(updateNotices[0]!.urgency).toBe("quiet");
    expect(upgradeNotices).toHaveLength(1);
    expect(upgradeNotices[0]!.urgency).toBe("quiet");
    expect(String(upgradeNotices[0]!.payload)).toContain("v0.2.0 → v0.3.0");
    expect(String(upgradeNotices[0]!.payload)).toContain("2");

    // Verify machine_status timeline entry exists in sh_timeline (and wasn't duplicated).
    let timelineTexts: string[] = [];
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as {
        sql: <T = Record<string, unknown>>(s: TemplateStringsArray, ...v: unknown[]) => T[];
      }).sql.bind(instance);
      timelineTexts = sql<{ text: string }>`SELECT text FROM sh_timeline WHERE kind = 'machine_status'`.map((r) => r.text);
    });
    const upgradeEntries = timelineTexts.filter(
      (t) => t.includes("mac-auto") && t.includes("v0.2.0 → v0.3.0") && t.includes("2"),
    );
    expect(upgradeEntries).toHaveLength(1);
    machine.close();
  });

  it("withdraws drain-held queued workers cleanly, preserves them across >10m offline sweep (MF-8), and enforces parkStartForDraining idempotency (MF-10)", async () => {
    const machine = await pairFakeConnector("mf8-dev", {
      run: null,
      autorun: false,
      machineName: "mac-mf8",
      repos: [{ repoId: "/srv/repo-a", name: "repo-a" }],
    });
    await machine.connect();
    machine.send({ t: "machine_status", draining: true, drainingSince: Date.now(), reason: "upgrade" });
    await waitForMachineDrain(machine.deviceId, true);

    // 1. User withdraws a drain-held queued worker -> transitions to idle/cancelled (never stuck queued!).
    const w1Out = await ownerStub().dispatchForTest({
      prompt: "Withdraw me while draining",
      repoRef: "repo-a",
      newTitle: "Withdraw drain-held",
    });
    expect(w1Out).toMatchObject({ kind: "dispatched", queued: true });
    const w1Snap = await snapshotWhere(
      (s) => s.threads.some((t) => t.title === "Withdraw drain-held" && t.workers[0]?.state === "queued"),
      "w1 queued",
    );
    const w1Id = w1Snap.threads.find((t) => t.title === "Withdraw drain-held")!.workers[0]!.workerId;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: { interruptWorker: (i: unknown) => Promise<unknown> } }).dispatcher;
      await dispatcher.interruptWorker({ workerId: w1Id, provenance: "user:cancel", cmdId: "cancel_w1" });
    });
    const afterWithdraw = await snapshotWhere(
      (s) => s.threads.find((t) => t.title === "Withdraw drain-held")?.workers[0]?.state === "idle",
      "w1 withdrawn to idle",
    );
    expect(afterWithdraw.threads.find((t) => t.title === "Withdraw drain-held")!.workers[0]!.lastOutcome).toBe("cancelled");

    // 2. Drain-held queued worker survives >10m offline sweep (prevents double-dispatch on reconnect!).
    const w2Out = await ownerStub().dispatchForTest({
      prompt: "Survive offline reboot",
      repoRef: "repo-a",
      newTitle: "Offline reboot safety",
    });
    expect(w2Out).toMatchObject({ kind: "dispatched", queued: true });
    const w2Snap = await snapshotWhere(
      (s) => s.threads.some((t) => t.title === "Offline reboot safety" && t.workers[0]?.state === "queued"),
      "w2 queued",
    );
    const w2Worker = w2Snap.threads.find((t) => t.title === "Offline reboot safety")!.workers[0]!;
    machine.close();
    await snapshotWhere((s) => !s.machines.find((m) => m.deviceId === machine.deviceId)?.online, "mf8 offline");

    // Backdate lastSeen and worker createdAt > 15m and run sweepWorkers().
    let reapedCount = -1;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown }).sql.bind(instance);
      const old = Date.now() - 15 * 60_000;
      sql`UPDATE sh_machine SET online = 0, lastSeen = ${old} WHERE deviceId = ${machine.deviceId}`;
      sql`UPDATE sh_worker SET createdAt = ${old}, updatedAt = ${old} WHERE workerId = ${w2Worker.workerId}`;
      reapedCount = (await instance.sweepWorkers()).reaped;
    });
    expect(reapedCount).toBe(0);
    const afterSweep = await ownerStub().debugSnapshot();
    expect(afterSweep.threads.find((t) => t.title === "Offline reboot safety")!.workers[0]!.state).toBe("queued");

    // Reconnect without draining -> worker transitions queued -> starting on wire delivery!
    machine.draining = false;
    await machine.connect();
    const [delivered] = await machine.waitForCmds(1);
    expect(delivered!.id).toBe(w2Worker.cmdId);
    const afterDeliver = await snapshotWhere(
      (s) => s.threads.find((t) => t.title === "Offline reboot safety")?.workers[0]?.state === "starting",
      "w2 transitioned to starting on delivery",
    );
    expect(afterDeliver.threads.find((t) => t.title === "Offline reboot safety")!.workers[0]!.state).toBe("starting");

    // 3. Duplicate `machine_draining` frames (cmd_ack rejected + cmd_result) are strictly idempotent (MF-10)!
    machine.send({ t: "cmd_ack", re: w2Worker.cmdId, status: "rejected", code: "machine_draining" });
    machine.send({
      t: "cmd_result",
      re: w2Worker.cmdId,
      ok: false,
      error: { code: "machine_draining", message: "draining", retriable: true },
    });
    await snapshotWhere(
      (s) => s.threads.find((t) => t.title === "Offline reboot safety")?.workers[0]?.state === "queued",
      "w2 re-parked",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const snapDup = await ownerStub().debugSnapshot();
    const w2Thread = snapDup.threads.find((t) => t.title === "Offline reboot safety")!;
    const drainNotes = w2Thread.timeline.filter((e) => e.text.includes("正在排水维护中") && e.text.includes(w2Worker.workerId));
    expect(drainNotes).toHaveLength(1);
    machine.close();
  });

  it("walks multi-hop fallbackProfiles (A->B->C, SF-7), refuses in-place handoff on draining host (MF-12), and preserves premerging group across orchestration sweep (MF-9)", async () => {
    const mA = await pairFakeConnector("hop-a", { run: null, autorun: false, machineName: "mac-a", repos: [{ repoId: "/a/repo", name: "repo-a" }] });
    const mB = await pairFakeConnector("hop-b", { run: null, autorun: false, machineName: "mac-b", repos: [{ repoId: "/b/repo", name: "repo-a" }] });
    const mC = await pairFakeConnector("hop-c", { run: null, autorun: false, machineName: "mac-c", repos: [{ repoId: "/c/repo", name: "repo-a" }] });
    await mA.connect();
    await mB.connect();
    await mC.connect();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      ledger.profiles.upsert({ profileId: "p-c", label: "C", roleKind: "builder", notes: "c", agent: "pi", deviceHint: mC.deviceId, defaultMode: "write", fallbackProfiles: [], enabled: true });
      ledger.profiles.upsert({ profileId: "p-b", label: "B", roleKind: "builder", notes: "b", agent: "pi", deviceHint: mB.deviceId, defaultMode: "write", fallbackProfiles: ["p-c"], enabled: true });
      ledger.profiles.upsert({ profileId: "p-a", label: "A", roleKind: "builder", notes: "a", agent: "pi", deviceHint: mA.deviceId, defaultMode: "write", fallbackProfiles: ["p-b"], enabled: true });
    });

    mA.send({ t: "machine_status", draining: true, drainingSince: Date.now(), reason: "upgrade" });
    mB.send({ t: "machine_status", draining: true, drainingSince: Date.now(), reason: "upgrade" });
    await waitForMachineDrain(mA.deviceId, true);
    await waitForMachineDrain(mB.deviceId, true);

    // Multi-hop fallback: p-a (draining) -> p-b (draining) -> p-c (healthy)!
    const hopOut = await ownerStub().dispatchForTest({
      prompt: "Multi hop test",
      repoRef: "repo-a",
      newTitle: "Multi hop fallback",
      profile: "p-a",
    });
    expect(hopOut.kind).toBe("dispatched");
    const [cmdC] = await mC.waitForCmds(1);
    const workerC = String((cmdC!.args as Record<string, unknown>).workerId);
    expect(mA.cmds).toHaveLength(0);
    expect(mB.cmds).toHaveLength(0);

    // Mark workerC idle with sessionId, then drain mC -> in-place handoff MUST refuse with `machine_draining` without superseding!
    mC.send({ t: "cmd_ack", re: cmdC!.id, status: "accepted" });
    await mC.emit("started", workerC, { sessionId: workerC, branch: "otto/c-1" });
    await mC.emit("settled", workerC, { outcome: "reported" });
    await snapshotWhere((s) => s.threads[0]?.workers[0]?.state === "idle", "workerC idle");

    mC.send({ t: "machine_status", draining: true, drainingSince: Date.now(), reason: "upgrade" });
    await waitForMachineDrain(mC.deviceId, true);

    let handoffOutcome: unknown;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: { handoffWorker: (i: unknown) => Promise<unknown> } }).dispatcher;
      handoffOutcome = await dispatcher.handoffWorker({
        workerId: workerC,
        cmdId: "ho_drain_refuse",
        provenance: "user:test",
      });
    });
    expect(handoffOutcome).toMatchObject({ kind: "refused", code: "machine_draining" });
    const afterHandoff = await ownerStub().debugSnapshot();
    expect(afterHandoff.threads[0]!.workers[0]!.lastOutcome).toBe("settled:reported"); // source NOT superseded!

    // Parallel group in `premerging` while all hosts drain -> sweepOrchestration must NOT escalate or increment integrationAttempts (MF-9)!
    let groupAfterSweep: { status: string; integrationAttempts: number } | null = null;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const threadId = afterHandoff.threads[0]!.threadId;
      ledger.parallelGroups.create({
        groupId: "pgrp_drain_guard",
        threadId,
        repoRef: "repo-a",
        topology: "split",
        status: "running",
        legWorkerIds: [workerC],
        integrationDeviceId: mC.deviceId,
        integrationRepoId: "/c/repo",
      });
      ledger.parallelGroups.claimPremerge("pgrp_drain_guard");
      await instance.sweepOrchestration();
      await instance.sweepOrchestration();
      await instance.sweepOrchestration();
      const g = ledger.parallelGroups.get("pgrp_drain_guard");
      groupAfterSweep = g ? { status: g.status, integrationAttempts: g.integrationAttempts } : null;
    });
    expect(groupAfterSweep).toEqual({ status: "premerging", integrationAttempts: 1 });

    // Closing a draining connector immediately clears draining in Workspace + /api/v1/machines (SF-9)
    // and emits `machine.status` events into `/api/v1/events`.
    const cookie = await webLogin();
    mC.close();
    await snapshotWhere((s) => !s.machines.find((m) => m.deviceId === mC.deviceId)?.online, "mC offline");
    const wsRes = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as {
      machines: Array<{ id: string; online: boolean; draining: boolean; drainingSince: number | null }>;
    };
    expect(wsRes.machines.find((m) => m.id === mC.deviceId)).toMatchObject({
      online: false,
      draining: false,
      drainingSince: null,
    });

    let token = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      token = (instance as unknown as { ledger: Ledger }).ledger.apiTokens.create({
        label: "evt-reader",
        scopes: ["read:status"],
      }).token;
    });
    const evtsRes = (await (
      await SELF.fetch(`${BASE}/api/v1/events?limit=50`, {
        headers: { authorization: `Bearer ${token}`, "CF-Connecting-IP": "198.51.100.88" },
      })
    ).json()) as { events: Array<{ kind: string; data?: { deviceId?: string } }> };
    expect(evtsRes.events.some((e) => e.kind === "machine.status" && e.data?.deviceId === mC.deviceId)).toBe(true);

    mA.close();
    mB.close();
  });

  it("defers gated builder blind review into pending_review when sole verifier host is draining (MF-11) and re-arms once probe routines (SF-8)", async () => {
    const machine = await pairFakeConnector("gate-drain", {
      run: null,
      autorun: false,
      machineName: "mac-gate",
      repos: [{ repoId: "/srv/repo-a", name: "repo-a" }],
    });
    machine.agents = ["pi", "codex"];
    machine.localProbes = true;
    machine.approvedProbes = ["one-shot-probe"];
    await machine.connect();

    // Enter drain and fire a one-shot (`once`) probe routine -> stays `active` (re-armed +60s) instead of `done` (SF-8)!
    machine.send({ t: "machine_status", draining: true, drainingSince: Date.now(), reason: "upgrade" });
    await waitForMachineDrain(machine.deviceId, true);

    let onceStatus: string | null = null;
    let onceLastResult: string | null = null;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const routineService = (instance as unknown as {
        routineService: { create: (i: unknown) => Promise<unknown>; fire: (id: string) => Promise<void> };
      }).routineService;
      const created = (await routineService.create({
        routineId: "r_once_drain_1",
        kind: "probe",
        probeName: "one-shot-probe",
        deviceId: machine.deviceId,
        onceAt: Date.now() + 60_000,
        instruction: "check once",
        createdFromMsg: "om_once",
      })) as { ok: true; routine: { routineId: string } };
      expect(created.ok).toBe(true);
      await routineService.fire(created.routine.routineId);
      const after = ledger.routines.get(created.routine.routineId);
      onceStatus = after?.status ?? null;
      onceLastResult = after?.lastResult ?? null;
    });
    expect(onceStatus).toBe("active");
    expect(onceLastResult).toBe("probe_deferred:machine_draining");

    // Seed a gated builder in `pending_review` on this draining host -> runBuilderQualityGate must NOT escalate (MF-11)!
    let gateStatusAfter: string | null = null;
    let hasOpenQuestion = true;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const dispatcher = (instance as unknown as {
        dispatcher: { runBuilderQualityGate: (wid: string, seq: number) => Promise<void> };
      }).dispatcher;
      const thread = ledger.threads.create({ title: "Gated drain test", goal: "Verify gate deferral", repoIds: ["/srv/repo-a"] });
      ledger.workers.register({
        workerId: "w_gated_1",
        threadId: thread.threadId,
        deviceId: machine.deviceId,
        repoId: "/srv/repo-a",
        agent: "pi",
        mode: "write",
        hasWorktree: true,
        recipe: "gated-standard",
      });
      ledger.workers.setGateState("w_gated_1", { gateStatus: "pending_review", repairRound: 0, recipe: "gated-standard" });
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown }).sql.bind(instance);
      sql`INSERT INTO sh_report (workerId, seq, threadId, status, summary, changes, git, receivedAt)
          VALUES ('w_gated_1', 1, ${thread.threadId}, 'done', 'Built feature', '["src/a.ts"]', '{"branch":"otto/g1","ahead":1,"dirty":0}', ${Date.now()})`;
      await dispatcher.runBuilderQualityGate("w_gated_1", 1);
      gateStatusAfter = ledger.workers.get("w_gated_1")?.gateStatus ?? null;
      hasOpenQuestion = ledger.questions.openForThread(thread.threadId) !== null;
    });
    expect(gateStatusAfter).toBe("pending_review");
    expect(hasOpenQuestion).toBe(false);

    // Review M9: routine `machine_status { draining: false }` when the host was NOT draining MUST NOT
    // reset already-`sent` `start_worker` outbox commands or trigger duplicate deliveries.
    machine.send({ t: "machine_status", draining: false });
    await waitForMachineDrain(machine.deviceId, false);
    const startCmdsBefore = machine.cmds.filter((c) => c.kind === "start_worker").length;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown }).sql.bind(instance);
      const now = Date.now();
      sql`INSERT INTO outbox (cmdId, deviceId, workerId, cseq, kind, payload, state, attempts, sentAt, ackDeadline, createdAt)
          VALUES ('cmd_m9_sent', ${machine.deviceId}, 'w_m9', 1, 'start_worker', '{"workerId":"w_m9","repoId":"/srv/repo-a","agent":"pi","prompt":"hi"}', 'sent', 1, ${now}, ${now + 60_000}, ${now})`;
    });
    machine.send({ t: "machine_status", draining: false });
    await new Promise((r) => setTimeout(r, 80));
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      const row = sql<{ state: string; attempts: number }>`SELECT state, attempts FROM outbox WHERE cmdId = 'cmd_m9_sent'`[0];
      expect(row).toEqual({ state: "sent", attempts: 1 });
    });
    expect(machine.cmds.filter((c) => c.kind === "start_worker").length).toBe(startCmdsBefore);

    machine.close();
  });
});
