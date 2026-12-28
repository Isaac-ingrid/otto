import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  ARTIFACT_ID_RE,
  inspectVideo,
  MEDIA_MAX_BYTES,
  parseToken,
  type ServerKey,
  type MediaReceipt,
} from "@isaac2ingrid/protocol";
import type { Ledger } from "./ledger.ts";
import type { MediaStore } from "./media-store.ts";

export type MediaRow = MediaReceipt & {
  artifactId: string;
  threadId: string;
  workerId: string;
  expiresAt: number;
  annotationsJson: string;
};
const headers = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
const fail = (status: number) => new Response(null, { status, headers });

async function readClip(request: Request) {
  const reader = request.body?.getReader();
  if (!reader || Number(request.headers.get("content-length")) > MEDIA_MAX_BYTES) return null;
  const buffer = new Uint8Array(MEDIA_MAX_BYTES);
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return buffer.subarray(0, n);
    if (n + value.length > buffer.length) {
      await reader.cancel();
      return null;
    }
    buffer.set(value, n);
    n += value.length;
  }
}

export async function uploadMedia(ledger: Ledger, store: MediaStore | null, request: Request, keys: ServerKey[]) {
  if (request.method !== "POST") return fail(405);
  if (!store) return fail(503);
  const auth = request.headers.get("authorization");
  const token = auth?.startsWith("Bearer ") && (await parseToken(keys, auth.slice(7)));
  if (!token) return fail(401);
  const sql = ledger.evidenceSql;
  const params = new URL(request.url).searchParams;
  const workerId = params.get("workerId") ?? "";
  const artifactId = params.get("artifactId") ?? "";
  if (!ARTIFACT_ID_RE.test(artifactId)) return fail(400);
  const worker = ledger.workers.get(workerId);
  const eligible = () => {
    const w = ledger.workers.get(workerId);
    const thread = w && ledger.threads.get(w.threadId);
    return (
      w &&
      w.threadId === worker?.threadId &&
      w.deviceId === token.deviceId &&
      thread &&
      !thread.archived &&
      !thread.archiving &&
      !w.lastOutcome?.startsWith("superseded:") &&
      !ledger.artifacts.get(artifactId) &&
      sql`SELECT 1 FROM device WHERE deviceId=${token.deviceId} AND epoch=${token.epoch} AND revoked=0`.length
    );
  };
  if (!worker || !eligible()) return fail(403);
  const bytes = await readClip(request);
  if (!bytes) return fail(413);
  const info = inspectVideo(bytes);
  if (
    !info ||
    info.mimeType !== request.headers.get("content-type") ||
    info.durationMs !== Number(params.get("durationMs"))
  )
    return fail(400);
  const mediaId = crypto.randomUUID();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const now = Date.now();
  const reserved = ledger.tx(() => {
    if (
      !eligible() ||
      sql`SELECT 1 FROM sh_artifact_media WHERE artifactId=${artifactId} AND workerId=${workerId}`.length ||
      sql`SELECT 1 FROM sh_artifact_media LIMIT 1 OFFSET 127`.length ||
      sql`SELECT 1 FROM sh_artifact_media WHERE threadId=${worker.threadId} LIMIT 1 OFFSET 15`.length
    )
      return false;
    sql`INSERT INTO sh_artifact_media(mediaId,artifactId,threadId,workerId,sha256,mimeType,byteLength,durationMs,createdAt,expiresAt)
      VALUES(${mediaId},${artifactId},${worker.threadId},${workerId},${sha256},${info.mimeType},${bytes.length},${info.durationMs},${now},${now + 86400000})`;
    return true;
  });
  if (!reserved) return fail(429);
  try {
    await store.put(mediaId, bytes);
    if ((await store.stats(mediaId))?.byteLength !== bytes.length || !eligible()) throw new Error("upload changed");
    sql`UPDATE sh_artifact_media SET state='staged' WHERE mediaId=${mediaId}`;
    return Response.json({ mediaId, sha256, byteLength: bytes.length, ...info }, { status: 201, headers });
  } catch {
    // Keep the reservation until deletion succeeds, including after a crash.
    sql`UPDATE sh_artifact_media SET expiresAt=0 WHERE mediaId=${mediaId}`;
    return fail(503);
  }
}

function signature(key: ServerKey, m: MediaRow, until: number) {
  return createHmac("sha256", key.secret)
    .update(["otto-media-v1", m.mediaId, m.artifactId, m.sha256, until].join("|"))
    .digest("hex");
}

export function listMedia(ledger: Ledger, key: ServerKey | undefined, artifactId: string) {
  if (!key) return [];
  const now = Date.now();
  return ledger.evidenceSql<MediaRow>`SELECT * FROM sh_artifact_media WHERE artifactId=${artifactId}
    AND state='bound' AND expiresAt>${now}`.map((m) => {
    const until = Math.min(m.expiresAt, now + 900000);
    return {
      mediaId: m.mediaId,
      sha256: m.sha256,
      durationMs: m.durationMs,
      mimeType: m.mimeType,
      annotations: JSON.parse(m.annotationsJson),
      url: `/media/${m.mediaId}?until=${until}&sig=${signature(key, m, until)}`,
    };
  });
}

export async function playMedia(ledger: Ledger, store: MediaStore | null, request: Request, keys: ServerKey[]) {
  if (request.method !== "GET" || !store) return fail(404);
  const url = new URL(request.url);
  const until = Number(url.searchParams.get("until"));
  const sig = url.searchParams.get("sig") ?? "";
  const now = Date.now();
  if (!Number.isSafeInteger(until) || until <= now || until > now + 900000 || !/^[a-f0-9]{64}$/.test(sig))
    return fail(404);
  const m = ledger.evidenceSql<MediaRow>`SELECT * FROM sh_artifact_media WHERE mediaId=${url.pathname.slice(7)}
    AND state='bound' AND expiresAt>${now}`[0];
  if (!m || !keys.some((k) => timingSafeEqual(Buffer.from(sig), Buffer.from(signature(k, m, until))))) return fail(404);
  const size = m.byteLength;
  const range = request.headers.get("range");
  let start = 0,
    end = size - 1;
  if (range !== null) {
    const bad = () => new Response(null, { status: 416, headers: { ...headers, "content-range": "bytes */" + size } });
    const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!parts || (!parts[1] && !parts[2])) return bad();
    if (!parts[1]) start = Math.max(0, size - Number(parts[2]));
    else {
      start = Number(parts[1]);
      if (parts[2]) end = Math.min(end, Number(parts[2]));
    }
    if (start > end) return bad();
  }
  const length = end - start + 1;
  const bytes = await store.openRange(m.mediaId, start, length);
  if (!bytes || bytes.length !== length) return fail(404);
  return new Response(new Uint8Array(bytes), {
    status: range ? 206 : 200,
    headers: {
      ...headers,
      "content-type": m.mimeType,
      "accept-ranges": "bytes",
      "content-length": String(length),
      "content-security-policy": "default-src 'none'; sandbox",
      ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
    },
  });
}
