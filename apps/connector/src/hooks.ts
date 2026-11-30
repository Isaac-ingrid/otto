// Locally approved worktree lifecycle hooks (ADR-0022 Decisions 3 & 4; Plan §5 / Stage 2).
//
// Trust boundary:
// - Hook configuration lives exclusively in LocalStore (`connector.sqlite` `repo` table),
//   settable only via the machine-local `otto repo-config` CLI.
// - Entry scripts must reside strictly inside `<stateDir>/hooks` (resolved with realpathSync
//   to defeat `..` traversal and symlinks pointing into a repository or elsewhere on disk).
// - `--approve-hooks` binds SHA-256(canonicalHookSpec + "\0" + setupBytes + "\0" + archiveBytes).
//   Every runtime invocation recomputes the digest against live disk bytes before spawning.
// - Execution uses `execFile` with argument array `[]` (never `shell: true`), immediate stdin
//   EOF, `childEnv` credential scrubbing (`OTTO_*` stripped), bounded timeout, and redacted
//   tails written to `<stateDir>/logs/hook-<workerId>.log`.
import { createHash, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { runBoundedChild } from "./bounded-child.ts";
import type { ProxyConfig } from "./proxy.ts";
import { redactText } from "./redact.ts";

export const DEFAULT_HOOK_TIMEOUT_MS = 180_000;
export const MAX_HOOK_LOG_CHARS = 16_384;
const MAX_HOOK_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_HOOK_ERROR_CHARS = 320;

export type HookPhase = "setup" | "archive";

export interface RepoHooksConfig {
  readonly setupHook: string | null;
  readonly archiveHook: string | null;
  readonly hookApprovedSha256: string | null;
  readonly hookApprovedAt: number | null;
}

export const EMPTY_REPO_HOOKS: RepoHooksConfig = {
  setupHook: null,
  archiveHook: null,
  hookApprovedSha256: null,
  hookApprovedAt: null,
};

export interface RepoHookCapabilitySummary {
  capabilityKind: "git" | "plain";
  hasSetupHook: boolean;
  hasArchiveHook: boolean;
  approved: boolean;
}

export class HookConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HookConfigError";
  }
}

export class HookExecutionError extends Error {
  constructor(
    readonly code: "setup_hook_failed" | "archive_hook_failed",
    message: string,
  ) {
    super(message);
    this.name = "HookExecutionError";
  }
}

export function hooksRootDir(stateDir: string): string {
  return join(stateDir, "hooks");
}

export function hookLogPath(stateDir: string, workerId: string): string {
  return join(stateDir, "logs", `hook-${workerId}.log`);
}

function isContainedRelative(rel: string): boolean {
  if (!rel || rel === "." || rel === "..") return false;
  if (isAbsolute(rel)) return false;
  if (rel.startsWith(`..${sep}`) || rel.startsWith("../") || rel.startsWith("..\\")) return false;
  return true;
}

function hasCrlfShebang(realPath: string): boolean {
  try {
    const head = readFileSync(realPath).subarray(0, 256);
    if (head.byteLength < 3 || head[0] !== 0x23 || head[1] !== 0x21) return false; // "#!"
    const nl = head.indexOf(0x0a);
    const firstLine = nl >= 0 ? head.subarray(0, nl) : head;
    return firstLine.byteLength > 0 && firstLine[firstLine.byteLength - 1] === 0x0d; // "\r"
  } catch {
    return false;
  }
}

/** Resolves a hook script reference (`setup.sh` or `<stateDir>/hooks/setup.sh`) and proves
 *  both lexically and via `realpathSync` that the target is a regular file strictly inside
 *  `<stateDir>/hooks`. Symlinks pointing into a repository or outside `<stateDir>/hooks` are
 *  rejected, CRLF shebangs (`#!...\r\n`) are rejected before Linux kernel `execve` can fail with
 *  a misleading `ENOENT`, and non-JS scripts on POSIX must carry an executable bit (`chmod +x`). */
export function normalizeHookScriptInput(
  stateDir: string,
  rawScript: string,
  options: { platform?: NodeJS.Platform } = {},
): { canonicalName: string; realPath: string } {
  if (typeof rawScript !== "string" || rawScript.includes("\0")) {
    throw new HookConfigError("hook script path must be a non-empty path without NUL bytes");
  }
  const trimmed = rawScript.trim();
  if (!trimmed) {
    throw new HookConfigError("hook script path must not be empty");
  }
  const rootDir = resolve(hooksRootDir(stateDir));
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootDir, trimmed);
  const lexicalRel = relative(rootDir, candidate);
  if (!isContainedRelative(lexicalRel)) {
    throw new HookConfigError(
      `hook script '${trimmed}' must reside inside ${rootDir} (repository-committed or external paths are forbidden)`,
    );
  }
  if (!existsSync(rootDir) || !existsSync(candidate)) {
    throw new HookConfigError(`hook script '${trimmed}' does not exist in ${rootDir}`);
  }
  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = realpathSync(rootDir);
    realCandidate = realpathSync(candidate);
  } catch {
    throw new HookConfigError(`hook script '${trimmed}' could not be resolved in ${rootDir}`);
  }
  const realRel = relative(realRoot, realCandidate);
  if (!isContainedRelative(realRel)) {
    throw new HookConfigError(
      `hook script '${trimmed}' resolves outside ${rootDir} via symlink (forbidden)`,
    );
  }
  const st = statSync(realCandidate);
  if (!st.isFile()) {
    throw new HookConfigError(`hook script '${trimmed}' must be a regular file inside ${rootDir}`);
  }
  const canonicalName = lexicalRel.split(sep).join("/");
  const platform = options.platform ?? process.platform;
  const isNodeScript = /\.(?:mjs|cjs|js)$/i.test(canonicalName);
  if (platform !== "win32") {
    if (hasCrlfShebang(realCandidate)) {
      throw new HookConfigError(
        `hook script '${canonicalName}' has CRLF (\\r\\n) line endings on its '#!' shebang line; convert to LF line endings so Linux/POSIX can execute it`,
      );
    }
    if (!isNodeScript && (st.mode & 0o111) === 0) {
      throw new HookConfigError(
        `hook script '${canonicalName}' is not executable; run 'chmod +x ${realCandidate}' on this machine`,
      );
    }
  }
  return {
    canonicalName,
    realPath: realCandidate,
  };
}

export type HookDigestResult =
  | {
      ok: true;
      sha256: string;
      canonicalSetup: string | null;
      canonicalArchive: string | null;
      setupPath: string | null;
      archivePath: string | null;
    }
  | {
      ok: false;
      reason: string;
    };

/** Computes `SHA-256(canonicalHookSpec + "\0" + setupScriptBytes + "\0" + archiveScriptBytes)`
 *  from live script files on disk after containment verification. */
export function computeHooksApprovalDigest(
  stateDir: string,
  spec: { setupHook: string | null; archiveHook: string | null },
): HookDigestResult {
  if (!spec.setupHook && !spec.archiveHook) {
    return { ok: false, reason: "no hooks configured" };
  }
  try {
    const setupResolved = spec.setupHook ? normalizeHookScriptInput(stateDir, spec.setupHook) : null;
    const archiveResolved = spec.archiveHook ? normalizeHookScriptInput(stateDir, spec.archiveHook) : null;
    const setupBytes = setupResolved ? readFileSync(setupResolved.realPath) : Buffer.alloc(0);
    const archiveBytes = archiveResolved ? readFileSync(archiveResolved.realPath) : Buffer.alloc(0);
    const canonicalHookSpec = JSON.stringify({
      setupHook: setupResolved?.canonicalName ?? null,
      archiveHook: archiveResolved?.canonicalName ?? null,
      setupBytes: setupBytes.byteLength,
      archiveBytes: archiveBytes.byteLength,
    });
    const sha256 = createHash("sha256")
      .update(canonicalHookSpec, "utf8")
      .update("\0", "utf8")
      .update(setupBytes)
      .update("\0", "utf8")
      .update(archiveBytes)
      .digest("hex");
    return {
      ok: true,
      sha256,
      canonicalSetup: setupResolved?.canonicalName ?? null,
      canonicalArchive: archiveResolved?.canonicalName ?? null,
      setupPath: setupResolved?.realPath ?? null,
      archivePath: archiveResolved?.realPath ?? null,
    };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export interface HookVerification {
  configured: boolean;
  approved: boolean;
  reason?: string;
  sha256?: string;
  setupPath?: string | null;
  archivePath?: string | null;
}

function digestsMatch(expectedHex: string, actualHex: string): boolean {
  if (expectedHex.length !== actualHex.length || !/^[0-9a-f]+$/i.test(expectedHex) || !/^[0-9a-f]+$/i.test(actualHex)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expectedHex.toLowerCase(), "utf8"), Buffer.from(actualHex.toLowerCase(), "utf8"));
}

/** Verifies that a repo's configured hooks exist under `<stateDir>/hooks` and match their
 *  stored SHA-256 approval digest byte-for-byte. */
export function verifyRepoHooks(stateDir: string, hooks: RepoHooksConfig): HookVerification {
  const configured = Boolean(hooks.setupHook || hooks.archiveHook);
  if (!configured) return { configured: false, approved: false };
  const digest = computeHooksApprovalDigest(stateDir, hooks);
  if (!digest.ok) {
    return { configured: true, approved: false, reason: digest.reason };
  }
  if (!hooks.hookApprovedSha256) {
    return {
      configured: true,
      approved: false,
      reason: "hooks have not been approved yet",
      sha256: digest.sha256,
    };
  }
  if (!digestsMatch(hooks.hookApprovedSha256, digest.sha256)) {
    return {
      configured: true,
      approved: false,
      reason: "hook configuration or script bytes changed since approval (SHA-256 mismatch)",
      sha256: digest.sha256,
    };
  }
  return {
    configured: true,
    approved: true,
    sha256: digest.sha256,
    setupPath: digest.setupPath,
    archivePath: digest.archivePath,
  };
}

/** Builds the wire-safe boolean summary reported in `hello.repos` and `register_repo`.
 *  Never exposes script contents or machine-local file paths. */
export function repoHookCapabilitySummary(
  repo: { capability: { kind: "git" | "plain" }; hooks: RepoHooksConfig },
  stateDir: string,
): RepoHookCapabilitySummary {
  const capabilityKind = repo.capability.kind;
  const hasSetupHook = Boolean(repo.hooks.setupHook);
  const hasArchiveHook = Boolean(repo.hooks.archiveHook);
  const approved =
    capabilityKind === "git" && (hasSetupHook || hasArchiveHook)
      ? verifyRepoHooks(stateDir, repo.hooks).approved
      : false;
  return { capabilityKind, hasSetupHook, hasArchiveHook, approved };
}

function boundedTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…[truncated ${text.length - maxChars} chars]\n${text.slice(-maxChars)}`;
}

function appendHookLog(
  stateDir: string,
  workerId: string,
  phase: HookPhase,
  status: string,
  durationMs: number,
  body: string,
  secrets: Iterable<string>,
): void {
  try {
    const logDir = join(stateDir, "logs");
    mkdirSync(logDir, { recursive: true });
    const redactedBody = redactText(boundedTail(body, MAX_HOOK_LOG_CHARS), secrets);
    const header = `[${new Date().toISOString()}] phase=${phase} status=${status} durationMs=${durationMs}\n`;
    const suffix = redactedBody ? `${redactedBody.endsWith("\n") ? redactedBody : `${redactedBody}\n`}` : "";
    appendFileSync(hookLogPath(stateDir, workerId), `${header}${suffix}`, { mode: 0o600 });
  } catch {
    // Log-write issues must never mask the hook verdict itself.
  }
}

export interface RunWorktreeHookOptions {
  phase: HookPhase;
  workerId: string;
  repoName: string;
  repoPath: string;
  worktreePath: string;
  hooks: RepoHooksConfig;
  stateDir: string;
  proxy?: ProxyConfig | null;
  secrets?: Iterable<string>;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}

/** Validates live SHA-256 approval and runs a `setup` or `archive` hook inside `worktreePath`
 *  via `execFile(scriptPath, [])` (never `shell: true`), `stdin` closed immediately, scrubbed
 *  `childEnv`, hard timeout with descendant cleanup, and redacted log tail. */
export async function runWorktreeHook(options: RunWorktreeHookOptions): Promise<void> {
  const errorCode = options.phase === "setup" ? "setup_hook_failed" : "archive_hook_failed";
  const secrets = [...(options.secrets ?? [])];
  const configuredScript = options.phase === "setup" ? options.hooks.setupHook : options.hooks.archiveHook;
  if (!configuredScript) return;

  const startMs = Date.now();
  const verified = verifyRepoHooks(options.stateDir, options.hooks);
  if (!verified.approved) {
    const detail =
      `${options.phase} hook refused for '${options.repoName}': ${verified.reason ?? "unapproved"}. ` +
      `Run 'otto repo-config ${options.repoPath} --approve-hooks' on this machine.`;
    appendHookLog(options.stateDir, options.workerId, options.phase, "refused", Date.now() - startMs, detail, secrets);
    throw new HookExecutionError(errorCode, redactText(detail, secrets).slice(0, MAX_HOOK_ERROR_CHARS));
  }

  const scriptPath = options.phase === "setup" ? verified.setupPath : verified.archivePath;
  if (!scriptPath) return;

  const timeoutMs = options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  const res = await runBoundedChild({
    command: scriptPath,
    args: [],
    cwd: options.worktreePath,
    timeoutMs,
    maxOutputBytes: MAX_HOOK_BUFFER_BYTES,
    proxy: options.proxy,
    ensureNodeInPath: true,
    extraSecrets: secrets,
    abortSignal: options.abortSignal,
  });

  const combined = [
    res.stdout ? `stdout:\n${res.stdout}` : "",
    res.stderr ? `stderr:\n${res.stderr}` : "",
    res.errorMessage ? `error:\n${res.errorMessage}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  if (res.ok) {
    appendHookLog(options.stateDir, options.workerId, options.phase, "ok", res.durationMs, combined, secrets);
    return;
  }

  const status = res.timedOut ? "timeout" : res.aborted ? "aborted" : "failed";
  appendHookLog(options.stateDir, options.workerId, options.phase, status, res.durationMs, combined, secrets);
  const errTail = (res.stderr || res.stdout || res.errorMessage || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 180);
  const reason = res.timedOut
    ? `${options.phase} hook timed out after ${timeoutMs}ms`
    : res.aborted
      ? `${options.phase} hook aborted`
      : `${options.phase} hook failed${errTail ? `: ${errTail}` : ""}`;
  throw new HookExecutionError(errorCode, reason.slice(0, MAX_HOOK_ERROR_CHARS));
}
