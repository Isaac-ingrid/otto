# Conversation and stopping a turn

## Sub-features

Password sign-in, send/reply, stop an in-flight answer, reload/reconnect without duplicate runs.
Owner API message submission is an alternate entry point covered by `owner-api-boundaries.test.ts`
(and optional `threadId` routing by `thread-subtopics-api.test.ts`), not by this browser journey.
Per-Thread conversable sub-topic APIs (`POST /app/api/threads`, `PATCH /app/api/threads/:id`,
`GET /app/api/threads/:id/messages`, `GET /app/api/messages/page`, scoped `POST /app/api/turn/stop`
with `threadId`, and tool-less `POST /app/api/side-ask` `/btw`) are contract-verified in
`thread-subtopics-api.test.ts` and `thread-conversations.test.ts`, and exercised end-to-end in
`apps/steward/e2e/workspace-smoke.spec.ts` scenario 15 (create-subtopic modal, isolated sub-topic
chat, `/btw` side-ask badge, and Home `focused`/`all` fold pills). Passkeys and production sign-in
are not accepted here.

ADR-0035 sidebar checks run separately with
`corepack pnpm -C apps/steward exec playwright test e2e/workspace-smoke.spec.ts --project=chromium --grep "Sidebar folds|Thread navigation"`.
Use the group headings, scoped search, row actions, toast restore and mobile menu. Check read
receipts, Home selection, preview thresholds and archive state. The two-runtime
`thread-archive-cleanup.test.ts` covers cleanup-impact, archive-preview and archive-batch
including changed inputs, replay and project scope. Permanent deletion is outside this journey.

The ADR-0023 alternate owner entry point has a dedicated browser journey:
`corepack pnpm -C apps/steward exec playwright test e2e/local-first.spec.ts --project=chromium`.
A password-authenticated owner with no model key uses a scripted Connector hello, downloads the
preview bytes and dispatches the first read-only template. The dual-runtime
`local-first-delegation.test.ts` covers report, stop, reconnect, replay, authorization and migration
proofs. The built CLI process, isolated SQLite restore and release checks run in Connector
`local-runtime.test.ts`. These fixtures do not measure a real user's first five minutes.

ADR-0029 Part A has a separate Chromium journey. Run
`corepack pnpm -C apps/steward exec playwright test e2e/workspace-smoke.spec.ts --project=chromium --grep ADR-0029`.
Submit `/to-otto` in `#message-input`, enter the owner instruction separately in
`#handoff-instruction`, then click `#handoff-preview`. Both Cancel and Escape must leave
the workspace empty. Only `#handoff-confirm` should create a thread with separate instruction
and untrusted material entries. Check the reply and reload without a second run.
The dual-runtime `owner-handoff.test.ts` covers the session-bound preview, Owner API
draft downgrade, tool refusals, replay and recovery with a scripted model.

The same ADR-0029 Chromium filter covers credential creation and revocation, rendering an untrusted
label, and Slack installation and revocation through Account → Security → External bots and Slack → Manage integrations. Expand Create credential or Slack before filling the relevant form.
`external-bots.test.ts` and `slack-loop.test.ts` run on both runtimes. They exercise independent
authorization, signed ingress, transaction rollback, replay, isolated triage, tool denial, aggregate
completion and leased delivery with a fake provider. From the root, run
`node --experimental-transform-types apps/steward/scripts/slack-crash.mjs` for process exits at
the post-commit and post-send boundaries on file-backed Node SQLite. It drives the isolated triage
consumer directly. The dual-runtime tests separately exercise Steward.drainWakes. No live Slack,
model, real provider delivery guarantee or Connector protocol proof is implied.

## How to get to it (user POV)

Open the fixture's own loopback URL, enter its test password, and arrive at `/app`. The everyday
conversation is in the workspace; the Stop control belongs to the running answer, not a worker.

## Driving it with Playwright

```sh
node scripts/verification/verify-otto.mjs run conversation
```

The existing `apps/steward/e2e/workspace-smoke.spec.ts` scenarios 1, 2, 5 and 15 drive:

1. Fill `#login-password`, click `#password-signin`; require `#workspace` and live `#connection`.
2. Fill `#message-input`, click `#send-button`; assert user text and scripted reply in `#feed`.
3. While a reply streams, click `button[data-action="stop-turn"]`; require the stop notice and
   disappearance of the active stop control.
4. Reload and reconnect; require retained messages and exactly one model run for the original turn.
5. Expand `#context-strip > summary` to reach the sub-topic form, return to Home, and switch
   `focused`/`all` modes. Check isolated sub-topic chat, `/btw` side-ask, and Home fold pills.

The separate Chromium case `--grep Thread.navigation` in `workspace-smoke.spec.ts` exercises
local search, cross-day resumption, Account language switching, Review routing, global Running
and the mobile feed. With 150 seeded messages, a reported Worker and a prior-day timestamp,
`#thread-resume .resume-card` sits above `#feed`. Desktop entry and mobile reload show the latest
message without requesting an older page. The summary toggle survives redraws and locale changes.

The public workspace snapshot and final screenshots are captured before fixture teardown; traces
retain the actions. Passing means the reply actually arrived, stop converged, and the run count did
not grow on reload/reconnect, not merely that the page returned HTTP 200.

## Gotchas

The model response is scripted; this proves transport/UI behavior, not model quality. No real agent
is dispatched, so this does not prove worker cancellation (which is intentionally a different action).
Test authentication is generated inside an empty fixture; never reuse a production password. The
existing reconnect scenario is a browser transport smoke, not a full process-restart acceptance test.
If readiness, auth or seed setup fails, report it; do not bypass login or weaken selectors to pass.
