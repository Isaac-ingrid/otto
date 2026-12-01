import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { redactValue, resolveBoundedCommand, runBoundedChild } from "../src/bounded-child.ts";
import { matchesVerifyAllowlist, runLocalGateCheck, runVerifyCommand } from "../src/gate-check.ts";
import { pidAlive } from "../src/locks.ts";
import { runPremergeVerify } from "../src/premerge.ts";
import { computeProbeApprovalDigest, runApprovedProbe, type StoredProbeConfig } from "../src/probes.ts";
import { computeHooksApprovalDigest, hookLogPath, runWorktreeHook, type RepoHooksConfig } from "../src/hooks.ts";
import { LocalStore } from "../src/store.ts";

describe("bounded-child (F11 / Feature F6), probe data redaction (S9) & verify allowlist (Feature F5)", () => {
  it("settles promptly on timeout and reaps grandchildren even when they inherit open stdout/stderr pipes or reparent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "otto-bounded-timeout-"));
    try {
      const pidFile = join(dir, "grandchild.pid");
      const script = join(dir, "spawn-grandchild.mjs");
      writeFileSync(
        script,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", "inherit", "inherit"] });',
          `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
          'console.log("parent-started:" + child.pid);',
          "setTimeout(() => {}, 30000);",
        ].join("\n"),
        "utf8",
      );

      const t0 = Date.now();
      const res = await runBoundedChild({
        command: process.execPath,
        args: [script],
        cwd: dir,
        timeoutMs: 350,
      });
      const elapsed = Date.now() - t0;

      expect(res.ok).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(res.exitCode).toBe(124);
      // Must not hang waiting for the 30s grandchild to close stdout, and grandchild must be reaped!
      expect(elapsed).toBeLessThan(6_000);
      if (process.platform !== "win32") {
        const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
        expect(grandchildPid).toBeGreaterThan(1);
        expect(pidAlive(grandchildPid)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves Windows .cmd JS shims without cmd.exe and refuses shell-only .bat shims", () => {
    const dir = mkdtempSync(join(tmpdir(), "otto-shim-resolve-"));
    try {
      const jsEntry = join(dir, "tool-cli.js");
      const cmdShim = join(dir, "mytool.cmd");
      const rawBat = join(dir, "raw.bat");
      writeFileSync(jsEntry, "console.log('ok');\n", "utf8");
      writeFileSync(cmdShim, '@"%_prog%"  "%dp0%\\tool-cli.js" %*\r\n', "utf8");
      writeFileSync(rawBat, "@echo off\r\necho plain batch\r\n", "utf8");

      // N14: by default (allowWindowsCmdShim: false), .cmd/.bat shim extraction is refused so
      // hooks/probes can never silently execute an unapproved .js file referenced inside a batch script.
      expect(
        resolveBoundedCommand("mytool", { PATH: dir }, { platform: "win32", nodePath: "C:\\node\\node.exe" }).ok,
      ).toBe(false);
      expect(
        resolveBoundedCommand(cmdShim, { PATH: dir }, { platform: "win32", nodePath: "C:\\node\\node.exe" }).ok,
      ).toBe(false);

      // When explicitly opted in (gate-check PATH tools like pnpm.cmd), JS shim resolution succeeds.
      const resolvedBare = resolveBoundedCommand(
        "mytool",
        { PATH: dir },
        { platform: "win32", nodePath: "C:\\node\\node.exe", allowWindowsCmdShim: true },
      );
      expect(resolvedBare).toEqual({
        ok: true,
        bin: "C:\\node\\node.exe",
        prefixArgs: [jsEntry],
      });

      const resolvedExplicit = resolveBoundedCommand(
        cmdShim,
        { PATH: dir },
        { platform: "win32", nodePath: "C:\\node\\node.exe", allowWindowsCmdShim: true },
      );
      expect(resolvedExplicit).toEqual({
        ok: true,
        bin: "C:\\node\\node.exe",
        prefixArgs: [jsEntry],
      });

      const refusedBat = resolveBoundedCommand(
        rawBat,
        { PATH: dir },
        { platform: "win32", nodePath: "C:\\node\\node.exe", allowWindowsCmdShim: true },
      );
      expect(refusedBat.ok).toBe(false);
      if (!refusedBat.ok) {
        expect(refusedBat.error).toContain("shell execution is disabled");
      }

      // Linux resolution keeps bare commands and executable scripts shell-free while routing .mjs/.js to nodePath
      expect(
        resolveBoundedCommand("pnpm", { PATH: "/usr/local/bin:/usr/bin" }, { platform: "linux", nodePath: "/usr/bin/node" }),
      ).toEqual({
        ok: true,
        bin: "pnpm",
        prefixArgs: [],
      });
      expect(
        resolveBoundedCommand("/home/dev/.otto/hooks/setup.sh", { PATH: "/usr/bin" }, { platform: "linux", nodePath: "/usr/bin/node" }),
      ).toEqual({
        ok: true,
        bin: "/home/dev/.otto/hooks/setup.sh",
        prefixArgs: [],
      });
      expect(
        resolveBoundedCommand("/home/dev/.otto/hooks/setup.mjs", { PATH: "/usr/bin" }, { platform: "linux", nodePath: "/usr/bin/node" }),
      ).toEqual({
        ok: true,
        bin: "/usr/bin/node",
        prefixArgs: ["/home/dev/.otto/hooks/setup.mjs"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scrubs explicit secrets and token shapes recursively inside probe output.data and summary (S9)", async () => {
    const connectorSecret = "otto_connector_secret_token_987654321";
    const ghSecret = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";

    // Unit-level recursive redaction check
    const scrubbed = redactValue(
      {
        token: connectorSecret,
        nested: [{ header: `Bearer ${ghSecret}`, count: 3, ok: true }],
      },
      [connectorSecret],
    ) as { token: string; nested: Array<{ header: string; count: number; ok: boolean }> };
    expect(scrubbed.token).not.toContain(connectorSecret);
    expect(scrubbed.nested[0]!.header).not.toContain(ghSecret);
    expect(scrubbed.nested[0]!.count).toBe(3);

    // End-to-end approved probe execution check
    const stateDir = mkdtempSync(join(tmpdir(), "otto-probe-redact-"));
    try {
      const probesDir = join(stateDir, "probes");
      mkdirSync(probesDir, { recursive: true });
      const scriptPath = join(probesDir, "leak-check.mjs");
      writeFileSync(
        scriptPath,
        [
          `console.log(JSON.stringify({`,
          `  triggered: true,`,
          `  summary: "leaked " + ${JSON.stringify(connectorSecret)},`,
          `  data: { raw: ${JSON.stringify(connectorSecret)}, items: [{ gh: ${JSON.stringify(ghSecret)} }] },`,
          `}));`,
        ].join("\n"),
        "utf8",
      );
      chmodSync(scriptPath, 0o755);

      const digest = computeProbeApprovalDigest(stateDir, "leak-check", "leak-check.mjs");
      expect(digest.ok).toBe(true);
      if (!digest.ok) throw new Error("digest failed");

      const config: StoredProbeConfig = {
        probeName: "leak-check",
        script: "leak-check.mjs",
        approvedSha256: digest.sha256,
        approvedAt: Date.now(),
      };
      const result = await runApprovedProbe({
        stateDir,
        config,
        secrets: [connectorSecret],
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.output.summary).not.toContain(connectorSecret);
        const serializedData = JSON.stringify(result.output.data);
        expect(serializedData).not.toContain(connectorSecret);
        expect(serializedData).not.toContain(ghSecret);
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("enforces local per-repo verifyCommands allowlist across matchesVerifyAllowlist, LocalStore, gate-check, and premerge (Feature F5)", async () => {
    expect(matchesVerifyAllowlist(["pnpm", "test", "--filter", "steward"], ["pnpm test"])).toBe(true);
    expect(matchesVerifyAllowlist(["pnpm-evil", "test"], ["pnpm"])).toBe(false);
    expect(matchesVerifyAllowlist(["node", "-e", "1"], [])).toBe(false);
    // Shell wrappers in allowlist rules are ignored (fail-closed)
    expect(matchesVerifyAllowlist(["bash", "-c", "echo hi"], ["bash -c"])).toBe(false);

    const root = mkdtempSync(join(tmpdir(), "otto-verify-allow-"));
    try {
      // LocalStore persistence round-trip
      const store = new LocalStore(join(root, "connector.sqlite"));
      try {
        store.addRepo({
          repoId: "repo-allow-1",
          name: "demo",
          path: root,
          capability: { kind: "plain" },
        });
        expect(store.getRepo("repo-allow-1")?.verifyAllowlist).toBeNull();
        expect(store.setRepoVerifyAllowlist("repo-allow-1", ["pnpm test", "node -e"])).toBe(true);
        expect(store.getRepo("repo-allow-1")?.verifyAllowlist).toEqual(["pnpm test", "node -e"]);
        expect(store.setRepoVerifyAllowlist("repo-allow-1", [])).toBe(true);
        expect(store.getRepo("repo-allow-1")?.verifyAllowlist).toEqual([]);
        expect(store.setRepoVerifyAllowlist("repo-allow-1", null)).toBe(true);
        expect(store.getRepo("repo-allow-1")?.verifyAllowlist).toBeNull();
      } finally {
        store.close();
      }

      // Direct runVerifyCommand allowlist enforcement (using script file since inline node -e is blocked by S8)
      const okScript = join(root, "verify-ok.mjs");
      writeFileSync(okScript, 'console.log("ok");\n', "utf8");
      const allowed = await runVerifyCommand({
        cwd: root,
        command: `${JSON.stringify(process.execPath)} ${JSON.stringify(okScript)}`,
        allowedVerifyCommands: [`${JSON.stringify(process.execPath)} ${JSON.stringify(okScript)}`],
      });
      expect(allowed.passed).toBe(true);
      expect(allowed.exitCode).toBe(0);

      // S8: missing/null allowlist fails closed by default
      const deniedDefault = await runVerifyCommand({
        cwd: root,
        command: `${JSON.stringify(process.execPath)} ${JSON.stringify(okScript)}`,
        allowedVerifyCommands: null,
      });
      expect(deniedDefault.passed).toBe(false);
      expect(deniedDefault.exitCode).toBe(126);
      expect(deniedDefault.outputTail).toContain("otto repo-config");

      const refused = await runVerifyCommand({
        cwd: root,
        command: `${JSON.stringify(process.execPath)} --version`,
        allowedVerifyCommands: [`${JSON.stringify(process.execPath)} ${JSON.stringify(okScript)}`],
      });
      expect(refused.passed).toBe(false);
      expect(refused.exitCode).toBe(126);
      expect(refused.invalidCommand).toBe(true);
      expect(refused.outputTail).toContain("otto repo-config");

      // Git repo for runLocalGateCheck & runPremergeVerify allowlist checks
      const repoDir = join(root, "git-repo");
      const stateDir = join(root, "state");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main", repoDir]);
      execFileSync("git", ["-C", repoDir, "config", "user.email", "dev@example.com"]);
      execFileSync("git", ["-C", repoDir, "config", "user.name", "Dev"]);
      writeFileSync(join(repoDir, "a.txt"), "v1\n", "utf8");
      execFileSync("git", ["-C", repoDir, "add", "."]);
      execFileSync("git", ["-C", repoDir, "commit", "-m", "init"]);
      const baseSha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeFileSync(join(repoDir, "a.txt"), "v2\n", "utf8");

      const gateBlocked = await runLocalGateCheck({
        workDir: repoDir,
        baseSha,
        contract: {
          inScope: ["a.txt"],
          verifyCommands: [`${JSON.stringify(process.execPath)} --version`],
        },
        allowedVerifyCommands: [`${JSON.stringify(process.execPath)} ${JSON.stringify(okScript)}`],
      });
      expect(gateBlocked.passed).toBe(false);
      expect(gateBlocked.failureCode).toBe("invalid_verify_command");
      expect(gateBlocked.commands[0]?.exitCode).toBe(126);

      const premergeDenied = await runPremergeVerify({
        repoPath: repoDir,
        stateDir,
        groupId: "grp-deny",
        baseSha,
        legs: [],
        verifyCommands: [`${JSON.stringify(process.execPath)} ${JSON.stringify(okScript)}`],
        allowedVerifyCommands: [],
      });
      expect(premergeDenied.ok).toBe(true);
      if (premergeDenied.ok) {
        expect(premergeDenied.result.passed).toBe(false);
        expect(premergeDenied.result.receipts?.[0]?.exitCode).toBe(126);
        expect(premergeDenied.result.commandOutputTail).toContain("allowlist");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs cross-platform .mjs worktree hooks via runBoundedChild with scrubbed env, redacted logs, and timeout/abort enforcement", async () => {
    const root = mkdtempSync(join(tmpdir(), "otto-hook-mjs-"));
    const secret = "otto_hook_secret_token_xyz987654";
    const prevOttoEnv = process.env.OTTO_TEST_LEAK;
    process.env.OTTO_TEST_LEAK = "must-not-leak";
    try {
      const stateDir = join(root, "state");
      const hooksDir = join(stateDir, "hooks");
      const worktreeDir = join(root, "wt");
      mkdirSync(hooksDir, { recursive: true });
      mkdirSync(worktreeDir, { recursive: true });

      const setupPath = join(hooksDir, "setup.mjs");
      writeFileSync(
        setupPath,
        [
          'import { writeFileSync } from "node:fs";',
          'writeFileSync("hook-env.json", JSON.stringify({ leak: process.env.OTTO_TEST_LEAK ?? null }));',
          'console.log("setup ok " + ' + JSON.stringify(secret) + ');',
        ].join("\n"),
        "utf8",
      );
      const slowPath = join(hooksDir, "slow.mjs");
      writeFileSync(slowPath, "setTimeout(() => {}, 30000);\n", "utf8");

      const baseHooks: RepoHooksConfig = {
        setupHook: "setup.mjs",
        archiveHook: "slow.mjs",
        hookApprovedSha256: null,
        hookApprovedAt: null,
      };
      const digest = computeHooksApprovalDigest(stateDir, baseHooks);
      expect(digest.ok).toBe(true);
      if (!digest.ok) throw new Error("digest failed");
      const approvedHooks: RepoHooksConfig = {
        ...baseHooks,
        hookApprovedSha256: digest.sha256,
        hookApprovedAt: Date.now(),
      };

      await runWorktreeHook({
        phase: "setup",
        workerId: "w_hook_1",
        repoName: "demo",
        repoPath: root,
        worktreePath: worktreeDir,
        hooks: approvedHooks,
        stateDir,
        secrets: [secret],
      });

      const envDump = JSON.parse(readFileSync(join(worktreeDir, "hook-env.json"), "utf8")) as { leak: string | null };
      expect(envDump.leak).toBeNull();
      const logText = readFileSync(hookLogPath(stateDir, "w_hook_1"), "utf8");
      expect(logText).toContain("setup ok");
      expect(logText).not.toContain(secret);

      // Timeout enforcement on archive .mjs hook
      await expect(
        runWorktreeHook({
          phase: "archive",
          workerId: "w_hook_1",
          repoName: "demo",
          repoPath: root,
          worktreePath: worktreeDir,
          hooks: approvedHooks,
          stateDir,
          timeoutMs: 300,
        }),
      ).rejects.toMatchObject({
        code: "archive_hook_failed",
        message: expect.stringContaining("timed out"),
      });

      // Pre-aborted signal returns immediately
      const ac = new AbortController();
      ac.abort();
      await expect(
        runWorktreeHook({
          phase: "archive",
          workerId: "w_hook_1",
          repoName: "demo",
          repoPath: root,
          worktreePath: worktreeDir,
          hooks: approvedHooks,
          stateDir,
          abortSignal: ac.signal,
        }),
      ).rejects.toMatchObject({
        code: "archive_hook_failed",
        message: expect.stringContaining("aborted"),
      });
    } finally {
      if (prevOttoEnv === undefined) delete process.env.OTTO_TEST_LEAK;
      else process.env.OTTO_TEST_LEAK = prevOttoEnv;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
