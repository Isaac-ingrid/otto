// Resident Roles (ADR-0010 §5.1): session -> role binding resolution, cache-friendly
// charter section rendering, and scoped Role situation brief generation.
import type { Ledger, ResidentRoleRow, ThreadRow } from "../ledger.ts";
import { roleCoversRepo } from "../role-templates.ts";
import {
  buildActiveProjectLineVariants,
  formatThreadProjectAndDepBadges,
  resolveBlockedThreadSet,
  resolveVisibleProjectSlugMap,
} from "./project-brief.ts";

export const ROLE_BRIEF_BUDGET = 1_800;

const STATE_LABEL: Record<string, string> = {
  running: "进行中",
  waiting_you: "等你",
  idle: "空闲",
};

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

export interface SessionRoleBinding {
  boundThread: ThreadRow | null;
  boundRole: ResidentRoleRow | null;
}

/**
 * Resolves `{ boundThread, boundRole }` from a pi session id.
 * Matches either a direct Role session (`sh_resident_role.piSessionId`) or a Thread
 * session whose `ownerRoleId` points to a non-archived Role (`active` or `paused`).
 */
export function resolveSessionRoleBinding(ledger: Ledger, session: string): SessionRoleBinding {
  if (!session || session === "1") {
    return { boundThread: null, boundRole: null };
  }
  const directRole = ledger.roles.byPiSessionId(session);
  if (directRole && directRole.status !== "archived") {
    return { boundThread: null, boundRole: directRole };
  }
  const boundThread = ledger.threads.byPiSessionId(session);
  if (!boundThread) {
    return { boundThread: null, boundRole: null };
  }
  const ownerRole = boundThread.ownerRoleId ? ledger.roles.get(boundThread.ownerRoleId) : null;
  return {
    boundThread,
    boundRole: ownerRole && ownerRole.status !== "archived" ? ownerRole : null,
  };
}

/**
 * Renders the `otto-role-charter` section after `otto-role`. Returns `undefined` when the
 * session does not belong to an active/paused Role so pi-durable unloads it cleanly.
 */
export function renderRoleCharterSection(role: ResidentRoleRow | null): string | undefined {
  if (!role || role.status === "archived") return undefined;
  const scopeDesc =
    role.scopeMode === "all_repos"
      ? "全部已登记仓库"
      : role.scopedRepoIds.length > 0
        ? `仅限仓库：${role.scopedRepoIds.join(", ")}`
        : "尚未绑定任何仓库（selected_repos 为空，无法派发仓库任务）";
  const statusDesc = role.status === "paused" ? "paused（已暂停自动唤醒，支持人工直聊与在途汇报收尾）" : "active";
  return [
    "你仍是 Otto；以下是本岗位职责，不改变输入来源与授权规则（用户/日程/route 权限约束仍然严格有效，工具不能修改岗位 charter、preset、仓库作用域或上限）。",
    `岗位：${role.name}（@${role.slug}，roleId=${role.roleId}，状态=${statusDesc}，工具预设=${role.allowedToolPreset}）`,
    `仓库作用域：${scopeDesc}`,
    `岗位职责：\n${role.soulText}`,
  ].join("\n");
}

/** One-line Role badge appended inside `buildFocusedThreadBrief` for Role-owned Threads. */
export function roleThreadContextLine(ledger: Ledger, thread: ThreadRow): string | null {
  if (!thread.ownerRoleId) return null;
  const role = ledger.roles.get(thread.ownerRoleId);
  if (!role || role.status === "archived") return null;
  const scopeDesc =
    role.scopeMode === "all_repos"
      ? "全部仓库"
      : `${role.scopedRepoIds.length} 个授权仓库`;
  return `所属岗位：${role.name}（@${role.slug}，preset=${role.allowedToolPreset}，作用域=${scopeDesc}）`;
}

/**
 * Focused situation brief injected on each turn of a Role's dedicated pi session:
 * scoped machines & repositories, this Role's Threads, open questions, and pending suggestions.
 */
export function buildRoleSituationBrief(
  ledger: Ledger,
  roleId: string,
  now: number = Date.now(),
  fallback?: () => string,
): string {
  const role = ledger.roles.get(roleId);
  if (!role || role.status === "archived") {
    return fallback ? fallback() : "";
  }

  const header = `当前时间：${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const roleHeader = `当前常驻岗位会话：${role.name}（@${role.slug}，${role.roleId}，preset=${role.allowedToolPreset}，status=${role.status}）`;

  const allRepos = ledger.repos.list();
  const scopedRepos = allRepos.filter((r) => roleCoversRepo(role, r.repoId));
  const allowedDeviceIds = new Set(scopedRepos.map((r) => r.deviceId));
  const machines = ledger.machines
    .list()
    .filter((m) => role.scopeMode === "all_repos" || allowedDeviceIds.has(m.deviceId));

  const machineLine =
    machines.length === 0
      ? "机器：当前角色作用域内暂无可用机器。"
      : `机器：${machines
          .map((m) => {
            const free = Math.max(0, m.maxWorkers - ledger.machines.runningCount(m.deviceId));
            return `${m.online ? "🟢" : "⚫️"} ${m.name}${m.online ? `（${free}/${m.maxWorkers} 空闲）` : "（离线）"}`;
          })
          .join("，")}`;

  const repoLine =
    scopedRepos.length === 0
      ? role.scopeMode === "selected_repos"
        ? "授权仓库：作用域内暂无已登记仓库（selected_repos）。"
        : "仓库：还没有登记任何仓库。"
      : `授权仓库：${scopedRepos
          .slice(0, 8)
          .map((r) => {
            const machineLabel = `${machines.find((m) => m.deviceId === r.deviceId)?.name ?? r.deviceId}${r.online ? "" : "，离线"}`;
            return `${r.name}[${r.repoId}]（${machineLabel}）`;
          })
          .join("、")}${scopedRepos.length > 8 ? ` 等 ${scopedRepos.length} 个` : ""}`;

  const pendingSuggestions = ledger.roleSuggestions.list(role.roleId, "pending");
  const roleThreads = ledger.threads.list({ forRouting: true, now }).filter((t) => t.ownerRoleId === role.roleId);
  const sortedThreads = [...roleThreads].sort((a, b) => {
    const rank = (s: string) => (s === "waiting_you" ? 0 : s === "running" ? 1 : 2);
    return rank(a.state) - rank(b.state) || b.lastActivityAt - a.lastActivityAt;
  });

  const openQuestionByThread = new Map(sortedThreads.map((t) => [t.threadId, ledger.questions.openForThread(t.threadId)]));
  const openQuestions = [...openQuestionByThread.values()].filter((q): q is NonNullable<typeof q> => q !== null);

  const summaryLine = `本岗位待审建议：${pendingSuggestions.length} 条；本岗位未决问题：${openQuestions.length} 条；本岗位活跃 Threads：${sortedThreads.length} 个。`;

  const slugByProjectId = resolveVisibleProjectSlugMap(ledger);
  const blockedSet = resolveBlockedThreadSet(ledger);
  const projectVariants = buildActiveProjectLineVariants(ledger, { role, roleThreads: sortedThreads, now });
  const projectOptions: string[][] =
    projectVariants.length > 0 ? [...projectVariants.map((line) => [line]), []] : [[]];

  const threadLines = sortedThreads.slice(0, 10).map((t) => {
    const q = openQuestionByThread.get(t.threadId) ?? null;
    const repo = t.pinnedRepoId ? ` repo=${t.pinnedRepoId}` : "";
    const badges = formatThreadProjectAndDepBadges(
      t.projectId ? (slugByProjectId.get(t.projectId) ?? null) : null,
      blockedSet.has(t.threadId),
    );
    const sum = t.summary ? ` — ${clip(t.summary, 100)}` : "";
    const qNote = q ? ` [待确认 ${q.qid}: ${clip(q.text, 60)}]` : "";
    const modeNote = t.piSessionId ? "（独立会话，需转交请调 relay_to_thread）" : "";
    return `- ${t.threadId}「${clip(t.title, 40)}」[${STATE_LABEL[t.state] ?? t.state}${repo}]${badges}${modeNote}${qNote}${sum}`;
  });

  const extraThreads = sortedThreads.length > 10 ? [`（另有 ${sortedThreads.length - 10} 个本岗位 Thread，可用 find_threads/get_thread 查看）`] : [];
  const suggestionPreview =
    pendingSuggestions.length > 0
      ? [
          "最近待审岗位建议：",
          ...pendingSuggestions.slice(0, 3).map((s) => `- [${s.severity}] ${s.suggestionId}：${clip(s.title, 80)}`),
        ]
      : [];

  // Over-budget truncates/drops `projLines` FIRST (§5.5) before slicing Thread or suggestion rows.
  for (const projLines of projectOptions) {
    const candidate = [
      header,
      roleHeader,
      machineLine,
      repoLine,
      ...projLines,
      summaryLine,
      ...threadLines,
      ...extraThreads,
      ...suggestionPreview,
    ].join("\n");
    if (candidate.length <= ROLE_BRIEF_BUDGET) return candidate;
  }

  const bodyWithoutProjects = [
    header,
    roleHeader,
    machineLine,
    repoLine,
    summaryLine,
    ...threadLines,
    ...extraThreads,
    ...suggestionPreview,
  ].join("\n");
  const SUFFIX = "…（已截断，用 get_thread 看详情）";
  return `${bodyWithoutProjects.slice(0, ROLE_BRIEF_BUDGET - SUFFIX.length)}${SUFFIX}`;
}
