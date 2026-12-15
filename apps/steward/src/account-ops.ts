// ADR-0028 Stage 4: online-only account operations between Steward and a Connector.
//
// Every account operation (`upsert` / `remove` / `login_start` / `login_cancel`) travels over a
// request/response frame on the live connector WebSocket with a bounded timeout — never through the
// durable outbox or `sh_offline_dispatch`. An offline machine fails the request immediately, and a
// reconnect can never replay a stale removal or spawn a stale login. Device-code sign-in settles
// asynchronously through `account_status` frames correlated by `loginId`.
//
// Nothing here ever sees a credential: frames carry opaque slot summaries, the public verification
// URL (allowlisted host) and the one-time user code only.
import type { Connection } from "agents";
import {
  ACCOUNT_LOGIN_TIMEOUT_MS,
  ACCOUNT_OP_TIMEOUT_MS,
  AccountOpResultMessageSchema,
  AccountStatusMessageSchema,
  ulid,
  type AccountLoginOutcome,
  type AccountOpArgs,
  type AccountOpData,
  type AccountOpErrorCode,
  type AccountOpMessage,
  type AgentAccountSummary,
} from "@isaac2ingrid/protocol";
import type { Ledger } from "./ledger.ts";
import type { ConnState } from "./steward-types.ts";
import { WorkspaceError } from "./workspace.ts";

type AccountOpFailureCode = AccountOpErrorCode | "machine_offline" | "account_op_timeout";

type AccountOpReadResult =
  | { ok: true; data: AccountOpData }
  | { ok: false; code: AccountOpFailureCode; message?: string };

const FAILURE_STATUS: Record<AccountOpFailureCode, number> = {
  unsupported: 409,
  invalid_slot: 400,
  not_found: 404,
  cannot_remove_default: 409,
  slot_in_use: 409,
  login_already_active: 409,
  duplicate_account: 409,
  device_auth_parse_failed: 502,
  unsafe_path: 400,
  busy: 429,
  io_failed: 502,
  machine_offline: 409,
  account_op_timeout: 504,
};

/** `login_start` waits for the Connector to spawn `codex login --device-auth` and parse its prompt. */
const LOGIN_START_TIMEOUT_MS = 30_000;
/** Settled challenges stay visible briefly so the UI can show the outcome after polling. */
const SETTLED_LOGIN_RETENTION_MS = 10 * 60_000;
const MAX_PENDING_OPS = 8;

export type AccountLoginStatus = "pending" | AccountLoginOutcome;

/** A device-code challenge as shown to the owner (public URL + one-time code; never credentials). */
export interface AccountLoginChallengeView {
  loginId: string;
  agent: string;
  slot: string;
  verificationUrl: string | null;
  userCode: string | null;
  expiresAt: number | null;
  status: AccountLoginStatus;
  code?: string;
  message?: string;
  updatedAt: number;
}

export interface AccountOpsDeps {
  ledger: Ledger;
  /** `null` = unknown device; `true` = revoked. */
  deviceRevoked: (deviceId: string) => boolean | null;
  connFor: (deviceId: string) => Connection | undefined;
  now: () => number;
  onChanged: () => void;
}

interface PendingOp {
  deviceId: string;
  connectionId: string;
  finish(result: AccountOpReadResult): void;
}

interface LoginEntry extends AccountLoginChallengeView {
  deviceId: string;
}

export class AccountOpsChannel {
  private opTimeoutMs = ACCOUNT_OP_TIMEOUT_MS;
  private loginStartTimeoutMs = LOGIN_START_TIMEOUT_MS;
  private readonly pending = new Map<string, PendingOp>();
  /** Keyed by `deviceId:agent:slot` — at most one challenge per slot, mirroring the Connector mutex. */
  private readonly logins = new Map<string, LoginEntry>();

  constructor(private readonly deps: AccountOpsDeps) {}

  setTimeoutsForTest(ms: number): void {
    this.opTimeoutMs = ms;
    this.loginStartTimeoutMs = ms;
  }

  /** Online-only request/response. Rejects with `WorkspaceError` on any failure. */
  request(deviceId: string, op: AccountOpArgs, signal: AbortSignal): Promise<AccountOpData> {
    const revoked = this.deps.deviceRevoked(deviceId);
    if (revoked === null || revoked) throw new WorkspaceError("not_found", 404);
    const connection = this.deps.connFor(deviceId);
    if (!connection) throw new WorkspaceError("machine_offline", 409);
    const state = connection.state as ConnState | null;
    if (!state?.accountOps) throw new WorkspaceError("unsupported", 409);
    if (this.pending.size >= MAX_PENDING_OPS) throw new WorkspaceError("busy", 429);
    const id = ulid();
    const timeoutMs = op.action === "login_start" ? this.loginStartTimeoutMs : this.opTimeoutMs;
    return new Promise<AccountOpData>((resolve, reject) => {
      const finish = (result: AccountOpReadResult) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (result.ok) {
          this.applySuccess(deviceId, op, result.data);
          resolve(result.data);
          return;
        }
        reject(
          new WorkspaceError(
            result.code,
            FAILURE_STATUS[result.code] ?? 502,
            result.message ? { message: result.message } : undefined,
          ),
        );
      };
      const abort = () => finish({ ok: false, code: "io_failed" });
      const timer = setTimeout(() => finish({ ok: false, code: "account_op_timeout" }), timeoutMs);
      this.pending.set(id, { deviceId, connectionId: connection.id, finish });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      try {
        connection.send(JSON.stringify({ t: "account_op", id, op } satisfies AccountOpMessage));
      } catch {
        finish({ ok: false, code: "machine_offline" });
      }
    });
  }

  handleResult(connection: Connection, raw: unknown): void {
    if (raw === null || typeof raw !== "object" || !("re" in raw) || typeof raw.re !== "string") return;
    const pending = this.pending.get(raw.re);
    const state = connection.state as ConnState | null;
    if (!pending || pending.connectionId !== connection.id || pending.deviceId !== state?.deviceId) return;
    const parsed = AccountOpResultMessageSchema.safeParse(raw);
    if (!parsed.success) {
      pending.finish({ ok: false, code: "io_failed" });
      return;
    }
    const msg = parsed.data;
    pending.finish(
      msg.ok
        ? { ok: true, data: msg.data }
        : { ok: false, code: msg.code, ...(msg.message ? { message: msg.message } : {}) },
    );
  }

  /** Async device-code settlement from the Connector (correlated by `loginId`). */
  handleStatus(connection: Connection, raw: unknown): void {
    const state = connection.state as ConnState | null;
    const deviceId = state?.deviceId;
    if (!deviceId) return;
    const parsed = AccountStatusMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const msg = parsed.data;
    const now = this.deps.now();
    const key = loginKey(deviceId, msg.agent, msg.slot);
    const existing = this.logins.get(key);
    const slotStillPresent = msg.accounts.some((a) => a.agent === msg.agent && a.slot === msg.slot);
    // Never resurrect a login record for a slot that was already removed, nor record a phantom
    // cancelled frame when no active challenge exists (e.g. a failed early `login_start`).
    if (!slotStillPresent || (!existing && msg.status === "cancelled")) {
      if (!slotStillPresent) this.logins.delete(key);
      this.syncAccounts(deviceId, msg.accounts);
      this.deps.onChanged();
      return;
    }
    // Ignore a stale frame for a challenge that has since been replaced on the same slot.
    if (existing && existing.loginId !== msg.loginId) {
      this.syncAccounts(deviceId, msg.accounts);
      return;
    }
    this.logins.set(key, {
      deviceId,
      loginId: msg.loginId,
      agent: msg.agent,
      slot: msg.slot,
      verificationUrl: existing?.verificationUrl ?? null,
      userCode: existing?.userCode ?? null,
      expiresAt: existing?.expiresAt ?? null,
      status: msg.status,
      ...(msg.code ? { code: msg.code } : {}),
      ...(msg.message ? { message: msg.message } : {}),
      updatedAt: now,
    });
    this.syncAccounts(deviceId, msg.accounts);
    this.deps.onChanged();
  }

  /** Challenges for one machine, newest first; expired / long-settled entries are pruned. */
  loginsFor(deviceId: string): AccountLoginChallengeView[] {
    const now = this.deps.now();
    const out: AccountLoginChallengeView[] = [];
    for (const [key, entry] of this.logins) {
      if (this.isStale(entry, now)) {
        this.logins.delete(key);
        continue;
      }
      if (entry.deviceId !== deviceId) continue;
      const { deviceId: _device, ...view } = entry;
      out.push(view);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  cancelForConnection(connectionId: string): void {
    for (const pending of this.pending.values()) {
      if (pending.connectionId === connectionId) pending.finish({ ok: false, code: "machine_offline" });
    }
  }

  cancelForDevice(deviceId: string): void {
    for (const pending of this.pending.values()) {
      if (pending.deviceId === deviceId) pending.finish({ ok: false, code: "machine_offline" });
    }
    let removedLogin = false;
    for (const [key, entry] of this.logins) {
      if (entry.deviceId === deviceId) {
        this.logins.delete(key);
        removedLogin = true;
      }
    }
    if (removedLogin) this.deps.onChanged();
  }

  private applySuccess(deviceId: string, op: AccountOpArgs, data: AccountOpData): void {
    const now = this.deps.now();
    if (data.action === "login_start") {
      this.logins.set(loginKey(deviceId, op.agent, op.slot), {
        deviceId,
        loginId: data.loginId,
        agent: op.agent,
        slot: op.slot,
        verificationUrl: data.verificationUrl,
        userCode: data.userCode,
        expiresAt: data.expiresAt,
        status: "pending",
        updatedAt: now,
      });
    } else if (data.action === "login_cancel" && data.cancelled) {
      const key = loginKey(deviceId, op.agent, op.slot);
      const entry = this.logins.get(key);
      if (entry && entry.status === "pending") {
        this.logins.set(key, { ...entry, status: "cancelled", updatedAt: now });
      }
    } else if (data.action === "remove") {
      this.logins.delete(loginKey(deviceId, op.agent, op.slot));
    }
    this.syncAccounts(deviceId, data.accounts);
    this.deps.onChanged();
  }

  private syncAccounts(deviceId: string, accounts: readonly AgentAccountSummary[]): void {
    this.deps.ledger.machines.setAccounts(deviceId, accounts);
  }

  private isStale(entry: LoginEntry, now: number): boolean {
    if (entry.status === "pending") {
      const deadline = (entry.expiresAt ?? entry.updatedAt + ACCOUNT_LOGIN_TIMEOUT_MS) + 60_000;
      return now > deadline + SETTLED_LOGIN_RETENTION_MS;
    }
    return now > entry.updatedAt + SETTLED_LOGIN_RETENTION_MS;
  }
}

function loginKey(deviceId: string, agent: string, slot: string): string {
  return `${deviceId}:${agent}:${slot}`;
}
