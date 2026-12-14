// Built-in Resident Role templates, repo-scope helpers, and deterministic suggestion summary (ADR-0024).
import type {
  InboundRouteSource,
  InboundThreadStrategy,
  ProposedRoleAction,
  RoleScopeMode,
  RoleToolPreset,
} from "@isaac2ingrid/protocol";
import type { Ledger, ResidentRoleRow } from "./ledger.ts";
import { formatSkillRefsLabel, resolveDispatchSkills } from "./dispatch-skills.ts";

export interface RoleBuiltinTemplate {
  templateId: "pr-gatekeeper" | "ci-sentinel";
  slug: string;
  name: string;
  description: string;
  soulText: string;
  allowedToolPreset: RoleToolPreset;
  workerProfileId: string | null;
  defaultRoute: {
    source: InboundRouteSource;
    repoPattern: string;
    eventTypes: string[];
    threadStrategy: InboundThreadStrategy;
  };
}

export const ROLE_BUILTIN_TEMPLATES: ReadonlyArray<RoleBuiltinTemplate> = [
  {
    templateId: "pr-gatekeeper",
    slug: "pr-gatekeeper",
    name: "PR 守门员",
    description: "聚焦新开与更新的 PR/MR，做零检出只读盲审初筛，沉淀岗位审阅建议并把高风险事项升级至 Needs you。",
    soulText:
      "你的职责是担任代码仓库的 PR 守门员：跟进新提交或更新的 Pull Request / Merge Request，在只读范围内检查变更风险、测试缺失与潜在回归；仅记录事实性岗位记忆，不批准或合并 PR，不直接派发写代码任务；常规改进建议放入岗位建议队列，发现严重安全或阻塞故障时立即通过 Needs you 通知 Owner。",
    allowedToolPreset: "triage_readonly",
    workerProfileId: "verifier",
    defaultRoute: {
      source: "github",
      repoPattern: "*",
      eventTypes: ["pull_request", "pull_request_review_comment"],
      threadStrategy: "by_external_ref",
    },
  },
  {
    templateId: "ci-sentinel",
    slug: "ci-sentinel",
    name: "CI 值班员",
    description: "监控失败的流水线与测试构建事件，定位根因或给出只读诊断建议，不擅自改动代码或重跑写任务。",
    soulText:
      "你的职责是担任 CI 值班员：关注失败的工作流、检查与构建事件，聚合同一问题上下文，在允许仓库内只读排查失败原因与历史相似环境记忆；需要修改代码、重启耗时任务或变更配置时通过岗位建议提交给 Owner 批准，紧急阻塞主干的问题立即送入 Needs you。",
    allowedToolPreset: "triage_readonly",
    workerProfileId: "verifier",
    defaultRoute: {
      source: "github",
      repoPattern: "*",
      eventTypes: ["workflow_run.failure", "check_suite.completed"],
      threadStrategy: "by_external_ref",
    },
  },
];

export function roleCoversRepo(
  role: { scopeMode: RoleScopeMode; scopedRepoIds: string[] },
  repoId: string | null,
): boolean {
  if (role.scopeMode === "all_repos") return true;
  if (!repoId) return false;
  return role.scopedRepoIds.includes(repoId);
}

/** Resolves a repository's `repoId` matching an explicit route `repoId` or unique canonical `owner/repo` slug. */
export function resolveRepoForSlugOrId(
  resolveUniqueBySlug: (slug: string) => string | null,
  opts: { repoId?: string | null; slug?: string | null },
): string | null {
  if (opts.repoId) return opts.repoId;
  if (!opts.slug) return null;
  return resolveUniqueBySlug(opts.slug);
}

export type RepoTargetResolution =
  | { ok: true; checkRepoId: string | null; dispatchRepoRef: string }
  | { ok: false; status: number; code: string; details: Record<string, unknown> };

export function resolveStartWorkerRepoTarget(
  ledger: Ledger,
  role: Pick<ResidentRoleRow, "scopeMode" | "scopedRepoIds">,
  repoRef: string,
): RepoTargetResolution {
  const machines = ledger.repos.machinesHaving(repoRef);
  if (machines.length > 0) {
    const distinctIds = [...new Set(machines.map((m) => m.repoId))];
    const covered = distinctIds.filter((id) => roleCoversRepo(role, id));
    if (covered.length === 0) {
      return { ok: false, status: 403, code: "scope_violation", details: { repoRef, repoIds: distinctIds } };
    }
    if (covered.length === 1) {
      return { ok: true, checkRepoId: covered[0]!, dispatchRepoRef: covered[0]! };
    }
    if (covered.length < distinctIds.length) {
      return {
        ok: false,
        status: 403,
        code: "scope_violation",
        details: { repoRef, uncoveredRepoIds: distinctIds.filter((id) => !covered.includes(id)) },
      };
    }
    return { ok: true, checkRepoId: covered[0]!, dispatchRepoRef: repoRef };
  }

  const slugIds = ledger.repos.resolveBySlug(repoRef);
  if (slugIds.length === 0) {
    if (!roleCoversRepo(role, null)) {
      return { ok: false, status: 403, code: "scope_violation", details: { repoRef, repoId: null } };
    }
    return { ok: true, checkRepoId: null, dispatchRepoRef: repoRef };
  }
  const covered = slugIds.filter((id) => roleCoversRepo(role, id));
  if (covered.length === 0) {
    return { ok: false, status: 403, code: "scope_violation", details: { repoRef, repoIds: slugIds } };
  }
  if (covered.length === 1) {
    return { ok: true, checkRepoId: covered[0]!, dispatchRepoRef: covered[0]! };
  }
  return { ok: false, status: 409, code: "ambiguous_repo_ref", details: { repoRef, repoIds: covered } };
}

/** Deterministic server-rendered summary of a suggested action (shown pre-approval and audited). */
export function formatRoleSuggestionSummary(
  ledger: Ledger,
  role: ResidentRoleRow,
  action: ProposedRoleAction,
): { kind: ProposedRoleAction["kind"]; summary: string; details: Record<string, unknown> } {
  switch (action.kind) {
    case "start_worker": {
      const target = resolveStartWorkerRepoTarget(ledger, role, action.repoRef);
      const repoId = target.ok ? target.checkRepoId : null;
      const skills =
        action.skillVersions ??
        (() => {
          const live = resolveDispatchSkills(ledger, {
            purpose: "worker",
            roleId: role.roleId,
            fromRoleSession: true,
            explicitSlugs: action.skillSlugs,
          });
          return live.ok ? live.resolved.refs : [];
        })();
      const skillText = skills.length > 0 ? ` 技能=${formatSkillRefsLabel(skills)}` : "";
      return {
        kind: "start_worker",
        summary: `派发 Worker [${action.mode}] 仓库=${action.repoRef}${repoId ? ` (${repoId})` : ""}${action.profileId ? ` 画像=${action.profileId}` : ""}${skillText}${action.threadId ? ` Thread=${action.threadId}` : action.newTitle ? ` 新建=${action.newTitle}` : ""}\nPrompt: ${action.prompt}`,
        details: {
          repoRef: action.repoRef,
          repoId,
          mode: action.mode,
          profileId: action.profileId ?? null,
          threadId: action.threadId ?? null,
          newTitle: action.newTitle ?? null,
          prompt: action.prompt,
          skills,
        },
      };
    }
    case "create_pr_watch":
      return {
        kind: "create_pr_watch",
        summary: `创建 PR 跟进：${action.url}（Thread=${action.threadId}，模式=${action.evidenceMode ?? "checks-and-statuses"}）`,
        details: {
          threadId: action.threadId,
          url: action.url,
          evidenceMode: action.evidenceMode ?? "checks-and-statuses",
        },
      };
    case "confirm_note":
      return {
        kind: "confirm_note",
        summary: `确认记忆条目：${action.noteId}`,
        details: { noteId: action.noteId },
      };
    case "create_thread":
      return {
        kind: "create_thread",
        summary: `新建子话题「${action.title}」${action.repoId ? `（关联仓库 ${action.repoId}）` : ""}`,
        details: {
          title: action.title,
          goal: action.goal ?? "",
          repoId: action.repoId ?? null,
        },
      };
    case "add_thread_dep": {
      const downTitle = ledger.threads.get(action.threadId)?.title ?? action.threadId;
      const upTitle = ledger.threads.get(action.dependsOnThreadId)?.title ?? action.dependsOnThreadId;
      const prLabel = action.prUrl ?? action.satisfyRef ?? null;
      return {
        kind: "add_thread_dep",
        summary: `添加前置依赖：「${downTitle}」（${action.threadId}）依赖「${upTitle}」（${action.dependsOnThreadId}），满足条件=${action.satisfyOn}${prLabel ? `（PR=${prLabel}）` : ""}`,
        details: {
          threadId: action.threadId,
          dependsOnThreadId: action.dependsOnThreadId,
          satisfyOn: action.satisfyOn,
          prUrl: action.prUrl ?? null,
          satisfyRef: action.satisfyRef ?? null,
        },
      };
    }
    case "launch_plan": {
      const repoLabel =
        ledger.repos.list().find((r) => r.repoId === (action.resolvedRepoId ?? action.repoRef))?.name ??
        action.resolvedRepoId ??
        action.repoRef;
      const legSummaryList =
        action.resolvedPlanSummary && action.resolvedPlanSummary.length > 0
          ? action.resolvedPlanSummary.map(
              (l) =>
                `${l.legId}(${l.agent}@${l.machineName}${l.inScope.length > 0 ? ` · ${l.inScope.join(",")}` : ""})`,
            )
          : action.legs.map((l) => l.legId);
      const extTag = action.fromExternalRoute ? " [含外部事件内容]" : "";
      const cmtTag = action.sourceCommitteeId ? `（源自会诊 ${action.sourceCommitteeId}）` : "";
      return {
        kind: "launch_plan",
        summary: `启动 ${action.topology} 并行施工（仓库 ${repoLabel}，${action.legs.length} 路分片：${legSummaryList.join(" / ")}）${cmtTag}${extTag}`,
        details: {
          topology: action.topology,
          repoRef: action.repoRef,
          resolvedRepoId: action.resolvedRepoId ?? null,
          threadId: action.threadId ?? null,
          newTitle: action.newTitle ?? null,
          sourceCommitteeId: action.sourceCommitteeId ?? null,
          fromExternalRoute: Boolean(action.fromExternalRoute),
          planTargetToken: action.planTargetToken ?? null,
          architectSkills: action.resolvedArchitectSkills ?? [],
          legs: action.resolvedPlanSummary ?? action.legs.map((l) => ({
            legId: l.legId,
            inScope: l.contract?.inScope ?? [],
            doNotEdit: l.contract?.doNotEdit ?? [],
            addressesFindings: l.addressesFindings ?? [],
          })),
        },
      };
    }
  }
}
