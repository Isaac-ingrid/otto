// Shared types, constants, and pure helpers between Steward and its extracted service modules.
// Kept in a separate file to avoid circular imports: the service modules import these
// types/helpers, and Steward imports the service modules.
import type { ConnState } from "./history-subscriptions.ts";
import type { SurfaceScope } from "@isaac2ingrid/protocol";
import type { QuietSection } from "./report-template.ts";

export type { ConnState };

/** Messages the workspace will queue before telling the owner to wait for the steward to catch up. */
export const MAX_OPEN_USER_RUNS = 10;
/** Outbound delivery lease duration & batch size (steward.md §6.4). */
export const OUTBOUND_CLAIM_MS = 30_000;
export const OUTBOUND_BATCH = 20;
/** Single-owner deployment receiver id. */
export const OWNER_ID = "owner";

/** A snapshot of one outbox row — the shape the DO's SQL helper returns when selecting from
 *  `outbox`. Used by the connector-protocol module and by Steward's own outbox methods. */
export interface OutboxRow {
  cmdId: string;
  deviceId: string;
  workerId: string | null;
  cseq: number;
  kind: string;
  payload: string;
  notAfter: number | null;
  state: string;
  failReason: string | null;
  attempts: number;
  sentAt: number | null;
  ackDeadline: number | null;
  result: string | null;
  createdAt: number;
}

export interface EnqueueOutboundInput {
  kind: "text" | "card";
  to: string;
  text?: string;
  card?: unknown;
  threadId?: string | null;
  questionId?: string | null;
  urgency?: "push" | "quiet";
  part?: QuietSection;
  private?: boolean;
  sideAsk?: boolean;
  surfaceScope?: SurfaceScope;
  roleId?: string | null;
  id?: string;
}

export type StewardEnqueueFn = (
  deviceId: string,
  kind: string,
  args: unknown,
  opts?: {
    workerId?: string;
    notAfter?: number | null;
    ackTimeoutMs?: number;
    cmdId?: string;
    held?: boolean;
    holdReason?: "machine_draining";
  },
) => Promise<{ cmdId: string; cseq: number; state: string }>;

export async function readJsonObject(request: Request, maximumBytes: number): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("missing body");
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maximumBytes) {
      await reader.cancel();
      throw new Error("body too large");
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("body must be an object");
  return parsed as Record<string, unknown>;
}

/** The pr notify intents' render inputs (issue #21): JSON written by the reducer, read here;
 *  malformed/absent payload degrades to empty strings, never a thrown render. */
export function parseNotifyPayload(payload: string | null): {
  url?: string;
  branch?: string;
  stage?: string;
  message?: string;
  scopeLabel?: string;
  resetIso?: string;
  limitedUntil?: number;
  alternatives?: unknown[];
} {
  if (payload === null) return {};
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    return {
      ...(typeof parsed.url === "string" ? { url: parsed.url } : {}),
      ...(typeof parsed.branch === "string" ? { branch: parsed.branch } : {}),
      ...(typeof parsed.stage === "string" ? { stage: parsed.stage } : {}),
      ...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
      ...(typeof parsed.scopeLabel === "string" ? { scopeLabel: parsed.scopeLabel } : {}),
      ...(typeof parsed.resetIso === "string" ? { resetIso: parsed.resetIso } : {}),
      ...(typeof parsed.limitedUntil === "number" ? { limitedUntil: parsed.limitedUntil } : {}),
      ...(Array.isArray(parsed.alternatives) ? { alternatives: parsed.alternatives } : {}),
    };
  } catch {
    return {};
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
