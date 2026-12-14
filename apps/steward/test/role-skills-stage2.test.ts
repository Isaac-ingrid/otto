// ADR-0026 Stage 2 tests: server-side managed role skill injection across all 6 buildRepoContextPrefix
// call sites, blind-verifier / advisor isolation, refusal without truncation, resume non-re-injection,
// timeline slug@sha audit, and Role suggestion version binding (`409 skill_changed`).
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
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

type CmdFrame = { kind: string; args: Record<string, unknown> };
const cmdsOf = (mac: { cmds: Array<Record<string, unknown>> }, kind: string): CmdFrame[] =>
  mac.cmds
    .filter((c) => c.kind === kind)
    .map((c) => ({ kind: String(c.kind), args: (c.args ?? {}) as Record<string, unknown> }));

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

describe("ADR-0026 Stage 2: Worker skill injection, gate/advisor isolation, limits, and suggestion version binding", () => {
  it("injects skills across worker, committee, pipeline architect, and split legs while isolating advisor and gate_verifier", async () => {
    const mac = await pairFakeConnector("mac-rs2-all", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    mac.agents = ["pi", "codex"];
    await mac.connect();

    const { post } = await browser();
    expect(
      (
        await post("roles", {
          id: "rs2-role-0001",
          action: "upsert",
          roleId: "role_pr_s2",
          slug: "pr-s2",
          name: "PR 守门员",
          soulText: "负责 PR 盲审与多路分诊。",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);

    let alwaysSha = "";
    let onDemandSha = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sAlways = ledger.roleSkills.upsert({
        slug: "always-redlines",
        name: "岗位红线",
        description: "每次派工必带红线",
        markdown: "# Always Redlines\n- ALWAYS_INJECT_MARKER_001\n",
      });
      alwaysSha = sAlways.sha256;
      const sDemand = ledger.roleSkills.upsert({
        slug: "sql-migration",
        name: "SQL 迁移规范",
        description: "按需检查迁移幂等性",
        markdown: "# SQL Migration\n- DEMAND_INJECT_MARKER_002\n",
      });
      onDemandSha = sDemand.sha256;
      const sRoleOnly = ledger.roleSkills.upsert({
        slug: "triage-only",
        name: "仅岗位分诊",
        description: "仅限 Role 自读",
        markdown: "# Role Only\n- ROLE_ONLY_MARKER_003\n",
      });
      ledger.roleSkills.upsert({
        slug: "home-lib-skill",
        name: "全局库技能",
        description: "未绑定给 Role，但 Home 可按需点名",
        markdown: "# Home Library Skill\n- HOME_LIB_MARKER_004\n",
      });
      ledger.roleSkills.setBindings("role_pr_s2", [
        { skillId: sAlways.skillId, attachMode: "always_worker", priority: 10 },
        { skillId: sDemand.skillId, attachMode: "on_demand", priority: 20 },
        { skillId: sRoleOnly.skillId, attachMode: "role_only", priority: 30 },
      ]);
      ledger.profiles.upsert({
        profileId: "verifier",
        label: "Blind Verifier",
        roleKind: "verifier",
        notes: "Cross-engine blind review",
        deviceHint: null,
        agent: "codex",
        model: null,
        reasoningEffort: "medium",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
      ledger.profiles.upsert({
        profileId: "advisor",
        label: "Advisor",
        roleKind: "advisor",
        notes: "Second opinion",
        deviceHint: null,
        agent: "codex",
        model: null,
        reasoningEffort: "medium",
        defaultMode: "readonly",
        fallbackProfiles: [],
        enabled: true,
      });
    });

    // 1. Role session dispatches worker (always_worker + explicit on_demand); verifies refusal on role_only & unbound
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("start_worker", {
            repoRef: "repo-core",
            newTitle: "检查迁移",
            mode: "readonly",
            prompt: "检查最新 SQL 迁移",
            skillSlugs: ["triage-only"],
            basis: "user_explicit",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("start_worker", {
            repoRef: "repo-core",
            newTitle: "检查迁移",
            mode: "readonly",
            prompt: "检查最新 SQL 迁移",
            skillSlugs: ["home-lib-skill"],
            basis: "user_explicit",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("start_worker", {
            repoRef: "repo-core",
            newTitle: "检查迁移",
            mode: "readonly",
            prompt: "检查最新 SQL 迁移",
            skillSlugs: ["sql-migration"],
            basis: "user_explicit",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("已派发")]),
    );
    expect((await post("messages", { id: "rs2-msg-0001", roleId: "role_pr_s2", text: "派工检查迁移" })).status).toBe(202);
    await waitRunsSettled();
    await mac.waitForCmds(1);
    const reqs1 = await modelRequests();
    expect(reqs1.at(-3)!.lastToolResult).toContain("role_only");
    expect(reqs1.at(-2)!.lastToolResult).toContain("未绑定到当前常驻岗位");

    const startCmd1 = cmdsOf(mac, "start_worker").at(-1)!;
    const prompt1 = String(startCmd1.args.prompt);
    expect(prompt1).toContain("ALWAYS_INJECT_MARKER_001");
    expect(prompt1).toContain("DEMAND_INJECT_MARKER_002");
    expect(prompt1).toContain("[MANAGED_ROLE_SKILL slug=always-redlines");
    expect(prompt1).toContain("[MANAGED_ROLE_SKILL slug=sql-migration");
    expect(prompt1).not.toContain("ROLE_ONLY_MARKER_003");

    // Verify timeline records slug@sha256 audit metadata
    const worker1Id = String(startCmd1.args.workerId);
    const thread1Id = String(startCmd1.args.threadId);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const entries = ledger.timeline.list(thread1Id);
      const disp = entries.find((e) => e.kind === "dispatch");
      const refs = disp?.refs ? (JSON.parse(disp.refs) as { skills?: Array<{ slug: string; sha256: string }> }) : null;
      expect(refs?.skills).toEqual([
        { slug: "always-redlines", sha256: alwaysSha },
        { slug: "sql-migration", sha256: onDemandSha },
      ]);
    });

    // 2. Resume on same idle session does NOT re-inject skills (send / resume),
    // and a 3rd consecutive dispatch ALSO stays on the warm session (M1 regression).
    const waitWorkerIdle = async (wid: string) => {
      let settled = false;
      for (let i = 0; i < 60; i++) {
        await runInDurableObject(ownerStub(), (instance: Steward) => {
          const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
          ledger.applyPendingEvents();
          const w = ledger.workers.get(wid);
          settled = w?.state === "idle" && Boolean(w.sessionId);
        });
        if (settled) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(settled).toBe(true);
    };
    await mac.emit("started", worker1Id, { sessionId: "sess-rs2-1", cwd: "/srv" });
    await mac.emit("report", worker1Id, { type: "report", status: "done", summary: "初查完成" });
    await mac.emit("settled", worker1Id, { type: "settled", outcome: "reported" });
    await waitWorkerIdle(worker1Id);
    const cmdsBeforeResume = mac.cmds.length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const out = await dispatcher.startWorker({
        threadId: thread1Id,
        repoRef: "repo-core",
        mode: "readonly",
        prompt: "补充核对索引",
        ownerRoleId: "role_pr_s2",
        fromRoleSession: true,
        skillSlugs: ["sql-migration"],
        provenance: "user:resume-test",
        cmdId: "cmd-rs2-resume",
      });
      expect(out.kind).toBe("dispatched");
      if (out.kind === "dispatched") expect(out.continuation?.action).toBe("resume");
    });
    await mac.waitForCmds(cmdsBeforeResume + 1);
    const resumeCmd = mac.cmds.slice(cmdsBeforeResume).find((c) => c.kind === "send")!;
    const resumeArgs = resumeCmd.args as Record<string, unknown>;
    expect(String(resumeArgs.text)).not.toContain("ALWAYS_INJECT_MARKER_001");
    expect(String(resumeArgs.text)).not.toContain("MANAGED_ROLE_SKILL");

    // Settle the 2nd dispatch and send a 3rd dispatch with the identical skill set:
    // must STILL resume `worker1Id` rather than dropping the warm session after resume's skill-less timeline row.
    await mac.emit("report", worker1Id, { type: "report", status: "done", summary: "二次复核完成" });
    await mac.emit("settled", worker1Id, { type: "settled", outcome: "reported" });
    await waitWorkerIdle(worker1Id);
    const cmdsBeforeResume2 = mac.cmds.length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const out3 = await dispatcher.startWorker({
        threadId: thread1Id,
        repoRef: "repo-core",
        mode: "readonly",
        prompt: "第三次追问同一会话",
        ownerRoleId: "role_pr_s2",
        fromRoleSession: true,
        skillSlugs: ["sql-migration"],
        provenance: "user:resume-test-3",
        cmdId: "cmd-rs2-resume-3",
      });
      expect(out3.kind).toBe("dispatched");
      if (out3.kind === "dispatched") {
        expect(out3.continuation?.action).toBe("resume");
        expect(out3.workerId).toBe(worker1Id);
      }
    });
    await mac.waitForCmds(cmdsBeforeResume2 + 1);

    // 3. Home dispatching onto a Role-owned Thread inherits always_worker AND can name any library skill;
    //    when Role is archived, Home dispatch does NOT inject Role skills.
    const homeBefore = mac.cmds.length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const out = await dispatcher.startWorker({
        threadId: thread1Id,
        repoRef: "repo-core",
        mode: "readonly",
        freshReview: true,
        prompt: "Home 接续新会话",
        skillSlugs: ["home-lib-skill"],
        provenance: "user:home-test",
        cmdId: "cmd-rs2-home-inherit",
      });
      expect(out.kind).toBe("dispatched");
    });
    await mac.waitForCmds(homeBefore + 1);
    const homeCmd = mac.cmds.slice(homeBefore).find((c) => c.kind === "start_worker")!;
    const homePrompt = String((homeCmd.args as Record<string, unknown>).prompt);
    expect(homePrompt).toContain("ALWAYS_INJECT_MARKER_001");
    expect(homePrompt).toContain("HOME_LIB_MARKER_004");

    // Archive Role -> Home dispatch no longer injects role's always_worker
    const archBefore = mac.cmds.length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.roles.setStatus({ roleId: "role_pr_s2", status: "archived" });
      const outArch = await dispatcher.startWorker({
        threadId: thread1Id,
        repoRef: "repo-core",
        mode: "readonly",
        freshReview: true,
        prompt: "归档后 Home 新会话",
        provenance: "user:home-arch",
        cmdId: "cmd-rs2-home-archived",
      });
      expect(outArch.kind).toBe("dispatched");
      ledger.roles.setStatus({ roleId: "role_pr_s2", status: "active" });
    });
    await mac.waitForCmds(archBefore + 1);
    const archCmd = mac.cmds.slice(archBefore).find((c) => c.kind === "start_worker")!;
    expect(String((archCmd.args as Record<string, unknown>).prompt)).not.toContain("ALWAYS_INJECT_MARKER_001");

    // 4. Committee, Pipeline architect, and Split legs all inject resolved Role skills
    const beforeCmt = mac.cmds.length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const cmt = await dispatcher.spawnCommittee({
        topic: "会诊注入",
        prompt: "分析死锁",
        repoRef: "repo-core",
        newTitle: "会诊技能测试",
        ownerRoleId: "role_pr_s2",
        fromRoleSession: true,
        skillSlugs: ["sql-migration"],
        provenance: "user:cmt-test",
        cmdId: "cmd-rs2-cmt",
      });
      expect(cmt.kind).toBe("spawned");
    });
    await mac.waitForCmds(beforeCmt + 2);
    const cmtCmds = mac.cmds.slice(beforeCmt).filter((c) => c.kind === "start_worker");
    expect(cmtCmds.length).toBe(2);
    for (const cmd of cmtCmds) {
      const p = String((cmd.args as Record<string, unknown>).prompt);
      expect(p).toContain("ALWAYS_INJECT_MARKER_001");
      expect(p).toContain("DEMAND_INJECT_MARKER_002");
    }

    const beforePipe = mac.cmds.length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const pipe = await dispatcher.dispatchPlan({
        topology: "pipeline",
        repoRef: "repo-core",
        newTitle: "Pipeline 技能测试",
        architectPrompt: "输出架构蓝图",
        architectSkillSlugs: ["sql-migration"],
        legs: [
          {
            legId: "leg-a",
            prompt: "实现模块 A",
            contract: { inScope: ["src/a/"] },
            skillSlugs: ["sql-migration"],
          },
        ],
        ownerRoleId: "role_pr_s2",
        fromRoleSession: true,
        provenance: "user:pipe-test",
        cmdId: "cmd-rs2-pipe",
      });
      expect(pipe.kind).toBe("dispatched");
    });
    await mac.waitForCmds(beforePipe + 1);
    const archPlanCmd = mac.cmds.slice(beforePipe).find((c) => c.kind === "start_worker")!;
    const archPlanPrompt = String((archPlanCmd.args as Record<string, unknown>).prompt);
    expect(archPlanPrompt).toContain("ALWAYS_INJECT_MARKER_001");
    expect(archPlanPrompt).toContain("DEMAND_INJECT_MARKER_002");

    const beforeSplit = mac.cmds.length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const split = await dispatcher.dispatchPlan({
        topology: "split",
        repoRef: "repo-core",
        newTitle: "Split 技能测试",
        legs: [
          { legId: "l1", prompt: "改 A", contract: { inScope: ["src/a/"] } },
          { legId: "l2", prompt: "改 B", contract: { inScope: ["src/b/"] }, skillSlugs: ["sql-migration"] },
        ],
        ownerRoleId: "role_pr_s2",
        fromRoleSession: true,
        provenance: "user:split-test",
        cmdId: "cmd-rs2-split",
      });
      expect(split.kind).toBe("dispatched");
    });
    await mac.waitForCmds(beforeSplit + 2);
    const splitCmds = mac.cmds.slice(beforeSplit).filter((c) => c.kind === "start_worker");
    expect(splitCmds).toHaveLength(2);
    const sp0 = String((splitCmds[0]!.args as Record<string, unknown>).prompt);
    const sp1 = String((splitCmds[1]!.args as Record<string, unknown>).prompt);
    expect(sp0).toContain("ALWAYS_INJECT_MARKER_001");
    expect(sp0).not.toContain("DEMAND_INJECT_MARKER_002");
    expect(sp1).toContain("ALWAYS_INJECT_MARKER_001");
    expect(sp1).toContain("DEMAND_INJECT_MARKER_002");

    // 5. Isolation: advisor_consult and gate_verifier NEVER receive Role skills!
    const beforeIso = mac.cmds.length;
    let builderId = "";
    let gateThreadId = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const writeOut = await dispatcher.startWorker({
        newTitle: "门禁隔离测试",
        repoRef: "repo-core",
        mode: "write",
        recipe: "gated-standard",
        contract: { inScope: ["src/"], acceptance: ["pass"] },
        prompt: "修一个问题",
        ownerRoleId: "role_pr_s2",
        fromRoleSession: true,
        provenance: "user:gate-iso",
        cmdId: "cmd-rs2-gate-iso",
      });
      expect(writeOut.kind).toBe("dispatched");
      if (writeOut.kind === "dispatched") {
        builderId = writeOut.workerId;
        gateThreadId = writeOut.threadId;
      }
    });
    await mac.waitForCmds(beforeIso + 1);
    const builderCmd = mac.cmds.slice(beforeIso).find((c) => c.kind === "start_worker")!;
    expect(String((builderCmd.args as Record<string, unknown>).prompt)).toContain("ALWAYS_INJECT_MARKER_001");

    const beforeAdv = mac.cmds.length;
    await mac.emit("started", builderId, { sessionId: "sess-builder-iso", cwd: "/srv/wt", branch: "otto/iso-test" });
    await mac.emit("proposal", builderId, {
      kind: "advisor_consult",
      question: "并发锁顺序怎么保证不死锁？",
      triedAndRuledOut: "已排查单层互斥锁",
      relevantFiles: ["src/a.ts"],
      proposalKey: "rs2-adv-iso-1",
    });
    await mac.waitForCmds(beforeAdv + 1);
    const advCmd = mac.cmds.slice(beforeAdv).find((c) => c.kind === "start_worker")!;
    expect(String((advCmd.args as Record<string, unknown>).prompt)).toContain("同侪只读二诊请求");
    expect(String((advCmd.args as Record<string, unknown>).prompt)).not.toContain("ALWAYS_INJECT_MARKER_001");
    expect(String((advCmd.args as Record<string, unknown>).prompt)).not.toContain("MANAGED_ROLE_SKILL");

    const beforeGate = mac.cmds.length;
    await mac.emit("report", builderId, {
      type: "report",
      status: "done",
      summary: "已修复",
      changes: ["src/a.ts"],
      gateReceipt: {
        passed: true,
        checkedAt: Date.now(),
        attempt: 1,
        changedFiles: ["src/a.ts"],
        outOfScopeFiles: [],
        doNotEditViolations: [],
        commands: [],
        summary: "ok",
      },
    });
    await mac.emit("settled", builderId, { type: "settled", outcome: "reported" });
    await mac.waitForCmds(beforeGate + 1);
    const verifierCmd = mac.cmds.slice(beforeGate).find((c) => c.kind === "start_worker")!;
    expect(verifierCmd).toBeDefined();
    expect(String((verifierCmd.args as Record<string, unknown>).prompt)).not.toContain("ALWAYS_INJECT_MARKER_001");
    expect(String((verifierCmd.args as Record<string, unknown>).prompt)).not.toContain("MANAGED_ROLE_SKILL");
  });

  it("refuses dispatch without silent truncation on count/byte overflow and returns 409 skill_changed on stale suggestion accept", async () => {
    const mac = await pairFakeConnector("mac-rs2-lim", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    await mac.connect();

    const { post, getJson } = await browser();
    expect(
      (
        await post("roles", {
          id: "rs2-role-lim-1",
          action: "upsert",
          roleId: "role_lim",
          slug: "lim-guard",
          name: "限额守门员",
          soulText: "测试上限与版本绑定。",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);

    let s1Id = "";
    let s1Sha = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const s1 = ledger.roleSkills.upsert({
        slug: "big-one",
        name: "大技能 1",
        description: "7KB 规范 1",
        markdown: `# Big 1\n${"x".repeat(7_000)}\n`,
      });
      s1Id = s1.skillId;
      s1Sha = s1.sha256;
      const s2 = ledger.roleSkills.upsert({
        slug: "big-two",
        name: "大技能 2",
        description: "7KB 规范 2",
        markdown: `# Big 2\n${"y".repeat(7_000)}\n`,
      });
      const s3 = ledger.roleSkills.upsert({
        slug: "big-three",
        name: "大技能 3",
        description: "7KB 规范 3",
        markdown: `# Big 3\n${"z".repeat(7_000)}\n`,
      });
      const s4 = ledger.roleSkills.upsert({
        slug: "tiny-four",
        name: "小技能 4",
        description: "小规范",
        markdown: "# Tiny\n- ok\n",
      });
      ledger.roleSkills.setBindings("role_lim", [
        { skillId: s1.skillId, attachMode: "always_worker", priority: 10 },
        { skillId: s2.skillId, attachMode: "on_demand", priority: 20 },
        { skillId: s3.skillId, attachMode: "on_demand", priority: 30 },
        { skillId: s4.skillId, attachMode: "on_demand", priority: 40 },
      ]);
    });

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const overCount = await dispatcher.startWorker({
        newTitle: "超数量测试",
        repoRef: "repo-core",
        mode: "readonly",
        prompt: "test",
        ownerRoleId: "role_lim",
        fromRoleSession: true,
        skillSlugs: ["big-two", "big-three", "tiny-four"],
        provenance: "user:over-count",
        cmdId: "cmd-over-count",
      });
      expect(overCount.kind).toBe("refused");
      if (overCount.kind === "refused") expect(overCount.error).toBe("skill_limit_exceeded");

      const overBytes = await dispatcher.startWorker({
        newTitle: "超字节测试",
        repoRef: "repo-core",
        mode: "readonly",
        prompt: "test",
        ownerRoleId: "role_lim",
        fromRoleSession: true,
        skillSlugs: ["big-two", "big-three"],
        provenance: "user:over-bytes",
        cmdId: "cmd-over-bytes",
      });
      expect(overBytes.kind).toBe("refused");
      if (overBytes.kind === "refused") expect(overBytes.error).toBe("skill_limit_exceeded");
    });

    // Role creates a start_worker suggestion -> binds skillVersions -> Owner edits skill -> Accept returns 409 skill_changed!
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("suggest_role_action", {
            dedupeKey: "sug-skill-ver-1",
            severity: "info",
            title: "用规范修代码",
            rationale: "附带 tiny-four 规范",
            proposedAction: {
              kind: "start_worker",
              newTitle: "带技能修复",
              repoRef: "repo-core",
              mode: "write",
              prompt: "修复问题",
              skillSlugs: ["tiny-four"],
            },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("已提交建议")]),
    );
    expect((await post("messages", { id: "rs2-sug-msg-1", roleId: "role_lim", text: "提交修复建议" })).status).toBe(202);
    await waitRunsSettled();

    const rolesRes = await getJson<{
      suggestionsByRole: Record<
        string,
        Array<{
          suggestionId: string;
          createdAt: number;
          actionSummary?: { summary: string; details: { skills?: Array<{ slug: string; sha256: string }> } };
        }>
      >;
    }>("roles");
    const sug = rolesRes.data.suggestionsByRole["role_lim"]![0]!;
    expect(sug.actionSummary?.details.skills?.map((s) => s.slug)).toEqual(["big-one", "tiny-four"]);
    expect(sug.actionSummary?.summary).toContain(`big-one@${s1Sha.slice(0, 7)}`);

    // Update big-one skill via control plane before Owner accepts suggestion
    expect(
      (
        await post("role-skills", {
          id: "rs2-edit-big1",
          action: "upsert",
          skillId: s1Id,
          slug: "big-one",
          name: "大技能 1 (v2)",
          description: "更新后的规范",
          markdown: "# Big 1 v2\n- Changed rule\n",
          expectedSha256: s1Sha,
        })
      ).status,
    ).toBe(200);

    // Accepting the stale suggestion MUST fail with 409 skill_changed and enqueue zero commands
    const cmdsBeforeAccept = mac.cmds.length;
    const acceptStale = await post("roles/role_lim/suggestions", {
      id: "rs2-accept-stale-1",
      action: "accept",
      suggestionId: sug.suggestionId,
      expectedCreatedAt: sug.createdAt,
    });
    expect(acceptStale.status).toBe(409);
    expect(((await acceptStale.json()) as { error: string }).error).toBe("skill_changed");
    expect(mac.cmds.length).toBe(cmdsBeforeAccept);

    // SOL-M4 & SOL-M5: expectedSkillVersions mismatch is refused inside Dispatcher.startWorker,
    // and requesting a new on-demand skill on an idle worker's Thread forces `new_session` instead of silent resume.
    let m5ThreadId = "";
    let m5FirstWorkerId = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const first = await dispatcher.startWorker({
        newTitle: "Skill resume guard thread",
        repoRef: "repo-core",
        mode: "readonly",
        prompt: "First run without tiny-four",
        ownerRoleId: "role_lim",
        fromRoleSession: true,
        provenance: "user:rs2-m5-1",
        cmdId: "cmd-rs2-m5-1",
      });
      expect(first.kind).toBe("dispatched");
      if (first.kind !== "dispatched") return;
      m5ThreadId = first.threadId;
      m5FirstWorkerId = first.workerId;
    });
    await mac.emit("started", m5FirstWorkerId, { sessionId: "sess-m5-1" });
    await mac.emit("report", m5FirstWorkerId, { status: "done", summary: "done first" });
    await mac.emit("settled", m5FirstWorkerId, { outcome: "reported" });
    let m5Settled = false;
    for (let i = 0; i < 60; i++) {
      await runInDurableObject(ownerStub(), (instance: Steward) => {
        const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
        ledger.applyPendingEvents();
        const w = ledger.workers.get(m5FirstWorkerId);
        m5Settled = w?.state === "idle" && Boolean(w.sessionId);
      });
      if (m5Settled) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(m5Settled).toBe(true);
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.applyPendingEvents();

      const mismatch = await dispatcher.startWorker({
        threadId: m5ThreadId,
        repoRef: "repo-core",
        mode: "readonly",
        prompt: "Stale expectedSkillVersions",
        ownerRoleId: "role_lim",
        fromRoleSession: true,
        skillSlugs: ["tiny-four"],
        expectedSkillVersions: [{ slug: "tiny-four", sha256: "0".repeat(64) }],
        provenance: "user:rs2-m4",
        cmdId: "cmd-rs2-m4",
      });
      expect(mismatch.kind).toBe("refused");
      if (mismatch.kind === "refused") expect(mismatch.error).toBe("skill_changed");

      const withNewSkill = await dispatcher.startWorker({
        threadId: m5ThreadId,
        repoRef: "repo-core",
        mode: "readonly",
        prompt: "Second run WITH tiny-four",
        ownerRoleId: "role_lim",
        fromRoleSession: true,
        skillSlugs: ["tiny-four"],
        provenance: "user:rs2-m5-2",
        cmdId: "cmd-rs2-m5-2",
      });
      expect(withNewSkill.kind).toBe("dispatched");
      if (withNewSkill.kind === "dispatched") {
        expect(withNewSkill.continuation?.action).toBe("new_session");
        expect(withNewSkill.continuation?.reason).toBe("skill_changed");
        expect(withNewSkill.workerId).not.toBe(m5FirstWorkerId);
        const dispatchRow = ledger.timeline
          .list(m5ThreadId)
          .filter((e) => e.kind === "dispatch")
          .find((e) => e.refs?.includes(withNewSkill.workerId));
        expect(dispatchRow?.text).toContain("岗位技能已更新");
        expect(dispatchRow?.text).toMatch(/新增 tiny-four@[0-9a-f]{7}/);
      }

      // Explicit freshReview keeps its own reason (no regression).
      const fresh = await dispatcher.startWorker({
        threadId: m5ThreadId,
        repoRef: "repo-core",
        mode: "readonly",
        prompt: "Fresh look please",
        ownerRoleId: "role_lim",
        fromRoleSession: true,
        skillSlugs: ["tiny-four"],
        freshReview: true,
        provenance: "user:rs2-m5-3",
        cmdId: "cmd-rs2-m5-3",
      });
      expect(fresh.kind).toBe("dispatched");
      if (fresh.kind === "dispatched") {
        expect(fresh.continuation?.reason).toBe("fresh_review");
      }
    });
  });
});
