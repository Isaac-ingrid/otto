// One-file-one-process invariant, docs/design/connector-pi.md §4.3. pi has no session-file
// lock, so the connector guarantees: only one pi process per workerId at any moment, doubly
// enforced by ~/.otto/locks/<workerId>.lock (pid + start time) plus in-memory state.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { win32ProcessCreated } from "./win32.ts";

export interface LockFileContent {
  workerId: string;
  pid: number;
  /** `ps -p <pid> -o lstart=` output when available; guards against pid reuse. */
  startTime?: string;
  createdAt: number;
}

export type AcquireResult = { ok: true; path: string } | { ok: false; error: "lock_held"; pid: number; path: string };

export function locksDir(stateDir: string): string {
  return join(stateDir, "locks");
}

export function lockPath(stateDir: string, workerId: string): string {
  return join(locksDir(stateDir), `${workerId}.lock`);
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface ProcessIdentityDeps {
  platform?: NodeJS.Platform;
  /** Linux procfs mount root (defaults to `/proc`; injectable so Linux `/proc` tests run on any OS). */
  procRoot?: string;
}

/**
 * Parses Linux `/proc/<pid>/stat` into `{ pid, ppid, startTicks }`.
 * Splits after the final `)` so `comm` names containing spaces, parentheses, or newlines
 * (e.g. `1234 (my (worker) sh) S 1000 ...`) never shift field offsets.
 * Field offsets after `)`: [0]=state, [1]=ppid, ..., [19]=starttime (clock ticks since boot).
 */
export function parseProcStatIdentity(
  statText: string,
): { pid: number; ppid: number; startTicks: string } | undefined {
  const open = statText.indexOf("(");
  const close = statText.lastIndexOf(")");
  if (open <= 0 || close <= open) return undefined;
  const pid = Number(statText.slice(0, open).trim());
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const fields = statText.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  const startTicks = fields[19];
  if (!Number.isInteger(ppid) || ppid < 0 || !startTicks || !/^\d+$/.test(startTicks)) {
    return undefined;
  }
  return { pid, ppid, startTicks };
}

function psProcessStartTime(pid: number): string | undefined {
  try {
    return (
      execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8",
        timeout: 2000,
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/** Best-effort process start time: `/proc/<pid>/stat` boot-tick identity on Linux (zero
 *  subprocess, locale/TZ-independent, works in minimal containers without `procps`),
 *  `LC_ALL=C TZ=UTC ps lstart=` on macOS/BSD, and Win32_Process creation timestamp on Windows;
 *  undefined when unavailable. */
export function processStartTime(pid: number, deps: ProcessIdentityDeps = {}): string | undefined {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return win32ProcessCreated(pid);
  if (platform === "linux") {
    const procRoot = deps.procRoot ?? "/proc";
    try {
      const stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
      const parsed = parseProcStatIdentity(stat);
      if (parsed) return `proc:${parsed.startTicks}`;
    } catch {
      if (!pidAlive(pid)) return undefined;
    }
  }
  return psProcessStartTime(pid);
}

/** Reads the current start time of `pid` in the same representation as `recorded`, so a lock
 *  written before an upgrade (legacy `ps lstart=` text on Linux) still compares cleanly against
 *  a live process instead of looking like a reused pid. */
export function comparableProcessStartTime(
  pid: number,
  recorded: string | undefined,
  deps: ProcessIdentityDeps = {},
): string | undefined {
  const platform = deps.platform ?? process.platform;
  if (platform === "linux" && recorded !== undefined && !recorded.startsWith("proc:")) {
    return psProcessStartTime(pid);
  }
  return processStartTime(pid, deps);
}

function readLock(path: string): LockFileContent | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as LockFileContent;
    if (typeof parsed.pid !== "number" || parsed.pid <= 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Takes the lock for `workerId`. If the process named by the lock file is still alive,
 * refuses with `lock_held`; if the process no longer exists (stale lock), removes it and
 * continues (§4.3).
 */
export function acquireLock(stateDir: string, workerId: string): AcquireResult {
  const dir = locksDir(stateDir);
  mkdirSync(dir, { recursive: true });
  const path = lockPath(stateDir, workerId);

  const existing = readLock(path);
  if (existing) {
    // Alive = pid responds AND (when a start time was recorded) it is still the same process,
    // so a reused pid never reads as a held lock (§9.3 applies the same idea to orphans).
    if (lockIsHeld(existing)) return { ok: false, error: "lock_held", pid: existing.pid, path };
    // Stale: the process no longer exists (or the pid was reused by a different process).
    rmSync(path, { force: true });
  }

  const content: LockFileContent = {
    workerId,
    pid: process.pid,
    startTime: processStartTime(process.pid),
    createdAt: Date.now(),
  };
  const tmp = join(dir, `.${workerId}.${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(content) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  return { ok: true, path };
}

/** Returns true when a live lock was actually released; false when none existed. */
export function releaseLock(stateDir: string, workerId: string): boolean {
  const path = lockPath(stateDir, workerId);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

/** Whether a live (non-stale) lock currently exists for the worker. */
export function isLockHeld(stateDir: string, workerId: string): boolean {
  const existing = readLock(lockPath(stateDir, workerId));
  if (!existing) return false;
  return pidAlive(existing.pid);
}

/** The same pid + start-time identity check acquireLock uses, over an arbitrary lock.
 *
 *  Three verdicts, not two. A dead pid is no lock. A live pid whose start time *differs* is a
 *  reused pid — no lock. A live pid whose start time cannot be read is **unknown**, and unknown
 *  fails closed: `ps` and the Win32_Process query both run as subprocesses and both can fail
 *  transiently (on Windows that is a PowerShell process per call), and the old code read that
 *  failure as "not held" — so a single flaky query deleted a live lock and let a second pi
 *  process onto the same session file, which is the one thing this module exists to prevent.
 *  Failing the other way costs a refused acquire the caller retries, or one stale lock left to
 *  the next startup sweep. */
export function lockVerdict(
  recorded: string | undefined,
  alive: boolean,
  readStartTime: () => string | undefined,
): boolean {
  if (!alive) return false;
  // No recorded start time (it was unreadable when the lock was written): the pid is all we have.
  if (recorded === undefined) return true;
  const current = readStartTime();
  return current === undefined ? true : current === recorded;
}

function lockIsHeld(existing: LockFileContent): boolean {
  return lockVerdict(existing.startTime, pidAlive(existing.pid), () =>
    comparableProcessStartTime(existing.pid, existing.startTime),
  );
}

/** Startup stale-lock sweep (connector-pi.md §9.1): after a crash every lock names a dead
 * connector process — remove those so reconciliation and resume can proceed. A lock naming
 * a LIVE process is left untouched: that is another connector, and lock_held is the correct
 * answer for it. Returns the workerIds whose stale locks were removed. */
export function removeStaleLocks(stateDir: string): string[] {
  const dir = locksDir(stateDir);
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".lock")) continue;
    const path = join(dir, name);
    const workerId = name.slice(0, -".lock".length);
    const lock = readLock(path);
    if (!lock || !lockIsHeld(lock)) {
      rmSync(path, { force: true });
      removed.push(lock?.workerId ?? workerId);
    }
  }
  return removed;
}

/** Test support: an in-process "crash" cannot kill the test runner, so the locks it wrote
 * still name a live pid. Rewrite them to name a dead process — exactly the state a real
 * connector crash leaves behind for removeStaleLocks to sweep. */
export function markLocksHeldByDeadProcess(stateDir: string): void {
  const dir = locksDir(stateDir);
  if (!existsSync(dir)) return;
  // A pid whose process has already been reaped. Windows has no `true`, so the probe is a
  // shell that exits immediately; the sentinel covers a spawn that could not run at all.
  const probe =
    process.platform === "win32" ? spawnSync("cmd.exe", ["/c", "exit"]) : spawnSync("true");
  const deadPid = probe.pid ?? 999_999_999;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".lock")) continue;
    const path = join(dir, name);
    const lock = readLock(path);
    if (!lock) continue;
    writeFileSync(path, JSON.stringify({ ...lock, pid: deadPid }) + "\n", { mode: 0o600 });
  }
}
