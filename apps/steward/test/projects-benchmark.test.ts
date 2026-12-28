// ADR-0011 Stage 2 Exit Token Cost Benchmark (docs/plan/archive/projects-and-thread-dependencies.md §7.4):
// Compares Steward promptsections + tool-schema + transcript input footprint on a realistic
// multi-repo workspace between an unattached Thread session, a Project-attached Thread session
// (Turn 1 vs Turn 2 cached `otto-project-spec`, plus archived unload), Home, and Resident Role.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { FOCUSED_BRIEF_BUDGET, SITUATION_BUDGET } from "../src/llm/brief.ts";
import { projectSpecCacheStatsForTest } from "../src/llm/project-brief.ts";
import { ROLE_BRIEF_BUDGET } from "../src/llm/role-brief.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  modelRequests,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";

const BASE = `${"https"}://example.com`;
const approxTokens = (chars: number) => Math.ceil(chars / 3.2);

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0011 Stage 2 exit token cost benchmark (otto-project-spec & briefs)", () => {
  it("measures unattached vs Project-attached Thread sessions, cache stability, archive unload, and Home/Role overhead", async () => {
    const mac = await pairFakeConnector("mac-proj-bench", {
      autorun: false,
      repos: [
        { repoId: "repo-core", name: "core-api", remote: "git@github.com:acme/core-api.git" },
        { repoId: "repo-web", name: "web-app", remote: "git@github.com:acme/web-app.git" },
        { repoId: "repo-infra", name: "infra-ops", remote: "git@github.com:acme/infra-ops.git" },
      ],
    });
    await mac.connect();

    const cookie = await webLogin();
    const ws = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as { csrf: string };
    const post = (path: string, body: unknown) =>
      SELF.fetch(`${BASE}/app/api/${path}`, {
        method: "POST",
        headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": ws.csrf },
        body: JSON.stringify(body),
      });

    expect(
      (
        await post("roles", {
          id: "pbench-role-lead",
          action: "upsert",
          roleId: "role_release_lead",
          slug: "release-lead",
          name: "跨仓发布主理",
          soulText: "统筹 core-api 与 web-app 跨仓协议升级、前置依赖门禁核验与回滚预案审查。",
          scopeMode: "selected_repos",
          scopedRepoIds: ["repo-core", "repo-web"],
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);

    let projId = "";
    let projUpdatedAt = 0;
    let tPlain = "";
    let tAttached = "";

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const bp = ledger.artifacts.store({
        threadId: "t_seed_bp",
        kind: "blueprint",
        summary: "双阶段灰度蓝图：先发布 core-api v2 双签验权端点，合并后再切 web-app 会话刷新。",
        content: "# Blueprint\n1. Dual-verify Ed25519 + legacy HMAC\n2. Cutover web refresh client",
      });
      const proj = ledger.projects.upsert({
        slug: "auth-cutover",
        name: "Auth V2 跨仓鉴权切换",
        goal: "在不中断现有会话的前提下完成 core-api 与 web-app 的 Ed25519 令牌双签切换",
        blueprintArtifactId: bp.artifactId,
        repoIds: ["repo-core", "repo-web"],
        leadRoleId: "role_release_lead",
        specText: [
          "## 跨仓共享规范（Auth V2）",
          "1. 请求头契约：所有写接口必须同时兼容 `X-Otto-Sig-V2`（Ed25519）与旧版 HMAC，严禁在阶段 B 合并前下线旧验签分支。",
          "2. 跨仓发布顺序：阶段 A（core-api 协议与双验签 PR）合并并通过线上冒烟后，阶段 B（web-app 令牌刷新客户端）方可进入写开发；阶段 C（清理旧密钥）依赖阶段 B 完成。",
          "3. 验证门禁：任何涉及鉴权中间件的提交必须通过 `workerd` 与 `node` 双运行时回归且保持 0 新增外部依赖。",
        ].join("\n"),
      });
      projId = proj.projectId;
      projUpdatedAt = proj.updatedAt;

      // Seed symmetric standalone vs project-attached Threads on `repo-core`
      tPlain = ledger.threads.create({
        title: "core-api 令牌刷新客户端改造（独立对照）",
        goal: "在 core-api 对齐新版刷新令牌载荷与错误码映射",
        kind: "topic",
        pinnedRepoId: "repo-core",
        repoIds: ["repo-core"],
      }).threadId;
      ledger.threads.update(tPlain, {
        summary: "已完成接口草案梳理，准备核对跨端字段约定后启动编码。",
      });

      const tUp = ledger.threads.create({
        title: "阶段 A：core-api 双签验权端点与迁移",
        goal: "落地 Ed25519 验签中间件与兼容测试",
        pinnedRepoId: "repo-core",
        projectId: proj.projectId,
      });
      tAttached = ledger.threads.create({
        title: "阶段 B：core-api 令牌刷新客户端改造",
        goal: "在 core-api 对齐新版刷新令牌载荷与错误码映射",
        kind: "topic",
        pinnedRepoId: "repo-core",
        repoIds: ["repo-core"],
        projectId: proj.projectId,
      }).threadId;
      ledger.threads.update(tAttached, {
        summary: "已完成接口草案梳理，准备核对跨端字段约定后启动编码。",
      });
      const tDown = ledger.threads.create({
        title: "阶段 C：下线旧版 HMAC 兼容分支",
        goal: "待阶段 B 上线稳定后移除旧验签",
        pinnedRepoId: "repo-web",
        projectId: proj.projectId,
      });
      ledger.threads.create({
        title: "阶段 D：补充跨仓可观测性仪表盘指标",
        goal: "统计 V2 验签命中率",
        pinnedRepoId: "repo-web",
        projectId: proj.projectId,
      });
      ledger.deps.add({ threadId: tAttached, dependsOnThreadId: tUp.threadId, satisfyOn: "report_done", createdBy: "user:seed1" });
      ledger.deps.add({ threadId: tDown.threadId, dependsOnThreadId: tAttached, satisfyOn: "report_done", createdBy: "user:seed2" });

      // 8 additional unrelated workspace Threads across repos
      for (let i = 1; i <= 8; i += 1) {
        const rid = i % 2 === 0 ? "repo-web" : "repo-infra";
        const th = ledger.threads.create({
          title: `${rid} 日常迭代事项 #${i} 缓存与构建优化`,
          goal: `推进 ${rid} 构建产物瘦身与告警收敛`,
          pinnedRepoId: rid,
          repoIds: [rid],
        });
        ledger.threads.update(th.threadId, {
          summary: `日常事项 #${i} 已完成基准采样，等待下一合并窗口。`,
        });
      }

      // 5 resident notes + confirmed repo-core & repo-web notes + unconfirmed repo-web note
      for (let i = 1; i <= 5; i += 1) {
        ledger.notes.commit({
          text: `常驻工程约定 #${i}：结论先行，涉及跨仓变更必须指明回滚开关。`,
          kind: "preference",
          source: "user_said",
          layer: "resident",
          evidence: `user:pbench_res_${i}`,
        });
      }
      ledger.notes.commit({
        text: "core-api 约定：错误码统一走 ProblemDetails 结构且附 requestId。",
        kind: "convention", source: "user_said", layer: "project", scopeRepoId: "repo-core", evidence: "user:pbench_c1",
      });
      ledger.notes.commit({
        text: "web-app 已确认约定：401 刷新重试最多 1 次，禁止并发刷新风暴。",
        kind: "convention", source: "user_said", layer: "project", scopeRepoId: "repo-web", evidence: "user:pbench_w1",
      });
      ledger.notes.commit({
        text: "web-app 未确认推断：旧埋点脚本疑似未清理（不应跨仓注入）。",
        kind: "fact", source: "inferred", layer: "project", scopeRepoId: "repo-web",
      });
    });

    const probePrompt = "请核对当前事项的接口契约约束与上下游依赖阻塞状态，给出本棒执行准备建议。";

    // 1) Unattached Thread session
    await scriptModel(fauxAssistantMessage([fauxText("独立子话题核对完成。")]));
    expect((await post("messages", { id: "pbench-plain-1", threadId: tPlain, surfaceScope: "thread", text: probePrompt })).status).toBe(202);
    await waitRunsSettled();

    // 2) Project-attached Thread session (Turn 1 + Turn 2 cache hit)
    await scriptModel(
      fauxAssistantMessage([fauxText("项目内子话题首轮核对完成。")]),
      fauxAssistantMessage([fauxText("项目内子话题次轮确认完成。")]),
    );
    expect((await post("messages", { id: "pbench-proj-1", threadId: tAttached, surfaceScope: "thread", text: probePrompt })).status).toBe(202);
    await waitRunsSettled();
    expect((await post("messages", { id: "pbench-proj-2", threadId: tAttached, surfaceScope: "thread", text: "继续确认第二轮段落缓存稳定性。" })).status).toBe(202);
    await waitRunsSettled();

    // 3) Home & Role main sessions on the same workspace (verify zero `otto-project-spec` leakage)
    await scriptModel(
      fauxAssistantMessage([fauxText("Home 态势核对完成。")]),
      fauxAssistantMessage([fauxText("Role 态势核对完成。")]),
    );
    expect((await post("messages", { id: "pbench-home-1", text: probePrompt })).status).toBe(202);
    await waitRunsSettled();
    expect((await post("messages", { id: "pbench-role-1", roleId: "role_release_lead", text: probePrompt })).status).toBe(202);
    await waitRunsSettled();

    // 4) Archive Project -> verify `otto-project-spec` unloads cleanly on Turn 3
    let cacheHitsBeforeArchive = 0;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      cacheHitsBeforeArchive = projectSpecCacheStatsForTest(ledger).hits;
      ledger.projects.setStatus({ projectId: projId, status: "archived", expectedUpdatedAt: projUpdatedAt });
    });
    await scriptModel(fauxAssistantMessage([fauxText("归档后卸载确认完成。")]));
    expect((await post("messages", { id: "pbench-proj-3", threadId: tAttached, surfaceScope: "thread", text: "项目归档后第三轮对话。" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const reqs = await modelRequests();
    expect(reqs).toHaveLength(6);
    const [plainReq, projTurn1Req, projTurn2Req, homeReq, roleReq, projArchivedReq] = reqs as [
      (typeof reqs)[number], (typeof reqs)[number], (typeof reqs)[number],
      (typeof reqs)[number], (typeof reqs)[number], (typeof reqs)[number],
    ];

    const measure = (label: string, r: (typeof reqs)[number]) => ({
      label,
      briefChars: r.brief?.length ?? 0,
      projectSpecChars: r.projectSpec?.length ?? 0,
      residentNotesChars: r.notes?.length ?? 0,
      toolCount: r.tools?.length ?? 0,
      toolSchemaChars: r.toolSchemaChars ?? 0,
      totalPromptChars: r.totalPromptChars ?? 0,
      estInputTokens: approxTokens(r.totalPromptChars ?? 0),
    });

    const mPlain = measure("thread:unattached", plainReq);
    const mProj1 = measure("thread:project_turn1", projTurn1Req);
    const mProj2 = measure("thread:project_turn2_cached", projTurn2Req);
    const mArch = measure("thread:project_archived", projArchivedReq);
    const mHome = measure("home:session_1", homeReq);
    const mRole = measure("role:release_lead", roleReq);

    console.log(
      "PROJECT_BENCHMARK_SUMMARY=" +
        JSON.stringify({ cacheHitsBeforeArchive, mPlain, mProj1, mProj2, mArch, mHome, mRole }),
    );

    expect(mPlain.projectSpecChars).toBe(0);
    expect(mHome.projectSpecChars).toBe(0);
    expect(mRole.projectSpecChars).toBe(0);
    expect(mArch.projectSpecChars).toBe(0);
    expect(mProj1.projectSpecChars).toBeGreaterThan(300);
    expect(projTurn1Req.projectSpec).toContain("双阶段灰度蓝图");
    expect(projTurn2Req.projectSpec).toBe(projTurn1Req.projectSpec);
    expect(cacheHitsBeforeArchive).toBeGreaterThanOrEqual(1);

    // Budget & tool-schema invariants
    expect(mPlain.briefChars).toBeLessThanOrEqual(FOCUSED_BRIEF_BUDGET);
    expect(mProj1.briefChars).toBeLessThanOrEqual(FOCUSED_BRIEF_BUDGET);
    expect(mHome.briefChars).toBeLessThanOrEqual(SITUATION_BUDGET);
    expect(mRole.briefChars).toBeLessThanOrEqual(ROLE_BRIEF_BUDGET);
    expect(mProj1.toolSchemaChars).toBe(mPlain.toolSchemaChars);
    expect(projTurn1Req.brief ?? "").toContain("web-app 已确认约定");
    expect(projTurn1Req.brief ?? "").not.toContain("web-app 未确认推断");

    mac.close();
  }, 45_000);
});
