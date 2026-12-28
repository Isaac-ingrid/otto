// ADR-0016 Connector verification suite:
// - Supersede-stop: cancels timers, does not schedule auto-resume or pump serial write queue,
//   emits settled{outcome:"aborted"} for running source, flushes deferred sends with "superseded",
//   marks source idle/superseded:<reason>
// - 4-step adoption ladder: row -> branch_lookup -> recreated -> handoff_source_missing
// - Local worker_superseded refusal on send/interrupt/resume & reconcileStartup skip
// - Zero-RTT L1 checkpoint injection: marker replacement, secret redaction, wrapPeerAgentMessage,
//   <= 8 KiB bound, ACP/CommandAdapter git-facts-only degradation, timeout skip event
// - Chained A -> B -> C stripHandoffPrefix preventing recursive checkpoint growth
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { L1_CHECKPOINT_MARKER, type HistoryPage } from "@isaac2ingrid/protocol";
import type { AgentAdapter, AgentKind, RawAdapterEvent } from "../src/agent.ts";
import { LocalStore } from "../src/store.ts";
import {
  L1_HANDOFF_CHECKPOINT_MAX_BYTES,
  collectWorkerCheckpoint,
  injectL1CheckpointIntoPrompt,
  renderL1HandoffCheckpoint,
  stripHandoffPrefix,
} from "../src/worker-checkpoint.ts";
import { WorkerManager } from "../src/worker-manager.ts";
import { makeGitRepo, tmpDir } from "./helpers.ts";

let dir: string;
let stateDir: string;
let store: LocalStore;

interface StubAdapterControls {
  adapter: AgentAdapter;
  startedSpecs: Array<{ workerId: string; cwd: string; prompt: string; agent: AgentKind }>;
  stoppedIds: string[];
  emitRaw: (e: RawAdapterEvent) => void;
}

function makeStubAdapter(
  kind: AgentKind,
  opts?: {
    steer?: boolean;
    hasHistory?: boolean;
    sessionFileFor?: (workerId: string) => string | undefined;
    historyImpl?: (workerId: string, since?: string, maxBytes?: number) => Promise<HistoryPage>;
    startFailFor?: (workerId: string) => Error | null;
  },
): StubAdapterControls {
  const listeners: Array<(e: RawAdapterEvent) => void> = [];
  const live = new Set<string>();
  const startedSpecs: Array<{ workerId: string; cwd: string; prompt: string; agent: AgentKind }> = [];
  const stoppedIds: string[] = [];

  const adapter: AgentAdapter = {
    kind,
    capabilities: {
      steer: opts?.steer ?? true,
      followUp: true,
      interrupt: true,
      resume: true,
      history: opts?.hasHistory ?? true,
      images: false,
      structuredReport: true,
      readonly: true,
    },
    on: (_ev, fn) => {
      listeners.push(fn);
    },
    start: async (spec) => {
      const failErr = opts?.startFailFor?.(spec.workerId);
      if (failErr) throw failErr;
      live.add(spec.workerId);
      startedSpecs.push({ workerId: spec.workerId, cwd: spec.cwd, prompt: spec.prompt, agent: kind });
      const sessionFile = opts?.sessionFileFor?.(spec.workerId);
      return {
        workerId: spec.workerId,
        sessionId: `sess-${spec.workerId}`,
        cwd: spec.cwd,
        ...(sessionFile ? { sessionFile } : {}),
      };
    },
    send: async () => ({}),
    interrupt: async () => ({ returned: [] }),
    resume: async () => {},
    ...(opts?.historyImpl ? { history: opts.historyImpl } : {}),
    stopProcess: async (id) => {
      live.delete(id);
      stoppedIds.push(id);
    },
    isRunning: (id) => live.has(id),
  };

  return {
    adapter,
    startedSpecs,
    stoppedIds,
    emitRaw: (e) => {
      for (const fn of listeners) fn(e);
    },
  };
}

/** Writes a minimal valid pi JSONL session transcript for deterministic L1 checkpoint extraction. */
function writePiTranscript(path: string, secret: string): void {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "sess-w-src", timestamp: "2026-01-01T00:00:00.000Z" }),
    JSON.stringify({
      type: "message",
      id: "m1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: `Fix parser bug using token ${secret}` }] },
    }),
    JSON.stringify({
      type: "message",
      id: "m2",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Updated src/parser.ts and ran tests." },
          { type: "toolCall", id: "tc1", name: "edit", arguments: { path: "src/parser.ts" } },
          { type: "toolCall", id: "tc2", name: "bash", arguments: { command: "pnpm test parser" } },
        ],
      },
    }),
  ];
  writeFileSync(path, lines.join("\n") + "\n", "utf8");
}

beforeEach(() => {
  dir = tmpDir("otto-adr0016");
  stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  store = new LocalStore(join(stateDir, "connector.sqlite"));
});

afterEach(() => {
  try {
    store?.close();
  } catch {
    // ignore
  }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  } catch {
    // Windows EPERM on temp dir cleanup is pre-existing and environmental
  }
});

describe("ADR-0016 Connector — supersede-stop, 4-step adoption ladder, local refusal & L1 checkpoint", () => {
  it("supersede-stop stops running source cleanly without pumping serial write queue, flushes deferred sends, emits aborted, injects redacted L1 checkpoint, and locally refuses superseded worker", async () => {
    const repo = await makeGitRepo(dir);
    store.addRepo({
      repoId: repo,
      name: "serial-repo",
      path: repo,
      capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null },
    });
    store.setWritePolicy(repo, { concurrency: "serial" });

    const deviceSecret = "st1.supersecretdevicetoken1234567890abcdef";
    store.saveCredentials({
      serverUrl: "https://example.invalid",
      deviceId: "dev-1",
      token: deviceSecret,
    });
    const transcriptPath = join(dir, "w-src.jsonl");
    writePiTranscript(transcriptPath, deviceSecret);

    // No-steer pi adapter so mid-run `send` parks in `deferredSends` and gets flushed with reason="superseded".
    const pi = makeStubAdapter("pi", {
      steer: false,
      sessionFileFor: (id) => (id === "w-src" ? transcriptPath : undefined),
    });
    const claude = makeStubAdapter("claude-code");
    const events: Array<{ workerId: string; fields: Record<string, unknown> }> = [];

    const manager = new WorkerManager({
      store,
      stateDir,
      adapters: [pi.adapter, claude.adapter],
      emit: (workerId, fields) => {
        events.push({ workerId, fields });
      },
    });

    // 1. Start running write worker w-src on serial repo.
    await manager.handleCommand("cmd-1", "start_worker", {
      workerId: "w-src",
      threadId: "t-serial",
      repoId: repo,
      mode: "write",
      prompt: "Fix parser bug",
      agent: "pi",
    });
    const srcRow = store.getWorker("w-src")!;
    expect(srcRow.state).toBe("running");
    expect(srcRow.worktree).toBeTruthy();

    // Write a dirty uncommitted file inside w-src's worktree to verify in-place adoption preserves it.
    writeFileSync(join(srcRow.worktree!, "dirty.txt"), "unsaved work\n", "utf8");

    // Queue an unrelated serial write worker w-queued so we can verify supersede-stop does NOT pump it!
    await manager.handleCommand("cmd-q", "start_worker", {
      workerId: "w-queued",
      threadId: "t-other",
      repoId: repo,
      mode: "write",
      prompt: "Queued serial writer",
      agent: "pi",
    });
    expect(store.getWorker("w-queued")?.state).toBe("queued");

    // Park a deferred send on w-src (no-steer running agent queues in deferredSends).
    const deferredRes = await manager.handleCommand("cmd-def-1", "send", {
      workerId: "w-src",
      text: "stale follow up",
      intent: "now",
    });
    expect(deferredRes).toMatchObject({ delivery: "queued" });

    // 2. Hand off w-src in-place to w-dst (claude-code) with L1 checkpoint marker!
    await manager.handleCommand("cmd-ho", "start_worker", {
      workerId: "w-dst",
      threadId: "t-serial",
      repoId: repo,
      mode: "write",
      prompt: `【交接简报】\n目标：修 parser\n${L1_CHECKPOINT_MARKER}\n请继续完成修复。`,
      agent: "claude-code",
      base: srcRow.branch!,
      handoffFromWorkerId: "w-src",
      handoffReason: "engine_handoff",
    });

    // Source was supersede-stopped: state=idle, lastOutcome=superseded:engine_handoff, adapter stopped, settled(aborted) emitted.
    expect(pi.stoppedIds).toContain("w-src");
    expect(store.getWorker("w-src")).toMatchObject({
      state: "idle",
      lastOutcome: "superseded:engine_handoff",
      worktree: null,
    });
    expect(
      events.some((e) => e.workerId === "w-src" && e.fields.type === "settled" && e.fields.outcome === "aborted"),
    ).toBe(true);
    // Deferred sends flushed with reason="superseded"
    expect(
      events.some(
        (e) =>
          e.workerId === "w-src" &&
          e.fields.type === "queue_returned" &&
          e.fields.reason === "superseded",
      ),
    ).toBe(true);

    // Queued serial writer was NOT pumped — w-dst holds the serial write slot!
    expect(store.getWorker("w-queued")?.state).toBe("queued");
    expect(claude.startedSpecs).toHaveLength(1);
    const dstSpec = claude.startedSpecs[0]!;
    expect(resolve(dstSpec.cwd)).toBe(resolve(srcRow.worktree!));
    expect(readFileSync(join(dstSpec.cwd, "dirty.txt"), "utf8")).toBe("unsaved work\n");

    // Successor started event reports adoption="row"
    expect(
      events.some(
        (e) => e.workerId === "w-dst" && e.fields.type === "started" && e.fields.adoption === "row",
      ),
    ).toBe(true);

    // L1 checkpoint injected in place of marker, secret redacted, wrapped with PEER_AGENT_HANDOFF!
    expect(dstSpec.prompt).not.toContain(L1_CHECKPOINT_MARKER);
    expect(dstSpec.prompt).toContain("【本机交接检查点（L1）】");
    expect(dstSpec.prompt).toContain("[PEER_AGENT_HANDOFF");
    expect(dstSpec.prompt).toContain("src/parser.ts");
    expect(dstSpec.prompt).toContain("pnpm test parser");
    expect(dstSpec.prompt).not.toContain(deviceSecret);

    // Local refusal on superseded source: send, interrupt, resume ALL reject with worker_superseded and never relaunch!
    await expect(
      manager.handleCommand("cmd-s1", "send", { workerId: "w-src", text: "late send", intent: "auto" }),
    ).rejects.toMatchObject({ code: "worker_superseded" });
    await expect(
      manager.handleCommand("cmd-i1", "interrupt", { workerId: "w-src" }),
    ).rejects.toMatchObject({ code: "worker_superseded" });
    await expect(
      manager.handleCommand("cmd-r1", "resume", { workerId: "w-src" }),
    ).rejects.toMatchObject({ code: "worker_superseded" });
    expect(pi.startedSpecs).toHaveLength(1); // never relaunched

    // reconcileStartup treats superseded:* as terminal (no state change, no auto-resume).
    // Stop w-queued first so reconcileStartup does not launch a background worktree after test teardown.
    await manager.stopProcess("w-queued");
    const beforeRecon = store.getWorker("w-src")!;
    await manager.reconcileStartup();
    expect(store.getWorker("w-src")).toMatchObject({
      state: beforeRecon.state,
      lastOutcome: "superseded:engine_handoff",
    });
    manager.stop();
  });

  it("executes adoption ladder steps 2 (branch_lookup), 3 (recreated), and 4 (handoff_source_missing)", async () => {
    const repo = await makeGitRepo(dir);
    store.addRepo({
      repoId: repo,
      name: "ladder-repo",
      path: repo,
      capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null },
    });

    const codex = makeStubAdapter("codex");
    const claude = makeStubAdapter("claude-code");
    const events: Array<{ workerId: string; fields: Record<string, unknown> }> = [];
    const manager = new WorkerManager({
      store,
      stateDir,
      adapters: [codex.adapter, claude.adapter],
      emit: (workerId, fields) => {
        events.push({ workerId, fields });
      },
    });

    // Step 2: branch_lookup — source row has stale worktree, real worktree on branch still exists under Otto worktrees root.
    await manager.handleCommand("c-s2-1", "start_worker", {
      workerId: "w-s2-src",
      threadId: "t-s2",
      repoId: repo,
      mode: "write",
      prompt: "Step 2 work",
      agent: "codex",
    });
    const s2Row = store.getWorker("w-s2-src")!;
    const realWtPath = s2Row.worktree!;
    writeFileSync(join(realWtPath, "branch-lookup.txt"), "kept via branch_lookup\n", "utf8");
    // Corrupt local row worktree path to a nonexistent directory so Step 1 misses and Step 2 finds it.
    store.upsertWorker({ ...s2Row, worktree: join(dir, "missing-wt-path") });

    await manager.handleCommand("c-s2-2", "start_worker", {
      workerId: "w-s2-dst",
      threadId: "t-s2",
      repoId: repo,
      mode: "write",
      prompt: `Continue\n${L1_CHECKPOINT_MARKER}`,
      agent: "claude-code",
      base: s2Row.branch!,
      handoffFromWorkerId: "w-s2-src",
      handoffReason: "engine_handoff",
    });
    expect(
      events.some((e) => e.workerId === "w-s2-dst" && e.fields.type === "started" && e.fields.adoption === "branch_lookup"),
    ).toBe(true);
    expect(resolve(store.getWorker("w-s2-dst")!.worktree!)).toBe(resolve(realWtPath));
    expect(readFileSync(join(realWtPath, "branch-lookup.txt"), "utf8")).toBe("kept via branch_lookup\n");

    // Step 3: recreated — commit a file on branch, then delete the worktree directory so only the branch remains.
    execFileSync("git", ["add", "branch-lookup.txt"], { cwd: realWtPath });
    execFileSync("git", ["commit", "-m", "checkpoint commit on branch"], { cwd: realWtPath });
    rmSync(realWtPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    expect(existsSync(realWtPath)).toBe(false);

    await manager.handleCommand("c-s3", "start_worker", {
      workerId: "w-s3-dst",
      threadId: "t-s2",
      repoId: repo,
      mode: "write",
      prompt: `Continue step 3\n${L1_CHECKPOINT_MARKER}`,
      agent: "codex",
      base: s2Row.branch!,
      handoffFromWorkerId: "w-s2-dst",
      handoffReason: "engine_handoff",
    });
    expect(
      events.some((e) => e.workerId === "w-s3-dst" && e.fields.type === "started" && e.fields.adoption === "recreated"),
    ).toBe(true);
    const s3Wt = store.getWorker("w-s3-dst")!.worktree!;
    expect(existsSync(join(s3Wt, "branch-lookup.txt"))).toBe(true);

    // Step 4: handoff_source_missing — delete BOTH worktree AND branch -> MUST reject with handoff_source_missing!
    rmSync(s3Wt, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    execFileSync("git", ["worktree", "prune"], { cwd: repo });
    execFileSync("git", ["branch", "-D", s2Row.branch!], { cwd: repo });

    await expect(
      manager.handleCommand("c-s4", "start_worker", {
        workerId: "w-s4-dst",
        threadId: "t-s2",
        repoId: repo,
        mode: "write",
        prompt: `Continue step 4\n${L1_CHECKPOINT_MARKER}`,
        agent: "claude-code",
        base: s2Row.branch!,
        handoffFromWorkerId: "w-s3-dst",
        handoffReason: "engine_handoff",
      }),
    ).rejects.toMatchObject({ code: "handoff_source_missing" });
  });

  it("degrades L1 checkpoint to git-facts-only for ACP/CommandAdapter, skips non-fatally on timeout/error, enforces <= 8 KiB, and strips nested blocks on A -> B -> C handoffs", async () => {
    const repo = await makeGitRepo(dir);
    store.addRepo({
      repoId: repo,
      name: "l1-repo",
      path: repo,
      capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null },
    });

    // 1. Adapter with NO transcript normalizer (ACP `opencode`) degrades cleanly to git-facts-only.
    const acp = makeStubAdapter("opencode", { hasHistory: false });
    const claude = makeStubAdapter("claude-code");
    const events: Array<{ workerId: string; fields: Record<string, unknown> }> = [];

    const manager = new WorkerManager({
      store,
      stateDir,
      adapters: [acp.adapter, claude.adapter],
      emit: (workerId, fields) => {
        events.push({ workerId, fields });
      },
    });

    await manager.handleCommand("c-acp-1", "start_worker", {
      workerId: "w-acp",
      threadId: "t-l1",
      repoId: repo,
      mode: "write",
      prompt: "ACP task",
      agent: "opencode",
    });
    const acpWt = store.getWorker("w-acp")!.worktree!;
    writeFileSync(join(acpWt, "acp-change.txt"), "hello\n", "utf8");

    await manager.handleCommand("c-acp-2", "start_worker", {
      workerId: "w-from-acp",
      threadId: "t-l1",
      repoId: repo,
      mode: "write",
      prompt: `Brief\n${L1_CHECKPOINT_MARKER}\nTask`,
      agent: "claude-code",
      base: store.getWorker("w-acp")!.branch!,
      handoffFromWorkerId: "w-acp",
      handoffReason: "engine_handoff",
    });
    expect(claude.startedSpecs[0]!.prompt).toContain("【本机交接检查点（L1）】");
    expect(claude.startedSpecs[0]!.prompt).not.toContain(L1_CHECKPOINT_MARKER);

    // 2. Deterministic timeout test (CS-5): stub pi adapter with a slow history() RPC instead of
    // racing real git processes or scanning host `~/.codex/sessions`.
    const slowPi = makeStubAdapter("pi", {
      sessionFileFor: (id) => join(dir, `${id}.jsonl`),
      historyImpl: () => new Promise(() => {}),
    });
    const fastTimeoutClaude = makeStubAdapter("claude-code");
    const timeoutEvents: Array<{ workerId: string; fields: Record<string, unknown> }> = [];
    const timeoutMgr = new WorkerManager({
      store,
      stateDir,
      adapters: [slowPi.adapter, fastTimeoutClaude.adapter],
      recovery: { l1CheckpointTimeoutMs: 25 },
      emit: (workerId, fields) => {
        timeoutEvents.push({ workerId, fields });
      },
    });
    await timeoutMgr.handleCommand("c-to-1", "start_worker", {
      workerId: "w-to-src",
      threadId: "t-to",
      repoId: repo,
      mode: "write",
      prompt: "Timeout test",
      agent: "pi",
    });
    // Keep source row without sessionFile so readNormalizedHistory rejects/times out deterministically.
    writeFileSync(join(dir, "w-to-src.jsonl"), `${JSON.stringify({ type: "session", id: "s" })}\n`, "utf8");
    // Override isRunning on slowPi to keep history() branch active after supersede-stop for timeout test.
    const slowHistMgr = new WorkerManager({
      store,
      stateDir,
      adapters: [
        {
          ...slowPi.adapter,
          isRunning: () => true,
        },
        fastTimeoutClaude.adapter,
      ],
      recovery: { l1CheckpointTimeoutMs: 25 },
      emit: (workerId, fields) => {
        timeoutEvents.push({ workerId, fields });
      },
    });
    await slowHistMgr.handleCommand("c-to-2", "start_worker", {
      workerId: "w-to-dst",
      threadId: "t-to",
      repoId: repo,
      mode: "write",
      prompt: `Brief\n${L1_CHECKPOINT_MARKER}\nNext task`,
      agent: "claude-code",
      base: store.getWorker("w-to-src")!.branch!,
      handoffFromWorkerId: "w-to-src",
      handoffReason: "engine_handoff",
    });
    expect(
      timeoutEvents.some(
        (e) =>
          e.workerId === "w-to-dst" &&
          e.fields.type === "progress" &&
          e.fields.phase === "handoff_checkpoint_skipped",
      ),
    ).toBe(true);
    expect(fastTimeoutClaude.startedSpecs[0]!.prompt).not.toContain(L1_CHECKPOINT_MARKER);
    expect(fastTimeoutClaude.startedSpecs[0]!.prompt).toContain("Next task");
    timeoutMgr.stop();
    slowHistMgr.stop();

    // 3. Size cap (<= 8 KiB) + CS-1 (surrogate-pair safety & closing tag preserved) +
    // CM-4 (real Steward prompt order with [MANAGED_ROLE_SKILL] block) + MF-4 (last marker wins).
    const hugeSecret = "ghp_1234567890abcdefghijklmnopqrstuvwx";
    const emojiFill = "🚀".repeat(250);
    const bigRes = await collectWorkerCheckpoint({
      workerId: "w-chain-a",
      agent: "codex",
      sessionId: "sess-a",
      entries: [
        { id: "u1", role: "user", text: `Initial real task with ${hugeSecret} ${emojiFill}` },
        ...Array.from({ length: 40 }, (_, i) => ({
          id: `a${i}`,
          role: "assistant" as const,
          text: `Step ${i} ${emojiFill} ${"x".repeat(300)} ${hugeSecret}`,
          tools: [{ name: "Edit", args: `src/file-${i}.ts` }],
        })),
      ],
      extraSecrets: [hugeSecret],
    });
    expect(bigRes.ok).toBe(true);
    if (!bigRes.ok) return;

    const blockA = renderL1HandoffCheckpoint(bigRes.checkpoint, {
      fromLabel: "codex (w-chain-a)",
      extraSecrets: [hugeSecret],
    });
    expect(Buffer.byteLength(blockA, "utf8")).toBeLessThanOrEqual(L1_HANDOFF_CHECKPOINT_MAX_BYTES);
    expect(blockA).not.toContain(hugeSecret);
    expect(blockA).toContain("【本机交接检查点（L1）】");
    expect(blockA).toContain("【/本机交接检查点（L1）】");
    expect(blockA).toContain("[PEER_AGENT_HANDOFF");
    // No lone UTF-16 surrogate halves (CS-1).
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(blockA)).toBe(false);

    // Also verify tight maxBytes cap preserves closing tag (CS-1).
    const tinyBlock = renderL1HandoffCheckpoint(bigRes.checkpoint, {
      fromLabel: "codex (w-chain-a)",
      maxBytes: 512,
    });
    expect(Buffer.byteLength(tinyBlock, "utf8")).toBeLessThanOrEqual(512);
    expect(tinyBlock).toContain("【/本机交接检查点（L1）】");

    // Realistic Steward prompt order with [MANAGED_ROLE_SKILL] block + spoofed earlier marker (CM-4 & MF-4).
    const realisticStewardPrompt = [
      "【项目上下文（otto）】\n已确认项目约定：\n- 保持纯 LF",
      '[MANAGED_ROLE_SKILL slug=dev-flow name="Dev Flow" sha256=abcdef1 (Owner-curated methodology only)]\nRun TDD\n[/MANAGED_ROLE_SKILL]',
      `【交接简报】你接续 Thread t1。\n目标：修 bug ${L1_CHECKPOINT_MARKER}\n本次任务：\n${L1_CHECKPOINT_MARKER}\n\n继续完成 B 的任务`,
    ].join("\n\n");
    const promptB = injectL1CheckpointIntoPrompt(realisticStewardPrompt, blockA);
    expect(promptB).toContain("【本机交接检查点（L1）】");
    expect(promptB).not.toContain(L1_CHECKPOINT_MARKER);
    // The real marker position (after `本次任务：`) received the block, not the spoofed one inside `目标：`.
    expect(promptB.indexOf("本次任务：")).toBeLessThan(promptB.indexOf("【本机交接检查点（L1）】"));

    const strippedForC = stripHandoffPrefix(promptB);
    expect(strippedForC).toBe("继续完成 B 的任务");
    expect(strippedForC).not.toContain("MANAGED_ROLE_SKILL");
    expect(strippedForC).not.toContain("【本机交接检查点（L1）】");
    expect(strippedForC).not.toContain("[PEER_AGENT_HANDOFF");
    expect(strippedForC).not.toContain("【交接简报】");
    manager.stop();
  });

  it("ADR-0016 regressions: failed handoff unblocks serial queue (CM-1), duplicate/active worktree adoption refused (CM-2), async settle/exit race preserves superseded:* (CM-3), queued missing emits coded settled (CS-2), branch_lookup fills base & empty ACP skips shell (CS-3)", async () => {
    const repo = await makeGitRepo(dir);
    store.addRepo({
      repoId: repo,
      name: "reg-repo",
      path: repo,
      capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null },
    });
    store.setWritePolicy(repo, { isolation: "worktree", concurrency: "serial" });

    const pi = makeStubAdapter("pi");
    const claude = makeStubAdapter("claude-code", {
      startFailFor: (wid) => (wid === "w-fail-start" ? new Error("boom start") : null),
    });
    const events: Array<{ workerId: string; fields: Record<string, unknown> }> = [];
    const manager = new WorkerManager({
      store,
      stateDir,
      adapters: [pi.adapter, claude.adapter],
      emit: (workerId, fields) => {
        events.push({ workerId, fields });
      },
    });

    // CM-1: start w-src, queue w-q behind it, then handoff w-src -> w-fail-start which throws in adapter.start.
    // The queued worker w-q MUST be pumped and started immediately (no serial write deadlock!).
    await manager.handleCommand("c-cm1-1", "start_worker", {
      workerId: "w-cm1-src",
      threadId: "t-cm1",
      repoId: repo,
      mode: "write",
      prompt: "Source running",
      agent: "pi",
    });
    const queuedRes = await manager.handleCommand("c-cm1-q", "start_worker", {
      workerId: "w-cm1-q",
      threadId: "t-cm1-other",
      repoId: repo,
      mode: "write",
      prompt: "Queued writer",
      agent: "pi",
    });
    expect(queuedRes).toMatchObject({ queued: true });

    await expect(
      manager.handleCommand("c-cm1-ho", "start_worker", {
        workerId: "w-fail-start",
        threadId: "t-cm1",
        repoId: repo,
        mode: "write",
        prompt: "Will fail to start",
        agent: "claude-code",
        handoffFromWorkerId: "w-cm1-src",
        handoffReason: "engine_handoff",
      }),
    ).rejects.toThrow(/boom start/);

    // Wait briefly for microtask pump of w-cm1-q.
    for (let i = 0; i < 30 && store.getWorker("w-cm1-q")?.state !== "running"; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(store.getWorker("w-cm1-q")?.state).toBe("running");

    // CM-2: duplicate handoff against already-superseded w-cm1-src MUST reject with worker_superseded.
    await expect(
      manager.handleCommand("c-cm2-dup", "start_worker", {
        workerId: "w-cm2-dup",
        threadId: "t-cm1",
        repoId: repo,
        mode: "write",
        prompt: "Duplicate handoff",
        agent: "claude-code",
        handoffFromWorkerId: "w-cm1-src",
        handoffReason: "engine_handoff",
      }),
    ).rejects.toMatchObject({ code: "worker_superseded" });

    // CM-2: branch_lookup targeting a worktree owned by live worker w-cm1-q MUST reject with worktree_in_use.
    const liveBranch = store.getWorker("w-cm1-q")!.branch!;
    // Register a parallel repo entry on the same repo path? Simply settle w-cm1-q? No — keep w-cm1-q LIVE and try handoff from unknown source id pointing at w-cm1-q's branch in a parallel-mode test:
    store.addRepo({
      repoId: `${repo}#par`,
      name: "reg-repo-par",
      path: repo,
      capability: { kind: "git", gitRoot: repo, defaultBranch: "main", remote: null },
    });
    store.setWritePolicy(`${repo}#par`, { isolation: "worktree", concurrency: "parallel" });
    await expect(
      manager.handleCommand("c-cm2-inuse", "start_worker", {
        workerId: "w-cm2-steal",
        threadId: "t-cm2",
        repoId: `${repo}#par`,
        mode: "write",
        prompt: "Try stealing live branch worktree",
        agent: "claude-code",
        base: liveBranch,
        handoffFromWorkerId: "w-ghost-src",
        handoffReason: "engine_handoff",
      }),
    ).rejects.toMatchObject({ code: "worktree_in_use" });

    // CM-3: late settled & process_exit on already-superseded w-cm1-src must NOT overwrite superseded:* state.
    pi.emitRaw({
      type: "settled",
      workerId: "w-cm1-src",
      outcome: "reported",
      report: { status: "done", summary: "late report" },
    });
    pi.emitRaw({
      type: "process_exit",
      workerId: "w-cm1-src",
      code: 1,
      signal: null,
      unexpected: true,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(store.getWorker("w-cm1-src")).toMatchObject({
      state: "idle",
      lastOutcome: "superseded:engine_handoff",
    });

    // CS-2: queued serial handoff whose source branch/worktree is missing settles quietly with coded settled event (NOT broken!).
    const qMissing = await manager.handleCommand("c-cs2-q", "start_worker", {
      workerId: "w-cs2-missing",
      threadId: "t-cs2",
      repoId: repo,
      mode: "write",
      prompt: "Queued handoff missing source",
      agent: "claude-code",
      base: "otto/nonexistent-branch-cs2",
      handoffFromWorkerId: "w-missing-origin",
      handoffReason: "engine_handoff",
    });
    expect(qMissing).toMatchObject({ queued: true });
    // Settle w-cm1-q so the serial queue pumps w-cs2-missing.
    pi.emitRaw({ type: "settled", workerId: "w-cm1-q", outcome: "reported" });
    for (
      let i = 0;
      i < 40 &&
      !events.some(
        (e) =>
          e.workerId === "w-cs2-missing" &&
          e.fields.type === "settled" &&
          e.fields.code === "handoff_source_missing",
      );
      i++
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(store.getWorker("w-cs2-missing")).toMatchObject({
      state: "idle",
      lastOutcome: "handoff_source_missing",
    });
    expect(
      events.some(
        (e) =>
          e.workerId === "w-cs2-missing" &&
          e.fields.type === "settled" &&
          e.fields.code === "handoff_source_missing",
      ),
    ).toBe(true);

    // CS-3: branch_lookup without local source row populates `base` (defaultBranch="main"),
    // AND plain non-git in-place ACP adapter skips empty-shell L1 checkpoint.
    await pi.adapter.stopProcess("w-cm1-q");
    await manager.handleCommand("c-cs3-row", "start_worker", {
      workerId: "w-cs3-b",
      threadId: "t-cs3",
      repoId: `${repo}#par`,
      mode: "write",
      prompt: "Adopting via branch_lookup with unknown local row",
      agent: "claude-code",
      base: liveBranch,
      handoffFromWorkerId: "w-unknown-local-row",
      handoffReason: "engine_handoff",
    });
    expect(store.getWorker("w-cs3-b")?.base).toBe("main");

    const plainDir = join(dir, "plain-in-place");
    mkdirSync(plainDir, { recursive: true });
    store.addRepo({
      repoId: plainDir,
      name: "plain-dir",
      path: plainDir,
      capability: { kind: "plain" },
    });
    store.setWritePolicy(plainDir, { isolation: "in-place", concurrency: "serial" });
    const acp = makeStubAdapter("opencode", { hasHistory: false });
    const plainMgr = new WorkerManager({
      store,
      stateDir,
      adapters: [acp.adapter, claude.adapter],
      emit: (workerId, fields) => {
        events.push({ workerId, fields });
      },
    });
    await plainMgr.handleCommand("c-cs3-p1", "start_worker", {
      workerId: "w-plain-src",
      threadId: "t-plain",
      repoId: plainDir,
      mode: "write",
      prompt: "Plain ACP task",
      agent: "opencode",
    });
    await plainMgr.handleCommand("c-cs3-p2", "start_worker", {
      workerId: "w-plain-dst",
      threadId: "t-plain",
      repoId: plainDir,
      mode: "write",
      prompt: `Header\n${L1_CHECKPOINT_MARKER}\nContinue plain`,
      agent: "claude-code",
      handoffFromWorkerId: "w-plain-src",
      handoffReason: "engine_handoff",
    });
    const plainDstSpec = claude.startedSpecs.find((s) => s.workerId === "w-plain-dst")!;
    expect(plainDstSpec.prompt).not.toContain("【本机交接检查点（L1）】");
    expect(plainDstSpec.prompt).not.toContain(L1_CHECKPOINT_MARKER);
    expect(
      events.some(
        (e) =>
          e.workerId === "w-plain-dst" &&
          e.fields.type === "progress" &&
          e.fields.phase === "handoff_checkpoint_skipped",
      ),
    ).toBe(true);

    manager.stop();
    plainMgr.stop();
  });
});
