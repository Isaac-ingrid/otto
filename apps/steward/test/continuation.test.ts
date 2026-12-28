import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vitest";
import type { Steward } from "../src/steward.ts";
import type { Ledger, LedgerSql } from "../src/ledger.ts";
import { buildThreadSessionSeed } from "../src/steward-subtopics.ts";
import { buildRoleSessionSeed } from "../src/steward-roles-runtime.ts";
import {
  configureAndBind,
  ownerStub,
  resetLedgerState,
  webLogin,
  pairDevice,
  connectAndHello,
  modelRequests,
} from "./helpers.ts";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

const owner = "user:workspace:test";
const secret = "never-revive-3973";
const approve = { action: "approve", body: secret, kind: "acceptance", revision: 0, confirm: true };
const remove = (constraintId: string, revision = 1) => ({ action: "remove", constraintId, revision, confirm: true });
function fixture(f: (l: Ledger, sql: LedgerSql, s: Steward) => Promise<void>) {
  return runInDurableObject(ownerStub(), async (s: Steward) => {
    const instance = s as unknown as { ledger: Ledger; sql: LedgerSql };
    await f(instance.ledger, instance.sql.bind(instance), s);
  });
}
function idle(sql: LedgerSql) {
  sql`UPDATE sh_thread SET lastActivityAt=1`;
  sql`UPDATE sh_timeline SET ts=1`;
  sql`UPDATE sh_resident_role SET lastActiveAt=1`;
}
it("authenticates explicit confirmations, rejects material and keeps legacy workflow separate", async () => {
  const id = "t_confirm";
  await fixture(async (l, sql) => {
    l.threads.create({ goal: "test", threadId: id, title: "check" });
    expect(l.threads.updateWorkflow(id, 0, "legacy", null)).toBe(true);
    expect(l.continuation.list(id)).toEqual([]);
    for (const by of ["role:admin", "user:slack", "worker:w", "user:", "route:source"])
      expect(l.continuation.confirm(id, by, approve)).toBe(false);
    for (const body of [
      "> secret",
      "<pasted_content>abc</pasted_content>",
      "~~~\na\n~~~",
      "<blockquote>quoted</blockquote>",
    ])
      expect(l.continuation.confirm(id, owner, { ...approve, body })).toBe(false);
    expect(sql`SELECT doneMeans FROM sh_thread`).toEqual([{ doneMeans: "legacy" }]);
  });
  const cookie = await webLogin(),
    origin = "https://example.com";
  const { csrf } = (await (await SELF.fetch(origin + "/app/api/workspace", { headers: { cookie } })).json()) as {
    csrf: string;
  };
  const post = (data: unknown) =>
    SELF.fetch(origin + "/app/api/threads/" + id + "/constraints", {
      method: "POST",
      body: JSON.stringify(data),
      headers: { cookie, origin, "x-csrf-token": csrf, "content-type": "application/json" },
    });
  expect((await post({ ...approve, suppliedMaterials: [secret] })).status).toBe(409);
  expect((await post({ ...approve, sourceRef: "user:fake" })).status).toBe(409);
  expect((await post(approve)).status).toBe(200);
  expect((await post(approve)).status).toBe(409);
  await fixture(async (l, sql) => {
    const c = l.continuation;
    expect(l.threads.updateWorkflow(id, 2, "race", null)).toBe(false);
    const prior = c.list(id)[0]!;
    expect(
      c.confirm(id, owner, {
        ...approve,
        action: "replace",
        body: "new",
        constraintId: prior.constraintId,
        revision: 1,
      }),
    ).toBe(true);
    expect(sql`SELECT doneMeans FROM sh_thread`).toEqual([{ doneMeans: "new" }]);
    expect(sql`SELECT status,body FROM sh_thread_constraint WHERE revision=1`).toEqual([
      { status: "superseded", body: secret },
    ]);
    expect(sql`SELECT supersedesId FROM sh_thread_constraint WHERE revision=2`).toEqual([
      { supersedesId: prior.constraintId },
    ]);
    expect(buildThreadSessionSeed(l, l.threads.get(id)!)).not.toContain(secret);
    expect(c.confirm(id, owner, remove(prior.constraintId, 2))).toBe(true);
  });
});

it("forgets across prepared and rotated seeds, summaries, reports, timeline, FTS and disconnected worker epochs", () =>
  fixture(async (l, sql, s) => {
    const t = l.threads.create({ goal: "test", title: "test" }),
      id = t.threadId,
      c = l.continuation;
    const first = await s.rotateThreadSessionForTest(id);
    expect(first.ok).toBe(true);
    expect(c.confirm(id, owner, approve)).toBe(true);
    sql`UPDATE sh_thread SET summary=${secret}`;
    sql`INSERT INTO sh_thread_summary VALUES(${id},1,${secret},1)`;
    sql`INSERT INTO sh_worker(workerId,threadId,deviceId,agent,mode,state,createdAt,updatedAt)
    VALUES('w',${id},'device','pi','write','idle',1,1)`;
    sql`INSERT INTO sh_report(workerId,seq,threadId,status,summary,decisions,receivedAt)
    VALUES('w',1,${id},'done',${secret},${JSON.stringify([secret])},1)`;
    l.timeline.add(id, "report", secret, null);
    idle(sql);
    expect(await c.prepare("thread", id)).toBe(true);
    expect(JSON.stringify(sql`SELECT briefJson FROM sh_continuation_brief`)).toContain(secret);
    expect(c.checkpoint("device", "w", id)?.revision).toBe(1);
    expect(c.confirm(id, owner, remove(c.list(id)[0]!.constraintId))).toBe(true);
    expect(c.checkpoint("device", "w", id)).toBeNull();
    expect(c.checkpoint("unknown", "w", id)).toBeNull();
    expect(sql`SELECT * FROM sh_continuation_brief`).toHaveLength(0);
    expect(sql`SELECT body,status,removedAt FROM sh_thread_constraint`).toEqual([
      { body: null, status: "removed", removedAt: expect.any(Number) },
    ]);
    expect(sql`SELECT doneMeans,constraintRevision FROM sh_thread`).toEqual([
      { doneMeans: null, constraintRevision: 2 },
    ]);
    expect(sql`SELECT body FROM sh_report_fts WHERE instr(body,${secret})>0`).toEqual([]);
    expect(sql`SELECT body FROM sh_thread_fts WHERE instr(body,${secret})>0`).toEqual([]);
    expect(
      JSON.stringify([l.handoff.build(id), l.timeline.list(id), sql`SELECT * FROM sh_thread_summary`]),
    ).not.toContain(secret);
    idle(sql);
    expect(await c.prepare("thread", id)).toBe(true);
    expect(JSON.stringify(sql`SELECT * FROM sh_continuation_brief`)).not.toContain(secret);
    if (!first.ok) throw Error();
    expect(c.stale(first.sessionId)).toBe(true);
    expect((await s.rotateThreadSessionForTest(id)).ok).toBe(true);
    expect(buildThreadSessionSeed(l, t)).not.toContain(secret);
  }));

it("checks every Role member beyond the display cap, membership and cross-thread revocation", () =>
  fixture(async (l, sql, s) => {
    const role = l.roles.upsert({
      slug: "qa",
      name: "QA",
      soulText: "test",
      scopeMode: "all_repos",
      allowedToolPreset: "observer",
    });
    const rid = role.roleId,
      c = l.continuation;
    const members = Array.from({ length: 8 }, (_, i) =>
      l.threads.create({ goal: "test", title: "item" + i, ownerRoleId: rid }),
    );
    const id = members[7]!.threadId;
    expect(c.confirm(id, owner, approve)).toBe(true);
    const rotated = await s.rotateRoleSessionForTest(rid);
    idle(sql);
    expect(await c.prepare("role", rid)).toBe(true);
    const read = () =>
      sql<{
        dependencyManifestJson: string;
        dependencyDigest: string;
      }>`SELECT * FROM sh_continuation_brief WHERE scopeKind='role'`[0];
    const original = read()!;
    expect(JSON.parse(original.dependencyManifestJson)).toHaveLength(8);
    expect(buildRoleSessionSeed(l, role)).toContain(secret);
    expect(l.roles.get(rid)?.piSessionId).toBe(rotated.ok && rotated.sessionId);
    expect(c.confirm(id, owner, remove(c.list(id)[0]!.constraintId))).toBe(true);
    expect(read()).toBeUndefined();
    idle(sql);
    expect(await c.prepare("role", rid)).toBe(true);
    expect(read()?.dependencyDigest).not.toBe(original.dependencyDigest);
    expect(buildRoleSessionSeed(l, role)).not.toContain(secret);
    sql`UPDATE sh_thread SET ownerRoleId=NULL WHERE threadId=${id}`;
    expect(read()).toBeUndefined();
    expect(await c.prepare("role", rid)).toBe(true);
    expect(JSON.parse(read()!.dependencyManifestJson)).toHaveLength(7);
  }));

it("fails closed on overflow and freezes preparation under takeover or an open run", () =>
  fixture(async (l, sql, s) => {
    const t = l.threads.create({ goal: "test", title: "check" }),
      id = t.threadId,
      c = l.continuation;
    expect(c.confirm(id, owner, { ...approve, kind: "boundary", body: "x".repeat(2100) })).toBe(true);
    expect(buildThreadSessionSeed(l, t)).toContain("超预算");
    const r = await s.rotateThreadSessionForTest(id);
    if (!r.ok) throw Error();
    idle(sql);
    l.runs.open("busy", "user", "new", { routedThreadId: id, piSessionId: r.sessionId });
    expect(await c.prepare("thread", id)).toBe(false);
    expect((await s.rotateThreadSessionForTest(id)).ok).toBe(false);
    l.runs.settle("busy", { status: "completed", text: "ok" });
    sql`UPDATE sh_run SET settledAt=1`;
    sql`INSERT INTO sh_owner_takeover(takeoverId,threadId,workerId,deviceId,repoId,branch,status,createdAt,updatedAt)
    VALUES('a',${id},'w','d','r','b','ACTIVE',1,1)`;
    expect(await c.prepare("thread", id)).toBe(false);
    expect((await s.rotateThreadSessionForTest(id)).ok).toBe(false);
    expect(sql`SELECT * FROM sh_wake`).toEqual([]);
    expect(l.threads.get(id)?.piSessionId).toBe(r.sessionId);
  }));

it("does no model work in free modes and discards stale asynchronous results, including new owner input", () =>
  fixture(async (l, sql, s) => {
    const id = l.threads.create({ goal: "test", title: "smart" }).threadId,
      c = l.continuation;
    const r = await s.rotateThreadSessionForTest(id);
    if (!r.ok) throw Error();
    const age = () => {
      idle(sql);
      sql`UPDATE sh_thread SET summary=${"progress ".repeat(50)}, lastActivityAt=${Date.now() - 700000}`;
    };
    age();
    const fake = vi.fn(async () => "refined");
    c.configure({ mode: "on_demand", preferFresh: false });
    expect(await c.prepare("thread", id, fake)).toBe(false);
    c.configure({ mode: "idle_prepare", preferFresh: true });
    expect(await c.prepare("thread", id, fake)).toBe(true);
    expect(fake).not.toHaveBeenCalled();
    expect(l.threads.get(id)?.piSessionId).toBe(r.sessionId);
    expect(c.shouldRotate("thread", id, r.sessionId)).toBe("idle_prepared");
    c.configure({ mode: "idle_smart", preferFresh: true });
    expect(
      await c.prepare("thread", id, async () => {
        c.confirm(id, owner, approve);
        return "stale";
      }),
    ).toBe(false);
    age();
    expect(
      await c.prepare("thread", id, async () => {
        l.ownerInputs.record("local", "new", "later", id, "thread");
        return "overwritten";
      }),
    ).toBe(false);
    expect(sql`SELECT * FROM sh_continuation_brief`).toEqual([]);
    sql`UPDATE sh_inbound SET receivedAt=1`;
    l.timeline.add(id, "note", "changed", null);
    age();
    expect(await c.prepare("thread", id, fake)).toBe(true);
    expect(await c.prepare("thread", id, fake)).toBe(false);
    expect(fake).toHaveBeenCalledTimes(1);
    expect(buildThreadSessionSeed(l, l.threads.get(id)!)).toContain("refined");
    sql`UPDATE sh_continuation_brief SET dependencyDigest='tampered'`;
    expect(buildThreadSessionSeed(l, l.threads.get(id)!)).not.toContain("refined");
  }));

it("rechecks the current version on authenticated reconnect and denies forgotten or unknown checkpoints", async () => {
  const { deviceId, token } = await pairDevice("epoch");
  const ask = async (epoch: number) => {
    const { ws, reader } = await connectAndHello(deviceId, token, epoch);
    try {
      ws.send(JSON.stringify({ t: "checkpoint_version", id: "check", workerId: "w", threadId: "t" }));
      return (await reader.nextWhere((m) => m.t === "checkpoint_version_result" && m.re === "check")).version;
    } finally {
      ws.close();
    }
  };
  expect(await ask(1)).toBeNull();
  await fixture(async (l) => {
    l.threads.create({ goal: "test", threadId: "t", title: "offline" });
    l.workers.register({ threadId: "t", workerId: "w", deviceId, agent: "pi", mode: "write" });
  });
  expect(await ask(2)).toEqual({ revision: 0, prepare: true });
  await fixture(async (l) => {
    expect(l.continuation.confirm("t", owner, approve)).toBe(true);
  });
  expect(await ask(3)).toEqual({ revision: 1, prepare: true });
  await fixture(async (l) => {
    expect(l.continuation.confirm("t", owner, remove(l.continuation.list("t")[0]!.constraintId))).toBe(true);
  });
  expect(await ask(4)).toBeNull();
});

it("keeps a single generation under competing rotations and carries only a validated brief", () =>
  fixture(async (l, sql, s) => {
    const id = l.threads.create({ goal: "test", title: "phase" }).threadId,
      c = l.continuation;
    const old = await s.rotateThreadSessionForTest(id);
    if (!old.ok) throw Error();
    expect(c.confirm(id, owner, { ...approve, kind: "decision" })).toBe(true);
    expect(c.shouldRotate("thread", id, old.sessionId)).toBe("phase_decision");
    c.configure({ mode: "idle_smart", preferFresh: true });
    idle(sql);
    sql`UPDATE sh_thread SET lastActivityAt=${Date.now() - 800000},summary=${"progress ".repeat(40)}`;
    expect(await c.prepare("thread", id, async () => "cached L2")).toBe(true);
    l.wakes.queue("event", "rotate", "test", {
      operationId: "redirect",
      targetSession: old.sessionId,
      threadId: id,
      dueAt: Date.now() + 100000,
    });
    const both = await Promise.all([s.rotateThreadSessionForTest(id), s.rotateThreadSessionForTest(id)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    const latest = l.threads.get(id)!;
    expect(latest.sessionGeneration).toBe(3);
    expect(sql`SELECT targetSession FROM sh_wake WHERE operationId='redirect'`).toEqual([
      { targetSession: latest.piSessionId },
    ]);
    expect(buildThreadSessionSeed(l, latest)).toContain("cached L2");
    sql`UPDATE sh_continuation_brief SET expiresAt=1`;
    expect(buildThreadSessionSeed(l, latest)).not.toContain("cached L2");
  }));

it("executes zero faux calls in free modes and reserves at most four paid attempts per day", async () => {
  await fixture(async (l, sql, s) => {
    const c = l.continuation;
    for (let i = 0; i < 6; i++) l.threads.create({ goal: "test", title: "smart" + i });
    sql`UPDATE sh_thread SET lastActivityAt=${Date.now() - 800000},summary=${"facts ".repeat(80)}`;
    await s.prepareIdleContext();
    expect(sql`SELECT * FROM sh_continuation_brief`).toHaveLength(6);
    c.configure({ mode: "on_demand", preferFresh: true });
    await s.prepareIdleContext();
    expect(sql`SELECT * FROM sh_continuation_brief`).toHaveLength(0);
    c.configure({ mode: "idle_smart", preferFresh: false });
    const fake = vi.fn(async (text: string) => {
      expect(text.length).toBeLessThanOrEqual(1600);
      throw Error("failed");
    });
    await c.sweep(fake);
    expect(fake).toHaveBeenCalledTimes(4);
    await c.sweep(fake);
    expect(fake).toHaveBeenCalledTimes(4);
    expect(sql`SELECT attempts FROM sh_context_policy`).toEqual([{ attempts: 4 }]);
  });
  expect(await modelRequests()).toEqual([]);
});

it("submits the returning owner's message exactly once to the winner of concurrent auto-rotation", () =>
  fixture(async (l, sql, s) => {
    const id = l.threads.create({ goal: "test", title: "concurrent return" }).threadId;
    const old = await s.rotateThreadSessionForTest(id);
    if (!old.ok) throw Error();
    l.continuation.configure({ mode: "idle_prepare", preferFresh: true });
    idle(sql);
    expect(await l.continuation.prepare("thread", id)).toBe(true);
    const runtime = s as unknown as {
      maybeAutoRotateSession(target: { kind: "thread"; threadId: string }): Promise<boolean>;
      submitUserMessage(input: {
        msgId: string;
        routedThreadId: string;
        text: string;
        surfaceScope: "thread";
      }): Promise<void>;
      piHarness: { submit(text: string, opts: { session: string; operationId: string }): Promise<void> };
      workspaceStream: { ensure(): void };
      ensureSessionModel(session: string): Promise<boolean>;
      pollRuns(): Promise<void>;
    };
    const submit = vi.spyOn(runtime.piHarness, "submit").mockResolvedValue(undefined);
    const model = vi.spyOn(runtime, "ensureSessionModel").mockResolvedValue(true);
    const stream = vi.spyOn(runtime.workspaceStream, "ensure").mockImplementation(() => {});
    const poll = vi.spyOn(runtime, "pollRuns").mockResolvedValue(undefined);
    try {
      await Promise.all([
        runtime.maybeAutoRotateSession({ kind: "thread", threadId: id }),
        runtime.submitUserMessage({
          msgId: "arrival",
          routedThreadId: id,
          text: "continue work",
          surfaceScope: "thread",
        }),
      ]);
      const latest = l.threads.get(id)!;
      expect(latest.sessionGeneration).toBe(3);
      expect(latest.piSessionId).not.toBe(old.sessionId);
      expect(l.runs.get("user:arrival")?.piSessionId).toBe(latest.piSessionId);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledWith(
        expect.stringContaining("continue work"),
        expect.objectContaining({ session: latest.piSessionId, operationId: "user:arrival" }),
      );
      l.runs.settle("user:arrival", { status: "completed", text: "ok" });
    } finally {
      submit.mockRestore();
      model.mockRestore();
      stream.mockRestore();
      poll.mockRestore();
    }
  }));
