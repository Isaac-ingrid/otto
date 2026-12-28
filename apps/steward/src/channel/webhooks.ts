// Stage 5 Multi-Channel Signed Outbound Webhooks (`channel/webhooks.ts`).
//
// Supports non-blocking outbound notifications to:
// - `feishu`: Feishu custom bot Webhook V2 (`msg_type: "interactive"`, Schema 2.0 `card`,
//   optional `timestamp` + `sign` base64(HMAC-SHA256(key = `${ts}\n${secret}`, msg = "")))
// - `generic`: Signed JSON webhook (`X-Otto-Signature-256: sha256=<hex>`, `X-Otto-Timestamp`,
//   `X-Otto-Event`)
// - `dingtalk`: DingTalk custom bot markdown (`?timestamp=...&sign=<url-encoded base64 HMAC>`)
// - `wecom` / `slack`: Markdown / text JSON payload
//
// Security invariants:
// - SSRF protection (`validateWebhookTargetUrl`): requires `https:` in production and blocks
//   loopback, link-local metadata (`169.254.169.254`), RFC1918 private IPv4, IPv6 loopback/ULA,
//   and `.local` / `.internal` hostnames.
// - Never blocks local workspace delivery: bounded 5s timeout per endpoint, errors logged to audit.
import { ROLE_ID_RE, type ServerKey } from "@isaac2ingrid/protocol";
import type { SqlExecutor } from "../schema.ts";
import type { LocalMessage, Tone } from "../report-template.ts";
import { openSecret, sealSecret } from "../secretbox.ts";
import { renderFeishuCardV2, type FeishuCardV2 } from "./feishu-card-v2.ts";

export type OutboundWebhookKind = "feishu" | "generic" | "dingtalk" | "wecom" | "slack";

const VALID_KINDS = new Set<OutboundWebhookKind>(["feishu", "generic", "dingtalk", "wecom", "slack"]);

export interface OutboundWebhookRow {
  id: string;
  kind: OutboundWebhookKind;
  url: string;
  secretEnc: string | null;
  eventsJson: string;
  roleFilterJson?: string | null;
  enabled: number;
  createdAt: number;
  updatedAt: number;
}

export interface OutboundWebhookView {
  id: string;
  kind: OutboundWebhookKind;
  urlMasked: string;
  hasSecret: boolean;
  events: string[];
  roleFilter: string[] | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface OutboundWebhookEventPayload {
  id: string;
  eventType: string;
  threadId: string | null;
  threadTitle?: string;
  roleId?: string | null;
  tone?: Tone;
  card: LocalMessage;
  workspaceUrl?: string | null;
  actionLinks?: Record<string, string>;
  timestampMs?: number;
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true; // current network, RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC6598
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isPrivateOrReservedIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  return isPrivateOrReservedIpv4Octets(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]));
}

/** Parses an IPv6 literal (with or without :: compression or trailing IPv4 dotted quad) into 8 16-bit groups. */
function parseIpv6Groups(raw: string): number[] | null {
  const zoneIdx = raw.indexOf("%");
  let addr = (zoneIdx === -1 ? raw : raw.slice(0, zoneIdx)).toLowerCase();
  if (!addr) return null;

  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const v4Part = addr.slice(lastColon + 1);
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4Part);
    if (!m) return null;
    const octs = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octs.some((n) => n < 0 || n > 255)) return null;
    const hi = ((octs[0]! << 8) | octs[1]!).toString(16);
    const lo = ((octs[2]! << 8) | octs[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      nums.push(parseInt(tok, 16));
    }
    return nums;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function isPrivateOrReservedIpv6(host: string): boolean {
  if (!host.includes(":")) return false;
  const g = parseIpv6Groups(host);
  if (!g) return true; // unparseable IPv6 literal fails closed
  if (g.every((x) => x === 0)) return true; // :: unspecified
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return true; // ::1 loopback
  }
  const isV4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0);
  const isV4Translated = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0;
  const isNat64WellKnown = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (isV4Mapped || isV4Translated || isNat64WellKnown) {
    const a = (g[6]! >> 8) & 0xff;
    const b = g[6]! & 0xff;
    const c = (g[7]! >> 8) & 0xff;
    const d = g[7]! & 0xff;
    return isPrivateOrReservedIpv4Octets(a, b, c, d);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true; // RFC8215 local NAT64
  if (g[0] === 0x2002) {
    const a = (g[1]! >> 8) & 0xff;
    const b = g[1]! & 0xff;
    const c = (g[2]! >> 8) & 0xff;
    const d = g[2]! & 0xff;
    if (isPrivateOrReservedIpv4Octets(a, b, c, d)) return true;
  }
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
  return false;
}

export function validateWebhookTargetUrl(
  rawUrl: string,
  options?: { allowHttpLoopbackForTest?: boolean },
): { ok: true; normalizedUrl: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "credentials_in_url_forbidden" };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return { ok: false, reason: "missing_host" };

  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (options?.allowHttpLoopbackForTest && isLoopback && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    return { ok: true, normalizedUrl: parsed.toString() };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "https_required" };
  }
  const isIpLiteral = host.includes(":") || /^\d+(?:\.\d+){0,3}$/.test(host);
  if (
    isLoopback ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    host.endsWith(".home.arpa") ||
    (!isIpLiteral && !host.includes(".")) ||
    isPrivateOrReservedIpv4(host) ||
    isPrivateOrReservedIpv6(host)
  ) {
    return { ok: false, reason: "private_or_loopback_host_forbidden" };
  }
  return { ok: true, normalizedUrl: parsed.toString() };
}

function maskUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const tail = u.pathname.length > 14 ? `${u.pathname.slice(0, 10)}…${u.pathname.slice(-4)}` : u.pathname;
    return `${u.origin}${tail}`;
  } catch {
    return "invalid-url";
  }
}

async function hmacBytes(keyText: string, messageText: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(keyText),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(messageText)));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Feishu custom bot webhook signature: `base64(HMAC-SHA256(key = "${timestampSec}\n${secret}", msg = ""))`. */
export async function computeFeishuBotSign(timestampSec: number, signingKey: string): Promise<string> {
  const raw = await hmacBytes(`${timestampSec}\n${signingKey}`, "");
  return bytesToBase64(raw);
}

/** Generic Otto webhook signature: `sha256=<hex(HMAC-SHA256(key = secret, msg = "${timestampSec}.${body}"))>`. */
export async function computeGenericWebhookSignature(
  timestampSec: number,
  signingKey: string,
  rawBody: string,
): Promise<string> {
  const raw = await hmacBytes(signingKey, `${timestampSec}.${rawBody}`);
  return `sha256=${bytesToHex(raw)}`;
}

/** DingTalk custom robot signature: `base64(HMAC-SHA256(key = secret, msg = "${timestampMs}\n${secret}"))`. */
export async function computeDingTalkSign(timestampMs: number, signingKey: string): Promise<string> {
  const raw = await hmacBytes(signingKey, `${timestampMs}\n${signingKey}`);
  return bytesToBase64(raw);
}

function originOfUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function sanitizeLoginLinkUrlForExternal(rawUrl: string, fallbackUrl?: string | null): string {
  const trimmed = rawUrl.trim();
  const wlMatch = /^(https?:\/\/[^/\s"'<>)\]]+)?\/link\/wl1\.(?:(home|t\/[\w-]+)\.)?[^\s"'<>)\]]+$/i.exec(trimmed);
  if (wlMatch) {
    const origin = wlMatch[1] ?? "";
    const target = wlMatch[2];
    if (target === "home") {
      return origin ? `${origin}/app` : (fallbackUrl ?? "/app");
    }
    if (target && target.startsWith("t/")) {
      const threadId = target.slice(2);
      return origin ? `${origin}/app/threads/${encodeURIComponent(threadId)}` : (fallbackUrl ?? `/app/threads/${encodeURIComponent(threadId)}`);
    }
    if (fallbackUrl) return fallbackUrl;
    return origin ? `${origin}/app` : "[login link redacted]";
  }
  // Also strip any opaque `/link/<token>` on Otto's own origin (never touch unrelated third-party URLs or file paths).
  const fallbackOrigin = originOfUrl(fallbackUrl);
  if (fallbackOrigin) {
    const sameOriginMatch = /^(https?:\/\/[^/\s"'<>)\]]+)\/link\/[^\s"'<>)\]]+$/i.exec(trimmed);
    if (sameOriginMatch && originOfUrl(sameOriginMatch[1]) === fallbackOrigin) {
      return fallbackUrl!;
    }
  }
  return rawUrl;
}

/**
 * S2: strips any one-time `/link/wl1.*` (or same-origin `/link/*`) owner sign-in URLs from a card's
 * body text and buttons before external IM/webhook delivery, rewriting each link to its
 * non-authenticated `/app/...` deep link without corrupting unrelated external URLs or file paths.
 */
export function sanitizeCardForExternalWebhook(card: LocalMessage, fallbackUrl?: string | null): LocalMessage {
  const linkPattern =
    /https?:\/\/[^/\s"'<>)\]\u3000-\u303F\uFF00-\uFFEF]+\/link\/[^\s"'<>)\]\u3000-\u303F\uFF00-\uFFEF]+|(?<![A-Za-z0-9._-])\/link\/wl1\.[^\s"'<>)\]\u3000-\u303F\uFF00-\uFFEF]+/gi;
  const sanitizedText = card.text.replace(linkPattern, (matched) =>
    sanitizeLoginLinkUrlForExternal(matched, fallbackUrl),
  );
  if (!card.buttons || card.buttons.length === 0) {
    return { text: sanitizedText };
  }
  const sanitizedButtons = card.buttons.map((btn) => {
    if (!btn.url) return btn;
    const nextUrl = sanitizeLoginLinkUrlForExternal(btn.url, fallbackUrl);
    if (nextUrl === btn.url) return btn;
    return { ...btn, url: nextUrl };
  });
  return { ...card, text: sanitizedText, buttons: sanitizedButtons };
}

export async function buildOutboundWebhookRequest(
  hook: Pick<OutboundWebhookRow, "kind" | "url" | "secretEnc">,
  event: OutboundWebhookEventPayload,
): Promise<{ url: string; headers: Record<string, string>; body: string; feishuCard?: FeishuCardV2 }> {
  const tsMs = event.timestampMs ?? Date.now();
  const tsSec = Math.floor(tsMs / 1000);
  const safeWorkspaceUrl = event.workspaceUrl
    ? sanitizeLoginLinkUrlForExternal(event.workspaceUrl, null)
    : (event.workspaceUrl ?? null);
  const safeCard = sanitizeCardForExternalWebhook(event.card, safeWorkspaceUrl);
  const safeActionLinks = event.actionLinks
    ? Object.fromEntries(
        Object.entries(event.actionLinks).map(([k, v]) => [k, sanitizeLoginLinkUrlForExternal(v, safeWorkspaceUrl)]),
      )
    : undefined;
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "user-agent": "Otto-Steward-Webhook/1.0",
  };

  if (hook.kind === "feishu") {
    const feishuCard = renderFeishuCardV2({
      card: safeCard,
      ...(event.threadTitle ? { title: event.threadTitle } : {}),
      ...(event.tone ? { tone: event.tone } : {}),
      ...(safeActionLinks ? { actionLinks: safeActionLinks } : {}),
      workspaceUrl: safeWorkspaceUrl,
    });
    const payload: Record<string, unknown> = {
      msg_type: "interactive",
      card: feishuCard,
    };
    if (hook.secretEnc) {
      payload.timestamp = String(tsSec);
      payload.sign = await computeFeishuBotSign(tsSec, hook.secretEnc);
    }
    return {
      url: hook.url,
      headers,
      body: JSON.stringify(payload),
      feishuCard,
    };
  }

  if (hook.kind === "dingtalk") {
    let targetUrl = hook.url;
    if (hook.secretEnc) {
      const sign = await computeDingTalkSign(tsMs, hook.secretEnc);
      const u = new URL(targetUrl);
      u.searchParams.set("timestamp", String(tsMs));
      u.searchParams.set("sign", sign);
      targetUrl = u.toString();
    }
    const mdLines = [
      safeCard.text,
      ...(safeWorkspaceUrl ? ["", `[查看详情与操作](${safeWorkspaceUrl})`] : []),
    ];
    return {
      url: targetUrl,
      headers,
      body: JSON.stringify({
        msgtype: "markdown",
        markdown: {
          title: (event.threadTitle || "Otto 通知").slice(0, 64),
          text: mdLines.join("\n"),
        },
      }),
    };
  }

  if (hook.kind === "wecom") {
    const mdLines = [
      safeCard.text,
      ...(safeWorkspaceUrl ? ["", `[查看详情](${safeWorkspaceUrl})`] : []),
    ];
    return {
      url: hook.url,
      headers,
      body: JSON.stringify({
        msgtype: "markdown",
        markdown: { content: mdLines.join("\n").slice(0, 4000) },
      }),
    };
  }

  if (hook.kind === "slack") {
    const text = safeWorkspaceUrl
      ? `${safeCard.text}\n\n<${safeWorkspaceUrl}|查看详情与操作>`
      : safeCard.text;
    return {
      url: hook.url,
      headers,
      body: JSON.stringify({ text }),
    };
  }

  // `generic`: structured JSON + optional HMAC-SHA256 header
  const body = JSON.stringify({
    id: event.id,
    event: event.eventType,
    timestamp: tsSec,
    threadId: event.threadId,
    threadTitle: event.threadTitle ?? null,
    roleId: event.roleId ?? null,
    tone: event.tone ?? null,
    text: safeCard.text,
    buttons: safeCard.buttons ?? [],
    workspaceUrl: safeWorkspaceUrl,
  });
  headers["x-otto-event"] = event.eventType;
  headers["x-otto-timestamp"] = String(tsSec);
  if (hook.secretEnc) {
    headers["x-otto-signature-256"] = await computeGenericWebhookSignature(tsSec, hook.secretEnc, body);
  }
  return { url: hook.url, headers, body };
}

export class OutboundWebhookStore {
  constructor(private readonly sql: SqlExecutor) {}

  upsert(input: {
    id: string;
    kind: OutboundWebhookKind;
    url: string;
    secret?: string | null;
    events?: string[];
    roleFilter?: string[] | null;
    enabled?: boolean;
    allowHttpLoopbackForTest?: boolean;
    now?: number;
  }): { ok: true; view: OutboundWebhookView } | { ok: false; reason: string } {
    if (!VALID_KINDS.has(input.kind)) return { ok: false, reason: "invalid_kind" };
    if (!input.id || !/^[A-Za-z0-9._-]{1,64}$/.test(input.id)) return { ok: false, reason: "invalid_id" };
    const validated = validateWebhookTargetUrl(input.url, {
      allowHttpLoopbackForTest: input.allowHttpLoopbackForTest,
    });
    if (!validated.ok) return { ok: false, reason: validated.reason };
    let roleFilterJson: string | null = null;
    if (Array.isArray(input.roleFilter)) {
      const cleaned = [...new Set(input.roleFilter.map((r) => r.trim()).filter(Boolean))];
      if (cleaned.some((r) => !ROLE_ID_RE.test(r))) return { ok: false, reason: "invalid_role_filter" };
      roleFilterJson = cleaned.length > 0 ? JSON.stringify(cleaned) : null;
    }
    const ts = input.now ?? Date.now();
    const events = Array.isArray(input.events) && input.events.length > 0 ? input.events : ["*"];
    const enabledInt = input.enabled === false ? 0 : 1;
    const secretVal = input.secret !== undefined ? (input.secret?.trim() || null) : null;

    this.sql`
      INSERT INTO sh_outbound_webhook (id, kind, url, secretEnc, eventsJson, roleFilterJson, enabled, createdAt, updatedAt)
      VALUES (${input.id}, ${input.kind}, ${validated.normalizedUrl}, ${secretVal}, ${JSON.stringify(events)}, ${roleFilterJson}, ${enabledInt}, ${ts}, ${ts})
      ON CONFLICT (id) DO UPDATE SET
        kind = excluded.kind,
        url = excluded.url,
        secretEnc = CASE WHEN ${input.secret === undefined ? 1 : 0} = 1 THEN sh_outbound_webhook.secretEnc ELSE excluded.secretEnc END,
        eventsJson = excluded.eventsJson,
        roleFilterJson = CASE WHEN ${input.roleFilter === undefined ? 1 : 0} = 1 THEN sh_outbound_webhook.roleFilterJson ELSE excluded.roleFilterJson END,
        enabled = excluded.enabled,
        updatedAt = excluded.updatedAt
    `;
    const row = this.sql<OutboundWebhookRow>`SELECT * FROM sh_outbound_webhook WHERE id = ${input.id}`[0]!;
    return { ok: true, view: this.toView(row) };
  }

  /** S9: seals plaintext webhook secret with AES-GCM (secretbox v2) before writing to SQLite. */
  async upsertSealed(
    input: {
      id: string;
      kind: OutboundWebhookKind;
      url: string;
      secret?: string | null;
      events?: string[];
      roleFilter?: string[] | null;
      enabled?: boolean;
      allowHttpLoopbackForTest?: boolean;
      now?: number;
    },
    sealKey: ServerKey,
  ): Promise<{ ok: true; view: OutboundWebhookView } | { ok: false; reason: string }> {
    let secretToStore: string | null | undefined = input.secret;
    if (typeof input.secret === "string") {
      const trimmed = input.secret.trim();
      secretToStore = trimmed ? await sealSecret(sealKey, trimmed) : null;
    }
    return this.upsert({ ...input, secret: secretToStore });
  }

  updateSealedSecret(id: string, sealedSecret: string): void {
    this.sql`UPDATE sh_outbound_webhook SET secretEnc = ${sealedSecret}, updatedAt = ${Date.now()} WHERE id = ${id}`;
  }

  remove(id: string): boolean {
    const sql = this.sql;
    sql`DELETE FROM sh_outbound_webhook WHERE id = ${id}`;
    return (sql<{ changes: number }>`SELECT changes() AS changes`[0]?.changes ?? 0) > 0;
  }

  list(): OutboundWebhookView[] {
    return this.sql<OutboundWebhookRow>`SELECT * FROM sh_outbound_webhook ORDER BY createdAt ASC`.map((r) =>
      this.toView(r),
    );
  }

  listEnabledForEvent(eventType: string, roleId?: string | null): OutboundWebhookRow[] {
    const rows = this.sql<OutboundWebhookRow>`SELECT * FROM sh_outbound_webhook WHERE enabled = 1 ORDER BY createdAt ASC`;
    return rows.filter((row) => {
      try {
        const parsed = JSON.parse(row.eventsJson) as unknown;
        if (Array.isArray(parsed) && !parsed.includes("*") && !parsed.includes(eventType)) return false;
      } catch {
        // tolerate legacy malformed eventsJson
      }
      if (row.roleFilterJson) {
        try {
          const rf = JSON.parse(row.roleFilterJson) as unknown;
          if (!Array.isArray(rf)) return false;
          if (rf.length > 0) {
            const allowed = rf.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
            if (allowed.length === 0 || !roleId || !allowed.includes(roleId)) return false;
          }
        } catch {
          // Fail-closed: a corrupted roleFilterJson must never leak all-Role/Home events to a scoped endpoint.
          return false;
        }
      }
      return true;
    });
  }

  private toView(row: OutboundWebhookRow): OutboundWebhookView {
    let events: string[] = ["*"];
    try {
      const parsed = JSON.parse(row.eventsJson) as unknown;
      if (Array.isArray(parsed)) events = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      events = ["*"];
    }
    let roleFilter: string[] | null = null;
    if (row.roleFilterJson) {
      try {
        const parsed = JSON.parse(row.roleFilterJson) as unknown;
        if (Array.isArray(parsed)) {
          const cleaned = parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
          roleFilter = cleaned.length > 0 ? cleaned : null;
        }
      } catch {
        roleFilter = null;
      }
    }
    return {
      id: row.id,
      kind: row.kind,
      urlMasked: maskUrl(row.url),
      hasSecret: Boolean(row.secretEnc),
      events,
      roleFilter,
      enabled: row.enabled === 1,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

async function resolveWebhookSecret(
  hook: OutboundWebhookRow,
  secretKeys: ServerKey[] | undefined,
  onReseal?: (id: string, sealed: string) => void,
): Promise<{ ok: true; secret: string | null } | { ok: false }> {
  const raw = hook.secretEnc;
  if (!raw) return { ok: true, secret: null };
  if (!secretKeys || secretKeys.length === 0) {
    if (raw.startsWith("v2.") || raw.startsWith("v1.")) return { ok: false };
    return { ok: true, secret: raw };
  }
  const primary = secretKeys[0]!;
  if (raw.startsWith("v2.") || raw.startsWith("v1.")) {
    const opened = await openSecret(secretKeys, raw);
    if (!opened) return { ok: false };
    if (opened.keyId !== primary.id) {
      const resealed = await sealSecret(primary, opened.text);
      onReseal?.(hook.id, resealed);
    }
    return { ok: true, secret: opened.text };
  }
  // Legacy unencrypted row stored before S9: sign with it and lazily seal in place.
  const sealed = await sealSecret(primary, raw);
  onReseal?.(hook.id, sealed);
  return { ok: true, secret: raw };
}

export async function fanOutOutboundWebhooks(options: {
  hooks: readonly OutboundWebhookRow[];
  event: OutboundWebhookEventPayload;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  allowHttpLoopbackForTest?: boolean;
  secretKeys?: ServerKey[];
  onReseal?: (id: string, sealed: string) => void;
  onLog?: (reason: string, detail: string) => void;
}): Promise<{ delivered: number; failed: number }> {
  if (options.hooks.length === 0) return { delivered: 0, failed: 0 };
  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  let delivered = 0;
  let failed = 0;

  await Promise.all(
    options.hooks.map(async (hook) => {
      try {
        const recheck = validateWebhookTargetUrl(hook.url, {
          allowHttpLoopbackForTest: options.allowHttpLoopbackForTest,
        });
        if (!recheck.ok) {
          failed += 1;
          options.onLog?.("outbound_webhook_ssrf_blocked", `${hook.id} (${hook.kind}) ${recheck.reason}`);
          return;
        }
        const secretRes = await resolveWebhookSecret(hook, options.secretKeys, options.onReseal);
        if (!secretRes.ok) {
          failed += 1;
          options.onLog?.("outbound_webhook_secret_unopenable", `${hook.id} (${hook.kind}) cannot decrypt secretEnc`);
          return;
        }
        const req = await buildOutboundWebhookRequest({ ...hook, secretEnc: secretRes.secret }, options.event);
        const res = await fetchFn(req.url, {
          method: "POST",
          headers: req.headers,
          body: req.body,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status >= 300 && res.status < 400) {
          failed += 1;
          options.onLog?.("outbound_webhook_redirect_blocked", `${hook.id} (${hook.kind}) HTTP ${res.status}`);
          return;
        }
        if (res.ok) {
          delivered += 1;
        } else {
          failed += 1;
          options.onLog?.("outbound_webhook_http_error", `${hook.id} (${hook.kind}) HTTP ${res.status}`);
        }
      } catch (err) {
        failed += 1;
        options.onLog?.(
          "outbound_webhook_failed",
          `${hook.id} (${hook.kind}) ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),
  );

  return { delivered, failed };
}
