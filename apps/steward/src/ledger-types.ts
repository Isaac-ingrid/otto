// Shared ledger domain types, constants, and pure row mappers extracted from ledger.ts.
import {
  normalizeRecipeId,
  RepoSkillBriefSchema,
  SquadRecipeSpecSchema,
  type AgentAccountSummary,
  type AgentModelCatalog,
  type AgentModelObservation,
  type ArtifactManifest,
  type GateReceipt,
  type GitFacts,
  type ProposalKind,
  type ProposalRejectCode,
  type ProposalStatus,
  type RepoSkillBrief,
  type RepoSkillTarget,
  type ReportLabel,
  type SquadRecipe,
  type SquadRecipeSpec,
  type SurfaceScope,
  type WorkerContract,
  type WorkerGateStatus,
} from "@isaac2ingrid/protocol";
import type { BriefDecision, HandoffBrief } from "./handoff.ts";
import type { MachineReliability } from "./machine-status.ts";
import type { StartWorkerInput } from "./dispatch.ts";
import { toPersistedAccount } from "./account-slots.ts";
import { normalizeLineageEngines } from "./auto-handoff-policy.ts";
import { escapeMarkers } from "./wake-text.ts";

/** Tagged-template SQL over the DO's SQLite (same shape schema.ts migrations use). */
export type LedgerSql = <T = Record<string, unknown>>(
  strings: TemplateStringsArray,
  ...values: (string | number | boolean | null)[]
) => T[];

/** Thread summaries are capped (steward.md §2.6). */
export const MAX_THREAD_SUMMARY = 600;
/** §2.6: the module keeps the last N summary versions per Thread. */
export const SUMMARY_VERSIONS_KEPT = 5;
/** §2.6: every Nth cumulative summary update is a from-scratch rewrite (anti-drift). */
export const SUMMARY_REWRITE_EVERY = 10;
/** The wake merge window (steward.md §5.1/§5.4): events within it become one steward input. */
export const WAKE_MERGE_MS = 3_000;
/** Cross-turn autonomous loop circuit breaker (Agent Autoloop Stage 3): max hops without an owner turn. */
export const MAX_AUTO_HOPS = 8;
/** The quiet merge window (issue #11, spec §7.6 / steward.md §6.4): `urgency: quiet` outbound
 *  holds this long per channel+receiver, so notifications landing together leave as one. */
export const QUIET_MERGE_MS = 60_000;
/** steward.md §5.3: external_activity wakes merge over a 10-minute window (low priority). */
export const EXTERNAL_ACTIVITY_MERGE_MS = 10 * 60_000;
/** Blocked reports give the steward this long before the core forwards the question. */
export const QUESTION_WINDOW_MS = 90_000;
/** The workspace shows this many recent messages and per-Thread timeline entries; decisions
 *  stay listed while they are open, but cards older than this window are never offered. */
export const WORKSPACE_MESSAGES = 120;
export const WORKSPACE_TIMELINE = 40;
export const WORKSPACE_DECISION_WINDOW_MS = 60 * 86_400_000;

/** Runs a synchronous closure atomically (`ctx.storage.transactionSync`, steward.md §1). */
export interface LedgerDeps {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now?: () => number;
  /** The quiet merge window (issue #11); overridable so tests shrink it. */
  quietWindowMs?: () => number;
  /** ADR-0021: ephemeral live drain state from active connector WebSocket connections. */
  isDeviceDraining?: (deviceId: string) => boolean;
}

// ---- relay (issue #8, spec §5.3) ------------------------------------------------------------------

export type { HandoffBrief };
export type { BriefDecision };

// ---- domain shapes (subset of steward.md §2.2 columns) -----------------------------------------

export type ThreadState = "running" | "waiting_you" | "idle";
export type ThreadKind = "matter" | "topic";
export type { SurfaceScope };
/** Worker states that keep a Thread `running` (steward.md §5.2); lost/broken do not count. */
export const ACTIVE_WORKER_STATES = ["queued", "starting", "running", "recovering"] as const;

/**
 * The question a wake row is about, when its dedupeKey names one. Report and failure-class
 * settles open `q_<workerId>_<seq>` (their dedupeKey is `report:`/`settled:` + the same pair);
 * a worker's own question names the qid outright. Everything else (routines, external
 * activity, queue returns) has no question, and returns null.
 */
export function wakeQuestionId(dedupeKey: string): string | null {
  const fire = /^(?:report|settled):(.+):(\d+)$/.exec(dedupeKey);
  if (fire) return `q_${fire[1]}_${fire[2]}`;
  return dedupeKey.startsWith("question:") ? dedupeKey.slice("question:".length) : null;
}

export interface ThreadRow {
  threadId: string;
  title: string;
  goal: string | null;
  summary: string | null;
  summaryAt: number | null;
  state: ThreadState;
  kind?: ThreadKind;
  pinnedRepoId?: string | null;
  piSessionId?: string | null;
  constraintRevision?: number;
  sessionGeneration?: number;
  sessionRotatedAt?: number | null;
  sessionCompactions?: number;
  sessionEntryCursor?: number | null;
  ownerRoleId?: string | null;
  projectId?: string | null;
  externalRef?: string | null;
  labels?: string[];
  unread: boolean;
  lastMachine: string | null;
  lastActivityAt: number;
  archived: boolean;
  archiving?: boolean;
  deleting?: boolean;
  autoHops?: number;
  createdFromMsg: string | null;
  createdAt: number;
}

export type WorktreeStatus = "active" | "cleaning" | "cleaned" | "cleanup_blocked" | "none";

export interface MachineDiagnostic {
  code: "hello_rejected" | "version_mismatch" | "device_mismatch" | "events_gap";
  message: string;
  at: number;
  upgradeHint?: boolean;
}

export interface WorkerEventGap {
  from: number;
  to: number;
  at: number;
}

export interface WorkerRow {
  workerId: string;
  threadId: string;
  deviceId: string;
  repoId: string | null;
  agent: string;
  account?: string | null;
  mode: string;
  state: string;
  worktreeStatus?: WorktreeStatus;
  requestedModel?: string | null;
  modelSource?: 'agent-default' | 'task-default' | 'override';
  launchObservedModel?: AgentModelObservation | null;
  lastObservedModel?: AgentModelObservation | null;
  /** A disconnected machine does not imply the session failed. */
  unreachable?: boolean;
  sessionId: string | null;
  branch: string | null;
  cmdId: string | null;
  /** The worker this one continues from (relay) or was proposed by (sibling). */
  parentWorker: string | null;
  profileId?: string | null;
  blueprintArtifactId?: string | null;
  gateStatus?: WorkerGateStatus;
  repairRound?: number;
  contract?: WorkerContract | null;
  recipe?: SquadRecipe | null;
  /** Frozen `SquadRecipeSpec` snapshot captured at dispatch so mid-flight edits/deletes never weaken gates. */
  recipeSpec?: SquadRecipeSpec | null;
  groupId?: string | null;
  legRole?: string | null;
  /** `'relay'` main chain, `'sibling'` read-only probe, or `'parallel_leg'` fan-out leg. */
  workerRelation?: "relay" | "sibling" | "parallel_leg";
  /** ADR-0008 Decision 6: `0` for main-chain workers, `1` for spawned sibling probes. */
  proposalDepth?: number;
  lastOutcome: string | null;
  lastEventAt: number | null;
  lastProgress: string | null;
  /** Last-reported context usage in percent (settled.usage.contextUsage or progress.telemetry) — the
   *  resume-vs-new-session input for high context usage (issue #8, connector-pi §11.2). */
  contextPercent: number | null;
  contextTokens?: number | null;
  contextWindow?: number | null;
  compactionCount?: number;
  lastToolDurationMs?: number | null;
  lastEventGap?: WorkerEventGap | null;
  /** ADR-0016 Decision 7: cumulative write-engine lineage across in-place handoffs & same-branch continuations. */
  lineageEngines?: string[];
  createdAt: number;
}

export interface ReportRow {
  workerId: string;
  seq: number;
  threadId: string;
  status: "done" | "blocked" | "needs_decision";
  summary: string;
  changes: string[] | null;
  decisions: string[] | null;
  leftovers: string[] | null;
  labels?: ReportLabel[] | null;
  tests: { ran: boolean; passed?: boolean; note?: string } | null;
  question: string | null;
  next: string | null;
  git: GitFacts | null;
  answer: string | null;
  gateReceipt?: GateReceipt | null;
  artifactManifest?: ArtifactManifest | null;
}

/** Git facts merged into the report event by the connector (connector-pi.md §7.2).
 *  Imported from @isaac2ingrid/protocol so both ends share one shape (issue #8 adds the
 *  pointer fields; they are optional for connectors predating relay briefs). */
export type { GitFacts };

export interface QuestionRow {
  qid: string;
  /** Null for ask_user's threadless routing questions (issue #7, steward.md §3.3). */
  threadId: string | null;
  workerId: string | null;
  text: string;
  status: "open" | "answered";
  askedAt: number;
  answeredAt: number | null;
  kind: "steward" | "report" | "failure" | "unreported";
  fallbackDueAt: number | null;
  handledAt: number | null;
  deferredActionJson?: string | null;
  deferredExpiresAt?: number | null;
}

/** The ask_user question's button mapping (issue #7): what each card button means. */
export interface AskCandidates {
  options: string[];
  candidates: Array<{ threadId: string; label: string }>;
}

export interface TimelineRow {
  id: number;
  threadId: string;
  ts: number;
  kind: string;
  text: string;
  refs?: string | null;
}

export interface MachineRow {
  deviceId: string;
  name: string;
  online: boolean;
  lastSeen: number | null;
  agents: string[];
  agentCapabilities?: Record<string, Record<string, boolean>>;
  agentAuthStatus?: Record<string, string>;
  modelCatalogs?: Record<string, AgentModelCatalog>;
  approvedProbes?: string[];
  accounts?: AgentAccountSummary[];
  maxWorkers: number;
  /** The connector process generation (protocol §6.1): changes on every connector restart. */
  bootId: string | null;
  reliability?: MachineReliability | null;
  lastDiagnostic?: MachineDiagnostic | null;
}

export interface ProposalRow {
  id: string;
  workerId: string;
  seq: number;
  threadId: string;
  kind: ProposalKind;
  proposalKey: string;
  dedupeKey: string;
  targetRepoRef: string;
  targetRepoId: string | null;
  targetDeviceId: string | null;
  selectedAgent: string | null;
  prompt: string;
  reason: string;
  status: ProposalStatus;
  rejectCode: ProposalRejectCode | null;
  spawnedWorkerId: string | null;
  cmdId: string | null;
  createdAt: number;
  expiresAt: number | null;
  decidedBy: string | null;
  decidedAt: number | null;
}

export interface RepoSummaryRow {
  repoId: string;
  deviceId: string;
  name: string;
  path: string;
  defaultBranch: string | null;
  online: boolean;
  capabilityKind: "git" | "plain";
  writeIsolation: "worktree" | "in-place";
  writeConcurrency: "parallel" | "serial";
  hasSetupHook: boolean;
  hasArchiveHook: boolean;
  approved: boolean;
  projectApproved: boolean;
}

export interface RepoContextRow {
  projectApproved: boolean;
  skills: RepoSkillBrief[];
}

export type SkillOfferStatus = "offered" | "saving" | "saved" | "failed" | "dismissed";
export type SkillOfferKind = "create" | "update";

export interface SkillOfferRow {
  id: string;
  workerId: string;
  threadId: string;
  deviceId: string;
  repoId: string;
  target: RepoSkillTarget;
  offerKind: SkillOfferKind;
  slug: string;
  name: string;
  description: string;
  summaryBullets: string[];
  markdown: string;
  evidenceCount: number;
  evidenceSummary: string | null;
  baseSha256: string | null;
  status: SkillOfferStatus;
  savedPath: string | null;
  savedSha256: string | null;
  failureReason: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface RepoSessionReportRow extends ReportRow {
  deviceId: string;
  repoId: string;
  agent: string;
  lastOutcome: string | null;
  receivedAt: number;
}

export interface OfflineDispatchRow {
  cmdId: string;
  threadId: string;
  deviceId: string;
  input: StartWorkerInput;
  status: "offered" | "waiting" | "switching" | "switched" | "cancelled";
  choices: string[];
}

/** A notification intent persisted by the reducer (steward.md §5.1 step 4). */
export interface NotifyRow {
  id: number;
  dedupeKey: string;
  kind:
    | "done_report"
    | "attention_report"
    | "failure_push"
    | "stall_notice"
    | "machine_offline"
    | "machine_online"
    | "waited_started"
    | "pr_created"
    | "pr_failed"
    | "proposal_confirm"
    | "quota_hold";
  threadId: string;
  workerId: string | null;
  questionId: string | null;
  /** Issue #21: render inputs that belong to the intent (a pr_created's url/branch, a
   *  pr_failed's stage/message) — JSON, read by the renderer, written by the reducer. */
  payload: string | null;
}

export type ProposalDecisionOutcome =
  | {
      status: "approved";
      appliedNow: true;
      proposal: ProposalRow;
      spawnedWorkerId: string;
      cmdId: string;
    }
  | {
      status: "already_decided";
      appliedNow: false;
      proposal: ProposalRow;
    }
  | {
      status: "declined";
      appliedNow: boolean;
      proposal: ProposalRow;
    }
  | {
      status: "expired";
      appliedNow: boolean;
      proposal: ProposalRow;
    }
  | {
      status: "rejected";
      appliedNow: true;
      rejectCode: ProposalRejectCode;
      proposal: ProposalRow;
    }
  | {
      status: "not_found";
      appliedNow: false;
      proposal: null;
    };

/** The consent gate's durable state (issue #21): the user's tap on a done card's
 *  [同意]/[先不要], the pr_worker command it sent, and the async result that came back. */
export interface PrConsentRow {
  workerId: string;
  seq: number;
  threadId: string;
  decision: "approved" | "declined";
  cmdId: string | null;
  attempts: number;
  url: string | null;
  failure: string | null;
  decidedAt: number;
  updatedAt: number;
}

/** A worker in an active state, plus its machine's connection state (issue #13 review: the
 * reap sweep needs WHEN the machine went offline, not just that it is offline now). */
export interface SilentWorker extends WorkerRow {
  machineOnline: boolean;
  machineLastSeen: number;
}

/** A durable wake_request (steward.md §5.1 step 4): one future steward input. */
export interface WakeRow {
  id: number;
  operationId: string;
  kind: "event" | "routine" | "followup" | "watchdog";
  dedupeKey: string;
  text: string;
  priority: "low" | "normal" | "high";
  /** 'skipped' = the daily budget cap or autoHops circuit breaker kept this wake from the model;
   *  'dead' = exhausted retry attempts after repeated submit failures (ADR-0015). */
  status: "pending" | "merged" | "submitted" | "skipped" | "dead";
  autoHops?: number;
  targetSession?: string;
  targetRoleId?: string | null;
  relaySource?: string | null;
  threadId?: string | null;
  routeRepoId?: string | null;
  dueAt: number;
  mergedInto: number | null;
  leaseToken?: string | null;
  leaseExpiresAt?: number | null;
  attempts?: number;
  nextAttemptAt?: number;
  lastError?: string | null;
  createdAt: number;
  submittedAt: number | null;
}

/** One steward run (steward.md §6.3): a submitted input and how its outcome is handled. */
export interface RunRow {
  operationId: string;
  kind: "user" | "event" | "routine" | "followup" | "verify" | "watchdog";
  replyTo: string | null;
  channel: string | null;
  routedThreadId: string | null;
  piSessionId?: string;
  relaySource?: string | null;
  roleId?: string | null;
  routeRepoId?: string | null;
  draftOnly?: number | boolean;
  text: string;
  /** `cancelled` is ADR-0003's terminal state for a turn the owner stopped: the input was
   *  withdrawn before it acted (pi settles it `unanswered`/`aborted`), never a failure. */
  status: "open" | "settled" | "cancelled";
  autoHops?: number;
  resultStatus: string | null;
  resultReason: string | null;
  resultText: string | null;
  replyOutboundId: string | null;
  /** The run already produced user-facing output (notify_user/ask_user) — an empty final
   *  text is then legitimate, not a failure (review #9). */
  notified: boolean;
  /** Real dispatches inside this run (settle-time verification, issue #7). */
  dispatchCount: number;
  createdAt: number;
  settledAt: number | null;
}

// ---- routing (steward.md §3, issue #7) -----------------------------------------------------------

/** One row of findCandidates' answer. */
export interface RouteCandidate {
  threadId: string;
  title: string;
  /** One-line summary (null when the thread has none yet). */
  summary: string | null;
  repos: string[];
  state: ThreadState;
  lastActivityAt: number;
  /** Why this candidate is here: 进行中 / 等你拍板 / 关键词命中 / 最近活跃 / 回复指向. */
  matchReason: string;
  /** Below the recall cutoff's confidence band — attach on it alone is exactly the guess
   *  the confidence gate exists to stop (spike eval tuning). */
  weak: boolean;
}

/** §3.2's answer: an explicit short-circuit, or the assembled candidate set. */
export interface RouteCandidates {
  confidence: "explicit" | "candidates";
  /** Set iff confidence is "explicit": the one thread signals 1–2 resolved to. */
  explicitThread: RouteCandidate | null;
  candidates: RouteCandidate[];
}

/** How many threads each recall bucket contributes (§3.2). */
export const FTS_RECALL_LIMIT = 8;
export const RECENT_RECALL_LIMIT = 5;
/** The assembled set never exceeds this (§3.2). */
export const CANDIDATE_CAP = 12;
/** Bigram overlap at or above this counts as a real match (the spike eval's cutoff). */
export const RECALL_SCORE_CUTOFF = 2;
/** Weak below this — informative, but never attachable alone. */
export const RECALL_WEAK_BELOW = 5;

export const routeSummaryOf = (summary: string | null): string | null =>
  summary && summary.length > 0 ? (summary.length > 120 ? `${summary.slice(0, 119)}…` : summary) : null;

/**
 * The recall scorer behind findCandidates (spike-final's eval-tuned algorithm, ported):
 * CJK has no spaces, so overlap is scored by character-bigram hits plus latin word matches —
 * 「依赖升级…」 finds 「升级依赖」, and 「文档补完」 finds 「补 API 文档」. It covers the
 * 2-character queries the trigram FTS index cannot match, and ranks the FTS-recalled bucket.
 */
export function recallScore(query: string, haystack: string): number {
  const q = query.toLowerCase();
  const hay = haystack.toLowerCase();
  const gramSet = (text: string): Set<string> => {
    const set = new Set<string>();
    const chars = [...text];
    for (let i = 0; i < chars.length - 1; i++) {
      if (!/\s/.test(chars[i]!) && !/\s/.test(chars[i + 1]!)) set.add(chars[i]! + chars[i + 1]!);
    }
    return set;
  };
  const grams = gramSet(q);
  const hayGrams = gramSet(hay);
  const gramHits = [...grams].filter((g) => hayGrams.has(g)).length;
  const latin = q.match(/[a-z0-9_./-]{2,}/g) ?? [];
  const latinHits = latin.filter((t) => hay.includes(t)).length;
  return gramHits + latinHits * 2;
}

/** The FTS5 MATCH expression for findCandidates: latin segments ≥3 chars stay whole (word
 *  matches), CJK text contributes every 3-character window (the trigram index matches
 *  substrings, so a whole long phrase would never hit). Quotes are stripped so user text can
 *  never inject FTS operators; terms dedupe; the count stays bounded for long inputs. */
export function ftsMatchExpression(text: string): string | null {
  const terms = new Set<string>();
  for (const segment of text.split(/[\s\p{P}\p{S}]+/u)) {
    const clean = segment.replace(/"/g, "").trim();
    if (clean.length === 0) continue;
    if (/^[a-z0-9_./-]+$/i.test(clean)) {
      if ([...clean].length >= 3) terms.add(clean.toLowerCase());
      continue;
    }
    const chars = [...clean];
    for (let i = 0; i + 2 < chars.length; i++) terms.add(chars.slice(i, i + 3).join(""));
    if (chars.length === 3) terms.add(clean);
  }
  const ordered = [...terms].slice(0, 24);
  if (ordered.length === 0) return null;
  return ordered.map((term) => `"${term}"`).join(" OR ");
}

// ---- proactive behavior (issue #20, steward.md §8) ----------------------------------------------

export type RoutineKind = "digest" | "instruction" | "probe";
export type RoutineStatus = "active" | "paused" | "done" | "cancelled";
export type FollowupStatus = "open" | "fired" | "cancelled";

export interface RoutineRow {
  routineId: string;
  kind: RoutineKind;
  createdFromMsg: string;
  scheduleKind: "cron" | "once";
  cron: string | null;
  onceAt: number | null;
  instruction: string;
  notifyOnly?: "quiet"|"push";
  probeName: string | null;
  deviceId: string | null;
  pausedUntil: number | null;
  repoId: string | null;
  threadId: string | null;
  roleId?: string | null;
  status: RoutineStatus;
  scheduleId: string | null;
  lastRunAt: number | null;
  /** The latest processed `routine:<id>:<fireTime>` — the fire-level idempotency key. */
  lastFireKey: string | null;
  lastResult: string | null;
  outcomeRecorded: boolean;
  createdAt: number;
}

export interface FollowupRow {
  followupId: string;
  threadId: string;
  dueAt: number;
  reason: string;
  createdBy: "user" | "steward";
  sourceRef: string;
  status: FollowupStatus;
  scheduleId: string | null;
  /** When it fired — the freshness bound for using it as a provenance ref (review #47-5). */
  firedAt: number | null;
  lastResult: string | null;
  outcomeRecorded: boolean;
  createdAt: number;
}

/** A routine suggestion waiting for the owner's button tap (steward.md §8.5). */
export interface RoutineOfferRow {
  offerId: string;
  spec: RoutineSpecStored;
  sourceMsg: string;
  status: "offered" | "accepted" | "dismissed";
  outboundId: string | null;
  createdAt: number;
}

/** The offer's stored spec (JSON in sh_routine_offer.spec). */
export interface RoutineSpecStored {
  instruction: string;
  kind: RoutineKind;
  notifyOnly?: boolean|"quiet"|"push";
  probeName?: string;
  deviceId?: string;
  cron?: string;
  onceAt?: number;
  threadId?: string;
  repoId?: string;
  roleId?: string;
}

// ---- web read model (steward.md §10: pages are served from the memory module's views) -------------

/** L2 Timeline view: thread header, its summary events, its workers with machine names. */
export interface TimelineView {
  thread: ThreadRow;
  entries: TimelineRow[];
  workers: Array<WorkerRow & { machineName: string }>;
  openQuestion: QuestionRow | null;
}

/** L1 Thread-list row: the thread plus the situation bits the index page shows (spec §7.4). */
export interface ThreadListEntry {
  thread: ThreadRow;
  lastWorker: (WorkerRow & { machineName: string }) | null;
  workerCount: number;
}

export interface NewThreadInput {
  title: string;
  goal: string;
  /** Stable id for eval/world seeding; generated when omitted. */
  threadId?: string;
  createdFromMsg?: string;
  repoIds?: string[];
  kind?: ThreadKind;
  pinnedRepoId?: string | null;
  ownerRoleId?: string | null;
  projectId?: string | null;
  externalRef?: string | null;
  labels?: string[];
}

export interface NewWorkerInput {
  workerId: string;
  threadId: string;
  deviceId: string;
  repoId?: string;
  agent: string;
  account?: string | null;
  branch?: string | null;
  mode: string;
  cmdId?: string;
  requestedModel?: string | null;
  modelSource?: 'agent-default' | 'task-default' | 'override';
  /** Relay (issue #8) or sibling parent (ADR-0008). */
  parentWorker?: string;
  profileId?: string | null;
  blueprintArtifactId?: string | null;
  gateStatus?: WorkerGateStatus;
  repairRound?: number;
  contract?: WorkerContract | null;
  recipe?: SquadRecipe | null;
  recipeSpec?: SquadRecipeSpec | null;
  groupId?: string | null;
  legRole?: string | null;
  workerRelation?: "relay" | "sibling" | "parallel_leg";
  proposalDepth?: number;
  /** Whether the connector will create an isolated git worktree (`write` or `readonly` with `base`). */
  hasWorktree?: boolean;
  /** ADR-0016 Decision 7: prior write-engine lineage to union with `agent` on write workers. */
  lineageEngines?: readonly string[];
  /** ADR-0021: register as `queued` when parked behind a draining machine hold. */
  initialState?: "starting" | "queued";
}

/** One event row lifted out of the protocol layer's `event_inbox`. */
export interface InboxEventRow {
  workerId: string;
  seq: number;
  payload: string;
}

/** What a delivery pass needs to send one row, plus the claim token that proves ownership. */
export interface OutboundDeliveryRow {
  id: string;
  kind: string;
  channel: string;
  receiveId: string;
  attempts: number;
  payload: string;
  threadId: string | null;
  questionId: string | null;
  roleId?: string | null;
  claim: string;
}


export const jsonOrNull = <T>(value: string | null | undefined): T | null => {
  if (value === null || value === undefined || value === "") return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
};

function isAgentAccountSummaryLike(v: unknown): v is AgentAccountSummary {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.agent === "string" &&
    o.agent.length > 0 &&
    typeof o.slot === "string" &&
    o.slot.length > 0 &&
    typeof o.managed === "boolean" &&
    typeof o.enabled === "boolean" &&
    typeof o.needsSignIn === "boolean" &&
    typeof o.priority === "number" &&
    Number.isFinite(o.priority) &&
    typeof o.authStatus === "string"
  );
}

export const viewMachine = (r: Record<string, unknown>): MachineRow => ({
  deviceId: r.deviceId as string,
  name: r.name as string,
  online: !!r.online,
  lastSeen: (r.lastSeen as number | null) ?? null,
  agents: jsonOrNull<string[]>(r.agents as string | null) ?? [],
  agentCapabilities: jsonOrNull<Record<string, Record<string, boolean>>>(r.agentCapabilities as string | null) ?? {},
  agentAuthStatus: jsonOrNull<Record<string, string>>(r.agentAuthStatus as string | null) ?? {},
  modelCatalogs: jsonOrNull<Record<string, AgentModelCatalog>>(r.modelCatalogs as string | null) ?? {},
  approvedProbes: jsonOrNull<string[]>(r.approvedProbes as string | null) ?? [],
  accounts: (() => {
    const parsed = jsonOrNull<unknown>(r.accountsJson as string | null);
    return Array.isArray(parsed) ? parsed.filter(isAgentAccountSummaryLike) : [];
  })(),
  maxWorkers: (r.maxWorkers as number | null) ?? 1,
  bootId: (r.bootId as string | null) ?? null,
  reliability: jsonOrNull<MachineReliability>(r.reliability as string | null),
  lastDiagnostic: jsonOrNull<MachineDiagnostic>(r.lastDiagnosticJson as string | null),
});

export const VALID_WORKTREE_STATUS = new Set<WorktreeStatus>([
  "active",
  "cleaning",
  "cleaned",
  "cleanup_blocked",
  "none",
]);

export const viewWorker = (r: Record<string, unknown>): WorkerRow => ({
  workerId: r.workerId as string,
  threadId: r.threadId as string,
  deviceId: r.deviceId as string,
  repoId: (r.repoId as string | null) ?? null,
  agent: r.agent as string,
  account: toPersistedAccount(typeof r.account === "string" ? r.account : null),
  requestedModel: (r.requestedModel as string | null) ?? null,
  modelSource: (r.modelSource as WorkerRow['modelSource']) ?? 'agent-default',
  launchObservedModel: jsonOrNull<AgentModelObservation>(r.launchObservedModel as string | null),
  lastObservedModel: jsonOrNull<AgentModelObservation>(r.lastObservedModel as string | null),
  mode: r.mode as string,
  state: r.state as string,
  worktreeStatus: VALID_WORKTREE_STATUS.has(r.worktreeStatus as WorktreeStatus)
    ? (r.worktreeStatus as WorktreeStatus)
    : "active",
  unreachable: !!r.unreachable,
  sessionId: (r.sessionId as string | null) ?? null,
  branch: (r.branch as string | null) ?? null,
  cmdId: (r.cmdId as string | null) ?? null,
  parentWorker: (r.parentWorker as string | null) ?? null,
  profileId: (r.profileId as string | null) ?? null,
  blueprintArtifactId: (r.blueprintArtifactId as string | null) ?? null,
  gateStatus: (
    r.gateStatus === "checking_local" ||
    r.gateStatus === "pending_review" ||
    r.gateStatus === "repairing" ||
    r.gateStatus === "passed" ||
    r.gateStatus === "escalated"
      ? r.gateStatus
      : "none"
  ) as WorkerGateStatus,
  repairRound: typeof r.repairRound === "number" ? r.repairRound : 0,
  contract: jsonOrNull<WorkerContract>(r.contractJson as string | null),
  recipe: normalizeRecipeId(r.recipe as string | null) ?? null,
  recipeSpec: (() => {
    const raw = jsonOrNull<unknown>(r.recipeSpecJson as string | null);
    if (!raw) return null;
    const parsed = SquadRecipeSpecSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  })(),
  groupId: (r.groupId as string | null) ?? null,
  legRole: (r.legRole as string | null) ?? null,
  workerRelation:
    r.workerRelation === "sibling"
      ? "sibling"
      : r.workerRelation === "parallel_leg"
        ? "parallel_leg"
        : "relay",
  proposalDepth: typeof r.proposalDepth === "number" ? r.proposalDepth : 0,
  lastOutcome: (r.lastOutcome as string | null) ?? null,
  lastEventAt: (r.lastEventAt as number | null) ?? null,
  lastProgress: (r.lastProgress as string | null) ?? null,
  contextPercent: (r.contextPercent as number | null) ?? null,
  contextTokens: typeof r.contextTokens === "number" ? r.contextTokens : null,
  contextWindow: typeof r.contextWindow === "number" ? r.contextWindow : null,
  compactionCount: typeof r.compactionCount === "number" ? r.compactionCount : 0,
  lastToolDurationMs: typeof r.lastToolDurationMs === "number" ? r.lastToolDurationMs : null,
  lastEventGap: jsonOrNull<WorkerEventGap>(r.lastEventGapJson as string | null),
  lineageEngines: normalizeLineageEngines(
    jsonOrNull<string[]>(r.lineageEnginesJson as string | null),
    r.agent as string,
  ),
  createdAt: r.createdAt as number,
});

export const viewProposal = (r: Record<string, unknown>): ProposalRow => ({
  id: r.id as string,
  workerId: r.workerId as string,
  seq: r.seq as number,
  threadId: r.threadId as string,
  kind: r.kind as ProposalKind,
  proposalKey: r.proposalKey as string,
  dedupeKey: r.dedupeKey as string,
  targetRepoRef: r.targetRepoRef as string,
  targetRepoId: (r.targetRepoId as string | null) ?? null,
  targetDeviceId: (r.targetDeviceId as string | null) ?? null,
  selectedAgent: (r.selectedAgent as string | null) ?? null,
  prompt: r.prompt as string,
  reason: r.reason as string,
  status: r.status as ProposalStatus,
  rejectCode: (r.rejectCode as ProposalRejectCode | null) ?? null,
  spawnedWorkerId: (r.spawnedWorkerId as string | null) ?? null,
  cmdId: (r.cmdId as string | null) ?? null,
  createdAt: r.createdAt as number,
  expiresAt: (r.expiresAt as number | null) ?? null,
  decidedBy: (r.decidedBy as string | null) ?? null,
  decidedAt: (r.decidedAt as number | null) ?? null,
});

export const viewReport = (r: Record<string, unknown>): ReportRow => ({
  workerId: r.workerId as string,
  seq: r.seq as number,
  threadId: r.threadId as string,
  status: r.status as ReportRow["status"],
  summary: r.summary as string,
  changes: jsonOrNull<string[]>(r.changes as string | null),
  decisions: jsonOrNull<string[]>(r.decisions as string | null),
  leftovers: jsonOrNull<string[]>(r.leftovers as string | null),
  labels: jsonOrNull<ReportLabel[]>(r.labels as string | null),
  tests: jsonOrNull<ReportRow["tests"]>(r.tests as string | null),
  question: (r.question as string | null) ?? null,
  next: (r.next as string | null) ?? null,
  git: jsonOrNull<GitFacts>(r.git as string | null),
  answer: (r.answer as string | null) ?? null,
  gateReceipt: jsonOrNull<GateReceipt>(r.gateReceiptJson as string | null),
  artifactManifest: jsonOrNull<ArtifactManifest>(r.artifactManifestJson as string | null),
});

export const viewQuestion = (r: Record<string, unknown>): QuestionRow => ({
  qid: r.qid as string,
  threadId: (r.threadId as string | null) ?? null,
  workerId: (r.workerId as string | null) ?? null,
  text: r.text as string,
  status: r.status as QuestionRow["status"],
  askedAt: r.askedAt as number,
  answeredAt: (r.answeredAt as number | null) ?? null,
  kind: (r.kind as QuestionRow["kind"]) ?? "steward",
  fallbackDueAt: (r.fallbackDueAt as number | null) ?? null,
  handledAt: (r.handledAt as number | null) ?? null,
  deferredActionJson: (r.deferredActionJson as string | null) ?? null,
  deferredExpiresAt: typeof r.deferredExpiresAt === "number" ? r.deferredExpiresAt : null,
});

export const viewPrConsent = (r: Record<string, unknown>): PrConsentRow => ({
  workerId: r.workerId as string,
  seq: r.seq as number,
  threadId: r.threadId as string,
  decision: r.decision === "approved" ? "approved" : "declined",
  cmdId: (r.cmdId as string | null) ?? null,
  attempts: (r.attempts as number) ?? 0,
  url: (r.url as string | null) ?? null,
  failure: (r.failure as string | null) ?? null,
  decidedAt: r.decidedAt as number,
  updatedAt: r.updatedAt as number,
});

export const viewRoutine = (r: Record<string, unknown>): RoutineRow => ({
  routineId: r.routineId as string,
  kind: r.kind as RoutineKind,
  createdFromMsg: r.createdFromMsg as string,
  scheduleKind: r.scheduleKind as RoutineRow["scheduleKind"],
  cron: (r.cron as string | null) ?? null,
  onceAt: (r.onceAt as number | null) ?? null,
  instruction: r.instruction as string,
  ...(r.notifyOnly==="quiet" || r.notifyOnly==="push" ? {notifyOnly:r.notifyOnly}:{}),
  probeName: (r.probeName as string | null) ?? null,
  deviceId: (r.deviceId as string | null) ?? null,
  pausedUntil: typeof r.pausedUntil === "number" ? r.pausedUntil : null,
  repoId: (r.repoId as string | null) ?? null,
  threadId: (r.threadId as string | null) ?? null,
  roleId: (r.roleId as string | null) ?? null,
  status: r.status as RoutineStatus,
  scheduleId: (r.scheduleId as string | null) ?? null,
  lastRunAt: (r.lastRunAt as number | null) ?? null,
  lastFireKey: (r.lastFireKey as string | null) ?? null,
  lastResult: (r.lastResult as string | null) ?? null,
  outcomeRecorded: !!r.outcomeRecorded,
  createdAt: r.createdAt as number,
});

export const viewFollowup = (r: Record<string, unknown>): FollowupRow => ({
  followupId: r.followupId as string,
  threadId: r.threadId as string,
  dueAt: r.dueAt as number,
  reason: r.reason as string,
  createdBy: r.createdBy as FollowupRow["createdBy"],
  sourceRef: r.sourceRef as string,
  status: r.status as FollowupStatus,
  scheduleId: (r.scheduleId as string | null) ?? null,
  firedAt: (r.firedAt as number | null) ?? null,
  lastResult: (r.lastResult as string | null) ?? null,
  outcomeRecorded: !!r.outcomeRecorded,
  createdAt: r.createdAt as number,
});

export const viewOffer = (r: Record<string, unknown>): RoutineOfferRow => ({
  offerId: r.offerId as string,
  spec: jsonOrNull<RoutineSpecStored>(r.spec as string | null) ?? { instruction: "", kind: "instruction" },
  sourceMsg: r.sourceMsg as string,
  status: r.status as RoutineOfferRow["status"],
  outboundId: (r.outboundId as string | null) ?? null,
  createdAt: r.createdAt as number,
});

export const threadFromRow = (r: Record<string, unknown>): ThreadRow => ({
  threadId: r.threadId as string,
  title: r.title as string,
  goal: (r.goal as string | null) ?? null,
  summary: (r.summary as string | null) ?? null,
  summaryAt: (r.summaryAt as number | null) ?? null,
  state: r.state as ThreadState,
  kind: r.kind === "topic" ? "topic" : "matter",
  pinnedRepoId: (r.pinnedRepoId as string | null) ?? null,
  piSessionId: (r.piSessionId as string | null) ?? null,
  constraintRevision: Number(r.constraintRevision ?? 0),
  sessionGeneration: typeof r.sessionGeneration === "number" ? r.sessionGeneration : 1,
  sessionRotatedAt: typeof r.sessionRotatedAt === "number" ? r.sessionRotatedAt : null,
  sessionCompactions: typeof r.sessionCompactions === "number" ? r.sessionCompactions : 0,
  sessionEntryCursor: typeof r.sessionEntryCursor === "number" ? r.sessionEntryCursor : null,
  ownerRoleId: (r.ownerRoleId as string | null) ?? null,
  projectId: (r.projectId as string | null) ?? null,
  externalRef: (r.externalRef as string | null) ?? null,
  labels: jsonOrNull<string[]>(r.labelsJson as string | null) ?? [],
  unread: !!r.unread,
  lastMachine: (r.lastMachine as string | null) ?? null,
  lastActivityAt: r.lastActivityAt as number,
  archived: !!r.archived,
  archiving: !!r.archiving,
  deleting: !!r.deleting,
  autoHops: typeof r.autoHops === "number" ? r.autoHops : 0,
  createdFromMsg: (r.createdFromMsg as string | null) ?? null,
  createdAt: r.createdAt as number,
});

export const sanitizeSkillBriefText = (raw: string, max: number): string =>
  escapeMarkers(
    raw
      .replace(/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, "[REDACTED]")
      .replace(/\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, "[REDACTED]")
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]")
      .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]")
      .replace(/\bAQ\.[A-Za-z0-9._-]{20,}\b/g, "[REDACTED]")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim(),
  ).slice(0, max);

export const toStoredSkillBrief = (s: { target: RepoSkillTarget; slug: string; relativePath: string; name: string; description: string }): RepoSkillBrief | null => {
  const parsed = RepoSkillBriefSchema.safeParse({
    target: s.target,
    slug: s.slug,
    relativePath: s.relativePath.replace(/[\r\n\t]+/g, "").trim().slice(0, 256),
    name: sanitizeSkillBriefText(s.name, 80) || s.slug,
    description: sanitizeSkillBriefText(s.description, 160),
  });
  return parsed.success ? parsed.data : null;
};

export const viewRepoSummary = (r: Record<string, unknown>): RepoSummaryRow => {
  const capabilityKind = r.capabilityKind === "plain" ? "plain" : "git";
  const rawBranch = typeof r.defaultBranch === "string" ? r.defaultBranch.trim() : "";
  return {
    repoId: r.repoId as string,
    deviceId: r.deviceId as string,
    name: r.name as string,
    path: typeof r.path === "string" ? r.path : "",
    defaultBranch: capabilityKind === "git" && rawBranch ? rawBranch : null,
    online: Number(r.online ?? 0) === 1,
    capabilityKind,
    writeIsolation:
      capabilityKind === "plain" || r.writeIsolation === "in-place" ? "in-place" : "worktree",
    writeConcurrency:
      r.writeConcurrency === "serial"
        ? "serial"
        : r.writeConcurrency === "parallel"
          ? "parallel"
          : capabilityKind === "plain"
            ? "serial"
            : "parallel",
    hasSetupHook: Number(r.hasSetupHook ?? 0) === 1,
    hasArchiveHook: Number(r.hasArchiveHook ?? 0) === 1,
    approved: Number(r.approved ?? 0) === 1,
    projectApproved: Number(r.projectApproved ?? 0) === 1,
  };
};

/** ADR-0008 Decision 7: picks an agent on `machine` that explicitly declares `readonly: true`.
 *  Prefers `preferredAgent` when it is read-only-capable, then `pi`, then any `readonly: true` agent. */
export function selectReadonlyAgent(machine: MachineRow | null, preferredAgent?: string): string | null {
  if (!machine) return null;
  const caps = machine.agentCapabilities ?? {};
  const isReadonlyCapable = (agent: string): boolean =>
    machine.agents.includes(agent) && caps[agent]?.readonly === true;
  if (preferredAgent && isReadonlyCapable(preferredAgent)) return preferredAgent;
  if (isReadonlyCapable("pi")) return "pi";
  for (const agent of machine.agents) {
    if (isReadonlyCapable(agent)) return agent;
  }
  return null;
}

export function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Timeline text for `lost` / `resumed` events; `resumed` carries its reason when given. */
export function lostResumedText(type: string, event: Record<string, unknown>): string {
  const reason = str(event.reason);
  if (type === "lost") return `失去联系（${reason ?? "未知原因"}）`;
  return reason ? `已恢复继续运行（${reason}）` : "已恢复继续运行";
}

/** The deterministic question text for failure-class settled events (steward.md §5.3). */
export function settledQuestionText(
  outcome: string,
  errorClass: string | null,
  event: Record<string, unknown>,
  opts?: { requestedModel?: string | null; modelSource?: string | null },
): string {
  const lastText = typeof event.lastText === "string" && event.lastText.length > 0 ? event.lastText : "";
  // The agent's own sentence outranks the connector's fallback text: for an `error` settle the
  // class (`unknown`) says nothing, and this is the only place the user can see the real cause
  // (2026-11-10: a quota failure reached them as `error:unknown`).
  const errorMessage =
    typeof event.errorMessage === "string" && event.errorMessage.length > 0 ? event.errorMessage : "";
  const detail = errorMessage || lastText ? `（${(errorMessage || lastText).slice(0, 160)}）` : "";
  if (outcome === "unreported") {
    const cause = errorMessage ? `汇报失败原因：${errorMessage.slice(0, 240)}。` : "";
    const excerpt = lastText
      ? lastText.length <= 1600
        ? lastText
        : `${lastText.slice(0, 1000)}\n…（已省略中间 ${lastText.length - 1500} 字）…\n${lastText.slice(-500)}`
      : "";
    return `worker 结束时没有产出汇报。${cause}${excerpt ? `最后说：${excerpt}` : ""}`;
  }
  switch (errorClass) {
    case "auth": {
      // §9.2: auth never auto-resumes — the detail says what the connector saw (e.g. a
      // failed resume), the base says what the user must do. Quota failures classify as auth
      // too (the fix is the same: repair credentials/quota on that machine, or pick a model
      // that has budget), so the sentence names both causes.
      const modelHint = opts?.requestedModel
        ? `（当前使用${opts.modelSource === "task-default" || opts.modelSource === "override" ? "自定义" : ""}模型「${opts.requestedModel}」）`
        : "";
      return `机器上的模型凭据或额度不可用${modelHint}（401/403 或额度用尽），需要你在那台机器上修复或切回默认模型后重新派发。${detail}`;
    }
    case "context":
      return "上下文超长，这个会话装不下了；建议开一个新会话，带上交接简报继续。";
    case "stall":
      // The connector's watchdog already gave the run one automatic restart (issue #13);
      // a stall reaching the user means even that did not bring it back.
      return `worker 长时间无输出且 CPU 近零，自动重启一次后仍然挂死，需要你决定下一步。${detail}`;
    default:
      // error:unknown — includes the connector's terminal §9.2 outcomes (resume failed /
      // budget exhausted / startup interrupted), whose reason rides in lastText.
      return `运行出错（${errorClass ?? "未知"}），需要你决定下一步。${detail}`;
  }
}
