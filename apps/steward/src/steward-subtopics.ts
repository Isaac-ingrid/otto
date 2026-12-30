// ADR-0009: Isolated per-Thread PiSession lifecycle, Home -> Thread instruction relay,
// and zero-tool read-only `/btw` side-ask service.
import { buildFocusedThreadBrief, buildSituationBrief } from "./llm/brief.ts";
import { buildRoleSituationBrief } from "./llm/role-brief.ts";
import { MAX_AUTO_HOPS, type Ledger, type RunRow, type ThreadRow } from "./ledger.ts";
import type { SpendAttribution } from "./telemetry.ts";
import type { SqlExecutor } from "./schema.ts";
import { escapeMarkers } from "./wake-text.ts";
import { WorkspaceError, workspaceMessagesPage } from "./workspace.ts";

export interface SideAskResponse {
  ok: true;
  id: string;
  answer: string;
  threadId: string | null;
  roleId?: string | null;
}

export interface StewardSubtopicDeps {
  ledger: Ledger;
  sql: SqlExecutor;
  tx: <T>(fn: () => T) => T;
  ownerOpenIdSync: () => string | null;
  ensureSessionModel: (session: string) => Promise<boolean>;
  canSubmitToSession: (session: string, operationId: string) => boolean;
  cancelRun: (run: RunRow, reason: string) => void;
  createPiSession: () => Promise<{ id: string }>;
  submitPiInput: (text: string, opts: { session: string; operationId: string }) => Promise<unknown>;
  ensureWorkspaceStream: () => void;
  pollRuns: () => void;
  deliverOutbound: () => void;
  completeBackgroundText: (input: {
    systemPrompt: string;
    userPrompt: string;
    signal: AbortSignal;
    maxTokens?: number;
    telemetry?: SpendAttribution;
  }) => Promise<string>;
  logChannel: (reason: string, detail: string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function buildThreadSessionSeed(ledger: Ledger, thread: ThreadRow): string {
  thread = ledger.threads.get(thread.threadId) ?? thread;
  const gen = thread.sessionGeneration ?? 1;
  const parts = [
    `（系统注：这是子话题「${escapeMarkers(thread.title)}」（${thread.threadId}，会话代际 Gen ${gen}）的独立会话首轮上下文。本会话只负责该子话题。）`,
  ];
  if (thread.goal) parts.push(`目标：${escapeMarkers(thread.goal.slice(0, 260))}`);
  if (thread.pinnedRepoId) parts.push(`默认关联仓库：${escapeMarkers(thread.pinnedRepoId)}`);
  if (thread.summary) parts.push(`当前摘要：${escapeMarkers(thread.summary.slice(0, 500))}`);
  const openQuestion = ledger.questions.openForThread(thread.threadId);
  if (openQuestion) {
    parts.push(`未决问题（${openQuestion.qid}）：${escapeMarkers(openQuestion.text.slice(0, 200))}`);
  }
  const workers = ledger.workers.listByThread(thread.threadId);
  const latestWorker = workers.at(-1);
  const branchWorkers = workers.filter((w) => Boolean(w.branch)).slice(-3);
  if (branchWorkers.length > 0) {
    parts.push(
      `分支指针：${branchWorkers.map((w) => `${w.workerId}(${w.state}/${w.agent}:${escapeMarkers(w.branch!)})`).join("；")}`,
    );
  }
  const latestReport = latestWorker ? ledger.workers.reportsForWorker(latestWorker.workerId).at(-1) : null;
  if (latestReport?.summary) {
    parts.push(`最近进展（${latestWorker!.workerId}，${latestReport.status}）：${escapeMarkers(latestReport.summary.slice(0, 240))}`);
  }
  const recentTimeline = ledger.timeline.list(thread.threadId).slice(-5);
  if (recentTimeline.length > 0) {
    parts.push(
      `最近时间线：\n${recentTimeline.map((e) => `- [${e.kind}] ${escapeMarkers(e.text.slice(0, 120))}`).join("\n")}`,
    );
  }
  return ledger.continuation.seed("thread", thread.threadId, parts.join("\n"));
}

interface InFlightSideAskEntry {
  reqSig: string;
  controller: AbortController;
  callers: Set<symbol>;
  promise: Promise<SideAskResponse>;
}

const makeAbortError = (): Error => {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
};

export class StewardSubtopicService {
  readonly #deps: StewardSubtopicDeps;
  readonly #pendingSessionCreates = new Map<string, Promise<{ sessionId: string; needsSeed: boolean }>>();
  readonly #sideAskInputs = new Map<string, InFlightSideAskEntry>();

  constructor(deps: StewardSubtopicDeps) {
    this.#deps = deps;
  }

  clearForTests(): void {
    this.#pendingSessionCreates.clear();
    for (const entry of this.#sideAskInputs.values()) entry.controller.abort();
    this.#sideAskInputs.clear();
  }

  /**
   * ADR-0009 Stage 2b (§5.2): lazily open a dedicated PiSession via `piHarness.sessions.create()`
   * (never raw `Harness.createConversation()`) and atomically record `sh_thread.piSessionId`
   * only while the Thread is neither archived nor archiving. Returns `needsSeed=true` whenever
   * `sh_run` still has zero runs for that session (crash-resilient across retries).
   */
  async ensureThreadSession(threadId: string): Promise<{ sessionId: string; needsSeed: boolean }> {
    const current = this.#deps.ledger.threads.get(threadId);
    if (!current || current.archived || current.archiving) return { sessionId: "1", needsSeed: false };
    if (current.piSessionId) {
      return {
        sessionId: current.piSessionId,
        needsSeed: !this.#deps.ledger.threads.hasRunsForSession(current.piSessionId),
      };
    }

    const inflight = this.#pendingSessionCreates.get(threadId);
    if (inflight) {
      await inflight;
      const refreshed = this.#deps.ledger.threads.get(threadId);
      if (!refreshed || refreshed.archived || refreshed.archiving || !refreshed.piSessionId) {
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
      const winner = this.#deps.tx(() => this.#deps.ledger.threads.setPiSessionId(threadId, candidate));
      if (!winner) return { sessionId: "1", needsSeed: false };
      return {
        sessionId: winner,
        needsSeed: !this.#deps.ledger.threads.hasRunsForSession(winner),
      };
    })();
    this.#pendingSessionCreates.set(threadId, promise);
    try {
      return await promise;
    } finally {
      this.#pendingSessionCreates.delete(threadId);
    }
  }

  /** ADR-0015: allocate a fresh pi-durable conversation and atomically rotate the Thread when idle. */
  async rotateThreadSession(
    threadId: string,
    reason: string,
  ): Promise<
    | { ok: true; sessionId: string; previousSessionId: string | null; generation: number }
    | { ok: false; status: 404 | 409; code: "thread_not_found" | "thread_archived" | "run_in_progress" }
  > {
    const pre = this.#deps.ledger.threads.get(threadId);
    if (!pre) return { ok: false, status: 404, code: "thread_not_found" };
    if (pre.archived || pre.archiving) return { ok: false, status: 409, code: "thread_archived" };
    if (pre.piSessionId && this.#deps.ledger.runs.hasOpenForSession(pre.piSessionId)) {
      return { ok: false, status: 409, code: "run_in_progress" };
    }
    const created = await this.#deps.createPiSession();
    const ledger = this.#deps.ledger;
    const live = ledger.threads.get(threadId);
    if (live?.piSessionId !== pre.piSessionId || live?.sessionGeneration !== pre.sessionGeneration ||
        ledger.isThreadTakenOver(threadId) ||
        ((reason === "idle_prepared" || reason === "phase_pr_merged") && !ledger.continuation.shouldRotate("thread", threadId, pre.piSessionId!))) {
      return { ok: false, status: 409, code: "run_in_progress" };
    }
    const carry = ledger.continuation.beforeRotate("thread", threadId);
    const res = ledger.threads.rotatePiSession(threadId, created.id);
    if (!res.ok) {
      return { ok: false, status: res.code === "thread_not_found" ? 404 : 409, code: res.code };
    }
    carry();
    const generation = res.thread.sessionGeneration ?? 1;
    this.#deps.ledger.timeline.add(
      threadId,
      "session_rotated",
      `子话题会话已轮换至 Gen ${generation}（原因：${reason}）`,
      { reason, generation, previousSessionId: res.previousSessionId, nextSessionId: created.id },
    );
    return { ok: true, sessionId: created.id, previousSessionId: res.previousSessionId, generation };
  }

  async relayInstructionToThread(input: {
    threadId: string;
    text: string;
    originKind: "user" | "event" | "routine" | "followup";
    provenance: string;
    routeRepoId?: string | null;
    taskId: string;
    session?: string;
  }): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (input.provenance.startsWith("route:slack_")) return { ok: false, reason: "slack_workspace_only" };
    const pre = this.#deps.ledger.threads.get(input.threadId);
    if (!pre) return { ok: false, reason: "thread_not_found" };
    if (pre.archived || pre.archiving) return { ok: false, reason: "thread_archived" };
    if (!pre.piSessionId) return { ok: false, reason: "thread_has_no_session" };

    const kind: RunRow["kind"] = input.originKind;
    const isUserOrigin = kind === "user";
    const operationId = `relay:${input.taskId}`;
    const replyTo = isUserOrigin ? input.provenance.slice("user:".length) : undefined;
    const relaySource = isUserOrigin ? null : input.provenance;
    if (this.#deps.ledger.isThreadTakenOver(input.threadId)) return {ok:false,reason:"owner_takeover"};
    if (this.#deps.ledger.continuation.stale(pre.piSessionId)) {
      const result = await this.rotateThreadSession(input.threadId,"constraint_revision");
      if (!result.ok) return {ok:false,reason:result.code};
    }
    const session = this.#deps.ledger.threads.get(input.threadId)!.piSessionId!;

    const admitted = this.#deps.tx((): { ok: true; runText: string } | { ok: false; reason: string } => {
      const thread = this.#deps.ledger.threads.get(input.threadId);
      if (!thread) return { ok: false, reason: "thread_not_found" };
      if (thread.archived || thread.archiving) return { ok: false, reason: "thread_archived" };
      if (thread.piSessionId !== session || this.#deps.ledger.isThreadTakenOver(thread.threadId)) return { ok: false, reason: "thread_has_no_session" };

      const nextHops = (thread.autoHops ?? 0) + 1;
      if (!isUserOrigin && nextHops > MAX_AUTO_HOPS) {
        return { ok: false, reason: "auto_hops_exceeded" };
      }

      const seedPrefix = !this.#deps.ledger.threads.hasRunsForSession(thread.piSessionId)
        ? buildThreadSessionSeed(this.#deps.ledger, thread)
        : "";
      const runText =
        `${seedPrefix}` +
        `（系统注：主对话根据授权来源 ${escapeMarkers(input.provenance)} 将以下指令转交给当前子话题「${escapeMarkers(thread.title)}」（${thread.threadId}）执行。请直接在本子话题内处理并简要回复进展。）\n` +
        escapeMarkers(input.text);
      const ownerRole = thread.ownerRoleId ? this.#deps.ledger.roles.get(thread.ownerRoleId) : null;
      const activeRoleId = ownerRole && ownerRole.status !== "archived" ? ownerRole.roleId : null;
      const opened = this.#deps.ledger.runs.open(operationId, kind, runText, {
        ...(replyTo ? { replyTo } : {}),
        ...(relaySource ? { relaySource } : {}),
        ...(input.routeRepoId ? { routeRepoId: input.routeRepoId } : {}),
        channel: "local",
        routedThreadId: thread.threadId,
        piSessionId: thread.piSessionId,
        ...(activeRoleId ? { roleId: activeRoleId } : {}),
        ...(isUserOrigin ? {} : { autoHops: nextHops }),
      });
      if (!opened) {
        const existing = this.#deps.ledger.runs.get(operationId);
        if (existing && existing.status !== "open") return { ok: true, runText };
      } else {
        this.#deps.ledger.timeline.add(thread.threadId, "note", `主对话转交指令：${input.text.slice(0, 120)}`, {
          relayOperationId: operationId,
          provenance: input.provenance,
          originKind: kind,
        });
        // Render relay instruction as thread-scoped outbound notice — NEVER as ownerAuthorized=1 sh_inbound.
        const owner = this.#deps.ownerOpenIdSync();
        if (owner) {
          this.#deps.ledger.outbound.enqueue({
            id: `relay-notice:${input.taskId}`,
            kind: "text",
            to: owner,
            text: `↗ 主对话转交：${input.text}`,
            threadId: thread.threadId,
            urgency: "push",
            surfaceScope: "thread",
          });
        }
        if (isUserOrigin) this.#deps.ledger.threads.resetAutoHops(thread.threadId);
        else this.#deps.ledger.threads.setAutoHops(thread.threadId, nextHops);
      }
      return { ok: true, runText };
    });

    if (!admitted.ok) return admitted;
    this.#deps.deliverOutbound();

    try {
      const modelReady = await this.#deps.ensureSessionModel(session);
      if (!this.#deps.canSubmitToSession(session, operationId)) {
        const row = this.#deps.ledger.runs.get(operationId);
        if (row && row.status === "open") this.#deps.cancelRun(row, "thread_archived");
        return { ok: false, reason: "thread_archived" };
      }
      if (modelReady) {
        await this.#deps.submitPiInput(admitted.runText, { session, operationId });
        this.#deps.ensureWorkspaceStream();
      }
    } catch (err) {
      this.#deps.logChannel("relay_submit_failed", `${operationId} ${errorText(err)}`);
    }
    this.#deps.pollRuns();
    return { ok: true };
  }

  /**
   * ADR-0009 Stage 4: zero-tool read-only `/btw` side-ask.
   * Uses `completeBackgroundText` (`completeSimple` + `ledger.budget.add`), never entering any `pi`
   * session transcript or invoking tools, commits visible rows + `sh_web_request` `'done'` in one
   * SQLite transaction, and isolates duplicate caller AbortSignals via ref-counted cancellation.
   */
  async handleSideAsk(
    input: { id: string; threadId?: string | null; roleId?: string | null; question: string },
    signal: AbortSignal,
  ): Promise<SideAskResponse> {
    if (signal.aborted) throw makeAbortError();
    const threadId = input.threadId ?? null;
    const roleId = input.roleId ?? null;
    if (threadId && roleId) throw new WorkspaceError("bad_request", 400);
    const thread = threadId ? this.#deps.ledger.threads.get(threadId) : null;
    if (threadId && !thread) throw new WorkspaceError("thread_not_found", 404);
    const role = roleId ? this.#deps.ledger.roles.get(roleId) : null;
    if (roleId && !role) throw new WorkspaceError("role_not_found", 404);
    if (role && role.status === "archived") throw new WorkspaceError("role_archived", 409);
    if (thread?.deleting) throw new WorkspaceError("thread_deleting", 409);
    const question = input.question.trim();
    const key = `sideask:${input.id}`;
    const reqSig = JSON.stringify({ threadId, ...(roleId ? { roleId } : {}), question });
    const previous = this.#deps.ledger.webRequests.get(key);
    if (previous) {
      const parsed = JSON.parse(previous.payload) as {
        req?: string;
        res?: SideAskResponse;
      };
      if (parsed.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
      if (previous.status === "done" && parsed.res) return parsed.res;
    }

    let entry = this.#sideAskInputs.get(key);
    if (entry) {
      if (entry.reqSig !== reqSig) throw new WorkspaceError("id_conflict", 409);
    } else {
      const controller = new AbortController();
      const callers = new Set<symbol>();
      this.#deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig }));

      const promise = (async (): Promise<SideAskResponse> => {
        try {
          const effectiveRoleId = role?.roleId ?? (thread?.ownerRoleId && this.#deps.ledger.roles.get(thread.ownerRoleId)?.status !== "archived" ? thread.ownerRoleId : null);
          const effectiveRole = effectiveRoleId ? this.#deps.ledger.roles.get(effectiveRoleId) : null;
          const brief = thread
            ? buildFocusedThreadBrief(this.#deps.ledger, thread.threadId)
            : role
              ? buildRoleSituationBrief(this.#deps.ledger, role.roleId)
              : buildSituationBrief(this.#deps.ledger);
          const residentNotes = this.#deps.ledger.notes.renderResidentSection();
          const roleNotes = effectiveRole ? this.#deps.ledger.notes.renderRoleNotesSection(effectiveRole.roleId) : "";
          const recentPage = workspaceMessagesPage({
            ledger: this.#deps.ledger,
            ...(role ? { roleId: role.roleId, mode: "all" as const } : { threadId, mode: thread ? ("all" as const) : ("focused" as const) }),
            limit: 8,
          });
          const recentLines = recentPage.messages
            .map((msg) => {
              const cardText = msg.card ? [msg.card.title, ...msg.card.body].filter(Boolean).join("\n") : "";
              const body = (msg.text ?? cardText).trim();
              if (!body) return null;
              return `${msg.role === "user" ? "用户" : "Otto"}：${escapeMarkers(body.slice(0, 300))}`;
            })
            .filter((line): line is string => line !== null);

          const systemPrompt =
            "你是 Otto 的只读旁白助手（/btw 模式）。用户在不打断当前会话的前提下提出一个顺带追问。" +
            "请仅依据提供的态势简报、记忆与最近对话片段直接、简洁作答（几行以内）。" +
            "本模式没有任何工具权限，不会派发任务、不会修改记忆或状态；若用户要求执行写操作，请简要说明后提示去掉 /btw 前缀直接发送。";
          const userPrompt = [
            brief,
            ...(effectiveRole ? [`岗位职责（${escapeMarkers(effectiveRole.name)} @${escapeMarkers(effectiveRole.slug)}）：\n${escapeMarkers(effectiveRole.soulText)}`] : []),
            ...(residentNotes ? [`常驻记忆：\n${residentNotes}`] : []),
            ...(roleNotes ? [`岗位工作记忆：\n${roleNotes}`] : []),
            ...(recentLines.length > 0 ? [`最近对话片段：\n${recentLines.join("\n")}`] : []),
            `用户旁白追问：${escapeMarkers(question)}`,
          ].join("\n\n");

          const answer = await this.#deps.completeBackgroundText({
            systemPrompt,
            userPrompt,
            signal: controller.signal,
            maxTokens: 1024,
            telemetry: {
              category: "chat",
              kind: "user",
              operationId: key,
              threadId,
              repoId: thread?.pinnedRepoId ?? null,
            },
          });

          const surfaceScope: "both" | "thread" | "role" = roleId ? "role" : threadId ? "thread" : "both";
          const msgId = `sideask:${input.id}`;
          const owner = this.#deps.ownerOpenIdSync();
          const res: SideAskResponse = { ok: true, id: input.id, answer, threadId, ...(roleId ? { roleId } : {}) };
          this.#deps.tx(() => {
            this.#deps.ledger.ownerInputs.record("local", msgId, `/btw ${question}`, threadId, surfaceScope, "sideask", roleId);
            if (owner) {
              this.#deps.ledger.outbound.enqueue({
                id: `reply:${msgId}`,
                kind: "text",
                to: owner,
                text: answer,
                threadId,
                urgency: "push",
                surfaceScope,
                ...(roleId ? { roleId } : {}),
                sideAsk: true,
              });
            }
            this.#deps.ledger.webRequests.finish(key, JSON.stringify({ req: reqSig, res }));
          });
          if (owner) this.#deps.deliverOutbound();
          return res;
        } catch (err) {
          this.#deps.ledger.webRequests.abandon(key);
          throw err;
        } finally {
          this.#sideAskInputs.delete(key);
        }
      })();

      entry = { reqSig, controller, callers, promise };
      this.#sideAskInputs.set(key, entry);
    }

    const token = Symbol("sideAskCaller");
    entry.callers.add(token);
    return new Promise<SideAskResponse>((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        entry!.callers.delete(token);
      };
      const onAbort = () => {
        cleanup();
        if (entry!.callers.size === 0) entry!.controller.abort();
        reject(makeAbortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      entry!.promise.then(
        (res) => {
          cleanup();
          resolve(res);
        },
        (err) => {
          cleanup();
          reject(err);
        },
      );
    });
  }
}
