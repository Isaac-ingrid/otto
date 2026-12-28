// Stage 3 Resident Roles workspace views: sidebar Roles list, Role header controls,
// expandable suggestions strip, right-rail context panel, archive modal, and Home `@slug` router.
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { formatUsd } from './format.js';
import { t, tOr } from './i18n.js';
import { renderDepReadyTargetControls } from './projects-view.js';
import { launchPlanErrorMessage } from './fanout-view.js';
import { formatCompactTokens } from './telemetry.js';

export const ROLE_VIEW_I18N_KEYS = [
  'pbTitle', 'pbAdopt', 'pbOnce', 'pbEdit', 'pbActive', 'pbLoaded', 'pbVerified', 'pbUndo', 'pbConflict', 'pbRule', 'pbPolicy', 'pbSkills', 'pbVerify', 'pbForbidden', 'pbOnceHint', 'pbWorkflow', 'pbPrinciple', 'pbDeliverable', 'pbBase',
  'sugChangesTitle',
  'sugChangeSkillUpdated',
  'sugChangeSkillAdded',
  'sugChangeSkillRemoved',
  'sugChangeTarget_deviceId',
  'sugChangeTarget_agent',
  'sugChangeTarget_repoId',
  'sugChangeTarget_profileId',
  'sugChangeScopeLeg',
  'sugChangeScopeArchitect',
  'sugRestampBtn',
  'roleSugRestampedToast',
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
  'rotateSessionBtn',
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

export function renderRoleHeaderBar({ role, busyAction, onTogglePause, onOpenArchive, onRestore, onEdit, onRotateSession }) {
  if (!role) return null;
  const busy = Boolean(busyAction);
  const presetLabel = tOr(`rolePreset_${role.allowedToolPreset}`, role.allowedToolPreset);
  const statusLabel = tOr(`roleStatus_${role.status}`, role.status);
  const gen = role.sessionGeneration ?? 1;
  return h('div', { class: 'role-banner-inner' },
    h('div', { class: 'role-banner-meta' },
      h('code', { class: 'role-slug-chip' }, `@${role.slug}`),
      h('span', { class: 'cp-badge' }, presetLabel),
      h('span', { class: `cp-badge status-${role.status}` }, statusLabel)),
    h('div', { class: 'scope-banner-actions' },
      role.status !== 'archived' && onRotateSession
        ? h('button', {
          type: 'button',
          disabled: busy ? true : null,
          dataset: { focus: `role-rotate:${role.roleId}` },
          onclick: () => onRotateSession(role),
        }, t('rotateSessionBtn', { gen }))
        : null,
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

const RESTAMPABLE_PLAN_CODES = new Set(['skill_changed', 'plan_target_changed', 'machine_offline', 'capacity_exceeded']);

/**
 * UX-3: Localized one-line description of a stamped-vs-live difference. Accepts both launch_plan
 * changes (`kind: 'skill' | 'target'`) and bare start_worker skill changes (`{ slug, from, to }`).
 */
export function formatSuggestionChange(change) {
  if (!change || typeof change !== 'object') return '';
  const scope = change.scope === 'architect'
    ? `${t('sugChangeScopeArchitect')} · `
    : change.legId
      ? `${t('sugChangeScopeLeg', { leg: change.legId })} · `
      : '';
  const sha = (v) => (v ? String(v).slice(0, 7) : '—');
  if (change.kind === 'target') {
    const from = change.fromLabel ?? change.from ?? '—';
    const to = change.toLabel ?? change.to ?? '—';
    return `${scope}${tOr(`sugChangeTarget_${change.field}`, change.field)}: ${from} → ${to}`;
  }
  if (change.from === null || change.from === undefined) {
    return `${scope}${t('sugChangeSkillAdded', { slug: change.slug, to: sha(change.to) })}`;
  }
  if (change.to === null || change.to === undefined) {
    return `${scope}${t('sugChangeSkillRemoved', { slug: change.slug })}`;
  }
  return `${scope}${t('sugChangeSkillUpdated', { slug: change.slug, from: sha(change.from), to: sha(change.to) })}`;
}

function renderSuggestionChanges(changes, suggestionId) {
  const list = Array.isArray(changes) ? changes : [];
  if (list.length === 0) return null;
  return h('div', { class: 'sug-change-box', dataset: { sugChanges: suggestionId } },
    h('strong', { class: 'sug-change-title' }, t('sugChangesTitle')),
    h('ul', { class: 'sug-change-list' }, list.map((c) => h('li', null, formatSuggestionChange(c)))));
}

export function renderRoleSuggestionsStrip({
  role,
  suggestions,
  busyKey,
  selectedRepos = null,
  onSelectRepo = null,
  onDecide,
  onRefresh = null,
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
        const launchPlan = sug.launchPlan ?? null;
        const isLaunchPlan = sug.proposedAction?.kind === 'launch_plan' || Boolean(launchPlan);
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
        const planLegs = Array.isArray(launchPlan?.legs) && launchPlan.legs.length > 0
          ? launchPlan.legs
          : (Array.isArray(sug.actionSummary?.details?.legs) ? sug.actionSummary.details.legs : []);
        const planReady = launchPlan ? Boolean(launchPlan.ready) : true;
        const planToken = launchPlan?.planTargetToken ?? sug.actionSummary?.details?.planTargetToken ?? null;
        const planSourceCmt = launchPlan?.sourceCommitteeId ?? sug.actionSummary?.details?.sourceCommitteeId ?? null;
        const planExternal = Boolean(launchPlan?.fromExternalRoute ?? sug.actionSummary?.details?.fromExternalRoute);
        const skillDrift = !isLaunchPlan ? (sug.skillDrift ?? null) : null;
        const canRestamp = role.status !== 'archived' && (
          (isLaunchPlan && !planReady && RESTAMPABLE_PLAN_CODES.has(launchPlan?.code))
          || Boolean(skillDrift?.restampable)
        );
        const restampBtn = canRestamp
          ? h('button', {
            type: 'button',
            class: 'button',
            disabled: cardBusy ? true : null,
            dataset: { focus: `sug-restamp:${sug.suggestionId}` },
            onclick: () => onDecide(role.roleId, sug.suggestionId, 'restamp', sug.createdAt),
          }, t('sugRestampBtn'))
          : null;
        return h('article', {
          class: `role-sug-card severity-${sug.severity}${isLaunchPlan ? ' is-launch-plan' : ''}`,
          dataset: { suggestionId: sug.suggestionId, ...(isLaunchPlan ? { launchPlanCard: '1' } : {}) },
        },
          h('div', { class: 'role-sug-head' },
            h('strong', null, sug.title),
            h('div', { class: 'cp-badges' },
              planExternal ? h('span', { class: 'cp-badge warn' }, t('launchPlanExternalRouteWarn')) : null,
              h('span', { class: `cp-badge${sug.severity === 'urgent' ? ' warn' : ''}` }, sug.severity))),
          h('p', { class: 'role-sug-rationale' }, sug.rationale),
          planSourceCmt
            ? h('div', { class: 'launch-plan-source-row' },
              h('span', { class: 'cp-meta' }, t('launchPlanSourceCommittee', { id: planSourceCmt })),
              sug.threadId && onOpenThread
                ? h('button', {
                  type: 'button',
                  class: 'cp-mini-btn',
                  'aria-label': t('launchPlanOpenSourceThread'),
                  title: t('launchPlanOpenSourceThread'),
                  onclick: () => onOpenThread(sug.threadId),
                }, '↗')
                : null)
            : null,
          Array.isArray(sug.actionSummary?.details?.skills) && sug.actionSummary.details.skills.length > 0
            ? h('div', { class: 'skill-pill-row' },
              sug.actionSummary.details.skills.map((sk) =>
                h('code', { class: 'skill-sha-pill' }, `${sk.slug}@${String(sk.sha256 ?? '').slice(0, 7)}`)))
            : null,
          isLaunchPlan && planLegs.length > 0
            ? h('div', { class: 'launch-plan-squad', dataset: { launchPlanSquad: sug.suggestionId } },
              h('div', { class: 'launch-plan-squad-head' },
                h('strong', null, t('launchPlanSquadTitle')),
                Array.isArray(launchPlan?.architectSkills) && launchPlan.architectSkills.length > 0
                  ? h('div', { class: 'skill-pill-row' },
                    launchPlan.architectSkills.map((sk) =>
                      h('code', { class: 'skill-sha-pill' }, `${sk.slug}@${String(sk.sha256 ?? '').slice(0, 7)}`)))
                  : null),
              h('div', { class: 'ops-table-wrap' },
                h('table', { class: 'ops-table launch-plan-table' },
                  h('thead', null,
                    h('tr', null,
                      h('th', null, t('launchPlanColLeg')),
                      h('th', null, t('launchPlanColTarget')),
                      h('th', null, t('launchPlanColScope')),
                      h('th', null, t('launchPlanColFindings')))),
                  h('tbody', null,
                    planLegs.map((leg) =>
                      h('tr', { dataset: { planLegId: leg.legId } },
                        h('td', null, h('strong', null, leg.legId)),
                        h('td', null,
                          h('div', null,
                            h('strong', null, leg.agent && leg.machineName ? `${leg.agent}@${leg.machineName}` : '—'),
                            leg.mode ? h('span', { class: 'cp-badge' }, ` ${leg.mode}`) : null,
                            leg.profileId ? h('span', { class: 'cp-badge' }, ` ${leg.profileId}`) : null),
                          leg.repoId ? h('div', { class: 'cp-meta' }, h('code', { class: 'launch-plan-scope-code' }, leg.repoId)) : null,
                          Array.isArray(leg.skillRefs) && leg.skillRefs.length > 0
                            ? h('div', { class: 'skill-pill-row' },
                              leg.skillRefs.map((sk) =>
                                h('code', { class: 'skill-sha-pill' }, `${sk.slug}@${String(sk.sha256 ?? '').slice(0, 7)}`)))
                            : null),
                        h('td', null,
                          h('code', { class: 'launch-plan-scope-code' }, Array.isArray(leg.inScope) && leg.inScope.length > 0 ? leg.inScope.join(', ') : '*'),
                          Array.isArray(leg.doNotEdit) && leg.doNotEdit.length > 0
                            ? h('div', { class: 'cp-meta' }, t('launchPlanDoNotEdit', { paths: leg.doNotEdit.join(', ') }))
                            : null),
                        h('td', null,
                          Array.isArray(leg.addressesFindings) && leg.addressesFindings.length > 0
                            ? h('div', { class: 'skill-pill-row' },
                              leg.addressesFindings.map((ref) => h('code', { class: 'skill-sha-pill' }, ref)))
                            : h('span', { class: 'cp-meta' }, '—'))))))))
            : null,
          isLaunchPlan && !planReady && (launchPlan?.code || launchPlan?.reason)
            ? h('p', { class: 'cp-error', role: 'alert' }, launchPlanErrorMessage(launchPlan.code, launchPlan.reason))
            : null,
          isLaunchPlan && !planReady ? renderSuggestionChanges(launchPlan?.changes, sug.suggestionId) : null,
          skillDrift
            ? h('p', { class: 'cp-error', role: 'alert' }, t('cpRoleSkillChangedErr'))
            : null,
          skillDrift ? renderSuggestionChanges(skillDrift.changes, sug.suggestionId) : null,
          depReadyUi
            ? depReadyUi.infoNode
            : (summary
              ? h('p', { class: 'role-sug-action-summary' }, summary)
              : h('p', { class: 'role-sug-action-empty' }, t('roleSugNoAction'))),
          h('div', { class: 'role-sug-actions' },
            depReadyUi
              ? depReadyUi.actionNodes
              : isLaunchPlan
                ? [
                  h('button', {
                    type: 'button',
                    class: 'button primary',
                    disabled: cardBusy || role.status !== 'active' || !planReady || !planToken ? true : null,
                    dataset: { focus: `sug-accept:${sug.suggestionId}` },
                    onclick: () => onDecide(role.roleId, sug.suggestionId, 'accept', sug.createdAt, { planTargetToken: planToken }),
                  }, t('roleSugApproveBtn')),
                  restampBtn,
                  !planReady && onRefresh
                    ? h('button', {
                      type: 'button',
                      class: 'button quiet',
                      disabled: cardBusy ? true : null,
                      dataset: { focus: `sug-refresh:${sug.suggestionId}` },
                      onclick: () => onRefresh(),
                    }, t('launchPlanStaleRefreshBtn'))
                    : null,
                ]
                : (summary
                  ? [
                    h('button', {
                      type: 'button',
                      class: 'button primary',
                      disabled: cardBusy || role.status !== 'active' || skillDrift ? true : null,
                      dataset: { focus: `sug-accept:${sug.suggestionId}` },
                      onclick: () => onDecide(role.roleId, sug.suggestionId, 'accept', sug.createdAt),
                    }, t('roleSugApproveBtn')),
                    restampBtn,
                  ]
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

function playbookPanel(role, detail, act) {
  const rules = role.playbook || [];
  const active = rules.filter(e=>e.status==='active');
  const version = role.playbookRevision || 0;
  const change = (action, e, extra={}) => act({action, roleId:role.roleId,entryId:e.entryId,
    base:action==='adopt' || action==='once' ? e.revision : version,...extra});
  const btn = (label,onclick) => h('button',{type:'button',class:'cp-mini-btn',onclick},t(label));
  const inline = (key, initial, apply) => {
    const field=h('textarea',{'aria-label':t(key),rows:2,required:true},initial);
    return h('details',null,h('summary',null,t(key)),field,btn(key,()=>{
      const value=field.value.trim();
      if (value) apply(value);
      else field.reportValidity();
    }));
  };
  const categories = {workflow:'pbWorkflow',deliverable:'pbDeliverable',principle:'pbPrinciple'};
  const category = h('select',{'aria-label':t('pbRule')},Object.entries(categories).map(([value,label])=>h('option',{value},t(label))));
  return h('section',{class:'context-section playbook'},
    h('h3',{class:'section-title'},t('pbTitle'),' · v',version),
    rules.map(e=>{
      const before = active.find(item=>item.category===e.category && item.appliesWhen===e.appliesWhen);
      return h('article',{dataset:{entry:e.entryId}},
        h('strong',null,t(categories[e.category]),' · ',e.appliesWhen || '—'),
        e.status==='active' ? [h('p',null,e.body),h('small',null,t('pbActive'),' · ',e.entryId,'@',e.revision),
          btn('pbUndo',()=>change('undo',e))] : [
          h('div',null,t('pbBase'),' v',e.revision),
          e.revision!==version ? h('strong',null,t('pbConflict')) : null,
          before ? h('del',null,before.body) : null,h('ins',null,e.body),
          btn('pbAdopt',()=>change('adopt',e)),btn('pbOnce',()=>change('once',e)),inline('pbEdit',e.body,body=>change('edit',e,{body}))]);
    }),
    category,inline('pbRule','',body=>act({action:'propose',roleId:role.roleId,rule:{category:category.value,body}})),
    (role.executions || []).map(x=>h('details',null,
      h('summary',null,t('pbLoaded'),' · v',x.playbookRevision,' · ',x.executionId),
      x.entries.map(ref=>h('p',null,ref,' ',x.verified[ref] ? t('pbVerified')+' · '+x.verified[ref].reviewId :
        x.executionId.startsWith('w_') ? inline('pbVerify','',reviewId=>
          act({action:'verify',roleId:role.roleId,executionId:x.executionId,entryRef:ref,reviewId})) : null)))),
    h('h3',{class:'section-title'},t('pbSkills')),
    h('code',null,(detail?.roles?.find(r=>r.roleId===role.roleId)?.skillBindings||[]).map(s=>s.slug+'@'+s.sha256).join(' · ') || '—'),
    h('h3',{class:'section-title'},t('pbPolicy')),h('code',null,role.allowedToolPreset));
}

export function renderRoleContextPanel({
  onPlaybook,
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
    playbookPanel(role,detail,onPlaybook),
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
        : ownedThreads.map((th) => h('a', {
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
