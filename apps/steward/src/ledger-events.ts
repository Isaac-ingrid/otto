// Deterministic worker event reducer (steward.md §5.1-5.3, protocol §4.3).
import {
  ulid,
  ArtifactManifestSchema,
  GateReceiptSchema,
  MAX_GLOBAL_AUTO_SIBLINGS,
  MAX_IN_FLIGHT_SIBLINGS_PER_THREAD,
  MAX_PENDING_OWNER_PROPOSALS,
  MAX_PROPOSAL_DEPTH,
  MAX_PROPOSALS_PER_WORKER,
  normalizeReportLabels,
  PROPOSAL_CONFIRM_TTL_MS,
  ProposalEventSchema,
  type ProposalRejectCode,
} from "@isaac2ingrid/protocol";
import type { AppendApiEventInput } from "./api-events.ts";
import { extractWorkerLiveTelemetry, updateWorkerTelemetryColumns, type createTelemetry } from "./telemetry.ts";
import { requiresQualityGateHold, type createQualityGates } from "./quality-gates.ts";
import type { createCommitteesAndAdvisor } from "./committee.ts";
import type { createProfilesAndArtifacts } from "./profiles-artifacts.ts";
import type { createParallelGroups } from "./parallel-groups.ts";
import type { SquadRecipeStore } from "./recipes.ts";
import { toPersistedAccount } from "./account-slots.ts";
import { isSupersededOutcome } from "./auto-handoff-policy.ts";
import type { MachineRepoStores } from "./ledger-machines.ts";
import { escapeMarkers, eventWakeText, externalActivityWakeText, queueReturnedWakeText } from "./wake-text.ts";
import {
  EXTERNAL_ACTIVITY_MERGE_MS,
  QUESTION_WINDOW_MS,
  lostResumedText,
  selectReadonlyAgent,
  settledQuestionText,
  str,
  type AskCandidates,
  type InboxEventRow,
  type LedgerSql,
  type MachineRow,
  type NewWorkerInput,
  type NotifyRow,
  type PrConsentRow,
  type ProposalRow,
  type QuestionRow,
  type ReportRow,
  type ThreadRow,
  type WakeRow,
  type WorkerEventGap,
  type WorkerRow,
} from "./ledger-types.ts";

import { consultationResult, scopeOf, type Consultations } from "./consultations.ts";
import { extractWorkerSettledUsage } from "./telemetry.ts";
import { matchesReceipt, type CouncilSeatObservedReceipt } from "./council.ts";

export interface LedgerEventReducerDeps {
  consults: Consultations;
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  machines: MachineRepoStores["machines"];
  repos: MachineRepoStores["repos"];
  cooldowns: MachineRepoStores["cooldowns"];
  telemetry: ReturnType<typeof createTelemetry>;
  committeesAndAdvisor: ReturnType<typeof createCommitteesAndAdvisor>;
  profilesAndArtifacts: ReturnType<typeof createProfilesAndArtifacts>;
  qualityGates: ReturnType<typeof createQualityGates>;
  parallelGroups: ReturnType<typeof createParallelGroups>;
  recipes: SquadRecipeStore;
  threads: {
    get: (threadId: string) => ThreadRow | null;
    summaryStatus: (threadId: string) => { updates: number; rewriteDue: boolean };
  };
  workers: {
    get: (workerId: string) => WorkerRow | null;
    register: (input: NewWorkerInput) => WorkerRow;
    resolveReapPending: () => number;
    recordEventGap: (workerId: string, gap: WorkerEventGap) => void;
    activeAdvisorSiblings: (threadId: string) => number;
  };
  proposals: {
    byDedupeKey: (dedupeKey: string) => ProposalRow | null;
  };
  questions: {
    insert: (input: {
      qid: string;
      threadId: string | null;
      workerId?: string | null;
      text: string;
      options?: string[];
      candidates?: AskCandidates["candidates"];
      kind?: QuestionRow["kind"];
      fallbackDueAt?: number;
    }) => void;
  };
  timeline: {
    add: (threadId: string | null, kind: string, text: string, refs: Record<string, unknown> | null) => void;
  };
  notifications: {
    queue: (
      dedupeKey: string,
      kind: NotifyRow["kind"],
      threadId: string,
      workerId: string | null,
      questionId?: string | null,
      payload?: string | null,
      dueAt?: number,
    ) => void;
  };
  wakes: {
    queue: (
      kind: WakeRow["kind"],
      dedupeKey: string,
      text: string,
      opts?: {
        priority?: WakeRow["priority"];
        mergeMs?: number;
        operationId?: string;
        dueAt?: number;
        autoHops?: number;
        threadId?: string | null;
        targetSession?: string;
      },
    ) => void;
  };
  prConsent: {
    byCmd: (cmdId: string) => PrConsentRow | null;
    latestForWorker: (workerId: string) => PrConsentRow | null;
    settleUrl: (workerId: string, seq: number, url: string) => void;
    fail: (input: { workerId: string; cmdId?: string | null; stage: string; message: string }) => boolean;
  };
  recordModelObservations: (workerId: string, values: { launchObservedModel?: unknown; lastObservedModel?: unknown }) => void;
  recordBrokenQuestion: (worker: WorkerRow, qid: string, text: string) => void;
  recomputeThreadState: (threadId: string) => void;
  satisfyReportDoneDeps?: (upstreamThreadId: string, satisfiedReason: string, eventAt: number) => void;
  isDeviceDraining?: (deviceId: string) => boolean;
  appendApiEvent?: (input: AppendApiEventInput) => void;
}

class MalformedInboxEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedInboxEventError";
  }
}

function parseStoredInboxEvent(
  rawPayload: string,
  expectedWorkerId: string,
  expectedSeq: number,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch (err) {
    throw new MalformedInboxEventError(
      `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MalformedInboxEventError("event payload must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.type !== "string" || obj.type.trim().length === 0) {
    throw new MalformedInboxEventError("event payload missing non-empty type");
  }
  if (obj.workerId !== undefined && (typeof obj.workerId !== "string" || obj.workerId !== expectedWorkerId)) {
    throw new MalformedInboxEventError("event payload workerId does not match inbox key");
  }
  if (
    obj.seq !== undefined &&
    (typeof obj.seq !== "number" || !Number.isInteger(obj.seq) || obj.seq !== expectedSeq)
  ) {
    throw new MalformedInboxEventError("event payload seq does not match inbox key");
  }
  return {
    ...obj,
    workerId: expectedWorkerId,
    seq: expectedSeq,
  };
}

export function createLedgerEventReducer(deps: LedgerEventReducerDeps) {
  const applyFailureCounts = new Map<string, number>();
  const {
    sql,
    tx,
    now,
    machines,
    repos,
    cooldowns,
    telemetry,
    committeesAndAdvisor,
    profilesAndArtifacts,
    qualityGates,
    parallelGroups,
    recipes,
    threads,
    workers,
    proposals,
    questions,
    timeline,
    notifications,
    wakes,
    prConsent,
    recordModelObservations,
    recordBrokenQuestion,
    recomputeThreadState,
    isDeviceDraining,
    appendApiEvent,
  } = deps;

  const emitWorkerStateEvent = (
    w: WorkerRow,
    eventTsMs: number,
    toState: string,
    extra: Record<string, unknown>,
    summary: string,
  ): void => {
    const ownerRoleId = threads.get(w.threadId)?.ownerRoleId ?? null;
    appendApiEvent?.({
      kind: "worker.state_changed",
      threadId: w.threadId,
      workerId: w.workerId,
      roleId: ownerRoleId,
      isPrivate: false,
      summary,
      data: {
        workerId: w.workerId,
        deviceId: w.deviceId,
        agent: w.agent,
        account: w.account ?? null,
        fromState: w.state,
        toState,
        eventTs: eventTsMs,
        ...extra,
      },
    });
  };

  const isWorkerInCancelledFanout = (threadId: string, workerId: string): boolean => {
    if (
      committeesAndAdvisor.committees
        .listByThread(threadId)
        .some((c) => c.status === "cancelled" && c.memberWorkerIds.includes(workerId))
    ) {
      return true;
    }
    return parallelGroups
      .listByThread(threadId)
      .some(
        (g) =>
          g.status === "cancelled" &&
          (g.architectWorkerId === workerId || g.legWorkerIds.includes(workerId)),
      );
  };

  /**
   * Applies every contiguous, unprocessed event from the protocol layer's inbox to the
   * ledger — one transaction, idempotent per (workerId, seq) via worker_ack.processedUpTo
   * (protocol §4.3: persistence and processing are decoupled; a crash between the events_ack
   * and this call leaves the rows pending, and the next wake drains them again).
   */
  function applyPendingEvents(): {
    applied: number;
    failedCount: number;
    quarantinedCount: number;
    skippedEventGaps: Array<{ workerId: string; rangeText: string; from: number; to: number }>;
    completedRelayWorkers: string[];
    completedAdvisorWorkers: string[];
    completedGatedBuilders: Array<{ workerId: string; seq: number }>;
    completedGateVerifiers: string[];
    settledParallelGroupWorkers: string[];
    handoffSourceMissingWorkers: string[];
    parkedRateLimitedWorkers: Array<{
      workerId: string;
      deviceId: string;
      limitedUntil: number;
      scopeKey: string;
      scopeLabel: string;
      bare429: boolean;
      reason: string | null;
    }>;
  } {
    let applied = 0;
    let failedCount = 0;
    let quarantinedCount = 0;
    const skippedEventGaps: Array<{ workerId: string; rangeText: string; from: number; to: number }> = [];
    const completedRelaySet = new Set<string>();
    const completedAdvisorSet = new Set<string>();
    const completedGatedMap = new Map<string, number>();
    const completedVerifierSet = new Set<string>();
    const settledGroupSet = new Set<string>();
    const handoffSourceMissingSet = new Set<string>();
    const parkedRateLimitedMap = new Map<
      string,
      {
        workerId: string;
        deviceId: string;
        limitedUntil: number;
        scopeKey: string;
        scopeLabel: string;
        bare429: boolean;
        reason: string | null;
      }
    >();
    // Narrow scan to workers with a ready next-in-order inbox event OR a persisted accepted event_gap.
    const tracked = sql<{ workerId: string }>`
      SELECT DISTINCT wa.workerId
      FROM worker_ack wa
      WHERE EXISTS (
        SELECT 1 FROM event_inbox ei
        WHERE ei.workerId = wa.workerId AND ei.seq = wa.processedUpTo + 1
      )
      OR EXISTS (
        SELECT 1 FROM event_gap eg
        WHERE eg.workerId = wa.workerId
          AND eg.fromSeq <= wa.processedUpTo + 1
          AND eg.toSeq >= wa.processedUpTo + 1
      )
    `;
    for (const { workerId } of tracked) {
      const skippedRanges: Array<{ from: number; to: number }> = [];
      for (;;) {
        const next = nextInboxRow(workerId);
        if (!next) {
          const cursorRow = sql<{ processedUpTo: number }>`
            SELECT processedUpTo FROM worker_ack WHERE workerId = ${workerId}
          `[0];
          if (!cursorRow) break;
          const nextSeq = cursorRow.processedUpTo + 1;
          const coveringMax =
            sql<{ maxTo: number | null }>`
              SELECT MAX(toSeq) AS maxTo
              FROM event_gap
              WHERE workerId = ${workerId} AND fromSeq <= ${nextSeq} AND toSeq >= ${nextSeq}
            `[0]?.maxTo ?? null;
          if (coveringMax === null || coveringMax < nextSeq) {
            break; // gap or fully drained: stop in order (resync fills gaps later)
          }
          // N3: NEVER skip over events already buffered in event_inbox inside [nextSeq..coveringMax].
          const firstBuffered =
            sql<{ minSeq: number | null }>`
              SELECT MIN(seq) AS minSeq
              FROM event_inbox
              WHERE workerId = ${workerId} AND seq >= ${nextSeq} AND seq <= ${coveringMax}
            `[0]?.minSeq ?? null;
          const skipTo = firstBuffered !== null ? firstBuffered - 1 : coveringMax;
          tx(() => {
            sql`
              UPDATE worker_ack SET processedUpTo = ${skipTo}
              WHERE workerId = ${workerId} AND processedUpTo < ${skipTo}
            `;
            sql`DELETE FROM event_gap WHERE workerId = ${workerId} AND toSeq <= ${skipTo}`;
          });
          const prevRange = skippedRanges[skippedRanges.length - 1];
          if (prevRange && prevRange.to + 1 === nextSeq) {
            prevRange.to = skipTo;
          } else {
            skippedRanges.push({ from: nextSeq, to: skipTo });
          }
          continue;
        }
        // N2: separate deterministic payload corruption (safe to quarantine + alert) from
        // runtime/SQLite apply failures (must NEVER advance processedUpTo or drop valid events).
        let parsedPayload: Record<string, unknown>;
        try {
          parsedPayload = parseStoredInboxEvent(next.payload, workerId, next.seq);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          tx(() => {
            sql`UPDATE worker_ack SET processedUpTo = ${next.seq} WHERE workerId = ${workerId} AND processedUpTo < ${next.seq}`;
            sql`DELETE FROM event_gap WHERE workerId = ${workerId} AND toSeq <= ${next.seq}`;
            const w = workers.get(workerId);
            if (w) {
              timeline.add(
                w.threadId,
                "note",
                `已隔离并跳过损坏的 worker 事件（${workerId} seq=${next.seq}）：${detail.slice(0, 160)}`,
                { workerId, seq: next.seq, corruptEvent: true },
              );
              if (w.workerRelation === "sibling" && deps.consults.forWorker(workerId)) return;
              wakes.queue(
                "event",
                `corrupt_event:${workerId}:${next.seq}`,
                `⟦event corrupt_event workerId=${workerId} seq=${next.seq}⟧\n检测到损坏的 worker 事件载荷，已隔离跳过：${escapeMarkers(detail.slice(0, 200))}`,
                { priority: "high", threadId: w.threadId },
              );
            }
          });
          quarantinedCount += 1;
          continue;
        }

        const failKey = `${workerId}:${next.seq}`;
        try {
          const outcome = tx(() => {
            const evType = String(parsedPayload.type ?? "");
            const tag = applyEvent(parsedPayload);
            sql`DELETE FROM event_gap WHERE workerId = ${workerId} AND toSeq <= ${next.seq}`;
            const currentWorker = workers.get(workerId);
            const isParallelSettled =
              tag !== "handoff_source_missing" &&
              !isSupersededOutcome(currentWorker?.lastOutcome) &&
              (evType === "settled" || evType === "broken") &&
              Boolean(parallelGroups.findActiveByWorker(workerId));
            return { tag, isParallelSettled };
          });
          applyFailureCounts.delete(failKey);
          if (outcome.tag === "relay_done") {
            completedRelaySet.add(workerId);
          } else if (outcome.tag === "advisor_done") {
            completedAdvisorSet.add(workerId);
          } else if (outcome.tag === "gate_verifier_settled") {
            completedVerifierSet.add(workerId);
          } else if (outcome.tag === "handoff_source_missing") {
            handoffSourceMissingSet.add(workerId);
          } else if (outcome.tag && typeof outcome.tag === "object" && outcome.tag.kind === "gated_builder_done") {
            completedGatedMap.set(workerId, outcome.tag.seq);
          } else if (outcome.tag && typeof outcome.tag === "object" && outcome.tag.kind === "rate_limit_parked") {
            parkedRateLimitedMap.set(workerId, outcome.tag.info);
          }
          if (outcome.isParallelSettled) {
            settledGroupSet.add(workerId);
          }
          applied += 1;
        } catch (err) {
          // Preserve processedUpTo and any remaining event_gap rows so valid events (report/settled)
          // and trailing gaps are retried cleanly on the next maintenance/wake pass, while breaking
          // only this worker's loop so other workers are never wedged.
          failedCount += 1;
          const attempts = (applyFailureCounts.get(failKey) ?? 0) + 1;
          applyFailureCounts.set(failKey, attempts);
          if (attempts === 3) {
            const detail = err instanceof Error ? err.message : String(err);
            try {
              tx(() => {
                const w = workers.get(workerId);
                if (w) {
                  timeline.add(
                    w.threadId,
                    "note",
                    `worker 事件处理连续失败 ${attempts} 次（${workerId} seq=${next.seq}，未跳过事件，等待重试）：${detail.slice(0, 160)}`,
                    { workerId, seq: next.seq, applyError: true, attempts },
                  );
                  if (w.workerRelation === "sibling" && deps.consults.forWorker(workerId)) return;
                  wakes.queue(
                    "event",
                    `event_apply_failed:${workerId}:${next.seq}`,
                    `⟦event event_apply_failed workerId=${workerId} seq=${next.seq} attempts=${attempts}⟧\nworker 事件应用连续失败 ${attempts} 次（已保留 processedUpTo 未跳过）：${escapeMarkers(detail.slice(0, 200))}`,
                    { priority: "high", threadId: w.threadId },
                  );
                }
              });
            } catch {
              // Best-effort alert; never prevent other workers from draining.
            }
          }
          break;
        }
      }
      if (skippedRanges.length > 0) {
        const firstFrom = skippedRanges[0]!.from;
        const lastTo = skippedRanges[skippedRanges.length - 1]!.to;
        const rangeText = skippedRanges.map((r) => (r.from === r.to ? `${r.from}` : `${r.from}-${r.to}`)).join(", ");
        skippedEventGaps.push({ workerId, rangeText, from: firstFrom, to: lastTo });
        const w = workers.get(workerId);
        if (w && !isSupersededOutcome(w.lastOutcome)) {
          const mergedFrom = w.lastEventGap ? Math.min(w.lastEventGap.from, firstFrom) : firstFrom;
          const mergedTo = w.lastEventGap ? Math.max(w.lastEventGap.to, lastTo) : lastTo;
          workers.recordEventGap(workerId, { from: mergedFrom, to: mergedTo, at: now() });
          timeline.add(
            w.threadId,
            "note",
            `连接器本地事件日志已淘汰 seq ${rangeText}，已跳过缺口并继续应用后续事件`,
            { workerId, gapFrom: firstFrom, gapTo: lastTo, skippedRanges },
          );
        }
      }
    }
    return {
      applied,
      failedCount,
      quarantinedCount,
      skippedEventGaps,
      completedRelayWorkers: [...completedRelaySet],
      completedAdvisorWorkers: [...completedAdvisorSet],
      completedGatedBuilders: [...completedGatedMap.entries()].map(([workerId, seq]) => ({ workerId, seq })),
      completedGateVerifiers: [...completedVerifierSet],
      settledParallelGroupWorkers: [...settledGroupSet],
      handoffSourceMissingWorkers: [...handoffSourceMissingSet],
      parkedRateLimitedWorkers: [...parkedRateLimitedMap.values()],
    };
  }

  function nextInboxRow(workerId: string): InboxEventRow | null {
    const row = sql<{ processedUpTo: number }>`SELECT processedUpTo FROM worker_ack WHERE workerId = ${workerId}`[0];
    if (!row) return null;
    return (
      sql<InboxEventRow>`
        SELECT workerId, seq, payload FROM event_inbox WHERE workerId = ${workerId} AND seq = ${row.processedUpTo + 1}
      `[0] ?? null
    );
  }

  const resolveValidRateLimitUntil = (
    event: Record<string, unknown>,
    outcome: string,
    errorClass: string | null,
    nowMs: number,
  ): number | null => {
    if (outcome !== "error" || errorClass !== "rate_limited") return null;
    const rawLimitedUntil = typeof event.limitedUntil === "number" ? event.limitedUntil : null;
    if (rawLimitedUntil === null) return nowMs + 60 * 60_000;
    return rawLimitedUntil > nowMs && rawLimitedUntil <= nowMs + 8 * 86_400_000
      ? Math.round(rawLimitedUntil)
      : null;
  };

  const recordWorkerRateLimitCooldown = (
    worker: WorkerRow,
    event: Record<string, unknown>,
    limitedUntil: number,
    parkWorkerId?: string,
  ) => {
    const scope = cooldowns.scopeFor({
      agent: worker.agent,
      model: worker.requestedModel,
      observedModelId: worker.lastObservedModel?.id ?? worker.launchObservedModel?.id,
      account: worker.account,
    });
    const model = worker.lastObservedModel?.id ?? worker.launchObservedModel?.id ?? worker.requestedModel;
    const bare429 = !event.limitedUntil && /\b429\b/.test(String(event.errorMessage ?? "")) &&
      !/quota|usage.limit|reset|额度/i.test(String(event.errorMessage));
    const recorded = cooldowns.record({
      limitedModel: bare429 ? model : null,
      deviceId: worker.deviceId,
      agent: worker.agent,
      provider: scope.provider,
      scopeKey: scope.scopeKey,
      limitedUntil: bare429 ? now()+180_000 : limitedUntil,
      reason: str(event.errorMessage) ?? str(event.lastText),
      ...(parkWorkerId ? { workerId: parkWorkerId } : {}),
    });
    return { scope, bare429, ...recorded };
  };

  /** One event, already committed to the inbox. Deterministic; no LLM anywhere in here. */
  function applyEvent(
    event: Record<string, unknown>,
  ):
    | "relay_done"
    | "advisor_done"
    | "gate_verifier_settled"
    | "handoff_source_missing"
    | { kind: "gated_builder_done"; seq: number }
    | {
        kind: "rate_limit_parked";
        info: {
          workerId: string;
          deviceId: string;
          limitedUntil: number;
          scopeKey: string;
          scopeLabel: string;
          bare429: boolean;
          reason: string | null;
        };
      }
    | void {
    const workerId = String(event.workerId ?? "");
    const seq = Number(event.seq ?? 0);
    const type = String(event.type ?? "");
    const ts = Number(event.ts ?? 0) || now();
    const worker = workers.get(workerId);
    if (!worker) {
      // Events for a worker this deployment never dispatched (stale device, other owner):
      // advance the watermark so the row never re-blocks the queue, and touch nothing else.
      sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
      return;
    }

    // Council seats are single-use. Late reports and replay may advance delivery, never a closed seat.
    if (worker.workerRelation === "sibling" && sql`SELECT 1 FROM sh_council_round_member
        WHERE workerId=${workerId} AND status!='pending'`.length) {
      if ((type === "settled" || type === "broken") && !["idle","broken","lost"].includes(worker.state))
        sql`UPDATE sh_worker SET state='idle',lastOutcome='cancelled',updatedAt=${now()} WHERE workerId=${workerId}`;
      sql`UPDATE worker_ack SET processedUpTo=${seq} WHERE workerId=${workerId}`;
      return;
    }

    // After explicit forgetting, old external transcripts are untrusted even
    // when reports arrive late via durable replay. Preserve delivery and state.
    if (sql`SELECT 1 FROM sh_context_state WHERE scopeKind='worker' AND scopeId=${workerId}`.length) {
      if (type==="report") event={workerId,seq,type,ts,status:event.status,summary:"[removed]"};
      if (type==="progress") event={workerId,seq,type,ts,phase:"[removed]"};
      if (type==="settled") event={...event,lastText:undefined,errorMessage:undefined};
    }

    // Dedicated, single-answer workers never enter normal worker orchestration.
    // The caller's inbox transaction includes both the receipt CAS and watermark.
    const consult = worker.workerRelation === "sibling" ? deps.consults.forWorker(workerId) : undefined;
    if (consult) {
      const c = deps.consults,
        scope = scopeOf(consult);
      const live = consult.status === "running" && (type === "progress" || c.current(consult));
      const closeEvent = () => {
        sql`UPDATE worker_ack SET processedUpTo=${seq} WHERE workerId=${workerId}`;
      };
      if (type === "settled" || type === "broken") {
        const usage = extractWorkerSettledUsage(event);
        const charged = usage.costUsd !== null && c.charge(consult, usage.costUsd, "worker:" + workerId + ":" + seq);
        const outcome = type === "broken" ? "broken" : String(event.outcome ?? "");
        if (
          type === "settled" &&
          (charged || (usage.costUsd === null && !["idle", "broken"].includes(worker.state)))
        )
          telemetry.recordWorkerSettled({
            workerId,
            seq,
            at: ts,
            threadId: worker.threadId,
            deviceId: worker.deviceId,
            repoId: worker.repoId,
            agent: worker.agent,
            outcome,
            event,
          });
        if (consult.status === "running") {
          if (!live) c.cancel(consult.requestId);
          else if (scope.manifest) {
            // Do not expose an unmeasured verdict through normal reports. Read
            // the first in-order report only once the measured receipt arrives.
            // Quarantined envelopes remain in the inbox. Apply the very same
            // key validation on replay so they can never supply the verdict.
            let candidate: Record<string, unknown> | null = null;
            for (const row of sql<InboxEventRow>`SELECT workerId,seq,payload FROM event_inbox
                WHERE workerId=${workerId} AND seq<${seq}
                AND CASE WHEN json_valid(payload) THEN json_extract(payload,'$.type')='report' ELSE 0 END
                ORDER BY seq`) {
              try {
                const report = parseStoredInboxEvent(row.payload, workerId, row.seq);
                if (report.type !== "report") continue;
                candidate = report;
                break;
              } catch (error) {
                if (!(error instanceof MalformedInboxEventError)) throw error;
              }
            }
            const answer = candidate;
            const verified =
              outcome === "reported" &&
              !!answer &&
              matchesReceipt(
                scope.manifest,
                event.councilReceipt as CouncilSeatObservedReceipt,
                "review",
                workerId,
                scope.repoId,
              );
            const body = verified
              ? [
                  str(answer.summary),
                  str(answer.answer),
                  ...(Array.isArray(answer.decisions) ? answer.decisions.filter((v) => typeof v === "string") : []),
                  str(answer.question),
                ].filter(Boolean).join("\n")
              : "";
            const classification = consultationResult(body);
            c.finish(
              consult,
              !verified
                ? "insufficient_evidence"
                : classification !== "answered"
                  ? classification
                  : answer.status === "needs_decision"
                    ? "conflict"
                    : answer.status === "done"
                      ? "answered"
                      : "insufficient_evidence",
              body,
              verified ? "inbox:" + workerId + ":" + seq : undefined,
            );
          } else c.finish(consult, "unavailable", "顾问未返回有效结论。");
        }
        sql`UPDATE sh_worker SET state='idle',lastEventAt=${ts},updatedAt=${now()},
            lastOutcome=COALESCE(lastOutcome,${"settled:" + outcome}) WHERE workerId=${workerId} AND state NOT IN ('idle','broken')`;
        timeline.add(worker.threadId, "settled", "会诊执行结束", { workerId, seq, requestId: consult.requestId });
        recomputeThreadState(worker.threadId);
        closeEvent();
        return;
      }
      if (!live || type === "report") {
        closeEvent();
        if (!live) {
          if (consult.status === "running") c.cancel(consult.requestId);
          if (type === "report")
            timeline.add(worker.threadId, "note", "迟到会诊，仅记历史", {
              workerId,
              seq,
              requestId: consult.requestId,
            });
          return;
        }
        if (scope.manifest || sql`SELECT 1 FROM sh_report WHERE workerId=${workerId} LIMIT 1`.length) return;
        const summary = str(event.summary) ?? "",
          answer = str(event.answer);
        const status = event.status === "done" ? "done" : "blocked";
        sql`INSERT INTO sh_report(workerId,seq,threadId,status,summary,answer,decisions,receivedAt)
            VALUES(${workerId},${seq},${worker.threadId},${status},${summary},${answer},
            ${Array.isArray(event.decisions) ? JSON.stringify(event.decisions) : null},${now()})`;
        sql`UPDATE sh_worker SET lastOutcome=${"reported:" + status},lastEventAt=${ts} WHERE workerId=${workerId}`;
        const body = [
          summary,
          answer,
          ...(Array.isArray(event.decisions) ? event.decisions.filter((x) => typeof x === "string") : []),
          str(event.question),
        ]
          .filter(Boolean)
          .join("\n");
        const classification = consultationResult(body);
        const kind =
          classification !== "answered"
            ? classification
            : event.status === "needs_decision"
              ? "conflict"
              : status === "blocked"
                ? "insufficient_evidence"
                : "answered";
        const result = c.finish(consult, kind, body);
        if (result?.resultKind === "answered" && consult.sourceKind === "worker") return "advisor_done";
        return;
      }
      if (!["started", "progress", "proposal"].includes(type)) {
        timeline.add(worker.threadId, "note", "会诊进度", { workerId, seq, requestId: consult.requestId });
        closeEvent();
        return;
      }
    }
    // ADR-0016 Decision 5: terminal fence for superseded workers. Late events advance
    // `worker_ack.processedUpTo` without mutating worker state/lastOutcome, opening questions,
    // marking unread, queueing wakes/notifications, or firing gate/parallel/committee/advisor hooks.
    // Two explicit exceptions: (1) late `report` records a non-authoritative timeline note;
    // (2) late `settled(error, rate_limited)` updates the source slot's `sh_agent_cooldown` row
    // without parking the superseded worker.
    if (isSupersededOutcome(worker.lastOutcome) ||
        sql`SELECT 1 FROM sh_owner_takeover WHERE workerId=${workerId} AND releasedAt IS NULL`.length) {
      if (type === "report") {
        const status =
          event.status === "blocked" || event.status === "needs_decision" ? event.status : "done";
        const summary = str(event.summary) ?? "";
        timeline.add(
          worker.threadId,
          "note",
          `已接力会话 ${workerId} 迟到汇报（${status}，未采纳）：${summary.slice(0, 240)}`,
          { workerId, seq, lateSupersededReport: true, status },
        );
      } else if (type === "settled") {
        const outcome = String(event.outcome ?? "");
        const errorClass = event.errorClass ? String(event.errorClass) : null;
        const validCooldownUntil = resolveValidRateLimitUntil(event, outcome, errorClass, now());
        if (validCooldownUntil !== null) {
          recordWorkerRateLimitCooldown(worker, event, validCooldownUntil);
        }
      }
      sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
      return;
    }

    // Issue #13 review finding 2: a worker reaped by the DO that produces an event is alive.
    // If a hello-snapshot verdict is parked for this worker (its stream was behind at
    // reconnect), that verdict — not this event, which may predate the reap — decides once
    // the stream catches up (workers.resolveReapPending).
    const resurrectable =
      worker.state === "lost" &&
      worker.lastOutcome === "reaped" &&
      sql`SELECT 1 AS one FROM sh_reap_pending WHERE workerId = ${workerId}`.length === 0;

    // Issue #14: an event from the machine is contact, whatever the DO believed during the
    // drop — the unreachable mark dies with the first real news.
    sql`UPDATE sh_worker SET unreachable = 0 WHERE workerId = ${workerId}`;
    if (type === 'started' || type === 'resumed' || (type === 'settled' && event.councilReceipt)) {
      recordModelObservations(workerId, event);
    }
    switch (type) {
      case "queued": {
        // §8.2 serial repos (issue #16): the connector parked this write worker behind the
        // repo's current one; `started` follows when the slot frees. Not a failure — the
        // Thread stays running-shaped. A reaped worker that re-parks is provably alive:
        // clear the marker like every other resume path.
        sql`
          UPDATE sh_worker SET state = 'queued',
                              lastOutcome = CASE WHEN lastOutcome = 'reaped' THEN NULL ELSE lastOutcome END,
                              lastEventAt = ${ts}, updatedAt = ${now()}
          WHERE workerId = ${workerId}
        `;
        timeline.add(worker.threadId, "note", "排队中：等同一仓库的前一个写任务结束（serial 模式）", {
          workerId,
          seq,
          behind: event.behind ?? null,
        });
        emitWorkerStateEvent(
          worker,
          ts,
          "queued",
          { seq, behind: event.behind ?? null },
          `Worker ${workerId} queued (${worker.agent})`,
        );
        break;
      }
      case "started": {
        // branch COALESCEs: a resumed session's started event carries no branch (the hot
        // prompt path, connector-pi.md §6.2) and must not erase the branch the ledger
        // already holds — it is the relay base for the next leg (issue #8).
        const eventAccount = toPersistedAccount(typeof event.account === "string" ? event.account : null);
        sql`
          UPDATE sh_worker SET state = 'running', sessionId = ${str(event.sessionId)},
                              account = COALESCE(account, ${eventAccount}),
                              branch = COALESCE(${str(event.branch)}, branch),
                              worktreeStatus = CASE WHEN ${str(event.branch)} IS NOT NULL AND worktreeStatus = 'none' THEN 'active' ELSE worktreeStatus END,
                              lastOutcome = CASE WHEN lastOutcome IN ('reaped', 'error:rate_limited') THEN NULL ELSE lastOutcome END,
                              lastEventAt = ${ts}, updatedAt = ${now()}
          WHERE workerId = ${workerId}
        `;
        const refreshedStarted = workers.get(workerId) ?? worker;
        const startedScope = cooldowns.scopeFor({
          agent: refreshedStarted.agent,
          model: refreshedStarted.requestedModel,
          observedModelId: refreshedStarted.lastObservedModel?.id ?? refreshedStarted.launchObservedModel?.id,
          account: refreshedStarted.account,
        });
        cooldowns.started(refreshedStarted.deviceId,startedScope.scopeKey);
        if (refreshedStarted.agent==="pi" && startedScope.provider!=="default")
          cooldowns.started(refreshedStarted.deviceId,"pi:default");
        const startedSlotLabel = refreshedStarted.account
          ? `（${refreshedStarted.agent} @ ${refreshedStarted.account}）`
          : "";
        timeline.add(worker.threadId, "started", `worker 开始运行${startedSlotLabel}${event.branch ? `（分支 ${String(event.branch)}）` : ""}`, {
          workerId,
          seq,
          ...(refreshedStarted.account ? { account: refreshedStarted.account } : {}),
          ...(event.adoption === "row" || event.adoption === "branch_lookup" || event.adoption === "recreated"
            ? { adoption: event.adoption }
            : {}),
        });
        if (event.adoption === "recreated") {
          timeline.add(
            worker.threadId,
            "note",
            `原地接力工作区目录缺失，已从分支 ${str(event.branch) ?? refreshedStarted.branch ?? "unknown"} 重建工作区并接续`,
            {
              workerId,
              seq,
              adoption: "recreated",
              branch: str(event.branch) ?? refreshedStarted.branch ?? null,
            },
          );
        }
        emitWorkerStateEvent(
          worker,
          ts,
          "running",
          {
            seq,
            account: refreshedStarted.account ?? null,
            branch: refreshedStarted.branch ?? null,
            ...(event.adoption === "row" || event.adoption === "branch_lookup" || event.adoption === "recreated"
              ? { adoption: event.adoption }
              : {}),
          },
          `Worker ${workerId} started (${refreshedStarted.agent})`,
        );
        break;
      }
      case "progress": {
        // Coarse progress only updates the worker; it never reaches the timeline (§5.3) —
        // except when it proves a reaped worker is alive (issue #13 review finding 2).
        const lastProgress = JSON.stringify({ phase: event.phase, tool: event.tool ?? null, target: event.target ?? null, turn: event.turn ?? null });
        if (resurrectable) {
          sql`
            UPDATE sh_worker SET state = 'running', lastOutcome = NULL, lastEventAt = ${ts},
                                lastProgress = ${lastProgress}, updatedAt = ${now()}
            WHERE workerId = ${workerId}
          `;
          timeline.add(worker.threadId, "resumed", "重新收到事件，恢复运行（回收后自动纠正）", { workerId, seq, resurrected: true });
          emitWorkerStateEvent(
            worker,
            ts,
            "running",
            { seq, resurrected: true },
            `Worker ${workerId} resumed from lost state`,
          );
          recomputeThreadState(worker.threadId);
        } else {
          sql`
            UPDATE sh_worker SET lastEventAt = ${ts}, lastProgress = ${lastProgress}, updatedAt = ${now()}
            WHERE workerId = ${workerId}
          `;
        }
        updateWorkerTelemetryColumns(sql, workerId, extractWorkerLiveTelemetry(event));
        sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
        return; // no further state change
      }
      case "report": {
        if (resurrectable) {
          // A report from a worker the DO reaped: it is alive (issue #13 review finding 2).
          sql`UPDATE sh_worker SET state = 'running', lastOutcome = NULL, updatedAt = ${now()} WHERE workerId = ${workerId}`;
          timeline.add(worker.threadId, "resumed", "重新收到事件，恢复运行（回收后自动纠正）", { workerId, seq, resurrected: true });
          emitWorkerStateEvent(
            worker,
            ts,
            "running",
            { seq, resurrected: true },
            `Worker ${workerId} resumed on report`,
          );
        }
        const isSibling = worker.workerRelation === "sibling";
        const isParallelLeg = worker.workerRelation === "parallel_leg";
        const status = (event.status === "blocked" || event.status === "needs_decision" ? event.status : "done") as ReportRow["status"];
        const normalizedLabels = normalizeReportLabels(event.labels);
        if (normalizedLabels.dropped.length > 0) {
          sql`
            INSERT INTO sh_channel_log (ts, channel, reason, detail)
            VALUES (${now()}, 'local', 'report_labels_dropped', ${`${workerId}:${seq} dropped=${normalizedLabels.dropped.join(",")}`})
          `;
        }
        const storedLabels = normalizedLabels.labels;
        const parsedGateReceipt = event.gateReceipt ? GateReceiptSchema.safeParse(event.gateReceipt) : null;
        const gateReceipt = parsedGateReceipt?.success ? parsedGateReceipt.data : null;
        const parsedManifest = event.artifactManifest ? ArtifactManifestSchema.safeParse(event.artifactManifest) : null;
        let boundManifest = parsedManifest?.success ? parsedManifest.data : null;
        if (boundManifest) {
          const gitObj = (event.git as { head?: string; commit?: string } | null) ?? null;
          const bound = profilesAndArtifacts.artifacts.bindStagedReportArtifact({
            workerId,
            threadId: worker.threadId,
            status,
            summary: str(event.summary) ?? "",
            headSha: gitObj?.head ?? gitObj?.commit ?? null,
            manifest: boundManifest,
          });
          boundManifest = bound.manifest;
          if (bound.rejected && bound.manifest.rejectedReason) {
            sql`
              INSERT INTO sh_channel_log (ts, channel, reason, detail)
              VALUES (${now()}, 'local', 'html_decision_rejected', ${`${workerId}:${seq} ${bound.manifest.rejectedReason}`})
            `;
          }
          if (bound.artifact) {
            timeline.add(
              worker.threadId,
              "note",
              `已归档 ${bound.artifact.kind} ${bound.artifact.artifactId}（${bound.artifact.byteLength}B，截图 ${bound.manifest.relKeys.length} 张）`,
              { workerId, artifactId: bound.artifact.artifactId, kind: bound.artifact.kind },
            );
          }
        }
        sql`
          INSERT OR IGNORE INTO sh_report (workerId, seq, threadId, status, summary, changes, decisions, leftovers, labels, tests, question, next, git, answer, gateReceiptJson, artifactManifestJson, receivedAt)
          VALUES (${workerId}, ${seq}, ${worker.threadId}, ${status}, ${str(event.summary) ?? ""},
                  ${event.changes ? JSON.stringify(event.changes) : null},
                  ${event.decisions ? JSON.stringify(event.decisions) : null},
                  ${event.leftovers ? JSON.stringify(event.leftovers) : null},
                  ${storedLabels !== undefined ? JSON.stringify(storedLabels) : null},
                  ${event.tests ? JSON.stringify(event.tests) : null},
                  ${str(event.question)}, ${str(event.next)},
                  ${event.git ? JSON.stringify(event.git) : null}, ${str(event.answer)},
                  ${gateReceipt ? JSON.stringify(gateReceipt) : null},
                  ${boundManifest ? JSON.stringify(boundManifest) : null}, ${now()})
        `;
        sql`
          UPDATE sh_worker SET lastOutcome = ${`reported:${status}`}, lastEventAt = ${ts}, updatedAt = ${now()}
          WHERE workerId = ${workerId}
        `;
        const gateReviewRow = qualityGates.getByVerifier(workerId);
        const freshWorker = workers.get(workerId)!;
        const inCancelledFanout = isWorkerInCancelledFanout(worker.threadId, workerId);
        const freshWorkerRecipeSpec =
          freshWorker.recipeSpec ??
          (freshWorker.recipe ? recipes.resolveSpec(freshWorker.recipe, { includeDisabled: true }) : null);
        const holdForGate =
          status === "done" &&
          !isSibling &&
          !inCancelledFanout &&
          gateReviewRow === null &&
          requiresQualityGateHold(freshWorker, gateReceipt, freshWorkerRecipeSpec);
        if (!inCancelledFanout) {
          if (!isSibling && !holdForGate) {
            sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
          } else if (isSibling && status !== "done" && gateReviewRow === null) {
            sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
          }
        }
        const labelSuffix = storedLabels && storedLabels.length > 0 ? `\n标签：${storedLabels.join(", ")}` : "";
        timeline.add(
          worker.threadId,
          "report",
          `${isSibling ? "只读探针汇报" : "汇报"}（${status}）：${str(event.summary) ?? ""}${labelSuffix}`,
          {
            workerId,
            seq,
            ...(isSibling ? { workerRelation: "sibling" } : {}),
            ...(storedLabels && storedLabels.length > 0 ? { labels: storedLabels } : {}),
            ...(gateReceipt ? { gatePassed: gateReceipt.passed } : {}),
          },
        );
        let relayDone = false;
        if (status === "done") {
          const capturedBp = isSibling && committeesAndAdvisor.committees.activeForWorker(workerId)?.phase
            ? null : profilesAndArtifacts.artifacts.captureBlueprintFromReport({
            worker: freshWorker,
            status,
            summary: str(event.summary) ?? "",
            answer: str(event.answer),
            decisions: Array.isArray(event.decisions) ? (event.decisions as string[]) : null,
            changes: Array.isArray(event.changes) ? (event.changes as string[]) : null,
            git: (event.git as { commit?: string } | null) ?? null,
          });
          if (capturedBp) {
            timeline.add(
              worker.threadId,
              "note",
              `已归档云端蓝图 ${capturedBp.artifactId}（${capturedBp.byteLength}B）`,
              { workerId, artifactId: capturedBp.artifactId },
            );
          }
          if (holdForGate) {
            sql`
              UPDATE sh_worker SET gateStatus = 'pending_review', updatedAt = ${now()}
              WHERE workerId = ${workerId}
            `;
            timeline.add(
              worker.threadId,
              "note",
              `汇报已进入质量门禁待审状态（pending_review），保留温备会话等待独立裁决`,
              { workerId, seq, gateReceiptPassed: gateReceipt?.passed ?? null },
            );
            emitWorkerStateEvent(
              resurrectable ? { ...worker, state: "running" } : worker,
              ts,
              freshWorker.state,
              { seq, gateStatus: "pending_review", lastOutcome: `reported:${status}` },
              `Worker ${workerId} entered gate pending_review`,
            );
            sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
            recomputeThreadState(worker.threadId);
            return { kind: "gated_builder_done", seq };
          }
          // ADR-0008 Decision 8 & Stage 4: `sibling` probes and `parallel_leg` workers
          // converge through their barriers rather than spamming standalone done cards.
          if (!isSibling && !isParallelLeg) {
            if (freshWorker.gateStatus !== "none") {
              sql`UPDATE sh_worker SET gateStatus = 'passed', updatedAt = ${now()} WHERE workerId = ${workerId}`;
            }
            notifications.queue(`report:${workerId}:${seq}`, "done_report", worker.threadId, workerId);
            if (freshWorker.mode === "write" && !freshWorker.legRole && gateReviewRow === null) {
              deps.satisfyReportDoneDeps?.(worker.threadId, `report:${workerId}:${seq}`, ts);
            }
            relayDone = true;
          } else if (isParallelLeg && freshWorker.gateStatus !== "none") {
            sql`UPDATE sh_worker SET gateStatus = 'passed', updatedAt = ${now()} WHERE workerId = ${workerId}`;
          }
        } else {
          if (freshWorker.gateStatus === "pending_review" || freshWorker.gateStatus === "repairing") {
            sql`UPDATE sh_worker SET gateStatus = 'none', updatedAt = ${now()} WHERE workerId = ${workerId}`;
          }
          if (gateReviewRow === null && !inCancelledFanout) {
            const decisionOptions =
              status === "needs_decision" &&
              boundManifest?.kind === "html_decision" &&
              !boundManifest.rejectedReason &&
              Array.isArray(boundManifest.decisionOptions) &&
              boundManifest.decisionOptions.length >= 2
                ? boundManifest.decisionOptions.map((o) => o.label)
                : undefined;
            questions.insert({
              qid: `q_${workerId}_${seq}`, threadId: worker.threadId, workerId,
              text: str(event.question) ?? str(event.summary) ?? '', kind: 'report',
              ...(decisionOptions ? { options: decisionOptions } : {}),
              fallbackDueAt: now() + QUESTION_WINDOW_MS,
            });
          }
        }
        const advisorMeta = status === "done" ? committeesAndAdvisor.advisorProposalForSpawnedWorker(workerId) : null;
        const inActiveCommittee = committeesAndAdvisor.committees.activeForWorker(workerId) !== null;
        const inActiveParallelGroup = parallelGroups.findActiveByWorker(workerId) !== null;
        if (
          !advisorMeta &&
          !gateReviewRow &&
          !inCancelledFanout &&
          !(status === "done" && inActiveCommittee) &&
          !(status === "done" && inActiveParallelGroup)
        ) {
          // §5.3: report events wake the steward for bookkeeping (summary, notes). Committee
          // members suppress individual wakes until the barrier settles; advisor consults and
          // gate verifiers are adjudicated deterministically.
          const currentThreadRow = threads.get(worker.threadId);
          const nextReportAutoHops = (currentThreadRow?.autoHops ?? 0) + 1;
          wakes.queue(
            "event",
            `report:${workerId}:${seq}`,
            eventWakeText({
              thread: currentThreadRow,
              worker: workers.get(workerId)!,
              machine: machines.get(worker.deviceId),
              report: {
                status,
                summary: str(event.summary) ?? "",
                changes: Array.isArray(event.changes) ? (event.changes as string[]) : null,
                decisions: Array.isArray(event.decisions) ? (event.decisions as string[]) : null,
                leftovers: Array.isArray(event.leftovers) ? (event.leftovers as string[]) : null,
                labels: storedLabels ?? null,
                tests: (event.tests as ReportRow["tests"]) ?? null,
                question: str(event.question),
                answer: str(event.answer),
                git: (event.git as ReportRow["git"]) ?? null,
                ...(boundManifest ? { artifactManifest: boundManifest } : {}),
              },
              notified: status === "done" && !isSibling,
              ...(status === "done" && !isSibling && threads.summaryStatus(worker.threadId).rewriteDue ? { summaryRewriteDue: true } : {}),
              ...(status !== "done" ? { questionId: `q_${workerId}_${seq}` } : {}),
            }),
            { priority: status === "done" ? "normal" : "high", autoHops: nextReportAutoHops, threadId: worker.threadId },
          );
        }
        if (advisorMeta) {
          sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
          recomputeThreadState(worker.threadId);
          return "advisor_done";
        }
        if (relayDone) {
          sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
          recomputeThreadState(worker.threadId);
          return "relay_done";
        }
        break;
      }
      case "settled": {
        const outcome = String(event.outcome ?? "");
        const errorClass = event.errorClass ? String(event.errorClass) : null;
        const nowMs = now();
        let parkedRateLimitInfo:
          | {
              workerId: string;
              deviceId: string;
              limitedUntil: number;
              scopeKey: string;
              scopeLabel: string;
              bare429: boolean;
              reason: string | null;
            }
          | null = null;
        const validCooldownUntil = resolveValidRateLimitUntil(event, outcome, errorClass, nowMs);
        if (outcome === "reported" || outcome === "aborted") {
          if (outcome === "reported") {
            const repScope = cooldowns.scopeFor({
              agent: worker.agent,
              model: worker.requestedModel,
              observedModelId: worker.lastObservedModel?.id ?? worker.launchObservedModel?.id,
              account: worker.account,
            });
            if (worker.lastOutcome?.startsWith("reported:")) cooldowns.reported(worker.deviceId, repScope.scopeKey, workerId);
          }
          const nextOutcome = worker.lastOutcome ?? `settled:${outcome}`;
          sql`
            UPDATE sh_worker SET state = 'idle', lastOutcome = ${nextOutcome}, lastEventAt = ${ts}, updatedAt = ${nowMs}
            WHERE workerId = ${workerId}
          `;
          timeline.add(worker.threadId, "settled", outcome === "aborted" ? "运行被中断" : "运行结束", { workerId, seq });
          emitWorkerStateEvent(
            worker,
            ts,
            "idle",
            { seq, outcome, lastOutcome: nextOutcome },
            `Worker ${workerId} settled (${outcome})`,
          );
        } else if (outcome === "error" && errorClass === "transient") {
          // The connector auto-resumes (connector-pi §9.2): the run is still in flight from
          // the Thread's point of view — state stays, nothing is sent.
          timeline.add(worker.threadId, "settled", "瞬时错误，连接器将自动重试", { workerId, seq, errorClass });
        } else if (validCooldownUntil !== null) {
          const { scope, bare429, row: cdRow, shouldNotify } = recordWorkerRateLimitCooldown(
            worker,
            event,
            validCooldownUntil,
            workerId,
          );
          sql`
            UPDATE sh_worker SET state = 'idle', lastOutcome = 'error:rate_limited', lastEventAt = ${ts}, updatedAt = ${nowMs}
            WHERE workerId = ${workerId}
          `;
          emitWorkerStateEvent(
            worker,
            ts,
            "idle",
            { seq, outcome, errorClass: "rate_limited", lastOutcome: "error:rate_limited", limitedUntil: cdRow.limitedUntil, scopeKey: scope.scopeKey },
            `Worker ${workerId} parked on rate limit (${scope.label})`,
          );
          const machine = machines.get(worker.deviceId);
          const bucket = Math.floor(cdRow.limitedUntil / 60_000);
          if (shouldNotify) {
            const activeKeys = new Set(cooldowns.listActive(worker.deviceId, nowMs).map((c) => c.scopeKey));
            const alt = cooldowns.alternativesFor(worker.deviceId, scope.scopeKey, nowMs, { machine, activeKeys });
            const altSlots = cooldowns.alternateSlotsFor(worker.deviceId, worker.agent, worker.account, nowMs, {
              machine,
              activeKeys,
            });
            const resetIso = new Date(cdRow.limitedUntil).toISOString();
            const altHint = alt.length > 0 ? `；也可直接切到同机未限流的 ${alt.join("、")} 继续` : "";
            const noteText = `${scope.label} 额度已达窗口上限，原会话已挂起保留，将于 ${resetIso} 到期后自动恢复${altHint}`;
            timeline.add(worker.threadId, "note", noteText, {
              workerId,
              seq,
              errorClass: "rate_limited",
              scopeKey: scope.scopeKey,
              ...(worker.account ? { account: worker.account } : {}),
              limitedUntil: cdRow.limitedUntil,
              alternatives: alt,
              ...(altSlots.length > 0 ? { alternateSlots: altSlots } : {}),
            });
            sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
            notifications.queue(
              `cooldown:${worker.deviceId}:${scope.scopeKey}:${bucket}`,
              "quota_hold",
              worker.threadId,
              workerId,
              null,
              JSON.stringify({
                scopeLabel: scope.label,
                ...(worker.account ? { account: worker.account } : {}),
                limitedUntil: cdRow.limitedUntil,
                resetIso,
                alternatives: alt,
                ...(altSlots.length > 0 ? { alternateSlots: altSlots } : {}),
                detail: str(event.errorMessage) ?? "",
              }),
            );
          }
          const machineName = machine?.name ?? worker.deviceId;
          wakes.queue(
            "followup",
            `cooldown_due:${worker.deviceId}:${scope.scopeKey}:${bucket}`,
            `【额度冷却恢复】机器 ${machineName} 上的 ${scope.label} 冷却窗口已到期，挂起会话：${cdRow.parkedWorkerIds.join(", ")}`,
            {
              operationId: `cooldown:${worker.deviceId}:${scope.scopeKey}:${bucket}`,
              dueAt: cdRow.limitedUntil,
              priority: "normal",
            },
          );
          parkedRateLimitInfo = {
            bare429, workerId,
            deviceId: worker.deviceId,
            limitedUntil: bare429 ? cdRow.limitedUntil : validCooldownUntil,
            scopeKey: scope.scopeKey,
            scopeLabel: scope.label,
            reason: str(event.errorMessage) ?? str(event.lastText),
          };
        } else if (
          event.code === "handoff_source_missing" &&
          (worker.state === "starting" || worker.state === "queued")
        ) {
          // CS-2: queued serial handoff failed with `handoff_source_missing`; route silently to
          // `onHandoffSourceMissing` without breaking the worker or opening an owner question.
          sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
          return "handoff_source_missing";
        } else {
          const effectiveErrorClass = errorClass === "rate_limited" ? "unknown" : errorClass;
          const isAccountMissing = event.code === "account_missing";
          const text = isAccountMissing
            ? `会话绑定的本地账号槽位（${worker.agent} @ ${worker.account ?? "default"}）缺失或已停用，已拒绝回落至 default：${str(event.errorMessage) ?? str(event.lastText) ?? "account_missing"}`
            : settledQuestionText(outcome, effectiveErrorClass, event, {
                requestedModel: worker.requestedModel,
                modelSource: worker.modelSource,
              });
          const qid = `q_${workerId}_${seq}`;
          const unreported = outcome === 'unreported';
          const settledInCancelledFanout = isWorkerInCancelledFanout(worker.threadId, workerId);
          const nextState = unreported || effectiveErrorClass === "context" ? "idle" : "broken";
          const nextOutcome = isAccountMissing
            ? "account_missing"
            : unreported
              ? "unreported"
              : `error:${effectiveErrorClass ?? outcome}`;
          sql`
            UPDATE sh_worker SET state = ${nextState},
              lastOutcome = ${nextOutcome}, lastEventAt = ${ts}, updatedAt = ${nowMs}
            WHERE workerId = ${workerId}
          `;
          emitWorkerStateEvent(
            worker,
            ts,
            nextState,
            { seq, outcome, errorClass: effectiveErrorClass, lastOutcome: nextOutcome },
            `Worker ${workerId} settled to ${nextState} (${nextOutcome})`,
          );
          if (!settledInCancelledFanout) {
            questions.insert({ qid, threadId: worker.threadId, workerId, text, kind: unreported ? 'unreported' : 'failure' });
            sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
            timeline.add(worker.threadId, "question", text, { workerId, seq, errorClass: effectiveErrorClass });
            if (!unreported) notifications.queue(`settled:${workerId}:${seq}`, "failure_push", worker.threadId, workerId, qid);
            // §5.3: failure-class settles wake the steward (it may classify, note, or add
            // context on top of the deterministic push the user already received).
            const settledThreadRow = threads.get(worker.threadId);
            wakes.queue(
              "event",
              `settled:${workerId}:${seq}`,
              eventWakeText({
                thread: settledThreadRow,
                worker: workers.get(workerId)!,
                machine: machines.get(worker.deviceId),
                report: null,
                settled: { outcome, errorClass: effectiveErrorClass, text },
                notified: !unreported,
                questionId: qid,
              }),
              { priority: "high", autoHops: (settledThreadRow?.autoHops ?? 0) + 1, threadId: worker.threadId },
            );
          } else {
            timeline.add(worker.threadId, "settled", `已取消扇出成员结束（${outcome}）`, { workerId, seq, cancelledFanout: true });
          }
        }
        if (event.usage) {
          sql`UPDATE sh_worker SET lastProgress = ${JSON.stringify({ usage: event.usage })} WHERE workerId = ${workerId}`;
        }
        telemetry.recordWorkerSettled({
          workerId,
          seq,
          at: ts,
          threadId: worker.threadId,
          deviceId: worker.deviceId,
          repoId: worker.repoId,
          agent: worker.agent,
          outcome,
          event,
        });
        const readyCommittee = committeesAndAdvisor.committees.onMemberSettled(workerId, event.councilReceipt);
        if (readyCommittee) {
          const cmtThread = threads.get(readyCommittee.threadId);
          wakes.queue(
            "event",
            `committee:${readyCommittee.committeeId}`,
            readyCommittee.wakeText,
            { priority: "normal", autoHops: (cmtThread?.autoHops ?? 0) + 1, threadId: readyCommittee.threadId },
          );
          timeline.add(
            readyCommittee.threadId,
            "note",
            `会诊委员会 ${readyCommittee.committeeId} 全部成员已完结，已汇总结果唤醒 Steward`,
            { committeeId: readyCommittee.committeeId },
          );
        }
        if (qualityGates.getByVerifier(workerId)?.status === "running") {
          sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
          recomputeThreadState(worker.threadId);
          return "gate_verifier_settled";
        }
        if (parkedRateLimitInfo) {
          sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
          recomputeThreadState(worker.threadId);
          return { kind: "rate_limit_parked", info: parkedRateLimitInfo };
        }
        break;
      }
      case "broken": {
        sql`UPDATE sh_worker SET state = 'broken', lastOutcome = 'broken', lastEventAt = ${ts}, updatedAt = ${now()} WHERE workerId = ${workerId}`;
        emitWorkerStateEvent(
          worker,
          ts,
          "broken",
          { seq, lastOutcome: "broken", reason: str(event.reason) },
          `Worker ${workerId} marked broken`,
        );
        if (qualityGates.getByVerifier(workerId)?.status === "running") {
          sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
          recomputeThreadState(worker.threadId);
          return "gate_verifier_settled";
        }
        if (!isWorkerInCancelledFanout(worker.threadId, workerId)) {
          recordBrokenQuestion(worker, `q_${workerId}_${seq}`, str(event.reason) ?? '自动恢复未成功，需要你决定下一步。');
        }
        const readyCommittee = committeesAndAdvisor.committees.onMemberSettled(workerId, event.councilReceipt);
        if (readyCommittee) {
          const cmtThread = threads.get(readyCommittee.threadId);
          wakes.queue(
            "event",
            `committee:${readyCommittee.committeeId}`,
            readyCommittee.wakeText,
            { priority: "normal", autoHops: (cmtThread?.autoHops ?? 0) + 1, threadId: readyCommittee.threadId },
          );
        }
        break;
      }
      case "lost":
      case "resumed": {
        // lost: not failed — the steward waits (spec §9). resumed: back to running (and a
        // resumed worker is by definition no longer reaped).
        const nextState = type === "lost" ? "lost" : "running";
        sql`
          UPDATE sh_worker SET state = ${nextState},
                              lastOutcome = CASE WHEN lastOutcome = 'reaped' THEN NULL ELSE lastOutcome END,
                              lastEventAt = ${ts}, updatedAt = ${now()}
          WHERE workerId = ${workerId}
        `;
        timeline.add(worker.threadId, type, lostResumedText(type, event), { workerId, seq });
        emitWorkerStateEvent(
          worker,
          ts,
          nextState,
          { seq },
          `Worker ${workerId} ${type}`,
        );
        break;
      }
      case "queue_returned": {
        // §6.2: texts `clear_queue` handed back at interrupt time — they never reached the
        // worker. Recorded on the timeline, and the steward is woken to decide their fate
        // (resend with authorization, tell the user, or drop).
        const texts = (Array.isArray(event.texts) ? event.texts : []).map((t) => String(t).slice(0, 200));
        timeline.add(worker.threadId, "note", `中断时取回 ${texts.length} 条未送达消息：${texts.join("；") || "（空）"}`, {
          workerId,
          seq,
          texts,
        });
        if (texts.length > 0) {
          wakes.queue(
            "event",
            `queue_returned:${workerId}:${seq}`,
            queueReturnedWakeText({
              thread: threads.get(worker.threadId),
              worker: workers.get(workerId)!,
              machine: machines.get(worker.deviceId),
              texts,
            }),
            { threadId: worker.threadId },
          );
        }
        break;
      }
      case "external_activity": {
        // §10: the connector compared the session tail against lastKnownEntryId before a
        // relaunch and found entries it did not write — the owner used the session at the
        // keyboard. Deterministic timeline note (counts, window, coarse summary); the steward
        // is woken at low priority to fold the summary into the Thread (steward.md §5.3),
        // merging over the §5.4 10-minute window.
        const count = Number(event.entries ?? 0);
        const changedFiles = (Array.isArray(event.changedFiles) ? event.changedFiles : []).map((f) => String(f));
        const summary = str(event.summary) ?? "";
        const window = [str(event.firstAt), str(event.lastAt)].filter((v) => v !== null).join(" ~ ");
        timeline.add(
          worker.threadId,
          "note",
          `会话在机器上被直接使用过：新增 ${count} 条记录${window ? `（${window}）` : ""}${changedFiles.length ? `，改动文件：${changedFiles.join("、")}` : ""}${summary ? `。${summary}` : ""}`,
          { workerId, seq, entries: count, firstAt: event.firstAt ?? null, lastAt: event.lastAt ?? null, changedFiles },
        );
        wakes.queue(
          "event",
          `external_activity:${workerId}:${seq}`,
          externalActivityWakeText({
            thread: threads.get(worker.threadId),
            worker: workers.get(workerId)!,
            machine: machines.get(worker.deviceId),
            count,
            window: window || null,
            changedFiles,
            summary,
          }),
          { priority: "low", mergeMs: EXTERNAL_ACTIVITY_MERGE_MS, autoHops: (threads.get(worker.threadId)?.autoHops ?? 0) + 1, threadId: worker.threadId },
        );
        break;
      }
      case "pr_created": {
        // The consent gate's async answer (issue #21 AC2): the connector pushed the branch
        // and gh opened the PR. Deterministic card, no wake — there is nothing for the model
        // to decide; the URL is recorded on the consent row so a repeated [同意] answers
        // honestly instead of opening a second PR.
        const url = str(event.url) ?? "";
        const branch = str(event.branch);
        const consentRow = (str(event.cmdId) ? prConsent.byCmd(str(event.cmdId)!) : null) ?? prConsent.latestForWorker(workerId);
        // Review finding 4: the cmd_result(ok) backstop may have settled this URL already
        // (the event was lost once and replayed, or the two simply raced) — one card per PR.
        if (consentRow && url !== "" && consentRow.url === url) break;
        if (consentRow) prConsent.settleUrl(consentRow.workerId, consentRow.seq, url);
        timeline.add(
          worker.threadId,
          "note",
          `PR 已创建${url ? `：${url}` : ""}${branch ? `（分支 ${branch}）` : ""}`,
          { workerId, seq, url },
        );
        sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
        notifications.queue(
          `pr_created:${workerId}:${seq}`,
          "pr_created",
          worker.threadId,
          workerId,
          null,
          JSON.stringify({ url, branch: branch ?? "" }),
        );
        break;
      }
      case "pr_failed": {
        // The failure half (issue #21 AC4): the classified stage rides the payload so the
        // card can tell the owner what to fix on the machine. prConsent.fail owns the
        // timeline/unread/notify — it is shared with the failed-command path and dedupes
        // between the two.
        prConsent.fail({
          workerId,
          cmdId: str(event.cmdId) || null,
          stage: str(event.stage) ?? "unknown",
          message: str(event.message) ?? "",
        });
        break;
      }
      case "proposal": {
        if (resurrectable) {
          sql`UPDATE sh_worker SET state = 'running', lastOutcome = NULL, updatedAt = ${now()} WHERE workerId = ${workerId}`;
          timeline.add(worker.threadId, "resumed", "重新收到事件，恢复运行（回收后自动纠正）", { workerId, seq, resurrected: true });
          emitWorkerStateEvent(worker, ts, "running", { seq, resurrected: true }, `Worker ${workerId} resumed after reap`);
        }
        sql`UPDATE sh_worker SET lastEventAt = ${ts}, updatedAt = ${now()} WHERE workerId = ${workerId}`;
        const parsedProposal = ProposalEventSchema.safeParse(event);
        if (!parsedProposal.success) {
          sql`
            INSERT INTO sh_channel_log (ts, channel, reason, detail)
            VALUES (${now()}, 'local', 'invalid_proposal_event', ${`${workerId}:${seq}`})
          `;
          break;
        }
        const p = parsedProposal.data;
        const dedupeKey = `${workerId}:${p.proposalKey}`;
        if (proposals.byDedupeKey(dedupeKey) !== null) {
          // Replay or duplicate proposalKey from the same worker: idempotent no-op.
          break;
        }
        if (p.kind === "advisor_consult") {
          committeesAndAdvisor.adjudicateAdvisorConsult({
            workerId,
            seq,
            proposalKey: p.proposalKey,
            dedupeKey,
            question: p.question,
            triedAndRuledOut: p.triedAndRuledOut,
            relevantFiles: p.relevantFiles,
          });
          break;
        }
        const safePrompt = escapeMarkers(p.prompt);
        const safeReason = escapeMarkers(p.reason);
        const safeTarget = escapeMarkers(p.targetRepoRef);
        const tsNow = now();
        const existingWorkerProposalCount =
          sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_proposal WHERE workerId = ${workerId}`[0]!.n;
        const recordRejected = (
          rejectCode: ProposalRejectCode,
          noteText: string,
          targetDeviceId: string | null = null,
          targetRepoId: string | null = null,
        ): void => {
          if (existingWorkerProposalCount >= 20) {
            sql`
              INSERT INTO sh_channel_log (ts, channel, reason, detail)
              VALUES (${tsNow}, 'local', 'proposal_spam_dropped', ${`${workerId}:${seq} code=${rejectCode}`})
            `;
            return;
          }
          const proposalId = `prop_${ulid()}`;
          sql`
            INSERT INTO sh_proposal (
              id, workerId, seq, threadId, kind, proposalKey, dedupeKey, targetRepoRef,
              targetRepoId, targetDeviceId, selectedAgent, prompt, reason, status, rejectCode,
              spawnedWorkerId, cmdId, createdAt, expiresAt, decidedBy, decidedAt
            )
            VALUES (
              ${proposalId}, ${workerId}, ${seq}, ${worker.threadId}, ${p.kind}, ${p.proposalKey}, ${dedupeKey}, ${safeTarget},
              ${targetRepoId}, ${targetDeviceId}, NULL, ${safePrompt}, ${safeReason}, 'rejected', ${rejectCode},
              NULL, NULL, ${tsNow}, NULL, 'steward_core', ${tsNow}
            )
          `;
          timeline.add(worker.threadId, "note", noteText, {
            workerId,
            seq,
            proposalId,
            proposalKey: p.proposalKey,
            rejectCode,
          });
        };

        if ((worker.proposalDepth ?? 0) >= MAX_PROPOSAL_DEPTH || worker.workerRelation === "sibling") {
          recordRejected("depth_exceeded", `拒绝只读探针提案（depth_exceeded）：子探针不可级联发起提案（${safeTarget}）`);
          break;
        }
        const activeThreadSiblings = workers.activeAdvisorSiblings(worker.threadId);
        const pendingThreadProposals = sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM sh_proposal
          WHERE threadId = ${worker.threadId} AND status = 'pending_owner' AND expiresAt > ${tsNow}
        `[0]!.n;
        if (
          existingWorkerProposalCount >= MAX_PROPOSALS_PER_WORKER ||
          activeThreadSiblings + pendingThreadProposals >= MAX_IN_FLIGHT_SIBLINGS_PER_THREAD
        ) {
          recordRejected("quota_exceeded", `拒绝只读探针提案（quota_exceeded）：超出配额上限（${safeTarget}）`);
          break;
        }
        const matches = repos.machinesHaving(p.targetRepoRef);
        if (matches.length === 0) {
          recordRejected("repo_not_found", `拒绝只读探针提案（repo_not_found）：未找到已登记仓库「${safeTarget}」`);
          break;
        }
        const sameMachineRepo = matches.find((m) => m.deviceId === worker.deviceId);
        const sameMachineDraining = sameMachineRepo ? Boolean(isDeviceDraining?.(worker.deviceId)) : false;
        if (!sameMachineRepo || sameMachineDraining) {
          // ADR-0008 Stage 4 (v2) + ADR-0021: cross-machine `readonly_probe` NEVER auto-approves;
          // verify an online non-draining remote machine with a `readonly: true` agent exists, then
          // enter `pending_owner` and deliver a bound owner confirmation card to Needs you.
          const remoteMatches = matches.filter((m) => m.deviceId !== worker.deviceId);
          const remoteOnlineAll = remoteMatches
            .map((rm) => ({ repo: rm, machine: machines.get(rm.deviceId) }))
            .filter((c): c is { repo: (typeof remoteMatches)[number]; machine: MachineRow } =>
              c.machine !== null && c.machine.online,
            );
          const onlineCandidates = remoteOnlineAll.filter((c) => !isDeviceDraining?.(c.machine.deviceId));
          if (onlineCandidates.length === 0) {
            if (sameMachineDraining || remoteOnlineAll.length > 0) {
              const targetRef = sameMachineRepo ?? remoteOnlineAll[0]!.repo;
              recordRejected(
                "machine_draining",
                `拒绝只读探针提案（machine_draining）：目标仓库「${safeTarget}」所在在线机器正在排水维护中`,
                targetRef.deviceId,
                targetRef.repoId,
              );
            } else {
              recordRejected(
                "machine_offline",
                `拒绝跨机只读探针提案（machine_offline）：目标仓库「${safeTarget}」所在远端机器不在线`,
                remoteMatches[0]!.deviceId,
                remoteMatches[0]!.repoId,
              );
            }
            break;
          }
          const readonlyCandidates = onlineCandidates
            .map((c) => ({
              ...c,
              agent: selectReadonlyAgent(c.machine, worker.agent),
              freeSlots: Math.max(0, c.machine.maxWorkers - machines.runningCount(c.machine.deviceId)),
            }))
            .filter((c): c is typeof c & { agent: string } => c.agent !== null);
          if (readonlyCandidates.length === 0) {
            recordRejected(
              "no_readonly_agent",
              `拒绝跨机只读探针提案（no_readonly_agent）：远端在线机器上没有支持严格只读模式的代理（${safeTarget}）`,
              onlineCandidates[0]!.repo.deviceId,
              onlineCandidates[0]!.repo.repoId,
            );
            break;
          }
          const thread = threads.get(worker.threadId);
          if (!thread || thread.archived) {
            recordRejected(
              "thread_archived",
              `拒绝跨机只读探针提案（thread_archived）：所属 Thread 已归档`,
              readonlyCandidates[0]!.repo.deviceId,
              readonlyCandidates[0]!.repo.repoId,
            );
            break;
          }
          const pendingGlobalOwner = sql<{ n: number }>`
            SELECT COUNT(*) AS n FROM sh_proposal WHERE status = 'pending_owner' AND expiresAt > ${tsNow}
          `[0]!.n;
          if (pendingGlobalOwner >= MAX_PENDING_OWNER_PROPOSALS) {
            recordRejected(
              "quota_exceeded",
              `拒绝跨机只读探针提案（quota_exceeded）：待确认跨机探针已达全局上限（${safeTarget}）`,
              readonlyCandidates[0]!.repo.deviceId,
              readonlyCandidates[0]!.repo.repoId,
            );
            break;
          }
          readonlyCandidates.sort(
            (a, b) =>
              b.freeSlots - a.freeSlots ||
              a.repo.deviceId.localeCompare(b.repo.deviceId) ||
              a.repo.repoId.localeCompare(b.repo.repoId),
          );
          const chosen = readonlyCandidates[0]!;
          const proposalId = `prop_${ulid()}`;
          const expiresAt = tsNow + PROPOSAL_CONFIRM_TTL_MS;
          sql`
            INSERT INTO sh_proposal (
              id, workerId, seq, threadId, kind, proposalKey, dedupeKey, targetRepoRef,
              targetRepoId, targetDeviceId, selectedAgent, prompt, reason, status, rejectCode,
              spawnedWorkerId, cmdId, createdAt, expiresAt, decidedBy, decidedAt
            )
            VALUES (
              ${proposalId}, ${workerId}, ${seq}, ${worker.threadId}, ${p.kind}, ${p.proposalKey}, ${dedupeKey}, ${safeTarget},
              ${chosen.repo.repoId}, ${chosen.repo.deviceId}, ${chosen.agent}, ${safePrompt}, ${safeReason}, 'pending_owner', NULL,
              NULL, NULL, ${tsNow}, ${expiresAt}, NULL, NULL
            )
          `;
          questions.insert({
            qid: proposalId,
            threadId: null,
            workerId: null,
            text: `确认在 ${chosen.machine.name} 启动只读探针查看 ${escapeMarkers(chosen.repo.repoName)}？原因：${safeReason}`,
            options: ["批准只读探针", "暂不探测"],
          });
          notifications.queue(`proposal:${proposalId}`, "proposal_confirm", worker.threadId, workerId, proposalId);
          sql`UPDATE sh_thread SET unread = 1 WHERE threadId = ${worker.threadId}`;
          timeline.add(
            worker.threadId,
            "question",
            `等待确认跨机只读探针（${chosen.agent}@${chosen.machine.name}，仓库 ${escapeMarkers(chosen.repo.repoName)}）：${safeReason}`,
            {
              workerId,
              seq,
              proposalId,
              proposalKey: p.proposalKey,
              targetDeviceId: chosen.repo.deviceId,
              targetRepoId: chosen.repo.repoId,
            },
          );
          break;
        }
        const activeGlobalAutoSiblings = sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM sh_worker w
          JOIN sh_proposal pr ON pr.spawnedWorkerId = w.workerId
          WHERE w.workerRelation = 'sibling'
            AND w.state IN ('queued', 'starting', 'running', 'recovering')
            AND pr.decidedBy = 'auto_same_machine'
        `[0]!.n;
        if (activeGlobalAutoSiblings >= MAX_GLOBAL_AUTO_SIBLINGS) {
          recordRejected("quota_exceeded", `拒绝只读探针提案（quota_exceeded）：超出配额上限（${safeTarget}）`);
          break;
        }
        const machine = machines.get(worker.deviceId);
        if (!machine || !machine.online) {
          recordRejected(
            "machine_offline",
            `拒绝只读探针提案（machine_offline）：同机不在线，无法启动只读探针（${safeTarget}）`,
            worker.deviceId,
            sameMachineRepo.repoId,
          );
          break;
        }
        const selectedAgent = selectReadonlyAgent(machine, worker.agent);
        if (!selectedAgent) {
          recordRejected(
            "no_readonly_agent",
            `拒绝只读探针提案（no_readonly_agent）：机器 ${machine.name} 上没有支持严格只读模式的代理`,
            worker.deviceId,
            sameMachineRepo.repoId,
          );
          break;
        }

        const proposalId = `prop_${ulid()}`;
        const spawnedWorkerId = `w_${ulid()}`;
        const cmdId = `proposal:${proposalId}`;
        workers.register({
          workerId: spawnedWorkerId,
          threadId: worker.threadId,
          deviceId: worker.deviceId,
          repoId: sameMachineRepo.repoId,
          agent: selectedAgent,
          mode: "readonly",
          cmdId,
          parentWorker: worker.workerId,
          workerRelation: "sibling",
          proposalDepth: (worker.proposalDepth ?? 0) + 1,
        });
        sql`
          INSERT INTO sh_proposal (
            id, workerId, seq, threadId, kind, proposalKey, dedupeKey, targetRepoRef,
            targetRepoId, targetDeviceId, selectedAgent, prompt, reason, status, rejectCode,
            spawnedWorkerId, cmdId, createdAt, expiresAt, decidedBy, decidedAt
          )
          VALUES (
            ${proposalId}, ${workerId}, ${seq}, ${worker.threadId}, ${p.kind}, ${p.proposalKey}, ${dedupeKey}, ${safeTarget},
            ${sameMachineRepo.repoId}, ${worker.deviceId}, ${selectedAgent}, ${safePrompt}, ${safeReason}, 'auto_approved', NULL,
            ${spawnedWorkerId}, ${cmdId}, ${tsNow}, NULL, 'auto_same_machine', ${tsNow}
          )
        `;
        timeline.add(
          worker.threadId,
          "dispatch",
          `自动批准同机只读探针 ${spawnedWorkerId}（${selectedAgent}@${machine.name}，仓库 ${escapeMarkers(sameMachineRepo.repoName)}）：${safeReason}`,
          {
            workerId: spawnedWorkerId,
            parentWorker: worker.workerId,
            proposalId,
            proposalKey: p.proposalKey,
            cmdId,
            repoId: sameMachineRepo.repoId,
            workerRelation: "sibling",
          },
        );
        break;
      }
      default:
        // process_exit and future event types carry no ledger semantics yet.
        break;
    }

    sql`UPDATE worker_ack SET processedUpTo = ${seq} WHERE workerId = ${workerId}`;
    recomputeThreadState(worker.threadId);
  }

  return { applyPendingEvents };
}
