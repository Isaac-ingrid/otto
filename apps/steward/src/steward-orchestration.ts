// Orchestration watchdog sweep (Feature F1 / F3-F5): recovers committees, quality gates,
// and parallel groups whose barrier signals were lost across failures or DO restarts.
import type { Dispatcher } from "./dispatch.ts";
import type { Ledger, LedgerSql } from "./ledger.ts";
import { isPremergeInFlight } from "./parallel-groups.ts";
import { isGateHoldingParallelBarrier } from "./quality-gates.ts";

export interface OrchestrationSweepDeps {
  sql: LedgerSql;
  ledger: Ledger;
  dispatcher: Dispatcher;
  isDeviceDraining?: (deviceId: string) => boolean;
  orchestrationStuckMs: () => number;
  drainWakes: () => Promise<void>;
  onError?: (scope: string, err: unknown) => void;
}

export async function runSweepOrchestration(
  deps: OrchestrationSweepDeps,
  now = Date.now(),
): Promise<{ committees: number; gates: number; parallelGroups: number }> {
  let committeesAdvanced = 0;
  let gatesAdvanced = 0;
  let parallelGroupsAdvanced = 0;
  const isTerminal = (state: string | null | undefined): boolean =>
    state === "idle" || state === "broken" || state === "lost";
  const warmGraceMs = Math.min(deps.orchestrationStuckMs(), 60_000);

  // 1. Committees: settle whenever all members are terminal (idle/broken/lost).
  for (const cmt of deps.ledger.committees.listRunning()) {
    try {
      if (cmt.phase) {
        const { council, get } = deps.ledger.committees;
        for (const seat of council.seats(cmt.committeeId)) {
          if (seat.status !== "pending") continue;
          const worker = deps.ledger.workers.get(seat.workerId);
          const timeout = !isTerminal(worker?.state) && now - (worker?.createdAt ?? cmt.createdAt) >= deps.orchestrationStuckMs();
          council.settle(get(cmt.committeeId)!,seat.workerId,undefined,timeout);
          if (timeout && worker) await deps.dispatcher.interruptWorker({workerId:seat.workerId,
            provenance:"watchdog",cmdId:"council-timeout:"+seat.workerId});
        }
        const live = get(cmt.committeeId)!;
        if ((live.phase === "finalizing" || (live.phase === "awaiting_synthesis" && live.preset?.rounds === 1))
          && council.finalize(live.committeeId, live.phaseRevision)) {
          committeesAdvanced++;
          void deps.drainWakes();
        }
        continue;
      }
      const firstMember = cmt.memberWorkerIds[0];
      if (!firstMember) continue;
      const ready = deps.ledger.committees.onMemberSettled(firstMember);
      if (ready) {
        committeesAdvanced += 1;
        const cmtThread = deps.ledger.threads.get(ready.threadId);
        deps.ledger.wakes.queue("event", `committee:${ready.committeeId}`, ready.wakeText, {
          priority: "normal",
          autoHops: (cmtThread?.autoHops ?? 0) + 1,
          threadId: ready.threadId,
        });
        deps.ledger.timeline.add(
          ready.threadId,
          "note",
          `会诊委员会 ${ready.committeeId} 全部成员已完结（看门狗巡检推进），已汇总结果唤醒 Steward`,
          { committeeId: ready.committeeId, watchdog: true },
        );
        void deps.drainWakes();
      }
    } catch (err) {
      deps.onError?.(`committee:${cmt.committeeId}`, err);
    }
  }

  // 2. Running gate reviews whose verifier died/failed-start/reaped/settled without adjudicating.
  for (const review of deps.ledger.qualityGates.listRunning()) {
    try {
      const verifier = deps.ledger.workers.get(review.verifierWorkerId);
      if (!verifier || verifier.state === "broken" || verifier.state === "lost") {
        await deps.dispatcher.adjudicateGateVerifier(review.verifierWorkerId);
        gatesAdvanced += 1;
        continue;
      }
      if (verifier.state === "idle") {
        // N4: a warm-reused verifier is ALREADY `idle` when the round-2 review row is created,
        // before the connector processes the queued `send` command. Never adjudicate it with the
        // prior round's report while its new command is still in flight or within the start grace window.
        const hasNewReport = deps.ledger.workers
          .reportsForWorker(review.verifierWorkerId)
          .some((r) => r.seq > review.verifierBaseSeq);
        if (hasNewReport || review.verifierBaseSeq === 0) {
          await deps.dispatcher.adjudicateGateVerifier(review.verifierWorkerId);
          gatesAdvanced += 1;
          continue;
        }
        const pendingOutbox = deps.sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM outbox
          WHERE workerId = ${review.verifierWorkerId} AND state IN ('queued', 'sent')
        `[0]!.n;
        if (pendingOutbox === 0 && now - review.createdAt >= warmGraceMs) {
          await deps.dispatcher.adjudicateGateVerifier(review.verifierWorkerId);
          gatesAdvanced += 1;
        }
      }
    } catch (err) {
      deps.onError?.(`gate_review:${review.reviewId}`, err);
    }
  }

  // 3. Gated builders stranded in pending_review / repairing / checking_local.
  for (const builder of deps.ledger.workers.listGatedActive()) {
    try {
      if (builder.gateStatus === "pending_review") {
        if (deps.dispatcher.isGateInFlight(builder.workerId)) continue;
        const latestReview = deps.ledger.qualityGates.latestForBuilder(builder.workerId);
        if (latestReview?.status === "running") continue;
        const latestDone = deps.ledger.workers.reportsForWorker(builder.workerId).filter((r) => r.status === "done").at(-1);
        const stuckTimedOut = now - (builder.lastEventAt ?? builder.createdAt) >= deps.orchestrationStuckMs();
        if (latestDone && !deps.ledger.qualityGates.getByBuilderSeq(builder.workerId, latestDone.seq)) {
          // N7: if required devices/verifiers are temporarily offline (e.g., right after DO restart),
          // wait for reconnect instead of falsely escalating before `orchestrationStuckMs`.
          if (!deps.dispatcher.canDispatchQualityGate(builder) && !stuckTimedOut) {
            continue;
          }
          await deps.dispatcher.runBuilderQualityGate(builder.workerId, latestDone.seq);
          gatesAdvanced += 1;
        } else if (builder.state === "broken" || builder.state === "lost" || stuckTimedOut) {
          await deps.dispatcher.escalateStuckGate(
            builder.workerId,
            `质量门禁处于 pending_review 但无活跃盲审任务（builder=${builder.state}），已由编排看门狗升级裁决`,
          );
          gatesAdvanced += 1;
        }
        continue;
      }
      if (builder.gateStatus === "repairing" || builder.gateStatus === "checking_local") {
        const pendingOutbox = deps.sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM outbox WHERE workerId = ${builder.workerId} AND state IN ('queued', 'sent')
        `[0]!.n;
        const dead = builder.state === "broken" || builder.state === "lost";
        const stalledIdle =
          builder.state === "idle" &&
          pendingOutbox === 0 &&
          now - (builder.lastEventAt ?? builder.createdAt) >= warmGraceMs;
        if (dead || stalledIdle) {
          await deps.dispatcher.escalateStuckGate(
            builder.workerId,
            `门禁阶段 ${builder.gateStatus} 已失去活跃施工进程（builder=${builder.state}），已由编排看门狗升级裁决`,
          );
          gatesAdvanced += 1;
        }
      }
    } catch (err) {
      deps.onError?.(`gate_builder:${builder.workerId}`, err);
    }
  }

  // 4. Active parallel groups: architect failure, leg start-fail/reap, or DO-restart mid-premerging.
  for (const group of deps.ledger.parallelGroups.listActive()) {
    try {
      if (group.status === "awaiting_architect") {
        if (!group.architectWorkerId) continue;
        const arch = deps.ledger.workers.get(group.architectWorkerId);
        if (!arch || isTerminal(arch.state)) {
          await deps.dispatcher.onParallelGroupWorkerSettled(group.architectWorkerId);
          parallelGroupsAdvanced += 1;
        }
        continue;
      }
      if (group.status === "premerging") {
        if (isPremergeInFlight(group.groupId)) continue;
        if (group.integrationAttempts <= 2 && group.legWorkerIds.length > 0) {
          // N7: wait for offline leg/host devices to reconnect after DO restart before reopening premerge
          // (avoid immediately failing patch export while connectors are still shaking hands).
          // Measure wait time from when premerging actually started (falling back to the latest leg event
          // or group creation for pre-065 rows), NEVER solely from group.createdAt — legs routinely run >15m.
          const requiredDevices = new Set<string>();
          if (group.integrationDeviceId) requiredDevices.add(group.integrationDeviceId);
          let latestLegActivity = 0;
          for (const lid of group.legWorkerIds) {
            const w = deps.ledger.workers.get(lid);
            if (w) {
              requiredDevices.add(w.deviceId);
              latestLegActivity = Math.max(latestLegActivity, w.lastEventAt ?? w.createdAt);
            }
          }
          const anyOffline = [...requiredDevices].some((devId) => deps.ledger.machines.get(devId)?.online !== true);
          // ADR-0035 review MF-9: do not reopen/burn integrationAttempts while the integration host
          // is draining with no healthy alternative machine — wait cleanly for drain-end sweep.
          const integrationHostDraining =
            Boolean(group.integrationDeviceId && deps.isDeviceDraining?.(group.integrationDeviceId)) &&
            !deps.ledger.repos.machinesHaving(group.repoRef).some((r) => {
              const m = deps.ledger.machines.get(r.deviceId);
              return Boolean(m?.online) && !deps.isDeviceDraining?.(r.deviceId);
            });
          const premergeSince = group.premergeStartedAt ?? Math.max(group.createdAt, latestLegActivity);
          const drainGraceMs = Math.max(deps.orchestrationStuckMs(), 35 * 60_000);
          if (integrationHostDraining) {
            if (now - premergeSince < drainGraceMs) continue;
            const esc = deps.ledger.parallelGroups.complete(group.groupId, { status: "escalated" });
            if (esc) {
              deps.ledger.recomputeThreadState(group.threadId);
              deps.ledger.timeline.add(
                group.threadId,
                "question",
                `并行预合并 ${group.groupId} 等待宿主机排水恢复超时，已由编排看门狗升级人工处理`,
                { groupId: group.groupId, watchdog: true, reason: "drain_timeout" },
              );
              parallelGroupsAdvanced += 1;
            }
            continue;
          }
          if (anyOffline && now - premergeSince < deps.orchestrationStuckMs()) {
            continue;
          }
          if (deps.ledger.parallelGroups.reopenStalePremerge(group.groupId)) {
            await deps.dispatcher.onParallelGroupWorkerSettled(group.legWorkerIds[0]!);
            parallelGroupsAdvanced += 1;
          }
        } else {
          const esc = deps.ledger.parallelGroups.complete(group.groupId, { status: "escalated" });
          if (esc) {
            deps.ledger.recomputeThreadState(group.threadId);
            deps.ledger.timeline.add(
              group.threadId,
              "question",
              `并行预合并 ${group.groupId} 多次中断未能完成，已由编排看门狗升级人工处理`,
              { groupId: group.groupId, watchdog: true },
            );
            parallelGroupsAdvanced += 1;
          }
        }
        continue;
      }
      if (group.status === "running" && group.legWorkerIds.length > 0) {
        const legs = group.legWorkerIds.map((id) => deps.ledger.workers.get(id));
        // N9: escalated gate legs keep the barrier open until the owner resolves the gate card.
        const allTerminal = legs.every(
          (w) => w !== null && isTerminal(w.state) && !isGateHoldingParallelBarrier(w.gateStatus),
        );
        if (allTerminal) {
          await deps.dispatcher.onParallelGroupWorkerSettled(group.legWorkerIds[0]!);
          parallelGroupsAdvanced += 1;
        }
      }
    } catch (err) {
      deps.onError?.(`parallel_group:${group.groupId}`, err);
    }
  }

  return { committees: committeesAdvanced, gates: gatesAdvanced, parallelGroups: parallelGroupsAdvanced };
}
