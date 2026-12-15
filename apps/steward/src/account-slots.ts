// Slot-scoped availability, deterministic `auto` selection (sticky-fill + parallel spread),
// atomic slot-claim helpers, and read-only Web slot status views for Local Agent Account Slots (ADR-0028).
import {
  ACCOUNT_V1_AGENTS,
  type AgentAccountAuthStatus,
  type AgentAccountSummary,
} from "@isaac2ingrid/protocol";

export interface AccountSlotMachineLike {
  deviceId: string;
  name: string;
  agents: string[];
  agentAuthStatus?: Record<string, string>;
  accounts?: AgentAccountSummary[];
}

export function normalizeSlotName(account: string | null | undefined): string {
  if (!account || account === "default" || account === "auto") return "default";
  return account;
}

/** Persisted worker/profile account column: `"default"`, `"auto"`, and empty normalize to `null`. */
export function toPersistedAccount(account: string | null | undefined): string | null {
  if (!account || account === "default" || account === "auto") return null;
  return account;
}

/** Deterministic display ordering: `default` first, then lowest `priority`, then slug. */
export function compareSlotsForDisplay(
  a: Pick<AgentAccountSummary, "slot" | "priority">,
  b: Pick<AgentAccountSummary, "slot" | "priority">,
): number {
  const aDef = a.slot === "default" ? 0 : 1;
  const bDef = b.slot === "default" ? 0 : 1;
  if (aDef !== bDef) return aDef - bDef;
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.slot.localeCompare(b.slot);
}

/** Deterministic `auto` selection ordering: idle first, then lowest `activeWorkers`, `priority`, slug. */
export function compareSlotsForSelection(
  a: Pick<AgentAccountSummary, "slot" | "priority">,
  b: Pick<AgentAccountSummary, "slot" | "priority">,
  activeCountA: number,
  activeCountB: number,
): number {
  const aIdle = activeCountA === 0 ? 0 : 1;
  const bIdle = activeCountB === 0 ? 0 : 1;
  if (aIdle !== bIdle) return aIdle - bIdle;
  if (activeCountA !== activeCountB) return activeCountA - activeCountB;
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.slot.localeCompare(b.slot);
}

/** Ordered list of agents with account slots on `machine` (installed V1 agents + reported account agents). */
export function collectSlotAgents(machine: Pick<AccountSlotMachineLike, "agents" | "accounts">): string[] {
  const agentSet = new Set<string>();
  for (const ag of machine.agents) {
    if (MULTI_SLOT_V1_SET.has(ag)) agentSet.add(ag);
  }
  for (const acc of machine.accounts ?? []) {
    agentSet.add(acc.agent);
  }
  return [...agentSet];
}

function fallbackAgentAuth(raw: string | undefined): AgentAccountAuthStatus {
  if (raw === "ready") return "ready";
  if (raw === "unauthenticated") return "unauthenticated";
  return "unknown";
}

/**
 * Returns all candidate slot summaries for `(machine, agent)`, synthesizing the implicit
 * `default` (`priority = 0`) entry when the connector has not reported an explicit `default` row.
 */
export function effectiveSlotsForAgent(
  machine: AccountSlotMachineLike,
  agent: string,
): { slots: AgentAccountSummary[]; hasNamedSlots: boolean; hasReadyNamedSlot: boolean; hasExplicitDefault: boolean } {
  const reported = (machine.accounts ?? []).filter((a) => a.agent === agent);
  const explicitDefault = reported.find((a) => a.slot === "default");
  const named = reported.filter((a) => a.slot !== "default");
  const hasReadyNamedSlot = named.some((s) => s.enabled && !s.needsSignIn && s.authStatus === "ready");
  const defaultSlot: AgentAccountSummary = explicitDefault ?? {
    agent,
    slot: "default",
    managed: false,
    enabled: true,
    needsSignIn: false,
    priority: 0,
    authStatus: fallbackAgentAuth(machine.agentAuthStatus?.[agent]),
  };
  return {
    slots: [defaultSlot, ...named],
    hasNamedSlots: named.length > 0,
    hasReadyNamedSlot,
    hasExplicitDefault: explicitDefault !== undefined,
  };
}

/**
 * Evaluates whether a slot has usable credentials:
 * - Named slots strictly require `enabled && !needsSignIn && authStatus === "ready"`.
 * - Single-account machines (no ready named slots) allow `default` whenever `authStatus !== "unauthenticated"`
 *   so existing single-home setups keep working even while a brand-new named slot is awaiting sign-in.
 * - Multi-slot machines with at least one ready named slot require an explicitly reported `default` to be
 *   `"ready"` so an unknown/unverified default home is not chosen ahead of a verified named slot.
 */
export function isAccountSlotReady(
  slot: AgentAccountSummary,
  ctx: { hasNamedSlots: boolean; hasReadyNamedSlot?: boolean; hasExplicitDefault: boolean },
): boolean {
  if (!slot.enabled || slot.needsSignIn) return false;
  if (slot.slot !== "default") return slot.authStatus === "ready";
  if ((ctx.hasReadyNamedSlot ?? ctx.hasNamedSlots) && ctx.hasExplicitDefault) {
    return slot.authStatus === "ready";
  }
  return slot.authStatus !== "unauthenticated";
}

export function slotClaimKey(deviceId: string, agent: string, slot: string): string {
  return `${deviceId}\0${agent}\0${slot}`;
}

export type PickAccountSlotResult =
  | {
      ok: true;
      /** Concrete slot slug (`"default"` or named slug). */
      slot: string;
    }
  | {
      ok: false;
      code: "slot_not_found" | "slot_disabled" | "unauthenticated" | "cooling";
      reason: string;
      scopeKey?: string;
      scopeLabel?: string;
      limitedUntil?: number;
    };

export interface PickAccountSlotInput {
  machine: AccountSlotMachineLike;
  agent: string;
  model?: string | null;
  observedModelId?: string | null;
  /** `"auto"` / null / undefined for automatic selection, or an explicit slot (`"default"`, `"plus-a"`). */
  requestedAccount?: string | null;
  allowCooldownProbe?: boolean;
  /** Tracks slots already claimed within the same synchronous fan-out batch (`split` / `committee`). */
  claimedInBatch?: Map<string, number>;
  /** Excludes specific concrete slots (e.g. cold handoff excluding the rate-limited source slot). */
  excludeSlots?: ReadonlySet<string>;
  /** Short-circuit availability check: skips `activeSlotCounts` and returns on the first usable slot. */
  availabilityOnly?: boolean;
  activeSlotCounts?: (deviceId: string, agent: string) => ReadonlyMap<string, number>;
  scopeFor: (args: {
    agent: string;
    model?: string | null;
    observedModelId?: string | null;
    account?: string | null;
  }) => { scopeKey: string; label: string };
  activeCooldown: (deviceId: string, scopeKey: string) => { limitedUntil: number } | null;
}

/**
 * Deterministically picks (and optionally claims in `claimedInBatch`) an account slot for `(machine, agent)`.
 * Must be invoked inside the same synchronous `tx()` as `workers.register` when claiming a slot for dispatch.
 */
export function pickAccountSlot(input: PickAccountSlotInput): PickAccountSlotResult {
  const { machine, agent } = input;
  const req =
    !input.requestedAccount || input.requestedAccount === "auto"
      ? "auto"
      : input.requestedAccount;

  if (agent === "pi") {
    if (req !== "auto" && req !== "default") {
      return {
        ok: false,
        code: "slot_not_found",
        reason: `机器「${machine.name}」上的 pi 当前不支持具名账号槽位「${req}」。`,
      };
    }
    if (input.excludeSlots?.has("default")) {
      return {
        ok: false,
        code: "slot_not_found",
        reason: `机器「${machine.name}」上的 pi 没有其他备用账号槽位。`,
      };
    }
    if (machine.agentAuthStatus?.pi === "unauthenticated") {
      return {
        ok: false,
        code: "unauthenticated",
        reason: `机器「${machine.name}」上的 pi 尚未登录。`,
      };
    }
    if (!input.allowCooldownProbe) {
      const scope = input.scopeFor({
        agent: "pi",
        model: input.model,
        observedModelId: input.observedModelId,
      });
      const cd = input.activeCooldown(machine.deviceId, scope.scopeKey);
      if (cd) {
        return {
          ok: false,
          code: "cooling",
          scopeKey: scope.scopeKey,
          scopeLabel: scope.label,
          limitedUntil: cd.limitedUntil,
          reason: `机器「${machine.name}」上的 ${scope.label} 当前处于额度冷却期（预计 ${new Date(cd.limitedUntil).toISOString()} 恢复）`,
        };
      }
    }
    return { ok: true, slot: "default" };
  }

  const { slots, hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault } = effectiveSlotsForAgent(machine, agent);
  const readyCtx = { hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault };

  if (req !== "auto") {
    if (input.excludeSlots?.has(req)) {
      return {
        ok: false,
        code: "slot_not_found",
        reason: `槽位「${agent}@${req}」不可作为本次接替目标。`,
      };
    }
    const target = slots.find((s) => s.slot === req);
    if (!target) {
      return {
        ok: false,
        code: "slot_not_found",
        reason: `机器「${machine.name}」上的 ${agent} 未配置账号槽位「${req}」。`,
      };
    }
    if (!target.enabled) {
      return {
        ok: false,
        code: "slot_disabled",
        reason: `机器「${machine.name}」上的账号槽位 ${agent}@${req} 已停用。`,
      };
    }
    if (!isAccountSlotReady(target, readyCtx)) {
      return {
        ok: false,
        code: "unauthenticated",
        reason: `机器「${machine.name}」上的账号槽位 ${agent}@${req} 尚未完成登录。`,
      };
    }
    if (!input.allowCooldownProbe) {
      const scope = input.scopeFor({
        agent,
        model: input.model,
        observedModelId: input.observedModelId,
        account: req,
      });
      const cd = input.activeCooldown(machine.deviceId, scope.scopeKey);
      if (cd) {
        return {
          ok: false,
          code: "cooling",
          scopeKey: scope.scopeKey,
          scopeLabel: scope.label,
          limitedUntil: cd.limitedUntil,
          reason: `机器「${machine.name}」上的 ${scope.label} 当前处于额度冷却期（预计 ${new Date(cd.limitedUntil).toISOString()} 恢复）`,
        };
      }
    }
    if (!input.availabilityOnly && input.claimedInBatch) {
      const key = slotClaimKey(machine.deviceId, agent, req);
      input.claimedInBatch.set(key, (input.claimedInBatch.get(key) ?? 0) + 1);
    }
    return { ok: true, slot: req };
  }

  // `auto` selection: filter usable & uncooled slots (including `default`), then rank by
  // `(activeCount === 0 ? 0 : 1, activeCount, priority, slot)`.
  // Availability-only callers short-circuit on the first usable slot, and single-candidate pools
  // skip `activeSlotCounts` entirely (zero `sh_worker` scan on single-account machines).
  const passing: AgentAccountSummary[] = [];
  let earliestCooling: { scopeKey: string; scopeLabel: string; limitedUntil: number } | null = null;

  for (const s of slots) {
    if (input.excludeSlots?.has(s.slot)) continue;
    if (!isAccountSlotReady(s, readyCtx)) continue;
    if (!input.allowCooldownProbe) {
      const scope = input.scopeFor({
        agent,
        model: input.model,
        observedModelId: input.observedModelId,
        account: s.slot,
      });
      const cd = input.activeCooldown(machine.deviceId, scope.scopeKey);
      if (cd) {
        if (!earliestCooling || cd.limitedUntil < earliestCooling.limitedUntil) {
          earliestCooling = {
            scopeKey: scope.scopeKey,
            scopeLabel: scope.label,
            limitedUntil: cd.limitedUntil,
          };
        }
        continue;
      }
    }
    if (input.availabilityOnly) {
      return { ok: true, slot: s.slot };
    }
    passing.push(s);
  }

  if (passing.length === 0) {
    if (earliestCooling) {
      return {
        ok: false,
        code: "cooling",
        scopeKey: earliestCooling.scopeKey,
        scopeLabel: earliestCooling.scopeLabel,
        limitedUntil: earliestCooling.limitedUntil,
        reason: `机器「${machine.name}」上的 ${earliestCooling.scopeLabel} 当前处于额度冷却期（预计 ${new Date(earliestCooling.limitedUntil).toISOString()} 恢复）`,
      };
    }
    return {
      ok: false,
      code: "unauthenticated",
      reason: `机器「${machine.name}」上的 ${agent} 当前没有已登录且启用的可用账号槽位。`,
    };
  }

  let winner: string;
  if (passing.length === 1) {
    winner = passing[0]!.slot;
  } else {
    const liveCounts = input.activeSlotCounts?.(machine.deviceId, agent) ?? EMPTY_COUNT_MAP;
    const candidates = passing.map((summary) => {
      const batchCount = input.claimedInBatch?.get(slotClaimKey(machine.deviceId, agent, summary.slot)) ?? 0;
      return { summary, activeCount: (liveCounts.get(summary.slot) ?? 0) + batchCount };
    });
    candidates.sort((a, b) => compareSlotsForSelection(a.summary, b.summary, a.activeCount, b.activeCount));
    winner = candidates[0]!.summary.slot;
  }

  if (input.claimedInBatch) {
    const key = slotClaimKey(machine.deviceId, agent, winner);
    input.claimedInBatch.set(key, (input.claimedInBatch.get(key) ?? 0) + 1);
  }
  return { ok: true, slot: winner };
}

export type AccountSlotViewStatus =
  | "ready"
  | "cooling"
  | "needsSignIn"
  | "unauthenticated"
  | "disabled"
  | "unknown";

export interface MachineAccountSlotView {
  agent: string;
  slot: string;
  managed: boolean;
  enabled: boolean;
  needsSignIn: boolean;
  priority: number;
  authStatus: AgentAccountAuthStatus;
  loginActive?: boolean;
  status: AccountSlotViewStatus;
  activeWorkers: number;
  parkedWorkers: number;
  scopeKey: string;
  limitedUntil: number | null;
  coolingRemainingMs: number | null;
}

export interface MachineAgentAccountGroupView {
  agent: string;
  hasNamedSlots: boolean;
  slots: MachineAccountSlotView[];
}

const MULTI_SLOT_V1_SET: ReadonlySet<string> = new Set<string>(ACCOUNT_V1_AGENTS);
const EMPTY_COUNT_MAP: ReadonlyMap<string, number> = new Map();

/**
 * Builds read-only, zero-secret per-agent account slot views for Web observability (ADR-0028 Stage 3).
 * Merges reported slot metadata with live active/parked worker counts and active quota cooldown timers.
 */
export function buildMachineAccountGroups(input: {
  machine: AccountSlotMachineLike;
  nowMs: number;
  activeSlotCounts: (deviceId: string, agent: string) => ReadonlyMap<string, number>;
  parkedSlotCounts?: (deviceId: string, agent: string) => ReadonlyMap<string, number>;
  scopeFor: (args: { agent: string; account?: string | null }) => { scopeKey: string; label: string };
  activeCooldown: (deviceId: string, scopeKey: string) => { limitedUntil: number } | null;
}): MachineAgentAccountGroupView[] {
  const { machine, nowMs } = input;
  const groups: MachineAgentAccountGroupView[] = [];
  for (const agent of collectSlotAgents(machine)) {
    const { slots, hasNamedSlots } = effectiveSlotsForAgent(machine, agent);
    const liveCounts = input.activeSlotCounts(machine.deviceId, agent);
    const parkedCounts = input.parkedSlotCounts?.(machine.deviceId, agent) ?? EMPTY_COUNT_MAP;
    const ordered = [...slots].sort(compareSlotsForDisplay);

    const slotViews: MachineAccountSlotView[] = ordered.map((s) => {
      const scopeKey = input.scopeFor({ agent, account: s.slot }).scopeKey;
      const cd = input.activeCooldown(machine.deviceId, scopeKey);
      const cooling = Boolean(cd && cd.limitedUntil > nowMs);
      let status: AccountSlotViewStatus;
      if (!s.enabled) {
        status = "disabled";
      } else if (s.needsSignIn) {
        status = "needsSignIn";
      } else if (cooling) {
        status = "cooling";
      } else if (s.authStatus === "unauthenticated") {
        status = "unauthenticated";
      } else if (s.authStatus === "ready") {
        status = "ready";
      } else {
        status = "unknown";
      }
      return {
        agent,
        slot: s.slot,
        managed: s.managed,
        enabled: s.enabled,
        needsSignIn: s.needsSignIn,
        priority: s.priority,
        authStatus: s.authStatus,
        ...(s.loginActive ? { loginActive: true } : {}),
        status,
        activeWorkers: liveCounts.get(s.slot) ?? 0,
        parkedWorkers: parkedCounts.get(s.slot) ?? 0,
        scopeKey,
        limitedUntil: cooling ? cd!.limitedUntil : null,
        coolingRemainingMs: cooling ? Math.max(0, cd!.limitedUntil - nowMs) : null,
      };
    });

    groups.push({
      agent,
      hasNamedSlots,
      slots: slotViews,
    });
  }
  return groups;
}
