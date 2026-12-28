// ADR-0015 Stage 2: Unified quiet-hours policy validation and timezone window math.
// Pure functions with zero external timezone libraries (uses Intl.DateTimeFormat, DST-safe).

export interface QuietPolicy {
  enabled: boolean;
  timeZone: string;
  startHour: number; // 0..23
  endHour: number; // 0..23
  allowCriticalPush: boolean;
  allowCriticalWebhook: boolean;
  morningDigestEnabled: boolean;
  lastDigestFlushedAt: number | null;
  updatedAt: number;
}

export interface QuietPolicyInput {
  enabled?: boolean;
  timeZone?: string;
  startHour?: number;
  endHour?: number;
  allowCriticalPush?: boolean;
  allowCriticalWebhook?: boolean;
  morningDigestEnabled?: boolean;
}

export type QuietPolicyUpdateInput = QuietPolicyInput;

/**
 * ADR-0015: Explicit allowlist of outbound row id prefixes that require owner action / critical
 * attention even when `questionId` is null. Verified against actual producers in `quiet-policy.test.ts`.
 */
export const CRITICAL_OUTBOUND_PREFIXES = [
  "proposalapproval:",
  "prwatchapproval:",
  "prstuck:",
  "roleurgent:",
  "depready:",
  "depstale:",
  "offline:",
  "switch:",
  "notify:stall:",
  "notify:resume_failed:",
  "notify:prfail:",
  "security:",
  "autohops:",
  "shareflagged:",
] as const;

/**
 * ADR-0018 Decision 1: Additional approval-gated card id prefixes (explicit owner consent for
 * disk writes, quality-gate overrides, destructive race branch selection, and persistent routines)
 * layered on top of the shared `CRITICAL_OUTBOUND_PREFIXES` allowlist without altering ADR-0015
 * quiet-hours nighttime push behavior.
 */
export const EXTRA_APPROVAL_CARD_ID_PREFIXES = [
  "skilloffer:",
  "gate:",
  "race:",
  "offer:",
] as const;

export const APPROVAL_CARD_ID_PREFIXES = [
  ...CRITICAL_OUTBOUND_PREFIXES,
  ...EXTRA_APPROVAL_CARD_ID_PREFIXES,
] as const;

/**
 * ADR-0018 Decision 1: Action verb prefixes and exact consent actions that always require the
 * dedicated `write:approvals` scope in addition to any card whose outbound id matches
 * `APPROVAL_CARD_ID_PREFIXES` (extending `CRITICAL_OUTBOUND_PREFIXES` shared with `classifyOutboundTier()`).
 */
export const APPROVAL_CARD_ACTION_PREFIXES = [
  "proposal:",
  "prwatch:",
  "prstuck:",
  "rolesug:",
  "depready:",
  "depstale:",
  "gate:",
  "racepick:",
  "machine:",
  "launch_plan",
] as const;

export const APPROVAL_CARD_EXACT_ACTIONS = new Set<string>([
  "pr_approve",
  "pr_decline",
  "skill_offer_accept",
  "skill_offer_decline",
  "routine_accept",
  "routine_decline",
  "wait_online",
  "switch_machine",
]);

/**
 * ADR-0018 Decision 1: Single authoritative check deciding whether a card action requires
 * `write:approvals` rather than `write:control`. Shares `CRITICAL_OUTBOUND_PREFIXES` with
 * `classifyOutboundTier()`, plus explicit owner-consent card prefixes (`skilloffer:`, `gate:`,
 * `race:`, `offer:`) and consent action verbs so neither a `cardId` alias nor a forged action
 * string can downgrade scope.
 */
export function isApprovalCardAction(input: { cardId?: string | null; action: string }): boolean {
  const cardId = typeof input.cardId === "string" ? input.cardId : "";
  const action = typeof input.action === "string" ? input.action : "";
  if (cardId && APPROVAL_CARD_ID_PREFIXES.some((prefix) => cardId.startsWith(prefix))) {
    return true;
  }
  if (APPROVAL_CARD_EXACT_ACTIONS.has(action)) {
    return true;
  }
  if (APPROVAL_CARD_ACTION_PREFIXES.some((prefix) => action.startsWith(prefix))) {
    return true;
  }
  return false;
}

export type OutboundTier = "silent" | "critical" | "quiet";

/**
 * ADR-0015: Three-tier outbound classification (independent of `urgency`).
 * - `silent`: `private === true` (owner credentials/setup chatter — never leaves local feed)
 * - `critical`: open owner question (`questionId !== null`) or explicit approval/alert prefix
 * - `quiet`: everything else (done reports, quota holds, note changes, digests)
 */
export function classifyOutboundTier(
  row: { id: string; questionId: string | null },
  parsed: { private?: boolean; card?: unknown },
): OutboundTier {
  if (parsed.private) return "silent";
  if (row.questionId !== null) return "critical";
  // ADR-0024 revises ADR-0015. Only a real consent button promotes a completion.
  // Never match strings inside untrusted report text.
  const buttons = (parsed.card as { buttons?: unknown } | undefined)?.buttons;
  if (row.id.startsWith("notify:report:") && Array.isArray(buttons) &&
      buttons.some(b => b?.action === "pr_approve")) return "critical";
  // ask_user binds routing questions via the button qid, not sh_outbound.questionId.
  if (row.id.startsWith("ask:") && Array.isArray(buttons) &&
      buttons.some(b => /^ask(?:new)?:/.test(b?.action))) return "critical";
  if (/^(gate|race|offer):/.test(row.id)) return "critical";
  if (CRITICAL_OUTBOUND_PREFIXES.some((prefix) => row.id.startsWith(prefix))) {
    return "critical";
  }
  return "quiet";
}

/** One admission rule for live delivery, quiet-hours release and crash recovery.
 * Quiet rows may still reach the webhook digest. They never schedule Web Push. */
export function pushDecision(row: { kind: string; id: string; questionId: string | null; payload: string }) {
  if (row.kind !== "card") return null;
  try {
    const parsed = JSON.parse(row.payload);
    if (classifyOutboundTier(row, parsed) !== "critical") return null;
    let questionId = row.questionId;
    if (!questionId && row.id.startsWith("ask:")) {
      const button = parsed.card?.buttons?.find((b: { action?: string }) => /^ask(?:new)?:/.test(b?.action ?? ""));
      questionId = button?.action.split(":")[1];
      if (!questionId) return null;
    }
    if (row.id.startsWith("race:")) questionId = row.id;
    if (row.id.startsWith("gate:")) questionId = row.id.split(":").slice(0, 2).join(":");
    return { questionId };
  } catch { return null; }
}

export const needsWebPush = (row: Parameters<typeof pushDecision>[0]) => pushDecision(row) !== null;

export const DEFAULT_QUIET_POLICY: Readonly<QuietPolicy> = Object.freeze({
  enabled: false,
  timeZone: "UTC",
  startHour: 22,
  endHour: 8,
  allowCriticalPush: true,
  allowCriticalWebhook: true,
  morningDigestEnabled: true,
  lastDigestFlushedAt: null,
  updatedAt: 0,
});

export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== "string" || timeZone.length === 0 || timeZone.length > 100) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function localHourInTimeZone(timeZone: string, atMs: number): { hour: number; fallbackUtc: boolean } {
  try {
    const raw = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).format(new Date(atMs));
    const hour = Number(raw);
    if (Number.isInteger(hour) && hour >= 0 && hour <= 23) {
      return { hour, fallbackUtc: false };
    }
  } catch {
    // Fall through to UTC fallback.
  }
  return { hour: new Date(atMs).getUTCHours(), fallbackUtc: true };
}

export function isHourInQuietRange(hour: number, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return false;
  if (startHour > endHour) {
    // Overnight window, e.g. 22:00 -> 08:00
    return hour >= startHour || hour < endHour;
  }
  // Same-day window, e.g. 13:00 -> 15:00
  return hour >= startHour && hour < endHour;
}

export function isInQuietWindow(
  policy: Pick<QuietPolicy, "timeZone" | "startHour" | "endHour"> & { enabled?: boolean },
  nowMs: number,
  onInvalidTimeZone?: (tz: string) => void,
): boolean {
  if (policy.enabled === false) return false;
  if (policy.startHour === policy.endHour) return false;
  const { hour, fallbackUtc } = localHourInTimeZone(policy.timeZone, nowMs);
  if (fallbackUtc) onInvalidTimeZone?.(policy.timeZone);
  return isHourInQuietRange(hour, policy.startHour, policy.endHour);
}

/**
 * Computes the exact UTC epoch ms when the current quiet window ends.
 * Steps hour-by-hour (up to 26 steps to tolerate DST fall-back days) until outside the window,
 * then binary-searches to 1-second precision so fractional-hour offsets (+05:30, +05:45) and
 * DST transitions land exactly at the window boundary.
 */
export function nextQuietWindowEndMs(
  policy: Pick<QuietPolicy, "timeZone" | "startHour" | "endHour">,
  nowMs: number,
  onInvalidTimeZone?: (tz: string) => void,
): number {
  if (!isInQuietWindow(policy, nowMs, onInvalidTimeZone)) return nowMs;
  const effectiveTz = isValidTimeZone(policy.timeZone) ? policy.timeZone : "UTC";
  const check = (ms: number): boolean => {
    const { hour } = localHourInTimeZone(effectiveTz, ms);
    return isHourInQuietRange(hour, policy.startHour, policy.endHour);
  };

  let lo = nowMs;
  let hi = nowMs;
  for (let step = 1; step <= 26; step++) {
    hi = nowMs + step * 3_600_000;
    if (!check(hi)) break;
    lo = hi;
  }
  if (check(hi)) {
    // Unreachable for valid startHour !== endHour, safe fallback (+24h).
    return nowMs + 24 * 3_600_000;
  }
  // Binary search down to <= 1_000 ms precision.
  while (hi - lo > 1_000) {
    const mid = Math.floor((lo + hi) / 2);
    if (check(mid)) lo = mid;
    else hi = mid;
  }
  return hi;
}

export function validateQuietPolicyUpdate(
  raw: unknown,
  current: QuietPolicy,
): { ok: true; next: QuietPolicyInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "bad_request" };
  }
  const obj = raw as Record<string, unknown>;
  const next: QuietPolicyInput = {};

  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== "boolean") return { ok: false, error: "invalid_enabled" };
    next.enabled = obj.enabled;
  }
  if (obj.timeZone !== undefined) {
    if (typeof obj.timeZone !== "string" || !isValidTimeZone(obj.timeZone.trim())) {
      return { ok: false, error: "invalid_timezone" };
    }
    next.timeZone = obj.timeZone.trim();
  }
  if (obj.startHour !== undefined) {
    if (typeof obj.startHour !== "number" || !Number.isInteger(obj.startHour) || obj.startHour < 0 || obj.startHour > 23) {
      return { ok: false, error: "invalid_hour" };
    }
    next.startHour = obj.startHour;
  }
  if (obj.endHour !== undefined) {
    if (typeof obj.endHour !== "number" || !Number.isInteger(obj.endHour) || obj.endHour < 0 || obj.endHour > 23) {
      return { ok: false, error: "invalid_hour" };
    }
    next.endHour = obj.endHour;
  }
  if (obj.allowCriticalPush !== undefined) {
    if (typeof obj.allowCriticalPush !== "boolean") return { ok: false, error: "invalid_boolean" };
    next.allowCriticalPush = obj.allowCriticalPush;
  }
  if (obj.allowCriticalWebhook !== undefined) {
    if (typeof obj.allowCriticalWebhook !== "boolean") return { ok: false, error: "invalid_boolean" };
    next.allowCriticalWebhook = obj.allowCriticalWebhook;
  }
  if (obj.morningDigestEnabled !== undefined) {
    if (typeof obj.morningDigestEnabled !== "boolean") return { ok: false, error: "invalid_boolean" };
    next.morningDigestEnabled = obj.morningDigestEnabled;
  }
  // Ensure merged timezone is valid.
  const mergedTz = next.timeZone ?? current.timeZone;
  if (!isValidTimeZone(mergedTz)) return { ok: false, error: "invalid_timezone" };
  return { ok: true, next };
}
