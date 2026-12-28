// ADR-0021: Connector drain mode, active-work tracking, 5-step drain upgrade,
// Connector-local autoUpgrade gating, older-Steward compatibility, and CLI commands.
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectorClient } from "../src/client.ts";
import { ConnectorApp } from "../src/connector-app.ts";
import {
  AUTO_UPGRADE_DRAIN_TIMEOUT_MS,
  DrainCancelledError,
  DrainTimeoutError,
  collectCurrentActiveWork,
  formatDurationMs,
  isSameMajorNewer,
  isWithinQuietHours,
  parseDurationMs,
  preflightPackageVersion,
  resolveWindowsNpmCliJs,
  runAutoUpgradeTick,
  waitForDrainZero,
  type ActiveWorkItem,
} from "../src/drain.ts";
import { EventLog } from "../src/events.ts";
import { computeHooksApprovalDigest, hooksRootDir } from "../src/hooks.ts";
import { computeProbeApprovalDigest, probesRootDir } from "../src/probes.ts";
import type { Exec, ExecResult, ServiceInstaller, ServiceStatus } from "../src/service.ts";
import { LocalStore } from "../src/store.ts";
import { PACKAGE_NAME, runDrainUpgrade } from "../src/upgrade.ts";
import { CommandError, WorkerManager, type StartWorkerArgs } from "../src/worker-manager.ts";
import {
  fakePiAdapter,
  makeGitRepo,
  reportRun,
  tmpDir,
  waitFor,
  writeScenario,
} from "./helpers.ts";

class FakeWebSocket extends EventEmitter {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  sent: string[] = [];
  readyState = 0;
  closed: { code?: number; reason?: string } | null = null;

  constructor(
    public readonly url: string,
    public readonly options: unknown,
  ) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = { code, reason };
    this.emit("close", code ?? 1000, reason ?? "");
  }

  terminate(): void {
    this.close(1006, "terminated");
  }

  simulateOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open");
  }

  simulateMessage(message: unknown): void {
    this.emit("message", JSON.stringify(message));
  }
}

function fakeGlobalInstall(npmRoot: string, version: string): void {
  const pkgRoot = join(npmRoot, PACKAGE_NAME);
  mkdirSync(join(pkgRoot, "bin"), { recursive: true });
  mkdirSync(join(pkgRoot, "dist"), { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version }));
  writeFileSync(join(pkgRoot, "bin", "otto.js"), "#!/usr/bin/env node\n");
}

function fakeInstaller(
  kind: ServiceInstaller["kind"],
  running: boolean,
  trace: string[],
): ServiceInstaller {
  const status = (): Promise<ServiceStatus> =>
    Promise.resolve({
      manager: kind,
      installed: true,
      running,
      detail: running ? "running" : "stopped",
    });
  return {
    kind,
    unitPath: `/tmp/fake-${kind}`,
    notes: [],
    install: async () => {
      trace.push("service:install");
    },
    start: async () => {
      trace.push("service:start");
    },
    stop: async () => {
      trace.push("service:stop");
    },
    restart: async () => {
      trace.push("service:restart");
    },
    uninstall: async () => {
      trace.push("service:uninstall");
    },
    status,
  };
}

let dir: string;
let stateDir: string;
let store: LocalStore;
const openApps: ConnectorApp[] = [];
const openManagers: Array<{ manager: WorkerManager; workerIds: string[] }> = [];

beforeEach(() => {
  FakeWebSocket.instances = [];
  dir = mkdtempSync(join(tmpdir(), "otto-drain-test-"));
  stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  store = new LocalStore(join(stateDir, "connector.sqlite"));
  store.saveCredentials({
    serverUrl: "https://example.com",
    deviceId: "dev_drain_1",
    token: "st1.dev_drain_1.1.100.deadbeef",
  });
});

afterEach(async () => {
  for (const app of openApps.splice(0)) {
    app.stop();
  }
  for (const entry of openManagers.splice(0)) {
    entry.manager.stop();
    for (const workerId of entry.workerIds) {
      await entry.manager.stopProcess(workerId).catch(() => undefined);
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 80));
  try {
    store.close();
  } catch {
    // Already closed.
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  vi.useRealTimers();
});

describe("ADR-0021: drain helpers, store lifecycle, semver and quiet hours", () => {
  it("parses/formats bounded durations and compares same-major semver safely", () => {
    expect(parseDurationMs("15m")).toBe(15 * 60_000);
    expect(parseDurationMs("30s")).toBe(30_000);
    expect(parseDurationMs("2h")).toBe(2 * 3_600_000);
    expect(parseDurationMs("0s")).toBeNull();
    expect(parseDurationMs("25h")).toBeNull();
    expect(parseDurationMs("nope")).toBeNull();
    expect(formatDurationMs(500)).toBe("<1s");
    expect(formatDurationMs(65_000)).toBe("1m 5s");

    expect(isSameMajorNewer("0.2.0", "0.3.0")).toBe(true);
    expect(isSameMajorNewer("1.2.0", "1.2.1")).toBe(true);
    expect(isSameMajorNewer("0.9.0", "1.0.0")).toBe(false); // major bump stays manual
    expect(isSameMajorNewer("1.9.0", "2.0.0")).toBe(false); // major bump stays manual
    expect(isSameMajorNewer("1.2.0", "1.2.0")).toBe(false);
    expect(isSameMajorNewer("1.2.0", "1.1.9")).toBe(false);
    expect(isSameMajorNewer("1.2.0", "1.3.0-beta.1")).toBe(false); // never auto-upgrade to prerelease
  });

  it("evaluates overnight and daytime quiet hours safely", () => {
    const overnight = { enabled: true, timeZone: "UTC", startHour: 23, endHour: 8 };
    expect(isWithinQuietHours(overnight, Date.UTC(2026, 0, 1, 23, 30))).toBe(true);
    expect(isWithinQuietHours(overnight, Date.UTC(2026, 0, 2, 3, 0))).toBe(true);
    expect(isWithinQuietHours(overnight, Date.UTC(2026, 0, 2, 8, 0))).toBe(false);
    expect(isWithinQuietHours(overnight, Date.UTC(2026, 0, 2, 14, 0))).toBe(false);

    const daytime = { enabled: true, timeZone: "UTC", startHour: 2, endHour: 5 };
    expect(isWithinQuietHours(daytime, Date.UTC(2026, 0, 1, 3, 0))).toBe(true);
    expect(isWithinQuietHours(daytime, Date.UTC(2026, 0, 1, 6, 0))).toBe(false);

    expect(isWithinQuietHours({ enabled: false, timeZone: "UTC", startHour: 23, endHour: 8 }, Date.UTC(2026, 0, 1, 12, 0))).toBe(false);
    // Invalid timeZone degrades safely to UTC without throwing (matching Steward's quiet-policy).
    expect(isWithinQuietHours({ enabled: true, timeZone: "Invalid/Zone_Name", startHour: 23, endHour: 8 }, Date.UTC(2026, 0, 1, 23, 30))).toBe(true);
    expect(isWithinQuietHours({ enabled: true, timeZone: "Invalid/Zone_Name", startHour: 23, endHour: 8 }, Date.UTC(2026, 0, 1, 14, 0))).toBe(false);
  });

  it("persists daemon_control drain lifecycle, deadline expiry, active snapshot, and autoUpgrade mode", () => {
    expect(store.getAutoUpgradeMode()).toBe("notify"); // default per ADR-0021 Decision 3
    store.setAutoUpgradeMode("drain");
    expect(store.getAutoUpgradeMode()).toBe("drain");

    expect(store.isDraining(1000)).toBe(false);
    store.requestDrain({ reason: "maintenance", deadline: 5000, requestedAt: 1000 });
    expect(store.isDraining(1000)).toBe(true);
    expect(store.isDraining(4999)).toBe(true);
    expect(store.isDraining(5000)).toBe(false); // deadline elapsed
    expect(store.getDrainControl()).toMatchObject({
      drainRequestedAt: 1000,
      drainDeadline: 5000,
      drainReason: "maintenance",
    });

    const items: ActiveWorkItem[] = [{ kind: "probe", id: "p-1", detail: "probe check-site" }];
    store.updateActiveWorkSnapshot(items, 2000);
    expect(collectCurrentActiveWork(store, true, 3000)).toEqual(items);
    expect(collectCurrentActiveWork(store, false, 3000)).toEqual([]); // stale/offline daemon snapshot ignored

    store.clearDrain();
    expect(store.isDraining(2000)).toBe(false);
    expect(store.getDrainControl()?.drainRequestedAt).toBeNull();
  });
});

describe("ADR-0021: active-work counting, machine_draining refusal, and older-Steward compatibility", () => {
  it("counts running workers, setup hooks, and premerge_verify, excludes hot-idle workers, and allows in-flight sends while refusing new starts", async () => {
    const repo = await makeGitRepo(dir);
    store.addRepo({
      repoId: repo,
      name: "repo-a",
      path: repo,
      capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null },
    });

    // Configure an approved cross-platform .mjs setup hook that pauses briefly so we observe it in listActiveWork().
    const hooksDir = hooksRootDir(stateDir);
    mkdirSync(hooksDir, { recursive: true });
    const hookFile = join(hooksDir, "slow-setup.mjs");
    writeFileSync(
      hookFile,
      `await new Promise((r) => setTimeout(r, 350));\nconsole.log("setup done");\n`,
      "utf8",
    );
    chmodSync(hookFile, 0o755);
    store.setRepoHooks(repo, { setupHook: "slow-setup.mjs" });
    const digest = computeHooksApprovalDigest(stateDir, store.getRepo(repo)!.hooks);
    expect(digest.ok).toBe(true);
    if (!digest.ok) throw new Error(digest.reason);
    store.approveRepoHooks(repo, digest.sha256);

    // Scenario: first run pauses briefly on a slow turn so we can test in-flight send/draining, then finishes hot-idle.
    const scenario = writeScenario(dir, "drain-worker", [
      [
        { delayMs: 250 },
        ...reportRun({ status: "done", summary: "first done", changes: [] }),
      ],
    ]);
    const eventLog = new EventLog(store.database);
    const manager = new WorkerManager({
      store,
      stateDir,
      adapter: fakePiAdapter(stateDir, scenario),
      emit: (workerId, fields) => {
        eventLog.append(workerId, fields);
      },
    });
    const trackedWorkers = ["w-running-1", "w-refused-1"];
    openManagers.push({ manager, workerIds: trackedWorkers });

    const startArgs: StartWorkerArgs = {
      workerId: "w-running-1",
      threadId: "t-1",
      repoId: repo,
      mode: "write",
      prompt: "run with hook",
    };

    const startPromise = manager.startWorker("cmd-start-1", startArgs);

    // Observe the running setup hook in listActiveWork().
    await waitFor(
      () => manager.listActiveWork().some((item) => item.kind === "hook" && item.id === "setup:w-running-1"),
      5_000,
      "setup hook in listActiveWork",
    );
    await startPromise;

    // Now the worker itself is running and counted as active work.
    expect(manager.listActiveWork().some((item) => item.kind === "worker" && item.id === "w-running-1")).toBe(true);

    // Enable drain while w-running-1 is running.
    store.requestDrain({ reason: "upgrade", deadline: Date.now() + 60_000 });

    // New start_worker is refused at the door with retriable `machine_draining`.
    let startErr: unknown;
    try {
      await manager.startWorker("cmd-refused-1", {
        workerId: "w-refused-1",
        threadId: "t-2",
        repoId: repo,
        mode: "write",
        prompt: "should be refused",
      });
    } catch (err) {
      startErr = err;
    }
    expect(startErr).toBeInstanceOf(CommandError);
    expect((startErr as CommandError).code).toBe("machine_draining");
    expect((startErr as CommandError).retriable).toBe(true);

    // premerge_verify is also refused with `machine_draining` while draining.
    const premergeWhileDraining = await manager.premergeVerify({
      repoId: repo,
      groupId: "grp-1",
      baseSha: "0".repeat(40),
      legs: [{ legWorkerId: "w-leg-1", patch: "" }],
      verifyCommands: [],
    });
    expect(premergeWhileDraining.ok).toBe(false);
    if (!premergeWhileDraining.ok) {
      expect(premergeWhileDraining.code).toBe("machine_draining");
    }

    // Existing worker stays allowed to finish (and send/interrupt remain unblocked while draining).
    await expect(
      manager.handleCommand("cmd-send-1", "send", {
        workerId: "w-running-1",
        text: "keep going",
        intent: "after",
      }),
    ).resolves.toMatchObject({ delivery: "follow_up" });

    // Wait for w-running-1 to finish into hot-idle (`state = "idle"` with live process still open).
    await waitFor(() => store.getWorker("w-running-1")?.state === "idle", 10_000, "worker settles hot-idle");
    // Hot-idle process does NOT count as active work!
    expect(manager.listActiveWork()).toEqual([]);
  });

  it("forgets refused start_worker cmdId on machine_draining so retrying the same cmdId after drain succeeds, and gates machine_status on welcome.features", async () => {
    let startAttempts = 0;
    const client = new ConnectorClient({
      store,
      WebSocketImpl: FakeWebSocket as never,
      handleCommand: async (cmd) => {
        if (cmd.kind === "start_worker") {
          startAttempts += 1;
          if (store.isDraining()) {
            return { ok: false, error: { code: "machine_draining", message: "draining", retriable: true } };
          }
          return { ok: true, data: { workerId: "w-retry-1" } };
        }
        return { ok: true };
      },
    });
    client.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();

    // Case 1: Older Steward welcome omits `features.machineStatus` -> machine_status is NEVER sent.
    ws.simulateMessage({
      t: "welcome",
      re: "h1",
      protocol: 1,
      serverTime: Date.now(),
      sessionId: "s1",
      acks: {},
      limits: { maxMessageBytes: 262144, batchMs: 250, batchEvents: 50 },
    });
    expect(client.supportsMachineStatus).toBe(false);
    expect(client.sendMachineStatus({ draining: true, drainingSince: Date.now(), reason: "maintenance" })).toBe(false);
    expect(ws.sent.map((raw) => JSON.parse(raw).t)).not.toContain("machine_status");

    // Case 2: New Steward welcome advertises `features.machineStatus: true` + quietHours.
    ws.simulateMessage({
      t: "welcome",
      re: "h1",
      protocol: 1,
      serverTime: Date.now(),
      sessionId: "s2",
      acks: {},
      limits: { maxMessageBytes: 262144, batchMs: 250, batchEvents: 50 },
      features: {
        machineStatus: true,
        quietHours: { enabled: true, timeZone: "Asia/Shanghai", startHour: 23, endHour: 8 },
      },
    });
    expect(client.supportsMachineStatus).toBe(true);
    expect(client.quietHours).toEqual({ enabled: true, timeZone: "Asia/Shanghai", startHour: 23, endHour: 8 });
    expect(client.sendMachineStatus({ draining: true, drainingSince: 12345, reason: "upgrade" })).toBe(true);
    expect(ws.sent.map((raw) => JSON.parse(raw)).some((f) => f.t === "machine_status" && f.draining === true)).toBe(true);

    // Case 3 (MF-3): While draining, start_worker cmd_same_id is rejected at the door with
    // `cmd_ack { status: "rejected", code: "machine_draining" }` BEFORE `accepted` or CommandLog.begin.
    store.requestDrain({ reason: "upgrade", deadline: Date.now() + 60_000 });
    ws.sent = [];
    ws.simulateMessage({
      t: "cmd",
      id: "cmd_same_id",
      kind: "start_worker",
      args: { workerId: "w-retry-1", threadId: "t-1", repoId: "/repo", mode: "write", prompt: "go" },
    });
    await waitFor(
      () =>
        ws.sent
          .map((r) => JSON.parse(r))
          .some((f) => f.t === "cmd_ack" && f.re === "cmd_same_id" && f.status === "rejected" && f.code === "machine_draining"),
      2_000,
      "machine_draining cmd_ack rejected",
    );
    expect(ws.sent.map((r) => JSON.parse(r)).some((f) => f.t === "cmd_ack" && f.status === "accepted")).toBe(false);
    expect(startAttempts).toBe(0);

    // Case 4 (MF-5): Transient WS disconnect preserves cached `quietHours` in LocalStore.
    ws.close(1006, "blip");
    expect(client.isWelcomed).toBe(false);
    expect(client.quietHours).toEqual({ enabled: true, timeZone: "Asia/Shanghai", startHour: 23, endHour: 8 });

    // Reopen and clear drain -> replaying the EXACT SAME cmdId executes cleanly!
    client.stop();
    FakeWebSocket.instances = [];
    store.clearDrain();
    client.start();
    const ws2 = FakeWebSocket.instances[0]!;
    ws2.simulateOpen();
    ws2.simulateMessage({
      t: "welcome",
      re: "h2",
      protocol: 1,
      serverTime: Date.now(),
      sessionId: "s3",
      acks: {},
      limits: { maxMessageBytes: 262144, batchMs: 250, batchEvents: 50 },
      features: { machineStatus: true },
    });
    ws2.sent = [];
    ws2.simulateMessage({
      t: "cmd",
      id: "cmd_same_id",
      kind: "start_worker",
      args: { workerId: "w-retry-1", threadId: "t-1", repoId: "/repo", mode: "write", prompt: "go" },
    });
    await waitFor(
      () => ws2.sent.map((r) => JSON.parse(r)).some((f) => f.t === "cmd_result" && f.re === "cmd_same_id" && f.ok === true),
      2_000,
      "replayed cmd_same_id succeeds after drain",
    );
    expect(startAttempts).toBe(1);
    client.stop();
  });

  it("counts running probes in ConnectorApp.listActiveWork() and refuses new probes with machine_draining", async () => {
    const probesDir = probesRootDir(stateDir);
    mkdirSync(probesDir, { recursive: true });
    const scriptPath = join(probesDir, "slow-probe.mjs");
    writeFileSync(
      scriptPath,
      `await new Promise((r) => setTimeout(r, 350));\nconsole.log(JSON.stringify({ triggered: false, summary: "ok" }));\n`,
      "utf8",
    );
    chmodSync(scriptPath, 0o755);
    const digest = computeProbeApprovalDigest(stateDir, "slow-probe", "slow-probe.mjs");
    expect(digest.ok).toBe(true);
    if (!digest.ok || !digest.sha256) throw new Error("digest failed");
    store.setProbeConfig("slow-probe", {
      probeName: "slow-probe",
      script: "slow-probe.mjs",
      approvedSha256: digest.sha256,
      approvedAt: Date.now(),
    });

    const app = new ConnectorApp({
      store,
      stateDir,
      adapter: fakePiAdapter(stateDir, writeScenario(dir, "empty-probe", [])),
      WebSocketImpl: FakeWebSocket as never,
      drainPollMs: 50,
    });
    openApps.push(app);
    await app.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    ws.simulateMessage({
      t: "welcome",
      re: "h1",
      protocol: 1,
      serverTime: Date.now(),
      sessionId: "s-probe",
      acks: {},
      limits: { maxMessageBytes: 262144, batchMs: 250, batchEvents: 50 },
      features: { machineStatus: true },
    });

    // Trigger a probe -> observed in listActiveWork() while running.
    ws.simulateMessage({ t: "run_probe", id: "pr_1", probeName: "slow-probe" });
    await waitFor(
      () => app.listActiveWork().some((item) => item.kind === "probe" && item.detail.includes("slow-probe")),
      2_000,
      "running probe in listActiveWork",
    );
    await waitFor(
      () => ws.sent.map((r) => JSON.parse(r)).some((f) => f.t === "probe_result" && f.re === "pr_1" && f.ok === true),
      5_000,
      "probe_result ok",
    );
    expect(app.listActiveWork().filter((i) => i.kind === "probe")).toEqual([]);

    // Now enter drain -> new run_probe is rejected with code: "machine_draining".
    store.requestDrain({ reason: "upgrade", deadline: Date.now() + 60_000 });
    ws.simulateMessage({ t: "run_probe", id: "pr_2", probeName: "slow-probe" });
    await waitFor(
      () => ws.sent.map((r) => JSON.parse(r)).some((f) => f.t === "probe_result" && f.re === "pr_2" && f.ok === false && f.code === "machine_draining"),
      2_000,
      "probe_result machine_draining",
    );
  });
});

describe("ADR-0021 Decision 2: runDrainUpgrade 5-step sequence", () => {
  it("preflight failure leaves daemon_control untouched and never installs", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (_file, args) => {
      calls.push(args);
      return { code: 1, stdout: "", stderr: "E404 Not Found" } as ExecResult;
    };

    await expect(
      runDrainUpgrade(() => {}, {
        store,
        version: "9.9.9",
        currentVersion: "0.2.0",
        currentEntry: "/old/bin/otto.js",
        exec,
        getService: () => null,
      }),
    ).rejects.toThrow(/npm view/);

    expect(calls).toEqual([["view", `${PACKAGE_NAME}@9.9.9`, "version"]]);
    expect(store.isDraining()).toBe(false);
    expect(store.getDrainControl()).toBeNull();
  });

  it("timeout without --restart-on-timeout cancels drain and never installs", async () => {
    const npmRoot = join(dir, "npm-root");
    const calls: string[][] = [];
    const exec: Exec = async (_file, args) => {
      calls.push(args);
      if (args[0] === "view") return { code: 0, stdout: "0.3.0\n", stderr: "" };
      if (args[0] === "root") return { code: 0, stdout: `${npmRoot}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const active: ActiveWorkItem[] = [{ kind: "worker", id: "w-busy", detail: "pi (running)" }];
    let fakeNow = 10_000;

    let caught: unknown;
    try {
      await runDrainUpgrade(() => {}, {
        store,
        timeoutMs: 2_000,
        restartOnTimeout: false,
        daemonRunning: true,
        currentVersion: "0.2.0",
        currentEntry: "/old/bin/otto.js",
        exec,
        getService: () => fakeInstaller("windows", true, []),
        getLiveActiveWork: () => active,
        pollMs: 500,
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DrainTimeoutError);
    expect((caught as DrainTimeoutError).remaining).toEqual(active);
    expect(store.isDraining(fakeNow)).toBe(false); // drain cancelled on timeout!
    expect(calls.map((c) => c[0])).toEqual(["view"]); // NEVER ran npm install!
  });

  it("timeout with --restart-on-timeout proceeds to install, clears drain before restart, and restarts service", async () => {
    const npmRoot = join(dir, "npm-root");
    const trace: string[] = [];
    const exec: Exec = async (_file, args) => {
      trace.push(`npm:${args[0]}`);
      if (args[0] === "view") return { code: 0, stdout: "0.3.0\n", stderr: "" };
      if (args[0] === "root") return { code: 0, stdout: `${npmRoot}\n`, stderr: "" };
      if (args[0] === "install") {
        // Drain must STILL be active while npm install runs.
        expect(store.isDraining(fakeNow)).toBe(true);
        fakeGlobalInstall(npmRoot, "0.3.0");
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    let fakeNow = 10_000;
    const result = await runDrainUpgrade(() => {}, {
      store,
      timeoutMs: 1_000,
      restartOnTimeout: true,
      daemonRunning: true,
      currentVersion: "0.2.0",
      currentEntry: "/old/bin/otto.js",
      exec,
      getService: () => fakeInstaller("windows", true, trace),
      getLiveActiveWork: () => [{ kind: "worker", id: "w-busy", detail: "pi (running)" }],
      pollMs: 500,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      },
      onBeforeDrainRestart: () => {
        trace.push("before:restart");
      },
    });

    expect(result).toMatchObject({ from: "0.2.0", to: "0.3.0", drained: false, timedOut: true, serviceRestarted: true });
    expect(store.isDraining(fakeNow)).toBe(false);
    expect(trace).toEqual(["npm:view", "npm:root", "npm:install", "before:restart", "service:install", "service:restart"]);
  });

  it.each(["windows", "systemd", "launchd"] as const)(
    "install-after-drain ordering on %s: installs ONLY after active work hits zero, clears drain right before restart",
    async (kind) => {
      const npmRoot = join(dir, "npm-root");
      const trace: string[] = [];
      let polls = 0;
      let fakeNow = 50_000;

      const exec: Exec = async (_file, args) => {
        trace.push(`npm:${args[0]}`);
        if (args[0] === "view") return { code: 0, stdout: "0.3.0\n", stderr: "" };
        if (args[0] === "root") return { code: 0, stdout: `${npmRoot}\n`, stderr: "" };
        if (args[0] === "install") {
          expect(store.isDraining(fakeNow)).toBe(true);
          fakeGlobalInstall(npmRoot, "0.3.0");
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      };

      const installer = fakeInstaller(kind, true, trace);
      const wrappedInstaller: ServiceInstaller = {
        ...installer,
        install: async () => {
          // Review S22: Drain row MUST remain active during installer.install()/restart() so the
          // dying old daemon never broadcasts `draining: false` and spawns new work before exit!
          expect(store.isDraining(fakeNow)).toBe(true);
          await installer.install();
        },
      };

      const result = await runDrainUpgrade(() => {}, {
        store,
        timeoutMs: 10_000,
        daemonRunning: true,
        currentVersion: "0.2.0",
        currentEntry: "/old/bin/otto.js",
        exec,
        getService: () => wrappedInstaller,
        getLiveActiveWork: () => {
          polls += 1;
          if (polls <= 2) return [{ kind: "worker", id: "w-active-1", detail: "pi (running)" }];
          if (polls === 3) trace.push("worker:idle");
          return [];
        },
        pollMs: 500,
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
        },
      });

      expect(result).toMatchObject({
        from: "0.2.0",
        to: "0.3.0",
        drained: true,
        timedOut: false,
        drainedWorkers: 1,
        serviceRestarted: true,
      });
      const expectedServiceSteps = kind === "launchd" ? ["service:install"] : ["service:install", "service:restart"];
      expect(trace).toEqual(["npm:view", "worker:idle", "npm:root", "npm:install", ...expectedServiceSteps]);
    },
  );
});

describe("ADR-0021 Decision 3: Connector-local autoUpgrade gating and post-upgrade report", () => {
  it("respects off / notify / drain, same-major only, active work, and quiet hours", async () => {
    let prefetchedVersion = "0.3.0";
    let preflightCalls = 0;
    const exec: Exec = async () => {
      preflightCalls += 1;
      return { code: 0, stdout: `${prefetchedVersion}\n`, stderr: "" };
    };
    const notified: Array<{ current: string; latest: string }> = [];
    const upgrades: string[] = [];
    let active: ActiveWorkItem[] = [];
    let fakeNow = Date.UTC(2026, 5, 1, 14, 0); // 14:00 UTC (outside 23:00-08:00 quiet hours)

    const tick = (quietHours: { enabled: boolean; timeZone: string; startHour: number; endHour: number } | null) =>
      runAutoUpgradeTick({
        store,
        currentVersion: "0.2.0",
        packageName: PACKAGE_NAME,
        quietHours,
        listActiveWork: () => active,
        notifyStewardUpdate: (info) => {
          notified.push(info);
          return true;
        },
        performDrainUpgrade: async (target) => {
          upgrades.push(target);
          return { ok: true, from: "0.2.0", to: target };
        },
        exec,
        now: () => fakeNow,
      });

    // 1. mode = "off" -> never runs preflight.
    store.setAutoUpgradeMode("off");
    expect(await tick(null)).toEqual({ action: "off" });
    expect(preflightCalls).toBe(0);

    // 2. mode = "notify" -> major bump (0.2.0 -> 1.0.0) is skipped completely.
    store.setAutoUpgradeMode("notify");
    prefetchedVersion = "1.0.0";
    expect(await tick(null)).toEqual({ action: "major_skipped", latest: "1.0.0" });
    expect(notified).toEqual([]);
    expect(upgrades).toEqual([]);

    // 3. mode = "notify" -> next day, same-major newer (0.2.0 -> 0.3.0) notifies once, never upgrades.
    fakeNow += 25 * 3_600_000;
    prefetchedVersion = "0.3.0";
    expect(await tick(null)).toEqual({ action: "notified", latest: "0.3.0" });
    expect(notified).toEqual([{ current: "0.2.0", latest: "0.3.0" }]);
    expect(upgrades).toEqual([]);

    // 4. mode = "drain" with active work -> deferred (`active_work`), no repeat notify.
    store.setAutoUpgradeMode("drain");
    active = [{ kind: "worker", id: "w-1", detail: "pi (running)" }];
    expect(await tick(null)).toEqual({ action: "deferred", reason: "active_work", latest: "0.3.0" });
    expect(notified).toHaveLength(1);
    expect(upgrades).toEqual([]);

    // 5. mode = "drain", idle, but outside configured quiet hours -> deferred (`outside_quiet_hours`).
    active = [];
    const quiet = { enabled: true, timeZone: "UTC", startHour: 23, endHour: 8 };
    expect(await tick(quiet)).toEqual({ action: "deferred", reason: "outside_quiet_hours", latest: "0.3.0" });
    expect(upgrades).toEqual([]);

    // 6. Move into quiet hours (02:00 UTC) -> performs drain upgrade!
    fakeNow = Date.UTC(2026, 5, 3, 2, 0);
    expect(await tick(quiet)).toEqual({ action: "upgraded", from: "0.2.0", to: "0.3.0" });
    expect(upgrades).toEqual(["0.3.0"]);
  });

  it("resolves Windows npm-cli.js shell-free (MF-2), rejects malicious targets (SF-5), and skips drain wait when daemon is stopped (SF-4)", async () => {
    const fakeNodeDir = join(dir, "node-bin");
    const npmCli = join(fakeNodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    mkdirSync(dirname(npmCli), { recursive: true });
    writeFileSync(npmCli, "// fake npm-cli\n", "utf8");
    expect(resolveWindowsNpmCliJs({ execPath: join(fakeNodeDir, "node.exe"), env: {} })).toBe(npmCli);

    const bad = await preflightPackageVersion(`${PACKAGE_NAME}@npm:evil@1.0.0`);
    expect(bad.ok).toBe(false);

    // Seed a stale `running` SQLite worker while daemon is NOT running -> must NOT time out waiting 15m!
    store.upsertWorker({
      workerId: "w-stale-stopped",
      threadId: "t-stale",
      repoId: "/repo",
      mode: "write",
      state: "running",
      agent: "pi",
    });
    const npmRoot = join(dir, "npm-root-stopped");
    const installedArgs: string[][] = [];
    const exec: Exec = async (_file, args) => {
      installedArgs.push(args);
      if (args[0] === "view") return { code: 0, stdout: "0.3.1\n", stderr: "" };
      if (args[0] === "root") return { code: 0, stdout: `${npmRoot}\n`, stderr: "" };
      if (args[0] === "install") {
        fakeGlobalInstall(npmRoot, "0.3.1");
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const res = await runDrainUpgrade(() => {}, {
      store,
      daemonRunning: false,
      timeoutMs: 1_000,
      currentVersion: "0.2.0",
      currentEntry: "/old/bin/otto.js",
      exec,
      getService: () => null,
    });
    expect(res).toMatchObject({ from: "0.2.0", to: "0.3.1", drained: true, timedOut: false });
    // SF-5: Step 5 locked installation to exact preflight version (0.3.1), never re-resolving @latest.
    expect(installedArgs.find((a) => a[0] === "install")).toEqual(["install", "-g", `${PACKAGE_NAME}@0.3.1`]);
  });

  it("handles drainDeadline expiry vs pollDrainControl race (MF-6) and external cancel (DrainCancelledError)", async () => {
    let fakeNow = 100_000;
    const reqAt = fakeNow;
    store.requestDrain({ reason: "upgrade", deadline: reqAt + 1_000, requestedAt: reqAt });
    store.updateActiveWorkSnapshot([{ kind: "hook", id: "h1", detail: "setupHook" }], reqAt + 10);
    // Simulate daemon pollDrainControl clearing the expired row right at deadline (MF-6):
    let step = 0;
    const resTimeout = await waitForDrainZero({
      store,
      drainRequestedAt: reqAt,
      timeoutMs: 1_000,
      daemonRunning: true,
      pollMs: 500,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
        step += 1;
        if (step >= 2) store.clearDrain(); // cleared at/after deadline
      },
    });
    expect(resTimeout.cancelled).toBe(false);
    expect(resTimeout.drained).toBe(false);

    // External cancel BEFORE deadline -> returns cancelled: true (DrainCancelledError).
    fakeNow = 200_000;
    const req2 = fakeNow;
    store.requestDrain({ reason: "upgrade", deadline: req2 + 10_000, requestedAt: req2 });
    store.updateActiveWorkSnapshot([{ kind: "hook", id: "h2", detail: "setupHook" }], req2 + 10);
    const resCancel = await waitForDrainZero({
      store,
      drainRequestedAt: req2,
      timeoutMs: 10_000,
      daemonRunning: true,
      pollMs: 500,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
        store.clearDrain(); // cancelled well before deadline
      },
    });
    expect(resCancel.cancelled).toBe(true);
    expect(DrainCancelledError).toBeDefined();
  });

  it("end-to-end ConnectorApp.runAutoUpgradeCheck() uses detachedRestart, keeps bounded upgrade_installing TTL (MF-1/MF-7), and only emits upgradeReport on the upgraded version (SF-1)", async () => {
    const npmRoot = join(dir, "npm-root-auto");
    const exec: Exec = async (_file, args) => {
      if (args[0] === "view") return { code: 0, stdout: "0.3.0\n", stderr: "" };
      if (args[0] === "root") return { code: 0, stdout: `${npmRoot}\n`, stderr: "" };
      if (args[0] === "install") {
        fakeGlobalInstall(npmRoot, "0.3.0");
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    store.setAutoUpgradeMode("drain");
    const detachedCalls: string[] = [];
    const oldApp = new ConnectorApp({
      store,
      stateDir,
      adapter: fakePiAdapter(stateDir, writeScenario(dir, "empty-auto", [])),
      WebSocketImpl: FakeWebSocket as never,
      drainPollMs: 60_000,
      autoUpgrade: {
        enabled: false,
        currentVersion: "0.2.0",
        exec,
        detachedRestart: async ({ entryPath, to }) => {
          detachedCalls.push(`${to}:${entryPath}`);
          return true;
        },
      },
    });
    openApps.push(oldApp);
    await oldApp.start();
    const wsOld = FakeWebSocket.instances[0]!;
    wsOld.simulateOpen();
    // Before welcome -> deferred (`offline`), even with autoUpgrade=drain (MF-5).
    expect(await oldApp.runAutoUpgradeCheck()).toEqual({ action: "deferred", reason: "offline", latest: "0.3.0" });

    wsOld.simulateMessage({
      t: "welcome",
      re: "h1",
      protocol: 1,
      serverTime: Date.now(),
      sessionId: "s-auto-1",
      acks: {},
      limits: { maxMessageBytes: 262144, batchMs: 250, batchEvents: 50 },
      features: { machineStatus: true },
    });

    const outcome = await oldApp.runAutoUpgradeCheck();
    expect(outcome).toEqual({ action: "upgraded", from: "0.2.0", to: "0.3.0" });
    expect(detachedCalls).toHaveLength(1);
    // Bounded upgrade_installing TTL remains set while old daemon exits (MF-1/MF-7).
    const ctrlAfterInstall = store.getDrainControl();
    expect(ctrlAfterInstall?.drainReason).toBe("upgrade_installing");
    expect(ctrlAfterInstall?.drainDeadline).not.toBeNull();
    // Pending upgrade report persisted for the NEW version.
    expect(store.getPendingUpgradeReport()).toMatchObject({ from: "0.2.0", to: "0.3.0", automatic: true });

    // If OLD version (0.2.0) reconnects before dying, it MUST NOT falsely flush the 0.3.0 upgradeReport (SF-1)!
    wsOld.sent = [];
    wsOld.simulateMessage({
      t: "welcome",
      re: "h1b",
      protocol: 1,
      serverTime: Date.now(),
      sessionId: "s-old-reconnect",
      acks: {},
      limits: { maxMessageBytes: 262144, batchMs: 250, batchEvents: 50 },
      features: { machineStatus: true },
    });
    const oldReconnectFrame = wsOld.sent.map((r) => JSON.parse(r)).find((f) => f.t === "machine_status");
    expect(oldReconnectFrame?.upgradeReport).toBeUndefined();
    expect(store.getPendingUpgradeReport()).not.toBeNull();
    oldApp.stop();

    // Now the NEW version (0.3.0) boots -> clears `upgrade_installing` on startup & flushes `upgradeReport`!
    FakeWebSocket.instances = [];
    const newApp = new ConnectorApp({
      store,
      stateDir,
      adapter: fakePiAdapter(stateDir, writeScenario(dir, "empty-new", [])),
      WebSocketImpl: FakeWebSocket as never,
      drainPollMs: 60_000,
      autoUpgrade: { enabled: false, currentVersion: "0.3.0" },
    });
    openApps.push(newApp);
    await newApp.start();
    expect(store.isDraining()).toBe(false); // cleared on boot!
    const wsNew = FakeWebSocket.instances[0]!;
    wsNew.simulateOpen();
    wsNew.simulateMessage({
      t: "welcome",
      re: "h2",
      protocol: 1,
      serverTime: Date.now(),
      sessionId: "s-post-upgrade",
      acks: {},
      limits: { maxMessageBytes: 262144, batchMs: 250, batchEvents: 50 },
      features: { machineStatus: true },
    });

    const statusFrame = wsNew.sent.map((r) => JSON.parse(r)).find((f) => f.t === "machine_status");
    expect(statusFrame).toMatchObject({
      t: "machine_status",
      draining: false,
      upgradeReport: {
        from: "0.2.0",
        to: "0.3.0",
        automatic: true,
      },
    });
    expect(store.getPendingUpgradeReport()).toBeNull();
    expect(AUTO_UPGRADE_DRAIN_TIMEOUT_MS).toBe(30 * 60_000);
  });

  it("preserves drain state when runDrainUpgrade aborts or fails after package install (MF-2)", async () => {
    const npmRoot = join(dir, "npm-root-mf2");
    const controller = new AbortController();
    const trace: string[] = [];
    const exec: Exec = async (_file, args) => {
      if (args[0] === "view") return { code: 0, stdout: "0.3.0\n", stderr: "" };
      if (args[0] === "root") return { code: 0, stdout: `${npmRoot}\n`, stderr: "" };
      if (args[0] === "install") {
        fakeGlobalInstall(npmRoot, "0.3.0");
        controller.abort();
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const installer = fakeInstaller("windows", true, trace);
    const failingInstaller: ServiceInstaller = {
      ...installer,
      restart: async () => {
        throw new Error("simulated post-install restart failure");
      },
    };
    await expect(
      runDrainUpgrade(() => {}, {
        store,
        timeoutMs: 5_000,
        daemonRunning: true,
        currentVersion: "0.2.0",
        currentEntry: "/old/bin/otto.js",
        exec,
        getService: () => failingInstaller,
        getLiveActiveWork: () => [],
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow("simulated post-install restart failure");
    // Drain state MUST remain persisted until the new version boots and clears it on startup!
    expect(store.isDraining()).toBe(true);
  });
});

describe("ADR-0021 CLI smoke (built dist/cli.js)", () => {
  const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");

  it("keeps read-only config side-effect-free (SF-4), rejects unpaired drain, supports --timeout=5m, and rejects --force + --drain / bad --version", () => {
    const cliHome = tmpDir("otto-drain-cli");
    try {
      const env = { ...process.env, OTTO_HOME: cliHome };
      const run = (args: string[]) => execFileSync(process.execPath, [cliPath, ...args], { env, encoding: "utf8" });

      // Read-only `otto config auto-upgrade` does NOT create connector.sqlite on an unpaired machine (SF-4).
      expect(run(["config", "auto-upgrade"]).trim()).toBe("auto-upgrade: notify");
      expect(existsSync(join(cliHome, "connector.sqlite"))).toBe(false);

      // Unpaired `otto drain` is refused cleanly even after setting auto-upgrade mode.
      const autoOut = run(["config", "auto-upgrade", "drain"]).trim();
      expect(autoOut).toContain("auto-upgrade: drain");
      expect(autoOut).toContain("quiet hours");
      expect(() => run(["drain", "--timeout=5m"])).toThrow();

      // Seed pairing credentials -> drain / status / cancel all work seamlessly.
      const cliStore = new LocalStore(join(cliHome, "connector.sqlite"));
      try {
        cliStore.saveCredentials({
          serverUrl: "https://example.com",
          deviceId: "dev_cli_smoke",
          token: "st1.dev_cli_smoke.1.100.deadbeef",
        });
      } finally {
        cliStore.close();
      }

      const drainOut = run(["drain", "--timeout=5m"]);
      expect(drainOut).toContain("drain: active for 5m");
      expect(drainOut).toContain("active work: none");

      const statusOut = run(["status"]);
      expect(statusOut).toContain("drain:    ACTIVE (maintenance)");
      expect(statusOut).toContain("upgrade:  auto-upgrade=drain");

      expect(run(["drain", "--cancel"]).trim()).toBe("drain: cancelled");

      expect(() => run(["upgrade", "--force", "--drain"])).toThrow();
      expect(() => run(["upgrade", "--force", "--version", "npm:other@1.0.0"])).toThrow();
    } finally {
      rmSync(cliHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    }
  });
});
