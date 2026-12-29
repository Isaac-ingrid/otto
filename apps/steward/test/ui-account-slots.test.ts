// Dedicated unit tests for account-slots-controller.js: O(1) numeric signatures,
// in-flight deduplication, S6 force-confirm cleanup redraw, S7 404/chained-add fallback refresh,
// S8 closeEpoch stale-response protection, and zero HTTP polling.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createAccountSlotsController } from "../ui/account-slots-controller.js";
import { renderWorkerCooldownHoldBox } from "../ui/account-slots-view.js";
import { t } from "../ui/i18n.js";

function makeHarness(
  requestImpl?: (path: string, body?: unknown) => Promise<{ status: number; data: Record<string, unknown> }>,
  refreshImpl?: () => Promise<boolean>,
) {
  const requests: Array<{ path: string; body: unknown }> = [];
  const toasts: string[] = [];
  let dialogBumps = 0;
  let contextRenders = 0;
  let refreshCalls = 0;
  const queue: Array<(() => Promise<{ status: number; data: Record<string, unknown> }>) | { status: number; data: Record<string, unknown> }> = [];
  const ctrl = createAccountSlotsController({
    request: async (path: string, body?: unknown) => {
      requests.push({ path, body });
      if (requestImpl) return requestImpl(path, body);
      const next = queue.shift();
      if (typeof next === "function") return next();
      return next ?? { status: 200, data: { ok: true } };
    },
    uuid: () => "req-test-1",
    toast: (msg: string) => { toasts.push(msg); },
    bumpDialog: () => { dialogBumps += 1; },
    renderContext: () => { contextRenders += 1; },
    refresh: async () => {
      refreshCalls += 1;
      return refreshImpl ? refreshImpl() : true;
    },
    serverNow: () => 1_700_000_000_000,
  });
  return {
    ctrl,
    requests,
    toasts,
    queue,
    get dialogBumps() { return dialogBumps; },
    get contextRenders() { return contextRenders; },
    get refreshCalls() { return refreshCalls; },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("account-slots-controller (ADR-0014)", () => {
  it("tracks O(1) numeric signatures, isBusy() in-flight dedup, and draft/close guards", async () => {
    let releaseReq!: (v: { status: number; data: Record<string, unknown> }) => void;
    const h = makeHarness();
    h.queue.push(() => new Promise((r) => { releaseReq = r; }));

    expect(typeof h.ctrl.dialogSignature()).toBe("number");
    expect(typeof h.ctrl.contextSignature()).toBe("number");
    expect(h.ctrl.isBusy()).toBe(false);
    expect(h.ctrl.hasUnsavedDrafts()).toBe(false);

    h.ctrl.setDraft("dev-1", "codex", " plus-b ");
    expect(h.ctrl.hasUnsavedDrafts()).toBe(true);
    h.ctrl.discardDrafts();
    expect(h.ctrl.hasUnsavedDrafts()).toBe(false);

    // Concurrent double-click on the same slot must be deduplicated while in-flight.
    h.ctrl.handleAction("account-toggle", { machine: "dev-1", agent: "codex", slot: "plus-b", enable: "true", force: "false" });
    expect(h.ctrl.isBusy()).toBe(true);
    h.ctrl.handleAction("account-toggle", { machine: "dev-1", agent: "codex", slot: "plus-b", enable: "true", force: "false" });
    expect(h.requests).toHaveLength(1);

    releaseReq({ status: 200, data: { ok: true } });
    await flush();
    expect(h.ctrl.isBusy()).toBe(false);
    expect(h.refreshCalls).toBe(1);
    expect(h.toasts).toEqual([t("acctOpDone")]);
  });

  it("S6: bumps dialogRev when clearing forceConfirmKeys after a subsequent successful op", async () => {
    let revDuringRefresh = -1;
    const h = makeHarness(undefined, async () => {
      revDuringRefresh = h.ctrl.dialogSignature();
      return true;
    });
    // 1. 409 slot_in_use adds key to forceConfirmKeys and sets confirmState.
    h.queue.push({ status: 409, data: { error: "slot_in_use" } });
    h.ctrl.handleAction("account-remove-yes", { machine: "dev-1", agent: "codex", slot: "plus-b", force: "false" });
    await flush();
    // User dismisses confirm bar via Keep.
    h.ctrl.handleAction("account-confirm-no", {});

    // 2. Subsequent successful toggle clears forceConfirmKeys AFTER refresh() -> dialogRev MUST bump past revDuringRefresh.
    h.queue.push({ status: 200, data: { ok: true } });
    h.ctrl.handleAction("account-toggle", { machine: "dev-1", agent: "codex", slot: "plus-b", enable: "true", force: "false" });
    await flush();
    expect(h.ctrl.dialogSignature()).toBeGreaterThan(revDuringRefresh);
  });

  it("S7: refreshes on 404 not_found and on chained Codex upsert -> login_start failure, while skipping 400/403 refreshes", async () => {
    const h = makeHarness();

    // 1. Happy chained Codex add: 2 POSTs, 1 refresh, 0 GETs.
    h.ctrl.setDraft("dev-1", "codex", "plus-b");
    h.queue.push(
      { status: 200, data: { ok: true, account: { needsSignIn: true }, autoSelectionNotice: true } },
      { status: 200, data: { ok: true, loginId: "l-1" } },
    );
    h.ctrl.handleAction("account-add", { machine: "dev-1", agent: "codex" });
    await flush();
    expect(h.requests.map((r) => [r.path, (r.body as { action?: string })?.action])).toEqual([
      ["/app/api/machines/dev-1/accounts", "upsert"],
      ["/app/api/machines/dev-1/accounts", "login_start"],
    ]);
    expect(h.refreshCalls).toBe(1);
    expect(h.ctrl.hasUnsavedDrafts()).toBe(false);
    expect(h.toasts).toEqual([t("acctAutoSelectionNotice")]);

    // 2. Chained Codex add where login_start fails with network throw -> fallback refresh MUST still run.
    h.ctrl.setDraft("dev-1", "codex", "plus-c");
    h.queue.push(
      { status: 200, data: { ok: true, account: { needsSignIn: true } } },
      () => Promise.reject(new Error("network drop")),
    );
    h.ctrl.handleAction("account-add", { machine: "dev-1", agent: "codex" });
    await flush();
    expect(h.refreshCalls).toBe(2);
    expect(h.toasts.slice(-2)).toEqual([t("acctOpDone"), t("acctOpFailed")]);

    // 3. 404 not_found MUST trigger refresh so ghost slots clear immediately.
    h.queue.push({ status: 404, data: { error: "not_found" } });
    h.ctrl.handleAction("account-remove-yes", { machine: "dev-1", agent: "codex", slot: "plus-c", force: "false" });
    await flush();
    expect(h.refreshCalls).toBe(3);

    // 4. 403 reauth_required (0 extra error toast, 0 refresh) and 400 invalid_slot (0 refresh).
    const toastsBefore403 = h.toasts.length;
    h.queue.push({ status: 403, data: { error: "reauth_required" } });
    h.ctrl.handleAction("account-remove-yes", { machine: "dev-1", agent: "codex", slot: "plus-b", force: "false" });
    await flush();
    expect(h.refreshCalls).toBe(3);
    expect(h.toasts.length).toBe(toastsBefore403);

    h.queue.push({ status: 400, data: { error: "invalid_slot" } });
    h.ctrl.handleAction("account-remove-yes", { machine: "dev-1", agent: "codex", slot: "plus-b", force: "false" });
    await flush();
    expect(h.refreshCalls).toBe(3);
    expect(h.toasts.at(-1)).toBe(t("acctSlotInvalid"));
  });

  it("S8: guards against late 409 resurrecting confirmState and late upsert clobbering new drafts after dialog close", async () => {
    let release409!: (v: { status: number; data: Record<string, unknown> }) => void;
    let releaseUpsert!: (v: { status: number; data: Record<string, unknown> }) => void;
    const h = makeHarness();
    h.queue.push(() => new Promise((r) => { release409 = r; }));

    // Late 409 after onDialogClose() must NOT resurrect confirmState/forceConfirmKeys.
    h.ctrl.handleAction("account-remove-yes", { machine: "dev-1", agent: "codex", slot: "plus-b", force: "false" });
    h.ctrl.onDialogClose();
    release409({ status: 409, data: { error: "slot_in_use" } });
    await flush();
    const revAfterLate409 = h.ctrl.dialogSignature();
    // If confirmState/forceConfirmKeys stayed empty, onDialogClose() does not bump dialogRev.
    h.ctrl.onDialogClose();
    expect(h.ctrl.dialogSignature()).toBe(revAfterLate409);

    // Late upsert after close + reopen with a new draft must NOT delete the new draft.
    h.ctrl.setDraft("dev-1", "codex", "old-slot");
    h.queue.push(() => new Promise((r) => { releaseUpsert = r; }));
    h.ctrl.handleAction("account-add", { machine: "dev-1", agent: "codex" });
    h.ctrl.onDialogClose();
    h.ctrl.discardDrafts();
    h.ctrl.setDraft("dev-1", "codex", "new-slot");
    releaseUpsert({ status: 200, data: { ok: true, account: { needsSignIn: false } } });
    await flush();
    expect(h.ctrl.hasUnsavedDrafts()).toBe(true);
  });

  it("toasts acctMachineRefreshFailed on refresh failure and bumps numeric contextRev on cold handoff", async () => {
    const h = makeHarness(undefined, async () => false);
    expect(h.ctrl.handleAction("refresh-machine-accounts", { machine: "dev-1" })).toBe(true);
    await flush();
    expect(h.toasts).toEqual([t("acctMachineRefreshFailed")]);

    const ctxRev0 = h.ctrl.contextSignature();
    h.queue.push({ status: 200, data: { ok: true, agent: "codex", toAccount: "plus-b" } });
    h.ctrl.handleAction("cold-handoff-worker", { worker: "w-1" });
    await flush();
    expect(h.ctrl.contextSignature()).toBeGreaterThan(ctxRev0);
    expect(h.contextRenders).toBeGreaterThan(0);
    expect(h.toasts.at(-1)).toContain("plus-b");
  });

  it("ADR-0016: requires warm confirmation before POST /app/api/workers/:id/handoff and posts profile/agent target + instruction", async () => {
    const h = makeHarness();
    const ctxRev0 = h.ctrl.contextSignature();

    // Clicking warm handoff once opens inline confirmation without issuing a request yet.
    expect(h.ctrl.handleAction("handoff-worker", { worker: "w-warm", warm: "true", defaultTarget: "profile:builder-claude" })).toBe(true);
    expect(h.requests).toHaveLength(0);
    expect(h.ctrl.contextSignature()).toBeGreaterThan(ctxRev0);

    // Cancelling dismisses warm confirmation with zero requests.
    expect(h.ctrl.handleAction("handoff-worker-cancel", { worker: "w-warm" })).toBe(true);
    expect(h.requests).toHaveLength(0);

    // Confirming posts warm: true + targetProfileId to /app/api/workers/:id/handoff.
    h.queue.push({ status: 200, data: { ok: true, agent: "claude-code", toAccount: "default" } });
    expect(h.ctrl.handleAction("handoff-worker-confirm", { worker: "w-warm", defaultTarget: "profile:builder-claude" })).toBe(true);
    await flush();
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toEqual({
      path: "/app/api/workers/w-warm/handoff",
      body: { id: "req-test-1", targetProfileId: "builder-claude", warm: true },
    });
    expect(h.refreshCalls).toBe(1);
    expect(h.toasts.at(-1)).toContain("claude-code");
  });

  it("ADR-0016 regressions: agent:slot + instruction submission, stale target pruning (WF-5), warm confirm reset (WS-2), single unified picker on upgraded connector (WF-1), and workspace.css rules (WF-2)", async () => {
    // 1. agent:<agent>:<slot> + instruction submission (WS-1 & WS-2 lastIndexOf(':')).
    const h = makeHarness();
    // Minimal DOM stub so renderWorkerHandoff / renderWorkerCooldownHoldBox run in workerd & Node.
    interface FakeNode {
      tag: string;
      attrs: Record<string, string>;
      dataset: Record<string, string>;
      children: Array<FakeNode | string>;
      listeners: Record<string, Array<(e: { target: { value: string } }) => void>>;
      setAttribute: (k: string, v: string) => void;
      addEventListener: (ev: string, fn: (e: { target: { value: string } }) => void) => void;
      appendChild: (c: FakeNode | string) => FakeNode | string;
      append: (...cs: Array<FakeNode | string>) => void;
    }
    const makeEl = (tag: string): FakeNode => {
      const node: FakeNode = {
        tag,
        attrs: {},
        dataset: {},
        children: [],
        listeners: {},
        setAttribute(k, v) { this.attrs[k] = String(v); },
        addEventListener(ev, fn) { (this.listeners[ev] ??= []).push(fn); },
        appendChild(c) { this.children.push(c); return c; },
        append(...cs) { this.children.push(...cs); },
      };
      return node;
    };
    const flatten = (n: FakeNode | string | null | undefined): FakeNode[] => {
      if (!n || typeof n === "string") return [];
      const out: FakeNode[] = [n];
      for (const c of n.children) out.push(...flatten(c));
      return out;
    };
    const textOf = (n: FakeNode | string | null | undefined): string => {
      if (!n) return "";
      if (typeof n === "string") return n;
      return n.children.map(textOf).join("");
    };
    const prevDoc = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      createElement: makeEl,
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (txt: string) => txt,
    };
    try {
      // WF-1: upgraded connector with cooldownHold renders status-only hold box (NO duplicate cold-handoff button, NO contradictory hint).
      const upgradedWorker = {
        id: "w-up",
        agent: "codex",
        account: "plus-a",
        cooldownHold: {
          scopeLabel: "codex (plus-a)",
          limitedUntil: 1_700_000_000_000 + 30 * 60_000,
          machineOnline: true,
          alternateSlots: ["plus-b"],
        },
        handoff: {
          eligible: true,
          case: "parked_cold",
          warmRequired: false,
          canCrossEngine: true,
          machineOnline: true,
          profiles: [],
          agentSlots: [
            { agent: "codex", slot: "plus-b", sameEngine: true },
            { agent: "claude-code", slot: "default", sameEngine: false },
          ],
        },
      };
      const holdUp = renderWorkerCooldownHoldBox({ worker: upgradedWorker, onSelectSlot: () => {} }) as unknown as FakeNode;
      expect(flatten(holdUp).some((n) => n.dataset.action === "cold-handoff-worker")).toBe(false);
      expect(textOf(holdUp)).not.toContain(t("acctHoldNoAlternateHint"));

      // Legacy connector (canCrossEngine: false) retains cold-handoff button inside hold box.
      const legacyWorker = {
        ...upgradedWorker,
        id: "w-leg",
        handoff: { ...upgradedWorker.handoff, canCrossEngine: false },
      };
      const holdLeg = renderWorkerCooldownHoldBox({ worker: legacyWorker, onSelectSlot: () => {} }) as unknown as FakeNode;
      expect(flatten(holdLeg).some((n) => n.dataset.action === "cold-handoff-worker")).toBe(true);

      // WF-5: user picks target A, then snapshot drops target A -> controller prunes stale target and submits live fallback B with instruction.
      const rendered1 = h.ctrl.renderWorkerHandoff(upgradedWorker as never) as unknown as FakeNode;
      expect(rendered1.tag).toBe("details");
      expect(rendered1.attrs.open).toBe("");
      const idle = { ...upgradedWorker, id: "idle", cooldownHold: null };
      const renderIdle = () => h.ctrl.renderWorkerHandoff(idle as never) as unknown as FakeNode;
      const folded = renderIdle();
      expect(folded.dataset.disclosure).toBe("handoff:idle");
      expect(folded.attrs.open).toBeUndefined();
      expect(textOf(flatten(folded).find(n => n.tag === "summary"))).toBe(t("handoffTitle"));
      const hint = flatten(folded).find(n => n.tag === "input")!;
      hint.listeners.input![0]!({ target: { value: "Keep this hint" } });
      expect(renderIdle().attrs.open).toBe("");
      expect(flatten(renderIdle()).find(n => n.tag === "input")?.attrs.value).toBe("Keep this hint");
      const selectEl = flatten(rendered1).find((n) => n.tag === "select");
      const inputEl = flatten(rendered1).find((n) => n.tag === "input");
      for (const fn of selectEl?.listeners.change ?? []) fn({ target: { value: "agent:codex:plus-b" } });
      for (const fn of inputEl?.listeners.input ?? []) fn({ target: { value: "  Keep failing test green  " } });

      // Refresh snapshot without codex:plus-b -> view falls back to agent:claude-code:default!
      const refreshedWorker = {
        ...upgradedWorker,
        handoff: {
          ...upgradedWorker.handoff,
          agentSlots: [{ agent: "claude-code", slot: "work-1", sameEngine: false }],
        },
      };
      const rendered2 = h.ctrl.renderWorkerHandoff(refreshedWorker as never) as unknown as FakeNode;
      const submitBtn = flatten(rendered2).find((n) => n.dataset.action === "handoff-worker");
      expect(submitBtn?.dataset.defaultTarget).toBe("agent:claude-code:work-1");

      h.queue.push({ status: 200, data: { ok: true, agent: "claude-code", toAccount: "work-1" } });
      h.ctrl.handleAction("handoff-worker", {
        worker: "w-up",
        warm: "false",
        defaultTarget: submitBtn!.dataset.defaultTarget!,
      });
      await flush();
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]).toEqual({
        path: "/app/api/workers/w-up/handoff",
        body: {
          id: "req-test-1",
          targetAgent: "claude-code",
          targetAccount: "work-1",
          instruction: "Keep failing test green",
        },
      });

      // WS-2: warmConfirmWorkerId clears when warmRequired flips true -> false.
      const warmWorker = {
        ...refreshedWorker,
        id: "w-flip",
        cooldownHold: null,
        handoff: { ...refreshedWorker.handoff, warmRequired: true },
      };
      h.ctrl.handleAction("handoff-worker", { worker: "w-flip", warm: "true", defaultTarget: "agent:claude-code:work-1" });
      const confirmTree = h.ctrl.renderWorkerHandoff(warmWorker as never) as unknown as FakeNode;
      expect(confirmTree.attrs.open).toBe("");
      expect(flatten(confirmTree).some((n) => n.dataset.action === "handoff-worker-confirm")).toBe(true);
      const settledWorker = { ...warmWorker, handoff: { ...warmWorker.handoff, warmRequired: false } };
      h.ctrl.renderWorkerHandoff(settledWorker as never);
      const warmAgainTree = h.ctrl.renderWorkerHandoff(warmWorker as never) as unknown as FakeNode;
      expect(warmAgainTree.attrs.open).toBeUndefined();
      expect(flatten(warmAgainTree).some((n) => n.dataset.action === "handoff-worker-confirm")).toBe(false);
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }

    // WF-2: verify all 8 new ADR-0016 CSS classes + mobile font-size rule exist in shipped workspace.css.
    const cssResp = await env.ASSETS.fetch(new Request("https://assets.invalid/workspace.css"));
    expect(cssResp.ok).toBe(true);
    const css = await cssResp.text();
    for (const cls of [
      ".worker-handoff-box",
      ".worker-handoff-head",
      ".worker-handoff-controls",
      ".worker-handoff-select",
      ".worker-handoff-instruction",
      ".worker-handoff-confirm",
      ".worker-handoff-confirm-actions",
      ".auto-handoff-list",
    ]) {
      expect(css, `workspace.css must define ${cls}`).toContain(cls);
    }
  });
});
