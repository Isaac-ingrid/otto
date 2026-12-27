// Read-only worker proposals (ADR-0022 Decisions 5-8; Stage 2 `advisor_consult`).
//
// Workers may submit bounded `readonly_probe` or `advisor_consult` proposals over the
// existing `events` stream. Write proposals are excluded by design; Steward adjudicates
// proposals deterministically in `ledger.ts#applyEvent` and dispatches approved probes
// or heterogeneous read-only advisor consultations via `start_worker` (`readonly`).
import { z } from "zod";
import { isSafeRepoRelativePath } from "./orchestration.ts";

export const PROPOSAL_KINDS = ["readonly_probe", "advisor_consult"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export const PROPOSAL_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
export const MAX_PROPOSAL_TARGET_CHARS = 256;
export const MAX_PROPOSAL_PROMPT_CHARS = 4_000;
export const MAX_PROPOSAL_REASON_CHARS = 500;

export const MAX_ADVISOR_QUESTION_CHARS = 600;
export const MAX_ADVISOR_TRIED_CHARS = 600;
export const MAX_ADVISOR_FILES = 6;
export const MAX_ADVISOR_CONSULTS_PER_WORKER = 2;

export const MAX_PROPOSALS_PER_WORKER = 2;
export const MAX_IN_FLIGHT_SIBLINGS_PER_THREAD = 2;
export const MAX_GLOBAL_AUTO_SIBLINGS = 3;
export const MAX_PROPOSAL_DEPTH = 1;
export const PROPOSAL_CONFIRM_TTL_MS = 10 * 60_000;
export const MAX_PENDING_OWNER_PROPOSALS = 20;

export const PROPOSAL_TOOL_ACK = "queued_for_steward_decision" as const;

const SafeRelevantFileSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((v) => isSafeRepoRelativePath(v), {
    message: "Relevant file must be a safe repository-relative path",
  });

export const ReadonlyProbeProposalPayloadSchema = z.strictObject({
  kind: z.literal("readonly_probe"),
  targetRepoRef: z.string().trim().min(1).max(MAX_PROPOSAL_TARGET_CHARS),
  prompt: z.string().trim().min(1).max(MAX_PROPOSAL_PROMPT_CHARS),
  reason: z.string().trim().min(1).max(MAX_PROPOSAL_REASON_CHARS),
  proposalKey: z.string().trim().regex(PROPOSAL_KEY_RE),
});

export type ReadonlyProbeProposalPayload = z.infer<typeof ReadonlyProbeProposalPayloadSchema>;

export const AdvisorConsultProposalPayloadSchema = z.strictObject({
  kind: z.literal("advisor_consult"),
  question: z.string().trim().min(1).max(MAX_ADVISOR_QUESTION_CHARS),
  triedAndRuledOut: z.string().trim().max(MAX_ADVISOR_TRIED_CHARS).optional(),
  relevantFiles: z.array(SafeRelevantFileSchema).min(1).max(MAX_ADVISOR_FILES).optional(),
  proposalKey: z.string().trim().regex(PROPOSAL_KEY_RE),
});

export type AdvisorConsultProposalPayload = z.infer<typeof AdvisorConsultProposalPayloadSchema>;

export const ProposalPayloadSchema = z.discriminatedUnion("kind", [
  ReadonlyProbeProposalPayloadSchema,
  AdvisorConsultProposalPayloadSchema,
]);

export type ProposalPayload = z.infer<typeof ProposalPayloadSchema>;

export const ReadonlyProbeProposalEventSchema = z.strictObject({
  workerId: z.string().min(1),
  seq: z.number().int().min(1),
  ts: z.number().int(),
  type: z.literal("proposal"),
  kind: z.literal("readonly_probe"),
  targetRepoRef: z.string().trim().min(1).max(MAX_PROPOSAL_TARGET_CHARS),
  prompt: z.string().trim().min(1).max(MAX_PROPOSAL_PROMPT_CHARS),
  reason: z.string().trim().min(1).max(MAX_PROPOSAL_REASON_CHARS),
  proposalKey: z.string().trim().regex(PROPOSAL_KEY_RE),
});

export const AdvisorConsultProposalEventSchema = z.strictObject({
  workerId: z.string().min(1),
  seq: z.number().int().min(1),
  ts: z.number().int(),
  type: z.literal("proposal"),
  kind: z.literal("advisor_consult"),
  question: z.string().trim().min(1).max(MAX_ADVISOR_QUESTION_CHARS),
  triedAndRuledOut: z.string().trim().max(MAX_ADVISOR_TRIED_CHARS).optional(),
  relevantFiles: z.array(SafeRelevantFileSchema).min(1).max(MAX_ADVISOR_FILES).optional(),
  proposalKey: z.string().trim().regex(PROPOSAL_KEY_RE),
});

export const ProposalEventSchema = z.discriminatedUnion("kind", [
  ReadonlyProbeProposalEventSchema,
  AdvisorConsultProposalEventSchema,
]);

export type ProposalEvent = z.infer<typeof ProposalEventSchema>;

export type ProposalStatus =
  | "auto_approved"
  | "pending_owner"
  | "approved"
  | "declined"
  | "rejected"
  | "expired"
  | "dispatched";

export const PROPOSAL_REJECT_CODES = [
  "depth_exceeded",
  "quota_exceeded",
  "repo_not_found",
  "cross_machine_unsupported",
  "machine_offline",
  "machine_draining",
  "no_readonly_agent",
  "no_advisor_agent",
  "thread_archived",
] as const;

export type ProposalRejectCode = (typeof PROPOSAL_REJECT_CODES)[number];

/** Strictly validates a raw `propose` tool argument object; returns null when invalid. */
export function parseProposalPayload(raw: unknown): ProposalPayload | null {
  const parsed = ProposalPayloadSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
