// ADR-0030 Decisions 2–3: Extracted `handoff_worker` Steward LLM tool definition
// (Tier B autonomous rescue & Tier C owner-requested warm handoff).
import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { computeCoolingLineageAgents } from "../in-place-handoff-targets.ts";
import { MAX_AUTO_HOPS, type Ledger } from "../ledger.ts";
import type { InPlaceHandoffInput, InPlaceHandoffOutcome } from "../cold-handoff.ts";

export interface HandoffToolContext {
  ledger: Ledger;
  agentModelDefault?: (deviceId: string, agent: string) => string | null;
  currentRun(session?: string): Promise<{
    operationId: string;
    kind: string;
    provenance: string;
    routedThreadId: string | null;
    autoHops?: number;
  } | null>;
  checkProvenanceRef(ref: string, session?: string): Promise<boolean>;
  handoffWorker?(input: InPlaceHandoffInput, session?: string): Promise<InPlaceHandoffOutcome>;
}

const ok = (text: string) => ({ output: [{ type: "text" as const, text }] });
const err = (text: string) => ({ output: [{ type: "text" as const, text }], isError: true });

export function createHandoffWorkerTool(
  ctx: HandoffToolContext,
  sessionOf: (api?: { conversationId?: number }) => string,
): ToolRegistration {
  return defineTool({
    name: "handoff_worker",
    description:
      "在同机同一工作区内将 worker 原地切换至另一角色画像（targetProfileId）或另一引擎/账号槽位（targetAgent / targetAccount），" +
      "保留本地分支与未提交改动并由连接器零 RTT 注入本机 L1 检查点。targetProfileId 与 targetAgent 互斥。" +
      "B 档（自主救援）：当 worker 为 idle、限流挂起（error:rate_limited）或卡死（broken + error:stall）时可直接调用；" +
      "C 档（温切换，warm=true）：仅当当前回合为 Owner 明确要求切换运行中任务的 user 回合（provenance=user:<msgId>）时允许。",
    parameters: Type.Object({
      workerId: Type.String({ description: "源 workerId（如 w_01J…）" }),
      targetProfileId: Type.Optional(
        Type.String({ description: "目标角色画像 ID（与 targetAgent 互斥；强制钉在源机器，写任务拒绝只读角色）" }),
      ),
      targetAgent: Type.Optional(
        Type.String({ description: "目标引擎名（如 claude-code / codex / pi；与 targetProfileId 互斥；省略则同引擎换槽）" }),
      ),
      targetAccount: Type.Optional(Type.String({ description: "目标账号槽位（可省，默认 auto）" })),
      targetModel: Type.Optional(Type.String({ description: "可选目标模型；跨引擎时不继承原模型，省略则跟随目标引擎默认" })),
      instruction: Type.Optional(Type.String({ maxLength: 500, description: "可选一行补充交接指令（≤500 字）" })),
      warm: Type.Optional(
        Type.Boolean({ description: "中途温切换运行中 worker 必填 true（仅 Owner 当轮 user 消息明示要求时允许）" }),
      ),
      reason: Type.Optional(Type.String({ maxLength: 200, description: "本次原地接力的简短原因（记录于时间线）" })),
    }),
    replay: "unsafe",
    execute: async (args, api) => {
      if (!ctx.handoffWorker) return err("当前环境未启用 handoff_worker。");
      const session = sessionOf(api);
      const run = await ctx.currentRun(session);
      if (!run) return err("refused: 无法确定当前运行上下文（fail-closed），禁止执行原地接力。");

      const source = ctx.ledger.workers.get(args.workerId);
      if (!source) return err(`refused: worker ${args.workerId} 不存在（worker_not_found）。`);

      const wantsWarm = args.warm === true || source.state === "running";
      const isDirectUserTurn =
        run.kind === "user" &&
        run.provenance.startsWith("user:") &&
        !run.provenance.startsWith("route:");

      // ADR-0030 Decision 2 (Tier C): warm handoff strictly requires a live user run with verified
      // owner-message provenance (`user:<msgId>`). Event/routine/followup/watchdog runs are NEVER accepted.
      if (wantsWarm) {
        if (args.warm !== true) {
          return err(
            "refused: worker 正在运行中（worker_not_handoffable），如需中途温切换必须显式传入 warm=true 且仅限 Owner 当轮明示要求。",
          );
        }
        if (!isDirectUserTurn || !(await ctx.checkProvenanceRef(run.provenance, session))) {
          return err(
            "refused: Tier C 温切换（warm=true）仅允许在 Owner 明确要求的 user 回合（provenance=user:<msgId>）执行；非用户回合请改用 ask_user 请 Owner 确认。",
          );
        }
      }

      // Autonomous Tier B guardrails when invoked outside a direct owner turn.
      // NOTE: 24h cross-engine budget (including `fallbackProfiles` walk) is ALSO enforced
      // atomically inside `executeInPlaceHandoff` `ledger.tx()`, so fallback chains can never bypass it.
      const isAuto = !isDirectUserTurn;
      let excludeAgents: ReadonlySet<string> | undefined;
      if (isAuto) {
        const policy = ctx.ledger.autoHandoffPolicy.get();
        if (!policy.enabled) {
          return err("refused: autoHandoff.enabled 为 false，已停用自动接力，请改用 ask_user 由 Owner 手动切换。");
        }
        const thread = ctx.ledger.threads.get(source.threadId);
        if (thread && (thread.autoHops ?? 0) >= MAX_AUTO_HOPS) {
          return err(
            `refused: 当前 Thread 已达自主循环熔断上限（autoHops=${thread.autoHops}/${MAX_AUTO_HOPS}），停止自动接力，请用 ask_user 告知 Owner。`,
          );
        }
        const machine = ctx.ledger.machines.get(source.deviceId);
        if (machine) {
          const coolingLineage = computeCoolingLineageAgents(ctx.ledger, machine, source, {
            includeSourceAgent: false,
            agentModelDefault: ctx.agentModelDefault,
          });
          if (coolingLineage.size > 0) {
            excludeAgents = coolingLineage;
          }
        }
      }

      const outcome = await ctx.handoffWorker(
        {
          workerId: args.workerId,
          ...(args.targetProfileId !== undefined ? { targetProfileId: args.targetProfileId } : {}),
          ...(args.targetAgent !== undefined ? { targetAgent: args.targetAgent } : {}),
          ...(args.targetAccount !== undefined ? { targetAccount: args.targetAccount } : {}),
          ...(args.targetModel !== undefined ? { targetModel: args.targetModel } : {}),
          ...(args.instruction !== undefined ? { instruction: args.instruction } : {}),
          ...(args.warm === true ? { warm: true } : {}),
          ...(excludeAgents ? { excludeAgents } : {}),
          tier: wantsWarm ? "C" : isAuto ? "B" : "manual",
          auto: isAuto,
          ...(args.reason ? { reasonText: args.reason } : {}),
          provenance: run.provenance,
          cmdId: `tool:${api.taskId}`,
        },
        session,
      );
      if (outcome.kind === "refused") {
        return err(`refused (${outcome.code}): ${outcome.reason}`);
      }
      return ok(
        `已完成原地接力（${outcome.handoffReason} / ${outcome.handoffCase}）：原会话 ${outcome.supersededWorkerId}（${outcome.fromAgent}@${outcome.fromAccount}）已替代，` +
          `新会话 ${outcome.workerId}（${outcome.agent}@${outcome.toAccount}${outcome.targetProfileId ? ` · ${outcome.targetProfileId}` : ""}）将在机器「${outcome.machineName}」同一工作区接续运行。`,
      );
    },
  });
}
