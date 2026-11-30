import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventLog } from "../src/events.ts";
import { runLocalGateCheck } from "../src/gate-check.ts";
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

    const shellMetaRejected = await runLocalGateCheck({
      workDir: repo,
      baseSha,
      contract: {
        inScope: ["src/**"],
        verifyCommands: ["echo ok && exit 0"],
      },
    });
    expect(shellMetaRejected.passed).toBe(false);
    expect(shellMetaRejected.commands[0]?.exitCode).toBe(126);

    const verifyPass = await runLocalGateCheck({
      workDir: repo,
      baseSha,
      contract: {
        inScope: ["src/**"],
        verifyCommands: ['node -e "console.log(\'MY_SECRET_VAL\')"'],
      },
      extraSecrets: ["MY_SECRET_VAL"],
    });
    expect(verifyPass.passed).toBe(true);
    expect(verifyPass.commands).toHaveLength(1);
    expect(verifyPass.commands[0]?.exitCode).toBe(0);
    expect(verifyPass.commands[0]?.outputTail).toContain("[redacted]");
    expect(verifyPass.commands[0]?.outputTail).not.toContain("MY_SECRET_VAL");

    // S8: explicit shell wrappers and control chars are rejected even inside quotes, and OTTO_* env is scrubbed.
    for (const cmd of [
      "bash -c 'echo pwned'",
      "/bin/sh -c 'echo pwned'",
      "cmd.exe /c echo pwned",
      "powershell -Command echo",
      "node -e '1'\necho 2",
    ]) {
      const res = await runLocalGateCheck({
        workDir: repo,
        baseSha,
        contract: { inScope: ["src/**"], verifyCommands: [cmd] },
      });
      expect(res.passed, `should reject ${cmd}`).toBe(false);
      expect(res.commands[0]?.exitCode).toBe(126);
    }

    process.env.OTTO_TEST_GATE_SECRET = "leaked-env-token";
    try {
      const scrubbed = await runLocalGateCheck({
        workDir: repo,
        baseSha,
        contract: {
          inScope: ["src/**"],
          verifyCommands: ['node -e "console.log(process.env.OTTO_TEST_GATE_SECRET ?? \'SCRUBBED\')"'],
        },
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
        { shellBefore: "mkdir -p src && echo ok > src/app.ts && echo oops > notes.txt", tool: "edit" },
      ),
      // Turn 2 (self-repair): removes out-of-scope `notes.txt` and reports done cleanly
      reportRun(
        { status: "done", summary: "Cleaned up stray file", changes: ["src/app.ts"] },
        { shellBefore: "rm -f notes.txt", tool: "edit" },
      ),
    ]);
    store.addRepo({
      repoId: repo,
      name: "repo-gate",
      path: repo,
      capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null },
    });

    const startArgs: StartWorkerArgs = {
      workerId: "w-gate-self-repair",
      threadId: "t-gate-1",
      repoId: repo,
      mode: "write",
      prompt: "Implement src/app.ts only",
      contract: {
        inScope: ["src/**"],
        verifyCommands: ['node -e "const fs=require(\'node:fs\'); if(!fs.existsSync(\'src/app.ts\')) process.exit(1);"'],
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
});
