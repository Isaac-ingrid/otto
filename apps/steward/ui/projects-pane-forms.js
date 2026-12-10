// Pure form renderers, project cards, and draft validators for Projects Control Plane tab
// (ADR-0025 Stage 3 / ADR-0016). Strictly built with dom.js h() text nodes — zero HTML sinks,
// zero inline styles, stable dataset.focus keys.
import { h, icon } from './dom.js';
import { formatUsd } from './format.js';
import { t, tOr } from './i18n.js';
import { formatCompactTokens } from './telemetry.js';

export const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const PROJECT_NAME_MAX = 80;
export const PROJECT_GOAL_MAX = 500;
export const PROJECT_SPEC_MAX = 4000;

export function emptyProjectDraft() {
  return {
    isEdit: false,
    projectId: '',
    slug: '',
    name: '',
    goal: '',
    specText: '',
    repoIds: [],
    leadRoleId: '',
    defaultProfileId: '',
    expectedUpdatedAt: null,
    error: null,
  };
}

export function draftFromProject(proj) {
  return {
    isEdit: true,
    projectId: proj.projectId,
    slug: proj.slug ?? '',
    name: proj.name ?? '',
    goal: proj.goal ?? '',
    specText: proj.specText ?? '',
    repoIds: Array.isArray(proj.repoIds) ? [...proj.repoIds] : [],
    leadRoleId: proj.leadRoleId ?? '',
    defaultProfileId: proj.defaultProfileId ?? '',
    expectedUpdatedAt: proj.updatedAt,
    error: null,
  };
}

export function specDraftFromProject(proj) {
  return {
    projectId: proj.projectId,
    slug: proj.slug ?? '',
    name: proj.name ?? '',
    specText: proj.specText ?? '',
    initialSpecText: proj.specText ?? '',
    expectedUpdatedAt: proj.updatedAt,
    error: null,
  };
}

export function emptyEdgeDraft(defaultThreadId = '') {
  return {
    threadId: defaultThreadId,
    dependsOnThreadId: '',
    satisfyOn: 'report_done',
    prUrl: '',
    error: null,
  };
}

export function validateProjectDraft(ed) {
  const slug = String(ed?.slug ?? '').trim().replace(/^#/, '').toLowerCase();
  const name = String(ed?.name ?? '').trim();
  const goalRaw = String(ed?.goal ?? '').trim();
  const specRaw = String(ed?.specText ?? '');
  if (
    !PROJECT_SLUG_RE.test(slug) ||
    !name ||
    name.length > PROJECT_NAME_MAX ||
    goalRaw.length > PROJECT_GOAL_MAX ||
    (!ed?.isEdit && specRaw.length > PROJECT_SPEC_MAX)
  ) {
    return { ok: false, errorKey: 'cpProjectsInvalidInput' };
  }
  const repoIds = [...new Set((ed.repoIds ?? []).filter(Boolean))];
  const payload = {
    action: 'upsert',
    ...(ed.isEdit ? { projectId: ed.projectId, expectedUpdatedAt: ed.expectedUpdatedAt } : {}),
    slug,
    name,
    goal: goalRaw || null,
    ...(!ed.isEdit && specRaw.trim() ? { specText: specRaw } : {}),
    repoIds,
    leadRoleId: ed.leadRoleId || null,
    defaultProfileId: ed.defaultProfileId || null,
  };
  return { ok: true, payload };
}

export function validateProjectSpecDraft(specEd) {
  const specText = String(specEd?.specText ?? '');
  if (!specEd?.projectId || !Number.isInteger(specEd?.expectedUpdatedAt) || specText.length > PROJECT_SPEC_MAX) {
    return { ok: false, errorKey: 'cpProjectsInvalidInput' };
  }
  return {
    ok: true,
    payload: {
      action: 'set_spec',
      projectId: specEd.projectId,
      specText,
      expectedUpdatedAt: specEd.expectedUpdatedAt,
    },
  };
}

export function renderProjectEditorForm({ ed, repos, roles, profiles, busy, onSubmit, onCancel, onTouch }) {
  if (!ed) return null;
  const uniqueRepos = [];
  const seenRepos = new Set();
  for (const repo of repos ?? []) {
    if (!repo?.repoId || seenRepos.has(repo.repoId)) continue;
    seenRepos.add(repo.repoId);
    uniqueRepos.push(repo);
  }
  const activeRoles = (roles ?? []).filter((r) => r.status !== 'archived' || r.roleId === ed.leadRoleId);
  const enabledProfiles = (profiles ?? []).filter((p) => p.enabled !== false || p.profileId === ed.defaultProfileId);

  return h('form', { class: 'cp-create-form', onsubmit: onSubmit },
    h('div', { class: 'cp-form-grid' },
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpProjectsNameLabel')),
        h('input', {
          type: 'text',
          required: true,
          maxlength: String(PROJECT_NAME_MAX),
          value: ed.name,
          placeholder: t('cpProjectsNamePlaceholder'),
          disabled: busy ? true : null,
          dataset: { focus: 'proj-ed-name' },
          oninput: (e) => { ed.name = e.target.value; },
        })),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpProjectsSlugLabel')),
        h('input', {
          type: 'text',
          required: true,
          maxlength: '24',
          value: ed.slug,
          placeholder: t('cpProjectsSlugPlaceholder'),
          disabled: busy ? true : null,
          dataset: { focus: 'proj-ed-slug' },
          oninput: (e) => { ed.slug = e.target.value; },
        })),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpProjectsLeadRoleLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'proj-ed-lead' },
          onchange: (e) => { ed.leadRoleId = e.target.value; onTouch(); },
        },
        h('option', { value: '', selected: !ed.leadRoleId }, t('cpProjectsLeadRoleNone')),
        activeRoles.map((r) => h('option', {
          value: r.roleId,
          selected: ed.leadRoleId === r.roleId,
        }, `${r.name} (@${r.slug})`)))),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpProjectsProfileLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'proj-ed-profile' },
          onchange: (e) => { ed.defaultProfileId = e.target.value; onTouch(); },
        },
        h('option', { value: '', selected: !ed.defaultProfileId }, t('cpProjectsProfileNone')),
        enabledProfiles.map((p) => h('option', {
          value: p.profileId,
          selected: ed.defaultProfileId === p.profileId,
        }, `${p.label ?? p.name ?? p.profileId} (${p.roleKind})`))))),
    h('label', { class: 'subtopic-field' },
      h('span', null, t('cpProjectsGoalLabel')),
      h('input', {
        type: 'text',
        maxlength: String(PROJECT_GOAL_MAX),
        value: ed.goal,
        placeholder: t('cpProjectsGoalPlaceholder'),
        disabled: busy ? true : null,
        dataset: { focus: 'proj-ed-goal' },
        oninput: (e) => { ed.goal = e.target.value; },
      })),
    uniqueRepos.length > 0
      ? h('div', { class: 'subtopic-field' },
        h('span', null, t('cpProjectsReposLabel')),
        h('div', { class: 'role-repo-checks' },
          uniqueRepos.map((repo) => h('label', { class: 'cp-check-inline' },
            h('input', {
              type: 'checkbox',
              checked: ed.repoIds.includes(repo.repoId),
              disabled: busy ? true : null,
              dataset: { focus: `proj-ed-repo:${repo.repoId}` },
              onchange: (e) => {
                if (e.target.checked) ed.repoIds = [...new Set([...ed.repoIds, repo.repoId])];
                else ed.repoIds = ed.repoIds.filter((id) => id !== repo.repoId);
                onTouch();
              },
            }),
            h('span', null, repo.name)))))
      : null,
    !ed.isEdit
      ? h('label', { class: 'subtopic-field' },
        h('span', null, t('cpProjectsSpecLabel')),
        h('textarea', {
          class: 'cp-textarea',
          rows: 4,
          maxlength: String(PROJECT_SPEC_MAX),
          placeholder: t('cpProjectsSpecPlaceholder'),
          disabled: busy ? true : null,
          dataset: { focus: 'proj-ed-spec' },
          oninput: (e) => { ed.specText = e.target.value; },
        }, ed.specText))
      : null,
    ed.error ? h('p', { class: 'cp-error', role: 'alert' }, ed.error) : null,
    h('div', { class: 'cp-form-actions' },
      h('button', { type: 'submit', class: 'cp-primary-btn', disabled: busy || ed.conflicted ? true : null }, t('cpProjectsSaveBtn')),
      h('button', { type: 'button', class: 'cp-mini-btn', disabled: busy ? true : null, onclick: onCancel }, t('cpCancelEdit'))));
}

export function renderProjectSpecEditorForm({ specEd, busy, onSubmit, onCancel, onTouch }) {
  if (!specEd) return null;
  return h('form', { class: 'cp-create-form cp-spec-editor', onsubmit: onSubmit },
    h('div', { class: 'cp-section-head' },
      h('h4', null, icon('folder'), ' ', `#${specEd.slug} · ${specEd.name}`),
      h('span', { class: 'cp-meta' }, t('cpProjectsSpecCharCount', {
        used: specEd.specText.length,
        max: PROJECT_SPEC_MAX,
      }))),
    h('label', { class: 'subtopic-field' },
      h('span', null, t('cpProjectsSpecLabel')),
      h('textarea', {
        class: 'cp-textarea',
        rows: 7,
        maxlength: String(PROJECT_SPEC_MAX),
        placeholder: t('cpProjectsSpecPlaceholder'),
        disabled: busy ? true : null,
        dataset: { focus: `proj-spec-textarea:${specEd.projectId}` },
        oninput: (e) => {
          specEd.specText = e.target.value;
          onTouch();
        },
      }, specEd.specText)),
    specEd.error ? h('p', { class: 'cp-error', role: 'alert' }, specEd.error) : null,
    h('div', { class: 'cp-form-actions' },
      h('button', {
        type: 'submit',
        class: 'cp-primary-btn',
        disabled: busy || specEd.conflicted ? true : null,
        dataset: { focus: `proj-spec-save:${specEd.projectId}` },
      }, t('cpProjectsSaveSpecBtn')),
      h('button', {
        type: 'button',
        class: 'cp-mini-btn',
        disabled: busy ? true : null,
        onclick: onCancel,
      }, t('cpCancelEdit'))));
}

export function renderProjectListCard({
  project,
  rolesById,
  reposById,
  busy,
  onOpenLens,
  onEditMeta,
  onEditSpec,
  onSetStatus,
}) {
  const counts = project.threadCounts ?? { total: 0, waiting_you: 0, running: 0, idle: 0, blocked: 0, ready: 0 };
  const spend = project.spend7d ?? { stewardTokens: 0, stewardCostUsd: 0, workerTokens: 0, workerReportedCostUsd: 0 };
  const repoLabels = (project.repoIds ?? []).map((rid) => reposById.get(rid) ?? rid);
  const roleLabels = (project.associatedRoleIds ?? []).map((rid) => {
    const r = rolesById.get(rid);
    return r ? `@${r.slug}` : rid;
  });
  const cappedLabels = (project.cappedRoleIds ?? []).map((rid) => {
    const r = rolesById.get(rid);
    return r ? `@${r.slug}` : rid;
  });

  return h('article', { class: `cp-card${project.status === 'archived' ? ' muted' : ''}` },
    h('div', { class: 'cp-card-head' },
      h('div', { class: 'cp-badges' },
        h('strong', null, project.name),
        h('code', null, `#${project.slug}`),
        h('span', { class: `cp-badge status-${project.status}` }, tOr(`projectStatus_${project.status}`, project.status)),
        counts.blocked > 0 ? h('span', { class: 'dep-status-pill is-blocked' }, `${t('depBadgeBlocked')} ${counts.blocked}`) : null,
        counts.ready > 0 ? h('span', { class: 'dep-status-pill is-ready' }, `${t('depBadgeReady')} ${counts.ready}`) : null),
      h('span', { class: 'cp-meta' }, t('cpProjectsSpend7d', {
        sTok: formatCompactTokens(spend.stewardTokens ?? 0),
        sUsd: formatUsd(spend.stewardCostUsd ?? 0),
        wTok: formatCompactTokens(spend.workerTokens ?? 0),
        wUsd: formatUsd(spend.workerReportedCostUsd ?? 0),
      }))),
    project.goal ? h('p', { class: 'cp-note-text' }, project.goal) : null,
    cappedLabels.length > 0
      ? h('p', { class: 'cp-project-cap-warn' }, icon('alert'), ' ', t('cpProjectsCappedRolesNotice', { roles: cappedLabels.join(', ') }))
      : null,
    h('div', { class: 'cp-project-meta-row' },
      h('span', null, t('projectProgressSummary', {
        waiting: counts.waiting_you ?? 0,
        running: counts.running ?? 0,
        idle: counts.idle ?? 0,
      })),
      h('span', null, repoLabels.length > 0 ? repoLabels.join(', ') : t('cpProjectsReposEmpty')),
      roleLabels.length > 0 ? h('span', null, t('cpProjectsRolesLinked', { roles: roleLabels.join(', ') })) : null),
    project.specText?.trim()
      ? h('pre', { class: 'cp-project-spec-preview' }, project.specText.length > 260 ? `${project.specText.slice(0, 259)}…` : project.specText)
      : null,
    h('div', { class: 'cp-card-actions' },
      project.status !== 'archived'
        ? h('button', {
          type: 'button',
          class: 'cp-action-btn',
          dataset: { focus: `cp-proj-lens:${project.projectId}` },
          onclick: () => onOpenLens?.(project.slug),
        }, t('cpProjectsOpenLensBtn'))
        : null,
      project.status !== 'archived'
        ? h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          dataset: { focus: `cp-proj-spec:${project.projectId}` },
          onclick: () => onEditSpec(project),
        }, t('cpProjectsEditSpecBtn'))
        : null,
      project.status !== 'archived'
        ? h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          dataset: { focus: `cp-proj-edit:${project.projectId}` },
          onclick: () => onEditMeta(project),
        }, t('cpProjectsEditBtn'))
        : null,
      project.status === 'active'
        ? h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          dataset: { focus: `cp-proj-complete:${project.projectId}` },
          onclick: () => onSetStatus(project, 'completed'),
        }, t('cpProjectsCompleteBtn'))
        : project.status === 'completed'
          ? h('button', {
            type: 'button',
            class: 'cp-action-btn',
            disabled: busy ? true : null,
            dataset: { focus: `cp-proj-reopen:${project.projectId}` },
            onclick: () => onSetStatus(project, 'active'),
          }, t('cpProjectsReopenBtn'))
          : null,
      project.status !== 'archived'
        ? h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          dataset: { focus: `cp-proj-archive:${project.projectId}` },
          onclick: () => onSetStatus(project, 'archived'),
        }, t('cpProjectsArchiveBtn'))
        : h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          dataset: { focus: `cp-proj-restore:${project.projectId}` },
          onclick: () => onSetStatus(project, 'active'),
        }, t('cpProjectsRestoreBtn'))));
}

export function renderEdgeEditorForm({ ed, threads, busy, onSubmit, onCancel, onTouch }) {
  if (!ed) return null;
  const unarchived = (threads ?? []).filter((th) => !th.archived);
  const upCandidates = unarchived.filter((th) => th.id !== ed.threadId);
  return h('form', { class: 'cp-create-form', onsubmit: onSubmit },
    h('div', { class: 'cp-form-grid' },
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpProjectsDagDownstreamLabel')),
        h('select', {
          class: 'cp-select',
          required: true,
          disabled: busy ? true : null,
          dataset: { focus: 'cp-dag-down' },
          onchange: (e) => {
            ed.threadId = e.target.value;
            if (ed.dependsOnThreadId === ed.threadId) ed.dependsOnThreadId = '';
            ed.error = null;
            onTouch();
          },
        },
        h('option', { value: '', selected: !ed.threadId }, t('cpProjectsDagDownstreamPlaceholder')),
        unarchived.map((th) => h('option', { value: th.id, selected: ed.threadId === th.id }, th.title)))),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('threadDepAddUpstreamLabel')),
        h('select', {
          class: 'cp-select',
          required: true,
          disabled: busy ? true : null,
          dataset: { focus: 'cp-dag-up' },
          onchange: (e) => { ed.dependsOnThreadId = e.target.value; ed.error = null; onTouch(); },
        },
        h('option', { value: '', selected: !ed.dependsOnThreadId }, t('threadDepSelectPlaceholder')),
        upCandidates.map((th) => h('option', { value: th.id, selected: ed.dependsOnThreadId === th.id }, th.title)))),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('threadDepSatisfyOnLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'cp-dag-cond' },
          onchange: (e) => { ed.satisfyOn = e.target.value; ed.error = null; onTouch(); },
        },
        ['report_done', 'pr_merged', 'manual'].map((m) =>
          h('option', { value: m, selected: ed.satisfyOn === m }, t(`depSatisfy_${m}`)))))),
    ed.satisfyOn === 'pr_merged'
      ? h('label', { class: 'subtopic-field' },
        h('span', null, t('threadDepPrUrlLabel')),
        h('input', {
          type: 'url',
          required: true,
          value: ed.prUrl,
          placeholder: t('threadDepPrUrlPlaceholder'),
          disabled: busy ? true : null,
          dataset: { focus: 'cp-dag-pr' },
          oninput: (e) => { ed.prUrl = e.target.value; },
        }))
      : null,
    ed.error ? h('p', { class: 'cp-error', role: 'alert' }, ed.error) : null,
    h('div', { class: 'cp-form-actions' },
      h('button', {
        type: 'submit',
        class: 'cp-primary-btn',
        disabled: busy || !ed.threadId || !ed.dependsOnThreadId ? true : null,
      }, t('threadDepAddBtn')),
      h('button', {
        type: 'button',
        class: 'cp-mini-btn',
        disabled: busy ? true : null,
        onclick: onCancel,
      }, t('cpCancelEdit'))));
}
