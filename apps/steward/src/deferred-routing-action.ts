// ADR-0029 Stage 3: Deferred routing action schema & summary for `ask_user` candidate cards.
// Pure validation — strictly forbids target IDs (`threadId`, `workerId`, `newTitle`) or
// gate-bypass flags so the owner's candidate tap supplies the only target binding.

export const DEFERRED_ROUTING_ACTION_TTL_MS = 30 * 60_000;

export interface DeferredStartWorkerAction {
  kind: "start_worker";
  prompt: string;
  repoRef?: string;
  mode?: "write" | "readonly";
  agent?: string;
  account?: string;
  profile?: string;
  freshReview?: boolean;
  machineHint?: string;
  skillSlugs?: string[];
}

export interface DeferredSendToWorkerAction {
  kind: "send_to_worker";
  text: string;
  intent: "now" | "after" | "auto";
}

export type DeferredRoutingAction = DeferredStartWorkerAction | DeferredSendToWorkerAction;

const FORBIDDEN_KEYS = new Set([
  "threadId",
  "workerId",
  "newTitle",
  "basis",
  "provenance",
  "allowCooldownProbe",
  "exactRepoId",
  "requireOnlineNow",
  "expectedSkillVersions",
  "fromRoleSession",
  "inFlight",
]);

const START_WORKER_ALLOWED_KEYS = new Set([
  "kind",
  "prompt",
  "repoRef",
  "mode",
  "agent",
  "account",
  "profile",
  "freshReview",
  "machineHint",
  "skillSlugs",
]);

const SEND_TO_WORKER_ALLOWED_KEYS = new Set(["kind", "text", "intent"]);

export function parseDeferredRoutingAction(
  raw: unknown,
): { ok: true; action: DeferredRoutingAction } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "deferredAction 必须是对象。" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return { ok: false, reason: `deferredAction 不允许包含目标或越权字段：${key}。` };
    }
  }
  if (obj.kind === "start_worker") {
    for (const key of Object.keys(obj)) {
      if (!START_WORKER_ALLOWED_KEYS.has(key)) {
        return { ok: false, reason: `deferredAction.start_worker 包含不支持的字段：${key}。` };
      }
    }
    if (typeof obj.prompt !== "string" || obj.prompt.trim().length === 0 || obj.prompt.length > 8_000) {
      return { ok: false, reason: "deferredAction.start_worker.prompt 必须为 1–8000 字非空字符串。" };
    }
    if (obj.repoRef !== undefined && (typeof obj.repoRef !== "string" || obj.repoRef.trim().length === 0 || obj.repoRef.length > 256)) {
      return { ok: false, reason: "deferredAction.start_worker.repoRef 格式无效。" };
    }
    if (obj.mode !== undefined && obj.mode !== "write" && obj.mode !== "readonly") {
      return { ok: false, reason: "deferredAction.start_worker.mode 必须为 write 或 readonly。" };
    }
    if (obj.agent !== undefined && (typeof obj.agent !== "string" || obj.agent.trim().length === 0 || obj.agent.length > 64)) {
      return { ok: false, reason: "deferredAction.start_worker.agent 格式无效。" };
    }
    if (obj.account !== undefined && (typeof obj.account !== "string" || obj.account.trim().length === 0 || obj.account.length > 64)) {
      return { ok: false, reason: "deferredAction.start_worker.account 格式无效。" };
    }
    if (obj.profile !== undefined && (typeof obj.profile !== "string" || obj.profile.trim().length === 0 || obj.profile.length > 64)) {
      return { ok: false, reason: "deferredAction.start_worker.profile 格式无效。" };
    }
    if (obj.freshReview !== undefined && typeof obj.freshReview !== "boolean") {
      return { ok: false, reason: "deferredAction.start_worker.freshReview 必须为布尔值。" };
    }
    if (obj.machineHint !== undefined && (typeof obj.machineHint !== "string" || obj.machineHint.trim().length === 0 || obj.machineHint.length > 128)) {
      return { ok: false, reason: "deferredAction.start_worker.machineHint 格式无效。" };
    }
    let skillSlugs: string[] | undefined;
    if (obj.skillSlugs !== undefined) {
      if (
        !Array.isArray(obj.skillSlugs) ||
        obj.skillSlugs.length > 3 ||
        obj.skillSlugs.some((s) => typeof s !== "string" || s.trim().length === 0 || s.length > 64)
      ) {
        return { ok: false, reason: "deferredAction.start_worker.skillSlugs 最多 3 个非空字符串。" };
      }
      skillSlugs = obj.skillSlugs.map((s) => s.trim());
    }
    return {
      ok: true,
      action: {
        kind: "start_worker",
        prompt: obj.prompt.trim(),
        ...(obj.repoRef !== undefined ? { repoRef: obj.repoRef.trim() } : {}),
        ...(obj.mode !== undefined ? { mode: obj.mode } : {}),
        ...(obj.agent !== undefined ? { agent: obj.agent.trim() } : {}),
        ...(obj.account !== undefined ? { account: obj.account.trim() } : {}),
        ...(obj.profile !== undefined ? { profile: obj.profile.trim() } : {}),
        ...(obj.freshReview !== undefined ? { freshReview: obj.freshReview } : {}),
        ...(obj.machineHint !== undefined ? { machineHint: obj.machineHint.trim() } : {}),
        ...(skillSlugs !== undefined ? { skillSlugs } : {}),
      },
    };
  }
  if (obj.kind === "send_to_worker") {
    for (const key of Object.keys(obj)) {
      if (!SEND_TO_WORKER_ALLOWED_KEYS.has(key)) {
        return { ok: false, reason: `deferredAction.send_to_worker 包含不支持的字段：${key}。` };
      }
    }
    if (typeof obj.text !== "string" || obj.text.trim().length === 0 || obj.text.length > 8_000) {
      return { ok: false, reason: "deferredAction.send_to_worker.text 必须为 1–8000 字非空字符串。" };
    }
    if (obj.intent !== "now" && obj.intent !== "after" && obj.intent !== "auto") {
      return { ok: false, reason: "deferredAction.send_to_worker.intent 必须为 now / after / auto。" };
    }
    return {
      ok: true,
      action: {
        kind: "send_to_worker",
        text: obj.text.trim(),
        intent: obj.intent,
      },
    };
  }
  return { ok: false, reason: "deferredAction.kind 仅支持 start_worker 或 send_to_worker。" };
}

export function summarizeDeferredRoutingAction(action: DeferredRoutingAction): string {
  const oneLine = (text: string, max: number) => {
    const clean = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
    return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
  };
  if (action.kind === "start_worker") {
    const modeLabel = action.mode === "readonly" ? "只读" : "写模式";
    const repoPart = action.repoRef ? ` · 仓库 ${oneLine(action.repoRef, 32)}` : "";
    return `选定后将在该事项直接派发（${modeLabel}${repoPart}）：${oneLine(action.prompt, 80)}`;
  }
  const intentLabel = action.intent === "now" ? "立即转向" : action.intent === "after" ? "完成后追加" : "自动追加";
  return `选定后将向运行中 worker 发送指令（${intentLabel}）：${oneLine(action.text, 80)}`;
}
