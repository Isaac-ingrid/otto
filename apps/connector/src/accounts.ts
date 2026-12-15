// Local Agent Account Slots CRUD, history-preserving soft removal, worker deletion guards,
// fail-closed slot resolution, and wire summary projection (ADR-0028 Stage 1).
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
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
  inspectAccountCredentials,
  invalidateAccountDirCaches,
  isSupportedAccountAgent,
  managedAccountsRoot,
  managedAccountSlotDir,
  mirrorManagedAccountDir,
  normalizeAccountSlot,
} from "./accounts-mirror.ts";
import type { AgentAccountRow, LocalStore } from "./store.ts";

export * from "./accounts-mirror.ts";

const PRESERVED_HISTORY_ENTRIES: ReadonlySet<string> = new Set(["sessions", "archived_sessions", "history.jsonl", "projects"]);
const WIN_TRANSIENT_RM_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

export const ACCOUNT_PRIORITY_MIN = -1000;
export const ACCOUNT_PRIORITY_MAX = 10000;

export function assertValidAccountPriority(priority: number): number {
  if (!Number.isInteger(priority) || priority < ACCOUNT_PRIORITY_MIN || priority > ACCOUNT_PRIORITY_MAX) {
    throw new AccountError("invalid_slot", `Priority must be an integer between ${ACCOUNT_PRIORITY_MIN} and ${ACCOUNT_PRIORITY_MAX}`);
  }
  return priority;
}

function assertSupportedAgent(agent: string): asserts agent is AccountV1Agent {
  if (!isSupportedAccountAgent(agent)) {
    throw new AccountError("unsupported", `Agent '${agent}' does not support named account slots in V1 (supported: codex, claude-code)`);
  }
}

function assertSlotIdleOrForced(store: LocalStore, agent: string, slot: string, action: "disable" | "remove", force?: boolean): void {
  if (force) return;
  const activeIds = store.listLiveOrParkedWorkerIdsOnSlot(agent, slot);
  if (activeIds.length > 0) {
    throw new AccountError(
      "slot_in_use",
      `Slot '${agent}:${slot}' has active or rate-limit-parked worker(s) (${activeIds.join(", ")}); pass --force to ${action} anyway`,
    );
  }
}

export function findDuplicateAccountSlot(options: {
  store: LocalStore; agent: string; slot: string; identityHash: string | null; defaultHomeDir?: string;
}): string | null {
  const { store, agent, slot, identityHash } = options;
  if (!identityHash) return null;
  let checkedDefault = false;
  for (const row of store.listAccountRows(agent, { includeRemoved: false })) {
    if (row.slot === "default") checkedDefault = true;
    if (row.slot === slot) continue;
    const liveHash = inspectAccountCredentials(agent, row.dirPath, { noCache: true }).identityHash ?? row.identityHash;
    if (liveHash && liveHash === identityHash) return row.slot;
  }
  if (slot !== "default" && !checkedDefault) {
    const defHash = inspectAccountCredentials(agent, options.defaultHomeDir ?? defaultAgentHomeDir(agent), { noCache: true }).identityHash;
    if (defHash && defHash === identityHash) return "default";
  }
  return null;
}

async function removePathWithWinRetry(targetPath: string, retries = 5): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(targetPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (attempt >= retries || !WIN_TRANSIENT_RM_CODES.has(code)) throw err;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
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
  store: LocalStore; stateDir: string; agent: string; slot: string; dir?: string; priority?: number;
  enabled?: boolean; force?: boolean; sourceHome?: string; platform?: NodeJS.Platform; warn?: (msg: string) => void;
}): { row: AgentAccountRow; created: boolean; warnings: string[] } {
  assertSupportedAgent(options.agent);
  const slot = options.slot.trim();
  if (!isValidNamedAccountSlot(slot)) throw new AccountError("invalid_slot", `Invalid slot name '${options.slot}' ('default' and 'auto' are reserved)`);
  const priority = assertValidAccountPriority(options.priority ?? 100);
  const enabled = options.enabled ?? true;
  if (!enabled) assertSlotIdleOrForced(options.store, options.agent, slot, "disable", options.force);

  const existing = options.store.getAccountRow(options.agent, slot);
  const isNewOrRevived = !existing || existing.removed;
  const managed = options.dir === undefined;
  const dirPath = managed ? managedAccountSlotDir(options.stateDir, options.agent, slot) : resolve(options.dir!);
  if (isNewOrRevived) invalidateAccountDirCaches(dirPath);
  let warnings: string[] = [];

  if (managed) {
    warnings = mirrorManagedAccountDir({
      stateDir: options.stateDir, agent: options.agent, slot, slotDir: dirPath,
      sourceHome: options.sourceHome, platform: options.platform, warn: options.warn,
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
    agent: options.agent, slot, dirPath, managed, enabled, removed: false, needsSignIn, priority,
    authMode: needsSignIn ? null : cred.authMode,
    identityHash: needsSignIn ? null : cred.identityHash,
  });
  return { row, created: isNewOrRevived, warnings };
}

export function setAccountSlotEnabled(options: {
  store: LocalStore; agent: string; slot: string; enabled: boolean; priority?: number; force?: boolean; defaultHomeDir?: string;
}): AgentAccountRow {
  assertSupportedAgent(options.agent);
  const slot = options.slot.trim();
  if (!isValidConcreteAccountSlot(slot)) throw new AccountError("invalid_slot", `Invalid slot name '${options.slot}'`);
  if (options.priority !== undefined) assertValidAccountPriority(options.priority);
  if (!options.enabled) assertSlotIdleOrForced(options.store, options.agent, slot, "disable", options.force);

  const existing = options.store.getAccountRow(options.agent, slot);
  if (slot === "default") {
    const defDir = options.defaultHomeDir ?? defaultAgentHomeDir(options.agent);
    const cred = inspectAccountCredentials(options.agent, defDir);
    return options.store.upsertAccountRow({
      agent: options.agent, slot: "default", dirPath: defDir, managed: false, enabled: options.enabled,
      removed: false, needsSignIn: false, priority: options.priority ?? existing?.priority ?? 0,
      authMode: cred.authMode, identityHash: cred.identityHash,
    });
  }
  if (!existing || existing.removed) throw new AccountError("not_found", `Account slot '${options.agent}:${slot}' does not exist`);
  return options.store.updateAccountAuthState(options.agent, slot, {
    enabled: options.enabled,
    ...(options.priority !== undefined ? { priority: options.priority } : {}),
  })!;
}

/** Pre-flight validation for slot removal (run before cancelling in-flight logins and again after await). */
export function assertAccountSlotRemovable(options: {
  store: LocalStore; stateDir?: string; agent: string; slot: string; force?: boolean;
}): { slot: string; existing: AgentAccountRow; safeReal: string | null } {
  assertSupportedAgent(options.agent);
  const slot = options.slot.trim();
  if (slot === "default") {
    throw new AccountError("cannot_remove_default", `Cannot remove system 'default' slot; run 'otto account disable ${options.agent} default' instead`);
  }
  if (!isValidNamedAccountSlot(slot)) throw new AccountError("invalid_slot", `Invalid slot name '${options.slot}'`);
  const existing = options.store.getAccountRow(options.agent, slot);
  if (!existing || existing.removed) throw new AccountError("not_found", `Account slot '${options.agent}:${slot}' does not exist`);
  assertSlotIdleOrForced(options.store, options.agent, slot, "remove", options.force);
  let safeReal: string | null = null;
  if (options.stateDir && existing.managed && existsSync(existing.dirPath)) {
    safeReal = verifyManagedSlotContainment(options.stateDir, options.agent, slot, existing.dirPath);
  }
  return { slot, existing, safeReal };
}

export async function removeAccountSlot(options: {
  store: LocalStore; stateDir: string; agent: string; slot: string; purgeHistory?: boolean; force?: boolean;
}): Promise<{ tombstoned: AgentAccountRow; diskCleaned: boolean; historyPreserved: boolean }> {
  const { slot, existing, safeReal } = assertAccountSlotRemovable(options);
  // Tombstone synchronously BEFORE awaiting async disk removal so concurrent launches or
  // partial disk-cleanup failures can never leave a live slot pointing at a half-deleted dir.
  const tombstoned = options.store.updateAccountAuthState(options.agent, slot, {
    enabled: false, removed: true, needsSignIn: true, authMode: null, identityHash: null,
  })!;
  invalidateAccountDirCaches(existing.dirPath);
  let diskCleaned = false;
  let historyPreserved = false;
  if (safeReal) {
    try {
      if (options.purgeHistory) {
        await removePathWithWinRetry(safeReal);
      } else {
        for (const entry of readdirSync(safeReal)) {
          if (PRESERVED_HISTORY_ENTRIES.has(entry)) { historyPreserved = true; continue; }
          await removePathWithWinRetry(join(safeReal, entry));
        }
      }
      diskCleaned = true;
    } finally {
      invalidateAccountDirCaches(existing.dirPath);
    }
  }
  return { tombstoned, diskCleaned, historyPreserved };
}

/** Resolves and validates a worker's pinned account slot before launch/continuation (fail-closed). */
export function resolveWorkerAccountLaunch(options: {
  store: LocalStore; stateDir: string; agent: string; account?: string | null;
  sourceHome?: string; platform?: NodeJS.Platform; warn?: (msg: string) => void;
}): { account: string | null; accountDir: string | undefined; managed: boolean } {
  const slot = normalizeAccountSlot(options.account) ?? "default";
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
    mirrorManagedAccountDir({
      stateDir: options.stateDir, agent: options.agent, slot, slotDir: row.dirPath,
      sourceHome: options.sourceHome, platform: options.platform, warn: options.warn,
    });
  } else if (!existsSync(row.dirPath)) {
    throw new AccountError("account_missing", `Account directory for '${options.agent}:${slot}' is missing on disk`);
  }
  return { account: slot, accountDir: row.dirPath, managed: row.managed };
}

/** Resolves an account's directory for read-only session history (including tombstoned slots). */
export function resolveWorkerAccountHistoryDir(store: LocalStore, agent: string, account: string | null | undefined): string | undefined {
  const slot = normalizeAccountSlot(account);
  return slot ? store.getAccountRow(agent, slot)?.dirPath : undefined;
}

/** Builds wire-safe `AgentAccountSummary[]` for `hello.accounts` (tombstoned rows omitted, zero credentials). */
export function summarizeAgentAccounts(options: {
  store: LocalStore;
  installedAgents: ReadonlyArray<{ kind: string; authStatus?: AgentAuthStatus; fallbackAuthProbe?: () => AgentAuthStatus }>;
  defaultHomeFor?: (agent: AccountV1Agent) => string;
  isLoginActive?: (agent: string, slot: string) => boolean;
}): AgentAccountSummary[] {
  const summaries: AgentAccountSummary[] = [];
  const installedMap = new Map(options.installedAgents.map((a) => [a.kind, a]));
  for (const agent of ACCOUNT_V1_AGENTS) {
    const rows = options.store.listAccountRows(agent, { includeRemoved: false });
    const installed = installedMap.get(agent);
    if (!installed && rows.length === 0) continue;
    const explicitDefault = rows.find((r) => r.slot === "default");
    const defDir = options.defaultHomeFor ? options.defaultHomeFor(agent) : defaultAgentHomeDir(agent);
    const defCred = inspectAccountCredentials(agent, defDir, {
      fallbackCliProbe: () => installed?.authStatus ?? installed?.fallbackAuthProbe?.() ?? "unknown",
    });
    summaries.push({
      agent, slot: "default", managed: false, enabled: explicitDefault ? explicitDefault.enabled : true,
      needsSignIn: false, priority: explicitDefault ? explicitDefault.priority : 0, authStatus: defCred.authStatus,
    });
    for (const row of rows) {
      if (row.slot === "default") continue;
      let authStatus: AgentAccountSummary["authStatus"] = "unauthenticated";
      if (!row.needsSignIn) {
        const cred = inspectAccountCredentials(agent, row.dirPath);
        authStatus = cred.authStatus;
        if (cred.identityHash !== row.identityHash || cred.authMode !== row.authMode) {
          options.store.updateAccountAuthState(agent, row.slot, { authMode: cred.authMode, identityHash: cred.identityHash });
        }
      }
      const loginActive = options.isLoginActive?.(agent, row.slot) === true;
      summaries.push({
        agent, slot: row.slot, managed: row.managed, enabled: row.enabled,
        needsSignIn: row.needsSignIn, priority: row.priority, authStatus,
        ...(loginActive ? { loginActive: true } : {}),
      });
    }
  }
  return summaries;
}
