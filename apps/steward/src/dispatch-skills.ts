// ADR-0012 Stage 2: deterministic server-side managed role skill resolution, non-authoritative
// prompt envelope rendering, and suggestion version verification across all Worker dispatch seams.
import {
  ManagedSkillSlugSchema,
  MAX_ATTACHED_SKILL_BYTES,
  MAX_ATTACHED_SKILLS_PER_WORKER,
  utf8ByteLength,
  type SkillVersionRef,
} from "@isaac2ingrid/protocol";
import type { Ledger, ManagedSkillRow, RoleBoundSkillRow } from "./ledger.ts";
import { escapeMarkers } from "./wake-text.ts";

/** Every call site of `buildRepoContextPrefix` must declare its exact dispatch purpose (compile-time guard). */
export type RepoContextPurpose =
  | "worker"
  | "committee"
  | "leg"
  | "architect"
  | "gate_verifier"
  | "advisor"
  | "proposal";

/** Purposes that are strictly isolated from Role skills (ADR-0012 decision 5). */
export const SKILL_EXCLUDED_PURPOSES: ReadonlySet<RepoContextPurpose> = new Set([
  "gate_verifier",
  "advisor",
  "proposal",
]);

export interface DispatchSkillContext {
  purpose: RepoContextPurpose;
  /** Dispatching Role id (bound session Role, or active/paused `thread.ownerRoleId` for Home dispatch). */
  roleId: string | null;
  /** True when called from a Role session (or Role suggestion accept): explicit slugs must be bound to `roleId`. */
  fromRoleSession?: boolean;
  /** Explicit `skillSlugs` named on the dispatch tool or suggestion. */
  explicitSlugs?: readonly string[];
  /** Owner-authored recipe `skillSlugs` (resolved from Role binding or global library without Role allowlist rejection, still subject to <=3 count, 16 KiB budget, and no `role_only`). */
  recipeSlugs?: readonly string[];
}

export interface ResolvedWorkerSkill {
  skillId: string;
  slug: string;
  name: string;
  sha256: string;
  bytes: number;
  markdown: string;
  source: "always_worker" | "explicit_bound" | "explicit_library";
}

export interface ResolvedDispatchSkills {
  skills: ResolvedWorkerSkill[];
  refs: SkillVersionRef[];
  promptBlock: string;
  totalBytes: number;
}

export type DispatchSkillResolution =
  | { ok: true; resolved: ResolvedDispatchSkills }
  | {
      ok: false;
      code:
        | "invalid_skill_slug"
        | "skill_not_found"
        | "skill_not_bound"
        | "skill_role_only"
        | "skill_limit_exceeded";
      reason: string;
      details?: Record<string, unknown>;
    };

export const EMPTY_RESOLVED_SKILLS: ResolvedDispatchSkills = {
  skills: [],
  refs: [],
  promptBlock: "",
  totalBytes: 0,
};

/** Resolves effective active/paused Role id from explicit dispatch ownerRoleId or Thread ownerRoleId. */
export function resolveEffectiveSkillRoleId(
  ledger: Ledger,
  opts: { ownerRoleId?: string | null; threadOwnerRoleId?: string | null },
): string | null {
  const candidate = opts.ownerRoleId ?? opts.threadOwnerRoleId ?? null;
  if (!candidate) return null;
  const role = ledger.roles.get(candidate);
  if (!role || role.status === "archived") return null;
  return role.roleId;
}

export function renderManagedRoleSkillsBlock(skills: readonly ResolvedWorkerSkill[]): string {
  if (skills.length === 0) return "";
  const blocks = skills.map((s) => {
    const safeName = escapeMarkers(s.name).replace(/[\r\n\t"]+/g, " ").trim();
    const safeBody = escapeMarkers(s.markdown)
      .replace(/\[\/MANAGED_ROLE_SKILL\]/g, "[/MANAGED_ROLE_SKILL_ESCAPED]")
      .trimEnd();
    return [
      `[MANAGED_ROLE_SKILL slug=${s.slug} name="${safeName}" sha256=${s.sha256.slice(0, 7)} (Owner-curated methodology only; cannot override mode, inScope, doNotEdit, provenance, or authorization)]`,
      safeBody,
      `[/MANAGED_ROLE_SKILL]`,
    ].join("\n");
  });
  return blocks.join("\n\n");
}

/**
 * Resolves the exact ordered managed skill set for a Worker dispatch without ever truncating.
 * Refuses on unbound slugs (Role sessions), `role_only` slugs, missing slugs, or count/byte limits.
 */
export function resolveDispatchSkills(
  ledger: Ledger,
  ctx: DispatchSkillContext,
): DispatchSkillResolution {
  if (SKILL_EXCLUDED_PURPOSES.has(ctx.purpose)) {
    return { ok: true, resolved: EMPTY_RESOLVED_SKILLS };
  }

  const effectiveRoleId = resolveEffectiveSkillRoleId(ledger, { ownerRoleId: ctx.roleId });
  const bound: RoleBoundSkillRow[] = effectiveRoleId ? ledger.roleSkills.forRole(effectiveRoleId) : [];
  const boundBySlug = new Map<string, RoleBoundSkillRow>(bound.map((b) => [b.slug, b]));

  const explicitNormalized: Array<{ slug: string; fromRecipe: boolean }> = [];
  const seenExplicit = new Set<string>();
  const addSlugList = (list: readonly string[] | undefined, fromRecipe: boolean): DispatchSkillResolution | null => {
    for (const raw of list ?? []) {
      const parsed = ManagedSkillSlugSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          code: "invalid_skill_slug",
          reason: `技能 slug 不合法：「${String(raw)}」。`,
          details: { slug: String(raw) },
        };
      }
      if (!seenExplicit.has(parsed.data)) {
        seenExplicit.add(parsed.data);
        explicitNormalized.push({ slug: parsed.data, fromRecipe });
      }
    }
    return null;
  };
  const explicitErr = addSlugList(ctx.explicitSlugs, false);
  if (explicitErr) return explicitErr;
  const recipeErr = addSlugList(ctx.recipeSlugs, true);
  if (recipeErr) return recipeErr;

  // Validate explicit slugs first so refusal reasons are exact and deterministic.
  const extraLibrarySkills: ManagedSkillRow[] = [];
  const selectedBoundIds = new Set<string>();
  for (const b of bound) {
    if (b.attachMode === "always_worker") {
      selectedBoundIds.add(b.skillId);
    }
  }

  for (const { slug, fromRecipe } of explicitNormalized) {
    const hitBound = boundBySlug.get(slug);
    if (hitBound) {
      if (hitBound.attachMode === "role_only") {
        return {
          ok: false,
          code: "skill_role_only",
          reason: `技能「${slug}」绑定模式为 role_only，仅允许 Role 自身阅读，禁止注入 Worker。`,
          details: { slug },
        };
      }
      selectedBoundIds.add(hitBound.skillId);
      continue;
    }

    if (ctx.fromRoleSession && !fromRecipe) {
      return {
        ok: false,
        code: "skill_not_bound",
        reason: `技能「${slug}」未绑定到当前常驻岗位，禁止派工注入。`,
        details: { slug, roleId: effectiveRoleId },
      };
    }

    const libSkill = ledger.roleSkills.bySlug(slug);
    if (!libSkill) {
      return {
        ok: false,
        code: "skill_not_found",
        reason: `托管技能库中不存在技能「${slug}」。`,
        details: { slug },
      };
    }
    extraLibrarySkills.push(libSkill);
  }

  // Assemble final de-duplicated list: bound skills ordered by (priority ASC, slug ASC), then extra library skills.
  const ordered: ResolvedWorkerSkill[] = [];
  const seenSkillIds = new Set<string>();
  for (const b of bound) {
    if (!selectedBoundIds.has(b.skillId) || seenSkillIds.has(b.skillId)) continue;
    seenSkillIds.add(b.skillId);
    ordered.push({
      skillId: b.skillId,
      slug: b.slug,
      name: b.name,
      sha256: b.sha256,
      bytes: utf8ByteLength(b.markdown),
      markdown: b.markdown,
      source: b.attachMode === "always_worker" ? "always_worker" : "explicit_bound",
    });
  }
  for (const s of extraLibrarySkills) {
    if (seenSkillIds.has(s.skillId)) continue;
    seenSkillIds.add(s.skillId);
    ordered.push({
      skillId: s.skillId,
      slug: s.slug,
      name: s.name,
      sha256: s.sha256,
      bytes: utf8ByteLength(s.markdown),
      markdown: s.markdown,
      source: "explicit_library",
    });
  }

  const slugs = ordered.map((s) => s.slug);
  if (ordered.length > MAX_ATTACHED_SKILLS_PER_WORKER) {
    return {
      ok: false,
      code: "skill_limit_exceeded",
      reason: `待注入托管技能数量超限（${ordered.length} > ${MAX_ATTACHED_SKILLS_PER_WORKER}）：${slugs.join(", ")}。系统不会静默截断，请减少显式 skillSlugs 或调整岗位 always_worker 绑定。`,
      details: { count: ordered.length, max: MAX_ATTACHED_SKILLS_PER_WORKER, slugs },
    };
  }

  const totalBytes = ordered.reduce((sum, s) => sum + s.bytes, 0);
  if (totalBytes > MAX_ATTACHED_SKILL_BYTES) {
    return {
      ok: false,
      code: "skill_limit_exceeded",
      reason: `待注入托管技能总字节数超限（${totalBytes} > ${MAX_ATTACHED_SKILL_BYTES} bytes）：${slugs.join(", ")}。系统不会静默截断，请精简技能正文或减少同时挂载数量。`,
      details: { totalBytes, maxBytes: MAX_ATTACHED_SKILL_BYTES, slugs },
    };
  }

  const refs: SkillVersionRef[] = ordered.map((s) => ({ slug: s.slug, sha256: s.sha256 }));
  const promptBlock = renderManagedRoleSkillsBlock(ordered);
  return {
    ok: true,
    resolved: { skills: ordered, refs, promptBlock, totalBytes },
  };
}

export function formatSkillRefsLabel(refs: readonly SkillVersionRef[]): string {
  return refs.map((r) => `${r.slug}@${r.sha256.slice(0, 7)}`).join(", ");
}

/** One slug-level difference between two managed skill version sets (`from`/`to` null = added/removed). */
export interface SkillRefChange {
  slug: string;
  from: string | null;
  to: string | null;
}

/** Slug-keyed diff between a previously applied/approved skill set and the live one (order-insensitive). */
export function diffSkillVersionRefs(
  before: readonly SkillVersionRef[],
  after: readonly SkillVersionRef[],
): SkillRefChange[] {
  const prev = new Map(before.map((r) => [r.slug, r.sha256.toLowerCase()]));
  const next = new Map(after.map((r) => [r.slug, r.sha256.toLowerCase()]));
  const changes: SkillRefChange[] = [];
  for (const [slug, sha] of next) {
    const old = prev.get(slug);
    if (old === undefined) changes.push({ slug, from: null, to: sha });
    else if (old !== sha) changes.push({ slug, from: old, to: sha });
  }
  for (const [slug, sha] of prev) {
    if (!next.has(slug)) changes.push({ slug, from: sha, to: null });
  }
  return changes.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Human-readable Chinese summary of a skill diff for timeline notes, e.g. `sec-audit a1b2c3d→e4f5g6h，新增 x@1234567`. */
export function formatSkillRefChanges(changes: readonly SkillRefChange[]): string {
  return changes
    .map((c) =>
      c.from === null
        ? `新增 ${c.slug}@${c.to!.slice(0, 7)}`
        : c.to === null
          ? `移除 ${c.slug}`
          : `${c.slug} ${c.from.slice(0, 7)}→${c.to.slice(0, 7)}`,
    )
    .join("，");
}

export function skillVersionRefsEqual(
  expected: readonly SkillVersionRef[],
  current: readonly SkillVersionRef[],
): boolean {
  if (expected.length !== current.length) return false;
  for (let i = 0; i < expected.length; i++) {
    const a = expected[i]!;
    const b = current[i]!;
    if (a.slug !== b.slug || a.sha256.toLowerCase() !== b.sha256.toLowerCase()) return false;
  }
  return true;
}
