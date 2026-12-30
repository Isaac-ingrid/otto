import { SELF, env, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import type { ShOutboundRow, Steward } from "../src/steward.ts";
import type { FauxRequestRecord } from "../src/llm/models.ts";

export function ownerStub() {
  const id = env.Steward.idFromName("owner");
  return env.Steward.get(id) as unknown as DurableObjectStub<Steward> & Steward;
}

/** Raw SQL inside the DO (the tagged template must be invoked through the instance). */
type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => unknown;

// DO SQLite is NOT rolled back between tests in this setup (state visibly carries over), so
// every channel test starts by clearing the sh_* tables the same way the outbox tests reach
// in with raw SQL.
export async function resetChannelState(): Promise<void> {
  // Any RPC first: it flows through the SDK lifecycle, which runs onStart() → migrations.
  // Hitting runInDurableObject on a cold DO would find no sh_* tables yet.
  // Any RPC first: it flows through the SDK lifecycle, which runs onStart() → migrations.
  await ownerStub().channelLogEntries(1);
  await runInDurableObject(ownerStub(), (instance: Steward) => {
    // `.bind` matters: the SDK's sql tagged template reads `this.ctx`, so it must be invoked
    // through the instance (the outbox tests use method-call form for the same reason).
    const sql = (
      instance as unknown as { sql: (strings: TemplateStringsArray, ...values: unknown[]) => unknown }
    ).sql.bind(instance);
    sql`DELETE FROM sh_channel`;
    sql`DELETE FROM sh_qr_setup`;
    sql`DELETE FROM sh_inbound`;
    sql`DELETE FROM sh_outbound`;
    sql`DELETE FROM sh_channel_log`;
    sql`DELETE FROM sh_channel_token`;
    sql`DELETE FROM sh_channel_pace`;
  });
}

/** Clears everything issue #5's loop touches: the ledger tables, the protocol queues, pairing. */
export async function resetLedgerState(): Promise<void> {
  await resetChannelState();
  await runInDurableObject(ownerStub(), async (instance: Steward) => {
    // Routines/follow-ups own SDK schedules that outlive table rows — cancel them first
    // (issue #20), or a stray fire lands in whichever test runs next.
    await instance.resetRoutineStateForTests();
    // The steward conversation must not leak between tests: dispose pi, drop its tables,
    // and clear the run/wake bookkeeping (sh_run/sh_wake are ledger-owned but reset here as
    // part of the LLM state, together with the pi tables they mirror).
    await instance.resetLlmStateForTests();
    // The tagged template needs literal fragments; table names are looped, so use the raw
    // storage executor instead (same SQLite the migrations run on). `ctx` is protected on the
    // SDK class, hence the shape cast.
    const storage = (instance as unknown as { ctx: { storage: { sql: { exec: (query: string) => unknown } } } }).ctx.storage;
    for (const table of [
      "sh_deleted_worker", "sh_thread_deletion", "sh_idle_maintenance", "sh_context_policy", "sh_context_state", "sh_thread_constraint", "sh_continuation_brief",
      "sh_agent_model_default", "sh_machine", "sh_repo", "sh_thread", "sh_thread_repo", "sh_thread_summary", "sh_worker", "sh_report",
      "sh_timeline", "sh_question", "sh_notify", "sh_offline_dispatch", "sh_note", "sh_note_log", "event_inbox", "event_gap", "worker_ack", "outbox",
      "sh_web_link", "sh_web_session", "sh_web_request", "sh_web_pairing", "sh_deploy", "device", "pairing", "sh_reap_pending", "sh_pr_consent",
      "sh_web_credential", "sh_web_webauthn_nonce", "sh_proposal", "sh_skill_offer", "sh_worker_usage", "sh_agent_cooldown", "sh_model_backup", "sh_model_recovery",
      "sh_inbound_source", "sh_skipped_event", "sh_pr_blind_review", "sh_outbound_webhook", "sh_agent_profile", "sh_artifact",
      "sh_council_round_member", "sh_council_preset", "sh_role_playbook_entry", "sh_role_playbook_execution",
      "sh_committee_run", "sh_gate_review", "sh_parallel_group",
      "sh_external_bot", "sh_external_request", "sh_slack_installation", "sh_slack_reply_binding", "sh_slack_reply_outbox",
      "sh_watch_observation", "sh_intent_watch", "sh_consult_request", "sh_consult_root",
      "sh_resident_role", "sh_role_suggestion", "sh_inbound_route", "sh_note_pressure",
      "sh_project", "sh_thread_dep",
      "sh_managed_skill", "sh_role_skill_binding",
      "sh_quiet_policy", "sh_auto_handoff_policy",
      "sh_artifact_asset", "sh_artifact_upload_staging",
      "sh_api_token", "sh_api_event",
      "sh_artifact_feedback_item", "sh_artifact_feedback_link", "sh_artifact_share_copy", "sh_artifact_media",
      "sh_artifact_share", "sh_auto_share_policy",
      "sh_squad_recipe",
      "sh_owner_takeover","sh_takeover_phase","sh_takeover_review","sh_takeover_reminder",
      // sh_usage_day / sh_usage_cursor / sh_usage_event are NOT here: resetLlmStateForTests (called just
      // above) owns them, because pi's tables and the cursor must reset TOGETHER — dropping
      // both here would leave the cursor absent and swallow the next run's spend as a
      // baseline (issue #28, budget.ts observe()).
    ]) {
      storage.sql.exec(`DELETE FROM ${table}`);
    }
    try {
      storage.sql.exec("DELETE FROM sqlite_sequence WHERE name IN ('sh_api_event', 'sh_timeline')");
    } catch {
      // sqlite_sequence may be absent before any AUTOINCREMENT insert.
    }
    instance.resetApiV1ThrottleForTests();
    instance.resetWebhookRateLimitsForTests();
    instance.setApiV1SseOptionsForTest(null);
    instance.setAutoSharePrCommentCaptureForTest(false);
    await instance.setAmbientSkillRepliesForTest(null);
    await instance.setPrDiagnosisRepliesForTest(null);
    await instance.setPrFeedbackRepliesForTest(null);
    await instance.setOutboundWebhookCaptureForTest(false);
    await instance.setPrWatchStuckThresholdForTest(undefined);
  });
}

/** llmState's shape, declared locally: through the RPC stub's inferred type the class method's
 *  return collapses to `never`, so tests read it through this view instead. */
export interface LlmStateView {
  runs: Array<{ operationId: string; kind: string; status: string; text: string; resultStatus: string | null; resultReason: string | null; resultText: string | null; replyOutboundId: string | null; replyTo: string | null; routedThreadId: string | null; dispatchCount: number }>;
  inputs: Array<{ operationId: string; kind: string; text: string }>;
  assistantTexts: string[];
  raw: unknown[];
}

export async function llmState(session?: string): Promise<LlmStateView> {
  return ownerStub().llmState(session);
}

// ---- The scripted steward model (issue #6) -------------------------------------------------------
// The DO's STEWARD_MODEL binding points at the faux provider; these helpers queue replies and
// read back what the model saw. Steps are built with fauxAssistantMessage/fauxToolCall from
// pi-ai (plain JSON, RPC-serializable).

export async function scriptModel(...steps: unknown[]): Promise<void> {
  await ownerStub().fauxScript(steps as never[]);
}

/** Scripted replies arrive word by word at this rate until the next reset (see Steward.fauxStreamAt). */
export async function streamRepliesAt(tokensPerSecond: number | undefined): Promise<void> {
  await ownerStub().fauxStreamAt(tokensPerSecond);
}

export async function modelRequests(): Promise<FauxRequestRecord[]> {
  return ownerStub().fauxRequests();
}

/**
 * Polls ONLY the outbound queue until a sent text row equals `text` — deliberately never
 * touches pollRuns/drainWakes, so alarm-driven paths (review #1's regression) must carry the
 * run home on their own.
 */
export async function waitForSentText(text: string, timeoutMs = 25_000): Promise<ShOutboundRow | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await ownerStub().outboundRows(50);
    const hit = rows.find((r) => r.kind === "text" && r.status === "sent" && (JSON.parse(r.payload as string) as { text?: string }).text === text);
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error(`sent text never arrived: ${text} (rows: ${JSON.stringify(rows.map((r) => [r.kind, r.status]))})`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Polls until every sh_run row is settled and no wake is pending (the alarm paths settle). */
export async function waitRunsSettled(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A pending wake becomes an open run. Sampling runs first can miss both
    // sides when the wake is consumed between the two reads.
    const snap = await ownerStub().debugSnapshot();
    const state = await llmState();
    const openRuns = state.runs.filter((r) => r.status === "open");
    const pendingWakes = snap.wakes.filter((w) => w.status === "pending");
    if (openRuns.length === 0 && pendingWakes.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`runs/wakes still pending: ${JSON.stringify({ runs: state.runs, wakes: snap.wakes })}`);
    }
    // The alarm-driven poll runs every 2s in production; nudge it for deterministic tests.
    await ownerStub().pollRuns();
    await ownerStub().drainWakes();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// ---- The owner API (ADR-0001): SERVER_KEY-gated /api/* on the Worker --------------------------

const API_HEADERS = { "content-type": "application/json", Authorization: "Bearer test-server-key-not-a-secret" } as const;

export interface ApiMessageButton {
  label: string;
  action?: string;
  url?: string;
  primary?: boolean;
}

export interface ApiMessage {
  id: string;
  text: string;
  buttons: ApiMessageButton[];
  threadId: string | null;
  questionId: string | null;
  sentAt: number;
}

/** The sent messages the owner reads back (GET /api/messages), oldest first. */
export async function apiMessages(after = 0, limit = 50): Promise<{ messages: ApiMessage[]; cursor: number; hasMore: boolean }> {
  const res = await SELF.fetch(`https://example.com/api/messages?after=${after}&limit=${limit}`, { headers: API_HEADERS });
  expect(res.status).toBe(200);
  return (await res.json()) as { messages: ApiMessage[]; cursor: number; hasMore: boolean };
}

/** POST /api/pairing — the machine-add flow (was the chat /加机器 command). */
export async function mintPairing(): Promise<{ code: string; command: string }> {
  const res = await SELF.fetch("https://example.com/api/pairing", { method: "POST", headers: API_HEADERS });
  expect(res.status).toBe(200);
  return (await res.json()) as { code: string; command: string };
}

/** POST /api/login-link — a fresh one-time web login link (was the chat /网页 command). */
export async function mintLoginLink(): Promise<string> {
  const res = await SELF.fetch("https://example.com/api/login-link", { method: "POST", headers: API_HEADERS });
  expect(res.status).toBe(200);
  return ((await res.json()) as { url: string }).url;
}

/** ADR-0001: the owner is implicit — whoever holds SERVER_KEY. Tests keep this as their
 *  "the deployment is ready" step: one real API request, so the DO records the deployment
 *  origin (card timeline links and the pairing command need it). */
export async function configureAndBind(_senderId = "ou_owner"): Promise<void> {
  await mintLoginLink();
}

export interface MessageEventOptions {
  msgId?: string;
  senderId?: string;
  chatType?: "p2p" | "group";
  text?: string;
  parentId?: string;
  messageType?: string;
  createTime?: number;
  token?: string;
  appId?: string;
}

/** The owner's inbound message (POST /api/messages); the legacy Feishu-only options
 *  (senderId/chatType/messageType/token/appId) are accepted and ignored. */
export function messageEvent(opts: MessageEventOptions = {}) {
  return {
    msgId: opts.msgId ?? `om_${crypto.randomUUID().slice(0, 8)}`,
    text: opts.text ?? "hello",
    ...(opts.parentId ? { parentId: opts.parentId } : {}),
  };
}

/** Posts an owner message — or, when the body is `{cardMsgId, action}`, a button callback
 *  (POST /api/actions). One helper, both inbound shapes, zero churn at the call sites. */
export function postEvent(body: unknown): Promise<Response> {
  const b = body as { cardMsgId?: string; action?: string; msgId?: string; text?: string; parentId?: string };
  if (typeof b.cardMsgId === "string" && typeof b.action === "string") {
    return SELF.fetch("https://example.com/api/actions", {
      method: "POST",
      headers: API_HEADERS,
      body: JSON.stringify({ cardMsgId: b.cardMsgId, action: b.action }),
    });
  }
  return SELF.fetch("https://example.com/api/messages", {
    method: "POST",
    headers: API_HEADERS,
    body: JSON.stringify({ id: b.msgId, text: b.text, ...(b.parentId ? { replyTo: b.parentId } : {}) }),
  });
}

/** Polls until no sh_outbound row is queued/sending (the void-fired delivery settled)./** Polls until no sh_outbound row is queued/sending (the void-fired delivery settled).
 *  Quiet rows legitimately wait out the 60 s merge window (issue #11) — waiting that out
 *  would time every content test out, so the helper TIME-TRAVELS them due instead (the
 *  window's own timing behavior has its dedicated suite in report-merge.test.ts). */
export async function waitWhileOutboundPending(timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: Sql }).sql.bind(instance);
      sql`UPDATE sh_outbound SET nextAttemptAt = 1 WHERE status = 'queued' AND urgency = 'quiet' AND nextAttemptAt > ${Date.now()}`;
    });
    await ownerStub().deliverOutbound();
    const pending = await ownerStub().outboundRows(50);
    if (pending.every((row) => row.status === "sent" || row.status === "failed")) return;
    if (Date.now() > deadline) throw new Error(`outbound rows still pending: ${JSON.stringify(pending.map((r) => [r.id, r.status]))}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function pairDevice(name: string): Promise<{ deviceId: string; token: string }> {
  const { code } = await ownerStub().createPairing();
  const res = await SELF.fetch("https://example.com/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name }),
  });
  return res.json();
}

export function connect(token: string | null): Promise<Response> {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return SELF.fetch("https://example.com/agents/steward/owner?role=connector", { headers });
}

export function helloPayload(deviceId: string, connEpoch: number, overrides: Record<string, unknown> = {}) {
  return {
    t: "hello",
    id: `hello-${connEpoch}-${Math.random()}`,
    protocol: { min: 1, max: 1 },
    deviceId,
    bootId: "boot-1",
    connEpoch,
    connector: { version: "0.1.0", os: "darwin", arch: "arm64", node: "22.13.0" },
    machine: { name: "mac-studio", memTotalMB: 65536, memFreeMB: 31000 },
    agents: [],
    repos: [],
    limits: { maxWorkers: 4, running: 0 },
    workers: [],
    pendingAcks: [],
    ...overrides,
  };
}

// Buffered message reader: attached before the first frame can arrive, so server-pushed
// messages (cmd redelivery, events_ack, resync) triggered by unrelated RPC calls are never
// dropped the way an attach-after-send `once` listener can be.
export class MessageReader {
  private readonly queue: Record<string, unknown>[] = [];
  /** Predicate-carrying waiters: a frame is handed to the first waiter that wanted it, and any
   *  other frame is queued — so two frames arriving back to back cannot be swapped. */
  private readonly waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];

  constructor(ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data as string);
      const index = this.waiters.findIndex((waiter) => waiter.pred(message));
      if (index < 0) {
        this.queue.push(message);
        return;
      }
      const [waiter] = this.waiters.splice(index, 1);
      waiter!.resolve(message);
    });
  }

  next(timeoutMs = 5000): Promise<Record<string, unknown>> {
    return this.nextWhere(() => true, timeoutMs);
  }

  /** Whether a matching frame is already queued — for asserting that something is never sent. */
  has(pred: (m: Record<string, unknown>) => boolean): boolean {
    return this.queue.some(pred);
  }

  async nextWhere(pred: (m: Record<string, unknown>) => boolean, timeoutMs = 5000): Promise<Record<string, unknown>> {
    const index = this.queue.findIndex(pred);
    if (index >= 0) return this.queue.splice(index, 1)[0]!;
    return new Promise((resolve, reject) => {
      const waiter = {
        pred,
        resolve: (m: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(m);
        },
      };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`timed out waiting for a matching message (${this.queue.length} queued)`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

export function nextClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }), { once: true });
  });
}

// Connects, attaches a MessageReader, says hello, and awaits the welcome. The reader stays
// valid for every subsequent frame on this connection.
export async function connectAndHello(
  deviceId: string,
  token: string,
  connEpoch = 1,
  overrides: Record<string, unknown> = {},
): Promise<{ ws: WebSocket; reader: MessageReader; welcome: Record<string, unknown> }> {
  const res = await connect(token);
  const ws = res.webSocket!;
  ws.accept();
  const reader = new MessageReader(ws);
  ws.send(JSON.stringify(helloPayload(deviceId, connEpoch, overrides)));
  const welcome = await reader.nextWhere((m) => m.t === "welcome");
  return { ws, reader, welcome };
}

// ---- The protocol-level fake worker (issue #5 e2e) ----------------------------------------------
//
// The connector's own e2e (apps/connector/test/e2e-worker.test.ts) drives the real
// WorkerManager with fake-pi over a mock steward. Steward-side tests run inside workerd,
// where Node APIs (node:sqlite, child_process) do not exist — so this class stands in for
// "connector + fake-pi" at the protocol level: it speaks hello/cmd_ack/cmd_result/events and
// plays a scripted worker (started → progress → report(+git) → settled) for every start_worker
// it receives, with the same event shapes fake-pi produces.

export interface FakeRepo {
  repoId: string;
  name: string;
  path?: string;
  defaultBranch?: string;
  remote?: string;
  capabilityKind?: "git" | "plain";
  writePolicy?: { isolation: "worktree" | "in-place"; concurrency: "parallel" | "serial" };
  hasSetupHook?: boolean;
  hasArchiveHook?: boolean;
  approved?: boolean;
  projectApproved?: boolean;
}

export interface FakeWorkerRun {
  status?: "done" | "blocked" | "needs_decision";
  summary?: string;
  changes?: string[];
  /** The worker's full finding (issue #76). */
  answer?: string;
  question?: string;
  next?: string;
  leftovers?: string[];
  tests?: { ran: boolean; passed?: boolean; note?: string };
  /** Emitted as the `started` event's branch and the report's git facts. */
  branch?: string;
  /** When true, omits branch/git (e.g. readonly leg in main checkout or plain workspace). */
  noBranch?: boolean;
  ahead?: number;
  dirty?: number;
  /** Whether the run's commits are already on the remote (git.pushed). Default false — an
   *  unpushed write completion carries the #21 consent ask, which pushes instead of merging
   *  quietly; tests that model an ORDINARY completion (e.g. #11's merge windows) set this. */
  pushed?: boolean;
  /** Extra delay (ms) between the report and settled events. */
  settleDelayMs?: number;
}

export class FakeConnector {
  readonly deviceId: string;
  readonly token: string;
  readonly machineName: string;
  readonly repos: FakeRepo[];
  /** Carried in hello (protocol §6.1): set per simulated connector boot. */
  bootId = "boot-1";
  /** hello.agents kinds (issue #17): what this machine claims to have installed. */
  agents: string[] = ["pi"];
  /** Full workers snapshot for hello.workers (reconciliation input, issue #12). */
  workers: Array<Record<string, unknown>> = [];
  /** Scripted L3 history (issue #23): entries replayed as windowed chunks on history_req. */
  historyEntries: Array<Record<string, unknown>> = [];
  /** Entries per chunk — lets tests force multi-chunk streams. */
  historyChunkEntries = 2;
  /** When set, history_req is answered with this error instead of chunks. */
  historyError: { code: string; message: string } | null = null;
  /** When true, history_req is swallowed entirely (a machine that never answers). */
  historySilent = false;
  /** Advertises the directory browsing capability in hello (off = old connector). */
  directoryBrowse = false;
  /** Advertises the worker diff capability in hello (off = old connector). */
  workerDiff = false;
  /** Advertises the worker checkpoint capability in hello (off = old connector). */
  workerCheckpoint = false;
  /** Advertises the repo skills capability in hello (off = old connector). */
  repoSkills = false;
  /** Advertises the worktree audit/cleanup capability in hello (off = old connector). */
  worktreeAudit = false;
  localProbes = false;
  gitPrDiff = false;
  patchRelay = false;
  qualityGates = false;
  premergeVerify = false;
  approvedProbes: string[] = [];
  /** ADR-0021: optional draining flag carried in hello on reconnect. */
  draining = false;
  drainingSince: number | null = null;
  /** Last welcome frame received by connect(). */
  lastWelcome: Record<string, unknown> | null = null;
  probeResponder?: (req: Record<string, unknown>) => Record<string, unknown>;
  gitPrDiffResponder?: (req: Record<string, unknown>) => Record<string, unknown>;
  exportPatchResponder?: (req: Record<string, unknown>) => Record<string, unknown>;
  premergeVerifyResponder?: (req: Record<string, unknown>) => Record<string, unknown>;
  /** Every directory_list request received so far. */
  readonly directoryRequests: Array<Record<string, unknown>> = [];
  /** Every worker_diff request received so far. */
  readonly workerDiffRequests: Array<Record<string, unknown>> = [];
  /** Every worker_checkpoint request received so far. */
  readonly workerCheckpointRequests: Array<Record<string, unknown>> = [];
  /** Every repo_skill_op request received so far. */
  readonly repoSkillRequests: Array<Record<string, unknown>> = [];
  /** Every worktree_audit request received so far. */
  readonly worktreeAuditRequests: Array<Record<string, unknown>> = [];
  /** Every worktree_cleanup request received so far. */
  readonly worktreeCleanupRequests: Array<Record<string, unknown>> = [];
  readonly probeRequests: Array<Record<string, unknown>> = [];
  readonly gitPrDiffRequests: Array<Record<string, unknown>> = [];
  readonly exportPatchRequests: Array<Record<string, unknown>> = [];
  readonly premergeVerifyRequests: Array<Record<string, unknown>> = [];
  /** Every history_req the machine was asked (the full-session reads carry `format`/`since`). */
  readonly historyRequests: Array<Record<string, unknown>> = [];
  /** When set, the connector drops its connection after sending this many chunks. */
  historyCloseAfterChunks: number | undefined;
  ws: WebSocket | null = null;
  reader: MessageReader | null = null;
  /** Every `cmd` frame received so far; assert with `waitForCmds`. */
  readonly cmds: Array<Record<string, unknown>> = [];
  /** Every `error` frame received so far (e.g. §5.3 role-fence refusals). */
  readonly errors: Array<Record<string, unknown>> = [];
  private readonly seqs = new Map<string, number>();
  private readonly eventsAckUpTo = new Map<string, number>();
  private readonly eventsAckWaiters: Array<() => void> = [];
  private readonly connEpochs = new Map<string, number>();
  private readonly runs: FakeWorkerRun[] = [];
  private readonly autorun: boolean;
  /** §6.6 window state for the stream in flight (one at a time, like a browser page). */
  private historyStream: { reqId: string; chunks: Array<Record<string, unknown>>; next: number; acked: number; closeAfter?: number } | null = null;

  constructor(options: {
    deviceId: string;
    token: string;
    machineName?: string;
    repos: FakeRepo[];
    run?: FakeWorkerRun | null;
    /** Set false to script worker behavior by hand (`emit`) instead of the canned run. */
    autorun?: boolean;
  }) {
    this.deviceId = options.deviceId;
    this.token = options.token;
    this.machineName = options.machineName ?? "mac-studio";
    this.repos = options.repos;
    this.runs = options.run === null ? [] : [options.run ?? {}];
    this.autorun = options.autorun ?? true;
  }

  /** Per-run script: each start_worker consumes the next entry (default: a plain done run). */
  queueRun(run: FakeWorkerRun | null): void {
    this.runs.push(run ?? {});
  }

  helloOverrides(): Record<string, unknown> {
    const caps = (kind: string) =>
      kind === "claude-code"
        ? {
            steer: false,
            followUp: false,
            interrupt: true,
            resume: true,
            history: true,
            images: false,
            structuredReport: true,
            readonly: false,
          }
        : kind === "codex"
          ? {
              steer: false,
              followUp: false,
              interrupt: true,
              resume: true,
              history: true,
              images: true,
              structuredReport: true,
              readonly: true,
            }
          : { steer: true, followUp: true, interrupt: true, resume: true, history: true, images: true, structuredReport: true, readonly: true };
    const capabilities = {
      ...(this.directoryBrowse ? { directoryBrowse: true } : {}),
      ...(this.workerDiff ? { workerDiff: true } : {}),
      ...(this.workerCheckpoint ? { workerCheckpoint: true } : {}),
      ...(this.repoSkills ? { repoSkills: true } : {}),
      ...(this.worktreeAudit ? { worktreeAudit: true } : {}),
      ...(this.localProbes ? { localProbes: true } : {}),
      ...(this.gitPrDiff ? { gitPrDiff: true } : {}),
      ...(this.patchRelay ? { patchRelay: true } : {}),
      ...(this.qualityGates ? { qualityGates: true } : {}),
      ...(this.premergeVerify ? { premergeVerify: true } : {}),
    };
    return {
      bootId: this.bootId,
      ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
      ...(this.approvedProbes.length > 0 ? { approvedProbes: this.approvedProbes } : {}),
      ...(this.draining ? { draining: true, ...(this.drainingSince !== null ? { drainingSince: this.drainingSince } : {}) } : {}),
      workers: this.workers,
      machine: { name: this.machineName, memTotalMB: 65536, memFreeMB: 31000 },
      agents: this.agents.map((kind) => ({ kind, version: "1.0.0-test", capabilities: caps(kind) })),
      repos: this.repos.map((r) => ({
        repoId: r.repoId,
        name: r.name,
        path: r.path ?? `/srv/${r.name}`,
        defaultBranch: r.defaultBranch ?? "main",
        remote: r.remote ?? `git@github.com:example/${r.name}.git`,
        ...(r.capabilityKind ? { capabilityKind: r.capabilityKind } : {}),
        ...(r.writePolicy ? { writePolicy: r.writePolicy } : {}),
        ...(r.hasSetupHook !== undefined ? { hasSetupHook: r.hasSetupHook } : {}),
        ...(r.hasArchiveHook !== undefined ? { hasArchiveHook: r.hasArchiveHook } : {}),
        ...(r.approved !== undefined ? { approved: r.approved } : {}),
        ...(r.projectApproved !== undefined ? { projectApproved: r.projectApproved } : {}),
      })),
      limits: { maxWorkers: 4, running: 0 },
    };
  }

  async connect(connEpoch?: number): Promise<void> {
    const epoch = connEpoch ?? (this.connEpochs.get(this.deviceId) ?? 0) + 1;
    this.connEpochs.set(this.deviceId, epoch);
    const { ws, reader, welcome } = await connectAndHello(this.deviceId, this.token, epoch, this.helloOverrides());
    this.ws = ws;
    this.reader = reader;
    this.lastWelcome = welcome;
    void this.listen();
  }

  /** Single consumer of the shared reader: records cmds, plays scripted runs. */
  private async listen(): Promise<void> {
    const reader = this.reader;
    const ws = this.ws;
    if (!reader || !ws) return;
    try {
      while (this.ws === ws && this.reader === reader) {
        let message: Record<string, unknown>;
        try {
          message = await reader.next(250);
        } catch {
          continue; // poll timeout: re-check liveness so close() ends the loop
        }
        if (message.t === "history_req") {
          this.startHistory(message);
          continue;
        }
        if (message.t === "directory_list") {
          this.directoryRequests.push(message);
          continue;
        }
        if (message.t === "worker_diff") {
          this.workerDiffRequests.push(message);
          continue;
        }
        if (message.t === "worker_checkpoint") {
          this.workerCheckpointRequests.push(message);
          continue;
        }
        if (message.t === "repo_skill_op") {
          this.repoSkillRequests.push(message);
          continue;
        }
        if (message.t === "worktree_audit") {
          this.worktreeAuditRequests.push(message);
          continue;
        }
        if (message.t === "worktree_cleanup") {
          this.worktreeCleanupRequests.push(message);
          continue;
        }
        if (message.t === "run_probe") {
          this.probeRequests.push(message);
          if (this.probeResponder) {
            this.send({ t: "probe_result", re: message.id, ...this.probeResponder(message) });
          }
          continue;
        }
        if (message.t === "git_pr_diff") {
          this.gitPrDiffRequests.push(message);
          if (this.gitPrDiffResponder) {
            this.send({ t: "git_pr_diff_result", re: message.id, ...this.gitPrDiffResponder(message) });
          }
          continue;
        }
        if (message.t === "export_worker_patch") {
          this.exportPatchRequests.push(message);
          if (this.exportPatchResponder) {
            this.send({ t: "export_worker_patch_result", re: message.id, ...this.exportPatchResponder(message) });
          }
          continue;
        }
        if (message.t === "premerge_verify") {
          this.premergeVerifyRequests.push(message);
          if (this.premergeVerifyResponder) {
            this.send({ t: "premerge_verify_result", re: message.id, ...this.premergeVerifyResponder(message) });
          }
          continue;
        }
        if (message.t === "error") {
          this.errors.push(message);
          this.notifyEventsAckWaiters();
          continue;
        }
        if (message.t === "events_ack") {
          const wid = typeof message.workerId === "string" ? message.workerId : "";
          const upTo = Number(message.upTo);
          if (wid && Number.isFinite(upTo)) {
            this.eventsAckUpTo.set(wid, Math.max(this.eventsAckUpTo.get(wid) ?? 0, upTo));
          }
          this.notifyEventsAckWaiters();
          continue;
        }
        if (message.t === "history_ack") {
          this.onHistoryAck(message);
          continue;
        }
        if (message.t !== "cmd") continue;
        this.cmds.push(message);
        if (this.autorun && message.kind === "start_worker") {
          const run = this.runs.length > 1 ? this.runs.shift() : (this.runs[0] ?? {});
          void this.playRun(message, run ?? {}).catch(() => {
            // socket closed mid-run; the reconnect test replays from there
          });
        }
      }
    } finally {
      this.notifyEventsAckWaiters();
    }
  }

  /** Waits until `count` cmd frames have arrived and returns them in order. */
  async waitForCmds(count: number, timeoutMs = 5000): Promise<Array<Record<string, unknown>>> {
    const startedAt = Date.now();
    for (;;) {
      if (this.cmds.length >= count) return this.cmds.slice(0, count);
      if (Date.now() - startedAt > timeoutMs) throw new Error(`only ${this.cmds.length}/${count} cmds arrived`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Waits until `count` directory_list frames have arrived and returns them in order. */
  async waitForDirectoryRequests(count: number, timeoutMs = 5000): Promise<Array<Record<string, unknown>>> {
    const startedAt = Date.now();
    for (;;) {
      if (this.directoryRequests.length >= count) return this.directoryRequests.slice(0, count);
      if (Date.now() - startedAt > timeoutMs) throw new Error(`only ${this.directoryRequests.length}/${count} directory requests arrived`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** §6.6: splits the scripted entries into chunks and sends the first window. */
  private startHistory(req: Record<string, unknown>): void {
    this.historyRequests.push(req);
    if (this.historySilent) return;
    if (this.historyError) {
      this.send({
        t: "error",
        re: String(req.id),
        code: this.historyError.code,
        message: this.historyError.message,
        retriable: false,
      });
      return;
    }
    const per = Math.max(1, this.historyChunkEntries);
    const entries = this.historyEntries;
    const chunks: Array<Record<string, unknown>> = [];
    for (let i = 0; i < entries.length; i += per) {
      const slice = entries.slice(i, i + per) as Array<{ id: string }>;
      chunks.push({
        t: "history_chunk",
        re: String(req.id),
        n: chunks.length,
        entries: slice,
        cursor: slice.length > 0 ? slice[slice.length - 1]!.id : null,
        done: false,
      });
    }
    if (chunks.length === 0) chunks.push({ t: "history_chunk", re: String(req.id), n: 0, entries: [], cursor: null, done: true });
    const last = chunks[chunks.length - 1]!;
    last.done = true;
    last.cursor = entries.length > 0 ? (entries[entries.length - 1] as { id: string }).id : null;
    this.historyStream = { reqId: String(req.id), chunks, next: 0, acked: -1, closeAfter: this.historyCloseAfterChunks };
    this.pumpHistory();
  }

  private onHistoryAck(message: Record<string, unknown>): void {
    const stream = this.historyStream;
    if (!stream || stream.reqId !== String(message.re)) return;
    const n = Number(message.n);
    if (n === stream.acked + 1) stream.acked = n;
    this.pumpHistory();
  }

  private pumpHistory(): void {
    const stream = this.historyStream;
    if (!stream) return;
    while (stream.next < stream.chunks.length && stream.next <= stream.acked + 2) {
      this.send(stream.chunks[stream.next]!);
      stream.next += 1;
      if (stream.closeAfter !== undefined && stream.next >= stream.closeAfter) {
        this.historyStream = null;
        this.close(); // the machine dropped offline mid-stream
        return;
      }
    }
    if (stream.next >= stream.chunks.length) this.historyStream = null;
  }

  /** Waits until `count` worker_diff frames have arrived and returns them in order. */
  async waitForWorkerDiffRequests(count: number, timeoutMs = 5000): Promise<Array<Record<string, unknown>>> {
    const startedAt = Date.now();
    for (;;) {
      if (this.workerDiffRequests.length >= count) return this.workerDiffRequests.slice(0, count);
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`only ${this.workerDiffRequests.length}/${count} worker_diff requests arrived`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async waitForWorkerCheckpointRequests(count: number, timeoutMs = 5000): Promise<Array<Record<string, unknown>>> {
    const startedAt = Date.now();
    for (;;) {
      if (this.workerCheckpointRequests.length >= count) return this.workerCheckpointRequests.slice(0, count);
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`only ${this.workerCheckpointRequests.length}/${count} worker_checkpoint requests arrived`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async waitForRepoSkillRequests(count: number, timeoutMs = 5000): Promise<Array<Record<string, unknown>>> {
    const startedAt = Date.now();
    for (;;) {
      if (this.repoSkillRequests.length >= count) return this.repoSkillRequests.slice(0, count);
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`only ${this.repoSkillRequests.length}/${count} repo_skill_op requests arrived`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async waitForWorktreeAuditRequests(count: number, timeoutMs = 5000): Promise<Array<Record<string, unknown>>> {
    const startedAt = Date.now();
    for (;;) {
      if (this.worktreeAuditRequests.length >= count) return this.worktreeAuditRequests.slice(0, count);
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`only ${this.worktreeAuditRequests.length}/${count} worktree_audit requests arrived`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async waitForWorktreeCleanupRequests(count: number, timeoutMs = 5000): Promise<Array<Record<string, unknown>>> {
    const startedAt = Date.now();
    for (;;) {
      if (this.worktreeCleanupRequests.length >= count) return this.worktreeCleanupRequests.slice(0, count);
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`only ${this.worktreeCleanupRequests.length}/${count} worktree_cleanup requests arrived`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Scripted worker behavior: ack → result → started → progress → report(+git) → settled. */
  private async playRun(cmd: Record<string, unknown>, run: FakeWorkerRun): Promise<void> {
    const args = cmd.args as Record<string, unknown>;
    const workerId = String(args.workerId);
    const branch = run.noBranch
      ? undefined
      : (run.branch ?? `otto/${String(args.threadId).replace(/[^a-zA-Z0-9._-]/g, "")}-1`);
    this.send({ t: "cmd_ack", re: cmd.id, status: "accepted" });
    this.send({
      t: "cmd_result",
      re: cmd.id,
      ok: true,
      data: { sessionId: workerId, ...(branch ? { branch } : {}), cwd: `/srv/${String(args.repoId)}` },
    });
    await this.emit("started", workerId, { sessionId: workerId, cwd: "/srv", ...(branch ? { branch } : {}) });
    await this.emit("progress", workerId, { type: "progress", phase: "tool", tool: "edit", target: "src/a.ts", turn: 1 });
    await this.emit("report", workerId, {
      type: "report",
      status: run.status ?? "done",
      summary: run.summary ?? "任务完成",
      ...(run.changes ? { changes: run.changes } : {}),
      ...(run.answer ? { answer: run.answer } : {}),
      ...(run.question ? { question: run.question } : {}),
      ...(run.next ? { next: run.next } : {}),
      ...(run.leftovers ? { leftovers: run.leftovers } : {}),
      ...(run.tests ? { tests: run.tests } : {}),
      ...(branch
        ? {
            git: {
              branch,
              base: "main",
              ahead: run.ahead ?? 1,
              dirty: run.dirty ?? 0,
              filesChanged: (run.ahead ?? 1) === 0 && (run.dirty ?? 0) === 0 ? 0 : 2,
              insertions: (run.ahead ?? 1) === 0 && (run.dirty ?? 0) === 0 ? 0 : 10,
              deletions: (run.ahead ?? 1) === 0 && (run.dirty ?? 0) === 0 ? 0 : 2,
              pushed: run.pushed === true,
            },
          }
        : {}),
    });
    if (run.settleDelayMs) await new Promise((resolve) => setTimeout(resolve, run.settleDelayMs));
    await this.emit("settled", workerId, {
      type: "settled",
      outcome: "reported",
      usage: { tokens: { input: 100, output: 20 }, cost: 0.001 },
    });
  }

  /** Sends one worker event with the next seq for that worker and waits until Steward acks/reduces it. */
  async emit(
    kind:
      | "started"
      | "progress"
      | "report"
      | "settled"
      | "lost"
      | "resumed"
      | "queue_returned"
      | "queued"
      | "broken"
      | "pr_created"
      | "pr_failed"
      | "proposal",
    workerId: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const explicitSeq = typeof fields.seq === "number" ? fields.seq : undefined;
    const seq = explicitSeq ?? (this.seqs.get(workerId) ?? 0) + 1;
    this.seqs.set(workerId, Math.max(this.seqs.get(workerId) ?? 0, seq));
    const ws = this.ws;
    const id = `evt-${workerId}-${seq}`;
    this.send({ t: "events", id, batch: [{ workerId, seq, ts: Date.now(), type: kind, ...fields }] });
    await this.waitForEmitSettled(workerId, seq, id, ws);
  }

  private notifyEventsAckWaiters(): void {
    const waiters = this.eventsAckWaiters.splice(0);
    for (const wake of waiters) wake();
  }

  private async waitForEmitSettled(
    workerId: string,
    seq: number,
    id: string,
    ws: WebSocket | null,
    timeoutMs = 5000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if ((this.eventsAckUpTo.get(workerId) ?? 0) >= seq) return;
      if (this.ws !== ws || (ws && ws.readyState > 1)) return;
      if (this.errors.some((e) => e.re === id)) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`worker ${workerId} events_ack only reached ${this.eventsAckUpTo.get(workerId) ?? 0}/${seq}`);
      }
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, Math.min(remaining, 25));
        this.eventsAckWaiters.push(finish);
      });
    }
  }

  /** Waits until Steward acknowledges events for `workerId` up to `minSeq` (default: latest emitted seq). */
  async waitForEventsAck(workerId: string, minSeq?: number, timeoutMs = 5000): Promise<number> {
    const target = minSeq ?? this.seqs.get(workerId) ?? 1;
    const startedAt = Date.now();
    for (;;) {
      const acked = this.eventsAckUpTo.get(workerId) ?? 0;
      if (acked >= target) return acked;
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`worker ${workerId} events_ack only reached ${acked}/${target}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  send(message: Record<string, unknown>): void {
    if (!this.ws) throw new Error("fake connector not connected");
    this.ws.send(JSON.stringify(message));
  }

  close(): void {
    const ws = this.ws;
    this.ws = null;
    this.reader = null;
    this.notifyEventsAckWaiters();
    try {
      ws?.close(); // real close: the DO's onClose flips the machine offline
    } catch {
      // already closed
    }
  }
}

/** Pairs a device for the fake connector and returns it, ready to connect. */
export async function pairFakeConnector(
  name = "mac-studio",
  options: { run?: FakeWorkerRun | null; repos?: FakeRepo[]; repoId?: string; autorun?: boolean; machineName?: string; agents?: string[] } = {},
): Promise<FakeConnector> {
  const { deviceId, token } = await pairDevice(name);
  const connector = new FakeConnector({
    deviceId,
    token,
    machineName: options.machineName ?? name,
    repos: options.repos ?? [{ repoId: options.repoId ?? "/srv/repo-a", name: "repo-a" }],
    run: options.run,
    ...(options.autorun === undefined ? {} : { autorun: options.autorun }),
  });
  if (options.agents) connector.agents = options.agents;
  return connector;
}

// ---- The owner's web session (issue #22 login, reused by the L3 stream tests) -------------------

/** Sends the owner's DM (fixed-phrase dispatch etc.) and waits for the replies to settle. */
export async function ownerDm(text: string): Promise<void> {
  const res = await postEvent(messageEvent({ msgId: `om_${crypto.randomUUID().slice(0, 8)}`, text }));
  if (res.status !== 200) throw new Error(`owner DM failed: ${res.status}`);
  await waitWhileOutboundPending();
}

/** Logs in via POST /api/login-link and returns the session cookie header value. */
export async function webLogin(): Promise<string> {
  const linkUrl = await mintLoginLink();
  const res = await SELF.fetch(linkUrl, {
    method: "POST",
    headers: { origin: new URL(linkUrl).origin },
    redirect: "manual",
  });
  if (res.status !== 303) throw new Error(`link did not log in: ${res.status}`);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

/** Opens a web-role WebSocket (protocol §5.3): the L3 stream's browser connection. */
export async function connectWeb(cookie: string, opts?: { view?: "workspace" }): Promise<{ ws: WebSocket; reader: MessageReader }> {
  const query = opts?.view ? `role=web&view=${opts.view}` : "role=web";
  const res = await SELF.fetch(`https://example.com/agents/steward/owner?${query}`, {
    headers: { Upgrade: "websocket", cookie },
  });
  if (res.status !== 101 || !res.webSocket) throw new Error(`web role connect failed: ${res.status}`);
  const ws = res.webSocket;
  ws.accept();
  return { ws, reader: new MessageReader(ws) };
}

/** Waits until the first thread's first worker reaches `state`. */
export async function waitForWorkerState(state: string, timeoutMs = 8000): Promise<{ threadId: string; workerId: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snap = await ownerStub().debugSnapshot();
    const thread = snap.threads[0];
    const worker = thread?.workers[0];
    if (thread && worker && worker.state === state) return { threadId: thread.threadId, workerId: worker.workerId };
    if (Date.now() > deadline) throw new Error(`worker never reached ${state}: ${JSON.stringify(snap.threads)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export const FULL_AGENT_CAPS = {
  steer: true,
  followUp: true,
  interrupt: true,
  resume: true,
  history: true,
  images: true,
  structuredReport: true,
  readonly: true,
} as const;

export function sendWorkerEvents(ws: WebSocket, batch: Array<Record<string, unknown>>): void {
  ws.send(JSON.stringify({ t: "events", id: `evt-${Math.random()}`, batch }));
}

export async function waitForCondition<T>(
  fn: () => Promise<T>,
  pred: (v: T) => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const val = await fn();
    if (pred(val)) return val;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function openBrowserSession(opts?: {
  auth?: "link" | "password";
  clientIp?: string;
  password?: string;
  origin?: string;
}) {
  const origin = opts?.origin ?? "https://example.com";
  let cookie: string;
  if (opts?.auth === "password") {
    const password = opts.password ?? "correct horse battery staple";
    await ownerStub().configureBrowserPasswordForTests(password);
    const login = await SELF.fetch(`${origin}/auth/password`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, ...(opts.clientIp ? { "CF-Connecting-IP": opts.clientIp } : {}) },
      body: JSON.stringify({ password }),
    });
    expect(login.status).toBe(200);
    cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  } else {
    cookie = await webLogin();
  }
  const getJson = async <T = Record<string, unknown>>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${origin}${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  const { data: ws } = await getJson<{ csrf: string }>("/app/api/workspace");
  const csrf = ws.csrf;
  const postJson = async <T = Record<string, unknown>>(
    path: string,
    body: unknown,
    reqOpts?: { csrf?: string; origin?: string | null },
  ): Promise<{ status: number; data: T }> => {
    const headers: Record<string, string> = {
      cookie,
      "content-type": "application/json",
      "x-csrf-token": reqOpts?.csrf ?? csrf,
    };
    if (reqOpts?.origin !== null) {
      headers.origin = reqOpts?.origin ?? origin;
    }
    const res = await SELF.fetch(`${origin}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as T };
  };
  return { cookie, csrf, getJson, postJson };
}
