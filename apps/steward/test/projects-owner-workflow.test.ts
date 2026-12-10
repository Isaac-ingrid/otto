// ADR-0025 Owner Workflow Slices 1–2 end-to-end & fault-injection regressions.
import { createHmac } from "node:crypto";
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ExportWorkerPatchReadResult } from "../src/connector-protocol.ts";
import type { EvidenceResult } from "../src/pr-evidence.ts";
import type { PrWatchService } from "../src/pr-watch.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, pairFakeConnector, resetLedgerState, webLogin } from "./helpers.ts";

const BASE = `${"https"}://example.com`;
const SERVER_AUTH = { "content-type": "application/json", Authorization: "Bearer test-server-key-not-a-secret" };
const httpsUrl = (host: string, path: string) => `${"https"}://${host}/${path}`;

beforeEach(async () => { await resetLedgerState(); await configureAndBind("ou_owner"); });

async function browser() {
  const cookie = await webLogin();
  const getJson = async <T>(path: string): Promise<T> =>
    (await (await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } })).json()) as T;
  const { csrf } = await getJson<{ csrf: string }>("workspace");
  const headers = { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf };
  const post = (path: string, body: unknown) =>
    SELF.fetch(`${BASE}/app/api/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { getJson, post };
}

describe("ADR-0025 Owner Workflow Slices 1–2: adversarial & fault-injection regressions", () => {
  it("blocks unrefreshed explicit pin swaps, exact-repoId name collisions, cross-machine export disconnects, offline stored Role profiles, and local /api/actions mismatches with zero table residue", async () => {
    const macDecoy = await pairFakeConnector("mac-decoy", {
      autorun: false,
      agents: ["pi"],
      repos: [
        { repoId: "repo-a", name: "svc-a", remote: "git@github.com:acme/a.git" },
        // Decoy repo whose `name` and `path` equal `"repo-target"` on `lastMachine` (Must Fix #3)
        { repoId: "repo-decoy", name: "repo-target", path: "repo-target", remote: "git@github.com:acme/decoy.git" },
      ],
    });
    const macTarget = await pairFakeConnector("mac-target", {
      autorun: false,
      agents: ["pi"],
      repos: [
        { repoId: "repo-b", name: "svc-b", remote: "git@github.com:acme/b.git" },
        { repoId: "repo-target", name: "real-target", path: "/srv/real", remote: "git@github.com:acme/target.git" },
      ],
    });
    const macOff = await pairFakeConnector("mac-off", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-b", name: "svc-b", remote: "git@github.com:acme/b.git" }],
    });
    await macDecoy.connect();
    await macTarget.connect();
    await macOff.connect();

    const { getJson, post } = await browser();
    let tSwapCard = "";
    let eSwapCard = "";
    let swapProviderMsgId = "";
    let tCollision = "";
    let eCollision = "";
    let tExportRace = "";
    let eExportRace = "";
    let tRoleOfflineProf = "";
    let sugOfflineProf = { id: "", ts: 0 };
    let tRoleTransferred = "";
    let roleLeadId = "";
    let roleOtherId = "";

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const roleLead = ledger.roles.upsert({
        slug: "wf-lead", name: "WF Lead", soulText: "Lead", scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });
      const roleOther = ledger.roles.upsert({
        slug: "wf-other", name: "WF Other", soulText: "Other", scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });
      roleLeadId = roleLead.roleId;
      roleOtherId = roleOther.roleId;

      ledger.profiles.upsert({
        profileId: "prof-off-only", label: "Offline Machine Builder", roleKind: "builder", notes: "Pinned to mac-off",
        deviceHint: "mac-off", agent: "pi", model: null, reasoningEffort: null, defaultMode: "write", fallbackProfiles: [], enabled: true,
      });
      ledger.profiles.upsert({
        profileId: "prof-on-target", label: "Online Target Builder", roleKind: "builder", notes: "Pinned to mac-target",
        deviceHint: "mac-target", agent: "pi", model: null, reasoningEffort: null, defaultMode: "write", fallbackProfiles: [], enabled: true,
      });
      const proj = ledger.projects.upsert({
        slug: "wf-proj", name: "WF Proj", repoIds: ["repo-a", "repo-b", "repo-target"], defaultProfileId: "prof-off-only",
      });

      const tUp = ledger.threads.create({ title: "WF Up", goal: "" }).threadId;
      tSwapCard = ledger.threads.create({ title: "Swap Card", goal: "Test swap", pinnedRepoId: "repo-a", projectId: proj.projectId }).threadId;
      // Remove defaultProfileId before creating non-profile cards so card dispatch uses standard routing
      ledger.projects.upsert({ projectId: proj.projectId, slug: "wf-proj", name: "WF Proj", repoIds: ["repo-a", "repo-b", "repo-target"], defaultProfileId: null });

      tCollision = ledger.threads.create({ title: "Collision Card", goal: "Exact ID", pinnedRepoId: "repo-target" }).threadId;
      ledger.threads.setLastMachine(tCollision, macDecoy.deviceId);

      tExportRace = ledger.threads.create({ title: "Export Disconnect", goal: "Cross-machine relay", pinnedRepoId: "repo-target" }).threadId;
      ledger.workers.register({
        workerId: "w_prev_branch", threadId: tExportRace, deviceId: macDecoy.deviceId, repoId: "repo-target",
        agent: "pi", mode: "write", cmdId: "c_prev",
      });
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      sql`UPDATE sh_worker SET state = 'stopped', branch = 'otto/w_prev_branch', worktreeStatus = 'active' WHERE workerId = 'w_prev_branch'`;

      const projProf = ledger.projects.upsert({
        slug: "wf-prof-proj", name: "WF Prof", repoIds: ["repo-b"], defaultProfileId: "prof-off-only",
      });
      // Temporarily mark macOff online at suggestion generation so `proposedAction.profileId = "prof-off-only"` is stored,
      // then switch project default to `prof-on-target` while `macOff` goes offline (Must Fix #2 profile divergence)!
      ledger.machines.setOnline(macOff.deviceId, true);
      tRoleOfflineProf = ledger.threads.create({
        title: "Role Stored Offline Profile", goal: "Test profile", pinnedRepoId: "repo-b", projectId: projProf.projectId, ownerRoleId: roleLeadId,
      }).threadId;
      tRoleTransferred = ledger.threads.create({
        title: "Role Transferred", goal: "Test transfer", pinnedRepoId: "repo-b", ownerRoleId: roleLeadId,
      }).threadId;

      eSwapCard = ledger.deps.add({ threadId: tSwapCard, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;
      eCollision = ledger.deps.add({ threadId: tCollision, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;
      eExportRace = ledger.deps.add({ threadId: tExportRace, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;
      const eRoleProf = ledger.deps.add({ threadId: tRoleOfflineProf, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;
      ledger.deps.add({ threadId: tRoleTransferred, dependsOnThreadId: tUp, createdBy: "user:1" });

      ledger.deps.satisfyByReportDone({ upstreamThreadId: tUp, satisfiedReason: "report:w_up:1" });
      await (instance as unknown as { projectsRuntime: { scanAndDeliverPendingReadySignals: () => Promise<number> } }).projectsRuntime.scanAndDeliverPendingReadySignals();
      await instance.deliverOutbound();

      macOff.close();
      ledger.machines.setOnline(macOff.deviceId, false);
      ledger.projects.upsert({
        projectId: projProf.projectId, slug: "wf-prof-proj", name: "WF Prof", repoIds: ["repo-b"], defaultProfileId: "prof-on-target",
      });
      ledger.threads.update(tRoleTransferred, { ownerRoleId: roleOtherId });

      swapProviderMsgId = String(ledger.outbound.row(`depready:${tSwapCard}:${eSwapCard}`)!.providerMsgId);
      const sProf = ledger.roleSuggestions.list(roleLeadId).find((s) => s.dedupeKey === `dep-ready:${tRoleOfflineProf}:${eRoleProf}`)!;
      expect(sProf.proposedAction).toMatchObject({ kind: "start_worker", profileId: "prof-off-only" });
      sugOfflineProf = { id: sProf.suggestionId, ts: sProf.createdAt };
    });

    // 1) Must Fix #1 & #4: Repin `tSwapCard` (`repo-a` -> `repo-b`), then test unrefreshed explicit `{ repoId: "repo-b", targetMode: "pinned" }`
    //    AND `repo-a -> repo-b -> repo-a` round-trip with stale token, plus local `POST /api/actions` error statuses!
    const wsBeforeSwap = await getJson<{ attention: Array<{ id: string; depReady?: { targetToken: string } }> }>("workspace");
    const staleTokenA = wsBeforeSwap.attention.find((a) => a.id === `depready:${tSwapCard}:${eSwapCard}`)!.depReady!.targetToken;

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.threads.update(tSwapCard, { pinnedRepoId: "repo-b" });
    });
    const unrefreshedExplicitSwap = await post("actions", {
      id: "act-explicit-swap-no-token", cardId: `depready:${tSwapCard}:${eSwapCard}`, action: "depready:start",
      repoId: "repo-b", targetMode: "pinned",
    });
    expect(unrefreshedExplicitSwap.status).toBe(409);
    expect(((await unrefreshedExplicitSwap.json()) as { error: string }).error).toBe("pinned_repo_changed");

    // Local `/api/actions` rejects partial payload (400) and unrefreshed pin swap (409) instead of returning 200!
    expect((await SELF.fetch(`${BASE}/api/actions`, {
      method: "POST", headers: SERVER_AUTH,
      body: JSON.stringify({ cardMsgId: swapProviderMsgId, action: "depready:start", repoId: "repo-b" }),
    })).status).toBe(400);
    const localStaleRes = await SELF.fetch(`${BASE}/api/actions`, {
      method: "POST", headers: SERVER_AUTH,
      body: JSON.stringify({ cardMsgId: swapProviderMsgId, action: "depready:start", repoId: "repo-b", targetMode: "pinned" }),
    });
    expect(localStaleRes.status).toBe(409);
    expect(((await localStaleRes.json()) as { error: string }).error).toBe("pinned_repo_changed");

    // Round-trip `repo-b -> repo-a` still rejects the old `staleTokenA` until refreshed!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.threads.update(tSwapCard, { pinnedRepoId: "repo-a" });
    });
    expect((await post("actions", {
      id: "act-roundtrip-stale-token", cardId: `depready:${tSwapCard}:${eSwapCard}`, action: "depready:start",
      repoId: "repo-a", targetMode: "pinned", targetToken: staleTokenA,
    })).status).toBe(409);

    // 2) Should Fix #4 & Must Fix #2 (Role stored offline profile + transferred Thread):
    const wsAfterTransfer = await getJson<{ depReadySuggestions: Array<{ threadId: string; executable: boolean }> }>("workspace");
    expect(wsAfterTransfer.depReadySuggestions.some((s) => s.threadId === tRoleTransferred)).toBe(false);
    expect(wsAfterTransfer.depReadySuggestions.find((s) => s.threadId === tRoleOfflineProf)?.executable).toBe(false);

    const rolesView = await getJson<{ suggestionsByRole: Record<string, Array<{ threadId: string; depReady?: { mode: string }; actionSummary: unknown }>> }>("roles");
    const transferredSugView = rolesView.suggestionsByRole[roleLeadId]!.find((s) => s.threadId === tRoleTransferred)!;
    expect(transferredSugView.depReady).toBeUndefined();
    expect(transferredSugView.actionSummary).toBeNull();
    const offlineProfView = rolesView.suggestionsByRole[roleLeadId]!.find((s) => s.threadId === tRoleOfflineProf)!;
    expect(offlineProfView.depReady?.mode).toBe("pinned_unavailable");

    const acceptOfflineProf = await post(`roles/${roleLeadId}/suggestions`, {
      id: "sug-accept-offline-prof", suggestionId: sugOfflineProf.id, action: "accept", expectedCreatedAt: sugOfflineProf.ts,
      repoId: "repo-b", targetMode: "pinned",
    });
    expect(acceptOfflineProf.status).toBe(409);
    expect(((await acceptOfflineProf.json()) as { error: string }).error).toBe("machine_offline");

    // 3) Must Fix #3: Exact `repoId` dispatch ignores `macDecoy`'s `{ repoId: "repo-decoy", name: "repo-target" }` even though `lastMachine` is `macDecoy`!
    expect((await post("actions", {
      id: "act-exact-repo-collision", cardId: `depready:${tCollision}:${eCollision}`, action: "depready:start",
      repoId: "repo-target", targetMode: "pinned",
    })).status).toBe(202);
    const targetCmds = await macTarget.waitForCmds(1);
    expect((targetCmds[0]!.args as { repoId: string; threadId: string })).toMatchObject({
      repoId: "repo-target", threadId: tCollision,
    });
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const w = (instance as unknown as { ledger: Steward["ledger"] }).ledger.workers.listByThread(tCollision);
      expect(w).toHaveLength(1);
      expect(w[0]!.deviceId).toBe(macTarget.deviceId);
      expect(w[0]!.repoId).toBe("repo-target");
    });

    // 4) Must Fix #2 & Uncertain #3: Cross-machine `exportWorkerPatch` mid-flight target disconnect leaves ZERO rows in `sh_worker`, `sh_offline_dispatch`, `outbox`, or stuck `sh_web_request`!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const disp = (instance as unknown as { dispatcher: { exportWorkerPatch?: unknown } }).dispatcher;
      const depsObj = (disp as unknown as { deps?: unknown });
      void depsObj;
      const proto = (instance as unknown as {
        connectorProto: { exportWorkerPatch: (d: string, a: { workerId: string }) => Promise<ExportWorkerPatchReadResult> };
      }).connectorProto;
      proto.exportWorkerPatch = async () => {
        macTarget.close();
        (instance as unknown as { ledger: Steward["ledger"] }).ledger.machines.setOnline(macTarget.deviceId, false);
        return {
          t: "export_worker_patch_result", re: "exp_1", ok: true,
          export: { workerId: "w_prev_branch", baseSha: "1".repeat(40), headSha: "2".repeat(40), files: [], patch: "", byteLength: 0, sha256: "0".repeat(64), truncated: false },
        };
      };
    });

    const midFlightOfflineRes = await post("actions", {
      id: "act-midflight-disconnect", cardId: `depready:${tExportRace}:${eExportRace}`, action: "depready:start",
      repoId: "repo-target", targetMode: "pinned",
    });
    expect(midFlightOfflineRes.status).toBe(409);
    expect(((await midFlightOfflineRes.json()) as { error: string }).error).toBe("machine_offline");

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      // Only the pre-existing `w_prev_branch` worker exists on `tExportRace` — zero new workers, zero offline dispatches, zero outbox commands, zero stuck webRequests!
      expect(sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_worker WHERE threadId = ${tExportRace} AND workerId != 'w_prev_branch'`[0]!.n).toBe(0);
      expect(sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_offline_dispatch`[0]!.n).toBe(0);
      expect(sql<{ n: number }>`SELECT COUNT(*) AS n FROM outbox WHERE deviceId = ${macTarget.deviceId} AND payload LIKE ${`%${tExportRace}%`}`[0]!.n).toBe(0);
      expect(sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_web_request WHERE id = 'action:act-midflight-disconnect'`[0]!.n).toBe(0);
      expect(sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_web_request WHERE id = 'role-sug:sug-accept-offline-prof'`[0]!.n).toBe(0);
    });
  });

  it("enforces missing-mergedAt milestone safety, concurrent same-id 409 id_conflict + armPrWatches retry, adjacent #3/#30 non-eviction, >120-char GitLab subgroup merge, and lazy Watch quota expiry", async () => {
    const { getJson, post } = await browser();

    let tUp = "";
    let tDownNoMergedAt = "";
    let tDownAdj3 = "";
    let tDownLongGl = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      tUp = ledger.threads.create({ title: "PR Up", goal: "" }).threadId;
      tDownNoMergedAt = ledger.threads.create({ title: "No mergedAt Race", goal: "" }).threadId;
      tDownAdj3 = ledger.threads.create({ title: "Adjacent PR #3", goal: "" }).threadId;
      tDownLongGl = ledger.threads.create({ title: "Long GitLab Subgroup", goal: "" }).threadId;
    });

    const ghSecret = "gh-sec-wf2";
    const glSecret = "gl-sec-wf2";
    expect((await SELF.fetch(`${BASE}/api/inbound-sources`, {
      method: "POST", headers: SERVER_AUTH, body: JSON.stringify({ action: "configure", source: "github", secret: ghSecret }),
    })).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/api/inbound-sources`, {
      method: "POST", headers: SERVER_AUTH, body: JSON.stringify({ action: "configure", source: "gitlab", secret: glSecret }),
    })).status).toBe(200);

    // 1) Must Fix #5: Watch sees `open` (`success`), then PR merges, THEN edge is added, then Watch sees `merged` WITHOUT `mergedAt` -> MUST stay `blocking`!
    const url303 = httpsUrl("github.com", "acme/otto-web/pull/303");
    let state303: "success" | "merged" = "success";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const watches = (instance as unknown as { prWatches: PrWatchService }).prWatches;
      (watches as unknown as { deps: { read: () => Promise<EvidenceResult> } }).deps.read = async () => ({
        ok: true,
        evidence: { state: state303, head: "c".repeat(40), checks: 1, failed: 0, pending: 0 },
      });
      watches.create({ id: "watch_303_race", threadId: tUp, url: url303, watchGoal: "merged" });
      await watches.tick(); // `observedState` is now `'success'`
    });
    const edge303Id = ((await (await post("thread-deps", {
      id: "add-303-after-open", action: "add", threadId: tDownNoMergedAt, dependsOnThreadId: tUp, satisfyOn: "pr_merged", prUrl: url303,
    })).json()) as { edge: { edgeId: string } }).edge.edgeId;

    state303 = "merged";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray) => T[] }).sql.bind(instance);
      sql`UPDATE sh_pr_watch SET nextCheckAt = 0 WHERE id = 'watch_303_race'`;
      await (instance as unknown as { prWatches: PrWatchService }).prWatches.tick();
      expect((instance as unknown as { ledger: Steward["ledger"] }).ledger.deps.get(edge303Id)?.status).toBe("blocking");
    });

    // 2) Should Fix #1: PR `#3` observed once, followed by 30 events for adjacent PR `#30` AND unrelated `lastActivityAt` bump -> `#3` still `observed` at original timestamp!
    const url3 = httpsUrl("github.com", "acme/otto-web/pull/3");
    const url30 = httpsUrl("github.com", "acme/otto-web/pull/30");
    const edge3Id = ((await (await post("thread-deps", {
      id: "add-pr-3", action: "add", threadId: tDownAdj3, dependsOnThreadId: tUp, satisfyOn: "pr_merged", prUrl: url3,
    })).json()) as { edge: { edgeId: string } }).edge.edgeId;

    const obsTs3 = Date.now() - 60_000;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      const pr3Thread = ledger.threads.create({ title: "PR 3 Thread", goal: "", externalRef: "github:acme/otto-web#pr:3" });
      sql`UPDATE sh_thread SET createdAt = ${obsTs3}, lastActivityAt = ${obsTs3 + 45_000} WHERE threadId = ${pr3Thread.threadId}`;
      sql`INSERT INTO sh_timeline (threadId, ts, kind, text, refs) VALUES (${tUp}, ${obsTs3}, 'note', 'PR 3 event', ${JSON.stringify({ url: url3, eventKey: "github:pr:acme/otto-web#3:opened:1" })})`;
      for (let i = 0; i < 30; i += 1) {
        sql`INSERT INTO sh_timeline (threadId, ts, kind, text, refs) VALUES (${tUp}, ${obsTs3 + 1_000 + i}, 'note', 'PR 30 noise', ${JSON.stringify({ url: url30, eventKey: `github:pr:acme/otto-web#30:synchronize:${i}` })})`;
      }
    });
    const cpAdj = await getJson<{ edges: Array<{ edgeId: string; prObserver?: { webhook: { state: string; lastObservedAt: number | null } } }> }>("projects");
    expect(cpAdj.edges.find((e) => e.edgeId === edge3Id)?.prObserver?.webhook).toEqual({
      state: "observed",
      pausedUntil: null,
      lastObservedAt: obsTs3,
    });

    // 3) Should Fix #2: >120-char GitLab nested subgroup `path_with_namespace` satisfies `pr_merged` edge on merge Webhook!
    const longGlPath = "enterprise-division/platform-engineering/core-infrastructure/identity-and-access-management/authentication-gateway-service-v2/backend-api";
    expect(longGlPath.length).toBeGreaterThan(125);
    const longGlUrl = httpsUrl("gitlab.corp.example:8443", `${longGlPath}/-/merge_requests/42`);
    const longGlEdgeId = ((await (await post("thread-deps", {
      id: "add-long-gl", action: "add", threadId: tDownLongGl, dependsOnThreadId: tUp, satisfyOn: "pr_merged", prUrl: longGlUrl,
    })).json()) as { edge: { edgeId: string } }).edge.edgeId;

    const glWebhookRes = await SELF.fetch(`${BASE}/owner/in/gitlab`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-gitlab-event": "Merge Request Hook", "x-gitlab-token": glSecret },
      body: JSON.stringify({
        object_kind: "merge_request",
        project: { path_with_namespace: longGlPath },
        object_attributes: { iid: 42, action: "merge", state: "merged", title: "Long path MR", url: longGlUrl, last_commit: { id: "abcd1234" } },
      }),
    });
    expect(glWebhookRes.status).toBe(200);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const signDummy = createHmac("sha256", ghSecret).update("{}").digest("hex");
      expect(signDummy.length).toBe(64);
      expect((instance as unknown as { ledger: Steward["ledger"] }).ledger.deps.get(longGlEdgeId)?.status).toBe("satisfied");
    });

    // 4) Should Fix #3 & Must Fix #6: 9 active unexpired Watches + 1 `status='active'` Watch with `expiresAt <= now` allows creating the 10th Watch,
    //    rejects concurrent same-id different-PR request with `409 id_conflict`, and re-arms on retry after `armPrWatches` failure!
    let armFailOnce = true;
    let armCalls = 0;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      sql`DELETE FROM sh_pr_watch`;
      const now = Date.now();
      for (let i = 0; i < 9; i += 1) {
        sql`INSERT INTO sh_pr_watch (id, threadId, url, status, createdAt, expiresAt, intervalMs, nextCheckAt, generation, checks, failed, pending, evidenceMode, watchGoal)
            VALUES (${`w_act_${i}`}, ${tUp}, ${httpsUrl("github.com", `acme/r/pull/${100 + i}`)}, 'active', ${now}, ${now + 60_000}, 60000, ${now + 60_000}, 0, 0, 0, 0, 'checks-and-statuses', 'ci_pass')`;
      }
      sql`INSERT INTO sh_pr_watch (id, threadId, url, status, createdAt, expiresAt, intervalMs, nextCheckAt, generation, checks, failed, pending, evidenceMode, watchGoal)
          VALUES ('w_stale_active', ${tUp}, ${httpsUrl("github.com", "acme/r/pull/199")}, 'active', ${now - 90_000}, ${now - 1_000}, 60000, ${now - 1_000}, 0, 0, 0, 0, 'checks-and-statuses', 'ci_pass')`;

      const origArm = (instance as unknown as { armPrWatches: () => Promise<void> }).armPrWatches.bind(instance);
      (instance as unknown as { armPrWatches: () => Promise<void> }).armPrWatches = async () => {
        armCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        if (armFailOnce) {
          armFailOnce = false;
          throw new Error("simulated_schedule_arm_failure");
        }
        return origArm();
      };
    });

    // First attempt creates Watch #10 (lazy-ignoring `w_stale_active`) then fails in `armPrWatches`; retry with same id reuses Watch AND re-runs `armPrWatches`!
    const firstArmFail = await post("schedules", {
      id: "sched-watch-arm-retry", action: "watch_pr_until_merged", threadId: tDownAdj3, prUrl: url3,
    });
    expect(firstArmFail.status).toBe(503);
    const retryArmOk = await post("schedules", {
      id: "sched-watch-arm-retry", action: "watch_pr_until_merged", threadId: tDownAdj3, prUrl: url3,
    });
    expect(retryArmOk.status).toBe(200);
    expect(await retryArmOk.json()).toMatchObject({ ok: true, reused: true });
    expect(armCalls).toBe(2);

    // Concurrent same-id with different payload (`url3` vs `url30`) returns one `200` and one `409 id_conflict`!
    const [concA, concB] = await Promise.all([
      post("schedules", { id: "sched-same-id-race", action: "watch_pr_until_merged", threadId: tDownAdj3, prUrl: url3 }),
      post("schedules", { id: "sched-same-id-race", action: "watch_pr_until_merged", threadId: tDownAdj3, prUrl: url30 }),
    ]);
    expect([concA.status, concB.status].sort()).toEqual([200, 409]);
  });
});
