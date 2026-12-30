import { env, runInDurableObject } from "cloudflare:test";
import { it, expect } from "vitest";
import { serverKey, type MediaReceipt, MEDIA_MAX_BYTES } from "@isaac2ingrid/protocol";
import { clipBase64 } from "@isaac2ingrid/protocol/test/clip.ts";
import { mediaStore, type MediaStore } from "../src/media-store.ts";
import { ThreadDeletion } from "../src/thread-deletion.ts";
import { cleanupImpact } from "../src/thread-cleanup.ts";
import { uploadMedia, playMedia, listMedia } from "../src/bounded-media.ts";
import { createRetentionStore } from "../src/ledger-retention.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { ownerStub, resetLedgerState, pairDevice } from "./helpers.ts";
import { artifactId, workerId, relKey, bindEvidence, startEvidence } from "./artifact-evidence-fixture.ts";

const clip = Uint8Array.from(atob(clipBase64), (c) => c.charCodeAt(0));
const bucket = (env as unknown as { TEST_MEDIA?: R2Bucket }).TEST_MEDIA;
it("rotates past a full batch of failing deletes across restarts and retries previously failed objects", async () => {
  await resetLedgerState();
  await runInDurableObject(ownerStub(), async (s: Steward) => {
    const l = (s as unknown as {ledger:Ledger}).ledger;
    const sql=l.evidenceSql;
    for (let i=0; i<34; i++) {
      sql`INSERT INTO sh_artifact_media(mediaId,artifactId,threadId,workerId,sha256,mimeType,byteLength,durationMs,createdAt,expiresAt,state,annotationsJson)
        VALUES (${"m"+(100+i)},'a','t','w',${"a".repeat(64)},
        'video/webm',1,1,0,${i+1},${i===33?"deleting":"bound"},'[]')`;
    }
    const removed:string[]=[];
    const store = {delete:async (id:string) => {
      if (id < "m132") throw new Error("unavailable");
      removed.push(id);
    }} as MediaStore;
    const freshRetention = () => createRetentionStore({ sql, tx: l.tx.bind(l), now: () => 100 });
    expect(await freshRetention().pruneMedia(store,100)).toBe(0);
    expect(await freshRetention().pruneMedia(store,100)).toBe(2);
    expect(removed).toEqual(["m132","m133"]);
    expect(sql`SELECT COUNT(*) AS n FROM sh_artifact_media WHERE state='deleting'`).toEqual([{n:32}]);
  });
});

it("keeps timestamped frames when no store is bound", async () => {
  await resetLedgerState();
  await runInDurableObject(ownerStub(), async (s: Steward) => {
    const l = (s as unknown as { ledger: Ledger }).ledger;
    startEvidence(l);
    expect(mediaStore({})).toBeNull();
    expect(
      (await uploadMedia(l, null, new Request("https://example.com/media-upload", { method: "POST" }), [])).status,
    ).toBe(503);
    bindEvidence(l);
    expect(l.artifacts.getAsset(artifactId, relKey)).toMatchObject({ timestampMs: 250, caption: "Frame" });
    expect(l.artifacts.listAssets(artifactId)[0]?.timestampMs).toBe(250);
  });
});

it(
  "authenticates HTTP, binds only after the report, signs ranges and purges bytes on " + (bucket ? "R2" : "local disk"),
  async () => {
    await resetLedgerState();
    const device = await pairDevice("video");
    let store: MediaStore;
    let cleanup = async () => {};
    if (bucket) store = mediaStore({ MEDIA_BUCKET: bucket })!;
    else {
      const { mkdtemp, rm } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const root = await mkdtemp(join(tmpdir(), "otto-media-"));
      cleanup = () => rm(root, { recursive: true, force: true });
      store = new (await import("../node-host/local-media-store.ts")).LocalMediaStore(root);
    }
    try {
      await expect(store.openRange("../secret", 0, 10)).rejects.toThrow();
      await expect(store.put(crypto.randomUUID(), new Uint8Array(MEDIA_MAX_BYTES + 1))).rejects.toThrow();
      await runInDurableObject(ownerStub(), async (s: Steward) => {
        const l = (s as unknown as { ledger: Ledger }).ledger;
        const key = await serverKey("test-server-key-not-a-secret");
        startEvidence(l, device.deviceId);
        const origin = "https://example.com";
        const upload = (duration = 1000, token = device.token, bytes = clip, target = artifactId) =>
          uploadMedia(
            l,
            store,
            new Request(
              origin + "/media-upload?" + new URLSearchParams({ workerId, artifactId:target, durationMs: String(duration) }),
              {
                method: "POST",
                headers: { authorization: "Bearer " + token, "content-type": "video/webm" },
                body: bytes,
              },
            ),
            [key],
          );
        expect((await upload(1000, "bad")).status).toBe(401);
        expect((await upload(15001)).status).toBe(400);
        expect((await upload(1000, device.token, new Uint8Array(90))).status).toBe(400);
        expect((await upload(1000, device.token, new Uint8Array(MEDIA_MAX_BYTES + 1))).status).toBe(413);
        const response = await upload();
        expect(response.status).toBe(201);
        const receipt = (await response.json()) as MediaReceipt;
        expect(listMedia(l, key, artifactId)).toEqual([]);
        bindEvidence(l, receipt);
        const url = origin + listMedia(l, key, artifactId)[0]!.url;
        const range = (r: string, path = url) =>
          playMedia(l, store, new Request(path, { headers: { range: r } }), [key]);
        expect((await range("bytes=1-3", url + "a")).status).toBe(404);
        const part = await range("bytes=1-3");
        expect(part.status).toBe(206);
        expect(part.headers.get("content-range")).toBe("bytes 1-3/" + clip.length);
        expect(new Uint8Array(await part.arrayBuffer())).toEqual(clip.slice(1, 4));
        expect((await range("bytes=999999-")).status).toBe(416);
        expect(new Uint8Array(await (await range("bytes=-4")).arrayBuffer())).toEqual(clip.slice(-4));
        const second = await upload(1000,device.token,clip,"art_expiring");
        expect(second.status).toBe(201);
        const other = await second.json() as MediaReceipt;
        const remove = store.delete.bind(store);
        store.delete = async id => {
          if (id === other.mediaId) throw new Error("temporarily unavailable");
          await remove(id);
        };
        const expiry = Date.now() + 8 * 86400000;
        expect(await l.retention.pruneMedia(store, expiry)).toBe(1);
        expect(await store.stats(other.mediaId)).not.toBeNull();
        store.delete = remove;
        expect(await l.retention.pruneMedia(store, expiry)).toBe(1);
        expect(await store.stats(receipt.mediaId)).toBeNull();
        expect((await range("bytes=1-3")).status).toBe(404);
        const third=await (await upload(1000,device.token,clip,"art_delete")).json() as MediaReceipt;
        l.evidenceSql`UPDATE sh_worker SET state='idle',worktreeStatus='cleaned' WHERE workerId=${workerId}`;
        l.evidenceSql`UPDATE sh_thread SET state='idle' WHERE threadId='t_evidence'`;
        const deletion=()=>new ThreadDeletion({ledger:l,media:()=>store,online:()=>true,
          enqueue:async()=>{ throw new Error("unexpected worktree"); },cancelFollowup:async()=>{},cancelWatch:()=>{},
          notify:()=>{},settleUsage:async()=>{}});
        const impact=cleanupImpact(l,l.threads.get("t_evidence")!,Date.now());
        store.delete=async()=>{throw new Error("media unavailable");};
        const erase=()=>deletion().start("t_evidence","delete-media",impact.revision,true);
        expect(await erase()).toMatchObject({status:"incomplete"});
        expect(await store.stats(third.mediaId)).not.toBeNull();
        store.delete=remove;
        expect(await erase()).toMatchObject({status:"completed"});
        expect(await store.stats(third.mediaId)).toBeNull();
      });
    } finally {
      await cleanup();
    }
  },
);
