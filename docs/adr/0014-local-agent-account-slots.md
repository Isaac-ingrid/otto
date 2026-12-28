# ADR-0014: Named Local Agent Account Slots — isolated local CLI credentials, slot-scoped cooldowns, and device-code onboarding

Status: accepted (2026-12-15; Stages 1–4 implemented and verified across protocol, connector, steward workerd & node, and Chromium Playwright). Builds on [ADR-0007](0007-local-agent-model-selection.md),
[docs/plan/archive/multi-agent-orchestration-and-gates.md](../plan/archive/multi-agent-orchestration-and-gates.md) (`sh_agent_profile`),
and [docs/plan/archive/agent-autoloop-adoptions.md](../plan/archive/agent-autoloop-adoptions.md) (`sh_agent_cooldown`).
Plan and staging: [docs/plan/archive/local-agent-account-slots.md](../plan/archive/local-agent-account-slots.md).

## Context

Each Connector machine currently runs each local coding agent (`codex`, `claude-code`, `pi`, etc.) against a single default credential home (`~/.codex`, `~/.claude`, `~/.pi/agent`). On the Steward side, `sh_agent_cooldown` tracks non-`pi` quota windows at `(deviceId, "agent:" + agent)` granularity.

In practice, owners frequently hold multiple legitimate subscriptions or billing accounts on the same workstation (e.g., multiple ChatGPT Plus / Team Codex subscriptions or personal + work Claude Code logins). Today this runs into three structural limits:

1. **Single-slot ceiling per machine.** A machine can authenticate only one `codex` or `claude-code` login at a time without manually juggling environment variables and restarting the daemon.
2. **Coarse cooldown blast radius.** When one subscription hits its rolling quota window (e.g., a 5-hour Plus window), `sh_agent_cooldown` parks the entire `(deviceId, "agent:codex")` scope even if another local subscription on the same box has full headroom.
3. **Remote onboarding friction.** Adding or re-authenticating a local subscription on a home desktop while away from the keyboard currently requires SSH or remote desktop access, even though `codex login --device-auth` supports a headless RFC 8628 verification URL + short code flow that never exposes tokens to the relay.

At the same time, Otto's core security and session boundaries must hold:
- **Credentials stay on local disk.** Tokens, OAuth refresh keys, emails, and `auth.json` files must never leave the Connector machine.
- **Session resume is directory-bound.** Both `CodexAdapter` (`CODEX_HOME`) and `ClaudeAdapter` (`CLAUDE_CONFIG_DIR`) resolve `--resume <sessionId>` and raw JSONL transcripts from the account directory that created the session; switching accounts mid-session cannot transparently `--resume`.
- **Same model family stays same model family.** Two Codex accounts do not constitute heterogeneous engines for blind gate verification or cross-family `advisor_consult`.

## Decisions

1. **Named local account slots live on the Connector with mirrored user config and isolated file-backed auth; Steward sees only opaque metadata.**
   - A slot is identified per `(deviceId, agent)` by a strict slug (`ACCOUNT_SLOT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/`), reserving `"default"` (the machine's standard `~/.codex` / `~/.claude`) and `"auto"` (Steward's automatic slot selector).
   - Managed slots store isolated CLI state under `<ottoStateDir>/accounts/<agent>/<slot>/` (`0o700` permissions). Advanced users may also mount an existing directory via CLI `--dir <path>` (`managed: false`).
   - **Config mirroring & auth isolation (learned from `stablyai/orca` `#57209`, `#63357`, `#64387`):**
     - Managed homes must NOT start as empty shells that drop user settings. Before first sign-in and before launch, Connector atomically copies pure user configuration (`~/.codex/config.toml`, `~/.claude/settings.json`) and links shared non-auth resources (using Windows `'junction'` on `win32` to avoid privileged symlink `EPERM`, and `@~/.claude/CLAUDE.md` import for Claude). If the source config is temporarily unreadable or empty, Connector keeps the last successfully mirrored copy and warns rather than wiping config.
     - Managed Codex homes explicitly enforce file-backed credential storage (`cli_auth_credentials_store = "file"`) in the mirrored `config.toml`, preventing multiple `CODEX_HOME` directories from colliding on a single OS Keychain/Keyring entry.
     - Credentials (`auth.json`, `.credentials.json`) and runtime history (`sessions/`, `projects/`, `history.jsonl`, `*.sqlite*`) are **never** copied, symlinked, or hard-linked across homes.
   - **Local duplicate-account detection:** Connector derives a one-way local identity fingerprint (`identityHash`, plus `authMode`) from `auth.json` / `.credentials.json` inside `LocalStore` to reject or warn on signing the same subscription into two distinct slots. Neither the fingerprint nor any email/JWT/token ever crosses the WebSocket.
   - V1 activates `codex` (`CODEX_HOME`) and `claude-code` (`CLAUDE_CONFIG_DIR`); the schema, protocol, and `LocalStore` table (`agent_account`) are keyed generically by `agent` so `pi` (`PI_CODING_AGENT_DIR`) and `opencode` plug in later without schema rework.
   - Connector `hello` (and incremental capability updates) advertises per-agent slot summaries `{ slot, managed, enabled, priority, authStatus, needsSignIn }` (`ready | unauthenticated | unknown`). No tokens, emails, account IDs, or directory contents cross the WebSocket. Quota telemetry fields are deliberately left out of V1 until a CLI actually emits them.
   - **Priority convention:** the implicit `default` slot has `priority = 0`; slots created by `otto account add` default to `priority = 100` (owner-adjustable). Lower values are preferred.

2. **Full local CLI lifecycle plus strong-auth Web remote onboarding for `codex --device-auth`, with pending guards and history-preserving removal.**
   - Local CLI (`otto account add|login|list|enable|disable|remove <agent> <slot>`) works for all supported V1 agents (`codex`, `claude-code`) and runs the native interactive login inside the slot's isolated `CODEX_HOME` / `CLAUDE_CONFIG_DIR`.
   - Web Control Plane (`Machines` pane) supports creating, re-authenticating, enabling/disabling, and removing **managed** slots on an online machine, strictly gated by `session.recent` (password/passkey auth within 10 minutes), same-origin `Origin`, `X-CSRF-Token`, and `sh_web_request` idempotency.
   - **Pending-slot guard & re-auth snapshot rollback (learned from `stablyai/orca` `#68293`):**
     - A newly created slot stays marked `needsSignIn = true` and is strictly excluded from scheduling and `"auto"` selection until sign-in writes a valid credential file.
     - Re-authenticating an already signed-in slot snapshots existing `auth.json` bytes first, detects completion only on actual credential byte change (`current !== initial`), and restores the snapshot on cancel, timeout, or crash so an aborted re-login never destroys a working slot.
   - **Disk-safety fence & history preservation:**
     - Web and CLI `remove` may delete files **only** inside Connector-managed directories under `<ottoStateDir>/accounts/<agent>/<slot>/` with canonical `realpath` containment checks (and Windows transient-lock retries for `EPERM`/`EBUSY`). System `default` (`~/.codex` / `~/.claude`) and external `--dir` mounts can only be disabled or unbound — never deleted from disk.
     - By default, removing a managed slot deletes its credentials (`auth.json` / `.credentials.json`) and mirrored config while **preserving `sessions/`, `archived_sessions/`, and `history.jsonl`** so past `raw_process` transcripts remain readable; only an explicit CLI `--purge-history` flag deletes the entire directory.
      - Removal is a **soft delete**: the `agent_account` row stays as a read-only tombstone (`enabled = 0`, `removed = 1`, `dirPath` retained) so history lookups for workers that ran on the slot still resolve. Tombstoned slots are never schedulable and never advertised as usable.
      - Removing (or disabling) a slot that still has live or parked workers (`starting`, `running`, `recovering`, `queued`, or `idle` with `lastOutcome = 'error:rate_limited'`) is refused unless the caller passes `--force` (CLI) / `force: true` (Web, still `session.recent`-gated); forced removal leaves those workers to fail closed per decision 5.
   - **Online-only command channel:** every account operation sent from Steward to a Connector (`account_upsert`, `account_remove`, `account_login_start`, `account_login_cancel`) travels over the existing request/response connector RPC pattern used by `repoSkillOp` (bounded `AbortSignal.timeout`), **never** through the durable outbox or `sh_offline_dispatch`. If the machine is offline the request fails immediately; a reconnect can never replay a stale removal or spawn a stale login hours later. Long-running sign-in is split in two: the RPC returns `{ loginId, verificationUrl, userCode, expiresAt }` at once, and completion, failure, cancel or timeout arrives asynchronously as an `account_status` frame correlated by `loginId`, followed by a refreshed slot summary.
   - **V1 Web remote login scope:** Only `codex` supports Web-initiated remote login in V1 via `codex login --device-auth`. The Connector spawns at most one active login subprocess per `(deviceId, agent, slot)` with a **15-minute (`900_000 ms`) timeout** matching Codex's device-code lifetime and a cancel handle, strips ANSI output, parses only after the `one-time code` marker (requiring trailing whitespace on the code so streamed chunks are never truncated) plus an allowlisted verification URL (`https://auth.openai.com/...` / `https://chatgpt.com/...`). Tokens write directly to local `CODEX_HOME/auth.json` and never touch Steward. `claude-code` slots show a copyable local CLI login command in the UI until a stable headless device-auth flag exists.
   - **Device-code prerequisite:** ChatGPT only redeems Codex device codes when "device code authorization for Codex" is enabled in the account's Security settings (Team/Enterprise workspaces: by an admin). The UI states this before starting a remote login, and a login that times out without completing reports this as the most likely cause rather than a generic failure.

3. **Slot-scoped quota cooldowns (passive, zero private OAuth polling) with backward-compatible keys.**
   - `sh_agent_cooldown.scopeKey` extends from `agent:<agent>` to:
     - `agent:<agent>` when the worker runs on the implicit/default slot (`account == null || account === "default"`), preserving 100% compatibility with existing rows and single-account machines;
     - `agent:<agent>:<slot>` when the worker runs on a named non-default slot (`plus-a`, `work`, etc.).
   - `cooldowns.scopeFor()` takes the worker's `account`, and **every** call site that records, checks **or clears** a cooldown passes it. In particular the clears on `started` and on `settled: reported` must clear only the worker's own slot scope: a successful run on `plus-b` must never clear the `default` (`agent:codex`) or `plus-a` cooldown, and must clear `plus-b`'s own. Cooldown notices and timeline labels name the slot (e.g. `codex (plus-a)`).
   - `cooldowns.alternativesFor(deviceId, scopeKey)` includes other healthy, uncooled slots of the same agent on the same machine alongside other agents.
   - Otto intentionally does **not** poll undocumented upstream OAuth usage endpoints (such as `/api/oauth/usage`); quota state stays driven by real CLI rate-limit responses.
   - Before launching a worker on a managed slot, Connector performs a short auth-readiness wait (`<= 1_500 ms`) to avoid transient mid-write reads of `auth.json`.

4. **Two-tier scheduling: explicit `AgentProfile.account` plus deterministic `"auto"` selection.**
   - `AgentProfileSchema` gains optional `account?: string` (`"auto"`, `"default"`, or a slot slug). Omitting `account` means `"auto"`. On a machine with no named slots `"auto"` resolves to `default`, so existing single-account behavior is unchanged.
   - **Behavior change is explicit, not silent:** once an owner adds a named slot on a machine, profiles without an explicit `account` start spreading across that machine's slots. This is the intended outcome of adding a slot, and it is made observable: every worker start records the chosen slot on the Thread timeline and in the worker card (`codex @ plus-b`), and `otto account add` / the Web add flow print a one-line notice that unpinned profiles on this machine will now use automatic selection. Owners who want the old behavior pin `account: "default"`.
   - Explicit slots (`account: "work"`) pin dispatches to that slot (failing over via `fallbackProfiles` if unavailable or cooling).
   - **`"auto"` selection rule (sticky-fill + parallel spread):** The pool is every slot of `agent` on the machine — **including `default`** — that is `enabled`, not tombstoned, `needsSignIn = false`, `authStatus === "ready"`, and not in active cooldown:
     1. Prefer slots with `activeWorkers === 0` (idle first, so parallel `split` legs or `spawn_committee` members spread across distinct accounts rather than stacking bursts on one subscription);
     2. Tie-break by lowest `activeWorkers`, then lowest `priority` (`default` = `0`, added slots = `100` unless changed), then slug.
     This drains one rolling 5-hour window at a time during sequential work while spreading parallel fan-out across accounts automatically.
   - **Atomic pick-and-claim:** slot selection and the insert of the `sh_worker` row carrying `account` happen in one synchronous ledger transaction with no `await` in between, so two concurrent dispatches (or the legs of one fan-out) can never both claim the same "idle" slot. Batch dispatchers additionally pass the slots they already claimed in the batch.
   - Slots are machine-local. Multiple machines may share a slot slug (e.g., `plus-a`) so one `AgentProfile` can target it across machines, while cooldowns remain strictly per `(deviceId, scopeKey)`.

5. **Strict account pinning for existing workers; safe default hold with opt-in cold handoff on mid-run rate limits.**
   - `sh_worker` (migration `075`) and Connector `LocalStore.worker` persist `account TEXT` (`NULL` = `default`).
   - Every continuation (`send_to_worker` relaunch, `resume_worker`, stall respawn, `raw_process` / `history` reads) **must** bind the worker's persisted `account` so `CODEX_HOME` / `CLAUDE_CONFIG_DIR` matches the originating session files.
   - **Fail closed on a missing slot:** if a continuation targets a worker whose pinned slot no longer exists, is tombstoned, or is disabled, the Connector refuses with `account_missing` and the worker settles visibly. It never falls back to `default` or any other slot, because that would either `--resume` a session id from the wrong home or silently run under a different subscription.
   - When an in-progress worker hits a quota rate limit, Otto keeps its existing safe default: park the worker in `idle` (preserving worktree, session, and pinned account) for zero-LLM auto-resume when the slot's cooldown resets. When the same machine has uncooled alternate slots for that agent, the cooldown notice/card surfaces them and lets the owner trigger an explicit cold handoff (new session on the alternate slot + handoff brief in the same worktree/thread).
   - **Cold handoff is atomic and single-writer:** in one ledger transaction, the handoff (a) marks the parked worker superseded (it can no longer be resumed or sent to), (b) removes it from the cooldown row's `parkedWorkerIds` so the `cooldown_due` wake can never resume it, and (c) inserts the replacement worker on the alternate slot bound to the same worktree. If any step fails, nothing changes and the parked worker stays resumable. At no point may two workers be eligible to write the same worktree.

6. **Cross-engine blind verification invariants are unchanged.**
   - `account` does **not** alter model-family identity. A `codex` blind verifier or `advisor_consult` still cannot review a `codex` builder regardless of whether they use `plus-a` and `plus-b`. When a blind verifier legitimately runs on `codex` (reviewing a `claude-code` or `pi` builder), it may pick any healthy uncooled `codex` slot via normal `"auto"` selection.

## Consequences

- Owners with multiple Codex or Claude Code subscriptions on one workstation can isolate credentials cleanly, avoid whole-agent cooldown lockouts, spread parallel fan-out legs across subscriptions, and onboard new Codex slots remotely from the browser without ever moving credentials off local disk.
- Delivery is staged so the highest-risk surface lands last: local CLI and adapters first, then slot-scoped cooldowns and scheduling, then read-only Web visibility, and only then Web-initiated sign-in and slot mutation.
- Single-account machines experience zero migration overhead: existing `~/.codex` / `~/.claude` work as `default` with identical cooldown keys and session paths.
- Multi-account usage against third-party subscription plans remains subject to each provider's Terms of Service; Otto provides clean local credential isolation and passive cooldown handling, not anti-detection or quota-scraping mechanisms.

## 增补（2026-12-28）

同槽短时间内两个不同模型连续限流时，疑似共享额度池熔断三分钟。明确额度或重置证据才升级正式冷却。到期每域先恢复一个真实任务，成功后逐个释放。
