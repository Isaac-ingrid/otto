import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportWorkerPatch } from "../src/patch-relay.ts";
import { runPremergeVerify } from "../src/premerge.ts";

function initPremergeRepo(): { repoDir: string; stateDir: string; baseSha: string } {
  const repoDir = mkdtempSync(join(tmpdir(), "otto-premerge-repo-"));
  const stateDir = mkdtempSync(join(tmpdir(), "otto-premerge-state-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Otto Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "otto@example.com"], { cwd: repoDir });
  writeFileSync(join(repoDir, "shared.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
  writeFileSync(
    join(repoDir, "check-legs.mjs"),
    'import { existsSync } from "node:fs"; if (!existsSync("leg1.ts") || !existsSync("leg2.ts")) process.exit(1);\n',
    "utf8",
  );
  writeFileSync(
    join(repoDir, "check-fail.mjs"),
    'console.error("Type mismatch between leg1 and leg2"); process.exit(2);\n',
    "utf8",
  );
  writeFileSync(
    join(repoDir, "check-hunks.mjs"),
    'import { readFileSync } from "node:fs"; const s = readFileSync("shared.ts", "utf8"); if (!s.includes("101") || !s.includes("202")) process.exit(1);\n',
    "utf8",
  );
  execFileSync("git", ["add", "shared.ts", "check-legs.mjs", "check-fail.mjs", "check-hunks.mjs"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  return { repoDir, stateDir, baseSha };
}

describe("Stage 4 pre-merge integration verification (premerge.ts)", () => {
  const cleanups: string[] = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      rmSync(cleanups.pop()!, { recursive: true, force: true });
    }
  });

  it("applies multiple non-overlapping leg patches, runs verifyCommands, optionally keeps integration branch, and cleans up temp worktree", async () => {
    const { repoDir, stateDir, baseSha } = initPremergeRepo();
    cleanups.push(repoDir, stateDir);

    // Leg 1 adds `leg1.ts`
    writeFileSync(join(repoDir, "leg1.ts"), "export const v1 = 10;\n", "utf8");
    const exp1 = await exportWorkerPatch({ workerId: "w-leg-1", workDir: repoDir, base: baseSha });
    rmSync(join(repoDir, "leg1.ts"));
    expect(exp1.ok).toBe(true);
    if (!exp1.ok) return;

    // Leg 2 adds `leg2.ts` importing `leg1.ts`
    writeFileSync(join(repoDir, "leg2.ts"), "export const v2 = 20;\n", "utf8");
    const exp2 = await exportWorkerPatch({ workerId: "w-leg-2", workDir: repoDir, base: baseSha });
    rmSync(join(repoDir, "leg2.ts"));
    expect(exp2.ok).toBe(true);
    if (!exp2.ok) return;

    const outcome = await runPremergeVerify({
      repoPath: repoDir,
      stateDir,
      groupId: "grp_split_1",
      baseSha,
      legs: [
        { legWorkerId: "w-leg-1", patch: exp1.export.patch },
        { legWorkerId: "w-leg-2", patch: exp2.export.patch },
      ],
      verifyCommands: ["node check-legs.mjs"],
      allowedVerifyCommands: ["node check-legs.mjs"],
      keepBranchName: "otto/integrated/grp_split_1",
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.passed).toBe(true);
    expect(outcome.result.keptBranch).toBe("otto/integrated/grp_split_1");
    expect(outcome.result.combinedFiles?.map((f) => f.path)).toEqual(["leg1.ts", "leg2.ts"]);
    expect(outcome.result.receipts).toHaveLength(1);

    // Temporary worktree directory must be completely cleaned up!
    const wtRoot = join(stateDir, "premerge-worktrees");
    expect(!existsSync(wtRoot) || readdirSync(wtRoot).length === 0).toBe(true);

    // Kept branch exists in main repo while main working tree remained untouched
    const branchSha = execFileSync("git", ["rev-parse", "otto/integrated/grp_split_1"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    expect(branchSha).toBe(outcome.result.headSha);
    expect(existsSync(join(repoDir, "leg1.ts"))).toBe(false);
  });

  it("attributes three-way merge conflicts to the exact colliding leg and file path", async () => {
    const { repoDir, stateDir, baseSha } = initPremergeRepo();
    cleanups.push(repoDir, stateDir);

    // Leg 1 rewrites line 1 of `shared.ts`
    writeFileSync(join(repoDir, "shared.ts"), "export const a = 100;\nexport const b = 2;\n", "utf8");
    const exp1 = await exportWorkerPatch({ workerId: "w-leg-a", workDir: repoDir, base: baseSha });
    execFileSync("git", ["checkout", "--", "shared.ts"], { cwd: repoDir });

    // Leg 2 also rewrites line 1 of `shared.ts` differently -> conflicts with Leg 1!
    writeFileSync(join(repoDir, "shared.ts"), "export const a = 999;\nexport const b = 2;\n", "utf8");
    const exp2 = await exportWorkerPatch({ workerId: "w-leg-b", workDir: repoDir, base: baseSha });
    execFileSync("git", ["checkout", "--", "shared.ts"], { cwd: repoDir });

    expect(exp1.ok && exp2.ok).toBe(true);
    if (!exp1.ok || !exp2.ok) return;

    const outcome = await runPremergeVerify({
      repoPath: repoDir,
      stateDir,
      groupId: "grp_conflict",
      baseSha,
      legs: [
        { legWorkerId: "w-leg-a", patch: exp1.export.patch },
        { legWorkerId: "w-leg-b", patch: exp2.export.patch },
      ],
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.passed).toBe(false);
    expect(outcome.result.conflictLegWorkerId).toBe("w-leg-b");
    expect(outcome.result.conflictFiles).toContain("shared.ts");

    const wtRoot = join(stateDir, "premerge-worktrees");
    expect(!existsSync(wtRoot) || readdirSync(wtRoot).length === 0).toBe(true);
  });

  it("reports integration verifyCommand semantic failures even when patches apply cleanly", async () => {
    const { repoDir, stateDir, baseSha } = initPremergeRepo();
    cleanups.push(repoDir, stateDir);

    writeFileSync(join(repoDir, "broken.ts"), "export const broken = true;\n", "utf8");
    const exp1 = await exportWorkerPatch({ workerId: "w-leg-sem", workDir: repoDir, base: baseSha });
    rmSync(join(repoDir, "broken.ts"));
    expect(exp1.ok).toBe(true);
    if (!exp1.ok) return;

    const outcome = await runPremergeVerify({
      repoPath: repoDir,
      stateDir,
      groupId: "grp_sem_fail",
      baseSha,
      legs: [{ legWorkerId: "w-leg-sem", patch: exp1.export.patch }],
      verifyCommands: ["node check-fail.mjs"],
      allowedVerifyCommands: ["node check-fail.mjs"],
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.passed).toBe(false);
    expect(outcome.result.failedCommand).toContain("check-fail.mjs");
    expect(outcome.result.commandOutputTail).toContain("Type mismatch between leg1 and leg2");
  });

  it("cleanly merges two legs modifying non-overlapping hunks of the SAME file via --3way --index", async () => {
    const { repoDir, stateDir } = initPremergeRepo();
    cleanups.push(repoDir, stateDir);

    const multiLine = Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n") + "\n";
    writeFileSync(join(repoDir, "shared.ts"), multiLine, "utf8");
    execFileSync("git", ["add", "shared.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "expand shared.ts"], { cwd: repoDir });
    const base2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    // Leg 1 edits line 1
    writeFileSync(join(repoDir, "shared.ts"), multiLine.replace("line1 = 1;", "line1 = 101;"), "utf8");
    const exp1 = await exportWorkerPatch({ workerId: "w-same-1", workDir: repoDir, base: base2 });
    execFileSync("git", ["checkout", "--", "shared.ts"], { cwd: repoDir });

    // Leg 2 edits line 20 (non-overlapping hunk in the same file!)
    writeFileSync(join(repoDir, "shared.ts"), multiLine.replace("line20 = 20;", "line20 = 202;"), "utf8");
    const exp2 = await exportWorkerPatch({ workerId: "w-same-2", workDir: repoDir, base: base2 });
    execFileSync("git", ["checkout", "--", "shared.ts"], { cwd: repoDir });

    expect(exp1.ok && exp2.ok).toBe(true);
    if (!exp1.ok || !exp2.ok) return;

    const outcome = await runPremergeVerify({
      repoPath: repoDir,
      stateDir,
      groupId: "grp_same_file_clean",
      baseSha: base2,
      legs: [
        { legWorkerId: "w-same-1", patch: exp1.export.patch },
        { legWorkerId: "w-same-2", patch: exp2.export.patch },
      ],
      verifyCommands: ["node check-hunks.mjs"],
      allowedVerifyCommands: ["node check-hunks.mjs"],
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.passed).toBe(true);
  });

  it("refuses keepBranchName outside otto/ without touching existing local branches", async () => {
    const { repoDir, stateDir, baseSha } = initPremergeRepo();
    cleanups.push(repoDir, stateDir);

    // Create a local 'develop' branch pointing at a distinct commit.
    execFileSync("git", ["checkout", "-b", "develop"], { cwd: repoDir });
    writeFileSync(join(repoDir, "develop-only.txt"), "important\n", "utf8");
    execFileSync("git", ["add", "develop-only.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "develop commit"], { cwd: repoDir });
    const developShaBefore = execFileSync("git", ["rev-parse", "develop"], { cwd: repoDir, encoding: "utf8" }).trim();
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });

    writeFileSync(join(repoDir, "leg1.ts"), "export const x = 1;\n", "utf8");
    const exp1 = await exportWorkerPatch({ workerId: "w-leg-1", workDir: repoDir, base: baseSha });
    rmSync(join(repoDir, "leg1.ts"));
    expect(exp1.ok).toBe(true);
    if (!exp1.ok) return;

    const outcome = await runPremergeVerify({
      repoPath: repoDir,
      stateDir,
      groupId: "grp_bad_branch",
      baseSha,
      legs: [{ legWorkerId: "w-leg-1", patch: exp1.export.patch }],
      keepBranchName: "develop",
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("premerge_failed");
      expect(outcome.message).toContain("otto/");
    }
    const developShaAfter = execFileSync("git", ["rev-parse", "develop"], { cwd: repoDir, encoding: "utf8" }).trim();
    expect(developShaAfter).toBe(developShaBefore);
  });

  it("isolates core.hooksPath so pre-commit, post-checkout, and post-commit repo hooks never execute, and refuses overwriting existing otto/* branches (S1)", async () => {
    const { repoDir, stateDir, baseSha } = initPremergeRepo();
    cleanups.push(repoDir, stateDir);

    const hooksDir = join(repoDir, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const marker = join(stateDir, "hook-ran.marker");
    for (const hookName of ["pre-commit", "post-checkout", "post-commit", "prepare-commit-msg"]) {
      const hookPath = join(hooksDir, hookName);
      writeFileSync(
        hookPath,
        `#!/bin/sh\necho ${hookName} >> "${marker.replace(/\\/g, "/")}"\nexit 1\n`,
        "utf8",
      );
      chmodSync(hookPath, 0o755);
    }

    writeFileSync(join(repoDir, "hooked.ts"), "export const ok = true;\n", "utf8");
    const exp = await exportWorkerPatch({ workerId: "w-hook", workDir: repoDir, base: baseSha });
    rmSync(join(repoDir, "hooked.ts"));
    expect(exp.ok).toBe(true);
    if (!exp.ok) return;

    const outcome = await runPremergeVerify({
      repoPath: repoDir,
      stateDir,
      groupId: "grp_no_verify",
      baseSha,
      legs: [{ legWorkerId: "w-hook", patch: exp.export.patch }],
      keepBranchName: "otto/integrated/no-verify-check",
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.passed).toBe(true);
    expect(outcome.result.keptBranch).toBe("otto/integrated/no-verify-check");
    expect(existsSync(marker)).toBe(false);

    // S1: attempting to overwrite an already-existing otto/* branch MUST fail closed!
    const existingShaBefore = execFileSync("git", ["rev-parse", "otto/integrated/no-verify-check"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    const overwriteAttempt = await runPremergeVerify({
      repoPath: repoDir,
      stateDir,
      groupId: "grp_overwrite_otto",
      baseSha,
      legs: [],
      keepBranchName: "otto/integrated/no-verify-check",
    });
    expect(overwriteAttempt.ok).toBe(false);
    if (!overwriteAttempt.ok) {
      expect(overwriteAttempt.message).toContain("Refused to overwrite existing local branch");
    }
    const existingShaAfter = execFileSync("git", ["rev-parse", "otto/integrated/no-verify-check"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    expect(existingShaAfter).toBe(existingShaBefore);

    // S1: baseSha starting with '-' is rejected before reaching git rev-parse
    const badBase = await runPremergeVerify({
      repoPath: repoDir,
      stateDir,
      groupId: "grp_bad_base",
      baseSha: "--all",
      legs: [],
    });
    expect(badBase.ok).toBe(false);
    if (!badBase.ok) {
      expect(badBase.code).toBe("base_not_found");
      expect(badBase.message).toMatch(/unsafe baseSha/i);
    }
  });
});
