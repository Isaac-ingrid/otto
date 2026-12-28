// `otto upgrade` (issue #26): replace the npm package and restart the background service.
//
// The upgrade always ends with the service running the code from the global npm install, so
// an npx-launched `connect` becomes a durable global install on first upgrade. The process
// running `upgrade` is by definition the OLD code — it cannot write the new version's assets.
// The restarted daemon runs the new package and calls installAssets() at boot, which writes
// the new versioned extension/prompt files under ~/.otto/ (old versions stay on disk for
// sessions still referencing them).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_DRAIN_TIMEOUT_MS,
  DRAIN_DEADLINE_BUFFER_MS,
  DrainCancelledError,
  DrainTimeoutError,
  INSTALL_PHASE_DRAIN_TTL_MS,
  SAFE_NPM_VERSION_RE,
  defaultNpmExec,
  formatActiveWorkList,
  formatDurationMs,
  parseSemver,
  preflightPackageVersion,
  waitForDrainZero,
  type ActiveWorkItem,
} from "./drain.ts";
import type { Exec, ServiceInstaller } from "./service.ts";
import type { LocalStore } from "./store.ts";

export const PACKAGE_NAME = "@isaac2ingrid/otto";

export interface UpgradeOptions {
  /** Explicit version; default "latest". */
  version?: string;
  currentVersion: string;
  exec?: Exec;
  /** Rebuilds the service for the newly installed entry path (new global root after upgrade). */
  getService: (entryPath: string) => ServiceInstaller | null;
  /** The bin wrapper this process is running from. */
  currentEntry: string;
  /** Reads the installed package's version (package.json) for the report. */
  readVersion?: (pkgRoot: string) => string | null;
  /** Optional callback run after `npm install -g` succeeds and right before restarting the service. */
  onBeforeRestart?: (meta: { from: string; to: string; entryPath: string }) => void;
}

export interface DrainUpgradeOptions extends UpgradeOptions {
  store: LocalStore;
  /** Drain timeout in ms; default 15m for manual CLI, 30m for auto-upgrade. */
  timeoutMs?: number;
  /** If true, proceed with install + restart even when drain times out (relying on `--resume`). */
  restartOnTimeout?: boolean;
  /** Whether the background daemon is currently running. */
  daemonRunning?: boolean;
  /** Optional reason recorded in `daemon_control.drainReason`. */
  drainReason?: string;
  /** Optional in-process live active-work reader (used by the daemon's own `autoUpgrade: "drain"`). */
  getLiveActiveWork?: () => ActiveWorkItem[];
  /** Optional abort signal (e.g. CLI SIGINT/SIGTERM) to cancel drain cleanly. */
  abortSignal?: AbortSignal;
  /** Pre-resolved target version from an earlier preflight (skips redundant `npm view` — Review S27). */
  preflightResolvedVersion?: string;
  /** Optional callback fired right before Step 5 (`npm install -g`) starts so Ctrl+C won't clear drain mid-install. */
  onInstallStart?: () => void;
  /**
   * ADR-0021 review MF-1: when running inside the daemon process itself (`autoUpgrade: "drain"`),
   * delegate unit rewrite + restart to a detached helper process instead of self-killing via
   * `launchctl bootout` or `taskkill /T /F`. Returning `true` keeps the bounded `upgrade_installing`
   * drain row until the newly booted daemon clears it on startup.
   */
  detachedRestart?: (meta: {
    entryPath: string;
    from: string;
    to: string;
    elapsedMs: number;
    drainedWorkers: number;
    drained: boolean;
  }) => Promise<boolean>;
  /** Test seams. */
  pollMs?: number;
  daemonAckGraceMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called after `npm install -g` succeeds, right before clearing the drain row & restarting. */
  onBeforeDrainRestart?: (meta: {
    from: string;
    to: string;
    entryPath: string;
    elapsedMs: number;
    drainedWorkers: number;
    drained: boolean;
  }) => void;
}

export interface UpgradeResult {
  from: string;
  to: string;
  entryPath: string;
  /** True when a background service existed and was reinstalled/restarted. */
  serviceRestarted: boolean;
}

export interface DrainUpgradeResult extends UpgradeResult {
  drained: boolean;
  timedOut: boolean;
  drainedWorkers: number;
  elapsedMs: number;
}

export function readPackageVersion(pkgRoot: string): string | null {
  const pkgPath = join(pkgRoot, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    return (JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

export async function runUpgrade(print: (line: string) => void, options: UpgradeOptions): Promise<UpgradeResult> {
  const exec = options.exec ?? defaultNpmExec;
  if (options.version !== undefined && !SAFE_NPM_VERSION_RE.test(options.version)) {
    throw new Error(`invalid version '${options.version}'`);
  }
  const target = options.version ? `${PACKAGE_NAME}@${options.version}` : `${PACKAGE_NAME}@latest`;

  const rootRes = await exec("npm", ["root", "-g"]);
  if (rootRes.code !== 0) throw new Error(`npm root -g failed: ${rootRes.stderr.trim()}`);
  const npmRoot = rootRes.stdout.trim();
  if (!npmRoot) throw new Error("npm root -g returned an empty path");

  print(`installing ${target} globally...`);
  const install = await exec("npm", ["install", "-g", target]);
  if (install.code !== 0) {
    throw new Error(`npm install -g ${target} failed (${install.code}): ${install.stderr.trim()}`);
  }

  const pkgRoot = join(npmRoot, PACKAGE_NAME);
  const entryPath = join(pkgRoot, "bin", "otto.js");
  if (!existsSync(entryPath)) {
    throw new Error(`npm reported success but ${entryPath} is missing; install layout unexpected`);
  }
  const to = options.readVersion?.(pkgRoot) ?? readPackageVersion(pkgRoot);
  if (!to) throw new Error(`could not read the installed version from ${join(pkgRoot, "package.json")}`);

  options.onBeforeRestart?.({ from: options.currentVersion, to, entryPath });

  // Restart the service against the (possibly new) entry path. install() rewrites the unit
  // and reloads it; the fresh daemon writes the new versioned assets on boot. A service the
  // user stopped stays stopped: reinstall the unit, then stop it again.
  let serviceRestarted = false;
  const installer = options.getService(entryPath);
  if (installer) {
    const status = await installer.status();
    if (status.installed) {
      await installer.install();
      if (status.running) {
        // launchd's install() already bootouts and bootstraps the new plist; Windows's
        // lock-preserving install() and systemd's `enable --now` leave an already-running
        // daemon in place, so explicit restart() brings up the newly installed binary.
        if (installer.kind !== "launchd") {
          await installer.restart();
        }
        serviceRestarted = true;
        print("background service updated and restarted");
      } else {
        await installer.stop();
        print("background service updated (it was stopped; still stopped)");
      }
    } else {
      print("no installed background service to restart (it will run on next `connect`)");
    }
  } else {
    print("no background service support on this platform");
  }
  print(`upgraded ${options.currentVersion} → ${to}`);

  return { from: options.currentVersion, to, entryPath, serviceRestarted };
}

/**
 * ADR-0021 Decision 2: 5-step low-interruption upgrade:
 * 1. Preflight (`npm view @isaac2ingrid/otto@<target> version`) — failure leaves daemon untouched.
 * 2. Drain (write `daemon_control` row; daemon announces `draining` and lists active work).
 * 3. Wait until active work is zero or timeout.
 * 4. Timeout: cancel drain & throw DrainTimeoutError without installing (unless `restartOnTimeout`).
 * 5. Install (`npm install -g`), clear drain row, reinstall unit & restart.
 */
export async function runDrainUpgrade(
  print: (line: string) => void,
  options: DrainUpgradeOptions,
): Promise<DrainUpgradeResult> {
  const exec = options.exec ?? defaultNpmExec;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  if (options.version !== undefined && !SAFE_NPM_VERSION_RE.test(options.version)) {
    throw new Error(`invalid version '${options.version}'`);
  }
  const target = options.version ? `${PACKAGE_NAME}@${options.version}` : `${PACKAGE_NAME}@latest`;
  const startedAt = now();
  const daemonRunning = options.daemonRunning ?? true;

  // Step 1: Preflight before touching daemon_control (skip redundant `npm view` when caller already resolved it).
  let resolvedVersion: string;
  if (options.preflightResolvedVersion && SAFE_NPM_VERSION_RE.test(options.preflightResolvedVersion)) {
    resolvedVersion = options.preflightResolvedVersion;
    print(`preflight ok (cached): ${target} resolves to v${resolvedVersion}`);
  } else {
    print(`preflight: checking ${target}...`);
    const preflight = await preflightPackageVersion(target, exec);
    if (!preflight.ok) {
      throw new Error(preflight.error);
    }
    resolvedVersion = preflight.version;
    print(`preflight ok: ${target} resolves to v${resolvedVersion}`);
  }
  // Review S27: skip draining & reinstalling when already on the resolved version (unless a different explicit version was requested).
  if (!options.version && resolvedVersion === options.currentVersion) {
    print(`already up to date (v${options.currentVersion}); skipping drain and reinstall`);
    return {
      from: options.currentVersion,
      to: resolvedVersion,
      entryPath: options.currentEntry,
      serviceRestarted: false,
      drained: true,
      timedOut: false,
      drainedWorkers: 0,
      elapsedMs: Math.max(0, now() - startedAt),
    };
  }
  // Lock Step 5 install to the exact resolved version so a dist-tag (e.g. @latest) cannot
  // silently advance to a new major version while waiting for active work to drain (SF-5).
  const lockedVersion = !options.version || !parseSemver(options.version) ? resolvedVersion : options.version;

  let waitRes = {
    drained: true,
    cancelled: false,
    remaining: [] as ActiveWorkItem[],
    drainedWorkerCount: 0,
    elapsedMs: 0,
  };
  const drainRequestedAt = now();

  if (daemonRunning) {
    // Step 2: Set drain row so the daemon announces `draining` to Steward and stops taking new work.
    // Buffer SQLite's `drainDeadline` slightly past `timeoutMs` so the daemon's 1s poll never clears
    // the row before `waitForDrainZero` settles Step 4 (MF-6).
    const drainDeadline = drainRequestedAt + timeoutMs + DRAIN_DEADLINE_BUFFER_MS;
    options.store.requestDrain({
      reason: options.drainReason ?? "upgrade",
      deadline: drainDeadline,
      requestedAt: drainRequestedAt,
    });
    print(`drain requested (timeout ${formatDurationMs(timeoutMs)}); waiting for active work to finish...`);

    // Step 3: Wait until active work reaches zero or timeout.
    waitRes = await waitForDrainZero({
      store: options.store,
      drainRequestedAt,
      timeoutMs,
      daemonRunning: true,
      pollMs: options.pollMs,
      daemonAckGraceMs: options.daemonAckGraceMs,
      getLiveActiveWork: options.getLiveActiveWork,
      abortSignal: options.abortSignal,
      now,
      sleep: options.sleep,
      onProgress: (items) => {
        for (const line of formatActiveWorkList(items)) print(line);
      },
      onHeartbeat: (items, remainingMs) => {
        print(`drain: still waiting (${items.length} active, ${formatDurationMs(remainingMs)} until timeout)`);
      },
    });

    if (waitRes.cancelled) {
      if (options.abortSignal?.aborted) {
        options.store.clearDrain();
      }
      throw new DrainCancelledError();
    }

    // Step 4: Timeout handling — by default cancel drain and exit non-zero WITHOUT installing.
    if (!waitRes.drained) {
      if (!options.restartOnTimeout) {
        options.store.clearDrain();
        print(`drain timed out after ${formatDurationMs(waitRes.elapsedMs)}; drain cancelled and nothing was installed`);
        for (const line of formatActiveWorkList(waitRes.remaining)) print(line);
        print("next steps: retry with `--timeout <dur>`, or pass `--restart-on-timeout` to proceed after timeout");
        throw new DrainTimeoutError(
          `drain timed out after ${formatDurationMs(waitRes.elapsedMs)} with ${waitRes.remaining.length} active item(s); nothing was installed`,
          waitRes.remaining,
          waitRes.elapsedMs,
        );
      }
      print(
        `drain timed out after ${formatDurationMs(waitRes.elapsedMs)} with ${waitRes.remaining.length} active item(s); continuing due to --restart-on-timeout`,
      );
    } else {
      print(`drain complete (${formatDurationMs(waitRes.elapsedMs)}); installing ${PACKAGE_NAME}@${lockedVersion}...`);
    }
  } else {
    print(`daemon is not running; installing ${PACKAGE_NAME}@${lockedVersion} directly...`);
  }

  // Step 5: Keep drain active during `npm install -g` with a bounded safety deadline (never null,
  // so a SIGKILL / power loss mid-install cannot wedge the machine in draining forever — MF-7).
  if (daemonRunning) {
    options.store.requestDrain({
      reason: "upgrade_installing",
      deadline: now() + INSTALL_PHASE_DRAIN_TTL_MS,
      requestedAt: drainRequestedAt,
    });
  }
  options.onInstallStart?.();
  let drainCleared = !daemonRunning;
  let packageUpdated = false;
  try {
    if (options.detachedRestart) {
      const rootRes = await exec("npm", ["root", "-g"]);
      if (rootRes.code !== 0) throw new Error(`npm root -g failed: ${rootRes.stderr.trim()}`);
      const npmRoot = rootRes.stdout.trim();
      if (!npmRoot) throw new Error("npm root -g returned an empty path");

      const installTarget = `${PACKAGE_NAME}@${lockedVersion}`;
      print(`installing ${installTarget} globally...`);
      const install = await exec("npm", ["install", "-g", installTarget]);
      if (install.code !== 0) {
        throw new Error(`npm install -g ${installTarget} failed (${install.code}): ${install.stderr.trim()}`);
      }

      const pkgRoot = join(npmRoot, PACKAGE_NAME);
      const entryPath = join(pkgRoot, "bin", "otto.js");
      if (!existsSync(entryPath)) {
        throw new Error(`npm reported success but ${entryPath} is missing; install layout unexpected`);
      }
      const to = options.readVersion?.(pkgRoot) ?? readPackageVersion(pkgRoot);
      if (!to) throw new Error(`could not read the installed version from ${join(pkgRoot, "package.json")}`);
      packageUpdated = true;

      const elapsedMs = Math.max(0, now() - startedAt);
      options.onBeforeDrainRestart?.({
        from: options.currentVersion,
        to,
        entryPath,
        elapsedMs,
        drainedWorkers: waitRes.drainedWorkerCount,
        drained: waitRes.drained,
      });
      const serviceRestarted = await options.detachedRestart({
        entryPath,
        from: options.currentVersion,
        to,
        elapsedMs,
        drainedWorkers: waitRes.drainedWorkerCount,
        drained: waitRes.drained,
      });
      if (!serviceRestarted) {
        options.store.clearDrain();
        drainCleared = true;
      } else {
        // Keep the bounded `upgrade_installing` drain row until the newly booted daemon clears it
        // on startup, eliminating the premature `draining: false` window before the old daemon exits.
        drainCleared = true;
      }
      print(`upgraded ${options.currentVersion} → ${to}`);
      return {
        from: options.currentVersion,
        to,
        entryPath,
        serviceRestarted,
        drained: waitRes.drained,
        timedOut: !waitRes.drained,
        drainedWorkers: waitRes.drainedWorkerCount,
        elapsedMs: Math.max(0, now() - startedAt),
      };
    }

    const result = await runUpgrade(print, {
      version: lockedVersion,
      currentVersion: options.currentVersion,
      exec,
      getService: options.getService,
      currentEntry: options.currentEntry,
      readVersion: options.readVersion,
      onBeforeRestart: ({ from, to, entryPath }) => {
        packageUpdated = true;
        const elapsedMs = Math.max(0, now() - startedAt);
        options.onBeforeDrainRestart?.({
          from,
          to,
          entryPath,
          elapsedMs,
          drainedWorkers: waitRes.drainedWorkerCount,
          drained: waitRes.drained,
        });
      },
    });
    // Review S22: clear `upgrade_installing` AFTER `installer.install()` + `restart()` complete
    // so the old daemon cannot broadcast `draining: false` and spawn new workers while restarting.
    if (!drainCleared) {
      options.store.clearDrain();
      drainCleared = true;
    }
    return {
      ...result,
      drained: waitRes.drained,
      timedOut: !waitRes.drained,
      drainedWorkers: waitRes.drainedWorkerCount,
      elapsedMs: Math.max(0, now() - startedAt),
    };
  } catch (err) {
    // Review MF-2: NEVER clear `upgrade_installing` if interrupted by Ctrl+C mid-install OR
    // after `npm install -g` already modified disk files (keep the bounded 10m TTL active so
    // the old daemon does not spawn workers against half-replaced or newer package files).
    if (!drainCleared && !options.abortSignal?.aborted && !packageUpdated) {
      options.store.clearDrain();
    }
    throw err;
  }
}
