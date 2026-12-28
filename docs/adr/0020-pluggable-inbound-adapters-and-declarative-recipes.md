# ADR-0020: Pluggable Inbound Adapters and Ledger-Backed Declarative Squad Recipes

- Decision: Accepted (proposed 2026-12-23, revised 2026-12-24, reconciled 2026-12-28)
- Implementation: [Implemented](../../apps/steward/src/inbound-adapters.ts)
- Verification: Local regression coverage in [inbound-adapters-recipes](../../apps/steward/test/inbound-adapters-recipes.test.ts). Production verification is outside this record.

Builds on [ADR-0010](0010-resident-roles.md) (`sh_inbound_route`),
[ADR-0011](0011-projects-and-thread-dependencies.md) (`externalRef`, `depSignal`),
[ADR-0012](0012-managed-role-skills.md),
[ADR-0013](0013-bounded-role-fanout.md), and
[docs/plan/archive/multi-agent-orchestration-and-gates.md](../plan/archive/multi-agent-orchestration-and-gates.md) (`SquadRecipe`, `quality-gates.ts`).
Plan and staging: [docs/plan/archive/orca-selective-adoptions.md](../plan/archive/orca-selective-adoptions.md) (Stage 5).

## Context

Two boundaries are hard-coded although the machinery around them is generic:

1. **Inbound sources are `"github" | "gitlab"`.** `apps/steward/src/inbound-sources.ts` already provides constant-time signature checks, `escapeMarkers()` sanitization, stable `eventKey` dedup, `sh_skipped_event` pause/replay, and Resident Role routing (`roles-routing.ts`). The literal pair appears in the edge route (`index.ts`), the DO route (`steward.ts`) and the inbound-source API (`steward-owner-api.ts`). `sh_inbound_source.source` itself is unconstrained `TEXT`.
   Routing assumes a Git repository: `routeMatchesRepo()` requires `resolveBySlug(repoFullName)` to contain `route.repoId` when a route is bound to a repo, and `resolveRepoIdForEvent()` refuses `selected_repos` Roles when no registered repository matches the event slug. An issue tracker event has no Git slug, so these checks would reject it even on a correctly configured route.
2. **`SquadRecipe` is a closed enum** (`solo-fast`, `gated-standard`, `blueprint-first` in `packages/protocol/src/orchestration.ts`), while profiles, managed skills, `WorkerContract` and blind gates are already composable. Owners want named recipes (for example `frontend-visual-verified`, `migration-strict`) without a free-form workflow graph that could loop or deadlock.

## Decisions

### 1. Linear and generic signed adapters (migration `082_inbound_adapters_and_recipes`)

- **Linear (`POST /owner/in/linear`).** Verifies `Linear-Signature` (HMAC-SHA256 of the raw body, constant time) and rejects payloads whose `webhookTimestamp` is more than 5 minutes off. `Issue` and `Comment` events normalize to `NormalizedWebhookEvent` with `externalRef = "linear:<teamKey>#issue:<identifier>"` (for example `linear:ENG#issue:ENG-142`), `repoFullName = "linear/<teamKey>"`, and `teamKey`, `project`, `labels`, `state`, `priority` in `payloadSummary`. All strings go through `escapeMarkers()`.
- **Generic (`POST /owner/in/generic/:slug`).** Sources named `generic:<slug>` (`^[a-z0-9][a-z0-9-]{0,31}$`) are registered in `sh_inbound_source` with a sealed secret, verified by `X-Otto-Signature-256: sha256=<hex>` over `<X-Otto-Timestamp>.<body>` (timestamp required, ±5 minutes). Body: a bounded JSON envelope (`<= 64 KiB`) `{ eventKey, eventType, title, summary?, url?, repoFullName?, externalRef?, labels?, actionable? }`.
- **Un-hardcoding.** The three `"github" | "gitlab"` checks accept `linear` and `generic:<slug>`; the edge applies the same `WEBHOOK_RATE_LIMITER`, 256 KiB cap and per-IP bad-signature throttling.
- **Routing for non-Git sources.**
  - `sh_inbound_route` gains `filterJson TEXT` (team, project, label and state filters evaluated against `payloadSummary`).
  - For sources without a Git slug (`linear`, and `generic:*` events without `repoFullName`), a route's `repoId` is the **target binding**, not a match filter: the route matches on `source`, `eventTypes` and `filterJson`, and `resolveRepoIdForEvent()` uses `route.repoId` checked against the Role's scope. A route with no `repoId` yields a repository-less Thread, which `selected_repos` Roles may own only for read-only triage.
  - Git sources keep today's matching unchanged.
- **Privilege unchanged.** Events follow `ADR-0010` `route:<routeId>` read-only provenance, `pausedUntil` → `sh_skipped_event` replay, and the Role's own autonomy settings (`ADR-0013` `autoFanout`, `maxConcurrentWorkers`). A Role with `autoFanout` on may run read-only committees on a ticket by itself; write work still goes through the Role's `launch_plan` path. Inbound events never start an unconfirmed write worker directly.
- **Ticket lifecycle signals.** A Linear issue moving to a completed state emits `depSignal` (`kind: "issue_closed"`), so `ADR-0011` dependencies can unblock on tickets as they already do on merged PRs.

### 2. Declarative recipes over the fixed three-stage skeleton

- Built-in recipes stay immutable. New table `sh_squad_recipe (recipeId TEXT PRIMARY KEY, label, description, specJson, enabled, updatedAt)`; `recipeId` matches `/^[a-z0-9][a-z0-9-]{1,47}$/` and cannot reuse a built-in name.
- `SquadRecipeSpec` (validated with `zod`, strictly acyclic):
  1. `blueprintStage?`: `{ enabled, architectProfileId?, skillSlugs?, promptAddendum? }` — at most one read-only architect wave producing a `blueprint`.
  2. `buildStage`: `{ builderProfileId?, skillSlugs?, defaultContract?: { verifyCommands?, doNotEdit?, acceptance?, maxRepairRounds?: 0..3 }, requireVisualReport? }` — managed skills within `ADR-0012` limits (`<= 3`, `<= 16 KiB`); `requireVisualReport` asks for an `ADR-0017` `html_report`.
  3. `verifyStage?`: `{ localVerify, blindReview, verifierProfileId?, rubricAddendum? }` — reuses local gate receipts and cross-engine blind review, including the write-lineage exclusion of `ADR-0016`.
- `verifyCommands` come only from the recipe stored in Steward (owner-authored), still subject to the Connector's local repository write policy (`ADR-0008`); commands are never read from repository files.
- Rejected: arbitrary graphs, loops beyond `MAX_REPAIR_ROUNDS_CAP = 3`, recipes that bypass `ADR-0011` dependency gates or `ADR-0008` local policies.
- Protocol: Steward-side validation accepts built-ins plus enabled `sh_squad_recipe` ids; the stored `sh_worker.recipe` keeps the id; Connector messages are unchanged (they receive the resolved contract, prompt, profile and model). `quality-gates.ts` `requiresBlindVerifier()` reads `verifyStage.blindReview` for custom recipes instead of comparing names.

### 3. Otto picks the recipe; the owner only writes it once

- Each custom recipe may declare `match?: { repoPatterns?, labels?, externalRefPrefixes?, pathsTouched? }` and a `priority`.
- At dispatch, when neither the owner nor the calling Role named a recipe, Steward picks the highest-priority enabled match deterministically (repository, Thread labels, `externalRef`, and the contract's `inScope` paths), falling back to the built-in default. The chosen recipe and the reason are recorded on the dispatch timeline entry.
- An explicit recipe in the owner's message or a Role suggestion always wins.

## Verification

- Steward tests (`workerd` and Node): Linear signature and timestamp window, generic signature over timestamp + body, normalization and `escapeMarkers()` of hostile titles, routing of non-Git events with and without `route.repoId` for `all_repos` and `selected_repos` Roles, `filterJson` matching, `issue_closed` dependency unblocking, paused-source replay.
- Recipe tests: schema rejection (cycles impossible by construction, repair cap, built-in name collision), deterministic auto-selection and tie-breaking, explicit override, blind-review flag honored for custom recipes.
- `prod-verify-manifest.ts` route probes and migration range extended to `082`.

## Consequences

- Linear tickets and internal alerts flow into Role triage, `externalRef` aggregation, dependency gates and pause/replay without a proxy that imitates GitHub.
- Owners define a workflow once; Otto applies it to matching work automatically while staying inside the bounded three-stage state machine.
