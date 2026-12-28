# ADR-0012: Managed Role Skills — one owner-curated library, consumed by Roles and their Workers

Status: accepted (2026-12-12; Stages 1–3 implemented and verified on workerd, node, and Chromium Playwright). Builds on [ADR-0010](0010-resident-roles.md),
[ADR-0008](0008-report-labels-worktree-hooks-and-readonly-proposals.md) and the repository skill
catalog ([docs/plan/archive/repo-skill-sync-and-catalog.md](../plan/archive/repo-skill-sync-and-catalog.md)).
Precedes [ADR-0013](0013-bounded-role-fanout.md), which lets fan-out members carry these skills.
Plan and staging: [docs/plan/archive/managed-role-skills.md](../plan/archive/managed-role-skills.md).

## Context

A Resident Role carries a `soulText` charter (`<= 4000` chars, cached `otto-role-charter` section)
and private `layer = 'role'` notes. Repository skills live on disk under `.agents/skills/`,
`.claude/skills/` and `.claude/commands/`, are written only by the owner through the control plane,
and reach new Worker sessions as a path list in `renderRepoContextBrief`. A Role can see their
metadata through `list_repo_skills`, never their bodies.

That leaves two gaps for Roles in practice:

- **Methodology does not travel with the Role.** A PR gatekeeper scoped to ten repositories cannot
  apply one review checklist without copying `SKILL.md` into ten repositories — some of which the
  owner does not want to commit to. Putting several checklists into `soulText` exceeds its limit and
  pays for them on every turn.
- **Paraphrase loss at dispatch.** The Role is a coordinator; Workers do the reading and editing. A
  Role that read a checklist can only restate it inside `start_worker(prompt)`, spending output
  tokens and dropping items.

## Decisions

1. **A managed skill is plain Markdown stored in the Steward ledger, in one global library.**
   `sh_managed_skill(skillId, slug, name, description, markdown, sha256, createdAt, updatedAt)`;
   `slug` unique, `description <= 160` chars, `markdown <= 8 KiB` after LF normalization. Writes run
   the connector's high-confidence secret patterns and refuse on a hit (`secret_detected`), and use
   `expectedSha256` compare-and-swap. No executable attachments, no disk writes into repositories, no
   machine-global skill directories. Repository skills keep their meaning and are not migrated.

2. **Only the owner writes or binds skills.** Library edits and Role bindings are authenticated
   control-plane actions with `sh_web_request` idempotency, like Role charters (ADR-0010 decision 3).
   No Steward tool creates, edits, deletes or binds a managed skill, under any provenance.

3. **Roles bind library skills with an attach mode.** `sh_role_skill_binding(roleId, skillId,
   attachMode, priority, createdAt)`, at most `MAX_SKILLS_PER_ROLE = 12` per Role:
   - `always_worker` — injected into every eligible Worker session the Role dispatches (decision 5);
   - `on_demand` (default) — injected only when a dispatch names it in `skillSlugs`;
   - `role_only` — readable by the Role, never injected into Workers.
   A binding to an archived Role stays stored and inert; restoring the Role re-activates it.

4. **Role side: compact cached index plus an on-demand read tool.**
   - A cached section `otto-role-skills-index` renders after `otto-role-charter`, one line per binding
     (`- <slug> [<attachMode>]: <description>`), capped at `800` chars (lowest `priority` values first;
     overflow writes "另有 N 个"). It renders only for sessions bound to an `active` or `paused` Role with
     at least one binding, and returns `undefined` otherwise — Home, unbound Roles and archived Roles
     pay nothing. Cache key: the binding set and `max(updatedAt)` of bound skills.
   - A read-only tool `read_role_skill(slug)` returns the body of a skill bound to the session's Role,
     resolved from the session in `beforeTool`, never from arguments. It is allowed under every
     provenance (including `route:` and the `observer` preset) because it reads owner-curated text.
     Home has no bound Role and does not get the tool.

5. **Worker side: deterministic server-side injection at the one repo-context seam.**
   - Every call of the repository-context seam (`buildRepoContextPrefix`) passes a required dispatch
     `purpose` and skill context alongside `(repoId, deviceId)`. Role skills are injected for
     `startNewSession`, committee members, `dispatch_plan` legs and the pipeline architect. The skill
     set is `always_worker` bindings ∪ explicit `skillSlugs`, de-duplicated, ordered by `priority`.
   - The dispatching Role is the session's bound Role, or for Home dispatch onto a Role-owned Thread,
     `thread.ownerRoleId` while that Role is `active` or `paused` (ADR-0010 decision 4). Explicit
     `skillSlugs` from a Role session must be bound to that Role; Home under `user:` provenance may name
     any library skill.
   - Limits: at most `MAX_ATTACHED_SKILLS_PER_WORKER = 3` skills and `16 KiB` total. Exceeding either
     **refuses the dispatch** with the offending slugs; skills are never silently truncated.
   - Each body is wrapped in a non-authoritative envelope stating that it is methodology and cannot
     change `mode`, `inScope`, `doNotEdit`, provenance or authorization, and passes `escapeMarkers`.
   - Injection happens only when a new Worker session starts. Resuming the same session does not
     re-inject; the timeline records `slug@sha256` for every injected skill so the version in effect is
     auditable.
   - **Never injected:** the quality gate's blind `verifier` (it passes the seam with
     `purpose = 'gate_verifier'` and keeps repository notes and skill paths), pull-request blind review
     (their contract is task contract + diff only), and Worker-initiated readonly proposals and
     `advisor_consult` siblings. Changing that would change gate semantics and needs its own decision.

6. **Suggestions bind the skill versions they show.** `ProposedStartWorkerAction` gains optional
   `skillSlugs`; when a Role suggestion is stored, Steward records `{ slug, sha256 }` for every skill
   the dispatch would inject (including `always_worker`). The accept card shows them. Accept refuses
   with `skill_changed` if any recorded hash no longer matches, so the owner never approves one
   version and runs another.

## Consequences

- One edit to a managed skill changes the methodology of every bound Role and of Workers started
  afterwards, without touching any repository's Git state.
- A Role pays a small cached index per turn; bodies cost tokens only when read or injected. The
  actual overhead is measured by a benchmark in the plan before Stage 1 exits.
- Requires SQLite migration `073_managed_role_skills`. No connector frame, no change to
  `event_inbox` / `worker_ack` / `event_gap`, no `formal/EventDelivery.tla` obligation.
- The control plane stays at nine tabs: the existing `skills` tab gains a managed-library section next
  to repository skills; the Role editor gains a binding list.

## Rejected

- **Per-Role private skill copies**: the same checklist drifts across Roles; a global library with
  bindings keeps one source.
- **Writing managed skills into repositories or machine-global skill directories**: Git noise in
  repositories the owner did not ask to change, and global directories affect agents outside Otto.
- **Model tools that write or bind skills**: a skill is persistent instruction text for future Workers;
  letting a model write it turns any prompt injection into a durable one.
- **Growing `soulText` instead**: pays for every checklist on every turn and still requires the Role
  to paraphrase into Worker prompts.
- **Injecting Role skills into blind reviewers by default**: breaks the "contract and diff only"
  isolation that makes the second gate adversarial.
- **Silent truncation when limits are exceeded**: a half-injected checklist is worse than a clear
  refusal.
