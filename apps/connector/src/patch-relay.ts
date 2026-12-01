// Stage 1 Cross-Machine Patch Relay (`export_worker_patch` & `applyInitialPatchInWorktree`).
//
// Exports a bounded (<= 256 KB), secret-redacted, SHA-256 checksummed unified diff covering
// both tracked edits (`baseSha..working-tree`) and untracked text files, and applies an
// incoming patch cleanly onto a freshly created write or detached-HEAD readonly worktree via
// `git apply --3way` without pushing temporary branches to GitHub.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  ARTIFACT_PATCH_MAX_BYTES,
  isSafeRelativeGitPath,
  type ArtifactFileSummary,
  type ExportWorkerPatchErrorCode,
  type ExportWorkerPatchPayload,
  type InitialPatch,
} from "@isaac2ingrid/protocol";
import { childEnv } from "./pi-adapter.ts";
import { redactText } from "./redact.ts";

const exec = promisify(execFile);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export type ExportWorkerPatchResult =
  | { ok: true; export: ExportWorkerPatchPayload }
  | { ok: false; code: ExportWorkerPatchErrorCode; message?: string };

async function runGit(
  cwd: string,
  args: string[],
  timeout = 15_000,
  emptyHooksDir?: string,
): Promise<{ ok: true; stdout: string } | { ok: false; stderr: string }> {
  const fullArgs = emptyHooksDir ? ["-c", `core.hooksPath=${emptyHooksDir}`, ...args] : args;
  try {
    const { stdout } = await exec("git", fullArgs, {
      cwd,
      env: childEnv(process.env),
      timeout,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return { ok: true, stdout };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return { ok: false, stderr: (typeof e.stderr === "string" && e.stderr.trim()) || e.message || String(err) };
  }
}

function readUntrackedTextFile(
  workDir: string,
  relPath: string,
  maxBytes: number,
): { ok: true; text: string; lines: number } | { ok: false; reason: "binary" | "too_large" | "missing" } {
  const full = join(workDir, relPath);
  try {
    const st = lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false, reason: "missing" };
    if (st.size > maxBytes) return { ok: false, reason: "too_large" };
    const buf = Buffer.alloc(st.size);
    const fd = openSync(full, "r");
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, buf, 0, st.size, 0);
    } finally {
      closeSync(fd);
    }
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) return { ok: false, reason: "binary" };
    const text = slice.toString("utf8");
    const lines = text.length === 0 ? 0 : text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
    return { ok: true, text, lines };
  } catch {
    return { ok: false, reason: "missing" };
  }
}

function formatUntrackedPatch(relPath: string, content: string): string {
  if (content.length === 0) {
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n`;
  }
  const hasTrailingNewline = content.endsWith("\n");
  const rawLines = hasTrailingNewline ? content.slice(0, -1).split("\n") : content.split("\n");
  const body = rawLines.map((l) => `+${l}`).join("\n");
  const eofMarker = hasTrailingNewline ? "" : "\n\\ No newline at end of file";
  return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${rawLines.length} @@\n${body}${eofMarker}\n`;
}

function parseTrackedSummaries(nameStatusZ: string, numstatZ: string): { files: Map<string, ArtifactFileSummary>; hasBinary: boolean } {
  const files = new Map<string, ArtifactFileSummary>();
  let hasBinary = false;
  const nsTokens = nameStatusZ.split("\0");
  for (let i = 0; i < nsTokens.length; ) {
    const statusRaw = nsTokens[i++] ?? "";
    if (!statusRaw) break;
    const code = statusRaw[0]!;
    if (code === "R" || code === "C") {
      const _oldPath = nsTokens[i++] ?? "";
      const newPath = nsTokens[i++] ?? "";
      if (newPath) files.set(newPath, { path: newPath, status: code, insertions: 0, deletions: 0 });
    } else {
      const filePath = nsTokens[i++] ?? "";
      if (filePath) files.set(filePath, { path: filePath, status: code, insertions: 0, deletions: 0 });
    }
  }
  const numTokens = numstatZ.split("\0");
  for (let i = 0; i < numTokens.length; ) {
    const token = numTokens[i++] ?? "";
    if (!token) break;
    const parts = token.split("\t");
    if (parts.length < 3) continue;
    const [addStr, delStr, inlinePath] = parts as [string, string, string];
    let targetPath = inlinePath;
    if (inlinePath === "") {
      const _oldPath = numTokens[i++] ?? "";
      targetPath = numTokens[i++] ?? "";
    }
    if (!targetPath) continue;
    if (addStr === "-" || delStr === "-") {
      hasBinary = true;
      continue;
    }
    const insertions = /^\d+$/.test(addStr) ? Number(addStr) : 0;
    const deletions = /^\d+$/.test(delStr) ? Number(delStr) : 0;
    const existing = files.get(targetPath);
    if (existing) {
      existing.insertions = insertions;
      existing.deletions = deletions;
    } else {
      files.set(targetPath, { path: targetPath, status: "M", insertions, deletions });
    }
  }
  return { files, hasBinary };
}

export async function exportWorkerPatch(opts: {
  workerId: string;
  workDir: string;
  base: string;
  maxBytes?: number;
  extraSecrets?: readonly string[];
}): Promise<ExportWorkerPatchResult> {
  const maxBytes = Math.min(ARTIFACT_PATCH_MAX_BYTES, Math.max(1024, opts.maxBytes ?? ARTIFACT_PATCH_MAX_BYTES));
  if (!existsSync(opts.workDir)) {
    return { ok: false, code: "worktree_missing", message: "Worker worktree directory does not exist" };
  }
  const inside = await runGit(opts.workDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return { ok: false, code: "not_git_repo", message: "Worker directory is not a git worktree" };
  }
  if (!opts.base || opts.base.startsWith("-")) {
    return { ok: false, code: "diff_failed", message: "Invalid base commit reference" };
  }
  const baseRes = await runGit(opts.workDir, ["rev-parse", "--verify", `${opts.base}^{commit}`]);
  if (!baseRes.ok || !baseRes.stdout.trim()) {
    return { ok: false, code: "diff_failed", message: `Cannot resolve base commit '${opts.base}'` };
  }
  const baseSha = baseRes.stdout.trim();
  const headRes = await runGit(opts.workDir, ["rev-parse", "HEAD"]);
  const headSha = headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : baseSha;

  const [nameStatusRes, numstatRes, untrackedRes, trackedDiffRes] = await Promise.all([
    runGit(opts.workDir, ["diff", "--no-color", "--no-textconv", "--name-status", "-M", "-z", baseSha]),
    runGit(opts.workDir, ["diff", "--no-color", "--no-textconv", "--numstat", "-M", "-z", baseSha]),
    runGit(opts.workDir, ["ls-files", "--others", "--exclude-standard", "-z"]),
    runGit(opts.workDir, [
      "diff",
      "--no-ext-diff",
      "--no-color",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--unified=3",
      "-M",
      baseSha,
    ]),
  ]);

  if (!trackedDiffRes.ok) {
    return { ok: false, code: "diff_failed", message: trackedDiffRes.stderr.slice(0, 300) };
  }

  const { files: byPath, hasBinary } = parseTrackedSummaries(
    nameStatusRes.ok ? nameStatusRes.stdout : "",
    numstatRes.ok ? numstatRes.stdout : "",
  );
  if (hasBinary || trackedDiffRes.stdout.includes("\nBinary files ")) {
    return {
      ok: false,
      code: "binary_unsupported",
      message: "Changes include binary files; push a Git branch instead of patch relay.",
    };
  }

  let combined = trackedDiffRes.stdout;
  if (Buffer.byteLength(combined, "utf8") > maxBytes) {
    return {
      ok: false,
      code: "patch_too_large",
      message: `Tracked diff exceeds ${maxBytes} bytes; push a Git branch instead.`,
    };
  }

  const untrackedPaths = (untrackedRes.ok ? untrackedRes.stdout : "")
    .split("\0")
    .filter((p) => p.length > 0 && isSafeRelativeGitPath(p))
    .sort();

  for (const rel of untrackedPaths) {
    if (byPath.has(rel)) continue;
    const fileRead = readUntrackedTextFile(opts.workDir, rel, maxBytes);
    if (!fileRead.ok) {
      if (fileRead.reason === "binary") {
        return {
          ok: false,
          code: "binary_unsupported",
          message: `Untracked file '${rel}' is binary; push a Git branch instead.`,
        };
      }
      if (fileRead.reason === "too_large") {
        return {
          ok: false,
          code: "patch_too_large",
          message: `Untracked file '${rel}' exceeds ${maxBytes} bytes; push a Git branch instead.`,
        };
      }
      continue;
    }
    const hunk = formatUntrackedPatch(rel, fileRead.text);
    if (Buffer.byteLength(combined, "utf8") + Buffer.byteLength(hunk, "utf8") > maxBytes) {
      return {
        ok: false,
        code: "patch_too_large",
        message: `Combined patch exceeds ${maxBytes} bytes; push a Git branch instead.`,
      };
    }
    combined += (combined && !combined.endsWith("\n") ? "\n" : "") + hunk;
    byPath.set(rel, {
      path: rel,
      status: "A",
      insertions: fileRead.lines,
      deletions: 0,
    });
  }

  const patch = redactText(combined, opts.extraSecrets ?? []);
  const byteLength = Buffer.byteLength(patch, "utf8");
  if (byteLength > maxBytes) {
    return {
      ok: false,
      code: "patch_too_large",
      message: `Redacted patch (${byteLength} bytes) exceeds ${maxBytes} bytes.`,
    };
  }
  const sha256 = createHash("sha256").update(patch, "utf8").digest("hex");
  const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)).slice(0, 500);

  return {
    ok: true,
    export: {
      workerId: opts.workerId,
      baseSha,
      headSha,
      files,
      patch,
      byteLength,
      sha256,
      truncated: false,
    },
  };
}

export class PatchApplyError extends Error {
  constructor(
    readonly code: "patch_checksum_mismatch" | "patch_conflict" | "patch_apply_failed",
    message: string,
  ) {
    super(message);
    this.name = "PatchApplyError";
  }
}

export async function applyInitialPatchInWorktree(opts: {
  worktreePath: string;
  stateDir: string;
  initialPatch: InitialPatch;
}): Promise<void> {
  const { patch, sha256 } = opts.initialPatch;
  if (sha256) {
    const computed = createHash("sha256").update(patch, "utf8").digest("hex");
    if (computed.toLowerCase() !== sha256.toLowerCase()) {
      throw new PatchApplyError(
        "patch_checksum_mismatch",
        `Initial patch SHA-256 mismatch (expected ${sha256.slice(0, 12)}, got ${computed.slice(0, 12)})`,
      );
    }
  }
  if (patch.trim().length === 0) return;

  const tmpDir = join(opts.stateDir, "tmp-patches");
  const hooksDir = join(tmpDir, `hooks-${randomUUID()}`);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  const patchFile = join(tmpDir, `patch-${randomUUID()}.diff`);
  writeFileSync(patchFile, patch, { encoding: "utf8", mode: 0o600 });
  try {
    const check = await runGit(opts.worktreePath, ["apply", "--3way", "--check", "--whitespace=nowarn", patchFile], 30_000, hooksDir);
    if (!check.ok) {
      throw new PatchApplyError(
        "patch_conflict",
        `git apply --3way --check failed: ${check.stderr.slice(0, 320)}`,
      );
    }
    const apply = await runGit(opts.worktreePath, ["apply", "--3way", "--whitespace=nowarn", patchFile], 30_000, hooksDir);
    if (!apply.ok) {
      await runGit(opts.worktreePath, ["reset", "--hard", "HEAD"], 15_000, hooksDir);
      await runGit(opts.worktreePath, ["clean", "-fd"], 15_000, hooksDir);
      const isConflict = /conflict|three-way|does not match index|patch does not apply/i.test(apply.stderr);
      throw new PatchApplyError(
        isConflict ? "patch_conflict" : "patch_apply_failed",
        `git apply --3way failed: ${apply.stderr.slice(0, 320)}`,
      );
    }
  } finally {
    try {
      unlinkSync(patchFile);
    } catch {
      // ignore cleanup error
    }
    try {
      rmSync(hooksDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}
