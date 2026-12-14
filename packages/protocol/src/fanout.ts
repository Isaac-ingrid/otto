// Bounded Role Fan-out (ADR-0027): committee member specifications, Steward-side
// structured findings parsing, UTF-8 byte truncation, and cancel_fanout contracts.
// Strictly acyclic with roles.ts (imports only zod, orchestration.ts, role-skills.ts).
import { z } from "zod";
import { PROFILE_ID_RE } from "./orchestration.ts";
import { utf8ByteLength, WorkerSkillSlugsSchema } from "./role-skills.ts";

export const COMMITTEE_MEMBER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const COMMITTEE_MEMBER_LENS_MAX = 4_000;
export const MIN_COMMITTEE_MEMBERS = 2;
export const MAX_COMMITTEE_MEMBERS = 4;
export const MAX_AUTO_COMMITTEE_MEMBERS = 3;
export const MAX_ACTIVE_COMMITTEES_PER_THREAD = 1;

export const FANOUT_FINDING_SEVERITIES = ["blocker", "high", "medium", "low", "info"] as const;
export const FanoutFindingSeveritySchema = z.enum(FANOUT_FINDING_SEVERITIES);
export type FanoutFindingSeverity = (typeof FANOUT_FINDING_SEVERITIES)[number];

export const FANOUT_FINDING_TITLE_MAX = 120;
export const FANOUT_FINDING_DETAIL_MAX = 600;
export const FANOUT_FINDINGS_MAX_ITEMS = 8;
export const FANOUT_FINDINGS_ARTIFACT_MAX_BYTES = 4 * 1024;
export const FANOUT_DIGEST_MAX_BYTES = 6 * 1024;

export const ADDRESSES_FINDING_REF_RE = /^art_[A-Za-z0-9_-]{6,48}#\d{1,2}$/;

export const ROLE_MAX_CONCURRENT_WORKERS_MIN = 1;
export const ROLE_MAX_CONCURRENT_WORKERS_MAX = 64;

export const CommitteeMemberInputSchema = z.strictObject({
  memberId: z.string().trim().regex(COMMITTEE_MEMBER_ID_RE),
  lens: z.string().trim().min(1).max(COMMITTEE_MEMBER_LENS_MAX),
  profile: z.string().trim().regex(PROFILE_ID_RE).optional(),
  repoRef: z.string().trim().min(1).max(512).optional(),
  skillSlugs: WorkerSkillSlugsSchema.optional(),
});
export type CommitteeMemberInput = z.infer<typeof CommitteeMemberInputSchema>;

export const CommitteeMembersArraySchema = z
  .array(CommitteeMemberInputSchema)
  .min(MIN_COMMITTEE_MEMBERS)
  .max(MAX_COMMITTEE_MEMBERS)
  .superRefine((members, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < members.length; i++) {
      const id = members[i]!.memberId;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, "memberId"],
          message: `duplicate memberId '${id}'`,
        });
      }
      seen.add(id);
    }
  });

export const FanoutFindingSchema = z.strictObject({
  title: z.string().trim().min(1).max(FANOUT_FINDING_TITLE_MAX),
  severity: FanoutFindingSeveritySchema,
  detail: z.string().trim().min(1).max(FANOUT_FINDING_DETAIL_MAX),
});
export type FanoutFinding = z.infer<typeof FanoutFindingSchema>;

export const FanoutFindingsSchema = z.strictObject({
  findings: z.array(FanoutFindingSchema).min(1).max(FANOUT_FINDINGS_MAX_ITEMS),
});
export type FanoutFindingsPayload = z.infer<typeof FanoutFindingsSchema>;

export const CancelFanoutInputSchema = z
  .strictObject({
    committeeId: z.string().trim().min(1).max(128).optional(),
    groupId: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((val, ctx) => {
    const hasCmt = Boolean(val.committeeId);
    const hasGrp = Boolean(val.groupId);
    if (hasCmt === hasGrp) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Exactly one of committeeId or groupId must be provided",
      });
    }
  });
export type CancelFanoutInput = z.infer<typeof CancelFanoutInputSchema>;

export const FANOUT_FINDINGS_PROMPT_HINT =
  '【可选结构化发现输出】若发现具体问题或风险，可在 report 的 answer 末尾附一个 ```json 围栏块，格式：{"findings":[{"title":"≤120字","severity":"blocker|high|medium|low|info","detail":"≤600字，含文件/行号证据"}]}（最多 8 条）。不强制；未附或格式不符时系统会自动回落使用 summary。';

/** Truncates UTF-8 text cleanly without splitting surrogate pairs or exceeding `maxBytes`. */
export function truncateUtf8(text: string, maxBytes: number, suffix = "…"): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  const suffixBytes = utf8ByteLength(suffix);
  const budget = Math.max(0, maxBytes - suffixBytes);
  let out = "";
  let used = 0;
  for (const cp of text) {
    const b = utf8ByteLength(cp);
    if (used + b > budget) break;
    out += cp;
    used += b;
  }
  return out + (suffixBytes <= maxBytes ? suffix : "");
}

function clampChars(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

export interface ParsedFanoutFindings {
  parsedFromJson: boolean;
  findings: FanoutFinding[];
}

/**
 * Extracts and validates the first valid ```json fenced block matching `FanoutFindingsSchema`
 * from a worker `report.answer` (skipping earlier non-findings `{...}` code blocks).
 * Never throws; falls back to a single `info` finding from `summary`.
 */
export function parseFanoutFindings(
  answer: string | null | undefined,
  summary: string | null | undefined,
): ParsedFanoutFindings {
  const rawAnswer = typeof answer === "string" ? answer : "";
  const fenceRe = /```(?:json|JSON)?[ \t]*\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(rawAnswer)) !== null) {
    const candidate = (match[1] ?? "").trim();
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate);
      const checked = FanoutFindingsSchema.safeParse(parsed);
      if (checked.success) {
        return { parsedFromJson: true, findings: checked.data.findings };
      }
    } catch {
      // Fall through to try subsequent fenced blocks or fallback summary.
    }
  }

  const safeSummary = (summary ?? "").trim();
  const title = clampChars(safeSummary || "诊断摘要", FANOUT_FINDING_TITLE_MAX);
  const detailSource = safeSummary || rawAnswer.trim() || "成员未提供结构化发现。";
  const detail = clampChars(detailSource, FANOUT_FINDING_DETAIL_MAX);
  return {
    parsedFromJson: false,
    findings: [{ title, severity: "info", detail }],
  };
}
