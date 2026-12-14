// ADR-0027 Stage 3 tests: `launch_plan` Role suggestions with target-bound `planTargetToken`,
// atomic fail-closed approval (blocking edge, pinnedRepoId drift, machine offline, machine
// capacity, skill_changed, maxConcurrentWorkers, inScope overlap, idempotent replay),
// committee-to-plan shortcut (`POST /app/api/fanouts/draft-plan`, `draftOnly` write tool blocks,
// `addressesFindings` handoff wrapping, `fromExternalRoute` flag), and `route:` dispatch_plan block.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
  webLogin,
} from "./helpers.ts";

const BASE = `${"https"}://example.com`;

type CmdFrame = { kind: string; args: Record<string, unknown> };
const cmdsOf = (mac: { cmds: Array<Record<string, unknown>> }, kind: string): CmdFrame[] =>
  mac.cmds
    .filter((c) => c.kind === kind)
    .map((c) => ({ kind: String(c.kind), args: (c.args ?? {}) as Record<string, unknown> }));

async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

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

describe("ADR-0027 Stage 3: launch_plan target-bound approval, committee-to-plan shortcut, and draftOnly guards", () => {
  it("validates launch_plan atomic fail-closed gates (deps, pinnedRepoId, offline, capacity, skill_changed, role cap) with zero partial dispatch and idempotent accept", async () => {
    const mac = await pairFakeConnector("mac-s3-plan", {
      autorun: false,
      repos: [
        { repoId: "repo-api", name: "api", remote: "git@github.com:acme/api.git" },
        { repoId: "repo-web", name: "web", remote: "git@github.com:acme/web.git" },
      ],
    });
    mac.agents = ["pi", "codex"];
    await mac.connect();

    try {
      let threadId = "";
      let upThreadId = "";
      let skillId = "";
      let skillSha = "";

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        const sk = inst.ledger.roleSkills.upsert({
          slug: "plan-guard",
          name: "Plan Guard",
          description: "Enforce clean module seams",
          markdown: "# Plan Guard V1\nPLAN_SKILL_V1\n",
        });
        skillId = sk.skillId;
        skillSha = sk.sha256;
        inst.ledger.roles.upsert({
          roleId: "role_plan",
          slug: "planner",
          name: "Planner",
          soulText: "Plan bounded parallel implementations.",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        });
        inst.ledger.roleSkills.setBindings("role_plan", [
          { skillId, attachMode: "on_demand", priority: 10 },
        ]);
        upThreadId = inst.ledger.threads.create({ title: "Upstream Blocker", goal: "Blocker" }).threadId;
        threadId = inst.ledger.threads.create({
          title: "Plan Target Thread",
          goal: "Ship API + tests in parallel",
          ownerRoleId: "role_plan",
          pinnedRepoId: "repo-api",
        }).threadId;
      });

      const web = await browser();

      // 1. Overlapping `inScope` in suggest_role_action(launch_plan) must be refused at suggest time!
      await scriptModel(
        fauxAssistantMessage(
          [
            fauxToolCall("suggest_role_action", {
              dedupeKey: "plan:overlap",
              severity: "warn",
              title: "Overlapping split",
              rationale: "Should fail validation",
              threadId,
              proposedAction: {
                kind: "launch_plan",
                topology: "split",
                repoRef: "api",
                threadId,
                legs: [
                  { legId: "a", prompt: "Edit src/auth", contract: { inScope: ["src/auth/"] } },
                  { legId: "b", prompt: "Edit src/auth/login.ts", contract: { inScope: ["src/auth/login.ts"] } },
                ],
              },
            }),
            fauxToolCall("suggest_role_action", {
              dedupeKey: "plan:valid-split",
              severity: "warn",
              title: "Parallel auth + tests split",
              rationale: "Disjoint scopes ready for approval",
              threadId,
              proposedAction: {
                kind: "launch_plan",
                topology: "split",
                repoRef: "api",
                threadId,
                legs: [
                  { legId: "auth", prompt: "Implement auth handler", skillSlugs: ["plan-guard"], contract: { inScope: ["src/auth/"] } },
                  { legId: "tests", prompt: "Add auth unit tests", contract: { inScope: ["test/auth/"] } },
                ],
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Submitted valid launch_plan suggestion.")]),
      );
      expect(
        (await web.post("messages", { id: "s3-plan-msg-01", roleId: "role_plan", text: "Draft a split plan." })).status,
      ).toBe(202);
      await waitRunsSettled();

      // Verify only the valid suggestion persisted, with stamped `planTargetToken` and live status.
      const cp = await web.getJson<{
        suggestionsByRole: Record<
          string,
          Array<{
            suggestionId: string;
            dedupeKey: string;
            createdAt: number;
            actionSummary: { kind: string; summary: string } | null;
            launchPlan?: { ready: boolean; planTargetToken: string | null; legs: Array<{ legId: string }> };
          }>
        >;
      }>("roles");
      const sugs = cp.data.suggestionsByRole.role_plan ?? [];
      expect(sugs).toHaveLength(1);
      const sug = sugs[0]!;
      expect(sug.dedupeKey).toBe("plan:valid-split");
      expect(sug.launchPlan?.ready).toBe(true);
      const token = sug.launchPlan!.planTargetToken!;
      expect(token).toMatch(/^lpt_[0-9a-f]{32}$/);

      // Gate A: Missing or wrong planTargetToken -> 409 plan_target_changed, 0 commands!
      const badTok = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-badtok-01",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: "lpt_00000000000000000000000000000000",
      });
      expect(badTok.status).toBe(409);
      expect(((await badTok.json()) as { error: string }).error).toBe("plan_target_changed");
      expect(cmdsOf(mac, "start_worker")).toHaveLength(0);

      // Gate B: Add blocking dependency edge after suggestion creation -> 409 blocked_by_dependencies, 0 commands!
      let depEdgeId = "";
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        depEdgeId = inst.ledger.deps.add({
          threadId,
          dependsOnThreadId: upThreadId,
          satisfyOn: "report_done",
          createdBy: "user:test",
        }).edgeId;
      });
      const depBlocked = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-depblk-01",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: token,
      });
      expect(depBlocked.status).toBe(409);
      expect(((await depBlocked.json()) as { error: string }).error).toBe("blocked_by_dependencies");
      expect(cmdsOf(mac, "start_worker")).toHaveLength(0);
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        (raw as unknown as { ledger: Steward["ledger"] }).ledger.deps.remove(depEdgeId, "user:test");
      });

      // Gate C: Change Thread pinnedRepoId -> 409 plan_target_changed, 0 commands!
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] };
        inst.sql`UPDATE sh_thread SET pinnedRepoId = 'repo-web' WHERE threadId = ${threadId}`;
      });
      const pinDrift = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-pindrift-01",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: token,
      });
      expect(pinDrift.status).toBe(409);
      expect(((await pinDrift.json()) as { error: string }).error).toBe("plan_target_changed");
      expect(cmdsOf(mac, "start_worker")).toHaveLength(0);
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] };
        inst.sql`UPDATE sh_thread SET pinnedRepoId = 'repo-api' WHERE threadId = ${threadId}`;
      });

      // Gate D: Edit managed skill -> 409 skill_changed, 0 commands!
      let skillShaV2 = "";
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        skillShaV2 = inst.ledger.roleSkills.upsert({
          skillId,
          slug: "plan-guard",
          name: "Plan Guard",
          description: "Enforce clean module seams",
          markdown: "# Plan Guard V2\nPLAN_SKILL_V2_MODIFIED\n",
          expectedSha256: skillSha,
        }).sha256;
      });
      const skDrift = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-skdrift-01",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: token,
      });
      expect(skDrift.status).toBe(409);
      expect(((await skDrift.json()) as { error: string }).error).toBe("skill_changed");
      expect(cmdsOf(mac, "start_worker")).toHaveLength(0);
      // Restore skill V1
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        inst.ledger.roleSkills.upsert({
          skillId,
          slug: "plan-guard",
          name: "Plan Guard",
          description: "Enforce clean module seams",
          markdown: "# Plan Guard V1\nPLAN_SKILL_V1\n",
          expectedSha256: skillShaV2,
        });
      });

      // Gate E: Role maxConcurrentWorkers = 1 (< 2 legs) -> 409 role_concurrency_exceeded, 0 commands!
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] };
        inst.sql`UPDATE sh_resident_role SET maxConcurrentWorkers = 1 WHERE roleId = 'role_plan'`;
      });
      const roleCap = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-rolecap-01",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: token,
      });
      expect(roleCap.status).toBe(409);
      expect(((await roleCap.json()) as { error: string }).error).toBe("role_concurrency_exceeded");
      expect(cmdsOf(mac, "start_worker")).toHaveLength(0);
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] };
        inst.sql`UPDATE sh_resident_role SET maxConcurrentWorkers = NULL WHERE roleId = 'role_plan'`;
      });

      // Gate F: Machine capacity full (maxWorkers=1 < 2 legs) -> 409 capacity_exceeded, 0 commands!
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] };
        inst.sql`UPDATE sh_machine SET maxWorkers = 1 WHERE deviceId = ${mac.deviceId}`;
      });
      const macCap = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-maccap-01",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: token,
      });
      expect(macCap.status).toBe(409);
      expect(((await macCap.json()) as { error: string }).error).toBe("capacity_exceeded");
      expect(cmdsOf(mac, "start_worker")).toHaveLength(0);
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] };
        inst.sql`UPDATE sh_machine SET maxWorkers = 4 WHERE deviceId = ${mac.deviceId}`;
      });

      // Gate G: Machine offline -> 409 machine_offline, 0 commands AND 0 offline queue rows!
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] };
        inst.sql`UPDATE sh_machine SET online = 0 WHERE deviceId = ${mac.deviceId}`;
      });
      const offlineRes = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-offline-01",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: token,
      });
      expect(offlineRes.status).toBe(409);
      expect(((await offlineRes.json()) as { error: string }).error).toBe("machine_offline");
      expect(cmdsOf(mac, "start_worker")).toHaveLength(0);
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] };
        expect(inst.sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_offline_dispatch`[0]!.n).toBe(0);
        inst.sql`UPDATE sh_machine SET online = 1 WHERE deviceId = ${mac.deviceId}`;
      });

      // Happy path: Accept with valid token -> dispatches both write legs with skill markdown!
      const okRes = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-ok-01",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: token,
      });
      expect(okRes.status).toBe(200);
      await mac.waitForCmds(2);
      const writeCmds = cmdsOf(mac, "start_worker");
      expect(writeCmds).toHaveLength(2);
      expect(writeCmds.every((c) => c.args.mode === "write" && c.args.repoId === "repo-api")).toBe(true);
      expect(writeCmds.some((c) => String(c.args.prompt).includes("PLAN_SKILL_V1"))).toBe(true);

      // Idempotent replay with SAME request id returns 200 without dispatching duplicate workers.
      const replayRes = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-ok-01",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: token,
      });
      expect(replayRes.status).toBe(200);
      expect(cmdsOf(mac, "start_worker")).toHaveLength(2);

      // Re-accepting with NEW request id -> 409 suggestion_not_open.
      const dupRes = await web.post("roles/role_plan/suggestions", {
        id: "s3-acc-ok-02",
        action: "accept",
        suggestionId: sug.suggestionId,
        expectedCreatedAt: sug.createdAt,
        planTargetToken: token,
      });
      expect(dupRes.status).toBe(409);
    } finally {
      mac.close();
    }
  });

  it("enforces committee-to-plan shortcut, draftOnly write-tool blocks, addressesFindings handoff wrapping, dedupeKey, external-route badge, and route: dispatch_plan refusal", async () => {
    const mac = await pairFakeConnector("mac-s3-shortcut", {
      autorun: false,
      repos: [
        { repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" },
        { repoId: "repo-other", name: "other", remote: "git@github.com:acme/other.git" },
      ],
    });
    mac.agents = ["pi", "codex"];
    await mac.connect();

    try {
      let roleThreadId = "";
      let otherThreadId = "";
      let completedCmtId = "";
      let runningCmtId = "";
      let homeCmtId = "";
      let findingRef = "";

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          dispatcher: Steward["dispatcher"];
          configureInboundSource: (source: "github" | "gitlab", secret: string, token: string | null) => Promise<void>;
        };
        await inst.configureInboundSource("github", "gh-s3-secret", null);

        inst.ledger.roles.upsert({
          roleId: "role_sec",
          slug: "sec",
          name: "Security Lead",
          soulText: "Audit and propose remediation plans.",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
          autoFanout: true,
        });
        inst.ledger.inboundRoutes.upsert({
          routeId: "rt_s3",
          source: "github",
          repoId: "repo-core",
          repoPattern: "acme/core",
          eventTypes: ["pull_request.opened"],
          targetRoleId: "role_sec",
          threadStrategy: "role_home",
          priority: 100,
          enabled: true,
        });

        roleThreadId = inst.ledger.threads.create({ title: "Sec Audit", goal: "Audit core", ownerRoleId: "role_sec" }).threadId;
        otherThreadId = inst.ledger.threads.create({ title: "Unrelated", goal: "Other", ownerRoleId: "role_sec" }).threadId;
        const homeThreadId = inst.ledger.threads.create({ title: "Home Cmt", goal: "Home" }).threadId;

        // Spawn a route:-originated committee on roleThreadId, complete it with structured finding!
        const c1 = await inst.dispatcher.spawnCommittee({
          topic: "PR #99 Security Audit",
          prompt: "Audit PR #99",
          repoRef: "core",
          threadId: roleThreadId,
          members: [
            { memberId: "auth", lens: "Audit auth" },
            { memberId: "sql", lens: "Audit SQL" },
          ],
          ownerRoleId: "role_sec",
          fromRoleSession: true,
          routeRepoId: "repo-core",
          provenance: "route:rt_s3",
          cmdId: "cmt-s3-done",
        });
        if (c1.kind !== "spawned") throw new Error("expected c1 spawned");
        completedCmtId = c1.committeeId;

        // Also create a Home-owned completed committee and a running Role committee for negative checks.
        const cHome = await inst.dispatcher.spawnCommittee({
          topic: "Home Audit",
          prompt: "Audit",
          repoRef: "core",
          threadId: homeThreadId,
          provenance: "user:home-1",
          cmdId: "cmt-s3-home",
        });
        if (cHome.kind !== "spawned") throw new Error("expected cHome spawned");
        homeCmtId = cHome.committeeId;

        const cRun = await inst.dispatcher.spawnCommittee({
          topic: "Still Running",
          prompt: "Audit",
          repoRef: "core",
          threadId: otherThreadId,
          ownerRoleId: "role_sec",
          fromRoleSession: true,
          provenance: "user:run-1",
          cmdId: "cmt-s3-running",
        });
        if (cRun.kind !== "spawned") throw new Error("expected cRun spawned");
        runningCmtId = cRun.committeeId;
      });

      // Settle completedCmtId & homeCmtId members with JSON finding!
      await mac.waitForCmds(6);
      let c1Workers: string[] = [];
      let homeWorkers: string[] = [];
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        c1Workers = inst.ledger.committees.get(completedCmtId)!.memberWorkerIds;
        homeWorkers = inst.ledger.committees.get(homeCmtId)!.memberWorkerIds;
      });
      await mac.emit("started", c1Workers[0]!, { sessionId: "s-c1-0", cwd: "/tmp/repo-core" });
      await mac.emit("report", c1Workers[0]!, {
        status: "done",
        summary: "Auth bypass on fallback route",
        answer: '```json\n{"findings":[{"title":"Auth bypass on fallback","severity":"blocker","detail":"FINDING_DETAIL_TOKEN_99 in auth.ts:42"}]}\n```',
      });
      await mac.emit("settled", c1Workers[0]!, { outcome: "reported" });
      await mac.emit("started", c1Workers[1]!, { sessionId: "s-c1-1", cwd: "/tmp/repo-core" });
      await mac.emit("report", c1Workers[1]!, { status: "done", summary: "SQL clean" });
      await mac.emit("settled", c1Workers[1]!, { outcome: "reported" });

      for (const wid of homeWorkers) {
        await mac.emit("started", wid, { sessionId: `s-${wid}`, cwd: "/tmp/repo-core" });
        await mac.emit("report", wid, { status: "done", summary: "Home done" });
        await mac.emit("settled", wid, { outcome: "reported" });
      }
      let bothCompleted = false;
      for (let i = 0; i < 60; i++) {
        await runInDurableObject(ownerStub(), async (raw: Steward) => {
          const inst = raw as unknown as { ledger: Steward["ledger"] };
          inst.ledger.applyPendingEvents();
          bothCompleted =
            inst.ledger.committees.get(completedCmtId)?.status === "completed" &&
            inst.ledger.committees.get(homeCmtId)?.status === "completed";
        });
        if (bothCompleted) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(bothCompleted).toBe(true);

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        const art = inst.ledger.artifacts.latestForWorker(c1Workers[0]!, "diagnosis")!;
        expect(art).toBeTruthy();
        findingRef = `${art.artifactId}#0`;
      });

      const web = await browser();
      const cmdsBeforeDraft = cmdsOf(mac, "start_worker").length;

      // 1. `POST /app/api/fanouts/draft-plan` on Home-owned committee -> 409 role_required!
      const homeDraftRes = await web.post("fanouts/draft-plan", { id: "draft-home-01", committeeId: homeCmtId });
      expect(homeDraftRes.status).toBe(409);
      expect(((await homeDraftRes.json()) as { error: string }).error).toBe("role_required");

      // 2. `POST /app/api/fanouts/draft-plan` on running committee -> 409 committee_not_completed!
      const runDraftRes = await web.post("fanouts/draft-plan", { id: "draft-run-01", committeeId: runningCmtId });
      expect(runDraftRes.status).toBe(409);
      expect(((await runDraftRes.json()) as { error: string }).error).toBe("committee_not_completed");

      // 3. `POST /app/api/fanouts/draft-plan` on Role-owned completed committee -> 202 draftOnly turn!
      //    Inside that draftOnly turn:
      //    - write start_worker -> BLOCKED
      //    - dispatch_plan -> BLOCKED
      //    - send_to_worker -> BLOCKED
      //    - invalid sourceCommitteeId (running, cross-thread, repo outside set, dangling finding) -> REFUSED
      //    - valid suggest_role_action(launch_plan, sourceCommitteeId, addressesFindings) -> SUCCEEDS!
      await scriptModel(
        fauxAssistantMessage(
          [
            fauxToolCall("start_worker", { prompt: "Sneak write", repoRef: "core", threadId: roleThreadId, mode: "write", basis: "user_explicit" }),
            fauxToolCall("dispatch_plan", {
              topology: "split", repoRef: "core", threadId: roleThreadId, basis: "user_explicit",
              legs: [
                { legId: "l1", prompt: "x", contract: { inScope: ["a/"] } },
                { legId: "l2", prompt: "y", contract: { inScope: ["b/"] } },
              ],
            }),
            fauxToolCall("send_to_worker", { workerId: c1Workers[0]!, text: "hello", basis: "user_explicit" }),
            // Invalid sourceCommitteeId checks:
            fauxToolCall("suggest_role_action", {
              dedupeKey: "bad-running", severity: "warn", title: "Bad running", rationale: "r",
              proposedAction: {
                kind: "launch_plan", topology: "split", repoRef: "core", threadId: otherThreadId, sourceCommitteeId: runningCmtId,
                legs: [
                  { legId: "l1", prompt: "x", contract: { inScope: ["a/"] } },
                  { legId: "l2", prompt: "y", contract: { inScope: ["b/"] } },
                ],
              },
            }),
            fauxToolCall("suggest_role_action", {
              dedupeKey: "bad-thread", severity: "warn", title: "Bad thread", rationale: "r",
              proposedAction: {
                kind: "launch_plan", topology: "split", repoRef: "core", threadId: otherThreadId, sourceCommitteeId: completedCmtId,
                legs: [
                  { legId: "l1", prompt: "x", contract: { inScope: ["a/"] } },
                  { legId: "l2", prompt: "y", contract: { inScope: ["b/"] } },
                ],
              },
            }),
            fauxToolCall("suggest_role_action", {
              dedupeKey: "bad-repo", severity: "warn", title: "Bad repo", rationale: "r",
              proposedAction: {
                kind: "launch_plan", topology: "split", repoRef: "other", threadId: roleThreadId, sourceCommitteeId: completedCmtId,
                legs: [
                  { legId: "l1", prompt: "x", contract: { inScope: ["a/"] } },
                  { legId: "l2", prompt: "y", contract: { inScope: ["b/"] } },
                ],
              },
            }),
            fauxToolCall("suggest_role_action", {
              dedupeKey: "bad-finding", severity: "warn", title: "Bad finding", rationale: "r",
              proposedAction: {
                kind: "launch_plan", topology: "split", repoRef: "core", threadId: roleThreadId, sourceCommitteeId: completedCmtId,
                legs: [
                  { legId: "l1", prompt: "x", contract: { inScope: ["a/"] }, addressesFindings: ["art_notexist01#0"] },
                  { legId: "l2", prompt: "y", contract: { inScope: ["b/"] } },
                ],
              },
            }),
            // Valid suggestion (twice -> deduplicates on fanout-plan:<completedCmtId>!)
            fauxToolCall("suggest_role_action", {
              dedupeKey: "model-custom-key-1", severity: "warn", title: "Fix auth bypass from committee", rationale: "Remediation plan",
              proposedAction: {
                kind: "launch_plan", topology: "split", repoRef: "core", threadId: roleThreadId, sourceCommitteeId: completedCmtId,
                legs: [
                  { legId: "fix-auth", prompt: "Patch fallback auth check", contract: { inScope: ["src/auth/"] }, addressesFindings: [findingRef] },
                  { legId: "add-tests", prompt: "Add regression tests", contract: { inScope: ["test/auth/"] } },
                ],
              },
            }),
            fauxToolCall("suggest_role_action", {
              dedupeKey: "model-custom-key-2", severity: "warn", title: "Fix auth bypass v2", rationale: "Refreshed",
              proposedAction: {
                kind: "launch_plan", topology: "split", repoRef: "core", threadId: roleThreadId, sourceCommitteeId: completedCmtId,
                legs: [
                  { legId: "fix-auth", prompt: "Patch fallback auth check v2", contract: { inScope: ["src/auth/"] }, addressesFindings: [findingRef] },
                  { legId: "add-tests", prompt: "Add regression tests v2", contract: { inScope: ["test/auth/"] } },
                ],
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Drafted launch_plan suggestion safely.")]),
      );

      const okDraft = await web.post("fanouts/draft-plan", { id: "draft-role-01", committeeId: completedCmtId });
      expect(okDraft.status).toBe(202);
      await waitRunsSettled();

      // ZERO write commands or sends were dispatched during draftOnly turn!
      expect(cmdsOf(mac, "start_worker")).toHaveLength(cmdsBeforeDraft);
      expect(cmdsOf(mac, "send")).toHaveLength(0);

      // Verify exactly ONE deduplicated suggestion exists with `fromExternalRoute = true`!
      const cp = await web.getJson<{
        suggestionsByRole: Record<
          string,
          Array<{
            suggestionId: string;
            dedupeKey: string;
            createdAt: number;
            actionSummary: { summary: string } | null;
            launchPlan?: { ready: boolean; fromExternalRoute: boolean; planTargetToken: string | null };
          }>
        >;
      }>("roles");
      const sugs = cp.data.suggestionsByRole.role_sec ?? [];
      expect(sugs).toHaveLength(1);
      const planSug = sugs[0]!;
      expect(planSug.dedupeKey).toBe(`fanout-plan:${completedCmtId}`);
      expect(planSug.launchPlan?.fromExternalRoute).toBe(true);
      expect(planSug.actionSummary?.summary).toContain("含外部事件内容");

      // Calling draft-plan again while pending returns `alreadyPending: true` (200).
      const dupDraft = await web.post("fanouts/draft-plan", { id: "draft-role-02", committeeId: completedCmtId });
      expect(dupDraft.status).toBe(200);
      expect(((await dupDraft.json()) as { alreadyPending: boolean }).alreadyPending).toBe(true);

      // Approve the committee-sourced plan -> verify leg prompt wraps finding in [PEER_AGENT_HANDOFF]!
      const acceptRes = await web.post("roles/role_sec/suggestions", {
        id: "draft-plan-accept-01",
        action: "accept",
        suggestionId: planSug.suggestionId,
        expectedCreatedAt: planSug.createdAt,
        planTargetToken: planSug.launchPlan!.planTargetToken!,
      });
      expect(acceptRes.status).toBe(200);
      await mac.waitForCmds(cmdsBeforeDraft + 2);
      const newStartCmds = cmdsOf(mac, "start_worker").slice(cmdsBeforeDraft);
      expect(newStartCmds).toHaveLength(2);
      const fixPrompt = newStartCmds.find((c) => String(c.args.prompt).includes("Patch fallback auth check"))!;
      expect(String(fixPrompt.args.prompt)).toContain("[PEER_AGENT_HANDOFF]");
      expect(String(fixPrompt.args.prompt)).toContain("FINDING_DETAIL_TOKEN_99");

      // 4. `route:` webhook turn directly calling `dispatch_plan` MUST STILL BE REFUSED!
      const beforeRouteCmds = cmdsOf(mac, "start_worker").length;
      await scriptModel(
        fauxAssistantMessage(
          [
            fauxToolCall("dispatch_plan", {
              topology: "split", repoRef: "core", newTitle: "Route Write Sneak", basis: "routine",
              legs: [
                { legId: "a", prompt: "x", contract: { inScope: ["a/"] } },
                { legId: "b", prompt: "y", contract: { inScope: ["b/"] } },
              ],
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Blocked route dispatch_plan.")]),
      );
      const ghBody = JSON.stringify({
        action: "opened",
        repository: { full_name: "acme/core" },
        pull_request: { number: 101, title: "Route block test", html_url: "https://github.com/acme/core/pull/101" },
      });
      const sig = await hmacSha256Hex("gh-s3-secret", ghBody);
      const whRes = await SELF.fetch(`${BASE}/owner/in/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "deliv-s3-route-01",
          "x-hub-signature-256": `sha256=${sig}`,
        },
        body: ghBody,
      });
      expect(whRes.status).toBe(202);
      await waitRunsSettled();
      expect(cmdsOf(mac, "start_worker")).toHaveLength(beforeRouteCmds);

      // 5. SOL-M1 + SOL-M9: Home `event` run with historical `user:` provenanceRef cannot launch `dispatch_plan`,
      // and late failure events on a cancelled committee create zero questions or wakes.
      let cancelSilenceThreadId = "";
      let cancelSilenceMemberId = "";
      await runInDurableObject(ownerStub(), async (instance: Steward) => {
        const internal = instance as unknown as {
          dispatcher: Steward["dispatcher"];
          ledger: Steward["ledger"];
        };
        const homeAutoRefused = await internal.dispatcher.dispatchPlan({
          topology: "split",
          repoRef: "core",
          newTitle: "Home Event Sneak",
          legs: [
            { legId: "a", prompt: "x", contract: { inScope: ["a/"] } },
            { legId: "b", prompt: "y", contract: { inScope: ["b/"] } },
          ],
          provenance: "user:old-msg-1",
          runKind: "event",
          operationId: "event:sneak",
          cmdId: "cmd-home-event-sneak",
        });
        expect(homeAutoRefused.kind).toBe("refused");

        const cmt2 = await internal.dispatcher.spawnCommittee({
          topic: "Cancel late-event silence",
          prompt: "Check silent cancel",
          repoRef: "core",
          newTitle: "Cancel silence check",
          members: [
            { memberId: "m1", lens: "Lens 1" },
            { memberId: "m2", lens: "Lens 2" },
          ],
          provenance: "user:cancel-silence",
          cmdId: "cmd-cancel-silence",
        });
        expect(cmt2.kind).toBe("spawned");
        if (cmt2.kind !== "spawned") return;
        const cancelled = await internal.dispatcher.cancelFanout({
          committeeId: cmt2.committeeId,
          provenance: "user:cancel-silence",
          cmdId: "cmd-cancel-silence-stop",
        });
        expect(cancelled.kind).toBe("cancelled");
        cancelSilenceThreadId = cmt2.threadId;
        cancelSilenceMemberId = cmt2.members[0]!.workerId;
      });
      await mac.emit("report", cancelSilenceMemberId, {
        status: "blocked",
        summary: "Late blocked after cancel",
        question: "Should not open question",
      });
      await mac.emit("settled", cancelSilenceMemberId, {
        outcome: "error",
        errorClass: "unknown",
      });
      await runInDurableObject(ownerStub(), (instance: Steward) => {
        const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
        ledger.applyPendingEvents();
        expect(ledger.questions.openForThread(cancelSilenceThreadId)).toBeNull();
      });

      // S1 + S2 regressions:
      // 1) Cancelling an un-enqueued committee worker (Phase-1 registered, no outbox row yet)
      //    settles it quietly via settleWithdrawnStart (idle, zero failure questions, zero bogus interrupt).
      // 2) Replaying `spawnCommittee` on a cancelled committee returns `refused`, NOT `spawned`.
      await runInDurableObject(ownerStub(), async (instance: Steward) => {
        const internal = instance as unknown as {
          ledger: Steward["ledger"];
          dispatcher: Steward["dispatcher"];
          sql: <T>(strings: TemplateStringsArray, ...vals: unknown[]) => T[];
        };
        const tQuiet = internal.ledger.threads.create({
          title: "Quiet cancel before enqueue",
          goal: "Verify S1/S2",
          repoIds: ["repo-core"],
        });
        internal.ledger.workers.register({
          workerId: "w_unenqueued_s1",
          threadId: tQuiet.threadId,
          deviceId: mac.deviceId,
          repoId: "repo-core",
          agent: "pi",
          mode: "readonly",
          cmdId: "cmd_s1_unenqueued",
          workerRelation: "sibling",
        });
        // Worker with cmdId=null (simulating unknown/async enqueue state) must fail-safe to
        // interruptWorker instead of silently assuming it was never enqueued.
        internal.ledger.workers.register({
          workerId: "w_unknown_cmd_s1",
          threadId: tQuiet.threadId,
          deviceId: mac.deviceId,
          repoId: "repo-core",
          agent: "pi",
          mode: "readonly",
          workerRelation: "sibling",
        });
        const cmtS1 = internal.ledger.committees.create({
          committeeId: "cmt_cmd_s1_replay",
          threadId: tQuiet.threadId,
          repoId: "repo-core",
          topic: "S1 quiet withdraw",
          memberWorkerIds: ["w_unenqueued_s1", "w_unknown_cmd_s1"],
          provenance: "user:s1-check",
        });
        const cancelS1 = await internal.dispatcher.cancelFanout({
          committeeId: cmtS1.committeeId,
          provenance: "user:s1-stop",
          cmdId: "cmd-s1-stop",
        });
        expect(cancelS1.kind).toBe("cancelled");
        const wAfter = internal.ledger.workers.get("w_unenqueued_s1");
        expect(wAfter?.state).toBe("idle");
        expect(wAfter?.lastOutcome).toBe("cancelled");
        expect(internal.ledger.questions.openForThread(tQuiet.threadId)).toBeNull();
        // Zero bogus `interrupt` commands enqueued in outbox for the deterministically un-enqueued worker!
        const intRows = internal.sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM outbox WHERE workerId = 'w_unenqueued_s1' AND kind = 'interrupt'
        `;
        expect(intRows[0]!.n).toBe(0);
        // Unknown-cmdId worker fails safe and DOES receive an `interrupt` command in outbox.
        const unknownIntRows = internal.sql<{ n: number }>`
          SELECT COUNT(*) AS n FROM outbox WHERE workerId = 'w_unknown_cmd_s1' AND kind = 'interrupt'
        `;
        expect(unknownIntRows[0]!.n).toBe(1);

        // S2: Replaying spawnCommittee with the same cmdId must NOT claim `spawned` for a cancelled committee!
        const replayCancelled = await internal.dispatcher.spawnCommittee({
          topic: "S1 quiet withdraw",
          prompt: "Replay after cancel",
          repoRef: "core",
          threadId: tQuiet.threadId,
          members: [
            { memberId: "m1", lens: "L1" },
            { memberId: "m2", lens: "L2" },
          ],
          provenance: "user:s1-check",
          cmdId: "cmd_s1_replay",
        });
        expect(replayCancelled.kind).toBe("refused");
      });
    } finally {
      mac.close();
    }
  });

  it("keeps the approved (stamped) machine across load reshuffles and reports explicit offline errors (UX-2)", async () => {
    const macA = await pairFakeConnector("mac-ux2-a", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    const macB = await pairFakeConnector("mac-ux2-b", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    macA.agents = ["pi"];
    macB.agents = ["pi"];
    await macA.connect();
    await macB.connect();
    try {
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          sql: <T>(strings: TemplateStringsArray, ...vals: unknown[]) => T[];
        };
        const { prepareLaunchPlanSuggestion, inspectLaunchPlanSuggestion } = await import("../src/fanout-plan-confirm.ts");
        inst.sql`UPDATE sh_machine SET maxWorkers = 4`;
        const role = inst.ledger.roles.upsert({
          roleId: "role_ux2",
          slug: "ux2",
          name: "UX2",
          soulText: "Sticky targets",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        });
        const threadId = inst.ledger.threads.create({ title: "UX2", goal: "Sticky", ownerRoleId: "role_ux2" }).threadId;
        const prepared = prepareLaunchPlanSuggestion(inst.ledger, role, {
          kind: "launch_plan",
          topology: "split",
          repoRef: "repo-core",
          threadId,
          legs: [
            { legId: "l1", prompt: "Edit src/a", contract: { inScope: ["src/a/"] } },
            { legId: "l2", prompt: "Edit src/b", contract: { inScope: ["src/b/"] } },
          ],
        });
        expect(prepared.ok).toBe(true);
        if (!prepared.ok) return;
        const stamped = prepared.stamped;
        const stampedDevices = (stamped.resolvedPlanSummary ?? []).map((l) => l.deviceId);
        // Spread across both machines when both are idle.
        expect(new Set(stampedDevices).size).toBe(2);

        // Load reshuffle: two running workers land on the machine that hosts l2.
        const l2Device = stampedDevices[1]!;
        for (const wid of ["w_ux2_busy_1", "w_ux2_busy_2"]) {
          inst.ledger.workers.register({
            workerId: wid,
            threadId,
            deviceId: l2Device,
            repoId: "repo-core",
            agent: "pi",
            mode: "readonly",
          });
        }
        inst.sql`UPDATE sh_worker SET state = 'running' WHERE workerId IN ('w_ux2_busy_1', 'w_ux2_busy_2')`;

        const live = inspectLaunchPlanSuggestion(inst.ledger, role, stamped, () => true);
        expect(live.ready).toBe(true);
        expect(live.planTargetToken).toBe(stamped.planTargetToken);

        // Approved machine for l2 goes offline -> explicit machine_offline (never silently re-targeted).
        const offline = inspectLaunchPlanSuggestion(inst.ledger, role, stamped, (dev) => dev !== l2Device);
        expect(offline.ready).toBe(false);
        expect(offline.code).toBe("machine_offline");
      });
    } finally {
      macA.close();
      macB.close();
    }
  });

  it("shows skill/target drift diffs and re-stamps stale cards without dispatching, then approves the fresh card (UX-3)", async () => {
    const macA = await pairFakeConnector("mac-ux3-a", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    const macB = await pairFakeConnector("mac-ux3-b", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    macA.agents = ["pi"];
    macB.agents = ["pi"];
    await macA.connect();
    await macB.connect();
    try {
      let skillId = "";
      let shaV1 = "";
      let planSugId = "";
      let workerSugId = "";
      let l2Device = "";
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          sql: <T>(strings: TemplateStringsArray, ...vals: unknown[]) => T[];
        };
        const { prepareLaunchPlanSuggestion } = await import("../src/fanout-plan-confirm.ts");
        inst.sql`UPDATE sh_machine SET maxWorkers = 4`;
        const sk = inst.ledger.roleSkills.upsert({
          slug: "ux3-guard",
          name: "UX3 Guard",
          description: "Guard rails",
          markdown: "# UX3 V1\nUX3_SKILL_V1\n",
        });
        skillId = sk.skillId;
        shaV1 = sk.sha256;
        const role = inst.ledger.roles.upsert({
          roleId: "role_ux3",
          slug: "ux3",
          name: "UX3",
          soulText: "Restamp flow",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        });
        inst.ledger.roleSkills.setBindings("role_ux3", [{ skillId, attachMode: "on_demand", priority: 10 }]);
        const threadId = inst.ledger.threads.create({ title: "UX3", goal: "Restamp", ownerRoleId: "role_ux3" }).threadId;
        const prepared = prepareLaunchPlanSuggestion(inst.ledger, role, {
          kind: "launch_plan",
          topology: "split",
          repoRef: "repo-core",
          threadId,
          legs: [
            { legId: "l1", prompt: "Edit src/a", skillSlugs: ["ux3-guard"], contract: { inScope: ["src/a/"] } },
            { legId: "l2", prompt: "Edit src/b", contract: { inScope: ["src/b/"] } },
          ],
        });
        if (!prepared.ok) throw new Error(prepared.reason);
        l2Device = prepared.stamped.resolvedPlanSummary!.find((l) => l.legId === "l2")!.deviceId;
        planSugId = inst.ledger.roleSuggestions.record({
          roleId: "role_ux3",
          dedupeKey: "ux3:plan",
          title: "UX3 plan",
          rationale: "Restamp me",
          threadId,
          proposedAction: prepared.stamped,
          provenance: "role:ux3",
        }).suggestion.suggestionId;
        workerSugId = inst.ledger.roleSuggestions.record({
          roleId: "role_ux3",
          dedupeKey: "ux3:worker",
          title: "UX3 worker",
          rationale: "Restamp me too",
          proposedAction: {
            kind: "start_worker",
            newTitle: "UX3 worker thread",
            repoRef: "repo-core",
            prompt: "Apply guard",
            mode: "readonly",
            skillSlugs: ["ux3-guard"],
            skillVersions: [{ slug: "ux3-guard", sha256: shaV1 }],
          },
          provenance: "role:ux3",
        }).suggestion.suggestionId;

        // Drift: skill V2 + the machine stamped for l2 goes offline.
        inst.ledger.roleSkills.upsert({
          skillId,
          slug: "ux3-guard",
          name: "UX3 Guard",
          description: "Guard rails v2",
          markdown: "# UX3 V2\nUX3_SKILL_V2\n",
          expectedSha256: shaV1,
        });
        inst.sql`UPDATE sh_machine SET online = 0 WHERE deviceId = ${l2Device}`;
      });

      const web = await browser();
      type Sug = {
        suggestionId: string;
        createdAt: number;
        launchPlan?: {
          ready: boolean;
          code: string | null;
          planTargetToken: string | null;
          changes?: Array<{ kind: string; legId?: string; slug?: string; field?: string; from: string | null; to: string | null }>;
          legs: Array<{ legId: string; deviceId: string }>;
        };
        skillDrift?: { restampable: boolean; changes: Array<{ slug: string; from: string | null; to: string | null }> };
      };
      const readSugs = async (): Promise<Sug[]> =>
        (await web.getJson<{ suggestionsByRole: Record<string, Sug[]> }>("roles")).data.suggestionsByRole.role_ux3 ?? [];

      let sugs = await readSugs();
      const planCard = sugs.find((s) => s.suggestionId === planSugId)!;
      expect(planCard.launchPlan?.ready).toBe(false);
      expect(planCard.launchPlan?.code).toBe("skill_changed");
      const skillChange = planCard.launchPlan?.changes?.find((c) => c.kind === "skill");
      expect(skillChange).toMatchObject({ legId: "l1", slug: "ux3-guard", from: shaV1.toLowerCase() });
      expect(skillChange?.to).not.toBe(shaV1.toLowerCase());
      const workerCard = sugs.find((s) => s.suggestionId === workerSugId)!;
      expect(workerCard.skillDrift?.restampable).toBe(true);
      expect(workerCard.skillDrift?.changes).toHaveLength(1);

      // Re-stamp the launch_plan card: zero dispatch, generation bumped, target + skill diffs returned.
      const cmdsBefore = cmdsOf(macA, "start_worker").length + cmdsOf(macB, "start_worker").length;
      const restamp = await web.post("roles/role_ux3/suggestions", {
        id: "ux3-restamp-plan-01",
        action: "restamp",
        suggestionId: planSugId,
        expectedCreatedAt: planCard.createdAt,
      });
      expect(restamp.status).toBe(200);
      const restampBody = (await restamp.json()) as {
        suggestion: { createdAt: number };
        changes: Array<{ kind: string; field?: string; legId?: string }>;
      };
      expect(restampBody.suggestion.createdAt).toBeGreaterThan(planCard.createdAt);
      expect(restampBody.changes.some((c) => c.kind === "skill")).toBe(true);
      expect(restampBody.changes.some((c) => c.kind === "target" && c.field === "deviceId" && c.legId === "l2")).toBe(true);
      expect(cmdsOf(macA, "start_worker").length + cmdsOf(macB, "start_worker").length).toBe(cmdsBefore);

      // Stale card (old generation) can no longer be approved.
      const stale = await web.post("roles/role_ux3/suggestions", {
        id: "ux3-accept-stale-01",
        action: "accept",
        suggestionId: planSugId,
        expectedCreatedAt: planCard.createdAt,
        planTargetToken: planCard.launchPlan?.planTargetToken ?? "lpt_00000000000000000000000000000000",
      });
      expect(stale.status).toBe(409);
      expect(((await stale.json()) as { error: string }).error).toBe("suggestion_stale");

      // Fresh card is ready, keeps l1 on its stamped machine, and moves l2 off the offline machine.
      sugs = await readSugs();
      const fresh = sugs.find((s) => s.suggestionId === planSugId)!;
      expect(fresh.launchPlan?.ready).toBe(true);
      expect(fresh.launchPlan?.legs.find((l) => l.legId === "l2")?.deviceId).not.toBe(l2Device);
      const approve = await web.post("roles/role_ux3/suggestions", {
        id: "ux3-accept-fresh-01",
        action: "accept",
        suggestionId: planSugId,
        expectedCreatedAt: fresh.createdAt,
        planTargetToken: fresh.launchPlan?.planTargetToken,
      });
      expect(approve.status).toBe(200);
      const onlineMac = l2Device === macA.deviceId ? macB : macA;
      await onlineMac.waitForCmds(2);
      const legPrompts = cmdsOf(onlineMac, "start_worker").map((c) => String(c.args.prompt));
      expect(legPrompts.some((p) => p.includes("UX3_SKILL_V2"))).toBe(true);
      expect(legPrompts.some((p) => p.includes("UX3_SKILL_V1"))).toBe(false);

      // start_worker card: restamp then approve.
      const workerRestamp = await web.post("roles/role_ux3/suggestions", {
        id: "ux3-restamp-worker-01",
        action: "restamp",
        suggestionId: workerSugId,
        expectedCreatedAt: workerCard.createdAt,
      });
      expect(workerRestamp.status).toBe(200);
      sugs = await readSugs();
      const freshWorker = sugs.find((s) => s.suggestionId === workerSugId)!;
      expect(freshWorker.skillDrift).toBeUndefined();
    } finally {
      macA.close();
      macB.close();
    }
  });
});
