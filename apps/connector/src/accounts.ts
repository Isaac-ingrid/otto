// Local Agent Account Slots CRUD, history-preserving soft removal, worker deletion guards,
// fail-closed slot resolution, and wire summary projection (ADR-0028 Stage 1).
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  ACCOUNT_V1_AGENTS,
  isValidConcreteAccountSlot,
  isValidNamedAccountSlot,
  type AccountV1Agent,
  type AgentAccountSummary,
} from "@isaac2ingrid/protocol";
import type { AgentAuthStatus } from "./agent.ts";
import {
  AccountError,
  defaultAgentHomeDir,
  enforceCodexFileCredentialsToml,
  inspectAccountCredentials,
  isSupportedAccountAgent,
  managedAccountsRoot,
  managedAccountSlotDir,
  mirrorManagedAccountDir,
  waitForAccountCredentialReady,
  type CredentialInspection,
} from "./accounts-mirror.ts";
import type { AgentAccountRow, LocalStore, WorkerRow } from "./store.ts";

export {
  AccountError,
  defaultAgentHomeDir,
  enforceCodexFileCredentialsToml,
  inspectAccountCredentials,
  isSupportedAccountAgent,
  managedAccountsRoot,
  managedAccountSlotDir,
  mirrorManagedAccountDir,
  waitForAccountCredentialReady,
  type CredentialInspection,
};

export function findDuplicateAccountSlot(options: {
  store: LocalStore;
  agent: string;
  slot: string;
  identityHash: string | null;
  defaultHomeDir?: string;
}): string | null {
  const { store, agent, slot, identityHash } = options;
  if (!identityHash) return null;
  const rows = store.listAccountRows(agent, { includeRemoved: false });
  let checkedDefault = false;
  for (const row of rows) {
    if (row.slot === "default") checkedDefault = true;
    if (row.slot === slot) continue;
    const liveHash = inspectAccountCredentials(agent, row.dirPath).identityHash ?? row.identityHash;
    if (liveHash && liveHash === identityHash) return row.slot;
  }
  if (slot !== "default" && !checkedDefault) {
    const defHash = inspectAccountCredentials(agent, options.defaultHomeDir ?? defaultAgentHomeDir(agent)).identityHash;
    if (defHash && defHash === identityHash) return "default";
  }
  return null;
}

const LIVE_OR_PARKED_STATES = new Set(["starting", "running", "recovering", "queued", "lost"]);
const PRESERVED_HISTORY_ENTRIES: ReadonlySet<string> = new Set([
  "sessions",
  "archived_sessions",
  "history.jsonl",
  "projects",
]);

export function listLiveOrParkedWorkersOnSlot(store: LocalStore, agent: string, slot: string): WorkerRow[] {
  const target = !slot || slot === "default" ? "default" : slot;
  return store.listWorkers().filter((w) => {
    if ((w.agent ?? "pi") !== agent) return false;
    const wSlot = w.account && w.account !== "default" ? w.account : "default";
    if (wSlot !== target) return false;
    return LIVE_OR_PARKED_STATES.has(w.state) || (w.state === "idle" && w.lastOutcome === "error:rate_limited");
  });
}

function removePathWithWinRetry(targetPath: string, retries = 5): void {
  const transient = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(targetPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (attempt >= retries || !transient.has(code)) throw err;
      const waitUntil = Date.now() + 25 * (attempt + 1);
      while (Date.now() < waitUntil) { /* bounded spin for Windows transient handles */ }
    }
  }
}

function verifyManagedSlotContainment(stateDir: string, agent: string, slot: string, dirPath: string): string {
  const expectedParent = managedAccountsRoot(stateDir, agent);
  mkdirSync(expectedParent, { recursive: true, mode: 0o700 });
  const parentReal = realpathSync(expectedParent);
  if (lstatSync(dirPath).isSymbolicLink()) {
    throw new AccountError("unsafe_path", `Refusing to delete symlinked account slot directory '${dirPath}'`);
  }
  const targetReal = realpathSync(dirPath);
  if (dirname(targetReal) !== parentReal || basename(targetReal) !== slot) {
    throw new AccountError("unsafe_path", `Refusing to delete '${dirPath}' outside managed root '${parentReal}'`);
  }
  return targetReal;
}

export function addAccountSlot(options: {
  store: LocalStore;
  stateDir: string;
  agent: string;
  slot: string;
  dir?: string;
  priority?: number;
  sourceHome?: string;
  platform?: NodeJS.Platform;
  warn?: (msg: string) => void;
}): { row: AgentAccountRow; created: boolean; warnings: string[] } {
  if (!isSupportedAccountAgent(options.agent)) {
    throw new AccountError("unsupported", `Agent '${options.agent}' does not support named account slots in V1 (supported: codex, claude-code)`);
  }
  const slot = options.slot.trim();
  if (slot === "default" || slot === "auto" || !isValidNamedAccountSlot(slot)) {
    throw new AccountError("invalid_slot", `Invalid slot name '${options.slot}' ('default' and 'auto' are reserved)`);
  }
  const priority = options.priority ?? 100;
  if (!Number.isInteger(priority) || priority < -1000 || priority > 10000) {
    throw new AccountError("invalid_slot", "Priority must be an integer between -1000 and 10000");
  }
  const existing = options.store.getAccountRow(options.agent, slot);
  const isNewOrRevived = !existing || existing.removed;
  const managed = options.dir === undefined;
  const dirPath = managed ? managedAccountSlotDir(options.stateDir, options.agent, slot) : resolve(options.dir!);
  let warnings: string[] = [];

  if (managed) {
    warnings = mirrorManagedAccountDir({
      stateDir: options.stateDir,
      agent: options.agent,
      slot,
      slotDir: dirPath,
      sourceHome: options.sourceHome,
      platform: options.platform,
      warn: options.warn,
    }).warnings;
  } else if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
    throw new AccountError("unsafe_path", `External account directory '${dirPath}' does not exist or is not a directory`);
  }

  const cred = inspectAccountCredentials(options.agent, dirPath);
  if (cred.identityHash) {
    const dup = findDuplicateAccountSlot({ store: options.store, agent: options.agent, slot, identityHash: cred.identityHash, defaultHomeDir: options.sourceHome });
    if (dup) throw new AccountError("duplicate_account", `Credentials in '${slot}' match the subscription already bound to slot '${dup}'`);
  }
  const pathOrModeChanged = Boolean(existing && (existing.dirPath !== dirPath || existing.managed !== managed));
  const needsSignIn = managed ? (isNewOrRevived || pathOrModeChanged ? true : existing.needsSignIn) : cred.authStatus !== "ready";
  const row = options.store.upsertAccountRow({
    agent: options.agent,
    slot,
    dirPath,
    managed,
    enabled: true,
    removed: false,
    needsSignIn,
    priority,
    authMode: needsSignIn ? null : cred.authMode,
    identityHash: needsSignIn ? null : cred.identityHash,
  });
  return { row, created: isNewOrRevived, warnings };
}

export function setAccountSlotEnabled(options: {
  store: LocalStore;
  agent: string;
  slot: string;
  enabled: boolean;
  priority?: number;
  force?: boolean;
  defaultHomeDir?: string;
}): AgentAccountRow {
  if (!isSupportedAccountAgent(options.agent)) throw new AccountError("unsupported", `Agent '${options.agent}' does not support account slots in V1`);
  const slot = options.slot.trim();
  if (!isValidConcreteAccountSlot(slot)) throw new AccountError("invalid_slot", `Invalid slot name '${options.slot}'`);
  if (!options.enabled && !options.force) {
    const active = listLiveOrParkedWorkersOnSlot(options.store, options.agent, slot);
    if (active.length > 0) {
      throw new AccountError("slot_in_use", `Slot '${options.agent}:${slot}' has active or rate-limit-parked worker(s) (${active.map((w) => w.workerId).join(", ")}); pass --force to disable anyway`);
    }
  }
  const existing = options.store.getAccountRow(options.agent, slot);
  if (slot === "default") {
    const defDir = options.defaultHomeDir ?? defaultAgentHomeDir(options.agent);
    const cred = inspectAccountCredentials(options.agent, defDir);
    return options.store.upsertAccountRow({
      agent: options.agent,
      slot: "default",
      dirPath: defDir,
      managed: false,
      enabled: options.enabled,
      removed: false,
      needsSignIn: false,
      priority: options.priority ?? existing?.priority ?? 0,
      authMode: cred.authMode,
      identityHash: cred.identityHash,
    });
  }
  if (!existing || existing.removed) throw new AccountError("not_found", `Account slot '${options.agent}:${slot}' does not exist`);
  options.store.updateAccountAuthState(options.agent, slot, {
    enabled: options.enabled,
    ...(options.priority !== undefined ? { priority: options.priority } : {}),
  });
  return options.store.getAccountRow(options.agent, slot)!;
}

/** Pre-flight validation for slot removal (run before cancelling in-flight logins or touching disk). */
export function assertAccountSlotRemovable(options: {
  store: LocalStore;
  agent: string;
  slot: string;
  force?: boolean;
}): { slot: string; existing: AgentAccountRow } {
  if (!isSupportedAccountAgent(options.agent)) throw new AccountError("unsupported", `Agent '${options.agent}' does not support account slots in V1`);
  const slot = options.slot.trim();
  if (slot === "default") {
    throw new AccountError("cannot_remove_default", `Cannot remove system 'default' slot; run 'otto account disable ${options.agent} default' instead`);
  }
  if (!isValidNamedAccountSlot(slot)) throw new AccountError("invalid_slot", `Invalid slot name '${options.slot}'`);
  const existing = options.store.getAccountRow(options.agent, slot);
  if (!existing || existing.removed) throw new AccountError("not_found", `Account slot '${options.agent}:${slot}' does not exist`);
  if (!options.force) {
    const active = listLiveOrParkedWorkersOnSlot(options.store, options.agent, slot);
    if (active.length > 0) {
      throw new AccountError("slot_in_use", `Slot '${options.agent}:${slot}' has active or rate-limit-parked worker(s) (${active.map((w) => w.workerId).join(", ")}); pass --force to remove anyway`);
    }
  }
  return { slot, existing };
}

export function removeAccountSlot(options: {
  store: LocalStore;
  stateDir: string;
  agent: string;
  slot: string;
  purgeHistory?: boolean;
  force?: boolean;
}): { tombstoned: AgentAccountRow; diskCleaned: boolean; historyPreserved: boolean } {
  const { slot, existing } = assertAccountSlotRemovable(options);
  let diskCleaned = false;
  let historyPreserved = false;
  if (existing.managed && existsSync(existing.dirPath)) {
    const safeReal = verifyManagedSlotContainment(options.stateDir, options.agent, slot, existing.dirPath);
    if (options.purgeHistory) {
      removePathWithWinRetry(safeReal);
      diskCleaned = true;
    } else {
      for (const entry of readdirSync(safeReal)) {
        if (PRESERVED_HISTORY_ENTRIES.has(entry)) { historyPreserved = true; continue; }
        removePathWithWinRetry(join(safeReal, entry));
      }
      diskCleaned = true;
    }
  }
  options.store.updateAccountAuthState(options.agent, slot, {
    enabled: false,
    removed: true,
    needsSignIn: true,
    authMode: null,
    identityHash: null,
  });
  return { tombstoned: options.store.getAccountRow(options.agent, slot)!, diskCleaned, historyPreserved };
}

/** Resolves and validates a worker's pinned account slot before launch/continuation (fail-closed). */
export function resolveWorkerAccountLaunch(options: {
  store: LocalStore;
  stateDir: string;
  agent: string;
  account?: string | null;
  sourceHome?: string;
  platform?: NodeJS.Platform;
  warn?: (msg: string) => void;
}): { account: string | null; accountDir: string | undefined; managed: boolean } {
  const slot = options.account && options.account !== "default" ? options.account : "default";
  if (slot !== "default" && !isSupportedAccountAgent(options.agent)) {
    throw new AccountError("account_missing", `Agent '${options.agent}' does not support named account slot '${slot}'`);
  }
  if (slot === "default") {
    if (isSupportedAccountAgent(options.agent)) {
      const defRow = options.store.getAccountRow(options.agent, "default");
      if (defRow && (!defRow.enabled || defRow.removed)) {
        throw new AccountError("account_missing", `Account slot '${options.agent}:default' is disabled on this machine`);
      }
    }
    return { account: null, accountDir: undefined, managed: false };
  }
  const row = options.store.getAccountRow(options.agent, slot);
  if (!row || row.removed) throw new AccountError("account_missing", `Account slot '${options.agent}:${slot}' does not exist or was removed`);
  if (!row.enabled) throw new AccountError("account_missing", `Account slot '${options.agent}:${slot}' is disabled`);
  if (row.needsSignIn) throw new AccountError("account_missing", `Account slot '${options.agent}:${slot}' has not completed sign-in`);
  if (row.managed && isSupportedAccountAgent(options.agent)) {
    mirrorManagedAccountDir({ stateDir: options.stateDir, agent: options.agent, slot, slotDir: row.dirPath, sourceHome: options.sourceHome, platform: options.platform, warn: options.warn });
  } else if (!existsSync(row.dirPath)) {
    throw new AccountError("account_missing", `Account directory for '${options.agent}:${slot}' is missing on disk`);
  }
  return { account: slot, accountDir: row.dirPath, managed: row.managed };
}

/** Resolves an account's directory for read-only session history (including tombstoned slots). */
export function resolveWorkerAccountHistoryDir(store: LocalStore, agent: string, account: string | null | undefined): string | undefined {
  if (!account || account === "default") return undefined;
  return store.getAccountRow(agent, account)?.dirPath;
}

/** Builds wire-safe `AgentAccountSummary[]` for `hello.accounts` (tombstoned rows omitted, zero credentials). */
export function summarizeAgentAccounts(options: {
  store: LocalStore;
  installedAgents: ReadonlyArray<{ kind: string; authStatus?: AgentAuthStatus }>;
  defaultHomeFor?: (agent: AccountV1Agent) => string;
  isLoginActive?: (agent: string, slot: string) => boolean;
}): AgentAccountSummary[] {
  const summaries: AgentAccountSummary[] = [];
  const installedMap = new Map(options.installedAgents.map((a) => [a.kind, a.authStatus]));
  for (const agent of ACCOUNT_V1_AGENTS) {
    const rows = options.store.listAccountRows(agent, { includeRemoved: false });
    if (!installedMap.has(agent) && rows.length === 0) continue;
    const explicitDefault = rows.find((r) => r.slot === "default");
    const defDir = options.defaultHomeFor ? options.defaultHomeFor(agent) : defaultAgentHomeDir(agent);
    const defCred = inspectAccountCredentials(agent, defDir, { fallbackCliProbe: () => installedMap.get(agent) ?? "unknown" });
    summaries.push({
      agent,
      slot: "default",
      managed: false,
      enabled: explicitDefault ? explicitDefault.enabled : true,
      needsSignIn: false,
      priority: explicitDefault ? explicitDefault.priority : 0,
      authStatus: defCred.authStatus,
    });
    for (const row of rows) {
      if (row.slot === "default") continue;
      const cred = inspectAccountCredentials(agent, row.dirPath);
      if (!row.needsSignIn && (cred.identityHash !== row.identityHash || cred.authMode !== row.authMode)) {
        options.store.updateAccountAuthState(agent, row.slot, { authMode: cred.authMode, identityHash: cred.identityHash });
      }
      const loginActive = options.isLoginActive?.(agent, row.slot) === true;
      summaries.push({
        agent,
        slot: row.slot,
        managed: row.managed,
        enabled: row.enabled,
        needsSignIn: row.needsSignIn,
        priority: row.priority,
        authStatus: row.needsSignIn ? "unauthenticated" : cred.authStatus,
        ...(loginActive ? { loginActive: true } : {}),
      });
    }
  }
  return summaries;
}
