import { once } from "node:events";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { DEFAULT_CONNECTOR_MAX_MESSAGE_BYTES } from "@isaac2ingrid/protocol";
import {
  ingestAndUploadReportArtifacts,
  replayArtifactUploadBatch,
  replayArtifactUploadBatchDetailed,
  rewriteHtmlScreenshotSources,
  type ArtifactUploadFramePayload,
  type QueuedArtifactUploadBatch,
} from "../src/artifact-upload.ts";
import { ConnectorClient } from "../src/client.ts";
import { normalizeReport } from "../src/pi-adapter.ts";
import { LocalStore } from "../src/store.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_HEADER = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows temp dir cleanup tolerance
    }
  }
});

describe("ADR-0031 Connector artifact ingestion, rewriting & upload channel", () => {
  it("validates containment, redacts secrets, rewrites <img src> (handling data-src, %20, ././, unquoted, > in alt), and uploads before report", async () => {
    const worktree = makeTempDir("otto-art-wt-");
    mkdirSync(join(worktree, "docs", "sub"), { recursive: true });
    mkdirSync(join(worktree, "shots"), { recursive: true });
    writeFileSync(join(worktree, "shots", "my screen.png"), PNG_1X1);
    writeFileSync(join(worktree, "shots", "after.webp"), WEBP_HEADER);
    writeFileSync(
      join(worktree, "docs", "sub", "report.html"),
      [
        "<!doctype html><html><body>",
        '<img data-src="placeholder.png" src="../../shots/my%20screen.png?v=1" alt="a > b" />',
        "<img src=../../shots/./after.webp />",
        "<p>token: sk-proj-supersecretvalue1234567890</p>",
        "</body></html>",
      ].join("\n"),
      "utf8",
    );

    const uploaded: ArtifactUploadFramePayload[] = [];
    const { wireReport, artifactManifest } = await ingestAndUploadReportArtifacts({
      workerId: "w_test_1",
      cwd: worktree,
      secrets: ["sk-proj-supersecretvalue1234567890"],
      report: {
        status: "done",
        summary: "UI verified",
        htmlPath: "docs/sub/report.html",
        htmlKind: "html_report",
        screenshots: [
          { path: "shots/my screen.png", caption: "Home" },
          { path: "shots/after.webp", caption: "After" },
          // Duplicate screenshot path must be deduplicated cleanly without wasting a slot.
          { path: "shots/my screen.png", caption: "Dup" },
        ],
      },
      upload: async (item) => {
        uploaded.push(item);
        return {
          t: "artifact_upload_ack",
          re: "req_1",
          ok: true,
          artifactId: item.artifactId,
          itemKind: item.itemKind,
          ...(item.relKey ? { relKey: item.relKey } : {}),
          storedBytes: item.byteLength,
        };
      },
    });

    expect(wireReport).not.toHaveProperty("htmlPath");
    expect(wireReport).not.toHaveProperty("screenshots");
    expect(artifactManifest?.kind).toBe("html_report");
    expect(artifactManifest?.relKeys).toEqual(["shot-1.png", "shot-2.webp"]);
    expect(artifactManifest?.omitted).toEqual([]);
    expect(uploaded).toHaveLength(3);
    expect(uploaded[0]?.itemKind).toBe("html");
    expect(uploaded[1]?.itemKind).toBe("asset");
    expect(uploaded[2]?.itemKind).toBe("asset");

    const decodedHtml = Buffer.from(uploaded[0]!.contentBase64, "base64").toString("utf8");
    expect(decodedHtml).toContain('data-src="placeholder.png" src="./assets/shot-1.png"');
    expect(decodedHtml).toContain('src="./assets/shot-2.webp"');
    expect(decodedHtml).not.toContain("sk-proj-supersecretvalue1234567890");
    expect(decodedHtml).toContain("[redacted]");
  });

  it("rewriteHtmlScreenshotSources handles Windows backslashes, single quotes, and ././ segments", () => {
    const html = `<img data-orig-src="a.jpg" src='././shots\\home.jpg#top' />`;
    const rewritten = rewriteHtmlScreenshotSources(html, "report.html", [
      { originalPath: "shots/home.jpg", relKey: "shot-1.jpg" },
    ]);
    expect(rewritten).toBe(`<img data-orig-src="a.jpg" src='./assets/shot-1.jpg' />`);
  });

  it("rejects traversal paths, escaping symlinks, standalone SVG, >256KiB assets, and marks >6 distinct screenshots as omitted without failing report", async () => {
    const worktree = makeTempDir("otto-art-wt-");
    const outside = makeTempDir("otto-art-out-");
    const outsidePng = join(outside, "secret.png");
    writeFileSync(outsidePng, PNG_1X1);
    writeFileSync(join(worktree, "report.html"), "<html><body>ok</body></html>", "utf8");
    writeFileSync(join(worktree, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf8");
    writeFileSync(join(worktree, "huge.png"), Buffer.concat([PNG_1X1, Buffer.alloc(300_000, 0x41)]));
    const distinctShots: Array<{ path: string }> = [];
    for (let i = 1; i <= 7; i++) {
      const name = i % 2 === 0 ? `s${i}.webp` : `s${i}.jpg`;
      writeFileSync(join(worktree, name), i % 2 === 0 ? WEBP_HEADER : JPEG_HEADER);
      distinctShots.push({ path: name });
    }

    let symlinkEscaped = false;
    try {
      symlinkSync(outsidePng, join(worktree, "escape.png"));
      symlinkEscaped = true;
    } catch {
      // Windows without developer mode / SeCreateSymbolicLinkPrivilege may EPERM; still verify traversal below.
    }

    const shots = [
      { path: "../outside.png" },
      ...(symlinkEscaped ? [{ path: "escape.png" }] : []),
      { path: "icon.svg" },
      { path: "huge.png" },
      ...distinctShots,
    ];

    const { artifactManifest } = await ingestAndUploadReportArtifacts({
      workerId: "w_test_2",
      cwd: realpathSync(worktree),
      report: {
        status: "done",
        summary: "partial omissions",
        htmlPath: "report.html",
        screenshots: shots,
      },
    });

    expect(artifactManifest?.sha256).toBeTruthy();
    expect(artifactManifest?.relKeys).toHaveLength(6);
    const reasons = new Set(artifactManifest?.omitted.map((o) => o.reason));
    expect(reasons.has("invalid_path")).toBe(true);
    expect(reasons.has("invalid_magic")).toBe(true);
    expect(reasons.has("too_large")).toBe(true);
    expect(reasons.has("over_count_limit")).toBe(true);
    if (symlinkEscaped) {
      expect(reasons.has("outside_worktree")).toBe(true);
    }
  });

  it("drops HTML > 128 KiB without uploading dangling screenshots, redacts fallback gallery before escaping, and rejects invalid htmlKind typos", async () => {
    const worktree = makeTempDir("otto-art-wt-");
    writeFileSync(join(worktree, "big.html"), `<html><body>${"x".repeat(140_000)}</body></html>`, "utf8");
    writeFileSync(join(worktree, "s1.png"), PNG_1X1);

    let uploadCalls = 0;
    const bigRes = await ingestAndUploadReportArtifacts({
      workerId: "w_big",
      cwd: worktree,
      report: { status: "done", summary: "big", htmlPath: "big.html", screenshots: [{ path: "s1.png" }] },
      upload: async () => {
        uploadCalls++;
        return { ok: false, code: "offline" };
      },
    });
    expect(uploadCalls).toBe(0);
    expect(bigRes.artifactManifest?.sha256).toBeNull();
    expect(bigRes.artifactManifest?.omitted.some((o) => o.reason === "too_large")).toBe(true);

    // Fallback gallery redacts secret containing `<` BEFORE HTML-escaping it.
    let galleryHtml = "";
    await ingestAndUploadReportArtifacts({
      workerId: "w_gal",
      cwd: worktree,
      secrets: ["sec<ret>token12345"],
      report: { status: "done", summary: "uses sec<ret>token12345", screenshots: [{ path: "s1.png" }] },
      upload: async (item) => {
        if (item.itemKind === "html") galleryHtml = Buffer.from(item.contentBase64, "base64").toString("utf8");
        return {
          t: "artifact_upload_ack",
          re: "r",
          ok: true,
          artifactId: item.artifactId,
          itemKind: item.itemKind,
          storedBytes: item.byteLength,
        };
      },
    });
    expect(galleryHtml).not.toContain("sec&lt;ret&gt;token12345");
    expect(galleryHtml).toContain("[redacted]");

    // Typo htmlKind via normalizeReport is explicitly rejected instead of silently downgrading.
    const norm = normalizeReport({ status: "done", summary: "typo", htmlPath: "s1.png", htmlKind: "html_decison" });
    expect(norm?.rawHtmlKind).toBe("html_decison");
    const typoRes = await ingestAndUploadReportArtifacts({ workerId: "w_typo", cwd: worktree, report: norm! });
    expect(typoRes.artifactManifest?.rejectedReason).toContain("unsupported htmlKind");
  });

  it("short-circuits asset uploads immediately on HTML timeout/unsupported error, queues offline uploads for post-welcome replay, and stays below 512 KiB event limit", async () => {
    const worktree = makeTempDir("otto-art-wt-");
    writeFileSync(join(worktree, "report.html"), "<html><body><img src='./s1.png'/></body></html>", "utf8");
    for (let i = 1; i <= 6; i++) writeFileSync(join(worktree, `s${i}.png`), PNG_1X1);

    let calls = 0;
    const failed = await ingestAndUploadReportArtifacts({
      workerId: "w_short",
      cwd: worktree,
      report: {
        status: "done",
        summary: "fail fast",
        htmlPath: "report.html",
        screenshots: Array.from({ length: 6 }, (_, i) => ({ path: `s${i + 1}.png` })),
      },
      upload: async () => {
        calls++;
        return { ok: false, code: "unsupported", message: "old steward" };
      },
    });
    expect(calls).toBe(1); // short-circuited after HTML failure; never looped 6 screenshots
    expect(failed.artifactManifest?.sha256).toBeNull();
    expect(failed.artifactManifest?.relKeys).toEqual([]);

    // Offline queue captures [html, ...assets] for replay on welcome.
    const queued: QueuedArtifactUploadBatch[] = [];
    const offlineRes = await ingestAndUploadReportArtifacts({
      workerId: "w_off",
      cwd: worktree,
      report: {
        status: "done",
        summary: "offline recovery",
        htmlPath: "report.html",
        screenshots: [{ path: "s1.png" }],
      },
      upload: async () => ({ ok: false, code: "offline" }),
      onOfflineQueue: (b) => queued.push(b),
    });
    expect(offlineRes.artifactManifest?.sha256).toBeTruthy();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.frames.map((f) => f.itemKind)).toEqual(["html", "asset"]);

    const clonedForRetry = { ...queued[0]!, frames: [...queued[0]!.frames] };
    const clonedForPerm = { ...queued[0]!, frames: [...queued[0]!.frames] };
    const replayedKinds: string[] = [];
    const ok = await replayArtifactUploadBatch(queued[0]!, async (item) => {
      replayedKinds.push(item.itemKind);
      return {
        t: "artifact_upload_ack",
        re: "r",
        ok: true,
        artifactId: item.artifactId,
        itemKind: item.itemKind,
        storedBytes: item.byteLength,
      };
    });
    expect(ok).toBe(true);
    expect(replayedKinds).toEqual(["html", "asset"]);

    // Review S1: transient offline/timeout replay reports retryable=true so WorkerManager keeps batch queued;
    // permanent rejection reports retryable=false.
    const retryableRes = await replayArtifactUploadBatchDetailed(clonedForRetry, async () => ({
      t: "artifact_upload_ack",
      re: "r",
      ok: false,
      code: "offline",
    }));
    expect(retryableRes).toMatchObject({ ok: false, retryable: true, code: "offline" });
    const permanentRes = await replayArtifactUploadBatchDetailed(clonedForPerm, async () => ({
      t: "artifact_upload_ack",
      re: "r",
      ok: false,
      code: "unsupported",
    }));
    expect(permanentRes).toMatchObject({ ok: false, retryable: false, code: "unsupported" });

    // Review S2: leading `./` and Windows `\` repo-relative paths are normalized and accepted.
    mkdirSync(join(worktree, "shots"), { recursive: true });
    writeFileSync(join(worktree, "shots", "home.png"), PNG_1X1);
    const normRes = await ingestAndUploadReportArtifacts({
      workerId: "w_norm",
      cwd: worktree,
      report: {
        status: "done",
        summary: "normalized relative paths",
        htmlPath: "./report.html",
        screenshots: [{ path: "shots\\home.png" }],
      },
      upload: async (item) => ({
        t: "artifact_upload_ack",
        re: "r",
        ok: true,
        artifactId: item.artifactId,
        itemKind: item.itemKind,
        storedBytes: item.byteLength,
      }),
    });
    expect(normRes.artifactManifest?.sha256).toBeTruthy();
    expect(normRes.artifactManifest?.relKeys).toEqual(["shot-1.png"]);
    expect(normRes.artifactManifest?.omitted).toEqual([]);

    // Oversized-event immunity: wire report stays well under 512 KiB even with many hostile inputs.
    const hostileShots = Array.from({ length: 50 }, (_, i) => ({ path: `../bad-${i}-${"x".repeat(120)}.png` }));
    const hostile = await ingestAndUploadReportArtifacts({
      workerId: "w_hostile",
      cwd: worktree,
      report: { status: "done", summary: "hostile", htmlPath: "report.html", screenshots: hostileShots },
    });
    const wireBytes = Buffer.byteLength(JSON.stringify({ type: "report", ...hostile.wireReport }), "utf8");
    expect(wireBytes).toBeLessThan(DEFAULT_CONNECTOR_MAX_MESSAGE_BYTES);
  });

  it("ConnectorClient advertises artifactUpload, enforces welcomed gate, settles on error frame, and runs beforeEventFlush before events", async () => {
    const dir = makeTempDir("otto-art-client-");
    const store = new LocalStore(join(dir, "state.db"));
    cleanups.push(() => store.close());

    const receivedTypes: string[] = [];
    let helloCaps: Record<string, unknown> | undefined;
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
    await once(wss, "listening");
    const port = (wss.address() as { port: number }).port;

    let failNextWithError = false;
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        receivedTypes.push(String(msg.t));
        if (msg.t === "hello") {
          helloCaps = msg.capabilities as Record<string, unknown>;
          ws.send(JSON.stringify({ t: "welcome", re: msg.id, protocol: 1, limits: { maxMessageBytes: 524_288 }, acks: {} }));
          return;
        }
        if (msg.t === "artifact_upload") {
          if (failNextWithError) {
            failNextWithError = false;
            ws.send(JSON.stringify({ t: "error", re: msg.id, code: "unsupported", message: "legacy steward" }));
            return;
          }
          ws.send(
            JSON.stringify({
              t: "artifact_upload_ack",
              re: msg.id,
              ok: true,
              artifactId: msg.artifactId,
              itemKind: msg.itemKind,
              storedBytes: msg.byteLength,
            }),
          );
        }
      });
    });

    store.saveCredentials({ serverUrl: `http://127.0.0.1:${port}`, deviceId: "dev_art", token: "tok_art" });
    let resolveWelcome!: () => void;
    const welcomedP = new Promise<void>((r) => { resolveWelcome = r; });

    const client = new ConnectorClient({
      store,
      artifactUpload: true,
      batchMs: 10,
      beforeEventFlush: async () => {
        // Queued offline upload runs strictly before EventLog flushes the queued report event.
        await client.uploadArtifact({
          workerId: "w_rec",
          artifactId: "art_01REPLAY0001",
          itemKind: "html",
          artifactKind: "html_report",
          mimeType: "text/html",
          byteLength: 13,
          sha256: "a".repeat(64),
          contentBase64: Buffer.from("<html></html>").toString("base64"),
        });
      },
      onWelcome: () => resolveWelcome(),
    });
    cleanups.push(() => client.stop());

    // Pre-welcome upload returns offline immediately.
    const preWelcome = await client.uploadArtifact({
      workerId: "w_rec",
      artifactId: "art_01PRE00001",
      itemKind: "html",
      mimeType: "text/html",
      byteLength: 4,
      sha256: "a".repeat(64),
      contentBase64: Buffer.from("test").toString("base64"),
    });
    expect(preWelcome).toMatchObject({ ok: false, code: "offline" });

    // Queue an event before connecting (simulating reconcileStartup).
    client.emit("w_rec", { type: "report", status: "done", summary: "recovered" });
    client.start();
    await welcomedP;

    // Wait briefly for events flush after beforeEventFlush completes.
    await new Promise((r) => setTimeout(r, 80));
    expect(helloCaps?.artifactUpload).toBe(true);
    const uploadIdx = receivedTypes.indexOf("artifact_upload");
    const eventsIdx = receivedTypes.indexOf("events");
    expect(uploadIdx).toBeGreaterThan(-1);
    expect(eventsIdx).toBeGreaterThan(uploadIdx);

    // Server `t: "error"` settles pending artifact upload immediately instead of hanging 30s.
    failNextWithError = true;
    const t0 = Date.now();
    const errRes = await client.uploadArtifact({
      workerId: "w_rec",
      artifactId: "art_01LEGACY01",
      itemKind: "html",
      mimeType: "text/html",
      byteLength: 4,
      sha256: "a".repeat(64),
      contentBase64: Buffer.from("test").toString("base64"),
    });
    expect(errRes).toMatchObject({ ok: false, code: "unsupported" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("rejects html_decision when status is not needs_decision or options count is out of 2..6", async () => {
    const worktree = makeTempDir("otto-art-wt-");
    writeFileSync(join(worktree, "decision.html"), "<button data-otto-option='a'>A</button>", "utf8");

    const wrongStatus = await ingestAndUploadReportArtifacts({
      workerId: "w_test_3",
      cwd: worktree,
      report: {
        status: "done",
        summary: "bad decision",
        htmlPath: "decision.html",
        htmlKind: "html_decision",
        decisionOptions: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
      },
    });
    expect(wrongStatus.artifactManifest?.rejectedReason).toContain("needs_decision");
    expect(wrongStatus.artifactManifest?.sha256).toBeNull();

    const tooFewOpts = await ingestAndUploadReportArtifacts({
      workerId: "w_test_4",
      cwd: worktree,
      report: {
        status: "needs_decision",
        summary: "too few options",
        question: "pick one",
        htmlPath: "decision.html",
        htmlKind: "html_decision",
        decisionOptions: [{ id: "a", label: "Only one" }],
      },
    });
    expect(tooFewOpts.artifactManifest?.rejectedReason).toContain("2..6");
  });

  it("trims already-succeeded frames on partial replay (MF-5), delays EventLog flush when beforeEventFlush returns false, and rewrites unquoted/adjacent HTML img attributes (SF-5)", async () => {
    // SF-5: unquoted `<img src=shot.png/>` and adjacent `<img alt="x"src="shot.png">` rewrite cleanly while scripts/comments are skipped.
    const rw = rewriteHtmlScreenshotSources(
      '<!-- <img src="shot.png"> --><script>const s = "<img src=shot.png>";</script><img src=shot.png/><img alt="x"src="shot.png">',
      "report.html",
      [{ originalPath: "shot.png", relKey: "shot-1.png" }],
    );
    expect(rw).toContain('<!-- <img src="shot.png"> -->');
    expect(rw).toContain('const s = "<img src=shot.png>";');
    expect(rw).toContain('<img src="./assets/shot-1.png"/>');
    expect(rw).toContain('<img alt="x"src="./assets/shot-1.png">');

    // MF-5a: replayArtifactUploadBatchDetailed trims succeeded frames immediately so retries never re-upload frame 1.
    const makeFrame = (itemKind: "asset" | "html", relKey?: string): ArtifactUploadFramePayload => ({
      workerId: "w_mf5",
      artifactId: "art_01JMF500000000000000000001",
      itemKind,
      ...(relKey ? { relKey } : { artifactKind: "html_report" }),
      mimeType: itemKind === "asset" ? "image/png" : "text/html",
      byteLength: 4,
      sha256: "a".repeat(64),
      contentBase64: Buffer.from("test").toString("base64"),
    });
    const batch: QueuedArtifactUploadBatch = {
      workerId: "w_mf5",
      artifactId: "art_01JMF500000000000000000001",
      frames: [makeFrame("asset", "shot-1.png"), makeFrame("html")],
    };
    const seen1: string[] = [];
    const res1 = await replayArtifactUploadBatchDetailed(batch, async (f) => {
      seen1.push(f.itemKind);
      if (f.itemKind === "html") {
        return { t: "artifact_upload_ack", re: "r1", ok: false, code: "offline" };
      }
      return {
        t: "artifact_upload_ack",
        re: "r1",
        ok: true,
        artifactId: f.artifactId,
        itemKind: f.itemKind,
        storedBytes: f.byteLength,
      };
    });
    expect(res1).toMatchObject({ ok: false, retryable: true, code: "offline" });
    expect(seen1).toEqual(["asset", "html"]);
    expect(batch.frames).toHaveLength(1);
    expect(batch.frames[0]?.itemKind).toBe("html");

    const seen2: string[] = [];
    const res2 = await replayArtifactUploadBatchDetailed(batch, async (f) => {
      seen2.push(f.itemKind);
      return {
        t: "artifact_upload_ack",
        re: "r2",
        ok: true,
        artifactId: f.artifactId,
        itemKind: f.itemKind,
        storedBytes: f.byteLength,
      };
    });
    expect(res2).toEqual({ ok: true });
    expect(seen2).toEqual(["html"]);
    expect(batch.frames).toHaveLength(0);

    // MF-5b: ConnectorClient keeps EventLog flushing blocked while beforeEventFlush returns false, then flushes once true.
    const dir = makeTempDir("otto-art-mf5-");
    const store = new LocalStore(join(dir, "state.db"));
    cleanups.push(() => store.close());
    const received: string[] = [];
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    cleanups.push(() => new Promise<void>((resolve) => wss.close(() => resolve())));
    await once(wss, "listening");
    const port = (wss.address() as { port: number }).port;
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        received.push(String(msg.t));
        if (msg.t === "hello") {
          ws.send(JSON.stringify({ t: "welcome", re: msg.id, protocol: 1, limits: { maxMessageBytes: 524_288 }, acks: {} }));
        }
      });
    });
    store.saveCredentials({ serverUrl: `http://127.0.0.1:${port}`, deviceId: "dev_mf5", token: "tok_mf5" });
    let flushAttempts = 0;
    const client = new ConnectorClient({
      store,
      artifactUpload: true,
      batchMs: 10,
      beforeEventFlush: async () => {
        flushAttempts += 1;
        return flushAttempts >= 2;
      },
    });
    cleanups.push(() => client.stop());
    client.emit("w_mf5", { type: "report", status: "done", summary: "wait for uploads" });
    client.start();
    // Wait 300ms (< 1500ms retry): EventLog must NOT have flushed while beforeEventFlush returned false!
    await new Promise((r) => setTimeout(r, 300));
    expect(flushAttempts).toBe(1);
    expect(received).not.toContain("events");
    // Wait for the 1500ms retry to succeed and flush events.
    await new Promise((r) => setTimeout(r, 1_550));
    expect(flushAttempts).toBeGreaterThanOrEqual(2);
    expect(received).toContain("events");
  });
});
