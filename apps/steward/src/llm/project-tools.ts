// ADR-0025 Stage 2 (§5.4): Steward project & Thread dependency tools (`project_info`,
// `project_create`, `project_attach_thread`, `thread_dep_add`) with strict `user:` provenance
// verification, single-writer session boundaries, and Role scope checks.
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  PROJECT_GOAL_MAX,
  PROJECT_NAME_MAX,
  PROJECT_SPEC_MAX,
  ProjectUpsertSchema,
  ThreadDepAddSchema,
} from "@isaac2ingrid/protocol";
import { titleOf } from "../dispatch.ts";
import { ProjectStoreError, type ProjectRow, type ResidentRoleRow, type ThreadDepRow } from "../ledger.ts";
import { resolveStartWorkerRepoTarget, roleCoversRepo } from "../role-templates.ts";
import type { StewardExtensionContext } from "./extension.ts";
import { resolveSessionRoleBinding } from "./role-brief.ts";

const ok = (text: string) => ({ output: [{ type: "text" as const, text }] });
const err = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });

const TWO_TIER_NOTE =
  "两层调度规则（ADR-0025 决定 3）：同一交付物内的分片并发/架构拆解/赛马用 dispatch_plan；跨 PR 或跨发布步骤的前后置阻塞关系用 Project 与 thread_dep_add。";

async function verifyDirectUserTurn(
  ctx: StewardExtensionContext,
  session: string,
  toolName: string,
): Promise<{ ok: true; provenance: string } | { ok: false; message: string }> {
  const run = await ctx.currentRun(session);
  if (!run) return { ok: false, message: `refused: 无法确定当前运行上下文（fail-closed），禁止调用 ${toolName}。` };
  const isUserKind = run.kind === "user" || (run.kind === "verify" && run.provenance.startsWith("user:"));
  if (
    !isUserKind ||
    !run.provenance.startsWith("user:") ||
    run.provenance.startsWith("route:") ||
    run.operationId.startsWith("webhook:") ||
    run.operationId.startsWith("routine:")
  ) {
    return {
      ok: false,
      message: `refused: ${toolName} 仅允许在 Owner 主动发起的 user: 回合调用（当前运行=${run.kind}/${run.provenance}）。`,
    };
  }
  if (!(await ctx.checkProvenanceRef(run.provenance, session))) {
    return { ok: false, message: `refused: 当前用户回合来源 ${run.provenance} 未通过账本核验（fail-closed），禁止调用 ${toolName}。` };
  }
  return { ok: true, provenance: run.provenance };
}

function resolveProjectByIdOrSlug(ctx: StewardExtensionContext, projectIdOrSlug: string): ProjectRow | null {
  const clean = projectIdOrSlug.trim();
  if (!clean) return null;
  return (
    ctx.ledger.projects.get(clean) ??
    ctx.ledger.projects.bySlug(clean.replace(/^#/, "").toLowerCase(), { includeArchived: true })
  );
}

function resolveRegisteredRepoId(
  ctx: StewardExtensionContext,
  rawRepoRef: string,
  boundRole: ResidentRoleRow | null,
): { ok: true; repoId: string } | { ok: false; message: string } {
  const clean = rawRepoRef.trim();
  const exact = ctx.ledger.repos.list().find((r) => r.repoId === clean);
  let resolvedId = exact?.repoId ?? null;
  if (!resolvedId) {
    const having = [...new Set(ctx.ledger.repos.machinesHaving(clean).map((m) => m.repoId))];
    if (having.length === 1) resolvedId = having[0]!;
    else if (having.length > 1) {
      return { ok: false, message: `refused: ambiguous_repo_ref（仓库名「${clean}」匹配多个 repoId：${having.join(", ")}）。` };
    }
  }
  if (!resolvedId) return { ok: false, message: `refused: repo_not_found（仓库「${clean}」未在任何已配对机器注册）。` };
  if (boundRole && !roleCoversRepo(boundRole, resolvedId)) {
    return { ok: false, message: `refused: scope_violation（仓库「${resolvedId}」不在当前岗位 @${boundRole.slug} 的授权作用域内）。` };
  }
  return { ok: true, repoId: resolvedId };
}

function formatProjectStoreFailure(error: ProjectStoreError): string {
  const cyclePath = error.details?.cyclePath ?? error.details?.cycle;
  if (error.code === "dependency_cycle_detected" && Array.isArray(cyclePath)) {
    return `refused: dependency_cycle_detected（检测到阻塞依赖成环：${(cyclePath as string[]).join(" -> ")}）。`;
  }
  if (error.code === "max_deps_exceeded") {
    return `refused: max_deps_exceeded（下游事项未满足前置依赖数超过上限 ${String(error.details?.max ?? 8)}）。`;
  }
  if (error.code === "upstream_thread_archived") return "refused: upstream_thread_archived（上游前置事项已归档，不能添加为阻塞依赖）。";
  if (error.code === "duplicate_dependency") return "refused: duplicate_dependency（该上下游依赖边已存在，无需重复添加）。";
  return `refused: ${error.code}`;
}

export function defineProjectTools(
  ctx: StewardExtensionContext,
  sessionOf: (api?: { conversationId?: number }) => string,
): {
  projectInfo: ToolRegistration;
  projectCreate: ToolRegistration;
  projectAttachThread: ToolRegistration;
  threadDepAdd: ToolRegistration;
} {
  const projectInfo = defineTool({
    name: "project_info",
    description:
      "只读查询项目（Project）详情或活跃项目列表：返回目标（goal）、关联仓库、共享规范（specText）、旗下 Thread 状态与依赖图（DAG）摘要。任意回合与会话均可调用。" +
      TWO_TIER_NOTE,
    parameters: Type.Object({
      projectId: Type.Optional(Type.String({ description: "项目 ID（如 proj_01J…）；省略时若当前在项目内事项会话则读取所属项目，否则列出活跃项目概览" })),
      slug: Type.Optional(Type.String({ description: "项目短标识（如 auth-v2 或 #auth-v2）" })),
    }),
    replay: "safe",
    execute: async (args, api) => {
      const session = sessionOf(api);
      const { boundThread } = resolveSessionRoleBinding(ctx.ledger, session);
      let project: ProjectRow | null = null;
      if (args.projectId?.trim()) {
        project = resolveProjectByIdOrSlug(ctx, args.projectId);
        if (!project) return err(`项目 ${args.projectId.trim()} 不存在。`);
      } else if (args.slug?.trim()) {
        project = ctx.ledger.projects.bySlug(args.slug.trim().replace(/^#/, "").toLowerCase(), { includeArchived: true });
        if (!project) return err(`项目 #${args.slug.trim().replace(/^#/, "")} 不存在。`);
      } else if (boundThread?.projectId) {
        project = ctx.ledger.projects.get(boundThread.projectId);
      }

      if (!project) {
        const projects = ctx.ledger.projects.list({ includeArchived: false });
        const allThreads = ctx.ledger.threads.list({ includeArchived: false });
        const depStatuses = ctx.ledger.deps.statusByThreads();
        const items = projects.map((p) => {
          const pThreads = allThreads.filter((t) => t.projectId === p.projectId);
          const lead = p.leadRoleId ? ctx.ledger.roles.get(p.leadRoleId) : null;
          const activeLead = lead && lead.status !== "archived" ? lead : null;
          let blocked = 0;
          let ready = 0;
          for (const t of pThreads) {
            const st = depStatuses.get(t.threadId);
            if (st === "blocked") blocked += 1;
            else if (st === "ready") ready += 1;
          }
          return {
            projectId: p.projectId, slug: p.slug, name: p.name, status: p.status, goal: p.goal,
            repoIds: p.repoIds, leadRoleId: activeLead?.roleId ?? null, leadRoleSlug: activeLead?.slug ?? null,
            threadCount: pThreads.length, blockedCount: blocked, readyCount: ready,
          };
        });
        return ok(JSON.stringify({ projects: items }));
      }

      const repoNameById = new Map(ctx.ledger.repos.list().map((r) => [r.repoId, r.name]));
      const lead = project.leadRoleId ? ctx.ledger.roles.get(project.leadRoleId) : null;
      const activeLead = lead && lead.status !== "archived" ? lead : null;
      const projectThreads = ctx.ledger.threads.list({ includeArchived: true }).filter((t) => t.projectId === project!.projectId);
      const edgeMap = new Map<string, ThreadDepRow>();
      const threadsSummary = projectThreads.map((t) => {
        const dep = ctx.ledger.deps.forThread(t.threadId);
        for (const e of [...dep.dependsOn, ...dep.dependents]) {
          const full = ctx.ledger.deps.get(e.edgeId);
          if (full) edgeMap.set(full.edgeId, full);
        }
        return {
          threadId: t.threadId, title: t.title, goal: t.goal, state: t.state, kind: t.kind ?? "matter",
          archived: Boolean(t.archived), pinnedRepoId: t.pinnedRepoId ?? null,
          ownerRoleId: t.ownerRoleId ?? null, depStatus: dep.depStatus, blocking: dep.blocking,
        };
      });

      return ok(
        JSON.stringify({
          project: {
            projectId: project.projectId, slug: project.slug, name: project.name, status: project.status,
            goal: project.goal, specText: project.specText, specUpdatedAt: project.specUpdatedAt,
            blueprintArtifactId: project.blueprintArtifactId,
            repoIds: project.repoIds,
            repos: project.repoIds.map((rid) => ({ repoId: rid, name: repoNameById.get(rid) ?? rid })),
            leadRoleId: activeLead?.roleId ?? null, leadRoleSlug: activeLead?.slug ?? null,
            associatedRoleIds: ctx.ledger.projects.associatedRoleIds(project.projectId),
          },
          threads: threadsSummary,
          edges: [...edgeMap.values()],
        }),
      );
    },
  });

  const projectCreate = defineTool({
    name: "project_create",
    description:
      "新建跨仓项目容器（Project，仅在新建时可写入初始共享规范 specText；后续修改 spec 仅限控制面）。" +
      "仅允许在 Owner 的 user: 回合，且位于 Home 主对话或 triage_readonly 常驻岗位主会话中调用。" +
      TWO_TIER_NOTE,
    parameters: Type.Object({
      name: Type.String({ minLength: 1, maxLength: PROJECT_NAME_MAX, description: "项目名称" }),
      slug: Type.String({ minLength: 1, maxLength: 24, description: "项目短标识（小写字母、数字与连字符，如 auth-v2）" }),
      goal: Type.Optional(Type.String({ maxLength: PROJECT_GOAL_MAX, description: "项目整体目标" })),
      specText: Type.Optional(Type.String({ maxLength: PROJECT_SPEC_MAX, description: "初始项目共享规范（≤4000 字）" })),
      repoIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 64, description: "关联仓库 repoId 列表" })),
      leadRoleId: Type.Optional(Type.String({ description: "可选：主理常驻岗位 roleId 或 @slug" })),
    }),
    replay: "unsafe",
    execute: async (args, api) => {
      const session = sessionOf(api);
      const auth = await verifyDirectUserTurn(ctx, session, "project_create");
      if (!auth.ok) return err(auth.message);

      const { boundThread, boundRole } = resolveSessionRoleBinding(ctx.ledger, session);
      if (boundThread !== null) {
        return err("refused: project_create 只能在 Home 主对话或 triage_readonly 常驻岗位主会话中调用，不能在子话题会话内新建项目。");
      }
      if (boundRole) {
        if (boundRole.status === "archived") return err("refused: 当前常驻岗位已归档。");
        if (boundRole.allowedToolPreset !== "triage_readonly") return err("refused: observer 岗位预设仅允许调用只读的 project_info。");
      } else if (session !== "1") {
        return err("refused: project_create 只能在 Home 主对话或 triage_readonly 常驻岗位主会话中调用。");
      }

      const resolvedRepoIds: string[] = [];
      for (const rawRepo of args.repoIds ?? []) {
        if (boundRole && boundRole.scopeMode === "selected_repos") {
          const check = resolveStartWorkerRepoTarget(ctx.ledger, boundRole, rawRepo.trim());
          if (!check.ok || !check.checkRepoId) {
            return err(`refused: scope_violation（仓库「${rawRepo}」不在当前岗位 @${boundRole.slug} 的授权作用域内）。`);
          }
          resolvedRepoIds.push(check.checkRepoId);
        } else {
          const exact = ctx.ledger.repos.list().find((r) => r.repoId === rawRepo.trim());
          if (exact) resolvedRepoIds.push(exact.repoId);
          else {
            const having = [...new Set(ctx.ledger.repos.machinesHaving(rawRepo.trim()).map((m) => m.repoId))];
            resolvedRepoIds.push(having.length === 1 ? having[0]! : rawRepo.trim());
          }
        }
      }

      let resolvedLeadRoleId: string | undefined;
      if (args.leadRoleId?.trim()) {
        const cleanRole = args.leadRoleId.trim().replace(/^@/, "");
        const roleRow = ctx.ledger.roles.get(cleanRole) ?? ctx.ledger.roles.getBySlug(cleanRole.toLowerCase());
        if (!roleRow) return err(`refused: role_not_found（主理岗位「${args.leadRoleId}」不存在）。`);
        if (roleRow.status === "archived") return err(`refused: role_archived（主理岗位「${roleRow.name}」已归档）。`);
        resolvedLeadRoleId = roleRow.roleId;
      }

      const cleanSlug = args.slug.trim().replace(/^#/, "").toLowerCase();
      const parsed = ProjectUpsertSchema.safeParse({
        name: args.name,
        slug: cleanSlug,
        ...(args.goal !== undefined ? { goal: args.goal } : {}),
        ...(args.specText !== undefined ? { specText: args.specText } : {}),
        repoIds: [...new Set(resolvedRepoIds)],
        ...(resolvedLeadRoleId ? { leadRoleId: resolvedLeadRoleId } : {}),
      });
      if (!parsed.success) return err(`refused: 项目参数不合法：${parsed.error.issues[0]?.message ?? "invalid_input"}`);
      if (ctx.ledger.projects.bySlug(parsed.data.slug)) {
        return err(`refused: slug_conflict（活跃项目 #${parsed.data.slug} 已存在；project_create 不能覆盖已有项目）。`);
      }

      try {
        const created = ctx.ledger.projects.upsert(parsed.data);
        ctx.audit("tool_project_create", `${created.projectId}:${created.slug}`);
        return ok(JSON.stringify({ project: created }));
      } catch (e) {
        if (e instanceof ProjectStoreError) return err(formatProjectStoreFailure(e));
        throw e;
      }
    },
  });

  const projectAttachThread = defineTool({
    name: "project_attach_thread",
    description:
      "将已有事项挂入项目（传 threadId），或新建一个 kind='topic' 的待命下游事项并直接挂入项目（传 newTitle，不派发任何 Worker，用于先建待命事项再用 thread_dep_add 建立前置依赖）。" +
      "仅限 user: 回合：挂已有事项须为该事项当前写入方；newTitle 新建仅限 Home 或 triage_readonly 常驻岗位主会话。" +
      TWO_TIER_NOTE,
    parameters: Type.Object({
      projectId: Type.String({ minLength: 1, maxLength: 128, description: "目标项目 ID（proj_…）或项目 #slug" }),
      threadId: Type.Optional(Type.String({ description: "要挂入项目的已有 Thread ID；与 newTitle 互斥（在子话题独立会话内省略时默认当前子话题）" })),
      newTitle: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "新建待命 topic Thread 的标题（不派发任何 Worker）" })),
      goal: Type.Optional(Type.String({ maxLength: 2_000, description: "仅 newTitle 新建待命事项时可选：事项预期目标" })),
      pinnedRepoId: Type.Optional(Type.String({ maxLength: 512, description: "仅 newTitle 新建待命事项时可选：绑定仓库 repoId" })),
    }),
    replay: "unsafe",
    execute: async (args, api) => {
      const session = sessionOf(api);
      const auth = await verifyDirectUserTurn(ctx, session, "project_attach_thread");
      if (!auth.ok) return err(auth.message);

      const { boundThread, boundRole } = resolveSessionRoleBinding(ctx.ledger, session);
      if (boundRole) {
        if (boundRole.status === "archived") return err("refused: 当前常驻岗位已归档。");
        if (boundRole.allowedToolPreset !== "triage_readonly") return err("refused: observer 岗位预设仅允许调用只读的 project_info。");
      }

      const project = resolveProjectByIdOrSlug(ctx, args.projectId);
      if (!project) return err(`refused: project_not_found（项目「${args.projectId}」不存在）。`);
      if (project.status === "archived") return err(`refused: project_archived（项目「${project.name}」已归档，无法挂入事项）。`);

      const hasNewTitle = typeof args.newTitle === "string" && args.newTitle.trim().length > 0;
      const explicitThreadId = typeof args.threadId === "string" && args.threadId.trim().length > 0 ? args.threadId.trim() : null;
      if (hasNewTitle && explicitThreadId && boundThread === null) {
        return err("refused: project_attach_thread 的 threadId 与 newTitle 互斥，请只传其一。");
      }

      if (hasNewTitle) {
        if (boundThread !== null) {
          return err(`refused: 当前已在子话题「${boundThread.title}」（${boundThread.threadId}）会话内，禁止用 newTitle 新建其他事项。`);
        }
        if (session !== "1" && !boundRole) {
          return err("refused: project_attach_thread(newTitle) 只能在 Home 主对话或 triage_readonly 常驻岗位主会话中调用。");
        }
        let resolvedRepoId: string | null = null;
        if (args.pinnedRepoId !== undefined && args.pinnedRepoId.trim() !== "") {
          const repoRes = resolveRegisteredRepoId(ctx, args.pinnedRepoId, boundRole);
          if (!repoRes.ok) return err(repoRes.message);
          resolvedRepoId = repoRes.repoId;
        }
        const cleanTitle = titleOf(args.newTitle!.trim());
        const cleanGoal = typeof args.goal === "string" ? args.goal.trim() : "";
        const created = ctx.ledger.tx(() => {
          const th = ctx.ledger.threads.create({
            title: cleanTitle,
            goal: cleanGoal,
            kind: "topic",
            pinnedRepoId: resolvedRepoId,
            projectId: project.projectId,
            ownerRoleId: boundRole ? boundRole.roleId : null,
            createdFromMsg: auth.provenance.startsWith("user:")
              ? auth.provenance.slice("user:".length)
              : undefined,
          });
          ctx.ledger.timeline.add(th.threadId, "note", `新建待命事项并归入项目「${project.name}」（#${project.slug}）`, {
            projectId: project.projectId, by: auth.provenance, standbyTopic: true,
          });
          return th;
        });
        ctx.audit("tool_project_attach_new_thread", `${project.projectId}:${created.threadId}`);
        return ok(
          JSON.stringify({
            created: true,
            project: { projectId: project.projectId, slug: project.slug, name: project.name },
            thread: {
              threadId: created.threadId, title: created.title, goal: created.goal,
              kind: created.kind ?? "topic", pinnedRepoId: created.pinnedRepoId ?? null,
              projectId: created.projectId ?? project.projectId, ownerRoleId: created.ownerRoleId ?? null,
            },
          }),
        );
      }

      const targetId = explicitThreadId ?? boundThread?.threadId ?? null;
      if (!targetId) return err("refused: project_attach_thread 需要指定已有 threadId，或提供 newTitle 新建待命事项。");
      const target = ctx.ledger.threads.get(targetId);
      if (!target) return err(`refused: thread_not_found（Thread ${targetId} 不存在）。`);
      if (target.archived || target.archiving) return err(`refused: thread_archived（Thread ${targetId} 已归档或正在归档清理中）。`);

      const ownerRole = target.ownerRoleId ? ctx.ledger.roles.get(target.ownerRoleId) : null;
      const activeOwnerRoleId = ownerRole && ownerRole.status !== "archived" ? ownerRole.roleId : null;
      if (boundThread !== null) {
        if (target.threadId !== boundThread.threadId) return err(`refused: 当前子话题会话仅允许操作 ${boundThread.threadId}。`);
      } else if (boundRole !== null) {
        if (activeOwnerRoleId !== boundRole.roleId) return err(`refused: Thread ${target.threadId} 不属于当前岗位 ${boundRole.roleId}，无权直接挂入项目。`);
        if (target.piSessionId) return err(`refused: Thread ${target.threadId} 已开启独立子话题会话，请改用 relay_to_thread 转交执行。`);
      } else {
        if (activeOwnerRoleId) return err(`refused: Thread ${target.threadId} 归属常驻岗位 ${activeOwnerRoleId}，主对话不能越级直接改写。`);
        if (target.piSessionId) return err(`refused: Thread ${target.threadId} 已拥有独立子话题会话，请改用 relay_to_thread 转交执行。`);
      }
      if (boundRole !== null) {
        const tRepos = new Set<string>(ctx.ledger.threads.repoIds(target.threadId));
        if (target.pinnedRepoId) tRepos.add(target.pinnedRepoId);
        for (const rid of tRepos) {
          if (!roleCoversRepo(boundRole, rid)) return err(`refused: scope_violation（Thread ${target.threadId} 关联仓库 ${rid} 超出当前岗位作用域）。`);
        }
      }

      if (target.projectId && target.projectId !== project.projectId) {
        return err("refused: 该事项已有项目归属；跨项目移动只能由 Owner 在控制面操作。");
      }
      try {
        const updated = ctx.ledger.projects.attachThread(project.projectId, target.threadId, auth.provenance);
        ctx.audit("tool_project_attach_thread", `${project.projectId}:${updated.threadId}`);
        return ok(
          JSON.stringify({
            created: false,
            project: { projectId: project.projectId, slug: project.slug, name: project.name },
            thread: {
              threadId: updated.threadId, title: updated.title, kind: updated.kind ?? "matter",
              projectId: updated.projectId ?? project.projectId, ownerRoleId: updated.ownerRoleId ?? null,
            },
          }),
        );
      } catch (e) {
        if (e instanceof ProjectStoreError) return err(formatProjectStoreFailure(e));
        throw e;
      }
    },
  });

  const threadDepAdd = defineTool({
    name: "thread_dep_add",
    description:
      "为下游事项添加前置阻塞依赖（dependsOnThreadId -> threadId）：未满足前拒绝在下游启动新的写任务，只读调研仍可进行。" +
      "仅限 Owner 的 user: 回合且当前会话须为下游事项的当前写入方；常驻岗位（Role）在任何回合均禁止直接调用，必须改用 suggest_role_action 提交 kind='add_thread_dep' 建议。" +
      TWO_TIER_NOTE,
    parameters: Type.Object({
      dependsOnThreadId: Type.String({ minLength: 1, maxLength: 128, description: "上游被依赖的事项 Thread ID" }),
      threadId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "下游受阻塞的事项 Thread ID（在下游子话题独立会话内可省略）" })),
      satisfyOn: Type.Optional(
        Type.Union([Type.Literal("report_done"), Type.Literal("pr_merged"), Type.Literal("manual")], {
          description: "满足条件：report_done（默认）| pr_merged（必填 prUrl）| manual",
        }),
      ),
      prUrl: Type.Optional(Type.String({ maxLength: 512, description: "当 satisfyOn='pr_merged' 时必填：GitHub PR 或 GitLab MR URL" })),
    }),
    replay: "unsafe",
    execute: async (args, api) => {
      const session = sessionOf(api);
      const { boundThread, boundRole } = resolveSessionRoleBinding(ctx.ledger, session);
      if (boundRole && boundRole.status !== "archived") {
        return err(
          "refused: 常驻岗位（Role）在任何回合均禁止直接调用 thread_dep_add（加边会挡住 Owner 的写工作）；请改用 suggest_role_action 提交 kind='add_thread_dep' 建议交由 Owner 批准。",
        );
      }
      const auth = await verifyDirectUserTurn(ctx, session, "thread_dep_add");
      if (!auth.ok) return err(auth.message);

      const targetThreadId = args.threadId?.trim() || boundThread?.threadId || "";
      if (!targetThreadId) return err("refused: thread_dep_add 需要指定下游 threadId（在 Home 主对话中必填）。");
      const down = ctx.ledger.threads.get(targetThreadId);
      if (!down) return err(`refused: thread_not_found（下游事项 ${targetThreadId} 不存在）。`);
      if (down.archived || down.archiving) return err(`refused: thread_archived（下游事项 ${targetThreadId} 已归档或正在归档清理中）。`);

      if (boundThread !== null) {
        if (down.threadId !== boundThread.threadId) return err(`refused: 当前子话题会话仅允许为自身（${boundThread.threadId}）添加前置依赖。`);
      } else {
        const ownerRole = down.ownerRoleId ? ctx.ledger.roles.get(down.ownerRoleId) : null;
        if (ownerRole && ownerRole.status !== "archived") {
          return err(`refused: 下游事项 ${down.threadId} 归属常驻岗位 ${ownerRole.roleId}，Home 主对话不能直接越级写入。`);
        }
        if (down.piSessionId) return err(`refused: 下游事项 ${down.threadId} 已开启独立子话题会话，请改用 relay_to_thread 转交该会话执行。`);
      }

      const validated = ThreadDepAddSchema.safeParse({
        threadId: down.threadId,
        dependsOnThreadId: args.dependsOnThreadId,
        ...(args.satisfyOn !== undefined ? { satisfyOn: args.satisfyOn } : {}),
        ...(args.prUrl !== undefined ? { prUrl: args.prUrl } : {}),
      });
      if (!validated.success) return err(`refused: 依赖参数不合法：${validated.error.issues[0]?.message ?? "invalid_input"}`);

      try {
        const edge = ctx.ledger.deps.add({
          threadId: validated.data.threadId,
          dependsOnThreadId: validated.data.dependsOnThreadId,
          satisfyOn: validated.data.satisfyOn,
          ...(validated.data.prUrl !== undefined ? { prUrl: validated.data.prUrl } : {}),
          createdBy: auth.provenance,
        });
        const status = ctx.ledger.deps.statusOf(edge.threadId);
        const warning =
          edge.satisfyOn === "pr_merged" && edge.satisfyRef && !ctx.ledger.deps.hasMergeObserver(edge.satisfyRef)
            ? ("no_merge_observer" as const)
            : undefined;
        ctx.audit("tool_thread_dep_add", `${edge.edgeId}:${edge.threadId}->${edge.dependsOnThreadId}`);
        return ok(JSON.stringify({ edge, depStatus: status.depStatus, blocking: status.blocking, ...(warning ? { warning } : {}) }));
      } catch (e) {
        if (e instanceof ProjectStoreError) return err(formatProjectStoreFailure(e));
        throw e;
      }
    },
  });

  return { projectInfo, projectCreate, projectAttachThread, threadDepAdd };
}
