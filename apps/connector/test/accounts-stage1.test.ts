// ADR-0028 Stage 1 integration tests: WorkerManager × CodexAdapter slot isolation,
// hot-prompt config re-mirroring, cold handoff worktree adoption, and `otto account` CLI.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addAccountSlot,
  removeAccountSlot,
  setAccountSlotEnabled,
} from "../src/accounts.ts";
import { AccountLoginManager } from "../src/account-login.ts";
import type { AgentAdapter, RawAdapterEvent } from "../src/agent.ts";
import { CodexAdapter } from "../src/codex-adapter.ts";
import { EventLog } from "../src/events.ts";
import { LocalStore } from "../src/store.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import { fakePiAdapter, makeGitRepo, tmpDir, waitFor, writeScenario } from "./helpers.ts";

let dir: string;
let stateDir: string;
let sourceCodexHome: string;
let store: LocalStore;

const fakeCodexCmd = () => [process.execPath, join(import.meta.dirname, "fake-codex.mjs")];

async function createCodexHarness(opts: {
  repoName: string;
  scenario: unknown;
  promptLog?: string;
  watchdog?: ConstructorParameters<typeof WorkerManager>[0]["watchdog"];
}) {
  const repo = await makeGitRepo(dir);
  store.addRepo({ repoId: repo, name: opts.repoName, path: repo, capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null } });
  const scenarioPath = join(dir, `${opts.repoName}-scenario.json`);
  writeFileSync(scenarioPath, JSON.stringify(opts.scenario));
  const eventLog = new EventLog(store.database);
  const events: Array<Record<string, unknown>> = [];
  const manager = new WorkerManager({
    store,
    stateDir,
    adapters: [
      fakePiAdapter(stateDir, writeScenario(dir, `pi-empty-${opts.repoName}`, [])),
      new CodexAdapter({
        stateDir,
        command: fakeCodexCmd(),
        env: {
          FAKE_CODEX_SCRIPT: scenarioPath,
          ...(opts.promptLog ? { FAKE_CODEX_LOG: opts.promptLog } : {}),
          CODEX_HOME: sourceCodexHome,
        },
        initTimeoutMs: 10_000,
      }),
    ],
    ...(opts.watchdog ? { watchdog: opts.watchdog } : {}),
    emit: (workerId, fields) => {
      const stored = eventLog.append(workerId, fields);
      events.push(JSON.parse(stored.payload));
    },
  });
  return { repo, manager, events };
}

beforeEach(() => {
  dir = tmpDir("otto-accounts-stage1");
  stateDir = join(dir, "state");
  sourceCodexHome = join(dir, "home-codex");
  mkdirSync(sourceCodexHome, { recursive: true });
  store = new LocalStore(join(stateDir, "connector.sqlite"));
});

afterEach(() => {
  store?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

describe("ADR-0028 Stage 1: WorkerManager × CodexAdapter slot isolation, history & fail-closed continuations", () => {
  it("isolates CODEX_HOME, waits <=1.5s for mid-write auth.json, preserves history after soft-remove, and fails closed with account_missing", async () => {
    const { row: slotRow } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    store.updateAccountAuthState("codex", "plus-a", { needsSignIn: false, authMode: "chatgpt", identityHash: "h_a" });

    const promptLog = join(dir, "codex-slot.log");
    const { repo, manager, events } = await createCodexHarness({
      repoName: "repo-slot",
      promptLog,
      scenario: {
        runs: [[
          { emit: { type: "item.completed", item: { id: "m1", type: "agent_message", text: "slot plus-a reply" } } },
          { emit: { type: "item.completed", item: { id: "r1", type: "mcp_tool_call", server: "otto", tool: "report", status: "completed", arguments: { status: "done", summary: "ran in plus-a" } } } },
        ]],
      },
    });

    setTimeout(() => {
      writeFileSync(join(slotRow.dirPath, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_plus_a" } }));
    }, 120);

    try {
      await manager.handleCommand("cmd-slot-1", "start_worker", {
        workerId: "w-slot-1", threadId: "t-slot", repoId: repo, mode: "readonly",
        prompt: "Check isolated home", agent: "codex", account: "plus-a",
      });
      await waitFor(() => events.some((e) => e.workerId === "w-slot-1" && e.type === "settled"), 15_000, "w-slot-1 settle");

      expect(store.getWorker("w-slot-1")?.account).toBe("plus-a");
      const logged = JSON.parse(readFileSync(promptLog, "utf8").trim().split("\n")[0]!) as { codexHome: string };
      expect(logged.codexHome).toBe(slotRow.dirPath);
      expect(existsSync(join(sourceCodexHome, "sessions"))).toBe(false);

      await removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a" });

      const hist = await manager.history("w-slot-1", undefined, 64_000);
      expect(JSON.stringify(hist.entries)).toContain("slot plus-a reply");

      await expect(
        manager.handleCommand("cmd-slot-send", "send", { workerId: "w-slot-1", text: "Try continuing after slot removal", intent: "auto" }),
      ).rejects.toMatchObject({ code: "account_missing" });

      expect(store.getWorker("w-slot-1")).toMatchObject({ state: "broken", lastOutcome: "account_missing" });
      const failSettle = events.find((e) => e.workerId === "w-slot-1" && e.type === "settled" && e.code === "account_missing");
      expect(failSettle).toMatchObject({ outcome: "error", errorClass: "auth", code: "account_missing" });
      expect(readFileSync(promptLog, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      await manager.stopProcess("w-slot-1").catch(() => undefined);
    }
  });

  it("includes account on hot-resume & stall-respawn resumed events, refreshes config mirror on deliverHotPrompt (M3), and fails closed when disabled", async () => {
    const repo = await makeGitRepo(dir);
    store.addRepo({ repoId: repo, name: "repo-resume", path: repo, capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null } });
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = sourceCodexHome;
    writeFileSync(join(sourceCodexHome, "config.toml"), 'model = "gpt-5.3"\n');
    const { row: slotRow } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    writeFileSync(join(slotRow.dirPath, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_resume_a" } }));
    store.updateAccountAuthState("codex", "plus-a", { needsSignIn: false });

    const listeners: Array<(e: RawAdapterEvent) => void> = [];
    const live = new Set<string>();
    const hotAdapter: AgentAdapter = {
      kind: "codex",
      capabilities: { steer: true, followUp: true, interrupt: true, resume: true, history: false, images: false, structuredReport: true, readonly: true },
      on: (_ev, fn) => { listeners.push(fn); },
      start: async (spec) => { live.add(spec.workerId); return { workerId: spec.workerId, sessionId: "sess-hot-1", cwd: spec.cwd }; },
      send: async () => ({}),
      interrupt: async () => ({ returned: [] }),
      resume: async () => {},
      stopProcess: async (id) => { live.delete(id); },
      isRunning: (id) => live.has(id),
      workerActivity: () => [...live].map((workerId) => ({ workerId, pid: process.pid, lastOutputAt: 0 })),
    };

    const events: Array<Record<string, unknown>> = [];
    const manager = new WorkerManager({
      store, stateDir, adapters: [hotAdapter],
      watchdog: { stallMs: 10, tickMs: 10, cpuSampleGapMs: 10, sampleTreeCpu: async () => ({ totalCpuMs: 0, members: ["1@1"] }) },
      emit: (_workerId, fields) => { events.push(fields); },
    });

    try {
      await manager.handleCommand("cmd-hot-start", "start_worker", {
        workerId: "w-hot-1", threadId: "t-hot", repoId: repo, mode: "readonly", prompt: "Start hot", agent: "codex", account: "plus-a",
      });
      await waitFor(() => events.some((e) => e.type === "resumed" && e.reason === "stall"), 5_000, "stall respawn");
      expect(events.find((e) => e.type === "resumed" && e.reason === "stall")).toMatchObject({ account: "plus-a" });

      for (const fn of listeners) fn({ type: "settled", workerId: "w-hot-1", outcome: "reported", report: { status: "done", summary: "ok" } });
      await waitFor(() => store.getWorker("w-hot-1")?.state === "idle", 5_000, "idle-hot");
      await manager.handleCommand("cmd-hot-resume", "resume", { workerId: "w-hot-1", reason: "manual" });
      expect(events.find((e) => e.type === "resumed" && e.reason === "manual")).toMatchObject({ account: "plus-a" });

      // M3: idle-hot prompt must refresh mirrored config.toml before codex/claude-code relaunches a fresh turn process.
      for (const fn of listeners) fn({ type: "settled", workerId: "w-hot-1", outcome: "reported", report: { status: "done", summary: "ok2" } });
      await waitFor(() => store.getWorker("w-hot-1")?.state === "idle", 5_000, "idle-hot-2");
      writeFileSync(join(sourceCodexHome, "config.toml"), 'model = "o3-hot-updated"\n');
      await manager.handleCommand("cmd-hot-mirror", "send", { workerId: "w-hot-1", text: "Prompt after config update", intent: "auto" });
      expect(readFileSync(join(slotRow.dirPath, "config.toml"), "utf8")).toContain('model = "o3-hot-updated"');

      // Disable slot with force -> next deliverHotPrompt must fail closed with account_missing.
      for (const fn of listeners) fn({ type: "settled", workerId: "w-hot-1", outcome: "reported", report: { status: "done", summary: "ok3" } });
      await waitFor(() => store.getWorker("w-hot-1")?.state === "idle", 5_000, "idle-hot-3");
      setAccountSlotEnabled({ store, agent: "codex", slot: "plus-a", enabled: false, force: true });
      await expect(
        manager.handleCommand("cmd-hot-send", "send", { workerId: "w-hot-1", text: "Should fail closed", intent: "auto" }),
      ).rejects.toMatchObject({ code: "account_missing" });
      expect(store.getWorker("w-hot-1")).toMatchObject({ state: "broken", lastOutcome: "account_missing" });
    } finally {
      manager.stop();
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  it("supports `otto account` CLI add/list/disable/enable/remove and rejects out-of-range --priority end-to-end", () => {
    const cliHome = join(dir, "cli-otto-home");
    const cliPath = join(import.meta.dirname, "..", "dist", "cli.js");
    const runCli = (args: string[]) =>
      execFileSync(process.execPath, [cliPath, ...args], {
        env: { ...process.env, OTTO_HOME: cliHome, CODEX_HOME: sourceCodexHome },
        encoding: "utf8",
      });

    const addedOut = runCli(["account", "add", "codex", "plus-b", "--priority", "50"]);
    expect(addedOut).toContain("codex:plus-b");
    expect(addedOut).toContain("automatically spread across ready slots");

    const listOut = runCli(["account", "list", "codex"]);
    expect(listOut).toContain("codex:default");
    expect(listOut).toContain("codex:plus-b");
    expect(listOut).toContain("priority=50");

    expect(() => runCli(["account", "enable", "codex", "plus-b", "--priority", "20000"])).toThrow();
    expect(runCli(["account", "disable", "codex", "plus-b"])).toContain("disabled");
    expect(runCli(["account", "enable", "codex", "plus-b"])).toContain("enabled");
    expect(runCli(["account", "remove", "codex", "plus-b"])).toContain("removed");
  });

  it("cancels an active device-code login before removal without resurrecting deleted auth.json or emitting phantom settlements", async () => {
    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "race-slot", sourceHome: sourceCodexHome });
    const authPath = join(row.dirPath, "auth.json");
    writeFileSync(authPath, JSON.stringify({ tokens: { account_id: "acct_old_secret" } }));
    store.updateAccountAuthState("codex", "race-slot", { needsSignIn: false });

    const hangCfg = join(dir, "hang-device.json");
    writeFileSync(hangCfg, JSON.stringify({ hangMs: 20_000, code: "RACE-1234" }));
    const settledEvents: unknown[] = [];
    const mgr = new AccountLoginManager({
      store, stateDir, codexCommand: fakeCodexCmd, env: { FAKE_CODEX_DEVICE_AUTH: hangCfg },
      defaultHomeFor: () => sourceCodexHome, onSettled: (s) => settledEvents.push(s),
    });

    const { challenge } = await mgr.startCodexDeviceLogin("race-slot");
    expect(challenge.userCode).toBe("RACE-1234");
    expect(mgr.isLoginActive("codex", "race-slot")).toBe(true);

    await mgr.cancelAndWait("codex", "race-slot", { removed: true, silent: true });
    await removeAccountSlot({ store, stateDir, agent: "codex", slot: "race-slot" });

    expect(mgr.isLoginActive("codex", "race-slot")).toBe(false);
    expect(existsSync(authPath)).toBe(false);
    expect(store.getAccountRow("codex", "race-slot")?.removed).toBe(true);
    expect(settledEvents).toHaveLength(0);

    const badCfg = join(dir, "bad-url.json");
    writeFileSync(badCfg, JSON.stringify({ url: "https://evil.example/device", code: "EVIL-1234" }));
    const { row: r2 } = addAccountSlot({ store, stateDir, agent: "codex", slot: "bad-url-slot", sourceHome: sourceCodexHome });
    expect(r2.slot).toBe("bad-url-slot");
    const badMgr = new AccountLoginManager({
      store, stateDir, codexCommand: fakeCodexCmd, env: { FAKE_CODEX_DEVICE_AUTH: badCfg },
      defaultHomeFor: () => sourceCodexHome, onSettled: (s) => settledEvents.push(s),
    });
    await expect(badMgr.startCodexDeviceLogin("bad-url-slot")).rejects.toMatchObject({ code: "device_auth_parse_failed" });
    expect(settledEvents).toHaveLength(0);
  });

  it("adopts the parked worker's dirty worktree on cold handoff (`handoffFromWorkerId`) and unlocks old slot removal without --force", async () => {
    const { row: slotA } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    writeFileSync(join(slotA.dirPath, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_ho_a" } }));
    store.updateAccountAuthState("codex", "plus-a", { needsSignIn: false });

    const { row: slotB } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-b", sourceHome: sourceCodexHome });
    writeFileSync(join(slotB.dirPath, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_ho_b" } }));
    store.updateAccountAuthState("codex", "plus-b", { needsSignIn: false });

    const { repo, manager, events } = await createCodexHarness({
      repoName: "handoff-repo",
      scenario: {
        runs: [
          [{ type: "report", status: "done", summary: "first run before limit" }],
          [{ type: "report", status: "done", summary: "handoff completed in adopted worktree" }],
        ],
      },
    });

    try {
      await manager.handleCommand("cmd-ho-1", "start_worker", {
        workerId: "w-ho-1", threadId: "t-ho", repoId: repo, mode: "write",
        prompt: "Start work on plus-a", agent: "codex", account: "plus-a",
      });
      await waitFor(() => events.some((e) => e.workerId === "w-ho-1" && e.type === "settled"), 15_000, "w-ho-1 settle");

      const firstWorktree = store.getWorker("w-ho-1")?.worktree;
      expect(firstWorktree).toBeTruthy();
      writeFileSync(join(firstWorktree!, "wip-uncommitted.txt"), "keep-me-across-handoff\n");
      store.setWorkerState("w-ho-1", "idle", "error:rate_limited");
      await expect(removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a" })).rejects.toThrow(/slot_in_use|rate-limit-parked/);

      await manager.handleCommand("cmd-ho-2", "start_worker", {
        workerId: "w-ho-2", threadId: "t-ho", repoId: repo, mode: "write",
        prompt: "Continue in adopted worktree", agent: "codex", account: "plus-b", handoffFromWorkerId: "w-ho-1",
      });
      await waitFor(() => events.some((e) => e.workerId === "w-ho-2" && e.type === "settled"), 15_000, "w-ho-2 settle");

      expect(store.getWorker("w-ho-2")?.worktree).toBe(firstWorktree);
      expect(readFileSync(join(firstWorktree!, "wip-uncommitted.txt"), "utf8")).toBe("keep-me-across-handoff\n");
      expect(store.getWorker("w-ho-1")).toMatchObject({ state: "idle", lastOutcome: "superseded:account_handoff", worktree: null });

      const removed = await removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a" });
      expect(removed.tombstoned.removed).toBe(true);
    } finally {
      await manager.stopProcess("w-ho-1").catch(() => undefined);
      await manager.stopProcess("w-ho-2").catch(() => undefined);
    }
  });
});
