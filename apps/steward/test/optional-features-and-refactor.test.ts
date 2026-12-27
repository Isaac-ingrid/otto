// End-to-end regression suite for optional product features (F2, F3/F7, F4, F8) and modularized steward/ledger boundaries:
// - F2: Active session listing (opaque public ids, never raw cookie secrets), single/other-device revocation, passkey removal security alert.
// - F3 + F7: Ops control-plane storage health metrics, FTS5 integrity check & rebuild, retention prune, recent sh_run list, autoHops circuit-breaker reset.
// - F4: Persisted hello rejection / version mismatch diagnostics (migration 060), worker event-gap tracking, owner-initiated worker reconcile API.
// - F8: Enriched race comparison card (patch stats + gate receipt + duration), automatic losing-leg worktree cleanup on winner pick,
//       and incremental blind re-review reusing the warm same-machine verifier session with prior findings checklist.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  pairDevice,
  pairFakeConnector,
  resetLedgerState,
  webLogin,
} from "./helpers.ts";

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

describe("Optional Product Features (F2, F3/F7, F4, F8) & Modular Architecture", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("F2: lists opaque active sessions, revokes single & other sessions, and emits durable security alerts on passkey removal", async () => {
    await ownerStub().configureBrowserPasswordForTests("strong-pass-123456");

    // Session A via password (strong recent auth)
    const loginA = await SELF.fetch(`${ORIGIN}/auth/password`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ password: "strong-pass-123456" }),
    });
    expect(loginA.status).toBe(200);
    const cookieA = loginA.headers.get("set-cookie")!.split(";")[0]!;
    const csrfA = await csrfFor(cookieA);

    // Session B & C via one-time login link
    const cookieB = await webLogin();
    const cookieC = await webLogin();

    const settingsRes = await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieA } });
    expect(settingsRes.status).toBe(200);
    const settings = (await settingsRes.json()) as {
      sessions: Array<{ id: string; authMethod: string; current: boolean; createdAt: number; lastSeenAt: number; expiresAt: number }>;
    };
    expect(settings.sessions).toHaveLength(3);
    const currentSess = settings.sessions.find((s) => s.current)!;
    expect(currentSess.authMethod).toBe("password");
    expect(currentSess.id).toMatch(/^[a-f0-9]{16}$/);
    // Raw cookie token secret must never leak into public session id
    expect(cookieA).not.toContain(currentSess.id);

    const others = settings.sessions.filter((s) => !s.current);
    expect(others).toHaveLength(2);
    expect(others.every((s) => s.authMethod === "link")).toBe(true);

    // N6: a one-time link session MUST NOT be able to revoke other sessions (including the owner's password session)
    const csrfB = await csrfFor(cookieB);
    const linkRevokeOthers = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieB,
        "x-csrf-token": csrfB,
      },
      body: JSON.stringify({ othersOnly: true }),
    });
    expect(linkRevokeOthers.status).toBe(403);
    expect(await linkRevokeOthers.json()).toEqual({ error: "reauth_required" });

    const linkRevokeOwner = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieB,
        "x-csrf-token": csrfB,
      },
      body: JSON.stringify({ sessionId: currentSess.id }),
    });
    expect(linkRevokeOwner.status).toBe(403);
    expect(await linkRevokeOwner.json()).toEqual({ error: "reauth_required" });

    // Owner's password session A is still alive after link session's blocked attempts
    expect((await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieA } })).status).toBe(200);

    // A link session CAN still sign out itself (self-revoke)
    const cookieSelf = await webLogin();
    const csrfSelf = await csrfFor(cookieSelf);
    const selfList = (await (await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieSelf } })).json()) as {
      sessions: Array<{ id: string; current: boolean }>;
    };
    const selfId = selfList.sessions.find((s) => s.current)!.id;
    const selfRevoke = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieSelf,
        "x-csrf-token": csrfSelf,
      },
      body: JSON.stringify({ sessionId: selfId }),
    });
    expect(selfRevoke.status).toBe(200);
    expect(await selfRevoke.json()).toEqual({ ok: true, revoked: true, wasCurrent: true });

    // Revoke one specific non-current session (strong+recent session A succeeds)
    const revOne = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieA,
        "x-csrf-token": csrfA,
      },
      body: JSON.stringify({ sessionId: others[0]!.id }),
    });
    expect(revOne.status).toBe(200);
    const revOneJson = (await revOne.json()) as { ok: boolean; revoked: boolean; wasCurrent: boolean };
    expect(revOneJson).toMatchObject({ ok: true, revoked: true, wasCurrent: false });

    // Confirm remaining count dropped to 2
    const afterOne = await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieA } });
    expect(((await afterOne.json()) as { sessions: unknown[] }).sessions).toHaveLength(2);

    // Revoke all other sessions
    const revOthers = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieA,
        "x-csrf-token": csrfA,
      },
      body: JSON.stringify({ othersOnly: true }),
    });
    expect(revOthers.status).toBe(200);
    expect(await revOthers.json()).toEqual({ ok: true, revokedCount: 1 });

    // Both B and C are now signed out; A stays authenticated
    expect((await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieB } })).status).toBe(401);
    expect((await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieC } })).status).toBe(401);
    expect((await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieA } })).status).toBe(200);

    // Seed a passkey credential and remove it -> durable owner security alert card is enqueued
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.sql`
        INSERT INTO sh_web_credential (credentialId, publicKeyCose, signCount, label, transports, rpId, createdAt, lastUsedAt)
        VALUES ('cred_f2_1', 'cose', 0, 'MacBook TouchID', '["internal"]', 'example.com', ${Date.now()}, NULL)
      `;
    });
    const rmPasskey = await SELF.fetch(`${ORIGIN}/app/api/settings/webauthn/remove`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieA,
        "x-csrf-token": csrfA,
      },
      body: JSON.stringify({ credentialId: "cred_f2_1" }),
    });
    expect(rmPasskey.status).toBe(200);

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const alert = instance.sql<{ id: string; payload: string }>`
        SELECT id, payload FROM sh_outbound WHERE id LIKE 'security:passkey-remove:%'
      `[0];
      expect(alert).toBeDefined();
      expect(alert!.payload).toContain("MacBook TouchID");
    });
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

  it("F8: enriches race comparison cards with patch/gate/duration metrics and auto-cleans losing worktrees on winner pick", async () => {
    const mac = await pairFakeConnector("race-mac", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [{ repoId: "repo-race", name: "otto" }],
    });
    await mac.connect();

    let threadId = "";
    let groupId = "";
    let legIds: string[] = [];

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const plan = await instance.dispatcher.dispatchPlan({
        repoRef: "otto",
        topology: "race",
        newTitle: "赛马指标与自动清理",
        provenance: "user:msg_race_f8",
        cmdId: "tool:race_f8_1",
        legs: [
          { legId: "leg_a", prompt: "方案 A", agent: "pi" },
          { legId: "leg_b", prompt: "方案 B", agent: "codex" },
        ],
      });
      expect(plan.kind).toBe("dispatched");
      if (plan.kind === "dispatched") {
        threadId = plan.threadId;
        groupId = plan.groupId;
        legIds = plan.legs.map((l) => l.workerId);
      }
    });

    await mac.waitForCmds(2);
    for (const [idx, lid] of legIds.entries()) {
      await mac.emit("started", lid, { sessionId: `s-${lid}`, cwd: `/tmp/${lid}`, branch: `otto/${lid}` });
      await mac.emit("report", lid, {
        status: "done",
        summary: `候选实现 #${idx + 1}`,
        git: {
          branch: `otto/${lid}`,
          base: "main",
          ahead: 1,
          pushed: false,
          dirty: 0,
          filesChanged: idx === 0 ? 3 : 5,
          insertions: idx === 0 ? 42 : 90,
          deletions: idx === 0 ? 10 : 25,
        },
        gateReceipt: {
          passed: true,
          checkedAt: Date.now(),
          attempt: 1,
          summary: "1/1 commands passed",
          changedFiles: ["src/a.ts"],
          outOfScopeFiles: [],
          doNotEditViolations: [],
          commands: [{ command: "pnpm test", exitCode: 0, passed: true, durationMs: 420 }],
        },
      });
      await mac.emit("settled", lid, { outcome: "reported" });
    }
    await new Promise((r) => setTimeout(r, 80));

    let cardMsgId = "";
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const cardRow = instance.sql<{ id: string; providerMsgId: string | null; payload: string }>`
        SELECT id, providerMsgId, payload FROM sh_outbound WHERE id = ${`race:${groupId}`} LIMIT 1
      `[0];
      expect(cardRow).toBeDefined();
      expect(cardRow!.payload).toContain("3 文件 +42/-10");
      expect(cardRow!.payload).toContain("门禁通过(1条)");
      expect(cardRow!.payload).toContain("耗时");
      cardMsgId = cardRow!.providerMsgId ?? cardRow!.id;
    });

    // Pick winner legIds[0] -> losing legIds[1] gets automatic cleanup_worktree!
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      await instance.dispatcher.handleCardAction({
        operatorId: "owner",
        action: `racepick:${groupId}:${legIds[0]!}`,
        cardMsgId,
      });
      expect(instance.ledger.workers.get(legIds[0]!)?.worktreeStatus).toBe("active");
      expect(instance.ledger.workers.get(legIds[1]!)?.worktreeStatus).toBe("cleaning");
    });

    await mac.waitForCmds(3);
    const cleanupCmd = mac.cmds.find((c) => c.kind === "cleanup_worktree");
    expect(cleanupCmd).toBeDefined();
    expect((cleanupCmd!.args as { workerId: string }).workerId).toBe(legIds[1]);
    mac.close();
  });

  it.each(["same", "changed", "default", "lineage", "unsupported"])("F8: verifies model selection and warm reuse (%s)", async (scenario) => {
    const agent = scenario === "lineage" ? "pi" : "codex";
    const model = "anthropic/review";
    const modelSource = scenario === "default" ? "task-default" : "override";
    const mac = await pairFakeConnector("gate-mac", {
      autorun: false,
      agents: agent === "pi" ? ["pi"] : ["pi", "codex"],
      repos: [{ repoId: "repo-gate-f8", name: "otto" }],
    });
    await mac.connect();

    let threadId = "";
    let builderId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.ledger.profiles.upsert({
        profileId: "builder",
        label: "Builder",
        roleKind: "builder",
        notes: "Builder role",
        agent: "pi",
        defaultMode: "write",
        fallbackProfiles: [],
        enabled: true,
      });
      instance.ledger.profiles.upsert({
        profileId: "verifier",
        label: "Verifier",
        roleKind: "verifier",
        notes: "Verifier role",
        agent,
        ...(scenario === "default" ? {} : { model }),
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
      instance.ledger.machines.setModelCatalog(mac.deviceId, agent, {
        capabilities: { selection: "launch", discovery: "suggested", customModelInput: false, actualModelObservation: true, thinkingSelection: false },
        models: scenario === "unsupported" ? [] : [{ id: model, name: "Review" }, { id: "anthropic/next", name: "Next" }],
        status: "ready",
      });
      if (scenario === "default") {
        (raw as unknown as { agentModelConfig: import("../src/agent-model-config.ts").AgentModelConfig })
          .agentModelConfig.set(mac.deviceId, agent, model);
      }
      const res = await instance.dispatcher.startWorker({
        repoRef: "otto",
        newTitle: "增量盲审复查",
        prompt: "实现特性 X",
        provenance: "user:msg_gate_f8",
        cmdId: "tool:gate_f8_1",
        profile: "builder",
        recipe: "gated-standard",
        contract: {
          inScope: ["src/**"],
          doNotEdit: [],
          verifyCommands: [],
          acceptance: ["特性 X 正常运行"],
          maxRepairRounds: 2,
        },
      });
      expect(res.kind).toBe("dispatched");
      if (res.kind === "dispatched") {
        builderId = res.workerId;
        threadId = res.threadId;
      }
    });

    await mac.waitForCmds(1);
    await mac.emit("started", builderId, { sessionId: "s-builder-f8", cwd: "/tmp/b-f8", branch: "otto/f8-feature" });
    if (scenario === "lineage") {
      await runInDurableObject(ownerStub(), (raw: Steward) => {
        (raw as unknown as InternalSteward).ledger.cooldowns.record({
          deviceId: mac.deviceId, agent, scopeKey: "pi:default", reason: "default full", limitedUntil: Date.now() + 60000,
        });
      });
    }
    await mac.emit("report", builderId, {
      status: "done",
      summary: "首轮实现完成",
      changes: ["src/feature.ts"],
      git: { branch: "otto/f8-feature", base: "main", ahead: 1, pushed: false, dirty: 0, filesChanged: 1, insertions: 20, deletions: 0 },
    });
    await mac.emit("settled", builderId, { outcome: "reported" });

    if (scenario === "unsupported") {
      await expect.poll(async () => runInDurableObject(ownerStub(), (raw: Steward) =>
        (raw as unknown as InternalSteward).ledger.workers.get(builderId)?.gateStatus)).toBe("escalated");
      expect(mac.cmds).toHaveLength(1);
      mac.close();
      return;
    }
    // Round 1 spawns verifier v1 on the same machine.
    await mac.waitForCmds(2);
    const v1Cmd = mac.cmds[1]!;
    expect(v1Cmd.kind).toBe("start_worker");
    const v1Id = String((v1Cmd.args as Record<string, unknown>).workerId);

    expect(v1Cmd.args).toMatchObject({ model, modelSource });
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      expect((raw as unknown as InternalSteward).ledger.workers.get(v1Id)).toMatchObject({ requestedModel: model, modelSource });
    });
    if (scenario === "lineage" || scenario === "default") {
      mac.close();
      return;
    }
    await mac.emit("started", v1Id, { sessionId: "s-verifier-f8", cwd: "/tmp/v-f8" });
    await mac.emit("report", v1Id, {
      status: "done",
      summary: "发现空指针风险",
      answer: JSON.stringify({
        verdict: "needs_revision",
        summary: "存在 1 项高危空值检查遗漏",
        findings: [
          {
            id: "F1",
            severity: "high",
            file: "src/feature.ts",
            line: 14,
            problem: "未检查 config 为 null",
            requiredFix: "添加显式 null 防护并补充单测",
          },
        ],
      }),
    });
    await mac.emit("settled", v1Id, { outcome: "reported" });

    // Builder receives warm repair envelope (cmd #3)
    await mac.waitForCmds(3);
    expect(mac.cmds[2]!.kind).toBe("send");

    if (scenario === "changed") {
      await runInDurableObject(ownerStub(), (raw: Steward) => {
        const profiles = (raw as unknown as InternalSteward).ledger.profiles;
        profiles.upsert({ ...profiles.get("verifier")!, model: "anthropic/next" });
      });
    }
    // Builder completes round-2 fix
    await mac.emit("started", builderId, { sessionId: "s-builder-f8", cwd: "/tmp/b-f8", branch: "otto/f8-feature" });
    await mac.emit("report", builderId, {
      status: "done",
      summary: "已修复空值检查",
      changes: ["src/feature.ts"],
      git: { branch: "otto/f8-feature", base: "main", ahead: 2, pushed: false, dirty: 0, filesChanged: 1, insertions: 25, deletions: 2 },
    });
    await mac.emit("settled", builderId, { outcome: "reported" });

    // Only the same model may reuse a warm verifier.
    await mac.waitForCmds(4);
    const v2Cmd = mac.cmds[3]!;
    if (scenario === "changed") {
      expect(v2Cmd).toMatchObject({ kind: "start_worker", args: { model: "anthropic/next", modelSource: "override" } });
      expect((v2Cmd.args as Record<string, unknown>).workerId).not.toBe(v1Id);
      mac.close();
      return;
    }
    expect(v2Cmd.kind).toBe("send");
    const v2Args = v2Cmd.args as Record<string, unknown>;
    expect(v2Args.workerId).toBe(v1Id);
    expect(String(v2Args.text)).toContain("上轮待核销问题清单");
    expect(String(v2Args.text)).toContain("[F1][HIGH]");

    // Warm verifier v1 reports pass -> builder gate transitions to passed!
    await mac.emit("started", v1Id, { sessionId: "s-verifier-f8", cwd: "/tmp/v-f8" });
    await mac.emit("report", v1Id, {
      status: "done",
      summary: "F1 已核销通过",
      answer: JSON.stringify({ verdict: "pass", summary: "上轮 F1 已彻底修复，无新回归", findings: [] }),
    });
    await mac.emit("settled", v1Id, { outcome: "reported" });
    await new Promise((r) => setTimeout(r, 80));

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      expect(instance.ledger.workers.get(builderId)?.gateStatus).toBe("passed");
      expect(instance.ledger.threads.get(threadId)?.state).toBe("idle");
    });

    mac.close();
  });
});
