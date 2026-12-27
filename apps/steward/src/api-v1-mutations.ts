// ADR-0032 Decision 3: Idempotent mutation endpoints (`/api/v1/threads`, `/workers/:id/handoff`,
// `/workers/:id/stop`, `/threads/:id/stop`, `/turn/stop`, `/actions`, `/messages`) with concurrent
// fingerprint conflict checking (`409 id_conflict`), approval/conversation scope enforcement, and
// root-only slash-command fencing.
import { ProfileAccountSelectorSchema, PROJECT_ID_RE, ROLE_ID_RE } from "@isaac2ingrid/protocol";
import type { ApiTokenScope } from "./api-tokens.ts";
import { MAX_HANDOFF_INSTRUCTION_CHARS } from "./cold-handoff.ts";
import { checkReplay, saveReplay } from "./control-plane-replay.ts";
import { isApprovalCardAction } from "./quiet-policy.ts";
import { WorkspaceError, type WorkspaceActionInput } from "./workspace.ts";
import {
  CARD_ID,
  MAX_BODY_BYTES,
  parseApiMessage,
  readJson,
  REQUEST_ID,
  THREAD_ID,
} from "./workspace-api.ts";
import {
  hasScope,
  json,
  type ApiV1Principal,
  type StewardApiV1Deps,
} from "./api-v1.ts";

const enc = new TextEncoder();

interface InflightMutationEntry {
  fingerprint: string;
  promise: Promise<{ status: number; body: unknown }>;
}

export class ApiV1MutationHandlers {
  private readonly inflightMutations = new Map<string, InflightMutationEntry>();

  constructor(private readonly deps: StewardApiV1Deps) {}

  private async runIdempotent(
    reqKey: string,
    fingerprint: string,
    execute: () => Promise<{ status: number; body: unknown }>,
  ): Promise<Response> {
    const previous = checkReplay<{ status: number; body: unknown }>(this.deps.ledger, reqKey, fingerprint);
    if (previous) {
      const bodyObj =
        previous.body && typeof previous.body === "object" && !Array.isArray(previous.body)
          ? { ...(previous.body as Record<string, unknown>), deduped: true }
          : previous.body;
      return json(bodyObj, previous.status);
    }
    const inflight = this.inflightMutations.get(reqKey);
    if (inflight) {
      if (inflight.fingerprint !== fingerprint) {
        throw new WorkspaceError("id_conflict", 409);
      }
      const res = await inflight.promise;
      const bodyObj =
        res.body && typeof res.body === "object" && !Array.isArray(res.body)
          ? { ...(res.body as Record<string, unknown>), deduped: true }
          : res.body;
      return json(bodyObj, res.status);
    }
    // Persist pending fingerprint before awaiting execute() so crash/restart retries with a
    // different payload still get `409 id_conflict` instead of bypassing via command dedupe.
    this.deps.ledger.webRequests.start(reqKey, JSON.stringify({ req: fingerprint }));
    const work = execute()
      .then((res) => {
        if (res.status < 500) {
          saveReplay(this.deps.ledger, reqKey, fingerprint, res);
        } else {
          this.deps.ledger.webRequests.abandon(reqKey);
        }
        return res;
      })
      .catch((err) => {
        this.deps.ledger.webRequests.abandon(reqKey);
        throw err;
      })
      .finally(() => {
        this.inflightMutations.delete(reqKey);
      });
    this.inflightMutations.set(reqKey, { fingerprint, promise: work });
    const res = await work;
    return json(res.body, res.status);
  }

  async handleCreateThread(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_BODY_BYTES);
    const { id, title, goal, pinnedRepoId, projectId } = body;
    if (typeof id !== "string" || !REQUEST_ID.test(id)) {
      return json({ error: "bad_request" }, 400);
    }
    if (typeof title !== "string" || !title.trim() || [...title.trim()].length > 160) {
      return json({ error: "bad_request" }, 400);
    }
    if (goal !== undefined && goal !== null && (typeof goal !== "string" || [...goal].length > 2000)) {
      return json({ error: "bad_request" }, 400);
    }
    let resolvedRepoId: string | null = null;
    if (pinnedRepoId !== undefined && pinnedRepoId !== null && pinnedRepoId !== "") {
      if (typeof pinnedRepoId !== "string" || pinnedRepoId.length > 512) {
        return json({ error: "bad_request" }, 400);
      }
      resolvedRepoId = pinnedRepoId;
    }
    let resolvedProjectId: string | null = null;
    if (projectId !== undefined && projectId !== null && projectId !== "") {
      if (typeof projectId !== "string" || !PROJECT_ID_RE.test(projectId)) {
        return json({ error: "bad_request" }, 400);
      }
      resolvedProjectId = projectId;
    }
    const cleanTitle = title.trim();
    const cleanGoal = typeof goal === "string" ? goal.trim() : "";
    const reqKey = `api_v1:thread-create:${id}`;
    const reqSig = JSON.stringify({
      title: cleanTitle,
      goal: cleanGoal,
      pinnedRepoId: resolvedRepoId,
      projectId: resolvedProjectId,
    });
    // Check idempotent replay BEFORE live repo/project lookup so replays stay valid even if
    // the repo or project was removed/archived after the original creation succeeded.
    const replayed = checkReplay<{ ok: true; id: string; thread: Record<string, unknown> }>(
      this.deps.ledger,
      reqKey,
      reqSig,
    );
    if (replayed) {
      return json({ ...replayed, deduped: true }, 201);
    }
    const res = this.deps.tx(() => {
      if (resolvedRepoId !== null && !this.deps.ledger.repos.list().some((r) => r.repoId === resolvedRepoId)) {
        throw new WorkspaceError("repo_not_found", 404);
      }
      if (resolvedProjectId !== null) {
        const proj = this.deps.ledger.projects.get(resolvedProjectId);
        if (!proj) throw new WorkspaceError("project_not_found", 404);
        if (proj.status === "archived") throw new WorkspaceError("project_archived", 409);
      }
      const created = this.deps.ledger.threads.create({
        title: cleanTitle,
        goal: cleanGoal,
        kind: "topic",
        pinnedRepoId: resolvedRepoId,
        projectId: resolvedProjectId,
      });
      const payload = {
        ok: true as const,
        id,
        thread: {
          threadId: created.threadId,
          title: created.title,
          goal: created.goal,
          kind: created.kind ?? "topic",
          pinnedRepoId: created.pinnedRepoId ?? null,
          projectId: created.projectId ?? null,
        },
      };
      saveReplay(this.deps.ledger, reqKey, reqSig, payload);
      return payload;
    });
    this.deps.notifyWorkspaces();
    return json(res, 201);
  }

  async handleWorkerHandoff(request: Request, workerId: string): Promise<Response> {
    const body = await readJson(request, MAX_BODY_BYTES);
    const id = typeof body.id === "string" ? body.id : "";
    if (!REQUEST_ID.test(id)) {
      return json({ error: "bad_request" }, 400);
    }
    let targetProfileId: string | undefined;
    if (body.targetProfileId !== undefined && body.targetProfileId !== null && body.targetProfileId !== "") {
      if (
        typeof body.targetProfileId !== "string" ||
        !body.targetProfileId.trim() ||
        body.targetProfileId.trim().length > 64
      ) {
        return json({ ok: false, error: "invalid_target" }, 400);
      }
      targetProfileId = body.targetProfileId.trim();
    }
    let targetAgent: string | undefined;
    if (body.targetAgent !== undefined && body.targetAgent !== null && body.targetAgent !== "") {
      if (typeof body.targetAgent !== "string" || !body.targetAgent.trim() || body.targetAgent.trim().length > 64) {
        return json({ ok: false, error: "invalid_target" }, 400);
      }
      targetAgent = body.targetAgent.trim();
    }
    if (targetProfileId && targetAgent) {
      return json({ ok: false, error: "invalid_target" }, 400);
    }
    let targetAccount: string | undefined;
    if (body.targetAccount !== undefined && body.targetAccount !== null && body.targetAccount !== "") {
      const parsedSlot = ProfileAccountSelectorSchema.safeParse(body.targetAccount);
      if (!parsedSlot.success) return json({ ok: false, error: "invalid_account" }, 400);
      if (parsedSlot.data !== "auto") targetAccount = parsedSlot.data;
    }
    let targetModel: string | null | undefined;
    if (body.targetModel !== undefined) {
      if (body.targetModel === null) {
        targetModel = null;
      } else if (typeof body.targetModel === "string") {
        const trimmed = body.targetModel.trim();
        if (trimmed.length === 0) targetModel = null;
        else if (trimmed.length <= 160) targetModel = trimmed;
        else return json({ ok: false, error: "invalid_target" }, 400);
      } else {
        return json({ ok: false, error: "invalid_target" }, 400);
      }
    }
    let instruction: string | undefined;
    if (body.instruction !== undefined && body.instruction !== null) {
      if (typeof body.instruction !== "string") {
        return json({ ok: false, error: "invalid_instruction" }, 400);
      }
      const trimmed = body.instruction.trim();
      if (trimmed.length > MAX_HANDOFF_INSTRUCTION_CHARS) {
        return json({ ok: false, error: "invalid_instruction" }, 400);
      }
      if (trimmed.length > 0) instruction = trimmed;
    }
    let warm = false;
    if (body.warm !== undefined) {
      if (typeof body.warm !== "boolean") return json({ error: "bad_request" }, 400);
      warm = body.warm;
    }

    const reqKey = `api_v1:worker:handoff:${id}`;
    const fingerprint = JSON.stringify({
      workerId,
      ...(targetProfileId ? { targetProfileId } : {}),
      ...(targetAgent ? { targetAgent } : {}),
      ...(targetAccount ? { targetAccount } : {}),
      ...(targetModel !== undefined ? { targetModel } : {}),
      ...(instruction ? { instruction } : {}),
      ...(warm ? { warm: true } : {}),
    });

    return this.runIdempotent(reqKey, fingerprint, async () => {
      // ADR-0032 Decision 3: warm handoff over the API counts as an explicit owner request (ADR-0030 tier C).
      const outcome = await this.deps.handoffWorker({
        workerId,
        ...(targetProfileId ? { targetProfileId } : {}),
        ...(targetAgent ? { targetAgent } : {}),
        ...(targetAccount ? { targetAccount } : {}),
        ...(targetModel !== undefined ? { targetModel } : {}),
        ...(instruction ? { instruction } : {}),
        ...(warm ? { warm: true } : {}),
        tier: warm ? "C" : "manual",
        auto: false,
        provenance: `user:api:${id}`,
        cmdId: `api:handoff:${id}`,
      });
      if (outcome.kind === "refused") {
        const status =
          outcome.code === "worker_not_found"
            ? 404
            : outcome.code === "invalid_target"
              ? 400
              : 409;
        return { status, body: { ok: false, error: outcome.code, message: outcome.reason } };
      }
      this.deps.logChannel(
        "api_v1_worker_handoff",
        `${outcome.deviceId}:${outcome.fromAgent}@${outcome.fromAccount}->${outcome.agent}@${outcome.toAccount}:${outcome.supersededWorkerId}->${outcome.workerId}:${outcome.handoffReason}`,
      );
      this.deps.notifyWorkspaces();
      return { status: 200, body: { ok: true, id, ...outcome } };
    });
  }

  async handleWorkerStop(request: Request, workerId: string): Promise<Response> {
    const body = await readJson(request, MAX_BODY_BYTES);
    const id = typeof body.id === "string" ? body.id : "";
    if (!REQUEST_ID.test(id)) return json({ error: "bad_request" }, 400);
    const result = await this.deps.stopWorker({ id, workerId });
    return json(result);
  }

  async handleThreadStop(request: Request, threadId: string): Promise<Response> {
    const body = await readJson(request, MAX_BODY_BYTES);
    const {
      id,
      stopWorkers,
      cancelFollowups,
      cancelPrWatches,
      expireProposals,
      pauseRoutines,
      cancelOrchestration,
    } = body;
    if (typeof id !== "string" || !REQUEST_ID.test(id)) return json({ error: "bad_request" }, 400);
    for (const flag of [
      stopWorkers,
      cancelFollowups,
      cancelPrWatches,
      expireProposals,
      pauseRoutines,
      cancelOrchestration,
    ]) {
      if (flag !== undefined && typeof flag !== "boolean") return json({ error: "bad_request" }, 400);
    }
    const anySelected = Boolean(
      stopWorkers || cancelFollowups || cancelPrWatches || expireProposals || pauseRoutines || cancelOrchestration,
    );
    if (!anySelected) {
      return json({ error: "bad_request" }, 400);
    }
    const result = await this.deps.stopThread({
      id,
      threadId,
      ...(typeof stopWorkers === "boolean" ? { stopWorkers } : {}),
      ...(typeof cancelFollowups === "boolean" ? { cancelFollowups } : {}),
      ...(typeof cancelPrWatches === "boolean" ? { cancelPrWatches } : {}),
      ...(typeof expireProposals === "boolean" ? { expireProposals } : {}),
      ...(typeof pauseRoutines === "boolean" ? { pauseRoutines } : {}),
      ...(typeof cancelOrchestration === "boolean" ? { cancelOrchestration } : {}),
    });
    return json(result);
  }

  async handleTurnStop(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_BODY_BYTES);
    const { id, threadId, roleId, stopSharedHome } = body;
    if (typeof id !== "string" || !REQUEST_ID.test(id)) return json({ error: "bad_request" }, 400);
    if (threadId !== undefined && threadId !== null && (typeof threadId !== "string" || !THREAD_ID.test(threadId))) {
      return json({ error: "bad_request" }, 400);
    }
    if (roleId !== undefined && roleId !== null && (typeof roleId !== "string" || !ROLE_ID_RE.test(roleId))) {
      return json({ error: "bad_request" }, 400);
    }
    if (threadId && roleId) return json({ error: "bad_request" }, 400);
    if (stopSharedHome !== undefined && typeof stopSharedHome !== "boolean") {
      return json({ error: "bad_request" }, 400);
    }
    const result = await this.deps.stopTurn({
      id,
      ...(typeof threadId === "string" ? { threadId } : {}),
      ...(typeof roleId === "string" ? { roleId } : {}),
      ...(stopSharedHome === true ? { stopSharedHome: true } : {}),
    });
    return json({ ok: true, id, ...result });
  }

  async handleActions(request: Request, principal: ApiV1Principal): Promise<Response> {
    const body = await readJson(request, 16 * 1024);
    const id = typeof body.id === "string" ? body.id : "";
    const rawCardId =
      typeof body.cardId === "string"
        ? body.cardId
        : typeof body.cardMsgId === "string"
          ? body.cardMsgId
          : "";
    const action = typeof body.action === "string" ? body.action : "";
    if (!REQUEST_ID.test(id) || !CARD_ID.test(rawCardId) || !action || action.length > 256) {
      return json({ error: "bad_request" }, 400);
    }
    let cleanNote: string | undefined;
    if (body.note !== undefined && body.note !== null && body.note !== "") {
      if (typeof body.note !== "string" || enc.encode(body.note).byteLength > 2048) {
        return json({ error: "bad_request" }, 400);
      }
      cleanNote = body.note.trim();
    }
    let cleanRepoId: string | undefined;
    if (body.repoId !== undefined && body.repoId !== null && body.repoId !== "") {
      if (typeof body.repoId !== "string" || !body.repoId.trim() || body.repoId.length > 512) {
        return json({ error: "bad_request" }, 400);
      }
      cleanRepoId = body.repoId.trim();
    }
    let cleanTargetMode: "pinned" | "selected" | undefined;
    if (body.targetMode !== undefined && body.targetMode !== null && body.targetMode !== "") {
      if (body.targetMode !== "pinned" && body.targetMode !== "selected") {
        return json({ error: "bad_request" }, 400);
      }
      cleanTargetMode = body.targetMode;
    }
    let cleanTargetToken: string | undefined;
    if (body.targetToken !== undefined && body.targetToken !== null && body.targetToken !== "") {
      if (typeof body.targetToken !== "string" || !body.targetToken.trim() || body.targetToken.length > 128) {
        return json({ error: "bad_request" }, 400);
      }
      cleanTargetToken = body.targetToken.trim();
    }
    if (
      (cleanRepoId !== undefined) !== (cleanTargetMode !== undefined) ||
      (cleanTargetToken !== undefined && cleanTargetMode === undefined)
    ) {
      return json({ error: "bad_request" }, 400);
    }

    const row =
      this.deps.ledger.outbound.row(rawCardId) ?? this.deps.ledger.outbound.rowForProviderMsg(rawCardId);
    const canonicalCardId = typeof row?.id === "string" ? row.id : rawCardId;
    const requiresApproval =
      isApprovalCardAction({ cardId: rawCardId, action }) ||
      isApprovalCardAction({ cardId: canonicalCardId, action });

    const nowMs = this.deps.now?.() ?? Date.now();
    let requiredScope: ApiTokenScope = requiresApproval ? "write:approvals" : "write:control";
    let isWorkerReportDecision = false;
    if (!requiresApproval && action.startsWith("asknew:")) {
      // MF-7: `asknew:` always starts a fresh conversation turn (`submitUserMessage`).
      requiredScope = "write:conversations";
    } else if (!requiresApproval && action.startsWith("ask:")) {
      const [, actionQid] = action.split(":");
      const qid = actionQid || (typeof row?.questionId === "string" ? row.questionId : "");
      const question = qid ? this.deps.ledger.questions.get(qid) : null;
      isWorkerReportDecision = question?.kind === "report" && question.workerId !== null;
      const hasLiveDeferredAction =
        Boolean(question?.deferredActionJson) &&
        typeof question?.deferredExpiresAt === "number" &&
        question.deferredExpiresAt > nowMs;
      if (hasLiveDeferredAction || isWorkerReportDecision) {
        // Live deferred routing actions dispatch write workers; worker report decisions (`needs_decision`
        // / `html_decision`) authorize worker execution or inject user answers directly into coding agents.
        requiredScope = "write:approvals";
      } else {
        // Plain `ask_user` or expired deferred-action clicks invoke `submitUserMessage()` (conversation turn).
        requiredScope = "write:conversations";
      }
    }
    if (!hasScope(principal, requiredScope)) {
      return json({ error: "insufficient_scope", requiredScope }, 403);
    }
    // MF-7: Only `ask:` on a worker report decision embeds `note` inside the approval relay; all
    // other actions treat `note` as conversation text and require `write:conversations`.
    const noteAllowedUnderApproval = action.startsWith("ask:") && isWorkerReportDecision;
    if (
      cleanNote &&
      requiredScope !== "write:conversations" &&
      !noteAllowedUnderApproval &&
      !hasScope(principal, "write:conversations")
    ) {
      return json({ error: "insufficient_scope", requiredScope: "write:conversations" }, 403);
    }

    const input: WorkspaceActionInput = {
      id,
      cardId: canonicalCardId,
      action,
      ...(cleanRepoId ? { repoId: cleanRepoId } : {}),
      ...(cleanTargetMode ? { targetMode: cleanTargetMode } : {}),
      ...(cleanTargetToken ? { targetToken: cleanTargetToken } : {}),
      ...(cleanNote ? { note: cleanNote } : {}),
    };
    const prevKey = `action:${id}`;
    const prev = this.deps.ledger.webRequests.get(prevKey);
    const alreadyDone = prev?.status === "done" && prev.payload === JSON.stringify(input);
    await this.deps.submitAction(input);
    return json({ ok: true, id, ...(alreadyDone ? { deduped: true } : {}) });
  }

  async handleMessages(request: Request, principal: ApiV1Principal): Promise<Response> {
    const rawBody = await readJson(request, MAX_BODY_BYTES);
    const parsed = parseApiMessage(rawBody);
    // ADR-0032 Decision 3: every `/api/v1/*` mutation carries a client `id` for idempotency.
    if (!parsed.id) {
      return json({ error: "bad_request" }, 400);
    }
    // ADR-0032 Decision 1: admin slash commands (`/add-machine`, `/login`) stay root-key only,
    // and inline `/stop` requires `write:control`.
    return this.deps.submitApiMessage(parsed, {
      allowAdminCommands: principal.isRootKey,
      allowStopCommand: hasScope(principal, "write:control"),
    });
  }
}
