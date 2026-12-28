// ADR-0014 Stage 3 & 4 UI controller: drives account slot state directly from WebSocket-pushed
// workspace snapshots (`machine.accountGroups` + `machine.accountLogins`) with zero HTTP polling,
// O(1) integer redraw signatures, online-only owner mutations (including `slot_in_use` force-confirm
// escalation for both remove & disable), and inline worker cold-handoff orchestration.
import { t } from './i18n.js';
import {
  accountOpErrorKey,
  buildHandoffTargetOptions,
  normalizeNewSlotName,
  renderMachineAccountSlotsSection,
  renderWorkerCooldownHoldBox,
  renderWorkerHandoffBox,
} from './account-slots-view.js';

export function createAccountSlotsController(deps) {
  const { request, uuid, toast, bumpDialog, renderContext, refresh, serverNow } = deps;

  const refreshing = new Set();
  const opBusy = new Set();
  const slotDrafts = new Map();
  const forceConfirmKeys = new Set();
  const coldHandoffBusy = new Set();
  const coldHandoffTargetByWorker = new Map();
  const handoffBusy = new Set();
  const handoffTargetByWorker = new Map();
  const handoffInstructionByWorker = new Map();
  let warmConfirmWorkerId = null;
  let confirmState = null; // { key, mode: 'disable' | 'remove' } | null
  let closeEpoch = 0;
  let dialogRev = 0;
  let contextRev = 0;

  const touchDialog = () => { dialogRev += 1; bumpDialog(); };
  const touchContext = () => { contextRev += 1; renderContext(); };

  async function refreshMachineAccounts(deviceId) {
    if (!deviceId || refreshing.has(deviceId)) return;
    refreshing.add(deviceId);
    touchDialog();
    try {
      if ((await refresh()) === false) toast(t('acctMachineRefreshFailed'));
    } catch {
      toast(t('acctMachineRefreshFailed'));
    } finally {
      refreshing.delete(deviceId);
      touchDialog();
    }
  }

  async function runAccountOp(deviceId, busyKey, op, { refreshAfter = true } = {}) {
    if (!deviceId || opBusy.has(busyKey)) return { ok: false, error: null, refreshed: false };
    opBusy.add(busyKey);
    touchDialog();
    let shouldRefresh = false;
    try {
      const { status, data } = await request(`/app/api/machines/${encodeURIComponent(deviceId)}/accounts`, { id: uuid(), ...op });
      if (status === 403 && data?.error === 'reauth_required') {
        globalThis.location?.assign?.(`/?reauth=1&next=${encodeURIComponent(globalThis.location.pathname ?? '/app')}`);
        return { ok: false, error: 'reauth_required', refreshed: false };
      }
      if (status === 200 && data?.ok) {
        shouldRefresh = refreshAfter;
        return { ok: true, data, refreshed: shouldRefresh };
      }
      const errCode = typeof data?.error === 'string' ? data.error : null;
      if (status !== 401) toast(t(accountOpErrorKey(errCode)));
      shouldRefresh = refreshAfter && (status === 404 || status >= 409);
      return { ok: false, error: errCode, refreshed: shouldRefresh };
    } catch {
      toast(t('acctOpFailed'));
      return { ok: false, error: 'io_failed', refreshed: false };
    } finally {
      opBusy.delete(busyKey);
      touchDialog();
      if (shouldRefresh) await refresh();
    }
  }

  async function runForceableOp(mode, deviceId, agent, slot, op, canEscalate) {
    const key = `${deviceId}:${agent}:${slot}`;
    const epoch = closeEpoch;
    confirmState = null;
    const res = await runAccountOp(deviceId, `op:${key}`, op);
    if (res.ok) {
      if (forceConfirmKeys.delete(key)) touchDialog();
      toast(t('acctOpDone'));
      return;
    }
    if (canEscalate && res.error === 'slot_in_use' && epoch === closeEpoch) {
      forceConfirmKeys.add(key);
      confirmState = { key, mode };
      touchDialog();
    }
  }

  async function addAccountSlot(deviceId, agent) {
    const draftKey = `${deviceId}:${agent}`;
    const rawDraft = slotDrafts.get(draftKey);
    const slot = normalizeNewSlotName(rawDraft);
    if (!slot) {
      toast(t('acctSlotInvalid'));
      return;
    }
    const epoch = closeEpoch;
    const res = await runAccountOp(deviceId, `add:${deviceId}:${agent}`, { action: 'upsert', agent, slot }, { refreshAfter: false });
    if (!res.ok) return;
    if (epoch === closeEpoch && slotDrafts.get(draftKey) === rawDraft) {
      slotDrafts.delete(draftKey);
      touchDialog();
    }
    toast(t(res.data.autoSelectionNotice ? 'acctAutoSelectionNotice' : 'acctOpDone'));
    if (agent === 'codex' && res.data.account?.needsSignIn) {
      const loginRes = await runAccountOp(deviceId, `op:${deviceId}:${agent}:${slot}`, { action: 'login_start', agent, slot });
      if (!loginRes.ok && loginRes.error !== 'reauth_required' && !loginRes.refreshed) {
        await refresh();
      }
    } else {
      await refresh();
    }
  }

  async function copyAccountText(text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast(t('pairingCopied'));
    } catch {
      // Clipboard can be blocked; the text stays visible and selectable.
    }
  }

  async function handoffWorkerInline(workerId, defaultTarget, warm) {
    if (!workerId || handoffBusy.has(workerId) || coldHandoffBusy.has(workerId)) return;
    // WF-5: prefer `defaultTarget` (which carries the view's validated `effectiveTarget`) over
    // potentially stale cached selection so UI display and submitted target never diverge.
    const rawTarget = defaultTarget || handoffTargetByWorker.get(workerId) || '';
    const payload = { id: uuid() };
    if (rawTarget.startsWith('profile:')) {
      payload.targetProfileId = rawTarget.slice('profile:'.length);
    } else if (rawTarget.startsWith('agent:')) {
      const rest = rawTarget.slice('agent:'.length);
      const sep = rest.lastIndexOf(':');
      if (sep > 0) {
        payload.targetAgent = rest.slice(0, sep);
        const slot = rest.slice(sep + 1);
        if (slot && slot !== 'auto') payload.targetAccount = slot;
      } else if (rest) {
        payload.targetAgent = rest;
      }
    }
    const rawInstr = (handoffInstructionByWorker.get(workerId) ?? '').trim();
    if (rawInstr) payload.instruction = rawInstr.slice(0, 500);
    if (warm) payload.warm = true;

    handoffBusy.add(workerId);
    if (warmConfirmWorkerId === workerId) warmConfirmWorkerId = null;
    touchContext();
    try {
      const { status, data } = await request(`/app/api/workers/${encodeURIComponent(workerId)}/handoff`, payload);
      if (status === 200 && data?.ok) {
        handoffTargetByWorker.delete(workerId);
        handoffInstructionByWorker.delete(workerId);
        const toAgent = data.agent ?? '';
        const toSlot = data.toAccount || 'default';
        toast(t('handoffSuccessToast', { agent: toAgent, slot: toSlot }));
        await refresh();
        return;
      }
      if (status !== 401) {
        toast(typeof data?.message === 'string' && data.message ? data.message : t('handoffFailedToast'));
        await refresh();
      }
    } catch {
      toast(t('handoffFailedToast'));
    } finally {
      handoffBusy.delete(workerId);
      touchContext();
    }
  }

  async function coldHandoffWorkerInline(workerId) {
    if (!workerId || coldHandoffBusy.has(workerId) || handoffBusy.has(workerId)) return;
    const targetAccount = coldHandoffTargetByWorker.get(workerId) || 'auto';
    coldHandoffBusy.add(workerId);
    touchContext();
    try {
      const payload = { id: uuid(), ...(targetAccount && targetAccount !== 'auto' ? { targetAccount } : {}) };
      const { status, data } = await request(`/app/api/workers/${encodeURIComponent(workerId)}/cold-handoff`, payload);
      if (status === 200 && data?.ok) {
        coldHandoffTargetByWorker.delete(workerId);
        const slot = data.toAccount || 'default';
        toast(t('acctColdHandoffSuccessToast', { agent: data.agent ?? '', slot }));
        await refresh();
        return;
      }
      if (status !== 401) {
        toast(typeof data?.message === 'string' && data.message ? data.message : t('acctColdHandoffFailedToast'));
        await refresh();
      }
    } catch {
      toast(t('acctColdHandoffFailedToast'));
    } finally {
      coldHandoffBusy.delete(workerId);
      touchContext();
    }
  }

  function handleAction(action, dataset) {
    const { machine, agent, slot } = dataset;
    switch (action) {
      case 'refresh-machine-accounts': void refreshMachineAccounts(machine); return true;
      case 'cold-handoff-worker': void coldHandoffWorkerInline(dataset.worker); return true;
      case 'handoff-worker': {
        const wid = dataset.worker;
        const warm = dataset.warm === 'true';
        if (warm && warmConfirmWorkerId !== wid) {
          warmConfirmWorkerId = wid;
          touchContext();
          return true;
        }
        void handoffWorkerInline(wid, dataset.defaultTarget, warm);
        return true;
      }
      case 'handoff-worker-confirm':
        void handoffWorkerInline(dataset.worker, dataset.defaultTarget, true);
        return true;
      case 'handoff-worker-cancel':
        if (warmConfirmWorkerId === dataset.worker) {
          warmConfirmWorkerId = null;
          touchContext();
        }
        return true;
      case 'account-add': void addAccountSlot(machine, agent); return true;
      case 'account-login':
        if (agent === 'codex') void runAccountOp(machine, `op:${machine}:${agent}:${slot}`, { action: 'login_start', agent, slot });
        return true;
      case 'account-login-cancel':
        void runAccountOp(machine, `op:${machine}:${agent}:${slot}`, { action: 'login_cancel', agent, slot, ...(dataset.login ? { loginId: dataset.login } : {}) });
        return true;
      case 'account-toggle': {
        const enable = dataset.enable === 'true';
        void runForceableOp('disable', machine, agent, slot, { action: 'upsert', agent, slot, enabled: enable }, !enable);
        return true;
      }
      case 'account-disable-ask':
      case 'account-remove-ask':
        confirmState = { key: `${machine}:${agent}:${slot}`, mode: action === 'account-disable-ask' ? 'disable' : 'remove' };
        touchDialog();
        return true;
      case 'account-disable-yes':
        void runForceableOp('disable', machine, agent, slot, { action: 'upsert', agent, slot, enabled: false, force: true }, false);
        return true;
      case 'account-remove-yes':
        void runForceableOp('remove', machine, agent, slot, { action: 'remove', agent, slot, ...(dataset.force === 'true' ? { force: true } : {}) }, true);
        return true;
      case 'account-confirm-no':
      case 'account-disable-no':
      case 'account-remove-no':
        if (confirmState) { confirmState = null; touchDialog(); }
        return true;
      case 'account-copy': void copyAccountText(dataset.text); return true;
      default: return false;
    }
  }

  const setDraft = (deviceId, agent, value) => { slotDrafts.set(`${deviceId}:${agent}`, value); };

  return {
    handleAction,
    setDraft,
    isBusy() { return opBusy.size > 0; },
    hasUnsavedDrafts() {
      for (const value of slotDrafts.values()) if (value.trim().length > 0) return true;
      return false;
    },
    discardDrafts() {
      if (slotDrafts.size === 0) return;
      slotDrafts.clear();
      dialogRev += 1;
    },
    onDialogClose() {
      closeEpoch += 1;
      if (confirmState !== null || forceConfirmKeys.size > 0) {
        confirmState = null;
        forceConfirmKeys.clear();
        dialogRev += 1;
      }
    },
    dialogSignature() { return dialogRev; },
    contextSignature() { return contextRev; },
    renderMachineSection(machine) {
      return renderMachineAccountSlotsSection({
        machine,
        loading: refreshing.has(machine.id),
        nowMs: serverNow(),
        drafts: slotDrafts,
        busyKeys: opBusy,
        confirmState,
        forceConfirmKeys,
        onDraftChange: setDraft,
      });
    },
    renderCooldownHold(worker) {
      if (!worker?.cooldownHold) {
        if (worker?.id) coldHandoffTargetByWorker.delete(worker.id);
        return null;
      }
      return renderWorkerCooldownHoldBox({
        worker,
        selectedSlot: coldHandoffTargetByWorker.get(worker.id) ?? 'auto',
        busy: coldHandoffBusy.has(worker.id) || handoffBusy.has(worker.id),
        nowMs: serverNow(),
        onSelectSlot: (slot) => {
          coldHandoffTargetByWorker.set(worker.id, slot);
          touchContext();
        },
      });
    },
    renderWorkerHandoff(worker) {
      if (!worker?.handoff?.eligible) {
        if (worker?.id) {
          handoffTargetByWorker.delete(worker.id);
          handoffInstructionByWorker.delete(worker.id);
          if (warmConfirmWorkerId === worker.id) warmConfirmWorkerId = null;
        }
        return null;
      }
      // WS-2: clear stale warm confirmation if the worker settled to a non-warm state.
      if (!worker.handoff.warmRequired && warmConfirmWorkerId === worker.id) {
        warmConfirmWorkerId = null;
      }
      // WF-5: drop stale cached target selection if it disappeared from current snapshot options.
      const options = buildHandoffTargetOptions(worker.handoff);
      const cachedTarget = handoffTargetByWorker.get(worker.id) ?? null;
      const validSelected = cachedTarget && options.some((o) => o.value === cachedTarget) ? cachedTarget : null;
      if (cachedTarget && !validSelected) {
        handoffTargetByWorker.delete(worker.id);
      }
      return renderWorkerHandoffBox({
        worker,
        selectedTarget: validSelected,
        instruction: handoffInstructionByWorker.get(worker.id) ?? '',
        warmConfirming: warmConfirmWorkerId === worker.id,
        busy: handoffBusy.has(worker.id) || coldHandoffBusy.has(worker.id),
        onSelectTarget: (target) => {
          handoffTargetByWorker.set(worker.id, target);
          touchContext();
        },
        onInstructionChange: (text) => {
          handoffInstructionByWorker.set(worker.id, text);
        },
      });
    },
  };
}
