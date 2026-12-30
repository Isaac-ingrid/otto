# Architecture decisions

Start with [domain terms](../../CONTEXT.md) and the [product charter](../product-charter.md).
For a specific behavior, read the most recent accepted amendment and its predecessor.
Check the implementation and linked tests for what runs today. [Plans](../plan/README.md)
preserve delivery context. Coverage identifies a test entry point, separate from any
recorded run or deployment. “Recorded” refers to the original ADR’s stated scope.

The [schema](../../apps/steward/src/schema.ts) and [verification manifest](../../apps/steward/src/prod-verify-manifest.ts) now reach `094_thread_deletion_and_usage_attribution`. ADR-0030 uses migration 091. ADR-0031 keeps machine snapshots in memory. ADR-0019 and ADR-0032 share migration 092 for frozen screenshot copies and moderated feedback. ADR-0033 adds private media metadata and timeline annotations in 093.

| ADR | Decision | Implementation | Verification |
| --- | --- | --- | --- |
| [ADR-0001: Otto Foundation Baseline — Identity, Architecture, Auth & Workspace](0001-otto-foundation-baseline.md) | Accepted | See ADR | See ADR |
| [ADR-0002: The workspace is a dark instrument panel](0002-dark-instrument-panel-theme.md) | Accepted | See ADR | See ADR |
| [ADR-0003: A turn is durable, serial and cancellable](0003-turns-are-serial-and-cancellable.md) | Accepted | See ADR | See ADR |
| [ADR-0004: Native Windows support for the connector](0004-native-windows-connector.md) | Accepted | See ADR | See ADR |
| [ADR-0005: PR-watch changes require a bound owner confirmation](0005-pr-watch-owner-confirmation.md) | Accepted | Implemented | Recorded |
| [ADR-0006: Model candidates are saved separately from activation](0006-model-save-checks-before-commit.md) | Candidate | Candidate | Release check required |
| [ADR-0007: Local-agent model defaults are adapter capabilities and immutable worker requests](0007-local-agent-model-selection.md) | Pilot | By engine | See experiments |
| [ADR-0008: Structured report labels, locally approved worktree hooks, and read-only worker proposals](0008-report-labels-worktree-hooks-and-readonly-proposals.md) | Implemented | Stages 1–4 | See ADR |
| [ADR-0009: Threads become conversable sub-topics with their own pi session](0009-conversable-thread-subtopics.md) | Accepted | Implemented | See ADR |
| [ADR-0010: Resident roles over isolated pi sessions and owner-configured triggers](0010-resident-roles.md) | Accepted | Implemented | Recorded |
| [ADR-0011: Sessionless multi-repo projects and deterministic Thread dependency unlocking](0011-projects-and-thread-dependencies.md) | Accepted | Implemented | Recorded |
| [ADR-0012: Managed Role Skills — one owner-curated library, consumed by Roles and their Workers](0012-managed-role-skills.md) | Accepted | Implemented | Recorded |
| [ADR-0013: Bounded Role fan-out — swarm-style multi-agent dispatch on existing primitives](0013-bounded-role-fanout.md) | Accepted | Implemented | Recorded |
| [ADR-0014: Named Local Agent Account Slots — isolated local CLI credentials, slot-scoped cooldowns, and device-code onboarding](0014-local-agent-account-slots.md) | Accepted | Implemented | Recorded |
| [ADR-0015: Always-On Session Rollover, Leased Wakes, Quiet-Hours Routing, and Harness Pruning](0015-always-on-governance-and-quiet-routing.md) | Accepted | Implemented | See ADR |
| [ADR-0016: Cross-Engine In-Place Handoff and Connector-Local L1 Checkpoint Injection](0016-cross-engine-in-place-handoff.md) | Accepted | [Implemented](../../apps/connector/src/in-place-handoff.ts) | [in-place-handoff](../../apps/steward/test/in-place-handoff.test.ts) |
| [ADR-0017: Sandboxed HTML Artifacts, Visual Evidence Assets, and Decision Pages on Existing Cards](0017-sandboxed-html-artifacts-and-visual-evidence.md) | Accepted | [Implemented](../../apps/steward/src/html-artifacts-store.ts) | [html-artifacts](../../apps/steward/test/html-artifacts.test.ts) |
| [ADR-0018: Scoped Owner API Tokens and Hibernation-Friendly Event Feed (`/api/v1/*`)](0018-scoped-owner-api-and-event-stream.md) | Accepted | [Implemented](../../apps/steward/src/api-v1.ts) | [api-v1](../../apps/steward/test/api-v1.test.ts) |
| [ADR-0019: Expiring, Revocable, Redacted Read-Only Artifact Share Links (`/s/:token`)](0019-redacted-artifact-share-links.md) | Accepted | [Implemented](../../apps/steward/src/artifact-share-service.ts) | [artifact-shares](../../apps/steward/test/artifact-shares.test.ts) |
| [ADR-0020: Pluggable Inbound Adapters and Ledger-Backed Declarative Squad Recipes](0020-pluggable-inbound-adapters-and-declarative-recipes.md) | Accepted | [Implemented](../../apps/steward/src/inbound-adapters.ts) | [inbound-adapters-recipes](../../apps/steward/test/inbound-adapters-recipes.test.ts) |
| [ADR-0021: Connector Drain Mode and Low-Interruption Upgrades](0021-connector-graceful-drain-upgrade.md) | Accepted | [Implemented](../../apps/connector/src/drain.ts) | [drain-upgrade](../../apps/connector/test/drain-upgrade.test.ts) |
| [ADR-0022: Owner Takeover — 人工接管与工作区所有权移交](0022-owner-takeover.md) | Accepted | Implemented | Recorded |
| [ADR-0023: Local-First Runtime, Model-Optional Delegation & Redacted Diagnostic Bundle](0023-local-first-onboarding-and-model-optional.md) | Accepted | Implemented | Recorded |
| [ADR-0024: Activity Surface, Unified Diff Review & Decision Economy](0024-activity-surface-diff-review-and-decision-economy.md) | Accepted | Implemented | Recorded |
| [ADR-0025: Durable Thread Constraints, Phase Rollover & Idle Context Maintenance](0025-durable-thread-constraints-and-idle-context.md) | Accepted | Implemented | Recorded |
| [ADR-0026: Verified Team Council & Living Playbook](0026-verified-team-council-and-living-playbook.md) | Accepted | Implemented | Recorded |
| [ADR-0027: Intent-Based Watches & Look Around Zero-Token Inspection](0027-intent-watches-and-look-around-inspection.md) | Accepted | Implemented | Recorded |
| [ADR-0028: Bounded Inter-Agent Consultation & Cross-Role Review](0028-bounded-inter-agent-consultation-and-cross-role-review.md) | Accepted | Implemented | Recorded |
| [ADR-0029: External Delegation (`/to-otto`), Scoped External Bots & Native Slack Loop](0029-external-delegation-scoped-bots-and-slack-loop.md) | Accepted | Implemented | Recorded |
| [ADR-0030: Steward 模型容灾与安全恢复](0030-steward-model-resilience-and-safe-recovery.md) | Accepted | Implemented | Recorded |
| [ADR-0031: 按需机器资源快照与压力派工](0031-machine-resource-snapshots-and-pressure-dispatch.md) | Accepted | Implemented | Recorded |
| [ADR-0032: 受控外部产物反馈与团队标注收件箱](0032-moderated-external-artifact-feedback.md) | Accepted | Implemented | Recorded |
| [ADR-0033: 有界媒体存储与时间轴标注](0033-bounded-media-storage-and-temporal-annotations.md) | Accepted | Implemented | Recorded |
| [ADR-0034: 工作区布局与视觉系统演进](0034-workspace-ui-redesign-and-visual-system.md) | Accepted | Implemented | [Browser](../../apps/steward/e2e/council-playbook.spec.ts) |
| [ADR-0035: 事项栏、归档与永久删除](0035-sidebar-lifecycle-and-thread-deletion.md) | Accepted | P0–P2 implemented (094) | [Archive](../../apps/steward/test/thread-archive-cleanup.test.ts) |
