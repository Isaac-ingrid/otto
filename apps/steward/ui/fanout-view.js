// ADR-0013 Stage 4: Thread Fan-out Command Card (committees + parallel groups, member rows,
// severity-grouped diagnosis Findings Board, Stop button, and Committee-to-Plan shortcut).
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';

export const FANOUT_VIEW_I18N_KEYS = [
  'cTitle', 'cStart', 'cTopic', 'cRepo', 'cBase', 'cSnap', 'cLens', 'cProfile', 'cStrict', 'cTwo', 'cChallenge', 'cFinish', 'cReturned', 'cAbsent', 'cFailed', 'cIncomparable', 'cPending', 'cRejected', 'cVerified', 'cDegraded', 'cCancel', 'cWarning', 'cAssume', 'cEvidence', 'cAgainst', 'cEligible', 'cPreset', 'cUnknown', 'cModel', 'cLineage', 'cRound', 'cFallback', 'cHigh', 'cMedium', 'cLow', 'cConfidence', 'cScope', 'cRunning1', 'cRunning2', 'cWaiting', 'cFinalizing', 'cDone', 'cRisk', 'cSave',
  'fanoutCommandRegionLabel',
  'fanoutTypeCommittee',
  'fanoutTypePlan',
  'fanoutTopo_split',
  'fanoutTopo_pipeline',
  'fanoutTopo_race',
  'fanoutPhase_running',
  'fanoutPhase_awaiting_architect',
  'fanoutPhase_premerging',
  'fanoutPhase_completed',
  'fanoutPhase_cancelled',
  'fanoutPhase_failed',
  'fanoutPhase_escalated',
  'fanoutStopBtn',
  'fanoutStoppedToast',
  'fanoutStoppedCountToast',
  'fanoutStopWriteConfirm',
  'fanoutAlreadyTerminalToast',
  'fanoutCancelErr_not_found',
  'fanoutCancelErr_invalid_target',
  'fanoutDraftPlanBtn',
  'fanoutDraftPlanPendingBtn',
  'fanoutViewPlanBtn',
  'fanoutDraftPlanSentToast',
  'fanoutMembersCount',
  'fanoutMemberOutputToggle',
  'fanoutMemberNoOutput',
  'fanoutFindingsTitle',
  'fanoutSeverity_blocker',
  'fanoutSeverity_high',
  'fanoutSeverity_medium',
  'fanoutSeverity_low',
  'fanoutSeverity_info',
  'launchPlanSquadTitle',
  'launchPlanColLeg',
  'launchPlanColTarget',
  'launchPlanColScope',
  'launchPlanDoNotEdit',
  'launchPlanColFindings',
  'launchPlanSourceCommittee',
  'launchPlanOpenSourceThread',
  'launchPlanExternalRouteWarn',
  'launchPlanStaleRefreshBtn',
  'launchPlanErr_plan_target_changed',
  'launchPlanErr_capacity_exceeded',
  'launchPlanErr_role_concurrency_exceeded',
  'launchPlanErr_scope_overlap',
  'launchPlanErr_machine_offline',
  'launchPlanErr_blocked_by_dependencies',
  'launchPlanErr_role_not_active',
  'launchPlanErr_role_archived',
  'launchPlanErr_role_required',
  'launchPlanErr_committee_not_completed',
  'launchPlanErr_committee_not_found',
  'launchPlanErr_committee_thread_mismatch',
  'launchPlanErr_committee_repo_mismatch',
  'launchPlanErr_finding_not_found',
  'launchPlanErr_invalid_plan',
  'launchPlanErr_thread_not_found',
  'launchPlanErr_thread_archived',
  'launchPlanErr_thread_owner_mismatch',
  'launchPlanErr_repo_out_of_scope',
  'launchPlanErr_repo_not_found',
  'launchPlanErr_skill_invalid',
  'launchPlanErr_skill_changed',
  'launchPlanErr_invalid_skill_slug',
  'launchPlanErr_skill_not_found',
  'launchPlanErr_skill_not_bound',
  'launchPlanErr_skill_role_only',
  'launchPlanErr_skill_limit_exceeded',
  'launchPlanErr_member_limit_exceeded',
  'launchPlanErr_write_disallowed_in_auto_turn',
  'launchPlanErr_dispatch_refused',
  'launchPlanErr_dispatch_unavailable',
  'launchPlanErr_restamp_unsupported',
  'launchPlanErr_suggestion_stale',
  'cpRolesAutoFanoutLabel',
  'cpRolesAutoFanoutHint',
  'cpRolesMaxConcLabel',
  'cpRolesMaxConcPlaceholder',
  'cpRolesTokensStewardWorker',
];

const SEVERITY_ORDER = ['blocker', 'high', 'medium', 'low', 'info'];

function workerStateLabel(state) {
  const key = {
    running: 'workerRunning',
    starting: 'workerStarting',
    queued: 'workerQueued',
    recovering: 'workerRecovering',
    idle: 'workerIdle',
    broken: 'workerBroken',
    lost: 'workerLost',
  }[state];
  return key ? tOr(key, state) : String(state ?? '');
}

export const DRAFT_PLAN_GRACE_MS = 30_000;

/**
 * Reconciles optimistic `draftRequested` locks against live committee state and server `busyScopes`
 * (bare `roleId` emitted by `ledger-views.ts` + `runningAutoRoleIds`). Returns whether any entry
 * cleared and the earliest remaining grace-window delay so callers can schedule one re-render (M2).
 */
export function reconcileDraftRequestedCommittees(
  draftRequested,
  committees,
  busyScopes,
  runningAutoRoleIds,
  nowMs = Date.now(),
) {
  if (!(draftRequested instanceof Map) || draftRequested.size === 0) {
    return { changed: false, nextDelayMs: null };
  }
  const busySet = new Set([
    ...(Array.isArray(busyScopes) ? busyScopes : []),
    ...(Array.isArray(runningAutoRoleIds) ? runningAutoRoleIds : []),
  ]);
  const byId = new Map((Array.isArray(committees) ? committees : []).map((c) => [c.committeeId, c]));
  let changed = false;
  let nextDelayMs = null;
  for (const [committeeId, req] of draftRequested.entries()) {
    const c = byId.get(committeeId);
    const roleId = req?.roleId ?? c?.pendingPlanRoleId ?? null;
    const roleBusy = Boolean(roleId && (busySet.has(roleId) || busySet.has(`role:${roleId}`)));
    if (roleBusy && req && !req.sawBusy) {
      req.sawBusy = true;
    }
    const elapsed = nowMs - Number(req?.requestedAt ?? 0);
    if (
      c?.pendingPlanSuggestionId ||
      (c && !c.canDraftPlan) ||
      (req?.sawBusy && !roleBusy) ||
      (!roleBusy && elapsed >= DRAFT_PLAN_GRACE_MS)
    ) {
      draftRequested.delete(committeeId);
      changed = true;
    } else if (!roleBusy) {
      const remain = Math.max(50, DRAFT_PLAN_GRACE_MS - elapsed);
      nextDelayMs = nextDelayMs === null ? remain : Math.min(nextDelayMs, remain);
    }
  }
  return { changed, nextDelayMs };
}

export function launchPlanErrorMessage(code, fallback) {
  if (typeof code === 'string' && code) {
    const key = `launchPlanErr_${code}`;
    const localized = tOr(key, '');
    if (localized) return localized;
  }
  return fallback || t('roleActionFailed');
}

export function cancelFanoutErrorMessage(code) {
  if (typeof code === 'string' && code) {
    const localized = tOr(`fanoutCancelErr_${code}`, '');
    if (localized) return localized;
  }
  return t('cpActionFailed');
}

const ACTIVE_MEMBER_STATES = new Set(['queued', 'starting', 'running', 'recovering']);

/**
 * Confirmation copy shown before stopping a WRITE parallel group (split / pipeline / race).
 * Read-only committees stop with one click and return null here.
 */
export function stopWriteGroupConfirmText(group) {
  const members = Array.isArray(group?.members) ? group.members : [];
  const activeCount = members.filter((m) => ACTIVE_MEMBER_STATES.has(m?.state)).length;
  return t('fanoutStopWriteConfirm', { count: String(activeCount) });
}

/** Post-stop toast: reports how many members were actually interrupted. */
export function fanoutStoppedToastText(data) {
  if (data?.kind === 'already_terminal') return t('fanoutAlreadyTerminalToast');
  const n = Array.isArray(data?.interruptedWorkerIds) ? data.interruptedWorkerIds.length : 0;
  return t('fanoutStoppedCountToast', { count: String(n) });
}

export function groupFindingsBySeverity(findings) {
  const groups = new Map();
  for (const sev of SEVERITY_ORDER) groups.set(sev, []);
  for (const item of Array.isArray(findings) ? findings : []) {
    const sev = SEVERITY_ORDER.includes(item.severity) ? item.severity : 'info';
    groups.get(sev).push(item);
  }
  return SEVERITY_ORDER
    .map((severity) => ({ severity, items: groups.get(severity) }))
    .filter((g) => g.items.length > 0);
}

function renderFindingsBoard(findings, keyPrefix, openState) {
  const list = Array.isArray(findings) ? findings : [];
  if (list.length === 0) return null;
  const grouped = groupFindingsBySeverity(list);
  const isOpen = openState && Object.prototype.hasOwnProperty.call(openState, keyPrefix)
    ? Boolean(openState[keyPrefix])
    : true;
  return h('details', { class: 'fanout-findings-board', open: isOpen, dataset: { fanoutFindings: keyPrefix } },
    h('summary', { class: 'fanout-findings-summary', dataset: { focus: `fanout-findings-sum:${keyPrefix}` } },
      icon('layers'), ' ', t('fanoutFindingsTitle', { count: String(list.length) })),
    h('div', { class: 'fanout-findings-groups' },
      grouped.map(({ severity, items }) =>
        h('div', { class: `fanout-sev-group sev-${severity}`, dataset: { findingSeverity: severity } },
          h('div', { class: 'fanout-sev-head' },
            h('span', { class: `cp-badge fanout-sev-badge sev-${severity}` }, tOr(`fanoutSeverity_${severity}`, severity)),
            h('span', { class: 'cp-meta' }, String(items.length))),
          h('ul', { class: 'fanout-findings-list' },
            items.map((f) =>
              h('li', { class: 'fanout-finding-item', dataset: { findingRef: f.ref } },
                h('div', { class: 'fanout-finding-top' },
                  h('strong', null, f.title),
                  h('code', { class: 'skill-sha-pill' }, f.ref),
                  f.memberId ? h('span', { class: 'cp-meta' }, f.memberId) : null),
                h('p', { class: 'fanout-finding-detail' }, f.detail))))))));
}

function renderMemberRow(m, keyPrefix, memberOpenState) {
  const hasOutput = Boolean(m.summary || m.answer);
  const skills = Array.isArray(m.skillRefs) ? m.skillRefs : [];
  const memberKey = `${keyPrefix}:${m.memberId}`;
  const stateClass = m.state === 'running' || m.state === 'starting'
    ? 'is-running'
    : m.state === 'broken' || m.state === 'lost'
      ? 'is-failed'
      : 'is-done';
  const outOpen = Boolean(memberOpenState && memberOpenState[memberKey]);
  return h('div', { class: 'fanout-member-row', dataset: { fanoutMember: memberKey } },
    h('div', { class: 'fanout-member-head' },
      h('strong', { class: 'fanout-member-id' }, m.memberId),
      h('span', { class: `cp-badge fanout-member-state ${stateClass}` }, workerStateLabel(m.state)),
      m.repoName ? h('span', { class: 'cp-badge' }, m.repoName) : null,
      h('span', { class: 'cp-meta' }, `${m.agent}@${m.machineName}${m.profileId ? ` · ${m.profileId}` : ''}`),
      m.branch ? h('code', { class: 'skill-sha-pill' }, m.branch) : null),
    skills.length > 0
      ? h('div', { class: 'skill-pill-row' },
        skills.map((sk) =>
          h('code', { class: 'skill-sha-pill' }, `${sk.slug}@${String(sk.sha256 ?? '').slice(0, 7)}`)))
      : null,
    hasOutput
      ? h('details', { class: 'fanout-member-output', open: outOpen, dataset: { fanoutMemberOut: memberKey } },
        h('summary', { dataset: { focus: `fanout-member-sum:${memberKey}` } }, m.summary || t('fanoutMemberOutputToggle')),
        m.answer ? h('pre', { class: 'fanout-member-pre' }, m.answer) : null)
      : h('p', { class: 'cp-meta fanout-member-empty' }, t('fanoutMemberNoOutput')));
}

export function councilStatus(value) {
  const keys = { returned:'cReturned', absent:'cAbsent', failed:'cFailed', incomparable:'cIncomparable',
    pending:'cPending', cancelled:'cCancel', rejected:'cRejected', degraded:'cDegraded', verified:'cVerified',
    running_round_1:'cRunning1', running_round_2:'cRunning2', awaiting_synthesis:'cWaiting', finalizing:'cFinalizing',
    completed:'cDone', high:'cHigh',medium:'cMedium',low:'cLow',unknown:'cUnknown' };
  return t(keys[value] || 'cUnknown');
}

export function renderCouncilForm(thread, send, drafts, redraw) {
  const key = 'council:' + thread.id;
  const draft = drafts.get(thread.id) ?? { cStrict: true, cRepo: thread.repoIds?.[0] || '' };
  const field = (label, name = label, checkbox = false) => h('input', {
    type: checkbox ? 'checkbox' : 'text',
    ...(checkbox ? { checked: draft[name] } : { placeholder: t(label), 'aria-label': t(label), value: draft[name] ?? '' }),
    disabled: draft.busy,
    dataset: { focus: key + ':' + name },
    oninput: e => {
      draft[name] = checkbox ? e.target.checked : e.target.value;
      drafts.set(thread.id, draft);
    },
  });
  async function submit(payload) {
    if (draft.busy) return;
    draft.busy = true;
    drafts.set(thread.id, draft);
    redraw();
    try {
      if (await send(payload) && payload.action === 'start') drafts.delete(thread.id);
    } finally {
      draft.busy = false;
      redraw();
    }
  }
  const topic = field('cTopic');
  const repo = field('cRepo');
  const base = field('cBase');
  const digest = field('cSnap');
  const presetId = field('cPreset');
  const strict = field('cStrict', 'cStrict', true);
  const two = field('cTwo', 'cTwo', true);
  const seats = Array.from({ length: 4 }, (_, i) => ({
    lens: field('cLens', 'lens' + i), profile: field('cProfile', 'profile' + i),
  }));
  const preset = () => ({ label:topic.value || presetId.value, strict:strict.checked, rounds:two.checked ? 2 : 1,
    members:seats.filter(s => s.lens.value.trim()).map((s,i) => ({ memberId:'seat-'+(i+1), lens:s.lens.value,
      ...(s.profile.value ? {profile:s.profile.value.trim()} : {}) })) });
  return h('details', { class: 'council-form', open: drafts.has(thread.id), dataset: { disclosure: key } },
    h('summary', { dataset: { focus: key } }, t('cStart')),
    h('form',{onsubmit:e => {
      e.preventDefault();
      const snapshotDigest = digest.value.trim();
      submit({action:'start', threadId:thread.id, topic:topic.value, presetId:presetId.value.trim(), preset:preset(),
        repositories:[{repoId:repo.value.trim(),baseSha:base.value.trim(),dirtyPolicy:snapshotDigest?'frozen_snapshot':'reject',
          ...(snapshotDigest ? {snapshotDigest} : {})}]});
    }},topic,repo,base,digest,presetId,
    seats.map((s,i)=>h('fieldset',null,h('legend',null,String(i+1)),s.lens,s.profile)),
    h('label',null,strict,t('cStrict')),h('label',null,two,t('cTwo')),
    h('button',{type:'button',class:'button quiet',disabled:draft.busy,onclick:()=>submit({action:'savePreset',roleId:thread.ownerRoleId,
      preset:{...preset(),presetId:presetId.value.trim()}})},t('cSave')),
    h('button',{type:'submit',class:'button',disabled:draft.busy},t('cStart'))));
}

function renderCouncilMatrix(cmt, submit) {
  const { rows, phase, phaseRevision, verdict, eligible, manifest } = cmt.council;
  const target = { committeeId:cmt.committeeId, phaseRevision };
  const line = (key, value) => h('div',null,h('strong',null,t(key)), ' · ', value || '—');
  const waiting = phase === 'awaiting_synthesis';
  const warnings = rows.flatMap(s => (s.diagnosis?.findings || []).filter(f => ['high','blocker'].includes(f.severity))
    .map(f => h('p',{class:'council-warning'},h('strong',null,s.seatId,' · ',f.severity,' · ',f.title),' ',f.detail,' ',
      [...(f.evidenceRefs || []),...s.diagnosis.evidenceRefs].join(' · '))));
  return h('section',{class:'council-matrix'},
    h('p',{class:'cp-meta'}, cmt.council.outsideWriteLineage ? t('cIndependent') : t('cUnproven')),
    h('h3',null,t('cTitle'),' · ',councilStatus(phase),' · ',councilStatus(verdict)),
    line('cEligible',eligible.join(' · ')),
    h('details',null,h('summary',null,t('cScope')),h('code',null,JSON.stringify(manifest))),
    warnings.length ? [h('strong',null,t('cRisk')),warnings] : null,
    h('div',{class:'council-seats'},rows.map(s => {
      const d = s.diagnosis;
      return h('article',null,h('strong',null,t('cRound'),' ',s.round,' · ',s.seatId,' · ',councilStatus(s.status)),
        h('div',null,s.lensSummary),h('div',{class:'cp-meta'},[s.profileId,s.agent,s.identity.account,s.machineName,s.modelFamily==='unknown'?t('cUnknown'):s.modelFamily].filter(Boolean).join(' · ')),
        line('cModel',[s.identity.requestedModel || t('cUnknown'),s.identity.observedModel || t('cUnknown')].join(' → ')),
        line('cLineage',s.identity.writeLineage.join(' · ')),s.identity.fallback ? t('cFallback') : null,
        s.incomplete ? h('strong',null,t('cWarning')) : null,
        d ? [h('p',null,d.stance,' · ',d.proposal),line('cConfidence',councilStatus(d.confidence)),
          line('cAssume',d.assumptions.join(' · ')),line('cAgainst',d.disconfirmingEvidence.join(' · ')),
          line('cEvidence',d.evidenceRefs.join(' · '))] : null,
        h('details',null,h('summary',null,t('cScope')),h('code',null,s.observedBaselineJson || '—')),
        waiting && cmt.council.rounds===2 ? h('form',{onsubmit:event=>{
          event.preventDefault();
          const question=new FormData(event.currentTarget).get('question').trim();
          if (question) submit({...target,action:'challenge',seatId:s.seatId,question});
        }},h('input',{name:'question',required:true,'aria-label':t('cChallenge')}),
          h('button',{type:'submit',class:'cp-mini-btn'},t('cChallenge'))) : null);
    })),
    waiting ? h('button',{type:'button',class:'cp-primary-btn',onclick:()=>submit({...target,action:'finalize'})},t('cFinish')) : null);
}

export function renderThreadFanoutCard({
  onCouncil,
  thread,
  busyKeys,
  draftRequested,
  findingsOpenState,
  memberOpenState,
  onCancelFanout,
  onDraftPlan,
  onViewSuggestion,
}) {
  const committees = Array.isArray(thread?.fanouts?.committees) ? thread.fanouts.committees : [];
  const groups = Array.isArray(thread?.fanouts?.parallelGroups) ? thread.fanouts.parallelGroups : [];
  if (committees.length === 0 && groups.length === 0) return null;
  const isBusy = (k) => (busyKeys instanceof Set ? busyKeys.has(k) : busyKeys === k);
  const isDraftPending = (cid) => (
    draftRequested instanceof Map
      ? draftRequested.has(cid)
      : draftRequested instanceof Set
        ? draftRequested.has(cid)
        : false
  );

  const cards = [];

  for (const cmt of committees) {
    const active = cmt.status === 'running';
    const cancelBusy = isBusy(`cancel:${cmt.committeeId}`);
    const draftBusy = isBusy(`draft:${cmt.committeeId}`) || isDraftPending(cmt.committeeId);
    const members = Array.isArray(cmt.members) ? cmt.members : [];
    cards.push(
      h('article', {
        class: `fanout-card is-committee status-${cmt.status}`,
        dataset: { fanoutCommitteeId: cmt.committeeId, fanoutStatus: cmt.status },
      },
      h('div', { class: 'fanout-card-head' },
        h('div', { class: 'fanout-card-title' },
          h('span', { class: 'cp-badge fanout-type-badge' }, t('fanoutTypeCommittee')),
          h('span', { class: `cp-badge fanout-phase-badge status-${cmt.status}` }, tOr(`fanoutPhase_${cmt.status}`, cmt.status)),
          h('strong', null, cmt.topic),
          h('span', { class: 'cp-meta' }, t('fanoutMembersCount', { count: String(members.length) }))),
        h('div', { class: 'fanout-card-actions' },
          active
            ? h('button', {
              type: 'button',
              class: 'cp-action-btn danger',
              disabled: cancelBusy ? true : null,
              dataset: { focus: `fanout-stop:${cmt.committeeId}` },
              onclick: () => onCancelFanout?.({ committeeId: cmt.committeeId }),
            }, t('fanoutStopBtn'))
            : null,
          cmt.pendingPlanSuggestionId && cmt.pendingPlanRoleId
            ? h('button', {
              type: 'button',
              class: 'cp-primary-btn',
              disabled: cancelBusy ? true : null,
              dataset: { focus: `fanout-view-plan:${cmt.committeeId}` },
              onclick: () => onViewSuggestion?.(cmt.pendingPlanRoleId, cmt.pendingPlanSuggestionId),
            }, t('fanoutViewPlanBtn'))
            : cmt.canDraftPlan && (!cmt.council || cmt.council.phase === 'completed')
              ? h('button', {
                type: 'button',
                class: 'cp-primary-btn',
                disabled: draftBusy || cancelBusy ? true : null,
                dataset: { focus: `fanout-draft-plan:${cmt.committeeId}` },
                onclick: () => onDraftPlan?.(cmt.committeeId,cmt.council?.phaseRevision),
              }, draftBusy ? t('fanoutDraftPlanPendingBtn') : t('fanoutDraftPlanBtn'))
              : null)),
      cmt.council ? renderCouncilMatrix(cmt,onCouncil) : null,
      h('div', { class: 'fanout-members-list' }, members.map((m) => renderMemberRow(m, cmt.committeeId, memberOpenState))),
      renderFindingsBoard(cmt.findings, cmt.committeeId, findingsOpenState)),
    );
  }

  for (const grp of groups) {
    const active = grp.status === 'awaiting_architect' || grp.status === 'running' || grp.status === 'premerging';
    const busy = isBusy(`cancel:${grp.groupId}`);
    const members = Array.isArray(grp.members) ? grp.members : [];
    const topoLabel = tOr(`fanoutTopo_${grp.topology}`, grp.topology);
    cards.push(
      h('article', {
        class: `fanout-card is-plan status-${grp.status}`,
        dataset: { fanoutGroupId: grp.groupId, fanoutStatus: grp.status },
      },
      h('div', { class: 'fanout-card-head' },
        h('div', { class: 'fanout-card-title' },
          h('span', { class: 'cp-badge fanout-type-badge' }, `${t('fanoutTypePlan')} · ${topoLabel}`),
          h('span', { class: `cp-badge fanout-phase-badge status-${grp.status}` }, tOr(`fanoutPhase_${grp.status}`, grp.status)),
          h('strong', null, grp.repoRef),
          h('span', { class: 'cp-meta' }, t('fanoutMembersCount', { count: String(members.length) }))),
        h('div', { class: 'fanout-card-actions' },
          ['race', 'split'].includes(grp.topology) ? h('button', { class: 'cp-action-btn',
            dataset: { action: 'review-changes', thread: thread.id, group: grp.groupId } }, t('reviewChanges')) : null,
          active
            ? h('button', {
              type: 'button',
              class: 'cp-action-btn danger',
              disabled: busy ? true : null,
              dataset: { focus: `fanout-stop:${grp.groupId}` },
              onclick: () => onCancelFanout?.({ groupId: grp.groupId, confirmText: stopWriteGroupConfirmText(grp) }),
            }, t('fanoutStopBtn'))
            : null)),
      h('div', { class: 'fanout-members-list' }, members.map((m) => renderMemberRow(m, grp.groupId, memberOpenState))),
      renderFindingsBoard(grp.findings, grp.groupId, findingsOpenState)),
    );
  }

  return h('section', {
    class: 'fanout-command-box',
    'aria-label': t('fanoutCommandRegionLabel'),
    dataset: { fanoutCommandCard: '1' },
  }, cards);
}
