// Orchestration watchdog sweep (Feature F1 / F3-F5): recovers committees, quality gates,
// and parallel groups whose barrier signals were lost across failures or DO restarts.
import type { Dispatcher } from "./dispatch.ts";
import type { Ledger, LedgerSql } from "./ledger.ts";
import { isPremergeInFlight } from "./parallel-groups.ts";
import { isWarmGateActive } from "./quality-gates.ts";

export interface OrchestrationSweepDeps {
  sql: LedgerSql;
  ledger: Ledger;
  dispatcher: Dispatcher;
  orchestrationStuckMs: () => number;
  drainWakes: () => Promise<void>;
}

export async function runSweepOrchestration(
deps: OrchestrationSweepDeps,
now = Date.now()): Promise<{ committees: number; gates: number; parallelGroups: number }> {
  let committeesAdvanced = 0;
  let gatesAdvanced = 0;
  let parallelGroupsAdvanced = 0;
  const isTerminal = (state: string | null | undefined): boolean =>
    state === "idle" || state === "broken" || state === "lost";

  // 1. Committees: settle whenever all members are terminal (idle/broken/lost).
  for (const cmt of deps.ledger.committees.listRunning()) {
    const firstMember = cmt.memberWorkerIds[0];
    if (!firstMember) continue;
    const ready = deps.ledger.committees.onMemberSettled(firstMember);
    if (ready) {
      committeesAdvanced += 1;
      const cmtThread = deps.ledger.threads.get(ready.threadId);
      deps.ledger.wakes.queue("event", `committee:${ready.committeeId}`, ready.wakeText, {
        priority: "normal",
        autoHops: (cmtThread?.autoHops ?? 0) + 1,
      });
      deps.ledger.timeline.add(
        ready.threadId,
        "note",
        `会诊委员会 ${ready.committeeId} 全部成员已完结（看门狗巡检推进），已汇总结果唤醒 Steward`,
        { committeeId: ready.committeeId, watchdog: true },
      );
      void deps.drainWakes();
    }
  }

  // 2. Running gate reviews whose verifier died/failed-start/reaped/settled without adjudicating.
  for (const review of deps.ledger.qualityGates.listRunning()) {
    const verifier = deps.ledger.workers.get(review.verifierWorkerId);
    if (!verifier || isTerminal(verifier.state)) {
      await deps.dispatcher.adjudicateGateVerifier(review.verifierWorkerId);
      gatesAdvanced += 1;
    }
  }

  // 3. Gated builders stranded in pending_review / repairing / checking_local.
  for (const builder of deps.ledger.workers.listGatedActive()) {
    if (builder.gateStatus === "pending_review") {
      if (deps.dispatcher.isGateInFlight(builder.workerId)) continue;
      const latestReview = deps.ledger.qualityGates.latestForBuilder(builder.workerId);
      if (latestReview?.status === "running") continue;
      const latestDone = deps.ledger.workers.reportsForWorker(builder.workerId).filter((r) => r.status === "done").at(-1);
      if (latestDone && !deps.ledger.qualityGates.getByBuilderSeq(builder.workerId, latestDone.seq)) {
        await deps.dispatcher.runBuilderQualityGate(builder.workerId, latestDone.seq);
        gatesAdvanced += 1;
      } else if (
        builder.state === "broken" ||
        builder.state === "lost" ||
        now - (builder.lastEventAt ?? builder.createdAt) >= deps.orchestrationStuckMs()
      ) {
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
        now - (builder.lastEventAt ?? builder.createdAt) >= Math.min(deps.orchestrationStuckMs(), 60_000);
      if (dead || stalledIdle) {
        await deps.dispatcher.escalateStuckGate(
          builder.workerId,
          `门禁阶段 ${builder.gateStatus} 已失去活跃施工进程（builder=${builder.state}），已由编排看门狗升级裁决`,
        );
        gatesAdvanced += 1;
      }
    }
  }

  // 4. Active parallel groups: architect failure, leg start-fail/reap, or DO-restart mid-premerging.
  for (const group of deps.ledger.parallelGroups.listActive()) {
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
        if (deps.ledger.parallelGroups.reopenStalePremerge(group.groupId)) {
          await deps.dispatcher.onParallelGroupWorkerSettled(group.legWorkerIds[0]!);
          parallelGroupsAdvanced += 1;
        }
      } else {
        deps.ledger.parallelGroups.complete(group.groupId, { status: "escalated" });
        deps.ledger.recomputeThreadState(group.threadId);
        deps.ledger.timeline.add(
          group.threadId,
          "question",
          `并行预合并 ${group.groupId} 多次中断未能完成，已由编排看门狗升级人工处理`,
          { groupId: group.groupId, watchdog: true },
        );
        parallelGroupsAdvanced += 1;
      }
      continue;
    }
    if (group.status === "running" && group.legWorkerIds.length > 0) {
      const legs = group.legWorkerIds.map((id) => deps.ledger.workers.get(id));
      const allTerminal = legs.every((w) => w !== null && isTerminal(w.state) && !isWarmGateActive(w.gateStatus));
      if (allTerminal) {
        await deps.dispatcher.onParallelGroupWorkerSettled(group.legWorkerIds[0]!);
        parallelGroupsAdvanced += 1;
      }
    }
  }

  return { committees: committeesAdvanced, gates: gatesAdvanced, parallelGroups: parallelGroupsAdvanced };
}
