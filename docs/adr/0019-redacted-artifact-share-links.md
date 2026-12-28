# ADR-0019: Expiring, Revocable, Redacted Read-Only Artifact Share Links (`/s/:token`)

- Decision: Accepted (proposed 2026-12-23, revised 2026-12-24, reconciled 2026-12-28)
- Implementation: [Implemented](../../apps/steward/src/artifact-share-service.ts)
- Verification: Local regression coverage in [artifact-shares](../../apps/steward/test/artifact-shares.test.ts). Production verification is outside this record.

Builds on [ADR-0001](0001-otto-foundation-baseline.md),
[ADR-0002](0002-dark-instrument-panel-theme.md),
[ADR-0013](0013-bounded-role-fanout.md),
[ADR-0015](0015-always-on-governance-and-quiet-routing.md), and
[ADR-0017](0017-sandboxed-html-artifacts-and-visual-evidence.md).
Plan and staging: [docs/plan/archive/orca-selective-adoptions.md](../plan/archive/orca-selective-adoptions.md) (Stage 4).

## Context

Otto has one owner; collaborators never log in. Yet the owner often wants a single artifact — a `blueprint`, a committee `diagnosis`, a blind `review_verdict`, or an `html_report` with screenshots — visible in a PR comment, a Linear ticket or an IM thread.

Sharing must not widen the single-owner boundary:

- a link exposes one artifact and nothing else: no conversation, notes, repository paths, machine names or sibling artifacts;
- artifacts can still contain internal hostnames, `.env` fragments, auth headers or emails that slipped past Connector redaction, so publishing needs a stricter scan;
- shared HTML runs in the same sealed sandbox as `ADR-0017`, without the decision bridge.

## Decisions

### 1. Per-artifact share table (migration `081_artifact_share_links`)

- `sh_artifact_share`: `shareId TEXT PRIMARY KEY` (`shr_<ulid>`), `artifactId TEXT NOT NULL`, `threadId TEXT NOT NULL`, `tokenSha256 TEXT NOT NULL UNIQUE`, `tokenEnc TEXT NOT NULL` (token sealed with `secretbox` under the deployment key, so the Workspace can copy the link again, as outbound webhook secrets are sealed today), `titleOverride TEXT`, `frozenSnapshotJson TEXT NOT NULL`, `includeAssets INTEGER NOT NULL DEFAULT 1`, `origin TEXT NOT NULL` (`owner` | `auto`), `expiresAt INTEGER NOT NULL`, `viewCount INTEGER NOT NULL DEFAULT 0`, `lastViewedAt INTEGER`, `revokedAt INTEGER`, `createdAt INTEGER NOT NULL`.
- Token: `sh1_` + 43 base64url characters (256 random bits).
- TTL is mandatory: `1h`, `24h`, `7d` (default) or at most `30d`.
- `frozenSnapshotJson` holds the redacted artifact content and metadata at share time, so public reads never join live tables. Images stay in `sh_artifact_asset` (rows are immutable) and are protected from retention while the share is active (`ADR-0017`).
- Shareable kinds: `blueprint`, `diagnosis`, `review_verdict`, `html_report`, and `html_decision` (read-only). `patch` is never shareable in V1.

### 2. Pre-share scan

- Before a share row is written, Steward produces the snapshot by:
  - removing machine names, device ids, absolute local paths (`/Users/…`, `/home/…`, `C:\…`, `D:\…`) and `/link/wl1.*` links;
  - scanning for high-risk patterns: PEM blocks, `sk-` / `ghp_` / `glpat-` / `xox?-` / `otk_` / `sh1_` tokens, `Authorization:` headers, URLs with embedded credentials, and high-entropy assignments.
- Result `clean`: share is created. Result `flagged`: matches are replaced with `[REDACTED]` in a preview; the owner must confirm the preview (`confirmHighRiskRedaction: true`) with strong recent authentication (`reauth_required`). Automatic shares (Decision 4) never proceed when flagged.

### 3. Public delivery

- `GET /s/:token` and `GET /s/:token/assets/:relKey` are routed explicitly in `index.ts`, rate-limited with the existing `LOGIN_RATE_LIMITER` binding under `share:<ip>` (no new binding), and malformed tokens get `404` at the edge without waking the DO.
- Unknown, revoked or expired tokens return the same generic `404` with `cache-control: no-store`, `x-robots-tag: noindex, nofollow` and `referrer-policy: no-referrer`.
- `viewCount` / `lastViewedAt` are updated at most once a minute per share.
- Text kinds render as a static dark-instrument-panel page (`ADR-0002`) with `default-src 'none'; style-src 'unsafe-inline'; img-src <origin>/s/<token>/assets/ data:`.
- HTML kinds rewrite `./assets/<relKey>` to `<origin>/s/<token>/assets/<relKey>` and use the `ADR-0017` sandbox CSP with that `img-src` path, without the bridge, under a read-only banner.
- Expired or revoked rows older than 14 days are deleted by `ledger-retention.ts`.

### 4. Otto shares on its own where it is safe (opt-in)

- Setting `autoShare = { enabled (default false), kinds (default ["html_report", "review_verdict"]), ttl (default "7d"), targets (["pr_comment", "outbound_webhook"]) }`.
- When enabled, and an artifact of a listed kind is produced on a Thread that has a PR watch or an enabled outbound webhook, Otto creates the share itself if the scan is `clean`, and posts the link: as a PR comment through the existing PR tooling, or in the outbound webhook card (`ADR-0015` tiers apply). A `flagged` scan falls back to one owner card with the preview.
- Automatic shares are marked `origin = 'auto'` and listed with owner shares in the Workspace, where any share can be revoked in one click. Automatic shares are capped at 20 active per deployment.

## Verification

- Steward tests (`workerd` and Node): scan classification (clean/flagged), reauth for flagged shares, snapshot immutability after the artifact or Thread changes, `404` parity for unknown/revoked/expired, asset retention exemption, `autoShare` never publishing a flagged artifact, cap enforcement.
- `prod-verify-manifest.ts` route probes and migration range extended to `081`.

## Consequences

- Collaborators can read blueprints, diagnoses, verdicts and visual reports from a link, without an account.
- Each link is one frozen, redacted artifact with a mandatory expiry and one-click revocation.
- With `autoShare` on, review evidence reaches PRs and IM channels without the owner copying anything; anything the scan flags still waits for the owner.

## 增补（2026-12-28）

普通 `/s/` 分享仅接受 GET，不包含团队批注、草稿或返修权限。[ADR-0032](0032-moderated-external-artifact-feedback.md) 定义独立的受控反馈能力。

Owner 手动勾选截图后可在预览上拖出多个黑色矩形。Canvas 重新编码整幅图像，不保存遮罩层和被遮挡的像素。提交前可重置或排除该图。迁移 `092_external_artifact_feedback` 为每个分享单独存储副本。服务端核验魔数、MIME、尺寸、256 KiB 上限和摘要，冻结清单标记副本。副本缺失或摘要不一致时拒绝读取。两类公开路由都不能回退到私有原图。其他已有分享保持原快照，需要单独撤销。像素覆盖范围仍由 Owner 负责核对。
