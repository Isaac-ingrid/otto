// ADR-0020 Decisions 2 & 3: Ledger-backed declarative SquadRecipe schemas over Otto's
// fixed three-stage skeleton (optional blueprint -> build -> optional verify), with deterministic
// auto-selection match rules. Strictly acyclic by construction.
import { z } from "zod";
import {
  MAX_REPAIR_ROUNDS_CAP,
  normalizeScopePrefix,
  PROFILE_ID_RE,
  SQUAD_RECIPES,
  type BuiltInSquadRecipe,
  type SquadRecipe,
} from "./orchestration.ts";
import { WorkerSkillSlugsSchema } from "./role-skills.ts";

export const CUSTOM_RECIPE_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

const BUILT_IN_RECIPE_SET: ReadonlySet<string> = new Set(SQUAD_RECIPES);

export function isBuiltInSquadRecipe(raw: unknown): raw is BuiltInSquadRecipe {
  return typeof raw === "string" && BUILT_IN_RECIPE_SET.has(raw);
}

export function isValidCustomRecipeId(raw: unknown): raw is string {
  return typeof raw === "string" && CUSTOM_RECIPE_ID_RE.test(raw) && !BUILT_IN_RECIPE_SET.has(raw);
}

export function isValidRecipeId(raw: unknown): raw is SquadRecipe {
  return typeof raw === "string" && (BUILT_IN_RECIPE_SET.has(raw) || CUSTOM_RECIPE_ID_RE.test(raw));
}

export function normalizeRecipeId(raw: string | null | undefined): SquadRecipe | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (BUILT_IN_RECIPE_SET.has(lower)) return lower as BuiltInSquadRecipe;
  if (CUSTOM_RECIPE_ID_RE.test(lower)) return lower;
  return undefined;
}

const RecipeScopeEntrySchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((v) => normalizeScopePrefix(v) !== null, {
    message: "Invalid repository-relative scope prefix",
  });

export const SquadRecipeBlueprintStageSchema = z.strictObject({
  enabled: z.boolean(),
  architectProfileId: z.string().trim().regex(PROFILE_ID_RE).nullable().optional(),
  skillSlugs: WorkerSkillSlugsSchema.optional(),
  promptAddendum: z.string().trim().max(2_000).optional(),
});
export type SquadRecipeBlueprintStage = z.infer<typeof SquadRecipeBlueprintStageSchema>;

export const SquadRecipeDefaultContractSchema = z.strictObject({
  verifyCommands: z.array(z.string().trim().min(1).max(240)).max(8).optional(),
  doNotEdit: z.array(RecipeScopeEntrySchema).max(32).optional(),
  acceptance: z.array(z.string().trim().min(1).max(400)).max(6).optional(),
  maxRepairRounds: z.number().int().min(0).max(MAX_REPAIR_ROUNDS_CAP).optional(),
});
export type SquadRecipeDefaultContract = z.infer<typeof SquadRecipeDefaultContractSchema>;

export const SquadRecipeBuildStageSchema = z.strictObject({
  builderProfileId: z.string().trim().regex(PROFILE_ID_RE).nullable().optional(),
  skillSlugs: WorkerSkillSlugsSchema.optional(),
  defaultContract: SquadRecipeDefaultContractSchema.optional(),
  requireVisualReport: z.boolean().optional(),
});
export type SquadRecipeBuildStage = z.infer<typeof SquadRecipeBuildStageSchema>;

export const SquadRecipeVerifyStageSchema = z.strictObject({
  localVerify: z.boolean().default(true),
  blindReview: z.boolean().default(false),
  verifierProfileId: z.string().trim().regex(PROFILE_ID_RE).nullable().optional(),
  rubricAddendum: z.string().trim().max(2_000).optional(),
});
export type SquadRecipeVerifyStage = z.infer<typeof SquadRecipeVerifyStageSchema>;

export const SquadRecipeMatchSchema = z.strictObject({
  repoPatterns: z.array(z.string().trim().min(1).max(256)).max(16).optional(),
  labels: z.array(z.string().trim().min(1).max(64)).max(24).optional(),
  externalRefPrefixes: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  pathsTouched: z.array(RecipeScopeEntrySchema).max(32).optional(),
});
export type SquadRecipeMatch = z.infer<typeof SquadRecipeMatchSchema>;

export const SquadRecipeSpecSchema = z
  .strictObject({
    blueprintStage: SquadRecipeBlueprintStageSchema.optional(),
    buildStage: SquadRecipeBuildStageSchema,
    verifyStage: SquadRecipeVerifyStageSchema.optional(),
    match: SquadRecipeMatchSchema.optional(),
    priority: z.number().int().min(0).max(10_000).default(100),
  })
  .superRefine((val, ctx) => {
    if (
      val.verifyStage?.localVerify === false &&
      (val.buildStage.defaultContract?.verifyCommands?.length ?? 0) > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["verifyStage", "localVerify"],
        message: "verifyStage.localVerify=false cannot be combined with buildStage.defaultContract.verifyCommands",
      });
    }
  });
export type SquadRecipeSpec = z.infer<typeof SquadRecipeSpecSchema>;
export type SquadRecipeSpecInput = z.input<typeof SquadRecipeSpecSchema>;

export const SquadRecipeUpsertSchema = z.strictObject({
  recipeId: z
    .string()
    .trim()
    .toLowerCase()
    .regex(CUSTOM_RECIPE_ID_RE, "recipeId must match /^[a-z0-9][a-z0-9-]{1,47}$/")
    .refine((id) => !BUILT_IN_RECIPE_SET.has(id), {
      message: "recipeId cannot reuse a built-in recipe name",
    }),
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(""),
  spec: SquadRecipeSpecSchema,
  enabled: z.boolean().default(true),
});
export type SquadRecipeUpsert = z.infer<typeof SquadRecipeUpsertSchema>;
export type SquadRecipeUpsertInput = z.input<typeof SquadRecipeUpsertSchema>;
