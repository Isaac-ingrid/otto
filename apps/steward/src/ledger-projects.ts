// Sessionless multi-repo Projects (`sh_project`) ledger store and composition with
// `sh_thread_dep` (`./ledger-thread-deps.ts`, ADR-0025 Stage 1).
import {
  ProjectSetSpecSchema,
  ProjectSetStatusSchema,
  ProjectUpsertSchema,
  ulid,
  type ProjectSetSpec,
  type ProjectSetStatus,
  type ProjectStatus,
  type ProjectUpsert,
  type RoleStatus,
} from "@isaac2ingrid/protocol";
import {
  ProjectStoreError,
  createThreadDepStore,
  type ProjectStoreErrorCode,
  type ThreadDepRef,
  type ThreadDepRow,
} from "./ledger-thread-deps.ts";
import { jsonOrNull, type LedgerSql, type ThreadRow } from "./ledger-types.ts";
import { utcDayRange } from "./telemetry.ts";

export { ProjectStoreError, createThreadDepStore, type ProjectStoreErrorCode, type ThreadDepRef, type ThreadDepRow };

export type ProjectUpsertInput = Omit<ProjectUpsert, "repoIds"> & { repoIds?: string[] };

export interface ProjectRow {
  projectId: string;
  slug: string;
  name: string;
  status: ProjectStatus;
  goal: string | null;
  specText: string;
  specUpdatedAt: number | null;
  blueprintArtifactId: string | null;
  repoIds: string[];
  leadRoleId: string | null;
  defaultProfileId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectSpendSummary {
  stewardTokens: number;
  stewardCostUsd: number;
  workerTokens: number;
  workerReportedCostUsd: number;
}

export interface ProjectStoresDeps {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  getThread: (threadId: string) => ThreadRow | null;
  getRoleStatus: (roleId: string) => RoleStatus | null;
  hasProfile: (profileId: string) => boolean;
  getArtifactKind: (artifactId: string) => string | null;
  timelineAdd: (threadId: string | null, kind: string, text: string, refs?: Record<string, unknown> | null) => void;
}

const USD_EPSILON = 1e-9;
function cleanUsd(value: number): number {
  if (!Number.isFinite(value) || value <= USD_EPSILON) return 0;
  return Math.round(value * 1e8) / 1e8;
}

const nonEmptyStr = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

const viewProject = (r: Record<string, unknown>): ProjectRow => ({
  projectId: String(r.projectId),
  slug: String(r.slug),
  name: String(r.name),
  status: r.status === "completed" || r.status === "archived" ? r.status : "active",
  goal: typeof r.goal === "string" ? r.goal : null,
  specText: typeof r.specText === "string" ? r.specText : "",
  specUpdatedAt: typeof r.specUpdatedAt === "number" ? r.specUpdatedAt : null,
  blueprintArtifactId: nonEmptyStr(r.blueprintArtifactId),
  repoIds: jsonOrNull<string[]>(r.repoIdsJson as string | null) ?? [],
  leadRoleId: nonEmptyStr(r.leadRoleId),
  defaultProfileId: nonEmptyStr(r.defaultProfileId),
  createdAt: Number(r.createdAt ?? 0),
  updatedAt: Number(r.updatedAt ?? 0),
});

export function createProjectStores(storeDeps: ProjectStoresDeps) {
  const { sql, tx, now, getThread, getRoleStatus, hasProfile, getArtifactKind, timelineAdd } = storeDeps;

  const assertValidLeadRole = (leadRoleId: string | null | undefined): void => {
    if (!leadRoleId) return;
    const status = getRoleStatus(leadRoleId);
    if (status === null) throw new ProjectStoreError("role_not_found", { roleId: leadRoleId });
    if (status === "archived") throw new ProjectStoreError("role_archived", { roleId: leadRoleId });
  };

  const assertValidProfile = (profileId: string | null | undefined): void => {
    if (profileId && !hasProfile(profileId)) throw new ProjectStoreError("profile_not_found", { profileId });
  };

  const assertValidBlueprint = (artifactId: string | null | undefined): void => {
    if (!artifactId) return;
    const kind = getArtifactKind(artifactId);
    if (kind === null) throw new ProjectStoreError("artifact_not_found", { artifactId });
    if (kind !== "blueprint") throw new ProjectStoreError("invalid_blueprint_artifact", { artifactId, kind });
  };

  const projects = {
    get(projectId: string): ProjectRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_project WHERE projectId = ${projectId} LIMIT 1`[0];
      return row ? viewProject(row) : null;
    },

    bySlug(slug: string, opts?: { includeArchived?: boolean }): ProjectRow | null {
      const clean = slug.trim().toLowerCase();
      if (!clean) return null;
      const row = opts?.includeArchived
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_project WHERE slug = ${clean}
            ORDER BY (status != 'archived') DESC, updatedAt DESC, projectId ASC LIMIT 1
          `[0]
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_project WHERE slug = ${clean} AND status != 'archived' LIMIT 1
          `[0];
      return row ? viewProject(row) : null;
    },

    list(opts?: { status?: ProjectStatus; includeArchived?: boolean }): ProjectRow[] {
      if (opts?.status) {
        return sql<Record<string, unknown>>`
          SELECT * FROM sh_project WHERE status = ${opts.status} ORDER BY updatedAt DESC, projectId ASC
        `.map(viewProject);
      }
      if (opts?.includeArchived) {
        return sql<Record<string, unknown>>`
          SELECT * FROM sh_project ORDER BY (status = 'archived') ASC, updatedAt DESC, projectId ASC
        `.map(viewProject);
      }
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_project WHERE status != 'archived' ORDER BY updatedAt DESC, projectId ASC
      `.map(viewProject);
    },

    upsert(rawInput: ProjectUpsertInput): ProjectRow {
      const parsed = ProjectUpsertSchema.safeParse(rawInput);
      if (!parsed.success) throw new ProjectStoreError("invalid_input", { issues: parsed.error.issues });
      const input = parsed.data;
      return tx(() => {
        const baseTs = now();
        const projectId = input.projectId ?? `prj_${ulid()}`;
        const existing = input.projectId !== undefined ? projects.get(projectId) : null;
        if (existing && existing.status === "archived") {
          throw new ProjectStoreError("project_archived", { projectId: existing.projectId });
        }
        if (input.expectedUpdatedAt !== undefined) {
          if (!existing) {
            throw new ProjectStoreError(
              input.projectId !== undefined ? "project_not_found" : "project_stale",
              { ...(input.projectId !== undefined ? { projectId: input.projectId } : {}), expectedUpdatedAt: input.expectedUpdatedAt },
            );
          }
          if (existing.updatedAt !== input.expectedUpdatedAt) {
            throw new ProjectStoreError("project_stale", {
              projectId: existing.projectId,
              expectedUpdatedAt: input.expectedUpdatedAt,
              currentUpdatedAt: existing.updatedAt,
            });
          }
        }

        const slugOwner = sql<{ projectId: string }>`
          SELECT projectId FROM sh_project WHERE slug = ${input.slug} AND status != 'archived' AND projectId != ${projectId} LIMIT 1
        `[0];
        if (slugOwner) throw new ProjectStoreError("slug_conflict", { slug: input.slug, projectId: slugOwner.projectId });

        if (input.leadRoleId !== undefined) assertValidLeadRole(input.leadRoleId);
        if (input.defaultProfileId !== undefined) assertValidProfile(input.defaultProfileId);
        if (input.blueprintArtifactId !== undefined) assertValidBlueprint(input.blueprintArtifactId);

        const repoIdsJson = JSON.stringify([...new Set(input.repoIds)]);
        if (!existing) {
          const goal = input.goal !== undefined && input.goal !== null && input.goal.length > 0 ? input.goal : null;
          const specText = input.specText ?? "";
          const specUpdatedAt = specText.length > 0 ? baseTs : null;
          sql`
            INSERT INTO sh_project (
              projectId, slug, name, status, goal, specText, specUpdatedAt,
              blueprintArtifactId, repoIdsJson, leadRoleId, defaultProfileId, createdAt, updatedAt
            ) VALUES (
              ${projectId}, ${input.slug}, ${input.name}, 'active', ${goal}, ${specText}, ${specUpdatedAt},
              ${input.blueprintArtifactId ?? null}, ${repoIdsJson}, ${input.leadRoleId ?? null}, ${input.defaultProfileId ?? null},
              ${baseTs}, ${baseTs}
            )
          `;
        } else {
          const ts = Math.max(baseTs, existing.updatedAt + 1);
          const nextGoal = input.goal === undefined ? existing.goal : input.goal && input.goal.length > 0 ? input.goal : null;
          const nextSpecText = input.specText !== undefined ? input.specText : existing.specText;
          const nextSpecUpdatedAt = input.specText !== undefined && input.specText !== existing.specText ? ts : existing.specUpdatedAt;
          const nextBlueprint = input.blueprintArtifactId !== undefined ? input.blueprintArtifactId : existing.blueprintArtifactId;
          const nextLeadRole = input.leadRoleId !== undefined ? input.leadRoleId : existing.leadRoleId;
          const nextDefaultProfile = input.defaultProfileId !== undefined ? input.defaultProfileId : existing.defaultProfileId;
          const nextRepoIdsJson = rawInput.repoIds !== undefined ? repoIdsJson : JSON.stringify(existing.repoIds);
          sql`
            UPDATE sh_project SET
              slug = ${input.slug}, name = ${input.name}, goal = ${nextGoal},
              specText = ${nextSpecText}, specUpdatedAt = ${nextSpecUpdatedAt},
              blueprintArtifactId = ${nextBlueprint}, repoIdsJson = ${nextRepoIdsJson},
              leadRoleId = ${nextLeadRole}, defaultProfileId = ${nextDefaultProfile}, updatedAt = ${ts}
            WHERE projectId = ${projectId}
          `;
        }
        return projects.get(projectId)!;
      });
    },

    setStatus(rawInput: ProjectSetStatus): ProjectRow {
      const parsed = ProjectSetStatusSchema.safeParse(rawInput);
      if (!parsed.success) throw new ProjectStoreError("invalid_input", { issues: parsed.error.issues });
      const input = parsed.data;
      return tx(() => {
        const existing = projects.get(input.projectId);
        if (!existing) throw new ProjectStoreError("project_not_found", { projectId: input.projectId });
        if (input.expectedUpdatedAt !== undefined && existing.updatedAt !== input.expectedUpdatedAt) {
          throw new ProjectStoreError("project_stale", {
            projectId: existing.projectId,
            expectedUpdatedAt: input.expectedUpdatedAt,
            currentUpdatedAt: existing.updatedAt,
          });
        }
        if (existing.status === "archived" && input.status !== "archived") {
          const collision = sql<{ projectId: string }>`
            SELECT projectId FROM sh_project
            WHERE slug = ${existing.slug} AND status != 'archived' AND projectId != ${existing.projectId} LIMIT 1
          `[0];
          if (collision) throw new ProjectStoreError("slug_conflict", { slug: existing.slug, projectId: collision.projectId });
        }
        const ts = Math.max(now(), existing.updatedAt + 1);
        sql`UPDATE sh_project SET status = ${input.status}, updatedAt = ${ts} WHERE projectId = ${existing.projectId}`;
        return projects.get(existing.projectId)!;
      });
    },

    setSpec(rawInput: ProjectSetSpec): ProjectRow {
      const parsed = ProjectSetSpecSchema.safeParse(rawInput);
      if (!parsed.success) throw new ProjectStoreError("invalid_input", { issues: parsed.error.issues });
      const input = parsed.data;
      return tx(() => {
        const existing = projects.get(input.projectId);
        if (!existing) throw new ProjectStoreError("project_not_found", { projectId: input.projectId });
        if (existing.status === "archived") throw new ProjectStoreError("project_archived", { projectId: existing.projectId });
        if (existing.updatedAt !== input.expectedUpdatedAt) {
          throw new ProjectStoreError("project_stale", {
            projectId: existing.projectId,
            expectedUpdatedAt: input.expectedUpdatedAt,
            currentUpdatedAt: existing.updatedAt,
          });
        }
        if (input.blueprintArtifactId !== undefined) assertValidBlueprint(input.blueprintArtifactId);
        const ts = Math.max(now(), existing.updatedAt + 1);
        const nextGoal = input.goal === undefined ? existing.goal : input.goal && input.goal.length > 0 ? input.goal : null;
        const nextBlueprint = input.blueprintArtifactId !== undefined ? input.blueprintArtifactId : existing.blueprintArtifactId;
        sql`
          UPDATE sh_project SET
            specText = ${input.specText}, specUpdatedAt = ${ts},
            goal = ${nextGoal}, blueprintArtifactId = ${nextBlueprint}, updatedAt = ${ts}
          WHERE projectId = ${existing.projectId}
        `;
        return projects.get(existing.projectId)!;
      });
    },

    attachThread(projectId: string, threadId: string, actorRef?: string): ThreadRow {
      return tx(() => {
        const project = projects.get(projectId);
        if (!project) throw new ProjectStoreError("project_not_found", { projectId });
        if (project.status === "archived") throw new ProjectStoreError("project_archived", { projectId });
        const thread = getThread(threadId);
        if (!thread) throw new ProjectStoreError("thread_not_found", { threadId });
        const previousProjectId = thread.projectId ?? null;
        sql`UPDATE sh_thread SET projectId = ${projectId} WHERE threadId = ${threadId}`;
        if (previousProjectId !== projectId) {
          timelineAdd(threadId, "note", `归入项目「${project.name}」（#${project.slug}）`, {
            projectId,
            ...(previousProjectId ? { previousProjectId } : {}),
            ...(actorRef ? { by: actorRef } : {}),
          });
        }
        return getThread(threadId)!;
      });
    },

    detachThread(projectId: string, threadId: string, actorRef?: string): ThreadRow {
      return tx(() => {
        const project = projects.get(projectId);
        if (!project) throw new ProjectStoreError("project_not_found", { projectId });
        const thread = getThread(threadId);
        if (!thread) throw new ProjectStoreError("thread_not_found", { threadId });
        if (thread.projectId !== null && thread.projectId !== undefined && thread.projectId !== projectId) {
          throw new ProjectStoreError("thread_project_mismatch", { threadId, projectId, actualProjectId: thread.projectId });
        }
        if (thread.projectId === projectId) {
          sql`UPDATE sh_thread SET projectId = NULL WHERE threadId = ${threadId}`;
          timelineAdd(threadId, "note", `移出项目「${project.name}」（#${project.slug}）`, {
            projectId,
            ...(actorRef ? { by: actorRef } : {}),
          });
        }
        return getThread(threadId)!;
      });
    },

    /** Derives non-archived Roles associated with a Project (`leadRoleId` ∪ unarchived Threads' `ownerRoleId`, §4.3). */
    associatedRoleIds(projectId: string): string[] {
      const project = projects.get(projectId);
      if (!project) return [];
      const candidateIds = new Set<string>();
      if (project.leadRoleId) {
        const leadStatus = getRoleStatus(project.leadRoleId);
        if (leadStatus !== null && leadStatus !== "archived") candidateIds.add(project.leadRoleId);
      }
      const ownedRows = sql<{ ownerRoleId: string }>`
        SELECT DISTINCT ownerRoleId FROM sh_thread
        WHERE projectId = ${projectId} AND archived = 0 AND ownerRoleId IS NOT NULL ORDER BY ownerRoleId ASC
      `;
      for (const row of ownedRows) {
        const st = getRoleStatus(row.ownerRoleId);
        if (st !== null && st !== "archived") candidateIds.add(row.ownerRoleId);
      }
      return [...candidateIds];
    },

    /** Read-time 7-day UTC Steward + Worker spend roll-up per Project (§4.4 & §7.2). */
    spend7dByProject(at = now()): Map<string, ProjectSpendSummary> {
      const dayKeys = utcDayRange(at, 7);
      const startDay = dayKeys[0]!;
      const endDay = dayKeys[dayKeys.length - 1]!;
      const out = new Map<string, ProjectSpendSummary>();

      const stewardRows = sql<{ projectId: string; costUsd: number; tokens: number }>`
        SELECT t.projectId AS projectId, COALESCE(SUM(u.costUsd), 0) AS costUsd, COALESCE(SUM(u.tokens), 0) AS tokens
        FROM sh_usage_event u
        LEFT JOIN sh_run r ON r.operationId = u.operationId
        INNER JOIN sh_thread t ON t.threadId = COALESCE(u.threadId, r.routedThreadId)
        WHERE u.day >= ${startDay} AND u.day <= ${endDay} AND t.projectId IS NOT NULL
        GROUP BY t.projectId
      `;
      for (const row of stewardRows) {
        out.set(row.projectId, {
          stewardTokens: Math.max(0, Math.round(row.tokens)),
          stewardCostUsd: cleanUsd(row.costUsd),
          workerTokens: 0,
          workerReportedCostUsd: 0,
        });
      }

      const workerRows = sql<{ projectId: string; tokens: number; costUsd: number }>`
        SELECT t.projectId AS projectId, COALESCE(SUM(w.totalTokens), 0) AS tokens, COALESCE(SUM(COALESCE(w.costUsd, 0)), 0) AS costUsd
        FROM sh_worker_usage w
        INNER JOIN sh_thread t ON t.threadId = w.threadId
        WHERE w.day >= ${startDay} AND w.day <= ${endDay} AND t.projectId IS NOT NULL
        GROUP BY t.projectId
      `;
      for (const row of workerRows) {
        const cur = out.get(row.projectId) ?? { stewardTokens: 0, stewardCostUsd: 0, workerTokens: 0, workerReportedCostUsd: 0 };
        cur.workerTokens = Math.max(0, Math.round(row.tokens));
        cur.workerReportedCostUsd = cleanUsd(row.costUsd);
        out.set(row.projectId, cur);
      }
      return out;
    },
  };

  const deps = createThreadDepStore({ sql, tx, now, getThread, timelineAdd });
  return { projects, deps };
}
