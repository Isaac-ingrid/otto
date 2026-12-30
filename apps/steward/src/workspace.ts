import { settledWriter } from "@isaac2ingrid/protocol";
// The workspace's read model (ADR-0001, spec §7.3): one JSON snapshot of everything the
// browser draws — the continuous conversation, Threads, machines, and the decisions waiting
// for the owner. Pure assembly over the ledger's views; nothing here writes, and nothing the
// ledger keeps private (run text, wake text, worker transcripts, command ids) is exposed.
import {
  type SurfaceScope,
  type ThreadDepStatus,
} from "@isaac2ingrid/protocol";
import type { AccountLoginChallengeView } from "./account-ops.ts";
import {
  buildMachineAccountGroups,
  normalizeSlotName,
  type AccountSlotMachineLike,
  type MachineAccountSlotView,
  type MachineAgentAccountGroupView,
} from "./account-slots.ts";
import { listInPlaceHandoffTargets } from "./in-place-handoff-targets.ts";
import type { BudgetState } from "./budget.ts";
import { buildControlPlaneSummary } from "./control-plane.ts";
import {
  collectWorkspaceDepReadySuggestions,
  createDepReadyMetaResolver,
  type DepReadyTargetView,
} from "./dep-ready-target.ts";
import { WORKSPACE_DECISION_WINDOW_MS } from "./ledger-types.ts";
import type { Ledger, ResidentRoleRow, ThreadDepRef, ThreadRow } from "./ledger.ts";
import { readProjectsControlPlane } from "./projects-api.ts";

/** Where a message entered the conversation. New rows are all `local` (ADR-0001: the owner
 *  API and the web workspace are two views of one local channel); `feishu`/`web` remain only
 *  on rows written by deployments that predate the merge. */
export type OwnerChannel = "local" | "feishu" | "web";

/** A message the owner typed in the workspace. `id` is the client's request id (idempotency key). */
export interface WorkspaceInput {
  id: string;
  text: string;
  /** Routes the message to this Thread (the owner picked it in the sidebar). */
  threadId?: string;
  /** The id of the card or message being answered (an outbound row id). */
  replyTo?: string;
  /** Optional Resident Role target (mutually exclusive with threadId). */
  roleId?: string;
}

/** A button the owner pressed on a card. `cardId` is the outbound row id of that card. */
export interface WorkspaceActionInput {
  id: string;
  cardId: string;
  action: string;
  /** Bound repository identity confirmed by the owner for `depready:start`. */
  repoId?: string;
  /** Whether the owner confirmed a pinned repository or explicitly picked from candidates. */
  targetMode?: "pinned" | "selected";
  /** Display-version token proving the client rendered the current target state. */
  targetToken?: string;
  /** Optional owner annotations attached from an ADR-0017 sandboxed `html_decision` frame (<= 2 KiB). */
  note?: string;
}

export class WorkspaceError extends Error {
  code: string;
  status: number;
  details?: Record<string, unknown>;

  constructor(
    code: string,
    status = 400,
    details?: Record<string, unknown>,
  ) {
    super(code);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** Resolves and validates `(threadId, roleId, replyTo)` routing across Home, Thread, and Role feeds. */
export function resolveMessageTarget(
  ledger: Ledger,
  input: { threadId?: string; roleId?: string; replyTo?: string; requireReplyTarget?: boolean },
): {
  thread: ThreadRow | null;
  role: ResidentRoleRow | null;
  quoted: Record<string, unknown> | null;
  surfaceScope: SurfaceScope;
} {
  if (input.threadId && input.roleId) {
    throw new WorkspaceError("bad_request", 400);
  }
  const thread = input.threadId ? ledger.threads.get(input.threadId) : null;
  if (input.threadId && !thread) {
    throw new WorkspaceError("thread_not_found", 404);
  }
  let role = input.roleId ? ledger.roles.get(input.roleId) : null;
  if (input.roleId) {
    if (!role) throw new WorkspaceError("role_not_found", 404);
    if (role.status === "archived") throw new WorkspaceError("role_archived", 409);
  }
  const quoted = input.replyTo ? ledger.outbound.row(input.replyTo) : null;
  if (input.replyTo && input.requireReplyTarget && !quoted) {
    throw new WorkspaceError("reply_target_not_found", 404);
  }
  const source = typeof quoted?.threadId === "string" ? ledger.threads.get(quoted.threadId) : null;
  if (thread?.deleting || source?.deleting) throw new WorkspaceError("thread_deleting", 409);
  if (source?.archived || source?.archiving) throw new WorkspaceError("thread_archived", 409);
  const rawQS = quoted ? String(quoted.surfaceScope ?? "both") : null;
  const quotedSurface: SurfaceScope | null =
    rawQS === "role" ? "role" : rawQS === "thread" ? "thread" : rawQS ? "both" : null;
  const quotedRoleId =
    quoted && typeof quoted.roleId === "string" && quoted.roleId.trim() ? quoted.roleId.trim() : null;

  if (quotedSurface === "role") {
    if (thread) throw new WorkspaceError("bad_request", 400);
    if (role && quotedRoleId && role.roleId !== quotedRoleId) {
      throw new WorkspaceError("bad_request", 400);
    }
    if (!role && quotedRoleId) {
      const inherited = ledger.roles.get(quotedRoleId);
      if (!inherited) throw new WorkspaceError("role_not_found", 404);
      if (inherited.status === "archived") throw new WorkspaceError("role_archived", 409);
      role = inherited;
    }
  } else if (role && quoted) {
    if (quotedSurface === "thread" || (typeof quoted.threadId === "string" && quoted.threadId.length > 0)) {
      throw new WorkspaceError("bad_request", 400);
    }
  }

  const surfaceScope: SurfaceScope = role
    ? "role"
    : thread && (quotedSurface === null || quotedSurface === "thread")
      ? "thread"
      : "both";

  return { thread, role, quoted, surfaceScope };
}

// ---- cards ----------------------------------------------------------------------------------------

export interface CardButton {
  label: string;
  /** Callback buttons carry an opaque action; link buttons carry a URL. */
  action?: string;
  url?: string;
  primary?: boolean;
}

/** What a card is about; the workspace labels and icons it by this, not by its (Chinese) title. */
export type CardKind = "question" | "consent" | "offline" | "offer" | "memory" | "report" | "update";

/** Only a card that holds a decision is drawn as a card; reports and updates are plain messages. */
const DECISION_KINDS: ReadonlySet<CardKind> = new Set(["question", "consent", "offline", "offer", "memory"]);

export interface CardView {
  tone: "success" | "attention" | "failure" | "info";
  title: string;
  body: string[];
  note: string | null;
  buttons: CardButton[];
}

const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
const str = (value: unknown): string => (typeof value === "string" ? value : "");

const TONES: Record<string, CardView["tone"]> = { green: "success", orange: "attention", red: "failure" };

/** The tone emoji report-template.ts prefixes its first line with. */
const TONE_EMOJI: Array<[string, CardView["tone"]]> = [
  ["✅", "success"],
  ["❓", "attention"],
  ["⚠️", "attention"],
  ["❌", "failure"],
  ["🧠", "attention"],
  ["💡", "info"],
];

/** The 详情 line is a one-time login into this very workspace — pointless inside it. */
const DETAIL_LINK_LINE = /^详情：\S*\/link\/wl1\.\S*[ \t]*$/gm;
export const workspaceText = (text: string): string => text.replace(DETAIL_LINK_LINE, "").replace(/\n{3,}/g, "\n\n").trim();

/** A flat LocalMessage ({text, buttons}) → the structured view: the optional leading
 *  【Thread】 prefix becomes the note, the tone emoji sets the tone, the rest of the first
 *  line is the title and everything after it is ONE markdown body — blank lines and
 *  indentation intact, so lists, code fences and paragraphs survive. */
function localMessageView(text: string, rawButtons: unknown): CardView {
  let rest = workspaceText(text);
  let note: string | null = null;
  const prefixed = /^【([^】]{1,120})】([\s\S]*)$/.exec(rest);
  if (prefixed) {
    note = prefixed[1]!;
    rest = prefixed[2]!;
  }
  let tone: CardView["tone"] = "info";
  for (const [emoji, mapped] of TONE_EMOJI) {
    if (rest.startsWith(emoji)) {
      tone = mapped;
      rest = rest.slice(emoji.length);
      break;
    }
  }
  const [first = "", ...lines] = rest.split("\n");
  const title = first.trim();
  const markdown = lines.join("\n").trim();
  const body = markdown === "" ? [] : [markdown];
  const buttons: CardButton[] = (Array.isArray(rawButtons) ? rawButtons : []).map(obj)
    .filter((b) => typeof b.label === "string" && b.label !== "")
    .map((b) => ({
      label: str(b.label),
      ...(typeof b.action === "string" && b.action !== "" ? { action: b.action } : {}),
      // Detail links are one-time logins into this very workspace — pointless inside it.
      ...(typeof b.url === "string" && /^https?:\/\//i.test(b.url) && !b.url.includes("/link/wl1.") ? { url: b.url } : {}),
      ...(b.primary === true ? { primary: true } : {}),
    }))
    // A button that does neither (its only url was a one-time login link, or it carried
    // nothing but a label) is decoration: drop it rather than render a dead control.
    .filter((b) => b.action !== undefined || b.url !== undefined);
  return { tone, title, body, note, buttons };
}

/** Hints that only make sense inside Feishu (quote-replying); the workspace has its own composer. */
const CHAT_ONLY_HINTS = [
  /(?: · )?引用回复可继续这个 Thread/g,
  /(?: · )?点按钮即可回答；也可以直接回复这张卡片。/g,
  /(?: · )?直接回复这张卡片即可回答。/g,
  /(?: · )?点「创建」后才会保存；随时可以让我暂停或取消。/g,
];
/** A status emoji the Feishu title or footer leads with; the card's tone already says it. */
const LEADING_EMOJI = /^(?:\p{Extended_Pictographic}\uFE0F?\s*)+/u;

/** Feishu interactive-card JSON → the compact shape the workspace draws. The card templates
 *  stay the single source of truth; no Feishu element tags reach the browser. */
export function cardView(card: unknown): CardView {
  const root = obj(card);
  // The local channel's cards are flat text + opaque buttons (ADR-0001's LocalMessage);
  // the structured view the workspace draws is derived from the templates' own markers —
  // the leading 【Thread】 prefix and tone emoji are written by report-template.ts, so this
  // mapping is deterministic, not a guess at natural language.
  if (typeof root.text === "string" && !root.header) return localMessageView(root.text, root.buttons);
  // Records from the workspace's own era keep their shape; the legacy parser below preserves
  // old decisions.
  if (root.type === "pip-card") return {
    tone: ["success", "attention", "failure", "info"].includes(str(root.tone)) ? root.tone as CardView["tone"] : "info",
    title: str(root.title), body: Array.isArray(root.body) ? root.body.filter((s): s is string => typeof s === "string") : [],
    note: typeof root.note === "string" ? root.note : null,
    buttons: (Array.isArray(root.buttons) ? root.buttons : []).map(obj).filter(b => typeof b.label === "string").map(b => ({
      label: str(b.label), ...(typeof b.action === "string" ? { action: b.action } : {}),
      ...(typeof b.url === "string" && /^https?:\/\//i.test(b.url) ? { url: b.url } : {}), ...(b.primary === true ? { primary: true } : {}),
    })),
  };
  const header = obj(root.header);
  const body: string[] = [];
  const buttons: CardButton[] = [];
  let note: string | null = null;
  for (const raw of Array.isArray(root.elements) ? root.elements : []) {
    const element = obj(raw);
    if (element.tag === "div") {
      const content = str(obj(element.text).content);
      if (content) body.push(content);
    } else if (element.tag === "action") {
      for (const rawButton of Array.isArray(element.actions) ? element.actions : []) {
        const button = obj(rawButton);
        const label = str(obj(button.text).content);
        const action = str(obj(button.value).action);
        const url = str(button.url);
        if (!label) continue;
        // Detail links are one-time logins into this very workspace — pointless inside it.
        if (url && (!/^https?:\/\//i.test(url) || url.includes("/link/wl1."))) continue;
        if (!action && !url) continue;
        buttons.push({ label, ...(action ? { action } : {}), ...(url ? { url } : {}), ...(button.type === "primary" ? { primary: true } : {}) });
      }
    } else if (element.tag === "note") {
      const text = (Array.isArray(element.elements) ? element.elements : []).map((part) => str(obj(part).content)).filter(Boolean).join(" ");
      note = CHAT_ONLY_HINTS.reduce((acc, pattern) => acc.replace(pattern, ""), text).replace(LEADING_EMOJI, "").replace(/\s*·\s*$/, "").trim() || null;
    }
  }
  // The tone is drawn by the card itself; the status emoji the Feishu title leads with would only repeat it.
  const title = str(obj(header.title).content).replace(LEADING_EMOJI, "");
  return { tone: TONES[str(header.template)] ?? "info", title, body, note, buttons };
}

export function cardKind(row: Pick<CardRow, "id" | "questionId">, view: CardView): CardKind {
  const { id } = row;
  if (id.startsWith("offer:") || id.startsWith("skilloffer:") || id.startsWith("depready:")) return "offer";
  if (id.startsWith("offline:") || id.startsWith("switch:")) return "offline";
  if (id.startsWith("noteask:") || id.startsWith("noteconfirm:")) return "memory";
  if (id.startsWith("proposalapproval:") || id.startsWith("roleurgent:")) return "consent";
  if (id.startsWith("gate:") || id.startsWith("race:") || id.startsWith("depstale:")) return "question";
  if (id.startsWith("notify:report:")) return view.buttons.some((button) => button.action === "pr_approve") ? "consent" : "report";
  if (row.questionId !== null || view.buttons.some((button) => /^ask(?:new)?:/.test(button.action ?? ""))) return "question";
  return "update";
}

/** A non-decision card read as the ordinary message it is: the template's own text, or, for
 *  records from before ADR-0001, the structured view's title and body. */
function messageText(card: unknown, view: CardView): string {
  const text = obj(card).text;
  return typeof text === "string" ? workspaceText(text) : [view.title, ...view.body].filter(Boolean).join("\n\n");
}

export interface ThreadWaitingItem {
  kind: "owner_question" | "owner_approval" | "dependency" | "pr_external" | "quota_cooldown" |
    "machine_offline" | "owner_takeover" | "quality_gate" | "race_pick";
  sourceRef: string;
  observedAt: number;
}

export interface ThreadWorkflowView {
  doneMeans: string | null;
  waitingOn: ThreadWaitingItem[];
  nextAction: string | null;
  workflowRevision: number;
}

// Use the same action qid as handleAskCardAction, including threadless routing cards.
// Only plain options with no worker relay or routing candidates are eligible for undo.
function decisionMeta(ledger: Ledger, ref: Pick<CardRow, "id" | "questionId">, view: CardView) {
  const qid = askId(view) ?? ref.questionId;
  const q = qid ? ledger.questions.get(qid) : null;
  const hasDeferredAction = q?.deferredActionJson != null;
  const options = q && !hasDeferredAction && !q.workerId && q.kind === "steward" && ref.id.startsWith("ask:")
    ? ledger.questions.payload(q.qid) : null;
  const readOnlyQuestion = !!options && !options.candidates.length && options.options.length > 0 &&
    view.buttons.every(b => !b.action || options.options.some((_, i) => b.action === `ask:${qid}:${i}`));
  return { hasDeferredAction, readOnlyQuestion };
}

function askId(view: CardView) {
  return view.buttons.map(b => /^ask(?:new)?:([^:]+)/.exec(b.action ?? "")?.[1]).find(Boolean);
}

interface CardRow {
  id: string;
  threadId: string | null;
  questionId: string | null;
  roleId?: string | null;
  payload: string;
  createdAt: number;
}

/** Whether a card still holds a decision for the owner. Each kind of card has its own
 *  source of truth; anything unrecognised is treated as closed, so a stale button is never
 *  offered. The same answer gates the action endpoint. */
export function cardOpen(ledger: Ledger, row: Pick<CardRow, "id" | "questionId">, view: CardView): boolean {
  const { id } = row;
  if (id.startsWith('prwatchapproval:')) {
    const qid = id.slice('prwatchapproval:'.length), q = ledger.questions.get(qid);
    return q?.status === 'open' && q.askedAt + 600000 > Date.now()
      && view.buttons.some(b => b.action === `prwatch:${qid}:confirm`);
  }
  if (id.startsWith("roleurgent:")) {
    const match = /^roleurgent:(sug_[^:]+):(\d+)$/.exec(id);
    const sug = match ? ledger.roleSuggestions.get(match[1]!) : null;
    return match !== null && sug !== null && sug.status === "pending" && String(sug.createdAt) === match[2];
  }
  if (id.startsWith("proposalapproval:")) {
    const proposalId = id.slice("proposalapproval:".length);
    const proposal = ledger.proposals.get(proposalId);
    return (
      proposal !== null &&
      proposal.status === "pending_owner" &&
      (proposal.expiresAt ?? 0) > Date.now() &&
      ledger.questions.get(proposalId)?.status === "open" &&
      view.buttons.some((b) => b.action === `proposal:${proposalId}:approve`)
    );
  }
  if (id.startsWith("gate:")) {
    const m = /^gate:([^:]+)(?::(\d+):)?/.exec(id);
    if (!m) return false;
    const workerId = m[1]!;
    const round = m[2] !== undefined ? Number(m[2]) : undefined;
    const worker = ledger.workers.get(workerId);
    return (
      worker !== null &&
      worker.gateStatus === "escalated" &&
      ledger.questions.get(`gate:${workerId}`)?.status === "open" &&
      (round === undefined || (worker.repairRound ?? 0) === round)
    );
  }
  if (id.startsWith("race:")) {
    const groupId = id.slice("race:".length);
    const group = ledger.parallelGroups.get(groupId);
    return group?.topology === "race" && group.status === "completed" &&
      group.winnerWorkerId === null && ledger.questions.get(id)?.status === "open";
  }
  if (id.startsWith("depready:")) {
    const m = /^depready:([^:]+):(dep_[^:]+)$/.exec(id);
    return m !== null && ledger.deps.isReadyCardOpen(m[1]!, m[2]!);
  }
  if (id.startsWith("depstale:")) {
    const m = /^depstale:([^:]+):(dep_[^:]+)$/.exec(id);
    return m !== null && ledger.deps.isStaleCardOpen(m[1]!, m[2]!);
  }
  if (id.startsWith("offer:")) return ledger.offers.get(id.slice("offer:".length))?.status === "offered";
  if (id.startsWith("skilloffer:")) {
    const offer = ledger.skillOffers.get(id.slice("skilloffer:".length));
    return offer !== null && (offer.status === "offered" || offer.status === "failed");
  }
  if (id.startsWith("offline:")) return ledger.offlineDispatches.get(id.slice("offline:".length))?.status === "offered";
  if (id.startsWith("switch:")) return ledger.offlineDispatches.get(id.slice("switch:".length))?.status === "switching";
  if (id.startsWith("noteask:")) {
    const ask = /^noteask:(n_[^:]+):(\d+)$/.exec(id);
    return ask !== null && ledger.notes.askOpen(ask[1]!, Number(ask[2]));
  }
  if (id.startsWith("noteconfirm:")) {
    const noteId = id.slice("noteconfirm:".length);
    const note = noteId ? ledger.notes.get(noteId) : null;
    return note !== null && note.status === "active" && !note.confirmed;
  }
  if (id.startsWith("notify:report:")) {
    const report = /^notify:report:([^:]+):(\d+)$/.exec(id);
    if (report === null || !view.buttons.some((button) => button.action === "pr_approve")) return false;
    const consent = ledger.prConsent.get(report[1]!, Number(report[2]));
    const branch = ledger.prConsent.branchState(report[1]!);
    // Undecided, or approved and failed (the owner may retry); declined or in flight is settled.
    return !branch.url && !branch.pending && (consent === null || consent.failure !== null);
  }
  const qid = askId(view) ?? row.questionId;
  return qid !== null && qid !== undefined && ledger.questions.get(qid)?.status === "open";
}

const parsePayload = (row: { payload: string }): { text?: string; card?: unknown; private?: boolean; sideAsk?: boolean } => {
  try {
    return obj(JSON.parse(row.payload)) as { text?: string; card?: unknown; private?: boolean; sideAsk?: boolean };
  } catch {
    return {};
  }
};

/** Include decisions such as PR consent and offline dispatch that have no open question row. */
export function hasThreadDecision(ledger: Ledger, threadId: string, now: number): boolean {
  const rows = ledger.evidenceSql<{ id: string; payload: string; questionId: string | null }>`
    SELECT id, payload, questionId FROM sh_outbound
    WHERE threadId = ${threadId} AND kind = 'card' AND createdAt > ${now - WORKSPACE_DECISION_WINDOW_MS}`;
  return rows.some(row => {
    const payload = parsePayload(row);
    if (payload.private || row.id.startsWith("skilloffer:")) return false;
    const card = cardView(payload.card);
    return cardKind(row, card) !== "memory" && cardOpen(ledger, row, card);
  });
}

// ---- the snapshot ---------------------------------------------------------------------------------

export interface WorkspaceDevice {
  deviceId: string;
  name: string;
  online: boolean;
  revoked: boolean;
}

export interface WorkspaceSkillOfferMeta {
  offerId: string;
  workerId: string;
  threadId: string;
  deviceId: string;
  repoId: string;
  repoName: string;
  target: string;
  offerKind: "create" | "update";
  slug: string;
  name: string;
  description: string;
  markdown: string;
  evidenceCount: number;
  evidenceSummary: string | null;
  baseSha256: string | null;
  projectApproved: boolean;
  status: string;
  savedPath: string | null;
  failureReason: string | null;
}

export interface WorkspaceHtmlDecisionOptionMeta {
  id: string;
  label: string;
  summary?: string;
  action: string;
}

export interface WorkspaceHtmlDecisionMeta {
  artifactId: string;
  options: WorkspaceHtmlDecisionOptionMeta[];
}

export interface WorkspaceMessage {
  id: string;
  role: "user" | "assistant";
  channel: OwnerChannel;
  at: number;
  threadId: string | null;
  roleId?: string | null;
  projectId?: string | null;
  projectSlug?: string | null;
  projectName?: string | null;
  surfaceScope?: "both" | "thread" | "role";
  sideAsk?: boolean;
  text?: string;
  card?: CardView & { kind: CardKind };
  questionId?: string;
  supersededBy?: string;
  hasDeferredAction?: boolean;
  readOnlyQuestion?: boolean;
  /** A card whose decision is still pending. */
  open?: boolean;
  /** Prefilled draft metadata for `skilloffer:<id>` cards so Web UI preview needs 0 extra LLM calls. */
  skillOffer?: WorkspaceSkillOfferMeta;
  /** Live target repository state for open `depready:<threadId>:<edgeId>` cards. */
  depReady?: DepReadyTargetView;
  /** ADR-0017 Decision 4: sandboxed HTML decision page metadata bound to a `needs_decision` report card. */
  htmlDecision?: WorkspaceHtmlDecisionMeta;
  /** Assistant delivery state; web rows are always `sent`. */
  status?: string;
}

const parseProgress = (raw: string | null): { phase?: string; tool?: string; target?: string } | null => {
  if (!raw) return null;
  try {
    const parsed = obj(JSON.parse(raw));
    const pick = (key: string): string | undefined => (typeof parsed[key] === "string" ? (parsed[key] as string) : undefined);
    const progress = { phase: pick("phase"), tool: pick("tool"), target: pick("target") };
    return progress.phase || progress.tool || progress.target ? progress : null;
  } catch {
    return null;
  }
};

function createSkillOfferMetaResolver(
  ledger: Ledger,
  repoName: ReadonlyMap<string, string>,
): (cardId: string) => WorkspaceSkillOfferMeta | undefined {
  return (cardId: string): WorkspaceSkillOfferMeta | undefined => {
    if (!cardId.startsWith("skilloffer:")) return undefined;
    const offer = ledger.skillOffers.get(cardId.slice("skilloffer:".length));
    if (!offer) return undefined;
    const ctx = ledger.repos.contextFor(offer.repoId, offer.deviceId);
    return {
      offerId: offer.id,
      workerId: offer.workerId,
      threadId: offer.threadId,
      deviceId: offer.deviceId,
      repoId: offer.repoId,
      repoName: repoName.get(offer.repoId) ?? offer.repoId,
      target: offer.target,
      offerKind: offer.offerKind,
      slug: offer.slug,
      name: offer.name,
      description: offer.description,
      markdown: offer.markdown,
      evidenceCount: offer.evidenceCount,
      evidenceSummary: offer.evidenceSummary,
      baseSha256: offer.baseSha256,
      projectApproved: ctx.projectApproved,
      status: offer.status,
      savedPath: offer.savedPath,
      failureReason: offer.failureReason,
    };
  };
}

interface ProjectAttribution {
  projectId: string;
  projectSlug: string;
  projectName: string;
}

function createProjectAttributionResolver(
  ledger: Ledger,
  projectsById?: ReadonlyMap<string, { projectId: string; slug: string; name: string }>,
): (threadId: string | null | undefined) => ProjectAttribution | null {
  const projMap =
    projectsById ??
    new Map(
      (typeof ledger.projects?.list === "function" ? ledger.projects.list({ includeArchived: true }) : []).map((p) => [
        p.projectId,
        p,
      ]),
    );
  const cache = new Map<string, ProjectAttribution | null>();
  return (threadId: string | null | undefined): ProjectAttribution | null => {
    if (!threadId || projMap.size === 0) return null;
    if (cache.has(threadId)) return cache.get(threadId)!;
    const th = ledger.threads.get(threadId);
    const proj = th?.projectId ? (projMap.get(th.projectId) ?? null) : null;
    const attr = proj
      ? { projectId: proj.projectId, projectSlug: proj.slug, projectName: proj.name }
      : null;
    cache.set(threadId, attr);
    return attr;
  };
}

function createHtmlDecisionMetaResolver(
  ledger: Ledger,
): (questionId: string | null | undefined) => WorkspaceHtmlDecisionMeta | undefined {
  const cache = new Map<string, WorkspaceHtmlDecisionMeta | null>();
  return (questionId: string | null | undefined): WorkspaceHtmlDecisionMeta | undefined => {
    if (!questionId) return undefined;
    if (cache.has(questionId)) return cache.get(questionId) ?? undefined;
    const match = /^q_(.+)_(\d+)$/.exec(questionId);
    if (!match) {
      cache.set(questionId, null);
      return undefined;
    }
    const report = ledger.workers.reportBySeq(match[1]!, Number(match[2]!));
    const manifest = report?.artifactManifest;
    if (
      !manifest ||
      manifest.kind !== "html_decision" ||
      !manifest.sha256 ||
      manifest.rejectedReason ||
      !manifest.decisionOptions ||
      manifest.decisionOptions.length < 2
    ) {
      cache.set(questionId, null);
      return undefined;
    }
    const meta: WorkspaceHtmlDecisionMeta = {
      artifactId: manifest.artifactId,
      options: manifest.decisionOptions.map((opt, index) => ({
        id: opt.id,
        label: opt.label,
        ...(opt.summary ? { summary: opt.summary } : {}),
        action: `ask:${questionId}:${index}`,
      })),
    };
    cache.set(questionId, meta);
    return meta;
  };
}

/** Snapshot inputs are both complete tails (the latest outbound rows and all recent
 * decisions). For a bounded page or anchor, look beyond its end in the ledger. */
function workspaceSupersessions(ledger: Ledger, rows: ReadonlyArray<Record<string, unknown>>, completeTail = false) {
  const candidates = rows.filter(row => row.kind === "card" && row.surfaceScope !== "role" &&
    row.threadId && typeof row.questionId === "string" && row.questionId.trim() &&
    /^(notify:settled|ask):/.test(String(row.id)) && !parsePayload({ payload: String(row.payload) }).private);
  const latest = new Map<string, { id: string; createdAt: number } | undefined>();
  const result = new Map<string, string>();
  const key = (row: Record<string, unknown>) => JSON.stringify([row.threadId, row.questionId]);
  // Each tail and each history slice is chronological, but their union need not be.
  const newer = (a: { id: string; createdAt: number }, b: Record<string, unknown>) =>
    a.createdAt > Number(b.createdAt) || (a.createdAt === b.createdAt && a.id > String(b.id));
  for (const row of candidates) {
    const group = key(row);
    if (!completeTail) {
      if (!latest.has(group)) latest.set(group, ledger.views.latestWorkspaceAsk(
        String(row.threadId), String(row.questionId), Number(row.createdAt)));
    } else if (String(row.id).startsWith("ask:")) {
      const prev = latest.get(group);
      if (!prev || !newer(prev, row)) latest.set(group, { id: String(row.id), createdAt: Number(row.createdAt) });
    }
  }
  for (const row of candidates) {
    const ask = latest.get(key(row));
    if (ask && newer(ask, row)) result.set(String(row.id), ask.id);
  }
  return result;
}

function formatWorkspaceMessages(
  ledger: Ledger,
  skillOfferMetaFor: (cardId: string) => WorkspaceSkillOfferMeta | undefined,
  inputs: ReadonlyArray<{
    id: string;
    text: string;
    threadId: string | null;
    roleId?: string | null;
    at: number;
    channel: string;
    surfaceScope?: "both" | "thread" | "role";
  }>,
  outbound: ReadonlyArray<Record<string, unknown>>,
  projectAttrFor: (threadId: string | null | undefined) => ProjectAttribution | null = createProjectAttributionResolver(ledger),
  isDeviceOnline?: (deviceId: string) => boolean,
  supersessions = workspaceSupersessions(ledger, outbound),
): WorkspaceMessage[] {
  const depReadyMetaFor = createDepReadyMetaResolver(ledger, isDeviceOnline);
  const htmlDecisionMetaFor = createHtmlDecisionMetaResolver(ledger);
  return [
    ...inputs.map((row) => {
      const projAttr = projectAttrFor(row.threadId);
      return {
        id: `user:${row.id}`,
        role: "user" as const,
        channel: (row.channel as OwnerChannel) ?? "local",
        at: row.at,
        threadId: row.threadId,
        ...(typeof row.roleId === "string" && row.roleId ? { roleId: row.roleId } : {}),
        ...projAttr,
        surfaceScope: (row.surfaceScope === "role" ? "role" : row.surfaceScope === "thread" ? "thread" : "both") as "both" | "thread" | "role",
        text: row.text,
      };
    }),
    ...outbound
      .filter((row) => !parsePayload({ payload: String(row.payload) }).private)
      .map((row): WorkspaceMessage => {
        const id = String(row.id);
        const payload = parsePayload({ payload: String(row.payload) });
        const surfaceScope = (row.surfaceScope === "role" ? "role" : row.surfaceScope === "thread" ? "thread" : "both") as "both" | "thread" | "role";
        const threadId = (row.threadId as string | null) ?? null;
        const projAttr = projectAttrFor(threadId);
        const base = {
          id,
          role: "assistant" as const,
          channel: (row.channel as OwnerChannel) ?? "local",
          at: Number(row.createdAt),
          threadId,
          ...(typeof row.roleId === "string" && row.roleId ? { roleId: row.roleId } : {}),
          ...projAttr,
          surfaceScope,
          ...(payload.sideAsk ? { sideAsk: true } : {}),
          status: String(row.status),
        };
        if (row.kind === "card") {
          const ref = { id, questionId: (row.questionId as string | null) ?? null };
          const card = cardView(payload.card);
          const kind = cardKind(ref, card);
          if (!DECISION_KINDS.has(kind)) return { ...base, text: messageText(payload.card, card) };
          const skillOffer = skillOfferMetaFor(id);
          const supersededBy = supersessions.get(id);
          const isOpen = !supersededBy && cardOpen(ledger, ref, card);
          const depReady = depReadyMetaFor(id, isOpen);
          const htmlDecision = htmlDecisionMetaFor(ref.questionId);
          return {
            ...base,
            card: { ...card, kind },
            ...(ref.questionId ? { questionId: ref.questionId } : {}),
            ...(supersededBy ? { supersededBy } : {}),
            open: isOpen,
            ...decisionMeta(ledger, ref, card),
            ...(skillOffer ? { skillOffer } : {}),
            ...(depReady ? { depReady } : {}),
            ...(htmlDecision ? { htmlDecision } : {}),
          };
        }
        return { ...base, text: payload.text ?? "" };
      }),
  ].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface WorkspaceMessagesPageResult {
  threadId: string | null;
  roleId?: string | null;
  mode: "focused" | "all";
  messages: WorkspaceMessage[];
  hasOlder: boolean;
  nextCursor: string | null;
}

export function workspaceMessagesPage(input: {
  ledger: Ledger;
  threadId?: string | null;
  roleId?: string | null;
  mode?: "focused" | "all";
  beforeAt?: number;
  beforeId?: string;
  limit?: number;
}): WorkspaceMessagesPageResult {
  const { ledger } = input;
  const page = ledger.views.messagesPage({
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.beforeAt !== undefined ? { beforeAt: input.beforeAt } : {}),
    ...(input.beforeId !== undefined ? { beforeId: input.beforeId } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
  const repoName = new Map(ledger.repos.list().map((repo) => [repo.repoId, repo.name]));
  const skillOfferMetaFor = createSkillOfferMetaResolver(ledger, repoName);
  const messages = formatWorkspaceMessages(ledger, skillOfferMetaFor, page.inputs, page.outbound);
  return {
    threadId: page.threadId,
    ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
    mode: page.mode,
    messages,
    hasOlder: page.hasOlder,
    nextCursor: page.nextCursor,
  };
}

export interface WorkspaceMessagesAroundResult {
  anchorId: string;
  threadId: string | null;
  messages: WorkspaceMessage[];
  hasOlder: boolean;
  hasNewer: boolean;
}

export function workspaceMessagesAround(input: {
  ledger: Ledger;
  messageId: string;
  threadId?: string | null;
  limit?: number;
}): WorkspaceMessagesAroundResult | null {
  const { ledger } = input;
  const slice = ledger.views.messagesAround({
    messageId: input.messageId,
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
  });
  if (!slice) return null;
  const repoName = new Map(ledger.repos.list().map((repo) => [repo.repoId, repo.name]));
  const skillOfferMetaFor = createSkillOfferMetaResolver(ledger, repoName);
  const messages = formatWorkspaceMessages(ledger, skillOfferMetaFor, slice.inputs, slice.outbound);
  if (!messages.some((m) => m.id === slice.anchorId)) return null;
  return {
    anchorId: slice.anchorId,
    threadId: slice.threadId,
    messages,
    hasOlder: slice.hasOlder,
    hasNewer: slice.hasNewer,
  };
}

export interface MachineAccountsResponse {
  deviceId: string;
  name: string;
  online: boolean;
  revoked: boolean;
  now: number;
  agents: MachineAgentAccountGroupView[];
  accounts: MachineAccountSlotView[];
}

const EMPTY_SLOT_COUNTS: ReadonlyMap<string, number> = new Map();
const EMPTY_COOLDOWN_KEYS: ReadonlySet<string> = new Set();

function indexActiveCooldowns(rows: ReadonlyArray<{ deviceId: string; scopeKey: string; limitedUntil: number }>) {
  const byDevice = new Map<string, Map<string, { limitedUntil: number }>>();
  const keysByDevice = new Map<string, Set<string>>();
  for (const row of rows) {
    let devMap = byDevice.get(row.deviceId);
    if (!devMap) {
      devMap = new Map();
      byDevice.set(row.deviceId, devMap);
    }
    devMap.set(row.scopeKey, { limitedUntil: row.limitedUntil });
    let devKeys = keysByDevice.get(row.deviceId);
    if (!devKeys) {
      devKeys = new Set();
      keysByDevice.set(row.deviceId, devKeys);
    }
    devKeys.add(row.scopeKey);
  }
  return { byDevice, keysByDevice };
}

function buildAccountGroupsFromPreloaded(
  ledger: Ledger,
  machine: AccountSlotMachineLike,
  now: number,
  slotCounts: { active: Map<string, Map<string, number>>; parked: Map<string, Map<string, number>> },
  cooldownsByDevice: Map<string, Map<string, { limitedUntil: number }>>,
): MachineAgentAccountGroupView[] {
  return buildMachineAccountGroups({
    machine,
    nowMs: now,
    activeSlotCounts: (d, a) => slotCounts.active.get(`${d}\0${a}`) ?? EMPTY_SLOT_COUNTS,
    parkedSlotCounts: (d, a) => slotCounts.parked.get(`${d}\0${a}`) ?? EMPTY_SLOT_COUNTS,
    scopeFor: (x) => ledger.cooldowns.scopeFor(x),
    activeCooldown: (d, sk) => cooldownsByDevice.get(d)?.get(sk) ?? null,
  });
}

export function readMachineAccountsView(
  ledger: Ledger,
  devices: WorkspaceDevice[],
  deviceId: string,
  now: number,
  isDeviceOnline?: (deviceId: string) => boolean,
): MachineAccountsResponse {
  const device = devices.find((d) => d.deviceId === deviceId);
  const machine = ledger.machines.get(deviceId);
  if (!device && !machine) {
    throw new WorkspaceError("not_found", 404);
  }
  const revoked = device?.revoked ?? false;
  const online =
    !revoked &&
    Boolean(machine?.online) &&
    (isDeviceOnline ? isDeviceOnline(deviceId) : true);
  let groups: MachineAgentAccountGroupView[] = [];
  if (!revoked && machine) {
    const slotCounts = ledger.machines.slotCountsByMachine(deviceId);
    const { byDevice: cooldownsByDevice } = indexActiveCooldowns(ledger.cooldowns.listActive(deviceId, now));
    groups = buildAccountGroupsFromPreloaded(ledger, machine, now, slotCounts, cooldownsByDevice);
  }
  return {
    deviceId,
    name: machine?.name ?? device?.name ?? deviceId,
    online,
    revoked,
    now,
    agents: groups,
    accounts: groups.flatMap((g) => g.slots),
  };
}

export function workspaceSnapshot(input: {
  ledger: Ledger;
  budget: BudgetState;
  devices: WorkspaceDevice[];
  now: number;
  includeArchived?: boolean;
  isDeviceOnline?: (deviceId: string) => boolean;
  getMachineDrainState?: (deviceId: string) => { pressure?:string; draining: boolean; drainingSince: number | null };
  canTakeOver?: (deviceId:string) => boolean;
  hasInPlaceHandoffCapability?: (deviceId: string) => boolean;
  accountLogins?: (deviceId: string) => AccountLoginChallengeView[];
}) {
  const { ledger, budget, devices, now } = input;
  const view = ledger.views.workspace({ includeArchived: input.includeArchived });
  const machineName = new Map(devices.map((device) => [device.deviceId, device.name]));
  const repoNamesByMachine = new Map<string, string[]>();
  const repoPoliciesByMachine = new Map<string, Array<{
    repoId: string;
    name: string;
    path: string;
    capabilityKind: "git" | "plain";
    defaultBranch: string | null;
    writeIsolation: "worktree" | "in-place";
    writeConcurrency: "parallel" | "serial";
    hasSetupHook: boolean;
    hasArchiveHook: boolean;
    hooksApproved: boolean;
    projectApproved: boolean;
  }>>();
  for (const repo of view.repos) {
    repoNamesByMachine.set(repo.deviceId, [...(repoNamesByMachine.get(repo.deviceId) ?? []), repo.name]);
    repoPoliciesByMachine.set(repo.deviceId, [
      ...(repoPoliciesByMachine.get(repo.deviceId) ?? []),
      {
        repoId: repo.repoId,
        name: repo.name,
        path: repo.path,
        capabilityKind: repo.capabilityKind,
        defaultBranch: repo.defaultBranch,
        writeIsolation: repo.writeIsolation,
        writeConcurrency: repo.writeConcurrency,
        hasSetupHook: repo.hasSetupHook,
        hasArchiveHook: repo.hasArchiveHook,
        hooksApproved: repo.approved,
        projectApproved: repo.projectApproved,
      },
    ]);
  }
  const repoName = new Map(view.repos.map((repo) => [repo.repoId, repo.name]));
  const ledgerMachines = new Map(view.machines.map((machine) => [machine.deviceId, machine]));
  const slotCounts = ledger.machines.slotCountsByMachine();
  const { byDevice: cooldownsByDevice, keysByDevice: cooldownKeysByDevice } = indexActiveCooldowns(
    ledger.cooldowns.listActive(undefined, now),
  );
  const autoHandoffPolicy = ledger.autoHandoffPolicy.get();
  const enabledProfiles = ledger.profiles.list({ enabledOnly: true });
  const projectSummaries =
    typeof ledger.projects?.list === "function"
      ? readProjectsControlPlane(ledger, undefined, now).projects
      : [];
  const projectById = new Map(projectSummaries.map((p) => [p.projectId, p]));
  const projectAttrFor = createProjectAttributionResolver(ledger, projectById);
  const skillOfferMetaFor = createSkillOfferMetaResolver(ledger, repoName);
  const supersessions = workspaceSupersessions(ledger, [...view.decisionCards, ...view.outbound], true);
  const messages = formatWorkspaceMessages(
    ledger,
    skillOfferMetaFor,
    view.inputs,
    view.outbound,
    projectAttrFor,
    input.isDeviceOnline,
    supersessions,
  );

  const threadMetaById = new Map<string, { title: string; state: string; archived: boolean }>();
  for (const t of view.threads) {
    threadMetaById.set(t.threadId, { title: t.title, state: t.state, archived: Boolean(t.archived) });
  }
  const resolvePeerMeta = (peerId: string) => {
    const cached = threadMetaById.get(peerId);
    if (cached) return cached;
    const row = ledger.threads.get(peerId);
    const meta = { title: row?.title ?? peerId, state: row?.state ?? "idle", archived: Boolean(row?.archived) };
    threadMetaById.set(peerId, meta);
    return meta;
  };
  const upstreamByThread = new Map<string, ThreadDepRef[]>();
  const downstreamByThread = new Map<string, ThreadDepRef[]>();
  const allDepEdges = typeof ledger.deps?.listAll === "function" ? ledger.deps.listAll() : [];
  const prObservers =
    typeof ledger.deps?.describePrObservers === "function"
      ? ledger.deps.describePrObservers(allDepEdges, now)
      : new Map();
  for (const edge of allDepEdges) {
    const upPeer = resolvePeerMeta(edge.dependsOnThreadId);
    const prObs = prObservers.get(edge.edgeId);
    const upRef: ThreadDepRef = {
      edgeId: edge.edgeId,
      threadId: edge.dependsOnThreadId,
      title: upPeer.title,
      state: upPeer.state,
      archived: upPeer.archived,
      satisfyOn: edge.satisfyOn,
      satisfyRef: edge.satisfyRef,
      status: edge.status,
      createdAt: edge.createdAt,
      createdBy: edge.createdBy,
      satisfiedAt: edge.satisfiedAt,
      satisfiedReason: edge.satisfiedReason,
      ...(prObs ? { prObserver: prObs } : {}),
    };
    const upList = upstreamByThread.get(edge.threadId);
    if (upList) upList.push(upRef);
    else upstreamByThread.set(edge.threadId, [upRef]);

    const downPeer = resolvePeerMeta(edge.threadId);
    const downRef: ThreadDepRef = {
      edgeId: edge.edgeId,
      threadId: edge.threadId,
      title: downPeer.title,
      state: downPeer.state,
      archived: downPeer.archived,
      satisfyOn: edge.satisfyOn,
      satisfyRef: edge.satisfyRef,
      status: edge.status,
      createdAt: edge.createdAt,
      createdBy: edge.createdBy,
      satisfiedAt: edge.satisfiedAt,
      satisfiedReason: edge.satisfiedReason,
      ...(prObs ? { prObserver: prObs } : {}),
    };
    const downList = downstreamByThread.get(edge.dependsOnThreadId);
    if (downList) downList.push(downRef);
    else downstreamByThread.set(edge.dependsOnThreadId, [downRef]);
  }

  const roleRows = ledger.roles.list({ includeArchived: true });
  const roleById = new Map(roleRows.map((r) => [r.roleId, r]));

  const depReadyMetaFor = createDepReadyMetaResolver(ledger, input.isDeviceOnline);
  const htmlDecisionMetaFor = createHtmlDecisionMetaResolver(ledger);
  const attention = (view.decisionCards as unknown as CardRow[])
    .filter(row => !supersessions.has(row.id))
    .map((row) => {
      const card = cardView(parsePayload(row).card);
      return { row, card };
    })
    .filter(({ row, card }) => !parsePayload(row).private && cardOpen(ledger, row, card))
    .map(({ row, card }) => {
      const skillOffer = skillOfferMetaFor(row.id);
      const depReady = depReadyMetaFor(row.id, true);
      const htmlDecision = htmlDecisionMetaFor(row.questionId);
      const roleId = typeof row.roleId === "string" && row.roleId.trim() ? row.roleId.trim() : null;
      const roleRow = roleId ? roleById.get(roleId) ?? null : null;
      const projAttr = projectAttrFor(row.threadId);
      return {
        id: row.id,
        kind: cardKind(row, card),
        ...decisionMeta(ledger, row, card),
        threadId: row.threadId,
        questionId: row.questionId,
        ...(roleId ? { roleId } : {}),
        ...(roleRow ? { roleSlug: roleRow.slug, roleName: roleRow.name } : {}),
        ...projAttr,
        at: Number(row.createdAt),
        ...(skillOffer ? { skillOffer } : {}),
        ...(depReady ? { depReady } : {}),
        ...(htmlDecision ? { htmlDecision } : {}),
        ...card,
      };
    });

  const facets = new Map((view.workflowFacets ?? []).map(f => [f.threadId, f]));
  const waits = new Map<string, ThreadWaitingItem[]>();
  function wait(threadId: string, kind: ThreadWaitingItem["kind"], sourceRef: string, observedAt: number) {
    const entries = waits.get(threadId) ?? [];
    if (!entries.some(e => e.kind === kind && e.sourceRef === sourceRef)) entries.push({ kind, sourceRef, observedAt });
    waits.set(threadId, entries);
  }
  const represented = new Set<string>();
  for (const item of attention) {
    if (!item.threadId || item.kind === "memory" || item.id.startsWith("skilloffer:")) continue;
    const qid = askId(item) ?? item.questionId;
    if (qid) represented.add(qid);
    if (item.id.startsWith("race:")) wait(item.threadId, "race_pick", item.id, item.at);
    else if (item.id.startsWith("gate:")) continue; // derived from the actual gate below
    else if (item.kind === "question" && !item.hasDeferredAction && !/^(prwatchapproval|depstale):/.test(item.id)) {
      wait(item.threadId, "owner_question", qid ?? item.id, item.at);
    } else wait(item.threadId, "owner_approval", item.id, item.at);
  }
  for (const q of view.openQuestions ?? []) {
    if (represented.has(q.qid) || q.qid.startsWith("gate:")) continue;
    if (q.qid.startsWith("q_pwa_") && q.askedAt + 600000 <= now) continue;
    if (q.qid.startsWith("prop_") && (ledger.proposals.get(q.qid)?.expiresAt ?? 0) <= now) continue;
    if (q.qid.startsWith("race:")) {
      const group = ledger.parallelGroups.get(q.qid.slice(5));
      if (group?.topology === "race" && group.status === "completed" && !group.winnerWorkerId) {
        wait(q.threadId, "race_pick", q.qid, q.askedAt);
      }
    } else wait(q.threadId, /^(q_pwa_|prop_)/.test(q.qid) ? "owner_approval" : "owner_question", q.qid, q.askedAt);
  }

  const rolePendingSuggestions = ledger.roleSuggestions.pendingCountsByRole();
  const depReadySuggestions = collectWorkspaceDepReadySuggestions(
    ledger,
    roleRows,
    rolePendingSuggestions,
    input.isDeviceOnline,
  );
  const allRoutes = ledger.inboundRoutes.list();
  const allRoutines = ledger.routines.list();
  const roleUsageToday = ledger.telemetry.roleUsageToday(now);
  const roleSugsCache = new Map<string, ReturnType<typeof ledger.roleSuggestions.list>>();
  const getRoleSuggestionsCached = (roleId: string) => {
    let cached = roleSugsCache.get(roleId);
    if (!cached) {
      cached = ledger.roleSuggestions.list(roleId);
      roleSugsCache.set(roleId, cached);
    }
    return cached;
  };
  const roleWorkerTokensToday = ledger.telemetry.roleWorkerTokensToday(now);
  const attentionRoleIds = new Set(attention.map((a) => a.roleId).filter((id): id is string => Boolean(id)));
  const runningAutoRoleSet = new Set(view.runningAutoRoleIds ?? []);

  return {
    now,
    busy: view.busy,
    busyScopes: view.busyScopes,
    runningAutoRoleIds: view.runningAutoRoleIds ?? [],
    archivedCount: view.archivedCount,
    archivedCountsByProject: view.archivedCountsByProject,
    intentWatches: ledger.intentWatches.list(),
    ownerFindings: ledger.roleSuggestions.ownerPending(),
    controlPlaneSummary: buildControlPlaneSummary(ledger, view.activePrWatches),
    projects: projectSummaries,
    roles: roleRows.map((r) => {
      const usageToday = roleUsageToday.get(r.roleId) ?? { costUsd: 0, tokens: 0 };
      return {
        roleId: r.roleId,
        slug: r.slug,
        name: r.name,
        status: r.status,
        soulText: r.soulText,
        playbookRevision:r.playbookRevision,
        playbook:ledger.playbook.list(r.roleId).filter(e => e.status==="active" || e.status==="proposed"),
        executions:ledger.playbook.executions(r.roleId).map(({executionId,playbookRevision,entriesJson,verificationJson}) =>
          ({executionId,playbookRevision,entries:JSON.parse(entriesJson).map((e:{entryId:string;revision:number})=>e.entryId+"@"+e.revision),
            verified:JSON.parse(verificationJson ?? "{}")})),
        scopeMode: r.scopeMode,
        scopedRepoIds: r.scopedRepoIds,
        allowedToolPreset: r.allowedToolPreset,
        workerProfileId: r.workerProfileId,
        dailyTokenCap: r.dailyTokenCap,
        autoFanout: r.autoFanout,
        maxConcurrentWorkers: r.maxConcurrentWorkers,
        sessionGeneration: r.sessionGeneration ?? 1,
        sessionRotatedAt: r.sessionRotatedAt ?? null,
        lastActiveAt: r.lastActiveAt,
        updatedAt: r.updatedAt,
        pendingSuggestions: rolePendingSuggestions.get(r.roleId) ?? 0,
        hasOpenAttention: attentionRoleIds.has(r.roleId),
        runningAuto: runningAutoRoleSet.has(r.roleId),
        routeCount: allRoutes.filter((rt) => rt.targetRoleId === r.roleId).length,
        routineCount: allRoutines.filter((rt) => rt.roleId === r.roleId && rt.status !== "cancelled").length,
        todayTokens: usageToday.tokens,
        todayCostUsd: usageToday.costUsd,
        todayWorkerTokens: roleWorkerTokensToday.get(r.roleId) ?? 0,
      };
    }),
    threads: view.threads.map((thread) => {
      const takeover = ledger.takeovers.summary(thread.threadId);
      const occupation = ledger.takeovers.current(thread.threadId);
      const frozen = Boolean(occupation);
      const ownerRole = thread.ownerRoleId ? roleById.get(thread.ownerRoleId) ?? null : null;
      const proj = thread.projectId ? (projectById.get(thread.projectId) ?? null) : null;
      const dependsOn = upstreamByThread.get(thread.threadId) ?? [];
      const blocking = dependsOn.filter((e) => e.status === "blocking");
      const depStatus: ThreadDepStatus =
        dependsOn.length === 0 ? "none" : blocking.length > 0 ? "blocked" : "ready";
      const dependents = downstreamByThread.get(thread.threadId) ?? [];
      const tid = thread.threadId;
      const facet = facets.get(tid);
      for (const edge of blocking) wait(tid, "dependency", edge.edgeId, edge.createdAt);
      for (const watch of thread.plans.prWatches) wait(tid, "pr_external", watch.id, watch.observedAt);
      if (occupation) wait(tid, "owner_takeover", occupation.takeoverId, occupation.updatedAt);
      for (const w of thread.workers) {
        if (w.lastOutcome?.startsWith("superseded:")) continue;
        const observed = w.lastEventAt ?? w.createdAt;
        const gate = w.gateStatus && !["none", "passed"].includes(w.gateStatus);
        if (gate) wait(tid, "quality_gate", w.workerId, observed);
        const limited = w.state === "idle" && w.lastOutcome === "error:rate_limited";
        if (limited) {
          const scope = ledger.cooldowns.scopeFor({ agent: w.agent, model: w.requestedModel,
            observedModelId: w.lastObservedModel?.id ?? w.launchObservedModel?.id, account: w.account });
          if (cooldownsByDevice.get(w.deviceId)?.has(scope.scopeKey)) wait(tid, "quota_cooldown", w.workerId, observed);
        }
        const machine = ledgerMachines.get(w.deviceId);
        if ((gate || limited || ["queued", "starting", "running", "recovering"].includes(w.state)) &&
            (w.unreachable || !machine?.online || input.isDeviceOnline?.(w.deviceId) === false)) {
          wait(tid, "machine_offline", w.deviceId, machine?.lastSeen ?? observed);
        }
      }
      const workflow: ThreadWorkflowView = {
        doneMeans: facet?.doneMeans ?? null, nextAction: facet?.nextAction ?? null,
        workflowRevision: facet?.workflowRevision ?? 0,
        waitingOn: (waits.get(tid) ?? []).sort((a, b) => a.observedAt - b.observedAt ||
          a.kind.localeCompare(b.kind) || a.sourceRef.localeCompare(b.sourceRef)),
      };
      return {
      id: thread.threadId,
      takeover, frozen, workflow,
      title: thread.title,
      goal: thread.goal,
      summary: thread.summary,
      state: thread.state,
      kind: thread.kind ?? "matter",
      pinnedRepoId: thread.pinnedRepoId ?? null,
      projectId: proj?.projectId ?? thread.projectId ?? null,
      projectSlug: proj?.slug ?? null,
      projectName: proj?.name ?? null,
      projectStatus: proj?.status ?? null,
      depStatus,
      blocking,
      dependsOn,
      dependents,
      ownerRoleId: thread.ownerRoleId ?? null,
      ownerRoleSlug: ownerRole?.slug ?? null,
      ownerRoleName: ownerRole?.name ?? null,
      externalRef: thread.externalRef ?? null,
      piSessionId: thread.piSessionId ?? null,
      sessionGeneration: thread.sessionGeneration ?? 1,
      sessionRotatedAt: thread.sessionRotatedAt ?? null,
      openFollowups: ledger.followups
        .listByThread(thread.threadId)
        .filter((f) => f.status === "open")
        .map((f) => ({
          followupId: f.followupId,
          dueAt: f.dueAt,
          reason: f.reason,
          createdBy: f.createdBy,
        })),
      unread: thread.unread,
      archived: thread.archived,
      archiving: Boolean(thread.archiving),
      deletion: thread.deleting ? ledger.evidenceSql<{jobId:string; requestId:string; revision:string; status:string}>`SELECT jobId,requestId,revision,status
        FROM sh_thread_deletion WHERE threadId=${thread.threadId}`[0] : undefined,
      createdAt: thread.createdAt,
      lastActivityAt: thread.lastActivityAt,
      machine: thread.lastMachine ? (machineName.get(thread.lastMachine) ?? thread.lastMachine) : null,
      repoIds:thread.repoIds,
      repos: thread.repoIds.map((repoId) => repoName.get(repoId) ?? repoId),
      workers: thread.workers.map((worker) => {
        const git = worker.report?.git ?? null;
        const isRateLimitedHold = worker.state === "idle" && worker.lastOutcome === "error:rate_limited";
        const cooldownHold = isRateLimitedHold
          ? (() => {
              const cdScope = ledger.cooldowns.scopeFor({
                agent: worker.agent,
                model: worker.requestedModel,
                observedModelId: worker.lastObservedModel?.id ?? worker.launchObservedModel?.id,
                account: worker.account,
              });
              const activeCd = cooldownsByDevice.get(worker.deviceId)?.get(cdScope.scopeKey) ?? null;
              const workerMachine = ledgerMachines.get(worker.deviceId);
              const machineOnline =
                Boolean(workerMachine?.online) &&
                (input.isDeviceOnline ? input.isDeviceOnline(worker.deviceId) : true);
              const machineDraining =
                machineOnline && Boolean(input.getMachineDrainState?.(worker.deviceId)?.draining);
              const alternateSlots =
                !thread.archived && !thread.archiving && machineOnline && !machineDraining
                  ? ledger.cooldowns.alternateSlotsFor(worker.deviceId, worker.agent, worker.account, now, {
                      machine: workerMachine ?? null,
                      activeKeys: cooldownKeysByDevice.get(worker.deviceId) ?? EMPTY_COOLDOWN_KEYS,
                      activeCounts: slotCounts.active.get(`${worker.deviceId}\0${worker.agent}`) ?? EMPTY_SLOT_COUNTS,
                    })
                  : [];
              return {
                scopeKey: cdScope.scopeKey,
                scopeLabel: cdScope.label,
                fromSlot: normalizeSlotName(worker.account),
                limitedUntil: activeCd?.limitedUntil ?? null,
                coolingRemainingMs: activeCd ? Math.max(0, activeCd.limitedUntil - now) : null,
                machineOnline,
                machineDraining,
                alternateSlots,
              };
            })()
          : null;
        const workerMachine = ledgerMachines.get(worker.deviceId);
        const workerMachineOnline =
          Boolean(workerMachine?.online) &&
          (input.isDeviceOnline ? input.isDeviceOnline(worker.deviceId) : true);
        const workerDrainInfo = workerMachineOnline ? input.getMachineDrainState?.(worker.deviceId) : null;
        const workerMachineDraining = Boolean(workerDrainInfo?.draining);
        const handoff = listInPlaceHandoffTargets({
          ledger,
          thread,
          worker,
          machine: workerMachine,
          machineOnline: workerMachineOnline && !workerMachineDraining,
          canCrossEngine: input.hasInPlaceHandoffCapability
            ? input.hasInPlaceHandoffCapability(worker.deviceId)
            : false,
          enabledProfiles,
          activeCooldownKeys: cooldownKeysByDevice.get(worker.deviceId) ?? EMPTY_COOLDOWN_KEYS,
          activeCooldownLookup: (devId, sk) => cooldownsByDevice.get(devId)?.get(sk) ?? null,
          activeSlotCountsByAgent: slotCounts.active,
          nowMs: now,
        });
        return {
          id: worker.workerId,
          groupId: worker.groupId ?? null,
          reportStatus: worker.report?.status ?? null,
          deviceId: worker.deviceId,
          agent: worker.agent,
          account: worker.account ?? null,
          lineageEngines: worker.lineageEngines,
          cooldownHold,
          handoff: frozen ? null : handoff,
          canTakeOver: !frozen && !thread.archived && !thread.archiving && !worker.groupId && !!worker.branch &&
            worker.repoId && repoPoliciesByMachine.get(worker.deviceId)?.some(r => r.repoId === worker.repoId && r.writeIsolation === "worktree") &&
            ["active","cleanup_blocked"].includes(worker.worktreeStatus ?? "") && settledWriter(worker) && workerMachineOnline && !workerMachineDraining &&
            input.canTakeOver?.(worker.deviceId) === true,
          machineDraining: workerMachineDraining,
          drainingSince: workerMachineDraining ? (workerDrainInfo?.drainingSince ?? null) : null,
          holdReason: workerMachineDraining && worker.state === "queued" ? "machine_draining" : null,
          requestedModel: worker.requestedModel ?? null,
          modelSource: worker.modelSource ?? 'agent-default',
          launchObservedModel: worker.launchObservedModel ?? null,
          lastObservedModel: worker.lastObservedModel ?? null,
          mode: worker.mode,
          profileId: worker.profileId ?? null,
          gateStatus: worker.gateStatus ?? 'none',
          repairRound: worker.repairRound ?? 0,
          recipe: worker.recipe ?? null,
          workerRelation: worker.workerRelation ?? 'relay',
          state: worker.state,
          worktreeStatus: worker.worktreeStatus ?? 'active',
          unreachable: worker.unreachable === true,
          machine: worker.machineName,
          branch: worker.branch,
          sessionId: worker.sessionId,
          outcome: worker.lastOutcome,
          progress: parseProgress(worker.lastProgress),
          contextPercent: worker.contextPercent,
          contextTokens: worker.contextTokens ?? null,
          contextWindow: worker.contextWindow ?? null,
          compactionCount: worker.compactionCount ?? 0,
          lastToolDurationMs: worker.lastToolDurationMs ?? null,
          lastEventAt: worker.lastEventAt,
          lastEventGap: worker.lastEventGap ?? null,
          createdAt: worker.createdAt,
          git: git
            ? {
                branch: git.branch,
                base: git.base,
                pointersTruncated: git.pointersTruncated ?? false,
                ahead: git.ahead,
                pushed: git.pushed,
                dirty: git.dirty,
                filesChanged: git.filesChanged,
                insertions: git.insertions,
                deletions: git.deletions,
                ...(git.changedFiles ? { changedFiles: git.changedFiles } : {}),
              }
            : null,
          pr: worker.consent ? { decision: worker.consent.decision, url: worker.consent.url, failure: worker.consent.failure } : null,
        };
      }),
      orchestration: thread.orchestration ?? { activeGates: 0, activeParallelGroups: 0, activeCommittees: 0 },
      fanouts: (() => {
        const workerMap = new Map(thread.workers.map((w) => [w.workerId, w]));
        const recentCommittees = ledger.committees.listByThread(thread.threadId).slice(-5).reverse();
        const groups = ledger.parallelGroups.listByThread(thread.threadId);
        // Never lose an older active group or outstanding race selection to the history cap.
        const recentGroups = groups.filter((g, index) => index >= groups.length - 5 ||
          ["running", "premerging", "awaiting_architect"].includes(g.status) ||
          workflow.waitingOn.some(w => w.sourceRef === `race:${g.groupId}`)).reverse();
        const visibleCommitteeIds = new Set(recentCommittees.map((c) => c.committeeId));
        const visibleGroupIds = new Set(recentGroups.map((g) => g.groupId));
        const diagList =
          visibleCommitteeIds.size === 0 && visibleGroupIds.size === 0
            ? []
            : ledger.artifacts.listByThread(thread.threadId, "diagnosis").filter((meta) => {
                const cid = typeof meta.metadata?.committeeId === "string" ? meta.metadata.committeeId : null;
                const gid = typeof meta.metadata?.groupId === "string" ? meta.metadata.groupId : null;
                return (cid !== null && visibleCommitteeIds.has(cid)) || (gid !== null && visibleGroupIds.has(gid));
              });
        const parsedDiag = diagList.map((meta) => {
          const full = ledger.artifacts.get(meta.artifactId);
          let findings: Array<{ title: string; severity: string; detail: string }> = [];
          if (full) {
            try {
              const p = JSON.parse(full.content) as { findings?: Array<{ title: string; severity: string; detail: string }> };
              if (Array.isArray(p?.findings)) findings = p.findings;
            } catch {
              // ignore
            }
          }
          return {
            artifactId: meta.artifactId,
            workerId: meta.workerId,
            committeeId: typeof meta.metadata?.committeeId === "string" ? meta.metadata.committeeId : null,
            groupId: typeof meta.metadata?.groupId === "string" ? meta.metadata.groupId : null,
            memberId: typeof meta.metadata?.memberId === "string" ? meta.metadata.memberId : (meta.workerId ?? "member"),
            findings: findings.map((f, idx) => ({
              index: idx,
              ref: `${meta.artifactId}#${idx}`,
              title: f.title,
              severity: f.severity,
              detail: f.detail,
            })),
          };
        });
        const activeOwnerRole = ownerRole && ownerRole.status !== "archived" ? ownerRole : null;
        const ownerSugs = activeOwnerRole ? getRoleSuggestionsCached(activeOwnerRole.roleId) : [];
        const committees = recentCommittees.map((cmt) => {
            const pendingPlan = ownerSugs.find(
              (s) => s.dedupeKey === `fanout-plan:${cmt.committeeId}` && s.status === "pending",
            );
            const cmtFindings = parsedDiag
              .filter((d) => d.committeeId === cmt.committeeId)
              .flatMap((d) =>
                d.findings.map((f) => ({
                  artifactId: d.artifactId,
                  memberId: d.memberId,
                  workerId: d.workerId,
                  ...f,
                })),
              );
            return {
              committeeId: cmt.committeeId,
              topic: cmt.topic,
              status: cmt.status,
              provenance: cmt.provenance,
              createdAt: cmt.createdAt,
              completedAt: cmt.completedAt,
              ...(cmt.phase ? {council:{...ledger.committees.council.matrix(cmt),phase:cmt.phase,
                phaseRevision:cmt.phaseRevision,rounds:cmt.preset?.rounds,manifest:cmt.manifest}} : {}),
              canDraftPlan: Boolean(cmt.status === "completed" && (!cmt.phase || cmt.phase === "completed")
                && !ledger.isThreadTakenOver(cmt.threadId) && activeOwnerRole && !pendingPlan),
              pendingPlanSuggestionId: pendingPlan?.suggestionId ?? null,
              pendingPlanRoleId: activeOwnerRole?.roleId ?? null,
              members: cmt.memberWorkerIds.map((wid, idx) => {
                const w = workerMap.get(wid);
                const meta = cmt.members.find((m) => m.workerId === wid);
                const repoId = meta?.repoId ?? w?.repoId ?? cmt.repoId;
                return {
                  memberId: meta?.memberId ?? `member-${idx + 1}`,
                  workerId: wid,
                  repoId,
                  repoName: repoId ? (repoName.get(repoId) ?? repoId) : null,
                  agent: w?.agent ?? meta?.agent ?? "pi",
                  account: w?.account ?? null,
                  machineName: w?.machineName ?? meta?.machineName ?? "unknown",
                  profileId: w?.profileId ?? meta?.profileId ?? null,
                  state: w?.state ?? "idle",
                  outcome: w?.lastOutcome ?? null,
                  skillRefs: meta?.skillRefs ?? [],
                  summary: w?.report?.summary ?? null,
                  answer: w?.report?.answer ? w.report.answer.slice(0, 1200) : null,
                };
              }),
              findings: cmtFindings,
            };
          });
        const parallelGroups = recentGroups.map((grp) => {
            const grpFindings = parsedDiag
              .filter((d) => d.groupId === grp.groupId)
              .flatMap((d) =>
                d.findings.map((f) => ({
                  artifactId: d.artifactId,
                  memberId: d.memberId,
                  workerId: d.workerId,
                  ...f,
                })),
              );
            const memberIds = [
              ...(grp.architectWorkerId ? [{ wid: grp.architectWorkerId, roleLabel: "architect" }] : []),
              ...grp.legWorkerIds.map((wid, idx) => ({ wid, roleLabel: `leg-${idx + 1}` })),
            ];
            return {
              groupId: grp.groupId,
              topology: grp.topology,
              repoRef: grp.repoRef,
              status: grp.status,
              winnerWorkerId: grp.winnerWorkerId,
              integration: grp.premergeResult ? {
                passed: grp.premergeResult.passed, summary: grp.premergeResult.summary,
                conflictFiles: grp.premergeResult.conflictFiles ?? [],
              } : null,
              createdAt: grp.createdAt,
              completedAt: grp.completedAt,
              members: memberIds.map(({ wid, roleLabel }) => {
                const w = workerMap.get(wid);
                const repoId = w?.repoId ?? null;
                return {
                  memberId: w?.legRole || roleLabel,
                  workerId: wid,
                  repoId,
                  repoName: repoId ? (repoName.get(repoId) ?? repoId) : grp.repoRef,
                  agent: w?.agent ?? "pi",
                  account: w?.account ?? null,
                  machineName: w?.machineName ?? "unknown",
                  profileId: w?.profileId ?? null,
                  state: w?.state ?? "idle",
                  gateStatus: w?.gateStatus ?? "none",
                  tests: w?.report?.tests ?? null,
                  gateResult: w?.report?.gateReceipt?.passed ?? null,
                  risks: w?.report?.leftovers?.slice(0, 5) ?? [],
                  branch: w?.branch ?? null,
                  summary: w?.report?.summary ?? null,
                  answer: w?.report?.answer ? w.report.answer.slice(0, 1200) : null,
                };
              }),
              findings: grpFindings,
            };
          });
        return { committees, parallelGroups };
      })(),
      plans: thread.plans,
      autoHandoffs: ledger.workers.listAutoHandoffsForThread(thread.threadId, 10),
      autoHandoffBudget: (() => {
        const used24h = ledger.workers.countAutoEngineHandoffs24h(thread.threadId, now);
        const limit24h = autoHandoffPolicy.maxEngineSwitchesPer24h;
        return { used24h, limit24h, remaining24h: Math.max(0, limit24h - used24h) };
      })(),
      artifacts: (thread.artifacts ?? []).map((a) => ({
        id: a.artifactId,
        workerId: a.workerId,
        kind: a.kind,
        summary: a.summary,
        byteLength: a.byteLength,
        createdAt: a.createdAt,
        ...(a.metadata ? { metadata: a.metadata } : {}),
      })),
      timeline: thread.timeline.map((entry) => {
        let skills: Array<{ slug: string; sha256: string }> | undefined;
        if (entry.refs) {
          try {
            const parsed = JSON.parse(entry.refs) as { skills?: unknown };
            if (Array.isArray(parsed.skills) && parsed.skills.length > 0) {
              skills = parsed.skills
                .filter(
                  (s): s is { slug: string; sha256: string } =>
                    Boolean(s && typeof s === "object" && typeof (s as { slug?: unknown }).slug === "string" && typeof (s as { sha256?: unknown }).sha256 === "string"),
                )
                .map((s) => ({ slug: s.slug, sha256: s.sha256 }));
            }
          } catch {
            // Ignore malformed refs JSON.
          }
        }
        return {
          id: entry.id,
          at: entry.ts,
          kind: entry.kind,
          text: entry.text,
          ...(skills && skills.length > 0 ? { skills } : {}),
        };
      }),
    };
    }),
    machines: devices.map((device) => {
      const machine = ledgerMachines.get(device.deviceId);
      const accountGroups =
        device.revoked || !machine
          ? []
          : buildAccountGroupsFromPreloaded(ledger, machine, now, slotCounts, cooldownsByDevice);
      const accountLogins = device.revoked ? [] : (input.accountLogins?.(device.deviceId) ?? []);
      const online =
        !device.revoked &&
        (machine?.online ?? false) &&
        (input.isDeviceOnline ? input.isDeviceOnline(device.deviceId) : true);
      const drainState = online ? input.getMachineDrainState?.(device.deviceId) : undefined;
      return {
        id: device.deviceId,
        name: machine?.name ?? device.name,
        online,
        pressure:drainState?.pressure ?? "unknown",
        draining: Boolean(online && drainState?.draining),
        drainingSince: online && drainState?.draining ? (drainState.drainingSince ?? null) : null,
        inPlaceHandoff: !device.revoked && Boolean(input.hasInPlaceHandoffCapability?.(device.deviceId)),
        revoked: device.revoked,
        lastSeen: machine?.lastSeen ?? null,
        agents: machine?.agents ?? [],
        readonlyAgents: machine?.agents.filter(a => machine.agentCapabilities?.[a]?.readonly === true) ?? [],
        accountGroups,
        accountLogins,
        slots: machine ? { running: machine.running, max: machine.maxWorkers } : null,
        repos: repoNamesByMachine.get(device.deviceId) ?? [],
        approvedProbes: device.revoked ? [] : ledger.machines.get(device.deviceId)?.approvedProbes ?? [],
        repoPolicies: repoPoliciesByMachine.get(device.deviceId) ?? [],
        lastDiagnostic: machine?.lastDiagnostic ?? null,
      };
    }),
    messages,
    threadFolds: (view.threadFolds ?? []).map((fold) => ({
      threadId: fold.threadId,
      count: Number(fold.count),
      lastAt: Number(fold.lastAt),
      ...projectAttrFor(fold.threadId),
    })),
    attention,
    depReadySuggestions,
    activity: view.activity.map((entry) => ({
      id: entry.id,
      threadId: entry.threadId,
      at: entry.ts,
      kind: entry.kind,
      text: entry.text,
      ...projectAttrFor(entry.threadId),
    })),
    continuationPolicy: ledger.continuation.policy(),
    autoHandoffPolicy,
    budget: {
      costUsd: budget.costUsd,
      tokens: budget.tokens,
      limitUsd: budget.budgetUsd,
      over: budget.over,
      day: budget.day,
      resetsAt: budget.resetsAt,
    },
  };
}
