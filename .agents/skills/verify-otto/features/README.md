# Otto verification feature map

Run from repository root. The helper owns one isolated fixture at a time; evidence survives cleanup.

| User-facing feature | Journey / command | Coverage boundary |
| --- | --- | --- |
| [Local-agent model defaults](local-agent-models.md) | Direct isolated Playwright tests 11–13; see feature file | Owner forms/SQLite, local discovery refresh/cache/legacy UI and scripted authenticated connector replies; not real-provider acceptance |
| [Steward model candidates](model-selection.md) | Direct isolated Playwright test 8; see feature file | Real browser + Node/SQLite, scripted provider; no real credentials |
| [Conversation and stop](conversation.md) | `node scripts/verification/verify-otto.mjs run conversation` | Real browser + Node steward, scripted model; no real coding worker |
| [Owner takeover](../../../../docs/adr/0036-owner-takeover.md) | `corepack pnpm -C apps/steward exec playwright test e2e/workspace-smoke.spec.ts --grep ADR-0036` | Thread takeover, return and abandonment with scripted Connector replies. Connector tests use a separate local bare remote. |
| [Thread constraints and idle preparation](../../../../docs/adr/0039-durable-thread-constraints-and-idle-context.md) | `corepack pnpm -C apps/steward exec playwright test e2e/continuation.spec.ts --project=chromium` | Authenticated preferences, confirmation, projection and forgetting. Dual-runtime `continuation.test.ts` checks stamps and authenticated reconnect. Connector `idle-checkpoint.test.ts` uses local Git and a simulated adapter. No live provider or external CLI. |
| [Council and Playbook](../../../../docs/adr/0040-verified-team-council-and-living-playbook.md) | `corepack pnpm -C apps/steward exec playwright test e2e/council-playbook.spec.ts --project=chromium` | Matrix, finalization, draft visibility and adoption/undo in a browser. Dual-runtime `council-playbook.test.ts` checks the reducer, role tool and authenticated Owner actions. Local Git measurement is covered separately by Connector `council-baseline.test.ts`. No live models. |
| [Activity and change review](../../../../docs/adr/0038-activity-surface-diff-review-and-decision-economy.md) | `corepack pnpm -C apps/steward exec playwright test e2e/activity-review.spec.ts --project=chromium` | Mobile decision placement, offline cancellation, workflow edit, Race and Split comparison, and on-demand diff with scripted Connector. The same journey covers inline comments, changed and duplicate excerpts, relocation confirmation, local refusal and a draft-only Otto proposal. The dual-runtime `activity-review.test.ts` and `review-repair.test.ts` cover workflow PATCH, background cancellation, request replay and final review guards. Local Git and Agent handoff are tested separately in `apps/connector/test/worker-diff.test.ts`. |
| [Intent watches](../../../../docs/adr/0041-intent-watches-and-look-around-inspection.md) | `corepack pnpm -C apps/steward exec playwright test e2e/intent-watches.spec.ts --project=chromium` | Owner previews, confirms, pauses and revokes a stalled-work watch. Two seeded Roles yield one editable draft without submission. Dual-runtime `intent-watches.test.ts` covers the alarm, leases and fixed PR/probe evidence. No live GitHub or local scripts. |
| [PR watch confirmation](pr-watch.md) | `node scripts/verification/verify-otto.mjs run pr-watch` | Browser create/confirm/refusal/expiry + API/approval contracts; fixed external evidence |
| [Event delivery and recovery](event-delivery.md) | `node scripts/verification/verify-otto.mjs run event-delivery` | Real connector sockets/SQLite + steward contracts + finite TLC model; not a fully joined deployment |

These journeys are not an inventory of all Otto functionality. Machine pairing,
directory browsing, routine creation, phone push, real coding-agent dispatch and real GitHub CI are
not accepted by this map. Other repository suites cover parts of them; add explicit journeys before
claiming user-path verification. New alternate entry points must be recorded, not silently omitted.
