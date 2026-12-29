import { h, icon } from './dom.js';
import { t } from './i18n.js';
import { settingsGroup } from './ui-helpers.js';

export function continuationSection(state, { request, refresh, toast, bumpDialog }) {
  const dialog = state.dialog;
  const policy = dialog.continuation ?? state.snapshot?.continuationPolicy;
  const modes = ['on_demand', 'idle_prepare', 'idle_smart'];
  const mode = h('select', { id: 'context-mode', disabled: dialog.savingContinuation }, modes.map(m => h('option', { value: m }, t(m))));
  mode.value = policy?.mode ?? 'idle_prepare';
  const fresh = h('input', { type: 'checkbox', id: 'prefer-fresh', disabled: dialog.savingContinuation, checked: policy?.preferFresh || null });
  const cost = h('p', { class: 'dialog-copy', hidden: mode.value !== 'idle_smart' }, t('contextCost'));
  function edit() {
    dialog.continuation = { mode: mode.value, preferFresh: fresh.checked };
    cost.hidden = mode.value !== 'idle_smart';
  }
  mode.addEventListener('change', edit);
  fresh.addEventListener('change', edit);
  const save = h('button', { type: 'button', id: 'context-save', disabled: dialog.savingContinuation, class: 'button primary' }, t('activitySave'));
  save.addEventListener('click', async () => {
    dialog.savingContinuation = save.disabled = mode.disabled = fresh.disabled = true;
    try {
      const result = await request('/app/api/settings/continuation', { mode: mode.value, preferFresh: fresh.checked }, 'PUT');
      if (result.status !== 200) return toast(t('actionFailed'));
      dialog.continuation = null;
      await refresh();
      toast(t('contextSaved'));
    } catch { toast(t('actionFailed')); }
    finally { dialog.savingContinuation = false; bumpDialog(); }
  });
  return h('section', { class: 'model-form' },
    h('h3', null, h('label', { for: 'context-mode' }, t('continuationTitle'))), mode,
    cost, h('label', null, fresh, t('contextFresh')), save);
}

export function autoHandoffSection(state) {
  const saved = state.autoHandoffPolicy ?? state.snapshot?.autoHandoffPolicy ?? {
    enabled: true,
    minWaitMinutes: 20,
    maxEngineSwitchesPer24h: 2,
    agentOrder: null,
  };
  const draft = state.autoHandoffDraft;
  const enabled = draft ? draft.enabled : Boolean(saved.enabled);
  const minWaitVal = draft ? draft.minWaitMinutes : String(saved.minWaitMinutes ?? 20);
  const maxSwitchesVal = draft ? draft.maxEngineSwitchesPer24h : String(saved.maxEngineSwitchesPer24h ?? 2);
  const orderText = draft
    ? draft.agentOrderText
    : (Array.isArray(saved.agentOrder) ? saved.agentOrder.join(', ') : '');
  return h('section', { class: 'settings-section' },
    h('div', { class: 'section-heading' }, icon('repeat'),
      h('h3', null, t('autoHandoffTitle'))),
    h('form', { id: 'auto-handoff-form', class: 'model-form', oninput: event => {
      const f = event.currentTarget.elements;
      const options = event.currentTarget.querySelector('.handoff-options');
      options.hidden = options.disabled = !f.enabled.checked;
      state.autoHandoffDraft = { enabled: f.enabled.checked, minWaitMinutes: f.minWaitMinutes.value,
        maxEngineSwitchesPer24h: f.maxEngineSwitchesPer24h.value, agentOrderText: f.agentOrder.value };
    } },
      h('label', null,
        h('input', { type: 'checkbox', id: 'auto-handoff-enabled', name: 'enabled', checked: enabled ? true : null, disabled: state.savingAutoHandoffPolicy ? true : null }),
        ' ', t('autoHandoffEnabled')),
      h('fieldset', { class: 'handoff-options', hidden: !enabled, disabled: !enabled },
      h('p', { class: 'dialog-copy' }, t('autoHandoffHelp')),
      h('label', { for: 'auto-handoff-min-wait' }, t('autoHandoffMinWait')),
      h('input', { id: 'auto-handoff-min-wait', name: 'minWaitMinutes', type: 'number', min: 1, max: 1440, step: 1, value: minWaitVal, disabled: state.savingAutoHandoffPolicy ? true : null }),
      h('label', { for: 'auto-handoff-max-switches' }, t('autoHandoffMaxSwitches')),
      h('input', { id: 'auto-handoff-max-switches', name: 'maxEngineSwitchesPer24h', type: 'number', min: 0, max: 20, step: 1, value: maxSwitchesVal, disabled: state.savingAutoHandoffPolicy ? true : null }),
      h('label', { for: 'auto-handoff-agent-order' }, t('autoHandoffAgentOrder')),
      h('input', { id: 'auto-handoff-agent-order', name: 'agentOrder', type: 'text', value: orderText, placeholder: t('autoHandoffAgentOrderPlaceholder'), maxlength: 256, autocomplete: 'off', disabled: state.savingAutoHandoffPolicy ? true : null })),
      h('button', { type: 'submit', class: 'button', disabled: state.savingAutoHandoffPolicy ? true : null },
        t(state.savingAutoHandoffPolicy ? 'autoHandoffSaving' : 'autoHandoffSave')),
      state.autoHandoffPolicyNotice ? h('p', { class: 'dialog-hint', role: 'status' }, t(state.autoHandoffPolicyNotice)) : null));
}

export function quietPolicySection(state) {
  const browserTz = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
  })();
  const p = state.dialog.quietDraft ?? state.quietPolicy ?? {
    enabled: false,
    timeZone: browserTz,
    startHour: 22,
    endHour: 8,
    allowCriticalPush: true,
    allowCriticalWebhook: true,
    morningDigestEnabled: true,
  };
  const hours = Array.from({ length: 24 }, (_, idx) => idx);
  return h('section', { class: 'settings-section' },
    settingsGroup('quiet', t('quietPolicyTitle'), p.enabled
      ? [p.startHour, p.endHour].map(hr => String(hr).padStart(2, '0') + ':00').join('–') : t('uiDisabled'),
    h('form', { id: 'quiet-policy-form', class: 'model-form', oninput: event => {
      state.dialog.quietDraft = quietValues(event.currentTarget);
    } },
      h('p', { class: 'dialog-copy' }, t('quietPolicyHelp')),
      h('label', null,
        h('input', { type: 'checkbox', name: 'enabled', checked: p.enabled ? true : null, disabled: state.savingQuietPolicy ? true : null }),
        ' ', t('quietPolicyEnabled')),
      h('label', { for: 'quiet-policy-tz' }, t('quietPolicyTimeZone')),
      h('input', { id: 'quiet-policy-tz', name: 'timeZone', type: 'text', value: p.timeZone || browserTz, maxlength: 100, autocomplete: 'off', disabled: state.savingQuietPolicy ? true : null }),
      h('label', { for: 'quiet-policy-start' }, t('quietPolicyStartHour')),
      h('select', { id: 'quiet-policy-start', name: 'startHour', disabled: state.savingQuietPolicy ? true : null },
        hours.map((hr) => h('option', { value: String(hr), selected: hr === p.startHour ? true : null }, `${String(hr).padStart(2, '0')}:00`))),
      h('label', { for: 'quiet-policy-end' }, t('quietPolicyEndHour')),
      h('select', { id: 'quiet-policy-end', name: 'endHour', disabled: state.savingQuietPolicy ? true : null },
        hours.map((hr) => h('option', { value: String(hr), selected: hr === p.endHour ? true : null }, `${String(hr).padStart(2, '0')}:00`))),
      h('label', null,
        h('input', { type: 'checkbox', name: 'allowCriticalPush', checked: p.allowCriticalPush ? true : null, disabled: state.savingQuietPolicy ? true : null }),
        ' ', t('quietPolicyAllowCritPush')),
      h('label', null,
        h('input', { type: 'checkbox', name: 'allowCriticalWebhook', checked: p.allowCriticalWebhook ? true : null, disabled: state.savingQuietPolicy ? true : null }),
        ' ', t('quietPolicyAllowCritWebhook')),
      h('label', null,
        h('input', { type: 'checkbox', name: 'morningDigestEnabled', checked: p.morningDigestEnabled ? true : null, disabled: state.savingQuietPolicy ? true : null }),
        ' ', t('quietPolicyMorningDigest')),
      h('button', { type: 'submit', class: 'button', disabled: state.savingQuietPolicy ? true : null },
        t(state.savingQuietPolicy ? 'quietPolicySaving' : 'quietPolicySave')),
      state.quietPolicyNotice ? h('p', { class: 'dialog-hint', role: 'status' }, t(state.quietPolicyNotice)) : null)));
}

export function quietValues(form) {
  const fd = new FormData(form);
  return {
    enabled: fd.has('enabled'),
    timeZone: String(fd.get('timeZone') ?? '').trim(),
    startHour: Number(fd.get('startHour')),
    endHour: Number(fd.get('endHour')),
    allowCriticalPush: fd.has('allowCriticalPush'),
    allowCriticalWebhook: fd.has('allowCriticalWebhook'),
    morningDigestEnabled: fd.has('morningDigestEnabled'),
  };
}
