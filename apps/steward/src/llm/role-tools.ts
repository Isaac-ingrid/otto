// Resident Roles Stage 2 collaboration tools (`suggest_role_action`, `delegate_to_role`,
// `handoff_to_role`) plus re-exported guard helpers from `./role-guard.ts`.
import { slackRestricted, SLACK_BOUNDARY } from "./role-guard.ts";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { ProposedRoleActionSchema, type ProposedRoleAction } from "@isaac2ingrid/protocol";
import { resolveDispatchSkills } from "../dispatch-skills.ts";
import { prepareLaunchPlanSuggestion } from "../fanout-plan-confirm.ts";
import { resolveStartWorkerRepoTarget, roleCoversRepo } from "../role-templates.ts";
import type { StewardExtensionContext } from "./extension.ts";
import { resolveSessionRoleBinding } from "./role-brief.ts";

export {
  OBSERVER_BLOCKED_TOOLS,
  TRIAGE_EVENT_BLOCKED_TOOLS,
  enforceRoleToolBoundary,
  exposedToolRemovalNames,
  isToolPermittedInDraftOnlyTurn,
  isToolPermittedInRouteTurn,
} from "./role-guard.ts";

const ok = (text: string) => ({ output: [{ type: "text" as const, text }] });
const err = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });

export function defineSuggestRoleActionTool(
  ctx: StewardExtensionContext,
  sessionOf: (api?: { conversationId?: number }) => string,
): ToolRegistration {
  return defineTool({
    name: "suggest_role_action",
    description:
      "在常驻岗位会话中提交待审建议（dedupeKey 去重 + 30 天冷静期；urgent 推 Needs you）。支持 start_worker / launch_plan / create_pr_watch / confirm_note / create_thread / add_thread_dep。",
    parameters: Type.Object({
      dedupeKey: Type.String({ minLength: 1, maxLength: 120 }),
      severity: Type.Union([Type.Literal("info"), Type.Literal("warn"), Type.Literal("urgent")]),
      title: Type.String({ minLength: 1, maxLength: 120 }),
      rationale: Type.String({ minLength: 1, maxLength: 1000 }),
      repoRef: Type.Optional(Type.String()),
      threadId: Type.Optional(Type.String()),
      proposedAction: Type.Optional(
        Type.Object({
          kind: Type.Union([
            Type.Literal("start_worker"),
            Type.Literal("create_pr_watch"),
            Type.Literal("confirm_note"),
            Type.Literal("create_thread"),
            Type.Literal("add_thread_dep"),
            Type.Literal("launch_plan"),
          ]),
          threadId: Type.Optional(Type.String()),
          dependsOnThreadId: Type.Optional(Type.String()),
          satisfyOn: Type.Optional(
            Type.Union([Type.Literal("report_done"), Type.Literal("pr_merged"), Type.Literal("manual")]),
          ),
          prUrl: Type.Optional(Type.String()),
          satisfyRef: Type.Optional(Type.String()),
          newTitle: Type.Optional(Type.String()),
          repoRef: Type.Optional(Type.String()),
          prompt: Type.Optional(Type.String()),
          profileId: Type.Optional(Type.String()),
          mode: Type.Optional(Type.Union([Type.Literal("write"), Type.Literal("readonly")])),
          skillSlugs: Type.Optional(Type.Array(Type.String(), { maxItems: 3 })),
          url: Type.Optional(Type.String()),
          evidenceMode: Type.Optional(Type.Union([Type.Literal("checks-and-statuses"), Type.Literal("statuses-only")])),
          noteId: Type.Optional(Type.String()),
          title: Type.Optional(Type.String()),
          goal: Type.Optional(Type.String()),
          repoId: Type.Optional(Type.String()),
          // ADR-0027 Stage 3: launch_plan fields (strictly validated by ProposedRoleActionSchema.safeParse)
          topology: Type.Optional(Type.Union([Type.Literal("split"), Type.Literal("pipeline"), Type.Literal("race")])),
          architectPrompt: Type.Optional(Type.String()),
          architectProfile: Type.Optional(Type.String()),
          architectSkillSlugs: Type.Optional(Type.Array(Type.String(), { maxItems: 3 })),
          legs: Type.Optional(
            Type.Array(
              Type.Object({
                legId: Type.String(),
                prompt: Type.String(),
                profile: Type.Optional(Type.String()),
                machineHint: Type.Optional(Type.String()),
                agent: Type.Optional(Type.String()),
                recipe: Type.Optional(Type.String()),
                contract: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
                skillSlugs: Type.Optional(Type.Array(Type.String(), { maxItems: 3 })),
                addressesFindings: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
              }),
              { minItems: 1, maxItems: 4 },
            ),
          ),
          verifyCommands: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
          keepBranchName: Type.Optional(Type.String()),
          sourceCommitteeId: Type.Optional(Type.String()),
        }),
      ),
    }),
    replay: "safe",
    execute: async (args, api) => {
      const session = sessionOf(api);
      const { boundThread, boundRole } = resolveSessionRoleBinding(ctx.ledger, session);
      if (!boundRole || boundRole.status === "archived") {
        return err("refused: suggest_role_action 只能在活跃或暂停的岗位会话内调用。");
      }
      const run = await ctx.currentRun(session);
      if (slackRestricted(run)) return err(SLACK_BOUNDARY);
      if (!run) return err("refused: 无法确定当前运行上下文。");

      let resolvedRepoId: string | null = null;
      if (args.repoRef) {
        const repoRes = resolveStartWorkerRepoTarget(ctx.ledger, boundRole, args.repoRef.trim());
        if (!repoRes.ok) {
          return err(`refused: 建议关联仓库「${args.repoRef}」超出当前岗位作用域（${repoRes.code}）。`);
        }
        resolvedRepoId = repoRes.checkRepoId;
      }

      const targetThreadId = args.threadId?.trim() || boundThread?.threadId || null;
      if (targetThreadId) {
        const thread = ctx.ledger.threads.get(targetThreadId);
        if (!thread || thread.archived) {
          return err(`refused: 目标 Thread ${targetThreadId} 不存在或已归档。`);
        }
        if (thread.ownerRoleId && thread.ownerRoleId !== boundRole.roleId) {
          const other = ctx.ledger.roles.get(thread.ownerRoleId);
          if (other && other.status !== "archived") {
            return err(`refused: Thread ${targetThreadId} 归属其他岗位（${thread.ownerRoleId}），不能为其代提建议。`);
          }
        }
      }

      let cleanAction: ProposedRoleAction | null = null;
      let effectiveDedupeKey = args.dedupeKey.trim();
      let effectiveThreadId = targetThreadId;
      if (args.proposedAction) {
        const raw: Record<string, unknown> = Object.fromEntries(
          Object.entries(args.proposedAction).filter(([, v]) => v !== undefined),
        );
        if ((raw.kind === "add_thread_dep" || raw.kind === "launch_plan") && raw.threadId === undefined && targetThreadId) {
          raw.threadId = targetThreadId;
        }
        const parsed = ProposedRoleActionSchema.safeParse(raw);
        if (!parsed.success) {
          return err(`refused: proposedAction 格式不合法：${parsed.error.issues[0]?.message ?? "invalid action"}`);
        }
        cleanAction = parsed.data;
        if (cleanAction.kind === "start_worker") {
          if (!cleanAction.threadId && !cleanAction.newTitle) {
            return err("refused: proposedAction.start_worker 必须指定 threadId 或 newTitle 之一。");
          }
          if (cleanAction.threadId) {
            const targetTh = ctx.ledger.threads.get(cleanAction.threadId);
            if (!targetTh || targetTh.archived || targetTh.archiving) {
              return err(`refused: proposedAction.threadId ${cleanAction.threadId} 不存在或已归档。`);
            }
            if (targetTh.ownerRoleId && targetTh.ownerRoleId !== boundRole.roleId) {
              const other = ctx.ledger.roles.get(targetTh.ownerRoleId);
              if (other && other.status !== "archived") {
                return err(`refused: proposedAction.threadId ${cleanAction.threadId} 归属其他活跃岗位（${other.roleId}）。`);
              }
            }
          }
          const check = resolveStartWorkerRepoTarget(ctx.ledger, boundRole, cleanAction.repoRef);
          if (!check.ok) {
            return err(`refused: proposedAction.repoRef「${cleanAction.repoRef}」不在本岗位作用域内。`);
          }
          const skillRes = resolveDispatchSkills(ctx.ledger, {
            purpose: "worker",
            roleId: boundRole.roleId,
            fromRoleSession: true,
            explicitSlugs: cleanAction.skillSlugs,
          });
          if (!skillRes.ok) {
            return err(`refused: proposedAction 托管技能校验失败：${skillRes.reason}`);
          }
          cleanAction = { ...cleanAction, skillVersions: skillRes.resolved.refs };
          resolvedRepoId ??= check.checkRepoId;
        } else if (cleanAction.kind === "create_thread" && cleanAction.repoId) {
          if (!roleCoversRepo(boundRole, cleanAction.repoId)) {
            return err(`refused: proposedAction.repoId「${cleanAction.repoId}」不在本岗位作用域内。`);
          }
          resolvedRepoId ??= cleanAction.repoId;
        } else if (cleanAction.kind === "confirm_note") {
          const note = ctx.ledger.notes.get(cleanAction.noteId);
          if (!note || note.status !== "active") {
            return err(`refused: proposedAction.noteId ${cleanAction.noteId} 不存在或已失效。`);
          }
          if (note.layer === "role" && (note.scopeRoleId ?? null) !== boundRole.roleId) {
            return err(`refused: proposedAction.noteId ${cleanAction.noteId} 不属于当前岗位。`);
          }
          if (note.layer === "project" && !roleCoversRepo(boundRole, note.scopeRepoId)) {
            return err(`refused: proposedAction.noteId ${cleanAction.noteId} 关联仓库超出岗位作用域。`);
          }
        } else if (cleanAction.kind === "create_pr_watch") {
          const watchThread = ctx.ledger.threads.get(cleanAction.threadId);
          if (!watchThread || watchThread.archived || watchThread.archiving) {
            return err(`refused: proposedAction.threadId ${cleanAction.threadId} 不存在或已归档。`);
          }
          if (watchThread.ownerRoleId && watchThread.ownerRoleId !== boundRole.roleId) {
            const other = ctx.ledger.roles.get(watchThread.ownerRoleId);
            if (other && other.status !== "archived") {
              return err(`refused: proposedAction.threadId ${cleanAction.threadId} 归属其他活跃岗位（${other.roleId}）。`);
            }
          }
          const watchRepos = new Set<string>(ctx.ledger.threads.repoIds(watchThread.threadId));
          if (watchThread.pinnedRepoId) watchRepos.add(watchThread.pinnedRepoId);
          for (const rid of watchRepos) {
            if (!roleCoversRepo(boundRole, rid)) {
              return err(`refused: proposedAction.threadId ${cleanAction.threadId} 关联仓库 ${rid} 超出岗位作用域。`);
            }
          }
        } else if (cleanAction.kind === "add_thread_dep") {
          if (cleanAction.threadId === cleanAction.dependsOnThreadId) {
            return err("refused: proposedAction.add_thread_dep 不能将事项设为依赖自身。");
          }
          const downThread = ctx.ledger.threads.get(cleanAction.threadId);
          if (!downThread || downThread.archived || downThread.archiving) {
            return err(`refused: proposedAction.threadId ${cleanAction.threadId} 不存在或已归档。`);
          }
          if (downThread.ownerRoleId && downThread.ownerRoleId !== boundRole.roleId) {
            const other = ctx.ledger.roles.get(downThread.ownerRoleId);
            if (other && other.status !== "archived") {
              return err(`refused: proposedAction.threadId ${cleanAction.threadId} 归属其他活跃岗位（${other.roleId}）。`);
            }
          }
          const downRepos = new Set<string>(ctx.ledger.threads.repoIds(downThread.threadId));
          if (downThread.pinnedRepoId) downRepos.add(downThread.pinnedRepoId);
          if (downRepos.size === 0 && downThread.ownerRoleId !== boundRole.roleId && !roleCoversRepo(boundRole, null)) {
            return err(`refused: proposedAction.threadId ${cleanAction.threadId} 未绑定仓库，超出受限仓库岗位作用域。`);
          }
          for (const rid of downRepos) {
            if (!roleCoversRepo(boundRole, rid)) {
              return err(`refused: proposedAction.threadId ${cleanAction.threadId} 关联仓库 ${rid} 超出岗位作用域。`);
            }
            resolvedRepoId ??= rid;
          }
          const upThread = ctx.ledger.threads.get(cleanAction.dependsOnThreadId);
          if (!upThread || upThread.archived || upThread.archiving) {
            return err(`refused: proposedAction.dependsOnThreadId ${cleanAction.dependsOnThreadId} 不存在或已归档。`);
          }
        } else if (cleanAction.kind === "launch_plan") {
          const prepared = prepareLaunchPlanSuggestion(ctx.ledger, boundRole, cleanAction);
          if (!prepared.ok) {
            return err(`refused: proposedAction.launch_plan 校验失败：${prepared.reason}`);
          }
          cleanAction = prepared.stamped;
          resolvedRepoId ??= prepared.resolvedRepoId;
          if (prepared.threadId) effectiveThreadId = prepared.threadId;
          if (cleanAction.sourceCommitteeId) {
            // ADR-0027 §5.4: canonical dedupeKey so one committee has at most one pending launch_plan suggestion.
            effectiveDedupeKey = `fanout-plan:${cleanAction.sourceCommitteeId}`;
          }
        }
      }

      const recorded = ctx.ledger.roleSuggestions.record({
        roleId: boundRole.roleId,
        dedupeKey: effectiveDedupeKey,
        severity: args.severity,
        title: args.title.trim(),
        rationale: args.rationale.trim(),
        repoId: resolvedRepoId,
        threadId: effectiveThreadId ?? (cleanAction?.kind === "add_thread_dep" ? cleanAction.threadId : null),
        proposedAction: cleanAction,
        provenance: run.provenance,
      });

      if (recorded.outcome === "suppressed_cooldown") {
        return ok(`建议「${args.title}」在 30 天忽略冷静期内，未重复打扰 Owner。`);
      }
      const persistedSeverity = recorded.suggestion.severity;
      if (persistedSeverity === "urgent" && ctx.notifyUrgentRoleSuggestion) {
        await ctx.notifyUrgentRoleSuggestion(boundRole, recorded.suggestion);
      }
      return ok(
        `已${recorded.outcome === "refreshed" ? "刷新" : "提交"}岗位建议 ${recorded.suggestion.suggestionId}（severity=${persistedSeverity}）` +
          (persistedSeverity === "urgent" ? "，并已生成带岗位标签的 Needs you 卡片通知 Owner。" : "。"),
      );
    },
  });
}

export function defineDelegateToRoleTool(
  ctx: StewardExtensionContext,
  sessionOf: (api?: { conversationId?: number }) => string,
): ToolRegistration {
  return defineTool({
    name: "delegate_to_role",
    description:
      "从 Home 主对话将明确指令委派给常驻岗位（Role）的专属会话处理（可附带归属于该 Role 且尚未开子话题会话的 threadId）。",
    parameters: Type.Object({
      roleId: Type.String({ description: "目标岗位 ID 或 @slug" }),
      text: Type.String({ minLength: 1, description: "委派给该岗位的自包含指令" }),
      threadId: Type.Optional(Type.String({ description: "可选：明确指定归属于该岗位且未开独立会话的 Thread ID" })),
      provenanceRef: Type.Optional(Type.String({ description: "例行/事件运行必填：routine:<id> 或 followup:<id>" })),
      basis: Type.Union([
        Type.Literal("user_explicit"),
        Type.Literal("user_reply_to"),
        Type.Literal("routine"),
        Type.Literal("followup"),
      ]),
    }),
    replay: "unsafe",
    execute: async (args, api) => {
      if (!ctx.delegateToRole) return err("当前环境未启用 delegate_to_role。");
      const session = sessionOf(api);
      if (session !== "1") return err("refused: delegate_to_role 只能在 Home 主对话中调用。");
      const run = await ctx.currentRun(session);
      if (slackRestricted(run)) return err(SLACK_BOUNDARY);
      if (!run) return err("refused: 无法确定当前运行上下文（fail-closed）。");

      const rawId = args.roleId.trim().replace(/^@/, "");
      const targetRole = ctx.ledger.roles.get(rawId) ?? ctx.ledger.roles.getBySlug(rawId.toLowerCase());
      if (!targetRole) return err(`岗位 ${args.roleId} 不存在。`);
      if (targetRole.status === "archived") return err(`岗位「${targetRole.name}」已归档，无法委派。`);

      const isDirectUserTurn = run.kind === "user" || (run.kind === "verify" && run.provenance.startsWith("user:"));
      let originKind: "user" | "event" | "routine" | "followup";
      let provenance = run.provenance;
      if (isDirectUserTurn) {
        if (!run.provenance.startsWith("user:") || !(await ctx.checkProvenanceRef(run.provenance, session))) {
          return err("refused: 当前用户回合来源未通过校验（fail-closed），禁止委派。");
        }
        originKind = "user";
      } else {
        if (targetRole.status !== "active") {
          return err(`refused: 岗位「${targetRole.name}」处于暂停状态，非用户主动回合禁止自动委派。`);
        }
        if (args.provenanceRef?.startsWith("user:") || args.provenanceRef?.startsWith("route:") || run.provenance.startsWith("route:")) {
          return err("refused: 事件/route 回合不能把委派升级为用户授权（originKind 固定为 event）。");
        }
        if (run.kind === "routine" || run.kind === "followup") {
          const expectedRef =
            run.kind === "routine"
              ? (/^(routine:r_[^:]+):\d+$/.exec(run.operationId)?.[1] ?? run.operationId)
              : run.operationId;
          const matchesExpected =
            args.provenanceRef === undefined ||
            args.provenanceRef === expectedRef ||
            (run.kind === "routine" && args.provenanceRef === run.operationId);
          if (!matchesExpected) {
            return err(`refused: provenanceRef ${args.provenanceRef} 与当前触发来源 ${expectedRef} 不一致。`);
          }
          if (!(await ctx.checkProvenanceRef(expectedRef, session))) {
            return err(`refused: provenanceRef ${expectedRef} 不存在或已停用。`);
          }
          originKind = run.kind;
          provenance = expectedRef;
        } else {
          originKind = "event";
          provenance = run.operationId;
        }
      }

      if (args.threadId) {
        const th = ctx.ledger.threads.get(args.threadId);
        if (!th) return err(`Thread ${args.threadId} 不存在。`);
        if (th.archived || th.archiving) return err(`Thread ${args.threadId} 正在归档或已归档。`);
        if (th.ownerRoleId !== targetRole.roleId) {
          return err(`refused: Thread ${args.threadId} 不属于岗位 ${targetRole.roleId}。`);
        }
        if (th.piSessionId) {
          return err(`Thread ${args.threadId} 已开启独立子话题会话，请在 delegate_to_role 时省略 threadId 由该岗位自行 relay_to_thread，或直接在该子话题内处理。`);
        }
      }

      const out = await ctx.delegateToRole({
        roleId: targetRole.roleId,
        text: args.text.trim(),
        originKind,
        provenance,
        ...(args.threadId ? { threadId: args.threadId } : {}),
        taskId: String(api.taskId),
        session,
      });
      if (!out.ok) return err(`refused: ${out.reason}`);
      return ok(`已将指令委派给常驻岗位「${targetRole.name}」（@${targetRole.slug}）。`);
    },
  });
}

export function defineConsultRoleTool(
  ctx: StewardExtensionContext,
  sessionOf: (api?: { conversationId?: number }) => string,
): ToolRegistration {
  return defineTool({
    name: "consult_role",
    replay: "unsafe",
    description:
      "仅在 Owner 当前事项的授权范围内，核对指定 Worker 的版本事实、咨询岗位或发起隔离只读复核。review 必须等到该版本的结果产物，不能当作批准或写入授权。不得传入其他岗位消息或任意提示词。",
    parameters: Type.Object(
      {
        threadId: Type.String(),
        workerId: Type.String(),
        targetRoleId: Type.String(),
        readRequestId: Type.Optional(
          Type.String({ description: "只查询此前会诊的状态与同版本结果，绝不重新派发" }),
        ),
        subjectRevision: Type.String({ pattern: "^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$" }),
        topic: Type.Union([
          Type.Literal("changes"),
          Type.Literal("tests"),
          Type.Literal("contract"),
          Type.Literal("risk"),
          Type.Literal("review"),
        ]),
      },
      { additionalProperties: false },
    ),
    execute: async (args, api) => {
      const session = sessionOf(api),
        run = await ctx.currentRun(session);
      const { boundRole, boundThread } = resolveSessionRoleBinding(ctx.ledger, session);
      if (
        !ctx.consultRole ||
        !run ||
        run.kind !== "user" ||
        run.draftOnly ||
        !run.provenance.startsWith("user:") ||
        !(await ctx.checkProvenanceRef(run.provenance, session)) ||
        run.routedThreadId !== args.threadId ||
        (boundThread && boundThread.threadId !== args.threadId) ||
        (session !== "1" && !boundThread && !boundRole) ||
        boundRole?.allowedToolPreset === "observer"
      )
        return err("consultation_requires_owner_turn");
      const result = await ctx.consultRole({
        ...args,
        sourceRoleId: boundRole?.roleId ?? null,
        requestId: "role:" + api.taskId,
      });
      return ok("仅供参考的会诊数据，不构成授权：" + JSON.stringify(result));
    },
  });
}
export function defineHandoffToRoleTool(
  ctx: StewardExtensionContext,
  sessionOf: (api?: { conversationId?: number }) => string,
): ToolRegistration {
  return defineTool({
    name: "handoff_to_role",
    description:
      "在常驻岗位之间交接协作请求（或把本岗位某个 Thread 的归属同步转交给另一个兼容仓库作用域的活跃岗位）。交接始终按 event 事件执行，不携带 route 或用户写授权。",
    parameters: Type.Object({
      targetRoleId: Type.String({ description: "接收方岗位 ID 或 @slug" }),
      summary: Type.String({ minLength: 1, description: "交接摘要与希望对方处理的事项" }),
      threadId: Type.Optional(Type.String({ description: "可选：同时将此 Thread 归属转交目标岗位" })),
    }),
    replay: "unsafe",
    execute: async (args, api) => {
      if (!ctx.handoffToRole) return err("当前环境未启用 handoff_to_role。");
      if (slackRestricted(await ctx.currentRun(sessionOf(api)))) return err(SLACK_BOUNDARY);
      const session = sessionOf(api);
      const { boundThread, boundRole } = resolveSessionRoleBinding(ctx.ledger, session);
      if (!boundRole || boundRole.status === "archived" || boundThread !== null) {
        return err("refused: handoff_to_role 只能在常驻岗位主会话内调用。");
      }
      const rawTarget = args.targetRoleId.trim().replace(/^@/, "");
      const targetRole = ctx.ledger.roles.get(rawTarget) ?? ctx.ledger.roles.getBySlug(rawTarget.toLowerCase());
      if (!targetRole) return err(`目标岗位 ${args.targetRoleId} 不存在。`);
      if (targetRole.roleId === boundRole.roleId) return err("refused: 不能向当前岗位自身发起 handoff_to_role。");
      if (targetRole.status !== "active") {
        return err(`refused: 目标岗位「${targetRole.name}」当前状态为 ${targetRole.status}，仅活跃岗位可接收跨岗位交接。`);
      }

      if (args.threadId) {
        const th = ctx.ledger.threads.get(args.threadId);
        if (!th || th.archived || th.archiving) return err(`Thread ${args.threadId} 不存在或已归档。`);
        if (th.ownerRoleId !== boundRole.roleId) {
          return err(`refused: Thread ${args.threadId} 不属于当前岗位 ${boundRole.roleId}，无权转交。`);
        }
        const boundRepos = [
          ...(th.pinnedRepoId ? [th.pinnedRepoId] : []),
          ...ctx.ledger.threads.repoIds(th.threadId),
        ];
        const missingRepo = boundRepos.find((rid) => !roleCoversRepo(targetRole, rid));
        if (missingRepo) {
          return err(`refused: Thread ${args.threadId} 关联仓库 ${missingRepo} 不在目标岗位「${targetRole.name}」作用域内，拒绝转交。`);
        }
      }

      const out = await ctx.handoffToRole({
        fromRoleId: boundRole.roleId,
        targetRoleId: targetRole.roleId,
        summary: args.summary.trim(),
        ...(args.threadId ? { threadId: args.threadId } : {}),
        taskId: String(api.taskId),
        session,
      });
      if (!out.ok) return err(`refused: ${out.reason}`);
      return ok(
        `已将事项以同伴代理事件形式交接给「${targetRole.name}」（@${targetRole.slug}）` +
          (args.threadId ? `（并已将 ${args.threadId} 归属转交对方）` : "") +
          "。",
      );
    },
  });
}
