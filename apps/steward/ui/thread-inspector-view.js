import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';
import { reportedDone } from './model.js';

export function workerOutcome(worker) {
  if (!worker.outcome || reportedDone(worker)) return '';
  const code = worker.outcome.replace(/^settled:/, '');
  return tOr(`outcome_${code}`, tOr(`outcome_${code.split(':')[0]}`, t('outcome_unknown')));
}

// Reopen before focus restoration. A draft or pending confirmation can also
// open a previously closed disclosure. Never carry state to another thread.
export function replaceContext(panel, sections, sameThread) {
  const opened = sameThread && new Set([...panel.querySelectorAll('details[open][data-disclosure]')]
    .map(item => item.dataset.disclosure));
  panel.replaceChildren(...sections.filter(Boolean));
  if (opened?.size) {
    for (const item of panel.querySelectorAll('details[data-disclosure]')) {
      if (opened.has(item.dataset.disclosure)) item.open = true;
    }
  }
}

function quota(budget) {
  return budget ? h('p', { class: 'handoff-quota' },
    t('autoHandoffBudgetBadge', { remaining: budget.remaining24h, limit: budget.limit24h })) : null;
}

export function threadAutoHandoffSection(thread, ago) {
  const entries = thread.autoHandoffs;
  if (!entries?.length) return null;
  return h('section', { class: 'context-section auto-handoff-history' },
    h('h3', { class: 'section-title' }, t('autoHandoffHistoryTitle')),
    quota(thread.autoHandoffBudget),
    h('div', { class: 'auto-handoff-list' }, entries.map((entry) => {
      const fromLabel = entry.fromAccount ? `${entry.fromAgent ?? '?'}@${entry.fromAccount}` : (entry.fromAgent ?? '?');
      const toLabel = entry.toAccount ? `${entry.toAgent ?? '?'}@${entry.toAccount}` : (entry.toAgent ?? '?');
      const tierLabel = entry.tier || 'A';
      return h('div', { class: 'worker-facts' },
        h('strong', null, t('autoHandoffLogItem', { tier: tierLabel, from: fromLabel, to: toLabel })),
        entry.reasonText ? ` · ${entry.reasonText}` : '',
        entry.ts ? h('small', null, ` · ${ago(entry.ts)}`) : null);
    })));
}

export function executionSections({
  thread, state, ago, badge, workers, artifacts, takeover, plans, dependencies, council, stops, hasActive,
}) {
  const archiving = state.archivingThreads.has(thread.id);
  const rotating = state.rotatingSessions.has(`t:${thread.id}`);
  const history = threadAutoHandoffSection(thread, ago);
  const outputs = [stops, takeover, artifacts, plans, ...workers, dependencies.summary, history].filter(Boolean);
  const draft = state.threadDepDrafts.get(thread.id);
  const editing = draft && (draft.busy || draft.error || draft.dependsOnThreadId || draft.prUrl || draft.satisfyOn !== 'report_done');
  const key = 'more:' + thread.id;
  return [
    outputs.length ? h('section', { class: 'inspector-section inspector-outputs' },
      h('h2', { class: 'section-title' }, t('inspectorWorkers'), badge), outputs) : null,
    h('details', {
      class: 'inspector-section inspector-more',
      dataset: { disclosure: key },
      open: Boolean(archiving || rotating || editing || council?.open),
    },
    h('summary', { dataset: { focus: key } }, t('inspectorMore')),
    h('div', { class: 'thread-archive-actions' },
      !thread.archived ? h('button', {
        type: 'button',
        class: 'button quiet',
        disabled: rotating ? true : null,
        dataset: { action: 'rotate-thread-session', thread: thread.id, focus: `rotate-session:${thread.id}` },
      }, rotating
        ? t('rotateSessionBusy')
        : t('rotateSessionBtn', { gen: thread.sessionGeneration ?? 1 })) : null,
      h('button', {
        type: 'button', class: 'button quiet',
        disabled: thread.deletion || thread.frozen || archiving || (!thread.archived && hasActive) ? true : null,
        title: thread.deletion ? t('cleanup_deleting') : (!thread.archived && hasActive ? t('archiveActiveHint') : null),
        dataset: { action: thread.archived ? 'unarchive-thread' : 'archive-thread', thread: thread.id, focus: `archive:${thread.id}` },
      }, icon('archive'), t(thread.archived ? (archiving ? 'unarchivingThread' : 'unarchiveThread') : (archiving ? 'archivingThread' : 'archiveThread'))),
      h('button', {
        type: 'button', class: 'button danger',
        disabled: !thread.deletion && (thread.frozen || archiving || hasActive) ? true : null,
        title: thread.frozen ? t('cleanup_takeover') : hasActive ? t('cleanup_running') : null,
        dataset: { action: 'delete-thread', thread: thread.id, focus: 'delete:' + thread.id },
      }, t(thread.deletion ? 'deleteResume' : 'deleteMenu'))),
    council,
    dependencies.controls,
    !history && quota(thread.autoHandoffBudget)),
  ];
}
