// Managed Role Skills (ADR-0026): protocol constants, strict schemas, secret preflight,
// and LF normalization shared across Steward and tests.
import { z } from "zod";
import { SHA256_HEX_RE } from "./orchestration.ts";

// Keep role-skills.ts acyclic with roles.ts (roles.ts imports skill schemas from here).
const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const MANAGED_SKILL_ID_RE = /^skl_[A-Za-z0-9_-]{6,48}$/;
export const MANAGED_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export const MANAGED_SKILL_NAME_MAX = 80;
export const MANAGED_SKILL_DESC_MAX = 160;
export const MANAGED_SKILL_MAX_BYTES = 8 * 1024;
export const MAX_SKILLS_PER_ROLE = 12;
export const ROLE_SKILL_INDEX_BUDGET = 800;
export const MAX_ATTACHED_SKILLS_PER_WORKER = 3;
export const MAX_ATTACHED_SKILL_BYTES = 16 * 1024;

export const ROLE_SKILL_ATTACH_MODES = ["always_worker", "on_demand", "role_only"] as const;
export const RoleSkillAttachModeSchema = z.enum(ROLE_SKILL_ATTACH_MODES);
export type RoleSkillAttachMode = (typeof ROLE_SKILL_ATTACH_MODES)[number];

export const ManagedSkillIdSchema = z.string().trim().regex(MANAGED_SKILL_ID_RE);
export const ManagedSkillSlugSchema = z.string().trim().toLowerCase().regex(MANAGED_SKILL_SLUG_RE);

/** High-confidence credential patterns aligned with connector `repo-skills.ts` + private keys. */
export const MANAGED_SKILL_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bAQ\.[A-Za-z0-9._-]{20,}\b/,
];

export function containsManagedSkillSecret(text: string): boolean {
  for (const re of MANAGED_SKILL_SECRET_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

/** Normalizes CRLF/CR to LF and ensures a single trailing newline when non-empty. */
export function normalizeManagedSkillMarkdown(raw: string): string {
  const lf = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (lf.trim().length === 0) return "";
  return lf.replace(/\n*$/, "\n");
}

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

export const ManagedSkillUpsertSchema = z
  .strictObject({
    skillId: ManagedSkillIdSchema.optional(),
    slug: ManagedSkillSlugSchema,
    name: z.string().trim().min(1).max(MANAGED_SKILL_NAME_MAX),
    description: z.string().trim().min(1).max(MANAGED_SKILL_DESC_MAX),
    markdown: z.string().min(1),
    expectedSha256: z.string().trim().regex(SHA256_HEX_RE).optional(),
  })
  .superRefine((val, ctx) => {
    const normalized = normalizeManagedSkillMarkdown(val.markdown);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["markdown"],
        message: "markdown must not be blank",
      });
      return;
    }
    if (utf8ByteLength(normalized) > MANAGED_SKILL_MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["markdown"],
        message: `markdown exceeds ${MANAGED_SKILL_MAX_BYTES} bytes`,
      });
    }
  });
export type ManagedSkillUpsert = z.infer<typeof ManagedSkillUpsertSchema>;

export const ManagedSkillRemoveSchema = z.strictObject({
  skillId: ManagedSkillIdSchema,
  expectedSha256: z.string().trim().regex(SHA256_HEX_RE),
});
export type ManagedSkillRemove = z.infer<typeof ManagedSkillRemoveSchema>;

export const RoleSkillBindingInputSchema = z.strictObject({
  skillId: ManagedSkillIdSchema,
  attachMode: RoleSkillAttachModeSchema.default("on_demand"),
  priority: z.number().int().min(0).max(10_000).default(100),
});
export type RoleSkillBindingInput = z.infer<typeof RoleSkillBindingInputSchema>;

export const RoleSkillBindingSchema = z.strictObject({
  roleId: z.string().trim().regex(ROLE_ID_PATTERN),
  skillId: ManagedSkillIdSchema,
  attachMode: RoleSkillAttachModeSchema,
  priority: z.number().int().min(0).max(10_000),
});
export type RoleSkillBinding = z.infer<typeof RoleSkillBindingSchema>;

export const RoleSkillBindingsSetSchema = z
  .strictObject({
    bindings: z.array(RoleSkillBindingInputSchema).max(MAX_SKILLS_PER_ROLE),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < val.bindings.length; i++) {
      const id = val.bindings[i]!.skillId;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bindings", i, "skillId"],
          message: `duplicate skillId ${id}`,
        });
      }
      seen.add(id);
    }
  });
export type RoleSkillBindingsSet = z.infer<typeof RoleSkillBindingsSetSchema>;

export const WorkerSkillSlugsSchema = z
  .array(ManagedSkillSlugSchema)
  .max(MAX_ATTACHED_SKILLS_PER_WORKER);

export const SkillVersionRefSchema = z.strictObject({
  slug: ManagedSkillSlugSchema,
  sha256: z.string().trim().regex(SHA256_HEX_RE),
});
export type SkillVersionRef = z.infer<typeof SkillVersionRefSchema>;
