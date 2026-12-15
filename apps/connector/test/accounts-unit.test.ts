// ADR-0028 Stage 1 unit tests: config mirroring, genuine racy-clean stat caching,
// containment & tombstone-first async removal, priority bounds, login engine & rollback.
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccountError,
  addAccountSlot,
  assertAccountSlotRemovable,
  enforceCodexFileCredentialsToml,
  findDuplicateAccountSlot,
  inspectAccountCredentials,
  invalidateAccountDirCaches,
  mirrorManagedAccountDir,
  removeAccountSlot,
  setAccountSlotEnabled,
  summarizeAgentAccounts,
} from "../src/accounts.ts";
import { AccountLoginManager, parseCodexDeviceAuthOutput } from "../src/account-login.ts";
import { ConnectorApp } from "../src/connector-app.ts";
import { LocalStore } from "../src/store.ts";
import { fakePiAdapter, tmpDir, writeScenario } from "./helpers.ts";

let dir: string;
let stateDir: string;
let sourceCodexHome: string;
let sourceClaudeHome: string;
let store: LocalStore;

const fakeCodexCmd = () => [process.execPath, join(import.meta.dirname, "fake-codex.mjs")];

beforeEach(() => {
  dir = tmpDir("otto-accounts-unit");
  stateDir = join(dir, "state");
  sourceCodexHome = join(dir, "home-codex");
  sourceClaudeHome = join(dir, "home-claude");
  mkdirSync(sourceCodexHome, { recursive: true });
  mkdirSync(sourceClaudeHome, { recursive: true });
  store = new LocalStore(join(stateDir, "connector.sqlite"));
});

afterEach(() => {
  vi.useRealTimers();
  store?.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

describe("ADR-0028 Stage 1: config mirroring, racy-clean caching & soft removal", () => {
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

  it("enforces genuine racy-clean caching: never caches within 2s window, caches after 2s, and honors noCache + invalidation", () => {
    const baseMs = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(baseMs);

    // 1. In-window write must NOT poison the cache for later reads even on same-length overwrite with unchanged mtime.
    const srcCfg = join(sourceCodexHome, "config.toml");
    writeFileSync(srcCfg, 'model = "gpt-5.3"\n');
    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "racy-slot", sourceHome: sourceCodexHome });
    const dstCfg = join(row.dirPath, "config.toml");
    expect(readFileSync(dstCfg, "utf8")).toContain('model = "gpt-5.3"');
    const srcStBefore = statSync(srcCfg);
    const dstStBefore = statSync(dstCfg);

    // Same-length overwrite inside the same timestamp tick (racy-clean scenario).
    writeFileSync(srcCfg, 'model = "gpt-5.4"\n');
    utimesSync(srcCfg, srcStBefore.atime, srcStBefore.mtime);
    utimesSync(dstCfg, dstStBefore.atime, dstStBefore.mtime);

    // Advance past 2s window: because the in-window read was NOT cached, this must observe "gpt-5.4".
    vi.setSystemTime(baseMs + 5_000);
    mirrorManagedAccountDir({ stateDir, agent: "codex", slot: "racy-slot", slotDir: row.dirPath, sourceHome: sourceCodexHome });
    expect(readFileSync(dstCfg, "utf8")).toContain('model = "gpt-5.4"');

    // 2. Post-2s repeat mirrors hit the cache (zero rewrites) and preserve dst mtime.
    const oldTime = new Date(baseMs - 10_000);
    utimesSync(srcCfg, oldTime, oldTime);
    utimesSync(dstCfg, oldTime, oldTime);
    // First call after backdate populates cache (bytes equal -> 0 disk writes).
    mirrorManagedAccountDir({ stateDir, agent: "codex", slot: "racy-slot", slotDir: row.dirPath, sourceHome: sourceCodexHome });
    const dstMtimeAfterPopulate = statSync(dstCfg).mtimeMs;
    expect(Math.abs(dstMtimeAfterPopulate - oldTime.getTime())).toBeLessThan(100);
    // Second call hits cache directly with zero rewrite.
    mirrorManagedAccountDir({ stateDir, agent: "codex", slot: "racy-slot", slotDir: row.dirPath, sourceHome: sourceCodexHome });
    expect(statSync(dstCfg).mtimeMs).toBe(dstMtimeAfterPopulate);

    // Claude CLAUDE.md import file must NOT be rewritten on repeat mirrors when content is unchanged.
    const srcClaudeMd = join(sourceClaudeHome, "CLAUDE.md");
    writeFileSync(srcClaudeMd, "# Global\n");
    const claude = addAccountSlot({ store, stateDir, agent: "claude-code", slot: "claude-cache", sourceHome: sourceClaudeHome });
    const dstClaudeMd = join(claude.row.dirPath, "CLAUDE.md");
    utimesSync(srcClaudeMd, oldTime, oldTime);
    utimesSync(dstClaudeMd, oldTime, oldTime);
    mirrorManagedAccountDir({ stateDir, agent: "claude-code", slot: "claude-cache", slotDir: claude.row.dirPath, sourceHome: sourceClaudeHome });
    expect(Math.abs(statSync(dstClaudeMd).mtimeMs - oldTime.getTime())).toBeLessThan(100);

    // 3. Credential inspection: in-window write must NOT stick stale after 2s, and findDuplicateAccountSlot uses noCache.
    const authPath = join(row.dirPath, "auth.json");
    vi.setSystemTime(Date.now());
    writeFileSync(authPath, JSON.stringify({ tokens: { account_id: "acct_0001" } }));
    const authSt = statSync(authPath);
    const inWindowRead = inspectAccountCredentials("codex", row.dirPath);
    expect(inWindowRead.authStatus).toBe("ready");
    // Same-length overwrite keeping identical mtime.
    writeFileSync(authPath, JSON.stringify({ tokens: { account_id: "acct_0002" } }));
    utimesSync(authPath, authSt.atime, authSt.mtime);
    vi.setSystemTime(Date.now() + 5_000);
    const afterWindowRead = inspectAccountCredentials("codex", row.dirPath);
    expect(afterWindowRead.identityHash).not.toBe(inWindowRead.identityHash);

    // Duplicate detection bypasses cache even if a previously cached default dir was overwritten.
    const defAuthPath = join(sourceCodexHome, "auth.json");
    writeFileSync(defAuthPath, JSON.stringify({ tokens: { account_id: "acct_0009" } }));
    utimesSync(defAuthPath, oldTime, oldTime);
    inspectAccountCredentials("codex", sourceCodexHome);
    writeFileSync(defAuthPath, JSON.stringify({ tokens: { account_id: "acct_0002" } }));
    utimesSync(defAuthPath, oldTime, oldTime);
    expect(findDuplicateAccountSlot({
      store, agent: "codex", slot: "racy-slot", identityHash: afterWindowRead.identityHash, defaultHomeDir: sourceCodexHome,
    })).toBe("default");

    // Explicit cache invalidation clears cached entries cleanly.
    invalidateAccountDirCaches(row.dirPath);
    expect(inspectAccountCredentials("codex", row.dirPath, { noCache: true }).identityHash).toBe(afterWindowRead.identityHash);
  });

  it("short-circuits needsSignIn slots in summarizeAgentAccounts and validates priority bounds on enable/disable", () => {
    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "pending-slot", sourceHome: sourceCodexHome });
    const authPath = join(row.dirPath, "auth.json");
    writeFileSync(authPath, JSON.stringify({ tokens: { account_id: "acct_uncommitted" } }));

    const wire = summarizeAgentAccounts({
      store,
      installedAgents: [{ kind: "codex", authStatus: "ready" }],
      defaultHomeFor: () => sourceCodexHome,
    });
    const pending = wire.find((s) => s.slot === "pending-slot");
    expect(pending).toMatchObject({ needsSignIn: true, authStatus: "unauthenticated" });
    expect(store.getAccountRow("codex", "pending-slot")?.identityHash).toBeNull();

    // S10: out-of-range priority must be rejected on both named and default slots (protects HelloMessageSchema).
    expect(() => setAccountSlotEnabled({ store, agent: "codex", slot: "pending-slot", enabled: true, priority: 20_000 })).toThrowError(AccountError);
    expect(() => setAccountSlotEnabled({ store, agent: "codex", slot: "default", enabled: true, priority: -5_000 })).toThrowError(AccountError);
    expect(setAccountSlotEnabled({ store, agent: "codex", slot: "pending-slot", enabled: true, priority: 250 }).priority).toBe(250);
  });

  it("guards live/parked workers via partial index, tombstones before async cleanup, refuses removing default or external files, and purges with --purge-history", async () => {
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

    // Tombstone happens synchronously BEFORE async disk removal yields (zero TOCTOU launch window).
    const softPromise = removeAccountSlot({ store, stateDir, agent: "codex", slot: "plus-a", force: true });
    expect(store.getAccountRow("codex", "plus-a")).toMatchObject({ removed: true, enabled: false, needsSignIn: true, identityHash: null });
    const soft = await softPromise;
    expect(soft.historyPreserved).toBe(true);
    expect(existsSync(join(managedRow.dirPath, "auth.json"))).toBe(false);
    expect(existsSync(join(managedRow.dirPath, "config.toml"))).toBe(false);
    expect(existsSync(join(managedRow.dirPath, "sessions", "rollout-1.jsonl"))).toBe(true);
    expect(existsSync(join(managedRow.dirPath, "history.jsonl"))).toBe(true);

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

  it("rejects containment escapes before tombstoning, preserves junctions on purgeHistory, and resets needsSignIn on external->managed switch", async () => {
    const outsideDir = join(dir, "outside-victim");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "keep.txt"), "keep");
    store.upsertAccountRow({
      agent: "codex", slot: "tampered", dirPath: outsideDir, managed: true, enabled: true,
      removed: false, needsSignIn: false, priority: 100, authMode: null, identityHash: null,
    });
    expect(() => assertAccountSlotRemovable({ store, stateDir, agent: "codex", slot: "tampered" })).toThrowError(AccountError);
    await expect(removeAccountSlot({ store, stateDir, agent: "codex", slot: "tampered" })).rejects.toThrowError(AccountError);
    expect(existsSync(join(outsideDir, "keep.txt"))).toBe(true);
    expect(store.getAccountRow("codex", "tampered")?.removed).toBe(false);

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
});

describe("ADR-0028 Stage 1: device-code login engine, rollback & M1/S14 guards", () => {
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

  it("M1/S14: preserves working auth.json when remove is rejected after login cancel, and survives store.close() during active login", async () => {
    const { row } = addAccountSlot({ store, stateDir, agent: "codex", slot: "relogin-slot", sourceHome: sourceCodexHome });
    const authPath = join(row.dirPath, "auth.json");
    const workingBytes = JSON.stringify({ tokens: { account_id: "acct_working_keep" } });
    writeFileSync(authPath, workingBytes);
    store.updateAccountAuthState("codex", "relogin-slot", { needsSignIn: false });

    const hangCfg = join(dir, "hang-relogin.json");
    writeFileSync(hangCfg, JSON.stringify({ hangMs: 20_000, code: "SAFE-1234" }));
    const prevEnv = process.env.FAKE_CODEX_DEVICE_AUTH;
    process.env.FAKE_CODEX_DEVICE_AUTH = hangCfg;
    const app = new ConnectorApp({
      store,
      stateDir,
      adapters: [fakePiAdapter(stateDir, writeScenario(dir, "pi-empty-m1", []))],
      codexCommand: fakeCodexCmd(),
    });
    try {
      const started = await (app as unknown as { executeAccountOp: (op: unknown) => Promise<{ ok: boolean; code?: string }> }).executeAccountOp({
        action: "login_start", agent: "codex", slot: "relogin-slot",
      });
      expect(started.ok).toBe(true);
      // Simulate a worker attaching on this slot during cancelAndWait so the post-await remove is rejected.
      const origCancelAndWait = app.loginManager.cancelAndWait.bind(app.loginManager);
      app.loginManager.cancelAndWait = async (a, s, opts) => {
        const res = await origCancelAndWait(a, s, opts);
        store.upsertWorker({
          workerId: "w-race-attach", threadId: "t-race", repoId: "r1", agent: "codex", account: "relogin-slot",
          mode: "write", state: "running",
        });
        return res;
      };
      const removed = await (app as unknown as { executeAccountOp: (op: unknown) => Promise<{ ok: boolean; code?: string }> }).executeAccountOp({
        action: "remove", agent: "codex", slot: "relogin-slot", force: false,
      });
      expect(removed).toMatchObject({ ok: false, code: "slot_in_use" });
      // Working slot's auth.json MUST survive untouched and slot stays live.
      expect(readFileSync(authPath, "utf8")).toBe(workingBytes);
      expect(store.getAccountRow("codex", "relogin-slot")?.removed).toBe(false);
    } finally {
      app.stop();
      if (prevEnv === undefined) delete process.env.FAKE_CODEX_DEVICE_AUTH;
      else process.env.FAKE_CODEX_DEVICE_AUTH = prevEnv;
    }

    // S14: closing store immediately after stopAll() must not throw ERR_INVALID_STATE in finalize().
    const { row: shutdownRow } = addAccountSlot({ store, stateDir, agent: "codex", slot: "shutdown-slot", sourceHome: sourceCodexHome });
    expect(shutdownRow.slot).toBe("shutdown-slot");
    const mgr = new AccountLoginManager({
      store, stateDir, codexCommand: fakeCodexCmd, env: { FAKE_CODEX_DEVICE_AUTH: hangCfg }, defaultHomeFor: () => sourceCodexHome,
    });
    const { completion } = await mgr.startCodexDeviceLogin("shutdown-slot");
    mgr.stopAll();
    store.close();
    const outcome = await completion;
    expect(outcome.status).toBe("cancelled");
  });
});
