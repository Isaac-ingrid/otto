<p align="right">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="https://isaac-ingrid.github.io/otto/">Live Showcase</a> · <a href="#documentation">Docs</a>
</p>

# Otto

<p align="center">
  <img src="./assets/readme/en/hero.svg" width="100%" alt="Otto — One web workspace for the coding agents running on all your computers, coordinated by a self-hosted Steward over outbound-only WebSockets.">
</p>

**Build more. Keep control.**

**Otto is a self-hosted Personal Engineering Steward** — not an IDE and not an ADE competing for your terminal, but the durable coordination layer above the local coding agents you already use (`pi`, Claude Code, Codex CLI, OpenCode, and more). Let each strong local harness finish tightly coupled coding loops while Otto tracks every unfinished Thread across days and machines, guards your confirmed constraints, verifies outcomes through local gates and cross-engine blind review, and wakes you only when your judgment is needed. Full repositories, local credentials, and raw sessions stay on local disk. No inbound ports are required. Only when you enable cross-machine patch relay or cloud blueprints does your self-hosted Steward receive bounded, redacted patches or blueprints.

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#when-to-use-otto">Fit &amp; Stack</a> ·
  <a href="#local-multi-account-slots">Account Slots</a> ·
  <a href="#projects-resident-roles--managed-skills">Projects &amp; Roles</a> ·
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

### Persistent local workspace

With Node 24 and a release that ships the [matching Steward archive](docs/design/local-first.md), run `npx @isaac2ingrid/otto local`. Use the printed loopback address and the password in the private login file. Add one directory under Machines, select a read-only agent and inspect the latest change. No Steward key is needed. Local agent charges may apply. Background checks and remote monitoring pause while the computer sleeps.

### Option A · Try locally in 2 commands

Run the full Steward + Connector loop inside an isolated `/tmp/otto-local-test` stack (`http://127.0.0.1:8787`, Node.js 22.18+) without touching any existing `~/.otto` setup:

```sh
corepack pnpm install --frozen-lockfile
pnpm local:up
```

`pnpm local:up` builds the workspace packages, creates local `.dev.vars`, pairs a local test connector, and prints a sign-in URL.

> **Done when:** the printed `http://127.0.0.1:8787` URL opens the workspace with your local test connector online under **Machines**.

### Option B · Deploy Steward to your cloud server (24/7)

Prerequisites: a Linux VPS with **Node.js 24**, systemd, persistent storage, and an HTTPS reverse proxy with WebSocket forwarding (build on any machine using the pnpm version pinned in [`package.json`](package.json)):

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @isaac2ingrid/steward build:node
mkdir -p apps/steward/dist/ui
cp -R apps/steward/ui/. apps/steward/dist/ui/
```

Follow the [cloud-server runbook](docs/self-hosted.md) to deploy `apps/steward/dist/node/steward-node.mjs`, `dist/ui/`, and the `ws` dependency. Set a 15+ character `LOGIN_PASSWORD`, `OTTO_PUBLIC_ORIGIN=https://<your-address>`, `OTTO_CONFIG_DIR`, and `OTTO_DB_PATH` in `.dev.vars`, then configure Steward's model API key under **Settings**.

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
- `otto connect` registers a background user service (`launchd` on macOS, `systemd --user` on Linux, logon entry + `otto daemon --supervise` on Windows). If service-manager access is unavailable, `connect` reports it *before* spending the code so you can run `--foreground` or `otto install` later.
- Add only the directories you want Otto to access under **Machines**. Common CLI helpers: `otto account`, `otto doctor`, `otto probe`, `otto notify on`, `otto upgrade`, and `otto logs -n 50` ([connector runbook](docs/agent-connect.md)).

> **Done when:** your machine and selected directories appear online and a small read-only task returns a result.

## When to use Otto

- **Use Otto when:** you already use coding agents for real engineering and want one persistent Personal Engineering Steward above your local tools — keeping multi-day Threads, confirmed constraints, cross-repo dependencies, local multi-account slots, and independent verification intact across one computer or many. Full repositories, local credentials, and raw sessions stay on local disk. No inbound ports are required. Only when you enable cross-machine patch relay or cloud blueprints does your self-hosted Steward receive bounded, redacted patches or blueprints.
- **Look elsewhere when:** you want an editor/terminal ADE cockpit, a free-form multi-bot chatroom, a multi-tenant team SaaS (each Otto deployment serves a single owner), a cloud-hosted IDE sandbox (agents run strictly on your own hardware), or an unattended auto-merge bot (dependency-unlocked writes, parallel build plans, starting or cancelling PR watches, and zero-checkout PR blind reviews require confirmation cards. PR watches never merge PRs).

### Supported local agents & hosts

| Layer | Supported options | Notes |
| --- | --- | --- |
| **Local coding agents** | **pi**, **Claude Code**, **Codex CLI**, ACP v1 (**OpenCode**, **Agentica**), allowlisted **`dsh`** / **`zcode`** / **`command`** | Named multi-account slots supported on **Codex CLI** and **Claude Code**; explicit model picker currently targets `pi` |
| **Connector machines** | **macOS**, **Linux**, **Windows** (Node.js 22.18+) | Outbound-only WebSocket (`@isaac2ingrid/otto`) with native user service management |
| **Steward host** | **Linux VPS** (Node.js 24 + SQLite) or **[Cloudflare Workers](docs/design/node-host.md)** (SQLite Durable Object) | Identical Steward logic across both hosts backed by a single SQLite database |

## Local multi-account slots

Run multiple **Codex CLI** or **Claude Code** subscriptions on the same computer (for example, personal and work logins or multiple Plus/Team accounts) without juggling environment variables or freezing the whole agent when one rolling quota window fills up ([ADR-0028](docs/adr/0028-local-agent-account-slots.md)):

```sh
otto account add codex plus-b --priority 100
otto account login codex plus-b --device-auth
otto account list codex
```

> **Done when:** `codex:plus-b` reports `ready` in `otto account list codex` and appears under **Machines** in the web workspace.

- **Isolated local homes, mirrored user config.** Each named slot lives in its own `0o700` directory under `~/.otto/accounts/<agent>/<slot>/` (or an existing `--dir`), copying non-auth config (`config.toml` with file-backed Codex auth, `settings.json`, shared skills/hooks) while keeping credentials, duplicate-account fingerprints, and session transcripts strictly on local disk.
- **Browser onboarding without moving secrets.** From **Machines**, create, enable, disable, or remove slots and run Codex device-code sign-in (allowlisted OpenAI URL + one-time code, pushed live over WebSocket with zero HTTP polling). Claude Code slots guide local interactive sign-in.
- **Automatic parallel spread & slot-scoped cooldowns.** Unpinned profiles spread concurrent work across ready slots (including `default`), preferring idle slots first. When one subscription hits a rate limit, only that slot cools down while healthy slots on the same machine keep accepting new tasks.
- **Atomic cold handoff across slots.** A rate-limited worker parks safely in `idle` for zero-LLM auto-resume when its quota resets—or you can trigger a one-click cold handoff that hands its uncommitted Git worktree to an uncooled alternate slot on the same machine. Two slots of the same model family still never blind-verify each other.

## Projects, Resident Roles & Managed Skills

- **Conversable Thread sub-topics ([ADR-0023](docs/adr/0023-conversable-thread-subtopics.md)).** Every Thread can run its own focused Steward conversation alongside Home without blocking other scopes. Prefix a message with `/btw` to ask a read-only side question without changing Thread state or dispatching work.
- **Resident Roles & signed inbound triage ([ADR-0024](docs/adr/0024-resident-roles.md)).** Define standing responsibilities (`@slug` from Home or under **Roles**) with repo scopes, role-level memory notes, and read-only tool presets. Signed GitHub and GitLab webhooks route matching events into the Role's owner-reviewed suggestion queue without background write authority.
- **Managed Role Skills ([ADR-0026](docs/adr/0026-managed-role-skills.md)).** Maintain shared cross-repo Markdown checklists in SQLite with secret preflight and SHA-256 content hashes (up to 12 bound per Role, up to 3 injected per worker) without touching target Git repos. Skills stay isolated from blind verifiers, and edits record a diff in the timeline.
- **Cross-repo Projects & DAG dependency gates ([ADR-0025](docs/adr/0025-projects-and-thread-dependencies.md)).** Group multi-repo Threads under `#slug` with a shared project spec and 7-day spend roll-up. Blocking dependency edges (report done, PR merged, or manual) block write workers until satisfied and surface live GitHub Watch and webhook status per PR edge.
- **Target-bound confirmations.** When dependencies clear, Otto never guesses a repository or queues offline writes: confirmation cards lock onto the displayed target repository and fail closed if the pin changed before you approve.

## Bounded fan-out, orchestration & quality gates

<p align="center">
  <img src="./assets/readme/en/orchestration.svg" width="100%" alt="Five-stage bounded fan-out and quality-gate pipeline: heterogeneous read-only committee or Architect produces findings and blueprints, managed-skill parallel Builders edit disjoint scopes across machines, fail-closed Local Gate runs checks, cross-engine Blind Verifier reviews while holding builders warm for in-place repair, and Pre-Merge runs a detached 3-way integration trial.">
</p>

- **Read-only committees to approved build plans ([ADR-0027](docs/adr/0027-bounded-role-fanout.md)).** Launch 2–4 heterogeneous read-only reviewers with independent lenses, repos, and skills (automated Role runs require explicit opt-in and cap at 3). Merged findings appear in a Fan-out Command Card where one click drafts a write-blocked build plan for your review.
- **Sticky, version-checked squad approvals.** Every parallel build plan binds its target machines, skill versions, and file scopes into an approval card. If a skill changes or an approved machine goes offline before approval, the card shows exact diffs and requires a fresh two-step re-confirmation instead of dispatching stale instructions.
- **Role profiles, concurrency caps & quota-cooldown recovery.** Configure `architect`, `builder`, `verifier`, `advisor`, and `general` profiles with fallback chains, optional account-slot pinning, and per-Role active-worker caps. Rate-limit windows park workers in `idle` under per `(machine, provider / agent / account slot)` cooldowns and auto-resume at zero LLM cost when quota resets.
- **Cloud blueprints, 3-way patch relay & second opinions.** Bounded blueprints (`<= 64 KB`) and redacted unified patches (`<= 256 KB`) live in SQLite so cross-machine handoffs apply cleanly via `git apply --3way` without pushing unfinished branches. Builders can request up to 2 cross-family read-only second opinions without competing for committee slots.

| Mechanism | How Otto enforces it |
| --- | --- |
| **Tier 1 · Local Gate** | Connector checks file scope globs and runs locally allowlisted verify commands with `shell: false` (fail-closed until approved via `otto repo-config <path> --allow-verify "<prefix>"`). |
| **Tier 2 · Blind Verifier** | Holds the builder warm while an author-blind cross-engine verifier (isolated from Role skills and same-family slots) inspects the diff; findings wake the original worktree for in-place repair. |
| **Parallel Topologies** | Approved plans support `split` (rejects overlapping file scopes), `pipeline` (blueprint first, then parallel builders), and `race` (winner-pick card), verified via `git apply --3way --index` in a hooks-disabled detached worktree ([fan-out plan](docs/plan/bounded-role-fanout.md)). |

## Architecture

<p align="center">
  <img src="./assets/readme/en/architecture.svg" width="100%" alt="Otto three-tier architecture: Browser workspace and alert channels connect over HTTPS/WebSocket to the self-hosted Steward on a VPS or Cloudflare Workers, while local Connectors establish outbound-only WebSockets with local multi-account credential isolation so code and keys remain local.">
</p>

- **A SQLite ledger carries continuity, not an endless prompt.** Projects, Threads, Resident Roles, worker reports, blueprints/patches, and provenance-tagged notes live in structured SQLite + FTS5 tables. Each turn receives a bounded situation brief instead of relying on chat compaction for memory.
- **Deterministic code handles certainties; the model handles judgment.** Dependency unlock scans, PR polling, slot-cooldown timers, routine digests, and SHA-256-approved local probes (`~/.otto/probes/`) run at zero LLM tokens. If the model is unreachable or over budget, deterministic cards still surface pending decisions.
- **Durable, serial, stoppable turns.** Turns persist before running, execute serially per session scope, and can be stopped without aborting already-dispatched workers ([ADR-0017](docs/adr/0017-turns-are-serial-and-cancellable.md)). Connectors dial out over WSS, requiring zero inbound firewall ports on your computers.

## Everyday workflows

Try asking Otto in the workspace:

- **Multi-account quota failover & cold handoff:**
  > “Add `plus-b` under Codex on `linux-box` and sign in via device code. Keep `builder` on `auto` so parallel write legs spread across slots; if `plus-a` hits its 5-hour quota window mid-task, let me hand off the dirty worktree to `plus-b`.”
- **Cross-repo Project with PR dependency gate:**
  > “Create project `#auth-v2` across `api` and `web-app`. Start the JWT endpoint in `api` first, and block the `web-app` login UI Thread until `https://github.com/owner/api/pull/42` merges.”
- **Resident Role committee + managed skills → build plan:**
  > “`@pr-gatekeeper` run a 2-lens read-only committee on `api` (security lens with `sec-audit` + SQL migration lens), then draft a disjoint parallel build plan for my approval.”
- **Isolated worktree debugging:**
  > “Use `pi` on `mac-studio` to investigate the refresh state bug in `my-app` in an isolated worktree, and check with me before committing.”
- **Read-only PR follow-up & zero-checkout blind review:**
  > “Follow `https://github.com/owner/repo/pull/42` in this Thread, check CI and reviews every 15 minutes until merged, and send the confirmation card first.”

## Safety boundaries & Control Plane

| Area | Enforcement & limit |
| --- | --- |
| **Explicit confirmation cards** | Unlocked dependency writes, parallel squad launches, starting/cancelling PR watches ([ADR-0019](docs/adr/0019-pr-watch-owner-confirmation.md)), zero-checkout PR blind reviews, cross-machine read-only probes, cleaning dirty worktrees, and editing repo `SKILL.md` all require clicking an explicit confirmation button. |
| **Independent stops & circuit breaker** | Stopping a Steward turn, interrupting a worker (with 5-state diagnostics), cancelling a PR watch, and stopping a fan-out (one-click for read-only committees; confirmed with worktree preservation for write squads) act independently. Autonomous chains trip after **8 hops**. |
| **Local credentials & zero-checkout PR review** | Account tokens, duplicate fingerprints, and full transcripts never leave the Connector; PR blind reviews read bare Git objects with hooks disabled (rejecting octopus merges and never touching local dirty trees). PR watches never edit code, re-run CI, or merge PRs. |
| **Inbound & outbound webhooks** | GitHub and GitLab webhook secrets are encrypted at rest with rate-limited bad-signature defense and replay queues; SSRF-guarded outbound webhooks (Feishu, DingTalk, WeCom, Slack, generic HMAC) strip one-time login tokens automatically. |
| **Bounded web search (optional)** | Off by default; enabled via `TAVILY_API_KEY` (basic depth, `<= 5` snippets, no full-page scrape) or `BRAVE_SEARCH_API_KEY`. Capped at 1 query per owner turn and isolated from action tools ([search setup](docs/self-hosted.md#optional-web-search)). |
| **9-tab Control Plane** | **Memory**, **Roles** (fan-out caps & spend), **Projects** (DAG & PR observers), **Profiles** (including slot pinning), **Schedules** (routines & zero-token probes), **Budget & Telemetry** (dual-ledger spend), **Skills** (Managed Role Skills + repo `SKILL.md`), **Worktree Audit**, and **Ops** (reauth-gated FTS, retention & circuit-breaker maintenance). |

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

- **Watchdog re-planning (`WATCHDOG_LLM`):** off by default; an optional model pass can re-plan a stalled worker without delaying deterministic stall verdicts.
- **Live Thread streaming:** workspace subscribes to Thread events over WebSocket with a timeline cursor rather than polling alone.
- **No speculative parallel turns:** serial, durable, cancellable turns per session scope prevent dropped context or duplicate dispatches.
- **Zero-token local probes:** scheduled scripts under `~/.otto/probes/` (SHA-256 approved locally) only wake the LLM when triggered.

</details>

## Documentation

| Guide | What it covers |
| --- | --- |
| [Project showcase site](https://isaac-ingrid.github.io/otto/) | Interactive workflow walkthrough, architecture overview, and quickstart commands |
| [Product Charter](docs/product-charter.md) | Personal Engineering Steward category boundary vs. ADEs, 8 constitutional principles, and decision-leverage philosophy |
| [External Launch Roadmap](docs/plan/external-launch-roadmap.md) | Local-First onboarding path, unified Track 0–Wave 3 roadmap, and external release readiness gates |
| [Cloud-server runbook](docs/self-hosted.md) | systemd service, HTTPS/WS reverse proxy, TLS, optional search/Push, upgrades, and backups |
| [Connector runbook](docs/agent-connect.md) | Pairing, directories, multi-account CLI, repo write policies, probes, desktop notifications, and diagnostics |
| [Usage & Owner API](docs/usage.md) | Owner API, inbound/outbound webhooks, local agent models, passkey re-auth, and session streaming |
| [PR follow-up](docs/pr-watches.md) | Confirmation cards, CI/review/conflict triage, stuck alerts, zero-checkout blind review, and evidence scopes |
| [Account Slots, Projects, Roles, Skills & Fan-out ADRs](docs/adr/0028-local-agent-account-slots.md) | [Local Account Slots (ADR-0028)](docs/adr/0028-local-agent-account-slots.md) · [Account Slots plan](docs/plan/local-agent-account-slots.md) · [Bounded Fan-out (ADR-0027)](docs/adr/0027-bounded-role-fanout.md) · [Fan-out plan](docs/plan/bounded-role-fanout.md) · [Managed Role Skills (ADR-0026)](docs/adr/0026-managed-role-skills.md) · [Skills plan](docs/plan/managed-role-skills.md) · [Projects & DAG (ADR-0025)](docs/adr/0025-projects-and-thread-dependencies.md) · [Resident Roles (ADR-0024)](docs/adr/0024-resident-roles.md) · [Conversable Threads (ADR-0023)](docs/adr/0023-conversable-thread-subtopics.md) |
| [Multi-agent orchestration & gates](docs/plan/multi-agent-orchestration-and-gates.md) | Role profiles, cloud blueprints/patches, advisor/committee consults, two-tier gates, warm repair, and pre-merge trials |
| Contributor references | [Architecture](docs/design/steward.md) · [Node & Workers host](docs/design/node-host.md) · [Product spec](docs/spec.md) · [Supervised improvement](docs/design/otto-improvement.md) · [Routing eval](docs/routing-eval.md) · [Memory eval](docs/memory-eval.md) |

## License

Otto is released under the [MIT License](LICENSE).
