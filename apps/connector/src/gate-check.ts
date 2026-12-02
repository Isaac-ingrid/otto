// Stage 3 Deterministic Local Gate (`gate-check.ts`).
//
// Runs zero-LLM-token scope validation (`inScope` / `doNotEdit`) and shell-free local
// verification commands (`execFile`, `shell: false`) before a contracted write worker
// reports `done`.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  matchesScopeEntry,
  type GateFailureCode,
  type GateReceipt,
  type GateVerifyCommandReceipt,
  type WorkerContract,
} from "@isaac2ingrid/protocol";
import { runBoundedChild } from "./bounded-child.ts";
import { childEnv } from "./pi-adapter.ts";

const BLOCKED_SHELL_BINS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "ash",
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
  "eval",
  "exec",
  "env",
  "npx",
  "bunx",
  "deno",
  "xargs",
  "nohup",
  "setsid",
  "timeout",
  "sudo",
  "su",
  "doas",
]);

const NODE_NO_ARG_FLAGS = new Set([
  "--test",
  "--watch",
  "--check",
  "-c",
  "--no-warnings",
  "--enable-source-maps",
  "--experimental-strip-types",
  "--experimental-transform-types",
  "--experimental-vm-modules",
  "--no-deprecation",
  "--throw-deprecation",
  "--trace-deprecation",
  "--trace-uncaught",
  "--trace-warnings",
  "--pending-deprecation",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--expose-gc",
  "--frozen-intrinsics",
  "--disallow-code-generation-from-strings",
  "--jitless",
  "--no-addons",
  "--no-experimental-fetch",
  "--test-only",
  "--test-force-exit",
  "--experimental-test-coverage",
  "--experimental-test-snapshots",
]);

const BUN_SUBCOMMANDS = new Set(["test", "run", "build", "install", "add", "remove", "x", "pm", "upgrade", "init", "create"]);

const PYTHON_NO_ARG_FLAGS = new Set([
  "-b",
  "-bb",
  "-B",
  "-d",
  "-E",
  "-i",
  "-I",
  "-O",
  "-OO",
  "-P",
  "-q",
  "-s",
  "-S",
  "-u",
  "-v",
  "-vv",
  "-x",
  "--isolated",
  "--utf8",
]);

const GIT_NO_ARG_GLOBAL_FLAGS = new Set([
  "-p",
  "--paginate",
  "-P",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-lazy-fetch",
]);

const SCRIPT_INTERPRETER_NO_ARG_FLAGS = new Set(["-w", "-W", "-v", "-d", "-s", "-l", "-a", "-n", "-p", "-S", "--warnings"]);

function isNodeDangerousFlag(arg: string, allowEvalShortFlags: boolean): boolean {
  if (/^(?:--eval|--print|--require|--import|--loader|--experimental-loader|--preload)(?:=|$)/.test(arg)) {
    return true;
  }
  if (allowEvalShortFlags) {
    return /^-[a-zA-Z]*[epr]/.test(arg);
  }
  return /^-[a-zA-Z]*r/.test(arg);
}

function dangerousVerifyArgReason(binBase: string, args: readonly string[]): string | null {
  if (binBase === "node" || binBase === "nodejs" || binBase === "bun") {
    let prevCouldTakeValue = false;
    let inBunTest = false;
    for (const arg of args) {
      if (arg === "--" && !prevCouldTakeValue) break;
      if (inBunTest) {
        if (isNodeDangerousFlag(arg, false)) {
          return `Refused inline code/preload flag '${arg}' for '${binBase}' in verifyCommand.`;
        }
        continue;
      }
      if (isNodeDangerousFlag(arg, true)) {
        return `Refused inline code/preload flag '${arg}' for '${binBase}' in verifyCommand.`;
      }
      if (prevCouldTakeValue) {
        prevCouldTakeValue = false;
        continue;
      }
      if (!arg.startsWith("-") || arg === "-") {
        if (binBase === "bun" && arg === "test") {
          inBunTest = true;
          continue;
        }
        if (binBase === "bun" && BUN_SUBCOMMANDS.has(arg)) {
          // Subcommands like `bun run` still accept `--preload` / `-r` before the target script.
          if (arg === "x" || arg === "create") {
            return `Refused arbitrary package runner subcommand '${arg}' for 'bun' in verifyCommand.`;
          }
          continue;
        }
        // Reached the positional script path (not consumed by a preceding flag): remaining args belong to the script.
        break;
      }
      prevCouldTakeValue = !arg.includes("=") && !NODE_NO_ARG_FLAGS.has(arg);
    }
  }
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(binBase) || binBase === "py") {
    let prevCouldTakeValue = false;
    for (const arg of args) {
      if (arg === "--" && !prevCouldTakeValue) break;
      if (/^--command(?:=|$)/.test(arg) || /^-[a-zA-Z]*c/.test(arg)) {
        return `Refused inline eval flag '${arg}' for '${binBase}' in verifyCommand.`;
      }
      if (prevCouldTakeValue) {
        prevCouldTakeValue = false;
        continue;
      }
      if (arg === "-m" || arg.startsWith("-m")) {
        // `-m <module>` ends Python interpreter option parsing; all subsequent flags belong to the module.
        break;
      }
      if (!arg.startsWith("-") || arg === "-") {
        // Reached the positional script path: remaining args belong to the Python script.
        break;
      }
      const isPyLauncherVersion = binBase === "py" && /^-\d+(?:\.\d+)*(?:-\d+)?$/.test(arg);
      prevCouldTakeValue = !arg.includes("=") && !PYTHON_NO_ARG_FLAGS.has(arg) && !isPyLauncherVersion;
    }
  }
  if (binBase === "ruby" || binBase === "perl" || binBase === "php") {
    let prevCouldTakeValue = false;
    for (const arg of args) {
      if (arg === "--" && !prevCouldTakeValue) break;
      if (/^(?:--eval|--require)(?:=|$)/.test(arg) || /^-[a-zA-Z]*[erE]/.test(arg)) {
        return `Refused inline eval flag '${arg}' for '${binBase}' in verifyCommand.`;
      }
      if (prevCouldTakeValue) {
        prevCouldTakeValue = false;
        continue;
      }
      if (!arg.startsWith("-") || arg === "-") {
        break;
      }
      prevCouldTakeValue = !arg.includes("=") && !SCRIPT_INTERPRETER_NO_ARG_FLAGS.has(arg);
    }
  }
  if (binBase === "git") {
    let prevCouldTakeValue = false;
    let sawSubcommand = false;
    for (const arg of args) {
      if (arg === "--" && !prevCouldTakeValue) break;
      if (/^(?:--upload-pack|--receive-pack)(?:=|$)/.test(arg)) {
        return `Refused git configuration override '${arg}' in verifyCommand.`;
      }
      if (sawSubcommand) continue;
      if (/^(?:-c|--config-env(?:=|$))/.test(arg)) {
        return `Refused git configuration override '${arg}' in verifyCommand.`;
      }
      if (prevCouldTakeValue) {
        prevCouldTakeValue = false;
        continue;
      }
      if (!arg.startsWith("-") || arg === "-") {
        sawSubcommand = true;
        continue;
      }
      prevCouldTakeValue = !arg.includes("=") && !GIT_NO_ARG_GLOBAL_FLAGS.has(arg);
    }
  }
  if (binBase === "pnpm" || binBase === "npm" || binBase === "yarn" || binBase === "corepack") {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg === "dlx" || arg === "exec" || arg === "create") {
        return `Refused arbitrary package runner subcommand '${arg}' in verifyCommand.`;
      }
    }
  }
  return null;
}

const exec = promisify(execFile);

/**
 * Splits a shell-free command string into argv (`execFile`), honoring single and double
 * quotes while rejecting unquoted shell operators (`|`, `;`, `&`, `` ` ``, `<`, `>`, `$(`).
 */
export function parseVerifyArgv(raw: string): { ok: true; argv: string[] } | { ok: false; reason: string } {
  if (/[\r\n\0]/.test(raw)) {
    return {
      ok: false,
      reason: "Refused verifyCommand containing newline or NUL control characters.",
    };
  }
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        current += raw[++i]!;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/[|;&`<>]/.test(ch) || (ch === "$" && raw[i + 1] === "(")) {
      return {
        ok: false,
        reason: "Refused verifyCommand containing unquoted shell operators; pass a direct executable + arguments.",
      };
    }
    if (/\s/.test(ch)) {
      if (started) out.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (quote !== null) {
    return { ok: false, reason: "Unterminated quote in verifyCommand." };
  }
  if (started) out.push(current);
  if (out.length === 0) {
    return { ok: false, reason: "Empty verifyCommand." };
  }
  const binBase = (out[0]!.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/i, "");
  if (BLOCKED_SHELL_BINS.has(binBase)) {
    return {
      ok: false,
      reason: `Refused shell wrapper '${out[0]}' in verifyCommand; invoke the test or lint executable directly.`,
    };
  }
  const argReason = dangerousVerifyArgReason(binBase, out.slice(1));
  if (argReason) {
    return { ok: false, reason: argReason };
  }
  return { ok: true, argv: out };
}

/**
 * Checks whether a parsed verifyCommand argv matches at least one locally approved argv prefix
 * configured via `otto repo-config <path> --allow-verify "<prefix>"`.
 * An empty allowlist denies all verifyCommands. Invalid rules in the allowlist are ignored (fail-closed).
 */
export function matchesVerifyAllowlist(argv: readonly string[], allowlist: readonly string[]): boolean {
  if (argv.length === 0 || allowlist.length === 0) return false;
  for (const rule of allowlist) {
    const parsed = parseVerifyArgv(rule.trim());
    if (!parsed.ok || parsed.argv.length === 0) continue;
    if (argv.length < parsed.argv.length) continue;
    let matched = true;
    for (let i = 0; i < parsed.argv.length; i++) {
      if (argv[i] !== parsed.argv[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

async function listChangedFiles(workDir: string, baseSha: string): Promise<{ ok: true; files: string[] } | { ok: false; error: string }> {
  const files = new Set<string>();
  try {
    const { stdout: tracked } = await exec("git", ["diff", "--name-only", "-z", baseSha], {
      cwd: workDir,
      env: childEnv(process.env),
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    for (const p of tracked.split("\0")) {
      if (p.trim()) files.add(p.trim());
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const { stdout: untracked } = await exec("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: workDir,
      env: childEnv(process.env),
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    for (const p of untracked.split("\0")) {
      if (p.trim()) files.add(p.trim());
    }
  } catch (err) {
    return {
      ok: false,
      error: `Could not enumerate untracked files: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true, files: [...files].sort() };
}

export async function runVerifyCommand(opts: {
  cwd: string;
  command: string;
  timeoutMs?: number;
  extraSecrets?: readonly string[];
  /** Local machine-only argv-prefix allowlist (fail-closed: null, undefined, or empty denies all). */
  allowedVerifyCommands?: readonly string[] | null;
}): Promise<GateVerifyCommandReceipt & { invalidCommand?: boolean }> {
  const raw = opts.command.trim();
  const parsed = parseVerifyArgv(raw);
  if (!parsed.ok) {
    return {
      command: raw || "(empty)",
      exitCode: 126,
      durationMs: 0,
      passed: false,
      invalidCommand: true,
      outputTail: parsed.reason,
    };
  }
  // S8: fail-closed by default — remote verifyCommands NEVER execute until locally allowlisted.
  if (!opts.allowedVerifyCommands || opts.allowedVerifyCommands.length === 0) {
    return {
      command: raw,
      exitCode: 126,
      durationMs: 0,
      passed: false,
      invalidCommand: true,
      outputTail:
        'Refused verifyCommand: no local verify allowlist configured for this repo; approve its prefix with `otto repo-config <path> --allow-verify "<prefix>"`.',
    };
  }
  if (!matchesVerifyAllowlist(parsed.argv, opts.allowedVerifyCommands)) {
    return {
      command: raw,
      exitCode: 126,
      durationMs: 0,
      passed: false,
      invalidCommand: true,
      outputTail:
        'Refused verifyCommand not permitted by local repo allowlist; approve its prefix with `otto repo-config <path> --allow-verify "<prefix>"`.',
    };
  }
  const [bin, ...args] = parsed.argv as [string, ...string[]];
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const res = await runBoundedChild({
    command: bin,
    args,
    cwd: opts.cwd,
    timeoutMs,
    maxOutputBytes: 8 * 1024 * 1024,
    ensureNodeInPath: true,
    allowWindowsCmdShim: true,
    extraSecrets: opts.extraSecrets,
  });
  if (res.ok) {
    return {
      command: raw,
      exitCode: 0,
      durationMs: res.durationMs,
      passed: true,
      ...(res.combined ? { outputTail: res.combined.slice(-4096) } : {}),
    };
  }
  const tail = (res.combined || res.errorMessage || "").slice(-4096);
  return {
    command: raw,
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    passed: false,
    ...(res.exitCode === 126 && res.errorMessage ? { invalidCommand: true } : {}),
    outputTail: tail || (res.timedOut ? `Command timed out after ${timeoutMs}ms` : "Command failed"),
  };
}

export async function runLocalGateCheck(opts: {
  workDir: string;
  baseSha: string;
  contract: WorkerContract;
  attempt?: number;
  timeoutMs?: number;
  extraSecrets?: readonly string[];
  allowedVerifyCommands?: readonly string[] | null;
}): Promise<GateReceipt> {
  const attempt = Math.max(1, Math.trunc(opts.attempt ?? 1));
  const checkedAt = Date.now();
  const diffRes = await listChangedFiles(opts.workDir, opts.baseSha);
  if (!diffRes.ok) {
    return {
      passed: false,
      checkedAt,
      attempt,
      changedFiles: [],
      outOfScopeFiles: [],
      doNotEditViolations: [],
      commands: [],
      failureCode: "diff_failed",
      summary: `Could not inspect changed files against ${opts.baseSha.slice(0, 12)}: ${diffRes.error.slice(0, 300)}`,
    };
  }

  // Always inspect the full changed-file list against inScope/doNotEdit so large diffs (>500 files)
  // can never hide a forbidden edit past the receipt display cap.
  const allChangedFiles = diffRes.files;
  const changedFiles = allChangedFiles.slice(0, 500);
  const inScope = opts.contract.inScope ?? [];
  const doNotEdit = opts.contract.doNotEdit ?? [];

  const outOfScopeFiles =
    inScope.length > 0
      ? allChangedFiles.filter((file) => !inScope.some((scope) => matchesScopeEntry(file, scope))).slice(0, 200)
      : [];
  const doNotEditViolations =
    doNotEdit.length > 0
      ? allChangedFiles.filter((file) => doNotEdit.some((scope) => matchesScopeEntry(file, scope))).slice(0, 200)
      : [];

  if (doNotEditViolations.length > 0 || outOfScopeFiles.length > 0) {
    const failureCode: GateFailureCode =
      doNotEditViolations.length > 0 ? "do_not_edit_violation" : "out_of_scope_edits";
    const summaryParts: string[] = [];
    if (doNotEditViolations.length > 0) {
      summaryParts.push(`doNotEdit violated (${doNotEditViolations.join(", ")})`);
    }
    if (outOfScopeFiles.length > 0) {
      summaryParts.push(`out-of-scope files (${outOfScopeFiles.join(", ")})`);
    }
    return {
      passed: false,
      checkedAt,
      attempt,
      changedFiles,
      outOfScopeFiles,
      doNotEditViolations,
      commands: [],
      failureCode,
      summary: summaryParts.join("; ").slice(0, 1000),
    };
  }

  const commands: GateVerifyCommandReceipt[] = [];
  let failureCode: GateFailureCode | undefined;
  let failedSummary: string | undefined;

  for (const cmd of (opts.contract.verifyCommands ?? []).slice(0, 8)) {
    const { invalidCommand, ...receipt } = await runVerifyCommand({
      cwd: opts.workDir,
      command: cmd,
      timeoutMs: opts.timeoutMs,
      extraSecrets: opts.extraSecrets,
      allowedVerifyCommands: opts.allowedVerifyCommands,
    });
    commands.push(receipt);
    if (!receipt.passed) {
      failureCode = invalidCommand ? "invalid_verify_command" : "verify_command_failed";
      failedSummary = `Verification command failed (exit ${receipt.exitCode}): ${receipt.command}`.slice(0, 1000);
      break;
    }
  }

  if (failureCode) {
    return {
      passed: false,
      checkedAt,
      attempt,
      changedFiles,
      outOfScopeFiles: [],
      doNotEditViolations: [],
      commands,
      failureCode,
      summary: failedSummary ?? "Local verification failed",
    };
  }

  return {
    passed: true,
    checkedAt,
    attempt,
    changedFiles,
    outOfScopeFiles: [],
    doNotEditViolations: [],
    commands,
    summary:
      commands.length > 0
        ? `Scope verified (${allChangedFiles.length} file(s)) and ${commands.length} command(s) passed.`
        : `Scope verified (${allChangedFiles.length} file(s)).`,
  };
}

export function formatLocalGateRepairPrompt(receipt: GateReceipt): string {
  const lines = [
    '[Otto Local Gate] Your `report(status: "done")` was held because the deterministic local gate failed:',
  ];
  if (receipt.doNotEditViolations.length > 0) {
    lines.push(
      `- Forbidden edits (\`doNotEdit\`): ${receipt.doNotEditViolations.join(", ")}. Revert these files immediately.`,
    );
  }
  if (receipt.outOfScopeFiles.length > 0) {
    lines.push(
      `- Out-of-scope edits (\`inScope\`): ${receipt.outOfScopeFiles.join(", ")}. Revert edits outside your assigned scope.`,
    );
  }
  for (const cmd of receipt.commands) {
    if (!cmd.passed) {
      lines.push(`- Verification command failed (exit ${cmd.exitCode}): \`${cmd.command}\``);
      if (cmd.outputTail) {
        lines.push(`  Output tail:\n${cmd.outputTail.slice(-1200)}`);
      }
    }
  }
  lines.push(
    'Fix the issue(s) above in this workspace and call `report(status: "done", ...)` again once clean (or `report(status: "blocked", ...)` if genuinely blocked).',
  );
  return lines.join("\n");
}
