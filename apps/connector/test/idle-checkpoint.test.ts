import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalStore } from "../src/store.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import type { AgentAdapter } from "../src/agent.ts";
import { idleGitSnapshot, verifiedIdleBlock, type CheckpointVersion } from "../src/worker-checkpoint.ts";
import { tmpDir, makeGitRepo } from "./helpers.ts";

let dir: string, store: LocalStore, manager: WorkerManager;
async function setup(version: CheckpointVersion, ms = 2000) {
  dir = tmpDir("otto-idle");
  const cwd = await makeGitRepo(dir);
  store = new LocalStore(join(dir, "db.sqlite"));
  store.upsertWorker({
    workerId: "w",
    threadId: "t",
    state: "idle",
    agent: "pi",
    repoId: "repo",
    mode: "write",
    worktree: cwd,
  });
  let running = true;
  const adapter = {
    kind: "pi",
    on: vi.fn(),
    isRunning: () => running,
    start: vi.fn(),
    stopProcess: vi.fn(async () => {
      running = false;
    }),
  };
  manager = new WorkerManager({
    store,
    stateDir: dir,
    adapter: adapter as unknown as AgentAdapter,
    emit: () => {},
    checkpointVersion: version,
    recovery: { l1CheckpointTimeoutMs: ms },
  });
  const reclaim = () =>
    (manager as unknown as { reclaimIdleProcess: (id: string) => Promise<void> }).reclaimIdleProcess("w");
  return { adapter, reclaim, cwd };
}
afterEach(() => {
  manager?.stop();
  store?.close();
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
it("persists only bounded git evidence, revalidates the issuer after restart and refuses drift or offline", async () => {
  const version = vi.fn(async () => ({ revision: 3, prepare: true }));
  const { reclaim, adapter, cwd } = await setup(version);
  await reclaim();
  await reclaim();
  expect(adapter.stopProcess).toHaveBeenCalledTimes(1);
  expect(adapter.start).not.toHaveBeenCalled();
  expect(version).toHaveBeenCalledTimes(1);
  store.close();
  store = new LocalStore(join(dir, "db.sqlite"));
  const saved = store.takeIdleCheckpoint("w")!;
  expect(saved).toMatchObject({ workerId: "w", threadId: "t", revision: 3 });
  expect(Buffer.byteLength(saved.payload)).toBeLessThanOrEqual(8192);
  expect(saved.payload).not.toContain("initialGoal");
  expect(saved.payload).not.toContain(cwd);
  const w = store.getWorker("w")!;
  const read = () => idleGitSnapshot(w, cwd, [], new AbortController().signal);
  const current = await read();
  expect(await verifiedIdleBlock(saved, w, current, version)).toContain("Git L1");
  expect(await verifiedIdleBlock(saved, w, current, async () => null)).toBeNull();
  expect(
    await verifiedIdleBlock(saved, w, current, async () => {
      throw Error("offline");
    }),
  ).toBeNull();
  expect(await verifiedIdleBlock(saved, w, current, async () => ({ revision: 4, prepare: true }))).toBeNull();
  writeFileSync(join(cwd, "README.md"), "local edits");
  expect(await verifiedIdleBlock(saved, w, await read(), version)).toBeNull();
  expect(store.takeIdleCheckpoint("w")).toBeUndefined();
});
it("reclaims on timeout without starting anything", async () => {
  const { adapter, reclaim } = await setup(() => new Promise(() => {}), 15);
  await reclaim();
  expect(adapter.start).not.toHaveBeenCalled();
  expect(adapter.stopProcess).toHaveBeenCalledOnce();
  expect(store.takeIdleCheckpoint("w")).toBeUndefined();
});
it("rechecks idle after I/O and excludes local gates and manual control", async () => {
  const version = vi.fn(async () => {
    store.setWorkerState("w", "running");
    return { revision: 1, prepare: true };
  });
  const { adapter, reclaim } = await setup(version);
  store.setWorkerState("w", "idle", "local_gate_retry");
  await reclaim();
  expect(version).not.toHaveBeenCalled();
  store.setWorkerState("w", "idle", "reported");
  await reclaim();
  expect(adapter.stopProcess).not.toHaveBeenCalled();
  store.setWorkerState("w", "idle", "reported");
  store.database
    .exec(`INSERT INTO owner_takeover(takeoverId,threadId,workerId,repoId,branch,worktreeKey,remoteName,remoteDigest,deviceId,status,createdAt,updatedAt)
    VALUES ('a','t','w','repo','main','key','origin','digest','dev','ACTIVE',1,1)`);
  await reclaim();
  expect(version).toHaveBeenCalledOnce();
  expect(store.takeIdleCheckpoint("w")).toBeUndefined();
  expect(adapter.stopProcess).not.toHaveBeenCalled();
});
