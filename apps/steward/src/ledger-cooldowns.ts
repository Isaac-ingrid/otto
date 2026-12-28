// Quota cooldown ledger store, account-slot batch selection, and expiry recovery.
import {
  compareSlotsForSelection,
  effectiveSlotsForAgent,
  isAccountSlotReady,
  normalizeSlotName,
  pickAccountSlot,
  type AccountSlotMachineLike,
} from "./account-slots.ts";
import type { AppendApiEventInput } from "./api-events.ts";
import {
  jsonOrNull,
  type LedgerSql,
  type MachineRow,
  type WorkerRow,
} from "./ledger-types.ts";

export interface CooldownStoreDeps {
  sql: LedgerSql;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  machines: {
    get: (deviceId: string) => MachineRow | null;
    activeAccountCounts: (deviceId: string, agent: string) => Map<string, number>;
  };
  getWorker: (workerId: string) => WorkerRow | null;
  timelineAdd: (threadId: string | null, kind: string, text: string, refs: Record<string, unknown> | null) => void;
  appendApiEvent?: (input: AppendApiEventInput) => void;
}

export function createCooldownStore(deps: CooldownStoreDeps) {
  const { sql, tx, now, machines, getWorker, timelineAdd, appendApiEvent } = deps;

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
    // A successful start is not quota evidence. Only the admitted probe can
    // release a parked queue, one task per successful completion.
    started(deviceId:string,scopeKey:string) {
      const row=sql`SELECT 1 FROM sh_agent_cooldown WHERE deviceId=${deviceId} AND scopeKey=${scopeKey}
        AND probeWorkerId IS NULL AND parkedWorkerIdsJson='[]' AND limitedModel IS NULL`;
      if (row.length) cooldowns.clear(deviceId,scopeKey);
    },
    reported(deviceId:string, scopeKey:string, workerId:string) {
      const row = sql<{probeWorkerId:string|null;parkedWorkerIdsJson:string}>
        `SELECT probeWorkerId,parkedWorkerIdsJson FROM sh_agent_cooldown WHERE deviceId=${deviceId} AND scopeKey=${scopeKey}`[0];
      // Ordinary, unqueued slot hints can still clear on success. A pool
      // breaker, a model limit or a parked queue must survive unrelated reports.
      if (row?.probeWorkerId === null) return cooldowns.started(deviceId, scopeKey);
      if (row?.probeWorkerId !== workerId) return;
      if (row.parkedWorkerIdsJson === "[]") return cooldowns.clear(deviceId, scopeKey);
      sql`UPDATE sh_agent_cooldown SET limitedUntil=${now()},probeWorkerId=NULL WHERE deviceId=${deviceId} AND scopeKey=${scopeKey}`;
    },
    modelAllowed(deviceId:string, scopeKey:string, model:string) {
      const row=sql<{limitedModel:string|null}>`SELECT limitedModel FROM sh_agent_cooldown
        WHERE deviceId=${deviceId} AND scopeKey=${scopeKey} AND limitedUntil>${now()}`[0];
      return !row || (!!row.limitedModel && row.limitedModel!==model);
    },
    record(input: {
      limitedModel?: string | null;
      deviceId: string;
      agent: string;
      provider?: string | null;
      scopeKey?: string;
      limitedUntil: number;
      reason?: string | null;
      workerId?: string;
    }) {
      return tx(() => {
        const tsNow = now();
        const resolvedScope =
          input.scopeKey ?? cooldowns.scopeFor({ agent: input.agent, model: input.provider ? `${input.provider}/x` : null }).scopeKey;
        const existingRow = sql<Record<string, unknown>>`
          SELECT * FROM sh_agent_cooldown WHERE deviceId = ${input.deviceId} AND scopeKey = ${resolvedScope}
        `[0];
        const existingActive = existingRow && Number(existingRow.limitedUntil) > tsNow ? existingRow : null;
        const shared = input.limitedModel && existingActive?.limitedModel &&
          existingActive.limitedModel!==input.limitedModel && tsNow-Number(existingActive.updatedAt)<=180_000;
        // Empty string denotes a shared pool (no model is exempt), including
        // when the caller has no resumable worker. NULL is a plain slot hint.
        const limitedModel = shared || existingActive?.limitedModel === "" ? ""
          : existingActive && !existingActive.limitedModel ? null : input.limitedModel ?? null;
        const effectiveUntil = shared ? tsNow+180_000 : existingActive && !existingActive.probeWorkerId
          ? Math.max(Number(existingActive.limitedUntil), Math.round(input.limitedUntil))
          : Math.round(input.limitedUntil);
        const priorParked = existingRow
          ? (jsonOrNull<string[]>(existingRow.parkedWorkerIdsJson as string | null) ?? [])
          : [];
        // Another limit may arrive between lease acquisition and enqueue.
        // Keep the prior probe recoverable even when that report came from a different worker.
        if (typeof existingRow?.probeWorkerId === "string" && !priorParked.includes(existingRow.probeWorkerId))
          priorParked.unshift(existingRow.probeWorkerId);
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
        sql`UPDATE sh_agent_cooldown SET limitedModel=${limitedModel},probeWorkerId=NULL
          WHERE deviceId=${input.deviceId} AND scopeKey=${resolvedScope}`;
        const parkedWorker = input.workerId ? getWorker(input.workerId) : null;
        appendApiEvent?.({
          kind: "cooldown.upserted",
          threadId: parkedWorker?.threadId ?? null,
          workerId: input.workerId ?? null,
          roleId: null,
          isPrivate: false,
          summary: `Cooldown active for ${resolvedScope} on ${input.deviceId} until ${new Date(effectiveUntil).toISOString()}`,
          data: {
            deviceId: input.deviceId,
            scopeKey: resolvedScope,
            agent: input.agent,
            provider: input.provider ?? null,
            limitedUntil: effectiveUntil,
            parkedWorkerIds,
          },
        });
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
      });
    },
    clear(deviceId: string, scopeKey: string): boolean {
      return tx(() => {
        sql`DELETE FROM sh_agent_cooldown WHERE deviceId = ${deviceId} AND scopeKey = ${scopeKey}`;
        const cleared = sql<{ n: number }>`SELECT changes() AS n`[0]!.n > 0;
        if (cleared) {
          appendApiEvent?.({
            kind: "cooldown.cleared",
            threadId: null,
            workerId: null,
            roleId: null,
            isPrivate: false,
            summary: `Cooldown cleared for ${scopeKey} on ${deviceId}`,
            data: { deviceId, scopeKey },
          });
        }
        return cleared;
      });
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
    nextProbeDue() {
      return sql<{at:number|null}>`SELECT MIN(limitedUntil) AS at FROM sh_agent_cooldown
        WHERE probeWorkerId IS NOT NULL OR parkedWorkerIdsJson <> '[]'`[0]?.at ?? null;
    },
    sweepExpired(nowMs: number = now(), eligible: (worker:WorkerRow)=>boolean = () => true): Array<{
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
          // A slow probe must not release a second worker just because its lease elapsed.
          const previous=typeof row.probeWorkerId==="string" ? getWorker(row.probeWorkerId) : null;
          if (previous && ["queued","starting","running","recovering"].includes(previous.state)) {
            sql`UPDATE sh_agent_cooldown SET limitedUntil=${nowMs+180000}
              WHERE deviceId=${deviceId} AND scopeKey=${scopeKey}`;
            continue;
          }
          const parked = jsonOrNull<string[]>(row.parkedWorkerIdsJson as string | null) ?? [];
          if (previous?.state==="idle" && previous.lastOutcome==="error:rate_limited" &&
              !parked.includes(previous.workerId)) parked.unshift(previous.workerId);
          const resumableWorkerIds: string[] = [];
          for (const wId of parked) {
            const w = getWorker(wId);
            if (w && eligible(w) && w.state === "idle" && w.lastOutcome === "error:rate_limited" && w.sessionId) {
              resumableWorkerIds.push(wId);
              if (resumableWorkerIds.length>1) continue;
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
          const [probe,...rest] = resumableWorkerIds;
          if (probe) {
            // Keep a bounded lease through hibernation. A second 429 merges
            // the remaining queue and the probe into the new cooldown.
            sql`UPDATE sh_agent_cooldown SET limitedUntil=${nowMs+180_000}, probeWorkerId=${probe},
              parkedWorkerIdsJson=${JSON.stringify(rest)},limitedModel=NULL
              WHERE deviceId=${deviceId} AND scopeKey=${scopeKey}`;
            results.push({deviceId,scopeKey,agent,provider,resumableWorkerIds:[probe]});
            continue;
          }
          sql`DELETE FROM sh_agent_cooldown WHERE deviceId=${deviceId} AND scopeKey=${scopeKey}`;
          appendApiEvent?.({
            ts: nowMs,
            kind: "cooldown.cleared",
            threadId: null,
            workerId: null,
            roleId: null,
            isPrivate: false,
            summary: `Cooldown expired for ${scopeKey} on ${deviceId}`,
            data: { deviceId, scopeKey, agent, provider, expired: true, resumableWorkerIds },
          });
          results.push({ deviceId, scopeKey, agent, provider, resumableWorkerIds });
        }
        return results;
      });
    },
  };

  return cooldowns;
}

export type CooldownStore = ReturnType<typeof createCooldownStore>;
