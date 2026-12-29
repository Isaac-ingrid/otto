import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ServerKey } from "@isaac2ingrid/protocol";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, pairFakeConnector, resetLedgerState, webLogin } from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  serverKeys: () => Promise<ServerKey[]>;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

const ORIGIN = "https://example.com";

describe("workspace orchestration", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("exposes thread.orchestration counts in /app/api/workspace and clears them via cancelOrchestration", async () => {
    const mac = await pairFakeConnector("mac-ui", {
      autorun: false,
      agents: ["pi"],
      repos: [{ repoId: "repo-ui", name: "otto" }],
    });
    await mac.connect();

    let threadId = "";
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const t = instance.ledger.threads.create({ title: "UI 编排状态暴露", goal: "ui orch", repoIds: ["repo-ui"] });
      threadId = t.threadId;
      instance.ledger.workers.register({
        workerId: "w_ui_gate",
        threadId,
        deviceId: mac.deviceId,
        repoId: "repo-ui",
        agent: "pi",
        mode: "write",
        cmdId: "cmd:ui_g",
        recipe: "gated-standard",
        gateStatus: "pending_review",
      });
      instance.ledger.parallelGroups.create({
        threadId,
        repoRef: "otto",
        topology: "split",
        status: "running",
        legWorkerIds: ["w_ui_gate"],
      });
      instance.ledger.committees.create({
        threadId,
        repoId: "repo-ui",
        topic: "UI 会诊",
        memberWorkerIds: ["w_ui_gate"],
      });
    });

    const cookie = await webLogin();
    const ws1 = (await (await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })).json()) as {
      csrf: string;
      threads: Array<{
        id: string;
        orchestration?: { activeGates: number; activeParallelGroups: number; activeCommittees: number };
      }>;
    };
    const t1 = ws1.threads.find((t) => t.id === threadId)!;
    expect(t1.orchestration).toEqual({ activeGates: 1, activeParallelGroups: 1, activeCommittees: 1 });

    const stopRes = await SELF.fetch(`${ORIGIN}/app/api/threads/${encodeURIComponent(threadId)}/stop`, {
      method: "POST",
      headers: {
        cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-csrf-token": ws1.csrf,
      },
      body: JSON.stringify({ id: "stop-ui-orch-1", cancelOrchestration: true }),
    });
    expect(stopRes.status).toBe(200);

    const ws2 = (await (await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })).json()) as typeof ws1;
    const t2 = ws2.threads.find((t) => t.id === threadId)!;
    expect(t2.orchestration).toEqual({ activeGates: 0, activeParallelGroups: 0, activeCommittees: 0 });
  });

  it("F10 + UI hardening: push-sw.js validates thread deep-links and workspace.js guards 4401 + safeUrl + cancel-thread-orchestration", async () => {
    const cookie = await webLogin();
    const swRes = await SELF.fetch(`${ORIGIN}/app/push-sw.js`, { headers: { cookie } });
    expect(swRes.status).toBe(200);
    const swSrc = await swRes.text();
    expect(swSrc).toContain(String.raw`^\/app(?:\/(?:threads|roles)\/[A-Za-z0-9_-]{1,64})?$`);
    expect(swSrc).toContain("existing.navigate(targetUrl)");

    const wsJsRes = await SELF.fetch(`${ORIGIN}/app/assets/workspace.js`, { headers: { cookie } });
    expect(wsJsRes.status).toBe(200);
    const wsSrc = await wsJsRes.text();
    expect(wsSrc).toContain("event?.code === 4401");
    expect(wsSrc).toContain("cancel-thread-orchestration");
    expect(wsSrc).toContain("!thread.archived && hasActiveOrchestration ?");
    expect(wsSrc).toContain("safeUrl(button.url)");
    expect(wsSrc).toContain("safeUrl(pr.url)");
    expect(wsSrc).toContain("safeUrl(w.url)");

    const wsCssRes = await SELF.fetch(`${ORIGIN}/app/assets/workspace.css`, { headers: { cookie } });
    expect(wsCssRes.status).toBe(200);
    const cssSrc = await wsCssRes.text();
    expect(cssSrc).toContain(".badge {");
    expect(cssSrc).toContain(".badge.ok {");
    expect(cssSrc).toContain(".badge.warn {");
    expect(cssSrc).toContain(".link-btn {");
  });
});
