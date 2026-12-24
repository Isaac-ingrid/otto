// Resident Roles Stage 2 runtime service (ADR-0024 §5):
// - Lazy Role PiSession creation with single-flight locking & charter seeding
// - Home -> Role explicit delegation (`delegateInstructionToRole`)
// - Role <-> Role peer handoff (`handoffBetweenRoles`) with anti-spoof envelope & loop breaker
// - Urgent Role suggestion Needs you card delivery (`notifyUrgentRoleSuggestion`)
import { wrapPeerAgentMessage } from "@isaac2ingrid/protocol";
import { MAX_AUTO_HOPS, type Ledger, type ResidentRoleRow, type RunRow, type WakeRow } from "./ledger.ts";
import type { RoleSuggestionRow } from "./ledger-role-suggestions.ts";
import { roleUrgentSuggestionCard } from "./report-template.ts";
import { formatRoleSuggestionSummary, roleCoversRepo } from "./role-templates.ts";
import { errorText, type EnqueueOutboundInput } from "./steward-types.ts";
import { escapeMarkers } from "./wake-text.ts";

export interface RolesRuntimeDeps {
  ledger: Ledger;
  tx: <T>(fn: () => T) => T;
  createPiSession: () => Promise<{ id: string }>;
  ownerOpenIdSync?: () => string | null;
  ensureSessionModel?: (session: string) => Promise<boolean>;
  canSubmitToSession?: (session: string, operationId: string) => boolean;
  cancelRun?: (run: RunRow, reason: string) => void;
  submitPiInput?: (text: string, opts: { session: string; operationId: string }) => Promise<unknown>;
  enqueueOutbound?: (input: EnqueueOutboundInput) => Promise<{ id: string }>;
  ensureWorkspaceStream?: () => void;
  pollRuns?: () => void;
  deliverOutbound?: () => void;
  currentRunHops?: (session: string) => Promise<number>;
  logChannel?: (reason: string, detail: string) => void;
}

const ROLE_SEED_MAX_CHARS = 2_000;

/** First-turn trusted system context injected once when a Role PiSession opens or rotates. */
export function buildRoleSessionSeed(ledger: Ledger, role: ResidentRoleRow): string {
  const scopeDesc =
    role.scopeMode === "all_repos"
      ? "全部已登记仓库"
      : role.scopedRepoIds.length > 0
        ? `仅限仓库：${role.scopedRepoIds.join(", ")}`
        : "未绑定任何仓库";
  const routes = ledger.inboundRoutes.list({ targetRoleId: role.roleId, enabledOnly: true });
  const parts = [
    `（系统注：这是常驻岗位「${escapeMarkers(role.name)}」（@${escapeMarkers(role.slug)}，${role.roleId}，会话代际 Gen ${role.sessionGeneration ?? 1}）的专属独立会话首轮上下文。` +
      `工具预设：${role.allowedToolPreset}；仓库作用域：${escapeMarkers(scopeDesc)}；启用入站路由数：${routes.length}。）`,
  ];
  const ownedThreads = ledger.threads.list().filter((t) => t.ownerRoleId === role.roleId).slice(0, 6);
  if (ownedThreads.length > 0) {
    const lines = ownedThreads.map((t) => {
      const q = ledger.questions.openForThread(t.threadId);
      const latestWorker = ledger.workers.listByThread(t.threadId).at(-1);
      const branchPart = latestWorker?.branch ? ` · 分支 ${escapeMarkers(latestWorker.branch)}` : "";
      const summaryPart = t.summary ? `：${escapeMarkers(t.summary.slice(0, 140))}` : "";
      const qPart = q ? ` [未决提问：${escapeMarkers(q.text.slice(0, 80))}]` : "";
      return `- ${t.threadId}「${escapeMarkers(t.title)}」[${t.state}]${branchPart}${summaryPart}${qPart}`;
    });
    parts.push(`本岗位活跃事项：\n${lines.join("\n")}`);
  }
  const joined = parts.join("\n");
  const bounded = joined.length <= ROLE_SEED_MAX_CHARS ? joined : `${joined.slice(0, ROLE_SEED_MAX_CHARS - 1)}…`;
  return `${bounded}\n\n`;
}

export class StewardRolesRuntime {
  readonly #deps: RolesRuntimeDeps;
  readonly #pendingSessionCreates = new Map<string, Promise<{ sessionId: string; needsSeed: boolean }>>();

  constructor(deps: RolesRuntimeDeps) {
    this.#deps = deps;
  }

  clearForTests(): void {
    this.#pendingSessionCreates.clear();
  }

  /**
   * Lazily opens a Role's dedicated PiSession via `piHarness.sessions.create()` (active or
   * paused only; archived refuses and falls back to `"1"`). Uses an in-flight map and atomic
   * `setPiSession` CAS to coalesce concurrent callers onto one durable session.
   */
  async ensureRoleSession(roleId: string): Promise<{ sessionId: string; needsSeed: boolean }> {
    const current = this.#deps.ledger.roles.get(roleId);
    if (!current || current.status === "archived") {
      return { sessionId: "1", needsSeed: false };
    }
    if (current.piSessionId) {
      return {
        sessionId: current.piSessionId,
        needsSeed: !this.#deps.ledger.threads.hasRunsForSession(current.piSessionId),
      };
    }

    const inflight = this.#pendingSessionCreates.get(roleId);
    if (inflight) {
      await inflight;
      const refreshed = this.#deps.ledger.roles.get(roleId);
      if (!refreshed || refreshed.status === "archived" || !refreshed.piSessionId) {
        return { sessionId: "1", needsSeed: false };
      }
      return {
        sessionId: refreshed.piSessionId,
        needsSeed: !this.#deps.ledger.threads.hasRunsForSession(refreshed.piSessionId),
      };
    }

    const promise = (async (): Promise<{ sessionId: string; needsSeed: boolean }> => {
      const created = await this.#deps.createPiSession();
      const candidate = created.id;
      const winner = this.#deps.tx(() => this.#deps.ledger.roles.setPiSession(roleId, candidate));
      if (!winner) return { sessionId: "1", needsSeed: false };
      return {
        sessionId: winner,
        needsSeed: !this.#deps.ledger.threads.hasRunsForSession(winner),
      };
    })();
    this.#pendingSessionCreates.set(roleId, promise);
    try {
      return await promise;
    } finally {
      this.#pendingSessionCreates.delete(roleId);
    }
  }

  /** ADR-0029: allocate a fresh pi-durable conversation and atomically rotate the Role when idle. */
  async rotateRoleSession(
    roleId: string,
    reason: string,
  ): Promise<
    | { ok: true; sessionId: string; previousSessionId: string | null; generation: number }
    | { ok: false; status: 404 | 409; code: "role_not_found" | "role_archived" | "run_in_progress" }
  > {
    const pre = this.#deps.ledger.roles.get(roleId);
    if (!pre) return { ok: false, status: 404, code: "role_not_found" };
    if (pre.status === "archived") return { ok: false, status: 409, code: "role_archived" };
    if (pre.piSessionId && this.#deps.ledger.runs.hasOpenForSession(pre.piSessionId)) {
      return { ok: false, status: 409, code: "run_in_progress" };
    }
    const created = await this.#deps.createPiSession();
    const res = this.#deps.ledger.roles.rotatePiSession(roleId, created.id);
    if (!res.ok) {
      return { ok: false, status: res.code === "role_not_found" ? 404 : 409, code: res.code };
    }
    const generation = res.role.sessionGeneration;
    this.#deps.ledger.timeline.add(
      null,
      "session_rotated",
      `常驻岗位「${res.role.name}」会话已轮换至 Gen ${generation}（原因：${reason}）`,
      { roleId, reason, generation, previousSessionId: res.previousSessionId, nextSessionId: created.id },
    );
    return { ok: true, sessionId: created.id, previousSessionId: res.previousSessionId, generation };
  }

  /** Home -> Role explicit delegation (`delegate_to_role`). */
  async delegateInstructionToRole(input: {
    roleId: string;
    text: string;
    originKind: "user" | "event" | "routine" | "followup";
    provenance: string;
    threadId?: string;
    taskId: string;
    session?: string;
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const preRole = this.#deps.ledger.roles.get(input.roleId);
    if (!preRole || preRole.status === "archived") {
      return { ok: false, reason: "role_archived_or_missing" };
    }
    const isUserOrigin = input.originKind === "user";
    if (!isUserOrigin && preRole.status !== "active") {
      return { ok: false, reason: "role_paused" };
    }
    if (input.threadId) {
      const preThread = this.#deps.ledger.threads.get(input.threadId);
      if (!preThread) return { ok: false, reason: "thread_not_found" };
      if (preThread.archived || preThread.archiving) return { ok: false, reason: "thread_archived" };
      if (preThread.ownerRoleId !== preRole.roleId) return { ok: false, reason: "thread_owner_mismatch" };
      if (preThread.piSessionId) return { ok: false, reason: "thread_has_dedicated_session" };
    }

    const openedSession = await this.ensureRoleSession(preRole.roleId);
    if (openedSession.sessionId === "1") {
      return { ok: false, reason: "role_session_unavailable" };
    }
    const session = openedSession.sessionId;
    const operationId = `delegate:${input.taskId}`;
    const replyTo = isUserOrigin && input.provenance.startsWith("user:")
      ? input.provenance.slice("user:".length)
      : undefined;
    const relaySource = isUserOrigin ? null : input.provenance;

    const admitted = this.#deps.tx((): { ok: true; runText: string } | { ok: false; reason: string } => {
      const role = this.#deps.ledger.roles.get(input.roleId);
      if (!role || role.status === "archived" || !role.piSessionId) {
        return { ok: false, reason: "role_archived_or_missing" };
      }
      if (!isUserOrigin && role.status !== "active") {
        return { ok: false, reason: "role_paused" };
      }
      const thread = input.threadId ? this.#deps.ledger.threads.get(input.threadId) : null;
      if (input.threadId) {
        if (!thread) return { ok: false, reason: "thread_not_found" };
        if (thread.archived || thread.archiving) return { ok: false, reason: "thread_archived" };
        if (thread.ownerRoleId !== role.roleId) return { ok: false, reason: "thread_owner_mismatch" };
        if (thread.piSessionId) return { ok: false, reason: "thread_has_dedicated_session" };
      }

      const nextHops = ((thread?.autoHops ?? 0) + 1);
      if (thread && !isUserOrigin && nextHops > MAX_AUTO_HOPS) {
        return { ok: false, reason: "auto_hops_exceeded" };
      }

      const seedPrefix = !this.#deps.ledger.threads.hasRunsForSession(role.piSessionId)
        ? buildRoleSessionSeed(this.#deps.ledger, role)
        : "";
      const note = thread
        ? `（系统注：主对话根据授权来源 ${escapeMarkers(input.provenance)} 将针对本岗位名下 Thread「${escapeMarkers(thread.title)}」（${thread.threadId}）的以下指令委派给当前岗位处理。）\n`
        : `（系统注：主对话根据授权来源 ${escapeMarkers(input.provenance)} 将以下指令委派给当前常驻岗位「${escapeMarkers(role.name)}」（${role.roleId}）处理。）\n`;
      const runText = `${seedPrefix}${note}${escapeMarkers(input.text)}`;

      const opened = this.#deps.ledger.runs.open(operationId, input.originKind, runText, {
        ...(replyTo ? { replyTo } : {}),
        ...(relaySource ? { relaySource } : {}),
        channel: "local",
        routedThreadId: thread?.threadId ?? null,
        piSessionId: role.piSessionId,
        roleId: role.roleId,
        ...(isUserOrigin ? {} : { autoHops: nextHops }),
      });
      if (opened) {
        if (thread) {
          this.#deps.ledger.timeline.add(thread.threadId, "note", `主对话委派岗位「${role.name}」处理：${input.text.slice(0, 120)}`, {
            delegateOperationId: operationId,
            roleId: role.roleId,
            provenance: input.provenance,
            originKind: input.originKind,
          });
          if (isUserOrigin) this.#deps.ledger.threads.resetAutoHops(thread.threadId);
          else this.#deps.ledger.threads.setAutoHops(thread.threadId, nextHops);
        }
        const owner = this.#deps.ownerOpenIdSync?.();
        if (owner) {
          this.#deps.ledger.outbound.enqueue({
            id: `delegate-notice:${input.taskId}`,
            kind: "text",
            to: owner,
            text: `↗ 主对话委派：${input.text}`,
            threadId: thread?.threadId ?? null,
            roleId: role.roleId,
            surfaceScope: "role",
            urgency: "push",
          });
        }
      }
      return { ok: true, runText };
    });

    if (!admitted.ok) return admitted;
    this.#deps.deliverOutbound?.();
    await this.#submitRoleRun(session, operationId, admitted.runText, "delegate_submit_failed");
    return { ok: true };
  }

  /** Role <-> Role peer handoff (`handoff_to_role`) wrapped with PEER_AGENT_HANDOFF envelope. */
  async handoffBetweenRoles(input: {
    fromRoleId: string;
    targetRoleId: string;
    summary: string;
    threadId?: string;
    taskId: string;
    session: string;
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const preFrom = this.#deps.ledger.roles.get(input.fromRoleId);
    const preTarget = this.#deps.ledger.roles.get(input.targetRoleId);
    if (!preFrom || preFrom.status === "archived") return { ok: false, reason: "source_role_invalid" };
    if (!preTarget || preTarget.status !== "active") return { ok: false, reason: "target_role_not_active" };
    if (preFrom.roleId === preTarget.roleId) return { ok: false, reason: "self_handoff_forbidden" };

    const callerHops = (await this.#deps.currentRunHops?.(input.session)) ?? 0;
    const preThread = input.threadId ? this.#deps.ledger.threads.get(input.threadId) : null;
    if (input.threadId) {
      if (!preThread || preThread.archived || preThread.archiving) return { ok: false, reason: "thread_archived" };
      if (preThread.ownerRoleId !== preFrom.roleId) return { ok: false, reason: "thread_owner_mismatch" };
      const repos = [...(preThread.pinnedRepoId ? [preThread.pinnedRepoId] : []), ...this.#deps.ledger.threads.repoIds(preThread.threadId)];
      if (repos.some((rid) => !roleCoversRepo(preTarget, rid))) {
        return { ok: false, reason: "target_role_scope_mismatch" };
      }
    }
    const nextHops = Math.max(callerHops, preThread?.autoHops ?? 0) + 1;
    if (nextHops > MAX_AUTO_HOPS) {
      return { ok: false, reason: "auto_hops_exceeded" };
    }

    const openedSession = await this.ensureRoleSession(preTarget.roleId);
    if (openedSession.sessionId === "1") return { ok: false, reason: "role_session_unavailable" };
    const session = openedSession.sessionId;
    const operationId = `handoff:${input.taskId}`;

    const admitted = this.#deps.tx((): { ok: true; runText: string } | { ok: false; reason: string } => {
      const fromRole = this.#deps.ledger.roles.get(input.fromRoleId);
      const targetRole = this.#deps.ledger.roles.get(input.targetRoleId);
      if (!fromRole || fromRole.status === "archived" || !targetRole || targetRole.status !== "active" || !targetRole.piSessionId) {
        return { ok: false, reason: "role_state_changed" };
      }
      const thread = input.threadId ? this.#deps.ledger.threads.get(input.threadId) : null;
      if (input.threadId) {
        if (!thread || thread.archived || thread.archiving) return { ok: false, reason: "thread_archived" };
        if (thread.ownerRoleId !== fromRole.roleId) return { ok: false, reason: "thread_owner_mismatch" };
        const latestRepos = [
          ...(thread.pinnedRepoId ? [thread.pinnedRepoId] : []),
          ...this.#deps.ledger.threads.repoIds(thread.threadId),
        ];
        if (latestRepos.some((rid) => !roleCoversRepo(targetRole, rid))) {
          return { ok: false, reason: "target_role_scope_mismatch" };
        }
      }
      const committedHops = Math.max(callerHops, thread?.autoHops ?? 0) + 1;
      if (committedHops > MAX_AUTO_HOPS) {
        return { ok: false, reason: "auto_hops_exceeded" };
      }

      const seedPrefix = !this.#deps.ledger.threads.hasRunsForSession(targetRole.piSessionId)
        ? buildRoleSessionSeed(this.#deps.ledger, targetRole)
        : "";
      const wrapped = wrapPeerAgentMessage({
        kind: "handoff",
        fromLabel: `${fromRole.name} (@${fromRole.slug})`,
        body: input.summary,
      });
      const runText =
        `${seedPrefix}⟦event handoff⟧\n${wrapped}` +
        (thread ? `\n关联 Thread：${escapeMarkers(thread.title)}（${thread.threadId}）` : "");

      const opened = this.#deps.ledger.runs.open(operationId, "event", runText, {
        channel: "local",
        routedThreadId: thread?.threadId ?? null,
        piSessionId: targetRole.piSessionId,
        roleId: targetRole.roleId,
        relaySource: `handoff:${fromRole.roleId}`,
        autoHops: committedHops,
      });
      if (opened) {
        if (thread) {
          this.#deps.ledger.threads.update(thread.threadId, { ownerRoleId: targetRole.roleId });
          this.#deps.ledger.wakes.reassignThreadWakes(thread.threadId, targetRole.roleId);
          this.#deps.ledger.threads.setAutoHops(thread.threadId, committedHops);
          this.#deps.ledger.timeline.add(
            thread.threadId,
            "note",
            `岗位「${fromRole.name}」将 Thread 交接给「${targetRole.name}」`,
            { fromRoleId: fromRole.roleId, toRoleId: targetRole.roleId, handoffOperationId: operationId },
          );
        }
        const owner = this.#deps.ownerOpenIdSync?.();
        if (owner) {
          this.#deps.ledger.outbound.enqueue({
            id: `handoff-notice:${input.taskId}`,
            kind: "text",
            to: owner,
            text: `⇄ 岗位交接（来自 ${fromRole.name}）：${input.summary}`,
            threadId: thread?.threadId ?? null,
            roleId: targetRole.roleId,
            surfaceScope: "role",
            urgency: "push",
          });
        }
      }
      return { ok: true, runText };
    });

    if (!admitted.ok) return admitted;
    this.#deps.deliverOutbound?.();
    await this.#submitRoleRun(session, operationId, admitted.runText, "handoff_submit_failed");
    return { ok: true };
  }

  /** Surfaces an urgent Role suggestion into Home `Needs you` + unified stream. */
  async notifyUrgentRoleSuggestion(role: ResidentRoleRow, suggestion: RoleSuggestionRow): Promise<void> {
    const owner = this.#deps.ownerOpenIdSync?.();
    if (!owner || !this.#deps.enqueueOutbound) return;
    const actionSummary = suggestion.proposedAction
      ? formatRoleSuggestionSummary(this.#deps.ledger, role, suggestion.proposedAction).summary
      : null;
    const threadTitle = suggestion.threadId ? (this.#deps.ledger.threads.get(suggestion.threadId)?.title ?? null) : null;
    const card = roleUrgentSuggestionCard({
      suggestionId: suggestion.suggestionId,
      roleId: role.roleId,
      roleName: role.name,
      roleSlug: role.slug,
      title: suggestion.title,
      rationale: suggestion.rationale,
      actionSummary,
      hasProposedAction: suggestion.proposedAction !== null,
      threadTitle,
    });
    await this.#deps.enqueueOutbound({
      id: `roleurgent:${suggestion.suggestionId}:${suggestion.createdAt}`,
      kind: "card",
      to: owner,
      threadId: suggestion.threadId ?? null,
      roleId: role.roleId,
      surfaceScope: "both",
      urgency: "push",
      card,
    });
  }

  async #submitRoleRun(session: string, operationId: string, runText: string, logReason: string): Promise<void> {
    try {
      const modelReady = await this.#deps.ensureSessionModel?.(session);
      if (this.#deps.canSubmitToSession && !this.#deps.canSubmitToSession(session, operationId)) {
        const row = this.#deps.ledger.runs.get(operationId);
        if (row && row.status === "open") this.#deps.cancelRun?.(row, "role_archived");
        return;
      }
      if (modelReady !== false && this.#deps.submitPiInput) {
        await this.#deps.submitPiInput(runText, { session, operationId });
        this.#deps.ensureWorkspaceStream?.();
      }
    } catch (err) {
      this.#deps.logChannel?.(logReason, `${operationId} ${errorText(err)}`);
    }
    this.#deps.pollRuns?.();
  }
}

export type { RunRow, WakeRow };
