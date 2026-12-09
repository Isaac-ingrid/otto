// ADR-0025 Stage 2 Step 5 regression tests (§5.5 & §7.1):
// - `otto-project-spec`: renders ONLY on Thread sessions belonging to an `active | completed`
//   Project (never Home, never Role main session, never unattached Thread); caches by
//   `(projectId, specUpdatedAt, updatedAt)`, updates on `setSpec` / `setStatus('completed')`,
//   and unloads (`null`) when Project is `archived` or Thread is detached.
// - `buildSituationBrief` & `buildRoleSituationBrief`: `[#slug]` and `[blocked]` Thread badges,
//   active project summary line (max 3 + `另有 N 个`), and budget pressure truncating project
//   line FIRST within `SITUATION_BUDGET` (1200) and `ROLE_BRIEF_BUDGET` (1800).
// - `buildFocusedThreadBrief`: replaces generic other-Thread count with upstream/downstream/
//   project-sibling Threads (max 4 each), expands ONLY confirmed repository notes across
//   project `repoIds` (respecting Role `selected_repos`), and stays <= `FOCUSED_BRIEF_BUDGET` (2400).
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
  FOCUSED_BRIEF_BUDGET,
  SITUATION_BUDGET,
  buildFocusedThreadBrief,
  buildSituationBrief,
} from "../src/llm/brief.ts";
import {
  projectSpecCacheKey,
  projectSpecCacheStatsForTest,
  renderProjectSpecSection,
} from "../src/llm/project-brief.ts";
import { ROLE_BRIEF_BUDGET, buildRoleSituationBrief } from "../src/llm/role-brief.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  messageEvent,
  modelRequests,
  ownerStub,
  pairFakeConnector,
  postEvent,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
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
  const headers = { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": ws.csrf };
  const post = (path: string, body: unknown) =>
    SELF.fetch(`${BASE}/app/api/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { post };
}

describe("ADR-0025 Stage 2 Step 5: otto-project-spec cached section and budgeted briefs", () => {
  it("renders otto-project-spec only in active/completed Project Thread sessions, caches by (projectId, specUpdatedAt, updatedAt), and unloads on archive", async () => {
    const mac = await pairFakeConnector("mac-pbrief", {
      autorun: false,
      repos: [
        { repoId: "repo-api", name: "api", remote: "git@github.com:acme/api.git" },
        { repoId: "repo-web", name: "web", remote: "git@github.com:acme/web.git" },
      ],
    });
    await mac.connect();
    const { post } = await browser();

    let projId = "";
    let projUpdatedAt = 0;
    let tInProj = "";
    let tStandalone = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.roles.upsert({
        roleId: "role_lead", slug: "lead", name: "Tech Lead", soulText: "Lead role",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });
      const proj = ledger.projects.upsert({
        slug: "checkout-v3",
        name: "Checkout V3",
        goal: "Zero-downtime checkout rewrite",
        specText: "SPEC_V1: Idempotency key header X-Checkout-Id is mandatory.",
        repoIds: ["repo-api", "repo-web"],
        leadRoleId: "role_lead",
      });
      projId = proj.projectId;
      projUpdatedAt = proj.updatedAt;
      tInProj = ledger.threads.create({
        title: "Checkout API Handler", goal: "Build handler", pinnedRepoId: "repo-api", projectId: proj.projectId,
      }).threadId;
      tStandalone = ledger.threads.create({
        title: "Unrelated Fix", goal: "Fix typo", pinnedRepoId: "repo-web",
      }).threadId;
    });

    await scriptModel(fauxAssistantMessage([fauxText("Home ok.")]));
    await postEvent(messageEvent({ text: "Home 检查" }));
    await waitRunsSettled();
    expect((await modelRequests()).at(-1)?.projectSpec ?? null).toBeNull();

    await scriptModel(fauxAssistantMessage([fauxText("Role ok.")]));
    expect((await post("messages", { id: "req-role-main", roleId: "role_lead", text: "岗位主会话检查" })).status).toBe(202);
    await waitRunsSettled();
    expect((await modelRequests()).at(-1)?.projectSpec ?? null).toBeNull();

    await scriptModel(fauxAssistantMessage([fauxText("Standalone ok.")]));
    expect((await post("messages", { id: "req-standalone-th", threadId: tStandalone, surfaceScope: "thread", text: "普通子话题检查" })).status).toBe(202);
    await waitRunsSettled();
    expect((await modelRequests()).at(-1)?.projectSpec ?? null).toBeNull();

    await scriptModel(
      fauxAssistantMessage([fauxText("Turn 1 in project.")]),
      fauxAssistantMessage([fauxText("Turn 2 in project.")]),
    );
    expect((await post("messages", { id: "req-proj-th-1", threadId: tInProj, surfaceScope: "thread", text: "第一轮对话" })).status).toBe(202);
    await waitRunsSettled();
    const specTurn1 = (await modelRequests()).at(-1)?.projectSpec ?? null;
    expect(specTurn1).toContain("#checkout-v3");
    expect(specTurn1).toContain("Zero-downtime checkout rewrite");
    expect(specTurn1).toContain("SPEC_V1: Idempotency key header X-Checkout-Id is mandatory.");

    expect((await post("messages", { id: "req-proj-th-2", threadId: tInProj, surfaceScope: "thread", text: "第二轮对话" })).status).toBe(202);
    await waitRunsSettled();
    expect((await modelRequests()).at(-1)?.projectSpec).toBe(specTurn1);

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const proj = ledger.projects.get(projId)!;
      const stats = projectSpecCacheStatsForTest(ledger);
      expect(stats.keys).toEqual([projectSpecCacheKey(proj)]);
      expect(stats.hits).toBeGreaterThanOrEqual(1);
    });

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const afterSpec = ledger.projects.setSpec({
        projectId: projId,
        specText: "SPEC_V2: Enforce strict decimal string amounts.",
        expectedUpdatedAt: projUpdatedAt,
      });
      const afterCompleted = ledger.projects.setStatus({
        projectId: projId,
        status: "completed",
        expectedUpdatedAt: afterSpec.updatedAt,
      });
      projUpdatedAt = afterCompleted.updatedAt;
    });
    await scriptModel(fauxAssistantMessage([fauxText("Completed project turn.")]));
    expect((await post("messages", { id: "req-proj-th-3", threadId: tInProj, surfaceScope: "thread", text: "项目 completed 检查" })).status).toBe(202);
    await waitRunsSettled();
    const specCompleted = (await modelRequests()).at(-1)?.projectSpec ?? null;
    expect(specCompleted).toContain("状态=completed");
    expect(specCompleted).toContain("SPEC_V2: Enforce strict decimal string amounts.");
    expect(specCompleted).not.toContain("SPEC_V1");

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.projects.setStatus({ projectId: projId, status: "archived", expectedUpdatedAt: projUpdatedAt });
      const thSession = ledger.threads.get(tInProj)!.piSessionId!;
      expect(renderProjectSpecSection(ledger, thSession)).toBeUndefined();
    });
    await scriptModel(fauxAssistantMessage([fauxText("Archived project turn.")]));
    expect((await post("messages", { id: "req-proj-th-4", threadId: tInProj, surfaceScope: "thread", text: "项目归档后检查" })).status).toBe(202);
    await waitRunsSettled();
    expect((await modelRequests()).at(-1)?.projectSpec ?? null).toBeNull();
  });

  it("adds [#slug], [blocked], and active project lines (max 3 + 另有 N 个) to Home/Role briefs and truncates project line FIRST under budget pressure", async () => {
    await pairFakeConnector("mac-budget", {
      autorun: false,
      repos: [
        { repoId: "repo-a", name: "service-a", remote: "git@github.com:acme/a.git" },
        { repoId: "repo-b", name: "service-b", remote: "git@github.com:acme/b.git" },
      ],
    });

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const roleA = ledger.roles.upsert({
        roleId: "role_a", slug: "svc-a-owner", name: "Service A Role", soulText: "Own repo-a",
        scopeMode: "selected_repos", scopedRepoIds: ["repo-a"], allowedToolPreset: "triage_readonly",
      });

      const p1 = ledger.projects.upsert({ slug: "alpha", name: "Alpha Initiative", goal: "Ship alpha", repoIds: ["repo-a"] });
      ledger.projects.upsert({ slug: "beta", name: "Beta Rollout", goal: "Ship beta", repoIds: ["repo-a"] });
      ledger.projects.upsert({ slug: "gamma", name: "Gamma Cutover", goal: "Ship gamma", repoIds: ["repo-a"] });
      ledger.projects.upsert({ slug: "delta", name: "Delta Audit", goal: "Ship delta", repoIds: ["repo-a"] });
      ledger.projects.upsert({ slug: "secret-b", name: "Secret B Only", goal: "Repo B only", repoIds: ["repo-b"] });
      const pArch = ledger.projects.upsert({ slug: "retired", name: "Retired Proj", repoIds: ["repo-a"] });
      ledger.projects.setStatus({ projectId: pArch.projectId, status: "archived", expectedUpdatedAt: pArch.updatedAt });

      const tUp = ledger.threads.create({
        title: "Upstream Schema", goal: "", pinnedRepoId: "repo-a", projectId: p1.projectId, ownerRoleId: roleA.roleId,
      });
      const tDown = ledger.threads.create({
        title: "Downstream Consumer", goal: "", pinnedRepoId: "repo-a", projectId: p1.projectId, ownerRoleId: roleA.roleId,
      });
      ledger.threads.create({
        title: "Legacy Thread", goal: "", pinnedRepoId: "repo-a", projectId: pArch.projectId, ownerRoleId: roleA.roleId,
      });
      const edge = ledger.deps.add({ threadId: tDown.threadId, dependsOnThreadId: tUp.threadId, createdBy: "user:1" });

      const homeBrief = buildSituationBrief(ledger);
      expect(homeBrief.length).toBeLessThanOrEqual(SITUATION_BUDGET);
      expect(homeBrief).toContain("活跃项目：");
      expect(homeBrief).toContain("（另有 2 个）");
      expect(homeBrief).toContain(`${tDown.threadId}「Downstream Consumer」空闲 [#alpha] [blocked]`);
      expect(homeBrief).not.toContain("[#retired]");

      const roleBrief = buildRoleSituationBrief(ledger, roleA.roleId);
      expect(roleBrief.length).toBeLessThanOrEqual(ROLE_BRIEF_BUDGET);
      expect(roleBrief).toContain("活跃项目：");
      expect(roleBrief).toContain("（另有 1 个）");
      expect(roleBrief).not.toContain("#secret-b");
      expect(roleBrief).toContain("[#alpha] [blocked]");
      expect(roleBrief).not.toContain("[#retired]");

      ledger.deps.satisfyManual(edge.edgeId, "req-unblock");
      expect(buildSituationBrief(ledger)).not.toContain("[blocked]");
      expect(buildSituationBrief(ledger)).toContain("[#alpha]");

      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      for (let i = 1; i <= 6; i++) {
        const th = ledger.threads.create({ title: `Running Heavy Task ${i}`, goal: "", pinnedRepoId: "repo-a", ownerRoleId: roleA.roleId });
        sql`UPDATE sh_thread SET state = 'running', summary = ${`关键运行摘要 #${i}：` + "推进跨模块验证与接口对齐".repeat(6)} WHERE threadId = ${th.threadId}`;
        if (i <= 4) {
          ledger.questions.insert({ qid: `q_budget_${i}`, threadId: th.threadId, workerId: null, text: `关键待决问题 #${i}：是否批准切换到新网关集群？`, kind: "steward" });
        }
      }
      const pressuredHome = buildSituationBrief(ledger);
      expect(pressuredHome.length).toBeLessThanOrEqual(SITUATION_BUDGET);
      expect(pressuredHome).not.toContain("活跃项目：");
      expect(pressuredHome).toContain("关键待决问题 #1");
      expect(pressuredHome).toContain("关键待决问题 #4");

      for (let i = 7; i <= 12; i++) {
        const th = ledger.threads.create({ title: `Role Heavy Thread ${i} With Extra Context`, goal: "", pinnedRepoId: "repo-a", ownerRoleId: roleA.roleId });
        ledger.threads.update(th.threadId, { summary: "岗位事项进展摘要：已完成日志采样、边界测试与回滚剧本核对。".repeat(3) });
      }
      const pressuredRole = buildRoleSituationBrief(ledger, roleA.roleId);
      expect(pressuredRole.length).toBeLessThanOrEqual(ROLE_BRIEF_BUDGET);
      expect(pressuredRole).not.toContain("活跃项目：");
    });
  });

  it("replaces generic other-Thread counts in buildFocusedThreadBrief with capped (<=4) upstream/downstream/siblings and expands ONLY confirmed notes across project repoIds", async () => {
    const mac = await pairFakeConnector("mac-focused", {
      autorun: false,
      repos: [
        { repoId: "repo-api", name: "api", remote: "git@github.com:acme/api.git" },
        { repoId: "repo-web", name: "web", remote: "git@github.com:acme/web.git" },
        { repoId: "repo-secret", name: "secret", remote: "git@github.com:acme/secret.git" },
      ],
    });
    await mac.connect();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const roleScoped = ledger.roles.upsert({
        roleId: "role_api_web", slug: "api-web", name: "API+Web Role", soulText: "Scoped to api and web",
        scopeMode: "selected_repos", scopedRepoIds: ["repo-api", "repo-web"], allowedToolPreset: "triage_readonly",
      });

      const proj = ledger.projects.upsert({
        slug: "omni-launch",
        name: "Omni Launch",
        goal: "Coordinated 3-repo release",
        repoIds: ["repo-api", "repo-web", "repo-secret"],
      });

      ledger.notes.commit({ text: "OWN_UNCONFIRMED_NOTE_API", kind: "fact", source: "inferred", layer: "project", scopeRepoId: "repo-api" });
      ledger.notes.commit({ text: "PROJ_CONFIRMED_NOTE_WEB", kind: "convention", source: "user_said", layer: "project", scopeRepoId: "repo-web", evidence: "user:seed_web" });
      ledger.notes.commit({ text: "PROJ_UNCONFIRMED_NOTE_WEB", kind: "fact", source: "worker_reported", layer: "project", scopeRepoId: "repo-web" });
      ledger.notes.commit({ text: "PROJ_CONFIRMED_SECRET_REPO", kind: "convention", source: "user_said", layer: "project", scopeRepoId: "repo-secret", evidence: "user:seed_sec" });

      const tStandalone = ledger.threads.create({ title: "Standalone Topic", goal: "", pinnedRepoId: "repo-api" });
      const tFocus = ledger.threads.create({
        title: "Core Integration", goal: "Integrate api & web", pinnedRepoId: "repo-api",
        projectId: proj.projectId, ownerRoleId: roleScoped.roleId,
      });

      for (let i = 1; i <= 5; i++) {
        const up = ledger.threads.create({ title: `Up Task ${i}`, goal: "", projectId: proj.projectId });
        ledger.deps.add({ threadId: tFocus.threadId, dependsOnThreadId: up.threadId, createdBy: "user:u" });

        const down = ledger.threads.create({ title: `Down Task ${i}`, goal: "", projectId: proj.projectId });
        ledger.deps.add({ threadId: down.threadId, dependsOnThreadId: tFocus.threadId, createdBy: "user:d" });

        ledger.threads.create({ title: `Sibling Task ${i}`, goal: "", projectId: proj.projectId });
      }

      const standaloneBrief = buildFocusedThreadBrief(ledger, tStandalone.threadId);
      expect(standaloneBrief.length).toBeLessThanOrEqual(FOCUSED_BRIEF_BUDGET);
      expect(standaloneBrief).toContain("其余事项概览：");
      expect(standaloneBrief).not.toContain("PROJ_CONFIRMED_NOTE_WEB");

      const focused = buildFocusedThreadBrief(ledger, tFocus.threadId);
      expect(focused.length).toBeLessThanOrEqual(FOCUSED_BRIEF_BUDGET);
      expect(focused).not.toContain("其余事项概览：");
      expect(focused).toContain("[#omni-launch] [blocked]");
      const lines = focused.split("\n");
      const upLine = lines.find((l) => l.startsWith("上游依赖（共 5）：")) ?? "";
      const downLine = lines.find((l) => l.startsWith("下游事项（共 5）：")) ?? "";
      const sibLine = lines.find((l) => l.startsWith("同项目兄弟事项（#omni-launch，共 5）：")) ?? "";
      expect(upLine.match(/「Up Task \d」/g)?.length).toBe(4);
      expect(downLine.match(/「Down Task \d」/g)?.length).toBe(4);
      expect(sibLine.match(/「Sibling Task \d」/g)?.length).toBe(4);
      expect(focused.match(/（另有 1 个）/g)?.length).toBe(3);

      expect(focused).toContain("OWN_UNCONFIRMED_NOTE_API");
      expect(focused).toContain("PROJ_CONFIRMED_NOTE_WEB");
      expect(focused).not.toContain("PROJ_UNCONFIRMED_NOTE_WEB");
      expect(focused).not.toContain("PROJ_CONFIRMED_SECRET_REPO");

      for (let i = 1; i <= 20; i++) {
        ledger.timeline.add(tFocus.threadId, "note", `时间线记录 #${i}：` + "执行跨模块契约回归与依赖状态检查".repeat(5), null);
      }
      const heavyFocused = buildFocusedThreadBrief(ledger, tFocus.threadId);
      expect(heavyFocused.length).toBeLessThanOrEqual(FOCUSED_BRIEF_BUDGET);
      expect(heavyFocused).toContain("上游依赖（共 5）：");
      expect(heavyFocused).toContain("下游事项（共 5）：");
    });
  });
});
