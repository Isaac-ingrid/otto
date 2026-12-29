<p align="right">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="https://isaac-ingrid.github.io/otto/">Live Showcase</a> · <a href="#documentation">Docs</a>
</p>

# Otto

<p align="center">
  <img src="./assets/readme/en/hero.svg" width="100%" alt="Otto · Personal Engineering Steward · Build more. Keep control.">
</p>

**Build more. Keep control.**

Otto is a self-hosted **Personal Engineering Steward** for one owner. Your coding agent works in a local checkout. Otto keeps the goal, decisions, evidence and next step together in a **Thread**, even when you change agents or take over the keyboard.

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#everyday-workflows">Workflows</a> ·
  <a href="#projects-resident-roles--managed-skills">Projects &amp; roles</a> ·
  <a href="#bounded-fan-out-orchestration--quality-gates">Quality gates</a> ·
  <a href="#local-multi-account-slots">Account slots</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#safety-boundaries--control-plane">Safety</a> ·
  <a href="#documentation">Docs</a>
</p>

## Quick start

### Local-First

Use **Node 24** on macOS, Linux or Windows (x64 or arm64). Choose a CLI release that ships the **matching Steward archive**. The CLI checks the archive against its embedded manifest before starting.

```sh
npx @isaac2ingrid/otto local
```

1. Keep the terminal open. Visit the printed loopback URL and sign in with `LOGIN_PASSWORD` from `~/.otto-local/login.json`. Keep the file private.
2. Add one directory under **Machines**. In **Read-only checks & diagnostics**, choose the repository, a signed-in agent that supports read-only work, an account and a check.
3. Run the check. **No Steward API key is required** for this structured task. Your local agent may still bill you through its subscription or API. Add a Steward model key for conversational planning and automatic routing.

> **Done when** the Thread shows the agent’s report, Git evidence and anything still unverified. The foreground service stops when the terminal exits. Background checks and remote monitoring pause while the computer sleeps.

Preview the redacted diagnostic bundle in Workspace. With the CLI installed, `otto doctor --bundle` previews JSON and `otto doctor --bundle report.json` also saves a new file. Set `OTTO_HOME` to the absolute path of `~/.otto-local/connector` to inspect the local queue instead of the regular Connector. Neither preview uploads data.

For phone access or a move to your own Node host, follow the [Local-First guide](docs/design/local-first.md). Stop both services before the `otto local migrate` steps. A migration snapshot contains private messages and reports. Never share it as diagnostics.

### Dev stack

From a checkout, use the [pinned pnpm version](package.json) to start an isolated test Steward and Connector. Open the printed sign-in link and check **Machines**. Stop them with `pnpm local:down`.

```sh
corepack pnpm install --frozen-lockfile
pnpm local:up
```

### 24/7 cloud · self-hosted

An always-on host keeps the ledger and server-side watches available while your laptop sleeps. Local work still needs an online Connector.

- **Linux VPS** — Follow the [Node 24 and systemd runbook](docs/self-hosted.md) for persistent SQLite storage and an HTTPS proxy with WebSocket forwarding.

- **Docker Compose** — From the repository root, set `OTTO_VERSION` to a published image tag, `OTTO_PUBLIC_ORIGIN` to your HTTPS origin and `LOGIN_PASSWORD` to a unique password of at least 15 characters. [Compose](deploy/docker-compose.yml) binds `127.0.0.1:8787` behind your proxy and persists `/data`.

```sh
docker compose -f deploy/docker-compose.yml up -d
```

- **[Cloudflare Workers](docs/deploy.md)** — Deploy to your own account with a [SQLite-backed Durable Object](docs/design/node-host.md).

Managed Otto Cloud and an E2EE Relay are [future plans](docs/plan/external-launch-roadmap.md).

### Connect computers

Local mode pairs its own Connector under `~/.otto-local`. Keep it and the regular `~/.otto` service from writing to the same directory. To add a computer to a hosted Steward, install Node.js 22.18+ and sign in to your local coding agent. In **Machines → Add a machine → Create pairing command**, generate a single-use code. Replace the placeholders below with the generated values.

```sh
npm install --global @isaac2ingrid/otto
otto connect <url> <code>
otto doctor
```

`otto connect` installs a user service. Append `--foreground` to keep it in the terminal. In **Machines**, add only the intended directories — on Windows, select **Computer** in the directory picker to browse local drives (e.g. `C:\`, `D:\`). **Done when** the machine is online and a read-only check returns a report.

## When to use Otto

Use Otto when work outlasts a session. A Thread has its own conversation, and `/btw` lets you ask a side question. Keep tightly coupled edits and tests in one local agent. Use separate Threads for work that can proceed independently.

Supported agents include **pi**, **Claude Code**, **Codex CLI**, **OpenCode** and **Agentica** (ACP v1), plus locally allowlisted `dsh`, `zcode` and `command` adapters.

## Everyday workflows

### Activity and diff review

<p align="center">
  <img src="./assets/readme/en/workspace-proof.svg" width="100%" alt="Activity with a blocking approval, a Split diff and a comment attached to a specific revision.">
</p>

**Activity** derives its queue from the ledger ([ADR-0034](docs/adr/0034-workspace-ui-redesign-and-visual-system.md)). Blocking approvals stay visible in a fixed-height Decision Zone and cannot be collapsed. When Steward posts a follow-up question for an open worker failure, the earlier failure alert steps down as superseded and Activity deduplicates it into one decision. On mobile, the list keeps its order for the visit. New blockers appear separately so a button stays under your thumb. Selected low-risk actions offer **Undo** before submission; consequential actions confirm through in-app modals rather than browser-native alerts.

Open **Review changes** in the 3-pane Review Studio (**Unified** or **Split** view). Select a line in a complete, versioned diff. Steward and Connector check the revision before sending a repair to the original agent. If the patch changed, the draft stays for rechecking. A comment grants no new write access.

The right inspector keeps long **Thread overview** fields and **Recent activity** folded to 2-line previews with on-demand expansion (`Cmd/Ctrl+K` reveals and highlights collapsed hits). Cloud reports separate **Blueprint** and **Research report** outputs, keep the latest card prominent, and fold earlier revisions under **Previous reports** while preserving independent preview, copy, and `/s/` share links. Inspect screenshots and HTML reports in a sandbox; decisions still go through the original card. Share eligible evidence through scanned, redacted, read-only links that expire and can be revoked. Anyone holding a live link can read it.

### Ask someone to mark up evidence

Draw black rectangles over sensitive areas and check the preview before sharing. The frozen copy permanently replaces those pixels. The private original and earlier shares stay unchanged. Ordinary `/s/` links remain read-only. Create a separate, revocable `/f/:token` review link for comments. Feedback starts in a private inbox with unverified names. Only you can publish comments or confirm a repair draft from accepted feedback. Writing still requires authorization.

Pause a private clip in Workspace, mark the problem and jump back to that timestamp. WebM and MP4 clips are limited to 15 seconds and 8 MiB each. Node uses a private directory. Workers can use a private R2 bucket. If upload is unavailable, the report keeps any supplied timestamped keyframes. Neither public link includes video.

### Owner Takeover and external delegation

1. In Workspace, choose **Take over** once the write task has settled. This requires a managed Git worktree with a remote. Wait for **Owner in control**. Steward freezes automated work on the Thread and Connector protects the directory. Open the copied path in your local IDE or CLI.
2. Commit, push and stop editing. Choose **Return for review**. Connector verifies the original branch, clean worktree and live remote SHA. Review is pinned to that commit. A mismatch keeps protection in place.
3. To bring work in from another tool, type `/to-otto` in Workspace. Text after the command is untrusted reference material. Write your own instruction separately, preview the target and confirm.

**Optional external integrations** (under **Settings → Security & API**) let third-party scripts, CI tools, or Slack submit suggestions and query status through scoped `eb1.*` credentials without inheriting owner authority (`ownerAuthorized = 1`). Any request that needs write approval must come back to Workspace.

### Durable constraints and phase rollover

An owner-confirmed goal, boundary or acceptance criterion lives outside the session in `sh_thread_constraint`. Use **Replace** to release the old rule while keeping its history. **Forget text** removes its body and invalidates stale continuation data. An external agent already running may still hold the text.

At a milestone, a continuation brief carries forward findings and open questions. Idle maintenance has two phases. Prepare a versioned brief without switching sessions, then recheck it when work resumes. Choose `on_demand`, `idle_prepare` (default, no model call) or `idle_smart` (experimental, may cost extra).

A cross-engine handoff can continue in the same worktree on the same online computer. Otto retires the old writer before the next takes over and tracks prior authors for blind review.

### Intent Watches and bounded consultation

Under **Automations → Look around**, choose one of four plain-language watches. Watch a GitHub PR, flag a stalled Thread, run an approved repository probe or summarize project progress. Review the scope and schedule before confirming.

The L0 preflight checks events, changes and time thresholds (Event + Delta + Time) without spending model tokens. Missing evidence stays unknown. The restricted **Inspection Turn** can suggest a next step but cannot dispatch workers, rerun CI or merge. The owner sees duplicate findings across roles once. Role memory stays separate.

Otto looks for an existing artifact before asking another role. **Consult** requests advice. **Review** checks a specific revision, with an isolated path for blind review. All requests share five root limits covering depth, concurrency, total requests, review rounds, and cost with expiry. **Status never wakes** another agent.

## Projects, Resident Roles & Managed Skills

A Project groups Threads across repositories. The dependency graph (DAG) can unlock a follow-up when a prerequisite lands. A write still needs confirmation of the target repository. Resident Roles keep separate context and use versioned managed skills. Signed inbound adapters include GitHub, GitLab, Linear and generic sources. Declarative recipes reuse the same approval gates.

**Living Playbook** turns feedback in conversation into a proposed rule diff. Compare-and-swap (CAS) checks the base revision on adoption and Undo, so an old card cannot overwrite newer edits. Export a Role Bundle or preview one before importing it.

## Bounded fan-out, orchestration & quality gates

<p align="center">
  <img src="./assets/readme/en/orchestration.svg" width="100%" alt="Verified Team Council compares independent evidence before an approved plan proceeds through local checks, blind review and a merge trial.">
</p>

**Verified Team Council** checks observed `modelFamily` diversity and compares each read-only seat’s actual baseline with the evidence manifest. Two accounts running the same model count as one family. Each seat independently records assumptions and disconfirming evidence. The **Council Matrix** keeps minority warnings visible. A council opinion cannot pass a quality gate.

For an approved `split`, `pipeline` or `race` plan, builders work within assigned scopes. Local gates check scope and allowlisted commands. An independent verifier can send findings back for repair. A detached worktree lets Otto test integration before a merge.

## Local multi-account slots

Keep separate Codex CLI or Claude Code logins on one computer. A quota limit can cool down one slot while another remains available. Pin a profile to a slot or let Otto select an eligible one.

```sh
otto account add codex work
otto account login codex work
otto account list
```

### Model limits and machine pressure

Steward backup is off by default. Approve one verified model and set a daily budget. On eligible rate limits or outages, it can answer once in text if the turn used no tools or completed only allowlisted reads successfully. Switching providers requires separate consent. Worker quota handoff is independent: Connectors with in-place handoff can step down within the same engine using the profile’s `fallbackModels`, and Codex Connectors discover available models locally from `<CODEX_HOME>/models_cache.json` and `config.toml` (zero network, zero tokens, never reading `auth.json`) while pre-approving Otto’s read-only `report`/`propose` MCP tools.

Open Machines to request CPU, memory, disk and Worker process tree usage. Detailed snapshots stay in memory. New automatic dispatches prefer eligible machines under less pressure. Explicit placement and worktree continuity take priority.

## Architecture

<p align="center">
  <img src="./assets/readme/en/architecture.svg" width="100%" alt="Local or always-on Steward, its SQLite ledger, the Workspace and outbound connections from local agents.">
</p>

One SQLite ledger holds Threads, decisions, reports and wake schedules. Leases let scheduled work recover after interruption. Quiet hours defer eligible notifications while blocking decisions stay visible in Activity.

Connectors initiate outbound WSS to a remote Steward. No inbound port is needed on the coding computer. Local mode uses loopback. Repositories and agent credentials stay on the computer. Reports, requested diffs and evidence can contain code and travel to Steward. Review artifacts before sharing.

## Safety boundaries & Control Plane

**Activity** is a Workspace view. Mobile navigation has **Chat**, **Activity**, **Threads** and **Machines**. Find external integrations in **Settings → Security & API → External bots and Slack**.

The **10 Control Plane tabs** are Memory, Roles, Projects, Profiles, Recipes, Automations, Budget & Telemetry, Skills, Worktrees & Policy, and System & Ops.

- **Trusted automation** — Give each Owner API client the smallest necessary scope. Read `/api/v1/events` by cursor or resumable, bounded SSE. Keep owner tokens away from third-party integrations.

- **PR checks** — Watching a PR never merges it. A confirmed blind review can read Git objects without checking out the PR over local work.

## Operations & design notes

Enable local desktop alerts with `otto notify on`. For maintenance, `otto upgrade --drain --timeout 15m` stops new work and waits for active work to finish. If the wait expires, the upgrade stops by default.

On a configured VPS deployment, use `pnpm deploy:vps` only with owner authorization. The read-only `pnpm verify:prod` checks Connector state, bundle alignment, remote health, auth boundaries and the [SQLite schema manifest](apps/steward/src/prod-verify-manifest.ts) for **050–093**, through `093_bounded_media_annotations`.

From the repository root, run `pnpm lint` to block Oxlint warnings, `pnpm lint:dom` to scan the Workspace and Site ASTs for unsafe DOM operations, and `pnpm lint:hygiene` to check links, migrations and package boundaries.

## Documentation

| Topic | References |
| --- | --- |
| Product | [Product charter](docs/product-charter.md) · [Launch roadmap](docs/plan/external-launch-roadmap.md) |
| Setup & operations | [Local-First guide](docs/design/local-first.md) · [VPS runbook](docs/self-hosted.md) · [Connector runbook](docs/agent-connect.md) · [Host architecture](docs/design/node-host.md) · [Workers deployment](docs/deploy.md) |
| Usage | [Workspace & API](docs/usage.md) · [PR follow-up](docs/pr-watches.md) |
| Accepted · foundations | [ADR-0001 Foundation](docs/adr/0001-otto-foundation-baseline.md) · [ADR-0009 Threads](docs/adr/0009-conversable-thread-subtopics.md) · [ADR-0010 Roles](docs/adr/0010-resident-roles.md) · [ADR-0011 Project DAG](docs/adr/0011-projects-and-thread-dependencies.md) · [ADR-0012 Managed skills](docs/adr/0012-managed-role-skills.md) · [ADR-0013 Fan-out](docs/adr/0013-bounded-role-fanout.md) · [ADR-0014 Slots](docs/adr/0014-local-agent-account-slots.md) · [ADR-0015 Quiet hours](docs/adr/0015-always-on-governance-and-quiet-routing.md) |
| Handoff & access | [ADR-0016 Handoff](docs/adr/0016-cross-engine-in-place-handoff.md) · [ADR-0018 API](docs/adr/0018-scoped-owner-api-and-event-stream.md) · [ADR-0020 Recipes](docs/adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md) |
| Evidence & operations | [ADR-0017 Evidence](docs/adr/0017-sandboxed-html-artifacts-and-visual-evidence.md) · [ADR-0019 Sharing](docs/adr/0019-redacted-artifact-share-links.md) · [ADR-0021 Upgrades](docs/adr/0021-connector-graceful-drain-upgrade.md) |
| Accepted · owner workflows | [ADR-0022 Takeover](docs/adr/0022-owner-takeover.md) · [ADR-0023 Local-First](docs/adr/0023-local-first-onboarding-and-model-optional.md) · [ADR-0024 Activity](docs/adr/0024-activity-surface-diff-review-and-decision-economy.md) · [ADR-0025 Constraints](docs/adr/0025-durable-thread-constraints-and-idle-context.md) |
| Accepted · collaboration | [ADR-0026 Council](docs/adr/0026-verified-team-council-and-living-playbook.md) · [ADR-0027 Watches](docs/adr/0027-intent-watches-and-look-around-inspection.md) · [ADR-0028 Consultation](docs/adr/0028-bounded-inter-agent-consultation-and-cross-role-review.md) · [ADR-0029 Delegation](docs/adr/0029-external-delegation-scoped-bots-and-slack-loop.md) |
| Recovery & evidence | [ADR-0030 Recovery](docs/adr/0030-steward-model-resilience-and-safe-recovery.md) · [ADR-0031 Resources](docs/adr/0031-machine-resource-snapshots-and-pressure-dispatch.md) · [ADR-0032 Feedback](docs/adr/0032-moderated-external-artifact-feedback.md) · [ADR-0033 Timeline](docs/adr/0033-bounded-media-storage-and-temporal-annotations.md) · [ADR-0034 Workspace UI](docs/adr/0034-workspace-ui-redesign-and-visual-system.md) |
| Contributors | [Architecture](docs/design/steward.md) · [Spec](docs/spec.md) · [Quality gates](docs/plan/archive/multi-agent-orchestration-and-gates.md) · [Supervised improvement](docs/design/otto-improvement.md) · [Routing eval](docs/routing-eval.md) · [Memory eval](docs/memory-eval.md) |

## License

Otto is released under the [MIT License](LICENSE).
