// ADR-0016 Decisions 4 & 6:
// Extracted Connector in-place handoff helpers: canonical single-writer worktree ownership guard,
// 4-step worktree adoption ladder, and bounded (<= 3 s) local L1 checkpoint injection.
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { HandoffAdoption, HistoryPage } from "@isaac2ingrid/protocol";
import type { RegisteredRepo, WorkerRow } from "./store.ts";
import {
  collectWorkerCheckpoint,
  injectL1CheckpointIntoPrompt,
  renderL1HandoffCheckpoint,
} from "./worker-checkpoint.ts";
import { defaultBranch, type WorktreeManager } from "./worktree.ts";

const NORMALIZED_HISTORY_AGENTS = new Set(["pi", "claude-code", "codex"]);
const LIVE_WORKTREE_STATES = new Set<WorkerRow["state"]>(["starting", "running", "recovering", "lost", "queued"]);

function canonicalPath(p: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(p);
  } catch {
    resolved = resolve(p);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isSameWorktreePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}

/**
 * CM-2 single-writer invariant guard: returns the workerId of any OTHER live local worker
 * currently owning `candidatePath` (either in an active serial-slot state or with a running adapter).
 */
export function findLiveWorktreeOwner(
  workers: readonly WorkerRow[],
  candidatePath: string,
  excludeWorkerIds: ReadonlySet<string>,
  isAdapterRunning: (worker: WorkerRow) => boolean,
): string | null {
  const target = canonicalPath(candidatePath);
  for (const w of workers) {
    if (excludeWorkerIds.has(w.workerId)) continue;
    if (!w.worktree) continue;
    const isLive = LIVE_WORKTREE_STATES.has(w.state) || isAdapterRunning(w);
    if (!isLive) continue;
    if (canonicalPath(w.worktree) === target) {
      return w.workerId;
    }
  }
  return null;
}

export interface AdoptedHandoffWorktree {
  workerId: string;
  worktree: string;
  branch: string | null;
  base: string | null;
  adoption: HandoffAdoption;
}

export interface ResolveHandoffWorktreeDeps {
  assertAvailable?: (path:string,branch:string | null)=>void;
  worktrees: WorktreeManager;
  listWorkers: () => WorkerRow[];
  isAdapterRunning: (worker: WorkerRow) => boolean;
  clearWorkerWorktree: (workerId: string) => void;
  makeCommandError: (code: string, message: string) => Error;
}

/**
 * ADR-0016 Decision 4: 4-step worktree adoption ladder for write handoffs with single-writer
 * occupancy validation and `defaultBranch` fallback when adopting via `branch_lookup` without
 * a local source row.
 */
export async function resolveHandoffWorktree(
  deps: ResolveHandoffWorktreeDeps,
  args: {
    successorWorkerId: string;
    handoffFromWorkerId: string;
    threadId: string;
    base?: string;
    repo: RegisteredRepo;
    sourceSnapshot: WorkerRow | null;
  },
): Promise<AdoptedHandoffWorktree> {
  const { repo, sourceSnapshot } = args;
  const excludeIds = new Set<string>([args.successorWorkerId, args.handoffFromWorkerId]);
  const assertNotOwned = (candidatePath: string): void => {
    deps.assertAvailable?.(candidatePath,sourceSnapshot?.branch ?? args.base ?? null);
    const owner = findLiveWorktreeOwner(
      deps.listWorkers(),
      candidatePath,
      excludeIds,
      deps.isAdapterRunning,
    );
    if (owner) {
      throw deps.makeCommandError(
        "worktree_in_use",
        `worktree '${candidatePath}' is already actively held by worker ${owner}`,
      );
    }
  };

  const prevWt = sourceSnapshot?.worktree ?? null;
  const targetBranch = sourceSnapshot?.branch ?? args.base ?? null;

  // Step 1: local source row's worktree directory exists on disk.
  if (prevWt && existsSync(prevWt)) {
    assertNotOwned(prevWt);
    const base = sourceSnapshot!.base ?? (await defaultBranch(repo.path).catch(() => null));
    deps.clearWorkerWorktree(sourceSnapshot!.workerId);
    return {
      workerId: sourceSnapshot!.workerId,
      worktree: prevWt,
      branch: targetBranch,
      base,
      adoption: "row",
    };
  }

  // Step 2: lookup existing managed worktree by branch under Otto's worktreesRoot.
  if (targetBranch) {
    const foundByBranch = await deps.worktrees.findWorktreeByBranch(repo.path, targetBranch);
    if (foundByBranch) {
      assertNotOwned(foundByBranch);
      const base = sourceSnapshot?.base ?? (await defaultBranch(repo.path).catch(() => null));
      if (sourceSnapshot) deps.clearWorkerWorktree(sourceSnapshot.workerId);
      return {
        workerId: sourceSnapshot?.workerId ?? args.handoffFromWorkerId,
        worktree: foundByBranch,
        branch: targetBranch,
        base,
        adoption: "branch_lookup",
      };
    }

    // Step 3: branch survives locally, recreate a worktree attached to the existing branch.
    const recreated = await deps.worktrees.attachExistingBranch(repo.path, targetBranch, args.threadId);
    if (recreated) {
      if (sourceSnapshot) deps.clearWorkerWorktree(sourceSnapshot.workerId);
      return {
        workerId: sourceSnapshot?.workerId ?? args.handoffFromWorkerId,
        worktree: recreated.path,
        branch: recreated.branch,
        base: sourceSnapshot?.base ?? recreated.base,
        adoption: "recreated",
      };
    }

    // Step 4: neither directory nor branch exists locally.
    throw deps.makeCommandError(
      "handoff_source_missing",
      `handoff source worker ${args.handoffFromWorkerId} worktree and branch '${targetBranch}' are both missing on this machine`,
    );
  }

  throw deps.makeCommandError(
    "handoff_source_missing",
    `handoff source worker ${args.handoffFromWorkerId} has no surviving worktree or branch on this machine`,
  );
}

export interface CollectAndInjectL1Deps {
  readNormalizedHistory: (worker: WorkerRow, maxBytes: number) => Promise<HistoryPage>;
  redactionSecrets: () => readonly string[];
  emitSkipped: () => Promise<void>;
  timeoutMs: number;
}

/**
 * ADR-0016 Decision 6: collects a bounded (<= timeoutMs, default 3 s) local L1 checkpoint from
 * the superseded source worker and injects it at `⟦otto:l1-checkpoint⟧`. Skips empty-shell
 * blocks when neither history entries nor git facts exist (CS-3).
 */
export async function collectAndInjectL1HandoffCheckpoint(
  deps: CollectAndInjectL1Deps,
  args: {
    prompt: string;
    sourceSnapshot: WorkerRow | null;
    repo: RegisteredRepo;
    adopted: { worktree?: string; base?: string };
  },
): Promise<string> {
  const { prompt, sourceSnapshot, repo, adopted } = args;
  if (!sourceSnapshot) {
    await deps.emitSkipped();
    return injectL1CheckpointIntoPrompt(prompt, null);
  }
  const sourceAgent = sourceSnapshot.agent ?? "pi";
  const workDir =
    repo.capability.kind === "git"
      ? (adopted.worktree ?? sourceSnapshot.worktree ?? (sourceSnapshot.mode === "write" ? repo.path : null))
      : null;

  const collectTask = async (): Promise<string | null> => {
    const base =
      adopted.base ??
      sourceSnapshot.base ??
      (workDir && repo.capability.kind === "git"
        ? (repo.capability.defaultBranch ?? (await defaultBranch(repo.path).catch(() => null)))
        : null);

    let entries: HistoryPage["entries"] = [];
    if (NORMALIZED_HISTORY_AGENTS.has(sourceAgent)) {
      try {
        const page = await deps.readNormalizedHistory(sourceSnapshot, 2 * 1024 * 1024);
        entries = page.entries;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code !== "no_history" || !workDir || !base) {
          throw err;
        }
      }
    }
    const cpRes = await collectWorkerCheckpoint({
      workerId: sourceSnapshot.workerId,
      agent: sourceAgent,
      sessionId: sourceSnapshot.sessionId ?? null,
      entries,
      workDir,
      base,
      extraSecrets: deps.redactionSecrets(),
    });
    if (!cpRes.ok) {
      throw new Error(`checkpoint failed: ${cpRes.code}`);
    }
    // CS-3: avoid injecting an empty-shell L1 block when neither transcript entries nor git facts exist.
    if (entries.length === 0 && !cpRes.checkpoint.git) {
      return null;
    }
    return renderL1HandoffCheckpoint(cpRes.checkpoint, {
      fromLabel: `${sourceAgent} (${sourceSnapshot.workerId})`,
      extraSecrets: deps.redactionSecrets(),
    });
  };

  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("l1_checkpoint_timeout")), deps.timeoutMs);
      timer.unref?.();
    });
    const block = await Promise.race([collectTask(), timeoutPromise]);
    if (block === null) {
      await deps.emitSkipped();
      return injectL1CheckpointIntoPrompt(prompt, null);
    }
    return injectL1CheckpointIntoPrompt(prompt, block);
  } catch {
    await deps.emitSkipped();
    return injectL1CheckpointIntoPrompt(prompt, null);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
