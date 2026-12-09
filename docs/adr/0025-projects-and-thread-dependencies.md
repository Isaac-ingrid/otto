# ADR-0025: Sessionless multi-repo projects and deterministic Thread dependency unlocking

Status: accepted (2026-12-09; Stages 1–2 implemented and verified — Stages 3–4 pending, see the plan's stages). Builds on [ADR-0023](0023-conversable-thread-subtopics.md),
[ADR-0024](0024-resident-roles.md), [ADR-0017](0017-turns-are-serial-and-cancellable.md),
[ADR-0019](0019-pr-watch-owner-confirmation.md) and [ADR-0016](0016-dark-instrument-panel-theme.md).
Extends the **Thread**, **Note**, **Needs you** and **Workspace** entries and adds **Project** in
`CONTEXT.md`. Plan and staging:
[docs/plan/projects-and-thread-dependencies.md](../plan/projects-and-thread-dependencies.md).

## Context

Resident Roles ([ADR-0024](0024-resident-roles.md)) give Otto standing functional responsibilities
across time ("review incoming PRs", "triage CI failures"), and conversable Threads
([ADR-0023](0023-conversable-thread-subtopics.md)) isolate per-matter working conversations and single
writers. What Otto lacks is a bounded horizontal container for an initiative that spans several
milestones, pull requests or repositories — for example shipping a protocol change, updating the
server, and rolling out documentation across two machines.

Today:

- A Thread can already touch several repositories (`sh_thread_repo`, plus the optional
  `sh_thread.pinnedRepoId` routing pin), but nothing groups several Threads into one initiative.
  Repository memory (`sh_note(layer = 'project', scope_repoId)`) is keyed to a **single** repository,
  so a cross-repository initiative has no shared specification, no shared goal and no aggregated
  spend view.
- Multi-stage work across Threads relies on the owner remembering ordering ("start Thread B after
  Thread A's PR merges"); Steward has `dispatch_plan` for parallel legs *inside* one Thread, but no
  dependency graph *across* Threads.
- As active Threads and Resident Roles grow, the sidebar and **Needs you** surface mix unrelated
  initiatives without a project lens or project attribution badge.

External orchestrators at scale show both what works and what fails here:

- **Sessionless project containers (`paperclipai/paperclip`)**: treating a Project as a navigation
  folder and ancestor context summary keeps daily attention low, whereas multi-tier management chat
  hierarchies burn tokens in planning loops without writing code, and unbadged approval cards become
  ambiguous across concurrent projects.
- **Single-repo project lock-in (`pingdotgg/t3code`)**: binding `1 Project = 1 local repository` breaks
  as soon as one feature touches a shared protocol repo and an application repo.
- **Explicit dependency DAGs (`gastownhall/beads` & `gastown`)**: blocking edges (`B depends_on A`)
  with a deterministic ready queue remove manual coordination, whereas storing DAG state inside git
  worktrees (`.beads/`) creates fragile multi-branch sync failures that Otto's single Durable Object
  SQLite ledger avoids natively.

**Naming.** The existing `project` note layer means *repository-scoped memory* and keeps that meaning.
In this ADR and in `CONTEXT.md`, **Project** (capitalized) is the new initiative container; the note
layer is referred to as "repository notes" in prose. Renaming the stored layer value is out of scope.

## Decisions

1. **A Project is a sessionless multi-repo ledger container and workspace lens.** `sh_project` holds
   `projectId`, `slug` (unique among non-archived rows: `WHERE status != 'archived'`), `name`,
   `status` (`active | completed | archived`), `goal`, `specText` (`<= 4000` chars), optional
   `blueprintArtifactId`, `repoIdsJson` (zero or more `sh_repo.repoId` values across machines — weak
   references; a repository whose machine is offline or removed stays listed and is shown as
   unavailable), optional `leadRoleId`, optional `defaultProfileId`, `createdAt` and `updatedAt`.
   A Project's associated Roles are **derived**, not stored: `leadRoleId` plus the distinct
   `ownerRoleId` of its unarchived Threads.
   `sh_project` **never owns a `piSessionId`**. Steward stays at three `pi` session classes — Home
   (`"1"`), Resident Role sessions, and Thread sessions. `sh_thread` gains a nullable, indexed
   `projectId` so ad-hoc Threads remain zero-ceremony. Archiving a Project does not archive its
   Threads; they keep `projectId` for attribution, the spec section stops rendering (decision 6), and
   the slug becomes reusable.

2. **Single-writer authority and `sh_thread.state` do not change.** ADR-0024 decision 4's four-cell
   writer table remains the sole rule deciding which session may invoke Thread-scoped write tools
   (Home, an active/paused owning Role session, or the Thread's own `piSessionId`, with
   `relay_to_thread`, `delegate_to_role` and `handoff_to_role` as the explicit mailboxes).
   `sh_thread.state` keeps its three reducer-derived values (`running | waiting_you | idle`).
   Dependency readiness is a separate read-time projection, `depStatus` (`none | blocked | ready`),
   computed from `sh_thread_dep` and never stored on `sh_thread`, so existing state reducers, sweeps
   and sidebar groupings stay intact and cannot drift from the edge table.

3. **Two-tier scheduling: `dispatch_plan` within a Thread, `sh_thread_dep` across Threads.**
   - Work that ships together in one deliverable or pre-merge integration branch stays inside **one**
     Thread and uses `dispatch_plan` (`split`, `pipeline`, or `race`, with `premerge_verify`).
   - Milestones separated by repository publish steps, distinct pull requests, or multi-day discussion
     boundaries become separate Threads under the same `projectId`, linked by
     `sh_thread_dep(edgeId, threadId, dependsOnThreadId, satisfyOn, satisfyRef, status, createdAt,
     createdBy, satisfiedAt, satisfiedReason)` with `UNIQUE (threadId, dependsOnThreadId)`.
   - Every insert runs synchronous cycle detection inside the same SQLite transaction (refusing
     self-dependencies and multi-hop cycles with `dependency_cycle_detected`), refuses an archived
     upstream Thread, and enforces `MAX_DEPS_PER_THREAD = 8`. Cross-project edges are allowed when an
     initiative depends on a shared foundation Thread; intra-project edges are the default UI path.
   - **Tightening is cheap, loosening is owner-only.** Creating a Project, attaching a Thread to a
     Project (including creating a new standby `topic` Thread inside it without dispatching any
     Worker), and adding an edge only restrict or prepare future work, so Steward may do them from
     Home or from a session allowed to write the downstream Thread, under `user:` provenance only. Removing a
     `blocking` edge, marking it satisfied by hand, editing `specText`, and changing `status` are
     owner control-plane actions (authenticated, `sh_web_request`-idempotent). `route:`, `routine:`
     and `webhook:` runs cannot mutate Projects or edges.

4. **Deterministic milestone satisfaction — never `state = 'idle'` — and write-only blocking.**
   A Thread can be `idle` because it is a pure topic, was stopped, failed, or its last Worker ended
   with `lastOutcome = 'error:rate_limited'`; `idle` is never evidence of completion. An edge moves
   from `blocking` to `satisfied` only on its configured trigger, evaluated against events that occur
   **after the edge's `createdAt`** (an edge never satisfies retroactively; the owner uses `manual`
   when the upstream milestone already landed):
   - `report_done` (default): on the upstream Thread, a `mode: "write"` Worker that is not a
     `dispatch_plan` leg settles with `report.status = 'done'` and `gateStatus IN ('none', 'passed')`,
     or a `dispatch_plan` group passes `premerge_verify`, or the owner picks a `race` winner whose
     write Worker reported `done` with `gateStatus IN ('none', 'passed')`. Read-only Workers and
     committee members never satisfy an edge;
   - `pr_merged`: `satisfyRef` holds the normalized pull/merge request URL and is required. The edge is
     satisfied when a `PrWatchService` observation for that URL reports `state = 'merged'` (only
     watches with `watchGoal = 'merged'` keep polling until merge), or when a verified inbound
     GitHub/GitLab webhook reports that exact pull/merge request merged. Matching on the webhook path
     is new code; no Role or route is woken by it;
   - `manual`: the owner marks the edge satisfied (decision 3).

   Satisfaction is sticky: a later revert, reopened PR or new upstream failure never re-blocks an
   edge. If an upstream Thread is archived while an edge is still `blocking`, the edge stays blocking
   and Steward raises one deduplicated **Needs you** card asking the owner to satisfy or remove it.

   While a Thread has any `blocking` edge, `Dispatcher` — the shared path for Steward tools,
   suggestion accepts, proposal accepts, card-initiated starts and Session-view direct sends —
   refuses `mode: "write"` starts, cold continuations of a write Worker (a `send_to_worker` that
   would start a new round on an `idle` write Worker with no open question, advisor reply or quality
   gate cycle in progress) and write-capable `dispatch_plan` topologies (all three topologies, since
   `pipeline` fans out to write shards) on that Thread with
   `blocked_by_dependencies`, naming the unfinished upstream Threads. `mode: "readonly"` Workers,
   `spawn_committee`, and Thread conversation stay allowed so investigation and blueprint drafting can
   overlap with upstream implementation. Write Workers already running when an edge is added are not
   interrupted and may finish their round: answers to their open questions, advisor replies and
   quality-gate repair still reach them, verified against the ledger rather than trusted from the
   caller; a timeline entry records the overlap. PR watch, approval and merge actions are not
   gated by dependencies; they keep ADR-0019's owner confirmation.

5. **Zero-token unlock delivery into Role suggestions or project-badged Needs you.**
   When the last `blocking` edge of an unarchived downstream Thread `B` becomes `satisfied`,
   deterministic reducer code, in the same transaction, records a timeline entry on `B` at zero LLM
   cost and routes a readiness signal deduplicated by
   `dedupeKey = 'dep-ready:<threadId>:<edgeId of the last edge to satisfy>'`, without auto-dispatching
   write Workers:
   - if `B.ownerRoleId` (or `project.leadRoleId` when `B.ownerRoleId` is null) points to an `active`
     Resident Role whose repository scope covers `B` (scope `all_repos`, or every repository in `B`'s
     `pinnedRepoId` ∪ `sh_thread_repo`; a Thread with no repository is covered only by `all_repos`),
     Steward upserts a `sh_role_suggestion` carrying upstream summary/git context and a proposed
     action. Accepting it re-checks `depStatus = 'ready'` in addition to ADR-0024 decision 7's checks
     and executes under `user:web:<reqId>` provenance;
   - otherwise (no Role, or a `paused`/`archived` Role, or a scope mismatch) Steward enqueues one
     project-badged ready card, shown in Home and in the Thread, offering navigation or an
     owner-confirmed start. The card closes itself when `B` gains a new blocking edge, starts a write
     Worker, or is archived.

   Project attribution `(projectId, projectSlug, projectName)` on **Needs you** cards and workspace
   snapshot items is joined from the linked Thread's current `projectId` at read time, never copied
   into card rows, so moving a Thread between Projects updates every badge. Project summaries flag any
   associated Role that is skipping automatic wakes because of `dailyTokenCap`.

6. **Scoped, cache-friendly `otto-project-spec` section and ancestor briefs.**
   - `sh_note(layer = 'project', scope_repoId)` keeps its single-repository provenance and
     deduplication semantics unchanged.
   - A new cached system-prompt section `otto-project-spec` renders `goal`, associated repositories,
     `specText`, and any linked `blueprintArtifactId` summary **only** for Thread sessions whose
     Thread belongs to an `active` or `completed` Project. On Home (`"1"`), Role sessions, and Threads
     in archived Projects it returns `undefined`, preserving their prompt caches and unloading cleanly.
     Sessions without the section (Home, a Role writing its sessionless Thread) read the spec through a
     read-only `project_info` tool, allowed under every provenance.
   - Dynamic `beforeRequest` briefs stay within their existing character budgets (`SITUATION_BUDGET =
     1_200`, `ROLE_BRIEF_BUDGET = 1_800`, `FOCUSED_BRIEF_BUDGET = 2_400`): Home and Role briefs add at
     most a compact active-project summary line plus `[#slug]` / `[blocked]` markers on Thread rows;
     focused Thread briefs replace generic other-Thread counts with upstream/downstream and sibling
     Threads in the same Project and pull confirmed repository notes across the Project's `repoIds`.

7. **Workspace Project lens over the single channel.**
   The web workspace adds a zero-session Project lens selector in the sidebar (`All` vs a selected
   `projectId`, mirrored in `?project=<slug>`), a Project progress/spec banner, dependency status pills
   (`blocked` / `ready`) on Thread rows, prefilled `projectId` and prioritized repositories in the new
   Thread dialog, and a `Projects` tab in the Control Plane (spec editing, edge removal and manual
   satisfaction live there). Project spend is a read-time aggregate of existing telemetry rows by
   `threadId` joined to the Thread's current `projectId`; no new spend counter is kept. Selecting a
   Project filters the view; it never opens a separate channel (ADR-0003) and obeys ADR-0016 (`dom.js`
   `h()` text nodes only, no HTML sinks, no inline styles, symmetric EN/ZH i18n).

## Consequences

- Multi-repository and multi-PR initiatives gain shared architectural context, deterministic ordering,
  spend aggregation, and focused UI filtering without adding a fourth session layer or weakening
  ADR-0024's single-writer lock.
- Downstream Threads cannot accidentally start conflicting write worktrees before upstream milestones
  settle, while read-only research and conversation remain unblocked. Removing that guard always takes
  an owner action.
- Home and Role sessions pay near-zero prompt overhead when Projects are idle; only Thread sessions
  inside a Project pay for `otto-project-spec` (cache-stable across turns unless the spec is edited).
- Project spend follows the Thread's current Project; moving a Thread re-attributes its history.
- Requires SQLite migration `072_projects_and_thread_deps` (`sh_project`, `sh_thread_dep`,
  `sh_thread.projectId`); introduces no new Durable Object, no connector-to-DO wire frame changes, and
  no `formal/EventDelivery.tla` obligation.
- The unlock reducer and the dispatch gate are a finite decision table (`satisfyOn` × trigger event ×
  edge age × upstream archived × downstream archived × Role status/scope × running write Worker). They
  ship with an exhaustive table-driven test in the style of `verify-sweep-grid`, plus regressions for
  cycle refusal and the owner-only loosening rule.

## Rejected

- **A dedicated `piSessionId` per Project**: creates a fourth writer tier (`Home` vs `Project` vs
  `Role` vs `Thread`), complicates wake merging and `stopTurn` scoping, and encourages multi-tier
  planning chatter over code execution.
- **Binding a Project `1:1` to a single repository**: fails on cross-repository initiatives (e.g.
  shared protocol + app + docs repositories across macOS and Windows machines) and forces artificial
  project duplication.
- **Storing dependency state as files inside git worktrees (`.beads/`)**: introduces merge noise and
  multi-worktree synchronization hazards for state that belongs in Steward's transactional SQLite
  ledger.
- **Unlocking dependencies when an upstream Thread enters `state = 'idle'`**: falsely unlocks
  downstream work after manual stops, rate-limited Workers, or pure discussion turns.
- **Satisfying `report_done` on any done report, including read-only Workers or reports older than the
  edge**: an exploration report or a previous milestone would unlock the next one.
- **Unattended write-worker cascades on dependency unlock**: violates Otto's provenance boundary that
  code-modifying dispatch requires `user:` authorization (or an owner click on a suggestion/card).
- **Letting Steward remove edges or mark them satisfied**: a model could talk itself past an ordering
  the owner set; only tightening is delegated.
- **Storing `roleIdsJson` or a `depStatus` column**: both duplicate facts already derivable from
  `sh_thread` and `sh_thread_dep` and would drift.
