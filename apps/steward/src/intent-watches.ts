import type { CoreLedger, LedgerSql, WakeRow } from "./ledger.ts";
import { nextInspection, observe, type Boundary, type Facts, type Finding,
  type Observation } from "./inspection.ts";
import { parsePrUrl } from "./pr-evidence.ts";
import { roleCoversRepo } from "./role-templates.ts";

type Watch = {
  watchId: string;
  boundaryJson: string;
  status: "draft" | "active" | "paused" | "revoked" | "dead";
  createdAt: number;
  confirmedAt: number | null;
  owner: string;
  nextAt: number | null;
  operationId: string | null;
  conclusion: string | null;
  reportJson: string | null;
};
export class WatchError extends Error {}
const invalid = (): never => { throw new WatchError("invalid_watch"); };
function boundary(raw: Record<string, unknown>): Boundary {
  const { intent, target, zone, roleId = null, probe = null, deviceId = null } = raw;
  if (intent !== "pr" && intent !== "repo" && intent !== "stuck" && intent !== "progress") return invalid();
  if (typeof target !== "string" || !target || target.length > 300 ||
      typeof zone !== "string" || !zone || zone.length > 80 ||
      (roleId !== null && (typeof roleId !== "string" || !roleId))) return invalid();
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); } catch { return invalid(); }
  if (intent === "pr" && parsePrUrl(target)?.url !== target) return invalid();
  if (intent === "repo") {
    if (typeof probe !== "string" || !/^[A-Za-z0-9._-]{1,80}$/.test(probe) ||
        typeof deviceId !== "string" || !deviceId) return invalid();
  } else if (probe !== null || deviceId !== null) return invalid();
  const daily = intent === "repo" || intent === "progress";
  return { intent, target, zone, roleId, probe: probe as string | null, deviceId: deviceId as string | null,
    subjectKey: intent === "repo" ? JSON.stringify([intent, target, deviceId, probe]) : intent + ":" + target,
    intervalMinutes: daily ? null : 15, dailyHour: daily ? 9 : null,
    access: "read-only", delivery: "suggestions-only", modelTokens: 0 };
}

export function inScope(l: CoreLedger, b: Boundary): boolean {
  const role = b.roleId ? l.roles.get(b.roleId) : null;
  if (b.roleId && role?.status !== "active") return false;
  const allowed = (ids: string[]) => !role || role.scopeMode === "all_repos" ||
    (ids.length > 0 && ids.every(id => roleCoversRepo(role, id)));
  if (b.intent === "pr") {
    const pr = parsePrUrl(b.target);
    return !!pr && allowed(l.repos.resolveBySlug(pr.owner + "/" + pr.repo));
  }
  if (b.intent === "repo") return allowed([b.target]) && !!l.repos.get(b.target, b.deviceId!) &&
    !!l.machines.get(b.deviceId!)?.approvedProbes?.includes(b.probe!);
  if (b.intent === "progress") {
    const project = l.projects.get(b.target);
    return !!project && project.status !== "archived" && (!role || role.scopeMode === "all_repos");
  }
  const thread = l.threads.get(b.target);
  if (!thread || thread.archived || thread.archiving) return false;
  const ids = l.threads.repoIds(b.target);
  if (thread.pinnedRepoId) ids.push(thread.pinnedRepoId);
  return allowed(ids);
}

export function createIntentStore(sql: LedgerSql, now: () => number, l: CoreLedger) {
  const get = (id: string) => sql<Watch>`SELECT * FROM sh_intent_watch WHERE watchId = ${id}`[0];
  const observation = (id: string) =>
    sql<Observation>`SELECT * FROM sh_watch_observation WHERE watchId = ${id}`[0] ?? null;

  function closeFinding(w: Watch) {
    if (!w.reportJson) return;
    const { suggestionId } = JSON.parse(w.reportJson);
    if (suggestionId) sql`UPDATE sh_role_suggestion SET status = 'dismissed', quietUntil = 0,
        snoozedUntil = NULL, decidedAt = ${now()} WHERE suggestionId = ${suggestionId}
        AND provenance = ${"inspection:" + w.watchId} AND status IN ('pending','snoozed')`;
    sql`UPDATE sh_intent_watch SET reportJson = NULL WHERE watchId = ${w.watchId}`;
  }

  return {
    list() {
      return sql<Watch>`SELECT * FROM sh_intent_watch WHERE status IN ('active','paused','dead')
          ORDER BY createdAt DESC`.map(w => ({
        watchId: w.watchId, status: w.status, boundary: JSON.parse(w.boundaryJson) as Boundary,
        nextAt: w.nextAt, conclusion: w.conclusion, observation: observation(w.watchId),
        report: w.reportJson && !JSON.parse(w.boundaryJson).roleId ? JSON.parse(w.reportJson) as Finding : null,
      }));
    },
    action(actor: string, raw: Record<string, unknown>): { watchId: string; boundary?: Boundary } {
      if (!/^user:\S+$/.test(actor)) return invalid();
      const { action, watchId } = raw;
      return l.tx(() => {
        const at = now();
        if (action === "preview") {
          if (Object.keys(raw).some(k => !["action","intent","target","zone","roleId","probe","deviceId","replaceId"].includes(k))) return invalid();
          const b = boundary(raw);
          if (raw.replaceId !== undefined) {
            const old = typeof raw.replaceId === "string" && get(raw.replaceId);
            if (!old || old.status === "draft" || old.status === "revoked") return invalid();
            b.replaces = { watchId: old.watchId, status: old.status };
          }
          if (!inScope(l, b)) return invalid();
          const id = "iw_" + crypto.randomUUID();
          sql`DELETE FROM sh_intent_watch WHERE status = 'draft' AND createdAt <= ${at - 900_000}`;
          sql`INSERT INTO sh_intent_watch (watchId,boundaryJson,status,createdAt,owner)
              VALUES (${id},${JSON.stringify(b)},'draft',${at},${actor})`;
          return { watchId: id, boundary: b };
        }
        if (typeof watchId !== "string" || Object.keys(raw).some(k => k !== "watchId" && k !== "action")) return invalid();
        const w = get(watchId);
        if (!w || w.status === "revoked") return invalid();
        if (action === "confirm") {
          if (w.status !== "draft" || w.owner !== actor || w.createdAt + 900_000 <= at) return invalid();
          const b: Boundary = JSON.parse(w.boundaryJson);
          if (!inScope(l, b)) return invalid();
          if (b.replaces) {
            const old = get(b.replaces.watchId);
            if (!old || old.status !== b.replaces.status) return invalid();
            closeFinding(old);
            sql`UPDATE sh_intent_watch SET status = 'revoked', operationId = NULL, nextAt = NULL WHERE watchId = ${old.watchId}`;
            sql`UPDATE sh_watch_observation SET observationState = 'stale', observedSince = NULL WHERE watchId = ${old.watchId}`;
          }
          const next = b.dailyHour === null ? at : nextInspection(b, at);
          sql`UPDATE sh_intent_watch SET status = 'active', confirmedAt = ${at}, nextAt = ${next}
              WHERE watchId = ${watchId}`;
        } else if (action === "pause" || action === "revoke") {
          if (w.status === "draft" || (action === "pause" && w.status !== "active")) return invalid();
          if (action === "revoke") closeFinding(w);
          sql`UPDATE sh_intent_watch SET status = ${action === "pause" ? "paused" : "revoked"},
              nextAt = NULL, operationId = NULL WHERE watchId = ${watchId}`;
          sql`UPDATE sh_watch_observation SET observationState = 'stale', observedSince = NULL WHERE watchId = ${watchId}`;
        } else return invalid();
        return { watchId };
      });
    },
    active() { return !!sql`SELECT 1 FROM sh_intent_watch WHERE status = 'active' LIMIT 1`.length; },
    queue(): number {
      return l.tx(() => {
        const due = sql<Watch>`SELECT * FROM sh_intent_watch WHERE status = 'active' AND nextAt <= ${now()}
          AND operationId IS NULL ORDER BY nextAt LIMIT 4`;
        for (const w of due) {
          const source = "inspection:" + w.watchId;
          const operationId = source + ":" + w.nextAt;
          l.wakes.queue("event", operationId, "", { operationId, relaySource: source });
          sql`UPDATE sh_intent_watch SET operationId = ${operationId} WHERE watchId = ${w.watchId}`;
        }
        return due.length;
      });
    },
    current(wake: WakeRow) {
      return sql<Watch>`SELECT w.* FROM sh_intent_watch w JOIN sh_wake q ON w.operationId = q.operationId
        WHERE w.status = 'active' AND q.status = 'pending' AND q.id = ${wake.id}
          AND q.leaseToken = ${wake.leaseToken ?? null}
          AND q.relaySource = 'inspection:' || w.watchId`[0];
    },
    expired(wake: WakeRow) { return (wake.leaseExpiresAt ?? 0) <= now(); },
    local(b: Boundary, live: (id: string) => boolean): Facts {
      if (b.intent === "progress") {
        // No report bodies, notes or private context. Report IDs distinguish new
        // inbound reports even when the resulting Thread state is unchanged.
        const rows = sql<{threadId: string; title: string; state: string; eventId: number | null}>`
          SELECT t.threadId, t.title, t.state,
            (SELECT MAX(id) FROM sh_timeline WHERE threadId = t.threadId AND kind IN ('report','started')) AS eventId
          FROM sh_thread t WHERE projectId = ${b.target} AND archived = 0 ORDER BY t.threadId`;
        return { state: "observed", revision: b.target, result: "progress",
          payload: rows, details: rows.map(r => r.title + " · " + r.state).join("\n").slice(0,1200) || b.target };
      }
      if (b.intent !== "stuck") return { state: "unconfigured" };
      const rows = sql<{workerId:string; deviceId:string; state:string; lastEventAt:number; lastProgress:string; gap:string|null}>`
        SELECT workerId,deviceId,state,lastEventAt,lastProgress,lastEventGapJson AS gap
        FROM sh_worker WHERE threadId = ${b.target} AND state IN ('running','starting','recovering','queued')
        ORDER BY workerId`;
      for (const w of rows) {
        if (!live(w.deviceId)) return { state: "offline" };
        if (w.gap) return { state: "stale" };
      }
      const waiting = sql`SELECT 1 FROM sh_thread_dep WHERE threadId = ${b.target} AND status = 'blocking' LIMIT 1`.length ||
        sql`SELECT 1 FROM sh_agent_cooldown c, json_each(c.parkedWorkerIdsJson) p JOIN sh_worker w ON w.workerId = p.value
          WHERE w.threadId = ${b.target} AND c.limitedUntil > ${now()} LIMIT 1`.length;
      const result = waiting ? "waiting" : rows.length ? "running" : "idle";
      return { state: "observed", revision: b.target, result, payload: rows,
        details: rows.map(r => r.workerId + " · " + r.state).join(", ") || result,
        ...(result === "running" ? { threshold: { key: "stalled7d", days: 7 } } : {}) };
    },
    save(w: Watch, b: Boundary, facts: Facts, hash: string | null, publish: (f: Finding) => void) {
      const at = now();
      const { row: r, report, changed } = observe(w.watchId, b, observation(w.watchId), w.conclusion, facts, hash, at);
      sql`INSERT OR REPLACE INTO sh_watch_observation (watchId,subjectKey,revision,observationState,
        fingerprint,observedSince,observedAt,lastSuccessfulAt,lastThresholdKey,lastNotifiedFingerprint)
        VALUES (${r.watchId},${r.subjectKey},${r.revision},${r.observationState},${r.fingerprint},
          ${r.observedSince},${r.observedAt},${r.lastSuccessfulAt},${r.lastThresholdKey},${r.lastNotifiedFingerprint})`;
      if (facts.state === "observed") {
        sql`UPDATE sh_intent_watch SET conclusion = ${facts.result} WHERE watchId = ${w.watchId}`;
        if (changed || report) closeFinding(w);
        if (report && (b.intent !== "stuck" || !l.isThreadTakenOver(b.target))) publish(report);
      }
    },
    record(w: Watch, b: Boundary, finding: Finding) {
      const provenance = "inspection:" + w.watchId;
      if (b.roleId) {
        const { outcome, suggestion } = l.roleSuggestions.record({
          ...finding, roleId: b.roleId, provenance, severity: "info",
          dedupeKey: provenance + ":" + finding.issueKey + ":" + finding.subjectRevision,
        });
        if (outcome === "suppressed_cooldown") return;
        sql`UPDATE sh_intent_watch SET reportJson = ${JSON.stringify({ suggestionId: suggestion.suggestionId })}
          WHERE watchId = ${w.watchId}`;
      } else {
        sql`UPDATE sh_intent_watch SET reportJson = ${JSON.stringify(finding)} WHERE watchId = ${w.watchId}`;
      }
    },
    finish(wake: WakeRow, w: Watch, b: Boundary, failed: boolean) {
      if (failed) {
        if (l.wakes.fail(wake.id, wake.leaseToken!, "inspection_error").dead) {
          sql`UPDATE sh_intent_watch SET status = 'dead', nextAt = NULL WHERE watchId = ${w.watchId}`;
        }
      } else {
        l.wakes.markSubmitted(wake.id, wake.leaseToken!);
        sql`UPDATE sh_intent_watch SET operationId = NULL, nextAt = ${nextInspection(b, now())} WHERE watchId = ${w.watchId}`;
      }
    },
  };
}
