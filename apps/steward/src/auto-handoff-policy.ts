// ADR-0030: Persistent automatic in-place handoff policy (`sh_auto_handoff_policy`)
// and shared superseded-outcome / write-lineage helpers.

export interface AutoHandoffPolicy {
  enabled: boolean;
  minWaitMinutes: number;
  maxEngineSwitchesPer24h: number;
  agentOrder: string[] | null;
  updatedAt: number;
}

export interface AutoHandoffPolicyUpdateInput {
  enabled?: boolean;
  minWaitMinutes?: number;
  maxEngineSwitchesPer24h?: number;
  agentOrder?: string[] | null;
}

export const DEFAULT_AUTO_HANDOFF_POLICY: Readonly<AutoHandoffPolicy> = Object.freeze({
  enabled: true,
  minWaitMinutes: 20,
  maxEngineSwitchesPer24h: 2,
  agentOrder: null,
  updatedAt: 0,
});

const AGENT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function isSupersededOutcome(outcome: string | null | undefined): boolean {
  return typeof outcome === "string" && outcome.startsWith("superseded:");
}

/** Idle worker outcomes that are ineligible for `idle_pivot` in-place handoff (ADR-0030 Decision 1). */
export function isUnpivotableIdleOutcome(outcome: string | null | undefined): boolean {
  if (!outcome) return false;
  return (
    isSupersededOutcome(outcome) ||
    outcome === "account_missing" ||
    outcome === "handoff_source_missing" ||
    outcome.startsWith("cancelled") ||
    outcome.startsWith("start_failed")
  );
}

export function normalizeLineageEngines(
  raw: readonly string[] | null | undefined,
  fallbackAgent?: string | null,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  if (fallbackAgent) {
    const trimmed = fallbackAgent.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function validateAutoHandoffPolicyUpdate(
  raw: unknown,
): { ok: true; next: AutoHandoffPolicyUpdateInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "bad_request" };
  }
  const obj = raw as Record<string, unknown>;
  const next: AutoHandoffPolicyUpdateInput = {};

  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== "boolean") return { ok: false, error: "invalid_enabled" };
    next.enabled = obj.enabled;
  }
  if (obj.minWaitMinutes !== undefined) {
    if (
      typeof obj.minWaitMinutes !== "number" ||
      !Number.isInteger(obj.minWaitMinutes) ||
      obj.minWaitMinutes < 1 ||
      obj.minWaitMinutes > 1440
    ) {
      return { ok: false, error: "invalid_min_wait_minutes" };
    }
    next.minWaitMinutes = obj.minWaitMinutes;
  }
  if (obj.maxEngineSwitchesPer24h !== undefined) {
    if (
      typeof obj.maxEngineSwitchesPer24h !== "number" ||
      !Number.isInteger(obj.maxEngineSwitchesPer24h) ||
      obj.maxEngineSwitchesPer24h < 0 ||
      obj.maxEngineSwitchesPer24h > 20
    ) {
      return { ok: false, error: "invalid_max_engine_switches" };
    }
    next.maxEngineSwitchesPer24h = obj.maxEngineSwitchesPer24h;
  }
  if (obj.agentOrder !== undefined) {
    if (obj.agentOrder === null) {
      next.agentOrder = null;
    } else if (Array.isArray(obj.agentOrder)) {
      if (obj.agentOrder.length > 16) return { ok: false, error: "invalid_agent_order" };
      const clean: string[] = [];
      const seen = new Set<string>();
      for (const entry of obj.agentOrder) {
        if (typeof entry !== "string") return { ok: false, error: "invalid_agent_order" };
        const trimmed = entry.trim();
        if (!trimmed || !AGENT_NAME_RE.test(trimmed)) {
          return { ok: false, error: "invalid_agent_order" };
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          clean.push(trimmed);
        }
      }
      next.agentOrder = clean.length > 0 ? clean : null;
    } else {
      return { ok: false, error: "invalid_agent_order" };
    }
  }

  return { ok: true, next };
}
