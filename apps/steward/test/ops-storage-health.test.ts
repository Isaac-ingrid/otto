import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, resetLedgerState, webLogin } from "./helpers.ts";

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

describe("ops storage health", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("F3 + F7: exposes storage health, FTS5 integrity/rebuild, retention prune, recent sh_run, and autoHops circuit-breaker reset", async () => {
    await ownerStub().configureBrowserPasswordForTests("strong-ops-pass-12345");
    const loginStrong = await SELF.fetch(`${ORIGIN}/auth/password`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ password: "strong-ops-pass-12345" }),
    });
    expect(loginStrong.status).toBe(200);
    const cookie = loginStrong.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = await csrfFor(cookie);

    // Also open a one-time link session to verify N6 rejects mutating ops actions on link sessions
    const linkCookie = await webLogin();
    const linkCsrf = await csrfFor(linkCookie);

    let trippedThreadId = "";
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "熔断巡检任务", goal: "verify ops panel" });
      trippedThreadId = t.threadId;
      instance.ledger.threads.setAutoHops(t.threadId, 8);
      instance.ledger.runs.open("user:op_f7_1", "user", "检查状态", { routedThreadId: t.threadId, channel: "web" });
      instance.ledger.runs.countDispatch("user:op_f7_1");
      instance.ledger.runs.settle("user:op_f7_1", { status: "ok", text: "done" });

      // Seed one expired processed inbox row + one unprocessed row to verify prune safety
      const old20d = Date.now() - 20 * 86_400_000;
      instance.sql`INSERT INTO worker_ack (workerId, upTo, processedUpTo) VALUES ('w_ops', 2, 1)`;
      instance.sql`INSERT INTO event_inbox (workerId, seq, payload, receivedAt) VALUES ('w_ops', 1, '{"type":"progress"}', ${old20d})`;
      instance.sql`INSERT INTO event_inbox (workerId, seq, payload, receivedAt) VALUES ('w_ops', 2, '{"type":"progress"}', ${old20d})`;
    });

    const opsRes = await SELF.fetch(`${ORIGIN}/app/api/ops`, { headers: { cookie } });
    expect(opsRes.status).toBe(200);
    const ops = (await opsRes.json()) as {
      storage: { tables: Array<{ table: string; rows: number; estimatedBytes: number }>; unprocessedInbox: number; totalRows: number };
      fts: { ok: boolean; ftsRows: number; threadRows: number };
      runs: Array<{ operationId: string; dispatchCount: number; status: string }>;
      circuitBreakers: Array<{ threadId: string; autoHops: number; tripped: boolean }>;
      maxAutoHops: number;
    };
    expect(ops.storage.tables.length).toBeGreaterThanOrEqual(10);
    expect(ops.storage.unprocessedInbox).toBe(1);
    expect(ops.fts).toMatchObject({ ok: true, ftsRows: 1, threadRows: 1 });
    expect(ops.runs.some((r) => r.operationId === "user:op_f7_1" && r.dispatchCount === 1)).toBe(true);
    expect(ops.circuitBreakers).toEqual([
      expect.objectContaining({ threadId: trippedThreadId, autoHops: 8, tripped: true }),
    ]);

    // GET /app/api/runs alias returns matching runs + circuitBreakers
    const runsRes = await SELF.fetch(`${ORIGIN}/app/api/runs`, { headers: { cookie } });
    expect(runsRes.status).toBe(200);
    const runsBody = (await runsRes.json()) as { runs: unknown[]; circuitBreakers: unknown[]; maxAutoHops: number };
    expect(runsBody.runs).toHaveLength(ops.runs.length);
    expect(runsBody.circuitBreakers).toHaveLength(1);

    // Simulate FTS drift by deleting from sh_thread_fts, verify check_fts catches it and rebuild_fts repairs it
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.sql`DELETE FROM sh_thread_fts`;
    });
    const postOps = (body: Record<string, unknown>) =>
      SELF.fetch(`${ORIGIN}/app/api/ops`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          cookie,
          "x-csrf-token": csrf,
        },
        body: JSON.stringify(body),
      });

    const chk = await (await postOps({ id: "ops_chk_0001", action: "check_fts" })).json() as { fts: { ok: boolean } };
    expect(chk.fts.ok).toBe(false);

    // N6: link session can run read-only check_fts, but mutating ops actions fail closed with 403 reauth_required
    const postOpsAsLink = (body: Record<string, unknown>) =>
      SELF.fetch(`${ORIGIN}/app/api/ops`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          cookie: linkCookie,
          "x-csrf-token": linkCsrf,
        },
        body: JSON.stringify(body),
      });
    expect((await postOpsAsLink({ id: "ops_lnk_chk1", action: "check_fts" })).status).toBe(200);
    for (const deniedBody of [
      { id: "ops_lnk_prn1", action: "prune_retention" },
      { id: "ops_lnk_reb1", action: "rebuild_fts" },
      { id: "ops_lnk_rst1", action: "reset_auto_hops", threadId: trippedThreadId },
    ]) {
      const denied = await postOpsAsLink(deniedBody);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: "reauth_required" });
    }

    const reb = await (await postOps({ id: "ops_reb_0001", action: "rebuild_fts" })).json() as {
      rebuilt: { indexedThreads: number; integrity: { ok: boolean } };
    };
    expect(reb.rebuilt.indexedThreads).toBe(1);
    expect(reb.rebuilt.integrity.ok).toBe(true);

    // Prune removes only seq=1 (processed) and preserves seq=2 (unprocessed)
    const pruned = await (await postOps({ id: "ops_prn_0001", action: "prune_retention" })).json() as {
      pruned: { eventInbox: number };
      ops: { storage: { unprocessedInbox: number } };
    };
    expect(pruned.pruned.eventInbox).toBe(1);
    expect(pruned.ops.storage.unprocessedInbox).toBe(1);

    // Reset autoHops clears the circuit breaker
    const resetRes = await (await postOps({ id: "ops_rst_0001", action: "reset_auto_hops", threadId: trippedThreadId })).json() as {
      ops: { circuitBreakers: unknown[] };
    };
    expect(resetRes.ops.circuitBreakers).toHaveLength(0);
  });
});
