# ADR-0001: Otto Foundation Baseline — Identity, Architecture, Auth & Workspace

Status: accepted (2026-11-09; consolidated baseline covering Otto's project creation and active foundational architecture).

Amended by later ADRs where noted:
- Workspace dark instrument-panel visual system: [ADR-0002](0002-dark-instrument-panel-theme.md)
- Durable, serial, cancellable Steward turns: [ADR-0003](0003-turns-are-serial-and-cancellable.md)
- Native Windows connector support: [ADR-0004](0004-native-windows-connector.md)
- Conversable Thread sub-topics: [ADR-0009](0009-conversable-thread-subtopics.md)
- Scoped Owner API tokens & event stream (`/api/v1/*`): [ADR-0018](0018-scoped-owner-api-and-event-stream.md)
- Local-First runtime (`otto local`) & model-optional delegation: [ADR-0023](0023-local-first-onboarding-and-model-optional.md)

---

## Context

Otto is a self-hosted Personal Engineering Steward for a single owner: one durable Steward coordinates local coding agents running on the owner's own computers over outbound-only WebSockets, keeping repositories, local credentials, and raw session transcripts on local disk.

This ADR establishes Otto's project-creation identity and consolidates the active foundational architectural decisions that all subsequent Otto ADRs build upon.

---

## Decisions

### 1. Product identity & package namespace

- **Product & mark.** The product is **Otto**, represented by the lowercase wordmark `otto` in the three-colour palette (`#DF806D`, `#438CA9`, `#D9A441`).
- **Owner-scoped npm namespace.** The public connector CLI is published as `@isaac2ingrid/otto` (binary `otto`, `bin/otto.js`), and the private workspace packages are `@isaac2ingrid/protocol`, `@isaac2ingrid/steward`, and `@isaac2ingrid/preview-machine`.
- **Standard runtime identifiers.**
  - Connector state directory & env: `~/.otto`, `OTTO_HOME`, `OTTO_MACHINE_NAME` (child agent env strips `OTTO_*`).
  - Node host env & VPS layout: `OTTO_DB_PATH`, `OTTO_CONFIG_DIR`, `/opt/otto`, `/etc/otto`, `/var/lib/otto`, `otto.service`, `otto-backup.timer`.
  - Session cookie & derivation prefixes: `otto_session` (`ws1.` prefix), `otto:keyid:v1`, `otto:channel-secret:v1`.
  - Worker & extension identifiers: branches `otto/<threadSlug>-<n>`, extension command `/otto` (`otto.command`, `otto.report-reminder`, `[otto:command <id>]`), MCP key `otto` (`mcp__otto__report`), service label `dev.otto.connector`, Worker name `otto-steward`.
  - Stable internal names: the coordinating role remains `steward` ([CONTEXT.md](../../CONTEXT.md)), and SQLite tables retain the `sh_` prefix.

### 2. Monorepo structure & execution baseline

- **Monorepo packages.** pnpm workspace with `packages/protocol` (shared wire types and validation), `apps/steward` (Cloudflare Worker / Durable Object + isomorphic Node 24 host), `apps/connector` (self-contained local Node daemon CLI), and `apps/preview-machine`.
- **Local agent adapters.** Coding agents sit behind the `AgentAdapter` contract, starting with `pi` and Claude Code and extending to Codex CLI, ACP v1 agents, and locally allowlisted command adapters.
- **Deterministic multi-machine selection.** Among machines that have the target repository, prefer user-named machine > Thread's last machine > online > most free worker slots. A unique winner dispatches; ties or no online machine route to `ask_user`.
- **Connector durability & reliability primitives.**
  - Local connector state uses `node:sqlite` transactions (`LocalStore`) for command state and persisted monotonic event `seq` counters.
  - Application-level bidirectional heartbeat (uplink ping / downlink pong with inter-frame timeout reconnect); `hello` re-delivers `failed(timeout)` commands deduplicated by `cmdId`.
  - Ambiguous-command detection writes `commandId` into custom session markers; stall detection requires both silence and low CPU before settling.
- **Model governance gates.** Steward model provider is configurable; changes to the steward prompt, tool definitions, `findCandidates`, or baseline model must pass the routing eval gate (wrong-route < 2%, missed asks < 3%, unnecessary asks < 15%). A daily budget soft cap stops automated events from waking the LLM while keeping template reports and owner messages active.

### 3. Owner API & local channel

- **No mandatory external chat platform.** Otto operates directly through its own local channel (`'local'`) without requiring a third-party messaging platform as the owner control surface.
- **Explicit-key Owner API (compatibility surface).** Deployments configured with `SERVER_KEY` (and optional `SERVER_KEY_PREVIOUS` rotation window) expose keyed owner routes (`POST /api/messages`, `GET /api/messages`, `POST /api/actions`, `POST /api/pairing`, `POST /api/login-link`), superseded for day-to-day browser login by Decision 5 and extended for scoped automation by [ADR-0018](0018-scoped-owner-api-and-event-stream.md).
- Outbound cards settle as structured `LocalMessage` objects with opaque action buttons rendered by `report-template.ts`; sensitive onboarding outputs (login links, pairing commands) are marked `private` and excluded from normal conversation feeds.

### 4. Web workspace

- **Unified conversation & ledger view.** The web workspace (`/app`, `/app/threads/:id`) reads and writes the same local channel as the Owner API (`sh_inbound` / `sh_outbound`). Threads focus routing and later gain independent conversable sessions ([ADR-0009](0009-conversable-thread-subtopics.md)).
- **Idempotent, CSRF-safe mutations.** Owner mutations carry a client request id (`sh_web_request`; run id `user:web:<id>`) so retries apply once and conflicting payloads under the same id are rejected. Requests require a valid session cookie, CSRF token header, same-origin `Origin`, and JSON body.
- **Zero-build static UI & strict CSP.** The workspace lives as plain HTML/CSS/ES modules under `apps/steward/ui/` (served behind session checks) with CSP `default-src 'none'` forbidding inline script/style. All DOM is constructed from text nodes (`h()`) with zero HTML sinks so repository or agent output is never parsed as HTML.
- **Live sync & localization.** Ledger mutations nudge connected workspace WebSockets to refresh state; streaming replies follow over event streams with graceful fallback. UI chrome defaults to English with persisted owner EN/中文 preference (`pip.locale`).

### 5. Browser password & passkey authentication with durable internal keys

- **Password + passkey browser sign-in.** Deployments configure `LOGIN_PASSWORD` (at least 15 characters, supporting password managers, screened via bounded hash-prefix checks against common/compromised passwords). Root and `/app` routes share one authentication policy with optional passkey registration; sensitive management actions require recent authentication.
- **Decoupled durable internal keys.** New deployments generate and retain internal signing/sealing keys inside the owner Durable Object / SQLite storage rather than deriving them from `LOGIN_PASSWORD`. Resetting `LOGIN_PASSWORD` invalidates browser sessions, WebSockets, and login links without rotating machine credentials, model encryption keys, or passkeys. Generated internal keys are never valid Owner API bearer credentials.
- **Machine door isolation.** `/pair` (single-use rate-limited pairing codes) and the connector WebSocket (`/agents/steward/owner`, per-machine device credentials) stay separate from browser auth: a device credential never authorizes an owner request, and a browser session never impersonates a machine.
- **Admission rate-limiting.** Edge IP limits and durable SQLite/DO admission budgets (surviving eviction and reserving capacity before async verification) protect password and passkey endpoints with separate budgets and `429` + `Retry-After` responses:

| Scope | Limit | Window / recovery |
|---|---|---|
| Edge, per route scope and source IP | 10 requests | 60 seconds (non-global edge counter) |
| Password, per source IP | 5 attempts | 60-second fixed window, reserved before verification |
| Password, deployment-wide | 20 attempts | 60-second fixed window, reserved before verification |
| Password failures, per source IP | 5 failures | 30s backoff doubling per failure up to 15 minutes; cleared on sign-in or reset |
| Passkey verify, per source IP | 20 attempts | 60-second fixed window, reserved before signature verification |
| Passkey verify, deployment-wide | 100 attempts | 60-second fixed window, reserved before signature verification |

### 6. Local worker sessions & direct mechanical control

- **Local transcript ownership.** Full coding-agent session transcripts stay strictly on the local machine. An authenticated owner inspects Otto-started sessions inside the workspace over the online connector using bounded, cursor-resumable JSON fragments; the Steward relays without persisting raw transcripts. Offline machines surface explicit unavailable state rather than empty history.
- **Direct mechanical worker control from an open session view.** When a browser socket has server-verified `subscribe{workerId}` for an open session view, it may issue idempotent `worker_cmd` (`send`, `interrupt`) directly through `Dispatcher` without waking Steward's LLM synchronously (`provenance = web_direct`). Missing or mismatched subscriptions fail closed with `error{code:"forbidden"}`. `cmd_ack` / `cmd_result` relay real delivery outcomes back to the browser, while worker lifecycle events still wake Steward normally.
- **Mediated boundaries remain intact.** Registering repositories, starting new write workers, multi-machine selection, and memory-enriched planning remain mediated through Steward and explicit confirmation gates.

---

## Consequences

- Every Otto deployment starts with a single-owner SQLite ledger, local-disk code/credential isolation, outbound-only connector networking, strict zero-HTML-sink workspace UI, and decoupled password/passkey + durable-key auth.
- All subsequent Otto ADRs (`ADR-0002` onward) record incremental architectural decisions cleanly on top of this baseline without carrying upstream pre-Otto brand or rejected-proposal history.
