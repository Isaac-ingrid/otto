// Unified bounded child-process execution (F11 / Feature F6).
//
// Centralizes:
// - Shell-free execution (`shell: false`) with Windows `.cmd`/`.bat` JS-entry shim resolution
//   via `resolveExecutableLaunch` (so `pnpm` / `npm` / `vitest` work on Windows without cmd.exe).
// - Scrubbed `childEnv` (all `OTTO_*` removed) + optional proxy env + node PATH injection.
// - Immediate stdin EOF (`stdio: ["ignore", "pipe", "pipe"]`).
// - Hard timeout & AbortSignal with full descendant process-tree termination (`listDescendants`
//   + `terminateProcess` + `killOrphans`) and explicit stdio pipe destruction so grandchildren
//   holding open FDs can never hang settlement.
// - Bounded output capture + centralized secret redaction (including recursive JSON redaction).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute } from "node:path";
import { killOrphans, listDescendants } from "./descendants.ts";
import { terminateProcess } from "./kill.ts";
import { childEnv } from "./pi-adapter.ts";
import { jsEntryFromShim, resolveExecutableLaunch, type LaunchDeps } from "./pi-launch.ts";
import { proxyEnvFor, type ProxyConfig } from "./proxy.ts";
import { redactText } from "./redact.ts";

export interface BoundedChildOptions {
  /** Executable name or path (never run through a shell). */
  command: string;
  args?: readonly string[];
  cwd: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  proxy?: ProxyConfig | null;
  extraEnv?: Record<string, string | undefined>;
  /** Prepend `dirname(process.execPath)` to PATH so Node-based shims always find node. */
  ensureNodeInPath?: boolean;
  /** Secret literals scrubbed from stdout/stderr/error text. */
  extraSecrets?: readonly string[];
  abortSignal?: AbortSignal;
  /**
   * N14: allow resolving Windows npm-style .cmd tool shims (like pnpm.cmd in gate-check).
   * Off by default so hooks/probes never silently extract an unapproved .js file from a custom .cmd/.bat script.
   */
  allowWindowsCmdShim?: boolean;
}

export interface BoundedChildResult {
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  combined: string;
  /** Set when spawn/shim resolution failed before exit. */
  errorMessage?: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const PIPE_SETTLE_GRACE_MS = 500;

/** Recursively redacts secret literals and token shapes inside arbitrary JSON-like structures. */
export function redactValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value, secrets);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactValue(v, secrets, depth + 1);
  }
  return out;
}

export interface KillProcessTreeOptions {
  /** When true on POSIX, also signals `-pid` to reap the entire detached process group atomically. */
  killProcessGroup?: boolean;
  /** Grace window between SIGTERM and SIGKILL on recorded descendants (default 50ms). */
  graceMs?: number;
}

/** Kills `pid` (its POSIX process group when requested) and all recorded descendants. */
export async function killProcessTree(
  pid: number | undefined,
  options: KillProcessTreeOptions = {},
): Promise<void> {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    // On Windows, terminateProcess(..., "SIGKILL") runs `taskkill /PID <pid> /T /F`
    // synchronously — killing the full process tree without a slow PowerShell CIM round-trip.
    try {
      terminateProcess(pid, "SIGKILL");
    } catch {
      // already exited
    }
    return;
  }
  const descendants = await listDescendants(pid).catch(() => []);
  if (options.killProcessGroup && pid > 1) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // process group already gone or not group leader
    }
  }
  try {
    terminateProcess(pid, "SIGKILL");
  } catch {
    // already exited
  }
  if (descendants.length > 0) {
    await killOrphans(descendants, { graceMs: options.graceMs ?? 50 }).catch(() => []);
  }
}

/** Resolves a bare executable, optional Windows .cmd tool shim, or JS script into a shell-free spawnable `[bin, ...prefixArgs]`. */
export function resolveBoundedCommand(
  command: string,
  env: Record<string, string | undefined>,
  deps: Omit<LaunchDeps, "env"> & { allowWindowsCmdShim?: boolean } = {},
): { ok: true; bin: string; prefixArgs: string[] } | { ok: false; error: string } {
  const nodePath = deps.nodePath ?? process.execPath;
  const platform = deps.platform ?? process.platform;
  const allowShim = deps.allowWindowsCmdShim === true;
  if (/\.(?:mjs|cjs|js)$/i.test(command)) {
    return { ok: true, bin: nodePath, prefixArgs: [command] };
  }
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(command)) {
    if (!allowShim) {
      return {
        ok: false,
        error: `Refused Windows batch script '${command}': .cmd/.bat shim extraction is disabled; use .mjs/.js or a native executable.`,
      };
    }
    const entry = jsEntryFromShim(command, { ...deps, env });
    if (entry) return { ok: true, bin: nodePath, prefixArgs: [entry] };
    return {
      ok: false,
      error: `Refused Windows batch shim '${command}': no JavaScript entry found, and shell execution is disabled.`,
    };
  }
  const resolution = resolveExecutableLaunch([command], { ...deps, env });
  if (resolution.error) {
    return {
      ok: false,
      error: `Refused non-native Windows shim '${command}' (${resolution.detail ?? "unresolved"}): no JavaScript entry found, and shell execution is disabled.`,
    };
  }
  if (platform === "win32" && !allowShim && resolution.source === "windows-node-entry") {
    return {
      ok: false,
      error: `Refused Windows batch shim '${command}': .cmd/.bat shim extraction is disabled; use .mjs/.js or a native executable.`,
    };
  }
  const [bin, ...prefixArgs] = resolution.argv;
  if (!bin) return { ok: false, error: "Empty command" };
  return { ok: true, bin, prefixArgs };
}

/** Runs one bounded, shell-free child process with scrubbed env, process-tree timeout cleanup, and redaction. */
export async function runBoundedChild(opts: BoundedChildOptions): Promise<BoundedChildResult> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const secrets = opts.extraSecrets ?? [];
  if (opts.abortSignal?.aborted) {
    return {
      ok: false,
      exitCode: 130,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      combined: "",
    };
  }

  const envExtra: Record<string, string | undefined> = {
    ...(opts.proxy ? proxyEnvFor(opts.proxy) : {}),
    ...(opts.extraEnv ?? {}),
  };
  if (opts.ensureNodeInPath !== false) {
    const nodeBinDir = dirname(process.execPath);
    const currentPath = envExtra.PATH ?? process.env.PATH ?? process.env.Path ?? "/usr/local/bin:/usr/bin:/bin";
    const mergedPath = currentPath.split(delimiter).includes(nodeBinDir)
      ? currentPath
      : `${nodeBinDir}${delimiter}${currentPath}`;
    envExtra.PATH = mergedPath;
  }
  const env = childEnv(process.env, envExtra);

  const resolved = resolveBoundedCommand(opts.command, env, { allowWindowsCmdShim: opts.allowWindowsCmdShim });
  if (!resolved.ok) {
    return {
      ok: false,
      exitCode: 126,
      timedOut: false,
      aborted: false,
      durationMs: Math.max(0, Date.now() - startedAt),
      stdout: "",
      stderr: "",
      combined: redactText(resolved.error, secrets),
      errorMessage: redactText(resolved.error, secrets),
    };
  }

  const spawnBin = resolved.bin;
  const spawnArgs = [...resolved.prefixArgs, ...(opts.args ?? [])];

  const useProcessGroup = process.platform !== "win32";

  return new Promise<BoundedChildResult>((resolveResult) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let spawnErrMsg: string | undefined;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let graceTimer: NodeJS.Timeout | undefined;
    let killTreePromise: Promise<void> | undefined;

    const child = spawn(spawnBin, spawnArgs, {
      cwd: opts.cwd,
      env,
      shell: false,
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const appendBounded = (chunks: Buffer[], current: number, chunk: Buffer): number => {
      if (current >= maxBytes) return current;
      const remaining = maxBytes - current;
      chunks.push(chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining));
      return current + Math.min(chunk.byteLength, remaining);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      outBytes = appendBounded(outChunks, outBytes, buf);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      errBytes = appendBounded(errChunks, errBytes, buf);
    });

    const finalize = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      opts.abortSignal?.removeEventListener("abort", onAbort);

      const rawOut = Buffer.concat(outChunks).toString("utf8");
      const rawErr = Buffer.concat(errChunks).toString("utf8");
      const stdout = redactText(rawOut, secrets);
      const stderr = redactText(rawErr, secrets);
      const rawCombined = [rawOut.trim(), rawErr.trim(), spawnErrMsg ?? ""].filter(Boolean).join("\n");
      const combined = redactText(rawCombined, secrets);
      const exitCode = timedOut ? 124 : aborted ? 130 : typeof code === "number" ? code : 1;
      const ok = !timedOut && !aborted && !spawnErrMsg && exitCode === 0;

      resolveResult({
        ok,
        exitCode,
        timedOut,
        aborted,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdout,
        stderr,
        combined,
        ...(spawnErrMsg ? { errorMessage: redactText(spawnErrMsg, secrets) } : {}),
      });
    };

    const forceTerminate = (why: "timeout" | "abort"): void => {
      if (settled) return;
      if (why === "timeout") timedOut = true;
      else aborted = true;
      const pid = child.pid;
      // Destroy stdio streams immediately so orphaned grandchildren keeping FDs open cannot block exit.
      child.stdout?.destroy();
      child.stderr?.destroy();
      killTreePromise ??= killProcessTree(pid, {
        killProcessGroup: useProcessGroup,
        graceMs: 25,
      }).finally(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      });
      // Safety net: even if the OS delays emitting 'close' after SIGKILL, never hang forever.
      if (!graceTimer) {
        graceTimer = setTimeout(() => finalize(why === "timeout" ? 124 : 130), PIPE_SETTLE_GRACE_MS);
        graceTimer.unref?.();
      }
    };

    child.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      const baseMsg = err instanceof Error ? err.message : String(err);
      if (code === "EACCES") {
        spawnErrMsg = `${baseMsg} (ensure executable permission with 'chmod +x')`;
      } else if (code === "ENOENT" && isAbsolute(spawnBin) && existsSync(spawnBin)) {
        spawnErrMsg = `${baseMsg} (script exists on disk; check its '#!' shebang interpreter path and ensure LF line endings)`;
      } else {
        spawnErrMsg = baseMsg;
      }
      finalize(1);
    });

    child.once("close", (code) => {
      if (killTreePromise) {
        // Ensure full descendant/process-group cleanup finishes before resolving so callers
        // (such as worktree rollback after setup_hook timeout) never race live grandchildren.
        void killTreePromise.finally(() => finalize(code));
        return;
      }
      finalize(code);
    });

    const timer = setTimeout(() => forceTerminate("timeout"), timeoutMs);
    timer.unref?.();

    const onAbort = (): void => forceTerminate("abort");
    if (opts.abortSignal?.aborted) {
      forceTerminate("abort");
    } else {
      opts.abortSignal?.addEventListener("abort", onAbort, { once: true });
    }
  });
}
