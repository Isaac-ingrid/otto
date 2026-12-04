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
  streamRepliesAt,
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

describe("Hardening regressions: same-ms pagination tie-breaking (M7) & root-shared stop conflict (M2)", () => {
  it("paginates mixed same-millisecond inbound and outbound rows around 'user:' without gaps or duplicates (M7)", async () => {
    const { post, getJson } = await browser();
    const res = await post("threads", { id: "req-m7-thread", title: "M7 Subtopic" });
    const { thread } = (await res.json()) as { thread: { id: string } };

    // Insert 8 Home-visible rows sharing exact same timestamp `ts = 5_000_000`, spanning < 'user:' and > 'user:',
    // plus one 'thread'-scoped row that focused Home mode must exclude.
    const sameTs = 5_000_000;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as {
        sql: (s: TemplateStringsArray, ...v: unknown[]) => Array<Record<string, unknown>>;
      }).sql.bind(instance);

      const outboundSeed: Array<{ id: string; text: string; threadId: string | null; surfaceScope: "both" | "thread" }> = [
        { id: "out_a", text: "1-out-a", threadId: null, surfaceScope: "both" },
        { id: "out_b", text: "2-out-b", threadId: null, surfaceScope: "both" },
        { id: "z_out_1", text: "7-z-1", threadId: null, surfaceScope: "both" },
        { id: "z_out_2", text: "8-z-2", threadId: null, surfaceScope: "both" },
        { id: "out_skip", text: "thread-only-skip", threadId: thread.id, surfaceScope: "thread" },
      ];
      for (const row of outboundSeed) {
        sql`
          INSERT INTO sh_outbound (id, channel, kind, receiveId, threadId, questionId, payload, urgency, surfaceScope, status, attempts, nextAttemptAt, createdAt)
          VALUES (${row.id}, 'web', 'text', 'ou_owner', ${row.threadId}, NULL, ${JSON.stringify({ text: row.text })}, 'quiet', ${row.surfaceScope}, 'sent', 0, ${sameTs}, ${sameTs})
        `;
      }

      const inboundSeed: Array<{ msgId: string; text: string }> = [
        { msgId: "m_01", text: "3-in-01" },
        { msgId: "m_02", text: "4-in-02" },
        { msgId: "m_03", text: "5-in-03" },
        { msgId: "m_04", text: "6-in-04" },
      ];
      for (const row of inboundSeed) {
        sql`
          INSERT INTO sh_inbound (channel, msgId, eventId, eventType, receivedAt, ownerAuthorized, text, threadId, surfaceScope)
          VALUES ('web', ${row.msgId}, ${row.msgId}, 'message', ${sameTs}, 1, ${row.text}, NULL, 'both')
        `;
      }
    });

    const p1 = await getJson<PageResponse>("messages/page?mode=focused&limit=5");
    expect(p1.status).toBe(200);
    expect(p1.data.hasOlder).toBe(true);
    expect(p1.data.nextCursor).not.toBeNull();
    expect(p1.data.messages.map((m) => m.text)).toEqual(["4-in-02", "5-in-03", "6-in-04", "7-z-1", "8-z-2"]);

    // Page 2 crosses right through 'user:m_02' -> 'user:m_01' -> 'out_b' -> 'out_a' at the same millisecond.
    const p2 = await getJson<PageResponse>(`messages/page?mode=focused&limit=5&before=${encodeURIComponent(p1.data.nextCursor!)}`);
    expect(p2.status).toBe(200);
    expect(p2.data.hasOlder).toBe(false);
    expect(p2.data.messages.map((m) => m.text)).toEqual(["1-out-a", "2-out-b", "3-in-01"]);

    // Mode='all' includes the 'thread'-scoped row too.
    const allRes = await getJson<PageResponse>("messages/page?mode=all&limit=10");
    expect(allRes.data.messages.map((m) => m.text)).toContain("thread-only-skip");
  });

  it("binds a stop id before awaiting and shares only the same signature", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // Hold the normal stop path at its first await, without starting a Pi turn.
      // @ts-expect-error internal request map access for the test barrier
      const webInputs: Map<string, Promise<void>> = instance.webInputs;
      // @ts-expect-error internal ledger access for the persisted reservation assertion
      const ledger = instance.ledger;
      let release!: () => void;
      webInputs.set("stop-test-barrier", new Promise<void>((resolve) => { release = resolve; }));
      const input = { id: "same-stop", threadId: "absent-thread" };
      const first = instance.stopTurn(input);
      const duplicate = instance.stopTurn(input);
      try {
        expect(ledger.webRequests.get("stop:same-stop")?.status).toBe("pending");
        await expect(instance.stopTurn({ ...input, threadId: "other-thread" })).rejects.toMatchObject({ code: "id_conflict", status: 409 });
        await expect(instance.stopTurn({ ...input, stopSharedHome: true })).rejects.toMatchObject({ code: "id_conflict", status: 409 });
      } finally {
        webInputs.delete("stop-test-barrier");
        release();
        await Promise.allSettled([first, duplicate]);
      }
      const result = await first;
      expect(await duplicate).toBe(result);
      expect(result).toEqual({ stopped: "none", cancelled: [] });
      expect(await instance.stopTurn(input)).toEqual(result);
      ledger.webRequests.start("stop:interrupted", JSON.stringify({ req: JSON.stringify({ threadId: null, stopSharedHome: false }) }));
      await expect(instance.stopTurn({ id: "interrupted" })).rejects.toMatchObject({ code: "stop_outcome_unknown", status: 409 });
    });
  });

  it("returns 409 stop_scope_conflict on shared-root running Thread without cancelling unrelated Home queue, and honors stopSharedHome (M2)", async () => {
    const { post } = await browser();
    const res = await post("threads", { id: "req-m2-legacy", title: "Legacy Root Thread" });
    const { thread } = (await res.json()) as { thread: { id: string } };

    // Stream a slow scripted reply on root session "1" for `thread.id`, alongside queued Home and Thread turns.
    await streamRepliesAt(4);
    await scriptModel(
      fauxAssistantMessage([fauxText("long running legacy thread reply ".repeat(30))]),
      fauxAssistantMessage([fauxText("home queued reply")]),
      fauxAssistantMessage([fauxText("legacy queued reply")]),
    );

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger & harness access in test
      instance.ledger.ownerInputs.record("local", "m2-leg-1", "Start legacy turn", thread.id, "both");
      // @ts-expect-error internal ledger & harness access in test
      instance.ledger.runs.open("user:m2-leg-1", "user", "Start legacy turn", {
        replyTo: "m2-leg-1",
        channel: "local",
        routedThreadId: thread.id,
        piSessionId: "1",
      });
      await instance.piHarness.session("1").submit("Start legacy turn", { operationId: "user:m2-leg-1", whenBusy: "followUp" });

      await new Promise((r) => setTimeout(r, 80));

      // Queue an unrelated Home turn and a second targeted Thread turn behind the active root run.
      // @ts-expect-error internal ledger & harness access in test
      instance.ledger.ownerInputs.record("local", "m2-home-2", "Home queued turn", null, "both");
      // @ts-expect-error internal ledger & harness access in test
      instance.ledger.runs.open("user:m2-home-2", "user", "Home queued turn", {
        replyTo: "m2-home-2",
        channel: "local",
        routedThreadId: null,
        piSessionId: "1",
      });
      await instance.piHarness.session("1").submit("Home queued turn", { operationId: "user:m2-home-2", whenBusy: "followUp" });

      // @ts-expect-error internal ledger & harness access in test
      instance.ledger.ownerInputs.record("local", "m2-leg-3", "Legacy queued turn", thread.id, "both");
      // @ts-expect-error internal ledger & harness access in test
      instance.ledger.runs.open("user:m2-leg-3", "user", "Legacy queued turn", {
        replyTo: "m2-leg-3",
        channel: "local",
        routedThreadId: thread.id,
        piSessionId: "1",
      });
      await instance.piHarness.session("1").submit("Legacy queued turn", { operationId: "user:m2-leg-3", whenBusy: "followUp" });
    });

    // Scoped stop withdraws targeted queued run only and rejects whole-root abort with 409 stop_scope_conflict.
    const conflictRes = await post("turn/stop", { id: "stop-m2-1", threadId: thread.id });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error: string; queuedCancelled?: string[] };
    expect(conflictBody.error).toBe("stop_scope_conflict");
    expect(conflictBody.queuedCancelled).toEqual(["user:m2-leg-3"]);

    // Reusing the same stop id with a different scope triggers 409 id_conflict.
    const reuseMismatch = await post("turn/stop", { id: "stop-m2-1", threadId: null });
    expect(reuseMismatch.status).toBe(409);
    expect(((await reuseMismatch.json()) as { error: string }).error).toBe("id_conflict");

    // Verify Home queued turn and running root turn were NOT cancelled.
    const midState = await runInDurableObject(ownerStub(), (instance: Steward) => ({
      // @ts-expect-error internal ledger access in test
      leg1: instance.ledger.runs.get("user:m2-leg-1")?.status,
      // @ts-expect-error internal ledger access in test
      home2: instance.ledger.runs.get("user:m2-home-2")?.status,
      // @ts-expect-error internal ledger access in test
      leg3: instance.ledger.runs.get("user:m2-leg-3")?.status,
    }));
    expect(midState.leg1).toBe("open");
    expect(midState.home2).toBe("open");
    expect(midState.leg3).toBe("cancelled");

    // Confirming shared stop tears down the shared root run and queued Home turn.
    const forceRes = await post("turn/stop", { id: "stop-m2-force", threadId: thread.id, stopSharedHome: true });
    expect(forceRes.status).toBe(200);
    const forceBody = (await forceRes.json()) as { stopped: string; cancelled: string[] };
    expect(forceBody.stopped).toBe("running");
    expect(forceBody.cancelled).toContain("user:m2-leg-1");
    expect(forceBody.cancelled).toContain("user:m2-home-2");

    await streamRepliesAt(undefined);
    await waitRunsSettled();
  }, 20_000);
});
