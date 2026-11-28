import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAdapter } from "../src/codex-adapter.ts";
import {
  applyInitialPatchInWorktree,
  exportWorkerPatch,
  PatchApplyError,
} from "../src/patch-relay.ts";
import { createReadonlyWorktree, WorktreeManager } from "../src/worktree.ts";

function initTempGitRepo(): { dir: string; baseSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "otto-patch-relay-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Otto Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "otto@example.com"], { cwd: dir });
  writeFileSync(join(dir, "hello.txt"), "line 1\nline 2\n", "utf8");
  execFileSync("git", ["add", "hello.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  return { dir, baseSha };
}

describe("Stage 1 cross-machine patch relay", () => {
  const cleanups: string[] = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const dir = cleanups.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports tracked edits + untracked text files, redacts secrets, and applies cleanly on write & readonly worktrees", async () => {
    const src = initTempGitRepo();
    cleanups.push(src.dir);

    // Simulate edits + untracked file in source worker worktree
    writeFileSync(join(src.dir, "hello.txt"), "line 1\nline 2 updated\n", "utf8");
    writeFileSync(join(src.dir, "added.ts"), "export const token = 'SUPER_SECRET_12345';\n", "utf8");

    const exported = await exportWorkerPatch({
      workerId: "w-src",
      workDir: src.dir,
      base: src.baseSha,
      extraSecrets: ["SUPER_SECRET_12345"],
    });
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;

    expect(exported.export.baseSha).toBe(src.baseSha);
    expect(exported.export.files.map((f) => `${f.status}:${f.path}`)).toEqual([
      "A:added.ts",
      "M:hello.txt",
    ]);
    expect(exported.export.patch).not.toContain("SUPER_SECRET_12345");
    expect(exported.export.patch).toContain("[redacted]");

    // Clone into a simulated second machine repository sharing commit history
    const dstRepo = mkdtempSync(join(tmpdir(), "otto-patch-dst-"));
    const stateDir = mkdtempSync(join(tmpdir(), "otto-patch-state-"));
    cleanups.push(dstRepo, stateDir);
    execFileSync("git", ["clone", "--quiet", src.dir, dstRepo]);

    // 1. Apply onto a detached-HEAD readonly worktree (e.g. cross-machine verifier)
    const ro = await createReadonlyWorktree(dstRepo, {
      worktreesRoot: join(stateDir, "worktrees"),
      base: exported.export.baseSha,
      threadId: "t-ro",
    });
    await applyInitialPatchInWorktree({
      worktreePath: ro.path,
      stateDir,
      initialPatch: {
        baseSha: exported.export.baseSha,
        patch: exported.export.patch,
        sha256: exported.export.sha256,
      },
    });
    expect(readFileSync(join(ro.path, "hello.txt"), "utf8")).toBe("line 1\nline 2 updated\n");
    expect(readFileSync(join(ro.path, "added.ts"), "utf8")).toContain("[redacted]");

    // 2. Apply onto an isolated write worktree (e.g. cross-machine continuation)
    const wtm = new WorktreeManager({ worktreesRoot: join(stateDir, "write-worktrees") });
    const wr = await wtm.create({ repoPath: dstRepo, threadId: "t-wr", base: exported.export.baseSha });
    await applyInitialPatchInWorktree({
      worktreePath: wr.path,
      stateDir,
      initialPatch: {
        baseSha: exported.export.baseSha,
        patch: exported.export.patch,
        sha256: exported.export.sha256,
      },
    });
    expect(readFileSync(join(wr.path, "hello.txt"), "utf8")).toBe("line 1\nline 2 updated\n");
    expect(readFileSync(join(wr.path, "added.ts"), "utf8")).toContain("[redacted]");
  });

  it("rejects binary files and oversized patches explicitly", async () => {
    const src = initTempGitRepo();
    cleanups.push(src.dir);

    writeFileSync(join(src.dir, "image.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    const binRes = await exportWorkerPatch({
      workerId: "w-bin",
      workDir: src.dir,
      base: src.baseSha,
    });
    expect(binRes).toMatchObject({ ok: false, code: "binary_unsupported" });
    rmSync(join(src.dir, "image.bin"));

    writeFileSync(join(src.dir, "huge.txt"), "x".repeat(4096), "utf8");
    const sizeRes = await exportWorkerPatch({
      workerId: "w-big",
      workDir: src.dir,
      base: src.baseSha,
      maxBytes: 2048,
    });
    expect(sizeRes).toMatchObject({ ok: false, code: "patch_too_large" });
  });

  it("rejects checksum mismatch and three-way merge conflicts", async () => {
    const src = initTempGitRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "otto-patch-err-"));
    cleanups.push(src.dir, stateDir);

    writeFileSync(join(src.dir, "hello.txt"), "line 1\nfrom patch\n", "utf8");
    const exported = await exportWorkerPatch({
      workerId: "w-err",
      workDir: src.dir,
      base: src.baseSha,
    });
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;

    // Reset working tree and test bad checksum
    execFileSync("git", ["checkout", "--", "hello.txt"], { cwd: src.dir });
    await expect(
      applyInitialPatchInWorktree({
        worktreePath: src.dir,
        stateDir,
        initialPatch: {
          baseSha: exported.export.baseSha,
          patch: exported.export.patch,
          sha256: "0".repeat(64),
        },
      }),
    ).rejects.toMatchObject({ code: "patch_checksum_mismatch" } satisfies Partial<PatchApplyError>);

    // Create divergent conflicting commit and verify patch_conflict
    writeFileSync(join(src.dir, "hello.txt"), "line 1\nconflicting local change\n", "utf8");
    execFileSync("git", ["commit", "-am", "diverge"], { cwd: src.dir });
    await expect(
      applyInitialPatchInWorktree({
        worktreePath: src.dir,
        stateDir,
        initialPatch: {
          baseSha: exported.export.baseSha,
          patch: exported.export.patch,
          sha256: exported.export.sha256,
        },
      }),
    ).rejects.toMatchObject({ code: "patch_conflict" } satisfies Partial<PatchApplyError>);
  });

  it("passes per-worker StartSpec.reasoningEffort to CodexAdapter CLI args", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "otto-codex-eff-"));
    cleanups.push(stateDir);
    const adapter = new CodexAdapter({ stateDir, command: ["codex"], reasoningEffort: "low" });
    const args = adapter.buildArgs(
      {
        workerId: "w-1",
        threadId: "t-1",
        cwd: stateDir,
        mode: "readonly",
        prompt: "inspect architecture",
        commandId: "cmd-1",
        reasoningEffort: "xhigh",
      },
      {
        serverPath: "/tmp/server.mjs",
        reportFile: "/tmp/report.json",
        proposalsFile: "/tmp/proposals.jsonl",
      },
      [],
    );
    expect(args).toContain('model_reasoning_effort="xhigh"');
  });
});
