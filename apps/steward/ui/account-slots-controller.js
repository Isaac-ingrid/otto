// ADR-0028 Stage 3 & 4 UI controller: owns per-machine account slot state, pending device-code
// polling (with queued post-mutation refresh and clean teardown on dialog close), online-only
// owner mutations (including `slot_in_use` force-confirm escalation for both remove & disable),
// and inline worker cold-handoff orchestration. Extracted from workspace.js.
import { t } from './i18n.js';
import {
  accountOpErrorKey,
  normalizeNewSlotName,
  renderMachineAccountSlotsSection,
  renderWorkerCooldownHoldBox,
} from './account-slots-view.js';

export function createAccountSlotsController(deps) {
  const {
    request,
    uuid,
    toast,
    bumpDialog,
    renderContext,
    refresh,
    serverNow,
    isMachinesDialogOpen,
  } = deps;

  const byDevice = new Map();
  const loading = new Set();
  const reloadPending = new Set();
  const pollers = new Map();
  const opBusy = new Set();
  const slotDrafts = new Map();
  const forceConfirmKeys = new Set();
  const coldHandoffBusy = new Set();
  const coldHandoffTargetByWorker = new Map();
  let confirmRemoveKey = null;
  let confirmDisableKey = null;

  function clearPoller(deviceId) {
    const existing = pollers.get(deviceId);
    if (existing) clearTimeout(existing);
    pollers.delete(deviceId);
  }

  function clearAllPollers() {
    for (const timer of pollers.values()) clearTimeout(timer);
    pollers.clear();
  }

  function scheduleLoginPoll(deviceId, data) {
    clearPoller(deviceId);
    const pending = Array.isArray(data?.logins) && data.logins.some((entry) => entry.status === 'pending');
    if (!pending || !isMachinesDialogOpen()) return;
    pollers.set(deviceId, setTimeout(() => {
      pollers.delete(deviceId);
      if (isMachinesDialogOpen()) void loadMachineAccounts(deviceId, { silent: true });
    }, 3000));
  }

  async function loadMachineAccounts(deviceId, { silent = false } = {}) {
    if (!deviceId) return;
    if (loading.has(deviceId)) {
      reloadPending.add(deviceId);
      return;
    }
    loading.add(deviceId);
    bumpDialog();
    try {
      const { status, data } = await request(`/app/api/machines/${encodeURIComponent(deviceId)}/accounts`);
      if (status === 200 && data) {
        byDevice.set(deviceId, data);
        scheduleLoginPoll(deviceId, data);
      } else if (!silent && status !== 401) {
        toast(t('acctMachineRefreshFailed'));
      }
    } catch {
      if (!silent) toast(t('acctMachineRefreshFailed'));
    } finally {
      loading.delete(deviceId);
      bumpDialog();
      if (reloadPending.delete(deviceId) && isMachinesDialogOpen()) {
        await loadMachineAccounts(deviceId, { silent: true });
      }
    }
  }

  async function runAccountOp(deviceId, busyKey, op) {
    if (!deviceId || opBusy.has(busyKey)) return { ok: false, error: null };
    opBusy.add(busyKey);
    bumpDialog();
    try {
      const { status, data } = await request(`/app/api/machines/${encodeURIComponent(deviceId)}/accounts`, { id: uuid(), ...op });
      if (status === 403 && data?.error === 'reauth_required') {
        location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
        return { ok: false, error: 'reauth_required' };
      }
      if (status === 200 && data?.ok) return { ok: true, data };
      const errCode = typeof data?.error === 'string' ? data.error : null;
      if (status !== 401) toast(t(accountOpErrorKey(errCode)));
      return { ok: false, error: errCode };
    } catch {
      toast(t('acctOpFailed'));
      return { ok: false, error: 'io_failed' };
    } finally {
      opBusy.delete(busyKey);
      await loadMachineAccounts(deviceId, { silent: true });
    }
  }

  async function addAccountSlot(deviceId, agent) {
    const draftKey = `${deviceId}:${agent}`;
    const slot = normalizeNewSlotName(slotDrafts.get(draftKey));
    if (!slot) {
      toast(t('acctSlotInvalid'));
      return;
    }
    const res = await runAccountOp(deviceId, `add:${deviceId}:${agent}`, { action: 'upsert', agent, slot });
    if (!res.ok) return;
    slotDrafts.delete(draftKey);
    toast(t(res.data.autoSelectionNotice ? 'acctAutoSelectionNotice' : 'acctOpDone'));
    if (agent === 'codex' && res.data.account?.needsSignIn) await startAccountLogin(deviceId, agent, slot);
  }

  async function startAccountLogin(deviceId, agent, slot) {
    if (agent !== 'codex') return;
    await runAccountOp(deviceId, `op:${deviceId}:${agent}:${slot}`, { action: 'login_start', agent, slot });
  }

  async function cancelAccountLogin(deviceId, agent, slot, loginId) {
    await runAccountOp(deviceId, `op:${deviceId}:${agent}:${slot}`, {
      action: 'login_cancel', agent, slot, ...(loginId ? { loginId } : {}),
    });
  }

  async function toggleAccountSlot(deviceId, agent, slot, enable, force = false) {
    const key = `${deviceId}:${agent}:${slot}`;
    confirmDisableKey = null;
    const res = await runAccountOp(deviceId, `op:${key}`, {
      action: 'upsert',
      agent,
      slot,
      enabled: enable,
      ...(force ? { force: true } : {}),
    });
    if (res.ok) {
      forceConfirmKeys.delete(key);
      toast(t('acctOpDone'));
      return;
    }
    if (!enable && res.error === 'slot_in_use') {
      forceConfirmKeys.add(key);
      confirmDisableKey = key;
      bumpDialog();
    }
  }

  async function removeAccountSlot(deviceId, agent, slot, force = false) {
    const key = `${deviceId}:${agent}:${slot}`;
    confirmRemoveKey = null;
    const res = await runAccountOp(deviceId, `op:${key}`, {
      action: 'remove',
      agent,
      slot,
      ...(force ? { force: true } : {}),
    });
    if (res.ok) {
      forceConfirmKeys.delete(key);
      toast(t('acctOpDone'));
      return;
    }
    if (res.error === 'slot_in_use') {
      forceConfirmKeys.add(key);
      confirmRemoveKey = key;
      bumpDialog();
    }
  }

  async function copyAccountText(text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast(t('acctCopied'));
    } catch {
      // Clipboard can be blocked; the text stays visible and selectable.
    }
  }

  async function coldHandoffWorkerInline(workerId) {
    if (!workerId || coldHandoffBusy.has(workerId)) return;
    const targetAccount = coldHandoffTargetByWorker.get(workerId) || 'auto';
    coldHandoffBusy.add(workerId);
    renderContext();
    try {
      const payload = {
        id: uuid(),
        ...(targetAccount && targetAccount !== 'auto' ? { targetAccount } : {}),
      };
      const { status, data } = await request(`/app/api/workers/${encodeURIComponent(workerId)}/cold-handoff`, payload);
      if (status === 200 && data?.ok) {
        coldHandoffTargetByWorker.delete(workerId);
        toast(t('acctColdHandoffSuccessToast', {
          agent: data.agent ?? '',
          slot: data.toAccount ?? 'default',
        }));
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
      renderContext();
    }
  }

  return {
    loadMachineAccounts,
    addAccountSlot,
    startAccountLogin,
    cancelAccountLogin,
    toggleAccountSlot,
    removeAccountSlot,
    copyAccountText,
    coldHandoffWorkerInline,
    askRemove(deviceId, agent, slot) {
      confirmDisableKey = null;
      confirmRemoveKey = `${deviceId}:${agent}:${slot}`;
      bumpDialog();
    },
    cancelRemove() {
      confirmRemoveKey = null;
      bumpDialog();
    },
    askDisable(deviceId, agent, slot) {
      confirmRemoveKey = null;
      confirmDisableKey = `${deviceId}:${agent}:${slot}`;
      bumpDialog();
    },
    cancelDisable() {
      confirmDisableKey = null;
      bumpDialog();
    },
    onDialogClose() {
      clearAllPollers();
      reloadPending.clear();
      confirmRemoveKey = null;
      confirmDisableKey = null;
      forceConfirmKeys.clear();
    },
    dialogSignature() {
      return [
        [...byDevice.entries()],
        [...loading],
        [...opBusy],
        confirmRemoveKey,
        confirmDisableKey,
        [...forceConfirmKeys],
      ];
    },
    contextSignature() {
      return [[...coldHandoffBusy], [...coldHandoffTargetByWorker.entries()]];
    },
    renderMachineSection(machine) {
      return renderMachineAccountSlotsSection({
        machine,
        detail: byDevice.get(machine.id) ?? null,
        loading: loading.has(machine.id),
        nowMs: serverNow(),
        drafts: slotDrafts,
        busyKeys: opBusy,
        confirmRemoveKey,
        confirmDisableKey,
        forceConfirmKeys,
        onDraftChange: (deviceId, agent, value) => { slotDrafts.set(`${deviceId}:${agent}`, value); },
      });
    },
    renderCooldownHold(worker) {
      return renderWorkerCooldownHoldBox({
        worker,
        selectedSlot: coldHandoffTargetByWorker.get(worker.id) ?? 'auto',
        busy: coldHandoffBusy.has(worker.id),
        nowMs: serverNow(),
        onSelectSlot: (slot) => {
          coldHandoffTargetByWorker.set(worker.id, slot);
          renderContext();
        },
      });
    },
  };
}
