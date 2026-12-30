// Interactive card action handlers extracted from steward.ts (notes, skills, PR consent/watches, proposals, asks).
import type { ConnectorProtocol } from "./connector-protocol.ts";
import type { Dispatcher } from "./dispatch.ts";
import type { Ledger, LedgerSql, QuestionRow } from "./ledger.ts";
import type { PrepareBlindReviewOutcome } from "./pr-blind-review.ts";
import { approvalThread, PR_WATCH_APPROVAL_FAILURE, type PrWatchApprovals } from "./pr-watch-approval.ts";
import type { PrWatchService } from "./pr-watch.ts";
import { prCommandArgs } from "./report-template.ts";
import { parseDeferredRoutingAction } from "./deferred-routing-action.ts";
import { resolveStartWorkerRepoTarget } from "./role-templates.ts";
import { OWNER_ID, errorText, type EnqueueOutboundInput, type StewardEnqueueFn } from "./steward-types.ts";
import { escapeMarkers } from "./wake-text.ts";
import { WorkspaceError, cardView } from "./workspace.ts";

export interface StewardCardActionsDeps {
  sql: LedgerSql;
  ledger: Ledger;
  dispatcher: Dispatcher;
  connectorProto: ConnectorProtocol;
  prWatches: PrWatchService;
  prWatchApprovals: PrWatchApprovals;
  enqueue: StewardEnqueueFn;
  enqueueOutbound: (input: EnqueueOutboundInput) => Promise<{ id: string }>;
  armPrWatches: () => Promise<void>;
  ownerMessageRef: (msgId: string) => string | null;
  answerWorkerQuestion: (input: { question: QuestionRow; answer: string; ref: string }) => Promise<{ workerId: string; delivery: string } | null>;
  submitUserMessage: (input: {
    msgId: string;
    text: string;
    parentId?: string;
    prefilledNote?: string;
    routedThreadId?: string | null;
    roleId?: string | null;
    surfaceScope?: "both" | "thread" | "role";
  }) => Promise<void>;
  runBlindPrReviewForWatch: (
    watchId: string,
    opts?: { dispatchReadonlyWorker?: boolean; provenanceMsgId?: string },
  ) => Promise<PrepareBlindReviewOutcome & { dispatchedWorkerId?: string }>;
  handleRoleSuggestionCard?: (input: {
    msgId: string;
    suggestionId: string;
    action: "accept" | "snooze" | "dismiss";
    cardMsgId: string;
    expectedCreatedAt?: number;
  }) => Promise<void>;
  handleDepCard?: (input: {
    msgId: string;
    action: string;
    cardMsgId: string;
    repoId?: string;
    targetMode?: "pinned" | "selected";
    targetToken?: string;
    throwOnRefused?: boolean;
  }) => Promise<void>;
  resetAgentModel?: (deviceId: string, agent: string) => string | null;
  logChannel: (reason: string, detail: string) => void;
}

export class StewardCardActionsService {
  constructor(private readonly deps: StewardCardActionsDeps) {}

  private async handlePrWatchApprovalAction(msgId: string, action: string, cardMsgId: string): Promise<void> {
    const match = /^prwatch:(q_pwa_[a-f0-9-]+):(confirm|decline)$/.exec(action);
    const inbound = this.deps.sql`SELECT 1 AS ok FROM sh_inbound WHERE channel = 'local' AND msgId = ${msgId} AND ownerAuthorized = 1 AND eventType = 'action'`;
    if (!match || inbound.length !== 1) return;
    const row = this.deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    if (!row || row.id !== `prwatchapproval:${match[1]}`) return;
    const card = this.deps.ledger.outbound.row(row.id);
    if (card?.kind !== 'card' || !cardView((JSON.parse(String(card.payload)) as { card?: unknown }).card).buttons.some(b => b.action === action)) return;
    try {
      const result = this.deps.prWatchApprovals.decide(match[1]!, match[2] === 'confirm', `user:${msgId}`);
      const threadId = approvalThread(result.command);
      this.deps.ledger.ownerInputs.record('local', msgId, match[2] === 'confirm' ? '确认此 PR 跟进操作' : '不执行此 PR 跟进操作', threadId);
      let text = result.status === 'applied' ? (result.command.action === 'cancel' ? '已确认取消此 PR 跟进；不影响 worker、turn 或其他计划。' : '已确认此 PR 跟进；范围和期限按确认卡执行。') : result.status === 'declined' ? '未执行此 PR 跟进操作。' : '确认已过期，请重新发起提案。';
      if (result.appliedNow && result.command.action === 'cancel' && result.watch) text += ` 编号：${result.watch.id}。`;
      if (result.appliedNow && result.command.action !== 'cancel' && result.watch) text += ` 编号：${result.watch.id}；到期：${new Date(result.watch.expiresAt).toISOString()}。${result.watch.evidenceMode === 'statuses-only' ? '仅验证 commit statuses，未验证 Checks/Actions。' : '验证 check runs 和 commit statuses，不代表需求验收。'}${result.watch.watchGoal === 'merged' ? ' 持续跟进至 PR 合并或关闭。' : ''}`;
      if (result.status === 'applied' && !result.appliedNow) text = `该确认已处理，不重复执行；当前跟进状态：${result.watch?.status ?? '不存在'}。`;
      if (result.appliedNow && result.command.action !== 'cancel' && result.watch?.status === 'active') {
        try { await this.deps.armPrWatches(); } catch { text = 'PR 跟进已保存，但调度尚未确认；请管理员检查或重启恢复，不代表已经开始轮询。'; this.deps.logChannel('pr_watch_schedule', 'approval_rearm_failed'); }
      }
      await this.deps.dispatcher.replyToCard(cardMsgId, text, threadId);
    } catch {
      await this.deps.dispatcher.replyToCard(cardMsgId, PR_WATCH_APPROVAL_FAILURE);
    }
  }

  private async handleProposalApprovalAction(msgId: string, action: string, cardMsgId: string): Promise<void> {
    const match = /^proposal:(prop_[A-Za-z0-9_-]+):(approve|decline)$/.exec(action);
    const inbound = this.deps.sql`SELECT 1 AS ok FROM sh_inbound WHERE channel = 'local' AND msgId = ${msgId} AND ownerAuthorized = 1 AND eventType = 'action'`;
    if (!match || inbound.length !== 1) return;
    const proposalId = match[1]!;
    const approve = match[2] === "approve";
    const row = this.deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    if (!row || row.id !== `proposalapproval:${proposalId}`) return;
    const card = this.deps.ledger.outbound.row(row.id);
    if (
      card?.kind !== "card" ||
      !cardView((JSON.parse(String(card.payload)) as { card?: unknown }).card).buttons.some((b) => b.action === action)
    ) {
      return;
    }
    try {
      const result = this.deps.ledger.proposals.decide(proposalId, approve, `user:${msgId}`);
      if (result.status === "not_found") return;
      const threadId = result.proposal.threadId;
      this.deps.ledger.ownerInputs.record(
        "local",
        msgId,
        approve ? "批准跨机只读探针" : "暂不探测跨机只读探针",
        threadId,
      );
      let text: string;
      if (result.status === "approved") {
        await this.deps.dispatcher.dispatchApprovedProposals();
        const targetMachineName = result.proposal.targetDeviceId
          ? (this.deps.ledger.machines.get(result.proposal.targetDeviceId)?.name ?? result.proposal.targetDeviceId)
          : "目标机器";
        text = `已批准跨机只读探针 ${result.spawnedWorkerId}（${result.proposal.selectedAgent}@${targetMachineName}，仓库 ${result.proposal.targetRepoRef}），正在只读模式下启动；不影响主会话写分支与其他提问。`;
      } else if (result.status === "declined") {
        text = result.appliedNow
          ? "已拒绝此次跨机只读探针；未启动远端会话，主任务与其他提问不受影响。"
          : "该跨机只读探针此前已拒绝，不会重复执行。";
      } else if (result.status === "expired") {
        text = "该跨机只读探针确认已过期（超过 10 分钟），未启动远端会话。";
      } else if (result.status === "rejected") {
        text = `无法启动跨机只读探针（${result.rejectCode}）：目标机器或仓库状态已变化，未下发任何执行命令。`;
      } else {
        text = `该跨机只读探针确认已处理（当前状态：${result.proposal.status}），不会重复启动。`;
      }
      await this.deps.dispatcher.replyToCard(cardMsgId, text, threadId);
    } catch (err) {
      this.deps.logChannel("proposal_approval_failed", `${proposalId} ${errorText(err)}`);
      await this.deps.dispatcher.replyToCard(cardMsgId, "处理跨机只读探针确认时出错，未启动任何远端会话。");
    }
  }

  private async handlePrWatchStuckAction(msgId: string, action: string, cardMsgId: string): Promise<void> {
    const match = /^prstuck:([A-Za-z0-9_-]+):(probe|wait|cancel)$/.exec(action);
    const inbound = this.deps.sql`SELECT 1 AS ok FROM sh_inbound WHERE channel = 'local' AND msgId = ${msgId} AND ownerAuthorized = 1 AND eventType = 'action'`;
    if (!match || inbound.length !== 1) return;
    const watchId = match[1]!;
    const choice = match[2] as "probe" | "wait" | "cancel";
    const row = this.deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    if (!row || !row.id.startsWith(`prstuck:${watchId}:`)) return;
    const watch = this.deps.prWatches.get(watchId);
    const threadId = watch?.threadId ?? row.threadId ?? null;

    if (choice === "cancel") {
      const ok = this.deps.prWatches.cancel(watchId);
      this.deps.ledger.ownerInputs.record("local", msgId, "取消停滞的 PR 跟进", threadId);
      await this.deps.dispatcher.replyToCard(
        cardMsgId,
        ok ? `已取消 PR 跟进（${watchId}）；远端 PR 未做任何修改。` : `PR 跟进（${watchId}）已结束或不存在。`,
        threadId,
      );
      return;
    }
    if (choice === "wait") {
      this.deps.ledger.ownerInputs.record("local", msgId, "继续等待 PR 状态变化", threadId);
      await this.deps.dispatcher.replyToCard(
        cardMsgId,
        `好的，继续保持只读跟进（同一提交不会重复发送停滞提醒）。`,
        threadId,
      );
      return;
    }
    // `choice === "probe"`: explicit owner consent -> run zero-checkout blind review / readonly probe
    this.deps.ledger.ownerInputs.record("local", msgId, "派发零检出只读探针诊断 PR", threadId);
    const res = await this.deps.runBlindPrReviewForWatch(watchId, {
      dispatchReadonlyWorker: true,
      provenanceMsgId: msgId,
    });
    if (!res.ok) {
      await this.deps.dispatcher.replyToCard(cardMsgId, `未能启动零检出探针诊断：${res.message}`, threadId);
      return;
    }
    const engineNote = res.reviewer.independence.outsideWriteLineage ? `跨引擎 ${res.reviewer.agent}` : `净空会话 ${res.reviewer.agent}`;
    await this.deps.dispatcher.replyToCard(
      cardMsgId,
      res.dispatchedWorkerId
        ? `已派发零检出只读探针（${engineNote}，worker ${res.dispatchedWorkerId}），完成后向你汇报；未改动本地工作树或远端 PR。`
        : res.record.status === "dispatched"
          ? `该提交已有零检出盲审派发记录（${engineNote}），未重复派发。`
          : `已完成零检出 PR Diff 提取（${engineNote}，共 ${res.diff.filesChanged} 个文件），盲审提示词已就绪。`,
      threadId,
    );
  }

  async dispatchCardAction(input: {
    msgId: string;
    action: string;
    cardMsgId: string;
    repoId?: string;
    targetMode?: "pinned" | "selected";
    targetToken?: string;
    note?: string;
    throwOnRefused?: boolean;
  }): Promise<void> {
    const action = input.action;
    if (action.startsWith('prwatch:')) {
      await this.handlePrWatchApprovalAction(input.msgId, action, input.cardMsgId);
      return;
    }
    if (action.startsWith('prstuck:')) {
      await this.handlePrWatchStuckAction(input.msgId, action, input.cardMsgId);
      return;
    }
    if (action.startsWith("open_role:")) {
      await this.deps.dispatcher.replyToCard(input.cardMsgId, "请打开岗位详情页查看完整指令后再批准。");
      return;
    }
    if (action.startsWith("open_thread:")) {
      const tid = action.slice("open_thread:".length) || null;
      await this.deps.dispatcher.replyToCard(input.cardMsgId, "请在工作台切换到该事项会话查看详情。", tid);
      return;
    }
    if ((action.startsWith("depready:") || action.startsWith("depstale:")) && this.deps.handleDepCard) {
      const inbound = this.deps.sql`SELECT 1 AS ok FROM sh_inbound WHERE channel = 'local' AND msgId = ${input.msgId} AND ownerAuthorized = 1 AND eventType = 'action'`;
      if (inbound.length === 1) {
        await this.deps.handleDepCard(input);
      }
      return;
    }
    if (action.startsWith("rolesug:")) {
      const match = /^rolesug:(sug_[A-Za-z0-9_-]+):(accept|snooze|dismiss)$/.exec(action);
      const inbound = this.deps.sql`SELECT 1 AS ok FROM sh_inbound WHERE channel = 'local' AND msgId = ${input.msgId} AND ownerAuthorized = 1 AND eventType = 'action'`;
      if (match && inbound.length === 1 && this.deps.handleRoleSuggestionCard) {
        const row = this.deps.ledger.outbound.rowForProviderMsg(input.cardMsgId);
        const cardMatch = row ? /^roleurgent:(sug_[A-Za-z0-9_-]+):(\d+)$/.exec(row.id) : null;
        if (cardMatch && cardMatch[1] === match[1]) {
          const sug = this.deps.ledger.roleSuggestions.get(match[1]!);
          if (sug && sug.status === "pending" && String(sug.createdAt) === cardMatch[2]) {
            await this.deps.handleRoleSuggestionCard({
              msgId: input.msgId,
              suggestionId: match[1]!,
              action: match[2]! as "accept" | "snooze" | "dismiss",
              cardMsgId: input.cardMsgId,
              expectedCreatedAt: Number(cardMatch[2]),
            });
          } else {
            await this.deps.dispatcher.replyToCard(input.cardMsgId, "这张岗位建议卡片已过期或已被处理。", sug?.threadId ?? undefined);
          }
        }
      }
      return;
    }
    if (action.startsWith("proposal:")) {
      await this.handleProposalApprovalAction(input.msgId, action, input.cardMsgId);
      return;
    }
    if (action.startsWith("ask:") || action.startsWith("asknew:")) {
      await this.handleAskCardAction(input.msgId, action, input.cardMsgId, input.note);
      return;
    }
    if (action === "note_archive" || action === "note_keep") {
      await this.handleNoteDecisionCard(action, input.cardMsgId);
      return;
    }
    if (action === "note_confirm" || action === "note_remove") {
      await this.handleNoteConfirmCard(input.msgId, action, input.cardMsgId);
      return;
    }
    if (action === "skill_offer_accept" || action === "skill_offer_decline") {
      await this.handleSkillOfferCard(input.msgId, action, input.cardMsgId);
      return;
    }
    if (action === "reset_agent_model") {
      await this.handleResetAgentModelCard(input.msgId, input.cardMsgId);
      return;
    }
    if (action === "pr_approve" || action === "pr_decline") {
      await this.handlePrConsentCard(action, input.cardMsgId);
      return;
    }
    await this.deps.dispatcher.handleCardAction({ operatorId: OWNER_ID, action, cardMsgId: input.cardMsgId });
  }

  /**
   * A resident-note suggestion card's button (issue #19, spec §10.2): the outbound row id
   * is `noteask:<noteId>:<logId>` — resolved via providerMsgId, never button data (the
   * §3.1 rule). The tap is the owner's own decision; the module keeps its invariants
   * (archive is refused on a pinned note; the state settles the ask either way).
   */
  private async handleNoteDecisionCard(action: string, cardMsgId: string): Promise<void> {
    const row = this.deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    const ask = row !== null && row.id.startsWith("noteask:") ? /^noteask:(n_[^:]+):(\d+)$/.exec(row.id) : null;
    let reply: string;
    if (!ask) {
      reply = "这张记忆卡片已失效（没有待决定的建议）。";
    } else {
      const [, noteId, logIdRaw] = ask;
      if (action === "note_archive") {
        const note = this.deps.ledger.notes.get(noteId!);
        if (!note || note.status !== "active" || note.layer !== "resident") {
          reply = "这条建议已处理过（或记忆已不在常驻层）。";
        } else if (note.pinned) {
          reply = "这条记忆已置顶，不会自动腾挪；先取消置顶才能归档。";
        } else {
          this.deps.ledger.notes.demote(noteId!, Number(logIdRaw), "note_archive");
          reply = "已归档；需要时可随时搜索找回。";
        }
      } else {
        // note_keep: the 90-day clock restarts (a renewal, not a pin — the pin exemption is
        // the owner's explicit call); a later maintenance pass may re-ask after another 90d.
        // A note sunk since the card went out cannot be kept — say so instead of promising
        // a renewal that will never fire (PR #53 review finding 8); the ask settles either way.
        const kept = this.deps.ledger.notes.renew(noteId!, Number(logIdRaw));
        reply = kept.ok
          ? "好的，保留这条记忆；90 天未再提及会再问你一次。"
          : "这条记忆已经不在常驻层了（可能已被归档或腾挪），无需保留。";
      }
    }
    // The tap's ack is a direct response to the owner's action (issue #11): push.
    await this.deps.enqueueOutbound({ kind: "text", to: OWNER_ID, text: reply, urgency: "push" });
  }

  private async handleNoteConfirmCard(
    msgId: string,
    action: "note_confirm" | "note_remove",
    cardMsgId: string,
  ): Promise<void> {
    const row = this.deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    const match = row !== null && row.id.startsWith("noteconfirm:") ? /^noteconfirm:(n_[^:]+)$/.exec(row.id) : null;
    const threadId = row?.threadId ?? null;
    if (threadId) this.deps.ledger.threads.markRead(threadId);
    if (!match) {
      await this.deps.enqueueOutbound({ kind: "text", to: OWNER_ID, text: "这张记忆确认卡片已失效。", threadId, urgency: "push" });
      return;
    }
    const noteId = match[1]!;
    let reply: string;
    if (action === "note_confirm") {
      const evidence = this.deps.ownerMessageRef(msgId) ?? `user:${msgId}`;
      const res = this.deps.ledger.notes.confirm(noteId, evidence, { reported: true });
      this.deps.ledger.ownerInputs.record("local", msgId, "确认项目记忆有效", threadId);
      if (res.ok) {
        reply = "✅ 已确认这条项目记忆，后续新任务派发与总管代答都会按已验证约定采用。";
      } else if (res.reason === "already") {
        reply = "这条项目记忆此前已经确认过了。";
      } else if (res.reason === "superseded") {
        reply = "这条项目记忆已被更新的记录取代，无需再确认旧版本。";
      } else {
        reply = "这条项目记忆已被移除，无需再确认。";
      }
    } else {
      const res = this.deps.ledger.notes.remove(noteId, { reported: true });
      this.deps.ledger.ownerInputs.record("local", msgId, "删除待确认项目观察", threadId);
      reply = res.ok ? "🗑️ 已移除这条项目观察，后续不会再注入。" : "这条项目观察此前已移除。";
    }
    await this.deps.enqueueOutbound({ kind: "text", to: OWNER_ID, text: reply, threadId, urgency: "push" });
  }

  private async handleSkillOfferCard(
    msgId: string,
    action: "skill_offer_accept" | "skill_offer_decline",
    cardMsgId: string,
  ): Promise<void> {
    const row = this.deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    const offerId = row !== null && row.id.startsWith("skilloffer:") ? row.id.slice("skilloffer:".length) : "";
    const offer = offerId ? this.deps.ledger.skillOffers.get(offerId) : null;
    const threadId = offer?.threadId ?? row?.threadId ?? null;
    if (threadId) this.deps.ledger.threads.markRead(threadId);
    if (!offer) {
      await this.deps.enqueueOutbound({ kind: "text", to: OWNER_ID, text: "这张技能提议卡片已失效。", threadId, urgency: "push" });
      return;
    }
    const fallbackPath = `.agents/skills/${offer.slug}/SKILL.md`;
    if (action === "skill_offer_decline") {
      if (offer.status === "saved") {
        await this.deps.enqueueOutbound({
          kind: "text",
          to: OWNER_ID,
          threadId,
          urgency: "push",
          text: `该技能此前已写入 \`${offer.savedPath ?? fallbackPath}\`；如需移除可在「记忆与调度 → 仓库技能」中删除。`,
        });
        return;
      }
      this.deps.ledger.skillOffers.dismiss(offer.id);
      this.deps.ledger.ownerInputs.record("local", msgId, `忽略技能提议 ${offer.slug}`, threadId);
      this.deps.ledger.timeline.add(offer.threadId, "note", `用户忽略技能提议：${offer.slug}`, {
        offerId: offer.id,
        slug: offer.slug,
      });
      await this.deps.enqueueOutbound({
        kind: "text",
        to: OWNER_ID,
        threadId,
        urgency: "push",
        text: "好的，已忽略这次技能提议，未改动仓库文件。",
      });
      return;
    }

    if (offer.status === "saved") {
      await this.deps.enqueueOutbound({
        kind: "text",
        to: OWNER_ID,
        threadId,
        urgency: "push",
        text: `该技能此前已写入 \`${offer.savedPath ?? fallbackPath}\`，不会重复写入。`,
      });
      return;
    }
    const claimed = this.deps.ledger.skillOffers.beginSave(offer.id);
    if (!claimed) {
      await this.deps.enqueueOutbound({
        kind: "text",
        to: OWNER_ID,
        threadId,
        urgency: "push",
        text: offer.status === "saving" ? "正在写入仓库技能，请稍候。" : "这张技能提议已处理过。",
      });
      return;
    }
    const isUpdate = offer.offerKind === "update";
    this.deps.ledger.ownerInputs.record("local", msgId, `${isUpdate ? "更新" : "写入"}仓库技能 ${offer.slug}`, threadId);
    try {
      const writeRes = await this.deps.connectorProto.repoSkillOp(
        offer.deviceId,
        {
          action: "write",
          scope: { kind: "repo", repoId: offer.repoId },
          target: offer.target,
          slug: offer.slug,
          markdown: offer.markdown,
          overwrite: isUpdate,
        },
        AbortSignal.timeout(8_000),
      );
      if (writeRes.action !== "write") throw new WorkspaceError("io_failed", 502);
      this.deps.ledger.skillOffers.markSaved(offer.id, writeRes.summary.relativePath, writeRes.summary.sha256);
      this.deps.ledger.timeline.add(
        offer.threadId,
        "note",
        `用户确认${isUpdate ? "更新" : "写入"}仓库技能：${writeRes.summary.relativePath}`,
        { offerId: offer.id, offerKind: offer.offerKind, slug: offer.slug, path: writeRes.summary.relativePath },
      );
      await this.deps.enqueueOutbound({
        kind: "text",
        to: OWNER_ID,
        threadId,
        urgency: "push",
        text: `✅ 已${isUpdate ? "更新" : "写入"}仓库技能 \`${writeRes.summary.relativePath}\`（后续新任务派发将自动纳入索引；可在「记忆与调度 → 仓库技能」中查看或编辑）。`,
      });
    } catch (err) {
      const code = err instanceof WorkspaceError ? err.code : "io_failed";
      this.deps.ledger.skillOffers.markFailed(offer.id, code);
      if (code === "already_exists") {
        await this.deps.enqueueOutbound({
          kind: "text",
          to: OWNER_ID,
          threadId,
          urgency: "push",
          text: `⚠️ 目标仓库已存在同名技能 \`${fallbackPath}\`，核心未做静默覆盖。可点击卡片上的「预览与编辑」修改标识名或手动确认覆盖。`,
        });
        return;
      }
      const hint =
        code === "machine_offline"
          ? "目标机器当前离线；等机器上线后回到这张卡片再点一次「写入仓库技能」即可重试。"
          : `错误码：${code}；稍后可回到这张卡片重试，或打开「预览与编辑」手动保存。`;
      await this.deps.enqueueOutbound({
        kind: "text",
        to: OWNER_ID,
        threadId,
        urgency: "push",
        text: `⚠️ 仓库技能写入未完成（${hint}）`,
      });
    }
  }

  private async handleResetAgentModelCard(msgId: string, cardMsgId: string): Promise<void> {
    const inbound = this.deps.sql`SELECT 1 AS ok FROM sh_inbound WHERE channel = 'local' AND msgId = ${msgId} AND ownerAuthorized = 1 AND eventType = 'action'`;
    if (inbound.length !== 1) return;
    const row = this.deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    const parsed = row !== null && row.id.startsWith("notify:settled:") ? /^notify:settled:([^:]+):(\d+)$/.exec(row.id) : null;
    const card = row ? this.deps.ledger.outbound.row(row.id) : null;
    if (
      !parsed ||
      !row ||
      card?.kind !== "card" ||
      !cardView((JSON.parse(String(card.payload)) as { card?: unknown }).card).buttons.some((b) => b.action === "reset_agent_model")
    ) {
      return;
    }
    const worker = this.deps.ledger.workers.get(parsed[1]!);
    if (!worker) {
      await this.deps.dispatcher.replyToCard(cardMsgId, "找不到对应的任务记录；请到设置里调整该机器的模型配置。", row.threadId ?? undefined);
      return;
    }
    this.deps.ledger.threads.markRead(worker.threadId);
    const machineName = this.deps.ledger.machines.get(worker.deviceId)?.name ?? worker.deviceId;
    const previousModel = this.deps.resetAgentModel?.(worker.deviceId, worker.agent) ?? null;
    if (row.questionId) {
      this.deps.ledger.questions.close(
        row.questionId,
        previousModel ? `已切回默认模型（清除自定义：${previousModel}）` : "已确认跟随默认模型",
      );
    }
    this.deps.ledger.ownerInputs.record("local", msgId, "切回该机器默认模型", worker.threadId);
    if (previousModel) {
      this.deps.ledger.timeline.add(
        worker.threadId,
        "note",
        `用户清除 ${machineName} 上 ${worker.agent} 的自定义模型「${previousModel}」，恢复跟随默认模型`,
        { deviceId: worker.deviceId, agent: worker.agent, previousModel },
      );
      await this.deps.dispatcher.replyToCard(
        cardMsgId,
        `已清除 ${machineName} 上 ${worker.agent} 的自定义模型「${previousModel}」，恢复跟随该机器默认模型；现在重新派发即可。`,
        worker.threadId,
      );
    } else {
      await this.deps.dispatcher.replyToCard(
        cardMsgId,
        `${machineName} 上 ${worker.agent} 已跟随该机器默认模型，无需重复重置。`,
        worker.threadId,
      );
    }
  }

  /**
   * The consent gate's chat half (issue #21, spike-conclusions §2): the done card's
   * [同意] / [先不要]. The tap resolves through the card's providerMsgId → outbound row id
   * `notify:report:<workerId>:<seq>` — identity never rides in the button (§3.1).
   *
   * - [同意] sends the `pr_worker` command (push + `gh pr create` on the machine); the
   *   result lands back asynchronously as a pr_created / pr_failed card. A re-tap after a
   *   failure is a retry: a fresh command id, the failure marker cleared.
   * - [先不要] records the decision and does nothing else — the commits stay on the machine.
   */
  private async handlePrConsentCard(action: string, cardMsgId: string): Promise<void> {
    const row = this.deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    const parsed = row !== null && row.id.startsWith("notify:report:") ? /^notify:report:([^:]+):(\d+)$/.exec(row.id) : null;
    const reply = async (text: string): Promise<void> => {
      await this.deps.enqueueOutbound({ kind: "text", to: OWNER_ID, text, threadId: row?.threadId ?? null, urgency: "push" });
    };
    if (!parsed || !row?.threadId) {
      await reply("这张汇报卡片已经失效（找不到对应的汇报）；直接回复文字说明想做什么即可。");
      return;
    }
    const thread = this.deps.ledger.threads.get(row.threadId);
    if (!thread || thread.archived || thread.archiving || thread.deleting) {
      await this.deps.enqueueOutbound({ kind: "text", to: OWNER_ID, threadId: null, urgency: "push",
        text: "事项已归档、正在清理或已不存在，不能使用这张汇报卡片。" });
      return;
    }
    const workerId = parsed[1]!;
    const seq = Number(parsed[2]);
    const worker = this.deps.ledger.workers.get(workerId);
    if (!worker || worker.threadId !== thread.threadId) {
      await reply("这个 worker 已经不在了；重新描述一下要做什么即可。");
      return;
    }
    this.deps.ledger.threads.markRead(worker.threadId); // a click is both read and a reply (§6.5)
    const consent = this.deps.ledger.prConsent.get(workerId, seq);
    // Cross-card truth (review finding 5): rows are per report, the PR is per worker/branch —
    // any of this worker's cards' outcomes answers for this tap, so two done cards can never
    // race two pr_worker commands onto one branch.
    const branch = this.deps.ledger.prConsent.branchState(workerId);

    if (action === "pr_decline") {
      if (branch.url) {
        await reply(`PR 已经创建过了：${branch.url}；这次就不再动了。`);
        return;
      }
      if (branch.pending && this.commandInFlight(branch.pendingCmdId)) {
        // An approve is already in flight; the honest answer is that it cannot be recalled.
        await reply("已经在推送并创建 PR 了，停不下来；结果稍后回到这里。不想要的话可以去仓库关掉它。");
        return;
      }
      this.deps.ledger.prConsent.record({ workerId, seq, threadId: worker.threadId, decision: "declined" });
      this.deps.ledger.timeline.add(worker.threadId, "note", "用户选择先不推送/创建 PR（consent gate）", { workerId, seq });
      await reply("好的，先不推送；提交都还在机器上。想创建 PR 时回到这张卡片点「同意」，或直接跟我说。");
      return;
    }

    // pr_approve
    if (branch.url) {
      await reply(`PR 已经创建过了：${branch.url}`);
      return;
    }
    if (branch.pending && this.commandInFlight(branch.pendingCmdId)) {
      await reply("正在推送并创建 PR，稍等结果回到这里。");
      return;
    }
    // A pending row whose command is provably dead (crash between the consent record and the
    // enqueue, or an ambiguous that never reached us) is a wedge, not an in-flight run — fall
    // through: this tap becomes the retry, and the attempt counter keeps the history honest.
    if (!worker.branch) {
      await reply("这个 worker 没有分支（可能是只读任务），无法创建 PR；重新描述一下需求即可。");
      return;
    }
    if (!this.deps.ledger.machines.get(worker.deviceId)) {
      await reply("找不到当初那台机器；等它上线后回到这张卡片再点一次「同意」即可。");
      return;
    }
    const attempt = (consent?.attempts ?? 0) + 1;
    const cmdId = `pr:${workerId}:${seq}:${attempt}`;
    const report = (this.deps.ledger.workers.reportsForWorker(workerId) ?? []).find((r) => r.seq === seq) ?? null;
    const { title, body } = prCommandArgs({ report, threadTitle: thread.title, branch: worker.branch });
    // notAfter null: an offline machine gets the command at its next hello — the user's tap
    // is the same "queue until online" consent as the offline-ask card's 排队等上线.
    // Record BEFORE enqueueing: the consent row is the event handlers' anchor (pr_created /
    // pr_failed resolve through cmdId), and no async gap may precede its existence.
    this.deps.ledger.prConsent.record({ workerId, seq, threadId: worker.threadId, decision: "approved", cmdId, attempts: attempt });
    await this.deps.enqueue(worker.deviceId, "pr_worker", { workerId, title, body }, { workerId, notAfter: null, cmdId });
    const retryNote = attempt > 1 ? `（第 ${attempt} 次尝试）` : "";
    this.deps.ledger.timeline.add(worker.threadId, "note", `用户同意推送 ${worker.branch} 并创建 PR${retryNote}`, {
      workerId,
      seq,
      cmdId,
    });
    await this.deps.enqueueOutbound({
      kind: "text",
      to: OWNER_ID,
      text: `好的，正在推送 ${worker.branch} 并创建 PR${retryNote}；结果稍后回到这里。`,
      threadId: worker.threadId,
      urgency: "push",
    });
  }

  /** Whether a consent-pending command is still deliverable (review finding 2): queued,
   *  sent, or accepted. Terminal states (done/failed/ambiguous/expired) and rows that never
   *  came to exist (the record-then-enqueue crash window) are "dead" — the pending consent
   *  row they left behind is a wedge this tap is allowed to break by retrying.
   *  done-with-url rows never read as pending (branchState saw the url), so a done row here
   *  means its result carried no url — dead for our purposes. */
  private commandInFlight(cmdId: string | null): boolean {
    if (cmdId === null) return false;
    const state = this.deps.sql<{ state: string }>`SELECT state FROM outbox WHERE cmdId = ${cmdId}`[0]?.state;
    return state === "queued" || state === "sent" || state === "accepted";
  }

  /**
   * An ask-card button click (#7, steward.md §9.1): the action string is `ask:<qid>:<idx>`
   * (a candidate or plain option) or `asknew:<qid>`. The click closes the question, then
   * becomes one steward input — a routing candidate submits already-routed to that Thread
   * (basis=user_reply_to; start_worker attaches without further confidence), 「新开一件事」
   * submits unrouted, and a plain option submits the chosen text as the answer. The steward
   * conversation remembers its own question; the note gives it everything else.
   */
  private async handleAskCardAction(msgId: string, action: string, cardMsgId: string, rawNote?: string): Promise<void> {
    const cleanNote = typeof rawNote === "string" && rawNote.trim().length > 0 ? rawNote.trim() : null;
    const [verb, qid, idxRaw] = action.split(":");
    const question = this.deps.ledger.questions.get(qid ?? "");
    if (qid && this.deps.prWatchApprovals.get(qid)) {
      await this.deps.dispatcher.replyToCard(cardMsgId, '此操作只能使用专用 PR 确认按钮，普通选项不能授权执行。');
      return;
    }
    if (qid && this.deps.ledger.proposals.get(qid)) {
      await this.deps.dispatcher.replyToCard(cardMsgId, "此操作只能使用确认卡上的专用审批按钮，普通选项不能授权启动跨机探针。");
      return;
    }
    if (!question) {
      await this.deps.dispatcher.replyToCard(cardMsgId, "这张提问卡片关联的问题已不存在。");
      return;
    }
    if (question.threadId) {
      const source = this.deps.ledger.threads.get(question.threadId);
      if (!source || source.archived || source.archiving || source.deleting) {
        await this.deps.enqueueOutbound({ kind: "text", to: OWNER_ID, threadId: null, urgency: "push",
          text: "原事项已归档、正在清理或已不存在，无法回答此问题。" });
        return;
      }
    }
    const payload = this.deps.ledger.questions.payload(question.qid);
    const isNew = verb === "asknew";
    const idx = Number(idxRaw);
    const candidate = !isNew && payload ? payload.candidates[idx] ?? null : null;
    const option = !isNew && !candidate && payload ? payload.options[idx] ?? null : null;
    if (!isNew && !candidate && !option) {
      await this.deps.dispatcher.replyToCard(cardMsgId, "这个选项已经失效，直接回复文字说明即可。");
      return;
    }

    const chosenThread = candidate ? this.deps.ledger.threads.get(candidate.threadId) : null;
    if (candidate && (!chosenThread || chosenThread.archived || chosenThread.archiving || chosenThread.deleting)) {
      await this.deps.dispatcher.replyToCard(cardMsgId, "这件事项已归档、正在归档或已不存在。请先在工作区恢复，或选择其他事项。");
      return;
    }
    // Answered already (a racing click or a quote-reply got here first): say so, no second run.
    if (question.status === "answered") {
      await this.deps.dispatcher.replyToCard(cardMsgId, "这个问题已经回答过了。", chosenThread?.threadId);
      return;
    }

    // An option click on a WORKER's own question (kind 'report', review finding 1) is that
    // worker's answer (issue #10): relay it before any steward run — a refusal/failure keeps
    // the question open and tells the user. Failure/unreported questions fall through to the
    // plain click flow: the decision goes to the steward, not into a broken/idle worker.
    if (!isNew && !candidate && question.workerId !== null && question.kind === "report") {
      if (option === null) {
        await this.deps.dispatcher.replyToCard(cardMsgId, "这个选项已经失效，直接回复文字说明即可。", question.threadId);
        return;
      }
      const ref = this.deps.ownerMessageRef(msgId);
      if (ref === null) {
        await this.deps.dispatcher.replyToCard(cardMsgId, "无法确认这次点击的来源，直接回复这张卡片即可。", question.threadId);
        return;
      }
      try {
        const answerWithNote = cleanNote ? `${option}\n\n【页面批注】\n${cleanNote}` : option;
        const relayed = await this.deps.answerWorkerQuestion({ question, answer: answerWithNote, ref });
        if (relayed !== null) return; // answered and relayed; no steward run for the click
      } catch {
        return; // the failure was already told to the user; the question stays open
      }
      // The race path (close() lost to a concurrent answer): fall through to the plain click
      // flow below — the question is answered, the run notes it.
    }

    this.deps.ledger.questions.close(question.qid, candidate?.label ?? option ?? "新开一件事");

    if (candidate && chosenThread) {
      this.deps.ledger.threads.markRead(chosenThread.threadId); // a click is both read and a reply (§6.5)
      this.deps.ledger.timeline.add(chosenThread.threadId, "note", `用户在提问卡片上选择了它（${question.text.slice(0, 80)}）`, {
        qid: question.qid,
        eventId: msgId,
      });
    }

    const cardRow = this.deps.ledger.outbound.rowForProviderMsg(cardMsgId);
    const rawCardRoleId = cardRow?.roleId ?? null;
    const cardRoleRow = rawCardRoleId ? this.deps.ledger.roles.get(rawCardRoleId) : null;
    const activeCardRoleId = cardRoleRow && cardRoleRow.status !== "archived" ? cardRoleRow.roleId : null;

    // ADR-0015 Stage 3: deterministic zero-LLM execution for validated deferred routing actions.
    let deferredFallbackReason: string | null = null;
    if (candidate && chosenThread && question.deferredActionJson) {
      const outcome = await this.tryExecuteDeferredRoutingAction({
        msgId,
        cardMsgId,
        question,
        chosenThread,
        cardRoleId: rawCardRoleId,
      });
      if (outcome.handled) return;
      deferredFallbackReason = outcome.fallbackReason;
    }

    const label = candidate?.label ?? option ?? "新开一件事";
    const answerText = cleanNote ? `${label}\n\n【页面批注】\n${cleanNote}` : label;
    // Review #48 finding 5: every model/user-authored fragment embedded in a system note is
    // marker-escaped (only input.text was before) — a question or option containing ⟦…⟧
    // must never smuggle a fake system wake into the input the model reads.
    const q = escapeMarkers(question.text.slice(0, 80));
    const picked = escapeMarkers(label);
    // Review #48 finding 4: an option click answers that Thread's question — route the run
    // there (question.threadId), symmetric with quote-replying the same card, which the
    // outbound row's threadId already routes. Candidate clicks route to the picked thread;
    // 「新开一件事」 stays unrouted.
    const routedThreadId = candidate ? (chosenThread?.threadId ?? null) : isNew ? null : question.threadId;
    const deferredNote = deferredFallbackReason
      ? `（注：预绑定的快捷动作未直执行：${escapeMarkers(deferredFallbackReason)}，已交由你继续处理。）`
      : "";
    const note = candidate
      ? chosenThread
        ? `（系统注：用户在提问卡片「${q}」上选择了「${picked}」——归属已定为 Thread「${escapeMarkers(chosenThread.title)}」（${chosenThread.threadId}），basis=user_reply_to，可直接接续派发。${deferredNote}）\n`
        : `（系统注：用户在提问卡片上选择的 Thread 已不存在，请如实告知并用 ask_user 重新确认。）\n`
      : isNew
        ? `（系统注：用户在提问卡片「${q}」上选择了「新开一件事」——请按之前的话语新建 Thread 继续处理。）\n`
        : question.threadId
          ? `（系统注：用户在提问卡片「${q}」上选择了「${picked}」——这是对你提问的回答，已确定归属该 Thread（${question.threadId}）。）\n`
          : `（系统注：用户在提问卡片「${q}」上选择了「${picked}」——这是对你提问的回答。）\n`;
    await this.deps.submitUserMessage({
      msgId: msgId,
      text: answerText,
      prefilledNote: note,
      routedThreadId,
      ...(!routedThreadId && activeCardRoleId ? { roleId: activeCardRoleId, surfaceScope: "role" as const } : {}),
    });
  }

  /** ADR-0015 Stage 3: attempt zero-LLM execution of a deferred routing action bound to an ask_user card. */
  private async tryExecuteDeferredRoutingAction(input: {
    msgId: string;
    cardMsgId: string;
    question: QuestionRow;
    chosenThread: { threadId: string; title: string; archived: boolean; archiving?: boolean; deleting?: boolean; pinnedRepoId?: string | null; ownerRoleId?: string | null };
    cardRoleId: string | null;
  }): Promise<{ handled: true } | { handled: false; fallbackReason: string }> {
    const { msgId, cardMsgId, question, chosenThread, cardRoleId } = input;
    if (typeof question.deferredExpiresAt !== "number" || question.deferredExpiresAt <= Date.now()) {
      return { handled: false, fallbackReason: "预绑定动作已超过 30 分钟有效期" };
    }
    if (chosenThread.archived || chosenThread.archiving || chosenThread.deleting) {
      return { handled: false, fallbackReason: "目标事项已归档或正在归档" };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(question.deferredActionJson!);
    } catch {
      return { handled: false, fallbackReason: "预绑定动作载荷无法解析" };
    }
    const parsed = parseDeferredRoutingAction(raw);
    if (!parsed.ok) {
      return { handled: false, fallbackReason: parsed.reason };
    }
    const provenance = this.deps.ownerMessageRef(msgId);
    if (provenance === null) {
      return { handled: false, fallbackReason: "无法验证本次点击来源" };
    }
    const cmdId = `defer:${question.qid}:${msgId}`;
    const action = parsed.action;

    if (action.kind === "start_worker") {
      if (cardRoleId && chosenThread.ownerRoleId && cardRoleId !== chosenThread.ownerRoleId) {
        return { handled: false, fallbackReason: "目标事项已归属其他岗位" };
      }
      const effectiveRoleId = cardRoleId ?? chosenThread.ownerRoleId ?? null;
      const effectiveRole = effectiveRoleId ? this.deps.ledger.roles.get(effectiveRoleId) : null;
      if (effectiveRoleId && (!effectiveRole || effectiveRole.status === "archived")) {
        return { handled: false, fallbackReason: "所属常驻岗位已归档或不存在" };
      }
      if (effectiveRole && effectiveRole.allowedToolPreset === "observer") {
        return { handled: false, fallbackReason: "observer 岗位禁止直接派发任务" };
      }
      if ((action.mode ?? "write") !== "readonly") {
        const depState = this.deps.ledger.deps.statusOf(chosenThread.threadId);
        if (depState.depStatus === "blocked") {
          return { handled: false, fallbackReason: "目标事项存在未满足的前置依赖（blocked_by_dependencies）" };
        }
      }
      const repoIds = this.deps.ledger.threads.repoIds(chosenThread.threadId);
      const latestWorker = this.deps.ledger.workers.listByThread(chosenThread.threadId).at(-1);
      const repoRef =
        action.repoRef ??
        chosenThread.pinnedRepoId ??
        (repoIds.length === 1 ? repoIds[0] : undefined) ??
        latestWorker?.repoId ??
        undefined;
      if (!repoRef) {
        return { handled: false, fallbackReason: "目标事项未绑定唯一仓库，无法确定 repoRef" };
      }
      let dispatchRepoRef = repoRef;
      if (effectiveRole) {
        const resolvedTarget = resolveStartWorkerRepoTarget(this.deps.ledger, effectiveRole, repoRef);
        if (!resolvedTarget.ok) {
          return { handled: false, fallbackReason: `仓库 ${repoRef} 超出岗位作用域或存在歧义（${resolvedTarget.code}）` };
        }
        dispatchRepoRef = resolvedTarget.dispatchRepoRef;
      }
      const outcome = await this.deps.dispatcher.startWorker({
        threadId: chosenThread.threadId,
        prompt: action.prompt,
        repoRef: dispatchRepoRef,
        ...(action.mode !== undefined ? { mode: action.mode } : {}),
        ...(action.agent !== undefined ? { agent: action.agent } : {}),
        ...(action.account !== undefined ? { account: action.account } : {}),
        ...(action.profile !== undefined ? { profile: action.profile } : {}),
        ...(action.freshReview !== undefined ? { freshReview: action.freshReview } : {}),
        ...(action.machineHint !== undefined ? { machineHint: action.machineHint } : {}),
        ...(action.skillSlugs !== undefined ? { skillSlugs: action.skillSlugs } : {}),
        ...(effectiveRole ? { ownerRoleId: effectiveRole.roleId, fromRoleSession: true } : {}),
        provenance,
        cmdId,
      });
      if (outcome.kind === "dispatched") {
        this.deps.ledger.ownerInputs.record("local", msgId, `选定「${chosenThread.title}」并直派发`, chosenThread.threadId);
        await this.deps.dispatcher.replyToCard(
          cardMsgId,
          `已归属到「${chosenThread.title}」并直接派发任务（${outcome.workerId} · ${outcome.agent} @ ${outcome.machineName}）。`,
          chosenThread.threadId,
        );
        return { handled: true };
      }
      if (outcome.kind === "asked_offline") {
        this.deps.ledger.ownerInputs.record("local", msgId, `选定「${chosenThread.title}」（目标机器离线）`, chosenThread.threadId);
        return { handled: true };
      }
      return { handled: false, fallbackReason: outcome.reason };
    }

    // action.kind === "send_to_worker"
    const liveWorkers = this.deps.ledger.workers
      .listByThread(chosenThread.threadId)
      .filter((w) => w.state === "starting" || w.state === "running" || w.state === "recovering" || w.state === "queued");
    if (liveWorkers.length !== 1) {
      return {
        handled: false,
        fallbackReason: liveWorkers.length === 0 ? "目标事项当前没有运行中的 worker" : `目标事项有 ${liveWorkers.length} 个运行中 worker，需进一步指定`,
      };
    }
    const targetWorker = liveWorkers[0]!;
    const sent = await this.deps.dispatcher.sendToWorker({
      workerId: targetWorker.workerId,
      text: action.text,
      intent: action.intent,
      provenance,
      cmdId,
    });
    if (sent.kind === "sent") {
      this.deps.ledger.ownerInputs.record("local", msgId, `选定「${chosenThread.title}」并转发给 ${targetWorker.workerId}`, chosenThread.threadId);
      await this.deps.dispatcher.replyToCard(
        cardMsgId,
        `已归属到「${chosenThread.title}」并将指令直接发给运行中的 ${targetWorker.workerId}（${sent.delivery}）。`,
        chosenThread.threadId,
      );
      return { handled: true };
    }
    return { handled: false, fallbackReason: sent.reason };
  }
}
