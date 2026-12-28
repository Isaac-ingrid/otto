import { MEDIA_MAX_BYTES } from "@isaac2ingrid/protocol";

export interface MediaStore {
  put(id: string, bytes: Uint8Array): Promise<void>;
  openRange(id: string, start: number, length: number): Promise<Uint8Array | null>;
  delete(id: string): Promise<void>;
  stats(id: string): Promise<{ byteLength: number } | null>;
}

export function mediaKey(id: string) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new Error("invalid media id");
  return "clip-" + id;
}

export function checkSpan(start: number, length: number) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    start < 0 ||
    length < 1 ||
    start + length > MEDIA_MAX_BYTES
  )
    throw new Error("invalid media range");
}

export class R2MediaStore implements MediaStore {
  constructor(private readonly bucket: R2Bucket) {}
  async put(id: string, bytes: Uint8Array) {
    checkSpan(0, bytes.length);
    if (!(await this.bucket.put(mediaKey(id), new Uint8Array(bytes)))) throw new Error("media write failed");
  }
  async openRange(id: string, start: number, length: number) {
    checkSpan(start, length);
    const object = await this.bucket.get(mediaKey(id), { range: { offset: start, length } });
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  }
  async delete(id: string) {
    await this.bucket.delete(mediaKey(id));
  }
  async stats(id: string) {
    const head = await this.bucket.head(mediaKey(id));
    return head ? { byteLength: head.size } : null;
  }
}

export function mediaStore(bindings: unknown): MediaStore | null {
  const env = bindings as { MEDIA_STORE?: MediaStore; MEDIA_BUCKET?: R2Bucket };
  return env.MEDIA_STORE ?? (env.MEDIA_BUCKET ? new R2MediaStore(env.MEDIA_BUCKET) : null);
}
