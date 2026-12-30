// Resident Roles (ADR-0010): durable sh_resident_role store and transactional lifecycle
// transitions, re-exporting suggestion, route, and template helpers for ledger consumers.
import type { ResidentRoleUpsertInput, RoleScopeMode, RoleStatus, RoleToolPreset } from "@isaac2ingrid/protocol";
import { jsonOrNull, type LedgerSql } from "./ledger-types.ts";
import {
  createRoleSuggestionAndRouteStores,
  type InboundRouteRow,
  type RoleSuggestionRow,
} from "./ledger-role-suggestions.ts";
import {
  ROLE_BUILTIN_TEMPLATES,
  resolveRepoForSlugOrId,
  roleCoversRepo,
  type RoleBuiltinTemplate,
} from "./role-templates.ts";

export {
  ROLE_BUILTIN_TEMPLATES,
  resolveRepoForSlugOrId,
  roleCoversRepo,
  type InboundRouteRow,
  type RoleBuiltinTemplate,
  type RoleSuggestionRow,
};

export interface ResidentRoleRow {
  playbookRevision?: number;
  roleId: string;
  slug: string;
  name: string;
  status: RoleStatus;
  soulText: string;
  piSessionId: string | null;
  sessionGeneration: number;
  sessionRotatedAt: number | null;
  sessionCompactions: number;
  sessionEntryCursor: number | null;
  scopeMode: RoleScopeMode;
  scopedRepoIds: string[];
  allowedToolPreset: RoleToolPreset;
  workerProfileId: string | null;
  dailyTokenCap: number | null;
  autoFanout: boolean;
  maxConcurrentWorkers: number | null;
  lastActiveAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type RoleStoreErrorCode =
  | "role_not_found"
  | "role_archived"
  | "slug_conflict"
  | "invalid_successor"
  | "successor_scope_mismatch"
  | "template_not_found"
  | "route_not_found"
  | "suggestion_not_found"
  | "suggestion_not_open"
  | "suggestion_stale";

export class RoleStoreError extends Error {
  readonly code: RoleStoreErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: RoleStoreErrorCode, details?: Record<string, unknown>) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

export interface RoleStoresDeps {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  timelineAdd: (threadId: string | null, kind: string, text: string, refs?: Record<string, unknown> | null) => void;
  resolveReposBySlug?: (slug: string) => string[];
}

const viewRole = (r: Record<string, unknown>): ResidentRoleRow => ({
  roleId: r.roleId as string,
  slug: r.slug as string,
  name: r.name as string,
  status: (r.status === "paused" || r.status === "archived" ? r.status : "active") as RoleStatus,
  soulText: r.soulText as string,
  playbookRevision: Number(r.playbookRevision ?? 0),
  piSessionId: (r.piSessionId as string | null) ?? null,
  sessionGeneration: typeof r.sessionGeneration === "number" ? r.sessionGeneration : 1,
  sessionRotatedAt: typeof r.sessionRotatedAt === "number" ? r.sessionRotatedAt : null,
  sessionCompactions: typeof r.sessionCompactions === "number" ? r.sessionCompactions : 0,
  sessionEntryCursor: typeof r.sessionEntryCursor === "number" ? r.sessionEntryCursor : null,
  scopeMode: r.scopeMode === "selected_repos" ? "selected_repos" : "all_repos",
  scopedRepoIds: jsonOrNull<string[]>(r.scopedRepoIdsJson as string | null) ?? [],
  allowedToolPreset: r.allowedToolPreset === "observer" ? "observer" : "triage_readonly",
  workerProfileId: (r.workerProfileId as string | null) ?? null,
  dailyTokenCap: typeof r.dailyTokenCap === "number" ? r.dailyTokenCap : null,
  autoFanout: Number(r.autoFanout ?? 0) === 1,
  maxConcurrentWorkers: typeof r.maxConcurrentWorkers === "number" ? r.maxConcurrentWorkers : null,
  lastActiveAt: typeof r.lastActiveAt === "number" ? r.lastActiveAt : null,
  createdAt: Number(r.createdAt ?? 0),
  updatedAt: Number(r.updatedAt ?? 0),
});

export function createRoleStores(deps: RoleStoresDeps) {
  const { sql, tx, now, timelineAdd } = deps;

  const allocateUniqueRoleId = (baseId: string): string => {
    let candidate = baseId;
    let seq = 0;
    while (roles.get(candidate)) {
      seq += 1;
      candidate = `${baseId}_${now().toString(36)}${seq > 1 ? `_${seq}` : ""}`;
    }
    return candidate;
  };

  const roles = {
    get(roleId: string): ResidentRoleRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_resident_role WHERE roleId = ${roleId}`[0];
      return row ? viewRole(row) : null;
    },
    getBySlug(slug: string, opts?: { includeArchived?: boolean }): ResidentRoleRow | null {
      const clean = slug.trim().toLowerCase();
      const row = opts?.includeArchived
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_resident_role WHERE slug = ${clean} ORDER BY (status != 'archived') DESC, updatedAt DESC LIMIT 1
          `[0]
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_resident_role WHERE slug = ${clean} AND status != 'archived' LIMIT 1
          `[0];
      return row ? viewRole(row) : null;
    },
    byPiSessionId(piSessionId: string): ResidentRoleRow | null {
      if (!piSessionId || piSessionId === "1") return null;
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_resident_role WHERE piSessionId = ${piSessionId} LIMIT 1`[0];
      return row ? viewRole(row) : null;
    },
    list(opts?: { includeArchived?: boolean }): ResidentRoleRow[] {
      const rows = opts?.includeArchived
        ? sql<Record<string, unknown>>`SELECT * FROM sh_resident_role ORDER BY (status = 'archived') ASC, createdAt ASC, roleId ASC`
        : sql<Record<string, unknown>>`SELECT * FROM sh_resident_role WHERE status != 'archived' ORDER BY createdAt ASC, roleId ASC`;
      return rows.map(viewRole);
    },
    upsert(input: ResidentRoleUpsertInput): ResidentRoleRow {
      return tx(() => {
        const ts = now();
        let roleId = input.roleId ?? `role_${input.slug}`;
        let existing = roles.get(roleId);

        if (existing && existing.status === "archived") {
          if (input.roleId !== undefined) {
            throw new RoleStoreError("role_archived", { roleId: existing.roleId });
          }
          // Omitting roleId means creating a fresh role reusing a former archived slug.
          roleId = allocateUniqueRoleId(`role_${input.slug}`);
          existing = null;
        }

        const slugOwner = sql<{ roleId: string }>`
          SELECT roleId FROM sh_resident_role WHERE slug = ${input.slug} AND status != 'archived' AND roleId != ${roleId} LIMIT 1
        `[0];
        if (slugOwner) {
          throw new RoleStoreError("slug_conflict", { slug: input.slug, roleId: slugOwner.roleId });
        }
        const scopeMode = input.scopeMode ?? "all_repos";
        const scopedJson = JSON.stringify(
          scopeMode === "selected_repos" ? [...new Set(input.scopedRepoIds ?? [])] : [],
        );
        const allowedToolPreset = input.allowedToolPreset ?? "triage_readonly";
        const autoFanoutVal = input.autoFanout !== undefined ? (input.autoFanout ? 1 : 0) : existing ? (existing.autoFanout ? 1 : 0) : 0;
        const maxConcurrentVal =
          input.maxConcurrentWorkers !== undefined
            ? input.maxConcurrentWorkers
            : existing
              ? existing.maxConcurrentWorkers
              : null;
        if (!existing) {
          sql`
            INSERT INTO sh_resident_role (
              roleId, slug, name, status, soulText, piSessionId, scopeMode, scopedRepoIdsJson,
              allowedToolPreset, workerProfileId, dailyTokenCap, autoFanout, maxConcurrentWorkers, lastActiveAt, createdAt, updatedAt
            )
            VALUES (
              ${roleId}, ${input.slug}, ${input.name}, 'active', ${input.soulText}, NULL, ${scopeMode}, ${scopedJson},
              ${allowedToolPreset}, ${input.workerProfileId ?? null}, ${input.dailyTokenCap ?? null}, ${autoFanoutVal}, ${maxConcurrentVal}, NULL, ${ts}, ${ts}
            )
          `;
        } else {
          sql`
            UPDATE sh_resident_role SET
              slug = ${input.slug},
              name = ${input.name},
              soulText = ${input.soulText},
              scopeMode = ${scopeMode},
              scopedRepoIdsJson = ${scopedJson},
              allowedToolPreset = ${allowedToolPreset},
              workerProfileId = ${input.workerProfileId ?? null},
              dailyTokenCap = ${input.dailyTokenCap ?? null},
              autoFanout = ${autoFanoutVal},
              maxConcurrentWorkers = ${maxConcurrentVal},
              updatedAt = ${ts}
            WHERE roleId = ${roleId}
          `;
        }
        return roles.get(roleId)!;
      });
    },
    seedTemplate(
      templateId: RoleBuiltinTemplate["templateId"],
      opts?: { roleId?: string; withRoute?: boolean },
    ): { role: ResidentRoleRow; route: InboundRouteRow | null } {
      const tpl = ROLE_BUILTIN_TEMPLATES.find((t) => t.templateId === templateId);
      if (!tpl) throw new RoleStoreError("template_not_found", { templateId });
      return tx(() => {
        const existingBySlug = roles.getBySlug(tpl.slug);
        if (existingBySlug) throw new RoleStoreError("slug_conflict", { slug: tpl.slug, roleId: existingBySlug.roleId });
        const baseRoleId = opts?.roleId ?? `role_${tpl.templateId.replace(/-/g, "_")}`;
        const existingById = roles.get(baseRoleId);
        // Never silently overwrite an existing active/customized or archived role when seeding a template.
        const finalRoleId = existingById ? allocateUniqueRoleId(baseRoleId) : baseRoleId;
        const role = roles.upsert({
          roleId: finalRoleId,
          slug: tpl.slug,
          name: tpl.name,
          soulText: tpl.soulText,
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: tpl.allowedToolPreset,
          workerProfileId: tpl.workerProfileId,
          dailyTokenCap: null,
        });
        let route: InboundRouteRow | null = null;
        if (opts?.withRoute !== false) {
          route = inboundRoutes.upsert({
            routeId: `route_${role.roleId}`,
            source: tpl.defaultRoute.source,
            repoId: null,
            repoPattern: tpl.defaultRoute.repoPattern,
            eventTypes: [...tpl.defaultRoute.eventTypes],
            targetRoleId: role.roleId,
            threadStrategy: tpl.defaultRoute.threadStrategy,
            priority: 100,
            enabled: true,
          });
        }
        return { role, route };
      });
    },
    setStatus(input: {
      roleId: string;
      status: RoleStatus;
      successorRoleId?: string;
      expandScope?: boolean;
    }): {
      role: ResidentRoleRow;
      abortedSessionId: string | null;
      cancelledSubSessionRuns: Array<{ piSessionId: string; operationId: string }>;
      transferredThreadIds: string[];
    } {
      return tx(() => {
        const role = roles.get(input.roleId);
        if (!role) throw new RoleStoreError("role_not_found", { roleId: input.roleId });
        const ts = now();
        let abortedSessionId: string | null = null;
        let cancelledSubSessionRuns: Array<{ piSessionId: string; operationId: string }> = [];
        const transferredThreadIds: string[] = [];

        if (input.status === "active") {
          if (role.status === "archived") {
            const collision = sql<{ roleId: string }>`
              SELECT roleId FROM sh_resident_role WHERE slug = ${role.slug} AND status != 'archived' AND roleId != ${role.roleId} LIMIT 1
            `[0];
            if (collision) throw new RoleStoreError("slug_conflict", { slug: role.slug, conflictRoleId: collision.roleId });
          }
          sql`UPDATE sh_resident_role SET status = 'active', updatedAt = ${ts} WHERE roleId = ${role.roleId}`;
          return { role: roles.get(role.roleId)!, abortedSessionId: null, cancelledSubSessionRuns, transferredThreadIds };
        }

        if (input.status === "paused") {
          if (role.status === "archived") {
            throw new RoleStoreError("role_archived", { roleId: role.roleId, reason: "restore_before_pause" });
          }
          sql`UPDATE sh_resident_role SET status = 'paused', updatedAt = ${ts} WHERE roleId = ${role.roleId}`;
          sql`
            UPDATE sh_wake SET status = 'skipped', submittedAt = ${ts}
            WHERE targetRoleId = ${role.roleId} AND status = 'pending'
              AND (operationId LIKE 'routine:%' OR operationId LIKE 'webhook:%' OR relaySource LIKE 'route:%')
          `;
          return { role: roles.get(role.roleId)!, abortedSessionId: null, cancelledSubSessionRuns, transferredThreadIds };
        }

        // status === "archived"
        let successor: ResidentRoleRow | null = null;
        if (input.successorRoleId) {
          if (input.successorRoleId === role.roleId) throw new RoleStoreError("invalid_successor", { reason: "self" });
          successor = roles.get(input.successorRoleId);
          if (!successor || successor.status !== "active") {
            throw new RoleStoreError("invalid_successor", { reason: "not_active", successorRoleId: input.successorRoleId });
          }
          const requiredRepos = collectSuccessorRequiredRepos(role.roleId);
          if (successor.scopeMode === "selected_repos") {
            const missingRepoIds = [...requiredRepos].filter((repoId) => !successor!.scopedRepoIds.includes(repoId));
            if (missingRepoIds.length > 0) {
              if (!input.expandScope) {
                throw new RoleStoreError("successor_scope_mismatch", {
                  successorRoleId: successor.roleId,
                  missingRepoIds,
                });
              }
              const merged = [...new Set([...successor.scopedRepoIds, ...missingRepoIds])];
              sql`UPDATE sh_resident_role SET scopedRepoIdsJson = ${JSON.stringify(merged)}, updatedAt = ${ts} WHERE roleId = ${successor.roleId}`;
            }
          }
        }

        abortedSessionId = role.piSessionId;
        if (abortedSessionId) {
          sql`
            UPDATE sh_run SET status = 'cancelled', resultStatus = 'cancelled', resultReason = 'role_archived', settledAt = ${ts}
            WHERE piSessionId = ${abortedSessionId} AND status = 'open'
          `;
        }
        // Cancel open automatic runs (webhook/route/routine) still queued on owned Thread sessions
        // so archiving a Role never leaves an unguarded route: relay run alive, and return those
        // sub-session `(piSessionId, operationId)` pairs so caller aborts them in piHarness post-commit.
        cancelledSubSessionRuns = sql<{ piSessionId: string; operationId: string }>`
          SELECT piSessionId, operationId FROM sh_run
          WHERE status = 'open'
            AND (operationId LIKE 'webhook:%' OR operationId LIKE 'routine:%' OR relaySource LIKE 'route:%' OR relaySource LIKE 'routine:%')
            AND (
              roleId = ${role.roleId}
              OR piSessionId IN (SELECT piSessionId FROM sh_thread WHERE ownerRoleId = ${role.roleId} AND piSessionId IS NOT NULL)
            )
        `.filter((r) => Boolean(r.piSessionId) && r.piSessionId !== abortedSessionId);
        sql`
          UPDATE sh_run SET status = 'cancelled', resultStatus = 'cancelled', resultReason = 'role_archived', settledAt = ${ts}
          WHERE status = 'open'
            AND (operationId LIKE 'webhook:%' OR operationId LIKE 'routine:%' OR relaySource LIKE 'route:%' OR relaySource LIKE 'routine:%')
            AND (
              roleId = ${role.roleId}
              OR piSessionId IN (SELECT piSessionId FROM sh_thread WHERE ownerRoleId = ${role.roleId} AND piSessionId IS NOT NULL)
            )
        `;
        sql`UPDATE sh_resident_role SET status = 'archived', piSessionId = NULL, updatedAt = ${ts} WHERE roleId = ${role.roleId}`;

        sql`
          UPDATE sh_wake SET status = 'skipped', submittedAt = ${ts}
          WHERE targetRoleId = ${role.roleId} AND status = 'pending'
            AND (operationId LIKE 'routine:%' OR operationId LIKE 'webhook:%' OR relaySource LIKE 'route:%')
        `;

        if (successor) {
          const ownedThreads = sql<{ threadId: string }>`
            SELECT threadId FROM sh_thread WHERE ownerRoleId = ${role.roleId} AND archived = 0 AND deleting = 0
          `;
          if (ownedThreads.length > 0) {
            sql`UPDATE sh_thread SET ownerRoleId = ${successor.roleId} WHERE ownerRoleId = ${role.roleId} AND archived = 0 AND deleting = 0`;
            for (const t of ownedThreads) {
              transferredThreadIds.push(t.threadId);
              timelineAdd(t.threadId, "note", `角色「${role.name}」归档，Thread 归属交接给「${successor.name}」`, {
                fromRoleId: role.roleId,
                toRoleId: successor.roleId,
              });
            }
          }
          sql`UPDATE sh_inbound_route SET targetRoleId = ${successor.roleId}, updatedAt = ${ts} WHERE targetRoleId = ${role.roleId}`;
          sql`UPDATE sh_routine SET roleId = ${successor.roleId} WHERE roleId = ${role.roleId}`;
          sql`UPDATE sh_wake SET targetRoleId = ${successor.roleId} WHERE targetRoleId = ${role.roleId} AND status = 'pending'`;
          const hasProjectTable =
            sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sh_project'`.length > 0;
          if (hasProjectTable) {
            const ledProjects = sql<{ projectId: string; name: string; slug: string }>`
              SELECT projectId, name, slug FROM sh_project
              WHERE leadRoleId = ${role.roleId} AND status != 'archived'
            `;
            if (ledProjects.length > 0) {
              sql`
                UPDATE sh_project
                SET leadRoleId = ${successor.roleId}, updatedAt = ${ts}
                WHERE leadRoleId = ${role.roleId} AND status != 'archived'
              `;
              for (const proj of ledProjects) {
                timelineAdd(
                  null,
                  "note",
                  `角色「${role.name}」归档，项目「${proj.name}」（#${proj.slug}）主理岗位交接给「${successor.name}」`,
                  {
                    projectId: proj.projectId,
                    fromRoleId: role.roleId,
                    toRoleId: successor.roleId,
                  },
                );
              }
            }
          }
        } else {
          sql`UPDATE sh_inbound_route SET enabled = 0, updatedAt = ${ts} WHERE targetRoleId = ${role.roleId}`;
          sql`
            UPDATE sh_routine SET status = 'cancelled', lastResult = 'skipped:role_archived'
            WHERE roleId = ${role.roleId} AND status IN ('active', 'paused')
          `;
          sql`UPDATE sh_wake SET targetRoleId = NULL WHERE targetRoleId = ${role.roleId} AND status = 'pending'`;
        }

        sql`
          UPDATE sh_role_suggestion SET status = 'dismissed', decidedAt = ${ts}, quietUntil = ${ts}
          WHERE roleId = ${role.roleId} AND status IN ('pending', 'snoozed')
        `;

        return { role: roles.get(role.roleId)!, abortedSessionId, cancelledSubSessionRuns, transferredThreadIds };
      });
    },
    setPiSession(roleId: string, piSessionId: string): string | null {
      const ts = now();
      sql`
        UPDATE sh_resident_role SET piSessionId = ${piSessionId}, updatedAt = ${ts}
        WHERE roleId = ${roleId} AND piSessionId IS NULL AND status != 'archived'
      `;
      const row = roles.get(roleId);
      if (!row || row.status === "archived") return null;
      if (row.piSessionId === piSessionId) {
        // M4: pre-seed brand-new Role sessions at (0, 0) so even if a concurrent syncUsage reads
        // global pi.usage() before this session enters sessionIds, its first turn is never clamped to 0.
        sql`
          INSERT OR IGNORE INTO sh_session_usage_cursor (piSessionId, costUsd, tokens, updatedAt)
          VALUES (${piSessionId}, 0, 0, ${ts})
        `;
      }
      return row.piSessionId;
    },
    touchActive(roleId: string): void {
      sql`UPDATE sh_resident_role SET lastActiveAt = ${now()} WHERE roleId = ${roleId}`;
    },
    /** ADR-0015: atomically rotate a Role's PiSessionId when idle, retargeting pending wakes. */
    rotatePiSession(
      roleId: string,
      nextSessionId: string,
      nowMs = now(),
    ):
      | { ok: true; role: ResidentRoleRow; previousSessionId: string | null }
      | { ok: false; code: "role_not_found" | "role_archived" | "run_in_progress" } {
      return tx(() => {
        const current = roles.get(roleId);
        if (!current) return { ok: false as const, code: "role_not_found" as const };
        if (current.status === "archived") return { ok: false as const, code: "role_archived" as const };
        const oldSessionId = current.piSessionId;
        if (oldSessionId) {
          const openRun = sql`SELECT 1 FROM sh_run WHERE piSessionId = ${oldSessionId} AND status = 'open' LIMIT 1`;
          if (openRun.length > 0) return { ok: false as const, code: "run_in_progress" as const };
        }
        sql`
          UPDATE sh_resident_role
          SET piSessionId = ${nextSessionId},
              sessionGeneration = sessionGeneration + 1,
              sessionRotatedAt = ${nowMs},
              sessionCompactions = 0,
              sessionEntryCursor = NULL,
              updatedAt = ${nowMs}
          WHERE roleId = ${roleId} AND status != 'archived'
        `;
        sql`
          INSERT OR IGNORE INTO sh_session_usage_cursor (piSessionId, costUsd, tokens, updatedAt)
          VALUES (${nextSessionId}, 0, 0, ${nowMs})
        `;
        if (oldSessionId) {
          sql`
            UPDATE sh_wake
            SET targetSession = ${nextSessionId}
            WHERE status = 'pending' AND targetSession = ${oldSessionId}
          `;
        }
        return { ok: true as const, role: roles.get(roleId)!, previousSessionId: oldSessionId };
      });
    },
    /** ADR-0015: persist incremental compaction-scan progress guarded by current piSessionId. */
    saveCompactionScan(roleId: string, expectedSessionId: string, compactions: number, entryCursor: number | null): void {
      sql`
        UPDATE sh_resident_role
        SET sessionCompactions = ${Math.max(0, Math.trunc(compactions))},
            sessionEntryCursor = ${entryCursor}
        WHERE roleId = ${roleId} AND piSessionId = ${expectedSessionId}
      `;
    },
  };

  function collectSuccessorRequiredRepos(roleId: string): Set<string> {
    const required = new Set<string>();
    for (const row of sql<{ pinnedRepoId: string | null; threadId: string }>`
      SELECT threadId, pinnedRepoId FROM sh_thread WHERE ownerRoleId = ${roleId} AND archived = 0 AND deleting = 0
    `) {
      if (row.pinnedRepoId) required.add(row.pinnedRepoId);
      for (const tr of sql<{ repoId: string }>`SELECT repoId FROM sh_thread_repo WHERE threadId = ${row.threadId}`) {
        required.add(tr.repoId);
      }
    }
    for (const row of sql<{ repoId: string | null; repoPattern: string }>`
      SELECT repoId, repoPattern FROM sh_inbound_route WHERE targetRoleId = ${roleId} AND enabled = 1
    `) {
      if (row.repoId) {
        required.add(row.repoId);
      } else if (row.repoPattern && !row.repoPattern.includes("*") && deps.resolveReposBySlug) {
        for (const repoId of deps.resolveReposBySlug(row.repoPattern)) {
          required.add(repoId);
        }
      }
    }
    for (const row of sql<{ repoId: string | null }>`
      SELECT repoId FROM sh_routine WHERE roleId = ${roleId} AND status IN ('active', 'paused') AND repoId IS NOT NULL
    `) {
      if (row.repoId) required.add(row.repoId);
    }
    return required;
  }

  const { roleSuggestions, inboundRoutes } = createRoleSuggestionAndRouteStores({
    sql,
    tx,
    now,
    getRoleStatus: (id) => roles.get(id)?.status ?? null,
    onStoreError: (code, details) => {
      throw new RoleStoreError(code, details);
    },
  });

  return { roles, roleSuggestions, inboundRoutes };
}
