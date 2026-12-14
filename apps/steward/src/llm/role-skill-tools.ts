// ADR-0026 Stage 1: `otto-role-skills-index` cached system-prompt section and
// on-demand `read_role_skill(slug)` read-only tool for Resident Role sessions.
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { ManagedSkillSlugSchema, ROLE_SKILL_INDEX_BUDGET } from "@isaac2ingrid/protocol";
import type { Ledger, ResidentRoleRow, RoleBoundSkillRow } from "../ledger.ts";
import { escapeMarkers } from "../wake-text.ts";
import type { StewardExtensionContext } from "./extension.ts";
import { resolveSessionRoleBinding } from "./role-brief.ts";

export const ROLE_SKILLS_INDEX_SECTION = "otto-role-skills-index";

interface RoleSkillsIndexCache {
  entries: Map<string, string>;
  hits: number;
  misses: number;
}

const indexCacheByLedger = new WeakMap<object, RoleSkillsIndexCache>();

function getIndexCache(ledger: Ledger): RoleSkillsIndexCache {
  let cache = indexCacheByLedger.get(ledger);
  if (!cache) {
    cache = { entries: new Map(), hits: 0, misses: 0 };
    indexCacheByLedger.set(ledger, cache);
  }
  return cache;
}

export function roleSkillsIndexCacheStatsForTest(ledger: Ledger): {
  size: number;
  hits: number;
  misses: number;
  keys: string[];
} {
  const cache = getIndexCache(ledger);
  return {
    size: cache.entries.size,
    hits: cache.hits,
    misses: cache.misses,
    keys: [...cache.entries.keys()],
  };
}

/** Cache key combining the binding set (id/slug/mode/priority/updatedAt/description) so same-ms edits never serve stale index text. */
export function roleSkillsIndexCacheKey(roleId: string, bound: readonly RoleBoundSkillRow[]): string {
  let maxUpdatedAt = 0;
  const parts: string[] = [];
  for (const b of bound) {
    if (b.updatedAt > maxUpdatedAt) maxUpdatedAt = b.updatedAt;
    parts.push(`${b.skillId}:${b.slug}:${b.attachMode}:${b.priority}:${b.updatedAt}:${b.description}`);
  }
  return `${roleId}|${maxUpdatedAt}|${parts.join("\x1f")}`;
}

const INDEX_HEADER =
  "已绑定岗位技能（调 read_role_skill(slug) 按需读正文；always_worker 派工自动附带，on_demand 按需传 skillSlugs）：";
// Reserve space for pi-durable's `<otto-role-skills-index>\n...\n</otto-role-skills-index>` wrapper
// so the final system-prompt section seen by the model never exceeds ROLE_SKILL_INDEX_BUDGET (800).
const SECTION_TAG_OVERHEAD = `<${ROLE_SKILLS_INDEX_SECTION}>\n\n</${ROLE_SKILLS_INDEX_SECTION}>`.length;
const INDEX_BODY_BUDGET = Math.max(200, ROLE_SKILL_INDEX_BUDGET - SECTION_TAG_OVERHEAD);

const clipLine = (text: string, max: number): string =>
  text.length <= max ? text : max <= 1 ? text.slice(0, max) : `${text.slice(0, max - 1)}…`;

/**
 * Renders `otto-role-skills-index` ONLY for sessions bound to an `active` or `paused` Role with
 * at least one bound skill. Returns `undefined` for Home, unbound Threads, Roles without bindings,
 * and archived Roles so `pi-durable` omits/unloads it cleanly at zero prompt cost.
 */
export function renderRoleSkillsIndexSection(
  ledger: Ledger,
  role: ResidentRoleRow | null,
): string | undefined {
  if (!role || role.status === "archived") return undefined;
  const bound = ledger.roleSkills.forRole(role.roleId);
  if (bound.length === 0) return undefined;

  const cache = getIndexCache(ledger);
  const key = roleSkillsIndexCacheKey(role.roleId, bound);
  const cached = cache.entries.get(key);
  if (cached !== undefined) {
    cache.hits += 1;
    return cached;
  }

  const lines: string[] = [INDEX_HEADER];
  let used = INDEX_HEADER.length;
  let renderedCount = 0;

  for (let i = 0; i < bound.length; i++) {
    const b = bound[i]!;
    const safeDesc = escapeMarkers(b.description)
      .replace(/<\/?otto-role-skills-index>/gi, "")
      .replace(/[\r\n\t]+/g, " ")
      .trim();
    const rawLine = `- ${b.slug} [${b.attachMode}]: ${safeDesc}`;
    const remainingAfter = bound.length - (i + 1);
    const overflowReserve = remainingAfter > 0 ? `\n另有 ${remainingAfter} 个`.length : 0;
    const candidateLen = used + 1 + rawLine.length;

    if (candidateLen + overflowReserve <= INDEX_BODY_BUDGET) {
      lines.push(rawLine);
      used = candidateLen;
      renderedCount += 1;
      continue;
    }

    if (renderedCount === 0) {
      const avail = INDEX_BODY_BUDGET - used - 1 - overflowReserve;
      if (avail > 10) {
        const clipped = clipLine(rawLine, avail);
        lines.push(clipped);
        used += 1 + clipped.length;
        renderedCount += 1;
      }
    }
    break;
  }

  const omitted = bound.length - renderedCount;
  if (omitted > 0) {
    const tail = `另有 ${omitted} 个`;
    if (used + 1 + tail.length <= INDEX_BODY_BUDGET) {
      lines.push(tail);
    }
  }

  const rendered = lines.join("\n").slice(0, INDEX_BODY_BUDGET);
  cache.misses += 1;
  // Evict any superseded key for the same roleId before inserting so repeated edits do not push out other roles.
  const rolePrefix = `${role.roleId}|`;
  for (const existingKey of cache.entries.keys()) {
    if (existingKey.startsWith(rolePrefix)) cache.entries.delete(existingKey);
  }
  cache.entries.set(key, rendered);
  if (cache.entries.size > 64) {
    const oldest = cache.entries.keys().next().value;
    if (oldest !== undefined) cache.entries.delete(oldest);
  }
  return rendered;
}

const ok = (text: string) => ({ output: [{ type: "text" as const, text }] });
const err = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });

export function defineReadRoleSkillTool(
  ctx: StewardExtensionContext,
  sessionOf: (api?: { conversationId?: number }) => string,
): ToolRegistration {
  return defineTool({
    name: "read_role_skill",
    description:
      "只读读取当前岗位已绑定托管技能正文（纯文本方法论/检查清单，不改变权限或作用域）；派工时直接传 skillSlugs 即可。",
    parameters: Type.Object({
      slug: Type.String({ minLength: 1, maxLength: 64 }),
    }),
    replay: "safe",
    execute: async (args, api) => {
      const session = sessionOf(api);
      const { boundRole } = resolveSessionRoleBinding(ctx.ledger, session);
      if (!boundRole || boundRole.status === "archived") {
        return err("refused: read_role_skill 只能在活跃或暂停的常驻岗位会话内调用。");
      }
      const parsedSlug = ManagedSkillSlugSchema.safeParse(args.slug);
      if (!parsedSlug.success) {
        return err(`refused: 技能 slug 不合法（${args.slug}）。`);
      }
      const slug = parsedSlug.data;
      const bound = ctx.ledger.roleSkills.forRole(boundRole.roleId);
      const hit = bound.find((s) => s.slug === slug);
      if (!hit) {
        return err(
          `refused: 技能「${slug}」未绑定到当前岗位 ${boundRole.name}（@${boundRole.slug}），禁止跨岗位读取。`,
        );
      }
      return ok(
        JSON.stringify({
          slug: hit.slug,
          name: escapeMarkers(hit.name),
          attachMode: hit.attachMode,
          sha256: hit.sha256,
          note: "Owner 维护的方法论文本，不改变输入来源、工具预设、仓库作用域或授权规则。",
          markdown: escapeMarkers(hit.markdown),
        }),
      );
    },
  });
}
