// Stage 1 Resident Roles message fail-closed gate, Role /stop isolation, recovery safety,
// and Role feed / search / messages-around isolation tests.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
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

describe("Stage 1 Role chat fail-closed safety, /stop isolation, and feed/search exclusion", () => {
  it("fails closed on Stage 1 roleId chat, isolates Role /stop from Home turns, and isolates role messages/search/around", async () => {
    await streamRepliesAt(12);
    const homeReply = "Long running answer on Home that must survive a Role stop command cleanly.";
    await scriptModel(fauxAssistantMessage([fauxText(homeReply)]));
    const { post, getJson } = await browser();

    expect(
      (
        await post("roles", {
          id: "req-chat-role-1",
          action: "upsert",
          roleId: "role_chat",
          slug: "reviewer",
          name: "审阅官",
          soulText: "审阅变更。",
        })
      ).status,
    ).toBe(200);

    expect((await post("messages", { id: "req-both-targets", text: "hi", threadId: "t_1", roleId: "role_chat" })).status).toBe(400);
    expect((await post("messages", { id: "req-missing-role", text: "hi", roleId: "role_missing" })).status).toBe(404);

    expect((await post("messages", { id: "req-role-msg-1", text: "给 Role 的第一句", roleId: "role_chat" })).status).toBe(501);
    const apiRoleRes = await SELF.fetch(`${BASE}/api/messages`, {
      method: "POST",
      headers: OWNER_AUTH,
      body: JSON.stringify({ id: "req-api-role-1", text: "Owner API 发给 Role", roleId: "role_chat" }),
    });
    expect(apiRoleRes.status).toBe(501);

    const seededIds = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const th = ledger.threads.create({ title: "隔离 Thread", goal: "", kind: "topic", ownerRoleId: "role_chat" });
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

    expect((await post("messages", { id: "req-reply-role-implicit", text: "继续", replyTo: seededIds.outRoleId })).status).toBe(501);
    expect((await post("messages", { id: "req-reply-role-cross", text: "越界", replyTo: seededIds.outRoleId, threadId: seededIds.threadId })).status).toBe(400);

    expect((await post("messages", { id: "req-home-slow", text: "Home 慢回复" })).status).toBe(202);
    expect((await post("messages", { id: "req-role-inline-stop", text: "/stop", roleId: "role_chat" })).status).toBe(202);
    const stopApi = await post("turn/stop", { id: "req-role-api-stop", roleId: "role_chat" });
    expect(stopApi.status).toBe(200);
    expect(((await stopApi.json()) as { stopped: string }).stopped).toBe("none");

    await streamRepliesAt(undefined);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const rolePage = await getJson<{ roleId?: string; messages: Array<{ text?: string; surfaceScope?: string }> }>("roles/role_chat/messages");
    expect(rolePage.status).toBe(200);
    expect(rolePage.data.messages.map((m) => m.text)).toContain("RoleHistoryQuestion_881");
    expect(rolePage.data.messages.map((m) => m.text)).toContain("RoleHistoryAnswer_882");

    const homeFocused = await getJson<{ messages: Array<{ text?: string }> }>("messages/page?mode=focused");
    const homeAll = await getJson<{ messages: Array<{ text?: string }> }>("messages/page?mode=all");
    const threadPage = await getJson<{ messages: Array<{ text?: string }> }>(`threads/${seededIds.threadId}/messages`);
    for (const feed of [homeFocused.data.messages, homeAll.data.messages, threadPage.data.messages]) {
      const texts = feed.map((m) => m.text ?? "");
      expect(texts).not.toContain("RoleHistoryQuestion_881");
      expect(texts).not.toContain("RoleHistoryAnswer_882");
    }
    expect(homeFocused.data.messages.map((m) => m.text ?? "")).toContain(homeReply);

    expect((await getJson(`messages/around?messageId=${seededIds.outRoleId}`)).status).toBe(404);
    const aroundHome = await getJson<{ messages: Array<{ text?: string }> }>("messages/around?messageId=user:web:req-home-slow");
    expect(aroundHome.status).toBe(200);
    expect(aroundHome.data.messages.map((m) => m.text ?? "")).not.toContain("RoleHistoryAnswer_882");

    const searchGlobal = await getJson<{ items: Array<{ title: string }> }>("search?q=RolePrivateToken_XYZ&scope=all");
    expect(searchGlobal.status).toBe(200);
    expect(searchGlobal.data.items).toHaveLength(0);
    expect((await getJson<{ items: unknown[] }>("search?q=RoleHistoryQuestion_881&scope=all")).data.items).toHaveLength(0);
    expect((await getJson<{ items: unknown[] }>("search?q=RoleHistoryAnswer_882&scope=messages")).data.items).toHaveLength(0);

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const beforeRuns = ledger.runs.openRows("1").length;
      ledger.webRequests.start("api:req-recover-role-1", JSON.stringify({ text: "重启恢复隔离", roleId: "role_chat" }));
      await (instance as unknown as { recoverWorkspaceInputs(): Promise<void> }).recoverWorkspaceInputs();
      expect(ledger.runs.openRows("1").length).toBe(beforeRuns);
    });
    const homeAfterRecover = await getJson<{ messages: Array<{ text?: string }> }>("messages/page?mode=all");
    expect(homeAfterRecover.data.messages.map((m) => m.text ?? "")).not.toContain("重启恢复隔离");
  });
});
