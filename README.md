<p align="right">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="https://isaac-ingrid.github.io/otto/">Live Showcase</a> · <a href="#documentation">Docs</a>
</p>

<p align="center">
  <img src="./assets/readme/en/hero.svg" width="100%" alt="Otto — One web workspace for the coding agents running on all your computers, coordinated by a self-hosted Steward over outbound-only WebSockets.">
</p>

**Otto is an always-on personal coordinator for the coding agents on your computers.** Talk to one Steward in a self-hosted web workspace; it keeps threads, memory, schedules, and quality gates on your server while routing code tasks to local agents on macOS, Linux, and Windows. Your repositories, local API keys, and full session records never leave your machines.

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#multi-agent-orchestration--quality-gates">Orchestration &amp; Gates</a> ·
  <a href="#everyday-workflows">Workflows</a> ·
  <a href="#safety-boundaries--controls">Boundaries</a> ·
  <a href="#documentation">Documentation</a>
</p>

<p align="center">
  <img src="./assets/readme/en/workspace-proof.svg" width="100%" alt="Otto's dark-instrument-panel web workspace showing threads and connected machines on the left, a live task with an amber Needs You confirmation card in the center, and isolated Git worktree telemetry on the right.">
</p>

<p align="center">
  <sub>Interactive six-workflow walkthrough on the <a href="https://isaac-ingrid.github.io/otto/">Otto showcase site</a>.</sub>
</p>

## Why Otto

- **One conversation across every computer.** Track threads, decisions, live context/tool telemetry, and `Cmd/Ctrl+K` hybrid FTS5 search from one browser tab — even when your laptop is asleep. Pending code tasks wait for an online connector or fail over via profile rules.
- **Your code and credentials stay local.** Connectors run your existing local coding agents inside per-repo isolation (`worktree` or `in-place`, `parallel` or `serial`). Steward never stores local-agent keys or copies your full session logs.
- **Resilient under real-world failures.** Rate-limit windows park sessions in `idle` under a per-`(machine, provider/agent)` cooldown table and auto-resume with zero LLM calls when the window resets. Clean runs that miss `report` execute at most one read-only salvage pass.
- **Explicit human boundaries.** Starting or cancelling a PR watch, running a zero-checkout blind PR review, writing a distilled `SKILL.md`, or removing an unmerged worktree requires clicking a dedicated confirmation card — chat text alone cannot authorize side effects.

### Supported local agents & hosts

| Layer | Supported options | Notes |
| --- | --- | --- |
| **Local coding agents** | **pi**, **Claude Code**, **Codex CLI**, ACP v1 (**OpenCode**, **Agentica**), allowlisted **`dsh`** / **`zcode`** / **`command`** | Each agent keeps its own local config & auth; explicit model picker currently enabled for `pi` |
| **Connector machines** | **macOS**, **Linux**, **Windows** (Node.js 22.18+) | Pure outbound WebSocket (`@isaac2ingrid/otto`); installs launchd / systemd user / Windows logon service |
| **Steward host** | **Linux VPS** (Node.js 24 + SQLite) or **[Cloudflare Workers](docs/design/node-host.md)** (SQLite Durable Object) | Same steward logic on both runtimes; single SQLite database |

## Architecture

<p align="center">
  <img src="./assets/readme/en/architecture.svg" width="100%" alt="Otto three-tier architecture: Browser workspace and alert channels connect over HTTPS/WebSocket to the self-hosted Steward on a VPS or Cloudflare Workers, while local Connectors establish outbound-only WebSockets so code and keys remain local.">
</p>

- **A SQLite ledger carries continuity, not an endless prompt.** Threads, worker reports, cloud blueprints/patches, and provenance-tracked notes live in structured tables. Each turn receives a fresh, bounded situation brief instead of relying on chat compaction for project memory.
- **Deterministic code handles certainties; the model handles judgment.** Deadlines, PR polling, quota-cooldown timers, routine completion notices, and SHA-256-approved local zero-token probes (`~/.otto/probes/`) run without waking the LLM. If the model is unavailable or over budget, deterministic fallbacks still surface pending decisions.
- **Durable, serial, stoppable turns.** Owner turns persist before running, execute serially, and can be cancelled without interrupting already-dispatched workers ([ADR-0017](docs/adr/0017-turns-are-serial-and-cancellable.md)). Connectors dial out over HTTPS/WSS, so your computers need zero inbound ports.

## Multi-agent orchestration & quality gates

<p align="center">
  <img src="./assets/readme/en/orchestration.svg" width="100%" alt="Five-stage multi-agent pipeline: read-only Architect writes a cloud blueprint, parallel Builders edit disjoint scopes across machines, fail-closed Local Gate runs checks, cross-engine Blind Verifier reviews while holding builders warm for in-place repair, and Pre-Merge runs a detached 3-way integration trial.">
</p>

- **Role profiles & automatic failover.** Define `architect`, `builder`, `verifier`, `advisor`, and `general` profiles with routing `notes`, reasoning effort tiers (`low`–`xhigh`), and `fallbackProfiles` failover chains. Non-builder roles are hard-locked to `readonly`.
- **Cloud blueprints & cross-machine patch relay.** Steward stores bounded blueprints (`<=64 KB`) and redacted unified patches (`<=256 KB`) in SQLite so cross-machine handoffs apply cleanly via `git apply --3way` without pushing unfinished work to GitHub.
- **Cross-family consults & two-tier gates.** Builders can request up to 2 bounded cross-family second opinions (`advisor_consult`), or Steward can run 2–3 blind read-only committees (`spawn_committee`). Gated runs first enforce shell-free scope and locally allowlisted verify commands on the connector (fail-closed until approved with `otto repo-config <path> --allow-verify "<prefix>"`), then hold the builder warm in `pending_review` for an author-blind cross-engine `verifier` and repair in place within `maxRepairRounds`.
- **Parallel plans & temporary pre-merge trials.** `dispatch_plan` supports `split` (rejecting overlapping `inScope` globs upfront), `pipeline` (architect blueprint -> parallel builders), and `race` (competing candidates with a winner card). Finished parallel legs are verified with `git apply --3way --index` in a temporary hooks-disabled detached-HEAD worktree before creating a clean `otto/*` branch. See [multi-agent orchestration & quality gates](docs/plan/multi-agent-orchestration-and-gates.md).

## Quick start

### Option A · Try locally in 2 commands

Evaluate the full Steward + Connector loop in an isolated `/tmp/otto-local-test` stack (`http://127.0.0.1:8787`) without touching any existing `~/.otto` setup:

```sh
corepack pnpm install --frozen-lockfile
pnpm local:up
```

`pnpm local:up` builds both packages, initializes local `.dev.vars`, auto-pairs a local test connector, and prints a one-click sign-in URL.

### Option B · Deploy Steward to your cloud server (24/7)

Prerequisites: a Linux VPS with **Node.js 24**, systemd, persistent storage, and an HTTPS reverse proxy with WebSocket forwarding (build on any machine with enough RAM using the pnpm version pinned in [`package.json`](package.json)):

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @isaac2ingrid/steward build:node
mkdir -p apps/steward/dist/ui
cp -R apps/steward/ui/. apps/steward/dist/ui/
```

Follow the [cloud-server runbook](docs/self-hosted.md) to deploy `apps/steward/dist/node/steward-node.mjs`, `dist/ui/`, and the `ws` runtime dependency. Set a unique `LOGIN_PASSWORD` (15+ chars), `OTTO_PUBLIC_ORIGIN=https://<your-address>`, `OTTO_CONFIG_DIR`, and `OTTO_DB_PATH` in your protected `.dev.vars`. Sign in at your HTTPS URL and enter Steward's model API key in **Settings**.

> **Done when:** your workspace opens over HTTPS and Otto answers a message (you can chat before pairing any machine).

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
- `otto connect` installs and starts a background service (launchd on macOS, systemd user service on Linux, per-user logon entry + `otto daemon --supervise` on Windows). If a session lacks service-manager access, `connect` reports it *before* redeeming the code; use `--foreground` or run `otto install` later without a new code.
- In **Machines**, add only the local directories you want Otto to access. Useful CLI helpers: `otto doctor`, `otto probe`, `otto notify on`, `otto upgrade`, and `otto logs -n 50`. See the [connector runbook](docs/agent-connect.md) for proxies and source installs.

> **Done when:** your machine and chosen directories appear online and a small read-only task returns a result.

## Everyday workflows

Try asking Otto in the workspace:

- **Isolated local task:**
  > “Review the login flow in `my-app` on my Mac using `pi` and tell me what you find.”
- **Cross-machine gated pipeline:**
  > “Draft a read-only blueprint for the export API first, then split backend and UI across my two online machines with blind verification.”
- **Read-only PR follow-up & zero-checkout blind review:**
  > “Follow `https://github.com/owner/repo/pull/42` in this Thread — commit statuses only, every 15 minutes for 1 hour. Show a confirmation card first; do not start a worker.”
- **Bounded web search (when `TAVILY_API_KEY` or `BRAVE_SEARCH_API_KEY` is configured):**
  > “Search for the latest Node.js security announcements and include source URLs and retrieval time.”

## Safety boundaries & controls

| Area | Guarantee & limit |
| --- | --- |
| **Confirmation cards** | PR watch create/cancel ([ADR-0019](docs/adr/0019-pr-watch-owner-confirmation.md)), zero-checkout blind PR review, cross-machine probes, unmerged worktree removal, and `SKILL.md` writes require clicking a dedicated button (10-minute expiry). |
| **Stop & loop guards** | Stopping a reply, stopping/interrupting a worker (5-state stop diagnostics), and cancelling a PR watch are three separate actions. Autonomous event/follow-up chains trip a circuit breaker after **8 hops** (`autoHops`). |
| **Zero-checkout PR blind review** | Extracts `git_pr_diff` directly from git objects (`core.hooksPath=/dev/null`, octopus merges refused, local dirty worktrees untouched) and runs an author-isolated cross-engine read-only review. PR watches never edit code, re-run CI, or merge PRs; `statuses-only` explicitly discloses missing Checks/Actions coverage. |
| **Bounded web search (optional)** | Off until `TAVILY_API_KEY` (takes precedence, basic search, <=5 snippets, no raw page fetch) or `BRAVE_SEARCH_API_KEY` is set. Max 1 owner-turn query; search and action tools cannot run in the same turn. Set billing caps in your provider dashboard ([search setup](docs/self-hosted.md#optional-web-search)). |
| **Alerts & webhooks (optional)** | **Web Push** (generic prompts only, quiet hours 22:00–08:00), **OS desktop alerts** (`otto notify on`, zero deps, skips headless SSH), and **SSRF-guarded outbound webhooks** (Feishu Schema 2.0 cards, DingTalk, WeCom, Slack, Generic HMAC-SHA256) that strip one-time `/link/wl1.*` tokens and seal secrets at rest. |
| **7-tab Control Plane** | Memory (provenance + confirm/supersede/archive), Role Profiles, Schedules & Zero-Token Probes, Dual-Ledger Budget & Telemetry, Repo Skills (evidence-gated distillation), Read-Only Worktree Audit, and Ops (SQLite/FTS health, retention dry-run/prune preserving history by default, `autoHops` reset). |

## Operations & design notes

<details>
<summary><strong>Local development stack, connector refresh &amp; VPS rollout commands</strong></summary>

Manage the isolated local dev stack (`/tmp/otto-local-test`):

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

Back up live SQLite databases with SQLite's online `.backup` (not plain file copies while WAL is active), and add encrypted offsite backups plus restore checks once your history matters ([backups](docs/self-hosted.md#backups)).

</details>

<details>
<summary><strong>Design trade-offs &amp; comparisons (Super Agent / agent-autoloop)</strong></summary>

Rather than copying external orchestrators wholesale, Otto adopts specific mechanisms while keeping ledger state and approval boundaries explicit ([Super Agent follow-ups](docs/plan/self-hosted.md#p4--product-follow-ups-from-the-super-agent-comparison) · [agent-autoloop adoptions](docs/plan/agent-autoloop-adoptions.md)):

- **Watchdog re-planning (`WATCHDOG_LLM`):** off by default; optional model pass can re-plan a stalled worker without delaying deterministic stall verdicts.
- **Live Thread streaming:** workspace subscribes to Thread events over WebSocket with a timeline cursor rather than relying solely on polling.
- **No speculative parallel turns:** serial, durable, cancellable turns prevent dropped context or duplicate dispatches.
- **Zero-token local probes:** scheduled scripts under `~/.otto/probes/` (SHA-256 approved locally) only wake the LLM when triggered.

</details>

## Documentation

| Guide | What it covers |
| --- | --- |
| [Project showcase site](https://isaac-ingrid.github.io/otto/) | Interactive 6-workflow walkthrough, architecture overview, and quickstart commands |
| [Cloud-server runbook](docs/self-hosted.md) | systemd service, HTTPS/WS reverse proxy, TLS, optional search/Push, upgrades, and backups |
| [Connector runbook](docs/agent-connect.md) | Pairing, directories, repo write policies, local probes, desktop notifications, proxies, and diagnostics |
| [Usage & API](docs/usage.md) | Owner API, profiles/artifacts endpoints, inbound/outbound webhooks, local agent models, and session viewing |
| [PR follow-up](docs/pr-watches.md) | Confirmation cards, CI/review/conflict triage, stuck alerts, zero-checkout blind review, and evidence scopes |
| [Multi-agent orchestration & gates](docs/plan/multi-agent-orchestration-and-gates.md) | Role profiles, cloud blueprints/patches, advisor/committee consults, two-tier gates, warm repair, and pre-merge trials |
| [Supervised improvement](docs/design/otto-improvement.md) | Retained experiments, evaluation gates, and human acceptance (not autonomous production self-modification) |
| Contributor references | [Architecture](docs/design/steward.md) · [Node & Workers host](docs/design/node-host.md) · [Product spec](docs/spec.md) · [Routing eval](docs/routing-eval.md) · [Memory eval](docs/memory-eval.md) |

## License

Otto is released under the [MIT License](LICENSE).
