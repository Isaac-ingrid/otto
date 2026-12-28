// ADR-0020 Decision 1: Pluggable inbound webhook adapters for Linear (`POST /owner/in/linear`)
// and generic signed JSON sources (`POST /owner/in/generic/:slug`), plus shared path parsing.
import {
  GENERIC_INBOUND_SLUG_RE,
  resolveCanonicalIssueRef,
  type InboundRouteSource,
} from "@isaac2ingrid/protocol";
import { escapeMarkers } from "./wake-text.ts";
import type { NormalizedWebhookEvent } from "./inbound-sources.ts";

export const GENERIC_WEBHOOK_MAX_BYTES = 64 * 1024;
export const WEBHOOK_TIMESTAMP_MAX_SKEW_MS = 5 * 60_000;

/**
 * Streams a Request body up to `maxBytes`, cancelling the reader immediately on overflow so
 * chunked/missing Content-Length payloads cannot buffer unbounded memory in workerd or Node.
 */
export async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: "too_large" | "bad_request" }> {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, error: "too_large" };
    }
  }
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore stream cancel errors
        }
        return { ok: false, error: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, error: "bad_request" };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

export async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; error: "too_large" | "bad_request" }> {
  const res = await readBoundedBytes(request, maxBytes);
  if (!res.ok) return res;
  return { ok: true, text: new TextDecoder().decode(res.bytes) };
}

export function externalRoute(path: string) {
  const bot = /^\/api\/external\/(submit_request|get_request_status|submit_result)$/.exec(path);
  if (bot) return { bot: bot[1]! };
  const slack = /^\/owner\/in\/slack\/([\w-]{1,64})$/.exec(path);
  return slack ? { slack: slack[1]! } : null;
}

/** Authoritative path parser shared by the edge worker (`index.ts`) and DO (`steward.ts`). */
export function parseInboundWebhookPath(pathname: string): InboundRouteSource | null {
  if (pathname === "/owner/in/github") return "github";
  if (pathname === "/owner/in/gitlab") return "gitlab";
  if (pathname === "/owner/in/linear") return "linear";
  const genericMatch = /^\/owner\/in\/generic\/([^/]+)$/.exec(pathname);
  if (genericMatch && GENERIC_INBOUND_SLUG_RE.test(genericMatch[1]!)) {
    return `generic:${genericMatch[1]!}`;
  }
  return null;
}

function timingSafeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function hmacSha256Bytes(secret: string, message: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return new Uint8Array(sig);
}

function cleanField(val: unknown, maxLen = 200): string {
  if (typeof val !== "string") return "";
  return escapeMarkers(val.replace(/[\r\n\t]+/g, " ").trim()).slice(0, maxLen);
}

function cleanStringList(raw: unknown, maxItems = 24, maxLen = 64): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const val =
      typeof item === "string"
        ? cleanField(item, maxLen)
        : typeof item === "object" && item !== null && typeof (item as { name?: unknown }).name === "string"
          ? cleanField((item as { name: string }).name, maxLen)
          : "";
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** Verifies Linear's `Linear-Signature` header (64-hex HMAC-SHA256 of the raw body, constant time). */
export async function verifyLinearSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  const expected = hexToBytes(signatureHeader.trim());
  if (!expected || expected.byteLength !== 32) return false;
  const actual = await hmacSha256Bytes(secret, rawBody);
  return timingSafeBytesEqual(actual, expected);
}

/** Checks Linear's `webhookTimestamp` (epoch ms) is within ±5 minutes of `nowMs`. */
export function verifyLinearTimestamp(
  payload: Record<string, unknown>,
  nowMs = Date.now(),
  maxSkewMs = WEBHOOK_TIMESTAMP_MAX_SKEW_MS,
): boolean {
  const raw = payload.webhookTimestamp;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return false;
  return Math.abs(nowMs - raw) <= maxSkewMs;
}

/** Parses `X-Otto-Timestamp` (epoch seconds or ms) into epoch ms, or null if invalid. */
export function parseOttoTimestampMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^\d{9,16}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return null;
  // Treat 9–11 digit integers as epoch seconds (matches channel/webhooks.ts), 12+ digits as epoch ms.
  return trimmed.length <= 11 ? num * 1_000 : num;
}

/**
 * Verifies a generic signed webhook (`POST /owner/in/generic/:slug`):
 * requires `X-Otto-Timestamp` within ±5 minutes AND constant-time `X-Otto-Signature-256: sha256=<hex>`
 * over `<X-Otto-Timestamp>.<rawBody>`.
 */
export async function verifyGenericSignedWebhook(
  secret: string,
  rawBody: string,
  timestampHeader: string | null,
  signatureHeader: string | null,
  nowMs = Date.now(),
  maxSkewMs = WEBHOOK_TIMESTAMP_MAX_SKEW_MS,
): Promise<{ ok: true } | { ok: false; reason: "invalid_timestamp" | "invalid_signature" }> {
  const tsMs = parseOttoTimestampMs(timestampHeader);
  if (tsMs === null || Math.abs(nowMs - tsMs) > maxSkewMs) {
    return { ok: false, reason: "invalid_timestamp" };
  }
  if (!secret || !signatureHeader) {
    return { ok: false, reason: "invalid_signature" };
  }
  const trimmedSig = signatureHeader.trim();
  if (!trimmedSig.toLowerCase().startsWith("sha256=")) {
    return { ok: false, reason: "invalid_signature" };
  }
  const expected = hexToBytes(trimmedSig.slice("sha256=".length));
  if (!expected || expected.byteLength !== 32) {
    return { ok: false, reason: "invalid_signature" };
  }
  const actual = await hmacSha256Bytes(secret, `${timestampHeader!.trim()}.${rawBody}`);
  return timingSafeBytesEqual(actual, expected)
    ? { ok: true }
    : { ok: false, reason: "invalid_signature" };
}

/**
 * Normalizes a Linear webhook (`Issue` / `Comment`) into `NormalizedWebhookEvent` with
 * `externalRef = "linear:<teamKey>#issue:<identifier>"`, `repoFullName = "linear/<teamKey>"`,
 * `escapeMarkers()` sanitization, and `depSignal: { kind: "issue_closed", ref }` on completion.
 */
export function normalizeLinearWebhook(payload: Record<string, unknown>): NormalizedWebhookEvent {
  const type = cleanField(payload.type ?? "unknown", 40) || "unknown";
  const action = cleanField(payload.action ?? "updated", 40).toLowerCase() || "updated";
  const data =
    typeof payload.data === "object" && payload.data !== null && !Array.isArray(payload.data)
      ? (payload.data as Record<string, unknown>)
      : {};
  const issueObj =
    type === "Comment" && typeof data.issue === "object" && data.issue !== null && !Array.isArray(data.issue)
      ? (data.issue as Record<string, unknown>)
      : data;

  const teamObj =
    typeof issueObj.team === "object" && issueObj.team !== null
      ? (issueObj.team as Record<string, unknown>)
      : typeof data.team === "object" && data.team !== null
        ? (data.team as Record<string, unknown>)
        : {};
  const projectObj =
    typeof issueObj.project === "object" && issueObj.project !== null
      ? (issueObj.project as Record<string, unknown>)
      : {};
  const stateObj =
    typeof issueObj.state === "object" && issueObj.state !== null
      ? (issueObj.state as Record<string, unknown>)
      : {};

  const identifier = cleanField(issueObj.identifier ?? data.identifier, 64);
  const inferredTeam = identifier.includes("-") ? identifier.split("-")[0]! : "";
  const teamKey = (cleanField(teamObj.key ?? issueObj.teamKey ?? inferredTeam, 32) || "UNKNOWN").toUpperCase();
  const project = cleanField(projectObj.name ?? issueObj.projectName, 120) || null;
  const state = cleanField(stateObj.name ?? (typeof issueObj.state === "string" ? issueObj.state : ""), 64) || null;
  const stateType = cleanField(stateObj.type, 40).toLowerCase() || null;
  const labels = cleanStringList(issueObj.labels ?? data.labels, 24, 64);
  const priorityRaw =
    typeof issueObj.priorityLabel === "string"
      ? cleanField(issueObj.priorityLabel, 40)
      : typeof issueObj.priority === "number" && Number.isFinite(issueObj.priority)
        ? String(issueObj.priority)
        : null;
  const title = cleanField(issueObj.title ?? data.title, 140);
  const commentBody = type === "Comment" ? cleanField(data.body, 140) : "";
  const url = cleanField(payload.url ?? data.url ?? issueObj.url, 300) || null;
  const rawId = cleanField(data.id ?? issueObj.id ?? payload.webhookId ?? String(payload.webhookTimestamp ?? "0"), 64);

  const repoFullName = `linear/${teamKey}`;
  const externalRef = identifier ? `linear:${teamKey}#issue:${identifier}` : null;
  const lowerType = type.toLowerCase();

  if (type === "Issue") {
    const isCanceled = stateType === "canceled" || stateType === "cancelled";
    const isCompleted =
      stateType !== null
        ? stateType === "completed"
        : state !== null && ["done", "completed", "closed"].includes(state.toLowerCase());
    const depSignal =
      isCompleted && externalRef && (action === "update" || action === "create")
        ? { kind: "issue_closed" as const, ref: externalRef.toLowerCase() }
        : null;
    const actionable = !isCompleted && !isCanceled && (action === "create" || action === "update");
    const stateTag = state ? ` [${state}]` : "";
    const keyStamp =
      typeof payload.webhookTimestamp === "number" && Number.isFinite(payload.webhookTimestamp)
        ? String(Math.trunc(payload.webhookTimestamp))
        : rawId;
    const revision = cleanField(issueObj.updatedAt ?? data.updatedAt, 40) || keyStamp;
    return {
      source: "linear",
      eventKey: `linear:issue:${identifier || rawId}:${action}:${(state ?? stateType ?? "none").toLowerCase()}:${revision}`,
      eventType: `issue.${action}`,
      repoFullName,
      summary: `[Linear] ${identifier || teamKey}${stateTag} (${action}): ${title || "(untitled)"}`,
      url,
      externalRef,
      actionable,
      depSignal,
      payloadSummary: {
        repoFullName,
        teamKey,
        identifier: identifier || null,
        project,
        labels,
        state,
        ...(stateType ? { stateType } : {}),
        priority: priorityRaw,
        action,
        title,
        url,
      },
    };
  }

  if (type === "Comment") {
    const commentId = cleanField(data.id ?? String(payload.webhookTimestamp ?? "0"), 64) || "0";
    const actionable = action === "create";
    return {
      source: "linear",
      eventKey: `linear:comment:${identifier || rawId}:${commentId}:${action}`,
      eventType: `comment.${action}`,
      repoFullName,
      summary: `[Linear] ${identifier || teamKey} comment (${action}): ${commentBody || title || "(empty)"}`,
      url,
      externalRef,
      actionable,
      depSignal: null,
      payloadSummary: {
        repoFullName,
        teamKey,
        identifier: identifier || null,
        project,
        labels,
        state,
        ...(stateType ? { stateType } : {}),
        priority: priorityRaw,
        action,
        commentId,
        title,
        comment: commentBody,
        url,
      },
    };
  }

  return {
    source: "linear",
    eventKey: `linear:${lowerType}:${rawId}:${action}`,
    eventType: `${lowerType}.${action}`,
    repoFullName,
    summary: `[Linear] ${teamKey} ${type}.${action}`,
    url,
    externalRef,
    actionable: false,
    depSignal: null,
    payloadSummary: {
      repoFullName,
      teamKey,
      project,
      labels,
      state,
      priority: priorityRaw,
      eventType: `${lowerType}.${action}`,
    },
  };
}

/**
 * Validates and normalizes a generic signed JSON webhook (`POST /owner/in/generic/:slug`):
 * `{ eventKey, eventType, title, summary?, url?, repoFullName?, externalRef?, labels?, actionable? }`.
 */
export function normalizeGenericWebhook(
  source: `generic:${string}`,
  payload: Record<string, unknown>,
): { ok: true; event: NormalizedWebhookEvent } | { ok: false; error: string } {
  const rawEventKey = typeof payload.eventKey === "string" ? cleanField(payload.eventKey, 128) : "";
  const rawEventType = typeof payload.eventType === "string" ? cleanField(payload.eventType, 64) : "";
  const rawTitle = typeof payload.title === "string" ? cleanField(payload.title, 200) : "";
  if (!rawEventKey || !rawEventType || !rawTitle) {
    return { ok: false, error: "invalid_generic_payload" };
  }

  const slug = source.slice("generic:".length);
  const summaryText = typeof payload.summary === "string" ? cleanField(payload.summary, 280) : "";
  const url = typeof payload.url === "string" ? cleanField(payload.url, 300) || null : null;
  const repoFullName =
    typeof payload.repoFullName === "string" ? cleanField(payload.repoFullName, 120) : "";
  const externalRef =
    typeof payload.externalRef === "string" ? cleanField(payload.externalRef, 160) || null : null;
  if (externalRef) {
    const lowerRef = externalRef.toLowerCase();
    const expectedGenericPrefix = `${source.toLowerCase()}`;
    const foreignMatch = /^(github|gitlab|linear|generic:[a-z0-9-]+)(?::|#)/i.exec(lowerRef);
    if (foreignMatch && foreignMatch[1] !== expectedGenericPrefix) {
      return { ok: false, error: "cross_source_external_ref" };
    }
  }
  const labels = cleanStringList(payload.labels, 24, 64);
  const teamKey = typeof payload.teamKey === "string" ? cleanField(payload.teamKey, 32) || null : null;
  const project = typeof payload.project === "string" ? cleanField(payload.project, 120) || null : null;
  const state = typeof payload.state === "string" ? cleanField(payload.state, 64) || null : null;
  const actionable = typeof payload.actionable === "boolean" ? payload.actionable : true;

  const lowerEvent = rawEventType.toLowerCase();
  const canonicalIssue = externalRef ? resolveCanonicalIssueRef(externalRef) : null;
  const ownedCanonicalIssue =
    canonicalIssue && canonicalIssue.startsWith(`${source.toLowerCase()}#issue:`) ? canonicalIssue : null;
  const depSignal =
    ownedCanonicalIssue && (lowerEvent === "issue.closed" || lowerEvent === "issue_closed" || lowerEvent === "ticket.closed")
      ? { kind: "issue_closed" as const, ref: ownedCanonicalIssue }
      : null;

  const displaySummary = summaryText
    ? `[Generic:${slug}] ${rawTitle} — ${summaryText}`
    : `[Generic:${slug}] ${rawTitle}`;

  return {
    ok: true,
    event: {
      source,
      eventKey: `${source}:${rawEventKey}`,
      eventType: rawEventType,
      repoFullName,
      summary: displaySummary,
      url,
      externalRef,
      actionable,
      depSignal,
      payloadSummary: {
        repoFullName,
        eventType: rawEventType,
        title: rawTitle,
        ...(summaryText ? { summary: summaryText } : {}),
        ...(url ? { url } : {}),
        ...(teamKey ? { teamKey } : {}),
        ...(project ? { project } : {}),
        ...(state ? { state } : {}),
        labels,
      },
    },
  };
}
