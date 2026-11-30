// Stage 4 Pre-Merge Integration Trial (`premerge.ts`).
//
// Creates an ephemeral detached-HEAD integration worktree at `baseSha`, sequentially applies
// each parallel leg's patch via `git apply --3way` (attributing conflicts to the exact leg and
// file paths), runs shell-free integration `verifyCommands`, optionally materializes a clean
// integration branch (`keepBranchName`), and tears down the temporary worktree in `finally`.
import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  ARTIFACT_PATCH_MAX_BYTES,
  isSafeOttoBranchName,
  ulid,
  type GateVerifyCommandReceipt,
  type PremergePatchLeg,
  type PremergeVerifyOutcome,
} from "@isaac2ingrid/protocol";
import { runVerifyCommand } from "./gate-check.ts";
import { exportWorkerPatch } from "./patch-relay.ts";

const exec = promisify(execFile);

function extractConflictPathsFromOutput(raw: string): string[] {
  const paths = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const patchFailed = /^error:\s+patch failed:\s+(.+?):\d+/i.exec(line);
    if (patchFailed?.[1]) paths.add(patchFailed[1].trim());
    const mergeConflict = /^CONFLICT\s*\([^)]+\):\s*Merge conflict in\s+(.+)$/i.exec(line);
    if (mergeConflict?.[1]) paths.add(mergeConflict[1].trim());
    const lacksBase = /^error:\s+(.+?):\s+does not match index/i.exec(line);
    if (lacksBase?.[1]) paths.add(lacksBase[1].trim());
    const alreadyExists = /^error:\s+(.+?):\s+already exists in working directory/i.exec(line);
    if (alreadyExists?.[1]) paths.add(alreadyExists[1].trim());
  }
  return [...paths];
}

export async function runPremergeVerify(opts: {
  repoPath: string;
  stateDir: string;
  groupId: string;
  baseSha: string;
  legs: PremergePatchLeg[];
  verifyCommands?: string[];
  keepBranchName?: string;
  timeoutMs?: number;
  extraSecrets?: readonly string[];
  allowedVerifyCommands?: readonly string[] | null;
}): Promise<PremergeVerifyOutcome> {
  const keepBranchName = opts.keepBranchName?.trim();
  if (opts.keepBranchName !== undefined && (!keepBranchName || !isSafeOttoBranchName(keepBranchName))) {
    return {
      ok: false,
      code: "premerge_failed",
      message: "Refused unsafe keepBranchName: branch name must start with 'otto/' and be a valid Git branch name.",
    };
  }

  let resolvedBase: string;
  try {
    const { stdout } = await exec("git", ["rev-parse", "--verify", `${opts.baseSha}^{commit}`], {
      cwd: opts.repoPath,
      timeout: 15_000,
    });
    resolvedBase = stdout.trim();
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240);
    return {
      ok: false,
      code: "base_not_found",
      message: `Base commit ${opts.baseSha} not found in local repository: ${msg}`,
    };
  }

  const premergeRoot = join(opts.stateDir, "premerge-worktrees");
  const patchTempDir = join(opts.stateDir, "premerge-patches");
  mkdirSync(premergeRoot, { recursive: true });
  mkdirSync(patchTempDir, { recursive: true });

  const safeGroup = opts.groupId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  const token = ulid();
  const wtPath = join(premergeRoot, `${safeGroup}-${token}`);
  const tempPatchFiles: string[] = [];

  try {
    await exec("git", ["worktree", "add", "--detach", wtPath, resolvedBase], {
      cwd: opts.repoPath,
      timeout: 30_000,
    });

    // 1. Sequentially apply each leg's patch via `git apply --3way`
    for (let i = 0; i < opts.legs.length; i++) {
      const leg = opts.legs[i]!;
      if (!leg.patch || leg.patch.trim().length === 0) continue;
      const patchFile = join(patchTempDir, `${safeGroup}-${token}-leg${i}.patch`);
      tempPatchFiles.push(patchFile);
      const normalized = leg.patch.endsWith("\n") ? leg.patch : `${leg.patch}\n`;
      writeFileSync(patchFile, normalized, { encoding: "utf8", mode: 0o600 });

      try {
        await exec("git", ["apply", "--3way", "--index", "--whitespace=nowarn", patchFile], {
          cwd: wtPath,
          timeout: 30_000,
          maxBuffer: 8 * 1024 * 1024,
        });
      } catch (applyErr) {
        const e = applyErr as { stdout?: string; stderr?: string; message?: string };
        const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n");
        const conflictSet = new Set<string>(extractConflictPathsFromOutput(combined));
        try {
          const { stdout: unmerged } = await exec("git", ["diff", "--name-only", "--diff-filter=U", "-z"], {
            cwd: wtPath,
            timeout: 10_000,
          });
          for (const f of unmerged.split("\0")) {
            if (f.trim()) conflictSet.add(f.trim());
          }
        } catch {
          // ignore
        }
        const conflictFiles = [...conflictSet].sort().slice(0, 200);
        return {
          ok: true,
          result: {
            passed: false,
            conflictLegWorkerId: leg.legWorkerId,
            ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
            summary: `Three-way patch conflict while applying leg ${leg.legWorkerId}${
              conflictFiles.length > 0 ? ` (${conflictFiles.join(", ")})` : ""
            }`.slice(0, 1000),
          },
        };
      }
    }

    // 2. Run integration verification commands (shell-free)
    const receipts: GateVerifyCommandReceipt[] = [];
    for (const cmd of (opts.verifyCommands ?? []).slice(0, 8)) {
      const { invalidCommand: _inv, ...receipt } = await runVerifyCommand({
        cwd: wtPath,
        command: cmd,
        timeoutMs: opts.timeoutMs,
        extraSecrets: opts.extraSecrets,
        allowedVerifyCommands: opts.allowedVerifyCommands,
      });
      receipts.push(receipt);
      if (!receipt.passed) {
        return {
          ok: true,
          result: {
            passed: false,
            failedCommand: receipt.command,
            ...(receipt.outputTail ? { commandOutputTail: receipt.outputTail } : {}),
            receipts,
            summary: `Integration verification failed (exit ${receipt.exitCode}): ${receipt.command}`.slice(0, 1000),
          },
        };
      }
    }

    // 3. Export combined patch & optionally commit to `keepBranchName`
    let combinedPatch: string | undefined;
    let combinedFiles: Array<{ path: string; status: string; insertions?: number; deletions?: number }> | undefined;
    const exported = await exportWorkerPatch({
      workerId: opts.groupId,
      workDir: wtPath,
      base: resolvedBase,
      maxBytes: ARTIFACT_PATCH_MAX_BYTES,
      extraSecrets: opts.extraSecrets,
    });
    if (exported.ok) {
      combinedPatch = exported.export.patch;
      combinedFiles = exported.export.files;
    }

    let headSha = resolvedBase;
    let keptBranch: string | undefined;
    if (keepBranchName) {
      await exec("git", ["checkout", "-B", keepBranchName], { cwd: wtPath, timeout: 15_000 });
      await exec("git", ["add", "-A"], { cwd: wtPath, timeout: 15_000 });
      const { stdout: statusOut } = await exec("git", ["status", "--porcelain"], { cwd: wtPath, timeout: 15_000 });
      if (statusOut.trim().length > 0) {
        await exec(
          "git",
          [
            "-c",
            "user.name=Otto Premerge",
            "-c",
            "user.email=otto@local",
            "commit",
            "--no-verify",
            "-m",
            `chore(otto): premerge integration ${opts.groupId}`,
          ],
          { cwd: wtPath, timeout: 20_000 },
        );
      }
      const { stdout: revOut } = await exec("git", ["rev-parse", "HEAD"], { cwd: wtPath, timeout: 10_000 });
      headSha = revOut.trim();
      keptBranch = keepBranchName;
    }

    return {
      ok: true,
      result: {
        passed: true,
        headSha,
        ...(combinedPatch !== undefined ? { combinedPatch } : {}),
        ...(combinedFiles !== undefined ? { combinedFiles } : {}),
        ...(receipts.length > 0 ? { receipts } : {}),
        ...(keptBranch ? { keptBranch } : {}),
        summary: `Pre-merge integration passed across ${opts.legs.length} leg(s)${
          receipts.length > 0 ? ` and ${receipts.length} verification command(s)` : ""
        }.`,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
    return {
      ok: false,
      code: "premerge_failed",
      message: msg,
    };
  } finally {
    for (const f of tempPatchFiles) {
      try {
        rmSync(f, { force: true });
      } catch {
        // ignore
      }
    }
    try {
      await exec("git", ["worktree", "remove", "--force", wtPath], {
        cwd: opts.repoPath,
        timeout: 20_000,
      });
    } catch {
      try {
        rmSync(wtPath, { recursive: true, force: true });
        await exec("git", ["worktree", "prune"], { cwd: opts.repoPath, timeout: 10_000 });
      } catch {
        // ignore
      }
    }
  }
}
