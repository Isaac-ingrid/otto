// Pure machine & engine selection helpers extracted from dispatch.ts.
// Keeps ADR-0001 decision 6, ADR-0021 drain avoidance, ADR-0031 pressure ranking,
// and explicit engine-vs-profile conflict guards in one small, directly testable module.
import type { Pressure } from "@isaac2ingrid/protocol";

export function pressureRank(value?: string): number {
  return value === "critical" ? 2 : value === "high" ? 1 : 0;
}

export interface MachineCandidate {
  eligible?: boolean;
  deviceId: string;
  name: string;
  online: boolean;
  /** ADR-0021: machine is online but draining for maintenance/upgrade. */
  pressure?: Pressure;
  draining?: boolean;
  /** maxWorkers minus running workers. */
  freeSlots: number;
}

export type MachineChoice =
  | { kind: "machine"; deviceId: string; queued: boolean }
  | { kind: "draining"; deviceId: string }
  | { kind: "ask_offline"; deviceId: string }
  | { kind: "ask_which"; candidates: MachineCandidate[] }
  | { kind: "no_match" };

/**
 * ADR-0001 decision 6 + ADR-0021 decision 1: among machines that have the repo, prefer the
 * user-named machine > the Thread's last machine > online (non-draining) > most free worker slots.
 * While a machine drains, new work avoids it and picks another healthy machine if available;
 * otherwise returns `draining` so the command queues with `held = 1` and a quiet notice.
 */
export function chooseMachine(input: {
  candidates: MachineCandidate[];
  machineHint: string | null;
  lastMachine: string | null;
  continuation: boolean;
}): MachineChoice {
  const { machineHint, lastMachine, continuation } = input;
  const candidates = [...new Map(input.candidates.map((c) => [c.deviceId, c])).values()];
  const selected = (c: MachineCandidate): MachineChoice =>
    !c.online
      ? { kind: "ask_offline", deviceId: c.deviceId }
      : c.draining
        ? { kind: "draining", deviceId: c.deviceId }
        : { kind: "machine", deviceId: c.deviceId, queued: false };
  if (candidates.length === 0) return { kind: "no_match" };

  if (machineHint) {
    const byId = candidates.find((c) => c.deviceId === machineHint);
    if (byId) return selected(byId);
    const named = candidates.filter((c) => c.name === machineHint);
    if (named.length === 0) return { kind: "no_match" };
    // One repo row per machine: a name hit can list the same machine twice (multi-repo
    // rows), which is one machine — dedupe on deviceId before treating it as a tie.
    const namedDevices = [...new Set(named.map((c) => c.deviceId))];
    if (namedDevices.length > 1) return { kind: "ask_which", candidates: named };
    return selected(named[0]!);
  }

  let rememberedDraining: MachineCandidate | undefined;
  if (continuation && lastMachine) {
    const remembered = candidates.find((c) => c.deviceId === lastMachine);
    if (remembered) {
      if (!remembered.online) return { kind: "ask_offline", deviceId: remembered.deviceId };
      if (!remembered.draining) return { kind: "machine", deviceId: remembered.deviceId, queued: false };
      // Remembered machine is draining: prefer another healthy online machine if one exists.
      rememberedDraining = remembered;
    }
  }

  const online = candidates.filter((c) => c.online && !c.draining);
  const eligible = online.filter((c) => c.eligible !== false);
  // Keep downstream diagnostic refusals when no machine can serve the request.
  const available = eligible.length ? eligible : online;
  if (available.length === 0) {
    const drainingOnline = candidates.filter((c) => c.online && c.draining);
    if (drainingOnline.length > 0) {
      const picked = rememberedDraining ?? drainingOnline[0]!;
      return { kind: "draining", deviceId: picked.deviceId };
    }
    if (candidates.length === 1) return { kind: "ask_offline", deviceId: candidates[0]!.deviceId };
    return { kind: "ask_which", candidates };
  }
  if (available.length === 1) return { kind: "machine", deviceId: available[0]!.deviceId, queued: false };

  // Several online healthy machines: most free slots wins; a tie is a question, never a coin flip.
  const bestRank = Math.min(...available.map((c) => pressureRank(c.pressure)));
  const preferred = available.filter((c) => pressureRank(c.pressure) === bestRank);
  const best = Math.max(...preferred.map((c) => c.freeSlots));
  const winners = preferred.filter((c) => c.freeSlots === best);
  if (winners.length === 1) return { kind: "machine", deviceId: winners[0]!.deviceId, queued: false };
  return { kind: "ask_which", candidates: winners };
}

/** Refuses silent engine switches when the caller explicitly names an agent that disagrees with a resolved profile. */
export function explicitAgentConflictReason(
  requestedAgent: string | undefined,
  resolvedProfileId: string,
  resolvedAgent: string,
): string | null {
  if (!requestedAgent || resolvedAgent === requestedAgent) return null;
  return `显式指定的引擎「${requestedAgent}」与画像「${resolvedProfileId}」的引擎「${resolvedAgent}」冲突，已拒绝静默切换。请去掉 profile 参数以锁定 ${requestedAgent}，或改用匹配该引擎的画像。`;
}

export interface AgentRowMachineLike {
  name?: string;
  agents: string[];
}

/** Issue #17: filters repo rows to machines advertising `agent`, returning an honest refusal when none match. */
export function filterRepoRowsForAgent<T extends { deviceId: string }>(
  repoRows: readonly T[],
  getMachine: (deviceId: string) => AgentRowMachineLike | null | undefined,
  agent: string,
  defaultAgent: string,
  repoRef: string,
): { matched: T[]; refusedReason: string | null } {
  const matched = repoRows.filter((row) => {
    const machine = getMachine(row.deviceId);
    return (machine?.agents.length ? machine.agents : [defaultAgent]).includes(agent);
  });
  if (matched.length > 0) return { matched, refusedReason: null };
  const listing = repoRows
    .map((row) => {
      const machine = getMachine(row.deviceId);
      const agents = machine?.agents.length ? machine.agents : [defaultAgent];
      return `${machine?.name ?? row.deviceId}（${agents.join("、")}）`;
    })
    .join("；");
  return {
    matched: [],
    refusedReason: `有仓库「${repoRef}」的机器都没安装 ${agent}：${listing}。请换回已装的 agent，或让用户先安装再重连。`,
  };
}
