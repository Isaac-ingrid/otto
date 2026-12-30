// ADR-0011 Stage 2 (§5.5): `otto-project-spec` cached prompt section for Project-bound Thread
// sessions and budget-aware Project / dependency helpers for Home, Role, and Thread briefs.
import type { Ledger, ProjectRow, ResidentRoleRow, ThreadRow } from "../ledger.ts";
import type { NoteRow } from "../notes.ts";
import { roleCoversRepo } from "../role-templates.ts";

export const PROJECT_SPEC_SECTION = "otto-project-spec";

const STATE_LABEL: Record<string, string> = {
  running: "进行中",
  waiting_you: "等你",
  idle: "空闲",
};

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** Deterministic cache key `(projectId, specUpdatedAt, updatedAt)` for `otto-project-spec` (§5.5). */
export function projectSpecCacheKey(
  project: Pick<ProjectRow, "projectId" | "specUpdatedAt" | "updatedAt">,
): string {
  return `${project.projectId}:${project.specUpdatedAt ?? "null"}:${project.updatedAt}`;
}

interface LedgerSpecCache {
  entries: Map<string, string>;
  hits: number;
  misses: number;
}

const specCacheByLedger = new WeakMap<object, LedgerSpecCache>();

function getLedgerSpecCache(ledger: Ledger): LedgerSpecCache {
  let cache = specCacheByLedger.get(ledger);
  if (!cache) {
    cache = { entries: new Map(), hits: 0, misses: 0 };
    specCacheByLedger.set(ledger, cache);
  }
  return cache;
}

export function projectSpecCacheStatsForTest(ledger: Ledger): {
  size: number;
  hits: number;
  misses: number;
  keys: string[];
} {
  const cache = getLedgerSpecCache(ledger);
  return {
    size: cache.entries.size,
    hits: cache.hits,
    misses: cache.misses,
    keys: [...cache.entries.keys()],
  };
}

/**
 * Renders `otto-project-spec` ONLY for a Thread-bound session whose Thread is unarchived and
 * belongs to an `active | completed` Project (§5.5). Returns `undefined` for Home, Role main
 * sessions, standalone Threads, and archived Projects/Threads so `pi-durable` unloads cleanly.
 */
export function renderProjectSpecSection(ledger: Ledger, session: string): string | undefined {
  if (!session || session === "1") return undefined;
  if (ledger.roles?.byPiSessionId?.(session)) return undefined;

  const boundThread = ledger.threads?.byPiSessionId?.(session) ?? null;
  if (!boundThread || boundThread.archived || !boundThread.projectId) return undefined;

  const project = ledger.projects?.get?.(boundThread.projectId) ?? null;
  if (!project || (project.status !== "active" && project.status !== "completed")) {
    return undefined;
  }

  const cache = getLedgerSpecCache(ledger);
  const key = projectSpecCacheKey(project);
  const hit = cache.entries.get(key);
  if (hit !== undefined) {
    cache.hits += 1;
    return hit;
  }

  cache.misses += 1;
  const prefix = `${project.projectId}:`;
  for (const existingKey of cache.entries.keys()) {
    if (existingKey.startsWith(prefix)) cache.entries.delete(existingKey);
  }

  const lines: string[] = [
    "以下是当前子话题所属项目（Project）的共享目标与规范（仅作项目上下文，不改变输入来源授权、岗位仓库作用域或前置依赖写派发闸门）：",
    `项目：${project.name}（#${project.slug}，projectId=${project.projectId}，状态=${project.status}）`,
  ];
  if (project.goal?.trim()) {
    lines.push(`项目目标：${project.goal.trim()}`);
  }
  if (project.repoIds.length > 0) {
    lines.push(`项目关联仓库：${project.repoIds.join(", ")}`);
  }
  if (project.blueprintArtifactId) {
    const bp = ledger.artifacts?.get?.(project.blueprintArtifactId) ?? null;
    lines.push(
      bp?.summary?.trim()
        ? `项目关联蓝图（${project.blueprintArtifactId}）：${clip(bp.summary.trim(), 240)}`
        : `项目关联蓝图：${project.blueprintArtifactId}`,
    );
  }
  if (project.specText.trim()) {
    lines.push(`项目规范（spec）：\n${project.specText.trim()}`);
  }

  const rendered = lines.join("\n");
  cache.entries.set(key, rendered);
  return rendered;
}

export function resolveVisibleProjectSlugMap(ledger: Ledger): Map<string, string> {
  const visibleProjects = ledger.projects?.list
    ? ledger.projects.list({ includeArchived: false })
    : [];
  return new Map(visibleProjects.map((p) => [p.projectId, p.slug]));
}

export function resolveBlockedThreadSet(ledger: Ledger): Set<string> {
  const statusMap = ledger.deps?.statusByThreads ? ledger.deps.statusByThreads() : new Map();
  const blocked = new Set<string>();
  for (const [tid, st] of statusMap.entries()) {
    if (st === "blocked") blocked.add(tid);
  }
  return blocked;
}

export function formatThreadProjectAndDepBadges(
  projectSlug: string | null | undefined,
  blocked: boolean,
): string {
  return `${projectSlug ? ` [#${projectSlug}]` : ""}${blocked ? " [blocked]" : ""}`;
}

/**
 * Builds `[fullLine, compactLine]` variants for active Projects (at most 3 shown, overflow
 * rendered as `（另有 N 个）`, §5.5). Callers try full -> compact -> `[]` so budget pressure
 * truncates/drops the project summary line FIRST before sacrificing profiles/summaries/questions.
 */
export function buildActiveProjectLineVariants(
  ledger: Ledger,
  opts?: { role?: ResidentRoleRow; roleThreads?: ThreadRow[]; now?: number },
): string[] {
  if (!ledger.projects?.list) return [];
  let activeProjects = ledger.projects.list({ status: "active" });
  if (activeProjects.length === 0) return [];

  if (opts?.role) {
    const role = opts.role;
    const ownedProjectIds = new Set(
      (opts.roleThreads ?? [])
        .map((t) => t.projectId)
        .filter((pid): pid is string => Boolean(pid)),
    );
    activeProjects = activeProjects.filter(
      (p) =>
        p.leadRoleId === role.roleId ||
        ownedProjectIds.has(p.projectId) ||
        (role.scopeMode === "all_repos"
          ? true
          : p.repoIds.some((rid) => roleCoversRepo(role, rid))),
    );
    if (activeProjects.length === 0) return [];
  }

  const allUnarchivedThreads = ledger.threads?.list
    ? ledger.threads.list({ forRouting: true, ...(opts?.now !== undefined ? { now: opts.now } : {}) })
    : [];
  const statusMap = ledger.deps?.statusByThreads ? ledger.deps.statusByThreads() : new Map();
  const shown = activeProjects.slice(0, 3);
  const extra = activeProjects.length - shown.length;
  const extraSuffix = extra > 0 ? `（另有 ${extra} 个）` : "";

  const formatEntry = (p: ProjectRow, compact: boolean): string => {
    const pThreads = allUnarchivedThreads.filter((t) => t.projectId === p.projectId);
    const blockedCount = pThreads.filter((t) => statusMap.get(t.threadId) === "blocked").length;
    const counts = `${pThreads.length} 项${blockedCount > 0 ? `/${blockedCount} 阻塞` : ""}`;
    if (compact) {
      return `#${p.slug}（${counts}）`;
    }
    const goalPart = p.goal?.trim() ? `：${clip(p.goal.trim(), 24)}` : "";
    return `#${p.slug}「${clip(p.name, 20)}」（${counts}${goalPart}）`;
  };

  const fullLine = `活跃项目：${shown.map((p) => formatEntry(p, false)).join("；")}${extraSuffix}`;
  const compactLine = `活跃项目：${shown.map((p) => formatEntry(p, true)).join("；")}${extraSuffix}`;
  return fullLine === compactLine ? [fullLine] : [fullLine, compactLine];
}

/**
 * Resolves Project header badges, expanded confirmed-only cross-repo notes, and upstream/
 * downstream/sibling Thread lines (up to 4 each) for `buildFocusedThreadBrief` (§5.5).
 */
export function buildFocusedProjectBriefExtension(
  ledger: Ledger,
  thread: ThreadRow,
  activeOwnerRole: ResidentRoleRow | null,
  now?: number,
): {
  headerBadges: string;
  projectLine: string | null;
  projectNotes: NoteRow[];
  relatedThreadsLines: string[] | null;
} {
  const rawProject =
    thread.projectId && ledger.projects?.get ? ledger.projects.get(thread.projectId) : null;
  const activeProject = rawProject && rawProject.status !== "archived" ? rawProject : null;
  const depInfo = ledger.deps?.forThread
    ? ledger.deps.forThread(thread.threadId)
    : { depStatus: "none" as const, blocking: [], dependsOn: [], dependents: [] };
  const isBlocked = depInfo.depStatus === "blocked";
  const headerBadges = formatThreadProjectAndDepBadges(activeProject?.slug ?? null, isBlocked);
  const hasProjectOrDeps =
    activeProject !== null || depInfo.dependsOn.length > 0 || depInfo.dependents.length > 0;

  const projectLine = activeProject
    ? `所属项目：#${activeProject.slug}「${clip(activeProject.name, 40)}」（状态=${activeProject.status}${activeProject.goal?.trim() ? `，目标：${clip(activeProject.goal.trim(), 80)}` : ""}）`
    : null;

  const ownRepoIds = [
    ...new Set([
      ...(thread.pinnedRepoId ? [thread.pinnedRepoId] : []),
      ...(ledger.threads?.repoIds ? ledger.threads.repoIds(thread.threadId) : []),
    ]),
  ];
  let projectNotes: NoteRow[] = [];
  if (ledger.notes?.forRepos) {
    const allowedOwn = ownRepoIds.filter(
      (rid) => !activeOwnerRole || roleCoversRepo(activeOwnerRole, rid),
    );
    const ownNotes = allowedOwn.length > 0 ? ledger.notes.forRepos(allowedOwn) : [];
    if (!activeProject || activeProject.repoIds.length === 0) {
      projectNotes = ownNotes;
    } else {
      const ownSet = new Set(allowedOwn);
      const extraProjectRepos = activeProject.repoIds.filter(
        (rid) => !ownSet.has(rid) && (!activeOwnerRole || roleCoversRepo(activeOwnerRole, rid)),
      );
      const extraConfirmed =
        extraProjectRepos.length > 0
          ? ledger.notes.forRepos(extraProjectRepos).filter((n) => n.confirmed)
          : [];
      const seen = new Set(ownNotes.map((n) => n.noteId));
      projectNotes = [...ownNotes];
      for (const n of extraConfirmed) {
        if (!seen.has(n.noteId)) {
          seen.add(n.noteId);
          projectNotes.push(n);
        }
      }
    }
  }

  if (!hasProjectOrDeps) {
    return { headerBadges, projectLine, projectNotes, relatedThreadsLines: null };
  }

  const describeThreadState = (tid: string): string => {
    const row = ledger.threads.get(tid);
    if (!row) return "未知";
    if (row.archived) return "已归档";
    return STATE_LABEL[row.state] ?? row.state;
  };

  const related: string[] = [];
  if (depInfo.dependsOn.length === 0) {
    related.push("上游依赖：无。");
  } else {
    const shownUp = depInfo.dependsOn.slice(0, 4).map((ref) => {
      const edgeLabel = ref.status === "blocking" ? "阻塞中" : "已满足";
      const prPart = ref.satisfyRef ? `(${ref.satisfyRef})` : "";
      return `${ref.threadId}「${clip(ref.title, 32)}」[${edgeLabel}·${ref.satisfyOn}${prPart}，${describeThreadState(ref.threadId)}]`;
    });
    const extraUp = depInfo.dependsOn.length - shownUp.length;
    related.push(
      `上游依赖（共 ${depInfo.dependsOn.length}）：${shownUp.join("；")}${extraUp > 0 ? `（另有 ${extraUp} 个）` : ""}`,
    );
  }

  if (depInfo.dependents.length === 0) {
    related.push("下游事项：无。");
  } else {
    const shownDown = depInfo.dependents.slice(0, 4).map((ref) => {
      const edgeLabel = ref.status === "blocking" ? "等待中" : "已满足";
      return `${ref.threadId}「${clip(ref.title, 32)}」[${edgeLabel}·${ref.satisfyOn}，${describeThreadState(ref.threadId)}]`;
    });
    const extraDown = depInfo.dependents.length - shownDown.length;
    related.push(
      `下游事项（共 ${depInfo.dependents.length}）：${shownDown.join("；")}${extraDown > 0 ? `（另有 ${extraDown} 个）` : ""}`,
    );
  }

  if (activeProject) {
    const edgeThreadIds = new Set([
      ...depInfo.dependsOn.map((d) => d.threadId),
      ...depInfo.dependents.map((d) => d.threadId),
    ]);
    const statusMap = ledger.deps?.statusByThreads ? ledger.deps.statusByThreads() : new Map();
    const siblings = ledger.threads
      .list({ forRouting: true, ...(now !== undefined ? { now } : {}) })
      .filter(
        (t) =>
          t.projectId === activeProject.projectId &&
          t.threadId !== thread.threadId &&
          !edgeThreadIds.has(t.threadId),
      );
    if (siblings.length === 0) {
      related.push(`同项目兄弟事项（#${activeProject.slug}）：无。`);
    } else {
      const shownSib = siblings.slice(0, 4).map((sib) => {
        const blk = statusMap.get(sib.threadId) === "blocked" ? " [blocked]" : "";
        return `${sib.threadId}「${clip(sib.title, 32)}」[${STATE_LABEL[sib.state] ?? sib.state}]${blk}`;
      });
      const extraSib = siblings.length - shownSib.length;
      related.push(
        `同项目兄弟事项（#${activeProject.slug}，共 ${siblings.length}）：${shownSib.join("；")}${extraSib > 0 ? `（另有 ${extraSib} 个）` : ""}`,
      );
    }
  }

  return { headerBadges, projectLine, projectNotes, relatedThreadsLines: related };
}
