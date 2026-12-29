# Otto

A personal agent steward that remembers ongoing work and coordinates coding agents across the owner’s machines. The owner talks to it through one continuous conversation: the web workspace on top, the owner API underneath.

## Language

**Otto**:
The product name, and the lowercase wordmark that stands for it. It is a name, not an acronym. Previously called Sig (whose ∑ mark came from Sigma) and, before that, Shepherd.
_Avoid_: Sig, Shepherd or Pip as the current product name.

**Steward**:
Otto’s coordinating role: the agent that owns the conversation, memory and Threads, and directs worker sessions. Every Resident Role also runs as Otto under its role charter — never as a separate bot identity or independent authorization root. The interface calls it Otto.
_Avoid_: 总管 in interface copy.

**Steward model recovery (主脑模型容灾)**:
With explicit Owner opt-in, one verified backup can complete a text answer within a daily budget after eligible provider failures. Only turns with no tools or completed, allowlisted reads qualify. Cross-provider use requires separate consent. Worker quota recovery follows its own account and same-engine profile fallback order. See [ADR-0030](docs/adr/0030-steward-model-resilience-and-safe-recovery.md).

**Resident Role (常驻岗位)**:
A Steward-layer standing responsibility (`sh_resident_role`, [ADR-0010](docs/adr/0010-resident-roles.md)) with its own lazily created `pi` session, charter (`soulText`), repository scope (`all_repos` or `selected_repos`), tool preset (`observer` or `triage_readonly`), `role`-layer working memory, optional managed skill bindings ([ADR-0012](docs/adr/0012-managed-role-skills.md)), optional fan-out brakes (`autoFanout`, default off; `maxConcurrentWorkers`, default unlimited — [ADR-0013](docs/adr/0013-bounded-role-fanout.md)), and owner-reviewed suggestion queue (`sh_role_suggestion`). Owner-configured inbound routes (`sh_inbound_route`) grant narrow read-only standing `route:<routeId>` provenance inside an active Role's repository scope without exposing write dispatch. Pausing skips new automatic triggers while preserving direct owner chat and in-flight worker reports; archiving aborts the Role session and optionally hands off active Threads, routes, and routines to a successor Role.
_Avoid_: Worker profile (`sh_agent_profile`), multi-bot group chat.

**Owner**:
The single user of a deployment. Browser access uses the deployment login password or a registered passkey. Existing deployments can also use their explicit SERVER_KEY for the owner API. See ADR-0001 for initialization, recovery, and key ownership.
_Avoid_: "bound owner", open_id.

**Owner API**:
The optional SERVER_KEY-gated HTTP surface for programmatic access: messages in, sent messages and button actions back, pairing, login links, typed PR-watch list/create/cancel operations, inbound webhook source configuration/pause/replay (`/api/inbound-sources`), and outbound webhook registration (`/api/outbound-webhooks`). Its client sends a deliberate programmatic command, and that command is its own authorization for those typed operations. Fresh deployments use the browser without requiring this API credential.
_Avoid_: calling it "the bot" or "the webhook".

**Message**:
One rendered item the owner reads (text plus optional opaque-action buttons) — an outbound row settled locally; a quiet-merged group shares one id and reads as one message.
_Avoid_: "card" for anything chat-provider-specific.

**Turn**:
One owner message together with the steward’s answer to it, from the moment it is queued to the moment it is answered. Turns are **serial within each session** ([ADR-0003](docs/adr/0003-turns-are-serial-and-cancellable.md), [ADR-0009](docs/adr/0009-conversable-thread-subtopics.md)): a message sent while one is running in that scope queues behind it, while independent Thread sub-topic sessions do not wait on Home or on one another. The owner can end the running turn of the active scope, which cancels it — a cancelled turn is not a failed one, and work already dispatched keeps running. A turn is durable before it can run, so a queued turn survives a restart.
_Avoid_: request, job; a *task* is the work a worker does.

**Project (项目)**:
A sessionless container that groups Threads of one initiative across repositories (`sh_project`, [ADR-0011](docs/adr/0011-projects-and-thread-dependencies.md)), carrying a goal, a shared spec rendered into its Threads' sessions (`otto-project-spec`), associated repositories and an optional lead Resident Role. It never has its own conversation.
_Avoid_: workspace, repository, the `project` note layer.

**Thread (事项)**:
An ongoing matter or conversable sub-topic with a goal and history, which may carry its own working `pi` conversation with Otto (`piSessionId`, [ADR-0009](docs/adr/0009-conversable-thread-subtopics.md)), an optional owning Resident Role (`ownerRoleId`, [ADR-0010](docs/adr/0010-resident-roles.md)), an optional external aggregation key (`externalRef`, e.g. `github:<repo>#pr:<n>`), and several worker sessions over the shared ledger and channel. A Thread may belong to one Project (`projectId`, [ADR-0011](docs/adr/0011-projects-and-thread-dependencies.md)) and depend on other Threads (`sh_thread_dep`); while any dependency is blocking, new write work on it is refused. A Thread created purely for discussion (`kind='topic'`) promotes to `'matter'` once a worker is dispatched, and remains available for follow-up when idle.
_Avoid_: Completed task, a second deployment channel.

**Worker session**:
One coding agent’s execution session (`pi`, Claude Code, Codex CLI, ACP v1 `opencode` / `agentica`, or locally allowlisted `dsh` / `zcode` / `command` presets) started by Otto on a machine, attached to a Thread. The interface calls it an **Agent session**. Workers record `promptAccepted` before recovery can `--resume` headless sessions, run at most one read-only report-salvage pass on clean `unreported` exits, and may emit live context/compaction/tool telemetry, deterministic checkpoints, and bounded `readonly_probe` proposals.
_Avoid_: Another steward.

**Session record**:
The agent’s own file on a machine in which a worker session is written down. Otto reads it on demand and never keeps a copy.
_Avoid_: Transcript, raw process, log.

**Machine (机器)**:
One of the owner’s computers, with available agents (and non-intrusive `authStatus` prechecks), locally approved probe names, the directories the owner added, per-repo local write policies, and execution capacity.

**Machine snapshot and pressure (资源快照与压力派工)**:
A requested snapshot reports available CPU, memory, disk and Worker tree metrics in memory. A separate coarse pressure signal ranks eligible new automatic placements. Stale readings count as unknown. Explicit placement and worktree continuity take priority. See [ADR-0031](docs/adr/0031-machine-resource-snapshots-and-pressure-dispatch.md).

**Connector**:
Otto’s program on one of the owner’s machines: it holds one outbound connection, receives commands, runs local agent adapters (`pi`, `claude`, `codex`, ACP `opencode`/`agentica`, and allowlisted `CommandAdapter` presets), and handles controlled local relays (worktree diff/audit/cleanup, zero-checkout `git_pr_diff`, SHA-256-approved local `probe` scripts, worker checkpoints, sandboxed repo skills, and optional OS desktop notifications). The complete coding-agent session records stay on that machine.
_Avoid_: calling the connector an agent, or a worker session.

**Local agent account slot (本机账号槽位)**:
An isolated local CLI credential profile on a Connector machine (`agent_account`, [ADR-0014](docs/adr/0014-local-agent-account-slots.md)) identified per `(deviceId, agent)` by a strict slug (plus implicit `default` at `~/.codex` / `~/.claude`). V1 covers `codex` (`CODEX_HOME`, forcing `cli_auth_credentials_store = "file"`) and `claude-code` (`CLAUDE_CONFIG_DIR`), mirroring non-credential user config while keeping tokens, emails, and `identityHash` strictly on local disk. `AgentProfile.account` pins a named slot or uses `"auto"` (idle-first spread across enabled ready uncooled slots, including `default`); running workers stay pinned to their originating slot and fail closed (`account_missing`) rather than silently falling back, and distinct slots of the same agent never count as heterogeneous engines for blind verification. Online-only Web mutations and Codex `--device-auth` onboarding require `session.recent` and never persist to `outbox`.
_Avoid_: syncing tokens through Steward, treating two slots of one agent as distinct model families.

**Quota cooldown (额度冷却挂起)**:
Multi-granularity rate-limit suspension (`pi:<provider>`, `agent:<kind>`, or named-slot `agent:<kind>:<slot>`, [ADR-0014](docs/adr/0014-local-agent-account-slots.md)) recorded in `sh_agent_cooldown` when a worker hits a quota or rate-limit window (`error:rate_limited`). Unlike credential or billing failures (`error:auth`), the worker parks in `idle` with its session, pinned account, and worktree preserved, releases serial repository slots, blocks blind re-dispatch to that throttled scope until `limitedUntil`, and resumes automatically via a zero-LLM alarm when the window resets; when uncooled alternate slots exist on the same machine, the owner can instead trigger an atomic single-writer cold handoff (`superseded:account_handoff`).

**Directory & Write Policy (目录与写入策略)**:
A folder on a machine that the owner added from the workspace so Otto may assign work in it; a Thread can be routed to one. Each directory carries a connector-local write policy (`worktree`/`in-place` isolation, `parallel`/`serial` concurrency, project approval, and optional SHA-256-approved hooks) that cannot be altered remotely.

**Worktree audit (Worktree 体检)**:
A read-only inventory of Otto-managed git worktrees on an online machine, cross-referenced with Steward's ledger (active/orphaned/dirty/locked state and disk usage). Cleanup is owner-initiated and requires explicit path confirmation whenever dirty or unmerged changes exist.

**Note (备注)**:
A durable piece of knowledge Otto keeps outside the conversation — a preference, project convention or fact — in a `resident`, `project` (repository notes keyed to a single repository, unrelated to a **Project** container), `role` (scoped per Resident Role, [ADR-0010](docs/adr/0010-resident-roles.md)), or `archive` layer. Each note carries its source (owner-stated, connector-observed, worker-reported, or inferred) and whether the owner confirmed it. Replacing an outdated fact (`supersedes`) and making room for a new one (`evicts`) are different changes, and neither is silent. The workspace shows the decision card about one as **Memory** (记忆).
_Avoid_: using "memory" for raw conversation history or the ledger; a blanket "fact" where provenance decides what may be trusted.

**Checkpoint & Repo skill (检查点与仓库技能)**:
A **checkpoint** is a deterministic summary of a worker's progress and git state relayed from the connector for handoff or compaction. A **repo skill** is a whitelisted `SKILL.md` entry discovered or distilled in a repository under sandboxed connector rules and indexed in the Control Plane. Steward also aggregates recent repo sessions to detect recurring patterns and proposes either creating a new skill or incrementally updating an existing one (`offerKind: create | update`) only when evidence is sufficient and never writes to disk before owner confirmation.

**Managed skill (托管技能)**:
An owner-curated Markdown checklist stored in the Steward ledger (`sh_managed_skill`, `<= 8 KiB`, [ADR-0012](docs/adr/0012-managed-role-skills.md)) and bound per Resident Role (`always_worker`, `on_demand`, or `role_only`). Distinct from a disk **repo skill**, managed skills travel across repositories without touching Git worktrees, render a compact cached index (`otto-role-skills-index`, `<= 800` chars) for bound Role sessions, inject verbatim at server-side Worker dispatch (`<= 3` skills and `<= 16 KiB` per Worker, explicitly excluded from blind verifiers and advisors), and bind suggestion approvals to exact `{slug, sha256}` versions.

**Fan-out (扇出)**:
A Role-coordinated heterogeneous read-only committee (`sh_committee_run`, 2–4 members across lenses, profiles, repos, and skills without mutating `sh_thread_repo`) or parallel write plan (`sh_parallel_group`: `split` / `pipeline` / `race`) ([ADR-0013](docs/adr/0013-bounded-role-fanout.md)). Members are standard `sh_worker` sessions in a hub-and-spoke topology and never message each other; structured findings land in `sh_artifact(kind='diagnosis')`, roll into a bounded `committee_ready` digest, can be drafted into a target-bound `launch_plan` suggestion via a `draftOnly` shortcut, and can be halted at any time with `cancel_fanout`.
_Avoid_: separate swarm runtime, peer-to-peer agent group chat.

**Routine & Local probe (例行任务与本地探针)**:
Work or a report the owner scheduled by conversation: a recurring `digest` rendered straight from the ledger, a recurring `instruction` that wakes Otto, or a scheduled local `probe` executing a SHA-256-approved script under `~/.otto/probes/` on a machine (`triggered: false` finishes at zero LLM tokens; `triggered: true` wakes Otto). Deterministic code fires routines and honors `pausedUntil` snooze windows. A routine *suggestion* only offers a card; the owner’s tap creates the routine.
_Avoid_: cron job, reminder — a one-off reminder for a Thread is a follow-up.

**Follow-up & Auto-hops breaker (定时回看与自动跳数熔断)**:
A **follow-up** is a one-off check-in or deadline Otto holds for a single Thread; when it fires, it wakes Otto on that Thread rather than asking the owner directly. Across autonomous wakes (`event`, `followup`, and automatic continuations), Steward increments `autoHops` and trips a circuit breaker above `MAX_AUTO_HOPS` (8 hops), pausing unattended loops until an owner message or card action resets the counter to `0`.
_Avoid_: routine (a follow-up is one-shot and Thread-scoped; a routine is a schedule).

**PR watch & Blind PR review (PR 跟进与零检出盲审)**:
A read-only commission to follow one GitHub pull request for a Thread: the server polls external checks and status, diagnoses CI failure logs, detects merge conflicts, triages trusted reviews, and emits a deduplicated stuck-watch consent card when a PR head stalls past 2 hours without keeping a coding agent running. With explicit owner consent, Otto can run a **zero-checkout blind PR review**: the connector extracts `git_pr_diff` directly from git objects (`core.hooksPath=/dev/null`, refusing octopus merges and leaving dirty local worktrees untouched) and dispatches a cross-engine (or clean-session) read-only reviewer stripped of the author worker's reasoning. Conversational watch create/cancel proposals require a dedicated owner button ([ADR-0005](docs/adr/0005-pr-watch-owner-confirmation.md)).
_Avoid_: "monitor" or "subscription" as the noun; cancelling a watch is a separate operation from stopping a worker or a turn, and neither implies the other.

**Inbound & Outbound Webhooks (入站事件源与签名出站通知)**:
**Inbound sources** (`/owner/in/github`, `/owner/in/gitlab`) seal secrets at rest (`secretbox`), enforce a dedicated `WEBHOOK_RATE_LIMITER` (120 req/60s per IP) plus per-IP bad-signature throttling, verify HMAC-SHA256 or token headers synchronously, sanitize untrusted text against Steward wake markers, record events in `sh_skipped_event` while paused, and support deduplicated replay. **Outbound webhooks** (`sh_outbound_webhook`, secrets sealed at rest, with optional per-Role `roleFilterJson` partitioning) fan out non-blocking notifications with SSRF protection to Feishu Schema 2.0 interactive cards, Generic HMAC-SHA256 endpoints, DingTalk, WeCom, and Slack, stripping any one-time `/link/wl1.*` sign-in tokens and emitting non-authenticated `/app/...` deep links only.

**Three-way stop (三路独立停止)**:
Stopping an in-progress Steward **turn** (scoped independently to Home or to one Thread's session, [ADR-0009](docs/adr/0009-conversable-thread-subtopics.md)), stopping or inline-interrupting a running **worker** (with 5-state stop diagnostics), and cancelling a **PR watch** are strictly separate actions; none implicitly triggers the others.

**Budget & Telemetry (预算与遥测)**:
Dual-ledger accounting that keeps Steward's own LLM spend separate from local coding-agent worker token/cost usage, surfaced alongside live worker context watermarks and compaction counts.

**Needs you (待处理)**:
A decision awaiting the owner, such as a question, PR-watch confirmation, PR stuck action, cross-machine probe approval, offline arrangement, routine offer, memory/skill suggestion, urgent Resident Role suggestion (`roleurgent:*`, including target-bound `launch_plan` parallel build proposals), dependency-ready start confirmation (`depready:*`), or stale archived-upstream dependency resolution (`depstale:*`). Several decisions may belong to one Thread; some belong to no Thread. Cards linked to a Thread in a Project carry its live `#slug` project badge derived at read time.
_Avoid_: A separate inbox.

**Workspace (工作台)**:
The web view of Otto’s conversation on the Graphite-Pine instrument surface ([ADR-0034](docs/adr/0034-workspace-ui-redesign-and-visual-system.md)), including Resident Role views (`/app/roles/:roleId` with pending suggestions queue, direct Role feed, `/btw`, and Home `@slug` routing), sidebar Project lens filter (`?project=<slug>`), Threads, worker sessions, deduplicated Activity decisions (where follow-up questions supersede earlier failure alerts), 3-pane Review Studio, collapsible Thread overview and activity summaries, grouped Blueprint/Research artifact cards with historical revision folding, `Cmd/Ctrl+K` hybrid FTS5 search, pinned 4-tab Settings with in-app confirmations, 10-tab Control Plane (Memory, Roles, Projects, Profiles, Recipes, Automations, Budget & Telemetry, Skills, Worktrees & Policy, and System & Ops — storage health, FTS integrity/rebuild, retention dry-run/prune preserving conversation history by default, and `autoHops` circuit-breaker resets), and machines (with Windows multi-drive browsing and local Codex model discovery) — the owner’s everyday entry. High-risk management actions (passkey enrollment/removal, revoking other browser sessions, mutating Ops actions, and machine account slot mutations/remote sign-in) require strong+recent password/passkey authentication (`403 reauth_required`). It is a view of the same conversation the owner API serves, not a second one.

**Team feedback inbox (团队标注收件箱)**:
An Owner can freeze a screenshot copy with permanently overwritten pixels. The [ordinary share](docs/adr/0019-redacted-artifact-share-links.md) stays GET-only. A separate revocable `/f/:token` invites unverified feedback on the frozen version. Submissions start private. Only the Owner can publish them or request a draft from accepted feedback. See [ADR-0032](docs/adr/0032-moderated-external-artifact-feedback.md).

**Timeline annotation (时间轴标注)**:
A mark on private video binds geometry and a millisecond offset to the specific media digest. Timestamped keyframes can accompany a report even when video upload is unavailable. SQLite stores metadata and annotations through `093_bounded_media_annotations`. See [ADR-0033](docs/adr/0033-bounded-media-storage-and-temporal-annotations.md).

**Channel**:
Where the owner and Otto talk. Everything centers on the single local channel: the workspace and the owner API are two faces of it, while optional Web Push, local desktop notifications (`otto notify`), and signed outbound webhooks surface alerts and non-authenticated workspace deep links back into that same channel.
_Avoid_: A separate conversation per channel or per surface.
