import { createHash } from "node:crypto";
import { ARTIFACT_ASSET_MAX_BYTES, detectRasterImageMime } from "@isaac2ingrid/protocol";
import { RasterCopiesSchema as copiesSchema } from "@isaac2ingrid/protocol";
import type { FrozenArtifactShareSnapshot } from "./artifact-share-scan.ts";
import type { ArtifactShareRow } from "./artifact-shares.ts";
import type { Ledger } from "./ledger.ts";
import { WorkspaceError } from "./workspace.ts";

function dimensions(bytes: Buffer) {
  const mime = detectRasterImageMime(bytes);
  if (
    mime === "image/png" &&
    bytes.length >= 45 &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.toString("ascii", 12, 16) === "IHDR" &&
    bytes.toString("ascii", bytes.length - 8, bytes.length - 4) === "IEND"
  )
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (mime === "image/webp" && bytes.length >= 30 && bytes.readUInt32LE(4) + 8 === bytes.length) {
    switch (bytes.toString("ascii", 12, 16)) {
      case "VP8X":
        return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
      case "VP8L":
        if (bytes[20] === 47)
          return [(bytes.readUInt32LE(21) & 16383) + 1, ((bytes.readUInt32LE(21) >>> 14) & 16383) + 1];
        break;
      case "VP8 ":
        if (bytes.readUIntBE(23, 3) === 0x9d012a)
          return [bytes.readUInt16LE(26) & 16383, bytes.readUInt16LE(28) & 16383];
    }
  }
  if (mime === "image/jpeg" && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) {
    for (let i = 2; i + 9 < bytes.length && bytes[i] === 255; ) {
      const size = bytes.readUInt16BE(i + 2);
      if (size < 2 || i + size + 2 > bytes.length) break;
      if ([192, 193, 194].includes(bytes[i + 1]!) && size >= 8)
        return [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
      i += 2 + size;
    }
  }
  return [];
}

export function freezeCopies(ledger: Ledger, snapshot: FrozenArtifactShareSnapshot, input: unknown) {
  const result = copiesSchema.safeParse(input);
  const invalid = new WorkspaceError("invalid_raster", 400);
  if (!result.success) throw invalid;
  for (const { relKey, mimeType, data } of result.data) {
    const meta = snapshot.assets.find((a) => a.relKey === relKey);
    if (!meta || meta.masked) throw invalid;
    const original = ledger.artifacts.getAsset(snapshot.artifactId, relKey);
    const bytes = Buffer.from(data, "base64");
    if (
      !original ||
      bytes.length > ARTIFACT_ASSET_MAX_BYTES ||
      bytes.toString("base64") !== data ||
      detectRasterImageMime(bytes) !== mimeType
    )
      throw invalid;
    const [w, h] = dimensions(bytes);
    const [ow, oh] = dimensions(Buffer.from(original.bytes));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (!w || !h || w * h > 16777216 || w !== ow || h !== oh || sha256 === original.sha256) throw invalid;
    Object.assign(meta, { masked: true, sha256, mimeType, byteLength: bytes.length });
  }
  return result.data;
}

// Missing or corrupt copies must fail closed. Only older unmasked snapshots can lack a hash.
export function frozenAsset(ledger: Ledger, row: ArtifactShareRow, snapshot: FrozenArtifactShareSnapshot, key: string) {
  const meta = snapshot.assets.find((a) => a.relKey === key);
  if (!row.includeAssets || !meta) return null;
  const bytes = meta.masked
    ? Buffer.from(ledger.artifactShares.copy(row.shareId, key) ?? "", "base64")
    : ledger.artifacts.getAsset(row.artifactId, key)?.bytes;
  if (
    !bytes ||
    (meta.masked && !meta.sha256) ||
    bytes.length !== meta.byteLength ||
    detectRasterImageMime(bytes) !== meta.mimeType ||
    (meta.sha256 && createHash("sha256").update(bytes).digest("hex") !== meta.sha256)
  )
    return null;
  return { bytes, mimeType: meta.mimeType };
}
