import { h } from './dom.js';
import { t } from './i18n.js';
import { agentName } from './thread-resume-view.js';
import { helpButton, inlineStatus } from './ui-helpers.js';

// A row owns its request, edits and feedback for exactly one visit to the dialog.
export function agentRow(rows, deviceId, agent) {
  const key = JSON.stringify([deviceId, agent]);
  if (!rows.has(key)) rows.set(key, { id: 'agent-model-' + encodeURIComponent(key) });
  return rows.get(key);
}

export function agentModels(entries, machines, rows, ago, compact = false) {
  if (!entries.length) return null;
  return h('section', { class: 'settings-section agent-model-settings' },
    h('div', { class: 'agent-heading' },
      !compact && h('h3', null, t('agentModelsTitle')),
      t('agentNewSessions'), helpButton(t('agentModelsHelp'))),
    entries.map(entry => {
      const row = agentRow(rows, entry.deviceId, entry.agent);
      const { id, busy, draft } = row;
      const catalog = entry.catalog;
      const caps = catalog?.capabilities;
      const selectable = caps?.selection && caps.selection !== 'none';
      const online = machines.find(machine => machine.id === entry.deviceId)?.online ?? entry.online;
      const pi = entry.agent === 'pi';
      const local = (pi && catalog?.source === 'local-pi') || (entry.agent === 'codex' && catalog?.source === 'local-codex');
      const enumerated = pi || local || caps?.discovery === 'enumerated';
      const models = pi && !local ? [] : catalog?.models ?? [];
      const value = draft?.model ?? entry.model ?? '';
      const missing = value && !models.some(m => m.id === value);
      const disabled = !!busy || !selectable;
      const custom = (pi || local) && selectable && caps.customModelInput;
      const using = custom && draft?.useCustomModel;
      const time = local && catalog.discoveredAt != null ? new Date(catalog.discoveredAt).toLocaleString() : '';
      const cached = time && (!online || catalog.status !== 'ready');
      const detail = [
        !online && entry.lastSeen && t('lastSeen', { time: ago(entry.lastSeen) }),
        !selectable && t('agentModelUpgrade'),
        pi && !local && t('agentModelLocalUpgrade'),
        catalog?.status === 'unavailable' && !row.notice && t('agentModelDiscoveryUnavailable'),
        cached && t('agentModelCached', { time }),
        local && !models.length && catalog.status === 'ready' && t('agentNone'),
        local && catalog.truncated && t('agentModelTruncated'),
        row.notice && t(row.notice),
      ].filter(Boolean).join(' · ');
      const input = enumerated ? h('select', { id, name: 'model', disabled },
        h('option', { value: '', selected: !value }, t('agentModelFollow')),
        missing ? h('option', { value, selected: true }, value + ' · ' + t('agentModelNotListed')) : null,
        models.map(m => h('option', { value: m.id, selected: m.id === value }, local && m.name !== m.id ? m.name + ' (' + m.id + ')' : m.name)))
        : h('input', { id, name: 'model', value, maxlength: 256, autocomplete: 'off',
          placeholder: t('agentModelFollow'), list: id + '-suggestions', disabled });
      const badge = h('span', { class: 'custom-active', hidden: !using }, t('customActive'));
      const saveButton = h('button', { type: 'submit', class: 'button',
        disabled: !!busy || (selectable && !draft), dataset: { focus: id + '-save' } },
      t(selectable ? 'agentModelSave' : 'agentModelReset'));
      function edit(event) {
        const fields = event.currentTarget.elements;
        const next = { model: input.value, useCustomModel: !!fields.useCustomModel?.checked,
          customModel: fields.customModel?.value };
        if (event.target === input && fields.useCustomModel) {
          fields.useCustomModel.checked = next.useCustomModel = false;
        }
        badge.hidden = !next.useCustomModel;
        const original = entry.model ?? '';
        const initialCustom = models.some(m => m.id === original) ? '' : original;
        row.draft = next.model !== original || next.useCustomModel ||
          (fields.customModel && next.customModel !== initialCustom) ? next : null;
        if (selectable) saveButton.disabled = !!busy || !row.draft;
      }
      return h('form', { class: 'model-form agent-row', oninput: edit, onchange: edit,
        dataset: { agentModel: entry.agent, deviceId: entry.deviceId } },
        h('label', { for: id }, compact ? agentName(entry.agent) : entry.machineName + ' / ' + agentName(entry.agent)),
        h('span', { class: 'agent-state' }, badge, t(online ? 'online' : 'agentModelOffline')),
        custom || local ? h('details', { class: 'agent-model-advanced', dataset: { disclosure: id } },
          h('summary', { dataset: { focus: id + '-expand' } }, t(custom ? 'agentModelAdvanced' : 'agentDetails')),
          h('div', { class: 'agent-fields' },
            custom ? [
              h('label', null, h('input', { type: 'checkbox', name: 'useCustomModel', id: id + '-use', checked: using, disabled }), t(pi ? 'agentModelCustom' : 'agentModelCustomId')),
              h('input', { name: 'customModel', id: id + '-custom', 'aria-label': t(pi ? 'agentModelCustom' : 'agentModelCustomId'),
                value: draft?.customModel ?? (missing ? value : ''), maxlength: 256, autocomplete: 'off', placeholder: pi ? 'provider/id' : 'model-id', disabled }),
            ] : null,
            local ? t('agentModelDefault', { agent: agentName(entry.agent), model: catalog.defaultModel ?? t('agentModelUnknown') }) : null,
            time && !cached ? ' · ' + t('agentModelUpdated', { time }) : null)) : null,
        h('div', { class: 'agent-controls' }, input,
          !enumerated && h('datalist', { id: id + '-suggestions' }, models.map(m => h('option', { value: m.id }, m.name))),
          (pi || catalog?.refreshable) && h('button', { type: 'button', class: 'button quiet', disabled: !online || !catalog?.refreshable || !!busy,
            dataset: { action: 'agent-model-refresh', deviceId: entry.deviceId, agent: entry.agent, focus: id + '-refresh' } },
          t(busy === 'refresh' ? 'agentModelRefreshing' : 'agentModelRefresh')),
          selectable && entry.model && h('button', { type: 'button', class: 'button quiet', disabled: !!busy,
            dataset: { action: 'agent-model-reset', deviceId: entry.deviceId, agent: entry.agent, focus: id + '-reset' } },
          t(busy === 'reset' ? 'agentModelResetting' : 'agentModelResetShort')),
          saveButton),
        inlineStatus(detail, row.notice?.endsWith('Failed')));
    }));
}

export async function updateAgentModel(form, operation, rows, request, reload, redraw) {
  const { deviceId, agentModel: agent } = form.dataset;
  const row = agentRow(rows, deviceId, agent);
  if (row.busy) return;
  const refreshing = operation === 'refresh';
  const resetting = operation === 'reset';
  const payload = { deviceId, agent };
  if (resetting) {
    payload.model = null;
  } else if (!refreshing) {
    const fields = form.elements;
    const value = fields.useCustomModel?.checked ? fields.customModel.value : fields.model.value;
    payload.model = fields.model.disabled ? null : value.trim() || null;
  }
  const focus = document.activeElement?.dataset.focus;
  row.busy = operation;
  row.notice = null;
  redraw();
  const failed = refreshing ? 'agentModelRefreshFailed' : 'agentModelSaveFailed';
  try {
    const { status, data } = await request('/app/api/settings/agent-model' + (refreshing ? '/refresh' : ''), payload);
    const ok = status === 200 && (!refreshing || data?.ok);
    if (ok && !refreshing) row.draft = null;
    if (ok || refreshing) await reload();
    row.notice = ok ? (refreshing ? 'agentModelRefreshed' : resetting ? 'agentModelResetDone' : 'agentModelSaved') : failed;
  } catch { row.notice = failed; }
  finally {
    row.busy = null;
    redraw();
    if (focus?.startsWith(row.id) && (document.activeElement === document.body || document.activeElement?.id === 'dialog')) {
      const control = document.querySelector('[data-focus="' + CSS.escape(focus) + '"]');
      (control?.disabled ? document.getElementById(row.id) : control)?.focus({ preventScroll: true });
    }
  }
}
