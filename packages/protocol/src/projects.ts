// Sessionless multi-repo Projects and Thread dependency DAG contracts (ADR-0025 Stage 1).
import { z } from "zod";
import { PROFILE_ID_RE } from "./orchestration.ts";

const ROLE_ID_REF_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{6,48}$/;
export const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const DEP_EDGE_ID_RE = /^dep_[A-Za-z0-9_-]{6,48}$/;

export const MAX_DEPS_PER_THREAD = 8;
export const PROJECT_SPEC_MAX = 4_000;
export const PROJECT_GOAL_MAX = 500;
export const PROJECT_NAME_MAX = 80;

export const PROJECT_STATUSES = ["active", "completed", "archived"] as const;
export const ProjectStatusSchema = z.enum(PROJECT_STATUSES);
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const DEP_SATISFY_ONS = ["report_done", "pr_merged", "issue_closed", "manual"] as const;
export const DepSatisfyOnSchema = z.enum(DEP_SATISFY_ONS);
export type DepSatisfyOn = (typeof DEP_SATISFY_ONS)[number];

export const DEP_STATUSES = ["blocking", "satisfied"] as const;
export const DepStatusSchema = z.enum(DEP_STATUSES);
export type DepStatus = (typeof DEP_STATUSES)[number];

export const THREAD_DEP_STATUSES = ["none", "blocked", "ready"] as const;
export const ThreadDepStatusSchema = z.enum(THREAD_DEP_STATUSES);
export type ThreadDepStatus = (typeof THREAD_DEP_STATUSES)[number];

export const CANONICAL_PR_REF_RE =
  /^(?:github:[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_.-]{1,100}#pr:[1-9][0-9]{0,8})$/;

export const CANONICAL_ISSUE_REF_RE =
  /^(?:linear:[a-z0-9_-]{1,32}#issue:[a-z0-9_-]{1,64}|generic:[a-z0-9][a-z0-9-]{0,31}#issue:[a-z0-9_.:-]{1,128}|github:[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9_.-]{1,100}#issue:[1-9][0-9]{0,8})$/;

/** Normalizes a ticket/issue reference (Linear, generic signed source, or GitHub issue) to lowercase canonical form. */
export function resolveCanonicalIssueRef(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 256 || trimmed.includes("\0") || /\s/.test(trimmed)) return null;
  if (/(?:^|[/:])\.{1,2}(?:$|[/:!#])/.test(trimmed)) return null;
  return CANONICAL_ISSUE_REF_RE.test(trimmed) ? trimmed : null;
}

const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const POSITIVE_NUM_RE = /^[1-9][0-9]{0,8}$/;

function isSafeRepoSegment(seg: string): boolean {
  return seg !== "." && seg !== ".." && PATH_SEGMENT_RE.test(seg);
}

/**
 * Deterministically normalizes an HTTPS GitHub PR or GitLab MR URL into a lowercase canonical
 * reference (`github:<owner>/<repo>#pr:<n>` or `gitlab://<host>/<path>!<iid>`), stripping query strings,
 * hashes, and trailing slashes. Returns `null` for malformed, non-HTTPS, or non-PR/MR inputs.
 */
export function normalizePrUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    /\s/.test(trimmed)
  ) {
    return null;
  }
  if (/(?:^|\/)(?:\.\.?|%2e)(?:$|\/)/i.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) {
    return null;
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (pathname.includes("\0") || pathname.includes("\\") || /\s/.test(pathname)) {
    return null;
  }

  const segments = pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const host = parsed.hostname.toLowerCase();

  if (host === "github.com") {
    if (segments.length !== 4 || segments[2] !== "pull") return null;
    const [owner, repo, , prNum] = segments;
    if (!owner || !repo || !prNum) return null;
    if (!GITHUB_OWNER_RE.test(owner) || !isSafeRepoSegment(repo) || !POSITIVE_NUM_RE.test(prNum)) {
      return null;
    }
    return `github:${owner.toLowerCase()}/${repo.toLowerCase()}#pr:${prNum}`;
  }

  // GitLab (gitlab.com or self-hosted):
  // - Standard: /<group>[/<subgroup>...]/<repo>/-/merge_requests/<iid>
  // - Legacy:   /<group>[/<subgroup>...]/<repo>/merge_requests/<iid>
  if (segments.length >= 4 && segments[segments.length - 2] === "merge_requests") {
    const iid = segments[segments.length - 1]!;
    if (!POSITIVE_NUM_RE.test(iid)) return null;
    const hasDashSep = segments[segments.length - 3] === "-";
    const projectSegments = segments.slice(0, hasDashSep ? -3 : -2);
    if (projectSegments.length < 2) return null;
    if (!projectSegments.every((seg) => isSafeRepoSegment(seg) && seg !== "-")) {
      return null;
    }
    return `gitlab://${parsed.host.toLowerCase()}/${projectSegments.join("/").toLowerCase()}!${iid}`;
  }

  return null;
}

/** Accepts either an HTTPS PR/MR URL or an already-normalized lowercase canonical PR reference. */
export function resolveCanonicalPrRef(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  const fromUrl = normalizePrUrl(trimmed);
  if (fromUrl) return fromUrl;
  if (/(?:^|[/:])\.{1,2}(?:$|[/:!#])/.test(trimmed)) return null;
  if (trimmed.startsWith("gitlab://")) {
    const match = /^gitlab:\/\/([^/]+)\/(.+)!([1-9][0-9]{0,8})$/.exec(trimmed);
    if (!match) return null;
    return normalizePrUrl(`https://${match[1]}/${match[2]}/-/merge_requests/${match[3]}`) === trimmed
      ? trimmed
      : null;
  }
  return CANONICAL_PR_REF_RE.test(trimmed) ? trimmed : null;
}

export const ProjectUpsertSchema = z.strictObject({
  projectId: z.string().trim().regex(PROJECT_ID_RE).optional(),
  slug: z.string().trim().toLowerCase().regex(PROJECT_SLUG_RE),
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX),
  goal: z.string().trim().max(PROJECT_GOAL_MAX).nullable().optional(),
  specText: z.string().max(PROJECT_SPEC_MAX).optional(),
  blueprintArtifactId: z.string().trim().min(1).max(128).nullable().optional(),
  repoIds: z.array(z.string().trim().min(1).max(512)).max(64).default([]),
  leadRoleId: z.string().trim().regex(ROLE_ID_REF_RE).nullable().optional(),
  defaultProfileId: z.string().trim().regex(PROFILE_ID_RE).nullable().optional(),
  expectedUpdatedAt: z.number().int().positive().optional(),
});
export type ProjectUpsert = z.infer<typeof ProjectUpsertSchema>;

export const ProjectSetStatusSchema = z.strictObject({
  projectId: z.string().trim().regex(PROJECT_ID_RE),
  status: ProjectStatusSchema,
  expectedUpdatedAt: z.number().int().positive().optional(),
});
export type ProjectSetStatus = z.infer<typeof ProjectSetStatusSchema>;

export const ProjectSetSpecSchema = z.strictObject({
  projectId: z.string().trim().regex(PROJECT_ID_RE),
  specText: z.string().max(PROJECT_SPEC_MAX),
  goal: z.string().trim().max(PROJECT_GOAL_MAX).nullable().optional(),
  blueprintArtifactId: z.string().trim().min(1).max(128).nullable().optional(),
  expectedUpdatedAt: z.number().int().positive(),
});
export type ProjectSetSpec = z.infer<typeof ProjectSetSpecSchema>;

export const ThreadDepAddSchema = z
  .strictObject({
    threadId: z.string().trim().min(1).max(128),
    dependsOnThreadId: z.string().trim().min(1).max(128),
    satisfyOn: DepSatisfyOnSchema.default("report_done"),
    prUrl: z.string().trim().min(1).max(512).optional(),
    satisfyRef: z.string().trim().min(1).max(512).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.satisfyOn === "pr_merged") {
      const raw = val.prUrl ?? val.satisfyRef;
      if (!raw) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["prUrl"],
          message: "prUrl or satisfyRef is required when satisfyOn is pr_merged",
        });
        return;
      }
      if (!resolveCanonicalPrRef(raw)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [val.prUrl !== undefined ? "prUrl" : "satisfyRef"],
          message: "invalid GitHub PR or GitLab MR URL",
        });
      }
    } else if (val.satisfyOn === "issue_closed") {
      if (val.prUrl !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["prUrl"],
          message: "prUrl is not allowed when satisfyOn is issue_closed; pass satisfyRef",
        });
        return;
      }
      if (!val.satisfyRef || !resolveCanonicalIssueRef(val.satisfyRef)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["satisfyRef"],
          message: "valid canonical issue satisfyRef (e.g. linear:ENG#issue:ENG-142) is required when satisfyOn is issue_closed",
        });
      }
    } else if (val.prUrl !== undefined || val.satisfyRef !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [val.prUrl !== undefined ? "prUrl" : "satisfyRef"],
        message: "prUrl/satisfyRef is only allowed when satisfyOn is pr_merged",
      });
    }
  });
export type ThreadDepAdd = z.infer<typeof ThreadDepAddSchema>;
