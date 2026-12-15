// Controlled local & headless device-code login engine for account slots (ADR-0028 Stage 1 & 4).
// Enforces per-slot subprocess mutex, 15-minute hard timeout, ANSI-stripped `one-time code`
// streaming parser with allowlisted verification URLs, `auth.json` byte-snapshot rollback,
// and local duplicate-subscription protection. Tokens never leave local disk.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACCOUNT_LOGIN_TIMEOUT_MS,
  isAllowedDeviceAuthUrl,
  ulid,
  type AccountLoginOutcome,
  type AccountV1Agent,
} from "@isaac2ingrid/protocol";
import {
  AccountError,
  defaultAgentHomeDir,
  findDuplicateAccountSlot,
  inspectAccountCredentials,
  mirrorManagedAccountDir,
} from "./accounts.ts";
import { terminateProcess } from "./kill.ts";
import { childEnv } from "./pi-adapter.ts";
import { resolveExecutableLaunch } from "./pi-launch.ts";
import type { AgentAccountRow, LocalStore } from "./store.ts";

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

export const CODEX_DEVICE_CODE_PREREQ_HINT =
  'Ensure "device code authorization for Codex" is enabled in ChatGPT Security settings (or by your Team/Enterprise admin).';

export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "");
}

export interface ParsedDeviceAuthChallenge {
  verificationUrl: string;
  userCode: string;
}

/**
 * Extracts an allowlisted verification URL + complete user code from ANSI-stripped `codex login --device-auth`
 * output. Requires the `one-time code` marker and trailing whitespace after the code so a chunk split
 * mid-code never truncates the short code.
 */
export function parseCodexDeviceAuthOutput(rawOutput: string): ParsedDeviceAuthChallenge | null {
  const clean = stripAnsi(rawOutput);
  const markerMatch = /one-time code[^\r\n]*\r?\n/i.exec(clean);
  if (!markerMatch) return null;

  let verificationUrl: string | null = null;
  for (const rawUrl of clean.match(/https:\/\/[^\s"'<>)\]]+/g) ?? []) {
    const trimmed = rawUrl.replace(/[.,;:!?]+$/, "");
    if (isAllowedDeviceAuthUrl(trimmed)) { verificationUrl = trimmed; break; }
  }
  if (!verificationUrl) return null;

  const afterMarker = clean.slice(markerMatch.index + markerMatch[0].length);
  const codeMatch = /^\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+)\s/.exec(afterMarker);
  return codeMatch?.[1] ? { verificationUrl, userCode: codeMatch[1] } : null;
}

function readOptionalBytes(filePath: string): Buffer | null {
  if (!existsSync(filePath)) return null;
  try { return readFileSync(filePath); } catch { return null; }
}

function restoreOptionalBytes(filePath: string, snapshot: Buffer | null): void {
  try {
    if (snapshot === null) { rmSync(filePath, { force: true }); return; }
    const tmp = `${filePath}.rollback.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, snapshot, { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch { /* best-effort rollback on shutdown/IO errors */ }
}

function restoreSnapshots(snapshots: Iterable<[string, Buffer | null]>): void {
  for (const [p, snap] of snapshots) restoreOptionalBytes(p, snap);
}

function killChildProcess(child: ChildProcess): void {
  if (child.pid) terminateProcess(child.pid, "SIGKILL");
  else child.kill("SIGKILL");
}

function prepareSlotLogin(options: {
  store: LocalStore;
  stateDir: string;
  agent: AccountV1Agent;
  slot: string;
  command: string[];
  env?: Record<string, string | undefined>;
  sourceHome?: string;
  notFoundHint: string;
}): { row: AgentAccountRow; sourceHome: string; argv: string[] } {
  const row = options.store.getAccountRow(options.agent, options.slot);
  if (!row || row.removed) {
    throw new AccountError("not_found", `Account slot '${options.agent}:${options.slot}' does not exist; ${options.notFoundHint}`);
  }
  const sourceHome = options.sourceHome ?? defaultAgentHomeDir(options.agent, options.env);
  if (row.managed) {
    mirrorManagedAccountDir({ stateDir: options.stateDir, agent: options.agent, slot: options.slot, slotDir: row.dirPath, sourceHome });
  }
  const launch = resolveExecutableLaunch(options.command);
  if (launch.error || !launch.argv[0]) {
    throw new AccountError("io_failed", launch.error ?? `${options.agent} CLI executable could not be resolved`);
  }
  return { row, sourceHome, argv: launch.argv };
}

function commitOrRollbackLoginCredentials(options: {
  store: LocalStore;
  agent: AccountV1Agent;
  slot: string;
  dirPath: string;
  sourceHome: string;
  snapshots: Iterable<[string, Buffer | null]>;
  requireBytesChanged?: { authPath: string; initialSnapshot: Buffer | null };
}): { ok: true } | { ok: false; code: "credentials_unchanged" | "duplicate_account"; message: string } {
  const { store, agent, slot, dirPath, sourceHome, snapshots, requireBytesChanged } = options;
  const cred = inspectAccountCredentials(agent, dirPath, { noCache: true });
  let unchanged = false;
  if (requireBytesChanged) {
    const currentBytes = readOptionalBytes(requireBytesChanged.authPath);
    unchanged = currentBytes === null || (requireBytesChanged.initialSnapshot !== null && currentBytes.equals(requireBytesChanged.initialSnapshot));
  }
  if (unchanged || cred.authStatus !== "ready") {
    restoreSnapshots(snapshots);
    return {
      ok: false,
      code: "credentials_unchanged",
      message: requireBytesChanged
        ? "Codex login exited without writing updated credentials; previous slot state restored."
        : `${agent} login finished without detectable credentials in '${dirPath}'`,
    };
  }
  const dup = findDuplicateAccountSlot({ store, agent, slot, identityHash: cred.identityHash, defaultHomeDir: sourceHome });
  if (dup) {
    restoreSnapshots(snapshots);
    return {
      ok: false,
      code: "duplicate_account",
      message: `This subscription is already signed into slot '${agent}:${dup}'; rolled back duplicate binding.`,
    };
  }
  store.updateAccountAuthState(agent, slot, { needsSignIn: false, authMode: cred.authMode, identityHash: cred.identityHash });
  return { ok: true };
}

export interface DeviceLoginChallenge {
  loginId: string;
  agent: "codex";
  slot: string;
  verificationUrl: string;
  userCode: string;
  expiresAt: number;
}

export interface DeviceLoginSettlement {
  loginId: string;
  agent: "codex";
  slot: string;
  status: AccountLoginOutcome;
  code?: string;
  message?: string;
}

interface ActiveLoginSession {
  loginId: string;
  agent: "codex";
  slot: string;
  child: ChildProcess;
  cancelled: boolean;
  removed: boolean;
  silent: boolean;
  timedOut: boolean;
  timer: NodeJS.Timeout;
  done: Promise<DeviceLoginSettlement>;
}

export interface AccountLoginManagerOptions {
  store: LocalStore;
  stateDir: string;
  codexCommand?: () => string[];
  env?: Record<string, string | undefined>;
  defaultHomeFor?: (agent: AccountV1Agent) => string;
  timeoutMs?: number;
  challengeTimeoutMs?: number;
  onSettled?: (settlement: DeviceLoginSettlement) => void;
}

export class AccountLoginManager {
  private readonly options: AccountLoginManagerOptions;
  private readonly active = new Map<string, ActiveLoginSession>();

  constructor(options: AccountLoginManagerOptions) {
    this.options = options;
  }

  private get timeoutMs(): number { return this.options.timeoutMs ?? ACCOUNT_LOGIN_TIMEOUT_MS; }
  private get challengeTimeoutMs(): number { return this.options.challengeTimeoutMs ?? 15_000; }

  private key(agent: string, slot: string): string {
    return `${agent}:${slot}`;
  }

  isLoginActive(agent: string, slot: string): boolean {
    return this.active.has(this.key(agent, slot));
  }

  cancel(agent: string, slot: string, loginId?: string, opts?: { removed?: boolean; silent?: boolean }): boolean {
    const session = this.active.get(this.key(agent, slot));
    if (!session || (loginId && session.loginId !== loginId)) return false;
    session.cancelled = true;
    if (opts?.removed) session.removed = true;
    if (opts?.silent) session.silent = true;
    killChildProcess(session.child);
    return true;
  }

  async cancelAndWait(agent: string, slot: string, opts?: { removed?: boolean; silent?: boolean }): Promise<boolean> {
    const session = this.active.get(this.key(agent, slot));
    if (!session) return false;
    const cancelled = this.cancel(agent, slot, session.loginId, opts);
    if (cancelled) await session.done.catch(() => undefined);
    return cancelled;
  }

  stopAll(): void {
    for (const session of this.active.values()) {
      session.cancelled = true;
      clearTimeout(session.timer);
      killChildProcess(session.child);
    }
    this.active.clear();
  }

  async startCodexDeviceLogin(slot: string): Promise<{
    challenge: DeviceLoginChallenge;
    completion: Promise<DeviceLoginSettlement>;
  }> {
    const k = this.key("codex", slot);
    if (this.active.has(k)) {
      throw new AccountError("login_already_active", `A device-code login is already in progress for codex:${slot}`);
    }
    const { row, sourceHome, argv } = prepareSlotLogin({
      store: this.options.store,
      stateDir: this.options.stateDir,
      agent: "codex",
      slot,
      command: (this.options.codexCommand ? this.options.codexCommand() : ["codex"]),
      env: this.options.env,
      sourceHome: this.options.defaultHomeFor?.("codex"),
      notFoundHint: "add it first",
    });

    const authPath = join(row.dirPath, "auth.json");
    const initialSnapshot = readOptionalBytes(authPath);
    const loginId = `acclogin_${ulid()}`;
    const expiresAt = Date.now() + this.timeoutMs;

    const child = spawn(argv[0]!, [...argv.slice(1), "login", "--device-auth"], {
      cwd: row.dirPath,
      env: childEnv(process.env, { ...this.options.env, CODEX_HOME: row.dirPath }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
      windowsHide: true,
    });

    let combinedOutput = "";
    let challengeResolved = false;
    let challengeEmitted = false;
    let resolveChallenge!: (c: ParsedDeviceAuthChallenge) => void;
    let rejectChallenge!: (err: Error) => void;
    const challengePromise = new Promise<ParsedDeviceAuthChallenge>((res, rej) => {
      resolveChallenge = res;
      rejectChallenge = rej;
    });

    const challengeTimer = setTimeout(() => {
      if (!challengeResolved) {
        challengeResolved = true;
        rejectChallenge(
          new AccountError(
            "device_auth_parse_failed",
            `Timed out waiting for Codex device-auth verification URL and one-time code. ${CODEX_DEVICE_CODE_PREREQ_HINT}`,
          ),
        );
      }
    }, Math.min(this.challengeTimeoutMs, this.timeoutMs));
    challengeTimer.unref?.();

    const onChunk = (chunk: Buffer) => {
      if (challengeResolved) return;
      if (combinedOutput.length < 65_536) combinedOutput += chunk.toString("utf8");
      const parsed = parseCodexDeviceAuthOutput(combinedOutput);
      if (parsed) {
        challengeResolved = true;
        challengeEmitted = true;
        combinedOutput = "";
        clearTimeout(challengeTimer);
        resolveChallenge(parsed);
      }
    };
    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    let session!: ActiveLoginSession;
    const timer = setTimeout(() => {
      session.timedOut = true;
      killChildProcess(child);
    }, this.timeoutMs);
    timer.unref?.();

    const done = new Promise<DeviceLoginSettlement>((resolveDone) => {
      const finalize = (exitCode: number | null, spawnErr?: Error) => {
        clearTimeout(timer);
        clearTimeout(challengeTimer);
        this.active.delete(k);

        if (!challengeResolved) {
          challengeResolved = true;
          rejectChallenge(
            new AccountError(
              "device_auth_parse_failed",
              spawnErr
                ? `Failed to start codex login: ${spawnErr.message}`
                : "Codex login exited before emitting a valid allowlisted device-auth URL and code.",
            ),
          );
        }

        if (!this.options.store.isOpen) {
          restoreOptionalBytes(authPath, session.removed ? null : initialSnapshot);
          resolveDone({ loginId, agent: "codex", slot, status: "cancelled", message: "Connector stopped during login." });
          return;
        }
        const latestRow = this.options.store.getAccountRow("codex", slot);
        const slotRemoved = session.removed || !latestRow || latestRow.removed;
        let settlement: DeviceLoginSettlement;
        if (slotRemoved) {
          if (row.managed) restoreOptionalBytes(authPath, null);
          settlement = { loginId, agent: "codex", slot, status: "cancelled", message: "Account slot removed during login." };
        } else if (session.cancelled) {
          restoreOptionalBytes(authPath, initialSnapshot);
          settlement = { loginId, agent: "codex", slot, status: "cancelled", message: "Device-code login cancelled." };
        } else if (session.timedOut) {
          restoreOptionalBytes(authPath, initialSnapshot);
          settlement = {
            loginId,
            agent: "codex",
            slot,
            status: "timed_out",
            code: "timed_out",
            message: `Device-code login timed out after ${Math.round(this.timeoutMs / 60_000)}m. ${CODEX_DEVICE_CODE_PREREQ_HINT}`,
          };
        } else if (spawnErr || exitCode !== 0) {
          restoreOptionalBytes(authPath, initialSnapshot);
          settlement = {
            loginId,
            agent: "codex",
            slot,
            status: "failed",
            code: "login_failed",
            message: `Codex device-code login failed (exit=${exitCode ?? "error"}). ${CODEX_DEVICE_CODE_PREREQ_HINT}`,
          };
        } else {
          const committed = commitOrRollbackLoginCredentials({
            store: this.options.store,
            agent: "codex",
            slot,
            dirPath: row.dirPath,
            sourceHome,
            snapshots: [[authPath, initialSnapshot]],
            requireBytesChanged: { authPath, initialSnapshot },
          });
          settlement = committed.ok
            ? { loginId, agent: "codex", slot, status: "completed" }
            : { loginId, agent: "codex", slot, status: "failed", code: committed.code, message: committed.message };
        }

        if (challengeEmitted && !session.silent) {
          try { this.options.onSettled?.(settlement); } catch { /* notification callbacks must not break settlement */ }
        }
        resolveDone(settlement);
      };

      let settled = false;
      child.on("error", (err) => { if (!settled) { settled = true; finalize(null, err); } });
      child.on("exit", (code) => { if (!settled) { settled = true; finalize(code); } });
    });

    session = { loginId, agent: "codex", slot, child, cancelled: false, removed: false, silent: false, timedOut: false, timer, done };
    this.active.set(k, session);

    try {
      const parsed = await challengePromise;
      return {
        challenge: { loginId, agent: "codex", slot, verificationUrl: parsed.verificationUrl, userCode: parsed.userCode, expiresAt },
        completion: done,
      };
    } catch (err) {
      this.cancel("codex", slot, loginId, { silent: true });
      await done.catch(() => undefined);
      throw err;
    }
  }
}

/** Local interactive CLI login (`otto account login <codex|claude-code> <slot>`) with snapshot rollback. */
export async function runInteractiveAccountLogin(options: {
  store: LocalStore;
  stateDir: string;
  agent: AccountV1Agent;
  slot: string;
  command: string[];
  env?: Record<string, string | undefined>;
  sourceHome?: string;
}): Promise<void> {
  const { row, sourceHome, argv } = prepareSlotLogin({
    store: options.store,
    stateDir: options.stateDir,
    agent: options.agent,
    slot: options.slot,
    command: options.command,
    env: options.env,
    sourceHome: options.sourceHome,
    notFoundHint: `run 'otto account add ${options.agent} ${options.slot}' first`,
  });
  const credFiles = options.agent === "codex" ? ["auth.json"] : [".credentials.json", "auth.json", ".claude.json"];
  const snapshots = new Map<string, Buffer | null>(credFiles.map((name) => {
    const p = join(row.dirPath, name);
    return [p, readOptionalBytes(p)];
  }));
  const loginSubArgs = options.agent === "codex" ? ["login"] : ["auth", "login"];
  const envOverride = options.agent === "codex" ? { CODEX_HOME: row.dirPath } : { CLAUDE_CONFIG_DIR: row.dirPath };

  const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
    const child = spawn(argv[0]!, [...argv.slice(1), ...loginSubArgs], {
      cwd: row.dirPath,
      env: childEnv(process.env, { ...options.env, ...envOverride }),
      stdio: "inherit",
    });
    child.on("error", rejectExit);
    child.on("exit", (code) => resolveExit(code));
  });

  if (exitCode !== 0) {
    restoreSnapshots(snapshots);
    throw new AccountError("io_failed", `${options.agent} login exited with status ${exitCode ?? "unknown"}`);
  }
  const committed = commitOrRollbackLoginCredentials({
    store: options.store,
    agent: options.agent,
    slot: options.slot,
    dirPath: row.dirPath,
    sourceHome,
    snapshots,
  });
  if (!committed.ok) {
    throw new AccountError(committed.code === "duplicate_account" ? "duplicate_account" : "io_failed", committed.message);
  }
}
