// ADR-0026 Stage 1: owner-curated managed skill library (`sh_managed_skill`) and
// Role-to-skill bindings (`sh_role_skill_binding`) with SHA-256 CAS and secret preflight.
import { createHash } from "node:crypto";
import {
  containsManagedSkillSecret,
  MANAGED_SKILL_MAX_BYTES,
  ManagedSkillRemoveSchema,
  ManagedSkillUpsertSchema,
  MAX_SKILLS_PER_ROLE,
  normalizeManagedSkillMarkdown,
  RoleSkillBindingsSetSchema,
  ulid,
  utf8ByteLength,
  type ManagedSkillUpsert,
  type RoleSkillAttachMode,
  type RoleSkillBindingInput,
  type RoleStatus,
} from "@isaac2ingrid/protocol";
import type { LedgerSql } from "./ledger-types.ts";

export type RoleSkillStoreErrorCode =
  | "skill_not_found"
  | "role_not_found"
  | "role_archived"
  | "slug_conflict"
  | "sha256_conflict"
  | "secret_detected"
  | "skill_in_use"
  | "max_skills_exceeded"
  | "too_large"
  | "invalid_input";

export class RoleSkillStoreError extends Error {
  readonly code: RoleSkillStoreErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(code: RoleSkillStoreErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export interface ManagedSkillSummaryRow {
  skillId: string;
  slug: string;
  name: string;
  description: string;
  bytes: number;
  sha256: string;
  createdAt: number;
  updatedAt: number;
}

export interface ManagedSkillRow extends ManagedSkillSummaryRow {
  markdown: string;
}

export interface RoleSkillBindingUsageRow {
  roleId: string;
  roleSlug: string;
  roleName: string;
  roleStatus: RoleStatus;
  attachMode: RoleSkillAttachMode;
  priority: number;
}

export interface RoleBoundSkillRow {
  roleId: string;
  skillId: string;
  slug: string;
  name: string;
  description: string;
  markdown: string;
  bytes: number;
  sha256: string;
  attachMode: RoleSkillAttachMode;
  priority: number;
  updatedAt: number;
  boundAt: number;
}

export interface RoleSkillsStoreDeps {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  getRoleStatus: (roleId: string) => RoleStatus | null;
}

const sha256Hex = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

function normalizeAttachMode(raw: unknown): RoleSkillAttachMode {
  if (raw === "always_worker" || raw === "role_only") return raw;
  return "on_demand";
}

function viewSkillRow(r: Record<string, unknown>): ManagedSkillRow {
  const markdown = String(r.markdown ?? "");
  return {
    skillId: String(r.skillId),
    slug: String(r.slug),
    name: String(r.name),
    description: String(r.description),
    markdown,
    bytes: utf8ByteLength(markdown),
    sha256: String(r.sha256),
    createdAt: Number(r.createdAt),
    updatedAt: Number(r.updatedAt),
  };
}

function viewSkillSummary(r: Record<string, unknown>): ManagedSkillSummaryRow {
  return {
    skillId: String(r.skillId),
    slug: String(r.slug),
    name: String(r.name),
    description: String(r.description),
    bytes: Number(r.bytes ?? 0),
    sha256: String(r.sha256),
    createdAt: Number(r.createdAt),
    updatedAt: Number(r.updatedAt),
  };
}

function viewBoundSkillRow(r: Record<string, unknown>): RoleBoundSkillRow {
  const markdown = String(r.markdown ?? "");
  return {
    roleId: String(r.roleId),
    skillId: String(r.skillId),
    slug: String(r.slug),
    name: String(r.name),
    description: String(r.description),
    markdown,
    bytes: utf8ByteLength(markdown),
    sha256: String(r.sha256),
    attachMode: normalizeAttachMode(r.attachMode),
    priority: Number(r.priority ?? 100),
    updatedAt: Number(r.updatedAt),
    boundAt: Number(r.boundAt),
  };
}

export function createRoleSkillsStore(deps: RoleSkillsStoreDeps) {
  const { sql, tx, now, getRoleStatus } = deps;

  const get = (skillId: string): ManagedSkillRow | null => {
    const row = sql<Record<string, unknown>>`
      SELECT skillId, slug, name, description, markdown, sha256, createdAt, updatedAt
      FROM sh_managed_skill
      WHERE skillId = ${skillId}
    `[0];
    return row ? viewSkillRow(row) : null;
  };

  const bySlug = (rawSlug: string): ManagedSkillRow | null => {
    const slug = rawSlug.trim().toLowerCase();
    if (!slug) return null;
    const row = sql<Record<string, unknown>>`
      SELECT skillId, slug, name, description, markdown, sha256, createdAt, updatedAt
      FROM sh_managed_skill
      WHERE slug = ${slug}
    `[0];
    return row ? viewSkillRow(row) : null;
  };

  const list = (): ManagedSkillSummaryRow[] =>
    sql<Record<string, unknown>>`
      SELECT skillId, slug, name, description,
             LENGTH(CAST(markdown AS BLOB)) AS bytes,
             sha256, createdAt, updatedAt
      FROM sh_managed_skill
      ORDER BY slug ASC
    `.map(viewSkillSummary);

  const rolesUsingSkill = (skillId: string): RoleSkillBindingUsageRow[] =>
    sql<Record<string, unknown>>`
      SELECT b.roleId, r.slug AS roleSlug, r.name AS roleName, r.status AS roleStatus,
             b.attachMode, b.priority
      FROM sh_role_skill_binding b
      JOIN sh_resident_role r ON r.roleId = b.roleId
      WHERE b.skillId = ${skillId}
      ORDER BY r.slug ASC
    `.map((r) => ({
      roleId: String(r.roleId),
      roleSlug: String(r.roleSlug),
      roleName: String(r.roleName),
      roleStatus: (r.roleStatus === "paused" || r.roleStatus === "archived" ? r.roleStatus : "active") as RoleStatus,
      attachMode: normalizeAttachMode(r.attachMode),
      priority: Number(r.priority ?? 100),
    }));

  const upsert = (rawInput: ManagedSkillUpsert): ManagedSkillRow => {
    const parsed = ManagedSkillUpsertSchema.safeParse(rawInput);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message ?? "invalid managed skill input";
      const code: RoleSkillStoreErrorCode = msg.includes("bytes") ? "too_large" : "invalid_input";
      throw new RoleSkillStoreError(code, msg);
    }
    const input = parsed.data;
    const normalized = normalizeManagedSkillMarkdown(input.markdown);
    if (
      containsManagedSkillSecret(input.name) ||
      containsManagedSkillSecret(input.description) ||
      containsManagedSkillSecret(normalized)
    ) {
      throw new RoleSkillStoreError("secret_detected", "managed skill contains a high-confidence secret");
    }

    const digest = sha256Hex(normalized);
    const ts = now();

    return tx(() => {
      if (input.skillId) {
        const existing = get(input.skillId);
        if (!existing) {
          throw new RoleSkillStoreError("skill_not_found", `managed skill ${input.skillId} not found`, {
            skillId: input.skillId,
          });
        }
        if (!input.expectedSha256 || input.expectedSha256.toLowerCase() !== existing.sha256.toLowerCase()) {
          throw new RoleSkillStoreError("sha256_conflict", "managed skill sha256 mismatch", {
            skillId: existing.skillId,
            existingSha256: existing.sha256,
          });
        }
        const slugOwner = bySlug(input.slug);
        if (slugOwner && slugOwner.skillId !== existing.skillId) {
          throw new RoleSkillStoreError("slug_conflict", `slug '${input.slug}' already exists`, {
            slug: input.slug,
            conflictSkillId: slugOwner.skillId,
          });
        }
        sql`
          UPDATE sh_managed_skill
          SET slug = ${input.slug},
              name = ${input.name},
              description = ${input.description},
              markdown = ${normalized},
              sha256 = ${digest},
              updatedAt = ${ts}
          WHERE skillId = ${existing.skillId}
        `;
        return get(existing.skillId)!;
      }

      if (input.expectedSha256 !== undefined) {
        throw new RoleSkillStoreError("invalid_input", "expectedSha256 requires skillId");
      }
      const slugOwner = bySlug(input.slug);
      if (slugOwner) {
        throw new RoleSkillStoreError("slug_conflict", `slug '${input.slug}' already exists`, {
          slug: input.slug,
          conflictSkillId: slugOwner.skillId,
        });
      }
      const skillId = `skl_${ulid()}`;
      sql`
        INSERT INTO sh_managed_skill (skillId, slug, name, description, markdown, sha256, createdAt, updatedAt)
        VALUES (${skillId}, ${input.slug}, ${input.name}, ${input.description}, ${normalized}, ${digest}, ${ts}, ${ts})
      `;
      return get(skillId)!;
    });
  };

  const remove = (skillId: string, expectedSha256: string): { deleted: true; skillId: string; slug: string } => {
    const parsed = ManagedSkillRemoveSchema.safeParse({ skillId, expectedSha256 });
    if (!parsed.success) {
      throw new RoleSkillStoreError("invalid_input", parsed.error.issues[0]?.message ?? "invalid remove input");
    }
    return tx(() => {
      const existing = get(parsed.data.skillId);
      if (!existing) {
        throw new RoleSkillStoreError("skill_not_found", `managed skill ${parsed.data.skillId} not found`, {
          skillId: parsed.data.skillId,
        });
      }
      if (parsed.data.expectedSha256.toLowerCase() !== existing.sha256.toLowerCase()) {
        throw new RoleSkillStoreError("sha256_conflict", "managed skill sha256 mismatch", {
          skillId: existing.skillId,
          existingSha256: existing.sha256,
        });
      }
      const usages = rolesUsingSkill(existing.skillId);
      if (usages.length > 0) {
        throw new RoleSkillStoreError("skill_in_use", `managed skill '${existing.slug}' is still bound to roles`, {
          skillId: existing.skillId,
          slug: existing.slug,
          roles: usages.map((u) => ({
            roleId: u.roleId,
            roleSlug: u.roleSlug,
            roleName: u.roleName,
            roleStatus: u.roleStatus,
          })),
        });
      }
      sql`DELETE FROM sh_managed_skill WHERE skillId = ${existing.skillId}`;
      return { deleted: true as const, skillId: existing.skillId, slug: existing.slug };
    });
  };

  const bindingsRawForRole = (roleId: string): RoleBoundSkillRow[] =>
    sql<Record<string, unknown>>`
      SELECT b.roleId, b.skillId, s.slug, s.name, s.description, s.markdown, s.sha256,
             b.attachMode, b.priority, s.updatedAt, b.createdAt AS boundAt
      FROM sh_role_skill_binding b
      JOIN sh_managed_skill s ON s.skillId = b.skillId
      WHERE b.roleId = ${roleId}
      ORDER BY b.priority ASC, s.slug ASC
    `.map(viewBoundSkillRow);

  const forRole = (roleId: string): RoleBoundSkillRow[] => {
    const status = getRoleStatus(roleId);
    if (!status || status === "archived") return [];
    return bindingsRawForRole(roleId);
  };

  const setBindings = (roleId: string, rawBindings: RoleSkillBindingInput[]): RoleBoundSkillRow[] => {
    if (Array.isArray(rawBindings) && rawBindings.length > MAX_SKILLS_PER_ROLE) {
      throw new RoleSkillStoreError("max_skills_exceeded", `a Role may bind at most ${MAX_SKILLS_PER_ROLE} skills`, {
        max: MAX_SKILLS_PER_ROLE,
        count: rawBindings.length,
      });
    }
    const parsed = RoleSkillBindingsSetSchema.safeParse({ bindings: rawBindings });
    if (!parsed.success) {
      throw new RoleSkillStoreError("invalid_input", parsed.error.issues[0]?.message ?? "invalid bindings");
    }
    const ts = now();
    return tx(() => {
      const status = getRoleStatus(roleId);
      if (!status) {
        throw new RoleSkillStoreError("role_not_found", `role ${roleId} not found`, { roleId });
      }
      // Allow emptying bindings on an archived Role so skills can be cleanly unbound before deletion,
      // while refusing adding/replacing non-empty bindings onto an archived Role.
      if (status === "archived" && parsed.data.bindings.length > 0) {
        throw new RoleSkillStoreError("role_archived", `cannot bind skills to archived role ${roleId}`, { roleId });
      }
      for (const b of parsed.data.bindings) {
        if (!get(b.skillId)) {
          throw new RoleSkillStoreError("skill_not_found", `managed skill ${b.skillId} not found`, {
            skillId: b.skillId,
          });
        }
      }
      sql`DELETE FROM sh_role_skill_binding WHERE roleId = ${roleId}`;
      for (const b of parsed.data.bindings) {
        sql`
          INSERT INTO sh_role_skill_binding (roleId, skillId, attachMode, priority, createdAt)
          VALUES (${roleId}, ${b.skillId}, ${b.attachMode}, ${b.priority}, ${ts})
        `;
      }
      return status === "archived" ? [] : bindingsRawForRole(roleId);
    });
  };

  return {
    get,
    bySlug,
    list,
    upsert,
    remove,
    rolesUsingSkill,
    forRole,
    bindingsRawForRole,
    setBindings,
  };
}
