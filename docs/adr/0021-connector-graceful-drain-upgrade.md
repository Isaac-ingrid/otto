# ADR-0021: Connector Drain Mode and Low-Interruption Upgrades

- Decision: Accepted (proposed 2026-12-23, revised 2026-12-24, reconciled 2026-12-28)
- Implementation: [Implemented](../../apps/connector/src/drain.ts)
- Verification: Local regression coverage in [drain-upgrade](../../apps/connector/test/drain-upgrade.test.ts). Production verification is outside this record.

Builds on [ADR-0004](0004-native-windows-connector.md),
[ADR-0015](0015-always-on-governance-and-quiet-routing.md),
[ADR-0016](0016-cross-engine-in-place-handoff.md),
[docs/design/connector-do-protocol.md](../design/connector-do-protocol.md), and
`apps/connector/src/upgrade.ts` (issue #26).
Plan and staging: [docs/plan/archive/orca-selective-adoptions.md](../plan/archive/orca-selective-adoptions.md) (Stage 6).

## Context

`otto upgrade` (`apps/connector/src/upgrade.ts`) runs `npm install -g` for the target version, reinstalls the service unit, and restarts a running daemon immediately. On restart, `WorkerManager.stop()` leaves worker processes to exit when stdin closes; the next boot's `reconcileStartup()` marks interrupted runs `lost` and schedules an automatic `--resume` (at most 2 per hour).

That recovery works, but a restart in the middle of a turn still:

- kills tool calls, test runs, `setupHook`, `premerge_verify` and probes mid-flight, costing a resume cycle or a failed hook;
- lets Steward keep sending new `start_worker` commands until the socket drops; on reconnect, `connector-protocol.ts` replays queued `start_worker` rows to the machine;
- requires the owner to pick a quiet moment by hand.

Protocol facts that shape the design:

- `HelloMessageSchema.capabilities` is sent only on connect; the only periodic frame is `ping`/`pong` with no payload, so state that changes mid-connection needs a new frame.
- A failed `start_worker` result goes through `handleCmdResult()` → `markStartFailed()`, which breaks the worker.
- The outbox already supports `held = 1` rows (released by `UPDATE outbox SET held = 0` in `steward.ts`), and queued-start replay skips held rows.
- The package ships a single bundled `dist/cli.js` with zero runtime dependencies, but spawned helpers (for example `dist/mcp/report-server.mjs` for Claude Code workers) are read from the installed package path at spawn time.

## Decisions

### 1. A `draining` machine state

- New Connector → Steward frame `machine_status { draining: boolean, drainingSince?: number }`, sent on change and after every `welcome`. It is sent only when the `welcome` advertises `features.machineStatus` (new optional field); older Stewards never receive it.
- Steward keeps `draining` in the machine's live view (`online: true, draining: true`) and in the Workspace machine list.
- While a machine drains, new work avoids it: `start_worker`, readonly probes, `premerge_verify`, scheduled `probe` routines and blind-review placement treat it as unavailable. Profile resolution walks `fallbackProfiles` to another healthy machine; otherwise the command is enqueued with `held = 1` and a quiet notice. Queued-start replay on reconnect skips a draining machine.
- Commands for already-running workers on that machine (`send`, `stop_worker`, diffs, checkpoints, history) work normally.
- **Race guard.** A `start_worker` that reaches a draining Connector is rejected with `machine_draining`. `handleCmdResult()` gets an explicit branch for that code: the outbox row is set back to `queued` with `held = 1` and the worker stays `queued`, instead of `markStartFailed()`.
- When the machine reports `draining: false` (or reconnects without it), Steward clears `held` on that machine's rows that were held for draining.

### 2. Local drain coordination and the CLI

- Drain state lives in `connector.sqlite` (`daemon_control`: `drainRequestedAt`, `drainDeadline`, `drainReason`), polled by the daemon every second. No signals or sockets, so macOS, Linux and native Windows behave the same.
- **Active work** = workers in `starting | running | recovering`, plus running worktree hooks, `premerge_verify` trials and probes. Hot-idle processes do not count; they are reclaimed normally.
- `otto drain [--timeout 15m] | --cancel` enters or leaves drain mode for maintenance.
- `otto upgrade --drain [--timeout 15m] [--restart-on-timeout]` (`--force` keeps today's immediate restart):
  1. **Preflight**: `npm view @isaac2ingrid/otto@<target> version`; failure leaves the daemon untouched.
  2. **Drain**: set the drain row; the daemon announces `draining` and the CLI lists active work.
  3. **Wait**: until active work is zero or the timeout.
  4. **Timeout**: by default cancel the drain and exit non-zero with the remaining work listed; nothing was installed, so disk and memory stay on the same version. With `--restart-on-timeout`, continue and rely on `--resume` recovery.
  5. **Install and restart**: `npm install -g`, clear the drain row, `installer.install()` + restart. Installing only after the drain keeps helpers spawned during the drain on the version the daemon is running.

### 3. Otto upgrades Connectors by itself, with local consent

- A Connector-local setting `autoUpgrade: off | notify | drain` (default `notify`), changed only on the machine (`otto config auto-upgrade drain`), like repository write policies. Steward cannot change it and cannot trigger an install remotely.
- `notify`: once a day the Connector runs the preflight; if a newer version within the same major exists, it tells Steward, which shows a quiet notice (folded into the morning catch-up).
- `drain`: the Connector also performs the upgrade itself with the Decision 2 sequence, but only when nothing is active at the start, preferably inside the deployment's quiet hours (`ADR-0015`) when configured, with a 30-minute drain timeout. On timeout it cancels and retries at the next opportunity, never with `--restart-on-timeout`. Major-version upgrades always stay manual.
- Before restarting for an automatic upgrade, idle rate-limit-parked workers need no action: their cooldown state is in Steward and resumes after reconnect.
- Each automatic upgrade is reported (`from → to`, duration, drained workers) as a quiet notice and a machine timeline entry. A failed restart is handled by the existing supervisor and service manager; repeated boot failure surfaces through the existing `version_mismatch` / offline diagnostics.

## Verification

- Connector tests: drain row lifecycle, active-work counting (hooks and probes included, hot-idle excluded), `machine_draining` refusal, timeout cancel without install, install-after-drain ordering, `autoUpgrade` gating (same-major only, never on major, never with active work).
- Steward tests (`workerd` and Node): `machine_status` handling, placement skipping draining machines with `fallbackProfiles`, `held` on refusal and release on drain end, queued-start replay skipping draining machines, no `markStartFailed()` for `machine_draining`.
- Windows: run the drain and upgrade path on a native Windows service per `ADR-0004` (the connector suite's Windows caveats in `AGENTS.md` apply).

## Consequences

- Manual upgrades finish without killed tool calls or interrupted hooks, and new work is routed elsewhere while a machine drains.
- With `autoUpgrade: drain`, Connectors stay current without the owner choosing a moment, while installs remain a local decision of each machine.
- No Steward schema migration is required; the protocol additions are optional fields and one optional frame.
