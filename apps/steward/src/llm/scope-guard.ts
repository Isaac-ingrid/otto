// ADR-0023 (§4.1 & §5.3): Per-session guard state partitioning, Home -> Thread `relay_to_thread`
// tool, and deterministic two-way write-scope enforcement in `beforeTool`.
import { slackRestricted, SLACK_BOUNDARY } from "./role-guard.ts";
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ThreadRow } from "../ledger.ts";
import type { StewardExtensionContext } from "./extension.ts";
import { resolveSessionRoleBinding } from "./role-brief.ts";

export interface SessionGuardState {
  guardOperationId?: string;
  explicitFindThreadId?: string;
  guardProvenance?: string;
  dispatchedTarget?: string;
  searchedOperationId?: string;
  consultedOperationId?: string;
  actionAttemptedOperationId?: string;
  prWatchAttemptedOperationId?: string;
  prAlternativeAttemptedOperationId?: string;
}

export function createSessionGuardStore() {
  const guardStates = new Map<string, SessionGuardState>();

  const getGuardState = (session: string): SessionGuardState => {
    let state = guardStates.get(session);
    if (!state) {
      state = {};
      guardStates.set(session, state);
    }
    return state;
  };

  const syncRunScope = (session: string, run: { operationId?: string; provenance: string } | null): SessionGuardState => {
    const state = getGuardState(session);
    const nextOpId = run?.operationId ?? "__none__";
    if (run && (nextOpId !== state.guardOperationId || run.provenance !== state.guardProvenance)) {
      state.guardOperationId = nextOpId;
      state.guardProvenance = run.provenance;
      state.dispatchedTarget = undefined;
      state.explicitFindThreadId = undefined;
      state.searchedOperationId = undefined;
      state.consultedOperationId = undefined;
      state.actionAttemptedOperationId = undefined;
      state.prWatchAttemptedOperationId = undefined;
      state.prAlternativeAttemptedOperationId = undefined;
    }
    return state;
  };

  return { getGuardState, syncRunScope };
}

const ok = (text: string) => ({ output: [{ type: "text" as const, text }] });
const err = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });

export function defineRelayToThreadTool(
  ctx: StewardExtensionContext,
  sessionOf: (api?: { conversationId?: number }) => string,
): ToolRegistration {
  return defineTool({
    name: "relay_to_thread",
    description:
      "把明确指令转交给已开启独立会话的子话题（Thread）执行（Home 可转交未归属于岗位的子话题，常驻岗位可转交其名下已开独立会话的子话题）。",
    parameters: Type.Object({
      threadId: Type.String({ description: "目标子话题 ID（如 t_01J…）" }),
      text: Type.String({ minLength: 1, description: "转交给该子话题会话执行的自包含指令" }),
      provenanceRef: Type.Optional(Type.String({ description: "例行/事件运行必填：routine:<id> 或 followup:<id>" })),
      basis: Type.Union([
        Type.Literal("user_explicit"),
        Type.Literal("user_reply_to"),
        Type.Literal("routine"),
        Type.Literal("followup"),
        Type.Literal("route"),
      ]),
    }),
    replay: "unsafe",
    execute: async (args, api) => {
      if (!ctx.relayToThread) return err("当前环境未启用 relay_to_thread。");
      const session = sessionOf(api);
      const { boundThread, boundRole } = resolveSessionRoleBinding(ctx.ledger, session);
      if (session !== "1" && (boundThread !== null || !boundRole || boundRole.status === "archived")) {
        return err("refused: relay_to_thread 只能在 Home 主对话或所属常驻岗位主会话中调用，子话题会话内不可跨话题转发。");
      }
      const run = await ctx.currentRun(session);
      if (slackRestricted(run)) return err(SLACK_BOUNDARY);
      if (!run) return err("refused: 无法确定当前运行上下文（fail-closed），禁止转发。");
      const isDirectUserTurn = run.kind === "user" || (run.kind === "verify" && run.provenance.startsWith("user:"));
      let originKind: "user" | "event" | "routine" | "followup";
      let provenance = run.provenance;
      if (isDirectUserTurn) {
        if (!run.provenance.startsWith("user:") || !(await ctx.checkProvenanceRef(run.provenance, session))) {
          return err("refused: 当前用户回合来源未通过校验（fail-closed），禁止转发。");
        }
        originKind = "user";
      } else {
        if (args.provenanceRef?.startsWith("user:") || args.provenanceRef?.startsWith("route:")) {
          return err("refused: 事件/例行任务触发的转交不能把历史用户消息提升为用户授权回合或篡改 route 授权；如需代用户执行写操作，请改用 ask_user 请用户确认。");
        }
        if (run.kind === "routine" || run.kind === "followup") {
          const expectedRef = run.kind === "routine"
            ? (/^(routine:r_[^:]+):\d+$/.exec(run.operationId)?.[1] ?? run.operationId)
            : run.operationId;
          const matchesExpected = args.provenanceRef === undefined
            || args.provenanceRef === expectedRef
            || (run.kind === "routine" && args.provenanceRef === run.operationId);
          if (!matchesExpected) {
            return err(`refused: provenanceRef ${args.provenanceRef} 与当前触发来源 ${expectedRef} 不一致，禁止改用其他日程或任务授权。`);
          }
          if (!(await ctx.checkProvenanceRef(expectedRef, session))) {
            return err(`refused: provenanceRef ${expectedRef} 不存在或已暂停/撤销，禁止转发。`);
          }
          originKind = run.kind;
          provenance = expectedRef;
        } else if (run.provenance.startsWith("route:")) {
          if (!(await ctx.checkProvenanceRef(run.provenance, session))) {
            return err(`refused: 当前 route 授权 ${run.provenance} 已失效，禁止转发。`);
          }
          originKind = "event";
          provenance = run.provenance;
        } else {
          originKind = "event";
          provenance = run.operationId;
        }
      }
      const target = ctx.ledger.threads.get(args.threadId);
      if (!target) return err(`Thread ${args.threadId} 不存在。`);
      if (target.archived || target.archiving) return err(`Thread ${args.threadId} 正在归档或已归档，请先取消归档。`);
      const ownerRole = target.ownerRoleId ? ctx.ledger.roles.get(target.ownerRoleId) : null;
      const activeOwnerRoleId = ownerRole && ownerRole.status !== "archived" ? ownerRole.roleId : null;
      if (boundRole && activeOwnerRoleId !== boundRole.roleId) {
        return err(`refused: Thread ${args.threadId} 不属于当前常驻岗位 ${boundRole.roleId}，无权向其转交。`);
      }
      if (!target.piSessionId) {
        if (session === "1" && activeOwnerRoleId !== null) {
          return err(`refused: Thread ${args.threadId} 归属常驻岗位 ${activeOwnerRoleId} 且无独立子话题会话，请改用 delegate_to_role(roleId="${activeOwnerRoleId}", threadId="${target.threadId}", text="...")。`);
        }
        return err(`Thread ${args.threadId} 尚未开启独立子话题会话，无需 relay_to_thread，请在当前会话直接调用派发/干预工具。`);
      }
      const out = await ctx.relayToThread({
        threadId: target.threadId,
        text: args.text.trim(),
        originKind,
        provenance,
        ...(provenance.startsWith("route:") && run.routeRepoId ? { routeRepoId: run.routeRepoId } : {}),
        taskId: String(api.taskId),
        session,
      });
      if (!out.ok) return err(`refused: ${out.reason}`);
      return ok(`已将指令转交给子话题「${target.title}」（${target.threadId}）的独立会话处理，进展会记录在该子话题中。`);
    },
  });
}

const THREAD_SCOPED_WRITE_TOOLS = new Set([
  "start_worker", "spawn_committee", "dispatch_plan",
  "update_thread", "archive_thread",
  "send_to_worker", "interrupt_worker", "handoff_worker", "answer_worker",
  "set_followup", "create_routine", "suggest_routine", "cancel_schedule", "pause_schedule",
  "create_pr_watch", "cancel_pr_watch",
  "notify_user", "ask_user",
  "project_attach_thread", "thread_dep_add",
]);

const THREAD_AUTO_FILL_TOOLS = new Set([
  "start_worker", "spawn_committee", "dispatch_plan",
  "update_thread", "archive_thread",
  "set_followup", "create_routine", "suggest_routine",
  "create_pr_watch",
  "project_attach_thread", "thread_dep_add",
]);

const HOME_BLOCKED_ON_ACTIVE_THREAD_SESSION = new Set([
  "start_worker", "spawn_committee", "dispatch_plan",
  "update_thread", "archive_thread",
  "send_to_worker", "interrupt_worker", "handoff_worker", "answer_worker",
  "set_followup", "create_routine", "suggest_routine", "cancel_schedule", "pause_schedule",
  "create_pr_watch", "cancel_pr_watch",
  "project_attach_thread", "thread_dep_add",
]);

function resolveToolTargetThreadId(
  ctx: StewardExtensionContext,
  toolName: string,
  toolArgs: Record<string, unknown>,
): string | null {
  if (
    toolName === "start_worker" || toolName === "spawn_committee" || toolName === "dispatch_plan" ||
    toolName === "update_thread" || toolName === "archive_thread" ||
    toolName === "set_followup" || toolName === "create_routine" || toolName === "suggest_routine" ||
    toolName === "create_pr_watch" || toolName === "project_attach_thread" || toolName === "thread_dep_add"
  ) {
    return typeof toolArgs.threadId === "string" && toolArgs.threadId.length > 0 ? toolArgs.threadId : null;
  }
  if (
    toolName === "send_to_worker" ||
    toolName === "interrupt_worker" ||
    toolName === "handoff_worker" ||
    toolName === "answer_worker"
  ) {
    return typeof toolArgs.workerId === "string" ? (ctx.ledger.workers.get(toolArgs.workerId)?.threadId ?? null) : null;
  }
  if (toolName === "cancel_pr_watch") {
    return typeof toolArgs.watchId === "string" ? (ctx.prWatches.list().find((w) => w.id === toolArgs.watchId)?.threadId ?? null) : null;
  }
  if (toolName === "cancel_schedule" || toolName === "pause_schedule") {
    if (typeof toolArgs.scheduleId !== "string") return null;
    return ctx.ledger.routines.get(toolArgs.scheduleId)?.threadId ?? ctx.ledger.followups.get(toolArgs.scheduleId)?.threadId ?? null;
  }
  if (toolName === "notify_user" || toolName === "ask_user") {
    const qid = typeof toolArgs.questionId === "string" && toolArgs.questionId.length > 0 ? toolArgs.questionId : null;
    const explicitTid = typeof toolArgs.threadId === "string" && toolArgs.threadId.length > 0 ? toolArgs.threadId : null;
    if (qid !== null) {
      const qThreadId = ctx.ledger.questions.get(qid)?.threadId ?? null;
      if (explicitTid !== null && qThreadId !== null && explicitTid !== qThreadId) {
        return `__mismatch__:${explicitTid}:${qThreadId}`;
      }
      return qThreadId ?? explicitTid;
    }
    return explicitTid;
  }
  return null;
}

export async function enforceThreadSessionScope(
  ctx: StewardExtensionContext,
  session: string,
  callName: string,
  rawArgs: Record<string, unknown>,
): Promise<{
  block?: string;
  args: Record<string, unknown>;
  mutatedArgs: boolean;
  boundThread: ThreadRow | null;
}> {
  let args: Record<string, unknown> = rawArgs;
  let mutatedArgs = false;
  const { boundThread, boundRole } = resolveSessionRoleBinding(ctx.ledger, session);

  if (boundThread !== null && (boundThread.archived || boundThread.archiving) && (THREAD_SCOPED_WRITE_TOOLS.has(callName) || callName === "relay_to_thread")) {
    return {
      block: `作用域限制：子话题「${boundThread.title}」（${boundThread.threadId}）正在归档或已归档，禁止继续写入（${callName}）；请只返回本次结果摘要。`,
      args,
      mutatedArgs,
      boundThread,
    };
  }

  if (boundThread !== null) {
    if (callName === "relay_to_thread") {
      return {
        block: `作用域限制：当前已在子话题「${boundThread.title}」（${boundThread.threadId}）独立会话内，禁止调用 relay_to_thread 跨话题转发。如需跨话题操作，请提示用户回到主对话或切换到目标子话题。`,
        args,
        mutatedArgs,
        boundThread,
      };
    }
    if (callName === "project_create") {
      return {
        block: `作用域限制：当前已在子话题「${boundThread.title}」（${boundThread.threadId}）独立会话内，禁止调用 project_create 新建项目；请提示用户回到主对话或常驻岗位主会话。`,
        args,
        mutatedArgs,
        boundThread,
      };
    }
    if (
      callName === "start_worker" ||
      callName === "spawn_committee" ||
      callName === "dispatch_plan" ||
      callName === "project_attach_thread"
    ) {
      if (typeof args.newTitle === "string" && args.newTitle.trim().length > 0) {
        return {
          block: `作用域限制：当前会话绑定在子话题「${boundThread.title}」（${boundThread.threadId}），禁止在此用 newTitle 新建其他事项。若是本子话题的任务，请省略 newTitle 直接派发到 ${boundThread.threadId}；若要开启新事项，请提示用户回主对话或新建子话题。`,
          args,
          mutatedArgs,
          boundThread,
        };
      }
    }
    if (THREAD_AUTO_FILL_TOOLS.has(callName) && !args.threadId) {
      args = { ...args, threadId: boundThread.threadId };
      mutatedArgs = true;
    }
    if (callName === "notify_user" || callName === "ask_user") {
      if (callName === "ask_user" && Array.isArray(args.candidates) && args.candidates.length > 0) {
        return {
          block: `作用域限制：当前会话已绑定子话题「${boundThread.title}」（${boundThread.threadId}），无需也不允许发起 candidates 跨事项路由提问。`,
          args,
          mutatedArgs,
          boundThread,
        };
      }
      if (!args.threadId && !args.questionId) {
        args = { ...args, threadId: boundThread.threadId };
        mutatedArgs = true;
      }
    }
    if (callName === "cancel_schedule" || callName === "pause_schedule") {
      const scheduleId = typeof args.scheduleId === "string" ? args.scheduleId : "";
      const existingSchedule = scheduleId
        ? (ctx.ledger.routines.get(scheduleId) ?? ctx.ledger.followups.get(scheduleId))
        : null;
      if (existingSchedule && existingSchedule.threadId !== boundThread.threadId) {
        return {
          block: `作用域限制：当前会话绑定在子话题「${boundThread.title}」（${boundThread.threadId}），禁止修改全局或其他事项的日程（${scheduleId}）。`,
          args,
          mutatedArgs,
          boundThread,
        };
      }
    }
    if (THREAD_SCOPED_WRITE_TOOLS.has(callName)) {
      const targetThreadId = resolveToolTargetThreadId(ctx, callName, args);
      if (targetThreadId?.startsWith("__mismatch__:")) {
        return {
          block: `参数冲突：questionId 所属事项与传入的 threadId 不一致，禁止跨事项修改问题（${callName}）。`,
          args,
          mutatedArgs,
          boundThread,
        };
      }
      if (targetThreadId !== null && targetThreadId !== boundThread.threadId) {
        return {
          block: `作用域限制：当前会话绑定在子话题「${boundThread.title}」（${boundThread.threadId}），禁止对其他事项（${targetThreadId}）执行写操作（${callName}）。只允许读取其他事项状态，写操作请引导用户切换到对应子话题或回到主对话。`,
          args,
          mutatedArgs,
          boundThread,
        };
      }
    }
  } else if (HOME_BLOCKED_ON_ACTIVE_THREAD_SESSION.has(callName) || callName === "notify_user" || callName === "ask_user") {
    const targetThreadId = resolveToolTargetThreadId(ctx, callName, args);
    if (targetThreadId?.startsWith("__mismatch__:")) {
      return {
        block: `参数冲突：questionId 所属事项与传入的 threadId 不一致，禁止跨事项修改问题（${callName}）。`,
        args,
        mutatedArgs,
        boundThread,
      };
    }
    if (targetThreadId !== null) {
      const targetThread = ctx.ledger.threads.get(targetThreadId);
      if (targetThread && targetThread.archiving && !(callName === "archive_thread" && args.archived === false)) {
        return {
          block: `作用域保护：子话题「${targetThread.title}」（${targetThread.threadId}）正在归档清理中，禁止对其执行写操作或派发新任务（${callName}）。请等待归档完成或先取消归档。`,
          args,
          mutatedArgs,
          boundThread,
        };
      }
      const ownerRole = targetThread?.ownerRoleId ? ctx.ledger.roles.get(targetThread.ownerRoleId) : null;
      const activeOwnerRoleId = ownerRole && ownerRole.status !== "archived" ? ownerRole.roleId : null;
      if (boundRole !== null) {
        // Inside a Role main session: single-writer ownership enforces Role === Thread.ownerRoleId
        if (targetThread && activeOwnerRoleId !== boundRole.roleId) {
          return {
            block: `作用域限制：Thread「${targetThread.title}」（${targetThread.threadId}）不属于当前岗位 ${boundRole.roleId}，禁止直接写入（${callName}）。`,
            args,
            mutatedArgs,
            boundThread,
          };
        }
        if (targetThread && targetThread.piSessionId && !targetThread.archived && !targetThread.archiving) {
          const isNotificationTool = callName === "notify_user" || callName === "ask_user";
          const run = isNotificationTool ? await ctx.currentRun(session) : null;
          if (!isNotificationTool || run?.kind !== "event") {
            return {
              block: `作用域保护：岗位名下的子话题「${targetThread.title}」（${targetThread.threadId}）已开启独立对话会话，请改用 relay_to_thread(threadId="${targetThread.threadId}", text="...") 转交给它执行。`,
              args,
              mutatedArgs,
              boundThread,
            };
          }
        }
      } else {
        // Home session ("1"): block writes to active sub-sessions OR non-archived Role-owned Threads.
        if (targetThread && !targetThread.archived && !targetThread.archiving) {
          const isNotificationTool = callName === "notify_user" || callName === "ask_user";
          const run = isNotificationTool ? await ctx.currentRun("1") : null;
          if (activeOwnerRoleId && (!isNotificationTool || run?.kind !== "event")) {
            return {
              block: targetThread.piSessionId
                ? `作用域保护：Thread「${targetThread.title}」（${targetThread.threadId}）归属常驻岗位「${ownerRole!.name}」（${activeOwnerRoleId}）并已开独立子话题会话，主对话不能直接调用 ${callName} 越级改写。请改用 relay_to_thread(threadId="${targetThread.threadId}", text="...") 转交给该子话题会话执行。`
                : `作用域保护：Thread「${targetThread.title}」（${targetThread.threadId}）归属常驻岗位「${ownerRole!.name}」（${activeOwnerRoleId}），主对话不能直接调用 ${callName} 越级改写。请改用 delegate_to_role(roleId="${activeOwnerRoleId}", threadId="${targetThread.threadId}", text="...") 委派该岗位处理。`,
              args,
              mutatedArgs,
              boundThread,
            };
          }
          if (targetThread.piSessionId && (!isNotificationTool || run?.kind !== "event")) {
            return {
              block: `作用域保护：子话题「${targetThread.title}」（${targetThread.threadId}）已拥有独立对话会话，主对话不能直接对它调用 ${callName}。若用户明确指示推进或干预该子话题，请改用 relay_to_thread(threadId="${targetThread.threadId}", text="...") 把指令转交给该子话题会话执行。`,
              args,
              mutatedArgs,
              boundThread,
            };
          }
        }
      }
    } else if (boundRole !== null && (callName === "cancel_schedule" || callName === "pause_schedule")) {
      const sid = typeof args.scheduleId === "string" ? args.scheduleId : "";
      const routine = sid ? ctx.ledger.routines.get(sid) : null;
      if (routine && routine.roleId !== boundRole.roleId) {
        return {
          block: `作用域限制：日程 ${sid} 不属于当前常驻岗位 ${boundRole.roleId}，禁止暂停或取消。`,
          args,
          mutatedArgs,
          boundThread,
        };
      }
    }
  }

  return { args, mutatedArgs, boundThread };
}
