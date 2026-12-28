// ADR-0017: Sandboxed HTML Artifacts (`html_report`, `html_decision`), Visual Evidence Assets,
// separate `artifact_upload` -> `artifact_upload_ack` wire channel, and `artifactManifest` contract.
import { z } from "zod";
import { ARTIFACT_HTML_MAX_BYTES, SHA256_HEX_RE } from "./orchestration.ts";

export { ARTIFACT_HTML_MAX_BYTES };

export const ARTIFACT_HTML_KINDS = ["html_report", "html_decision"] as const;
export type ArtifactHtmlKind = (typeof ARTIFACT_HTML_KINDS)[number];
export const ArtifactHtmlKindSchema = z.enum(ARTIFACT_HTML_KINDS);

export const ARTIFACT_RASTER_MIMES = ["image/png", "image/webp", "image/jpeg"] as const;
export type ArtifactRasterMime = (typeof ARTIFACT_RASTER_MIMES)[number];
export const ArtifactRasterMimeSchema = z.enum(ARTIFACT_RASTER_MIMES);

/** Maximum byte size of a single raster screenshot asset (256 KiB). */
export const ARTIFACT_ASSET_MAX_BYTES = 262_144;
/** Maximum number of raster screenshot assets attached to a single HTML artifact. */
export const ARTIFACT_MAX_ASSETS = 6;
/** Maximum cumulative raster asset bytes stored per Thread (4 MiB). */
export const ARTIFACT_THREAD_ASSETS_MAX_BYTES = 4 * 1024 * 1024;

export const ARTIFACT_DECISION_OPTIONS_MIN = 2;
export const ARTIFACT_DECISION_OPTIONS_MAX = 6;
/** Maximum UTF-8 byte length of iframe-posted annotation notes attached to a card answer draft (2 KiB). */
export const ARTIFACT_ANNOTATIONS_MAX_BYTES = 2_048;

/** Signed `/artifact-frame` and `/artifact-asset` URL lifetime ceiling (15 minutes). */
export const ARTIFACT_FRAME_URL_MAX_TTL_MS = 15 * 60_000;
/** Unbound upload staging row retention window (24 hours). */
export const ARTIFACT_STAGING_TTL_MS = 24 * 60 * 60_000;
/** Archived Thread raster asset retention window (7 days). */
export const ARTIFACT_ARCHIVED_ASSET_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Connector -> Steward single-item upload RPC timeout. */
export const ARTIFACT_UPLOAD_TIMEOUT_MS = 30_000;

export const ARTIFACT_ID_RE = /^art_[A-Za-z0-9_-]{4,80}$/;
export const ARTIFACT_REL_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}\.(?:png|webp|jpg)$/;
export const ARTIFACT_OPTION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;

/**
 * Verifies raster image magic bytes (`image/png`, `image/webp`, `image/jpeg`).
 * Rejects standalone SVG, HTML, XML, GIF, and truncated buffers on both Connector and Steward.
 */
export function detectRasterImageMime(bytes: Uint8Array): ArtifactRasterMime | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function rasterExtensionForMime(mime: ArtifactRasterMime): "png" | "webp" | "jpg" {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "jpg";
}

export const ArtifactDecisionOptionSchema = z.strictObject({
  id: z.string().trim().regex(ARTIFACT_OPTION_ID_RE),
  label: z.string().trim().min(1).max(120),
  summary: z.string().trim().max(400).optional(),
});
export type ArtifactDecisionOption = z.infer<typeof ArtifactDecisionOptionSchema>;

export const ReportScreenshotInputSchema = z.strictObject({
  path: z.string().trim().min(1).max(512),
  caption: z.string().trim().max(240).optional(),
});
export type ReportScreenshotInput = z.infer<typeof ReportScreenshotInputSchema>;

export const ArtifactOmittedReasonSchema = z.enum([
  "invalid_path",
  "outside_worktree",
  "not_found",
  "too_large",
  "invalid_magic",
  "over_count_limit",
  "over_thread_quota",
  "invalid_decision_options",
  "upload_failed",
]);
export type ArtifactOmittedReason = z.infer<typeof ArtifactOmittedReasonSchema>;

export const ArtifactOmittedItemSchema = z.strictObject({
  path: z.string().min(1).max(512),
  reason: ArtifactOmittedReasonSchema,
  byteLength: z.number().int().nonnegative().optional(),
  detail: z.string().max(200).optional(),
});
export type ArtifactOmittedItem = z.infer<typeof ArtifactOmittedItemSchema>;

export const ReportVideoSchema=z.strictObject({
  path:z.string().trim().min(1).max(512),durationMs:z.number().int().positive().max(15000),
  mimeType:z.enum(["video/mp4","video/webm"]).optional()
});
export const ReportKeyframeSchema=ReportScreenshotInputSchema.extend({timestampMs:z.number().int().min(0).max(15000)});
export const MediaReceiptSchema=z.strictObject({
  mediaId:z.string().uuid(),sha256:z.string().regex(SHA256_HEX_RE),durationMs:z.number().int().positive().max(15000),
  mimeType:z.enum(["video/mp4","video/webm"]),byteLength:z.number().int().positive().max(8388608)
});
export type MediaReceipt=z.infer<typeof MediaReceiptSchema>;
export const ArtifactManifestSchema = z.strictObject({
  video:MediaReceiptSchema.optional(),
  keyframes:z.record(z.string().regex(ARTIFACT_REL_KEY_RE),z.number().int().min(0).max(15000))
    .refine(frames=>Object.keys(frames).length<=ARTIFACT_MAX_ASSETS).optional(),
  artifactId: z.string().regex(ARTIFACT_ID_RE),
  kind: ArtifactHtmlKindSchema,
  sha256: z.string().regex(SHA256_HEX_RE).nullable(),
  byteLength: z.number().int().nonnegative().optional(),
  relKeys: z.array(z.string().regex(ARTIFACT_REL_KEY_RE)).max(ARTIFACT_MAX_ASSETS),
  captions: z.record(z.string().regex(ARTIFACT_REL_KEY_RE), z.string().max(240)).default({}),
  decisionOptions: z
    .array(ArtifactDecisionOptionSchema)
    .min(ARTIFACT_DECISION_OPTIONS_MIN)
    .max(ARTIFACT_DECISION_OPTIONS_MAX)
    .optional(),
  omitted: z.array(ArtifactOmittedItemSchema).max(32).default([]),
  missing: z.array(z.string().min(1).max(128)).max(16).optional(),
  rejectedReason: z.string().max(240).optional(),
});
export type ArtifactManifest = z.infer<typeof ArtifactManifestSchema>;

export const ArtifactUploadMessageSchema = z
  .strictObject({
    t: z.literal("artifact_upload"),
    id: z.string().min(1).max(128),
    workerId: z.string().min(1).max(128),
    artifactId: z.string().regex(ARTIFACT_ID_RE),
    itemKind: z.enum(["html", "asset"]),
    artifactKind: ArtifactHtmlKindSchema.optional(),
    relKey: z.string().regex(ARTIFACT_REL_KEY_RE).optional(),
    mimeType: z.enum(["text/html", "image/png", "image/webp", "image/jpeg"]),
    caption: z.string().max(240).optional(),
    byteLength: z.number().int().nonnegative().max(ARTIFACT_ASSET_MAX_BYTES),
    sha256: z.string().regex(SHA256_HEX_RE),
    contentBase64: z.string().max(360_000),
  })
  .superRefine((val, ctx) => {
    if (val.itemKind === "html") {
      if (val.mimeType !== "text/html") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "html upload requires mimeType text/html" });
      }
      if (val.byteLength > ARTIFACT_HTML_MAX_BYTES) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "html upload exceeds ARTIFACT_HTML_MAX_BYTES" });
      }
    } else {
      if (!val.relKey) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "asset upload requires relKey" });
      }
      if (val.mimeType === "text/html") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "asset upload requires raster image mimeType" });
      }
    }
  });
export type ArtifactUploadMessage = z.infer<typeof ArtifactUploadMessageSchema>;

export const ArtifactUploadErrorCodeSchema = z.enum([
  "bad_request",
  "worker_not_found",
  "too_large",
  "invalid_magic",
  "sha256_mismatch",
  "over_count_limit",
  "over_thread_quota",
  "internal",
]);
export type ArtifactUploadErrorCode = z.infer<typeof ArtifactUploadErrorCodeSchema>;

export const ArtifactUploadAckMessageSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    t: z.literal("artifact_upload_ack"),
    re: z.string().min(1).max(128),
    ok: z.literal(true),
    artifactId: z.string().regex(ARTIFACT_ID_RE),
    itemKind: z.enum(["html", "asset"]),
    relKey: z.string().regex(ARTIFACT_REL_KEY_RE).optional(),
    storedBytes: z.number().int().nonnegative(),
  }),
  z.strictObject({
    t: z.literal("artifact_upload_ack"),
    re: z.string().min(1).max(128),
    ok: z.literal(false),
    code: ArtifactUploadErrorCodeSchema,
    message: z.string().max(300).optional(),
  }),
]);
export type ArtifactUploadAckMessage = z.infer<typeof ArtifactUploadAckMessageSchema>;
