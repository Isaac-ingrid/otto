// Local Agent Account Slots & Quota Cooldown Hold UI helpers (ADR-0014 Stage 3 read-only views +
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

export const ACCOUNT_OP_ERROR_KEYS = {
  machine_offline: 'acctOpOffline',
  unsupported: 'acctOpUnsupported',
  slot_in_use: 'acctOpSlotInUse',
  duplicate_account: 'acctOpDuplicate',
  login_already_active: 'acctOpLoginActive',
  invalid_slot: 'acctSlotInvalid',
  invalid_account_op: 'acctSlotInvalid',
};

// Dynamic & table-driven i18n keys (static t('...') literals are scanned directly by ui-modules.test.ts).
export const ACCOUNT_SLOTS_I18N_KEYS = [
  ...Object.values(SLOT_STATUS_I18N_KEYS),
  ...new Set(Object.values(ACCOUNT_OP_ERROR_KEYS)),
  'acctOpFailed',
  'outcome_error:rate_limited',
  'outcome_superseded:account_handoff',
  'outcome_superseded:engine_handoff',
  'outcome_account_missing',
  'acctLoginStatus_completed',
  'acctLoginStatus_failed',
  'acctLoginStatus_cancelled',
  'acctLoginStatus_timed_out',
];

export const ACCOUNT_SLOT_INPUT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MULTI_SLOT_AGENTS = new Set(['codex', 'claude-code']);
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
  return ACCOUNT_OP_ERROR_KEYS[code] ?? 'acctOpFailed';
}

export function accountLoginMinutesLeft(expiresAt, nowMs) {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
  const ms = expiresAt - nowMs;
  return ms <= 0 ? 0 : Math.max(1, Math.ceil(ms / 60_000));
}

export function computeCoolingMinutes(limitedUntil, nowMs, coolingRemainingMs = null) {
  const rawMs =
    typeof limitedUntil === 'number' && Number.isFinite(limitedUntil) && typeof nowMs === 'number'
      ? limitedUntil - nowMs
      : typeof coolingRemainingMs === 'number' && Number.isFinite(coolingRemainingMs)
        ? coolingRemainingMs
        : null;
  return rawMs === null || rawMs <= 0 ? null : Math.max(1, Math.ceil(rawMs / 60_000));
}

export function slotStatusTone(status) {
  if (status === 'ready') return 'ok';
  if (status === 'cooling' || status === 'needsSignIn' || status === 'unauthenticated') return 'warn';
  return 'muted';
}

/** Maps a non-ready profile account summary to its status i18n key (or null when ready). */
export function slotSummaryStatusKey(slot) {
  if (!slot.enabled) return SLOT_STATUS_I18N_KEYS.disabled;
  if (slot.needsSignIn) return SLOT_STATUS_I18N_KEYS.needsSignIn;
  if (slot.authStatus === 'unauthenticated') return SLOT_STATUS_I18N_KEYS.unauthenticated;
  return null;
}

export function formatAccountSlotStatusText(slot, nowMs) {
  const status = slot?.status ?? 'unknown';
  if (status === 'cooling') {
    const minutes = computeCoolingMinutes(slot?.limitedUntil, nowMs, slot?.coolingRemainingMs);
    return minutes !== null ? t('acctStatus_cooling_min', { minutes }) : t('acctStatus_cooling');
  }
  return t(SLOT_STATUS_I18N_KEYS[status] ?? 'acctStatus_unknown');
}

export function formatWorkerAgentSlotLabel(agentDisplayName, account) {
  return typeof account === 'string' && account.length > 0 && account !== 'default'
    ? `${agentDisplayName} @ ${account}`
    : agentDisplayName;
}

export function renderMachineAccountSlotsSection({
  machine,
  loading = false,
  nowMs = Date.now(),
  drafts = null,
  busyKeys = null,
  confirmState = null,
  forceConfirmKeys = null,
  onDraftChange = null,
}) {
  const groups = Array.isArray(machine?.accountGroups) ? machine.accountGroups : [];
  if (groups.length === 0) return null;
  const online = machine?.online !== false;
  const logins = Array.isArray(machine?.accountLogins) ? machine.accountLogins : [];
  // Reverse before Map construction so newest entry (first in logins) wins per agent:slot.
  const loginBySlot = logins.length > 0
    ? new Map([...logins].reverse().map((e) => [`${e.agent}:${e.slot}`, e]))
    : null;

  return h('div', { class: 'machine-accounts-section', dataset: { machineAccounts: machine.id } },
    h('div', { class: 'machine-accounts-head' },
      h('button', {
        type: 'button',
        class: 'cp-mini-btn',
        disabled: loading ? true : null,
        dataset: { action: 'refresh-machine-accounts', machine: machine.id, focus: `refresh-accounts:${machine.id}` },
      }, icon('repeat'), t(loading ? 'acctMachineRefreshingBtn' : 'acctMachineRefreshBtn'))),
    h('div', { class: 'machine-accounts-groups' },
      groups.map((group) =>
        h('div', { class: 'machine-accounts-group' },
          h('span', { class: 'machine-accounts-agent' }, group.agent),
          online && group.agent === 'codex' && group.slots.some(slot => slot.managed && slot.slot !== 'default')
            ? h('p', { class: 'dialog-hint acct-prereq-hint' }, t('acctLoginPrereq')) : null,
          renderSlotActionRows({ machineId: machine.id, group, online, loginBySlot, nowMs, busyKeys, confirmState, forceConfirmKeys }),
          online
            ? renderAddSlotForm({
              machineId: machine.id,
              agent: group.agent,
              draft: drafts?.get(`${machine.id}:${group.agent}`) ?? '',
              busy: Boolean(busyKeys?.has(`add:${machine.id}:${group.agent}`)),
              onDraftChange,
            })
            : null))));
}

function renderInlineConfirm({ message, yesLabel, yesDataset, busy }) {
  return h('div', { class: 'acct-remove-confirm', role: 'alert' },
    h('p', null, message),
    h('div', { class: 'dialog-actions' },
      h('button', { type: 'button', class: 'button danger', disabled: busy ? true : null, dataset: yesDataset }, yesLabel),
      h('button', { type: 'button', class: 'button', dataset: { action: 'account-confirm-no' } }, t('actionKeep'))));
}

function slotBadge(group, slot, nowMs) {
    const countParts = [];
    if (typeof slot.activeWorkers === 'number' && slot.activeWorkers > 0) {
      countParts.push(t('acctSlotActiveCount', { count: slot.activeWorkers }));
    }
    if (typeof slot.parkedWorkers === 'number' && slot.parkedWorkers > 0) {
      countParts.push(t('acctSlotParkedCount', { count: slot.parkedWorkers }));
    }
    const suffix = countParts.length > 0 ? ` · ${countParts.join(' · ')}` : '';
    return h('span', {
      class: `cp-badge acct-slot-badge is-${slotStatusTone(slot.status)}`,
      dataset: { slotAgent: group.agent, slotName: slot.slot, slotStatus: slot.status },
    },
    h('code', { class: 'acct-slot-code' }, slot.slot),
    h('span', null, `${formatAccountSlotStatusText(slot, nowMs)}${suffix}`));
}

function renderSlotActionRows({ machineId, group, online, loginBySlot, nowMs, busyKeys, confirmState, forceConfirmKeys }) {
  const named = group.slots ?? [];
  if (named.length === 0) return null;
  return h('div', { class: 'acct-slot-rows' },
    named.map((slot) => {
      if (!online) return slotBadge(group, slot, nowMs);
      const key = `${machineId}:${group.agent}:${slot.slot}`;
      const busy = Boolean(busyKeys?.has(`op:${key}`));
      const login = loginBySlot?.get(`${group.agent}:${slot.slot}`) ?? null;
      const canSignIn = group.agent === 'codex' && slot.slot !== 'default' && slot.managed;
      const canRemove = slot.slot !== 'default';
      const blockingWorkers = (slot.activeWorkers ?? 0) + (slot.parkedWorkers ?? 0);
      const needsForce = blockingWorkers > 0 || Boolean(forceConfirmKeys?.has(key));
      const confirmMode = confirmState?.key === key ? confirmState.mode : null;
      const confirmingDisable = confirmMode === 'disable';
      const confirmingRemove = confirmMode === 'remove';
      const toggleAction = slot.enabled && needsForce ? 'account-disable-ask' : 'account-toggle';
      return h('div', { class: 'acct-slot-row', dataset: { slotRow: key } },
        h('div', { class: 'acct-slot-row-head' },
          slotBadge(group, slot, nowMs),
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
              }, t(slot.enabled ? 'cpProfDisableBtn' : 'cpProfEnableBtn'))
              : null,
            canRemove && !confirmingRemove
              ? h('button', {
                type: 'button',
                class: 'cp-mini-btn danger',
                disabled: busy ? true : null,
                dataset: { action: 'account-remove-ask', machine: machineId, agent: group.agent, slot: slot.slot, focus: `acct-remove:${key}` },
              }, t('cpProjectsDagRemoveBtn'))
              : null)),
        confirmingDisable
          ? renderInlineConfirm({
            message: t('acctDisableConfirmForce', { slot: slot.slot, count: Math.max(1, blockingWorkers) }),
            yesLabel: t('acctDisableYes'),
            yesDataset: { action: 'account-disable-yes', machine: machineId, agent: group.agent, slot: slot.slot, focus: `acct-disable-yes:${key}` },
            busy,
          })
          : null,
        confirmingRemove
          ? renderInlineConfirm({
            message: t(needsForce ? 'acctRemoveConfirmForce' : 'acctRemoveConfirm', { slot: slot.slot, count: Math.max(1, blockingWorkers) }),
            yesLabel: t('acctRemoveYes'),
            yesDataset: { action: 'account-remove-yes', machine: machineId, agent: group.agent, slot: slot.slot, force: needsForce ? 'true' : 'false', focus: `acct-remove-yes:${key}` },
            busy,
          })
          : null,
        group.agent === 'claude-code' && slot.slot !== 'default' && slot.needsSignIn
          ? renderClaudeLocalHint(slot.slot)
          : null,
        login ? renderAccountLoginCard({ machineId, login, nowMs, busy }) : null);
    }));
}

function renderClaudeLocalHint(slot) {
  const command = `otto account login claude-code ${slot}`;
  return h('div', { class: 'acct-local-hint' },
    h('p', { class: 'dialog-hint' }, t('acctClaudeLocalHint')),
    h('code', { class: 'pairing-command', tabindex: '0' }, command),
    h('button', { type: 'button', class: 'cp-mini-btn', dataset: { action: 'account-copy', text: command } }, icon('check'), t('pairingCopy')));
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
  if (!MULTI_SLOT_AGENTS.has(agent)) return null;
  const isCodex = agent === 'codex';
  const inputId = `acct-new-${machineId}-${agent}`;
  return h('details', { class: 'acct-add', dataset: { disclosure: inputId }, open: !!draft || busy },
    h('summary', { dataset: { focus: inputId + '-open', addAccount: agent } }, t('addAccount')),
    h('div', { class: 'acct-add-form' },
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
    isCodex ? h('p', { class: 'dialog-hint acct-prereq-hint' }, t('acctLoginPrereq')) : null,
    h('button', {
      type: 'button',
      class: 'cp-mini-btn primary',
      disabled: busy ? true : null,
      dataset: { action: 'account-add', machine: machineId, agent, focus: `acct-add:${machineId}:${agent}` },
    }, icon('plus'), t(busy ? 'acctAddingBtn' : (isCodex ? 'acctAddCodexBtn' : 'acctAddClaudeBtn')))));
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
  const effectiveSelected = selectedSlot === 'auto' || alts.includes(selectedSlot) ? selectedSlot : 'auto';
  // ADR-0016 Decision 8 / WF-1: on upgraded connectors with unified cross-engine handoff targets,
  // keep the hold box as a pure status banner and let `renderWorkerHandoffBox` own the single picker.
  const unifiedHandoffActive = Boolean(
    worker?.handoff?.eligible
    && worker.handoff.canCrossEngine
    && worker.handoff.machineOnline
    && buildHandoffTargetOptions(worker.handoff).length > 0,
  );

  return h('div', { class: 'worker-cooldown-box', role: 'status', dataset: { cooldownHold: worker.id } },
    h('div', { class: 'worker-cooldown-head' },
      icon('alert'),
      h('strong', null, t('acctHoldTitle', { scope: scopeLabel }))),
    h('p', { class: 'worker-cooldown-copy' },
      minutes !== null ? t('acctHoldRemaining', { minutes }) : t('acctHoldPaused')),
    unifiedHandoffActive
      ? null
      : alts.length > 0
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
            class: 'button quiet',
            disabled: busy ? true : null,
            dataset: { action: 'cold-handoff-worker', worker: worker.id, focus: `cold-handoff:${worker.id}` },
          }, icon('repeat'), t(busy ? 'acctColdHandoffBusyBtn' : 'acctColdHandoffBtn')))
        : h('p', { class: 'worker-cooldown-hint' },
          t(
            hold.machineOnline === false
              ? 'acctHoldOfflineHint'
              : hold.machineDraining === true
                ? 'acctHoldDrainingHint'
                : 'acctHoldNoAlternateHint',
          )));
}

export function buildHandoffTargetOptions(handoff) {
  if (!handoff || !handoff.eligible || !handoff.machineOnline) return [];
  const options = [];
  const profiles = Array.isArray(handoff.profiles) ? handoff.profiles : [];
  for (const p of profiles) {
    if (!p?.profileId || !p?.agent) continue;
    options.push({
      value: `profile:${p.profileId}`,
      label: t('handoffProfileOption', { label: p.label || p.profileId, agent: p.agent }),
    });
  }
  const agentSlots = Array.isArray(handoff.agentSlots) ? handoff.agentSlots : [];
  for (const s of agentSlots) {
    if (!s?.agent || !s?.slot) continue;
    options.push({
      value: `agent:${s.agent}:${s.slot}`,
      label: t('handoffAgentSlotOption', { agent: s.agent, slot: s.slot }),
    });
  }
  return options;
}

export function renderWorkerHandoffBox({
  worker,
  selectedTarget = null,
  instruction = '',
  warmConfirming = false,
  busy = false,
  onSelectTarget,
  onInstructionChange,
}) {
  const handoff = worker?.handoff;
  if (!handoff || !handoff.eligible || !handoff.machineOnline) return null;
  // On legacy connectors without inPlaceHandoff, the cooldownHold box already renders same-agent cold handoff.
  if (worker.cooldownHold && !handoff.canCrossEngine) return null;
  const options = buildHandoffTargetOptions(handoff);
  if (options.length === 0) return null;
  const defaultTarget = options[0].value;
  const effectiveTarget = selectedTarget && options.some((o) => o.value === selectedTarget)
    ? selectedTarget
    : defaultTarget;
  const warm = Boolean(handoff.warmRequired);
  const inputId = `handoff-instr-${worker.id}`;
  const btnKey = busy ? 'handoffBusyBtn' : (warm ? 'handoffWarmBtn' : 'handoffBtn');

  const key = 'handoff:' + worker.id;
  return h('details', {
    class: 'worker-handoff-disclosure',
    dataset: { disclosure: key },
    open: Boolean(worker.cooldownHold || (warm && warmConfirming) || busy || selectedTarget || instruction),
  },
    h('summary', { class: 'worker-handoff-head', dataset: { focus: key } }, t('handoffTitle')),
    h('div', { class: 'worker-handoff-box worker-handoff-controls', dataset: { workerHandoff: worker.id } },
      h('select', {
        class: 'cp-select worker-handoff-select',
        disabled: busy ? true : null,
        'aria-label': t('handoffTargetLabel'),
        dataset: { focus: `handoff-picker:${worker.id}` },
        onchange: (e) => {
          if (typeof onSelectTarget === 'function') onSelectTarget(e.target.value);
        },
      }, options.map((opt) =>
        h('option', { value: opt.value, selected: opt.value === effectiveTarget ? true : null }, opt.label))),
      h('input', {
        id: inputId,
        type: 'text',
        class: 'worker-handoff-instruction',
        value: instruction,
        maxlength: 500,
        placeholder: t('handoffInstructionPlaceholder'),
        'aria-label': t('handoffInstructionLabel'),
        autocomplete: 'off',
        disabled: busy ? true : null,
        dataset: { focus: `handoff-instr:${worker.id}` },
        oninput: (e) => {
          if (typeof onInstructionChange === 'function') onInstructionChange(e.target.value);
        },
      }),
      warm && warmConfirming
        ? h('div', { class: 'worker-handoff-confirm', role: 'alert' },
          h('p', { class: 'dialog-hint' }, t('handoffWarmConfirm', { worker: worker.id, agent: worker.agent })),
          h('div', { class: 'worker-handoff-confirm-actions' },
            h('button', {
              type: 'button',
              class: 'button quiet danger',
              disabled: busy ? true : null,
              dataset: {
                action: 'handoff-worker-confirm',
                worker: worker.id,
                defaultTarget: effectiveTarget,
                focus: `handoff-confirm:${worker.id}`,
              },
            }, icon('stop'), t(busy ? 'handoffBusyBtn' : 'handoffWarmConfirmYes')),
            h('button', {
              type: 'button',
              class: 'button quiet',
              disabled: busy ? true : null,
              dataset: {
                action: 'handoff-worker-cancel',
                worker: worker.id,
                focus: `handoff-cancel:${worker.id}`,
              },
            }, t('handoffWarmConfirmNo'))))
        : h('button', {
          type: 'button',
          class: warm ? 'button quiet danger' : 'button quiet',
          disabled: busy ? true : null,
          dataset: {
            action: 'handoff-worker',
            worker: worker.id,
            warm: warm ? 'true' : 'false',
            defaultTarget: effectiveTarget,
            focus: `handoff-go:${worker.id}`,
          },
        }, icon('repeat'), t(btnKey))));
}
