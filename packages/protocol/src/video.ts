// Read duration from bounded, finalized containers. Streaming / unknown duration
// recordings must be finalized by the reporter or delivered as keyframes.
export const MEDIA_MAX_BYTES = 8 * 1024 * 1024;
export const MEDIA_MAX_MS = 15000;

export function inspectVideo(bytes: Uint8Array) {
  if (bytes.length < 32 || bytes.length > MEDIA_MAX_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const u32 = (i: number) => view.getUint32(i);
  const ascii = (i: number) => String.fromCharCode(...bytes.subarray(i, i + 4));
  const result = (mimeType: "video/mp4" | "video/webm", ms: number) =>
    ms > 0 && ms <= MEDIA_MAX_MS ? { mimeType, durationMs: Math.ceil(ms) } : null;
  let budget = 4096;
  function box(start: number, end: number, kind: string) {
    for (let i = start; i + 8 <= end && --budget > 0; ) {
      const size = u32(i);
      if (size < 8 || size > end - i) return null;
      if (ascii(i + 4) === kind) return { start: i + 8, end: i + size };
      i += size;
    }
    return null;
  }
  if (ascii(4) === "ftyp" && /^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(ascii(8))) {
    const movie = box(0, bytes.length, "moov");
    if (!movie || !box(0, bytes.length, "mdat")) return null;
    const header = box(movie.start, movie.end, "mvhd");
    if (!header || header.start >= header.end) return null;
    const v = bytes[header.start]!;
    const offset = header.start + (v === 1 ? 20 : 12);
    if (v > 1 || offset + (v === 1 ? 12 : 8) > header.end) return null;
    const ticks = v === 1 ? Number(view.getBigUint64(offset + 4)) : u32(offset + 4);
    return result("video/mp4", (1000 * ticks) / u32(offset));
  }
  if (u32(0) !== 0x1a45dfa3) return null;

  // EBML identifiers retain the marker bit. Lengths discard it.
  function element(start: number, end: number, id: number) {
    let p = start;
    function vint(size: boolean) {
      const lead = bytes[p++]!;
      const length = Math.clz32(lead) - 23;
      if (length > (size ? 8 : 4) || p + length - 1 > end) return -1;
      let n = size ? lead & (255 >>> length) : lead;
      for (let j = 1; j < length; j++) n = n * 256 + bytes[p++]!;
      return n;
    }
    while (p < end && --budget > 0) {
      const tag = vint(false);
      const size = vint(true);
      if (tag < 0 || size < 0 || size > end - p) return null;
      if (tag === id) return { start: p, end: p + size, size };
      p += size;
    }
    return null;
  }
  const ebml = element(0, bytes.length, 0x1a45dfa3);
  const doc = ebml && element(ebml.start, ebml.end, 0x4282);
  if (!doc || doc.size !== 4 || ascii(doc.start) !== "webm") return null;
  const segment = element(ebml!.end, bytes.length, 0x18538067);
  if (!segment || !element(segment.start, segment.end, 0x1f43b675)) return null;
  const info = element(segment.start, segment.end, 0x1549a966);
  if (!info) return null;
  const scale = element(info.start, info.end, 0x2ad7b1);
  let unit = 1000000;
  if (scale) {
    if (scale.size > 6) return null;
    unit = 0;
    for (let i = scale.start; i < scale.end; i++) unit = unit * 256 + bytes[i]!;
  }
  const duration = element(info.start, info.end, 0x4489);
  if (!duration) return null;
  const ticks =
    duration.size === 4 ? view.getFloat32(duration.start) : duration.size === 8 ? view.getFloat64(duration.start) : 0;
  return result("video/webm", (ticks * unit) / 1000000);
}
