# ADR-0017: Sandboxed HTML Artifacts, Visual Evidence Assets, and Decision Pages on Existing Cards

- Decision: Accepted (proposed 2026-12-23, revised 2026-12-24, reconciled 2026-12-28)
- Implementation: [Implemented](../../apps/steward/src/html-artifacts-store.ts)
- Verification: Local regression coverage in [html-artifacts](../../apps/steward/test/html-artifacts.test.ts). Production verification is outside this record.

Builds on [ADR-0001](0001-otto-foundation-baseline.md),
[ADR-0002](0002-dark-instrument-panel-theme.md),
[ADR-0013](0013-bounded-role-fanout.md) (`sh_artifact`),
[ADR-0015](0015-always-on-governance-and-quiet-routing.md) (quiet tiers, deferred card actions), and
[docs/plan/archive/multi-agent-orchestration-and-gates.md](../plan/archive/multi-agent-orchestration-and-gates.md) (`profiles-artifacts.ts`).
Plan and staging: [docs/plan/archive/orca-selective-adoptions.md](../plan/archive/orca-selective-adoptions.md) (Stage 2).

## Context

`sh_artifact` (`apps/steward/src/profiles-artifacts.ts`, migration `054`, `metadataJson` since `074`) stores four text kinds: `blueprint`, `patch`, `diagnosis`, `review_verdict`. Decisions reach the owner as Markdown cards with flat buttons; worker reports carry `tests: { ran, passed }` but no visual evidence.

Two workflows suffer:

1. **Trade-off decisions.** Comparing layouts, state transitions or schema options is faster on a purpose-built page with tabs and side-by-side views than in Markdown.
2. **Visual verification.** When a worker runs Playwright or a simulator on a UI change, the owner cannot see the screenshots in the Workspace.

Constraints found in the code:

- **Dual-runtime SQLite only.** Steward runs on `workerd` and Node 24 with no shared filesystem; durable data lives in the ledger and is pruned by `ledger-retention.ts`.
- **512 KiB frames.** Connector ↔ Steward WebSocket frames are capped at `DEFAULT_CONNECTOR_MAX_MESSAGE_BYTES = 524_288` (`packages/protocol/src/messages.ts`, `apps/steward/node-host/server.ts`). A worker event larger than that is quarantined locally and replaced by `broken` / `event_too_large` (`apps/connector/src/events.ts`). Binaries can never ride inside `report` events.
- **No LLM-serialized HTML.** Writing 60 KiB of HTML into a tool-call argument wastes output tokens and risks escaping errors; workers already write files.
- **Hostile content.** `workspaceShell()` (`apps/steward/src/index.ts`) uses `default-src 'none'; script-src 'self'; … frame-ancestors 'none'` and no `frame-src`. Agent HTML is untrusted: it must not run in the Workspace origin, read `otto_session`, reach the network, or trigger mutations.
- **Opaque-origin CSP.** A `sandbox allow-scripts` document (no `allow-same-origin`) has origin `null`, so `img-src 'self'` does not match same-host images; asset URLs must be absolute and explicitly allowed.

## Decisions

### 1. Two new artifact kinds and a quota-bounded asset table (migration `079_html_artifacts_and_assets`)

- `ARTIFACT_KINDS` gains `html_report` (visual/E2E evidence) and `html_decision` (a page that supports one owner decision), each `<= ARTIFACT_HTML_MAX_BYTES = 131_072` after redaction.
- `sh_artifact_asset`: `assetId TEXT PRIMARY KEY`, `artifactId TEXT NOT NULL`, `threadId TEXT NOT NULL`, `relKey TEXT NOT NULL`, `mimeType TEXT NOT NULL`, `caption TEXT`, `byteLength INTEGER NOT NULL`, `sha256 TEXT NOT NULL`, `contentBlob BLOB NOT NULL`, `createdAt INTEGER NOT NULL`, `UNIQUE (artifactId, relKey)`. Rows are immutable once written.
- V1 accepts raster images only (`image/png`, `image/webp`, `image/jpeg`), verified by magic bytes on both ends. Standalone SVG assets are rejected; inline `<svg>` inside the sandboxed HTML is fine.
- Quotas: `<= 256 KiB` per image, `<= 6` images per artifact, `<= 4 MiB` of images per Thread. Over quota, the image is dropped and listed as `omitted` in the manifest; the report itself is never failed.
- Retention: image rows of Threads archived for 7 days are pruned (and shown in Ops dry-run/prune), except rows referenced by an active share (`ADR-0019`: `revokedAt IS NULL AND expiresAt > now`). The `sh_artifact` row, summary and HTML stay.

### 2. Connector file ingestion with a separate upload channel

- `report` (both `apps/connector/src/mcp/report-server.mjs` and `apps/connector/src/ext/otto-pi.ts`) gains optional fields:
  - `htmlPath?: string` — worktree-relative path to a self-contained HTML file the worker wrote;
  - `htmlKind?: "html_report" | "html_decision"` (default `html_report`);
  - `screenshots?: Array<{ path: string; caption?: string }>` (`<= 6`);
  - `decisionOptions?: Array<{ id: string; label: string; summary?: string }>` (`2..6`, required for `html_decision`).
- On report settlement the Connector:
  1. validates each path with `isSafeRepoRelativePath()` plus `realpath` containment inside the worker's `cwd` (symlinks escaping the worktree are refused), checks size and magic bytes;
  2. redacts the HTML with `redactText()` and the Connector's `redactionSecrets()`, and rewrites `<img src>` values that match a `screenshots[]` path to the placeholder `./assets/<relKey>`;
  3. uploads the HTML and each image **one per frame** with a new bounded RPC `artifact_upload` → `artifact_upload_ack` (largest frame ≈ 342 KiB base64), outside the ordered `events` stream, **before** emitting the `report` event;
  4. emits `report` with a small `artifactManifest` (`artifactId`, `kind`, `sha256`, `relKeys`, captions, `decisionOptions`, `omitted[]`).
- Steward stores uploads in staging keyed by `(workerId, artifactId)` and binds them when the report reduces; unbound staging rows are pruned after 24 h. If the report is replayed after a Connector crash and some uploads never arrived, the manifest marks them `missing`; the report is still delivered.
- Uploads require a new `artifactUpload` capability in `HelloMessageSchema.capabilities`; older Connectors ignore the new report fields.

### 3. Cookie-blind, network-sealed preview routes

- `workspaceShell()` adds `frame-src 'self'`.
- New routes outside `/app/*`, so `web.ts`'s session gate is not involved: `GET /artifact-frame/:artifactId?exp=&sig=` and `GET /artifact-asset/:artifactId/:relKey?exp=&sig=`. `index.ts` routes them explicitly, behind per-IP edge rate limiting, and they never read cookies.
- Signed URLs come from a session-authenticated `GET /app/api/artifacts/:artifactId/frame-url`; the HMAC uses the deployment key and binds `(artifactId, exp)` for the frame and `(artifactId, relKey, exp)` for each asset; `exp <= 15 min`. The Workspace requests a fresh URL when it opens or reloads a frame.
- When serving the frame, Steward rewrites `./assets/<relKey>` to absolute signed asset URLs and sends:
  - `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src <origin>/artifact-asset/<artifactId>/ data:; font-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'`
  - `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
- The `null` origin cannot read cookies, storage or the parent DOM; `connect-src 'none'` and the narrow `img-src` path block exfiltration, including probes of other artifacts.

### 4. Decisions reuse the existing report-question card (no new action namespace)

- An `html_decision` is only valid on a report with `status: "needs_decision"`. Steward creates the usual report question card; its buttons are the `decisionOptions`, and the card shows an "Open page" control that embeds the frame.
- A tiny frozen bridge script injected by Steward lets elements with `data-otto-option="<id>"` post `{ type: "otto:artifact-choice", artifactId, optionId }`, and an annotation mode post `{ type: "otto:artifact-annotations", artifactId, notes: [{ selectorSummary, comment }] }` to the parent.
- The parent checks `event.source === iframe.contentWindow`, the schema and lengths, and that `optionId` is one of the card's options. A message only **pre-selects** the matching native button and attaches notes (`<= 2 KiB`) to the answer draft. Sending is always the existing card action on that card (`/app/api/actions` with its `cardMsgId`), so untrusted HTML can never trigger another card's action.
- The chosen option and notes reach the reporting worker through the existing report-answer path.

### 5. Otto decides when to produce these, and answers what it can

- **Reports are produced automatically.** Worker guidance and the recipe field `requireVisualReport` (`ADR-0020`) tell builders to attach an `html_report` with screenshots whenever a change touches UI or the task's contract lists a visual check. Steward links the page in the done notice (quiet tier); the owner does not need to ask.
- **Decision pages are for genuine owner decisions only.** Workers are told to use `html_decision` only where they would otherwise stop with `needs_decision`. During the existing question window (`QUESTION_WINDOW_MS`), Steward answers itself when the choice is within its authority, as it already does for text questions; only the rest reach the owner.
- **Gates can read reports.** Blind verifiers receive the `html_report` summary and manifest in their prompt, so a missing visual check under `requireVisualReport` is a gate finding, not an owner chore.

## Verification

- Connector tests: path containment and symlink refusal, magic-byte checks, quota → `omitted`, upload-before-report ordering, no oversized event under any input.
- Steward tests (`workerd` and Node): staging bind and 24 h prune, replay with `missing` assets, signature expiry and tampering, CSP headers, retention exemption for shared assets, rejection of an `html_decision` without `needs_decision` or options.
- UI checks (`node --check apps/steward/ui/*.js`, `ui-modules.test.ts`, `web-workspace.test.ts`, Playwright smoke): a forged `postMessage` from another frame or with an unknown option is ignored; selecting in the frame never sends without the native click.

## Consequences

- Trade-off pages and visual evidence are viewable in the Workspace on desktop and mobile without opening the worker's machine.
- Workers spend no tokens on HTML serialization; frame limits and event ordering are untouched; ledger growth is bounded per Thread and pruned after archive.
- Untrusted HTML runs in an opaque, network-sealed sandbox and can at most pre-select a button on its own card.
- Owners see fewer decisions: Otto attaches evidence by default and resolves in-authority choices itself.

## 增补（2026-12-28）

已验证光栅证据可在父页面以 SVG 标点、画框、画箭头并撤销。草稿绑定 artifactId、assetSha256、relKey、原图尺寸与归一化坐标，Owner 确认后才可返修。
