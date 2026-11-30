import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, isLockHeld, lockPath, lockVerdict, releaseLock } from "../src/locks.ts";
import { tmpDir } from "./helpers.ts";

let dir: string;

beforeEach(() => {
  dir = tmpDir("otto-locks-test");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

async function deadPid(): Promise<number> {
  const child = spawn("true");
  const pid = child.pid!;
  await new Promise((resolve) => child.on("exit", resolve));
  return pid;
}

describe("worker locks (connector-pi.md §4.3)", () => {
  it("acquires, reports held while the owner is alive, and releases", () => {
    const acquired = acquireLock(dir, "w_alive");
    expect(acquired.ok).toBe(true);
    expect(isLockHeld(dir, "w_alive")).toBe(true);

    // The same live process (the test runner) holds the lock → lock_held with the pid.
    const second = acquireLock(dir, "w_alive");
    expect(second).toMatchObject({ ok: false, error: "lock_held", pid: process.pid });

    expect(releaseLock(dir, "w_alive")).toBe(true);
    expect(isLockHeld(dir, "w_alive")).toBe(false);
    expect(existsSync(lockPath(dir, "w_alive"))).toBe(false);
  });

  it("removes stale locks whose process no longer exists", async () => {
    const pid = await deadPid();
    mkdirSync(`${dir}/locks`, { recursive: true });
    writeFileSync(lockPath(dir, "w_stale"), JSON.stringify({ workerId: "w_stale", pid, createdAt: Date.now() }));

    expect(isLockHeld(dir, "w_stale")).toBe(false);
    const acquired = acquireLock(dir, "w_stale");
    expect(acquired.ok).toBe(true);
    // The stale lock was replaced by ours.
    const stored = JSON.parse(readFileSync(lockPath(dir, "w_stale"), "utf8"));
    expect(stored.pid).toBe(process.pid);
  });

  it("treats a corrupted lock file as stale", () => {
    mkdirSync(`${dir}/locks`, { recursive: true });
    writeFileSync(lockPath(dir, "w_broken"), "{not json");
    const acquired = acquireLock(dir, "w_broken");
    expect(acquired.ok).toBe(true);
  });

  it("releasing a nonexistent lock is a no-op", () => {
    expect(releaseLock(dir, "w_never")).toBe(false);
  });

  // The identity check has three answers, and the third one used to be the dangerous one
  // (§4.3): an unreadable start time means "cannot prove the pid changed", not "free".
  describe("pid + start-time identity", () => {
    const never = () => {
      throw new Error("start time must not be read");
    };

    it("holds for a live pid with a matching start time, frees a dead pid", () => {
      expect(lockVerdict("t1", true, () => "t1")).toBe(true);
      expect(lockVerdict("t1", false, never)).toBe(false);
      // No recorded time: the pid is the only identity there is.
      expect(lockVerdict(undefined, true, never)).toBe(true);
    });

    it("frees the lock when the pid was reused by a different process", () => {
      expect(lockVerdict("t1", true, () => "t2")).toBe(false);
    });

    it("keeps the lock when the start time cannot be read — unknown fails closed", () => {
      expect(lockVerdict("t1", true, () => undefined)).toBe(true);
    });
  });

  describe("Linux /proc/<pid>/stat process identity & descendant tree walk", () => {
    it("parses /proc/<pid>/stat start ticks safely even when comm contains spaces and nested parens", async () => {
      const { comparableProcessStartTime, parseProcStatIdentity, processStartTime } = await import("../src/locks.ts");
      const { listDescendants, listProcfsRows } = await import("../src/descendants.ts");

      // 20 fields after ')': [0]=S [1]=ppid(100) ... [19]=starttime(987654321)
      const tail = (ppid: number, startTicks: number) =>
        `S ${ppid} 100 100 0 -1 4194304 10 0 0 0 5 2 0 0 20 0 1 0 ${startTicks} 10000 100`;
      const statLine = `4242 (my (weird) worker\ncmd) ${tail(100, 987654321)}\n`;
      expect(parseProcStatIdentity(statLine)).toEqual({
        pid: 4242,
        ppid: 100,
        startTicks: "987654321",
      });

      const fakeProc = `${dir}/proc`;
      mkdirSync(`${fakeProc}/100`, { recursive: true });
      mkdirSync(`${fakeProc}/200`, { recursive: true });
      mkdirSync(`${fakeProc}/300`, { recursive: true });
      mkdirSync(`${fakeProc}/999`, { recursive: true });
      mkdirSync(`${fakeProc}/self`, { recursive: true });
      writeFileSync(`${fakeProc}/100/stat`, `100 (pi) ${tail(1, 11111)}\n`);
      writeFileSync(`${fakeProc}/200/stat`, `200 (dash) ${tail(100, 22222)}\n`);
      writeFileSync(`${fakeProc}/300/stat`, `300 (sleep (child)) ${tail(200, 33333)}\n`);
      writeFileSync(`${fakeProc}/999/stat`, `999 (other) ${tail(1, 99999)}\n`);

      expect(processStartTime(200, { platform: "linux", procRoot: fakeProc })).toBe("proc:22222");
      expect(comparableProcessStartTime(200, "proc:22222", { platform: "linux", procRoot: fakeProc })).toBe(
        "proc:22222",
      );

      const procRows = listProcfsRows(fakeProc);
      expect(procRows).toHaveLength(4);

      const descendants = await listDescendants(100, { platform: "linux", procRoot: fakeProc });
      expect(descendants).toEqual([
        { pid: 200, startTime: "proc:22222" },
        { pid: 300, startTime: "proc:33333" },
      ]);
    });
  });
});
