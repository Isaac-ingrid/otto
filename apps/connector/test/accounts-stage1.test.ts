// ADR-0028 Stage 1 unit & contract tests: config mirroring, containment & soft removal,
// worker deletion guards, duplicate detection, isolated CODEX_HOME, readiness wait,
// tombstoned history reads, account_missing fail-closed continuations, and device-code login.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AccountError,
  addAccountSlot,
  enforceCodexFileCredentialsToml,
  mirrorManagedAccountDir,
  removeAccountSlot,
  setAccountSlotEnabled,
  summarizeAgentAccounts,
} from "../src/accounts.ts";
import { AccountLoginManager, parseCodexDeviceAuthOutput } from "../src/account-login.ts";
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

describe("ADR-0028 Stage 1: config mirroring & soft removal", () => {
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
      stateDir,
      agent: "codex",
      slot: "plus-a",
      slotDir: row.dirPath,
      sourceHome: sourceCodexHome,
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

  it("guards live/parked workers, refuses removing default or deleting --dir files, preserves sessions on soft delete, and purges with --purge-history", () => {
    const extDir = join(dir, "external-codex");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(extDir, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_ext" } }));

    addAccountSlot({ store, stateDir, agent: "codex", slot: "ext", dir: extDir, sourceHome: sourceCodexHome });
    const { row: managedRow } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    writeFileSync(join(managedRow.dirPath, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_a" } }));
    mkdirSync(join(managedRow.dirPath, "sessions"), { recursive: true });
    writeFileSync(join(managedRow.dirPath, "sessions", "rollout-1.jsonl"), '{"ok":1}\n');
    writeFileSync(join(managedRow.dirPath, "history.jsonl"), '{"h":1}\n');

    expect(() => removeAccountSlot({ store, stateDir, agent: "codex", slot: "default" })).toThrowError(/cannot remove system 'default'/i);

    store.upsertWorker({
      workerId: "w-parked",
      threadId: "t1",
      repoId: "r1",
      agent: "codex",
      account: "plus-a",
      mode: "write",
      state: "idle",
      lastOutcome: "error:rate_limited",
    });
    expect(() => setAccountSlotEnabled({ store, agent: "codex", slot: "plus-a", enabled: false })).toThrowError(/rate-limit-parked/);
    expect(() => removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a" })).toThrowError(/rate-limit-parked/);

    const soft = removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", force: true });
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

    removeAccountSlot({ store, stateDir, agent: "codex", slot: "ext" });
    expect(existsSync(join(extDir, "auth.json"))).toBe(true);

    const revived = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    expect(revived.row.removed).toBe(false);
    expect(revived.row.needsSignIn).toBe(true);
    store.setWorkerState("w-parked", "idle", "reported");
    removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", purgeHistory: true });
    expect(existsSync(revived.row.dirPath)).toBe(false);
  });

  it("rejects containment escapes when dirPath was tampered outside managed accounts root", () => {
    const outsideDir = join(dir, "outside-victim");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "keep.txt"), "keep");
    store.upsertAccountRow({
      agent: "codex",
      slot: "tampered",
      dirPath: outsideDir,
      managed: true,
      enabled: true,
      removed: false,
      needsSignIn: false,
      priority: 100,
      authMode: null,
      identityHash: null,
    });
    expect(() => removeAccountSlot({ store, stateDir, agent: "codex", slot: "tampered" })).toThrowError(AccountError);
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
    const fakeCodex = [process.execPath, join(import.meta.dirname, "fake-codex.mjs")];

    writeFileSync(cfgPath, JSON.stringify({ chunked: true, code: "CODE-1111", accountId: "acct_plus_a" }));
    const mgr = new AccountLoginManager({
      store,
      stateDir,
      codexCommand: () => fakeCodex,
      env: { FAKE_CODEX_DEVICE_AUTH: cfgPath },
      defaultHomeFor: () => sourceCodexHome,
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
      store,
      stateDir,
      codexCommand: () => fakeCodex,
      env: { FAKE_CODEX_DEVICE_AUTH: cfgPath },
      defaultHomeFor: () => sourceCodexHome,
      timeoutMs: 250,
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
    const repo = await makeGitRepo(dir);
    store.addRepo({ repoId: repo, name: "repo-slot", path: repo, capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null } });
    const { row: slotRow } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    store.updateAccountAuthState("codex", "plus-a", { needsSignIn: false, authMode: "chatgpt", identityHash: "h_a" });

    const promptLog = join(dir, "codex-slot.log");
    const scenarioPath = join(dir, "codex-slot-scenario.json");
    writeFileSync(
      scenarioPath,
      JSON.stringify({
        runs: [[
          { emit: { type: "item.completed", item: { id: "m1", type: "agent_message", text: "slot plus-a reply" } } },
          { emit: { type: "item.completed", item: { id: "r1", type: "mcp_tool_call", server: "otto", tool: "report", status: "completed", arguments: { status: "done", summary: "ran in plus-a" } } } },
        ]],
      }),
    );

    const eventLog = new EventLog(store.database);
    const events: Array<Record<string, unknown>> = [];
    const manager = new WorkerManager({
      store,
      stateDir,
      adapters: [
        fakePiAdapter(stateDir, writeScenario(dir, "pi-empty", [])),
        new CodexAdapter({
          stateDir,
          command: [process.execPath, join(import.meta.dirname, "fake-codex.mjs")],
          env: { FAKE_CODEX_SCRIPT: scenarioPath, FAKE_CODEX_LOG: promptLog, CODEX_HOME: sourceCodexHome },
          initTimeoutMs: 10_000,
        }),
      ],
      emit: (workerId, fields) => {
        const stored = eventLog.append(workerId, fields);
        events.push(JSON.parse(stored.payload));
      },
    });

    setTimeout(() => {
      writeFileSync(join(slotRow.dirPath, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_plus_a" } }));
    }, 120);

    try {
      await manager.handleCommand("cmd-slot-1", "start_worker", {
        workerId: "w-slot-1",
        threadId: "t-slot",
        repoId: repo,
        mode: "readonly",
        prompt: "Check isolated home",
        agent: "codex",
        account: "plus-a",
      });
      await waitFor(() => events.some((e) => e.workerId === "w-slot-1" && e.type === "settled"), 15_000, "w-slot-1 settle");

      expect(store.getWorker("w-slot-1")?.account).toBe("plus-a");
      const logged = JSON.parse(readFileSync(promptLog, "utf8").trim().split("\n")[0]!) as { codexHome: string };
      expect(logged.codexHome).toBe(slotRow.dirPath);
      expect(existsSync(join(sourceCodexHome, "sessions"))).toBe(false);

      removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a" });

      const hist = await manager.history("w-slot-1", undefined, 64_000);
      expect(JSON.stringify(hist.entries)).toContain("slot plus-a reply");

      await expect(
        manager.handleCommand("cmd-slot-send", "send", {
          workerId: "w-slot-1",
          text: "Try continuing after slot removal",
          intent: "auto",
        }),
      ).rejects.toMatchObject({ code: "account_missing" });

      expect(store.getWorker("w-slot-1")).toMatchObject({ state: "broken", lastOutcome: "account_missing" });
      const failSettle = events.find((e) => e.workerId === "w-slot-1" && e.type === "settled" && e.code === "account_missing");
      expect(failSettle).toMatchObject({ outcome: "error", errorClass: "auth", code: "account_missing" });
      expect(readFileSync(promptLog, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      await manager.stopProcess("w-slot-1").catch(() => undefined);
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

  it("preserves source shared dirs behind junctions on purgeHistory removal and resets needsSignIn when switching external -> managed", () => {
    mkdirSync(join(sourceCodexHome, "skills", "demo-skill"), { recursive: true });
    writeFileSync(join(sourceCodexHome, "skills", "demo-skill", "SKILL.md"), "source-intact");

    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "junc-slot", sourceHome: sourceCodexHome });
    expect(existsSync(join(row.dirPath, "skills", "demo-skill", "SKILL.md"))).toBe(true);

    removeAccountSlot({ store, stateDir, agent: "codex", slot: "junc-slot", purgeHistory: true });
    expect(existsSync(row.dirPath)).toBe(false);
    // Critical Windows/POSIX invariant: removing a managed slot containing a junction/symlink must NEVER delete source files.
    expect(readFileSync(join(sourceCodexHome, "skills", "demo-skill", "SKILL.md"), "utf8")).toBe("source-intact");

    // Switching an external `--dir` slot back to managed must force `needsSignIn = true`.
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
      store,
      stateDir,
      codexCommand: () => [process.execPath, join(import.meta.dirname, "fake-codex.mjs")],
      env: { FAKE_CODEX_DEVICE_AUTH: hangCfg },
      defaultHomeFor: () => sourceCodexHome,
      onSettled: (s) => settledEvents.push(s),
    });

    const { challenge } = await mgr.startCodexDeviceLogin("race-slot");
    expect(challenge.userCode).toBe("RACE-1234");
    expect(mgr.isLoginActive("codex", "race-slot")).toBe(true);

    // Simulate connector-app `remove`: cancel & await active login with removed+silent, then remove slot.
    await mgr.cancelAndWait("codex", "race-slot", { removed: true, silent: true });
    removeAccountSlot({ store, stateDir, agent: "codex", slot: "race-slot" });

    expect(mgr.isLoginActive("codex", "race-slot")).toBe(false);
    expect(existsSync(authPath)).toBe(false);
    expect(store.getAccountRow("codex", "race-slot")?.removed).toBe(true);
    expect(settledEvents).toHaveLength(0);

    // Early `login_start` failure (unallowlisted URL) must also stay silent and not emit phantom `account_status`.
    const badCfg = join(dir, "bad-url.json");
    writeFileSync(badCfg, JSON.stringify({ url: "https://evil.example/device", code: "EVIL-1234" }));
    const { row: r2 } = addAccountSlot({ store, stateDir, agent: "codex", slot: "bad-url-slot", sourceHome: sourceCodexHome });
    expect(r2.slot).toBe("bad-url-slot");
    const badMgr = new AccountLoginManager({
      store,
      stateDir,
      codexCommand: () => [process.execPath, join(import.meta.dirname, "fake-codex.mjs")],
      env: { FAKE_CODEX_DEVICE_AUTH: badCfg },
      defaultHomeFor: () => sourceCodexHome,
      onSettled: (s) => settledEvents.push(s),
    });
    await expect(badMgr.startCodexDeviceLogin("bad-url-slot")).rejects.toMatchObject({ code: "device_auth_parse_failed" });
    expect(settledEvents).toHaveLength(0);
  });

  it("adopts the parked worker's dirty worktree on cold handoff (`handoffFromWorkerId`) and unlocks old slot removal without --force", async () => {
    const repo = await makeGitRepo(dir);
    store.addRepo({ repoId: repo, name: "handoff-repo", path: repo, capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null } });

    const { row: slotA } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", sourceHome: sourceCodexHome });
    writeFileSync(join(slotA.dirPath, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_ho_a" } }));
    store.updateAccountAuthState("codex", "plus-a", { needsSignIn: false });

    const { row: slotB } = addAccountSlot({ store, stateDir, agent: "codex", slot: "plus-b", sourceHome: sourceCodexHome });
    writeFileSync(join(slotB.dirPath, "auth.json"), JSON.stringify({ tokens: { account_id: "acct_ho_b" } }));
    store.updateAccountAuthState("codex", "plus-b", { needsSignIn: false });

    const scenarioPath = join(dir, "codex-handoff.json");
    writeFileSync(
      scenarioPath,
      JSON.stringify({
        runs: [
          [{ type: "report", status: "done", summary: "first run before limit" }],
          [{ type: "report", status: "done", summary: "handoff completed in adopted worktree" }],
        ],
      }),
    );

    const eventLog = new EventLog(store.database);
    const events: Array<Record<string, unknown>> = [];
    const manager = new WorkerManager({
      store,
      stateDir,
      adapters: [
        fakePiAdapter(stateDir, writeScenario(dir, "pi-empty-ho", [])),
        new CodexAdapter({
          stateDir,
          command: [process.execPath, join(import.meta.dirname, "fake-codex.mjs")],
          env: { FAKE_CODEX_SCRIPT: scenarioPath, CODEX_HOME: sourceCodexHome },
          initTimeoutMs: 10_000,
        }),
      ],
      emit: (workerId, fields) => {
        const stored = eventLog.append(workerId, fields);
        events.push(JSON.parse(stored.payload));
      },
    });

    try {
      await manager.handleCommand("cmd-ho-1", "start_worker", {
        workerId: "w-ho-1",
        threadId: "t-ho",
        repoId: repo,
        mode: "write",
        prompt: "Start work on plus-a",
        agent: "codex",
        account: "plus-a",
      });
      await waitFor(() => events.some((e) => e.workerId === "w-ho-1" && e.type === "settled"), 15_000, "w-ho-1 settle");

      const firstWorktree = store.getWorker("w-ho-1")?.worktree;
      expect(firstWorktree).toBeTruthy();
      writeFileSync(join(firstWorktree!, "wip-uncommitted.txt"), "keep-me-across-handoff\n");
      // Simulate rate-limit park on `plus-a`: removing `plus-a` without --force is blocked while parked.
      store.setWorkerState("w-ho-1", "idle", "error:rate_limited");
      expect(() => removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a" })).toThrow(/slot_in_use|rate-limit-parked/);

      // Cold handoff onto `plus-b` carrying `handoffFromWorkerId` must adopt the EXACT worktree with WIP intact.
      await manager.handleCommand("cmd-ho-2", "start_worker", {
        workerId: "w-ho-2",
        threadId: "t-ho",
        repoId: repo,
        mode: "write",
        prompt: "Continue in adopted worktree",
        agent: "codex",
        account: "plus-b",
        handoffFromWorkerId: "w-ho-1",
      });
      await waitFor(() => events.some((e) => e.workerId === "w-ho-2" && e.type === "settled"), 15_000, "w-ho-2 settle");

      expect(store.getWorker("w-ho-2")?.worktree).toBe(firstWorktree);
      expect(readFileSync(join(firstWorktree!, "wip-uncommitted.txt"), "utf8")).toBe("keep-me-across-handoff\n");
      expect(store.getWorker("w-ho-1")).toMatchObject({ state: "idle", lastOutcome: "superseded:account_handoff", worktree: null });

      // Old slot `plus-a` is now cleanly removable WITHOUT `--force`.
      const removed = removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a" });
      expect(removed.tombstoned.removed).toBe(true);
    } finally {
      await manager.stopProcess("w-ho-1").catch(() => undefined);
      await manager.stopProcess("w-ho-2").catch(() => undefined);
    }
  });
});
