// ADR-0025 Stage 3: Workspace Project lens filter (`?project=<slug>`), Project progress &
// read-only spec banner, Thread dependency pills & hover tooltips, Thread detail Dependencies
// section (with owner control-plane edge creation), and dynamic `#slug` card/item badges.
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { renderPrEdgeObserverBlock } from './dep-observer-view.js';
import {
  DEP_READY_I18N_KEYS,
  depReadyErrorI18nKey,
  renderDepReadyTargetControls,
  resolveCardDepReadySlot,
  resolveEffectiveDepReadySelection,
} from './dep-ready-view.js';
import { t, tOr } from './i18n.js';

export {
  DEP_READY_I18N_KEYS,
  depReadyErrorI18nKey,
  renderDepReadyTargetControls,
  resolveCardDepReadySlot,
  resolveEffectiveDepReadySelection,
};

const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;

export const PROJECT_VIEW_I18N_KEYS = [
  'cpTabProjects',
  'projectsFilterHeading',
  'projectsFilterAll',
  'projectsManageBtn',
  'projectFilterClearBtn',
  'projectManageInCpBtn',
  'projectEditSpecInCpBtn',
  'projectSpecSummary',
  'projectSpecEmpty',
  'projectStatus_active',
  'projectStatus_completed',
  'projectStatus_archived',
  'projectProgressSummary',
  'projectRoleCapWarning',
  'depBadgeBlocked',
  'depBadgeReady',
  'depHoverBlocked',
  'depHoverReady',
  'depSatisfy_report_done',
  'depSatisfy_pr_merged',
  'depSatisfy_manual',
  'depEdgeBlocking',
  'depEdgeSatisfied',
  'threadProjectLabel',
  'threadDepsTitle',
  'threadDepsUpstreamTitle',
  'threadDepsDownstreamTitle',
  'threadDepsNoUpstream',
  'threadDepsNoDownstream',
  'threadDepAddUpstreamLabel',
  'threadDepSelectPlaceholder',
  'threadDepSatisfyOnLabel',
  'threadDepPrUrlLabel',
  'threadDepPrUrlPlaceholder',
  'threadDepAddBtn',
  'threadDepAdding',
  'threadDepAddedToast',
  'threadDepNoObserverToast',
  'threadDepsManageInCpBtn',
  'depErr_dependency_cycle_detected',
  'depErr_max_deps_exceeded',
  'depErr_upstream_thread_archived',
  'depErr_duplicate_dependency',
  'depErr_invalid_pr_url',
  'depErr_failed',
  ...DEP_READY_I18N_KEYS,
];

/** Extracts and validates `?project=<slug>` from a URL search string. */
export function parseProjectQuerySlug(search) {
  const params = new URLSearchParams(String(search ?? ''));
  const raw = params.get('project');
  if (!raw) return null;
  const clean = raw.trim().replace(/^#/, '').toLowerCase();
  return PROJECT_SLUG_RE.test(clean) ? clean : null;
}

/**
 * Builds a single-channel workspace URL while preserving an active `?project=<slug>` lens.
 * @param {{ threadId?: string | null; workerId?: string | null; roleId?: string | null; projectSlug?: string | null }} [opts]
 */
export function buildWorkspaceHref({ threadId = null, workerId = null, roleId = null, projectSlug = null } = {}) {
  const base = roleId
    ? `/app/roles/${roleId}`
    : threadId
      ? `/app/threads/${threadId}${workerId ? `/workers/${workerId}` : ''}`
      : '/app';
  const slug = projectSlug ? parseProjectQuerySlug(`?project=${projectSlug}`) : null;
  return slug ? `${base}?project=${encodeURIComponent(slug)}` : base;
}

/** Resolves the selected non-archived Project for the workspace lens (`active` or `completed`). */
export function resolveActiveProjectLens(projects, slug) {
  const clean = slug ? String(slug).trim().replace(/^#/, '').toLowerCase() : '';
  if (!clean) return null;
  return (projects ?? []).find(
    (p) => p && p.status !== 'archived' && String(p.slug ?? '').toLowerCase() === clean,
  ) ?? null;
}

export function depErrorI18nKey(code) {
  if (code === 'dependency_cycle_detected') return 'depErr_dependency_cycle_detected';
  if (code === 'max_deps_exceeded') return 'depErr_max_deps_exceeded';
  if (code === 'upstream_thread_archived') return 'depErr_upstream_thread_archived';
  if (code === 'duplicate_dependency') return 'depErr_duplicate_dependency';
  if (code === 'invalid_pr_url' || code === 'bad_request') return 'depErr_invalid_pr_url';
  return 'depErr_failed';
}

export function renderProjectSlugBadge(slug, projectName = null) {
  if (!slug) return null;
  return h('code', {
    class: 'project-slug-pill',
    title: projectName ? `${projectName} (#${slug})` : `#${slug}`,
  }, `#${slug}`);
}

export function formatThreadDepTooltip(thread) {
  if (!thread || !thread.depStatus || thread.depStatus === 'none') return '';
  if (thread.depStatus === 'blocked') {
    const list = (thread.blocking ?? [])
      .map((b) => `${b.title} (${tOr(`depSatisfy_${b.satisfyOn}`, b.satisfyOn)})`)
      .join(', ');
    return list ? t('depHoverBlocked', { upstreams: list }) : t('depBadgeBlocked');
  }
  const doneList = (thread.dependsOn ?? [])
    .map((d) => d.title)
    .join(', ');
  return doneList ? t('depHoverReady', { upstreams: doneList }) : t('depBadgeReady');
}

export function renderSidebarProjectLens({ projects, selectedSlug, onSelectSlug, onManage }) {
  const activeList = (projects ?? []).filter((p) => p.status === 'active');
  const selectedProj = resolveActiveProjectLens(projects, selectedSlug);
  const shown = selectedProj && !activeList.some((p) => p.projectId === selectedProj.projectId)
    ? [selectedProj, ...activeList]
    : activeList;
  if (shown.length === 0) return null;

  return h('section', { class: 'sidebar-projects-section', 'aria-label': t('projectsFilterHeading') },
    h('div', { class: 'sidebar-roles-head' },
      h('span', { class: 'eyebrow' }, t('projectsFilterHeading')),
      h('button', {
        type: 'button',
        class: 'role-manage-link',
        dataset: { action: 'projects', focus: 'sidebar-projects-manage' },
        onclick: onManage ? () => onManage() : null,
      }, t('projectsManageBtn'))),
    h('div', { class: 'project-lens-chips', role: 'group', 'aria-label': t('projectsFilterHeading') },
      h('button', {
        type: 'button',
        class: `project-filter-chip${!selectedProj ? ' active' : ''}`,
        'aria-pressed': String(!selectedProj),
        dataset: { projectSlug: '', focus: 'project-lens:all' },
        onclick: onSelectSlug ? () => onSelectSlug(null) : null,
      }, t('projectsFilterAll')),
      shown.map((proj) => {
        const isSelected = selectedProj?.projectId === proj.projectId;
        const count = proj.threadCounts?.total ?? 0;
        return h('button', {
          type: 'button',
          class: `project-filter-chip${isSelected ? ' active' : ''}`,
          'aria-pressed': String(isSelected),
          title: proj.goal ? `${proj.name}: ${proj.goal}` : proj.name,
          dataset: { projectSlug: proj.slug, focus: `project-lens:${proj.slug}` },
          onclick: onSelectSlug ? () => onSelectSlug(isSelected ? null : proj.slug) : null,
        },
        h('code', null, `#${proj.slug}`),
        h('span', { class: 'project-chip-count' }, String(count)));
      })));
}

export function renderProjectLensBanner({
  project,
  actionPanel = null,
  specOpen = false,
  onClear,
  onEditProject,
  onEditSpec,
}) {
  if (!project) return null;
  const counts = project.threadCounts ?? { total: 0, waiting_you: 0, running: 0, idle: 0, blocked: 0, ready: 0 };
  const statusLabel = tOr(`projectStatus_${project.status}`, project.status);
  const cappedCount = Array.isArray(project.cappedRoleIds) ? project.cappedRoleIds.length : 0;

  return h('div', { class: 'project-banner-inner' },
    h('div', { class: 'project-banner-top' },
      h('div', { class: 'project-banner-heading' },
        h('code', { class: 'project-slug-chip' }, `#${project.slug}`),
        h('strong', { class: 'project-banner-name' }, project.name),
        h('span', { class: `cp-badge status-${project.status}` }, statusLabel),
        cappedCount > 0
          ? h('span', { class: 'badge warn' }, icon('alert'), t('projectRoleCapWarning', { count: cappedCount }))
          : null),
      h('div', { class: 'scope-banner-actions' },
        h('button', {
          type: 'button',
          dataset: { focus: `project-banner-cp:${project.projectId}` },
          onclick: () => onEditProject?.(project),
        }, t('projectManageInCpBtn')),
        h('button', {
          type: 'button',
          dataset: { focus: 'project-banner-clear' },
          onclick: () => onClear?.(),
        }, t('projectFilterClearBtn')))),
    project.goal ? h('p', { class: 'project-banner-goal' }, project.goal) : null,
    h('div', { class: 'project-banner-stats' },
      h('span', { class: 'project-stat-text' }, t('projectProgressSummary', {
        waiting: counts.waiting_you ?? 0,
        running: counts.running ?? 0,
        idle: counts.idle ?? 0,
      })),
      h('span', { class: 'dep-status-pill is-blocked' }, `${t('depBadgeBlocked')} ${counts.blocked ?? 0}`),
      h('span', { class: 'dep-status-pill is-ready' }, `${t('depBadgeReady')} ${counts.ready ?? 0}`)),
    actionPanel,
    h('details', {
      class: 'project-spec-fold',
      dataset: { projectSpec: project.projectId },
      open: specOpen ? '' : null,
    },
    h('summary', { dataset: { focus: `project-spec-toggle:${project.projectId}` } }, t('projectSpecSummary')),
    h('div', { class: 'project-spec-body' },
      project.specText?.trim()
        ? h('pre', { class: 'project-spec-pre' }, project.specText)
        : h('p', { class: 'muted-copy' }, t('projectSpecEmpty')),
      h('button', {
        type: 'button',
        class: 'link-btn',
        dataset: { focus: `project-spec-edit:${project.projectId}` },
        onclick: () => onEditSpec?.(project),
      }, t('projectEditSpecInCpBtn')))));
}

function renderEdgeRow(dep, threadHrefFor, observerOpts = null) {
  const isBlocking = dep.status === 'blocking';
  const cond = tOr(`depSatisfy_${dep.satisfyOn}`, dep.satisfyOn);
  const showObs = isBlocking && dep.satisfyOn === 'pr_merged' && dep.prObserver;
  const metaText = !showObs && dep.satisfyRef ? `${cond} · ${dep.satisfyRef}` : cond;
  return h('div', { class: 'thread-dep-row' },
    h('div', { class: 'thread-dep-row-top' },
      h('a', {
        class: 'link-btn',
        href: threadHrefFor(dep.threadId),
        dataset: { nav: dep.threadId },
      }, dep.title),
      h('span', {
        class: `dep-status-pill ${isBlocking ? 'is-blocked' : 'is-ready'}`,
      }, t(isBlocking ? 'depEdgeBlocking' : 'depEdgeSatisfied'))),
    h('div', { class: 'thread-dep-row-meta' }, metaText),
    showObs && observerOpts
      ? renderPrEdgeObserverBlock({
        edge: dep,
        nowMs: observerOpts.nowMs,
        watchBusy: Boolean(observerOpts.watchingEdges?.has(dep.edgeId)),
        onOpenWatch: observerOpts.onOpenWatch,
        onStartMergeWatch: observerOpts.onStartMergeWatch,
        onOpenManualManage: observerOpts.onOpenManualManage,
      })
      : null);
}

export function renderThreadDependenciesSection({
  thread,
  allThreads,
  draft,
  nowMs = Date.now(),
  watchingEdges = null,
  threadHrefFor,
  onSelectProject,
  onDraftChange,
  onAddDep,
  onOpenControlPlane,
  onOpenWatch = null,
  onStartMergeWatch = null,
}) {
  if (!thread) return null;
  const dependsOn = thread.dependsOn ?? [];
  const dependents = thread.dependents ?? [];
  const existingUpIds = new Set(dependsOn.map((d) => d.threadId));
  const candidates = (allThreads ?? [])
    .filter((item) => !item.archived && item.id !== thread.id && !existingUpIds.has(item.id))
    .sort((a, b) => {
      const aSame = thread.projectId && a.projectId === thread.projectId ? 0 : 1;
      const bSame = thread.projectId && b.projectId === thread.projectId ? 0 : 1;
      return aSame - bSame || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
    });

  const formDraft = draft ?? { dependsOnThreadId: '', satisfyOn: 'report_done', prUrl: '', busy: false, error: null };
  const isThreadBlocked = thread.depStatus === 'blocked';
  const depPill = isThreadBlocked || thread.depStatus === 'ready'
    ? h('span', {
      class: `dep-status-pill is-${thread.depStatus}`,
      title: formatThreadDepTooltip(thread),
    }, t(isThreadBlocked ? 'depBadgeBlocked' : 'depBadgeReady'))
    : null;

  return h('section', { class: 'context-section thread-deps-section' },
    h('h3', { class: 'section-title' },
      t('threadDepsTitle'),
      depPill),
    thread.projectSlug
      ? h('div', { class: 'thread-project-row' },
        h('span', { class: 'muted-copy' }, `${t('threadProjectLabel')}: `),
        h('button', {
          type: 'button',
          class: 'project-inline-link',
          dataset: { focus: `thread-proj:${thread.id}` },
          onclick: () => onSelectProject?.(thread.projectSlug),
        }, h('code', { class: 'project-slug-pill' }, `#${thread.projectSlug}`), thread.projectName ? ` ${thread.projectName}` : ''))
      : null,
    h('div', { class: 'thread-deps-group' },
      h('div', { class: 'overline' }, `${t('threadDepsUpstreamTitle')} (${dependsOn.length})`),
      dependsOn.length > 0
        ? dependsOn.map((dep) => renderEdgeRow(dep, threadHrefFor, {
          nowMs,
          watchingEdges,
          onOpenWatch,
          onStartMergeWatch: !thread.archived ? onStartMergeWatch : null,
          onOpenManualManage: () => onOpenControlPlane?.(thread),
        }))
        : h('p', { class: 'muted-copy' }, t('threadDepsNoUpstream'))),
    h('div', { class: 'thread-deps-group' },
      h('div', { class: 'overline' }, `${t('threadDepsDownstreamTitle')} (${dependents.length})`),
      dependents.length > 0
        ? dependents.map((dep) => renderEdgeRow(dep, threadHrefFor))
        : h('p', { class: 'muted-copy' }, t('threadDepsNoDownstream'))),
    !thread.archived && candidates.length > 0
      ? h('form', {
        class: 'thread-dep-form',
        onsubmit: (e) => {
          e.preventDefault();
          onAddDep?.(thread.id);
        },
      },
      h('label', { class: 'subtopic-field', for: `dep-up-${thread.id}` },
        h('span', null, t('threadDepAddUpstreamLabel')),
        h('select', {
          id: `dep-up-${thread.id}`,
          required: true,
          disabled: formDraft.busy ? '' : null,
          dataset: { focus: `dep-up:${thread.id}` },
          onchange: (e) => onDraftChange?.(thread.id, { dependsOnThreadId: e.target.value, error: null }),
        },
        h('option', { value: '', selected: !formDraft.dependsOnThreadId ? '' : null }, t('threadDepSelectPlaceholder')),
        candidates.map((c) => h('option', {
          value: c.id,
          selected: formDraft.dependsOnThreadId === c.id ? '' : null,
        }, `${c.projectSlug ? `[#${c.projectSlug}] ` : ''}${c.title}`)))),
      h('label', { class: 'subtopic-field', for: `dep-cond-${thread.id}` },
        h('span', null, t('threadDepSatisfyOnLabel')),
        h('select', {
          id: `dep-cond-${thread.id}`,
          disabled: formDraft.busy ? '' : null,
          dataset: { focus: `dep-cond:${thread.id}` },
          onchange: (e) => onDraftChange?.(thread.id, { satisfyOn: e.target.value, error: null }),
        },
        ['report_done', 'pr_merged', 'manual'].map((mode) => h('option', {
          value: mode,
          selected: formDraft.satisfyOn === mode ? '' : null,
        }, t(`depSatisfy_${mode}`))))),
      formDraft.satisfyOn === 'pr_merged'
        ? h('label', { class: 'subtopic-field', for: `dep-pr-${thread.id}` },
          h('span', null, t('threadDepPrUrlLabel')),
          h('input', {
            id: `dep-pr-${thread.id}`,
            type: 'url',
            required: true,
            value: formDraft.prUrl ?? '',
            placeholder: t('threadDepPrUrlPlaceholder'),
            disabled: formDraft.busy ? '' : null,
            dataset: { focus: `dep-pr:${thread.id}` },
            oninput: (e) => onDraftChange?.(thread.id, { prUrl: e.target.value, error: null }),
          }))
        : null,
      formDraft.error ? h('p', { class: 'directory-error', role: 'alert' }, formDraft.error) : null,
      h('div', { class: 'thread-dep-form-actions' },
        h('button', {
          type: 'submit',
          class: 'button primary',
          disabled: formDraft.busy || !formDraft.dependsOnThreadId ? '' : null,
          dataset: { focus: `dep-submit:${thread.id}` },
        }, t(formDraft.busy ? 'threadDepAdding' : 'threadDepAddBtn')),
        h('button', {
          type: 'button',
          class: 'link-btn',
          dataset: { focus: `dep-cp:${thread.id}` },
          onclick: () => onOpenControlPlane?.(thread),
        }, t('threadDepsManageInCpBtn'))))
      : h('div', { class: 'thread-dep-form-actions' },
        h('button', {
          type: 'button',
          class: 'link-btn',
          dataset: { focus: `dep-cp:${thread.id}` },
          onclick: () => onOpenControlPlane?.(thread),
        }, t('threadDepsManageInCpBtn'))));
}
