import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { it, expect } from "vitest";
import { clipBase64 } from "@isaac2ingrid/protocol/test/clip.ts";
import { LocalStore } from "../src/store.ts";
import { ConnectorClient } from "../src/client.ts";
import { ingestAndUploadReportArtifacts } from "../src/artifact-upload.ts";

it("keeps video off the socket and sends verified bytes only after welcome advertises mediaUpload", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "otto-clip-"));
  const store = new LocalStore(join(cwd, "local.db"));
  const bytes = Buffer.from(clipBase64, "base64");
  const uploads: { url: string; token?: string; body: Buffer }[] = [];
  const frames: string[] = [];
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    uploads.push({ url: req.url!, token: req.headers.authorization, body });
    res.end(
      JSON.stringify({
        mediaId: crypto.randomUUID(),
        sha256: createHash("sha256").update(body).digest("hex"),
        mimeType: "video/webm",
        durationMs: 1000,
        byteLength: body.length,
      }),
    );
  });
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket) =>
    socket.on("message", (data) => {
      frames.push(data.toString());
      const m = JSON.parse(data.toString());
      if (m.t === "hello") socket.send(JSON.stringify({ t: "welcome", acks: {}, features: { mediaUpload: true } }));
      if (m.t === "artifact_upload")
        socket.send(
          JSON.stringify({
            t: "artifact_upload_ack",
            re: m.id,
            ok: true,
            artifactId: m.artifactId,
            itemKind: m.itemKind,
            storedBytes: m.byteLength,
          }),
        );
    }),
  );
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const port = (http.address() as { port: number }).port;
  store.saveCredentials({ serverUrl: "http://127.0.0.1:" + port, token: "fixture", deviceId: "test" });
  let welcome!: () => void;
  const connected = new Promise<void>((resolve) => {
    welcome = resolve;
  });
  const client = new ConnectorClient({ store, onWelcome: welcome });
  try {
    writeFileSync(join(cwd, "record.webm"), bytes);
    writeFileSync(join(cwd, "large.webm"), Buffer.alloc(8388609));
    writeFileSync(join(cwd, "frame.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    const run = (path = "record.webm", durationMs = 1000) =>
      ingestAndUploadReportArtifacts({
        cwd,
        workerId: "worker",
        report: {
          status: "done",
          summary: "clip",
          video: { path, durationMs },
          keyframes: [{ path: "frame.png", timestampMs: 100, caption: "open" }],
        },
        upload: client.isWelcomed ? (item) => client.uploadArtifact(item) : undefined,
        uploadMedia: client.uploadMedia,
      });
    const fallback = await run();
    expect(fallback.artifactManifest).toMatchObject({
      keyframes: { "shot-1.png": 100 },
      omitted: [{ reason: "upload_failed" }],
    });
    expect(uploads).toHaveLength(0);
    client.start();
    await connected;
    for (const [path, ms] of [
      ["../outside", 1000],
      ["frame.png", 1000],
      ["large.webm", 1000],
      ["record.webm", 15001],
    ] as const) {
      expect((await run(path, ms)).artifactManifest?.omitted.length).toBeGreaterThan(0);
    }
    expect((await run("large.webm")).artifactManifest?.omitted).toContainEqual(
      expect.objectContaining({reason:"too_large"}));
    const report = await run();
    expect(report.artifactManifest?.video?.durationMs).toBe(1000);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ body: bytes, token: "Bearer fixture" });
    expect(uploads[0]!.url).toContain("/media-upload?workerId=worker&artifactId=");
    expect(JSON.stringify(report.wireReport)).not.toContain("record.webm");
    expect(JSON.stringify([frames, report.wireReport])).not.toContain(clipBase64);
  } finally {
    client.stop();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    http.close();
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
