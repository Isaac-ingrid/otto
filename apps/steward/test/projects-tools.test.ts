// ADR-0025 Stage 2 Step 4 regression tests (§5.4 & §7.1):
// - Steward tools `project_info`, `project_create`, `project_attach_thread` (existing vs `newTitle`
//   standby `topic` Thread with zero Worker dispatch), and `thread_dep_add` (`no_merge_observer`).
// - Provenance & session guards: `route:` / `routine:` / `webhook:` / `event` turns allow only
//   `project_info`; `observer` exposes only `project_info`; Thread sub-sessions forbid
//   `project_create` & `project_attach_thread(newTitle)` and enforce single-writer boundaries.
// - Role `add_thread_dep` workflow: Role cannot call `thread_dep_add` in any turn (including
//   `route:` and `user:`), proposes via `suggest_role_action`, Owner approval adds edge, and
//   cycle / `MAX_DEPS_PER_THREAD` failures mark suggestion `failed` & echo reason on card.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MAX_DEPS_PER_THREAD } from "@isaac2ingrid/protocol";
import { exposedToolRemovalNames } from "../src/llm/role-tools.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind, messageEvent, modelRequests, ownerStub,
  pairFakeConnector, postEvent, resetLedgerState, scriptModel, waitRunsSettled, webLogin,
} from "./helpers.ts";

const BASE = `${"https"}://example.com`;
const SERVER_AUTH = { "content-type": "application/json", Authorization: "Bearer test-server-key-not-a-secret" };
const httpsUrl = (host: string, path: string) => `${"https"}://${host}/${path}`;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function signGitHub(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return `sha256=${[...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function browser() {
  const cookie = await webLogin();
  const getWs = async () =>
    (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as {
      csrf: string;
      attention: Array<{ id: string; text?: string; title?: string; buttons: Array<{ label: string; action?: string }> }>;
      messages: Array<{ id: string; role: string; text?: string }>;
    };
  const { csrf } = await getWs();
  const headers = { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf };
  const post = (path: string, body: unknown) =>
    SELF.fetch(`${BASE}/app/api/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { getWs, post };
}

describe("ADR-0025 Stage 2 Step 4: Steward project/dependency tools, provenance/session guards, and Role add_thread_dep suggestions", () => {
  it("executes project_create -> project_attach_thread(existing + newTitle=B) -> thread_dep_add -> project_info in Home user: turn without dispatching on B", async () => {
    const mac = await pairFakeConnector("mac-ptools", {
      autorun: false, agents: ["pi"],
      repos: [
        { repoId: "repo-api", name: "api", remote: "git@github.com:acme/api.git" },
        { repoId: "repo-web", name: "web", remote: "git@github.com:acme/web.git" },
      ],
    });
    await mac.connect();

    let tExisting = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      tExisting = ledger.threads.create({ title: "Stage A API", goal: "Ship endpoints", pinnedRepoId: "repo-api" }).threadId;
      ledger.projects.upsert({ name: "Another project", slug: "another-project" });
    });

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("project_create", {
            name: "Auth V2 Rollout", slug: "auth-v2", goal: "Cross-repo auth rollout",
            specText: "## Shared Spec\nUse Ed25519 JWTs across api and web.", repoIds: ["repo-api", "repo-web"],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("project_attach_thread", { projectId: "#auth-v2", threadId: tExisting }),
          fauxToolCall("project_attach_thread", {
            projectId: "#auth-v2", newTitle: "Stage B Web UI", goal: "Consume new JWT endpoints", pinnedRepoId: "repo-web",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("项目与待命阶段已创建。")]),
    );

    await postEvent(messageEvent({ text: "建项目 auth-v2 并挂入阶段 A 和新建待命阶段 B" }));
    await waitRunsSettled();

    let projId = "";
    let tStandbyB = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const proj = ledger.projects.bySlug("auth-v2");
      expect(proj).not.toBeNull();
      projId = proj!.projectId;
      expect(proj!.specText).toContain("Ed25519 JWTs");
      expect(proj!.repoIds).toEqual(["repo-api", "repo-web"]);
      expect(ledger.threads.get(tExisting)?.projectId).toBe(projId);

      const standby = ledger.threads.list().find((t) => t.title === "Stage B Web UI");
      expect(standby).toBeDefined();
      tStandbyB = standby!.threadId;
      expect(standby!.kind).toBe("topic");
      expect(standby!.projectId).toBe(projId);
      expect(standby!.pinnedRepoId).toBe("repo-web");
      expect(standby!.createdFromMsg).toBeTruthy();
      expect(standby!.createdFromMsg!.startsWith("user:")).toBe(false);
      expect(ledger.threads.repoIds(tStandbyB)).toContain("repo-web");
      expect(ledger.workers.listByThread(tStandbyB)).toHaveLength(0);
    });

    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("thread_dep_add", { threadId: tStandbyB, dependsOnThreadId: tExisting, satisfyOn: "pr_merged", prUrl: httpsUrl("github.com", "acme/api/pull/77") })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("thread_dep_add", { threadId: tExisting, dependsOnThreadId: tStandbyB })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("project_attach_thread", { projectId: "#another-project", threadId: tExisting })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("project_info", { slug: "auth-v2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("已建立跨仓 PR 依赖并核对项目摘要。")]),
    );

    await postEvent(messageEvent({ text: "让阶段 B 等 acme/api#77 合并后再启动" }));
    await waitRunsSettled();

    const reqs = await modelRequests();
    expect(reqs.at(-4)?.lastToolResult ?? "").toContain("no_merge_observer");
    expect(reqs.at(-4)?.lastToolResult ?? "").toContain("github:acme/api#pr:77");
    expect(reqs.at(-3)?.lastToolResult ?? "").toContain(`检测到阻塞依赖成环：${tExisting} -> ${tStandbyB} -> ${tExisting}`);
    expect(reqs.at(-2)?.lastToolResult ?? "").toContain("跨项目移动只能由 Owner");
    expect(reqs.at(-1)?.lastToolResult ?? "").toContain("Ed25519 JWTs");
    expect(reqs.at(-1)?.lastToolResult ?? "").toContain("blocked");

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.threads.get(tExisting)?.projectId).toBe(projId);
      expect(ledger.deps.statusOf(tStandbyB).depStatus).toBe("blocked");
    });
  });

  it("enforces tool exposure & hard guards across observer/triage_readonly presets, Thread sub-sessions, and non-user event turns", async () => {
    const mac = await pairFakeConnector("mac-pguards", {
      autorun: false, agents: ["pi"],
      repos: [
        { repoId: "repo-allowed", name: "allowed", remote: "git@github.com:acme/allowed.git" },
        { repoId: "repo-secret", name: "secret", remote: "git@github.com:acme/secret.git" },
      ],
    });
    await mac.connect();
    const { post } = await browser();

    let tSub = "";
    let tOther = "";
    let tUp = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const obs = ledger.roles.upsert({
        roleId: "role_obs", slug: "obs", name: "Observer", soulText: "Observe only",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "observer",
      });
      const tri = ledger.roles.upsert({
        roleId: "role_tri", slug: "tri", name: "Triage", soulText: "Triage allowed repo",
        scopeMode: "selected_repos", scopedRepoIds: ["repo-allowed"], allowedToolPreset: "triage_readonly",
      });
      ledger.roles.setPiSession(obs.roleId, "901");
      ledger.roles.setPiSession(tri.roleId, "902");

      tUp = ledger.threads.create({ title: "Upstream Base", goal: "" }).threadId;
      tSub = ledger.threads.create({ title: "Subtopic Session Thread", goal: "" }).threadId;
      tOther = ledger.threads.create({ title: "Other Thread", goal: "" }).threadId;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      sql`UPDATE sh_thread SET piSessionId = '903' WHERE threadId = ${tSub}`;

      const obsRemoved = exposedToolRemovalNames(ledger, "901");
      expect(obsRemoved.has("project_create")).toBe(true);
      expect(obsRemoved.has("project_attach_thread")).toBe(true);
      expect(obsRemoved.has("thread_dep_add")).toBe(true);
      expect(obsRemoved.has("project_info")).toBe(false);

      const triRemoved = exposedToolRemovalNames(ledger, "902");
      expect(triRemoved.has("thread_dep_add")).toBe(true);
      expect(triRemoved.has("project_create")).toBe(false);
      expect(triRemoved.has("project_attach_thread")).toBe(false);

      const subRemoved = exposedToolRemovalNames(ledger, "903");
      expect(subRemoved.has("project_create")).toBe(true);
      expect(subRemoved.has("thread_dep_add")).toBe(false);
      sql`UPDATE sh_thread SET piSessionId = NULL WHERE threadId = ${tSub}`;
      sql`UPDATE sh_resident_role SET piSessionId = NULL`;
      sql`DELETE FROM sh_session_usage_cursor`;
    });

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("project_create", { name: "Illegal Sub Proj", slug: "illegal-sub" }, { id: "tc_sub_1" }),
          fauxToolCall("project_attach_thread", { projectId: "#none", newTitle: "Illegal Sub Standby" }, { id: "tc_sub_2" }),
          fauxToolCall("thread_dep_add", { threadId: tOther, dependsOnThreadId: tUp }, { id: "tc_sub_3" }),
          fauxToolCall("thread_dep_add", { dependsOnThreadId: tUp }, { id: "tc_sub_4" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("子话题依赖已设置。")]),
    );
    expect((await post("messages", { id: "req-sub-msg-1", text: "给当前子话题加前置依赖", threadId: tSub, surfaceScope: "thread" })).status).toBe(202);
    await waitRunsSettled();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.projects.bySlug("illegal-sub")).toBeNull();
      expect(ledger.deps.statusOf(tOther).depStatus).toBe("none");
      expect(ledger.deps.statusOf(tSub).depStatus).toBe("blocked");
    });

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("project_info", {}),
          fauxToolCall("project_create", { name: "Event Proj", slug: "event-proj" }),
          fauxToolCall("thread_dep_add", { threadId: tOther, dependsOnThreadId: tUp }),
          fauxToolCall("no_action", { reason: "event turn check" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("")]),
    );
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.wakes.queue("event", "test:event:proj-guard", "⟦event test⟧ check project tools", { priority: "high" });
    });
    await ownerStub().drainWakes();
    await waitRunsSettled();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.projects.bySlug("event-proj")).toBeNull();
      expect(ledger.deps.statusOf(tOther).depStatus).toBe("none");
    });

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("project_create", { name: "Secret Proj", slug: "secret-proj", repoIds: ["repo-secret"] }),
          fauxToolCall("project_create", { name: "Allowed Proj", slug: "allowed-proj", repoIds: ["repo-allowed"] }),
          fauxToolCall("project_attach_thread", { projectId: "#allowed-proj", newTitle: "Role Standby Task", pinnedRepoId: "repo-allowed" }),
          fauxToolCall("thread_dep_add", { threadId: tOther, dependsOnThreadId: tUp }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("岗位内创建完成。")]),
    );
    expect((await post("messages", { id: "req-tri-chat", roleId: "role_tri", text: "创建项目并建待命事项" })).status).toBe(202);
    await waitRunsSettled();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.projects.bySlug("secret-proj")).toBeNull();
      const allowedProj = ledger.projects.bySlug("allowed-proj");
      expect(allowedProj).not.toBeNull();
      const roleThread = ledger.threads.list().find((t) => t.title === "Role Standby Task");
      expect(roleThread?.projectId).toBe(allowedProj!.projectId);
      expect(roleThread?.ownerRoleId).toBe("role_tri");
      expect(roleThread?.kind).toBe("topic");
      expect(ledger.deps.statusOf(tOther).depStatus).toBe("none");
    });
  });

  it("blocks thread_dep_add in route: webhook turns, accepts Role add_thread_dep suggestions, and marks/echoes cycle or max-deps approval failures", async () => {
    const { getWs, post } = await browser();
    expect((await post("roles", { id: "req-seed-gk", action: "seed_template", templateId: "pr-gatekeeper" })).status).toBe(200);
    const ghSecret = "gh-step4-route-secret";
    expect(
      (await SELF.fetch(`${BASE}/api/inbound-sources`, {
        method: "POST", headers: SERVER_AUTH, body: JSON.stringify({ action: "configure", source: "github", secret: ghSecret }),
      })).status,
    ).toBe(200);

    let tUp = "";
    let tDown = "";
    let tCapTarget = "";
    const extraUpIds: string[] = [];
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      tUp = ledger.threads.create({ title: "Schema Migration", goal: "" }).threadId;
      tDown = ledger.threads.create({ title: "API Consumer", goal: "", ownerRoleId: "role_pr_gatekeeper" }).threadId;
      tCapTarget = ledger.threads.create({ title: "Capped Consumer", goal: "", ownerRoleId: "role_pr_gatekeeper" }).threadId;
      for (let i = 0; i <= MAX_DEPS_PER_THREAD; i++) {
        extraUpIds.push(ledger.threads.create({ title: `Extra Up ${i}`, goal: "" }).threadId);
      }
    });

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("thread_dep_add", { threadId: tDown, dependsOnThreadId: tUp }),
          fauxToolCall("suggest_role_action", {
            dedupeKey: "dep:down-on-up", severity: "info", title: "让 API Consumer 依赖 Schema Migration",
            rationale: "需先完成迁移再改接口",
            proposedAction: { kind: "add_thread_dep", threadId: tDown, dependsOnThreadId: tUp, satisfyOn: "report_done" },
          }),
          fauxToolCall("suggest_role_action", {
            dedupeKey: "dep:cycle-back", severity: "urgent", title: "反向依赖测试环检测",
            rationale: "若先挂上 tDown->tUp，此条批准时将成环",
            proposedAction: { kind: "add_thread_dep", threadId: tUp, dependsOnThreadId: tDown, satisfyOn: "report_done" },
          }),
          fauxToolCall("suggest_role_action", {
            dedupeKey: "dep:max-cap", severity: "info", title: "超上限依赖测试", rationale: "测试 MAX_DEPS_PER_THREAD 失败回显",
            proposedAction: { kind: "add_thread_dep", threadId: tCapTarget, dependsOnThreadId: extraUpIds[MAX_DEPS_PER_THREAD]!, satisfyOn: "manual" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("")]),
    );

    const prPayload = JSON.stringify({
      action: "opened", number: 51, repository: { full_name: "acme/api" },
      pull_request: { number: 51, title: "Route dep test", merged: false, head: { sha: "abcd1234ef00" }, html_url: httpsUrl("github.com", "acme/api/pull/51") },
    });
    expect(
      (await SELF.fetch(`${BASE}/owner/in/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json", "x-github-event": "pull_request",
          "x-github-delivery": "deliv-step4-51", "x-hub-signature-256": await signGitHub(ghSecret, prPayload),
        },
        body: prPayload,
      })).status,
    ).toBe(202);
    await ownerStub().drainWakes();
    await waitRunsSettled();

    let sugValidId = "";
    let sugValidTs = 0;
    let sugCycleId = "";
    let sugCapId = "";
    let sugCapTs = 0;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await instance.deliverOutbound();
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.deps.statusOf(tDown).depStatus).toBe("none");

      const sugs = ledger.roleSuggestions.list("role_pr_gatekeeper");
      const valid = sugs.find((s) => s.dedupeKey === "dep:down-on-up")!;
      const cyc = sugs.find((s) => s.dedupeKey === "dep:cycle-back")!;
      const cap = sugs.find((s) => s.dedupeKey === "dep:max-cap")!;
      expect(valid).toBeDefined();
      expect(cyc).toBeDefined();
      expect(cap).toBeDefined();
      sugValidId = valid.suggestionId;
      sugValidTs = valid.createdAt;
      sugCycleId = cyc.suggestionId;
      sugCapId = cap.suggestionId;
      sugCapTs = cap.createdAt;

      for (let i = 0; i < MAX_DEPS_PER_THREAD; i++) {
        ledger.deps.add({ threadId: tCapTarget, dependsOnThreadId: extraUpIds[i]!, satisfyOn: "manual", createdBy: "user:seed" });
      }
    });

    const acceptOkRes = await post("roles/role_pr_gatekeeper/suggestions", {
      id: "req-accept-dep-ok", action: "accept", suggestionId: sugValidId, expectedCreatedAt: sugValidTs,
    });
    expect(acceptOkRes.status).toBe(200);
    const acceptOkBody = (await acceptOkRes.json()) as { edge: { createdBy: string }; depStatus: string };
    expect(acceptOkBody.edge.createdBy).toBe("user:web:req-accept-dep-ok");
    expect(acceptOkBody.depStatus).toBe("blocked");

    const wsBefore = await getWs();
    const urgentCard = wsBefore.attention.find((a) => a.id.startsWith(`roleurgent:${sugCycleId}:`));
    expect(urgentCard).toBeDefined();
    expect((await post("actions", { id: "act-approve-cycle-card", cardId: urgentCard!.id, action: `rolesug:${sugCycleId}:accept` })).status).toBe(202);

    const capFailRes = await post("roles/role_pr_gatekeeper/suggestions", {
      id: "req-accept-dep-cap", action: "accept", suggestionId: sugCapId, expectedCreatedAt: sugCapTs,
    });
    expect(capFailRes.status).toBe(400);
    expect(((await capFailRes.json()) as { error: string }).error).toBe("max_deps_exceeded");

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await instance.deliverOutbound();
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const cycRow = ledger.roleSuggestions.get(sugCycleId)!;
      expect(cycRow.status).toBe("failed");
      expect(cycRow.rationale).toContain(`dependency_cycle_detected (${tUp} -> ${tDown} -> ${tUp})`);
      const capRow = ledger.roleSuggestions.get(sugCapId)!;
      expect(capRow.status).toBe("failed");
      expect(capRow.rationale).toContain("max_deps_exceeded");
    });

    const wsAfter = await getWs();
    expect(wsAfter.attention.some((a) => a.id === urgentCard!.id)).toBe(false);
    expect(wsAfter.messages.some((m) => (m.text ?? "").includes(`dependency_cycle_detected（检测到依赖成环：${tUp} → ${tDown} → ${tUp}）`))).toBe(true);
  });
});
