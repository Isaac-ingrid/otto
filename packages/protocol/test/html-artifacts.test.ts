import { describe, expect, it } from "vitest";
import {
  ARTIFACT_ASSET_MAX_BYTES,
  ARTIFACT_HTML_MAX_BYTES,
  ArtifactManifestSchema,
  ArtifactUploadAckMessageSchema,
  ArtifactUploadMessageSchema,
  HelloMessageSchema,
  WorkerContractSchema,
  detectRasterImageMime,
} from "../src/index.ts";

describe("ADR-0017 protocol schemas and raster magic-byte detection", () => {
  it("detectRasterImageMime accepts PNG, JPEG, WebP and rejects SVG, GIF, HTML, and truncated inputs", () => {
    expect(detectRasterImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(detectRasterImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(
      detectRasterImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])),
    ).toBe("image/webp");
    expect(detectRasterImageMime(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
    expect(detectRasterImageMime(new TextEncoder().encode("GIF89a......"))).toBeNull();
    expect(detectRasterImageMime(new TextEncoder().encode("<!doctype html>"))).toBeNull();
    expect(detectRasterImageMime(new Uint8Array([0x89, 0x50, 0x4e]))).toBeNull();
    expect(detectRasterImageMime(new Uint8Array([0xff, 0xd8]))).toBeNull();
    expect(detectRasterImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46]))).toBeNull();
  });

  it("enforces ArtifactUploadMessageSchema superRefine constraints for html vs asset frames", () => {
    const validSha = "a".repeat(64);
    expect(
      ArtifactUploadMessageSchema.safeParse({
        t: "artifact_upload",
        id: "up_1",
        workerId: "w_1",
        artifactId: "art_01TEST0001",
        itemKind: "html",
        artifactKind: "html_report",
        mimeType: "text/html",
        byteLength: 100,
        sha256: validSha,
        contentBase64: "PGh0bWw+PC9odG1sPg==",
      }).success,
    ).toBe(true);

    // HTML exceeding 128 KiB rejected
    expect(
      ArtifactUploadMessageSchema.safeParse({
        t: "artifact_upload",
        id: "up_2",
        workerId: "w_1",
        artifactId: "art_01TEST0001",
        itemKind: "html",
        mimeType: "text/html",
        byteLength: ARTIFACT_HTML_MAX_BYTES + 1,
        sha256: validSha,
        contentBase64: "AA==",
      }).success,
    ).toBe(false);

    // HTML with image mime rejected
    expect(
      ArtifactUploadMessageSchema.safeParse({
        t: "artifact_upload",
        id: "up_3",
        workerId: "w_1",
        artifactId: "art_01TEST0001",
        itemKind: "html",
        mimeType: "image/png",
        byteLength: 16,
        sha256: validSha,
        contentBase64: "AA==",
      }).success,
    ).toBe(false);

    // Asset missing relKey rejected
    expect(
      ArtifactUploadMessageSchema.safeParse({
        t: "artifact_upload",
        id: "up_4",
        workerId: "w_1",
        artifactId: "art_01TEST0001",
        itemKind: "asset",
        mimeType: "image/png",
        byteLength: 16,
        sha256: validSha,
        contentBase64: "AA==",
      }).success,
    ).toBe(false);

    // Asset with text/html mime rejected
    expect(
      ArtifactUploadMessageSchema.safeParse({
        t: "artifact_upload",
        id: "up_5",
        workerId: "w_1",
        artifactId: "art_01TEST0001",
        itemKind: "asset",
        relKey: "shot-1.png",
        mimeType: "text/html",
        byteLength: 16,
        sha256: validSha,
        contentBase64: "AA==",
      }).success,
    ).toBe(false);

    // Valid asset up to 256 KiB accepted
    expect(
      ArtifactUploadMessageSchema.safeParse({
        t: "artifact_upload",
        id: "up_6",
        workerId: "w_1",
        artifactId: "art_01TEST0001",
        itemKind: "asset",
        relKey: "shot-1.png",
        mimeType: "image/png",
        byteLength: ARTIFACT_ASSET_MAX_BYTES,
        sha256: validSha,
        contentBase64: "AA==",
      }).success,
    ).toBe(true);
  });

  it("validates ArtifactUploadAck, ArtifactManifest, Hello capabilities.artifactUpload, and WorkerContract.requireVisualReport", () => {
    expect(
      ArtifactUploadAckMessageSchema.safeParse({
        t: "artifact_upload_ack",
        re: "up_1",
        ok: true,
        artifactId: "art_01TEST0001",
        itemKind: "html",
        storedBytes: 42,
      }).success,
    ).toBe(true);
    expect(
      ArtifactUploadAckMessageSchema.safeParse({
        t: "artifact_upload_ack",
        re: "up_1",
        ok: false,
        code: "invalid_magic",
        message: "not raster",
      }).success,
    ).toBe(true);

    expect(
      ArtifactManifestSchema.safeParse({
        artifactId: "art_01TEST0001",
        kind: "html_decision",
        sha256: "b".repeat(64),
        relKeys: ["shot-1.png"],
        captions: { "shot-1.png": "Home" },
        decisionOptions: [
          { id: "opt_a", label: "Option A" },
          { id: "opt_b", label: "Option B", summary: "Faster" },
        ],
        omitted: [],
      }).success,
    ).toBe(true);

    const hello = HelloMessageSchema.safeParse({
      t: "hello",
      id: "h_1",
      protocol: { min: 1, max: 1 },
      deviceId: "dev_1",
      bootId: "boot_1",
      connEpoch: 1,
      connector: { version: "1.0.0", os: "linux", arch: "x64", node: "v24.0.0" },
      capabilities: { artifactUpload: true },
      machine: { name: "box", memTotalMB: 4096, memFreeMB: 2048 },
      agents: [],
      repos: [],
      limits: { maxWorkers: 2, running: 0 },
      workers: [],
      pendingAcks: [],
    });
    expect(hello.success).toBe(true);

    const contract = WorkerContractSchema.safeParse({ requireVisualReport: true });
    expect(contract.success && contract.data.requireVisualReport).toBe(true);
  });
});
