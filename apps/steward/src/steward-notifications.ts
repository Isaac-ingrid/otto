// Outbound notification rendering, local delivery, quiet merging, push queueing, and webhook fan-out.
import type { ServerKey } from "@isaac2ingrid/protocol";
import { isSupersededOutcome } from "./auto-handoff-policy.ts";
import { fanOutOutboundWebhooks, sanitizeCardForExternalWebhook, type OutboundWebhookStore } from "./channel/webhooks.ts";
import type { Ledger, LedgerSql, NotifyRow, OutboundDeliveryRow } from "./ledger.ts";
import { renderChangeReports } from "./notes.ts";
import type { PushService } from "./push.ts";
import {
  classifyOutboundTier,
  needsWebPush,
  isInQuietWindow,
  nextQuietWindowEndMs,
} from "./quiet-policy.ts";
import {
  type LocalMessage,
  type QuietSection,
  didBullets,
  failureCard,
  machineOfflineCard,
  machineOnlineCard,
  mergeQuietOutbound,
  mergedSendUuid,
  needsYouOf,
  noteDecisionCard,
  prConsentFor,
  prCreatedCard,
  prFailureNeedsYou,
  proposalApprovalCard,
  reportCardFor,
  sectionFromPayload,
  stallCard,
  toneOfReport,
  waitedStartCard,
  workerQuestionCard,
} from "./report-template.ts";
import {
  OUTBOUND_BATCH,
  OUTBOUND_CLAIM_MS,
  OWNER_ID,
  errorText,
  parseNotifyPayload,
  type EnqueueOutboundInput,
} from "./steward-types.ts";
import { linkTargetForRole, linkTargetForThread, type WebApp } from "./web.ts";

export interface StewardNotificationDeps {
  sql: LedgerSql;
  ledger: Ledger;
  tx?: <T>(fn: () => T) => T;
  now?: () => number;
  web: WebApp;
  push: PushService;
  outboundWebhooks: OutboundWebhookStore;
  serverKeys: () => Promise<ServerKey[]>;
  ownerOpenIdSync: () => string | null;
  enqueueOutbound: (input: EnqueueOutboundInput) => Promise<{ id: string }>;
  rearmNoticeDrain: () => void;
  rearmDeliveryAlarm: () => void;
  schedule: (delaySeconds: number, callback: string) => Promise<unknown>;
  agentModelDefault?: (deviceId: string, agent: string) => string | null;
  logChannel: (reason: string, detail: string) => void;
}

export class StewardNotificationService {
  private recordedWebhookDeliveriesForTest: Array<{ url: string; headers: Record<string, string>; body: string }> | null = null;

  constructor(private readonly deps: StewardNotificationDeps) {}

  setOutboundWebhookCaptureForTest(enabled: boolean): void {
    this.recordedWebhookDeliveriesForTest = enabled ? [] : null;
  }

  recordedOutboundWebhooksForTest(): Array<{ url: string; headers: Record<string, string>; body: string }> {
    return this.recordedWebhookDeliveriesForTest ? [...this.recordedWebhookDeliveriesForTest] : [];
  }

  async drainNotifyPass(): Promise<void> {
    for (const intent of this.deps.ledger.notifications.pending()) {
      try {
        const rendered = await this.renderNotification(intent);
        if (rendered === null) {
          // Its data is gone (thread archived / worker pruned), or the news evaporated (a
          // drop that healed inside the debounce window): remove the intent rather than
          // retry forever — and never count it as "the owner was told".
          this.deps.ledger.notifications.drop(intent.id);
          continue;
        }
        const question = intent.questionId !== null ? this.deps.ledger.questions.get(intent.questionId) : null;
        const questionTied = question !== null && question.status === "open";
        const thread = this.deps.ledger.threads.get(intent.threadId);
        // Issue #11 (spec §7.6): an ordinary done report is QUIET — it merges over the
        // 60-second window instead of buzzing the phone. Everything the reducer queues for
        // the user's attention (question-bound reports, stalls, failures) pushes at once,
        // and a done report on a Thread already waiting on the user pushes too. Issue #21:
        // a done report carrying the consent ask is waiting_you in card form — [同意]/[先不
        // 要] cannot ride a merged card (sections carry no buttons, and one merged message
        // settles N member rows' providerMsgIds, which would break the tap's §3.1 routing) —
        // so it pushes on its own, buttons intact.
        const isProposalConfirm = intent.kind === "proposal_confirm" && intent.questionId !== null;
        const quiet =
          intent.kind === "quota_hold" ||
          (intent.kind === "done_report" &&
            !questionTied &&
            thread?.state !== "waiting_you" &&
            rendered.holdsConsentAsk !== true);
        const activeRoleId =
          thread?.ownerRoleId && this.deps.ledger.roles.get(thread.ownerRoleId)?.status !== "archived"
            ? thread.ownerRoleId
            : null;
        await this.deps.enqueueOutbound({
          kind: "card",
          to: OWNER_ID,
          // Stable id (issue #21 / ADR-0008): done-card PR consent (`notify:report:<w>:<seq>`)
          // and cross-machine readonly proposal confirmation (`proposalapproval:<proposalId>`)
          // resolve through their bound outbound row id on callback.
          id: isProposalConfirm ? `proposalapproval:${intent.questionId}` : `notify:${intent.dedupeKey}`,
          threadId: intent.threadId,
          ...(activeRoleId ? { roleId: activeRoleId } : {}),
          questionId: isProposalConfirm
            ? intent.questionId
            : questionTied && question!.threadId !== null
              ? question!.qid
              : null,
          card: rendered.card,
          urgency: quiet ? "quiet" : "push",
          ...(quiet && rendered.section !== undefined ? { part: rendered.section } : {}),
        });
        this.deps.ledger.notifications.markSent(intent.id);
      } catch (err) {
        this.deps.logChannel("notify_drain_failed", `${intent.id} ${errorText(err)}`);
      }
    }
    this.deps.rearmNoticeDrain(); // a still-debounced intent needs its own wake
  }

  /** Deterministic core templates (steward.md §6.2 source 1): data in, card out, no LLM.
   *  Done reports also carry their merge section (issue #11) so a quiet window folds several
   *  threads into one card that keeps each one's three parts. */
  private async renderNotification(intent: NotifyRow): Promise<
    { card: unknown; section?: QuietSection; holdsConsentAsk?: boolean } | null
  > {
    const worker = intent.workerId ? this.deps.ledger.workers.get(intent.workerId) : null;
    const thread = this.deps.ledger.threads.get(intent.threadId);
    if (!worker || !thread) return null;
    // ADR-0016 Decision 5 / SF-1: drop stale hold/stall/failure cards once the source worker is superseded.
    if (
      isSupersededOutcome(worker.lastOutcome) &&
      (intent.kind === "quota_hold" || intent.kind === "stall_notice" || intent.kind === "failure_push")
    ) {
      return null;
    }
    const machine = this.deps.ledger.machines.get(worker.deviceId);
    const machineName = machine?.name ?? worker.deviceId;
    // Review note (c): only cards bound to an open REPORT-kind question teach the answer
    // path (that is the deterministic relay); failure/unreported replies go to the steward,
    // and a done report keeps the plain continuation footer (there is nothing to answer).
    const boundQuestion = intent.questionId !== null ? this.deps.ledger.questions.get(intent.questionId) : null;
    const asksQuestion = boundQuestion !== null && boundQuestion.kind === "report" && boundQuestion.status === "open" && boundQuestion.threadId !== null;
    const footer = asksQuestion
      ? `Thread「${thread.title}」 · ${worker.agent} @ ${machineName} · 引用回复这个卡片即可回答它`
      : `Thread「${thread.title}」 · ${worker.agent} @ ${machineName} · 引用回复可继续这个 Thread`;
    // steward.md §6.4: the timeline link is appended by the system — a fresh one-time link
    // per card, never by the (M2) LLM.
    const detailsUrl = await this.deps.web.linkUrl(linkTargetForThread(thread.threadId));

    if (intent.kind === "proposal_confirm") {
      if (!intent.questionId) return null;
      const proposal = this.deps.ledger.proposals.get(intent.questionId);
      if (
        !proposal ||
        proposal.status !== "pending_owner" ||
        proposal.expiresAt === null ||
        proposal.expiresAt <= Date.now() ||
        !proposal.targetDeviceId ||
        !proposal.targetRepoId ||
        !proposal.selectedAgent
      ) {
        return null;
      }
      const targetMachine = this.deps.ledger.machines.get(proposal.targetDeviceId);
      const targetRepo = this.deps.ledger.repos.get(proposal.targetRepoId, proposal.targetDeviceId);
      return {
        card: proposalApprovalCard({
          proposalId: proposal.id,
          threadTitle: thread.title,
          workerId: worker.workerId,
          sourceMachineName: machineName,
          targetMachineName: targetMachine?.name ?? proposal.targetDeviceId,
          targetRepoName: targetRepo?.name ?? proposal.targetRepoRef,
          targetRepoId: proposal.targetRepoId,
          selectedAgent: proposal.selectedAgent,
          reason: proposal.reason,
          prompt: proposal.prompt,
        }),
        holdsConsentAsk: true,
      };
    }

    // Machine status (issue #14, steward.md §5.3): only when in-flight work is affected,
    // debounced two minutes — and the drop only counts if the worker is still unreachable
    // when the window closes (a blip that healed produces no notice at all).
    if (intent.kind === "machine_offline") {
      if (!worker.unreachable) return null;
      return { card: machineOfflineCard(machineName, thread.title, footer) };
    }
    if (intent.kind === "machine_online") {
      // "X is back" only when the owner heard about THIS outage: the offline intent paired
      // to this transition (dedupeKey machine:<dev>:<T>:on:<worker> ← machine:<dev>:<T-1>:off:<worker>)
      // must have actually been sent. A sub-debounce blip's offline intent was dropped as
      // healed, so its recovery stays quiet too — and a later blip cannot ride an earlier
      // outage's notice (PR #51 review finding 7).
      const paired = /^machine:([^:]+):(\d+):on:(.+)$/.exec(intent.dedupeKey);
      const offlineKey = paired ? `machine:${paired[1]}:${Number(paired[2]) - 1}:off:${paired[3]}` : null;
      const announced =
        offlineKey === null
          ? 0
          : this.deps.sql<{ n: number }>`
              SELECT COUNT(*) AS n FROM sh_notify WHERE dedupeKey = ${offlineKey} AND sentAt IS NOT NULL
            `[0]!.n;
      if (announced === 0) return null;
      const outcome =
        worker.state === "running" || worker.state === "recovering"
          ? "已恢复运行"
          : worker.state === "starting" || worker.state === "queued"
            ? "仍在排队/启动中"
            : worker.state === "lost" || worker.state === "broken"
              ? "未恢复（见时间线）"
              : "已结束，结果已对账";
      return { card: machineOnlineCard(machineName, thread.title, outcome, footer) };
    }
    if (intent.kind === "waited_started") {
      return { card: waitedStartCard(machineName, thread.title, footer, detailsUrl ?? undefined) };
    }

    if (intent.kind === "done_report") {
      // The intent's own seq (its dedupeKey is `report:<workerId>:<seq>`), so the consent
      // gate binds to the report this card rendered — not to a newer one that arrived in
      // between (issue #21: the [同意] tap must key on exactly what the user saw).
      const seqMatch = /^report:([^:]+):(\d+)$/.exec(intent.dedupeKey);
      const report = seqMatch
        ? (this.deps.ledger.workers.reportsForWorker(seqMatch[1]!)?.find((r) => r.seq === Number(seqMatch[2])) ??
          this.deps.ledger.workers.reportsForWorker(worker.workerId).at(-1))
        : this.deps.ledger.workers.reportsForWorker(worker.workerId).at(-1);
      if (!report) return null;
      const needsYou = needsYouOf(report);
      // Issue #21 × #11: a consent-carrying done report asks the user ([同意]/[先不要]) — it
      // pushes as its own card (see drainNotifyPass) and never contributes a merge section
      // (sections carry no buttons). Ordinary completions keep #11's quiet merge.
      const consent = prConsentFor(report, worker);
      const rawManifest = report.artifactManifest ?? null;
      let htmlReportLine: string | null = null;
      if (rawManifest?.kind === "html_report") {
        if (rawManifest.sha256) {
          const warnParts: string[] = [];
          if (rawManifest.omitted.length > 0) warnParts.push(`丢弃 ${rawManifest.omitted.length} 项`);
          if (rawManifest.missing && rawManifest.missing.length > 0) warnParts.push(`缺失 ${rawManifest.missing.length} 项`);
          htmlReportLine = `可视化报告已就绪（${rawManifest.artifactId}，截图 ${rawManifest.relKeys.length} 张${warnParts.length ? `，注意：${warnParts.join("、")}` : ""}，可在工作台预览）`;
        } else {
          const firstReason =
            rawManifest.omitted[0]?.reason ?? rawManifest.missing?.[0] ?? rawManifest.rejectedReason ?? "upload_failed";
          htmlReportLine = `⚠️ 可视化报告未送达（${firstReason}），仅保留文字汇报`;
        }
      }
      // Review S6: place htmlReportLine inside `did` bullets BEFORE footer AND first in quiet-merge
      // `sectionDid` so MAX_DID_ITEMS truncation never drops the visual report notice.
      const direct = worker.cmdId?.startsWith("readonly:") && worker.mode === "readonly";
      const baseDid = direct ? [
        `执行者 / Agent · ${worker.agent} @ ${machineName} · 只读 / Read only`,
        report.git
          ? `Git · HEAD ${report.git.head ?? "?"} · dirty ${report.git.dirty} · ahead ${report.git.ahead}`
          : "Git · 未采集 / unavailable",
        "未独立验证 / Unverified · " + (report.leftovers?.join(", ") || "Agent conclusions & tests / 自述与测试"),
      ] : didBullets(report);
      const conclusion = direct ? "Agent 自述 / Assessment · " + report.summary : report.summary;
      const mergedDid = htmlReportLine ? [htmlReportLine, ...baseDid] : baseDid;
      const enrichedCard = reportCardFor({ ...report, summary: conclusion }, worker, machineName, thread.title, detailsUrl ?? undefined, mergedDid);
      return {
        card: enrichedCard,
        ...(consent
          ? { holdsConsentAsk: true }
          : {
              // The merge section (issue #11): the same three parts the single card renders,
              // kept per Thread when several done reports share one quiet window.
              section: {
                kind: "report",
                tone: toneOfReport(report.status),
                conclusion,
                did: mergedDid,
                ...(report.labels?.length ? { labels: report.labels } : {}),
                ...(needsYou !== undefined ? { needsYou } : {}),
                threadTitle: thread.title,
                ...(detailsUrl ? { detailsUrl } : {}),
              } satisfies QuietSection,
            }),
      };
    }

    // The consent gate's async answers (issue #21): the PR URL, or the classified failure —
    // both deterministic, both from the payload the reducer attached to the intent. Both are
    // the user's awaited answer to their own tap: push, never a merge section.
    if (intent.kind === "pr_created") {
      const payload = parseNotifyPayload(intent.payload);
      return {
        card: prCreatedCard({
          url: payload.url ?? "",
          branch: payload.branch ?? "",
          threadTitle: thread.title,
          footer,
          detailsUrl: detailsUrl ?? undefined,
        }),
      };
    }
    if (intent.kind === "pr_failed") {
      const payload = parseNotifyPayload(intent.payload);
      return {
        card: failureCard(
          "推送 / 创建 PR 失败",
          prFailureNeedsYou(String(payload.stage ?? ""), String(payload.message ?? "")),
          thread.title,
          footer,
          detailsUrl ?? undefined,
        ),
      };
    }

    // §5.3 (issue #10): a blocked/needs_decision question that nothing handled within the
    // window — the worker's question reaches the user verbatim, from data, with no LLM.
    // settle:transient never gets here (it queues no question and no intent); error/unreported
    // classes have their own failure_push rendering below.
    if (intent.kind === "attention_report" && intent.questionId !== null) {
      const question = this.deps.ledger.questions.get(intent.questionId);
      if (!question) return null;
      const qSeqMatch = /^q_(.+)_(\d+)$/.exec(question.qid);
      const report =
        (qSeqMatch ? this.deps.ledger.workers.reportBySeq(qSeqMatch[1]!, Number(qSeqMatch[2]!)) : null) ??
        this.deps.ledger.workers.reportsForWorker(worker.workerId).at(-1);
      const qPayload = this.deps.ledger.questions.payload(question.qid);
      const decisionButtons =
        qPayload && qPayload.options.length > 0
          ? qPayload.options.map((label, idx) => ({ label, action: `ask:${question.qid}:${idx}` }))
          : undefined;
      const hasHtmlDecision = Boolean(report?.artifactManifest?.kind === "html_decision" && report.artifactManifest.sha256);
      const questionDid = [
        ...(hasHtmlDecision ? ["工作台已附带交互式对比决策页，可打开工作台查看并批注后再确认"] : []),
        ...(report?.changes?.length ? didBullets(report) : []),
      ];
      return {
        card: workerQuestionCard({
          question: question.text,
          ...(report?.summary ? { summary: report.summary } : {}),
          ...(questionDid.length ? { did: questionDid } : {}),
          ...(report?.labels?.length ? { labels: report.labels } : {}),
          ...(decisionButtons ? { buttons: decisionButtons } : {}),
          threadTitle: thread.title,
          footer,
          detailsUrl: detailsUrl ?? undefined,
        }),
      };
    }

    // stall_notice (§8.4): attention, not failure — the run may still be a very long tool
    // call. The minutes are recomputed at render time (no event has arrived since the stall,
    // or the intent would have been for a different, newer stall).
    if (intent.kind === "stall_notice") {
      const minutes = Math.max(1, Math.round((Date.now() - (worker.lastEventAt ?? worker.createdAt)) / 60_000));
      return { card: stallCard(minutes, worker, machineName, thread.title, footer, detailsUrl ?? undefined) };
    }

    if (intent.kind === "quota_hold") {
      const payload = parseNotifyPayload(intent.payload);
      const scopeLabel = typeof payload.scopeLabel === "string" && payload.scopeLabel ? payload.scopeLabel : worker.agent;
      const resetIso = typeof payload.resetIso === "string" && payload.resetIso ? payload.resetIso : "稍后";
      const alternatives = Array.isArray(payload.alternatives)
        ? payload.alternatives.filter((x): x is string => typeof x === "string")
        : [];
      const altHint = alternatives.length > 0 ? `；也可直接回复切到同机未限流的 ${alternatives.join("、")} 继续` : "";
      return {
        card: failureCard(
          `${scopeLabel} 额度冷却挂起`,
          `当前窗口额度已用尽，原会话已保留，将于 ${resetIso} 到期后自动恢复${altHint}。`,
          thread.title,
          footer,
          detailsUrl ?? undefined,
        ),
      };
    }

    // failure_push: either the start never happened or the run ended in a failure class that
    // needs a human (steward.md §5.3); the matching open question carries the specifics.
    if (worker.lastOutcome?.startsWith("resume_failed:")) {
      return {
        card: failureCard(
          `接续原会话失败`,
          `${worker.lastOutcome.slice("resume_failed:".length)}。原会话未受影响，重新说一次要做什么即可。`,
          thread.title,
          footer,
          detailsUrl ?? undefined,
        ),
      };
    }
    const needsYou =
      boundQuestion?.status === "open" && boundQuestion.text.trim().length > 0
        ? boundQuestion.text
        : "查看 Thread 时间线了解详情。";
    if (worker.lastOutcome?.startsWith("start_failed:")) {
      return {
        card: failureCard(
          `派发失败：任务没有开始`,
          `${worker.lastOutcome.slice("start_failed:".length)}。重新说一次要做什么即可。`,
          thread.title,
          footer,
          detailsUrl ?? undefined,
        ),
      };
    }
    const savedModel =
      worker.lastOutcome === "error:auth"
        ? (this.deps.agentModelDefault?.(worker.deviceId, worker.agent) ?? null)
        : null;
    const canResetModel =
      savedModel !== null &&
      (!worker.requestedModel || worker.requestedModel === savedModel || worker.modelSource === "task-default");
    return {
      card: failureCard(
        worker.lastOutcome === "unreported" ? "运行结束但没有汇报" : "运行出错，需要你决定下一步",
        needsYou,
        thread.title,
        footer,
        detailsUrl ?? undefined,
        canResetModel ? [{ label: "切回该机器默认模型", action: "reset_agent_model", primary: true }] : undefined,
      ),
    };
  }

  async deliverNotesChanges(): Promise<void> {
    const owner = this.deps.ownerOpenIdSync();
    if (owner === null) return; // nobody to tell yet: rows stay pending for the first reply
    const batch = this.deps.ledger.notes.pendingMaintenance();
    if (batch.length === 0) return;
    // Finding 8: a suggestion whose note sank since the pass (an eviction at commit time,
    // an owner archive on another card) gets no card — the ask settles as gone instead of
    // asking the owner to keep something that no longer exists.
    const actionable: typeof batch = [];
    for (const item of batch) {
      if (item.op !== "suggest_demote" || item.noteId === null) continue;
      const note = this.deps.ledger.notes.get(item.noteId);
      if (note && note.status === "active" && note.layer === "resident") actionable.push(item);
      else this.deps.ledger.notes.abandonAsk(item.id, item.noteId);
    }
    const bookkeeping = batch.filter((p) => p.op !== "suggest_demote");
    if (bookkeeping.length > 0) {
      await this.deps.enqueueOutbound({
        id: `notechg:${bookkeeping[bookkeeping.length - 1]!.id}`,
        kind: "text",
        to: owner,
        urgency: "quiet",
        text: renderChangeReports(bookkeeping.map((p) => ({ op: p.op, noteId: p.noteId ?? "", text: p.text, reason: p.reason }))),
      });
    }
    for (const item of actionable) {
      await this.deps.enqueueOutbound({
        id: `noteask:${item.noteId}:${item.id}`,
        kind: "card",
        to: owner,
        card: noteDecisionCard({ noteId: item.noteId!, text: item.text }),
        urgency: "push",
      });
    }
    this.deps.ledger.notes.markPendingMaintenanceReported(batch[batch.length - 1]!.id);
  }

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private tx<T>(fn: () => T): T {
    return this.deps.tx ? this.deps.tx(fn) : fn();
  }

  async deliverOutboundPass(): Promise<void> {
    const now = this.nowMs();
    // Reclaim rows whose delivery pass died mid-send (claim expired): back to queued.
    this.deps.ledger.outbound.reclaimExpiredClaims(now);
    // Issue #11: due QUIET rows for one channel+receiver fold into a single merged message —
    // everything else (push) goes out on its own, in arrival order.
    const due = this.deps.ledger.outbound.dueRows(now, OUTBOUND_BATCH);
    const grouped = new Set<string>();
    for (const row of due) {
      if (grouped.has(row.id)) continue;
      if (row.urgency !== "quiet") {
        await this.deliverOneOutbound(row.id);
        continue;
      }
      const group = due.filter(
        (r) => r.urgency === "quiet" && r.channel === row.channel && r.receiveId === row.receiveId && !grouped.has(r.id),
      );
      for (const member of group) grouped.add(member.id);
      if (group.length === 1) await this.deliverOneOutbound(row.id);
      else await this.deliverMergedGroup(group.map((r) => r.id));
    }
    // ADR-0015: flush any quiet-hours-held rows whose window has now ended.
    await this.flushHeldQuietOutbound();
    this.deps.rearmDeliveryAlarm();
  }

  /** The merged settle (issue #11, ADR-0001): claim every sibling row, render ONE text message
   *  from their sections, and settle all rows against the same providerMsgId — so a quote
   *  reply marks every bound thread read while routing to the conversation (the steward
   *  decides which matter the reply belongs to). GET /api/messages groups on that shared id
   *  and re-renders the same merged text for the group. */
  private async deliverMergedGroup(ids: string[]): Promise<void> {
    const now = this.nowMs();
    const claimed: Array<{ row: OutboundDeliveryRow }> = [];
    for (const id of ids) {
      const row = this.deps.ledger.outbound.claimForDelivery(id, now, OUTBOUND_CLAIM_MS);
      if (row) claimed.push({ row });
    }
    if (claimed.length === 0) return;
    if (claimed.length === 1) return this.deliverClaimed(claimed[0]!.row); // siblings got stolen mid-claim

    const sections = claimed
      .map(({ row }) => sectionFromPayload(JSON.parse(row.payload) as { text?: string; card?: unknown; part?: QuietSection }))
      .filter((section): section is QuietSection => section !== null);
    if (sections.length === 0) {
      // Nothing mergeable (unreachable with today's producers, but merging must never emit
      // an empty message on their behalf): fail the rows loudly and permanently.
      for (const { row } of claimed) {
        this.deps.ledger.outbound.settleFailure(row.id, row.claim, row.attempts + 1, "no_mergeable_sections", null, now);
      }
      return;
    }
    mergeQuietOutbound(sections); // validates the budget path; the read side re-renders it
    const providerMsgId = mergedSendUuid(claimed.map(({ row }) => row.id));
    const policy = this.deps.ledger.quietPolicy.get();
    const inQuiet = isInQuietWindow(policy, now, (tz) => this.deps.logChannel("quiet_policy_invalid_tz", tz));
    const endMs = inQuiet ? nextQuietWindowEndMs(policy, now) : 0;
    for (const { row } of claimed) {
      this.deps.ledger.outbound.settleSent(row.id, row.claim, providerMsgId, now);
      const parsed = JSON.parse(row.payload) as { text?: string; card?: LocalMessage; private?: boolean };
      await this.dispatchExternalSideEffects(row, parsed, { policy, inQuiet, endMs });
    }
  }

  private async deliverOneOutbound(id: string): Promise<void> {
    // The claim: only a queued row (or one whose claim has expired) can be taken, so two
    // concurrent passes never both settle it.
    const row = this.deps.ledger.outbound.claimForDelivery(id, this.nowMs(), OUTBOUND_CLAIM_MS);
    if (!row) return; // another pass owns this row
    await this.deliverClaimed(row);
  }

  /** ADR-0001: "delivery" is local — the row IS the message (providerMsgId = row id), read
   *  back through GET /api/messages. Malformed payloads fail loudly instead of "sending". */
  private async deliverClaimed(row: OutboundDeliveryRow): Promise<void> {
    const now = this.nowMs();
    const parsed = JSON.parse(row.payload) as { text?: string; card?: LocalMessage; private?: boolean };
    this.deps.ledger.outbound.settleSent(row.id, row.claim, row.id, now);
    if (parsed.private === true) return;
    const policy = this.deps.ledger.quietPolicy.get();
    const inQuiet = isInQuietWindow(policy, now, (tz) => this.deps.logChannel("quiet_policy_invalid_tz", tz));
    const endMs = inQuiet ? nextQuietWindowEndMs(policy, now) : 0;
    await this.dispatchExternalSideEffects(row, parsed, { policy, inQuiet, endMs });
  }

  private async dispatchExternalSideEffects(
    row: OutboundDeliveryRow,
    parsed: { text?: string; card?: LocalMessage; private?: boolean },
    ctx: { policy: ReturnType<Ledger["quietPolicy"]["get"]>; inQuiet: boolean; endMs: number },
  ): Promise<void> {
    const tier = classifyOutboundTier(row, parsed);
    if (tier === "silent") return;
    if (!ctx.inQuiet) {
      await this.queuePushForOutbound(row);
      await this.fanOutOutboundWebhookForRow(row, parsed);
      return;
    }
    if (tier === "critical") {
      const holdPush = !ctx.policy.allowCriticalPush;
      const holdWebhook = !ctx.policy.allowCriticalWebhook;
      if (!holdPush) await this.queuePushForOutbound(row);
      if (!holdWebhook) await this.fanOutOutboundWebhookForRow(row, parsed);
      if (holdPush && holdWebhook) {
        this.deps.ledger.outbound.markHeld(row.id, "quiet_hours", ctx.endMs);
      } else if (holdPush) {
        this.deps.ledger.outbound.markHeld(row.id, "quiet_hours:push", ctx.endMs);
      } else if (holdWebhook) {
        this.deps.ledger.outbound.markHeld(row.id, "quiet_hours:webhook", ctx.endMs);
      }
      return;
    }
    // tier === "quiet" inside quiet hours: local message is already settled 'sent',
    // external push & webhook side-effects are held until quiet window end.
    this.deps.ledger.outbound.markHeld(row.id, "quiet_hours", ctx.endMs);
  }

  /** ADR-0015: flush held quiet-hours outbound rows when the window ends or policy is turned off. */
  async flushHeldQuietOutbound(opts?: { force?: boolean }): Promise<{ flushed: number; digested: number }> {
    const now = this.nowMs();
    const held = this.deps.ledger.outbound.listHeld(opts?.force ? undefined : now);
    if (held.length === 0) return { flushed: 0, digested: 0 };

    const policy = this.deps.ledger.quietPolicy.get();
    type PreparedHeld = {
      row: (typeof held)[number];
      parsed: { text?: string; card?: LocalMessage; part?: QuietSection; private?: boolean };
      tier: "critical" | "quiet";
    };
    const criticalItems: PreparedHeld[] = [];
    const quietItems: PreparedHeld[] = [];

    for (const row of held) {
      let parsed: { text?: string; card?: LocalMessage; part?: QuietSection; private?: boolean };
      try {
        parsed = JSON.parse(row.payload) as { text?: string; card?: LocalMessage; part?: QuietSection; private?: boolean };
      } catch {
        continue;
      }
      const tier = classifyOutboundTier(row, parsed);
      if (tier === "silent") continue;
      if (row.questionId !== null) {
        const q = this.deps.ledger.questions.get(row.questionId);
        if (q && q.status !== "open") continue;
      }
      if (tier === "quiet" && row.threadId) {
        const thread = this.deps.ledger.threads.get(row.threadId);
        if (thread && !thread.unread) continue; // owner already read overnight
      }
      if (tier === "critical") criticalItems.push({ row, parsed, tier });
      else quietItems.push({ row, parsed, tier });
    }

    const useDigest = quietItems.length >= 2 && policy.morningDigestEnabled;
    let pushEnqueued = false;

    // Atomically clear holdReason/heldUntil and enqueue durable push jobs in one transaction.
    this.tx(() => {
      this.deps.ledger.outbound.clearHold(held.map((r) => r.id));
      for (const item of criticalItems) {
        if (item.row.holdReason === "quiet_hours" || item.row.holdReason === "quiet_hours:push") {
          if (this.queuePushJobSync(item.row)) pushEnqueued = true;
        }
      }
      if (useDigest) {
        this.deps.ledger.quietPolicy.markDigestFlushed(now);
      } else {
        for (const item of quietItems) {
          if (this.queuePushJobSync(item.row)) pushEnqueued = true;
        }
      }
    });

    if (pushEnqueued) {
      await this.deps.schedule(1, "drainPush");
    }

    // External webhooks remain at-most-once outside the transaction.
    for (const item of criticalItems) {
      if (item.row.holdReason === "quiet_hours" || item.row.holdReason === "quiet_hours:webhook") {
        await this.fanOutOutboundWebhookForRow(item.row, item.parsed);
      }
    }
    if (useDigest) {
      await this.fanOutQuietDigestWebhooks(quietItems, now);
    } else {
      for (const item of quietItems) {
        await this.fanOutOutboundWebhookForRow(item.row, item.parsed);
      }
    }

    return {
      flushed: criticalItems.length + quietItems.length,
      digested: useDigest ? quietItems.length : 0,
    };
  }

  private async fanOutQuietDigestWebhooks(
    items: Array<{
      row: OutboundDeliveryRow;
      parsed: { text?: string; card?: LocalMessage; part?: QuietSection; private?: boolean };
    }>,
    nowMs: number,
  ): Promise<void> {
    // Fetch enabled hooks directly so each hook receives only items matching its roleFilter.
    const rawHooks = this.deps.sql<{
      id: string;
      kind: string;
      url: string;
      secretEnc: string | null;
      eventsJson: string;
      roleFilterJson: string | null;
      enabled: number;
      createdAt: number;
      updatedAt: number;
    }>`SELECT * FROM sh_outbound_webhook WHERE enabled = 1 ORDER BY createdAt ASC`;
    const candidateHooks = rawHooks.filter((hook) => {
      try {
        const ev = JSON.parse(hook.eventsJson) as unknown;
        if (Array.isArray(ev) && !ev.includes("*") && !ev.includes("quiet_digest")) return false;
      } catch {
        // tolerate legacy
      }
      return true;
    });
    if (candidateHooks.length === 0) return;

    const resolveEffectiveRoleId = (row: OutboundDeliveryRow): string | null => {
      const threadRow = row.threadId ? this.deps.ledger.threads.get(row.threadId) : null;
      const threadOwnerRole = threadRow?.ownerRoleId ? this.deps.ledger.roles.get(threadRow.ownerRoleId) : null;
      const activeThreadRoleId = threadOwnerRole && threadOwnerRole.status !== "archived" ? threadOwnerRole.roleId : null;
      return row.roleId ?? activeThreadRoleId ?? null;
    };

    const keys = await this.deps.serverKeys();
    const captureFetch = this.makeCaptureFetch();

    for (const hook of candidateHooks) {
      let allowedRoles: string[] | null = null;
      if (hook.roleFilterJson) {
        try {
          const rf = JSON.parse(hook.roleFilterJson) as unknown;
          if (!Array.isArray(rf)) continue;
          const cleaned = rf.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
          if (cleaned.length > 0) allowedRoles = cleaned;
        } catch {
          continue; // fail-closed
        }
      }
      const matched = items.filter(({ row }) => {
        if (!allowedRoles) return true;
        const rid = resolveEffectiveRoleId(row);
        return rid !== null && allowedRoles.includes(rid);
      });
      if (matched.length === 0) continue;

      const sections = matched
        .map(({ parsed }) => sectionFromPayload(parsed))
        .filter((s): s is QuietSection => s !== null);
      const mergedText =
        sections.length > 0
          ? `🌙 昨夜免打扰时段汇总（${matched.length} 条进展）\n\n${mergeQuietOutbound(sections).text}`
          : `🌙 昨夜免打扰时段汇总（${matched.length} 条进展）\n\n${matched
              .map(({ parsed }) => (parsed.card?.text ?? parsed.text ?? "").trim())
              .filter(Boolean)
              .slice(0, 8)
              .join("\n---\n")}`;
      const workspaceUrl = this.deps.web.appUrl("home");
      const externalCard = sanitizeCardForExternalWebhook({ text: mergedText }, workspaceUrl);
      await fanOutOutboundWebhooks({
        hooks: [hook as import("./channel/webhooks.ts").OutboundWebhookRow],
        event: {
          id: `quietdigest:${nowMs}:${hook.id}`,
          eventType: "quiet_digest",
          threadId: null,
          card: externalCard,
          workspaceUrl,
        },
        secretKeys: keys,
        onReseal: (id, sealed) => this.deps.outboundWebhooks.updateSealedSecret(id, sealed),
        ...(captureFetch ? { fetchImpl: captureFetch } : {}),
        onLog: (reason, detail) => this.deps.logChannel(reason, detail),
      });
    }
  }

  private makeCaptureFetch(): typeof fetch | undefined {
    const testCapture = this.recordedWebhookDeliveriesForTest;
    if (!testCapture) return undefined;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headersObj: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object") {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headersObj[k.toLowerCase()] = String(v);
        }
      }
      testCapture.push({
        url: String(input),
        headers: headersObj,
        body: String(init?.body ?? ""),
      });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
  }

  private async fanOutOutboundWebhookForRow(
    row: OutboundDeliveryRow,
    parsed: { text?: string; card?: LocalMessage; private?: boolean },
  ): Promise<void> {
    // Private messages carry owner-only credentials (pairing commands, login links) and must never leave local delivery.
    if (parsed.private === true) return;
    const eventType = row.id.startsWith("notify:report:")
      ? "worker_report"
      : row.id.startsWith("notify:quota_hold:")
        ? "quota_hold"
        : row.id.startsWith("prstuck:")
          ? "pr_watch_stuck"
          : row.id.startsWith("proposalapproval:")
            ? "proposal_approval"
            : row.id.startsWith("digest:")
              ? "digest"
              : row.kind === "card"
                ? "card"
                : "message";
    const threadRow = row.threadId ? this.deps.ledger.threads.get(row.threadId) : null;
    const threadOwnerRole = threadRow?.ownerRoleId ? this.deps.ledger.roles.get(threadRow.ownerRoleId) : null;
    const activeThreadRoleId = threadOwnerRole && threadOwnerRole.status !== "archived" ? threadOwnerRole.roleId : null;
    const effectiveRoleId = row.roleId ?? activeThreadRoleId ?? null;
    const hooks = this.deps.outboundWebhooks.listEnabledForEvent(eventType, effectiveRoleId);
    if (hooks.length === 0) return;
    const localCard: LocalMessage =
      row.kind === "card" && parsed.card && typeof parsed.card.text === "string"
        ? parsed.card
        : { text: typeof parsed.text === "string" ? parsed.text : "" };
    if (!localCard.text.trim()) return;

    const target = row.threadId
      ? linkTargetForThread(row.threadId)
      : effectiveRoleId
        ? linkTargetForRole(effectiveRoleId)
        : "home";
    // S2: external IM/webhook cards carry only a non-authenticated deep link (never an owner login token)
    // in BOTH top-level workspaceUrl AND the rendered card body/buttons.
    // ADR-0019: never leak flagged-share preview excerpts (`脱敏预览摘录：...`) to external IM webhooks;
    // the owner reviews the redacted preview inside the authenticated Workspace only.
    const workspaceUrl = this.deps.web.appUrl(target);
    const webhookSafeCard: LocalMessage = row.id.startsWith("shareflagged:")
      ? {
          ...localCard,
          text: localCard.text
            .split("\n")
            .filter((line) => !line.startsWith("脱敏预览摘录："))
            .join("\n"),
        }
      : localCard;
    const externalCard = sanitizeCardForExternalWebhook(webhookSafeCard, workspaceUrl);
    const threadTitle = threadRow?.title ?? undefined;
    const testCapture = this.recordedWebhookDeliveriesForTest;
    const captureFetch: typeof fetch | undefined = testCapture
      ? ((async (input: RequestInfo | URL, init?: RequestInit) => {
          const headersObj: Record<string, string> = {};
          if (init?.headers && typeof init.headers === "object") {
            for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
              headersObj[k.toLowerCase()] = String(v);
            }
          }
          testCapture.push({
            url: String(input),
            headers: headersObj,
            body: String(init?.body ?? ""),
          });
          return new Response("ok", { status: 200 });
        }) as typeof fetch)
      : undefined;
    const keys = await this.deps.serverKeys();
    await fanOutOutboundWebhooks({
      hooks,
      event: {
        id: row.id,
        eventType,
        threadId: row.threadId,
        ...(effectiveRoleId ? { roleId: effectiveRoleId } : {}),
        ...(threadTitle ? { threadTitle } : {}),
        card: externalCard,
        workspaceUrl,
      },
      secretKeys: keys,
      onReseal: (id, sealed) => this.deps.outboundWebhooks.updateSealedSecret(id, sealed),
      ...(captureFetch ? { fetchImpl: captureFetch } : {}),
      onLog: (reason, detail) => this.deps.logChannel(reason, detail),
    });
  }

  private queuePushJobSync(row: OutboundDeliveryRow): boolean {
    if (!this.deps.push.settings().available || !needsWebPush(row)) return false;
    this.deps.push.queue(row.id, "attention");
    return true;
  }

  private async queuePushForOutbound(row: OutboundDeliveryRow): Promise<void> {
    if (!this.queuePushJobSync(row)) return;
    await this.deps.schedule(1, "drainPush");
  }
}
