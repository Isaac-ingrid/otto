// ADR-0025 Owner Workflow Slice 2: read-time PR/MR dependency observer attribution across
// `sh_pr_watch`, `sh_inbound_source`, `sh_skipped_event`, `sh_thread`, `sh_timeline`, and `sh_wake`,
// plus idempotent `watch_pr_until_merged` Control Plane recovery helper.
import { normalizePrUrl, resolveCanonicalPrRef, ulid } from "@isaac2ingrid/protocol";
import type { ThreadDepRow } from "./ledger-thread-deps.ts";
import type { LedgerSql } from "./ledger-types.ts";
import type { Ledger } from "./ledger.ts";
import { parsePrUrl } from "./pr-evidence.ts";
import { PrWatchInputError, type PrWatchRow } from "./pr-watch.ts";
import { WorkspaceError } from "./workspace.ts";

export interface PrDepWatchSource {
  state: "watching_merged" | "ci_only" | "inactive" | "none";
  watchId: string | null;
  threadId: string | null;
  checkedAt: number | null;
  expiresAt: number | null;
  inactiveReason: "expired" | "cancelled" | "completed" | null;
}

export interface PrDepWebhookSource {
  state: "observed" | "configured_unconfirmed" | "paused" | "unconfigured";
  pausedUntil: number | null;
  lastObservedAt: number | null;
}

export interface PrDepObserverView {
  platform: "github" | "gitlab" | "unknown";
  rawRef: string;
  canonicalRef: string | null;
  displayRef: string;
  prUrl: string | null;
  isLegacyHostlessGitlab: boolean;
  watch: PrDepWatchSource;
  webhook: PrDepWebhookSource;
  hasActiveObserver: boolean;
  hasConfirmedObserver: boolean;
  canWatchUntilMerged: boolean;
}

interface ParsedEdgeRef {
  platform: "github" | "gitlab" | "unknown";
  rawRef: string;
  canonicalRef: string | null;
  displayRef: string;
  prUrl: string | null;
  isLegacyHostlessGitlab: boolean;
}

export function parseEdgePrRef(raw: string | null | undefined): ParsedEdgeRef {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const canonical = resolveCanonicalPrRef(trimmed.toLowerCase());
  if (canonical?.startsWith("github:")) {
    const m = /^github:([^#]+)#pr:(\d+)$/.exec(canonical);
    if (m) {
      return {
        platform: "github", rawRef: trimmed, canonicalRef: canonical, displayRef: `${m[1]}#${m[2]}`,
        prUrl: `https://github.com/${m[1]}/pull/${m[2]}`, isLegacyHostlessGitlab: false,
      };
    }
  }
  if (canonical?.startsWith("gitlab://")) {
    const m = /^gitlab:\/\/([^/]+)\/(.+)!(\d+)$/.exec(canonical);
    if (m) {
      return {
        platform: "gitlab", rawRef: trimmed, canonicalRef: canonical, displayRef: `${m[1]}/${m[2]}!${m[3]}`,
        prUrl: `https://${m[1]}/${m[2]}/-/merge_requests/${m[3]}`, isLegacyHostlessGitlab: false,
      };
    }
  }
  if (trimmed.toLowerCase().startsWith("gitlab:") && !trimmed.toLowerCase().startsWith("gitlab://")) {
    return {
      platform: "gitlab", rawRef: trimmed, canonicalRef: null,
      displayRef: trimmed.slice("gitlab:".length), prUrl: null, isLegacyHostlessGitlab: true,
    };
  }
  return {
    platform: "unknown", rawRef: trimmed, canonicalRef: canonical,
    displayRef: trimmed || "unknown", prUrl: null, isLegacyHostlessGitlab: false,
  };
}

function refFromWebhookEventKey(eventKey: string): string | null {
  const lower = eventKey.trim().toLowerCase();
  const gh = /^github:pr(?:_[a-z]+)?_?:([^#]+)#(\d+):/.exec(lower);
  if (gh) return `github:${gh[1]}#pr:${gh[2]}`;
  if (lower.startsWith("gitlab:mr:gitlab://")) {
    const rest = lower.slice("gitlab:mr:".length);
    const bangIdx = rest.indexOf("!");
    if (bangIdx > 0) {
      const afterBang = rest.slice(bangIdx + 1);
      const colonIdx = afterBang.indexOf(":");
      const candidate = colonIdx > 0 ? rest.slice(0, bangIdx + 1 + colonIdx) : rest;
      return resolveCanonicalPrRef(candidate);
    }
  }
  return null;
}

function escapeSqlLikeCaret(raw: string): string {
  return raw.replace(/[\^%_]/g, (ch) => `^${ch}`);
}

interface TargetSqlPatterns {
  keyExactLike: string;
  keyAltLike: string;
  jsonUrlQuoteLike: string;
  jsonUrlSlashLike: string;
  jsonUrlQueryLike: string;
  wakeLineLike: string;
  extRefLower: string | null;
}

function buildTargetSqlPatterns(canonicalRef: string): TargetSqlPatterns | null {
  if (canonicalRef.startsWith("github:")) {
    const m = /^github:([^#]+)#pr:(\d+)$/.exec(canonicalRef);
    if (!m) return null;
    const slugEsc = escapeSqlLikeCaret(m[1]!);
    const base = `https://github.com/${slugEsc}/pull/${m[2]}`;
    return {
      keyExactLike: `github:pr%:${slugEsc}#${m[2]}:%`,
      keyAltLike: `%\"eventkey\":\"github:pr%:${slugEsc}#${m[2]}:%`,
      jsonUrlQuoteLike: `%${base}\"%`,
      jsonUrlSlashLike: `%${base}/%`,
      jsonUrlQueryLike: `%${base}?%`,
      wakeLineLike: `%${base}\n%`,
      extRefLower: canonicalRef,
    };
  }
  if (canonicalRef.startsWith("gitlab://")) {
    const m = /^gitlab:\/\/([^/]+)\/(.+)!(\d+)$/.exec(canonicalRef);
    if (!m) return null;
    const hostEsc = escapeSqlLikeCaret(m[1]!);
    const pathEsc = escapeSqlLikeCaret(m[2]!);
    const baseDash = `https://${hostEsc}/${pathEsc}/-/merge_requests/${m[3]}`;
    const basePlain = `https://${hostEsc}/${pathEsc}/merge_requests/${m[3]}`;
    return {
      keyExactLike: `gitlab:mr:gitlab://${hostEsc}/${pathEsc}!${m[3]}:%`,
      keyAltLike: `gitlab:mr:${pathEsc}!${m[3]}:%`,
      jsonUrlQuoteLike: `%${baseDash}\"%`,
      jsonUrlSlashLike: `%${basePlain}\"%`,
      jsonUrlQueryLike: `%${baseDash}?%`,
      wakeLineLike: `%https://${hostEsc}/${pathEsc}/%merge_requests/${m[3]}\n%`,
      extRefLower: null,
    };
  }
  return null;
}

export function inspectBlockingPrEdgeObservers(input: {
  sql: LedgerSql;
  edges: ReadonlyArray<Pick<ThreadDepRow, "edgeId" | "satisfyOn" | "satisfyRef" | "status">>;
  nowMs: number;
}): Map<string, PrDepObserverView> {
  const { sql, edges, nowMs } = input;
  const result = new Map<string, PrDepObserverView>();
  const targets = edges.filter(
    (e) => e.status === "blocking" && e.satisfyOn === "pr_merged" && Boolean(e.satisfyRef),
  );
  if (targets.length === 0) return result;

  const hasTable = (name: string): boolean =>
    sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}`.length > 0;

  interface WatchCand {
    id: string;
    threadId: string;
    status: string;
    createdAt: number;
    expiresAt: number;
    checkedAt: number | null;
    watchGoal: string;
  }
  const watchesByRef = new Map<string, WatchCand[]>();
  if (hasTable("sh_pr_watch")) {
    const rows = sql<{
      id: string; threadId: string; url: string; status: string; createdAt: number;
      expiresAt: number; checkedAt: number | null; watchGoal: string | null;
    }>`
      SELECT id, threadId, url, status, createdAt, expiresAt, checkedAt, watchGoal
      FROM sh_pr_watch ORDER BY createdAt DESC
    `;
    for (const row of rows) {
      const norm = normalizePrUrl(row.url);
      if (!norm) continue;
      const entry: WatchCand = {
        id: row.id, threadId: row.threadId, status: row.status,
        createdAt: Number(row.createdAt), expiresAt: Number(row.expiresAt),
        checkedAt: typeof row.checkedAt === "number" ? row.checkedAt : null,
        watchGoal: row.watchGoal === "merged" ? "merged" : "ci_pass",
      };
      const list = watchesByRef.get(norm);
      if (list) list.push(entry);
      else watchesByRef.set(norm, [entry]);
    }
  }

  const sources = new Map<string, { configured: boolean; pausedUntil: number | null }>();
  if (hasTable("sh_inbound_source")) {
    for (const row of sql<{ source: string; secretEnc: string; pausedUntil: number | null }>`
      SELECT source, secretEnc, pausedUntil FROM sh_inbound_source
    `) {
      sources.set(row.source, {
        configured: typeof row.secretEnc === "string" && row.secretEnc.length > 0,
        pausedUntil: typeof row.pausedUntil === "number" ? row.pausedUntil : null,
      });
    }
  }

  const neededCanonicals = new Set<string>();
  for (const edge of targets) {
    const parsed = parseEdgePrRef(edge.satisfyRef);
    if (parsed.canonicalRef) neededCanonicals.add(parsed.canonicalRef);
  }

  const observedAtByRef = new Map<string, number>();
  const recordObs = (ref: string | null | undefined, ts: number) => {
    if (!ref || !neededCanonicals.has(ref) || !Number.isFinite(ts) || ts <= 0) return;
    const prev = observedAtByRef.get(ref) ?? 0;
    if (ts > prev) observedAtByRef.set(ref, ts);
  };

  const hasSkipped = hasTable("sh_skipped_event");
  const hasThread = hasTable("sh_thread");
  const hasTimeline = hasTable("sh_timeline");
  const hasWake = hasTable("sh_wake");

  for (const canonicalRef of neededCanonicals) {
    const pat = buildTargetSqlPatterns(canonicalRef);
    if (!pat) continue;

    if (hasSkipped) {
      const skipped = sql<{ payloadJson: string; receivedAt: number; eventKey: string }>`
        SELECT payloadJson, receivedAt, eventKey FROM sh_skipped_event
        WHERE LOWER(eventKey) LIKE ${pat.keyExactLike} ESCAPE '^'
           OR LOWER(payloadJson) LIKE ${pat.jsonUrlQuoteLike} ESCAPE '^'
           OR LOWER(payloadJson) LIKE ${pat.jsonUrlSlashLike} ESCAPE '^'
           OR LOWER(payloadJson) LIKE ${pat.jsonUrlQueryLike} ESCAPE '^'
        ORDER BY receivedAt DESC LIMIT 25
      `;
      for (const row of skipped) {
        const ts = Number(row.receivedAt);
        recordObs(refFromWebhookEventKey(row.eventKey), ts);
        try {
          const p = JSON.parse(row.payloadJson) as { depSignal?: { ref?: unknown }; url?: unknown; externalRef?: unknown };
          if (typeof p.depSignal?.ref === "string") recordObs(resolveCanonicalPrRef(p.depSignal.ref.toLowerCase()), ts);
          if (typeof p.url === "string") recordObs(normalizePrUrl(p.url), ts);
          if (typeof p.externalRef === "string" && p.externalRef.toLowerCase().startsWith("github:")) {
            recordObs(resolveCanonicalPrRef(p.externalRef.toLowerCase()), ts);
          }
        } catch {
          // Ignore malformed skipped payload.
        }
      }
    }

    if (hasThread && pat.extRefLower) {
      for (const row of sql<{ externalRef: string; createdAt: number }>`
        SELECT externalRef, createdAt FROM sh_thread
        WHERE LOWER(externalRef) = ${pat.extRefLower}
      `) {
        recordObs(resolveCanonicalPrRef(row.externalRef.toLowerCase()), Number(row.createdAt ?? 0));
      }
    }

    if (hasTimeline) {
      const notes = sql<{ ts: number; refs: string | null }>`
        SELECT ts, refs FROM sh_timeline
        WHERE kind = 'note'
          AND (
            LOWER(refs) LIKE ${pat.jsonUrlQuoteLike} ESCAPE '^'
            OR LOWER(refs) LIKE ${pat.jsonUrlSlashLike} ESCAPE '^'
            OR LOWER(refs) LIKE ${pat.jsonUrlQueryLike} ESCAPE '^'
            OR LOWER(refs) LIKE ${pat.keyAltLike} ESCAPE '^'
          )
        ORDER BY id DESC LIMIT 25
      `;
      for (const row of notes) {
        if (!row.refs) continue;
        try {
          const parsed = JSON.parse(row.refs) as { eventKey?: unknown; url?: unknown };
          const ts = Number(row.ts);
          if (typeof parsed.eventKey === "string") recordObs(refFromWebhookEventKey(parsed.eventKey), ts);
          if (typeof parsed.url === "string") recordObs(normalizePrUrl(parsed.url), ts);
        } catch {
          // Ignore malformed timeline refs.
        }
      }
    }

    if (hasWake) {
      const wakes = sql<{ createdAt: number; dedupeKey: string | null; text: string }>`
        SELECT createdAt, dedupeKey, text FROM sh_wake
        WHERE kind = 'event'
          AND (
            LOWER(COALESCE(dedupeKey, '')) LIKE ${`webhook:${pat.keyExactLike}`} ESCAPE '^'
            OR (LOWER(text) || char(10)) LIKE ${pat.wakeLineLike} ESCAPE '^'
          )
        ORDER BY createdAt DESC LIMIT 25
      `;
      for (const row of wakes) {
        const ts = Number(row.createdAt);
        if (row.dedupeKey?.startsWith("webhook:")) recordObs(refFromWebhookEventKey(row.dedupeKey.slice("webhook:".length)), ts);
        const urlMatch = /(?:链接|URL)：(https:\/\/\S+)/i.exec(row.text);
        if (urlMatch?.[1]) recordObs(normalizePrUrl(urlMatch[1]), ts);
      }
    }
  }

  for (const edge of targets) {
    const parsed = parseEdgePrRef(edge.satisfyRef);
    const cands = parsed.canonicalRef ? (watchesByRef.get(parsed.canonicalRef) ?? []) : [];
    const activeMerged = cands.find((w) => w.status === "active" && w.expiresAt > nowMs && w.watchGoal === "merged");
    const activeCi = !activeMerged ? cands.find((w) => w.status === "active" && w.expiresAt > nowMs) : undefined;
    const latestInactive = !activeMerged && !activeCi ? cands[0] : undefined;

    const watch: PrDepWatchSource = activeMerged
      ? { state: "watching_merged", watchId: activeMerged.id, threadId: activeMerged.threadId, checkedAt: activeMerged.checkedAt, expiresAt: activeMerged.expiresAt, inactiveReason: null }
      : activeCi
        ? { state: "ci_only", watchId: activeCi.id, threadId: activeCi.threadId, checkedAt: activeCi.checkedAt, expiresAt: activeCi.expiresAt, inactiveReason: null }
        : latestInactive
          ? {
              state: "inactive", watchId: latestInactive.id, threadId: latestInactive.threadId,
              checkedAt: latestInactive.checkedAt, expiresAt: latestInactive.expiresAt,
              inactiveReason: latestInactive.status === "cancelled" ? "cancelled" : latestInactive.status === "completed" ? "completed" : "expired",
            }
          : { state: "none", watchId: null, threadId: null, checkedAt: null, expiresAt: null, inactiveReason: null };

    const srcCfg = parsed.platform !== "unknown" ? sources.get(parsed.platform) : undefined;
    const lastObs = parsed.canonicalRef ? (observedAtByRef.get(parsed.canonicalRef) ?? null) : null;
    const webhook: PrDepWebhookSource = !srcCfg || !srcCfg.configured
      ? { state: "unconfigured", pausedUntil: null, lastObservedAt: null }
      : srcCfg.pausedUntil !== null && srcCfg.pausedUntil > nowMs
        ? { state: "paused", pausedUntil: srcCfg.pausedUntil, lastObservedAt: lastObs }
        : lastObs !== null && !parsed.isLegacyHostlessGitlab
          ? { state: "observed", pausedUntil: null, lastObservedAt: lastObs }
          : { state: "configured_unconfirmed", pausedUntil: null, lastObservedAt: null };

    const hasWatchMerged = watch.state === "watching_merged";
    const hasUnpausedWebhook =
      !parsed.isLegacyHostlessGitlab && (webhook.state === "observed" || webhook.state === "configured_unconfirmed");
    result.set(edge.edgeId, {
      platform: parsed.platform, rawRef: parsed.rawRef, canonicalRef: parsed.canonicalRef,
      displayRef: parsed.displayRef, prUrl: parsed.prUrl, isLegacyHostlessGitlab: parsed.isLegacyHostlessGitlab,
      watch, webhook,
      hasActiveObserver: !parsed.isLegacyHostlessGitlab && (hasWatchMerged || hasUnpausedWebhook),
      hasConfirmedObserver: !parsed.isLegacyHostlessGitlab && (hasWatchMerged || webhook.state === "observed"),
      canWatchUntilMerged: parsed.platform === "github" && Boolean(parsed.prUrl) && !hasWatchMerged,
    });
  }
  return result;
}

export async function watchPrUntilMergedForControlPlane(
  deps: {
    ledger: Ledger;
    listPrWatches: () => PrWatchRow[];
    createPrWatch?: (input: { id: string; threadId: string; url: string; watchGoal?: "ci_pass" | "merged" }) => PrWatchRow;
    armPrWatches?: () => Promise<void>;
  },
  id: string,
  body: Record<string, unknown>,
): Promise<{ ok: true; id: string; watch: PrWatchRow; reused: boolean }> {
  const { threadId, prUrl } = body;
  if (typeof threadId !== "string" || !/^[\w-]{1,128}$/.test(threadId)) throw new WorkspaceError("bad_request", 400);
  if (typeof prUrl !== "string" || !prUrl.trim() || prUrl.length > 512) throw new WorkspaceError("bad_request", 400);
  const thread = deps.ledger.threads.get(threadId);
  if (!thread) throw new WorkspaceError("thread_not_found", 404);
  if (thread.archived || thread.archiving) throw new WorkspaceError("thread_archived", 409);
  const parsedTarget = parsePrUrl(prUrl.trim());
  const canonicalRef = normalizePrUrl(prUrl.trim());
  if (!parsedTarget || !canonicalRef || !canonicalRef.startsWith("github:")) {
    throw new WorkspaceError("unsupported_pr_watch_target", 400);
  }
  if (!deps.createPrWatch) throw new WorkspaceError("pr_watch_unavailable", 503);
  const nowMs = Date.now();
  const existingMerged = deps.listPrWatches().find(
    (w) => w.status === "active" && w.expiresAt > nowMs && (w.watchGoal ?? "ci_pass") === "merged" && normalizePrUrl(w.url) === canonicalRef,
  );
  if (existingMerged) {
    await deps.armPrWatches?.();
    return { ok: true, id, watch: existingMerged, reused: true };
  }
  let watch: PrWatchRow;
  try {
    watch = deps.createPrWatch({ id: `depw_${ulid().toLowerCase().slice(0, 22)}`, threadId, url: parsedTarget.url, watchGoal: "merged" });
  } catch (err) {
    if (err instanceof PrWatchInputError) throw new WorkspaceError(err.message, err.message === "active_watch_limit" ? 409 : 400);
    throw err;
  }
  await deps.armPrWatches?.();
  return { ok: true, id, watch, reused: false };
}
