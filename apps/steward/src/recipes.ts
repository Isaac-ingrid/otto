// ADR-0034 Decisions 2 & 3: Ledger-backed declarative SquadRecipe store (`sh_squad_recipe`),
// built-in recipe definitions over Otto's fixed three-stage skeleton, deterministic auto-selection
// by `match` rules + priority, and contract merging.
import {
  isBuiltInSquadRecipe,
  matchesRepoPattern,
  matchesScopeEntry,
  MAX_REPAIR_ROUNDS_CAP,
  normalizeRecipeId,
  normalizeRemoteSlug,
  SQUAD_RECIPES,
  SquadRecipeSpecSchema,
  SquadRecipeUpsertSchema,
  type BuiltInSquadRecipe,
  type SquadRecipe,
  type SquadRecipeSpec,
  type SquadRecipeUpsertInput,
  type WorkerContract,
} from "@isaac2ingrid/protocol";
import type { SqlExecutor } from "./schema.ts";

export interface SquadRecipeRow {
  recipeId: string;
  label: string;
  description: string;
  spec: SquadRecipeSpec;
  enabled: boolean;
  builtIn: boolean;
  updatedAt: number;
}

export const BUILT_IN_RECIPE_SPECS: Readonly<Record<BuiltInSquadRecipe, SquadRecipeSpec>> = Object.freeze({
  "solo-fast": {
    buildStage: {},
    verifyStage: { localVerify: true, blindReview: false },
    priority: 0,
  },
  "gated-standard": {
    buildStage: {},
    verifyStage: { localVerify: true, blindReview: true },
    priority: 0,
  },
  "blueprint-first": {
    blueprintStage: { enabled: true },
    buildStage: {},
    verifyStage: { localVerify: true, blindReview: true },
    priority: 0,
  },
});

export const BUILT_IN_RECIPE_ROWS: ReadonlyArray<SquadRecipeRow> = Object.freeze([
  {
    recipeId: "solo-fast",
    label: "Solo Fast",
    description: "Direct builder execution with local deterministic verification only.",
    spec: BUILT_IN_RECIPE_SPECS["solo-fast"],
    enabled: true,
    builtIn: true,
    updatedAt: 0,
  },
  {
    recipeId: "gated-standard",
    label: "Gated Standard",
    description: "Builder execution with local verification plus heterogeneous cross-engine blind review.",
    spec: BUILT_IN_RECIPE_SPECS["gated-standard"],
    enabled: true,
    builtIn: true,
    updatedAt: 0,
  },
  {
    recipeId: "blueprint-first",
    label: "Blueprint First",
    description: "Read-only architect blueprint followed by builder execution and cross-engine blind review.",
    spec: BUILT_IN_RECIPE_SPECS["blueprint-first"],
    enabled: true,
    builtIn: true,
    updatedAt: 0,
  },
]);

function parseSpecJson(raw: unknown): SquadRecipeSpec | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = SquadRecipeSpecSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function viewRecipeRow(row: Record<string, unknown>): SquadRecipeRow | null {
  const spec = parseSpecJson(row.specJson);
  if (!spec) return null;
  return {
    recipeId: String(row.recipeId),
    label: String(row.label ?? row.recipeId),
    description: String(row.description ?? ""),
    spec,
    enabled: Number(row.enabled ?? 1) === 1,
    builtIn: false,
    updatedAt: Number(row.updatedAt ?? 0),
  };
}

export type SquadRecipeStoreErrorCode =
  | "invalid_recipe"
  | "builtin_immutable"
  | "recipe_not_found"
  | "recipe_in_use";

export class SquadRecipeStoreError extends Error {
  readonly code: SquadRecipeStoreErrorCode;
  readonly issues?: string[];

  constructor(code: SquadRecipeStoreErrorCode, issues?: string[]) {
    super(code);
    this.code = code;
    this.issues = issues;
  }
}

export function createSquadRecipeStore(deps: {
  sql: SqlExecutor;
  tx: <T>(fn: () => T) => T;
  now: () => number;
}) {
  const { sql, tx, now } = deps;

  const getCustom = (recipeId: string): SquadRecipeRow | null => {
    const clean = recipeId.trim().toLowerCase();
    if (!clean || isBuiltInSquadRecipe(clean)) return null;
    const row = sql<Record<string, unknown>>`
      SELECT * FROM sh_squad_recipe WHERE recipeId = ${clean} LIMIT 1
    `[0];
    return row ? viewRecipeRow(row) : null;
  };

  return {
    get(recipeId: string): SquadRecipeRow | null {
      const clean = recipeId.trim().toLowerCase();
      const builtIn = BUILT_IN_RECIPE_ROWS.find((r) => r.recipeId === clean);
      if (builtIn) return builtIn;
      return getCustom(clean);
    },

    /** Resolves an active recipe spec for built-ins or enabled custom `sh_squad_recipe` rows. */
    resolveSpec(recipeId: string | null | undefined, opts?: { includeDisabled?: boolean }): SquadRecipeSpec | null {
      if (!recipeId) return null;
      const clean = recipeId.trim().toLowerCase();
      if (isBuiltInSquadRecipe(clean)) {
        return BUILT_IN_RECIPE_SPECS[clean];
      }
      const row = getCustom(clean);
      if (!row) return null;
      if (!opts?.includeDisabled && !row.enabled) return null;
      return row.spec;
    },

    list(opts?: { enabledOnly?: boolean; includeBuiltIns?: boolean }): SquadRecipeRow[] {
      const custom = sql<Record<string, unknown>>`
        SELECT * FROM sh_squad_recipe ORDER BY recipeId ASC
      `
        .map(viewRecipeRow)
        .filter((r): r is SquadRecipeRow => r !== null)
        .filter((r) => (!opts?.enabledOnly ? true : r.enabled));
      if (opts?.includeBuiltIns) {
        return [...BUILT_IN_RECIPE_ROWS, ...custom];
      }
      return custom;
    },

    upsert(rawInput: SquadRecipeUpsertInput | Record<string, unknown>): SquadRecipeRow {
      const parsed = SquadRecipeUpsertSchema.safeParse(rawInput);
      if (!parsed.success) {
        const isBuiltInCollision = parsed.error.issues.some((i) => i.message.includes("built-in"));
        throw new SquadRecipeStoreError(
          isBuiltInCollision ? "builtin_immutable" : "invalid_recipe",
          parsed.error.issues.map((i) => `${i.path.join(".") || "recipe"}: ${i.message}`),
        );
      }
      const data = parsed.data;
      return tx(() => {
        const ts = now();
        sql`
          INSERT INTO sh_squad_recipe (recipeId, label, description, specJson, enabled, updatedAt)
          VALUES (
            ${data.recipeId},
            ${data.label},
            ${data.description},
            ${JSON.stringify(data.spec)},
            ${data.enabled ? 1 : 0},
            ${ts}
          )
          ON CONFLICT(recipeId) DO UPDATE SET
            label = excluded.label,
            description = excluded.description,
            specJson = excluded.specJson,
            enabled = excluded.enabled,
            updatedAt = excluded.updatedAt
        `;
        return getCustom(data.recipeId)!;
      });
    },

    setEnabled(recipeId: string, enabled: boolean): SquadRecipeRow {
      const clean = recipeId.trim().toLowerCase();
      if (isBuiltInSquadRecipe(clean)) {
        throw new SquadRecipeStoreError("builtin_immutable");
      }
      const existing = getCustom(clean);
      if (!existing) {
        throw new SquadRecipeStoreError("recipe_not_found");
      }
      sql`UPDATE sh_squad_recipe SET enabled = ${enabled ? 1 : 0}, updatedAt = ${now()} WHERE recipeId = ${clean}`;
      return getCustom(clean)!;
    },

    remove(recipeId: string): boolean {
      const clean = recipeId.trim().toLowerCase();
      if (isBuiltInSquadRecipe(clean)) {
        throw new SquadRecipeStoreError("builtin_immutable");
      }
      const inUse =
        sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM sh_worker
          WHERE recipe = ${clean}
            AND (
              state IN ('queued', 'starting', 'running', 'recovering')
              OR gateStatus IN ('checking_local', 'pending_review', 'repairing', 'escalated')
            )
        `[0]?.n ?? 0;
      const inPendingPipeline =
        sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM sh_parallel_group
          WHERE status = 'awaiting_architect'
            AND pendingLegsJson IS NOT NULL
            AND pendingLegsJson LIKE ${`%"recipe":"${clean}"%`}
        `[0]?.n ?? 0;
      if (inUse > 0 || inPendingPipeline > 0) {
        throw new SquadRecipeStoreError("recipe_in_use");
      }
      sql`DELETE FROM sh_squad_recipe WHERE recipeId = ${clean}`;
      return sql<{ n: number }>`SELECT changes() AS n`[0]!.n > 0;
    },
  };
}

export type SquadRecipeStore = ReturnType<typeof createSquadRecipeStore>;

export interface RecipeDispatchContext {
  explicitRecipe?: string | null;
  repoId?: string | null;
  repoSlugs?: ReadonlyArray<string>;
  threadLabels?: ReadonlyArray<string>;
  externalRef?: string | null;
  inScopePaths?: ReadonlyArray<string>;
}

export type RecipeSelectionResult =
  | { ok: false; error: string }
  | {
      ok: true;
      recipeId: SquadRecipe | undefined;
      spec: SquadRecipeSpec | null;
      source: "explicit" | "auto" | "default";
      reason: string | null;
    };

function normalizePathPattern(raw: string): string | null {
  let clean = raw.trim().replace(/\\/g, "/");
  if (!clean || clean.length > 256 || clean.includes("\0")) return null;
  if (clean.startsWith("/") || /^[a-zA-Z]:/.test(clean)) return null;
  while (clean.startsWith("./")) clean = clean.slice(2);
  return clean || null;
}

function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (/[.+?^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

/**
 * Accurate `pathsTouched` matcher for `SquadRecipeSpec.match.pathsTouched`.
 * Unlike `scopesOverlap` (which intentionally over-approximates write collisions), concrete files
 * like `README.md` or `src/backend.ts` never falsely match wildcard patterns like `*.sql` or `src/*.tsx`.
 */
export function matchesTouchedPath(inScopeEntry: string, pattern: string): boolean {
  const scope = normalizePathPattern(inScopeEntry);
  const pat = normalizePathPattern(pattern);
  if (!scope || !pat) return false;

  const patDir = pat.endsWith("/**")
    ? pat.slice(0, -2)
    : pat.endsWith("/*")
      ? pat.slice(0, -1)
      : pat.endsWith("/")
        ? pat
        : null;

  if (!scope.includes("*") && !scope.endsWith("/")) {
    if (pat.includes("*")) {
      return globToRegExp(pat).test(scope) || matchesScopeEntry(scope, pat);
    }
    return matchesScopeEntry(scope, pat);
  }

  const scopeDir = scope.endsWith("/**")
    ? scope.slice(0, -2)
    : scope.endsWith("/*")
      ? scope.slice(0, -1)
      : scope.endsWith("/")
        ? scope
        : null;

  if (scopeDir !== null) {
    if (patDir !== null) {
      return scopeDir === patDir || scopeDir.startsWith(patDir);
    }
    if (!pat.includes("*")) {
      return scopeDir === `${pat}/` || scopeDir.startsWith(`${pat}/`);
    }
    return scope === pat;
  }

  if (scope === pat) return true;
  if (patDir !== null) return scope.startsWith(patDir);
  if (!pat.includes("*")) return scope.startsWith(`${pat}/`);
  const scopeSuffix = scope.slice(scope.lastIndexOf("*") + 1);
  const patSuffix = pat.slice(pat.lastIndexOf("*") + 1);
  if (patSuffix && scopeSuffix !== patSuffix) return false;
  const scopePre = scope.slice(0, scope.indexOf("*"));
  const patPre = pat.slice(0, pat.indexOf("*"));
  return scopePre.startsWith(patPre);
}

/** Matches a canonical `owner/repo` slug OR single-segment local repo name/id against `repoPatterns`. */
export function matchesRecipeRepoPattern(candidate: string, pattern: string): boolean {
  const cleanCand = candidate.trim().replace(/\\/g, "/").toLowerCase();
  const cleanPat = pattern.trim().replace(/\\/g, "/").toLowerCase();
  if (!cleanCand || !cleanPat) return false;
  if (cleanPat === "*") return true;
  if (matchesRepoPattern(cleanCand, cleanPat)) return true;
  // Support single-segment local repo names/ids when pattern has no `/` (e.g. `otto`, `web-*`).
  if (!cleanPat.includes("/")) {
    const baseName = cleanCand.includes("/") ? cleanCand.slice(cleanCand.lastIndexOf("/") + 1) : cleanCand;
    const escaped = cleanPat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
    return new RegExp(`^${escaped}$`).test(baseName);
  }
  return false;
}

/** Shared helper for collecting repo slugs across dispatch & parallel-group recipe matching. */
export function collectRepoSlugsForMatch(
  repos: { remotesFor(repoId: string): string[] },
  rows: ReadonlyArray<{ repoId: string; repoName?: string }>,
): string[] {
  const slugSet = new Set<string>();
  for (const row of rows) {
    if (row.repoName) slugSet.add(row.repoName.trim().replace(/\\/g, "/"));
    if (row.repoId) slugSet.add(row.repoId.trim().replace(/\\/g, "/"));
    for (const remote of repos.remotesFor(row.repoId)) {
      const norm = normalizeRemoteSlug(remote);
      if (norm) slugSet.add(norm);
    }
  }
  return [...slugSet];
}

/** Case-insensitively merges caller & recipe skill slugs WITHOUT silently truncating >3 items. */
export function mergeRecipeSkillSlugs(
  explicitSlugs?: ReadonlyArray<string>,
  recipeSlugs?: ReadonlyArray<string>,
): string[] | undefined {
  if (!recipeSlugs || recipeSlugs.length === 0) {
    return explicitSlugs ? [...explicitSlugs] : undefined;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...(explicitSlugs ?? []), ...recipeSlugs]) {
    const clean = raw.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.length > 0 ? out : undefined;
}

function evaluateRecipeMatch(
  recipe: SquadRecipeRow,
  ctx: RecipeDispatchContext,
): { matched: boolean; specificity: number; reasons: string[] } {
  const m = recipe.spec.match;
  if (!m) return { matched: false, specificity: 0, reasons: [] };

  const hasRepo = Array.isArray(m.repoPatterns) && m.repoPatterns.length > 0;
  const hasLabels = Array.isArray(m.labels) && m.labels.length > 0;
  const hasRef = Array.isArray(m.externalRefPrefixes) && m.externalRefPrefixes.length > 0;
  const hasPaths = Array.isArray(m.pathsTouched) && m.pathsTouched.length > 0;
  if (!hasRepo && !hasLabels && !hasRef && !hasPaths) {
    return { matched: false, specificity: 0, reasons: [] };
  }

  const reasons: string[] = [];
  let specificity = 0;

  if (hasRepo) {
    const candidates = [
      ...(ctx.repoSlugs ?? []),
      ...(ctx.repoId ? [ctx.repoId] : []),
    ]
      .map((s) => s.trim())
      .filter(Boolean);
    const hitPattern = m.repoPatterns!.find((pat) => candidates.some((slug) => matchesRecipeRepoPattern(slug, pat)));
    if (!hitPattern) return { matched: false, specificity: 0, reasons: [] };
    specificity += 1;
    reasons.push(`repo=${hitPattern}`);
  }

  if (hasLabels) {
    const labelSet = new Set((ctx.threadLabels ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean));
    const hitLabel = m.labels!.find((want) => labelSet.has(want.trim().toLowerCase()));
    if (!hitLabel) return { matched: false, specificity: 0, reasons: [] };
    specificity += 1;
    reasons.push(`label=${hitLabel}`);
  }

  if (hasRef) {
    const refLower = (ctx.externalRef ?? "").trim().toLowerCase();
    const hitPrefix = refLower
      ? m.externalRefPrefixes!.find((prefix) => refLower.startsWith(prefix.trim().toLowerCase()))
      : undefined;
    if (!hitPrefix) return { matched: false, specificity: 0, reasons: [] };
    specificity += 1;
    reasons.push(`externalRef=${hitPrefix}`);
  }

  if (hasPaths) {
    const paths = (ctx.inScopePaths ?? []).map((p) => p.trim()).filter(Boolean);
    const hitPath = m.pathsTouched!.find((pat) => paths.some((p) => matchesTouchedPath(p, pat)));
    if (!hitPath) return { matched: false, specificity: 0, reasons: [] };
    specificity += 1;
    reasons.push(`path=${hitPath}`);
  }

  return { matched: true, specificity, reasons };
}

/**
 * ADR-0034 Decision 3: Deterministic recipe resolution at dispatch time.
 * - Explicit recipe always wins (must be a built-in or an enabled custom recipe).
 * - Otherwise picks the highest-priority enabled custom recipe whose `match` criteria all match;
 *   tie-breaks deterministically by higher specificity (more matched dimensions), then `recipeId` ASC.
 */
export function selectRecipeForDispatch(
  store: SquadRecipeStore,
  ctx: RecipeDispatchContext,
): RecipeSelectionResult {
  if (ctx.explicitRecipe !== undefined && ctx.explicitRecipe !== null && ctx.explicitRecipe.trim() !== "") {
    const norm = normalizeRecipeId(ctx.explicitRecipe);
    if (!norm) {
      return { ok: false, error: `未知或不合法的配方 ID「${ctx.explicitRecipe}」` };
    }
    const spec = store.resolveSpec(norm);
    if (!spec) {
      return { ok: false, error: `配方「${norm}」不存在或已停用` };
    }
    return { ok: true, recipeId: norm, spec, source: "explicit", reason: "explicit" };
  }

  const enabled = store.list({ enabledOnly: true });
  const matched: Array<{ row: SquadRecipeRow; specificity: number; reasons: string[] }> = [];
  for (const row of enabled) {
    const res = evaluateRecipeMatch(row, ctx);
    if (res.matched) {
      matched.push({ row, specificity: res.specificity, reasons: res.reasons });
    }
  }
  if (matched.length === 0) {
    return { ok: true, recipeId: undefined, spec: null, source: "default", reason: null };
  }

  matched.sort((a, b) => {
    const prioDiff = (b.row.spec.priority ?? 100) - (a.row.spec.priority ?? 100);
    if (prioDiff !== 0) return prioDiff;
    const specDiff = b.specificity - a.specificity;
    if (specDiff !== 0) return specDiff;
    return a.row.recipeId.localeCompare(b.row.recipeId);
  });

  const winner = matched[0]!;
  return {
    ok: true,
    recipeId: winner.row.recipeId,
    spec: winner.row.spec,
    source: "auto",
    reason: winner.reasons.join(", "),
  };
}

/**
 * Merges a custom recipe's `buildStage.defaultContract` & `requireVisualReport` as defaults under
 * an explicit `WorkerContract`. Explicit caller fields always win; `maxRepairRounds` is clamped to `3`.
 */
export function mergeRecipeIntoContract(
  spec: SquadRecipeSpec | null | undefined,
  explicitContract?: WorkerContract,
): WorkerContract | undefined {
  if (!spec) return explicitContract;
  const def = spec.buildStage.defaultContract;
  const requireVisual = spec.buildStage.requireVisualReport;
  const localVerifyEnabled = spec.verifyStage?.localVerify !== false;
  if (!def && requireVisual === undefined) return explicitContract;

  const merged: WorkerContract = { ...(explicitContract ?? {}) };
  if (localVerifyEnabled && !merged.verifyCommands && def?.verifyCommands && def.verifyCommands.length > 0) {
    merged.verifyCommands = [...def.verifyCommands];
  }
  if (def?.doNotEdit && def.doNotEdit.length > 0) {
    // Review S19: place recipe-mandated `doNotEdit` prefixes FIRST (fail-closed) so a caller passing
    // 32 entries can never silently evict protected paths required by the recipe.
    const combined = [...new Set([...def.doNotEdit, ...(merged.doNotEdit ?? [])])].slice(0, 32);
    merged.doNotEdit = combined;
  }
  if (!merged.acceptance && def?.acceptance && def.acceptance.length > 0) {
    merged.acceptance = [...def.acceptance];
  }
  if (merged.maxRepairRounds === undefined && def?.maxRepairRounds !== undefined) {
    merged.maxRepairRounds = Math.min(MAX_REPAIR_ROUNDS_CAP, Math.max(0, Math.trunc(def.maxRepairRounds)));
  }
  if (merged.requireVisualReport === undefined && requireVisual === true) {
    merged.requireVisualReport = true;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export { SQUAD_RECIPES };
