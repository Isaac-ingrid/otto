import type { OwnerTakeovers } from "./owner-takeover.ts";
import { isTakeoverCommand } from "@isaac2ingrid/protocol";
// Connector protocol handling: hello/welcome handshake, command acks/results, event
// ingestion/reduction, and directory browsing/registration (protocol §4.2-4.3, §6.1-6.4,
// §6.6 directory, issues #8/#10/#12/#13/#15/#21/#27). Extracted from steward.ts as part of
// the progressive split (docs/plan/code-quality-and-reliability.md phase 5, sub-batch B).
//
// This module owns the connector-facing message handlers and the directory read state. The
// DO entry points (onMessage role fence, onConnect, onClose, revoke) stay in Steward and
// route parsed frames here. The outbox bottom (enqueue/deliver/resendUnacked/sweepIdle)
// also stays in Steward per the plan — this module calls into it via deps.
import type { Connection } from "agents";
import type { ServerKey } from "@isaac2ingrid/protocol";
import {
  ArtifactUploadMessageSchema,
  CloseCode,
  AgentModelsResultSchema,
  agentModelCatalogFor,
  type AgentModelCatalog,
  CmdAckMessageSchema,
  CmdResultMessageSchema,
  DEFAULT_CONNECTOR_MAX_MESSAGE_BYTES,
  DIRECTORY_BROWSE_TIMEOUT_MS,
  DirectoryListingMessageSchema,
  EventsGapMessageSchema,
  EventsMessageSchema,
  PROTOCOL_VERSION,
  RegisterRepoResultSchema,
  HelloMessageSchema,
  MACHINE_DRAINING_ERROR_CODE,
  MachineStatusMessageSchema, MachineStatsResultMessageSchema, type MachineStatsResultMessage, type Pressure,
  PingMessageSchema,
  REPO_SKILL_TIMEOUT_MS,
  RepoSkillResultMessageSchema,
  WORKER_CHECKPOINT_TIMEOUT_MS,
  WORKER_DIFF_TIMEOUT_MS,
  WORKTREE_AUDIT_TIMEOUT_MS,
  WORKTREE_CLEANUP_TIMEOUT_MS,
  RUN_PROBE_TIMEOUT_MS,
  GIT_PR_DIFF_TIMEOUT_MS,
  EXPORT_WORKER_PATCH_TIMEOUT_MS,
  PREMERGE_VERIFY_TIMEOUT_MS,
  ExportWorkerPatchResultMessageSchema,
  PremergeVerifyResultMessageSchema,
  ProbeResultMessageSchema,
  GitPrDiffResultMessageSchema,
  WorkerCheckpointResultMessageSchema,
  WorkerDiffResultMessageSchema,
  WorktreeAuditResultMessageSchema,
  WorktreeCleanupResultMessageSchema,
  mintToken,
  ulid,
  type ExportWorkerPatchMessage,
  type ExportWorkerPatchResultMessage,
  type PremergeVerifyMessage,
  type PremergeVerifyResultMessage,
  type RunProbeMessage,
  type ProbeResultMessage,
  type GitPrDiffMessage,
  type GitPrDiffResultMessage,
  type RepoSkillData,
  type RepoSkillOpArgs,
  type RepoSkillOpMessage,
  type RepoSkillResult,
  type WorkerCheckpointMessage,
  type WorkerCheckpointPayload,
  type WorkerCheckpointResult,
  type WorktreeAuditArgs,
  type WorktreeAuditMessage,
  type WorktreeAuditPayload,
  type WorktreeAuditResult,
  type WorktreeCleanupArgs,
  type WorktreeCleanupMessage,
  type WorktreeCleanupPayload,
  type WorktreeCleanupResult,
  type CmdResult,
  type DirectoryBrowseResult,
  type DirectoryListing,
  type DirectoryListMessage,
  type EventsAckMessage,
  type ErrorMessage,
  type MachineUpdateAvailable,
  type MachineUpgradeReport,
  type PongMessage,
  type ResyncMessage,
  type WelcomeMessage,
  type WorkerDiffMessage,
  type WorkerDiffPayload,
  type WorkerDiffResult,
} from "@isaac2ingrid/protocol";
import { ambiguousWakeText, commandAttentionWakeText, escapeMarkers } from "./wake-text.ts";
import { isDirectReadonlyWorker, type Ledger } from "./ledger.ts";
import type { SqlExecutor } from "./schema.ts";
import type { ConnState, OutboxRow } from "./steward-types.ts";
import { WorkspaceError } from "./workspace.ts";
import type {
  MachineDirectoryBrowseInput,
  MachineDirectoryInput,
  MachineDirectoryResult,
  WorkerDiffRequestInput,
} from "./workspace-api.ts";

import { buildOfflineCheckpointFallback } from "./distiller.ts";

type DirectoryReadResult = DirectoryBrowseResult | { ok: false; code: "machine_offline" | "browse_timeout" };
type WorkerDiffReadResult = WorkerDiffResult | { ok: false; code: "machine_offline" | "diff_timeout" };
type WorkerCheckpointReadResult = WorkerCheckpointResult | { ok: false; code: "machine_offline" | "checkpoint_timeout" };
type RepoSkillReadResult = RepoSkillResult | { ok: false; code: "machine_offline" | "skill_timeout" };
type WorktreeAuditReadResult = WorktreeAuditResult | { ok: false; code: "machine_offline" | "audit_timeout" };
type WorktreeCleanupReadResult = WorktreeCleanupResult | { ok: false; code: "machine_offline" | "cleanup_timeout" };
type ProbeReadResult = ProbeResultMessage | { ok: false; code: "machine_offline" | "machine_draining" | "probe_timeout" | "unsupported" | "probe_failed" };
type GitPrDiffReadResult = GitPrDiffResultMessage | { ok: false; code: "machine_offline" | "diff_timeout" | "unsupported" | "git_failed" };
export type ExportWorkerPatchReadResult = ExportWorkerPatchResultMessage | { ok: false; code: "machine_offline" | "diff_timeout" | "unsupported" | "diff_failed" | "busy"; message?: string };
export type PremergeVerifyReadResult = PremergeVerifyResultMessage | { ok: false; code: "machine_offline" | "machine_draining" | "premerge_timeout" | "unsupported" | "premerge_failed" | "busy"; message?: string };

/** The pr_worker error codes (worker-manager.ts) → the failure card's stages (review
 *  finding 3): lets the failed-cmd_result path keep the stage-specific fix text even when it
 *  wins the race against the classified pr_failed event. */
const PR_ERROR_CODE_TO_STAGE: Readonly<Record<string, string>> = {
  gh_missing: "gh_missing",
  gh_auth: "auth",
  push_rejected: "push",
  pr_create_failed: "create",
};

/** A short, human-readable phrase for what a command asked the worker to do — used in the
 *  ambiguous/not-delivered/in-use notices (issue #15). Reads the stored args defensively. */
function commandInstruction(kind: string, payload: string): string {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    // unparsable payload: fall through to the generic label
  }
  if (kind === "send" && args.reviewGuard) return "版本锚定批注返修";
  if (kind === "send" || kind === "interrupt") {
    const thenText = (args.then as { text?: unknown } | undefined)?.text;
    const text = typeof args.text === "string" ? args.text : typeof thenText === "string" ? thenText : "";
    if (text) return text.slice(0, 60);
  }
  if (kind === "start_worker" && typeof args.prompt === "string") return args.prompt.slice(0, 60);
  if (kind === "resume") return "恢复运行";
  return kind;
}

function versionRangesOverlap(a: { min: number; max: number }, b: { min: number; max: number }): boolean {
  return a.min <= b.max && b.min <= a.max;
}

/** Dependencies the module borrows from the Steward Durable Object. */
export interface ConnectorProtocolDeps {
  mediaUpload?:boolean;
  ownerTakeovers?: OwnerTakeovers;
  sql: SqlExecutor;
  tx: <T>(fn: () => T) => T;
  ledger: Ledger;
  serverKeys: () => Promise<ServerKey[]>;
  getConnections: (tag: string) => Iterable<Connection>;
  connFor: (deviceId: string) => Connection | undefined;
  sendError: (connection: Connection, code: ErrorMessage["code"], message: string, re?: string) => void;
  deliver: (cmdId: string, ackTimeoutMs?: number) => boolean;
  enqueue: (deviceId: string, kind: string, args: unknown, opts?: { workerId?: string; notAfter?: number | null; ackTimeoutMs?: number; cmdId?: string; held?: boolean; holdReason?: "machine_draining" }) => Promise<{ cmdId: string; cseq: number; state: string }>;
  relayWebCmd: (cmdId: string, payload: unknown, terminal: boolean) => void;
  logChannel: (reason: string, detail: string) => void;
  rearmNoticeDrain: () => void;
  drainNotifications: () => Promise<void>;
  drainWakes: () => Promise<void>;
  armWorkerSweeps: () => void;
  armQuestionFallback: () => Promise<void>;
  dispatchApprovedProposals: () => Promise<unknown>;
  onRelayWorkerReportedDone?: (workerId: string) => void;
  onAdvisorWorkerReportedDone?: (workerId: string) => Promise<unknown> | void;
  onGatedBuilderReportedDone?: (workerId: string, seq: number) => Promise<unknown> | void;
  onGateVerifierSettled?: (verifierWorkerId: string) => Promise<unknown> | void;
  onParallelGroupWorkerSettled?: (workerId: string) => Promise<unknown> | void;
  onWorkerStartFailed?: (workerId: string) => Promise<unknown> | void;
  /** ADR-0016 Decision 2 (Tier A): fires when a worker settles into `error:rate_limited`. */
  onWorkerRateLimited?: (info: {
    workerId: string;
    deviceId: string;
    limitedUntil: number;
    scopeKey: string;
    scopeLabel: string;
    bare429?: boolean;
    reason: string | null;
  }) => Promise<unknown> | void;
  /** ADR-0016 Decision 4 step 4: fires when a handoff `start_worker` fails with `handoff_source_missing`. */
  onHandoffSourceMissing?: (workerId: string) => Promise<unknown> | void;
  onMachineOnline?: () => Promise<unknown> | void;
  /** ADR-0021: fires when a machine's draining state changes or a start is held for drain. */
  onPressureChanged?: ()=>void;
  onMachineStatusChanged?: (deviceId: string, draining: boolean) => void;
  /** ADR-0021 Decision 1: quiet notice when a racing `start_worker` is parked for `machine_draining`. */
  onStartHeldForDrain?: (info: { cmdId: string; deviceId: string; workerId: string | null; threadId: string | null }) => Promise<unknown> | void;
  /** ADR-0021 Decision 3: daily same-major update notice from Connector. */
  onMachineUpdateAvailable?: (deviceId: string, info: MachineUpdateAvailable) => Promise<unknown> | void;
  /** ADR-0021 Decision 3: post-restart report from an automatic Connector upgrade. */
  onMachineUpgradeReport?: (deviceId: string, report: MachineUpgradeReport) => Promise<unknown> | void;
  cancelDirectoryReadsForConnection: (connectionId: string, result: DirectoryReadResult) => void;
  cancelDirectoryReadsForDevice: (deviceId: string, result: DirectoryReadResult) => void;
}

/**
 * Connector protocol handling: the hello/welcome handshake, command acks/results, event
 * ingestion and reduction, and directory browsing/registration. Owns the in-flight directory
 * read map and the browse timeout.
 */
export class ConnectorProtocol {
  private modelDiscoveryTimeoutMs = 15_000;
  setModelDiscoveryTimeoutForTest(ms: number): void { this.modelDiscoveryTimeoutMs = ms; }
  private readonly modelReads = new Map<string, { deviceId: string; connectionId: string; agent: string; finish(catalog?: AgentModelCatalog): void }>();
  private directoryBrowseTimeoutMs = DIRECTORY_BROWSE_TIMEOUT_MS;
  private readonly directoryReads = new Map<string, {
    deviceId: string;
    connectionId: string;
    finish(result: DirectoryReadResult): void;
  }>();
  private workerDiffTimeoutMs = WORKER_DIFF_TIMEOUT_MS;
  private readonly workerDiffReads = new Map<string, {
    deviceId: string;
    connectionId: string;
    finish(result: WorkerDiffReadResult): void;
  }>();
  private workerCheckpointTimeoutMs = WORKER_CHECKPOINT_TIMEOUT_MS;
  private readonly workerCheckpointReads = new Map<string, {
    deviceId: string;
    connectionId: string;
    finish(result: WorkerCheckpointReadResult): void;
  }>();
  private repoSkillTimeoutMs = REPO_SKILL_TIMEOUT_MS;
  private readonly repoSkillReads = new Map<string, {
    deviceId: string;
    connectionId: string;
    finish(result: RepoSkillReadResult): void;
  }>();
  private worktreeAuditTimeoutMs = WORKTREE_AUDIT_TIMEOUT_MS;
  private readonly worktreeAuditReads = new Map<string, {
    deviceId: string;
    connectionId: string;
    finish(result: WorktreeAuditReadResult): void;
  }>();
  private worktreeCleanupTimeoutMs = WORKTREE_CLEANUP_TIMEOUT_MS;
  cleaningRepository(deviceId:string,repoId:string) {
    return [...this.worktreeCleanupReads.values()].some(r => r.deviceId === deviceId && r.repos.has(repoId));
  }
  private readonly worktreeCleanupReads = new Map<string, {
    repos:Set<string>;
    deviceId: string;
    connectionId: string;
    finish(result: WorktreeCleanupReadResult): void;
  }>();
  private probeTimeoutMs = RUN_PROBE_TIMEOUT_MS + 5_000;
  private readonly probeReads = new Map<string, {
    deviceId: string;
    connectionId: string;
    finish(result: ProbeReadResult): void;
  }>();
  private gitPrDiffTimeoutMs = GIT_PR_DIFF_TIMEOUT_MS;
  private readonly gitPrDiffReads = new Map<string, {
    deviceId: string;
    connectionId: string;
    finish(result: GitPrDiffReadResult): void;
  }>();
  private exportPatchTimeoutMs = EXPORT_WORKER_PATCH_TIMEOUT_MS;
  private readonly exportPatchReads = new Map<string, {
    deviceId: string;
    connectionId: string;
    finish(result: ExportWorkerPatchReadResult): void;
  }>();
  private premergeVerifyTimeoutMs = PREMERGE_VERIFY_TIMEOUT_MS;
  private readonly premergeVerifyReads = new Map<string, {
    deviceId: string;
    connectionId: string;
    finish(result: PremergeVerifyReadResult): void;
  }>();

  constructor(private readonly deps: ConnectorProtocolDeps) {}

  private get sql(): SqlExecutor { return this.deps.sql; }

  // Tests shrink the browse/diff timeouts.
  setDirectoryBrowseTimeoutForTest(ms: number): void { this.directoryBrowseTimeoutMs = ms; }
  setWorkerDiffTimeoutForTest(ms: number): void { this.workerDiffTimeoutMs = ms; }
  setWorkerCheckpointTimeoutForTest(ms: number): void { this.workerCheckpointTimeoutMs = ms; }
  setRepoSkillTimeoutForTest(ms: number): void { this.repoSkillTimeoutMs = ms; }
  setWorktreeAuditTimeoutForTest(ms: number): void {
    this.worktreeAuditTimeoutMs = ms;
    this.worktreeCleanupTimeoutMs = ms;
  }

  handlePing(connection: Connection, raw: unknown): void {
    const parsed = PingMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const state = connection.state as ConnState | null;
    const device = state?.deviceId;
    const observeTakeovers = state?.ownerTakeover && device && this.deps.connFor(device)?.id === connection.id
      ? this.deps.ownerTakeovers?.heartbeat(device,parsed.data.takeovers) : undefined;
    connection.send(JSON.stringify({ t: "pong", re: parsed.data.id, observeTakeovers } satisfies PongMessage));
  }

  /** ADR-0021: live drain view read from the active connector connection state (survives DO hibernation). */
  getMachineDrainState(deviceId: string): { draining: boolean; drainingSince: number | null; reason: string | null } {
    const conn = this.deps.connFor(deviceId);
    const st = conn?.state as unknown as ConnState | null;
    if (!st || st.role === "web" || !st.draining) {
      return { draining: false, drainingSince: null, reason: null };
    }
    return {
      draining: true,
      drainingSince: typeof st.drainingSince === "number" ? st.drainingSince : null,
      reason: typeof st.drainingReason === "string" ? st.drainingReason : null,
    };
  }

  pressure(deviceId:string):Pressure {
    const state=this.deps.connFor(deviceId)?.state as ConnState|null;
    if (!state?.pressureAt || state.connEpoch===undefined || state.role==="web" ||
      state.pressureAt>Date.now()+10000 || Date.now()-state.pressureAt>300000) return "unknown";
    return state.pressure ?? "unknown";
  }

  private readonly statsReads=new Map<string,{deviceId:string;connectionId:string;finish:(v:MachineStatsResultMessage|null)=>void}>();
  machineStats(deviceId:string,signal:AbortSignal):Promise<MachineStatsResultMessage|null> {
    const conn=this.deps.connFor(deviceId);
    const state=conn?.state as ConnState|null;
    if (!conn || !state?.machineStats || state.deviceId!==deviceId || state.connEpoch===undefined ||
      this.statsReads.size>=8 || signal.aborted || [...this.statsReads.values()].some(p=>p.deviceId===deviceId) ||
      !this.sql`SELECT 1 FROM device WHERE deviceId=${deviceId} AND revoked=0`.length) return Promise.resolve(null);
    const id=ulid();
    return new Promise(resolve=>{
      const finish=(value:MachineStatsResultMessage|null)=>{
        if (!this.statsReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort",abort);
        resolve(value);
      };
      const abort=()=>finish(null);
      const timer=setTimeout(abort,6500);
      signal.addEventListener("abort",abort,{once:true});
      this.statsReads.set(id,{deviceId,connectionId:conn.id,finish});
      try { conn.send(JSON.stringify({t:"machine_stats",id})); } catch { abort(); }
    });
  }
  handleStats(connection:Connection,raw:unknown) {
    const parsed=MachineStatsResultMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const p=this.statsReads.get(parsed.data.re);
    if (!p || p.connectionId!==connection.id || this.deps.connFor(p.deviceId)?.id!==connection.id) return;
    p.finish(parsed.data);
  }

  isDeviceDraining(deviceId: string): boolean {
    return this.getMachineDrainState(deviceId).draining;
  }

  /** ADR-0021 Decision 1 & 3: handles Connector → Steward `machine_status` frames. */
  handleMachineStatus(connection: Connection, raw: unknown): void {
    const auth = connection.state as unknown as ConnState | null;
    if (!auth?.deviceId || auth.role === "web") {
      this.deps.sendError(connection, "unauthorized", "unauthenticated machine_status frame");
      return;
    }
    // ADR-0021 review SF-6: require completed handshake (`connEpoch`) and active device connection
    // so pre-handshake or superseded sockets cannot mutate draining state or forge upgrade notices.
    if (auth.connEpoch === undefined || this.deps.connFor(auth.deviceId)?.id !== connection.id) {
      this.deps.sendError(connection, "unauthorized", "stale or pre-handshake machine_status frame");
      return;
    }
    const parsed = MachineStatusMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.deps.sendError(connection, "bad_request", "invalid machine_status");
      return;
    }
    const msg = parsed.data;
    const wasDraining = auth.draining === true;
    const nextDrainingSince = msg.draining
      ? (msg.drainingSince ?? (wasDraining ? auth.drainingSince ?? Date.now() : Date.now()))
      : null;
    const nextReason = msg.draining ? (msg.reason ?? (wasDraining ? auth.drainingReason ?? null : null)) : null;
    connection.setState({
      ...auth,
      ...(msg.pressure && msg.pressureAt && msg.pressureAt<=Date.now()+10000 &&
        (!auth.pressureAt || auth.pressureAt>Date.now()+10000 || msg.pressureAt>=auth.pressureAt)
        ? {pressure:msg.pressure,pressureAt:msg.pressureAt}:{}),
      draining: msg.draining,
      drainingSince: nextDrainingSince,
      drainingReason: nextReason,
    } satisfies ConnState);

    if (msg.pressure && msg.pressure!==auth.pressure) this.deps.onPressureChanged?.();
    if (!msg.draining && (wasDraining || !msg.pressure)) {
      const released = this.releaseDrainHeldCommands(auth.deviceId, { wasDraining });
      if (wasDraining || released > 0) {
        void this.deps.onMachineOnline?.();
      }
    }
    if (wasDraining !== msg.draining) {
      this.deps.logChannel(
        "machine_drain_changed",
        `${auth.deviceId} draining=${msg.draining}${nextReason ? ` reason=${nextReason}` : ""}`,
      );
      this.deps.onMachineStatusChanged?.(auth.deviceId, msg.draining);
    }
    if (msg.updateAvailable) {
      void this.deps.onMachineUpdateAvailable?.(auth.deviceId, msg.updateAvailable);
    }
    if (msg.upgradeReport) {
      void this.deps.onMachineUpgradeReport?.(auth.deviceId, msg.upgradeReport);
    }
  }

  /** Clears `held` on commands held specifically for draining and kicks queued delivery for `deviceId`. */
  private releaseDrainHeldCommands(
    deviceId: string,
    opts: { deliverNow?: boolean; wasDraining?: boolean } = {},
  ): number {
    if (this.isDeviceDraining(deviceId)) return 0;
    const drainHeld = this.sql<{ cmdId: string }>`
      SELECT cmdId FROM outbox
      WHERE deviceId = ${deviceId} AND state = 'queued' AND held = 1 AND failReason = ${MACHINE_DRAINING_ERROR_CODE}
      ORDER BY cseq
    `;
    if (drainHeld.length > 0) {
      this.sql`
        UPDATE outbox
        SET held = 0, failReason = NULL
        WHERE deviceId = ${deviceId} AND state = 'queued' AND held = 1 AND failReason = ${MACHINE_DRAINING_ERROR_CODE}
      `;
    }
    if (opts.deliverNow === false) {
      return drainHeld.length;
    }
    // Review M9: Only reset/re-deliver unheld `sent` start_worker rows when transitioning OUT of drain
    // (`wasDraining === true`); routine online `draining: false` frames (e.g. daily updateAvailable)
    // must NOT clear MAX_SEND_ATTEMPTS / ack_timeout accounting on normal in-flight commands.
    const includeSent = opts.wasDraining === true ? 1 : 0;
    const deliverable = this.sql<{ cmdId: string; state: string; kind: string }>`
      SELECT cmdId, state, kind FROM outbox
      WHERE deviceId = ${deviceId} AND held = 0
        AND (state = 'queued' OR (${includeSent} = 1 AND state = 'sent' AND kind = 'start_worker'))
      ORDER BY cseq
    `;
    for (const row of deliverable) {
      if (row.state === "sent") {
        this.sql`UPDATE outbox SET state = 'queued', attempts = 0, sentAt = NULL, ackDeadline = NULL WHERE cmdId = ${row.cmdId} AND state = 'sent'`;
      }
      this.deps.deliver(row.cmdId);
    }
    return drainHeld.length;
  }

  /** ADR-0021 Decision 1 race guard: parks a `start_worker` rejected with `machine_draining` back
   *  into `queued` with `held = 1` and keeps the worker `queued` instead of `markStartFailed()`.
   *  Idempotent and strictly guarded against resurrecting terminal (`failed`/`done`/`expired`) rows (MF-10). */
  private parkStartForDraining(command: OutboxRow, cmdId: string): void {
    let parked = false;
    let threadId: string | null = null;
    this.deps.tx(() => {
      if (command.workerId) {
        const workerBefore = this.deps.ledger.workers.get(command.workerId);
        if (!workerBefore || (workerBefore.state !== "starting" && workerBefore.state !== "queued")) {
          return;
        }
      }
      this.sql`
        UPDATE outbox
        SET state = 'queued',
            held = 1,
            failReason = ${MACHINE_DRAINING_ERROR_CODE},
            notAfter = NULL,
            attempts = 0,
            sentAt = NULL,
            ackDeadline = NULL,
            result = NULL
        WHERE cmdId = ${cmdId}
          AND (
            state IN ('sent', 'accepted')
            OR (state = 'queued' AND (held = 0 OR COALESCE(failReason, '') != ${MACHINE_DRAINING_ERROR_CODE}))
          )
      `;
      parked = this.sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
      if (!parked) return;
      if (command.workerId) {
        if (!this.deps.ledger.workers.setQueuedForDrain(command.workerId)) {
          return;
        }
        const worker = this.deps.ledger.workers.get(command.workerId);
        if (worker) {
          threadId = worker.threadId;
          const machineName = this.deps.ledger.machines.get(command.deviceId)?.name ?? command.deviceId;
          this.deps.ledger.timeline.add(
            worker.threadId,
            "note",
            `机器「${machineName}」正在排水维护中，新任务 ${worker.workerId} 已暂挂排队，待维护完成后自动启动`,
            { cmdId, workerId: worker.workerId, deviceId: command.deviceId, code: MACHINE_DRAINING_ERROR_CODE },
          );
        }
      }
    });
    if (!parked) return;
    let transitionedToDraining = false;
    const conn = this.deps.connFor(command.deviceId);
    if (conn) {
      const st = conn.state as unknown as ConnState | null;
      if (st && st.role !== "web" && !st.draining) {
        transitionedToDraining = true;
        conn.setState({
          ...st,
          draining: true,
          drainingSince: Date.now(),
          drainingReason: st.drainingReason ?? MACHINE_DRAINING_ERROR_CODE,
        } satisfies ConnState);
      }
    }
    if (transitionedToDraining) {
      this.deps.onMachineStatusChanged?.(command.deviceId, true);
    }
    void this.deps.onStartHeldForDrain?.({
      cmdId,
      deviceId: command.deviceId,
      workerId: command.workerId,
      threadId,
    });
  }

  async handleHello(connection: Connection, raw: unknown): Promise<void> {
    const parsedHello = HelloMessageSchema.safeParse(raw);
    if (!parsedHello.success) {
      const auth = connection.state as unknown as ConnState | null;
      const issue = parsedHello.error.issues[0];
      const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
      const detail = issue ? `${path}${issue.message}` : "invalid hello";
      const reason = `invalid hello (${detail})`.slice(0, 120);
      const reqId = typeof (raw as { id?: unknown } | null)?.id === "string" ? (raw as { id: string }).id : undefined;
      if (auth?.deviceId) {
        this.deps.ledger.machines.recordDiagnostic(auth.deviceId, {
          code: "hello_rejected",
          message: reason,
          at: Date.now(),
          upgradeHint: true,
        });
      }
      this.deps.logChannel("hello_rejected", `${auth?.deviceId ?? "unknown"} ${reason}`);
      this.deps.sendError(connection, "bad_request", reason, reqId);
      connection.close(1008, reason);
      return;
    }
    const hello = parsedHello.data;
    if (!versionRangesOverlap(hello.protocol, PROTOCOL_VERSION)) {
      const auth = connection.state as unknown as ConnState | null;
      const targetDevice = auth?.deviceId ?? hello.deviceId;
      if (targetDevice) {
        this.deps.ledger.machines.recordDiagnostic(targetDevice, {
          code: "version_mismatch",
          message: `supported ${PROTOCOL_VERSION.min}-${PROTOCOL_VERSION.max}`,
          at: Date.now(),
          upgradeHint: true,
        });
      }
      connection.close(CloseCode.VERSION_MISMATCH, `supported ${PROTOCOL_VERSION.min}-${PROTOCOL_VERSION.max}`);
      return;
    }
    const auth = connection.state as unknown as ConnState | null;
    if (!auth?.deviceId || auth.deviceId !== hello.deviceId) {
      connection.close(CloseCode.UNAUTHORIZED, "device mismatch");
      return;
    }
    for (const other of this.deps.getConnections(`dev:${auth.deviceId}`)) {
      if (other.id === connection.id) continue;
      const otherEpoch = (other.state as unknown as ConnState | null)?.connEpoch ?? -1;
      if (hello.connEpoch <= otherEpoch) {
        connection.close(CloseCode.SUPERSEDED, "superseded by an existing connection");
        return;
      }
      other.close(CloseCode.SUPERSEDED, "superseded by a newer connection");
      this.deps.cancelDirectoryReadsForConnection(other.id, { ok: false, code: "machine_offline" });
    }
    connection.setState({
      deviceId: auth.deviceId,
      epoch: auth.epoch,
      keyId: auth.keyId,
      connEpoch: hello.connEpoch,
      directoryBrowse: hello.capabilities?.directoryBrowse === true,
      workerDiff: hello.capabilities?.workerDiff === true,
      reviewGuardV1: hello.capabilities?.reviewGuardV1 === true,
      workerCheckpoint: hello.capabilities?.workerCheckpoint === true,
      repoSkills: hello.capabilities?.repoSkills === true,
      worktreeAudit: hello.capabilities?.worktreeAudit === true,
      machineStats:hello.capabilities?.machineStats===true,
      pressure:hello.pressure, pressureAt:hello.pressureAt,
      localProbes: hello.capabilities?.localProbes === true,
      gitPrDiff: hello.capabilities?.gitPrDiff === true,
      patchRelay: hello.capabilities?.patchRelay === true,
      qualityGates: hello.capabilities?.qualityGates === true,
      premergeVerify: hello.capabilities?.premergeVerify === true,
      accountOps: hello.capabilities?.accountOps === true,
      inPlaceHandoff: hello.capabilities?.inPlaceHandoff === true,
      ownerTakeover: hello.capabilities?.ownerTakeover === true,
      artifactUpload: hello.capabilities?.artifactUpload === true,
      draining: hello.draining === true,
      drainingSince: hello.draining === true ? (hello.drainingSince ?? Date.now()) : null,
      drainingReason: hello.draining === true ? "reconnect_draining" : null,
    } satisfies ConnState);
    // hello is the machine/repo snapshot's source of truth (protocol §6.1, steward.md §2.2):
    // name, agents, limits, and the full repo list — removals included — land in the ledger.
    this.deps.ledger.machines.upsertFromHello(hello);
    this.deps.rearmNoticeDrain();
    const acks = Object.fromEntries(
      this.sql<{ workerId: string; upTo: number }>`
        SELECT wa.workerId, wa.upTo
        FROM worker_ack wa
        LEFT JOIN sh_worker w ON w.workerId = wa.workerId
        LEFT JOIN sh_deleted_worker d ON d.workerId = wa.workerId
        WHERE COALESCE(w.deviceId,d.deviceId,${auth.deviceId}) = ${auth.deviceId}
      `.map((row) => [row.workerId, row.upTo]),
    );
    // SERVER_KEY rotation (issue #27): the connection authenticated with a non-primary key —
    // hand the connector a fresh primary-key token so it can rekey without re-pairing. The
    // connector persists it for reconnects; once every machine has reconnected once, the
    // operator can drop SERVER_KEY_PREVIOUS.
    const [primary] = await this.deps.serverKeys();
    const rotatedToken = primary && auth.keyId !== primary.id ? await mintToken(primary, auth.deviceId, auth.epoch) : undefined;
    // ADR-0021 review SF-6: guard against this socket being superseded or closed during the awaits above.
    if (connection.readyState !== WebSocket.OPEN || this.deps.connFor(auth.deviceId)?.id !== connection.id) {
      return;
    }
    const quietPolicy = this.deps.ledger.quietPolicy.get();
    const welcome: WelcomeMessage = {
      t: "welcome",
      re: hello.id,
      protocol: PROTOCOL_VERSION.max,
      serverTime: Date.now(),
      sessionId: ulid(),
      acks,
      limits: { maxMessageBytes: DEFAULT_CONNECTOR_MAX_MESSAGE_BYTES, batchMs: 250, batchEvents: 50 },
      features: {
        machineStatus: true,
        ...(this.deps.mediaUpload?{mediaUpload:true}:{}),
        ...(quietPolicy.enabled
          ? {
              quietHours: {
                enabled: true,
                timeZone: quietPolicy.timeZone,
                startHour: quietPolicy.startHour,
                endHour: quietPolicy.endHour,
              },
            }
          : {}),
      },
      ...(rotatedToken ? { token: rotatedToken } : {}),
    };
    connection.send(JSON.stringify(welcome));
    // Reconciliation (protocol §6.1): the connector reports the states of commands that never
    // settled (e.g. `ambiguous` after a crash mid-sending). Settle the matching outbox rows;
    // ambiguous rows are never re-delivered (§4.2) — the steward is woken to ask (issue #15).
    for (const pending of hello.pendingAcks) {
      const command = this.sql<{ deviceId: string }>`SELECT deviceId FROM outbox WHERE cmdId = ${pending.cmdId}`[0];
      if (command?.deviceId !== auth.deviceId) continue;
      if (pending.state === "ambiguous") {
        // pr_worker rows route to the consent gate's own deterministic answer inside
        // (issue #21); every other kind gets #15's wake-to-ask.
        this.markCommandAmbiguous(pending.cmdId, "hello.pendingAcks");
      } else if (pending.state === "done" || pending.state === "failed") {
        // The connector resolved the command from session-tail evidence before connecting:
        // settle the row from the snapshot (its stored result rode hello as a duplicate-ack
        // payload; here the state is what matters). A recovered not_delivered surfaces like
        // any delivery failure — except start_worker, whose worker-break event (emitted by
        // the connector's own §9.1 reconciliation) already tells the user.
        this.sql`
          UPDATE outbox
          SET state = ${pending.state},
              result = COALESCE(result, ${pending.code ? JSON.stringify({ code: pending.code }) : null})
          WHERE cmdId = ${pending.cmdId} AND state NOT IN ('done', 'failed', 'expired', 'ambiguous')
        `;
        const changed = this.sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
        if (changed) {
          this.settleCleanupWorktree(pending.cmdId, pending.state === "done", pending.code ?? null, null);
        }
        if (changed && pending.state === "failed" && pending.code === "handoff_source_missing") {
          const row = this.sql<{ workerId: string | null; kind: string }>`
            SELECT workerId, kind FROM outbox WHERE cmdId = ${pending.cmdId}
          `[0];
          if (row?.kind === "start_worker" && row.workerId) {
            void this.deps.onHandoffSourceMissing?.(row.workerId);
          }
        } else if (changed && pending.state === "failed" && pending.code === "not_delivered") {
          const row = this.sql<{ workerId: string | null; kind: string }>`
            SELECT workerId, kind FROM outbox WHERE cmdId = ${pending.cmdId}
          `[0];
          if (row?.workerId && row.kind !== "start_worker") {
            this.noteCommandAttention(pending.cmdId, "not_delivered");
          }
        }
      }
    }
    // ADR-0021 Decision 1: when a machine reconnects without draining, clear `held` on rows that
    // were held for draining BEFORE queued-start replay so they deliver cleanly on this hello.
    if (hello.draining !== true) {
      this.releaseDrainHeldCommands(auth.deviceId, { deliverNow: false });
    }
    // protocol §6.1: hello re-delivers every queued/sent command; "waited" start_workers
    // (their notAfter cleared by the owner's wait) are queued for exactly this moment.
    const before = new Set(
      this.sql<{ cmdId: string }>`
        SELECT cmdId FROM outbox WHERE deviceId = ${auth.deviceId} AND state = 'queued' AND kind = 'start_worker' AND held = 0 AND notAfter IS NULL
      `.map((r) => r.cmdId),
    );
    if (hello.capabilities?.ownerTakeover) this.deps.ownerTakeovers?.heartbeat(auth.deviceId,[],true);
    this.redeliverOutbox(auth.deviceId);
    this.queueWaitedStartNotices(auth.deviceId, before);
    // A reconnect is also the natural catch-up point for events persisted but not yet reduced
    // (crash between the events_ack and the reducer, protocol §4.3): drain, then notify.
    this.applyLedgerEvents();
    // Reconciliation against hello.workers (issue #12, connector-pi.md §9.1 step 4): with the
    // pending events drained first, the gate inside (lastSeq <= processedUpTo) means this only
    // fires for workers whose event stream cannot tell the story anymore. Timeline, no push.
    this.deps.ledger.workers.reconcileFromSnapshot(auth.deviceId, hello.workers);
    // Review finding 4 (issue #10): a snapshot-only broken verdict (a caught-up inbox — the
    // exact case reconciliation exists for) queues a failure push and a wake that the
    // applied>0-gated drains above never see. Reconcile-side effects drain unconditionally.
    void this.deps.drainNotifications();
    void this.deps.drainWakes();
    // The machine is back (or fresh workers appeared): the maintenance alarm must be live
    // for whatever is running now (issue #13).
    this.deps.armWorkerSweeps();
    // N7: recover any pending_review / premerging orchestration waiting on this machine's reconnect.
    void this.deps.onMachineOnline?.();
  }

  // protocol §4.2 + ADR-0001 (spike bug 10): hello redelivers queued, sent, AND
  // ack-timeout-failed commands — a silently-dead downlink must not permanently lose a
  // command just because its ack deadline happened to expire before the reconnect.
  private redeliverOutbox(deviceId: string): void {
    this.sql`
      UPDATE outbox SET state = 'queued', attempts = 0, failReason = NULL
      WHERE deviceId = ${deviceId} AND state = 'failed' AND failReason = 'ack_timeout'
    `;
    const draining = this.isDeviceDraining(deviceId);
    const pending = this.sql<{ cmdId: string; kind: string; held: number; workerId: string | null }>`
      SELECT cmdId, kind, held, workerId FROM outbox WHERE deviceId = ${deviceId} AND state IN ('queued', 'sent') ORDER BY cseq
    `;
    for (const row of pending) {
      if (isTakeoverCommand(row.kind)) continue; // wait for a read-only status reply
      if (row.kind === "start_worker" && row.cmdId.startsWith("takeover-review:") &&
          !this.deps.ownerTakeovers?.capable(deviceId)) continue;
      // ADR-0021 Decision 1 + review SF-7: queued-start replay on reconnect skips a draining machine
      // AND promotes any unheld `start_worker` into standard drain-hold (`notAfter = NULL`) so a
      // 15–30m drain never kills it with `not_after` or `ack_timeout`.
      if (draining && row.kind === "start_worker") {
        if (!row.held) {
          this.sql`
            UPDATE outbox
            SET state = 'queued', held = 1, failReason = ${MACHINE_DRAINING_ERROR_CODE},
                notAfter = NULL, attempts = 0, sentAt = NULL, ackDeadline = NULL
            WHERE cmdId = ${row.cmdId} AND state IN ('queued', 'sent') AND held = 0
          `;
          if (row.workerId) {
            this.deps.ledger.workers.setQueuedForDrain(row.workerId);
          }
        }
        continue;
      }
      this.deps.deliver(row.cmdId);
    }
  }

  /** The "runs on reconnect with a notice" half of protocol §7.3: a start_worker whose
   *  notAfter the owner's wait cleared was queued only for the machine's return — its
   *  delivery at this hello is exactly the promised moment, so the notice follows it out. */
  private queueWaitedStartNotices(deviceId: string, before: Set<string>): void {
    const delivered = this.sql<{ cmdId: string; workerId: string }>`
      SELECT cmdId, workerId FROM outbox WHERE deviceId = ${deviceId} AND state = 'sent' AND kind = 'start_worker' AND held = 0
    `;
    for (const row of delivered) {
      if (!before.has(row.cmdId)) continue;
      const worker = this.deps.ledger.workers.get(row.workerId);
      if (!worker || worker.state !== "starting") continue;
      this.deps.ledger.notifications.queue(`waited:${row.cmdId}`, "waited_started", worker.threadId, worker.workerId);
    }
    void this.deps.drainNotifications();
  }

  handleCmdAck(deviceId: string | undefined, raw: unknown): void {
    const parsed = CmdAckMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const ack = parsed.data;
    const row = this.sql<OutboxRow>`SELECT * FROM outbox WHERE cmdId = ${ack.re}`[0];
    if (!row || row.deviceId !== deviceId) return;
    if (isTakeoverCommand(row.kind) && ack.status !== "accepted") {
      if (ack.status === "duplicate" && ack.result?.ok) this.deps.ownerTakeovers?.result(deviceId,ack.re,ack.result.data);
      return;
    }
    if (ack.status === "accepted") {
      this.sql`UPDATE outbox SET state = 'accepted' WHERE cmdId = ${ack.re} AND state IN ('sent', 'queued')`;
      this.deps.relayWebCmd(ack.re, ack, false);
    } else if (ack.status === "duplicate") {
      if (ack.result) {
        if (row.kind === "register_repo") return this.settleDirectoryRegistration(row, ack.result);
        const dupErr = (ack.result.error ?? {}) as { code?: unknown; message?: unknown };
        const dupCode = typeof dupErr.code === "string" ? dupErr.code : null;
        if (!ack.result.ok && row.kind === "start_worker" && dupCode === MACHINE_DRAINING_ERROR_CODE) {
          this.parkStartForDraining(row, ack.re);
          return;
        }
        this.sql`
          UPDATE outbox SET state = ${ack.result.ok ? "done" : "failed"}, result = ${JSON.stringify(ack.result)}
          WHERE cmdId = ${ack.re}
        `;
        this.settleCleanupWorktree(
          ack.re,
          ack.result.ok,
          dupCode,
          typeof dupErr.message === "string" ? dupErr.message : null,
        );
        if (!ack.result.ok && row.kind === "start_worker" && row.workerId && dupCode === "handoff_source_missing") {
          void this.deps.onHandoffSourceMissing?.(row.workerId);
        }
        this.deps.relayWebCmd(ack.re, ack, true);
      } else {
        this.sql`UPDATE outbox SET state = 'accepted' WHERE cmdId = ${ack.re} AND state IN ('sent', 'queued')`;
        this.deps.relayWebCmd(ack.re, ack, false);
      }
    } else if (ack.status === "rejected") {
      if (row.kind === "register_repo") return this.settleDirectoryRegistration(row, { ok: false, error: { code: ack.code ?? "registration_failed" } });
      if (row.kind === "start_worker" && ack.code === MACHINE_DRAINING_ERROR_CODE) {
        this.parkStartForDraining(row, ack.re);
        return;
      }
      this.sql`
        UPDATE outbox SET state = 'failed', failReason = 'rejected', result = ${JSON.stringify({ code: ack.code ?? null })}
        WHERE cmdId = ${ack.re}
      `;
      this.settleCleanupWorktree(ack.re, false, ack.code ?? null, null);
      if (row.kind === "start_worker" && row.workerId && ack.code === "handoff_source_missing") {
        void this.deps.onHandoffSourceMissing?.(row.workerId);
      } else {
        this.noteCommandFailure(ack.re, `连接器拒绝（${ack.code ?? "未知原因"}）`);
      }
      this.deps.relayWebCmd(ack.re, ack, true);
    } else if (ack.status === "ambiguous") {
      // protocol §4.2: a crash during `sending`, undecidable — no automatic re-send. The row
      // is marked ambiguous; #15 wakes the steward to ask, except pr_worker rows, which the
      // consent gate answers deterministically (issue #21).
      this.markCommandAmbiguous(ack.re, "cmd_ack");
      this.deps.relayWebCmd(ack.re, ack, true);
    }
  }

  handleCmdResult(deviceId: string | undefined, raw: unknown): void {
    const parsed = CmdResultMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const result = parsed.data;
    if (result.re.startsWith("status:") || result.re.startsWith("takeover:")) {
      this.deps.ownerTakeovers?.result(deviceId,result.re,result.ok ? result.data : null);
      return;
    }
    const command = this.sql<OutboxRow>`SELECT * FROM outbox WHERE cmdId = ${result.re}`[0];
    if (!command || command.deviceId !== deviceId) return;
    if (command.kind === "register_repo") return this.settleDirectoryRegistration(command, result);
    // ADR-0021 Decision 1 race guard: a `start_worker` that raced into a draining Connector
    // returns `machine_draining` — park it back in `queued` with `held = 1` instead of breaking it.
    if (!result.ok && command.kind === "start_worker") {
      const errObj = (result.error ?? {}) as { code?: unknown };
      if (errObj.code === MACHINE_DRAINING_ERROR_CODE) {
        this.parkStartForDraining(command, result.re);
        return;
      }
    }
    const wasFailed = this.sql<{ state: string }>`SELECT state FROM outbox WHERE cmdId = ${result.re}`[0]?.state === "failed";
    this.sql`
      UPDATE outbox SET state = ${result.ok ? "done" : "failed"}, result = ${JSON.stringify(result.ok ? result.data ?? null : result.error ?? null)}
      WHERE cmdId = ${result.re}
    `;
    this.deps.relayWebCmd(result.re, result, true);
    if (result.ok) {
      this.settleCleanupWorktree(result.re, true, null, null);
      // Review finding 4 (#57): a pr_worker settles with the URL even when its pr_created
      // event was lost (the connector's emit raced a shutdown). This backstop delivers the
      // card from the command result; idempotent against the event path — whichever lands
      // first wins, the other no-ops on the already-set url (so redeliveries are free).
      const row = this.sql<{ workerId: string | null; kind: string }>`
        SELECT workerId, kind FROM outbox WHERE cmdId = ${result.re}
      `[0];
      const data = (result.data ?? {}) as { url?: unknown; branch?: unknown };
      if (row?.kind === "pr_worker" && row.workerId && typeof data.url === "string" && data.url !== "") {
        if (this.deps.ledger.prConsent.settleFromCommand(result.re, data.url, typeof data.branch === "string" ? data.branch : "")) {
          void this.deps.drainNotifications();
        }
      }
      return;
    }
    if (!wasFailed) {
      const error = (result.error ?? {}) as { code?: unknown; message?: unknown };
      const code = typeof error.code === "string" ? error.code : null;
      this.settleCleanupWorktree(
        result.re,
        false,
        code,
        typeof error.message === "string" ? error.message : null,
      );
      if (command.kind === "start_worker" && command.workerId && code === "handoff_source_missing") {
        void this.deps.onHandoffSourceMissing?.(command.workerId);
      } else {
        const reason = [code, typeof error.message === "string" ? error.message : null]
          .filter((part): part is string => part !== null)
          .join("：") || "未知原因";
        this.noteCommandFailure(result.re, reason);
        // Issue #15: two failure classes carry their own user-facing story — a session the
        // owner is using at the keyboard (§10), and an instruction the connector provably
        // never delivered (§6.3 recovery). Both land on the timeline and wake the steward;
        // the ordinary tool says the delivery happened, so silence would mislead.
        if (code === "session_in_use" || code === "not_delivered") {
          this.noteCommandAttention(result.re, code);
        }
      }
    }
  }

  private settleCleanupWorktree(
    cmdId: string,
    ok: boolean,
    code: string | null,
    message: string | null,
  ): void {
    const row = this.sql<{ workerId: string | null; kind: string }>`
      SELECT workerId, kind FROM outbox WHERE cmdId = ${cmdId}
    `[0];
    if (!row || row.kind !== "cleanup_worktree" || !row.workerId) return;
    const worker = this.deps.ledger.workers.get(row.workerId);
    if (!worker) return;
    if (ok || code === "no_worktree" || code === "not_found") {
      if (worker.worktreeStatus !== "cleaned") {
        this.deps.ledger.workers.setWorktreeStatus(worker.workerId, "cleaned");
        this.deps.ledger.timeline.add(
          worker.threadId,
          "note",
          `已清理工作树 ${worker.workerId}${worker.branch ? `（分支 ${worker.branch}）` : ""}`,
          { cmdId, workerId: row.workerId, cleaned: true },
        );
      }
      return;
    }
    if (worker.worktreeStatus !== "cleanup_blocked") {
      this.deps.ledger.workers.setWorktreeStatus(worker.workerId, "cleanup_blocked");
      const detail = [code, message].filter((p): p is string => Boolean(p)).join("：");
      this.deps.ledger.timeline.add(
        worker.threadId,
        "note",
        `工作树清理被拦截（${detail || "存在未提交或未合并变更"}）：已保留工作树目录`,
        { cmdId, workerId: row.workerId, cleanupBlocked: true, code },
      );
    }
  }

  private settleDirectoryRegistration(row: OutboxRow, result: CmdResult): void {
    if (row.state === "done" || row.state === "expired" || row.state === "ambiguous" || (row.state === "failed" && row.failReason !== "ack_timeout")) return;
    const parsed = RegisterRepoResultSchema.safeParse(result.data);
    if (result.ok && parsed.success) {
      this.deps.ledger.repos.recordRegistration(row.deviceId, parsed.data.repo);
      this.sql`UPDATE outbox SET state = 'done', result = ${JSON.stringify(parsed.data)}, failReason = NULL WHERE cmdId = ${row.cmdId}`;
    } else {
      const error = result.error;
      const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "registration_failed";
      this.sql`UPDATE outbox SET state = 'failed', result = ${JSON.stringify({ code })}, failReason = 'registration_failed' WHERE cmdId = ${row.cmdId}`;
    }
  }

  /** A delivery-class failure the user should hear about even without the LLM's help: a
   *  deterministic timeline note plus a wake (the steward relays/asks). Idempotent on the
   *  cmdId through the wake's dedupeKey. */
  private noteCommandAttention(cmdId: string, code: string): void {
    const row = this.sql<{ workerId: string | null; kind: string; payload: string }>`
      SELECT workerId, kind, payload FROM outbox WHERE cmdId = ${cmdId}
    `[0];
    if (!row || !row.workerId) return;
    const worker = this.deps.ledger.workers.get(row.workerId);
    if (!worker) return;
    const instruction = commandInstruction(row.kind, row.payload);
    // The instruction is model- or user-authored text: marker-escape it everywhere it is
    // embedded (the ⟦…⟧ policy every wake builder follows — review #48 finding 5).
    const safe = escapeMarkers(instruction);
    const text =
      code === "session_in_use"
        ? `「${safe}」没有送达：这个会话此刻正被机器上的另一个 pi 进程使用（可能是本人在键盘上继续）。`
        : `「${safe}」没有送达：连接器在投递前重启了，worker 从未收到这条指令。`;
    this.deps.ledger.timeline.add(worker.threadId, "note", text, { cmdId, workerId: row.workerId, code });
    if (cmdId.startsWith("readonly:") || isDirectReadonlyWorker(worker)) return;
    this.deps.ledger.wakes.queue(
      "event",
      `attention:${cmdId}`,
      commandAttentionWakeText({
        threadId: worker.threadId,
        workerId: worker.workerId,
        kind: row.kind,
        instruction: safe,
        code,
        detail: text,
      }),
      { priority: "high", autoHops: (this.deps.ledger.threads.get(worker.threadId)?.autoHops ?? 0) + 1, threadId: worker.threadId },
    );
    void this.deps.drainWakes();
  }

  // A start_worker the connector could not run: the worker lands `broken`, the failure reaches
  // the timeline + the user deterministically (there is no LLM to relay it in M1). Idempotent
  // on the cmdId — cmd_result redeliveries re-run this handler. `stageHint` (issue #21) lets
  // callers without a settled result pick the pr_failed card's stage (the idle sweep's
  // timeout is a *delivery* failure, not an execution one).
  noteCommandFailure(cmdId: string, reason: string, stageHint?: string): void {
    const row = this.sql<{ workerId: string | null; kind: string }>`
      SELECT workerId, kind FROM outbox WHERE cmdId = ${cmdId}
    `[0];
    if (!row || !row.workerId) return;
    // A failed resume send (issue #8): revert the resume-pending `starting` back to idle —
    // the session itself is intact — and push the failure to the user.
    if (row.kind === "send" && this.deps.ledger.workers.markResumeFailed(row.workerId, cmdId, reason)) {
      void this.deps.drainNotifications();
      return;
    }
    // A pr_worker that never succeeded (issue #21): the connector's own failures arrive as
    // pr_failed events (which call the same sink — the first one wins, no double card); this
    // path covers rejections at the door and results the event stream already reported.
    if (row.kind === "pr_worker") {
      // Review finding 3: the result's error code carries the connector's classification —
      // map it back so the card keeps the stage-specific fix even when this path wins the
      // race against the pr_failed event (fail() dedupes whichever lands second).
      const resultRaw = this.sql<{ result: string | null }>`SELECT result FROM outbox WHERE cmdId = ${cmdId}`[0]?.result;
      let code: string | null = null;
      let message: string | null = null;
      try {
        const parsed = resultRaw ? (JSON.parse(resultRaw) as { code?: unknown; message?: unknown }) : null;
        if (typeof parsed?.code === "string") code = parsed.code;
        if (typeof parsed?.message === "string" && parsed.message !== "") message = parsed.message;
      } catch {
        // result unreadable — the generic reason stands
      }
      const stage = stageHint ?? PR_ERROR_CODE_TO_STAGE[code ?? ""] ?? "command";
      if (this.deps.ledger.prConsent.fail({ workerId: row.workerId, cmdId, stage, message: message ?? reason })) {
        void this.deps.drainNotifications();
      }
      return;
    }
    if (row.kind !== "start_worker") return;
    if (this.deps.ledger.workers.markStartFailed(row.workerId, cmdId, reason)) {
      void this.deps.drainNotifications();
      void this.deps.onWorkerStartFailed?.(row.workerId);
    }
  }

  /** Issue #15 / protocol §4.2: the connector reported a command `ambiguous` (a crash during
   *  `sending` — delivery unknowable). Mark the outbox row ambiguous (never re-sent) and wake
   *  the steward to ask the user; idempotent on the cmdId via the wake's dedupeKey.
   *  Exception: a pr_worker routes to the consent gate's own deterministic answer (issue #21,
   *  review finding 2) — an "ask the user" wake would only second-guess the card that already
   *  tells them exactly what to do (check the repo, re-tap to retry). */
  markCommandAmbiguous(cmdId: string, via: string): void {
    // Idempotency gate: the wake/note fire only when this call actually transitioned the
    // row (duplicate cmd_acks and repeated hellos find it already ambiguous).
    this.sql`
      UPDATE outbox SET state = 'ambiguous' WHERE cmdId = ${cmdId} AND state NOT IN ('done', 'failed', 'expired', 'ambiguous')
    `;
    const changed = this.sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    if (!changed) return;
    const row = this.sql<{ workerId: string | null; kind: string; payload: string }>`
      SELECT workerId, kind, payload FROM outbox WHERE cmdId = ${cmdId}
    `[0];
    if (!row || !row.workerId) return;
    if (row.kind === "pr_worker") {
      this.markPrWorkerAmbiguous(row.workerId, cmdId);
      return;
    }
    const worker = this.deps.ledger.workers.get(row.workerId);
    if (!worker || this.deps.ledger.threads.get(worker.threadId)?.deleting) return;
    const ticket=this.deps.ledger.consults.forWorker(worker.workerId);
    if (ticket || cmdId.startsWith("advisor-reply:")) {
      if (ticket) this.deps.ledger.consults.hold(ticket.requestId);
      this.deps.ledger.timeline.add(worker.threadId,"note","会诊命令投递结果未知，不自动重发。",{cmdId,workerId:worker.workerId});
      return;
    }
    const instruction = escapeMarkers(commandInstruction(row.kind, row.payload));
    this.deps.ledger.timeline.add(
      worker.threadId,
      "note",
      `命令结果不确定（${via}）：连接器在投递「${instruction}」时崩溃，无法判断 worker 是否已收到。不会自动重发。`,
      { cmdId, workerId: row.workerId, ambiguous: true },
    );
    if (cmdId.startsWith("readonly:") || isDirectReadonlyWorker(worker)) return;
    this.deps.ledger.wakes.queue(
      "event",
      `ambiguous:${cmdId}`,
      ambiguousWakeText({ thread: this.deps.ledger.threads.get(worker.threadId), worker, cmdId, kind: row.kind, instruction }),
      { priority: "high", autoHops: (this.deps.ledger.threads.get(worker.threadId)?.autoHops ?? 0) + 1, threadId: worker.threadId },
    );
    void this.deps.drainWakes();
  }

  /**
   * The consent gate's ambiguous answer (issue #21, review finding 2 of #57): an ambiguous
   * pr_worker must not wedge the consent row in "in flight" forever. The outcome is
   * undecidable — the PR may or may not exist — which is itself an answer the owner needs;
   * a later replayed pr_created (persist-first §11.3) heals the row with the URL. fail() is
   * idempotent, so the duplicate hello/pendingAck redeliveries are free.
   */
  private markPrWorkerAmbiguous(workerId: string, cmdId: string): void {
    if (
      this.deps.ledger.prConsent.fail({
        workerId,
        cmdId,
        stage: "ambiguous",
        message: "连接器在执行中途失联，PR 是否已创建无法确定",
      })
    ) {
      void this.deps.drainNotifications();
    }
  }

  // Deleted workers retain only device ownership and contiguous delivery watermarks.
  // Represent an out-of-order tail by ranges, never by the discarded event body.
  private acknowledgeDeleted(connection: Connection, workerId: string, from: number, to: number) {
    const upTo = this.deps.tx(() => {
      this.sql`INSERT OR IGNORE INTO worker_ack(workerId,upTo,processedUpTo) VALUES(${workerId},0,0)`;
      this.sql`INSERT OR IGNORE INTO event_gap(workerId,fromSeq,toSeq,recordedAt)
        VALUES(${workerId},${from},${to},${Date.now()})`;
      const through = this.advanceWorkerAckUpTo(workerId);
      this.sql`UPDATE worker_ack SET processedUpTo=${through} WHERE workerId=${workerId}`;
      this.sql`DELETE FROM event_gap WHERE workerId=${workerId} AND toSeq<=${through}`;
      return through;
    });
    connection.send(JSON.stringify({t:"events_ack",workerId,upTo} satisfies EventsAckMessage));
    if (upTo < from) connection.send(JSON.stringify({t:"resync",workerId,from:upTo+1} satisfies ResyncMessage));
  }

  handleEvents(connection: Connection, raw: unknown): void {
    const auth = connection.state as unknown as ConnState | null;
    if (!auth?.deviceId) {
      this.deps.sendError(connection, "unauthorized", "unauthenticated events frame");
      return;
    }
    const parsed = EventsMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.deps.sendError(connection, "bad_request", "invalid events");
      return;
    }
    const touched = new Set<string>();
    let rejectedCrossDevice = false;
    for (const event of parsed.data.batch) {
      const deleted = this.sql<{deviceId:string}>`SELECT deviceId FROM sh_deleted_worker WHERE workerId=${event.workerId}`[0];
      if (deleted) {
        if (deleted.deviceId !== auth.deviceId) rejectedCrossDevice = true;
        else this.acknowledgeDeleted(connection, event.workerId, event.seq, event.seq);
        continue;
      }
      const worker = this.deps.ledger.workers.get(event.workerId);
      if (worker && worker.deviceId !== auth.deviceId) {
        this.deps.logChannel(
          "cross_device_event_rejected",
          `from=${auth.deviceId} owner=${worker.deviceId} worker=${event.workerId} seq=${event.seq} type=${event.type}`,
        );
        rejectedCrossDevice = true;
        continue;
      }
      const exists = this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM event_inbox WHERE workerId = ${event.workerId} AND seq = ${event.seq}
      `[0]!.n;
      if (!exists) {
        this.sql`
          INSERT INTO event_inbox (workerId, seq, payload, receivedAt) VALUES (${event.workerId}, ${event.seq}, ${JSON.stringify(event)}, ${Date.now()})
        `;
      }
      touched.add(event.workerId);
    }
    if (rejectedCrossDevice) {
      this.deps.sendError(connection, "forbidden", "event worker belongs to another device", parsed.data.id);
    }
    if (touched.size === 0) return;
    for (const workerId of touched) {
      this.sql`INSERT OR IGNORE INTO worker_ack (workerId, upTo) VALUES (${workerId}, 0)`;
      // advance the cumulative ack through every contiguous seq already received or covered by a persisted gap
      const upTo = this.advanceWorkerAckUpTo(workerId);
      connection.send(JSON.stringify({ t: "events_ack", workerId, upTo } satisfies EventsAckMessage));
      const gapCount = this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM event_inbox WHERE workerId = ${workerId} AND seq > ${upTo + 1}
      `[0]!.n;
      if (gapCount > 0) {
        connection.send(JSON.stringify({ t: "resync", workerId, from: upTo + 1 } satisfies ResyncMessage));
      }
    }
    // Persisted and acked above; now reduce into the ledger (protocol §4.3 keeps the two
    // decoupled — a crash here leaves the rows pending for the next wake's catch-up).
    this.applyLedgerEvents();
    for (const workerId of touched) {
      const worker = this.deps.ledger.workers.get(workerId);
      if (!worker?.lastEventGap) continue;
      const ack = this.sql<{ upTo: number; processedUpTo: number }>`
        SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ${workerId}
      `[0];
      if (!ack || ack.upTo <= worker.lastEventGap.to || ack.processedUpTo < ack.upTo) continue;
      const remainingGap = this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM event_inbox WHERE workerId = ${workerId} AND seq > ${ack.upTo}
      `[0]?.n ?? 0;
      const unconsumedGaps = this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM event_gap WHERE workerId = ${workerId} AND toSeq > ${ack.processedUpTo}
      `[0]?.n ?? 0;
      if (remainingGap === 0 && unconsumedGaps === 0) {
        this.deps.ledger.workers.clearEventGap(workerId);
      }
    }
  }

  private advanceWorkerAckUpTo(workerId: string): number {
    for (;;) {
      const upTo = this.sql<{ upTo: number }>`SELECT upTo FROM worker_ack WHERE workerId = ${workerId}`[0]!.upTo;
      const nextSeq = upTo + 1;
      const hasInbox = this.sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM event_inbox WHERE workerId = ${workerId} AND seq = ${nextSeq}
      `[0]!.n;
      if (hasInbox > 0) {
        this.sql`UPDATE worker_ack SET upTo = ${nextSeq} WHERE workerId = ${workerId}`;
        continue;
      }
      const coveringMax =
        this.sql<{ maxTo: number | null }>`
          SELECT MAX(toSeq) AS maxTo
          FROM event_gap
          WHERE workerId = ${workerId} AND fromSeq <= ${nextSeq} AND toSeq >= ${nextSeq}
        `[0]?.maxTo ?? null;
      if (coveringMax !== null && coveringMax >= nextSeq) {
        this.sql`UPDATE worker_ack SET upTo = ${coveringMax} WHERE workerId = ${workerId} AND upTo < ${coveringMax}`;
        continue;
      }
      return upTo;
    }
  }

  /**
   * Protocol §4.3 (F9): the connector's local log already evicted [from..to] (size cap) and can
   * never replay them. Validate ownership, advance worker_ack monotonically past `to` (plus any
   * contiguous post-gap events already buffered in event_inbox), record one timeline notice, ack
   * the connector so it stops resending, and immediately apply buffered post-gap events.
   */
  handleEventsGap(connection: Connection, raw: unknown): void {
    const auth = connection.state as unknown as ConnState | null;
    if (!auth?.deviceId) {
      this.deps.sendError(connection, "unauthorized", "unauthenticated events_gap frame");
      return;
    }
    const parsed = EventsGapMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.deps.sendError(connection, "bad_request", "invalid events_gap");
      return;
    }
    const { workerId, from, to } = parsed.data;
    if (from < 1 || to < from) {
      this.deps.sendError(connection, "bad_request", "invalid events_gap range");
      return;
    }
    const deleted = this.sql<{deviceId:string}>`SELECT deviceId FROM sh_deleted_worker WHERE workerId=${workerId}`[0];
    if (deleted) {
      if (deleted.deviceId !== auth.deviceId) this.deps.sendError(connection, "forbidden", "event worker belongs to another device");
      else this.acknowledgeDeleted(connection, workerId, from, to);
      return;
    }
    const worker = this.deps.ledger.workers.get(workerId);
    if (worker && worker.deviceId !== auth.deviceId) {
      this.deps.logChannel(
        "cross_device_event_rejected",
        `from=${auth.deviceId} owner=${worker.deviceId} worker=${workerId} type=events_gap range=${from}..${to}`,
      );
      this.deps.sendError(connection, "forbidden", "event worker belongs to another device");
      return;
    }

    // Persist the accepted evicted range AND advance cumulative worker_ack.upTo atomically
    // BEFORE sending events_ack. That way, if reducing a buffered event inside [from..to]
    // fails transiently (or the DO restarts), the remaining gap survives in SQLite and later
    // applyPendingEvents() / maintenance passes still drain past it cleanly.
    const finalUpTo = this.deps.tx(() => {
      this.sql`INSERT OR IGNORE INTO worker_ack (workerId, upTo, processedUpTo) VALUES (${workerId}, 0, 0)`;
      const current = this.sql<{ upTo: number; processedUpTo: number }>`
        SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ${workerId}
      `[0]!;
      if (to > current.processedUpTo) {
        this.sql`
          INSERT OR IGNORE INTO event_gap (workerId, fromSeq, toSeq, recordedAt)
          VALUES (${workerId}, ${from}, ${to}, ${Date.now()})
        `;
      }
      return this.advanceWorkerAckUpTo(workerId);
    });
    connection.send(JSON.stringify({ t: "events_ack", workerId, upTo: finalUpTo } satisfies EventsAckMessage));

    const remainingGapCount = this.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM event_inbox WHERE workerId = ${workerId} AND seq > ${finalUpTo + 1}
    `[0]!.n;
    if (remainingGapCount > 0) {
      connection.send(JSON.stringify({ t: "resync", workerId, from: finalUpTo + 1 } satisfies ResyncMessage));
    }

    this.applyLedgerEvents();
  }

  /**
   * Feature F4: owner-initiated worker event reconciliation. Sends an explicit `resync` frame
   * from `upTo + 1` when the machine is online and immediately drains any buffered inbox events.
   */
  reconcileWorker(workerId: string): {
    ok: boolean;
    status: "resync_sent" | "machine_offline";
    workerId: string;
    from?: number;
    upTo: number;
    processedUpTo: number;
    applied?: number;
  } {
    const worker = this.deps.ledger.workers.get(workerId);
    if (!worker) throw new WorkspaceError("not_found", 404);
    const ack = this.sql<{ upTo: number; processedUpTo: number }>`
      SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ${workerId}
    `[0] ?? { upTo: 0, processedUpTo: 0 };
    const conn = this.deps.connFor(worker.deviceId);
    if (!conn) {
      return {
        ok: false,
        status: "machine_offline",
        workerId,
        upTo: ack.upTo,
        processedUpTo: ack.processedUpTo,
      };
    }
    const from = ack.upTo + 1;
    conn.send(JSON.stringify({ t: "resync", workerId, from } satisfies ResyncMessage));
    const applied = this.applyLedgerEvents();
    const afterAck = this.sql<{ upTo: number; processedUpTo: number }>`
      SELECT upTo, processedUpTo FROM worker_ack WHERE workerId = ${workerId}
    `[0] ?? ack;
    const remainingGap = this.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM event_inbox WHERE workerId = ${workerId} AND seq > ${afterAck.upTo}
    `[0]?.n ?? 0;
    const unconsumedGaps = this.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM event_gap WHERE workerId = ${workerId} AND toSeq > ${afterAck.processedUpTo}
    `[0]?.n ?? 0;
    if (
      (applied > 0 || afterAck.processedUpTo > ack.processedUpTo) &&
      afterAck.processedUpTo >= afterAck.upTo &&
      remainingGap === 0 &&
      unconsumedGaps === 0
    ) {
      this.deps.ledger.workers.clearEventGap(workerId);
    }
    this.deps.logChannel(
      "worker_reconcile_requested",
      `worker=${workerId} device=${worker.deviceId} from=${from} applied=${applied}`,
    );
    return {
      ok: true,
      status: "resync_sent",
      workerId,
      from,
      upTo: afterAck.upTo,
      processedUpTo: afterAck.processedUpTo,
      applied,
    };
  }

  canSyncRepoSkills(deviceId: string): boolean {
    const connection = this.deps.connFor(deviceId);
    const state = connection?.state as ConnState | null;
    return Boolean(connection && state?.repoSkills === true && state?.workerCheckpoint === true);
  }

  /** Reduces everything pending, then turns notification intents into outbound cards (§5.1). */
  applyLedgerEvents(opts?: { skipDrainWakes?: boolean }): number {
    try {
      const {
        applied,
        failedCount,
        quarantinedCount,
        skippedEventGaps,
        completedRelayWorkers,
        completedAdvisorWorkers,
        completedGatedBuilders,
        completedGateVerifiers,
        settledParallelGroupWorkers,
        handoffSourceMissingWorkers,
        parkedRateLimitedWorkers,
      } = this.deps.ledger.applyPendingEvents();
      for (const gap of skippedEventGaps) {
        const upTo = this.sql<{ upTo: number }>`
          SELECT upTo FROM worker_ack WHERE workerId = ${gap.workerId}
        `[0]?.upTo ?? gap.to;
        this.deps.logChannel(
          "events_gap_skipped",
          `worker=${gap.workerId} range=${gap.rangeText} upTo=${upTo}`,
        );
      }
      if (applied > 0) {
        // Events catching up can release a parked hello-snapshot verdict for a reaped
        // worker (issue #13 review finding 2) — resolve before anything reads the state.
        this.deps.ledger.workers.resolveReapPending();
        // ADR-0008 Stage 3 + Stage 2: auto-approved readonly probes and advisor consults.
        void this.deps.dispatchApprovedProposals();
        for (const advisorWorkerId of completedAdvisorWorkers) {
          void this.deps.onAdvisorWorkerReportedDone?.(advisorWorkerId);
        }
        for (const item of completedGatedBuilders) {
          void this.deps.onGatedBuilderReportedDone?.(item.workerId, item.seq);
        }
        for (const verifierId of completedGateVerifiers) {
          void this.deps.onGateVerifierSettled?.(verifierId);
        }
        for (const missingWorkerId of handoffSourceMissingWorkers) {
          void this.deps.onHandoffSourceMissing?.(missingWorkerId);
        }
        // ADR-0016 Decision 2 (Tier A) & MF-3: run rate-limit auto-handoff BEFORE parallel-group
        // settlement so a rate-limited leg can be replaced atomically before any barrier marks the
        // group failed/completed. Parallel settlement for parked rate-limited legs runs inside
        // `onWorkerRateLimited` only if Tier A does not dispatch a replacement.
        const parkedRateLimitIds = new Set(parkedRateLimitedWorkers.map((p) => p.workerId));
        for (const parked of parkedRateLimitedWorkers) {
          void this.deps.onWorkerRateLimited?.(parked);
        }
        for (const pgWorkerId of settledParallelGroupWorkers) {
          if (parkedRateLimitIds.has(pgWorkerId)) continue;
          void this.deps.onParallelGroupWorkerSettled?.(pgWorkerId);
        }
        // Any applied event can start a run (started/resumed) or end one (settled/lost) —
        // the maintenance alarm follows suit (issue #13).
        this.deps.armWorkerSweeps();
        // And a question window may have opened (§5.3, issue #10): the fallback alarm
        // follows the deadlines the reducer just wrote.
        void this.deps.armQuestionFallback();
        void this.deps.drainNotifications();
        // The reducer may have queued wake_requests (§5.1 step 4): drain what is already due
        // (the 3-second merge window keeps fresh rows waiting for their siblings) and arm the
        // alarm for the rest.
        if (!opts?.skipDrainWakes) void this.deps.drainWakes();
        for (const workerId of completedRelayWorkers) {
          this.deps.onRelayWorkerReportedDone?.(workerId);
        }
      } else if (failedCount > 0 || quarantinedCount > 0) {
        // Ensure maintenance sweeps stay armed to retry transient reducer failures automatically,
        // and drain any alert wake emitted on repeated failures or quarantined corrupt events.
        if (failedCount > 0) this.deps.armWorkerSweeps();
        if (!opts?.skipDrainWakes) void this.deps.drainWakes();
      }
      return applied;
    } catch (err) {
      this.deps.logChannel("ledger_apply_failed", err instanceof Error ? err.message : String(err));
      return 0;
    }
  }

  // ---- Directory browsing and registration (§6.6 directory) -------------------------------------

  browseMachineDirectory(input: MachineDirectoryBrowseInput, signal: AbortSignal): Promise<DirectoryListing> {
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${input.deviceId}`[0];
    if (!device || device.revoked) throw new WorkspaceError("not_found", 404);
    const connection = this.deps.connFor(input.deviceId);
    if (!connection) throw new WorkspaceError("machine_offline", 409);
    const connectionState = connection.state as ConnState | null;
    if (!connectionState?.directoryBrowse) throw new WorkspaceError("unsupported", 409);
    if (this.directoryReads.size >= 32) throw new WorkspaceError("busy", 429);
    const id = ulid();
    return new Promise((resolve, reject) => {
      const finish = (result: DirectoryReadResult) => {
        if (!this.directoryReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (result.ok) resolve(result.listing);
        else {
          const status = { not_found: 404, forbidden: 403, invalid_directory: 400, unsupported: 409, machine_offline: 409, busy: 429, browse_timeout: 504, browse_failed: 502 }[result.code];
          reject(new WorkspaceError(result.code, status));
        }
      };
      const abort = () => finish({ ok: false, code: "browse_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "browse_timeout" }), this.directoryBrowseTimeoutMs);
      this.directoryReads.set(id, { deviceId: input.deviceId, connectionId: connection.id, finish });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      const { deviceId: _, ...args } = input;
      try {
        connection.send(JSON.stringify({ t: "directory_list", id, ...args } satisfies DirectoryListMessage));
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleDirectoryListing(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.directoryReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = DirectoryListingMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "browse_failed" });
  }

  async refreshAgentModels(input: { deviceId: string; agent: string }, signal: AbortSignal): Promise<{ ok: boolean; code?: string }> {
    const machine = this.deps.ledger.machines.get(input.deviceId);
    const catalog = agentModelCatalogFor(machine?.modelCatalogs, input.agent);
    if (!machine || !catalog?.refreshable) throw new WorkspaceError('unsupported', 409);
    const connection = this.deps.connFor(input.deviceId);
    if (!connection) throw new WorkspaceError('machine_offline', 409);
    if (this.modelReads.size >= 32 || [...this.modelReads.values()].some(p => p.deviceId === input.deviceId)) throw new WorkspaceError('busy', 429);
    return new Promise(resolve => {
      const id = ulid();
      const finish = (fresh?: AgentModelCatalog) => {
        if (!this.modelReads.delete(id)) return;
        clearTimeout(timer); signal.removeEventListener('abort', abort);
        let ok = false;
        try {
          const stored = this.deps.ledger.machines.setModelCatalog(input.deviceId, input.agent,
            fresh ?? { ...catalog, status: 'unavailable', attemptedAt: Date.now() });
          ok = stored && fresh?.status === 'ready';
        } catch {
          try { this.deps.logChannel('model_catalog_store_failed', input.deviceId); }
          catch { /* Metadata reads must still settle when storage/audit is unavailable. */ }
        }
        resolve({ ok, ...(ok ? {} : { code: 'discovery_unavailable' }) });
      };
      const abort = () => finish();
      const timer = setTimeout(abort, this.modelDiscoveryTimeoutMs);
      this.modelReads.set(id, { ...input, connectionId: connection.id, finish });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      try { connection.send(JSON.stringify({ t: 'agent_models', id, agent: input.agent })); }
      catch { finish(); }
    });
  }

  handleAgentModels(connection: Connection, raw: unknown): void {
    const parsed = AgentModelsResultSchema.safeParse(raw);
    if (!parsed.success) return;
    const reply = parsed.data, pending = this.modelReads.get(reply.re);
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== (connection.state as ConnState | null)?.deviceId) return;
    pending.finish(reply.ok ? reply.catalog : undefined);
  }

  async addMachineDirectory(input: MachineDirectoryInput): Promise<MachineDirectoryResult> {
    const cmdId = `web-directory:${input.id}`;
    const payload = JSON.stringify({ path: input.path });
    const previous = this.sql<OutboxRow>`SELECT * FROM outbox WHERE cmdId = ${cmdId}`[0];
    if (previous && (previous.deviceId !== input.deviceId || previous.kind !== "register_repo" || previous.payload !== payload)) {
      throw new WorkspaceError("id_conflict", 409);
    }
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${input.deviceId}`[0];
    if (!device || device.revoked) throw new WorkspaceError("not_found", 404);
    if (!previous) {
      if (!this.deps.connFor(input.deviceId)) throw new WorkspaceError("machine_offline", 409);
      await this.deps.enqueue(input.deviceId, "register_repo", { path: input.path }, { cmdId, notAfter: Date.now() + 120_000 });
      this.deps.logChannel("web_directory_requested", input.deviceId);
    }
    const row = this.sql<OutboxRow>`SELECT * FROM outbox WHERE cmdId = ${cmdId}`[0]!;
    const stored: unknown = row.result ? JSON.parse(row.result) : null;
    if (row.state === "done") {
      const parsed = RegisterRepoResultSchema.safeParse(stored);
      return parsed.success ? { state: "done", id: input.id, repo: parsed.data.repo } : { state: "failed", id: input.id, code: "registration_failed" };
    }
    if (row.failReason === "not_after") return { state: "failed", id: input.id, code: "outcome_unknown" };
    if (row.state === "failed" && row.failReason !== "ack_timeout") {
      const code = stored !== null && typeof stored === "object" && "code" in stored && typeof stored.code === "string" ? stored.code : "registration_failed";
      return { state: "failed", id: input.id, code };
    }
    if (row.state === "ambiguous" || row.state === "expired" || (row.notAfter !== null && row.notAfter <= Date.now())) {
      return { state: "failed", id: input.id, code: "outcome_unknown" };
    }
    return { state: "pending", id: input.id };
  }

  reviewConnection(deviceId: string): string | undefined {
    const conn = this.deps.connFor(deviceId);
    return (conn?.state as ConnState | null)?.reviewGuardV1 ? conn?.id : undefined;
  }

  diffWorker(input: WorkerDiffRequestInput, signal: AbortSignal): Promise<WorkerDiffPayload> {
    const worker = this.deps.ledger.workers.get(input.workerId);
    if (!worker) throw new WorkspaceError("not_found", 404);
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${worker.deviceId}`[0];
    if (!device || device.revoked) throw new WorkspaceError("not_found", 404);
    const connection = this.deps.connFor(worker.deviceId);
    if (!connection) throw new WorkspaceError("machine_offline", 409);
    const connectionState = connection.state as ConnState | null;
    if (!connectionState?.workerDiff) throw new WorkspaceError("unsupported", 409);
    if (this.workerDiffReads.size >= 32) throw new WorkspaceError("busy", 429);
    const id = ulid();
    return new Promise((resolve, reject) => {
      const finish = (result: WorkerDiffReadResult) => {
        if (!this.workerDiffReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (result.ok) {
          resolve(result.diff);
          return;
        }
        if (result.code === "no_worktree") {
          const latest = this.deps.ledger.workers.get(input.workerId);
          if (latest && latest.worktreeStatus === "active") {
            this.deps.ledger.workers.setWorktreeStatus(
              latest.workerId,
              latest.branch !== null ? "cleaned" : "none",
            );
          }
        }
        const status = {
          not_found: 404,
          invalid_path: 400,
          no_worktree: 409,
          not_git_repo: 409,
          unsupported: 409,
          machine_offline: 409,
          busy: 429,
          diff_timeout: 504,
          diff_failed: 502,
        }[result.code];
        reject(new WorkspaceError(result.code, status));
      };
      const abort = () => finish({ ok: false, code: "diff_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "diff_timeout" }), this.workerDiffTimeoutMs);
      this.workerDiffReads.set(id, { deviceId: worker.deviceId, connectionId: connection.id, finish });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      try {
        connection.send(JSON.stringify({ t: "worker_diff", id, ...input } satisfies WorkerDiffMessage));
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleWorkerDiffResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.workerDiffReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = WorkerDiffResultMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "diff_failed" });
  }

  checkpointWorker(workerId: string, signal: AbortSignal): Promise<WorkerCheckpointPayload> {
    if (this.deps.ledger.continuation.revoked(workerId)) throw new WorkspaceError("constraint_changed",409);
    const worker = this.deps.ledger.workers.get(workerId);
    if (!worker) throw new WorkspaceError("not_found", 404);
    const fallback = () => {
      const fb = buildOfflineCheckpointFallback(this.deps.ledger, workerId);
      if (!fb) throw new WorkspaceError("not_found", 404);
      return fb;
    };
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${worker.deviceId}`[0];
    if (!device || device.revoked) return Promise.resolve(fallback());
    const connection = this.deps.connFor(worker.deviceId);
    const connectionState = connection?.state as ConnState | null;
    if (!connection || !connectionState?.workerCheckpoint) {
      return Promise.resolve(fallback());
    }
    if (this.workerCheckpointReads.size >= 32) throw new WorkspaceError("busy", 429);
    const id = ulid();
    return new Promise((resolve, reject) => {
      const finish = (result: WorkerCheckpointReadResult) => {
        if (!this.workerCheckpointReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (this.deps.ledger.continuation.revoked(workerId)) {
          reject(new WorkspaceError("constraint_changed",409));
          return;
        }
        if (result.ok) {
          resolve(result.checkpoint);
          return;
        }
        if (result.code === "machine_offline" || result.code === "unsupported" || result.code === "no_history") {
          resolve(fallback());
          return;
        }
        const status = {
          not_found: 404,
          busy: 429,
          checkpoint_timeout: 504,
          read_failed: 502,
        }[result.code];
        reject(new WorkspaceError(result.code, status));
      };
      const abort = () => finish({ ok: false, code: "read_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "checkpoint_timeout" }), this.workerCheckpointTimeoutMs);
      this.workerCheckpointReads.set(id, { deviceId: worker.deviceId, connectionId: connection.id, finish });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      try {
        connection.send(JSON.stringify({ t: "worker_checkpoint", id, workerId } satisfies WorkerCheckpointMessage));
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleWorkerCheckpointResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.workerCheckpointReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = WorkerCheckpointResultMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "read_failed" });
  }

  repoSkillOp(deviceId: string, op: RepoSkillOpArgs, signal: AbortSignal): Promise<RepoSkillData> {
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${deviceId}`[0];
    if (!device || device.revoked) throw new WorkspaceError("not_found", 404);
    const repo = this.deps.ledger.repos.get(op.scope.repoId, deviceId);
    if (!repo) throw new WorkspaceError("not_registered_repo", 404);
    if (op.scope.kind === "worktree") {
      const worker = this.deps.ledger.workers.get(op.scope.workerId);
      if (!worker || worker.deviceId !== deviceId || worker.repoId !== op.scope.repoId) {
        throw new WorkspaceError("not_found", 404);
      }
      if (worker.mode !== "write" || worker.worktreeStatus === "cleaned" || worker.worktreeStatus === "none") {
        throw new WorkspaceError("no_worktree", 409);
      }
    }
    const connection = this.deps.connFor(deviceId);
    if (!connection) throw new WorkspaceError("machine_offline", 409);
    const connectionState = connection.state as ConnState | null;
    if (!connectionState?.repoSkills) throw new WorkspaceError("unsupported", 409);
    if (this.repoSkillReads.size >= 16) throw new WorkspaceError("busy", 429);
    const id = ulid();
    return new Promise((resolve, reject) => {
      const finish = (result: RepoSkillReadResult) => {
        if (!this.repoSkillReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (result.ok) {
          if (op.scope.kind === "repo") {
            if (result.data.action === "list") {
              this.deps.ledger.repos.syncSkillMutation(deviceId, op.scope.repoId, {
                kind: "list",
                skills: result.data.skills,
                ...(result.data.projectApproved !== undefined ? { projectApproved: result.data.projectApproved } : {}),
              });
            } else if (result.data.action === "write") {
              this.deps.ledger.repos.syncSkillMutation(deviceId, op.scope.repoId, {
                kind: "upsert",
                summary: result.data.summary,
                ...(result.data.projectApproved !== undefined ? { projectApproved: result.data.projectApproved } : {}),
              });
            } else if (result.data.action === "delete") {
              this.deps.ledger.repos.syncSkillMutation(deviceId, op.scope.repoId, {
                kind: "delete",
                relativePath: result.data.relativePath,
              });
            }
          }
          resolve(result.data);
          return;
        }
        const status = {
          not_found: 404,
          not_registered_repo: 404,
          invalid_slug: 400,
          secret_detected: 400,
          symlink_forbidden: 403,
          no_worktree: 409,
          already_exists: 409,
          sha256_conflict: 409,
          unsupported: 409,
          machine_offline: 409,
          too_large: 413,
          busy: 429,
          skill_timeout: 504,
          io_failed: 502,
        }[result.code];
        const details =
          "existingSha256" in result && typeof result.existingSha256 === "string"
            ? { existingSha256: result.existingSha256 }
            : undefined;
        reject(new WorkspaceError(result.code, status, details));
      };
      const abort = () => finish({ ok: false, code: "io_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "skill_timeout" }), this.repoSkillTimeoutMs);
      this.repoSkillReads.set(id, { deviceId, connectionId: connection.id, finish });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      try {
        connection.send(JSON.stringify({ t: "repo_skill_op", id, op } satisfies RepoSkillOpMessage));
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleRepoSkillResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.repoSkillReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = RepoSkillResultMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "io_failed" });
  }

  auditMachineWorktrees(
    deviceId: string,
    args: WorktreeAuditArgs,
    signal: AbortSignal,
  ): Promise<WorktreeAuditPayload> {
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${deviceId}`[0];
    if (!device || device.revoked) throw new WorkspaceError("not_found", 404);
    if (args.repoId !== undefined && !this.deps.ledger.repos.get(args.repoId, deviceId)) {
      throw new WorkspaceError("not_registered_repo", 404);
    }
    const connection = this.deps.connFor(deviceId);
    if (!connection) throw new WorkspaceError("machine_offline", 409);
    const connectionState = connection.state as ConnState | null;
    if (!connectionState?.worktreeAudit) throw new WorkspaceError("unsupported", 409);
    if (this.worktreeAuditReads.size >= 16) throw new WorkspaceError("busy", 429);
    const id = ulid();
    return new Promise((resolve, reject) => {
      const finish = (result: WorktreeAuditReadResult) => {
        if (!this.worktreeAuditReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (result.ok) {
          resolve(result.audit);
          return;
        }
        const status = {
          not_registered_repo: 404,
          unsupported: 409,
          machine_offline: 409,
          busy: 429,
          audit_timeout: 504,
          audit_failed: 502,
        }[result.code];
        reject(new WorkspaceError(result.code, status));
      };
      const abort = () => finish({ ok: false, code: "audit_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "audit_timeout" }), this.worktreeAuditTimeoutMs);
      this.worktreeAuditReads.set(id, { deviceId, connectionId: connection.id, finish });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      try {
        connection.send(
          JSON.stringify({
            t: "worktree_audit",
            id,
            ...(args.repoId !== undefined ? { repoId: args.repoId } : {}),
          } satisfies WorktreeAuditMessage),
        );
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleWorktreeAuditResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.worktreeAuditReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = WorktreeAuditResultMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "audit_failed" });
  }

  cleanupMachineWorktrees(
    deviceId: string,
    op: WorktreeCleanupArgs,
    signal: AbortSignal,
  ): Promise<WorktreeCleanupPayload> {
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${deviceId}`[0];
    if (!device || device.revoked) throw new WorkspaceError("not_found", 404);
    const connection = this.deps.connFor(deviceId);
    if (!connection) throw new WorkspaceError("machine_offline", 409);
    const connectionState = connection.state as ConnState | null;
    if (!connectionState?.worktreeAudit) throw new WorkspaceError("unsupported", 409);
    if (op.targets.some(target => {
      const w = target.kind === "worker" ? this.deps.ledger.workers.get(target.workerId) : null;
      return this.deps.ledger.isThreadTakenOver(w?.threadId) ||
        this.deps.ledger.takeovers.branchTaken(deviceId,target.repoId,target.expectedBranch);
    })) throw new WorkspaceError("owner_takeover",409);
    if (this.worktreeCleanupReads.size >= 8) throw new WorkspaceError("busy", 429);
    const id = ulid();
    return new Promise((resolve, reject) => {
      const finish = (result: WorktreeCleanupReadResult) => {
        if (!this.worktreeCleanupReads.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (result.ok) {
          resolve(result.result);
          return;
        }
        const status = {
          bad_request: 400,
          unsupported: 409,
          machine_offline: 409,
          busy: 429,
          cleanup_timeout: 504,
          cleanup_failed: 502,
        }[result.code];
        reject(new WorkspaceError(result.code, status));
      };
      const abort = () => finish({ ok: false, code: "cleanup_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "cleanup_timeout" }), this.worktreeCleanupTimeoutMs);
      this.worktreeCleanupReads.set(id, { deviceId, connectionId: connection.id, finish,
        repos:new Set([...op.targets.map(t => t.repoId),...(op.pruneRepoIds ?? [])]) });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      try {
        connection.send(
          JSON.stringify({
            t: "worktree_cleanup",
            id,
            op,
          } satisfies WorktreeCleanupMessage),
        );
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleWorktreeCleanupResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.worktreeCleanupReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = WorktreeCleanupResultMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "cleanup_failed" });
  }

  // ---- Connection lifecycle cleanup hooks --------------------------------------------------------

  /** Cancel directory and diff reads whose connection is closing or device is going offline. */
  cancelReadsForConnection(connectionId: string, result: DirectoryReadResult): void {
    for (const pending of this.modelReads.values()) if (pending.connectionId === connectionId) pending.finish();
    for (const pending of this.directoryReads.values()) {
      if (pending.connectionId === connectionId) pending.finish(result);
    }
    for (const pending of this.workerDiffReads.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.workerCheckpointReads.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.repoSkillReads.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.worktreeAuditReads.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.worktreeCleanupReads.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const p of this.statsReads.values()) if (p.connectionId===connectionId) p.finish(null);
    for (const pending of this.probeReads.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.gitPrDiffReads.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.exportPatchReads.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.premergeVerifyReads.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
  }

  runMachineProbe(
    deviceId: string,
    args: { probeName: string; repoId?: string; timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<ProbeReadResult> {
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${deviceId}`[0];
    if (!device || device.revoked) return Promise.resolve({ ok: false, code: "machine_offline" });
    const connection = this.deps.connFor(deviceId);
    if (!connection) return Promise.resolve({ ok: false, code: "machine_offline" });
    if (this.isDeviceDraining(deviceId)) return Promise.resolve({ ok: false, code: "machine_draining" });
    const connectionState = connection.state as ConnState | null;
    if (!connectionState?.localProbes) return Promise.resolve({ ok: false, code: "unsupported" });
    if (this.probeReads.size >= 16) return Promise.resolve({ ok: false, code: "probe_failed" });
    const id = ulid();
    const waitMs = Math.max(1_000, (args.timeoutMs ?? RUN_PROBE_TIMEOUT_MS) + 5_000);
    return new Promise((resolve) => {
      const finish = (result: ProbeReadResult) => {
        if (!this.probeReads.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => finish({ ok: false, code: "probe_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "probe_timeout" }), Math.min(waitMs, this.probeTimeoutMs));
      this.probeReads.set(id, { deviceId, connectionId: connection.id, finish });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      try {
        connection.send(
          JSON.stringify({
            t: "run_probe",
            id,
            probeName: args.probeName,
            ...(args.repoId !== undefined ? { repoId: args.repoId } : {}),
          } satisfies RunProbeMessage),
        );
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleProbeResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.probeReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = ProbeResultMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "probe_failed" });
  }

  readGitPrDiff(
    deviceId: string,
    args: { repoId: string; prNumber?: number; headSha?: string; baseRef?: string; maxBytes?: number },
    signal?: AbortSignal,
  ): Promise<GitPrDiffReadResult> {
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${deviceId}`[0];
    if (!device || device.revoked) return Promise.resolve({ ok: false, code: "machine_offline" });
    const connection = this.deps.connFor(deviceId);
    if (!connection) return Promise.resolve({ ok: false, code: "machine_offline" });
    const connectionState = connection.state as ConnState | null;
    if (!connectionState?.gitPrDiff) return Promise.resolve({ ok: false, code: "unsupported" });
    if (this.gitPrDiffReads.size >= 8) return Promise.resolve({ ok: false, code: "git_failed" });
    const id = ulid();
    return new Promise((resolve) => {
      const finish = (result: GitPrDiffReadResult) => {
        if (!this.gitPrDiffReads.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => finish({ ok: false, code: "git_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "diff_timeout" }), this.gitPrDiffTimeoutMs);
      this.gitPrDiffReads.set(id, { deviceId, connectionId: connection.id, finish });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      try {
        connection.send(
          JSON.stringify({
            t: "git_pr_diff",
            id,
            repoId: args.repoId,
            ...(args.prNumber !== undefined ? { prNumber: args.prNumber } : {}),
            ...(args.headSha !== undefined ? { headSha: args.headSha } : {}),
            ...(args.baseRef !== undefined ? { baseRef: args.baseRef } : {}),
            ...(args.maxBytes !== undefined ? { maxBytes: args.maxBytes } : {}),
          } satisfies GitPrDiffMessage),
        );
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleGitPrDiffResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.gitPrDiffReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = GitPrDiffResultMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "git_failed" });
  }

  exportWorkerPatch(
    deviceId: string,
    args: { workerId: string; maxBytes?: number },
    signal?: AbortSignal,
  ): Promise<ExportWorkerPatchReadResult> {
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${deviceId}`[0];
    if (!device || device.revoked) return Promise.resolve({ ok: false, code: "machine_offline" });
    const connection = this.deps.connFor(deviceId);
    if (!connection) return Promise.resolve({ ok: false, code: "machine_offline" });
    const connectionState = connection.state as ConnState | null;
    if (!connectionState?.patchRelay) return Promise.resolve({ ok: false, code: "unsupported" });
    if (this.exportPatchReads.size >= 8) return Promise.resolve({ ok: false, code: "busy" });
    const id = ulid();
    return new Promise((resolve) => {
      const finish = (result: ExportWorkerPatchReadResult) => {
        if (!this.exportPatchReads.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => finish({ ok: false, code: "diff_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "diff_timeout" }), this.exportPatchTimeoutMs);
      this.exportPatchReads.set(id, { deviceId, connectionId: connection.id, finish });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      try {
        connection.send(
          JSON.stringify({
            t: "export_worker_patch",
            id,
            workerId: args.workerId,
            ...(args.maxBytes !== undefined ? { maxBytes: args.maxBytes } : {}),
          } satisfies ExportWorkerPatchMessage),
        );
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleExportWorkerPatchResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.exportPatchReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = ExportWorkerPatchResultMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "diff_failed" });
  }

  premergeVerify(
    deviceId: string,
    args: Omit<PremergeVerifyMessage, "t" | "id">,
    signal?: AbortSignal,
  ): Promise<PremergeVerifyReadResult> {
    const device = this.sql<{ revoked: number }>`SELECT revoked FROM device WHERE deviceId = ${deviceId}`[0];
    if (!device || device.revoked) return Promise.resolve({ ok: false, code: "machine_offline" });
    const connection = this.deps.connFor(deviceId);
    if (!connection) return Promise.resolve({ ok: false, code: "machine_offline" });
    if (this.isDeviceDraining(deviceId)) return Promise.resolve({ ok: false, code: "machine_draining" });
    const connectionState = connection.state as ConnState | null;
    if (!connectionState?.premergeVerify) return Promise.resolve({ ok: false, code: "unsupported" });
    if (this.premergeVerifyReads.size >= 4) return Promise.resolve({ ok: false, code: "busy" });
    const id = ulid();
    return new Promise((resolve) => {
      const finish = (result: PremergeVerifyReadResult) => {
        if (!this.premergeVerifyReads.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const abort = () => finish({ ok: false, code: "premerge_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "premerge_timeout" }), this.premergeVerifyTimeoutMs);
      this.premergeVerifyReads.set(id, { deviceId, connectionId: connection.id, finish });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      try {
        connection.send(
          JSON.stringify({
            t: "premerge_verify",
            id,
            ...args,
          } satisfies PremergeVerifyMessage),
        );
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handlePremergeVerifyResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.premergeVerifyReads.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = PremergeVerifyResultMessageSchema.safeParse(raw);
    pending.finish(parsed.success ? parsed.data : { ok: false, code: "premerge_failed" });
  }

  cancelReadsForDevice(deviceId: string, result: DirectoryReadResult): void {
    for (const pending of this.modelReads.values()) if (pending.deviceId === deviceId) pending.finish();
    for (const pending of this.directoryReads.values()) {
      if (pending.deviceId === deviceId) pending.finish(result);
    }
    for (const pending of this.workerDiffReads.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.workerCheckpointReads.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.repoSkillReads.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.worktreeAuditReads.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.worktreeCleanupReads.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const p of this.statsReads.values()) if (p.deviceId===deviceId) p.finish(null);
    for (const pending of this.probeReads.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.gitPrDiffReads.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.exportPatchReads.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
    for (const pending of this.premergeVerifyReads.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
  }

  handleArtifactUpload(connection: Connection, deviceId: string | undefined, raw: unknown): void {
    const parsed = ArtifactUploadMessageSchema.safeParse(raw);
    if (!parsed.success) {
      const id =
        raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string"
          ? (raw as { id: string }).id
          : ulid();
      connection.send(
        JSON.stringify({
          t: "artifact_upload_ack",
          re: id,
          ok: false,
          code: "bad_request",
          message: "invalid artifact_upload payload",
        }),
      );
      return;
    }
    const msg = parsed.data;
    const worker = this.deps.ledger.workers.get(msg.workerId);
    const thread = worker ? this.deps.ledger.threads.get(worker.threadId) : null;
    if (
      !worker ||
      !deviceId ||
      worker.deviceId !== deviceId ||
      (worker.lastOutcome?.startsWith("superseded:") ?? false) ||
      !thread ||
      thread.archived
    ) {
      connection.send(
        JSON.stringify({
          t: "artifact_upload_ack",
          re: msg.id,
          ok: false,
          code: "worker_not_found",
          message: "worker not eligible for artifact upload",
        }),
      );
      return;
    }
    if (this.deps.ledger.artifacts.get(msg.artifactId)) {
      connection.send(
        JSON.stringify({
          t: "artifact_upload_ack",
          re: msg.id,
          ok: false,
          code: "bad_request",
          message: "artifact is already finalized",
        }),
      );
      return;
    }
    let staged: ReturnType<typeof this.deps.ledger.artifacts.stageUpload>;
    try {
      staged = this.deps.tx(() =>
        this.deps.ledger.artifacts.stageUpload({
          workerId: msg.workerId,
          artifactId: msg.artifactId,
          threadId: worker.threadId,
          itemKind: msg.itemKind,
          ...(msg.artifactKind ? { artifactKind: msg.artifactKind } : {}),
          ...(msg.relKey ? { relKey: msg.relKey } : {}),
          mimeType: msg.mimeType,
          ...(msg.caption !== undefined ? { caption: msg.caption } : {}),
          byteLength: msg.byteLength,
          sha256: msg.sha256,
          contentBase64: msg.contentBase64,
        }),
      );
    } catch {
      connection.send(
        JSON.stringify({
          t: "artifact_upload_ack",
          re: msg.id,
          ok: false,
          code: "internal",
          message: "failed to stage artifact upload",
        }),
      );
      return;
    }
    if (!staged.ok) {
      connection.send(
        JSON.stringify({
          t: "artifact_upload_ack",
          re: msg.id,
          ok: false,
          code: staged.code,
          message: staged.message,
        }),
      );
      return;
    }
    connection.send(
      JSON.stringify({
        t: "artifact_upload_ack",
        re: msg.id,
        ok: true,
        artifactId: msg.artifactId,
        itemKind: msg.itemKind,
        ...(msg.relKey ? { relKey: msg.relKey } : {}),
        storedBytes: staged.storedBytes,
      }),
    );
  }
}
