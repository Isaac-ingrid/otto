// ADR-0029 Stage 3 regressions:
// 1. Deferred routing action on `ask_user` candidate cards: zero-LLM direct dispatch on tap,
//    card summary display, non-user turn refusal, and smooth fallback on expiry / archived /
//    dependency-blocked / non-unique live worker.
// 2. Session-scoped tool pruning (`exposedToolRemovalNames`) & trimmed `ROLE_PROMPT`.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Steward } from "../src/steward.ts";
import type { Ledger, LedgerSql } from "../src/ledger.ts";
import { exposedToolRemovalNames } from "../src/llm/role-guard.ts";
import { ROLE_PROMPT } from "../src/llm/extension.ts";
import { parseDeferredRoutingAction } from "../src/deferred-routing-action.ts";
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
  type FakeConnector,
} from "./helpers.ts";

const sqlOf = (instance: Steward): LedgerSql =>
  (instance as unknown as { sql: LedgerSql }).sql.bind(instance) as LedgerSql;

function cardActionEvent(cardMsgId: string, action: string) {
  return { cardMsgId, action };
}

async function connectedMachine(name = "mac-defer"): Promise<FakeConnector> {
  const fake = await pairFakeConnector(name, { run: null, autorun: false });
  await fake.connect();
  return fake;
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0029 Stage 3: deferred routing action validation & zero-LLM tap execution", () => {
  it("rejects forbidden target/bypass fields in parseDeferredRoutingAction", () => {
    expect(parseDeferredRoutingAction({ kind: "start_worker", prompt: "fix", threadId: "t_1" }).ok).toBe(false);
    expect(parseDeferredRoutingAction({ kind: "send_to_worker", text: "hi", intent: "now", workerId: "w_1" }).ok).toBe(false);
    expect(parseDeferredRoutingAction({ kind: "start_worker", prompt: "fix", allowCooldownProbe: true }).ok).toBe(false);
    expect(parseDeferredRoutingAction({ kind: "start_worker", prompt: "修登录", repoRef: "repo-a", mode: "write" }).ok).toBe(true);
  });

  it("dispatches start_worker with ZERO Steward LLM calls on candidate tap and displays action summary on card", async () => {
    const fake = await connectedMachine("mac-defer");
    const out1 = await ownerStub().dispatchForTest({ prompt: "任务 A", repoRef: "repo-a", newTitle: "任务 A" });
    const out2 = await ownerStub().dispatchForTest({ prompt: "任务 B", repoRef: "repo-a", newTitle: "任务 B" });
    if (out1.kind !== "dispatched" || out2.kind !== "dispatched") throw new Error("dispatch failed");
    // Drain initial two start_worker commands and settle both workers so out1 is idle & ready.
    const initialCmds = await fake.waitForCmds(2);
    for (const c of initialCmds) {
      const wid = String((c.args as Record<string, unknown>).workerId);
      fake.send({ t: "cmd_ack", re: c.id, status: "accepted" });
      await fake.emit("started", wid, { sessionId: wid, branch: `otto/${wid}` });
      await fake.emit("report", wid, { type: "report", status: "done", summary: "ok" });
      await fake.emit("settled", wid, { type: "settled", outcome: "reported" });
    }
    await waitRunsSettled();
    await waitWhileOutboundPending();

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("ask_user", {
            question: "这条改动归属哪个事项？",
            candidates: [
              { threadId: out1.threadId, label: "任务 A" },
              { threadId: out2.threadId, label: "任务 B" },
            ],
            deferredAction: {
              kind: "start_worker",
              prompt: "补充单元测试",
              repoRef: "repo-a",
              mode: "write",
            },
          }),
        ],
        { stopReason: "toolUse" },
      ),
    );
    await postEvent(messageEvent({ msgId: "om_defer_ask_1", text: "把单测补一下" }));
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const rows = await ownerStub().outboundRows(20);
    const askRow = rows.find((r) => r.kind === "card" && String(r.id).startsWith("ask:"));
    expect(askRow).toBeTruthy();
    const cardPayload = JSON.parse(String(askRow!.payload)) as { card: { text: string; buttons: Array<{ label: string; action: string }> } };
    expect(cardPayload.card.text).toContain("📌");
    expect(cardPayload.card.text).toContain("补充单元测试");
    const firstBtn = cardPayload.card.buttons[0]!;
    expect(firstBtn.action).toMatch(/^ask:q_steward_.+:0$/);

    const reqCountBeforeTap = (await modelRequests()).length;

    // Tap candidate 0 -> should dispatch directly via dispatcher with ZERO Steward LLM calls!
    await postEvent(cardActionEvent(String(askRow!.providerMsgId), firstBtn.action));
    await waitWhileOutboundPending();

    const reqCountAfterTap = (await modelRequests()).length;
    expect(reqCountAfterTap).toBe(reqCountBeforeTap);

    // Connector received a 3rd command resuming out1's healthy worker with the deferred prompt.
    const cmds = await fake.waitForCmds(3);
    const thirdCmd = cmds[2]!;
    const thirdArgs = thirdCmd.args as Record<string, unknown>;
    expect(["send", "start_worker"]).toContain(thirdCmd.kind);
    expect(thirdArgs.text ?? thirdArgs.prompt).toBe("补充单元测试");
    fake.close();
  }, 25_000);

  it("falls back smoothly to Steward LLM when deferredAction is expired or dependency-blocked", async () => {
    const fake = await connectedMachine("mac-defer-fb");
    const out1 = await ownerStub().dispatchForTest({ prompt: "上游", repoRef: "repo-a", newTitle: "上游事项" });
    const out2 = await ownerStub().dispatchForTest({ prompt: "下游", repoRef: "repo-a", newTitle: "下游事项" });
    if (out1.kind !== "dispatched" || out2.kind !== "dispatched") throw new Error("dispatch failed");
    await fake.waitForCmds(2);

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("ask_user", {
            question: "归属哪件？",
            candidates: [
              { threadId: out1.threadId, label: "上游事项" },
              { threadId: out2.threadId, label: "下游事项" },
            ],
            deferredAction: {
              kind: "start_worker",
              prompt: "改接口",
              repoRef: "repo-a",
              mode: "write",
            },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      // Fallback turn after expired deferredAction triggers submitUserMessage:
      fauxAssistantMessage([fauxText("预绑定已过期，我重新帮你确认一下。")]),
    );
    await postEvent(messageEvent({ msgId: "om_defer_exp_1", text: "改一下接口" }));
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const rows = await ownerStub().outboundRows(20);
    const askRow = rows.find((r) => r.kind === "card" && String(r.id).startsWith("ask:"));
    expect(askRow).toBeTruthy();
    const cardPayload = JSON.parse(String(askRow!.payload)) as { card: { buttons: Array<{ action: string }> } };
    const firstBtn = cardPayload.card.buttons[0]!;
    const qid = firstBtn.action.split(":")[1]!;

    // Expire the deferred action before the user taps.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = sqlOf(instance);
      sql`UPDATE sh_question SET deferredExpiresAt = ${Date.now() - 1_000} WHERE qid = ${qid}`;
    });

    const reqBefore = (await modelRequests()).length;
    await postEvent(cardActionEvent(String(askRow!.providerMsgId), firstBtn.action));
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const reqsAfter = await modelRequests();
    expect(reqsAfter.length).toBeGreaterThan(reqBefore);

    // Also test dependency-blocked fallback: add a blocking dependency on out2 and tap out2 -> falls back to LLM.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      ledger.deps.add({ threadId: out2.threadId, dependsOnThreadId: out1.threadId, createdBy: "user:test" });
    });
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("ask_user", {
            question: "继续哪个事项？",
            candidates: [
              { threadId: out1.threadId, label: "上游事项" },
              { threadId: out2.threadId, label: "下游事项" },
            ],
            deferredAction: {
              kind: "start_worker",
              prompt: "改下游代码",
              repoRef: "repo-a",
              mode: "write",
            },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("下游事项仍被上游依赖阻塞，我来说明一下。")]),
    );
    await postEvent(messageEvent({ msgId: "om_defer_dep_1", text: "改一下下游代码" }));
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const askRowsDep = (await ownerStub().outboundRows(30)).filter((r) => r.kind === "card" && String(r.id).startsWith("ask:"));
    const askDep = askRowsDep.at(-1)!;
    const btnDep = (JSON.parse(String(askDep.payload)) as { card: { buttons: Array<{ action: string }> } }).card.buttons[1]!;
    const reqBeforeDep = (await modelRequests()).length;
    await postEvent(cardActionEvent(String(askDep.providerMsgId), btnDep.action));
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const reqsAfterDep = await modelRequests();
    expect(reqsAfterDep.length).toBeGreaterThan(reqBeforeDep);
    expect(reqsAfterDep.at(-1)!.userText).toContain("blocked_by_dependencies");
    fake.close();
  }, 35_000);

  it("refuses deferredAction on non-user (event) turns", async () => {
    let tid = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      tid = ledger.threads.create({ title: "事件测试", goal: "g" }).threadId;
      ledger.wakes.queue("event", "k_nonuser_defer", "⟦event⟧ worker finished", {
        operationId: "evt:nonuser_defer",
        dueAt: Date.now() - 1_000,
      });
    });

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("ask_user", {
            question: "选哪个？",
            candidates: [{ threadId: tid, label: "事件测试" }],
            deferredAction: { kind: "start_worker", prompt: "bad", repoRef: "repo-a" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("no_action", { reason: "refused" })], { stopReason: "toolUse" }),
    );

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await instance.drainWakes();
    });
    await waitRunsSettled();

    const reqs = await modelRequests();
    expect(reqs.some((r) => r.lastToolResult.includes("refused") && r.lastToolResult.includes("deferredAction"))).toBe(true);
  }, 20_000);
});

describe("ADR-0029 Stage 3: session-scoped tool pruning & ROLE_PROMPT trimming", () => {
  it("hides read_role_skill when a Role has zero bound managed skills and exposes it once bound", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const rolesRuntime = (instance as unknown as {
        rolesRuntime: { ensureRoleSession: (rid: string) => Promise<{ sessionId: string }> };
      }).rolesRuntime;

      const role = ledger.roles.upsert({
        slug: "skill-prune-role",
        name: "Skill Prune Role",
        soulText: "Audit",
        scopeMode: "all_repos",
        allowedToolPreset: "triage_readonly",
      });
      const { sessionId } = await rolesRuntime.ensureRoleSession(role.roleId);

      // 0 bound skills -> read_role_skill is removed from model tool exposure.
      expect(exposedToolRemovalNames(ledger, sessionId).has("read_role_skill")).toBe(true);

      // Bind 1 managed skill -> read_role_skill becomes exposed.
      const skill = ledger.roleSkills.upsert({
        slug: "audit-check",
        name: "Audit Check",
        description: "Checklist",
        markdown: "# Checklist\n- Check auth",
      });
      ledger.roleSkills.setBindings(role.roleId, [{ skillId: skill.skillId, attachMode: "always_worker", priority: 100 }]);
      expect(exposedToolRemovalNames(ledger, sessionId).has("read_role_skill")).toBe(false);
    });
  });

  it("keeps ROLE_PROMPT compact while preserving essential routing and identity rules", () => {
    expect(ROLE_PROMPT.length).toBeLessThan(2_000);
    expect(ROLE_PROMPT).toContain("Otto");
    expect(ROLE_PROMPT).toContain("find_threads");
    expect(ROLE_PROMPT).toContain("deferredAction");
    expect(ROLE_PROMPT).toContain("notes_propose");
  });

  it("dispatches send_to_worker with ZERO LLM calls when chosen Thread has 1 live worker, and falls back when 0 live workers", async () => {
    const fake = await connectedMachine("mac-defer-send");
    const out1 = await ownerStub().dispatchForTest({ prompt: "运行中任务", repoRef: "repo-a", newTitle: "运行中任务" });
    const out2 = await ownerStub().dispatchForTest({ prompt: "已完成任务", repoRef: "repo-a", newTitle: "已完成任务" });
    if (out1.kind !== "dispatched" || out2.kind !== "dispatched") throw new Error("dispatch failed");
    const [cmd1, cmd2] = await fake.waitForCmds(2);
    const w1 = String((cmd1!.args as Record<string, unknown>).workerId);
    const w2 = String((cmd2!.args as Record<string, unknown>).workerId);
    // Keep w1 running; settle w2 so out2 has 0 live workers.
    fake.send({ t: "cmd_ack", re: cmd1!.id, status: "accepted" });
    await fake.emit("started", w1, { sessionId: w1, branch: "otto/live-1" });
    fake.send({ t: "cmd_ack", re: cmd2!.id, status: "accepted" });
    await fake.emit("started", w2, { sessionId: w2, branch: "otto/done-2" });
    await fake.emit("report", w2, { type: "report", status: "done", summary: "done" });
    await fake.emit("settled", w2, { type: "settled", outcome: "reported" });
    await waitRunsSettled();
    await waitWhileOutboundPending();

    // Case 1: tap out1 (1 live worker) -> zero-LLM send_to_worker.
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("ask_user", {
            question: "这条补充指令发给哪个任务？",
            candidates: [
              { threadId: out1.threadId, label: "运行中任务" },
              { threadId: out2.threadId, label: "已完成任务" },
            ],
            deferredAction: { kind: "send_to_worker", text: "顺便加一下超时日志", intent: "after" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
    );
    await postEvent(messageEvent({ msgId: "om_defer_send_1", text: "顺便加一下超时日志" }));
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const askRow1 = (await ownerStub().outboundRows(20)).find((r) => r.kind === "card" && String(r.id).startsWith("ask:"));
    expect(askRow1).toBeTruthy();
    const btn1 = (JSON.parse(String(askRow1!.payload)) as { card: { buttons: Array<{ action: string }> } }).card.buttons[0]!;
    const reqBefore = (await modelRequests()).length;
    await postEvent(cardActionEvent(String(askRow1!.providerMsgId), btn1.action));
    await waitWhileOutboundPending();
    expect((await modelRequests()).length).toBe(reqBefore);
    const allCmds = await fake.waitForCmds(3);
    const sendCmd = allCmds[2]!;
    expect(sendCmd.kind).toBe("send");
    expect((sendCmd.args as Record<string, unknown>).workerId).toBe(w1);

    // Case 2: tap out2 (0 live workers) -> falls back smoothly to Steward LLM.
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("ask_user", {
            question: "发给哪个？",
            candidates: [
              { threadId: out1.threadId, label: "运行中任务" },
              { threadId: out2.threadId, label: "已完成任务" },
            ],
            deferredAction: { kind: "send_to_worker", text: "再检查下", intent: "after" },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("该事项当前没有运行中的 worker，我来帮你处理。")]),
    );
    await postEvent(messageEvent({ msgId: "om_defer_send_2", text: "再检查下" }));
    await waitRunsSettled();
    await waitWhileOutboundPending();

    const askRows = (await ownerStub().outboundRows(30)).filter((r) => r.kind === "card" && String(r.id).startsWith("ask:"));
    const askRow2 = askRows.at(-1)!;
    const btn2 = (JSON.parse(String(askRow2.payload)) as { card: { buttons: Array<{ action: string }> } }).card.buttons[1]!;
    const reqBeforeFb = (await modelRequests()).length;
    await postEvent(cardActionEvent(String(askRow2.providerMsgId), btn2.action));
    await waitRunsSettled();
    await waitWhileOutboundPending();
    expect((await modelRequests()).length).toBeGreaterThan(reqBeforeFb);
    fake.close();
  }, 30_000);
});
