import { createHash } from "node:crypto";
import { MediaReceiptSchema, type MediaReceipt } from "@isaac2ingrid/protocol";
export type MediaUploader=(input:{workerId:string;artifactId:string;bytes:Buffer;durationMs:number;mimeType:string})=>Promise<MediaReceipt|null>;
// ADR-0017 Decision 2: Single-frame `artifact_upload` -> `artifact_upload_ack` relay strictly
// prior to emitting `report`, with HTML fail-fast and offline startup-replay queueing.
import type {
  ArtifactManifest,
  ArtifactOmittedReason,
  ArtifactUploadAckMessage,
  ArtifactUploadMessage,
} from "@isaac2ingrid/protocol";
import type { ReportPayload } from "./agent.ts";
import {
  buildArtifactManifest,
  prepareReportArtifacts,
  pushOmitted,
  rewriteHtmlScreenshotSources,
  stripLocalReportArtifactInputs,
} from "./artifact-ingest.ts";

export { rewriteHtmlScreenshotSources, stripLocalReportArtifactInputs };

export type ArtifactUploadFramePayload = Omit<ArtifactUploadMessage, "t" | "id">;

export type ArtifactUploadTransportResult =
  | ArtifactUploadAckMessage
  | { ok: false; code: "offline" | "timeout" | "unsupported"; message?: string };

export type ArtifactUploaderFn = (
  item: ArtifactUploadFramePayload,
) => Promise<ArtifactUploadTransportResult>;

export interface QueuedArtifactUploadBatch {
  workerId: string;
  artifactId: string;
  frames: ArtifactUploadFramePayload[];
  retries?: number;
}

function mapAckErrorToOmittedReason(code: string): ArtifactOmittedReason {
  if (code === "over_thread_quota") return "over_thread_quota";
  if (code === "over_count_limit") return "over_count_limit";
  if (code === "too_large") return "too_large";
  if (code === "invalid_magic") return "invalid_magic";
  return "upload_failed";
}

export type ReplayArtifactBatchOutcome =
  | { ok: true }
  | { ok: false; retryable: boolean; code: string };

/**
 * Replays one offline-queued `[htmlFrame, ...assetFrames]` batch after WebSocket welcome
 * strictly before `EventLog` flushes the corresponding `report` event. Short-circuits on
 * HTML upload failure so we never stall uploading orphaned screenshots, and distinguishes
 * transient transport failures (`offline`/`timeout`) from permanent rejections.
 */
export async function replayArtifactUploadBatchDetailed(
  batch: QueuedArtifactUploadBatch,
  upload: ArtifactUploaderFn,
): Promise<ReplayArtifactBatchOutcome> {
  while (batch.frames.length > 0) {
    const frame = batch.frames[0]!;
    const ack = await upload(frame);
    if (ack.ok) {
      // Trim succeeded frame immediately so retries on a later asset never re-upload earlier frames.
      batch.frames.shift();
      continue;
    }
    if (frame.itemKind === "html") {
      return {
        ok: false,
        retryable: ack.code === "offline" || ack.code === "timeout",
        code: ack.code,
      };
    }
    if (ack.code === "offline" || ack.code === "timeout" || ack.code === "unsupported") {
      return {
        ok: false,
        retryable: ack.code === "offline" || ack.code === "timeout",
        code: ack.code,
      };
    }
    // Non-transport asset rejection (too_large / invalid_magic / over_count_limit): skip this asset frame.
    batch.frames.shift();
  }
  return { ok: true };
}

export async function replayArtifactUploadBatch(
  batch: QueuedArtifactUploadBatch,
  upload: ArtifactUploaderFn,
): Promise<boolean> {
  return (await replayArtifactUploadBatchDetailed(batch, upload)).ok;
}

export async function ingestAndUploadReportArtifacts(args: {
  workerId: string;
  cwd: string | null | undefined;
  report: ReportPayload;
  secrets?: Iterable<string>;
  upload?: ArtifactUploaderFn;
  uploadMedia?: MediaUploader;
  onOfflineQueue?: (batch: QueuedArtifactUploadBatch) => void;
  artifactId?: string;
}): Promise<{ wireReport: Record<string, unknown>; artifactManifest?: ArtifactManifest }> {
  const { workerId, cwd, report } = args;
  const secrets = [...(args.secrets ?? [])];
  const wireReport = stripLocalReportArtifactInputs(report);

  const prepared = prepareReportArtifacts({
    cwd,
    report,
    secrets,
    artifactId: args.artifactId,
  });
  if (!prepared) return { wireReport };

  const { artifactId, kind, htmlBytes, htmlSha256, assets, decisionOptions, omitted, rejectedReason } = prepared;

  // If HTML was invalid/omitted, never upload dangling raster blobs.
  if (!htmlBytes || !htmlSha256) {
    const manifest = buildArtifactManifest({
      artifactId,
      kind,
      sha256: null,
      decisionOptions,
      omitted,
      rejectedReason,
    });
    return { wireReport: { ...wireReport, artifactManifest: manifest }, artifactManifest: manifest };
  }

  const htmlFrame: ArtifactUploadFramePayload = {
    workerId,
    artifactId,
    itemKind: "html",
    artifactKind: kind,
    mimeType: "text/html",
    byteLength: htmlBytes.byteLength,
    sha256: htmlSha256,
    contentBase64: htmlBytes.toString("base64"),
  };
  const assetFrames: Array<{ asset: (typeof assets)[number]; frame: ArtifactUploadFramePayload }> = assets.map((asset) => ({
    asset,
    frame: {
      workerId,
      artifactId,
      itemKind: "asset",
      relKey: asset.relKey,
      mimeType: asset.mimeType,
      ...(asset.caption ? { caption: asset.caption } : {}),
      byteLength: asset.byteLength,
      sha256: asset.sha256,
      contentBase64: asset.bytes.toString("base64"),
    },
  }));

  const relKeys: string[] = [];
  const captions: Record<string, string> = {};

  if (args.upload) {
    const htmlAck = await args.upload(htmlFrame);
    if (!htmlAck.ok) {
      // Offline replay queue (e.g. startup crash recovery before client.start() connects):
      // preserve prepared frames to flush on `welcome` strictly before EventLog replays `report`.
      if (htmlAck.code === "offline" && args.onOfflineQueue) {
        args.onOfflineQueue({
          workerId,
          artifactId,
          frames: [htmlFrame, ...assetFrames.map((a) => a.frame)],
        });
        for (const { asset } of assetFrames) {
          relKeys.push(asset.relKey);
          if (asset.caption) captions[asset.relKey] = asset.caption;
        }
      } else {
        // Short-circuit immediately on any HTML upload failure (timeout, unsupported old Steward,
        // too_large, offline without queue, or server error) — never loop through 6 screenshots.
        pushOmitted(omitted, {
          path: report.htmlPath ?? `<${kind}>`,
          reason: htmlAck.code === "too_large" ? "too_large" : "upload_failed",
          byteLength: htmlBytes.byteLength,
          detail: htmlAck.message ?? htmlAck.code,
        });
        const manifest = buildArtifactManifest({
          artifactId,
          kind,
          sha256: null,
          decisionOptions,
          omitted,
          ...(kind === "html_decision" ? { rejectedReason: "html_decision upload failed" } : {}),
        });
        return { wireReport: { ...wireReport, artifactManifest: manifest }, artifactManifest: manifest };
      }
    } else {
      for (let i = 0; i < assetFrames.length; i++) {
        const { asset, frame } = assetFrames[i]!;
        const ack = await args.upload(frame);
        if (!ack.ok) {
          if (ack.code === "offline" && args.onOfflineQueue) {
            args.onOfflineQueue({
              workerId,
              artifactId,
              frames: [htmlFrame, ...assetFrames.slice(i).map((a) => a.frame)],
            });
            for (let j = i; j < assetFrames.length; j++) {
              const rem = assetFrames[j]!.asset;
              relKeys.push(rem.relKey);
              if (rem.caption) captions[rem.relKey] = rem.caption;
            }
            break;
          }
          pushOmitted(omitted, {
            path: asset.originalPath,
            reason: mapAckErrorToOmittedReason(ack.code),
            byteLength: asset.byteLength,
            detail: ack.message ?? ack.code,
          });
          // Short-circuit remaining screenshots on transport-level failure.
          if (ack.code === "timeout" || ack.code === "offline" || ack.code === "unsupported") {
            for (let j = i + 1; j < assetFrames.length; j++) {
              const rem = assetFrames[j]!.asset;
              pushOmitted(omitted, {
                path: rem.originalPath,
                reason: "upload_failed",
                byteLength: rem.byteLength,
                detail: ack.code,
              });
            }
            break;
          }
          continue;
        }
        relKeys.push(asset.relKey);
        if (asset.caption) captions[asset.relKey] = asset.caption;
      }
    }
  } else {
    for (const { asset } of assetFrames) {
      relKeys.push(asset.relKey);
      if (asset.caption) captions[asset.relKey] = asset.caption;
    }
  }

  const manifest = buildArtifactManifest({
    artifactId,
    kind,
    sha256: htmlSha256,
    byteLength: htmlBytes.byteLength,
    relKeys,
    captions,
    decisionOptions,
    omitted,
  });
  const frames=assets.filter(a=>a.timestampMs!==undefined && relKeys.includes(a.relKey));
  if(frames.length) manifest.keyframes=Object.fromEntries(frames.map(a=>[a.relKey,a.timestampMs!]));
  if(prepared.video) {
    const video=prepared.video;
    let receipt:MediaReceipt|null=null;
    try {
      const result=MediaReceiptSchema.safeParse(await args.uploadMedia?.({workerId,artifactId,...video}));
      if(result.success) receipt=result.data;
    } catch { /* Optional evidence never blocks a report. */ }
    if(receipt && receipt.sha256===createHash("sha256").update(video.bytes).digest("hex") &&
      receipt.byteLength===video.bytes.length && receipt.durationMs===video.durationMs && receipt.mimeType===video.mimeType)
      manifest.video=receipt;
    else pushOmitted(omitted,{path:"<video>",reason:"upload_failed",detail:"mediaUpload unavailable or refused, using available keyframes"});
  }
  return {
    wireReport: { ...wireReport, artifactManifest: manifest },
    artifactManifest: manifest,
  };
}
