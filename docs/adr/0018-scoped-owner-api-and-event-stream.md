# ADR-0018: Scoped Owner API Tokens and Hibernation-Friendly Event Feed (`/api/v1/*`)

- Decision: Accepted (proposed 2026-12-23, revised 2026-12-24, reconciled 2026-12-28)
- Implementation: [Implemented](../../apps/steward/src/api-v1.ts)
- Verification: Local regression coverage in [api-v1](../../apps/steward/test/api-v1.test.ts). Production verification is outside this record.

Builds on [ADR-0001](0001-otto-foundation-baseline.md),
[ADR-0005](0005-pr-watch-owner-confirmation.md),
[ADR-0014](0014-local-agent-account-slots.md),
[ADR-0015](0015-always-on-governance-and-quiet-routing.md), and
[ADR-0016](0016-cross-engine-in-place-handoff.md).
Plan and staging: [docs/plan/archive/orca-selective-adoptions.md](../plan/archive/orca-selective-adoptions.md) (Stage 3).

## Context

`ADR-0001` established `/api/*` as the `SERVER_KEY`-authorized Owner API while letting fresh deployments run on a browser password and passkeys with a generated key (`sh_auth_deployment.mode = 'generated'`) and no `env.SERVER_KEY`.

Gaps for external tools (menu-bar status, launchers, CLI dashboards, CI scripts, and Otto's own helper scripts):

1. **No credential for generated deployments, and all-or-nothing for explicit ones.** `ownerAuthorized()` (`apps/steward/src/deployment-auth.ts`) returns `false` when `env.SERVER_KEY` is unset, so generated deployments get `401` on every `/api/*` route. Where `SERVER_KEY` exists, giving it to a read-only widget grants full control with no per-client revocation or audit.
2. **No structured read surface or change feed.** `/api/*` covers messages, actions, PR watches, inbound/outbound webhooks, profiles, artifacts, pairing and login links, but not machines, cooldowns, Threads or workers. No table offers one monotonic cursor across those changes: `sh_worker` and `sh_agent_cooldown` update in place, `sh_outbound` uses TEXT ids, and only `sh_timeline` has an `AUTOINCREMENT` id.
3. **Streaming cost on Cloudflare.** An open SSE response keeps the Durable Object resident; Node hosts have no such cost.

## Decisions

### 1. Ledger-backed scoped tokens (migration `080_scoped_api_tokens`)

- `sh_api_token`: `tokenId TEXT PRIMARY KEY` (`tok_<ulid>`), `label TEXT NOT NULL`, `tokenPrefix TEXT NOT NULL`, `secretSha256 TEXT NOT NULL`, `scopesJson TEXT NOT NULL`, `expiresAt INTEGER` (default 90 days; `NULL` only when explicitly chosen), `lastUsedAt INTEGER`, `lastUsedIp TEXT`, `revokedAt INTEGER`, `createdAt INTEGER NOT NULL`. Plaintext is shown once at creation and never stored.
- Wire format: `otk_<tokenId>.<64 hex>`.
- Scopes:

| Scope | Grants |
| :--- | :--- |
| `read:status` | Status summary, machines, slot summaries and cooldowns, projects, Threads, workers, telemetry summary, artifacts, the event feed |
| `write:control` | Stop a turn or worker, in-place handoff (`ADR-0016`), and card actions that are **not** approvals |
| `write:approvals` | Card actions in the approval allowlist (the `ADR-0015` critical prefixes, e.g. `proposalapproval:`, `prwatchapproval:`, `prstuck:`, `roleurgent:`, `depready:`, `launch_plan`, PR push consent) |
| `write:conversations` | Messages to Home, Threads and Roles; create Threads |

  Approvals get their own scope because they authorize pushes, PR watches and parallel builds (`ADR-0005`); a status widget with `write:control` cannot approve them. The allowlist is the single exported list shared with `classifyOutboundTier()`.
- Creating or revoking a token requires strong recent authentication (`403 reauth_required`, as for `ADR-0014` slot mutations).
- `env.SERVER_KEY` / `SERVER_KEY_PREVIOUS` stay valid on `/api/*` and `/api/v1/*` with all scopes plus the administrative legacy routes.
- `lastUsedAt` / `lastUsedIp` are written at most once a minute per token to avoid write amplification.

### 2. Edge and DO authentication

- The edge allowlist in `apps/steward/src/index.ts` gains the `/api/v1/*` routes. A request passes the edge if it carries a valid `SERVER_KEY` bearer (explicit deployments, checked at the edge as today) or a syntactically valid `otk_` token (`/^otk_tok_[0-9A-HJKMNP-TV-Z]{26}\.[0-9a-f]{64}$/`). Malformed or missing credentials get `401` without waking the DO.
- Token-bearing requests are rate-limited at the edge by `LOGIN_RATE_LIMITER` under `api_v1:<ip>`; clients are told to poll no faster than every 15 s.
- The DO verifies the hash in constant time, `revokedAt`, `expiresAt` and the route's scope, and applies per-IP bad-token throttling like `webhookBadSigWindows` in `steward-owner-api.ts`.

### 3. Structured endpoints

- `GET /api/v1/status` (`read:status`): `{ onlineMachines, totalMachines, activeWorkers, needsYouCount, activeCooldowns, quietHoursActive, autoHandoffsLast24h, cursor }`.
- `GET /api/v1/machines`, `GET /api/v1/threads` (`?state=`, `?project=`), `GET /api/v1/threads/:threadId`, `GET /api/v1/workers`, `GET /api/v1/artifacts/:artifactId` (`read:status`). Machine views expose slot names and states only, never credentials or emails.
- `POST /api/v1/workers/:workerId/handoff`, `POST /api/v1/workers/:workerId/stop`, `POST /api/v1/threads/:threadId/stop` (`write:control`), following the three-way-stop rule. A warm handoff over the API counts as an explicit owner request (`ADR-0016` tier C).
- `POST /api/v1/actions` (`write:control`, or `write:approvals` for allowlisted actions), `POST /api/v1/messages` (`write:conversations`).
- Every mutation carries a client `id` and is idempotent on it, like the existing `/api/messages`.

### 4. Event feed backed by an append-only projection

- Migration `080` also adds `sh_api_event (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, threadId TEXT, workerId TEXT, roleId TEXT, isPrivate INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL, dataJson TEXT NOT NULL)`.
- Rows are appended inside the same transaction at four choke points rather than across every ledger call: `timeline.add()`, worker state changes in `ledger-events.ts`, cooldown upserts, and outbound settlement. Text is redacted and stripped of `/link/wl1.*` on write; `isPrivate` rows are returned only to tokens holding `write:conversations`.
- Rows older than 14 days are pruned by `ledger-retention.ts`. A cursor older than the oldest row returns `410 cursor_expired` with the current head, so clients resync from `/api/v1/status`.
- **Mode A — polling (default):** `GET /api/v1/events?after=<seq>&limit=100` returns `{ events, nextCursor, hasMore }` immediately; the DO can hibernate between polls.
- **Mode B — bounded SSE:** `Accept: text/event-stream` streams `id: <seq>` frames with `Last-Event-ID` resumption. On Cloudflare a stream closes after 300 s with `retry: 3000`; on Node it may stay open up to 1 h with 25 s keepalives. A hibernatable WebSocket variant is left for later.

### 5. Otto uses the same surface for its own automation

- Local scripts that Otto writes for routines and probes (and future agent plugins) use a token instead of `SERVER_KEY`. The Workspace offers a one-click "automation token" preset (`read:status` + `write:control`, 90 days) so autonomous tooling never needs approval rights or the root key.

## Verification

- Steward tests (`workerd` and Node): scope matrix per route, approval allowlist enforcement, generated-mode deployment access, revocation and expiry, edge rejection of malformed tokens, idempotent mutations, cursor paging, `410 cursor_expired`, privacy filtering, SSE resume and TTL close.
- `prod-verify-manifest.ts` route probes and migration range extended to `080`.

## Consequences

- Every deployment, including password-only installs, gets revocable least-privilege tokens; approvals stay behind their own scope.
- Status bars, scripts and Otto's own automation can follow machines, cooldowns, Needs-you items and worker progress through one cursor without keeping the DO awake.
