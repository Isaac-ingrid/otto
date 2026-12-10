// Stage 3 Resident Roles workspace views: sidebar Roles list, Role header controls,
// expandable suggestions strip, right-rail context panel, archive modal, and Home `@slug` router.
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { formatUsd } from './format.js';
import { t, tOr } from './i18n.js';
import { renderDepReadyTargetControls } from './projects-view.js';
import { formatCompactTokens } from './telemetry.js';

export const ROLE_VIEW_I18N_KEYS = [
  'rolesHeading',
  'rolesManageBtn',
  'rolesEmptyHint',
  'rolePreset_observer',
  'rolePreset_triage_readonly',
  'roleStatus_active',
  'roleStatus_paused',
  'roleStatus_archived',
  'rolePauseBtn',
  'roleResumeBtn',
  'roleArchiveBtn',
  'roleRestoreBtn',
  'roleEditBtn',
  'roleSuggestionsTitle',
  'roleSugApproveBtn',
  'roleSugSnoozeBtn',
  'roleSugDismissBtn',
  'roleSugApprovedToast',
  'roleSugSnoozedToast',
  'roleSugDismissedToast',
  'roleSugNoAction',
  'roleCharterTitle',
  'roleScopeTitle',
  'roleScopeAllRepos',
  'roleRoutesRoutinesTitle',
  'roleNoRoutesRoutines',
  'roleMemoryTitle',
  'roleMemoryEmpty',
  'roleMemoryManageBtn',
  'roleTodayUsageTitle',
  'roleTodayTokensCap',
  'roleTodayTokensNoCap',
  'roleDirectHint',
  'roleScopedRoute',
  'rolePlaceholder',
  'roleMentionRoute',
  'roleMentionHint',
  'roleArchiveDialogTitle',
  'roleArchiveDialogCopy',
  'roleArchiveSuccessorLabel',
  'roleArchiveNoSuccessor',
  'roleArchiveExpandScope',
  'roleArchiveScopeMismatch',
  'roleArchiveConfirmBtn',
  'roleArchivedToast',
  'roleRestoredToast',
  'rolePausedToast',
  'roleResumedToast',
  'roleActionFailed',
  'roleEmptyMessages',
  'roleEmptyMessagesHelp',
  'roleOwnedThreadsTitle',
  'roleNoOwnedThreads',
];

/** Detects a leading `@<slug> ` mention on Home targeting an active/paused Resident Role. */
export function parseAtMentionRole(raw, roles) {
  const text = String(raw ?? '');
  const m = /^@([a-z0-9][a-z0-9-]{0,23})\s+([\s\S]*)$/i.exec(text.trimStart());
  if (!m) return null;
  const slug = m[1].toLowerCase();
  const matched = (roles ?? []).find((r) => r.status !== 'archived' && String(r.slug ?? '').toLowerCase() === slug);
  if (!matched) return null;
  return { role: matched, strippedText: m[2].trim() };
}

/** Sidebar status dot color for a Resident Role: --green running, --amber pending/Needs you, gray idle. */
export function roleDotColor(role, busyScopes, attention) {
  if (Boolean(role.runningAuto) || (Array.isArray(busyScopes) && busyScopes.includes(role.roleId))) return 'green pulse';
  const hasAttention = Boolean(role.hasOpenAttention)
    || (Array.isArray(attention) && attention.some((item) => item.roleId === role.roleId));
  if ((role.pendingSuggestions ?? 0) > 0 || hasAttention) return 'amber';
  return 'gray';
}

export function renderSidebarRoles({ roles, selectedRoleId, busyScopes, attention, onManage }) {
  const visible = (roles ?? []).filter((r) => r.status === 'active' || r.status === 'paused');
  return h('section', { class: 'sidebar-roles-section', 'aria-label': t('rolesHeading') },
    h('div', { class: 'sidebar-roles-head' },
      h('span', { class: 'eyebrow' }, t('rolesHeading')),
      h('button', {
        type: 'button',
        class: 'role-manage-link',
        dataset: { action: 'roles', focus: 'sidebar-roles-manage' },
        onclick: onManage ? () => onManage() : null,
      }, t('rolesManageBtn'))),
    visible.length === 0
      ? h('p', { class: 'sidebar-roles-empty' }, t('rolesEmptyHint'))
      : h('nav', { class: 'sidebar-roles-list' },
        visible.map((role) => {
          const active = selectedRoleId === role.roleId;
          const dot = roleDotColor(role, busyScopes, attention);
          const pending = Number(role.pendingSuggestions ?? 0);
          return h('a', {
            class: `sidebar-role-item${active ? ' active' : ''}${role.status === 'paused' ? ' is-paused' : ''}`,
            href: `/app/roles/${role.roleId}`,
            dataset: { navRole: role.roleId, focus: `role:${role.roleId}` },
            'aria-current': active ? 'page' : null,
          },
          h('span', { class: `status-dot ${dot}` }),
          h('span', { class: 'sidebar-role-name' }, role.name),
          h('code', { class: 'sidebar-role-slug' }, `@${role.slug}`),
          pending > 0 ? h('span', { class: 'sidebar-role-badge' }, String(pending)) : null);
        })));
}

export function renderRoleHeaderBar({ role, busyAction, onTogglePause, onOpenArchive, onRestore, onEdit }) {
  if (!role) return null;
  const busy = Boolean(busyAction);
  const presetLabel = tOr(`rolePreset_${role.allowedToolPreset}`, role.allowedToolPreset);
  const statusLabel = tOr(`roleStatus_${role.status}`, role.status);
  return h('div', { class: 'role-banner-inner' },
    h('div', { class: 'role-banner-meta' },
      h('code', { class: 'role-slug-chip' }, `@${role.slug}`),
      h('span', { class: 'cp-badge' }, presetLabel),
      h('span', { class: `cp-badge status-${role.status}` }, statusLabel)),
    h('div', { class: 'scope-banner-actions' },
      role.status !== 'archived'
        ? h('button', {
          type: 'button',
          disabled: busy ? true : null,
          dataset: { focus: `role-pause:${role.roleId}` },
          onclick: () => onTogglePause(role),
        }, role.status === 'paused' ? t('roleResumeBtn') : t('rolePauseBtn'))
        : null,
      role.status !== 'archived'
        ? h('button', {
          type: 'button',
          disabled: busy ? true : null,
          dataset: { focus: `role-archive:${role.roleId}` },
          onclick: () => onOpenArchive(role),
        }, t('roleArchiveBtn'))
        : h('button', {
          type: 'button',
          disabled: busy ? true : null,
          dataset: { focus: `role-restore:${role.roleId}` },
          onclick: () => onRestore(role),
        }, t('roleRestoreBtn')),
      role.status !== 'archived'
        ? h('button', {
          type: 'button',
          disabled: busy ? true : null,
          dataset: { focus: `role-edit:${role.roleId}` },
          onclick: () => onEdit(role),
        }, t('roleEditBtn'))
        : null,
      h('button', { type: 'button', dataset: { action: 'all' } }, `${t('backToAll')} ↗`)));
}

export function renderRoleSuggestionsStrip({
  role,
  suggestions,
  busyKey,
  selectedRepos = null,
  onSelectRepo = null,
  onDecide,
  onOpenThread = null,
  onOpenMachines = null,
  onEditThread = null,
}) {
  const pending = (suggestions ?? []).filter((s) => s.status === 'pending');
  if (!role || pending.length === 0) return null;
  return h('section', { class: 'role-suggestions-box', 'aria-label': t('roleSuggestionsTitle') },
    h('div', { class: 'role-suggestions-head' },
      h('strong', null, icon('sparkle'), ' ', t('roleSuggestionsTitle')),
      h('span', { class: 'cp-tab-badge warn' }, String(pending.length))),
    h('div', { class: 'role-suggestions-grid' },
      pending.map((sug) => {
        const cardBusy = busyKey === sug.suggestionId;
        const summary = sug.actionSummary?.summary ?? null;
        const depReadyUi = sug.depReady
          ? renderDepReadyTargetControls({
            key: `sug:${sug.suggestionId}`,
            depReady: sug.depReady,
            selectedRepoId: selectedRepos ? selectedRepos.get(sug.suggestionId) : undefined,
            busy: cardBusy || role.status !== 'active',
            onSelectRepo: (val) => onSelectRepo?.(sug.suggestionId, val),
            onConfirm: ({ repoId, targetMode, targetToken }) =>
              onDecide(role.roleId, sug.suggestionId, 'accept', sug.createdAt, { repoId, targetMode, targetToken }),
            onOpenThread,
            onOpenMachines,
            onEditThread,
          })
          : null;
        return h('article', { class: `role-sug-card severity-${sug.severity}`, dataset: { suggestionId: sug.suggestionId } },
          h('div', { class: 'role-sug-head' },
            h('strong', null, sug.title),
            h('span', { class: `cp-badge${sug.severity === 'urgent' ? ' warn' : ''}` }, sug.severity)),
          h('p', { class: 'role-sug-rationale' }, sug.rationale),
          depReadyUi
            ? depReadyUi.infoNode
            : (summary
              ? h('p', { class: 'role-sug-action-summary' }, summary)
              : h('p', { class: 'role-sug-action-empty' }, t('roleSugNoAction'))),
          h('div', { class: 'role-sug-actions' },
            depReadyUi
              ? depReadyUi.actionNodes
              : (summary
                ? h('button', {
                  type: 'button',
                  class: 'button primary',
                  disabled: cardBusy || role.status !== 'active' ? true : null,
                  dataset: { focus: `sug-accept:${sug.suggestionId}` },
                  onclick: () => onDecide(role.roleId, sug.suggestionId, 'accept', sug.createdAt),
                }, t('roleSugApproveBtn'))
                : null),
            h('button', {
              type: 'button',
              class: 'button quiet',
              disabled: cardBusy ? true : null,
              dataset: { focus: `sug-snooze:${sug.suggestionId}` },
              onclick: () => onDecide(role.roleId, sug.suggestionId, 'snooze', sug.createdAt),
            }, t('roleSugSnoozeBtn')),
            h('button', {
              type: 'button',
              class: 'button quiet',
              disabled: cardBusy ? true : null,
              dataset: { focus: `sug-dismiss:${sug.suggestionId}` },
              onclick: () => onDecide(role.roleId, sug.suggestionId, 'dismiss', sug.createdAt),
            }, t('roleSugDismissBtn'))));
      })));
}

export function renderRoleContextPanel({
  role,
  detail,
  threads,
  repos,
  closeButton,
  onOpenMemory,
}) {
  const repoNames = new Map((repos ?? []).map((r) => [r.repoId ?? r.id, r.name]));
  const scopeItems = role.scopeMode === 'all_repos'
    ? [t('roleScopeAllRepos')]
    : (role.scopedRepoIds ?? []).map((id) => repoNames.get(id) ?? id);
  const routes = (detail?.routes ?? []).filter((rt) => rt.targetRoleId === role.roleId);
  const routines = detail?.routinesByRole?.[role.roleId] ?? [];
  const roleNotes = detail?.notesByRole?.[role.roleId] ?? [];
  const ownedThreads = (threads ?? []).filter((th) => th.ownerRoleId === role.roleId && !th.archived);
  const todayTokens = Number(role.todayTokens ?? 0);
  const todayCostUsd = Number(role.todayCostUsd ?? 0);
  const usageLabel = role.dailyTokenCap !== null && role.dailyTokenCap !== undefined
    ? t('roleTodayTokensCap', {
      used: formatCompactTokens(todayTokens),
      cap: formatCompactTokens(role.dailyTokenCap),
      usd: formatUsd(todayCostUsd),
    })
    : t('roleTodayTokensNoCap', {
      used: formatCompactTokens(todayTokens),
      usd: formatUsd(todayCostUsd),
    });

  return [
    h('header', { class: 'context-header' }, h('h2', null, t('rolesHeading')), closeButton),
    h('section', { class: 'context-section' },
      h('h3', { class: 'thread-detail-title' }, role.name),
      h('code', { class: 'role-slug-chip' }, `@${role.slug}`)),
    h('section', { class: 'context-section' },
      h('h3', { class: 'section-title' }, t('roleCharterTitle')),
      h('p', { class: 'role-charter-copy' }, role.soulText)),
    h('section', { class: 'context-section' },
      h('h3', { class: 'section-title' }, t('roleScopeTitle')),
      h('div', { class: 'thread-badge-row' },
        scopeItems.map((label) => h('span', { class: 'cp-badge' }, icon('folder'), ' ', label)))),
    h('section', { class: 'context-section' },
      h('h3', { class: 'section-title' }, t('roleTodayUsageTitle')),
      h('p', { class: 'muted-copy role-usage-line' }, usageLabel)),
    h('section', { class: 'context-section' },
      h('h3', { class: 'section-title' }, t('roleOwnedThreadsTitle'), h('span', null, String(ownedThreads.length))),
      ownedThreads.length === 0
        ? h('p', { class: 'muted-copy' }, t('roleNoOwnedThreads'))
        : ownedThreads.slice(0, 8).map((th) => h('a', {
          class: 'running-item',
          href: `/app/threads/${th.id}`,
          dataset: { nav: th.id },
        },
        h('span', null, h('strong', null, th.title)),
        h('span', { class: `status-dot ${th.state === 'running' ? 'green' : th.state === 'waiting_you' ? 'amber' : 'gray'}` })))),
    h('section', { class: 'context-section' },
      h('h3', { class: 'section-title' }, t('roleRoutesRoutinesTitle'), h('span', null, String(routes.length + routines.length))),
      routes.length === 0 && routines.length === 0
        ? h('p', { class: 'muted-copy' }, t('roleNoRoutesRoutines'))
        : [
          ...routes.map((rt) => h('div', { class: 'thread-plan-card' },
            h('div', { class: 'thread-plan-top' },
              h('span', null, icon('route'), ' ', `${rt.source} · ${rt.repoPattern}`),
              h('span', { class: `cp-badge${rt.enabled ? ' accent' : ''}` }, rt.enabled ? 'ON' : 'OFF')),
            h('p', { class: 'thread-plan-body' }, (rt.eventTypes ?? []).join(', ')))),
          ...routines.map((rtn) => h('div', { class: 'thread-plan-card' },
            h('div', { class: 'thread-plan-top' },
              h('span', null, icon('repeat'), ' ', rtn.cron ?? rtn.scheduleKind),
              h('span', { class: 'cp-badge' }, rtn.status)),
            h('p', { class: 'thread-plan-body' }, rtn.instruction))),
        ]),
    h('section', { class: 'context-section' },
      h('div', { class: 'role-memory-head' },
        h('h3', { class: 'section-title' }, t('roleMemoryTitle'), h('span', null, String(roleNotes.length))),
        h('button', {
          type: 'button',
          class: 'link-btn',
          onclick: () => onOpenMemory(role.roleId),
        }, t('roleMemoryManageBtn'))),
      roleNotes.length === 0
        ? h('p', { class: 'muted-copy' }, t('roleMemoryEmpty'))
        : roleNotes.slice(0, 6).map((note) => h('div', { class: 'thread-plan-card' },
          h('p', { class: 'thread-plan-body' }, note.text)))),
  ];
}

export function renderRoleArchiveDialog({ role, roles, draft, onChange, onConfirm, onCancel }) {
  const candidates = (roles ?? []).filter((r) => r.status === 'active' && r.roleId !== role.roleId);
  const busy = Boolean(draft.saving);
  return h('div', { class: 'subtopic-form' },
    h('p', { class: 'dialog-copy' }, t('roleArchiveDialogCopy', { name: role.name })),
    h('label', { class: 'subtopic-field', for: 'role-archive-successor' },
      h('span', null, t('roleArchiveSuccessorLabel')),
      h('select', {
        id: 'role-archive-successor',
        disabled: busy ? true : null,
        onchange: (e) => onChange({ successorRoleId: e.target.value, needsExpand: false, expandScope: false, error: null }),
      },
      h('option', { value: '', selected: !draft.successorRoleId ? true : null }, t('roleArchiveNoSuccessor')),
      candidates.map((c) => h('option', { value: c.roleId, selected: draft.successorRoleId === c.roleId ? true : null }, `${c.name} (@${c.slug})`)))),
    draft.needsExpand
      ? h('div', { class: 'role-archive-expand-box' },
        Array.isArray(draft.missingRepoNames) && draft.missingRepoNames.length > 0
          ? h('div', { class: 'thread-badge-row' },
            draft.missingRepoNames.map((label) => h('span', { class: 'cp-badge warn' }, icon('folder'), ' ', label)))
          : null,
        h('label', { class: 'cp-check-inline' },
          h('input', {
            type: 'checkbox',
            checked: Boolean(draft.expandScope),
            disabled: busy ? true : null,
            dataset: { focus: 'role-archive-expand' },
            onchange: (e) => onChange({ expandScope: e.target.checked }),
          }),
          h('span', null, t('roleArchiveExpandScope'))))
      : null,
    draft.error ? h('p', { class: 'directory-error', role: 'alert' }, draft.error) : null,
    h('div', { class: 'directory-footer' },
      h('button', { type: 'button', class: 'button', disabled: busy ? true : null, onclick: () => onCancel() }, t('close')),
      h('button', {
        type: 'button',
        class: 'button danger',
        disabled: busy || (draft.needsExpand && !draft.expandScope) ? true : null,
        onclick: () => onConfirm(),
      }, t('roleArchiveConfirmBtn'))));
}
