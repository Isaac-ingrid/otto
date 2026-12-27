// ADR-0032 Decision 3: Structured read endpoints (`/api/v1/status`, `/machines`, `/threads`,
// `/threads/:threadId`, `/workers`, `/artifacts/:artifactId`) with zero-secret machine projections,
// SQL-pushed filtering, and read-time defense-in-depth redaction.
import { buildMachineAccountGroups } from "./account-slots.ts";
import { ACTIVE_WORKER_STATES, type Ledger } from "./ledger.ts";
import { viewWorker, WORKSPACE_DECISION_WINDOW_MS } from "./ledger-types.ts";
import { redactSensitiveData, redactSensitiveText } from "./profiles-artifacts.ts";
import { isInQuietWindow } from "./quiet-policy.ts";
import { cardOpen, cardView } from "./workspace.ts";
import { THREAD_ID } from "./workspace-api.ts";
import {
  API_V1_POLL_INTERVAL_MS,
  json,
  parseBoundedInt,
  type StewardApiV1Deps,
} from "./api-v1.ts";

function mergedDevices(deps: StewardApiV1Deps) {
  const ledgerMachines = new Map(deps.ledger.machines.list().map((m) => [m.deviceId, m]));
  const seen = new Set<string>();
  const combined: Array<{
    deviceId: string;
    name: string;
    online: boolean;
    revoked: boolean;
    machine: ReturnType<Ledger["machines"]["list"]>[number] | null;
  }> = [];
  for (const dev of deps.listDevices()) {
    seen.add(dev.deviceId);
    const lm = ledgerMachines.get(dev.deviceId) ?? null;
    const online = !dev.revoked && Boolean(lm?.online) && deps.isDeviceOnline(dev.deviceId);
    combined.push({
      deviceId: dev.deviceId,
      name: lm?.name ?? dev.name ?? dev.deviceId,
      online,
      revoked: dev.revoked,
      machine: lm,
    });
  }
  for (const lm of ledgerMachines.values()) {
    if (seen.has(lm.deviceId)) continue;
    combined.push({
      deviceId: lm.deviceId,
      name: lm.name,
      online: Boolean(lm.online) && deps.isDeviceOnline(lm.deviceId),
      revoked: false,
      machine: lm,
    });
  }
  return combined.filter((d) => !d.revoked);
}

function countOpenNeedsYou(deps: StewardApiV1Deps, now: number): number {
  const rows = deps.ledger.outbound.decisionCards(now - WORKSPACE_DECISION_WINDOW_MS) as unknown as Array<{
    id: string;
    questionId: string | null;
    payload: string;
  }>;
  let count = 0;
  for (const rawRow of rows) {
    let parsedCard: unknown;
    try {
      parsedCard = (JSON.parse(rawRow.payload) as { card?: unknown }).card;
    } catch {
      continue;
    }
    if (cardOpen(deps.ledger, rawRow, cardView(parsedCard))) {
      count += 1;
    }
  }
  return count;
}

export function projectApiV1Worker(w: ReturnType<Ledger["workers"]["listByThread"]>[number]) {
  return {
    workerId: w.workerId,
    threadId: w.threadId,
    deviceId: w.deviceId,
    repoId: w.repoId,
    agent: w.agent,
    account: w.account ?? null,
    mode: w.mode,
    profileId: w.profileId ?? null,
    state: w.state,
    lastOutcome: w.lastOutcome,
    gateStatus: w.gateStatus ?? "none",
    repairRound: w.repairRound ?? 0,
    recipe: w.recipe ?? null,
    workerRelation: w.workerRelation ?? "relay",
    branch: w.branch,
    sessionId: w.sessionId,
    worktreeStatus: w.worktreeStatus ?? "active",
    unreachable: w.unreachable === true,
    lineageEngines: w.lineageEngines,
    requestedModel: w.requestedModel ?? null,
    modelSource: w.modelSource ?? "agent-default",
    contextPercent: w.contextPercent,
    lastEventAt: w.lastEventAt,
    createdAt: w.createdAt,
  };
}

export function handleApiV1Status(deps: StewardApiV1Deps, now: number): Response {
  const devices = mergedDevices(deps);
  const totalMachines = devices.length;
  const onlineMachines = devices.filter((d) => d.online).length;
  const activeWorkers = Number(
    deps.sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM sh_worker WHERE state IN ('starting', 'running', 'recovering', 'queued')
    `[0]?.n ?? 0,
  );
  const needsYouCount = countOpenNeedsYou(deps, now);
  const activeCooldowns = deps.ledger.cooldowns.listActive(undefined, now).length;
  const quietHoursActive = isInQuietWindow(deps.ledger.quietPolicy.get(), now);
  const autoHandoffsLast24h = deps.ledger.workers.countAutoHandoffs24h(now);
  const cursor = deps.ledger.apiEvents.headSeq();
  return json({
    onlineMachines,
    totalMachines,
    activeWorkers,
    needsYouCount,
    activeCooldowns,
    quietHoursActive,
    autoHandoffsLast24h,
    cursor,
    now,
    pollIntervalMs: API_V1_POLL_INTERVAL_MS,
  });
}

export function handleApiV1Machines(deps: StewardApiV1Deps, now: number): Response {
  const devices = mergedDevices(deps);
  const slotCounts = deps.ledger.machines.slotCountsByMachine();
  const allCooldowns = deps.ledger.cooldowns.listActive(undefined, now);
  const cooldownsByDevice = new Map<string, Map<string, { limitedUntil: number }>>();
  for (const cd of allCooldowns) {
    let perDev = cooldownsByDevice.get(cd.deviceId);
    if (!perDev) {
      perDev = new Map();
      cooldownsByDevice.set(cd.deviceId, perDev);
    }
    perDev.set(cd.scopeKey, { limitedUntil: cd.limitedUntil });
  }
  const allRepos = deps.ledger.repos.list();
  const reposByDevice = new Map<string, typeof allRepos>();
  for (const r of allRepos) {
    const list = reposByDevice.get(r.deviceId);
    if (list) list.push(r);
    else reposByDevice.set(r.deviceId, [r]);
  }

  const machines = devices.map((entry) => {
    const lm = entry.machine;
    const accountGroups = lm
      ? buildMachineAccountGroups({
          machine: lm,
          nowMs: now,
          activeSlotCounts: (devId: string, ag: string) =>
            slotCounts.active.get(`${devId}\0${ag}`) ?? new Map<string, number>(),
          parkedSlotCounts: (devId: string, ag: string) =>
            slotCounts.parked.get(`${devId}\0${ag}`) ?? new Map<string, number>(),
          scopeFor: (a) => deps.ledger.cooldowns.scopeFor(a),
          activeCooldown: (devId: string, sk: string) =>
            cooldownsByDevice.get(devId)?.get(sk) ?? null,
        })
      : [];
    const devCooldowns = allCooldowns
      .filter((cd) => cd.deviceId === entry.deviceId)
      .map((cd) => ({
        scopeKey: cd.scopeKey,
        agent: cd.agent,
        provider: cd.provider,
        limitedUntil: cd.limitedUntil,
        parkedWorkerIds: cd.parkedWorkerIds,
      }));
    const drainState = entry.online ? deps.getMachineDrainState?.(entry.deviceId) : undefined;
    return {
      deviceId: entry.deviceId,
      name: entry.name,
      online: entry.online,
      draining: Boolean(entry.online && drainState?.draining),
      drainingSince: entry.online && drainState?.draining ? (drainState.drainingSince ?? null) : null,
      inPlaceHandoff: entry.online && deps.hasInPlaceHandoffCapability(entry.deviceId),
      lastSeen: lm?.lastSeen ?? null,
      agents: lm?.agents ?? [],
      slots: lm ? { running: deps.ledger.machines.runningCount(lm.deviceId), max: lm.maxWorkers } : null,
      accountGroups,
      cooldowns: devCooldowns,
      repos: (reposByDevice.get(entry.deviceId) ?? []).map((r) => ({
        repoId: r.repoId,
        name: r.name,
        capabilityKind: r.capabilityKind,
        defaultBranch: r.defaultBranch,
        writeIsolation: r.writeIsolation,
        writeConcurrency: r.writeConcurrency,
      })),
    };
  });

  return json({
    machines,
    cooldowns: allCooldowns.map((cd) => ({
      deviceId: cd.deviceId,
      scopeKey: cd.scopeKey,
      agent: cd.agent,
      provider: cd.provider,
      limitedUntil: cd.limitedUntil,
      parkedWorkerIds: cd.parkedWorkerIds,
    })),
    cursor: deps.ledger.apiEvents.headSeq(),
    now,
  });
}

export function handleApiV1ListThreads(deps: StewardApiV1Deps, url: URL, now: number): Response {
  const stateFilter = url.searchParams.get("state")?.trim() || null;
  const projectFilter = url.searchParams.get("project")?.trim() || null;
  const includeArchivedRaw = url.searchParams.get("includeArchived");
  const includeArchived =
    stateFilter === "archived" || includeArchivedRaw === "1" || includeArchivedRaw === "true";
  const limit = parseBoundedInt(url.searchParams.get("limit"), 1, 200, 100);
  if (limit === null) return json({ error: "bad_request" }, 400);

  const allProjects = deps.ledger.projects.list({ includeArchived: true });
  const projectsById = new Map(allProjects.map((p) => [p.projectId, p]));
  let resolvedProjectId: string | null = null;
  if (projectFilter) {
    const matched = allProjects.find((p) => p.projectId === projectFilter || p.slug === projectFilter);
    resolvedProjectId = matched ? matched.projectId : "__no_matching_project__";
  }

  const activeWorkerSet = new Set<string>(ACTIVE_WORKER_STATES);
  const allThreads = deps.ledger.threads.list({ includeArchived });
  const filtered = allThreads.filter((t) => {
    if (stateFilter === "archived") {
      if (!t.archived) return false;
    } else if (stateFilter) {
      if (t.archived || t.state !== stateFilter) return false;
    }
    if (resolvedProjectId !== null && t.projectId !== resolvedProjectId) return false;
    return true;
  });

  const openQuestionCounts = new Map<string, number>();
  for (const q of deps.sql<{ threadId: string; n: number }>`
    SELECT threadId, COUNT(*) AS n FROM sh_question WHERE status = 'open' AND threadId IS NOT NULL GROUP BY threadId
  `) {
    openQuestionCounts.set(q.threadId, Number(q.n));
  }

  const workerCountsByThread = new Map<string, { total: number; active: number }>();
  for (const w of deps.sql<{ threadId: string; state: string }>`SELECT threadId, state FROM sh_worker`) {
    const prev = workerCountsByThread.get(w.threadId) ?? { total: 0, active: 0 };
    prev.total += 1;
    if (activeWorkerSet.has(w.state)) prev.active += 1;
    workerCountsByThread.set(w.threadId, prev);
  }

  const threads = filtered.slice(0, limit).map((t) => {
    const counts = workerCountsByThread.get(t.threadId) ?? { total: 0, active: 0 };
    const openQuestions = openQuestionCounts.get(t.threadId) ?? 0;
    const proj = t.projectId ? projectsById.get(t.projectId) ?? null : null;
    return {
      threadId: t.threadId,
      title: redactSensitiveText(t.title),
      goal: t.goal ? redactSensitiveText(t.goal) : t.goal,
      summary: t.summary ? redactSensitiveText(t.summary) : t.summary,
      state: t.state,
      kind: t.kind ?? "matter",
      unread: t.unread,
      archived: t.archived,
      projectId: t.projectId ?? null,
      projectSlug: proj?.slug ?? null,
      ownerRoleId: t.ownerRoleId ?? null,
      pinnedRepoId: t.pinnedRepoId ?? null,
      externalRef: t.externalRef ?? null,
      createdAt: t.createdAt,
      lastActivityAt: t.lastActivityAt,
      workerCount: counts.total,
      activeWorkerCount: counts.active,
      openQuestionCount: openQuestions,
    };
  });

  return json({
    threads,
    hasMore: filtered.length > limit,
    cursor: deps.ledger.apiEvents.headSeq(),
    now,
  });
}

export function handleApiV1ThreadDetail(
  deps: StewardApiV1Deps,
  threadId: string,
  now: number,
  includePrivate = true,
): Response {
  if (!THREAD_ID.test(threadId)) return json({ error: "bad_request" }, 400);
  const thread = deps.ledger.threads.get(threadId);
  if (!thread) return json({ error: "thread_not_found" }, 404);

  const workers = deps.ledger.workers.listByThread(threadId).map(projectApiV1Worker);
  const artifacts = deps.ledger.artifacts.listByThread(threadId).map((a) => ({
    artifactId: a.artifactId,
    workerId: a.workerId,
    kind: a.kind,
    summary: redactSensitiveText(a.summary),
    byteLength: a.byteLength,
    sha256: a.sha256,
    createdAt: a.createdAt,
    ...(a.metadata ? { metadata: redactSensitiveData(a.metadata) } : {}),
  }));
  // Review S10: push private timeline filtering (`user_instruction`, `question`) into SQL before
  // `LIMIT 100` so `read:status`-only callers still receive up to 100 public timeline entries.
  const timeline = deps.ledger.timeline
    .recent(threadId, 100, { includePrivate })
    .map((entry) => ({
      id: entry.id,
      ts: entry.ts,
      kind: entry.kind,
      text: redactSensitiveText(entry.text),
    }));
  const openQuestions = deps.sql<{
    qid: string;
    workerId: string | null;
    kind: string;
    text: string;
    askedAt: number;
  }>`
    SELECT qid, workerId, kind, text, askedAt
    FROM sh_question
    WHERE threadId = ${threadId} AND status = 'open'
    ORDER BY askedAt DESC
  `.map((q) => ({
    qid: q.qid,
    workerId: q.workerId,
    kind: q.kind,
    text: redactSensitiveText(q.text),
    askedAt: Number(q.askedAt),
  }));
  const autoHandoffs = deps.ledger.workers.listAutoHandoffsForThread(threadId, 20);
  const proj = thread.projectId ? deps.ledger.projects.get(thread.projectId) : null;

  return json({
    thread: {
      threadId: thread.threadId,
      title: redactSensitiveText(thread.title),
      goal: thread.goal ? redactSensitiveText(thread.goal) : thread.goal,
      summary: thread.summary ? redactSensitiveText(thread.summary) : thread.summary,
      state: thread.state,
      kind: thread.kind ?? "matter",
      unread: thread.unread,
      archived: thread.archived,
      projectId: thread.projectId ?? null,
      projectSlug: proj?.slug ?? null,
      ownerRoleId: thread.ownerRoleId ?? null,
      pinnedRepoId: thread.pinnedRepoId ?? null,
      externalRef: thread.externalRef ?? null,
      createdAt: thread.createdAt,
      lastActivityAt: thread.lastActivityAt,
    },
    workers,
    artifacts,
    timeline,
    openQuestions,
    autoHandoffs,
    cursor: deps.ledger.apiEvents.headSeq(),
    now,
  });
}

export function handleApiV1ListWorkers(deps: StewardApiV1Deps, url: URL, now: number): Response {
  const threadId = url.searchParams.get("threadId")?.trim() || null;
  const deviceId = url.searchParams.get("deviceId")?.trim() || null;
  const stateFilter = url.searchParams.get("state")?.trim() || null;
  const activeOnly =
    url.searchParams.get("activeOnly") === "1" || url.searchParams.get("activeOnly") === "true";
  const limit = parseBoundedInt(url.searchParams.get("limit"), 1, 200, 100);
  if (limit === null) return json({ error: "bad_request" }, 400);
  if (threadId && !THREAD_ID.test(threadId)) return json({ error: "bad_request" }, 400);

  const machineNames = new Map(deps.ledger.machines.list().map((m) => [m.deviceId, m.name]));
  const activeFlag = activeOnly ? 1 : 0;
  const rawRows = deps.sql<Record<string, unknown>>`
    SELECT * FROM sh_worker
    WHERE (${threadId} IS NULL OR threadId = ${threadId})
      AND (${deviceId} IS NULL OR deviceId = ${deviceId})
      AND (${stateFilter} IS NULL OR state = ${stateFilter})
      AND (${activeFlag} = 0 OR state IN ('starting', 'running', 'recovering', 'queued'))
    ORDER BY updatedAt DESC, createdAt DESC
    LIMIT ${limit + 1}
  `;
  const hasMore = rawRows.length > limit;
  const workers = rawRows.slice(0, limit).map((raw) => {
    const w = viewWorker(raw);
    return {
      ...projectApiV1Worker(w),
      machineName: machineNames.get(w.deviceId) ?? w.deviceId,
    };
  });

  return json({
    workers,
    hasMore,
    cursor: deps.ledger.apiEvents.headSeq(),
    now,
  });
}

export function handleApiV1ArtifactDetail(deps: StewardApiV1Deps, artifactId: string, now: number): Response {
  const art = deps.ledger.artifacts.get(artifactId);
  if (!art) return json({ error: "artifact_not_found" }, 404);
  const assets = deps.ledger.artifacts.listAssets(artifactId);
  return json({
    artifact: {
      artifactId: art.artifactId,
      threadId: art.threadId,
      workerId: art.workerId,
      kind: art.kind,
      baseSha: art.baseSha,
      headSha: art.headSha,
      summary: redactSensitiveText(art.summary),
      files: art.files,
      ...(art.metadata ? { metadata: redactSensitiveData(art.metadata) } : {}),
      content: redactSensitiveText(art.content),
      byteLength: art.byteLength,
      sha256: art.sha256,
      createdAt: art.createdAt,
    },
    assets,
    cursor: deps.ledger.apiEvents.headSeq(),
    now,
  });
}
