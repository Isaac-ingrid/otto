// ADR-0028 Stage 4: `POST /app/api/machines/:deviceId/accounts` — owner-initiated account slot
// mutations and Codex device-code sign-in on a connected machine.
//
// Gates (in addition to the session cookie, CSRF token, same-origin Origin and JSON body that the
// workspace API enforces for every mutation):
// - a recent strong sign-in (`session.recent`), because this changes which subscription the
//   machine's agents run under;
// - a client request id with `sh_web_request` idempotency and per-DO-instance in-flight dedup,
//   so a retried click is one effect and one caller aborting does not cancel concurrent retries;
// - online-only delivery (see account-ops.ts): an offline machine fails immediately.
// Audit lines record the action, agent and slot only — never URLs, codes or credentials.
import { AccountOpArgsSchema, type AccountOpArgs, type AccountOpData } from "@isaac2ingrid/protocol";
import { checkReplay, REQUEST_ID, saveReplay } from "./control-plane-replay.ts";
import type { Ledger } from "./ledger.ts";
import { WorkspaceError } from "./workspace.ts";

export interface AccountOpMutationOutcome {
  status: number;
  body: Record<string, unknown>;
}

export interface AccountOpInFlightEntry {
  fingerprint: string;
  controller: AbortController;
  waiters: number;
  promise: Promise<AccountOpMutationOutcome>;
}

/** Per-DO-instance in-flight map (never module-global, preventing cross-instance sharing). */
export type AccountOpInFlightMap = Map<string, AccountOpInFlightEntry>;

export interface MachineAccountsMutationDeps {
  ledger: Ledger;
  accountOp(input: { deviceId: string; op: AccountOpArgs }, signal: AbortSignal): Promise<AccountOpData>;
  audit(reason: string, detail: string): void;
  tx?: <T>(fn: () => T) => T;
  /** Instance-scoped in-flight deduplication table owned by the DO / WebApp. */
  inFlight?: AccountOpInFlightMap;
  /** Streaming byte-capped JSON body reader (defaults to built-in 4 KiB stream reader). */
  readBody?: (request: Request, maxBytes: number) => Promise<Record<string, unknown>>;
}

const MAX_BODY_BYTES = 4 * 1024;

export async function handleMachineAccountsMutation(
  request: Request,
  deviceId: string,
  session: { recent: boolean },
  deps: MachineAccountsMutationDeps,
): Promise<AccountOpMutationOutcome> {
  if (!session.recent) return { status: 403, body: { error: "reauth_required" } };

  const body = deps.readBody
    ? await deps.readBody(request, MAX_BODY_BYTES)
    : await readStreamedBoundedJson(request, MAX_BODY_BYTES);
  const id = typeof body.id === "string" ? body.id : "";
  if (!REQUEST_ID.test(id)) throw new WorkspaceError("bad_request", 400);

  const { id: _id, ...opInput } = body;
  const parsed = AccountOpArgsSchema.safeParse(opInput);
  if (!parsed.success) throw new WorkspaceError("invalid_account_op", 400);
  const op = parsed.data;

  const inFlight = deps.inFlight ?? new Map<string, AccountOpInFlightEntry>();
  const key = `acct-op:${id}`;
  const fingerprint = JSON.stringify({ deviceId, op });
  let entry = inFlight.get(key);
  if (entry) {
    if (entry.fingerprint !== fingerprint) throw new WorkspaceError("id_conflict", 409);
  } else {
    const replay = checkReplay<AccountOpMutationOutcome>(deps.ledger, key, fingerprint);
    if (replay) return replay;

    const controller = new AbortController();
    const work = (async (): Promise<AccountOpMutationOutcome> => {
      try {
        const data = await deps.accountOp({ deviceId, op }, controller.signal);
        const outcome: AccountOpMutationOutcome = { status: 200, body: { ok: true, id, ...data } };
        const persist = () => saveReplay(deps.ledger, key, fingerprint, outcome);
        if (deps.tx) deps.tx(persist);
        else persist();
        deps.audit("web_account_op", `${deviceId}:${op.action}:${op.agent}:${op.slot}`);
        return outcome;
      } finally {
        inFlight.delete(key);
      }
    })();
    // Suppress unhandled rejection if every caller aborts before the RPC settles.
    work.catch(() => undefined);
    entry = { fingerprint, controller, waiters: 0, promise: work };
    inFlight.set(key, entry);
  }

  return awaitEntryWithCallerSignal(entry, request.signal);
}

function awaitEntryWithCallerSignal(
  entry: AccountOpInFlightEntry,
  signal: AbortSignal,
): Promise<AccountOpMutationOutcome> {
  entry.waiters += 1;
  let released = false;
  const release = (aborted: boolean) => {
    if (released) return;
    released = true;
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (aborted && entry.waiters === 0) {
      entry.controller.abort();
    }
  };

  if (signal.aborted) {
    release(true);
    return Promise.reject(new WorkspaceError("io_failed", 502));
  }

  return new Promise<AccountOpMutationOutcome>((resolve, reject) => {
    const onAbort = () => {
      release(true);
      reject(new WorkspaceError("io_failed", 502));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        release(false);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        release(false);
        reject(err);
      },
    );
  });
}

async function readStreamedBoundedJson(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new WorkspaceError("bad_request", 400);
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new WorkspaceError("too_large", 413);
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new WorkspaceError("bad_request", 400);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkspaceError("bad_request", 400);
  }
  return value as Record<string, unknown>;
}
