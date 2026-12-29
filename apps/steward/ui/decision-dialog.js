import { confirmModal } from './ui-helpers.js';
import { h, icon } from './dom.js';
import { getLocale, t } from './i18n.js';
import { decisionVersion, followUpId, liveDecision } from './activity-view.js';
import { renderRoleSuggestionsStrip } from './roles-view.js';

export function createDecisionDialog({
  decisionDialog, state, request, go, toast, undoWindow, decideRoleSuggestion, preservingFocus, activityCard, viewFollowUp,
}) {
  let reviewed = null;
  function reviewDecision(item) {
    reviewed = { id: item.id, source: item, version: decisionVersion(item) };
    const close = h('button', { class: 'icon-button', 'aria-label': t('close'),
      onclick: () => decisionDialog.close() }, icon('close'));
    decisionDialog.replaceChildren(h('header', { class: 'dialog-header' },
      h('h2', null, t('activityDecide')), close),
      h('div', { role: 'alert', class: 'decision-warning' }), h('div', { class: 'decision-full' }));
    if (item.id.startsWith('roleurgent:')) void loadDecisionSuggestion(reviewed, item);
    syncDecision();
    decisionDialog.showModal();
    decisionDialog.scrollTop = 0;
  }

  decisionDialog.addEventListener('close', () => {
    if (decisionDialog.open) return;
    const id = reviewed?.id;
    reviewed?.controller?.abort();
    reviewed = null;
    decisionDialog.replaceChildren();
    if (id) document.querySelector('#activity-view').querySelector('[data-focus="' + CSS.escape('review:' + id) + '"]')?.focus({ preventScroll: true });
  });

  // Urgent notifications may be clipped by the channel. Resolve the exact
  // suggestion and reuse the Role view's target-bound controls for full plans.
  async function loadDecisionSuggestion(review, item) {
    review.controller?.abort();
    const controller = new AbortController();
    review.controller = controller;
    const body = decisionDialog.querySelector('.decision-full');
    body.replaceChildren(t('settingsLoading'));
    try {
      const { status, data } = await request('/app/api/roles', undefined, 'GET', controller.signal);
      if (controller.signal.aborted || review !== reviewed || review.stale) return;
      if (status !== 200) throw new Error();
      const suggestion = data.suggestionsByRole[item.roleId]?.find(s =>
        'roleurgent:' + s.suggestionId + ':' + s.createdAt === item.id && s.status === 'pending');
      const role = data.roles.find(r => r.roleId === item.roleId);
      if (!suggestion || !role || !liveDecision(state.snapshot, item.id, review.version)) {
        review.stale = true;
        syncDecision();
        return;
      }
      const plan = suggestion.proposedAction;
      const prompts = plan?.kind === 'launch_plan' ? plan.legs.map(leg =>
        h('section', null, h('strong', null, leg.legId), h('p', null, leg.prompt))) : [];
      const controls = renderRoleSuggestionsStrip({
        role, suggestions: [suggestion], busyKey: state.roleSugBusy, selectedRepos: state.depReadySelections,
        onSelectRepo: (id, val) => {
          state.depReadySelections.set(id, val);
          void loadDecisionSuggestion(review, item);
        },
        onRefresh: () => loadDecisionSuggestion(review, item),
        onOpenThread: thread => go({ thread }),
        onDecide: async (rid, sid, action, createdAt, extra) => {
          const current = () => !review.stale && liveDecision(state.snapshot, item.id, review.version);
          if (!current() || reviewed !== review) return;
          const lowRisk = action === 'dismiss' || action === 'snooze';
          if (!lowRisk) {
            const label = action === 'restamp' ? t('sugRestampBtn') : t('roleSugApproveBtn');
            if (!await confirmModal(t('activityConfirm', { action: suggestion.title + ' · ' + label }))) return;
          }
          if (reviewed !== review) return;
          const commit = () => current() ? decideRoleSuggestion(rid, sid, action, createdAt, extra) : toast(t('activityStale'));
          decisionDialog.close();
          undoWindow.cancel();
          return lowRisk ? undoWindow.stage(commit) : commit();
        },
      });
      body.replaceChildren(...prompts, controls);
    } catch {
      if (controller.signal.aborted || review !== reviewed || review.stale) return;
      body.replaceChildren(t('actionFailed'), h('button', { class: 'button',
        onclick: () => loadDecisionSuggestion(review, item) }, t('retry')));
    }
  }

  // Keep the original version even if a later snapshot reuses the same card id.
  function syncDecision() {
    if (!reviewed) return;
    const item = liveDecision(state.snapshot, reviewed.id, reviewed.version);
    const body = decisionDialog.querySelector('.decision-full');
    if (!item || reviewed.stale) {
      reviewed.stale = true;
      reviewed.controller?.abort();
      const warning = decisionDialog.querySelector('.decision-warning');
      const target = followUpId(state.snapshot, reviewed.source);
      if (target) {
        const threadId = reviewed.source.threadId;
        warning.replaceChildren(h('span', null, t('cardNewFollowUp')), h('button', {
          type: 'button', class: 'button quiet', onclick: () => {
            decisionDialog.close();
            viewFollowUp(target, threadId);
          },
        }, t('cardViewFollowUp')));
      } else warning.textContent = t('activityStale');
      for (const control of body.querySelectorAll('button, input, select, textarea')) control.disabled = true;
      body.inert = true;
      return;
    }
    if (reviewed.controller) return;
    const signature = JSON.stringify([getLocale(), state.busyCards.has(item.id), state.depReadySelections.get(item.id),
      state.openCardFrames.has(item.id), state.cardSelections.get(item.id), state.cardAnnotations.get(item.id)]);
    if (signature !== reviewed.signature) {
      reviewed.signature = signature;
      preservingFocus(body, () => body.replaceChildren(activityCard(item)));
    }
  }

  return { reviewDecision, syncDecision, currentDecision: () => reviewed };
}
