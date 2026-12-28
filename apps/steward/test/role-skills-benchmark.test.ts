// ADR-0012 Stage 1 Exit Token Cost Benchmark (docs/plan/archive/managed-role-skills.md §6 & §7):
// Compares Steward prompt sections + tool-schema + transcript input footprint on a Role session
// with 0 / 6 / 12 bound managed skills, verifies cache-key stability across turns, and confirms
// zero `otto-role-skills-index` injection on Home.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { MAX_SKILLS_PER_ROLE, ROLE_SKILL_INDEX_BUDGET } from "@isaac2ingrid/protocol";
import { roleSkillsIndexCacheStatsForTest } from "../src/llm/role-skill-tools.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  modelRequests,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
  webLogin,
} from "./helpers.ts";

const BASE = `${"https"}://example.com`;
const approxTokens = (chars: number) => Math.ceil(chars / 3.2);

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0012 Stage 1 exit token cost benchmark (otto-role-skills-index)", () => {
  it("measures 0 / 6 / 12 bound skills on the same Role topology and verifies Home zero overhead", async () => {
    const mac = await pairFakeConnector("mac-rs-bench", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core-api", remote: "git@github.com:acme/core-api.git" }],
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

    const roleIds = ["role_bench_0", "role_bench_6", "role_bench_12"] as const;
    for (const [idx, roleId] of roleIds.entries()) {
      expect(
        (
          await post("roles", {
            id: `rsb-role-${idx}`,
            action: "upsert",
            roleId,
            slug: `pr-bench-${idx}`,
            name: `PR 守门员 ${idx}`,
            soulText: "审阅新提交的 PR 变更风险、并发边界与测试覆盖，必要时提出岗位建议或升级至 Needs you。",
            scopeMode: "all_repos",
            scopedRepoIds: [],
            allowedToolPreset: "triage_readonly",
          })
        ).status,
      ).toBe(200);
    }

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const skillIds: string[] = [];
      for (let i = 0; i < MAX_SKILLS_PER_ROLE; i++) {
        const s = ledger.roleSkills.upsert({
          slug: `check-${String(i + 1).padStart(2, "0")}`,
          name: `检查清单 ${i + 1}`,
          description: `核查场景 ${i + 1} 的权限边界、SQLite 事务一致性、跨机幂等重试、回滚路径与关键回归测试覆盖标准。`,
          markdown: `# Checklist ${i + 1}\n${"- Verify invariant\n".repeat(12)}`,
        });
        skillIds.push(s.skillId);
      }
      ledger.roleSkills.setBindings(
        "role_bench_6",
        skillIds.slice(0, 6).map((skillId, i) => ({
          skillId,
          attachMode: i === 0 ? "always_worker" : "on_demand",
          priority: (i + 1) * 10,
        })),
      );
      ledger.roleSkills.setBindings(
        "role_bench_12",
        skillIds.map((skillId, i) => ({
          skillId,
          attachMode: i === 0 ? "always_worker" : "on_demand",
          priority: (i + 1) * 10,
        })),
      );
    });

    const promptText = "汇报当前岗位关注重点，无需派工。";

    // Role with 0 skills
    await scriptModel(fauxAssistantMessage([fauxText("0 skills ok")]));
    expect((await post("messages", { id: "rsb-msg-0", roleId: "role_bench_0", text: promptText })).status).toBe(202);
    await waitRunsSettled();
    const r0 = (await modelRequests()).at(-1)!;

    // Role with 6 skills (turn 1 + turn 2 cache hit)
    await scriptModel(fauxAssistantMessage([fauxText("6 skills t1")]));
    expect((await post("messages", { id: "rsb-msg-6-1", roleId: "role_bench_6", text: promptText })).status).toBe(202);
    await waitRunsSettled();
    const r6t1 = (await modelRequests()).at(-1)!;

    await scriptModel(fauxAssistantMessage([fauxText("6 skills t2")]));
    expect((await post("messages", { id: "rsb-msg-6-2", roleId: "role_bench_6", text: "继续确认" })).status).toBe(202);
    await waitRunsSettled();
    const r6t2 = (await modelRequests()).at(-1)!;

    // Role with 12 skills (bounded <= 800 chars with overflow)
    await scriptModel(fauxAssistantMessage([fauxText("12 skills ok")]));
    expect((await post("messages", { id: "rsb-msg-12", roleId: "role_bench_12", text: promptText })).status).toBe(202);
    await waitRunsSettled();
    const r12 = (await modelRequests()).at(-1)!;

    // Home session
    await scriptModel(fauxAssistantMessage([fauxText("Home ok")]));
    expect((await post("messages", { id: "rsb-home-1", text: promptText })).status).toBe(202);
    await waitRunsSettled();
    const rHome = (await modelRequests()).at(-1)!;

    let cacheStats = { size: 0, hits: 0, misses: 0, keys: [] as string[] };
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      cacheStats = roleSkillsIndexCacheStatsForTest(ledger);
    });

    expect(r0.roleSkillsIndex).toBeNull();
    expect(r6t1.roleSkillsIndex).not.toBeNull();
    expect(r6t1.roleSkillsIndex!.length).toBeLessThanOrEqual(ROLE_SKILL_INDEX_BUDGET);
    expect(r6t2.roleSkillsIndex).toBe(r6t1.roleSkillsIndex);
    expect(cacheStats.hits).toBeGreaterThanOrEqual(1);
    expect(r12.roleSkillsIndex).not.toBeNull();
    expect(r12.roleSkillsIndex!.length).toBeLessThanOrEqual(ROLE_SKILL_INDEX_BUDGET);
    expect(r12.roleSkillsIndex).toMatch(/另有 \d+ 个/);
    expect(rHome.roleSkillsIndex).toBeNull();

    const rows = [
      { scene: "role_0_skills", indexChars: r0.roleSkillsIndex?.length ?? 0, tools: r0.tools?.length ?? 0, toolSchemaChars: r0.toolSchemaChars ?? 0, totalChars: r0.totalPromptChars ?? 0, approxTokens: approxTokens(r0.totalPromptChars ?? 0) },
      { scene: "role_6_skills_t1", indexChars: r6t1.roleSkillsIndex?.length ?? 0, tools: r6t1.tools?.length ?? 0, toolSchemaChars: r6t1.toolSchemaChars ?? 0, totalChars: r6t1.totalPromptChars ?? 0, approxTokens: approxTokens(r6t1.totalPromptChars ?? 0) },
      { scene: "role_6_skills_t2", indexChars: r6t2.roleSkillsIndex?.length ?? 0, tools: r6t2.tools?.length ?? 0, toolSchemaChars: r6t2.toolSchemaChars ?? 0, totalChars: r6t2.totalPromptChars ?? 0, approxTokens: approxTokens(r6t2.totalPromptChars ?? 0), cacheHits: cacheStats.hits },
      { scene: "role_12_skills", indexChars: r12.roleSkillsIndex?.length ?? 0, tools: r12.tools?.length ?? 0, toolSchemaChars: r12.toolSchemaChars ?? 0, totalChars: r12.totalPromptChars ?? 0, approxTokens: approxTokens(r12.totalPromptChars ?? 0) },
      { scene: "home_session", indexChars: rHome.roleSkillsIndex?.length ?? 0, tools: rHome.tools?.length ?? 0, toolSchemaChars: rHome.toolSchemaChars ?? 0, totalChars: rHome.totalPromptChars ?? 0, approxTokens: approxTokens(rHome.totalPromptChars ?? 0) },
    ];
    console.log("ADR0026_STAGE1_BENCHMARK=" + JSON.stringify(rows));
  });
});
