import { createHash } from "node:crypto";
import type { MediaReceipt } from "@isaac2ingrid/protocol";
import type { Ledger } from "../src/ledger.ts";

export const artifactId = "art_evidence",
  workerId = "w_evidence",
  threadId = "t_evidence",
  relKey = "frame.png";
export const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function startEvidence(l: Ledger, deviceId = "device") {
  l.threads.create({ threadId, title: "Evidence", goal: "review" });
  l.workers.register({
    workerId,
    threadId,
    deviceId,
    repoId: "repo",
    agent: "pi",
    mode: "write",
    cmdId: "cmd_evidence",
  });
}
export function bindEvidence(l: Ledger, video?: MediaReceipt, raster = png) {
  const html = Buffer.from('<html><body>Review <img src="./assets/frame.png"></body></html>');
  const common = { artifactId, workerId, threadId };
  l.artifacts.stageUpload({
    ...common,
    itemKind: "html",
    artifactKind: "html_report",
    mimeType: "text/html",
    byteLength: html.length,
    sha256: digest(html),
    contentBase64: html.toString("base64"),
  });
  const bytes = Buffer.from(raster, "base64");
  l.artifacts.stageUpload({
    ...common,
    itemKind: "asset",
    relKey,
    mimeType: "image/png",
    byteLength: bytes.length,
    sha256: digest(bytes),
    contentBase64: raster,
  });
  return l.artifacts.bindStagedReportArtifact({
    workerId,
    threadId,
    status: "done",
    summary: "Evidence",
    manifest: {
      artifactId,
      kind: "html_report",
      sha256: digest(html),
      relKeys: [relKey],
      captions: { [relKey]: "Frame" },
      keyframes: { [relKey]: 250 },
      video,
      omitted: [],
    },
  });
}
