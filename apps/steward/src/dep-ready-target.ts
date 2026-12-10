// ADR-0025 Owner Workflow Slice 1 & 3: explicit repository target resolution, display-version
// token generation, and read-model projection across `depready:` cards and `dep-ready:` Roles.
import { createHash } from "node:crypto";
import { chooseMachine, type MachineCandidate } from "./dispatch.ts";
import type { ProjectRow } from "./ledger-projects.ts";
import type { RepoSummaryRow, ThreadRow } from "./ledger-types.ts";
import type { Ledger, ResidentRoleRow, RoleSuggestionRow } from "./ledger.ts";
import { roleCoversRepo } from "./role-templates.ts";

const DEFAULT_AGENT = "pi";

export type DepReadyUnavailableReason =
  | "machine_offline"
  | "repo_removed"
  | "out_of_role_scope"
  | "ambiguous_machine"
  | "not_dispatchable";

export interface DepReadyRepoOption {
  repoId: string;
  name: string;
  displayLabel: string;
  source: "pinned" | "thread" | "project";
  dispatchable: boolean;
  unavailableReason: DepReadyUnavailableReason | null;
  unavailableDetail: string | null;
}

export interface DepReadyTargetView {
  threadId: string;
  edgeId: string | null;
  mode: "pinned_ready" | "needs_selection" | "pinned_unavailable";
  targetToken: string;
  pinnedRepo: DepReadyRepoOption | null;
  candidates: DepReadyRepoOption[];
  preselectedRepoId: string | null;
  unavailableReason: DepReadyUnavailableReason | null;
  unavailableDetail: string | null;
}

export interface WorkspaceDepReadySuggestion {
  suggestionId: string;
  roleId: string;
  roleSlug: string;
  roleName: string;
  threadId: string;
  threadTitle: string;
  projectId: string | null;
  edgeId: string;
  createdAt: number;
  depReady: DepReadyTargetView;
  executable: boolean;
}

interface RepoCatalogEntry {
  repoId: string;
  name: string;
  displayLabel: string;
  rows: RepoSummaryRow[];
}

export function computeDepReadyTargetToken(
  thread: Pick<ThreadRow, "threadId" | "createdAt" | "pinnedRepoId">,
  pinNonce: string,
  edgeId: string | null,
): string {
  const raw = `${thread.threadId}:${thread.createdAt}:${edgeId ?? ""}:${pinNonce}:${thread.pinnedRepoId ?? "<unpinned>"}`;
  return `drt_${createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 24)}`;
}

function buildRepoCatalog(ledger: Ledger): Map<string, RepoCatalogEntry> {
  const byId = new Map<string, { name: string; rows: RepoSummaryRow[] }>();
  for (const row of ledger.repos.list()) {
    const existing = byId.get(row.repoId);
    if (existing) existing.rows.push(row);
    else byId.set(row.repoId, { name: row.name, rows: [row] });
  }
  const nameCounts = new Map<string, number>();
  for (const entry of byId.values()) {
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }
  const catalog = new Map<string, RepoCatalogEntry>();
  for (const [repoId, entry] of byId.entries()) {
    const duplicateName = (nameCounts.get(entry.name) ?? 0) > 1;
    catalog.set(repoId, {
      repoId,
      name: entry.name,
      displayLabel: duplicateName && entry.name !== repoId ? `${entry.name} (${repoId})` : entry.name,
      rows: entry.rows,
    });
  }
  return catalog;
}

export function resolveProjectDefaultBuilderProfile(
  ledger: Ledger,
  project: ProjectRow | null,
): string | undefined {
  const prof = project?.defaultProfileId ? ledger.profiles.get(project.defaultProfileId) : null;
  return prof && (prof.roleKind === "builder" || prof.roleKind === "general")
    ? prof.profileId
    : undefined;
}

export function extractSuggestionStoredProfileId(
  suggestion: Pick<RoleSuggestionRow, "proposedAction">,
): string | null {
  return suggestion.proposedAction?.kind === "start_worker" && suggestion.proposedAction.profileId
    ? suggestion.proposedAction.profileId
    : null;
}

function assessRepoOption(
  ledger: Ledger,
  catalog: ReadonlyMap<string, RepoCatalogEntry>,
  repoId: string,
  source: "pinned" | "thread" | "project",
  thread: ThreadRow,
  effectiveProfileId: string | undefined,
  role: Pick<ResidentRoleRow, "name" | "scopeMode" | "scopedRepoIds"> | null,
  isDeviceOnline?: (deviceId: string) => boolean,
): DepReadyRepoOption {
  const entry = catalog.get(repoId);
  const name = entry?.name ?? repoId;
  const displayLabel = entry?.displayLabel ?? repoId;
  const bad = (reason: DepReadyUnavailableReason, detail: string): DepReadyRepoOption => ({
    repoId, name, displayLabel, source, dispatchable: false, unavailableReason: reason, unavailableDetail: detail,
  });
  const ok = (): DepReadyRepoOption => ({
    repoId, name, displayLabel, source, dispatchable: true, unavailableReason: null, unavailableDetail: null,
  });

  if (role && !roleCoversRepo(role, repoId)) {
    return bad("out_of_role_scope", `目标仓库「${displayLabel}」不在岗位「${role.name}」的授权作用域内。`);
  }
  const rows = entry?.rows ?? [];
  if (rows.length === 0) {
    return bad("repo_removed", `目标仓库「${displayLabel}」已移除或未在已连接机器上登记。`);
  }
  const machineOnline = (deviceId: string): boolean => {
    const m = ledger.machines.get(deviceId);
    return Boolean(m?.online) && (isDeviceOnline ? isDeviceOnline(deviceId) : true);
  };

  if (effectiveProfileId) {
    const profRes = ledger.profiles.resolveForDispatch({
      profileId: effectiveProfileId,
      repoRef: repoId,
      exactRepoId: true,
      requestedMode: "write",
      lastMachine: thread.lastMachine ?? null,
    });
    if (!profRes.ok) return bad("not_dispatchable", profRes.reason);
    if (!profRes.online || !machineOnline(profRes.deviceId)) {
      return bad("machine_offline", `拥有仓库「${displayLabel}」的目标机器当前离线。`);
    }
    return ok();
  }

  const agentRows = rows.filter((row) => {
    const machine = ledger.machines.get(row.deviceId);
    const agents = machine?.agents.length ? machine.agents : [DEFAULT_AGENT];
    return agents.includes(DEFAULT_AGENT);
  });
  if (agentRows.length === 0) {
    return bad("not_dispatchable", `拥有仓库「${displayLabel}」的机器未安装默认引擎 ${DEFAULT_AGENT}。`);
  }

  const candidates: MachineCandidate[] = agentRows.map((row) => {
    const machine = ledger.machines.get(row.deviceId);
    return {
      deviceId: row.deviceId,
      name: machine?.name ?? row.deviceId,
      online: machineOnline(row.deviceId),
      freeSlots: Math.max(0, (machine?.maxWorkers ?? 1) - ledger.machines.runningCount(row.deviceId)),
    };
  });
  const choice = chooseMachine({
    candidates,
    machineHint: null,
    lastMachine: thread.lastMachine ?? null,
    continuation: true,
  });
  if (choice.kind === "ask_offline") {
    return bad("machine_offline", `拥有仓库「${displayLabel}」的目标机器当前离线。`);
  }
  if (choice.kind === "ask_which") {
    const anyOnline = choice.candidates.some((c) => c.online);
    return bad(
      anyOnline ? "ambiguous_machine" : "machine_offline",
      anyOnline
        ? `多台在线机器同时拥有仓库「${displayLabel}」，请打开事项指定目标机器后再启动。`
        : `拥有仓库「${displayLabel}」的机器当前均离线。`,
    );
  }
  if (choice.kind === "no_match") {
    return bad("not_dispatchable", `目标仓库「${displayLabel}」当前没有可派发的机器。`);
  }
  return ok();
}

export function resolveDepReadyTarget(input: {
  ledger: Ledger;
  thread: ThreadRow;
  project?: ProjectRow | null;
  edgeId?: string | null;
  role?: Pick<ResidentRoleRow, "name" | "scopeMode" | "scopedRepoIds"> | null;
  preferredProfileId?: string | null;
  isDeviceOnline?: (deviceId: string) => boolean;
}): DepReadyTargetView {
  const { ledger, thread } = input;
  const project =
    input.project !== undefined
      ? input.project
      : thread.projectId
        ? ledger.projects.get(thread.projectId)
        : null;
  const role = input.role ?? null;
  const edgeId = input.edgeId ?? null;
  const effectiveProfileId =
    input.preferredProfileId !== undefined
      ? (input.preferredProfileId || undefined)
      : resolveProjectDefaultBuilderProfile(ledger, project);
  const catalog = buildRepoCatalog(ledger);
  const pinNonce = ledger.threads.pinNonce(thread.threadId);
  const targetToken = computeDepReadyTargetToken(thread, pinNonce, edgeId);

  if (thread.pinnedRepoId) {
    const pinnedOption = assessRepoOption(
      ledger, catalog, thread.pinnedRepoId, "pinned", thread, effectiveProfileId, role, input.isDeviceOnline,
    );
    if (pinnedOption.dispatchable) {
      return {
        threadId: thread.threadId, edgeId, mode: "pinned_ready", targetToken,
        pinnedRepo: pinnedOption, candidates: [], preselectedRepoId: pinnedOption.repoId,
        unavailableReason: null, unavailableDetail: null,
      };
    }
    return {
      threadId: thread.threadId, edgeId, mode: "pinned_unavailable", targetToken,
      pinnedRepo: pinnedOption, candidates: [], preselectedRepoId: null,
      unavailableReason: pinnedOption.unavailableReason, unavailableDetail: pinnedOption.unavailableDetail,
    };
  }

  const orderedIds: Array<{ repoId: string; source: "thread" | "project" }> = [];
  const seen = new Set<string>();
  for (const rid of ledger.threads.repoIds(thread.threadId)) {
    if (!rid || seen.has(rid) || (role && !roleCoversRepo(role, rid))) continue;
    seen.add(rid);
    orderedIds.push({ repoId: rid, source: "thread" });
  }
  if (project && project.status !== "archived") {
    for (const rid of project.repoIds) {
      if (!rid || seen.has(rid) || (role && !roleCoversRepo(role, rid))) continue;
      seen.add(rid);
      orderedIds.push({ repoId: rid, source: "project" });
    }
  }

  const candidates = orderedIds.map(({ repoId, source }) =>
    assessRepoOption(ledger, catalog, repoId, source, thread, effectiveProfileId, role, input.isDeviceOnline),
  );
  const preselectedRepoId =
    candidates.length === 1 && candidates[0]!.dispatchable ? candidates[0]!.repoId : null;

  return {
    threadId: thread.threadId, edgeId, mode: "needs_selection", targetToken,
    pinnedRepo: null, candidates, preselectedRepoId, unavailableReason: null, unavailableDetail: null,
  };
}

export function parseDepReadySuggestionDedupeKey(
  dedupeKey: string | null | undefined,
): { threadId: string; edgeId: string } | null {
  if (typeof dedupeKey !== "string" || !dedupeKey.startsWith("dep-ready:")) return null;
  const match = /^dep-ready:([^:]+):([^:]+)$/.exec(dedupeKey);
  return match ? { threadId: match[1]!, edgeId: match[2]! } : null;
}

export function isRoleDepReadySuggestionLive(
  ledger: Ledger,
  role: Pick<ResidentRoleRow, "roleId">,
  thread: ThreadRow | null,
  edgeId: string,
): thread is ThreadRow {
  if (!thread || thread.archived || thread.archiving) return false;
  if (thread.ownerRoleId && thread.ownerRoleId !== role.roleId) {
    const other = ledger.roles.get(thread.ownerRoleId);
    if (other && other.status !== "archived") return false;
  }
  return (
    ledger.deps.statusOf(thread.threadId).depStatus === "ready" &&
    ledger.deps.isReadyCardOpen(thread.threadId, edgeId)
  );
}

export function createDepReadyMetaResolver(
  ledger: Ledger,
  isDeviceOnline?: (deviceId: string) => boolean,
): (cardId: string, isOpen: boolean) => DepReadyTargetView | undefined {
  return (cardId: string, isOpen: boolean): DepReadyTargetView | undefined => {
    if (!isOpen || !cardId.startsWith("depready:")) return undefined;
    const m = /^depready:([^:]+):(dep_[^:]+)$/.exec(cardId);
    if (!m) return undefined;
    const thread = ledger.threads.get(m[1]!);
    if (!thread || thread.archived || thread.archiving) return undefined;
    return resolveDepReadyTarget({ ledger, thread, edgeId: m[2]!, role: null, isDeviceOnline });
  };
}

export function collectWorkspaceDepReadySuggestions(
  ledger: Ledger,
  roleRows: ReadonlyArray<ResidentRoleRow>,
  pendingCounts: ReadonlyMap<string, number>,
  isDeviceOnline?: (deviceId: string) => boolean,
): WorkspaceDepReadySuggestion[] {
  const out: WorkspaceDepReadySuggestion[] = [];
  for (const r of roleRows) {
    if (r.status !== "active" || (pendingCounts.get(r.roleId) ?? 0) === 0) continue;
    for (const sug of ledger.roleSuggestions.list(r.roleId)) {
      if (sug.status !== "pending") continue;
      const depKey = parseDepReadySuggestionDedupeKey(sug.dedupeKey);
      if (!depKey) continue;
      const th = ledger.threads.get(depKey.threadId);
      if (!isRoleDepReadySuggestionLive(ledger, r, th, depKey.edgeId)) continue;
      const depReady = resolveDepReadyTarget({
        ledger, thread: th, edgeId: depKey.edgeId, role: r,
        preferredProfileId: extractSuggestionStoredProfileId(sug),
        isDeviceOnline,
      });
      const executable =
        (depReady.mode === "pinned_ready" && Boolean(depReady.pinnedRepo?.dispatchable)) ||
        (depReady.mode === "needs_selection" && depReady.candidates.some((c) => c.dispatchable));
      out.push({
        suggestionId: sug.suggestionId, roleId: r.roleId, roleSlug: r.slug, roleName: r.name,
        threadId: th.threadId, threadTitle: th.title, projectId: th.projectId ?? null,
        edgeId: depKey.edgeId, createdAt: sug.createdAt, depReady, executable,
      });
    }
  }
  return out;
}
