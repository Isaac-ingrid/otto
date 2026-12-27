import { acceptsAgentModel, agentModelCatalogFor } from "@isaac2ingrid/protocol";
import type { MachineRow } from "./ledger.ts";

type Machine = Pick<MachineRow, "deviceId" | "name" | "modelCatalogs">;
type DefaultLookup = (deviceId: string, agent: string) => string | null;
type Source = "agent-default" | "task-default" | "override";

export function validTaskModel(machine: Machine, agent: string, lookup?: DefaultLookup): string | null {
  const model = lookup?.(machine.deviceId, agent);
  return model && acceptsAgentModel(agentModelCatalogFor(machine.modelCatalogs, agent), model) ? model : null;
}

/** Revalidate saved targets at launch. Only preferences can fall back to the agent default. */
export function resolveLaunchModelForTarget(
  machine: Machine,
  target: { agent: string; model?: string | null; modelSource?: Source; legId?: string; memberId?: string },
  lookup?: DefaultLookup,
): { ok: true; model: string | null; modelSource: Source } | { ok: false; reason: string } {
  if (target.model) {
    const modelSource = target.modelSource ?? "override";
    if (acceptsAgentModel(agentModelCatalogFor(machine.modelCatalogs, target.agent), target.model)) {
      return { ok: true, model: target.model, modelSource };
    }
    if (modelSource === "override") {
      const label = target.legId ? `分片「${target.legId}」` : target.memberId ? `成员「${target.memberId}」` : "盲审";
      return { ok: false, reason: `${label}目标机器「${machine.name}」/ ${target.agent} 不支持画像指定模型 ${target.model}，拒绝静默降级。` };
    }
  }
  const model = target.model ? null : validTaskModel(machine, target.agent, lookup);
  return { ok: true, model, modelSource: model ? "task-default" : "agent-default" };
}
