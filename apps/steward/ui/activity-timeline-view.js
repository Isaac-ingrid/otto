import { h } from './dom.js';
import { activityPreview } from './format.js';
import { t, tOr } from './i18n.js';

const RECENT = 3;

function entriesFor(snapshot, thread, project) {
  if (thread) return thread.timeline;
  return project ? snapshot.activity.filter(entry => entry.projectId === project.projectId) : snapshot.activity;
}

function activityItem(entry, thread, expanded, ago, urlFor, observe) {
  const id = String(entry.id);
  const skills = entry.skills ?? [];
  const preview = activityPreview(entry, t('activityCode'));
  const meta = h('span', { class: 'activity-meta' },
    h('span', { class: 'timeline-kind' }, tOr('kind_' + entry.kind, entry.kind)),
    h('time', null, ago(entry.at)),
    skills.length ? h('span', { class: 'activity-skills' },
      t(skills.length === 1 ? 'activitySkillOne' : 'activitySkills', { count: skills.length })) : null);
  const excerpt = h('span', { class: 'activity-preview' }, preview);
  const details = () => h('details', { class: 'activity-detail', open: expanded.has(id) },
    h('summary', { dataset: { focus: 'activity:' + id } }, meta, excerpt),
    h('div', { class: 'activity-full' }, entry.text),
    skills.length ? h('div', { class: 'skill-pill-row' }, skills.map(skill =>
      h('code', { class: 'skill-sha-pill' }, skill.slug + '@' + String(skill.sha256 ?? '').slice(0, 7)))) : null);
  const expandable = preview !== entry.text || skills.length;
  const body = expandable ? details() : h('div', null, meta, excerpt);
  if (!expandable) observe(excerpt, () => body.replaceWith(details()));
  return h('div', { class: 'activity-item', tabindex: -1, dataset: { timelineId: id, focus: 'event:' + id } },
    body,
    thread ? h('a', { class: 'timeline-thread-link', href: urlFor(thread.id, null),
      dataset: { nav: thread.id, focus: 'timeline-thread-link:' + id } },
      h('span', null, thread.title), h('span', { 'aria-hidden': 'true' }, '→')) : null);
}

/** Page-local state. A single ledger event can occur in three independent views. */
export function createActivityTimeline({ ago, urlFor }) {
  const activityExpanded = new Map();
  const activityHistoryOpen = new Set();
  // A short verbatim excerpt can still wrap past two lines with wide glyphs
  // or larger fonts. Offer disclosure only if layout actually clips it.
  const checkOverflow = new WeakMap();
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(records => {
    for (const { target } of records) {
      if (target.isConnected && target.clientHeight && target.scrollHeight > target.clientHeight + 1) {
        observer.unobserve(target);
        checkOverflow.get(target)?.();
      }
    }
  });

  function observe(excerpt, expand) {
    checkOverflow.set(excerpt, expand);
    observer?.observe(excerpt);
  }

  // Drop keys evicted by a new snapshot, including inactive scopes.
  function prune(snapshot, threads) {
    for (const [key, ids] of activityExpanded) {
      const rows = key.startsWith('thread:') ? threads.get(key.slice(7))?.timeline ?? []
        : snapshot.activity.filter(row => key === 'all' || key === 'project:' + row.projectId);
      const loaded = new Set(rows.map(row => String(row.id)));
      for (const id of ids) if (!loaded.has(id)) ids.delete(id);
      if (rows.length <= RECENT) activityHistoryOpen.delete(key);
      if (!rows.length || (!ids.size && !activityHistoryOpen.has(key))) activityExpanded.delete(key);
    }
  }

  // Read native state synchronously before replacement, even on the way to a
  // Role panel. A socket frame can arrive before a queued toggle is delivered.
  function remember(panel) {
    observer?.disconnect();
    const prior = panel.querySelector('.activity-timeline');
    if (prior) {
      const key = prior.dataset.activityScope;
      const open = prior.querySelectorAll('.activity-detail[open]');
      activityExpanded.set(key, new Set([...open].map(node => node.closest('.activity-item').dataset.timelineId)));
      if (prior.querySelector('.activity-history[open]')) activityHistoryOpen.add(key);
      else activityHistoryOpen.delete(key);
    }
  }

  function render(snapshot, thread, project, panel, revealId) {
    const scope = thread ? 'thread:' + thread.id : project ? 'project:' + project.projectId : 'all';
    const entries = entriesFor(snapshot, thread, project).slice().reverse();
    const earlier = entries.slice(RECENT);
    const threads = new Map(snapshot.threads.map(row => [row.id, row]));
    prune(snapshot, threads);
    const expanded = activityExpanded.get(scope) ?? new Set();
    activityExpanded.set(scope, expanded);
    const target = revealId == null ? -1 : entries.findIndex(row => String(row.id) === String(revealId));
    if (target >= 0) expanded.add(String(revealId));
    // Only reopen a closed history when a *recent* item moves into it.
    // Manually closing history leaves its nested disclosures intact.
    const prior = panel?.querySelector('.activity-timeline');
    const moved = prior?.dataset.activityScope === scope &&
      [...prior.querySelectorAll(':scope > .activity-item')].some(item =>
        (item.querySelector('details[open]') || item.matches(':focus-within')) &&
        earlier.some(row => String(row.id) === item.dataset.timelineId));
    if (target >= RECENT || moved) activityHistoryOpen.add(scope);

    const item = row => activityItem(row, !thread && threads.get(row.threadId), expanded, ago, urlFor, observe);
    return h('section', { class: 'activity-timeline ' + (thread ? 'inspector-section' : 'context-section'),
      dataset: { activityScope: scope } },
    h(thread ? 'h2' : 'h3', { class: 'section-title' }, t('recentActivity'),
      h('span', { class: 'activity-count' }, t('activityLoaded', { count: entries.length }))),
    entries.length ? entries.slice(0, RECENT).map(item) : h('p', { class: 'muted-copy' }, t(thread ? 'noTimeline' : 'noActivity')),
    earlier.length ? h('details', { class: 'activity-history', open: activityHistoryOpen.has(scope) },
      h('summary', { dataset: { focus: 'history:' + scope } },
        h('span', { class: 'when-closed' }, t('activityEarlier', { count: earlier.length })),
        h('span', { class: 'when-open' }, t('activityHideEarlier'))),
      earlier.map(item)) : null);
  }

  return { remember, render };
}

/** Anchor the visible text, even if a new event inserts a history header above it. */
export function activityScrollAnchor(panel, flashElement) {
  // Entering a thread also delivers its initial subscription state. Continue
  // the search highlight on the replacement node for the original duration.
  const flash = panel.querySelector('.activity-item.flash');
  if (flash) {
    const { timelineId, flashUntil } = flash.dataset;
    return () => {
      const remaining = Number(flashUntil) - performance.now();
      if (remaining > 0) flashElement(panel.querySelector(`[data-timeline-id="${CSS.escape(timelineId)}"]`), remaining);
    };
  }
  const bounds = panel.getBoundingClientRect();
  for (const detail of panel.querySelectorAll('.activity-detail[open]')) {
    const rect = detail.getBoundingClientRect();
    if (!rect.height || rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
    const id = detail.closest('.activity-item').dataset.timelineId;
    return () => {
      const next = panel.querySelector(`[data-timeline-id="${CSS.escape(id)}"] .activity-detail[open]`);
      if (next?.getClientRects().length) panel.scrollTop += next.getBoundingClientRect().top - rect.top;
    };
  }
}
