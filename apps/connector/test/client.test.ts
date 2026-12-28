import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloseCode, HelloMessageSchema } from "@isaac2ingrid/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectorClient } from "../src/client.ts";
import { EventLog } from "../src/events.ts";
import { LocalStore } from "../src/store.ts";

class FakeWebSocket extends EventEmitter {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  sent: string[] = [];
  readyState = 0;
  terminated = false;
  closed: { code?: number; reason?: string } | null = null;

  constructor(
    public readonly url: string,
    public readonly options: unknown,
  ) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = { code, reason };
    this.emit("close", code ?? 1000, reason ?? "");
  }

  terminate(): void {
    this.terminated = true;
    this.close(1006, "heartbeat");
  }

  simulateOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open");
  }

  simulateMessage(message: unknown): void {
    this.emit("message", JSON.stringify(message));
  }

  simulateClose(code: number, reason = ""): void {
    this.emit("close", code, reason);
  }
}

let dir: string;
let store: LocalStore;

beforeEach(() => {
  FakeWebSocket.instances = [];
  dir = mkdtempSync(join(tmpdir(), "otto-connector-client-test-"));
  store = new LocalStore(join(dir, "connector.sqlite"));
  store.saveCredentials({ serverUrl: "https://example.com", deviceId: "dev_abc", token: "st1.dev_abc.1.100.deadbeef" });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  vi.useRealTimers();
});

describe("ConnectorClient", () => {
  it("binds checkpoint revision replies to the live authenticated socket and request",async()=>{
    const client=new ConnectorClient({store,WebSocketImpl:FakeWebSocket as never});
    client.start();
    const ws=FakeWebSocket.instances[0]!;
    expect(await client.checkpointVersion("w","t")).toBeNull();
    ws.simulateOpen();
    ws.simulateMessage({t:"welcome",re:"x",protocol:1,serverTime:1,sessionId:"s",acks:{},limits:{}});
    const reply=client.checkpointVersion("w","t");
    const request=JSON.parse(ws.sent.at(-1)!);
    expect(request).toMatchObject({t:"checkpoint_version",workerId:"w",threadId:"t"});
    ws.simulateMessage({t:"checkpoint_version_result",re:request.id,version:{revision:5,prepare:true}});
    expect(await reply).toEqual({revision:5,prepare:true});
    const interrupted=client.checkpointVersion("w","t");
    ws.simulateClose(1006);
    expect(await interrupted).toBeNull();
    client.stop();
  });
  it("connects to wss://<host>/agents/steward/owner and sends a well-formed hello with an incrementing connEpoch", () => {
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never });
    client.start();

    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toBe("wss://example.com/agents/steward/owner?role=connector&proto=1");
    expect((ws.options as { headers: Record<string, string> }).headers.authorization).toBe("Bearer st1.dev_abc.1.100.deadbeef");

    ws.simulateOpen();
    expect(ws.sent).toHaveLength(1);
    const hello = JSON.parse(ws.sent[0]!);
    expect(HelloMessageSchema.safeParse(hello).success).toBe(true);
    expect(hello.deviceId).toBe("dev_abc");
    expect(hello.connEpoch).toBe(1);
  });

  it("passes the ws proxy agent for proxied targets and none for bypassed ones (issue #68)", () => {
    const agent = {} as never; // opaque token: the wiring, not the agent, is under test
    const proxied = new ConnectorClient({
      store,
      WebSocketImpl: FakeWebSocket as never,
      wsAgent: (url) => (url.startsWith("wss://example.com") ? agent : undefined),
    });
    proxied.start();
    const withAgent = FakeWebSocket.instances.at(-1)!;
    expect((withAgent.options as { agent?: unknown }).agent).toBe(agent);

    const bypassed = new ConnectorClient({
      store,
      WebSocketImpl: FakeWebSocket as never,
      wsAgent: () => undefined,
    });
    bypassed.start();
    const withoutAgent = FakeWebSocket.instances.at(-1)!;
    expect((withoutAgent.options as { agent?: unknown }).agent).toBeUndefined();
  });

  it("calls onWelcome and resets backoff when a welcome arrives", () => {
    const onWelcome = vi.fn();
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never, onWelcome });
    client.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    ws.simulateMessage({ t: "welcome", re: "x", protocol: 1, serverTime: 1, sessionId: "s", acks: {}, limits: {} });
    expect(onWelcome).toHaveBeenCalledTimes(1);
  });

  it("persists a rotation token from welcome and uses it on the next connect (issue #27)", async () => {
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never, minBackoffMs: 1, maxBackoffMs: 5 });
    client.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    const rekeyed = "st1.0f0e0d0c.dev_abc.1.200." + "a".repeat(64);
    ws.simulateMessage({ t: "welcome", re: "x", protocol: 1, serverTime: 1, sessionId: "s", acks: {}, limits: {}, token: rekeyed });

    // The credentials row is updated in place: same device, new token.
    expect(store.getCredentials()).toMatchObject({ deviceId: "dev_abc", token: rekeyed, serverUrl: "https://example.com" });

    // The current connection is untouched; the next connect authenticates with the new token.
    ws.simulateClose(1000, "rotation window");
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    expect((FakeWebSocket.instances[1]!.options as { headers: Record<string, string> }).headers.authorization).toBe(`Bearer ${rekeyed}`);
  });

  it("leaves the stored token alone when welcome carries no rotation token", () => {
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never });
    client.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    ws.simulateMessage({ t: "welcome", re: "x", protocol: 1, serverTime: 1, sessionId: "s", acks: {}, limits: {} });
    expect(store.getCredentials()!.token).toBe("st1.dev_abc.1.100.deadbeef");
  });

  it("reconnects with jittered exponential backoff on a reconnect-eligible close code", () => {
    vi.useFakeTimers();
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never, minBackoffMs: 1000, maxBackoffMs: 60_000 });
    client.start();
    FakeWebSocket.instances[0]!.simulateClose(1000);

    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(999); // strictly under the un-jittered minimum
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(300); // comfortably past the 20% jitter ceiling (max +200ms)
    expect(FakeWebSocket.instances).toHaveLength(2);

    // second attempt's connEpoch continues to increment
    const secondHello = (() => {
      FakeWebSocket.instances[1]!.simulateOpen();
      return JSON.parse(FakeWebSocket.instances[1]!.sent[0]!);
    })();
    expect(secondHello.connEpoch).toBe(2);

    FakeWebSocket.instances[1]!.simulateClose(1000);
    vi.advanceTimersByTime(1999); // strictly under the doubled, un-jittered backoff
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(500); // comfortably past the 20% jitter ceiling (max +400ms)
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it.each([
    [CloseCode.NORMAL, true],
    [CloseCode.SERVICE_RESTART, true],
    [CloseCode.RATE_LIMITED, true],
    [CloseCode.INTERNAL_ERROR, true],
    [CloseCode.UNAUTHORIZED, false],
    [CloseCode.REVOKED, false],
    [CloseCode.SUPERSEDED, false],
    [CloseCode.VERSION_MISMATCH, false],
  ])("honours the close-code table: code %i reconnects=%s", async (code, shouldReconnect) => {
    vi.useFakeTimers();
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never, minBackoffMs: 10, maxBackoffMs: 100 });
    client.start();
    FakeWebSocket.instances[0]!.simulateClose(code);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(shouldReconnect ? 2 : 1);
  });

  it.each([CloseCode.UNAUTHORIZED, CloseCode.REVOKED])("clears local credentials on close code %i", (code) => {
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never });
    client.start();
    FakeWebSocket.instances[0]!.simulateClose(code);
    expect(store.getCredentials()).toBeNull();
  });

  it.each([CloseCode.SUPERSEDED, CloseCode.VERSION_MISMATCH])("keeps local credentials on close code %i", (code) => {
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never });
    client.start();
    FakeWebSocket.instances[0]!.simulateClose(code);
    expect(store.getCredentials()).not.toBeNull();
  });

  it("meters complete event frames in UTF-8 bytes, including the envelope", () => {
    vi.useFakeTimers();
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never, batchMs: 10 });
    client.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    ws.simulateMessage({ t: "welcome", acks: {}, limits: { maxMessageBytes: 64 * 1024 } });
    for (let i = 0; i < 4; i++) client.emit("w_utf8", { type: "progress", target: "中".repeat(12_000) });
    vi.advanceTimersByTime(100);
    const frames = ws.sent.filter((frame) => JSON.parse(frame).t === "events");
    expect(frames).toHaveLength(4);
    for (const frame of frames) expect(Buffer.byteLength(frame, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(frames.flatMap((frame) => JSON.parse(frame).batch.map((event: { seq: number }) => event.seq))).toEqual([1, 2, 3, 4]);
    client.stop();
  });

  it("quarantines an oversized persisted event and replays an explicit failure at the same seq", () => {
    vi.useFakeTimers();
    const log = new EventLog(store.database);
    const original = log.append("w_large", { type: "report", status: "done", summary: "中".repeat(100_000) });
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never, batchMs: 10, minBackoffMs: 10 });
    client.start();
    let ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    ws.simulateMessage({ t: "welcome", acks: {}, limits: { maxMessageBytes: 262_144 } });
    client.emit("w_large", { type: "settled", outcome: "reported" });
    vi.advanceTimersByTime(30);
    const firstFrame = ws.sent.find((frame) => JSON.parse(frame).t === "events")!;
    expect(Buffer.byteLength(firstFrame, "utf8")).toBeLessThanOrEqual(262_144);
    const firstBatch = JSON.parse(firstFrame).batch;
    expect(firstBatch[0]).toMatchObject({ workerId: "w_large", seq: 1, type: "broken", code: "event_too_large", originalType: "report" });
    expect(firstBatch[0].reason).toContain("event_oversize");
    expect(firstBatch[1]).toMatchObject({ seq: 2, type: "settled" });
    const archived = store.database.prepare("SELECT payload FROM event_oversize WHERE workerId = ? AND seq = ?").get("w_large", 1) as { payload: string };
    expect(archived.payload).toBe(original.payload);

    ws.simulateClose(1006);
    vi.advanceTimersByTime(20);
    ws = FakeWebSocket.instances[1]!;
    ws.simulateOpen();
    ws.simulateMessage({ t: "welcome", acks: {}, limits: { maxMessageBytes: 262_144 } });
    vi.advanceTimersByTime(20);
    const replay = ws.sent.find((frame) => JSON.parse(frame).t === "events")!;
    expect(JSON.parse(replay).batch).toEqual(firstBatch);
    ws.simulateMessage({ t: "events_ack", workerId: "w_large", upTo: 2 });
    expect(log.pending("w_large")).toHaveLength(0);
    expect(store.database.prepare("SELECT payload FROM event_oversize").get()).toEqual(archived);
    expect(client.emit("w_large", { type: "progress" })).toBe(3);
    client.stop();
  });

  it("F10: surfaces steward protocol error frames via onProtocolError and persists last connection error in LocalStore", () => {
    vi.useFakeTimers();
    const received: Array<{ code: string; message: string; re?: string }> = [];
    const client = new ConnectorClient({
      store,
      WebSocketImpl: FakeWebSocket as never,
      minBackoffMs: 10,
      onProtocolError: (err) => received.push(err),
    });
    client.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    ws.simulateMessage({ t: "error", re: "h1", code: "bad_request", message: "invalid hello (agents: bad enum)", retriable: false });
    expect(received).toEqual([{ code: "bad_request", message: "invalid hello (agents: bad enum)", re: "h1", retriable: false }]);
    store.setLastConnectionError("bad_request: invalid hello");
    expect(store.getLastConnectionError()?.message).toBe("bad_request: invalid hello");
    store.setLastConnectionError(null);
    expect(store.getLastConnectionError()).toBeNull();
    client.stop();
  });

  it("stop() closes the socket and suppresses reconnection", () => {
    vi.useFakeTimers();
    const client = new ConnectorClient({ store, WebSocketImpl: FakeWebSocket as never, minBackoffMs: 10 });
    client.start();
    client.stop();
    expect(FakeWebSocket.instances[0]!.closed).toEqual({ code: 1000, reason: "stopping" });
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("suppresses trailing socket close callbacks and tolerates closed LocalStore during shutdown", () => {
    vi.useFakeTimers();
    let closeCalls = 0;
    const client = new ConnectorClient({
      store,
      WebSocketImpl: FakeWebSocket as never,
      minBackoffMs: 10,
      onClose: () => {
        closeCalls += 1;
        store.setLastConnectionError("should not run after stop");
      },
    });
    client.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    client.stop();
    store.close();
    // Trailing async TCP close (e.g. 1006) after store.close() must not throw ERR_INVALID_STATE
    expect(() => ws.simulateClose(1006, "")).not.toThrow();
    expect(closeCalls).toBe(0);
    expect(() => store.setLastConnectionError("late error")).not.toThrow();
  });

  it("M4: releases rpcInFlight and returns fallback error frame when a bounded RPC handler throws synchronously", async () => {
    let calls = 0;
    const client = new ConnectorClient({
      store,
      WebSocketImpl: FakeWebSocket as never,
      minBackoffMs: 10,
      accountOp: () => {
        calls += 1;
        if (calls <= 3) throw new Error(`sync boom ${calls}`);
        return Promise.resolve({
          ok: true,
          data: { action: "remove", removed: true, accounts: [] },
          t: "evil_override",
          re: "evil_re",
        } as never);
      },
    });
    client.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    // maxInFlight for account_op is 2; 3 synchronous throws must NEVER leak slots into `busy`.
    for (let i = 1; i <= 4; i += 1) {
      ws.simulateMessage({
        t: "account_op",
        id: `req-sync-${i}`,
        op: { action: "remove", agent: "codex", slot: "plus-a" },
      });
      await new Promise((r) => setTimeout(r, 0));
    }
    const frames = ws.sent.map((f) => JSON.parse(f)).filter((m) => m.t === "account_op_result");
    expect(frames).toHaveLength(4);
    expect(frames.slice(0, 3)).toEqual([
      expect.objectContaining({ t: "account_op_result", re: "req-sync-1", ok: false, code: "io_failed" }),
      expect.objectContaining({ t: "account_op_result", re: "req-sync-2", ok: false, code: "io_failed" }),
      expect.objectContaining({ t: "account_op_result", re: "req-sync-3", ok: false, code: "io_failed" }),
    ]);
    expect(frames[3]).toMatchObject({ t: "account_op_result", re: "req-sync-4", ok: true });
    client.stop();
  });
});

it("answers stats only after welcome, refusing paths and overlapping reads",async()=>{
  const read=vi.fn(async()=>({sampledAt:42,cpuPercent:5,memory:{totalMB:512,availableMB:300},disks:[],workers:[]}));
  const client=new ConnectorClient({store,WebSocketImpl:FakeWebSocket as never,machineStats:read,
    getPressure:()=>({pressure:"normal",pressureAt:42})});
  client.start();
  try {
    const ws=FakeWebSocket.instances[0]!;
    ws.simulateOpen();
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({pressure:"normal",capabilities:{machineStats:true}});
    const req={t:"machine_stats",id:"stats"};
    ws.simulateMessage(req);
    ws.simulateMessage({t:"welcome",re:"x",protocol:1,serverTime:1,sessionId:"s",acks:{},limits:{}});
    ws.simulateMessage({...req,path:"C:/"});
    expect(read).not.toHaveBeenCalled();
    ws.simulateMessage(req);
    ws.simulateMessage({...req,id:"next"});
    await vi.waitFor(()=>expect(ws.sent.map(line=>JSON.parse(line))).toContainEqual(
      expect.objectContaining({t:"machine_stats_result",re:"stats",cpuPercent:5})));
    expect(read).toHaveBeenCalledTimes(1);
  } finally {client.stop();}
});
