// ADR-0025 Owner Workflow Slice 3: Project home action panel ("what can the Owner do right now?")
// turning technical counts into three actionable buckets (`readyToStart`, `manualBlockers`,
// `runningThreads`) while keeping global `Needs you` isolated and accessible via `All to-dos (N)`.
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { t } from './i18n.js';
import { isActiveWorker } from './model.js';

export const PROJECT_ACTION_PANEL_I18N_KEYS = [
  'projectActionReadyHeading',
  'projectActionBlockerHeading',
  'projectActionRunningHeading',
  'projectNoTodos',
  'projectNoDirectCardsHint',
  'projectAllTodosBtn',
  'projectReadyGoCardBtn',
  'projectReadyGoRoleBtn',
  'projectReadyTargetPinned',
  'projectReadyTargetSelect',
  'projectReadyTargetSingle',
  'projectBlockerUpstreamArchived',
  'projectBlockerPrNoObserver',
  'projectBlockerLegacyGitlab',
  'projectBlockerRepoUnavailable',
  'projectBlockerNoCandidateRepo',
  'projectBlockerOpenBtn',
];

function summarizeDepReadyTarget(depReady) {
  if (!depReady) {
    return { dispatchable: true, hintKind: 'default', repoLabel: null, candidateCount: 0, blockerKind: null };
  }
  if (depReady.mode === 'pinned_ready' && depReady.pinnedRepo?.dispatchable) {
    return {
      dispatchable: true,
      hintKind: 'pinned',
      repoLabel: depReady.pinnedRepo.displayLabel ?? depReady.pinnedRepo.repoId,
      candidateCount: 1,
      blockerKind: null,
    };
  }
  if (depReady.mode === 'pinned_unavailable') {
    return {
      dispatchable: false,
      hintKind: 'unavailable',
      repoLabel: depReady.pinnedRepo?.displayLabel ?? depReady.pinnedRepo?.repoId ?? '',
      candidateCount: 0,
      blockerKind: 'repo_unavailable',
    };
  }
  const dispCands = (depReady.candidates ?? []).filter((c) => c.dispatchable);
  if (dispCands.length === 0) {
    return { dispatchable: false, hintKind: 'empty', repoLabel: null, candidateCount: 0, blockerKind: 'no_candidate_repo' };
  }
  if (depReady.preselectedRepoId) {
    const pre = dispCands.find((c) => c.repoId === depReady.preselectedRepoId) ?? dispCands[0];
    return {
      dispatchable: true,
      hintKind: 'single',
      repoLabel: pre.displayLabel ?? pre.repoId,
      candidateCount: dispCands.length,
      blockerKind: null,
    };
  }
  return { dispatchable: true, hintKind: 'select', repoLabel: null, candidateCount: dispCands.length, blockerKind: null };
}

export function deriveProjectHomeOverview(snapshot, projectId) {
  const allThreads = Array.isArray(snapshot?.threads) ? snapshot.threads : [];
  const attention = Array.isArray(snapshot?.attention) ? snapshot.attention : [];
  const depReadySuggestions = Array.isArray(snapshot?.depReadySuggestions) ? snapshot.depReadySuggestions : [];
  const threadById = new Map(allThreads.map((th) => [th.id, th]));

  const projectThreads = projectId ? allThreads.filter((th) => !th.archived && th.projectId === projectId) : [];
  const projectAttention = projectId
    ? attention.filter((item) => (item?.projectId ?? threadById.get(item?.threadId)?.projectId ?? null) === projectId)
    : [];

  const readyToStart = [];
  const manualBlockers = [];
  const seenReadyThreads = new Set();
  const seenTargetBlockerThreads = new Set();

  for (const card of projectAttention) {
    if (typeof card?.id !== 'string' || !card.id.startsWith('depready:') || !card.threadId) continue;
    if (seenReadyThreads.has(card.threadId)) continue;
    const th = threadById.get(card.threadId);
    const title = th?.title ?? card.note ?? card.threadId;
    const targetInfo = summarizeDepReadyTarget(card.depReady);
    if (targetInfo.dispatchable) {
      seenReadyThreads.add(card.threadId);
      readyToStart.push({
        kind: 'card',
        threadId: card.threadId,
        threadTitle: title,
        cardId: card.id,
        hintKind: targetInfo.hintKind,
        repoLabel: targetInfo.repoLabel,
        candidateCount: targetInfo.candidateCount,
      });
    } else if (!seenTargetBlockerThreads.has(card.threadId)) {
      seenTargetBlockerThreads.add(card.threadId);
      manualBlockers.push({
        key: `target:${card.id}`,
        kind: targetInfo.blockerKind,
        threadId: card.threadId,
        threadTitle: title,
        cardId: card.id,
        repoLabel: targetInfo.repoLabel,
      });
    }
  }

  for (const sug of depReadySuggestions) {
    const sugProjId = sug?.projectId ?? threadById.get(sug?.threadId)?.projectId ?? null;
    if (!projectId || sugProjId !== projectId || !sug?.threadId || seenReadyThreads.has(sug.threadId)) continue;
    const th = threadById.get(sug.threadId);
    const title = sug.threadTitle ?? th?.title ?? sug.threadId;
    const targetInfo = summarizeDepReadyTarget(sug.depReady);
    if (sug.executable && targetInfo.dispatchable) {
      seenReadyThreads.add(sug.threadId);
      readyToStart.push({
        kind: 'role_suggestion',
        threadId: sug.threadId,
        threadTitle: title,
        suggestionId: sug.suggestionId,
        roleId: sug.roleId,
        roleSlug: sug.roleSlug,
        roleName: sug.roleName,
        hintKind: targetInfo.hintKind,
        repoLabel: targetInfo.repoLabel,
        candidateCount: targetInfo.candidateCount,
      });
    } else if (!seenTargetBlockerThreads.has(sug.threadId)) {
      seenTargetBlockerThreads.add(sug.threadId);
      manualBlockers.push({
        key: `sug-target:${sug.suggestionId}`,
        kind: targetInfo.blockerKind ?? 'repo_unavailable',
        threadId: sug.threadId,
        threadTitle: title,
        roleId: sug.roleId,
        roleSlug: sug.roleSlug,
        repoLabel: targetInfo.repoLabel,
      });
    }
  }

  const staleCardByEdge = new Map();
  for (const card of projectAttention) {
    const m = typeof card?.id === 'string' ? /^depstale:([^:]+):(dep_[^:]+)$/.exec(card.id) : null;
    if (m) staleCardByEdge.set(m[2], card.id);
  }

  for (const th of projectThreads) {
    for (const b of th.blocking ?? []) {
      const staleCardId = staleCardByEdge.get(b.edgeId) ?? null;
      if (b.archived || staleCardId) {
        manualBlockers.push({
          key: `arch:${b.edgeId}`,
          kind: 'upstream_archived',
          threadId: th.id,
          threadTitle: th.title,
          edgeId: b.edgeId,
          upstreamTitle: b.title,
          cardId: staleCardId,
        });
      } else if (b.satisfyOn === 'pr_merged' && b.prObserver) {
        if (b.prObserver.isLegacyHostlessGitlab) {
          manualBlockers.push({
            key: `legacy:${b.edgeId}`,
            kind: 'legacy_gitlab_ref',
            threadId: th.id,
            threadTitle: th.title,
            edgeId: b.edgeId,
            displayRef: b.prObserver.displayRef,
          });
        } else if (!b.prObserver.hasActiveObserver) {
          manualBlockers.push({
            key: `noobs:${b.edgeId}`,
            kind: 'pr_no_observer',
            threadId: th.id,
            threadTitle: th.title,
            edgeId: b.edgeId,
            displayRef: b.prObserver.displayRef,
          });
        }
      }
    }
  }

  const runningThreads = projectThreads.filter((th) => th.state === 'running');
  return {
    readyToStart,
    manualBlockers,
    runningThreads,
    projectAttentionCount: projectAttention.length,
    hasProjectTodo: projectAttention.length > 0 || readyToStart.length > 0 || manualBlockers.length > 0,
    globalAttentionCount: attention.length,
  };
}

function formatReadyHint(item) {
  if (item.hintKind === 'pinned' && item.repoLabel) return t('projectReadyTargetPinned', { repo: item.repoLabel });
  if (item.hintKind === 'single' && item.repoLabel) return t('projectReadyTargetSingle', { repo: item.repoLabel });
  if (item.hintKind === 'select') return t('projectReadyTargetSelect', { count: item.candidateCount });
  return '';
}

function formatBlockerReason(item) {
  if (item.kind === 'upstream_archived') return t('projectBlockerUpstreamArchived', { upstream: item.upstreamTitle ?? '' });
  if (item.kind === 'legacy_gitlab_ref') return t('projectBlockerLegacyGitlab', { ref: item.displayRef ?? '' });
  if (item.kind === 'pr_no_observer') return t('projectBlockerPrNoObserver', { ref: item.displayRef ?? '' });
  if (item.kind === 'repo_unavailable') return t('projectBlockerRepoUnavailable', { repo: item.repoLabel ?? '' });
  return t('projectBlockerNoCandidateRepo');
}

export function renderProjectContextEmptyTodos(globalCount, hasDerivedTodo, onClearProject) {
  return h('div', { class: 'empty-state compact' },
    icon(hasDerivedTodo ? 'alert' : 'check'),
    h('strong', null, t(hasDerivedTodo ? 'projectNoDirectCardsHint' : 'projectNoTodos')),
    h('button', {
      type: 'button',
      class: 'cp-mini-btn',
      dataset: { focus: 'context-project-all-todos' },
      onclick: () => onClearProject?.(),
    }, t('projectAllTodosBtn', { count: globalCount })));
}

export function renderProjectActionPanel({
  overview,
  threadHrefFor,
  onOpenCard,
  onOpenRole,
  onOpenThread,
  onViewAllTodos,
}) {
  if (!overview) return null;
  const { readyToStart, manualBlockers, runningThreads, hasProjectTodo, globalAttentionCount } = overview;

  return h('div', { class: 'project-action-panel', dataset: { projectActions: 'true' } },
    !hasProjectTodo
      ? h('div', { class: 'project-empty-todos-bar', role: 'status' },
        h('span', { class: 'project-no-todos-label' }, icon('check'), ' ', t('projectNoTodos')),
        h('button', {
          type: 'button',
          class: 'cp-mini-btn',
          dataset: { focus: 'project-all-todos' },
          onclick: () => onViewAllTodos?.(),
        }, t('projectAllTodosBtn', { count: globalAttentionCount })))
      : (globalAttentionCount > overview.projectAttentionCount
        ? h('div', { class: 'project-global-todos-row' },
          h('button', {
            type: 'button',
            class: 'link-btn',
            dataset: { focus: 'project-all-todos' },
            onclick: () => onViewAllTodos?.(),
          }, t('projectAllTodosBtn', { count: globalAttentionCount })))
        : null),
    readyToStart.length > 0
      ? h('div', { class: 'project-action-group', dataset: { projectGroup: 'ready' } },
        h('div', { class: 'overline' }, `${t('projectActionReadyHeading')} (${readyToStart.length})`),
        readyToStart.map((item) => {
          const hint = formatReadyHint(item);
          return h('div', { class: 'project-action-item' },
            h('div', { class: 'project-action-main' },
              h('a', { class: 'link-btn', href: threadHrefFor(item.threadId), dataset: { nav: item.threadId } }, item.threadTitle),
              hint ? h('span', { class: 'muted-copy' }, ` · ${hint}`) : null),
            item.kind === 'role_suggestion'
              ? h('button', {
                type: 'button',
                class: 'cp-mini-btn',
                dataset: { focus: `proj-ready-role:${item.threadId}` },
                onclick: () => onOpenRole?.(item.roleId),
              }, t('projectReadyGoRoleBtn', { role: item.roleSlug }))
              : h('button', {
                type: 'button',
                class: 'cp-mini-btn',
                dataset: { focus: `proj-ready-card:${item.threadId}` },
                onclick: () => onOpenCard?.(item.cardId, item.threadId),
              }, t('projectReadyGoCardBtn')));
        }))
      : null,
    manualBlockers.length > 0
      ? h('div', { class: 'project-action-group', dataset: { projectGroup: 'blockers' } },
        h('div', { class: 'overline' }, `${t('projectActionBlockerHeading')} (${manualBlockers.length})`),
        manualBlockers.map((item) => h('div', { class: 'project-action-item is-warn' },
          h('div', { class: 'project-action-main' },
            h('a', { class: 'link-btn', href: threadHrefFor(item.threadId), dataset: { nav: item.threadId } }, item.threadTitle),
            h('span', { class: 'muted-copy' }, ` · ${formatBlockerReason(item)}`)),
          h('button', {
            type: 'button',
            class: 'cp-mini-btn',
            dataset: { focus: `proj-blocker:${item.key}` },
            onclick: () => {
              if (item.cardId && onOpenCard) onOpenCard(item.cardId, item.threadId);
              else if (item.roleId && onOpenRole) onOpenRole(item.roleId);
              else onOpenThread?.(item.threadId);
            },
          }, t('projectBlockerOpenBtn')))))
      : null,
    runningThreads.length > 0
      ? h('div', { class: 'project-action-group', dataset: { projectGroup: 'running' } },
        h('div', { class: 'overline' }, `${t('projectActionRunningHeading')} (${runningThreads.length})`),
        runningThreads.map((th) => {
          const agents = [...new Set((th.workers ?? []).filter(isActiveWorker).map((w) => w.agent))].join(', ');
          const sub = [agents, th.machine].filter(Boolean).join(' · ');
          return h('a', { class: 'running-item', href: threadHrefFor(th.id), dataset: { nav: th.id } },
            h('span', null, h('strong', null, th.title), sub ? h('small', null, ` · ${sub}`) : null),
            h('span', { class: 'status-dot green' }));
        }))
      : null);
}
