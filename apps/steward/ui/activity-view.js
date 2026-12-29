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
  return JSON.stringify([item.at, item.threadId, item.questionId, item.kind, item.title, item.body, item.buttons,
    item.note, item.takeover, item.projectId, item.roleId, item.hasDeferredAction, item.readOnlyQuestion, item.skillOffer, item.depReady, item.htmlDecision]);
}

// A page or open dialog may outlive the snapshot that contained its original card.
export function followUpId(snapshot, source) {
  if (!source?.threadId || !source.questionId?.trim() || !/^(notify:settled|ask):/.test(source.id)) return null;
  if (source.surfaceScope === 'role') return null;
  const current = snapshot.messages.find(m => m.id === source.id);
  if (current) return current.supersededBy ?? source.supersededBy ?? null;
  const newerAsk = item => item.id.startsWith('ask:') && !item.supersededBy &&
    item.questionId === source.questionId && item.threadId === source.threadId &&
    (item.at > source.at || (item.at === source.at && item.id > source.id));
  const next = snapshot.messages.findLast(newerAsk) ?? snapshot.attention.find(newerAsk);
  return next?.id ?? source.supersededBy ?? null;
}

export function migrateReply(snapshot, source) {
  const id = followUpId(snapshot, source);
  const target = id && liveDecision(snapshot, id);
  return target && target.questionId === source.questionId && target.threadId === source.threadId ? id : null;
}

export function supersededCard(card, source, target, onJump) {
  const failure = source.id.startsWith('notify:settled:');
  const title = failure
    ? card.title?.replace(/[，,]\s*需要你决定下一步.*$/, '') || t('cardRunFailed')
    : t('cardEarlierQuestion');
  const details = failure ? card.body.join('\n').replace(/^需要你[：:]\s*/, '')
    .replace(/\n+Thread「[^\n]*引用回复可继续这个 Thread\s*$/, '').trim() : '';
  const first = details.split('\n')[0];
  const summary = first.length > 88 ? first.slice(0, 88) + '…' : first;
  return h('div', { class: 'card card-superseded' },
    h('h3', null, icon(failure ? 'alert' : 'help'), title),
    summary ? h('p', null, summary) : null,
    details && details !== summary ? h('details', null,
      h('summary', null, t('cardErrorDetails')), h('pre', null, details)) : null,
    h('footer', null, h('span', null, t('cardSuperseded')),
      h('button', { type: 'button', onclick: () => onJump(target, source.threadId) }, t('cardViewFollowUp'))));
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
  const counts = { needs: cards.length, running: 0, waiting: 0, review: 0, all: 0 };
  let external = 0;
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
    for (const id of ['running', 'waiting', 'review', 'all']) if (match[id]) counts[id]++;
    if (thread.workflow?.waitingOn.some(wait =>
      ['dependency', 'pr_external', 'quota_cooldown', 'machine_offline'].includes(wait.kind))) external++;
    if (match[filter]) add(thread, items);
  }
  return { pinned, rows, counts, external };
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

export const waitLabels = {
  owner_question: 'waitQuestion', owner_approval: 'waitApproval', dependency: 'waitDependency',
  pr_external: 'waitPr', quota_cooldown: 'waitQuota', machine_offline: 'waitMachine',
  owner_takeover: 'waitOwner', quality_gate: 'waitGate', race_pick: 'waitPick',
};
export const ACTIVITY_KEYS = [...Object.values(filters), ...Object.values(waitLabels)];

function threadNode(thread, now, filter, edit) {
  if (!thread) return h('h2', null, t('allMessages'));
  const flow = thread.workflow;
  const waits = new Map();
  for (const wait of flow?.waitingOn ?? []) {
    if (!waits.has(wait.kind)) waits.set(wait.kind, []);
    waits.get(wait.kind).push(wait.sourceRef);
  }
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
    h('header', null, h('h2', null, h('button', { class: 'activity-title', dataset: { select: thread.id } }, thread.title)),
      h('button', { class: 'button quiet', onclick: () => edit(thread) }, t('activityEdit')),
      filter === 'review' && ready.length && !ready.some(canInspectWorkerDiff)
        ? h('button', { class: 'button', dataset: { select: thread.id } }, t('showInChat')) : null),
    flow && (flow.doneMeans || flow.nextAction || (filter !== 'needs' && waits.size)) ? h('dl', { class: 'activity-facets' },
      flow.doneMeans ? [h('dt', null, t('activityDone')), h('dd', null, flow.doneMeans)] : null,
      waits.size ? [h('dt', null, t('activityOn')), h('dd', null, [...waits].map(([kind, refs]) =>
        h('span', { class: 'cp-badge', title: refs.join(' · ') }, t(waitLabels[kind]), refs.length > 1 ? ' ×' + refs.length : '')))] : null,
      flow.nextAction ? [h('dt', null, t('activityNext')), h('dd', null, flow.nextAction)] : null) : null,
    groups.map(g => h('section', { class: 'activity-group' },
      h('header', null, h('strong', null, g.committeeId ? t('fanoutTypeCommittee') : t(`fanoutTopo_${g.topology}`)),
        h('span', { class: 'group-returned' }, t('activityReturned', {
          done: g.members.filter(m => m.summary != null || m.answer != null).length, total: g.members.length,
        })),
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

// Only simple, fully visible approvals may expose actions in the strip.
// Role suggestions can represent launch plans without carrying a plan type.
export function requiresReview(card) {
  return Boolean(card.takeover || card.depReady || card.htmlDecision || card.note ||
    card.id.startsWith('roleurgent:') || card.buttons.length > 3 ||
    card.buttons.some(b => /^(rolesug:|launch_plan)/.test(b.action ?? '')) ||
    /launch_plan/i.test([card.id, card.title, ...card.body].join(' ')) ||
    [card.title, ...card.body].join(' ').length > 120);
}

function scopePicker(label, all, values, selected, change) {
  return h('select', { 'aria-label': t(label), dataset: { focus: label },
    onchange: e => change(e.target.value || null) },
    h('option', { value: '' }, t(all)),
    values.map(([value, name]) => h('option', { value, selected: value === selected }, name)));
}

const previews = new WeakMap();
let zoneObserver;
function checkFit(rail) {
  if (!rail.clientWidth) return;
  for (const node of rail.children) {
    const preview = previews.get(node);
    if (preview && (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth)) {
      previews.delete(node);
      preview();
    }
  }
}

function renderZone(root, { snapshot, visit, cardNode, review, heading }, pinned, scope, counts, external) {
  const rail = root.querySelector('.activity-pinned');
  const bar = root.querySelector('.decision-bar');
  const byId = new Map(pinned.map(c => [c.id, c]));
  const arrivals = pinned.filter(c => !visit.pins?.includes(c.id)).reverse();
  visit.pins = [...arrivals.map(c => c.id), ...(visit.pins ?? []).filter(id => byId.has(id))];
  rail.onscroll = null;
  if (!pinned.length) {
    bar.replaceChildren(icon('check'), t('activityScope'), h('strong', { title: scope }, scope));
    rail.replaceChildren(h('dl', { class: 'decision-summary' },
      [['activityClear', 0], ['activityExternal', external], ['activityReview', counts.review]].map(([key, n]) =>
        h('div', null, h('dt', null, t(key)), h('dd', null, n)))));
    return;
  }

  const last = pinned.length - 1;
  const position = h('span', { class: 'decision-index', 'aria-live': 'polite' });
  const move = delta => {
    const next = (visit.pins.indexOf(visit.current) + delta + pinned.length) % pinned.length;
    rail.scrollLeft = next * rail.clientWidth;
    syncPosition();
  };
  function syncPosition() {
    const index = Math.min(last, Math.max(0, Math.round(rail.scrollLeft / rail.clientWidth) || 0));
    visit.current = visit.pins[index];
    for (const [i, child] of [...rail.children].entries()) child.inert = i !== index;
    position.textContent = (index + 1) + ' / ' + pinned.length;
  }
  const arrow = (key, direction, delta) => h('button', { type: 'button', class: 'icon-button',
    'aria-label': t(key), dataset: { focus: key }, onclick: () => move(delta) }, icon(direction));
  bar.replaceChildren(icon('alert'), t('activityPinned'), position);
  if (last) bar.append(arrow('activityPrev', 'chevron-left', -1), arrow('activityFollowing', 'chevron-right', 1));

  const compact = id => {
    const c = byId.get(id);
    const article = h('article', { class: 'activity-decision', dataset: { decision: id } });
    if (!liveDecision(snapshot, id)) {
      article.append(t('activityStale'));
      return article;
    }
    const thread = snapshot.threads.find(th => th.id === c.threadId);
    const lines = c.body.join('\n').split('\n').filter(Boolean);
    const urgent = id.startsWith('roleurgent:');
    const title = urgent && lines.length ? lines.shift() : heading(c);
    const detail = urgent ? [lines.pop(), ...lines].filter(Boolean).join(' · ') :
      c.body.slice(c.title ? 0 : 1).join(' ');
    const preview = () => {
      const impact = [detail, c.note, c.projectName ?? thread?.title ?? c.roleName].filter(Boolean);
      article.classList.add('decision-preview');
      article.replaceChildren(h('strong', null, title),
        h('span', null, impact.join(' · ') || t('activityWhy')),
        h('button', { class: 'button primary', dataset: { focus: 'review:' + id },
          onclick: () => review(c) }, t('activityDecide'), icon('chevron-right')));
    };
    if (requiresReview(c)) preview();
    else {
      const actions = cardNode(c).querySelector('.card-actions');
      article.append(h('strong', null, title),
        h('span', null, [detail, t('activityHeld', { source: thread?.title ?? c.id })].filter(Boolean).join(' · ')));
      if (actions) article.append(actions);
      previews.set(article, preview);
    }
    return article;
  };
  rail.replaceChildren(...visit.pins.map(compact));
  rail.scrollLeft = arrivals.length ? 0 : Math.max(0, visit.pins.indexOf(visit.current)) * rail.clientWidth;
  syncPosition();
  rail.onscroll = syncPosition;
  checkFit(rail);
  zoneObserver ??= new ResizeObserver(entries => entries.forEach(entry => checkFit(entry.target)));
  zoneObserver.observe(rail);
}

export function renderActivity(root, options) {
  const { snapshot, filter, project, roleId, focusRole, focusProject, viewAll, visit, navigate, refresh, cardNode, edit } = options;
  const { pinned, rows, counts, external } = activityRows(snapshot, filter, project?.projectId, roleId);
  const result = mergeVisit(visit.order, rows);
  visit.order = result.order;
  const list = root.querySelector('.activity-list');
  const tabs = root.querySelector('.activity-tabs');
  const offset = tabs.scrollLeft;
  tabs.replaceChildren(...Object.entries(filters).map(([id, key]) => h('button', {
    'aria-pressed': String(id === filter), dataset: { filter: id, focus: 'filter:' + id }, onclick: () => navigate(id),
  }, t(key), h('span', null, counts[id]))));
  tabs.scrollLeft = offset;
  if (tabs.dataset.active !== filter) {
    tabs.dataset.active = filter;
    tabs.querySelector('[aria-pressed=true]').scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }
  const projects = (snapshot.projects ?? []).filter(p => p.status !== 'archived');
  const roles = snapshot.roles ?? [];
  root.querySelector('.activity-project').replaceChildren(scopePicker('projectsFilterHeading', 'activityProjects',
    projects.map(p => [p.slug, p.name ?? p.slug]), project?.slug, focusProject));
  root.querySelector('.activity-filters').replaceChildren(scopePicker('activityRole', 'cpAllRoles',
    roles.map(r => [r.roleId, r.name]), roleId, focusRole));
  const range = root.querySelector('.activity-range');
  range.hidden = !project && !roleId;
  range.replaceChildren(t('activityRange', { local: counts.needs, other: snapshot.attention.length - counts.needs }),
    h('button', { class: 'text-button', dataset: { focus: 'view-all' }, onclick: viewAll }, t('activityAll')));
  const scope = [project?.name ?? project?.slug ?? t('activityProjects'),
    roles.find(r => r.roleId === roleId)?.name ?? roleId ?? t('cpAllRoles')].join(' · ');
  renderZone(root, options, pinned, scope, counts, external);
  const banner = root.querySelector('.activity-new');
  banner.disabled = result.count === 0;
  banner.textContent = result.count ? t(result.count === 1 ? 'activityOne' : 'activityNew', { count: result.count }) : t('activityLocked');
  banner.onclick = refresh;
  const stale = () => h('p', { class: 'activity-stale', role: 'status' }, t('activityStale'));
  const renderCard = c => {
    if (!liveDecision(snapshot, c.id)) return stale();
    return h('article', { class: 'activity-decision', dataset: { decision: c.id } }, cardNode(c));
  };
  const previous = new Map([...list.children].map(node => [node.dataset.slot, node]));
  const nodes = result.slots.map(row => {
    const old = previous.get(row.key);
    const height = old?.getBoundingClientRect().height;
    const node = h('div', { dataset: { slot: row.key } }, row.stale ? stale() :
      row.card ? renderCard(row.card) : threadNode(row.thread, snapshot.now, filter, edit));
    if (height && visit.width === list.clientWidth) node.style.height = height + 'px';

    return node;
  });
  visit.width = list.clientWidth;
  list.replaceChildren(...(nodes.length ? nodes : [h('p', { class: 'activity-clear' }, t('activityEmpty'))]));
  for (const node of nodes) node.scrollTop = previous.get(node.dataset.slot)?.scrollTop ?? 0;
}
