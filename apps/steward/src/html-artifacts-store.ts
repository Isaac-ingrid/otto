// ADR-0017 Decisions 1 & 2: HTML artifact upload staging (`sh_artifact_upload_staging`),
// quota-bounded raster asset storage (`sh_artifact_asset`), and report-reduction binding.
// Extracted from `profiles-artifacts.ts` to keep artifact storage modular and dual-runtime safe.
import { createHash } from "node:crypto";
import {
  ARTIFACT_ASSET_MAX_BYTES,
  ARTIFACT_DECISION_OPTIONS_MAX,
  ARTIFACT_DECISION_OPTIONS_MIN,
  ARTIFACT_HTML_MAX_BYTES,
  ARTIFACT_MAX_ASSETS,
  ARTIFACT_THREAD_ASSETS_MAX_BYTES,
  detectRasterImageMime,
  ulid,
  type ArtifactManifest,
  type ArtifactOmittedItem,
  type ArtifactRasterMime,
  type ArtifactUploadErrorCode,
  type ArtifactUploadMessage,
} from "@isaac2ingrid/protocol";
import type { SqlExecutor } from "./schema.ts";
import type { StoreArtifactInput, StoredArtifact } from "./profiles-artifacts.ts";

export interface ArtifactAssetMeta {
  timestampMs?:number;
  assetId: string;
  artifactId: string;
  threadId: string;
  relKey: string;
  mimeType: ArtifactRasterMime;
  caption: string | null;
  byteLength: number;
  sha256: string;
  createdAt: number;
}

export interface StoredArtifactAsset extends ArtifactAssetMeta {
  bytes: Uint8Array;
}

/** Per-worker staged upload row ceiling across distinct artifactIds (prevents staging flood DoS). */
const STAGE_MAX_ROWS_PER_WORKER = 16;
/** Global staged upload row ceiling across all workers. */
const STAGE_MAX_ROWS_GLOBAL = 128;
/** Global staged upload byte ceiling (16 MiB). */
const STAGE_MAX_BYTES_GLOBAL = 16 * 1024 * 1024;

type SqlBlobExecutor = (
  strings: TemplateStringsArray,
  ...values: (string | number | boolean | null | ArrayBuffer)[]
) => Record<string, unknown>[];

function sha256BytesHex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function decodeBase64Strict(b64: string): Uint8Array | null {
  try {
    const clean = b64.trim();
    if (clean.length === 0) return new Uint8Array(0);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 !== 0) return null;
    const buf = Buffer.from(clean, "base64");
    // Copy out of Node's shared 8 KiB Buffer pool so byteOffset === 0 across SQLite bindings.
    const out = new Uint8Array(buf.byteLength);
    out.set(buf);
    return out;
  } catch {
    return null;
  }
}

/** Returns an exact-length standalone ArrayBuffer safe for both workerd and Node SQLite bindings. */
export function toArrayBufferSlice(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function blobColumnToUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) {
    const out = new Uint8Array(raw.byteLength);
    out.set(raw);
    return out;
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw.slice(0));
  }
  if (ArrayBuffer.isView(raw)) {
    const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const out = new Uint8Array(view.byteLength);
    out.set(view);
    return out;
  }
  return new Uint8Array(0);
}

export function createHtmlArtifactsStore(deps: {
  sql: SqlExecutor;
  now: () => number;
  getArtifact: (artifactId: string) => StoredArtifact | null;
  storeArtifact: (input: StoreArtifactInput) => StoredArtifact;
  redactArtifactText: (raw: string) => string;
}) {
  const { sql, now, getArtifact, storeArtifact, redactArtifactText } = deps;
  const sqlBlob = sql as unknown as SqlBlobExecutor;

  function threadAssetBytes(threadId: string): number {
    return Number(
      sql<{ total: number }>`
        SELECT COALESCE(SUM(byteLength), 0) AS total
        FROM sh_artifact_asset
        WHERE threadId = ${threadId}
      `[0]?.total ?? 0,
    );
  }

  function checkStagingCeilings(
    workerId: string,
    artifactId: string,
    itemKey: string,
    incomingBytes: number,
  ): { ok: true } | { ok: false; code: ArtifactUploadErrorCode; message: string } {
    const existingSelf = sql<{ byteLength: number }>`
      SELECT byteLength FROM sh_artifact_upload_staging
      WHERE workerId = ${workerId} AND artifactId = ${artifactId} AND itemKey = ${itemKey}
    `[0];
    const workerStats = sql<{ cnt: number }>`
      SELECT COUNT(*) AS cnt FROM sh_artifact_upload_staging WHERE workerId = ${workerId}
    `[0]!;
    if (!existingSelf && Number(workerStats.cnt ?? 0) >= STAGE_MAX_ROWS_PER_WORKER) {
      return {
        ok: false,
        code: "over_count_limit",
        message: `Worker staging limit (${STAGE_MAX_ROWS_PER_WORKER} items) exceeded`,
      };
    }
    const globalStats = sql<{ cnt: number; total: number }>`
      SELECT COUNT(*) AS cnt, COALESCE(SUM(byteLength), 0) AS total
      FROM sh_artifact_upload_staging
    `[0]!;
    if (!existingSelf && Number(globalStats.cnt ?? 0) >= STAGE_MAX_ROWS_GLOBAL) {
      return {
        ok: false,
        code: "over_count_limit",
        message: `Global artifact staging row ceiling (${STAGE_MAX_ROWS_GLOBAL}) exceeded`,
      };
    }
    const prevSelfBytes = Number(existingSelf?.byteLength ?? 0);
    const projectedGlobalBytes = Number(globalStats.total ?? 0) - prevSelfBytes + incomingBytes;
    if (projectedGlobalBytes > STAGE_MAX_BYTES_GLOBAL) {
      return {
        ok: false,
        code: "over_thread_quota",
        message: `Global artifact staging byte ceiling (${STAGE_MAX_BYTES_GLOBAL}B) exceeded`,
      };
    }
    return { ok: true };
  }

  return {
    threadAssetBytes,

    getAsset(artifactId: string, relKey: string): StoredArtifactAsset | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_artifact_asset
        WHERE artifactId = ${artifactId} AND relKey = ${relKey}
      `[0];
      if (!row) return null;
      const bytes = blobColumnToUint8Array(row.contentBlob);
      return {
        assetId: String(row.assetId),
        artifactId: String(row.artifactId),
        threadId: String(row.threadId),
        relKey: String(row.relKey),
        mimeType: String(row.mimeType) as ArtifactRasterMime,
        caption: typeof row.caption === "string" ? row.caption : null,
        byteLength: Number(row.byteLength ?? bytes.byteLength),
        sha256: String(row.sha256 ?? ""),
        ...(typeof row.timestampMs==="number"?{timestampMs:row.timestampMs}:{}),
        bytes,
        createdAt: Number(row.createdAt ?? 0),
      };
    },

    listAssets(artifactId: string): ArtifactAssetMeta[] {
      return sql<Record<string, unknown>>`
        SELECT assetId, artifactId, threadId, relKey, mimeType, caption, byteLength, sha256, timestampMs, createdAt
        FROM sh_artifact_asset
        WHERE artifactId = ${artifactId}
        ORDER BY relKey ASC
      `.map((row) => ({
        assetId: String(row.assetId),
        artifactId: String(row.artifactId),
        threadId: String(row.threadId),
        relKey: String(row.relKey),
        mimeType: String(row.mimeType) as ArtifactRasterMime,
        caption: typeof row.caption === "string" ? row.caption : null,
        byteLength: Number(row.byteLength ?? 0),
        sha256: String(row.sha256 ?? ""),
        ...(typeof row.timestampMs==="number"?{timestampMs:row.timestampMs}:{}),
        createdAt: Number(row.createdAt ?? 0),
      }));
    },

    stageUpload(
      input: Omit<ArtifactUploadMessage, "t" | "id"> & { threadId: string },
    ):
      | { ok: true; storedBytes: number }
      | { ok: false; code: ArtifactUploadErrorCode; message: string } {
      const decoded = decodeBase64Strict(input.contentBase64);
      if (!decoded || decoded.byteLength !== input.byteLength) {
        return { ok: false, code: "bad_request", message: "contentBase64 length does not match byteLength" };
      }
      const actualSha = sha256BytesHex(decoded);
      if (actualSha !== input.sha256.toLowerCase()) {
        return { ok: false, code: "sha256_mismatch", message: "content sha256 mismatch" };
      }

      if (input.itemKind === "html") {
        if (decoded.byteLength > ARTIFACT_HTML_MAX_BYTES) {
          return {
            ok: false,
            code: "too_large",
            message: `HTML (${decoded.byteLength}B) exceeds ${ARTIFACT_HTML_MAX_BYTES}B`,
          };
        }
        const htmlText = new TextDecoder("utf-8", { fatal: false }).decode(decoded);
        const safeHtml = redactArtifactText(htmlText);
        const safeBytes = new TextEncoder().encode(safeHtml);
        if (safeBytes.byteLength > ARTIFACT_HTML_MAX_BYTES) {
          return {
            ok: false,
            code: "too_large",
            message: `Redacted HTML (${safeBytes.byteLength}B) exceeds ${ARTIFACT_HTML_MAX_BYTES}B`,
          };
        }
        const ceiling = checkStagingCeilings(input.workerId, input.artifactId, "html", safeBytes.byteLength);
        if (!ceiling.ok) return ceiling;
        const safeSha = sha256BytesHex(safeBytes);
        const ts = now();
        sqlBlob`
          INSERT INTO sh_artifact_upload_staging (
            workerId, artifactId, itemKey, itemKind, relKey, mimeType, caption,
            byteLength, sha256, contentBlob, createdAt
          )
          VALUES (
            ${input.workerId}, ${input.artifactId}, 'html', 'html', NULL, 'text/html', NULL,
            ${safeBytes.byteLength}, ${safeSha}, ${toArrayBufferSlice(safeBytes)}, ${ts}
          )
          ON CONFLICT (workerId, artifactId, itemKey) DO UPDATE SET
            byteLength = excluded.byteLength,
            sha256 = excluded.sha256,
            contentBlob = excluded.contentBlob,
            createdAt = excluded.createdAt
        `;
        return { ok: true, storedBytes: safeBytes.byteLength };
      }

      if (!input.relKey) {
        return { ok: false, code: "bad_request", message: "asset upload missing relKey" };
      }
      if (decoded.byteLength > ARTIFACT_ASSET_MAX_BYTES) {
        return {
          ok: false,
          code: "too_large",
          message: `Asset '${input.relKey}' (${decoded.byteLength}B) exceeds ${ARTIFACT_ASSET_MAX_BYTES}B`,
        };
      }
      const detectedMime = detectRasterImageMime(decoded);
      if (!detectedMime || detectedMime !== input.mimeType) {
        return {
          ok: false,
          code: "invalid_magic",
          message: `Asset '${input.relKey}' failed raster image magic-byte check`,
        };
      }

      const itemKey = `asset:${input.relKey}`;
      const existingStaged = sql<{ itemKey: string; byteLength: number }>`
        SELECT itemKey, byteLength FROM sh_artifact_upload_staging
        WHERE workerId = ${input.workerId} AND artifactId = ${input.artifactId} AND itemKind = 'asset'
      `;
      const prevRow = existingStaged.find((r) => r.itemKey === itemKey);
      if (!prevRow && existingStaged.length >= ARTIFACT_MAX_ASSETS) {
        return {
          ok: false,
          code: "over_count_limit",
          message: `Artifact already has ${ARTIFACT_MAX_ASSETS} staged assets`,
        };
      }
      const stagedOtherBytes = existingStaged
        .filter((r) => r.itemKey !== itemKey)
        .reduce((sum, r) => sum + Number(r.byteLength ?? 0), 0);
      const committedThreadBytes = threadAssetBytes(input.threadId);
      if (committedThreadBytes + stagedOtherBytes + decoded.byteLength > ARTIFACT_THREAD_ASSETS_MAX_BYTES) {
        return {
          ok: false,
          code: "over_thread_quota",
          message: `Thread raster asset quota (${ARTIFACT_THREAD_ASSETS_MAX_BYTES}B) exceeded`,
        };
      }
      const ceiling = checkStagingCeilings(input.workerId, input.artifactId, itemKey, decoded.byteLength);
      if (!ceiling.ok) return ceiling;

      const safeCaption = input.caption ? redactArtifactText(input.caption.trim()).slice(0, 240) : null;
      const ts = now();
      sqlBlob`
        INSERT INTO sh_artifact_upload_staging (
          workerId, artifactId, itemKey, itemKind, relKey, mimeType, caption,
          byteLength, sha256, contentBlob, createdAt
        )
        VALUES (
          ${input.workerId}, ${input.artifactId}, ${itemKey}, 'asset', ${input.relKey}, ${detectedMime}, ${safeCaption},
          ${decoded.byteLength}, ${actualSha}, ${toArrayBufferSlice(decoded)}, ${ts}
        )
        ON CONFLICT (workerId, artifactId, itemKey) DO UPDATE SET
          mimeType = excluded.mimeType,
          caption = excluded.caption,
          byteLength = excluded.byteLength,
          sha256 = excluded.sha256,
          contentBlob = excluded.contentBlob,
          createdAt = excluded.createdAt
      `;
      return { ok: true, storedBytes: decoded.byteLength };
    },

    bindStagedReportArtifact(args: {
      workerId: string;
      threadId: string;
      status: "done" | "blocked" | "needs_decision";
      summary: string;
      headSha?: string | null;
      manifest: ArtifactManifest;
    }): {
      artifact: StoredArtifact | null;
      manifest: ArtifactManifest;
      rejected: boolean;
    } {
      const { workerId, threadId, status, manifest } = args;
      const existing = getArtifact(manifest.artifactId);
      if (existing) {
        sql`
          DELETE FROM sh_artifact_upload_staging
          WHERE workerId = ${workerId} AND artifactId = ${manifest.artifactId}
        `;
        // Prevent cross-thread / cross-worker artifactId collision hijack.
        if (existing.threadId !== threadId || existing.workerId !== workerId) {
          return {
            artifact: null,
            manifest: {
              ...manifest,
              sha256: null,
              relKeys: [],
              captions: {},
              rejectedReason: "artifact_id_conflict",
            },
            rejected: true,
          };
        }
        const storedMeta = existing.metadata as ArtifactManifest | undefined;
        return {
          artifact: existing,
          manifest: storedMeta?.artifactId === manifest.artifactId ? storedMeta : manifest,
          rejected: false,
        };
      }

      if (manifest.kind === "html_decision") {
        const opts = manifest.decisionOptions;
        const validOpts =
          Array.isArray(opts) &&
          opts.length >= ARTIFACT_DECISION_OPTIONS_MIN &&
          opts.length <= ARTIFACT_DECISION_OPTIONS_MAX &&
          new Set(opts.map((o) => o.id)).size === opts.length;
        if (status !== "needs_decision" || !validOpts) {
          sql`
            DELETE FROM sh_artifact_upload_staging
            WHERE workerId = ${workerId} AND artifactId = ${manifest.artifactId}
          `;
          const rejectedReason =
            status !== "needs_decision"
              ? "html_decision requires report status 'needs_decision'"
              : "html_decision requires 2..6 unique decisionOptions";
          return {
            artifact: null,
            manifest: {
              ...manifest,
              sha256: null,
              relKeys: [],
              captions: {},
              rejectedReason,
            },
            rejected: true,
          };
        }
      }

      if (manifest.rejectedReason) {
        sql`
          DELETE FROM sh_artifact_upload_staging
          WHERE workerId = ${workerId} AND artifactId = ${manifest.artifactId}
        `;
        return {
          artifact: null,
          manifest: { ...manifest, sha256: null, relKeys: [], captions: {} },
          rejected: true,
        };
      }

      const stagedRows = sql<Record<string, unknown>>`
        SELECT * FROM sh_artifact_upload_staging
        WHERE workerId = ${workerId} AND artifactId = ${manifest.artifactId}
      `;
      const htmlRow = stagedRows.find((r) => r.itemKind === "html");
      const stagedAssetsByKey = new Map<string, Record<string, unknown>>();
      for (const row of stagedRows) {
        if (row.itemKind === "asset" && typeof row.relKey === "string") {
          stagedAssetsByKey.set(row.relKey, row);
        }
      }

      const missing: string[] = [...(manifest.missing ?? [])];
      if (!htmlRow || !manifest.sha256) {
        if (manifest.sha256) {
          if (!missing.includes("html")) missing.push("html");
          for (const rk of manifest.relKeys) {
            if (!stagedAssetsByKey.has(rk) && !missing.includes(rk)) missing.push(rk);
          }
        }
        sql`
          DELETE FROM sh_artifact_upload_staging
          WHERE workerId = ${workerId} AND artifactId = ${manifest.artifactId}
        `;
        return {
          artifact: null,
          manifest: {
            ...manifest,
            sha256: null,
            relKeys: [],
            captions: {},
            ...(missing.length > 0 ? { missing } : {}),
          },
          rejected: false,
        };
      }

      const htmlBytes = blobColumnToUint8Array(htmlRow.contentBlob);
      const htmlText = redactArtifactText(new TextDecoder("utf-8", { fatal: false }).decode(htmlBytes));
      const safeHtmlBytes = new TextEncoder().encode(htmlText);
      if (safeHtmlBytes.byteLength > ARTIFACT_HTML_MAX_BYTES) {
        sql`
          DELETE FROM sh_artifact_upload_staging
          WHERE workerId = ${workerId} AND artifactId = ${manifest.artifactId}
        `;
        return {
          artifact: null,
          manifest: {
            ...manifest,
            sha256: null,
            relKeys: [],
            captions: {},
            omitted: [
              ...manifest.omitted,
              { path: "<html_report>", reason: "too_large", byteLength: safeHtmlBytes.byteLength },
            ],
          },
          rejected: false,
        };
      }

      const safeHtmlSha256 = sha256BytesHex(safeHtmlBytes);
      const boundRelKeys: string[] = [];
      const seenRelKeys = new Set<string>();
      const boundCaptions: Record<string, string> = {};
      const omitted: ArtifactOmittedItem[] = [...manifest.omitted];
      let runningThreadBytes = threadAssetBytes(threadId);
      const ts = now();

      for (const relKey of manifest.relKeys) {
        if (seenRelKeys.has(relKey)) continue;
        seenRelKeys.add(relKey);
        if (boundRelKeys.length >= ARTIFACT_MAX_ASSETS) {
          omitted.push({ path: relKey, reason: "over_count_limit" });
          continue;
        }
        const assetRow = stagedAssetsByKey.get(relKey);
        if (!assetRow) {
          if (!missing.includes(relKey)) missing.push(relKey);
          continue;
        }
        const bytes = blobColumnToUint8Array(assetRow.contentBlob);
        const detectedMime = detectRasterImageMime(bytes);
        if (!detectedMime) {
          omitted.push({ path: relKey, reason: "invalid_magic", byteLength: bytes.byteLength });
          continue;
        }
        if (bytes.byteLength > ARTIFACT_ASSET_MAX_BYTES) {
          omitted.push({ path: relKey, reason: "too_large", byteLength: bytes.byteLength });
          continue;
        }
        if (runningThreadBytes + bytes.byteLength > ARTIFACT_THREAD_ASSETS_MAX_BYTES) {
          omitted.push({ path: relKey, reason: "over_thread_quota", byteLength: bytes.byteLength });
          continue;
        }
        runningThreadBytes += bytes.byteLength;
        const rawCaption =
          manifest.captions?.[relKey] ??
          (typeof assetRow.caption === "string" ? assetRow.caption : undefined);
        const cleanCaption = rawCaption ? redactArtifactText(rawCaption.trim()).slice(0, 240) : null;
        const assetSha = sha256BytesHex(bytes);
        sqlBlob`
          INSERT OR IGNORE INTO sh_artifact_asset (
            assetId, artifactId, threadId, relKey, mimeType, caption,
            byteLength, sha256, contentBlob, createdAt
          )
          VALUES (
            ${`ast_${ulid()}`}, ${manifest.artifactId}, ${threadId}, ${relKey}, ${detectedMime}, ${cleanCaption},
            ${bytes.byteLength}, ${assetSha}, ${toArrayBufferSlice(bytes)}, ${ts}
          )
        `;
        const timestamp=manifest.keyframes?.[relKey];
        if(timestamp!==undefined) sql`UPDATE sh_artifact_asset SET timestampMs=${timestamp}
          WHERE artifactId=${manifest.artifactId} AND relKey=${relKey} AND threadId=${threadId} AND sha256=${assetSha}`;
        boundRelKeys.push(relKey);
        if (cleanCaption) boundCaptions[relKey] = cleanCaption;
      }

      const finalManifest: ArtifactManifest = {
        ...manifest,
        sha256: safeHtmlSha256,
        byteLength: safeHtmlBytes.byteLength,
        relKeys: boundRelKeys,
        captions: boundCaptions,
        omitted,
        ...(missing.length > 0 ? { missing } : {}),
      };

      const video=manifest.video;
      if(video) {
        const staged=sql`SELECT 1 FROM sh_artifact_media WHERE mediaId=${video.mediaId} AND state='staged'
          AND expiresAt>${ts} AND artifactId=${manifest.artifactId} AND workerId=${workerId} AND threadId=${threadId}
          AND sha256=${video.sha256} AND mimeType=${video.mimeType} AND durationMs=${video.durationMs} AND byteLength=${video.byteLength}`;
        if(staged.length) sql`UPDATE sh_artifact_media SET state='bound',expiresAt=${ts+7*86400000} WHERE mediaId=${video.mediaId}`;
        else {
          delete finalManifest.video;
          if(omitted.length<32) omitted.push({path:"<video>",reason:"upload_failed",detail:"media unavailable"});
        }
      }
      const stored = storeArtifact({
        artifactId: manifest.artifactId,
        threadId,
        workerId,
        kind: manifest.kind,
        headSha: args.headSha ?? null,
        summary: args.summary.trim() || manifest.kind,
        metadata: finalManifest as unknown as Record<string, unknown>,
        content: htmlText,
      });

      sql`
        DELETE FROM sh_artifact_upload_staging
        WHERE workerId = ${workerId} AND artifactId = ${manifest.artifactId}
      `;

      return {
        artifact: stored,
        manifest: finalManifest,
        rejected: false,
      };
    },
  };
}
