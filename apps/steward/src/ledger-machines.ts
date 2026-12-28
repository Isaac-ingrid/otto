// Machine, repository, offline-dispatch, and inbound-source ledger stores (cooldowns live in ledger-cooldowns.ts).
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
import type { AppendApiEventInput } from "./api-events.ts";
import { createCooldownStore } from "./ledger-cooldowns.ts";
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
  appendApiEvent?: (input: AppendApiEventInput) => void;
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
  const { sql, tx, now, machineStatus, getWorker, recordModelObservations, timelineAdd, appendApiEvent } = deps;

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

  // Version/capability claims are ephemeral. After eviction report unknown
  // until the next authenticated hello, never infer a version from logs.
  const announcements = new Map<string, Pick<HelloMessage, "connector" | "capabilities">>();
  const machines = {
    announcement(deviceId: string) { return announcements.get(deviceId); },
    /** Upserts machine facts + the full repo snapshot from a hello, and marks it online. */
    upsertFromHello(hello: HelloMessage): void {
      const ts = now();
      machineStatus.setOnline(hello.deviceId, true, hello.machine.name);
      announcements.set(hello.deviceId, { connector: hello.connector, capabilities: hello.capabilities });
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

  const cooldowns = createCooldownStore({ sql, tx, now, machines, getWorker, timelineAdd, appendApiEvent });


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
