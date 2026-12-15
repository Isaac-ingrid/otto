// Local Agent Account Slots & Quota Cooldown Hold UI helpers (ADR-0028 Stage 3 read-only views +
// Stage 4 owner actions: add slot, Codex device-code sign-in, enable/disable, remove).
// Built strictly with h() and icon() from dom.js — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { t } from './i18n.js';

export const SLOT_STATUS_I18N_KEYS = {
  ready: 'acctStatus_ready',
  cooling: 'acctStatus_cooling',
  needsSignIn: 'acctStatus_needsSignIn',
  unauthenticated: 'acctStatus_unauthenticated',
  disabled: 'acctStatus_disabled',
  unknown: 'acctStatus_unknown',
};

export const ACCOUNT_SLOTS_I18N_KEYS = [
  ...Object.values(SLOT_STATUS_I18N_KEYS),
  'acctStatus_cooling_min',
  'acctMachineSectionTitle',
  'acctMachineRefreshBtn',
  'acctMachineRefreshingBtn',
  'acctMachineRefreshFailed',
  'acctSlotActiveCount',
  'acctSlotParkedCount',
  'acctHoldTitle',
  'acctHoldRemaining',
  'acctHoldPaused',
  'acctHoldNoAlternateHint',
  'acctHoldOfflineHint',
  'acctHandoffTargetLabel',
  'acctHandoffAutoOption',
  'acctColdHandoffBtn',
  'acctColdHandoffBusyBtn',
  'acctColdHandoffSuccessToast',
  'acctColdHandoffFailedToast',
  'outcome_error:rate_limited',
  'outcome_superseded:account_handoff',
  'outcome_account_missing',
  'acctAddSlotLabel',
  'acctAddSlotPlaceholder',
  'acctAddSlotHelp',
  'acctAddCodexBtn',
  'acctAddClaudeBtn',
  'acctAddingBtn',
  'acctSlotInvalid',
  'acctSignInBtn',
  'acctReSignInBtn',
  'acctEnableBtn',
  'acctDisableBtn',
  'acctRemoveBtn',
  'acctRemoveConfirm',
  'acctRemoveConfirmForce',
  'acctRemoveYes',
  'acctRemoveNo',
  'acctDisableConfirmForce',
  'acctDisableYes',
  'acctClaudeLocalHint',
  'acctCopyCommandBtn',
  'acctCopied',
  'acctLoginTitle',
  'acctLoginPrereq',
  'acctLoginOpenLink',
  'acctLoginCodeLabel',
  'acctLoginCopyCode',
  'acctLoginExpires',
  'acctLoginCancel',
  'acctLoginStatus_completed',
  'acctLoginStatus_failed',
  'acctLoginStatus_cancelled',
  'acctLoginStatus_timed_out',
  'acctOpFailed',
  'acctOpOffline',
  'acctOpUnsupported',
  'acctOpSlotInUse',
  'acctOpDuplicate',
  'acctOpLoginActive',
  'acctOpDone',
  'acctAutoSelectionNotice',
];

export const ACCOUNT_SLOT_INPUT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const ALLOWED_DEVICE_AUTH_HOSTS = new Set(['auth.openai.com', 'chatgpt.com']);

/** Defense-in-depth browser check mirroring protocol `isAllowedDeviceAuthUrl`. */
export function isAllowedDeviceAuthUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && ALLOWED_DEVICE_AUTH_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/** Validates a named slot typed by the owner (`default` / `auto` are reserved). */
export function normalizeNewSlotName(raw) {
  const slot = String(raw ?? '').trim().toLowerCase();
  if (!ACCOUNT_SLOT_INPUT_RE.test(slot) || slot === 'default' || slot === 'auto') return null;
  return slot;
}

/** Maps a failed account operation (`error` from the API) to a toast key. */
export function accountOpErrorKey(code) {
  return {
    machine_offline: 'acctOpOffline',
    unsupported: 'acctOpUnsupported',
    slot_in_use: 'acctOpSlotInUse',
    duplicate_account: 'acctOpDuplicate',
    login_already_active: 'acctOpLoginActive',
    invalid_slot: 'acctSlotInvalid',
    invalid_account_op: 'acctSlotInvalid',
  }[code] ?? 'acctOpFailed';
}

export function accountLoginMinutesLeft(expiresAt, nowMs) {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
  const ms = expiresAt - nowMs;
  if (ms <= 0) return 0;
  return Math.max(1, Math.ceil(ms / 60_000));
}

export function claudeLocalLoginCommand(slot) {
  return `otto account login claude-code ${slot}`;
}

export function computeCoolingMinutes(limitedUntil, nowMs, coolingRemainingMs = null) {
  const rawMs =
    typeof limitedUntil === 'number' && Number.isFinite(limitedUntil) && typeof nowMs === 'number'
      ? limitedUntil - nowMs
      : typeof coolingRemainingMs === 'number' && Number.isFinite(coolingRemainingMs)
        ? coolingRemainingMs
        : null;
  if (rawMs === null || rawMs <= 0) return null;
  return Math.max(1, Math.ceil(rawMs / 60_000));
}

export function slotStatusTone(status) {
  if (status === 'ready') return 'ok';
  if (status === 'cooling' || status === 'needsSignIn' || status === 'unauthenticated') return 'warn';
  return 'muted';
}

export function formatAccountSlotStatusText(slot, nowMs) {
  const status = slot?.status ?? 'unknown';
  if (status === 'cooling') {
    const minutes = computeCoolingMinutes(slot?.limitedUntil, nowMs, slot?.coolingRemainingMs);
    return minutes !== null
      ? t('acctStatus_cooling_min', { minutes })
      : t('acctStatus_cooling');
  }
  const key = SLOT_STATUS_I18N_KEYS[status] ?? 'acctStatus_unknown';
  return t(key);
}

export function formatWorkerAgentSlotLabel(agentDisplayName, account) {
  if (typeof account === 'string' && account.length > 0 && account !== 'default') {
    return `${agentDisplayName} @ ${account}`;
  }
  return agentDisplayName;
}

export function renderMachineAccountSlotsSection({
  machine,
  detail = null,
  loading = false,
  nowMs = Date.now(),
  drafts = null,
  busyKeys = null,
  confirmRemoveKey = null,
  confirmDisableKey = null,
  forceConfirmKeys = null,
  onDraftChange = null,
}) {
  const groups = Array.isArray(detail?.agents)
    ? detail.agents
    : Array.isArray(machine?.accountGroups)
      ? machine.accountGroups
      : [];
  if (groups.length === 0) return null;
  const online = detail ? detail.online !== false : machine?.online !== false;
  const logins = Array.isArray(detail?.logins) ? detail.logins : [];
  const isBusy = (key) => Boolean(busyKeys && typeof busyKeys.has === 'function' && busyKeys.has(key));

  return h('div', { class: 'machine-accounts-section', dataset: { machineAccounts: machine.id } },
    h('div', { class: 'machine-accounts-head' },
      h('span', { class: 'machine-accounts-title' }, t('acctMachineSectionTitle')),
      h('button', {
        type: 'button',
        class: 'cp-mini-btn',
        disabled: loading ? true : null,
        dataset: {
          action: 'refresh-machine-accounts',
          machine: machine.id,
          focus: `refresh-accounts:${machine.id}`,
        },
      }, icon('repeat'), t(loading ? 'acctMachineRefreshingBtn' : 'acctMachineRefreshBtn'))),
    h('div', { class: 'machine-accounts-groups' },
      groups.map((group) =>
        h('div', { class: 'machine-accounts-group' },
          h('span', { class: 'machine-accounts-agent' }, group.agent),
          h('div', { class: 'machine-accounts-badges' },
            (group.slots ?? []).map((slot) => {
              const tone = slotStatusTone(slot.status);
              const statusText = formatAccountSlotStatusText(slot, nowMs);
              const countParts = [];
              if (typeof slot.activeWorkers === 'number' && slot.activeWorkers > 0) {
                countParts.push(t('acctSlotActiveCount', { count: slot.activeWorkers }));
              }
              if (typeof slot.parkedWorkers === 'number' && slot.parkedWorkers > 0) {
                countParts.push(t('acctSlotParkedCount', { count: slot.parkedWorkers }));
              }
              const countSuffix = countParts.length > 0 ? ` · ${countParts.join(' · ')}` : '';
              return h('span', {
                class: `cp-badge acct-slot-badge is-${tone}`,
                dataset: { slotAgent: group.agent, slotName: slot.slot, slotStatus: slot.status },
              },
              h('code', { class: 'acct-slot-code' }, slot.slot),
              h('span', null, `${statusText}${countSuffix}`));
            })),
          detail && online
            ? renderSlotActionRows({
              machineId: machine.id,
              group,
              logins,
              nowMs,
              isBusy,
              confirmRemoveKey,
              confirmDisableKey,
              forceConfirmKeys,
            })
            : null,
          detail && online
            ? renderAddSlotForm({
              machineId: machine.id,
              agent: group.agent,
              draft: drafts && typeof drafts.get === 'function' ? drafts.get(`${machine.id}:${group.agent}`) ?? '' : '',
              busy: isBusy(`add:${machine.id}:${group.agent}`),
              onDraftChange,
            })
            : null))));
}

function renderSlotActionRows({ machineId, group, logins, nowMs, isBusy, confirmRemoveKey, confirmDisableKey, forceConfirmKeys }) {
  const named = group.slots ?? [];
  if (named.length === 0) return null;
  return h('div', { class: 'acct-slot-rows' },
    named.map((slot) => {
      const key = `${machineId}:${group.agent}:${slot.slot}`;
      const busy = isBusy(`op:${key}`);
      const login = logins.find((entry) => entry.agent === group.agent && entry.slot === slot.slot) ?? null;
      const canSignIn = group.agent === 'codex' && slot.slot !== 'default' && slot.managed;
      const canRemove = slot.slot !== 'default';
      const blockingWorkers = (slot.activeWorkers ?? 0) + (slot.parkedWorkers ?? 0);
      const needsForce = blockingWorkers > 0 || Boolean(forceConfirmKeys && typeof forceConfirmKeys.has === 'function' && forceConfirmKeys.has(key));
      const confirmingRemove = confirmRemoveKey === key;
      const confirmingDisable = confirmDisableKey === key;
      const toggleAction = slot.enabled && needsForce ? 'account-disable-ask' : 'account-toggle';
      return h('div', { class: 'acct-slot-row', dataset: { slotRow: key } },
        h('div', { class: 'acct-slot-row-head' },
          h('code', { class: 'acct-slot-code' }, slot.slot),
          h('div', { class: 'acct-slot-row-actions' },
            canSignIn && !(login && login.status === 'pending')
              ? h('button', {
                type: 'button',
                class: 'cp-mini-btn',
                disabled: busy ? true : null,
                dataset: { action: 'account-login', machine: machineId, agent: group.agent, slot: slot.slot, focus: `acct-login:${key}` },
              }, icon('user'), t(slot.needsSignIn ? 'acctSignInBtn' : 'acctReSignInBtn'))
              : null,
            !confirmingDisable
              ? h('button', {
                type: 'button',
                class: 'cp-mini-btn',
                disabled: busy ? true : null,
                dataset: {
                  action: toggleAction,
                  machine: machineId,
                  agent: group.agent,
                  slot: slot.slot,
                  enable: slot.enabled ? 'false' : 'true',
                  focus: `acct-toggle:${key}`,
                },
              }, t(slot.enabled ? 'acctDisableBtn' : 'acctEnableBtn'))
              : null,
            canRemove && !confirmingRemove
              ? h('button', {
                type: 'button',
                class: 'cp-mini-btn danger',
                disabled: busy ? true : null,
                dataset: { action: 'account-remove-ask', machine: machineId, agent: group.agent, slot: slot.slot, focus: `acct-remove:${key}` },
              }, t('acctRemoveBtn'))
              : null)),
        confirmingDisable
          ? h('div', { class: 'acct-remove-confirm', role: 'alert' },
            h('p', null, t('acctDisableConfirmForce', { slot: slot.slot, count: Math.max(1, blockingWorkers) })),
            h('div', { class: 'dialog-actions' },
              h('button', {
                type: 'button',
                class: 'button danger',
                disabled: busy ? true : null,
                dataset: {
                  action: 'account-disable-yes',
                  machine: machineId,
                  agent: group.agent,
                  slot: slot.slot,
                  focus: `acct-disable-yes:${key}`,
                },
              }, t('acctDisableYes')),
              h('button', { type: 'button', class: 'button', dataset: { action: 'account-disable-no' } }, t('acctRemoveNo'))))
          : null,
        confirmingRemove
          ? h('div', { class: 'acct-remove-confirm', role: 'alert' },
            h('p', null, t(needsForce ? 'acctRemoveConfirmForce' : 'acctRemoveConfirm', { slot: slot.slot, count: Math.max(1, blockingWorkers) })),
            h('div', { class: 'dialog-actions' },
              h('button', {
                type: 'button',
                class: 'button danger',
                disabled: busy ? true : null,
                dataset: {
                  action: 'account-remove-yes',
                  machine: machineId,
                  agent: group.agent,
                  slot: slot.slot,
                  force: needsForce ? 'true' : 'false',
                  focus: `acct-remove-yes:${key}`,
                },
              }, t('acctRemoveYes')),
              h('button', { type: 'button', class: 'button', dataset: { action: 'account-remove-no' } }, t('acctRemoveNo'))))
          : null,
        group.agent === 'claude-code' && slot.slot !== 'default' && slot.needsSignIn
          ? renderClaudeLocalHint(slot.slot)
          : null,
        login ? renderAccountLoginCard({ machineId, login, nowMs, busy }) : null);
    }));
}

function renderClaudeLocalHint(slot) {
  const command = claudeLocalLoginCommand(slot);
  return h('div', { class: 'acct-local-hint' },
    h('p', { class: 'dialog-hint' }, t('acctClaudeLocalHint')),
    h('code', { class: 'pairing-command', tabindex: '0' }, command),
    h('button', { type: 'button', class: 'cp-mini-btn', dataset: { action: 'account-copy', text: command } }, icon('check'), t('acctCopyCommandBtn')));
}

export function renderAccountLoginCard({ machineId, login, nowMs = Date.now(), busy = false }) {
  if (!login) return null;
  if (login.status !== 'pending') {
    const failed = login.status === 'failed' || login.status === 'timed_out';
    const showDuplicate = login.status === 'failed' && login.code === 'duplicate_account';
    const showPrereq =
      login.status === 'timed_out' ||
      (login.status === 'failed' && (!login.code || login.code === 'login_failed' || login.code === 'device_auth_parse_failed'));
    const detailMessage = !showDuplicate && typeof login.message === 'string' && login.message.trim().length > 0
      ? login.message.trim()
      : null;
    return h('div', { class: `acct-login-card is-${login.status === 'completed' ? 'ok' : failed ? 'warn' : 'muted'}`, role: 'status' },
      h('p', null, t(`acctLoginStatus_${login.status}`, { slot: login.slot })),
      showDuplicate ? h('p', { class: 'dialog-hint' }, t('acctOpDuplicate')) : null,
      detailMessage && !showPrereq ? h('p', { class: 'dialog-hint' }, detailMessage) : null,
      showPrereq ? h('p', { class: 'dialog-hint' }, t('acctLoginPrereq')) : null);
  }
  const minutes = accountLoginMinutesLeft(login.expiresAt, nowMs);
  const url = isAllowedDeviceAuthUrl(login.verificationUrl) ? login.verificationUrl : null;
  return h('div', { class: 'acct-login-card is-pending', role: 'status', dataset: { loginId: login.loginId } },
    h('strong', null, t('acctLoginTitle', { slot: login.slot })),
    h('p', { class: 'dialog-hint' }, t('acctLoginPrereq')),
    url
      ? h('a', { class: 'button primary', href: url, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), t('acctLoginOpenLink'))
      : null,
    login.userCode
      ? h('div', { class: 'acct-login-code' },
        h('span', null, t('acctLoginCodeLabel')),
        h('code', { class: 'acct-login-code-value', tabindex: '0' }, login.userCode),
        h('button', { type: 'button', class: 'cp-mini-btn', dataset: { action: 'account-copy', text: login.userCode } }, icon('check'), t('acctLoginCopyCode')))
      : null,
    minutes !== null ? h('p', { class: 'dialog-hint' }, t('acctLoginExpires', { minutes })) : null,
    h('button', {
      type: 'button',
      class: 'cp-mini-btn',
      disabled: busy ? true : null,
      dataset: { action: 'account-login-cancel', machine: machineId, agent: login.agent, slot: login.slot, login: login.loginId },
    }, icon('close'), t('acctLoginCancel')));
}

function renderAddSlotForm({ machineId, agent, draft, busy, onDraftChange }) {
  if (agent !== 'codex' && agent !== 'claude-code') return null;
  const inputId = `acct-new-${machineId}-${agent}`;
  const addLabelKey = agent === 'codex' ? 'acctAddCodexBtn' : 'acctAddClaudeBtn';
  return h('div', { class: 'acct-add-form' },
    h('label', { for: inputId }, t('acctAddSlotLabel')),
    h('input', {
      id: inputId,
      type: 'text',
      value: draft,
      maxlength: 32,
      placeholder: t('acctAddSlotPlaceholder'),
      autocomplete: 'off',
      spellcheck: 'false',
      disabled: busy ? true : null,
      'aria-describedby': `${inputId}-help`,
      dataset: { focus: `acct-new:${machineId}:${agent}` },
      oninput: (e) => {
        if (typeof onDraftChange === 'function') onDraftChange(machineId, agent, e.target.value);
      },
    }),
    h('p', { id: `${inputId}-help`, class: 'dialog-hint' }, t('acctAddSlotHelp')),
    agent === 'codex' ? h('p', { class: 'dialog-hint acct-prereq-hint' }, t('acctLoginPrereq')) : null,
    h('button', {
      type: 'button',
      class: 'cp-mini-btn primary',
      disabled: busy ? true : null,
      dataset: { action: 'account-add', machine: machineId, agent, focus: `acct-add:${machineId}:${agent}` },
    }, icon('plus'), t(busy ? 'acctAddingBtn' : addLabelKey)));
}

export function renderWorkerCooldownHoldBox({
  worker,
  selectedSlot = 'auto',
  busy = false,
  nowMs = Date.now(),
  onSelectSlot,
}) {
  const hold = worker?.cooldownHold;
  if (!hold) return null;
  const alts = Array.isArray(hold.alternateSlots) ? hold.alternateSlots : [];
  const minutes = computeCoolingMinutes(hold.limitedUntil, nowMs, hold.coolingRemainingMs);
  const scopeLabel = hold.scopeLabel || (worker.account ? `${worker.agent} (${worker.account})` : worker.agent);
  const effectiveSelected =
    selectedSlot === 'auto' || alts.includes(selectedSlot) ? selectedSlot : 'auto';

  return h('div', { class: 'worker-cooldown-box', role: 'status', dataset: { cooldownHold: worker.id } },
    h('div', { class: 'worker-cooldown-head' },
      icon('alert'),
      h('strong', null, t('acctHoldTitle', { scope: scopeLabel }))),
    h('p', { class: 'worker-cooldown-copy' },
      minutes !== null ? t('acctHoldRemaining', { minutes }) : t('acctHoldPaused')),
    alts.length > 0
      ? h('div', { class: 'worker-cooldown-actions' },
        alts.length > 1
          ? h('select', {
            class: 'cp-select worker-cooldown-select',
            disabled: busy ? true : null,
            'aria-label': t('acctHandoffTargetLabel'),
            dataset: { focus: `handoff-target:${worker.id}` },
            onchange: (e) => {
              if (typeof onSelectSlot === 'function') onSelectSlot(e.target.value);
            },
          },
          h('option', { value: 'auto', selected: effectiveSelected === 'auto' },
            t('acctHandoffAutoOption', { slot: alts[0] })),
          alts.map((slot) =>
            h('option', { value: slot, selected: effectiveSelected === slot }, [worker.agent, ' @ ', slot])))
          : null,
        h('button', {
          type: 'button',
          class: 'cp-action-btn primary',
          disabled: busy ? true : null,
          dataset: {
            action: 'cold-handoff-worker',
            worker: worker.id,
            focus: `cold-handoff:${worker.id}`,
          },
        }, icon('repeat'), t(busy ? 'acctColdHandoffBusyBtn' : 'acctColdHandoffBtn')))
      : h('p', { class: 'worker-cooldown-hint' },
        t(hold.machineOnline === false ? 'acctHoldOfflineHint' : 'acctHoldNoAlternateHint')));
}
