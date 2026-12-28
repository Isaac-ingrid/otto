// Resident Roles (ADR-0010): protocol constants, strict schemas, and deterministic repo/event
// pattern matching shared across Steward and tests.
import { z } from "zod";
import {
  MAX_PARALLEL_LEGS,
  OttoBranchNameSchema,
  PARALLEL_TOPOLOGIES,
  PROFILE_ID_RE,
  WorkerContractSchema,
} from "./orchestration.ts";
import { DepSatisfyOnSchema, resolveCanonicalIssueRef, resolveCanonicalPrRef } from "./projects.ts";
import { CUSTOM_RECIPE_ID_RE, isValidRecipeId } from "./recipes.ts";
import { MAX_ATTACHED_SKILLS_PER_WORKER, SkillVersionRefSchema, WorkerSkillSlugsSchema } from "./role-skills.ts";
import {
  ADDRESSES_FINDING_REF_RE,
  ROLE_MAX_CONCURRENT_WORKERS_MAX,
  ROLE_MAX_CONCURRENT_WORKERS_MIN,
} from "./fanout.ts";

export const ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const ROLE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const ROUTE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const ROLE_SOUL_MAX_CHARS = 4_000;
export const ROLE_SUGGESTION_QUIET_MS = 30 * 86_400_000;
export const ROLE_SUGGESTION_SNOOZE_MS = 24 * 3_600_000;

export const ROLE_STATUSES = ["active", "paused", "archived"] as const;
export const RoleStatusSchema = z.enum(ROLE_STATUSES);
export type RoleStatus = (typeof ROLE_STATUSES)[number];

export const ROLE_SCOPE_MODES = ["all_repos", "selected_repos"] as const;
export const RoleScopeModeSchema = z.enum(ROLE_SCOPE_MODES);
export type RoleScopeMode = (typeof ROLE_SCOPE_MODES)[number];

// `delegated_ops` is intentionally omitted until Stage 4 evaluation (ADR-0010 decision 6).
export const ROLE_TOOL_PRESETS = ["observer", "triage_readonly"] as const;
export const RoleToolPresetSchema = z.enum(ROLE_TOOL_PRESETS);
export type RoleToolPreset = (typeof ROLE_TOOL_PRESETS)[number];

export const SUGGESTION_SEVERITIES = ["info", "warn", "urgent"] as const;
export const SuggestionSeveritySchema = z.enum(SUGGESTION_SEVERITIES);
export type SuggestionSeverity = (typeof SUGGESTION_SEVERITIES)[number];

export const SUGGESTION_STATUSES = ["pending", "accepted", "dismissed", "snoozed", "failed"] as const;
export const SuggestionStatusSchema = z.enum(SUGGESTION_STATUSES);
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];

export const INBOUND_THREAD_STRATEGIES = ["by_external_ref", "role_home"] as const;
export const InboundThreadStrategySchema = z.enum(INBOUND_THREAD_STRATEGIES);
export type InboundThreadStrategy = (typeof INBOUND_THREAD_STRATEGIES)[number];

export const GENERIC_INBOUND_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const INBOUND_SOURCE_RE = /^(?:github|gitlab|linear|slack|generic:[a-z0-9][a-z0-9-]{0,31})$/;
export const INBOUND_ROUTE_SOURCES = ["github", "gitlab", "linear"] as const;
export type InboundRouteSource = "github" | "gitlab" | "linear" | "slack" | `generic:${string}`;

export function isValidInboundSource(raw: unknown): raw is InboundRouteSource {
  return typeof raw === "string" && INBOUND_SOURCE_RE.test(raw);
}

export function isNonGitInboundSource(source: string): boolean {
  return source === "slack" || source === "linear" || source.startsWith("generic:");
}

export const InboundRouteSourceSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(INBOUND_SOURCE_RE, "Invalid inbound source (expected github, gitlab, linear, slack, or generic:<slug>)") as unknown as z.ZodType<InboundRouteSource>;

export const InboundRouteFilterSchema = z.strictObject({
  teams: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  projects: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
  labels: z.array(z.string().trim().min(1).max(64)).max(24).optional(),
  states: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
});
export type InboundRouteFilter = z.infer<typeof InboundRouteFilterSchema>;

export const SURFACE_SCOPES = ["both", "thread", "role"] as const;
export const SurfaceScopeSchema = z.enum(SURFACE_SCOPES);
export type SurfaceScope = (typeof SURFACE_SCOPES)[number];

export const ResidentRoleUpsertSchema = z.strictObject({
  roleId: z.string().trim().regex(ROLE_ID_RE).optional(),
  slug: z.string().trim().toLowerCase().regex(ROLE_SLUG_RE),
  name: z.string().trim().min(1).max(80),
  soulText: z.string().trim().min(1).max(ROLE_SOUL_MAX_CHARS),
  scopeMode: RoleScopeModeSchema.default("all_repos"),
  scopedRepoIds: z.array(z.string().trim().min(1).max(512)).max(64).default([]),
  allowedToolPreset: RoleToolPresetSchema.default("triage_readonly"),
  workerProfileId: z.string().trim().regex(PROFILE_ID_RE).nullable().optional(),
  dailyTokenCap: z.number().int().positive().max(100_000_000).nullable().optional(),
  autoFanout: z.boolean().optional(),
  maxConcurrentWorkers: z
    .number()
    .int()
    .min(ROLE_MAX_CONCURRENT_WORKERS_MIN)
    .max(ROLE_MAX_CONCURRENT_WORKERS_MAX)
    .nullable()
    .optional(),
});
export type ResidentRoleUpsert = z.infer<typeof ResidentRoleUpsertSchema>;
export type ResidentRoleUpsertInput = z.input<typeof ResidentRoleUpsertSchema>;

export const InboundRouteUpsertSchema = z.strictObject({
  routeId: z.string().trim().regex(ROUTE_ID_RE).optional(),
  source: InboundRouteSourceSchema,
  repoId: z.string().trim().min(1).max(512).nullable().optional(),
  repoPattern: z.string().trim().min(1).max(256).default("*"),
  eventTypes: z.array(z.string().trim().min(1).max(64)).min(1).max(32).default(["*"]),
  filter: InboundRouteFilterSchema.nullable().optional(),
  targetRoleId: z.string().trim().regex(ROLE_ID_RE),
  threadStrategy: InboundThreadStrategySchema.default("by_external_ref"),
  priority: z.number().int().min(0).max(10_000).default(100),
  enabled: z.boolean().default(true),
});
export type InboundRouteUpsert = z.infer<typeof InboundRouteUpsertSchema>;

export const ProposedStartWorkerActionSchema = z.strictObject({
  kind: z.literal("start_worker"),
  threadId: z.string().trim().min(1).max(128).optional(),
  newTitle: z.string().trim().min(1).max(160).optional(),
  repoRef: z.string().trim().min(1).max(512),
  prompt: z.string().trim().min(1).max(16_000),
  profileId: z.string().trim().regex(PROFILE_ID_RE).optional(),
  recipe: z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => isValidRecipeId(v), { message: "invalid recipe id" })
    .optional(),
  mode: z.enum(["readonly", "write"]),
  skillSlugs: WorkerSkillSlugsSchema.optional(),
  skillVersions: z.array(SkillVersionRefSchema).max(MAX_ATTACHED_SKILLS_PER_WORKER).optional(),
});

export const ProposedCreatePrWatchActionSchema = z.strictObject({
  kind: z.literal("create_pr_watch"),
  threadId: z.string().trim().min(1).max(128),
  url: z.string().trim().min(1).max(512),
  evidenceMode: z.enum(["checks-and-statuses", "statuses-only"]).optional(),
});

export const ProposedConfirmNoteActionSchema = z.strictObject({
  kind: z.literal("confirm_note"),
  noteId: z.string().trim().min(1).max(128),
});

export const ProposedCreateThreadActionSchema = z.strictObject({
  kind: z.literal("create_thread"),
  title: z.string().trim().min(1).max(160),
  goal: z.string().trim().max(2_000).optional(),
  repoId: z.string().trim().min(1).max(512).optional(),
});

export const ProposedAddThreadDepActionSchema = z.strictObject({
  kind: z.literal("add_thread_dep"),
  threadId: z.string().trim().min(1).max(128),
  dependsOnThreadId: z.string().trim().min(1).max(128),
  satisfyOn: DepSatisfyOnSchema.default("report_done"),
  prUrl: z.string().trim().min(1).max(512).optional(),
  satisfyRef: z.string().trim().min(1).max(512).optional(),
});

export const ProposedLaunchPlanLegSchema = z.strictObject({
  legId: z.string().trim().min(1).max(64),
  prompt: z.string().trim().min(1).max(16_000),
  profile: z.string().trim().regex(PROFILE_ID_RE).optional(),
  machineHint: z.string().trim().min(1).max(128).optional(),
  agent: z.string().trim().min(1).max(64).optional(),
  recipe: z
    .string()
    .trim()
    .toLowerCase()
    .refine(
      (v) => v === "solo-fast" || v === "gated-standard" || v === "blueprint-first" || CUSTOM_RECIPE_ID_RE.test(v),
      { message: "Invalid squad recipe id" },
    )
    .optional(),
  contract: WorkerContractSchema.optional(),
  skillSlugs: WorkerSkillSlugsSchema.optional(),
  addressesFindings: z.array(z.string().trim().regex(ADDRESSES_FINDING_REF_RE)).max(8).optional(),
});
export type ProposedLaunchPlanLeg = z.infer<typeof ProposedLaunchPlanLegSchema>;

export const ResolvedLaunchPlanLegSummarySchema = z.strictObject({
  legId: z.string().min(1).max(64),
  repoId: z.string().min(1).max(512),
  deviceId: z.string().min(1).max(128),
  machineName: z.string().min(1).max(160),
  agent: z.string().min(1).max(64),
  profileId: z.string().min(1).max(64).nullable().optional(),
  mode: z.literal("write"),
  inScope: z.array(z.string().max(256)).max(32),
  doNotEdit: z.array(z.string().max(256)).max(32),
  skillRefs: z.array(SkillVersionRefSchema).max(MAX_ATTACHED_SKILLS_PER_WORKER),
  addressesFindings: z.array(z.string().max(64)).max(8),
});
export type ResolvedLaunchPlanLegSummary = z.infer<typeof ResolvedLaunchPlanLegSummarySchema>;

export const ProposedLaunchPlanActionSchema = z.strictObject({
  kind: z.literal("launch_plan"),
  topology: z.enum(PARALLEL_TOPOLOGIES),
  repoRef: z.string().trim().min(1).max(512),
  threadId: z.string().trim().min(1).max(128).optional(),
  newTitle: z.string().trim().min(1).max(160).optional(),
  goal: z.string().trim().max(1_000).optional(),
  architectPrompt: z.string().trim().min(1).max(16_000).optional(),
  architectProfile: z.string().trim().regex(PROFILE_ID_RE).optional(),
  architectSkillSlugs: WorkerSkillSlugsSchema.optional(),
  legs: z.array(ProposedLaunchPlanLegSchema).min(1).max(MAX_PARALLEL_LEGS),
  verifyCommands: z.array(z.string().trim().min(1).max(240)).max(8).optional(),
  keepBranchName: OttoBranchNameSchema.optional(),
  sourceCommitteeId: z.string().trim().min(1).max(128).optional(),
  // Server-stamped target binding & audit metadata (ADR-0013 §5.2 & §5.4).
  resolvedRepoId: z.string().trim().min(1).max(512).optional(),
  resolvedThreadPinnedRepoId: z.string().trim().min(1).max(512).nullable().optional(),
  resolvedArchitectSkills: z.array(SkillVersionRefSchema).max(MAX_ATTACHED_SKILLS_PER_WORKER).optional(),
  resolvedLegSkills: z.record(z.string(), z.array(SkillVersionRefSchema).max(MAX_ATTACHED_SKILLS_PER_WORKER)).optional(),
  resolvedPlanSummary: z.array(ResolvedLaunchPlanLegSummarySchema).max(MAX_PARALLEL_LEGS).optional(),
  /** Owner-visible pipeline architect machine stamped at suggestion time (sticky on approval, UX-2). */
  resolvedArchitectDeviceId: z.string().trim().min(1).max(128).nullable().optional(),
  planTargetToken: z.string().trim().min(8).max(128).optional(),
  fromExternalRoute: z.boolean().optional(),
});
export type ProposedLaunchPlanAction = z.infer<typeof ProposedLaunchPlanActionSchema>;

export const ProposedRoleActionSchema = z
  .discriminatedUnion("kind", [
    ProposedStartWorkerActionSchema,
    ProposedCreatePrWatchActionSchema,
    ProposedConfirmNoteActionSchema,
    ProposedCreateThreadActionSchema,
    ProposedAddThreadDepActionSchema,
    ProposedLaunchPlanActionSchema,
  ])
  .superRefine((val, ctx) => {
    if (val.kind !== "add_thread_dep") return;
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
          message: "prUrl is not allowed when satisfyOn is issue_closed",
        });
        return;
      }
      if (!val.satisfyRef || !resolveCanonicalIssueRef(val.satisfyRef)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["satisfyRef"],
          message: "valid canonical issue satisfyRef is required when satisfyOn is issue_closed",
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
export type ProposedRoleAction = z.infer<typeof ProposedRoleActionSchema>;

const SAFE_SLUG_SEGMENT_RE = /^[a-z0-9._-]+$/;

/**
 * Extracts a canonical lowercase `owner/repo` (or `group/subgroup/repo` for GitLab) slug from a
 * Git remote URL or bare `owner/repo` string. Returns `null` for malformed, relative, or
 * path-traversal inputs so repository-scope checks can fail closed.
 */
export function normalizeRemoteSlug(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value || value.length > 512 || value.includes("\0") || value.includes("\\") || /\s/.test(value)) {
    return null;
  }
  if (/(?:^|[/:])(?:\.\.?|%2e)(?:$|[/])/i.test(value)) {
    return null;
  }

  let pathPart: string | null = null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    try {
      const parsed = new URL(value);
      if (!parsed.hostname || parsed.search || parsed.hash) return null;
      pathPart = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    // SCP-like SSH remote syntax: git@github.com:owner/repo.git or host.tld:owner/repo
    const scp = /^(?:[^@:/]+@)?[^:/]+:(.+)$/.exec(value);
    if (scp) {
      pathPart = scp[1]!;
    } else if (!value.includes(":")) {
      pathPart = value;
    } else {
      return null;
    }
    if (pathPart.includes("?") || pathPart.includes("#")) return null;
  }

  let cleaned = pathPart.replace(/^\/+/, "").replace(/\/+$/, "");
  if (cleaned.toLowerCase().endsWith(".git")) {
    cleaned = cleaned.slice(0, -4);
  }
  cleaned = cleaned.replace(/\/+$/, "");
  if (!cleaned) return null;

  const segments = cleaned.split("/");
  if (segments.length < 2) return null;
  const lowerSegments: string[] = [];
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (!lower || lower === "." || lower === ".." || !SAFE_SLUG_SEGMENT_RE.test(lower)) {
      return null;
    }
    lowerSegments.push(lower);
  }
  return lowerSegments.join("/");
}

function globMatch(value: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

/** Matches a canonical `owner/repo` slug against a route's `repoPattern` (case-insensitive). */
export function matchesRepoPattern(repoSlug: string | null | undefined, pattern: string): boolean {
  const cleanPattern = pattern.trim().toLowerCase();
  if (!cleanPattern) return false;
  if (cleanPattern === "*") return true;
  const norm = normalizeRemoteSlug(repoSlug);
  if (!norm) return false;
  const normalizedPattern = cleanPattern.endsWith(".git") ? cleanPattern.slice(0, -4) : cleanPattern;
  return globMatch(norm, normalizedPattern);
}

/** Matches an inbound webhook `eventType` (e.g. `pull_request`, `workflow_run.failure`) against allowed patterns. */
export function matchesEventPattern(eventType: string, allowedPatterns: ReadonlyArray<string>): boolean {
  const cleanEvent = eventType.trim().toLowerCase();
  if (!cleanEvent || allowedPatterns.length === 0) return false;
  for (const raw of allowedPatterns) {
    const clean = raw.trim().toLowerCase();
    if (!clean) continue;
    if (clean === "*") return true;
    if (globMatch(cleanEvent, clean)) return true;
    // Category pattern without subtype (e.g. `pull_request` matches `pull_request.opened`).
    if (!clean.includes(".") && !clean.includes("*") && cleanEvent.startsWith(`${clean}.`)) {
      return true;
    }
  }
  return false;
}
