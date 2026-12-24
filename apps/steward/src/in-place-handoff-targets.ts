// ADR-0030 Decisions 1, 3, 8:
// Single source of truth for same-machine authentication checks, write-lineage cooling exclusion,
// and UI/API in-place handoff target enumeration so Workspace snapshots never drift from
// `executeInPlaceHandoff`.
import {
  acceptsAgentModel,
  agentModelCatalogFor,
  READONLY_LOCKED_ROLE_KINDS,
  type AgentProfile,
} from "@isaac2ingrid/protocol";
import {
  compareSlotsForSelection,
  effectiveSlotsForAgent,
  isAccountSlotReady,
  normalizeSlotName,
} from "./account-slots.ts";
import { normalizeLineageEngines } from "./auto-handoff-policy.ts";
import { classifyHandoffSource, type InPlaceHandoffCase } from "./cold-handoff.ts";
import { checkThreadWriteBlocked } from "./dispatch-dep-gate.ts";
import type { Ledger, MachineRow, ThreadRow, WorkerRow } from "./ledger.ts";

const DEFAULT_AGENT = "pi";
const EMPTY_COOLDOWN_KEYS = new Set<string>();
const EMPTY_SLOT_COUNTS = new Map<string, number>();

export interface InPlaceHandoffTargetProfile {
  profileId: string;
  label: string;
  agent: string;
  roleKind: string;
  account: string | null;
  model: string | null;
  sameEngine: boolean;
}

export interface InPlaceHandoffTargetSlot {
  agent: string;
  slot: string;
  sameEngine: boolean;
}

export interface WorkerHandoffSnapshot {
  eligible: true;
  case: InPlaceHandoffCase;
  warmRequired: boolean;
  canCrossEngine: boolean;
  machineOnline: boolean;
  profiles: InPlaceHandoffTargetProfile[];
  agentSlots: InPlaceHandoffTargetSlot[];
}

/** True when `agent` on `machine` is not blocked by an unauthenticated default without a ready managed slot. */
export function isAgentAuthenticatedOnMachine(machine: MachineRow, agent: string): boolean {
  if (machine.agentAuthStatus?.[agent] !== "unauthenticated") return true;
  return (machine.accounts ?? []).some(
    (a) => a.agent === agent && a.enabled && !a.needsSignIn && a.authStatus === "ready",
  );
}

/**
 * Returns engines already in `source`'s write lineage (excluding `source.agent` unless
 * `includeSourceAgent` is true) whose slots on `machine` are still in quota cooldown.
 * Passes the machine's default model for each engine so `pi:<provider>` scopes are checked accurately.
 */
export function computeCoolingLineageAgents(
  ledger: Ledger,
  machine: MachineRow,
  source: Pick<WorkerRow, "agent" | "lineageEngines">,
  opts: {
    includeSourceAgent?: boolean;
    agentModelDefault?: (deviceId: string, agent: string) => string | null;
    nowMs?: number;
  } = {},
): Set<string> {
  const excluded = new Set<string>();
  if (opts.includeSourceAgent) excluded.add(source.agent);
  for (const eng of normalizeLineageEngines(source.lineageEngines, source.agent)) {
    if (eng === source.agent) continue;
    const model = opts.agentModelDefault?.(machine.deviceId, eng) ?? null;
    const avail = ledger.cooldowns.hasAvailableSlotOnMachine(machine, eng, {
      model,
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
    });
    if (!avail.ok && avail.code === "cooling") {
      excluded.add(eng);
    }
  }
  return excluded;
}

export interface ListInPlaceHandoffTargetsInput {
  ledger: Ledger;
  thread: ThreadRow;
  worker: WorkerRow;
  machine: MachineRow | undefined;
  machineOnline: boolean;
  canCrossEngine: boolean;
  enabledProfiles: readonly AgentProfile[];
  activeCooldownKeys?: ReadonlySet<string>;
  activeCooldownLookup?: (deviceId: string, scopeKey: string) => { limitedUntil: number } | null;
  activeSlotCountsByAgent?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  nowMs?: number;
}

/**
 * Computes the exact eligible in-place handoff options for a Worker on its current machine,
 * enforcing the same guards as `executeInPlaceHandoff` (`!repoId`, write dependency gate,
 * `classifyHandoffSource`, `isAgentAuthenticatedOnMachine`, model catalog, and cooldown/slot readiness).
 */
export function listInPlaceHandoffTargets(input: ListInPlaceHandoffTargetsInput): WorkerHandoffSnapshot | null {
  const { ledger, thread, worker, machine, machineOnline, canCrossEngine, enabledProfiles } = input;
  if (thread.archived || thread.archiving || !worker.repoId) return null;
  const mode: "write" | "readonly" = worker.mode === "readonly" ? "readonly" : "write";
  if (mode === "write") {
    const depGate = checkThreadWriteBlocked(ledger, thread.threadId);
    if (depGate.blocked) return null;
  }
  const classified = classifyHandoffSource(ledger, worker, { warm: worker.state === "running" });
  if (!classified.ok) return null;
  if (!canCrossEngine && classified.handoffCase !== "parked_cold") return null;

  const now = input.nowMs ?? Date.now();
  const activeKeys = input.activeCooldownKeys ?? EMPTY_COOLDOWN_KEYS;
  const activeLookup = input.activeCooldownLookup;
  const profiles: InPlaceHandoffTargetProfile[] = [];
  const agentSlots: InPlaceHandoffTargetSlot[] = [];

  if (machine && machineOnline) {
    const installed = machine.agents.length > 0 ? machine.agents : [DEFAULT_AGENT];
    const supportsMode = (agent: string): boolean => {
      const caps = machine.agentCapabilities?.[agent];
      if (!caps) return true;
      if (mode === "write" && caps.write === false) return false;
      if (mode === "readonly" && caps.readonly === false) return false;
      return true;
    };
    const sourceSlot = normalizeSlotName(worker.account);

    if (canCrossEngine) {
      for (const p of enabledProfiles) {
        if (p.deviceHint) {
          const hint = p.deviceHint.toLowerCase();
          if (machine.deviceId.toLowerCase() !== hint && machine.name.toLowerCase() !== hint) {
            continue;
          }
        }
        if (mode === "write" && READONLY_LOCKED_ROLE_KINDS.has(p.roleKind)) continue;
        if (!installed.includes(p.agent) || !supportsMode(p.agent)) continue;
        if (!isAgentAuthenticatedOnMachine(machine, p.agent)) continue;
        if (!acceptsAgentModel(agentModelCatalogFor(machine.modelCatalogs, p.agent), p.model ?? null)) {
          continue;
        }
        const sameEngine = p.agent === worker.agent;
        const check = ledger.cooldowns.hasAvailableSlotOnMachine(machine, p.agent, {
          model: sameEngine ? (p.model ?? worker.requestedModel) : (p.model ?? null),
          observedModelId: sameEngine ? (worker.lastObservedModel?.id ?? worker.launchObservedModel?.id ?? null) : null,
          requestedAccount: p.account ?? "auto",
          excludeSlots: sameEngine ? new Set([sourceSlot]) : undefined,
          nowMs: now,
          ...(activeLookup ? { activeCooldown: activeLookup } : {}),
        });
        if (!check.ok) continue;
        profiles.push({
          profileId: p.profileId,
          label: p.label,
          agent: p.agent,
          roleKind: p.roleKind,
          account: p.account ?? null,
          model: p.model ?? null,
          sameEngine,
        });
      }
    }

    const candidateAgents = canCrossEngine ? installed.filter(supportsMode) : [worker.agent];
    for (const agent of candidateAgents) {
      if (!installed.includes(agent) || !supportsMode(agent)) continue;
      if (!isAgentAuthenticatedOnMachine(machine, agent)) continue;
      if (agent === worker.agent) {
        const alts = ledger.cooldowns.alternateSlotsFor(worker.deviceId, agent, worker.account, now, {
          machine,
          activeKeys,
          activeCounts: input.activeSlotCountsByAgent?.get(`${worker.deviceId}\0${agent}`) ?? EMPTY_SLOT_COUNTS,
        });
        for (const slot of alts) {
          agentSlots.push({ agent, slot, sameEngine: true });
        }
      } else if (agent === DEFAULT_AGENT) {
        const check = ledger.cooldowns.hasAvailableSlotOnMachine(machine, DEFAULT_AGENT, {
          nowMs: now,
          ...(activeLookup ? { activeCooldown: activeLookup } : {}),
        });
        if (check.ok) {
          agentSlots.push({ agent: DEFAULT_AGENT, slot: "default", sameEngine: false });
        }
      } else {
        const { slots, hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault } = effectiveSlotsForAgent(
          machine,
          agent,
        );
        const readyCtx = { hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault };
        const usable = slots.filter((s) => {
          if (!isAccountSlotReady(s, readyCtx)) return false;
          const sk = ledger.cooldowns.scopeFor({ agent, account: s.slot }).scopeKey;
          return !activeKeys.has(sk);
        });
        const counts = input.activeSlotCountsByAgent?.get(`${worker.deviceId}\0${agent}`) ?? EMPTY_SLOT_COUNTS;
        usable.sort((a, b) => compareSlotsForSelection(a, b, counts.get(a.slot) ?? 0, counts.get(b.slot) ?? 0));
        for (const s of usable) {
          agentSlots.push({ agent, slot: s.slot, sameEngine: false });
        }
      }
    }
  }

  return {
    eligible: true,
    case: classified.handoffCase,
    warmRequired: classified.handoffCase === "warm",
    canCrossEngine,
    machineOnline,
    profiles,
    agentSlots,
  };
}
