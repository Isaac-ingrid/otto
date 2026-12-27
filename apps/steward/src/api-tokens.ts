// ADR-0032 Decision 1 & 2: Ledger-backed least-privilege Owner API tokens (`sh_api_token`).
// Plaintext wire format: `otk_<tokenId>.<64 hex>` where `tokenId = tok_<26-char ULID>`.
// Plaintext is returned once at creation and never stored; verification compares SHA-256 in
// constant time and throttles `lastUsedAt` / `lastUsedIp` writes to at most once per minute.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ulid } from "@isaac2ingrid/protocol";
import type { SqlExecutor } from "./schema.ts";

export const API_TOKEN_SCOPES = [
  "read:status",
  "write:control",
  "write:approvals",
  "write:conversations",
] as const;

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

export const ALL_API_TOKEN_SCOPES: ReadonlySet<ApiTokenScope> = new Set<ApiTokenScope>(API_TOKEN_SCOPES);

export const API_TOKEN_ID_RE = /^tok_[0-9A-HJKMNP-TV-Z]{26}$/;
export const API_TOKEN_WIRE_RE = /^otk_tok_[0-9A-HJKMNP-TV-Z]{26}\.[0-9a-f]{64}$/;

export const DEFAULT_API_TOKEN_TTL_DAYS = 90;
export const MAX_API_TOKEN_TTL_DAYS = 3650;
export const API_TOKEN_LAST_USED_THROTTLE_MS = 60_000;
export const API_TOKEN_MAX_LABEL_CHARS = 80;

export const AUTOMATION_TOKEN_PRESET = Object.freeze({
  defaultLabel: "Automation",
  scopes: ["read:status", "write:control"] as readonly ApiTokenScope[],
  expiresInDays: DEFAULT_API_TOKEN_TTL_DAYS,
});

const VALID_SCOPE_SET = new Set<string>(API_TOKEN_SCOPES);
const DUMMY_SHA256_BYTES = Buffer.alloc(32, 0);

export class ApiTokenInputError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "ApiTokenInputError";
    this.code = code;
  }
}

export interface ApiTokenView {
  tokenId: string;
  label: string;
  tokenPrefix: string;
  scopes: ApiTokenScope[];
  expiresAt: number | null;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
  revokedAt: number | null;
  createdAt: number;
  active: boolean;
}

export interface CreateApiTokenInput {
  label: string;
  scopes: readonly string[];
  /** Default 90 days when omitted; pass `null` explicitly for a non-expiring token. */
  expiresInDays?: number | null;
}

export interface CreateApiTokenResult {
  token: string;
  record: ApiTokenView;
}

export type VerifyApiTokenResult =
  | {
      ok: true;
      tokenId: string;
      label: string;
      scopes: ReadonlySet<ApiTokenScope>;
    }
  | {
      ok: false;
      reason: "invalid" | "revoked" | "expired";
    };

export function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
  return match ? match[1]! : null;
}

export function isWellFormedApiToken(value: string | null | undefined): value is string {
  return typeof value === "string" && API_TOKEN_WIRE_RE.test(value);
}

function sha256Bytes(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

function sha256Hex(text: string): string {
  return sha256Bytes(text).toString("hex");
}

function parseScopesJson(raw: string): ApiTokenScope[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: ApiTokenScope[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && VALID_SCOPE_SET.has(item)) {
        out.push(item as ApiTokenScope);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function sanitizeIp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 64);
}

interface RawApiTokenRow {
  tokenId: string;
  label: string;
  tokenPrefix: string;
  secretSha256: string;
  scopesJson: string;
  expiresAt: number | null;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
  revokedAt: number | null;
  createdAt: number;
}

function toView(row: RawApiTokenRow, nowMs: number): ApiTokenView {
  const revokedAt = row.revokedAt === null ? null : Number(row.revokedAt);
  const expiresAt = row.expiresAt === null ? null : Number(row.expiresAt);
  const active = revokedAt === null && (expiresAt === null || expiresAt > nowMs);
  return {
    tokenId: String(row.tokenId),
    label: String(row.label),
    tokenPrefix: String(row.tokenPrefix),
    scopes: parseScopesJson(String(row.scopesJson)),
    expiresAt,
    lastUsedAt: row.lastUsedAt === null ? null : Number(row.lastUsedAt),
    lastUsedIp: row.lastUsedIp === null ? null : String(row.lastUsedIp),
    revokedAt,
    createdAt: Number(row.createdAt),
    active,
  };
}

export function createApiTokenStore(deps: { sql: SqlExecutor; now: () => number }) {
  const { sql, now } = deps;

  return {
    create(input: CreateApiTokenInput, nowMs: number = now()): CreateApiTokenResult {
      if (typeof input.label !== "string") {
        throw new ApiTokenInputError("invalid_label");
      }
      const label = input.label.trim();
      if (!label || [...label].length > API_TOKEN_MAX_LABEL_CHARS) {
        throw new ApiTokenInputError("invalid_label");
      }
      if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
        throw new ApiTokenInputError("invalid_scopes");
      }
      const normalizedScopes: ApiTokenScope[] = [];
      const seen = new Set<string>();
      for (const rawScope of input.scopes) {
        if (typeof rawScope !== "string" || !VALID_SCOPE_SET.has(rawScope)) {
          throw new ApiTokenInputError("invalid_scopes");
        }
        if (!seen.has(rawScope)) {
          seen.add(rawScope);
          normalizedScopes.push(rawScope as ApiTokenScope);
        }
      }
      // Keep canonical scope ordering matching API_TOKEN_SCOPES.
      normalizedScopes.sort((a, b) => API_TOKEN_SCOPES.indexOf(a) - API_TOKEN_SCOPES.indexOf(b));

      let expiresAt: number | null;
      if (input.expiresInDays === undefined) {
        expiresAt = nowMs + DEFAULT_API_TOKEN_TTL_DAYS * 86_400_000;
      } else if (input.expiresInDays === null) {
        expiresAt = null;
      } else if (
        typeof input.expiresInDays === "number" &&
        Number.isInteger(input.expiresInDays) &&
        input.expiresInDays >= 1 &&
        input.expiresInDays <= MAX_API_TOKEN_TTL_DAYS
      ) {
        expiresAt = nowMs + input.expiresInDays * 86_400_000;
      } else {
        throw new ApiTokenInputError("invalid_expiry");
      }

      const tokenId = `tok_${ulid(nowMs)}`;
      const secretHex = randomBytes(32).toString("hex");
      const wireToken = `otk_${tokenId}.${secretHex}`;
      const tokenPrefix = `otk_${tokenId}`;
      const secretSha256 = sha256Hex(wireToken);

      sql`
        INSERT INTO sh_api_token (
          tokenId, label, tokenPrefix, secretSha256, scopesJson,
          expiresAt, lastUsedAt, lastUsedIp, revokedAt, createdAt
        )
        VALUES (
          ${tokenId}, ${label}, ${tokenPrefix}, ${secretSha256}, ${JSON.stringify(normalizedScopes)},
          ${expiresAt}, NULL, NULL, NULL, ${nowMs}
        )
      `;

      const record: ApiTokenView = {
        tokenId,
        label,
        tokenPrefix,
        scopes: normalizedScopes,
        expiresAt,
        lastUsedAt: null,
        lastUsedIp: null,
        revokedAt: null,
        createdAt: nowMs,
        active: true,
      };
      return { token: wireToken, record };
    },

    list(nowMs: number = now()): ApiTokenView[] {
      const rows = sql<RawApiTokenRow>`
        SELECT tokenId, label, tokenPrefix, secretSha256, scopesJson,
               expiresAt, lastUsedAt, lastUsedIp, revokedAt, createdAt
        FROM sh_api_token
        ORDER BY createdAt DESC, tokenId DESC
      `;
      return rows.map((row) => toView(row, nowMs));
    },

    get(tokenId: string, nowMs: number = now()): ApiTokenView | null {
      if (!API_TOKEN_ID_RE.test(tokenId)) return null;
      const row = sql<RawApiTokenRow>`
        SELECT tokenId, label, tokenPrefix, secretSha256, scopesJson,
               expiresAt, lastUsedAt, lastUsedIp, revokedAt, createdAt
        FROM sh_api_token
        WHERE tokenId = ${tokenId}
      `[0];
      return row ? toView(row, nowMs) : null;
    },

    revoke(
      tokenId: string,
      nowMs: number = now(),
    ): { found: boolean; revoked: boolean; alreadyRevoked: boolean; record: ApiTokenView | null } {
      if (!API_TOKEN_ID_RE.test(tokenId)) {
        return { found: false, revoked: false, alreadyRevoked: false, record: null };
      }
      const existing = sql<RawApiTokenRow>`
        SELECT tokenId, label, tokenPrefix, secretSha256, scopesJson,
               expiresAt, lastUsedAt, lastUsedIp, revokedAt, createdAt
        FROM sh_api_token
        WHERE tokenId = ${tokenId}
      `[0];
      if (!existing) {
        return { found: false, revoked: false, alreadyRevoked: false, record: null };
      }
      if (existing.revokedAt !== null) {
        return { found: true, revoked: true, alreadyRevoked: true, record: toView(existing, nowMs) };
      }
      sql`UPDATE sh_api_token SET revokedAt = ${nowMs} WHERE tokenId = ${tokenId} AND revokedAt IS NULL`;
      const updated = sql<RawApiTokenRow>`
        SELECT tokenId, label, tokenPrefix, secretSha256, scopesJson,
               expiresAt, lastUsedAt, lastUsedIp, revokedAt, createdAt
        FROM sh_api_token
        WHERE tokenId = ${tokenId}
      `[0]!;
      return { found: true, revoked: true, alreadyRevoked: false, record: toView(updated, nowMs) };
    },

    verify(wireToken: string, clientIp: string | null = null, nowMs: number = now()): VerifyApiTokenResult {
      if (!isWellFormedApiToken(wireToken)) {
        return { ok: false, reason: "invalid" };
      }
      const dotIdx = wireToken.indexOf(".");
      const tokenId = wireToken.slice("otk_".length, dotIdx);
      const row = sql<RawApiTokenRow>`
        SELECT tokenId, label, tokenPrefix, secretSha256, scopesJson,
               expiresAt, lastUsedAt, lastUsedIp, revokedAt, createdAt
        FROM sh_api_token
        WHERE tokenId = ${tokenId}
      `[0];

      const actualDigest = sha256Bytes(wireToken);
      const storedHex = row && /^[0-9a-f]{64}$/.test(row.secretSha256) ? row.secretSha256 : null;
      const expectedDigest = storedHex ? Buffer.from(storedHex, "hex") : DUMMY_SHA256_BYTES;
      const hashMatches =
        actualDigest.length === expectedDigest.length &&
        timingSafeEqual(actualDigest, expectedDigest) &&
        row !== undefined &&
        storedHex !== null;

      if (!hashMatches) {
        return { ok: false, reason: "invalid" };
      }
      if (row.revokedAt !== null) {
        return { ok: false, reason: "revoked" };
      }
      if (row.expiresAt !== null && Number(row.expiresAt) <= nowMs) {
        return { ok: false, reason: "expired" };
      }

      const lastUsedAt = row.lastUsedAt === null ? null : Number(row.lastUsedAt);
      if (lastUsedAt === null || nowMs - lastUsedAt >= API_TOKEN_LAST_USED_THROTTLE_MS) {
        sql`
          UPDATE sh_api_token
          SET lastUsedAt = ${nowMs}, lastUsedIp = ${sanitizeIp(clientIp)}
          WHERE tokenId = ${tokenId}
        `;
      }

      return {
        ok: true,
        tokenId: row.tokenId,
        label: row.label,
        scopes: new Set<ApiTokenScope>(parseScopesJson(String(row.scopesJson))),
      };
    },
  };
}

export type ApiTokenStore = ReturnType<typeof createApiTokenStore>;
