// ADR-0011 Owner Workflow Slice 1: server-side confirmation gate and Role/Workspace adapters
// enforcing display-version `targetToken` binding, exact `repoId` dispatch, and zero offline queueing.
import { ProposedRoleActionSchema } from "@isaac2ingrid/protocol";
import { saveReplay } from "./control-plane-replay.ts";
import {
  computeDepReadyTargetToken,
  resolveDepReadyTarget,
  resolveProjectDefaultBuilderProfile,
  type DepReadyUnavailableReason,
} from "./dep-ready-target.ts";
import type { BlockingDepSummary } from "./dispatch-dep-gate.ts";
import type { StartWorkerInput, StartWorkerOutcome } from "./dispatch.ts";
import { resolveDispatchSkills, skillVersionRefsEqual } from "./dispatch-skills.ts";
import type { ProjectRow } from "./ledger-projects.ts";
import type { ThreadRow } from "./ledger-types.ts";
import type { Ledger, ResidentRoleRow, RoleSuggestionRow } from "./ledger.ts";
import { formatRoleSuggestionSummary, resolveStartWorkerRepoTarget } from "./role-templates.ts";
import { WorkspaceError, type CardView, type WorkspaceActionInput } from "./workspace.ts";

export type DepReadyConfirmFailureCode =
  | "thread_not_found"
  | "thread_archived"
  | "blocked_by_dependencies"
  | "ready_signal_stale"
  | "pinned_repo_changed"
  | "repo_selection_required"
  | "repo_target_invalid"
  | DepReadyUnavailableReason;

export type DepReadyConfirmCheck =
  | { ok: true; thread: ThreadRow; project: ProjectRow | null; repoId: string; displayLabel: string; targetMode: "pinned" | "selected"; defaultProfileId?: string }
  | { ok: false; status: number; code: DepReadyConfirmFailureCode; reasonText: string; details?: Record<string, unknown> };

export function extractCardDepReadyBinding(cardPayload: unknown): {
  boundPinnedRepoId: string | null;
  boundPinNonce: string | null;
  staticConfirmAllowed: boolean;
} {
  const obj =
    cardPayload !== null && typeof cardPayload === "object"
      ? (cardPayload as { boundPinnedRepoId?: unknown; boundPinNonce?: unknown; staticConfirmAllowed?: unknown; buttons?: unknown })
      : {};
  const boundPinnedRepoId = typeof obj.boundPinnedRepoId === "string" && obj.boundPinnedRepoId.trim() ? obj.boundPinnedRepoId.trim() : null;
  const boundPinNonce = typeof obj.boundPinNonce === "string" && obj.boundPinNonce.trim() ? obj.boundPinNonce.trim() : null;
  const hasStartBtn =
    Array.isArray(obj.buttons) &&
    obj.buttons.some((b) => b !== null && typeof b === "object" && (b as { action?: unknown }).action === "depready:start");
  const staticConfirmAllowed =
    typeof obj.staticConfirmAllowed === "boolean" ? obj.staticConfirmAllowed : Boolean(boundPinnedRepoId && hasStartBtn);
  return { boundPinnedRepoId, boundPinNonce, staticConfirmAllowed };
}

export function extractSuggestionDepReadyPinNonce(provenance: string | null | undefined): string | null {
  if (typeof provenance !== "string") return null;
  const m = /^event:dep-ready:nonce=(.+)$/.exec(provenance.trim());
  return m?.[1]?.trim() || null;
}

const fail = (
  status: number,
  code: DepReadyConfirmFailureCode,
  reasonText: string,
  details?: Record<string, unknown>,
): DepReadyConfirmCheck => ({ ok: false, status, code, reasonText, ...(details ? { details } : {}) });

export function validateDepReadyConfirmation(input: {
  ledger: Ledger;
  threadId: string;
  edgeId: string | null;
  role?: Pick<ResidentRoleRow, "name" | "scopeMode" | "scopedRepoIds"> | null;
  preferredProfileId?: string | null;
  isDeviceOnline?: (deviceId: string) => boolean;
  requestedRepoId?: string | null;
  requestedTargetMode?: "pinned" | "selected" | null;
  requestedTargetToken?: string | null;
  boundPinnedRepoId?: string | null;
  boundPinNonce?: string | null;
  staticConfirmAllowed?: boolean;
}): DepReadyConfirmCheck {
  const { ledger, threadId, edgeId } = input;
  const thread = ledger.threads.get(threadId);
  if (!thread) return fail(404, "thread_not_found", "该事项不存在，未启动写任务。");
  if (thread.archived || thread.archiving) return fail(409, "thread_archived", "该事项已归档或正在归档，未启动写任务。");

  const depState = ledger.deps.statusOf(thread.threadId);
  if (depState.depStatus === "blocked") {
    const blocking: BlockingDepSummary[] = depState.blocking.map((b) => ({
      threadId: b.threadId,
      title: b.title,
      satisfyOn: b.satisfyOn,
      ...(b.satisfyRef ? { satisfyRef: b.satisfyRef } : {}),
    }));
    const names = blocking.map((b) => `「${b.title}」`).join("、");
    return fail(409, "blocked_by_dependencies", `当前事项仍受未满足的前置依赖阻塞（blocked_by_dependencies：${names}），未启动写 Worker。`, { blocking });
  }
  if (depState.depStatus !== "ready" || (edgeId && !ledger.deps.isReadyCardOpen(thread.threadId, edgeId))) {
    return fail(409, "ready_signal_stale", "当前依赖就绪确认已过期或状态已变更，请刷新后重新确认。");
  }

  const reqRepoId = input.requestedRepoId?.trim() || null;
  const reqMode = input.requestedTargetMode ?? null;
  const reqToken = input.requestedTargetToken?.trim() || null;
  if ((reqRepoId !== null) !== (reqMode !== null) || (reqToken !== null && reqMode === null)) {
    return fail(400, "repo_target_invalid", "目标仓库确认参数不完整（需成对提供 repoId 与 targetMode）。");
  }

  const livePinned = thread.pinnedRepoId ?? null;
  const livePinNonce = ledger.threads.pinNonce(thread.threadId);
  const currentToken = computeDepReadyTargetToken(thread, livePinNonce, edgeId);
  const boundPinned = input.boundPinnedRepoId?.trim() || null;
  const boundNonce = input.boundPinNonce?.trim() || null;
  const pinChangedSinceCreation =
    livePinned !== boundPinned || (boundNonce !== null && livePinNonce !== boundNonce);

  if (reqToken !== null && reqToken !== currentToken) {
    return fail(409, "pinned_repo_changed", "目标仓库自上次展示后已变更，未按新目标执行旧确认，请刷新后重新确认。", {
      currentPinnedRepoId: livePinned,
    });
  }
  if (pinChangedSinceCreation && reqToken !== currentToken) {
    return fail(409, "pinned_repo_changed", "该事项的目标仓库在卡片或建议生成后已发生变更，请刷新查看最新目标后再确认。", {
      expectedRepoId: boundPinned, currentPinnedRepoId: livePinned,
    });
  }

  if (reqMode === "pinned") {
    if (!livePinned || livePinned !== reqRepoId) {
      return fail(409, "pinned_repo_changed", "该事项的固定目标仓库已发生变更，未按新仓库执行旧确认，请刷新后重新确认。", {
        expectedRepoId: reqRepoId, currentPinnedRepoId: livePinned,
      });
    }
  } else if (reqMode === "selected") {
    if (livePinned !== null) {
      return fail(409, "pinned_repo_changed", "该事项已绑定固定目标仓库，请刷新核对新目标仓库后再确认。", {
        expectedRepoId: null, currentPinnedRepoId: livePinned,
      });
    }
  } else {
    const staticAllowed = input.staticConfirmAllowed === true && boundPinned !== null && !pinChangedSinceCreation;
    if (!staticAllowed) {
      if (pinChangedSinceCreation) {
        return fail(409, "pinned_repo_changed", "该事项的目标仓库在展示后已变更，请刷新核对后再确认。", {
          expectedRepoId: boundPinned, currentPinnedRepoId: livePinned,
        });
      }
      return fail(409, "repo_selection_required", "请在工作台明确选择或确认有效目标仓库后再启动。");
    }
  }

  const project = thread.projectId ? ledger.projects.get(thread.projectId) : null;
  const effectiveProfileId =
    input.preferredProfileId !== undefined
      ? (input.preferredProfileId || undefined)
      : resolveProjectDefaultBuilderProfile(ledger, project);
  if (effectiveProfileId && !ledger.profiles.get(effectiveProfileId)) {
    return fail(409, "not_dispatchable", `角色画像「${effectiveProfileId}」不存在或已移除。`);
  }
  const target = resolveDepReadyTarget({
    ledger,
    thread,
    project,
    edgeId,
    role: input.role ?? null,
    preferredProfileId: effectiveProfileId ?? null,
    isDeviceOnline: input.isDeviceOnline,
  });

  if (livePinned) {
    const pinned = target.pinnedRepo!;
    if (target.mode !== "pinned_ready" || !pinned.dispatchable) {
      return fail(
        409,
        pinned.unavailableReason ?? "not_dispatchable",
        pinned.unavailableDetail ?? `固定仓库「${pinned.displayLabel}」当前不可派发。`,
        { repoId: pinned.repoId },
      );
    }
    return {
      ok: true, thread, project, repoId: pinned.repoId, displayLabel: pinned.displayLabel, targetMode: "pinned",
      ...(effectiveProfileId ? { defaultProfileId: effectiveProfileId } : {}),
    };
  }

  const chosen = target.candidates.find((c) => c.repoId === reqRepoId);
  if (!chosen) {
    return fail(409, "repo_target_invalid", `所选仓库「${reqRepoId}」不在当前事项或所属项目的有效候选仓库列表中。`, { repoId: reqRepoId });
  }
  if (!chosen.dispatchable) {
    return fail(
      409,
      chosen.unavailableReason ?? "not_dispatchable",
      chosen.unavailableDetail ?? `所选仓库「${chosen.displayLabel}」当前不可派发。`,
      { repoId: chosen.repoId },
    );
  }
  return {
    ok: true, thread, project, repoId: chosen.repoId, displayLabel: chosen.displayLabel, targetMode: "selected",
    ...(effectiveProfileId ? { defaultProfileId: effectiveProfileId } : {}),
  };
}

export function preflightWorkspaceDepReadyAction(opts: {
  ledger: Ledger;
  input: WorkspaceActionInput;
  cardPayload: unknown;
  view: CardView;
  isStartInFlight: (threadId: string) => boolean;
  isDeviceOnline?: (deviceId: string) => boolean;
}): void {
  const { ledger, input, cardPayload, view, isStartInFlight, isDeviceOnline } = opts;
  const isDepReadyStart = input.cardId.startsWith("depready:") && input.action === "depready:start";
  if (!isDepReadyStart) {
    if (input.repoId || input.targetMode || input.targetToken) {
      throw new WorkspaceError("bad_request", 400);
    }
    if (!view.buttons.some((button) => button.action === input.action)) {
      throw new WorkspaceError("bad_action", 400);
    }
    return;
  }
  const m = /^depready:([^:]+):(dep_[^:]+)$/.exec(input.cardId);
  if (!m) throw new WorkspaceError("already_handled", 409);
  const [, threadId, edgeId] = m;
  if (isStartInFlight(threadId!)) throw new WorkspaceError("already_handled", 409);

  const binding = extractCardDepReadyBinding(cardPayload);
  const check = validateDepReadyConfirmation({
    ledger,
    threadId: threadId!,
    edgeId: edgeId!,
    isDeviceOnline,
    requestedRepoId: input.repoId ?? null,
    requestedTargetMode: input.targetMode ?? null,
    requestedTargetToken: input.targetToken ?? null,
    boundPinnedRepoId: binding.boundPinnedRepoId,
    boundPinNonce: binding.boundPinNonce,
    staticConfirmAllowed: binding.staticConfirmAllowed,
  });
  if (!check.ok) {
    throw new WorkspaceError(
      check.code === "ready_signal_stale" ? "already_handled" : check.code,
      check.status,
      { reason: check.reasonText, ...check.details },
    );
  }
}

export async function executeDepReadyRoleSuggestionAccept(opts: {
  ledger: Ledger;
  tx: <T>(fn: () => T) => T;
  startWorker?: (input: StartWorkerInput, session?: string) => Promise<StartWorkerOutcome>;
  isDeviceOnline?: (deviceId: string) => boolean;
  onChanged?: () => void;
  audit: (reason: string, detail: string) => void;
  buildPrompt: (ledger: Ledger, thread: ThreadRow, edgeId: string) => string;
  role: ResidentRoleRow;
  suggestion: RoleSuggestionRow;
  depReadyKey: { threadId: string; edgeId: string };
  id: string;
  key: string;
  reqSig: string;
  expectedCreatedAt: number;
  requestedRepoId?: string;
  requestedTargetMode?: "pinned" | "selected";
  requestedTargetToken?: string;
}): Promise<unknown> {
  const { ledger, role, suggestion, depReadyKey, id, key, reqSig, expectedCreatedAt } = opts;
  const targetThread = ledger.threads.get(depReadyKey.threadId);
  if (!targetThread) throw new WorkspaceError("thread_not_found", 404);
  if (targetThread.ownerRoleId && targetThread.ownerRoleId !== role.roleId) {
    const other = ledger.roles.get(targetThread.ownerRoleId);
    if (other && other.status !== "archived") {
      throw new WorkspaceError("scope_violation", 403, { threadId: targetThread.threadId, ownerRoleId: other.roleId });
    }
  }
  const cmdId = `role-sug:${suggestion.suggestionId}:${suggestion.createdAt}`;
  const priorWorker = ledger.workers.byCommand(cmdId);
  if (priorWorker && priorWorker.repoId) {
    const summaryText = formatRoleSuggestionSummary(ledger, role, {
      kind: "start_worker", threadId: priorWorker.threadId, repoRef: priorWorker.repoId, mode: "write",
      prompt: opts.buildPrompt(ledger, targetThread, depReadyKey.edgeId),
      ...(priorWorker.profileId ? { profileId: priorWorker.profileId } : {}),
    }).summary;
    const machineName = ledger.machines.get(priorWorker.deviceId)?.name ?? priorWorker.deviceId;
    const outcome: StartWorkerOutcome = {
      kind: "dispatched", workerId: priorWorker.workerId, threadId: priorWorker.threadId,
      agent: priorWorker.agent, machineName, repoId: priorWorker.repoId, queued: false, created: false,
    };
    return opts.tx(() => {
      const updated = ledger.roleSuggestions.markAccepted(role.roleId, suggestion.suggestionId, priorWorker.threadId, expectedCreatedAt);
      const out = { ok: true, id, suggestion: updated, renderedSummary: summaryText, outcome };
      saveReplay(ledger, key, reqSig, out);
      return out;
    });
  }

  let storedAct: { prompt?: string; repoRef?: string; profileId?: string; skillSlugs?: string[]; skillVersions?: Array<{ slug: string; sha256: string }> } | null = null;
  if (suggestion.proposedActionJson) {
    try {
      const p = ProposedRoleActionSchema.safeParse(JSON.parse(suggestion.proposedActionJson));
      if (p.success && p.data.kind === "start_worker") storedAct = p.data;
    } catch {
      // Fall through to live validation.
    }
  }
  if (storedAct?.profileId && !ledger.profiles.get(storedAct.profileId)) {
    throw new WorkspaceError("profile_not_found", 404, { profileId: storedAct.profileId });
  }
  const liveSkills = resolveDispatchSkills(ledger, {
    purpose: "worker",
    roleId: role.roleId,
    fromRoleSession: true,
    explicitSlugs: storedAct?.skillSlugs,
  });
  if (storedAct?.skillVersions !== undefined) {
    if (!liveSkills.ok || !skillVersionRefsEqual(storedAct.skillVersions, liveSkills.resolved.refs)) {
      throw new WorkspaceError("skill_changed", 409, {
        reason: liveSkills.ok ? "建议绑定的托管技能版本已发生变化，请刷新并重新确认。" : liveSkills.reason,
        expected: storedAct.skillVersions,
        current: liveSkills.ok ? liveSkills.resolved.refs : [],
      });
    }
  } else {
    // Unpinned dep-ready suggestion (`proposedAction = null`) or legacy row without stamped skillVersions:
    // fail closed if always_worker skill budget is broken or if any always_worker binding/skill changed after suggestion creation.
    if (!liveSkills.ok) {
      throw new WorkspaceError("skill_changed", 409, {
        reason: liveSkills.reason,
        expected: [],
        current: [],
      });
    }
    const mutatedAfterSuggestion = ledger.roleSkills
      .forRole(role.roleId)
      .some((b) => b.attachMode === "always_worker" && (b.updatedAt > suggestion.createdAt || b.boundAt > suggestion.createdAt));
    if (mutatedAfterSuggestion) {
      throw new WorkspaceError("skill_changed", 409, {
        reason: "岗位自动附带技能在建议生成后发生变更，请刷新并重新确认。",
        expected: [],
        current: liveSkills.resolved.refs,
      });
    }
  }
  let resolvedStoredRepoId: string | null = null;
  if (storedAct?.repoRef) {
    const targetRes = resolveStartWorkerRepoTarget(ledger, role, storedAct.repoRef);
    resolvedStoredRepoId = targetRes.ok ? (targetRes.checkRepoId ?? storedAct.repoRef) : storedAct.repoRef;
  }
  const check = validateDepReadyConfirmation({
    ledger,
    threadId: depReadyKey.threadId,
    edgeId: depReadyKey.edgeId,
    role,
    ...(storedAct?.profileId ? { preferredProfileId: storedAct.profileId } : {}),
    isDeviceOnline: opts.isDeviceOnline,
    requestedRepoId: opts.requestedRepoId ?? null,
    requestedTargetMode: opts.requestedTargetMode ?? null,
    requestedTargetToken: opts.requestedTargetToken ?? null,
    boundPinnedRepoId: resolvedStoredRepoId ?? suggestion.repoId ?? null,
    boundPinNonce: ledger.threads.readPinBinding(`sug:${suggestion.suggestionId}`) ?? extractSuggestionDepReadyPinNonce(suggestion.provenance),
    staticConfirmAllowed: Boolean(resolvedStoredRepoId),
  });
  if (!check.ok) {
    const errCode = check.code === "ready_signal_stale" ? "suggestion_stale" : check.code;
    throw new WorkspaceError(errCode, check.status, { reason: check.reasonText, ...check.details });
  }
  const profileId = storedAct?.profileId ?? check.defaultProfileId;
  if (profileId && !ledger.profiles.get(profileId)) {
    throw new WorkspaceError("profile_not_found", 404, { profileId });
  }
  if (!opts.startWorker) throw new WorkspaceError("dispatch_unavailable", 503);
  const prompt = storedAct?.prompt ?? opts.buildPrompt(ledger, check.thread, depReadyKey.edgeId);

  ledger.webRequests.start(key, JSON.stringify({ req: reqSig }));
  let outcome: StartWorkerOutcome;
  try {
    outcome = await opts.startWorker({
      prompt,
      repoRef: check.repoId,
      exactRepoId: true,
      requireOnlineNow: true,
      threadId: check.thread.threadId,
      ...(profileId ? { profile: profileId } : {}),
      ...(storedAct?.skillSlugs ? { skillSlugs: storedAct.skillSlugs } : {}),
      expectedSkillVersions: storedAct?.skillVersions ?? liveSkills.resolved.refs,
      ownerRoleId: role.roleId,
      fromRoleSession: true,
      mode: "write",
      provenance: `user:web:${id}`,
      cmdId,
      createdFromMsg: null,
    });
  } catch (err) {
    ledger.webRequests.abandon(key);
    throw err;
  }
  if (outcome.kind !== "dispatched") {
    ledger.webRequests.abandon(key);
    if (outcome.kind === "refused" && outcome.error === "skill_changed") {
      throw new WorkspaceError("skill_changed", 409, { reason: outcome.reason });
    }
    if (outcome.kind === "asked_offline" || outcome.error === "machine_offline") {
      throw new WorkspaceError("machine_offline", 409, {
        reason: outcome.kind === "refused" ? outcome.reason : "目标机器当前离线，未启动写任务。",
      });
    }
    if (outcome.error === "blocked_by_dependencies") {
      throw new WorkspaceError("blocked_by_dependencies", 409, { blocking: outcome.blocking ?? [], reason: outcome.reason });
    }
    throw new WorkspaceError("dispatch_refused", 409, { reason: outcome.reason });
  }
  const summaryText = formatRoleSuggestionSummary(ledger, role, {
    kind: "start_worker", threadId: check.thread.threadId, repoRef: check.repoId, mode: "write", prompt,
    ...(profileId ? { profileId } : {}),
  }).summary;
  const accepted = opts.tx(() => {
    const updated = ledger.roleSuggestions.markAccepted(role.roleId, suggestion.suggestionId, outcome.threadId, expectedCreatedAt);
    const out = { ok: true, id, suggestion: updated, renderedSummary: summaryText, outcome };
    saveReplay(ledger, key, reqSig, out);
    return out;
  });
  opts.onChanged?.();
  opts.audit("role_suggestion_accepted", `${role.roleId}:${suggestion.suggestionId}:start_worker:${check.repoId}`);
  return accepted;
}
