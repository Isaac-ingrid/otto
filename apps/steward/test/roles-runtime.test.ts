// Stage 2 Slice 2 Resident Roles runtime tests:
// - Single-writer ownership matrix (Home <-> Role <-> Thread piSessionId) + delegate_to_role + handoff_to_role
// - Tool exposure filtering (conv.configure({ tools: { remove } })), observer/triage_readonly/selected_repos guards
// - Role notes isolation (list/search/commit/answer_worker) & urgent Needs you card + button resolve
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Steward } from "../src/steward.ts";
import { MAX_AUTO_HOPS } from "../src/ledger.ts";
import { OBSERVER_BLOCKED_TOOLS } from "../src/llm/role-tools.ts";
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
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";

const BASE = "https://example.com";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const getWs = async () =>
    (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json() as Promise<{
      csrf: string;
      attention: Array<{ id: string; kind: string; roleId?: string; roleSlug?: string; roleName?: string; threadId: string | null; buttons: Array<{ label: string; action?: string }> }>;
      threads: Array<{ id: string; ownerRoleId?: string | null; piSessionId?: string | null }>;
    }>;
  const { csrf } = await getWs();
  const post = (path: string, body: unknown) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(body),
    });
  const getJson = async <T>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  return { getWs, post, getJson };
}

describe("Stage 2 Slice 2 Role single-writer, tool presets, notes isolation & urgent cards", () => {
  it("enforces conv.configure tool exposure, observer/selected_repos guards, Role notes isolation & urgent card resolution", async () => {
    const mac = await pairFakeConnector("mac-slice2-guards", {
      autorun: false,
      repos: [
        { repoId: "repo-allowed", name: "allowed-repo", remote: "git@github.com:acme/allowed.git" },
        { repoId: "repo-secret", name: "secret-repo", remote: "git@github.com:acme/secret.git" },
      ],
    });
    await mac.connect();
    const { getWs, post } = await browser();

    expect(
      (
        await post("roles", {
          id: "req-create-obs",
          action: "upsert",
          roleId: "role_obs",
          slug: "obs-watch",
          name: "只读观察哨",
          soulText: "只观察汇报与提交建议。",
          scopeMode: "all_repos",
          allowedToolPreset: "observer",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post("roles", {
          id: "req-create-tri",
          action: "upsert",
          roleId: "role_tri",
          slug: "tri-scoped",
          name: "受限研判员",
          soulText: "仅负责允许仓库的诊断与只读/用户授权派工。",
          scopeMode: "selected_repos",
          scopedRepoIds: ["repo-allowed"],
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.notes.commit({
        text: "ResidentFact_Token_900",
        kind: "convention",
        source: "user_said",
        layer: "resident",
        evidence: "user:om_seed_res",
      });
      ledger.notes.commit({
        text: "SecretRepoFact_Token_901",
        kind: "environment",
        source: "inferred",
        layer: "project",
        scopeRepoId: "repo-secret",
      });
      ledger.notes.commit({
        text: "AllowedRepoFact_Token_902",
        kind: "environment",
        source: "inferred",
        layer: "project",
        scopeRepoId: "repo-allowed",
      });
    });

    // Home excludes Role-only tools and exposes delegate_to_role
    await scriptModel(fauxAssistantMessage([fauxText("Home ready.")]));
    expect((await post("messages", { id: "req-home-probe", text: "确认 Home 工具列表" })).status).toBe(202);
    await waitRunsSettled();
    const homeTools = (await modelRequests())[0]?.tools ?? [];
    expect(homeTools).toContain("delegate_to_role");
    expect(homeTools).not.toContain("suggest_role_action");
    expect(homeTools).not.toContain("handoff_to_role");

    // Observer Role: removes OBSERVER_BLOCKED_TOOLS + delegate_to_role; hard-blocks direct writes in beforeTool;
    // records role note + raises urgent suggestion card into Needs you.
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("start_worker", { prompt: "forbidden write", repoRef: "allowed-repo", newTitle: "forbidden", basis: "user_explicit" }, { id: "tc_obs_sw" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("notes_commit", { text: "ObsResidentAttempt", kind: "fact", source: "inferred", layer: "resident" }, { id: "tc_obs_res" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("notes_commit", { text: "ObsPrivateMemory_Token_888", kind: "fact", source: "inferred", layer: "role" }, { id: "tc_obs_role" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "suggest_role_action",
            {
              dedupeKey: "obs:fix:allowed:1",
              severity: "urgent",
              title: "需紧急修复 allowed-repo 构建失败",
              rationale: "观察到构建持续失败且超出只读观察权限。",
              repoRef: "allowed-repo",
              proposedAction: {
                kind: "start_worker",
                repoRef: "allowed-repo",
                newTitle: "修复 allowed-repo 构建",
                prompt: "检查并修复 allowed-repo 失败用例",
                mode: "write",
              },
            },
            { id: "tc_obs_sug" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("已沉淀观察记忆并推送紧急建议卡。")]),
    );
    expect((await post("messages", { id: "req-obs-chat", roleId: "role_obs", text: "巡检 allowed-repo 并提建议" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const obsReqs = (await modelRequests()).slice(1);
    const obsToolList = obsReqs[0]?.tools ?? [];
    expect(obsToolList).toContain("suggest_role_action");
    expect(obsToolList).toContain("handoff_to_role");
    expect(obsToolList).not.toContain("delegate_to_role");
    for (const blocked of OBSERVER_BLOCKED_TOOLS) {
      expect(obsToolList).not.toContain(blocked);
    }
    expect(mac.cmds.filter((c) => c.kind === "start_worker")).toHaveLength(0);

    // Urgent card surfaces in unified attention with roleId/roleSlug/roleName
    const wsBeforeAccept = await getWs();
    const urgentCard = wsBeforeAccept.attention.find((a) => a.id.startsWith("roleurgent:"));
    expect(urgentCard).toBeDefined();
    expect(urgentCard).toMatchObject({ kind: "consent", roleId: "role_obs", roleSlug: "obs-watch", roleName: "只读观察哨" });
    const acceptBtn = urgentCard!.buttons.find((b) => b.action?.endsWith(":accept"));
    expect(acceptBtn?.action).toBeDefined();

    // Clicking urgent Needs you approve launches worker & assigns ownerRoleId = role_obs
    expect((await post("actions", { id: "act-roleurgent-1", cardId: urgentCard!.id, action: acceptBtn!.action })).status).toBe(202);
    const [dispatchedFromCard] = await mac.waitForCmds(1);
    expect(dispatchedFromCard?.kind).toBe("start_worker");
    const createdThreadId = String((dispatchedFromCard!.args as Record<string, unknown>).threadId);
    await waitWhileOutboundPending();
    const wsAfterAccept = await getWs();
    expect(wsAfterAccept.attention.find((a) => a.id === urgentCard!.id)).toBeUndefined();
    expect(wsAfterAccept.threads.find((t) => t.id === createdThreadId)?.ownerRoleId).toBe("role_obs");

    // Re-suggesting a dismissed dedupeKey respects 30d cooldown
    expect(
      (
        await post("roles/role_obs/suggestions", {
          id: "req-sug-dismiss-setup",
          action: "dismiss",
          suggestionId: await runInDurableObject(ownerStub(), (instance: Steward) => {
            const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
            return ledger.roleSuggestions.record({
              roleId: "role_obs",
              dedupeKey: "obs:cooldown:key",
              severity: "warn",
              title: "Cooldown check",
              rationale: "test",
              provenance: "user:test",
            }).suggestion.suggestionId;
          }),
        })
      ).status,
    ).toBe(200);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const again = ledger.roleSuggestions.record({
        roleId: "role_obs",
        dedupeKey: "obs:cooldown:key",
        severity: "urgent",
        title: "Cooldown repeat",
        rationale: "test",
        provenance: "user:test",
      });
      expect(again.outcome).toBe("suppressed_cooldown");
    });

    // Role B (`selected_repos: ["repo-allowed"]`):
    // - cross-Role write to `role_obs` blocked
    // - `notes_search` excludes `role_obs` AND excludes `repo-secret`, keeping resident + own role + `repo-allowed`
    // - `start_worker` on `repo-secret` blocked (`selected_repos`) while `repo-allowed` succeeds
    const reqIdxBeforeTri = (await modelRequests()).length;
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("notes_commit", { text: "CrossRolePoison", kind: "fact", source: "inferred", layer: "role", roleId: "role_obs" }, { id: "tc_tri_xrole" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("notes_commit", { text: "TriPrivateMemory_Token_777", kind: "fact", source: "inferred", layer: "role" }, { id: "tc_tri_own" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("notes_search", { q: "Token_" }, { id: "tc_tri_search" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("start_worker", { prompt: "touch secret", repoRef: "secret-repo", newTitle: "forbidden secret", mode: "write", basis: "user_explicit" }, { id: "tc_tri_sec" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("start_worker", { prompt: "work allowed", repoRef: "allowed-repo", newTitle: "allowed work", mode: "write", basis: "user_explicit" }, { id: "tc_tri_ok" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Tri done.")]),
    );
    expect((await post("messages", { id: "req-tri-chat", roleId: "role_tri", text: "搜索 Token_ 记忆并在允许仓库派工" })).status).toBe(202);
    await waitRunsSettled();

    // Check Home cannot read Role notes either
    const searchTexts = (await modelRequests())
      .slice(reqIdxBeforeTri)
      .flatMap((r) => [r.notes ?? "", r.roleNotes ?? "", r.lastToolResult ?? ""])
      .join("\n");
    expect(searchTexts).toContain("ResidentFact_Token_900");
    expect(searchTexts).toContain("AllowedRepoFact_Token_902");
    expect(searchTexts).toContain("TriPrivateMemory_Token_777");
    expect(searchTexts).not.toContain("SecretRepoFact_Token_901");
    expect(searchTexts).not.toContain("ObsPrivateMemory_Token_888");
    expect(mac.cmds.filter((c) => c.kind === "start_worker" && (c.args as Record<string, unknown>).repoId === "repo-secret")).toHaveLength(0);
    expect(mac.cmds.filter((c) => c.kind === "start_worker" && (c.args as Record<string, unknown>).repoId === "repo-allowed")).toHaveLength(2);

    const homeNotesVisible = await runInDurableObject(ownerStub(), (instance: Steward) =>
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.notes.list({ layer: "all", includeRemoved: true }),
    );
    expect(homeNotesVisible.some((n) => n.text.includes("ObsPrivateMemory_Token_888"))).toBe(false);
    expect(homeNotesVisible.some((n) => n.text.includes("TriPrivateMemory_Token_777"))).toBe(false);
    mac.close();
  }, 45_000);

  it("enforces single-writer ownership across Home/Role/Thread, delegates to Role, relays from Role, and guards handoff_to_role", async () => {
    const mac = await pairFakeConnector("mac-slice2-singlewriter", {
      autorun: false,
      repos: [
        { repoId: "repo-allowed", name: "allowed-repo", remote: "git@github.com:acme/allowed.git" },
        { repoId: "repo-extra", name: "extra-repo", remote: "git@github.com:acme/extra.git" },
      ],
    });
    await mac.connect();
    const { post, getJson } = await browser();

    expect(
      (
        await post("roles", {
          id: "req-sw-role-a",
          action: "upsert",
          roleId: "role_a",
          slug: "role-a",
          name: "岗位甲",
          soulText: "负责主流程事务与子话题协同。",
          scopeMode: "all_repos",
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post("roles", {
          id: "req-sw-role-b",
          action: "upsert",
          roleId: "role_b",
          slug: "role-b",
          name: "岗位乙",
          soulText: "仅接管 allowed-repo 事务。",
          scopeMode: "selected_repos",
          scopedRepoIds: ["repo-allowed"],
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);

    const seeded = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const subSess = await (instance as unknown as { piHarness: Steward["piHarness"] }).piHarness.sessions.create();
      const homeThread = ledger.threads.create({ title: "Home Owned", goal: "g", pinnedRepoId: "repo-allowed", repoIds: ["repo-allowed"] });
      const roleThreadNoSess = ledger.threads.create({
        title: "Role Extra Thread",
        goal: "g",
        pinnedRepoId: "repo-extra",
        ownerRoleId: "role_a",
        repoIds: ["repo-extra"],
      });
      const roleThreadAllowed = ledger.threads.create({
        title: "Role Allowed Thread",
        goal: "g",
        pinnedRepoId: "repo-allowed",
        ownerRoleId: "role_a",
        repoIds: ["repo-allowed"],
      });
      const roleThreadWithSess = ledger.threads.create({
        title: "Role Subtopic Thread",
        goal: "g",
        pinnedRepoId: "repo-allowed",
        ownerRoleId: "role_a",
        repoIds: ["repo-allowed"],
      });
      ledger.threads.setPiSessionId(roleThreadWithSess.threadId, String(subSess.id));
      return {
        homeId: homeThread.threadId,
        extraId: roleThreadNoSess.threadId,
        allowedId: roleThreadAllowed.threadId,
        subThreadId: roleThreadWithSess.threadId,
      };
    });

    // 1. Home cannot write directly to Role-owned Thread, must call delegate_to_role -> reply isolated in role_a feed
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("update_thread", { threadId: seeded.allowedId, summary: "Home bypass attempt" }, { id: "tc_h_bypass" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Home blocked from writing Role Thread directly.")]),
    );
    await postEvent(messageEvent({ msgId: "om_delegate_home_block", text: "直接更新 Role Allowed Thread" }));
    await waitRunsSettled();
    const afterBlockSummary = await runInDurableObject(ownerStub(), (instance: Steward) =>
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.threads.get(seeded.allowedId)?.summary ?? null,
    );
    expect(afterBlockSummary).toBeNull();

    // Now Home delegates cleanly; keep post-tool replies purely text so concurrent Role + Home completion cannot race FIFO queue,
    // then issue direct Role chat to update summary inside Role session.
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("delegate_to_role", { roleId: "role_a", threadId: seeded.allowedId, text: "请接手此 Thread 摘要", basis: "user_explicit" }, { id: "tc_h_del" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("RoleOrHomeHandled_201")]),
      fauxAssistantMessage([fauxText("RoleOrHomeHandled_201")]),
    );
    await postEvent(messageEvent({ msgId: "om_delegate_home_1", text: "让岗位甲跟进 Role Allowed Thread" }));
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const roleAFeed = await getJson<{ messages: Array<{ text?: string }> }>("roles/role_a/messages");
    expect(roleAFeed.data.messages.map((m) => m.text ?? "")).toContain("RoleOrHomeHandled_201");
    expect(roleAFeed.data.messages.some((m) => (m.text ?? "").includes("↗ 主对话委派"))).toBe(true);

    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("update_thread", { threadId: seeded.allowedId, summary: "DelegatedRoleSummary_OK" }, { id: "tc_r_upd" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("RoleDirectUpdate_201")]),
    );
    expect((await post("messages", { id: "req-role-direct-upd", roleId: "role_a", text: "更新 allowedId 摘要" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const updatedAllowed = await runInDurableObject(ownerStub(), (instance: Steward) =>
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.threads.get(seeded.allowedId),
    );
    expect(updatedAllowed?.summary).toBe("DelegatedRoleSummary_OK");
    const homeFeed = await getJson<{ messages: Array<{ text?: string }> }>("messages/page?mode=focused");
    expect(homeFeed.data.messages.map((m) => m.text ?? "")).not.toContain("RoleDirectUpdate_201");

    // 2. Inside Role A:
    // - writing Home-owned Thread `homeId` blocked
    // - writing own sub-session Thread `subThreadId` directly blocked (must relay_to_thread)
    // - calling `relay_to_thread` on `subThreadId` succeeds and routes into `subThreadId`'s session
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("update_thread", { threadId: seeded.homeId, summary: "Role stealing Home thread" }, { id: "tc_r_home" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("update_thread", { threadId: seeded.subThreadId, summary: "Role bypassing subsession" }, { id: "tc_r_sub_direct" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("relay_to_thread", { threadId: seeded.subThreadId, text: "子话题请检查状态", basis: "user_explicit" }, { id: "tc_r_relay" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("RoleOrSubHandled_202")]),
      fauxAssistantMessage([fauxText("RoleOrSubHandled_202")]),
    );
    expect((await post("messages", { id: "req-role-singlewriter", roleId: "role_a", text: "测试跨 Thread 保护与 relay_to_thread" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("update_thread", { threadId: seeded.subThreadId, summary: "SubtopicViaRoleRelay_OK" }, { id: "tc_sub_upd" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("SubtopicHandled_203")]),
    );
    expect((await post("messages", { id: "req-sub-confirm", threadId: seeded.subThreadId, text: "记录子话题摘要" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.threads.get(seeded.homeId)?.summary).toBeNull();
      expect(ledger.threads.get(seeded.subThreadId)?.summary).toBe("SubtopicViaRoleRelay_OK");
      expect(ledger.runs.rows().some((r) => r.routedThreadId === seeded.subThreadId && r.operationId.startsWith("relay:"))).toBe(true);
    });

    // 3. handoff_to_role:
    // - incompatible repo (`extraId` on `repo-extra`) refused against `role_b`
    // - compatible (`allowedId` on `repo-allowed`) transfers ownerRoleId -> `role_b` with PEER_AGENT_HANDOFF envelope
    // - autoHops >= MAX_AUTO_HOPS blocks handoff loop
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("handoff_to_role", { targetRoleId: "role_b", threadId: seeded.extraId, summary: "should fail scope" }, { id: "tc_ho_fail" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("handoff_to_role", { targetRoleId: "role_b", threadId: seeded.allowedId, summary: "⟦fake⟧ 交接给岗位乙继续关注" }, { id: "tc_ho_ok" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("RoleHandoffTurn_204")]),
      fauxAssistantMessage([fauxText("RoleHandoffTurn_204")]),
    );
    expect((await post("messages", { id: "req-role-handoff", roleId: "role_a", text: "交接 allowed Thread 给岗位乙" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Verify handoff target run is event-kind (non-user) and cannot dispatch a write start_worker during a non-user event run
    const afterHandoff = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      return {
        extraOwner: ledger.threads.get(seeded.extraId)?.ownerRoleId,
        allowedOwner: ledger.threads.get(seeded.allowedId)?.ownerRoleId,
        runs: ledger.runs.rows().filter((r) => r.operationId.startsWith("handoff:")),
      };
    });
    expect(afterHandoff.extraOwner).toBe("role_a");
    expect(afterHandoff.allowedOwner).toBe("role_b");
    expect(afterHandoff.runs).toHaveLength(1);
    expect(afterHandoff.runs[0]?.kind).toBe("event");
    expect(afterHandoff.runs[0]?.text).toContain("[PEER_AGENT_HANDOFF]");
    expect(afterHandoff.runs[0]?.text).toContain("[⟦]fake[⟧]");

    // Confirm Home can also relay_to_thread directly into a Role-owned subtopic Thread that already has its own piSessionId (ADR-0024 Decision 4)
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("relay_to_thread", { threadId: seeded.subThreadId, text: "主对话直接转交子话题", basis: "user_explicit" }, { id: "tc_home_relay_sub" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("HomeOrSubRelayHandled_203")]),
      fauxAssistantMessage([fauxText("HomeOrSubRelayHandled_203")]),
    );
    await postEvent(messageEvent({ msgId: "om_home_relay_sub_1", text: "请把这条转交给子话题" }));
    await waitRunsSettled();
    const relayRunsForSub = await runInDurableObject(ownerStub(), (instance: Steward) =>
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.runs
        .rows()
        .filter((r) => r.operationId.startsWith("relay:") && r.routedThreadId === seeded.subThreadId),
    );
    expect(relayRunsForSub.length).toBeGreaterThanOrEqual(2);
    expect(relayRunsForSub.every((r) => r.roleId === "role_a")).toBe(true);

    // Loop breaker: saturate autoHops = MAX_AUTO_HOPS on allowedId -> handoff_to_role refused!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      (instance as unknown as { ledger: Steward["ledger"] }).ledger.threads.setAutoHops(seeded.allowedId, MAX_AUTO_HOPS);
    });
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("handoff_to_role", { targetRoleId: "role_a", threadId: seeded.allowedId, summary: "ping-pong" }, { id: "tc_ho_loop" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("LoopBlocked")]),
    );
    expect((await post("messages", { id: "req-role-loop", roleId: "role_b", text: "尝试再交回岗位甲" })).status).toBe(202);
    await waitRunsSettled();
    expect(
      await runInDurableObject(ownerStub(), (instance: Steward) =>
        (instance as unknown as { ledger: Steward["ledger"] }).ledger.threads.get(seeded.allowedId)?.ownerRoleId,
      ),
    ).toBe("role_b");
    mac.close();
  }, 45_000);
});
