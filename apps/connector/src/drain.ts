// ADR-0021 Decisions 2 & 3: Local drain coordination, active-work polling, semver same-major
// gating, quiet-hours evaluation, preflight checks, and Connector-local `autoUpgrade` ticks.
// Zero external dependencies; pure JS + Node built-ins (identical across macOS, Linux, Windows).
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type { WelcomeQuietHours } from "@isaac2ingrid/protocol";
import { defaultExec, type Exec } from "./service.ts";
import type { LocalStore } from "./store.ts";

export const DEFAULT_DRAIN_TIMEOUT_MS = 15 * 60_000;
export const AUTO_UPGRADE_DRAIN_TIMEOUT_MS = 30 * 60_000;
export const AUTO_UPGRADE_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
export const AUTO_UPGRADE_RETRY_BACKOFF_MS = 60 * 60_000;
export const DRAIN_DEADLINE_BUFFER_MS = 30_000;
export const INSTALL_PHASE_DRAIN_TTL_MS = 10 * 60_000;

/** Strict allowlist for `--version` / npm dist-tags (blocks leading `-`, whitespace, `npm:` aliases). */
export const SAFE_NPM_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/;
export const SAFE_NPM_TARGET_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/i;

/**
 * ADR-0021 review MF-2: Resolves npm's real `npm-cli.js` entry on native Windows so `npm view`,
 * `npm root -g`, and `npm install -g` run directly via `process.execPath` without `cmd.exe`
 * (avoiding both `spawn npm ENOENT` and shell argument injection).
 */
export function resolveWindowsNpmCliJs(opts: {
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
} = {}): string | null {
  const execPath = opts.execPath ?? process.execPath;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const candidates: string[] = [];
  const envNpmExec = env.npm_execpath?.trim();
  if (envNpmExec && /npm-cli\.js$/i.test(envNpmExec)) {
    candidates.push(envNpmExec);
  }
  candidates.push(join(dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"));
  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathEnv.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    if (exists(join(dir, "npm.cmd"))) {
      candidates.push(join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
    }
  }
  if (env.APPDATA) {
    candidates.push(join(env.APPDATA, "npm", "node_modules", "npm", "bin", "npm-cli.js"));
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** Cross-platform shell-free `Exec` that resolves `npm` to `[process.execPath, npm-cli.js]` on Windows. */
export const defaultNpmExec: Exec = async (file, args) => {
  if (process.platform === "win32" && file === "npm") {
    const npmCliJs = resolveWindowsNpmCliJs();
    if (!npmCliJs) {
      return {
        code: 127,
        stdout: "",
        stderr: "could not locate npm-cli.js next to node.exe or on PATH",
      };
    }
    return defaultExec(process.execPath, [npmCliJs, ...args]);
  }
  return defaultExec(file, args);
};

export const AUTO_UPGRADE_MODES = ["off", "notify", "drain"] as const;
export type AutoUpgradeMode = (typeof AUTO_UPGRADE_MODES)[number];

export function isAutoUpgradeMode(raw: unknown): raw is AutoUpgradeMode {
  return raw === "off" || raw === "notify" || raw === "drain";
}

export interface ActiveWorkItem {
  kind: "worker" | "hook" | "premerge" | "probe";
  id: string;
  detail: string;
}

export interface DaemonDrainControl {
  drainRequestedAt: number | null;
  drainDeadline: number | null;
  drainReason: string | null;
  activeWork: ActiveWorkItem[];
  activeWorkUpdatedAt: number | null;
}

export interface AutoUpgradeState {
  lastCheckAt: number | null;
  lastNotifiedVersion: string | null;
  availableVersion: string | null;
  lastAttemptAt: number | null;
}

export interface PendingUpgradeReport {
  from: string;
  to: string;
  durationMs: number;
  drainedWorkers: number;
  automatic: boolean;
  completedAt: number;
}

export class DrainTimeoutError extends Error {
  readonly code = "drain_timeout" as const;
  constructor(
    message: string,
    readonly remaining: ActiveWorkItem[],
    readonly elapsedMs: number,
  ) {
    super(message);
    this.name = "DrainTimeoutError";
  }
}

export class DrainCancelledError extends Error {
  readonly code = "drain_cancelled" as const;
  constructor(message = "drain was cancelled before active work reached zero") {
    super(message);
    this.name = "DrainCancelledError";
  }
}

/** Parses human durations like `30s`, `15m`, `2h`, `500ms` (bounded 100ms..24h). */
export function parseDurationMs(raw: string): number | null {
  const m = /^\s*(\d+)\s*(ms|s|m|h)\s*$/i.exec(raw);
  if (!m) return null;
  const amount = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const mult = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
  const total = amount * mult;
  if (total < 100 || total > 24 * 3_600_000) return null;
  return total;
}

export function formatDurationMs(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  if (clamped < 1_000) return "<1s";
  const totalSec = Math.round(clamped / 1_000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return { major, minor, patch, prerelease: m[4] ?? null };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

/**
 * ADR-0021 Decision 3: Automatic upgrades and update notices stay strictly within the same
 * major version (major-version upgrades always stay manual) and reject prerelease candidates.
 */
export function isSameMajorNewer(currentVersion: string, candidateVersion: string): boolean {
  const cur = parseSemver(currentVersion);
  const cand = parseSemver(candidateVersion);
  if (!cur || !cand) return false;
  if (cand.prerelease !== null) return false;
  if (cand.major !== cur.major) return false;
  return compareSemver(cand, cur) > 0;
}

/** DST-safe local quiet-hours check matching Steward's ADR-0015 quiet-policy semantics. */
export function isWithinQuietHours(
  quietHours: WelcomeQuietHours | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!quietHours || !quietHours.enabled) return false;
  let hour: number;
  try {
    const formatted = new Intl.DateTimeFormat("en-GB", {
      timeZone: quietHours.timeZone,
      hour: "2-digit",
      hour12: false,
    }).format(new Date(nowMs));
    const parsed = Number.parseInt(formatted, 10);
    hour = Number.isFinite(parsed) ? parsed % 24 : new Date(nowMs).getUTCHours();
  } catch {
    hour = new Date(nowMs).getUTCHours();
  }
  const { startHour, endHour } = quietHours;
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

/** ADR-0021 Decision 2 step 1: verify registry reachability and target version before touching drain state. */
export async function preflightPackageVersion(
  target: string,
  exec: Exec = defaultNpmExec,
): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
  if (!SAFE_NPM_TARGET_RE.test(target)) {
    return { ok: false, error: `invalid npm target '${target}'` };
  }
  const res = await exec("npm", ["view", target, "version"]);
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
    return { ok: false, error: `npm view ${target} version failed (${res.code}): ${detail}` };
  }
  const lines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const rawVersion = lines.at(-1) ?? "";
  // `npm view` occasionally wraps strings in single/double quotes when printing JSON-like output.
  const cleaned = rawVersion.replace(/^['"]|['"]$/g, "");
  if (!parseSemver(cleaned)) {
    return { ok: false, error: `npm view ${target} version returned unexpected output: ${rawVersion || "(empty)"}` };
  }
  return { ok: true, version: cleaned };
}

const ACTIVE_WORKER_SQL_STATES = new Set(["starting", "running", "recovering"]);
const SNAPSHOT_FRESHNESS_MS = 5_000;

/** Combines active workers from SQLite with the daemon's live hook/premerge/probe snapshot.
 *  When no daemon is running (`daemonRunning === false`), stale SQLite `running` rows left by
 *  `otto stop` or a prior crash have no live process to advance them and are not active work. */
export function collectCurrentActiveWork(
  store: LocalStore,
  daemonRunning: boolean,
  nowMs = Date.now(),
): ActiveWorkItem[] {
  if (!daemonRunning) return [];
  const out: ActiveWorkItem[] = [];
  const seenWorkerIds = new Set<string>();
  const control = store.getDrainControl();
  if (
    control &&
    control.activeWorkUpdatedAt !== null &&
    nowMs - control.activeWorkUpdatedAt <= SNAPSHOT_FRESHNESS_MS
  ) {
    for (const item of control.activeWork) {
      out.push(item);
      if (item.kind === "worker") seenWorkerIds.add(item.id);
    }
  }
  for (const w of store.listWorkers()) {
    if (!ACTIVE_WORKER_SQL_STATES.has(w.state)) continue;
    if (seenWorkerIds.has(w.workerId)) continue;
    seenWorkerIds.add(w.workerId);
    out.push({
      kind: "worker",
      id: w.workerId,
      detail: `${w.agent ?? "pi"} (${w.state})`,
    });
  }
  return out;
}

export function formatActiveWorkList(items: readonly ActiveWorkItem[]): string[] {
  if (items.length === 0) return ["active work: none"];
  return [
    `active work (${items.length}):`,
    ...items.map((item) => `  - [${item.kind}] ${item.id}: ${item.detail}`),
  ];
}

export interface WaitForDrainOptions {
  store: LocalStore;
  drainRequestedAt: number;
  timeoutMs: number;
  daemonRunning: boolean;
  pollMs?: number;
  /** Max time to wait for a live daemon to write its first post-drain active-work snapshot. */
  daemonAckGraceMs?: number;
  /** In-process live active-work reader (used by the daemon's own `autoUpgrade: "drain"`). */
  getLiveActiveWork?: () => ActiveWorkItem[];
  abortSignal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onProgress?: (items: ActiveWorkItem[]) => void;
  onHeartbeat?: (items: ActiveWorkItem[], remainingMs: number) => void;
  heartbeatMs?: number;
}

export interface WaitForDrainResult {
  drained: boolean;
  cancelled: boolean;
  remaining: ActiveWorkItem[];
  drainedWorkerCount: number;
  elapsedMs: number;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export async function waitForDrainZero(options: WaitForDrainOptions): Promise<WaitForDrainResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep
    ? (ms: number) => options.sleep!(ms)
    : (ms: number) => defaultSleep(ms, options.abortSignal);
  const pollMs = Math.max(5, options.pollMs ?? 500);
  const daemonAckGraceMs = options.daemonAckGraceMs ?? 2_500;
  const heartbeatMs = Math.max(1_000, options.heartbeatMs ?? 30_000);
  const startedAt = now();
  const deadline = options.drainRequestedAt + options.timeoutMs;
  const seenActiveWorkerIds = new Set<string>();
  let lastSig = "";
  let lastHeartbeatAt = startedAt;

  for (;;) {
    const currentNow = now();
    if (options.abortSignal?.aborted) {
      const remaining = options.getLiveActiveWork
        ? options.getLiveActiveWork()
        : collectCurrentActiveWork(options.store, options.daemonRunning, currentNow);
      return {
        drained: false,
        cancelled: true,
        remaining,
        drainedWorkerCount: seenActiveWorkerIds.size,
        elapsedMs: Math.max(0, currentNow - startedAt),
      };
    }

    const control = options.store.getDrainControl();
    if (!control || control.drainRequestedAt === null) {
      const remaining = options.getLiveActiveWork
        ? options.getLiveActiveWork()
        : collectCurrentActiveWork(options.store, options.daemonRunning, currentNow);
      // ADR-0021 review MF-6: if the deadline already elapsed when the daemon cleared the row,
      // treat this as a timeout (not external cancellation) so `--restart-on-timeout` and
      // remaining-work reporting remain deterministic.
      if (currentNow >= deadline) {
        return {
          drained: false,
          cancelled: false,
          remaining,
          drainedWorkerCount: seenActiveWorkerIds.size,
          elapsedMs: Math.max(0, currentNow - startedAt),
        };
      }
      return {
        drained: false,
        cancelled: true,
        remaining,
        drainedWorkerCount: seenActiveWorkerIds.size,
        elapsedMs: Math.max(0, currentNow - startedAt),
      };
    }

    const active = options.getLiveActiveWork
      ? options.getLiveActiveWork()
      : collectCurrentActiveWork(options.store, options.daemonRunning, currentNow);
    for (const item of active) {
      if (item.kind === "worker") seenActiveWorkerIds.add(item.id);
    }

    const sig = active.map((i) => `${i.kind}:${i.id}:${i.detail}`).join("|");
    if (sig !== lastSig) {
      lastSig = sig;
      lastHeartbeatAt = currentNow;
      options.onProgress?.(active);
    } else if (active.length > 0 && currentNow - lastHeartbeatAt >= heartbeatMs) {
      lastHeartbeatAt = currentNow;
      options.onHeartbeat?.(active, Math.max(0, deadline - currentNow));
    }

    const explicitAck =
      Boolean(options.getLiveActiveWork) ||
      !options.daemonRunning ||
      (control.activeWorkUpdatedAt !== null && control.activeWorkUpdatedAt > options.drainRequestedAt);

    if (explicitAck && active.length === 0) {
      return {
        drained: true,
        cancelled: false,
        remaining: [],
        drainedWorkerCount: seenActiveWorkerIds.size,
        elapsedMs: Math.max(0, currentNow - startedAt),
      };
    }

    if (currentNow >= deadline) {
      return {
        drained: false,
        cancelled: false,
        remaining: active,
        drainedWorkerCount: seenActiveWorkerIds.size,
        elapsedMs: Math.max(0, currentNow - startedAt),
      };
    }

    // Only allow grace-window fallback while strictly before `deadline` (prevents short timeouts
    // <= daemonAckGraceMs from falsely succeeding before a busy daemon acked drain).
    if (!explicitAck && currentNow - startedAt >= daemonAckGraceMs && active.length === 0) {
      return {
        drained: true,
        cancelled: false,
        remaining: [],
        drainedWorkerCount: seenActiveWorkerIds.size,
        elapsedMs: Math.max(0, currentNow - startedAt),
      };
    }

    const waitMs = Math.min(pollMs, Math.max(1, deadline - currentNow));
    await sleep(waitMs);
  }
}

export interface AutoUpgradeTickDeps {
  store: LocalStore;
  currentVersion: string;
  packageName: string;
  quietHours: WelcomeQuietHours | null;
  listActiveWork: () => ActiveWorkItem[];
  notifyStewardUpdate: (info: { current: string; latest: string }) => boolean;
  performDrainUpgrade: (targetVersion: string) => Promise<{ ok: boolean; from?: string; to?: string; error?: string }>;
  /** Optional readiness gate (e.g. online/welcomed check so offline daemons defer drain upgrades). */
  canRunDrainUpgrade?: () => boolean;
  exec?: Exec;
  now?: () => number;
  checkIntervalMs?: number;
  retryBackoffMs?: number;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

export type AutoUpgradeTickOutcome =
  | { action: "off" }
  | { action: "up_to_date"; checked: boolean }
  | { action: "preflight_failed"; error: string }
  | { action: "major_skipped"; latest: string }
  | { action: "notified"; latest: string }
  | { action: "deferred"; reason: "active_work" | "outside_quiet_hours" | "draining" | "backoff" | "offline"; latest: string }
  | { action: "upgraded"; from: string; to: string }
  | { action: "upgrade_failed"; latest: string; error: string };

/**
 * ADR-0021 Decision 3: Runs one Connector-local `autoUpgrade` evaluation cycle.
 * - `off`: does nothing.
 * - `notify`: runs daily preflight; notifies Steward once per newer same-major version.
 * - `drain`: runs daily preflight + notifies, AND triggers local drain upgrade ONLY when:
 *   (1) newer version is within the same major,
 *   (2) active work is zero at start,
 *   (3) inside deployment quiet hours when configured,
 *   (4) not already draining or inside retry backoff.
 */
export async function runAutoUpgradeTick(deps: AutoUpgradeTickDeps): Promise<AutoUpgradeTickOutcome> {
  if (!deps.store.isOpen) return { action: "off" };
  const mode = deps.store.getAutoUpgradeMode();
  if (mode === "off") return { action: "off" };

  const now = deps.now ?? Date.now;
  const nowMs = now();
  const checkIntervalMs = deps.checkIntervalMs ?? AUTO_UPGRADE_CHECK_INTERVAL_MS;
  const retryBackoffMs = deps.retryBackoffMs ?? AUTO_UPGRADE_RETRY_BACKOFF_MS;

  let state = deps.store.getAutoUpgradeState();
  let checked = false;
  const checkDue = state.lastCheckAt === null || nowMs - state.lastCheckAt >= checkIntervalMs;

  if (checkDue) {
    checked = true;
    const preflight = await preflightPackageVersion(`${deps.packageName}@latest`, deps.exec);
    if (!deps.store.isOpen) return { action: "off" };
    state = deps.store.setAutoUpgradeState({ lastCheckAt: nowMs });
    if (!preflight.ok) {
      deps.log?.("auto_upgrade_preflight_failed", { error: preflight.error });
      return { action: "preflight_failed", error: preflight.error };
    }
    const latest = preflight.version;
    const curSem = parseSemver(deps.currentVersion);
    const latSem = parseSemver(latest);
    if (curSem && latSem && latSem.major !== curSem.major && compareSemver(latSem, curSem) > 0) {
      deps.store.setAutoUpgradeState({ availableVersion: null });
      deps.log?.("auto_upgrade_major_skipped", { current: deps.currentVersion, latest });
      return { action: "major_skipped", latest };
    }
    if (!isSameMajorNewer(deps.currentVersion, latest)) {
      deps.store.setAutoUpgradeState({ availableVersion: null });
      return { action: "up_to_date", checked };
    }
    state = deps.store.setAutoUpgradeState({ availableVersion: latest });
  }

  const candidate = state.availableVersion;
  if (!candidate || !isSameMajorNewer(deps.currentVersion, candidate)) {
    return { action: "up_to_date", checked };
  }

  if (mode === "notify") {
    if (state.lastNotifiedVersion !== candidate) {
      const sent = deps.notifyStewardUpdate({ current: deps.currentVersion, latest: candidate });
      if (sent && deps.store.isOpen) {
        state = deps.store.setAutoUpgradeState({ lastNotifiedVersion: candidate });
      }
    }
    return { action: "notified", latest: candidate };
  }

  // mode === "drain" — re-check post-preflight conditions right before entering drain (Review S27).
  const checkNowMs = now();
  if (deps.canRunDrainUpgrade && !deps.canRunDrainUpgrade()) {
    return { action: "deferred", reason: "offline", latest: candidate };
  }
  if (deps.store.isDraining(checkNowMs)) {
    return { action: "deferred", reason: "draining", latest: candidate };
  }
  if (deps.listActiveWork().length > 0) {
    return { action: "deferred", reason: "active_work", latest: candidate };
  }
  if (
    deps.quietHours?.enabled &&
    deps.quietHours.startHour !== deps.quietHours.endHour &&
    !isWithinQuietHours(deps.quietHours, checkNowMs)
  ) {
    return { action: "deferred", reason: "outside_quiet_hours", latest: candidate };
  }
  if (state.lastAttemptAt !== null && checkNowMs - state.lastAttemptAt < retryBackoffMs) {
    return { action: "deferred", reason: "backoff", latest: candidate };
  }

  deps.store.setAutoUpgradeState({ lastAttemptAt: checkNowMs });
  deps.log?.("auto_upgrade_drain_start", { current: deps.currentVersion, target: candidate });
  const outcome = await deps.performDrainUpgrade(candidate);
  if (outcome.ok) {
    if (deps.store.isOpen) {
      deps.store.setAutoUpgradeState({ availableVersion: null });
    }
    return { action: "upgraded", from: outcome.from ?? deps.currentVersion, to: outcome.to ?? candidate };
  }
  deps.log?.("auto_upgrade_drain_failed", { target: candidate, error: outcome.error ?? "unknown" });
  return { action: "upgrade_failed", latest: candidate, error: outcome.error ?? "unknown" };
}
