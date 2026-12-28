import { h } from './dom.js';
import { t } from './i18n.js';

export function backupPanel(settings, request) {
  const { savedModels = [], verifiedModels = [], backup } = settings;
  const choices = savedModels.filter(m => verifiedModels.some(v => v.provider === m.provider && v.modelId === m.modelId));
  const select = h('select', { 'aria-label': t('backupChoice') }, choices.map((m,i) =>
    h('option', { value: i, selected: m.provider === backup?.provider && m.modelId === backup?.modelId },
      [m.provider, m.modelId, m.baseUrl].filter(Boolean).join(' · '))));
  const thinking = h('select', { 'aria-label': t('backupThinking') }, ['auto','off','minimal','low','medium','high','xhigh','max']
    .map(level => h('option', { value:level, selected:level === backup?.thinkingLevel }, t(`thinking_${level}`))));
  const cap = h('input', { type:'number', min:0.01, step:0.01, max:10000, value:backup?.dailyBudgetUsd ?? 1 });
  const enabled = h('input', { type:'checkbox', checked:backup?.enabled });
  const cross = h('input', { type:'checkbox', checked:backup?.allowCrossProvider });
  const status = h('p', { role:'status' });
  const save = async (button, remove) => {
    const m = choices[Number(select.value)];
    button.disabled = true;
    try {
      const config = remove ? null : { provider:m.provider, modelId:m.modelId, baseUrl:m.baseUrl ?? null,
        thinkingLevel:thinking.value, enabled:enabled.checked, allowCrossProvider:cross.checked, dailyBudgetUsd:cap.valueAsNumber };
      const reply = await request('/app/api/settings/model/backup', { config });
      if (reply.status !== 200) throw new Error();
      settings.backup = reply.data.backup;
      if (remove) enabled.checked = cross.checked = false;
      status.textContent = remove ? t('backupDeleted') : t('backupSaved');
    } catch { status.textContent = t('backupFailed'); }
    finally { button.disabled = false; }
  };
  return h('details', { class:'backup-settings' }, h('summary', null, t('backupTitle')),
    h('p', null, t('backupHint')),
    choices.length ? select : t('backupVerify'), thinking, h('label', null, t('backupLimit'),cap),
    h('label', null,enabled,t('backupEnabled')), h('label',null,cross,t('backupCross')),
    h('button',{ type:'button',class:'button',disabled:!choices.length,onclick:e=>save(e.currentTarget,false) },t('backupSave')),
    h('button',{ type:'button',class:'button quiet',onclick:e=>save(e.currentTarget,true) },t('backupDelete')),status);
}
