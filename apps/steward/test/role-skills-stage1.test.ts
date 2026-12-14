// ADR-0026 Stage 1 tests: managed skill ledger, control-plane HTTP APIs (auth/CSRF/Origin/idempotency),
// cached `otto-role-skills-index` section, and `read_role_skill` across user / observer / route / Home.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MAX_SKILLS_PER_ROLE, ROLE_SKILL_INDEX_BUDGET } from "@isaac2ingrid/protocol";
import { renderRoleSkillsIndexSection } from "../src/llm/role-skill-tools.ts";
import { RoleSkillStoreError } from "../src/ledger.ts";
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
const EVIL_ORIGIN = `${"https"}://evil.example`;

async function githubSig(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return "sha256=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const ws = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as { csrf: string };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method: "POST",
      headers: {
        cookie,
        origin: BASE,
        "content-type": "application/json",
        "x-csrf-token": ws.csrf,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const getJson = async <T>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  return { cookie, csrf: ws.csrf, post, getJson };
}

describe("ADR-0026 Stage 1: managed role skills ledger, APIs, index section, and read_role_skill", () => {
  it("enforces ledger invariants: slug uniqueness, secret rejection, CAS conflict, skill_in_use, binding caps, and archive inertness", async () => {
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.roles.upsert({
        roleId: "role_pr",
        slug: "pr-guard",
        name: "PR 守门员",
        soulText: "审阅 PR 风险。",
        scopeMode: "all_repos",
        scopedRepoIds: [],
        allowedToolPreset: "triage_readonly",
      });

      const s1 = ledger.roleSkills.upsert({
        slug: "sec-audit",
        name: "安全审查",
        description: "检查鉴权与输入边界",
        markdown: "# Security\r\n- Check CSRF\r\n",
      });
      expect(s1.markdown).toBe("# Security\n- Check CSRF\n");
      expect(s1.sha256).toMatch(/^[0-9a-f]{64}$/);

      // Duplicate slug refused
      expect(() =>
        ledger.roleSkills.upsert({
          slug: "sec-audit",
          name: "Dup",
          description: "Dup",
          markdown: "# Dup",
        }),
      ).toThrowError(RoleSkillStoreError);

      // High-confidence secret refused
      try {
        ledger.roleSkills.upsert({
          slug: "bad-secret",
          name: "Leak",
          description: "Desc",
          markdown: "token = ghp_1234567890abcdef123456",
        });
        expect.unreachable("should reject secret");
      } catch (e) {
        expect((e as RoleSkillStoreError).code).toBe("secret_detected");
      }

      // CAS mismatch refused
      try {
        ledger.roleSkills.upsert({
          skillId: s1.skillId,
          slug: "sec-audit",
          name: "Updated",
          description: "Updated",
          markdown: "# Updated",
          expectedSha256: "0".repeat(64),
        });
        expect.unreachable("should reject CAS mismatch");
      } catch (e) {
        expect((e as RoleSkillStoreError).code).toBe("sha256_conflict");
      }

      // Bind to role_pr, then attempt delete -> skill_in_use
      const bound = ledger.roleSkills.setBindings("role_pr", [
        { skillId: s1.skillId, attachMode: "always_worker", priority: 10 },
      ]);
      expect(bound).toHaveLength(1);
      expect(bound[0]!.slug).toBe("sec-audit");

      try {
        ledger.roleSkills.remove(s1.skillId, s1.sha256);
        expect.unreachable("should reject deleting bound skill");
      } catch (e) {
        expect((e as RoleSkillStoreError).code).toBe("skill_in_use");
        expect(((e as RoleSkillStoreError).details as { roles: unknown[] }).roles).toHaveLength(1);
      }

      // Archived Role renders no active bindings, refuses new non-empty bindings, reactivates on restore
      ledger.roles.setStatus({ roleId: "role_pr", status: "archived" });
      expect(ledger.roleSkills.forRole("role_pr")).toEqual([]);
      expect(ledger.roleSkills.bindingsRawForRole("role_pr")).toHaveLength(1);
      try {
        ledger.roleSkills.setBindings("role_pr", [{ skillId: s1.skillId, attachMode: "on_demand", priority: 50 }]);
        expect.unreachable("should refuse non-empty binding on archived role");
      } catch (e) {
        expect((e as RoleSkillStoreError).code).toBe("role_archived");
      }
      ledger.roles.setStatus({ roleId: "role_pr", status: "active" });
      expect(ledger.roleSkills.forRole("role_pr")).toHaveLength(1);

      // Binding cap MAX_SKILLS_PER_ROLE = 12
      const extraIds: string[] = [s1.skillId];
      for (let i = 0; i < MAX_SKILLS_PER_ROLE; i++) {
        const created = ledger.roleSkills.upsert({
          slug: `skill-${String(i).padStart(2, "0")}`,
          name: `Skill ${i}`,
          description: `检查项 ${i}：核验接口权限边界、输入校验、SQLite 事务一致性、重试幂等、错误处理与并发状态回归测试覆盖清单。`,
          markdown: `# Skill ${i}\n- detail ${i}\n`,
        });
        extraIds.push(created.skillId);
      }
      try {
        ledger.roleSkills.setBindings(
          "role_pr",
          extraIds.map((skillId, idx) => ({ skillId, attachMode: "on_demand", priority: idx * 10 })),
        );
        expect.unreachable("should reject > MAX_SKILLS_PER_ROLE");
      } catch (e) {
        expect((e as RoleSkillStoreError).code).toBe("max_skills_exceeded");
      }

      // Bind exact MAX_SKILLS_PER_ROLE and verify index truncation <= ROLE_SKILL_INDEX_BUDGET with "另有 N 个"
      ledger.roleSkills.setBindings(
        "role_pr",
        extraIds.slice(0, MAX_SKILLS_PER_ROLE).map((skillId, idx) => ({
          skillId,
          attachMode: idx === 0 ? "always_worker" : "on_demand",
          priority: idx * 10,
        })),
      );
      const role = ledger.roles.get("role_pr");
      const rendered = renderRoleSkillsIndexSection(ledger, role);
      expect(rendered).toBeDefined();
      expect(rendered!.length).toBeLessThanOrEqual(ROLE_SKILL_INDEX_BUDGET);
      expect(rendered).toContain("sec-audit [always_worker]");
      expect(rendered).toMatch(/另有 \d+ 个/);

      // Unbind all then delete succeeds
      ledger.roleSkills.setBindings("role_pr", []);
      const removed = ledger.roleSkills.remove(s1.skillId, s1.sha256);
      expect(removed).toEqual({ deleted: true, skillId: s1.skillId, slug: "sec-audit" });
    });
  });

  it("enforces session auth, CSRF, same-origin Origin, idempotency, and CAS on /app/api/role-skills & /roles/:id/skills", async () => {
    expect((await SELF.fetch(`${BASE}/app/api/role-skills`)).status).toBe(401);
    const { cookie, csrf, post, getJson } = await browser();

    // Cross-origin & bad CSRF blocked with 403
    for (const path of ["role-skills", "roles/role_a/skills"]) {
      expect(
        (
          await SELF.fetch(`${BASE}/app/api/${path}`, {
            method: "POST",
            headers: { cookie, origin: EVIL_ORIGIN, "content-type": "application/json", "x-csrf-token": csrf },
            body: JSON.stringify({ id: "req_12345678", action: "upsert" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await SELF.fetch(`${BASE}/app/api/${path}`, {
            method: "POST",
            headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": "wrong" },
            body: JSON.stringify({ id: "req_12345678", action: "upsert" }),
          })
        ).status,
      ).toBe(403);
    }

    // Create role + managed skill via control plane
    expect(
      (
        await post("roles", {
          id: "rs-api-role-1",
          action: "upsert",
          roleId: "role_api_test",
          slug: "api-guard",
          name: "API 守门员",
          soulText: "负责接口审查。",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);

    const createRes1 = await post("role-skills", {
      id: "rs-create-0001",
      action: "upsert",
      slug: "api-checklist",
      name: "API 清单",
      description: "检查幂等、鉴权和错误码",
      markdown: "# API Checklist\n- Check idempotency\n",
    });
    expect(createRes1.status).toBe(200);
    const created1 = (await createRes1.json()) as {
      ok: boolean;
      skill: { skillId: string; slug: string; sha256: string; markdown: string };
    };
    expect(created1.ok).toBe(true);

    // Same request id replays identically; different payload returns 409 id_conflict
    const createReplay = await post("role-skills", {
      id: "rs-create-0001",
      action: "upsert",
      slug: "api-checklist",
      name: "API 清单",
      description: "检查幂等、鉴权和错误码",
      markdown: "# API Checklist\n- Check idempotency\n",
    });
    expect(createReplay.status).toBe(200);
    expect(((await createReplay.json()) as typeof created1).skill.skillId).toBe(created1.skill.skillId);

    const createConflict = await post("role-skills", {
      id: "rs-create-0001",
      action: "upsert",
      slug: "other-slug",
      name: "Other",
      description: "Other",
      markdown: "# Other\n",
    });
    expect(createConflict.status).toBe(409);

    // List omits markdown; detail returns markdown + sha256
    const listRes = await getJson<{ skills: Array<Record<string, unknown>> }>("role-skills");
    expect(listRes.status).toBe(200);
    expect(listRes.data.skills).toHaveLength(1);
    expect(listRes.data.skills[0]).not.toHaveProperty("markdown");

    const detailRes = await getJson<{ skill: { markdown: string; sha256: string } }>(
      `role-skills/${created1.skill.skillId}`,
    );
    expect(detailRes.status).toBe(200);
    expect(detailRes.data.skill.markdown).toBe("# API Checklist\n- Check idempotency\n");

    // Bind skill to role (idempotent)
    const bindRes = await post("roles/role_api_test/skills", {
      id: "rs-bind-0001",
      bindings: [{ skillId: created1.skill.skillId, attachMode: "always_worker", priority: 20 }],
    });
    expect(bindRes.status).toBe(200);
    const bindReplay = await post("roles/role_api_test/skills", {
      id: "rs-bind-0001",
      bindings: [{ skillId: created1.skill.skillId, attachMode: "always_worker", priority: 20 }],
    });
    expect(bindReplay.status).toBe(200);

    // Deleting while bound returns 409 skill_in_use AND leaks zero `pending` sh_web_request rows (R1-M1)
    const delBusy = await post("role-skills", {
      id: "rs-del-busy-1",
      action: "remove",
      skillId: created1.skill.skillId,
      expectedSha256: created1.skill.sha256,
    });
    expect(delBusy.status).toBe(409);
    expect(((await delBusy.json()) as { error: string }).error).toBe("skill_in_use");
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.webRequests.pending().filter((r) => r.id.startsWith("role-skills:"))).toHaveLength(0);
    });

    // Exceeding MAX_SKILLS_PER_ROLE (13 bindings) returns explicit 400 max_skills_exceeded (R1-S2)
    const tooManyRes = await post("roles/role_api_test/skills", {
      id: "rs-bind-toomany",
      bindings: Array.from({ length: 13 }, (_, i) => ({
        skillId: `skl_01ARZ3NDEKTSV4RRFFQ69G5F${String(i).padStart(2, "0")}`,
        attachMode: "on_demand",
        priority: i,
      })),
    });
    expect(tooManyRes.status).toBe(400);
    expect(((await tooManyRes.json()) as { error: string }).error).toBe("max_skills_exceeded");

    // Unbind then remove succeeds
    expect(
      (await post("roles/role_api_test/skills", { id: "rs-unbind-001", bindings: [] })).status,
    ).toBe(200);
    const delOk = await post("role-skills", {
      id: "rs-del-ok-001",
      action: "remove",
      skillId: created1.skill.skillId,
      expectedSha256: created1.skill.sha256,
    });
    expect(delOk.status).toBe(200);
    expect((await getJson(`role-skills/${created1.skill.skillId}`)).status).toBe(404);
  });

  it("renders otto-role-skills-index only for bound active/paused Roles and gates read_role_skill across Home, observer, route:, and cross-Role", async () => {
    const mac = await pairFakeConnector("mac-rs-1", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    await mac.connect();

    const { post } = await browser();

    // Two Roles: observer Role with skill A, triage_readonly Role with skill B (plus inbound route)
    for (const role of [
      {
        id: "rs-rt-role-obs",
        roleId: "role_obs",
        slug: "obs-patrol",
        name: "巡检观察员",
        soulText: "只读巡检汇总。",
        allowedToolPreset: "observer",
      },
      {
        id: "rs-rt-role-pr",
        roleId: "role_pr_rt",
        slug: "pr-rt",
        name: "PR 守门员",
        soulText: "审阅入站 PR。",
        allowedToolPreset: "triage_readonly",
      },
    ]) {
      expect(
        (
          await post("roles", {
            action: "upsert",
            scopeMode: "all_repos",
            scopedRepoIds: [],
            ...role,
          })
        ).status,
      ).toBe(200);
    }

    let skillObsId = "";
    let skillPrId = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      skillObsId = ledger.roleSkills.upsert({
        slug: "obs-sop",
        name: "巡检 SOP",
        description: "汇总日报与告警升级条件",
        markdown: "# Observer SOP\n- Escalate P0 immediately\n",
      }).skillId;
      skillPrId = ledger.roleSkills.upsert({
        slug: "pr-sec-check",
        name: "PR 安全检查",
        description: "审查权限变更与敏感路径",
        markdown: "# PR Security Check\n- Inspect auth middleware diffs\n",
      }).skillId;
      ledger.roleSkills.setBindings("role_obs", [
        { skillId: skillObsId, attachMode: "role_only", priority: 10 },
      ]);
      ledger.roleSkills.setBindings("role_pr_rt", [
        { skillId: skillPrId, attachMode: "on_demand", priority: 10 },
      ]);
      await instance.configureInboundSource("github", "gh_sec_rs_test_1234", null);
      ledger.inboundRoutes.upsert({
        routeId: "rt_pr_skills",
        source: "github",
        repoId: "repo-core",
        repoPattern: "acme/core",
        eventTypes: ["pull_request"],
        targetRoleId: "role_pr_rt",
        threadStrategy: "by_external_ref",
        priority: 10,
        enabled: true,
      });
    });

    // 1. Home session: zero otto-role-skills-index and read_role_skill removed from tools
    await scriptModel(fauxAssistantMessage([fauxText("Home ok")]));
    expect((await post("messages", { id: "rs-home-1", text: "查看现状" })).status).toBe(202);
    await waitRunsSettled();
    const homeReq = (await modelRequests()).at(-1)!;
    expect(homeReq.roleSkillsIndex).toBeNull();
    expect(homeReq.tools).not.toContain("read_role_skill");

    // 2. Observer Role session: sees otto-role-skills-index, can read own skill, refused cross-Role skill
    await scriptModel(
      fauxAssistantMessage([fauxToolCall("read_role_skill", { slug: "obs-sop" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("read_role_skill", { slug: "pr-sec-check" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Observer done")]),
    );
    expect(
      (await post("messages", { id: "rs-obs-msg-1", roleId: "role_obs", text: "按 SOP 巡检" })).status,
    ).toBe(202);
    await waitRunsSettled();
    const obsReqs = await modelRequests();
    const obsTurn1 = obsReqs.at(-3)!;
    const obsTurn2 = obsReqs.at(-2)!;
    const obsTurn3 = obsReqs.at(-1)!;
    expect(obsTurn1.roleSkillsIndex).toContain("obs-sop [role_only]");
    expect(obsTurn1.roleSkillsIndex).not.toContain("pr-sec-check");
    expect(obsTurn1.tools).toContain("read_role_skill");
    expect(obsTurn2.lastToolResult).toContain("Escalate P0 immediately");
    expect(obsTurn3.lastToolResult).toContain("未绑定到当前岗位");

    // 3. route: webhook turn on role_pr_rt: read_role_skill is permitted under route: provenance!
    await scriptModel(
      fauxAssistantMessage([fauxToolCall("read_role_skill", { slug: "pr-sec-check" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("no_action", { reason: "已阅读安全清单" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("done")]),
    );
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/core" },
      pull_request: {
        number: 88,
        title: "Touch auth middleware",
        html_url: "https://github.com/acme/core/pull/88",
        user: { login: "alice" },
        head: { ref: "feat/auth", sha: "deadbeef1234567890" },
        base: { ref: "main" },
      },
    });
    const whRes = await SELF.fetch(`${BASE}/owner/in/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-rs-88",
        "x-hub-signature-256": await githubSig("gh_sec_rs_test_1234", payload),
      },
      body: payload,
    });
    expect(whRes.status).toBe(202);
    await waitRunsSettled();
    const prReqs = await modelRequests();
    expect(prReqs.some((r) => r.lastToolResult.includes("Inspect auth middleware diffs"))).toBe(true);
    expect(prReqs.some((r) => r.roleSkillsIndex?.includes("pr-sec-check [on_demand]"))).toBe(true);
  });
});
