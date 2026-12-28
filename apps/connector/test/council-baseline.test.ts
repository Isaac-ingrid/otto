import { expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkerManager } from "../src/worker-manager.ts";
import { LocalStore } from "../src/store.ts";
import { EventLog } from "../src/events.ts";
import { fakePiAdapter, reportRun, waitFor, writeScenario } from "./helpers.ts";
import { observeCouncilTree } from "../src/council-baseline.ts";

async function fixture(run: (cwd: string) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "otto-council-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" }).trim();
  const read = () => observeCouncilTree(cwd, "repo");
  try {
    expect(await read()).toBeNull();
    git("init", "-q");
    writeFileSync(join(cwd, "a"), "base");
    git("add", "a");
    const identity = "Fixture <test@example.test> 1234567890 +0000";
    const input = `tree ${git("write-tree")}\nauthor ${identity}\ncommitter ${identity}\n\nfixture\n`;
    const head = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd,
      input,
      encoding: "utf8",
    }).trim();
    git("update-ref", "HEAD", head);
    await run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

it("measures actual HEAD, staged, unstaged and untracked bytes without touching the index", () =>
  fixture(async (cwd) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" }).trim();
    const read = () => observeCouncilTree(cwd, "repo");
    const clean = await read();
    expect(clean).toMatchObject({ workingTreeClean: true, baseSha: git("rev-parse", "HEAD") });
    writeFileSync(join(cwd, "a"), "first");
    const first = await read();
    writeFileSync(join(cwd, "a"), "other");
    const second = await read();
    expect(first?.workingTreeClean).toBe(false);
    expect(second?.baseSha).toBe(clean?.baseSha);
    expect(second?.observedSnapshotDigest).not.toBe(first?.observedSnapshotDigest);
    git("add", "a");
    const staged = await read();
    expect(staged?.observedSnapshotDigest).not.toBe(second?.observedSnapshotDigest);
    writeFileSync(join(cwd, "extra"), "x");
    const third = await read();
    writeFileSync(join(cwd, "extra"), "y");
    const status = git("status", "--porcelain");
    expect((await read())?.observedSnapshotDigest).not.toBe(third?.observedSnapshotDigest);
    expect(git("status", "--porcelain")).toBe(status);
  }));

it(
  "transports a read-only start_worker seat through the command parser and persistent settled event",
  () =>
    fixture(async (cwd) => {
      const stateDir = mkdtempSync(join(tmpdir(), "otto-seat-"));
      const store = new LocalStore(join(stateDir, "connector.sqlite"));
      const log = new EventLog(store.database);
      const workerId = "w-test-council";
      const scenario = writeScenario(stateDir, "seat", [reportRun({ status: "done", summary: "check" })]);
      let settled: Record<string, unknown> | undefined;
      const manager = new WorkerManager({
        store,
        stateDir,
        adapter: fakePiAdapter(stateDir, scenario),
        emit: (id, fields) => {
          const event = JSON.parse(log.append(id, fields).payload);
          if (event.type === "settled") settled = event;
        },
      });
      try {
        store.addRepo({
          repoId: "repo",
          name: "fixture",
          path: cwd,
          capability: { kind: "git", gitRoot: cwd, defaultBranch: "main", remote: null },
        });
        const args = { workerId, threadId: "thread", repoId: "repo", prompt: "check", councilSeatId: "security" };
        await expect(manager.handleCommand("reject", "start_worker", { ...args, mode: "write" })).rejects.toThrow(
          "Invalid Council seat",
        );
        const expected = await observeCouncilTree(cwd, "repo");
        expect(expected?.workingTreeClean).toBe(true);
        await manager.handleCommand("cmd-seat", "start_worker", { ...args, mode: "readonly" });
        await waitFor(() => settled, 15_000, "settled receipt");
        expect(settled).toMatchObject({ councilReceipt: { seatId: "security", workerId, repositories: [expected] } });
      } finally {
        await manager.stopProcess(workerId);
        store.close();
        rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }),
  30_000,
);
