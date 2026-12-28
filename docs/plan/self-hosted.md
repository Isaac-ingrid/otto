# Self-hosted steward — next steps

Status: the steward runs on the Aliyun ECS under systemd, bound to `127.0.0.1:8787`,
with an IP HTTPS entry point. The domain entry point still awaits 备案; keep the IP HTTPS
address as a fallback. Machine layout and ops commands live in [`deploy/NOTES.md`](../../deploy/NOTES.md).

Historical P1/P2 test observations below used a loopback SSH tunnel. For current sign-in and
pairing, use the HTTPS entry point; do not use public HTTP.

The product was renamed from Sig to Otto in 2026-11 ([ADR-0001](../adr/0001-otto-foundation-baseline.md)):
identifiers, cookie, derivation strings and paths all changed in one break, so the deployment was
rebuilt at `/opt/otto` with a fresh database, and the connector re-paired. Pairing, password
login, worker dispatch and the workspace page were re-checked on the rebuilt box; the rest of the
P1 rows were verified before it, and the two test suites cover the renamed identifiers.

## P1 · Flows to exercise on the VPS

| Flow | Test method / earlier evidence | Pass condition |
| --- | --- | --- |
| Connector pairing | historical tunnel test; for current use, `otto connect https://<server-IP> <code>` | `otto status` shows paired; machine appears in **机器** |
| Worker dispatch | from the workspace, ask for a trivial repo task | run settles `done`, files land in the local repo, output returns to the chat |
| Workspace stream | open `/app` → workspace tab through the tunnel | live frames arrive and the socket survives idle ✅ |
| Budget guard | set `DAILY_BUDGET_USD` low, send messages until it trips | the cap gates *wakes*, not messages; ledger records the spend ✅ |
| Restart durability | `systemctl restart otto` mid-run | pending run resumes or is reported failed; no lost conversation ✅ |
| Model switching | switch model/thinking level in the composer | `model_changed` frame, next turn uses the new selection ✅ |
| Login | password login + `/api/login-link` link | session cookie issued; link works once, then expires ✅ |

Known divergence to watch: the Node host differs from workerd on one dispatch ordering test
(`docs/design/node-host.md`), so a dispatch that looks "out of order" in a card list is expected
to be cosmetic, not a bug.

## Findings

Real behaviour observed on the VPS that is not what a reader would assume:

1. ~~**Over budget swallows the result of dispatched work.**~~ **Fixed 2026-11-09** — a skipped
   wake whose deterministic half sent nothing (an `unreported` settle's open question, which has
   no deadline on purpose, §5.3) now forwards that question verbatim, through the same path the
   90-second timeout uses (`questions.forwardNow`), instead of letting the cap keep the owner's
   only notice. Failures that already pushed their evidence are still skipped as designed. See
   `docs/design/steward.md` §8 and `test/budget.test.ts`. The original observation follows.
   The cap is a cap on *wakes*, not on
   messages: `skipWake` (`apps/steward/src/steward.ts`) marks the worker's completion wake
   `skipped` and only counts it. Verified: with `DAILY_BUDGET_USD=0.05` and $0.10 spent, a
   read-only task was dispatched (`worker_event settled`, report produced), the wake row went
   `skipped`, `sh_usage_day.skippedWakes` became 1, and **no outbound message was ever queued** —
   the owner never sees the answer. `renderOverBudgetNote` claims "完成汇报、失败提醒、汇总卡片照常",
   which is true for deterministic cards but not for a worker that only reports. Either relay the
   report straight through the cap, or say so in the note.
2. ~~**`sweepWorkers` is armed without `{ idempotent: true }`.**~~ **Fixed 2026-11-09**, but not
   with `idempotent: true`: the SDK's dedupe matches on callback + payload and *ignores the
   delay*, so a leftover row armed with a longer interval would pin the chain to that slower
   cadence (and re-arming from inside the callback's own fire dedupes onto itself and kills the
   chain — `test/stall-reap.test.ts` catches both). Instead `onStart` → `resetWorkerSweepChain`
   cancels the predecessor isolate's `sweepWorkers` rows first, then arms exactly one chain; while
   that reset is in flight, `armWorkerSweeps` returns early so an interleaved cancel cannot eat
   the row it just created. The startup warning is gone (nothing is scheduled during the
   `starting` lifecycle), and no restart adds a second chain.
3. ~~**One outbound row took 61 s longer than its neighbour.**~~ **Explained 2026-11-09: not a
   bug.** It is the issue #11 quiet merge window. Re-read the two rows: both were
   `urgency = quiet` done-reports, `nextAttemptAt - createdAt = 60000` exactly, delivered 60.2 s
   and 60.7 s after creation — while every `push` row (owner replies, asks, failures) went out
   2–6 ms after creation. A quiet report waits out the 60-second merge window so several can
   fold into one message; the neighbour that "went out immediately" was a `push` row and never
   shared that window. The original observation follows. Row 8 was created 00:19:17 and sent
   00:20:18 (`attempts = 1`) while row 9, created 18 s later, went out immediately.

4. ~~**Every client's auth attempts shared one throttle bucket.**~~ **Fixed 2026-11-09** — on
   workerd the edge limiter keys on `CF-Connecting-IP`, which the platform fills in. nginx sets
   only `X-Forwarded-For`, so the Node host saw no address and every request bucketed as
   `unknown`: one stranger could spend the owner's five password attempts per minute. Fixed by
   synthesising the header in `node-host/server.ts` (`node-host/client-ip.ts`, unit-tested):
   an existing `CF-Connecting-IP` wins (so the workerd suite's fixed test IPs keep working when
   the same tests run on this host), `X-Forwarded-For` is only believed from a loopback peer —
   i.e. the nginx on this box — and otherwise the socket address is used. Verified on the VPS:
   five attempts from `203.0.113.5` then `429`, while `198.51.100.9` and the tunnel got their own
   `401`s and only the global 20/min bucket counted all of them.

5. ~~**A rotation window could be opened but never closed.**~~ **Fixed 2026-11-09.**
   `secretbox.ts` claims "callers re-seal under the primary key after a non-primary open (the
   steward does this lazily on read)", but the only `openSecret` caller, `sealedKeyFor`, returned
   the plaintext and never wrote it back — `setModelConfig` is the sole sealer, and it runs on an
   owner-side save, not on a rotation. So the window worked, and closing it silently emptied the
   model key: the selection survived as a keyless row (`apiKey: ""`) and runs would settle
   `no_model` until the key was typed in again. `sealedKeyFor` now re-seals onto the primary when a
   non-primary key opened the row, refreshing the legacy `sh_model` mirror in the same breath so
   nothing stays sealed under a dead key. `test/rotation.test.ts` covers converge-on-read and the
   read-never-happened case; the assertion that used to encode the loss is rewritten. Verified on
   the box: the read moved both rows to `v2.3eb860d0…`, a real turn answered through the gateway,
   and only then was `SERVER_KEY_PREVIOUS` dropped.
6. **`test/generated-auth.test.ts` can never pass on this config.** Not VPS-specific, but it shows
   up as 1 failed / 681 passed in the full suite: the file's header says it "runs in its own
   no-`SERVER_KEY` workerd", yet `vitest.config.ts` binds `SERVER_KEY` for every file there is, so
   its first assertion (`expect(env.SERVER_KEY).toBeUndefined()`) fails regardless of the change
   under test. Confirmed pre-existing by stashing the working tree. Either the config needs a
   second project with `SERVER_KEY` unset or the file needs a different way to reach generated-key
   mode.

## Log

- **2026-11-15 (owner acceptance: bounded search)** — Tavily basic search (`25d28e3`)
  is deployed on the Node host; the owner configured the key privately and supplied a real
  workspace response to the Node.js security-announcement query. The response included source
  URLs, retrieval time, and an explicit snippets-only/no-full-page-verification caveat.
  **Basic acceptance passed**, not factual verification of the cited announcements. An old
  2021 advisory appeared alongside recent results: freshness/relevance remains an observation
  item. Keep observing search quality, notification latency and health-check false positives;
  do not broaden extension authority yet. Brave remains optional, no fallback request is made,
  and provider billing/free-quota settings remain the owner's responsibility. No secrets are
  recorded here.

- **2026-11-10 (docs pass)** — **The docs caught up with the code, and the dead CSS is gone.**
  Everything since P1 had been recorded in this plan and in ADRs but not where a reader starts:

  - **[docs/self-hosted.md](../self-hosted.md) is new** — the box-agnostic runbook for running the
    same steward as one Node process (what to build and ship, the secrets file, the systemd unit,
    nginx and TLS with the two headers that are not optional, first sign-in and pairing, upgrades
    and rollback, backups, cost behaviour, hardening, and a troubleshooting table). `deploy/NOTES.md`
    stays this box's record and now points at it.
  - **README (both languages)** no longer claims Otto *lives in* a Cloudflare account: the two
    deployment shapes are named up front, the self-hosted path is an alternative under "Get
    started", and the workspace description says replies stream, a mid-answer message queues, and
    the working row can stop the answer.
  - **usage.md** gained three paragraphs' worth of behaviour that existed only in ADRs: serial turns
    and the stop control, live Thread following (§6.9), and the fact that the owner API has no stop
    route.
  - **Two real bugs the docs pass turned up.** `node-host/env.ts`'s `process.env` whitelist was
    missing `WATCHDOG_LLM`, so enabling the watchdog by exporting it (in the unit) was silently
    ignored — only `.dev.vars` worked. And `deploy/apply-env.sh`'s `WANTED` list would have dropped
    the box's hand-set `WATCHDOG_LLM=1` on the next rewrite of `/etc/otto/.dev.vars`; it is in both
    lists now, and in `aliyun.env`, so a re-apply is idempotent rather than quietly disabling it.
  - **CSS prune (ADR-0002 consequence).** 18 classes with no reference anywhere — `decision-*`,
    `attention-*`, `process`, `raw-entry`, `machine-help`, `machine-work`, `model-advanced`,
    `model-preview`, `live-label`, `stop-button`, `tiny-mark`, `brand-wordmark` — 43 lines, 960 → 917.
    The audit is worth re-running by hand: two classes only *look* dead (`is-*` is built as
    `` `sv-item is-${speaker}` ``, and `machine-card`/`scope-option`/`connection-result` live inside
    template literals), so a naive grep for "not found" would have deleted live rules.
  - **Smaller:** CONTEXT.md defines **Turn** (serial, durable, cancellable); spec.md's status block
    records ADR-0002/0003; the Pip-era design sketch is marked historical; ADR-0002's consequence
    paragraph records what was pruned and why the list it contained was slightly wrong.

- **2026-11-10 (later)** — **P4 item 3 resolved: turns are serial and cancellable (ADR-0003, #2).**
  The issue asked to start the next turn before the previous one settles; the ADR explains why that
  is the wrong trade for this steward and what replaces it. The root transcript *is* the memory
  (§1), so a forked second session would answer without the exchange it never saw and double the
  chance of two turns dispatching the same work — the acceptance criterion the issue was actually
  protecting ("one run per intent") holds better without it. What landed:

  - **Stop.** `POST /app/api/turn/stop` (session + CSRF, idempotent on the browser's request id,
    200 with the verdict) aborts the session: pi withdraws queued inputs and aborts the placed run.
    `settleRun` maps pi's `aborted` to `sh_run.status = 'cancelled'` — its own terminal state, so
    the failure notice, the settle-time dispatch check, and the reply-side relays (memory
    ChangeReports, the once-a-day budget note) are all bypassed; the owner gets one deterministic
    line instead, and workers already dispatched keep running (`interrupt_worker` owns those).
  - **Ordering.** Two owner messages in quick succession still queue behind the live turn and answer
    in submission order, each `reply:<operationId>` bound to its own message; `MAX_OPEN_USER_RUNS`
    still refuses the 11th.
  - **UI.** The "Otto is working" row carries a mono `STOP` control (`.stop-turn`), disabled while
    the request is in flight; the copy is code-authored, uppercase by the label rule.

  `test/turn-stop.test.ts` (6) pins all of it against the real Worker/DO with the scripted model,
  including the withdrawal of a *queued* turn and the replayed "nothing is running" answer.
  Verified on the box through the tunnel in a real browser: with a real turn streaming, the row
  showed `Otto is working… STOP`; the click produced the stopped notice as the reply, `busy` went
  false, `sh_run` read `cancelled/cancelled/aborted`, and exactly one `reply:` row was sent (no
  failure notice, no partial reply). Cost of the probe: one short real turn.

- **2026-11-10** — **P4 item 2 finished in the UI (#4) and the workspace restyled** (ADR-0002).
  `ui/thread-frames.js` is the pure half: `mergeTimeline` folds pushed rows into the snapshot by
  `sh_timeline.id` (dedupe + sort, so a row is never drawn twice), `applyThreadState` patches
  workers by `workerId` and reports `unknownWorkers`; `ui/workspace.js` subscribes on
  `accept()`/`go()`, writes `thread_events` straight into the context panel's timeline (and the
  sidebar) without a refetch, patches `thread_state`, and
  coalesces `workspace_changed` behind a 500 ms timer while subscribed — delayed, never dropped,
  with a forced refetch when a state frame names a worker the snapshot does not have yet. 7 new
  tests in `test/ui-modules.test.ts` (42 in the file).

  The same session restyled every surface the owner sees: the dark "instrument panel" palette
  replaces the light one in `workspace.css` (tokens, mono readouts, corner brackets, 4 px radii),
  `src/login-page.ts` and `src/brand.ts` follow it, and `workspace.html` declares
  `color-scheme: dark`. Checked against a live copy of the box's database served by the node host —
  all-messages, thread, settings dialog, onboarding, login, plus 390 px layouts — which is how the
  last defects were found: an uppercased repo name and thread title (`text-transform` reaching
  text a person wrote), the UA focus ring on the onboarding heading, and a 48 px mobile composer.

- **2026-11-09 (later, 2)** — **P4 item 1 landed: the ⟦watchdog⟧ ask** (#3, off by default).
  `sweepWorkers` reuses the stall pass it already runs: the same silence that emits the template
  notice now also queues one `⟦watchdog⟧` wake per stretch (`dedupeKey =
  watchdog:<workerId>:<lastEventAt>`, durable like the notice), quoting the minutes left before
  the 45-minute reap and the `user:<msgId>` a re-plan needs. The model decides with ordinary tools
  (`start_worker` / `ask_user` / `no_action`); nothing can postpone the verdict and the ask passes
  through the same budget gate as every other wake. 6 new tests pin both halves — off ⇒ no wake
  and the old path untouched; on ⇒ one ask per stretch, re-armed by a real event, skipped over
  budget, and a re-plan that really dispatches (verified through the scripted model, which resumes
  the session and restarts the stall clock). Typecheck clean, full suite green.

- **2026-11-09 (later)** — **P4 item 2 landed and is live** (#1): `subscribe_thread` →
  `thread_events` / `thread_state` over the owner socket, `sh_timeline.id` as the resume cursor,
  protocol §6.9. Deployed the rebuilt `dist/node/steward-node.mjs` (previous one kept on the box as
  `steward-node.mjs.prev` for rollback), restarted, and verified through the SSH tunnel: a fresh
  subscribe on the one live Thread returned its 5 rows in ascending order followed by
  `thread_state`; a second subscribe with `after: 3` returned exactly `[4, 5]`; an unauthenticated
  upgrade was refused before any frame. Nothing else was touched — no config, no key, no DB.

- **2026-11-09** — **`SERVER_KEY` rotated** (`f4bc1a3d` → `3eb860d0`), the security item that was
  still open. Sequence, all through `deploy/rotate-key.sh`: `open` (new key as primary, old kept as
  `SERVER_KEY_PREVIOUS`, `/etc/otto/.dev.vars` rewritten, `otto` restarted), verify (the connector
  reconnected on its own and stored a rekeyed `st1.3eb860d0…` token — `lastSeen` 2 s), deploy of
  the Fix in Finding 5, one owner message (`在吗？…` → `在，Otto 在线待命，没有派发任何任务。`, so the
  re-sealed key really does reach the gateway), `close` (window dropped, restart). Post-conditions
  checked: new bearer `200`, old-style bearer `401`, `sh_provider_key` and `sh_model` both
  `v2.3eb860d0…`, local token `st1.3eb860d0…`, one machine row, one thread. `git status` clean of
  secrets; the old key now lives only in the `0600` backup under `~/.local/state/otto-key-rotation/`.
  Two other things fell out: `deploy/aliyun.env` still named the pre-rename paths (`/opt/sig`,
  `/var/lib/sig`) and said "Caddy"; and a leftover `sig.js connect … P9SAGY92 --foreground` test
  process from 00:00 was still running on the Mac — killed before the window closed, since a stale
  process reconnecting after it would have failed `4401`.

- **2026-11-09** — **Login flows verified** and one real bug fixed. Wrong password → `401
  invalid_password`, right password → `200` with `otto_session` (HttpOnly, SameSite=Lax, 7 days),
  `/app` with that cookie → `200`, a login link works once (`303`) and then answers `410`.
  Also learned: `/auth/*` requires `Origin` to equal the serving origin (`403` otherwise) and
  sits behind two throttle layers — a per-scope edge limiter in `src/index.ts` and a per-purpose
  bucket table in the DO (`password`: 5/IP and 20 global per minute). The second layer was the
  only one doing anything on this box: see Finding 4.
- **2026-11-09** — **Workspace live stream verified** (the frame protocol, not SSE: the owner
  socket carries `stream` frames). A browser-equivalent client (`ws` + the `otto_session` cookie,
  `?role=web&view=workspace`) saw `workspace_changed` 5.2 s after an owner message, three
  incremental `stream` frames of the reply being typed, the closing empty frame, then another
  `workspace_changed`. `threadId` is `null` when the turn routed to no thread, which is correct
  for a status question.
- **2026-11-09** — **Thinking-level switching verified, after fixing two bugs it exposed.**
  `selectComposerModel` looked the model up in pi-ai's catalog, so a gateway's own model id —
  the one this deployment was already running — answered `model_not_available`; and it passed
  `baseUrl: undefined` into `setModelConfig`, which would have dropped the gateway endpoint and
  re-pointed the deployment at `api.deepseek.com` on the next turn. Now it resolves through
  `resolveCatalogModel` against the deployment's *current* selection (sealed row merged over
  `STEWARD_MODEL`) and carries that `baseUrl` through. Verified on the box: `high` → `low`
  → a real reply → back to `high`, with `baseUrl` intact throughout.

- **2026-11-08** — VPS deployed under systemd on `127.0.0.1:8787`; the gateway model answered a
  real message (`sh_run` settled `done`, `sh_outbound` sent).
- **2026-11-09** — Connector pairing verified through the SSH tunnel: `dev_fbe47c5f3cac`
  (`isaac-mac`) reached the steward, `sh_machine.online = 1`, `maxWorkers = 8`, connector log
  shows `welcomed`. Run with `OTTO_HOME=/tmp/otto-conn-test` so nothing touched `~/.otto`.
- **2026-11-09** — First real dispatch through the VPS: `tstock` registered from the workspace,
  `POST /api/messages` → steward opened Thread「摸清 tstock 目录结构与入口文件」 → `start_worker`
  to `isaac-mac` → pi ran read-only in `/Users/isaac/agent/tstock` → 5 outbound messages, every
  `sh_run` settled `done`, `git status` in the repo stayed clean (0 files).
  Observed, by design but worth knowing: the worker's first report hit the length limit, so the
  steward re-ran the *same* worker with "re-send it smaller" — one extra worker run per long
  report. Login-link minting also exercised: valid token → 303, unknown token → 410.
- **2026-11-09** — **Restart durability passes**: a `systemctl restart otto` at 00:18:21 landed
  while worker `w_01M6XZ7BDC5Y5J9KFJ9PXKAZ4Y` was mid-run. The connector saw `connection_closed
  1006`, reconnected (`welcomed`) 1 s later, the worker kept emitting progress (it lives on the
  Mac, not the VPS), and its report was accepted after the restart — Thread went `waiting_you`
  with the full answer, so in-flight work survives a steward restart even though the in-memory
  worker registry does not.
- **2026-11-09** — **Budget cap behaves as documented for wakes**: `/花费` is answered without a
  model call (`spent $0.09 / cap $0.05, 399,772 tokens`), an owner message still dispatched while
  over budget, and the worker's settle wake was skipped once (`skippedWakes = 1`, `overNotedAt`
  set). See Findings 1 for what that costs the owner. Cap restored to $1 afterwards.

## P2 · Ops hardening (no domain needed)

Done by `deploy/harden.sh` (idempotent, re-runnable; details in NOTES.md):

- **Backup** ✅ `sqlite3 .backup` runs daily on a systemd timer into `/var/lib/otto/backups/`,
  keeping 14. Verified: file written, `PRAGMA integrity_check` = `ok`, live rows inside.
  Off-box copy is **deliberately deferred** (decided 2026-11-09): not worth an rclone remote for a
  one-machine personal deployment. What that costs, so nobody discovers it during an incident: the
  backups sit on the same disk as the database, so this recovers from bad upgrades, accidental
  deletes and a corrupted file — not from losing the disk or the instance. In that case the
  recovery is a fresh box plus re-pairing every machine, because `SERVER_KEY` (`/etc/otto/.dev.vars`)
  is not in the database either, so a restored DB alone opens no sealed key and honours no device
  token. An ECS snapshot is the cheap substitute if the risk ever starts to feel real; it guards the
  disk, not a mistaken `rm`.
- **Logs** ✅ journald capped at 200 MB (+64 MB runtime) via a `otto` drop-in.
- **Restart safety** ✅ `RestartSec=3`, `StartLimitBurst=10` over 300 s, and a memory ceiling
  (`MemoryHigh=800M`/`MemoryMax=1200M`) so a Node heap blow takes only the steward.
- **Unattended upgrades** ✅ already installed and enabled (security pockets only, distro
  default); the script reports it rather than changing it.
- **Disk watch** — open: the alarm has to be created in the Aliyun console (80 % threshold).
  Nothing on the box can raise it. 32 GB free, DB 1.1 MB after several conversations.
- **Kernel reboot** ✅ rebooted the box: back in 53 s, `otto`/`nginx`/`ssh`/backup timer all
  `active`, `http 200`, DB intact (3 threads), and an owner message after boot answered from
  the gateway — so `SERVER_KEY` unsealing still works on a cold start. Note the SSH tunnel dies
  with the box; `ssh -f -N -L 18787:127.0.0.1:8787 …` has to be re-run after any reboot.
- **Rotate `SERVER_KEY`** ✅ **Done 2026-11-09** — rotated in place with the issue #27 window
  (`deploy/rotate-key.sh open|verify|close`), no DB reset and no re-pairing: `f4bc1a3d` →
  `3eb860d0`, and both the sealed provider key and the connector token had converged onto the new
  id before the window was closed. Blocked until then by Finding 5.

## P3 · Domain entry point (blocked on 备案)

IP HTTPS is already deployed; only the custom domain is deferred. nginx terminates TLS while
the steward remains bound to loopback. Keep the IP HTTPS vhost as a fallback.

- `deploy/nginx-otto.conf` + `deploy/enable-tls.sh` (`--stage` then `--live`) are for the domain path.
- Fill `OTTO_DOMAIN` / `OTTO_EMAIL` in the untracked `deploy/aliyun.env` when ready.
- Keep `OTTO_PUBLIC_ORIGIN` in the server's `.dev.vars` and the untracked `deploy/aliyun.env`
  synchronized: `deploy/apply-env.sh` replaces the server file. Production startup requires it.

When 备案 clears: check that the provider's HTTP interception is gone → DNS A record → `./deploy/enable-tls.sh --stage` (routing probe **only**, no HTTP login or
pairing) → `--live` → verify HTTPS + WebSockets → change `OTTO_PUBLIC_ORIGIN` to the HTTPS domain,
restart and verify the generated link/command. Re-point existing connectors without a new pairing
code where possible (see `deploy/NOTES.md`); keep IP HTTPS as a fallback.

## P4 · Product follow-ups from the Super-agent comparison

Only after the flows above are boring:

1. **LLM watchdog session** — the current watchdog is deterministic; the interesting Super-agent
   idea is a second model pass that decides whether a stuck run should be re-planned. ✅ landed
   (#3, steward.md §8.4): at the 20-minute stall alarm the core queues one `⟦watchdog⟧` ask per
   silent stretch (durable dedupe on `lastEventAt`) carrying the dispatch's `provenanceRef` and
   the deadline left; the model may re-plan (`start_worker`), ask the owner, or do nothing. The
   45-minute verdict is untouched, the ask rides the ordinary wake queue (budget gate included),
   and `WATCHDOG_LLM` unset = today's behaviour byte for byte — hence shipped **off**.
2. **Thread subscription passthrough** — let a watcher subscribe to a running thread instead of
   polling the ledger. ✅ Both halves landed: the DO side (#1, protocol §6.9) with `subscribe_thread`
   → `thread_events` using `sh_timeline.id` as the resume cursor plus `thread_state` on change, and
   the workspace page (#4) which now subscribes to the open thread, merges pushed rows into the
   snapshot timeline instead of re-rendering it, and only defers `workspace_changed` refetches by
   500 ms (coalesced) instead of dropping them.
3. **Async start/stop with speculative execution** — start the next turn before the previous one
   is fully settled. ✅/✗ **Resolved as start-and-stop, not as speculation** (#2, ADR-0003). Turns
   stay serial on the one root conversation, because that transcript *is* the steward's memory: a
   forked second turn would answer without the exchange it was never given, and would double the
   chance of two turns dispatching the same work. What the issue was protecting is delivered at the
   boundary instead — a turn is durable before it can run (so a queued message survives an eviction
   and is one run per intent for ever), and the owner can end it: `POST /app/api/turn/stop` aborts
   the session, maps pi's `aborted` to `sh_run.status = 'cancelled'` (not the failure path, no
   relays consumed), and a stop control now sits on the workspace's "Otto is working" row. Two
   messages in quick succession still get two ordered replies under their own ids; over-budget wake
   gating is untouched.
