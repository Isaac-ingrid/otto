// Message schemas, docs/design/connector-do-protocol.md §6. Only the handshake (hello/welcome/error)
// is needed for this slice; commands/events arrive with the outbox/event-stream tickets.
import { z } from "zod";
import { type RepoCapability } from "./git.ts";
import { AgentModelCatalogSchema, AgentModelIdSchema, AgentModelObservationSchema } from './agent-models.ts';
import { REPO_SKILL_HELLO_MAX_ITEMS, RepoSkillBriefSchema } from "./repo-skills.ts";
import { RepoWritePolicySchema } from "./worktree-audit.ts";
import { AccountSlotSchema, AgentAccountSummarySchema } from "./accounts.ts";

export const PROTOCOL_VERSION = { min: 1, max: 1 } as const;

const ProtocolRangeSchema = z.object({ min: z.number().int(), max: z.number().int() });

const AgentCapabilitySchema = z.object({
  kind: z.string().refine(kind => kind !== "human", "human is a provenance marker"),
  version: z.string(),
  capabilities: z.record(z.string(), z.boolean()),
  modelCatalog: AgentModelCatalogSchema.optional(),
  authStatus: z.enum(["ready", "unauthenticated", "unknown"]).optional(),
});

const RepoCapabilitySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("git"), gitRoot: z.string(), defaultBranch: z.string().nullable(), remote: z.string().nullable() }),
  z.object({ kind: z.literal("plain") }),
]);

export const RepoSchema = z.object({
  repoId: z.string(),
  name: z.string(),
  path: z.string(),
  /** @deprecated superseded by `capability`; kept so a pre-this-change connector's payload
   *  still parses on a mixed-version fleet. A pre-this-change connector could only ever
   *  register a Git repo, so `capabilityOf()` below bridges it exactly, not a guess. */
  defaultBranch: z.string(),
  remote: z.string(),
  capability: RepoCapabilitySchema.optional(),
  /** ADR-0008 Stage 2 (Plan B): boolean-only capability summary for worktree hooks.
   *  Never carries script contents or machine-local hook paths. */
  capabilityKind: z.enum(["git", "plain"]).optional(),
  hasSetupHook: z.boolean().optional(),
  hasArchiveHook: z.boolean().optional(),
  approved: z.boolean().optional(),
  /** Ambient Memory & Skill Loop: whether `otto repo-config --approve` is enabled for `pi`,
   *  plus bounded metadata-only briefs of whitelisted repository skill files. */
  projectApproved: z.boolean().optional(),
  /** Direction E: read-only local repository write policy summary (`isolation` & `concurrency`). */
  writePolicy: RepoWritePolicySchema.optional(),
  skills: z.array(RepoSkillBriefSchema).max(REPO_SKILL_HELLO_MAX_ITEMS).optional(),
});

export type Repo = z.infer<typeof RepoSchema>;

/** The one place a `Repo` (old wire shape, new wire shape, or a mix mid-rollout) becomes a
 *  real `RepoCapability`. Every reader should call this instead of reading `.defaultBranch`/
 *  `.remote`/`.capability` directly. */
export function capabilityOf(repo: { capability?: RepoCapability; path: string; defaultBranch: string; remote: string }): RepoCapability {
  return repo.capability ?? { kind: "git", gitRoot: repo.path, defaultBranch: repo.defaultBranch || null, remote: repo.remote || null };
}

const WorkerSnapshotSchema = z.object({
  workerId: z.string(),
  agent: z.string(),
  account: AccountSlotSchema.nullable().optional(),
  state: z.string(),
  lastSeq: z.number().int(),
  sessionId: z.string(),
  lastOutcome: z.string(),
  hasWorktree: z.boolean().optional(),
  requestedModel: AgentModelIdSchema.nullable().optional(),
  launchObservedModel: AgentModelObservationSchema.nullable().optional(),
  lastObservedModel: AgentModelObservationSchema.nullable().optional(),
});

// `state` may be any command state; `code` rides a recovered `failed` (e.g.
// not_delivered from the §6.3 session-tail adjudication) so the DO can surface it.
const PendingAckSchema = z.object({
  cmdId: z.string(),
  state: z.string(),
  code: z.string().optional(),
});

export const PressureSchema = z.enum(["unknown","normal","high","critical"]);
export type Pressure = z.infer<typeof PressureSchema>;
const pressureFields = {pressure:PressureSchema.optional(),pressureAt:z.number().int().nonnegative().optional()};
const percent = z.number().min(0).max(100);
const mb = z.number().nonnegative();
export const MachineStatsMessageSchema = z.strictObject({t:z.literal("machine_stats"),id:z.string().min(1).max(128)});
export const MachineStatsResultMessageSchema = z.strictObject({
  t:z.literal("machine_stats_result"),re:z.string().min(1).max(128),sampledAt:z.number().int().positive(),
  cpuPercent:percent,
  memory:z.strictObject({totalMB:mb,availableMB:mb}).refine(m=>m.totalMB>0 && m.availableMB<=m.totalMB),
  disks:z.array(z.strictObject({scope:z.string().regex(/^volume-[0-9]{1,4}$/),freeMB:mb,totalMB:mb})
    .refine(d=>d.totalMB>0 && d.freeMB<=d.totalMB)).max(128),
  workers:z.array(z.strictObject({workerId:z.string().min(1).max(128),cpuPercent:percent,rssMB:mb})).max(512),
});
export type MachineStatsMessage = z.infer<typeof MachineStatsMessageSchema>;
export type MachineStatsResultMessage = z.infer<typeof MachineStatsResultMessageSchema>;

export const HelloMessageSchema = z.object({
  t: z.literal("hello"),
  id: z.string(),
  protocol: ProtocolRangeSchema,
  deviceId: z.string(),
  bootId: z.string(),
  connEpoch: z.number().int(),
  connector: z.object({ version: z.string(), os: z.string(), arch: z.string(), node: z.string() }),
  capabilities: z.object({
    directoryBrowse: z.boolean().optional(),
    workerDiff: z.boolean().optional(),
    reviewGuardV1: z.boolean().optional(),
    workerCheckpoint: z.boolean().optional(),
    repoSkills: z.boolean().optional(),
    worktreeAudit: z.boolean().optional(),
    machineStats: z.boolean().optional(),
    localProbes: z.boolean().optional(),
    gitPrDiff: z.boolean().optional(),
    patchRelay: z.boolean().optional(),
    qualityGates: z.boolean().optional(),
    premergeVerify: z.boolean().optional(),
    accountOps: z.boolean().optional(),
    inPlaceHandoff: z.boolean().optional(),
    ownerTakeover: z.boolean().optional(),
    artifactUpload: z.boolean().optional(),
  }).optional(),
  approvedProbes: z.array(z.string().min(1).max(80)).max(64).optional(),
  accounts: z.array(AgentAccountSummarySchema).max(64).optional(),
  machine: z.object({ name: z.string(), memTotalMB: z.number(), memFreeMB: z.number() }),
  agents: z.array(AgentCapabilitySchema),
  repos: z.array(RepoSchema),
  limits: z.object({ maxWorkers: z.number().int(), running: z.number().int() }),
  /** ADR-0021: optional drain indicator when a draining connector reconnects mid-drain. */
  ...pressureFields,
  draining: z.boolean().optional(),
  drainingSince: z.number().int().optional(),
  workers: z.array(WorkerSnapshotSchema),
  pendingAcks: z.array(PendingAckSchema),
});

export type HelloMessage = z.infer<typeof HelloMessageSchema>;

/** ADR-0016: In-place handoff reason carried on `start_worker` and `superseded:<reason>` outcomes. */
export const HandoffReasonSchema = z.enum(["account_handoff", "engine_handoff"]);
export type HandoffReason = z.infer<typeof HandoffReasonSchema>;

/** ADR-0016: How the connector adopted the source worktree during an in-place handoff. */
export const HandoffAdoptionSchema = z.enum(["row", "branch_lookup", "recreated"]);
export type HandoffAdoption = z.infer<typeof HandoffAdoptionSchema>;

/** ADR-0016: Anti-spoof prompt placeholder replaced locally by Connector L1 checkpoint injection. */
export const L1_CHECKPOINT_MARKER = "⟦otto:l1-checkpoint⟧";

/** ADR-0021: Error code returned when `start_worker` / probes / premerge hit a draining Connector. */
export const MACHINE_DRAINING_ERROR_CODE = "machine_draining" as const;

/** Default maximum WebSocket payload size for Connector ↔ Steward frames (512 KiB, protocol §3.6 / §6.6). */
export const DEFAULT_CONNECTOR_MAX_MESSAGE_BYTES = 524_288;

/** ADR-0021: Optional quiet-hours schedule advertised in `welcome.features` for `autoUpgrade: "drain"`. */
export const WelcomeQuietHoursSchema = z.object({
  enabled: z.boolean(),
  timeZone: z.string().min(1).max(100),
  startHour: z.number().int().min(0).max(23),
  endHour: z.number().int().min(0).max(23),
});
export type WelcomeQuietHours = z.infer<typeof WelcomeQuietHoursSchema>;

/** ADR-0021: Optional Steward capability flags advertised on `welcome`. */
export const WelcomeFeaturesSchema = z.object({
  mediaUpload: z.boolean().optional(),
  machineStatus: z.boolean().optional(),
  quietHours: WelcomeQuietHoursSchema.optional(),
});
export type WelcomeFeatures = z.infer<typeof WelcomeFeaturesSchema>;

export const WelcomeMessageSchema = z.object({
  t: z.literal("welcome"),
  re: z.string(),
  protocol: z.number().int(),
  serverTime: z.number().int(),
  sessionId: z.string(),
  acks: z.record(z.string(), z.number().int()),
  limits: z.object({
    maxMessageBytes: z.number().int(),
    batchMs: z.number().int(),
    batchEvents: z.number().int(),
  }),
  /** ADR-0021: optional Steward features (`machineStatus` gates `machine_status` frames). */
  features: WelcomeFeaturesSchema.optional(),
  // SERVER_KEY rotation (issue #27): when the connection authenticated with a non-primary
  // key, the DO hands the connector a freshly minted primary-key token; the connector
  // persists it and uses it for every future reconnect. Absent on normal welcomes.
  token: z.string().optional(),
});

export type WelcomeMessage = z.infer<typeof WelcomeMessageSchema>;

/** Strict printable version string (no newlines, markdown links, backticks, or control markers). */
const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const SAFE_DRAIN_REASON_RE = /^[^\r\n\u27e6\u27e7]{1,120}$/;

/** ADR-0021 Decision 3: Same-major update availability notice from Connector daily preflight. */
export const MachineUpdateAvailableSchema = z.object({
  current: z.string().regex(SAFE_VERSION_RE),
  latest: z.string().regex(SAFE_VERSION_RE),
});
export type MachineUpdateAvailable = z.infer<typeof MachineUpdateAvailableSchema>;

/** ADR-0021 Decision 3: Post-restart report for an automatic Connector upgrade. */
export const MachineUpgradeReportSchema = z.object({
  from: z.string().regex(SAFE_VERSION_RE),
  to: z.string().regex(SAFE_VERSION_RE),
  durationMs: z.number().int().min(0),
  drainedWorkers: z.number().int().min(0),
  automatic: z.boolean().optional(),
  completedAt: z.number().int().optional(),
});
export type MachineUpgradeReport = z.infer<typeof MachineUpgradeReportSchema>;

/** ADR-0021 Decision 1 & 3: Connector → Steward live drain status & local upgrade notices.
 *  Sent ONLY when Steward's `welcome` advertises `features.machineStatus: true`. */
export const MachineStatusMessageSchema = z.object({
  t: z.literal("machine_status"),
  ...pressureFields,
  draining: z.boolean(),
  drainingSince: z.number().int().optional(),
  reason: z.string().regex(SAFE_DRAIN_REASON_RE).optional(),
  updateAvailable: MachineUpdateAvailableSchema.optional(),
  upgradeReport: MachineUpgradeReportSchema.optional(),
});
export type MachineStatusMessage = z.infer<typeof MachineStatusMessageSchema>;

const ErrorCode = z.enum([
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "busy",
  "expired",
  "unsupported",
  "too_large",
  "rate_limited",
  "internal",
  // History relay (§6.6): the worker exists but has no session to read (connector-pi.md §11.4).
  "no_history",
]);

export const ErrorMessageSchema = z.object({
  t: z.literal("error"),
  re: z.string(),
  code: ErrorCode,
  message: z.string(),
  retriable: z.boolean(),
});

export type ErrorMessage = z.infer<typeof ErrorMessageSchema>;
