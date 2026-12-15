// Dedicated unit tests for account-slots-controller.js: O(1) numeric signatures,
// in-flight deduplication, S6 force-confirm cleanup redraw, S7 404/chained-add fallback refresh,
// S8 closeEpoch stale-response protection, and zero HTTP polling.
import { describe, expect, it } from "vitest";
import { createAccountSlotsController } from "../ui/account-slots-controller.js";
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

describe("account-slots-controller (ADR-0028)", () => {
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
});
