// Stage 2 Slice 1 Resident Roles runtime tests: lazy Role PiSession lifecycle, charter/role-notes/brief
// prompt injection, /btw Role isolation, /stop isolation, recovery, and feed/search exclusion.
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
  streamRepliesAt,
  waitRunsSettled,
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";

const BASE = "https://example.com";
const OWNER_AUTH = {
  Authorization: "Bearer test-server-key-not-a-secret",
  "content-type": "application/json",
};

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const getWorkspace = async () =>
    (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json() as Promise<Record<string, unknown>>;
  const { csrf } = (await getWorkspace()) as { csrf: string };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf, ...headers },
      body: JSON.stringify(body),
    });
  const getJson = async <T>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  return { cookie, csrf, post, getJson };
}

describe("Stage 2 Slice 1 Role session runtime, prompts, /btw, /stop, and feed/search isolation", () => {
  it("opens dedicated Role session with charter/notes/scoped brief, serves direct + Owner API chat & /btw, and stays isolated", async () => {
    const mac = await pairFakeConnector("mac-role-slice1", {
      autorun: false,
      repos: [
        { repoId: "repo-allowed", name: "allowed-repo" },
        { repoId: "repo-secret", name: "secret-other-repo" },
      ],
    });
    await mac.connect();
    const { post, getJson } = await browser();

    expect(
      (
        await post("roles", {
          id: "req-chat-role-1",
          action: "upsert",
          roleId: "role_chat",
          slug: "reviewer",
          name: "审阅官",
          soulText: "你是专职审阅官，只分析授权仓库风险。",
          scopeMode: "selected_repos",
          scopedRepoIds: ["repo-allowed"],
        })
      ).status,
    ).toBe(200);

    // Input validation
    expect((await post("messages", { id: "req-both-targets", text: "hi", threadId: "t_1", roleId: "role_chat" })).status).toBe(400);
    expect((await post("messages", { id: "req-missing-role", text: "hi", roleId: "role_missing" })).status).toBe(404);

    // Seed an isolated role note + role-owned Thread
    const seededIds = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const th = ledger.threads.create({
        title: "隔离 PR Thread",
        goal: "Check PR #42",
        kind: "topic",
        ownerRoleId: "role_chat",
        pinnedRepoId: "repo-allowed",
      });
      ledger.ownerInputs.record("local", "in_role_1", "RoleHistoryQuestion_881", th.threadId, "role", "message", "role_chat");
      const outRoleId = ledger.outbound.enqueue({
        id: "out_role_1",
        kind: "text",
        to: "ou_owner",
        text: "RoleHistoryAnswer_882",
        threadId: th.threadId,
        urgency: "push",
        surfaceScope: "role",
        roleId: "role_chat",
      });
      ledger.notes.commit({ text: "RolePrivateToken_XYZ", kind: "fact", source: "user_said", layer: "role", scopeRoleId: "role_chat" });
      return { threadId: th.threadId, outRoleId };
    });

    // 1. Direct workspace Role chat + Owner API Role chat + replyTo implicit inheritance
    await scriptModel(
      fauxAssistantMessage([fauxText("RoleWebReply_101")]),
      fauxAssistantMessage([fauxText("RoleApiReply_102")]),
      fauxAssistantMessage([fauxText("RoleQuoteReply_103")]),
    );
    expect((await post("messages", { id: "req-role-msg-1", text: "给 Role 的第一句", roleId: "role_chat" })).status).toBe(202);
    const apiRoleRes = await SELF.fetch(`${BASE}/api/messages`, {
      method: "POST",
      headers: OWNER_AUTH,
      body: JSON.stringify({ id: "req-api-role-1", text: "Owner API 发给 Role", roleId: "role_chat" }),
    });
    expect(apiRoleRes.status).toBe(200);
    expect((await post("messages", { id: "req-reply-role-implicit", text: "继续", replyTo: seededIds.outRoleId })).status).toBe(202);
    expect((await post("messages", { id: "req-reply-role-cross", text: "越界", replyTo: seededIds.outRoleId, threadId: seededIds.threadId })).status).toBe(400);

    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Verify dedicated PiSession opened (not "1") + system sections + charter identity invariant + scoped brief
    const roleSessionId = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      return ledger.roles.get("role_chat")?.piSessionId ?? null;
    });
    expect(roleSessionId).toBeTruthy();
    expect(roleSessionId).not.toBe("1");

    const reqs = await modelRequests();
    const roleReq = reqs[0]!;
    expect(roleReq.rolePromptHead ?? "").toContain("你是 Otto");
    expect(roleReq.roleCharter ?? "").toContain("你仍是 Otto");
    expect(roleReq.roleCharter ?? "").toContain("你是专职审阅官，只分析授权仓库风险。");
    expect(roleReq.roleNotes ?? "").toContain("RolePrivateToken_XYZ");
    expect(roleReq.brief ?? "").toContain("repo-allowed");
    expect(roleReq.brief ?? "").not.toContain("secret-other-repo");

    // 2. /btw on Role runs zero-tool outside pi transcript & stays isolated in Role feed
    const beforeRoleInputs = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const state = await instance.llmState(roleSessionId!);
      return state.inputs.length;
    });
    await scriptModel(fauxAssistantMessage([fauxText("RoleBtwReply_104")]));
    const sideRes = await post("side-ask", { id: "role-side-1", roleId: "role_chat", question: "总结当前职责" });
    expect(sideRes.status).toBe(200);
    expect((await sideRes.json()) as Record<string, unknown>).toMatchObject({
      ok: true,
      answer: "RoleBtwReply_104",
      roleId: "role_chat",
    });
    await waitWhileOutboundPending();
    const afterRoleInputs = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const state = await instance.llmState(roleSessionId!);
      return state.inputs.length;
    });
    expect(afterRoleInputs).toBe(beforeRoleInputs);

    // 3. Home slow turn survives Role /stop; paused Role allows human chat; archived Role rejects chat & /btw
    await streamRepliesAt(12);
    const homeReply = "Long running answer on Home that must survive a Role stop command cleanly.";
    await scriptModel(fauxAssistantMessage([fauxText(homeReply)]));
    expect((await post("messages", { id: "req-home-slow", text: "Home 慢回复" })).status).toBe(202);
    expect((await post("messages", { id: "req-role-inline-stop", text: "/stop", roleId: "role_chat" })).status).toBe(202);
    const stopApi = await post("turn/stop", { id: "req-role-api-stop", roleId: "role_chat" });
    expect(stopApi.status).toBe(200);
    expect(((await stopApi.json()) as { stopped: string }).stopped).toBe("none");

    await streamRepliesAt(undefined);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Paused Role still allows direct human chat
    expect((await post("roles", { id: "req-pause-role", action: "set_status", roleId: "role_chat", status: "paused" })).status).toBe(200);
    await scriptModel(fauxAssistantMessage([fauxText("PausedRoleDirectReply_105")]));
    expect((await post("messages", { id: "req-paused-chat", text: "暂停中人工对话", roleId: "role_chat" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Verify feeds, around, search isolation before archiving
    const rolePage = await getJson<{ roleId?: string; messages: Array<{ text?: string; surfaceScope?: string; sideAsk?: boolean }> }>("roles/role_chat/messages");
    expect(rolePage.status).toBe(200);
    const roleTexts = rolePage.data.messages.map((m) => m.text ?? "");
    expect(roleTexts.some((t) => t.startsWith("RoleWebReply_101"))).toBe(true);
    expect(roleTexts.some((t) => t.includes("RolePrivateToken_XYZ"))).toBe(true);
    expect(roleTexts).toContain("RoleApiReply_102");
    expect(roleTexts).toContain("RoleQuoteReply_103");
    expect(roleTexts).toContain("RoleBtwReply_104");
    expect(roleTexts).toContain("PausedRoleDirectReply_105");
    expect(rolePage.data.messages.some((m) => m.text === "RoleBtwReply_104" && m.sideAsk === true)).toBe(true);

    const homeFocused = await getJson<{ messages: Array<{ text?: string }> }>("messages/page?mode=focused");
    const homeAll = await getJson<{ messages: Array<{ text?: string }> }>("messages/page?mode=all");
    const threadPage = await getJson<{ messages: Array<{ text?: string }> }>(`threads/${seededIds.threadId}/messages`);
    for (const feed of [homeFocused.data.messages, homeAll.data.messages, threadPage.data.messages]) {
      const texts = feed.map((m) => m.text ?? "");
      for (const hidden of ["RoleHistoryQuestion_881", "RoleHistoryAnswer_882", "RoleWebReply_101", "RoleApiReply_102", "RoleBtwReply_104", "PausedRoleDirectReply_105"]) {
        expect(texts).not.toContain(hidden);
      }
    }
    expect(homeFocused.data.messages.map((m) => m.text ?? "")).toContain(homeReply);

    expect((await getJson(`messages/around?messageId=${seededIds.outRoleId}`)).status).toBe(404);
    const aroundHome = await getJson<{ messages: Array<{ text?: string }> }>("messages/around?messageId=user:web:req-home-slow");
    expect(aroundHome.status).toBe(200);
    expect(aroundHome.data.messages.map((m) => m.text ?? "")).not.toContain("RoleHistoryAnswer_882");

    expect((await getJson<{ items: unknown[] }>("search?q=RolePrivateToken_XYZ&scope=all")).data.items).toHaveLength(0);
    expect((await getJson<{ items: unknown[] }>("search?q=RoleHistoryQuestion_881&scope=all")).data.items).toHaveLength(0);
    expect((await getJson<{ items: unknown[] }>("search?q=RoleHistoryAnswer_882&scope=messages")).data.items).toHaveLength(0);

    // 4. Crash recovery restores api: role message onto Role session without touching Home "1"
    await scriptModel(fauxAssistantMessage([fauxText("RecoveredRoleReply_106")]));
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const beforeHomeRuns = ledger.runs.openRows("1").length;
      ledger.webRequests.start("api:req-recover-role-1", JSON.stringify({ text: "重启恢复隔离", roleId: "role_chat" }));
      await (instance as unknown as { recoverWorkspaceInputs(): Promise<void> }).recoverWorkspaceInputs();
      expect(ledger.runs.openRows("1").length).toBe(beforeHomeRuns);
    });
    await waitRunsSettled();
    await waitWhileOutboundPending();
    const roleAfterRecover = await getJson<{ messages: Array<{ text?: string }> }>("roles/role_chat/messages");
    expect(roleAfterRecover.data.messages.map((m) => m.text ?? "")).toContain("RecoveredRoleReply_106");

    // 5. Archiving Role rejects subsequent chat & /btw with 409 role_archived
    expect((await post("roles", { id: "req-archive-role", action: "set_status", roleId: "role_chat", status: "archived" })).status).toBe(200);
    expect((await post("messages", { id: "req-archived-msg", text: "归档后再发", roleId: "role_chat" })).status).toBe(409);
    expect((await post("side-ask", { id: "req-archived-btw", roleId: "role_chat", question: "归档后btw" })).status).toBe(409);
    mac.close();
  });
});
