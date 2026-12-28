import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { compatibleRelease, verifyReleaseBytes, LOCAL_STATE_DIRECTORY, renderDiagnosticBundle,
  type LocalStewardReleaseManifest } from "@isaac2ingrid/protocol";
import type { Ledger } from "../src/ledger.ts";
import { MIGRATIONS } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import { newControl, transition, runnable, digest, type Control, type Action } from "../src/local-migration.ts";
import { configureAndBind, modelRequests, openBrowserSession, ownerStub, pairFakeConnector, resetLedgerState,
  waitForCondition, waitWhileOutboundPending, llmState } from "./helpers.ts";

const path = "/app/api/delegations/readonly";
function ledger<T>(fn: (l: Ledger) => T) {
  return runInDurableObject(ownerStub(), (s: Steward) => fn((s as unknown as { ledger: Ledger }).ledger));
}
beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function setup() {
  const machine = await pairFakeConnector("fixture", { autorun: false });
  await machine.connect();
  const body = { deviceId: machine.deviceId, repoId: "/srv/repo-a", agent: "pi", requestId: "readonly_1",
    mode: "readonly", templateId: "inspect_recent_changes", templateVersion: 1 };
  return { machine, body, ...await openBrowserSession({ auth: "password" }) };
}

it("owner only, zero model requests through report, reconnect, continuation and independent stop", async () => {
  const { machine, body, postJson, getJson } = await setup();
  try {
    expect((await SELF.fetch("https://example.com" + path, { method: "POST" })).status).toBe(401);
    expect((await postJson(path, body, { origin: null })).status).toBe(403);
    expect((await postJson(path, body, { csrf: "wrong" })).status).toBe(403);
    expect((await postJson(path, { ...body, mode: "write" })).status).toBe(400);
    const first = await postJson<{ threadId: string; workerId: string }>(path, body);
    expect(first, JSON.stringify(first)).toMatchObject({ status: 202, data: { provenance: "user:web:readonly_1" } });
    expect(await postJson(path, body)).toEqual(first);
    expect((await postJson(path, { ...body, agent: "codex" })).status).toBe(409);
    const { workerId, threadId } = first.data;
    const [cmd] = await machine.waitForCmds(1);
    expect(cmd).toMatchObject({ kind: "start_worker", args: { mode: "readonly", workerId, threadId } });
    machine.send({ t: "cmd_ack", re: cmd!.id, status: "accepted" });
    machine.send({ t: "cmd_result", re: cmd!.id, ok: true, data: { sessionId: workerId } });
    await machine.emit("started", workerId, { sessionId: workerId });
    await machine.emit("report", workerId, { status: "done", summary: "looks fine", leftovers: ["CI pending"],
      git: { branch: "main", base: "main", ahead: 0, dirty: 3, filesChanged: 3, insertions: 1, deletions: 0, pushed: false } });
    await machine.emit("settled", workerId, { outcome: "reported" });
    await machine.waitForEventsAck(workerId);
    await waitWhileOutboundPending();
    await waitForCondition(async () => JSON.stringify((await getJson("/app/api/workspace")).data),
      text => ["user:web:readonly_1", "Read only", "dirty 3", "Unverified", "looks fine"].every(v => text.includes(v)), "structured evidence");
    machine.close();
    machine.bootId = "next-day";
    await machine.connect(2);
    const next = await postJson<{ workerId: string }>(path, { ...body, threadId, requestId: "readonly_2",
      templateId: "custom_readonly", taskText: "Review test coverage" });
    expect(next.status).toBe(202);
    const [, again] = await machine.waitForCmds(2);
    expect(again).toMatchObject({ kind: "start_worker", args: { mode: "readonly", threadId } });
    const second = next.data.workerId;
    machine.send({ t: "cmd_result", re: again!.id, ok: true, data: { sessionId: second } });
    await machine.emit("started", second, { sessionId: second });
    await machine.waitForEventsAck(second);
    expect(await postJson("/app/api/workers/" + second + "/stop", { id: "readonly_stop" }))
      .toMatchObject({ status: 200, data: { outcome: "interrupt_sent" } });
    expect((await machine.waitForCmds(3))[2]).toMatchObject({ kind: "interrupt", workerId: second });
    expect(await ledger(l => l.wakes.due(Date.now() + 86400000))).toHaveLength(0);
    expect((await llmState()).runs).toHaveLength(0);
    expect(await modelRequests()).toHaveLength(0);
  } finally { machine.close(); }
});

async function expectNoModelWake() {
  await waitWhileOutboundPending();
  // Inspect every persisted row, including future, merged or already consumed wakes.
  expect(await ledger(l => l.takeovers.sql`SELECT kind, dedupeKey, status FROM sh_wake`)).toEqual([]);
  expect((await llmState()).runs).toHaveLength(0);
  expect(await modelRequests()).toHaveLength(0);
}

it.each(["rejected", "not_delivered", "session_in_use", "ambiguous"])(
  "preserves direct read-only delivery evidence without a model wake on %s", async (failure) => {
    const { machine, body, postJson } = await setup();
    try {
      const { status, data: { workerId, threadId } } = await postJson<{ workerId: string; threadId: string }>(path, body);
      expect(status).toBe(202);
      const [cmd] = await machine.waitForCmds(1);
      const cmdId = "readonly:" + body.requestId;
      expect(cmd!.id).toBe(cmdId);
      if (failure === "rejected" || failure === "ambiguous") {
        machine.send({ t: "cmd_ack", re: cmdId, status: failure, code: "not_registered_repo" });
      } else {
        machine.send({ t: "cmd_result", re: cmdId, ok: false, error: { code: failure, message: "delivery failed" } });
      }
      const ambiguous = failure === "ambiguous";
      await waitForCondition(() => ownerStub().outboxRow(cmdId),
        row => row?.state === (ambiguous ? "ambiguous" : "failed"), "command settlement");
      const entries = await ledger(l => l.takeovers.sql<{ kind: string; refs: string }>`
        SELECT kind, refs FROM sh_timeline WHERE threadId = ${threadId}`);
      if (failure !== "rejected") {
        const evidence = ambiguous ? { ambiguous: true } : { code: failure };
        expect(entries.filter(e => e.kind === "note").map(e => JSON.parse(e.refs ?? "{}")))
          .toContainEqual(expect.objectContaining({ cmdId, workerId, ...evidence }));
      }
      if (!ambiguous) {
        expect(await ledger(l => l.workers.get(workerId)?.state)).toBe("broken");
        const [question] = await ledger(l => l.questions.openForWorker(workerId));
        expect(question?.kind).toBe("failure");
        expect(entries.filter(e => e.kind === "question").map(e => JSON.parse(e.refs)))
          .toEqual([{ qid: question!.qid, workerId }]);
        await waitForCondition(() => ledger(l => l.takeovers.sql`
          SELECT 1 FROM sh_notify WHERE workerId = ${workerId} AND questionId = ${question!.qid}
          AND kind = 'failure_push' AND sentAt IS NOT NULL`), rows => rows.length === 1, "failure push");
      }
      await expectNoModelWake();
    } finally { machine.close(); }
  },
);

it("delivers the stall notice even with watchdog LLM enabled, without waking a direct worker", async () => {
  const { machine, body, postJson } = await setup();
  try {
    const { data: { workerId } } = await postJson<{ workerId: string }>(path, body);
    const [cmd] = await machine.waitForCmds(1);
    machine.send({ t: "cmd_result", re: cmd!.id, ok: true, data: { sessionId: workerId } });
    await machine.emit("started", workerId, { sessionId: workerId });
    await machine.waitForEventsAck(workerId);
    await ledger(l => l.takeovers.sql`UPDATE sh_worker SET lastEventAt = ${Date.now() - 21 * 60000} WHERE workerId = ${workerId}`);
    await runInDurableObject(ownerStub(), (s: Steward) => {
      (s as unknown as { watchdogLlm: boolean }).watchdogLlm = true;
    });
    expect(await ownerStub().sweepWorkers()).toEqual({ stalled: 1, reaped: 0 });
    await expectNoModelWake();
    expect(await ledger(l => l.takeovers.sql`
      SELECT 1 FROM sh_notify WHERE workerId = ${workerId} AND kind = 'stall_notice' AND sentAt IS NOT NULL`)).toHaveLength(1);
  } finally {
    await runInDurableObject(ownerStub(), (s: Steward) => {
      (s as unknown as { watchdogLlm: boolean | undefined }).watchdogLlm = undefined;
    });
    machine.close();
  }
});

it("keeps quota holds deterministic for direct workers without blocking a shared ordinary follow-up", async () => {
  const { machine, body, postJson } = await setup();
  try {
    const { data: { workerId } } = await postJson<{ workerId: string }>(path, body);
    await machine.waitForCmds(1);
    const other = await ownerStub().dispatchForTest({ prompt: "ordinary", newTitle: "ordinary", repoRef: body.repoId, agent: "pi" });
    if (other.kind !== "dispatched") throw new Error(JSON.stringify(other));
    const limitedUntil = Date.now() + 3600000;
    for (const id of [workerId, other.workerId]) {
      await machine.emit("started", id, { sessionId: id });
      await machine.emit("settled", id, { outcome: "error", errorClass: "rate_limited", limitedUntil });
      await machine.waitForEventsAck(id);
      expect(await ledger(l => l.workers.get(id)?.lastOutcome)).toBe("error:rate_limited");
      if (id === workerId) await expectNoModelWake();
    }
    const wakes = await ledger(l => l.wakes.due(limitedUntil + 1));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.text).toContain(other.workerId);
    expect(wakes[0]?.text).not.toContain(workerId);
  } finally { machine.close(); }
});

it("refuses missing readonly, unauthorized repos, offline, unauthenticated, dependency and takeover", async () => {
  const { machine, body, postJson } = await setup();
  const refuse = async (patch: object) => {
    const result = await postJson(path, { ...body, requestId: crypto.randomUUID(), ...patch });
    expect(result, JSON.stringify(result)).toMatchObject({ status: 409 });
    return result.data;
  };
  try {
    await refuse({ repoId: "repo-a" });
    await refuse({ agent: "absent" });
    await refuse({ slotId: "absent" });
    await ledger(l => l.cooldowns.record({ deviceId: body.deviceId, agent: "pi", limitedUntil: Date.now() + 60000 }));
    await refuse({});
    await ledger(l => l.takeovers.sql`DELETE FROM sh_agent_cooldown`);
    await ledger(l => {
      l.threads.create({ threadId: "existing", title: "Test", goal: "inspect" });
      l.takeovers.sql`UPDATE sh_machine SET agentCapabilities='{}'`;
    });
    expect(await refuse({})).toMatchObject({ reason: "readonly_unsupported" });
    await ledger(l => l.takeovers.sql`UPDATE sh_machine SET agentCapabilities='{"pi":{"readonly":true}}',agentAuthStatus='{"pi":"unauthenticated"}'`);
    expect(await refuse({})).toMatchObject({ reason: "agent_unauthenticated" });
    await ledger(l => {
      l.takeovers.sql`UPDATE sh_machine SET agentAuthStatus='{"pi":"ready"}'`;
      l.threads.create({ threadId: "upstream", title: "Blocked", goal: "inspect" });
      l.takeovers.sql`INSERT INTO sh_thread_dep(edgeId,threadId,dependsOnThreadId,createdAt,createdBy) VALUES('edge','existing','upstream',0,'user')`;
    });
    await refuse({ threadId: "existing" });
    await ledger(l => l.takeovers.sql`INSERT INTO sh_owner_takeover(takeoverId,threadId,workerId,deviceId,repoId,branch,status,createdAt,updatedAt)
      VALUES ('claim','existing','worker','device','repo','branch','ACTIVE',0,0)`);
    expect(await refuse({ threadId: "existing" })).toMatchObject({ reason: "owner_takeover" });
    expect(machine.cmds).toHaveLength(0);
    machine.close();
    await waitForCondition(() => ledger(l => l.machines.get(body.deviceId)?.online), x => !x, "offline");
    await refuse({});
  } finally { machine.close(); }
});

it("rejects release corruption, truncation and compatibility drift before promotion", async () => {
  const pin: LocalStewardReleaseManifest = { version: "1.0.0", platform: "linux", arch: "x64", nodeRange: ">=24.0.0 <25.0.0",
    protocolCompatibility: "1", artifactUrl: "https://example.org/host", byteLength: 3,
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" };
  const env = { ...pin, node: "24.1.0", protocol: 1 };
  expect(compatibleRelease(pin, env)).toBe(true);
  for (const diff of [{ node: "22.18.0" }, { version: "2" }, { protocol: 2 }, { platform: "win32" }]) {
    expect(compatibleRelease(pin, { ...env, ...diff })).toBe(false);
  }
  await verifyReleaseBytes(pin, new TextEncoder().encode("abc"));
  for (const bad of ["ab", "abd"]) await expect(verifyReleaseBytes(pin, new TextEncoder().encode(bad))).rejects.toThrow();
  expect(LOCAL_STATE_DIRECTORY).toBe(".otto-local");
});

function staged() {
  // Round-trip durable records between *every* transition, including an import crash.
  let source = newControl(), target = newControl(true);
  const restart = (c: Control): Control => JSON.parse(JSON.stringify(c));
  function step(side: "source" | "target", a: Action) {
    const next = transition(restart(side === "source" ? source : target), a);
    if (side === "source") source = restart(next.control);
    else target = restart(next.control);
    expect(runnable(source) && runnable(target)).toBe(false);
    return next.output!;
  }
  const src = (a: Action) => step("source", a);
  const dst = (a: Action) => step("target", a);
  src({ kind: "prepare", target: target.identity });
  src({ kind: "freeze" });
  const hash = digest("ledger");
  const proof = src({ kind: "export", hash });
  const incoming = { kind: "import", source: source.identity, hash, proof } as const;
  dst(incoming);
  expect(runnable(target)).toBe(false);
  expect(runnable(source)).toBe(false);
  expect(() => dst(incoming)).toThrow();
  dst({ kind: "verify" });
  const ready = dst({ kind: "rebind" });
  const activate = { kind: "activate", proof: src({ kind: "activating", proof: ready }) } as const;
  expect(() => src({ kind: "rollback" })).toThrow();
  return { src, dst, activate, incoming, active: () => [runnable(restart(source)), runnable(restart(target))] };
}

it("allows explicit rollback only before activation and binds proofs to the new generation", () => {
  const source = newControl(), target = newControl(true);
  const prepare = { kind: "prepare", target: target.identity } as const;
  const first = transition(source, prepare).control;
  const frozen = transition(first, { kind: "freeze" }).control;
  const old = transition(frozen, { kind: "export", hash: digest("old") });
  const rolled = transition(old.control, { kind: "rollback" }).control;
  expect(runnable(rolled)).toBe(true);
  const second = transition(rolled, prepare).control;
  expect(second.state?.generation).toBe(2);
  const exported = transition(transition(second, { kind: "freeze" }).control, { kind: "export", hash: digest("new") });
  expect(() => transition(target, { kind: "import", source: source.identity,
    proof: old.output!, hash: exported.output!.snapshotDigest })).toThrow();
});

it("activation reply loss, independent restarts, rollback and duplicate import stay fenced", () => {
  const { src, dst, activate, incoming, active } = staged();
  const proof = dst(activate);
  expect(active()).toEqual([false, true]);
  expect(dst(activate)).toEqual(proof);
  expect(() => dst({ kind: "abort" })).toThrow();
  expect(() => src({ kind: "rollback" })).toThrow();
  expect(() => dst(incoming)).toThrow();
  src({ kind: "finish", proof });
  expect(active()).toEqual([false, true]);
});

it("only the committed target abort unfreezes the source, even when activate arrives late", () => {
  const { src, dst, activate, incoming, active } = staged();
  const proof = dst({ kind: "abort" });
  expect(() => src({ kind: "finish", proof: { ...proof, signature: "forged" } })).toThrow();
  expect(active()).toEqual([false, false]);
  src({ kind: "finish", proof });
  expect(active()).toEqual([true, false]);
  expect(() => dst(activate)).toThrow();
  expect(() => dst(incoming)).toThrow();
  expect(dst({ kind: "abort" })).toEqual(proof);
});

it("renders a closed diagnostic projection once, including malicious leaf values", async () => {
  const secret = "sk-test /home/alice C:\\keys function source() Error:stack";
  const text = renderDiagnosticBundle({ cli: secret, platform: secret, stage: secret, code: secret,
    machines: [{ agents: [secret], agentAuthStatus: { [secret]: secret } }] });
  expect(text).not.toContain("sk-test");
  const { getJson, machine } = await setup();
  try {
    await ledger(l => l.takeovers.sql`UPDATE sh_machine SET name=${secret},agents=${JSON.stringify([secret])}`);
    const { data } = await getJson<{ preview: string }>("/app/api/diagnostics/bundle");
    expect(data.preview).not.toMatch(/sk-test|alice|keys|source|stack/);
    expect(JSON.parse(data.preview).migration).toBe(Number(MIGRATIONS.at(-1)!.id.slice(0, 3)));
    expect(await new Blob([data.preview]).text()).toBe(data.preview);
  } finally { machine.close(); }
});
