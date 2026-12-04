// Stage 1 sub-topic conversation APIs (ADR-0023): explicit Thread/sub-topic creation & editing,
// promotion from 'topic' to 'matter' on first Worker dispatch, cursor pagination beyond the
// 120-message workspace snapshot window, Home focused vs all surfaceScope filtering + threadFolds,
// and optional threadId routing on Owner API POST /api/messages.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";

const BASE = "https://example.com";
const API_KEY = "test-server-key-not-a-secret";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

interface PageResponse {
  messages: Array<{
    id: string;
    role: string;
    threadId: string | null;
    text?: string;
    surfaceScope?: "both" | "thread";
    sideAsk?: boolean;
  }>;
  hasOlder: boolean;
  nextCursor: string | null;
}

async function browser() {
  const cookie = await webLogin();
  const getWorkspace = async () => (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json() as Promise<Record<string, unknown>>;
  const { csrf } = (await getWorkspace()) as { csrf: string };
  const mutate = (method: "POST" | "PATCH", path: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method,
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf, ...extraHeaders },
      body: JSON.stringify(body),
    });
  const getJson = async <T>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  return { cookie, csrf, getWorkspace, post: (path: string, body: unknown) => mutate("POST", path, body), patch: (path: string, body: unknown) => mutate("PATCH", path, body), getJson };
}

describe("Stage 1: explicit sub-topic creation, editing, and promotion", () => {
  it("creates a kind='topic' thread idempotently, edits metadata, and promotes to 'matter' on worker dispatch", async () => {
    const fake = await pairFakeConnector("mac-studio", { run: null, autorun: false });
    await fake.connect();
    const { getWorkspace, post, patch } = await browser();

    const wsInitial = (await getWorkspace()) as { machines: Array<{ repos: string[] }> };
    expect(wsInitial.machines[0]?.repos).toContain("repo-a");
    const repoId = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error accessing internal ledger in test
      return instance.ledger.repos.list()[0]?.repoId as string;
    });
    expect(repoId).toBeTruthy();

    // Idempotent creation
    const createBody = { id: "req-create-001", title: "  Auth cookie audit  ", goal: "Check SameSite flags", pinnedRepoId: repoId };
    const [r1, r2] = await Promise.all([post("threads", createBody), post("threads", createBody)]);
    expect([r1.status, r2.status].every((s) => s === 200 || s === 201)).toBe(true);
    const created = (await r1.json()) as { ok: boolean; thread: { id: string; title: string; goal: string; kind: string; pinnedRepoId: string } };
    expect(created.ok).toBe(true);
    expect(created.thread).toMatchObject({
      title: "Auth cookie audit",
      goal: "Check SameSite flags",
      kind: "topic",
      pinnedRepoId: repoId,
    });
    const threadId = created.thread.id;

    // Conflicting id reuse returns 409
    expect((await post("threads", { ...createBody, title: "Different title" })).status).toBe(409);
    // Unknown repo returns 404
    expect((await post("threads", { id: "req-create-bad-repo", title: "Bad repo", pinnedRepoId: "repo_missing" })).status).toBe(404);

    // PATCH updates title/goal/pinnedRepoId idempotently
    const patchRes = await patch(`threads/${threadId}`, { id: "req-patch-001", title: "Auth cookie & CSRF audit", goal: null, pinnedRepoId: null });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { thread: { title: string; goal: string | null; kind: string; pinnedRepoId: string | null } };
    expect(patched.thread).toEqual({
      id: threadId,
      title: "Auth cookie & CSRF audit",
      goal: null,
      kind: "topic",
      pinnedRepoId: null,
    });
    expect((await patch(`threads/${threadId}`, { id: "req-patch-001", title: "Conflict" })).status).toBe(409);
    expect((await patch("threads/t_missing", { id: "req-patch-404", title: "Missing" })).status).toBe(404);

    // Dispatching a worker onto the sub-topic promotes kind from 'topic' -> 'matter'
    await ownerStub().dispatchForTest({ prompt: "audit cookies", repoRef: "repo-a", threadId });
    await fake.waitForCmds(1);
    const wsAfter = (await getWorkspace()) as { threads: Array<{ id: string; kind: string; workers: unknown[] }> };
    const found = wsAfter.threads.find((t) => t.id === threadId);
    expect(found?.kind).toBe("matter");
    expect(found?.workers).toHaveLength(1);
    fake.close();
  });
});

describe("Stage 1: cursor pagination (>120 window), surfaceScope filtering, and Owner API threadId", () => {
  it("paginates deep Thread history beyond the 120-message snapshot cap and filters focused Home view", async () => {
    const { getWorkspace, post, getJson } = await browser();

    const createRes = await post("threads", { id: "req-topic-deep", title: "Deep subtopic" });
    const { thread } = (await createRes.json()) as { thread: { id: string } };
    const threadId = thread.id;

    // Seed 30 old messages inside `threadId` with surfaceScope='thread', followed by 130 Home messages
    // so all 30 thread messages fall completely outside the 120-message global snapshot window.
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const internal = instance as unknown as {
        sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
      };
      let ts = 1_700_000_000_000;
      for (let i = 1; i <= 15; i++) {
        const msgId = `m_deep_${String(i).padStart(3, "0")}`;
        const inAt = ts++;
        internal.sql`
          INSERT INTO sh_inbound (channel, msgId, eventId, eventType, receivedAt, ownerAuthorized, text, threadId, surfaceScope)
          VALUES ('local', ${msgId}, ${msgId}, 'message', ${inAt}, 1, ${`Subtopic Q${i}`}, ${threadId}, 'thread')
        `;
        const outId = `reply:user:${msgId}`;
        const outAt = ts++;
        internal.sql`
          INSERT INTO sh_outbound (id, channel, kind, receiveId, threadId, payload, urgency, surfaceScope, status, attempts, nextAttemptAt, createdAt)
          VALUES (${outId}, 'local', 'text', 'ou_owner', ${threadId}, ${JSON.stringify({ text: `Subtopic A${i}` })}, 'push', 'thread', 'sent', 1, ${outAt}, ${outAt})
        `;
      }
      // Also enqueue one 'both' milestone message in that thread (e.g. a report/decision summary)
      const mAt = ts++;
      internal.sql`
        INSERT INTO sh_outbound (id, channel, kind, receiveId, threadId, payload, urgency, surfaceScope, status, attempts, nextAttemptAt, createdAt)
        VALUES ('report:w_1:done', 'local', 'text', 'ou_owner', ${threadId}, ${JSON.stringify({ text: "Milestone completed for deep subtopic" })}, 'push', 'both', 'sent', 1, ${mAt}, ${mAt})
      `;

      // Now push 130 Home turns (260 rows > 120 per-table snapshot cap) so all 31 thread messages drop out of the snapshot
      for (let i = 1; i <= 130; i++) {
        const msgId = `m_home_${String(i).padStart(3, "0")}`;
        const inAt = ts++;
        internal.sql`
          INSERT INTO sh_inbound (channel, msgId, eventId, eventType, receivedAt, ownerAuthorized, text, surfaceScope)
          VALUES ('local', ${msgId}, ${msgId}, 'message', ${inAt}, 1, ${`Home U${i}`}, 'both')
        `;
        const outId = `reply:user:${msgId}`;
        const outAt = ts++;
        internal.sql`
          INSERT INTO sh_outbound (id, channel, kind, receiveId, payload, urgency, surfaceScope, status, attempts, nextAttemptAt, createdAt)
          VALUES (${outId}, 'local', 'text', 'ou_owner', ${JSON.stringify({ text: `Home R${i}` })}, 'push', 'both', 'sent', 1, ${outAt}, ${outAt})
        `;
      }
    });

    const snapshot = (await getWorkspace()) as {
      messages: Array<{ threadId: string | null }>;
      threadFolds: Array<{ threadId: string; count: number; lastAt: number }>;
    };
    // Global 120-message snapshot no longer holds the old thread messages
    expect(snapshot.messages.filter((m) => m.threadId === threadId)).toHaveLength(0);
    // Yet threadFolds reports all 30 thread-only messages folded out of Home!
    expect(snapshot.threadFolds).toContainEqual(expect.objectContaining({ threadId, count: 30 }));

    // Paginate GET /app/api/threads/:id/messages in slices of 12 and verify all 31 messages come back in order
    const collected: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    while (true) {
      pages++;
      const qs: string = cursor ? `limit=12&before=${encodeURIComponent(cursor)}` : "limit=12";
      const page: { status: number; data: PageResponse } = await getJson<PageResponse>(`threads/${threadId}/messages?${qs}`);
      expect(page.status).toBe(200);
      collected.unshift(...page.data.messages.map((m) => m.text ?? ""));
      if (!page.data.hasOlder) {
        expect(page.data.nextCursor).toBeNull();
        break;
      }
      expect(page.data.nextCursor).toBeTruthy();
      cursor = page.data.nextCursor;
      expect(pages).toBeLessThan(10);
    }
    expect(collected).toHaveLength(31);
    expect(collected[0]).toBe("Subtopic Q1");
    expect(collected[1]).toBe("Subtopic A1");
    expect(collected[29]).toBe("Subtopic A15");
    expect(collected[30]).toBe("Milestone completed for deep subtopic");
  });

  it("marks Thread-scoped web turns with surfaceScope='thread', filters them in focused Home mode, and accepts threadId on Owner API /api/messages", async () => {
    const { post, getJson } = await browser();
    const createRes = await post("threads", { id: "req-topic-chat", title: "Subtopic chat" });
    const { thread } = (await createRes.json()) as { thread: { id: string } };

    // 1. Send a message inside the sub-topic via Web Workspace API
    await scriptModel(fauxAssistantMessage([fauxText("Reply inside subtopic.")]));
    expect((await post("messages", { id: "msg-subtopic-1", text: "Question inside subtopic", threadId: thread.id })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // 2. Send a message on Home
    await scriptModel(fauxAssistantMessage([fauxText("Reply on home.")]));
    expect((await post("messages", { id: "msg-home-1", text: "Question on home" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Focused Home hides the sub-topic chatter
    const focused = await getJson<PageResponse>("messages/page?mode=focused&limit=50");
    expect(focused.status).toBe(200);
    expect(focused.data.messages.map((m) => m.text)).toEqual(["Question on home", "Reply on home."]);

    // All Home includes both
    const all = await getJson<PageResponse>("messages/page?mode=all&limit=50");
    expect(all.status).toBe(200);
    expect(all.data.messages.map((m) => m.text)).toEqual([
      "Question inside subtopic",
      "Reply inside subtopic.",
      "Question on home",
      "Reply on home.",
    ]);

    // 3. Owner API POST /api/messages supports optional threadId (and 404s on missing threadId)
    await scriptModel(fauxAssistantMessage([fauxText("CLI subtopic reply.")]));
    const badOwnerApi = await SELF.fetch(`${BASE}/api/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "hello", threadId: "t_does_not_exist" }),
    });
    expect(badOwnerApi.status).toBe(404);

    const okOwnerApi = await SELF.fetch(`${BASE}/api/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "CLI message to subtopic", threadId: thread.id }),
    });
    expect(okOwnerApi.status).toBe(200);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const threadPage = await getJson<PageResponse>(`threads/${thread.id}/messages?limit=50`);
    expect(threadPage.data.messages.map((m) => m.text)).toContain("CLI message to subtopic");
    expect(threadPage.data.messages.map((m) => m.text)).toContain("CLI subtopic reply.");

    // 4. POST /app/api/threads/:id is rejected with 405 (only PATCH updates a thread)
    const wrongMethod = await post(`threads/${thread.id}`, { id: "wrong-method-1", title: "Nope" });
    expect(wrongMethod.status).toBe(405);

    // 5. Crash-window replay of a pending `api:` request preserves `threadId` and `surfaceScope='thread'`
    const rCrash = await post("threads", { id: "req-crash-topic", title: "Crash replay subtopic" });
    const crashTopic = ((await rCrash.json()) as { thread: { id: string } }).thread.id;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger & recovery hook in test
      instance.ledger.webRequests.start("api:crash-msg-1", JSON.stringify({ text: "Recovered CLI subtopic msg", threadId: crashTopic }));
      // @ts-expect-error internal ledger & recovery hook in test
      instance.ledger.ownerInputs.record("local", "crash-msg-1", "Recovered CLI subtopic msg", crashTopic, "thread");
    });
    await scriptModel(fauxAssistantMessage([fauxText("Recovered reply in crashTopic.")]));
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal recovery hook in test
      await instance.recoverWorkspaceInputs();
    });
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const crashPage = await getJson<PageResponse>(`threads/${crashTopic}/messages?limit=50`);
    expect(crashPage.data.messages.map((m) => m.text)).toEqual([
      "Recovered CLI subtopic msg",
      "Recovered reply in crashTopic.",
    ]);
    const focusedAfterCrash = await getJson<PageResponse>("messages/page?mode=focused&limit=50");
    expect(focusedAfterCrash.data.messages.some((m) => m.text?.includes("Recovered reply in crashTopic."))).toBe(false);
  });
});
