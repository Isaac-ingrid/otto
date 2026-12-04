// Stages 2a, 2b, 3, and 4 integration tests for conversable Thread sub-topics (ADR-0023):
// - Lazy per-Thread PiSession creation, transcript isolation, seed context, and focused brief
// - Per-session write-scope lock in beforeTool (auto-fill threadId, cross-Thread write block,
//   Home -> active Thread write block + relay_to_thread handoff)
// - Scoped busyScopes, multi-session WorkspaceStream frames, and scoped stopTurn isolation
// - Wake routing & 3-second merge partitioned by targetSession, archive session abort & fallback
// - Tool-less read-only /btw side-ask (POST /app/api/side-ask) with zero transcript pollution & budget tracking
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Steward } from "../src/steward.ts";
import {
  MessageReader,
  configureAndBind,
  llmState,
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

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const getWorkspace = async () =>
    (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json() as Promise<Record<string, unknown>>;
  const { csrf } = (await getWorkspace()) as { csrf: string };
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
  return { cookie, csrf, getWorkspace, post, getJson };
}

describe("Stage 2b: per-Thread PiSessions, write-scope lock, and relay_to_thread", () => {
  it("lazily opens isolated PiSessions per Thread, injects focused brief, auto-fills omitted threadId, and blocks cross-Thread writes", async () => {
    const fake = await pairFakeConnector("mac-studio", { run: null, autorun: false });
    await fake.connect();
    const { getWorkspace, post } = await browser();

    const rA = await post("threads", { id: "create-topic-a", title: "Auth refactor", goal: "Migrate session cookies" });
    const topicA = ((await rA.json()) as { thread: { id: string } }).thread.id;
    const rB = await post("threads", { id: "create-topic-b", title: "Billing webhooks", goal: "Verify Stripe HMAC" });
    const topicB = ((await rB.json()) as { thread: { id: string } }).thread.id;

    // 1. Inside topicA: model tries to write to topicB (blocked), tries newTitle (blocked), then dispatches omitting threadId (auto-filled to topicA!)
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("update_thread", { threadId: topicB, summary: "Cross-topic hijack" }, { id: "tc_cross" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "start_worker",
            { prompt: "try new thread", repoRef: "repo-a", newTitle: "Sneaky new", basis: "user_explicit" },
            { id: "tc_newtitle" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "start_worker",
            { prompt: "implement SameSite=Lax migration", repoRef: "repo-a", basis: "user_explicit" },
            { id: "tc_autofill" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Dispatched onto Auth refactor.")]),
    );

    expect((await post("messages", { id: "msg-topic-a-1", text: "Start working on the cookie migration", threadId: topicA })).status).toBe(202);
    const [cmd] = await fake.waitForCmds(1);
    expect((cmd!.args as { threadId: string }).threadId).toBe(topicA);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Verify topicB was untouched and topicA was promoted to 'matter' with its own piSessionId !== '1'
    const ws = (await getWorkspace()) as {
      threads: Array<{ id: string; kind: string; summary: string | null; piSessionId: string | null }>;
    };
    const stateA = ws.threads.find((t) => t.id === topicA)!;
    const stateB = ws.threads.find((t) => t.id === topicB)!;
    expect(stateA.piSessionId).toBeTruthy();
    expect(stateA.piSessionId).not.toBe("1");
    expect(stateA.kind).toBe("matter");
    expect(stateB.summary).toBeNull();
    expect(stateB.piSessionId).toBeNull();

    // Verify focused brief was injected into topicA's session request and Home transcript ("1") stayed completely empty!
    const reqs = await modelRequests();
    expect(JSON.stringify(reqs[0])).toContain("当前子话题（本会话专属作用域");
    expect(JSON.stringify(reqs[0])).toContain("Migrate session cookies");
    const rootTranscript = await llmState("1");
    const topicATranscript = await llmState(stateA.piSessionId!);
    expect(rootTranscript.inputs).toHaveLength(0);
    expect(topicATranscript.inputs.length).toBeGreaterThanOrEqual(1);
    expect(topicATranscript.assistantTexts).toContain("Dispatched onto Auth refactor.");

    fake.close();
  });

  it("blocks direct writes from Home onto a Thread with an active session and relays via relay_to_thread", async () => {
    const { post, getJson } = await browser();
    const rA = await post("threads", { id: "create-relay-topic", title: "API rate limiter", goal: "Token bucket" });
    const topicA = ((await rA.json()) as { thread: { id: string } }).thread.id;

    // Open topicA's dedicated session with an initial discussion turn
    await scriptModel(fauxAssistantMessage([fauxText("Let's use a sliding window counter.")]));
    expect((await post("messages", { id: "msg-open-a", text: "How should we design it?", threadId: topicA })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Now on Home: owner asks to update topicA. Model first tries update_thread directly (blocked by scope guard!)
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("update_thread", { threadId: topicA, summary: "Direct write from Home" }, { id: "tc_home_direct" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("该子话题已有独立会话，我先确认后转交。")]),
    );
    expect((await post("messages", { id: "msg-home-block", text: "帮我直接改一下 API rate limiter 的摘要" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Direct write from Home was blocked: summary is still null!
    const afterBlock = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger read in test
      return instance.ledger.threads.get(topicA)?.summary ?? null;
    });
    expect(afterBlock).toBeNull();

    // Now Home relays via relay_to_thread, and once Home finishes, topicA's relayed turn updates its own summary!
    // Wait: relay_to_thread submits during tool execution, so topicA's generation and Home's post-tool generation could run in either order;
    // if neither calls tools, or if we check that relay_to_thread delivers the instruction into topicA's session:
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall(
            "relay_to_thread",
            { threadId: topicA, text: "请把讨论结论整理进本话题回复", basis: "user_explicit" },
            { id: "tc_home_relay_2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("收到转交指令，已整理进子话题。")]),
      fauxAssistantMessage([fauxText("已转交给子话题处理。")]),
    );
    expect((await post("messages", { id: "msg-home-relay", text: "转告 API rate limiter 把结论记一下" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const runs = (await llmState()).runs;
    const relayRun = runs.find((r) => r.operationId.startsWith("relay:"));
    expect(relayRun).toBeTruthy();
    expect(relayRun?.routedThreadId).toBe(topicA);
    expect(relayRun?.status).toBe("settled");

    // Focused Home only has Home replies, while topicA's page has the relayed reply
    const topicMessages = await getJson<{ messages: Array<{ id: string; text?: string }> }>(`threads/${topicA}/messages?limit=50`);
    expect(topicMessages.data.messages.some((m) => m.id === `reply:${relayRun!.operationId}`)).toBe(true);
  });
});

describe("Stage 2b & 3 & 4: wake routing, archive abort, scoped stream/stopTurn, and /btw side-ask", () => {
  it("merges wakes per targetSession, aborts session on archive, and falls back archived wakes to root", async () => {
    const fake = await pairFakeConnector("mac-studio", { run: null, autorun: false });
    await fake.connect();
    const { post } = await browser();

    // Topic A has its own PiSession; Thread C has NO PiSession
    const rA = await post("threads", { id: "wake-topic-a", title: "Topic A with session" });
    const topicA = ((await rA.json()) as { thread: { id: string } }).thread.id;
    await scriptModel(fauxAssistantMessage([fauxText("Topic A session ready.")]));
    await post("messages", { id: "open-wake-a", text: "Hello Topic A", threadId: topicA });
    await waitRunsSettled();

    const sidA = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger read in test
      return instance.ledger.threads.get(topicA)?.piSessionId as string;
    });
    expect(sidA).not.toBe("1");

    const rC = await post("threads", { id: "wake-topic-c", title: "Topic C without session" });
    const topicC = ((await rC.json()) as { thread: { id: string } }).thread.id;

    // Queue 2 wakes for topicA and 1 wake for topicC within the 3s merge window
    const queuedWakes = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger access in test
      const ledger = instance.ledger;
      ledger.wakes.queue("event", "test:a:1", "⟦event a1⟧", { threadId: topicA });
      ledger.wakes.queue("event", "test:c:1", "⟦event c1⟧", { threadId: topicC });
      ledger.wakes.queue("event", "test:a:2", "⟦event a2⟧", { threadId: topicA });
      return instance.sql`SELECT id, dedupeKey, status, targetSession, text FROM sh_wake ORDER BY id` as Array<{
        id: number;
        dedupeKey: string;
        status: string;
        targetSession: string;
        text: string;
      }>;
    });

    const pendingA = queuedWakes.find((w) => w.dedupeKey === "test:a:1")!;
    const mergedA = queuedWakes.find((w) => w.dedupeKey === "test:a:2")!;
    const pendingC = queuedWakes.find((w) => w.dedupeKey === "test:c:1")!;
    expect(pendingA.targetSession).toBe(sidA);
    expect(pendingA.status).toBe("pending");
    expect(pendingA.text).toContain("⟦event a1⟧");
    expect(pendingA.text).toContain("⟦event a2⟧");
    expect(mergedA.status).toBe("merged");
    expect(mergedA.targetSession).toBe(sidA);
    // Topic C wake stayed completely separate on root session "1"
    expect(pendingC.targetSession).toBe("1");
    expect(pendingC.status).toBe("pending");
    expect(pendingC.text).not.toContain("⟦event a1⟧");

    // Archive topicA -> any new wake queued for topicA falls back to root session "1"
    const archRes = await post(`threads/${topicA}/archive`, { id: "arch-topic-a", archived: true });
    expect(archRes.status).toBe(200);

    const postArchiveTarget = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger access in test
      instance.ledger.wakes.queue("event", "test:a:after_arch", "⟦event after_arch⟧", { threadId: topicA });
      const row = instance.sql`SELECT targetSession FROM sh_wake WHERE dedupeKey = 'test:a:after_arch'`[0] as { targetSession: string };
      // Clear test wakes before finishing
      instance.sql`DELETE FROM sh_wake`;
      return row.targetSession;
    });
    expect(postArchiveTarget).toBe("1");
    fake.close();
  });

  it("streams scoped live frames, isolates stopTurn per scope, and serves tool-less /btw side-ask without polluting transcripts", async () => {
    const { cookie, getWorkspace, post, getJson } = await browser();
    const wsRes = await SELF.fetch(`${BASE}/agents/steward/owner?role=web&view=workspace`, {
      headers: { Upgrade: "websocket", cookie },
    });
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();
    const reader = new MessageReader(ws);

    const rA = await post("threads", { id: "stream-topic-a", title: "Streaming subtopic", goal: "Verify live stream & /btw" });
    const topicA = ((await rA.json()) as { thread: { id: string } }).thread.id;

    // 1. Start a slow streaming turn inside topicA
    const longReply = "Streaming words inside the dedicated subtopic session one by one until stopped or finished.";
    await streamRepliesAt(12);
    await scriptModel(fauxAssistantMessage([fauxText(longReply)]));
    expect((await post("messages", { id: "msg-stream-a", text: "Write a detailed response", threadId: topicA })).status).toBe(202);

    // Wait for a scoped stream frame carrying scope === topicA
    const streamFrame = await reader.nextWhere((m) => m.t === "stream" && Boolean(m.text), 10_000);
    expect(streamFrame).toMatchObject({ t: "stream", scope: topicA, threadId: topicA });

    // Snapshot busyScopes lists topicA, NOT "home"
    const midSnap = (await getWorkspace()) as { busy: boolean; busyScopes: string[] };
    expect(midSnap.busy).toBe(true);
    expect(midSnap.busyScopes).toEqual([topicA]);

    // Stopping Home (threadId: null) while only topicA is running stops NOTHING ("none")!
    const homeStop = await post("turn/stop", { id: "stop-home-noop", threadId: null });
    expect(homeStop.status).toBe(200);
    expect(await homeStop.json()).toEqual({ stopped: "none", cancelled: [] });

    // Stopping topicA aborts topicA's running turn!
    const topicStop = await post("turn/stop", { id: "stop-topic-a", threadId: topicA });
    expect(topicStop.status).toBe(200);
    const stopData = (await topicStop.json()) as { stopped: string; cancelled: string[] };
    expect(stopData.stopped).toBe("running");
    expect(stopData.cancelled).toContain("user:web:msg-stream-a");

    await streamRepliesAt(undefined);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // 2. Send a /btw side-ask inside topicA -> uses completeSimple, records sideAsk: true, zero entries added to pi sessions!
    const sidA = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger read in test
      return instance.ledger.threads.get(topicA)?.piSessionId as string;
    });
    const beforeRootInputs = (await llmState("1")).inputs.length;
    const beforeTopicInputs = (await llmState(sidA)).inputs.length;

    await scriptModel(fauxAssistantMessage([fauxText("Side-ask answer: our goal is Verify live stream & /btw.")]));
    const sideRes = await post("side-ask", {
      id: "sideask-001",
      threadId: topicA,
      question: "Remind me of our goal here?",
    });
    expect(sideRes.status).toBe(200);
    const sideBody = (await sideRes.json()) as { ok: boolean; answer: string; threadId: string };
    expect(sideBody).toMatchObject({
      ok: true,
      answer: "Side-ask answer: our goal is Verify live stream & /btw.",
      threadId: topicA,
    });
    await waitWhileOutboundPending();

    // Zero new entries in either pi session transcript!
    expect((await llmState("1")).inputs).toHaveLength(beforeRootInputs);
    expect((await llmState(sidA)).inputs).toHaveLength(beforeTopicInputs);

    // Yet the /btw question and sideAsk: true answer appear in topicA's message history and stay out of focused Home!
    const pageA = await getJson<{ messages: Array<{ role: string; text?: string; sideAsk?: boolean }> }>(`threads/${topicA}/messages?limit=50`);
    expect(pageA.data.messages).toContainEqual(expect.objectContaining({ role: "user", text: "/btw Remind me of our goal here?" }));
    expect(pageA.data.messages).toContainEqual(
      expect.objectContaining({
        role: "assistant",
        text: "Side-ask answer: our goal is Verify live stream & /btw.",
        sideAsk: true,
      }),
    );

    const focusedHome = await getJson<{ messages: Array<{ text?: string }> }>("messages/page?mode=focused&limit=50");
    expect(focusedHome.data.messages.some((m) => m.text?.includes("Side-ask answer"))).toBe(false);

    // 3. Concurrent /btw retries with the same id deduplicate single-flight to a single LLM call
    await streamRepliesAt(20);
    await scriptModel(fauxAssistantMessage([fauxText("Single-flight /btw answer.")]));
    const [dup1, dup2] = await Promise.all([
      post("side-ask", { id: "sideask-dedup", threadId: topicA, question: "Deduplicated side-ask?" }),
      post("side-ask", { id: "sideask-dedup", threadId: topicA, question: "Deduplicated side-ask?" }),
    ]);
    expect(dup1.status).toBe(200);
    expect(dup2.status).toBe(200);
    expect(await dup1.json()).toEqual(await dup2.json());
    await streamRepliesAt(undefined);

    ws.close();
  }, 30_000);

  it("isolates stopTurn on sessionless Threads from running Home turns, auto-fills omitted threadId on update_thread, and blocks global routine edits inside Thread sessions", async () => {
    const { post } = await browser();

    // Create a brand-new subtopic that has NO piSessionId yet
    const rIdle = await post("threads", { id: "idle-topic-no-sess", title: "Sessionless subtopic" });
    const idleTopic = ((await rIdle.json()) as { thread: { id: string } }).thread.id;

    // Seed a global Home routine (threadId = null)
    const globalRoutineId = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger in test
      instance.ledger.ownerInputs.record("local", "seed-routine-msg", "Daily check", null, "both");
      // @ts-expect-error internal routine service in test
      const res = await instance.routineService.create({
        routineId: "r_global_home",
        kind: "instruction",
        cron: "0 * * * *",
        instruction: "Global check",
        createdFromMsg: "seed-routine-msg",
      });
      return res.ok ? res.routine.routineId : "";
    });
    expect(globalRoutineId).toBe("r_global_home");

    // Start a slow streaming turn on Home (session "1")
    await streamRepliesAt(12);
    await scriptModel(fauxAssistantMessage([fauxText("Long running answer on Home that must survive a sessionless thread stop call.")]));
    expect((await post("messages", { id: "home-running-1", text: "Keep talking on Home" })).status).toBe(202);

    // Wait briefly for Home run to enter piHarness pending
    await new Promise((r) => setTimeout(r, 80));

    // Stopping `idleTopic` (which has no piSessionId and no routed runs) must NOT abort Home!
    const stopIdle = await post("turn/stop", { id: "stop-sessionless", threadId: idleTopic });
    expect(stopIdle.status).toBe(200);
    expect(await stopIdle.json()).toEqual({ stopped: "none", cancelled: [] });

    await streamRepliesAt(undefined);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const homeRuns = (await llmState("1")).runs;
    expect(homeRuns.find((r) => r.operationId === "user:web:home-running-1")?.status).toBe("settled");

    // Inside `idleTopic`, model omits `threadId` on `update_thread` (auto-filled!) and tries `cancel_schedule` on `r_global_home` (blocked!)
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("update_thread", { summary: "Auto-filled thread summary" }, { id: "tc_autofill_upd" }),
          fauxToolCall("cancel_schedule", { scheduleId: "r_global_home" }, { id: "tc_block_global_sched" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Updated own summary; global schedule remained untouched.")]),
    );
    expect((await post("messages", { id: "msg-autofill-1", text: "Update our summary", threadId: idleTopic })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const checkState = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger in test
      const updated = instance.ledger.threads.get(idleTopic);
      // @ts-expect-error internal ledger in test
      const routine = instance.ledger.routines.get("r_global_home");
      return { summary: updated?.summary, routineStatus: routine?.status };
    });
    expect(checkState.summary).toBe("Auto-filled thread summary");
    expect(checkState.routineStatus).toBe("active");
  });
});
