// Deterministic owner control plane for three-layer memory, proactive schedules, and PR watches.
// Zero LLM calls, zero worker dispatches: remains 100% operational when over daily budget or offline.
import { ACCOUNT_V1_AGENTS, AgentProfileSchema, type AgentProfile } from "@isaac2ingrid/protocol";
import { effectiveSlotsForAgent } from "./account-slots.ts";
import type { BudgetState } from "./budget.ts";
import { watchPrUntilMergedForControlPlane } from "./dep-pr-observer.ts";
import { MAX_AUTO_HOPS, type Ledger, type RunRow } from "./ledger.ts";
import type { FtsIntegrityResult, StorageHealthReport } from "./ledger-retention.ts";
import { checkReplay, ENTITY_ID, REQUEST_ID, saveReplay } from "./control-plane-replay.ts";
import { isNoteKind, type NoteKind, type NoteLayer, type NoteRow, type NotesUsageSummary } from "./notes.ts";
import type { PrWatchFailureBrief, PrWatchRow } from "./pr-watch.ts";
import { WorkspaceError } from "./workspace.ts";

const ARCHIVE_LIST_LIMIT = 50;
const HISTORY_LIMIT = 20;

export interface ControlPlaneSummary {
  residentUsedChars: number;
  residentCapChars: number;
  unconfirmedNotes: number;
  pressureCount: number;
  activeRoutines: number;
  pausedRoutines: number;
  openFollowups: number;
  activePrWatches: number;
}

export interface ControlPlaneDeps {
  ledger: Ledger;
  tx<T>(fn: () => T): T;
  budget(): BudgetState;
  listSdkSchedules(): Promise<Array<{ id: string; time?: number }>>;
  pauseRoutine(routineId: string, paused: boolean): Promise<{ ok: true; what: string } | { ok: false; reason: string }>;
  cancelSchedule(scheduleId: string): Promise<{ ok: true; what: string } | { ok: false; reason: string }>;
  listPrWatches(): PrWatchRow[];
  summarizePrWatchFailure?(watch: PrWatchRow): PrWatchFailureBrief;
  cancelPrWatch(watchId: string): boolean;
  createPrWatch?(input: {
    id: string;
    threadId: string;
    url: string;
    watchGoal?: "ci_pass" | "merged";
  }): PrWatchRow;
  armPrWatches?(): Promise<void>;
  onChanged?(): void;
  audit(reason: string, detail: string): void;
}

export function buildControlPlaneSummary(ledger: Ledger, activePrWatches: number): ControlPlaneSummary {
  const usage = ledger.notes.usage();
  const routines = ledger.routines.list();
  const followups = ledger.followups.list();
  let activeRoutines = 0;
  let pausedRoutines = 0;
  for (const r of routines) {
    if (r.status === "active") activeRoutines += 1;
    else if (r.status === "paused") pausedRoutines += 1;
  }
  let openFollowups = 0;
  for (const f of followups) if (f.status === "open") openFollowups += 1;
  return {
    residentUsedChars: usage.resident.usedChars,
    residentCapChars: usage.resident.capChars,
    unconfirmedNotes: usage.unconfirmedCount,
    pressureCount: usage.pressure.length,
    activeRoutines,
    pausedRoutines,
    openFollowups,
    activePrWatches,
  };
}

export interface MemoryViewResult {
  notes: NoteRow[];
  usage: NotesUsageSummary;
  repos: Array<{
    id: string;
    name: string;
    machine: string | null;
    deviceId: string;
    online: boolean;
    capabilityKind: "git" | "plain";
  }>;
  roles: Array<{
    roleId: string;
    slug: string;
    name: string;
    status: string;
  }>;
}

export function readMemoryControlPlane(ledger: Ledger, searchParams: URLSearchParams): MemoryViewResult {
  const rawLayer = searchParams.get("layer") ?? "active";
  if (rawLayer !== "active" && rawLayer !== "all" && rawLayer !== "resident" && rawLayer !== "project" && rawLayer !== "role" && rawLayer !== "archive") {
    throw new WorkspaceError("bad_request", 400);
  }
  const repoId = searchParams.get("repoId")?.trim() || undefined;
  if (repoId !== undefined && !ENTITY_ID.test(repoId)) throw new WorkspaceError("bad_request", 400);
  const roleId = searchParams.get("roleId")?.trim() || undefined;
  if (roleId !== undefined && !ENTITY_ID.test(roleId)) throw new WorkspaceError("bad_request", 400);
  const q = searchParams.get("q")?.trim() ?? "";
  if (q.length > 256) throw new WorkspaceError("bad_request", 400);

  let notes: NoteRow[];
  if (q.length > 0) {
    const layers: NoteLayer[] | undefined =
      rawLayer === "all"
        ? undefined
        : rawLayer === "active"
          ? roleId
            ? ["resident", "project", "role"]
            : ["resident", "project"]
          : [rawLayer];
    notes = ledger.notes.search(q, {
      ...(layers ? { layers } : {}),
      ...(repoId ? { repoIds: [repoId] } : {}),
      ...(roleId ? { roleIds: [roleId] } : rawLayer === "role" || rawLayer === "all" ? { includeAllRoles: true } : {}),
    });
  } else if (rawLayer === "active") {
    notes = ledger.notes.list({ ...(repoId ? { scopeRepoId: repoId } : {}), ...(roleId ? { scopeRoleId: roleId } : {}) });
  } else {
    const listed = ledger.notes.list({
      layer: rawLayer,
      ...(repoId ? { scopeRepoId: repoId } : {}),
      ...(roleId ? { scopeRoleId: roleId } : rawLayer === "role" || rawLayer === "all" ? { includeAllRoles: true } : {}),
    });
    notes =
      rawLayer === "archive"
        ? [...listed].sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt)).slice(0, ARCHIVE_LIST_LIMIT)
        : listed;
  }

  const machineNames = new Map(ledger.machines.list().map((m) => [m.deviceId, m.name]));
  const repos = ledger.repos.list().map((r) => ({
    id: r.repoId,
    name: r.name,
    machine: machineNames.get(r.deviceId) ?? r.deviceId,
    deviceId: r.deviceId,
    online: r.online,
    capabilityKind: r.capabilityKind,
  }));
  const roles = ledger.roles.list({ includeArchived: true }).map((r) => ({
    roleId: r.roleId,
    slug: r.slug,
    name: r.name,
    status: r.status,
  }));
  return { notes, usage: ledger.notes.usage(), repos, roles };
}

const parseIdList = (raw: unknown): string[] | undefined => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 50 || raw.some((v) => typeof v !== "string" || !ENTITY_ID.test(v))) {
    throw new WorkspaceError("bad_request", 400);
  }
  return raw as string[];
};

export function mutateMemoryControlPlane(deps: Pick<ControlPlaneDeps, "ledger" | "tx" | "audit" | "onChanged">, body: Record<string, unknown>): unknown {
  const { id, action } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof action !== "string") {
    throw new WorkspaceError("bad_request", 400);
  }
  const { id: _ignored, ...rest } = body;
  const key = `mem:${id}`;
  const reqSig = JSON.stringify(rest);
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  const { notes } = deps.ledger;
  const commitOrThrow = (
    draft: Parameters<typeof notes.commit>[0],
    supersedes?: string[],
    evicts?: string[],
  ) => {
    const res = notes.commit(draft, {
      ...(supersedes ? { supersedes } : {}),
      ...(evicts ? { evicts } : {}),
      reported: true,
      noParkPressure: true,
    });
    if (!res.ok) {
      if (res.code === "capacity") {
        throw new WorkspaceError("capacity_exceeded", 409, {
          message: res.message,
          needsEviction: res.needsEviction,
        });
      }
      throw new WorkspaceError(res.code === "trust" ? "trust_violation" : res.code, 400, { message: res.message });
    }
    return res;
  };

  const result = deps.tx(() => {
    switch (action) {
      case "create": {
        const { layer, scopeRepoId, scopeRoleId, kind, text, pinned, supersedes, evicts } = body;
        if ((layer !== "resident" && layer !== "project" && layer !== "role") || typeof kind !== "string" || !isNoteKind(kind) || typeof text !== "string") {
          throw new WorkspaceError("bad_request", 400);
        }
        if (scopeRepoId !== undefined && (typeof scopeRepoId !== "string" || !ENTITY_ID.test(scopeRepoId))) {
          throw new WorkspaceError("bad_request", 400);
        }
        if (scopeRoleId !== undefined && (typeof scopeRoleId !== "string" || !ENTITY_ID.test(scopeRoleId))) {
          throw new WorkspaceError("bad_request", 400);
        }
        if (layer === "role") {
          if (typeof scopeRoleId !== "string") throw new WorkspaceError("role_not_found", 404);
          const targetRole = deps.ledger.roles.get(scopeRoleId);
          if (!targetRole) throw new WorkspaceError("role_not_found", 404);
          if (targetRole.status === "archived") throw new WorkspaceError("role_archived", 409);
        }
        if (pinned !== undefined && typeof pinned !== "boolean") throw new WorkspaceError("bad_request", 400);
        const committed = commitOrThrow(
          {
            text,
            kind: kind as NoteKind,
            source: "user_said",
            layer,
            ...(layer === "project" && typeof scopeRepoId === "string" ? { scopeRepoId } : {}),
            ...(layer === "role" && typeof scopeRoleId === "string" ? { scopeRoleId } : {}),
            evidence: "web:owner",
            confirmed: true,
          },
          parseIdList(supersedes),
          parseIdList(evicts),
        );
        if (pinned === true && !committed.note.pinned) {
          notes.pin(committed.note.noteId, true, { reported: true });
        }
        return { ok: true, id, note: notes.get(committed.note.noteId)!, bumped: committed.bumped };
      }
      case "pin": {
        const { noteId, pinned } = body;
        if (typeof noteId !== "string" || !ENTITY_ID.test(noteId) || typeof pinned !== "boolean") {
          throw new WorkspaceError("bad_request", 400);
        }
        const res = notes.pin(noteId, pinned, { reported: true });
        if (!res.ok) throw new WorkspaceError("note_not_found", 404);
        const updated = notes.get(noteId);
        if (!updated || updated.status === "removed") throw new WorkspaceError("note_not_found", 404);
        return { ok: true, id, note: updated };
      }
      case "confirm": {
        const { noteId } = body;
        if (typeof noteId !== "string" || !ENTITY_ID.test(noteId)) throw new WorkspaceError("bad_request", 400);
        const res = notes.confirm(noteId, "web:owner_confirm", { reported: true });
        if (!res.ok) {
          if (res.reason === "missing") throw new WorkspaceError("note_not_found", 404);
          if (res.reason === "removed" || res.reason === "superseded") throw new WorkspaceError("note_inactive", 409);
        }
        return { ok: true, id, note: notes.get(noteId)! };
      }
      case "promote": {
        const { noteId, evicts } = body;
        if (typeof noteId !== "string" || !ENTITY_ID.test(noteId)) throw new WorkspaceError("bad_request", 400);
        const basis = notes.get(noteId);
        if (!basis) throw new WorkspaceError("note_not_found", 404);
        if (basis.status !== "active") throw new WorkspaceError("note_inactive", 409);
        if (basis.layer === "resident") throw new WorkspaceError("already_resident", 400);
        if (basis.source === "connector") throw new WorkspaceError("connector_cannot_promote", 400);
        const wasPinned = basis.pinned;
        if (wasPinned) notes.pin(basis.noteId, false, { reported: true });
        if (!basis.confirmed) notes.confirm(basis.noteId, "web:owner_promote", { reported: true });
        const committed = commitOrThrow(
          {
            text: basis.text,
            kind: basis.kind,
            source: basis.source,
            layer: "resident",
            evidence: basis.confirmedBy ?? basis.evidence ?? `web:promote:${basis.noteId}`,
            confirmed: true,
          },
          [basis.noteId],
          parseIdList(evicts),
        );
        if (wasPinned && !committed.note.pinned) {
          notes.pin(committed.note.noteId, true, { reported: true });
        }
        return { ok: true, id, note: notes.get(committed.note.noteId)!, bumped: committed.bumped };
      }
      case "archive": {
        const { noteId } = body;
        if (typeof noteId !== "string" || !ENTITY_ID.test(noteId)) throw new WorkspaceError("bad_request", 400);
        const res = notes.archiveByOwner(noteId);
        if (!res.ok) {
          if (res.reason === "missing") throw new WorkspaceError("note_not_found", 404);
          if (res.reason === "pinned") throw new WorkspaceError("note_pinned", 409);
          throw new WorkspaceError("note_inactive", 409);
        }
        return { ok: true, id, note: notes.get(noteId)! };
      }
      case "remove": {
        const { noteId } = body;
        if (typeof noteId !== "string" || !ENTITY_ID.test(noteId)) throw new WorkspaceError("bad_request", 400);
        const res = notes.remove(noteId, { reported: true });
        if (!res.ok) throw new WorkspaceError("note_not_found", 404);
        return { ok: true, id, noteId };
      }
      case "dismiss_pressure": {
        const { pressureId } = body;
        if (!Number.isSafeInteger(pressureId) || (pressureId as number) < 1) {
          throw new WorkspaceError("bad_request", 400);
        }
        return { ok: true, id, dismissed: notes.dismissPressure(pressureId as number) };
      }
      default:
        throw new WorkspaceError("bad_request", 400);
    }
  });

  deps.tx(() => saveReplay(deps.ledger, key, reqSig, result));
  deps.audit("web_memory_mutated", action);
  deps.onChanged?.();
  return result;
}

export async function readSchedulesControlPlane(deps: ControlPlaneDeps) {
  const sdkSchedules = await deps.listSdkSchedules();
  const nextByScheduleId = new Map<string, number>();
  for (const s of sdkSchedules) {
    if (typeof s.id === "string" && typeof s.time === "number" && Number.isFinite(s.time)) {
      nextByScheduleId.set(s.id, Math.round(s.time * 1000));
    }
  }
  const repoNames = new Map(deps.ledger.repos.list().map((r) => [r.repoId, r.name]));
  const threadTitle = (threadId: string | null): string | null =>
    threadId ? (deps.ledger.threads.get(threadId)?.title ?? null) : null;

  const allRoutines = deps.ledger.routines.list();
  const liveRoutines = allRoutines
    .filter((r) => r.status === "active" || r.status === "paused")
    .sort((a, b) => Number(b.status === "active") - Number(a.status === "active") || b.createdAt - a.createdAt);
  const pastRoutines = allRoutines
    .filter((r) => r.status === "done" || r.status === "cancelled")
    .sort((a, b) => (b.lastRunAt ?? b.createdAt) - (a.lastRunAt ?? a.createdAt))
    .slice(0, HISTORY_LIMIT);
  const routines = [...liveRoutines, ...pastRoutines].map((r) => ({
    ...r,
    nextRunAt:
      r.status === "active"
        ? ((r.scheduleId ? nextByScheduleId.get(r.scheduleId) : undefined) ?? r.onceAt ?? null)
        : null,
    repoName: r.repoId ? (repoNames.get(r.repoId) ?? r.repoId) : null,
    threadTitle: threadTitle(r.threadId),
  }));

  const allFollowups = deps.ledger.followups.list();
  const openFollowups = allFollowups.filter((f) => f.status === "open").sort((a, b) => a.dueAt - b.dueAt);
  const pastFollowups = allFollowups
    .filter((f) => f.status !== "open")
    .sort((a, b) => (b.firedAt ?? b.createdAt) - (a.firedAt ?? a.createdAt))
    .slice(0, HISTORY_LIMIT);
  const followups = [...openFollowups, ...pastFollowups].map((f) => ({
    ...f,
    threadTitle: threadTitle(f.threadId),
  }));

  const prWatches = deps.listPrWatches().map((w) => ({
    ...w,
    threadTitle: threadTitle(w.threadId),
    ...(deps.summarizePrWatchFailure ? deps.summarizePrWatchFailure(w) : {}),
  }));

  const budget = deps.budget();
  return {
    routines,
    followups,
    prWatches,
    budget: {
      costUsd: budget.costUsd,
      limitUsd: budget.budgetUsd,
      over: budget.over,
      resetsAt: budget.resetsAt,
    },
  };
}

const inFlightScheduleReqs = new WeakMap<object, Map<string, { reqSig: string; promise: Promise<unknown> }>>();

export async function mutateSchedulesControlPlane(deps: ControlPlaneDeps, body: Record<string, unknown>): Promise<unknown> {
  const { id, action } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof action !== "string") {
    throw new WorkspaceError("bad_request", 400);
  }
  const { id: _ignored, ...rest } = body;
  const key = `sched:${id}`;
  const reqSig = JSON.stringify(rest);
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  let reqMap = inFlightScheduleReqs.get(deps.ledger);
  if (!reqMap) {
    reqMap = new Map();
    inFlightScheduleReqs.set(deps.ledger, reqMap);
  }
  const active = reqMap.get(key);
  if (active) {
    if (active.reqSig !== reqSig) throw new WorkspaceError("id_conflict", 409);
    return await active.promise;
  }

  const runPromise = (async () => {
    deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig }));
    let result: unknown;
    try {
      switch (action) {
        case "pause_routine": {
          const { routineId, paused } = body;
          if (typeof routineId !== "string" || !/^r_[\w-]{1,120}$/.test(routineId) || typeof paused !== "boolean") {
            throw new WorkspaceError("bad_request", 400);
          }
          const res = await deps.pauseRoutine(routineId, paused);
          if (!res.ok) {
            const exists = deps.ledger.routines.get(routineId) !== null;
            throw new WorkspaceError(exists ? "routine_inactive" : "not_found", exists ? 409 : 404, { message: res.reason });
          }
          result = { ok: true, id, routine: deps.ledger.routines.get(routineId) };
          break;
        }
        case "cancel_routine": {
          const { routineId } = body;
          if (typeof routineId !== "string" || !/^r_[\w-]{1,120}$/.test(routineId)) {
            throw new WorkspaceError("bad_request", 400);
          }
          const res = await deps.cancelSchedule(routineId);
          if (!res.ok) throw new WorkspaceError("not_found", 404, { message: res.reason });
          result = { ok: true, id, routine: deps.ledger.routines.get(routineId) };
          break;
        }
        case "cancel_followup": {
          const { followupId } = body;
          if (typeof followupId !== "string" || !/^f_[\w-]{1,120}$/.test(followupId)) {
            throw new WorkspaceError("bad_request", 400);
          }
          const res = await deps.cancelSchedule(followupId);
          if (!res.ok) throw new WorkspaceError("not_found", 404, { message: res.reason });
          result = { ok: true, id, followup: deps.ledger.followups.get(followupId) };
          break;
        }
        case "cancel_pr_watch": {
          const { watchId } = body;
          if (typeof watchId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(watchId)) {
            throw new WorkspaceError("bad_request", 400);
          }
          const cancelled = deps.cancelPrWatch(watchId);
          if (!cancelled) throw new WorkspaceError("not_found", 404);
          result = { ok: true, id, watchId };
          break;
        }
        case "watch_pr_until_merged": {
          result = await watchPrUntilMergedForControlPlane(deps, id, body);
          break;
        }
        default:
          throw new WorkspaceError("bad_request", 400);
      }
    } catch (err) {
      deps.ledger.webRequests.abandon(key);
      throw err;
    }

    deps.tx(() => saveReplay(deps.ledger, key, reqSig, result));
    deps.audit("web_schedule_mutated", action);
    deps.onChanged?.();
    return result;
  })();

  reqMap.set(key, { reqSig, promise: runPromise });
  try {
    return await runPromise;
  } finally {
    if (reqMap.get(key)?.promise === runPromise) reqMap.delete(key);
  }
}

export interface ProfilesControlPlaneView {
  profiles: AgentProfile[];
  machines: Array<{
    deviceId: string;
    name: string;
    online: boolean;
    agents: string[];
    agentAuthStatus: Record<string, string>;
    modelsByAgent: Record<string, Array<{ id: string; name: string }>>;
    accountsByAgent: Record<
      string,
      Array<{
        slot: string;
        enabled: boolean;
        needsSignIn: boolean;
        priority: number;
        authStatus: string;
      }>
    >;
  }>;
}

export function readProfilesControlPlane(ledger: Ledger): ProfilesControlPlaneView {
  const profiles = ledger.profiles.list();
  const v1SlotAgents = new Set<string>(ACCOUNT_V1_AGENTS);
  const machines = ledger.machines.list().map((m) => {
    const modelsByAgent: Record<string, Array<{ id: string; name: string }>> = {};
    for (const [agent, catalog] of Object.entries(m.modelCatalogs ?? {})) {
      if (catalog && Array.isArray(catalog.models) && catalog.models.length > 0) {
        modelsByAgent[agent] = catalog.models.map((entry) => ({ id: entry.id, name: entry.name }));
      }
    }
    const accountsByAgent: ProfilesControlPlaneView["machines"][number]["accountsByAgent"] = {};
    const slotAgents = new Set<string>(m.agents.filter((ag) => v1SlotAgents.has(ag)));
    for (const acc of m.accounts ?? []) slotAgents.add(acc.agent);
    for (const agent of slotAgents) {
      const { slots } = effectiveSlotsForAgent(m, agent);
      accountsByAgent[agent] = [...slots]
        .sort(
          (a, b) =>
            (a.slot === "default" ? 0 : 1) - (b.slot === "default" ? 0 : 1) ||
            a.priority - b.priority ||
            a.slot.localeCompare(b.slot),
        )
        .map((s) => ({
          slot: s.slot,
          enabled: s.enabled,
          needsSignIn: s.needsSignIn,
          priority: s.priority,
          authStatus: s.authStatus,
        }));
    }
    return {
      deviceId: m.deviceId,
      name: m.name,
      online: m.online,
      agents: m.agents,
      agentAuthStatus: m.agentAuthStatus ?? {},
      modelsByAgent,
      accountsByAgent,
    };
  });
  return { profiles, machines };
}

export function mutateProfilesControlPlane(
  deps: Pick<ControlPlaneDeps, "ledger" | "tx" | "audit" | "onChanged">,
  body: Record<string, unknown>,
): unknown {
  const { id, action } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof action !== "string") {
    throw new WorkspaceError("bad_request", 400);
  }
  const { id: _ignored, ...rest } = body;
  const key = `prof:${id}`;
  const reqSig = JSON.stringify(rest);
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  const result = deps.tx(() => {
    switch (action) {
      case "seed_defaults": {
        const profiles = deps.ledger.profiles.seedDefaultsFromMachines();
        return { ok: true, id, profiles };
      }
      case "upsert": {
        const candidate = typeof body.profile === "object" && body.profile !== null ? body.profile : null;
        const parsed = AgentProfileSchema.safeParse(candidate);
        if (!parsed.success) {
          throw new WorkspaceError("invalid_profile", 400, {
            message: parsed.error.issues.map((i) => i.message).join("; "),
          });
        }
        const saved = deps.ledger.profiles.upsert(parsed.data);
        return { ok: true, id, profile: saved };
      }
      case "toggle_enabled": {
        const { profileId, enabled } = body;
        if (typeof profileId !== "string" || !ENTITY_ID.test(profileId) || typeof enabled !== "boolean") {
          throw new WorkspaceError("bad_request", 400);
        }
        const existing = deps.ledger.profiles.get(profileId);
        if (!existing) throw new WorkspaceError("not_found", 404);
        const saved = deps.ledger.profiles.upsert({ ...existing, enabled });
        return { ok: true, id, profile: saved };
      }
      case "delete": {
        const { profileId } = body;
        if (typeof profileId !== "string" || !ENTITY_ID.test(profileId)) {
          throw new WorkspaceError("bad_request", 400);
        }
        const removed = deps.ledger.profiles.remove(profileId);
        if (!removed) throw new WorkspaceError("not_found", 404);
        return { ok: true, id, profileId };
      }
      default:
        throw new WorkspaceError("bad_request", 400);
    }
  });

  deps.tx(() => saveReplay(deps.ledger, key, reqSig, result));
  deps.audit("web_profile_mutated", action);
  deps.onChanged?.();
  return result;
}

export interface OpsControlPlaneView {
  storage: StorageHealthReport;
  fts: FtsIntegrityResult;
  runs: Array<{
    operationId: string;
    kind: RunRow["kind"];
    status: RunRow["status"];
    replyTo: string | null;
    channel: string | null;
    routedThreadId: string | null;
    dispatchCount: number;
    autoHops: number;
    resultStatus: string | null;
    resultReason: string | null;
    createdAt: number;
    settledAt: number | null;
  }>;
  circuitBreakers: ReturnType<Ledger["threads"]["listAutoHops"]>;
  maxAutoHops: number;
}

const OPS_HEALTH_CACHE_TTL_MS = 30_000;
const opsHealthCache = new WeakMap<Ledger, { storage: StorageHealthReport; fts: FtsIntegrityResult; at: number }>();

export function readOpsControlPlane(
  ledger: Ledger,
  runLimit = 30,
  options?: { forceRefresh?: boolean; precomputedFts?: FtsIntegrityResult },
): OpsControlPlaneView {
  const runs = ledger.runs.recent(runLimit).map((r) => ({
    operationId: r.operationId,
    kind: r.kind,
    status: r.status,
    replyTo: r.replyTo,
    channel: r.channel,
    routedThreadId: r.routedThreadId,
    dispatchCount: r.dispatchCount,
    autoHops: r.autoHops ?? 0,
    resultStatus: r.resultStatus,
    resultReason: r.resultReason,
    createdAt: r.createdAt,
    settledAt: r.settledAt,
  }));
  const now = Date.now();
  const cached = opsHealthCache.get(ledger);
  let storage: StorageHealthReport;
  let fts: FtsIntegrityResult;
  if (!options?.forceRefresh && cached && now - cached.at < OPS_HEALTH_CACHE_TTL_MS) {
    storage = cached.storage;
    fts = options?.precomputedFts ?? cached.fts;
    if (options?.precomputedFts) {
      opsHealthCache.set(ledger, { storage, fts, at: now });
    }
  } else {
    storage = ledger.retention.storageHealth();
    fts = options?.precomputedFts ?? ledger.retention.checkFtsIntegrity();
    opsHealthCache.set(ledger, { storage, fts, at: now });
  }
  return {
    storage,
    fts,
    runs,
    circuitBreakers: ledger.threads.listAutoHops(),
    maxAutoHops: MAX_AUTO_HOPS,
  };
}

export function mutateOpsControlPlane(
  deps: Pick<ControlPlaneDeps, "ledger" | "tx" | "audit" | "onChanged">,
  body: Record<string, unknown>,
): unknown {
  const { id, action } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof action !== "string") {
    throw new WorkspaceError("bad_request", 400);
  }
  const { id: _ignored, ...rest } = body;
  const key = `ops:${id}`;
  const reqSig = JSON.stringify(rest);
  const replayed = checkReplay<unknown>(deps.ledger, key, reqSig);
  if (replayed !== null) return replayed;

  let result: Record<string, unknown>;
  switch (action) {
    case "prune_retention": {
      const dryRun = body.dryRun === true;
      const pruned = deps.ledger.retention.prune({
        dryRun,
        includeConversationHistory: body.includeConversationHistory === true,
      });
      result = {
        ok: true,
        id,
        pruned,
        ops: readOpsControlPlane(deps.ledger, 30, { forceRefresh: !dryRun }),
      };
      break;
    }
    case "check_fts": {
      const fts = deps.ledger.retention.checkFtsIntegrity();
      result = {
        ok: true,
        id,
        fts,
        ops: readOpsControlPlane(deps.ledger, 30, { precomputedFts: fts }),
      };
      break;
    }
    case "rebuild_fts": {
      const rebuilt = deps.ledger.retention.rebuildThreadFts();
      result = {
        ok: true,
        id,
        rebuilt,
        ops: readOpsControlPlane(deps.ledger, 30, { forceRefresh: true, precomputedFts: rebuilt.integrity }),
      };
      break;
    }
    case "reset_auto_hops": {
      const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
      if (!threadId || !ENTITY_ID.test(threadId)) throw new WorkspaceError("bad_request", 400);
      const thread = deps.ledger.threads.get(threadId);
      if (!thread) throw new WorkspaceError("not_found", 404);
      deps.tx(() => {
        deps.ledger.threads.resetAutoHops(threadId);
        deps.ledger.timeline.add(threadId, "note", "Owner 已在系统运维面板重置自主循环跳数（autoHops = 0）", {
          resetAutoHops: true,
        });
      });
      result = { ok: true, id, threadId, ops: readOpsControlPlane(deps.ledger) };
      break;
    }
    default:
      throw new WorkspaceError("bad_request", 400);
  }

  deps.tx(() => saveReplay(deps.ledger, key, reqSig, result));
  deps.audit("web_ops_mutated", action);
  deps.onChanged?.();
  return result;
}
