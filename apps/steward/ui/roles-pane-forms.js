// Pure form renderers and draft validators for Resident Roles Control Plane tab (ADR-0024 / ADR-0016).
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles, stable dataset.focus keys.
import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';
import { MANAGED_SKILL_INDEX_BUDGET, estimateRoleSkillIndexChars } from './managed-skills-pane.js';
import { formatCompactTokens } from './telemetry.js';

export const ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const ROLE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const MAX_DAILY_TOKEN_CAP = 100_000_000;
export const MAX_ROLE_CONCURRENT_WORKERS = 64;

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
    autoFanout: false,
    maxConcurrentWorkers: '',
    skillBindings: [],
    skillsDirty: false,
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
    autoFanout: Boolean(r.autoFanout),
    maxConcurrentWorkers: r.maxConcurrentWorkers !== null && r.maxConcurrentWorkers !== undefined ? String(r.maxConcurrentWorkers) : '',
    skillBindings: Array.isArray(r.skillBindings)
      ? r.skillBindings.map((b) => ({
        skillId: b.skillId,
        attachMode: b.attachMode || 'on_demand',
        priority: Number(b.priority ?? 100),
      }))
      : [],
    skillsDirty: false,
    error: null,
  };
}

const ROUTE_DEFAULT_EVENTS = {
  github: 'pull_request.opened, pull_request.synchronize',
  gitlab: 'merge_request.open, merge_request.update',
  linear: 'issue.create, issue.update, comment.create',
  generic: 'incident.triggered',
};

const ROUTE_GENERIC_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function parseCsvList(raw, maxItems = 24) {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, maxItems);
}

export function emptyRouteDraft(defaultRoleId = '') {
  return {
    isEdit: false,
    routeId: '',
    source: 'github',
    genericSlug: '',
    repoId: '',
    repoPattern: '*',
    eventTypesText: ROUTE_DEFAULT_EVENTS.github,
    targetRoleId: defaultRoleId,
    threadStrategy: 'by_external_ref',
    priority: 100,
    enabled: true,
    filterTeamsText: '',
    filterProjectsText: '',
    filterLabelsText: '',
    filterStatesText: '',
    filter: null,
    error: null,
  };
}

export function routeDraftFromRow(rt) {
  const rawSrc = String(rt?.source ?? 'github').trim().toLowerCase();
  const isGeneric = rawSrc.startsWith('generic:');
  return {
    isEdit: true,
    routeId: rt.routeId ?? '',
    source: isGeneric ? 'generic' : rawSrc,
    genericSlug: isGeneric ? rawSrc.slice('generic:'.length) : '',
    repoId: rt.repoId ?? '',
    repoPattern: rt.repoPattern ?? '*',
    eventTypesText: Array.isArray(rt.eventTypes) ? rt.eventTypes.join(', ') : '',
    targetRoleId: rt.targetRoleId ?? '',
    threadStrategy: rt.threadStrategy === 'role_home' ? 'role_home' : 'by_external_ref',
    priority: typeof rt.priority === 'number' && Number.isFinite(rt.priority) ? Math.trunc(rt.priority) : 100,
    enabled: rt.enabled !== false,
    filterTeamsText: Array.isArray(rt.filter?.teams) ? rt.filter.teams.join(', ') : '',
    filterProjectsText: Array.isArray(rt.filter?.projects) ? rt.filter.projects.join(', ') : '',
    filterLabelsText: Array.isArray(rt.filter?.labels) ? rt.filter.labels.join(', ') : '',
    filterStatesText: Array.isArray(rt.filter?.states) ? rt.filter.states.join(', ') : '',
    filter: null,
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
  const rawMaxConc = String(ed?.maxConcurrentWorkers ?? '').trim();
  const maxConcNum = rawMaxConc === '' ? null : Number(rawMaxConc);
  if (maxConcNum !== null && (!Number.isInteger(maxConcNum) || maxConcNum < 1 || maxConcNum > MAX_ROLE_CONCURRENT_WORKERS)) {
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
      autoFanout: Boolean(ed?.autoFanout),
      maxConcurrentWorkers: maxConcNum,
    },
  };
}

/** Validates an Inbound Route editor draft symmetrically with `InboundRouteUpsertSchema`. */
export function validateRouteDraft(ed) {
  const routeId = (String(ed?.routeId ?? '').trim() || `rt_${Date.now().toString(36)}`).toLowerCase();
  const eventTypes = String(ed?.eventTypesText ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  const rawSource = ed?.source === undefined || ed?.source === null || ed?.source === ''
    ? 'github'
    : String(ed.source).trim().toLowerCase();
  let source = null;
  if (rawSource === 'github' || rawSource === 'gitlab' || rawSource === 'linear') {
    source = rawSource;
  } else if (rawSource === 'generic') {
    const slug = String(ed?.genericSlug ?? '').trim().toLowerCase();
    if (ROUTE_GENERIC_SLUG_RE.test(slug)) source = `generic:${slug}`;
  } else if (rawSource.startsWith('generic:')) {
    const slug = rawSource.slice('generic:'.length);
    if (ROUTE_GENERIC_SLUG_RE.test(slug)) source = `generic:${slug}`;
  }
  if (!source) {
    return { ok: false, errorKey: 'cpRolesRouteErrSlug' };
  }
  if (!ed?.targetRoleId) {
    return { ok: false, errorKey: 'cpRolesRouteErrTarget' };
  }
  if (eventTypes.length === 0) {
    return { ok: false, errorKey: 'cpRolesRouteErrEvents' };
  }
  const isNonGit = source === 'linear' || source.startsWith('generic:');
  const teams = isNonGit ? parseCsvList(ed.filterTeamsText) : [];
  const projects = isNonGit ? parseCsvList(ed.filterProjectsText) : [];
  const labels = isNonGit ? parseCsvList(ed.filterLabelsText) : [];
  const states = isNonGit ? parseCsvList(ed.filterStatesText) : [];
  let filter = null;
  if (isNonGit) {
    if (teams.length || projects.length || labels.length || states.length) {
      filter = {
        ...(teams.length ? { teams } : {}),
        ...(projects.length ? { projects } : {}),
        ...(labels.length ? { labels } : {}),
        ...(states.length ? { states } : {}),
      };
    } else if (ed.filter && typeof ed.filter === 'object') {
      filter = ed.filter;
    }
  }
  const priority =
    typeof ed.priority === 'number' && Number.isFinite(ed.priority)
      ? Math.max(0, Math.min(10_000, Math.trunc(ed.priority)))
      : 100;
  return {
    ok: true,
    payload: {
      action: 'upsert',
      routeId,
      source,
      repoId: isNonGit ? (ed.repoId || null) : null,
      repoPattern: source === 'linear' ? '*' : (String(ed.repoPattern ?? '').trim() || '*'),
      eventTypes,
      targetRoleId: ed.targetRoleId,
      threadStrategy: ed.threadStrategy === 'role_home' ? 'role_home' : 'by_external_ref',
      priority,
      ...(filter ? { filter } : {}),
      enabled: ed.enabled !== false,
    },
  };
}

export function renderRoleEditorForm({ ed, repos, managedSkills = [], busy, onSubmit, onCancel, onTouch }) {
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
        })),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesMaxConcLabel')),
        h('input', {
          type: 'number',
          min: '1',
          max: String(MAX_ROLE_CONCURRENT_WORKERS),
          value: ed.maxConcurrentWorkers ?? '',
          placeholder: t('cpRolesMaxConcPlaceholder'),
          disabled: busy ? true : null,
          dataset: { focus: 'role-ed-maxconc' },
          oninput: (e) => { ed.maxConcurrentWorkers = e.target.value; },
        }))),
    h('label', { class: 'cp-check-inline role-autofanout-check' },
      h('input', {
        type: 'checkbox',
        checked: Boolean(ed.autoFanout),
        disabled: busy ? true : null,
        dataset: { focus: 'role-ed-autofanout' },
        onchange: (e) => { ed.autoFanout = e.target.checked; onTouch(); },
      }),
      h('span', null, t('cpRolesAutoFanoutLabel')),
      h('span', { class: 'cp-meta' }, t('cpRolesAutoFanoutHint'))),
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
    (() => {
      const skillsList = Array.isArray(managedSkills) ? managedSkills : [];
      const bindings = Array.isArray(ed.skillBindings) ? ed.skillBindings : [];
      const bySkillId = new Map(bindings.map((b) => [b.skillId, b]));
      const estChars = estimateRoleSkillIndexChars(bindings, skillsList);
      const overBudget = estChars > MANAGED_SKILL_INDEX_BUDGET;
      const atMaxSkills = bindings.length >= 12;
      return h('div', { class: 'role-skills-bind-box', dataset: { roleSkillsBinder: '1' } },
        h('div', { class: 'role-skills-bind-head' },
          h('strong', null, t('cpRoleSkillsTitle')),
          bindings.length > 0
            ? h('span', { class: `cp-meta${overBudget ? ' is-warn' : ''}` },
              overBudget
                ? t('cpRoleSkillIndexBudgetOver', { used: String(estChars), max: String(MANAGED_SKILL_INDEX_BUDGET) })
                : t('cpRoleSkillIndexBudgetOk', { used: String(estChars), max: String(MANAGED_SKILL_INDEX_BUDGET) }))
            : null),
        atMaxSkills ? h('p', { class: 'cp-meta' }, t('cpRoleSkillsMaxErr')) : null,
        skillsList.length === 0
          ? h('p', { class: 'cp-meta' }, t('cpRoleSkillsEmptyLib'))
          : h('div', { class: 'role-skills-bind-list' },
            skillsList.map((sk) => {
              const cur = bySkillId.get(sk.skillId) ?? null;
              return h('div', { class: 'role-skill-bind-row', dataset: { bindSkillSlug: sk.slug } },
                h('label', { class: 'cp-check-inline' },
                  h('input', {
                    type: 'checkbox',
                    checked: Boolean(cur),
                    disabled: busy || (!cur && atMaxSkills) ? true : null,
                    dataset: { focus: `role-ed-skill:${sk.skillId}` },
                    onchange: (e) => {
                      ed.skillsDirty = true;
                      if (e.target.checked) {
                        if (bindings.length >= 12) return;
                        ed.skillBindings = [...bindings, { skillId: sk.skillId, attachMode: 'on_demand', priority: 100, priorityDraft: '100' }];
                      } else {
                        ed.skillBindings = bindings.filter((b) => b.skillId !== sk.skillId);
                      }
                      onTouch();
                    },
                  }),
                  h('span', null, `${sk.name} (${sk.slug})`)),
                cur
                  ? [
                    h('select', {
                      class: 'cp-select',
                      'aria-label': `${sk.name} ${t('cpRoleSkillsTitle')}`,
                      disabled: busy ? true : null,
                      dataset: { focus: `role-ed-skill-mode:${sk.skillId}` },
                      onchange: (e) => {
                        ed.skillsDirty = true;
                        cur.attachMode = e.target.value;
                        onTouch();
                      },
                    }, ['always_worker', 'on_demand', 'role_only'].map((m) =>
                      h('option', { value: m, selected: cur.attachMode === m }, t(`cpRoleSkillMode_${m}`)))),
                    h('input', {
                      type: 'number',
                      class: 'role-skill-prio-input',
                      min: '0',
                      max: '10000',
                      value: cur.priorityDraft !== undefined ? String(cur.priorityDraft) : String(cur.priority ?? 100),
                      'aria-label': `${sk.name} ${t('cpRoleSkillPriorityLabel')}`,
                      title: t('cpRoleSkillPriorityLabel'),
                      disabled: busy ? true : null,
                      dataset: { focus: `role-ed-skill-prio:${sk.skillId}` },
                      oninput: (e) => {
                        ed.skillsDirty = true;
                        cur.priorityDraft = e.target.value;
                        if (e.target.value !== '' && Number.isFinite(Number(e.target.value))) {
                          cur.priority = Number(e.target.value);
                        }
                      },
                    }),
                  ]
                  : null);
            })));
    })(),
    ed.error ? h('p', { class: 'cp-error', role: 'alert' }, ed.error) : null,
    h('div', { class: 'cp-form-actions' },
      h('button', { type: 'submit', class: 'cp-primary-btn', dataset: { focus: 'role-ed-save' }, disabled: busy ? true : null }, t('cpRolesSaveBtn')),
      h('button', { type: 'button', class: 'cp-mini-btn', disabled: busy ? true : null, onclick: onCancel }, t('cpCancelEdit'))));
}

export function renderRouteEditorForm({ ed, activeRoles, repos = [], busy, onSubmit, onCancel, onTouch }) {
  if (!ed) return null;
  const rawSrc = String(ed.source ?? 'github');
  const sourceKind = rawSrc.startsWith('generic:') ? 'generic' : rawSrc;
  const effectiveGenericSlug = ed.genericSlug || (rawSrc.startsWith('generic:') ? rawSrc.slice('generic:'.length) : '');
  const isNonGit = sourceKind === 'linear' || sourceKind === 'generic';
  const defaultEventsValues = Object.values(ROUTE_DEFAULT_EVENTS);
  const eventsPlaceholder = ROUTE_DEFAULT_EVENTS[sourceKind] ?? ROUTE_DEFAULT_EVENTS.github;
  return h('form', { class: 'cp-create-form', onsubmit: onSubmit },
    h('div', { class: 'cp-form-grid' },
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesRouteSourceLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'route-ed-source' },
          onchange: (e) => {
            const nextSrc = e.target.value;
            ed.source = nextSrc;
            const curEvents = String(ed.eventTypesText ?? '').trim();
            if (!curEvents || defaultEventsValues.includes(curEvents)) {
              ed.eventTypesText = ROUTE_DEFAULT_EVENTS[nextSrc] ?? ROUTE_DEFAULT_EVENTS.github;
            }
            if (nextSrc === 'linear') ed.repoPattern = '*';
            if (nextSrc === 'github' || nextSrc === 'gitlab') {
              ed.repoId = '';
              ed.filterTeamsText = '';
              ed.filterProjectsText = '';
              ed.filterLabelsText = '';
              ed.filterStatesText = '';
              ed.filter = null;
            }
            onTouch();
          },
        },
        h('option', { value: 'github', selected: sourceKind === 'github' }, 'GitHub'),
        h('option', { value: 'gitlab', selected: sourceKind === 'gitlab' }, 'GitLab'),
        h('option', { value: 'linear', selected: sourceKind === 'linear' }, 'Linear'),
        h('option', { value: 'generic', selected: sourceKind === 'generic' }, t('cpRolesRouteSourceGeneric')))),
      sourceKind === 'generic'
        ? h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRolesRouteGenericSlugLabel')),
          h('input', {
            type: 'text',
            value: effectiveGenericSlug,
            placeholder: 'pagerduty',
            disabled: busy ? true : null,
            dataset: { focus: 'route-ed-generic-slug' },
            oninput: (e) => { ed.genericSlug = e.target.value; },
          }))
        : null,
      isNonGit
        ? h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRolesRouteTargetRepoLabel')),
          h('select', {
            class: 'cp-select',
            disabled: busy ? true : null,
            dataset: { focus: 'route-ed-repoid' },
            onchange: (e) => { ed.repoId = e.target.value; onTouch(); },
          },
          h('option', { value: '', selected: !ed.repoId }, t('cpRolesRouteTargetRepoNone')),
          ...repos.map((r) => h('option', { value: r.repoId, selected: ed.repoId === r.repoId }, `${r.name} (${r.repoId})`))))
        : null,
      sourceKind !== 'linear'
        ? h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRolesRoutePatternLabel')),
          h('input', {
            type: 'text',
            value: ed.repoPattern,
            placeholder: 'owner/repo or *',
            title: sourceKind === 'generic' ? t('cpRolesRouteGenericPatternHint') : null,
            disabled: busy ? true : null,
            dataset: { focus: 'route-ed-pattern' },
            oninput: (e) => { ed.repoPattern = e.target.value; },
          }))
        : null,
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesRouteEventsLabel')),
        h('input', {
          type: 'text',
          value: ed.eventTypesText,
          placeholder: eventsPlaceholder,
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
        }, [
          ed.targetRoleId && !activeRoles.some((r) => r.roleId === ed.targetRoleId)
            ? h('option', { value: ed.targetRoleId, selected: true, disabled: true }, `${ed.targetRoleId} (archived)`)
            : null,
          ...activeRoles.map((r) => h('option', { value: r.roleId, selected: ed.targetRoleId === r.roleId }, `${r.name} (@${r.slug})`)),
        ])),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRolesRouteStrategyLabel')),
        h('select', {
          class: 'cp-select',
          disabled: busy ? true : null,
          dataset: { focus: 'route-ed-strategy' },
          onchange: (e) => { ed.threadStrategy = e.target.value; onTouch(); },
        },
        h('option', { value: 'by_external_ref', selected: ed.threadStrategy === 'by_external_ref' }, t('cpRolesRouteStrategyRef')),
        h('option', { value: 'role_home', selected: ed.threadStrategy === 'role_home' }, t('cpRolesRouteStrategyHome')))),
      isNonGit
        ? h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRolesRouteFilterTeamsLabel')),
          h('input', {
            type: 'text',
            value: ed.filterTeamsText || '',
            placeholder: 'ENG, OPS',
            disabled: busy ? true : null,
            dataset: { focus: 'route-ed-filter-teams' },
            oninput: (e) => { ed.filterTeamsText = e.target.value; },
          }))
        : null,
      isNonGit
        ? h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRolesRouteFilterProjectsLabel')),
          h('input', {
            type: 'text',
            value: ed.filterProjectsText || '',
            placeholder: 'Platform',
            disabled: busy ? true : null,
            dataset: { focus: 'route-ed-filter-projects' },
            oninput: (e) => { ed.filterProjectsText = e.target.value; },
          }))
        : null,
      isNonGit
        ? h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRolesRouteFilterLabelsLabel')),
          h('input', {
            type: 'text',
            value: ed.filterLabelsText || '',
            placeholder: 'bug, sev1',
            disabled: busy ? true : null,
            dataset: { focus: 'route-ed-filter-labels' },
            oninput: (e) => { ed.filterLabelsText = e.target.value; },
          }))
        : null,
      isNonGit
        ? h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRolesRouteFilterStatesLabel')),
          h('input', {
            type: 'text',
            value: ed.filterStatesText || '',
            placeholder: 'Triage, In Progress',
            disabled: busy ? true : null,
            dataset: { focus: 'route-ed-filter-states' },
            oninput: (e) => { ed.filterStatesText = e.target.value; },
          }))
        : null),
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
        t('cpRolesTokensStewardWorker', {
          steward: role.dailyTokenCap != null
            ? `${formatCompactTokens(role.todayTokens ?? 0)} / ${formatCompactTokens(role.dailyTokenCap)}`
            : formatCompactTokens(role.todayTokens ?? 0),
          worker: formatCompactTokens(role.todayWorkerTokens ?? 0),
        }))),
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
