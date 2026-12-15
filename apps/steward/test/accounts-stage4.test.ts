// ADR-0028 Stage 4 — Web remote account slot management over the online-only account RPC:
// - `POST /app/api/machines/:deviceId/accounts` gates: recent strong sign-in, CSRF/Origin, request-id
//   idempotency, strict op schema (device-code login is Codex-only);
// - offline machines fail immediately and nothing ever lands in the outbox / offline dispatch queue;
// - a dropped connection fails the in-flight op and a reconnect never replays it;
// - `account_status` frames settle device-code challenges by `loginId` and refresh slot summaries.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { AgentAccountSummary } from "@isaac2ingrid/protocol";
import type { Ledger } from "../src/ledger.ts";
import type { SqlExecutor } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import {
  FULL_AGENT_CAPS,
  configureAndBind,
  connectAndHello,
  connectWeb,
  openBrowserSession,
  ownerStub,
  pairDevice,
  resetLedgerState,
  waitForCondition,
} from "./helpers.ts";

const ORIGIN = "https://example.com";
const PASSWORD = "strong-pass-123456";
type Json = Record<string, unknown>;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser(kind: "password" | "link") {
  const s = await openBrowserSession({ auth: kind, password: PASSWORD, origin: ORIGIN });
  return { cookie: s.cookie, post: s.postJson, get: s.getJson };
}

function summary(slot: string, extra: Partial<AgentAccountSummary> = {}): AgentAccountSummary {
  return {
    agent: "codex",
    slot,
    managed: slot !== "default",
    enabled: true,
    needsSignIn: false,
    priority: slot === "default" ? 0 : 100,
    authStatus: "ready",
    ...extra,
  };
}

async function connectBox(deviceId: string, token: string, opts: { accountOps?: boolean; epoch?: number } = {}) {
  return connectAndHello(deviceId, token, opts.epoch ?? 1, {
    machine: { name: "acct-box", memTotalMB: 65536, memFreeMB: 32000 },
    ...(opts.accountOps === false ? {} : { capabilities: { accountOps: true } }),
    agents: [{ kind: "codex", version: "0.175.0", authStatus: "ready", capabilities: FULL_AGENT_CAPS }],
    accounts: [summary("default")],
    repos: [{ repoId: "/srv/otto", name: "otto", path: "/srv/otto", defaultBranch: "main", remote: "git@example:otto.git" }],
    limits: { maxWorkers: 4, running: 0 },
  });
}

async function queuedForDevice(deviceId: string): Promise<{ outbox: number; offline: number }> {
  return runInDurableObject(ownerStub(), (instance: Steward) => {
    const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
    const outbox = sql<{ n: number }>`SELECT COUNT(*) AS n FROM outbox WHERE deviceId = ${deviceId}`[0]!.n;
    const offline = sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_offline_dispatch WHERE deviceId = ${deviceId}`[0]!.n;
    return { outbox, offline };
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("ADR-0028 Stage 4 — remote account slot management over online-only RPC", () => {
  it("enforces recent strong sign-in and strict op schema, and fails offline machines without queueing", async () => {
    const { deviceId } = await pairDevice("acct-offline");
    const strong = await browser("password");
    const weak = await browser("link");
    const path = `/app/api/machines/${deviceId}/accounts`;

    const reauth = await weak.post(path, { id: "req-weak-0001", action: "login_start", agent: "codex", slot: "plus-a" });
    expect(reauth).toEqual({ status: 403, data: { error: "reauth_required" } });

    const claudeLogin = await strong.post(path, { id: "req-claude-0001", action: "login_start", agent: "claude-code", slot: "work" });
    expect(claudeLogin.status).toBe(400);
    expect(claudeLogin.data.error).toBe("invalid_account_op");
    const reserved = await strong.post(path, { id: "req-reserved-01", action: "remove", agent: "codex", slot: "default" });
    expect(reserved.status).toBe(400);
    const noId = await strong.post(path, { action: "upsert", agent: "codex", slot: "plus-a" });
    expect(noId.status).toBe(400);

    for (const op of [
      { action: "login_start", agent: "codex", slot: "plus-a" },
      { action: "upsert", agent: "codex", slot: "plus-a" },
      { action: "remove", agent: "codex", slot: "plus-a" },
    ]) {
      const res = await strong.post(path, { id: `req-off-${op.action}`, ...op });
      expect(res.status, op.action).toBe(409);
      expect(res.data.error).toBe("machine_offline");
    }
    expect(await queuedForDevice(deviceId)).toEqual({ outbox: 0, offline: 0 });
    expect((await strong.post("/app/api/machines/dev_unknown_x/accounts", { id: "req-unknown-01", action: "upsert", agent: "codex", slot: "x" })).status).toBe(404);
  });

  it("adds a slot, runs device-code sign-in to completion via account_status, and replays by request id", async () => {
    const { deviceId, token } = await pairDevice("acct-online");
    const { ws, reader } = await connectBox(deviceId, token);
    const owner = await browser("password");
    const path = `/app/api/machines/${deviceId}/accounts`;

    // 1. upsert -> account_op frame -> account_op_result
    const upsertBody = { id: "req-upsert-0001", action: "upsert", agent: "codex", slot: "plus-b" };
    const upsertP = owner.post(path, upsertBody);
    const upsertFrame = await reader.nextWhere((m) => m.t === "account_op");
    expect(upsertFrame.op).toEqual({ action: "upsert", agent: "codex", slot: "plus-b" });
    const afterAdd = [summary("default"), summary("plus-b", { needsSignIn: true, authStatus: "unauthenticated" })];
    ws.send(JSON.stringify({
      t: "account_op_result",
      re: upsertFrame.id,
      ok: true,
      data: { action: "upsert", created: true, account: afterAdd[1], accounts: afterAdd, autoSelectionNotice: true },
    }));
    const upsert = await upsertP;
    expect(upsert.status).toBe(200);
    expect(upsert.data).toMatchObject({ ok: true, id: "req-upsert-0001", action: "upsert", created: true, autoSelectionNotice: true });

    const view1 = await owner.get(path);
    const codex1 = (view1.data.agents as Array<{ agent: string; slots: Array<{ slot: string; status: string }> }>).find((g) => g.agent === "codex")!;
    expect(codex1.slots.find((s) => s.slot === "plus-b")?.status).toBe("needsSignIn");

    // 2. same id + same body replays without a second frame; same id + different body conflicts
    const replay = await owner.post(path, upsertBody);
    expect(replay).toEqual(upsert);
    const conflict = await owner.post(path, { ...upsertBody, slot: "plus-c" });
    expect(conflict.status).toBe(409);
    expect(conflict.data.error).toBe("id_conflict");
    await sleep(150);
    expect(reader.has((m) => m.t === "account_op")).toBe(false);

    // 3. login_start returns the public challenge; GET exposes it as pending
    const loginP = owner.post(path, { id: "req-login-00001", action: "login_start", agent: "codex", slot: "plus-b" });
    const loginFrame = await reader.nextWhere((m) => m.t === "account_op");
    const expiresAt = Date.now() + 15 * 60_000;
    ws.send(JSON.stringify({
      t: "account_op_result",
      re: loginFrame.id,
      ok: true,
      data: {
        action: "login_start",
        loginId: "login_plusb_1",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "ABCD-12345",
        expiresAt,
        accounts: [summary("default"), summary("plus-b", { needsSignIn: true, authStatus: "unauthenticated", loginActive: true })],
      },
    }));
    const login = await loginP;
    expect(login.status).toBe(200);
    expect(login.data).toMatchObject({ loginId: "login_plusb_1", userCode: "ABCD-12345", verificationUrl: "https://auth.openai.com/codex/device" });
    const pending = await owner.get(path);
    expect(pending.data.logins).toEqual([
      expect.objectContaining({ loginId: "login_plusb_1", slot: "plus-b", status: "pending", userCode: "ABCD-12345" }),
    ]);
    // Shared WS-snapshot contract: snapshot.machines[i].accountLogins mirrors live challenges.
    const snapPending = (await owner.get("/app/api/workspace")).data;
    const snapMachinePending = (snapPending.machines as Array<{ id: string; accountLogins: unknown[] }>).find(
      (m) => m.id === deviceId,
    );
    expect(snapMachinePending?.accountLogins).toEqual([
      expect.objectContaining({ loginId: "login_plusb_1", slot: "plus-b", status: "pending", userCode: "ABCD-12345" }),
    ]);

    // 4. stale account_status for another loginId is ignored; the matching one settles it
    ws.send(JSON.stringify({
      t: "account_status", loginId: "login_other", agent: "codex", slot: "plus-b", status: "failed",
      accounts: [summary("default"), summary("plus-b", { needsSignIn: true, authStatus: "unauthenticated", loginActive: true })],
    }));
    ws.send(JSON.stringify({
      t: "account_status", loginId: "login_plusb_1", agent: "codex", slot: "plus-b", status: "completed",
      accounts: [summary("default"), summary("plus-b")],
    }));
    const settled = await waitForCondition(
      async () => (await owner.get(path)).data,
      (d) => ((d.logins as Array<{ status: string }>)[0]?.status) === "completed",
      "account_status completed",
    );
    expect(settled.logins).toEqual([expect.objectContaining({ loginId: "login_plusb_1", status: "completed" })]);
    const codex2 = (settled.agents as Array<{ agent: string; slots: Array<{ slot: string; status: string }> }>).find((g) => g.agent === "codex")!;
    expect(codex2.slots.find((s) => s.slot === "plus-b")?.status).toBe("ready");
    const snapSettled = (await owner.get("/app/api/workspace")).data;
    const snapMachineSettled = (snapSettled.machines as Array<{ id: string; accountLogins: unknown[] }>).find(
      (m) => m.id === deviceId,
    );
    expect(snapMachineSettled?.accountLogins).toEqual([
      expect.objectContaining({ loginId: "login_plusb_1", status: "completed" }),
    ]);

    // 5. Connector-side refusals map to HTTP errors with their code
    const removeP = owner.post(path, { id: "req-remove-0001", action: "remove", agent: "codex", slot: "plus-b" });
    const removeFrame = await reader.nextWhere((m) => m.t === "account_op");
    ws.send(JSON.stringify({ t: "account_op_result", re: removeFrame.id, ok: false, code: "slot_in_use", message: "1 running worker" }));
    const removed = await removeP;
    expect(removed.status).toBe(409);
    expect(removed.data).toMatchObject({ error: "slot_in_use", message: "1 running worker" });

    expect(await queuedForDevice(deviceId)).toEqual({ outbox: 0, offline: 0 });
    ws.close();
  });

  it("fails an in-flight op on disconnect, never replays it on reconnect, and refuses old or silent connectors", async () => {
    const { deviceId, token } = await pairDevice("acct-drop");
    const first = await connectBox(deviceId, token);
    const owner = await browser("password");
    const path = `/app/api/machines/${deviceId}/accounts`;

    const dropP = owner.post(path, { id: "req-drop-00001", action: "upsert", agent: "codex", slot: "plus-a", enabled: false });
    await first.reader.nextWhere((m) => m.t === "account_op");
    first.ws.close();
    const dropped = await dropP;
    expect(dropped.status).toBe(409);
    expect(dropped.data.error).toBe("machine_offline");

    const second = await connectBox(deviceId, token, { epoch: 2 });
    await sleep(300);
    expect(second.reader.has((m) => m.t === "account_op")).toBe(false);
    expect(await queuedForDevice(deviceId)).toEqual({ outbox: 0, offline: 0 });

    // A connector that never answers times out instead of hanging the request.
    await ownerStub().setAccountOpTimeoutsForTest(200);
    const silent = await owner.post(path, { id: "req-silent-0001", action: "upsert", agent: "codex", slot: "plus-a" });
    expect(silent.status).toBe(504);
    expect(silent.data.error).toBe("account_op_timeout");
    second.ws.close();

    // An older connector without the capability is refused up front.
    const { deviceId: oldId, token: oldToken } = await pairDevice("acct-old");
    const old = await connectBox(oldId, oldToken, { accountOps: false });
    const unsupported = await owner.post(`/app/api/machines/${oldId}/accounts`, { id: "req-old-000001", action: "upsert", agent: "codex", slot: "plus-a" });
    expect(unsupported.status).toBe(409);
    expect(unsupported.data.error).toBe("unsupported");
    expect(old.reader.has((m) => m.t === "account_op")).toBe(false);
    old.ws.close();
  });

  it("ignores late account_status after slot removal, isolates concurrent aborting retries, enforces readJson bounds, and pushes workspace_changed on revoke", async () => {
    const { deviceId, token } = await pairDevice("acct-hardening");
    const { ws, reader } = await connectBox(deviceId, token);
    const owner = await browser("password");
    const path = `/app/api/machines/${deviceId}/accounts`;

    // 1. MF4: Late `account_status` for a removed slot must NOT resurrect an entry in `logins`,
    // and phantom `cancelled` status without an active challenge is ignored.
    ws.send(JSON.stringify({
      t: "account_status",
      loginId: "login_ghost_removed",
      agent: "codex",
      slot: "ghost-slot",
      status: "cancelled",
      accounts: [summary("default")],
    }));
    ws.send(JSON.stringify({ t: "ping", id: "ping-ghost-flush" }));
    await reader.nextWhere((m) => m.t === "pong");
    const afterGhost = (await owner.get(path)).data;
    expect(afterGhost.logins).toEqual([]);

    // 2. MF6: Rate-limit-parked idle worker surfaces `parkedWorkers: 1` on GET /accounts so UI knows force is required.
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const s = raw as unknown as { ledger: Ledger; sql: SqlExecutor };
      const th = s.ledger.threads.create({ title: "Parked worker check", goal: "Verify parkedWorkers count" });
      s.ledger.workers.register({
        workerId: "w-parked-1",
        threadId: th.threadId,
        deviceId,
        repoId: "/srv/repo",
        agent: "codex",
        account: null,
        mode: "write",
        hasWorktree: true,
      });
      s.sql.bind(raw)`UPDATE sh_worker SET state = 'idle', lastOutcome = 'error:rate_limited' WHERE workerId = 'w-parked-1'`;
    });
    const detail = (await owner.get(path)).data;
    const codexGroup = (detail.agents as Array<{ agent: string; slots: Array<{ slot: string; activeWorkers: number; parkedWorkers: number }> }>).find((g) => g.agent === "codex")!;
    expect(codexGroup.slots.find((s) => s.slot === "default")).toMatchObject({ activeWorkers: 0, parkedWorkers: 1 });

    // 3. MF5 + shared leaf readJson: concurrent same-id retry survives caller A abort,
    //    separate DO inFlight maps stay isolated, and >4 KiB / invalid bodies fail cleanly via http-json.ts.
    const { handleMachineAccountsMutation } = await import("../src/account-ops-api.ts");
    let releaseRpc!: () => void;
    let rpcStarted!: () => void;
    const rpcStartedP = new Promise<void>((r) => { rpcStarted = r; });
    let rpcCalls = 0;
    let rpcAborted = false;
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const s = raw as unknown as { ledger: Ledger };
      const inFlightA = new Map();
      const inFlightB = new Map();
      const makeReq = (id: string, slot: string, signal?: AbortSignal) =>
        new Request(`https://otto.test/app/api/machines/${deviceId}/accounts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, action: "upsert", agent: "codex", slot }),
          signal,
        });

      const acA = new AbortController();
      const depsA = {
        ledger: s.ledger,
        inFlight: inFlightA,
        audit: () => {},
        accountOp: async (input: { deviceId: string; op: { slot: string } }, sig: AbortSignal) => {
          rpcCalls += 1;
          rpcStarted();
          sig.addEventListener("abort", () => { rpcAborted = true; });
          await new Promise<void>((r) => { releaseRpc = r; });
          return {
            action: "upsert" as const,
            created: true,
            account: summary(input.op.slot),
            accounts: [summary("default"), summary(input.op.slot)],
          };
        },
      };

      const oversized = new Request(`https://otto.test/app/api/machines/${deviceId}/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "req-big-0001", action: "upsert", agent: "codex", slot: "a".repeat(5000) }),
      });
      await expect(
        handleMachineAccountsMutation(oversized, deviceId, { recent: true }, depsA),
      ).rejects.toMatchObject({ code: "too_large", status: 413 });
      const malformed = new Request(`https://otto.test/app/api/machines/${deviceId}/accounts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      });
      await expect(
        handleMachineAccountsMutation(malformed, deviceId, { recent: true }, depsA),
      ).rejects.toMatchObject({ code: "bad_request", status: 400 });

      const call1 = handleMachineAccountsMutation(makeReq("req-dedup-0001", "plus-c", acA.signal), deviceId, { recent: true }, depsA);
      const call2 = handleMachineAccountsMutation(makeReq("req-dedup-0001", "plus-c"), deviceId, { recent: true }, depsA);
      await rpcStartedP;
      // Separate DO instance with its own `inFlightB` map does NOT collide with `inFlightA` (no 409 id_conflict).
      const callOtherDo = handleMachineAccountsMutation(
        makeReq("req-dedup-0001", "plus-other"),
        deviceId,
        { recent: true },
        {
          ledger: s.ledger,
          inFlight: inFlightB,
          audit: () => {},
          accountOp: async () => ({
            action: "upsert" as const,
            created: true,
            account: summary("plus-other"),
            accounts: [summary("default"), summary("plus-other")],
          }),
        },
      );
      expect((await callOtherDo).status).toBe(200);

      // Caller A aborts -> Caller A fails, but underlying RPC stays alive and Caller B succeeds!
      acA.abort();
      await expect(call1).rejects.toThrow();
      expect(rpcAborted).toBe(false);
      releaseRpc();
      const res2 = await call2;
      expect(res2.status).toBe(200);
      expect(rpcCalls).toBe(1);
    });

    // 4. Shared WS-snapshot contract: revoking a machine with an active login clears accountLogins and pushes workspace_changed.
    const webConn = await connectWeb(owner.cookie, { view: "workspace" });
    const loginP = owner.post(path, { id: "req-rev-login-1", action: "login_start", agent: "codex", slot: "plus-rev" });
    const loginFrame = await reader.nextWhere((m) => m.t === "account_op");
    ws.send(JSON.stringify({
      t: "account_op_result",
      re: loginFrame.id,
      ok: true,
      data: {
        action: "login_start",
        loginId: "login_revoke_1",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "REV1-2345",
        expiresAt: Date.now() + 15 * 60_000,
        accounts: [summary("default"), summary("plus-rev", { needsSignIn: true, authStatus: "unauthenticated", loginActive: true })],
      },
    }));
    expect((await loginP).status).toBe(200);
    await webConn.reader.nextWhere((m) => m.t === "workspace_changed");

    await ownerStub().revoke(deviceId);
    await webConn.reader.nextWhere((m) => m.t === "workspace_changed");
    const snapAfterRevoke = (await owner.get("/app/api/workspace")).data;
    const revokedMachine = (snapAfterRevoke.machines as Array<{ id: string; revoked: boolean; accountLogins: unknown[] }>).find(
      (m) => m.id === deviceId,
    );
    expect(revokedMachine?.revoked).toBe(true);
    expect(revokedMachine?.accountLogins).toEqual([]);
    webConn.ws.close();
    ws.close();
  });
});
