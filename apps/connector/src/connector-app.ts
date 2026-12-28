// Composition root: LocalStore + WorkerManager + ConnectorClient. Commands arriving on the
// authenticated connection drive the WorkerManager through the client's handleCommand hook
// (CommandLog dedup happens there); worker events flow back via client.emit — persisted to
// the durable EventLog before the wire (connector-pi.md §11.3, connector-do-protocol.md §7.1).
// On boot the §9.1 reconciliation runs BEFORE the first hello, so the hello.workers snapshot
// the DO reconciles against already reflects the crash (issue #12).
import { spawn } from "node:child_process";
import os from "node:os";
import { isAbsolute, join } from "node:path";
import { machineStats, resources, PressureDetector } from "./machine-stats.ts";
import { ConnectorClient, type ClientOptions } from "./client.ts";
import { CommandLog, type CommandResult } from "./commands.ts";
import {
  AccountOpErrorCodeSchema,
  RegisterRepoArgsSchema,
  type AccountOpArgs,
  type AccountOpErrorCode,
  type AccountOpResult,
  type AgentAccountSummary,
  type CmdMessage,
} from "@isaac2ingrid/protocol";
import { AccountLoginManager } from "./account-login.ts";
import {
  AccountError,
  addAccountSlot,
  assertAccountSlotRemovable,
  removeAccountSlot,
  setAccountSlotEnabled,
  summarizeAgentAccounts,
} from "./accounts.ts";
import { registerRepository } from "./repository.ts";
import { EventLog } from "./events.ts";
import { repoHookCapabilitySummary } from "./hooks.ts";
import { scanRepoSkillBriefsSync } from "./repo-skills.ts";
import type { LocalStore } from "./store.ts";
import type { StallWatchdogOptions } from "./watchdog.ts";
import { CommandError, WorkerManager, type RecoveryOptions } from "./worker-manager.ts";
import type { AgentAdapter } from "./agent.ts";
import { PiAdapter } from "./pi-adapter.ts";
import { ClaudeAdapter, claudeCommandFromEnv, detectClaude } from "./claude-adapter.ts";
import { CodexAdapter, codexCommandFromEnv, detectCodex, resolveDefaultCodexCommand } from "./codex-adapter.ts";
import {
  AcpAdapter,
  agenticaCommandFromEnv,
  detectAgentica,
  detectOpenCode,
  opencodeCommandFromEnv,
} from "./acp-adapter.ts";
import {
  CommandAdapter,
  detectCommandBinary,
  dshCommandFromEnv,
  presetFromStoredConfig,
  zcodeCommandFromEnv,
  type CommandAgentKind,
  type StoredCommandAdapterConfig,
} from "./command-adapter.ts";
import { runApprovedProbe, verifyProbeApproval } from "./probes.ts";
import { collectZeroCheckoutPrDiff } from "./pr-diff.ts";
import { sendDesktopNotification, type DesktopExecFn } from "./desktop-notify.ts";
import {
  AUTO_UPGRADE_DRAIN_TIMEOUT_MS,
  runAutoUpgradeTick,
  type ActiveWorkItem,
  type AutoUpgradeTickOutcome,
} from "./drain.ts";
import { PACKAGE_NAME, runDrainUpgrade } from "./upgrade.ts";
import type { Exec, ServiceInstaller } from "./service.ts";
import { VERSION } from "./version.ts";
import type { PrExec } from "./pr.ts";

export interface ConnectorAppOptions {
  store: LocalStore;
  stateDir: string;
  machineName?: string;
  WebSocketImpl?: ClientOptions["WebSocketImpl"];
  /** Per-URL `ws` proxy agent (issue #68), forwarded to the client. */
  wsAgent?: ClientOptions["wsAgent"];
  /** Every agent to drive (issue #17); defaults to pi plus Claude Code when installed.
   *  Overrides `adapter` when both are given. */
  adapters?: AgentAdapter[];
  /** Single-adapter override (tests inject fake-pi). */
  adapter?: import("./agent.ts").AgentAdapter;
  /** The claude argv prefix for the default adapter set (issue #17); tests point it at
   *  fake-claude. Ignored when `adapters`/`adapter` is given. */
  claudeCommand?: string[];
  /** The codex argv prefix for the default adapter set; tests point it at fake-codex. */
  codexCommand?: string[];
  /** §9 recovery knobs (tests shrink timers and inject process I/O). */
  recovery?: RecoveryOptions;
  /** Stall-watchdog knobs (tests shrink timers and inject CPU samples). */
  watchdog?: StallWatchdogOptions;
  /** pr_worker knobs (issue #21): the exec seam scripts gh/git in tests. */
  pr?: { exec?: PrExec; timeoutMs?: number };
  /** Stage 5 desktop notification override for tests. */
  desktopNotifyExec?: DesktopExecFn;
  /** ADR-0021: local drain control poll interval (default 1000 ms). */
  drainPollMs?: number;
  /** ADR-0021 Decision 3: autoUpgrade scheduler knobs & test seams. */
  autoUpgrade?: {
    enabled?: boolean;
    tickIntervalMs?: number;
    checkIntervalMs?: number;
    retryBackoffMs?: number;
    drainTimeoutMs?: number;
    currentVersion?: string;
    currentEntry?: string;
    exec?: Exec;
    getService?: (entryPath: string) => ServiceInstaller | null;
    /** ADR-0021 review MF-1: detached external restart seam for in-process `autoUpgrade: "drain"`. */
    detachedRestart?: (meta: {
      entryPath: string;
      from: string;
      to: string;
      elapsedMs: number;
      drainedWorkers: number;
      drained: boolean;
    }) => Promise<boolean>;
    readVersion?: (pkgRoot: string) => string | null;
    now?: () => number;
  };
  /** Coarse lifecycle logging (daemon): event names and ids only, never session content. */
  log?: (event: string, fields?: Record<string, unknown>) => void;
  /** Connection lifecycle hooks, forwarded to the client (the daemon logs these). */
  onWelcome?: ClientOptions["onWelcome"];
  onClose?: ClientOptions["onClose"];
  onProtocolError?: ClientOptions["onProtocolError"];
}

/** §12: clamp(floor(0.5 × total memory MB / 250 MB), 1, 8), configurable later. */
export function maxWorkersFromMemory(): number {
  return Math.min(8, Math.max(1, Math.floor(0.5 * (os.totalmem() / 1_000_000) / 250)));
}

/** Issue #17 + Stage 2: the connector's default agent set — pi always, plus installed external
 *  CLIs (`claude-code`, `codex`, `opencode`, `agentica`) and locally allowlisted
 *  `CommandAdapter` presets (`dsh`, `zcode`, `command`). */
export function defaultAdapters(
  stateDir: string,
  claudeCommand: string[] = claudeCommandFromEnv() ?? ["claude"],
  codexCommand: string[] = codexCommandFromEnv() ?? ["codex"],
  commandConfigs?: Partial<Record<CommandAgentKind, StoredCommandAdapterConfig>>,
): AgentAdapter[] {
  const adapters: AgentAdapter[] = [new PiAdapter({ stateDir })];
  const claude = detectClaude(claudeCommand);
  if (claude.installed) {
    adapters.push(
      new ClaudeAdapter({
        stateDir,
        command: claudeCommand,
        version: claude.version,
        ...(claude.authStatus ? { authStatus: claude.authStatus } : {}),
      }),
    );
  }
  const codex = detectCodex(codexCommand);
  if (codex.installed) {
    adapters.push(
      new CodexAdapter({
        stateDir,
        command: codexCommand,
        version: codex.version,
        ...(codex.authStatus ? { authStatus: codex.authStatus } : {}),
      }),
    );
  }
  const opencodeCmd = opencodeCommandFromEnv() ?? ["opencode"];
  const opencode = detectOpenCode(opencodeCmd);
  if (opencode.installed) {
    adapters.push(
      new AcpAdapter({
        kind: "opencode",
        stateDir,
        command: opencodeCmd,
        version: opencode.version,
        ...(opencode.authStatus ? { authStatus: opencode.authStatus } : {}),
      }),
    );
  }
  const agenticaCmd = agenticaCommandFromEnv() ?? ["agentica"];
  const agentica = detectAgentica(agenticaCmd);
  if (agentica.installed) {
    adapters.push(
      new AcpAdapter({
        kind: "agentica",
        stateDir,
        command: agenticaCmd,
        version: agentica.version,
        ...(agentica.authStatus ? { authStatus: agentica.authStatus } : {}),
      }),
    );
  }

  const dshEnv = dshCommandFromEnv();
  const zcodeEnv = zcodeCommandFromEnv();
  const effectiveCommands: Partial<Record<CommandAgentKind, StoredCommandAdapterConfig>> = {
    ...(dshEnv ? { dsh: { enabled: true, command: dshEnv } } : {}),
    ...(zcodeEnv ? { zcode: { enabled: true, command: zcodeEnv } } : {}),
    ...commandConfigs,
  };
  for (const kind of ["dsh", "zcode", "command"] as const) {
    const entry = effectiveCommands[kind];
    if (!entry || !entry.enabled || !Array.isArray(entry.command) || entry.command.length === 0) continue;
    const detected = detectCommandBinary(entry.command);
    if (!detected.installed) continue;
    adapters.push(
      new CommandAdapter({
        stateDir,
        preset: presetFromStoredConfig(kind, entry),
        version: detected.version,
        ...(detected.authStatus ? { authStatus: detected.authStatus } : {}),
      }),
    );
  }
  return adapters;
}

export class ConnectorApp {
  private readonly store: LocalStore;
  private readonly stateDir: string;
  private readonly log?: (event: string, fields?: Record<string, unknown>) => void;
  readonly manager: WorkerManager;
  readonly client: ConnectorClient;
  readonly loginManager: AccountLoginManager;
  private commandLog: CommandLog;
  private stopped = false;
  private readonly accountSlotLocks = new Map<string, Promise<void>>();
  private readonly runningProbes = new Map<string, { probeName: string; repoId?: string }>();
  private activeProbeSeq = 0;
  private readonly drainPollMs: number;
  private readonly autoUpgradeOpts: ConnectorAppOptions["autoUpgrade"];
  private readonly now: () => number;
  private readonly pressure = new PressureDetector();
  private sampleTime=0;
  private lastPressureSent=0;
  private sampling=false;
  private async pollPressure() {
    if (this.sampling || this.now()-this.sampleTime<30000 && this.sampleTime>0) return;
    this.sampling=true;
    try {
      const prev=this.pressure.value;
      const pressure=this.pressure.observe(await resources(this.store.listRepos()));
      this.sampleTime=this.now();
      if (!this.stopped && (prev!==pressure || this.sampleTime-this.lastPressureSent>=120000)) {
        if (this.client.sendMachineStatus({draining:this.store.isDraining(this.sampleTime),pressure,pressureAt:this.sampleTime}))
          this.lastPressureSent=this.sampleTime;
      }
    } finally { this.sampling=false; }
  }

  private drainPollTimer?: NodeJS.Timeout;
  private autoUpgradeTimer?: NodeJS.Timeout;
  private lastAnnouncedDraining: boolean | null = null;
  private lastActiveWorkSig = "";
  private autoUpgradeInFlight = false;

  constructor(options: ConnectorAppOptions) {
    this.store = options.store;
    this.stateDir = options.stateDir;
    this.log = options.log;
    this.drainPollMs = Math.max(20, options.drainPollMs ?? 1_000);
    this.autoUpgradeOpts = options.autoUpgrade;
    this.now = options.autoUpgrade?.now ?? Date.now;
    this.commandLog = new CommandLog(options.store.database);
    const adapters =
      options.adapters ??
      (options.adapter
        ? [options.adapter]
        : defaultAdapters(
            options.stateDir,
            options.claudeCommand,
            options.codexCommand,
            options.store.getCommandAdaptersConfig(),
          ));
    this.manager = new WorkerManager({
      checkpointVersion:(workerId,threadId)=>this.client.checkpointVersion(workerId,threadId),
      store: options.store,
      stateDir: options.stateDir,
      adapters,
      recovery: options.recovery,
      // Detection failures must surface in the daemon log, never as an unhandled rejection
      // (Node's default would crash the connector over its own watchdog). A caller-supplied
      // onError runs FIRST and unconditionally — it may be the only sink wired (PR #46
      // review finding 2: the spread used to let the log overwrite it).
      watchdog: {
        ...options.watchdog,
        onError: (err) => {
          options.watchdog?.onError?.(err);
          this.log?.("watchdog_error", { error: err instanceof Error ? err.message : String(err) });
        },
      },
      pr: options.pr,
      emit: (workerId, fields) => {
        this.log?.("worker_event", { workerId, type: fields.type });
        this.client.emit(workerId, fields);
        this.maybeNotifyDesktop(workerId, fields, options.desktopNotifyExec);
      },
      uploadMedia:item=>this.client.uploadMedia(item),
      uploadArtifact: (item) => this.client.uploadArtifact(item),
      onExpectMarker: (cmdId, meta) => this.commandLog.expectMarker(cmdId, meta),
    });

    const codexAdapter = adapters.find((a): a is CodexAdapter => a.kind === "codex");
    let cachedCodexCommand: string[] | undefined = options.codexCommand;
    this.loginManager = new AccountLoginManager({
      store: options.store,
      stateDir: options.stateDir,
      codexCommand: () => {
        if (options.codexCommand) return options.codexCommand;
        if (codexAdapter && "launchResolution" in codexAdapter && !codexAdapter.launchResolution.error && codexAdapter.launchResolution.argv.length > 0) {
          return codexAdapter.launchResolution.argv;
        }
        return (cachedCodexCommand ??= resolveDefaultCodexCommand());
      },
      onSettled: (settlement) => {
        this.log?.("account_login_settled", {
          loginId: settlement.loginId,
          agent: settlement.agent,
          slot: settlement.slot,
          status: settlement.status,
        });
        if (!this.stopped && this.store.isOpen) {
          this.client.sendAccountStatus({
            ...settlement,
            accounts: this.accountsSnapshot(),
          });
        }
      },
    });

    this.client = new ConnectorClient({
      store: options.store,
      machineName: options.machineName,
      WebSocketImpl: options.WebSocketImpl,
      wsAgent: options.wsAgent,
      handleCommand: (cmd: CmdMessage) => this.runCommand(cmd),
      snapshot: () => this.snapshot(),
      machineStats:()=>machineStats(this.store.listRepos(),()=>this.manager.resourceRoots()),
      getPressure:()=>({pressure:this.pressure.value,pressureAt:this.sampleTime}),
      workersSnapshot: () => this.workersSnapshot(),
      discoverModels: agent => this.manager.refreshAgentModels(agent),
      reviewGuardV1: true,
      diffWorker: (request) => {
        this.log?.("worker_diff_requested", { workerId: request.workerId, hasFilePath: Boolean(request.filePath) });
        return this.manager.diffWorker(request);
      },
      checkpointWorker: (request) => {
        this.log?.("worker_checkpoint_requested", { workerId: request.workerId });
        return this.manager.checkpointWorker(request);
      },
      repoSkillOp: (op) => {
        this.log?.("repo_skill_op_requested", { action: op.action, repoId: op.scope.repoId });
        return this.manager.repoSkillOp(op);
      },
      auditWorktrees: (args) => {
        this.log?.("worktree_audit_requested", { repoId: args.repoId ?? null });
        return this.manager.auditWorktrees(args);
      },
      cleanupWorktrees: (op) => {
        this.log?.("worktree_cleanup_requested", { targetCount: op.targets.length, pruneCount: op.pruneRepoIds?.length ?? 0 });
        return this.manager.cleanupWorktrees(op);
      },
      runProbe: async (args) => {
        this.log?.("probe_requested", { probeName: args.probeName, repoId: args.repoId ?? null });
        if (this.store.isDraining(this.now())) {
          return { ok: false, code: "machine_draining", message: "machine is draining and not accepting new probes" };
        }
        let cwd: string | undefined;
        if (args.repoId) {
          const repo = this.store.getRepo(args.repoId);
          if (!repo) return { ok: false, code: "not_registered_repo", message: `repo ${args.repoId} is not registered` };
          cwd = repo.path;
        }
        const cfg = this.store.getProbeConfig(args.probeName);
        const probeKey = `probe:${args.probeName}:${++this.activeProbeSeq}`;
        this.runningProbes.set(probeKey, { probeName: args.probeName, ...(args.repoId ? { repoId: args.repoId } : {}) });
        try {
          return await runApprovedProbe({
            stateDir: this.stateDir,
            config: cfg,
            cwd,
            proxy: this.store.getProxyConfig(),
            secrets: this.manager.redactionSecrets(),
          });
        } finally {
          this.runningProbes.delete(probeKey);
        }
      },
      gitPrDiff: async (args) => {
        this.log?.("git_pr_diff_requested", { repoId: args.repoId, prNumber: args.prNumber ?? null });
        const repo = this.store.getRepo(args.repoId);
        if (!repo) return { ok: false, code: "not_registered_repo", message: `repo ${args.repoId} is not registered` };
        if (repo.capability.kind !== "git") return { ok: false, code: "not_git_repo", message: `repo ${repo.name} is not a git repository` };
        return collectZeroCheckoutPrDiff({
          repoPath: repo.path,
          defaultBranch: repo.capability.defaultBranch,
          args,
          proxy: this.store.getProxyConfig(),
        });
      },
      exportWorkerPatch: (request) => {
        this.log?.("export_worker_patch_requested", { workerId: request.workerId });
        return this.manager.exportWorkerPatch(request);
      },
      qualityGates: true,
      inPlaceHandoff: true,
      takeoverStateDir: this.stateDir,
      artifactUpload: true,
      getDrainStatus: () => {
        if (!this.store.isOpen) return { draining: false };
        const nowMs = this.now();
        const draining = this.store.isDraining(nowMs);
        const ctrl = draining ? this.store.getDrainControl() : null;
        return {
          draining,
          ...(draining && ctrl?.drainRequestedAt ? { drainingSince: ctrl.drainRequestedAt } : {}),
        };
      },
      beforeEventFlush: () => this.manager.flushPendingArtifactUploads(),
      premergeVerify: (args) => {
        this.log?.("premerge_verify_requested", { repoId: args.repoId, groupId: args.groupId, legs: args.legs.length });
        return this.manager.premergeVerify(args);
      },
      accountOp: (op) => {
        this.log?.("account_op_requested", { action: op.action, agent: op.agent, slot: op.slot });
        return this.executeAccountOp(op);
      },
      // L3 raw-history reads (§11.4): live get_entries while the process runs, the session
      // JSONL along the current branch otherwise. Logged at lifecycle level only — the
      // transcript itself never reaches the log.
      loadHistory: (workerId, since, maxBytes, format) => {
        this.log?.("history_requested", { workerId, since: since ?? null, maxBytes, format: format ?? "summary" });
        return this.manager.history(workerId, since, maxBytes, format);
      },
      onWelcome: (welcome) => {
        if (!this.stopped && this.store.isOpen) {
          this.store.setLastConnectionError(null);
          this.announceMachineStatusOnWelcome();
          void this.pollPressure().catch(() => {});
        }
        options.onWelcome?.(welcome);
      },
      onProtocolError: (err) => {
        this.log?.("steward_error", err);
        const connErrCodes = new Set(["unauthorized", "hello_rejected", "forbidden", "rate_limited", "protocol_error"]);
        if (!this.stopped && this.store.isOpen && connErrCodes.has(err.code)) {
          this.store.setLastConnectionError(`${err.code}: ${err.message}`);
        }
        options.onProtocolError?.(err);
      },
      onClose: (code, reason) => {
        if (!this.stopped && this.store.isOpen && code !== 1000 && code !== 1001) {
          const summary = reason ? `closed (${code}): ${reason}` : `closed (${code})`;
          this.store.setLastConnectionError(summary);
        }
        options.onClose?.(code, reason);
      },
    });
  }

  /**
   * Reconcile first (§9.1: orphan cleanup, stale locks, session-tail checks, resume
   * scheduling), then connect — the first hello's workers snapshot and bootId let the DO
   * reconcile against post-crash reality instead of stale pre-crash states. Reconciliation
   * is local disk I/O and process cleanup only, so this returns quickly; callers that don't
   * care (the daemon) may fire-and-forget, but awaiting keeps startup failures visible.
   */
  async start(): Promise<void> {
    // Review S21: clear a previous daemon's `upgrade_installing` drain row BEFORE `reconcileStartup()`
    // so serial-repo `queued` write workers are immediately eligible for `pumpQueuedWorkers()` on boot.
    let clearedInstallDrain = false;
    if (this.store.isOpen && this.store.getDrainControl()?.drainReason === "upgrade_installing") {
      this.store.clearDrain();
      clearedInstallDrain = true;
    }
    await this.manager.reconcileStartup();
    if (clearedInstallDrain && !this.stopped) {
      this.manager.onDrainCleared();
    }
    for (const agent of this.manager.agents) {
      if (!this.stopped && agent.modelCatalog?.refreshable) {
        try { await this.manager.refreshAgentModels(agent.kind); }
        catch { this.log?.('model_discovery_failed', { agent: agent.kind }); }
      }
    }
    if (!this.stopped) {
      this.pollDrainControl();
      this.startDrainPollLoop();
      this.startAutoUpgradeLoop();
      this.client.start();
    }
  }

  stop(): void {
    this.stopped = true;
    this.stopDrainLoops();
    this.loginManager.stopAll();
    this.manager.stop();
    this.client.stop();
  }

  /** Test support: emulate a connector crash (issue #12 fault injection). */
  simulateCrash(): void {
    this.stopped = true;
    this.stopDrainLoops();
    this.loginManager.stopAll();
    this.manager.simulateCrash();
    this.client.stop();
  }

  /** ADR-0021 Decision 2: active work = `starting|running|recovering` workers + hooks + premerge + probes. */
  listActiveWork(): ActiveWorkItem[] {
    const items = this.manager.listActiveWork();
    for (const [key, probe] of this.runningProbes) {
      items.push({
        kind: "probe",
        id: key,
        detail: `probe ${probe.probeName}${probe.repoId ? ` (${probe.repoId})` : ""}`,
      });
    }
    return items;
  }

  /** Runs one local `daemon_control` poll tick (1s cadence in production; callable synchronously in tests). */
  pollDrainControl(): void {
    if (this.stopped || !this.store.isOpen) return;
    const nowMs = this.now();
    const control = this.store.getDrainControl();
    if (control && control.drainRequestedAt !== null && control.drainDeadline !== null && control.drainDeadline <= nowMs) {
      this.store.clearDrain();
      this.log?.("drain_expired", { reason: control.drainReason ?? null });
    }
    const draining = this.store.isDraining(nowMs);
    const active = this.listActiveWork();
    const sig = active.map((i) => `${i.kind}:${i.id}:${i.detail}`).join("|");
    // Refresh snapshot while draining OR while active hooks/probes are running (prevents >5s staleness — SF-4).
    if (draining || active.length > 0 || sig !== this.lastActiveWorkSig || control?.activeWorkUpdatedAt === null) {
      this.lastActiveWorkSig = sig;
      this.store.updateActiveWorkSnapshot(active, nowMs);
    }
    if (this.lastAnnouncedDraining !== null && this.lastAnnouncedDraining !== draining) {
      const freshCtrl = draining ? this.store.getDrainControl() : null;
      if (this.client.supportsMachineStatus) {
        this.client.sendMachineStatus({
          draining,
          ...(draining && freshCtrl?.drainRequestedAt ? { drainingSince: freshCtrl.drainRequestedAt } : {}),
          ...(draining && freshCtrl?.drainReason ? { reason: freshCtrl.drainReason } : {}),
        });
      }
      this.log?.("drain_state_changed", { draining, activeWorkCount: active.length });
      if (!draining) {
        this.manager.onDrainCleared();
      }
    }
    this.lastAnnouncedDraining = draining;
  }

  /** ADR-0021 Decision 3: executes one Connector-local `autoUpgrade` evaluation cycle. */
  async runAutoUpgradeCheck(): Promise<AutoUpgradeTickOutcome> {
    if (this.stopped || !this.store.isOpen) return { action: "off" };
    if (this.autoUpgradeInFlight) return { action: "deferred", reason: "draining", latest: "" };
    this.autoUpgradeInFlight = true;
    try {
      const currentVersion = this.autoUpgradeOpts?.currentVersion ?? VERSION;
      return await runAutoUpgradeTick({
        store: this.store,
        currentVersion,
        packageName: PACKAGE_NAME,
        quietHours: this.client.quietHours,
        listActiveWork: () => this.listActiveWork(),
        canRunDrainUpgrade: () => this.client.isWelcomed,
        exec: this.autoUpgradeOpts?.exec,
        now: this.now,
        checkIntervalMs: this.autoUpgradeOpts?.checkIntervalMs,
        retryBackoffMs: this.autoUpgradeOpts?.retryBackoffMs,
        log: this.log,
        notifyStewardUpdate: (info) => {
          if (!this.client.supportsMachineStatus) return false;
          const nowMs = this.now();
          const draining = this.store.isDraining(nowMs);
          const ctrl = draining ? this.store.getDrainControl() : null;
          return this.client.sendMachineStatus({
            draining,
            ...(draining && ctrl?.drainRequestedAt ? { drainingSince: ctrl.drainRequestedAt } : {}),
            ...(draining && ctrl?.drainReason ? { reason: ctrl.drainReason } : {}),
            updateAvailable: info,
          });
        },
        performDrainUpgrade: async (targetVersion) => {
          const getService = this.autoUpgradeOpts?.getService;
          const customDetachedRestart = this.autoUpgradeOpts?.detachedRestart;
          if (!getService && !customDetachedRestart) {
            return { ok: false, error: "no background service installer wired for automatic upgrade" };
          }
          // Pre-check installed & running service before entering drain in `--foreground` mode (SF-1).
          if (getService && !customDetachedRestart) {
            const probeInstaller = getService(this.autoUpgradeOpts?.currentEntry ?? "");
            if (!probeInstaller) {
              return { ok: false, error: "background service is not supported on this platform" };
            }
            const status = await probeInstaller.status();
            if (!status.installed || !status.running) {
              return { ok: false, error: "background service is not installed/running; skipping automatic restart" };
            }
          }
          const detachedRestart =
            customDetachedRestart ??
            (async ({ entryPath }: { entryPath: string }) => {
              const installer = getService!(entryPath);
              if (!installer) return false;
              const status = await installer.status();
              if (!status.installed || !status.running) return false;
              const helperEnv: NodeJS.ProcessEnv = { ...process.env, OTTO_HOME: this.stateDir };
              // Review MF-1: NEVER leak OTTO_SUPERVISED_BY into the detached upgrade helper / new supervisor,
              // otherwise Windows `otto-daemon.vbs` -> `otto daemon --supervise` enters authorizeSupervisedChild() and exits 1!
              delete helperEnv.OTTO_SUPERVISED_BY;
              const spawned = await new Promise<boolean>((resolve) => {
                const child = spawn(
                  process.execPath,
                  [entryPath, "service-upgrade-restart", "--parent-pid", String(process.pid)],
                  {
                    detached: true,
                    stdio: "ignore",
                    windowsHide: true,
                    env: helperEnv,
                  },
                );
                child.once("error", (err) => {
                  this.log?.("auto_upgrade_helper_spawn_error", { error: String(err) });
                  resolve(false);
                });
                child.once("spawn", () => {
                  child.unref();
                  resolve(true);
                });
              });
              return spawned;
            });
          try {
            const res = await runDrainUpgrade(
              (line) => this.log?.("auto_upgrade_step", { line }),
              {
                store: this.store,
                version: targetVersion,
                preflightResolvedVersion: targetVersion,
                currentVersion,
                currentEntry: this.autoUpgradeOpts?.currentEntry ?? "",
                exec: this.autoUpgradeOpts?.exec,
                getService: getService ?? (() => null),
                detachedRestart,
                readVersion: this.autoUpgradeOpts?.readVersion,
                timeoutMs: this.autoUpgradeOpts?.drainTimeoutMs ?? AUTO_UPGRADE_DRAIN_TIMEOUT_MS,
                restartOnTimeout: false,
                daemonRunning: true,
                drainReason: "auto_upgrade",
                getLiveActiveWork: () => this.listActiveWork(),
                now: this.now,
                onBeforeDrainRestart: ({ from, to, elapsedMs, drainedWorkers }) => {
                  this.store.setPendingUpgradeReport({
                    from,
                    to,
                    durationMs: elapsedMs,
                    drainedWorkers,
                    automatic: true,
                    completedAt: this.now(),
                  });
                },
              },
            );
            if (!res.serviceRestarted) {
              this.store.setPendingUpgradeReport(null);
              return { ok: false, error: "background service was not restarted" };
            }
            return { ok: true, from: res.from, to: res.to };
          } catch (err) {
            this.store.setPendingUpgradeReport(null);
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        },
      });
    } finally {
      this.autoUpgradeInFlight = false;
    }
  }

  private announceMachineStatusOnWelcome(): void {
    const nowMs = this.now();
    const draining = this.store.isDraining(nowMs);
    const ctrl = draining ? this.store.getDrainControl() : null;
    const prevDraining = this.lastAnnouncedDraining;
    this.lastAnnouncedDraining = draining;
    if (prevDraining === true && !draining) {
      // ADR-0021 review SF-2: resume queued serial workers even when welcome beat the 1s poll.
      this.manager.onDrainCleared();
    }
    const rawPendingReport = this.store.getPendingUpgradeReport();
    const runningVersion = this.autoUpgradeOpts?.currentVersion ?? VERSION;
    // ADR-0021 review SF-1: only emit an upgrade report once the process running the new version
    // connects (never let a dying/unrestarted old process falsely report completion).
    const pendingReport =
      rawPendingReport && rawPendingReport.to === runningVersion ? rawPendingReport : null;
    if (!this.client.supportsMachineStatus) return;
    const sent = this.client.sendMachineStatus({
      draining,
      ...(draining && ctrl?.drainRequestedAt ? { drainingSince: ctrl.drainRequestedAt } : {}),
      ...(draining && ctrl?.drainReason ? { reason: ctrl.drainReason } : {}),
      ...(pendingReport ? { upgradeReport: pendingReport } : {}),
    });
    if (sent && pendingReport) {
      this.store.setPendingUpgradeReport(null);
    }
  }

  private startDrainPollLoop(): void {
    if (this.drainPollTimer) clearInterval(this.drainPollTimer);
    this.drainPollTimer = setInterval(() => {
      try {
        this.pollDrainControl();
        if (this.client.isWelcomed) void this.pollPressure().catch(()=>{});
      } catch (err) {
        this.log?.("drain_poll_error", { error: err instanceof Error ? err.message : String(err) });
      }
    }, this.drainPollMs);
    this.drainPollTimer.unref?.();
  }

  private startAutoUpgradeLoop(): void {
    if (this.autoUpgradeOpts?.enabled === false) return;
    if (this.autoUpgradeTimer) clearInterval(this.autoUpgradeTimer);
    const intervalMs = Math.max(60_000, this.autoUpgradeOpts?.tickIntervalMs ?? 15 * 60_000);
    this.autoUpgradeTimer = setInterval(() => {
      void this.runAutoUpgradeCheck().catch((err) => {
        this.log?.("auto_upgrade_tick_error", { error: err instanceof Error ? err.message : String(err) });
      });
    }, intervalMs);
    this.autoUpgradeTimer.unref?.();
  }

  private stopDrainLoops(): void {
    if (this.drainPollTimer) {
      clearInterval(this.drainPollTimer);
      this.drainPollTimer = undefined;
    }
    if (this.autoUpgradeTimer) {
      clearInterval(this.autoUpgradeTimer);
      this.autoUpgradeTimer = undefined;
    }
  }

  private async runCommand(cmd: CmdMessage): Promise<CommandResult> {
    this.log?.("command_received", { cmdId: cmd.id, kind: cmd.kind });
    try {
      let data: unknown;
      if (cmd.kind === "reconcile") {
        // protocol §6.2: a fresh hello.workers snapshot on demand.
        data = { workers: this.workersSnapshot() };
      } else if (cmd.kind === "register_repo") {
        const parsed = RegisterRepoArgsSchema.safeParse(cmd.args);
        if (!parsed.success) throw new CommandError("invalid_directory", "A directory path is required.");
        const requested = parsed.data.path;
        const path = requested === "~" ? os.homedir() : requested.startsWith("~/") ? join(os.homedir(), requested.slice(2)) : requested;
        if (!isAbsolute(path)) throw new CommandError("invalid_directory", "Use an absolute path or ~/path on this machine.");
        data = { repo: await registerRepository({ store: this.store, path, stateDir: this.stateDir }) };
      } else {
        data = await this.manager.handleCommand(cmd.id, cmd.kind, cmd.args ?? {}, cmd.workerId);
      }
      this.log?.("command_settled", { cmdId: cmd.id, kind: cmd.kind, ok: true });
      return { ok: true, data };
    } catch (err) {
      if (err instanceof CommandError) {
        this.log?.("command_settled", { cmdId: cmd.id, kind: cmd.kind, ok: false, code: err.code });
        return { ok: false, error: { code: err.code, message: err.message, retriable: err.retriable } };
      }
      const code = (err as { code?: string }).code ?? "internal";
      const message = err instanceof Error ? err.message : String(err);
      this.log?.("command_settled", { cmdId: cmd.id, kind: cmd.kind, ok: false, code });
      return { ok: false, error: { code, message, retriable: false } };
    }
  }

  /** The hello.workers snapshot (protocol §6.1): every worker from the connector's point of
   * view — the DO's reconciliation input. `lastSeq` lets the DO skip workers whose event
   * stream is still in flight. */
  workersSnapshot(): Array<Record<string, unknown>> {
    const events = new EventLog(this.store.database);
    return this.store.listWorkers().map((w) => ({
      workerId: w.workerId,
      agent: w.agent ?? "pi",
      ...(w.account ? { account: w.account } : {}),
      state: w.state,
      lastSeq: events.nextSeq(w.workerId) - 1,
      sessionId: w.sessionId ?? "",
      lastOutcome: w.lastOutcome ?? "",
      hasWorktree: Boolean(w.worktree),
      requestedModel: w.requestedModel ?? null,
      launchObservedModel: w.launchObservedModel ? JSON.parse(w.launchObservedModel) : null,
      lastObservedModel: w.lastObservedModel ? JSON.parse(w.lastObservedModel) : null,
    }));
  }

  private maybeNotifyDesktop(workerId: string, fields: Record<string, unknown>, execOverride?: DesktopExecFn): void {
    if (!this.store.getDesktopNotifyEnabled()) return;
    const type = String(fields.type ?? "");
    if (type === "report") {
      const status = String(fields.status ?? "done");
      const summary = typeof fields.summary === "string" ? fields.summary : "Worker report";
      const title =
        status === "done" ? "Otto · 任务已完成" : status === "needs_decision" ? "Otto · 需要你拍板" : "Otto · 任务受阻";
      void sendDesktopNotification({ title, body: summary, ...(execOverride ? { exec: execOverride } : {}) });
    } else if (type === "settled" && fields.outcome === "error") {
      const errClass = typeof fields.errorClass === "string" ? fields.errorClass : "error";
      const msg = typeof fields.errorMessage === "string" ? fields.errorMessage : `Worker ${workerId} settled with ${errClass}`;
      void sendDesktopNotification({
        title: errClass === "rate_limited" ? "Otto · 额度冷却挂起" : "Otto · 运行出错",
        body: msg,
        ...(execOverride ? { exec: execOverride } : {}),
      });
    }
  }

  accountsSnapshot(): AgentAccountSummary[] {
    return summarizeAgentAccounts({
      store: this.store,
      installedAgents: this.manager.agents,
      isLoginActive: (agent, slot) => this.loginManager.isLoginActive(agent, slot),
    });
  }

  private withAccountSlotLock<T>(agent: string, slot: string, fn: () => Promise<T>): Promise<T> {
    const key = `${agent}:${slot.trim()}`;
    const prev = this.accountSlotLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const tail = prev.then(() => gate, () => gate);
    this.accountSlotLocks.set(key, tail);
    return prev.then(fn, fn).finally(() => {
      release();
      if (this.accountSlotLocks.get(key) === tail) this.accountSlotLocks.delete(key);
    });
  }

  private async executeAccountOp(op: AccountOpArgs): Promise<AccountOpResult> {
    if (op.action === "login_cancel") {
      return this.executeAccountOpUnlocked(op);
    }
    return this.withAccountSlotLock(op.agent, op.slot, () => this.executeAccountOpUnlocked(op));
  }

  private async executeAccountOpUnlocked(op: AccountOpArgs): Promise<AccountOpResult> {
    try {
      if (op.action === "upsert") {
        const existing = this.store.getAccountRow(op.agent, op.slot);
        let created = false;
        if (op.slot !== "default" && (!existing || existing.removed)) {
          created = addAccountSlot({
            store: this.store, stateDir: this.stateDir, agent: op.agent, slot: op.slot,
            priority: op.priority, enabled: op.enabled, force: op.force,
          }).created;
        } else {
          setAccountSlotEnabled({
            store: this.store, agent: op.agent, slot: op.slot,
            enabled: op.enabled ?? (existing ? existing.enabled : true), priority: op.priority, force: op.force,
          });
        }
        const accounts = this.accountsSnapshot();
        const account = accounts.find((a) => a.agent === op.agent && a.slot === op.slot);
        if (!account) return { ok: false, code: "not_found", message: `Account slot '${op.agent}:${op.slot}' was not found after upsert` };
        return { ok: true, data: { action: "upsert", created, account, accounts, ...(created ? { autoSelectionNotice: true } : {}) } };
      }
      if (op.action === "remove") {
        // Pre-validate removability + containment, cancel any in-flight login with rollback intact
        // (so a late rejection never destroys a working slot's auth.json), then atomically tombstone + clean.
        assertAccountSlotRemovable({ store: this.store, stateDir: this.stateDir, agent: op.agent, slot: op.slot, force: op.force });
        await this.loginManager.cancelAndWait(op.agent, op.slot);
        await removeAccountSlot({ store: this.store, stateDir: this.stateDir, agent: op.agent, slot: op.slot, force: op.force });
        return { ok: true, data: { action: "remove", removed: true, accounts: this.accountsSnapshot() } };
      }
      if (op.action === "login_start") {
        const { challenge } = await this.loginManager.startCodexDeviceLogin(op.slot);
        return {
          ok: true,
          data: {
            action: "login_start",
            loginId: challenge.loginId,
            verificationUrl: challenge.verificationUrl,
            userCode: challenge.userCode,
            expiresAt: challenge.expiresAt,
            accounts: this.accountsSnapshot(),
          },
        };
      }
      const cancelled = this.loginManager.cancel(op.agent, op.slot, op.loginId);
      return {
        ok: true,
        data: {
          action: "login_cancel",
          cancelled,
          accounts: this.accountsSnapshot(),
        },
      };
    } catch (err) {
      if (err instanceof AccountError) {
        const parsedCode = AccountOpErrorCodeSchema.safeParse(err.code);
        const code: AccountOpErrorCode = parsedCode.success ? parsedCode.data : "io_failed";
        return { ok: false, code, message: err.message.slice(0, 400) };
      }
      const msg = err instanceof Error ? err.message.slice(0, 400) : String(err).slice(0, 400);
      return { ok: false, code: "io_failed", message: msg };
    }
  }

  /** Honest hello snapshot (protocol §6.1): agents, repos, limits, approved probe names, and account slot summaries. */
  private snapshot() {
    const workers = this.store.listWorkers();
    const probesCfg = this.store.getProbesConfig();
    const approvedProbes = Object.values(probesCfg)
      .filter((cfg) => verifyProbeApproval(this.stateDir, cfg).approved)
      .map((cfg) => cfg.probeName)
      .sort()
      .slice(0, 64);
    const accounts = this.accountsSnapshot();
    return {
      agents: this.manager.agents.map((a) => ({
        kind: a.kind,
        version: a.version ?? VERSION,
        capabilities: a.capabilities,
        ...(a.modelCatalog ? { modelCatalog: a.modelCatalog } : {}),
        ...(a.authStatus ? { authStatus: a.authStatus } : {}),
      })),
      repos: this.store.listRepos().map((r) => {
        const hookSummary = repoHookCapabilitySummary(r, this.stateDir);
        const skills = scanRepoSkillBriefsSync(r.path);
        return {
          repoId: r.repoId,
          name: r.name,
          path: r.path,
          defaultBranch: r.capability.kind === "git" ? r.capability.defaultBranch ?? "" : "",
          remote: r.capability.kind === "git" ? r.capability.remote ?? "" : "",
          capability: r.capability,
          capabilityKind: hookSummary.capabilityKind,
          hasSetupHook: hookSummary.hasSetupHook,
          hasArchiveHook: hookSummary.hasArchiveHook,
          approved: hookSummary.approved,
          projectApproved: r.approved === true,
          writePolicy: r.writePolicy,
          ...(skills.length > 0 ? { skills } : {}),
        };
      }),
      limits: {
        maxWorkers: maxWorkersFromMemory(),
        running: workers.filter((w) => w.state === "running" || w.state === "starting").length,
      },
      ...(approvedProbes.length > 0 ? { approvedProbes } : {}),
      ...(accounts.length > 0 ? { accounts } : {}),
    };
  }
}
