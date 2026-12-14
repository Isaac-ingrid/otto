// ADR-0027 Stage 2: Exhaustive Role fan-out guard decision grid (360 combinations),
// runtime autoFanout & maxConcurrentWorkers enforcement, Control Plane API persistence,
// and read-only `roleWorkerTokensToday()` migration without blocking dispatch.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { RoleStatus } from "@isaac2ingrid/protocol";
import {
  evaluateRoleFanoutGuard,
  type FanoutGuardAction,
  type FanoutGuardOrigin,
} from "../src/fanout-guards.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  webLogin,
} from "./helpers.ts";

const BASE = `${"https"}://example.com`;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const ws = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as { csrf: string };
  const post = (path: string, body: unknown) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": ws.csrf },
      body: JSON.stringify(body),
    });
  const getJson = async <T>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  return { post, getJson };
}

describe("ADR-0027 Stage 2: Exhaustive fan-out guard decision grid & Worker token telemetry", () => {
  it("exhaustively verifies every cell of origin x autoFanout x count(1..5) x maxConcurrentWorkers x roleStatus (360 cells)", () => {
    const origins: FanoutGuardOrigin[] = ["route", "routine", "user", "launch_plan_accept"];
    const autoFanouts = [false, true];
    const counts = [1, 2, 3, 4, 5];
    const capModes: Array<"unset" | "ok" | "exceeded"> = ["unset", "ok", "exceeded"];
    const statuses: RoleStatus[] = ["active", "paused", "archived"];

    let cellsChecked = 0;

    for (const origin of origins) {
      const action: FanoutGuardAction =
        origin === "launch_plan_accept" ? "launch_plan" : "spawn_committee";
      for (const autoFanout of autoFanouts) {
        for (const incomingCount of counts) {
          for (const capMode of capModes) {
            for (const status of statuses) {
              cellsChecked += 1;
              const activeRoleWorkers = 2;
              const maxConcurrentWorkers =
                capMode === "unset"
                  ? null
                  : capMode === "ok"
                    ? activeRoleWorkers + incomingCount
                    : activeRoleWorkers + incomingCount - 1;

              const actual = evaluateRoleFanoutGuard({
                origin,
                action,
                topology: action === "launch_plan" ? "split" : undefined,
                role: {
                  roleId: "role_grid",
                  name: "Grid Role",
                  status,
                  autoFanout,
                  maxConcurrentWorkers,
                },
                incomingCount,
                activeRoleWorkers,
              });

              // Independent specification oracle (ADR-0027 §4.3):
              let expectedAllowed = true;
              if (status === "archived") {
                expectedAllowed = false;
              } else if (status === "paused" && origin !== "user") {
                expectedAllowed = false;
              } else if (action === "spawn_committee") {
                if (incomingCount < 2) {
                  expectedAllowed = false;
                } else if (origin === "route" || origin === "routine") {
                  if (!autoFanout || incomingCount > 3) expectedAllowed = false;
                } else if (incomingCount > 4) {
                  expectedAllowed = false;
                }
              } else if (action === "launch_plan") {
                if (incomingCount < 2 || incomingCount > 4) expectedAllowed = false;
              }

              if (expectedAllowed && capMode === "exceeded") {
                expectedAllowed = false;
              }

              expect(
                actual.allowed,
                `mismatch at origin=${origin} autoFanout=${autoFanout} count=${incomingCount} capMode=${capMode} status=${status} -> ${JSON.stringify(actual)}`,
              ).toBe(expectedAllowed);
            }
          }
        }
      }
    }

    expect(cellsChecked).toBe(360);
  });

  it("enforces autoFanout and optional maxConcurrentWorkers (incl. gate-held workers) end-to-end and persists via /app/api/roles", async () => {
    const mac = await pairFakeConnector("mac-s2-brakes", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    mac.agents = ["pi", "codex", "claude-code"];
    await mac.connect();

    try {
      const web = await browser();

      // Reject out-of-range maxConcurrentWorkers (0 and 65).
      const badLow = await web.post("roles", {
        id: "req-role-cap-0",
        action: "upsert",
        roleId: "role_s2",
        slug: "s2",
        name: "Stage2 Role",
        soulText: "Test brakes",
        maxConcurrentWorkers: 0,
      });
      expect(badLow.status).toBe(400);
      const badHigh = await web.post("roles", {
        id: "req-role-cap-65",
        action: "upsert",
        roleId: "role_s2",
        slug: "s2",
        name: "Stage2 Role",
        soulText: "Test brakes",
        maxConcurrentWorkers: 65,
      });
      expect(badHigh.status).toBe(400);

      // Create Role via HTTP API with defaults (autoFanout=false, maxConcurrentWorkers=null).
      const created = await web.post("roles", {
        id: "req-role-create-s2",
        action: "upsert",
        roleId: "role_s2",
        slug: "s2",
        name: "Stage2 Role",
        soulText: "Test brakes",
      });
      expect(created.status).toBe(200);
      const cp1 = await web.getJson<{
        roles: Array<{ roleId: string; autoFanout: boolean; maxConcurrentWorkers: number | null; todayWorkerTokens: number }>;
      }>("roles");
      const r1 = cp1.data.roles.find((r) => r.roleId === "role_s2")!;
      expect(r1).toMatchObject({ autoFanout: false, maxConcurrentWorkers: null, todayWorkerTokens: 0 });

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"]; dispatcher: Steward["dispatcher"] };
        inst.ledger.inboundRoutes.upsert({
          routeId: "rt_s2",
          source: "github",
          repoId: "repo-core",
          repoPattern: "acme/core",
          eventTypes: ["pull_request.opened"],
          targetRoleId: "role_s2",
          threadStrategy: "by_external_ref",
          priority: 100,
          enabled: true,
        });

        // 1. autoFanout=false -> route: spawn_committee refused with auto_fanout_disabled!
        const blockedAuto = await inst.dispatcher.spawnCommittee({
          topic: "Auto off",
          prompt: "Check",
          repoRef: "core",
          newTitle: "Auto Off Cmt",
          members: [
            { memberId: "a", lens: "lens a" },
            { memberId: "b", lens: "lens b" },
          ],
          ownerRoleId: "role_s2",
          fromRoleSession: true,
          routeRepoId: "repo-core",
          provenance: "route:rt_s2",
          cmdId: "cmt-s2-auto-off",
        });
        expect(blockedAuto.kind).toBe("refused");
        if (blockedAuto.kind === "refused") {
          expect(blockedAuto.code).toBe("auto_fanout_disabled");
        }

        // 2. autoFanout=false -> user: 4-member committee is ALLOWED!
        const userFour = await inst.dispatcher.spawnCommittee({
          topic: "User 4-member",
          prompt: "Check",
          repoRef: "core",
          newTitle: "User 4 Cmt",
          members: [
            { memberId: "m1", lens: "lens 1" },
            { memberId: "m2", lens: "lens 2" },
            { memberId: "m3", lens: "lens 3" },
            { memberId: "m4", lens: "lens 4" },
          ],
          ownerRoleId: "role_s2",
          fromRoleSession: true,
          provenance: "user:msg-s2-4",
          cmdId: "cmt-s2-user-4",
        });
        expect(userFour.kind).toBe("spawned");
        if (userFour.kind === "spawned") {
          expect(userFour.members).toHaveLength(4);
          // Cancel it to free active slots for next checks.
          await inst.dispatcher.cancelFanout({
            committeeId: userFour.committeeId,
            provenance: "user:msg-s2-cancel",
            cmdId: "cancel-s2-user-4",
          });
          for (const m of userFour.members) {
            inst.ledger.workers.settleWithdrawnStart(m.workerId);
          }
        }
      });

      // 3. Turn ON autoFanout and set maxConcurrentWorkers = 2 via Control Plane API.
      const updated = await web.post("roles", {
        id: "req-role-update-s2",
        action: "upsert",
        roleId: "role_s2",
        slug: "s2",
        name: "Stage2 Role",
        soulText: "Test brakes",
        autoFanout: true,
        maxConcurrentWorkers: 2,
      });
      expect(updated.status).toBe(200);

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          dispatcher: Steward["dispatcher"];
          sql: <T>(strings: TemplateStringsArray, ...vals: unknown[]) => T[];
        };

        // autoFanout=true, route: with 4 members -> refused (auto cap is 3).
        const routeFour = await inst.dispatcher.spawnCommittee({
          topic: "Route 4",
          prompt: "Check",
          repoRef: "core",
          newTitle: "Route 4",
          members: [
            { memberId: "m1", lens: "1" },
            { memberId: "m2", lens: "2" },
            { memberId: "m3", lens: "3" },
            { memberId: "m4", lens: "4" },
          ],
          ownerRoleId: "role_s2",
          fromRoleSession: true,
          routeRepoId: "repo-core",
          provenance: "route:rt_s2",
          cmdId: "cmt-s2-route-4",
        });
        expect(routeFour.kind).toBe("refused");
        if (routeFour.kind === "refused") {
          expect(routeFour.code).toBe("member_limit_exceeded");
        }

        // autoFanout=true, maxConcurrentWorkers=2 -> route: 3-member committee refused by role_concurrency_exceeded!
        const routeThreeOverCap = await inst.dispatcher.spawnCommittee({
          topic: "Route 3 over cap 2",
          prompt: "Check",
          repoRef: "core",
          newTitle: "Route 3",
          members: [
            { memberId: "m1", lens: "1" },
            { memberId: "m2", lens: "2" },
            { memberId: "m3", lens: "3" },
          ],
          ownerRoleId: "role_s2",
          fromRoleSession: true,
          routeRepoId: "repo-core",
          provenance: "route:rt_s2",
          cmdId: "cmt-s2-route-3-cap",
        });
        expect(routeThreeOverCap.kind).toBe("refused");
        if (routeThreeOverCap.kind === "refused") {
          expect(routeThreeOverCap.code).toBe("role_concurrency_exceeded");
        }

        // route: 2-member committee fits inside cap=2 -> ALLOWED!
        const routeTwoOk = await inst.dispatcher.spawnCommittee({
          topic: "Route 2 ok",
          prompt: "Check",
          repoRef: "core",
          newTitle: "Route 2",
          members: [
            { memberId: "m1", lens: "1" },
            { memberId: "m2", lens: "2" },
          ],
          ownerRoleId: "role_s2",
          fromRoleSession: true,
          routeRepoId: "repo-core",
          provenance: "route:rt_s2",
          cmdId: "cmt-s2-route-2-ok",
        });
        expect(routeTwoOk.kind).toBe("spawned");
        expect(inst.ledger.workers.activeCountForRole("role_s2")).toBe(2);

        // Single start_worker now exceeds cap=2 -> refused!
        const thirdWorker = await inst.dispatcher.startWorker({
          prompt: "Extra worker",
          repoRef: "core",
          newTitle: "Extra",
          mode: "readonly",
          ownerRoleId: "role_s2",
          fromRoleSession: true,
          provenance: "user:msg-extra",
          cmdId: "sw-s2-extra",
        });
        expect(thirdWorker.kind).toBe("refused");

        // Gate-held idle worker (`gateStatus='pending_review'`) STILL counts toward activeCountForRole!
        const gateThread = inst.ledger.threads.create({ title: "Gate Held", goal: "Gate", ownerRoleId: "role_s2" });
        inst.ledger.workers.register({
          workerId: "w_gate_held",
          threadId: gateThread.threadId,
          deviceId: mac.deviceId,
          repoId: "repo-core",
          agent: "pi",
          mode: "write",
          cmdId: "cmd-gate-held",
        });
        inst.sql`UPDATE sh_worker SET state = 'idle', gateStatus = 'pending_review' WHERE workerId = 'w_gate_held'`;
        expect(inst.ledger.workers.activeCountForRole("role_s2")).toBe(3);
      });
    } finally {
      mac.close();
    }
  });

  it("aggregates roleWorkerTokensToday(), migrates when Thread changes ownerRoleId, and NEVER blocks dispatch regardless of Worker token volume", async () => {
    const mac = await pairFakeConnector("mac-s2-tok", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    mac.agents = ["pi", "codex"];
    await mac.connect();

    try {
      let threadId = "";
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          dispatcher: Steward["dispatcher"];
          sql: <T>(strings: TemplateStringsArray, ...vals: unknown[]) => T[];
        };
        inst.ledger.roles.upsert({
          roleId: "role_alpha",
          slug: "alpha",
          name: "Alpha",
          soulText: "Alpha charter",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
          dailyTokenCap: 1000, // Steward token cap only (ADR-0024); must NOT cap Worker tokens!
        });
        inst.ledger.roles.upsert({
          roleId: "role_beta",
          slug: "beta",
          name: "Beta",
          soulText: "Beta charter",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        });
        const t = inst.ledger.threads.create({
          title: "Token Thread",
          goal: "Track worker tokens",
          ownerRoleId: "role_alpha",
        });
        threadId = t.threadId;

        const nowMs = Date.now();
        inst.ledger.telemetry.recordWorkerSettled({
          workerId: "w_tok_1",
          seq: 1,
          at: nowMs,
          threadId,
          deviceId: mac.deviceId,
          repoId: "repo-core",
          agent: "pi",
          outcome: "reported",
          event: {
            usage: {
              tokens: { input: 500_000_000, output: 123_456_789 },
              cost: 99.5,
            },
          },
        });

        const before = inst.ledger.telemetry.roleWorkerTokensToday(nowMs);
        expect(before.get("role_alpha")).toBe(623_456_789);
        expect(before.get("role_beta") ?? 0).toBe(0);

        // Even with > 600M Worker tokens today (far above dailyTokenCap=1000), dispatching still succeeds!
        const sw = await inst.dispatcher.startWorker({
          prompt: "Still allowed despite huge worker tokens",
          repoRef: "core",
          threadId,
          mode: "readonly",
          ownerRoleId: "role_alpha",
          fromRoleSession: true,
          provenance: "user:msg-tok-ok",
          cmdId: "sw-tok-ok",
        });
        expect(sw.kind).toBe("dispatched");

        // Reassign Thread ownerRoleId -> role_beta; telemetry migrates dynamically via JOIN!
        inst.sql`UPDATE sh_thread SET ownerRoleId = 'role_beta' WHERE threadId = ${threadId}`;
        const after = inst.ledger.telemetry.roleWorkerTokensToday(nowMs);
        expect(after.get("role_alpha") ?? 0).toBe(0);
        expect(after.get("role_beta")).toBe(623_456_789);
      });

      const web = await browser();
      const cp = await web.getJson<{
        roles: Array<{ roleId: string; todayWorkerTokens: number }>;
      }>("roles");
      expect(cp.data.roles.find((r) => r.roleId === "role_alpha")?.todayWorkerTokens).toBe(0);
      expect(cp.data.roles.find((r) => r.roleId === "role_beta")?.todayWorkerTokens).toBe(623_456_789);
    } finally {
      mac.close();
    }
  });

  it("allows follow-up resume into an already-running worker at maxConcurrentWorkers=1 (S3) and excludes gate verifier from activeCountForRole", async () => {
    const mac = await pairFakeConnector("mac-fanout-s3-cap", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    mac.agents = ["pi", "codex"];
    await mac.connect();

    try {
      let thread1Id = "";
      let worker1Id = "";

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          dispatcher: Steward["dispatcher"];
        };
        inst.ledger.roles.upsert({
          roleId: "role_cap1",
          slug: "cap1",
          name: "Cap 1 Role",
          soulText: "One concurrent worker max",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
          maxConcurrentWorkers: 1,
        });
        const first = await inst.dispatcher.startWorker({
          newTitle: "Cap1 Primary",
          repoRef: "core",
          mode: "readonly",
          prompt: "Start primary",
          ownerRoleId: "role_cap1",
          fromRoleSession: true,
          provenance: "user:cap1-1",
          cmdId: "cmd-cap1-1",
        });
        expect(first.kind).toBe("dispatched");
        if (first.kind !== "dispatched") return;
        thread1Id = first.threadId;
        worker1Id = first.workerId;
      });

      // Mark worker1 running with a live sessionId (simulating Connector started event).
      await mac.emit("started", worker1Id, { sessionId: "sess-cap1-1", cwd: "/tmp/repo-core" });
      let running = false;
      for (let i = 0; i < 60; i++) {
        await runInDurableObject(ownerStub(), (raw: Steward) => {
          const inst = raw as unknown as { ledger: Steward["ledger"] };
          inst.ledger.applyPendingEvents();
          const w = inst.ledger.workers.get(worker1Id);
          running = w?.state === "running" && w.sessionId === "sess-cap1-1";
        });
        if (running) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(running).toBe(true);

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          dispatcher: Steward["dispatcher"];
        };
        expect(inst.ledger.workers.activeCountForRole("role_cap1")).toBe(1);

        // S3: Follow-up on the SAME running thread resumes `worker1Id` (`intent: "after"`) -> ALLOWED!
        const followUp = await inst.dispatcher.startWorker({
          threadId: thread1Id,
          repoRef: "core",
          mode: "readonly",
          prompt: "Follow-up on running session",
          ownerRoleId: "role_cap1",
          fromRoleSession: true,
          provenance: "user:cap1-followup",
          cmdId: "cmd-cap1-followup",
        });
        expect(followUp.kind).toBe("dispatched");
        if (followUp.kind === "dispatched") {
          expect(followUp.continuation?.action).toBe("resume");
          expect(followUp.workerId).toBe(worker1Id);
        }

        // Starting a NEW thread while `worker1Id` is running -> REFUSED (1 + 1 > 1)!
        const secondThread = await inst.dispatcher.startWorker({
          newTitle: "Cap1 Second Thread",
          repoRef: "core",
          mode: "readonly",
          prompt: "Should be blocked by cap 1",
          ownerRoleId: "role_cap1",
          fromRoleSession: true,
          provenance: "user:cap1-second",
          cmdId: "cmd-cap1-second",
        });
        expect(secondThread.kind).toBe("refused");

        // SOL-M6: Adding an internal sh_gate_review verifier for a gated builder does NOT double-count activeCountForRole.
        inst.ledger.workers.setGateState(worker1Id, { gateStatus: "pending_review" });
        inst.ledger.workers.register({
          workerId: "w_gate_ver_cap1",
          threadId: thread1Id,
          deviceId: mac.deviceId,
          repoId: "repo-core",
          agent: "codex",
          mode: "readonly",
          workerRelation: "sibling",
        });
        inst.ledger.qualityGates.createReview({
          reviewId: "rev_cap1_1",
          threadId: thread1Id,
          builderWorkerId: worker1Id,
          builderSeq: 1,
          verifierWorkerId: "w_gate_ver_cap1",
          round: 1,
        });
        expect(inst.ledger.workers.activeCountForRole("role_cap1")).toBe(1);
      });
    } finally {
      mac.close();
    }
  });
});
