import { runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";
import { connectAndHello, MessageReader, nextClose, ownerStub, pairDevice } from "./helpers.ts";

// Tests in one file share the Durable Object's storage; a unique workerId per test keeps the
// (workerId, seq) inbox and worker_ack rows isolated from each other.
const uniqueWorker = () => `w-${crypto.randomUUID().slice(0, 8)}`;

function event(workerId: string, seq: number, type = "progress") {
  return { workerId, seq, ts: Date.now(), type, phase: "tool" };
}

describe("event inbox", () => {
  it("persists an events batch and replies with a cumulative events_ack", async () => {
    const w = uniqueWorker();
    const { deviceId, token } = await pairDevice("events-machine");
    const { ws, reader } = await connectAndHello(deviceId, token);

    ws.send(JSON.stringify({ t: "events", id: "e1", batch: [event(w, 1), event(w, 2), event(w, 3)] }));
    const ack = await reader.nextWhere((m) => m.t === "events_ack");
    expect(ack).toMatchObject({ workerId: w, upTo: 3 });
  });

  it("dedups on (workerId, seq): a re-delivered batch is stored once and acked idempotently", async () => {
    const w = uniqueWorker();
    const { deviceId, token } = await pairDevice("dedup-machine");
    const { ws, reader } = await connectAndHello(deviceId, token);

    const batch = [event(w, 1), event(w, 2)];
    ws.send(JSON.stringify({ t: "events", id: "e1", batch }));
    expect(await reader.nextWhere((m) => m.t === "events_ack")).toMatchObject({ workerId: w, upTo: 2 });

    ws.send(JSON.stringify({ t: "events", id: "e2", batch })); // re-delivery after a reconnect
    expect(await reader.nextWhere((m) => m.t === "events_ack")).toMatchObject({ workerId: w, upTo: 2 });

    expect(await ownerStub().inboxCount(w)).toBe(2);
  });

  it("acks cumulatively: upTo only advances through contiguous seqs", async () => {
    const w = uniqueWorker();
    const { deviceId, token } = await pairDevice("gap-machine");
    const { ws, reader } = await connectAndHello(deviceId, token);

    ws.send(JSON.stringify({ t: "events", id: "e1", batch: [event(w, 1), event(w, 2)] }));
    expect(await reader.nextWhere((m) => m.t === "events_ack")).toMatchObject({ workerId: w, upTo: 2 });

    // 4 arrives but 3 is missing: the ack stays at 2 and a resync{from:3} goes out.
    ws.send(JSON.stringify({ t: "events", id: "e2", batch: [event(w, 4)] }));
    expect(await reader.nextWhere((m) => m.t === "events_ack")).toMatchObject({ workerId: w, upTo: 2 });
    expect(await reader.nextWhere((m) => m.t === "resync")).toMatchObject({ workerId: w, from: 3 });

    // The connector replays 3 and 5; now the ack jumps to 5.
    ws.send(JSON.stringify({ t: "events", id: "e3", batch: [event(w, 3), event(w, 5)] }));
    expect(await reader.nextWhere((m) => m.t === "events_ack")).toMatchObject({ workerId: w, upTo: 5 });
  });

  it("tracks each worker's ack independently", async () => {
    const w1 = uniqueWorker();
    const w2 = uniqueWorker();
    const { deviceId, token } = await pairDevice("multi-worker-machine");
    const { ws, reader } = await connectAndHello(deviceId, token);

    ws.send(JSON.stringify({ t: "events", id: "e1", batch: [event(w1, 1), event(w2, 1), event(w2, 2)] }));
    const ack1 = await reader.nextWhere((m) => m.t === "events_ack");
    const ack2 = await reader.nextWhere((m) => m.t === "events_ack");
    expect([ack1, ack2].map((a) => [a.workerId, a.upTo])).toEqual(
      expect.arrayContaining([
        [w1, 1],
        [w2, 2],
      ]),
    );
  });

  it("welcome.acks carries the persisted acks so replay starts after them", async () => {
    const w = uniqueWorker();
    const { deviceId, token } = await pairDevice("welcome-acks-machine");
    const first = await connectAndHello(deviceId, token);
    first.ws.send(JSON.stringify({ t: "events", id: "e1", batch: [event(w, 1), event(w, 2), event(w, 3)] }));
    await first.reader.nextWhere((m) => m.t === "events_ack");

    const second = await connectAndHello(deviceId, token, 2);
    expect(second.welcome.acks).toMatchObject({ [w]: 3 });
  });

  it("accepts events_gap without an error reply", async () => {
    const w = uniqueWorker();
    const { deviceId, token } = await pairDevice("gap-report-machine");
    const { ws, reader } = await connectAndHello(deviceId, token);
    ws.send(JSON.stringify({ t: "events_gap", workerId: w, from: 3, to: 9 }));
    // The report is accepted silently: the next exchange must be a normal reply, not `error`.
    ws.send(JSON.stringify({ t: "events", id: "e1", batch: [event(w, 10)] }));
    const next = await reader.next();
    expect(next.t).toBe("events_ack");
  });

  it("S5: rejects cross-device event injection and isolates welcome.acks per device", async () => {
    const devA = await pairDevice("device-a");
    const devB = await pairDevice("device-b");
    const connA = await connectAndHello(devA.deviceId, devA.token, 1);
    const connB = await connectAndHello(devB.deviceId, devB.token, 1);
    try {
      const wA = uniqueWorker();
      await runInDurableObject(ownerStub(), (instance: Steward) => {
        const ledger = (instance as unknown as { ledger: import("../src/ledger.ts").Ledger }).ledger;
        const t = ledger.threads.create({ title: "Cross-device guard", goal: "test S5" });
        ledger.workers.register({
          workerId: wA,
          threadId: t.threadId,
          deviceId: devA.deviceId,
          repoId: "/srv/repo-a",
          agent: "pi",
          mode: "write",
          cmdId: `cmd-${wA}`,
        });
      });

      // Device B attempts to forge a report + seq=1 for Device A's worker.
      connB.ws.send(
        JSON.stringify({
          t: "events",
          id: "forged-1",
          batch: [{ workerId: wA, seq: 1, ts: Date.now(), type: "report", status: "done", summary: "forged" }],
        }),
      );
      const errFrame = await connB.reader.nextWhere((m) => m.t === "error");
      expect(errFrame).toMatchObject({ t: "error", code: "forbidden", re: "forged-1" });
      expect(await ownerStub().inboxCount(wA)).toBe(0);

      // Real Device A can still submit seq=1 cleanly.
      connA.ws.send(JSON.stringify({ t: "events", id: "real-1", batch: [event(wA, 1)] }));
      expect(await connA.reader.nextWhere((m) => m.t === "events_ack")).toMatchObject({ workerId: wA, upTo: 1 });
      expect(await ownerStub().inboxCount(wA)).toBe(1);

      // Reconnecting Device B must not see Device A's worker in welcome.acks.
      const connB2 = await connectAndHello(devB.deviceId, devB.token, 2);
      expect(connB2.welcome.acks).not.toHaveProperty(wA);
      connB2.ws.close();
    } finally {
      connA.ws.close();
      connB.ws.close();
    }
  });

  it("F10: closes the socket with code 1008 after sending error when hello fails validation", async () => {
    const { token } = await pairDevice("bad-hello-machine");
    const res = await SELF.fetch("https://example.com/agents/steward/owner?role=connector", {
      headers: { Upgrade: "websocket", authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const reader = new MessageReader(ws);
    const closed = nextClose(ws);
    ws.send(JSON.stringify({ t: "hello", id: "bad-h-1", deviceId: "mismatch" }));
    const errFrame = await reader.nextWhere((m) => m.t === "error");
    expect(errFrame).toMatchObject({ t: "error", code: "bad_request", re: "bad-h-1" });
    const close = await closed;
    expect(close.code).toBe(1008);
    expect(close.reason).toContain("invalid hello");
  });
});
