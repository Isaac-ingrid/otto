// Durable storage for sh_role_suggestion and sh_inbound_route (ADR-0024).
import {
  InboundRouteFilterSchema,
  isValidInboundSource,
  ProposedRoleActionSchema,
  ROLE_SUGGESTION_QUIET_MS,
  ROLE_SUGGESTION_SNOOZE_MS,
  type InboundRouteFilter,
  type InboundRouteSource,
  type InboundRouteUpsert,
  type InboundThreadStrategy,
  type ProposedRoleAction,
  type RoleStatus,
  type SuggestionSeverity,
  type SuggestionStatus,
} from "@isaac2ingrid/protocol";
import { jsonOrNull, type LedgerSql } from "./ledger-types.ts";

export interface RoleSuggestionRow {
  suggestionId: string;
  roleId: string;
  dedupeKey: string;
  severity: SuggestionSeverity;
  title: string;
  rationale: string;
  repoId: string | null;
  threadId: string | null;
  proposedAction: ProposedRoleAction | null;
  proposedActionJson: string | null;
  provenance: string;
  status: SuggestionStatus;
  snoozedUntil: number | null;
  quietUntil: number | null;
  resolvedThreadId: string | null;
  createdAt: number;
  decidedAt: number | null;
  subjectKey: string | null;
  issueKey: string | null;
  subjectRevision: string | null;
  startedAt: number | null;
}

export interface InboundRouteRow {
  routeId: string;
  source: InboundRouteSource;
  repoId: string | null;
  repoPattern: string;
  eventTypes: string[];
  filter: InboundRouteFilter | null;
  targetRoleId: string;
  threadStrategy: InboundThreadStrategy;
  priority: number;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

const viewSuggestion = (r: Record<string, unknown>): RoleSuggestionRow => {
  const rawJson = (r.proposedActionJson as string | null) ?? null;
  let parsedAction: ProposedRoleAction | null = null;
  if (rawJson) {
    const raw = jsonOrNull<unknown>(rawJson);
    const parsed = ProposedRoleActionSchema.safeParse(raw);
    if (parsed.success) parsedAction = parsed.data;
  }
  const sev = r.severity === "urgent" || r.severity === "warn" ? r.severity : "info";
  const st =
    r.status === "accepted" || r.status === "dismissed" || r.status === "snoozed" || r.status === "failed"
      ? r.status
      : "pending";
  return {
    suggestionId: r.suggestionId as string,
    roleId: r.roleId as string,
    dedupeKey: r.dedupeKey as string,
    severity: sev,
    title: r.title as string,
    rationale: r.rationale as string,
    repoId: (r.repoId as string | null) ?? null,
    threadId: (r.threadId as string | null) ?? null,
    proposedAction: parsedAction,
    proposedActionJson: rawJson,
    provenance: r.provenance as string,
    status: st,
    snoozedUntil: typeof r.snoozedUntil === "number" ? r.snoozedUntil : null,
    quietUntil: typeof r.quietUntil === "number" ? r.quietUntil : null,
    resolvedThreadId: (r.resolvedThreadId as string | null) ?? null,
    createdAt: Number(r.createdAt ?? 0),
    decidedAt: typeof r.decidedAt === "number" ? r.decidedAt : null,
    subjectKey: (r.subjectKey as string | null) ?? null,
    issueKey: (r.issueKey as string | null) ?? null,
    subjectRevision: (r.subjectRevision as string | null) ?? null,
    startedAt: typeof r.startedAt === "number" ? r.startedAt : null,
  };
};

const viewRoute = (r: Record<string, unknown>): InboundRouteRow | null => {
  const rawSource = typeof r.source === "string" ? r.source : "";
  if (!isValidInboundSource(rawSource)) return null;
  let filter: InboundRouteFilter | null = null;
  if (typeof r.filterJson === "string" && r.filterJson.trim().length > 0) {
    const rawFilter = jsonOrNull<unknown>(r.filterJson);
    if (!rawFilter) return null;
    const parsed = InboundRouteFilterSchema.safeParse(rawFilter);
    if (!parsed.success) return null;
    filter = parsed.data;
  }
  return {
    routeId: r.routeId as string,
    source: rawSource,
    repoId: (r.repoId as string | null) ?? null,
    repoPattern: String(r.repoPattern ?? "*"),
    eventTypes: jsonOrNull<string[]>(r.eventTypesJson as string | null) ?? ["*"],
    filter,
    targetRoleId: r.targetRoleId as string,
    threadStrategy: r.threadStrategy === "role_home" ? "role_home" : "by_external_ref",
    priority: Number(r.priority ?? 100),
    enabled: Number(r.enabled ?? 1) === 1,
    createdAt: Number(r.createdAt ?? 0),
    updatedAt: Number(r.updatedAt ?? 0),
  };
};

export function createRoleSuggestionAndRouteStores(deps: {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  getRoleStatus: (roleId: string) => RoleStatus | null;
  onStoreError: (code: "route_not_found" | "suggestion_not_found" | "suggestion_not_open" | "suggestion_stale" | "role_not_found", details?: Record<string, unknown>) => never;
}) {
  const { sql, tx, now, getRoleStatus, onStoreError } = deps;

  /** Deterministically reopens expired snoozed suggestions only when an expired row actually exists. */
  const reopenExpiredSnoozed = (roleId?: string): void => {
    const ts = now();
    const expired = roleId
      ? sql<{ n: number }>`
          SELECT 1 AS n FROM sh_role_suggestion
          WHERE roleId = ${roleId} AND status = 'snoozed' AND snoozedUntil IS NOT NULL AND snoozedUntil <= ${ts}
          LIMIT 1
        `
      : sql<{ n: number }>`
          SELECT 1 AS n FROM sh_role_suggestion
          WHERE status = 'snoozed' AND snoozedUntil IS NOT NULL AND snoozedUntil <= ${ts}
          LIMIT 1
        `;
    if (expired.length === 0) return;
    if (roleId) {
      sql`
        UPDATE sh_role_suggestion SET status = 'pending', snoozedUntil = NULL
        WHERE roleId = ${roleId} AND status = 'snoozed' AND snoozedUntil IS NOT NULL AND snoozedUntil <= ${ts}
      `;
    } else {
      sql`
        UPDATE sh_role_suggestion SET status = 'pending', snoozedUntil = NULL
        WHERE status = 'snoozed' AND snoozedUntil IS NOT NULL AND snoozedUntil <= ${ts}
      `;
    }
  };

  const roleSuggestions = {
    // Only the receipt of a started worker counts. The command embeds the generation
    // that the Owner actually saw. A receipt may race the acceptance transaction.
    workerStarted(cmdId: string | null, at: number) {
      const match = /^(?:role-sug|suggest):(sug_[\w-]+):(\d+)(?::(?:arch|leg\d+))?$/.exec(cmdId ?? "");
      if (!match) return;
      sql`UPDATE sh_role_suggestion SET startedAt = ${at}
          WHERE suggestionId = ${match[1]!} AND createdAt = ${Number(match[2])}
            AND startedAt IS NULL AND status IN ('pending','snoozed','accepted')`;
    },
    // Projection for the authenticated Owner only. Never feed this into Role briefs.
    ownerPending() {
      reopenExpiredSnoozed();
      const groups = new Map<string, { title: string; rationale: string; threadId: string | null;
        subjectKey: string; inspection: boolean; members: {roleId: string; suggestionId: string; createdAt: number}[] }>();
      for (const row of sql<RoleSuggestionRow>`SELECT roleId, suggestionId, createdAt, title, rationale,
          threadId, provenance, subjectKey, issueKey, subjectRevision FROM sh_role_suggestion
          WHERE status = 'pending' AND subjectKey IS NOT NULL AND issueKey IS NOT NULL
            AND subjectRevision IS NOT NULL ORDER BY createdAt DESC, suggestionId`) {
        const key = JSON.stringify([row.subjectKey, row.issueKey, row.subjectRevision]);
        const group = groups.get(key) ?? { title: row.title, rationale: row.rationale, threadId: row.threadId,
          subjectKey: row.subjectKey!, inspection: row.provenance.startsWith("inspection:"), members: [] };
        group.members.push({ roleId: row.roleId, suggestionId: row.suggestionId, createdAt: row.createdAt });
        groups.set(key, group);
      }
      return [...groups.values()];
    },
    get(suggestionId: string): RoleSuggestionRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_role_suggestion WHERE suggestionId = ${suggestionId}`[0];
      if (!row) return null;
      const ts = now();
      if (row.status === "snoozed" && typeof row.snoozedUntil === "number" && row.snoozedUntil <= ts) {
        sql`
          UPDATE sh_role_suggestion SET status = 'pending', snoozedUntil = NULL
          WHERE suggestionId = ${suggestionId} AND status = 'snoozed' AND snoozedUntil <= ${ts}
        `;
        const refreshed = sql<Record<string, unknown>>`SELECT * FROM sh_role_suggestion WHERE suggestionId = ${suggestionId}`[0];
        return refreshed ? viewSuggestion(refreshed) : null;
      }
      return viewSuggestion(row);
    },
    list(roleId: string, status?: SuggestionStatus): RoleSuggestionRow[] {
      reopenExpiredSnoozed(roleId);
      const rows = status
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_role_suggestion WHERE roleId = ${roleId} AND status = ${status} ORDER BY createdAt DESC, suggestionId DESC
          `
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_role_suggestion WHERE roleId = ${roleId} ORDER BY createdAt DESC, suggestionId DESC
          `;
      return rows.map(viewSuggestion);
    },
    pendingCountsByRole(): Map<string, number> {
      reopenExpiredSnoozed();
      const counts = new Map<string, number>();
      for (const r of sql<{ roleId: string; n: number }>`
        SELECT roleId, COUNT(*) AS n FROM sh_role_suggestion WHERE status = 'pending' GROUP BY roleId
      `) {
        counts.set(r.roleId, Number(r.n));
      }
      return counts;
    },
    record(input: {
      roleId: string;
      dedupeKey: string;
      severity?: SuggestionSeverity;
      title: string;
      rationale: string;
      repoId?: string | null;
      threadId?: string | null;
      proposedAction?: ProposedRoleAction | null;
      subjectKey?: string | null;
      issueKey?: string | null;
      subjectRevision?: string | null;
      provenance: string;
    }): { outcome: "created" | "refreshed" | "suppressed_cooldown"; suggestion: RoleSuggestionRow } {
      return tx(() => {
        reopenExpiredSnoozed(input.roleId);
        const ts = now();
        const actionJson = input.proposedAction ? JSON.stringify(ProposedRoleActionSchema.parse(input.proposedAction)) : null;
        const severity: SuggestionSeverity = input.severity ?? "info";
        const { subjectKey = null, issueKey = null, subjectRevision = null } = input;
        if (input.provenance.startsWith("inspection:") && (severity === "urgent" || actionJson || !subjectKey || !issueKey || !subjectRevision)) {
          throw new Error("inspection_boundary");
        }
        const existingRow = sql<Record<string, unknown>>`
          SELECT * FROM sh_role_suggestion WHERE roleId = ${input.roleId} AND dedupeKey = ${input.dedupeKey} LIMIT 1
        `[0];
        if (existingRow) {
          const existing = viewSuggestion(existingRow);
          if (existing.provenance.startsWith("inspection:") !== input.provenance.startsWith("inspection:")) {
            throw new Error("inspection_key_reserved");
          }
          if (existing.status === "pending" || existing.status === "snoozed") {
            // Plan §4.2 / ADR-0024 Decision 7: while pending/snoozed, ONLY refresh rationale so a
            // pre-rendered approval card can never be silently swapped to a different action.
            sql`
              UPDATE sh_role_suggestion SET
                rationale = ${input.rationale}
              WHERE suggestionId = ${existing.suggestionId}
            `;
            return { outcome: "refreshed", suggestion: roleSuggestions.get(existing.suggestionId)! };
          }
        }
        // Legacy suggestions use their Role-local key. Versioned ones retain the
        // same cooldown even when a producer changes its dedupeKey.
        const cooldown = (row: RoleSuggestionRow) =>
          (row.status === "dismissed" && row.quietUntil !== null && ts < row.quietUntil) ||
          (row.status === "accepted" && row.startedAt !== null && ts < row.startedAt + 14 * 86_400_000);
        const candidates = subjectKey && issueKey && subjectRevision
          ? sql<Record<string, unknown>>`SELECT * FROM sh_role_suggestion WHERE roleId = ${input.roleId}
              AND subjectKey = ${subjectKey} AND issueKey = ${issueKey} AND subjectRevision = ${subjectRevision}
              AND status IN ('dismissed','accepted')`
          : existingRow && (existingRow.subjectRevision ?? null) === subjectRevision ? [existingRow] : [];
        const quiet = candidates.map(viewSuggestion).find(cooldown);
        if (quiet) return { outcome: "suppressed_cooldown", suggestion: quiet };
        if (existingRow) {
          const existing = viewSuggestion(existingRow);
          const nextCreatedAt = Math.max(ts, existing.createdAt + 1);
          sql`
            UPDATE sh_role_suggestion SET
              severity = ${severity},
              title = ${input.title},
              rationale = ${input.rationale},
              repoId = ${input.repoId ?? null},
              threadId = ${input.threadId ?? null},
              proposedActionJson = ${actionJson},
              provenance = ${input.provenance},
              subjectKey = ${subjectKey}, issueKey = ${issueKey}, subjectRevision = ${subjectRevision}, startedAt = NULL,
              status = 'pending',
              snoozedUntil = NULL,
              quietUntil = NULL,
              resolvedThreadId = NULL,
              decidedAt = NULL,
              createdAt = ${nextCreatedAt}
            WHERE suggestionId = ${existing.suggestionId}
          `;
          return { outcome: "created", suggestion: roleSuggestions.get(existing.suggestionId)! };
        }
        const suggestionId = `sug_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
        sql`
          INSERT INTO sh_role_suggestion (
            suggestionId, roleId, dedupeKey, severity, title, rationale, repoId, threadId,
            proposedActionJson, provenance, status, createdAt, subjectKey, issueKey, subjectRevision
          )
          VALUES (
            ${suggestionId}, ${input.roleId}, ${input.dedupeKey}, ${severity}, ${input.title}, ${input.rationale},
            ${input.repoId ?? null}, ${input.threadId ?? null}, ${actionJson}, ${input.provenance}, 'pending', ${ts},
            ${subjectKey}, ${issueKey}, ${subjectRevision}
          )
        `;
        return { outcome: "created", suggestion: roleSuggestions.get(suggestionId)! };
      });
    },
    snooze(roleId: string, suggestionId: string, durationMs = ROLE_SUGGESTION_SNOOZE_MS, expectedCreatedAt?: number): RoleSuggestionRow {
      return tx(() => {
        const current = roleSuggestions.get(suggestionId);
        if (!current || current.roleId !== roleId) throw onStoreError("suggestion_not_found");
        if (current.status !== "pending" && current.status !== "snoozed") throw onStoreError("suggestion_not_open");
        if (expectedCreatedAt !== undefined && current.createdAt !== expectedCreatedAt) {
          throw onStoreError("suggestion_stale", { expectedCreatedAt, currentCreatedAt: current.createdAt });
        }
        const ts = now();
        sql`
          UPDATE sh_role_suggestion SET status = 'snoozed', snoozedUntil = ${ts + Math.max(60_000, durationMs)}, decidedAt = ${ts}
          WHERE suggestionId = ${suggestionId} AND createdAt = ${current.createdAt}
        `;
        return roleSuggestions.get(suggestionId)!;
      });
    },
    dismiss(roleId: string, suggestionId: string, quietMs = ROLE_SUGGESTION_QUIET_MS, expectedCreatedAt?: number): RoleSuggestionRow {
      return tx(() => {
        const current = roleSuggestions.get(suggestionId);
        if (!current || current.roleId !== roleId) throw onStoreError("suggestion_not_found");
        if (current.status !== "pending" && current.status !== "snoozed") throw onStoreError("suggestion_not_open");
        if (expectedCreatedAt !== undefined && current.createdAt !== expectedCreatedAt) {
          throw onStoreError("suggestion_stale", { expectedCreatedAt, currentCreatedAt: current.createdAt });
        }
        const ts = now();
        sql`
          UPDATE sh_role_suggestion SET status = 'dismissed', quietUntil = ${ts + Math.max(0, quietMs)}, decidedAt = ${ts}
          WHERE suggestionId = ${suggestionId} AND createdAt = ${current.createdAt}
        `;
        return roleSuggestions.get(suggestionId)!;
      });
    },
    /**
     * UX-3b: Owner-explicit replacement of a pending/snoozed suggestion's proposed action with a
     * server re-stamped version (targets / skill versions / token only). Bumps `createdAt` so any
     * stale approval card receives `suggestion_stale`. Never invoked from model tools.
     */
    restampAction(
      roleId: string,
      suggestionId: string,
      expectedCreatedAt: number,
      nextAction: ProposedRoleAction,
    ): RoleSuggestionRow {
      return tx(() => {
        const current = roleSuggestions.get(suggestionId);
        if (!current || current.roleId !== roleId) throw onStoreError("suggestion_not_found");
        if (current.status !== "pending" && current.status !== "snoozed") throw onStoreError("suggestion_not_open");
        if (current.createdAt !== expectedCreatedAt) {
          throw onStoreError("suggestion_stale", { expectedCreatedAt, currentCreatedAt: current.createdAt });
        }
        const actionJson = JSON.stringify(ProposedRoleActionSchema.parse(nextAction));
        const nextCreatedAt = Math.max(now(), current.createdAt + 1);
        sql`
          UPDATE sh_role_suggestion SET proposedActionJson = ${actionJson}, createdAt = ${nextCreatedAt}, startedAt = NULL
          WHERE suggestionId = ${suggestionId} AND createdAt = ${current.createdAt}
        `;
        return roleSuggestions.get(suggestionId)!;
      });
    },
    markAccepted(
      roleId: string,
      suggestionId: string,
      resolvedThreadId?: string | null,
      expectedCreatedAt?: number,
      receipt?: "applied",
    ): RoleSuggestionRow {
      return tx(() => {
        const current = roleSuggestions.get(suggestionId);
        if (!current || current.roleId !== roleId) throw onStoreError("suggestion_not_found");
        if (current.status !== "pending" && current.status !== "snoozed") throw onStoreError("suggestion_not_open");
        if (expectedCreatedAt !== undefined && current.createdAt !== expectedCreatedAt) {
          throw onStoreError("suggestion_stale", { expectedCreatedAt, currentCreatedAt: current.createdAt });
        }
        sql`
          UPDATE sh_role_suggestion SET status = 'accepted', resolvedThreadId = ${resolvedThreadId ?? current.threadId ?? null},
            startedAt = COALESCE(startedAt, ${receipt === "applied" ? now() : null}), decidedAt = ${now()}
          WHERE suggestionId = ${suggestionId} AND createdAt = ${current.createdAt}
        `;
        return roleSuggestions.get(suggestionId)!;
      });
    },
    markFailed(
      roleId: string,
      suggestionId: string,
      failureReason: string,
      expectedCreatedAt?: number,
    ): RoleSuggestionRow {
      return tx(() => {
        const current = roleSuggestions.get(suggestionId);
        if (!current || current.roleId !== roleId) throw onStoreError("suggestion_not_found");
        if (current.status !== "pending" && current.status !== "snoozed") throw onStoreError("suggestion_not_open");
        if (expectedCreatedAt !== undefined && current.createdAt !== expectedCreatedAt) {
          throw onStoreError("suggestion_stale", { expectedCreatedAt, currentCreatedAt: current.createdAt });
        }
        const annotatedRationale = `${current.rationale}\n[批准校验失败: ${failureReason}]`.slice(0, 1200);
        sql`
          UPDATE sh_role_suggestion
          SET status = 'failed', rationale = ${annotatedRationale}, decidedAt = ${now()}
          WHERE suggestionId = ${suggestionId} AND createdAt = ${current.createdAt}
        `;
        return roleSuggestions.get(suggestionId)!;
      });
    },
  };

  const inboundRoutes = {
    get(routeId: string): InboundRouteRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_inbound_route WHERE routeId = ${routeId}`[0];
      return row ? viewRoute(row) : null;
    },
    list(opts?: { targetRoleId?: string; source?: InboundRouteSource; enabledOnly?: boolean }): InboundRouteRow[] {
      const rows = sql<Record<string, unknown>>`
        SELECT * FROM sh_inbound_route ORDER BY priority ASC, routeId ASC
      `
        .map(viewRoute)
        .filter((r): r is InboundRouteRow => r !== null);
      return rows.filter((r) => {
        if (opts?.targetRoleId && r.targetRoleId !== opts.targetRoleId) return false;
        if (opts?.source && r.source !== opts.source) return false;
        if (opts?.enabledOnly && !r.enabled) return false;
        return true;
      });
    },
    upsert(input: InboundRouteUpsert): InboundRouteRow {
      return tx(() => {
        const ts = now();
        const roleStatus = getRoleStatus(input.targetRoleId);
        if (!roleStatus || roleStatus === "archived") {
          onStoreError("role_not_found", { roleId: input.targetRoleId });
        }
        const routeId = input.routeId ?? `route_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const eventTypesJson = JSON.stringify(input.eventTypes);
        const filterJson = input.filter ? JSON.stringify(input.filter) : null;
        sql`
          INSERT INTO sh_inbound_route (
            routeId, source, repoId, repoPattern, eventTypesJson, filterJson, targetRoleId, threadStrategy, priority, enabled, createdAt, updatedAt
          )
          VALUES (
            ${routeId}, ${input.source}, ${input.repoId ?? null}, ${input.repoPattern}, ${eventTypesJson}, ${filterJson},
            ${input.targetRoleId}, ${input.threadStrategy}, ${input.priority}, ${input.enabled ? 1 : 0}, ${ts}, ${ts}
          )
          ON CONFLICT(routeId) DO UPDATE SET
            source = excluded.source,
            repoId = excluded.repoId,
            repoPattern = excluded.repoPattern,
            eventTypesJson = excluded.eventTypesJson,
            filterJson = excluded.filterJson,
            targetRoleId = excluded.targetRoleId,
            threadStrategy = excluded.threadStrategy,
            priority = excluded.priority,
            enabled = excluded.enabled,
            updatedAt = excluded.updatedAt
        `;
        return inboundRoutes.get(routeId)!;
      });
    },
    setEnabled(routeId: string, enabled: boolean): InboundRouteRow {
      const existing = inboundRoutes.get(routeId);
      if (!existing) onStoreError("route_not_found");
      sql`UPDATE sh_inbound_route SET enabled = ${enabled ? 1 : 0}, updatedAt = ${now()} WHERE routeId = ${routeId}`;
      return inboundRoutes.get(routeId)!;
    },
    delete(routeId: string): boolean {
      sql`DELETE FROM sh_inbound_route WHERE routeId = ${routeId}`;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },
  };

  return { roleSuggestions, inboundRoutes };
}
