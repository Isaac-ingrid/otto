import { h } from './dom.js';
import { t } from './i18n.js';

const option = (value, label) => h('option', { value }, label);
const field = (label, control) => h('label', null, t(label), control);
const button = (label, onclick) => h('button', { type: 'button', class: 'button quiet', onclick }, t(label));

function diagnostics(request) {
  const result = h('div', { 'aria-live': 'polite' });
  const preview = button('localPreview', async () => {
    preview.disabled = true;
    try {
      const { data } = await request('/app/api/diagnostics/bundle');
      const text = data?.preview;
      if (typeof text !== 'string') throw new Error();
      result.replaceChildren(h('pre', null, text), button('localDownload', () => {
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        h('a', { href: url, download: 'otto-diagnostics.json' }).click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }));
    } catch { result.textContent = t('localFailed'); }
    finally { preview.disabled = false; }
  });
  return h('div', null, preview, result);
}

export function localPanel({ machines, threadId, expanded, request, opened, settings }) {
  const online = machines.filter(m => m.online && !m.revoked && !m.draining);
  const repos = online.flatMap(m => m.repoPolicies.map(r => ({ m, r })));
  const repo = h('select', null, repos.map(({ m, r }, i) => option(i, m.name + ' / ' + r.name)));
  const agent = h('select');
  const slot = h('select');
  const task = h('textarea', { maxlength: 1200, hidden: true, 'aria-label': t('localTask'), placeholder: t('localTask') });
  const template = h('select', { onchange: () => { task.hidden = template.value !== 'custom_readonly'; } },
    option('inspect_recent_changes', t('localRecent')), option('inspect_repo_status', t('localStatus')),
    option('custom_readonly', t('localCustom')));
  const submit = h('button', { type: 'button', class: 'button primary' }, t(threadId ? 'localContinue' : 'localStart'));
  const notice = h('p', { role: 'status' });
  function slots() {
    const group = repos[repo.selectedIndex]?.m.accountGroups.find(g => g.agent === agent.value);
    slot.replaceChildren(option('', t('localAuto')), ...(group?.slots ?? []).map(s => option(s.slot, s.slot)));
    slot.disabled = !group;
  }
  function agents() {
    const choices = repos[repo.selectedIndex]?.m.readonlyAgents ?? [];
    agent.replaceChildren(...choices.map(a => option(a, a)));
    submit.disabled = !choices.length;
    notice.textContent = choices.length ? '' : t('localMissing');
    slots();
  }
  repo.onchange = agents;
  agent.onchange = slots;
  agents();
  let last, requestId;
  submit.onclick = async () => {
    if (!repos[repo.selectedIndex]) return;
    const { m, r } = repos[repo.selectedIndex];
    if (!task.hidden && !task.value.trim()) { task.focus(); return; }
    const body = {
      deviceId: m.id, repoId: r.repoId, agent: agent.value, mode: 'readonly',
      templateId: template.value, templateVersion: 1,
      ...(slot.value ? { slotId: slot.value } : {}), ...(threadId ? { threadId } : {}),
      ...(task.hidden ? {} : { taskText: task.value.trim() }),
    };
    if (last !== JSON.stringify(body)) { requestId = crypto.randomUUID(); last = JSON.stringify(body); }
    for (const control of [repo, agent, slot, template, task, submit]) control.disabled = true;
    notice.textContent = t('localPending');
    try {
      const { status, data } = await request('/app/api/delegations/readonly', { ...body, requestId });
      if (status !== 202) {
        if (status < 500) last = null;
        notice.textContent = t('localFailed') + ' ' + (data?.reason ?? data?.error ?? '');
        return;
      }
      notice.textContent = t('localSent');
      last = null;
      await opened(data.threadId);
    } catch { notice.textContent = t('localFailed'); }
    finally {
      for (const control of [repo, agent, template, task]) control.disabled = false;
      submit.disabled = !agent.options.length;
      slot.disabled = slot.options.length === 1;
    }
  };
  return h('details', { class: 'local-panel', open: expanded },
    h('summary', null, t('localTitle')),
    h('p', null, t('localLayers')),
    h('p', null, online.map(m => m.name + ' · ' + m.agents.join(', ')).join(' / ') || t('localConnect')),
    h('div', { class: 'local-fields' }, field('localRepo', repo), field('localAgent', agent),
      field('localSlot', slot), field('localCheck', template)),
    task, notice,
    h('div', { class: 'local-actions' }, submit, button('machines', () => settings('machines')),
      button('setupModelAction', () => settings('account'))),
    h('p', null, t('localSleep')), diagnostics(request));
}
