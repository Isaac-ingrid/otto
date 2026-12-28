// ADR-0019 Decision 4: Opt-in automatic sharing coordinator (`autoShare`) for clean artifacts
// on Threads with active PR watches or matching enabled outbound webhooks, plus flagged-scan
// owner fallback alerts and GitHub PR comment delivery.
import type { ServerKey } from "@isaac2ingrid/protocol";
import { ArtifactShareCapError, type ArtifactShareRow } from "./artifact-shares.ts";
import {
  AUTO_SHARE_MAX_ACTIVE,
  generateShareToken,
  isShareableArtifactKind,
  scanAndFreezeArtifactForShare,
  SHARE_TTL_MS,
  type ShareScanFinding,
} from "./artifact-share-scan.ts";
import type { Ledger } from "./ledger.ts";
import { parsePrUrl } from "./pr-evidence.ts";
import { sealSecret } from "./secretbox.ts";

export interface RecordedPrCommentDelivery {
  prUrl: string;
  body: string;
  artifactId: string;
  shareId: string;
}

export type AutoShareOutcome =
  | {
      action:
        | "disabled"
        | "skipped_kind"
        | "no_target"
        | "in_flight"
        | "already_shared"
        | "cap_reached"
        | "no_origin"
        | "no_key"
        | "delivery_failed";
    }
  | { action: "flagged_card"; findings: ShareScanFinding[] }
  | { action: "shared"; shareId: string; url: string; prCommentsPosted: number; webhookQueued: boolean };

export interface ArtifactAutoShareDeps {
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

export class ArtifactAutoShareCoordinator {
  private capturedPrComments: RecordedPrCommentDelivery[] | null = null;
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: ArtifactAutoShareDeps) {}

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }

  setPrCommentCaptureForTest(enabled: boolean): void {
    this.capturedPrComments = enabled ? [] : null;
  }

  recordedPrCommentsForTest(): RecordedPrCommentDelivery[] {
    return this.capturedPrComments ? [...this.capturedPrComments] : [];
  }

  /**
   * ADR-0019 Decision 4: Opt-in automatic sharing when a configured artifact kind lands on a
   * Thread with a deliverable PR watch or a matching enabled outbound webhook. Never publishes
   * flagged scans; falls back to a single owner card (unread + critical tier; external webhooks
   * strip preview snippet) instead. Never leaves an orphan active share if delivery fails.
   */
  async maybeAutoShareArtifact(
    artifactId: string,
    opts?: { originOverride?: string },
  ): Promise<AutoShareOutcome> {
    if (this.inFlight.has(artifactId)) {
      return { action: "in_flight" };
    }
    this.inFlight.add(artifactId);
    try {
      const policy = this.deps.ledger.artifactShares.getAutoSharePolicy();
      if (!policy.enabled) return { action: "disabled" };

      const artifact = this.deps.ledger.artifacts.get(artifactId);
      if (!artifact || artifact.metadata?.internalConsult || !isShareableArtifactKind(artifact.kind) || !policy.kinds.includes(artifact.kind)) {
        return { action: "skipped_kind" };
      }

      const activePrWatches = policy.targets.includes("pr_comment")
        ? this.deps.listActivePrWatchesForThread(artifact.threadId)
        : [];
      const hasPrCredential = this.capturedPrComments !== null || Boolean(this.deps.githubWriteToken()?.trim());
      let deliverablePrWatches = activePrWatches;
      if (activePrWatches.length > 0 && !hasPrCredential) {
        this.deps.logChannel(
          "auto_share_pr_comment_no_token",
          `artifact=${artifact.artifactId} watches=${activePrWatches.length}`,
        );
        deliverablePrWatches = [];
      }

      const hasWebhookTarget =
        policy.targets.includes("outbound_webhook") &&
        this.deps.hasMatchingOutboundWebhooks(artifact.threadId);
      if (deliverablePrWatches.length === 0 && !hasWebhookTarget) {
        return { action: "no_target" };
      }

      const now = this.nowMs();
      if (this.deps.ledger.artifactShares.findActiveAutoForArtifact(artifactId, now)) {
        return { action: "already_shared" };
      }
      const notifyCapReachedOnce = async () => {
        const dayKey = new Date(now).toISOString().slice(0, 10);
        this.deps.enqueueOutbound({
          id: `autoshare-cap:${dayKey}`,
          kind: "card",
          to: "owner",
          threadId: artifact.threadId,
          urgency: "quiet",
          card: {
            text: `自动分享有效外链已达上限（${AUTO_SHARE_MAX_ACTIVE}/${AUTO_SHARE_MAX_ACTIVE}），本次产物（${artifact.artifactId}）未自动发布。请在工作台「设置 → 分享与通知」撤销旧链接后恢复。`,
          },
        });
        await this.deps.deliverOutbound().catch(() => undefined);
      };
      if (this.deps.ledger.artifactShares.countActiveAuto(now) >= AUTO_SHARE_MAX_ACTIVE) {
        this.deps.logChannel("auto_share_cap_reached", `artifact=${artifactId} cap=${AUTO_SHARE_MAX_ACTIVE}`);
        await notifyCapReachedOnce();
        return { action: "cap_reached" };
      }

      const machines = this.deps.ledger.machines.list();
      const assetMetas = this.deps.ledger.artifacts.listAssets(artifact.artifactId);
      const scan = scanAndFreezeArtifactForShare({
        artifact,
        includeAssets: false,
        assetMetas,
        machineNames: machines.map((m) => m.name),
        deviceIds: machines.map((m) => m.deviceId),
        nowMs: now,
      });

      if (scan.status === "flagged") {
        const findingSummary = scan.findings.map((f) => `${f.category}×${f.count}`).join("、");
        const snippet = scan.previewText.replace(/\s+/g, " ").trim().slice(0, 220);
        // Mark Thread unread so the owner always sees the intercepted share in Workspace and
        // quiet-hours flushing never discards it (`shareflagged:` is also in CRITICAL_OUTBOUND_PREFIXES,
        // while external webhooks strip the `脱敏预览摘录：` line so previews never leave Workspace).
        this.deps.ledger.threads.markUnread(artifact.threadId);
        this.deps.enqueueOutbound({
          id: `shareflagged:${artifact.artifactId}`,
          kind: "card",
          to: "owner",
          threadId: artifact.threadId,
          urgency: "push",
          card: {
            text: [
              `⚠️ 自动分享已拦截（${artifact.kind}：${artifact.artifactId}）`,
              `发布前扫描命中高风险敏感模式：${findingSummary}，未生成公开外链。`,
              snippet ? `脱敏预览摘录：${snippet}` : "",
              `如需分享，请在工作台「事项详情 → 产物 → 分享」中核对脱敏预览并通过近期强认证确认发布。`,
            ]
              .filter(Boolean)
              .join("\n"),
          },
        });
        this.deps.logChannel("auto_share_flagged", `artifact=${artifact.artifactId} findings=${findingSummary}`);
        await this.deps.deliverOutbound();
        this.deps.notifyWorkspaces();
        return { action: "flagged_card", findings: scan.findings };
      }

      const origin = opts?.originOverride ?? this.deps.deployOrigin();
      if (!origin) {
        this.deps.logChannel("auto_share_no_origin", `artifact=${artifact.artifactId}`);
        return { action: "no_origin" };
      }
      const keys = await this.deps.serverKeys();
      const primary = keys[0];
      if (!primary) return { action: "no_key" };

      const rawToken = generateShareToken();
      const tokenEnc = await sealSecret(primary, rawToken);
      let row: ArtifactShareRow;
      try {
        row = this.deps.ledger.artifactShares.create({
          artifactId: artifact.artifactId,
          threadId: artifact.threadId,
          rawToken,
          tokenEnc,
          snapshot: scan.snapshot,
          includeAssets: false,
          origin: "auto",
          expiresAt: now + SHARE_TTL_MS[policy.ttl],
          nowMs: now,
        });
      } catch (err) {
        if (err instanceof ArtifactShareCapError) {
          this.deps.logChannel("auto_share_cap_reached", `artifact=${artifactId} cap=${AUTO_SHARE_MAX_ACTIVE}`);
          await notifyCapReachedOnce();
          return { action: "cap_reached" };
        }
        throw err;
      }

      const shareUrl = `${origin}/s/${rawToken}`;

      let prCommentsPosted = 0;
      let webhookQueued = false;
      try {
        if (deliverablePrWatches.length > 0) {
          const commentBody = [
            `### Otto Read-Only Artifact (${artifact.kind})`,
            "",
            scan.snapshot.summary,
            "",
            `- Read-only link (expires in ${policy.ttl}): ${shareUrl}`,
          ].join("\n");
          for (const watch of deliverablePrWatches) {
            const posted = await this.postGithubPrComment(watch.url, commentBody, artifact.artifactId, row.shareId);
            if (posted) prCommentsPosted += 1;
          }
        }

        if (hasWebhookTarget) {
          // ADR-0019 Decision 4 + Review UX #10: mark outbound auto-share explicitly `quiet`.
          this.deps.enqueueOutbound({
            id: `autoshare:webhook:${artifact.artifactId}`,
            kind: "card",
            to: "owner",
            threadId: artifact.threadId,
            urgency: "quiet",
            card: {
              text: [
                `🔗 只读产物外链已自动生成（${artifact.kind} · 有效期 ${policy.ttl}）`,
                scan.snapshot.summary,
                `只读链接：${shareUrl}`,
              ].join("\n"),
            },
          });
          webhookQueued = true;
          await this.deps.deliverOutbound();
        }
      } catch (err) {
        if (!webhookQueued && prCommentsPosted === 0) {
          this.deps.ledger.artifactShares.revoke(row.shareId, this.nowMs());
          this.deps.logChannel(
            "auto_share_delivery_failed_revoked",
            `${row.shareId} artifact=${artifact.artifactId} err=${err instanceof Error ? err.message : String(err)}`,
          );
          this.deps.notifyWorkspaces();
          return { action: "delivery_failed" };
        }
        this.deps.logChannel(
          "auto_share_partial_delivery_error",
          `${row.shareId} artifact=${artifact.artifactId} prComments=${prCommentsPosted} webhookQueued=${webhookQueued} err=${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Never leave an orphan active public share consuming the 20-link cap if zero targets succeeded.
      if (!webhookQueued && prCommentsPosted === 0) {
        this.deps.ledger.artifactShares.revoke(row.shareId, this.nowMs());
        this.deps.logChannel("auto_share_delivery_failed_revoked", `${row.shareId} artifact=${artifact.artifactId}`);
        this.deps.notifyWorkspaces();
        return { action: "delivery_failed" };
      }

      this.deps.ledger.timeline.add(
        artifact.threadId,
        "note",
        `已自动生成只读产物外链（${artifact.kind}，有效期 ${policy.ttl}）`,
        { artifactId: artifact.artifactId, shareId: row.shareId, autoShare: true },
      );
      this.deps.logChannel(
        "artifact_share_created",
        `${row.shareId} artifact=${artifact.artifactId} kind=${artifact.kind} ttl=${policy.ttl} status=clean origin=auto`,
      );

      this.deps.notifyWorkspaces();
      return { action: "shared", shareId: row.shareId, url: shareUrl, prCommentsPosted, webhookQueued };
    } finally {
      this.inFlight.delete(artifactId);
    }
  }

  private async postGithubPrComment(
    prUrl: string,
    body: string,
    artifactId: string,
    shareId: string,
  ): Promise<boolean> {
    if (this.capturedPrComments) {
      this.capturedPrComments.push({ prUrl, body, artifactId, shareId });
      return true;
    }
    const target = parsePrUrl(prUrl);
    if (!target) return false;
    const token = this.deps.githubWriteToken()?.trim();
    if (!token) {
      this.deps.logChannel("auto_share_pr_comment_no_token", `${shareId} ${prUrl}`);
      return false;
    }
    const fetchFn = this.deps.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const apiUrl = `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/issues/${target.number}/comments`;
      const res = await fetchFn(apiUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": "Otto-Steward/1.0",
          "x-github-api-version": "2022-11-28",
        },
        body: JSON.stringify({ body }),
        redirect: "error",
        signal: controller.signal,
      });
      await res.body?.cancel();
      if (!res.ok) {
        this.deps.logChannel("auto_share_pr_comment_failed", `${shareId} status=${res.status}`);
        return false;
      }
      return true;
    } catch (err) {
      this.deps.logChannel(
        "auto_share_pr_comment_failed",
        `${shareId} ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
