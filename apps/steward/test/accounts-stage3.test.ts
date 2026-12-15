// ADR-0028 Stage 3 Web Observability & Cold Handoff API tests:
// - Read-only `GET /app/api/machines/:deviceId/accounts` (slot states, active counts, cooling timer, zero secrets)
// - `GET / POST /app/api/profiles` (`accountsByAgent` discovery + `AgentProfile.account` persistence & dispatch)
// - `POST /app/api/workers/:workerId/cold-handoff` (CSRF/Origin gates, `sh_web_request` idempotency, atomic handoff)
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  connectAndHello,
  ownerStub,
  pairDevice,
  resetLedgerState,
  webLogin,
} from "./helpers.ts";

const ORIGIN = "https://example.com";

const FULL_CAPS = {
  steer: true,
  followUp: true,
  interrupt: true,
  resume: true,
  history: true,
  images: true,
  structuredReport: true,
  readonly: true,
};

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function signedInBrowser() {
  const cookie = await webLogin();
  const getJson = async <T = Record<string, unknown>>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${ORIGIN}${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  const { data: ws } = await getJson<{ csrf: string }>("/app/api/workspace");
  const csrf = ws.csrf;
  const postJson = async <T = Record<string, unknown>>(
    path: string,
    body: unknown,
    opts?: { csrf?: string; origin?: string | null },
  ): Promise<{ status: number; data: T }> => {
    const headers: Record<string, string> = {
      cookie,
      "content-type": "application/json",
      "x-csrf-token": opts?.csrf ?? csrf,
    };
    if (opts?.origin !== null) {
      headers.origin = opts?.origin ?? ORIGIN;
    }
    const res = await SELF.fetch(`${ORIGIN}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as T };
  };
  return { cookie, csrf, getJson, postJson };
}

async function connectMultiSlotBox(name = "dev-box") {
  const { deviceId, token } = await pairDevice(name);
  const conn = await connectAndHello(deviceId, token, 1, {
    machine: { name, memTotalMB: 65536, memFreeMB: 32000 },
    agents: [
      { kind: "pi", version: "1.3.0", capabilities: FULL_CAPS },
      { kind: "codex", version: "0.170.0", authStatus: "ready", capabilities: FULL_CAPS },
      { kind: "claude-code", version: "1.0.0", authStatus: "unauthenticated", capabilities: FULL_CAPS },
    ],
    accounts: [
      { agent: "codex", slot: "default", managed: false, enabled: true, needsSignIn: false, priority: 0, authStatus: "ready" },
      { agent: "codex", slot: "plus-a", managed: true, enabled: true, needsSignIn: false, priority: 100, authStatus: "ready" },
      { agent: "codex", slot: "plus-b", managed: true, enabled: true, needsSignIn: false, priority: 200, authStatus: "ready" },
      { agent: "codex", slot: "pending-c", managed: true, enabled: true, needsSignIn: true, priority: 150, authStatus: "unauthenticated" },
      { agent: "codex", slot: "disabled-d", managed: true, enabled: false, needsSignIn: false, priority: 250, authStatus: "ready" },
    ],
    repos: [{ repoId: "/srv/otto", name: "otto", path: "/srv/otto", defaultBranch: "main", remote: "git@example:otto.git" }],
    limits: { maxWorkers: 6, running: 0 },
  });
  return { deviceId, ...conn };
}

function sendEvents(ws: WebSocket, batch: Array<Record<string, unknown>>): void {
  ws.send(JSON.stringify({ t: "events", id: `evt-${Math.random()}`, batch }));
}

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, label: string): Promise<T> {
  const started = Date.now();
  for (;;) {
    const val = await fn();
    if (pred(val)) return val;
    if (Date.now() - started > 5000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("ADR-0028 Stage 3 — read-only machine accounts API, profile account selector & cold-handoff endpoint", () => {
  it("serves read-only slot badges & cooling countdowns via GET /app/api/machines/:deviceId/accounts and workspace snapshot", async () => {
    const { deviceId, ws, reader } = await connectMultiSlotBox();
    const { cookie, getJson } = await signedInBrowser();

    expect((await SELF.fetch(`${ORIGIN}/app/api/machines/${deviceId}/accounts`)).status).toBe(401);
    // POST is the Stage 4 mutation endpoint: without CSRF/Origin it is refused, never served as a read.
    expect(
      (await SELF.fetch(`${ORIGIN}/app/api/machines/${deviceId}/accounts`, { method: "POST", headers: { cookie } })).status,
    ).toBe(403);
    expect((await getJson("/app/api/machines/dev_nonexistent/accounts")).status).toBe(404);

    // Seed an active cooldown on `plus-a` and an in-flight worker on `plus-b`.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.cooldowns.record({
        deviceId,
        agent: "codex",
        scopeKey: "agent:codex:plus-a",
        limitedUntil: Date.now() + 18 * 60_000,
        reason: "5h window full",
      });
    });
    const dOut = await ownerStub().dispatchForTest({
      prompt: "Active task on plus-b",
      repoRef: "otto",
      newTitle: "Active slot count check",
      agent: "codex",
      account: "plus-b",
    });
    expect(dOut.kind).toBe("dispatched");
    await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker");

    const { status, data } = await getJson<{
      deviceId: string;
      online: boolean;
      agents: Array<{
        agent: string;
        hasNamedSlots: boolean;
        slots: Array<{
          slot: string;
          status: string;
          activeWorkers: number;
          limitedUntil: number | null;
          coolingRemainingMs: number | null;
        }>;
      }>;
    }>(`/app/api/machines/${deviceId}/accounts`);
    expect(status).toBe(200);
    expect(data.deviceId).toBe(deviceId);
    expect(data.online).toBe(true);

    const rawBody = JSON.stringify(data);
    expect(rawBody).not.toContain("dirPath");
    expect(rawBody).not.toContain("identityHash");

    const codexGroup = data.agents.find((g) => g.agent === "codex")!;
    expect(codexGroup.hasNamedSlots).toBe(true);
    const bySlot = new Map(codexGroup.slots.map((s) => [s.slot, s]));
    expect(bySlot.get("default")?.status).toBe("ready");
    expect(bySlot.get("plus-a")?.status).toBe("cooling");
    expect(bySlot.get("plus-a")?.coolingRemainingMs).toBeGreaterThan(15 * 60_000);
    expect(bySlot.get("plus-b")).toMatchObject({ status: "ready", activeWorkers: 1 });
    expect(bySlot.get("pending-c")?.status).toBe("needsSignIn");
    expect(bySlot.get("disabled-d")?.status).toBe("disabled");

    const claudeGroup = data.agents.find((g) => g.agent === "claude-code")!;
    expect(claudeGroup.slots[0]).toMatchObject({ slot: "default", status: "unauthenticated" });

    const { data: snap } = await getJson<{
      machines: Array<{ id: string; accountGroups: unknown[] }>;
    }>("/app/api/workspace");
    expect(snap.machines.find((m) => m.id === deviceId)?.accountGroups).toHaveLength(2);
    ws.close();
  });

  it("exposes accountsByAgent in GET /app/api/profiles and persists optional AgentProfile.account", async () => {
    const { ws, reader } = await connectMultiSlotBox();
    const { getJson, postJson } = await signedInBrowser();

    const profView = await getJson<{
      profiles: Array<{ profileId: string; account?: string }>;
      machines: Array<{ accountsByAgent: Record<string, Array<{ slot: string }>> }>;
    }>("/app/api/profiles");
    expect(profView.status).toBe(200);
    expect(profView.data.machines[0]!.accountsByAgent.codex?.map((s) => s.slot)).toEqual([
      "default",
      "plus-a",
      "pending-c",
      "plus-b",
      "disabled-d",
    ]);

    // Rejects illegal slot slug (`../escape`).
    const badSave = await postJson("/app/api/profiles", {
      id: "prof-bad-slot-01",
      action: "upsert",
      profile: {
        profileId: "codex-bad",
        label: "Bad Slot",
        roleKind: "builder",
        notes: "Bad",
        agent: "codex",
        account: "../escape",
      },
    });
    expect(badSave.status).toBe(400);

    // Persists pinned `plus-b` slot and routes dispatches onto `plus-b`.
    const goodSave = await postJson<{ ok: boolean; profile: { account?: string } }>("/app/api/profiles", {
      id: "prof-good-slot-01",
      action: "upsert",
      profile: {
        profileId: "codex-work",
        label: "Codex Work",
        roleKind: "builder",
        notes: "Pinned to plus-b",
        agent: "codex",
        account: "plus-b",
      },
    });
    expect(goodSave.status).toBe(200);
    expect(goodSave.data.profile.account).toBe("plus-b");

    const dispatched = await ownerStub().dispatchForTest({
      prompt: "Run with pinned profile",
      repoRef: "otto",
      newTitle: "Profile account test",
      profile: "codex-work",
    });
    expect(dispatched.kind).toBe("dispatched");
    const cmd = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker");
    expect((cmd.args as Record<string, unknown>).account).toBe("plus-b");

    const { data: snap } = await getJson<{
      threads: Array<{ workers: Array<{ account: string | null }> }>;
    }>("/app/api/workspace");
    expect(snap.threads[0]?.workers[0]?.account).toBe("plus-b");
    ws.close();
  });

  it("surfaces worker cooldownHold in workspace snapshot and executes idempotent POST /app/api/workers/:workerId/cold-handoff", async () => {
    const { ws, reader } = await connectMultiSlotBox();
    const { getJson, postJson } = await signedInBrowser();

    const d1 = await ownerStub().dispatchForTest({
      prompt: "Implement feature on plus-a",
      repoRef: "otto",
      newTitle: "Cold handoff web flow",
      agent: "codex",
      account: "plus-a",
    });
    expect(d1.kind).toBe("dispatched");
    const start1 = await reader.nextWhere((m) => m.t === "cmd" && m.kind === "start_worker");
    const w1 = String((start1.args as Record<string, unknown>).workerId);

    sendEvents(ws, [
      { workerId: w1, seq: 1, ts: Date.now(), type: "started", sessionId: "s-web-1", branch: "otto/web-handoff" },
      {
        workerId: w1,
        seq: 2,
        ts: Date.now(),
        type: "settled",
        outcome: "error",
        errorClass: "rate_limited",
        limitedUntil: Date.now() + 25 * 60_000,
        errorMessage: "plus-a 5h window exhausted",
      },
    ]);

    const snapWithHold = await waitFor(
      async () => (await getJson<{ threads: Array<{ workers: Array<Record<string, unknown>> }> }>("/app/api/workspace")).data,
      (s) => Boolean(s.threads[0]?.workers[0]?.cooldownHold),
      "workspace snapshot cooldownHold",
    );
    const parkedWorker = snapWithHold.threads[0]!.workers[0]!;
    expect(parkedWorker.cooldownHold).toMatchObject({
      scopeKey: "agent:codex:plus-a",
      fromSlot: "plus-a",
      machineOnline: true,
      alternateSlots: ["default", "plus-b"],
    });

    // Security gates: missing/wrong CSRF or cross-origin Origin returns 403.
    expect(
      (await postJson(`/app/api/workers/${w1}/cold-handoff`, { id: "handoff-bad-csrf-1" }, { csrf: "wrong" })).status,
    ).toBe(403);
    expect(
      (await postJson(`/app/api/workers/${w1}/cold-handoff`, { id: "handoff-bad-origin-1" }, { origin: "https://evil.invalid" })).status,
    ).toBe(403);

    // Trigger cold handoff to `plus-b`, then replay the exact same request id (`sh_web_request` idempotency).
    const first = await postJson<{
      ok: boolean;
      workerId: string;
      supersededWorkerId: string;
      fromAccount: string;
      toAccount: string;
    }>(`/app/api/workers/${w1}/cold-handoff`, {
      id: "handoff-req-0001",
      targetAccount: "plus-b",
    });
    expect(first.status).toBe(200);
    expect(first.data).toMatchObject({
      ok: true,
      supersededWorkerId: w1,
      fromAccount: "plus-a",
      toAccount: "plus-b",
    });

    const handoffCmd = await reader.nextWhere(
      (m) => m.t === "cmd" && m.kind === "start_worker" && (m.args as Record<string, unknown>).workerId === first.data.workerId,
    );
    expect(handoffCmd.args).toMatchObject({
      agent: "codex",
      account: "plus-b",
      base: "otto/web-handoff",
    });

    // Exact replay returns identical `workerId`; conflicting payload under same `id` returns 409 `id_conflict`.
    const replay = await postJson<{ workerId: string }>(`/app/api/workers/${w1}/cold-handoff`, {
      id: "handoff-req-0001",
      targetAccount: "plus-b",
    });
    expect(replay.status).toBe(200);
    expect(replay.data.workerId).toBe(first.data.workerId);

    const conflict = await postJson<{ error: string }>(`/app/api/workers/${w1}/cold-handoff`, {
      id: "handoff-req-0001",
      targetAccount: "default",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.data.error).toBe("id_conflict");

    // A fresh request id against the already-superseded worker returns 409 `already_superseded`.
    const secondAttempt = await postJson<{ ok: boolean; error: string }>(`/app/api/workers/${w1}/cold-handoff`, {
      id: "handoff-req-0002",
    });
    expect(secondAttempt.status).toBe(409);
    expect(secondAttempt.data.error).toBe("already_superseded");

    const { data: afterSnap } = await getJson<{
      threads: Array<{ workers: Array<{ id: string; account: string | null; outcome: string | null; cooldownHold: unknown }> }>;
    }>("/app/api/workspace");
    const workers = afterSnap.threads[0]!.workers;
    expect(workers.find((w) => w.id === w1)).toMatchObject({
      account: "plus-a",
      outcome: "superseded:account_handoff",
      cooldownHold: null,
    });
    expect(workers.find((w) => w.id === first.data.workerId)).toMatchObject({
      account: "plus-b",
    });
    ws.close();
  });
});
