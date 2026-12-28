import { z } from "zod";

// ADR-0043 A. Reject empty fields without rewriting quotes or log whitespace.
const text = (max: number) => z.string().max(max).regex(/\S/).refine(s => !/[\0\uD800-\uDFFF]/u.test(s));
const material = z.strictObject({
  kind: z.enum(["external_summary", "log_excerpt", "file_ref", "git_ref", "note"]),
  sourceLabel: text(120),
  content: text(8_000).optional(),
  artifactRef: text(512).optional(),
}).refine(m => m.content !== undefined || m.artifactRef !== undefined);

export const OwnerHandoffEnvelopeSchema = z.strictObject({
  requestId: z.string().regex(/^[\w-]{8,128}$/),
  targetThreadId: z.string().regex(/^[\w-]{1,128}$/).optional(),
  repositoryHint: text(512).optional(),
  ownerInstruction: text(2_000),
  suppliedMaterials: z.array(material).max(12),
}).refine(e => new TextEncoder().encode(JSON.stringify(e)).length <= 64_000);

export type OwnerHandoffEnvelope = z.infer<typeof OwnerHandoffEnvelopeSchema>;
