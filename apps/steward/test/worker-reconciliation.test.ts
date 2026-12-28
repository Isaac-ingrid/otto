import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, pairDevice, pairFakeConnector, resetLedgerState, webLogin } from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

const ORIGIN = "https://example.com";

async function csrfFor(cookie: string): Promise<string> {
  const ws = await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } });
  expect(ws.status).toBe(200);
  const body = (await ws.json()) as { csrf: string };
  return body.csrf;
}

describe("worker reconciliation", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("F4: persists hello_rejected diagnostics (clears on valid hello), tracks worker events_gap, and supports reconcile API", async () => {
    const cookie = await webLogin();
    const csrf = await csrfFor(cookie);

    // 1. Connect with a valid device token, send malformed hello -> records hello_rejected diagnostic
    const { deviceId, token } = await pairDevice("diag-mac");
    const wsRes = await SELF.fetch(`${ORIGIN}/agents/steward/owner?role=connector`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
    });
    expect(wsRes.status).toBe(101);
    const badWs = wsRes.webSocket!;
    badWs.accept();
    badWs.send(JSON.stringify({ t: "hello", id: "h_bad_1", deviceId, protocol: { min: 1, max: 1 } }));
    await new Promise((r) => setTimeout(r, 80));
    try { badWs.close(); } catch { /* already closed by server */ }

    const snapAfterBad = (await (await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })).json()) as {
      machines: Array<{ id: string; lastDiagnostic: { code: string; upgradeHint?: boolean } | null }>;
    };
    const diagMachine = snapAfterBad.machines.find((m) => m.id === deviceId)!;
    expect(diagMachine.lastDiagnostic?.code).toBe("hello_rejected");
    expect(diagMachine.lastDiagnostic?.upgradeHint).toBe(true);

    // 2. Pair a healthy connector, seed a worker + events_gap, and test /app/api/workers/:id/reconcile
    const mac = await pairFakeConnector("healthy-mac", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-f4", name: "otto" }],
    });
    await mac.connect();

    let workerId = "";
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "事件断层恢复", goal: "test F4" });
      const w = instance.ledger.workers.register({
        workerId: "w_f4_gap",
        threadId: t.threadId,
        deviceId: mac.deviceId,
        repoId: "repo-f4",
        agent: "pi",
        mode: "write",
      });
      workerId = w.workerId;
    });

    await mac.emit("started", workerId, { sessionId: "s-f4", cwd: "/tmp/f4" });
    mac.ws!.send(JSON.stringify({ t: "events_gap", workerId, from: 2, to: 4 }));
    await new Promise((r) => setTimeout(r, 60));

    const snapWithGap = (await (await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })).json()) as {
      threads: Array<{ workers: Array<{ id: string; lastEventGap: { from: number; to: number } | null }> }>;
    };
    const wSnap = snapWithGap.threads.flatMap((t) => t.workers).find((w) => w.id === workerId)!;
    expect(wSnap.lastEventGap).toMatchObject({ from: 2, to: 4 });

    // Seed buffered post-gap report (seq 5) + settled (seq 6) in event_inbox without reducing yet,
    // so reconcileWorker must run full applyLedgerEvents() (draining outbound notifications, not
    // merely advancing processedUpTo).
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const nowMs = Date.now();
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${workerId}, 5, ${JSON.stringify({ workerId, seq: 5, ts: nowMs, type: "report", status: "done", summary: "断层恢复后完成汇报" })}, ${nowMs})
      `;
      instance.sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES (${workerId}, 6, ${JSON.stringify({ workerId, seq: 6, ts: nowMs, type: "settled", outcome: "reported" })}, ${nowMs})
      `;
      instance.sql`UPDATE worker_ack SET upTo = 6 WHERE workerId = ${workerId}`;
    });

    // Reconcile while online -> sends resync from 7, applies buffered events WITH notifications, and clears resolved gap
    const recOnline = await SELF.fetch(`${ORIGIN}/app/api/workers/${workerId}/reconcile`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie,
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({}),
    });
    expect(recOnline.status).toBe(200);
    expect(await recOnline.json()).toMatchObject({
      ok: true,
      status: "resync_sent",
      workerId,
      from: 7,
      applied: 2,
    });
    await new Promise((r) => setTimeout(r, 60));
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(workerId)?.state).toBe("idle");
      expect(instance.ledger.workers.get(workerId)?.lastEventGap).toBeNull();
      const notifyOutbound = instance.sql<{ id: string }>`
        SELECT id FROM sh_outbound WHERE id = ${`notify:report:${workerId}:5`}
      `[0];
      expect(notifyOutbound).toBeDefined();
    });

    // Disconnect machine -> reconcile returns honest machine_offline
    mac.close();
    await new Promise((r) => setTimeout(r, 50));
    const recOffline = await SELF.fetch(`${ORIGIN}/app/api/workers/${workerId}/reconcile`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie,
        "x-csrf-token": csrf,
      },
      body: JSON.stringify({}),
    });
    expect(recOffline.status).toBe(200);
    expect(await recOffline.json()).toMatchObject({ ok: false, status: "machine_offline", workerId });
  });
});
