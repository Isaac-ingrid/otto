// Notes: the memory module's knowledge half (issue #18, steward.md §2.3-§2.5, spec §10).
// Three layers — resident (always loaded, 2,400-char hard cap), project (per repo, 1,500),
// archive (superseded/demoted/evicted; never deleted, searched on demand) — written through
// a two-phase interface: propose() normalizes, dedupes, and surfaces similar entries plus
// eviction candidates; commit() is the only writer, enforcing caps and trust rules. Every
// change lands in sh_note_log; pending rows are relayed to the user with the next reply
// (drainPendingForReply) — the deterministic half of "silent memory is unacceptable"
// (spec §10.3), the announcement lines being the other half.
//
// Trust (spec §10.3, anti memory-poisoning): `user_said` may enter the resident layer;
// `connector` facts stay project-layer (live reports are the source of truth); and
// `worker_reported` / `inferred` entries stay unconfirmed in the project layer until the
// owner confirms — only then may they be promoted. The notes module enforces the layer
// rules deterministically; the evidence that the owner really confirmed (`user:<msgId>`)
// is verified one layer up, by the notes_commit / notes_confirm tools.
//
// Two review-driven boundaries live here (memory-trust review):
// - A confirmation (and a parked request) may only be SPENT on the identical claim
//   (`sameClaimText`). Trigram similarity is recall-only — it surfaces neighbours in `similar`
//   but never authorizes an inheritance, because "用户允许自动推送" and "用户不允许自动推送"
//   read as 0.64 alike.
// - `commit`'s two intents are separate and the caller's choice decides the outcome:
//   `supersedes` invalidates a fact (status 'superseded', a historical version), `evicts` only
//   makes room (content stays valid, status stays 'active'). Capacity never decides which of
//   the two a target becomes — it only decides whether the write fits at all.
//
// All SQL here is owned by this module (sh_note, sh_note_fts, sh_note_log); callers reach
// notes only through the ledger's `notes` handle, like every other sh_* table.
import { ulid } from "@isaac2ingrid/protocol";
import type { LedgerSql } from "./ledger.ts";

/** steward.md §2.3: resident-layer hard cap (characters of normalized text). */
export const RESIDENT_CAP = 2_400;
/** steward.md §2.3: project-layer cap, per repo. */
export const PROJECT_CAP_PER_REPO = 1_500;
/** ADR-0024 §5.6: role-layer cap, per resident role. */
export const ROLE_CAP_PER_ROLE = 1_500;
/** steward.md §2.5: retention score source weights — the lower, the earlier evicted. */
export const SOURCE_WEIGHT: Record<NoteSource, number> = {
  user_said: 1.0,
  connector: 0.9,
  worker_reported: 0.4,
  inferred: 0.3,
};
/** steward.md §2.5: project entries unused this long are demoted to the archive. */
export const PROJECT_DEMOTE_AFTER_MS = 60 * 86_400_000;
/** steward.md §2.5: resident entries unused this long get a demotion *suggestion*. */
export const RESIDENT_SUGGEST_AFTER_MS = 90 * 86_400_000;
/** The suggestion must not re-fire daily while it waits for the user: quiet after 30 days. */
const SUGGEST_QUIET_MS = 30 * 86_400_000;
/** Guard window against silent zombie resurrection of recently superseded/removed notes. */
export const RESURRECTION_GUARD_MS = 14 * 86_400_000;
/** Propose surfaces at most this many similar entries (steward.md §2.4: "the closest few"). */
const MAX_SIMILAR = 3;
/** Trigram-Jaccard floor for "similar" — below it the entries are just neighbors. */
const SIMILAR_MIN = 0.25;
/** The relay block stays readable: at most this many clauses, then a count line. */
const MAX_RELAY_ITEMS = 10;
const RELAY_MAX_CHARS = 600;
/** Retrieval bounds (memory-trust review: bounded retrieval) — one search may not flood the
 *  context however loose its query is. */
const SEARCH_MAX_ITEMS = 20;
const SEARCH_MAX_CHARS = 1_200;
/** Request-level budget for `context()`: the resident layer plus three repos' project layers. */
const CONTEXT_MAX_CHARS = RESIDENT_CAP + 3 * PROJECT_CAP_PER_REPO;
/** One maintenance pass delivers at most this many pending rows of its own (issue #19):
 *  one bookkeeping text plus at most this many cards — the rest stays pending for the next
 *  pass or the next reply, never dropped, never a burst (PR #53 review finding 7). */
const MAX_MAINTENANCE_BATCH = 20;

export type NoteLayer = "resident" | "project" | "role" | "archive";
export type ActiveNoteLayer = "resident" | "project" | "role";
export type NoteKind = "preference" | "convention" | "environment" | "fact";
export type NoteSource = "user_said" | "connector" | "worker_reported" | "inferred";
export type NoteStatus = "active" | "superseded" | "removed";

/** The sources that may not enter the resident layer unconfirmed (steward.md §2.3). */
export const LOW_TRUST_SOURCES: readonly NoteSource[] = ["worker_reported", "inferred"];

export const isNoteSource = (v: string): v is NoteSource =>
  v === "user_said" || v === "connector" || v === "worker_reported" || v === "inferred";
export const isNoteKind = (v: string): v is NoteKind =>
  v === "preference" || v === "convention" || v === "environment" || v === "fact";

export interface NoteDraft {
  text: string;
  kind: NoteKind;
  source: NoteSource;
  /** Target layer at write time; `archive` is reached only by the module's own moves. */
  layer: ActiveNoteLayer;
  /** Required for (and only meaningful at) the project layer. */
  scopeRepoId?: string;
  /** Required for (and only meaningful at) the role layer (ADR-0024). */
  scopeRoleId?: string;
  /** Where it came from: a `user:<msgId>` for user_said, a worker/report reference, … */
  evidence?: string | null;
  /** Set only when the owner has affirmed a low-trust entry (the tool layer verifies the ref). */
  confirmed?: boolean;
}

/** A read-time verdict that a note's own basis has been overturned (steward.md §2.7). It is
 *  COMPUTED, never stored: the note row does not change, it is not hidden, and a later failing
 *  run clears the mark again. What the mark buys is that the reader (model, owner, the
 *  answer_worker gate) is told, instead of silently re-using a dead conclusion. */
export interface StaleMark {
  /** The machine whose run history contradicts the note, when the note named one. */
  deviceId: string | null;
  /** The machine's display name, for the rendered remark. */
  machine: string | null;
  /** When the contradicting success landed (ms). */
  at: number;
  /** One sentence to append to the note wherever it is rendered. */
  text: string;
}

export interface NoteRow {
  noteId: string;
  layer: NoteLayer;
  /** Attached by the read paths (get/list/search/context/forRepos) — absent on rows with no
   *  mark, so a stored/compared row is untouched. */
  stale?: StaleMark | null;
  scopeRepoId: string | null;
  scopeRoleId?: string | null;
  kind: NoteKind;
  text: string;
  bytes: number;
  source: NoteSource;
  evidence: string | null;
  /** The owner's confirmation message (`user:<msgId>`), set by confirm() — the promoted
   *  row inherits this, so the audit trail does not depend on sh_note_log alone. */
  confirmedBy: string | null;
  confirmed: boolean;
  pinned: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  useCount: number;
  status: NoteStatus;
  supersededBy: string | null;
}

export type NoteOp =
  | "noted"
  | "superseded"
  | "evicted"
  | "demoted"
  | "suggest_demote"
  | "pinned"
  | "unpinned"
  | "removed"
  | "confirmed"
  // issue #19 (steward.md §2.4): a user request for room the module could not honour yet;
  // resolved at the next maintenance pass either way (made room / could not).
  | "room_needed"
  | "room_refused";

/** How a log row reaches the owner (issue #19): `reply` rides the next user reply;
 *  `maintenance` is the daily pass's own durable outbound (text or decision card). */
export type NoteDelivery = "reply" | "maintenance";

/** A pending log row with its bookkeeping columns (log id + delivery class). */
export interface PendingChange {
  id: number;
  op: NoteOp;
  noteId: string | null;
  text: string;
  reason: string | null;
  delivery: NoteDelivery;
}

/** A change the module proactively reports; the steward relays it to the user (§2.1). */
export interface ChangeReport {
  op: NoteOp;
  noteId: string;
  /** Snapshot of the note text at change time (survives later edits/removals). */
  text: string;
  reason: string | null;
  /** Set for superseded/evicted: the note that took this one's place. */
  supersededBy?: string | null;
}

/** Why commit (and propose) refuse a draft. */
export type CommitRejectionCode = "invalid" | "trust" | "over_limit" | "capacity";

export interface ProposeResult {
  /** Set when the draft itself cannot be committed (shape/trust refusal, or a single note
   *  over the layer cap — no eviction can ever make that fit). Surfaces as a tool error so
   *  the model learns the refusal at propose time, not at commit (review finding 5). */
  rejected?: { code: CommitRejectionCode; message: string };
  /** Exact (normalized) match among loaded layers: commit will only bump its useCount. */
  duplicate: NoteRow | null;
  /** Closest active entries — recall only; a genuinely same-meaning one is named in
   *  commit.supersedes (§2.4), never inherited from similarity. */
  similar: NoteRow[];
  /** Lowest-scored eviction candidates (pinned excluded), empty when the write fits. */
  needsEviction: NoteRow[];
}

export type CommitResult =
  | { ok: true; note: NoteRow; changes: ChangeReport[]; /** true when a duplicate absorbed the write */ bumped: boolean }
  | {
      ok: false;
      code: CommitRejectionCode;
      message: string;
      /** For code='capacity': the same list propose returned. */
      needsEviction: NoteRow[];
    };

/** What a write does to existing entries (steward.md §2.4). The two lists are deliberately
 *  separate: `supersedes` invalidates a fact (the old row becomes a historical version with
 *  `status='superseded'`), `evicts` only makes room (the old row stays valid content, archived
 *  with `status='active'`). Which one a target becomes follows the caller's choice, never the
 *  amount of capacity that happened to be free. */
interface EvidenceTime {
  /** Omitted by direct Owner APIs. Tool calls must supply a timestamp or null. */
  evidenceReceivedAt?: number | null;
}

export interface NoteScope extends EvidenceTime {
  roleId?: string | null;
  allowedRepoIds?: readonly string[];
}

export interface CommitIntent extends EvidenceTime {
  /** Facts this write makes obsolete. Cross-layer allowed (the promotion path supersedes a
   *  project note with its resident successor). */
  supersedes?: string[];
  /** Entries that stay true but must leave the active layer for capacity. Same placement only
   *  (same layer, same repo) — a cross-layer target is a supersession, not an eviction. */
  evicts?: string[];
  /** Direct owner actions in Web UI are already seen by the owner; mark log rows reported. */
  reported?: boolean;
  /** Direct Web UI checks surface 409 capacity_exceeded interactively without parking pressure. */
  noParkPressure?: boolean;
  /** Optional caller Role scope for cross-role / cross-repo / resident supersession guards. */
  actorRoleId?: string | null;
  /** Optional allowed repository ids when caller is a `selected_repos` Role. */
  allowedRepoIds?: readonly string[];
}

export interface NotePressureView {
  id: number;
  layer: ActiveNoteLayer;
  scopeRepoId: string | null;
  scopeRoleId?: string | null;
  text: string;
  chars: number;
  kind: NoteKind;
  evidence: string | null;
  supersedes: string[];
  evicts: string[];
}

export interface NotesUsageSummary {
  resident: { usedChars: number; capChars: number; activeCount: number; pinnedCount: number };
  projects: Array<{ scopeRepoId: string; usedChars: number; capChars: number; activeCount: number; pinnedCount: number }>;
  roles?: Array<{ scopeRoleId: string; usedChars: number; capChars: number; activeCount: number; pinnedCount: number }>;
  unconfirmedCount: number;
  pressure: NotePressureView[];
}

/** Resident notes + the project notes of the repos in play (§2.1 notes.context). */
export interface NotesContext {
  resident: NoteRow[];
  project: NoteRow[];
  /** Active project entries that did not fit the request-level budget (pinned first, then by
   *  retention score) — dropped from this assembly, never from the layer itself. */
  omitted: number;
}

export interface NotesDeps {
  sql: LedgerSql;
  /** Wraps multi-statement writes atomically when available (the ledger passes tx). */
  tx?: <T>(fn: () => T) => T;
  now?: () => number;
}

/** Whitespace-collapsed text — the module's canonical form for dedup and byte counts. */
export function normalizeNoteText(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/gu, " ");
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

const viewNote = (r: Record<string, unknown>): NoteRow => ({
  noteId: r.noteId as string,
  layer: r.layer as NoteLayer,
  scopeRepoId: (r.scope_repoId as string | null) ?? null,
  ...(r.scope_roleId ? { scopeRoleId: r.scope_roleId as string } : {}),
  kind: r.kind as NoteKind,
  text: r.text as string,
  bytes: r.bytes as number,
  source: r.source as NoteSource,
  evidence: (r.evidence as string | null) ?? null,

  confirmedBy: (r.confirmedBy as string | null) ?? null,
  confirmed: !!r.confirmed,
  pinned: !!r.pinned,
  createdAt: r.createdAt as number,
  lastUsedAt: (r.lastUsedAt as number | null) ?? null,
  useCount: r.useCount as number,
  status: r.status as NoteStatus,
  supersededBy: (r.supersededBy as string | null) ?? null,
});

// ---- similarity: character trigram Jaccard --------------------------------------------------------
// Works identically for CJK and Latin script (word-boundary tokenizers do not segment
// Chinese). Only the loaded layers are ranked — a set bounded by the caps themselves — so
// this scan is exact and cheap; the unbounded archive is what sh_note_fts exists for.

const trigramsOf = (text: string): Set<string> => {
  const lower = text.toLowerCase();
  const out = new Set<string>();
  for (let i = 0; i + 3 <= lower.length; i += 1) out.add(lower.slice(i, i + 3));
  return out;
};

export function noteSimilarity(a: string, b: string): number {
  const ta = trigramsOf(a);
  const tb = trigramsOf(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  return shared / (ta.size + tb.size - shared);
}

/** The strict "same claim" test: the normalized texts must be identical. Every decision that
 *  SPENDS something — a confirmation inherited by a promotion, a parked request cleared as
 *  satisfied — rests on this and never on similarity (memory-trust review). Trigram similarity
 *  is a recall ranker (`similarTo`) only: it must not authorize, because a negation keeps most
 *  of its characters ("用户允许自动推送" vs "用户不允许自动推送" ≈ 0.64). Rewording a confirmed
 *  claim therefore needs a fresh confirmation — fail closed. */
export function sameClaimText(a: string, b: string): boolean {
  return normalizeNoteText(a) === normalizeNoteText(b);
}

/**
 * Strips non-owner pasted/quoted blocks from an owner message before verifying `user_said`
 * verbatim excerpts: `<pasted_content>...</pasted_content>` (unclosed fails closed),
 * Markdown fenced code blocks (``` / ~~~, unclosed fails closed), and `>` blockquote lines.
 * Returns contiguous owner-typed segments so excerpts cannot match pasted text or stitch across it.
 */
export function extractOwnerTypedSegments(raw: string): string[] {
  // Mask HTML containers first. Preserve line boundaries and leave a hard break
  // even for an empty inline paste. Mismatched closes cannot pop another tag.
  const stack: string[] = [];
  const tags = /<(\/?)(pasted_content|blockquote)\b[^>]*(?:>|$)/giu;
  let masked = "";
  let offset = 0;
  for (const match of raw.matchAll(tags)) {
    const name = match[2]!.toLowerCase();
    if (!stack.length) {
      masked += raw.slice(offset, match.index);
      offset = match.index;
    }
    if (!match[1]) stack.push(name);
    else if (stack.at(-1) === name) stack.pop();
    const end = match.index + match[0].length;
    if (!stack.length) {
      masked += "\0" + raw.slice(offset, end).replace(/[^\n]/gu, "") + "\0";
      offset = end;
    }
  }
  if (!stack.length) masked += raw.slice(offset);

  const segments: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const text = current.join("\n").trim();
    if (text) segments.push(text);
    current = [];
  };
  let fence = "";
  let quoted = false;
  for (const line of masked.split(/\r?\n/u)) {
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/u.exec(line)?.[1];
      if (close?.startsWith(fence)) fence = "";
      continue;
    }
    if (/^\s*>/u.test(line)) quoted = true;
    if (quoted && line.trim()) {
      flush();
      continue;
    }
    quoted = false;
    fence = /^\s*(?:(?:[-+*]|\d+[.)])\s+)*(`{3,}|~{3,})/u.exec(line)?.[1] ?? "";
    if (fence) {
      flush();
      continue;
    }
    let start = 0;
    let ticks = "";
    for (const token of line.matchAll(/\0|`+/gu)) {
      if (!ticks) {
        current.push(line.slice(start, token.index));
        flush();
        if (token[0] !== "\0") ticks = token[0];
      } else if (token[0] === ticks) ticks = "";
      start = token.index + token[0].length;
    }
    if (!ticks) current.push(line.slice(start));
  }
  flush();
  return segments;
}

/** For a dedicated confirmation field, the entire value must be owner text.
 * Unlike note excerpts, no trusted substring can authorize a mixed payload. */
export function isOwnerConfirmationText(body: string): boolean {
  if (!body || body !== body.trim() || body.includes("\0") ||
      /<(?:suppliedMaterials|external_summary)\b|\[PEER_AGENT_HANDOFF\]|⟦/iu.test(body)) return false;
  const segments = extractOwnerTypedSegments(body);
  return segments.length === 1 && segments[0] === body;
}

/** Verifies `draftText` appears verbatim at a clause boundary inside an owner-typed segment. */
export function matchesOwnerVerbatimExcerpt(rawMessage: string, draftText: string): boolean {
  const quote = normalizeNoteText(draftText);
  if (!quote) return false;
  for (const rawSeg of extractOwnerTypedSegments(rawMessage)) {
    const seg = normalizeNoteText(rawSeg);
    let from = 0;
    while (from <= seg.length - quote.length) {
      const start = seg.indexOf(quote, from);
      if (start === -1) break;
      if (start === 0 || /[\s，,。.!！？?：:；;]/u.test(seg[start - 1]!)) {
        const prefix = seg.slice(0, start);
        if (!/(?:不|不要|请勿|勿|禁止|不得|不能|不许|严禁|\b(?:not|never|no|don['’]t|cannot|can['’]t))\s+$/iu.test(prefix)) return true;
      }
      from = start + 1;
    }
  }
  return false;
}

/** steward.md §2.5: recency × usage × source trust × confirmation. Lower evicted first. */
export function retentionScore(note: NoteRow, now: number): number {
  const ageMs = Math.max(0, now - (note.lastUsedAt ?? note.createdAt));
  const recency = 1 / (1 + ageMs / 86_400_000);
  return recency * (1 + Math.log(1 + note.useCount)) * SOURCE_WEIGHT[note.source] * (note.confirmed ? 1 : 0.5);
}

/** Renders the ChangeReports relayed with the user's next reply (spec §10.3). */
export function renderChangeReports(changes: readonly ChangeReport[]): string {
  if (changes.length === 0) return "";
  const clause = (c: ChangeReport): string => {
    const t = clip(c.text, 40);
    switch (c.op) {
      case "noted":
        return `记住了「${t}」`;
      case "confirmed":
        return `「${t}」已确认`;
      case "superseded":
        return `「${t}」已被新记录取代（存档）`;
      case "evicted":
        return `为腾空间我忘了「${t}」（已移入档案，可搜索找回）`;
      case "demoted":
        return `「${t}」长期未用，已移入档案（可搜索找回）`;
      case "suggest_demote":
        return `「${t}」已 90 天未用，建议归档`;
      case "pinned":
        return `「${t}」已置顶`;
      case "unpinned":
        return `「${t}」已取消置顶`;
      case "removed":
        return `「${t}」已删除`;
      // issue #19: the forgetting reports, in the spec's "to make room, I forgot …" voice.
      case "room_needed":
        return `「${t}」所在的层已满，明天整理时我会腾出空间把它记下`;
      case "room_refused":
        return `「${t}」没能记下（层已满且其余条目都已置顶）`;
    }
  };
  const shown = changes.slice(0, MAX_RELAY_ITEMS).map(clause);
  if (changes.length > MAX_RELAY_ITEMS) shown.push(`…另有 ${changes.length - MAX_RELAY_ITEMS} 条记忆变更`);
  const body = `（记账：${shown.join("；")}）`;
  return body.length <= RELAY_MAX_CHARS ? body : `${body.slice(0, RELAY_MAX_CHARS - 1)}…）`;
}

type DraftCheck =
  | { ok: true; text: string; scopeRepoId: string | null; scopeRoleId: string | null; confirmed: number }
  | { ok: false; code: "invalid" | "trust"; message: string };

export function createNotes(deps: NotesDeps) {
  const { sql } = deps;
  const now = deps.now ?? Date.now;
  const tx: <T>(fn: () => T) => T = deps.tx ?? (((fn: () => unknown) => fn()) as <T>(fn: () => T) => T);

  // ---- staleness: read-time evidence reversal (steward.md §2.7) ---------------------------------
  // The memory-trust review's remaining hole was time: a note that was TRUE when written
  // ("this machine cannot start pi") stays `project`/`active` forever, because nothing in the
  // module ever looks at the run history again. The fix is deliberately narrow:
  //   * only low-trust, `environment` claims (a worker's or an inference's report of how some
  //     place behaves) — the owner's own words are not second-guessed by a run outcome;
  //   * only when the SAME repo (and, when the evidence names a worker, the same machine) has
  //     a later successful run than the failure the note rests on — for a note with no
  //     resolvable evidence the signal is the repo's current state (its latest run there was a
  //     success), which also catches a note written AFTER the success to explain away old
  //     failures;
  //   * annotate only, never hide or delete (a mark is not a verdict on the text): the gate
  //     that refuses to SPEND the note is the answer_worker evidence gate, where „依据" is a
  //     real security boundary. `pinned` overrides the refusal (the owner's explicit keep);
  //     a later failure takes the mark away by itself.

  /** The worker a note's evidence points at, if it points at one: `worker:<id>`, `report:<id>`
   *  (the forms the tool layer hands out) or a bare worker id from an earlier row. */
  const evidenceWorkerId = (evidence: string | null): string | null => {
    if (!evidence) return null;
    const m = /^(?:worker:|report:)?(w_[A-Za-z0-9_-]+)$/.exec(evidence.trim());
    return m ? m[1]! : null;
  };

  interface DeviceRuns {
    deviceId: string;
    successAt: number | null;
    failureAt: number | null;
  }

  /** Per-machine run facts for one repo: when it last reported a clean success, and when it
   *  last ended any other way (`error:*`, `start_failed:*`, `reaped`, …). One query per repo,
   *  issued only when there is a candidate note — an unbroken run history never costs a read. */
  const repoRunFacts = (repoId: string): DeviceRuns[] =>
    sql<Record<string, unknown>>`
      SELECT deviceId,
        MAX(CASE WHEN lastOutcome = 'reported:done' THEN updatedAt END) AS successAt,
        MAX(CASE WHEN lastOutcome IS NOT NULL AND lastOutcome != 'reported:done' THEN updatedAt END) AS failureAt
      FROM sh_worker WHERE repoId = ${repoId} GROUP BY deviceId
    `.map((r) => ({
      deviceId: r.deviceId as string,
      successAt: (r.successAt as number | null) ?? null,
      failureAt: (r.failureAt as number | null) ?? null,
    }));

  const workerRunFact = (
    workerId: string,
  ): { deviceId: string; repoId: string | null; lastOutcome: string | null; updatedAt: number } | null => {
    const r = sql<Record<string, unknown>>`
      SELECT deviceId, repoId, lastOutcome, updatedAt FROM sh_worker WHERE workerId = ${workerId}
    `[0];
    if (!r) return null;
    return {
      deviceId: r.deviceId as string,
      repoId: (r.repoId as string | null) ?? null,
      lastOutcome: (r.lastOutcome as string | null) ?? null,
      updatedAt: r.updatedAt as number,
    };
  };

  /** The mark a set of rows implies, keyed by noteId. Only rows that can carry one are looked
   *  at, and each note costs at most one worker lookup plus one repo aggregate per repo. */
  const staleMarks = (rows: NoteRow[]): Map<string, StaleMark> => {
    const marks = new Map<string, StaleMark>();
    const candidates = rows.filter(
      (n) =>
        n.status === "active" &&
        n.kind === "environment" &&
        n.scopeRepoId !== null &&
        LOW_TRUST_SOURCES.includes(n.source),
    );
    if (candidates.length === 0) return marks;
    const repoFacts = new Map<string, DeviceRuns[]>();
    const machineNames = new Map<string, string | null>();
    const factsFor = (repoId: string): DeviceRuns[] => {
      const cached = repoFacts.get(repoId);
      if (cached) return cached;
      const facts = repoRunFacts(repoId);
      repoFacts.set(repoId, facts);
      return facts;
    };
    const nameOf = (deviceId: string): string | null => {
      if (!machineNames.has(deviceId)) {
        machineNames.set(
          deviceId,
          sql<{ name: string }>`SELECT name FROM sh_machine WHERE deviceId = ${deviceId}`[0]?.name ?? null,
        );
      }
      return machineNames.get(deviceId) ?? null;
    };
    const markFor = (deviceId: string, at: number): StaleMark => {
      const machine = nameOf(deviceId);
      return {
        deviceId,
        machine,
        at,
        text: `可能已过时：${machine ?? deviceId} 上该仓库最近一次运行是成功的（${new Date(at).toISOString()}），这条结论建立在更早的失败之上`,
      };
    };
    for (const note of candidates) {
      const repoId = note.scopeRepoId!;
      const namedWorker = evidenceWorkerId(note.evidence);
      if (namedWorker !== null) {
        const worker = workerRunFact(namedWorker);
        // Only a failure can be overturned by a success; a note resting on a successful run
        // has nothing to contradict it here.
        if (!worker || worker.lastOutcome === null || worker.lastOutcome === "reported:done") continue;
        const later = factsFor(worker.repoId ?? repoId).find(
          (d) => d.deviceId === worker.deviceId && d.successAt !== null && d.successAt > worker.updatedAt,
        );
        if (later?.successAt != null) marks.set(note.noteId, markFor(worker.deviceId, later.successAt));
        continue;
      }
      // No evidence to name a machine: the repo's current state is the only honest signal.
      // (That machine has a failure on record AND its latest run was a success → a claim that
      // the place is broken is overtaken, whenever it was written. A repo that has only ever
      // succeeded has nothing to overturn: a "how this place behaves" note there is not a
      // claim about a failure at all.)
      const overtaken = factsFor(repoId)
        .filter((d) => d.successAt !== null && d.failureAt !== null && d.successAt > d.failureAt)
        .sort((a, b) => (b.successAt ?? 0) - (a.successAt ?? 0))[0];
      if (overtaken?.successAt != null) marks.set(note.noteId, markFor(overtaken.deviceId, overtaken.successAt));
    }
    return marks;
  };

  /** Rows plus whatever marks their own basis implies — the mark field stays absent when there
   *  is nothing to say, so every caller that ignores it sees exactly the row it saw before. */
  const withStaleMarks = (rows: NoteRow[]): NoteRow[] => {
    const marks = staleMarks(rows);
    if (marks.size === 0) return rows;
    return rows.map((n) => (marks.has(n.noteId) ? { ...n, stale: marks.get(n.noteId)! } : n));
  };

  const noteById = (noteId: string): NoteRow | null => {
    const row = sql<Record<string, unknown>>`SELECT * FROM sh_note WHERE noteId = ${noteId}`.map(viewNote)[0] ?? null;
    return row === null ? null : withStaleMarks([row])[0]!;
  };

  const loadedNotes = (scope?: { roleId?: string | null; allowedRepoIds?: readonly string[] }): NoteRow[] => {
    const rows = scope?.roleId
      ? sql<Record<string, unknown>>`
          SELECT * FROM sh_note
          WHERE status = 'active'
            AND (layer IN ('resident', 'project') OR (layer = 'role' AND scope_roleId = ${scope.roleId}))
          ORDER BY createdAt, noteId
        `.map(viewNote)
      : sql<Record<string, unknown>>`
          SELECT * FROM sh_note WHERE status = 'active' AND layer IN ('resident', 'project')
          ORDER BY createdAt, noteId
        `.map(viewNote);
    if (scope?.allowedRepoIds !== undefined) {
      return rows.filter((n) => n.layer !== "project" || scope.allowedRepoIds!.includes(n.scopeRepoId ?? ""));
    }
    return rows;
  };

  const usageOf = (layer: ActiveNoteLayer, scopeId: string | null): number =>
    layer === "resident"
      ? sql<{ total: number }>`SELECT COALESCE(SUM(bytes), 0) AS total FROM sh_note WHERE layer = 'resident' AND status = 'active'`[0]!.total
      : layer === "role"
        ? sql<{ total: number }>`
            SELECT COALESCE(SUM(bytes), 0) AS total FROM sh_note
            WHERE layer = 'role' AND status = 'active' AND scope_roleId = ${scopeId}
          `[0]!.total
        : sql<{ total: number }>`
            SELECT COALESCE(SUM(bytes), 0) AS total FROM sh_note
            WHERE layer = 'project' AND status = 'active' AND scope_repoId = ${scopeId}
          `[0]!.total;

  const capFor = (layer: ActiveNoteLayer): number =>
    layer === "resident" ? RESIDENT_CAP : layer === "role" ? ROLE_CAP_PER_ROLE : PROJECT_CAP_PER_REPO;
  const layerLabel = (layer: ActiveNoteLayer) =>
    layer === "resident" ? "常驻层" : layer === "role" ? "角色层" : "项目层";

  const log = (
    op: NoteOp,
    note: NoteRow,
    reason: string | null,
    opts: { supersededBy?: string | null; delivery?: NoteDelivery; reported?: boolean } = {},
  ): ChangeReport => {
    sql`
      INSERT INTO sh_note_log (ts, op, noteId, text, reason, delivery, reportedAt)
      VALUES (${now()}, ${op}, ${note.noteId}, ${note.text}, ${reason}, ${opts.delivery ?? "reply"}, ${opts.reported === true ? now() : null})
    `;
    return { op, noteId: note.noteId, text: note.text, reason, ...(opts.supersededBy !== undefined ? { supersededBy: opts.supersededBy } : {}) };
  };

  const findExact = (text: string, layer: ActiveNoteLayer, scopeId: string | null): NoteRow | null =>
    layer === "resident"
      ? (sql<Record<string, unknown>>`
          SELECT * FROM sh_note WHERE status = 'active' AND layer = 'resident' AND text = ${text}
        `.map(viewNote)[0] ?? null)
      : layer === "role"
        ? (sql<Record<string, unknown>>`
            SELECT * FROM sh_note
            WHERE status = 'active' AND layer = 'role' AND scope_roleId = ${scopeId} AND text = ${text}
          `.map(viewNote)[0] ?? null)
        : (sql<Record<string, unknown>>`
            SELECT * FROM sh_note
            WHERE status = 'active' AND layer = 'project' AND scope_repoId = ${scopeId} AND text = ${text}
          `.map(viewNote)[0] ?? null);

  const findHistoricalExact = (text: string, layer: ActiveNoteLayer, scopeId: string | null) => {
    // Older removals only timestamped the log. Order by the actual tombstone
    // before limiting, since the same claim may have been restored repeatedly.
    const row = sql<Record<string, unknown>>`
      SELECT n.*, MAX(COALESCE(n.lastUsedAt, n.createdAt), COALESCE((
        SELECT MAX(l.ts) FROM sh_note_log l
        WHERE l.noteId = n.noteId AND l.op IN ('removed', 'superseded')
      ), 0)) AS tombstoneAt
      FROM sh_note n WHERE n.status IN ('superseded', 'removed') AND n.text = ${text}
        AND n.scope_repoId IS ${layer === "project" ? scopeId : null}
        AND n.scope_roleId IS ${layer === "role" ? scopeId : null}
      ORDER BY tombstoneAt DESC, n.rowid DESC LIMIT 1
    `[0];
    return row ? { ...viewNote(row), tombstoneAt: Number(row.tombstoneAt) } : null;
  };

  type Successor = { kind: "active"; note: NoteRow } | { kind: "none" } | { kind: "truncated" };
  const activeSuccessorOf = (historic: NoteRow): Successor => {
    let id = historic.supersededBy;
    const seen = new Set([historic.noteId]);
    while (id) {
      if (seen.has(id) || seen.size > 100) return { kind: "truncated" };
      seen.add(id);
      const next = noteById(id);
      if (!next) return { kind: "truncated" };
      if (next.status === "active") return { kind: "active", note: next };
      id = next.supersededBy;
    }
    return { kind: "none" };
  };

  const blockedResurrectionOf = (
    draft: NoteDraft,
    historic: ReturnType<typeof findHistoricalExact>,
    at: number,
    scope: NoteScope,
  ): { successor: NoteRow | null; message?: string } => {
    if (!historic) return { successor: null };
    const chain = activeSuccessorOf(historic);
    const successor = chain.kind === "active" &&
      (!chain.note.scopeRoleId || chain.note.scopeRoleId === scope.roleId) &&
      (chain.note.layer !== "role" || !!scope.roleId) &&
      (!chain.note.scopeRepoId || !scope.allowedRepoIds || scope.allowedRepoIds.includes(chain.note.scopeRepoId))
      ? chain.note : null;
    if (chain.kind === "none" && at - historic.tombstoneAt >= RESURRECTION_GUARD_MS) return { successor };
    if (draft.source === "user_said") {
      const ts = scope.evidenceReceivedAt;
      if (ts !== undefined && (ts === null || !(ts > historic.tombstoneAt))) {
        return { successor, message: "该记忆已删除或取代，请用户在此之后发出新的恢复指令。" };
      }
      return { successor };
    }
    if (draft.confirmed) return { successor };
    const message = successor
      ? `该记忆已被现行记忆「${clip(successor.text, 30)}」（${successor.noteId}）取代，未确认来源禁止自动复活旧事实；若确需恢复请由用户明确确认。`
      : "该记忆已删除或取代，未确认来源禁止自动复活；若确需恢复请由用户明确确认。";
    return { successor, message };
  };

  /** §2.5 score, ascending; pinned entries never participate in eviction. */
  const evictableSorted = (layer: ActiveNoteLayer, scopeId: string | null, at: number): NoteRow[] =>
    (layer === "resident"
      ? sql<Record<string, unknown>>`
          SELECT * FROM sh_note WHERE layer = 'resident' AND status = 'active' AND pinned = 0
        `
      : layer === "role"
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_note
            WHERE layer = 'role' AND status = 'active' AND pinned = 0 AND scope_roleId = ${scopeId}
          `
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_note
            WHERE layer = 'project' AND status = 'active' AND pinned = 0 AND scope_repoId = ${scopeId}
          `
    )
      .map(viewNote)
      .sort((a, b) => retentionScore(a, at) - retentionScore(b, at));

  /** Enough lowest-scored candidates to free `needed` characters (may fall short when
   *  everything left is pinned — commit then rejects, which is the honest answer). Ids in
   *  `exclude` are skipped: those bytes are already counted as the write's declared targets,
   *  and counting them twice would overstate the room (review finding 4). */
  const evictionCandidates = (
    needed: number,
    layer: ActiveNoteLayer,
    scopeId: string | null,
    at: number,
    exclude?: ReadonlySet<string>,
  ): NoteRow[] => {
    if (needed <= 0) return [];
    const picked: NoteRow[] = [];
    let freed = 0;
    for (const note of evictableSorted(layer, scopeId, at)) {
      if (freed >= needed) break;
      if (exclude?.has(note.noteId) === true) continue;
      picked.push(note);
      freed += note.bytes;
    }
    return picked;
  };

  const similarTo = (text: string, scope?: { roleId?: string | null; allowedRepoIds?: readonly string[] }): NoteRow[] =>
    loadedNotes(scope)
      .map((note) => ({ note, score: noteSimilarity(text, note.text) }))
      .filter((e) => e.score >= SIMILAR_MIN)
      .sort((a, b) => b.score - a.score || a.note.createdAt - b.note.createdAt)
      .slice(0, MAX_SIMILAR)
      .map((e) => e.note);

  /** Validates draft shape + trust rules (steward.md §2.3's layer table & ADR-0024 §5.6). */
  const checkDraft = (draft: NoteDraft): DraftCheck => {
    const text = normalizeNoteText(draft.text);
    if (text.length === 0) return { ok: false, code: "invalid", message: "笔记内容为空。" };
    if (draft.layer === "project") {
      if (!(draft.scopeRepoId ?? "").trim()) {
        return { ok: false, code: "invalid", message: "项目层笔记必须指明 repoId。" };
      }
      if ((draft.scopeRoleId ?? "").trim()) {
        return { ok: false, code: "invalid", message: "项目层笔记不能带 scopeRoleId。" };
      }
    }
    if (draft.layer === "role") {
      if (!(draft.scopeRoleId ?? "").trim()) {
        return { ok: false, code: "invalid", message: "角色层笔记必须指明 scopeRoleId。" };
      }
      if ((draft.scopeRepoId ?? "").trim()) {
        return { ok: false, code: "invalid", message: "角色层笔记不能同时带 repoId。" };
      }
    }
    if (draft.layer === "resident" && (draft.scopeRepoId || draft.scopeRoleId)) {
      return { ok: false, code: "invalid", message: "常驻层笔记是全局的，不能带 repoId 或 scopeRoleId。" };
    }
    if (draft.layer === "resident") {
      // user_said may reside; connector facts never do (live reports are the source of
      // truth); low-trust sources only after the owner's confirmation.
      if (draft.source === "connector") {
        return { ok: false, code: "trust", message: "connector 来源只进项目层（环境事实以连接器实时上报为准）。" };
      }
      if (LOW_TRUST_SOURCES.includes(draft.source) && !draft.confirmed) {
        return {
          ok: false,
          code: "trust",
          message: `${draft.source} 来源未经用户确认，不能进常驻层：先写进项目层，用户确认（notes_confirm）后再提升。`,
        };
      }
    }
    // High-trust sources need no confirmation gate; low-trust ones carry the flag through.
    const confirmed = draft.source === "user_said" || draft.source === "connector" ? 1 : draft.confirmed ? 1 : 0;
    return {
      ok: true,
      text,
      scopeRepoId: draft.layer === "project" ? (draft.scopeRepoId ?? "").trim() : null,
      scopeRoleId: draft.layer === "role" ? (draft.scopeRoleId ?? "").trim() : null,
      confirmed,
    };
  };

  const scopeIdOf = (check: { scopeRepoId: string | null; scopeRoleId: string | null }, layer: ActiveNoteLayer): string | null =>
    layer === "role" ? check.scopeRoleId : layer === "project" ? check.scopeRepoId : null;

  const bumpUse = (noteId: string, at: number): void => {
    sql`UPDATE sh_note SET useCount = useCount + 1, lastUsedAt = ${at} WHERE noteId = ${noteId}`;
  };

  /** Remembers a user request the layer had no room for — one row per DISTINCT request
   *  (PR #53 review finding 3: latest-wins used to erase an earlier promise without a
   *  report; coexisting requests are each resolved by the daily pass). `kind`/`evidence` and
   *  both intents ride along so the deferred write keeps the draft's shape, its verified
   *  provenance, and exactly what it meant to do (finding 4). An identical retry is a true
   *  no-op: the promise is logged only when the row is new (the log-dup minor). */
  const recordPressure = (
    draft: NoteDraft,
    text: string,
    overBy: number,
    supersedes: string[],
    evicts: string[],
  ): void => {
    const scopeKey = draft.layer === "role" ? (draft.scopeRoleId?.trim() ?? "") : (draft.scopeRepoId?.trim() ?? "");
    const seen = sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM sh_note_pressure WHERE layer = ${draft.layer} AND scope_repoId = ${scopeKey} AND text = ${text}
    `[0]!.n;
    sql`
      INSERT INTO sh_note_pressure (layer, scope_repoId, text, chars, kind, evidence, supersedes, evicts)
      VALUES (${draft.layer}, ${scopeKey}, ${text}, ${text.length}, ${draft.kind}, ${draft.evidence ?? null},
              ${JSON.stringify(supersedes)}, ${JSON.stringify(evicts)})
      ON CONFLICT (layer, scope_repoId, text) DO UPDATE SET chars = excluded.chars, kind = excluded.kind,
        evidence = excluded.evidence, supersedes = excluded.supersedes, evicts = excluded.evicts
    `;
    if (seen === 0) {
      log(
        "room_needed",
        pressureShadow({
          layer: draft.layer,
          scopeRepoId: draft.layer === "project" ? (scopeKey === "" ? null : scopeKey) : null,
          scopeRoleId: draft.layer === "role" ? (scopeKey === "" ? null : scopeKey) : null,
          text,
        }),
        `over_by:${overBy}`,
      );
    }
  };

  /** The parked request itself was satisfied — a same-claim write landed (PR #53 review
   *  finding 2: an unrelated successful write used to silently delete the promise, leaving
   *  it neither written nor reported). Nothing else clears at commit time: a write never
   *  makes room, and the daily pass's own satisfaction check covers removals and
   *  supersessions that genuinely do. */
  const clearPressureForClaim = (layer: ActiveNoteLayer, scopeId: string | null, text: string): void => {
    const scopeKey = scopeId ?? "";
    for (const row of sql<{ text: string }>`
      SELECT text FROM sh_note_pressure WHERE layer = ${layer} AND scope_repoId = ${scopeKey}
    `) {
      if (sameClaimText(text, row.text)) {
        sql`DELETE FROM sh_note_pressure WHERE layer = ${layer} AND scope_repoId = ${scopeKey} AND text = ${row.text}`;
      }
    }
  };

  /** A specific parked request is settled (the maintenance pass resolved or abandoned it). */
  const clearPressure = (layer: ActiveNoteLayer, scopeId: string | null, text: string): void => {
    sql`DELETE FROM sh_note_pressure WHERE layer = ${layer} AND scope_repoId = ${scopeId ?? ""} AND text = ${text}`;
  };

  /** Parse a JSON id list stored in a pressure column; null/blank/invalid → []. */
  const parseIds = (value: string | null): string[] => {
    if (value === null || value.trim().length === 0) return [];
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
    } catch {
      return [];
    }
  };

  /** The pressure rows, oldest first (rowid = insertion order). */
  const pressureRows = (): Array<{
    layer: ActiveNoteLayer;
    scopeKey: string;
    text: string;
    kind: string;
    evidence: string | null;
    supersedes: string[];
    evicts: string[];
  }> =>
    sql<{
      layer: string;
      scope_repoId: string;
      text: string;
      kind: string;
      evidence: string | null;
      supersedes: string | null;
      evicts: string | null;
      replaces: string | null;
    }>`
      SELECT layer, scope_repoId, text, kind, evidence, supersedes, evicts, replaces
      FROM sh_note_pressure ORDER BY rowid
    `.map((r) => ({
      layer: (r.layer === "role" ? "role" : r.layer === "project" ? "project" : "resident") as ActiveNoteLayer,
      scopeKey: r.scope_repoId,
      text: r.text,
      kind: r.kind,
      evidence: r.evidence,
      // Pre-027 rows kept their single intent in `replaces`; 027 backfills it into
      // `supersedes`, and this fallback covers a row written before that migration ran.
      supersedes: parseIds(r.supersedes ?? r.replaces),
      evicts: parseIds(r.evicts),
    }));

  /** A pressure row as a loggable stand-in (the log's text snapshot is what relays). */
  const pressureShadow = (p: { layer: ActiveNoteLayer; scopeRepoId: string | null; scopeRoleId?: string | null; text: string }): NoteRow => ({
    noteId: "",
    layer: p.layer,
    scopeRepoId: p.scopeRepoId,
    ...(p.scopeRoleId ? { scopeRoleId: p.scopeRoleId } : {}),
    kind: "fact",
    text: p.text,
    bytes: p.text.length,
    source: "user_said",
    evidence: null,
    confirmedBy: null,
    confirmed: true,
    pinned: false,
    createdAt: now(),
    lastUsedAt: null,
    useCount: 0,
    status: "active",
    supersededBy: null,
  });

  /** Resolves an id list to active notes: archived/removed ids are ignored (replay-safe),
   *  duplicates dropped. Cross-layer targets are allowed for a supersession (superseding a
   *  project note with a resident one is exactly the promotion path after confirmation). */
  const resolveActive = (ids: string[] | undefined): NoteRow[] =>
    [...new Set(ids ?? [])]
      .map((id) => noteById(id))
      .filter((n): n is NoteRow => n !== null && n.status === "active");

  /** Same placement = the same active layer (resident, or the same repo's project layer).
   *  Only these free capacity and only these may be evicted; a supersession may cross layers. */
  const placementMatch =
    (layer: ActiveNoteLayer, scopeId: string | null) =>
    (note: NoteRow): boolean =>
      note.layer === layer &&
      (layer === "resident" ||
        (layer === "role" ? (note.scopeRoleId ?? null) === scopeId : note.scopeRepoId === scopeId));

  const propose = (
    draft: NoteDraft,
    opts: NoteScope = {},
  ): ProposeResult => {
    const check = checkDraft(draft);
    if (!check.ok) return { rejected: { code: check.code, message: check.message }, duplicate: null, similar: [], needsEviction: [] };
    // A single note over the cap can never fit, whatever gets evicted (review finding 5):
    // refuse up front instead of handing out pointless eviction candidates.
    if (check.text.length > capFor(draft.layer)) {
      return {
        rejected: {
          code: "over_limit",
          message: `单条超过${layerLabel(draft.layer)}上限（${check.text.length} > ${capFor(draft.layer)} 字）。请压缩。`,
        },
        duplicate: null,
        similar: [],
        needsEviction: [],
      };
    }
    const at = now();
    const scopeId = scopeIdOf(check, draft.layer);
    const dup = findExact(check.text, draft.layer, scopeId);
    if (dup) {
      bumpUse(dup.noteId, at);
      return { duplicate: noteById(dup.noteId)!, similar: [], needsEviction: [] };
    }
    const blocked = blockedResurrectionOf(draft, findHistoricalExact(check.text, draft.layer, scopeId), at, opts);
    if (blocked.message) {
      return {
        rejected: { code: "trust", message: blocked.message },
        duplicate: null,
        similar: blocked.successor ? [blocked.successor] : [],
        needsEviction: [],
      };
    }
    const overBy = usageOf(draft.layer, scopeId) + check.text.length - capFor(draft.layer);
    const similar = similarTo(check.text, opts);
    const activeSuccessor = blocked.successor;
    if (activeSuccessor && !similar.some((n) => n.noteId === activeSuccessor.noteId)) {
      similar.unshift(activeSuccessor);
      if (similar.length > MAX_SIMILAR) similar.length = MAX_SIMILAR;
    }
    return {
      duplicate: null,
      similar,
      needsEviction: overBy > 0 ? evictionCandidates(overBy, draft.layer, scopeId, at) : [],
    };
  };

  const commit = (draft: NoteDraft, intent: CommitIntent = {}): CommitResult =>
    tx(() => {
      const check = checkDraft(draft);
      if (!check.ok) return { ok: false, code: check.code, message: check.message, needsEviction: [] };
      const at = now();
      const scopeId = scopeIdOf(check, draft.layer);

      // An exact match among the loaded layers absorbs the write: bump, nothing new noted.
      // (This is also what makes a replayed commit converge instead of duplicating.)
      const dup = findExact(check.text, draft.layer, scopeId);
      if (dup) {
        bumpUse(dup.noteId, at);
        // A re-landed same-claim write satisfies the parked request it answers (finding 2).
        clearPressureForClaim(draft.layer, scopeId, check.text);
        return { ok: true, note: noteById(dup.noteId)!, changes: [], bumped: true };
      }

      const blocked = blockedResurrectionOf(draft, findHistoricalExact(check.text, draft.layer, scopeId), at, {
        ...intent, roleId: intent.actorRoleId,
      });
      if (blocked.message) {
        return { ok: false, code: "trust", message: blocked.message, needsEviction: [] };
      }

      if (check.text.length > capFor(draft.layer)) {
        return {
          ok: false,
          code: "over_limit",
          message: `单条超过${layerLabel(draft.layer)}上限（${check.text.length} > ${capFor(draft.layer)} 字）。请压缩。`,
          needsEviction: [],
        };
      }

      // Two disjoint intents (memory-trust review): `supersedes` invalidates a fact, `evicts`
      // only makes room. An id named in both is read as a supersession (the stronger move), and
      // the outcome never depends on how much capacity happens to be free.
      const supersedeTargets = resolveActive(intent.supersedes);
      const supersedeIds = new Set(supersedeTargets.map((t) => t.noteId));
      const evictTargets = resolveActive(intent.evicts).filter((t) => !supersedeIds.has(t.noteId));
      const targets = [...supersedeTargets, ...evictTargets];
      // Strict Role & selected_repos isolation on supersedes/evicts (ADR-0024 §5.6):
      const effectiveRoleId = intent.actorRoleId !== undefined ? intent.actorRoleId : draft.layer === "role" ? scopeId : null;
      for (const target of targets) {
        const targetRoleId = target.scopeRoleId ?? null;
        if (target.layer === "role" || targetRoleId !== null) {
          if (effectiveRoleId === null || targetRoleId !== effectiveRoleId) {
            return {
              ok: false,
              code: "invalid",
              message: "禁止跨岗位取代或腾挪其他岗位的私有记忆。",
              needsEviction: [],
            };
          }
        }
        if (intent.actorRoleId) {
          if (target.layer === "resident") {
            return {
              ok: false,
              code: "trust",
              message: "常驻岗位会话禁止取代或腾挪全局常驻层记忆。",
              needsEviction: [],
            };
          }
          if (intent.allowedRepoIds !== undefined && target.scopeRepoId !== null && !intent.allowedRepoIds.includes(target.scopeRepoId)) {
            return {
              ok: false,
              code: "invalid",
              message: `禁止跨仓库作用域取代或腾挪记忆（${target.scopeRepoId}）。`,
              needsEviction: [],
            };
          }
        }
      }
      // Pinned entries are never spendable as room — not as capacity, not as supersession
      // (PR #53 review finding 1: with the layer under cap, or with unpinned targets alone
      // covering the deficit, a pinned target used to sail through and get archived). The
      // check runs BEFORE any capacity math, and the loops below never see a pinned target.
      const pinnedTarget = targets.find((t) => t.pinned);
      if (pinnedTarget !== undefined) {
        return {
          ok: false,
          code: "invalid",
          message: `「${clip(pinnedTarget.text, 30)}」已置顶，不能用来腾挪或取代；先经用户同意 notes_pin(id, false) 再试。`,
          needsEviction: [],
        };
      }
      // Eviction cannot cross placement: only the same active layer frees room here. A
      // cross-layer need is a supersession (the promotion path), never a silent eviction.
      if (check.confirmed === 0) {
        const confirmedTarget = targets.find((t) => t.confirmed);
        if (confirmedTarget !== undefined) {
          return {
            ok: false,
            code: "trust",
            message: `未确认的 ${draft.source} 来源条目不能取代或腾挪已确认记忆「${clip(confirmedTarget.text, 30)}」，请先经用户确认。`,
            needsEviction: [],
          };
        }
      }
      const inPlace = placementMatch(draft.layer, scopeId);
      const strayEvict = evictTargets.find((t) => !inPlace(t));
      if (strayEvict !== undefined) {
        return {
          ok: false,
          code: "invalid",
          message: `「${clip(strayEvict.text, 30)}」不在本层（${layerLabel(draft.layer)}），不能作为腾挪对象；要取代它请用 supersedes。`,
          needsEviction: [],
        };
      }
      const freed =
        supersedeTargets.filter(inPlace).reduce((sum, n) => sum + n.bytes, 0) +
        evictTargets.reduce((sum, n) => sum + n.bytes, 0);
      const overBy = usageOf(draft.layer, scopeId) + check.text.length - freed - capFor(draft.layer);
      if (overBy > 0) {
        // The module enforces the cap (§2.4): a write that does not fit is refused until the
        // steward names what to supersede (supersedes) or evict (evicts).
        // The score-ranked candidates exclude the declared targets: those bytes are already
        // counted once as this write's own supersession/eviction, and a target picked again
        // as a "fresh" candidate would overstate the room (review finding 4).
        const candidates = evictionCandidates(
          overBy,
          draft.layer,
          scopeId,
          at,
          new Set(targets.map((t) => t.noteId)),
        );
        const canFree = candidates.reduce((sum, n) => sum + n.bytes, 0);
        // A user's own request must not be silently dropped when the model ignores
        // `needsEviction` (spec §10.3): remember the pressure — WITH both intents, so the
        // daily pass honours them instead of score-evicting around them (finding 4) — and
        // reports both halves (issue #19, §2.4/§2.5). Low-trust sources are never worth that
        // room (steward.md §2.3) and stay refused.
        if (draft.source === "user_said" && canFree >= overBy && intent.noParkPressure !== true) {
          recordPressure(
            draft,
            check.text,
            overBy,
            supersedeTargets.map((t) => t.noteId),
            evictTargets.map((t) => t.noteId),
          );
          return {
            ok: false,
            code: "capacity",
            message: `写入会超出${layerLabel(draft.layer)}上限 ${overBy} 字（用户要求记住，已记下腾挪需求，日维护会自动腾出并告知用户）；现在想自己选，请在 supersedes / evicts 里带上要取代/腾挪的旧条目。`,
            needsEviction: candidates,
          };
        }
        return {
          ok: false,
          code: "capacity",
          message:
            canFree < overBy
              ? `写入会超出${layerLabel(draft.layer)}上限 ${overBy} 字，且没有足够可腾挪的条目（可能都已置顶）。`
              : `写入会超出${layerLabel(draft.layer)}上限 ${overBy} 字：请在 supersedes（事实已被它取代）或 evicts（仍成立，只是腾地方）里带上旧条目 id。`,
          needsEviction: candidates,
        };
      }

      // A same-claim write satisfies the parked request it answers (finding 2: an UNRELATED
      // write must not silently delete the promise — a write never makes room).
      clearPressureForClaim(draft.layer, scopeId, check.text);

      const noteId = `n_${ulid()}`;
      sql`
        INSERT INTO sh_note (noteId, layer, scope_repoId, scope_roleId, kind, text, bytes, source, evidence, confirmed, pinned, createdAt, lastUsedAt, useCount, status)
        VALUES (${noteId}, ${draft.layer}, ${check.scopeRepoId}, ${check.scopeRoleId}, ${draft.kind}, ${check.text}, ${check.text.length},
                ${draft.source}, ${draft.evidence ?? null}, ${check.confirmed}, 0, ${at}, ${at}, 0, 'active')
      `;
      const note = noteById(noteId)!;
      const reported = intent.reported === true;
      const changes: ChangeReport[] = [log("noted", note, draft.source, { reported })];

      // The outcome follows the declared intent, not the leftover capacity (memory-trust
      // review): `supersedes` targets become historical versions (their fact is no longer
      // true), `evicts` targets are only archived (their content stays valid).
      for (const target of supersedeTargets) {
        sql`
          UPDATE sh_note SET layer = 'archive', status = 'superseded', supersededBy = ${noteId}, lastUsedAt = ${at}
          WHERE noteId = ${target.noteId}
        `;
        changes.push(log("superseded", target, "supersession", { supersededBy: noteId, reported }));
      }
      for (const target of evictTargets) {
        sql`
          UPDATE sh_note SET layer = 'archive', supersededBy = ${noteId}, lastUsedAt = ${at}
          WHERE noteId = ${target.noteId}
        `;
        changes.push(log("evicted", target, "capacity", { supersededBy: noteId, reported }));
      }
      return { ok: true, note, changes, bumped: false };
    });

  /** `evidence` is the user message that carried the confirmation (verified one layer up);
   *  it rides the log row so a later promotion's provenance stays traceable.
   *
   *  History cannot be confirmed (memory-trust review): a `superseded` row is no longer the
   *  current fact, so a confirmation spent on it would authorize nothing — and worse, it
   *  could be laundered back through the promotion path. Only the current version is
   *  confirmable; the caller hears which case it hit. */
  const confirm = (
    noteId: string,
    evidence?: string,
    opts?: { reported?: boolean },
  ): { ok: true; changes: ChangeReport[] } | { ok: false; reason: "missing" | "removed" | "superseded" | "already" } =>
    tx(() => {
      const note = noteById(noteId);
      if (!note) return { ok: false as const, reason: "missing" as const };
      if (note.status === "removed") return { ok: false as const, reason: "removed" as const };
      if (note.status === "superseded") return { ok: false as const, reason: "superseded" as const };
      if (note.confirmed) return { ok: false as const, reason: "already" as const };
      sql`
        UPDATE sh_note SET confirmed = 1, confirmedBy = COALESCE(${evidence ?? null}, confirmedBy), lastUsedAt = ${now()}
        WHERE noteId = ${noteId}
      `;
      return {
        ok: true as const,
        changes: [log("confirmed", note, evidence ? `confirmed_by:${evidence}` : "owner_confirmed", { reported: opts?.reported === true })],
      };
    });

  const pin = (noteId: string, pinned: boolean, opts?: { reported?: boolean }): { ok: boolean; changes: ChangeReport[] } =>
    tx(() => {
      const note = noteById(noteId);
      if (!note || note.status === "removed" || note.pinned === pinned) return { ok: note !== null, changes: [] };
      sql`UPDATE sh_note SET pinned = ${pinned ? 1 : 0} WHERE noteId = ${noteId}`;
      return { ok: true, changes: [log(pinned ? "pinned" : "unpinned", note, null, { reported: opts?.reported === true })] };
    });

  /** Never a hard delete (spec §10.2: entries only sink): status='removed', searchable no more. */
  const remove = (noteId: string, opts?: { reported?: boolean }): { ok: boolean; changes: ChangeReport[] } =>
    tx(() => {
      const note = noteById(noteId);
      if (!note || note.status === "removed") return { ok: note !== null, changes: [] };
      sql`
        UPDATE sh_note SET status = 'removed', layer = 'archive', pinned = 0, supersededBy = NULL, lastUsedAt = ${now()}
        WHERE noteId = ${noteId}
      `;
      return { ok: true, changes: [log("removed", note, "user_removed", { reported: opts?.reported === true })] };
    });

  const archiveByOwner = (
    noteId: string,
  ): { ok: true; changes: ChangeReport[] } | { ok: false; reason: "missing" | "inactive" | "pinned" } =>
    tx(() => {
      const note = noteById(noteId);
      if (!note) return { ok: false as const, reason: "missing" as const };
      if (note.status !== "active" || (note.layer !== "resident" && note.layer !== "project" && note.layer !== "role")) {
        return { ok: false as const, reason: "inactive" as const };
      }
      if (note.pinned) return { ok: false as const, reason: "pinned" as const };
      sql`UPDATE sh_note SET layer = 'archive' WHERE noteId = ${noteId}`;
      return { ok: true as const, changes: [log("demoted", note, "owner_ui", { delivery: "reply", reported: true })] };
    });

  const dismissPressure = (pressureId: number): boolean =>
    tx(() => {
      sql`DELETE FROM sh_note_pressure WHERE rowid = ${pressureId}`;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    });

  const usage = (): NotesUsageSummary => {
    const resRow = sql<{ usedChars: number; activeCount: number; pinnedCount: number }>`
      SELECT COALESCE(SUM(bytes), 0) AS usedChars, COUNT(*) AS activeCount,
             COALESCE(SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END), 0) AS pinnedCount
      FROM sh_note WHERE layer = 'resident' AND status = 'active'
    `[0]!;
    const projRows = sql<{ scope_repoId: string; usedChars: number; activeCount: number; pinnedCount: number }>`
      SELECT scope_repoId, COALESCE(SUM(bytes), 0) AS usedChars, COUNT(*) AS activeCount,
             COALESCE(SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END), 0) AS pinnedCount
      FROM sh_note WHERE layer = 'project' AND status = 'active' AND scope_repoId IS NOT NULL
      GROUP BY scope_repoId ORDER BY scope_repoId
    `;
    const roleRows = sql<{ scope_roleId: string; usedChars: number; activeCount: number; pinnedCount: number }>`
      SELECT scope_roleId, COALESCE(SUM(bytes), 0) AS usedChars, COUNT(*) AS activeCount,
             COALESCE(SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END), 0) AS pinnedCount
      FROM sh_note WHERE layer = 'role' AND status = 'active' AND scope_roleId IS NOT NULL
      GROUP BY scope_roleId ORDER BY scope_roleId
    `;
    const unconfirmedCount = sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM sh_note
      WHERE status = 'active' AND layer IN ('resident', 'project', 'role')
        AND source IN ('worker_reported', 'inferred') AND confirmed = 0
    `[0]!.n;
    const pressure = sql<{
      id: number; layer: string; scope_repoId: string; text: string; chars: number;
      kind: string; evidence: string | null; supersedes: string | null; evicts: string | null; replaces: string | null;
    }>`
      SELECT rowid AS id, layer, scope_repoId, text, chars, kind, evidence, supersedes, evicts, replaces
      FROM sh_note_pressure ORDER BY rowid
    `.map((r) => ({
      id: r.id,
      layer: (r.layer === "role" ? "role" : r.layer === "project" ? "project" : "resident") as ActiveNoteLayer,
      scopeRepoId: r.layer === "project" && r.scope_repoId !== "" ? r.scope_repoId : null,
      ...(r.layer === "role" && r.scope_repoId !== "" ? { scopeRoleId: r.scope_repoId } : {}),
      text: r.text,
      chars: r.chars,
      kind: isNoteKind(r.kind) ? r.kind : "fact",
      evidence: r.evidence,
      supersedes: parseIds(r.supersedes ?? r.replaces),
      evicts: parseIds(r.evicts),
    }));
    return {
      resident: { usedChars: resRow.usedChars, capChars: RESIDENT_CAP, activeCount: resRow.activeCount, pinnedCount: resRow.pinnedCount },
      projects: projRows.map((r) => ({ scopeRepoId: r.scope_repoId, usedChars: r.usedChars, capChars: PROJECT_CAP_PER_REPO, activeCount: r.activeCount, pinnedCount: r.pinnedCount })),
      roles: roleRows.map((r) => ({ scopeRoleId: r.scope_roleId, usedChars: r.usedChars, capChars: ROLE_CAP_PER_ROLE, activeCount: r.activeCount, pinnedCount: r.pinnedCount })),
      unconfirmedCount,
      pressure,
    };
  };

  const list = (
    filter: {
      layer?: NoteLayer | "all";
      scopeRepoId?: string;
      scopeRoleId?: string;
      allowedRepoIds?: string[];
      includeAllRoles?: boolean;
      includeRemoved?: boolean;
    } = {},
  ): NoteRow[] => {
    const scopeRole = filter.scopeRoleId?.trim() || null;
    const scopeRepo = filter.scopeRepoId?.trim() || null;
    const rows =
      filter.layer === undefined
        ? scopeRole
          ? sql<Record<string, unknown>>`
              SELECT * FROM sh_note
              WHERE layer IN ('resident', 'project') OR (layer = 'role' AND scope_roleId = ${scopeRole})
              ORDER BY pinned DESC, createdAt, noteId
            `
          : sql<Record<string, unknown>>`
              SELECT * FROM sh_note WHERE layer IN ('resident', 'project')
              ORDER BY pinned DESC, createdAt, noteId
            `
        : filter.layer === "all"
          ? sql<Record<string, unknown>>`SELECT * FROM sh_note ORDER BY pinned DESC, createdAt, noteId`
          : sql<Record<string, unknown>>`
              SELECT * FROM sh_note WHERE layer = ${filter.layer}
              ORDER BY pinned DESC, createdAt, noteId
            `;
    return withStaleMarks(
      rows
        .map(viewNote)
        .filter((n) => n.status !== "removed" || filter.includeRemoved === true)
        .filter((n) => {
          if (filter.layer === "all") {
            if (scopeRepo && n.layer !== "resident" && n.scopeRepoId !== scopeRepo) return false;
            if (filter.allowedRepoIds !== undefined && n.layer === "project" && !filter.allowedRepoIds.includes(n.scopeRepoId ?? "")) {
              return false;
            }
            if (filter.allowedRepoIds !== undefined && n.layer === "archive" && n.scopeRepoId !== null && !filter.allowedRepoIds.includes(n.scopeRepoId)) {
              return false;
            }
            if (n.layer === "role" || (n.scopeRoleId ?? null) !== null) {
              if (scopeRole !== null) return (n.scopeRoleId ?? null) === scopeRole;
              return filter.includeAllRoles === true;
            }
            return true;
          }
          if (filter.layer === "role") {
            return scopeRole === null ? filter.includeAllRoles === true : (n.scopeRoleId ?? null) === scopeRole;
          }
          if (filter.layer === "archive") {
            if ((n.scopeRoleId ?? null) !== null) {
              if (scopeRole !== null) {
                if (n.scopeRoleId !== scopeRole) return false;
              } else if (filter.includeAllRoles !== true) {
                return false;
              }
            } else if (scopeRole !== null) {
              return false;
            }
            if (scopeRepo !== null && n.scopeRepoId !== scopeRepo) return false;
            if (filter.allowedRepoIds !== undefined && n.scopeRepoId !== null && !filter.allowedRepoIds.includes(n.scopeRepoId)) {
              return false;
            }
            return true;
          }
          if (scopeRepo !== null && n.layer === "project" && n.scopeRepoId !== scopeRepo) return false;
          if (filter.allowedRepoIds !== undefined && n.layer === "project" && !filter.allowedRepoIds.includes(n.scopeRepoId ?? "")) {
            return false;
          }
          if (n.layer === "role" && (scopeRole === null || (n.scopeRoleId ?? null) !== scopeRole)) return false;
          return true;
        }),
    );
  };

  /** Search: multi-term OR recall over the FTS index (LIKE fallback when every term is too
   *  short to be indexed), an optional repo scope, and the CURRENT version of a fact ahead of
   *  its own history. Historical rows (superseded / archived) stay reachable — traceability,
   *  spec §10.2 — but a reader that wants action evidence must check `status` (the
   *  answer_worker gate does). Bounded: at most SEARCH_MAX_ITEMS rows / ~SEARCH_MAX_CHARS
   *  characters, so no query can flood the context (memory-trust review). */
  const SEARCH_MAX_TERMS = 12;

  const search = (
    q: string,
    opts: { layers?: NoteLayer[]; repoIds?: string[]; roleIds?: string[]; includeAllRoles?: boolean } = {},
  ): NoteRow[] => {
    const terms = [...new Set(q.split(/\s+/).map((t) => t.trim()).filter((t) => t.length > 0))].slice(0, SEARCH_MAX_TERMS);
    if (terms.length === 0) return [];
    // Terms of <3 characters cannot be matched by the trigram tokenizer; long terms use FTS
    // and every short term participates in OR recall via LIKE with % _ ! escaped (ESCAPE '!').
    const longTerms = terms.filter((t) => t.length >= 3);
    const shortTerms = terms.filter((t) => t.length < 3);
    const byId = new Map<string, Record<string, unknown>>();
    if (longTerms.length > 0) {
      const ftsRows = sql<Record<string, unknown>>`
        SELECT n.* FROM sh_note_fts f JOIN sh_note n ON n.rowid = f.rowid
        WHERE sh_note_fts MATCH ${longTerms.map((t) => `"${t.replaceAll('"', '""')}"`).join(" OR ")}
          AND n.status != 'removed'
      `;
      for (const row of ftsRows) byId.set(row.noteId as string, row);
    }
    for (const term of shortTerms) {
      const likeRows = sql<Record<string, unknown>>`
        SELECT * FROM sh_note WHERE status != 'removed'
          AND text LIKE ${`%${term.replace(/[!%_]/g, (m) => `!${m}`)}%`} ESCAPE '!'
      `;
      for (const row of likeRows) byId.set(row.noteId as string, row);
    }
    const ranked = [...byId.values()]
      .map(viewNote)
      .filter((n) => (opts.layers && opts.layers.length > 0 ? opts.layers.includes(n.layer) : true))
      .filter((n) => {
        if (n.layer === "role" || (n.scopeRoleId ?? null) !== null) {
          if (opts.roleIds && opts.roleIds.length > 0) return opts.roleIds.includes(n.scopeRoleId ?? "");
          if (opts.repoIds !== undefined) return false;
          return opts.includeAllRoles === true;
        }
        if (opts.roleIds && opts.roleIds.length > 0 && opts.layers?.length === 1 && (opts.layers[0] === "role" || opts.layers[0] === "archive")) {
          return false;
        }
        if (opts.repoIds !== undefined && n.layer === "project") {
          return opts.repoIds.includes(n.scopeRepoId ?? "");
        }
        if (opts.repoIds !== undefined && n.layer !== "resident" && n.scopeRepoId !== null) {
          return opts.repoIds.includes(n.scopeRepoId);
        }
        return true;
      })
      .sort((a, b) => {
        const live = Number(b.status === "active") - Number(a.status === "active");
        if (live !== 0) return live;
        const pin = Number(b.pinned) - Number(a.pinned);
        if (pin !== 0) return pin;
        return b.createdAt - a.createdAt || (a.noteId < b.noteId ? -1 : 1);
      });
    const hits: NoteRow[] = [];
    let chars = 0;
    for (const note of ranked) {
      if (hits.length >= SEARCH_MAX_ITEMS) break;
      // One long result must not hide every shorter result behind it.
      if (chars + note.bytes > SEARCH_MAX_CHARS) continue;
      hits.push(note);
      chars += note.bytes;
    }
    return withStaleMarks(hits);
  };

  /** Resident notes + the project notes of the given repos; assembly counts as use (§2.5).
   *  Request-level budget (memory-trust review): the resident layer is always injected, then
   *  project rows pinned-first and by retention score until the budget is spent — what does
   *  not fit is reported in `omitted`, never silently interleaved. */
  const context = (scope: { repoIds: string[] }, opts: { maxChars?: number } = {}): NotesContext => {
    const at = now();
    const resident = sql<Record<string, unknown>>`
      SELECT * FROM sh_note WHERE layer = 'resident' AND status = 'active'
      ORDER BY pinned DESC, createdAt, noteId
    `.map(viewNote);
    const candidates = [...new Set(scope.repoIds ?? [])].flatMap((repoId) =>
      sql<Record<string, unknown>>`
        SELECT * FROM sh_note
        WHERE layer = 'project' AND status = 'active' AND scope_repoId = ${repoId}
        ORDER BY pinned DESC, createdAt, noteId
      `.map(viewNote),
    );
    const budget = opts.maxChars ?? CONTEXT_MAX_CHARS;
    const ranked = [...candidates].sort((a, b) => {
      const pin = Number(b.pinned) - Number(a.pinned);
      if (pin !== 0) return pin;
      return retentionScore(b, at) - retentionScore(a, at) || a.createdAt - b.createdAt;
    });
    const project: NoteRow[] = [];
    let used = resident.reduce((sum, n) => sum + n.bytes, 0);
    for (const note of ranked) {
      if (used + note.bytes > budget) continue;
      project.push(note);
      used += note.bytes;
    }
    for (const note of [...resident, ...project]) {
      sql`UPDATE sh_note SET lastUsedAt = ${at} WHERE noteId = ${note.noteId}`;
    }
    const marked = withStaleMarks([...resident, ...project]);
    return {
      resident: marked.slice(0, resident.length),
      project: marked.slice(resident.length),
      omitted: ranked.length - project.length,
    };
  };

  /** The project notes for one fetch of the Threads that involve these repos (get_thread).
   *  Deliberately NOT context(): only the project rows are assembled here, so a get_thread
   *  call cannot reset the resident layer's 90-day decay clock (review finding 2) — resident
   *  notes count as used only when the layer is genuinely assembled (notes.context) or the
   *  entry is re-proposed. The always-rendered section likewise does not count as use, or
   *  resident notes could never age (§2.5 rule 3 would be dead code). */
  const forRepos = (repoIds: string[]): NoteRow[] => {
    const at = now();
    const rows = [...new Set(repoIds ?? [])].flatMap((repoId) =>
      sql<Record<string, unknown>>`
        SELECT * FROM sh_note
        WHERE layer = 'project' AND status = 'active' AND scope_repoId = ${repoId}
        ORDER BY pinned DESC, createdAt, noteId
      `.map(viewNote),
    );
    for (const note of rows) sql`UPDATE sh_note SET lastUsedAt = ${at} WHERE noteId = ${note.noteId}`;
    return withStaleMarks(rows);
  };

  /** The resident layer as a system-prompt section body (§4.1); empty string omits it. */
  const renderResidentSection = (): string => {
    const notes = withStaleMarks(
      sql<Record<string, unknown>>`
        SELECT * FROM sh_note WHERE layer = 'resident' AND status = 'active'
        ORDER BY pinned DESC, createdAt, noteId
      `.map(viewNote),
    );
    if (notes.length === 0) return "";
    const label: Record<NoteSource, string> = {
      user_said: "用户说的",
      connector: "连接器上报",
      worker_reported: "worker 汇报",
      inferred: "推断",
    };
    const lines = notes.map(
      (n) =>
        `- ${n.pinned ? "📌 " : ""}${n.text}（${label[n.source]}${n.confirmed ? "" : "，待确认"}${n.stale ? `；${n.stale.text}` : ""}）`,
    );
    return ["这些是用户的偏好与全局约定，影响你如何派发与回复（每轮可见）：", ...lines].join("\n");
  };

  /** Role-scoped notes section body (ADR-0024 §5.1); empty string omits it. */
  const renderRoleNotesSection = (roleId: string): string => {
    const notes = withStaleMarks(
      sql<Record<string, unknown>>`
        SELECT * FROM sh_note WHERE layer = 'role' AND status = 'active' AND scope_roleId = ${roleId}
        ORDER BY pinned DESC, createdAt, noteId
      `.map(viewNote),
    );
    if (notes.length === 0) return "";
    const label: Record<NoteSource, string> = {
      user_said: "用户说的",
      connector: "连接器上报",
      worker_reported: "worker 汇报",
      inferred: "推断",
    };
    const lines = notes.map(
      (n) =>
        `- ${n.pinned ? "📌 " : ""}${n.text}（${label[n.source]}${n.confirmed ? "" : "，待确认"}${n.stale ? `；${n.stale.text}` : ""}）`,
    );
    return ["当前岗位的私有工作记忆（仅本 Role 可见）：", ...lines].join("\n");
  };

  const pendingChanges = (): ChangeReport[] =>
    sql<{ op: string; noteId: string; text: string; reason: string | null }>`
      SELECT op, noteId, text, reason FROM sh_note_log WHERE reportedAt IS NULL ORDER BY id
    `.map((r) => ({ op: r.op as NoteOp, noteId: r.noteId, text: r.text, reason: r.reason }));

  /** Pending rows the daily pass delivers itself (issue #19): id-ordered, capped so one
   *  runaway ledger cannot open an unbounded outbound burst — the excess stays pending
   *  for the next pass / the next reply, never silently dropped. */
  const pendingMaintenance = (): PendingChange[] =>
    sql<{ id: number; op: string; noteId: string; text: string; reason: string | null; delivery: string }>`
      SELECT id, op, noteId, text, reason, delivery FROM sh_note_log
      WHERE reportedAt IS NULL AND delivery = 'maintenance'
      ORDER BY id LIMIT ${MAX_MAINTENANCE_BATCH}
    `.map((r) => ({
      id: r.id,
      op: r.op as NoteOp,
      noteId: r.noteId,
      text: r.text,
      reason: r.reason,
      delivery: r.delivery as NoteDelivery,
    }));

  /** Renders the pending relay block WITHOUT marking anything (review finding 4): the
   *  caller marks via markPendingReported(upTo) only after the reply row is durably
   *  enqueued — a crash in between then costs at most a duplicate announcement, never a
   *  silent one (spec §10.3). `upTo` bounds the marking so a change that lands between
   *  render and mark stays pending and rides the reply after it.
   *
   *  An UNDECIDED actionable suggestion never rides a reply (PR #53 review finding 6):
   *  plain text would mark it reported while its decision card has never existed, and the
   *  30-day quiet window would then block the re-ask. It waits for the daily pass's own
   *  durable delivery (or its decision). Informational maintenance rows may ride a reply —
   *  earlier is fine, and the daily flush then finds nothing left. */
  const renderPendingForReply = (scopeRoleId?: string | null): { text: string; upTo: number } => {
    const rows = scopeRoleId
      ? sql<{
          id: number;
          op: string;
          noteId: string;
          text: string;
          reason: string | null;
          delivery: string;
          decision: string | null;
        }>`
          SELECT l.id, l.op, l.noteId, l.text, l.reason, l.delivery, l.decision
          FROM sh_note_log l LEFT JOIN sh_note n ON n.noteId = l.noteId
          WHERE l.reportedAt IS NULL
            AND (n.noteId IS NULL OR (n.layer != 'role' AND n.scope_roleId IS NULL) OR n.scope_roleId = ${scopeRoleId})
          ORDER BY l.id
        `
      : sql<{
          id: number;
          op: string;
          noteId: string;
          text: string;
          reason: string | null;
          delivery: string;
          decision: string | null;
        }>`
          SELECT l.id, l.op, l.noteId, l.text, l.reason, l.delivery, l.decision
          FROM sh_note_log l LEFT JOIN sh_note n ON n.noteId = l.noteId
          WHERE l.reportedAt IS NULL
            AND (n.noteId IS NULL OR (n.layer != 'role' AND n.scope_roleId IS NULL))
          ORDER BY l.id
        `;
    if (rows.length === 0) return { text: "", upTo: 0 };
    const relatable = rows
      .filter((r) => !(r.delivery === "maintenance" && r.op === "suggest_demote" && r.decision === null))
      .map((r) => ({ op: r.op as NoteOp, noteId: r.noteId, text: r.text, reason: r.reason }));
    return { text: renderChangeReports(relatable), upTo: rows[rows.length - 1]!.id };
  };

  /** Marks pending rows up to and including `upTo` as relayed — never an undecided
   *  actionable suggestion (finding 6), and never role-scoped rows outside that role. */
  const markPendingReported = (upTo: number, scopeRoleId?: string | null): void => {
    if (upTo <= 0) return;
    if (scopeRoleId) {
      sql`
        UPDATE sh_note_log SET reportedAt = ${now()}
        WHERE reportedAt IS NULL AND id <= ${upTo}
          AND NOT (delivery = 'maintenance' AND op = 'suggest_demote' AND decision IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM sh_note n WHERE n.noteId = sh_note_log.noteId
              AND (n.layer = 'role' OR n.scope_roleId IS NOT NULL)
              AND COALESCE(n.scope_roleId, '') != ${scopeRoleId}
          )
      `;
      return;
    }
    sql`
      UPDATE sh_note_log SET reportedAt = ${now()}
      WHERE reportedAt IS NULL AND id <= ${upTo}
        AND NOT (delivery = 'maintenance' AND op = 'suggest_demote' AND decision IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM sh_note n WHERE n.noteId = sh_note_log.noteId
            AND (n.layer = 'role' OR n.scope_roleId IS NOT NULL)
        )
    `;
  };

  /** The maintenance pass's marker (issue #19): touches ONLY its own delivery class — a
   *  pending `reply` row (e.g. a note an event-run just wrote) must still ride the owner's
   *  next reply, never be silently marked by the daily flush. */
  const markPendingMaintenanceReported = (upTo: number): void => {
    if (upTo <= 0) return;
    sql`UPDATE sh_note_log SET reportedAt = ${now()} WHERE reportedAt IS NULL AND id <= ${upTo} AND delivery = 'maintenance'`;
  };

  /** Render + mark in one step (tests, and callers that have nothing to lose by marking). */
  const drainPendingForReply = (scopeRoleId?: string | null): string => {
    const { text, upTo } = renderPendingForReply(scopeRoleId);
    markPendingReported(upTo, scopeRoleId);
    return text;
  };

  /** The owner's answer on a suggestion card (issue #19, spec §10.2): archive — or keep
   *  (renew) — a resident note. Returns what became of it. */
  const ownerArchive = (noteId: string, fromLogId: number, decision: string): { ok: true } | { ok: false; reason: string } => {
    const note = noteById(noteId);
    if (!note || note.status !== "active" || note.layer !== "resident") {
      return { ok: false, reason: "inactive" };
    }
    if (note.pinned) return { ok: false, reason: "pinned" };
    return tx(() => {
      sql`UPDATE sh_note SET layer = 'archive' WHERE noteId = ${noteId}`;
      // The tap's own reply IS the report — the log row is the audit trail, marked reported
      // so the next reply does not repeat a「长期未用，已移入档案」clause for a decision the
      // owner just made themselves (PR #53 review minor).
      log("demoted", note, decision, { delivery: "reply", reported: true });
      settleDecision(fromLogId, decision, noteId);
      return { ok: true };
    });
  };

  /** keep: the quiet clock restarts (this is a renewal, NOT a pin — the pin exemption stays
   *  the owner's explicit call). Validates like archive does (PR #53 review finding 8): a
   *  note sunk since the card went out cannot be "kept", and the ask settles either way so
   *  it can never re-nag about something the owner already answered. Idempotent. */
  const renewNote = (noteId: string, fromLogId: number): { ok: true } | { ok: false; reason: "inactive" | "settled" } => {
    const settled = sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM sh_note_log WHERE id = ${fromLogId} AND decision IS NOT NULL AND reportedAt IS NOT NULL
    `[0]!.n;
    if (settled > 0) return { ok: false, reason: "settled" };
    const note = noteById(noteId);
    if (!note || note.status !== "active" || note.layer !== "resident") {
      settleDecision(fromLogId, "note_gone", noteId);
      return { ok: false, reason: "inactive" };
    }
    const at = now();
    sql`UPDATE sh_note SET lastUsedAt = ${at} WHERE noteId = ${noteId} AND status = 'active'`;
    settleDecision(fromLogId, "note_keep", noteId);
    return { ok: true };
  };

  /** Settles a suggestion without an owner decision — the note sank before its card could
   *  go out (delivery-time check in the daily flush, PR #53 review finding 8). */
  const abandonAsk = (logId: number, noteId: string): void => {
    settleDecision(logId, "note_gone", noteId);
  };

  /** Whether a demotion suggestion still waits for the owner: undecided, and the note it
   *  names is still an active resident one. The workspace shows only such asks as pending. */
  const askOpen = (noteId: string, logId: number): boolean => {
    const undecided = sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM sh_note_log WHERE id = ${logId} AND noteId = ${noteId} AND op = 'suggest_demote' AND decision IS NULL
    `[0]!.n;
    if (undecided === 0) return false;
    const note = noteById(noteId);
    return note !== null && note.status === "active" && note.layer === "resident";
  };

  /** Settles a suggestion log row: decision text + delivered marker (idempotent). */
  const settleDecision = (logId: number, decision: string, noteId: string): void => {
    sql`UPDATE sh_note_log SET decision = ${decision}, reportedAt = COALESCE(reportedAt, ${now()}) WHERE id = ${logId} AND noteId = ${noteId}`;
  };

  /** Decay (60d project demotion), resident suggestions (90d), and the capacity backstop.
   *  Deterministic (§2.1: called by the daily alarm); every action reports through the log. */
  const maintenance = (at: number): ChangeReport[] =>
    tx(() => {
      const changes: ChangeReport[] = [];

      // 1. Project entries unused for 60 days (not pinned) sink to the archive.
      const stale = sql<Record<string, unknown>>`
        SELECT * FROM sh_note
        WHERE layer = 'project' AND status = 'active' AND pinned = 0
          AND COALESCE(lastUsedAt, createdAt) < ${at - PROJECT_DEMOTE_AFTER_MS}
        ORDER BY createdAt, noteId
      `.map(viewNote);
      for (const note of stale) {
        sql`UPDATE sh_note SET layer = 'archive' WHERE noteId = ${note.noteId}`;
        changes.push(log("demoted", note, "unused_60d", { delivery: "maintenance" }));
      }

      // 2. Capacity backstop (drift — e.g. a lowered cap or writes from older code): evict
      //    the lowest-scored unpinned entries until the layer fits again.
      const enforceCap = (layer: ActiveNoteLayer, scopeId: string | null): void => {
        for (;;) {
          const over = usageOf(layer, scopeId) - capFor(layer);
          if (over <= 0) return;
          const [victim] = evictionCandidates(over, layer, scopeId, at);
          if (!victim) return; // all pinned: leave it over rather than break a pin promise
          sql`UPDATE sh_note SET layer = 'archive', supersededBy = NULL WHERE noteId = ${victim.noteId}`;
          changes.push(log("evicted", victim, "maintenance_cap", { delivery: "maintenance" }));
        }
      };
      enforceCap("resident", null);
      const repos = sql<{ repoId: string }>`
        SELECT DISTINCT scope_repoId AS repoId FROM sh_note
        WHERE layer = 'project' AND status = 'active' AND scope_repoId IS NOT NULL
      `;
      for (const { repoId } of repos) enforceCap("project", repoId);
      const roleScopes = sql<{ roleId: string }>`
        SELECT DISTINCT scope_roleId AS roleId FROM sh_note
        WHERE layer = 'role' AND status = 'active' AND scope_roleId IS NOT NULL
      `;
      for (const { roleId } of roleScopes) enforceCap("role", roleId);

      // 3. Ignored capacity pressure (issue #19, §2.4): a user asked for room, the write
      //    was refused with needsEviction, and nobody came back. Honour each parked request
      //    — its named `supersedes`/`evicts` first (finding 4: a parked correction must
      //    supersede its predecessor, not score-evict *around* it), then by score — and
      //    write what was asked for, reporting both halves with the daily delivery
      //    (finding 5). If even that cannot free enough, the request is honestly reported
      //    as unmet instead of rotting in the pressure table forever.
      for (const pressure of pressureRows()) {
        const scopeId = pressure.scopeKey === "" ? null : pressure.scopeKey;
        const scopeRepo = pressure.layer === "project" ? scopeId : null;
        const scopeRole = pressure.layer === "role" ? scopeId : null;
        const inPlace = placementMatch(pressure.layer, scopeId);
        if (
          loadedNotes(scopeRole ? { roleId: scopeRole } : undefined).some(
            (note) => note.status === "active" && inPlace(note) && sameClaimText(pressure.text, note.text),
          )
        ) {
          // A same-claim write landed (the steward retried successfully): satisfied.
          clearPressure(pressure.layer, scopeId, pressure.text);
          continue;
        }
        // Honour both intents the refused write declared: superseded predecessors become
        // historical versions of the new note, evicted ones only sink. A target equal to the
        // write itself is skipped (never shadow what we are about to write), and a target the
        // owner pinned in the meantime is left alone (the pin always wins).
        const namedSupersede: NoteRow[] = [];
        const namedEvict: NoteRow[] = [];
        for (const targetId of pressure.supersedes) {
          const target = noteById(targetId);
          if (!target || target.status !== "active" || target.pinned) continue;
          if (sameClaimText(target.text, pressure.text)) continue;
          namedSupersede.push(target);
        }
        for (const targetId of pressure.evicts) {
          if (pressure.supersedes.includes(targetId)) continue;
          const target = noteById(targetId);
          if (!target || target.status !== "active" || target.pinned) continue;
          if (sameClaimText(target.text, pressure.text)) continue;
          namedEvict.push(target);
        }
        const named = [...namedSupersede, ...namedEvict];
        // Only same-placement supersessions free room here (the promotion path supersedes
        // elsewhere); an evicts target is same-placement by construction (commit refuses a
        // cross-layer one).
        const freed =
          namedSupersede.reduce((sum, n) => sum + (inPlace(n) ? n.bytes : 0), 0) +
          namedEvict.reduce((sum, n) => sum + n.bytes, 0);
        const overBy = usageOf(pressure.layer, scopeId) + pressure.text.length - freed - capFor(pressure.layer);
        const namedIds = new Set(named.map((n) => n.noteId));
        const victims = overBy > 0 ? evictionCandidates(overBy, pressure.layer, scopeId, at, namedIds) : [];
        if (overBy > 0 && victims.reduce((sum, n) => sum + n.bytes, 0) < overBy) {
          // Even the score-ranked candidates cannot free enough (all pinned, or not enough
          // room): report the request as unmet instead of letting it rot in the table.
          clearPressure(pressure.layer, scopeId, pressure.text);
          changes.push(
            log(
              "room_refused",
              pressureShadow({ layer: pressure.layer, scopeRepoId: scopeRepo, scopeRoleId: scopeRole, text: pressure.text }),
              "no_room",
              { delivery: "maintenance" },
            ),
          );
          continue;
        }
        const noteId = `n_${ulid()}`;
        sql`
          INSERT INTO sh_note (noteId, layer, scope_repoId, scope_roleId, kind, text, bytes, source, evidence, confirmed, pinned, createdAt, lastUsedAt, useCount, status)
          VALUES (${noteId}, ${pressure.layer}, ${scopeRepo}, ${scopeRole}, ${pressure.kind}, ${pressure.text}, ${pressure.text.length},
                  'user_said', ${pressure.evidence}, 1, 0, ${at}, ${at}, 0, 'active')
        `;
        const note = noteById(noteId)!;
        changes.push(log("noted", note, "user_said", { delivery: "maintenance" }));
        for (const target of namedSupersede) {
          sql`
            UPDATE sh_note SET layer = 'archive', status = 'superseded', supersededBy = ${noteId}, lastUsedAt = ${at}
            WHERE noteId = ${target.noteId}
          `;
          changes.push(log("superseded", target, "parked_supersedes", { supersededBy: noteId, delivery: "maintenance" }));
        }
        for (const target of namedEvict) {
          sql`
            UPDATE sh_note SET layer = 'archive', supersededBy = ${noteId}, lastUsedAt = ${at}
            WHERE noteId = ${target.noteId}
          `;
          changes.push(log("evicted", target, "parked_evicts", { supersededBy: noteId, delivery: "maintenance" }));
        }
        for (const victim of victims) {
          sql`UPDATE sh_note SET layer = 'archive', supersededBy = ${noteId} WHERE noteId = ${victim.noteId}`;
          changes.push(log("evicted", victim, "ignored_needsEviction", { supersededBy: noteId, delivery: "maintenance" }));
        }
        clearPressure(pressure.layer, scopeId, pressure.text);
      }

      // 4. Resident entries unused for 90 days: suggest, never demote on our own (§2.5 —
      //    broad impact; the owner decides on the card). Logged LAST (PR #53 review
      //    finding 8): the sinking passes above have already run, so a note suggested in
      //    this pass is still resident when its card goes out. Re-fires ≤ every 30 days.
      const sleepy = sql<Record<string, unknown>>`
        SELECT * FROM sh_note
        WHERE layer = 'resident' AND status = 'active' AND pinned = 0
          AND COALESCE(lastUsedAt, createdAt) < ${at - RESIDENT_SUGGEST_AFTER_MS}
        ORDER BY createdAt, noteId
      `.map(viewNote);
      for (const note of sleepy) {
        const recent = sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM sh_note_log
          WHERE op = 'suggest_demote' AND noteId = ${note.noteId} AND ts > ${at - SUGGEST_QUIET_MS}
        `[0]!.n;
        if (recent > 0) continue;
        changes.push(log("suggest_demote", note, "unused_90d", { delivery: "maintenance" }));
      }

      return changes;
    });

  /** Newly committed unconfirmed low-trust project notes since `sinceMs` whose `'noted'` log
   *  has not been reported yet (Stage 2 ambient memory loop: surfaces `noteconfirm:<noteId>`). */
  const unconfirmedProjectSince = (sinceMs: number, limit = 2): NoteRow[] =>
    withStaleMarks(
      sql<Record<string, unknown>>`
        SELECT n.* FROM sh_note n
        WHERE n.layer = 'project' AND n.status = 'active' AND n.confirmed = 0
          AND n.source IN ('worker_reported', 'inferred')
          AND n.createdAt >= ${sinceMs}
          AND EXISTS (
            SELECT 1 FROM sh_note_log l
            WHERE l.noteId = n.noteId AND l.op = 'noted' AND l.reportedAt IS NULL
          )
        ORDER BY n.createdAt, n.noteId LIMIT ${limit}
      `.map(viewNote),
    );

  /** Marks a note's `'noted'` log row reported once its standalone `noteconfirm:<noteId>` card
   *  is durably enqueued so the next chat reply does not announce the same note a second time. */
  const markNoteCardDelivered = (noteId: string): void => {
    sql`
      UPDATE sh_note_log SET reportedAt = ${now()}
      WHERE noteId = ${noteId} AND op = 'noted' AND reportedAt IS NULL
    `;
  };

  return {
    propose,
    commit,
    confirm,
    pin,
    remove,
    archiveByOwner,
    dismissPressure,
    usage,
    demote: ownerArchive,
    renew: renewNote,
    get: noteById,
    list,
    search,
    context,
    forRepos,
    renderResidentSection,
    renderRoleNotesSection,
    pendingChanges,
    pendingMaintenance,
    renderPendingForReply,
    markPendingReported,
    markPendingMaintenanceReported,
    drainPendingForReply,
    unconfirmedProjectSince,
    markNoteCardDelivered,
    abandonAsk,
    askOpen,
    maintenance,
  };
}

export type Notes = ReturnType<typeof createNotes>;
