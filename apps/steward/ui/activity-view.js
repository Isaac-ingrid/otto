import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';
import { canInspectWorkerDiff, isActiveWorker, WORKTREE_STATUS_KEYS } from './model.js';

const filters = { needs: 'needsYou', running: 'running', waiting: 'activityWaiting', review: 'activityReview', all: 'spScope_all' };
export const activityFilter = value => Object.hasOwn(filters, value) ? value : 'needs';
export function activityHref(filter, project, roleId) {
  const params = new URLSearchParams({ view: 'activity', filter: activityFilter(filter) });
  if (roleId) params.set('roleId',roleId);
  if (project) params.set('project', project);
  return '/app?' + params;
}

export function isBlocking(card) {
  if (card.hasDeferredAction || card.takeover) return true;
  if (card.kind === 'memory' || card.id.startsWith('skilloffer:')) return false;
  return card.kind !== 'question' || !card.readOnlyQuestion ||
    /^(gate|race|prwatchapproval|depstale|roleurgent|proposalapproval|depready):/.test(card.id);
}

export function canUndo(card, action) {
  if (!card || card.hasDeferredAction !== false || card.takeover) return false;
  if (card.id.startsWith('skilloffer:')) return action === 'skill_offer_decline';
  if (card.id.startsWith('roleurgent:')) return /^rolesug:[^:]+:(dismiss|snooze)$/.test(action);
  return !isBlocking(card) && card.kind === 'question' && card.readOnlyQuestion === true &&
    /^ask:[^:]+:\d+$/.test(action) && card.buttons.some(b => b.action === action);
}

// Keep only an in-memory intention. Never persist, resume or flush on unload.
export function createUndoWindow(events, doc, online, display) {
  let timer;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    display(false);
  }
  const visible = () => doc.visibilityState === 'visible' && online();
  events.addEventListener('offline', cancel);
  events.addEventListener('pagehide', cancel);
  doc.addEventListener('visibilitychange', () => { if (!visible()) cancel(); });
  return {
    cancel,
    stage(commit) {
      cancel();
      if (!visible()) return;
      const deadline = Date.now() + 5000;
      timer = setTimeout(() => {
        cancel();
        if (visible() && Date.now() < deadline) commit();
      }, 4000);
      display(true);
    },
  };
}

export function decisionVersion(item) {
  return JSON.stringify([item.at, item.threadId, item.kind, item.title, item.body, item.buttons,
    item.hasDeferredAction, item.readOnlyQuestion, item.skillOffer, item.depReady, item.htmlDecision]);
}

export function liveDecision(snapshot, id, version) {
  const item = snapshot.attention.find(c => c.id === id);
  if (!item || (version && version !== decisionVersion(item))) return null;
  const thread = item.threadId && snapshot.threads.find(th => th.id === item.threadId);
  if (item.threadId && (!thread || thread.archived || (thread.frozen && !item.takeover))) return null;
  return item;
}

// A settled report leaves this view when read, superseded, archived, taken over,
// cleaned up, or 7 days after settlement even if nobody visited the thread.
export function readyWorkers(thread, now) {
  if (!thread.unread || thread.archived || thread.frozen) return [];
  return thread.workers.filter(w => w.state === 'idle' && w.reportStatus === 'done' &&
    w.outcome === 'reported:done' && w.lastEventAt != null && now - w.lastEventAt <= 7 * 86400000 &&
    ['passed', 'none'].includes(w.gateStatus) && !['cleaning', 'cleaned'].includes(w.worktreeStatus));
}

export function activityRows(snapshot, filter, projectId, roleId) {
  const threads=new Map(snapshot.threads.map(th=>[th.id,th]));
  const visible = row => {
    const thread=threads.get(row.threadId);
    return (!projectId || (row.projectId ?? thread?.projectId) === projectId) &&
      (!roleId || (row.ownerRoleId ?? row.roleId ?? thread?.ownerRoleId) === roleId);
  };
  const cards = snapshot.attention.filter(visible);
  const pinned = cards.filter(isBlocking);
  const ordinary = ['needs', 'all'].includes(filter) ? cards.filter(c => !isBlocking(c)) : [];
  const rows = [];
  const byThread = new Map();
  for (const card of ordinary) {
    const key = card.threadId ?? '';
    if (!byThread.has(key)) byThread.set(key, []);
    byThread.get(key).push(card);
  }
  function add(thread, items) {
    if (filter === 'review' && thread) {
      const workers = readyWorkers(thread, snapshot.now);
      const ids = new Set(workers.map(w => w.id));
      const related = group => group.members.some(m => ids.has(m.workerId));
      thread = { ...thread, workers, fanouts: {
        committees: (thread.fanouts?.committees ?? []).filter(related),
        parallelGroups: (thread.fanouts?.parallelGroups ?? []).filter(related),
      } };
    }
    rows.push({ key: 'thread:' + (thread?.id ?? ''), thread, headingOnly: items.length > 0 });
    for (const card of items) rows.push({ key: 'card:' + card.id, card, version: decisionVersion(card) });
  }
  if (byThread.has('')) add(null, byThread.get(''));
  for (const thread of snapshot.threads.filter(visible)) {
    if (thread.archived) continue;
    const items = byThread.get(thread.id) ?? [];
    const match = {
      needs: items.length > 0,
      running: thread.state === 'running' || thread.workers.some(isActiveWorker),
      waiting: !!thread.workflow?.waitingOn.length,
      review: readyWorkers(thread, snapshot.now).length > 0,
      all: true,
    };
    if (match[filter]) add(thread, items);
  }
  return { pinned, rows };
}

// Anchors contain identities and versions only. A removed or replaced decision
// becomes a non-interactive placeholder in the same slot until explicit refresh.
export function mergeVisit(anchors, rows) {
  const order = anchors ?? rows.map(({ key, version, thread }) => ({
    key, version,
    workers: thread?.workers.map(w => w.id),
    groups: thread && [...(thread.fanouts?.committees ?? []).map(g => g.committeeId),
      ...(thread.fanouts?.parallelGroups ?? []).map(g => g.groupId)],
  }));
  const current = new Map(rows.map(row => [row.key, row]));
  let count = 0;
  const slots = order.map(({ key, version, workers, groups }) => {
    const row = current.get(key);
    if (!row || version !== row.version) return { key, stale: true };
    current.delete(key);
    if (!row.thread) return row;
    const thread = row.thread;
    const byId = new Map(thread.workers.map(w => [w.id, w]));
    const members = workers.map(id => byId.get(id)).filter(Boolean);
    count += thread.workers.length - members.length;
    const keep = g => groups.includes(g.committeeId ?? g.groupId);
    return { ...row, thread: { ...thread, workers: members, fanouts: {
      committees: (thread.fanouts?.committees ?? []).filter(keep),
      parallelGroups: (thread.fanouts?.parallelGroups ?? []).filter(keep),
    } } };
  });
  for (const row of current.values()) if (!row.headingOnly) count++;
  return { order, slots, count };
}

const waitLabels = {
  owner_question: 'waitQuestion', owner_approval: 'waitApproval', dependency: 'waitDependency',
  pr_external: 'waitPr', quota_cooldown: 'waitQuota', machine_offline: 'waitMachine',
  owner_takeover: 'waitOwner', quality_gate: 'waitGate', race_pick: 'waitPick',
};
export const ACTIVITY_KEYS = [...Object.values(filters), ...Object.values(waitLabels)];

function threadNode(thread, now, filter, edit) {
  if (!thread) return h('h2', null, t('allMessages'));
  const flow = thread.workflow;
  const workers = new Map(thread.workers.map(w => [w.id, w]));
  const ready = readyWorkers(thread, now);
  const groups = [...(thread.fanouts?.committees ?? []), ...(thread.fanouts?.parallelGroups ?? [])]
    .sort((a, b) => a.createdAt - b.createdAt);
  function workerRow(w) {
    if (!w) return null;
    const status = WORKTREE_STATUS_KEYS[w.worktreeStatus];
    return h('div', { class: 'activity-worker' },
      h('span', null, w.agent, ' · ', w.machine),
      h('code', null, w.branch ?? w.id),
      status ? t(status) : null,
      h('span', { class: 'cp-badge' }, tOr('worker' + w.state[0].toUpperCase() + w.state.slice(1), w.state)),
      canInspectWorkerDiff(w) ? reviewButton(thread.id, w.id) : null);
  }
  const grouped = new Set(groups.flatMap(g => g.members.map(m => m.workerId)));
  return h('article', { class: 'activity-thread' },
    h('header', null, h('button', { class: 'activity-title', dataset: { select: thread.id } }, thread.title),
      h('button', { class: 'button quiet', onclick: () => edit(thread) }, t('activityEdit')),
      filter === 'review' && ready.length && !ready.some(canInspectWorkerDiff)
        ? h('button', { class: 'button', dataset: { select: thread.id } }, t('showInChat')) : null),
    flow ? h('dl', { class: 'activity-facets' },
      h('dt', null, t('activityDone')), h('dd', null, flow.doneMeans || '—'),
      h('dt', null, t('activityOn')), h('dd', null, flow.waitingOn.length
        ? flow.waitingOn.map(w => h('span', { class: 'cp-badge', title: w.sourceRef }, t(waitLabels[w.kind]))) : '—'),
      h('dt', null, t('activityNext')), h('dd', null, flow.nextAction || '—')) : null,
    groups.map(g => h('section', { class: 'activity-group' },
      h('header', null, h('strong', null, g.committeeId ? t('fanoutTypeCommittee') : t(`fanoutTopo_${g.topology}`)),
        g.topic ?? g.repoRef, tOr('fanoutPhase_' + g.status, g.status),
        ['race', 'split'].includes(g.topology) ? reviewButton(thread.id, null, g.groupId) : null),
      g.members.map(m => workerRow(workers.get(m.workerId))))),
    thread.workers.filter(w => !grouped.has(w.id)).sort((a, b) => a.createdAt - b.createdAt).map(workerRow));
}

export function reviewButton(thread, worker, group) {
  return h('button', { class: 'button quiet', type: 'button', dataset: {
    action: 'review-changes', thread, worker: worker ?? '', group: group ?? '',
  } }, t('reviewChanges'));
}

export function renderActivity(root, { snapshot, filter, project, roleId, focusRole, visit, navigate, refresh, cardNode, edit }) {
  const { pinned, rows } = activityRows(snapshot, filter, project?.projectId, roleId);
  const result = mergeVisit(visit.order, rows);
  visit.order = result.order;
  const rail = root.querySelector('.activity-pinned');
  const list = root.querySelector('.activity-list');
  const bar = root.querySelector('.activity-filters');
  bar.replaceChildren(...Object.entries(filters).map(([id, key]) => h('button', {
    'aria-pressed': String(id === filter), dataset: { filter: id }, onclick: () => navigate(id),
  }, t(key))), h('select',{'aria-label':'聚焦岗位',onchange:e=>focusRole(e.target.value || null)},
    h('option',{value:''},'全部岗位'),(snapshot.roles ?? []).map(role=>
      h('option',{value:role.roleId,selected:role.roleId===roleId},role.name))),project ? h('strong', null, project.name ?? project.slug) : '');
  const banner = root.querySelector('.activity-new');
  banner.disabled = result.count === 0;
  banner.textContent = result.count ? t(result.count === 1 ? 'activityOne' : 'activityNew', { count: result.count }) : t('activityLocked');
  banner.onclick = refresh;
  const stale = () => h('p', { class: 'activity-stale', role: 'status' }, t('activityStale'));
  const renderCard = c => {
    if (!liveDecision(snapshot, c.id)) return stale();
    const thread = snapshot.threads.find(th => th.id === c.threadId);
    return h('article', { class: 'activity-decision', dataset: { decision: c.id } },
      thread ? h('button', { class: 'activity-title', dataset: { select: thread.id } }, thread.title) : null,
      cardNode(c));
  };
  const byId = new Map(pinned.map(c => [c.id, c]));
  const arrivals = pinned.filter(c => !visit.pins?.includes(c.id)).reverse();
  visit.pins = [...arrivals.map(c => c.id), ...(visit.pins ?? []).filter(id => byId.has(id))];
  const sortedPins = visit.pins.map(id => byId.get(id));
  const offsets = new Map([...rail.children].map(node => [node.dataset.decision, node.scrollTop]));
  rail.replaceChildren(...(pinned.length ? sortedPins.map(renderCard) :
    [h('p', { class: 'activity-clear' }, icon('check'), t('activityClear'))]));
  for (const node of rail.children) node.scrollTop = offsets.get(node.dataset.decision) ?? 0;
  if (arrivals.length) rail.scrollLeft = 0;
  const previous = new Map([...list.children].map(node => [node.dataset.slot, node]));
  const nodes = result.slots.map(row => {
    const old = previous.get(row.key);
    const height = old?.offsetHeight;
    const node = h('div', { dataset: { slot: row.key } }, row.stale ? stale() :
      row.card ? renderCard(row.card) : threadNode(row.thread, snapshot.now, filter, edit));
    if (height && visit.width === list.clientWidth) node.style.height = height + 'px';

    return node;
  });
  visit.width = list.clientWidth;
  list.replaceChildren(...(nodes.length ? nodes : [h('p', { class: 'activity-clear' }, t('activityEmpty'))]));
  for (const node of nodes) node.scrollTop = previous.get(node.dataset.slot)?.scrollTop ?? 0;
}
