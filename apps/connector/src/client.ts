import { isTakeoverCommand } from "@isaac2ingrid/protocol";
import { HALF_HOUR, observeTakeovers, resetObservations } from "./owner-takeover.ts";
// Connector WebSocket client: connect, hello/welcome, reconnect (protocol §3.3/§3.5), the
// reliable command/event exchange (§4), and the bidirectional application-level heartbeat
// (ADR-0001 correction to §3.2): uplink `ping` with a pong timeout, plus an inter-frame
// timeout, so a half-dead TCP link is torn down and reconnected instead of buffering silently.
import { randomUUID } from "node:crypto";
import os from "node:os";
import WebSocket from "ws";
import {
  AccountOpMessageSchema,
  ARTIFACT_UPLOAD_TIMEOUT_MS,
  ArtifactUploadAckMessageSchema,
  CloseCode,
  DEFAULT_CONNECTOR_MAX_MESSAGE_BYTES,
  AgentModelsRequestSchema,
  AgentModelCatalogSchema,
  type AccountOpArgs,
  type AccountOpResult,
  type AccountOpResultMessage,
  type AccountStatusMessage,
  type AgentAccountSummary,
  type AgentModelCatalog,
  type ArtifactUploadAckMessage,
  type ArtifactUploadMessage,
  DirectoryListMessageSchema,
  ExportWorkerPatchMessageSchema,
  GitPrDiffMessageSchema,
  MACHINE_DRAINING_ERROR_CODE,
  PremergeVerifyMessageSchema,
  PROTOCOL_VERSION,
  reconnectOn,
  RepoSkillOpMessageSchema,
  MachineStatsMessageSchema, RunProbeMessageSchema,
  ulid,
  WorkerCheckpointMessageSchema,
  WorkerDiffMessageSchema,
  WorktreeAuditMessageSchema,
  WorktreeCleanupMessageSchema,
  type CmdMessage,
  type DirectoryListingMessage,
  type ExportWorkerPatchResultMessage,
  type GitPrDiffArgs,
  type GitPrDiffResult,
  type GitPrDiffResultMessage,
  type MachineStatusMessage,
  type PremergeVerifyMessage,
  type PremergeVerifyOutcome,
  type PremergeVerifyResultMessage,
  type ProbeResult,
  type ProbeResultMessage,
  type RepoSkillOpArgs,
  type RepoSkillResult,
  type RepoSkillResultMessage,
  type RunProbeArgs,
  type WelcomeFeatures,
  type WelcomeMessage,
  type WelcomeQuietHours,
  type WorkerCheckpointArgs,
  type WorkerCheckpointResult,
  type WorkerCheckpointResultMessage,
  type WorkerDiffArgs,
  type WorkerDiffResult,
  type WorkerDiffResultMessage,
  type WorktreeAuditArgs,
  type WorktreeAuditResult,
  type WorktreeAuditResultMessage,
  type WorktreeCleanupArgs,
  type WorktreeCleanupResult,
  type WorktreeCleanupResultMessage,
} from "@isaac2ingrid/protocol";
import type { ExportWorkerPatchResult } from "./patch-relay.ts";
import { CommandLog, type CommandResult } from "./commands.ts";
import { EventLog, type StoredEvent } from "./events.ts";
import { HistoryStreams } from "./history-stream.ts";
import type { HistoryPage } from "@isaac2ingrid/protocol";
import type { Agent } from "node:http";
import type { LocalStore } from "./store.ts";
import { VERSION } from "./version.ts";
import { browseDirectory } from "./directory-browser.ts";

export type CommandHandler = (cmd: CmdMessage) => Promise<CommandResult>;

interface BoundedRpcResultMap {
  worker_diff_result: WorkerDiffResultMessage;
  worker_checkpoint_result: WorkerCheckpointResultMessage;
  repo_skill_result: RepoSkillResultMessage;
  worktree_audit_result: WorktreeAuditResultMessage;
  worktree_cleanup_result: WorktreeCleanupResultMessage;
  probe_result: ProbeResultMessage;
  git_pr_diff_result: GitPrDiffResultMessage;
  export_worker_patch_result: ExportWorkerPatchResultMessage;
  premerge_verify_result: PremergeVerifyResultMessage;
  account_op_result: AccountOpResultMessage;
}

type DistributeOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type BoundedRpcPayload<K extends keyof BoundedRpcResultMap> = DistributeOmit<BoundedRpcResultMap[K], "t" | "re">;
type BoundedRpcErrorCode<K extends keyof BoundedRpcResultMap> = Extract<BoundedRpcResultMap[K], { ok: false }>["code"];

export interface ClientOptions {
  store: LocalStore;
  machineName?: string;
  WebSocketImpl?: typeof WebSocket;
  /** Per-URL `ws` agent (issue #68): returns an https/http proxy agent for targets that
   *  should be proxied, undefined for bypassed targets (loopback, no_proxy). */
  wsAgent?: (url: string) => Agent | undefined;
  onWelcome?: (welcome: WelcomeMessage) => void;
  onClose?: (code: number, reason: string) => void;
  onProtocolError?: (error: { code: string; message: string; re?: string; retriable?: boolean }) => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  // Real command execution arrives with the connector-pi integration; without a handler the
  // connector rejects every kind so the DO's outbox row settles immediately.
  handleCommand?: CommandHandler;
  workersSnapshot?: () => Array<Record<string, unknown>>;
  discoverModels?: (agent: string) => Promise<AgentModelCatalog>;
  reviewGuardV1?: boolean;
  diffWorker?: (args: WorkerDiffArgs) => Promise<WorkerDiffResult>;
  checkpointWorker?: (args: WorkerCheckpointArgs) => Promise<WorkerCheckpointResult>;
  repoSkillOp?: (op: RepoSkillOpArgs) => Promise<RepoSkillResult>;
  auditWorktrees?: (args: WorktreeAuditArgs) => Promise<WorktreeAuditResult>;
  cleanupWorktrees?: (op: WorktreeCleanupArgs) => Promise<WorktreeCleanupResult>;
  runProbe?: (args: RunProbeArgs) => Promise<ProbeResult>;
  gitPrDiff?: (args: GitPrDiffArgs) => Promise<GitPrDiffResult>;
  exportWorkerPatch?: (args: { workerId: string; maxBytes?: number }) => Promise<ExportWorkerPatchResult>;
  qualityGates?: boolean;
  premergeVerify?: (args: Omit<PremergeVerifyMessage, "t" | "id">) => Promise<PremergeVerifyOutcome>;
  accountOp?: (op: AccountOpArgs) => Promise<AccountOpResult>;
  /** ADR-0016: advertises cross-engine in-place handoff + local L1 checkpoint injection support. */
  inPlaceHandoff?: boolean;
  takeoverStateDir?: string;
  /** ADR-0017: advertises single-frame HTML/screenshot `artifact_upload` channel support. */
  artifactUpload?: boolean;
  /** ADR-0021: reads current local drain status so mid-drain reconnects announce draining on `hello`. */
  machineStats?: () => Promise<Omit<import("@isaac2ingrid/protocol").MachineStatsResultMessage,"t"|"re">>;
  getPressure?: () => {pressure:import("@isaac2ingrid/protocol").Pressure;pressureAt:number};
  getDrainStatus?: () => { draining: boolean; drainingSince?: number | null };
  /** Optional async hook run right after `welcome` strictly before queued `EventLog` batches flush.
   *  Returning `false` signals a retryable pre-flush block (e.g. artifact upload timeout) and holds
   *  `EventLog` flushing until a subsequent retry returns `true`/void or the socket reconnects. */
  beforeEventFlush?: () => Promise<void | boolean>;
  /** Honest hello snapshot for the non-worker sections (protocol §6.1): agents, repos, limits, accounts. */
  snapshot?: () => {
    agents: unknown[];
    repos: unknown[];
    limits: { maxWorkers: number; running: number };
    approvedProbes?: string[];
    accounts?: AgentAccountSummary[];
  };
  /** L3 raw-history loader (connector-pi.md §11.4): when set, `history_req` messages are
   *  answered with windowed `history_chunk` streams; without it they get `error{unsupported}`. */
  loadHistory?: (workerId: string, since: string | undefined, maxBytes: number, format?: "full") => Promise<HistoryPage>;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  deadAfterMs?: number;
  batchMs?: number;
  batchEvents?: number;
  batchBytes?: number;
}

const CREDENTIALS_CLEARING_CODES: ReadonlySet<number> = new Set([CloseCode.UNAUTHORIZED, CloseCode.REVOKED]);

const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_PONG_TIMEOUT_MS = 60_000;
const DEFAULT_DEAD_AFTER_MS = 90_000;
const DEFAULT_BATCH_MS = 250;
const DEFAULT_BATCH_EVENTS = 50;
const DEFAULT_BATCH_BYTES = 64 * 1024;
const DEFAULT_MAX_MESSAGE_BYTES = DEFAULT_CONNECTOR_MAX_MESSAGE_BYTES;

export class ConnectorClient {
  private readonly store: LocalStore;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly bootId = randomUUID();
  private readonly commands: CommandLog;
  private readonly events: EventLog;
  private readonly options: ClientOptions;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly deadAfterMs: number;
  private readonly batchMs: number;
  private readonly batchEvents: number;
  private readonly batchBytes: number;
  private backoffMs: number;
  private stopped = true;
  private ws?: WebSocket;
  private pingTimer?: NodeJS.Timeout;
  private pendingPing?: { id: string; sentAt: number };
  private lastFrameAt = 0;
  private sendQueue: StoredEvent[] = [];
  private flushTimer?: NodeJS.Timeout;
  private statsBusy = false;
  private directoryReads = 0;
  private readonly rpcInFlight = new Map<string, number>();
  private readonly pendingArtifactUploads = new Map<
    string,
    {
      resolve: (
        res: ArtifactUploadAckMessage | { ok: false; code: "offline" | "timeout" | "unsupported"; message?: string },
      ) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private welcomed = false;
  private readonly versions = new Map<string,(value:unknown)=>void>();

  checkpointVersion(workerId:string,threadId:string):Promise<{revision:number;prepare:boolean}|null> {
    const ws=this.ws;
    if (!ws || !this.welcomed || ws.readyState!==this.WebSocketImpl.OPEN || this.versions.size>=32)
      return Promise.resolve(null);
    const id=ulid();
    return new Promise(resolve=>{
      const timer=setTimeout(()=>this.versions.get(id)?.(null),800);
      this.versions.set(id,raw=>{
        clearTimeout(timer);
        this.versions.delete(id);
        const v=raw as {revision:number;prepare:boolean}|null;
        resolve(this.ws===ws && this.welcomed && v && Number.isSafeInteger(v.revision) && v.revision>=0 &&
          typeof v.prepare==="boolean" ? v : null);
      });
      try { ws.send(JSON.stringify({t:"checkpoint_version",id,workerId,threadId})); }
      catch { this.versions.get(id)?.(null); }
    });
  }
  private stewardFeatures: WelcomeFeatures = {};
  private flushingBlocked = false;
  private preFlushRetryTimer?: NodeJS.Timeout;
  private discoveringModels = false;
  private maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES;
  /** §6.6 history streams for the current connection; reset whenever the socket dies. */
  private readonly history: HistoryStreams | undefined;

  constructor(options: ClientOptions) {
    this.options = options;
    this.store = options.store;
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
    this.minBackoffMs = options.minBackoffMs ?? 1000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
    this.backoffMs = this.minBackoffMs;
    this.commands = new CommandLog(options.store.database);
    this.events = new EventLog(options.store.database);
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.deadAfterMs = options.deadAfterMs ?? DEFAULT_DEAD_AFTER_MS;
    this.batchMs = options.batchMs ?? DEFAULT_BATCH_MS;
    this.batchEvents = options.batchEvents ?? DEFAULT_BATCH_EVENTS;
    this.batchBytes = options.batchBytes ?? DEFAULT_BATCH_BYTES;
    this.history = options.loadHistory
      ? new HistoryStreams({
          // Always targets the current socket: a chunk for a dead connection is dropped by
          // the readyState check, and the close handler resets the streams anyway (§6.6: a
          // history request is never re-sent over a new connection).
          send: (message) => {
            const ws = this.ws;
            if (ws && ws.readyState === this.WebSocketImpl.OPEN) ws.send(JSON.stringify(message));
          },
          load: options.loadHistory,
        })
      : undefined;
    // A crash mid-`sending` is adjudicated from the persisted evidence at the next boot
    // (§6.3): marker commands become delivered/not_delivered from the session tail; the rest
    // stay honestly ambiguous. All outcomes ride hello.pendingAcks (protocol §6.1).
    this.commands.reconcileCrashed();
  }

  start(): void {
    this.stopped = false;
    this.connectOnce();
  }

  stop(): void {
    this.stopped = true;
    this.welcomed = false;
    this.stewardFeatures = {};
    this.flushingBlocked = false;
    this.ws?.close(1000, "stopping");
  }

  // Appends an event to the durable log and queues it for the next batch (protocol §3.6).
  emit(workerId: string, fields: Record<string, unknown>): number {
    const stored = this.events.append(workerId, fields);
    this.enqueue([stored]);
    this.scheduleFlush();
    return stored.seq;
  }

  /** ADR-0021: true only when the active Steward advertised `welcome.features.machineStatus`. */
  get supportsMachineStatus(): boolean {
    return this.welcomed && this.stewardFeatures.machineStatus === true;
  }

  /** True when the WebSocket has completed the current `hello` -> `welcome` handshake. */
  get isWelcomed(): boolean {
    return this.welcomed;
  }

  /** ADR-0021: deployment quiet-hours window advertised on `welcome.features.quietHours`, falling
   *  back to the persisted cache across transient disconnects (MF-5). */
  get quietHours(): WelcomeQuietHours | null {
    return this.stewardFeatures.quietHours ?? (this.store.isOpen ? this.store.getLastKnownQuietHours() : null);
  }

  /** ADR-0021 Decision 1 & 3: sends `machine_status` ONLY when Steward advertised `features.machineStatus`. */
  sendMachineStatus(payload: Omit<MachineStatusMessage, "t">): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== this.WebSocketImpl.OPEN || !this.welcomed || this.stewardFeatures.machineStatus !== true) {
      return false;
    }
    this.send(ws, { t: "machine_status", ...payload });
    return true;
  }

  /** Sends an online-only `account_status` frame for an async device-code login settlement (ADR-0014). */
  sendAccountStatus(payload: Omit<AccountStatusMessage, "t">): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== this.WebSocketImpl.OPEN) return;
    this.send(ws, { t: "account_status", ...payload });
  }

  /**
   * ADR-0017 Decision 2: uploads one HTML document or raster screenshot asset outside the ordered
   * `events` stream (`artifact_upload` -> `artifact_upload_ack`), strictly bounded under `maxMessageBytes`.
   */
  uploadArtifact(
    item: Omit<ArtifactUploadMessage, "t" | "id">,
    timeoutMs = ARTIFACT_UPLOAD_TIMEOUT_MS,
  ): Promise<ArtifactUploadAckMessage | { ok: false; code: "offline" | "timeout" | "unsupported"; message?: string }> {
    const ws = this.ws;
    if (!ws || ws.readyState !== this.WebSocketImpl.OPEN || !this.welcomed) {
      return Promise.resolve({ ok: false, code: "offline", message: "connector session is not ready" });
    }
    const id = ulid();
    const frame: ArtifactUploadMessage = { t: "artifact_upload", id, ...item };
    const encoded = JSON.stringify(frame);
    if (Buffer.byteLength(encoded, "utf8") > this.maxMessageBytes) {
      return Promise.resolve({
        t: "artifact_upload_ack",
        re: id,
        ok: false,
        code: "too_large",
        message: `artifact_upload frame exceeds maxMessageBytes (${this.maxMessageBytes})`,
      });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingArtifactUploads.delete(id);
        resolve({ ok: false, code: "timeout", message: "artifact_upload_ack timed out" });
      }, timeoutMs);
      timer.unref?.();
      this.pendingArtifactUploads.set(id, { resolve, timer });
      try {
        ws.send(encoded);
      } catch {
        clearTimeout(timer);
        this.pendingArtifactUploads.delete(id);
        resolve({ ok: false, code: "offline", message: "failed to write artifact_upload frame" });
      }
    });
  }

  readonly uploadMedia:import("./artifact-upload.ts").MediaUploader=async item=>{
    const credentials=this.store.getCredentials();
    if(!this.welcomed || this.stewardFeatures.mediaUpload!==true || !credentials) return null;
    const url=new URL("/media-upload",credentials.serverUrl);
    url.search=new URLSearchParams({workerId:item.workerId,artifactId:item.artifactId,durationMs:String(item.durationMs)}).toString();
    const response=await fetch(url,{method:"POST",redirect:"error",signal:AbortSignal.timeout(15000),
      headers:{authorization:"Bearer "+credentials.token,"content-type":item.mimeType},body:new Uint8Array(item.bytes)});
    return response.ok ? await response.json() as import("@isaac2ingrid/protocol").MediaReceipt : null;
  };

  private connectOnce(): void {
    const credentials = this.store.getCredentials();
    if (!credentials) throw new Error("no credentials saved; pair with `connect <url> <code>` first");
    const connEpoch = this.store.nextConnEpoch();

    const wsUrl = `${toWsOrigin(credentials.serverUrl)}/agents/steward/owner?role=connector&proto=1`;
    const agent = this.options.wsAgent?.(wsUrl);
    const ws = new this.WebSocketImpl(
      wsUrl,
      agent
        ? { headers: { authorization: `Bearer ${credentials.token}` }, agent, maxPayload: this.maxMessageBytes }
        : { headers: { authorization: `Bearer ${credentials.token}` }, maxPayload: this.maxMessageBytes },
    );
    this.ws = ws;

    ws.on("open", () => {
      this.welcomed = false;
      this.stewardFeatures = {};
      this.flushingBlocked = false;
      this.lastFrameAt = Date.now();
      this.pendingPing = undefined;
      const snap = this.options.snapshot?.();
      const drainStatus = this.options.getDrainStatus?.();
      ws.send(
        JSON.stringify({
          t: "hello",
          id: ulid(),
          protocol: PROTOCOL_VERSION,
          deviceId: credentials.deviceId,
          bootId: this.bootId,
          connEpoch,
          connector: { version: VERSION, os: process.platform, arch: process.arch, node: process.version },
          capabilities: {
            directoryBrowse: true,
            workerDiff: Boolean(this.options.diffWorker),
            reviewGuardV1: this.options.reviewGuardV1,
            workerCheckpoint: Boolean(this.options.checkpointWorker),
            repoSkills: Boolean(this.options.repoSkillOp),
            worktreeAudit: Boolean(this.options.auditWorktrees && this.options.cleanupWorktrees),
            machineStats: Boolean(this.options.machineStats),
            localProbes: Boolean(this.options.runProbe),
            gitPrDiff: Boolean(this.options.gitPrDiff),
            patchRelay: Boolean(this.options.exportWorkerPatch),
            qualityGates: Boolean(this.options.qualityGates),
            premergeVerify: Boolean(this.options.premergeVerify),
            accountOps: Boolean(this.options.accountOp),
            inPlaceHandoff: Boolean(this.options.inPlaceHandoff),
            ownerTakeover: Boolean(this.options.takeoverStateDir),
            artifactUpload: Boolean(this.options.artifactUpload),
          },
          machine: {
            name: this.options.machineName ?? os.hostname(),
            memTotalMB: Math.round(os.totalmem() / 1_000_000),
            memFreeMB: Math.round(os.freemem() / 1_000_000),
          },
          agents: snap?.agents ?? [],
          repos: snap?.repos ?? [],
          limits: snap?.limits ?? { maxWorkers: 1, running: 0 },
          ...this.options.getPressure?.(),
          ...(drainStatus?.draining
            ? {
                draining: true,
                ...(typeof drainStatus.drainingSince === "number" ? { drainingSince: drainStatus.drainingSince } : {}),
              }
            : {}),
          ...(snap?.approvedProbes?.length ? { approvedProbes: snap.approvedProbes } : {}),
          ...(snap?.accounts?.length ? { accounts: snap.accounts } : {}),
          workers: this.options.workersSnapshot?.() ?? [],
          pendingAcks: this.commands.pendingAcks(),
        }),
      );
      this.startPingTimer(ws);
    });

    ws.on("message", (data: unknown) => {
      const text = String(data);
      if (Buffer.byteLength(text, "utf8") > this.maxMessageBytes) return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      this.lastFrameAt = Date.now();
      this.handleMessage(ws, message);
    });

    ws.on("close", (code: number, reasonBuf: unknown) => {
      this.welcomed = false;
      this.stewardFeatures = {};
      this.flushingBlocked = false;
      this.clearConnectionTimers();
      for (const finish of this.versions.values()) finish(null);
      this.sendQueue = []; // unsent events stay in the durable log and are replayed after welcome
      this.history?.reset(); // §6.6: history requests are not re-sent; the browser retries
      for (const [uploadId, pending] of this.pendingArtifactUploads) {
        clearTimeout(pending.timer);
        this.pendingArtifactUploads.delete(uploadId);
        pending.resolve({ ok: false, code: "offline", message: "socket closed before artifact_upload_ack" });
      }
      // Intentional stop() closes the socket asynchronously; a trailing TCP close after
      // shutdown (and store.close()) must never invoke onClose or write diagnostics to a closed DB.
      if (this.stopped) return;
      const reason = reasonBuf ? String(reasonBuf) : "";
      this.options.onClose?.(code, reason);
      if (CREDENTIALS_CLEARING_CODES.has(code)) this.store.clearCredentials();
      if (!reconnectOn(code)) return;
      // Protocol §3.5 says 4429 should back off per `retryAfterMs` rather than the generic
      // backoff; the doc doesn't specify where that value lives in the close frame, so this
      // falls back to the standard jittered backoff until the wire encoding is settled.
      this.scheduleReconnect();
    });

    // "close" always follows "error" on the `ws` client; reconnect decisions live there.
    ws.on("error", () => {});
  }

  private handleMessage(ws: WebSocket, message: Record<string, unknown>): void {
    switch (message.t) {
      case "welcome": {
        this.backoffMs = this.minBackoffMs;
        const welcome = message as unknown as WelcomeMessage;
        const advertisedMax = welcome.limits?.maxMessageBytes;
        if (Number.isSafeInteger(advertisedMax) && advertisedMax >= 1024) {
          this.maxMessageBytes = Math.min(advertisedMax, DEFAULT_MAX_MESSAGE_BYTES);
        }
        this.stewardFeatures = welcome.features ?? {};
        if (this.store.isOpen) {
          this.store.setLastKnownQuietHours(welcome.features?.quietHours ?? null);
        }
        this.welcomed = true;
        // SERVER_KEY rotation (issue #27): a welcome carrying `token` means the connection
        // authenticated with a key the steward is rotating away from; persist the fresh
        // primary-key token so the next reconnect uses it (no re-pairing needed).
        if (typeof welcome.token === "string" && welcome.token) {
          this.store.updateToken(welcome.token);
        }
        // welcome.acks doubles as a cumulative events_ack: everything <= upTo is durably
        // persisted server-side, so truncate locally, then replay what is still unacked (§4.3).
        for (const [workerId, upTo] of Object.entries(welcome.acks ?? {})) {
          this.events.truncate(workerId, upTo);
        }
        const enqueueAndFlush = () => {
          if (this.ws !== ws || !this.welcomed) return;
          for (const workerId of this.events.workers()) {
            this.enqueue(this.events.pending(workerId));
          }
          this.scheduleFlush();
        };
        if (this.options.beforeEventFlush) {
          this.flushingBlocked = true;
          const runBeforeFlush = () => {
            if (this.ws !== ws || !this.welcomed) return;
            void Promise.resolve(this.options.beforeEventFlush!())
              .then((ready) => {
                // Review SF-3: ignore completion from a superseded socket so it never clears a newer socket's block.
                if (this.ws !== ws || !this.welcomed) return;
                // Review MF-5: if retryable artifact upload is still pending on a live socket, keep EventLog
                // held and retry shortly instead of flushing `report` before `artifact_upload_ack`.
                if (ready === false) {
                  if (this.preFlushRetryTimer) clearTimeout(this.preFlushRetryTimer);
                  this.preFlushRetryTimer = setTimeout(() => {
                    this.preFlushRetryTimer = undefined;
                    runBeforeFlush();
                  }, 1500);
                  this.preFlushRetryTimer.unref?.();
                  return;
                }
                this.flushingBlocked = false;
                enqueueAndFlush();
              })
              .catch(() => {
                if (this.ws !== ws || !this.welcomed) return;
                this.flushingBlocked = false;
                enqueueAndFlush();
              });
          };
          runBeforeFlush();
        } else {
          enqueueAndFlush();
        }
        this.options.onWelcome?.(welcome);
        return;
      }
      case "checkpoint_version_result":
        if (ws===this.ws && typeof message.re==="string") this.versions.get(message.re)?.(message.version);
        return;
      case "pong":
        if (this.options.takeoverStateDir && Array.isArray(message.observeTakeovers))
          this.observed = new Set(message.observeTakeovers.filter((id): id is string => typeof id === "string"));
        this.pendingPing = undefined;
        return;
      case "events_ack":
        this.events.truncate(String(message.workerId), Number(message.upTo));
        return;
      case "resync": {
        const workerId = String(message.workerId);
        const from = Number(message.from);
        const { replay, gapFrom, gapTo } = this.events.rangeAvailable(from, workerId);
        if (gapFrom !== null && gapTo !== null) {
          // The local log already evicted the requested range (size cap): report the gap; the
          // DO marks it on the timeline and reconciles (protocol §4.3).
          this.send(ws, { t: "events_gap", workerId, from: gapFrom, to: gapTo });
        }
        this.enqueue(replay);
        this.scheduleFlush();
        return;
      }
      case "cmd":
        this.handleCmd(ws, message as unknown as CmdMessage);
        return;
      case 'agent_models': {
        const parsed = AgentModelsRequestSchema.safeParse(message);
        if (!parsed.success) return;
        const request = parsed.data;
        if (!this.options.discoverModels || this.discoveringModels) {
          this.send(ws, { t: 'agent_models_result', re: request.id, ok: false, code: this.discoveringModels ? 'busy' : 'unsupported' });
          return;
        }
        this.discoveringModels = true;
        void this.options.discoverModels(request.agent).then(raw => {
          const catalog = AgentModelCatalogSchema.parse(raw);
          if (this.ws === ws) this.send(ws, { t: 'agent_models_result', re: request.id, ok: true, catalog });
        }).catch(() => {
          if (this.ws === ws) this.send(ws, { t: 'agent_models_result', re: request.id, ok: false, code: 'discovery_failed' });
        }).finally(() => { this.discoveringModels = false; });
        return;
      }
      case "directory_list": {
        const parsed = DirectoryListMessageSchema.safeParse(message);
        if (!parsed.success) return;
        const request = parsed.data;
        if (this.directoryReads >= 4) {
          this.send(ws, { t: "directory_listing", re: request.id, ok: false, code: "busy" } satisfies DirectoryListingMessage);
          return;
        }
        this.directoryReads++;
        void browseDirectory(request).then((result) => {
          if (this.ws === ws) this.send(ws, { t: "directory_listing", re: request.id, ...result } satisfies DirectoryListingMessage);
        }).finally(() => { this.directoryReads--; });
        return;
      }
      case "machine_stats": {
        const req=MachineStatsMessageSchema.safeParse(message);
        if (!this.welcomed || this.ws!==ws || !req.success || this.statsBusy || !this.options.machineStats) return;
        this.statsBusy=true;
        void this.options.machineStats().then(data=>{
          if (this.ws===ws && this.welcomed) this.send(ws,{t:"machine_stats_result",re:req.data.id,...data});
        }).catch(()=>{}).finally(()=>{this.statsBusy=false;});
        return;
      }
      case "worker_diff":
        return this.dispatchBoundedRpc(ws, message, WorkerDiffMessageSchema, this.options.diffWorker, (r) => ({ workerId: r.workerId, filePath: r.filePath, contextLines: r.contextLines }), "worker_diff_result", "diff", 4, "diff_failed");
      case "worker_checkpoint":
        return this.dispatchBoundedRpc(ws, message, WorkerCheckpointMessageSchema, this.options.checkpointWorker, (r) => ({ workerId: r.workerId }), "worker_checkpoint_result", "checkpoint", 4, "read_failed");
      case "repo_skill_op":
        return this.dispatchBoundedRpc(ws, message, RepoSkillOpMessageSchema, this.options.repoSkillOp, (r) => r.op, "repo_skill_result", "repo_skill", 4, "io_failed");
      case "worktree_audit":
        return this.dispatchBoundedRpc(ws, message, WorktreeAuditMessageSchema, this.options.auditWorktrees, (r) => (r.repoId !== undefined ? { repoId: r.repoId } : {}), "worktree_audit_result", "worktree", 2, "audit_failed");
      case "worktree_cleanup":
        return this.dispatchBoundedRpc(ws, message, WorktreeCleanupMessageSchema, this.options.cleanupWorktrees, (r) => r.op, "worktree_cleanup_result", "worktree", 2, "cleanup_failed");
      case "run_probe":
        return this.dispatchBoundedRpc(ws, message, RunProbeMessageSchema, this.options.runProbe, (r) => ({ probeName: r.probeName, ...(r.repoId !== undefined ? { repoId: r.repoId } : {}) }), "probe_result", "probe", 4, "probe_failed");
      case "git_pr_diff":
        return this.dispatchBoundedRpc(ws, message, GitPrDiffMessageSchema, this.options.gitPrDiff, ({ t: _t, id: _id, ...args }) => args, "git_pr_diff_result", "pr_diff", 4, "diff_failed");
      case "export_worker_patch":
        return this.dispatchBoundedRpc(ws, message, ExportWorkerPatchMessageSchema, this.options.exportWorkerPatch, (r) => ({ workerId: r.workerId, ...(r.maxBytes !== undefined ? { maxBytes: r.maxBytes } : {}) }), "export_worker_patch_result", "patch_export", 4, "diff_failed", true);
      case "premerge_verify":
        return this.dispatchBoundedRpc(ws, message, PremergeVerifyMessageSchema, this.options.premergeVerify, ({ t: _t, id: _id, ...args }) => args, "premerge_verify_result", "premerge", 2, "premerge_failed", true);
      case "account_op":
        return this.dispatchBoundedRpc(ws, message, AccountOpMessageSchema, this.options.accountOp, (r) => r.op, "account_op_result", "account", 2, "io_failed", true);
      case "artifact_upload_ack": {
        const parsed = ArtifactUploadAckMessageSchema.safeParse(message);
        if (!parsed.success) return;
        const pending = this.pendingArtifactUploads.get(parsed.data.re);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingArtifactUploads.delete(parsed.data.re);
        pending.resolve(parsed.data);
        return;
      }
      case "history_req": {
        // §6.6: same wire as cmd but deliberately outside the outbox/command log — a fresh
        // request per browser view, deduped by nothing, re-sent by nobody.
        const req = message as { id?: unknown; workerId?: unknown; since?: unknown; maxBytes?: unknown; format?: unknown };
        if (typeof req.id !== "string" || typeof req.workerId !== "string") return;
        if (this.history) {
          this.history.onRequest({
            id: req.id,
            workerId: req.workerId,
            since: typeof req.since === "string" && req.since.length > 0 ? req.since : undefined,
            maxBytes: typeof req.maxBytes === "number" ? req.maxBytes : undefined,
            ...(req.format === "full" ? { format: "full" as const } : {}),
          });
        } else {
          this.send(ws, { t: "error", re: req.id, code: "unsupported", message: "history reads are not available on this connector", retriable: false });
        }
        return;
      }
      case "history_ack": {
        if (typeof message.re === "string" && typeof message.n === "number") this.history?.onAck(message.re, message.n);
        return;
      }
      case "error": {
        const code = typeof message.code === "string" ? message.code : "unknown";
        const msg = typeof message.message === "string" ? message.message : "protocol error";
        if (typeof message.re === "string") {
          const pending = this.pendingArtifactUploads.get(message.re);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingArtifactUploads.delete(message.re);
            if (code === "unsupported") {
              pending.resolve({ ok: false, code: "unsupported", message: msg });
            } else {
              const mapped =
                code === "too_large"
                  ? "too_large"
                  : code === "bad_request"
                    ? "bad_request"
                    : "internal";
              pending.resolve({
                t: "artifact_upload_ack",
                re: message.re,
                ok: false,
                code: mapped,
                message: msg,
              });
            }
          }
        }
        this.options.onProtocolError?.({
          code,
          message: msg,
          ...(typeof message.re === "string" ? { re: message.re } : {}),
          ...(typeof message.retriable === "boolean" ? { retriable: message.retriable } : {}),
        });
        return;
      }
      default:
        return;
    }
  }

  private dispatchBoundedRpc<
    K extends keyof BoundedRpcResultMap,
    TReq extends { id: string },
    TArgs,
    TRes extends BoundedRpcPayload<K>,
  >(
    ws: WebSocket,
    message: Record<string, unknown>,
    schema: { safeParse: (input: unknown) => { success: true; data: TReq } | { success: false } },
    handler: ((args: TArgs) => Promise<TRes>) | undefined,
    extractArgs: (req: TReq) => TArgs,
    resultType: K,
    slotKey: string,
    maxInFlight: number,
    fallbackCode: BoundedRpcErrorCode<K>,
    includeErrorMessage = false,
  ): void {
    const parsed = schema.safeParse(message);
    if (!parsed.success) return;
    const req = parsed.data;
    if (!handler) {
      const frame = { t: resultType, re: req.id, ok: false as const, code: "unsupported" as const } as BoundedRpcResultMap[K];
      this.send(ws, frame);
      return;
    }
    const current = this.rpcInFlight.get(slotKey) ?? 0;
    if (current >= maxInFlight) {
      const frame = { t: resultType, re: req.id, ok: false as const, code: "busy" as const } as BoundedRpcResultMap[K];
      this.send(ws, frame);
      return;
    }
    this.rpcInFlight.set(slotKey, current + 1);
    void Promise.resolve()
      .then(() => handler(extractArgs(req)))
      .then((result) => {
        const frame = { ...result, t: resultType, re: req.id } as unknown as BoundedRpcResultMap[K];
        if (this.ws === ws) this.send(ws, frame);
      })
      .catch((err) => {
        const msg = includeErrorMessage && err instanceof Error ? err.message.slice(0, 300) : undefined;
        const frame = { t: resultType, re: req.id, ok: false as const, code: fallbackCode, ...(msg ? { message: msg } : {}) } as BoundedRpcResultMap[K];
        if (this.ws === ws) this.send(ws, frame);
      })
      .finally(() => {
        const next = (this.rpcInFlight.get(slotKey) ?? 1) - 1;
        if (next <= 0) this.rpcInFlight.delete(slotKey);
        else this.rpcInFlight.set(slotKey, next);
      });
  }

  private handleCmd(ws: WebSocket, cmd: CmdMessage): void {
    // ADR-0022 has its own transactional log. Never answer from cmdId alone.
    if (isTakeoverCommand(cmd.kind) && this.options.takeoverStateDir && this.options.handleCommand) {
      // The result follows a durable phase write. Do not acknowledge an unlogged preflight.
      void this.options.handleCommand(cmd).then(result => {
        if (this.ws === ws) this.send(ws,{t:"cmd_result",re:cmd.id,...result});
      }).catch(() => {});
      return;
    }
    const known = this.commands.get(cmd.id);
    if (known) {
      if (known.state === "done" || known.state === "failed") {
        this.send(ws, { t: "cmd_ack", re: cmd.id, status: "duplicate", result: known.result ?? undefined });
      } else if (known.state === "ambiguous") {
        this.send(ws, { t: "cmd_ack", re: cmd.id, status: "ambiguous" });
      } else {
        // accepted/sending: already in flight; the result will arrive separately.
        this.send(ws, { t: "cmd_ack", re: cmd.id, status: "accepted" });
      }
      return;
    }
    // ADR-0021 review MF-3: reject `start_worker` at the door BEFORE writing `command` or sending
    // `cmd_ack { accepted }`, so a socket drop right after refusal can never strand Steward's outbox
    // in `'accepted'`. Steward's `handleCmdAck(rejected, machine_draining)` parks the row cleanly.
    if (
      cmd.kind === "start_worker" &&
      (this.options.getDrainStatus?.().draining === true || this.store.isDraining())
    ) {
      this.send(ws, { t: "cmd_ack", re: cmd.id, status: "rejected", code: MACHINE_DRAINING_ERROR_CODE });
      return;
    }
    this.commands.begin(cmd.id, commandMeta(cmd));
    const handler = this.options.handleCommand;
    if (!handler) {
      this.commands.settle(cmd.id, { ok: false, error: { code: "unsupported" } });
      this.send(ws, { t: "cmd_ack", re: cmd.id, status: "rejected", code: "unsupported" });
      return;
    }
    this.send(ws, { t: "cmd_ack", re: cmd.id, status: "accepted" });
    void this.runHandler(ws, handler, cmd);
  }

  private async runHandler(ws: WebSocket, handler: CommandHandler, cmd: CmdMessage): Promise<void> {
    this.commands.markSending(cmd.id);
    let result: CommandResult;
    try {
      result = await handler(cmd);
    } catch (err) {
      result = { ok: false, error: { code: "internal", message: err instanceof Error ? err.message : String(err) } };
    }
    // A zombie continuation (the handler outliving a shutdown/crash in tests; a stopping
    // daemon racing its last command in production) must not crash the process on the way
    // out: the restarted connector's recovery already owns the row, and the socket is gone.
    const errCode =
      !result.ok && result.error && typeof result.error === "object"
        ? (result.error as { code?: unknown }).code
        : undefined;
    try {
      // ADR-0021 Decision 1: a `start_worker` refused at the door with `machine_draining`
      // performed zero local work; drop the dedup record so Steward's retry after drain ends
      // executes cleanly instead of looping on `duplicate`.
      if (cmd.kind === "start_worker" && errCode === MACHINE_DRAINING_ERROR_CODE) {
        this.commands.forget(cmd.id);
      } else {
        this.commands.settle(cmd.id, result);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ERR_INVALID_STATE") throw err;
      console.error("[otto] late command settle skipped (store closed):", cmd.id);
      return;
    }
    this.send(ws, { t: "cmd_result", re: cmd.id, ok: result.ok, data: result.data, error: result.error });
  }

  // ---- heartbeat ----

  private startPingTimer(ws: WebSocket): void {
    this.clearConnectionTimers();
    this.pingTimer = setInterval(() => this.pingTick(ws), this.pingIntervalMs);
  }

  private observed = new Set<string>();
  private nextObservation = 0;
  private pingTick(ws: WebSocket): void {
    if (this.ws !== ws || this.stopped || ws.readyState !== this.WebSocketImpl.OPEN) return;
    const now = Date.now();
    const pongOverdue = this.pendingPing && now - this.pendingPing.sentAt > this.pongTimeoutMs;
    const dead = now - this.lastFrameAt > this.deadAfterMs;
    if (pongOverdue || dead) {
      // Half-dead link (spike bug 10): terminate forces an immediate TCP teardown so the
      // reconnect loop builds a fresh connection instead of buffering into a black hole.
      try {
        ws.terminate();
      } catch {
        // already closed; the close handler drives reconnection
      }
      return;
    }
    if (this.pendingPing) return; // still waiting for the previous pong
    this.pendingPing = { id: ulid(), sentAt: now };
    const stateDir = this.options.takeoverStateDir;
    if (stateDir && this.observed.size && now >= this.nextObservation) {
      this.nextObservation = now + HALF_HOUR;
      void observeTakeovers(this.store,stateDir,this.observed,now,() => this.ws === ws && this.welcomed).catch(() => {});
    }
    const ready = stateDir ? this.store.database.prepare(`SELECT takeoverId, notifiedHead AS head FROM owner_takeover
      WHERE status='ACTIVE' AND observedHead=notifiedHead AND cleanSince<=?`).all(now-4*HALF_HOUR) : [];
    this.send(ws, { t: "ping", id: this.pendingPing.id, ...(ready.length ? {takeovers:ready} : {}) });
  }

  private clearConnectionTimers(): void {
    if (this.options.takeoverStateDir) {
      resetObservations(this.store);
      this.nextObservation = 0;
      this.observed.clear();
    }
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.preFlushRetryTimer) clearTimeout(this.preFlushRetryTimer);
    this.preFlushRetryTimer = undefined;
    this.pendingPing = undefined;
  }

  // ---- event batching (protocol §3.6: 250ms | 50 items | 64KiB, whichever first) ----

  private enqueue(events: StoredEvent[]): void {
    if (events.length === 0) return;
    const queued = new Set(this.sendQueue.map((e) => `${e.workerId}:${e.seq}`));
    for (const event of events) {
      const key = `${event.workerId}:${event.seq}`;
      if (!queued.has(key)) {
        this.sendQueue.push(event);
        queued.add(key);
      }
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.sendQueue.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, this.batchMs);
  }

  private flush(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== this.WebSocketImpl.OPEN || !this.welcomed || this.flushingBlocked) return; // stays queued; retried after welcome
    const id = ulid();
    const envelopeBytes = Buffer.byteLength(JSON.stringify({ t: "events", id, batch: [] }), "utf8");
    const maxBatchBytes = Math.min(this.batchBytes, this.maxMessageBytes);
    const batch: StoredEvent[] = [];
    let bytes = envelopeBytes;
    while (this.sendQueue.length > 0 && batch.length < this.batchEvents) {
      let next = this.sendQueue[0]!;
      let size = Buffer.byteLength(next.payload, "utf8");
      if (envelopeBytes + size > this.maxMessageBytes) {
        next = this.events.quarantine(next, this.maxMessageBytes);
        this.sendQueue[0] = next;
        size = Buffer.byteLength(next.payload, "utf8");
      }
      // Even a failure notice must fit: unusual oversized identities must not restart
      // the poison-event loop. Keep it durable and surface the refusal locally instead.
      if (envelopeBytes + size > this.maxMessageBytes) {
        console.error("[otto] event failure notice exceeds transport limit; event retained locally");
        break;
      }
      const nextBytes = bytes + size + (batch.length > 0 ? 1 : 0); // JSON array comma
      if (batch.length > 0 && nextBytes > maxBatchBytes) break;
      batch.push(this.sendQueue.shift()!);
      bytes = nextBytes;
    }
    if (batch.length === 0) return;
    this.send(ws, { t: "events", id, batch: batch.map((e) => JSON.parse(e.payload)) });
    if (this.sendQueue.length > 0) this.scheduleFlush();
  }

  private send(ws: WebSocket, message: Record<string, unknown>): void {
    if (ws.readyState !== this.WebSocketImpl.OPEN) return;
    ws.send(JSON.stringify(message));
  }

  private scheduleReconnect(): void {
    const jitter = Math.floor(Math.random() * this.backoffMs * 0.2);
    const delay = this.backoffMs + jitter;
    this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
    setTimeout(() => {
      if (!this.stopped) this.connectOnce();
    }, delay);
  }
}

function toWsOrigin(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.origin;
}

function commandMeta(cmd: CmdMessage): import("./commands.ts").CommandMeta {
  const workerId = typeof cmd.args?.workerId === "string" && cmd.args.workerId.length > 0 ? cmd.args.workerId : cmd.workerId;
  return { workerId: workerId ?? null, kind: cmd.kind };
}
