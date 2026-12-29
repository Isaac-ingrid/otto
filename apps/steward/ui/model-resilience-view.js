import { helpButton, settingsGroup } from './ui-helpers.js';
import { h, icon } from './dom.js';
import { t } from './i18n.js';

const matches = (m, other) => m.provider === other?.provider && m.modelId === other?.modelId;
const sameChoice = (m, other) => matches(m, other) && (m.baseUrl ?? '') === (other.baseUrl ?? '');

export function backupPanel(settings, request, draft, onSaveState) {
  const { model, savedModels = [], verifiedModels = [], backup, providers = [] } = settings;
  // The server verifies credentials and the saved endpoint. Keep the endpoint
  // in the draft identity so a settings refresh cannot redirect consent.
  const choices = savedModels.filter(m => verifiedModels.some(v => matches(m, v)));
  const saved = choices.find(m => sameChoice(m, backup));
  const initial = backup ? saved : choices.find(m => !matches(m, model));
  const defaults = {
    choice: initial, thinkingLevel: backup?.thinkingLevel ?? 'auto', budget: backup?.dailyBudgetUsd ?? 1,
    enabled: backup?.enabled, cross: saved && backup.allowCrossProvider,
  };
  const values = draft.values ?? defaults;
  const current = choices.find(m => sameChoice(m, values.choice));
  const select = h('select', { required: true, dataset: { focus: 'backup-model' } },
    h('option', { value: '', disabled: true, selected: !current }, t(choices.length ? 'backupChoice' : 'backupVerify')),
    choices.map((m, i) => h('option', { value: i, selected: m === current },
      [m.provider, m.modelId, m.baseUrl].filter(Boolean).join(' · '))));
  const selected = () => select.value === '' ? null : choices[Number(select.value)];
  const thinking = h('select', { dataset: { focus: 'backup-thinking' } });
  function updateLevels(level) {
    const m = selected();
    const catalog = providers.find(p => p.id === m?.provider)?.models?.find(entry => entry.id === m.modelId);
    const levels = catalog?.thinkingLevels;
    const options = new Set(['auto', ...(levels?.length ? levels : ['off'])]);
    thinking.replaceChildren(...Array.from(options, value =>
      h('option', { value, selected: value === level }, t(`thinking_${value}`))));
  }
  updateLevels(values.thinkingLevel);
  const cap = h('input', { type: 'number', min: 0.01, step: 0.01, max: 10000, required: true,
    value: values.budget, dataset: { focus: 'backup-budget' } });
  const enabled = h('input', { type: 'checkbox', role: 'switch', checked: values.enabled, dataset: { focus: 'backup-enabled' } });
  const cross = h('input', { type: 'checkbox', checked: values.cross, dataset: { focus: 'backup-cross' } });
  const status = h('p', { role: 'status' });
  const submit = h('button', { type: 'submit', class: 'button primary' }, t('backupSave'));
  const remove = h('button', { type: 'button', class: 'button danger', onclick: () => save(true) }, t('backupDelete'));
  const field = (label, control) => h('label', { class: 'subtopic-field' }, t(label), control);
  const fields = h('fieldset', null,
    h('div', { class: 'backup-fields' }, field('backupChoice', select), field('backupThinking', thinking), field('backupLimit', cap)),
    h('label', { class: 'backup-permission' }, cross, t('backupCross')),
    h('label', { class: 'backup-permission' }, enabled, t('backupEnabled')));
  function validate() {
    const m = selected();
    const same = m && matches(m, model);
    fields.disabled = draft.saving || !choices.length;
    cross.required = Boolean(enabled.checked && m && model && m.provider !== model.provider);
    submit.disabled = draft.saving || !m || (same && enabled.checked);
    remove.disabled = draft.saving || !backup;
    status.textContent = draft.notice ? t(draft.notice) : same ? t('backupSame') : !m && (backup || values.choice) ? t('backupExpired') : '';
  }
  function edit(event) {
    if (event.target === select) {
      cross.checked = false;
      updateLevels(thinking.value);
    }
    draft.values = { choice: selected(), thinkingLevel: thinking.value, budget: cap.value, enabled: enabled.checked, cross: cross.checked };
    draft.notice = null;
    const choice = selected();
    draft.dirty = (choice ? !sameChoice(choice, initial) : Boolean(initial)) ||
      thinking.value !== defaults.thinkingLevel || cap.valueAsNumber !== Number(defaults.budget) ||
      enabled.checked !== Boolean(defaults.enabled) || cross.checked !== Boolean(defaults.cross);
    if (!draft.dirty) draft.values = null;
    validate();
  }
  fields.addEventListener('input', edit);
  fields.addEventListener('change', edit);
  validate();

  async function save(deleting) {
    const m = selected();
    if (draft.saving || (!deleting && (!m || submit.disabled))) return;
    const config = deleting ? null : {
      provider: m.provider, modelId: m.modelId, baseUrl: m.baseUrl ?? null, thinkingLevel: thinking.value,
      enabled: enabled.checked, allowCrossProvider: cross.checked, dailyBudgetUsd: cap.valueAsNumber,
    };
    draft.saving = true;
    draft.notice = null;
    onSaveState();
    let savedBackup;
    try {
      const reply = await request('/app/api/settings/model/backup', { config });
      if (reply.status === 409 && reply.data?.error === 'model_not_available') {
        draft.notice = 'backupUnavailable';
      } else if (reply.status === 200) {
        savedBackup = reply.data.backup;
        draft.values = null;
        draft.dirty = false;
        draft.notice = deleting ? 'backupDeleted' : 'backupSaved';
      } else draft.notice = 'backupFailed';
    } catch {
      draft.notice = 'backupFailed';
    } finally {
      draft.saving = false;
      onSaveState(savedBackup);
    }
  }

  const summary = backup?.enabled ? t('backupSummary', { model: backup.modelId, budget: Number(backup.dailyBudgetUsd).toFixed(2) }) : t('uiDisabled');
  return settingsGroup('backup', t('backupTitle'), summary, h('form', {
    class: 'backup-settings', tabindex: '-1', dataset: { focus: 'backup-form' }, 'aria-labelledby': 'backup-title',
    onsubmit: e => { e.preventDefault(); void save(false); },
  },
    h('h3', { id: 'backup-title' }, icon('shield'), t('backupBrief'), helpButton([t('backupHint'), ' ', t('backupWorker')])),
    h('div', { class: 'backup-primary' }, t('backupPrimary'),
      h('code', null, model?.modelId ? [model.provider, model.modelId].join(' / ') : t('backupUnset'))),
    fields,
    h('div', { class: 'cp-card-actions' }, submit, remove, status)),
  { error: ['backupUnavailable', 'backupFailed'].includes(draft.notice) || !!(backup && !saved) });
}
