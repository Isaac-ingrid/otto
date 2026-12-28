# ADR-0016: Cross-Engine In-Place Handoff and Connector-Local L1 Checkpoint Injection

- Decision: Accepted (proposed 2026-12-23, revised 2026-12-24, reconciled 2026-12-28)
- Implementation: [Implemented](../../apps/connector/src/in-place-handoff.ts)
- Verification: Local regression coverage in [in-place-handoff](../../apps/steward/test/in-place-handoff.test.ts). Production verification is outside this record.

Builds on
[ADR-0001](0001-otto-foundation-baseline.md) (direct worker chat),
[ADR-0007](0007-local-agent-model-selection.md),
[ADR-0013](0013-bounded-role-fanout.md) (parallel legs),
[ADR-0014](0014-local-agent-account-slots.md) (`handoffFromWorkerId` and slot-scoped cooldowns),
[ADR-0015](0015-always-on-governance-and-quiet-routing.md) (`decideContinuation` session rollover), and
[docs/plan/archive/worker-checkpoint-and-skill-extraction.md](../plan/archive/worker-checkpoint-and-skill-extraction.md) (`worker-checkpoint.ts`).
Plan and staging: [docs/plan/archive/orca-selective-adoptions.md](../plan/archive/orca-selective-adoptions.md) (Stage 1).
[ADR-0022](0022-owner-takeover.md) covers manual transfer to the Owner, outside the scope of engine-to-engine handoff.

## Context

`ADR-0014` Decision 5 introduced `executeColdHandoffWorker()` (`apps/steward/src/cold-handoff.ts`) and `handoffFromWorkerId` (`apps/connector/src/worker-manager.ts`). Today the Connector side of `handoffFromWorkerId`:

- calls the **adapter's** `stopProcess(prev.workerId)` directly (not `WorkerManager.stopProcess()`), cancels idle reclaim, and releases the source lock;
- for `write` mode, adopts `prev.worktree` / `prev.branch` / `prev.base` and clears them from the source row, skipping `setupHook`;
- unconditionally writes the source's local state as `idle` / `superseded:account_handoff`;
- silently falls back to creating a **fresh** worktree from `base` when the source row or its worktree is missing.

Steward's `cold-handoff.ts` restricts this to one case and has four gaps that block everyday multi-engine workflows:

1. **Same-agent, rate-limit-only lock-in.** It refuses unless `source.state === "idle" && source.lastOutcome === "error:rate_limited"`, and only picks alternate slots of `source.agent`. When a Claude Code subscription hits its window, or an engine loops mid-run, the owner cannot hand the dirty worktree to `codex`, `pi`, or an ACP engine on the same machine.
2. **Cross-engine `requestedModel` contamination.** The replacement `start_worker` copies `requestedModel` / `modelSource` verbatim. A Claude model id handed to `CodexAdapter` (or vice versa) fails at startup.
3. **No progress for a worker that never called `report`.** `ledger.handoff.build()` aggregates settled `sh_report` rows only. A worker interrupted by a quota wall, a manual stop, or a warm switch has its real progress (prompts, edited files, commands, uncommitted Git state) only on the Connector machine, already extractable deterministically (`<= 32 KiB`) by `collectWorkerCheckpoint()` (`apps/connector/src/worker-checkpoint.ts`).
4. **Guards keyed on one literal.** `dispatch.ts` refuses `send` / `interrupt` / resume to a handed-off worker only when `lastOutcome === "superseded:account_handoff"`, and `ledger-events.ts` has no notion of a superseded worker at all. That is safe only because today's source is always idle with no events in flight.

Extending handoff to running workers and other engines must preserve three invariants:

- **Single-writer worktree.** Two coding-agent processes never write the same worktree, and a superseded source can never be relaunched (auto-resume, stall respawn, idle-cold relaunch on `send`) after its worktree was adopted.
- **Honest blind-verification heterogeneity.** If `claude-code` and `codex` both edited a branch through in-place handoff, neither qualifies as the blind reviewer of that branch. Heterogeneity is judged by `agent` kind, the same granularity `resolveBlindVerifierTarget()` uses today (distinct slots of one agent never count as distinct engines, per `ADR-0014`).
- **Event-delivery ordering.** Late events from a superseded process are acknowledged and recorded, never acted on (see `formal/README.md`).

## Decisions

### 1. Generalize `executeColdHandoffWorker` into `executeInPlaceHandoff` (same online machine only)

Preconditions common to every case: the Thread is not archived/archiving, write handoffs pass the `ADR-0011` dependency gate (`checkThreadWriteBlocked`), the source machine is online, and the source has a repository. Cross-machine continuation stays on the existing `export_worker_patch` + `initialPatch` relay.

Accepted source states:

| Case | Source condition | Notes |
| :--- | :--- | :--- |
| **Parked cold** | `state === "idle" && lastOutcome === "error:rate_limited"` | Existing `ADR-0014` case; target may now be another slot of the same agent **or** another agent/profile. The source is removed from the parked-slot index (`cooldowns.removeParkedWorker`). |
| **Idle pivot** | `state === "idle"`, `sessionId !== null`, `worktreeStatus` not `cleaned`/`cleaning`, `lastOutcome` not `superseded:*` / `account_missing` / `cancelled*` / `start_failed*` | Switch engine/profile on the same worktree without a second checkout. |
| **Stall rescue** | `state === "broken" && lastOutcome === "error:stall"`, `sessionId !== null`, worktree intact | The watchdog's second strike already killed the process (`ledger-events.ts` settles stalls as `broken` / `error:stall`); the worktree is untouched. The open failure question for that worker is closed as `superseded_by_handoff`. |
| **Warm** | `state === "running"` and `sessionId !== null` (the run has materialized its worktree/session) | Kills the running process on the Connector before the successor starts. Requires the `inPlaceHandoff` Connector capability (Decision 5). Never automatic (Decision 2). |

Always refused, with a specific `code`:

- `starting`, `queued`, `recovering`, `lost` (a Connector auto-resume may be in flight), and `broken` other than `error:stall`;
- `workerRelation === "sibling"` probes and any worker that is the verifier of a running gate review (`qualityGates.getByVerifier(...)`);
- a builder whose gate is warm (`isWarmGateActive(gateStatus)`: `checking_local` / `pending_review` / `repairing`) — the gate must settle or be cancelled first;
- a parallel leg whose fan-out was cancelled.

The atomic `ledger.tx()` (no `await` between the read and the write, as today) does, in order:

1. re-read the source and re-check the state above (CAS);
2. pick the target slot (Decision 3) and refuse `no_alternate_slot` if none;
3. set the source `state = 'idle'`, `lastOutcome = 'superseded:account_handoff'` when the agent is unchanged and only the slot changes, else `'superseded:engine_handoff'`; clear its `cmdId`-bound pending decisions (`closeOpenStartForWorker`, open `failure` / `unreported` questions for that worker);
4. settle every **undelivered** outbox command targeting the source (`send`, `interrupt`, `resume`) as not delivered with reason `worker_superseded`, so nothing can reach the source after the handoff;
5. register the successor row (`parentWorker = source`, same `branch` / `mode` / `contract` / `recipe` / `groupId` / `legRole` / `workerRelation` / `proposalDepth`; `profileId` = the target profile or `null` when the agent changed without a profile; `gateStatus = 'none'`, `repairRound = 0`; `lineageEnginesJson` per Decision 7), replace the `sh_parallel_group` leg reference, and recompute the Thread state;
6. append a `dispatch` timeline entry naming source → successor, both agents and slots, the case (`parked_cold` / `idle_pivot` / `warm`) and provenance.

After the transaction, enqueue `start_worker` with `handoffFromWorkerId`, `handoffReason` (`account_handoff` | `engine_handoff`) and `base: source.branch`. Idempotency stays keyed on `cmdId` (`ledger.workers.byCommand`), as today.

### 2. Otto performs handoffs autonomously; only killing a running process needs the owner's words

The goal is that the owner rarely touches handoff. Three trigger tiers share one implementation (`executeInPlaceHandoff`) and one target policy:

| Tier | Trigger | Decided by | Owner involvement |
| :--- | :--- | :--- | :--- |
| **A. Rate-limit auto handoff** | A worker parks as `error:rate_limited` and more than `autoHandoff.minWaitMinutes` (default **20**) remain before `limitedUntil` | Deterministic code at park time (no LLM call), next to the existing cooldown bookkeeping | None; quiet notice afterwards |
| **B. Stall / failure rescue** | `error:stall`, two consecutive failed runs of the same task, or Otto judging that an engine is looping | Steward via a new `handoff_worker` tool, sources limited to `idle` / parked / `error:stall` | None; quiet notice afterwards |
| **C. Mid-run switch** | A `running` source | `handoff_worker` with `warm: true`, accepted only when the current run is a `user` run whose owner message asks for it (provenance `user:<msgId>`), or from the Workspace / Owner API | One sentence in conversation, or one click |

Shorter rate-limit windows keep today's behaviour: the worker stays parked and the zero-LLM alarm resumes it when the window resets.

**Target policy (no new concepts).**

1. An alternate uncooled slot of the same agent, if any (the `ADR-0014` path).
2. Then, for workers dispatched with a profile, the profile's existing `fallbackProfiles` chain in order (today used only at dispatch time).
3. Then, for workers without a profile, an optional deployment setting `autoHandoff.agentOrder` (for example `["codex", "claude-code", "pi"]`). When unset, profile-less workers only get slot changes.

Every candidate must satisfy Decision 3 (same machine, model compatibility, installed, authenticated, uncooled, able to run `source.mode`).

**Guardrails.**

- **Budget:** at most `autoHandoff.maxEngineSwitchesPer24h` (default **2**) automatic cross-engine handoffs per Thread in a rolling 24 h; same-agent slot changes do not count. When the budget is spent, Otto stops and sends one decision card instead.
- **No ping-pong:** an agent already in the branch's write lineage (Decision 7) that is still cooling is never chosen as an automatic target.
- **Breaker:** every automatic handoff counts one hop toward the existing `autoHops` circuit breaker (`MAX_AUTO_HOPS = 8`); an owner message resets it as today.
- **Notices:** results are delivered at the `quiet` tier of `ADR-0015` ("handed X from claude-code to codex: rate limit resets in 3 h"), folded into the morning catch-up during quiet hours; refusals that block progress use the existing failure question.
- **Settings:** `autoHandoff = { enabled (default true), minWaitMinutes (20), maxEngineSwitchesPer24h (2), agentOrder? }` lives in the existing settings surface; `enabled = false` restores owner-only handoff.

### 3. Target resolution never leaks incompatible model ids and never moves machines

Input: `{ workerId, targetProfileId?, targetAgent?, targetAccount?, targetModel?, instruction?, cmdId, provenance }`. `targetProfileId` and `targetAgent` are mutually exclusive; with neither, the target agent is `source.agent` (pure slot change, the `ADR-0014` behaviour).

- **Profile target.** Resolve through `ledger.profiles.resolveForDispatch({ profileId, repoRef, requestedMode: source.mode })`, extended with a `pinDeviceId: source.deviceId` option so neither `deviceHint` nor the `fallbackProfiles` walk can pick another machine; refuse `profile_machine_mismatch` otherwise. A readonly-locked role profile (`architect` / `verifier` / `advisor`) is refused for a `write` source (`profile_readonly_locked`). The profile supplies `agent`, `account`, `model` and `reasoningEffort`.
- **Agent target without a profile.**
  - `source.requestedModel` is **never** inherited when `targetAgent !== source.agent`.
  - An explicit `targetModel` must pass `acceptsAgentModel(agentModelCatalogFor(machine.modelCatalogs, targetAgent), targetModel)`; otherwise `requestedModel = null`, `modelSource = "agent-default"`.
  - `targetAgent` must be installed on the machine and able to run `source.mode` (`agentCapabilities[targetAgent]`), and authenticated per its non-intrusive `authStatus`.
- **Same agent.** `requestedModel` / `modelSource` are kept unless `targetModel` overrides them (validated the same way).
- **Slot.** `ledger.cooldowns.pickSlot(machine, { agent: target, model, requestedAccount: targetAccount ?? "auto", excludeSlots })`. `excludeSlots` contains the source slot only when the agent is unchanged. `observedModelId` is passed only when the agent is unchanged (the source's observed model says nothing about another engine).

### 4. Connector: supersede-stop, adoption ladder, local refusal

`handoffFromWorkerId` handling in `WorkerManager` changes as follows (behind the `inPlaceHandoff` capability; legacy cold handoff keeps today's path):

- **Supersede-stop instead of a bare adapter stop.** The source is stopped through the same internal sequence as `WorkerManager.stopProcess()` (cancel a pending auto-resume timer, set `stopRequested` if it is still launching, adapter stop, `flushDeferredSends(prev, "superseded")`, `cleanupOrphans`, `watchdog.forget`, drop `runPrompts`), with two differences: the local state becomes `idle` / `superseded:<handoffReason>` (not `stopped`), and `pumpQueuedWorkers()` is **not** called — the successor, already upserted as `starting` before this point, keeps the repository's serial write slot. For a running source this emits `settled{outcome:"aborted"}` like any stop, keeping the event sequence contiguous for Steward's fence (Decision 5).
- **Adoption ladder (no silent loss, no owner step).** For a `write` handoff with the capability, the Connector resolves the source worktree in order and reports which step won in the successor's `started` event (`adoption: "row" | "branch_lookup" | "recreated"`):
  1. **Row:** the local source row names a worktree that exists on disk → adopt it (uncommitted edits kept).
  2. **Branch lookup:** the row is missing or stale → `git worktree list --porcelain` in the repository, restricted to Otto's worktrees root, finds the directory checked out on `source.branch` → adopt it (uncommitted edits kept).
  3. **Recreate:** the branch exists but no worktree does → the uncommitted edits were already gone; create a fresh worktree on `source.branch` and record a timeline note.
  4. **Missing:** neither branch nor worktree exists → reject with `handoff_source_missing`. Steward raises no question; it falls back automatically to an ordinary new-session continuation through `decideContinuation()` (with the handoff brief) and sends a quiet notice.

  The current behaviour of silently creating a new worktree from `base` while a dirty directory may still exist is removed.
- **Local refusal.** `send`, `interrupt`, `resume` and direct worker commands (`ADR-0001`) addressed to a locally `superseded:*` worker are rejected with `worker_superseded` and never trigger an idle-cold relaunch, whatever Steward believes. `reconcileStartup()` treats `superseded:*` rows as terminal (no tail check, no auto-resume).

### 5. Steward: terminal `superseded:*` fence and guard generalization

- **Event fence (`apps/steward/src/ledger-events.ts`).** When `worker.lastOutcome` starts with `superseded:`, every incoming event for that worker (`started`, `progress`, `report`, `settled`, `broken`, `lost`, `resumed`, `process_exit`, `proposal`) is acknowledged — `worker_ack.processedUpTo` advances exactly as for any other event — but does not change `sh_worker.state` / `lastOutcome`, open questions, mark the Thread unread, queue wakes or notifications, or fire gate, advisor, relay or parallel-group hooks. Two facts are still recorded: a late `report` is kept as a timeline `note` ("late report from superseded worker, not acted on") with its summary, and a `settled{error, errorClass:"rate_limited"}` still updates `sh_agent_cooldown` for the source slot, because it is true about that slot. This changes reduction, not acknowledgement; the event-delivery regressions and `node scripts/verification/run-tla.mjs` (with both negative controls) must pass, per `formal/README.md` and `AGENTS.md`.
- **Guards.** Every literal `lastOutcome === "superseded:account_handoff"` check (the `send` / `interrupt` / stop refusals in `dispatch.ts`, `cold-handoff.ts` `already_superseded`) becomes `startsWith("superseded:")`. The direct worker chat path (`history-subscriptions.ts`) refuses superseded workers before relaying. `handoff.ts` `resumableSession()` already treats `superseded:*` as unresumable.
- **Capability gating.** `HelloMessageSchema.capabilities` gains `inPlaceHandoff?: boolean`. Warm, stall-rescue and cross-engine handoff, the adoption ladder, and `handoffReason` are offered only to Connectors advertising it; for older Connectors tier A degrades to the `ADR-0014` same-agent slot change and tiers B/C report `capability_missing`. Old Steward versions ignore the field.

### 6. Connector-local, zero-RTT L1 checkpoint injection

- After the supersede-stop (Decision 4) settles and before the successor adapter starts, the Connector runs `collectWorkerCheckpoint()` locally on the source: normalized history for `pi`, `claude-code` and `codex` (`session-history.ts`); ACP adapters and `CommandAdapter`, which have no transcript normalizer yet, contribute Git facts only (`collectGitFacts`). Collection is bounded (`<= 3 s`) and non-fatal: on timeout or error the successor starts with Steward's brief alone and a `progress{phase:"handoff_checkpoint_skipped"}` event.
- The checkpoint is rendered as a `【本机交接检查点（L1）】` block, `<= 8 KiB`, redacted with the Connector's `redactionSecrets()`, and wrapped as untrusted peer-agent data (`wrapPeerAgentMessage`), since it echoes another engine's notes and tool arguments. Contents: initial goal, last prompt, last step, modified files, recent commands, and the `git status` / ahead / dirty summary.
- **Placement.** Steward's prompt is `repoContext + renderHandoffBrief() + blueprint + continuation/instruction`. Steward emits a fixed marker line `⟦otto:l1-checkpoint⟧` between the handoff brief and the continuation text; `escapeMarkers()` already neutralizes `⟦…⟧` in owner and repository text, so the marker cannot be spoofed. The Connector replaces the first marker with the block (or removes it when collection was skipped). Without a marker (legacy prompt), the block is prepended to the task text.
- **No recursive growth.** `stripHandoffPrefix()` in `worker-checkpoint.ts` is extended to strip the L1 block and the handoff brief, so chained handoffs (A → B → C) never nest earlier checkpoints into `initialGoal` / `lastPrompt`.
- Steward does no extra `worker_checkpoint` round-trip: the source always lives on the same Connector.

### 7. Cumulative write lineage for blind gates (migration `078_in_place_engine_handoff`)

- Migration `078_in_place_engine_handoff` adds `lineageEnginesJson TEXT` to `sh_worker`. Fresh `write` workers store `[agent]`; an in-place `write` handoff stores `union(source.lineage, [targetAgent])`; relay continuations that adopt a branch (`decideContinuation` new sessions on the same branch) also union the previous leg's lineage. Legacy `NULL` rows read as `[agent]`.
- `apps/steward/src/dispatch.ts` `resolveBlindVerifierTarget()` (and the cross-family choice in `pickHeterogeneousReadonlyTarget()` for advisor consults) excludes every agent in the builder's lineage, both when ordering `verifier` profiles and when choosing a machine agent. If no agent outside the lineage is available, the existing same-agent fallback applies (clean session, flagged as non-heterogeneous in the gate receipt), unchanged from current gate policy.

### 8. Workspace and API surface

- `POST /app/api/workers/:id/handoff` (CSRF + session like other worker mutations). `/app/api/workers/:id/cold-handoff` stays as an alias that forces the same-agent, slot-only target.
- The Worker session drawer gains an "In-place handoff" action listing, for the source machine only, the enabled profiles and the `(agent, slot)` pairs that are installed, authenticated and uncooled, plus an optional one-line note (`instruction`, `<= 500` chars, marker-escaped). A warm handoff asks for an explicit confirmation naming the process that will be stopped.
- The existing rate-limit hold banner offers the same picker instead of the same-agent-only button, for owners who want to act before tier A fires.
- The Thread drawer shows each automatic handoff (tier, reason, source → target) from the timeline, and the remaining 24 h budget.
- Refusal codes are returned verbatim (`worker_not_handoffable`, `gate_active`, `profile_machine_mismatch`, `profile_readonly_locked`, `model_not_accepted`, `agent_unavailable`, `no_alternate_slot`, `machine_offline`, `capability_missing`, `thread_unavailable`, `already_superseded`).

## Verification

- Steward unit tests (`workerd` and `STEWARD_TEST_RUNTIME=node`): tier A threshold (19 vs 21 minutes left), target order (slot → `fallbackProfiles` → `agentOrder`), 24 h budget exhaustion turning into one decision card, ping-pong exclusion, `autoHops` increments, tier C refusal without owner-message provenance, `handoff_source_missing` falling back to a new-session continuation, state matrix accept/refuse, CAS on concurrent handoffs of one source, model reset/validation, device pinning, outbox settlement of pending `send` / `interrupt`, lineage union and verifier exclusion, and the event fence for each late event type (including the cooldown and late-report exceptions).
- Connector tests: supersede-stop does not schedule auto-resume or pump the serial queue; each adoption-ladder step (row, branch lookup, recreate, missing); `worker_superseded` refusal; marker replacement and `stripHandoffPrefix` on a chained handoff.
- Event-delivery regressions plus `node scripts/verification/run-tla.mjs` with both negative controls, because `ledger-events.ts` reduction changes.
- `prod-verify-manifest.ts` and `AGENTS.md` migration range extended to `078`.

## Consequences

- Rate-limited and stalled workers continue on another slot or engine on the same machine without the owner doing anything, keeping the dirty worktree and skipping `setupHook`; the owner only states mid-run switches.
- Automatic switching is bounded per Thread, cannot ping-pong between cooling engines, and shares the existing `autoHops` breaker.
- Progress from runs that never reported reaches the successor deterministically, at zero LLM cost and no extra WebSocket round-trip.
- A superseded worker cannot be resumed, steered, or relaunched by any path, and its late events cannot reopen questions or trip gates.
- Cross-engine startup failures from foreign model ids are prevented by construction, and blind review stays heterogeneous across the whole write lineage.
- Older Connectors keep working with the `ADR-0014` path only; the new cases appear once they upgrade.

## 增补（2026-12-28）

自动接力依次尝试同模型换槽、同引擎显式 fallbackModels、fallbackProfiles 和全局 agentOrder。保留原机与单写者守卫。
