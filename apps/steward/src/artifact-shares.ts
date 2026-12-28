// ADR-0019 Decisions 1, 3 & 4: Ledger-backed expiring, revocable, frozen-snapshot artifact shares
// (`sh_artifact_share`) and single-row `autoShare` policy (`sh_auto_share_policy`).
import { createHash, timingSafeEqual } from "node:crypto";
import { ulid } from "@isaac2ingrid/protocol";
import type { SqlExecutor } from "./schema.ts";
import {
  AUTO_SHARE_MAX_ACTIVE,
  DEFAULT_AUTO_SHARE_POLICY,
  unsafeFrozenContent,
  isShareableArtifactKind,
  isShareTtlKey,
  isWellFormedShareToken,
  sha256ShareTokenHex,
  type AutoSharePolicy,
  type AutoSharePolicyUpdateInput,
  type AutoShareTarget,
  type FrozenArtifactShareSnapshot,
  type ShareableArtifactKind,
} from "./artifact-share-scan.ts";
import { clampUtf16Prefix } from "./profiles-artifacts.ts";

const VIEW_UPDATE_THROTTLE_MS = 60_000;
const DUMMY_SHA256_BYTES = Buffer.alloc(32, 0x5a);

export type ArtifactShareOrigin = "owner" | "auto";

export interface ArtifactShareRow {
  shareId: string;
  artifactId: string;
  threadId: string;
  tokenSha256: string;
  tokenEnc: string;
  titleOverride: string | null;
  frozenSnapshotJson: string;
  includeAssets: boolean;
  origin: ArtifactShareOrigin;
  expiresAt: number;
  viewCount: number;
  lastViewedAt: number | null;
  revokedAt: number | null;
  createdAt: number;
}

export interface ActiveArtifactShareLookup {
  row: ArtifactShareRow;
  snapshot: FrozenArtifactShareSnapshot;
}

export class ArtifactShareCapError extends Error {
  readonly code = "auto_share_cap_reached";
  constructor() {
    super(`Active automatic artifact share cap (${AUTO_SHARE_MAX_ACTIVE}) reached`);
    this.name = "ArtifactShareCapError";
  }
}

function toShareRow(raw: Record<string, unknown>): ArtifactShareRow {
  return {
    shareId: String(raw.shareId),
    artifactId: String(raw.artifactId),
    threadId: String(raw.threadId),
    tokenSha256: String(raw.tokenSha256),
    tokenEnc: String(raw.tokenEnc),
    titleOverride: raw.titleOverride === null || raw.titleOverride === undefined ? null : String(raw.titleOverride),
    frozenSnapshotJson: String(raw.frozenSnapshotJson),
    includeAssets: Number(raw.includeAssets ?? 1) !== 0,
    origin: raw.origin === "auto" ? "auto" : "owner",
    expiresAt: Number(raw.expiresAt),
    viewCount: Number(raw.viewCount ?? 0),
    lastViewedAt: raw.lastViewedAt === null || raw.lastViewedAt === undefined ? null : Number(raw.lastViewedAt),
    revokedAt: raw.revokedAt === null || raw.revokedAt === undefined ? null : Number(raw.revokedAt),
    createdAt: Number(raw.createdAt),
  };
}

export function parseSnapshot(rawJson: string): FrozenArtifactShareSnapshot | null {
  try {
    const parsed = JSON.parse(rawJson) as Partial<FrozenArtifactShareSnapshot>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      typeof parsed.artifactId !== "string" ||
      !isShareableArtifactKind(parsed.kind) ||
      typeof parsed.content !== "string" || unsafeFrozenContent(parsed.content)
    ) {
      return null;
    }
    return {
      version: 1,
      artifactId: parsed.artifactId,
      kind: parsed.kind,
      title: typeof parsed.title === "string" ? parsed.title : parsed.kind,
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      content: parsed.content,
      baseSha: typeof parsed.baseSha === "string" ? parsed.baseSha : null,
      headSha: typeof parsed.headSha === "string" ? parsed.headSha : null,
      files: Array.isArray(parsed.files) ? parsed.files : [],
      assets: Array.isArray(parsed.assets) ? parsed.assets : [],
      artifactCreatedAt: typeof parsed.artifactCreatedAt === "number" ? parsed.artifactCreatedAt : 0,
      frozenAt: typeof parsed.frozenAt === "number" ? parsed.frozenAt : 0,
      redactedHighRisk: parsed.redactedHighRisk === true,
    };
  } catch {
    return null;
  }
}

function sha256Bytes(raw: string): Buffer {
  return createHash("sha256").update(raw, "utf8").digest();
}

export function createArtifactShareStore(deps: {
  sql: SqlExecutor;
  tx: <T>(fn: () => T) => T;
  now: () => number;
}) {
  const { sql, tx, now } = deps;

  const countActiveAuto = (nowMs = now()): number =>
    Number(
      sql<{ n: number }>`
        SELECT COUNT(*) AS n
        FROM sh_artifact_share
        WHERE origin = 'auto' AND revokedAt IS NULL AND expiresAt > ${nowMs}
      `[0]?.n ?? 0,
    );

  const getAutoSharePolicy = (): AutoSharePolicy => {
    const row = sql<Record<string, unknown>>`SELECT * FROM sh_auto_share_policy WHERE id = 1`[0];
    if (!row) {
      return {
        ...DEFAULT_AUTO_SHARE_POLICY,
        kinds: [...DEFAULT_AUTO_SHARE_POLICY.kinds],
        targets: [...DEFAULT_AUTO_SHARE_POLICY.targets],
      };
    }
    let kinds: ShareableArtifactKind[] = [...DEFAULT_AUTO_SHARE_POLICY.kinds];
    try {
      const parsed = JSON.parse(String(row.kindsJson ?? "[]")) as unknown;
      if (Array.isArray(parsed)) {
        const clean = parsed.filter((k): k is ShareableArtifactKind => isShareableArtifactKind(k));
        if (clean.length > 0) kinds = clean;
      }
    } catch {
      // keep defaults
    }
    let targets: AutoShareTarget[] = [...DEFAULT_AUTO_SHARE_POLICY.targets];
    try {
      const parsed = JSON.parse(String(row.targetsJson ?? "[]")) as unknown;
      if (Array.isArray(parsed)) {
        const clean = parsed.filter(
          (t): t is AutoShareTarget => t === "pr_comment" || t === "outbound_webhook",
        );
        if (clean.length > 0) targets = clean;
      }
    } catch {
      // keep defaults
    }
    const ttl = isShareTtlKey(row.ttl) ? row.ttl : DEFAULT_AUTO_SHARE_POLICY.ttl;
    return {
      enabled: Number(row.enabled ?? 0) === 1,
      kinds,
      ttl,
      targets,
      updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 0,
    };
  };

  return {
    copy(shareId:string,relKey:string) {
      return sql<{data:string}>`SELECT data FROM sh_artifact_share_copy WHERE shareId=${shareId} AND relKey=${relKey}`[0]?.data;
    },
    create(input: {
      copies?: {relKey:string;data:string}[];
      artifactId: string;
      threadId: string;
      rawToken: string;
      tokenEnc: string;
      titleOverride?: string | null;
      snapshot: FrozenArtifactShareSnapshot;
      includeAssets: boolean;
      origin: ArtifactShareOrigin;
      expiresAt: number;
      nowMs?: number;
    }): ArtifactShareRow {
      return tx(() => {
        const tsNow = input.nowMs ?? now();
        if (input.origin === "auto" && countActiveAuto(tsNow) >= AUTO_SHARE_MAX_ACTIVE) {
          throw new ArtifactShareCapError();
        }
        const frozen = JSON.stringify(input.snapshot);
        if (!parseSnapshot(frozen)) throw new Error("invalid_frozen_snapshot");
        const shareId = `shr_${ulid()}`;
        const tokenSha256 = sha256ShareTokenHex(input.rawToken);
        const titleOverride =
          typeof input.titleOverride === "string" && input.titleOverride.trim()
            ? clampUtf16Prefix(input.titleOverride.trim(), 120)
            : null;
        sql`
          INSERT INTO sh_artifact_share (
            shareId, artifactId, threadId, tokenSha256, tokenEnc, titleOverride,
            frozenSnapshotJson, includeAssets, origin, expiresAt, viewCount, lastViewedAt, revokedAt, createdAt
          )
          VALUES (
            ${shareId},
            ${input.artifactId},
            ${input.threadId},
            ${tokenSha256},
            ${input.tokenEnc},
            ${titleOverride},
            ${frozen},
            ${input.includeAssets ? 1 : 0},
            ${input.origin},
            ${Math.trunc(input.expiresAt)},
            0,
            NULL,
            NULL,
            ${tsNow}
          )
        `;
        for (const c of input.copies ?? []) {
          sql`INSERT INTO sh_artifact_share_copy(shareId,relKey,data) VALUES (${shareId},${c.relKey},${c.data})`;
        }
        return toShareRow(
          sql<Record<string, unknown>>`SELECT * FROM sh_artifact_share WHERE shareId = ${shareId}`[0]!,
        );
      });
    },

    getById(shareId: string): ArtifactShareRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_artifact_share WHERE shareId = ${shareId}`[0];
      return row ? toShareRow(row) : null;
    },

    updateTokenEnc(shareId: string, tokenEnc: string): void {
      sql`UPDATE sh_artifact_share SET tokenEnc = ${tokenEnc} WHERE shareId = ${shareId}`;
    },

    /** Constant-time lookup for public `/s/:token` reads. Never distinguishes unknown/revoked/expired. */
    findActiveByToken(rawToken: string, nowMs = now()): ActiveArtifactShareLookup | null {
      if (!isWellFormedShareToken(rawToken)) {
        timingSafeEqual(DUMMY_SHA256_BYTES, DUMMY_SHA256_BYTES);
        return null;
      }
      const actualDigest = sha256Bytes(rawToken);
      const tokenHash = actualDigest.toString("hex");
      const raw = sql<Record<string, unknown>>`
        SELECT * FROM sh_artifact_share WHERE tokenSha256 = ${tokenHash} LIMIT 1
      `[0];
      const expectedDigest =
        raw && typeof raw.tokenSha256 === "string" && /^[0-9a-f]{64}$/.test(raw.tokenSha256)
          ? Buffer.from(raw.tokenSha256, "hex")
          : DUMMY_SHA256_BYTES;
      const hashMatches = timingSafeEqual(actualDigest, expectedDigest);
      if (!raw || !hashMatches) return null;
      const row = toShareRow(raw);
      if (row.revokedAt !== null || row.expiresAt <= nowMs) return null;
      const snapshot = parseSnapshot(row.frozenSnapshotJson);
      if (!snapshot) return null;
      return { row, snapshot };
    },

    /** ADR-0019 Decision 3: updates `viewCount` / `lastViewedAt` at most once per minute per share.
     *  Short-circuits before SQL `UPDATE` inside the throttle window so `watchedSql` does not
     *  broadcast redundant `workspace_changed` notifications on throttled reads. */
    recordViewThrottled(shareId: string, nowMs = now(), knownLastViewedAt?: number | null): boolean {
      const cutoff = nowMs - VIEW_UPDATE_THROTTLE_MS;
      if (knownLastViewedAt !== undefined) {
        if (knownLastViewedAt !== null && knownLastViewedAt > cutoff) return false;
      } else {
        const current = sql<{ lastViewedAt: number | null; revokedAt: number | null; expiresAt: number }>`
          SELECT lastViewedAt, revokedAt, expiresAt FROM sh_artifact_share WHERE shareId = ${shareId} LIMIT 1
        `[0];
        if (!current || current.revokedAt !== null || current.expiresAt <= nowMs) return false;
        if (current.lastViewedAt !== null && current.lastViewedAt > cutoff) return false;
      }
      sql`
        UPDATE sh_artifact_share
        SET viewCount = viewCount + 1, lastViewedAt = ${nowMs}
        WHERE shareId = ${shareId}
          AND revokedAt IS NULL
          AND expiresAt > ${nowMs}
          AND (lastViewedAt IS NULL OR lastViewedAt <= ${cutoff})
      `;
      return sql<{ n: number }>`SELECT changes() AS n`[0]!.n > 0;
    },

    list(opts?: { artifactId?: string; threadId?: string; limit?: number; nowMs?: number }): ArtifactShareRow[] {
      const limit = Math.max(1, Math.min(200, Math.trunc(opts?.limit ?? 100)));
      const artifactId = opts?.artifactId ?? null;
      const threadId = opts?.threadId ?? null;
      const nowMs = opts?.nowMs ?? now();
      // Review S14: sort active shares BEFORE revoked/expired rows in SQL so >100 historical rows
      // inside the 14-day retention window never hide active 30d links from revocation UI.
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_artifact_share
        WHERE (${artifactId} IS NULL OR artifactId = ${artifactId})
          AND (${threadId} IS NULL OR threadId = ${threadId})
        ORDER BY CASE WHEN revokedAt IS NULL AND expiresAt > ${nowMs} THEN 0 ELSE 1 END ASC,
                 createdAt DESC, shareId DESC
        LIMIT ${limit}
      `.map(toShareRow);
    },

    countActiveAuto,

    findActiveAutoForArtifact(artifactId: string, nowMs = now()): ArtifactShareRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_artifact_share
        WHERE artifactId = ${artifactId}
          AND origin = 'auto'
          AND revokedAt IS NULL
          AND expiresAt > ${nowMs}
        ORDER BY createdAt DESC
        LIMIT 1
      `[0];
      return row ? toShareRow(row) : null;
    },

    revoke(shareId: string, nowMs = now()): { found: boolean; revoked: boolean; alreadyRevoked: boolean; row: ArtifactShareRow | null } {
      return tx(() => {
        const existing = sql<Record<string, unknown>>`SELECT * FROM sh_artifact_share WHERE shareId = ${shareId}`[0];
        if (!existing) return { found: false, revoked: false, alreadyRevoked: false, row: null };
        const parsed = toShareRow(existing);
        if (parsed.revokedAt !== null) {
          return { found: true, revoked: false, alreadyRevoked: true, row: parsed };
        }
        sql`UPDATE sh_artifact_share SET revokedAt = ${nowMs} WHERE shareId = ${shareId} AND revokedAt IS NULL`;
        const updated = toShareRow(
          sql<Record<string, unknown>>`SELECT * FROM sh_artifact_share WHERE shareId = ${shareId}`[0]!,
        );
        return { found: true, revoked: true, alreadyRevoked: false, row: updated };
      });
    },

    getAutoSharePolicy,

    saveAutoSharePolicy(input: AutoSharePolicyUpdateInput, nowMs = now()): AutoSharePolicy {
      return tx(() => {
        const prev = getAutoSharePolicy();
        const normalizedKinds = input.kinds
          ? [...new Set(input.kinds.filter((k): k is ShareableArtifactKind => isShareableArtifactKind(k)))]
          : prev.kinds;
        const normalizedTargets = input.targets
          ? [
              ...new Set(
                input.targets.filter(
                  (t): t is AutoShareTarget => t === "pr_comment" || t === "outbound_webhook",
                ),
              ),
            ]
          : prev.targets;
        const next: AutoSharePolicy = {
          enabled: typeof input.enabled === "boolean" ? input.enabled : prev.enabled,
          kinds: normalizedKinds.length > 0 ? normalizedKinds : [...prev.kinds],
          ttl: isShareTtlKey(input.ttl) ? input.ttl : prev.ttl,
          targets: normalizedTargets.length > 0 ? normalizedTargets : [...prev.targets],
          updatedAt: nowMs,
        };
        sql`
          INSERT INTO sh_auto_share_policy (id, enabled, kindsJson, ttl, targetsJson, updatedAt)
          VALUES (
            1,
            ${next.enabled ? 1 : 0},
            ${JSON.stringify(next.kinds)},
            ${next.ttl},
            ${JSON.stringify(next.targets)},
            ${next.updatedAt}
          )
          ON CONFLICT(id) DO UPDATE SET
            enabled = excluded.enabled,
            kindsJson = excluded.kindsJson,
            ttl = excluded.ttl,
            targetsJson = excluded.targetsJson,
            updatedAt = excluded.updatedAt
        `;
        return getAutoSharePolicy();
      });
    },
  };
}

export type ArtifactShareStore = ReturnType<typeof createArtifactShareStore>;
