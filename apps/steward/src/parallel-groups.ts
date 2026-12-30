import { resolveLaunchModelForTarget, validTaskModel } from "./dispatch-model.ts";
// Stage 4 (Migration 057): Multi-Topology Parallel Fan-Out (`split` | `pipeline` | `race`),
// Upfront `inScope` Conflict Detection, and Cross-Machine Pre-Merge Integration Trial.
import {
  detectInScopeOverlaps,
  isSafeOttoBranchName,
  MAX_PARALLEL_LEGS,
  MAX_RACE_LEGS,
  ulid,
  WorkerContractSchema,
  wrapPeerAgentMessage,
  type ParallelTopology,
  type PremergePatchLeg,
  type PremergeVerifyMessage,
  type PremergeVerifyPayload,
  type ReasoningEffort,
  type SkillVersionRef,
  type SquadRecipe,
  type SquadRecipeSpec,
  type WorkerContract,
} from "@isaac2ingrid/protocol";
import type { ExportWorkerPatchReadResult, PremergeVerifyReadResult } from "./connector-protocol.ts";
import { toPersistedAccount } from "./account-slots.ts";
import {
  checkThreadWriteBlocked,
  type BlockingDepSummary,
  type SendToWorkerInFlight,
} from "./dispatch-dep-gate.ts";
import {
  formatSkillRefsLabel,
  resolveDispatchSkills,
  resolveEffectiveSkillRoleId,
  type RepoContextPurpose,
  type ResolvedDispatchSkills,
} from "./dispatch-skills.ts";
import { classifyFanoutOrigin, evaluateRoleFanoutGuard } from "./fanout-guards.ts";
import type { Ledger } from "./ledger.ts";
import { isGateHoldingParallelBarrier } from "./quality-gates.ts";
import { collectRepoSlugsForMatch, mergeRecipeIntoContract, selectRecipeForDispatch } from "./recipes.ts";
import { askUserCard } from "./report-template.ts";
import type { SqlExecutor } from "./schema.ts";
import { escapeMarkers } from "./wake-text.ts";

export interface DispatchPlanLegInput {
  legId: string;
  prompt: string;
  profile?: string;
  machineHint?: string;
  agent?: string;
  account?: string;
  recipe?: SquadRecipe;
  contract?: WorkerContract;
  skillSlugs?: string[];
}

export interface DispatchPlanInput {
  topology: ParallelTopology;
  repoRef: string;
  threadId?: string;
  newTitle?: string;
  goal?: string;
  architectPrompt?: string;
  architectProfile?: string;
  architectMachineHint?: string;
  architectAgent?: string;
  architectSkillSlugs?: string[];
  legs: DispatchPlanLegInput[];
  verifyCommands?: string[];
  integrationMachineHint?: string;
  keepBranchName?: string;
  ownerRoleId?: string;
  fromRoleSession?: boolean;
  /** Skip merging recipe skillSlugs when caller already froze expectedSkillVersions. */
  skipRecipeSkills?: boolean;
  provenance: string;
  runKind?: string;
  operationId?: string;
  cmdId: string;
  createdFromMsg?: string | null;
}

export type DispatchPlanOutcome =
  | {
      kind: "dispatched";
      groupId: string;
      topology: ParallelTopology;
      threadId: string;
      status: ParallelGroupStatus;
      created: boolean;
      architectWorkerId?: string;
      legs: Array<{ legId: string; workerId: string; agent: string; machineName: string }>;
    }
  | {
      kind: "refused";
      reason: string;
      error?: "blocked_by_dependencies";
      blocking?: BlockingDepSummary[];
    };

export interface StoredPendingPlanLeg {
  legId: string;
  prompt: string;
  deviceId: string;
  machineName: string;
  repoId: string;
  agent: string;
  model?: string | null;
  modelSource?: "agent-default" | "task-default" | "override";
  requestedAccount?: string | null;
  profileId?: string;
  reasoningEffort?: ReasoningEffort;
  recipe?: SquadRecipe;
  recipeSpec?: SquadRecipeSpec | null;
  recipeSource?: "explicit" | "auto" | "default";
  recipeReason?: string | null;
  contract?: WorkerContract;
  skillPromptBlock?: string;
  skillRefs?: SkillVersionRef[];
}

export type ParallelGroupStatus =
  | "awaiting_architect"
  | "running"
  | "premerging"
  | "completed"
  | "failed"
  | "escalated"
  | "cancelled";

export interface ParallelGroupRow {
  groupId: string;
  threadId: string;
  repoRef: string;
  topology: ParallelTopology;
  status: ParallelGroupStatus;
  architectWorkerId: string | null;
  legWorkerIds: string[];
  pendingLegs: StoredPendingPlanLeg[];
  verifyCommands: string[];
  keepBranchName: string | null;
  integrationDeviceId: string | null;
  integrationRepoId: string | null;
  baseSha: string | null;
  premergeResult: PremergeVerifyPayload | null;
  winnerWorkerId: string | null;
  integrationAttempts: number;
  createdAt: number;
  premergeStartedAt: number | null;
  completedAt: number | null;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== "string" || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseJsonObj<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function viewParallelGroup(r: Record<string, unknown>): ParallelGroupRow {
  const topRaw = String(r.topology ?? "split");
  const topology: ParallelTopology =
    topRaw === "pipeline" || topRaw === "race" ? topRaw : "split";
  const stRaw = String(r.status ?? "running");
  const status: ParallelGroupStatus =
    stRaw === "awaiting_architect" ||
    stRaw === "running" ||
    stRaw === "premerging" ||
    stRaw === "completed" ||
    stRaw === "failed" ||
    stRaw === "escalated" ||
    stRaw === "cancelled"
      ? stRaw
      : "running";
  return {
    groupId: String(r.groupId),
    threadId: String(r.threadId),
    repoRef: String(r.repoRef),
    topology,
    status,
    architectWorkerId: typeof r.architectWorkerId === "string" && r.architectWorkerId ? r.architectWorkerId : null,
    legWorkerIds: parseJsonArray<string>(r.legWorkerIdsJson),
    pendingLegs: parseJsonArray<StoredPendingPlanLeg>(r.pendingLegsJson),
    verifyCommands: parseJsonArray<string>(r.verifyCommandsJson),
    keepBranchName: typeof r.keepBranchName === "string" && r.keepBranchName ? r.keepBranchName : null,
    integrationDeviceId: typeof r.integrationDeviceId === "string" && r.integrationDeviceId ? r.integrationDeviceId : null,
    integrationRepoId: typeof r.integrationRepoId === "string" && r.integrationRepoId ? r.integrationRepoId : null,
    baseSha: typeof r.baseSha === "string" && r.baseSha ? r.baseSha : null,
    premergeResult: parseJsonObj<PremergeVerifyPayload>(r.premergeResultJson),
    winnerWorkerId: typeof r.winnerWorkerId === "string" && r.winnerWorkerId ? r.winnerWorkerId : null,
    integrationAttempts: typeof r.integrationAttempts === "number" ? r.integrationAttempts : 0,
    createdAt: Number(r.createdAt),
    premergeStartedAt: typeof r.premergeStartedAt === "number" ? r.premergeStartedAt : null,
    completedAt: typeof r.completedAt === "number" ? r.completedAt : null,
  };
}

export function formatIntegrationRepairEnvelope(args: {
  groupId: string;
  conflictFiles?: string[];
  failedCommand?: string;
  commandOutputTail?: string;
  summary: string;
}): string {
  const lines = [
    `并行分片预合并集成试跑（group=${args.groupId}）未通过：${args.summary}`,
  ];
  if (args.conflictFiles && args.conflictFiles.length > 0) {
    lines.push(
      `- 冲突文件：${args.conflictFiles.join(", ")}。请检查这些文件的边界改动，避免触碰共享公共行或超出你的 inScope。`,
    );
  }
  if (args.failedCommand) {
    lines.push(`- 集成验证命令失败：\`${args.failedCommand}\``);
    if (args.commandOutputTail) {
      lines.push(`  输出尾部：\n${args.commandOutputTail.slice(-1400)}`);
    }
  }
  lines.push(
    '请在当前工作树中修复上述集成问题并重新调用 `report(status: "done", ...)` 汇报。',
  );
  return wrapPeerAgentMessage({
    kind: "integration",
    body: lines.join("\n"),
  });
}

function formatRaceDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m${rem}s` : `${min}m`;
}

export function buildRaceComparisonCard(args: {
  threadTitle: string;
  groupId: string;
  candidates: Array<{
    workerId: string;
    label: string;
    summary: string;
    branch: string | null;
    git?: { filesChanged?: number; insertions?: number; deletions?: number } | null;
    gateReceipt?: { passed: boolean; summary: string; commandsCount?: number } | null;
    durationMs?: number | null;
  }>;
}) {
  const summaryLines = args.candidates.map((c, idx) => {
    const metrics: string[] = [];
    if (c.git && (c.git.filesChanged || c.git.insertions || c.git.deletions)) {
      metrics.push(`${c.git.filesChanged ?? 0} 文件 +${c.git.insertions ?? 0}/-${c.git.deletions ?? 0}`);
    }
    if (c.gateReceipt) {
      const cmdPart = typeof c.gateReceipt.commandsCount === "number" ? `(${c.gateReceipt.commandsCount}条)` : "";
      metrics.push(`门禁${c.gateReceipt.passed ? "通过" : "未通过"}${cmdPart}`);
    }
    const dur = formatRaceDuration(c.durationMs);
    if (dur) metrics.push(`耗时 ${dur}`);
    const metricSuffix = metrics.length > 0 ? ` [${metrics.join(" | ")}]` : "";
    return `${idx + 1}. ${c.label}${c.branch ? ` (${c.branch})` : ""}${metricSuffix}：${c.summary.slice(0, 140)}`;
  });
  return askUserCard({
    threadTitle: args.threadTitle,
    question: `并行赛马（${args.candidates.length} 路独立实现）已全部完成，请选择采纳哪一路方案作为主分支基线：\n${summaryLines.join("\n")}`,
    buttons: args.candidates.slice(0, 3).map((c, idx) => ({
      label: `采纳方案 ${idx + 1} (${c.label})`,
      action: `racepick:${args.groupId}:${c.workerId}`,
      ...(idx === 0 ? { primary: true } : {}),
    })),
  });
}

export function formatParallelGroupWake(args: {
  group: ParallelGroupRow;
  threadTitle: string;
  headline: string;
  legSummaries: Array<{
    workerId: string;
    agent: string;
    machineName: string;
    status: string;
    summary: string;
    branch: string | null;
  }>;
}): string {
  const legLines = args.legSummaries.map(
    (l, i) =>
      `- 分片 ${i + 1} ${l.workerId} (${l.agent}@${l.machineName}${l.branch ? ` · ${l.branch}` : ""}) [${l.status}]：${escapeMarkers(l.summary)}`,
  );
  return [
    `⟦event parallel_group_ready groupId=${args.group.groupId} topology=${args.group.topology} status=${args.group.status} threadId=${args.group.threadId}⟧`,
    `Thread：${args.group.threadId}「${escapeMarkers(args.threadTitle)}」`,
    `状态结论：${escapeMarkers(args.headline)}`,
    ...legLines,
  ].join("\n");
}

export function createParallelGroups(deps: { sql: SqlExecutor; now: () => number }) {
  const { sql, now } = deps;

  return {
    create(input: {
      groupId?: string;
      threadId: string;
      repoRef: string;
      topology: ParallelTopology;
      status: ParallelGroupStatus;
      architectWorkerId?: string | null;
      legWorkerIds?: string[];
      pendingLegs?: StoredPendingPlanLeg[];
      verifyCommands?: string[];
      keepBranchName?: string | null;
      integrationDeviceId?: string | null;
      integrationRepoId?: string | null;
    }): ParallelGroupRow {
      const groupId = input.groupId ?? `pgrp_${ulid()}`;
      const ts = now();
      sql`
        INSERT INTO sh_parallel_group (
          groupId, threadId, repoRef, topology, status, architectWorkerId,
          legWorkerIdsJson, pendingLegsJson, verifyCommandsJson, keepBranchName,
          integrationDeviceId, integrationRepoId, baseSha, premergeResultJson,
          winnerWorkerId, integrationAttempts, createdAt, premergeStartedAt, completedAt
        )
        VALUES (
          ${groupId}, ${input.threadId}, ${input.repoRef}, ${input.topology}, ${input.status},
          ${input.architectWorkerId ?? null},
          ${JSON.stringify(input.legWorkerIds ?? [])},
          ${input.pendingLegs ? JSON.stringify(input.pendingLegs) : null},
          ${input.verifyCommands ? JSON.stringify(input.verifyCommands) : null},
          ${input.keepBranchName ?? null},
          ${input.integrationDeviceId ?? null},
          ${input.integrationRepoId ?? null},
          NULL, NULL, NULL, 0, ${ts}, ${input.status === "premerging" ? ts : null}, NULL
        )
      `;
      return this.get(groupId)!;
    },

    get(groupId: string): ParallelGroupRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_parallel_group WHERE groupId = ${groupId}
      `[0];
      return row ? viewParallelGroup(row) : null;
    },

    listByThread(threadId: string): ParallelGroupRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_parallel_group WHERE threadId = ${threadId} ORDER BY createdAt ASC, groupId ASC
      `.map(viewParallelGroup);
    },

    listActive(): ParallelGroupRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_parallel_group
        WHERE status IN ('awaiting_architect', 'running', 'premerging')
        ORDER BY createdAt ASC, groupId ASC
      `.map(viewParallelGroup);
    },

    findActiveByWorker(workerId: string): ParallelGroupRow | null {
      return (
        this.listActive().find(
          (g) => g.architectWorkerId === workerId || g.legWorkerIds.includes(workerId),
        ) ?? null
      );
    },

    reopenStalePremerge(groupId: string): boolean {
      sql`
        UPDATE sh_parallel_group
        SET status = 'running'
        WHERE groupId = ${groupId} AND status = 'premerging'
      `;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },

    /** ADR-0013 §3.5: CAS cancel by ID across active statuses so late premerge_verify cannot overwrite. */
    cancel(groupId: string): ParallelGroupRow | null {
      const ts = now();
      sql`
        UPDATE sh_parallel_group
        SET status = 'cancelled', completedAt = ${ts}
        WHERE groupId = ${groupId} AND status IN ('awaiting_architect', 'running', 'premerging')
      `;
      if (sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes === 0) {
        return null;
      }
      return this.get(groupId);
    },

    cancelActiveForThread(threadId: string): string[] {
      const active = this.listByThread(threadId).filter(
        (g) => g.status === "awaiting_architect" || g.status === "running" || g.status === "premerging",
      );
      if (active.length === 0) return [];
      const ts = now();
      sql`
        UPDATE sh_parallel_group
        SET status = 'failed', completedAt = ${ts}
        WHERE threadId = ${threadId} AND status IN ('awaiting_architect', 'running', 'premerging')
      `;
      return active.map((g) => g.groupId);
    },

    activatePipelineLegs(groupId: string, legWorkerIds: string[]): ParallelGroupRow | null {
      sql`
        UPDATE sh_parallel_group
        SET status = 'running',
            legWorkerIdsJson = ${JSON.stringify(legWorkerIds)},
            pendingLegsJson = NULL
        WHERE groupId = ${groupId} AND status = 'awaiting_architect'
      `;
      if (sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes === 0) {
        return null;
      }
      return this.get(groupId);
    },

    claimPremerge(groupId: string): boolean {
      const ts = now();
      sql`
        UPDATE sh_parallel_group
        SET status = 'premerging',
            integrationAttempts = integrationAttempts + 1,
            premergeStartedAt = ${ts}
        WHERE groupId = ${groupId} AND status = 'running'
      `;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },

    deferPremergeForDrain(groupId: string): void {
      sql`
        UPDATE sh_parallel_group
        SET integrationAttempts = MAX(0, integrationAttempts - 1)
        WHERE groupId = ${groupId} AND status = 'premerging'
      `;
    },

    reopenRunningAfterRepair(groupId: string, premergeResult: PremergeVerifyPayload): boolean {
      // N8: CAS on status='premerging' so escape-hatch cancellation can never be reverted.
      sql`
        UPDATE sh_parallel_group
        SET status = 'running',
            premergeResultJson = ${JSON.stringify(premergeResult)}
        WHERE groupId = ${groupId} AND status = 'premerging'
      `;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },

    complete(
      groupId: string,
      patch: {
        status: "completed" | "failed" | "escalated";
        baseSha?: string | null;
        premergeResult?: PremergeVerifyPayload | null;
        winnerWorkerId?: string | null;
      },
    ): ParallelGroupRow | null {
      const ts = now();
      // N8: CAS on active statuses so an in-flight premerge finishing after cancellation cannot overwrite terminal state.
      sql`
        UPDATE sh_parallel_group
        SET status = ${patch.status},
            baseSha = COALESCE(${patch.baseSha ?? null}, baseSha),
            premergeResultJson = COALESCE(${patch.premergeResult ? JSON.stringify(patch.premergeResult) : null}, premergeResultJson),
            winnerWorkerId = COALESCE(${patch.winnerWorkerId ?? null}, winnerWorkerId),
            completedAt = ${ts}
        WHERE groupId = ${groupId} AND status IN ('awaiting_architect', 'running', 'premerging')
      `;
      if (sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes === 0) {
        return null;
      }
      return this.get(groupId);
    },

    setWinner(groupId: string, winnerWorkerId: string): ParallelGroupRow | null {
      sql`
        UPDATE sh_parallel_group
        SET winnerWorkerId = ${winnerWorkerId},
            status = 'completed',
            completedAt = COALESCE(completedAt, ${now()})
        WHERE groupId = ${groupId} AND status != 'cancelled' AND winnerWorkerId IS NULL
      `;
      if (sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes === 0) {
        return null;
      }
      return this.get(groupId);
    },
  };
}

// ─── Stage 4 Orchestration Execution Engine ──────────────────────────────────

export interface ParallelOrchestratorDeps {
  ledger: Ledger;
  agentModelDefault?: (deviceId: string, agent: string) => string | null;
  buildRepoContextPrefix: (
    repoId: string,
    deviceId: string,
    skillCtx: { purpose: RepoContextPurpose; resolved?: ResolvedDispatchSkills },
  ) => string;
  enqueueCommand: (
    deviceId: string,
    kind: string,
    args: Record<string, unknown>,
    opts: { workerId?: string; notAfter?: number | null; cmdId?: string; held?: boolean },
  ) => Promise<{ cmdId: string }>;
  sendText: (text: string, threadId?: string | null) => Promise<void>;
  sendCard: (card: unknown, threadId: string, id?: string) => Promise<void>;
  sendToWorker: (input: {
    workerId: string;
    text: string;
    intent: "now" | "after" | "auto";
    provenance: string;
    cmdId: string;
    inFlight?: SendToWorkerInFlight;
  }) => Promise<{ kind: string; reason?: string }>;
  interruptWorker?: (input: {
    workerId: string;
    provenance: string;
    cmdId: string;
  }) => Promise<{ kind: string; reason?: string }>;
  isDeviceOnline?: (deviceId: string) => boolean;
  isDeviceDraining?: (deviceId: string) => boolean;
  exportWorkerPatch?: (
    deviceId: string,
    args: { workerId: string; maxBytes?: number },
  ) => Promise<ExportWorkerPatchReadResult>;
  premergeVerify?: (
    deviceId: string,
    args: Omit<PremergeVerifyMessage, "t" | "id">,
  ) => Promise<PremergeVerifyReadResult>;
  drainWakesAndNotices?: () => void;
}

function resolveLegTarget(
  ledger: Ledger,
  repoRef: string,
  leg: DispatchPlanLegInput,
  mode: "write" | "readonly",
  opts?: {
    isDeviceOnline?: (deviceId: string) => boolean;
    isDeviceDraining?: (deviceId: string) => boolean;
    agentModelDefault?: (deviceId: string, agent: string) => string | null;
    allocatedByDevice?: Map<string, number>;
    threadLabels?: ReadonlyArray<string>;
    externalRef?: string | null;
  },
): { ok: true; resolved: StoredPendingPlanLeg; recipeSkillSlugs?: string[] } | { ok: false; reason: string } {
  const isOnline = (deviceId: string, dbOnline: boolean): boolean =>
    (opts?.isDeviceOnline ? opts.isDeviceOnline(deviceId) && dbOnline : dbOnline) &&
    !opts?.isDeviceDraining?.(deviceId);
  let validatedContract: WorkerContract | undefined;
  if (leg.contract !== undefined) {
    const parsed = WorkerContractSchema.safeParse(leg.contract);
    if (!parsed.success) {
      return {
        ok: false,
        reason: `分片 ${leg.legId} 的 contract 格式不合法：${parsed.error.issues[0]?.message ?? "invalid"}`,
      };
    }
    validatedContract = parsed.data;
  }
  let effectiveRecipe: SquadRecipe | undefined;
  let recipeSpec: SquadRecipeSpec | null = null;
  let recipeSource: "explicit" | "auto" | "default" = "default";
  let recipeReason: string | null = null;
  const repoRows = ledger.repos.machinesHaving(repoRef);
  const hintLower = leg.machineHint?.trim().toLowerCase();
  const hintRows = hintLower
    ? repoRows.filter((row) => {
        const m = ledger.machines.get(row.deviceId);
        return row.deviceId.toLowerCase() === hintLower || (m?.name.toLowerCase() ?? "") === hintLower;
      })
    : repoRows;
  const earlyRows = hintRows.length > 0 ? hintRows : repoRows;
  if (leg.recipe !== undefined || (mode === "write" && !leg.profile && !leg.agent)) {
    const sel = selectRecipeForDispatch(ledger.recipes, {
      explicitRecipe: leg.recipe,
      repoId: earlyRows[0]?.repoId ?? null,
      repoSlugs: collectRepoSlugsForMatch(ledger.repos, earlyRows),
      threadLabels: opts?.threadLabels ?? [],
      externalRef: opts?.externalRef ?? null,
      inScopePaths: validatedContract?.inScope ?? [],
    });
    if (!sel.ok) {
      return { ok: false, reason: `分片 ${leg.legId}：${sel.error}` };
    }
    effectiveRecipe = sel.recipeId;
    recipeSpec = sel.spec;
    recipeSource = sel.source;
    recipeReason = sel.reason;
  }
  const effectiveProfile =
    leg.profile ?? (!leg.agent && mode === "write" ? recipeSpec?.buildStage.builderProfileId ?? undefined : undefined);

  const finalizeWriteRecipeForTarget = (targetRepoId: string, targetDeviceId: string) => {
    if (mode === "write" && leg.recipe === undefined) {
      const repoSummary = ledger.repos.get(targetRepoId, targetDeviceId);
      const sel = selectRecipeForDispatch(ledger.recipes, {
        repoId: targetRepoId,
        repoSlugs: collectRepoSlugsForMatch(ledger.repos, [
          { repoId: targetRepoId, ...(repoSummary?.name ? { repoName: repoSummary.name } : {}) },
        ]),
        threadLabels: opts?.threadLabels ?? [],
        externalRef: opts?.externalRef ?? null,
        inScopePaths: validatedContract?.inScope ?? [],
      });
      if (sel.ok) {
        effectiveRecipe = sel.recipeId;
        recipeSpec = sel.spec;
        recipeSource = sel.source;
        recipeReason = sel.reason;
      }
    }
    const finalContract =
      mode === "write" && recipeSpec ? mergeRecipeIntoContract(recipeSpec, validatedContract) : validatedContract;
    const finalRecipeSkills =
      mode === "write" && recipeSpec?.buildStage.skillSlugs && recipeSpec.buildStage.skillSlugs.length > 0
        ? recipeSpec.buildStage.skillSlugs
        : undefined;
    return { finalContract, finalRecipeSkills };
  };

  if (effectiveProfile) {
    const profRes = ledger.profiles.resolveForDispatch({
      profileId: effectiveProfile,
      repoRef,
      requestedMode: mode,
      strictWriteMode: mode === "write",
      machineHint: leg.machineHint ?? null,
      isDeviceDraining: opts?.isDeviceDraining,
    });
    if (!profRes.ok) return { ok: false, reason: `分片 ${leg.legId}：${profRes.reason}` };
    if (profRes.mode !== mode) {
      return {
        ok: false,
        reason: `分片 ${leg.legId} 画像「${profRes.profile.profileId}」锁定为 ${profRes.mode} 模式，不能以 ${mode} 模式派发。`,
      };
    }
    if (!isOnline(profRes.deviceId, profRes.online) || profRes.draining) {
      return { ok: false, reason: `分片 ${leg.legId} 目标机器「${profRes.machineName}」当前不在线或正在排水维护。` };
    }
    const targetMachine = ledger.machines.get(profRes.deviceId);
    if (!targetMachine) return { ok: false, reason: `分片 ${leg.legId} 目标机器已不存在。` };
    const selection = resolveLaunchModelForTarget(targetMachine, {
      agent: profRes.agent, model: profRes.model, legId: leg.legId,
    }, opts?.agentModelDefault);
    if (!selection.ok) return selection;
    const { model: effectiveLegModel, modelSource: effectiveLegModelSource } = selection;
    const effectiveLegAccount = leg.account ?? profRes.account ?? null;
    if (leg.account) {
      const explicitCheck = ledger.cooldowns.hasAvailableSlot(profRes.deviceId, profRes.agent, {
        model: effectiveLegModel,
        requestedAccount: leg.account,
      });
      if (!explicitCheck.ok) {
        return { ok: false, reason: `分片 ${leg.legId}：${explicitCheck.reason}` };
      }
    }
    const { finalContract, finalRecipeSkills } = finalizeWriteRecipeForTarget(profRes.repoId, profRes.deviceId);
    return {
      ok: true,
      ...(finalRecipeSkills ? { recipeSkillSlugs: finalRecipeSkills } : {}),
      resolved: {
        legId: leg.legId,
        prompt: leg.prompt.trim(),
        deviceId: profRes.deviceId,
        machineName: profRes.machineName,
        repoId: profRes.repoId,
        agent: profRes.agent,
        ...(effectiveLegModel && effectiveLegModelSource
          ? { model: effectiveLegModel, modelSource: effectiveLegModelSource }
          : {}),
        ...(effectiveLegAccount ? { requestedAccount: effectiveLegAccount } : {}),
        profileId: profRes.profile.profileId,
        ...(profRes.reasoningEffort ? { reasoningEffort: profRes.reasoningEffort } : {}),
        ...(effectiveRecipe ? { recipe: effectiveRecipe, recipeSpec, recipeSource, recipeReason } : {}),
        ...(finalContract ? { contract: finalContract } : {}),
      },
    };
  }

  const agent = leg.agent ?? "pi";
  const hint = leg.machineHint?.trim().toLowerCase();
  const lookupCooldown = ledger.cooldowns.activeLookup();
  const candidates = ledger.repos
    .machinesHaving(repoRef)
    .map((r) => ({ ...r, machine: ledger.machines.get(r.deviceId) }))
    .filter((c) => {
      if (!c.machine || !isOnline(c.deviceId, c.machine.online)) return false;
      if (!c.machine.agents.includes(agent)) return false;
      if (hint && c.deviceId.toLowerCase() !== hint && c.machine.name.toLowerCase() !== hint) {
        return false;
      }
      const candidateModel = validTaskModel(c.machine, agent, opts?.agentModelDefault);
      if (
        !ledger.cooldowns.hasAvailableSlotOnMachine(c.machine, agent, {
          model: candidateModel,
          requestedAccount: leg.account,
          activeCooldown: lookupCooldown,
        }).ok
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const allocA = opts?.allocatedByDevice?.get(a.deviceId) ?? 0;
      const allocB = opts?.allocatedByDevice?.get(b.deviceId) ?? 0;
      const freeA = a.machine!.maxWorkers - ledger.machines.runningCount(a.deviceId) - allocA;
      const freeB = b.machine!.maxWorkers - ledger.machines.runningCount(b.deviceId) - allocB;
      return freeB - freeA || a.deviceId.localeCompare(b.deviceId);
    });

  if (candidates.length === 0) {
    return {
      ok: false,
      reason: `分片 ${leg.legId} 未找到在线且支持 agent「${agent}」的机器（仓库「${repoRef}」${leg.machineHint ? `，指定机器「${leg.machineHint}」` : ""}）。`,
    };
  }
  const picked = candidates[0]!;
  const pickedDefaultModel = validTaskModel(picked.machine!, agent, opts?.agentModelDefault);
  const { finalContract, finalRecipeSkills } = finalizeWriteRecipeForTarget(picked.repoId, picked.deviceId);
  return {
    ok: true,
    ...(finalRecipeSkills ? { recipeSkillSlugs: finalRecipeSkills } : {}),
    resolved: {
      legId: leg.legId,
      prompt: leg.prompt.trim(),
      deviceId: picked.deviceId,
      machineName: picked.machine!.name,
      repoId: picked.repoId,
      agent,
      ...(pickedDefaultModel ? { model: pickedDefaultModel, modelSource: "task-default" as const } : {}),
      ...(leg.account ? { requestedAccount: leg.account } : {}),
      ...(effectiveRecipe ? { recipe: effectiveRecipe, recipeSpec, recipeSource, recipeReason } : {}),
      ...(finalContract ? { contract: finalContract } : {}),
    },
  };
}

/**
 * Two-phase atomic leg launcher:
 * Phase 1 (`prepare`): synchronously pre-allocates workerIds and registers every leg worker in SQLite
 * so `sh_parallel_group.legWorkerIdsJson` and `activeCountForRole` reflect all legs BEFORE any await.
 * Phase 2 (`enqueue`): asynchronously enqueues `start_worker` commands; if `cancel_fanout` cancels
 * the group mid-loop, immediately stops enqueuing remaining legs and interrupts already-enqueued legs.
 */
interface PreparedParallelLegLaunch {
  legId: string;
  workerId: string;
  deviceId: string;
  repoId: string;
  agent: string;
  account: string | null;
  slotLabel: string;
  machineName: string;
  legCmdId: string;
  fullPrompt: string;
  validModel: string | null;
  modelSource: "agent-default" | "task-default" | "override";
  reasoningEffort?: ReasoningEffort;
  contract?: WorkerContract;
}

function prepareAndRegisterParallelWriteLegs(
  deps: ParallelOrchestratorDeps,
  args: {
    groupId: string;
    topology: ParallelTopology;
    legs: StoredPendingPlanLeg[];
    cmdPrefix: string;
    blueprintContent?: string | null;
    blueprintArtifactId?: string | null;
    preallocatedWorkerIds: string[];
    /** Transactional precondition (e.g. create group or CAS activate pipeline) run after all slots pass. */
    onBeforeRegister: () => string | null;
  },
): { ok: true; prepared: PreparedParallelLegLaunch[] } | { ok: false; skipped?: true; reason: string } {
  const txRes = deps.ledger.tx(() => {
    const legRole = args.topology === "race" ? "race_leg" : "split_leg";
    const batch = deps.ledger.cooldowns.createBatchPicker();
    const resolved: Array<{
      leg: StoredPendingPlanLeg;
      workerId: string;
      legCmdId: string;
      validModel: string | null;
      modelSource: "agent-default" | "task-default" | "override";
      chosenSlot: string;
      chosenAccount: string | null;
    }> = [];

    for (let i = 0; i < args.legs.length; i++) {
      const leg = args.legs[i]!;
      const workerId = args.preallocatedWorkerIds[i]!;
      const legCmdId = `${args.cmdPrefix}:leg${i}`;
      const machine = batch.getMachine(leg.deviceId);
      if (!machine) {
        return {
          ok: false as const,
          reason: `并行分片「${leg.legId}」目标机器 ${leg.deviceId} 已不存在，拒绝启动。`,
        };
      }
      const modelRes = resolveLaunchModelForTarget(machine, leg, deps.agentModelDefault);
      if (!modelRes.ok) {
        return { ok: false as const, reason: modelRes.reason };
      }
      const validModel = modelRes.model;
      const modelSource = modelRes.modelSource;

      const slotPick = batch.pick(machine, {
        agent: leg.agent,
        model: validModel,
        requestedAccount: leg.requestedAccount ?? "auto",
      });
      if (!slotPick.ok) {
        return {
          ok: false as const,
          reason: `并行分片「${leg.legId}」无法选定账号槽位：${slotPick.reason}`,
        };
      }
      const chosenSlot = slotPick.slot;
      const chosenAccount = toPersistedAccount(chosenSlot);
      resolved.push({ leg, workerId, legCmdId, validModel, modelSource, chosenSlot, chosenAccount });
    }

    const threadId = args.onBeforeRegister();
    if (!threadId) {
      return { ok: false as const, skipped: true as const, reason: "parallel group precondition skipped" };
    }

    for (const { leg, workerId, legCmdId, validModel, modelSource, chosenAccount } of resolved) {
      deps.ledger.workers.register({
        workerId,
        threadId,
        deviceId: leg.deviceId,
        repoId: leg.repoId,
        agent: leg.agent,
        account: chosenAccount,
        mode: "write",
        cmdId: legCmdId,
        hasWorktree: true,
        requestedModel: validModel,
        modelSource,
        profileId: leg.profileId ?? null,
        blueprintArtifactId: args.blueprintArtifactId ?? null,
        recipe: leg.recipe ?? null,
        recipeSpec: leg.recipeSpec ?? null,
        contract: leg.contract ?? null,
        groupId: args.groupId,
        legRole,
        workerRelation: "parallel_leg",
      });
      deps.ledger.threads.addRepo(threadId, leg.repoId);
    }
    return { ok: true as const, resolved };
  });

  if (!txRes.ok) return txRes;

  // Assemble leg prompts outside the SQLite write lock (zero wasted work on slot/precondition failure).
  const bpBlock = args.blueprintContent
    ? `【前序架构与调研蓝图${args.blueprintArtifactId ? `（${args.blueprintArtifactId}）` : ""}】\n${args.blueprintContent}\n【/前序架构与调研蓝图】\n\n`
    : "";
  const prepared: PreparedParallelLegLaunch[] = txRes.resolved.map(
    ({ leg, workerId, legCmdId, validModel, modelSource, chosenSlot, chosenAccount }) => {
      const repoContext = deps.buildRepoContextPrefix(leg.repoId, leg.deviceId, {
        purpose: "leg",
        ...(leg.skillPromptBlock
          ? {
              resolved: {
                skills: [],
                refs: leg.skillRefs ?? [],
                promptBlock: leg.skillPromptBlock,
                totalBytes: 0,
              },
            }
          : {}),
      });
      const visualGuidance = leg.contract?.requireVisualReport
        ? [
            "【可视化报告与决策页指引（ADR-0017）】",
            "- 本任务契约开启了 `requireVisualReport`：必须在 `report` 中附带 `htmlPath`（`html_report`）及截图证据（`screenshots`）。",
            "- 仅在真正需要 Owner 拍板且超出职责范围时使用 `htmlKind: \"html_decision\"`（需搭配 `status: \"needs_decision\"` 与 2..6 项 `decisionOptions`）；提问窗口内 Steward 可自行作答。",
          ].join("\n") + "\n\n"
        : "";
      const scopeReminder =
        leg.contract?.inScope && leg.contract.inScope.length > 0
          ? `【并行分片边界（${leg.legId}）】仅允许修改：${leg.contract.inScope.join(", ")}${
              leg.contract.doNotEdit?.length ? `；严禁修改：${leg.contract.doNotEdit.join(", ")}` : ""
            }\n\n`
          : "";
      const body = `${visualGuidance}${bpBlock}${scopeReminder}${leg.prompt}`;
      const fullPrompt = repoContext ? `${repoContext}\n\n${body}` : body;
      return {
        legId: leg.legId,
        workerId,
        deviceId: leg.deviceId,
        repoId: leg.repoId,
        agent: leg.agent,
        account: chosenAccount,
        slotLabel: chosenSlot,
        machineName: leg.machineName,
        legCmdId,
        fullPrompt,
        validModel,
        modelSource,
        ...(leg.reasoningEffort ? { reasoningEffort: leg.reasoningEffort } : {}),
        ...(leg.contract ? { contract: leg.contract } : {}),
      };
    },
  );
  return { ok: true, prepared };
}

async function enqueuePreparedParallelWriteLegs(
  deps: ParallelOrchestratorDeps,
  args: {
    groupId: string;
    threadId: string;
    cmdPrefix: string;
    prepared: PreparedParallelLegLaunch[];
  },
): Promise<Array<{ legId: string; workerId: string; agent: string; machineName: string }>> {
  const spawned: Array<{ legId: string; workerId: string; agent: string; machineName: string }> = [];
  const enqueuedSet = new Set<string>();

  // SOL-M3 + S1: On owner cancel, settle un-enqueued legs quietly (`settleWithdrawnStart`,
  // zero failure pushes/wakes); on enqueue throw, mark them `start_failed` so quota releases
  // immediately and real failure surfaces, interrupting only legs that were actually enqueued.
  const cleanupUnenqueuedAndInterrupt = async (
    reason: string,
    opts: { quietWithdraw: boolean },
  ): Promise<void> => {
    for (const leg of args.prepared) {
      if (!enqueuedSet.has(leg.workerId)) {
        if (opts.quietWithdraw) {
          deps.ledger.workers.settleWithdrawnStart(leg.workerId);
        } else {
          deps.ledger.workers.markStartFailed(leg.workerId, leg.legCmdId, reason);
        }
      }
    }
    if (deps.interruptWorker) {
      for (const wid of enqueuedSet) {
        const w = deps.ledger.workers.get(wid);
        if (w && (w.state === "queued" || w.state === "starting" || w.state === "running" || w.state === "recovering")) {
          await deps.interruptWorker({
            workerId: wid,
            provenance: `system:cancel:${args.groupId}`,
            cmdId: `${args.cmdPrefix}:latecancel:${wid}`,
          });
        }
      }
    }
  };

  try {
    for (const leg of args.prepared) {
      if (deps.ledger.parallelGroups.get(args.groupId)?.status === "cancelled") {
        break;
      }
      if (deps.ledger.isThreadTakenOver(args.threadId)) throw new Error("owner_takeover");
      const roleId = deps.ledger.threads.get(args.threadId)?.ownerRoleId;
      const playbook = roleId && deps.ledger.roles.get(roleId)?.playbookRevision
        ? deps.ledger.playbook.load(roleId,leg.workerId) : "";
      const legDraining = Boolean(deps.isDeviceDraining?.(leg.deviceId));
      if (legDraining) {
        deps.ledger.workers.setQueuedForDrain(leg.workerId);
      }
      const { cmdId: finalCmdId } = await deps.enqueueCommand(
        leg.deviceId,
        "start_worker",
        {
          workerId: leg.workerId,
          threadId: args.threadId,
          repoId: leg.repoId,
          mode: "write",
          prompt: playbook + leg.fullPrompt,
          ...(leg.agent !== "pi" ? { agent: leg.agent } : {}),
          ...(leg.account ? { account: leg.account } : {}),
          ...(leg.validModel ? { model: leg.validModel, modelSource: leg.modelSource } : {}),
          ...(leg.reasoningEffort ? { reasoningEffort: leg.reasoningEffort } : {}),
          ...(leg.contract ? { contract: leg.contract } : {}),
        },
        {
          workerId: leg.workerId,
          cmdId: leg.legCmdId,
          ...(legDraining ? { held: true, holdReason: "machine_draining" as const, notAfter: null } : {}),
        },
      );
      deps.ledger.workers.setCmdId(leg.workerId, finalCmdId);
      enqueuedSet.add(leg.workerId);
      spawned.push({
        legId: leg.legId,
        workerId: leg.workerId,
        agent: leg.agent,
        machineName: leg.machineName,
      });
    }
  } catch (err) {
    deps.ledger.parallelGroups.cancel(args.groupId);
    await cleanupUnenqueuedAndInterrupt("parallel_group_enqueue_failed", { quietWithdraw: false });
    deps.ledger.recomputeThreadState(args.threadId);
    throw err;
  }

  if (deps.ledger.parallelGroups.get(args.groupId)?.status === "cancelled") {
    await cleanupUnenqueuedAndInterrupt("parallel_group_cancelled_before_enqueue", { quietWithdraw: true });
  }
  return spawned;
}

export async function executeDispatchPlan(
  deps: ParallelOrchestratorDeps,
  input: DispatchPlanInput,
): Promise<DispatchPlanOutcome> {
  const { ledger } = deps;
  if (ledger.isThreadTakenOver(input.threadId)) return {kind:"refused",reason:"owner_takeover"};
  const groupId = `pgrp_${input.cmdId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const existing = ledger.parallelGroups.get(groupId);
  if (existing) {
    if (existing.status === "cancelled") {
      return {
        kind: "refused",
        reason: `并行施工组 ${existing.groupId} 已取消或派发失败，请使用新的 cmdId 重新发起。`,
      };
    }
    return {
      kind: "dispatched",
      groupId: existing.groupId,
      topology: existing.topology,
      threadId: existing.threadId,
      status: existing.status,
      created: false,
      ...(existing.architectWorkerId ? { architectWorkerId: existing.architectWorkerId } : {}),
      legs: existing.legWorkerIds.map((wid, idx) => {
        const w = ledger.workers.get(wid);
        const m = w ? ledger.machines.get(w.deviceId) : null;
        return {
          legId: `leg-${idx + 1}`,
          workerId: wid,
          agent: w?.agent ?? "pi",
          machineName: m?.name ?? w?.deviceId ?? "unknown",
        };
      }),
    };
  }

  const attach = input.threadId ? ledger.threads.get(input.threadId) : null;
  if (input.threadId && !attach) {
    return { kind: "refused", reason: `Thread ${input.threadId} 不存在。` };
  }
  if (!attach && !input.newTitle) {
    return { kind: "refused", reason: "需要提供 threadId（挂靠已有事项）或 newTitle（新建事项）。" };
  }
  if (attach?.archived) return { kind: "refused", reason: "事项已归档，请先手动恢复（thread_archived）" };
  if (attach?.archiving) {
    return { kind: "refused", reason: `Thread ${attach.threadId} 正在归档清理中，禁止并发派发（thread_archiving）。` };
  }
  if (attach) {
    const depGate = checkThreadWriteBlocked(ledger, attach.threadId);
    if (depGate.blocked) {
      return { kind: "refused", reason: depGate.reason, error: depGate.error, blocking: depGate.blocking };
    }
  }
  const planRoleId = input.ownerRoleId ?? attach?.ownerRoleId ?? null;
  const rawPlanRole = planRoleId ? ledger.roles.get(planRoleId) : null;
  const planRole =
    rawPlanRole && rawPlanRole.status === "archived" && !input.ownerRoleId && !input.fromRoleSession
      ? null
      : rawPlanRole;
  // SOL-M1: Always run `evaluateRoleFanoutGuard` (even when `planRole` is null in Home) so automatic
  // event/routine turns can NEVER start multi-leg write plans by passing a historical user provenanceRef.
  {
    const activeRoleWorkers =
      planRole && planRole.maxConcurrentWorkers !== null ? ledger.workers.activeCountForRole(planRole.roleId) : 0;
    const guardRes = evaluateRoleFanoutGuard({
      origin: classifyFanoutOrigin(input.provenance, { runKind: input.runKind, operationId: input.operationId }),
      action: "dispatch_plan",
      role: planRole,
      topology: input.topology,
      incomingCount: input.legs.length,
      activeRoleWorkers,
    });
    if (!guardRes.allowed) {
      return { kind: "refused", reason: guardRes.reason };
    }
  }
  const normalizedKeepBranch = input.keepBranchName?.trim();
  if (input.keepBranchName !== undefined && (!normalizedKeepBranch || !isSafeOttoBranchName(normalizedKeepBranch))) {
    return {
      kind: "refused",
      reason: "keepBranchName 必须以 otto/ 开头且为合法安全的 Git 分支名（例如 otto/integrated/feat）。",
    };
  }

  // Topology-specific structural & scope-overlap guards
  if (input.topology === "race") {
    if (input.legs.length < 2 || input.legs.length > MAX_RACE_LEGS) {
      return { kind: "refused", reason: `race 赛马拓扑需要 2 到 ${MAX_RACE_LEGS} 路候选分片。` };
    }
  } else if (input.topology === "split") {
    if (input.legs.length < 2 || input.legs.length > MAX_PARALLEL_LEGS) {
      return { kind: "refused", reason: `split 并行拆单需要 2 到 ${MAX_PARALLEL_LEGS} 路非重叠分片。` };
    }
  } else if (input.topology === "pipeline") {
    if (!input.architectPrompt || input.architectPrompt.trim().length === 0) {
      return { kind: "refused", reason: "pipeline 拓扑必须提供 architectPrompt（前序只读蓝图阶段指令）。" };
    }
    if (input.legs.length < 1 || input.legs.length > MAX_PARALLEL_LEGS) {
      return { kind: "refused", reason: `pipeline 拓扑需要 1 到 ${MAX_PARALLEL_LEGS} 路下游施工分片。` };
    }
  }

  if (input.topology === "split" || (input.topology === "pipeline" && input.legs.length > 1)) {
    for (const leg of input.legs) {
      if (!leg.contract?.inScope || leg.contract.inScope.length === 0) {
        return {
          kind: "refused",
          reason: `并行写分片「${leg.legId}」缺少 contract.inScope 路径边界，拒绝无边界并发写入。`,
        };
      }
    }
    const overlaps = detectInScopeOverlaps(
      input.legs.map((l) => ({ legId: l.legId, inScope: l.contract?.inScope ?? [] })),
    );
    if (overlaps.length > 0) {
      const desc = overlaps
        .map((c) => `${c.legA}(${c.scopeA}) 与 ${c.legB}(${c.scopeB})`)
        .join("；");
      return {
        kind: "refused",
        reason: `inScope 路径冲突拦截：${desc} 存在交集，请重新切分非重叠目录/文件边界或改用串行派发。`,
      };
    }
  }

  const planSkillRoleId = resolveEffectiveSkillRoleId(ledger, {
    ownerRoleId: input.ownerRoleId,
    threadOwnerRoleId: attach?.ownerRoleId,
  });
  const resolvedLegs: StoredPendingPlanLeg[] = [];
  const allocatedByDevice = new Map<string, number>();
  for (const leg of input.legs) {
    if (!leg.prompt || leg.prompt.trim().length === 0) {
      return { kind: "refused", reason: `分片 ${leg.legId} 的 prompt 为空。` };
    }
    const res = resolveLegTarget(ledger, input.repoRef, leg, "write", {
      isDeviceOnline: deps.isDeviceOnline,
      isDeviceDraining: deps.isDeviceDraining,
      agentModelDefault: deps.agentModelDefault,
      allocatedByDevice,
      threadLabels: attach?.labels ?? [],
      externalRef: attach?.externalRef ?? null,
    });
    if (!res.ok) return { kind: "refused", reason: res.reason };
    allocatedByDevice.set(res.resolved.deviceId, (allocatedByDevice.get(res.resolved.deviceId) ?? 0) + 1);
    const legSkillRes = resolveDispatchSkills(ledger, {
      purpose: "leg",
      roleId: planSkillRoleId,
      fromRoleSession: input.fromRoleSession === true,
      explicitSlugs: leg.skillSlugs,
      ...(!input.skipRecipeSkills && res.recipeSkillSlugs ? { recipeSlugs: res.recipeSkillSlugs } : {}),
    });
    if (!legSkillRes.ok) {
      return { kind: "refused", reason: `分片 ${leg.legId} 技能校验失败：${legSkillRes.reason}` };
    }
    resolvedLegs.push({
      ...res.resolved,
      ...(legSkillRes.resolved.promptBlock
        ? { skillPromptBlock: legSkillRes.resolved.promptBlock, skillRefs: legSkillRes.resolved.refs }
        : {}),
    });
  }

  // Pick integration verification host (for split/pipeline)
  let integrationDeviceId = resolvedLegs[0]!.deviceId;
  let integrationRepoId = resolvedLegs[0]!.repoId;
  if (input.integrationMachineHint) {
    const hint = input.integrationMachineHint.trim().toLowerCase();
    const match = ledger.repos
      .machinesHaving(input.repoRef)
      .find((r) => {
        const m = ledger.machines.get(r.deviceId);
        const online = m ? (deps.isDeviceOnline ? deps.isDeviceOnline(r.deviceId) && m.online : m.online) : false;
        return online && !deps.isDeviceDraining?.(r.deviceId) && (r.deviceId.toLowerCase() === hint || m!.name.toLowerCase() === hint);
      });
    if (!match) {
      return { kind: "refused", reason: `指定的集成验证机器「${input.integrationMachineHint}」不在线或未登记仓库。` };
    }
    integrationDeviceId = match.deviceId;
    integrationRepoId = match.repoId;
  }

  const pipelineBlueprintStage = resolvedLegs
    .map((l) => l.recipeSpec?.blueprintStage)
    .find((bp) => bp?.enabled === true);
  let architectTarget: StoredPendingPlanLeg | null = null;
  let architectResolvedSkills: ResolvedDispatchSkills | undefined;
  if (input.topology === "pipeline") {
    const rawArchPrompt = input.architectPrompt!;
    const bpAddendum = pipelineBlueprintStage?.promptAddendum?.trim();
    const archPromptWithAddendum =
      bpAddendum && !rawArchPrompt.includes("【配方蓝图补充说明】")
        ? `${rawArchPrompt}\n\n【配方蓝图补充说明】\n${escapeMarkers(bpAddendum)}`
        : rawArchPrompt;
    const defaultArchProfile =
      input.architectProfile ??
      pipelineBlueprintStage?.architectProfileId ??
      (ledger.profiles.get("architect") ? "architect" : undefined);
    const archRes = resolveLegTarget(
      ledger,
      input.repoRef,
      {
        legId: "architect",
        prompt: archPromptWithAddendum,
        ...(defaultArchProfile ? { profile: defaultArchProfile } : {}),
        ...(input.architectMachineHint ? { machineHint: input.architectMachineHint } : {}),
        ...(input.architectAgent ? { agent: input.architectAgent } : {}),
      },
      "readonly",
      {
        isDeviceOnline: deps.isDeviceOnline,
        isDeviceDraining: deps.isDeviceDraining,
        agentModelDefault: deps.agentModelDefault,
      },
    );
    if (!archRes.ok) return { kind: "refused", reason: archRes.reason };
    const archSkillRes = resolveDispatchSkills(ledger, {
      purpose: "architect",
      roleId: planSkillRoleId,
      fromRoleSession: input.fromRoleSession === true,
      explicitSlugs: input.architectSkillSlugs,
      ...(!input.skipRecipeSkills && pipelineBlueprintStage?.skillSlugs?.length
        ? { recipeSlugs: pipelineBlueprintStage.skillSlugs }
        : {}),
    });
    if (!archSkillRes.ok) {
      return { kind: "refused", reason: `Pipeline 架构蓝图技能校验失败：${archSkillRes.reason}` };
    }
    architectTarget = archRes.resolved;
    architectResolvedSkills = archSkillRes.resolved;
  }

  if (input.ownerRoleId) {
    const ownerRole = ledger.roles.get(input.ownerRoleId);
    if (ownerRole && ownerRole.scopeMode === "selected_repos") {
      const allTargetRepos = [
        integrationRepoId,
        ...resolvedLegs.map((l) => l.repoId),
        ...(architectTarget ? [architectTarget.repoId] : []),
      ];
      const uncovered = allTargetRepos.find((rid) => !ownerRole.scopedRepoIds.includes(rid));
      if (uncovered) {
        return {
          kind: "refused",
          reason: `目标仓库 ${uncovered} 超出岗位「${ownerRole.name}」的授权作用域，禁止发起并行任务。`,
        };
      }
    }
  }

  const created = !attach;
  // Called only after model and slot checks, inside the registration transaction.
  const ensureThread = () => {
    let thread = attach;
    if (!thread) {
      thread = ledger.threads.create({
        title: input.newTitle!,
        goal: input.goal ?? input.architectPrompt ?? input.legs[0]!.prompt,
        createdFromMsg: input.createdFromMsg ?? undefined,
        ...(input.ownerRoleId ? { ownerRoleId: input.ownerRoleId } : {}),
        repoIds: [integrationRepoId],
      });
      ledger.timeline.add(
        thread.threadId,
        "user_instruction",
        input.goal ?? input.architectPrompt ?? input.legs.map((l) => `[${l.legId}] ${l.prompt}`).join("\n"),
        { provenance: input.provenance, topology: input.topology },
      );
    }
    return thread;
  };

  if (input.topology === "pipeline" && architectTarget) {
    const archWorkerId = `w_${ulid()}`;
    const archCmdId = `${input.cmdId}:arch`;
    const repoContext = deps.buildRepoContextPrefix(architectTarget.repoId, architectTarget.deviceId, {
      purpose: "architect",
      resolved: architectResolvedSkills,
    });
    const archPrompt = repoContext
      ? `${repoContext}\n\n【Pipeline 架构蓝图阶段】\n${architectTarget.prompt}`
      : `【Pipeline 架构蓝图阶段】\n${architectTarget.prompt}`;

    const archTx = ledger.tx(() => {
      const archMachine = ledger.machines.get(architectTarget.deviceId);
      if (!archMachine) {
        return {
          ok: false as const,
          reason: `Pipeline 架构师目标机器 ${architectTarget.deviceId} 已不存在，拒绝启动。`,
        };
      }
      const archModelRes = resolveLaunchModelForTarget(archMachine, architectTarget, deps.agentModelDefault);
      if (!archModelRes.ok) {
        return { ok: false as const, reason: archModelRes.reason };
      }
      const archModel = archModelRes.model;
      const archModelSource = archModelRes.modelSource;
      const slotPick = ledger.cooldowns.pickSlot(archMachine, {
        agent: architectTarget.agent,
        model: archModel,
        requestedAccount: architectTarget.requestedAccount ?? "auto",
      });
      if (!slotPick.ok) {
        return {
          ok: false as const,
          reason: `Pipeline 架构师无法选定账号槽位：${slotPick.reason}`,
        };
      }
      const chosenSlot = slotPick.slot;
      const chosenAccount = toPersistedAccount(chosenSlot);
      const thread = ensureThread();
      const createdGroup = ledger.parallelGroups.create({
        groupId,
        threadId: thread.threadId,
        repoRef: input.repoRef,
        topology: "pipeline",
        status: "awaiting_architect",
        architectWorkerId: archWorkerId,
        pendingLegs: resolvedLegs,
        verifyCommands: input.verifyCommands,
        keepBranchName: normalizedKeepBranch ?? null,
        integrationDeviceId,
        integrationRepoId,
      });

      ledger.workers.register({
        workerId: archWorkerId,
        threadId: thread.threadId,
        deviceId: architectTarget.deviceId,
        repoId: architectTarget.repoId,
        agent: architectTarget.agent,
        account: chosenAccount,
        mode: "readonly",
        cmdId: archCmdId,
        requestedModel: archModel,
        modelSource: archModelSource,
        profileId: architectTarget.profileId ?? null,
        groupId: createdGroup.groupId,
        legRole: "architect",
        workerRelation: "sibling",
        proposalDepth: 1,
      });
      return {
        ok: true as const,
        group: createdGroup,
        archAccount: chosenAccount,
        archSlotLabel: chosenSlot,
        archModel,
        archModelSource,
      };
    });
    if (!archTx.ok) {
      return { kind: "refused", reason: archTx.reason };
    }
    const { group, archAccount, archSlotLabel, archModel, archModelSource } = archTx;
    try {
      const { cmdId: finalArchCmdId } = await deps.enqueueCommand(
        architectTarget.deviceId,
        "start_worker",
        {
          workerId: archWorkerId,
          threadId: group.threadId,
          repoId: architectTarget.repoId,
          mode: "readonly",
          prompt: archPrompt,
          ...(architectTarget.agent !== "pi" ? { agent: architectTarget.agent } : {}),
          ...(archAccount ? { account: archAccount } : {}),
          ...(archModel ? { model: archModel, modelSource: archModelSource } : {}),
          ...(architectTarget.reasoningEffort ? { reasoningEffort: architectTarget.reasoningEffort } : {}),
        },
        { workerId: archWorkerId, cmdId: archCmdId },
      );
      ledger.workers.setCmdId(archWorkerId, finalArchCmdId);
      if (ledger.parallelGroups.get(group.groupId)?.status === "cancelled" && deps.interruptWorker) {
        const aw = ledger.workers.get(archWorkerId);
        if (aw && (aw.state === "queued" || aw.state === "starting" || aw.state === "running" || aw.state === "recovering")) {
          await deps.interruptWorker({
            workerId: archWorkerId,
            provenance: `system:cancel:${group.groupId}`,
            cmdId: `${input.cmdId}:latecancel:${archWorkerId}`,
          });
        }
      }
    } catch (err) {
      ledger.parallelGroups.cancel(group.groupId);
      ledger.workers.markStartFailed(archWorkerId, archCmdId, "parallel_group_enqueue_failed");
      ledger.recomputeThreadState(group.threadId);
      throw err;
    }
    ledger.recomputeThreadState(group.threadId);
    const archSkillRefs = architectResolvedSkills?.refs ?? [];
    const pipeLegRecipes = resolvedLegs
      .filter((l) => l.recipe)
      .map((l) => ({
        legId: l.legId,
        recipe: l.recipe!,
        ...(l.recipeSource ? { recipeSource: l.recipeSource } : {}),
        ...(l.recipeReason ? { recipeReason: l.recipeReason } : {}),
      }));
    const pipeRecipeText =
      pipeLegRecipes.length > 0
        ? `（配方：${pipeLegRecipes.map((r) => `${r.legId}=${r.recipe}${r.recipeReason ? `[${r.recipeReason}]` : ""}`).join(", ")}）`
        : "";
    ledger.timeline.add(
      group.threadId,
      "dispatch",
      `启动 Pipeline 蓝图阶段 ${archWorkerId}（${architectTarget.agent} @ ${archSlotLabel} @ ${architectTarget.machineName}）${pipeRecipeText}${archSkillRefs.length > 0 ? `（技能：${formatSkillRefsLabel(archSkillRefs)}）` : ""}，完成后自动扇出 ${resolvedLegs.length} 路施工分片`,
      {
        groupId: group.groupId,
        architectWorkerId: archWorkerId,
        provenance: input.provenance,
        ...(pipeLegRecipes.length > 0 ? { recipes: pipeLegRecipes } : {}),
        ...(archSkillRefs.length > 0 ? { skills: archSkillRefs } : {}),
      },
    );

    return {
      kind: "dispatched",
      groupId: group.groupId,
      topology: "pipeline",
      threadId: group.threadId,
      status: "awaiting_architect",
      created,
      architectWorkerId: archWorkerId,
      legs: [],
    };
  }

  // `split` or `race`: synchronously allocate leg IDs, pick all slots, and persist group + legs
  // in ONE atomic transaction so any slot failure refuses cleanly with zero half-written state.
  const preLegWorkerIds = resolvedLegs.map(() => `w_${ulid()}`);
  let createdGroup: ParallelGroupRow | null = null;
  const prepRes = prepareAndRegisterParallelWriteLegs(deps, {
    groupId,
    topology: input.topology,
    legs: resolvedLegs,
    cmdPrefix: input.cmdId,
    preallocatedWorkerIds: preLegWorkerIds,
    onBeforeRegister: () => {
      const thread = ensureThread();
      createdGroup = ledger.parallelGroups.create({
        groupId,
        threadId: thread.threadId,
        repoRef: input.repoRef,
        topology: input.topology,
        status: "running",
        legWorkerIds: preLegWorkerIds,
        verifyCommands: input.verifyCommands,
        keepBranchName: normalizedKeepBranch ?? null,
        integrationDeviceId,
        integrationRepoId,
      });
      return thread.threadId;
    },
  });
  if (!prepRes.ok || !createdGroup) {
    return { kind: "refused", reason: prepRes.ok ? "创建并行组失败。" : prepRes.reason };
  }
  const group = createdGroup as ParallelGroupRow;
  const preparedLegs = prepRes.prepared;

  const spawned = await enqueuePreparedParallelWriteLegs(deps, {
    groupId: group.groupId,
    threadId: group.threadId,
    cmdPrefix: input.cmdId,
    prepared: preparedLegs,
  });
  ledger.recomputeThreadState(group.threadId);
  const legSkillRefs = [
    ...new Map(
      resolvedLegs.flatMap((l) => l.skillRefs ?? []).map((r) => [`${r.slug}@${r.sha256}`, r] as const),
    ).values(),
  ];
  const slotByWorker = new Map(preparedLegs.map((p) => [p.workerId, p.slotLabel]));
  const legRecipes = resolvedLegs
    .filter((l) => l.recipe)
    .map((l) => ({
      legId: l.legId,
      recipe: l.recipe!,
      ...(l.recipeSource ? { recipeSource: l.recipeSource } : {}),
      ...(l.recipeReason ? { recipeReason: l.recipeReason } : {}),
    }));
  const legRecipeText =
    legRecipes.length > 0
      ? `（配方：${legRecipes.map((r) => `${r.legId}=${r.recipe}${r.recipeReason ? `[${r.recipeReason}]` : ""}`).join(", ")}）`
      : "";
  ledger.timeline.add(
    group.threadId,
    "dispatch",
    `已并发启动 ${input.topology} 并行组 ${group.groupId}（${spawned.map((s) => `${s.legId}:${s.agent}@${slotByWorker.get(s.workerId) ?? "default"}@${s.machineName}`).join(" | ")}）${legRecipeText}${legSkillRefs.length > 0 ? `（技能：${formatSkillRefsLabel(legSkillRefs)}）` : ""}`,
    {
      groupId: group.groupId,
      legWorkerIds: preLegWorkerIds,
      provenance: input.provenance,
      ...(legRecipes.length > 0 ? { recipes: legRecipes } : {}),
      ...(legSkillRefs.length > 0 ? { skills: legSkillRefs } : {}),
    },
  );

  return {
    kind: "dispatched",
    groupId: group.groupId,
    topology: input.topology,
    threadId: group.threadId,
    status: ledger.parallelGroups.get(group.groupId)?.status ?? "running",
    created,
    legs: spawned,
  };
}

const inFlightPremerges = new Set<string>();

export function isPremergeInFlight(groupId: string): boolean {
  return inFlightPremerges.has(groupId);
}

export async function settleParallelGroupWorker(
  deps: ParallelOrchestratorDeps,
  workerId: string,
): Promise<void> {
  const { ledger } = deps;
  const group = ledger.parallelGroups.findActiveByWorker(workerId);
  if (!group) return;
  const thread = ledger.threads.get(group.threadId);
  if (!thread) return;

  // 1. Pipeline architect completed -> auto-fanout downstream write builders with captured blueprint!
  if (group.status === "awaiting_architect" && group.architectWorkerId === workerId) {
    const archWorker = ledger.workers.get(workerId);
    const archReport = ledger.workers.reportsForWorker(workerId).at(-1) ?? null;
    if (archReport) {
      try {
        ledger.artifacts.captureDiagnosisFromReport({
          threadId: group.threadId,
          workerId,
          groupId: group.groupId,
          memberId: "architect",
          repoId: archWorker?.repoId ?? null,
          summary: archReport.summary,
          answer: archReport.answer,
        });
      } catch {
        // Never allow diagnosis artifact capture to stall the pipeline barrier.
      }
    }
    const depGate = checkThreadWriteBlocked(ledger, group.threadId);
    // Re-check owning Role status & maxConcurrentWorkers before fanning out downstream write wave (ADR-0013).
    let roleGateBlockReason: string | null = null;
    if (thread.ownerRoleId) {
      const ownerRole = ledger.roles.get(thread.ownerRoleId);
      if (ownerRole && ownerRole.status !== "archived") {
        const activeRoleWorkers =
          ownerRole.maxConcurrentWorkers !== null ? ledger.workers.activeCountForRole(ownerRole.roleId) : 0;
        const gRes = evaluateRoleFanoutGuard({
          origin: "launch_plan_accept",
          action: "launch_plan",
          role: ownerRole,
          topology: "pipeline",
          incomingCount: group.pendingLegs.length,
          activeRoleWorkers,
        });
        if (!gRes.allowed) roleGateBlockReason = gRes.reason;
      }
    }
    if (depGate.blocked || roleGateBlockReason || !archReport || archReport.status !== "done") {
      const doneGroup = ledger.parallelGroups.complete(group.groupId, { status: "failed" });
      if (!doneGroup) return;
      ledger.recomputeThreadState(group.threadId);
      ledger.wakes.queue(
        "event",
        `pgroup:${group.groupId}:arch_failed`,
        formatParallelGroupWake({
          group: doneGroup,
          threadTitle: thread.title,
          headline: depGate.blocked
            ? `Pipeline 未启动下游写分片：${depGate.reason}`
            : roleGateBlockReason
              ? `Pipeline 未启动下游写分片：${roleGateBlockReason}`
              : `Pipeline 架构蓝图阶段 ${workerId} 未能正常完成，已中止下游并发施工。`,
          legSummaries: [],
        }),
        { priority: "high", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
      );
      deps.drainWakesAndNotices?.();
      return;
    }

    const bpMeta = ledger.artifacts.latestForWorker(workerId, "blueprint");
    const bpFull = bpMeta ? ledger.artifacts.get(bpMeta.artifactId) : null;
    const preLegWorkerIds = group.pendingLegs.map(() => `w_${ulid()}`);
    // Atomically validate all slots AND CAS `awaiting_architect` -> `running` WITH legWorkerIds
    // BEFORE registering or enqueuing so neither slot failure nor concurrent `cancel_fanout` leaks state.
    const prepRes = prepareAndRegisterParallelWriteLegs(deps, {
      groupId: group.groupId,
      topology: "pipeline",
      legs: group.pendingLegs,
      cmdPrefix: `pipe:${group.groupId}`,
      blueprintContent: bpFull?.content ?? archReport.answer ?? archReport.summary,
      blueprintArtifactId: bpFull?.artifactId ?? null,
      preallocatedWorkerIds: preLegWorkerIds,
      onBeforeRegister: () => ledger.parallelGroups.activatePipelineLegs(group.groupId, preLegWorkerIds) ? group.threadId : null,
    });
    if (!prepRes.ok) {
      if (prepRes.skipped) return;
      const doneGroup = ledger.parallelGroups.complete(group.groupId, { status: "failed" });
      if (!doneGroup) return;
      ledger.recomputeThreadState(group.threadId);
      ledger.wakes.queue(
        "event",
        `pgroup:${group.groupId}:slot_unavailable`,
        formatParallelGroupWake({
          group: doneGroup,
          threadTitle: thread.title,
          headline: `Pipeline 未启动下游写分片：${prepRes.reason}`,
          legSummaries: [],
        }),
        { priority: "high", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
      );
      deps.drainWakesAndNotices?.();
      return;
    }
    const preparedLegs = prepRes.prepared;
    const spawned = await enqueuePreparedParallelWriteLegs(deps, {
      groupId: group.groupId,
      threadId: group.threadId,
      cmdPrefix: `pipe:${group.groupId}`,
      prepared: preparedLegs,
    });
    const pipeSkillRefs = [
      ...new Map(
        group.pendingLegs.flatMap((l) => l.skillRefs ?? []).map((r) => [`${r.slug}@${r.sha256}`, r] as const),
      ).values(),
    ];
    ledger.recomputeThreadState(group.threadId);
    const fannedRecipes = group.pendingLegs
      .filter((l) => l.recipe)
      .map((l) => ({
        legId: l.legId,
        recipe: l.recipe!,
        ...(l.recipeSource ? { recipeSource: l.recipeSource } : {}),
        ...(l.recipeReason ? { recipeReason: l.recipeReason } : {}),
      }));
    const fannedRecipeText =
      fannedRecipes.length > 0
        ? `（配方：${fannedRecipes.map((r) => `${r.legId}=${r.recipe}${r.recipeReason ? `[${r.recipeReason}]` : ""}`).join(", ")}）`
        : "";
    ledger.timeline.add(
      group.threadId,
      "dispatch",
      `Pipeline 蓝图 ${bpFull?.artifactId ?? workerId} 已就绪，自动扇出 ${spawned.length} 路施工分片${fannedRecipeText}${pipeSkillRefs.length > 0 ? `（技能：${formatSkillRefsLabel(pipeSkillRefs)}）` : ""}`,
      {
        groupId: group.groupId,
        legWorkerIds: preLegWorkerIds,
        ...(fannedRecipes.length > 0 ? { recipes: fannedRecipes } : {}),
        ...(pipeSkillRefs.length > 0 ? { skills: pipeSkillRefs } : {}),
      },
    );
    return;
  }

  if (group.status !== "running") return;

  // ADR-0013 §3.3: capture diagnosis artifact for settling plan legs that emitted diagnostic answer text
  // (skip plain summary-only write/race completions so Thread artifacts stay clean).
  if (group.legWorkerIds.includes(workerId)) {
    const legWorker = ledger.workers.get(workerId);
    const legReport = ledger.workers.reportsForWorker(workerId).at(-1) ?? null;
    if (legReport && legReport.answer && legReport.answer.trim().length > 0) {
      try {
        ledger.artifacts.captureDiagnosisFromReport({
          threadId: group.threadId,
          workerId,
          groupId: group.groupId,
          memberId: legWorker?.legRole ?? workerId,
          repoId: legWorker?.repoId ?? null,
          summary: legReport.summary,
          answer: legReport.answer,
        });
      } catch {
        // Never allow diagnosis capture failure to stall parallel group settlement.
      }
    }
  }

  // 2. Check if ALL legs in `group.legWorkerIds` have settled AND finished any quality gate (including escalated gate cards)!
  const legWorkers = group.legWorkerIds.map((id) => ledger.workers.get(id));
  const allReady =
    legWorkers.length > 0 &&
    legWorkers.every(
      (w) =>
        w !== null &&
        (w.state === "idle" || w.state === "broken" || w.state === "lost") &&
        !isGateHoldingParallelBarrier(w.gateStatus),
    );
  if (!allReady) return;

  const legSummaries = legWorkers.map((w) => {
    const rep = ledger.workers.reportsForWorker(w!.workerId).at(-1) ?? null;
    const machineName = ledger.machines.get(w!.deviceId)?.name ?? w!.deviceId;
    const durationMs =
      typeof w!.lastEventAt === "number" && typeof w!.createdAt === "number" && w!.lastEventAt >= w!.createdAt
        ? w!.lastEventAt - w!.createdAt
        : null;
    return {
      worker: w!,
      workerId: w!.workerId,
      agent: w!.agent,
      machineName,
      status: rep?.status ?? w!.lastOutcome ?? w!.state,
      summary: rep?.summary ?? "（无汇报摘要）",
      branch: w!.branch,
      git: rep?.git ?? null,
      gateReceipt: rep?.gateReceipt ?? null,
      durationMs,
    };
  });

  // 3. `race` topology: build side-by-side comparison card & let owner pick winner!
  if (group.topology === "race") {
    const completed = ledger.parallelGroups.complete(group.groupId, { status: "completed" });
    if (!completed) return;
    const qid = `race:${group.groupId}`;
    ledger.questions.insert({
      qid,
      threadId: group.threadId,
      workerId: legSummaries[0]!.workerId,
      text: `并行赛马 ${group.groupId} 已全部完赛，请选择采纳哪一路方案`,
      kind: "steward",
    });
    ledger.recomputeThreadState(group.threadId);
    await deps.sendCard(
      buildRaceComparisonCard({
        threadTitle: thread.title,
        groupId: group.groupId,
        candidates: legSummaries.map((l) => ({
          workerId: l.workerId,
          label: `${l.agent}@${l.machineName}`,
          summary: l.summary,
          branch: l.branch,
          git: l.git
            ? {
                filesChanged: l.git.filesChanged,
                insertions: l.git.insertions,
                deletions: l.git.deletions,
              }
            : null,
          gateReceipt: l.gateReceipt
            ? {
                passed: l.gateReceipt.passed,
                summary: l.gateReceipt.summary,
                commandsCount: l.gateReceipt.commands.length,
              }
            : null,
          durationMs: l.durationMs,
        })),
      }),
      group.threadId,
      qid,
    );
    ledger.wakes.queue(
      "event",
      `pgroup:${group.groupId}:race_ready`,
      formatParallelGroupWake({
        group: completed,
        threadTitle: thread.title,
        headline: `并行赛马 ${legSummaries.length} 路方案已全部完赛并发送对比卡片。`,
        legSummaries,
      }),
      { priority: "normal", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
    );
    deps.drainWakesAndNotices?.();
    return;
  }

  // 4. `split` / `pipeline` write barrier -> run temporary integration worktree `premerge_verify`!
  const anyLegFailed = legSummaries.some((l) => l.status !== "done");
  if (anyLegFailed) {
    const failedGroup = ledger.parallelGroups.complete(group.groupId, { status: "failed" });
    if (!failedGroup) return;
    ledger.recomputeThreadState(group.threadId);
    ledger.wakes.queue(
      "event",
      `pgroup:${group.groupId}:leg_failed`,
      formatParallelGroupWake({
        group: failedGroup,
        threadTitle: thread.title,
        headline: "并行组存在未成功完成的分片，已跳过预合并试跑。",
        legSummaries,
      }),
      { priority: "high", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
    );
    deps.drainWakesAndNotices?.();
    return;
  }

  const blockedLegs = legSummaries.filter(
    (l) =>
      l.worker.state === "broken" ||
      l.worker.state === "lost" ||
      l.worker.gateStatus === "escalated" ||
      l.worker.lastOutcome === "gate_aborted",
  );
  if (blockedLegs.length > 0) {
    const escGroup = ledger.parallelGroups.complete(group.groupId, { status: "escalated" });
    if (!escGroup) return;
    ledger.recomputeThreadState(group.threadId);
    const detail = blockedLegs
      .map((l) => `${l.workerId}(${l.worker.gateStatus === "escalated" ? "gate_escalated" : l.worker.lastOutcome ?? l.worker.state})`)
      .join("、");
    const headline = `并行分片存在异常/中止终态（${detail}），已跳过自动预合并并升级处理。`;
    ledger.timeline.add(group.threadId, "note", headline, { groupId: group.groupId, blockedLegs: blockedLegs.map((l) => l.workerId) });
    ledger.wakes.queue(
      "event",
      `pgroup:${group.groupId}:legs_blocked`,
      formatParallelGroupWake({ group: escGroup, threadTitle: thread.title, headline, legSummaries }),
      { priority: "high", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
    );
    deps.drainWakesAndNotices?.();
    return;
  }

  if (!ledger.parallelGroups.claimPremerge(group.groupId)) return;
  inFlightPremerges.add(group.groupId);
  try {
    await runClaimedPremerge(deps, group, thread, legSummaries);
  } finally {
    inFlightPremerges.delete(group.groupId);
  }
}

function isPremergeActive(ledger: Ledger, groupId: string, threadId: string): boolean {
  const freshGroup = ledger.parallelGroups.get(groupId);
  const freshThread = ledger.threads.get(threadId);
  return Boolean(
    freshGroup &&
      freshGroup.status === "premerging" &&
      freshThread &&
      !freshThread.archived &&
      !freshThread.archiving,
  );
}

async function runClaimedPremerge(
  deps: ParallelOrchestratorDeps,
  group: ParallelGroupRow,
  thread: NonNullable<ReturnType<Ledger["threads"]["get"]>>,
  legSummaries: Array<{
    worker: NonNullable<ReturnType<Ledger["workers"]["get"]>>;
    workerId: string;
    agent: string;
    machineName: string;
    status: string;
    summary: string;
    branch: string | null;
  }>,
): Promise<void> {
  const { ledger } = deps;
  const refreshedGroup = ledger.parallelGroups.get(group.groupId);
  if (!refreshedGroup || !isPremergeActive(ledger, group.groupId, group.threadId)) {
    return;
  }

  if (!deps.exportWorkerPatch || !deps.premergeVerify) {
    const doneGroup = ledger.parallelGroups.complete(group.groupId, { status: "completed" });
    if (!doneGroup) return;
    ledger.recomputeThreadState(group.threadId);
    ledger.wakes.queue(
      "event",
      `pgroup:${group.groupId}:done_no_premerge`,
      formatParallelGroupWake({
        group: doneGroup,
        threadTitle: thread.title,
        headline: "所有并行分片已完成（当前环境未启用 premergeVerify RPC）。",
        legSummaries,
      }),
      { priority: "normal", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
    );
    deps.drainWakesAndNotices?.();
    return;
  }

  // ADR-0021 review MF-9: check integration host draining BEFORE exporting leg patches so
  // we neither waste patch exports/artifacts nor leave redundant premerge artifacts while draining.
  let hostDeviceId = refreshedGroup.integrationDeviceId ?? legSummaries[0]!.worker.deviceId;
  let hostRepoId = refreshedGroup.integrationRepoId ?? legSummaries[0]!.worker.repoId!;
  if (deps.isDeviceDraining?.(hostDeviceId)) {
    const altHost = ledger.repos.machinesHaving(refreshedGroup.repoRef).find((r) => {
      const m = ledger.machines.get(r.deviceId);
      const online = m ? (deps.isDeviceOnline ? deps.isDeviceOnline(r.deviceId) && m.online : m.online) : false;
      return online && !deps.isDeviceDraining?.(r.deviceId);
    });
    if (altHost) {
      hostDeviceId = altHost.deviceId;
      hostRepoId = altHost.repoId;
    } else {
      ledger.parallelGroups.deferPremergeForDrain(group.groupId);
      return;
    }
  }
  // Export patches from all legs across machines
  const patchLegs: PremergePatchLeg[] = [];
  let baseSha: string | null = null;
  for (const leg of legSummaries) {
    const exported = await deps.exportWorkerPatch(leg.worker.deviceId, { workerId: leg.workerId });
    if (!isPremergeActive(ledger, group.groupId, group.threadId)) {
      return;
    }
    if (!exported.ok) {
      const esc = ledger.parallelGroups.complete(group.groupId, { status: "escalated" });
      if (!esc) return;
      ledger.recomputeThreadState(group.threadId);
      const msg = `预合并前导出分片 ${leg.workerId} 补丁失败（${exported.code}${exported.message ? `：${exported.message}` : ""}）`;
      ledger.timeline.add(group.threadId, "note", msg, { groupId: group.groupId, workerId: leg.workerId });
      await deps.sendText(msg, group.threadId);
      ledger.wakes.queue(
        "event",
        `pgroup:${group.groupId}:export_failed`,
        formatParallelGroupWake({ group: esc, threadTitle: thread.title, headline: msg, legSummaries }),
        { priority: "high", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
      );
      deps.drainWakesAndNotices?.();
      return;
    }
    if (!baseSha) baseSha = exported.export.baseSha;
    let storedArtifactId = `patch:${group.groupId}:${leg.workerId}`;
    try {
      const storedArt = ledger.artifacts.store({
        threadId: group.threadId,
        workerId: leg.workerId,
        kind: "patch",
        baseSha: exported.export.baseSha,
        headSha: exported.export.headSha ?? null,
        summary: `并行分片补丁 ${leg.workerId}（${exported.export.files.length} 个文件）`,
        files: exported.export.files,
        content: exported.export.patch,
      });
      storedArtifactId = storedArt.artifactId;
    } catch {
      // N9: never let artifact store size cap abort a valid premerge leg export.
    }
    patchLegs.push({
      legWorkerId: leg.workerId,
      artifactId: storedArtifactId,
      patch: exported.export.patch,
    });
  }

  // Re-check in case the host entered drain while leg patches were exporting.
  if (deps.isDeviceDraining?.(hostDeviceId)) {
    const altHost = ledger.repos.machinesHaving(refreshedGroup.repoRef).find((r) => {
      const m = ledger.machines.get(r.deviceId);
      const online = m ? (deps.isDeviceOnline ? deps.isDeviceOnline(r.deviceId) && m.online : m.online) : false;
      return online && !deps.isDeviceDraining?.(r.deviceId);
    });
    if (altHost) {
      hostDeviceId = altHost.deviceId;
      hostRepoId = altHost.repoId;
    } else {
      ledger.parallelGroups.deferPremergeForDrain(group.groupId);
      return;
    }
  }
  const premergeRes = await deps.premergeVerify(hostDeviceId, {
    repoId: hostRepoId,
    groupId: group.groupId,
    baseSha: baseSha!,
    legs: patchLegs,
    ...(refreshedGroup.verifyCommands.length > 0 ? { verifyCommands: refreshedGroup.verifyCommands } : {}),
    ...(refreshedGroup.keepBranchName ? { keepBranchName: refreshedGroup.keepBranchName } : {}),
  });

  if (!isPremergeActive(ledger, group.groupId, group.threadId)) {
    return;
  }

  if (!premergeRes.ok) {
    if (premergeRes.code === "machine_draining") {
      // ADR-0021 Decision 1: host started draining mid-flight; stay in premerging until drain ends
      // without burning the one-shot integrationAttempts repair budget.
      ledger.parallelGroups.deferPremergeForDrain(group.groupId);
      return;
    }
    const esc = ledger.parallelGroups.complete(group.groupId, { status: "escalated", baseSha });
    if (!esc) return;
    ledger.recomputeThreadState(group.threadId);
    const msg = `预合并试跑调用失败（${premergeRes.code}${premergeRes.message ? `：${premergeRes.message}` : ""}）`;
    ledger.timeline.add(group.threadId, "note", msg, { groupId: group.groupId });
    await deps.sendText(msg, group.threadId);
    ledger.wakes.queue(
      "event",
      `pgroup:${group.groupId}:rpc_failed`,
      formatParallelGroupWake({ group: esc, threadTitle: thread.title, headline: msg, legSummaries }),
      { priority: "high", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
    );
    deps.drainWakesAndNotices?.();
    return;
  }

  const payload = premergeRes.result;
  if (payload.passed) {
    let patchStoreNote = "";
    if (payload.combinedPatch) {
      try {
        ledger.artifacts.store({
          threadId: group.threadId,
          workerId: null,
          kind: "patch",
          baseSha,
          headSha: payload.headSha ?? null,
          summary: `预合并通过总补丁（group=${group.groupId}）`,
          files: payload.combinedFiles ?? [],
          content: payload.combinedPatch,
        });
      } catch {
        // N9: combinedPatch exceeded the 256KiB artifact cap — never throw and fail an already-passing premerge!
        patchStoreNote = "（总补丁超过 256KiB 产物上限，已略过全文归档）";
      }
    }
    const headline = `并行组 ${group.groupId}（${legSummaries.length} 路分片）临时集成树预合并与验证通过${
      payload.keptBranch ? `，已生成集成分支 ${payload.keptBranch}` : ""
    }${patchStoreNote}。`;
    const doneGroup = ledger.tx(() => {
      const completed = ledger.parallelGroups.complete(group.groupId, {
        status: "completed",
        baseSha,
        premergeResult: payload,
      });
      if (!completed) return null;
      ledger.deps.satisfyByReportDone({
        upstreamThreadId: group.threadId,
        satisfiedReason: `group:${group.groupId}`,
        inTx: true,
      });
      ledger.recomputeThreadState(group.threadId);
      ledger.timeline.add(group.threadId, "note", headline, {
        groupId: group.groupId,
        keptBranch: payload.keptBranch ?? null,
      });
      ledger.wakes.queue(
        "event",
        `pgroup:${group.groupId}:passed`,
        formatParallelGroupWake({ group: completed, threadTitle: thread.title, headline, legSummaries }),
        { priority: "normal", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
      );
      return completed;
    });
    if (!doneGroup) return;
    deps.drainWakesAndNotices?.();
    return;
  }

  // Pre-merge detected conflict or integration verification failure -> 1 auto-repair round on target leg!
  const targetWorkerId = payload.conflictLegWorkerId ?? legSummaries.at(-1)!.workerId;
  const targetWorker = ledger.workers.get(targetWorkerId);
  if (refreshedGroup.integrationAttempts <= 1 && targetWorker && targetWorker.state !== "broken") {
    if (!ledger.parallelGroups.reopenRunningAfterRepair(group.groupId, payload)) return;
    ledger.threads.setAutoHops(group.threadId, (ledger.threads.get(group.threadId)?.autoHops ?? 0) + 1);
    const envelope = formatIntegrationRepairEnvelope({
      groupId: group.groupId,
      conflictFiles: payload.conflictFiles,
      failedCommand: payload.failedCommand,
      commandOutputTail: payload.commandOutputTail,
      summary: payload.summary,
    });
    const repairSend = await deps.sendToWorker({
      workerId: targetWorkerId,
      text: envelope,
      intent: "after",
      provenance: `evt:premerge:${group.groupId}:${refreshedGroup.integrationAttempts}`,
      cmdId: `premerge-repair:${group.groupId}:${refreshedGroup.integrationAttempts}:${targetWorkerId}`,
      inFlight: { kind: "premerge", groupId: group.groupId },
    });
    if (repairSend.kind !== "refused") {
      ledger.recomputeThreadState(group.threadId);
      ledger.timeline.add(
        group.threadId,
        "note",
        `预合并未通过（${payload.summary}），已向分片 ${targetWorkerId} 下发单轮温备集成返修指令`,
        { groupId: group.groupId, targetWorkerId },
      );
      return;
    }
    ledger.timeline.add(
      group.threadId,
      "note",
      `预合并自动返修投递被拒（${targetWorkerId}：${repairSend.reason}），直接升级人工处理`,
      { groupId: group.groupId, targetWorkerId },
    );
  }

  const escGroup = ledger.parallelGroups.complete(group.groupId, {
    status: "escalated",
    baseSha,
    premergeResult: payload,
  });
  if (!escGroup) return;
  ledger.recomputeThreadState(group.threadId);
  const escHeadline = `并行预合并未通过且自动协调未果：${payload.summary}`;
  ledger.timeline.add(group.threadId, "question", escHeadline, { groupId: group.groupId });
  await deps.sendText(escHeadline, group.threadId);
  ledger.wakes.queue(
    "event",
    `pgroup:${group.groupId}:escalated`,
    formatParallelGroupWake({ group: escGroup, threadTitle: thread.title, headline: escHeadline, legSummaries }),
    { priority: "high", autoHops: (thread.autoHops ?? 0) + 1, threadId: group.threadId },
  );
  deps.drainWakesAndNotices?.();
}

export async function handleRacePickAction(
  deps: Pick<ParallelOrchestratorDeps, "ledger" | "sendText"> & {
    enqueueCommand?: ParallelOrchestratorDeps["enqueueCommand"];
    onRaceWinnerPicked?: () => void;
  },
  action: string,
  threadId: string,
): Promise<void> {
  const match = /^racepick:([^:]+):([^:]+)$/.exec(action);
  if (!match) {
    await deps.sendText(`无法识别的赛马按钮「${action}」。`, threadId);
    return;
  }
  const groupId = match[1]!;
  const winnerWorkerId = match[2]!;
  const group = deps.ledger.parallelGroups.get(groupId);
  if (!group || group.threadId !== threadId || !group.legWorkerIds.includes(winnerWorkerId)) {
    await deps.sendText("这张赛马卡片关联的候选方案不存在。", threadId);
    return;
  }
  if (group.status === "cancelled") {
    deps.ledger.questions.close(`race:${groupId}`, "cancelled");
    await deps.sendText(`并行赛马组 ${groupId} 已取消，无法采纳候选方案。`, threadId);
    return;
  }
  if (group.winnerWorkerId) {
    await deps.sendText(`已采纳过方案 ${group.winnerWorkerId}，无需重复选择。`, threadId);
    return;
  }
  const picked = deps.ledger.tx(() => {
    const updated = deps.ledger.parallelGroups.setWinner(groupId, winnerWorkerId);
    if (!updated) return null;
    deps.ledger.questions.close(`race:${groupId}`, winnerWorkerId);
    return updated;
  });
  if (!picked) {
    await deps.sendText(`赛马组 ${groupId} 状态已变化（已取消或已选出胜出方案），未执行清理。`, threadId);
    return;
  }
  const winner = deps.ledger.workers.get(winnerWorkerId);

  // Feature F8: automatically schedule best-effort cleanup for losing leg worktrees.
  const cleanedLosers: string[] = [];
  if (deps.enqueueCommand) {
    for (const loserId of group.legWorkerIds) {
      if (loserId === winnerWorkerId) continue;
      const loser = deps.ledger.workers.get(loserId);
      if (!loser || loser.worktreeStatus !== "active") continue;
      try {
        deps.ledger.workers.setWorktreeStatus(loser.workerId, "cleaning");
        await deps.enqueueCommand(
          loser.deviceId,
          "cleanup_worktree",
          { workerId: loser.workerId },
          { workerId: loser.workerId, notAfter: null, cmdId: `race-cleanup:${groupId}:${loser.workerId}` },
        );
        cleanedLosers.push(loser.workerId);
      } catch {
        // Roll back `cleaning` so the worktree is not stranded in an un-retryable state.
        deps.ledger.workers.setWorktreeStatus(loser.workerId, "active");
      }
    }
  }

  deps.ledger.recomputeThreadState(threadId);
  deps.ledger.timeline.add(
    threadId,
    "note",
    `用户采纳赛马胜出方案 ${winnerWorkerId}${winner?.branch ? `（分支 ${winner.branch}）` : ""}${
      cleanedLosers.length > 0 ? `，已触发清理 ${cleanedLosers.length} 路落选工作树` : ""
    }`,
    { groupId, winnerWorkerId, cleanedLosers },
  );
  deps.onRaceWinnerPicked?.();
  await deps.sendText(
    `已采纳方案 ${winnerWorkerId}${winner?.branch ? `（分支 ${winner.branch}）` : ""}，${
      cleanedLosers.length > 0
        ? `已为其余 ${cleanedLosers.length} 路落选候选下发工作树自动清理。`
        : "其余候选工作树仍保留供参考。"
    }`,
    threadId,
  );
}
