import { h } from './dom.js';
import { t, localeTag } from './i18n.js';

const kinds = ['pr', 'stuck', 'repo', 'progress'];
const states = ['active', 'paused', 'dead', 'observed', 'offline', 'unconfigured', 'stale', 'error',
  'success', 'failure', 'running', 'idle', 'waiting', 'merged', 'closed', 'recovered', 'unreviewed5d', 'stalled7d'];
export const WATCH_KEYS = [...kinds.map(key => 'iw_' + key), ...kinds.map(key => 'iwRead_' + key),
  ...states.map(key => 'iw_' + key)];
const label = key => t(`iw_${key}`);
const date = at => at == null ? '—' : new Date(at).toLocaleString(localeTag());

// Only a local, editable suggestion. No provenance, request, action or queue.
export function fillWatchDraft(ask, fill) {
  if (typeof ask === 'string' && ask.trim()) fill(ask);
}

export function createWatchPane({ request, refreshWorkspace, getSnapshot, fillInspectionDraft, touch, openRole }) {
  let form = null;
  let card = null;
  let busy = false;
  let error = false;

  async function submit(payload) {
    if (busy) return;
    busy = true;
    error = false;
    touch();
    try {
      const { status, data } = await request('/app/api/intent-watches', payload);
      if (status !== 200) { error = true; return; }
      card = data.boundary ? data : null;
      if (!card) { form = null; await refreshWorkspace(); }
    } catch { error = true; }
    finally { busy = false; touch(); }
  }

  function button(key, onclick, primary = false) {
    return h('button', { type: 'button', class: primary ? 'button primary' : 'button quiet', disabled: busy, onclick }, t(key));
  }
  function edit(w) {
    card = null;
    error = false;
    form = w ? { ...w.boundary, replaceId: w.watchId }
      : { intent: 'pr', target: '', zone: Intl.DateTimeFormat().resolvedOptions().timeZone, roleId: null };
    touch();
  }
  function cancel() { form = null; error = false; card = null; touch(); }
  function field(key, name, options) {
    const oninput = e => { form[name] = e.target.value; };
    return h('label', {}, t(key), options
      ? h('select', { name, onchange: e => {
        oninput(e);
        if (name === 'intent' || name === 'deviceId') {
          form.target = ''; form.probe = null;
          if (name === 'intent') form.deviceId = null;
          touch();
        }
      } }, h('option', { value: '' }, '—'),
      options.map(([value, title]) => h('option', { value, selected: form[name] === value }, title)))
      : h('input', { name, value: form[name], oninput, autocomplete: 'off' }));
  }
  function editor(s) {
    const { intent } = form;
    const machines = (s.machines ?? []).filter(m => !m.revoked && m.approvedProbes?.length);
    const machine = machines.find(m => m.id === form.deviceId);
    const options = intent === 'progress' ? (s.projects ?? []).map(p => [p.projectId, p.name])
      : intent === 'stuck' ? (s.threads ?? []).map(th => [th.id, th.title])
      : intent === 'repo' ? (machine?.repoPolicies ?? []).map(r => [r.repoId, r.name]) : null;
    return h('div', { class: 'iw-card' },
      field('iwIntent', 'intent', kinds.map(k => [k, label(k)])),
      intent === 'repo' ? [
        field('iwMachine', 'deviceId', machines.map(m => [m.id, m.name])),
        field('iwProbe', 'probe', (machine?.approvedProbes ?? []).map(p => [p, p])),
      ] : null,
      field(intent === 'pr' ? 'iwURL' : 'iwTarget', 'target', options),
      field('iwZone', 'zone'),
      field('iwRole', 'roleId', (s.roles ?? []).filter(r => r.status === 'active').map(r => [r.roleId, r.name])),
      h('div', {}, button('iwPreview', () => {
        const { target, zone, roleId, probe, deviceId, replaceId } = form;
        void submit({ action: 'preview', intent, target: target.trim(), zone, roleId: roleId || null,
          probe: probe || null, deviceId: deviceId || null, replaceId });
      }, true), button('iwCancel', cancel)));
  }
  function confirm() {
    const b = card.boundary;
    return h('article', { class: 'iw-card', id: 'watch-confirm' },
      h('strong', {}, label(b.intent)),
      h('code', {}, [b.target, b.deviceId, b.probe, b.roleId].filter(Boolean).join(' · ')),
      h('div', {}, t(`iwRead_${b.intent}`)),
      h('div', {}, t(b.dailyHour == null ? 'iwInterval' : 'iwDaily'), ' · ', b.zone),
      h('div', {}, t('iwBudget')), h('div', {}, t('iwDeny')), h('div', {}, t('iwManage')),
      b.replaces ? h('div', {}, t('iwReplace'), ' ', b.replaces.watchId) : null,
      h('div', {}, button('iwConfirm', () => void submit({ action: 'confirm', watchId: card.watchId }), true),
        button('iwCancel', cancel)));
  }
  function finding(item, s) {
    const { threadId, subjectKey } = item;
    const frozen = threadId && s.threads?.some(th => th.id === threadId && th.frozen);
    const ask = t('iwAsk', { target: subjectKey });
    return h('div', { class: 'iw-card' },
      h('strong', {}, item.issueKey ? label(item.issueKey) : item.title),
      h('div', {}, item.rationale),
      h('div', {}, item.members?.map(m => h('button', {
        type: 'button', class: 'button quiet', onclick: () => openRole(m.roleId),
      }, s.roles?.find(r => r.roleId === m.roleId)?.name ?? m.roleId)),
      !frozen && item.inspection !== false ? button('iwFill', () =>
        fillWatchDraft(ask, text => fillInspectionDraft(threadId, text))) : null));
  }
  return () => {
    const s = getSnapshot?.() ?? {};
    return h('section', { class: 'cp-section', id: 'intent-watches' },
      h('h3', { class: 'cp-section-title' }, t('iwTitle')),
      error ? h('p', { role: 'alert', class: 'cp-error' }, t('iwError')) : null,
      card ? confirm() : form ? editor(s) : button('iwNew', () => edit(null)),
      (s.intentWatches ?? []).map(w => {
        const { watchId, observation: o, boundary: b } = w;
        return h('article', { class: 'iw-card' },
          h('strong', {}, label(b.intent), ' · ', label(w.status)),
          h('code', {}, [b.target, b.deviceId, b.probe, b.roleId].filter(Boolean).join(' · ')),
          h('div', {}, o ? label(o.observationState) : t('iwPending'), ' · ', date(o?.observedAt)),
          h('div', {}, t('iwLast'), ' ', date(o?.lastSuccessfulAt), w.conclusion ? ' · ' + label(w.conclusion) : ''),
          w.report ? finding(w.report, s) : null,
          !form ? h('div', {},
            w.status === 'active' ? button('iwPause', () => void submit({ action: 'pause', watchId })) : null,
            button('iwEdit', () => edit(w)),
            button('iwRevoke', () => void submit({ action: 'revoke', watchId }))) : null);
      }),
      s.ownerFindings?.length ? h('h3', { class: 'cp-section-title' }, t('iwFindings')) : null,
      (s.ownerFindings ?? []).map(item => finding(item, s)));
  };
}
