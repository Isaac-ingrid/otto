// Resident Roles Stage 2 runtime service (ADR-0010 §5):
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

import { resolveConsultationTarget, type ConsultationRoute } from "./roles-routing.ts";
import { digestQuestion, validManifest } from "./council.ts";
import {
  consultScope,
  revisionOf,
  scopeOf,
  workerReserve,
  parseConsultationAnswer,
  type Admission,
  type ConsultRequest,
  type ConsultScope,
  type ResultKind,
} from "./consultations.ts";

export type RoleConsultInput = {
  threadId: string;
  workerId: string;
  sourceRoleId: string | null;
  targetRoleId: string;
  subjectRevision: string;
  requestId: string;
  readRequestId?: string;
  topic: "changes" | "tests" | "contract" | "risk" | "review";
};
type ConsultExecution = {
  clarify: (route: ConsultationRoute, ticket: ConsultRequest, prompt: string) => Promise<string>;
  isolated: (
    route: ConsultationRoute,
    base: Omit<Admission, "reservedCost" | "targetKind" | "targetId">,
    prompt: string,
  ) => Promise<ConsultRequest | null>;
};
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

/** First-turn trusted system context injected once when a Role PiSession opens or rotates. */
export function buildRoleSessionSeed(ledger: Ledger, role: ResidentRoleRow): string {
  role = ledger.roles.get(role.roleId) ?? role;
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
  const ownedThreads = ledger.threads.list({ forRouting: true }).filter((t) => t.ownerRoleId === role.roleId).slice(0, 6);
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
  return ledger.continuation.seed("role", role.roleId, parts.join("\n"));
}

// Loaded at generation time, outside the permanent transcript and separate from Charter and Memory.
export function playbookForRun(ledger:Ledger, role:ResidentRoleRow|null, operationId?:string) {
  if (!operationId || !role?.playbookRevision || role.status==="archived") return "";
  const run = ledger.runs.get(operationId);
  if (!run || run.status!=="open" || (run.roleId && run.roleId!==role.roleId)) return "";
  return ledger.playbook.load(role.roleId,operationId);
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
    if (current.piSessionId && this.#deps.ledger.continuation.stale(current.piSessionId)) {
      const rotated = await this.rotateRoleSession(roleId, "constraint_revision");
      if (rotated.ok) return { sessionId: rotated.sessionId, needsSeed: true };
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

  /** ADR-0015: allocate a fresh pi-durable conversation and atomically rotate the Role when idle. */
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
    const ledger = this.#deps.ledger;
    const live = ledger.roles.get(roleId);
    if (live?.piSessionId !== pre.piSessionId || live?.sessionGeneration !== pre.sessionGeneration ||
        ledger.threads.list().some(t => t.ownerRoleId === roleId && ledger.isThreadTakenOver(t.threadId)) ||
        (reason === "idle_prepared" && !ledger.continuation.shouldRotate("role", roleId, pre.piSessionId!))) {
      return { ok: false, status: 409, code: "run_in_progress" };
    }
    const carry = ledger.continuation.beforeRotate("role", roleId);
    const res = ledger.roles.rotatePiSession(roleId, created.id);
    if (!res.ok) {
      return { ok: false, status: res.code === "role_not_found" ? 404 : 409, code: res.code };
    }
    carry();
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
    if (input.provenance.startsWith("route:slack_")) return { ok: false, reason: "slack_workspace_only" };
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
      if (!role || role.status === "archived" || role.piSessionId !== session) {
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

  // Consult and Review have no pi run, tool registry, writer fallback or
  // inherited history. Even the question is selected from a closed vocabulary.
  async consult(input: RoleConsultInput, run: ConsultExecution) {
    const l = this.#deps.ledger,
      c = l.consults;
    const { threadId, workerId, targetRoleId, subjectRevision, topic } = input;
    const requestId = input.readRequestId ?? input.requestId;
    const t = l.threads.get(threadId),
      w = l.workers.get(workerId);
    const review = topic === "review";
    const route = resolveConsultationTarget(l, threadId, workerId, targetRoleId, review ? "review" : "consult");
    const refused = { status: "cancelled", resultKind: "out_of_scope" };
    if (!route || !t || !w || (input.sourceRoleId && t.ownerRoleId !== input.sourceRoleId)) return refused;
    const report = l.reports.latestForWorker(workerId);
    if (!report || report.status !== "done" || revisionOf(report) !== subjectRevision || w.state !== "idle")
      return refused;
    const sourceKind = input.sourceRoleId ? ("role" as const) : ("steward" as const);
    const sourceId = input.sourceRoleId ?? "steward";
    const view = (r: ConsultRequest) => {
      const result = c.get(r.requestId)!;
      const usable = c.usable(result);
      return {
        requestId,
        rootRequestId: r.rootRequestId,
        subjectRevision,
        status: result.status,
        resultKind: result.resultKind === "answered" && !usable ? "expired" : result.resultKind,
        resultArtifactId: c.current(result) ? result.resultArtifactId : null,
        answer: usable ? l.artifacts.get(result.resultArtifactId!)?.content : undefined,
      };
    };
    const old = c.get(requestId);
    if (old) {
      const s = scopeOf(old);
      return s.workerId === workerId &&
        s.reviewer === targetRoleId &&
        s.topic === topic &&
        old.subjectRevision === subjectRevision &&
        old.sourceKind === sourceKind &&
        old.sourceId === sourceId
        ? view(old)
        : refused;
    }
    if (input.readRequestId !== undefined) return refused;
    const kind = review
      ? "review"
      : topic === "contract"
        ? "contract_clarify"
        : topic === "risk"
          ? "consult"
          : "fact_query";
    const scope: ConsultScope = { ...consultScope(w, t, report, kind), reviewer: route.roleId, topic };
    const base: Omit<Admission, "reservedCost" | "targetKind" | "targetId"> = {
      threadId,
      requestId,
      sourceKind,
      sourceId,
      subjectRevision,
      kind,
      scope,
    };
    const cached = l.artifacts.latestForWorker(workerId, "patch");
    const patch = cached && cached.headSha === subjectRevision && cached.threadId === threadId ? cached : null;
    if (patch) scope.patchId = patch.artifactId;

    // Facts are answered locally. Do not ask a model to infer test results.
    const fact =
      topic === "changes" && patch
        ? { artifactId: patch.artifactId, sha256: patch.sha256, files: patch.files }
        : topic === "changes" && report.changes
          ? { changes: report.changes }
          : topic === "tests" && report.tests
            ? { ran: report.tests.ran, passed: report.tests.passed }
            : null;
    const local = (resultKind: ResultKind, text: string) =>
      l.tx(() => {
        const r = c.reserve({
          ...base,
          targetKind: "artifact",
          targetId: scope.diagnosisId ?? scope.patchId ?? "report:" + workerId + ":" + report.seq,
          reservedCost: 0,
        });
        if (!r || !c.claim(r)) return refused;
        c.charge(r, 0, "local:" + r.executionIdempotencyKey);
        c.finish(r, resultKind, text);
        return view(r);
      });
    const priorId = c.diagnosis(threadId, base, scope);
    const prior = priorId && l.artifacts.get(priorId);
    if (prior && prior.content) {
      scope.diagnosisId = prior.artifactId;
      return local("answered", prior.content);
    }
    if (fact) return local("answered", JSON.stringify(fact));
    if (topic === "tests") return local("insufficient_evidence", "账本缺少该版本测试回执。");

    const question = review
      ? "独立复核指定版本的代码变更，列出可复现的阻断问题和证据。"
      : topic === "contract"
        ? "核对接口契约的兼容性及需要 Owner 决定的变更。"
        : topic === "risk"
          ? "评估该版本变更的风险和缺失证据。"
          : "核对指定版本实际变更的文件。";
    const evidence = patch?.content ?? "";
    if (!review && evidence && evidence.length <= 16000) {
      // An existing specialist sees only the exact authorized patch. No
      // session tools, private memory or standing access to any other repo.
      const r = c.reserve({ ...base, targetKind: "role", targetId: route.roleId, reservedCost: workerReserve });
      if (!r) return refused;
      try {
        const text = await run.clarify(route, r, question + "\n" + subjectRevision + "\n" + evidence);
        const outcome = parseConsultationAnswer(text);
        c.finish(r, outcome.kind, outcome.body);
      } catch {
        if (c.get(requestId)?.status === "pending") {
          c.cancel(requestId);
          l.questions.insert({
            qid: "consult:" + requestId,
            threadId,
            text: "本次会诊无法在可验证的费用上限内启动，请决定是否另行安排。",
          });
        } else c.finish(r, "unavailable", "岗位无法完成受限澄清。");
      }
      return view(r);
    }

    // Fresh, single-purpose worker. Reconstruct every field. In particular no
    // tool argument, report, summary, seed, playbook or owner note is a prompt.
    const baseSha = patch?.baseSha ?? subjectRevision;
    scope.manifest = {
      schemaVersion: 1,
      repositories: [{ repoId: route.repoId, baseSha, dirtyPolicy: "reject" }],
      constraintRevision: scope.constraintRevision,
      questionDigest: digestQuestion(question),
    };
    if (
      !validManifest(scope.manifest, question) ||
      (patch && (!patch.baseSha || !evidence || evidence.length > 64000))
    )
      return local("insufficient_evidence", "无法确认完整复核基线。");
    const prompt = [
      question,
      "仅核查证据，不得修改、审批或转问。证据不足或需改动已确认约束时明确报告阻塞。",
      JSON.stringify(scope.manifest),
      "subjectRevision=" + subjectRevision,
      evidence,
    ].join("\n");
    const ticket = await run.isolated(route, base, prompt);
    return ticket ? view(ticket) : local("unavailable", "没有符合范围和写谱系要求的只读执行者。");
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
    if (this.#deps.ledger.runs.openRows(input.session).some(r => r.relaySource?.startsWith("route:slack_")))
      return { ok: false, reason: "slack_workspace_only" };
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
      if (!fromRole || fromRole.status === "archived" || !targetRole || targetRole.status !== "active" || targetRole.piSessionId !== session) {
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
