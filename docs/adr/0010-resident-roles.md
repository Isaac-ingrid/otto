# ADR-0010: Resident roles over isolated pi sessions and owner-configured triggers

Status: accepted (2026-12-07; Stages 1–4 implemented and verified). Amends the design §7.2 dispatch rule
(event runs may not dispatch), the `extension.ts` blanket `webhook:` tool block, ADR-0009 decision 3
(single writer per Thread) and the `relay_to_thread` caller restriction, and the **Steward** / **Note**
entries in `CONTEXT.md`. Builds on [ADR-0009](0009-conversable-thread-subtopics.md),
[ADR-0003](0003-turns-are-serial-and-cancellable.md), [ADR-0005](0005-pr-watch-owner-confirmation.md)
and [ADR-0002](0002-dark-instrument-panel-theme.md). Plan and staging:
[docs/plan/archive/resident-roles.md](../plan/archive/resident-roles.md).

## Context

Otto already has the parts a long-lived engineering assistant needs: Worker routing profiles
(`sh_agent_profile`), zero-token local probes and routines, verified inbound GitHub/GitLab webhooks,
signed outbound webhooks, three-layer provenance memory, and since ADR-0009 several isolated `pi`
sessions in one Durable Object with per-session guards, streams and stops.

They are not bundled into an owned responsibility. Every verified webhook and every triggered routine
wakes Home (`session "1"`); there is no persona that owns "review incoming PRs" or "triage CI
failures"; low-urgency patrol findings can only become chat messages. And the existing rule that an
event run can never dispatch (design §7.2, enforced in `start_worker` and the `webhook:` guard) means
even a read-only blind review cannot start from a webhook without an owner message.

Orca-style free multi-bot group chat with `@mention` handoffs is not the answer: it multiplies spend,
breaks single-owner provenance, and reintroduces unbounded agent loops.

## Decisions

1. **A Resident Role is a Steward-layer responsibility, not a Worker profile.** `sh_resident_role`
   holds the role's charter (`soulText`), repository scope, tool preset and lifecycle status.
   `sh_agent_profile` stays the Worker execution table; a Role dispatches through the existing
   `Dispatcher` and may name a default profile. No new Durable Object or dispatch runtime. Role slugs
   are unique among non-archived roles (`WHERE status != 'archived'`).

2. **Each Role owns at most one lazily created `pi` session**, created through
   `piHarness.sessions.create()` like ADR-0009 Thread sessions (eviction wake and `operationId`
   idempotency preserved). Archiving a Role aborts that session's open runs and stops routing wakes
   to it. Pausing a Role rejects new automatic triggers (`route` and `routine` fires are recorded as
   skipped), while keeping the Role's session available for direct owner chat and in-flight Worker
   reports so active work can settle without deadlocking the single-writer invariant. The role
   charter and role notes render as cached prompt sections keyed by the request's conversation; the
   per-request situation brief is role-scoped.

3. **Identity does not change.** Every Role speaks as Otto ("Otto · PR 守门员"). The charter is
   inserted after Otto's role prompt and cannot override input-source rules, authorization rules or
   the product identity. No Steward tool can modify a Role's charter, preset, scope or caps; only the
   authenticated owner control plane can.

4. **Single writer per Thread, extended to Roles** (amends ADR-0009 decision 3). A Thread created by
   or routed to a Role records `ownerRoleId`. Writers:

   | Thread | Allowed writer | Others |
   | :--- | :--- | :--- |
   | No owner role, no session | Home | — |
   | No owner role, has session | that Thread session | Home relays (unchanged) |
   | Owner role R, no session | R's role session | Home → `delegate_to_role` (`threadId?`); other roles → `handoff_to_role` |
   | Owner role R, has session | that Thread session | R's role session and Home relay into it |

   `relay_to_thread` may therefore be called from Home or from the owning Role's session. When a
   Role-owned Thread has no Thread session yet, internal Worker/follow-up wakes and direct Thread
   user replies route to `R`'s Role session (rather than falling back to Home and hitting the writer
   lock). All bindings are resolved from the session in `beforeTool`, never from model arguments.

   **Ownership is attribution; write authority follows role status.** `ownerRoleId` is never cleared
   by a status change. It takes effect for the writer table only while the owning Role is `active` or
   `paused`; for an `archived` Role the Thread is treated as having no owner role (Home writes it, or
   its own Thread session does, without the Role's charter). Archiving a Role:
   - may name an active `successorRoleId`, which reassigns `ownerRoleId` on its unarchived Threads
     (one timeline entry each); repository-scope mismatches with the transferred Threads, routes or
     routines are rejected unless the owner explicitly confirms scope expansion; without a successor,
     those Threads fall back to Home;
   - disables or retargets (to the successor) its inbound routes, retargets or marks its routines
     `skipped:role_archived`, closes its open suggestions, marks pending automatic `sh_wake` rows
     (`route:` / `routine:`) `skipped:role_archived`, and aborts its session;
   - leaves dispatched Workers running; their reports and wakes reach whichever writer now applies
     (the successor Role, or Home).
   Restoring the Role re-activates ownership of every Thread still pointing at it (subject to active
   slug uniqueness). A `paused` Role keeps ownership and continues receiving direct owner messages and
   reports from already-running Workers, while automatic `route` and `routine` wakes are skipped.

5. **Owner-configured inbound routes are a standing read-only authorization** (amends §7.2 and the
   `webhook:` tool guard). A wake produced by an enabled `sh_inbound_route` carries
   `relaySource = 'route:<routeId>'` through `sh_wake` and `sh_run` so `runBindingOf` resolves its
   provenance to `route:<routeId>`. In that run:
   - unrouted `webhook:` runs remain completely blocked from external-action tools;
   - only `start_worker` (`mode: "readonly"`), read-only `spawn_committee`, `suggest_role_action`,
     and unconfirmed `role`/`project` note drafts are allowed, after `checkProvenanceRef("route:<id>")`
     confirms the route exists, is enabled, targets this active Role, and maps deterministically to
     a repository within the Role's scope (via the route's bound `repoId` or normalized `remote` slug);
   - write dispatch, `dispatch_plan` (write/integration topologies), `send_to_worker`,
     `interrupt_worker`, `archive_thread`, PR merge/approve/watch and `resident` memory promotion
     stay refused; the Role records a suggestion or asks the owner instead;
   - `route:` provenance never upgrades into `user:` and is counted by `MAX_AUTO_HOPS`.
   Routine provenance (`routine:<id>`) keeps its current meaning. Write dispatch from a Role requires
   `user:` provenance, or an owner click on a suggestion (decision 7).

6. **Tool presets.** `observer` (read-only inspection, `suggest_role_action`, unconfirmed `role`/
   `project` notes, `notify_user`/`ask_user`; dispatch tools disabled in tool policy and `beforeTool`)
   and `triage_readonly` (adds the read-only dispatch in decision 5) ship first. `delegated_ops`
   (write dispatch under `routine:` provenance) is deferred until suggestions and `route:`
   authorization have proven out.

7. **Suggestions are a role-local queue, not a second inbox.** Non-urgent findings land in
   `sh_role_suggestion`, deduplicated per role and key, with a cool-down after dismissal. Accepting
   one is an owner action: the server re-validates scope, Thread state and role status, shows the
   exact action (repository, mode, full prompt) before the click, and executes it through
   `sh_web_request` idempotency. Urgent alerts and every authorization request still go to the single
   **Needs you** surface, labeled with the Role.

8. **Role memory is a note layer.** `sh_note` gains `layer = 'role'` scoped by `scope_roleId`
   (matching `scope_repoId`), with its own cap and isolated similarity/search/pressure tracking so
   one Role never reads or dedupes against another Role's private notes. Trust rules are unchanged:
   low-trust sources stay unconfirmed and cannot supersede or evict confirmed notes silently.

9. **One channel and isolated views.** `/app/roles/:roleId` is a filtered view of the same ledger
   and stream; the owner API and the workspace stay two faces of one channel. Direct Role messages
   and side-asks (`/btw`) carry `roleId` and `surfaceScope = 'role'` on `sh_inbound` and `sh_outbound`
   so they stay queryable per Role without leaking into Home's focused feed (`surfaceScope = 'both'`).

## Consequences

- Webhook-driven roles can do useful read-only work unattended; everything that changes code, a PR or
  memory still has an owner action behind it.
- Each active Role adds a `pi` session with its own system prompt and brief. Per-session cost must be
  measured (ADR-0009's open item) before Roles leave Stage 2.
- Wake merging must key on `(kind, targetSession, targetRoleId)` because a Role session may not
  exist yet when its wake is queued, and Role-owned sessionless Threads must fill `targetRoleId` on
  internal wakes.
- No change to connector event delivery (`event_inbox`, `worker_ack`, `event_gap`); no TLA+
  obligation. Re-evaluate if a Role ever adds a connector frame.
- Per-role Steward model selection is not part of this ADR: the shared model registry refuses to
  switch provider credentials while another session on the same provider is busy, so a separate
  decision is needed.

## Rejected

- **One Durable Object per role**: duplicates the harness, outbox, machine state and memory, and needs
  cross-object locking for shared repositories and **Needs you**.
- **Reusing `sh_agent_profile` as the role table**: mixes Worker CLI choice with conversational
  ownership, triggers and suggestions.
- **Free multi-role group chat with `@mention` relay**: breaks provenance and dispatch invariants and
  risks unbounded loops.
- **Treating any webhook as authorization**: only owner-configured, enabled routes authorize, and only
  read-only work.
- **Omitting `roleId` on `sh_inbound` / `sh_outbound`**: `sh_outbound` does not join `sh_run`, and
  `/btw` side-asks create no `sh_run` row, making Role Home feeds unqueryable and leaking into Home.
