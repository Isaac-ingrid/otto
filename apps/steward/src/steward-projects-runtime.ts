// ADR-0025 Stage 2 (§5.3): zero-token dependency unlock delivery (`deliverReadySignal`),
// crash-safe idempotent redelivery scan, `depstale:` cards on upstream archive, and
// interactive `depready:` / `depstale:` card action handlers.
import type { ProposedRoleAction } from "@isaac2ingrid/protocol";
import { extractCardDepReadyBinding, validateDepReadyConfirmation } from "./dep-ready-confirm.ts";
import {
  resolveDepReadyTarget,
  resolveProjectDefaultBuilderProfile,
  type DepReadyTargetView,
} from "./dep-ready-target.ts";
import type { Dispatcher } from "./dispatch.ts";
import { resolveDispatchSkills } from "./dispatch-skills.ts";
import type { ProjectRow } from "./ledger-projects.ts";
import type { ThreadDepRow } from "./ledger-thread-deps.ts";
import type { ThreadRow } from "./ledger-types.ts";
import type { Ledger, ReportRow, ResidentRoleRow } from "./ledger.ts";
import { mutateThreadDepsControlPlane, type ProjectsApiDeps } from "./projects-api.ts";
import type { LocalMessage } from "./report-template.ts";
import { roleCoversRepo } from "./role-templates.ts";
import { OWNER_ID, errorText, type EnqueueOutboundInput } from "./steward-types.ts";
import { WorkspaceError } from "./workspace.ts";

function clip(text: string, max: number): string {
  const clean = text.trim().replace(/\s+/g, " ");
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/**
 * Reuses `ledger-roles.ts`'s `pinnedRepoId ∪ sh_thread_repo` set (§5.3.2):
 * a repo-less Thread is ONLY covered by an `all_repos` Resident Role.
 */
export function roleCoversThread(
  ledger: Ledger,
  role: Pick<ResidentRoleRow, "scopeMode" | "scopedRepoIds">,
  thread: Pick<ThreadRow, "threadId" | "pinnedRepoId">,
): boolean {
  const repoIds = new Set<string>(ledger.threads.repoIds(thread.threadId));
  if (thread.pinnedRepoId) repoIds.add(thread.pinnedRepoId);
  if (repoIds.size === 0) return roleCoversRepo(role, null);
  for (const rid of repoIds) {
    if (!roleCoversRepo(role, rid)) return false;
  }
  return true;
}

/**
 * Resolves `B.ownerRoleId ?? project.leadRoleId` (§5.3.2 & §4.3):
 * archived `ownerRoleId` / `leadRoleId` values are treated as unset, while a `paused`
 * `ownerRoleId` remains the owning Role (and therefore falls back to a `depready:` card).
 */
export function resolveTargetRoleForReadyThread(
  ledger: Ledger,
  thread: Pick<ThreadRow, "ownerRoleId" | "projectId">,
): { targetRole: ResidentRoleRow | null; project: ProjectRow | null } {
  const project = thread.projectId ? ledger.projects.get(thread.projectId) : null;
  const ownerRole = thread.ownerRoleId ? ledger.roles.get(thread.ownerRoleId) : null;
  const effectiveOwner = ownerRole && ownerRole.status !== "archived" ? ownerRole : null;
  if (effectiveOwner) {
    return { targetRole: effectiveOwner, project };
  }
  const leadRole =
    project && project.status !== "archived" && project.leadRoleId
      ? ledger.roles.get(project.leadRoleId)
      : null;
  const effectiveLead = leadRole && leadRole.status !== "archived" ? leadRole : null;
  return { targetRole: effectiveLead, project };
}

function latestUpstreamDoneReport(ledger: Ledger, upstreamThreadId: string): ReportRow | null {
  const workers = ledger.workers.listByThread(upstreamThreadId);
  let bestWrite: { ts: number; rep: ReportRow } | null = null;
  let bestAny: { ts: number; rep: ReportRow } | null = null;
  for (const w of workers) {
    const wTs = w.lastEventAt ?? w.createdAt;
    for (const rep of ledger.workers.reportsForWorker(w.workerId)) {
      if (rep.status !== "done") continue;
      if (!bestAny || wTs > bestAny.ts || (wTs === bestAny.ts && rep.seq >= bestAny.rep.seq)) {
        bestAny = { ts: wTs, rep };
      }
      if (
        w.mode === "write" &&
        (!bestWrite || wTs > bestWrite.ts || (wTs === bestWrite.ts && rep.seq >= bestWrite.rep.seq))
      ) {
        bestWrite = { ts: wTs, rep };
      }
    }
  }
  return bestWrite?.rep ?? bestAny?.rep ?? null;
}

function formatGitLine(report: ReportRow | null): string {
  const g = report?.git;
  if (!g) return "无 git 记录";
  const parts = [`branch=${g.branch}`];
  if (g.base) parts.push(`base=${g.base}`);
  if (Array.isArray(g.commits) && g.commits.length > 0) {
    parts.push(`commits=${g.commits.slice(0, 3).join(",")}`);
  }
  parts.push(`ahead=${g.ahead}`, `dirty=${g.dirty}`, `pushed=${g.pushed ? "true" : "false"}`);
  return parts.join(", ");
}

/** Deterministic prompt assembled from upstream Thread title, last done report summary, `git`, and `B.goal` (§5.3.2). */
export function buildDepReadyPrompt(ledger: Ledger, thread: ThreadRow, lastEdge: ThreadDepRow): string {
  const upThread = ledger.threads.get(lastEdge.dependsOnThreadId);
  const upTitle = upThread?.title ?? lastEdge.dependsOnThreadId;
  const doneRep = latestUpstreamDoneReport(ledger, lastEdge.dependsOnThreadId);
  const doneSummary = doneRep?.summary?.trim() ? clip(doneRep.summary, 1_200) : "（无 done 汇报摘要）";
  const gitText = formatGitLine(doneRep);
  const goalText = thread.goal?.trim() ? clip(thread.goal, 1_600) : clip(thread.title, 300);

  return [
    `前置依赖已全部满足，请继续推进当前事项「${clip(thread.title, 160)}」（${thread.threadId}）。`,
    `目标（goal）：${goalText}`,
    "",
    `最后满足的上游事项：「${clip(upTitle, 160)}」（${lastEdge.dependsOnThreadId}，条件=${lastEdge.satisfyOn}${lastEdge.satisfyRef ? `，PR=${lastEdge.satisfyRef}` : ""}）`,
    `上游最后一份 done 汇报摘要：${doneSummary}`,
    `上游 git 状态：${gitText}`,
  ].join("\n");
}

export function depReadyCard(input: {
  thread: ThreadRow;
  project: ProjectRow | null;
  edge: ThreadDepRow;
  upstreamTitle: string;
  doneReport: ReportRow | null;
  target: DepReadyTargetView;
  boundPinNonce: string;
}): LocalMessage & { boundPinnedRepoId: string | null; boundPinNonce: string; staticConfirmAllowed: boolean } {
  const projBadge = input.project ? ` · #${input.project.slug}` : "";
  const summaryLine = input.doneReport?.summary?.trim() ? `上游汇报：${clip(input.doneReport.summary, 200)}` : null;
  const gitLine = input.doneReport?.git ? `上游 Git：${formatGitLine(input.doneReport)}` : null;
  const goalLine = input.thread.goal?.trim() ? `当前目标：${clip(input.thread.goal, 200)}` : null;
  const boundPinnedRepoId = input.thread.pinnedRepoId ?? null;
  const staticConfirmAllowed = input.target.mode === "pinned_ready" && Boolean(input.target.pinnedRepo);
  const buttons: LocalMessage["buttons"] = [];
  let targetLine: string;
  let footerLine: string;

  if (staticConfirmAllowed && input.target.pinnedRepo) {
    const label = input.target.pinnedRepo.displayLabel;
    targetLine = `目标仓库：${label}`;
    footerLine = `点击「启动于 ${label}」将校验当前依赖闸门并在该仓库派发写 Worker；也可先「打开事项」查看上下文。`;
    buttons.push({ label: `启动于 ${label}`, action: "depready:start", primary: true });
  } else if (input.target.mode === "pinned_unavailable" && input.target.pinnedRepo) {
    const label = input.target.pinnedRepo.displayLabel;
    const reason = input.target.unavailableDetail ?? input.target.unavailableReason ?? "当前不可派发";
    targetLine = `固定目标仓库：${label}（不可派发：${reason}）`;
    footerLine = "原固定目标仓库当前不可派发，系统不会静默切换到其他仓库；请重连目标机器，或打开事项查看与调整目标仓库。";
  } else if (input.target.candidates.length > 0) {
    targetLine = `候选仓库：${input.target.candidates.map((c) => c.displayLabel).join("、")}`;
    footerLine = "当前事项尚未固定目标仓库；请在工作台确认目标仓库后启动，或先「打开事项」查看上下文。";
  } else {
    targetLine = "目标仓库：尚未关联候选仓库";
    footerLine = "当前事项与所属项目尚未关联可用仓库；请「打开事项」进入常规派发流程。";
  }
  buttons.push({ label: "打开事项", action: `open_thread:${input.thread.threadId}` });

  return {
    text: [
      `【${clip(input.thread.title, 80)}${projBadge}】✅ 前置依赖已全部满足，可启动执行`,
      "",
      `最后满足依赖：「${clip(input.upstreamTitle, 80)}」（${input.edge.satisfyOn}${input.edge.satisfyRef ? ` · ${input.edge.satisfyRef}` : ""}）`,
      targetLine,
      ...(summaryLine ? [summaryLine] : []),
      ...(gitLine ? [gitLine] : []),
      ...(goalLine ? [goalLine] : []),
      "",
      footerLine,
    ].join("\n"),
    buttons,
    boundPinnedRepoId,
    boundPinNonce: input.boundPinNonce,
    staticConfirmAllowed,
  };
}

export function depStaleCard(input: {
  downstream: ThreadRow;
  upstreamTitle: string;
  upstreamThreadId: string;
  edge: ThreadDepRow;
}): LocalMessage {
  return {
    text: [
      `【${clip(input.downstream.title, 80)}】⚠️ 前置依赖事项已归档，依赖仍处于阻塞状态`,
      "",
      `已归档上游：「${clip(input.upstreamTitle, 80)}」（${input.upstreamThreadId}）`,
      `满足条件：${input.edge.satisfyOn}${input.edge.satisfyRef ? `（${input.edge.satisfyRef}）` : ""}`,
      "",
      "上游事项在满足该依赖前已被归档；请选择「手动满足」放行下游，或「删除依赖」移除该边。",
    ].join("\n"),
    buttons: [
      { label: "手动满足", action: "depstale:satisfy", primary: true },
      { label: "删除依赖", action: "depstale:remove" },
    ],
  };
}

export interface StewardProjectsRuntimeDeps {
  ledger: Ledger;
  dispatcher: Dispatcher;
  tx: <T>(fn: () => T) => T;
  ownerOpenIdSync: () => string | null;
  isDeviceOnline?: (deviceId: string) => boolean;
  enqueueOutbound: (input: EnqueueOutboundInput) => Promise<{ id: string }>;
  notifyWorkspaces?: () => void;
  logChannel?: (reason: string, detail: string) => void;
}

export type ReadyDeliveryOutcome =
  | { kind: "role_suggestion"; roleId: string; suggestionId: string }
  | { kind: "card"; cardId: string }
  | { kind: "skipped"; reason: string };

export class StewardProjectsRuntime {
  readonly #deps: StewardProjectsRuntimeDeps;
  readonly #inFlightEdges = new Set<string>();
  readonly #inFlightStarts = new Set<string>();

  constructor(deps: StewardProjectsRuntimeDeps) {
    this.#deps = deps;
  }

  isStartInFlight(threadId: string): boolean {
    return this.#inFlightStarts.has(threadId);
  }

  private buildProjectsApiDeps(): ProjectsApiDeps {
    return {
      ledger: this.#deps.ledger,
      tx: this.#deps.tx,
      now: () => Date.now(),
      ...(this.#deps.notifyWorkspaces ? { onChanged: this.#deps.notifyWorkspaces } : {}),
      audit: (reason, detail) => this.#deps.logChannel?.(reason, detail),
    };
  }

  /** Delivers the unlock Role suggestion or `depready:<B>:<edgeId>` card and stamps `readySignalAt` (§5.3.2). */
  async deliverReadySignal(threadId: string, edgeId: string): Promise<ReadyDeliveryOutcome> {
    if (this.#inFlightEdges.has(edgeId)) {
      return { kind: "skipped", reason: "in_flight" };
    }
    const { ledger } = this.#deps;
    const thread = ledger.threads.get(threadId);
    if (!thread || thread.archived || thread.archiving) {
      return { kind: "skipped", reason: "thread_inactive" };
    }
    const edge = ledger.deps.get(edgeId);
    if (!edge || edge.threadId !== threadId || edge.status !== "satisfied") {
      return { kind: "skipped", reason: "edge_not_satisfied" };
    }
    if (edge.readySignalAt !== null) {
      return { kind: "skipped", reason: "already_delivered" };
    }
    if (ledger.deps.statusOf(threadId).depStatus !== "ready") {
      return { kind: "skipped", reason: "thread_not_ready" };
    }

    this.#inFlightEdges.add(edgeId);
    try {
      const { targetRole, project } = resolveTargetRoleForReadyThread(ledger, thread);
      const prompt = buildDepReadyPrompt(ledger, thread, edge);
      const upThread = ledger.threads.get(edge.dependsOnThreadId);
      const upTitle = upThread?.title ?? edge.dependsOnThreadId;

      const pinNonce = ledger.threads.pinNonce(thread.threadId);
      if (targetRole && targetRole.status === "active" && roleCoversThread(ledger, targetRole, thread)) {
        const target = resolveDepReadyTarget({
          ledger, thread, project, edgeId: edge.edgeId, role: targetRole, isDeviceOnline: this.#deps.isDeviceOnline,
        });
        const defaultProfile = resolveProjectDefaultBuilderProfile(ledger, project);
        const readySkillRes = resolveDispatchSkills(ledger, {
          purpose: "worker",
          roleId: targetRole.roleId,
          fromRoleSession: true,
        });
        const proposedAction: ProposedRoleAction | null =
          target.mode === "pinned_ready" && target.pinnedRepo
            ? {
                kind: "start_worker", threadId: thread.threadId, repoRef: target.pinnedRepo.repoId,
                mode: "write", prompt, ...(defaultProfile ? { profileId: defaultProfile } : {}),
                // Always stamp skillVersions (including empty []) so 0 -> N always_worker additions trigger 409 skill_changed.
                skillVersions: readySkillRes.ok ? readySkillRes.resolved.refs : [],
              }
            : null;
        const rationaleSuffix =
          target.mode === "pinned_ready" && target.pinnedRepo
            ? `，确认后将启动于仓库「${target.pinnedRepo.displayLabel}」。`
            : target.mode === "pinned_unavailable" && target.pinnedRepo
              ? `；固定目标仓库「${target.pinnedRepo.displayLabel}」当前不可派发（${target.unavailableDetail ?? target.unavailableReason ?? "不可用"}），未切换到其他仓库。`
              : target.candidates.length > 0
                ? `；当前事项未固定仓库，请在工作台从候选仓库（${target.candidates.map((c) => c.displayLabel).join("、")}）中确认目标后启动。`
                : "（尚未关联目标仓库，请打开事项进入常规派发流程）。";
        const recorded = ledger.roleSuggestions.record({
          roleId: targetRole.roleId, dedupeKey: `dep-ready:${thread.threadId}:${edge.edgeId}`, severity: "info",
          title: `依赖已就绪，建议启动「${clip(thread.title, 60)}」`,
          rationale: `上游「${clip(upTitle, 60)}」已满足 ${edge.satisfyOn} 条件，当前事项已无阻塞依赖${rationaleSuffix}`,
          repoId: target.mode === "pinned_ready" ? target.pinnedRepo!.repoId : (thread.pinnedRepoId ?? null),
          threadId: thread.threadId, proposedAction, provenance: "event:dep-ready",
        });
        ledger.threads.recordPinBinding(`sug:${recorded.suggestion.suggestionId}`, pinNonce);
        ledger.deps.markReadySignalDelivered(edge.edgeId);
        this.#deps.notifyWorkspaces?.();
        return { kind: "role_suggestion", roleId: targetRole.roleId, suggestionId: recorded.suggestion.suggestionId };
      }

      const cardId = `depready:${thread.threadId}:${edge.edgeId}`;
      const target = resolveDepReadyTarget({
        ledger, thread, project, edgeId: edge.edgeId, role: null, isDeviceOnline: this.#deps.isDeviceOnline,
      });
      const card = depReadyCard({
        thread, project, edge, upstreamTitle: upTitle,
        doneReport: latestUpstreamDoneReport(ledger, edge.dependsOnThreadId), target, boundPinNonce: pinNonce,
      });
      await this.#deps.enqueueOutbound({
        id: cardId,
        kind: "card",
        to: this.#deps.ownerOpenIdSync() ?? OWNER_ID,
        threadId: thread.threadId,
        surfaceScope: "both",
        urgency: "push",
        card,
      });
      ledger.deps.markReadySignalDelivered(edge.edgeId);
      this.#deps.notifyWorkspaces?.();
      return { kind: "card", cardId };
    } finally {
      this.#inFlightEdges.delete(edgeId);
    }
  }

  /** Idempotent scan used post-commit, at Steward boot (`onStart`), and on periodic alarms (§5.3.3). */
  async scanAndDeliverPendingReadySignals(): Promise<number> {
    let delivered = 0;
    for (const item of this.#deps.ledger.deps.pendingReadySignals()) {
      try {
        const res = await this.deliverReadySignal(item.threadId, item.lastEdge.edgeId);
        if (res.kind !== "skipped") delivered += 1;
      } catch (err) {
        this.#deps.logChannel?.("dep_ready_delivery_failed", `${item.threadId}:${item.lastEdge.edgeId} ${errorText(err)}`);
      }
    }
    return delivered;
  }

  /** Emits `depstale:<B>:<edgeId>` cards post-commit when an archived Thread still blocks downstreams (§5.3.5). */
  async deliverStaleUpstreamCards(upstreamThreadId: string, blockingEdges: ThreadDepRow[]): Promise<number> {
    const { ledger } = this.#deps;
    const upTitle = ledger.threads.get(upstreamThreadId)?.title ?? upstreamThreadId;
    let emitted = 0;
    for (const edge of blockingEdges) {
      const latestEdge = ledger.deps.get(edge.edgeId);
      if (!latestEdge || latestEdge.status !== "blocking") continue;
      const down = ledger.threads.get(latestEdge.threadId);
      if (!down || down.archived || down.archiving) continue;
      await this.#deps.enqueueOutbound({
        id: `depstale:${down.threadId}:${latestEdge.edgeId}`,
        kind: "card",
        to: this.#deps.ownerOpenIdSync() ?? OWNER_ID,
        threadId: down.threadId,
        surfaceScope: "both",
        urgency: "push",
        card: depStaleCard({
          downstream: down,
          upstreamTitle: upTitle,
          upstreamThreadId,
          edge: latestEdge,
        }),
      });
      emitted += 1;
    }
    if (emitted > 0) this.#deps.notifyWorkspaces?.();
    return emitted;
  }

  /** Handles `depready:start`, `depstale:satisfy`, and `depstale:remove` card taps (already inbound-auth checked). */
  async handleDepCardAction(input: {
    msgId: string;
    action: string;
    cardMsgId: string;
    repoId?: string;
    targetMode?: "pinned" | "selected";
    targetToken?: string;
    throwOnRefused?: boolean;
  }): Promise<void> {
    const { action, msgId, cardMsgId } = input;
    const row = this.#deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    const reply = async (text: string, threadId?: string | null) => {
      await this.#deps.enqueueOutbound({
        kind: "text",
        to: this.#deps.ownerOpenIdSync() ?? OWNER_ID,
        text,
        threadId: threadId ?? row?.threadId ?? null,
        urgency: "push",
      });
    };

    if (action === "depready:start") {
      const m = row ? /^depready:([^:]+):([^:]+)$/.exec(row.id) : null;
      if (!m) {
        if (input.throwOnRefused) throw new WorkspaceError("card_not_found", 404);
        await reply("这张依赖就绪卡片已失效。");
        return;
      }
      const [, threadId, edgeId] = m;
      const safeCmd = `depready:${edgeId}:${msgId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 120);
      if (this.#deps.ledger.workers.byCommand(safeCmd)) {
        return;
      }
      let parsedCard: unknown = null;
      try {
        const fullRow = row ? this.#deps.ledger.outbound.row(row.id) : null;
        parsedCard = (JSON.parse(String(fullRow?.payload ?? "{}")) as { card?: unknown }).card ?? null;
      } catch {
        // Ignore malformed legacy payload; extractCardDepReadyBinding defaults safely.
      }
      const binding = extractCardDepReadyBinding(parsedCard);
      const check = validateDepReadyConfirmation({
        ledger: this.#deps.ledger,
        threadId: threadId!,
        edgeId: edgeId!,
        isDeviceOnline: this.#deps.isDeviceOnline,
        requestedRepoId: input.repoId ?? null,
        requestedTargetMode: input.targetMode ?? null,
        requestedTargetToken: input.targetToken ?? null,
        boundPinnedRepoId: binding.boundPinnedRepoId,
        boundPinNonce: binding.boundPinNonce,
        staticConfirmAllowed: binding.staticConfirmAllowed,
      });
      if (!check.ok) {
        if (input.throwOnRefused) {
          throw new WorkspaceError(
            check.code === "ready_signal_stale" ? "already_handled" : check.code,
            check.status,
            { reason: check.reasonText, ...(check.details ?? {}) },
          );
        }
        await reply(check.reasonText, threadId!);
        this.#deps.notifyWorkspaces?.();
        return;
      }
      if (this.#inFlightStarts.has(check.thread.threadId)) {
        if (input.throwOnRefused) throw new WorkspaceError("already_handled", 409);
        await reply("当前事项正在启动中，请勿重复确认。", check.thread.threadId);
        return;
      }
      this.#inFlightStarts.add(check.thread.threadId);
      try {
        const edge = this.#deps.ledger.deps.get(edgeId!);
        const prompt = edge
          ? buildDepReadyPrompt(this.#deps.ledger, check.thread, edge)
          : `前置依赖已满足，请推进事项「${check.thread.title}」：${check.thread.goal || check.thread.title}`;
        const outcome = await this.#deps.dispatcher.startWorker({
          prompt,
          repoRef: check.repoId,
          exactRepoId: true,
          requireOnlineNow: true,
          threadId: check.thread.threadId,
          ...(check.defaultProfileId ? { profile: check.defaultProfileId } : {}),
          mode: "write",
          provenance: `user:${msgId}`,
          cmdId: safeCmd,
          createdFromMsg: msgId,
        });
        if (outcome.kind !== "dispatched") {
          if (input.throwOnRefused) {
            if (outcome.kind === "asked_offline" || outcome.error === "machine_offline") {
              throw new WorkspaceError("machine_offline", 409, {
                reason: outcome.kind === "refused" ? outcome.reason : "目标机器当前离线，未直接派发写 Worker。",
              });
            }
            if (outcome.error === "blocked_by_dependencies") {
              throw new WorkspaceError("blocked_by_dependencies", 409, {
                reason: outcome.reason,
                blocking: outcome.blocking ?? [],
              });
            }
            throw new WorkspaceError("dispatch_refused", 409, { reason: outcome.reason });
          }
          await reply(
            outcome.kind === "refused" ? `未能启动写 Worker：${outcome.reason}` : "目标机器当前离线，未直接派发写 Worker。",
            check.thread.threadId,
          );
          this.#deps.notifyWorkspaces?.();
          return;
        }
        this.#deps.ledger.ownerInputs.record(
          "local",
          msgId,
          `确认启动已解锁事项（仓库：${check.displayLabel}）`,
          check.thread.threadId,
        );
        await reply(`已在仓库「${check.displayLabel}」启动写 Worker ${outcome.workerId}（@${outcome.machineName}）。`, check.thread.threadId);
        this.#deps.notifyWorkspaces?.();
      } finally {
        this.#inFlightStarts.delete(check.thread.threadId);
      }
      return;
    }

    if (action === "depstale:satisfy" || action === "depstale:remove") {
      const staleMatch = row ? /^depstale:([^:]+):([^:]+)$/.exec(row.id) : null;
      if (!staleMatch) {
        await reply("这张归档依赖提醒卡片已失效。");
        return;
      }
      const [, threadId, edgeId] = staleMatch;
      const safeReqId = `card_${msgId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
      const cpAction = action === "depstale:satisfy" ? "satisfy_manual" : "remove";
      try {
        this.#deps.ledger.ownerInputs.record(
          "local",
          msgId,
          cpAction === "satisfy_manual" ? "手动满足已归档前置依赖" : "删除已归档前置依赖",
          threadId!,
        );
        mutateThreadDepsControlPlane(this.buildProjectsApiDeps(), {
          id: safeReqId,
          action: cpAction,
          edgeId: edgeId!,
        });
        await this.scanAndDeliverPendingReadySignals();
        await reply(
          cpAction === "satisfy_manual"
            ? `已手动标记前置依赖（${edgeId}）为已满足。`
            : `已删除前置依赖（${edgeId}）。`,
          threadId!,
        );
      } catch (err) {
        const code = err instanceof WorkspaceError ? err.code : errorText(err);
        await reply(`处理归档依赖卡片失败：${code}`, threadId!);
      }
    }
  }
}
