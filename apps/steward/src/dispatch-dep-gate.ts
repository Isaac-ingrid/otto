// Deterministic Thread dependency write-dispatch gate & server-verified `inFlight`
// checks for `Dispatcher` (`startWorker`, `sendToWorker`, `interruptWorker`, `dispatchPlan`;
// ADR-0011 Decision 4 & Plan §5.1).
import { READONLY_LOCKED_ROLE_KINDS, type DepSatisfyOn } from "@isaac2ingrid/protocol";
import type { Ledger, WorkerRow } from "./ledger.ts";

export type SendToWorkerInFlight =
  | { kind: "answer"; qid: string }
  | { kind: "advisor"; consultId: string }
  | { kind: "premerge"; groupId: string };

export interface BlockingDepSummary {
  threadId: string;
  title: string;
  satisfyOn: DepSatisfyOn;
  satisfyRef?: string;
}

export type DepBlockedDecision =
  | { blocked: false }
  | {
      blocked: true;
      error: "blocked_by_dependencies";
      blocking: BlockingDepSummary[];
      reason: string;
    };

const IN_FLIGHT_GATE_STATUSES: ReadonlySet<string> = new Set([
  "checking_local",
  "pending_review",
  "repairing",
]);

function formatBlockingSummaryItem(item: BlockingDepSummary): string {
  const refPart = item.satisfyRef ? `，PR=${item.satisfyRef}` : "";
  return `「${item.title}」（${item.threadId}，满足条件=${item.satisfyOn}${refPart}）`;
}

/**
 * Predicts whether `startWorker` is guaranteed to resolve to `"write"` or `"readonly"`
 * before touching machine selection or unarchiving an attached Thread. Returns `null`
 * only when a profile fallback chain mixes modes or references an unknown profile.
 */
export function resolveEarlyStartMode(
  ledger: Ledger,
  input: { mode?: "write" | "readonly"; profile?: string },
): "write" | "readonly" | null {
  if (!input.profile) {
    return input.mode ?? "write";
  }
  const root = ledger.profiles.get(input.profile);
  if (!root || !root.enabled) return null;

  const modes = new Set<"write" | "readonly">();
  const chainIds = [root.profileId, ...root.fallbackProfiles];
  for (const id of chainIds) {
    const prof = id === root.profileId ? root : ledger.profiles.get(id);
    if (!prof || !prof.enabled) continue;
    const mode: "write" | "readonly" = READONLY_LOCKED_ROLE_KINDS.has(prof.roleKind)
      ? "readonly"
      : (input.mode ?? prof.defaultMode);
    modes.add(mode);
  }
  if (modes.size === 1) {
    return [...modes][0]!;
  }
  return null;
}

/**
 * Checks whether `threadId` currently has any `status = 'blocking'` upstream edges.
 * Returns structured `{ error: "blocked_by_dependencies", blocking }` plus a Chinese
 * guidance string for Steward tools and control-plane callers.
 */
export function checkThreadWriteBlocked(ledger: Ledger, threadId: string): DepBlockedDecision {
  const status = ledger.deps.statusOf(threadId);
  if (status.depStatus !== "blocked" || status.blocking.length === 0) {
    return { blocked: false };
  }
  const blocking: BlockingDepSummary[] = status.blocking.map((ref) => ({
    threadId: ref.threadId,
    title: ref.title,
    satisfyOn: ref.satisfyOn,
    ...(ref.satisfyRef ? { satisfyRef: ref.satisfyRef } : {}),
  }));
  const upstreamDesc = blocking.map(formatBlockingSummaryItem).join("、");
  const reason =
    `blocked_by_dependencies: 当前事项受未完成的前置依赖阻塞（上游：${upstreamDesc}），` +
    `暂不允许启动新的写任务或唤醒空闲写 Worker。可改用只读模式（mode='readonly' 或 spawn_committee）先行调研/起草蓝图，或请 Owner 在控制面处理依赖。`;
  return {
    blocked: true,
    error: "blocked_by_dependencies",
    blocking,
    reason,
  };
}

/**
 * Verifies against durable SQLite ledger rows whether a `sendToWorker` call on a write
 * Worker belongs to an already in-flight round rather than cold-starting new write work (§5.1):
 * 1. `worker.state !== 'idle'` (`running` / `recovering` / `starting` / `queued` / `lost`);
 * 2. `worker.gateStatus` in `('checking_local', 'pending_review', 'repairing')`;
 * 3. Server-verified internal `inFlight` token (`answer` | `advisor` | `premerge`).
 */
export function verifySendInFlightAgainstLedger(args: {
  ledger: Ledger;
  worker: WorkerRow;
  inFlight?: SendToWorkerInFlight;
  commandExists: (cmdId: string) => boolean;
}): boolean {
  const { ledger, worker, inFlight, commandExists } = args;
  if (worker.state !== "idle") {
    return true;
  }
  if (worker.gateStatus && IN_FLIGHT_GATE_STATUSES.has(worker.gateStatus)) {
    return true;
  }
  if (!inFlight) {
    return false;
  }

  switch (inFlight.kind) {
    case "answer": {
      const q = ledger.questions.get(inFlight.qid);
      return Boolean(
        q && q.status === "open" && q.kind === "report" && q.workerId === worker.workerId,
      );
    }
    case "advisor": {
      const request = ledger.consults.get(inFlight.consultId);
      if (request && (!ledger.consults.usable(request) || request.sourceId!==worker.workerId)) return false;
      const prop = ledger.proposals.get(inFlight.consultId);
      if (
        !prop ||
        prop.kind !== "advisor_consult" ||
        prop.workerId !== worker.workerId ||
        !prop.spawnedWorkerId
      ) {
        return false;
      }
      if (commandExists(`advisor-reply:${inFlight.consultId}`)) {
        return false;
      }
      return ledger.workers
        .reportsForWorker(prop.spawnedWorkerId)
        .some((r) => r.status === "done");
    }
    case "premerge": {
      const grp = ledger.parallelGroups.get(inFlight.groupId);
      return Boolean(
        grp &&
          (grp.status === "running" || grp.status === "premerging") &&
          grp.legWorkerIds.includes(worker.workerId),
      );
    }
  }
}

export function checkSendToWorkerBlocked(args: {
  ledger: Ledger;
  worker: WorkerRow;
  inFlight?: SendToWorkerInFlight;
  commandExists: (cmdId: string) => boolean;
}): DepBlockedDecision {
  if (args.worker.mode === "readonly") {
    return { blocked: false };
  }
  const gate = checkThreadWriteBlocked(args.ledger, args.worker.threadId);
  if (!gate.blocked) {
    return { blocked: false };
  }
  if (verifySendInFlightAgainstLedger(args)) {
    return { blocked: false };
  }
  return gate;
}
