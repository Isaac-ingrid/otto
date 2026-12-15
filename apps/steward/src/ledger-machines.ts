// Machine, repository, offline-dispatch, cooldown, and inbound-source ledger stores.
import {
  AgentAccountSummarySchema,
  ulid,
  capabilityOf,
  normalizeRemoteSlug,
  REPO_SKILL_HELLO_MAX_ITEMS,
  RepoSkillBriefSchema,
  type AgentAccountSummary,
  type AgentModelCatalog,
  type HelloMessage,
  type RepoSkillBrief,
  type RepoSkillSummary,
} from "@isaac2ingrid/protocol";
import {
  compareSlotsForSelection,
  effectiveSlotsForAgent,
  isAccountSlotReady,
  normalizeSlotName,
  pickAccountSlot,
  type AccountSlotMachineLike,
} from "./account-slots.ts";
import type { StartWorkerInput } from "./dispatch.ts";
import type { createMachineStatus } from "./machine-status.ts";
import {
  ACTIVE_WORKER_STATES,
  jsonOrNull,
  toStoredSkillBrief,
  viewMachine,
  viewRepoSummary,
  type LedgerSql,
  type MachineDiagnostic,
  type MachineRow,
  type OfflineDispatchRow,
  type RepoContextRow,
  type RepoSummaryRow,
  type WorkerRow,
} from "./ledger-types.ts";

export interface MachineRepoStoresDeps {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  machineStatus: ReturnType<typeof createMachineStatus>;
  getWorker: (workerId: string) => WorkerRow | null;
  recordModelObservations: (workerId: string, values: { launchObservedModel?: unknown; lastObservedModel?: unknown }) => void;
  timelineAdd: (threadId: string | null, kind: string, text: string, refs: Record<string, unknown> | null) => void;
}

function sanitizeAccountSummaries(accounts: readonly unknown[] | undefined): AgentAccountSummary[] {
  if (!accounts || accounts.length === 0) return [];
  const valid: AgentAccountSummary[] = [];
  for (const item of accounts) {
    const parsed = AgentAccountSummarySchema.safeParse(item);
    if (parsed.success) valid.push(parsed.data);
  }
  return valid;
}

export function createMachineRepoStores(deps: MachineRepoStoresDeps) {
  const { sql, tx, now, machineStatus, getWorker, recordModelObservations, timelineAdd } = deps;

  function recordRepository(deviceId: string, repo: HelloMessage["repos"][number]): void {
    const capability = capabilityOf(repo);
    const capabilityKind = repo.capabilityKind ?? capability.kind;
    const defaultBranch = capability.kind === "git" ? capability.defaultBranch : null;
    const remote = capability.kind === "git" ? capability.remote : null;
    const writeIsolation =
      capabilityKind === "plain"
        ? "in-place"
        : repo.writePolicy?.isolation === "in-place"
          ? "in-place"
          : "worktree";
    const writeConcurrency =
      repo.writePolicy?.concurrency === "serial"
        ? "serial"
        : repo.writePolicy?.concurrency === "parallel"
          ? "parallel"
          : capabilityKind === "plain"
            ? "serial"
            : "parallel";
    const hasSetupHook = repo.hasSetupHook === true ? 1 : 0;
    const hasArchiveHook = repo.hasArchiveHook === true ? 1 : 0;
    const approved = (hasSetupHook === 1 || hasArchiveHook === 1) && repo.approved === true ? 1 : 0;
    const projectApproved = repo.projectApproved === true ? 1 : 0;
    const briefs = (repo.skills ?? [])
      .slice(0, REPO_SKILL_HELLO_MAX_ITEMS)
      .map(toStoredSkillBrief)
      .filter((b): b is RepoSkillBrief => b !== null);
    sql`
      INSERT OR REPLACE INTO sh_repo (
        repoId, deviceId, name, path, defaultBranch, remote,
        capabilityKind, writeIsolation, writeConcurrency, hasSetupHook, hasArchiveHook, approved,
        projectApproved, skillIndexJson, updatedAt
      )
      VALUES (
        ${repo.repoId}, ${deviceId}, ${repo.name}, ${repo.path}, ${defaultBranch ?? repo.defaultBranch ?? ""}, ${remote ?? repo.remote ?? ""},
        ${capabilityKind}, ${writeIsolation}, ${writeConcurrency}, ${hasSetupHook}, ${hasArchiveHook}, ${approved},
        ${projectApproved}, ${JSON.stringify(briefs)}, ${now()}
      )
    `;
  }

  const machines = {
    /** Upserts machine facts + the full repo snapshot from a hello, and marks it online. */
    upsertFromHello(hello: HelloMessage): void {
      const ts = now();
      machineStatus.setOnline(hello.deviceId, true, hello.machine.name);
      const agentCapabilities = JSON.stringify(
        Object.fromEntries(
          hello.agents.map((a) => [
            a.kind,
            Object.fromEntries(
              Object.entries(a.capabilities ?? {}).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
            ),
          ]),
        ),
      );
      const approvedProbesJson = JSON.stringify(hello.approvedProbes ?? []);
      const accountsJson = JSON.stringify(sanitizeAccountSummaries(hello.accounts));
      const agentAuthStatusJson = JSON.stringify(
        Object.fromEntries(hello.agents.filter((a) => a.authStatus).map((a) => [a.kind, a.authStatus!])),
      );
      sql`
        INSERT INTO sh_machine (deviceId, name, online, lastSeen, agents, agentCapabilities, agentAuthStatus, maxWorkers, bootId, modelCatalogs, approvedProbes, accountsJson, lastDiagnosticJson)
        VALUES (${hello.deviceId}, ${hello.machine.name}, 1, ${ts}, ${JSON.stringify(hello.agents.map((a) => a.kind))}, ${agentCapabilities}, ${agentAuthStatusJson}, ${hello.limits.maxWorkers}, ${hello.bootId}, ${JSON.stringify(Object.fromEntries(hello.agents.filter(a => a.modelCatalog).map(a => [a.kind, a.modelCatalog])))}, ${approvedProbesJson}, ${accountsJson}, NULL)
        ON CONFLICT (deviceId) DO UPDATE SET
          name = excluded.name, online = 1, lastSeen = excluded.lastSeen,
          agents = excluded.agents, agentCapabilities = excluded.agentCapabilities,
          agentAuthStatus = excluded.agentAuthStatus,
          maxWorkers = excluded.maxWorkers, bootId = excluded.bootId, modelCatalogs = excluded.modelCatalogs,
          approvedProbes = excluded.approvedProbes, accountsJson = excluded.accountsJson, lastDiagnosticJson = NULL
      `;
      for (const snapshot of hello.workers) {
        if (getWorker(snapshot.workerId)?.deviceId === hello.deviceId) {
          recordModelObservations(snapshot.workerId, snapshot);
          if (snapshot.account && snapshot.account !== "default") {
            sql`UPDATE sh_worker SET account = COALESCE(account, ${snapshot.account}) WHERE workerId = ${snapshot.workerId} AND deviceId = ${hello.deviceId}`;
          }
        }
      }
      // Slots occupied by sessions outside this ledger also count; tracked sessions are
      // counted live so a subsequent dispatch/settle immediately changes the free slots.
      const trackedRunning = hello.workers.filter((w) =>
        (ACTIVE_WORKER_STATES as readonly string[]).includes(w.state) && getWorker(w.workerId) !== null).length;
      sql`UPDATE sh_machine SET otherRunning = ${Math.max(0, hello.limits.running - trackedRunning)} WHERE deviceId = ${hello.deviceId}`;
      // hello.repos is a full snapshot: replace this machine's rows so removals stick.
      sql`DELETE FROM sh_repo WHERE deviceId = ${hello.deviceId}`;
      for (const repo of hello.repos) recordRepository(hello.deviceId, repo);
    },
    setModelCatalog(deviceId: string, agent: string, catalog: AgentModelCatalog): boolean {
      const machine = machines.get(deviceId);
      if (!machine || !machine.agents.includes(agent)) return false;
      sql`UPDATE sh_machine SET modelCatalogs = ${JSON.stringify({ ...machine.modelCatalogs, [agent]: catalog })} WHERE deviceId = ${deviceId}`;
      return true;
    },
    setAccounts(deviceId: string, accounts: readonly AgentAccountSummary[]): boolean {
      const valid = sanitizeAccountSummaries(accounts);
      sql`UPDATE sh_machine SET accountsJson = ${JSON.stringify(valid)} WHERE deviceId = ${deviceId}`;
      return sql<{ n: number }>`SELECT changes() AS n`[0]!.n > 0;
    },
    /** Batched active + parked slot counts across all machines (or one machine) via partial covering indexes. */
    slotCountsByMachine(deviceId?: string): {
      active: Map<string, Map<string, number>>;
      parked: Map<string, Map<string, number>>;
    } {
      const rows = deviceId
        ? sql<{ deviceId: string; agent: string; slot: string; n: number; isActive: number }>`
            SELECT deviceId, agent, COALESCE(NULLIF(account, ''), 'default') AS slot, COUNT(*) AS n, 1 AS isActive
            FROM sh_worker
            WHERE deviceId = ${deviceId}
              AND state IN ('starting', 'running', 'recovering', 'queued')
            GROUP BY deviceId, agent, COALESCE(NULLIF(account, ''), 'default')
            UNION ALL
            SELECT deviceId, agent, COALESCE(NULLIF(account, ''), 'default') AS slot, COUNT(*) AS n, 0 AS isActive
            FROM sh_worker
            WHERE deviceId = ${deviceId}
              AND (state = 'lost' OR (state = 'idle' AND lastOutcome = 'error:rate_limited'))
            GROUP BY deviceId, agent, COALESCE(NULLIF(account, ''), 'default')
          `
        : sql<{ deviceId: string; agent: string; slot: string; n: number; isActive: number }>`
            SELECT deviceId, agent, COALESCE(NULLIF(account, ''), 'default') AS slot, COUNT(*) AS n, 1 AS isActive
            FROM sh_worker
            WHERE state IN ('starting', 'running', 'recovering', 'queued')
            GROUP BY deviceId, agent, COALESCE(NULLIF(account, ''), 'default')
            UNION ALL
            SELECT deviceId, agent, COALESCE(NULLIF(account, ''), 'default') AS slot, COUNT(*) AS n, 0 AS isActive
            FROM sh_worker
            WHERE state = 'lost' OR (state = 'idle' AND lastOutcome = 'error:rate_limited')
            GROUP BY deviceId, agent, COALESCE(NULLIF(account, ''), 'default')
          `;
      const active = new Map<string, Map<string, number>>();
      const parked = new Map<string, Map<string, number>>();
      for (const r of rows) {
        const target = Number(r.isActive) === 1 ? active : parked;
        const key = `${r.deviceId}\0${r.agent}`;
        let map = target.get(key);
        if (!map) {
          map = new Map<string, number>();
          target.set(key, map);
        }
        map.set(String(r.slot), Number(r.n));
      }
      return { active, parked };
    },
    /** Active worker count per concrete account slot (`"default"` or named slug) on `(deviceId, agent)`. */
    activeAccountCounts(deviceId: string, agent: string): Map<string, number> {
      const rows = sql<{ slot: string; n: number }>`
        SELECT COALESCE(NULLIF(account, ''), 'default') AS slot, COUNT(*) AS n
        FROM sh_worker
        WHERE deviceId = ${deviceId}
          AND agent = ${agent}
          AND state IN ('starting', 'running', 'recovering', 'queued')
        GROUP BY COALESCE(NULLIF(account, ''), 'default')
      `;
      return new Map(rows.map((r) => [String(r.slot), Number(r.n)]));
    },
    /** Rate-limit-parked or lost worker count per slot (mirrors Connector `listLiveOrParkedWorkersOnSlot` non-running guards). */
    parkedAccountCounts(deviceId: string, agent: string): Map<string, number> {
      const rows = sql<{ slot: string; n: number }>`
        SELECT COALESCE(NULLIF(account, ''), 'default') AS slot, COUNT(*) AS n
        FROM sh_worker
        WHERE deviceId = ${deviceId}
          AND agent = ${agent}
          AND (state = 'lost' OR (state = 'idle' AND lastOutcome = 'error:rate_limited'))
        GROUP BY COALESCE(NULLIF(account, ''), 'default')
      `;
      return new Map(rows.map((r) => [String(r.slot), Number(r.n)]));
    },
    /** Feature F4: persist latest handshake/protocol diagnostic so the Machines UI explains why a machine failed to connect. */
    recordDiagnostic(deviceId: string, diag: MachineDiagnostic): void {
      const existing = sql<{ deviceId: string }>`SELECT deviceId FROM sh_machine WHERE deviceId = ${deviceId}`[0];
      if (existing) {
        sql`UPDATE sh_machine SET lastDiagnosticJson = ${JSON.stringify(diag)} WHERE deviceId = ${deviceId}`;
      } else {
        const dev = sql<{ name: string | null }>`SELECT name FROM device WHERE deviceId = ${deviceId}`[0];
        sql`
          INSERT OR IGNORE INTO sh_machine (deviceId, name, online, lastSeen, lastDiagnosticJson)
          VALUES (${deviceId}, ${dev?.name ?? deviceId}, 0, ${null}, ${JSON.stringify(diag)})
        `;
      }
    },
    /** Online derives from live connections only (issue #5): onConnect marks, onClose clears. */
    setOnline(deviceId: string, online: boolean, fallbackName?: string): void {
      machineStatus.setOnline(deviceId, online, fallbackName);
    },
    /** Reconcile persisted flags with restored sockets after startup (Node loses all sockets).
     * Only transitions are written: a hibernated live socket must not reset reliability clocks. */
    reconcileOnline(connected: ReadonlySet<string>): void {
      for (const row of sql<{ deviceId: string; online: number }>`SELECT deviceId, online FROM sh_machine`) {
        const online = connected.has(row.deviceId);
        if (!!row.online !== online) machineStatus.setOnline(row.deviceId, online);
      }
    },
    get(deviceId: string): MachineRow | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_machine WHERE deviceId = ${deviceId}`[0];
      return row ? viewMachine(row) : null;
    },
    list(): MachineRow[] {
      return sql<Record<string, unknown>>`SELECT * FROM sh_machine ORDER BY deviceId`.map(viewMachine);
    },
    /** Workers still consuming a slot (free-slot tiebreak, ADR-0001 decision 6). */
    runningCount(deviceId: string): number {
      return sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM sh_worker
        WHERE deviceId = ${deviceId} AND state IN ('starting', 'running', 'recovering')
      `[0]!.n + (sql<{ n: number }>`SELECT otherRunning AS n FROM sh_machine WHERE deviceId = ${deviceId}`[0]?.n ?? 0);
    },
  };

  const repos = {
    recordRegistration: recordRepository,
    /** Machines that have a repo matching `ref` (or strictly `repoId = ref` when `exactRepoId` is set). */
    machinesHaving(ref: string, opts?: { exactRepoId?: boolean }): { deviceId: string; repoId: string; repoName: string }[] {
      if (opts?.exactRepoId) {
        return sql<{ deviceId: string; repoId: string; repoName: string }>`
          SELECT deviceId, repoId, name AS repoName FROM sh_repo
          WHERE repoId = ${ref}
          ORDER BY deviceId, repoId
        `;
      }
      return sql<{ deviceId: string; repoId: string; repoName: string }>`
        SELECT deviceId, repoId, name AS repoName FROM sh_repo
        WHERE name = ${ref} OR repoId = ${ref} OR path = ${ref}
        ORDER BY repoId
      `;
    },
    get(repoId: string, deviceId: string): RepoSummaryRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT r.repoId, r.deviceId, r.name, r.path, r.defaultBranch, COALESCE(m.online, 0) AS online,
               r.capabilityKind, r.writeIsolation, r.writeConcurrency,
               r.hasSetupHook, r.hasArchiveHook, r.approved, r.projectApproved
        FROM sh_repo r LEFT JOIN sh_machine m ON m.deviceId = r.deviceId
        WHERE r.repoId = ${repoId} AND r.deviceId = ${deviceId}
      `[0];
      return row ? viewRepoSummary(row) : null;
    },
    /** All registered repos (the brief's repos line, issue #7, plus Stage 2 boolean hook summary). */
    list(): RepoSummaryRow[] {
      return sql<Record<string, unknown>>`
        SELECT r.repoId, r.deviceId, r.name, r.path, r.defaultBranch, COALESCE(m.online, 0) AS online,
               r.capabilityKind, r.writeIsolation, r.writeConcurrency,
               r.hasSetupHook, r.hasArchiveHook, r.approved, r.projectApproved
        FROM sh_repo r LEFT JOIN sh_machine m ON m.deviceId = r.deviceId
        ORDER BY r.name, r.repoId
      `.map(viewRepoSummary);
    },
    /** All distinct repoIds matching a canonical `owner/repo` slug across registered machines (ADR-0024). */
    resolveBySlug(slug: string): string[] {
      const target = normalizeRemoteSlug(slug);
      if (!target) return [];
      const matched = new Set<string>();
      for (const row of sql<{ repoId: string; remote: string | null }>`SELECT repoId, remote FROM sh_repo ORDER BY repoId`) {
        if (normalizeRemoteSlug(row.remote) === target) matched.add(row.repoId);
      }
      return [...matched];
    },
    /** Deterministic slug lookup across registered repos (ADR-0024). */
    resolveUniqueBySlug(slug: string): string | null {
      const matched = repos.resolveBySlug(slug);
      return matched.length === 1 ? matched[0]! : null;
    },
    /** All non-null remote URLs registered for a repoId across machines (ADR-0024 route verification). */
    remotesFor(repoId: string): string[] {
      return sql<{ remote: string }>`
        SELECT DISTINCT remote FROM sh_repo WHERE repoId = ${repoId} AND remote IS NOT NULL
      `.map((r) => r.remote);
    },
    /** Cached pi project approval + whitelisted skill briefs for dispatch injection. */
    contextFor(repoId: string, deviceId?: string): RepoContextRow {
      const row = deviceId
        ? sql<Record<string, unknown>>`
            SELECT projectApproved, skillIndexJson FROM sh_repo
            WHERE repoId = ${repoId} AND deviceId = ${deviceId}
          `[0]
        : sql<Record<string, unknown>>`
            SELECT r.projectApproved, r.skillIndexJson
            FROM sh_repo r LEFT JOIN sh_machine m ON m.deviceId = r.deviceId
            WHERE r.repoId = ${repoId}
            ORDER BY COALESCE(m.online, 0) DESC, r.updatedAt DESC LIMIT 1
          `[0];
      if (!row) return { projectApproved: false, skills: [] };
      const raw = jsonOrNull<unknown[]>(row.skillIndexJson as string | null) ?? [];
      const skills = raw
        .map((item) => RepoSkillBriefSchema.safeParse(item))
        .filter((p): p is { success: true; data: RepoSkillBrief } => p.success)
        .map((p) => p.data);
      return {
        projectApproved: Number(row.projectApproved ?? 0) === 1,
        skills,
      };
    },
    /** Immediately reflects live repo-level skill list/write/delete outcomes in sh_repo cache. */
    syncSkillMutation(
      deviceId: string,
      repoId: string,
      mutation:
        | { kind: "list"; skills: RepoSkillSummary[]; projectApproved?: boolean }
        | { kind: "upsert"; summary: RepoSkillSummary; projectApproved?: boolean }
        | { kind: "delete"; relativePath: string },
    ): void {
      const current = repos.contextFor(repoId, deviceId);
      let nextSkills: RepoSkillBrief[] = current.skills;
      let nextApproved = current.projectApproved;
      if (mutation.kind === "list") {
        nextSkills = mutation.skills
          .slice(0, REPO_SKILL_HELLO_MAX_ITEMS)
          .map(toStoredSkillBrief)
          .filter((b): b is RepoSkillBrief => b !== null);
        if (mutation.projectApproved !== undefined) nextApproved = mutation.projectApproved;
      } else if (mutation.kind === "upsert") {
        const brief = toStoredSkillBrief(mutation.summary);
        if (brief) {
          const filtered = current.skills.filter((s) => s.relativePath !== brief.relativePath);
          nextSkills = [...filtered, brief]
            .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
            .slice(0, REPO_SKILL_HELLO_MAX_ITEMS);
        }
        if (mutation.projectApproved !== undefined) nextApproved = mutation.projectApproved;
        sql`
          UPDATE sh_skill_offer
          SET status = 'saved', savedPath = ${mutation.summary.relativePath},
              savedSha256 = ${mutation.summary.sha256}, failureReason = NULL, decidedAt = ${now()}
          WHERE repoId = ${repoId} AND slug = ${mutation.summary.slug} AND status IN ('offered', 'failed')
        `;
      } else {
        nextSkills = current.skills.filter((s) => s.relativePath !== mutation.relativePath);
      }
      sql`
        UPDATE sh_repo
        SET projectApproved = ${nextApproved ? 1 : 0},
            skillIndexJson = ${JSON.stringify(nextSkills)},
            updatedAt = ${now()}
        WHERE repoId = ${repoId} AND deviceId = ${deviceId}
      `;
    },
  };

  const offlineDispatches = {
    get(cmdId: string): OfflineDispatchRow | null {
      const row = sql<{ cmdId: string; threadId: string; deviceId: string; input: string; status: OfflineDispatchRow["status"]; choices: string | null }>`
        SELECT * FROM sh_offline_dispatch WHERE cmdId = ${cmdId}`[0];
      return row ? { ...row, input: JSON.parse(row.input), choices: JSON.parse(row.choices ?? "[]") } : null;
    },
    create(input: StartWorkerInput, threadId: string, deviceId: string): void {
      sql`INSERT OR IGNORE INTO sh_offline_dispatch (cmdId, threadId, deviceId, input)
        VALUES (${input.cmdId}, ${threadId}, ${deviceId}, ${JSON.stringify(input)})`;
    },
    transition(cmdId: string, from: OfflineDispatchRow["status"], to: OfflineDispatchRow["status"], choices: string[] = []): boolean {
      sql`UPDATE sh_offline_dispatch SET status = ${to}, choices = ${JSON.stringify(choices)} WHERE cmdId = ${cmdId} AND status = ${from}`;
      return sql<{ n: number }>`SELECT changes() AS n`[0]!.n > 0;
    },
    /** Flips switching → switched WITHOUT touching the stored choices, and `reopen` flips
     *  it back the same way (PR #51 review finding 8): the picker's buttons index into the
     *  choices, so any transition that rewrote them — including the forward one — would
     *  strand a refused switch exactly as before the fix. */
    markSwitched(cmdId: string, to: "switched" | "switching" = "switched"): boolean {
      const from = to === "switched" ? "switching" : "switched";
      sql`UPDATE sh_offline_dispatch SET status = ${to} WHERE cmdId = ${cmdId} AND status = ${from}`;
      return sql<{ n: number }>`SELECT changes() AS n`[0]!.n > 0;
    },
  };

  const cooldowns = {
    scopeFor(input: {
      agent: string;
      model?: string | null;
      observedModelId?: string | null;
      account?: string | null;
    }): {
      scopeKey: string;
      provider: string | null;
      account: string | null;
      label: string;
    } {
      if (input.agent === "pi") {
        const raw = (input.observedModelId ?? input.model ?? "").trim();
        const slash = raw.indexOf("/");
        const provider = slash > 0 ? raw.slice(0, slash) : "default";
        return {
          scopeKey: `pi:${provider}`,
          provider,
          account: null,
          label: provider === "default" ? "pi" : `pi (${provider})`,
        };
      }
      const normAccount = normalizeSlotName(input.account);
      if (normAccount === "default") {
        return {
          scopeKey: `agent:${input.agent}`,
          provider: null,
          account: null,
          label: input.agent,
        };
      }
      return {
        scopeKey: `agent:${input.agent}:${normAccount}`,
        provider: null,
        account: normAccount,
        label: `${input.agent} (${normAccount})`,
      };
    },
    activeFor(deviceId: string, scopeKey: string, nowMs: number = now()) {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_agent_cooldown
        WHERE deviceId = ${deviceId} AND scopeKey = ${scopeKey} AND limitedUntil > ${nowMs}
      `[0];
      if (!row) return null;
      return {
        deviceId: String(row.deviceId),
        scopeKey: String(row.scopeKey),
        agent: String(row.agent),
        provider: (row.provider as string | null) ?? null,
        limitedUntil: Number(row.limitedUntil),
        reason: (row.reason as string | null) ?? null,
        parkedWorkerIds: jsonOrNull<string[]>(row.parkedWorkerIdsJson as string | null) ?? [],
        notifiedBucket: typeof row.notifiedBucket === "number" ? row.notifiedBucket : null,
        updatedAt: Number(row.updatedAt),
      };
    },
    listActive(deviceId?: string, nowMs: number = now()) {
      const rows = deviceId
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_agent_cooldown
            WHERE deviceId = ${deviceId} AND limitedUntil > ${nowMs}
            ORDER BY limitedUntil, scopeKey
          `
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_agent_cooldown
            WHERE limitedUntil > ${nowMs}
            ORDER BY limitedUntil, deviceId, scopeKey
          `;
      return rows.map((row) => ({
        deviceId: String(row.deviceId),
        scopeKey: String(row.scopeKey),
        agent: String(row.agent),
        provider: (row.provider as string | null) ?? null,
        limitedUntil: Number(row.limitedUntil),
        reason: (row.reason as string | null) ?? null,
        parkedWorkerIds: jsonOrNull<string[]>(row.parkedWorkerIdsJson as string | null) ?? [],
        notifiedBucket: typeof row.notifiedBucket === "number" ? row.notifiedBucket : null,
        updatedAt: Number(row.updatedAt),
      }));
    },
    record(input: {
      deviceId: string;
      agent: string;
      provider?: string | null;
      scopeKey?: string;
      limitedUntil: number;
      reason?: string | null;
      workerId?: string;
    }) {
      const tsNow = now();
      const resolvedScope =
        input.scopeKey ?? cooldowns.scopeFor({ agent: input.agent, model: input.provider ? `${input.provider}/x` : null }).scopeKey;
      const existingRow = sql<Record<string, unknown>>`
        SELECT * FROM sh_agent_cooldown WHERE deviceId = ${input.deviceId} AND scopeKey = ${resolvedScope}
      `[0];
      const existingActive = existingRow && Number(existingRow.limitedUntil) > tsNow ? existingRow : null;
      const effectiveUntil = existingActive
        ? Math.max(Number(existingActive.limitedUntil), Math.round(input.limitedUntil))
        : Math.round(input.limitedUntil);
      const priorParked = existingActive
        ? (jsonOrNull<string[]>(existingActive.parkedWorkerIdsJson as string | null) ?? [])
        : [];
      const parkedWorkerIds = input.workerId
        ? [...new Set([...priorParked, input.workerId])]
        : priorParked;
      const bucket = Math.floor(effectiveUntil / 60_000);
      const priorBucket =
        existingActive && typeof existingActive.notifiedBucket === "number"
          ? existingActive.notifiedBucket
          : null;
      const shouldNotify = priorBucket !== bucket;
      sql`
        INSERT INTO sh_agent_cooldown (
          deviceId, scopeKey, agent, provider, limitedUntil, reason, parkedWorkerIdsJson, notifiedBucket, updatedAt
        )
        VALUES (
          ${input.deviceId}, ${resolvedScope}, ${input.agent}, ${input.provider ?? null},
          ${effectiveUntil}, ${input.reason ? input.reason.slice(0, 400) : null},
          ${JSON.stringify(parkedWorkerIds)}, ${bucket}, ${tsNow}
        )
        ON CONFLICT (deviceId, scopeKey) DO UPDATE SET
          agent = excluded.agent,
          provider = excluded.provider,
          limitedUntil = excluded.limitedUntil,
          reason = COALESCE(excluded.reason, sh_agent_cooldown.reason),
          parkedWorkerIdsJson = excluded.parkedWorkerIdsJson,
          notifiedBucket = excluded.notifiedBucket,
          updatedAt = excluded.updatedAt
      `;
      return {
        row: {
          deviceId: input.deviceId,
          scopeKey: resolvedScope,
          agent: input.agent,
          provider: input.provider ?? null,
          limitedUntil: effectiveUntil,
          reason: input.reason ? input.reason.slice(0, 400) : null,
          parkedWorkerIds,
          notifiedBucket: bucket,
          updatedAt: tsNow,
        },
        shouldNotify,
      };
    },
    clear(deviceId: string, scopeKey: string): boolean {
      sql`DELETE FROM sh_agent_cooldown WHERE deviceId = ${deviceId} AND scopeKey = ${scopeKey}`;
      return sql<{ n: number }>`SELECT changes() AS n`[0]!.n > 0;
    },
    removeParkedWorker(deviceId: string, workerId: string): number {
      const pattern = `%"${workerId}"%`;
      const rows = sql<{ scopeKey: string; parkedWorkerIdsJson: string | null }>`
        SELECT scopeKey, parkedWorkerIdsJson
        FROM sh_agent_cooldown
        WHERE deviceId = ${deviceId} AND parkedWorkerIdsJson LIKE ${pattern}
      `;
      let updated = 0;
      const tsNow = now();
      for (const row of rows) {
        const current = jsonOrNull<string[]>(row.parkedWorkerIdsJson) ?? [];
        if (!current.includes(workerId)) continue;
        const next = current.filter((id) => id !== workerId);
        sql`
          UPDATE sh_agent_cooldown
          SET parkedWorkerIdsJson = ${JSON.stringify(next)}, updatedAt = ${tsNow}
          WHERE deviceId = ${deviceId} AND scopeKey = ${row.scopeKey}
        `;
        updated += 1;
      }
      return updated;
    },
    /** Preloads active cooldowns once into an O(1) `(deviceId, scopeKey) => { limitedUntil } | null` lookup. */
    activeLookup(deviceId?: string, nowMs: number = now()): (devId: string, scopeKey: string) => { limitedUntil: number } | null {
      const map = new Map<string, { limitedUntil: number }>();
      for (const c of cooldowns.listActive(deviceId, nowMs)) {
        map.set(`${c.deviceId}\0${c.scopeKey}`, { limitedUntil: c.limitedUntil });
      }
      return (devId, sk) => map.get(`${devId}\0${sk}`) ?? null;
    },
    /** Caches machines, active counts, active cooldowns, and `claimedInBatch` across legs inside a single `tx()`. */
    createBatchPicker(nowMs: number = now()) {
      const claimedInBatch = new Map<string, number>();
      const machineCache = new Map<string, MachineRow | null>();
      const activeCountsCache = new Map<string, ReadonlyMap<string, number>>();
      const activeCooldown = cooldowns.activeLookup(undefined, nowMs);
      const getMachine = (devId: string): MachineRow | null => {
        if (!machineCache.has(devId)) machineCache.set(devId, machines.get(devId));
        return machineCache.get(devId)!;
      };
      const activeSlotCounts = (devId: string, ag: string): ReadonlyMap<string, number> => {
        const key = `${devId}\0${ag}`;
        let map = activeCountsCache.get(key);
        if (!map) {
          map = machines.activeAccountCounts(devId, ag);
          activeCountsCache.set(key, map);
        }
        return map;
      };
      return {
        getMachine,
        pick(
          machine: AccountSlotMachineLike,
          opts: { agent: string; model?: string | null; requestedAccount?: string | null },
        ) {
          return cooldowns.pickSlot(machine, {
            ...opts,
            claimedInBatch,
            activeSlotCounts,
            activeCooldown,
            nowMs,
          });
        },
      };
    },
    /** Unified ledger-bound `pickAccountSlot` wrapper (supports preloaded counts/cooldowns & batch claims). */
    pickSlot(
      machine: AccountSlotMachineLike,
      opts: {
        agent: string;
        model?: string | null;
        observedModelId?: string | null;
        requestedAccount?: string | null;
        allowCooldownProbe?: boolean;
        claimedInBatch?: Map<string, number>;
        excludeSlots?: ReadonlySet<string>;
        availabilityOnly?: boolean;
        nowMs?: number;
        activeSlotCounts?: (deviceId: string, agent: string) => ReadonlyMap<string, number>;
        activeCooldown?: (deviceId: string, scopeKey: string) => { limitedUntil: number } | null;
      },
    ) {
      const nowMs = opts.nowMs ?? now();
      return pickAccountSlot({
        machine,
        agent: opts.agent,
        model: opts.model,
        observedModelId: opts.observedModelId,
        requestedAccount: opts.requestedAccount,
        allowCooldownProbe: opts.allowCooldownProbe,
        claimedInBatch: opts.claimedInBatch,
        excludeSlots: opts.excludeSlots,
        availabilityOnly: opts.availabilityOnly,
        activeSlotCounts: opts.activeSlotCounts ?? ((devId, ag) => machines.activeAccountCounts(devId, ag)),
        scopeFor: (a) => cooldowns.scopeFor(a),
        activeCooldown: opts.activeCooldown ?? ((devId, sk) => cooldowns.activeFor(devId, sk, nowMs)),
      });
    },
    /** Fast short-circuit availability check on an already-loaded machine (skips `activeAccountCounts` & sorting). */
    hasAvailableSlotOnMachine(
      machine: AccountSlotMachineLike,
      agent: string,
      opts?: {
        model?: string | null;
        observedModelId?: string | null;
        requestedAccount?: string | null;
        allowCooldownProbe?: boolean;
        excludeSlots?: ReadonlySet<string>;
        nowMs?: number;
        activeCooldown?: (deviceId: string, scopeKey: string) => { limitedUntil: number } | null;
      },
    ) {
      return cooldowns.pickSlot(machine, {
        ...opts,
        agent,
        availabilityOnly: true,
      });
    },
    /** Returns ordered healthy, uncooled alternate concrete slots for `(deviceId, agent)` excluding `excludeAccount`. */
    alternateSlotsFor(
      deviceId: string,
      agent: string,
      excludeAccount?: string | null,
      nowMs: number = now(),
      preloaded?: {
        machine?: AccountSlotMachineLike | null;
        activeKeys?: ReadonlySet<string>;
        activeCounts?: ReadonlyMap<string, number>;
      },
    ): string[] {
      if (agent === "pi") return [];
      const machine = preloaded && "machine" in preloaded ? preloaded.machine : machines.get(deviceId);
      if (!machine) return [];
      const excluded = normalizeSlotName(excludeAccount);
      const activeKeys =
        preloaded?.activeKeys ?? new Set(cooldowns.listActive(deviceId, nowMs).map((c) => c.scopeKey));
      const { slots, hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault } = effectiveSlotsForAgent(machine, agent);
      const readyCtx = { hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault };
      const usable = slots.filter((s) => {
        if (s.slot === excluded) return false;
        if (!isAccountSlotReady(s, readyCtx)) return false;
        const sk = cooldowns.scopeFor({ agent, account: s.slot }).scopeKey;
        return !activeKeys.has(sk);
      });
      if (usable.length <= 1) return usable.map((s) => s.slot);
      const counts = preloaded?.activeCounts ?? machines.activeAccountCounts(deviceId, agent);
      return usable
        .sort((a, b) => compareSlotsForSelection(a, b, counts.get(a.slot) ?? 0, counts.get(b.slot) ?? 0))
        .map((s) => s.slot);
    },
    /** Checks whether `(deviceId, agent)` has at least one usable & uncooled slot matching `requestedAccount`. */
    hasAvailableSlot(
      deviceId: string,
      agent: string,
      opts?: { model?: string | null; requestedAccount?: string | null; allowCooldownProbe?: boolean; nowMs?: number },
    ) {
      const machine = machines.get(deviceId);
      if (!machine) {
        return { ok: false as const, code: "slot_not_found" as const, reason: `机器 ${deviceId} 未登记。` };
      }
      return cooldowns.hasAvailableSlotOnMachine(machine, agent, opts);
    },
    alternativesFor(
      deviceId: string,
      blockedScopeKey: string,
      nowMs: number = now(),
      preloaded?: { machine?: MachineRow | null; activeKeys?: ReadonlySet<string> },
    ): string[] {
      const machine = preloaded && "machine" in preloaded ? preloaded.machine : machines.get(deviceId);
      if (!machine) return [];
      const activeKeys = new Set(
        preloaded?.activeKeys ?? cooldowns.listActive(deviceId, nowMs).map((c) => c.scopeKey),
      );
      activeKeys.add(blockedScopeKey);
      const out: string[] = [];

      // 1. Same-agent healthy uncooled alternate slots first (e.g. `codex:plus-b`, `codex:default`).
      const blockedAgentMatch = /^agent:([^:]+)(?::(.+))?$/.exec(blockedScopeKey);
      const blockedAgent = blockedAgentMatch?.[1] ?? null;
      if (blockedAgent && machine.agents.includes(blockedAgent)) {
        const { slots, hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault } = effectiveSlotsForAgent(machine, blockedAgent);
        const readyCtx = { hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault };
        for (const s of slots) {
          if (!isAccountSlotReady(s, readyCtx)) continue;
          const sk = cooldowns.scopeFor({ agent: blockedAgent, account: s.slot }).scopeKey;
          if (!activeKeys.has(sk)) {
            out.push(`${blockedAgent}:${s.slot}`);
          }
        }
      }

      // 2. `pi` providers
      if (machine.agents.includes("pi")) {
        const piCatalog = machine.modelCatalogs?.pi;
        const providers = new Set<string>();
        for (const m of piCatalog?.models ?? []) {
          const slash = m.id.indexOf("/");
          if (slash > 0) providers.add(m.id.slice(0, slash));
        }
        for (const provider of providers) {
          const key = `pi:${provider}`;
          if (!activeKeys.has(key)) out.push(`pi (${provider})`);
        }
        if (providers.size === 0 && !activeKeys.has("pi:default") && !blockedScopeKey.startsWith("pi:")) {
          out.push("pi");
        }
      }

      // 3. Other installed agents (accounting for multi-slot configurations)
      for (const agent of machine.agents) {
        if (agent === "pi" || agent === blockedAgent) continue;
        const { slots, hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault } = effectiveSlotsForAgent(machine, agent);
        const readyCtx = { hasNamedSlots, hasReadyNamedSlot, hasExplicitDefault };
        if (!hasNamedSlots) {
          const def = slots[0];
          const key = `agent:${agent}`;
          if (def && isAccountSlotReady(def, readyCtx) && !activeKeys.has(key)) {
            out.push(agent);
          }
        } else {
          for (const s of slots) {
            if (!isAccountSlotReady(s, readyCtx)) continue;
            const sk = cooldowns.scopeFor({ agent, account: s.slot }).scopeKey;
            if (!activeKeys.has(sk)) {
              out.push(s.slot === "default" ? agent : `${agent}:${s.slot}`);
              break;
            }
          }
        }
      }
      return out.slice(0, 6);
    },
    sweepExpired(nowMs: number = now()): Array<{
      deviceId: string;
      scopeKey: string;
      agent: string;
      provider: string | null;
      resumableWorkerIds: string[];
    }> {
      return tx(() => {
        const due = sql<Record<string, unknown>>`
          SELECT * FROM sh_agent_cooldown WHERE limitedUntil <= ${nowMs} ORDER BY limitedUntil, deviceId, scopeKey
        `;
        if (due.length === 0) return [];
        const results: Array<{
          deviceId: string;
          scopeKey: string;
          agent: string;
          provider: string | null;
          resumableWorkerIds: string[];
        }> = [];
        for (const row of due) {
          const deviceId = String(row.deviceId);
          const scopeKey = String(row.scopeKey);
          const agent = String(row.agent);
          const provider = (row.provider as string | null) ?? null;
          const parked = jsonOrNull<string[]>(row.parkedWorkerIdsJson as string | null) ?? [];
          sql`DELETE FROM sh_agent_cooldown WHERE deviceId = ${deviceId} AND scopeKey = ${scopeKey}`;
          const resumableWorkerIds: string[] = [];
          for (const wId of parked) {
            const w = getWorker(wId);
            if (w && w.state === "idle" && w.lastOutcome === "error:rate_limited" && w.sessionId) {
              resumableWorkerIds.push(wId);
              const slotPrefix = `agent:${agent}:`;
              const scopeLabel = provider
                ? `pi (${provider})`
                : scopeKey.startsWith(slotPrefix)
                  ? `${agent} (${scopeKey.slice(slotPrefix.length)})`
                  : agent;
              timelineAdd(w.threadId, "note", `额度冷却窗口已到期（${scopeLabel}），可继续原会话`, {
                workerId: wId,
                scopeKey,
              });
            }
          }
          results.push({ deviceId, scopeKey, agent, provider, resumableWorkerIds });
        }
        return results;
      });
    },
  };

  const inboundSources = {
    get(source: string): { source: string; secretEnc: string; pausedUntil: number | null; updatedAt: number } | null {
      const row = sql<Record<string, unknown>>`SELECT * FROM sh_inbound_source WHERE source = ${source}`[0];
      if (!row) return null;
      return {
        source: String(row.source),
        secretEnc: String(row.secretEnc),
        pausedUntil: typeof row.pausedUntil === "number" ? row.pausedUntil : null,
        updatedAt: Number(row.updatedAt),
      };
    },
    list(): Array<{ source: string; pausedUntil: number | null; updatedAt: number }> {
      return sql<Record<string, unknown>>`SELECT source, pausedUntil, updatedAt FROM sh_inbound_source ORDER BY source`.map((row) => ({
        source: String(row.source),
        pausedUntil: typeof row.pausedUntil === "number" ? row.pausedUntil : null,
        updatedAt: Number(row.updatedAt),
      }));
    },
    upsert(source: string, secretEnc: string, pausedUntil?: number | null): void {
      const tsNow = now();
      sql`
        INSERT INTO sh_inbound_source (source, secretEnc, pausedUntil, updatedAt)
        VALUES (${source}, ${secretEnc}, ${pausedUntil ?? null}, ${tsNow})
        ON CONFLICT (source) DO UPDATE SET
          secretEnc = excluded.secretEnc,
          pausedUntil = COALESCE(${pausedUntil !== undefined ? (pausedUntil ?? null) : null}, sh_inbound_source.pausedUntil),
          updatedAt = excluded.updatedAt
      `;
    },
    updateSecretEnc(source: string, secretEnc: string): void {
      sql`UPDATE sh_inbound_source SET secretEnc = ${secretEnc}, updatedAt = ${now()} WHERE source = ${source}`;
    },
    setPausedUntil(source: string, pausedUntil: number | null): boolean {
      sql`UPDATE sh_inbound_source SET pausedUntil = ${pausedUntil}, updatedAt = ${now()} WHERE source = ${source}`;
      return sql<{ n: number }>`SELECT changes() AS n`[0]!.n > 0;
    },
  };

  const skippedEvents = {
    record(input: { source: string; eventKey: string; summary: string; payloadJson: string }): { id: string; duplicate: boolean } {
      const existing = sql<{ id: string }>`SELECT id FROM sh_skipped_event WHERE eventKey = ${input.eventKey}`[0];
      if (existing) return { id: existing.id, duplicate: true };
      const id = `skip_${ulid()}`;
      const baseNow = now();
      const hasDepTable =
        sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sh_thread_dep'`.length > 0;
      const maxDepTs = hasDepTable
        ? (sql<{ m: number | null }>`SELECT MAX(createdAt) AS m FROM sh_thread_dep`[0]?.m ?? 0)
        : 0;
      const receivedAt = maxDepTs >= baseNow ? maxDepTs + 1 : baseNow;
      sql`
        INSERT INTO sh_skipped_event (id, source, eventKey, summary, payloadJson, receivedAt, replayedAt)
        VALUES (${id}, ${input.source}, ${input.eventKey}, ${input.summary.slice(0, 400)}, ${input.payloadJson}, ${receivedAt}, NULL)
      `;
      return { id, duplicate: false };
    },
    listPending(source?: string, limit = 50): Array<{ id: string; source: string; eventKey: string; summary: string; payloadJson: string; receivedAt: number }> {
      const cap = Math.max(1, Math.min(200, Math.trunc(limit)));
      const rows = source
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_skipped_event WHERE source = ${source} AND replayedAt IS NULL ORDER BY receivedAt ASC, id ASC LIMIT ${cap}
          `
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_skipped_event WHERE replayedAt IS NULL ORDER BY receivedAt ASC, id ASC LIMIT ${cap}
          `;
      return rows.map((r) => ({
        id: String(r.id),
        source: String(r.source),
        eventKey: String(r.eventKey),
        summary: String(r.summary),
        payloadJson: String(r.payloadJson),
        receivedAt: Number(r.receivedAt),
      }));
    },
    markReplayed(id: string): boolean {
      sql`UPDATE sh_skipped_event SET replayedAt = ${now()} WHERE id = ${id} AND replayedAt IS NULL`;
      return sql<{ n: number }>`SELECT changes() AS n`[0]!.n > 0;
    },
  };

  return { machines, repos, offlineDispatches, cooldowns, inboundSources, skippedEvents };
}

export type MachineRepoStores = ReturnType<typeof createMachineRepoStores>;
