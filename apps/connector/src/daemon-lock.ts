// The daemon's own single-instance lock, ADR-0018 phase 2: <stateDir>/daemon.lock.
//
// Why it is a prerequisite for any autostart rather than a nicety: the steward does not catch a
// second daemon on the same machine. A duplicate `hello` is settled by `connEpoch` (the newer
// connection supersedes the older, steward.ts), so two daemons would take turns superseding each
// other while both run reconcile, orphan cleanup and the stall watchdog over one state directory
// and one set of pi process trees. Startup orphan cleanup kills what the shared store's snapshots
// name, and that guard (alive + start time) only rules out pid reuse — it cannot tell another
// daemon's live worker children from its own.
//
// Held with the same identity discipline as the worker locks (locks.ts): pid + process start time,
// and an unreadable lock is *held*, never free. This file deliberately lives in the state-dir root
// and not in locks/: the worker sweep (`removeStaleLocks`) and the test helper that fakes a crash
// rewrite every `*.lock` in that directory, and neither should ever touch the daemon's own lock.
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { comparableProcessStartTime, lockVerdict, pidAlive, processStartTime } from "./locks.ts";

export const DAEMON_LOCK_FILE = "daemon.lock";

export interface DaemonLockContent {
  pid: number;
  /** Start time of `pid` as recordable on this platform (locks.ts's format); guards pid reuse. */
  startTime?: string;
  startedAt: number;
  /** Connector version that took the lock — diagnostic only, never a compatibility gate. */
  version: string;
}

export interface DaemonLockDeps {
  /** The identity to claim/release with. Defaults to this process. Tests inject a fake. */
  self?: () => { pid: number; startTime?: string };
  alive?: (pid: number) => boolean;
  startTime?: (pid: number) => string | undefined;
  now?: () => number;
}

export type DaemonLockRead =
  | { state: "absent" }
  /** A well-formed lock. Whether it is *held* still depends on pid + start time. */
  | { state: "held"; content: DaemonLockContent }
  /** Present but not usable as a lock (truncated or hand-edited). Callers fail closed. */
  | { state: "unreadable"; reason: string };

export type DaemonLockResult =
  | { ok: true; path: string; content: DaemonLockContent }
  | {
      ok: false;
      error: "daemon_running";
      reason: "held" | "unreadable";
      pid: number | null;
      startedAt: number | null;
      version: string | null;
      path: string;
      detail?: string;
    };

export function daemonLockPath(stateDir: string): string {
  return join(stateDir, DAEMON_LOCK_FILE);
}

function selfIdentity(deps: DaemonLockDeps): { pid: number; startTime?: string } {
  if (deps.self) return deps.self();
  return { pid: process.pid, startTime: processStartTime(process.pid) };
}

export function readDaemonLock(stateDir: string): DaemonLockRead {
  const path = daemonLockPath(stateDir);
  if (!existsSync(path)) return { state: "absent" };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    return { state: "unreadable", reason: err instanceof Error ? err.message : String(err) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { state: "unreadable", reason: err instanceof Error ? err.message : String(err) };
  }
  const candidate = parsed as Partial<DaemonLockContent>;
  if (typeof candidate.pid !== "number" || !Number.isInteger(candidate.pid) || candidate.pid <= 0) {
    return { state: "unreadable", reason: "no usable pid in the lock file" };
  }
  return {
    state: "held",
    content: {
      pid: candidate.pid,
      startTime: typeof candidate.startTime === "string" ? candidate.startTime : undefined,
      startedAt: typeof candidate.startedAt === "number" ? candidate.startedAt : 0,
      version: typeof candidate.version === "string" ? candidate.version : "unknown",
    },
  };
}

/** Whether the live process the lock names is still the process that wrote it (locks.ts §4.3:
 *  a dead pid is no lock, a live pid with a different start time is a reused pid — no lock, and
 *  a live pid whose start time cannot be read is *unknown* and counts as held). */
export function daemonLockHeld(content: DaemonLockContent, deps: DaemonLockDeps = {}): boolean {
  const alive = deps.alive ?? pidAlive;
  const readStart = deps.startTime
    ? () => deps.startTime!(content.pid)
    : () => comparableProcessStartTime(content.pid, content.startTime);
  return lockVerdict(content.startTime, alive(content.pid), readStart);
}

/** Claims the lock for this process. Refuses while another daemon holds it, and refuses an
 *  unreadable lock file the same way (fail closed — the holder cannot be checked at all). A stale
 *  lock (dead pid, or a reused pid) is replaced, atomically, via tmp + rename. */
export function acquireDaemonLock(stateDir: string, version: string, deps: DaemonLockDeps = {}): DaemonLockResult {
  const path = daemonLockPath(stateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const now = deps.now ?? Date.now;
  const self = selfIdentity(deps);
  const content: DaemonLockContent = {
    pid: self.pid,
    startTime: self.startTime,
    startedAt: now(),
    version,
  };
  const serialized = JSON.stringify(content) + "\n";

  // N11: write complete JSON to a private temp file and claim `daemon.lock` atomically via
  // hard-link (`linkSync`, which fails with EEXIST if present and NEVER leaves a 0-byte lock file
  // on crash). If a stale lock must be evicted, serialize eviction with an atomic mkdir mutex so
  // two racing daemons can never unlink a freshly claimed winner's lock.
  const tryAtomicClaim = (): boolean => {
    const tmpPath = join(stateDir, `.daemon.lock.${self.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmpPath, serialized, { flag: "wx", mode: 0o600 });
      try {
        linkSync(tmpPath, path);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST") return false;
        // Fallback for filesystems without hard-link support (e.g. FAT/certain network mounts).
        if (code === "EXDEV" || code === "EPERM" || code === "ENOSYS" || code === "ENOTSUP") {
          try {
            writeFileSync(path, serialized, { flag: "wx", mode: 0o600 });
            return true;
          } catch (wxErr) {
            if ((wxErr as NodeJS.ErrnoException).code === "EEXIST") return false;
            throw wxErr;
          }
        }
        throw err;
      }
    } finally {
      rmSync(tmpPath, { force: true });
    }
  };

  const withStaleEvictionMutex = <T>(fn: () => T): T | null => {
    const mutexDir = join(stateDir, "daemon.lock.claim");
    try {
      mkdirSync(mutexDir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Clear an abandoned mutex dir left behind by a crashed evictor (>10s old) via atomic
      // rename-aside so two racing evictors can never unlink a freshly recreated mutex dir.
      try {
        const st = statSync(mutexDir);
        if (now() - st.mtimeMs > 10_000) {
          const staleDir = join(stateDir, `.daemon.lock.claim.stale.${self.pid}.${randomBytes(4).toString("hex")}`);
          renameSync(mutexDir, staleDir);
          rmSync(staleDir, { recursive: true, force: true });
          mkdirSync(mutexDir, { mode: 0o700 });
        } else {
          return null;
        }
      } catch {
        return null;
      }
    }
    try {
      return fn();
    } finally {
      rmSync(mutexDir, { recursive: true, force: true });
    }
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    if (tryAtomicClaim()) {
      return { ok: true, path, content };
    }

    const existing = readDaemonLock(stateDir);
    if (existing.state === "held" && daemonLockHeld(existing.content, deps)) {
      return {
        ok: false,
        error: "daemon_running",
        reason: "held",
        pid: existing.content.pid,
        startedAt: existing.content.startedAt || null,
        version: existing.content.version,
        path,
      };
    }
    if (existing.state === "unreadable") {
      return {
        ok: false,
        error: "daemon_running",
        reason: "unreadable",
        pid: null,
        startedAt: null,
        version: null,
        path,
        detail: existing.reason,
      };
    }
    if (existing.state === "held") {
      // Re-verify staleness inside the eviction mutex before unlinking, then immediately claim
      // while still holding the mutex so a concurrent starter cannot be unlinked.
      const claimed = withStaleEvictionMutex(() => {
        const rechecked = readDaemonLock(stateDir);
        if (rechecked.state === "held" && !daemonLockHeld(rechecked.content, deps)) {
          rmSync(path, { force: true });
          return tryAtomicClaim();
        }
        return false;
      });
      if (claimed === true) {
        return { ok: true, path, content };
      }
    }
  }

  // Lost the race after stale cleanup: if the lock vanished mid-contention, try one last atomic
  // claim before re-reading the winner and failing closed.
  let winner = readDaemonLock(stateDir);
  if (winner.state === "absent") {
    if (tryAtomicClaim()) {
      return { ok: true, path, content };
    }
    winner = readDaemonLock(stateDir);
  }
  return {
    ok: false,
    error: "daemon_running",
    reason: winner.state === "held" ? "held" : "unreadable",
    pid: winner.state === "held" ? winner.content.pid : null,
    startedAt: winner.state === "held" ? winner.content.startedAt || null : null,
    version: winner.state === "held" ? winner.content.version : null,
    path,
    ...(winner.state === "unreadable"
      ? { detail: winner.reason }
      : winner.state === "absent"
        ? { detail: "lock vanished during contention" }
        : {}),
  };
}

/** Releases the lock, but only while it is still *ours*: a daemon that lost a race (or was
 *  superseded after a stale takeover) must not delete the new holder's lock on its way out.
 *  Returns whether a lock was removed. */
export function releaseDaemonLock(stateDir: string, deps: DaemonLockDeps = {}): boolean {
  const existing = readDaemonLock(stateDir);
  if (existing.state !== "held") return false;
  const self = selfIdentity(deps);
  if (existing.content.pid !== self.pid) return false;
  if (existing.content.startTime !== undefined && existing.content.startTime !== self.startTime) return false;
  rmSync(daemonLockPath(stateDir), { force: true });
  return true;
}

/** Removes the lock **only** while it is not held (a dead or reused pid). This is what a
 *  `taskkill /F` leaves behind — Windows has no SIGTERM, so a stopped daemon never gets to
 *  release its own lock — and what `otto stop` cleans up after it has ended the process. A lock
 *  that is still held is left alone: that is a running daemon, and only it may release it. */
export function clearStaleDaemonLock(stateDir: string, deps: DaemonLockDeps = {}): boolean {
  const existing = readDaemonLock(stateDir);
  if (existing.state !== "held" || daemonLockHeld(existing.content, deps)) return false;
  rmSync(daemonLockPath(stateDir), { force: true });
  return true;
}

export interface DaemonLockStatus {
  present: boolean;
  /** Someone holds it right now (pid alive and start time matches, or unreadable). */
  held: boolean;
  /** Present but pointing at a process that is gone — the next start replaces it. */
  stale: boolean;
  pid: number | null;
  startedAt: number | null;
  version: string | null;
  path: string;
}

export function daemonLockStatus(stateDir: string, deps: DaemonLockDeps = {}): DaemonLockStatus {
  const path = daemonLockPath(stateDir);
  const existing = readDaemonLock(stateDir);
  if (existing.state === "absent") return { present: false, held: false, stale: false, pid: null, startedAt: null, version: null, path };
  if (existing.state === "unreadable") {
    return { present: true, held: true, stale: false, pid: null, startedAt: null, version: null, path };
  }
  const held = daemonLockHeld(existing.content, deps);
  return {
    present: true,
    held,
    stale: !held,
    pid: existing.content.pid,
    startedAt: existing.content.startedAt || null,
    version: existing.content.version,
    path,
  };
}
