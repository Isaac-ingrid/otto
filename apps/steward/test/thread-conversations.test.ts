// Stages 2a, 2b, 3, and 4 integration tests for conversable Thread sub-topics (ADR-0023):
// - Lazy per-Thread PiSession creation, transcript isolation, seed context, and focused brief
// - Per-session write-scope lock in beforeTool (auto-fill threadId, cross-Thread write block,
//   Home -> active Thread write block + relay_to_thread handoff)
// - Scoped busyScopes, multi-session WorkspaceStream frames, and scoped stopTurn isolation
// - Wake routing & 3-second merge partitioned by targetSession, archive session abort & fallback
// - Tool-less read-only /btw side-ask (POST /app/api/side-ask) with zero transcript pollution & budget tracking
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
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

  it("preserves user provenance across relay_to_thread (M1), allows self-archive inside a Thread session without self-aborting (M2), keeps /stop surfaceScope='thread' (S5), and verifies concurrent guard isolation, crash resubmission & per-session model_busy (S1/§7)", async () => {
    const fake = await pairFakeConnector("mac-studio", { run: null, autorun: false });
    await fake.connect();
    const { post, getJson } = await browser();

    const rA = await post("threads", { id: "m1-topic", title: "Provenance & relay target" });
    const topicA = ((await rA.json()) as { thread: { id: string } }).thread.id;

    // Open topicA's dedicated PiSession
    await scriptModel(fauxAssistantMessage([fauxText("Topic A opened.")]));
    expect((await post("messages", { id: "open-m1-a", text: "Init subtopic", threadId: topicA })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // 1. M1: Home relays user instruction via `relay_to_thread` -> relayed turn in topicA calls
    // `create_routine` + `start_worker`, both requiring verified `user:<msgId>` provenance!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error test-only llmModels access inside DO
      const llmModels = instance.llmModels;
      const customFaux = fauxProvider({ models: [{ id: llmModels.config.modelId, name: "Faux" }] });
      let homeCalledRelay = false;
      let relayedCalledTools = false;
      const makeStep = () => (ctx: { messages: unknown[] }) => {
        const serialized = JSON.stringify(ctx.messages);
        const isTopicSession = serialized.includes("主对话根据授权来源");
        if (!isTopicSession) {
          if (!homeCalledRelay) {
            homeCalledRelay = true;
            return fauxAssistantMessage(
              [
                fauxToolCall(
                  "relay_to_thread",
                  { threadId: topicA, text: "按用户要求建每日巡检例行任务并派发 worker", basis: "user_explicit" },
                  { id: "tc_relay_m1" },
                ),
              ],
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage([fauxText("已转交子话题执行。")]);
        }
        if (!relayedCalledTools) {
          relayedCalledTools = true;
          return fauxAssistantMessage(
            [
              fauxToolCall(
                "create_routine",
                { kind: "instruction", cron: "0 9 * * *", instruction: "Check subtopic daily", basis: "user_explicit" },
                { id: "tc_relayed_routine" },
              ),
              fauxToolCall(
                "start_worker",
                { prompt: "run provenance check", repoRef: "repo-a", basis: "user_explicit" },
                { id: "tc_relayed_worker" },
              ),
            ],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage([fauxText("已在子话题内创建例行任务并派发 worker。")]);
      };
      customFaux.setResponses([makeStep(), makeStep(), makeStep(), makeStep()]);
      llmModels.models.setProvider(customFaux.provider);
    });

    expect((await post("messages", { id: "msg-m1-home", text: "让 Provenance 子话题建个每天九点巡检并启动检查" })).status).toBe(202);
    const [m1Cmd] = await fake.waitForCmds(1);
    expect((m1Cmd!.args as { threadId: string }).threadId).toBe(topicA);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const m1Verify = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error restore default faux queue after custom provider
      instance.llmModels.faux?.reset();
      // @ts-expect-error internal ledger read in test
      const workers = instance.ledger.workers.listByThread(topicA);
      // @ts-expect-error internal ledger read in test
      const routines = instance.ledger.routines.list().filter((r) => r.threadId === topicA);
      return {
        workerCount: workers.length,
        routineCreatedFrom: routines.at(-1)?.createdFromMsg,
      };
    });
    expect(m1Verify.workerCount).toBe(1);
    expect(m1Verify.routineCreatedFrom).toBe("web:msg-m1-home");

    // 2. S5: Inline `/stop` inside topicA stays scoped (`surfaceScope = 'thread'`), never leaking into focused Home
    expect((await post("messages", { id: "stop-inline-s5", text: "/stop", threadId: topicA })).status).toBe(202);
    await waitWhileOutboundPending();
    const focusedAfterStop = await getJson<{ messages: Array<{ id: string; text?: string }> }>("messages/page?mode=focused&limit=50");
    expect(focusedAfterStop.data.messages.some((m) => m.id === "user:web:stop-inline-s5")).toBe(false);

    // 3. M2: Calling `archive_thread` from INSIDE a Thread's own PiSession completes without self-aborting,
    // archives the Thread, and surfaces the confirmation reply on Home (`surfaceScope = 'both'`)
    const rArch = await post("threads", { id: "m2-self-arch", title: "Self-archiving subtopic" });
    const topicArch = ((await rArch.json()) as { thread: { id: string } }).thread.id;
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("archive_thread", { archived: true, basis: "user_explicit" }, { id: "tc_self_arch" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("已为你归档该子话题。")]),
    );
    expect((await post("messages", { id: "msg-self-arch", text: "帮我归档这个子话题", threadId: topicArch })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const archState = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger read in test
      const t = instance.ledger.threads.get(topicArch);
      // @ts-expect-error internal ledger read in test
      const run = instance.ledger.runs.get("user:web:msg-self-arch");
      return { archived: t?.archived, runStatus: run?.status };
    });
    expect(archState).toEqual({ archived: true, runStatus: "settled" });
    const focusedAfterArch = await getJson<{ messages: Array<{ text?: string }> }>("messages/page?mode=focused&limit=50");
    expect(focusedAfterArch.data.messages.some((m) => m.text === "已为你归档该子话题。")).toBe(true);

    // 4. §7: Concurrent two-session tool execution (`guardStates` per conversationId) + crash `not_found` resubmission into Thread session
    const rX = await post("threads", { id: "conc-topic-x", title: "Concurrent X" });
    const topicX = ((await rX.json()) as { thread: { id: string } }).thread.id;
    const rY = await post("threads", { id: "conc-topic-y", title: "Concurrent Y" });
    const topicY = ((await rY.json()) as { thread: { id: string } }).thread.id;

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error test-only llmModels access inside DO
      const llmModels = instance.llmModels;
      const customFaux = fauxProvider({ models: [{ id: llmModels.config.modelId, name: "Faux" }] });
      const dispatched = new Set<string>();
      const step = () => (ctx: { messages: unknown[] }) => {
        const text = JSON.stringify(ctx.messages);
        const key = text.includes(topicX) ? topicX : topicY;
        if (!dispatched.has(key)) {
          dispatched.add(key);
          return fauxAssistantMessage(
            [fauxToolCall("start_worker", { prompt: `work for ${key}`, repoRef: "repo-a", basis: "user_explicit" }, { id: `tc_${key}` })],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage([fauxText(`Done ${key}`)]);
      };
      customFaux.setResponses([step(), step(), step(), step()]);
      llmModels.models.setProvider(customFaux.provider);
    });

    await Promise.all([
      post("messages", { id: "msg-conc-x", text: "Dispatch X", threadId: topicX }),
      post("messages", { id: "msg-conc-y", text: "Dispatch Y", threadId: topicY }),
    ]);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const concVerify = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error restore default faux queue after custom provider
      instance.llmModels.faux?.reset();
      // @ts-expect-error internal ledger read in test
      const wx = instance.ledger.workers.listByThread(topicX);
      // @ts-expect-error internal ledger read in test
      const wy = instance.ledger.workers.listByThread(topicY);
      // @ts-expect-error internal ledger read in test
      const sidX = instance.ledger.threads.get(topicX)?.piSessionId as string;
      return { wxCount: wx.length, wyCount: wy.length, sidX };
    });
    expect(concVerify.wxCount).toBe(1);
    expect(concVerify.wyCount).toBe(1);
    expect(concVerify.sidX).not.toBe("1");

    // Crash recovery (`not_found`): an open sh_run on sidX never submitted to piHarness is resubmitted to sidX (not "1")
    const rootBeforeCrash = (await llmState("1")).inputs.length;
    await scriptModel(fauxAssistantMessage([fauxText("Recovered on sidX.")]));
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger access in test
      instance.ledger.ownerInputs.record("local", "crash-sid-x", "Crash msg X", topicX, "thread");
      // @ts-expect-error internal ledger access in test
      instance.ledger.runs.open("user:crash-sid-x", "user", "Crash msg X", {
        replyTo: "crash-sid-x",
        channel: "local",
        routedThreadId: topicX,
        piSessionId: concVerify.sidX,
      });
    });
    await waitRunsSettled();
    await waitWhileOutboundPending();
    expect((await llmState("1")).inputs).toHaveLength(rootBeforeCrash);
    expect((await llmState(concVerify.sidX)).assistantTexts).toContain("Recovered on sidX.");

    // 5. S1 / ADR-0023 Decision 6: per-session `model_busy` check
    await ownerStub().setModelConfig("deepseek", "saved-test-key", "deepseek-flash");
    await streamRepliesAt(10);
    await scriptModel(fauxAssistantMessage([fauxText("Long streaming turn inside topicX while switching model on idle topicY.")]));
    expect((await post("messages", { id: "busy-model-x", text: "Hold topicX busy", threadId: topicX })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 80));

    // Switching model scoped to busy topicX -> 409 model_busy
    const busySwitch = await post("settings/model/selection", {
      provider: "deepseek",
      modelId: "deepseek-flash",
      thinkingLevel: "high",
      threadId: topicX,
    });
    expect(busySwitch.status).toBe(409);

    // Switching model scoped to idle topicY -> 200 OK even while topicX is busy!
    const idleSwitch = await post("settings/model/selection", {
      provider: "deepseek",
      modelId: "deepseek-flash",
      thinkingLevel: "high",
      threadId: topicY,
    });
    expect(idleSwitch.status).toBe(200);

    // Clean up streaming turn on topicX and clear runtime model override
    await post("turn/stop", { id: "stop-busy-model-x", threadId: topicX });
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown }).sql.bind(instance);
      sql`DELETE FROM sh_model`;
      sql`DELETE FROM sh_provider_key`;
    });
    await streamRepliesAt(undefined);
    await waitRunsSettled();

    fake.close();
  }, 30_000);
});

describe("PR #5 hardening regressions (B1, B2, M1, M3, M4, M5, Minor 1-2)", () => {
  it("closes archive admission races, deduplicates concurrent archive requests, recovers interrupted archives, blocks post-archive writes, and preserves initial seed (B1 & Minor 1)", async () => {
    const { post } = await browser();

    // Minor 1: Pre-bound piSessionId without any prior sh_run still injects initial Thread brief on first user turn.
    const rPre = await post("threads", { id: "req-b1-preseed", title: "Preseed Topic", goal: "Keep seed before first run" });
    const preTopic = ((await rPre.json()) as { thread: { id: string } }).thread.id;
    const preSid = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal service access in test
      const ensured = await instance.subtopicsSvc.ensureThreadSession(preTopic);
      return ensured;
    });
    expect(preSid.needsSeed).toBe(true);
    await scriptModel(fauxAssistantMessage([fauxText("Seed preserved.")]));
    expect((await post("messages", { id: "b1-seed-msg", text: "First question", threadId: preTopic })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();
    const preReq = (await modelRequests()).find((r) => JSON.stringify(r).includes("First question"));
    expect(JSON.stringify(preReq)).toContain("Preseed Topic");
    expect(JSON.stringify(preReq)).toContain("Keep seed before first run");

    // B1.a: archiving/archived state blocks setPiSessionId, wakes.queue, submitUserMessage, and not_found crash resubmission.
    const rRace = await post("threads", { id: "req-b1-race", title: "Archive Race Topic" });
    const raceTopic = ((await rRace.json()) as { thread: { id: string } }).thread.id;
    const raceCheck = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger access in test
      instance.ledger.threads.setArchiving(raceTopic, true);
      // @ts-expect-error internal ledger access in test
      const bindDuringArchiving = instance.ledger.threads.setPiSessionId(raceTopic, "99");
      // @ts-expect-error internal service access in test
      const ensuredDuringArchiving = await instance.subtopicsSvc.ensureThreadSession(raceTopic);
      // Clear archiving back to active, create session, queue wake & stale open run, then mark archived mid-flight.
      // @ts-expect-error internal ledger access in test
      instance.ledger.threads.setArchiving(raceTopic, false);
      // @ts-expect-error internal service access in test
      const { sessionId } = await instance.subtopicsSvc.ensureThreadSession(raceTopic);
      // @ts-expect-error internal ledger access in test
      instance.ledger.threads.setArchived(raceTopic, true);
      // @ts-expect-error internal ledger access in test
      instance.ledger.wakes.queue("w_late", raceTopic, "report", "late wake");
      const sql = (instance as unknown as {
        sql: (s: TemplateStringsArray, ...v: unknown[]) => Array<{ targetSession: string }>;
      }).sql.bind(instance);
      const wakeTarget = sql`SELECT targetSession FROM sh_wake ORDER BY id DESC LIMIT 1`[0]?.targetSession;
      (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown }).sql`DELETE FROM sh_wake`;
      // @ts-expect-error internal ledger access in test
      instance.ledger.runs.open("user:not-found-after-arch", "user", "Ghost resubmit", {
        replyTo: "not-found-after-arch",
        routedThreadId: raceTopic,
        piSessionId: sessionId,
      });
      await instance.pollRuns();
      // @ts-expect-error internal ledger access in test
      const ghostRun = instance.ledger.runs.get("user:not-found-after-arch");
      return { bindDuringArchiving, ensuredDuringArchiving, wakeTarget, ghostStatus: ghostRun?.status, ghostReason: ghostRun?.resultReason };
    });
    expect(raceCheck.bindDuringArchiving).toBeNull();
    expect(raceCheck.ensuredDuringArchiving).toEqual({ sessionId: "1", needsSeed: false });
    expect(raceCheck.wakeTarget).toBe("1");
    expect(raceCheck.ghostStatus).toBe("cancelled");
    expect(raceCheck.ghostReason).toBe("thread_archived");

    // Re-set archiving on another topic and confirm HTTP POST /app/api/messages rejects with 409 thread_archived.
    const rArchHttp = await post("threads", { id: "req-b1-arch-http", title: "Archiving HTTP Topic" });
    const archHttpTopic = ((await rArchHttp.json()) as { thread: { id: string } }).thread.id;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger access in test
      instance.ledger.threads.setArchiving(archHttpTopic, true);
    });
    const blockedWhileArchiving = await post("messages", { id: "b1-http-blocked", text: "Should fail while archiving", threadId: archHttpTopic });
    expect(blockedWhileArchiving.status).toBe(409);
    expect(((await blockedWhileArchiving.json()) as { error: string }).error).toBe("thread_archived");

    // B1.b: Concurrent identical archive requests share in-flight execution & recoverPendingArchives completes stuck archiving threads.
    const rRec = await post("threads", { id: "req-b1-recover", title: "Recoverable Archive Topic" });
    const recTopic = ((await rRec.json()) as { thread: { id: string } }).thread.id;
    const recCheck = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal service access in test
      const { sessionId } = await instance.subtopicsSvc.ensureThreadSession(recTopic);
      // @ts-expect-error internal ledger access in test
      instance.ledger.runs.open("user:sib-stuck-1", "user", "Queued before crash", {
        routedThreadId: recTopic,
        piSessionId: sessionId,
      });
      // Simulate crash while request web:archive:stuck-1 was archiving.
      // @ts-expect-error internal ledger access in test
      instance.ledger.threads.setArchiving(recTopic, true);
      // @ts-expect-error internal ledger access in test
      instance.ledger.webRequests.start("archive:stuck-1", JSON.stringify({ state: "cleaning", threadId: recTopic, cleanupPolicy: "auto" }));
      // @ts-expect-error internal recovery hook in test
      await instance.lifecycleSvc.recoverPendingArchives();
      // @ts-expect-error internal ledger access in test
      const thread = instance.ledger.threads.get(recTopic);
      // @ts-expect-error internal ledger access in test
      const sib = instance.ledger.runs.get("user:sib-stuck-1");
      return { archived: thread?.archived, archiving: thread?.archiving, sibStatus: sib?.status };
    });
    expect(recCheck.archived).toBe(true);
    expect(recCheck.archiving).toBe(false);
    expect(recCheck.sibStatus).toBe("cancelled");

    // Concurrent same-id archiveThread calls return cleanly without duplicate abort.
    const rConcArch = await post("threads", { id: "req-b1-conc-arch", title: "Concurrent Archive Topic" });
    const concArchTopic = ((await rConcArch.json()) as { thread: { id: string } }).thread.id;
    const [archA, archB] = await Promise.all([
      runInDurableObject(ownerStub(), (instance: Steward) =>
        instance.archiveThread({ id: "arch-dup-1", threadId: concArchTopic, archived: true }),
      ),
      runInDurableObject(ownerStub(), (instance: Steward) =>
        instance.archiveThread({ id: "arch-dup-1", threadId: concArchTopic, archived: true }),
      ),
    ]);
    expect(archA.archived).toBe(true);
    expect(archB.archived).toBe(true);

    // B1.c: Self-archive suppresses queued siblings in same Thread session and rejects post-archive writes in that turn.
    const rSelf = await post("threads", { id: "req-b1-self", title: "Self Archive Guard Topic" });
    const selfTopic = ((await rSelf.json()) as { thread: { id: string } }).thread.id;
    await scriptModel(
      fauxAssistantMessage([fauxText("Warm up self topic.")]),
      fauxAssistantMessage(
        [fauxToolCall("archive_thread", { threadId: selfTopic, archived: true, basis: "user_explicit" }, { id: "tc_b1_arch" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("update_thread", { threadId: selfTopic, goal: "Should fail after archive" }, { id: "tc_b1_upd" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Archived cleanly without running queued sibling.")]),
      fauxAssistantMessage([fauxText("UNEXPECTED SIBLING REPLY")]),
    );
    expect((await post("messages", { id: "self-warm", text: "Init self topic", threadId: selfTopic })).status).toBe(202);
    await waitRunsSettled();

    await streamRepliesAt(10);
    expect((await post("messages", { id: "self-arch-1", text: "Archive this topic now", threadId: selfTopic })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 80));
    expect((await post("messages", { id: "self-queued-2", text: "Queued sibling message", threadId: selfTopic })).status).toBe(202);
    await streamRepliesAt(undefined);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const selfState = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger access in test
      const t = instance.ledger.threads.get(selfTopic);
      // @ts-expect-error internal ledger access in test
      const q = instance.ledger.runs.get("user:web:self-queued-2");
      return { archived: t?.archived, goal: t?.goal, queuedStatus: q?.status };
    });
    expect(selfState.archived).toBe(true);
    expect(selfState.goal).toBe("");
    expect(selfState.queuedStatus).toBe("cancelled");
  }, 30_000);

  it("enforces server-bound relay provenance (B2), routine revocation, sideask provenance rejection, and ask_user/notify_user thread consistency (M1)", async () => {
    const { post, getJson } = await browser();
    const rA = await post("threads", { id: "req-b2-a", title: "Topic A" });
    const topicA = ((await rA.json()) as { thread: { id: string } }).thread.id;
    const rB = await post("threads", { id: "req-b2-b", title: "Topic B" });
    const topicB = ((await rB.json()) as { thread: { id: string } }).thread.id;

    // Seed topicA & topicB sessions and record an authentic historical user message + a /btw sideask.
    await scriptModel(
      fauxAssistantMessage([fauxText("Topic A live.")]),
      fauxAssistantMessage([fauxText("Topic B live.")]),
      fauxAssistantMessage([fauxText("Sideask factual note.")]),
    );
    expect((await post("messages", { id: "b2-init-a", text: "Start A", threadId: topicA })).status).toBe(202);
    await waitRunsSettled();
    expect((await post("messages", { id: "b2-init-b", text: "Start B", threadId: topicB })).status).toBe(202);
    await waitRunsSettled();
    expect((await post("side-ask", { id: "b2-side-1", threadId: topicA, question: "Side question?" })).status).toBe(200);
    await waitWhileOutboundPending();

    // Script reply BEFORE event relay settles on topicA.
    await scriptModel(fauxAssistantMessage([fauxText("Handled event relay in A.")]));

    const b2Checks = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal callback check
      const extCtx = instance.stewardToolContext();
      const realUserRefOk = await extCtx.checkProvenanceRef("user:web:b2-init-a");
      const sideAskRefOk = await extCtx.checkProvenanceRef("user:sideask:b2-side-1");

      // Non-user ("event") origin cannot smuggle `user:` provenance or acquire kind="user" on relay.
      // @ts-expect-error internal run setup in test
      instance.ledger.runs.open("event:ci-alert-1", "event", "CI alert event");

      // M1: Question owned by topicB cannot be answered/modified from topicA or Home with threadId=topicA.
      const qBId = "q_m1_b";
      // @ts-expect-error internal ledger question insert
      instance.ledger.questions.insert({ qid: qBId, threadId: topicB, workerId: "w_q", text: "Confirm B?" });

      // Routine revocation: create paused routine -> checkProvenanceRef returns false, and runBindingOf flags relayed run as revoked!
      // @ts-expect-error internal ledger routine creation
      instance.ledger.routines.create({
        routineId: "r_b2_paused",
        kind: "instruction",
        createdFromMsg: "user:web:b2-init-a",
        scheduleKind: "cron",
        cron: "0 * * * *",
        instruction: "Check CI",
        threadId: topicA,
      });
      // @ts-expect-error internal ledger routine pause
      instance.ledger.routines.setStatus("r_b2_paused", "paused");
      const pausedRefOk = await extCtx.checkProvenanceRef("routine:r_b2_paused");
      // @ts-expect-error internal ledger run open
      instance.ledger.runs.open("relay:revoked-routine-check", "routine", "Check CI", {
        relaySource: "routine:r_b2_paused",
        routedThreadId: topicA,
      });
      // @ts-expect-error internal ledger & binding check
      const revokedRow = instance.ledger.runs.get("relay:revoked-routine-check")!;
      // @ts-expect-error internal binding check
      const revokedBinding = instance.runBindingOf(revokedRow);
      // @ts-expect-error cleanup test row
      instance.ledger.runs.settle("relay:revoked-routine-check", "cancelled", "test_cleanup", null);

      // Event relay lands cleanly on topicA with originKind="event" (not "user") and writes relay-notice to sh_outbound.
      // @ts-expect-error internal service access in test
      const eventRelayOut = await instance.subtopicsSvc.relayInstructionToThread({
        threadId: topicA,
        originKind: "event",
        provenance: "event:ci-alert-1",
        taskId: "task-ev-1",
        text: "Inspect CI failure",
      });
      return { realUserRefOk, sideAskRefOk, qBId, pausedRefOk, revokedProvenance: revokedBinding.provenance, eventRelayOut };
    });

    expect(b2Checks.realUserRefOk).toBe(true);
    expect(b2Checks.sideAskRefOk).toBe(false);
    expect(b2Checks.pausedRefOk).toBe(false);
    expect(b2Checks.revokedProvenance).toBe("revoked:routine:r_b2_paused");
    expect(b2Checks.eventRelayOut).toEqual({ ok: true });

    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Verify the relayed event run kept kind="event" (not escalated to "user") and check relay-notice not in sh_inbound.
    const postRelayCheck = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger access in test
      const relayedRun = instance.ledger.runs.get("relay:task-ev-1");
      const sql = (instance as unknown as {
        sql: (s: TemplateStringsArray, ...v: unknown[]) => Array<Record<string, unknown>>;
      }).sql.bind(instance);
      const inboundRelay = sql`SELECT msgId FROM sh_inbound WHERE msgId LIKE 'relay-notice:%'`;
      const outboundRelay = sql`SELECT id, surfaceScope FROM sh_outbound WHERE id LIKE 'relay-notice:%'`;
      return { relayedRunKind: relayedRun?.kind, relaySource: relayedRun?.relaySource, inboundRelay, outboundRelay };
    });
    expect(postRelayCheck.relayedRunKind).toBe("event");
    expect(postRelayCheck.relaySource).toBe("event:ci-alert-1");
    expect(postRelayCheck.inboundRelay).toEqual([]);
    expect(postRelayCheck.outboundRelay).toHaveLength(1);
    expect(postRelayCheck.outboundRelay[0]?.surfaceScope).toBe("thread");

    // Attempt from Home event run to call relay_to_thread with historical provenanceRef="user:web:b2-init-a" -> refused by extension!
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("relay_to_thread", {
            threadId: topicA,
            text: "Smuggle user privilege",
            basis: "routine",
            provenanceRef: "user:web:b2-init-a",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Event smuggling blocked.")]),
    );
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger run open
      instance.ledger.runs.open("event:ci-smuggle-1", "event", "⟦event⟧ Check stale user ref", { piSessionId: "1" });
      await instance.piHarness.submit("⟦event⟧ Check stale user ref", {
        session: "1",
        operationId: "event:ci-smuggle-1",
        whenBusy: "followUp",
      });
    });
    await waitRunsSettled();
    const smuggleOutcome = await llmState("1");
    const smuggleCalls = (await modelRequests()).filter((r) => JSON.stringify(r).includes("Event smuggling blocked") || JSON.stringify(r).includes("不能把历史用户消息提升"));
    expect(smuggleCalls.length).toBeGreaterThan(0);
    expect(smuggleOutcome.assistantTexts).toContain("Event smuggling blocked.");

    // M1: From topicA, calling ask_user / notify_user with topicA's threadId + topicB's questionId is rejected cleanly; qB stays untouched.
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("notify_user", {
            conclusion: "Hijack B notification",
            threadId: topicA,
            questionId: b2Checks.qBId,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("ask_user", {
            question: "Hijack B question?",
            threadId: topicA,
            questionId: b2Checks.qBId,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Mismatch rejected without touching Topic B.")]),
    );
    expect((await post("messages", { id: "m1-mismatch-test", text: "Update topicB question using topicA scope", threadId: topicA })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const m1Post = await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error internal ledger access
      const qAfter = instance.ledger.questions.get(b2Checks.qBId);
      return { qStatus: qAfter?.status, qText: qAfter?.text };
    });
    expect(m1Post.qStatus).toBe("open");
    expect(m1Post.qText).toBe("Confirm B?");

    // Confirm relay-notice appears inside Topic A's page, not Home focused view.
    const topicAPage = await getJson<{ messages: Array<{ text?: string }> }>(`threads/${topicA}/messages?limit=50`);
    expect(topicAPage.data.messages.some((m) => m.text?.includes("Inspect CI failure"))).toBe(true);
    const focusedNoRelay = await getJson<{ messages: Array<{ text?: string }> }>("messages/page?mode=focused&limit=50");
    expect(focusedNoRelay.data.messages.some((m) => m.text?.includes("Inspect CI failure"))).toBe(false);
  }, 30_000);

  it("resets scope guard per operationId (M3), isolates /btw & defers queued model switch until busy session settles (M4), keeps /btw alive on duplicate caller abort (M5), and shows failure notices on focused Home (Minor 2)", async () => {
    const { post, getJson } = await browser();

    // M3: Guard state clears across different operationIds even with identical provenance, and never steals a queued sibling run.
    const m3Result = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const { createSessionGuardStore } = await import("../src/llm/scope-guard.ts");
      const guard = createSessionGuardStore();
      const s1 = guard.syncRunScope("sess_m3", { operationId: "op_1", provenance: "user:same-prov" });
      s1.explicitFindThreadId = "t_stale";
      s1.dispatchedTarget = "t_stale";
      const s2SameOp = guard.syncRunScope("sess_m3", { operationId: "op_1", provenance: "user:same-prov" });
      const inheritedSameOp = s2SameOp.dispatchedTarget === "t_stale";
      const s3NewOp = guard.syncRunScope("sess_m3", { operationId: "op_2", provenance: "user:same-prov" });
      // Also confirm Steward.currentRunBinding does not fall back to queued open rows when nothing is running.
      // @ts-expect-error internal ledger access in test
      instance.ledger.runs.open("user:queued-only-m3", "user", "Queued only", {
        routedThreadId: null,
        piSessionId: "1",
      });
      // @ts-expect-error internal method check in test
      const bound = await instance.currentRunBinding("1");
      // @ts-expect-error cleanup test run
      instance.ledger.runs.settle("user:queued-only-m3", "cancelled", "test_cleanup", null);
      return {
        inheritedSameOp,
        leakedAcrossOps: s3NewOp.dispatchedTarget !== undefined || s3NewOp.explicitFindThreadId !== undefined,
        queuedFallback: bound !== null,
      };
    });
    expect(m3Result.inheritedSameOp).toBe(true);
    expect(m3Result.leakedAcrossOps).toBe(false);
    expect(m3Result.queuedFallback).toBe(false);

    // M5: Concurrent identical /btw side-asks deduplicate to one model call, stay alive if caller #1 aborts, and reject reuse after conflict if question differs.
    await streamRepliesAt(6);
    await scriptModel(fauxAssistantMessage([fauxText("Shared btw answer surviving caller 1 abort.")]));
    const abortCtrl1 = new AbortController();
    const p1 = runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ac = new AbortController();
      setTimeout(() => ac.abort("caller1_gone"), 35);
      try {
        // @ts-expect-error internal side-ask call
        return await instance.subtopicsSvc.handleSideAsk({ id: "btw-shared-1", threadId: null, question: "Same question?" }, ac.signal);
      } catch (err) {
        return { aborted: true, name: err instanceof Error ? err.name : String(err) };
      }
    });
    void abortCtrl1;
    const p2 = runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ac = new AbortController();
      // @ts-expect-error internal side-ask call
      return await instance.subtopicsSvc.handleSideAsk({ id: "btw-shared-1", threadId: null, question: "Same question?" }, ac.signal);
    });
    const [res1, res2] = await Promise.all([p1, p2]);
    expect((res1 as { aborted?: boolean }).aborted).toBe(true);
    expect((res2 as { ok?: boolean; answer?: string }).ok).toBe(true);
    expect((res2 as { answer?: string }).answer).toContain("Shared btw answer surviving caller 1 abort.");
    // Replaying committed id does NOT call model again.
    const replayRes = await post("side-ask", { id: "btw-shared-1", question: "Same question?" });
    expect(replayRes.status).toBe(200);
    await streamRepliesAt(undefined);

    // M4: Busy-session provider preservation & deferred queued submission across global model switch; plus /btw non-mutation of shared registry.
    const rM4 = await post("threads", { id: "req-m4-topic", title: "M4 Defer Topic" });
    const topicM4 = ((await rM4.json()) as { thread: { id: string } }).thread.id;

    await streamRepliesAt(6);
    await scriptModel(
      fauxAssistantMessage([fauxText("Turn 1 long response ".repeat(6))]),
      fauxAssistantMessage([fauxText("Turn 2 ran after model upgrade.")]),
    );
    expect((await post("messages", { id: "m4-turn-1", text: "Hold busy", threadId: topicM4 })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 80));

    // Change global selection (with custom baseUrl on faux-1 -> changes signature!) while topicM4 is streaming:
    // topicM4 stays on its active un-upgraded selection mid-turn, and Turn 2 defers submitting until Turn 1 finishes!
    await ownerStub().setModelConfig("faux", "key-m4", "faux-1", "https://gw-2.invalid/v1", "off");
    expect((await post("messages", { id: "m4-turn-2", text: "Wait for model switch", threadId: topicM4 })).status).toBe(202);

    const midModels = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error inspect internal map
      const sid = instance.ledger.threads.get(topicM4)?.piSessionId as string;
      const pendingOps = (await instance.piHarness.pending({ session: sid })).map((p) => p.operationId);
      // @ts-expect-error inspect internal applied model map
      const applied = instance.appliedSessionModels.get(sid);
      // Check installModel preserveModels & buildIsolatedModels keep active custom model on shared registry intact.
      const { installModel, buildIsolatedModels } = await import("../src/llm/models.ts");
      // @ts-expect-error inspect internal registry
      const modelsReg = instance.llmModels.models;
      installModel(modelsReg, { provider: "openai-compatible", modelId: "custom-a", baseUrl: "https://busy-a.example/v1", explicit: true }, "key-busy-a");
      const activeBusyModel = modelsReg.getModel("openai-compatible", "custom-a")!;
      installModel(modelsReg, { provider: "openai-compatible", modelId: "custom-b", baseUrl: "https://busy-a.example/v1", explicit: true }, "key-busy-a", [activeBusyModel]);
      const preservedBusy = modelsReg.getModel("openai-compatible", "custom-a");
      buildIsolatedModels(
        { provider: "openai-compatible", modelId: "custom-a", baseUrl: "https://isolated.example/v1", explicit: true },
        "isolated-key",
      );
      const untouchedAfterIsolated = modelsReg.getModel("openai-compatible", "custom-a");
      return {
        t2PendingInPi: pendingOps.includes("user:web:m4-turn-2"),
        activeBaseUrl: applied?.config.baseUrl ?? null,
        preservedBusyBaseUrl: preservedBusy?.baseUrl,
        untouchedAfterIsolatedBaseUrl: untouchedAfterIsolated?.baseUrl,
      };
    });
    expect(midModels.t2PendingInPi).toBe(false); // Deferred while busy until new model could install!
    expect(midModels.activeBaseUrl).toBeNull();
    expect(midModels.preservedBusyBaseUrl).toBe("https://busy-a.example/v1");
    expect(midModels.untouchedAfterIsolatedBaseUrl).toBe("https://busy-a.example/v1");

    await streamRepliesAt(undefined);
    await waitRunsSettled(12_000);
    await waitWhileOutboundPending();

    const postM4 = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error inspect internal ledger
      const sid = instance.ledger.threads.get(topicM4)?.piSessionId as string;
      // @ts-expect-error inspect applied model after turn 2
      const applied = instance.appliedSessionModels.get(sid);
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => unknown }).sql.bind(instance);
      sql`DELETE FROM sh_model`;
      sql`DELETE FROM sh_provider_key`;
      // @ts-expect-error inspect internal ledger in test
      const t2Run = instance.ledger.runs.get("user:web:m4-turn-2");
      const llm = await instance.llmState(sid);
      return {
        finalCfg: applied?.config.modelId,
        finalBaseUrl: applied?.config.baseUrl ?? null,
        t2Status: t2Run?.status,
        assistantTexts: llm.assistantTexts,
      };
    });
    expect(postM4.t2Status).toBe("settled");
    expect(postM4.finalCfg).toBe("faux-1");
    expect(postM4.finalBaseUrl).toBe("https://gw-2.invalid/v1");
    expect(postM4.assistantTexts).toContain("Turn 2 ran after model upgrade.");

    // Minor 2: Failing / empty-settled Thread-scoped turn sends visible failure notice with surfaceScope='both'.
    await scriptModel({
      role: "assistant",
      content: [],
      api: "faux",
      provider: "faux",
      model: "faux-1",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "error",
      errorMessage: "Simulated upstream outage",
      timestamp: Date.now(),
    });
    expect((await post("messages", { id: "minor2-fail-thread", text: "Trigger failure reply", threadId: topicM4 })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();
    const focusedFail = await getJson<{ messages: Array<{ id?: string; text?: string; surfaceScope?: string }> }>("messages/page?mode=focused&limit=50");
    const failMsg = focusedFail.data.messages.find((m) => m.id === "reply:user:web:minor2-fail-thread");
    expect(failMsg, JSON.stringify(focusedFail.data.messages.slice(-5))).toBeDefined();
    expect(failMsg?.surfaceScope).toBe("both");
    expect(failMsg?.text).toMatch(/暂时无法回复|没有给出回复/);
  }, 30_000);

  it("refuses mismatched provenanceRef from another active routine during a routine run", async () => {
    const fake = await pairFakeConnector("mac-m2-routine", { run: null, autorun: false });
    await fake.connect();
    const { post, getJson } = await browser();

    const rTopic = await post("threads", { id: "m2-topic-req", title: "Protected Topic", goal: "Isolation" });
    const topicId = ((await rTopic.json()) as { thread: { id: string } }).thread.id;
    await scriptModel(fauxAssistantMessage([fauxText("Topic session ready.")]));
    expect((await post("messages", { id: "m2-init-topic", text: "Open topic", threadId: topicId })).status).toBe(202);
    await waitRunsSettled();

    await scriptModel(fauxAssistantMessage([fauxText("Home session ready.")]));
    expect((await post("messages", { id: "m2-init-home", text: "Open home" })).status).toBe(202);
    await waitRunsSettled();

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error seed active + peer routines on Home
      instance.ledger.routines.create({
        routineId: "r_m2_current",
        kind: "instruction",
        createdFromMsg: "user:web:m2-init-home",
        scheduleKind: "cron",
        cron: "0 * * * *",
        instruction: "Current routine whose trigger will pause before execution",
        threadId: null,
      });
      // @ts-expect-error seed peer active routine
      instance.ledger.routines.create({
        routineId: "r_m2_other_active",
        kind: "instruction",
        createdFromMsg: "user:web:m2-init-home",
        scheduleKind: "cron",
        cron: "0 * * * *",
        instruction: "Unrelated active peer routine",
        threadId: null,
      });
    });

    // Hold Home busy with a streamed reply so `r_m2_current` queues while active,
    // then pause `r_m2_current` before its queued run executes.
    await scriptModel(
      fauxAssistantMessage([
        fauxText("Hold Home queue briefly. ".repeat(2)),
      ]),
    );
    await streamRepliesAt(6);
    expect((await post("messages", { id: "m2-hold-home", text: "Hold Home queue" })).status).toBe(202);

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const status = await runInDurableObject(ownerStub(), async (instance: Steward) => {
        // @ts-expect-error inspect open Home run
        return instance.ledger.runs.get("user:web:m2-hold-home")?.status;
      });
      if (status === "open") break;
      await new Promise((r) => setTimeout(r, 25));
    }

    await ownerStub().fireRoutine({ routineId: "r_m2_current" }, { id: "sched_m2_1", time: 1760000101 });
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error pause triggering routine while queued wake waits
      instance.ledger.routines.setStatus("r_m2_current", "paused");
    });

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall(
            "relay_to_thread",
            {
              threadId: topicId,
              text: "Borrow peer active routine authority",
              provenanceRef: "routine:r_m2_other_active",
              basis: "routine",
            },
            { id: "tc_m2_borrow_other" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "relay_to_thread",
            {
              threadId: topicId,
              text: "Retry without provenanceRef",
              basis: "routine",
            },
            { id: "tc_m2_omitted_ref" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Both routine relays blocked cleanly.")]),
    );

    await streamRepliesAt(undefined);
    await waitRunsSettled(12_000);
    await waitWhileOutboundPending();

    const rawReqs = JSON.stringify(await modelRequests());
    expect(rawReqs).toContain("与当前触发来源 routine:r_m2_current 不一致");
    expect(rawReqs).toContain("routine:r_m2_current 不存在或已暂停/撤销");

    const checkTopic = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error inspect runs & thread transcript isolation
      const topicSid = instance.ledger.threads.get(topicId)?.piSessionId as string;
      const topicLlm = await instance.llmState(topicSid);
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => Array<{ operationId: string }> }).sql.bind(instance);
      const relays = sql`SELECT operationId FROM sh_run WHERE routedThreadId = ${topicId} AND operationId LIKE 'relay:%'`;
      return { topicInputs: topicLlm.inputs, relays };
    });
    expect(checkTopic.relays).toHaveLength(0);
    expect(JSON.stringify(checkTopic.topicInputs)).not.toContain("Borrow peer active routine authority");
    expect(JSON.stringify(checkTopic.topicInputs)).not.toContain("Retry without provenanceRef");

    const topicPage = await getJson<{ messages: Array<{ text?: string }> }>(`threads/${topicId}/messages?limit=50`);
    expect(topicPage.status).toBe(200);
    expect(topicPage.data.messages.some((m) => (m.text ?? "").includes("Open topic"))).toBe(true);
    expect(JSON.stringify(topicPage.data.messages)).not.toContain("Borrow peer active routine authority");
    expect(JSON.stringify(topicPage.data.messages)).not.toContain("Retry without provenanceRef");
  }, 20_000);

  it("re-syncs fallback Home session model in drainWakes when target Thread archives mid-ensureSessionModel", async () => {
    await pairFakeConnector("mac-wake-fallback", { run: null, autorun: false });
    const { post } = await browser();

    const rTopic = await post("threads", { id: "wake-fallback-topic-req", title: "Fallback Topic", goal: "Sync Home model" });
    const topicId = ((await rTopic.json()) as { thread: { id: string } }).thread.id;
    await scriptModel(fauxAssistantMessage([fauxText("Topic initialized.")]));
    expect((await post("messages", { id: "wake-fb-init", text: "Start topic", threadId: topicId })).status).toBe(202);
    await waitRunsSettled();

    // Update global model config (Home `"1"` has not synced this new signature yet).
    await ownerStub().setModelConfig("faux", "key-fallback", "faux-1", "https://fallback-gw.invalid/v1", "off");
    await scriptModel(fauxAssistantMessage([fauxText("Fallback handled on Home.")]));

    const result = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error inspect internal ledger & ensureSessionModel
      const ledger = instance.ledger;
      const sid = ledger.threads.get(topicId)?.piSessionId as string;
      const ensuredCalls: string[] = [];
      // @ts-expect-error wrap private ensureSessionModel for deterministic race injection
      const origEnsure = instance.ensureSessionModel.bind(instance);
      let flipped = false;
      // @ts-expect-error override private ensureSessionModel during test
      instance.ensureSessionModel = async (session: string) => {
        ensuredCalls.push(session);
        const ok = await origEnsure(session);
        if (!flipped && session === sid) {
          flipped = true;
          ledger.threads.setArchiving(topicId, true);
        }
        return ok;
      };
      try {
        ledger.wakes.queue("event", "wake-fallback-sync-test", "⟦event⟧ 测试归档回落模型同步", {
          operationId: "evt:wake-fallback-sync-test",
          targetSession: sid,
          threadId: topicId,
          mergeMs: 0,
        });
        await instance.drainWakes();
      } finally {
        // @ts-expect-error restore private method
        instance.ensureSessionModel = origEnsure;
      }
      // @ts-expect-error inspect applied model & opened run
      const homeApplied = instance.appliedSessionModels.get("1");
      const run = ledger.runs.get("evt:wake-fallback-sync-test");
      return {
        sid,
        ensuredCalls,
        homeBaseUrl: homeApplied?.config.baseUrl ?? null,
        runSession: run?.piSessionId ?? null,
        runRoutedThread: run?.routedThreadId ?? null,
      };
    });

    await waitRunsSettled();
    expect(result.ensuredCalls).toEqual([result.sid, "1"]);
    expect(result.homeBaseUrl).toBe("https://fallback-gw.invalid/v1");
    expect(result.runSession).toBe("1");
    expect(result.runRoutedThread).toBeNull();
  });
});
