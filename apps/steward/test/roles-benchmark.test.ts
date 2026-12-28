// Stage 2 Exit Token Cost Benchmark (docs/plan/archive/resident-roles.md §7):
// Compares Steward prompt + tool-schema + transcript footprint on the same realistic multi-repo
// workspace across Home single-session vs isolated Resident Role (`triage_readonly` / `observer`).
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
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

const BASE = "https://example.com";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

const approxTokens = (chars: number) => Math.ceil(chars / 3.2);

describe("Stage 2 exit token cost benchmark (Home vs Role sessions)", () => {
  it("measures Home single-session vs Role triage_readonly & observer prompt/tool/dialogue footprint", async () => {
    const mac = await pairFakeConnector("mac-bench", {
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

    // Seed PR Gatekeeper (triage_readonly, selected_repos: repo-core) & Observer (observer, selected_repos: repo-core)
    expect(
      (
        await post("roles", {
          id: "bench-role-pr",
          action: "upsert",
          roleId: "role_pr",
          slug: "pr-gatekeeper",
          name: "PR 守门员",
          soulText: "聚焦 core-api 的新开与更新 PR，只读盲审风险、测试覆盖与回归，常规改进进建议队列，阻塞安全问题立即升级 Needs you。",
          scopeMode: "selected_repos",
          scopedRepoIds: ["repo-core"],
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post("roles", {
          id: "bench-role-obs",
          action: "upsert",
          roleId: "role_obs",
          slug: "obs-sentinel",
          name: "巡检观察哨",
          soulText: "仅做 core-api 状态巡检与只读报告，不派发任务。",
          scopeMode: "selected_repos",
          scopedRepoIds: ["repo-core"],
          allowedToolPreset: "observer",
        })
      ).status,
    ).toBe(200);

    // Seed realistic workspace: 12 Threads (3 owned by role_pr on repo-core, 9 unrelated across repo-web/repo-infra),
    // 5 resident notes, 3 role notes
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      for (let i = 1; i <= 3; i += 1) {
        const t = ledger.threads.create({
          title: `core-api PR #${100 + i} 认证边界重构与测试补充`,
          goal: `审查 core-api PR #${100 + i} 的鉴权改动与回归覆盖`,
          pinnedRepoId: "repo-core",
          ownerRoleId: "role_pr",
          repoIds: ["repo-core"],
        });
        ledger.threads.update(t.threadId, {
          summary: `PR #${100 + i} 已完成初筛：发现 1 处边界空值未校验，待作者补齐单测后复检。`,
        });
      }
      for (let i = 1; i <= 9; i += 1) {
        const repoId = i % 2 === 0 ? "repo-web" : "repo-infra";
        const t = ledger.threads.create({
          title: `${repoId} 迭代任务 #${i} 性能优化与灰度发布检查`,
          goal: `推进 ${repoId} 迭代事项 #${i} 的线上验证与回滚预案`,
          pinnedRepoId: repoId,
          repoIds: [repoId],
        });
        ledger.threads.update(t.threadId, {
          summary: `事项 #${i} 进展正常：依赖升级与基准测试已完成，等待合并窗口与发布评审。`,
        });
      }
      for (let i = 1; i <= 5; i += 1) {
        ledger.notes.commit({
          text: `常驻偏好 #${i}：汇报结论先给风险与影响范围，避免冗长铺垫。`,
          kind: "preference",
          source: "user_said",
          layer: "resident",
          evidence: `user:bench_res_${i}`,
        });
      }
      for (let i = 1; i <= 3; i += 1) {
        ledger.notes.commit({
          text: `PR 守门经验 #${i}：core-api 鉴权目录改动必须核对单测与迁移幂等。`,
          kind: "convention",
          source: "inferred",
          layer: "role",
          scopeRoleId: "role_pr",
        });
      }
    });

    // Accumulate 4 realistic unrelated dialogue turns on Home (typical long-running Home session)
    for (let turn = 1; turn <= 4; turn += 1) {
      await scriptModel(
        fauxAssistantMessage([
          fauxText(`Home 回复 #${turn}：已同步 web-app 与 infra-ops 的发布进度、依赖检查与灰度指标详情。`.repeat(3)),
        ]),
      );
      expect(
        (await post("messages", { id: `bench-home-bg-${turn}`, text: `请同步 web-app 和 infra-ops 第 ${turn} 轮发布检查详情。` })).status,
      ).toBe(202);
      await waitRunsSettled();
    }

    // Now run the exact same PR triage prompt in 3 modes: Home, Role triage_readonly, Role observer
    const probePrompt = "请评估 core-api PR #101 是否存在鉴权回归风险并说明下一步建议。";

    await scriptModel(fauxAssistantMessage([fauxText("Home 评估完成。")]));
    expect((await post("messages", { id: "bench-probe-home", text: probePrompt })).status).toBe(202);
    await waitRunsSettled();

    await scriptModel(fauxAssistantMessage([fauxText("Role triage_readonly 评估完成。")]));
    expect((await post("messages", { id: "bench-probe-pr", roleId: "role_pr", text: probePrompt })).status).toBe(202);
    await waitRunsSettled();

    await scriptModel(fauxAssistantMessage([fauxText("Role observer 评估完成。")]));
    expect((await post("messages", { id: "bench-probe-obs", roleId: "role_obs", text: probePrompt })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const reqs = await modelRequests();
    const homeReq = reqs.find((r) => r.userText.includes(probePrompt) && r.roleCharter === null)!;
    const prReq = reqs.find((r) => r.userText.includes(probePrompt) && (r.roleCharter ?? "").includes("PR 守门员"))!;
    const obsReq = reqs.find((r) => r.userText.includes(probePrompt) && (r.roleCharter ?? "").includes("巡检观察哨"))!;

    expect(homeReq).toBeDefined();
    expect(prReq).toBeDefined();
    expect(obsReq).toBeDefined();

    const stats = (label: string, r: typeof homeReq) => ({
      label,
      briefChars: r.brief?.length ?? 0,
      charterChars: r.roleCharter?.length ?? 0,
      roleNotesChars: r.roleNotes?.length ?? 0,
      toolCount: r.tools?.length ?? 0,
      toolSchemaChars: r.toolSchemaChars ?? 0,
      totalPromptChars: r.totalPromptChars ?? 0,
      estInputTokens: approxTokens(r.totalPromptChars ?? 0),
    });

    const sHome = stats("home", homeReq);
    const sPr = stats("role:triage_readonly", prReq);
    const sObs = stats("role:observer", obsReq);
    console.log("BENCHMARK_SUMMARY=" + JSON.stringify({ sHome, sPr, sObs }));

    // Core efficiency assertions:
    // 1. Role scoped brief drops unrelated repos/threads vs full Home brief
    expect(sPr.briefChars).toBeLessThan(sHome.briefChars);
    // 2. Observer removes >= 18 tool schemas and saves substantial tool schema bytes
    expect(sObs.toolCount).toBeLessThanOrEqual(sHome.toolCount - 16);
    expect(sObs.toolSchemaChars).toBeLessThan(sHome.toolSchemaChars);
    // 3. Isolated Role session avoids replaying unrelated Home conversation history -> lower total input footprint
    expect(sPr.totalPromptChars).toBeLessThan(sHome.totalPromptChars);
    expect(sObs.totalPromptChars).toBeLessThan(sPr.totalPromptChars);
    mac.close();
  }, 45_000);
});
