<p align="right">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="https://isaac-ingrid.github.io/otto/">Live Showcase</a> · <a href="#documentation">Docs</a>
</p>

# Otto

<p align="center">
  <img src="./assets/readme/en/hero.svg" width="100%" alt="Otto — One web workspace for the coding agents running on all your computers, coordinated by a self-hosted Steward over outbound-only WebSockets.">
</p>

**Otto is a self-hosted coordinator for the coding agents on your computers.** Talk to one Steward in a browser; it manages cross-repo projects, standing roles, managed role skills, bounded parallel fan-out, and quality gates on your server while routing tasks to local agents on macOS, Linux, and Windows. Your code, API keys, and session records stay on local disk.

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#when-to-use-otto">Fit &amp; Stack</a> ·
  <a href="#projects-resident-roles--managed-skills">Projects, Roles &amp; Skills</a> ·
  <a href="#bounded-fan-out-orchestration--quality-gates">Fan-out &amp; Gates</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#safety-boundaries--control-plane">Boundaries</a> ·
  <a href="#documentation">Docs</a>
</p>

<p align="center">
  <img src="./assets/readme/en/workspace-proof.svg" width="100%" alt="Otto's three-pane dark-instrument-panel workspace showing project and role filters on the left, a dependency-unlocked Thread with a target-repository confirmation card and managed role skill badge in the center, and isolated Git worktree telemetry on the right.">
</p>

<p align="center">
  <sub>Interactive workflow walkthrough on the <a href="https://isaac-ingrid.github.io/otto/">Otto showcase site</a>.</sub>
</p>

## Quick start

### Option A · Try locally in 2 commands

Run the full Steward + Connector loop inside an isolated `/tmp/otto-local-test` stack (`http://127.0.0.1:8787`, Node.js 22.18+) without touching any existing `~/.otto` setup:

```sh
corepack pnpm install --frozen-lockfile
pnpm local:up
```

`pnpm local:up` builds the workspace packages, creates local `.dev.vars`, pairs a local test connector, and prints a sign-in URL.

> **Done when:** the printed `http://127.0.0.1:8787` sign-in URL opens the workspace with your local test connector online in **Machines**.

### Option B · Deploy Steward to your cloud server (24/7)

Prerequisites: a Linux VPS with **Node.js 24**, systemd, persistent storage, and an HTTPS reverse proxy with WebSocket forwarding (build on any machine using the pnpm version pinned in [`package.json`](package.json)):

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @isaac2ingrid/steward build:node
mkdir -p apps/steward/dist/ui
cp -R apps/steward/ui/. apps/steward/dist/ui/
```

Follow the [cloud-server runbook](docs/self-hosted.md) to deploy `apps/steward/dist/node/steward-node.mjs`, `dist/ui/`, and the `ws` dependency. Configure a 15+ character `LOGIN_PASSWORD`, `OTTO_PUBLIC_ORIGIN=https://<your-address>`, `OTTO_CONFIG_DIR`, and `OTTO_DB_PATH` in `.dev.vars`, then add Steward's model API key under **Settings**.

> **Done when:** your workspace opens over HTTPS and Otto answers a message (you can chat before pairing any computer).

### Option C · Connect your computers (macOS / Linux / Windows)

On each computer with **Node.js 22.18+** and an authenticated local coding agent:

```sh
npm install --global @isaac2ingrid/otto
otto --version
```

In the workspace, open **Machines → Add a machine → Create pairing command**, then run it on that computer:

```sh
otto connect <your-otto-url> <one-time-pairing-code>
otto status
```

- Pairing codes are single-use and expire after 10 minutes; keep them out of chat and logs.
- `otto connect` registers a user background service (`launchd` on macOS, `systemd --user` on Linux, logon entry + `otto daemon --supervise` on Windows). If service-manager access is unavailable, `connect` reports it *before* redeeming the code so you can run `--foreground` or `otto install` later.
- Add only the directories you want Otto to access under **Machines**. Common CLI helpers: `otto doctor`, `otto probe`, `otto notify on`, `otto upgrade`, and `otto logs -n 50` ([connector runbook](docs/agent-connect.md)).

> **Done when:** your machine and chosen directories appear online and a small read-only task returns a result.

## When to use Otto

- **Use Otto when:** you work across multiple computers (for example, a desktop workstation, a laptop, and a Linux box) and want one persistent browser workspace that remembers context, gates cross-repo dependencies, and dispatches local coding agents without exposing inbound ports or uploading repos.
- **Look elsewhere when:** you want a multi-tenant team SaaS (each Otto deployment belongs to a single owner), a cloud-hosted IDE sandbox (Otto runs agents on your own hardware), or an unattended auto-merge bot (write starts on unlocked dependencies and PR watches never merge PRs or bypass confirmation cards).

### Supported local agents & hosts

| Layer | Supported options | Notes |
| --- | --- | --- |
| **Local coding agents** | **pi**, **Claude Code**, **Codex CLI**, ACP v1 (**OpenCode**, **Agentica**), allowlisted **`dsh`** / **`zcode`** / **`command`** | Agents keep their own local config and auth; explicit model picker currently targets `pi` |
| **Connector machines** | **macOS**, **Linux**, **Windows** (Node.js 22.18+) | Outbound-only WebSocket (`@isaac2ingrid/otto`) with native user service management |
| **Steward host** | **Linux VPS** (Node.js 24 + SQLite) or **[Cloudflare Workers](docs/design/node-host.md)** (SQLite Durable Object) | Identical Steward logic across both hosts backed by a single SQLite database |

## Projects, Resident Roles & Managed Skills

- **Conversable Thread sub-topics ([ADR-0023](docs/adr/0023-conversable-thread-subtopics.md)).** Each Thread can run its own focused `pi` session alongside Home without blocking other scopes. Prefixing a message with `/btw` asks a read-only side question without mutating Thread state or dispatching work.
- **Resident Roles & verified inbound triage ([ADR-0024](docs/adr/0024-resident-roles.md)).** Define standing Steward responsibilities (`/app/roles/:roleId` or `@slug` from Home) with repository scopes, `role`-layer notes, and read-only presets (`observer` or `triage_readonly`). Signed GitHub and GitLab webhooks route matching events into the Role's owner-reviewed suggestion queue without write-dispatch authority.
- **Managed Role Skills ([ADR-0026](docs/adr/0026-managed-role-skills.md)).** Store cross-repo Markdown skills in SQLite (`<= 8 KiB`, secret preflight, SHA-256 CAS) and bind up to 12 per Role (`always_worker`, `on_demand`, `role_only`). Roles see an `<= 800`-char index; Workers inject up to `3` skills (`<= 16 KiB`) without touching Git, isolated from blind verifiers. Edits start a `skill_changed` session with a `slug@sha7` timeline diff.
- **Cross-repo Projects & DAG dependency gates ([ADR-0025](docs/adr/0025-projects-and-thread-dependencies.md)).** Group multi-repo work under `#slug` (`?project=<slug>`) with a shared spec (`otto-project-spec`) and 7-day spend roll-up. Blocking Thread edges (`report_done`, `pr_merged`, `manual`) reject write workers until satisfied, while the Project banner isolates local blockers from `All to-dos`.
- **Target-bound confirmation & PR observer attribution.** Dependent Thread starts never guess a repo or queue offline writes: confirmations bind to the displayed repository (`targetToken`) and refuse stale pin swaps (`409 pinned_repo_changed`). Blocking `pr_merged` edges surface live GitHub Watch and webhook delivery status per edge.

## Bounded fan-out, orchestration & quality gates

<p align="center">
  <img src="./assets/readme/en/orchestration.svg" width="100%" alt="Five-stage bounded fan-out and quality-gate pipeline: heterogeneous read-only committee or Architect produces findings and blueprints, managed-skill parallel Builders edit disjoint scopes across machines, fail-closed Local Gate runs checks, cross-engine Blind Verifier reviews while holding builders warm for in-place repair, and Pre-Merge runs a detached 3-way integration trial.">
</p>

- **Bounded Role fan-out & committee-to-plan ([ADR-0027](docs/adr/0027-bounded-role-fanout.md)).** Run 2–4 heterogeneous read-only reviewers (`spawn_committee`, each with its own lens, repo, and skills; auto turns require opt-in `autoFanout`, max 3). Merged findings (`<= 4 KiB` redacted artifacts, `<= 6 KiB` digest) surface in the Fan-out Command Card with one-click **Draft build plan** (a write-blocked `draftOnly` turn).
- **Target-bound `launch_plan` approval & two-step re-confirm.** Every write squad card binds its targets, skills, and scopes into `planTargetToken` and sticks to the approved machines across load changes. If a skill edits or an approved machine goes offline, the card lists exact diffs and offers **Re-confirm with latest** (re-stamps server metadata only without dispatching; stale cards fail with `409 suggestion_stale`).
- **Role profiles, concurrency brakes & quota-cooldown failover.** Configure `architect`, `builder`, `verifier`, `advisor`, and `general` profiles with `fallbackProfiles` chains and an optional per-Role `maxConcurrentWorkers` cap (Worker token usage is telemetry only, never a hard block). Rate-limit windows park workers in `idle` under per-`(machine, provider/agent)` cooldowns and auto-resume at zero LLM cost when quota resets.
- **Cloud blueprints, cross-machine patch relay & consults.** Steward stores bounded blueprints (`<= 64 KB`) and redacted unified patches (`<= 256 KB`) in SQLite so cross-machine handoffs apply via `git apply --3way` without pushing unfinished branches. Builders can request up to 2 cross-family second opinions (`advisor_consult`), isolated from active committee slots.

| Mechanism | How Otto enforces it |
| --- | --- |
| **Tier 1 · Local Gate** | Connector checks `inScope` globs and runs locally allowlisted verify commands with `shell: false` (fail-closed until approved via `otto repo-config <path> --allow-verify "<prefix>"`). |
| **Tier 2 · Blind Verifier** | Holds the builder warm in `pending_review` while an author-blind cross-engine `verifier` (isolated from Role skills) inspects the diff; findings wake the original worktree for in-place repair within `maxRepairRounds`. |
| **Parallel Topologies** | `dispatch_plan` and approved `launch_plan` cards support `split` (rejects overlapping `inScope` globs), `pipeline` (read-only blueprint -> parallel builders), and `race` (winner-pick card), verified via `git apply --3way --index` in a hooks-disabled detached worktree ([fan-out plan](docs/plan/bounded-role-fanout.md)). |

## Architecture

<p align="center">
  <img src="./assets/readme/en/architecture.svg" width="100%" alt="Otto three-tier architecture: Browser workspace and alert channels connect over HTTPS/WebSocket to the self-hosted Steward on a VPS or Cloudflare Workers, while local Connectors establish outbound-only WebSockets so code and keys remain local.">
</p>

- **A SQLite ledger carries continuity, not an endless prompt.** Projects, Threads, Resident Roles, worker reports, cloud blueprints/patches, and provenance-tagged notes live in structured SQLite + FTS5 tables. Each turn receives a bounded situation brief instead of relying on chat compaction for memory.
- **Deterministic code handles certainties; the model handles judgment.** Dependency unlock scans, PR polling, quota-cooldown timers, routine digests, and SHA-256-approved local probes (`~/.otto/probes/`) run at zero LLM tokens. If the model is unreachable or over budget, deterministic cards still surface pending decisions.
- **Durable, serial, stoppable turns.** Turns persist before running, execute serially per session scope, and can be stopped without aborting already-dispatched workers ([ADR-0017](docs/adr/0017-turns-are-serial-and-cancellable.md)). Connectors dial out over WSS, requiring zero inbound firewall ports on your computers.

## Everyday workflows

Try asking Otto in the workspace:

- **Cross-repo Project with PR dependency gate:**
  > “Create project `#auth-v2` across `api` and `web-app`. Start the JWT endpoint in `api` first, and block the `web-app` login UI Thread until `https://github.com/owner/api/pull/42` merges.”
- **Standing Resident Role with managed skills & committee-to-plan:**
  > “`@pr-gatekeeper` run a 2-member read-only audit on `api` (security + SQL migration lenses using `sec-audit`), then draft a disjoint `launch_plan` for my approval if blockers appear.”
- **Isolated local investigation:**
  > “Inspect the refresh race in `my-app` on `mac-studio` using `pi` in an isolated worktree, and ask before committing a fix.”
- **Cross-machine gated pipeline:**
  > “Draft a read-only blueprint for the export API first, then split backend and UI across my two online machines with blind verification.”
- **Read-only PR watch & zero-checkout blind review:**
  > “Follow `https://github.com/owner/repo/pull/42` in this Thread — checks and statuses, every 15 minutes until merged. Show a confirmation card first.”

## Safety boundaries & Control Plane

| Area | Mechanism & limit |
| --- | --- |
| **Explicit confirmation cards** | Target-bound `depready:` starts, `launch_plan` squads (`planTargetToken`, sticky machines, two-step re-confirm), PR watch create/cancel ([ADR-0019](docs/adr/0019-pr-watch-owner-confirmation.md)), zero-checkout blind PR review, cross-machine probes, dirty worktree removal, and `SKILL.md` writes require clicking a dedicated button. |
| **3-way stop, fan-out stop & loop breaker** | Stopping a reply turn, interrupting a worker (5-state diagnostics), cancelling a PR watch, and stopping a fan-out (`cancel_fanout`: one-click for read-only committees, confirmation preserving worktrees for write groups) are independent actions. Unattended chains trip a breaker after **8 hops** (`autoHops`). |
| **Zero-checkout PR blind review** | Extracts `git_pr_diff` directly from git objects (`core.hooksPath=/dev/null`, octopus merges refused, dirty local worktrees untouched) for an author-isolated read-only review. PR watches never edit code, re-run CI, or merge PRs. |
| **Inbound & outbound webhooks** | Inbound `/owner/in/github` and `/owner/in/gitlab` seal secrets (`secretbox`), throttle bad signatures, sanitize wake markers, and replay paused events. SSRF-guarded outbound webhooks (Feishu, DingTalk, WeCom, Slack, Generic HMAC) strip one-time login tokens. |
| **Bounded web search (optional)** | Disabled until `TAVILY_API_KEY` (basic search, `<= 5` snippets, no raw page fetch) or `BRAVE_SEARCH_API_KEY` is configured. Capped at 1 query per owner turn and isolated from action tools in the same turn ([search setup](docs/self-hosted.md#optional-web-search)). |
| **9-tab Control Plane** | **Memory** (provenance + confirm/supersede), **Roles** (`autoFanout`, `maxConcurrentWorkers`, Steward + Worker spend), **Projects** (DAG + PR observers), **Profiles**, **Schedules** (routines & zero-token probes), **Budget & Telemetry** (dual-ledger spend), **Skills** (Managed Role Skills + Repo `SKILL.md`), **Worktree Audit**, and **Ops** (reauth-gated FTS/retention/circuit-breaker maintenance). |

## Operations & design notes

<details>
<summary><strong>Local development stack, connector refresh &amp; VPS rollout commands</strong></summary>

Manage the isolated local test stack (`/tmp/otto-local-test`):

```sh
pnpm local:up
pnpm local:restart [steward|connector]
pnpm local:status
pnpm local:logs
pnpm local:down
pnpm local:reset
```

For source-linked connectors, self-hosted VPS rollouts, and read-only production smoke checks (configured via your untracked `deploy/` environment file):

```sh
pnpm connector:restart       # rebuild apps/connector and restart paired daemon
pnpm deploy:vps              # online SQLite backup + atomic bundle upload + auto-rollback + doctor.sh
pnpm deploy:vps -- --apply-env
pnpm verify:prod             # zero-secret smoke check across connector, bundle SHA-256, SQLite & auth gates
```

Back up live SQLite databases with SQLite's online `.backup` rather than plain file copies while WAL is active, and add encrypted offsite backups plus restore checks once your history matters ([backups](docs/self-hosted.md#backups)).

</details>

<details>
<summary><strong>Design trade-offs &amp; comparisons (Super Agent / agent-autoloop)</strong></summary>

Otto adopts targeted execution mechanisms while keeping ledger state and approval boundaries explicit ([Super Agent follow-ups](docs/plan/self-hosted.md#p4--product-follow-ups-from-the-super-agent-comparison) · [agent-autoloop adoptions](docs/plan/agent-autoloop-adoptions.md)):

- **Watchdog re-planning (`WATCHDOG_LLM`):** off by default; optional model pass can re-plan a stalled worker without delaying deterministic stall verdicts.
- **Live Thread streaming:** workspace subscribes to Thread events over WebSocket with a timeline cursor rather than polling alone.
- **No speculative parallel turns:** serial, durable, cancellable turns per session scope prevent dropped context or duplicate dispatches.
- **Zero-token local probes:** scheduled scripts under `~/.otto/probes/` (SHA-256 approved locally) only wake the LLM when triggered.

</details>

## Documentation

| Guide | What it covers |
| --- | --- |
| [Project showcase site](https://isaac-ingrid.github.io/otto/) | Interactive workflow walkthrough, architecture overview, and quickstart commands |
| [Cloud-server runbook](docs/self-hosted.md) | systemd service, HTTPS/WS reverse proxy, TLS, optional search/Push, upgrades, and backups |
| [Connector runbook](docs/agent-connect.md) | Pairing, directories, repo write policies, local probes, desktop notifications, proxies, and diagnostics |
| [Usage & Owner API](docs/usage.md) | Owner API, inbound/outbound webhooks, local agent models, passkey re-auth, and session streaming |
| [PR follow-up](docs/pr-watches.md) | Confirmation cards, CI/review/conflict triage, stuck alerts, zero-checkout blind review, and evidence scopes |
| [Projects, Roles, Skills & Fan-out ADRs](docs/adr/0027-bounded-role-fanout.md) | [Bounded Role Fan-out (ADR-0027)](docs/adr/0027-bounded-role-fanout.md) · [Fan-out plan](docs/plan/bounded-role-fanout.md) · [Managed Role Skills (ADR-0026)](docs/adr/0026-managed-role-skills.md) · [Skills plan](docs/plan/managed-role-skills.md) · [Projects & dependencies (ADR-0025)](docs/adr/0025-projects-and-thread-dependencies.md) · [Resident Roles (ADR-0024)](docs/adr/0024-resident-roles.md) · [Conversable Threads (ADR-0023)](docs/adr/0023-conversable-thread-subtopics.md) |
| [Multi-agent orchestration & gates](docs/plan/multi-agent-orchestration-and-gates.md) | Role profiles, cloud blueprints/patches, advisor/committee consults, two-tier gates, warm repair, and pre-merge trials |
| Contributor references | [Architecture](docs/design/steward.md) · [Node & Workers host](docs/design/node-host.md) · [Product spec](docs/spec.md) · [Supervised improvement](docs/design/otto-improvement.md) · [Routing eval](docs/routing-eval.md) · [Memory eval](docs/memory-eval.md) |

## License

Otto is released under the [MIT License](LICENSE).
