// Launch resolution for an agent CLI (pi, claude) on native Windows. On POSIX the connector
// spawns the bare `pi` name and the kernel resolves it through PATH. Windows cannot do that
// twice over: npm-style installers put a `pi.cmd` batch shim on PATH, and Node refuses to
// spawn a `.cmd`/`.bat` without a shell (CVE-2024-27980 hardening), while spawning it *through*
// cmd.exe would re-quote our argv (probe/session paths, extension paths) and is the fragile
// path. So on Windows we resolve what the shim would have run — the real JavaScript entry —
// and spawn it with the connector's own node, keeping `stdio` pipes and argv byte-exact.
//
// Resolution is deliberately conservative: it only rewrites a single bare command name (the
// default `["pi"]`), never a path or an explicit argv prefix (tests, OTTO_PI_COMMAND).
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

/** How the final argv was obtained; logged and surfaced by `otto doctor`. `windows-unresolved`
 *  is a refusal rather than a launch (see `resolveExecutableLaunch`'s last resort). */
export type LaunchSource = "as-is" | "windows-node-entry" | "windows-exe" | "windows-unresolved";

export interface LaunchResolution {
  /** The argv prefix PiProcess should spawn (its own args are appended after this). */
  argv: string[];
  source: LaunchSource;
  /** The resolved file/command, for diagnostics. */
  detail?: string;
  /** Set when no spawnable argv exists. `argv` is then the untouched command and callers must
   *  not spawn it — the resolution is a diagnosis, not a launch. */
  error?: string;
}

export interface LaunchDeps {
  platform?: NodeJS.Platform;
  /** node used to run a resolved JS entry; default process.execPath. */
  nodePath?: string;
  env?: Record<string, string | undefined>;
  fileExists?: (path: string) => boolean;
  readFile?: (path: string) => string;
}

/** Environment variable holding an explicit argv prefix (whitespace-separated, double quotes
 *  honoured). It is the escape hatch for installs that are not on PATH; the connector never
 *  passes OTTO_* variables down to the agent child, so it cannot leak into a worker. */
export const PI_COMMAND_ENV = "OTTO_PI_COMMAND";

/** Splits an OTTO_PI_COMMAND value into argv, honouring double quotes around one argument. */
export function splitCommandLine(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      if (started) out.push(current);
      current = "";
      started = false;
      continue;
    }
    current += char;
    started = true;
  }
  if (started) out.push(current);
  return out;
}

/** The argv prefix from OTTO_PI_COMMAND, or undefined when unset/blank. */
export function piCommandFromEnv(env: Record<string, string | undefined> = process.env): string[] | undefined {
  const raw = env[PI_COMMAND_ENV];
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  const argv = splitCommandLine(raw).filter((part) => part.length > 0);
  return argv.length > 0 ? argv : undefined;
}

/** Windows executable search: every PATH directory that holds `<name><ext>` for one of the
 *  candidate extensions, in the order the extension list gives. No subprocess — a shim lookup
 *  must not cost a `where.exe` spawn on every doctor/launch. */
export function whichWindows(name: string, deps: LaunchDeps = {}): string[] {
  const env = deps.env ?? process.env;
  const exists = deps.fileExists ?? existsSync;
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  // npm/pnpm/pi-installer shims are .cmd (and .ps1 for PowerShell); a native build is .exe.
  // .cmd first because it is the one we can read the real JS entry out of; the resolver below
  // still prefers a native .exe, which needs no shim reading at all.
  const ordered = [".cmd", ".exe", ...extensions.map((e) => e.toLowerCase()).filter((e) => e !== ".cmd" && e !== ".exe")];
  const found: string[] = [];
  for (const dir of pathValue.split(";").filter(Boolean)) {
    const clean = dir.replace(/^"|"$/g, "");
    for (const ext of [...ordered, ""]) {
      const candidate = join(clean, `${name}${ext}`);
      if (!found.includes(candidate) && exists(candidate)) found.push(candidate);
    }
  }
  return found;
}

/** The `%~dp0` / `%dp0%` / `$basedir` root prefix a shim uses to locate its payload. */
const SHIM_ROOT = /^(?:%~?dp0%?|\$\{?basedir\}?)[\\/]?/i;

/** Resolves the real JavaScript entry a shim would run, or null when there is none (a native
 *  binary, an unreadable shim, or a target that does not exist on this machine). */
export function jsEntryFromShim(shimPath: string, deps: LaunchDeps = {}): string | null {
  const exists = deps.fileExists ?? existsSync;
  if (/\.(js|mjs|cjs)$/i.test(shimPath)) return exists(shimPath) ? shimPath : null;
  if (!exists(shimPath)) return null;

  let text: string;
  try {
    text = (deps.readFile ?? ((path: string) => readFileSync(path, "utf8")))(shimPath);
  } catch {
    return null;
  }
  const dir = dirname(shimPath);
  // Every quoted token that ends in a JS extension: npm's cmd-shim (`"%dp0%\node_modules\…"`),
  // pi's installer (`"%~dp0pi-launcher.js"`), and the POSIX sh shim (`"$basedir/pi-launcher.js"`).
  for (const match of text.matchAll(/"([^"\r\n]*?\.(?:js|mjs|cjs))"/gi)) {
    const token = match[1]!.trim();
    const rootless = token.replace(SHIM_ROOT, "");
    const full = isAbsolute(rootless) ? rootless : join(dir, rootless);
    if (exists(full)) return full;
  }
  return null;
}

/**
 * Turns a bare command name into an argv that Windows can actually spawn. Everything else —
 * an explicit argv prefix, a path, an `.exe` — is returned untouched, so tests and
 * OTTO_PI_COMMAND keep full control.
 */
export function resolveExecutableLaunch(command: string[], deps: LaunchDeps = {}): LaunchResolution {
  const name = command.length === 1 ? command[0] : undefined;
  if (!name || /[\\/]/.test(name) || /\.(js|mjs|cjs|exe|cmd|bat|ps1)$/i.test(name)) {
    return { argv: command, source: "as-is" };
  }
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return { argv: command, source: "as-is" };

  const nodePath = deps.nodePath ?? process.execPath;
  const candidates = whichWindows(name, deps);

  // A native standalone build: spawn it directly, argv byte-exact, no shell.
  for (const candidate of candidates) {
    if (/\.exe$/i.test(candidate)) return { argv: [candidate], source: "windows-exe", detail: candidate };
  }
  // The normal npm/pi-installer shape: read the real JS entry out of the shim and run it with
  // our own node (>=22.18 is already enforced for the connector, so the entry always loads).
  for (const candidate of candidates) {
    const entry = jsEntryFromShim(candidate, deps);
    if (entry) return { argv: [nodePath, entry], source: "windows-node-entry", detail: entry };
  }
  // Last resort: the shim exists but is not a native binary and its JS entry could not be read
  // (a `.bat` wrapper with its own logic, a PowerShell shim, a broken install). Refuse instead
  // of handing our argv to cmd.exe: Node cannot start a `.cmd`/`.bat` without a shell
  // (CVE-2024-27980), and `cmd /d /s /c <shim> <our args>` re-parses the whole command line —
  // which is how probe/session/extension paths get mangled, and how a task's text could reach
  // a shell. A refusal is diagnosable; a silently re-quoted spawn is not.
  const shim = candidates.find((candidate) => /\.(cmd|bat)$/i.test(candidate)) ?? candidates[0];
  if (shim) {
    return {
      argv: command,
      source: "windows-unresolved",
      detail: shim,
      error:
        `${shim} is not a native executable and its JavaScript entry could not be read; ` +
        `Node cannot start it without a shell (which would re-quote our arguments). ` +
        `Set ${PI_COMMAND_ENV} to the real entry instead — e.g. "node <path\\to\\pi-launcher.js>" — or install a native build.`,
    };
  }
  return { argv: command, source: "as-is" };
}

export interface LaunchCheck {
  ok: boolean;
  detail: string;
}

/**
 * Whether a resolved launch can actually be spawned on this machine. Windows needs this because
 * `spawn` there does no shell quoting of its own: a split-on-space mistake in OTTO_PI_COMMAND
 * ("C:\Program Files\...\node.exe" written without the inner quotes) leaves argv[0] as
 * `C:\Program` and the failure surfaces only as `spawn C:\Program ENOENT` inside a worker's
 * stderr log (2026-11-10). `otto status` / `otto doctor` call this to say so up front.
 * On POSIX the kernel resolves a bare name through PATH, so there is nothing to check here.
 */
export function checkLaunchSpawnable(argv: string[], deps: LaunchDeps = {}): LaunchCheck {
  const head = argv[0];
  if (!head) return { ok: false, detail: "empty argv" };
  const exists = deps.fileExists ?? existsSync;
  // A path (absolute or relative) is checked directly — this is the truncated-path case.
  if (/[\\/]/.test(head)) {
    return exists(head) ? { ok: true, detail: head } : { ok: false, detail: `no such file: ${head}` };
  }
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return { ok: true, detail: `${head} (PATH)` };
  const found = whichWindows(head, deps);
  if (found.length === 0) return { ok: false, detail: `not on PATH: ${head}` };
  // A bare name is only spawnable if a native executable answers to it. A `.cmd`/`.bat` shim
  // is on PATH and still unspawnable (Node refuses it without a shell), which is exactly the
  // mistake this check exists to catch before a task is dispatched.
  const exe = found.find((candidate) => /\.exe$/i.test(candidate));
  if (!exe) return { ok: false, detail: `only a shim on PATH: ${found[0]}` };
  return { ok: true, detail: exe };
}

/**
 * The verdict for a *resolved* launch. A refusal carried by the resolution outranks the argv
 * probe: a batch shim nobody can read reports as "on PATH", so the probe alone would call it
 * healthy. `otto status` / `otto doctor` / the daemon boot line all ask this.
 */
export function launchCheck(resolution: LaunchResolution, deps: LaunchDeps = {}): LaunchCheck {
  if (resolution.error) return { ok: false, detail: resolution.error };
  return checkLaunchSpawnable(resolution.argv, deps);
}

const DEFAULT_POSIX_PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export function isExecutableFile(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (platform === "win32") return existsSync(candidate) && !statSync(candidate).isDirectory();
    accessSync(candidate, constants.X_OK);
    return !statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

export function findPosixExecutableOnPath(name: string, pathEnv: string = process.env.PATH ?? DEFAULT_POSIX_PATH): string | null {
  for (const rawDir of pathEnv.split(":")) {
    const clean = rawDir.trim();
    if (!clean) continue;
    const candidate = join(clean, name);
    if (isExecutableFile(candidate, "linux")) return candidate;
  }
  return null;
}

/** Zero-subprocess spawnability check shared by `otto status` and `otto account list`. */
export function isResolvedLaunchExecutable(resolution: LaunchResolution, pathEnv?: string): boolean {
  const head = resolution.argv[0];
  if (resolution.error || !head) return false;
  if (/[\\/]/.test(head)) return isExecutableFile(head);
  if (process.platform === "win32") return launchCheck(resolution).ok;
  return findPosixExecutableOnPath(head, pathEnv) !== null;
}
