import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../src/events.ts";
import { parseVerifyArgv, runLocalGateCheck } from "../src/gate-check.ts";
import { LocalStore } from "../src/store.ts";
import { WorkerManager, type StartWorkerArgs } from "../src/worker-manager.ts";
import {
  fakePiAdapter,
  makeGitRepo,
  reportRun,
  tmpDir,
  waitFor,
  writeScenario,
  type ScenarioStep,
} from "./helpers.ts";

interface EmittedEvent {
  workerId: string;
  seq: number;
  ts: number;
  type: string;
  [key: string]: unknown;
}

describe("Stage 3 deterministic local gate (gate-check + WorkerManager)", () => {
  let dir: string;
  let stateDir: string;
  let repo: string;
  let store: LocalStore;
  let eventLog: EventLog;
  let events: EmittedEvent[];
  let manager: WorkerManager | undefined;
  const workerIds = new Set<string>();

  beforeEach(async () => {
    dir = tmpDir("otto-gate-test");
    stateDir = join(dir, "state");
    repo = await makeGitRepo(dir);
    store = new LocalStore(join(stateDir, "connector.sqlite"));
    eventLog = new EventLog(store.database);
    events = [];
  });

  afterEach(async () => {
    for (const workerId of workerIds) {
      await manager?.stopProcess(workerId).catch(() => undefined);
    }
    workerIds.clear();
    manager = undefined;
    await new Promise((resolve) => setTimeout(resolve, 80));
    store?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  function setupManager(runs: ScenarioStep[][]): void {
    const scenario = writeScenario(dir, "scenario", runs);
    manager = new WorkerManager({
      store,
      stateDir,
      adapter: fakePiAdapter(stateDir, scenario),
      emit: (workerId, fields) => {
        const stored = eventLog.append(workerId, fields);
        events.push(JSON.parse(stored.payload) as EmittedEvent);
      },
    });
  }

  it("checks inScope, doNotEdit, shell-free verifyCommands, and secret redaction", async () => {
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    writeFileSync(join(repo, "secret.env"), "x=1\n", "utf8");
    writeFileSync(join(repo, "outside.txt"), "hello\n", "utf8");

    const scopeFail = await runLocalGateCheck({
      workDir: repo,
      baseSha,
      contract: {
        inScope: ["src/**"],
        doNotEdit: ["secret.env"],
        verifyCommands: ['node -e "process.exit(0)"'],
      },
    });
    expect(scopeFail.passed).toBe(false);
    expect(scopeFail.outOfScopeFiles).toEqual(["outside.txt", "secret.env"]);
    expect(scopeFail.doNotEditViolations).toEqual(["secret.env"]);
    expect(scopeFail.failureCode).toBe("do_not_edit_violation");
    expect(scopeFail.commands).toEqual([]);

    rmSync(join(repo, "secret.env"));
    rmSync(join(repo, "outside.txt"));
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src/feature.ts"), "export const ok = 1;\n", "utf8");
    writeFileSync(
      join(repo, "src/verify-secret.mjs"),
      'console.log("MY_SECRET_VAL");\n',
      "utf8",
    );
    writeFileSync(
      join(repo, "src/verify-env.mjs"),
      'console.log(process.env.OTTO_TEST_GATE_SECRET ?? "SCRUBBED");\n',
      "utf8",
    );

    // S8: default fail-closed when no local verifyAllowlist is configured
    const defaultRefused = await runLocalGateCheck({
      workDir: repo,
      baseSha,
      contract: {
        inScope: ["src/**"],
        verifyCommands: ["node src/verify-secret.mjs"],
      },
    });
    expect(defaultRefused.passed).toBe(false);
    expect(defaultRefused.failureCode).toBe("invalid_verify_command");
    expect(defaultRefused.commands[0]?.exitCode).toBe(126);
    expect(defaultRefused.commands[0]?.outputTail).toContain("otto repo-config");

    const shellMetaRejected = await runLocalGateCheck({
      workDir: repo,
      baseSha,
      contract: {
        inScope: ["src/**"],
        verifyCommands: ["echo ok && exit 0"],
      },
      allowedVerifyCommands: ["echo"],
    });
    expect(shellMetaRejected.passed).toBe(false);
    expect(shellMetaRejected.commands[0]?.exitCode).toBe(126);

    const verifyPass = await runLocalGateCheck({
      workDir: repo,
      baseSha,
      contract: {
        inScope: ["src/**"],
        verifyCommands: ["node src/verify-secret.mjs"],
      },
      allowedVerifyCommands: ["node src/verify-secret.mjs"],
      extraSecrets: ["MY_SECRET_VAL"],
    });
    expect(verifyPass.passed).toBe(true);
    expect(verifyPass.commands).toHaveLength(1);
    expect(verifyPass.commands[0]?.exitCode).toBe(0);
    expect(verifyPass.commands[0]?.outputTail).toContain("[redacted]");
    expect(verifyPass.commands[0]?.outputTail).not.toContain("MY_SECRET_VAL");

    // S8: explicit shell wrappers, interpreter inline-eval flags, package dlx/exec, git -c, and control chars are rejected
    for (const cmd of [
      "bash -c 'echo pwned'",
      "/bin/sh -c 'echo pwned'",
      "cmd.exe /c echo pwned",
      "powershell -Command echo",
      "env bash -c 'echo pwned'",
      "node -e 'process.exit(0)'",
      "node -pe 'process.exit(0)'",
      "node --conditions foo -e 'process.exit(0)'",
      "node -C -- -e 'process.exit(0)'",
      "node --require=./evil.js src/verify-secret.mjs",
      "bun --preload=./evil.js test",
      "bun test --preload ./evil.js",
      "bun x evil-pkg",
      "python3 -c 'import os'",
      "python3.12 -cimport",
      "python3 -W ignore -c 'import os'",
      "python3 -W -m -c 'import os'",
      "pnpm dlx evil-pkg",
      "pnpm --filter app exec sh",
      "git -c core.sshCommand=evil status",
      "git -ccore.sshCommand=evil status",
      "git -C repo -c core.sshCommand=evil status",
      "git fetch --upload-pack=evil origin",
      "node src/verify-secret.mjs\necho 2",
    ]) {
      const res = await runLocalGateCheck({
        workDir: repo,
        baseSha,
        contract: { inScope: ["src/**"], verifyCommands: [cmd] },
        allowedVerifyCommands: ["node", "bun", "python3", "python3.12", "pnpm", "git", "env", "bash"],
      });
      expect(res.passed, `should reject ${cmd}`).toBe(false);
      expect(res.commands[0]?.exitCode).toBe(126);
    }

    // Legitimate post-script, post-subcommand, and post-`--` flags must NOT be falsely rejected
    for (const safeCmd of [
      "python3 -m pytest -c pyproject.toml",
      "python3 -u -m pytest -c pyproject.toml",
      "python3 scripts/verify.py -c config.json",
      "node src/verify-secret.mjs -p 3000 -r summary",
      "node --test src/verify-secret.mjs -p 3000",
      "git grep -c TODO",
      "git diff -c",
      "pnpm test -- exec",
      "ruby test.rb -e production",
      "php vendor/bin/phpunit -r report",
    ]) {
      expect(parseVerifyArgv(safeCmd), `should accept ${safeCmd}`).toMatchObject({ ok: true });
    }

    process.env.OTTO_TEST_GATE_SECRET = "leaked-env-token";
    try {
      const scrubbed = await runLocalGateCheck({
        workDir: repo,
        baseSha,
        contract: {
          inScope: ["src/**"],
          verifyCommands: ["node src/verify-env.mjs"],
        },
        allowedVerifyCommands: ["node src/verify-env.mjs"],
      });
      expect(scrubbed.passed).toBe(true);
      expect(scrubbed.commands[0]?.outputTail).toContain("SCRUBBED");
      expect(scrubbed.commands[0]?.outputTail).not.toContain("leaked-env-token");
    } finally {
      delete process.env.OTTO_TEST_GATE_SECRET;
    }
  });

  it("holds report(done) for 1 local self-repair turn when contract fails, then attaches passing gateReceipt", async () => {
    setupManager([
      // Turn 1: writes out-of-scope file `notes.txt` alongside `src/app.ts`
      reportRun(
        { status: "done", summary: "First attempt with stray file", changes: ["src/app.ts", "notes.txt"] },
        {
          shellBefore: `"${process.execPath}" -e "const fs=require('node:fs');fs.mkdirSync('src',{recursive:true});fs.writeFileSync('src/app.ts','ok');fs.writeFileSync('notes.txt','oops')"`,
          tool: "edit",
        },
      ),
      // Turn 2 (self-repair): removes out-of-scope `notes.txt` and reports done cleanly
      reportRun(
        { status: "done", summary: "Cleaned up stray file", changes: ["src/app.ts"] },
        {
          shellBefore: `"${process.execPath}" -e "require('node:fs').rmSync('notes.txt',{force:true})"`,
          tool: "edit",
        },
      ),
    ]);
    writeFileSync(
      join(repo, "check-app.mjs"),
      'import { existsSync } from "node:fs"; if (!existsSync("src/app.ts")) process.exit(1);\n',
      "utf8",
    );
    execFileSync("git", ["add", "check-app.mjs"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "add check-app.mjs"], { cwd: repo });

    store.addRepo({
      repoId: repo,
      name: "repo-gate",
      path: repo,
      capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null },
    });
    store.setRepoVerifyAllowlist(repo, ["node check-app.mjs"]);

    const startArgs: StartWorkerArgs = {
      workerId: "w-gate-self-repair",
      threadId: "t-gate-1",
      repoId: repo,
      mode: "write",
      prompt: "Implement src/app.ts only",
      contract: {
        inScope: ["src/**"],
        verifyCommands: ["node check-app.mjs"],
      },
    };
    workerIds.add(startArgs.workerId);

    await manager!.startWorker("cmd-gate-1", startArgs);
    await waitFor(() => events.find((e) => e.type === "settled"), 15_000, "final settled event");

    // Exactly ONE `report` event should have been emitted (the premature first report was held!)
    const reports = events.filter((e) => e.type === "report");
    expect(reports).toHaveLength(1);
    expect(reports[0]?.summary).toBe("Cleaned up stray file");
    expect(reports[0]?.gateReceipt).toMatchObject({
      passed: true,
      attempt: 2,
      outOfScopeFiles: [],
      doNotEditViolations: [],
    });
    const repairProgress = events.find((e) => e.type === "progress" && e.target === "local_gate_repair");
    expect(repairProgress).toBeDefined();
  });

  it("caps local self-repair at 1 retry and forwards failing gateReceipt to Steward on second failure", async () => {
    setupManager([
      reportRun(
        { status: "done", summary: "Still touching forbidden file", changes: ["locked.cfg"] },
        { shellBefore: "echo bad > locked.cfg", tool: "edit" },
      ),
      reportRun(
        { status: "done", summary: "Second attempt still touching forbidden file", changes: ["locked.cfg"] },
        { shellBefore: "echo bad2 > locked.cfg", tool: "edit" },
      ),
    ]);
    store.addRepo({
      repoId: repo,
      name: "repo-gate-cap",
      path: repo,
      capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null },
    });

    const startArgs: StartWorkerArgs = {
      workerId: "w-gate-cap",
      threadId: "t-gate-cap",
      repoId: repo,
      mode: "write",
      prompt: "Try editing",
      contract: {
        doNotEdit: ["locked.cfg"],
      },
    };
    workerIds.add(startArgs.workerId);

    await manager!.startWorker("cmd-gate-cap", startArgs);
    await waitFor(() => events.find((e) => e.type === "settled"), 15_000, "settled after capped retry");

    const reports = events.filter((e) => e.type === "report");
    expect(reports).toHaveLength(1);
    expect(reports[0]?.summary).toBe("Second attempt still touching forbidden file");
    expect(reports[0]?.gateReceipt).toMatchObject({
      passed: false,
      attempt: 2,
      failureCode: "do_not_edit_violation",
      doNotEditViolations: ["locked.cfg"],
    });

    // Verify SQLite crash-recovery durability of `contractJson` and `localGateAttempts` (1 retry consumed -> capped)
    const persisted = store.getWorker("w-gate-cap");
    expect(persisted?.localGateAttempts).toBe(1);
    expect(persisted?.contractJson ? JSON.parse(persisted.contractJson) : null).toEqual({
      doNotEdit: ["locked.cfg"],
    });
  });

  it("checks the full changed-file list beyond 500 files for doNotEdit/inScope and fails closed on diff errors", async () => {
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const allowedDir = join(repo, "src", "bulk");
    mkdirSync(allowedDir, { recursive: true });
    for (let i = 0; i < 500; i++) {
      writeFileSync(join(allowedDir, `f${String(i).padStart(3, "0")}.txt`), `${i}\n`, "utf8");
    }
    mkdirSync(join(repo, "zzz"), { recursive: true });
    writeFileSync(join(repo, "zzz", "forbidden.env"), "secret=1\n", "utf8");

    // 500 allowed files + 1 forbidden file sorting after index 500 MUST still fail doNotEdit + inScope.
    const forbiddenRes = await runLocalGateCheck({
      workDir: repo,
      baseSha,
      contract: {
        inScope: ["src/**"],
        doNotEdit: ["zzz/forbidden.env"],
      },
    });
    expect(forbiddenRes.passed).toBe(false);
    expect(forbiddenRes.failureCode).toBe("do_not_edit_violation");
    expect(forbiddenRes.doNotEditViolations).toEqual(["zzz/forbidden.env"]);
    expect(forbiddenRes.outOfScopeFiles).toEqual(["zzz/forbidden.env"]);
    expect(forbiddenRes.changedFiles).toHaveLength(500);

    // Without doNotEdit, the 501st out-of-scope file MUST still fail inScope.
    const outOfScopeRes = await runLocalGateCheck({
      workDir: repo,
      baseSha,
      contract: {
        inScope: ["src/**"],
      },
    });
    expect(outOfScopeRes.passed).toBe(false);
    expect(outOfScopeRes.failureCode).toBe("out_of_scope_edits");
    expect(outOfScopeRes.outOfScopeFiles).toEqual(["zzz/forbidden.env"]);

    // Once the forbidden file is removed, all 500 allowed files pass cleanly.
    rmSync(join(repo, "zzz", "forbidden.env"));
    const cleanRes = await runLocalGateCheck({
      workDir: repo,
      baseSha,
      contract: {
        inScope: ["src/**"],
        doNotEdit: ["zzz/forbidden.env"],
      },
    });
    expect(cleanRes.passed).toBe(true);
    expect(cleanRes.changedFiles).toHaveLength(500);

    // Fail closed when git diff inspection cannot complete.
    const badBaseRes = await runLocalGateCheck({
      workDir: repo,
      baseSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      contract: { inScope: ["src/**"] },
    });
    expect(badBaseRes.passed).toBe(false);
    expect(badBaseRes.failureCode).toBe("diff_failed");
  });
});
