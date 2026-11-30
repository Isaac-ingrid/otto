// Descendant-process tracking, docs/design/connector-pi.md §9.3. While a pi process runs,
// the connector snapshots its descendants (pid + start time) every 5 seconds into LocalStore.
// Cleanup — triggered by pi exiting unexpectedly, connector startup, or a stop_process
// timeout — terminates each listed pid only if it is still alive AND the start time still
// matches, so a pid reused by an unrelated process is never killed.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { comparableProcessStartTime, parseProcStatIdentity, pidAlive, processStartTime } from "./locks.ts";
import { terminateProcess } from "./kill.ts";
import { win32Table, type Win32Deps, type Win32Row } from "./win32.ts";

const exec = promisify(execFile);

/** A process as recorded in a snapshot: pid plus the start time that proves identity. */
export interface ProcRef {
  pid: number;
  startTime?: string;
}

/** One row of a `ps` listing (pid, parent, optional start time). */
export interface PsRow {
  pid: number;
  ppid: number;
  startTime?: string;
}

/** Parses `ps -axo pid=,ppid=,lstart=` output (lstart is a multi-word timestamp; without
 * lstart the start time is simply absent and matching degrades to pid aliveness). */
export function parsePsRows(output: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)(?:\s+(.*\S))?\s*$/.exec(trimmed);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      ...(match[3] ? { startTime: match[3] } : {}),
    });
  }
  return rows;
}

/** All descendants of `rootPid` (the root itself excluded), transitively, from one snapshot. */
export function collectDescendants(rootPid: number, rows: PsRow[]): ProcRef[] {
  const childrenOf = new Map<number, PsRow[]>();
  for (const row of rows) {
    const list = childrenOf.get(row.ppid) ?? [];
    list.push(row);
    childrenOf.set(row.ppid, list);
  }
  const out: ProcRef[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of childrenOf.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push({ pid: child.pid, ...(child.startTime ? { startTime: child.startTime } : {}) });
      queue.push(child.pid);
    }
  }
  return out;
}

/** Windows rows share the snapshot shape: the CIM table is the counterpart of one `ps` pass,
 *  and `created` plays exactly the role of the `lstart` column. */
export function win32RowsToPsRows(rows: Win32Row[]): PsRow[] {
  return rows.map((row) => ({
    pid: row.pid,
    ppid: row.ppid,
    ...(row.created ? { startTime: row.created } : {}),
  }));
}

/** Scans Linux `/proc/<pid>/stat` into `PsRow[]` with zero subprocesses. */
export function listProcfsRows(procRoot = "/proc"): PsRow[] {
  const rows: PsRow[] = [];
  for (const name of readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(join(procRoot, name, "stat"), "utf8");
    } catch {
      continue;
    }
    const parsed = parseProcStatIdentity(stat);
    if (!parsed) continue;
    rows.push({
      pid: parsed.pid,
      ppid: parsed.ppid,
      startTime: `proc:${parsed.startTicks}`,
    });
  }
  return rows;
}

export interface DescendantDeps {
  platform?: NodeJS.Platform;
  /** Linux procfs root seam (defaults to `/proc`; injectable so Linux `/proc` tests run on any OS). */
  procRoot?: string;
  /** Win32 table seam (tests inject a canned process table). */
  win32Table?: (deps?: Win32Deps) => Promise<Win32Row[]>;
  win32Deps?: Win32Deps;
}

/** One pass over the whole process table; [] when nothing could be read. Linux reads `/proc`
 *  directly (with `ps` fallback), macOS uses `ps`, and Windows uses the Win32_Process CIM query. */
export async function listDescendants(rootPid: number, deps: DescendantDeps = {}): Promise<ProcRef[]> {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    const rows = await (deps.win32Table ?? win32Table)(deps.win32Deps ?? {});
    return collectDescendants(rootPid, win32RowsToPsRows(rows));
  }
  if (platform === "linux") {
    try {
      const procRows = listProcfsRows(deps.procRoot ?? "/proc");
      if (procRows.length > 0) return collectDescendants(rootPid, procRows);
    } catch {
      // fall through to ps when /proc is unmounted
    }
  }
  const psEnv = { ...process.env, LC_ALL: "C", TZ: "UTC" };
  let output: string;
  try {
    ({ stdout: output } = await exec("ps", ["-axo", "pid=,ppid=,lstart="], { timeout: 5000, env: psEnv }));
  } catch {
    try {
      ({ stdout: output } = await exec("ps", ["-axo", "pid=,ppid="], { timeout: 5000, env: psEnv }));
    } catch {
      return []; // degrade: no snapshot is better than a wrong cleanup
    }
  }
  return collectDescendants(rootPid, parsePsRows(output));
}

export interface KillDeps {
  alive?: (pid: number) => boolean;
  startTime?: (pid: number) => string | undefined;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Grace between SIGTERM and the SIGKILL escalation. */
  graceMs?: number;
}

/**
 * Terminates the snapshot's orphans: SIGTERM first, SIGKILL after the grace period for
 * survivors. A pid is touched only while it is alive and (when a start time was recorded)
 * still the same process — the §9.3 pid-reuse guard. Returns the refs that were signalled.
 */
export async function killOrphans(refs: ProcRef[], deps: KillDeps = {}): Promise<ProcRef[]> {
  const alive = deps.alive ?? pidAlive;
  const readStart = deps.startTime
    ? (pid: number, _recorded?: string) => deps.startTime!(pid)
    : (pid: number, recorded?: string) => comparableProcessStartTime(pid, recorded);
  const kill = deps.kill ?? ((pid, signal) => terminateProcess(pid, signal));
  const stillOurs = (ref: ProcRef): boolean => {
    if (ref.pid <= 1 || ref.pid === process.pid) return false; // never signal init or ourselves
    if (!alive(ref.pid)) return false;
    if (ref.startTime !== undefined) return readStart(ref.pid, ref.startTime) === ref.startTime;
    return true;
  };
  const targets = refs.filter(stillOurs);
  for (const target of targets) {
    try {
      kill(target.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  if (targets.length === 0) return [];
  await new Promise((resolve) => setTimeout(resolve, deps.graceMs ?? 500));
  for (const survivor of targets.filter((ref) => stillOurs(ref))) {
    try {
      kill(survivor.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  return targets;
}
