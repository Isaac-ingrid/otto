// Stage 2 (Migration 055) + ADR-0027 Stage 1: Peer Advisor Second-Opinion (`advisor_consult`) &
// Heterogeneous Competitive Blind Committee Diagnosis (`sh_committee_run`).
import {
  FANOUT_DIGEST_MAX_BYTES,
  MAX_ADVISOR_CONSULTS_PER_WORKER,
  MAX_IN_FLIGHT_SIBLINGS_PER_THREAD,
  MAX_PROPOSAL_DEPTH,
  parseFanoutFindings,
  truncateUtf8,
  ulid,
  wrapPeerAgentMessage,
  type AgentAccountSummary,
  type AgentProfile,
  type FanoutFinding,
  type ProposalRejectCode,
} from "@isaac2ingrid/protocol";
import { toPersistedAccount, type AccountSlotMachineLike, type PickAccountSlotResult } from "./account-slots.ts";
import { normalizeLineageEngines } from "./auto-handoff-policy.ts";
import type { StoredArtifact } from "./profiles-artifacts.ts";
import type { SqlExecutor } from "./schema.ts";
import { escapeMarkers } from "./wake-text.ts";

import { createCouncilStore } from "./council-store.ts";
import type { CouncilEvidenceManifest, CouncilPhase, CouncilPreset, SeatIdentity } from "./council.ts";
import type { StoreArtifactInput } from "./profiles-artifacts.ts";

export interface CommitteeMemberMeta {
  identity?: SeatIdentity;
  challenge?: string;
  memberId: string;
  workerId: string;
  repoId: string;
  agent: string;
  machineName: string;
  profileId?: string;
  lensSummary: string;
  skillRefs?: Array<{ slug: string; sha256: string }>;
}

export interface CommitteeRunRow {
  phase: CouncilPhase | null;
  phaseRevision: number;
  preset: CouncilPreset | null;
  manifest: CouncilEvidenceManifest | null;
  synthesisArtifactId: string | null;
  committeeId: string;
  threadId: string;
  repoId: string | null;
  topic: string;
  memberWorkerIds: string[];
  members: CommitteeMemberMeta[];
  provenance: string | null;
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

function parseMemberMetaArray(raw: unknown): CommitteeMemberMeta[] {
  if (typeof raw !== "string" || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is CommitteeMemberMeta =>
        x !== null &&
        typeof x === "object" &&
        typeof (x as CommitteeMemberMeta).memberId === "string" &&
        typeof (x as CommitteeMemberMeta).workerId === "string",
    );
  } catch {
    return [];
  }
}

function parseDiagnosisFindings(artifact: StoredArtifact | null): FanoutFinding[] {
  if (!artifact) return [];
  try {
    const parsed = JSON.parse(artifact.content) as { findings?: unknown };
    if (Array.isArray(parsed?.findings)) {
      return parsed.findings.filter(
        (f): f is FanoutFinding =>
          f !== null &&
          typeof f === "object" &&
          typeof (f as FanoutFinding).title === "string" &&
          typeof (f as FanoutFinding).severity === "string" &&
          typeof (f as FanoutFinding).detail === "string",
      );
    }
  } catch {
    // ignore malformed content
  }
  return [];
}

function viewCommitteeRow(r: Record<string, unknown>): CommitteeRunRow {
  const statusRaw = String(r.status ?? "running");
  const status: CommitteeRunRow["status"] =
    statusRaw === "completed" || statusRaw === "cancelled" ? statusRaw : "running";
  return {
    phase: (r.phase ?? null) as CouncilPhase | null,
    phaseRevision: Number(r.phaseRevision ?? 0),
    preset: r.presetSnapshotJson ? JSON.parse(String(r.presetSnapshotJson)) : null,
    manifest: r.evidenceManifestJson ? JSON.parse(String(r.evidenceManifestJson)) : null,
    synthesisArtifactId: r.synthesisArtifactId ? String(r.synthesisArtifactId) : null,
    committeeId: String(r.committeeId),
    threadId: String(r.threadId),
    repoId: typeof r.repoId === "string" && r.repoId.length > 0 ? r.repoId : null,
    topic: String(r.topic),
    memberWorkerIds: parseStringArray(r.memberWorkerIdsJson),
    members: parseMemberMetaArray(r.membersJson),
    provenance: typeof r.provenance === "string" && r.provenance.length > 0 ? r.provenance : null,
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
  reserveAdvisor: (workerId:string,requestId:string,targetId:string)=>boolean;
  sql: SqlExecutor;
  tx: <T>(fn:()=>T)=>T;
  queueCouncil: (threadId:string,id:string,text:string)=>void;
  now: () => number;
  machines: {
    get: (deviceId: string) => {
      deviceId: string;
      name: string;
      online: boolean;
      agents: string[];
      agentCapabilities?: Record<string, Record<string, boolean>>;
      agentAuthStatus?: Record<string, string>;
      accounts?: AgentAccountSummary[];
      maxWorkers: number;
    } | null;
    runningCount: (deviceId: string) => number;
  };
  repos: {
    get: (repoId: string, deviceId: string) => { repoId: string; name: string } | null;
    machinesHaving: (ref: string) => Array<{ deviceId: string; repoId: string; repoName: string }>;
  };
  cooldowns: {
    activeLookup: (deviceId?: string) => (devId: string, scopeKey: string) => { limitedUntil: number } | null;
    pickSlot: (
      machine: AccountSlotMachineLike,
      opts: { agent: string; requestedAccount?: string | null },
    ) => PickAccountSlotResult;
    hasAvailableSlotOnMachine: (
      machine: AccountSlotMachineLike,
      agent: string,
      opts?: { activeCooldown?: (deviceId: string, scopeKey: string) => { limitedUntil: number } | null },
    ) => PickAccountSlotResult;
  };
  profiles: {
    list: (opts?: { enabledOnly?: boolean; roleKind?: AgentProfile["roleKind"] }) => AgentProfile[];
    resolveForDispatch: (args: {
      profileId: string;
      repoRef: string;
      requestedMode?: "write" | "readonly";
      excludeAgents?: ReadonlySet<string>;
    }) =>
      | {
          ok: true;
          profile: AgentProfile;
          deviceId: string;
          machineName: string;
          repoId: string;
          online: boolean;
          draining?: boolean;
          agent: string;
        }
      | { ok: false; reason: string };
  };
  isDeviceDraining?: (deviceId: string) => boolean;
  artifacts: {
    store: (input:StoreArtifactInput)=>StoredArtifact;
    latestForWorker: (workerId: string, kind?: "blueprint" | "patch" | "diagnosis" | "review_verdict") => StoredArtifact | null;
    captureDiagnosisFromReport: (args: {
      threadId: string;
      workerId: string;
      committeeId?: string | null;
      groupId?: string | null;
      memberId?: string | null;
      repoId?: string | null;
      summary: string | null | undefined;
      answer: string | null | undefined;
    }) => StoredArtifact;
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
      account?: string|null;
      lastObservedModel?: {id:string}|null;
      launchObservedModel?: {id:string}|null;
      workerRelation?: string;
      proposalDepth?: number;
      profileId?: string | null;
      lineageEngines?: string[];
    } | null;
    register: (input: {
      workerId: string;
      threadId: string;
      deviceId: string;
      repoId?: string;
      agent: string;
      account?: string | null;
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
    activeAdvisorSiblings: (threadId: string) => number;
  };
  threads: {
    get: (threadId: string) => { threadId: string; title: string; archived?: boolean; archiving?: boolean } | null;
  };
  timelineAdd: (threadId: string, kind: string, text: string, refs?: Record<string, unknown>) => void;
}) {
  const { sql, now } = deps;

  const ensureMemberDiagnosis = (committee: CommitteeRunRow, workerId: string): StoredArtifact | null => {
    const existing = deps.artifacts.latestForWorker(workerId, "diagnosis");
    if (existing) return existing;
    const latestReport = deps.workers.reportsForWorker(workerId).at(-1) ?? null;
    if (!latestReport) return null;
    const w = deps.workers.get(workerId);
    const meta = committee.members.find((m) => m.workerId === workerId);
    try {
      return deps.artifacts.captureDiagnosisFromReport({
        threadId: committee.threadId,
        workerId,
        committeeId: committee.committeeId,
        memberId: meta?.memberId ?? workerId,
        repoId: meta?.repoId ?? w?.repoId ?? committee.repoId,
        summary: latestReport.summary,
        answer: latestReport.answer,
      });
    } catch {
      return null;
    }
  };

  const council = createCouncilStore(deps, (id):CommitteeRunRow|null => committees.get(id));
  const committees = {
    council,
    create(input: {
      committeeId?: string;
      threadId: string;
      repoId?: string | null;
      topic: string;
      memberWorkerIds: string[];
      members?: CommitteeMemberMeta[];
      provenance?: string | null;
    }): CommitteeRunRow {
      const committeeId = input.committeeId ?? `cmt_${ulid()}`;
      const ts = now();
      sql`
        INSERT INTO sh_committee_run (
          committeeId, threadId, repoId, topic, memberWorkerIdsJson, membersJson, provenance, status, createdAt, completedAt
        )
        VALUES (
          ${committeeId}, ${input.threadId}, ${input.repoId ?? null}, ${input.topic},
          ${JSON.stringify(input.memberWorkerIds)},
          ${input.members ? JSON.stringify(input.members) : null},
          ${input.provenance ?? null},
          'running', ${ts}, NULL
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

    activeForThread(threadId: string): CommitteeRunRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_committee_run WHERE threadId = ${threadId} AND status = 'running' ORDER BY createdAt ASC, committeeId ASC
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

    /** CAS cancel by ID (`running` -> `cancelled`). Returns updated row or null if already terminal. */
    cancel(committeeId: string, revision?:number): CommitteeRunRow | null {
      const current = committees.get(committeeId);
      if (current?.phase) return council.cancel(committeeId,revision ?? current.phaseRevision);
      const ts = now();
      sql`
        UPDATE sh_committee_run
        SET status = 'cancelled', completedAt = ${ts}
        WHERE committeeId = ${committeeId} AND status = 'running'
      `;
      if (sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes === 0) {
        return null;
      }
      return committees.get(committeeId);
    },

    cancelActiveForThread(threadId: string): string[] {
      const active = committees.activeForThread(threadId);
      if (active.length === 0) return [];
      const ts = now();
      sql`
        UPDATE sh_committee_run
        SET status = 'completed', completedAt = ${ts}
        WHERE threadId = ${threadId} AND status = 'running' AND phase IS NULL
      `;
      for (const c of active) if (c.phase) council.cancel(c.committeeId,c.phaseRevision);
      return active.map((c) => c.committeeId);
    },

    /** Checks whether `workerId` completes all members of a running committee; captures member
     *  diagnosis artifacts immediately on settle, and once all members are terminal marks the
     *  committee `completed` and builds the bounded (<= 6 KiB) `⟦event committee_ready⟧` wake. */
    onMemberSettled(workerId: string, receipt?:unknown): CommitteeBarrierReady | null {
      const active = committees.activeForWorker(workerId);
      if (!active) return null;
      if (active.phase) {
        council.settle(active,workerId,receipt);
        return null;
      }

      // Capture structured diagnosis artifact for the settling member immediately (idempotent).
      ensureMemberDiagnosis(active, workerId);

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
      const memberCount = Math.max(1, active.memberWorkerIds.length);
      // Measure exact wrapPeerAgentMessage(kind="review") envelope overhead so every member's
      // closing [/PEER_AGENT_REVIEW] fence stays intact strictly within FANOUT_DIGEST_MAX_BYTES.
      const envelopeOverhead = new TextEncoder().encode(
        wrapPeerAgentMessage({ kind: "review", body: "" }),
      ).byteLength;
      const separatorsBytes = Math.max(0, memberCount - 1) * 2;
      const perMemberBodyBudget = Math.max(
        180,
        Math.floor((FANOUT_DIGEST_MAX_BYTES - separatorsBytes - memberCount * envelopeOverhead) / memberCount),
      );

      const wrappedDigests = active.memberWorkerIds.map((id, idx) => {
        const w = deps.workers.get(id);
        const meta = active.members.find((m) => m.workerId === id);
        const machineName = meta?.machineName ?? (w ? (deps.machines.get(w.deviceId)?.name ?? w.deviceId) : "unknown");
        const memberTag = meta?.memberId ?? `member-${idx + 1}`;
        const repoPart = meta?.repoId ?? w?.repoId ?? "";
        const profilePart = meta?.profileId ?? w?.profileId ?? "";
        const fromLabel = `${memberTag} (${id} · ${w?.agent ?? meta?.agent ?? "unknown"}@${machineName}${profilePart ? ` · ${profilePart}` : ""}${repoPart ? ` · ${repoPart}` : ""})`;
        const identityLine = `成员：${escapeMarkers(fromLabel)}`;

        const latestReport = deps.workers.reportsForWorker(id).at(-1) ?? null;
        if (!latestReport) {
          const outcome = w?.lastOutcome ?? w?.state ?? "timeout";
          const boundedBody = truncateUtf8(`${identityLine}\n状态：未返回（${outcome}）`, perMemberBodyBudget);
          return wrapPeerAgentMessage({
            kind: "review",
            fromLabel,
            body: boundedBody,
          });
        }

        const diagnosisArtifact = ensureMemberDiagnosis(active, id);
        const findings = diagnosisArtifact
          ? parseDiagnosisFindings(diagnosisArtifact)
          : parseFanoutFindings(latestReport.answer, latestReport.summary).findings;

        const bodyLines: string[] = [
          identityLine,
          `结论（${latestReport.status}）：${escapeMarkers(latestReport.summary)}`,
        ];
        if (latestReport.decisions && latestReport.decisions.length > 0) {
          bodyLines.push(`要点：${latestReport.decisions.map((d) => escapeMarkers(d)).join("；")}`);
        }
        if (findings.length > 0) {
          bodyLines.push("发现板：");
          for (let fi = 0; fi < findings.length; fi++) {
            const f = findings[fi]!;
            const refTag = diagnosisArtifact ? ` [${diagnosisArtifact.artifactId}#${fi}]` : "";
            bodyLines.push(`- (${f.severity})${refTag} ${escapeMarkers(f.title)}：${escapeMarkers(f.detail)}`);
          }
        }
        const boundedBody = truncateUtf8(bodyLines.join("\n"), perMemberBodyBudget);
        return wrapPeerAgentMessage({
          kind: "review",
          fromLabel,
          body: boundedBody,
        });
      });

      const boundedDigestSection = wrappedDigests.join("\n\n");

      const wakeText = [
        `⟦event committee_ready committeeId=${active.committeeId} threadId=${active.threadId}⟧`,
        `Thread：${active.threadId}「${escapeMarkers(thread?.title ?? active.threadId)}」`,
        `会诊议题：${escapeMarkers(active.topic)}`,
        `并行只读会诊的 ${active.memberWorkerIds.length} 名成员已全部结束，请对比各方证据与分歧，更新 Thread 摘要并用 notify_user 向用户给出整合结论（或下一步行动建议）：`,
        "",
        boundedDigestSection,
        "",
        `如结论需要改代码，可基于本次发现起草 launch_plan 建议（填写 sourceCommitteeId="${active.committeeId}" 及分片的 addressesFindings 引用）。`,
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
    excludedAgents: ReadonlySet<string>,
  ): string | null {
    const activeCooldown = deps.cooldowns.activeLookup(machine.deviceId);
    const supportsStrictReadonly = (kind: string): boolean => {
      const reported = machine.agentCapabilities?.[kind]?.readonly;
      if (reported!==true) return false;
      return deps.cooldowns.hasAvailableSlotOnMachine(machine, kind, { activeCooldown }).ok;
    };

    const preferredOrder = ["codex", "claude-code", "pi", "opencode", "agentica", "dsh", "zcode"];
    const crossCandidates = preferredOrder.filter(
      (a) => !excludedAgents.has(a) && machine.agents.includes(a) && supportsStrictReadonly(a),
    );
    if (crossCandidates.length > 0) return crossCandidates[0]!;
    const anyOther = machine.agents.find((a) => !excludedAgents.has(a) && supportsStrictReadonly(a));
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
    const activeThreadSiblings = deps.workers.activeAdvisorSiblings(worker.threadId);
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

    let targetDeviceId: string | null = null;
    let targetRepoId: string | null = null;
    let selectedAgent: string | null = null;
    let selectedProfileId: string | null = null;
    let selectedAccountHint: string | null = null;

    // ADR-0030 Decision 7: exclude every engine in the worker's write lineage before falling back.
    const lineageSet = new Set(normalizeLineageEngines(worker.lineageEngines, worker.agent));
    const advisorProfiles = deps.profiles.list({ enabledOnly: true, roleKind: "advisor" });
    const sortedAdvisorProfiles = [...advisorProfiles].sort(
      (a, b) => Number(lineageSet.has(a.agent)) - Number(lineageSet.has(b.agent)),
    );
    let inLineageAdvisorProfile: {
      deviceId: string;
      repoId: string;
      agent: string;
      profileId: string;
      accountHint: string | null;
    } | null = null;
    for (const prof of sortedAdvisorProfiles) {
      // Pass 1: exclude every write-lineage engine so fallbackProfiles cannot detour back into lineage.
      const res = deps.profiles.resolveForDispatch({
        profileId: prof.profileId,
        repoRef,
        requestedMode: "readonly",
        excludeAgents: lineageSet,
      });
      if (res.ok && res.online && !res.draining && res.deviceId===worker.deviceId && res.repoId===worker.repoId) {
        const machine = deps.machines.get(res.deviceId);
        const canReadonly =
          machine?.agentCapabilities?.[res.agent]?.readonly === true;
        if (canReadonly && !lineageSet.has(res.agent)) {
          targetDeviceId = res.deviceId;
          targetRepoId = res.repoId;
          selectedAgent = res.agent;
          selectedProfileId = res.profile.profileId;
          selectedAccountHint = res.profile.account ?? null;
          break;
        }
      }
      // Pass 2: record an in-lineage fallback only when no external-lineage advisor profile resolves.
      if (!inLineageAdvisorProfile) {
        const fallbackRes = deps.profiles.resolveForDispatch({
          profileId: prof.profileId,
          repoRef,
          requestedMode: "readonly",
        });
        if (fallbackRes.ok && fallbackRes.online && !fallbackRes.draining && fallbackRes.deviceId===worker.deviceId && fallbackRes.repoId===worker.repoId) {
          const machine = deps.machines.get(fallbackRes.deviceId);
          const canReadonly =
            machine?.agentCapabilities?.[fallbackRes.agent]?.readonly === true;
          if (canReadonly) {
            inLineageAdvisorProfile = {
              deviceId: fallbackRes.deviceId,
              repoId: fallbackRes.repoId,
              agent: fallbackRes.agent,
              profileId: fallbackRes.profile.profileId,
              accountHint: fallbackRes.profile.account ?? null,
            };
          }
        }
      }
    }

    if (!targetDeviceId || !targetRepoId || !selectedAgent) {
      // A matching display name on another machine conveys no grant.
      const repoMatches = deps.repos.machinesHaving(repoRef).filter(m =>
        m.deviceId===worker.deviceId && m.repoId===worker.repoId);
      const isDraining = (deviceId: string) => Boolean(deps.isDeviceDraining?.(deviceId));
      // ADR-0035 review MF-12: always prefer healthy non-draining online machines over a draining
      // host (even the builder's own machine), falling back to a draining host only when all
      // matching online machines are draining.
      const orderedMatches = [...repoMatches].sort((a, b) => {
        const drainDiff = Number(isDraining(a.deviceId)) - Number(isDraining(b.deviceId));
        if (drainDiff !== 0) return drainDiff;
        return Number(b.deviceId === worker.deviceId) - Number(a.deviceId === worker.deviceId);
      });
      let fallbackSameAgent: { deviceId: string; repoId: string; agent: string } | null = null;
      let fallbackDrainingCross: { deviceId: string; repoId: string; agent: string } | null = null;
      let fallbackDrainingSame: { deviceId: string; repoId: string; agent: string } | null = null;
      for (const m of orderedMatches) {
        const machine = deps.machines.get(m.deviceId);
        if (!machine || !machine.online) continue;
        const candidate = selectCrossFamilyReadonlyAgent(machine, lineageSet);
        if (!candidate) continue;
        const draining = isDraining(m.deviceId);
        if (!draining) {
          if (!lineageSet.has(candidate)) {
            targetDeviceId = m.deviceId;
            targetRepoId = m.repoId;
            selectedAgent = candidate;
            break;
          }
          if (!fallbackSameAgent) {
            fallbackSameAgent = { deviceId: m.deviceId, repoId: m.repoId, agent: candidate };
          }
        } else {
          if (!lineageSet.has(candidate) && !fallbackDrainingCross) {
            fallbackDrainingCross = { deviceId: m.deviceId, repoId: m.repoId, agent: candidate };
          } else if (!fallbackDrainingSame) {
            fallbackDrainingSame = { deviceId: m.deviceId, repoId: m.repoId, agent: candidate };
          }
        }
      }
      if (!targetDeviceId) {
        if (inLineageAdvisorProfile) {
          targetDeviceId = inLineageAdvisorProfile.deviceId;
          targetRepoId = inLineageAdvisorProfile.repoId;
          selectedAgent = inLineageAdvisorProfile.agent;
          selectedProfileId = inLineageAdvisorProfile.profileId;
          selectedAccountHint = inLineageAdvisorProfile.accountHint;
        } else if (fallbackSameAgent) {
          targetDeviceId = fallbackSameAgent.deviceId;
          targetRepoId = fallbackSameAgent.repoId;
          selectedAgent = fallbackSameAgent.agent;
        } else if (fallbackDrainingCross) {
          targetDeviceId = fallbackDrainingCross.deviceId;
          targetRepoId = fallbackDrainingCross.repoId;
          selectedAgent = fallbackDrainingCross.agent;
        } else if (fallbackDrainingSame) {
          targetDeviceId = fallbackDrainingSame.deviceId;
          targetRepoId = fallbackDrainingSame.repoId;
          selectedAgent = fallbackDrainingSame.agent;
        }
      }
    }

    if (!targetDeviceId || !targetRepoId || !selectedAgent) {
      recordRejected("no_advisor_agent", `拒绝二诊顾问请求（no_advisor_agent）：当前没有在线且未限流的只读顾问引擎`);
      return;
    }

    const proposalId = `prop_${ulid()}`;
    const spawnedWorkerId = `w_${ulid()}`;
    const cmdId = `consult:${proposalId}`;
    const formattedPrompt = formatAdvisorConsultPrompt({
      parentWorkerId: args.workerId,
      parentAgent: worker.agent,
      question: args.question,
      triedAndRuledOut: args.triedAndRuledOut,
      relevantFiles: args.relevantFiles,
    });

    const advisorMachine = deps.machines.get(targetDeviceId);
    const advisorSlotPick = advisorMachine
      ? deps.cooldowns.pickSlot(advisorMachine, {
          agent: selectedAgent,
          requestedAccount: selectedAccountHint ?? "auto",
        })
      : ({ ok: true as const, slot: "default" });
    if (!advisorSlotPick.ok) {
      recordRejected("no_advisor_agent", `拒绝二诊顾问请求（no_advisor_agent）：目标引擎无可用未限流账号槽位`);
      return;
    }

    if (!deps.reserveAdvisor(args.workerId,proposalId,spawnedWorkerId)) {
      recordRejected("quota_exceeded","二诊超出原委托的授权范围或预算。");
      return;
    }
    const advisorAccount = toPersistedAccount(advisorSlotPick.slot);
    deps.workers.register({
      workerId: spawnedWorkerId,
      threadId: worker.threadId,
      deviceId: targetDeviceId,
      repoId: targetRepoId,
      agent: selectedAgent,
      account: advisorAccount,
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

    const machineName = advisorMachine?.name ?? targetDeviceId;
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
