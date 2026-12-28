// ADR-0027. Missing evidence cannot establish either a failure or a recovery.
export type ObservationState = "observed" | "offline" | "stale" | "unconfigured" | "error";
export type Observation = {
  watchId: string;
  subjectKey: string;
  revision: string;
  observationState: ObservationState;
  fingerprint: string | null;
  observedSince: number | null;
  observedAt: number;
  lastSuccessfulAt: number | null;
  lastThresholdKey: string | null;
  lastNotifiedFingerprint: string | null;
};
export type Facts = { state: Exclude<ObservationState, "observed"> } | {
  state: "observed";
  revision: string;
  result: string;
  details: string;
  eventId?: string;
  checks?: { name: string; reason: string }[];
  threshold?: { key: string; days: number };
  payload?: unknown;
};

export type Intent = "pr" | "stuck" | "repo" | "progress";
export type Boundary = {
  replaces?: { watchId: string; status: string };
  intent: Intent;
  target: string;
  zone: string;
  roleId: string | null;
  deviceId: string | null;
  probe: string | null;
  subjectKey: string;
  intervalMinutes: number | null;
  dailyHour: number | null;
  modelTokens: 0;
  access: "read-only";
  delivery: "suggestions-only";
};

export const DAY = 86_400_000;

// Numeric timestamps, polling leases and capture IDs never enter the fingerprint.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort().map(k => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") + "}";
}

export async function fingerprint(facts: Facts): Promise<string | null> {
  if (facts.state !== "observed") return null;
  const bytes = new TextEncoder().encode(canonical({
    revision: facts.revision, event: facts.eventId, result: facts.result,
    checks: facts.checks?.map(canonical).sort(), payload: facts.payload,
  }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export function observe(watchId: string, boundary: Boundary, old: Observation | null,
  previousResult: string | null, facts: Facts, hash: string | null, at: number) {
  const row: Observation = {
    watchId, subjectKey: boundary.subjectKey, observationState: facts.state, observedAt: at,
    revision: old?.revision ?? "", fingerprint: old?.fingerprint ?? null, observedSince: null,
    lastSuccessfulAt: old?.lastSuccessfulAt ?? null, lastThresholdKey: old?.lastThresholdKey ?? null,
    lastNotifiedFingerprint: old?.lastNotifiedFingerprint ?? null,
  };
  if (facts.state !== "observed") return { row, report: null, changed: false };
  if (!hash) throw new Error("missing_fingerprint");
  row.revision = facts.revision;
  row.fingerprint = hash;
  row.lastSuccessfulAt = at;
  const changed = old?.fingerprint !== hash;
  // A missed poll during a lengthy host outage breaks continuity too.
  const continuous = old?.observationState === "observed" && at >= old.observedAt &&
    at - old.observedAt <= (boundary.intervalMinutes ?? 1440) * 120_000;
  row.observedSince = !changed && continuous ? old.observedSince ?? at : at;
  if (changed) row.lastThresholdKey = null;
  const threshold = facts.threshold;
  const key = threshold ? hash + ":" + threshold.key : null;
  const crossed = threshold && at - row.observedSince >= threshold.days * DAY && key !== row.lastThresholdKey;
  if (crossed) row.lastThresholdKey = key;
  const recovered = previousResult === "failure" && facts.result === "success";
  const delta = changed && (boundary.intent === "pr" ||
    (boundary.intent === "repo" && (facts.result === "failure" || recovered)) ||
    (boundary.intent === "progress" && old?.lastSuccessfulAt != null));
  const issue = crossed ? threshold.key : recovered ? "recovered" : facts.result;
  const notify = crossed || (delta && (hash !== row.lastNotifiedFingerprint || recovered));
  if (notify) row.lastNotifiedFingerprint = hash;
  // A silent return to baseline must not hide the next recurrence.
  else if (changed) row.lastNotifiedFingerprint = null;
  return { row, changed, report: notify ? {
    subjectKey: boundary.subjectKey, issueKey: issue, subjectRevision: hash,
    title: boundary.target + " · " + issue,
    rationale: facts.result === "failure" ? facts.details.slice(0, 1170) + " · #" + hash.slice(0, 12)
      : facts.details.slice(0, 1200),
    threadId: boundary.intent === "stuck" ? boundary.target : null,
  } : null };
}

export type Finding = NonNullable<ReturnType<typeof observe>["report"]>;

// Civil time, including DST and non-integral UTC offsets. Find the next local
// morning on the minute grid without relying on the process timezone.
export function nextInspection(b: Boundary, at: number): number {
  if (b.intervalMinutes) return at + b.intervalMinutes * 60_000;
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: b.zone, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const local = (time: number) => {
    const p = Object.fromEntries(fmt.formatToParts(time).map(part => [part.type, Number(part.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!);
  };
  const today = local(at);
  const morning = Math.floor(today / DAY) * DAY + b.dailyHour! * 3_600_000;
  const target = morning > today ? morning : morning + DAY;
  let next = Math.floor(at / 60_000) * 60_000;
  for (let i = 0; i < 4; i++) {
    const diff = target - local(next);
    if (diff === 0 && next > at) return next;
    next += diff;
  }
  throw new Error("invalid_schedule");
}
