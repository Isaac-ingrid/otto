// ADR-0025 Stage 2 Step 3 regression tests (§5.3):
// - `onEdgesSatisfied` + `deliverReadySignal`: multi-edge barrier, active covering Role suggestion
//   (`dep-ready:<B>:<edgeId>`) with deterministic prompt template vs `depready:<B>:<edgeId>` card
//   fallback (no role, scope mismatch, paused role, archived leadRole, successor migration).
// - Crash-safe idempotent redelivery scan (`onStart` / periodic `sweepWorkers` alarm).
// - `depready:` card launch via §5.1 gate + `depStatus` re-check, and auto-close on new blocking
//   edge, write Worker launch, or Thread archive.
// - `archiveThread` -> `depstale:<B>:<edgeId>` card + control-plane `手动满足` / `删除依赖` actions.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, pairFakeConnector, resetLedgerState, webLogin } from "./helpers.ts";

const BASE = `${"https"}://example.com`;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const getWorkspace = async () =>
    (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as {
      csrf: string;
      attention: Array<{ id: string; kind: string; threadId: string | null; buttons: Array<{ label: string; action?: string }> }>;
    };
  const { csrf } = await getWorkspace();
  const headers = { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf };
  const post = (path: string, body: unknown) =>
    SELF.fetch(`${BASE}/app/api/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { getWorkspace, post };
}

describe("ADR-0025 Stage 2 Step 3: unlock delivery, crash-safe redelivery, depstale cards, and auto-close", () => {
  it("routes deliverReadySignal between active covering Role suggestions and depready cards across ownerRole/leadRole states", async () => {
    const mac = await pairFakeConnector("mac-deliv", {
      autorun: false,
      agents: ["pi", "codex"],
      repos: [
        { repoId: "repo-api", name: "api", remote: "git@github.com:acme/api.git" },
        { repoId: "repo-web", name: "web", remote: "git@github.com:acme/web.git" },
      ],
    });
    await mac.connect();
    const { getWorkspace, post } = await browser();

    let tUp1 = "";
    let tUp2 = "";
    let tRoleCovered = "";
    let tRoleUncovered = "";
    let tRoleRepolessMismatch = "";
    let tRolePaused = "";
    let tLeadArchived = "";
    let tLeadSuccessor = "";
    let eCov1 = "";
    let eCov2 = "";
    let eUncov = "";
    let eRepoless = "";
    let ePaused = "";
    let eLeadArch = "";
    let eLeadSucc = "";

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const roleApi = ledger.roles.upsert({
        slug: "api-owner", name: "API Owner", soulText: "Own api repo",
        scopeMode: "selected_repos", scopedRepoIds: ["repo-api"], allowedToolPreset: "triage_readonly",
      });
      const rolePaused = ledger.roles.upsert({
        slug: "paused-owner", name: "Paused Owner", soulText: "Paused",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });
      ledger.roles.setStatus({ roleId: rolePaused.roleId, status: "paused" });

      const roleLeadOld = ledger.roles.upsert({
        slug: "lead-old", name: "Old Lead", soulText: "Lead",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });
      const roleLeadOld2 = ledger.roles.upsert({
        slug: "lead-old-2", name: "Old Lead 2", soulText: "Lead 2",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });
      const roleLeadNext = ledger.roles.upsert({
        slug: "lead-next", name: "Next Lead", soulText: "Next",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });

      const projArchivedLead = ledger.projects.upsert({
        slug: "proj-arch-lead", name: "Proj Arch Lead", leadRoleId: roleLeadOld.roleId, repoIds: ["repo-api"],
      });
      const projMigratedLead = ledger.projects.upsert({
        slug: "proj-mig-lead", name: "Proj Mig Lead", leadRoleId: roleLeadOld2.roleId, repoIds: ["repo-api"],
      });
      ledger.roles.setStatus({ roleId: roleLeadOld.roleId, status: "archived" });
      ledger.roles.setStatus({ roleId: roleLeadOld2.roleId, status: "archived", successorRoleId: roleLeadNext.roleId });

      tUp1 = ledger.threads.create({ title: "Auth Schema PR", goal: "Ship schema", pinnedRepoId: "repo-api" }).threadId;
      tUp2 = ledger.threads.create({ title: "Token Signer", goal: "Ship signer", pinnedRepoId: "repo-api" }).threadId;

      tRoleCovered = ledger.threads.create({
        title: "API Gateway", goal: "Wire JWT middleware", pinnedRepoId: "repo-api", ownerRoleId: roleApi.roleId,
      }).threadId;
      tRoleUncovered = ledger.threads.create({
        title: "Web Frontend", goal: "Add login UI", pinnedRepoId: "repo-web", ownerRoleId: roleApi.roleId,
      }).threadId;
      tRoleRepolessMismatch = ledger.threads.create({
        title: "Design Doc", goal: "Write RFC", ownerRoleId: roleApi.roleId,
      }).threadId;
      tRolePaused = ledger.threads.create({
        title: "Paused Service", goal: "Deploy", pinnedRepoId: "repo-api", ownerRoleId: rolePaused.roleId,
      }).threadId;
      tLeadArchived = ledger.threads.create({
        title: "Orphaned Lead Task", goal: "Fallback card", pinnedRepoId: "repo-api", projectId: projArchivedLead.projectId,
      }).threadId;
      tLeadSuccessor = ledger.threads.create({
        title: "Migrated Lead Task", goal: "Route to successor", pinnedRepoId: "repo-api", projectId: projMigratedLead.projectId,
      }).threadId;

      eCov1 = ledger.deps.add({ threadId: tRoleCovered, dependsOnThreadId: tUp1, createdBy: "user:1" }).edgeId;
      eCov2 = ledger.deps.add({ threadId: tRoleCovered, dependsOnThreadId: tUp2, createdBy: "user:1" }).edgeId;
      eUncov = ledger.deps.add({ threadId: tRoleUncovered, dependsOnThreadId: tUp2, createdBy: "user:1" }).edgeId;
      eRepoless = ledger.deps.add({ threadId: tRoleRepolessMismatch, dependsOnThreadId: tUp2, createdBy: "user:1" }).edgeId;
      ePaused = ledger.deps.add({ threadId: tRolePaused, dependsOnThreadId: tUp2, createdBy: "user:1" }).edgeId;
      eLeadArch = ledger.deps.add({ threadId: tLeadArchived, dependsOnThreadId: tUp2, createdBy: "user:1" }).edgeId;
      eLeadSucc = ledger.deps.add({ threadId: tLeadSuccessor, dependsOnThreadId: tUp2, createdBy: "user:1" }).edgeId;
    });

    // Satisfying tUp1 alone keeps 2-dep `tRoleCovered` blocked: zero premature delivery
    expect((await post("thread-deps", { id: "sat-cov-1", action: "satisfy_manual", edgeId: eCov1 })).status).toBe(200);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.deps.get(eCov1)?.readySignalAt).toBeNull();
      expect(ledger.roleSuggestions.list("role_api-owner")).toHaveLength(0);
    });

    // Upstream `tUp2` completes a real write Worker with `git` facts -> unlocks all remaining downstreams
    const wStart = await ownerStub().dispatchForTest({ prompt: "Implement signer", repoRef: "api", threadId: tUp2, mode: "write" });
    expect(wStart.kind).toBe("dispatched");
    const wid = wStart.kind === "dispatched" ? wStart.workerId : "";
    await mac.emit("started", wid, { sessionId: "s_up2", branch: "otto/signer" });
    await mac.emit("report", wid, {
      status: "done",
      summary: "Implemented Ed25519 token signer",
      git: { branch: "otto/signer", base: "1111aaaa", commit: "2222bbbb", ahead: 2, dirty: 0, pushed: true },
    });
    await mac.emit("settled", wid, { outcome: "reported" });
    await ownerStub().drainWakes();

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await instance.deliverOutbound();
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;

      // 1) Active covering ownerRole receives `dep-ready` suggestion with deterministic prompt & stamps ONLY last edge
      expect(ledger.deps.get(eCov1)?.readySignalAt).toBeNull();
      expect(ledger.deps.get(eCov2)?.readySignalAt).not.toBeNull();
      const apiSugs = ledger.roleSuggestions.list("role_api-owner");
      expect(apiSugs).toHaveLength(1);
      const sug = apiSugs[0]!;
      expect(sug.dedupeKey).toBe(`dep-ready:${tRoleCovered}:${eCov2}`);
      expect(sug.severity).toBe("info");
      expect(sug.provenance).toBe("event:dep-ready");
      expect(sug.proposedAction?.kind).toBe("start_worker");
      if (sug.proposedAction?.kind === "start_worker") {
        expect(sug.proposedAction.mode).toBe("write");
        expect(sug.proposedAction.threadId).toBe(tRoleCovered);
        expect(sug.proposedAction.prompt).toContain("Token Signer");
        expect(sug.proposedAction.prompt).toContain("Implemented Ed25519 token signer");
        expect(sug.proposedAction.prompt).toContain("branch=otto/signer");
        expect(sug.proposedAction.prompt).toContain("base=1111aaaa");
        expect(sug.proposedAction.prompt).toContain("ahead=2");
        expect(sug.proposedAction.prompt).toContain("Wire JWT middleware");
      }
      expect(ledger.outbound.row(`depready:${tRoleCovered}:${eCov2}`)).toBeNull();

      // 2) Migrated project leadRole (`role_lead-next`) receives `dep-ready` suggestion
      const succSugs = ledger.roleSuggestions.list("role_lead-next");
      expect(succSugs).toHaveLength(1);
      expect(succSugs[0]!.dedupeKey).toBe(`dep-ready:${tLeadSuccessor}:${eLeadSucc}`);

      // 2b) Repo-less downstream on an `all_repos` Role with 2+ registered repos omits fake `proposedAction` repoRef
      const tNoRepoUp = ledger.threads.create({ title: "Repoless Up", goal: "" }).threadId;
      const tNoRepoDown = ledger.threads.create({ title: "Repoless AllRepos Down", goal: "Clarify scope", ownerRoleId: "role_lead-next" }).threadId;
      const eNoRepo = ledger.deps.add({ threadId: tNoRepoDown, dependsOnThreadId: tNoRepoUp, createdBy: "user:1" }).edgeId;
      ledger.deps.satisfyManual(eNoRepo, "req-sat-norepo");
      await (instance as unknown as { projectsRuntime: { scanAndDeliverPendingReadySignals: () => Promise<number> } }).projectsRuntime.scanAndDeliverPendingReadySignals();
      const noRepoSug = ledger.roleSuggestions.list("role_lead-next").find((s) => s.dedupeKey === `dep-ready:${tNoRepoDown}:${eNoRepo}`);
      expect(noRepoSug).toBeDefined();
      expect(noRepoSug!.proposedAction).toBeNull();
    });

    // 3) Uncovered repo, repo-less on selected_repos role, paused role, and archived leadRole all fall back to `depready:` cards
    const ws = await getWorkspace();
    const openIds = new Set(ws.attention.map((a) => a.id));
    expect(openIds.has(`depready:${tRoleUncovered}:${eUncov}`)).toBe(true);
    expect(openIds.has(`depready:${tRoleRepolessMismatch}:${eRepoless}`)).toBe(true);
    expect(openIds.has(`depready:${tRolePaused}:${ePaused}`)).toBe(true);
    expect(openIds.has(`depready:${tLeadArchived}:${eLeadArch}`)).toBe(true);
    expect(openIds.has(`depready:${tRoleCovered}:${eCov2}`)).toBe(false);
  });

  it("redelivers idempotently on sweep alarm, launches write Worker via depready card, and auto-closes on worker start, new dep, or archive", async () => {
    const mac = await pairFakeConnector("mac-card", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-app", name: "app", remote: "git@github.com:acme/app.git" }],
    });
    await mac.connect();
    const { getWorkspace, post } = await browser();

    let tUp = "";
    let tStart = "";
    let tReblock = "";
    let tArchive = "";
    let eStart = "";
    let eReblock = "";
    let eArchive = "";

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      tUp = ledger.threads.create({ title: "Core Base", goal: "", pinnedRepoId: "repo-app" }).threadId;
      tStart = ledger.threads.create({ title: "Card Launch Task", goal: "Build feature X", pinnedRepoId: "repo-app" }).threadId;
      tReblock = ledger.threads.create({ title: "Reblocked Task", goal: "Build feature Y", pinnedRepoId: "repo-app" }).threadId;
      tArchive = ledger.threads.create({ title: "Archived Task", goal: "Build feature Z", pinnedRepoId: "repo-app" }).threadId;

      // Pre-existing historical finished write worker on `tStart` BEFORE dep unlock must NOT prematurely close `depready`
      ledger.workers.register({
        workerId: "w_hist", threadId: tStart, deviceId: mac.deviceId, repoId: "repo-app", agent: "pi", mode: "write", cmdId: "c_hist",
      });
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      sql`UPDATE sh_worker SET state = 'idle', lastOutcome = 'ok' WHERE workerId = 'w_hist'`;

      eStart = ledger.deps.add({ threadId: tStart, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;
      eReblock = ledger.deps.add({ threadId: tReblock, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;
      eArchive = ledger.deps.add({ threadId: tArchive, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;

      // Simulate crash right after transaction satisfied edges but BEFORE post-commit delivery ran
      sql`UPDATE sh_thread_dep SET status = 'satisfied', satisfiedAt = ${Date.now()}, satisfiedReason = 'manual:crash', readySignalAt = NULL`;
    });

    // Periodic maintenance alarm (`sweepWorkers`) picks up `readySignalAt IS NULL` and delivers idempotently
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await instance.sweepWorkers();
      await instance.sweepWorkers();
      await instance.deliverOutbound();
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      expect(sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_outbound WHERE id LIKE 'depready:%'`[0]!.n).toBe(3);
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.deps.get(eStart)?.readySignalAt).not.toBeNull();
    });

    const wsBefore = await getWorkspace();
    const cardIdsBefore = new Set(wsBefore.attention.map((a) => a.id));
    expect(cardIdsBefore.has(`depready:${tStart}:${eStart}`)).toBe(true);
    expect(cardIdsBefore.has(`depready:${tReblock}:${eReblock}`)).toBe(true);
    expect(cardIdsBefore.has(`depready:${tArchive}:${eArchive}`)).toBe(true);

    // 1) Tapping「确认启动」on `tStart` dispatches a write Worker and auto-closes `depready:<tStart>:<eStart>`
    const actStartRes = await post("actions", {
      id: "act-depready-launch",
      cardId: `depready:${tStart}:${eStart}`,
      action: "depready:start",
    });
    expect(actStartRes.status).toBe(202);
    await mac.waitForCmds(1);

    // 2) Adding a new blocking edge on `tReblock` auto-closes `depready` AND blocks direct card-start re-check
    let tUpExtra = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      tUpExtra = ledger.threads.create({ title: "New Blocker", goal: "" }).threadId;
      ledger.deps.add({ threadId: tReblock, dependsOnThreadId: tUpExtra, createdBy: "user:2" });
    });
    const staleTapRes = await post("actions", {
      id: "act-depready-reblocked",
      cardId: `depready:${tReblock}:${eReblock}`,
      action: "depready:start",
    });
    expect(staleTapRes.status).toBe(409);

    // Defense-in-depth: direct `/api/actions` bypass also re-checks `depStatus` and refuses to spawn a write Worker
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const row = ledger.outbound.row(`depready:${tReblock}:${eReblock}`)!;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      sql`INSERT INTO sh_inbound (channel, msgId, eventId, eventType, receivedAt, ownerAuthorized) VALUES ('local', 'act_direct_reblock', NULL, 'action', ${Date.now()}, 1)`;
      const dispatchCardAction = (instance as unknown as {
        dispatchCardAction: (i: { msgId: string; action: string; cardMsgId: string }) => Promise<void>;
      }).dispatchCardAction.bind(instance);
      await dispatchCardAction({ msgId: "act_direct_reblock", action: "depready:start", cardMsgId: String(row.providerMsgId) });
      expect(ledger.workers.listByThread(tReblock)).toHaveLength(0);
    });

    // 3) Archiving `tArchive` auto-closes `depready:<tArchive>:<eArchive>`
    expect((await post(`threads/${tArchive}/archive`, { id: "arch-down", archived: true })).status).toBe(200);

    const wsAfter = await getWorkspace();
    const cardIdsAfter = new Set(wsAfter.attention.map((a) => a.id));
    expect(cardIdsAfter.has(`depready:${tStart}:${eStart}`)).toBe(false);
    expect(cardIdsAfter.has(`depready:${tReblock}:${eReblock}`)).toBe(false);
    expect(cardIdsAfter.has(`depready:${tArchive}:${eArchive}`)).toBe(false);
  });

  it("emits depstale cards when archiving a blocking upstream Thread and resolves them via control-plane card buttons", async () => {
    const { getWorkspace, post } = await browser();

    let tUp = "";
    let tDownSat = "";
    let tDownRem = "";
    let tDownAlreadyDone = "";
    let eSat = "";
    let eRem = "";
    let eDone = "";

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      tUp = ledger.threads.create({ title: "Retired Upstream", goal: "" }).threadId;
      tDownSat = ledger.threads.create({ title: "Downstream Manual Satisfy", goal: "Continue A" }).threadId;
      tDownRem = ledger.threads.create({ title: "Downstream Remove Edge", goal: "Continue B" }).threadId;
      tDownAlreadyDone = ledger.threads.create({ title: "Downstream Already Ready", goal: "" }).threadId;

      eSat = ledger.deps.add({ threadId: tDownSat, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;
      eRem = ledger.deps.add({ threadId: tDownRem, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;
      eDone = ledger.deps.add({ threadId: tDownAlreadyDone, dependsOnThreadId: tUp, createdBy: "user:1" }).edgeId;
      ledger.deps.satisfyManual(eDone, "pre-sat");
    });

    expect((await post(`threads/${tUp}/archive`, { id: "arch-up-stale", archived: true })).status).toBe(200);
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await instance.deliverOutbound();
    });

    const ws1 = await getWorkspace();
    const attIds1 = new Set(ws1.attention.map((a) => a.id));
    expect(attIds1.has(`depstale:${tDownSat}:${eSat}`)).toBe(true);
    expect(attIds1.has(`depstale:${tDownRem}:${eRem}`)).toBe(true);
    expect(attIds1.has(`depstale:${tDownAlreadyDone}:${eDone}`)).toBe(false);

    // Tapping「手动满足」on `depstale:<tDownSat>:<eSat>` satisfies edge, closes `depstale`, and emits `depready`
    const satTap = await post("actions", {
      id: "act-depstale-sat",
      cardId: `depstale:${tDownSat}:${eSat}`,
      action: "depstale:satisfy",
    });
    expect(satTap.status).toBe(202);

    // Tapping「删除依赖」on `depstale:<tDownRem>:<eRem>` deletes edge and closes `depstale`
    const remTap = await post("actions", {
      id: "act-depstale-rem",
      cardId: `depstale:${tDownRem}:${eRem}`,
      action: "depstale:remove",
    });
    expect(remTap.status).toBe(202);

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await instance.deliverOutbound();
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.deps.get(eSat)?.status).toBe("satisfied");
      expect(ledger.deps.get(eRem)).toBeNull();
    });

    const ws2 = await getWorkspace();
    const attIds2 = new Set(ws2.attention.map((a) => a.id));
    expect(attIds2.has(`depstale:${tDownSat}:${eSat}`)).toBe(false);
    expect(attIds2.has(`depstale:${tDownRem}:${eRem}`)).toBe(false);
    expect(attIds2.has(`depready:${tDownSat}:${eSat}`)).toBe(true);
  });
});
