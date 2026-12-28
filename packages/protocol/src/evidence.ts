import { z } from "zod";
import { ARTIFACT_REL_KEY_RE, ARTIFACT_ASSET_MAX_BYTES } from "./html-artifacts.ts";
import { ReviewMarkSchema } from "./orchestration.ts";

const text = z.string().trim().min(1).max(1500);
export const FeedbackSubmissionSchema = z.strictObject({
  requestId: z.string().regex(/^[\w-]{1,128}$/).optional(),
  note: text,
  nickname: z.string().trim().max(60).optional(),
  mark: z
    .strictObject({
      relKey: z.string().regex(ARTIFACT_REL_KEY_RE),
      assetSha256: z.string().regex(/^[a-f0-9]{64}$/),
      shape: ReviewMarkSchema,
    })
    .optional(),
});
const id = z.string().uuid();
export const FeedbackManagementSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), shareId: z.string() }),
  z.strictObject({
    action: z.literal("create"),
    shareId: z.string(),
    ttl: z.enum(["1h", "24h", "7d", "30d"]),
    password: z.string().min(6).max(128).optional(),
  }),
  z.strictObject({ action: z.literal("revoke"), shareId: z.string(), linkId: id }),
  z.strictObject({
    action: z.literal("edit"),
    shareId: z.string(),
    itemId: id,
    reviewStatus: z.enum(["pending", "accepted", "rejected"]).optional(),
    repairStatus: z.enum(["unassigned", "dispatched", "resolved"]).optional(),
    visibility: z.enum(["published", "withdrawn"]).optional(),
    publicSummary: text.nullable().optional(),
    merge: z.array(id).max(50).optional(),
  }),
]);
export const RasterCopiesSchema = z
  .array(
    z.strictObject({
      relKey: z.string(),
      mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
      data: z.string().max(4 * Math.ceil(ARTIFACT_ASSET_MAX_BYTES / 3)),
    }),
  )
  .max(6);

const temporal = ReviewMarkSchema.transform(({ region, ...mark }) => ({ ...mark, geometry: region }));
export const EvidenceReviewSchema = z.union([
  z.strictObject({ requestId: id, itemId: id, instruction: text }),
  z.strictObject({
    requestId: id,
    mediaId: id,
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    marks: z
      .array(z.strictObject({ timestampMs: z.number().int().min(0).max(15000), shape: temporal, note: text }))
      .min(1)
      .max(32),
  }),
]);
export type EvidenceReview = z.infer<typeof EvidenceReviewSchema>;
