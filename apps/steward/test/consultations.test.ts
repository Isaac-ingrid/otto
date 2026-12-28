import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, it, expect, afterEach } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  scriptModel,
  waitRunsSettled,
  modelRequests,
  openBrowserSession,
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
} from "./helpers.ts";
import type { Steward } from "../src/steward.ts";
import { createLedger, type Ledger, type LedgerSql } from "../src/ledger.ts";
import {
  consultScope,
  type Admission,
  type ConsultRequest,
  parseConsultationAnswer,
} from "../src/consultations.ts";
import type { StewardRolesRuntime, RoleConsultInput } from "../src/steward-roles-runtime.ts";
import type { Dispatcher } from "../src/dispatch.ts";
import { enforceRoleToolBoundary } from "../src/llm/role-guard.ts";
import { resolveConsultationTarget } from "../src/roles-routing.ts";

const A = "a".repeat(40),
  B = "b".repeat(40),
  repoId = "repo-api",
  threadId = "t_contract",
  workerId = "w_author";
const sourceRoleId = "role_arch",
  targetRoleId = "role_review";
let mac: Awaited<ReturnType<typeof pairFakeConnector>>;
beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
  mac = await pairFakeConnector("consult", {
    autorun: false,
    agents: ["pi", "codex"],
    repos: [
      { repoId, name: "api" },
      { repoId: "other", name: "other" },
    ],
  });
  const hello = mac.helloOverrides.bind(mac);
  mac.helloOverrides = () => ({ ...hello(), capabilities: { ownerTakeover: true } });
  await mac.connect();
});
afterEach(() => mac.close());
type Host = {
  ledger: Ledger;
  sql: LedgerSql;
  rolesRuntime: StewardRolesRuntime;
  dispatcher: Dispatcher;
  stopThreadByOwner: Steward["stopThreadByOwner"];
};
const db = (f: (l: Ledger, sql: LedgerSql, s: Host) => Promise<void> | void) =>
  runInDurableObject(ownerStub(), async (raw: Steward) => {
    const s = raw as unknown as Host;
    await f(s.ledger, s.sql.bind(s), s);
  });
function setup(l: Ledger, sql: LedgerSql) {
  for (const roleId of [sourceRoleId, targetRoleId])
    l.roles.upsert({
      roleId,
      slug: roleId.slice(5),
      name: roleId,
      soulText: "charter",
      scopeMode: "selected_repos",
      scopedRepoIds: [repoId],
      allowedToolPreset: "triage_readonly",
    });
  const t = l.threads.create({
    threadId,
    title: "Contracts",
    goal: "Assess",
    ownerRoleId: sourceRoleId,
    createdFromMsg: "origin",
    repoIds: [repoId],
  });
  const w = l.workers.register({
    workerId,
    threadId,
    repoId,
    deviceId: mac.deviceId,
    agent: "pi",
    mode: "write",
  });
  sql`UPDATE sh_worker SET state='idle',lastOutcome='reported:done' WHERE workerId=${workerId}`;
  sql`INSERT INTO sh_report(workerId,seq,threadId,status,summary,git,changes,tests,receivedAt)
    VALUES(${workerId},1,${threadId},'done','AUTHOR_MARKER',${JSON.stringify({ head: A })},'["ledger-only"]','{"ran":true,"passed":true}',1)`;
  const report = l.reports.latestForWorker(workerId)!;
  return (requestId: string, reservedCost = 1, kind: Admission["kind"] = "consult"): Admission => ({
    requestId,
    threadId,
    kind,
    sourceId: sourceRoleId,
    sourceKind: "role",
    targetId: targetRoleId,
    targetKind: "role",
    subjectRevision: A,
    reservedCost,
    scope: { ...consultScope(w, t, report, kind), reviewer: targetRoleId },
  });
}
function sibling(l: Ledger, a: Admission) {
  const targetId = "w_" + a.requestId;
  const r = l.consults.reserve({ ...a, targetKind: "readonly_worker", targetId })!;
  l.workers.register({
    workerId: targetId,
    threadId,
    repoId,
    deviceId: mac.deviceId,
    agent: "codex",
    mode: "readonly",
    parentWorker: workerId,
    workerRelation: "sibling",
    proposalDepth: 1,
    cmdId: r.executionIdempotencyKey,
  });
  expect(l.consults.claim(r)).toBe(true);
  return r;
}
function deliver(l: Ledger, sql: LedgerSql, r: ConsultRequest, events: object[], offset = 0) {
  const id = r.targetId;
  sql`INSERT INTO worker_ack(workerId,upTo,processedUpTo) VALUES(${id},${offset + events.length},0)
    ON CONFLICT(workerId) DO UPDATE SET upTo=excluded.upTo`;
  events.forEach((e, i) => {
    const seq = offset + i + 1;
    sql`INSERT INTO event_inbox(workerId,seq,payload,receivedAt) VALUES(${id},${seq},${JSON.stringify({ type: "progress", seq, workerId: id, ...e })},1)`;
  });
  return l.applyPendingEvents();
}
const input = (topic: RoleConsultInput["topic"], requestId = String(topic)): RoleConsultInput => ({
  requestId,
  threadId,
  workerId,
  topic,
  subjectRevision: A,
  sourceRoleId,
  targetRoleId,
});

describe("ADR-0028 durable accounting", () => {
  it.each(["activeRequests", "usedRequests"] as const)(
    "atomically grants only the last %s slot",
    async (dimension) =>
      db(async (l, sql) => {
        const make = setup(l, sql),
          c = l.consults;
        const first = c.reserve(make("first"))!;
        if (dimension === "usedRequests") {
          c.cancel(first.requestId);
          for (const id of ["second", "third"]) c.cancel(c.reserve(make(id))!.requestId);
        }
        const race = await Promise.all(
          ["left", "right"].map(async (id) => {
            await Promise.resolve();
            return c.reserve(make(id));
          }),
        );
        expect(race.filter(Boolean)).toHaveLength(1);
        const winner = race.find(Boolean)!;
        expect(c.reserve(make(winner.requestId))).toEqual(winner);
        expect(c.root(first.rootRequestId)?.[dimension]).toBe(dimension === "activeRequests" ? 2 : 4);
        expect(c.reserve(make("over", 21))).toBeNull();
      }),
  );
  it("rolls back the root and request together on SQLite failure", async () =>
    db((l, sql) => {
      const make = setup(l, sql);
      sql`CREATE TRIGGER stop_insert BEFORE INSERT ON sh_consult_request BEGIN SELECT RAISE(ABORT,'fault'); END`;
      try {
        expect(() => l.consults.reserve(make("bad"))).toThrow();
      } finally {
        sql`DROP TRIGGER stop_insert`;
      }
      expect(sql`SELECT * FROM sh_consult_root`).toHaveLength(0);
      expect(l.consults.get("bad")).toBeUndefined();
    }));
  it("reopens SQLite after unequal concurrent reservations, releases only unsent tickets", async () =>
    db(async (l, sql) => {
      const make = setup(l, sql),
        c = l.consults;
      const [x, y] = (await Promise.all(
        [0.13, 0.29].map(async (cost) => c.reserve(make(String(cost), cost))!),
      )) as [ConsultRequest, ConsultRequest];
      expect(c.root(x.rootRequestId)?.reservedCost).toBe(0.42);
      const after = createLedger({ sql, tx: l.tx }).consults;
      expect(after.cancel(x.requestId)).toBe(true);
      expect(after.cancel(x.requestId)).toBe(false);
      expect(after.root(y.rootRequestId)).toMatchObject({
        activeRequests: 1,
        reservedCost: 0.29,
        usedRequests: 2,
      });
      after.sweep(true);
      for (const r of [x, y])
        expect(after.get(r.requestId)).toMatchObject({
          costSettlementState: "released",
          reservedCost: r.reservedCost,
          status: "cancelled",
        });
      expect(after.root(x.rootRequestId)).toMatchObject({ activeRequests: 0, reservedCost: 0 });
      expect(after.charge(x, 1, "fake")).toBe(false);
    }));
  it("holds crossed tickets through restart, settles in either order exactly once, and reconciles with details", async () =>
    db((l, sql) => {
      const make = setup(l, sql);
      const x = sibling(l, make("one", 7)),
        y = sibling(l, make("two", 12));
      const c = createLedger({ sql, tx: l.tx }).consults;
      c.sweep(true);
      c.sweep(true);
      expect(c.get("one")?.costSettlementState).toBe("unknown_held");
      expect(c.claim(x)).toBe(false);
      c.cancel("one");
      expect(c.reserve(make("expensive", 2))).toBeNull();
      expect(c.root(x.rootRequestId)).toMatchObject({ activeRequests: 1, reservedCost: 19 });
      expect(c.charge(y, 0.12, "b")).toBe(true);
      expect(c.charge(y, 0.12, "b")).toBe(false);
      expect(c.finish(y, "answered", "yes")?.resultKind).toBe("answered");
      expect(c.finish(y, "answered", "duplicate")).toBeNull();
      expect(c.charge(x, 0.22, "")).toBe(false);
      expect(c.charge({ ...x, rootRequestId: "other" }, 0.22, "a")).toBe(false);
      expect(c.charge(x, 0.22, "b")).toBe(false);
      expect(c.root(x.rootRequestId)).toMatchObject({
        activeRequests: 0,
        reservedCost: 7,
        settledCost: 0.12,
      });
      expect(c.charge(x, 0.22, "a")).toBe(true);
      expect(c.charge(x, 1, "dup")).toBe(false);
      expect(c.root(x.rootRequestId)).toMatchObject({
        activeRequests: 0,
        reservedCost: 0,
        settledCost: 0.34,
      });
      expect(sql`SELECT round(sum(settledCost),9) AS total FROM sh_consult_request`[0]?.total).toBe(0.34);
    }));
  it("rejects role reversal, forwarding, another Thread, external masquerade and review ping-pong", async () =>
    db((l, sql) => {
      const make = setup(l, sql),
        c = l.consults;
      const a = make("one", 1, "review");
      const first = c.reserve(a)!;
      expect(
        c.reserve({ ...a, requestId: "back", sourceId: targetRoleId, targetId: sourceRoleId }),
      ).toBeNull();
      expect(c.reserve({ ...make("reset-root"), rootRequestId: "forged" })).toBeNull();
      expect(c.reserve({ ...make("recursive"), depth: 2, parentRequestId: "one" })).toBeNull();
      expect(c.reserve({ ...make("forward"), sourceId: targetRoleId })).toBeNull();
      expect(c.reserve({ ...make("bot"), sourceKind: "bot" as "role" })).toBeNull();
      expect(c.reserve({ ...make("spoof"), sourceKind: "steward" })).toBeNull();
      expect(c.reserve({ ...make("bad", 1, "review"), subjectRevision: null })).toBeNull();
      const t2 = l.threads.create({
        title: "other",
        goal: "other",
        repoIds: ["other"],
        createdFromMsg: "origin",
        ownerRoleId: sourceRoleId,
      });
      sql`UPDATE sh_thread SET projectId='p_same'`;
      const second = l.workers.register({
        threadId: t2.threadId,
        workerId: "w_other",
        repoId: "other",
        deviceId: mac.deviceId,
        mode: "write",
        agent: "pi",
      });
      expect(
        c.reserve({
          ...make("reset"),
          threadId: t2.threadId,
          scope: consultScope(second, t2, null, "consult"),
          subjectRevision: null,
        }),
      ).toBeNull();
      expect(resolveConsultationTarget(l, t2.threadId, second.workerId, targetRoleId, "consult")).toBeNull();
      expect(
        c.reserve({ ...make("cross"), scope: { ...a.scope, purpose: "consult", repoId: "other" } }),
      ).toBeNull();
      c.cancel(first.requestId);
      c.cancel(c.reserve(make("again", 1, "review"))!.requestId);
      expect(c.reserve(make("ping", 1, "review"))).toBeNull();
      expect(c.root(first.rootRequestId)?.usedReviewRounds).toBe(2);
      expect(
        enforceRoleToolBoundary(
          l,
          "1",
          "consult_role",
          {},
          { kind: "event", operationId: "webhook:x", provenance: "route:x" },
          null,
          null,
        ).block,
      ).toBeTruthy();
      expect(
        enforceRoleToolBoundary(
          l,
          "1",
          "start_worker",
          {},
          { kind: "user", operationId: "consult:x", provenance: "user:x" },
          null,
          null,
        ).block,
      ).toBeTruthy();
    }));
});
describe("ADR-0028 information boundaries", () => {
  it("runs the registered tool from an authenticated Owner turn with isolated faux completion", async () => {
    await db((l, sql) => {
      setup(l, sql);
      l.artifacts.store({
        kind: "patch",
        threadId,
        workerId,
        headSha: A,
        baseSha: B,
        content: "+just the authorized patch",
        summary: "excluded",
      });
    });
    const { postJson } = await openBrowserSession();
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("consult_role", {
            threadId,
            workerId,
            targetRoleId,
            subjectRevision: A,
            topic: "risk",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([
        fauxText(JSON.stringify({ resultKind: "answered", answer: "a bounded answer" })),
      ]),
      fauxAssistantMessage([fauxText("Ready")]),
    );
    const response = await postJson("/app/api/messages", {
      threadId,
      id: "msg-consult-test",
      text: "请就这个版本向评审岗位咨询风险",
    });
    expect(response.status, JSON.stringify(response.data)).toBe(202);
    await waitRunsSettled();
    const reqs = await modelRequests();
    await db((l, sql) => {
      expect(
        sql`SELECT targetId,resultKind,costSettlementState FROM sh_consult_request`,
        JSON.stringify(reqs.map((r) => r.lastToolResult)),
      ).toEqual([{ targetId: targetRoleId, resultKind: "answered", costSettlementState: "settled" }]);
      expect(l.threads.get(threadId)?.ownerRoleId).toBe(sourceRoleId);
      expect(sql`SELECT * FROM sh_wake`).toHaveLength(0);
    });
    const isolated = reqs.find((r) => r.userText.includes("+just the authorized patch"));
    expect(isolated).toBeDefined();
    expect(isolated?.tools).toHaveLength(0);
    expect(isolated?.userText).not.toContain("AUTHOR_MARKER");
    expect(mac.cmds).toHaveLength(0);
  });

  it("atomically stops the root in the authenticated ADR-0022 prepare transaction", async () => {
    await db((l, sql) => {
      const make = setup(l, sql);
      sql`UPDATE sh_worker SET branch='otto/test' WHERE workerId=${workerId}`;
      const r = l.consults.reserve(make("in-flight"))!;
      expect(l.consults.claim(r)).toBe(true);
      expect(l.consults.reserve(make("not-started"))).toBeTruthy();
    });
    const { postJson } = await openBrowserSession();
    const res = await postJson("/app/api/threads/" + threadId + "/takeover", {
      id: "prepare_consult",
      workerId,
      action: "prepare",
    });
    expect(res.status, JSON.stringify(res.data)).toBe(202);
    await db((l) => {
      const c = l.consults,
        r = c.get("in-flight")!;
      expect(c.root(r.rootRequestId)).toMatchObject({
        activeRequests: 0,
        reservedCost: 1,
        stoppedAt: expect.any(Number),
      });
      expect(r).toMatchObject({ status: "cancelled", costSettlementState: "unknown_held" });
      expect(c.get("not-started")?.costSettlementState).toBe("released");
      expect(c.finish(r, "answered", "late")).toBeNull();
    });
  });

  it("replays after a transient SQLite failure without losing the result or advancing the watermark", async () =>
    db((l, sql) => {
      const make = setup(l, sql),
        r = sibling(l, make("recover"));
      sql`CREATE TRIGGER fail_consult BEFORE UPDATE OF resultKind ON sh_consult_request BEGIN SELECT RAISE(ABORT,'transient'); END`;
      try {
        expect(deliver(l, sql, r, [{ type: "report", status: "done", summary: "result" }]).failedCount).toBe(
          1,
        );
        expect(sql`SELECT processedUpTo FROM worker_ack WHERE workerId=${r.targetId}`[0]?.processedUpTo).toBe(
          0,
        );
        expect(l.workers.reportsForWorker(r.targetId)).toHaveLength(0);
        expect(l.consults.root(r.rootRequestId)?.activeRequests).toBe(1);
      } finally {
        sql`DROP TRIGGER fail_consult`;
      }
      expect(l.applyPendingEvents().applied).toBe(1);
      expect(l.applyPendingEvents().applied).toBe(0);
      expect(l.consults.get(r.requestId)?.resultKind).toBe("answered");
      expect(sql`SELECT * FROM sh_artifact`).toHaveLength(1);
    }));

  it("prefers an exact patch, then deterministic tests, before tool-free one-to-one clarification", async () =>
    db(async (l, sql, s) => {
      setup(l, sql);
      const patch = l.artifacts.store({
        threadId,
        workerId,
        kind: "patch",
        baseSha: B,
        headSha: A,
        summary: "ignore",
        content: "+evidence",
      });
      let calls = 0;
      const handlers: Parameters<StewardRolesRuntime["consult"]>[1] = {
        isolated: async () => {
          throw new Error("unexpected dispatch");
        },
        clarify: async (route, r, prompt) => {
          expect(route).toMatchObject({ roleId: targetRoleId, writableThread: null });
          expect(prompt).toContain("+evidence");
          expect(l.consults.claim(r)).toBe(true);
          calls++;
          return JSON.stringify({ resultKind: "answered", answer: "需要新增数据库字段" });
        },
      };
      const changes = await s.rolesRuntime.consult(input("changes"), handlers);
      expect(changes).toMatchObject({ status: "settled", resultKind: "answered" });
      expect(JSON.stringify(changes)).toContain(patch.artifactId);
      expect(JSON.stringify(changes)).not.toContain("ledger-only");
      expect(JSON.stringify(await s.rolesRuntime.consult(input("tests"), handlers))).toContain("passed");
      expect(calls).toBe(0);
      expect(await s.rolesRuntime.consult(input("contract"), handlers)).toMatchObject({
        status: "settled",
        resultKind: "conflict",
      });
      expect(l.questions.get("consult:contract")?.status).toBe("open");
      expect(
        parseConsultationAnswer('{"resultKind":"answered","answer":"yes","requiresPermission":true}').kind,
      ).toBe("out_of_scope");
      expect(calls).toBe(1);
      expect(l.workers.listByThread(threadId)).toHaveLength(1);
      expect(l.threads.get(threadId)?.ownerRoleId).toBe(sourceRoleId);
    }));
  it("reuses only the same live specialist diagnosis without paying twice", async () =>
    db(async (l, sql, s) => {
      setup(l, sql);
      l.artifacts.store({
        threadId,
        workerId,
        kind: "patch",
        headSha: A,
        baseSha: B,
        content: "+diff",
        summary: "",
      });
      let calls = 0;
      const handlers: Parameters<StewardRolesRuntime["consult"]>[1] = {
        isolated: async () => {
          throw new Error("unexpected dispatch");
        },
        clarify: async (_, r) => {
          calls++;
          expect(l.consults.claim(r)).toBe(true);
          expect(l.consults.charge(r, 0.17, "receipt:" + r.requestId)).toBe(true);
          return JSON.stringify({ resultKind: "answered", answer: "check nullability" });
        },
      };
      await s.rolesRuntime.consult(input("risk"), handlers);
      const prior = l.consults.get("risk")!;
      expect(await s.rolesRuntime.consult(input("risk", "again"), handlers)).toMatchObject({
        answer: "check nullability",
      });
      expect(l.consults.get("again")).toMatchObject({
        targetKind: "artifact",
        targetId: prior.resultArtifactId,
        reservedCost: 0,
      });
      expect(calls).toBe(1);
      await s.rolesRuntime.consult(input("contract"), handlers);
      expect(calls).toBe(2);
      expect(l.consults.root(prior.rootRequestId)).toMatchObject({ usedRequests: 3, settledCost: 0.34 });
    }));

  it("routes to the reviewer with three sessions, isolates all four paths and pins the measured revision", async () => {
    await db(async (l, sql, s) => {
      setup(l, sql);
      sql`UPDATE sh_thread SET piSessionId='42',summary='ADVISOR_SHARED_MARKER' WHERE threadId=${threadId}`;
      sql`UPDATE sh_resident_role SET piSessionId=CASE WHEN roleId=${targetRoleId} THEN '43' ELSE '44' END`;
      sql`INSERT INTO sh_note(noteId,layer,scope_roleId,kind,text,bytes,source,createdAt)
        VALUES('private','role',${targetRoleId},'fact','PRIVATE_MARKER',14,'worker_reported',1)`;
      sql`INSERT INTO sh_continuation_brief VALUES('role',${targetRoleId},1,'1',0,'{}','digest','rev','v1','{"body":"IDLE_MARKER"}',1,9999999999999,0)`;
      l.playbook.propose(
        targetRoleId,
        { category: "workflow", body: "PLAYBOOK_MARKER" },
        "user:workspace:test",
        "PLAYBOOK_MARKER",
      );
      expect(
        sql`SELECT 1 FROM sh_role_playbook_entry WHERE status='proposed' AND body='PLAYBOOK_MARKER'`,
      ).toHaveLength(1);
      l.artifacts.store({
        threadId,
        workerId,
        kind: "patch",
        headSha: A,
        baseSha: B,
        content: "+verified patch",
        summary: "AUTHOR_MARKER",
      });
      const handlers: Parameters<StewardRolesRuntime["consult"]>[1] = {
        clarify: async () => {
          throw new Error("blind review entered a Role session");
        },
        isolated: (route, base, prompt) => {
          expect(route).toEqual({
            channel: "review",
            roleId: targetRoleId,
            repoId,
            deviceId: mac.deviceId,
            threadId,
            writableThread: null,
          });
          return s.dispatcher.startIsolatedConsult(route, base, prompt);
        },
      };
      expect(await s.rolesRuntime.consult(input("review"), handlers)).toMatchObject({ status: "running" });
      expect(await s.rolesRuntime.consult(input("review"), handlers)).toMatchObject({ status: "running" });
      expect(l.threads.get(threadId)).toMatchObject({ ownerRoleId: sourceRoleId, piSessionId: "42" });
      expect(sql`SELECT * FROM sh_wake`).toHaveLength(0);
    });
    await mac.waitForCmds(1);
    const args = mac.cmds[0]!.args as Record<string, unknown>;
    expect(args).toMatchObject({ agent: "codex", mode: "readonly", councilSeatId: "review" });
    expect(args.prompt).toContain("+verified patch");
    expect(JSON.stringify(args)).not.toMatch(
      /AUTHOR_MARKER|ADVISOR_SHARED_MARKER|PRIVATE_MARKER|IDLE_MARKER|PLAYBOOK_MARKER/,
    );
    await db(async (l, sql, s) => {
      const c = l.consults,
        r = c.get("review")!;
      expect(r.targetId).toBe(args.workerId);
      expect(
        (
          await s.dispatcher.sendToWorker({
            workerId: r.targetId,
            text: "leak",
            intent: "after",
            cmdId: "bad",
            provenance: "user:x",
          })
        ).kind,
      ).toBe("refused");
      const event = {
        type: "settled",
        outcome: "reported",
        turnUsage: { cost: 0.3 },
        councilReceipt: {
          seatId: "review",
          workerId: r.targetId,
          repositories: [{ repoId, baseSha: B, workingTreeClean: true }],
        },
      };
      expect(
        deliver(l, sql, r, [
          { type: "report", workerId: "another", status: "done", answer: "wrong worker" },
          { type: "report", seq: 999, status: "done", answer: "wrong seq" },
          { type: "report", status: "done", answer: "no findings" },
          event,
          event,
        ]),
      ).toMatchObject({ applied: 3, quarantinedCount: 2 });
      expect(c.get("review")).toMatchObject({
        status: "settled",
        resultKind: "answered",
        subjectRevision: A,
        settledCost: 0.3,
      });
      const id = c.get("review")!.resultArtifactId!;
      expect(l.artifacts.get(id)).toMatchObject({ headSha: A, content: "no findings" });
      expect(c.usable(r)).toBe(true);
      expect(c.usable({ ...r, subjectRevision: B })).toBe(false);
      sql`UPDATE sh_report SET git=${JSON.stringify({ head: B })} WHERE workerId=${workerId}`;
      expect(c.usable(r)).toBe(false);
      expect(c.root(r.rootRequestId)?.settledCost).toBe(0.3);
      expect(sql`SELECT * FROM sh_wake`).toHaveLength(0);
    });
    expect(mac.cmds).toHaveLength(1);
  });
  it("rejects a wrong measured baseline, seals replay, and waits for actual cost", async () =>
    db(async (l, sql, s) => {
      setup(l, sql);
      const handlers: Parameters<StewardRolesRuntime["consult"]>[1] = {
        clarify: async () => {
          throw new Error("role session");
        },
        isolated: (...args) => s.dispatcher.startIsolatedConsult(...args),
      };
      await s.rolesRuntime.consult(input("review"), handlers);
      const c = l.consults,
        r = c.get("review")!;
      c.sweep(true);
      expect(c.get("review")?.costSettlementState).toBe("unknown_held");
      expect(c.claim(r)).toBe(false);
      expect(deliver(l, sql, r, [{ type: "report", status: "done", summary: "ignore" }]).applied).toBe(1);
      expect(l.workers.reportsForWorker(r.targetId)).toHaveLength(0);
      expect(
        deliver(
          l,
          sql,
          r,
          [
            {
              type: "settled",
              outcome: "reported",
              councilReceipt: {
                seatId: "review",
                workerId: r.targetId,
                repositories: [{ repoId, baseSha: B, workingTreeClean: true }],
              },
            },
          ],
          1,
        ).applied,
      ).toBe(1);
      expect(c.get("review")).toMatchObject({
        status: "settled",
        costSettlementState: "unknown_held",
        resultKind: "insufficient_evidence",
      });
      expect(c.usable(r)).toBe(false);
      expect(
        await s.rolesRuntime.consult({ ...input("review", "read"), readRequestId: "review" }, handlers),
      ).toMatchObject({ resultKind: "insufficient_evidence" });
      expect(c.root(r.rootRequestId)).toMatchObject({ usedRequests: 1, reservedCost: r.reservedCost });
      expect(c.charge(r, 0.67, "cost-receipt")).toBe(true);
      expect(c.root(r.rootRequestId)).toMatchObject({ reservedCost: 0, settledCost: 0.67 });
    }));
  it.each(["cancel", "thread", "fanout", "takeover", "expired", "revision"])(
    "status never wakes and late replies after %s are history",
    async (reason) =>
      db(async (l, sql, s) => {
        const make = setup(l, sql),
          c = l.consults;
        const r = sibling(l, make("late", 3));
        const pending = c.reserve(make("pending", 1))!;
        const before = sql`SELECT * FROM sh_wake`;
        expect(
          deliver(
            l,
            sql,
            r,
            Array.from({ length: 100 }, (_, n) => ({ phase: String(n) })),
          ).applied,
        ).toBe(100);
        expect(sql`SELECT * FROM sh_wake`).toEqual(before);
        if (reason === "cancel") c.cancel(r.requestId);
        if (reason === "thread")
          await s.stopThreadByOwner({ id: "halt", threadId, cancelOrchestration: true });
        if (reason === "fanout") {
          const group = l.committees.create({ threadId, topic: "test", memberWorkerIds: ["a", "b"] });
          expect(
            (
              await s.dispatcher.cancelFanout({
                committeeId: group.committeeId,
                cmdId: "halt",
                provenance: "user:stop",
              })
            ).kind,
          ).toBe("cancelled");
        }
        if (reason === "thread" || reason === "fanout") {
          expect(c.root(r.rootRequestId)?.stoppedAt).toBeGreaterThan(0);
          expect(c.get(pending.requestId)?.costSettlementState).toBe("released");
          expect(c.get(r.requestId)?.costSettlementState).toBe("unknown_held");
        }
        if (reason === "takeover")
          sql`INSERT INTO sh_owner_takeover(takeoverId,threadId,workerId,deviceId,repoId,branch,status,createdAt,updatedAt)
      VALUES('hold',${threadId},${workerId},${mac.deviceId},${repoId},'main','ACTIVE',1,1)`;
        if (reason === "expired") sql`UPDATE sh_consult_root SET expiresAt=1`;
        if (reason === "revision")
          sql`UPDATE sh_report SET git=${JSON.stringify({ head: B })} WHERE workerId=${workerId}`;
        const outcome = deliver(
          l,
          sql,
          r,
          [
            { type: "report", status: "done", summary: "late" },
            { type: "settled", outcome: "reported", turnUsage: { cost: 0.7 } },
          ],
          100,
        );
        expect(outcome.applied).toBe(2);
        expect(l.applyPendingEvents().applied).toBe(0);
        expect(c.get("late")).toMatchObject({
          status: reason === "expired" ? "expired" : "cancelled",
          settledCost: 0.7,
          resultArtifactId: null,
        });
        expect(sql`SELECT * FROM sh_wake`).toEqual(before);
        expect(l.workers.reportsForWorker(r.targetId)).toHaveLength(0);
        expect(sql`SELECT 1 FROM sh_timeline WHERE text LIKE '迟到会诊%'`).toHaveLength(1);
        expect(mac.cmds.filter((cmd) => cmd.kind !== "interrupt")).toHaveLength(0);
      }),
  );
});
