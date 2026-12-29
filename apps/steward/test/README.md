# Steward test contracts

| Domain | Start here | Extend for |
| --- | --- | --- |
| Account slots | [Scheduling](account-slots.test.ts), [views](account-views.test.ts), [operations](account-ops.test.ts) | Cooldown, handoff and online RPC |
| Autonomy | [Governance](autoloop-governance.test.ts), [blind review](pr-blind-review.test.ts) | Probe, replay, hop limits and reviewer selection |
| Webhooks | [Delivery](outbound-webhooks.test.ts), [security](webhook-security.test.ts) | Redaction, signatures, secret storage and network boundaries |
| Inbox | [Recovery](event-inbox-recovery.test.ts), [reconciliation](worker-reconciliation.test.ts) | Gaps, retries, durable watermarks and diagnostics |
| Roles | [Workspace](roles-workspace-and-limits.test.ts), [skills](role-skills-ledger.test.ts), [injection](role-skills-injection.test.ts) | Scope, permissions and version binding |
| Projects | [Workspace](projects-workspace.test.ts), [decision grid](projects-decision-grid.test.ts) | Project lens and dependency outcomes |
| Fan-out | [Committee](fanout-committee.test.ts), [guards](fanout-guards-grid.test.ts), [plan](fanout-plan-approval.test.ts) | Quotas, decision matrix and approval |
| Execution | [Race](race-and-verifier-reuse.test.ts), [orchestration](workspace-orchestration.test.ts) | Worktree cleanup, verification and cancellation |
| Model recovery | [Steward fallback](steward-model-resilience.test.ts) | Read-only replay boundary, authorization, attempt and spend limits |
| Machines | [Resources](machine-resources.test.ts), [directories](directory-browse.test.ts), [models](agent-model.test.ts), [Codex discovery](../../connector/test/codex-model-discovery.test.ts) | On-demand reads, pressure ranking, virtual drive navigation and registration guards, local cache projection and refresh |
| Owner controls | [Sessions](session-revocation.test.ts), [storage](ops-storage-health.test.ts) | Revocation, alerts, index maintenance and retention |
| Artifact evidence | [Shares](artifact-shares.test.ts), [feedback](external-artifact-feedback.test.ts), [media](bounded-media.test.ts) | Frozen copies, public isolation, review admission, upload bounds and retention |
| Browser | [Shipped modules](ui-modules.test.ts), [workspace](web-workspace.test.ts), [review](review-repair.test.ts) | Asset graph, DOM safety, routes and review admission |

1. Identify the missing outcome and extend the domain suite or parameter matrix. Keep the ledger reset and profile boundaries intact.
2. Exercise integration contracts on workerd and Node. Run browser journeys for UI flows and use the [verification map](../../../.agents/skills/verify-otto/features/README.md) for the covered domains.
3. Keep timing data current. From this package, run **corepack pnpm test:node --update-cost**. This replaces COST only after all groups pass and every main file has a JSON timing. Generated auth uses its own deployment profile. Timings are test windows in seconds, excluding process startup.

The canonical review functions live in [shared/review.js](../shared/review.js). Copy that file verbatim to [ui/review.js](../ui/review.js) for the authenticated static asset tree. The hygiene gate checks byte equality.
