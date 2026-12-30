// ADR-0009: Conversable thread sub-topics UI helpers, sidebar Thread -> Worker tree,
// Home fold-pill bar, single-flight cursor pagination, `/btw` input guard, and create/edit modal.
// Built strictly with dom.js h() text nodes — zero HTML sinks or inline styles.
import { h, icon } from './dom.js';
import { t } from './i18n.js';
import { isActiveWorker, mergeMessages, orderThreadWorkers, prioritizeProjectRepos, workerRelationKey } from './model.js';
import { formatThreadDepTooltip, renderProjectSlugBadge } from './projects-view.js';

export const SUBTOPICS_I18N_KEYS = [
  'homeConversation',
  'homeModeFocused',
  'homeModeAll',
  'homeFocusedHint',
  'homeFullHint',
  'homeFoldCount',
  'homeFoldCountOne',
  'loadOlderMessages',
  'loadingOlderMessages',
  'topicBadge',
  'newSubtopicTitle',
  'editSubtopicTitle',
  'editSubtopicBtn',
  'subtopicCopy',
  'subtopicTitleLabel',
  'subtopicTitlePlaceholder',
  'subtopicGoalLabel',
  'subtopicGoalPlaceholder',
  'subtopicProjectLabel',
  'subtopicProjectNone',
  'subtopicRepoLabel',
  'subtopicRepoNone',
  'subtopicRepoProjectTag',
  'subtopicFirstMsgLabel',
  'subtopicFirstMsgPlaceholder',
  'subtopicCreateBtn',
  'subtopicCreating',
  'subtopicSaveBtn',
  'subtopicSaving',
  'subtopicCreated',
  'subtopicSaved',
  'subtopicFailed',
  'toggleWorkersTree',
  'workerRelRelay',
  'workerRelParallel',
  'workerRelSibling',
  'sideAskBadge',
  'sideAskHint',
  'sideAskSending',
  'sideAskFailed',
  'sideAskNeedsQuestion',
];

/**
 * @param {string | null} threadId
 * @param {'all' | 'focused'} homeMode
 * @param {string | null} [roleId]
 */
export function pageKeyFor(threadId, homeMode, roleId = null) {
  if (roleId) return `role:${roleId}`;
  return threadId ? `thread:${threadId}` : `home:${homeMode}`;
}

export function isSideAskInput(raw) {
  return /^\/btw(?:\s+|$)/i.test(String(raw ?? '').trimStart());
}

export function extractSideAskQuestion(raw) {
  if (!isSideAskInput(raw)) return null;
  const trimmed = String(raw ?? '').trimStart().replace(/^\/btw\s*/i, '').trim();
  return trimmed.length > 0 ? trimmed : '';
}

export function canSubmitComposerText(raw) {
  const text = String(raw ?? '');
  if (!text.trim()) return false;
  if (isSideAskInput(text)) return Boolean(extractSideAskQuestion(text));
  return true;
}

export function availableReposForPicker(machines) {
  const seen = new Map();
  for (const machine of machines ?? []) {
    if (machine.revoked) continue;
    for (const repo of machine.repoPolicies ?? []) {
      if (!seen.has(repo.repoId)) {
        seen.set(repo.repoId, { repoId: repo.repoId, name: repo.name, machine: machine.name });
      }
    }
  }
  return [...seen.values()];
}

export function sidebarMenu(label, buttons) {
  return h('details', { class: 'sidebar-menu' },
    h('summary', { 'aria-label': label, title: label }, '⋯'),
    h('div', { class: 'sidebar-options' }, buttons));
}

export function renderThreadTreeNode({
  thread,
  active,
  hasWorkers,
  expanded,
  meta,
  activity,
  selectedThread,
  selectedSession,
  agentName,
  ago,
  threadHref = `/app/threads/${thread.id}`,
  workerHrefFor = (wid) => `/app/threads/${thread.id}/workers/${wid}`,
  showProjectBadge = true,
}) {
  const blocked = thread.deletion ? 'cleanup_deleting' : thread.frozen ? 'cleanup_takeover'
    : thread.archiving ? 'cleanup_archiving' : activity.executing ? 'archiveActiveHint' : null;
  const archiveButton = (quick) => h('button', {
    type: 'button', class: quick ? 'thread-quick' : 'menu-archive',
    disabled: Boolean(thread.deletion) || (!thread.archived && Boolean(blocked)),
    title: thread.deletion ? t('cleanup_deleting') : (!thread.archived && blocked ? t(blocked) : null),
    dataset: { action: thread.archived ? 'unarchive-thread' : 'quick-archive', thread: thread.id },
  }, t(thread.archived ? 'sidebarRestore' : 'archiveThread'));
  const deleteButton = (quick) => h('button', {
    type: 'button', class: quick ? 'thread-quick thread-delete' : 'thread-delete',
    disabled: !thread.deletion && Boolean(blocked), title: blocked && !thread.deletion ? t(blocked) : null,
    dataset: { action: 'delete-thread', thread: thread.id },
  }, t(thread.deletion ? 'deleteResume' : quick ? 'deleteShort' : 'deleteMenu'));
  const depStatus = thread.depStatus === 'blocked' || thread.depStatus === 'ready' ? thread.depStatus : null;
  const depTooltip = depStatus ? formatThreadDepTooltip(thread) : '';
  return h('div', { class: `thread-tree-node${expanded ? ' is-expanded' : ''}` },
    h('div', { class: 'thread-row-shell' },
      hasWorkers ? h('button', {
        type: 'button',
        class: 'thread-tree-toggle',
        'aria-expanded': String(expanded),
        'aria-label': t('toggleWorkersTree', { count: thread.workers.length }),
        title: t('toggleWorkersTree', { count: thread.workers.length }),
        dataset: { action: 'toggle-thread-workers', thread: thread.id, focus: `tree:${thread.id}` },
      }, icon(expanded ? 'chevron-down' : 'chevron-right')) : h('span', { class: 'thread-tree-space', 'aria-hidden': 'true' }),
      h('a', {
        class: `thread-item${active ? ' active' : ''}${hasWorkers ? ' with-toggle' : ''}`,
        href: threadHref, title: [thread.title, meta].filter(Boolean).join(' · '),
        dataset: { nav: thread.id, focus: `thread:${thread.id}` },
        'aria-current': active ? 'page' : null,
      },
      h('div', { class: 'thread-title' },
        h('span', null, thread.title),
        showProjectBadge && thread.projectSlug
          ? renderProjectSlugBadge(thread.projectSlug, thread.projectName)
          : null,
        depStatus
          ? h('span', {
            class: `dep-status-pill is-${depStatus}`,
            title: depTooltip,
          }, depStatus === 'blocked' ? t('depBadgeBlocked') : t('depBadgeReady'))
          : null,
        thread.ownerRoleSlug || thread.ownerRoleId
          ? h('span', { class: 'role-owner-pill' }, `@${thread.ownerRoleSlug ?? thread.ownerRoleId}`)
          : null,
        thread.unread ? h('span', { class: 'unread', 'aria-label': t('unread') }) : null),
      h('div', { class: 'thread-meta' }, h('span', null, t(activity.label)), h('span', null, ago(thread.lastActivityAt)))),
      h('div', { class: 'thread-actions' }, archiveButton(true), thread.archived ? deleteButton(true) : null,
        sidebarMenu(t('sidebarMore', { title: thread.title }), [
          h('button', { type: 'button', dataset: { action: 'thread-details', thread: thread.id } }, t('sidebarDetails')),
          archiveButton(false),
          blocked && !thread.deletion ? h('small', null, t(blocked)) : null,
          deleteButton(false),
        ]))),
    expanded ? h('div', { class: 'thread-worker-tree' },
      orderThreadWorkers(thread.workers).map((worker) => {
        const workerActive = selectedThread === thread.id && selectedSession === worker.id;
        const dotClass = isActiveWorker(worker)
          ? 'green pulse'
          : (worker.gateStatus === 'escalated' ? 'amber' : 'gray');
        const rel = worker.workerRelation && worker.workerRelation !== 'relay'
          ? t(workerRelationKey(worker.workerRelation))
          : null;
        const sub = [rel, worker.branch, worker.machine].filter(Boolean).join(' / ');
        return h('a', {
          class: `thread-worker-row${workerActive ? ' active' : ''}`,
          href: workerHrefFor(worker.id),
          dataset: { nav: thread.id, worker: worker.id, focus: `worker-row:${worker.id}` },
          'aria-current': workerActive ? 'page' : null,
        },
        h('span', { class: `status-dot ${dotClass}` }),
        h('span', { class: 'thread-worker-agent' }, agentName(worker.agent)),
        sub ? h('span', { class: 'thread-worker-sub', title: sub }, sub) : null,
        h('span', { class: 'thread-worker-time' }, ago(worker.createdAt)));
      })) : null);
}

export function renderHomeFoldBar(threadFolds, threadById, threadHrefFor = (id) => `/app/threads/${id}`) {
  if (!Array.isArray(threadFolds) || threadFolds.length === 0) return null;
  const foldItems = threadFolds
    .map((fold) => ({ fold, target: threadById(fold.threadId) }))
    .filter((item) => item.target && !item.target.archived)
    .sort((a, b) => b.fold.lastAt - a.fold.lastAt)
    .slice(0, 8);
  if (foldItems.length === 0) return null;
  return h('div', { class: 'home-thread-folds' },
    foldItems.map(({ fold, target }) => h('a', {
      class: 'home-fold-pill',
      href: threadHrefFor(target.id),
      dataset: { nav: target.id },
    },
    icon('layers'),
    target.projectSlug ? renderProjectSlugBadge(target.projectSlug, target.projectName) : null,
    h('strong', null, target.title),
    h('span', null, t(fold.count === 1 ? 'homeFoldCountOne' : 'homeFoldCount', { count: fold.count })))));
}

export function renderSubtopicSection(draft, machines, onSave, projects = [], onProjectChange = null) {
  if (!draft) return null;
  const selectableProjects = (projects ?? []).filter(
    (p) => p && (p.status !== 'archived' || p.projectId === draft.projectId),
  );
  const selectedProject = selectableProjects.find((p) => p.projectId === draft.projectId) ?? null;
  const projectRepoSet = new Set(selectedProject?.repoIds ?? []);
  const repos = prioritizeProjectRepos(availableReposForPicker(machines), selectedProject?.repoIds ?? []);
  const isEdit = draft.mode === 'edit';
  return h('form', {
    class: 'subtopic-form',
    onsubmit: (event) => {
      event.preventDefault();
      void onSave();
    },
  },
  h('p', { class: 'dialog-copy' }, t('subtopicCopy')),
  h('label', { class: 'subtopic-field', for: 'subtopic-title-input' },
    h('span', null, t('subtopicTitleLabel')),
    h('input', {
      id: 'subtopic-title-input',
      type: 'text',
      required: true,
      maxlength: 160,
      value: draft.title,
      placeholder: t('subtopicTitlePlaceholder'),
      disabled: draft.saving ? '' : null,
      oninput: (e) => { draft.title = e.target.value; },
    })),
  h('label', { class: 'subtopic-field', for: 'subtopic-goal-input' },
    h('span', null, t('subtopicGoalLabel')),
    h('textarea', {
      id: 'subtopic-goal-input',
      rows: 3,
      maxlength: 2000,
      placeholder: t('subtopicGoalPlaceholder'),
      disabled: draft.saving ? '' : null,
      oninput: (e) => { draft.goal = e.target.value; },
    }, draft.goal)),
  selectableProjects.length > 0
    ? h('label', { class: 'subtopic-field', for: 'subtopic-project-select' },
      h('span', null, t('subtopicProjectLabel')),
      h('select', {
        id: 'subtopic-project-select',
        disabled: draft.saving ? '' : null,
        onchange: (e) => {
          draft.projectId = e.target.value;
          onProjectChange?.();
        },
      },
      h('option', { value: '', selected: !draft.projectId ? '' : null }, t('subtopicProjectNone')),
      selectableProjects.map((p) => h('option', {
        value: p.projectId,
        selected: draft.projectId === p.projectId ? '' : null,
      }, `#${p.slug} — ${p.name}`))))
    : null,
  h('label', { class: 'subtopic-field', for: 'subtopic-repo-select' },
    h('span', null, t('subtopicRepoLabel')),
    h('select', {
      id: 'subtopic-repo-select',
      disabled: draft.saving ? '' : null,
      onchange: (e) => { draft.pinnedRepoId = e.target.value; },
    },
    h('option', { value: '', selected: !draft.pinnedRepoId ? '' : null }, t('subtopicRepoNone')),
    repos.map((r) => h('option', {
      value: r.repoId,
      selected: draft.pinnedRepoId === r.repoId ? '' : null,
    }, `${r.name} (${r.machine})${projectRepoSet.has(r.repoId) ? ` · ${t('subtopicRepoProjectTag')}` : ''}`)))),
  !isEdit ? h('label', { class: 'subtopic-field', for: 'subtopic-first-msg' },
    h('span', null, t('subtopicFirstMsgLabel')),
    h('textarea', {
      id: 'subtopic-first-msg',
      rows: 3,
      maxlength: 16000,
      placeholder: t('subtopicFirstMsgPlaceholder'),
      disabled: draft.saving ? '' : null,
      oninput: (e) => { draft.firstMessage = e.target.value; },
    }, draft.firstMessage)) : null,
  draft.error ? h('p', { class: 'directory-error' }, draft.error) : null,
  h('div', { class: 'directory-footer' },
    h('button', { type: 'button', class: 'button', dataset: { action: 'close-dialog' }, disabled: draft.saving ? '' : null }, t('close')),
    h('button', { type: 'submit', class: 'button primary', disabled: draft.saving ? '' : null },
      isEdit ? t(draft.saving ? 'subtopicSaving' : 'subtopicSaveBtn') : t(draft.saving ? 'subtopicCreating' : 'subtopicCreateBtn'))));
}

export function createScopePager({ state, request, renderFeed, clearFeedCache, getFeedNode }) {
  function getScopePage(key = pageKeyFor(state.selected, state.homeMode, state.selectedRole)) {
    let page = state.threadPages.get(key);
    if (!page) {
      page = {
        messages: [],
        hasOlder: false,
        nextCursor: null,
        loading: false,
        refreshing: false,
        initialized: false,
        dirty: false,
        epoch: 0,
        headSeq: 0,
        lastGapCheckId: null,
        lastActivitySeen: 0,
      };
      state.threadPages.set(key, page);
    }
    return page;
  }

  function markScopeStale(key) {
    const page = state.threadPages.get(key);
    if (page && page.initialized) page.dirty = true;
  }

  function markAllScopesStale(exceptKey = null) {
    for (const [key, page] of state.threadPages) {
      if (key !== exceptKey && page.initialized) page.dirty = true;
    }
  }

  async function ensureScopePage(force = false) {
    if (!state.snapshot) return;
    const threadId = state.selected;
    const roleId = state.selectedRole ?? null;
    const mode = state.homeMode;
    const key = pageKeyFor(threadId, mode, roleId);
    const page = getScopePage(key);
    const shouldRefresh = force || page.dirty;
    if (!shouldRefresh && (page.loading || page.refreshing || page.initialized)) return;
    const mySeq = (page.headSeq = (page.headSeq ?? 0) + 1);
    const wasInitialized = page.initialized;
    page.dirty = false;
    if (!wasInitialized) {
      page.loading = true;
      renderFeed(false);
    } else {
      page.refreshing = true;
    }
    try {
      const path = roleId
        ? `/app/api/roles/${encodeURIComponent(roleId)}/messages?limit=50`
        : threadId
          ? `/app/api/threads/${encodeURIComponent(threadId)}/messages?limit=50`
          : `/app/api/messages/page?mode=${encodeURIComponent(mode)}&limit=60`;
      const { status, data } = await request(path);
      if (mySeq !== page.headSeq) return;
      if (status === 200 && data && Array.isArray(data.messages)) {
        for (const msg of data.messages) {
          if (typeof msg?.id === 'string' && msg.id.startsWith('user:web:')) {
            state.pending?.delete(msg.id.slice('user:web:'.length));
          }
        }
        const cached = page.messages;
        const freshIds = new Set(data.messages.map((msg) => msg?.id).filter(Boolean));
        const overlaps = cached.some((msg) => freshIds.has(msg.id));
        const shouldReset =
          !wasInitialized ||
          !data.hasOlder ||
          cached.length === 0 ||
          (data.messages.length > 0 && !overlaps);
        if (shouldReset) {
          if (wasInitialized) page.epoch = (page.epoch ?? 0) + 1;
          page.messages = mergeMessages([], data.messages);
          page.hasOlder = Boolean(data.hasOlder);
          page.nextCursor = data.nextCursor ?? null;
        } else {
          page.messages = mergeMessages(cached, data.messages);
          if (!page.hasOlder && data.hasOlder && !page.nextCursor) {
            page.hasOlder = true;
            page.nextCursor = data.nextCursor ?? null;
          }
        }
        const newest = page.messages[page.messages.length - 1];
        if (newest?.at) page.lastActivitySeen = Math.max(page.lastActivitySeen ?? 0, newest.at);
        page.initialized = true;
        state.pagesRev += 1;
      } else if (wasInitialized) {
        page.dirty = true;
      }
    } catch {
      // Keep snapshot fallback on transient network hiccup; retry on next trigger.
      if (mySeq === page.headSeq && wasInitialized) page.dirty = true;
    } finally {
      if (mySeq === page.headSeq) {
        if (!wasInitialized) page.loading = false;
        page.refreshing = false;
        if (state.snapshot) renderFeed(false);
      }
    }
  }

  async function loadOlderMessages() {
    if (!state.snapshot || state.historySlice) return;
    const threadId = state.selected;
    const roleId = state.selectedRole ?? null;
    const mode = state.homeMode;
    const key = pageKeyFor(threadId, mode, roleId);
    const page = getScopePage(key);
    if (!page.initialized) return ensureScopePage();
    if (page.loading || !page.hasOlder || !page.nextCursor) return;
    const startEpoch = page.epoch ?? 0;
    const feed = getFeedNode();
    const prevHeight = feed.scrollHeight;
    const prevTop = feed.scrollTop;
    page.loading = true;
    renderFeed(false);
    try {
      const cursor = encodeURIComponent(page.nextCursor);
      const path = roleId
        ? `/app/api/roles/${encodeURIComponent(roleId)}/messages?before=${cursor}&limit=50`
        : threadId
          ? `/app/api/threads/${encodeURIComponent(threadId)}/messages?before=${cursor}&limit=50`
          : `/app/api/messages/page?mode=${encodeURIComponent(mode)}&before=${cursor}&limit=60`;
      const { status, data } = await request(path);
      if ((page.epoch ?? 0) !== startEpoch) return;
      if (status === 200 && data && Array.isArray(data.messages)) {
        page.messages = mergeMessages(data.messages, page.messages);
        page.hasOlder = Boolean(data.hasOlder);
        page.nextCursor = data.nextCursor ?? null;
        state.pagesRev += 1;
      }
    } catch {
      // Keep existing loaded slice.
    } finally {
      page.loading = false;
      if (state.snapshot) {
        clearFeedCache();
        renderFeed(false);
        if (key === pageKeyFor(state.selected, state.homeMode, state.selectedRole)) {
          feed.scrollTop = Math.max(0, prevTop + (feed.scrollHeight - prevHeight));
        }
      }
    }
  }

  return { getScopePage, ensureScopePage, loadOlderMessages, markScopeStale, markAllScopesStale };
}
