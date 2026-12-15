// ADR-0028 Stage 1 unit & contract tests: config mirroring, skip-rewrite cache, containment &
// async soft removal, indexed worker guards, duplicate detection, isolated CODEX_HOME, backoff
// readiness wait, tombstoned history reads, account_missing fail-closed continuations, and login.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AccountError,
  addAccountSlot,
  enforceCodexFileCredentialsToml,
  inspectAccountCredentials,
  mirrorManagedAccountDir,
  removeAccountSlot,
  setAccountSlotEnabled,
  summarizeAgentAccounts,
} from "../src/accounts.ts";
import { AccountLoginManager, parseCodexDeviceAuthOutput } from "../src/account-login.ts";
import type { AgentAdapter, RawAdapterEvent } from "../src/agent.ts";
import { CodexAdapter } from "../src/codex-adapter.ts";
import { EventLog } from "../src/events.ts";
import { LocalStore } from "../src/store.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import { fakePiAdapter, makeGitRepo, tmpDir, waitFor, writeScenario } from "./helpers.ts";

let dir: string;
let stateDir: string;
let sourceCodexHome: string;
let sourceClaudeHome: string;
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
  sourceClaudeHome = join(dir, "home-claude");
  mkdirSync(sourceCodexHome, { recursive: true });
  mkdirSync(sourceClaudeHome, { recursive: true });
  store = new LocalStore(join(stateDir, "connector.sqlite"));
});

afterEach(() => {
  store?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

describe("ADR-0028 Stage 1: config mirroring, caching & soft removal", () => {
  it("enforces file credential store, links shared dirs (win32 junction), keeps mirror on empty source, and never copies auth/sessions", () => {
    writeFileSync(
      join(sourceCodexHome, "config.toml"),
      'cli_auth_credentials_store = "keyring"\nmodel = "gpt-5.4"\n\n[mcp_servers.demo]\ncommand = "node"\n',
    );
    writeFileSync(join(sourceCodexHome, "AGENTS.md"), "# User instructions\n");
    writeFileSync(join(sourceCodexHome, "auth.json"), JSON.stringify({ tokens: { account_id: "default_acct" } }));
    writeFileSync(join(sourceCodexHome, "history.jsonl"), '{"h":1}\n');
    mkdirSync(join(sourceCodexHome, "sessions", "2026"), { recursive: true });
    mkdirSync(join(sourceCodexHome, "skills", "demo-skill"), { recursive: true });
    writeFileSync(join(sourceCodexHome, "skills", "demo-skill", "SKILL.md"), "demo");

    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    expect(row.needsSignIn).toBe(true);
    expect(row.priority).toBe(100);

    const mirroredToml = readFileSync(join(row.dirPath, "config.toml"), "utf8");
    expect(mirroredToml).toContain('cli_auth_credentials_store = "file"');
    expect(mirroredToml).not.toContain('"keyring"');
    expect(mirroredToml).toContain('model = "gpt-5.4"');
    expect(existsSync(join(row.dirPath, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(row.dirPath, "skills", "demo-skill", "SKILL.md"))).toBe(true);
    expect(lstatSync(join(row.dirPath, "skills")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(row.dirPath, "auth.json"))).toBe(false);
    expect(existsSync(join(row.dirPath, "history.jsonl"))).toBe(false);
    expect(existsSync(join(row.dirPath, "sessions"))).toBe(false);

    writeFileSync(join(sourceCodexHome, "config.toml"), "   \n");
    const warnings: string[] = [];
    mirrorManagedAccountDir({
      stateDir, agent: "codex", slot: "plus-a", slotDir: row.dirPath, sourceHome: sourceCodexHome,
      warn: (w) => warnings.push(w),
    });
    expect(warnings.length).toBe(1);
    expect(readFileSync(join(row.dirPath, "config.toml"), "utf8")).toContain('model = "gpt-5.4"');

    writeFileSync(join(sourceClaudeHome, "settings.json"), JSON.stringify({ theme: "dark" }));
    writeFileSync(join(sourceClaudeHome, "CLAUDE.md"), "# Global Claude\n");
    writeFileSync(join(sourceClaudeHome, ".credentials.json"), JSON.stringify({ accessToken: "secret" }));
    const claudeAdded = addAccountSlot({ store, stateDir, agent: "claude-code", slot: "work", sourceHome: sourceClaudeHome });
    expect(existsSync(join(claudeAdded.row.dirPath, "settings.json"))).toBe(true);
    expect(readFileSync(join(claudeAdded.row.dirPath, "CLAUDE.md"), "utf8")).toMatch(/^@/);
    expect(existsSync(join(claudeAdded.row.dirPath, ".credentials.json"))).toBe(false);
    expect(enforceCodexFileCredentialsToml("[features]\nfast = true\n")).toMatch(
      /^cli_auth_credentials_store = "file"\n\[features\]/,
    );
  });

  it("skips rewriting unchanged mirror files (racy-clean cache + byte equality) while reflecting fast updates", () => {
    const srcCfg = join(sourceCodexHome, "config.toml");
    writeFileSync(srcCfg, 'model = "gpt-5.4"\n');
    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "cache-slot", sourceHome: sourceCodexHome });
    const dstCfg = join(row.dirPath, "config.toml");

    // Backdate mtimes past the 2s racy-clean window so stat cache hits with zero rewrites.
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(srcCfg, oldTime, oldTime);
    utimesSync(dstCfg, oldTime, oldTime);
    mirrorManagedAccountDir({ stateDir, agent: "codex", slot: "cache-slot", slotDir: row.dirPath, sourceHome: sourceCodexHome });
    const afterCachedHit = statSync(dstCfg);
    expect(Math.abs(afterCachedHit.mtimeMs - oldTime.getTime())).toBeLessThan(100);

    // Same-millisecond source modification bypasses racy-clean cache and updates mirror immediately.
    writeFileSync(srcCfg, 'model = "o3"\n');
    mirrorManagedAccountDir({ stateDir, agent: "codex", slot: "cache-slot", slotDir: row.dirPath, sourceHome: sourceCodexHome });
    expect(readFileSync(dstCfg, "utf8")).toContain('model = "o3"');

    // Claude CLAUDE.md import file must NOT be rewritten on repeat mirrors when content is unchanged.
    const srcClaudeMd = join(sourceClaudeHome, "CLAUDE.md");
    writeFileSync(srcClaudeMd, "# Global\n");
    const claude = addAccountSlot({ store, stateDir, agent: "claude-code", slot: "claude-cache", sourceHome: sourceClaudeHome });
    const dstClaudeMd = join(claude.row.dirPath, "CLAUDE.md");
    utimesSync(srcClaudeMd, oldTime, oldTime);
    utimesSync(dstClaudeMd, oldTime, oldTime);
    mirrorManagedAccountDir({ stateDir, agent: "claude-code", slot: "claude-cache", slotDir: claude.row.dirPath, sourceHome: sourceClaudeHome });
    expect(Math.abs(statSync(dstClaudeMd).mtimeMs - oldTime.getTime())).toBeLessThan(100);
  });

  it("short-circuits needsSignIn slots in summarizeAgentAccounts and honors noCache bypass in inspectAccountCredentials", () => {
    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "pending-slot", sourceHome: sourceCodexHome });
    const authPath = join(row.dirPath, "auth.json");
    writeFileSync(authPath, JSON.stringify({ tokens: { account_id: "acct_uncommitted" } }));

    // Pending slot (needsSignIn=true) must NOT inspect auth.json or populate identityHash.
    const wire = summarizeAgentAccounts({
      store,
      installedAgents: [{ kind: "codex", authStatus: "ready" }],
      defaultHomeFor: () => sourceCodexHome,
    });
    const pending = wire.find((s) => s.slot === "pending-slot");
    expect(pending).toMatchObject({ needsSignIn: true, authStatus: "unauthenticated" });
    expect(store.getAccountRow("codex", "pending-slot")?.identityHash).toBeNull();

    // Direct inspection caches past 2s and bypasses cache with noCache=true.
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(authPath, oldTime, oldTime);
    const first = inspectAccountCredentials("codex", row.dirPath);
    expect(first.authStatus).toBe("ready");
    writeFileSync(authPath, JSON.stringify({ tokens: { account_id: "acct_updated" } }));
    const fresh = inspectAccountCredentials("codex", row.dirPath, { noCache: true });
    expect(fresh.identityHash).not.toBe(first.identityHash);
  });

  it("guards live/parked workers via partial index, refuses removing default or deleting --dir files, preserves sessions on async soft delete, and purges with --purge-history", async () => {
    const extDir = join(dir, "external-codex");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(extDir, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_ext" } }));

    addAccountSlot({ store, stateDir, agent: "codex", slot: "ext", dir: extDir, sourceHome: sourceCodexHome });
    const { row: managedRow } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    writeFileSync(join(managedRow.dirPath, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_a" } }));
    mkdirSync(join(managedRow.dirPath, "sessions"), { recursive: true });
    writeFileSync(join(managedRow.dirPath, "sessions", "rollout-1.jsonl"), '{"ok":1}\n');
    writeFileSync(join(managedRow.dirPath, "history.jsonl"), '{"h":1}\n');

    await expect(removeAccountSlot({ store, stateDir, agent: "codex", slot: "default" })).rejects.toThrowError(/cannot remove system 'default'/i);

    store.upsertWorker({
      workerId: "w-idle-ok", threadId: "t0", repoId: "r1", agent: "codex", account: "plus-a",
      mode: "write", state: "idle", lastOutcome: "reported",
    });
    store.upsertWorker({
      workerId: "w-parked", threadId: "t1", repoId: "r1", agent: "codex", account: "plus-a",
      mode: "write", state: "idle", lastOutcome: "error:rate_limited",
    });
    store.upsertWorker({
      workerId: "w-def-live", threadId: "t2", repoId: "r1", agent: "codex", account: null,
      mode: "write", state: "running",
    });
    expect(store.listLiveOrParkedWorkerIdsOnSlot("codex", "plus-a")).toEqual(["w-parked"]);
    expect(store.listLiveOrParkedWorkerIdsOnSlot("codex", "default")).toEqual(["w-def-live"]);

    expect(() => setAccountSlotEnabled({ store, agent: "codex", slot: "plus-a", enabled: false })).toThrowError(/rate-limit-parked/);
    await expect(removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a" })).rejects.toThrowError(/rate-limit-parked/);

    const soft = await removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", force: true });
    expect(soft.historyPreserved).toBe(true);
    expect(existsSync(join(managedRow.dirPath, "auth.json"))).toBe(false);
    expect(existsSync(join(managedRow.dirPath, "config.toml"))).toBe(false);
    expect(existsSync(join(managedRow.dirPath, "sessions", "rollout-1.jsonl"))).toBe(true);
    expect(existsSync(join(managedRow.dirPath, "history.jsonl"))).toBe(true);
    expect(store.getAccountRow("codex", "plus-a")).toMatchObject({ removed: true, enabled: false, dirPath: managedRow.dirPath });

    const wire = summarizeAgentAccounts({
      store,
      installedAgents: [{ kind: "codex", authStatus: "ready" }],
      defaultHomeFor: () => sourceCodexHome,
    });
    expect(wire.map((s) => s.slot)).toEqual(["default", "ext"]);
    expect(JSON.stringify(wire)).not.toContain("acct_ext");
    expect(JSON.stringify(wire)).not.toContain(extDir);

    await removeAccountSlot({ store, stateDir, agent: "codex", slot: "ext" });
    expect(existsSync(join(extDir, "auth.json"))).toBe(true);

    const revived = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    expect(revived.row.removed).toBe(false);
    expect(revived.row.needsSignIn).toBe(true);
    store.setWorkerState("w-parked", "idle", "reported");
    await removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", purgeHistory: true });
    expect(existsSync(revived.row.dirPath)).toBe(false);
  });

  it("rejects containment escapes when dirPath was tampered outside managed accounts root", async () => {
    const outsideDir = join(dir, "outside-victim");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "keep.txt"), "keep");
    store.upsertAccountRow({
      agent: "codex", slot: "tampered", dirPath: outsideDir, managed: true, enabled: true,
      removed: false, needsSignIn: false, priority: 100, authMode: null, identityHash: null,
    });
    await expect(removeAccountSlot({ store, stateDir, agent: "codex", slot: "tampered" })).rejects.toThrowError(AccountError);
    expect(existsSync(join(outsideDir, "keep.txt"))).toBe(true);
  });
});

describe("ADR-0028 Stage 1: device-code login engine, snapshot rollback & duplicate detection", () => {
  it("parses ANSI-wrapped chunked device-auth output only after trailing whitespace and allowlisted hosts", () => {
    expect(parseCodexDeviceAuthOutput("\x1b[32mOpen https://auth.openai.com/codex/device\x1b[0m\nEnter this one-time code\n  WXYZ-9876")).toBeNull();
    expect(parseCodexDeviceAuthOutput("\x1b[32mOpen https://auth.openai.com/codex/device\x1b[0m\nEnter this one-time code\n  WXYZ-9876\n")).toEqual({
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "WXYZ-9876",
    });
    const badHostUrl = ["https", "://", "untrusted-host.invalid/device"].join("");
    expect(parseCodexDeviceAuthOutput(`Open ${badHostUrl}\nEnter this one-time code\n  WXYZ-9876\n`)).toBeNull();
  });

  it("completes chunked login, enforces per-slot mutex, blocks duplicate default subscription, and rolls back auth.json on cancel/timeout", async () => {
    writeFileSync(join(sourceCodexHome, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_default" } }));
    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    const cfgPath = join(dir, "device-auth.json");

    writeFileSync(cfgPath, JSON.stringify({ chunked: true, code: "CODE-1111", accountId: "acct_plus_a" }));
    const mgr = new AccountLoginManager({
      store, stateDir, codexCommand: fakeCodexCmd, env: { FAKE_CODEX_DEVICE_AUTH: cfgPath }, defaultHomeFor: () => sourceCodexHome,
    });
    const first = await mgr.startCodexDeviceLogin("plus-a");
    expect(first.challenge.userCode).toBe("CODE-1111");
    expect((await first.completion).status).toBe("completed");
    expect(store.getAccountRow("codex", "plus-a")?.needsSignIn).toBe(false);
    const savedAuthBytes = readFileSync(join(row.dirPath, "auth.json"), "utf8");

    writeFileSync(cfgPath, JSON.stringify({ code: "CODE-2222", hangMs: 10_000, accountId: "acct_other" }));
    const second = await mgr.startCodexDeviceLogin("plus-a");
    await expect(mgr.startCodexDeviceLogin("plus-a")).rejects.toMatchObject({ code: "login_already_active" });
    writeFileSync(join(row.dirPath, "auth.json"), '{"partial":true}');
    expect(mgr.cancel("codex", "plus-a", second.challenge.loginId)).toBe(true);
    expect((await second.completion).status).toBe("cancelled");
    expect(readFileSync(join(row.dirPath, "auth.json"), "utf8")).toBe(savedAuthBytes);

    const fastTimeoutMgr = new AccountLoginManager({
      store, stateDir, codexCommand: fakeCodexCmd, env: { FAKE_CODEX_DEVICE_AUTH: cfgPath },
      defaultHomeFor: () => sourceCodexHome, timeoutMs: 250,
    });
    const third = await fastTimeoutMgr.startCodexDeviceLogin("plus-a");
    const timedOutDone = await third.completion;
    expect(timedOutDone.status).toBe("timed_out");
    expect(timedOutDone.message).toContain("device code authorization for Codex");
    expect(readFileSync(join(row.dirPath, "auth.json"), "utf8")).toBe(savedAuthBytes);

    const { row: dupRow } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-dup", sourceHome: sourceCodexHome });
    writeFileSync(cfgPath, JSON.stringify({ code: "CODE-3333", accountId: "acct_default" }));
    const fourth = await mgr.startCodexDeviceLogin("plus-dup");
    expect(await fourth.completion).toMatchObject({ status: "failed", code: "duplicate_account" });
    expect(existsSync(join(dupRow.dirPath, "auth.json"))).toBe(false);
    expect(store.getAccountRow("codex", "plus-dup")?.needsSignIn).toBe(true);
  });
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

  it("includes account on hot-resume & stall-respawn resumed events and preserves fail-closed account_missing on deliverHotPrompt", async () => {
    const repo = await makeGitRepo(dir);
    store.addRepo({ repoId: repo, name: "repo-resume", path: repo, capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null } });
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
      // Stall respawn strike 1 must emit resumed with account='plus-a'.
      await waitFor(() => events.some((e) => e.type === "resumed" && e.reason === "stall"), 5_000, "stall respawn");
      expect(events.find((e) => e.type === "resumed" && e.reason === "stall")).toMatchObject({ account: "plus-a" });

      // Settle to idle-hot, then hot-resume must emit resumed with account='plus-a'.
      for (const fn of listeners) fn({ type: "settled", workerId: "w-hot-1", outcome: "reported", report: { status: "done", summary: "ok" } });
      await waitFor(() => store.getWorker("w-hot-1")?.state === "idle", 5_000, "idle-hot");
      await manager.handleCommand("cmd-hot-resume", "resume", { workerId: "w-hot-1", reason: "manual" });
      expect(events.find((e) => e.type === "resumed" && e.reason === "manual")).toMatchObject({ account: "plus-a" });

      // Back to idle-hot, disable slot with force -> deliverHotPrompt (skipMirror:true) must still fail closed with account_missing.
      for (const fn of listeners) fn({ type: "settled", workerId: "w-hot-1", outcome: "reported", report: { status: "done", summary: "ok2" } });
      await waitFor(() => store.getWorker("w-hot-1")?.state === "idle", 5_000, "idle-hot-2");
      setAccountSlotEnabled({ store, agent: "codex", slot: "plus-a", enabled: false, force: true });
      await expect(
        manager.handleCommand("cmd-hot-send", "send", { workerId: "w-hot-1", text: "Should fail closed", intent: "auto" }),
      ).rejects.toMatchObject({ code: "account_missing" });
      expect(store.getWorker("w-hot-1")).toMatchObject({ state: "broken", lastOutcome: "account_missing" });
    } finally {
      manager.stop();
    }
  });

  it("supports `otto account` CLI add/list/disable/enable/remove end-to-end", () => {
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

    expect(runCli(["account", "disable", "codex", "plus-b"])).toContain("disabled");
    expect(runCli(["account", "enable", "codex", "plus-b"])).toContain("enabled");
    expect(runCli(["account", "remove", "codex", "plus-b"])).toContain("removed");
  });

  it("preserves source shared dirs behind junctions on purgeHistory removal and resets needsSignIn when switching external -> managed", async () => {
    mkdirSync(join(sourceCodexHome, "skills", "demo-skill"), { recursive: true });
    writeFileSync(join(sourceCodexHome, "skills", "demo-skill", "SKILL.md"), "source-intact");

    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "junc-slot", sourceHome: sourceCodexHome });
    expect(existsSync(join(row.dirPath, "skills", "demo-skill", "SKILL.md"))).toBe(true);

    await removeAccountSlot({ store, stateDir, agent: "codex", slot: "junc-slot", purgeHistory: true });
    expect(existsSync(row.dirPath)).toBe(false);
    expect(readFileSync(join(sourceCodexHome, "skills", "demo-skill", "SKILL.md"), "utf8")).toBe("source-intact");

    const extDir = join(dir, "ext-codex-home");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(extDir, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_ext_switch" } }));
    const extAdded = addAccountSlot({ store, stateDir, agent: "codex", slot: "switch-slot", dir: extDir, sourceHome: sourceCodexHome });
    expect(extAdded.row.managed).toBe(false);
    expect(extAdded.row.needsSignIn).toBe(false);

    const managedSwitched = addAccountSlot({ store, stateDir, agent: "codex", slot: "switch-slot", sourceHome: sourceCodexHome });
    expect(managedSwitched.row.managed).toBe(true);
    expect(managedSwitched.row.needsSignIn).toBe(true);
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
