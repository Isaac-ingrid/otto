// Pure form renderers and draft validators for Resident Roles Control Plane tab (ADR-0024 / ADR-0016).
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles, stable dataset.focus keys.
import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';
import { formatCompactTokens } from './telemetry.js';

export const ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const ROLE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const MAX_DAILY_TOKEN_CAP = 100_000_000;

export function emptyRoleDraft() {
  return {
    isEdit: false,
    roleId: '',
    slug: '',
    name: '',
    soulText: '',
    scopeMode: 'all_repos',
    scopedRepoIds: [],
    allowedToolPreset: 'triage_readonly',
    workerProfileId: '',
    dailyTokenCap: '',
    error: null,
  };
}

export function draftFromRole(r) {
  return {
    isEdit: true,
    roleId: r.roleId,
    slug: r.slug,
    name: r.name,
    soulText: r.soulText ?? '',
    scopeMode: r.scopeMode === 'selected_repos' ? 'selected_repos' : 'all_repos',
    scopedRepoIds: Array.isArray(r.scopedRepoIds) ? [...r.scopedRepoIds] : [],
    allowedToolPreset: r.allowedToolPreset === 'observer' ? 'observer' : 'triage_readonly',
    workerProfileId: r.workerProfileId ?? '',
    dailyTokenCap: r.dailyTokenCap !== null && r.dailyTokenCap !== undefined ? String(r.dailyTokenCap) : '',
    error: null,
  };
}

export function emptyRouteDraft(defaultRoleId = '') {
  return {
    routeId: '',
    source: 'github',
    repoId: '',
    repoPattern: '*',
    eventTypesText: 'pull_request.opened, pull_request.synchronize',
    targetRoleId: defaultRoleId,
    threadStrategy: 'by_external_ref',
    error: null,
  };
}

/** Validates a Role editor draft symmetrically with `ResidentRoleUpsertSchema`. */
export function validateRoleDraft(ed) {
  const roleId = String(ed?.roleId ?? '').trim().toLowerCase();
  const slug = String(ed?.slug ?? '').trim().toLowerCase();
  const name = String(ed?.name ?? '').trim();
  const soulText = String(ed?.soulText ?? '').trim();
  if (!ROLE_ID_RE.test(roleId) || !ROLE_SLUG_RE.test(slug) || !name || !soulText) {
    return { ok: false, errorKey: 'cpRolesInvalidInput' };
  }
  const rawCap = String(ed?.dailyTokenCap ?? '').trim();
  const capNum = rawCap === '' ? null : Number(rawCap);
  if (capNum !== null && (!Number.isInteger(capNum) || capNum < 1 || capNum > MAX_DAILY_TOKEN_CAP)) {
    return { ok: false, errorKey: 'cpRolesInvalidInput' };
  }
  return {
    ok: true,
    payload: {
      action: 'upsert',
      roleId,
      slug,
      name,
      soulText,
      scopeMode: ed.scopeMode === 'selected_repos' ? 'selected_repos' : 'all_repos',
      scopedRepoIds: ed.scopeMode === 'selected_repos' ? [...(ed.scopedRepoIds ?? [])] : [],
      allowedToolPreset: ed.allowedToolPreset === 'observer' ? 'observer' : 'triage_readonly',
      workerProfileId: ed.workerProfileId || null,
      dailyTokenCap: capNum,
    },
  };
}

/** Validates an Inbound Route editor draft symmetrically with `InboundRouteUpsertSchema`. */
export function validateRouteDraft(ed) {
  const routeId = (String(ed?.routeId ?? '').trim() || `rt_${Date.now().toString(36)}`).toLowerCase();
  const eventTypes = String(ed?.eventTypesText ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  if (!ed?.targetRoleId || eventTypes.length === 0) {
    return { ok: false, errorKey: 'cpRolesInvalidInput' };
  }
  return {
    ok: true,
    payload: {
      action: 'upsert',
      routeId,
      source: ed.source === 'gitlab' ? 'gitlab' : 'github',
      repoId: ed.repoId || null,
      repoPattern: String(ed.repoPattern ?? '').trim() || '*',
      eventTypes,
      targetRoleId: ed.targetRoleId,
      threadStrategy: ed.threadStrategy === 'role_home' ? 'role_home' : 'by_external_ref',
      enabled: true,
    },
  };
}

export function renderRoleEditorForm({ ed, repos, busy, onSubmit, onCancel, onTouch }) {
  if (!ed) return null;
  return h('form', { class: 'cp-create-form', onsubmit: onSubmit },
    h('div', { class: 'cp-form-grid' },
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesIdLabel')),
        h('input', {
          type: 'text',
          value: ed.roleId,
          disabled: ed.isEdit || busy ? true : null,
          placeholder: 'pr_gatekeeper',
          dataset: { focus: 'role-ed-id' },
          oninput: (e) => { ed.roleId = e.target.value; },
        })),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesSlugLabel')),
        h('input', {
          type: 'text',
          value: ed.slug,
          disabled: busy ? true : null,
          placeholder: 'pr-gate',
          dataset: { focus: 'role-ed-slug' },
          oninput: (e) => { ed.slug = e.target.value; },
        })),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesNameLabel')),
        h('input', {
          type: 'text',
          value: ed.name,
          disabled: busy ? true : null,
          dataset: { focus: 'role-ed-name' },
          oninput: (e) => { ed.name = e.target.value; },
        })),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesPresetLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'role-ed-preset' },
          onchange: (e) => { ed.allowedToolPreset = e.target.value; onTouch(); },
        }, ['triage_readonly', 'observer'].map((p) =>
          h('option', { value: p, selected: ed.allowedToolPreset === p }, t(`rolePreset_${p}`))))),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesScopeLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'role-ed-scope' },
          onchange: (e) => { ed.scopeMode = e.target.value; onTouch(); },
        },
        h('option', { value: 'all_repos', selected: ed.scopeMode === 'all_repos' }, t('cpRolesScopeAll')),
        h('option', { value: 'selected_repos', selected: ed.scopeMode === 'selected_repos' }, t('cpRolesScopeSelected')))),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesDailyCapLabel')),
        h('input', {
          type: 'number',
          min: '1',
          max: String(MAX_DAILY_TOKEN_CAP),
          value: ed.dailyTokenCap,
          placeholder: t('cpRolesDailyCapPlaceholder'),
          disabled: busy ? true : null,
          dataset: { focus: 'role-ed-cap' },
          oninput: (e) => { ed.dailyTokenCap = e.target.value; },
        }))),
    ed.scopeMode === 'selected_repos' && repos.length > 0
      ? h('div', { class: 'role-repo-checks' },
        repos.map((repo) => h('label', { class: 'cp-check-inline' },
          h('input', {
            type: 'checkbox',
            checked: ed.scopedRepoIds.includes(repo.repoId),
            disabled: busy ? true : null,
            dataset: { focus: `role-ed-repo:${repo.repoId}` },
            onchange: (e) => {
              if (e.target.checked) ed.scopedRepoIds = [...new Set([...ed.scopedRepoIds, repo.repoId])];
              else ed.scopedRepoIds = ed.scopedRepoIds.filter((id) => id !== repo.repoId);
              onTouch();
            },
          }),
          h('span', null, repo.name))))
      : null,
    h('label', { class: 'subtopic-field' },
      h('span', null, t('cpRolesCharterLabel')),
      h('textarea', {
        class: 'cp-textarea',
        rows: 4,
        maxlength: 4000,
        placeholder: t('cpRolesCharterPlaceholder'),
        disabled: busy ? true : null,
        dataset: { focus: 'role-ed-charter' },
        oninput: (e) => { ed.soulText = e.target.value; },
      }, ed.soulText)),
    ed.error ? h('p', { class: 'cp-error', role: 'alert' }, ed.error) : null,
    h('div', { class: 'cp-form-actions' },
      h('button', { type: 'submit', class: 'cp-primary-btn', disabled: busy ? true : null }, t('cpRolesSaveBtn')),
      h('button', { type: 'button', class: 'cp-mini-btn', disabled: busy ? true : null, onclick: onCancel }, t('cpCancelEdit'))));
}

export function renderRouteEditorForm({ ed, activeRoles, busy, onSubmit, onCancel, onTouch }) {
  if (!ed) return null;
  return h('form', { class: 'cp-create-form', onsubmit: onSubmit },
    h('div', { class: 'cp-form-grid' },
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesRouteSourceLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'route-ed-source' },
          onchange: (e) => { ed.source = e.target.value; onTouch(); },
        }, ['github', 'gitlab'].map((src) => h('option', { value: src, selected: ed.source === src }, src)))),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesRoutePatternLabel')),
        h('input', {
          type: 'text',
          value: ed.repoPattern,
          placeholder: 'owner/repo or *',
          disabled: busy ? true : null,
          dataset: { focus: 'route-ed-pattern' },
          oninput: (e) => { ed.repoPattern = e.target.value; },
        })),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesRouteEventsLabel')),
        h('input', {
          type: 'text',
          value: ed.eventTypesText,
          disabled: busy ? true : null,
          dataset: { focus: 'route-ed-events' },
          oninput: (e) => { ed.eventTypesText = e.target.value; },
        })),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesRouteTargetLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'route-ed-target' },
          onchange: (e) => { ed.targetRoleId = e.target.value; onTouch(); },
        }, activeRoles.map((r) => h('option', { value: r.roleId, selected: ed.targetRoleId === r.roleId }, `${r.name} (@${r.slug})`)))),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesRouteStrategyLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'route-ed-strategy' },
          onchange: (e) => { ed.threadStrategy = e.target.value; onTouch(); },
        },
        h('option', { value: 'by_external_ref', selected: ed.threadStrategy === 'by_external_ref' }, t('cpRolesRouteStrategyRef')),
        h('option', { value: 'role_home', selected: ed.threadStrategy === 'role_home' }, t('cpRolesRouteStrategyHome'))))),
    ed.error ? h('p', { class: 'cp-error', role: 'alert' }, ed.error) : null,
    h('div', { class: 'cp-form-actions' },
      h('button', { type: 'submit', class: 'cp-primary-btn', disabled: busy ? true : null }, t('cpRolesSaveBtn')),
      h('button', { type: 'button', class: 'cp-mini-btn', disabled: busy ? true : null, onclick: onCancel }, t('cpCancelEdit'))));
}

export function renderRoleListCard({ role, busy, onOpenRole, onEditRole, onToggleStatus }) {
  return h('article', { class: `cp-card${role.status === 'archived' ? ' muted' : ''}` },
    h('div', { class: 'cp-card-head' },
      h('div', { class: 'cp-badges' },
        h('strong', null, role.name),
        h('code', null, `@${role.slug}`),
        h('span', { class: `cp-badge status-${role.status}` }, tOr(`roleStatus_${role.status}`, role.status)),
        h('span', { class: 'cp-badge' }, tOr(`rolePreset_${role.allowedToolPreset}`, role.allowedToolPreset)),
        role.pendingSuggestions > 0 ? h('span', { class: 'cp-badge warn' }, String(role.pendingSuggestions)) : null),
      h('span', { class: 'cp-meta' },
        role.dailyTokenCap != null
          ? `${formatCompactTokens(role.todayTokens ?? 0)} / ${formatCompactTokens(role.dailyTokenCap)} tok`
          : `${formatCompactTokens(role.todayTokens ?? 0)} tok`)),
    h('p', { class: 'cp-note-text' }, role.soulText),
    h('div', { class: 'cp-card-actions' },
      h('button', { type: 'button', class: 'cp-action-btn', onclick: () => onOpenRole?.(role.roleId) }, t('cpRolesOpenViewBtn')),
      role.status !== 'archived'
        ? h('button', { type: 'button', class: 'cp-action-btn', disabled: busy ? true : null, onclick: () => onEditRole(role) }, t('roleEditBtn'))
        : null,
      role.status !== 'archived'
        ? h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          onclick: () => onToggleStatus(role, role.status === 'paused' ? 'active' : 'paused'),
        }, role.status === 'paused' ? t('roleResumeBtn') : t('rolePauseBtn'))
        : h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          onclick: () => onToggleStatus(role, 'active'),
        }, t('roleRestoreBtn'))));
}
