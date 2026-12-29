import { h } from './dom.js';
import { t, tOr } from './i18n.js';
import { GATE_STATUS_KEYS, reportedDone } from './model.js';
import { waitLabels, isBlocking } from './activity-view.js';
import { formatThreadDepTooltip } from './projects-view.js';

export const agentName = (agent) => ({ pi: 'pi', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', agentica: 'Agentica' }[agent] ?? agent);

export function createThreadResumeView({ state, stateLabel, cap, openDetails }) {
  const phoneMedia = matchMedia('(max-width: 650px)');

  function workerStatus(worker) {
    return reportedDone(worker) ? t('workerReported') : tOr(`worker${cap(worker.state)}`, worker.state);
  }

  function waitingLabels(waits) {
    return [...new Set(waits.map(w => t(waitLabels[w.kind] ?? 'resumeUnknown')))].join(' · ');
  }

  function inspectorGoal(goal, threadId) {
    if (!goal || (goal.length <= 60 && !/[\r\n]/.test(goal))) return goal;
    const prior = document.querySelector('#context-panel .resume-goal');
    return h('details', { class: 'resume-goal', dataset: { threadId }, open: prior?.dataset.threadId === threadId && prior.open },
      h('summary', { dataset: { focus: 'goal:' + threadId } },
        h('span', { class: 'activity-preview' }, goal),
        h('span', { class: 'when-closed' }, t('goalExpand')),
        h('span', { class: 'when-open' }, t('goalCollapse'))),
      h('div', null, goal));
  }

  function inspectorFold(field, text, threadId) {
    if (!text || (text.length <= 60 && !/[\r\n]/.test(text))) return text;
    const prior = document.querySelector(`#context-panel .resume-fold[data-field="${field}"]`);
    return h('details', {
      class: 'resume-fold',
      dataset: { threadId, field },
      open: prior?.dataset.threadId === threadId && prior.open,
    },
    h('summary', { dataset: { focus: `resume-fold:${field}:${threadId}` } },
      h('span', { class: 'activity-preview' }, text),
      h('span', { class: 'when-closed' }, t('fieldExpand')),
      h('span', { class: 'when-open' }, t('fieldCollapse'))),
    h('div', { class: 'resume-fold-body' }, text));
  }

  function resumeNode(facts, threadId, collapsible = false) {
    if (!facts) return null;
    const worker = facts.worker;
    const workerTag = worker ? `${agentName(worker.agent)} · ${workerStatus(worker)}` : '';
    const current = [facts.summary, workerTag].filter(Boolean).join(' · ');
    const inspectorCurrent = !facts.summary
      ? (workerTag || t('resumeUnknown'))
      : facts.summary.length <= 60 && !/[\r\n]/.test(facts.summary)
        ? current
        : [inspectorFold('resumeCurrent', facts.summary, threadId), workerTag ? h('div', { class: 'resume-fold-meta' }, workerTag) : null];
    const evidence = [];
    if (facts.artifacts.length) evidence.push(t('resumeArtifacts', { count: facts.artifacts.length }));
    if (worker) {
      const gate = GATE_STATUS_KEYS[worker.gateStatus];
      const scope = [worker.changed != null && t('resumeChanges', { count: worker.changed }),
        gate ? t(gate) : t('resumeUnverified')].filter(Boolean).join(' · ');
      evidence.push(`${agentName(worker.agent)} · ${scope}`);
    }
    const rows = [
      ['goal', collapsible ? facts.goal : inspectorGoal(facts.goal, threadId)],
      ['resumeCurrent', collapsible ? (current || t('resumeUnknown')) : inspectorCurrent],
      ['resumeEvidence', evidence.join(' · ') || t('resumeUnknown')],
      ['activityOn', waitingLabels(facts.waits)],
      ['activityNext', collapsible ? facts.next : inspectorFold('activityNext', facts.next, threadId)],
      ['activityDone', collapsible ? facts.done : inspectorFold('activityDone', facts.done, threadId)],
    ];
    const list = h('dl', { class: 'resume-facts' }, rows.filter(([, value]) => value).map(([key, value]) =>
      [h('dt', null, t(key)), h('dd', null, value)]));
    if (!collapsible) return h('div', { class: 'resume-card' }, list);
    const prior = document.querySelector('#thread-resume details[data-resume]');
    const open = prior?.dataset.resume === threadId ? prior.open : !phoneMedia.matches;
    return h('details', { class: 'resume-card', open, dataset: { resume: threadId } },
      h('summary', { dataset: { focus: 'resume:' + threadId } }, t('threadResume'),
        h('span', null, current || facts.goal || facts.next || facts.done || waitingLabels(facts.waits) || evidence.join(' · '))), list);
  }

  function renderContextStrip(thread, role, project, failed) {
    const strip = document.querySelector('#context-strip');
    const scope = JSON.stringify([thread?.id, role?.roleId, project?.projectId]);
    if (strip.dataset.scope !== scope) {
      strip.open = false;
      strip.dataset.scope = scope;
    }
    const waits = thread?.workflow?.waitingOn ?? [];
    const fanout = (thread?.fanouts?.committees?.length ?? 0) + (thread?.fanouts?.parallelGroups?.length ?? 0);
    const brief = [
      waits.length && waitingLabels(waits),
      role && `@${role.slug} · ${tOr('roleStatus_' + role.status, role.status)}`,
      role?.pendingSuggestions && `${t('roleSuggestionsTitle')} · ${role.pendingSuggestions}`,
      fanout && t('contextFanout', { count: fanout }),
      project && `#${project.slug}`,
      thread && stateLabel(thread.archived ? 'archived' : thread.state),
      t('contextMore'),
    ].filter(Boolean).join(' · ');
    document.querySelector('#context-brief').textContent = brief;
    document.querySelector('#context-brief').title = brief;
    const blocking = state.snapshot.attention.filter(card => isBlocking(card) && !card.takeover &&
      (thread ? card.threadId === thread.id : role ? card.roleId === role.roleId : !card.threadId && !card.roleId));
    const alerts = document.querySelector('#thread-alerts');
    const reveal = selector => {
      openDetails();
      document.querySelector(selector)?.scrollIntoView({ block: 'nearest' });
    };
    const occupation = thread?.takeover?.status;
    const issues = [
      failed && h('button', { class: 'failed', dataset: { retry: failed.id.slice('user:web:'.length) } }, t('sendFailed'), ' · ', t('retry')),
      thread?.frozen && h('button', { onclick: () => reveal('#context-panel .owner-takeover') },
        [t('contextFrozen'), occupation && t(`take${occupation}`)].filter(Boolean).join(' · ')),
      thread?.depStatus === 'blocked' && h('button', { onclick: () => reveal('#context-panel .thread-deps-section'), title: formatThreadDepTooltip(thread) }, t('depBadgeBlocked')),
      blocking.length && h('button', { dataset: { action: 'attention' } }, t('contextBlocking', { count: blocking.length })),
    ].filter(Boolean);
    alerts.hidden = !issues.length;
    alerts.replaceChildren(...issues);
  }

  return { renderContextStrip, resumeNode, workerStatus };
}
