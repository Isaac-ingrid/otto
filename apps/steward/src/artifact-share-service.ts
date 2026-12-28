// ADR-0019 Decisions 1–3: Artifact share management (owner create/preview/list/revoke with
// secretbox token sealing) and cookie-blind public `/s/:token` & `/s/:token/assets/:relKey` delivery.
// Decision 4 automatic sharing lives in `artifact-auto-share.ts`.
import { freezeCopies, frozenAsset } from "./share-raster.ts";
import type { ServerKey } from "@isaac2ingrid/protocol";
import {
  ArtifactAutoShareCoordinator,
  type AutoShareOutcome,
  type RecordedPrCommentDelivery,
} from "./artifact-auto-share.ts";
import type { ArtifactShareOrigin, ArtifactShareRow } from "./artifact-shares.ts";
import {
  buildShareNotFoundResponse,
  buildSharedAssetHeaders,
  parsePublicSharePath,
  renderSharedHtmlArtifactResponse,
  renderSharedTextArtifactResponse,
} from "./artifact-share-render.ts";
import {
  AUTO_SHARE_MAX_ACTIVE,
  DEFAULT_SHARE_TTL,
  generateShareToken,
  isShareableArtifactKind,
  isShareTtlKey,
  unsafeFrozenContent, scanAndFreezeArtifactForShare,
  SHARE_ID_RE,
  SHARE_TTL_MS,
  type ShareScanFinding,
  type ShareTtlKey,
} from "./artifact-share-scan.ts";
import type { Ledger } from "./ledger.ts";
import { openSecret, sealSecret } from "./secretbox.ts";
import { WorkspaceError } from "./workspace.ts";

export type { AutoShareOutcome, RecordedPrCommentDelivery };

export interface ArtifactShareView {
  shareId: string;
  artifactId: string;
  threadId: string;
  kind: string;
  title: string;
  includeAssets: boolean;
  origin: ArtifactShareOrigin;
  url: string | null;
  expiresAt: number;
  viewCount: number;
  lastViewedAt: number | null;
  revokedAt: number | null;
  createdAt: number;
  active: boolean;
  redactedHighRisk: boolean;
}

export type CreateOwnerShareResult =
  | {
      ok: true;
      status: "clean" | "flagged";
      share: ArtifactShareView;
    }
  | {
      ok: false;
      status: "flagged";
      requiresConfirmation: true;
      requiresReauth: boolean;
      findings: ShareScanFinding[];
      preview: string;
    };

export interface ArtifactShareServiceDeps {
  ledger: Ledger;
  serverKeys: () => Promise<ServerKey[]>;
  deployOrigin: () => string | null;
  githubWriteToken: () => string | undefined;
  listActivePrWatchesForThread: (threadId: string) => Array<{ id: string; url: string }>;
  hasMatchingOutboundWebhooks: (threadId: string) => boolean;
  enqueueOutbound: (input: {
    id: string;
    kind: "card";
    to: string;
    threadId: string;
    urgency: "push" | "quiet";
    card: { text: string };
  }) => void;
  deliverOutbound: () => Promise<void>;
  notifyWorkspaces: () => void;
  logChannel: (reason: string, detail: string) => void;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

function extractSnapshotMeta(row: ArtifactShareRow): { kind: string; title: string; redactedHighRisk: boolean } {
  try {
    const parsed = JSON.parse(row.frozenSnapshotJson) as {
      kind?: unknown;
      title?: unknown;
      redactedHighRisk?: unknown;
    };
    return {
      kind: typeof parsed.kind === "string" ? parsed.kind : "artifact",
      title: typeof parsed.title === "string" ? parsed.title : (row.titleOverride ?? row.artifactId),
      redactedHighRisk: parsed.redactedHighRisk === true,
    };
  } catch {
    return { kind: "artifact", title: row.titleOverride ?? row.artifactId, redactedHighRisk: false };
  }
}

export class ArtifactShareService {
  private readonly autoShare: ArtifactAutoShareCoordinator;

  constructor(private readonly deps: ArtifactShareServiceDeps) {
    this.autoShare = new ArtifactAutoShareCoordinator(deps);
  }

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }

  setPrCommentCaptureForTest(enabled: boolean): void {
    this.autoShare.setPrCommentCaptureForTest(enabled);
  }

  recordedPrCommentsForTest(): RecordedPrCommentDelivery[] {
    return this.autoShare.recordedPrCommentsForTest();
  }

  maybeAutoShareArtifact(artifactId: string, opts?: { originOverride?: string }): Promise<AutoShareOutcome> {
    return this.autoShare.maybeAutoShareArtifact(artifactId, opts);
  }

  private async toView(row: ArtifactShareRow, origin: string | null, keys: ServerKey[], nowMs: number): Promise<ArtifactShareView> {
    let url: string | null = null;
    if (origin && keys.length > 0) {
      try {
        const opened = await openSecret(keys, row.tokenEnc);
        if (opened?.text) {
          url = `${origin}/s/${opened.text}`;
          if (keys[0] && opened.keyId !== keys[0].id) {
            try {
              const resealed = await sealSecret(keys[0], opened.text);
              this.deps.ledger.artifactShares.updateTokenEnc(row.shareId, resealed);
            } catch (resealErr) {
              this.deps.logChannel(
                "artifact_share_reseal_failed",
                `${row.shareId} err=${resealErr instanceof Error ? resealErr.message : String(resealErr)}`,
              );
            }
          }
        }
      } catch {
        url = null;
      }
    }
    const meta = extractSnapshotMeta(row);
    return {
      shareId: row.shareId,
      artifactId: row.artifactId,
      threadId: row.threadId,
      kind: meta.kind,
      title: meta.title,
      includeAssets: row.includeAssets,
      origin: row.origin,
      url,
      expiresAt: row.expiresAt,
      viewCount: row.viewCount,
      lastViewedAt: row.lastViewedAt,
      revokedAt: row.revokedAt,
      createdAt: row.createdAt,
      active: row.revokedAt === null && row.expiresAt > nowMs,
      redactedHighRisk: meta.redactedHighRisk,
    };
  }

  /** Public cookie-blind handler for `GET /s/:token` and `GET /s/:token/assets/:relKey`. */
  async handlePublicRequest(url: URL): Promise<Response> {
    const parsed = parsePublicSharePath(url.pathname);
    if (!parsed) return buildShareNotFoundResponse();

    const now = this.nowMs();
    if (parsed.kind === "asset") {
      const active = this.deps.ledger.artifactShares.findActiveByToken(parsed.token, now);
      if (!active || !active.row.includeAssets) return buildShareNotFoundResponse();
      if (!active.snapshot.assets.some((a) => a.relKey === parsed.relKey)) return buildShareNotFoundResponse();
      const asset = frozenAsset(this.deps.ledger,active.row,active.snapshot,parsed.relKey);
      if (!asset) return buildShareNotFoundResponse();
      const body = new Uint8Array(asset.bytes.byteLength);
      body.set(asset.bytes);
      return new Response(body, {
        status: 200,
        headers: buildSharedAssetHeaders(asset.mimeType),
      });
    }

    const active = this.deps.ledger.artifactShares.findActiveByToken(parsed.token, now);
    if (!active) return buildShareNotFoundResponse();

    this.deps.ledger.artifactShares.recordViewThrottled(
      active.row.shareId,
      now,
      active.row.lastViewedAt,
    );
    const origin = this.deps.deployOrigin() ?? url.origin;
    if (active.snapshot.kind === "html_report" || active.snapshot.kind === "html_decision") {
      return renderSharedHtmlArtifactResponse({
        snapshot: active.snapshot,
        includeAssets: active.row.includeAssets,
        origin,
        token: parsed.token,
        expiresAt: active.row.expiresAt,
      });
    }
    return renderSharedTextArtifactResponse({
      snapshot: active.snapshot,
      origin,
      token: parsed.token,
      expiresAt: active.row.expiresAt,
    });
  }

  async createOwnerShare(args: {
    artifactId: string;
    ttl?: unknown;
    titleOverride?: unknown;
    includeAssets?: unknown;
    excludedRelKeys?: unknown;
    copies?: unknown;
    confirmHighRiskRedaction?: unknown;
    recentAuth: boolean;
    requestOrigin: string;
  }): Promise<CreateOwnerShareResult> {
    const artifact = this.deps.ledger.artifacts.get(args.artifactId);
    if (!artifact) throw new WorkspaceError("artifact_not_found", 404);
    if (!isShareableArtifactKind(artifact.kind)) {
      throw new WorkspaceError("artifact_not_shareable", 400);
    }

    const ttl: ShareTtlKey = args.ttl === undefined ? DEFAULT_SHARE_TTL : (args.ttl as ShareTtlKey);
    if (!isShareTtlKey(ttl)) {
      throw new WorkspaceError("invalid_ttl", 400);
    }

    let rawTitleOverride: string | null = null;
    if (args.titleOverride !== undefined && args.titleOverride !== null && args.titleOverride !== "") {
      if (typeof args.titleOverride !== "string" || args.titleOverride.trim().length > 120) {
        throw new WorkspaceError("bad_request", 400);
      }
      rawTitleOverride = args.titleOverride.trim();
    }

    if (args.includeAssets !== undefined && typeof args.includeAssets !== "boolean") {
      throw new WorkspaceError("bad_request", 400);
    }
    const includeAssets = args.includeAssets === true;
    const confirmHighRisk = args.confirmHighRiskRedaction === true;

    const now = this.nowMs();
    const machines = this.deps.ledger.machines.list();
    const assetMetas = this.deps.ledger.artifacts.listAssets(artifact.artifactId);
    const excluded = args.excludedRelKeys === undefined ? [] : args.excludedRelKeys;
    if (!Array.isArray(excluded) || excluded.length > assetMetas.length ||
        excluded.some(key => typeof key !== "string" || !assetMetas.some(a => a.relKey === key)))
      throw new WorkspaceError("bad_request", 400);
    const scan = scanAndFreezeArtifactForShare({
      excludedRelKeys: excluded,
      artifact,
      titleOverride: rawTitleOverride,
      includeAssets,
      assetMetas,
      machineNames: machines.map((m) => m.name),
      deviceIds: machines.map((m) => m.deviceId),
      nowMs: now,
    });

    if (scan.ambiguousMedia || unsafeFrozenContent(scan.snapshot.content)) throw new WorkspaceError("embedded_media",400);
    const copies=freezeCopies(this.deps.ledger,scan.snapshot,args.copies ?? []);
    if (scan.status === "flagged") {
      if (!confirmHighRisk) {
        return {
          ok: false,
          status: "flagged",
          requiresConfirmation: true,
          requiresReauth: !args.recentAuth,
          findings: scan.findings,
          preview: scan.previewText,
        };
      }
      if (!args.recentAuth) {
        throw new WorkspaceError("reauth_required", 403);
      }
    }

    const keys = await this.deps.serverKeys();
    const primary = keys[0];
    if (!primary) throw new WorkspaceError("server_key_unavailable", 503);

    const rawToken = generateShareToken();
    const tokenEnc = await sealSecret(primary, rawToken);
    // Persist the redacted title so the Workspace row matches the frozen public snapshot verbatim.
    const row = this.deps.ledger.artifactShares.create({
      artifactId: artifact.artifactId,
      threadId: artifact.threadId,
      rawToken,
      tokenEnc,
      titleOverride: rawTitleOverride ? scan.snapshot.title : null,
      snapshot: scan.snapshot,
      copies,
      includeAssets,
      origin: "owner",
      expiresAt: now + SHARE_TTL_MS[ttl],
      nowMs: now,
    });

    const canonicalOrigin = this.deps.deployOrigin() ?? args.requestOrigin;
    this.deps.logChannel(
      "artifact_share_created",
      `${row.shareId} artifact=${artifact.artifactId} kind=${artifact.kind} ttl=${ttl} status=${scan.status} origin=owner`,
    );
    const view = await this.toView(row, canonicalOrigin, keys, now);
    return { ok: true, status: scan.status, share: view };
  }

  async listShares(args: {
    artifactId?: string;
    threadId?: string;
    requestOrigin: string;
  }): Promise<{ shares: ArtifactShareView[]; activeAutoCount: number; maxAutoActive: number }> {
    const now = this.nowMs();
    const keys = await this.deps.serverKeys();
    const origin = this.deps.deployOrigin() ?? args.requestOrigin;
    const rows = this.deps.ledger.artifactShares.list({
      ...(args.artifactId ? { artifactId: args.artifactId } : {}),
      ...(args.threadId ? { threadId: args.threadId } : {}),
      nowMs: now,
    });
    const shares = await Promise.all(rows.map((r) => this.toView(r, origin, keys, now)));
    return {
      shares,
      activeAutoCount: this.deps.ledger.artifactShares.countActiveAuto(now),
      maxAutoActive: AUTO_SHARE_MAX_ACTIVE,
    };
  }

  async revokeShare(shareId: string, requestOrigin: string): Promise<{
    found: boolean;
    revoked: boolean;
    alreadyRevoked: boolean;
    share: ArtifactShareView | null;
  }> {
    if (!SHARE_ID_RE.test(shareId)) {
      throw new WorkspaceError("bad_request", 400);
    }
    const now = this.nowMs();
    const outcome = this.deps.ledger.artifactShares.revoke(shareId, now);
    if (!outcome.found || !outcome.row) {
      return { found: false, revoked: false, alreadyRevoked: false, share: null };
    }
    if (outcome.revoked) {
      this.deps.logChannel("artifact_share_revoked", `${shareId} artifact=${outcome.row.artifactId}`);
    }
    const keys = await this.deps.serverKeys();
    const origin = this.deps.deployOrigin() ?? requestOrigin;
    const view = await this.toView(outcome.row, origin, keys, now);
    return {
      found: true,
      revoked: outcome.revoked,
      alreadyRevoked: outcome.alreadyRevoked,
      share: view,
    };
  }
}
