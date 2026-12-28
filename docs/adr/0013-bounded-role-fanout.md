# ADR-0013: Bounded Role fan-out — swarm-style multi-agent dispatch on existing primitives

Status: accepted (2026-12-12; Stages 1–4 implemented and verified on workerd, node, and Chromium Playwright). Depends on [ADR-0012](0012-managed-role-skills.md) (per-member skills).
Builds on [ADR-0010](0010-resident-roles.md), [ADR-0011](0011-projects-and-thread-dependencies.md),
[ADR-0003](0003-turns-are-serial-and-cancellable.md) and the multi-agent orchestration plan
([docs/plan/archive/multi-agent-orchestration-and-gates.md](../plan/archive/multi-agent-orchestration-and-gates.md),
migrations `054`–`057`). Plan and staging: [docs/plan/archive/bounded-role-fanout.md](../plan/archive/bounded-role-fanout.md).

## Context

Resident Roles want to work like a small swarm: a PR gatekeeper sends a security reviewer, a
concurrency reviewer and a test-gap reviewer at the same pull request, each with its own checklist;
a CI sentinel sends investigators into two repositories at once; a release owner splits an approved
change into parallel write legs. Otto already has the execution parts:

- `spawn_committee` — 2–3 readonly `sibling` Workers on one repository, barrier-merged into one
  `committee_ready` wake (`sh_committee_run`). Every member gets the **same** `prompt`.
- `dispatch_plan` — `split` / `pipeline` / `race` write topologies with `inScope` overlap refusal,
  quality gates and `premerge_verify` (`sh_parallel_group`, `MAX_PARALLEL_LEGS = 4`,
  `MAX_RACE_LEGS = 3`). A pipeline already is "readonly architect wave → parallel write wave", with
  the blueprint handed over through `sh_artifact`.

What is missing is narrow: committee members cannot differ (prompt, lens, profile, repository,
skills); a Role cannot propose a multi-leg plan for owner approval (`ProposedRoleActionSchema` only
carries a single `start_worker`); nothing stops a webhook from fanning out automatically on every
event, and local Worker spend per Role is not even visible (the Role's `dailyTokenCap` counts only
Steward tokens, `sh_usage_event ⋈ sh_run.roleId`); committee members share the per-Thread sibling
quota with advisor consults; and there is no stop for one fan-out short of archiving the Thread.

A free multi-agent group chat, or a new orchestration runtime beside committee and parallel groups,
is not the answer: the first reintroduces the loops and provenance breaks ADR-0010 rejected; the
second creates a second state machine over the same Workers that `recomputeThreadState`, archive
cleanup and gate barriers would have to keep consistent.

## Decisions

1. **"Fan-out" is a product term over two existing primitives; no new orchestration tables.**
   Readonly fan-out is an extended `spawn_committee`; write fan-out is `dispatch_plan`. No
   `dispatch_swarm` tool is added — Role sessions already expose 36–39 tool schemas, and a parallel
   tool would duplicate them. Coordination stays hub-and-spoke: members never message each other.

2. **Heterogeneous readonly committees.** `spawn_committee` accepts an optional `members[]`
   (each: `memberId`, `lens` prompt, optional `profile`, `repoRef`, `skillSlugs`), replacing the
   shared `prompt` when present; the old shape keeps working.
   - Size: `2..4` members, and at most one active committee per Thread. Committee members are
     `sibling` Workers and today count toward `MAX_IN_FLIGHT_SIBLINGS_PER_THREAD = 2`, which also
     gates advisor consults and readonly proposals on the same Thread — so a running 3-member
     committee already blocks advisor consults. Committee members are therefore **excluded** from that
     sibling count; committees are bounded by their own limits above, and advisor consults and readonly
     proposals keep the existing limit of 2 among themselves.
   - Members may target different repositories inside the Role's scope. Under `route:` provenance,
     every member must map to the route's repository (`verifyRouteForRole`), as today.
   - A member's repository does **not** join `sh_thread_repo`; only write dispatch does. ADR-0011
     ready-target resolution and Role scope coverage therefore do not grow because of investigation.
   - The existing single `committee_ready` barrier and timeout stay; a timed-out member is reported
     as missing rather than blocking the wake.

3. **Findings board without a connector change.** Each settled committee member, pipeline architect
   and plan leg may produce one `sh_artifact(kind = 'diagnosis')` row (`<= 4 KiB`) parsed Steward-side
   from a fenced JSON block in the report's `answer` (`{ findings: [{ title, severity, detail }] }`),
   using the same extraction approach as `parseReviewVerdict`; if absent or invalid, the report
   `summary` is used. The worker `report` schema (`status / summary / answer / changes`) is unchanged.
   The barrier wake carries a digest of these rows, wrapped with `wrapPeerAgentMessage` and capped at
   `6 KiB`.

4. **Write fan-out stays `dispatch_plan`, with per-leg skills and at most two waves.** Legs and the
   pipeline architect gain `skillSlugs` (ADR-0012 decision 5). Waves are exactly what topologies
   already provide: one readonly wave plus one write wave (`pipeline`), or one write wave
   (`split` / `race`). Chained write waves — a second write wave on top of the first wave's patches —
   are out of scope. Write fan-out targets one repository; cross-repository write work stays separate
   Threads linked by ADR-0011 dependencies.

5. **A Role proposes write fan-out; the owner approves the exact roster.** `ProposedRoleActionSchema`
   gains `{ kind: "launch_plan", ... }` carrying the `dispatch_plan` input shape (topology, repoRef,
   thread target, legs with prompt/profile/contract/skillSlugs, verifyCommands). The accept view lists
   every leg's resolved repository (disambiguated as in ADR-0011's owner workflow), machine
   candidates, profile, mode, `inScope` / `doNotEdit` and skills with versions. Accept is bound to a
   display token over those resolved targets and skill hashes and re-validates Role status and scope,
   `inScope` overlap, ADR-0011 dependency gate, machine capacity and skill hashes. Any failure refuses
   the whole plan; nothing is partially dispatched or queued offline. Execution uses
   `user:web:<reqId>` provenance. Readonly committees do not need this step where decision 7 allows
   them.

6. **ADR-0011 semantics are unchanged.** Readonly committee members never satisfy a dependency edge.
   A write plan satisfies `report_done` edges only through the existing group events
   (`group:<groupId>` on premerge pass, `group:<groupId>:winner:<workerId>` on race pick). The
   dependency gate refuses `launch_plan` accept and every write fan-out while the Thread is blocked;
   readonly committees stay allowed. The pipeline's architect-to-builder fan-out already re-checks the
   gate.

7. **Fan-out brakes: opt-in automation and machine-bound concurrency, no new token caps.**
   - `sh_resident_role` gains `autoFanout` (default off) and an optional `maxConcurrentWorkers`
     (default `NULL` = no Role-level limit; machines' own `maxWorkers` slots remain the hard bound).
   - Automatic (`route:` / `routine:`) committees require `autoFanout = on` and are limited to `3`
     members; otherwise the Role records a suggestion instead. Owner-initiated (`user:`) fan-out and
     `launch_plan` accept are limited to `4` members.
   - When `maxConcurrentWorkers` is set, any dispatch that would exceed it — automatic or owner — is
     refused with the current count.
   - No Worker token cap is added. The existing `dailyTokenCap` keeps its ADR-0010 meaning (Steward
     tokens, enforced on automatic wakes) and is not extended to dispatch. For visibility only, the
     control plane shows each Role's Worker tokens today, attributed at read time through
     `sh_worker_usage.threadId ⋈ sh_thread.ownerRoleId`; nothing is enforced on it.

8. **One stop per fan-out.** A control-plane action and a Steward tool `cancel_fanout(committeeId |
   groupId)` interrupt running members, skip unstarted legs and mark the committee or group
   `cancelled` (CAS on active status, as archive cancellation does today). Stopping only reduces work,
   so the tool is allowed under every provenance and preset for fan-outs on Threads the session may
   write or owns, including `observer` and `route:` turns.

9. **Committee findings can become a build proposal in one step, never a build.** A completed
   committee offers "draft a build plan" in two equivalent ways:
   - the coordinating Role may, in its `committee_ready` turn under any provenance, call
     `suggest_role_action` with a `launch_plan` that names `sourceCommitteeId`;
   - the owner may click **Draft build plan** on the committee card, which posts a templated owner
     message to the owning Role's session asking it to draft that suggestion. The message is marked
     `draftOnly`: for that run, write `start_worker` and `dispatch_plan` are refused in `beforeTool`,
     so the click can produce a suggestion but never a dispatch. The button appears only when the
     committee's Thread is owned by an `active` or `paused` Role, because `suggest_role_action` exists
     only in Role sessions; for Home-coordinated committees the owner simply asks Home to plan, which
     is already an owner turn.
   A `launch_plan` with `sourceCommitteeId` must target the committee's Thread and repository set, the
   committee must be `completed`, and at most one such suggestion per committee is pending
   (`dedupeKey = fanout-plan:<committeeId>`). The approval card links the source findings and shows,
   per leg, which findings it addresses. Finding text quoted into leg prompts is wrapped as peer content
   (`wrapPeerAgentMessage`), and the card marks the plan when the committee was started by a `route:`
   event (its inputs came from external content). Approval follows decision 5 unchanged.

## Consequences

- Roles get swarm-style parallelism — differentiated reviewers, multi-repository investigation and
  owner-approved parallel builds — without a fourth session layer, peer chat, or new group tables.
- Automatic fan-out is off until the owner opts a Role in, and is size-limited when on; Worker spend
  per Role becomes visible, but is deliberately not capped. Machine slots stay the concurrency bound
  unless the owner sets a Role limit.
- Advisor consults keep working while a committee runs on the same Thread.
- The common loop "investigate in parallel → build in parallel" is two owner-visible steps: findings,
  then an approvable plan drafted from them.
- Requires one SQLite migration `074_role_fanout_controls` (Role brake columns, committee member
  metadata, the `draftOnly` run flag) plus protocol changes to `spawn_committee`, `dispatch_plan` and
  `ProposedRoleActionSchema`. No connector frame, no change to `event_inbox` / `worker_ack` /
  `event_gap`, no `formal/EventDelivery.tla` obligation.
- The ADR-0011 decision grid and the committee/plan gate tests extend with the new events and
  brakes.

## Rejected

- **A new `dispatch_swarm` tool and `sh_swarm_*` tables**: duplicates committee and parallel-group
  state over the same Workers and adds tool-schema cost to every Role turn.
- **Free peer messaging between members**: unbounded loops and peers posing as owner authorization.
- **Extending the worker `report` schema with `findings`**: needs a connector release for every
  adapter; parsing `answer` reaches the same result Steward-side.
- **Chained write waves**: requires cross-leg patch relay before premerge with no design for conflicts;
  Threads plus ADR-0011 dependencies already express sequential write milestones.
- **Auto fan-out by default on webhooks**: every inbound event would multiply local spend; it must be an
  explicit per-Role opt-in with a member limit.
- **A per-Role daily Worker token cap**: the owner prefers not to have dispatch refused on spend; the
  opt-in switch, member limits and machine slots bound automatic fan-out, and spend stays visible.
- **Keeping committee members in the shared sibling quota**: a running committee would block advisor
  consults on the same Thread, more so as committees grow.
- **Auto-dispatching a build when a committee completes**: write work from findings — possibly derived
  from external pull-request content — must pass through an owner-approved `launch_plan`.
