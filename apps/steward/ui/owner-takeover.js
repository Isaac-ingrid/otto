import { confirmModal } from './ui-helpers.js';
import { h } from './dom.js';
import { t } from './i18n.js';

export function addTakeoverReminders(snapshot) {
  for (const thread of snapshot.threads) {
    const head = thread.takeover?.reminder;
    if (head) snapshot.attention.unshift({
      id: 'owner:' + thread.takeover.takeoverId, threadId: thread.id, projectId: thread.projectId,
      takeover: true, kind: 'question', title: thread.title, body: [t('takeReady')], buttons: [],
    });
  }
}

export function takeoverPanel(thread, { request, refresh, uuid, toast, select, authenticated }, reminder = false) {
  if (!thread || !authenticated()) return null;
  const c = thread.takeover;
  const sources = thread.workers.filter(w => w.canTakeOver);
  if (!c && !sources.length) return null;
  const worker = thread.workers.find(w => w.id === c?.workerId);
  const content = h('div', { class: 'takeover-detail' });
  const pr = h('input', { type: 'url', placeholder: t('takePr'), 'aria-label': t('takePr') });
  let busy = false;
  const action = (label, name, source, danger = false) => h('button', {
    type: 'button', class: danger ? 'button quiet danger' : 'button quiet', dataset: { takeover: name },
    onclick: async event => {
      if (!authenticated() || busy) return;
      const button = event.currentTarget;
      const releasing = name === 'return' || name === 'abandon';
      if (name === 'prepare' && matchMedia('(max-width: 650px)').matches &&
          !await confirmModal(t('activityConfirm', { action: label }))) return;
      if (releasing && !await confirmModal(t(name === 'return' ? 'takeConfirm' : 'takeDiscard'), { danger: name === 'abandon' })) return;
      busy = true;
      button.disabled = true;
      try {
        const field = ['brief','path'].includes(name) ? name : null;
        const { status, data } = await request(`/app/api/threads/${encodeURIComponent(thread.id)}/takeover`, {
          id: uuid(), action: field ? 'detail' : name,
          ...(source ? { workerId: source.id } : { takeoverId: c.takeoverId }),
          ...(releasing ? { confirmed: true } : {}),
          ...(name === 'return' && pr.value.trim() ? { pr: pr.value.trim() } : {}),
          ...(['continue','later'].includes(name) ? { head: c.reminder } : {}),
        });
        if (!authenticated()) return;
        if (status >= 400 || !data) {
          toast(t('takeBlocked') + ' ' + (data?.error || ''));
        } else if (field) {
          if (!button.isConnected) return;
          content.replaceChildren(h('pre', null, data[field]));
          await navigator.clipboard.writeText(data[field]);
          toast(t('takeCopied'));
          return;
        }
        await refresh();
      } catch { toast(t('takeBlocked')); }
      finally { button.disabled = false; busy = false; }
    },
  }, label);
  const actions = (...children) => h('div', { class: 'takeover-actions' }, ...children);
  if (reminder) return !c?.reminder ? null : h('article', { class: 'takeover-card' },
    h('button', { type:'button', class:'context-link', onclick: () => select(thread.id) }, thread.title),
    h('p', null, t('takeReady')), h('code', null, c.branch + ' · ' + c.reminder.slice(0,12)),
    actions(action(t('takeReturn'),'return'),action(t('takeLater'),'later'),action(t('takeContinue'),'continue')));
  return h('section', { class:'context-section owner-takeover' },
    h('h3', {class:'section-title'}, t('takeTitle')),
    c ? h('div', null, h('strong', {dataset:{ takeoverStatus:c.status }}, t('take' + c.status)),
      h('p', null, worker?.machine || c.deviceId, ' · ', c.branch),
      c.returnHead ? h('code',null,c.returnHead) : null,
      c.syncError ? h('div',null,t('takeWait'),action(t('takeSync'),'reconcile')) : null,
      c.error ? h('p',{role:'alert'},t('takeBlocked') + ' ' + c.error) : null,
      c.reviewPending ? h('p',null,t('takePending')) : null) : null,
    !thread.frozen ? sources.map(source => actions(action(t('takeStart') + ' · ' + source.machine + ' · ' + source.branch,'prepare',source))) : null,
    c?.status === 'ACTIVE' ? h('div', null,
      h('p',null,t('takeHint')),
      actions(action(t('takeBrief'),'brief'),action(t('takePath'),'path')),content,pr,
      actions(action(t('takeReturn'),'return'),action(t('takeAbandon'),'abandon',null,true)),
      actions(action(t(c.enabled ? 'takeDisable' : 'takeEnable'),c.enabled ? 'disable' : 'enable')))
      : c?.canCancel ? action(t('takeAbandon'),'abandon',null,true)
      : thread.frozen ? h('div',null,h('p',null,t('takeWait')),action(t('takeSync'),'reconcile')) : null);
}
