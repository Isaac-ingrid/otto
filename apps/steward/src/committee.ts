// Stage 2 (Migration 055): Peer Advisor Second-Opinion (`advisor_consult`) &
// Competitive Blind Committee Diagnosis (`sh_committee_run`).
import {
  MAX_ADVISOR_CONSULTS_PER_WORKER,
  MAX_IN_FLIGHT_SIBLINGS_PER_THREAD,
  MAX_PROPOSAL_DEPTH,
  ulid,
  wrapPeerAgentMessage,
  type AgentProfile,
  type ProposalRejectCode,
} from "@isaac2ingrid/protocol";
import type { SqlExecutor } from "./schema.ts";
import { escapeMarkers } from "./wake-text.ts";

export interface CommitteeRunRow {
  committeeId: string;
  threadId: string;
  repoId: string | null;
  topic: string;
  memberWorkerIds: string[];
  status: "running" | "completed" | "cancelled";
  createdAt: number;
  completedAt: number | null;
}

export interface CommitteeBarrierReady {
  committeeId: string;
  threadId: string;
  topic: string;
  wakeText: string;
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function viewCommitteeRow(r: Record<string, unknown>): CommitteeRunRow {
  const statusRaw = String(r.status ?? "running");
  const status: CommitteeRunRow["status"] =
    statusRaw === "completed" || statusRaw === "cancelled" ? statusRaw : "running";
  return {
    committeeId: String(r.committeeId),
    threadId: String(r.threadId),
    repoId: typeof r.repoId === "string" && r.repoId.length > 0 ? r.repoId : null,
    topic: String(r.topic),
    memberWorkerIds: parseStringArray(r.memberWorkerIdsJson),
    status,
    createdAt: Number(r.createdAt),
    completedAt: typeof r.completedAt === "number" ? r.completedAt : null,
  };
}

export function formatAdvisorConsultPrompt(args: {
  parentWorkerId: string;
  parentAgent: string;
  question: string;
  triedAndRuledOut?: string;
  relevantFiles?: string[];
}): string {
  const sections = [
    `【同侪只读二诊请求（来自 ${args.parentWorkerId} / ${args.parentAgent}）】`,
    `请以只读视角独立核查仓库代码并给出高密度第二意见（切勿修改任何文件；无需寒暄）。`,
    `## 待诊断核心问题\n${args.question.trim()}`,
  ];
  if (args.triedAndRuledOut && args.triedAndRuledOut.trim().length > 0) {
    sections.push(`## 已尝试或已排除假设\n${args.triedAndRuledOut.trim()}`);
  }
  if (args.relevantFiles && args.relevantFiles.length > 0) {
    sections.push(`## 建议优先核查文件\n${args.relevantFiles.map((f) => `- ${f}`).join("\n")}`);
  }
  sections.push(
    `## 输出要求\n完成后请调用 \`report(status: "done", summary: "一句话核心判断", answer: "1) 根因定位与代码证据；2) 推荐最小改动方案；3) 潜在边界风险")\`。`,
  );
  return sections.join("\n\n");
}

export function formatAdvisorReplyBody(args: {
  advisorWorkerId: string;
  advisorAgent: string;
  summary: string;
  answer?: string | null;
  decisions?: string[] | null;
}): string {
  const parts = [`结论摘要：${args.summary.trim() || "（无摘要）"}`];
  if (args.decisions && args.decisions.length > 0) {
    parts.push(`关键判断：\n${args.decisions.map((d) => `- ${d}`).join("\n")}`);
  }
  if (args.answer && args.answer.trim().length > 0) {
    parts.push(`详细分析：\n${args.answer.trim()}`);
  }
  return wrapPeerAgentMessage({
    kind: "advisor",
    fromLabel: `${args.advisorAgent} (${args.advisorWorkerId})`,
    body: parts.join("\n\n"),
  });
}

export function createCommitteesAndAdvisor(deps: {
  sql: SqlExecutor;
  now: () => number;
  machines: {
    get: (deviceId: string) => {
      deviceId: string;
      name: string;
      online: boolean;
      agents: string[];
      agentCapabilities?: Record<string, Record<string, boolean>>;
      agentAuthStatus?: Record<string, string>;
      maxWorkers: number;
    } | null;
    runningCount: (deviceId: string) => number;
  };
  repos: {
    get: (repoId: string, deviceId: string) => { repoId: string; name: string } | null;
    machinesHaving: (ref: string) => Array<{ deviceId: string; repoId: string; repoName: string }>;
  };
  cooldowns: {
    scopeFor: (args: { agent: string; model?: string | null }) => { scopeKey: string };
    activeFor: (deviceId: string, scopeKey: string) => { limitedUntil: number } | null;
  };
  profiles: {
    list: (opts?: { enabledOnly?: boolean; roleKind?: AgentProfile["roleKind"] }) => AgentProfile[];
    resolveForDispatch: (args: {
      profileId: string;
      repoRef: string;
      requestedMode?: "write" | "readonly";
    }) =>
      | {
          ok: true;
          profile: AgentProfile;
          deviceId: string;
          machineName: string;
          repoId: string;
          online: boolean;
          agent: string;
        }
      | { ok: false; reason: string };
  };
  workers: {
    get: (workerId: string) => {
      workerId: string;
      threadId: string;
      deviceId: string;
      repoId: string | null;
      agent: string;
      mode: string;
      state: string;
      lastOutcome: string | null;
      workerRelation?: string;
      proposalDepth?: number;
      profileId?: string | null;
    } | null;
    register: (input: {
      workerId: string;
      threadId: string;
      deviceId: string;
      repoId?: string;
      agent: string;
      mode: string;
      cmdId?: string;
      parentWorker?: string;
      profileId?: string | null;
      workerRelation?: "relay" | "sibling";
      proposalDepth?: number;
      hasWorktree?: boolean;
    }) => unknown;
    reportsForWorker: (workerId: string) => Array<{
      status: string;
      summary: string;
      answer: string | null;
      decisions: string[] | null;
    }>;
  };
  threads: {
    get: (threadId: string) => { threadId: string; title: string; archived?: boolean; archiving?: boolean } | null;
  };
  timelineAdd: (threadId: string, kind: string, text: string, refs?: Record<string, unknown>) => void;
}) {
  const { sql, now } = deps;

  const committees = {
    create(input: {
      committeeId?: string;
      threadId: string;
      repoId?: string | null;
      topic: string;
      memberWorkerIds: string[];
    }): CommitteeRunRow {
      const committeeId = input.committeeId ?? `cmt_${ulid()}`;
      const ts = now();
      sql`
        INSERT INTO sh_committee_run (
          committeeId, threadId, repoId, topic, memberWorkerIdsJson, status, createdAt, completedAt
        )
        VALUES (
          ${committeeId}, ${input.threadId}, ${input.repoId ?? null}, ${input.topic},
          ${JSON.stringify(input.memberWorkerIds)}, 'running', ${ts}, NULL
        )
      `;
      return committees.get(committeeId)!;
    },

    get(committeeId: string): CommitteeRunRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_committee_run WHERE committeeId = ${committeeId}
      `[0];
      return row ? viewCommitteeRow(row) : null;
    },

    listByThread(threadId: string): CommitteeRunRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_committee_run WHERE threadId = ${threadId} ORDER BY createdAt ASC, committeeId ASC
      `.map(viewCommitteeRow);
    },

    listRunning(): CommitteeRunRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_committee_run WHERE status = 'running' ORDER BY createdAt ASC, committeeId ASC
      `.map(viewCommitteeRow);
    },

    activeForWorker(workerId: string): CommitteeRunRow | null {
      return committees.listRunning().find((c) => c.memberWorkerIds.includes(workerId)) ?? null;
    },

    cancelActiveForThread(threadId: string): string[] {
      const active = committees.listByThread(threadId).filter((c) => c.status === "running");
      if (active.length === 0) return [];
      const ts = now();
      sql`
        UPDATE sh_committee_run
        SET status = 'completed', completedAt = ${ts}
        WHERE threadId = ${threadId} AND status = 'running'
      `;
      return active.map((c) => c.committeeId);
    },

    /** Checks whether `workerId` completes all members of a running committee; if so, marks
     *  the committee `completed` and builds the single merged `⟦event committee_ready⟧` wake. */
    onMemberSettled(workerId: string): CommitteeBarrierReady | null {
      const active = committees.activeForWorker(workerId);
      if (!active) return null;
      const memberRows = active.memberWorkerIds.map((id) => deps.workers.get(id));
      const allSettled = memberRows.every(
        (w) => w !== null && (w.state === "idle" || w.state === "broken" || w.state === "lost"),
      );
      if (!allSettled) return null;

      const ts = now();
      sql`
        UPDATE sh_committee_run
        SET status = 'completed', completedAt = ${ts}
        WHERE committeeId = ${active.committeeId} AND status = 'running'
      `;
      if (sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes === 0) {
        return null;
      }

      const thread = deps.threads.get(active.threadId);
      const memberBlocks = active.memberWorkerIds.map((id, idx) => {
        const w = deps.workers.get(id);
        const machineName = w ? (deps.machines.get(w.deviceId)?.name ?? w.deviceId) : "unknown";
        const latestReport = deps.workers.reportsForWorker(id).at(-1) ?? null;
        const header = `### 成员 ${idx + 1}：${id}（${w?.agent ?? "unknown"}@${machineName}${w?.profileId ? ` · ${w.profileId}` : ""}）`;
        if (!latestReport) {
          return `${header}\n状态：未产出结构化汇报（${w?.lastOutcome ?? w?.state ?? "unknown"}）`;
        }
        const ans = latestReport.answer ? `\n详细诊断：\n${escapeMarkers(latestReport.answer.slice(0, 2400))}` : "";
        const dec =
          latestReport.decisions && latestReport.decisions.length > 0
            ? `\n要点：${latestReport.decisions.map((d) => escapeMarkers(d)).join("；")}`
            : "";
        return `${header}\n结论（${latestReport.status}）：${escapeMarkers(latestReport.summary)}${dec}${ans}`;
      });

      const wakeText = [
        `⟦event committee_ready committeeId=${active.committeeId} threadId=${active.threadId}⟧`,
        `Thread：${active.threadId}「${escapeMarkers(thread?.title ?? active.threadId)}」`,
        `会诊议题：${escapeMarkers(active.topic)}`,
        `并行只读会诊的 ${active.memberWorkerIds.length} 名成员已全部结束，请对比各方证据与分歧，更新 Thread 摘要并用 notify_user 向用户给出整合结论（或下一步行动建议）：`,
        "",
        ...memberBlocks,
      ].join("\n");

      return {
        committeeId: active.committeeId,
        threadId: active.threadId,
        topic: active.topic,
        wakeText,
      };
    },
  };

  function selectCrossFamilyReadonlyAgent(
    machine: NonNullable<ReturnType<typeof deps.machines.get>>,
    parentAgent: string,
  ): string | null {
    const supportsStrictReadonly = (kind: string): boolean => {
      if (machine.agentAuthStatus?.[kind] === "unauthenticated") return false;
      const cdScope = deps.cooldowns.scopeFor({ agent: kind, model: null });
      if (deps.cooldowns.activeFor(machine.deviceId, cdScope.scopeKey)) return false;
      const reported = machine.agentCapabilities?.[kind]?.readonly;
      if (typeof reported === "boolean") return reported;
      return kind !== "command";
    };

    // Prefer cross-family strong reasoning models first (`codex`, `claude-code`, `pi`, `opencode`)
    const preferredOrder = ["codex", "claude-code", "pi", "opencode", "agentica", "dsh", "zcode"];
    const crossCandidates = preferredOrder.filter(
      (a) => a !== parentAgent && machine.agents.includes(a) && supportsStrictReadonly(a),
    );
    if (crossCandidates.length > 0) return crossCandidates[0]!;
    const anyOther = machine.agents.find((a) => a !== parentAgent && supportsStrictReadonly(a));
    if (anyOther) return anyOther;
    const sameFallback = machine.agents.find((a) => supportsStrictReadonly(a));
    return sameFallback ?? null;
  }

  function adjudicateAdvisorConsult(args: {
    workerId: string;
    seq: number;
    proposalKey: string;
    dedupeKey: string;
    question: string;
    triedAndRuledOut?: string;
    relevantFiles?: string[];
  }): void {
    const tsNow = now();
    const worker = deps.workers.get(args.workerId);
    if (!worker) return;
    const safeQuestion = escapeMarkers(args.question);
    const repoRow = worker.repoId ? deps.repos.get(worker.repoId, worker.deviceId) : null;
    const repoRef = repoRow?.name ?? worker.repoId ?? "";

    const existingConsultCount = sql<{ n: number }>`
      SELECT COUNT(*) AS n
      FROM sh_proposal
      WHERE workerId = ${args.workerId} AND kind = 'advisor_consult' AND status != 'rejected'
    `[0]!.n;

    const recordRejected = (rejectCode: ProposalRejectCode, noteText: string): void => {
      const proposalId = `prop_${ulid()}`;
      sql`
        INSERT INTO sh_proposal (
          id, workerId, seq, threadId, kind, proposalKey, dedupeKey, targetRepoRef,
          targetRepoId, targetDeviceId, selectedAgent, prompt, reason, consultMetaJson,
          status, rejectCode, spawnedWorkerId, cmdId, createdAt, expiresAt, decidedBy, decidedAt
        )
        VALUES (
          ${proposalId}, ${args.workerId}, ${args.seq}, ${worker.threadId}, 'advisor_consult',
          ${args.proposalKey}, ${args.dedupeKey}, ${repoRef},
          ${worker.repoId}, ${worker.deviceId}, NULL, ${safeQuestion}, 'advisor_consult',
          ${JSON.stringify({ question: args.question, triedAndRuledOut: args.triedAndRuledOut, relevantFiles: args.relevantFiles })},
          'rejected', ${rejectCode}, NULL, NULL, ${tsNow}, NULL, 'steward_core', ${tsNow}
        )
      `;
      deps.timelineAdd(worker.threadId, "note", noteText, {
        workerId: args.workerId,
        seq: args.seq,
        proposalId,
        proposalKey: args.proposalKey,
        rejectCode,
      });
    };

    if ((worker.proposalDepth ?? 0) >= MAX_PROPOSAL_DEPTH || worker.workerRelation === "sibling") {
      recordRejected("depth_exceeded", `拒绝二诊顾问请求（depth_exceeded）：子探针或顾问不可级联摇人`);
      return;
    }
    const activeThreadSiblings = sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM sh_worker
      WHERE threadId = ${worker.threadId} AND workerRelation = 'sibling'
        AND state IN ('queued', 'starting', 'running', 'recovering')
    `[0]!.n;
    if (
      existingConsultCount >= MAX_ADVISOR_CONSULTS_PER_WORKER ||
      activeThreadSiblings >= MAX_IN_FLIGHT_SIBLINGS_PER_THREAD
    ) {
      recordRejected("quota_exceeded", `拒绝二诊顾问请求（quota_exceeded）：已达单 Worker 二诊上限（最多 ${MAX_ADVISOR_CONSULTS_PER_WORKER} 次）`);
      return;
    }
    const thread = deps.threads.get(worker.threadId);
    if (!thread || thread.archived || thread.archiving) {
      recordRejected(
        "thread_archived",
        thread?.archiving
          ? "拒绝二诊顾问请求（thread_archiving）：所属 Thread 正在归档清理中"
          : "拒绝二诊顾问请求（thread_archived）：所属 Thread 已归档",
      );
      return;
    }
    if (!repoRef) {
      recordRejected("repo_not_found", `拒绝二诊顾问请求（repo_not_found）：当前 Worker 未绑定仓库`);
      return;
    }

    // 1. Prefer an enabled `advisor` profile (especially cross-family) that is online
    let targetDeviceId: string | null = null;
    let targetRepoId: string | null = null;
    let selectedAgent: string | null = null;
    let selectedProfileId: string | null = null;

    const advisorProfiles = deps.profiles.list({ enabledOnly: true, roleKind: "advisor" });
    const sortedAdvisorProfiles = [...advisorProfiles].sort(
      (a, b) => Number(a.agent === worker.agent) - Number(b.agent === worker.agent),
    );
    for (const prof of sortedAdvisorProfiles) {
      const res = deps.profiles.resolveForDispatch({
        profileId: prof.profileId,
        repoRef,
        requestedMode: "readonly",
      });
      if (res.ok && res.online) {
        const machine = deps.machines.get(res.deviceId);
        const canReadonly =
          machine?.agentCapabilities?.[res.agent]?.readonly ?? (res.agent !== "command");
        if (canReadonly) {
          targetDeviceId = res.deviceId;
          targetRepoId = res.repoId;
          selectedAgent = res.agent;
          selectedProfileId = res.profile.profileId;
          break;
        }
      }
    }

    // 2. Otherwise pick an online machine having `repoRef` (preferring same machine first, then remote) with a cross-family readonly agent
    if (!targetDeviceId || !targetRepoId || !selectedAgent) {
      const repoMatches = deps.repos.machinesHaving(repoRef);
      const orderedMatches = [...repoMatches].sort(
        (a, b) => Number(b.deviceId === worker.deviceId) - Number(a.deviceId === worker.deviceId),
      );
      let fallbackSameAgent: { deviceId: string; repoId: string; agent: string } | null = null;
      for (const m of orderedMatches) {
        const machine = deps.machines.get(m.deviceId);
        if (!machine || !machine.online) continue;
        const candidate = selectCrossFamilyReadonlyAgent(machine, worker.agent);
        if (!candidate) continue;
        if (candidate !== worker.agent) {
          targetDeviceId = m.deviceId;
          targetRepoId = m.repoId;
          selectedAgent = candidate;
          break;
        }
        if (!fallbackSameAgent) {
          fallbackSameAgent = { deviceId: m.deviceId, repoId: m.repoId, agent: candidate };
        }
      }
      if (!targetDeviceId && fallbackSameAgent) {
        targetDeviceId = fallbackSameAgent.deviceId;
        targetRepoId = fallbackSameAgent.repoId;
        selectedAgent = fallbackSameAgent.agent;
      }
    }

    if (!targetDeviceId || !targetRepoId || !selectedAgent) {
      recordRejected("no_advisor_agent", `拒绝二诊顾问请求（no_advisor_agent）：当前没有在线且未限流的只读顾问引擎`);
      return;
    }

    const proposalId = `prop_${ulid()}`;
    const spawnedWorkerId = `w_${ulid()}`;
    const cmdId = `proposal:${proposalId}`;
    const formattedPrompt = formatAdvisorConsultPrompt({
      parentWorkerId: args.workerId,
      parentAgent: worker.agent,
      question: args.question,
      triedAndRuledOut: args.triedAndRuledOut,
      relevantFiles: args.relevantFiles,
    });

    deps.workers.register({
      workerId: spawnedWorkerId,
      threadId: worker.threadId,
      deviceId: targetDeviceId,
      repoId: targetRepoId,
      agent: selectedAgent,
      mode: "readonly",
      cmdId,
      parentWorker: args.workerId,
      profileId: selectedProfileId,
      workerRelation: "sibling",
      proposalDepth: (worker.proposalDepth ?? 0) + 1,
    });

    sql`
      INSERT INTO sh_proposal (
        id, workerId, seq, threadId, kind, proposalKey, dedupeKey, targetRepoRef,
        targetRepoId, targetDeviceId, selectedAgent, prompt, reason, consultMetaJson,
        status, rejectCode, spawnedWorkerId, cmdId, createdAt, expiresAt, decidedBy, decidedAt
      )
      VALUES (
        ${proposalId}, ${args.workerId}, ${args.seq}, ${worker.threadId}, 'advisor_consult',
        ${args.proposalKey}, ${args.dedupeKey}, ${repoRef},
        ${targetRepoId}, ${targetDeviceId}, ${selectedAgent}, ${formattedPrompt},
        ${safeQuestion.slice(0, 240)},
        ${JSON.stringify({ question: args.question, triedAndRuledOut: args.triedAndRuledOut, relevantFiles: args.relevantFiles })},
        'auto_approved', NULL, ${spawnedWorkerId}, ${cmdId}, ${tsNow}, NULL, 'auto_advisor', ${tsNow}
      )
    `;

    const machineName = deps.machines.get(targetDeviceId)?.name ?? targetDeviceId;
    deps.timelineAdd(
      worker.threadId,
      "dispatch",
      `自动派发二诊顾问 ${spawnedWorkerId}（${selectedAgent}@${machineName}）协助 ${args.workerId}：${safeQuestion.slice(0, 120)}`,
      {
        workerId: spawnedWorkerId,
        parentWorker: args.workerId,
        proposalId,
        proposalKey: args.proposalKey,
        cmdId,
        workerRelation: "sibling",
      },
    );
  }

  function advisorProposalForSpawnedWorker(spawnedWorkerId: string): {
    id: string;
    parentWorkerId: string;
    threadId: string;
  } | null {
    const row = sql<Record<string, unknown>>`
      SELECT id, workerId, threadId FROM sh_proposal
      WHERE spawnedWorkerId = ${spawnedWorkerId} AND kind = 'advisor_consult'
      LIMIT 1
    `[0];
    if (!row) return null;
    return {
      id: String(row.id),
      parentWorkerId: String(row.workerId),
      threadId: String(row.threadId),
    };
  }

  return {
    committees,
    adjudicateAdvisorConsult,
    advisorProposalForSpawnedWorker,
  };
}
