import { backupPanel } from './model-resilience-view.js';
import { resourcePanel } from './machine-resources-view.js';
// The Otto web workspace: one continuous conversation, the threads behind it, and the decisions
// waiting for the owner. This file is the view and the wiring; what to show is decided by the
// pure helpers in model.js, format.js and thread-frames.js. Data comes from /app/api/workspace;
// the WebSocket then either hands over the open Thread's own rows (`thread_events`/`thread_state`,
// protocol §6.9) or says "something changed" and the page refetches in the background.
//
// Everything on screen is built with h() (dom.js) from text nodes: nothing a message, an agent
// or a repository contains is ever parsed as HTML.
import { localPanel } from './onboarding.js';
import { addTakeoverReminders, takeoverPanel } from './owner-takeover.js';
import { isOwnerHandoff, openOwnerHandoff } from './owner-handoff.js';
import { h, icon, paintIcons, providerIcon, renderMobileCount } from './dom.js';
import { applyStatic, getLocale, localeTag, setLocale, t, tOr } from './i18n.js';
import { dayKey, formatClock, formatDay, formatRelative, formatUsd, safeUrl, trimOpenMarkup } from './format.js';
import { modelPicker } from './model-picker.js';
import { markup } from './markup.js';
import { createCheckpointModal } from './checkpoint.js';
import { controlPlaneCounts, createControlPlane } from './control-plane.js';
import { createPrDiagnosisModal } from './pr-diagnosis.js';
import { applyThreadState, lastTimelineId, mergeTimeline } from './thread-frames.js';
import { createSearchPalette } from './search-palette.js';
import { externalPanel } from './external-view.js';
import { renderApiTokensPanel } from './api-tokens-view.js';
import {
  isShareableArtifactKind,
  renderArtifactShareDialog,
  renderAutoShareSettingsPanel,
} from './artifact-share-view.js';
import {
  availableReposForPicker,
  canSubmitComposerText,
  createScopePager,
  extractSideAskQuestion,
  isSideAskInput,
  pageKeyFor,
  renderHomeFoldBar,
  renderSubtopicSection,
  renderThreadTreeNode,
} from './subtopics.js';
import {
  parseAtMentionRole,
  renderRoleArchiveDialog,
  renderRoleContextPanel,
  renderRoleHeaderBar,
  renderRoleSuggestionsStrip,
  renderSidebarRoles,
  formatSuggestionChange,
} from './roles-view.js';
import {
  cancelFanoutErrorMessage,
  fanoutStoppedToastText,
  launchPlanErrorMessage,
  reconcileDraftRequestedCommittees,
  renderThreadFanoutCard, renderCouncilForm,
} from './fanout-view.js';
import { formatWorkerAgentSlotLabel } from './account-slots-view.js';
import { createAccountSlotsController } from './account-slots-controller.js';
import { postWatchPrUntilMerged } from './dep-observer-view.js';
import { deriveProjectHomeOverview, renderProjectActionPanel, renderProjectContextEmptyTodos } from './project-action-panel.js';
import {
  buildWorkspaceHref, depErrorI18nKey, depReadyErrorI18nKey, formatThreadDepTooltip, parseProjectQuerySlug,
  renderProjectLensBanner, renderProjectSlugBadge, renderSidebarProjectLens, renderThreadDependenciesSection,
  resolveActiveProjectLens, resolveCardDepReadySlot,
} from './projects-view.js';
import { classifyWorkerContext, formatCompactTokens } from './telemetry.js';
import { createArtifactFrameController, isHtmlArtifactKind } from './artifact-frame.js';
import { mountSessionViewer } from './session.js';
import {
  ACTION_KEYS, ARTIFACT_KIND_KEYS, FATAL_COPY, GATE_STATUS_KEYS, KNOWN_TITLES, WORKTREE_STATUS_KEYS, attentionFor, availableChatModels, canAnswerCard, canInspectWorkerDiff, diffErrorKey, filterAttentionByProject, groupByDay, groupThreads, hasModelDraftChanges, initialSetupStep, isActiveWorker, isImeComposing, isPointOutsideRect, mergeMessages, messagesFor, modelAfterProviderChange, modelRejectionKey, previewOf, serializeModelDraft, splitPatchByFile, summarize, thinkingAdjusted, thinkingAfterModelChange, withPending, workOn,
} from './model.js';

import { activityFilter, activityHref, renderActivity, decisionVersion, liveDecision, canUndo, createUndoWindow, reviewButton } from './activity-view.js';
import { reviewLines, checkReviewAnchor } from './model.js';
import { reviewAllowed, commentPanel, patchNodes, reviewNode } from './diff-review-view.js';

const $ = (selector) => document.querySelector(selector);
const cap = (word) => word.charAt(0).toUpperCase() + word.slice(1);
const uuid = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
const detailsMedia = matchMedia('(max-width: 1180px)');
let detailsOverlay = null;

const state = {
  snapshot: null,
  activity: null, activityRole:null,
  visit: {},
  review: null,
  csrf: '',
  selected: null,
  selectedRole: null,
  projectSlug: null,
  threadDepDrafts: new Map(),
  depFormRev: 0,
  rolesDetail: null,
  rolesDetailRev: 0,
  roleBusyAction: null,
  roleSugBusy: null,
  roleArchiveDraft: null,
  depReadySelections: new Map(),
  watchingDepEdges: new Set(),
  filter: '',
  pending: new Map(), // request id -> { id, text, threadId, replyTo, at, status: 'sending' | 'failed' }
  busyCards: new Set(),
  replyTo: null, // outbound id of the card the composer is answering
  drafts: new Map(),
  dialog: null,
  connection: 'connecting',
  fatal: null, // 'signed_out' | 'logged_out' | 'unreachable'
  knownAttention: new Set(),
  live: null, // the reply Otto is writing right now: { text, threadId, ending }
  skew: 0, // server clock minus this browser's clock, so relative times agree with the server's timestamps
  session: null, // within the selected thread: the worker whose recorded session fills the main pane
  viewer: null, // { workerId, handle } while that pane is mounted
  settings: null, // { model, passkeys } from /app/api/settings
  modelDraft: null, // { provider, modelId, baseUrl, apiKey } being typed; kept out of the dialog's redraw signature
  passkeyLabelDraft: '', // ditto, for the new-passkey label field
  directoryForms: new Map(),
  setupChecked: false,
  initialDialog: null,
  settingsError: false,
  settingsTab: 'models',
  settingsFetchSeq: 0,
  pushSubscription: null,
  pushBusy: false,
  pushAction: null, // the data-action of the control that is waiting, so its label can say so
  pushNotice: null, // i18n key of the last push result, shown inside the dialog the toast cannot reach
  pushQuiet: true,
  quietPolicy: null,
  savingQuietPolicy: false,
  quietPolicyNotice: null,
  autoHandoffPolicy: null,
  autoHandoffDraft: null,
  savingAutoHandoffPolicy: false,
  autoHandoffPolicyNotice: null,
  apiTokens: [],
  apiTokenBusy: false,
  apiTokensLoadError: false,
  apiTokensShowInactive: false,
  confirmRevokeApiTokenId: null,
  revealedApiToken: null,
  apiTokenDraft: { open: false, label: '', scopes: ['read:status'], expiresInDays: '90' },
  autoSharePolicy: null,
  autoShareDraft: null,
  autoShareLoadError: false,
  autoShareShowAll: false,
  artifactShares: [],
  activeAutoShareCount: 0,
  maxAutoShares: 20,
  artifactShareBusy: false,
  confirmRevokeShareId: null,
  artifactShareModal: null,
  shareModalFetchSeq: 0,
  rotatingSessions: new Set(),
  changingModel: false,
  savingAgentModel: false,
  agentModelNotice: null,
  refreshingAgentModels: false,
  modelDraftNotice: null, // lifecycle feedback belongs inside the settings modal, not behind it
  stoppingScopes: new Set(), // stop requests in flight by scope ('home' | threadId)
  onboarding: null, // { step: 'model' | 'security', passkeyAdd, confirm }
  showArchived: false,
  archivingThreads: new Set(),
  stoppingWorkers: new Set(),
  stoppingThreadPlans: new Set(),
  workerDiffs: new Map(),
  artifacts: new Map(),
  artifactFrameUrls: new Map(),
  artifactFrameRevs: new Map(),
  cardSelections: new Map(),
  cardAnnotations: new Map(),
  cardAnnotationItems: new Map(),
  openCardFrames: new Set(),
  diffRev: 0,
  historySlice: null,
  homeMode: (() => {
    try { return globalThis.localStorage?.getItem('otto.home.mode') === 'all' ? 'all' : 'focused'; }
    catch { return 'focused'; }
  })(),
  unfoldedThreads: new Set(),
  threadPages: new Map(), // pageKey -> { messages: [], hasOlder: false, nextCursor: null, loading: false, initialized: false }
  pagesRev: 0,
  subtopicDraft: null,
  liveByScope: new Map(), // 'home' | threadId -> { text, ending }
  sideAskingScopes: new Set(),
  sideAskRetryIds: new Map(), // scope -> { text, id }
  fanoutBusy: new Set(),
  draftRequestedCommittees: new Map(), // committeeId -> { roleId, requestedAt, sawBusy }
};
let draftGraceTimer = null;

// ---- small pieces ---------------------------------------------------------------------------------

const threadById = (id) => state.snapshot?.threads.find((thread) => thread.id === id) ?? null;
const roleById = (id) => (state.snapshot?.roles ?? []).find((role) => role.roleId === id) ?? null;
const serverNow = () => Date.now() + state.skew;
const dayLabel = (ts) => formatDay(ts, serverNow(), localeTag(), { today: t('today'), yesterday: t('yesterday') });
const ago = (ts) => formatRelative(ts, serverNow(), localeTag(), t('justNow'));
const stateLabel = (value) => t({ waiting_you: 'needsYou', running: 'running', idle: 'idle', archived: 'archived' }[value] ?? 'idle');
const stateColor = (value) => ({ waiting_you: 'amber', running: 'green', idle: 'gray', archived: 'gray' }[value] ?? 'gray');
const stateClass = (value) => ({ waiting_you: 'waiting', running: 'running', idle: 'idle', archived: 'archived' }[value] ?? 'idle');
const working = () => state.snapshot.busy || [...state.pending.values()].some((entry) => entry.status === 'sending');

/**
 * Redraws a region only when what it shows changed. A refresh that changes nothing then keeps
 * the reader's text selection, scroll position and focus exactly as they were.
 */
const drawn = new Map();
function redraw(region, signature, draw) {
  const next = JSON.stringify(signature);
  if (drawn.get(region) === next) return false;
  drawn.set(region, next);
  draw();
  return true;
}
/** Relative times ("5 min. ago") go stale; regions that show them are redrawn at least this often. */
const minuteBucket = () => Math.floor(Date.now() / 30_000);

function announce(text) {
  const inModal = Boolean($('#dialog')?.open);
  const target = inModal ? $('#dialog-announcer') : $('#announcer');
  const other = inModal ? $('#announcer') : $('#dialog-announcer');
  if (other) other.textContent = '';
  if (!target) return;
  if (target.textContent === text) {
    target.textContent = '';
    requestAnimationFrame(() => { target.textContent = text; });
  } else {
    target.textContent = text;
  }
}

function syncToastTopLayer() {
  const node = $('#toast');
  if (!node || node.hidden || typeof node.showPopover !== 'function') return;
  try {
    if (node.matches?.(':popover-open')) node.hidePopover();
    node.showPopover();
  } catch { /* Top Layer popover unsupported or detached */ }
}

function toast(text) {
  const node = $('#toast');
  if (!node) return;
  node.textContent = text;
  node.hidden = false;
  syncToastTopLayer();
  if ($('#dialog')?.open) announce(text);
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    if (typeof node.hidePopover === 'function') {
      try { if (node.matches?.(':popover-open')) node.hidePopover(); } catch { /* ignore */ }
    }
    node.hidden = true;
  }, 3600);
}

/** Keeps keyboard focus on "the same" control across a re-render (items carry data-focus keys or stable ids). */
function preservingFocus(container, render) {
  const active = document.activeElement;
  const inside = Boolean(active && container.contains(active));
  const key = inside ? active.dataset?.focus : null;
  const id = inside && !key ? active.id : '';
  render();
  if (key) container.querySelector(`[data-focus="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  else if (id) container.querySelector(`#${CSS.escape(id)}`)?.focus({ preventScroll: true });
}

function stateBadge(value) {
  return h('span', { class: `state-badge ${stateClass(value)}` }, h('span', { class: `status-dot ${stateColor(value)}` }), stateLabel(value));
}

// ---- cards ----------------------------------------------------------------------------------------------

const KIND_ICONS = { question: 'help', consent: 'branch', offline: 'monitor', offer: 'repeat', memory: 'memory' };

function buttonLabel(button) {
  const action = button.action ?? '';
  if (action.startsWith('asknew:')) return t('actionNew');
  if (action.startsWith('open_thread:')) return t('actionOpenThread');
  if (action === 'switch_machine') {
    const names = /^换台机器（(.+)）$/.exec(button.label)?.[1];
    return names ? t('actionSwitchTo', { names }) : t('actionSwitch');
  }
  return ACTION_KEYS[action] ? t(ACTION_KEYS[action]) : button.label;
}

const cardTitle = (card) => (KNOWN_TITLES[card.title] ? t(KNOWN_TITLES[card.title]) : card.title);
const cardHeading = (card) => cardTitle(card) || card.body[0] || t(`kind${cap(card.kind)}`);

const undoWindow = createUndoWindow(window, document,
  () => navigator.onLine && state.connection === 'live' && !state.fatal,
  visible => { $('.decision-undo').hidden = !visible; });

function drawActivity() {
  if (!state.activity || state.review || !state.snapshot) return;
  const root = $('#activity-view');
  preservingFocus(root, () => renderActivity(root, {
    snapshot: state.snapshot, filter: state.activity, project: activeProjectLens(), visit: state.visit,
    roleId:state.activityRole,focusRole:activityRole=>go({activity:state.activity,activityRole}),
    navigate: activity => go({ activity }),
    refresh: () => {
      state.visit = {};
      $('.activity-list').replaceChildren();
      drawActivity();
    },
    cardNode: item => item.takeover ? takeoverControls(threadById(item.threadId), true) :
      cardNode(item, item.id, true, item.skillOffer, item, item.depReady, item.htmlDecision),
    edit: editWorkflow,
  }));
}

function editWorkflow(thread) {
  const dialog = $('#workflow-dialog');
  const field = value => h('textarea', { maxlength: 1000, rows: 3 }, value ?? '');
  const done = field(thread.workflow.doneMeans);
  const next = field(thread.workflow.nextAction);
  const error = h('p', { role: 'alert', class: 'diff-error' });
  const save = h('button', { class: 'button primary', type: 'submit' }, t('activitySave'));
  const form = h('form', { class: 'workflow-form' }, h('h2', null, thread.title),
    h('label', null, t('activityDone'), done), h('label', null, t('activityNext'), next),
    error, save, h('button', { class: 'button quiet', type: 'button', onclick: () => dialog.close() }, t('close')));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    save.disabled = true;
    try {
      const { status } = await request(`/app/api/threads/${thread.id}/workflow`, {
        doneMeans: done.value, nextAction: next.value, workflowRevision: thread.workflow.workflowRevision,
      }, 'PATCH');
      if (status === 200 && form.isConnected) dialog.close();
      else error.textContent = status === 409 ? t('activityConflict') : t('actionFailed');
      await refresh();
    } catch { error.textContent = t('actionFailed'); }
    finally { save.disabled = false; }
  });
  const facts = h('details', null, h('summary', null, t('contextFacts')));
  form.append(facts);
  const path = `/app/api/threads/${thread.id}/constraints`;
  request(path).then(({ status, data }) => {
    if (status !== 200 || !facts.isConnected) return;
    done.readOnly = data.facts.some(f => f.status === 'active' && f.kind === 'acceptance');
    facts.className = 'context-facts';
    const names = { boundary: t('fact_boundary'), goal: t('fact_goal'), acceptance: t('fact_acceptance'), decision: t('fact_decision') };
    const kind = h('select', null, Object.entries(names).map(([value, label]) => h('option', { value }, label)));
    const body = h('input', { type: 'text', maxlength: 4000, 'aria-label': t('contextFacts') });
    body.addEventListener('paste', e => e.preventDefault());
    body.addEventListener('drop', e => e.preventDefault());
    const button = (key, onclick) => h('button', { type: 'button', class: 'button quiet', onclick }, t(key));
    let replacing;
    const commit = async change => {
      try {
        const res = await request(path, { ...change, revision: data.revision, confirm: true });
        if (res.status !== 200) { error.textContent = t('contextError'); return; }
        dialog.close();
        await refresh();
      } catch { error.textContent = t('actionFailed'); }
    };
    facts.append(h('p', { class: 'dialog-copy' }, t('contextNotice')));
    for (const f of data.facts) {
      facts.append(h('p', null, names[f.kind], ' · ', f.status === 'active' ? f.body : t('contextReplaced') + ' #' + f.revision,
        f.status === 'active' && button('contextReplace', () => {
          kind.value = f.kind;
          kind.disabled = true;
          replacing = f.constraintId;
          body.value = f.body;
          body.focus();
        }),
        button('contextRemove', () => {
          if (window.confirm(t('contextRemove') + '?')) void commit({ action: 'remove', constraintId: f.constraintId });
        })));
    }
    facts.append(kind, body, button('contextConfirm', () => commit({
      action: replacing ? 'replace' : 'approve', constraintId: replacing, kind: kind.value, body: body.value.trim(),
    })));
  }).catch(() => { error.textContent = t('actionFailed'); });
  dialog.replaceChildren(form);
  dialog.showModal();
}

function decideCard(button, extra) {
  const { card: id, action } = button.dataset;
  const item = liveDecision(state.snapshot, id);
  if (!item || state.busyCards.has(id)) return toast(t('activityStale'));
  const version = decisionVersion(item);
  const commit = () => {
    if (!liveDecision(state.snapshot, id, version)) return toast(t('activityStale'));
    return act(id, action, extra);
  };
  if (canUndo(item, action) && !extra.note && !extra.repoId) return undoWindow.stage(commit);
  undoWindow.cancel();
  // Dedicated PR and routine confirmation buttons in Chat already state their intent.
  // In Activity, mobile and review always ask again before a consequential decision.
  if (state.activity || state.review || matchMedia('(max-width: 650px)').matches ||
      item.hasDeferredAction || /^(depready:start|racepick:|gate:|skill_offer_accept|rolesug:|asknew:|pr_approve)/.test(action) ||
      (action.startsWith('ask:') && !item.htmlDecision)) {
    if (!window.confirm(t('activityConfirm', { action: [item.title, button.textContent, action].join(' · ') }))) return;
  }
  return commit();
}

function cardNode(card, cardId, open, skillOffer = null, projectAttr = null, depReady = null, htmlDecision = null) {
  const busy = state.busyCards.has(cardId);
  const decision = open ? liveDecision(state.snapshot, cardId) : null;
  if (open && !decision) return h('div', { class: 'card activity-stale' }, t('activityStale'));
  const depSlot = resolveCardDepReadySlot({
    card, cardId, open, depReady, busy, selections: state.depReadySelections,
    onChange: () => { renderFeed(false); renderContext(); drawActivity(); },
  });
  const selectedOptId = open && htmlDecision ? (state.cardSelections.get(cardId) ?? null) : null;
  const selectedOpt = selectedOptId && htmlDecision ? (htmlDecision.options.find((o) => o.id === selectedOptId) ?? null) : null;
  const draftNote = open && htmlDecision ? (state.cardAnnotations.get(cardId) ?? '') : '';
  const frameOpen = Boolean(open && htmlDecision && state.openCardFrames.has(cardId));
  const actions = [
    ...(decision?.id.startsWith('race:') ? [reviewButton(decision.threadId, null, cardId.slice(5))] : []),
    ...depSlot.leadingActions,
    ...depSlot.buttons.map((button) => {
      const label = buttonLabel(button);
      const preselected = Boolean(selectedOpt && button.action && button.action === selectedOpt.action);
      const className = `button${button.primary ? ' primary' : ''}${preselected ? ' is-preselected' : ''}`;
      if (button.url) {
        const safeHref = safeUrl(button.url);
        return safeHref ? h('a', { class: className, href: safeHref, target: '_blank', rel: 'noopener noreferrer' }, label, icon('external')) : null;
      }
      if (!open) return null;
      return h('button', {
        type: 'button', class: className, dataset: { card: cardId, action: button.action, focus: `card:${cardId}:${button.action}` },
        'aria-pressed': preselected ? 'true' : null,
        'aria-busy': busy ? 'true' : null, disabled: busy ? true : null,
      }, label);
    }).filter(Boolean),
  ];
  if (open && htmlDecision) {
    actions.push(h('button', {
      type: 'button', class: 'button quiet',
      'aria-expanded': String(frameOpen),
      dataset: { cardFrameAction: 'toggle-card-frame', card: cardId, artifact: htmlDecision.artifactId, focus: `decision-frame:${cardId}` },
      disabled: busy ? true : null,
    }, icon('layers'), t(frameOpen ? 'artifactHidePreviewBtn' : 'artifactPreviewBtn')));
  }
  if (open && skillOffer) {
    actions.push(h('button', {
      type: 'button', class: 'button quiet',
      dataset: { action: 'preview-skill-offer', card: cardId, focus: `preview:${cardId}` },
      disabled: busy ? true : null,
    }, icon('sparkle'), t('actionSkillOfferPreview')));
  }
  const canAnswer = canAnswerCard(card, cardId, open) && !decision?.hasDeferredAction;
  const reportArtMatch = (card.kind === 'report' || card.kind === 'update')
    ? (card.body ?? []).map((line) => /\b(art_[0-9A-HJKMNP-TV-Z]{26})\b/.exec(String(line))?.[1] ?? null).find(Boolean) ?? null
    : null;
  if (reportArtMatch) {
    actions.push(h('button', {
      type: 'button', class: 'button quiet',
      dataset: { action: 'open-artifact-dialog', artifact: reportArtMatch, focus: `art-open-card:${cardId}:${reportArtMatch}` },
    }, icon('layers'), t('artifactOpenReportBtn')));
  }
  const draftBox = open && htmlDecision
    ? h('div', { class: 'artifact-draft-box', role: 'status', 'aria-live': 'polite', dataset: { artifactDraftBox: cardId }, hidden: !selectedOpt && !draftNote },
      h('p', { class: 'artifact-draft-selection', dataset: { artifactDraftSelection: cardId }, hidden: !selectedOpt },
        selectedOpt ? t('artifactSelectionDraft', { option: selectedOpt.label }) : ''),
      h('pre', { class: 'artifact-draft-notes', dataset: { artifactDraftNotes: cardId }, hidden: !draftNote },
        draftNote ? t('artifactAnnotationsDraft', { notes: draftNote }) : ''))
    : null;
  const frameBox = frameOpen && htmlDecision
    ? artifactFrames.renderSandboxedFrameBox({
        h,
        icon,
        artifactId: htmlDecision.artifactId,
        cardId,
        htmlDecision,
        title: cardTitle(card) || t('artifactKindHtmlDecision'),
      })
    : null;
  return h('div', {
    class: `card${open ? ' is-open' : ''}`,
    dataset: { tone: card.tone, kind: card.kind, ...(htmlDecision ? { decisionCard: cardId } : {}) },
  },
    h('div', { class: 'card-kind' },
      icon(KIND_ICONS[card.kind]),
      t(`kind${cap(card.kind)}`),
      projectAttr?.projectSlug ? renderProjectSlugBadge(projectAttr.projectSlug, projectAttr.projectName) : null),
    cardTitle(card) ? h('h3', { class: 'card-title' }, cardTitle(card)) : null,
    card.body.length ? h('div', { class: 'card-body' }, card.body.map(markup)) : null,
    decision ? h('div', { class: 'decision-context' },
      h('p', null, card.kind === 'memory' || cardId.startsWith('skilloffer:') ? t('activityOptional') :
        card.kind === 'question' && !decision.hasDeferredAction && !/^(race|gate|prwatchapproval|depstale):/.test(cardId)
          ? t('activityQuestion') : t('activityWhy')),
      h('small', null, t('activityEvidence', { ref: cardId }), ' · ', new Date(decision.at).toLocaleString(localeTag()))) : null,
    depSlot.infoNode,
    frameBox,
    draftBox,
    actions.length || canAnswer ? h('div', { class: 'card-actions' }, actions,
      canAnswer ? h('button', { type: 'button', class: 'button quiet', dataset: { reply: cardId, focus: `reply:${cardId}` } }, t('answer')) : null) : null,
    busy ? h('div', { class: 'card-busy' }, t('cardWorking')) : null,
    !open ? h('div', { class: 'card-state' }, icon('check'), t('cardHandled')) : null,
    card.note ? h('p', { class: 'card-note' }, card.note) : null);
}

// ---- the top bar and the sidebar ---------------------------------------------------------------

function renderTop() {
  const snapshot = state.snapshot;
  const summary = summarize(snapshot);
  const healthyOnline = (snapshot.machines ?? []).filter((m) => !m.revoked && m.online && !m.draining).length;
  $('#machine-summary').textContent = `${summary.machinesOnline} / ${summary.machinesTotal}`;
  $('#machine-dot').className = `status-dot ${summary.machinesTotal === 0 ? 'gray' : healthyOnline > 0 ? 'green' : 'amber'}`;
  $('#running-count').textContent = String(summary.running);
  $('#running-dot').className = `status-dot ${summary.running ? 'green pulse' : 'gray'}`;
  $('#waiting-count').textContent = t(summary.needs === 1 ? 'decisionCountOne' : 'decisionCount', { count: summary.needs });
  $('.waiting-status').classList.toggle('all-clear', summary.needs === 0);
  const cpCounts = controlPlaneCounts(snapshot.controlPlaneSummary);
  $('#control-count').textContent = String(cpCounts.activeAuto);
  $('#control-dot').className = `status-dot ${cpCounts.attentionCount > 0 ? 'amber' : cpCounts.activeAuto > 0 ? 'green' : 'gray'}`;
  $('.control-status').title = t('controlPlaneTooltip', { used: cpCounts.residentUsed, cap: cpCounts.residentCap, auto: cpCounts.activeAuto });
  const sidebarCp = $('#sidebar-control-count');
  if (sidebarCp) sidebarCp.textContent = cpCounts.activeAuto > 0 ? ` · ${cpCounts.activeAuto}` : '';
  renderMobileCount(document, summary, t);
  const spend = $('#spend');
  spend.hidden = false;
  spend.classList.toggle('over', snapshot.budget.over);
  spend.title = snapshot.budget.over ? t('overBudget') : t('spendTitle', { limit: formatUsd(snapshot.budget.limitUsd) });
  $('#spend-value').textContent = formatUsd(snapshot.budget.costUsd);
  document.title = `${summary.needs ? `(${summary.needs}) ` : ''}${t('workspaceTitle')}`;
}

function renderConnection() {
  if (state.connection !== 'live') { undoWindow.cancel(); cancelReviewCheck(); }
  $('#connection').dataset.state = state.connection;
  $('#connection-label').textContent = t(state.connection === 'live' ? 'live' : state.connection);
}

function renderSidebar() {
  const snapshot = state.snapshot;
  const list = $('#thread-list');
  const archivedCount = snapshot.archivedCount ?? 0;
  const activeProject = activeProjectLens();
  const projectsEl = $('#sidebar-projects');
  if (projectsEl) {
    const projRows = (snapshot.projects ?? []).map((p) => [p.projectId, p.slug, p.name, p.status, p.goal ?? '', p.threadCounts?.total ?? 0]);
    redraw('projects-lens', [getLocale(), state.projectSlug, projRows], () => preservingFocus(projectsEl, () => {
      const lensNode = renderSidebarProjectLens({
        projects: snapshot.projects ?? [],
        selectedSlug: state.projectSlug,
        onSelectSlug: (slug) => setProjectFilter(slug),
        onManage: () => openControlPlaneTab('projects'),
      });
      projectsEl.hidden = !lensNode;
      projectsEl.replaceChildren(...(lensNode ? [lensNode] : []));
    }));
  }
  const rolesEl = $('#sidebar-roles');
  if (rolesEl) {
    const roleRows = (snapshot.roles ?? []).map((r) => [r.roleId, r.slug, r.name, r.status, r.pendingSuggestions, r.hasOpenAttention, Boolean(r.runningAuto)]);
    redraw('roles', [getLocale(), state.selectedRole, roleRows, snapshot.busyScopes, snapshot.attention.map((a) => [a.id, a.roleId])], () => preservingFocus(rolesEl, () => {
      rolesEl.replaceChildren(renderSidebarRoles({
        roles: snapshot.roles ?? [],
        selectedRoleId: state.selectedRole,
        busyScopes: snapshot.busyScopes,
        attention: snapshot.attention,
        onManage: () => openControlPlaneTab('roles'),
      }));
    }));
  }
  const rows = snapshot.threads.map((thread) => [
    thread.id, thread.title, thread.state, thread.kind ?? 'matter', thread.ownerRoleSlug ?? '',
    thread.projectId ?? '', thread.projectSlug ?? '', thread.depStatus ?? 'none',
    (thread.blocking ?? []).map((b) => [b.edgeId, b.title, b.satisfyOn]),
    Boolean(thread.archived), thread.unread, thread.lastActivityAt, thread.machine,
    thread.workers.map((worker) => [worker.id, worker.agent, worker.state, worker.gateStatus, worker.workerRelation, worker.branch, worker.machine, worker.createdAt]),
    previewOf(thread, snapshot.messages),
  ]);
  redraw('threads', [getLocale(), state.filter, state.projectSlug, activeProject?.projectId ?? null, state.selected, state.session, [...state.unfoldedThreads], state.showArchived, archivedCount, rows, minuteBucket()], () => preservingFocus(list, () => {
    const groups = groupThreads(snapshot.threads, state.filter, activeProject?.projectId ?? null);
    const archivedToggle = archivedCount > 0 || state.showArchived
      ? h('div', { class: 'archived-toggle-wrap' }, h('button', {
        type: 'button', class: 'archived-toggle', 'aria-pressed': String(state.showArchived),
        dataset: { action: 'toggle-archived', focus: 'toggle-archived' },
      }, h('span', null, icon('archive'), ' ', t('showArchived', { count: archivedCount })), icon(state.showArchived ? 'chevron-down' : 'chevron-right')))
      : null;
    if (groups.length === 0) {
      const searching = state.filter.trim() !== '';
      list.replaceChildren(...[h('div', { class: 'empty-state' }, icon(searching ? 'search' : 'layers'),
        h('strong', null, t(searching ? 'noResults' : 'noThreads')), h('p', null, t(searching ? 'searchHint' : 'noThreadsHelp')),
        searching ? h('button', { type: 'button', class: 'button', dataset: { action: 'clear-search' } }, t('clearSearch')) : null), archivedToggle].filter(Boolean));
      return;
    }
    list.replaceChildren(...groups.map((group) => h('section', { class: 'thread-group' },
      h('h2', { class: 'group-label' }, h('span', { class: `status-dot ${stateColor(group.state)}` }), stateLabel(group.state), h('span', { class: 'group-count' }, t(group.threads.length === 1 ? 'threadCountOne' : 'threadCount', { count: group.threads.length }))),
      group.threads.map((thread) => {
        const active = state.selected === thread.id && !state.session;
        const hasWorkers = thread.workers.length > 0;
        const expanded = hasWorkers && (state.unfoldedThreads.has(thread.id) || (state.selected === thread.id && Boolean(state.session)));
        const meta = [[...new Set(thread.workers.map((worker) => worker.agent))].join(', '), thread.machine].filter(Boolean).join(' · ');
        return renderThreadTreeNode({
          thread,
          active,
          hasWorkers,
          expanded,
          meta,
          previewText: previewOf(thread, snapshot.messages),
          selectedThread: state.selected,
          selectedSession: state.session,
          agentName,
          ago,
          threadHref: urlFor(thread.id, null),
          workerHrefFor: (wid) => urlFor(thread.id, wid),
          showProjectBadge: !activeProject,
        });
      }))), ...(archivedToggle ? [archivedToggle] : []));
  }));
  const homeHref = urlFor(null, null, null);
  $('.all-conversation').setAttribute('href', homeHref);
  $('.brand')?.setAttribute('href', homeHref);
  const isHomeActive = !state.selected && !state.selectedRole && !state.activity;
  const activityLink = $('.activity-link');
  activityLink.href = activityHref(state.activity, state.projectSlug, state.activityRole);
  activityLink.classList.toggle('active', !!state.activity);
  activityLink.setAttribute('aria-current', state.activity ? 'page' : 'false');
  $('.all-conversation').classList.toggle('active', isHomeActive);
  if (!isHomeActive) $('.all-conversation').removeAttribute('aria-current');
  else $('.all-conversation').setAttribute('aria-current', 'page');

  const summary = summarize(snapshot);
  $('#online-count').textContent = summary.machinesTotal ? t('machineCount', { count: summary.machinesOnline }) : '';
  const machines = snapshot.machines.filter((machine) => !machine.revoked);
  redraw('machines', [getLocale(), machines], () => $('#machine-list').replaceChildren(...(machines.length ? machines.map((machine) => h('button', {
    type: 'button', class: `machine-row${machine.online ? (machine.draining ? ' draining' : '') : ' offline'}`, dataset: { action: 'machines' },
    title: `${machine.name} · ${!machine.online ? t('offline') : machine.draining ? `${t('draining')} · ${t('slots', { used: machine.slots?.running ?? 0, total: machine.slots?.max ?? 0 })}` : t('slots', { used: machine.slots?.running ?? 0, total: machine.slots?.max ?? 0 })}`,
  }, icon('laptop'), h('span', null, machine.name),
  h('span', { class: 'slots' }, !machine.online ? t('offline') : machine.draining ? t('draining') : `${machine.slots?.running ?? 0} / ${machine.slots?.max ?? 0}`),
  h('span', { class: `status-dot ${!machine.online ? 'gray' : machine.draining ? 'amber' : 'green'}` }))) : [h('p', { class: 'muted-copy' }, t('noMachines'))])));
}

// ---- the conversation -----------------------------------------------------------------------------

function threadReference(threadId, fallbackAttr = null) {
  const thread = threadById(threadId);
  if (!thread) return null;
  const slug = thread.projectSlug ?? fallbackAttr?.projectSlug ?? null;
  const projName = thread.projectName ?? fallbackAttr?.projectName ?? null;
  return h('a', { class: 'thread-reference', href: urlFor(thread.id, null), dataset: { nav: thread.id } },
    icon('layers'),
    thread.title,
    slug ? renderProjectSlugBadge(slug, projName) : null);
}

function userMessage(message) {
  const failed = message.pending === 'failed';
  const thread = state.selected ? null : threadById(message.threadId);
  const projSlug = !state.selected ? (thread?.projectSlug ?? message.projectSlug ?? null) : null;
  const projName = !state.selected ? (thread?.projectName ?? message.projectName ?? null) : null;
  return h('article', { class: `user-message${message.pending === 'sending' ? ' is-pending' : ''}${failed ? ' is-failed' : ''}`, id: message.id },
    h('div', { class: 'user-body' }, message.text),
    h('div', { class: 'user-meta' },
      `${t('you')} · ${formatClock(message.at)}${thread ? ` · ${thread.title}` : ''}`,
      projSlug ? renderProjectSlugBadge(projSlug, projName) : null,
      message.channel === 'feishu' ? h('span', { class: 'channel-tag' }, t('viaFeishu')) : null,
      message.pending === 'sending' ? ` · ${t('sending')}` : null,
      failed ? [' · ', h('span', { class: 'failed' }, t('notSent')), h('button', { type: 'button', dataset: { retry: message.id.slice('user:web:'.length), focus: `retry:${message.id}` } }, t('retry'))] : null));
}

function assistantMessage(message) {
  const thread = message.threadId ? threadById(message.threadId) : null;
  const projAttr = {
    projectSlug: thread?.projectSlug ?? message.projectSlug ?? null,
    projectName: thread?.projectName ?? message.projectName ?? null,
  };
  return h('article', { class: `message${message.sideAsk ? ' is-side-ask' : ''}`, id: message.id },
    h('div', { class: 'message-header' },
      h('img', { class: 'agent-avatar', src: '/brand/otto.svg', width: 26, height: 26, alt: '' }),
      'Otto',
      message.sideAsk ? h('span', { class: 'side-ask-badge' }, t('sideAskBadge')) : null,
      h('span', { class: 'message-time' }, formatClock(message.at))),
    h('div', { class: 'message-body' },
      state.selected ? null : threadReference(message.threadId, message),
      message.card ? cardNode(message.card, message.id, message.open === true, message.skillOffer ?? null, projAttr, message.depReady ?? null, message.htmlDecision ?? null) : markup(message.text ?? '')));
}

/** The reply being written, shown as it arrives; the finished message replaces it. */
function liveMessage(live) {
  return h('article', { class: 'message live', id: 'live-reply' },
    h('div', { class: 'message-header' }, h('img', { class: 'agent-avatar', src: '/brand/otto.svg', width: 26, height: 26, alt: '' }), 'Otto'),
    h('div', { class: 'message-body' }, markup(trimOpenMarkup(live.text)), h('span', { class: 'working-dots' }, h('i'), h('i'), h('i'))));
}

function workingNode() {
  const scopeId = activeScopeId();
  const stopping = state.stoppingScopes.has(scopeId);
  const queued = [...state.pending.values()].filter((entry) => entry.status === 'sending' && (entry.roleId ?? entry.threadId ?? 'home') === scopeId).length;
  const scoped = state.selected
    ? [threadById(state.selected)].filter(Boolean)
    : (state.snapshot?.threads ?? []).filter((entry) => !entry.archived);
  const hasRunningAgents = scoped.some((entry) => entry.workers.some(isActiveWorker));
  return h('div', { class: 'working', role: 'status' },
    h('span', { class: 'working-dots' }, h('i'), h('i'), h('i')),
    h('span', { class: 'working-label' }, queued > 1 ? t('workingQueued', { count: queued - 1 }) : t('working')),
    h('button', { type: 'button', class: 'stop-turn', dataset: { action: 'stop-turn' }, disabled: stopping ? '' : null }, stopping ? t('stopping') : t('stopTurn')),
    hasRunningAgents ? h('span', { class: 'working-subnote' }, t('workingAgentsSeparate')) : null);
}

function threadContextBadge(thread) {
  if (!thread?.workers?.length) return null;
  const sorted = [...thread.workers].sort((a, b) => (isActiveWorker(b) ? 1 : 0) - (isActiveWorker(a) ? 1 : 0) || b.createdAt - a.createdAt);
  const candidate = sorted.find((w) => classifyWorkerContext(w).hasTelemetry);
  if (!candidate) return null;
  const ctx = classifyWorkerContext(candidate);
  if (ctx.percent === null && !(ctx.tokens > 0)) return null;
  const label = ctx.percent !== null
    ? t('ctxHeaderBadgePct', { percent: ctx.percent })
    : t('ctxHeaderBadgeTok', { tokens: formatCompactTokens(ctx.tokens) });
  return h('span', { class: `state-badge context-pill level-${ctx.level}` }, label);
}

const { getScopePage, ensureScopePage, loadOlderMessages, markAllScopesStale } = createScopePager({
  state,
  request: (path, body, method) => request(path, body, method),
  renderFeed: (stick) => renderFeed(stick),
  clearFeedCache: () => drawn.delete('feed'),
  getFeedNode: () => $('#feed'),
});

function activeScopeId() {
  return state.selectedRole ?? state.selected ?? 'home';
}

function isScopeBusy(scopeId = activeScopeId()) {
  const scopes = state.snapshot?.busyScopes;
  if (Array.isArray(scopes)) {
    return scopes.includes(scopeId)
      || [...state.pending.values()].some((entry) => entry.status === 'sending' && (entry.roleId ?? entry.threadId ?? 'home') === scopeId);
  }
  return working();
}

function liveForCurrentScope() {
  const scopeId = activeScopeId();
  const scoped = state.liveByScope.get(scopeId);
  if (scoped) return scoped;
  if (!state.selected && !state.selectedRole && state.homeMode === 'focused') return null;
  if (state.live && !state.selectedRole && (!state.selected || state.live.threadId === state.selected)) return state.live;
  return null;
}

function activeProjectLens() {
  return resolveActiveProjectLens(state.snapshot?.projects, state.projectSlug);
}

function setProjectFilter(nextSlug, { push = true } = {}) {
  const clean = nextSlug ? parseProjectQuerySlug(`?project=${nextSlug}`) : null;
  const resolved = clean && state.snapshot
    ? (resolveActiveProjectLens(state.snapshot.projects, clean)?.slug ?? null)
    : clean;
  if (resolved === state.projectSlug) return;
  state.projectSlug = resolved;
  state.visit = {};
  if (state.activity) renderPane();
  if (push) history.pushState(null, '', state.activity ? activityHref(state.activity, resolved, state.activityRole) : urlFor(state.selected, state.session, state.selectedRole, resolved));
  if (state.snapshot) {
    renderSidebar();
    renderFeed(false);
    renderContext();
  }
}

function ensureThreadDepDraft(threadId) {
  let entry = state.threadDepDrafts.get(threadId);
  if (!entry) {
    entry = { dependsOnThreadId: '', satisfyOn: 'report_done', prUrl: '', busy: false, error: null };
    state.threadDepDrafts.set(threadId, entry);
  }
  return entry;
}

function updateThreadDepDraft(threadId, patch) {
  const entry = ensureThreadDepDraft(threadId);
  Object.assign(entry, patch);
  state.depFormRev += 1;
  if (state.snapshot) renderContext();
}

async function addThreadDependencyFromPanel(threadId) {
  const draft = ensureThreadDepDraft(threadId);
  if (draft.busy || !draft.dependsOnThreadId) return;
  draft.busy = true;
  draft.error = null;
  state.depFormRev += 1;
  renderContext();
  try {
    const payload = {
      id: uuid(),
      action: 'add',
      threadId,
      dependsOnThreadId: draft.dependsOnThreadId,
      satisfyOn: draft.satisfyOn || 'report_done',
      ...(draft.satisfyOn === 'pr_merged' ? { prUrl: (draft.prUrl ?? '').trim() } : {}),
    };
    const { status, data } = await request('/app/api/thread-deps', payload);
    if (status === 200 && data?.ok) {
      state.threadDepDrafts.delete(threadId);
      const addedToastKey = data.warning === 'no_merge_observer' ? 'threadDepNoObserverToast' : 'threadDepAddedToast';
      toast(t(addedToastKey));
      await refresh();
      return;
    }
    draft.error = t(depErrorI18nKey(data?.error));
  } catch {
    draft.error = t('depErr_failed');
  } finally {
    if (state.threadDepDrafts.has(threadId)) {
      draft.busy = false;
    }
    state.depFormRev += 1;
    if (state.snapshot) renderContext();
  }
}

async function startEdgeMergeWatchFromPanel(threadId, edgeId, prUrl) {
  if (!threadId || !edgeId || !prUrl || state.watchingDepEdges.has(edgeId)) return;
  state.watchingDepEdges.add(edgeId);
  renderContext();
  try {
    await postWatchPrUntilMerged({ request, uuid, toast, threadId, prUrl, onSuccess: () => refresh() });
  } finally {
    state.watchingDepEdges.delete(edgeId);
    if (state.snapshot) renderContext();
  }
}

function openControlPlaneTab(tab, target = null) {
  state.dialog = { type: 'control-plane', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
  drawn.delete('dialog');
  controlPlane.open(tab, target);
  renderDialog();
}

let rolesDetailLoading = false;
let rolesDetailQueued = false;
async function loadRolesDetail() {
  if (rolesDetailLoading) {
    rolesDetailQueued = true;
    return;
  }
  rolesDetailLoading = true;
  try {
    do {
      rolesDetailQueued = false;
      const { status, data } = await request('/app/api/roles');
      if (status === 200 && data) {
        state.rolesDetail = data;
        state.rolesDetailRev += 1;
        if (state.snapshot) {
          renderFeed(false);
          renderContext();
        }
      }
    } while (rolesDetailQueued);
  } catch { /* non-fatal; retried on next refresh */ } finally {
    rolesDetailLoading = false;
  }
}

async function decideRoleSuggestion(roleId, suggestionId, action, expectedCreatedAt, extra = {}) {
  if (state.roleSugBusy) return;
  state.roleSugBusy = suggestionId;
  renderFeed(false);
  try {
    const { status, data } = await request(`/app/api/roles/${encodeURIComponent(roleId)}/suggestions`, {
      id: uuid(),
      suggestionId,
      action,
      ...(typeof expectedCreatedAt === 'number' ? { expectedCreatedAt } : {}),
      ...(extra.repoId ? { repoId: extra.repoId } : {}),
      ...(extra.targetMode ? { targetMode: extra.targetMode } : {}),
      ...(extra.targetToken ? { targetToken: extra.targetToken } : {}),
      ...(extra.planTargetToken ? { planTargetToken: extra.planTargetToken } : {}),
    });
    if (status === 200) {
      const toastKey = action === 'accept'
        ? 'roleSugApprovedToast'
        : action === 'snooze'
          ? 'roleSugSnoozedToast'
          : action === 'restamp'
            ? 'roleSugRestampedToast'
            : 'roleSugDismissedToast';
      toast(t(toastKey));
      await Promise.all([refresh(), loadRolesDetail()]);
    } else if (status !== 401) {
      const code = typeof data?.error === 'string' ? data.error : '';
      const errKey = depReadyErrorI18nKey(code);
      const base = errKey
        ? t(errKey)
        : code === 'skill_changed'
          ? t('cpRoleSkillChangedErr')
          : launchPlanErrorMessage(code, t('roleActionFailed'));
      // UX-3: append the first concrete changes (skill sha / machine) so the owner sees WHAT changed.
      const changeLines = Array.isArray(data?.changes) ? data.changes.slice(0, 2).map(formatSuggestionChange).filter(Boolean) : [];
      toast(changeLines.length > 0 ? `${base} ${changeLines.join('; ')}` : base);
      if (status === 409) await Promise.all([refresh(), loadRolesDetail()]);
    }
  } catch {
    toast(t('roleActionFailed'));
  } finally {
    state.roleSugBusy = null;
    if (state.snapshot) renderFeed(false);
  }
}

async function cancelFanoutAction(target) {
  const targetId = target?.committeeId ?? target?.groupId;
  const busyTag = targetId ? `cancel:${targetId}` : null;
  if (!busyTag || state.fanoutBusy.has(busyTag)) return;
  if (target.confirmText && typeof window.confirm === 'function' && !window.confirm(target.confirmText)) return;
  state.fanoutBusy.add(busyTag);
  renderFeed(false);
  try {
    const { status, data } = await request('/app/api/fanouts/cancel', {
      id: uuid(),
      ...(target.committeeId ? { committeeId: target.committeeId } : { groupId: target.groupId }),
    });
    if (status === 200 && data?.ok) {
      toast(fanoutStoppedToastText(data));
      await refresh();
    } else if (status !== 401) {
      toast(cancelFanoutErrorMessage(typeof data?.error === 'string' ? data.error : ''));
      await refresh();
    }
  } catch {
    toast(t('cpActionFailed'));
  } finally {
    state.fanoutBusy.delete(busyTag);
    if (state.snapshot) renderFeed(false);
  }
}

async function submitCouncil(payload) {
  try {
    const {status,data} = await request('/app/api/council',{id:uuid(),...payload});
    if (status!==200) toast(data?.reason || data?.error || t('cpActionFailed'));
    else if (data.saved) toast(t('cSave')+' ✓');
    await refresh();
  } catch { toast(t('cpActionFailed')); }
}
async function submitPlaybook(payload) {
  try {
    const {status,data} = await request('/app/api/playbook',payload);
    if (status===409) window.alert([t('pbConflict'),data.category,data.appliesWhen,'− '+(data.current || '—'),'+ '+data.proposed].join('\n'));
    else if (status!==200) toast(data?.error==='policy_change_forbidden' ? t('pbForbidden') : t('cpActionFailed'));
    else if (data.once && state.selectedRole===payload.roleId) {
      const input = $('#message-input');
      input.value += '\n'+t('pbOnceHint')+' · '+data.once;
      input.dispatchEvent(new Event('input',{bubbles:true}));
      input.focus();
    } else if (data.adopted) toast(t('pbActive')+' · v'+data.revision);
    await Promise.all([refresh(),loadRolesDetail()]);
  } catch { toast(t('cpActionFailed')); }
}

async function draftPlanFromCommitteeAction(committeeId,phaseRevision) {
  const busyTag = committeeId ? `draft:${committeeId}` : null;
  if (!busyTag || state.fanoutBusy.has(busyTag) || state.draftRequestedCommittees.has(committeeId)) return;
  state.fanoutBusy.add(busyTag);
  renderFeed(false);
  try {
    const { status, data } = await request('/app/api/fanouts/draft-plan', {
      id: uuid(),phaseRevision,
      committeeId,
    });
    if ((status === 200 || status === 202) && data?.ok) {
      if (!data.alreadyPending) {
        state.draftRequestedCommittees.set(committeeId, {
          roleId: typeof data.roleId === 'string' ? data.roleId : null,
          requestedAt: Date.now(),
          sawBusy: false,
        });
      }
      toast(t('fanoutDraftPlanSentToast'));
      await Promise.all([refresh(), loadRolesDetail()]);
    } else if (status !== 401) {
      const code = typeof data?.error === 'string' ? data.error : '';
      toast(launchPlanErrorMessage(code, t('cpActionFailed')));
      if (status === 409) await refresh();
    }
  } catch {
    toast(t('cpActionFailed'));
  } finally {
    state.fanoutBusy.delete(busyTag);
    if (state.snapshot) renderFeed(false);
  }
}

async function setRoleStatusAction(roleId, nextStatus, opts = {}) {
  if (state.roleBusyAction) return false;
  state.roleBusyAction = `${roleId}:${nextStatus}`;
  renderFeed(false);
  try {
    const { status, data } = await request('/app/api/roles', {
      id: uuid(),
      action: 'set_status',
      roleId,
      status: nextStatus,
      ...(opts.successorRoleId ? { successorRoleId: opts.successorRoleId } : {}),
      ...(opts.expandScope ? { expandScope: true } : {}),
    });
    if (status === 200) {
      const toastKey = nextStatus === 'paused' ? 'rolePausedToast' : nextStatus === 'archived' ? 'roleArchivedToast' : (opts.wasArchived ? 'roleRestoredToast' : 'roleResumedToast');
      toast(t(toastKey));
      await Promise.all([refresh(), loadRolesDetail()]);
      return { ok: true };
    }
    if (status === 409 && data?.error === 'successor_scope_mismatch') {
      const missingRepoIds = Array.isArray(data?.missingRepoIds) ? data.missingRepoIds : [];
      return { ok: false, scopeMismatch: true, missingRepoIds };
    }
    if (status !== 401) toast(typeof data?.error === 'string' ? data.error : t('roleActionFailed'));
    return { ok: false };
  } catch {
    toast(t('roleActionFailed'));
    return { ok: false };
  } finally {
    state.roleBusyAction = null;
    if (state.snapshot) renderFeed(false);
  }
}

function openRoleArchiveDialog(role) {
  state.roleArchiveDraft = { roleId: role.roleId, successorRoleId: '', needsExpand: false, expandScope: false, missingRepoNames: [], saving: false, error: null };
  state.dialog = { type: 'role-archive', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
  drawn.delete('dialog');
  renderDialog();
}

async function confirmRoleArchive() {
  const draft = state.roleArchiveDraft;
  if (!draft || draft.saving) return;
  draft.saving = true;
  draft.error = null;
  bumpDialog();
  const res = await setRoleStatusAction(draft.roleId, 'archived', {
    ...(draft.successorRoleId ? { successorRoleId: draft.successorRoleId } : {}),
    ...(draft.expandScope ? { expandScope: true } : {}),
  });
  draft.saving = false;
  if (res?.ok) {
    state.roleArchiveDraft = null;
    if (state.dialog?.type === 'role-archive') closeDialog();
    return;
  }
  if (res?.scopeMismatch) {
    const repoNames = new Map((state.rolesDetail?.repos ?? availableReposForPicker(state.snapshot?.machines)).map((r) => [r.repoId ?? r.id, r.name]));
    draft.needsExpand = true;
    draft.missingRepoNames = (res.missingRepoIds ?? []).map((id) => repoNames.get(id) ?? id);
    draft.error = t('roleArchiveScopeMismatch');
  } else {
    draft.error = t('roleActionFailed');
  }
  if (state.dialog?.type === 'role-archive') bumpDialog();
}

function renderFeed(stick) {
  const snapshot = state.snapshot;
  const feed = $('#feed');
  const thread = state.selected ? threadById(state.selected) : null;
  const activeRole = !thread && state.selectedRole ? roleById(state.selectedRole) : null;
  const activeProject = activeProjectLens();
  const titles = snapshot.threads.map((entry) => [
    entry.id, entry.title, entry.state, entry.kind ?? 'matter',
    entry.projectSlug ?? '', entry.depStatus ?? 'none', Boolean(entry.archived),
  ]);
  const threadCtxSig = thread ? thread.workers.map((w) => [w.id, w.state, w.contextPercent, w.contextTokens, w.compactionCount]) : null;
  const slice = state.historySlice;
  const page = getScopePage();
  const live = !slice ? liveForCurrentScope() : null;
  const scopeId = activeScopeId();
  const scopeBusy = isScopeBusy(scopeId);
  const sideAsking = state.sideAskingScopes.has(scopeId);
  const stopping = state.stoppingScopes.has(scopeId);
  const roleSuggestions = activeRole ? (state.rolesDetail?.suggestionsByRole?.[activeRole.roleId] ?? []) : [];
  const projectOverview = activeProject && !thread && !activeRole
    ? deriveProjectHomeOverview(snapshot, activeProject.projectId)
    : null;
  const projBannerSig = activeProject ? [
    activeProject.projectId, activeProject.slug, activeProject.name, activeProject.status,
    activeProject.goal, activeProject.specText, activeProject.updatedAt,
    activeProject.threadCounts, activeProject.cappedRoleIds,
    projectOverview,
  ] : null;
  // Dedicated fan-out command strip redraw region: isolated from streaming `live?.text`
  // so member output <details> and keyboard focus are never reset while tokens stream.
  const fanoutStripEl = $('#fanout-command-strip');
  if (fanoutStripEl) {
    if (draftGraceTimer) {
      clearTimeout(draftGraceTimer);
      draftGraceTimer = null;
    }
    const allCommittees = (snapshot.threads ?? []).flatMap((th) =>
      Array.isArray(th.fanouts?.committees) ? th.fanouts.committees : [],
    );
    const reconcile = reconcileDraftRequestedCommittees(
      state.draftRequestedCommittees,
      allCommittees,
      snapshot.busyScopes,
      snapshot.runningAutoRoleIds,
      Date.now(),
    );
    if (reconcile.nextDelayMs !== null) {
      draftGraceTimer = setTimeout(() => {
        draftGraceTimer = null;
        if (state.snapshot) renderFeed(false);
      }, reconcile.nextDelayMs);
    }
    redraw('fanout-strip', [getLocale(), state.selected, state.selectedRole, [...state.fanoutBusy], [...state.draftRequestedCommittees.keys()], thread?.fanouts ?? null], () => {
      if (!thread || activeRole) {
        fanoutStripEl.hidden = true;
        fanoutStripEl.replaceChildren();
        return;
      }
      const findingsOpenState = {};
      for (const d of fanoutStripEl.querySelectorAll('details[data-fanout-findings]')) {
        findingsOpenState[d.dataset.fanoutFindings] = d.open;
      }
      const memberOpenState = {};
      for (const d of fanoutStripEl.querySelectorAll('details[data-fanout-member-out]')) {
        memberOpenState[d.dataset.fanoutMemberOut] = d.open;
      }
      const fanoutNode = renderThreadFanoutCard({
        thread,
        busyKeys: state.fanoutBusy,
        draftRequested: state.draftRequestedCommittees,
        findingsOpenState,
        memberOpenState,
        onCancelFanout: (target) => void cancelFanoutAction(target),
        onCouncil:submitCouncil,
        onDraftPlan: (committeeId,revision) => void draftPlanFromCommitteeAction(committeeId,revision),
        onViewSuggestion: (roleId) => { go({ role: roleId }); },
      });
      fanoutStripEl.hidden = !fanoutNode;
      preservingFocus(fanoutStripEl, () => {
        fanoutStripEl.replaceChildren(...(fanoutNode ? [fanoutNode] : []));
      });
    });
  }

  const feedFrameSigs = [...state.openCardFrames].map((cid) => {
    const msg = snapshot.messages.find((m) => m.id === cid) ?? snapshot.attention.find((a) => a.id === cid);
    const aid = msg?.htmlDecision?.artifactId ?? '';
    return [cid, aid, state.artifactFrameRevs.get(aid) ?? 0];
  });
  redraw('feed', [getLocale(), state.selected, state.selectedRole, state.projectSlug, projBannerSig, activeRole?.status, activeRole?.name, activeRole?.slug, activeRole?.pendingSuggestions, state.rolesDetailRev, state.roleBusyAction, state.roleSugBusy, [...state.depReadySelections.entries()], feedFrameSigs, [...state.openCardFrames], state.homeMode, slice, snapshot.messages, snapshot.threadFolds, state.pagesRev, page.messages.length, page.hasOlder, page.loading, snapshot.busy, snapshot.busyScopes, scopeBusy, sideAsking, stopping, [...state.pending.values()], [...state.busyCards], titles, threadCtxSig, dayKey(serverNow()), live?.text], () => {
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
    const oldTop = feed.scrollTop;

    $('#conversation-title').textContent = activeRole
      ? activeRole.name
      : thread
        ? thread.title
        : (state.homeMode === 'focused' ? t('homeConversation') : t('allMessages'));
    $('#conversation-subtitle').textContent = activeRole
      ? t('roleDirectHint')
      : thread
        ? [thread.repos.join(', '), [...new Set(thread.workers.map((worker) => worker.agent))].join(', '), thread.machine].filter(Boolean).join(' · ')
        : (state.homeMode === 'focused' ? t('homeFocusedHint') : t('homeFullHint'));
    $('#conversation-subtitle').hidden = !$('#conversation-subtitle').textContent;
    for (const badge of document.querySelectorAll('.heading-line .state-badge, .heading-line .project-slug-pill, .heading-line .dep-status-pill')) badge.remove();
    if (thread) {
      if (thread.projectSlug) {
        $('.heading-line').append(renderProjectSlugBadge(thread.projectSlug, thread.projectName));
      }
      if (thread.depStatus === 'blocked' || thread.depStatus === 'ready') {
        const depLabelKey = thread.depStatus === 'blocked' ? 'depBadgeBlocked' : 'depBadgeReady';
        $('.heading-line').append(h('span', {
          class: `dep-status-pill is-${thread.depStatus}`,
          title: formatThreadDepTooltip(thread),
        }, t(depLabelKey)));
      }
      if ((thread.kind ?? 'matter') === 'topic' && thread.workers.length === 0) {
        $('.heading-line').append(h('span', { class: 'state-badge topic' }, t('topicBadge')));
      }
      $('.heading-line').append(stateBadge(thread.state));
      if (thread.archived) $('.heading-line').append(stateBadge('archived'));
      const ctxBadge = threadContextBadge(thread);
      if (ctxBadge) $('.heading-line').append(ctxBadge);
    }
    const projBanner = $('#project-banner');
    if (projBanner) {
      if (activeProject) {
        const prevFold = projBanner.querySelector('details[data-project-spec]');
        const specOpen = prevFold?.dataset.projectSpec === activeProject.projectId && prevFold.open;
        projBanner.hidden = false;
        const actionPanelNode = projectOverview
          ? renderProjectActionPanel({
            overview: projectOverview,
            threadHrefFor: (tid) => urlFor(tid, null),
            onOpenCard: (cardId, tid) => {
              if (state.historySlice) { state.historySlice = null; renderFeed(false); }
              if (snapshot.messages.some((m) => m.id === cardId) && jumpTo(cardId)) return;
              if (tid) go({ thread: tid });
              openDetails();
            },
            onOpenRole: (rid) => go({ role: rid }),
            onOpenThread: (tid) => { go({ thread: tid }); openDetails(); },
            onViewAllTodos: () => { setProjectFilter(null); openDetails(); },
          })
          : null;
        projBanner.replaceChildren(renderProjectLensBanner({
          project: activeProject, actionPanel: actionPanelNode, specOpen,
          onClear: () => setProjectFilter(null),
          onEditProject: (proj) => openControlPlaneTab('projects', { projectId: proj.projectId }),
          onEditSpec: (proj) => openControlPlaneTab('projects', { projectId: proj.projectId, editSpec: true }),
        }));
      } else {
        projBanner.hidden = true;
        projBanner.replaceChildren();
      }
    }
    const banner = $('#scope-banner');
    banner.hidden = false;
    const sugStrip = $('#role-suggestions-strip');
    if (activeRole) {
      banner.replaceChildren(renderRoleHeaderBar({
        role: activeRole,
        busyAction: state.roleBusyAction,
        onTogglePause: (r) => void setRoleStatusAction(r.roleId, r.status === 'paused' ? 'active' : 'paused'),
        onOpenArchive: (r) => openRoleArchiveDialog(r),
        onRestore: (r) => void setRoleStatusAction(r.roleId, 'active', { wasArchived: true }),
        onEdit: (r) => openControlPlaneTab('roles', { editRoleId: r.roleId }),
        onRotateSession: (r) => void rotateRoleSession(r.roleId),
      }));
      if (sugStrip) {
        const stripNode = renderRoleSuggestionsStrip({
          role: activeRole, suggestions: roleSuggestions, busyKey: state.roleSugBusy,
          selectedRepos: state.depReadySelections,
          onSelectRepo: (sid, val) => { state.depReadySelections.set(sid, val); renderFeed(false); },
          onDecide: (rid, sid, action, createdAt, extra) => {
            const commit = () => decideRoleSuggestion(rid, sid, action, createdAt, extra);
            if (action === 'snooze' || action === 'dismiss') return undoWindow.stage(commit);
            return commit();
          },
          onRefresh: () => { void Promise.all([refresh(), loadRolesDetail()]); },
          onOpenThread: (tid) => go({ thread: tid }),
          onOpenMachines: () => openDialog('machines'),
          onEditThread: (tid) => { const target = threadById(tid); if (target) openSubtopicDialog('edit', target); },
        });
        sugStrip.hidden = !stripNode;
        preservingFocus(sugStrip, () => {
          sugStrip.replaceChildren(...(stripNode ? [stripNode] : []));
        });
      }
    } else {
      if (sugStrip) {
        sugStrip.hidden = true;
        sugStrip.replaceChildren();
      }
      if (thread) {
        banner.replaceChildren(
          h('span', null, t('scopeNotice')),
          h('div', { class: 'scope-banner-actions' },
            h('button', { type: 'button', onclick: () => editWorkflow(thread) }, t('contextFacts')),
            h('button', { type: 'button', dataset: { action: 'edit-thread', thread: thread.id } }, t('editSubtopicBtn')),
            h('button', { type: 'button', dataset: { action: 'all' } }, `${t('backToAll')} ↗`)),
        );
      } else {
        banner.replaceChildren(
          h('div', { class: 'home-mode-switch', role: 'group' },
            h('button', {
              type: 'button',
              class: `home-mode-btn${state.homeMode === 'focused' ? ' active' : ''}`,
              'aria-pressed': String(state.homeMode === 'focused'),
              dataset: { action: 'set-home-mode', mode: 'focused' },
            }, t('homeModeFocused')),
            h('button', {
              type: 'button',
              class: `home-mode-btn${state.homeMode === 'all' ? ' active' : ''}`,
              'aria-pressed': String(state.homeMode === 'all'),
              dataset: { action: 'set-home-mode', mode: 'all' },
            }, t('homeModeAll'))),
          h('button', { type: 'button', dataset: { action: 'new' } }, `+ ${t('newSubtopicTitle')}`),
        );
      }
    }

    const baseMessages = messagesFor(withPending(snapshot.messages, state.pending), state.selected, state.homeMode, state.selectedRole);
    const messages = slice ? slice.messages : mergeMessages(messagesFor(page.messages, state.selected, state.homeMode, state.selectedRole), baseMessages);
    const body = [];
    if (slice) {
      body.push(h('div', { class: 'history-slice-banner', role: 'status' },
        h('span', { class: 'history-slice-copy' }, icon('clock'), t('historySliceNotice', { count: slice.messages.length })),
        h('button', { type: 'button', dataset: { action: 'exit-history-slice' } }, t('historySliceBackLatest'))));
    } else if (page.hasOlder) {
      body.push(h('div', { class: 'load-older-row' },
        h('button', {
          type: 'button',
          class: 'button',
          disabled: page.loading ? '' : null,
          dataset: { action: 'load-older', focus: 'load-older' },
        }, page.loading ? t('loadingOlderMessages') : t('loadOlderMessages'))));
    }
    if (messages.length === 0) {
      const emptyTitle = activeRole ? 'roleEmptyMessages' : thread ? 'emptyThreadMessages' : 'emptyMessages';
      const emptyHelp = activeRole ? 'roleEmptyMessagesHelp' : thread ? 'emptyThreadHelp' : 'emptyMessagesHelp';
      body.push(h('div', { class: 'empty-state' }, icon('chat'), h('strong', null, t(emptyTitle)), h('p', null, t(emptyHelp))));
    }
    for (const group of groupByDay(messages, dayKey)) {
      body.push(h('div', { class: 'date-divider' }, dayLabel(group.at)));
      for (const message of group.messages) body.push(message.role === 'user' ? userMessage(message) : assistantMessage(message));
    }
    if (!slice && !thread && !activeRole && state.homeMode === 'focused') {
      const foldBar = renderHomeFoldBar(snapshot.threadFolds, threadById, (id) => urlFor(id, null));
      if (foldBar) body.push(foldBar);
    }
    if (!slice) {
      if (live) body.push(liveMessage(live));
      else if (scopeBusy) body.push(workingNode());
      if (sideAsking) {
        body.push(h('div', { class: 'working side-ask-working', role: 'status' },
          h('span', { class: 'working-dots' }, h('i'), h('i'), h('i')),
          h('span', { class: 'working-label' }, t('sideAskSending'))));
      }
    }

    preservingFocus(feed, () => feed.replaceChildren(h('div', { class: 'feed-inner' }, body)));
    feed.scrollTop = slice ? oldTop : (stick || nearBottom ? feed.scrollHeight : oldTop);
  });
}

// ---- the main pane: the conversation, or one worker's recorded session --------------------------------------

const agentName = (agent) => ({ pi: 'pi', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', agentica: 'Agentica' }[agent] ?? agent);

function urlFor(threadId, workerId, roleId = null, projectSlug = state.projectSlug) {
  return buildWorkspaceHref({ threadId, workerId, roleId, projectSlug });
}

function findWorker(workerId) {
  for (const thread of state.snapshot?.threads ?? []) {
    const worker = thread.workers.find((entry) => entry.id === workerId);
    if (worker) return worker;
  }
  return null;
}

function unmountViewer() {
  state.viewer?.handle.destroy();
  state.viewer = null;
}

/** Conversation | Agent sessions: the two ways to look at one thread. */
function viewTabs(thread, active) {
  return [
    h('button', { type: 'button', class: 'view-tab', dataset: { view: 'conversation', focus: 'view:conversation' }, 'aria-pressed': String(active === 'conversation') }, icon('chat'), t('tabConversation')),
    h('button', { type: 'button', class: 'view-tab', dataset: { view: 'sessions', focus: 'view:sessions' }, 'aria-pressed': String(active === 'sessions'), disabled: thread.workers.length ? null : true },
      icon('layers'), t('tabSessions'), thread.workers.length ? h('span', { class: 'view-count' }, String(thread.workers.length)) : null),
  ];
}

function renderTabs() {
  const thread = state.selected && !state.session ? threadById(state.selected) : null;
  const tabs = $('#view-tabs');
  redraw('tabs', [getLocale(), thread?.id ?? null, thread?.workers.length ?? 0], () => {
    tabs.hidden = !thread || thread.workers.length === 0;
    tabs.replaceChildren(...(thread ? viewTabs(thread, 'conversation') : []));
  });
}

const stateBadgeInline = (worker) => h('span', { class: 'worker-state' }, h('span', { class: `status-dot ${isActiveWorker(worker) ? 'green' : 'gray'}` }), tOr(`worker${cap(worker.state)}`, worker.state));

function renderSessionHeader(thread, worker) {
  const machine = worker.machine ?? '';
  redraw('session-header', [getLocale(), thread.id, thread.title, worker.id, worker.state, worker.branch, worker.createdAt, thread.workers.map((entry) => [entry.id, entry.state]), minuteBucket()], () => {
    $('#session-title').textContent = t('sessionTitle', { agent: agentName(worker.agent), machine });
    const subtitle = $('#session-subtitle');
    subtitle.replaceChildren(thread.title, ' · ', stateBadgeInline(worker));
    $('#session-tabs').replaceChildren(...viewTabs(thread, 'sessions'));
    const toolbar = $('#session-toolbar');
    const sessions = [...thread.workers].sort((a, b) => b.createdAt - a.createdAt);
    toolbar.hidden = sessions.length < 2;
    if (sessions.length < 2) {
      toolbar.replaceChildren();
      return;
    }
    const select = h('select', { id: 'session-picker', 'aria-label': t('sessionPicker') },
      sessions.map((entry) => h('option', { value: entry.id, selected: entry.id === worker.id ? true : null },
        [agentName(entry.agent), entry.machine, entry.branch, tOr(`worker${cap(entry.state)}`, entry.state), ago(entry.createdAt)].filter(Boolean).join(' · '))));
    select.addEventListener('change', () => go({ thread: thread.id, worker: select.value }));
    toolbar.replaceChildren(h('label', { class: 'session-picker', for: 'session-picker' }, h('span', null, t('sessionPicker')), select));
  });
}

function renderPane() {
  const thread = state.selected ? threadById(state.selected) : null;
  const worker = thread && state.session ? thread.workers.find((entry) => entry.id === state.session) ?? null : null;
  const reviewThread = state.review && threadById(state.review.thread);
  if (!reviewThread) state.review = null;
  const wide = !!(state.activity || state.review);
  $('#workspace').classList.toggle('wide', wide);
  $('#activity-view').hidden = !state.activity || !!state.review;
  $('#review-view').hidden = !state.review;
  $('#thread-review').hidden = !thread?.workers.some(canInspectWorkerDiff);
  $('.conversation').hidden = wide || Boolean(worker);
  $('#session-view').hidden = wide || !worker;
  if (wide) {
    unmountViewer();
    if (reviewThread) renderReview(reviewThread);
    else {
      $('#review-view').replaceChildren();
      drawActivity();
    }
    return;
  }
  $('#activity-view .activity-pinned').replaceChildren();
  drawn.delete('review');
  $('#review-view').replaceChildren();
  if (!worker) {
    unmountViewer();
    return;
  }
  renderSessionHeader(thread, worker);
  if (state.viewer?.workerId === worker.id) {
    state.viewer.handle.update();
    return;
  }
  unmountViewer();
  state.viewer = {
    workerId: worker.id,
    handle: mountSessionViewer($('#session-body'), {
      workerId: worker.id,
      agentLabel: agentName(worker.agent),
      isFrozen: () => threadById(thread.id)?.frozen || findWorker(worker.id)?.outcome?.startsWith('superseded:'),
      isActive: () => {
        const live = findWorker(worker.id);
        return live ? isActiveWorker(live) : false;
      },
      isReachable: () => {
        const live = findWorker(worker.id);
        return Boolean(live && !live.unreachable && state.snapshot.machines.some((machine) => machine.name === live.machine && machine.online));
      },
    }),
  };
}


function renderSetup() {
  renderOnboarding();
  const banner = $('#setup-banner');
  const machines = state.snapshot.machines;
  const panel = $('#local-onboarding');
  const hasModel = state.settings?.model?.apiKey;
  const eligible = machines.map(m => [m.id, m.name, m.online, m.revoked, m.draining, m.agents, m.readonlyAgents,
    m.repoPolicies, m.accountGroups.map(g => [g.agent, g.slots.map(s => s.slot)])]);
  redraw('local-panel', [getLocale(), state.selected, state.selectedRole, eligible, hasModel, state.snapshot.threads.length === 0], () => {
    panel.hidden = !!state.selectedRole;
    panel.replaceChildren(localPanel({
      machines, threadId: state.selected, request, settings: openDialog,
      expanded: hasModel === false && !state.selected && !state.snapshot.threads.length,
      opened: async thread => { await refresh(); go({ thread }); },
    }));
  });
  const needsMachine = hasModel && machines.every(machine => machine.revoked);
  redraw('setup', [getLocale(), needsMachine], () => {
    banner.hidden = !needsMachine;
    banner.classList.toggle('machine-hint', !!needsMachine);
    banner.replaceChildren(...(!needsMachine ? [] : [
      icon('laptop'), h('span', null, t('setupMachine')),
      h('button', { type: 'button', class: 'text-button', dataset: { action: 'machines', focus: 'setup' } }, t('setupMachineAction')),
    ]));
  });
}

// ---- the composer ---------------------------------------------------------------------------------------

function resizeInput() {
  const input = $('#message-input');
  input.rows = matchMedia('(max-width: 650px)').matches ? 1 : 2;
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 128)}px`;
}

function renderComposer() {
  renderComposerModels();
  const thread = state.selected ? threadById(state.selected) : null;
  const activeRole = !thread && state.selectedRole ? roleById(state.selectedRole) : null;
  const target = state.replyTo ? state.snapshot.attention.find((item) => item.id === state.replyTo) : null;
  if (state.replyTo && !target) state.replyTo = null; // the card was handled in the meantime
  const inputVal = $('#message-input')?.value ?? '';
  const mention = !thread && !activeRole ? parseAtMentionRole(inputVal, state.snapshot?.roles) : null;
  const sideMode = isSideAskInput(inputVal);
  const sideLocked = sideMode && state.sideAskingScopes.has(activeScopeId());
  const roleArchived = activeRole?.status === 'archived';
  const inputEl = $('#message-input');
  if (inputEl) inputEl.disabled = roleArchived;
  const sendBtn = $('#send-button');
  const mentionEmptyBody = mention !== null && mention.strippedText.length === 0;
  if (sendBtn) sendBtn.disabled = state.changingModel || roleArchived || sideLocked || mentionEmptyBody || !canSubmitComposerText(inputVal);
  $('#scope-label').textContent = activeRole
    ? t('roleScopedRoute', { slug: activeRole.slug })
    : thread
      ? t('scopedRoute', { title: thread.title })
      : mention
        ? t('roleMentionRoute', { slug: mention.role.slug })
        : t('autoRoute');
  $('#scope-chip').title = activeRole ? activeRole.name : thread ? thread.title : mention ? mention.role.name : t('routeHelp');
  $('#scope-chip').classList.toggle('scoped', Boolean(thread || activeRole || mention));
  $('#composer-form')?.classList.toggle('is-side-ask', sideMode);
  $('#message-input').placeholder = state.replyTo
    ? t('replyPlaceholder')
    : activeRole
      ? t('rolePlaceholder', { slug: activeRole.slug })
      : t(thread ? 'scopedPlaceholder' : 'inputPlaceholder');
  $('#composer-status').textContent = isOwnerHandoff(inputVal) ? t('toOttoHint') : sideMode
    ? t('sideAskHint')
    : mention
      ? t('roleMentionHint', { slug: mention.role.slug })
      : isScopeBusy()
        ? t('queueHelp')
        : activeRole
          ? t('roleDirectHint')
          : t(thread ? 'scopeHelp' : 'routeHelp');
  const chip = $('#reply-chip');
  chip.hidden = !state.replyTo;
  chip.replaceChildren(...(target
    ? [icon('help'), h('span', null, t('replyingTo', { title: cardHeading(target) })), h('button', { type: 'button', dataset: { action: 'clear-reply' }, 'aria-label': t('clearReply'), title: t('clearReply') }, icon('close'))]
    : []));
}

function providerChoiceName(provider) {
  const info = provider.info;
  return [info?.familyName ?? provider.name, info?.plan ? t(`providerPlan_${info.plan}`) : '', info?.region ? t(`providerRegion_${info.region}`) : ''].filter(Boolean).join(' · ');
}

function renderComposerModels() {
  const node = $('#composer-model-controls');
  const model = state.settings?.model;
  const scopeId = activeScopeId();
  const busy = state.changingModel || isScopeBusy(scopeId);
  redraw('composer-model', [getLocale(), scopeId, state.settings, busy], () => {
    if (!model?.apiKey) {
      // No usable key for the current selection. The control used to disappear, which reads as
      // "this has no settings"; it stays as the way into the same provider form instead.
      node.replaceChildren(h('button', { type: 'button', class: 'model-picker-trigger model-choice-chip', disabled: busy, dataset: { action: 'provider', provider: (state.settings?.providers ?? []).some((entry) => entry.id === model?.provider) ? model.provider : MODEL_CUSTOM } }, t('composerModelUnset')));
      return;
    }
    const verified = (provider, modelId) => (state.settings.verifiedModels ?? []).some((entry) => entry.provider === provider && entry.modelId === modelId);
    const entries = availableChatModels(state.settings).flatMap((provider) => provider.models.filter((entry) => verified(provider.id, entry.id)).map((entry) => ({
      ...entry, id: JSON.stringify([provider.id, entry.id]), modelId: entry.id, provider: provider.id, group: providerChoiceName(provider),
    })));
    for (const saved of state.settings.savedModels ?? []) {
      if (!verified(saved.provider, saved.modelId) || entries.some((entry) => entry.provider === saved.provider && entry.modelId === saved.modelId)) continue;
      entries.push({ id: JSON.stringify([saved.provider, saved.modelId]), modelId: saved.modelId, provider: saved.provider, name: saved.modelId, group: saved.provider, thinkingLevels: saved.provider === 'openai-compatible' ? compatibleThinkingLevels(saved.provider, saved.modelId) : saved.provider === model.provider && saved.modelId === model.modelId ? model.thinkingLevels : ['off'] });
    }
    if (!entries.some((entry) => entry.provider === model.provider && entry.modelId === model.modelId)) entries.unshift({ id: JSON.stringify([model.provider, model.modelId]), modelId: model.modelId, provider: model.provider, name: model.modelId, group: model.provider, thinkingLevels: model.thinkingLevels });
    const selected = entries.find((entry) => entry.provider === model.provider && entry.modelId === model.modelId);
    const levels = model.provider === 'openai-compatible' ? compatibleThinkingLevels(model.provider, model.modelId) : selected?.thinkingLevels ?? model.thinkingLevels;
    const ready = Boolean(levels?.includes(model.thinkingLevel));
    node.replaceChildren(...[
      modelPicker(entries, selected?.id ?? model.modelId, (id) => {
        const entry = entries.find((item) => item.id === id);
        if (entry) void changeComposerModel({ provider: entry.provider, modelId: entry.modelId, thinkingLevel: thinkingAfterModelChange(entry, model.thinkingLevel) });
      }, { name: 'chat-model', compact: true, disabled: busy || !ready, label: `${t('composerModel')}: ${selected?.name ?? model.modelId}`, minWidth: 320 }),
      ready ? modelPicker(levels.map((level) => ({ id: level, name: t(`thinking_${level}`) })), model.thinkingLevel, (level) => {
        void changeComposerModel({ provider: model.provider, modelId: model.modelId, thinkingLevel: level });
      }, { name: 'chat-thinking', compact: true, searchable: false, leadingIcon: 'memory', disabled: busy || levels.length < 2, label: `${t('thinkingTitle')}: ${t(`thinking_${model.thinkingLevel}`)}`, minWidth: 180 })
        : h('button', { type: 'button', class: 'model-picker-trigger model-choice-chip', disabled: busy, dataset: { action: 'retry-settings' } }, t('modelOptionsReload')),
      state.changingModel ? h('span', { class: 'model-saving', role: 'status' }, t('modelSaving')) : null].filter(Boolean));
  });
}

async function changeComposerModel(input) {
  if (state.changingModel || isScopeBusy()) return;
  state.changingModel = true;
  renderComposer();
  $('#send-button').disabled = true;
  try {
    const { status, data } = await request('/app/api/settings/model/selection', {
      ...input,
      threadId: state.selected ?? null,
    });
    if (status === 200 && data?.model) {
      const adjusted = thinkingAdjusted(input, data.model);
      state.settings = { ...state.settings, model: data.model };
      if (adjusted) toast(t('thinkingAdjusted', { level: t(`thinking_${data.model.thinkingLevel}`) }));
    } else if (status !== 401) {
      // The server's own code, when it gives one, turns "it did not switch" into something
      // actionable instead of a dead end.
      const code = typeof data?.error === 'string' && data.error ? ` (${data.error})` : '';
      toast(status === 409 ? t('modelChangeBusy') : `${t('modelChangeFailed')}${code}`);
    }
  } catch { toast(t('modelChangeFailed')); }
  finally {
    state.changingModel = false;
    renderComposer();
  }
}

// ---- the context panel ----------------------------------------------------------------------------------

function activityItem(entry) {
  const label = tOr(`kind_${entry.kind}`, entry.kind);
  const skillRow = Array.isArray(entry.skills) && entry.skills.length > 0
    ? h('div', { class: 'skill-pill-row' },
      entry.skills.map((sk) =>
        h('code', { class: 'skill-sha-pill' }, `${sk.slug}@${String(sk.sha256 ?? '').slice(0, 7)}`)))
    : null;
  const body = h('div', { class: 'activity-item', ...(entry.id != null ? { dataset: { timelineId: String(entry.id) } } : {}) }, h('time', null, ago(entry.at)), h('p', null, h('span', { class: 'timeline-kind' }, label), entry.text), skillRow);
  const thread = entry.threadId ? threadById(entry.threadId) : null;
  return thread ? h('a', { class: 'activity-link', href: urlFor(thread.id, null), dataset: { nav: thread.id } }, body) : body;
}

function takeoverControls(thread, reminder = false) {
  return takeoverPanel(thread, { request, refresh, uuid, toast, select,
    authenticated: () => Boolean(state.csrf && !state.fatal) }, reminder);
}

function attentionNode(item) {
  if (item.takeover) return takeoverControls(threadById(item.threadId), true);
  const inFeed = state.snapshot.messages.some((message) => message.id === item.id);
  const thread = item.threadId ? threadById(item.threadId) : null;
  const projAttr = {
    projectSlug: thread?.projectSlug ?? item.projectSlug ?? null,
    projectName: thread?.projectName ?? item.projectName ?? null,
  };
  return h('div', null,
    cardNode(item, item.id, true, item.skillOffer ?? null, projAttr, item.depReady ?? null, item.htmlDecision ?? null),
    inFeed ? h('button', { type: 'button', class: 'context-link', dataset: { jump: item.id } }, t('showInChat')) : null);
}

function bumpDiff() {
  state.diffRev += 1;
  if (state.snapshot) renderContext();
  if (state.review) renderPane();
}

function ensureDiffEntry(workerId) {
  let entry = state.workerDiffs.get(workerId);
  if (!entry) {
    entry = { draft: { items: [], busy: false }, open: false, status: 'idle', data: null, byFile: new Map(), selectedFile: null, filePatches: new Map(), error: null };
    state.workerDiffs.set(workerId, entry);
  }
  return entry;
}

async function loadWorkerFileDiff(workerId, filePath) {
  const entry = ensureDiffEntry(workerId);
  const filePatches = entry.filePatches;
  const existing = filePatches.get(filePath);
  if (existing?.status === 'loading' || existing?.status === 'ready') return;
  filePatches.set(filePath, { status: 'loading', patch: '', truncated: false, error: null });
  bumpDiff();
  try {
    const { status, data } = await request(`/app/api/workers/${encodeURIComponent(workerId)}/diff`, { filePath });
    if (status === 200 && data) {
      filePatches.set(filePath, { status: 'ready', data, patch: data.patch ?? '', truncated: Boolean(data.patchTruncated), error: null });
    } else {
      filePatches.set(filePath, { status: 'error', patch: '', truncated: false, error: data?.error ?? 'diff_failed' });
    }
  } catch {
    filePatches.set(filePath, { status: 'error', patch: '', truncated: false, error: 'diff_failed' });
  }
  bumpDiff();
}

async function loadWorkerDiff(workerId, force = false) {
  const worker = findWorker(workerId);
  if (!worker || worker.worktreeStatus === 'cleaned') return;
  const entry = ensureDiffEntry(workerId);
  if (entry.status === 'loading' || (!force && entry.status === 'ready')) return;
  entry.status = 'loading';
  entry.error = null;
  if (force) {
    entry.filePatches = new Map();
    entry.selectedFile = null;
  }
  bumpDiff();
  try {
    const { status, data } = await request(`/app/api/workers/${encodeURIComponent(workerId)}/diff`, {});
    if (status === 200 && data && Array.isArray(data.files)) {
      entry.status = 'ready';
      entry.data = data;
      entry.byFile = splitPatchByFile(data.patch);
      if (entry.selectedFile && !data.files.some((f) => f.path === entry.selectedFile)) entry.selectedFile = null;
      if (!entry.selectedFile && data.patchTruncated && data.files.length > 0 && !data.files[0].binary) {
        entry.selectedFile = data.files[0].path;
        void loadWorkerFileDiff(workerId, entry.selectedFile);
      }
    } else {
      entry.status = 'error';
      entry.error = data?.error ?? 'diff_failed';
    }
  } catch {
    entry.status = 'error';
    entry.error = 'diff_failed';
  }
  bumpDiff();
}

function toggleWorkerDiff(workerId) {
  const entry = ensureDiffEntry(workerId);
  entry.open = !entry.open;
  if (entry.open && entry.status === 'idle') void loadWorkerDiff(workerId);
  bumpDiff();
}

function selectWorkerDiffFile(workerId, filePath) {
  const entry = ensureDiffEntry(workerId);
  entry.selectedFile = filePath || null;
  if (state.review) state.review.limit = 1200;
  if (entry.selectedFile && entry.data) {
    const meta = entry.data.files.find((f) => f.path === entry.selectedFile);
    if (!meta?.binary && (entry.data.patchTruncated || !entry.byFile.has(entry.selectedFile) ||
        (state.review && entry.data.files.length > 1))) {
      void loadWorkerFileDiff(workerId, entry.selectedFile);
    }
  }
  bumpDiff();
}

function openReview(threadId, workerId, groupId) {
  const thread = threadById(threadId);
  if (!thread) return;
  const group = !workerId && thread.fanouts.parallelGroups.find(g =>
    groupId ? g.groupId === groupId : ['race', 'split'].includes(g.topology));
  const worker = !group && (workerId ? thread.workers.find(w => w.id === workerId) :
    [...thread.workers].reverse().find(canInspectWorkerDiff));
  if (!worker && !group) return toast(t('activityStale'));
  releaseDetailsOverlay({ restoreFocus: false });
  state.review = { thread: thread.id, worker: worker?.id, group: group?.groupId,
    split: state.review?.split ?? !matchMedia('(max-width: 650px)').matches, limit: 1200 };
  if (worker) void loadWorkerDiff(worker.id, true);
  renderPane();
}

let reviewEpoch = 0;
function cancelReviewCheck() { reviewEpoch++; }
window.addEventListener('offline', cancelReviewCheck);
window.addEventListener('pagehide', cancelReviewCheck);
document.addEventListener('visibilitychange', () => { if (document.hidden) cancelReviewCheck(); });

function addComment(draft, anchor, data) {
  if (draft.busy) return;
  const others = draft.items.filter(item => item !== draft.choosing);
  if (others.length >= 8 || new Set([anchor.path, ...others.map(i => i.anchor.path)]).size > 4)
    return toast(t('reviewLimit'));
  const item = { anchor: { ...anchor, comment: draft.choosing?.anchor.comment ?? '' },
    revision: data.revision, branch: data.branch, direct: data.reviewGuardV1 === true };
  if (draft.choosing) draft.items.splice(draft.items.indexOf(draft.choosing), 1, item);
  else draft.items.push(item);
  draft.choosing = null;
  draft.error = '';
  bumpDiff();
  $('#review-view').querySelectorAll('.review-comment textarea')[draft.items.indexOf(item)]?.focus();
}

async function submitComments(draft, route) {
  const review = state.review, epoch = reviewEpoch;
  if (!review || draft.busy || !draft.items.length || draft.choosing) return;
  const direct = route === 'direct';
  const available = () => state.review === review && epoch === reviewEpoch && !document.hidden &&
    navigator.onLine && state.connection === 'live' && !state.fatal &&
    reviewAllowed(threadById(review.thread), findWorker(review.worker), direct);
  if (!available()) return toast(t('reviewOffline'));
  if (draft.items.some(d => !d.anchor.comment.trim())) return toast(t('reviewMissing'));
  draft.busy = true;
  draft.error = '';
  bumpDiff();
  const workerId = encodeURIComponent(review.worker);
  let submitting = false;
  try {
    const live = new Map();
    await Promise.all([...new Set(draft.items.map(d => d.anchor.path))].map(async path => {
      const { status, data } = await request(`/app/api/workers/${workerId}/diff`, { filePath: path, contextLines: 3 });
      if (status === 200 && data) live.set(path, { data, lines: reviewLines(data, path, review.worker) });
    }));
    if (!available()) { draft.error = t('reviewOffline'); return; }
    const anchors = [], moved = [];
    for (const item of draft.items) {
      const current = live.get(item.anchor.path);
      const result = checkReviewAnchor(item.anchor, current?.lines ?? []);
      if (!current || result.status === 'stale' || item.revision !== current.data.revision ||
          item.branch !== current.data.branch || item.branch !== findWorker(review.worker).branch ||
          (direct && (!item.direct || current.data.reviewGuardV1 !== true))) {
        draft.error = t('reviewStale'); return;
      }
      if (result.status === 'moved') {
        moved.push(item.anchor.path + ' · ' + item.anchor.line + ' → ' + result.anchor.line +
          '\n' + result.anchor.hunkHeader + '\n' + result.anchor.quotedLines.join('\n'));
      }
      anchors.push(result.anchor);
    }
    if (moved.length && !window.confirm(t('reviewMoved') + '\n\n' + moved.join('\n\n'))) return;
    if (!available()) { draft.error = t('reviewOffline'); return; }
    const { revision, branch } = draft.items[0];
    const body = { route, threadId: review.thread, revision, branch, anchors };
    const signature = JSON.stringify(body);
    if (signature !== draft.signature) {
      draft.signature = signature;
      draft.requestId = uuid();
    }
    submitting = true;
    const { status, data } = await request(`/app/api/workers/${workerId}/review`, { ...body, requestId: draft.requestId });
    if (status !== 200 || !data?.ok) {
      const code = data?.error;
      draft.error = code === 'stale_diff' ? t('reviewStale') :
        !code || code === 'review_unconfirmed' ? t('reviewUnknown') : t('reviewConflict', { code });
      if (status === 409 && code !== 'review_unconfirmed') draft.signature = null;
      return;
    }
    draft.items = [];
    draft.signature = null;
    toast(t('reviewSent'));
    void refresh();
  } catch {
    draft.error = submitting ? t('reviewUnknown') : t('reviewOffline');
  } finally {
    draft.busy = false;
    bumpDiff();
  }
}

function renderReview(thread) {
  const review = state.review;
  redraw('review', [getLocale(), review, thread.workers, thread.fanouts, thread.frozen, thread.dependsOn,
    state.snapshot.attention, state.diffRev], () => {
    const body = worker => {
      const draft = ensureDiffEntry(worker.id).draft;
      return [diffBodyNode(worker, true), commentPanel(thread, worker, draft, bumpDiff, route => submitComments(draft, route))];
    };
    $('#review-view').replaceChildren(reviewNode(thread, review, state.snapshot.attention, body,
      split => { review.split = split; renderPane(); },
      () => { state.review = null; drawn.delete('review'); renderPane(); }));
  });
}

function workerStopToastText(outcome, threadId) {
  let msg;
  if (outcome === 'withdrawn') msg = t('workerStopWithdrawn');
  else if (outcome === 'interrupt_queued_offline') msg = t('workerStopQueuedOffline');
  else if (outcome === 'already_stopped') msg = t('workerStopAlready');
  else if (outcome === 'unreachable') msg = t('workerStopUnreachable');
  else msg = t('workerStopSent');
  const thread = threadId ? threadById(threadId) : null;
  const pendingCount = (thread?.plans?.followups?.length ?? 0) + (thread?.plans?.prWatches?.length ?? 0);
  if (pendingCount > 0 && (outcome === 'withdrawn' || outcome === 'interrupt_sent' || outcome === 'interrupt_queued_offline')) {
    msg = `${msg} ${t('workerStopPlansHint')}`;
  }
  return msg;
}

function actionErrorToast(status, data) {
  if (status === 404 && data?.error === 'not_found') return t('backendReloadRequired');
  const code = typeof data?.error === 'string' && data.error ? ` (${data.error})` : status ? ` (${status})` : '';
  return `${t('actionFailed')}${code}`;
}

async function stopWorkerInline(workerId, threadId) {
  if (!workerId || state.stoppingWorkers.has(workerId)) return;
  state.stoppingWorkers.add(workerId);
  renderContext();
  try {
    const { status, data } = await request(`/app/api/workers/${encodeURIComponent(workerId)}/stop`, { id: uuid() });
    if (status === 200 && data?.ok) {
      toast(workerStopToastText(data.outcome, threadId ?? data.threadId));
      await refresh();
      return;
    }
    if (status !== 401) toast(actionErrorToast(status, data));
  } catch {
    toast(t('actionFailed'));
  } finally {
    state.stoppingWorkers.delete(workerId);
    if (state.snapshot) renderContext();
  }
}

async function stopThreadWorkers(threadId) {
  const key = `workers:${threadId}`;
  if (!threadId || state.stoppingThreadPlans.has(key)) return;
  state.stoppingThreadPlans.add(key);
  renderContext();
  try {
    const { status, data } = await request(`/app/api/threads/${encodeURIComponent(threadId)}/stop`, {
      id: uuid(),
      stopWorkers: true,
    });
    if (status === 200 && data?.ok) {
      const count = Array.isArray(data.workers) ? data.workers.length : 0;
      if (count === 1) toast(workerStopToastText(data.workers[0].outcome, threadId));
      else toast(t('threadWorkersStoppedToast', { count }));
      await refresh();
      return;
    }
    if (status !== 401) toast(actionErrorToast(status, data));
  } catch {
    toast(t('actionFailed'));
  } finally {
    state.stoppingThreadPlans.delete(key);
    if (state.snapshot) renderContext();
  }
}

async function cancelThreadOrchestration(threadId) {
  const key = `orch:${threadId}`;
  if (!threadId || state.stoppingThreadPlans.has(key)) return;
  state.stoppingThreadPlans.add(key);
  renderContext();
  try {
    const { status, data } = await request(`/app/api/threads/${encodeURIComponent(threadId)}/stop`, {
      id: uuid(),
      cancelOrchestration: true,
    });
    if (status === 200 && data?.ok) {
      toast(t('threadOrchestrationCancelledToast'));
      await refresh();
      return;
    }
    if (status !== 401) toast(actionErrorToast(status, data));
  } catch {
    toast(t('actionFailed'));
  } finally {
    state.stoppingThreadPlans.delete(key);
    if (state.snapshot) renderContext();
  }
}

async function cancelThreadPlans(threadId) {
  const key = `plans:${threadId}`;
  if (!threadId || state.stoppingThreadPlans.has(key)) return;
  state.stoppingThreadPlans.add(key);
  renderContext();
  try {
    const { status, data } = await request(`/app/api/threads/${encodeURIComponent(threadId)}/stop`, {
      id: uuid(),
      cancelFollowups: true,
      cancelPrWatches: true,
      expireProposals: true,
    });
    if (status === 200 && data?.ok) {
      toast(t('threadPlansCancelledToast'));
      await refresh();
      return;
    }
    if (status !== 401) toast(actionErrorToast(status, data));
  } catch {
    toast(t('actionFailed'));
  } finally {
    state.stoppingThreadPlans.delete(key);
    if (state.snapshot) renderContext();
  }
}

async function mutateThreadPlanItem(payload, busyKey) {
  if (state.stoppingThreadPlans.has(busyKey)) return;
  state.stoppingThreadPlans.add(busyKey);
  renderContext();
  try {
    const { status } = await request('/app/api/schedules', { id: uuid(), ...payload });
    if (status === 200) {
      await refresh();
      return;
    }
    if (status !== 401) toast(t('actionFailed'));
  } catch {
    toast(t('actionFailed'));
  } finally {
    state.stoppingThreadPlans.delete(busyKey);
    if (state.snapshot) renderContext();
  }
}

function threadPlansSection(thread) {
  const plans = thread.plans;
  if (!plans) return null;
  const followups = plans.followups ?? [];
  const prWatches = plans.prWatches ?? [];
  const routines = plans.routines ?? [];
  const total = followups.length + prWatches.length + routines.length;
  if (total === 0) return null;
  const oneOffCount = followups.length + prWatches.length;
  const sweeping = state.stoppingThreadPlans.has(`plans:${thread.id}`);
  return h('section', { class: 'context-section' },
    h('h3', { class: 'section-title' }, t('threadPlansHeading'), h('span', null, String(total))),
    oneOffCount > 0 ? h('div', { class: 'thread-plan-sweep' },
      h('button', {
        type: 'button',
        class: 'button quiet',
        disabled: sweeping ? true : null,
        dataset: { action: 'cancel-thread-plans', thread: thread.id, focus: `cancel-plans:${thread.id}` },
      }, icon('close'), sweeping ? t('threadCancellingPlans') : t('threadCancelPlansBtn'))) : null,
    followups.map((f) => {
      const busy = state.stoppingThreadPlans.has(`f:${f.id}`);
      return h('div', { class: 'thread-plan-card' },
        h('div', { class: 'thread-plan-top' },
          h('span', null, icon('clock'), ' ', t('threadPlanFollowupLabel', { when: formatClock(f.dueAt) })),
          h('button', {
            type: 'button',
            class: 'button quiet',
            disabled: busy ? true : null,
            dataset: { action: 'cancel-thread-followup', followup: f.id, focus: `cancel-f:${f.id}` },
          }, t('threadPlanCancelOne'))),
        h('p', { class: 'thread-plan-body' }, f.reason));
    }),
    prWatches.map((w) => {
      const busy = state.stoppingThreadPlans.has(`w:${w.id}`);
      const actionable = Boolean(w.hasActionableFeedback || w.hasFailureDetail);
      const headline = w.attentionHeadline || w.failureHeadline || t('prDiagFallbackHeadline');
      const viewLabel =
        w.hasFailureDetail && w.mergeState !== 'conflicted' && w.reviewDecision !== 'changes_requested'
          ? t('prDiagViewLogsBtn')
          : t('prDiagViewTriageBtn');
      return h('div', { class: 'thread-plan-card' },
        h('div', { class: 'thread-plan-top' },
          h('span', null, icon('branch'), ' ', t('threadPlanWatchLabel', { when: formatClock(w.nextCheckAt) })),
          h('button', {
            type: 'button',
            class: 'button quiet',
            disabled: busy ? true : null,
            dataset: { action: 'cancel-thread-watch', watch: w.id, focus: `cancel-w:${w.id}` },
          }, t('threadPlanCancelOne'))),
        (w.watchGoal === 'merged' || w.mergeState === 'conflicted' || (w.reviewDecision && w.reviewDecision !== 'none'))
          ? h('div', { class: 'cp-badges thread-plan-badges' },
            w.watchGoal === 'merged' ? h('span', { class: 'cp-badge' }, t('prWatchGoalMerged')) : null,
            w.mergeState === 'conflicted' ? h('span', { class: 'cp-badge warn' }, t('prMergeConflictedBadge')) : null,
            w.reviewDecision === 'changes_requested' ? h('span', { class: 'cp-badge warn' }, t('prRev_changes_requested')) : null,
            w.reviewDecision === 'commented' ? h('span', { class: 'cp-badge' }, t('prRev_commented')) : null,
            w.reviewDecision === 'approved' ? h('span', { class: 'cp-badge accent' }, t('prRev_approved')) : null)
          : null,
        h('p', { class: 'thread-plan-body' }, safeUrl(w.url) ? h('a', { href: safeUrl(w.url), target: '_blank', rel: 'noopener noreferrer' }, w.url) : w.url),
        actionable
          ? [
            h('div', { class: 'thread-plan-failure' }, icon('alert'), h('span', null, headline)),
            h('div', { class: 'thread-plan-actions' },
              h('button', {
                type: 'button',
                class: 'button quiet',
                dataset: { action: 'open-pr-diagnosis', watch: w.id, thread: thread.id, head: w.head ?? '', url: w.url, focus: `diag-w:${w.id}` },
              }, viewLabel),
              h('button', {
                type: 'button',
                class: 'button quiet',
                dataset: { action: 'prefill-pr-fix', watch: w.id, thread: thread.id, head: w.head ?? '', url: w.url, focus: `fix-w:${w.id}` },
              }, t('prDiagPrefillBtn'))),
          ]
          : null);
    }),
    routines.map((r) => {
      const busy = state.stoppingThreadPlans.has(`r:${r.id}`);
      const sched = r.scheduleKind === 'cron' ? (r.cron ?? '') : (r.onceAt ? formatClock(r.onceAt) : '');
      return h('div', { class: 'thread-plan-card' },
        h('div', { class: 'thread-plan-top' },
          h('span', null, icon('repeat'), ' ', t('threadPlanRoutineLabel', { schedule: sched })),
          h('button', {
            type: 'button',
            class: 'button quiet',
            disabled: busy ? true : null,
            dataset: { action: 'pause-thread-routine', routine: r.id, focus: `pause-r:${r.id}` },
          }, t('threadPlanPauseOne'))),
        h('p', { class: 'thread-plan-body' }, r.instruction));
    }));
}

async function toggleThreadArtifact(artifactId, kind = '') {
  if (!artifactId) return;
  const isHtml = isHtmlArtifactKind(kind);
  const cur = state.artifacts.get(artifactId);
  if (cur?.open) {
    cur.open = false;
    state.diffRev += 1;
    renderContext();
    return;
  }
  if (isHtml) {
    state.artifacts.set(artifactId, { open: true, loading: false, content: cur?.content ?? null, error: false, isHtml: true });
    state.diffRev += 1;
    renderContext();
    await artifactFrames.ensureArtifactFrameUrl(artifactId);
    return;
  }
  if (cur?.content) {
    cur.open = true;
    state.diffRev += 1;
    renderContext();
    return;
  }
  state.artifacts.set(artifactId, { open: true, loading: true, content: null, error: false });
  state.diffRev += 1;
  renderContext();
  try {
    const { status, data } = await request(`/app/api/artifacts?artifactId=${encodeURIComponent(artifactId)}`);
    if (status === 200 && typeof data?.artifact?.content === 'string') {
      state.artifacts.set(artifactId, { open: true, loading: false, content: data.artifact.content, error: false });
    } else {
      state.artifacts.set(artifactId, { open: true, loading: false, content: null, error: true });
    }
  } catch {
    state.artifacts.set(artifactId, { open: true, loading: false, content: null, error: true });
  }
  state.diffRev += 1;
  renderContext();
}

async function copyThreadArtifact(artifactId) {
  if (!artifactId) return;
  let content = state.artifacts.get(artifactId)?.content ?? null;
  if (content === null) {
    try {
      const { status, data } = await request(`/app/api/artifacts?artifactId=${encodeURIComponent(artifactId)}`);
      if (status === 200 && typeof data?.artifact?.content === 'string') {
        content = data.artifact.content;
        const prev = state.artifacts.get(artifactId);
        state.artifacts.set(artifactId, { open: Boolean(prev?.open), loading: false, content, error: false });
      }
    } catch {
      content = null;
    }
  }
  if (content === null) {
    toast(t('ckCopyFailed'));
    return;
  }
  try {
    await navigator.clipboard.writeText(content);
    toast(t('ckCopied'));
  } catch {
    toast(t('ckCopyFailed'));
  }
}

function threadArtifactsSection(thread) {
  const list = thread.artifacts ?? [];
  if (!list.length) return null;
  return h('section', { class: 'context-section' },
    h('h3', { class: 'section-title' }, t('threadArtifactsHeading'), h('span', null, String(list.length))),
    list.map((art) => {
      const entry = state.artifacts.get(art.id);
      const isOpen = Boolean(entry?.open);
      const isHtml = isHtmlArtifactKind(art.kind);
      const kindKey = ARTIFACT_KIND_KEYS[art.kind];
      const kb = Math.max(0.1, art.byteLength / 1024).toFixed(1);
      const meta = art.metadata && typeof art.metadata === 'object' ? art.metadata : null;
      const metaPills = [];
      if (isHtml && meta) {
        if (Array.isArray(meta.relKeys) && meta.relKeys.length > 0) {
          metaPills.push(h('span', { class: 'badge ok' }, t('artifactShotsCount', { count: meta.relKeys.length })));
        }
        if (Array.isArray(meta.omitted) && meta.omitted.length > 0) {
          const omitTip = meta.omitted.map((o) => `${o.path ?? ''} (${o.reason ?? ''})`).join('\n');
          metaPills.push(h('span', { class: 'badge warn', title: omitTip }, t('artifactOmittedCount', { count: meta.omitted.length })));
        }
        if (Array.isArray(meta.missing) && meta.missing.length > 0) {
          const missTip = meta.missing.join('\n');
          metaPills.push(h('span', { class: 'badge warn', title: missTip }, t('artifactMissingCount', { count: meta.missing.length })));
        }
      }
      return h('div', { class: 'thread-plan-card' },
        h('div', { class: 'thread-plan-top' },
          h('span', null, icon(art.kind === 'patch' ? 'diff' : 'layers'), ' ', kindKey ? t(kindKey) : art.kind, ` · ${kb} KB`),
          h('div', { class: 'thread-plan-actions' },
            h('button', {
              type: 'button',
              class: 'button quiet',
              'aria-expanded': String(isOpen),
              dataset: { action: 'toggle-artifact', artifact: art.id, artifactKind: art.kind, focus: `art-view:${art.id}` },
            }, t(isHtml ? (isOpen ? 'artifactHidePreviewBtn' : 'artifactPreviewBtn') : (isOpen ? 'artifactHideBtn' : 'artifactViewBtn'))),
            !isHtml
              ? h('button', {
                  type: 'button',
                  class: 'button quiet',
                  dataset: { action: 'copy-artifact', artifact: art.id, focus: `art-copy:${art.id}` },
                }, t('cpSkillCopy'))
              : null,
            isShareableArtifactKind(art.kind)
              ? h('button', {
                  type: 'button',
                  class: 'button quiet',
                  dataset: { action: 'open-artifact-share', artifact: art.id, focus: `art-share:${art.id}` },
                }, t('artifactShareBtn'))
              : null)),
        h('p', { class: 'thread-plan-body' }, art.summary),
        metaPills.length ? h('div', { class: 'artifact-meta-pills' }, metaPills) : null,
        isOpen
          ? isHtml
            ? artifactFrames.renderSandboxedFrameBox({ h, icon, artifactId: art.id, title: art.summary || art.id })
            : entry?.loading
              ? h('p', { class: 'muted-copy' }, t('cpLoading'))
              : entry?.error
                ? h('p', { class: 'muted-copy' }, t('cpLoadFailed'))
                : h('pre', { class: 'diff-patch' }, entry?.content ?? '')
          : null);
    }));
}

async function archiveThread(threadId, archived, cleanupPolicy = 'auto') {
  if (!threadId || state.archivingThreads.has(threadId)) return;
  state.archivingThreads.add(threadId);
  renderContext();
  if (state.dialog?.type === 'archive-confirm') bumpDialog();
  try {
    const body = archived ? { id: uuid(), archived: true, cleanupPolicy } : { id: uuid(), archived: false };
    const { status, data } = await request(`/app/api/threads/${encodeURIComponent(threadId)}/archive`, body);
    if (status === 200 && data) {
      if (state.dialog?.type === 'archive-confirm') closeDialog();
      if (!archived) toast(t('threadUnarchivedDone'));
      else if (data.queuedWorkers?.length) toast(t('threadArchivedQueued'));
      else if (data.cleanedWorkers?.length) toast(t('threadArchivedCleaned'));
      else toast(t('threadArchivedDone'));
      await refresh();
      return;
    }
    if (status === 409 && data?.error === 'thread_active') {
      toast(t('archiveActiveHint'));
      await refresh();
      return;
    }
    if (status === 409 && data?.error === 'worktree_unmerged') {
      state.dialog = { type: 'archive-confirm', rev: 0, threadId, unmergedWorkers: Array.isArray(data.unmergedWorkers) ? data.unmergedWorkers : [] };
      drawn.delete('dialog');
      renderDialog();
      return;
    }
    if (status !== 401) toast(t('actionFailed'));
  } catch {
    toast(t('actionFailed'));
  } finally {
    state.archivingThreads.delete(threadId);
    if (state.snapshot) renderContext();
    if (state.dialog?.type === 'archive-confirm') bumpDialog();
  }
}

function diffPatchNode(patch, truncated, maxLines, wide, comments = null) {
  const review = wide && state.review;
  return patchNodes(patch, truncated, maxLines, review?.split,
    review ? () => { review.limit += 1200; renderPane(); } : null, comments);
}

function diffBodyNode(worker, inDialog = false) {
  if (worker.worktreeStatus === 'cleaned') {
    const files = worker.git?.changedFiles ?? [];
    return h('div', { class: 'worker-diff-drawer' },
      h('p', { class: 'diff-note' }, t('diffWorktreeCleanedHint')),
      files.length ? h('div', { class: 'diff-file-list' }, files.map((path) => h('div', { class: 'diff-file-btn' }, h('span', { class: 'diff-file-path', title: path }, path)))) : null);
  }
  const entry = ensureDiffEntry(worker.id);
  if (entry.status === 'loading' || entry.status === 'idle') return h('div', { class: 'worker-diff-drawer' }, h('p', { class: 'diff-note', role: 'status' }, t('diffLoading')));
  if (entry.status === 'error' || !entry.data) {
    return h('div', { class: 'worker-diff-drawer' },
      h('p', { class: 'diff-error', role: 'alert' }, t(diffErrorKey(entry.error))),
      h('div', { class: 'diff-toolbar-actions' }, h('button', { type: 'button', class: 'button quiet', dataset: { action: 'refresh-diff', worker: worker.id, focus: `refresh-diff:${worker.id}` } }, t('refreshDiff'))));
  }
  const data = entry.data;
  const maxLines = inDialog ? state.review.limit : 1000;
  const comments = source => inDialog ? {
    workerId: worker.id, path: entry.selectedFile ?? (data.files.length === 1 ? data.files[0].path : null),
    data: source, add: a => addComment(entry.draft, a, source),
  } : null;
  let patchView = null;
  if (!data.files.length && !data.patch) patchView = h('p', { class: 'diff-note' }, t('diffEmpty', { base: data.base }));
  else if (!entry.selectedFile) {
    patchView = data.patchTruncated && !data.patch ? h('p', { class: 'diff-note' }, t('diffSelectFileHint')) : diffPatchNode(data.patch, data.patchTruncated, maxLines, inDialog, comments(data));
  } else {
    const meta = data.files.find((f) => f.path === entry.selectedFile);
    const cached = !data.patchTruncated && (!inDialog || data.files.length === 1) ? entry.byFile.get(entry.selectedFile) : null;
    const single = entry.filePatches.get(entry.selectedFile);
    if (meta?.binary) patchView = h('p', { class: 'diff-note' }, t('diffBinaryFile'));
    else if (cached) patchView = diffPatchNode(cached, false, maxLines, inDialog, comments(data));
    else if (!single || single.status === 'loading') patchView = h('p', { class: 'diff-note', role: 'status' }, t('diffFileLoading'));
    else if (single.status === 'error') patchView = h('p', { class: 'diff-error', role: 'alert' }, t(diffErrorKey(single.error)));
    else patchView = single.patch ? diffPatchNode(single.patch, single.truncated, maxLines, inDialog, comments(single.data)) : h('p', { class: 'diff-note' }, t('diffNoFilePatch'));
  }
  return h('div', { class: 'worker-diff-drawer' },
    h('div', { class: 'diff-toolbar' },
      h('span', null, t('diffBaseBranch', { base: data.base, branch: data.branch })),
      h('div', { class: 'diff-toolbar-actions' },
        h('button', { type: 'button', class: 'button quiet', dataset: { action: 'refresh-diff', worker: worker.id, focus: `refresh-diff:${worker.id}` } }, t('refreshDiff')),
        !inDialog ? h('button', { type: 'button', class: 'button quiet', dataset: { action: 'open-diff-dialog', worker: worker.id, focus: `expand-diff:${worker.id}` } }, t('expandDiff')) : null)),
    data.commits.length ? h('ul', { class: 'diff-commits' }, data.commits.slice(0, 5).map((c) => h('li', null, h('code', null, c.sha), c.subject))) : null,
    data.files.length ? h('div', { class: 'diff-file-list', role: 'listbox' },
      !data.patchTruncated && data.files.length > 1 ? h('button', {
        type: 'button', class: 'diff-file-btn', role: 'option', 'aria-selected': String(!entry.selectedFile),
        dataset: { action: 'select-diff-file', worker: worker.id, path: '', focus: `diff-file:${worker.id}:all` },
      }, h('span', { class: 'diff-file-path' }, t('diffAllFiles', { count: data.files.length }))) : null,
      data.files.map((file) => h('button', {
        type: 'button', class: 'diff-file-btn', role: 'option', 'aria-selected': String(entry.selectedFile === file.path),
        dataset: { action: 'select-diff-file', worker: worker.id, path: file.path, focus: `diff-file:${worker.id}:${file.path}` },
      },
      h('span', { class: `diff-file-status status-${file.status}` }, file.status),
      file.status === 'U' ? h('span', null, t('reviewUntracked')) : null,
      file.binary ? h('span', null, t('diffBinaryFile')) : null,
      h('span', { class: 'diff-file-path', title: file.oldPath ? `${file.oldPath} → ${file.path}` : file.path }, file.oldPath ? `${file.oldPath} → ${file.path}` : file.path),
      file.binary ? null : h('span', null, h('span', { class: 'git-stat-add' }, `+${file.insertions}`), ' ', h('span', { class: 'git-stat-del' }, `−${file.deletions}`))))) : null,
    data.filesTruncated ? h('p', { class: 'diff-note' }, t('diffFilesTruncated')) : null,
    patchView);
}

function archiveConfirmSection() {
  const { threadId, unmergedWorkers = [] } = state.dialog;
  const busy = state.archivingThreads.has(threadId);
  return h('div', { class: 'archive-confirm' },
    h('p', { class: 'dialog-copy' }, t('archiveConfirmBody')),
    h('ul', { class: 'archive-worker-list' }, unmergedWorkers.map((item) => {
      const meta = [];
      if (item.ahead > 0) meta.push(t('gitAhead', { count: item.ahead }));
      if (item.dirty > 0) meta.push(t('gitDirty', { count: item.dirty }));
      if (item.cleanupBlocked) meta.push(t('archiveWorkerBlocked'));
      return h('li', { class: 'archive-worker-item' }, h('code', null, item.branch || item.workerId), meta.length ? h('span', { class: 'muted-copy' }, meta.join(' · ')) : null);
    })),
    h('div', { class: 'dialog-actions' },
      h('button', { type: 'button', class: 'button primary', disabled: busy, dataset: { action: 'archive-confirm-keep', thread: threadId, focus: 'archive-keep' } }, t('archiveKeepAction')),
      h('button', { type: 'button', class: 'button danger', disabled: busy, dataset: { action: 'archive-confirm-force', thread: threadId, focus: 'archive-force' } }, t('archiveForceAction')),
      h('button', { type: 'button', class: 'button', disabled: busy, dataset: { action: 'close-dialog', focus: 'archive-cancel' } }, t('actionCancel'))));
}

function workerContextNode(thread, worker, hasCheckpoint) {
  const ctx = classifyWorkerContext(worker);
  if (!ctx.hasTelemetry) return null;

  const headline = ctx.percent !== null && ctx.tokens !== null && ctx.window !== null
    ? t('ctxMeterWindow', { percent: ctx.percent, used: formatCompactTokens(ctx.tokens), max: formatCompactTokens(ctx.window) })
    : ctx.percent !== null
      ? t('ctxMeterPercentOnly', { percent: ctx.percent })
      : ctx.tokens !== null
        ? t('ctxMeterTokensOnly', { used: formatCompactTokens(ctx.tokens) })
        : null;

  const chips = [];
  if (ctx.compacting) chips.push(h('span', { class: 'ctx-chip compacting' }, t('ctxCompactingNow')));
  if (ctx.compactionCount > 0) chips.push(h('span', { class: 'ctx-chip' }, t('ctxCompactedCount', { count: ctx.compactionCount })));
  if (ctx.slowToolMs !== null) chips.push(h('span', { class: 'ctx-chip' }, t('ctxSlowTool', { seconds: (ctx.slowToolMs / 1000).toFixed(1) })));

  return h('div', { class: `worker-context-box level-${ctx.level}` },
    headline || chips.length
      ? h('div', { class: 'worker-context-head' },
        headline ? h('span', { class: 'worker-context-label' }, headline) : null,
        chips.length ? h('div', { class: 'worker-context-chips' }, chips) : null)
      : null,
    ctx.percent !== null
      ? h('progress', { class: `worker-context-meter level-${ctx.level}`, value: ctx.percent, max: 100 })
      : null,
    ctx.level === 'warn'
      ? h('p', { class: 'worker-context-note warn' }, t('ctxWarnNotice'))
      : ctx.level === 'high'
        ? h('div', { class: 'worker-context-alert' },
          h('span', null, icon('alert'), t('ctxHighNotice', { percent: ctx.percent })),
          hasCheckpoint
            ? h('button', {
              type: 'button',
              class: 'cp-mini-btn',
              dataset: { action: 'open-checkpoint', worker: worker.id, thread: thread.id },
            }, t('checkpointOpen'))
            : null)
        : null);
}

function workerNode(thread, worker) {
  const active = isActiveWorker(worker);
  const progress = worker.progress ? [worker.progress.phase, worker.progress.tool, worker.progress.target].filter(Boolean).join(' ') : '';
  const facts = [];
  if (worker.git) {
    const parts = [];
    if (worker.git.ahead > 0) parts.push(t('gitAhead', { count: worker.git.ahead }));
    parts.push(t(worker.git.pushed ? 'gitPushed' : 'gitLocal'));
    if (worker.git.dirty > 0) parts.push(t('gitDirty', { count: worker.git.dirty }));
    if (worker.git.filesChanged > 0 || worker.git.insertions > 0 || worker.git.deletions > 0) {
      parts.push(t('gitDiffSummary', { files: worker.git.filesChanged ?? 0, ins: worker.git.insertions ?? 0, del: worker.git.deletions ?? 0 }));
    }
    facts.push(parts.join(' · '));
  }
  const outcome = worker.outcome ? tOr(`outcome_${worker.outcome}`, worker.outcome) : '';
  const pr = worker.pr;
  const worktreeKey = WORKTREE_STATUS_KEYS[worker.worktreeStatus];
  const canDiff = canInspectWorkerDiff(worker);
  const diffOpen = Boolean(state.workerDiffs.get(worker.id)?.open);
  const hasSession = worker.sessionId !== null || active;
  const hasCheckpoint = Boolean(worker.sessionId || worker.outcome || worker.progress);
  const needsReconcile = Boolean(worker.unreachable || worker.lastEventGap);
  return h('div', { class: 'worker-card', dataset: { workerCard: worker.id } },
    h('div', { class: 'worker-title' },
      h('span', null, h('span', { class: 'agent-icon' }, worker.agent === 'pi' ? 'π' : worker.agent.startsWith('claude') ? '✳' : worker.agent === 'codex' ? '⌘' : worker.agent.slice(0, 1).toUpperCase()), formatWorkerAgentSlotLabel(agentName(worker.agent), worker.account)),
      h('span', { class: 'worker-state' }, h('span', { class: `status-dot ${active ? 'green' : 'gray'}` }), tOr(`worker${cap(worker.state)}`, worker.state))),
    h('div', { class: 'worker-meta' }, [worker.machine, worker.unreachable ? t('unreachable') : null].filter(Boolean).join(' · ')),
    worker.lastEventGap
      ? h('p', { class: 'dialog-error worker-gap-notice', role: 'status' }, t('workerEventGapNotice', { from: worker.lastEventGap.from, to: worker.lastEventGap.to }))
      : null,
    h('div', { class: 'worker-facts' }, t('agentModelRequested', { model: worker.requestedModel ?? t('agentModelFollow') })),
    h('div', { class: 'worker-facts' }, t('agentModelObserved', { model: worker.lastObservedModel?.id ?? t('agentModelUnknown') }),
      worker.lastObservedModel ? h('small', { title: new Date(worker.lastObservedModel.observedAt).toISOString() }, ` · ${worker.lastObservedModel.source} · ${ago(worker.lastObservedModel.observedAt)}`) : null),
    worker.launchObservedModel && worker.launchObservedModel.id !== worker.lastObservedModel?.id ? h('div', { class: 'worker-facts' }, t('agentModelLaunch', { model: worker.launchObservedModel.id })) : null,
    (worker.account || worker.branch || worktreeKey || worker.profileId || GATE_STATUS_KEYS[worker.gateStatus] || worker.repairRound > 0) ? h('div', { class: 'thread-badge-row' },
      worker.account ? h('code', { class: 'worker-account-badge' }, `@${worker.account}`) : null,
      worker.profileId ? h('code', null, worker.profileId) : null,
      worker.branch ? h('code', null, worker.branch) : null,
      GATE_STATUS_KEYS[worker.gateStatus] ? h('span', { class: `worktree-badge ${worker.gateStatus === 'passed' ? 'active' : 'cleanup_blocked'}` }, t(GATE_STATUS_KEYS[worker.gateStatus])) : null,
      worker.repairRound > 0 ? h('span', { class: 'worktree-badge' }, t('workerRepairRoundBadge', { round: worker.repairRound })) : null,
      worktreeKey ? h('span', { class: `worktree-badge ${worker.worktreeStatus}` }, t(worktreeKey)) : null) : null,
    workerContextNode(thread, worker, hasCheckpoint),
    progress ? h('div', { class: 'worker-facts' }, t('progress', { what: progress })) : null,
    Array.isArray(worker.lineageEngines) && worker.lineageEngines.length > 1
      ? h('div', { class: 'worker-facts' }, t('handoffLineageLabel', { engines: worker.lineageEngines.join(' → ') }))
      : null,
    worker.holdReason === 'machine_draining'
      ? h('p', { class: 'worker-facts worker-drain-note' }, t('workerHeldForDrain'))
      : null,
    accountSlots.renderCooldownHold(worker),
    accountSlots.renderWorkerHandoff(worker),
    outcome ? h('div', { class: 'worker-facts' }, outcome) : null,
    facts.length ? h('div', { class: 'worker-facts' }, facts.join(' · ')) : null,
    pr?.url ? h('p', { class: 'worker-pr' }, `${t('prCreated')}: `, safeUrl(pr.url) ? h('a', { href: safeUrl(pr.url), target: '_blank', rel: 'noopener noreferrer' }, pr.url) : pr.url)
      : pr?.failure ? h('p', { class: 'worker-pr failed' }, `${t('prFailed')}: ${pr.failure}`)
        : pr?.decision === 'approved' ? h('p', { class: 'worker-pr' }, t('prPending'))
          : pr?.decision === 'declined' ? h('p', { class: 'worker-pr' }, t('prDeclined')) : null,
    active || hasSession || canDiff || hasCheckpoint || needsReconcile ? h('div', { class: 'worker-actions' },
      active ? h('button', {
        type: 'button',
        class: 'stop-worker-btn',
        disabled: state.stoppingWorkers.has(worker.id) ? true : null,
        dataset: { action: 'stop-worker', worker: worker.id, thread: thread.id, focus: `stop-worker:${worker.id}` },
      }, icon('stop'), state.stoppingWorkers.has(worker.id) ? t('stoppingWorkerBtn') : t('stopWorkerBtn')) : null,
      needsReconcile ? h('button', {
        type: 'button',
        dataset: { action: 'reconcile-worker', worker: worker.id, focus: `reconcile-worker:${worker.id}` },
      }, icon('repeat'), t('workerReconcileBtn')) : null,
      hasSession ? h('a', { href: urlFor(thread.id, worker.id), dataset: { nav: thread.id, worker: worker.id, focus: `session:${worker.id}` } }, t('rawHistory'), icon('chevron-right')) : null,
      canDiff ? h('button', { type: 'button', 'aria-expanded': String(diffOpen), dataset: { action: 'toggle-diff', worker: worker.id, focus: `diff:${worker.id}` } }, icon('diff'), t(diffOpen ? 'hideChanges' : 'viewChanges')) : null,
      hasCheckpoint ? h('button', { type: 'button', dataset: { action: 'open-checkpoint', worker: worker.id, thread: thread.id, focus: `checkpoint:${worker.id}` } }, icon('sparkle'), t('checkpointOpen')) : null) : null,
    diffOpen ? diffBodyNode(worker, false) : null);
}

function renderContext() {
  const snapshot = state.snapshot;
  const panel = $('#context-panel');
  const thread = state.selected ? threadById(state.selected) : null;
  const activeRole = !thread && state.selectedRole ? roleById(state.selectedRole) : null;
  const activeProject = activeProjectLens();
  const ctxFrameSigs = [
    ...(thread?.artifacts ?? [])
      .filter((a) => isHtmlArtifactKind(a.kind) && state.artifacts.get(a.id)?.open)
      .map((a) => [a.id, state.artifactFrameRevs.get(a.id) ?? 0]),
    ...[...state.openCardFrames].map((cid) => {
      const msg = snapshot.messages.find((m) => m.id === cid) ?? snapshot.attention.find((a) => a.id === cid);
      const aid = msg?.htmlDecision?.artifactId ?? '';
      return [cid, aid, state.artifactFrameRevs.get(aid) ?? 0];
    }),
  ];
  const signature = [getLocale(), state.selected, state.selectedRole, state.projectSlug, activeProject?.projectId ?? null, activeRole, state.rolesDetailRev, state.diffRev, state.depFormRev, ctxFrameSigs, [...state.openCardFrames], [...state.depReadySelections.entries()], [...state.watchingDepEdges], [...state.archivingThreads], [...state.stoppingWorkers], [...state.stoppingThreadPlans], accountSlots.contextSignature(),
    thread ?? snapshot.threads.map((entry) => [entry.id, entry.title, entry.state, entry.ownerRoleId, entry.projectId, entry.projectSlug, entry.depStatus, entry.machine, entry.workers.map((worker) => [worker.agent, worker.account, worker.state])]),
    snapshot.attention, snapshot.activity, snapshot.messages.map((message) => message.id), [...state.busyCards], minuteBucket()];
  redraw('context', signature, () => {
    const top = panel.scrollTop;
    const close = h('button', { type: 'button', class: 'icon-button close-context', dataset: { action: 'close-details', focus: 'close-details' }, 'aria-label': t('closeDetails') }, icon('close'));
    const sections = [];
    if (activeRole) {
      sections.push(...renderRoleContextPanel({
        role: activeRole,
        detail: state.rolesDetail,
        threads: snapshot.threads,
        repos: state.rolesDetail?.repos ?? availableReposForPicker(snapshot.machines),
        closeButton: close,
        onPlaybook:submitPlaybook,
        onOpenMemory: (roleId) => openControlPlaneTab('memory', { layer: 'role', roleId }),
      }));
    } else if (!thread) {
      const visibleAttention = filterAttentionByProject(snapshot.attention, activeProject?.projectId ?? null);
      const running = snapshot.threads.filter((entry) => !entry.archived && entry.state === 'running' && (!activeProject || entry.projectId === activeProject.projectId));
      sections.push(
        h('header', { class: 'context-header' }, h('h2', null, t('workspace')), h('span', { class: 'overline' }, dayLabel(serverNow())), close),
        h('section', { class: 'context-section' },
          h('h3', { class: 'section-title' },
            t('needsYou'),
            activeProject ? renderProjectSlugBadge(activeProject.slug, activeProject.name) : null,
            h('strong', { class: visibleAttention.length ? '' : 'clear-count' }, t(visibleAttention.length === 1 ? 'decisionCountOne' : 'decisionCount', { count: visibleAttention.length }))),
          visibleAttention.length ? visibleAttention.map(attentionNode)
            : activeProject
              ? renderProjectContextEmptyTodos(
                snapshot.attention.length,
                Boolean(deriveProjectHomeOverview(snapshot, activeProject.projectId)?.hasProjectTodo),
                () => setProjectFilter(null),
              )
              : h('div', { class: 'empty-state compact' }, icon('check'), h('strong', null, t('allClear')), h('p', null, t('allClearHelp')))),
        h('section', { class: 'context-section' },
          h('h3', { class: 'section-title' }, t('running'), h('span', null, String(running.length))),
          running.length ? running.map((entry) => h('a', { class: 'running-item', href: urlFor(entry.id, null), dataset: { nav: entry.id } },
            h('span', null, h('strong', null, entry.title), h('small', null, [...new Set(entry.workers.filter(isActiveWorker).map((worker) => worker.agent))].join(', '), entry.machine ? ` · ${entry.machine}` : '')),
            h('span', { class: 'status-dot green' }))) : h('p', { class: 'muted-copy' }, t('noRunning'))),
        h('section', { class: 'context-section' },
          h('h3', { class: 'section-title' }, t('recentActivity')),
          snapshot.activity.length ? snapshot.activity.slice(-5).reverse().map(activityItem) : h('p', { class: 'muted-copy' }, t('noActivity'))));
    } else {
      const waiting = attentionFor(snapshot, thread.id);
      const workers = [...thread.workers].reverse();
      const previousSummary = panel.querySelector('details[data-summary-thread]');
      const summaryOpen = previousSummary?.dataset.summaryThread === thread.id && previousSummary.open;
      const archiving = state.archivingThreads.has(thread.id);
      const activeWorkers = thread.workers.filter(isActiveWorker);
      const orch = thread.orchestration ?? { activeGates: 0, activeParallelGroups: 0, activeCommittees: 0 };
      const hasActiveOrchestration = (orch.activeGates || 0) + (orch.activeParallelGroups || 0) + (orch.activeCommittees || 0) > 0;
      const hasActive = thread.state === 'running' || activeWorkers.length > 0 || hasActiveOrchestration;
      const stoppingThreadAgents = state.stoppingThreadPlans.has(`workers:${thread.id}`);
      const cancellingOrch = state.stoppingThreadPlans.has(`orch:${thread.id}`);
      sections.push(
        h('header', { class: 'context-header' }, h('h2', null, t('threadDetails')), close),
        ...(!thread.archived && !thread.frozen ? [renderCouncilForm(thread,submitCouncil)] : []),
        h('section', { class: 'context-section' },
          h('h2', { class: 'thread-detail-title' }, thread.title),
          h('div', { class: 'thread-badge-row' },
            thread.projectSlug ? renderProjectSlugBadge(thread.projectSlug, thread.projectName) : null,
            thread.depStatus === 'blocked' || thread.depStatus === 'ready'
              ? h('span', {
                class: `dep-status-pill is-${thread.depStatus}`,
                title: formatThreadDepTooltip(thread),
              }, thread.depStatus === 'blocked' ? t('depBadgeBlocked') : t('depBadgeReady'))
              : null,
            stateBadge(thread.state),
            thread.archived ? stateBadge('archived') : null),
          thread.goal && thread.goal !== thread.summary ? h('p', { class: 'detail-goal' }, `${t('goal')}: ${thread.goal}`) : null,
          thread.repos.length ? h('div', { class: 'repo-label' }, icon('folder'), thread.repos.join(', ')) : null,
          h('div', { class: 'thread-archive-actions' },
            !thread.archived && activeWorkers.length > 0 ? h('button', {
              type: 'button',
              class: 'button danger quiet',
              disabled: stoppingThreadAgents ? true : null,
              dataset: { action: 'stop-thread-workers', thread: thread.id, focus: `stop-thread-workers:${thread.id}` },
            }, icon('stop'), stoppingThreadAgents
              ? t('stoppingThreadWorkers')
              : (activeWorkers.length > 1 ? t('stopThreadWorkersMany', { count: activeWorkers.length }) : t('stopThreadWorkersOne'))) : null,
            !thread.archived && hasActiveOrchestration ? h('button', {
              type: 'button',
              class: 'button danger quiet',
              disabled: cancellingOrch ? true : null,
              dataset: { action: 'cancel-thread-orchestration', thread: thread.id, focus: `cancel-orch:${thread.id}` },
            }, icon('stop'), cancellingOrch ? t('cancellingOrchestration') : t('cancelOrchestrationBtn')) : null,
            !thread.archived ? h('button', {
              type: 'button',
              class: 'button quiet',
              disabled: state.rotatingSessions.has(`t:${thread.id}`) ? true : null,
              dataset: { action: 'rotate-thread-session', thread: thread.id, focus: `rotate-session:${thread.id}` },
            }, state.rotatingSessions.has(`t:${thread.id}`)
              ? t('rotateSessionBusy')
              : t('rotateSessionBtn', { gen: thread.sessionGeneration ?? 1 })) : null,
            h('button', {
              type: 'button', class: 'button quiet',
              disabled: thread.frozen || archiving || (!thread.archived && hasActive) ? true : null,
              title: !thread.archived && hasActive ? t('archiveActiveHint') : null,
              dataset: { action: thread.archived ? 'unarchive-thread' : 'archive-thread', thread: thread.id, focus: `archive:${thread.id}` },
            }, icon('archive'), t(thread.archived ? (archiving ? 'unarchivingThread' : 'unarchiveThread') : (archiving ? 'archivingThread' : 'archiveThread'))))),
        takeoverControls(thread),
        waiting.length ? h('section', { class: 'context-section' }, h('h3', { class: 'section-title' }, t('needsYou'), h('strong', null, t(waiting.length === 1 ? 'decisionCountOne' : 'decisionCount', { count: waiting.length }))), waiting.map(attentionNode)) : null,
        renderThreadDependenciesSection({
          thread,
          allThreads: snapshot.threads,
          draft: state.threadDepDrafts.get(thread.id) ?? null,
          nowMs: serverNow(),
          watchingEdges: state.watchingDepEdges,
          threadHrefFor: (tid) => urlFor(tid, null),
          onSelectProject: (slug) => setProjectFilter(slug),
          onDraftChange: (tid, patch) => updateThreadDepDraft(tid, patch),
          onAddDep: (tid) => void addThreadDependencyFromPanel(tid),
          onOpenControlPlane: (th) => openControlPlaneTab('projects', { projectId: th.projectId ?? null, threadId: th.id }),
          onOpenWatch: (watchId) => openControlPlaneTab('schedules', watchId ? { watchId } : null),
          onStartMergeWatch: ({ edgeId, prUrl }) => void startEdgeMergeWatchFromPanel(thread.id, edgeId, prUrl),
        }),
        threadPlansSection(thread),
        threadArtifactsSection(thread),
        threadAutoHandoffSection(thread),
        h('section', { class: 'context-section' },
          h('h3', { class: 'section-title' }, t(workers.length ? 'agent' : 'execution'), h('span', null, workers.length ? '' : t('noWorkers'))),
          workers.map((worker) => workerNode(thread, worker))),
        thread.summary ? h('details', { class: 'context-section thread-summary', dataset: { summaryThread: thread.id }, open: summaryOpen },
          h('summary', { dataset: { focus: `summary:${thread.id}` } }, t('threadSummary')),
          h('p', { class: 'detail-summary' }, thread.summary)) : null,
        h('section', { class: 'context-section' },
          h('h3', { class: 'section-title' }, t('timeline')),
          thread.timeline.length ? [...thread.timeline].reverse().map((entry) => activityItem({ ...entry, threadId: null })) : h('p', { class: 'muted-copy' }, t('noTimeline'))));
    }
    preservingFocus(panel, () => panel.replaceChildren(...sections.filter(Boolean)));
    panel.scrollTop = top;
    if (detailsOverlay && !$('#dialog').open && !panel.contains(document.activeElement)) focusDetails();
  });
}

// ---- dialogs -------------------------------------------------------------------------------------------

function directoryForm(machine) {
  const form = state.directoryForms.get(machine.id);
  if (!form) return !machine.repos.length && !machine.revoked
    ? h('p', { class: 'directory-help' }, t(machine.online ? 'directoryEmpty' : 'directoryOffline')) : null;
  if (form.state === 'done') return h('div', { class: 'directory-result', role: 'status' },
    h('p', null, t('directoryAdded')), h('code', null, form.repo.path));
  const busy = form.state === 'pending';
  const retry = form.state === 'retry';
  const inputId = `directory-path-${machine.id}`;
  const errorKey = {
    invalid_directory: 'directoryInvalid', unsupported: 'directoryUnsupported', unsupported_command: 'directoryUnsupported',
    machine_offline: 'directoryOffline', not_found: 'directoryUnavailable', outcome_unknown: 'directoryUnknown',
  }[form.code] ?? 'directoryFailed';
  if (state.dialog?.type !== 'directory' && (form.state === 'editing' || form.state === 'failed')) {
    return form.state === 'failed' ? h('p', { class: 'directory-error', role: 'alert' }, t(errorKey)) : null;
  }
  return h('form', { class: 'directory-form', dataset: { directoryMachine: machine.id }, 'aria-busy': busy ? 'true' : 'false' },
    h('label', { for: inputId }, t('directoryPath')),
    h('p', { id: `${inputId}-help`, class: 'directory-help' }, t('directoryHelp')),
    h('input', { id: inputId, name: 'path', type: 'text', value: form.path, required: true, maxlength: 4096,
      placeholder: '~/projects/my-repo', autocomplete: 'off', spellcheck: 'false', disabled: busy || retry,
      'aria-describedby': `${inputId}-help`, dataset: { directoryPath: machine.id, focus: `directory:${machine.id}` } }),
    busy ? h('p', { class: 'directory-message', role: 'status' }, t('directoryAdding')) : null,
    retry || form.state === 'failed' ? h('p', { class: 'directory-error', role: 'alert' }, t(retry ? 'directoryRetry' : errorKey)) : null,
    h('div', { class: 'dialog-actions' },
      h('button', { type: 'submit', class: 'button primary', disabled: busy || !machine.online }, t(retry ? 'directoryRetryAction' : 'addDirectory')),
      !busy ? h('button', { type: 'button', class: 'button', dataset: { action: 'directory-close', machine: machine.id } }, t('actionCancel')) : null));
}

function directoryCrumbs(path, home) {
  const separator = path.startsWith('/') ? '/' : '\\';
  const root = separator === '\\' ? path.match(/^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\?)/)?.[0] ?? '\\' : '/';
  const underHome = path === home || path.startsWith(`${home.replace(/[\\/]$/, '')}${separator}`);
  const start = underHome ? home : root;
  const crumbs = [{ name: underHome ? '~' : root, path: start }];
  let current = start;
  for (const name of path.slice(start.length).split(separator).filter(Boolean)) {
    current = `${current.replace(/[\\/]$/, '')}${separator}${name}`;
    crumbs.push({ name, path: current });
  }
  return { root, crumbs };
}

function directoryPicker() {
  const dialog = state.dialog;
  const machine = state.snapshot.machines.find((entry) => entry.id === dialog.deviceId);
  const form = state.directoryForms.get(dialog.deviceId);
  const browse = dialog.browse;
  const listing = browse.listing;
  const available = machine?.online && !machine.revoked;
  const registering = form?.state === 'pending' || form?.state === 'retry';
  const locked = !available || registering;
  const loading = browse.state === 'loading';
  const { root, crumbs } = listing ? directoryCrumbs(listing.path, listing.home) : { root: '/', crumbs: [] };
  const navButton = (label, path, symbol, disabled = false, focus = path) => h('button', {
    type: 'button', class: 'button', disabled: locked || disabled,
    dataset: { action: 'directory-navigate', path, focus: `folder:${focus}` },
  }, symbol ? icon(symbol) : null, label);
  const errorKey = {
    unsupported: 'directoryBrowseUnsupported', machine_offline: 'directoryOffline',
    not_found: 'directoryBrowseMissing', forbidden: 'directoryBrowseForbidden',
    invalid_directory: 'directoryBrowseInvalid', browse_timeout: 'directoryBrowseTimeout',
  }[browse.code] ?? 'directoryBrowseFailed';
  const registrationError = {
    invalid_directory: 'directoryInvalid', unsupported: 'directoryUnsupported', unsupported_command: 'directoryUnsupported',
    machine_offline: 'directoryOffline', not_found: 'directoryUnavailable', outcome_unknown: 'directoryUnknown',
  }[form?.code] ?? 'directoryFailed';
  const closeLabel = form?.state === 'done' ? 'directoryDone' : 'actionCancel';
  return h('section', { class: 'directory-picker', 'aria-label': t('directoryPickerTitle') },
    h('p', { class: 'directory-machine' }, icon('laptop'), machine?.name ?? t('directoryUnavailable')),
    !available ? h('p', { class: 'directory-error', role: 'alert' }, t(machine?.revoked || !machine ? 'directoryUnavailable' : 'directoryOffline')) : null,
    h('div', { class: 'directory-toolbar' },
      navButton(t('directoryHome'), '~', 'folder', false, 'home'),
      navButton(t('directoryRoot'), root, 'monitor', !listing, 'root'),
      navButton(t('directoryUp'), listing?.parent ?? '', 'arrow-up', !listing?.parent, 'up'),
      h('button', { type: 'button', class: 'button quiet', disabled: locked, dataset: { action: 'directory-manual', focus: 'folder:manual' }, 'aria-expanded': String(dialog.manual) }, t(dialog.manual ? 'directoryBrowse' : 'directoryManual'))),
    dialog.manual ? directoryForm(machine ?? { id: dialog.deviceId, online: false }) : [
      h('nav', { class: 'directory-crumbs', 'aria-label': t('directoryLocation') },
        crumbs.length ? crumbs.map((crumb, index) => [index ? icon('chevron-right') : null,
          h('button', { type: 'button', disabled: locked, 'aria-current': index === crumbs.length - 1 ? 'location' : null,
            dataset: { action: 'directory-navigate', path: crumb.path, focus: `crumb:${crumb.path}` } }, crumb.name)]) : h('span', null, t('directoryHome'))),
      h('form', { class: 'directory-path-form', id: 'directory-browse-form' },
        h('label', { for: 'directory-browse-path', class: 'sr-only' }, t('directoryGoPath')),
        h('input', { id: 'directory-browse-path', type: 'text', value: dialog.pathDraft, placeholder: t('directoryGoPath'), maxlength: 4096,
          autocomplete: 'off', spellcheck: 'false', disabled: locked, dataset: { focus: 'folder:path' } }),
        h('button', { type: 'submit', class: 'button', disabled: locked }, t('directoryGo'))),
      browse.state === 'failed' ? h('div', { class: 'directory-browse-error', role: 'alert' },
        h('p', null, t(errorKey)),
        h('button', { type: 'button', class: 'button', disabled: locked, dataset: { action: 'directory-navigate', path: browse.path, focus: 'folder:retry' } }, t('directoryRetryAction'))) : null,
      h('div', { class: 'directory-list', 'aria-busy': String(loading), 'aria-label': t('directoryFolders') },
        loading ? h('p', { class: 'directory-empty', role: 'status' }, t('directoryLoading')) : listing?.directories.length
          ? listing.directories.map((entry) => h('button', { type: 'button', class: 'directory-entry', disabled: locked,
            dataset: { action: 'directory-navigate', path: entry.path, focus: `entry:${entry.path}` } },
            icon('folder'), h('span', null, entry.name), icon('chevron-right')))
          : h('p', { class: 'directory-empty', role: 'status' }, t(listing ? 'directoryNoFolders' : 'directoryBrowsePrompt'))),
      listing?.truncated && !loading ? h('p', { class: 'directory-help' }, t('directoryTruncated')) : null,
      h('label', { class: 'directory-hidden' }, h('input', { type: 'checkbox', checked: dialog.showHidden, disabled: locked,
        dataset: { focus: 'folder:hidden' }, onchange: (event) => {
          dialog.showHidden = event.target.checked;
          void browseDirectory(listing?.path ?? browse.path);
        } }), t('directoryShowHidden')),
      h('div', { class: 'directory-selection' }, h('span', null, t('directorySelected')), h('code', null, listing?.path ?? '~')),
      h('p', { class: 'directory-help' }, t('directoryGitHelp')),
      form?.state === 'failed' ? h('p', { class: 'directory-error', role: 'alert' }, t(registrationError)) : null,
      form?.state === 'retry' ? h('p', { class: 'directory-error', role: 'alert' }, t('directoryRetry')) : null,
      form?.state === 'pending' ? h('p', { class: 'directory-message', role: 'status' }, t('directoryAdding')) : null,
      form?.state === 'done' ? h('div', { class: 'directory-result', role: 'status' }, h('p', null, t('directoryAdded')), h('code', null, form.repo.path)) : null,
      h('div', { class: 'directory-footer' },
        h('button', { type: 'button', class: 'button', dataset: { action: 'close-dialog', focus: 'folder:cancel' } }, t(closeLabel)),
        form?.state !== 'done' ? h('button', { type: 'button', class: 'button primary',
          disabled: !available || form?.state === 'pending' || (form?.state !== 'retry' && (browse.state !== 'ready' || !listing)),
          dataset: { action: 'directory-add-current', focus: 'folder:add' } }, t(form?.state === 'retry' ? 'directoryRetryAction' : 'directoryAddCurrent')) : null),
    ]);
}

function openDirectoryPicker(deviceId) {
  const machine = state.snapshot.machines.find((entry) => entry.id === deviceId);
  if (!machine?.online || machine.revoked) return;
  state.directoryForms.set(deviceId, { state: 'editing', path: '' });
  state.dialog = { type: 'directory', deviceId, rev: 0, returnTo: 'machines', returnFocus: `directory-open:${deviceId}`,
    browse: { state: 'loading', path: '~', listing: null }, pathDraft: '', showHidden: false, manual: false };
  drawn.delete('dialog');
  bumpDialog();
  void browseDirectory('~');
  document.querySelector('[data-focus="folder:home"]')?.focus();
}

async function browseDirectory(path) {
  const dialog = state.dialog;
  if (dialog?.type !== 'directory') return;
  const form = state.directoryForms.get(dialog.deviceId);
  const machine = state.snapshot.machines.find((entry) => entry.id === dialog.deviceId);
  if (!machine?.online || machine.revoked || form?.state === 'pending' || form?.state === 'retry') return;
  const browse = { state: 'loading', path: path || '~', listing: dialog.browse.listing };
  dialog.browse = browse;
  if (form?.state === 'failed' || form?.state === 'done') state.directoryForms.set(dialog.deviceId, { state: 'editing', path: '' });
  bumpDialog();
  let response;
  try {
    response = await request('/app/api/machines/directories/browse', { deviceId: dialog.deviceId, path: browse.path, showHidden: dialog.showHidden });
  } catch {
    response = { status: 0, data: { error: 'browse_failed' } };
  }
  if (state.dialog !== dialog || dialog.browse !== browse) return;
  const { status, data } = response;
  if (status === 200 && data && Array.isArray(data.directories)) {
    dialog.browse = { state: 'ready', path: data.path, listing: data };
    dialog.pathDraft = data.path;
  } else {
    dialog.browse = { ...browse, state: 'failed', code: data?.error ?? 'browse_failed' };
  }
  bumpDialog();
  if (document.activeElement === document.body || document.activeElement === $('#dialog')) {
    document.querySelector('[data-focus="folder:home"]')?.focus();
  }
}

function machineCard(machine) {
  const work = workOn(state.snapshot, machine);
  const status = machine.revoked ? t('revoked') : !machine.online ? t('offline') : machine.draining ? t('draining') : t('online');
  const detail = machine.revoked ? '' : machine.online ? t('slots', { used: machine.slots?.running ?? 0, total: machine.slots?.max ?? 0 })
    : machine.lastSeen ? t('lastSeen', { time: ago(machine.lastSeen) }) : t('neverConnected');
  const confirming = state.dialog?.confirm === machine.id;
  const diag = machine.lastDiagnostic ?? null;
  return h('section', { class: `machine-card${machine.revoked ? ' revoked' : ''}` },
    h('h3', null, icon('laptop'), h('span', null, machine.name), h('span', { class: 'machine-availability' }, h('span', { class: `status-dot ${!machine.online ? 'gray' : machine.draining ? 'amber' : 'green'}` }), status)),
    detail ? h('p', null, detail) : null,
    machine.online && !machine.revoked ? resourcePanel(machine, request) : null,
    machine.online && machine.draining && !machine.revoked
      ? [
          h('p', { class: 'machine-drain-note' }, machine.drainingSince ? t('drainingSince', { time: ago(machine.drainingSince) }) : t('draining')),
          h('p', { class: 'dialog-hint' }, t('machineDrainCancelHint')),
        ]
      : null,
    diag && !machine.revoked
      ? h('div', { class: 'machine-diagnostic', role: 'alert' },
        h('strong', null, icon('alert'), ' ', t('machineDiagTitle', { code: diag.code })),
        h('p', { class: 'dialog-hint' }, t('machineDiagDetail', { message: diag.message, time: ago(diag.at) })),
        diag.upgradeHint
          ? h('div', { class: 'machine-upgrade-box' },
            h('p', { class: 'dialog-hint' }, t('machineUpgradeHint')),
            h('code', { class: 'pairing-command', tabindex: '0' }, 'npx @isaac2ingrid/otto upgrade'),
            h('button', { type: 'button', class: 'button quiet', dataset: { action: 'copy-upgrade-cmd' } }, icon('check'), t('machineUpgradeCopy')))
          : null)
      : null,
    h('dl', null,
      h('div', null, h('dt', null, t('agents')), h('dd', null, machine.agents.join(', ') || t('noneListed'))),
      h('div', null, h('dt', null, t('repositories')), h('dd', null, machine.repos.join(', ') || t('noneListed'))),
      work.length ? h('div', null, h('dt', null, t('running')), h('dd', null, work.map((entry) => entry.title).join(' · '))) : null),
    machine.revoked ? null : accountSlots.renderMachineSection(machine),
    machine.revoked ? null : agentModelSection(machine.id),
    machine.revoked ? null : directoryForm(machine),
    machine.revoked ? null : confirming
      ? h('div', { class: 'revoke-confirm' },
        h('p', null, t('revokeConfirm', { name: machine.name })),
        h('div', { class: 'dialog-actions' },
          h('button', { type: 'button', class: 'button danger', dataset: { action: 'revoke-yes', machine: machine.id, focus: `revoke-yes:${machine.id}` } }, t('revokeConfirmAction')),
          h('button', { type: 'button', class: 'button', dataset: { action: 'revoke-no', focus: `revoke-no:${machine.id}` } }, t('actionCancel'))))
      : h('div', { class: 'dialog-actions' },
        !['pending', 'retry'].includes(state.directoryForms.get(machine.id)?.state)
          ? h('button', { type: 'button', class: 'button primary', disabled: !machine.online, dataset: { action: 'directory-open', machine: machine.id, focus: `directory-open:${machine.id}` } }, icon('plus'), t('addDirectory')) : null,
        machine.repos.length > 0
          ? h('button', { type: 'button', class: 'button', dataset: { action: 'machine-skills', machine: machine.id, focus: `machine-skills:${machine.id}` } }, icon('sparkle'), t('machineRepoSkills')) : null,
        machine.repos.length > 0
          ? h('button', { type: 'button', class: 'button', dataset: { action: 'machine-worktrees', machine: machine.id, focus: `machine-worktrees:${machine.id}` } }, icon('branch'), t('machineWorktreesBtn')) : null,
        h('button', { type: 'button', class: 'button danger', dataset: { action: 'revoke', machine: machine.id, focus: `revoke:${machine.id}` } }, t('revokeMachine'))));
}

function pairingSection() {
  const pairing = state.dialog.pairing;
  const ready = pairing && typeof pairing === 'object';
  return h('section', { class: 'pairing' },
    h('h3', null, t('addMachine')),
    h('p', { class: 'dialog-copy' }, t('pairingHelp')),
    ready ? [
      h('code', { class: 'pairing-command', tabindex: '0' }, pairing.command),
      h('div', { class: 'dialog-actions' },
        h('button', { type: 'button', class: 'button primary', dataset: { action: 'copy-pairing' } }, icon('check'), t('pairingCopy')),
        h('span', { class: 'dialog-hint' }, t('pairingExpires', { time: formatClock(pairing.expiresAt) }))),
    ] : null,
    pairing === 'failed' ? h('p', { class: 'dialog-error' }, t('pairingFailed')) : null,
    h('div', { class: 'dialog-actions' },
      h('button', { type: 'button', class: 'button', dataset: { action: 'create-pairing', focus: 'create-pairing' }, disabled: pairing === 'creating' ? true : null }, t('pairingCreate'))));
}

/** One row in the Security section. Mirrors machineCard()'s confirm-then-commit shape. */
function passkeyRow(passkey) {
  const confirming = securityState().confirm === passkey.credentialId;
  return h('div', { class: 'passkey-row' },
    h('div', null, h('strong', null, passkey.label),
      h('p', { class: 'dialog-hint' }, t('passkeyMeta', {
        created: ago(passkey.createdAt),
        lastUsed: passkey.lastUsedAt ? ago(passkey.lastUsedAt) : t('passkeyNeverUsed'),
      }))),
    confirming
      ? h('div', { class: 'revoke-confirm' },
        h('p', null, t('passkeyRemoveConfirm', { name: passkey.label })),
        h('div', { class: 'dialog-actions' },
          h('button', { type: 'button', class: 'button danger', dataset: { action: 'passkey-remove-yes', passkey: passkey.credentialId } }, t('passkeyRemoveConfirmAction')),
          h('button', { type: 'button', class: 'button', dataset: { action: 'passkey-remove-no' } }, t('actionCancel'))))
      : h('div', { class: 'dialog-actions' },
        h('button', { type: 'button', class: 'button danger', dataset: { action: 'passkey-remove', passkey: passkey.credentialId } }, t('passkeyRemove'))));
}

const securityState = () => state.onboarding ?? state.dialog;

function sessionRow(sess) {
  const methodLabel = sess.authMethod === 'passkey'
    ? t('sessionMethodPasskey')
    : sess.authMethod === 'password'
      ? t('sessionMethodPassword')
      : t('sessionMethodLink');
  return h('div', { class: 'passkey-row session-row' },
    h('div', null,
      h('strong', null, methodLabel,
        sess.current ? h('span', { class: 'badge ok session-current-badge' }, t('sessionCurrentBadge')) : null),
      h('p', { class: 'dialog-hint' }, t('sessionMeta', {
        id: sess.id.slice(0, 8),
        lastSeen: ago(sess.lastSeenAt),
        created: ago(sess.createdAt),
      }))),
    sess.current
      ? null
      : h('div', { class: 'dialog-actions' },
        h('button', { type: 'button', class: 'button danger', dataset: { action: 'session-revoke', session: sess.id } }, t('sessionRevoke'))));
}

function securitySection() {
  const passkeys = state.settings?.passkeys ?? [];
  const sessions = state.onboarding ? [] : (state.settings?.sessions ?? []);
  const otherSessions = sessions.filter((s) => !s.current);
  const security = securityState();
  return h('section', { class: 'security-settings settings-section' },
    h('div', { class: 'section-heading' }, icon('shield'),
      h('div', null, h('h3', null, t('securityTitle')), h('p', { class: 'dialog-copy' }, t('securityHelp')))),
    passkeys.map(passkeyRow),
    security.passkeyAdd === 'unsupported' ? h('p', { class: 'dialog-error', role: 'alert' }, t('passkeyUnsupported')) : null,
    security.passkeyAdd === 'failed' ? h('p', { class: 'dialog-error', role: 'alert' }, t('passkeyAddFailed')) : null,
    h('form', { id: 'passkey-form', class: 'passkey-form model-form' },
      h('label', { for: 'passkey-label' }, t('passkeyLabelLabel')),
      h('div', { class: 'passkey-input-row' },
        h('input', { id: 'passkey-label', maxlength: '80', autocomplete: 'off', placeholder: t('passkeyLabelPlaceholder'), value: state.passkeyLabelDraft, dataset: { focus: 'passkey-label' } }),
        h('button', { type: 'submit', class: 'button primary', disabled: security.passkeyAdd === 'creating' },
          security.passkeyAdd === 'creating' ? t('passkeyAdding') : t('passkeyAdd')))),
    sessions.length > 0
      ? h('div', { class: 'sessions-panel' },
        h('div', { class: 'sessions-header' },
          h('div', null,
            h('h4', null, t('sessionsTitle', { count: sessions.length })),
            h('p', { class: 'dialog-hint' }, t('sessionsHelp'))),
          otherSessions.length > 0
            ? h('button', { type: 'button', class: 'button danger', dataset: { action: 'session-revoke-others' } }, t('sessionRevokeOthers', { count: otherSessions.length }))
            : null),
        sessions.map(sessionRow))
      : null,
    state.onboarding
      ? null
      : renderApiTokensPanel({
          tokens: state.apiTokens,
          revealed: state.revealedApiToken,
          busy: state.apiTokenBusy,
          draft: state.apiTokenDraft,
          confirmRevokeId: state.confirmRevokeApiTokenId,
          showInactive: state.apiTokensShowInactive,
          loadError: state.apiTokensLoadError,
          onDraftChange: (patch) => {
            state.apiTokenDraft = typeof patch === 'function'
              ? patch(state.apiTokenDraft)
              : { ...state.apiTokenDraft, ...patch };
          },
          formatAgo: ago,
          formatDate: (ts) => new Date(ts).toLocaleDateString(localeTag()),
        }),
    state.onboarding ? null : externalPanel(request));
}

function sharingSettingsSection() {
  return h(
    'section',
    { class: 'settings-section' },
    renderAutoShareSettingsPanel({
      policy: state.autoSharePolicy,
      draft: state.autoShareDraft,
      shares: state.artifactShares,
      activeAutoCount: state.activeAutoShareCount,
      maxAutoActive: state.maxAutoShares,
      busy: state.artifactShareBusy,
      confirmRevokeId: state.confirmRevokeShareId,
      loadError: state.autoShareLoadError,
      showAllShares: state.autoShareShowAll,
      onDraftChange: (next) => {
        const current = state.autoShareDraft ?? state.autoSharePolicy ?? {
          enabled: false,
          kinds: ['html_report', 'review_verdict'],
          ttl: '7d',
          targets: ['pr_comment', 'outbound_webhook'],
        };
        state.autoShareDraft = typeof next === 'function' ? next(current) : next;
      },
      formatAgo: ago,
      formatDate: (ts) => new Date(ts).toLocaleDateString(localeTag()),
    }),
  );
}

function providerGrid() {
  const { model, providers = [], keyedProviders = [] } = state.settings;
  const groups = new Map();
  for (const provider of providers) {
    const family = provider.info?.family ?? provider.id;
    if (!groups.has(family)) groups.set(family, []);
    groups.get(family).push(provider);
  }
  const entries = [...groups.entries()].map(([family, variants]) => {
    const entry = variants.find((p) => p.id === model?.provider) ?? variants.find((p) => keyedProviders.includes(p.id)) ?? variants[0];
    return { ...entry, family, name: entry.info?.familyName ?? entry.name, variants };
  });
  if (model && !entries.some((entry) => entry.id === model.provider)) entries.unshift({ id: model.provider, name: model.provider });
  const common = ['anthropic', 'openai', 'google', 'deepseek', 'xai', 'moonshotai', 'zai', 'minimax', 'openrouter', 'xiaomi', 'qwen-token-plan'];
  const verifiedProviders = new Set((state.settings.verifiedModels ?? []).map((entry) => entry.provider));
  const featured = entries.filter((entry) => entry.id === model?.provider || (entry.variants ?? [entry]).some((variant) => verifiedProviders.has(variant.id)) || (!model?.apiKey && !verifiedProviders.size && common.includes(entry.family)));
  featured.sort((a, b) => (common.indexOf(a.family) < 0 ? 99 : common.indexOf(a.family)) - (common.indexOf(b.family) < 0 ? 99 : common.indexOf(b.family)));
  const others = entries.filter((entry) => !featured.includes(entry));
  const tile = (provider) => {
    const active = model?.apiKey && model.provider === provider.id;
    const saved = (provider.variants ?? [provider]).some((entry) => keyedProviders.includes(entry.id));
    const verified = (provider.variants ?? [provider]).some((entry) => (state.settings.verifiedModels ?? []).some((model) => model.provider === entry.id));
    const status = active ? (verified ? 'providerActive' : 'providerUnverified') : verified ? 'providerVerified' : 'providerSaved';
    return h('button', { type: 'button', class: `provider-tile${active ? ' is-active' : ''}`, 'aria-label': active || saved ? `${provider.name} · ${t(status)}` : provider.name, dataset: { action: 'provider', provider: provider.id, focus: `provider:${provider.family ?? provider.id}` } },
      h('span', { class: 'provider-mark', 'aria-hidden': 'true' }, providerIcon(provider.id)),
      h('span', { class: 'provider-name' }, provider.name,
        active || saved ? h('span', { class: 'provider-saved-dot', title: t(status), 'aria-label': t(status) }) : null));
  };
  return h('div', null, h('div', { class: 'provider-grid' }, featured.map(tile)),
    h('details', { class: 'more-providers' },
      h('summary', null, t('providersMore', { count: others.length })),
      h('div', { class: 'provider-grid' }, others.map(tile))),
    h('button', { type: 'button', class: 'provider-tile provider-custom', dataset: { action: 'provider', provider: MODEL_CUSTOM, focus: 'provider:custom' } },
    h('span', { class: 'provider-mark' }, icon('plus')), h('span', { class: 'provider-name' }, t('modelCustomOption')), icon('chevron-right')));
}

function modelSection() {
  const model = state.settings.model;
  return h('section', { class: 'model-settings settings-section' },
    h('div', { class: 'section-heading' }, icon('sparkle'),
      h('div', null, h('h3', null, t('modelTitle')), h('p', { class: 'dialog-copy' }, t('providersHelp')))),
    model?.apiKey ? h('p', { class: 'active-model' }, h('span', { class: `status-dot${(state.settings.verifiedModels ?? []).some((entry) => entry.provider === model.provider && entry.modelId === model.modelId) ? ' green' : ''}` }), t((state.settings.verifiedModels ?? []).some((entry) => entry.provider === model.provider && entry.modelId === model.modelId) ? 'providerActive' : 'providerUnverified'), h('strong', null, model.modelId)) : null,
    state.modelDraftNotice ? h('p', { class: 'dialog-error', role: 'alert' }, t(state.modelDraftNotice)) : null,
    working() && (state.settings.modelDrafts ?? []).some(draft => draft.status === 'verified')
      ? h('p', { class: 'dialog-hint', role: 'status' }, t('modelDraftReplyBusy')) : null,
    providerGrid(),
    backupPanel(state.settings, request),
    (state.settings.modelDrafts ?? []).filter(draft => draft.status !== 'activated').map(draft => h('div', { class: 'connection-test' },
      h('p', { role: 'status' }, `${draft.provider} / ${draft.modelId} · ${t(`modelDraft_${draft.status}`)}${draft.testError ? ` · ${t(modelRejectionKey(draft.testError))}` : ''}`),
      h('button', { type: 'button', class: 'button quiet', disabled: state.changingModel, dataset: { action: 'model-draft', id: draft.id, revision: String(draft.revision), operation: 'verify' } }, t('modelDraftRetry')),
      draft.status === 'verified' ? h('button', { type: 'button', class: 'button', disabled: state.changingModel || working(), dataset: { action: 'model-draft', id: draft.id, revision: String(draft.revision), operation: 'activate' } }, t('modelDraftActivate')) : null,
      h('button', { type: 'button', class: 'button quiet', disabled: state.changingModel, dataset: { action: 'model-draft', id: draft.id, revision: String(draft.revision), operation: 'delete' } }, t('modelDraftDiscard')))));
}

function pushSection() {
  const available = state.settings.push?.available;
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && isSecureContext;
  const enabled = !!state.pushSubscription;
  // Labels are read here so the i18n scan in ui-modules.test.ts sees keys, not action names.
  const toggleAction = enabled ? 'push-disable' : 'push-enable';
  const toggleLabel = state.pushAction === toggleAction ? 'pushWorking' : enabled ? 'pushDisable' : 'pushEnable';
  const testLabel = state.pushAction === 'push-test' ? 'pushTesting' : 'pushTest';
  return h('section', { class: 'settings-section' },
    h('div', { class: 'section-heading' }, icon('bell'),
      h('div', null, h('h3', null, t('pushTitle')), h('p', { class: 'dialog-copy' }, t('pushHelp')))),
    !available ? h('p', { class: 'dialog-hint' }, t('pushUnavailable')) :
      !supported ? h('p', { class: 'dialog-hint' }, t('pushNoSupport')) : [
        Notification.permission === 'denied' ? h('p', { class: 'dialog-hint' }, t('pushDenied')) : null,
        h('button', { type: 'button', class: 'button quiet', disabled: state.pushBusy || Notification.permission === 'denied',
          dataset: { action: toggleAction } }, t(toggleLabel)),
        enabled ? [
          h('button', { type: 'button', class: 'button quiet', disabled: state.pushBusy,
            dataset: { action: 'push-test' } }, t(testLabel)),
          h('button', { type: 'button', class: 'button quiet', disabled: state.pushBusy,
            dataset: { action: 'push-quiet' }, 'aria-pressed': String(state.pushQuiet) },
          `${state.pushQuiet ? '✓ ' : ''}${t('pushQuiet')}`),
        ] : null,
        // A toast paints under a modal dialog's backdrop, so the result belongs here too.
        state.pushNotice ? h('p', { class: 'dialog-hint', role: 'status' }, t(state.pushNotice)) : null,
      ]);
}

function agentModelSection(deviceId = null) {
  const entries = (state.settings?.localAgentModels ?? []).filter(entry => deviceId === null || entry.deviceId === deviceId);
  if (!entries.length) return null;
  return h('section', { class: 'settings-section agent-model-settings' },
    h('h3', null, t('agentModelsTitle')),
    h('p', { class: 'dialog-hint' }, t('agentModelsHelp')),
    state.agentModelNotice ? h('p', { class: 'dialog-hint', role: 'status' }, t(state.agentModelNotice)) : null,
    entries.map(entry => {
      const selectable = entry.catalog?.capabilities?.selection && entry.catalog.capabilities.selection !== 'none';
      const online = state.snapshot?.machines.find(machine => machine.id === entry.deviceId)?.online ?? entry.online;
      const localPi = entry.agent === 'pi';
      const freshLocal = online && entry.catalog?.status === 'ready';
      const enumerated = localPi || entry.catalog?.capabilities?.discovery === 'enumerated';
      const id = `agent-model-${encodeURIComponent(JSON.stringify([entry.deviceId, entry.agent]))}`;
      const models = localPi && entry.catalog?.source !== 'local-pi' ? [] : entry.catalog?.models ?? [];
      const disabled = state.savingAgentModel || state.refreshingAgentModels || !selectable;
      return h('form', { class: 'model-form', dataset: { agentModel: entry.agent, deviceId: entry.deviceId } },
        h('label', { for: id }, `${entry.machineName} / ${agentName(entry.agent)}`),
        h('p', { class: 'dialog-hint' }, t('agentModelCurrent', { model: entry.model ?? t('agentModelFollow') })),
        !online ? h('p', { class: 'dialog-hint' }, t('agentModelOffline'), entry.lastSeen ? ` · ${ago(entry.lastSeen)}` : '') : null,
        !selectable ? h('p', { class: 'dialog-hint' }, t('agentModelUpgrade')) : null,
        entry.catalog?.status === 'unavailable' ? h('p', { class: 'dialog-hint' }, t('agentModelDiscoveryUnavailable')) : null,
        localPi ? h('p', { class: 'dialog-hint' }, t(entry.catalog?.source === 'local-pi' ? 'agentModelLocalList' : 'agentModelLocalUpgrade')) : null,
        localPi && entry.catalog?.source === 'local-pi' ? h('p', { class: 'dialog-hint' },
          t('agentModelPiDefault', { model: entry.catalog.defaultModel ?? t('agentModelUnknown') }),
          entry.catalog.discoveredAt !== undefined ? ` · ${t(freshLocal ? 'agentModelUpdated' : 'agentModelCached', { time: new Date(entry.catalog.discoveredAt).toLocaleString() })}` : '',
          entry.catalog.truncated ? ` · ${t('agentModelTruncated')}` : '') : null,
        localPi ? h('button', { type: 'button', class: 'button', disabled: !online || !entry.catalog?.refreshable || state.refreshingAgentModels || state.savingAgentModel,
          dataset: { action: 'agent-model-refresh', deviceId: entry.deviceId, agent: entry.agent } }, t(state.refreshingAgentModels ? 'agentModelRefreshing' : 'agentModelRefresh')) : null,
        enumerated ? h('select', { id, name: 'model', disabled },
          h('option', { value: '', selected: !entry.model }, t('agentModelFollow')),
          entry.model && !models.some(model => model.id === entry.model) ? h('option', { value: entry.model, selected: true }, `${entry.model} · ${t('agentModelNotListed')}`) : null,
          models.map(model => h('option', { value: model.id, selected: model.id === entry.model }, localPi ? `${model.name} (${model.id})` : model.name)))
          : [h('input', { id, name: 'model', value: entry.model ?? '', maxlength: 256, autocomplete: 'off', placeholder: t('agentModelFollow'), list: `${id}-suggestions`, disabled: state.savingAgentModel || !selectable }),
            h('datalist', { id: `${id}-suggestions` }, models.map(model => h('option', { value: model.id }, model.name))),
            selectable ? h('p', { class: 'dialog-hint' }, t('agentModelSuggestions')) : null],
        localPi && selectable && entry.catalog?.capabilities.customModelInput ? h('details', { class: 'agent-model-advanced' },
          h('summary', null, t('agentModelAdvanced')),
          h('label', null, h('input', { type: 'checkbox', name: 'useCustomModel', disabled }), t('agentModelCustom')),
          h('input', { name: 'customModel', value: entry.model && !models.some(model => model.id === entry.model) ? entry.model : '', maxlength: 256, autocomplete: 'off', placeholder: 'provider/id', disabled }),
          h('p', { class: 'dialog-hint' }, t('agentModelSuggestions'))) : null,
        h('button', { type: 'submit', class: 'button', disabled: state.savingAgentModel || state.refreshingAgentModels }, t(selectable ? 'agentModelSave' : 'agentModelReset')));
    }));
}

async function refreshAgentModels(button) {
  if (state.refreshingAgentModels || state.savingAgentModel) return;
  state.refreshingAgentModels = true;
  state.agentModelNotice = null;
  bumpDialog();
  try {
    const { status, data } = await request('/app/api/settings/agent-model/refresh', { deviceId: button.dataset.deviceId, agent: button.dataset.agent });
    state.agentModelNotice = status === 200 && data?.ok ? 'agentModelRefreshed' : 'agentModelRefreshFailed';
    await loadSettings();
  } catch { state.agentModelNotice = 'agentModelRefreshFailed'; }
  finally { state.refreshingAgentModels = false; bumpDialog(); }
}

async function saveAgentModel(form) {
  if (state.savingAgentModel || state.refreshingAgentModels) return;
  const input = form.elements.namedItem('model');
  const custom = form.elements.namedItem('useCustomModel');
  const value = custom?.checked ? form.elements.namedItem('customModel').value : input.value;
  const body = { deviceId: form.dataset.deviceId, agent: form.dataset.agentModel, model: input.disabled ? null : value.trim() || null };
  state.savingAgentModel = true;
  state.agentModelNotice = null;
  bumpDialog();
  try {
    const { status } = await request('/app/api/settings/agent-model', body);
    state.agentModelNotice = status === 200 ? 'agentModelSaved' : 'agentModelSaveFailed';
    if (status === 200) await loadSettings();
  } catch { state.agentModelNotice = 'agentModelSaveFailed'; }
  finally { state.savingAgentModel = false; bumpDialog(); }
}

function threadAutoHandoffSection(thread) {
  const entries = Array.isArray(thread?.autoHandoffs) ? thread.autoHandoffs : [];
  const budget = thread?.autoHandoffBudget ?? null;
  if (entries.length === 0 && (!budget || !thread?.workers?.length)) return null;
  return h('section', { class: 'context-section' },
    h('h3', { class: 'section-title' },
      t('autoHandoffHistoryTitle'),
      budget ? h('span', { class: 'worktree-badge' }, t('autoHandoffBudgetBadge', { remaining: budget.remaining24h, limit: budget.limit24h })) : null),
    entries.length > 0
      ? h('div', { class: 'auto-handoff-list' }, entries.map((entry) => {
        const fromLabel = entry.fromAccount ? `${entry.fromAgent ?? '?'}@${entry.fromAccount}` : (entry.fromAgent ?? '?');
        const toLabel = entry.toAccount ? `${entry.toAgent ?? '?'}@${entry.toAccount}` : (entry.toAgent ?? '?');
        const tierLabel = entry.tier || 'A';
        return h('div', { class: 'worker-facts' },
          h('strong', null, t('autoHandoffLogItem', { tier: tierLabel, from: fromLabel, to: toLabel })),
          entry.reasonText ? ` · ${entry.reasonText}` : '',
          entry.ts ? h('small', null, ` · ${ago(entry.ts)}`) : null);
      }))
      : null);
}

function continuationSection() {
  const policy = state.snapshot?.continuationPolicy;
  const modes = ['on_demand', 'idle_prepare', 'idle_smart'];
  const mode = h('select', { id: 'context-mode' }, modes.map(m => h('option', { value: m }, t(m))));
  mode.value = policy?.mode ?? 'idle_prepare';
  const fresh = h('input', { type: 'checkbox', checked: policy?.preferFresh || null });
  const save = h('button', { type: 'button', class: 'button primary' }, t('activitySave'));
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      const result = await request('/app/api/settings/continuation', { mode: mode.value, preferFresh: fresh.checked }, 'PUT');
      if (result.status !== 200) return toast(t('actionFailed'));
      await refresh();
      toast(t('contextSaved'));
    } catch { toast(t('actionFailed')); }
    finally { save.disabled = false; }
  });
  return h('section', { class: 'model-form' },
    h('h3', null, h('label', { for: 'context-mode' }, t('continuationTitle'))), mode,
    h('p', { class: 'dialog-copy' }, t('contextCost')), h('label', null, fresh, t('contextFresh')), save);
}

function autoHandoffSection() {
  const saved = state.autoHandoffPolicy ?? state.snapshot?.autoHandoffPolicy ?? {
    enabled: true,
    minWaitMinutes: 20,
    maxEngineSwitchesPer24h: 2,
    agentOrder: null,
  };
  const draft = state.autoHandoffDraft;
  const enabled = draft ? draft.enabled : Boolean(saved.enabled);
  const minWaitVal = draft ? draft.minWaitMinutes : String(saved.minWaitMinutes ?? 20);
  const maxSwitchesVal = draft ? draft.maxEngineSwitchesPer24h : String(saved.maxEngineSwitchesPer24h ?? 2);
  const orderText = draft
    ? draft.agentOrderText
    : (Array.isArray(saved.agentOrder) ? saved.agentOrder.join(', ') : '');
  return h('section', { class: 'settings-section' },
    h('div', { class: 'section-heading' }, icon('repeat'),
      h('div', null, h('h3', null, t('autoHandoffTitle')), h('p', { class: 'dialog-copy' }, t('autoHandoffHelp')))),
    h('form', { id: 'auto-handoff-form', class: 'model-form' },
      h('label', null,
        h('input', { type: 'checkbox', name: 'enabled', checked: enabled ? true : null, disabled: state.savingAutoHandoffPolicy ? true : null }),
        ' ', t('autoHandoffEnabled')),
      h('label', { for: 'auto-handoff-min-wait' }, t('autoHandoffMinWait')),
      h('input', { id: 'auto-handoff-min-wait', name: 'minWaitMinutes', type: 'number', min: 1, max: 1440, step: 1, value: minWaitVal, disabled: state.savingAutoHandoffPolicy ? true : null }),
      h('label', { for: 'auto-handoff-max-switches' }, t('autoHandoffMaxSwitches')),
      h('input', { id: 'auto-handoff-max-switches', name: 'maxEngineSwitchesPer24h', type: 'number', min: 0, max: 20, step: 1, value: maxSwitchesVal, disabled: state.savingAutoHandoffPolicy ? true : null }),
      h('label', { for: 'auto-handoff-agent-order' }, t('autoHandoffAgentOrder')),
      h('input', { id: 'auto-handoff-agent-order', name: 'agentOrder', type: 'text', value: orderText, placeholder: t('autoHandoffAgentOrderPlaceholder'), maxlength: 256, autocomplete: 'off', disabled: state.savingAutoHandoffPolicy ? true : null }),
      h('button', { type: 'submit', class: 'button', disabled: state.savingAutoHandoffPolicy ? true : null },
        t(state.savingAutoHandoffPolicy ? 'autoHandoffSaving' : 'autoHandoffSave')),
      state.autoHandoffPolicyNotice ? h('p', { class: 'dialog-hint', role: 'status' }, t(state.autoHandoffPolicyNotice)) : null));
}

function quietPolicySection() {
  const browserTz = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
  })();
  const p = state.quietPolicy ?? {
    enabled: false,
    timeZone: browserTz,
    startHour: 22,
    endHour: 8,
    allowCriticalPush: true,
    allowCriticalWebhook: true,
    morningDigestEnabled: true,
  };
  const hours = Array.from({ length: 24 }, (_, idx) => idx);
  return h('section', { class: 'settings-section' },
    h('div', { class: 'section-heading' }, icon('bell'),
      h('div', null, h('h3', null, t('quietPolicyTitle')), h('p', { class: 'dialog-copy' }, t('quietPolicyHelp')))),
    h('form', { id: 'quiet-policy-form', class: 'model-form' },
      h('label', null,
        h('input', { type: 'checkbox', name: 'enabled', checked: p.enabled ? true : null, disabled: state.savingQuietPolicy ? true : null }),
        ' ', t('quietPolicyEnabled')),
      h('label', { for: 'quiet-policy-tz' }, t('quietPolicyTimeZone')),
      h('input', { id: 'quiet-policy-tz', name: 'timeZone', type: 'text', value: p.timeZone || browserTz, maxlength: 100, autocomplete: 'off', disabled: state.savingQuietPolicy ? true : null }),
      h('label', { for: 'quiet-policy-start' }, t('quietPolicyStartHour')),
      h('select', { id: 'quiet-policy-start', name: 'startHour', disabled: state.savingQuietPolicy ? true : null },
        hours.map((hr) => h('option', { value: String(hr), selected: hr === p.startHour ? true : null }, `${String(hr).padStart(2, '0')}:00`))),
      h('label', { for: 'quiet-policy-end' }, t('quietPolicyEndHour')),
      h('select', { id: 'quiet-policy-end', name: 'endHour', disabled: state.savingQuietPolicy ? true : null },
        hours.map((hr) => h('option', { value: String(hr), selected: hr === p.endHour ? true : null }, `${String(hr).padStart(2, '0')}:00`))),
      h('label', null,
        h('input', { type: 'checkbox', name: 'allowCriticalPush', checked: p.allowCriticalPush ? true : null, disabled: state.savingQuietPolicy ? true : null }),
        ' ', t('quietPolicyAllowCritPush')),
      h('label', null,
        h('input', { type: 'checkbox', name: 'allowCriticalWebhook', checked: p.allowCriticalWebhook ? true : null, disabled: state.savingQuietPolicy ? true : null }),
        ' ', t('quietPolicyAllowCritWebhook')),
      h('label', null,
        h('input', { type: 'checkbox', name: 'morningDigestEnabled', checked: p.morningDigestEnabled ? true : null, disabled: state.savingQuietPolicy ? true : null }),
        ' ', t('quietPolicyMorningDigest')),
      h('button', { type: 'submit', class: 'button', disabled: state.savingQuietPolicy ? true : null },
        t(state.savingQuietPolicy ? 'quietPolicySaving' : 'quietPolicySave')),
      state.quietPolicyNotice ? h('p', { class: 'dialog-hint', role: 'status' }, t(state.quietPolicyNotice)) : null));
}

function accountSection() {
  if (!state.settings) return [h('p', { class: 'dialog-copy' }, t(state.settingsError ? 'settingsLoadFailed' : 'settingsLoading')),
    state.settingsError ? h('button', { class: 'button', dataset: { action: 'retry-settings' } }, t('settingsRetry')) : null];
  const tabs = [
    { id: 'models', labelKey: 'settingsTabModels', iconName: 'sparkle' },
    { id: 'security', labelKey: 'settingsTabSecurity', iconName: 'shield' },
    { id: 'sharing', labelKey: 'settingsTabSharing', iconName: 'bell' },
    { id: 'automation', labelKey: 'settingsTabAutomation', iconName: 'repeat' },
  ];
  const activeTab = tabs.some((entry) => entry.id === state.settingsTab) ? state.settingsTab : 'models';
  const tabPanels = activeTab === 'models'
    ? [modelSection(), agentModelSection()]
    : activeTab === 'security'
      ? [securitySection()]
      : activeTab === 'sharing'
        ? [sharingSettingsSection(), pushSection(), quietPolicySection()]
        : [continuationSection(), autoHandoffSection()];
  return [
    h(
      'div',
      { class: 'settings-tabs', role: 'tablist', 'aria-label': t('accountTitle') },
      tabs.map((entry) =>
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            class: `cp-tab${activeTab === entry.id ? ' active' : ''}`,
            'aria-selected': String(activeTab === entry.id),
            dataset: { action: 'settings-tab', tab: entry.id, focus: `settings-tab:${entry.id}` },
          },
          icon(entry.iconName),
          t(entry.labelKey),
        ),
      ),
    ),
    ...tabPanels,
    h('div', { class: 'settings-footer' }, h('p', { class: 'dialog-hint' }, t('accountBody')),
      h('button', { type: 'button', class: 'button quiet', dataset: { action: 'sign-out' } }, t('signOut'))),
  ];
}

function providerSection() {
  const draft = state.modelDraft;
  const provider = state.settings.providers.find((entry) => entry.id === draft.provider);
  const models = state.dialog.importedModels ?? provider?.models ?? [];
  const known = models.some((entry) => entry.id === draft.modelId);
  const keyed = state.settings.keyedProviders.includes(draft.provider);
  const variants = provider?.info ? state.settings.providers.filter((entry) => entry.info?.family === provider.info.family) : [];
  const selectedModel = models.find((entry) => entry.id === draft.modelId);
  const declared = parseDeclaredLevels(draft.thinkingJson ?? '');
  const measured = state.dialog.acceptedThinkingLevels ?? measuredThinkingLevels(draft.provider, draft.modelId);
  const described = declared?.length ? declared : measured ?? null;
  const thinkingLevels = draft.provider === 'openai-compatible' ? (described ? ['auto', ...described] : [...ALL_THINKING_LEVELS]) : (selectedModel?.thinkingLevels ?? ['off']);
  const busy = state.dialog.saving || state.dialog.testing;
  const draftStatusKey = `modelDraft_${state.dialog.saveError?.status ?? 'verification_failed'}`;
  const link = (url, label) => {
    const safeHref = safeUrl(url);
    return safeHref ? h('a', { class: 'provider-link', href: safeHref, target: '_blank', rel: 'noopener noreferrer' }, label, icon('external')) : null;
  };
  const canMaskText = Boolean(globalThis.CSS?.supports?.('-webkit-text-security', 'disc'));
  const hideKey = !state.dialog.showKey;
  return h('form', { id: 'model-form', class: 'model-form provider-form', autocomplete: 'off' },
    h('div', { class: 'provider-intro' },
      h('p', { class: 'dialog-copy' }, t('providerConnectHelp')),
      provider?.info ? link(provider.info.consoleUrl, t('providerConsole')) : null),
    variants.length > 1 ? [
      h('span', { id: 'provider-variant-label', class: 'field-label' }, t('providerVariant')),
      h('div', { class: 'provider-variants', role: 'group', 'aria-labelledby': 'provider-variant-label' }, variants.map((entry) =>
        h('button', { type: 'button', class: 'provider-variant', 'aria-pressed': String(entry.id === draft.provider), disabled: busy, dataset: { action: 'provider-variant', provider: entry.id, focus: `variant:${entry.id}` } },
          [entry.info.plan ? t(`providerPlan_${entry.info.plan}`) : '', entry.info.region ? t(`providerRegion_${entry.info.region}`) : ''].filter(Boolean).join(' · '),
          state.settings.keyedProviders.includes(entry.id) ? h('span', { class: 'provider-saved-dot', title: t('providerSaved') }) : null))),
      h('p', { class: 'dialog-hint' }, t('providerVariantHelp')),
    ] : null,
    h('div', { class: 'provider-key-label' }, h('label', { for: 'model-key' }, t('modelKeyLabel')),
      provider?.info ? link(provider.info.keysUrl, t('providerGetKey')) : null),
    h('div', { class: 'key-input-row' },
      h('input', {
        id: 'model-key', name: 'provider-api-key',
        type: hideKey && !canMaskText ? 'password' : 'text',
        class: hideKey && canMaskText ? 'masked-secret' : null,
        autocomplete: canMaskText ? 'off' : 'new-password',
        autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
        'data-1p-ignore': 'true', 'data-lpignore': 'true', 'data-form-type': 'other',
        required: !keyed, placeholder: t(keyed ? 'modelKeyKeep' : 'modelKeyPlaceholder'), value: draft.apiKey, dataset: { focus: 'model-key' },
      }),
      h('button', { type: 'button', class: 'button quiet', dataset: { action: 'toggle-key' }, 'aria-pressed': String(Boolean(state.dialog.showKey)) }, t(state.dialog.showKey ? 'keyHide' : 'keyShow'))),
    h('p', { class: 'dialog-hint' }, t('modelHelp')),
    !provider?.id?.endsWith('-compatible') ? h('div', { class: 'provider-endpoint' }, h('span', null, t('providerEndpoint')),
      h('code', { id: 'provider-endpoint' }, draft.baseUrl.trim() || selectedModel?.baseUrl || t('providerEndpointUnknown'))) : null,
    h('label', { for: provider && !draft.customModel && (known || !draft.baseUrl) ? 'model-picker-trigger' : 'model-id-custom' }, t('modelIdLabel')),
    provider && !draft.customModel && (known || !draft.baseUrl) ? modelPicker([...models, { id: MODEL_CUSTOM, name: t('modelCustomOption') }], draft.modelId, (id) => {
      state.modelDraft.customModel = id === MODEL_CUSTOM;
      state.modelDraft.modelId = id === MODEL_CUSTOM ? '' : id;
      state.modelDraft.thinkingLevel = draft.provider === 'openai-compatible' ? 'auto' : thinkingAfterModelChange(models.find((entry) => entry.id === id), state.modelDraft.thinkingLevel);
      state.dialog.acceptedThinkingLevels = null;
      state.dialog.test = null;
      bumpDialog();
      $(id === MODEL_CUSTOM ? '#model-id-custom' : '#model-picker-trigger')?.focus();
    }) : [
      !provider ? [h('label', { for: 'model-provider-custom' }, t('modelProviderLabel')),
        h('input', { id: 'model-provider-custom', required: true, autocomplete: 'off', value: draft.provider })] : null,
      h('input', { id: 'model-id-custom', required: true, autocomplete: 'off', placeholder: t('modelIdLabel'), value: draft.modelId }),
      provider && !provider.id.endsWith('-compatible') ? h('button', { type: 'button', class: 'button quiet', dataset: { action: 'catalog-model' } }, t('setupBack')) : null,
    ],
    h('label', { for: 'model-base-url' }, t('modelBaseUrlLabel')),
    h('input', { id: 'model-base-url', type: 'url', autocomplete: 'url', required: draft.provider.endsWith('-compatible'), placeholder: t('modelBaseUrlPlaceholder'), value: draft.baseUrl }),
    draft.provider.endsWith('-compatible') ? [h('label', { for: 'model-api' }, t('modelApiLabel')),
      h('select', { id: 'model-api' }, [
        h('option', { value: 'openai-compatible', selected: draft.provider === 'openai-compatible' }, 'openai-completions'),
        h('option', { value: 'anthropic-compatible', selected: draft.provider === 'anthropic-compatible' }, 'anthropic-messages'),
      ])] : null,
    draft.provider.endsWith('-compatible') ? [h('label', { for: 'model-headers' }, t('modelHeadersLabel')),
      h('textarea', { id: 'model-headers', rows: 3, placeholder: '{"X-Custom-Header":"value"}' }, draft.headersJson ?? ''),
      h('p', { class: 'dialog-hint' }, t('modelHeadersHelp')),
      h('button', { type: 'button', class: 'button quiet', disabled: busy, dataset: { action: 'import-models' } }, state.dialog.importing ? t('modelImporting') : t('modelImport')),
      h('label', { for: 'model-levels-json' }, t('modelLevelsLabel')),
      h('textarea', { id: 'model-levels-json', rows: 3, spellcheck: 'false', placeholder: '{"thinkingLevels":["minimal","low","medium","high"]}' }, draft.thinkingJson ?? ''),
      declared === undefined ? h('p', { class: 'dialog-error' }, t('modelLevelsInvalid')) : h('p', { class: 'dialog-hint' }, t('modelLevelsHelp'))] : null,
    state.dialog.importError ? h('p', { class: 'dialog-error' }, t('modelImportFailed')) : null,
    provider && (selectedModel || draft.provider === 'openai-compatible') ? [h('label', { for: 'provider-thinking-picker-trigger' }, t('thinkingTitle')),
      modelPicker(thinkingLevels.map((level) => ({ id: level, name: t(`thinking_${level}`) })), thinkingLevels.includes(draft.thinkingLevel) ? draft.thinkingLevel : thinkingLevels[0], (level) => {
        state.modelDraft.thinkingLevel = level;
        state.dialog.test = null;
        bumpDialog();
        $('#provider-thinking-picker-trigger').focus();
      }, { name: 'provider-thinking', searchable: false, label: t('thinkingTitle'), disabled: busy || thinkingLevels.length < 2 }),
      draft.provider === 'openai-compatible' && !described ? h('p', { class: 'dialog-hint' }, t('thinkingUnverified')) : null,
      h('p', { class: 'dialog-hint' }, t('thinkingHelp')),
    ] : null,
    provider && !known && !draft.baseUrl && !draft.customModel ? h('p', { class: 'dialog-hint' }, t('modelChooseKnown')) : null,
    h('div', { class: 'connection-test' },
      h('button', { type: 'button', class: 'button', disabled: busy, dataset: { action: 'test-model' } }, t(state.dialog.testing ? 'modelTesting' : 'modelTest')),
      h('p', { class: 'dialog-hint' }, t(draft.provider === 'openai-compatible' ? 'modelTestProbeHelp' : 'modelTestHelp', { model: draft.modelId }))),
    h('label', { class: 'dialog-check' }, [
      h('input', { id: 'model-auto-test', type: 'checkbox', checked: state.dialog.autoTest !== false }),
      h('span', null, t('modelAutoTestLabel'))]),
    h('p', { id: 'model-test-result', class: `connection-result${state.dialog.test?.ok ? ' success' : ' dialog-error'}`, role: 'status', 'aria-live': 'polite' },
      state.dialog.test ? t(state.dialog.test.ok ? 'modelTestSuccess' : `modelTest_${state.dialog.test.error}`) : ''),
    state.dialog.saveError === true ? h('p', { class: 'dialog-error', role: 'alert' }, t('modelSaveFailed'))
      : state.dialog.saveError ? h('p', { class: 'dialog-error', role: 'alert' }, `${t(draftStatusKey)}${state.dialog.saveError.testError ? ` · ${t(modelRejectionKey(state.dialog.saveError.testError))}` : ''}`)
      : null,
    h('div', { class: 'provider-footer' },
      h('button', { type: 'button', class: 'button quiet', dataset: { action: 'close-dialog' } }, t('actionCancel')),
      h('button', { type: 'submit', class: 'button primary', disabled: busy }, t(state.dialog.saving ? 'modelSaving' : state.dialog.autoTest === false ? 'modelSaveDraft' : 'modelSave'))));
}

function selectProviderVariant(provider) {
  const current = state.settings.model;
  state.modelDraft = current?.provider === provider
    ? { provider, modelId: current.modelId, baseUrl: current.baseUrl ?? '', apiKey: '', thinkingJson: savedThinkingJson(provider, current.modelId) }
    : { provider, modelId: modelAfterProviderChange(state.settings.providers, provider, state.modelDraft.modelId) ?? '', baseUrl: '', apiKey: '', thinkingJson: '' };
  const selected = state.settings.providers.find((entry) => entry.id === provider)?.models.find((entry) => entry.id === state.modelDraft.modelId);
  state.modelDraft.customModel = provider.endsWith('-compatible') || Boolean(current?.provider === provider && !selected);
  state.modelDraft.thinkingLevel = provider === 'openai-compatible' ? (current?.provider === provider ? current.thinkingLevel : 'auto') : provider.endsWith('-compatible') ? 'off' : thinkingAfterModelChange(selected, current?.thinkingLevel);
  state.dialog.test = null;
  state.dialog.acceptedThinkingLevels = null;
  state.dialog.saveError = false;
  state.dialog.showKey = false;
  bumpDialog();
}

function draftHeaders() {
  const raw = state.modelDraft?.headersJson?.trim();
  if (!raw) return undefined;
  try {
    const headers = JSON.parse(raw);
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) throw new Error();
    return headers;
  } catch { toast(t('modelHeadersInvalid')); return null; }
}

async function importModels() {
  const dialog = state.dialog;
  const draft = state.modelDraft;
  if (!draft || dialog?.importing || !draft.baseUrl.trim()) return;
  const headers = draftHeaders();
  if (headers === null) return;
  dialog.importing = true;
  dialog.importError = false;
  bumpDialog();
  try {
    const { status, data } = await request('/app/api/settings/model/import', {
      provider: draft.provider, modelId: draft.modelId || 'import', baseUrl: draft.baseUrl.trim(),
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      ...(headers ? { headers } : {}),
    });
    if (state.dialog !== dialog) return;
    if (status !== 200 || !Array.isArray(data?.models) || !data.models.length) throw new Error('import failed');
    dialog.importedModels = data.models;
    draft.modelId = data.models[0].id;
    draft.customModel = false;
    draft.thinkingLevel = draft.provider === 'openai-compatible' ? 'auto' : 'off';
    dialog.test = null;
  } catch { if (state.dialog === dialog) dialog.importError = true; }
  finally { dialog.importing = false; if (state.dialog === dialog) bumpDialog(); }
}

async function testModel() {
  const dialog = state.dialog;
  if (!state.modelDraft || dialog.testing || dialog.saving || !$('#model-form').reportValidity()) return;
  const headers = draftHeaders();
  if (headers === null) return;
  const draft = Object.fromEntries(Object.entries(state.modelDraft).filter(([key]) => key !== 'customModel' && key !== 'headersJson').map(([key, value]) => [key, value.trim()]));
  if (headers) draft.headers = headers;
  const signature = JSON.stringify(state.modelDraft);
  dialog.testing = true;
  dialog.test = null;
  bumpDialog();
  try {
    const { status, data } = await request('/app/api/settings/model/test', draft);
    if (state.dialog === dialog && JSON.stringify(state.modelDraft) === signature) {
      dialog.test = status === 200 ? data : { ok: false, error: 'provider_error' };
      if (dialog.test.ok) {
        dialog.acceptedThinkingLevels = data.acceptedThinkingLevels ?? null;
        if (draft.provider === 'openai-compatible' && !['auto', ...(data.acceptedThinkingLevels ?? [])].includes(draft.thinkingLevel)) draft.thinkingLevel = 'auto';
        await loadSettings();
      }
    }
  } catch {
    if (state.dialog === dialog && JSON.stringify(state.modelDraft) === signature) dialog.test = { ok: false, error: 'provider_error' };
  } finally {
    dialog.testing = false;
    if (state.dialog === dialog) bumpDialog();
  }
}

function openProvider(id) {
  state.revealedApiToken = null;
  const current = state.settings.model;
  const provider = id === MODEL_CUSTOM ? '' : id;
  state.modelDraft = current?.provider === provider
    ? { provider, modelId: current.modelId, baseUrl: current.baseUrl ?? '', apiKey: '', thinkingJson: savedThinkingJson(provider, current.modelId) }
    : { provider, modelId: modelAfterProviderChange(state.settings.providers, provider, '') ?? '', baseUrl: '', apiKey: '', thinkingJson: '' };
  state.dialog = { type: 'provider', rev: 0, returnTo: state.onboarding ? null : 'account', returnFocus: `provider:${id === MODEL_CUSTOM ? 'custom' : state.settings.providers.find((entry) => entry.id === id)?.info?.family ?? id}` };
  const selected = state.settings.providers.find((entry) => entry.id === provider)?.models.find((entry) => entry.id === state.modelDraft.modelId);
  state.modelDraft.customModel = provider.endsWith('-compatible') || Boolean(current?.provider === provider && !selected);
  state.modelDraft.thinkingLevel = provider === 'openai-compatible' ? (current?.provider === provider ? current.thinkingLevel : 'auto') : provider.endsWith('-compatible') ? 'off' : thinkingAfterModelChange(selected, current?.thinkingLevel);
  state.dialog.initialDraft = serializeModelDraft(state.modelDraft);
  renderDialog();
  $('#model-key').focus();
}

function renderOnboarding() {
  const page = $('#onboarding');
  const active = !state.setupChecked || state.onboarding !== null;
  if (active) releaseDetailsOverlay({ restoreFocus: false });
  page.hidden = !active;
  const wasHidden = $('#workspace').hidden;
  $('#workspace').hidden = active;
  if (!active) {
    if (wasHidden && state.snapshot) {
      drawn.delete('feed');
      renderFeed(true);
      resizeInput();
    }
    return;
  }
  redraw('onboarding', [getLocale(), state.setupChecked, state.settingsError, state.onboarding, state.settings], () => {
    preservingFocus(page, () => {
      const security = state.onboarding?.step === 'security';
      page.replaceChildren(
        h('header', { class: 'onboarding-header' },
          h('div', { class: 'brand' }, h('img', { class: 'brand-mark', src: '/brand/otto.svg', width: 32, height: 32, alt: '' }), h('span', { class: 'brand-word' }, 'Otto')),
          h('div', { class: 'language-switch' }, ['en', 'zh'].map((locale) => h('button', { type: 'button', dataset: { locale }, 'aria-pressed': String(getLocale() === locale) }, locale === 'en' ? 'EN' : '中文')))),
        h('div', { class: 'onboarding-content' },
          !state.setupChecked ? [h('h1', null, t(state.settingsError ? 'settingsLoadFailed' : 'settingsLoading')),
            state.settingsError ? h('button', { class: 'button primary', dataset: { action: 'retry-settings' } }, t('settingsRetry')) : null] : [
            h('ol', { class: 'setup-steps', 'aria-label': t('setupSteps') },
              h('li', { class: security ? 'is-complete' : 'is-current', 'aria-current': security ? null : 'step' }, h('span', null, security ? icon('check') : '1'), t('setupStepModel')),
              h('li', { class: security ? 'is-current' : '', 'aria-current': security ? 'step' : null }, h('span', null, '2'), t('setupStepSecurity'))),
            h('h1', { id: 'setup-title', tabindex: '-1' }, t(security ? 'setupSecurityTitle' : 'setupWelcome')),
            h('p', { class: 'onboarding-intro' }, t(security ? 'setupSecurityBody' : 'setupWelcomeBody')),
            security ? securitySection() : modelSection(),
            h('footer', { class: 'onboarding-footer' },
              security ? h('button', { class: 'button quiet', disabled: state.onboarding.passkeyAdd === 'creating', dataset: { action: 'setup-back' } }, t('setupBack')) : h('p', { class: 'dialog-hint' }, t('setupKeyRequired')),
              security ? h('button', { class: `button${state.settings.passkeys.length ? ' primary' : ' quiet'}`, disabled: state.onboarding.passkeyAdd === 'creating', dataset: { action: 'setup-finish' } }, t(state.settings.passkeys.length ? 'setupFinish' : 'setupSkip'))
                : state.settings.model?.apiKey ? h('button', { class: 'button primary', dataset: { action: 'setup-next' } }, t('setupContinue')) : null)]));
    });
  });
}

function setSetupStep(step) {
  if (state.onboarding?.passkeyAdd === 'creating') return;
  state.onboarding = { step, passkeyAdd: null, confirm: null };
  renderOnboarding();
  $('#setup-title')?.focus();
}

function finishSetup() {
  if (!state.settings?.model?.apiKey || state.onboarding?.passkeyAdd === 'creating') return;
  try { localStorage.setItem('otto.setup.securitySkipped', 'true'); } catch { /* Storage may be unavailable. */ }
  state.onboarding = null;
  const type = state.initialDialog;
  state.initialDialog = null;
  renderAll();
  if (type) openDialog(type);
  else $('#message-input').focus();
}

function openSubtopicDialog(mode = 'create', thread = null) {
  const prefilledProject = mode === 'edit'
    ? (thread?.projectId ?? '')
    : (activeProjectLens()?.projectId ?? '');
  state.subtopicDraft = {
    mode,
    threadId: thread?.id ?? null,
    title: thread?.title ?? '',
    goal: thread?.goal ?? '',
    projectId: prefilledProject,
    initialProjectId: prefilledProject,
    pinnedRepoId: thread?.pinnedRepoId ?? '',
    firstMessage: '',
    saving: false,
    error: null,
  };
  state.dialog = { type: 'subtopic', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
  drawn.delete('dialog');
  renderDialog();
  requestAnimationFrame(() => document.getElementById('subtopic-title-input')?.focus());
}

async function saveSubtopic() {
  const draft = state.subtopicDraft;
  if (!draft || draft.saving || !draft.title.trim()) return;
  const isEdit = draft.mode === 'edit' && draft.threadId;
  const openingRaw = !isEdit ? draft.firstMessage.trim() : '';
  if (openingRaw && isSideAskInput(openingRaw) && !extractSideAskQuestion(openingRaw)) {
    draft.error = t('sideAskNeedsQuestion');
    bumpDialog();
    return;
  }
  draft.saving = true;
  draft.error = null;
  bumpDialog();
  try {
    const body = {
      id: uuid(),
      title: draft.title.trim(),
      goal: draft.goal.trim() || null,
      pinnedRepoId: draft.pinnedRepoId || null,
      ...(isEdit
        ? (draft.projectId !== draft.initialProjectId ? { projectId: draft.projectId || null } : {})
        : (draft.projectId ? { projectId: draft.projectId } : {})),
    };
    const { status, data } = isEdit
      ? await request(`/app/api/threads/${encodeURIComponent(draft.threadId)}`, body, 'PATCH')
      : await request('/app/api/threads', body);
    if ((status === 200 || status === 201) && data?.thread?.id) {
      const createdId = data.thread.id;
      state.subtopicDraft = null;
      closeDialog();
      await refresh();
      select(createdId);
      toast(t(isEdit ? 'subtopicSaved' : 'subtopicCreated'));
      if (openingRaw) {
        if (isSideAskInput(openingRaw)) {
          void postSideAsk(openingRaw, createdId);
        } else {
          const entry = { id: uuid(), text: openingRaw, threadId: createdId, replyTo: null, at: Date.now(), status: 'sending' };
          state.pending.set(entry.id, entry);
          void postMessage(entry);
        }
      }
      return;
    }
    draft.error = t('subtopicFailed');
  } catch {
    draft.error = t('subtopicFailed');
  } finally {
    if (state.subtopicDraft === draft) {
      draft.saving = false;
      bumpDialog();
    }
  }
}

function dialogContent() {
  const snapshot = state.snapshot;
  if (state.dialog.type === 'subtopic') {
    return {
      title: state.subtopicDraft?.mode === 'edit' ? t('editSubtopicTitle') : t('newSubtopicTitle'),
      body: renderSubtopicSection(state.subtopicDraft, snapshot?.machines, saveSubtopic, snapshot?.projects ?? [], () => bumpDialog()),
    };
  }
  if (state.dialog.type === 'artifact-share' && state.artifactShareModal) {
    return {
      title: t('artifactShareDialogTitle'),
      body: renderArtifactShareDialog({
        request,
        inboxes: state.artifactShareModal.inboxes ??= new Map(),
        artifact: state.artifactShareModal.artifact,
        shares: state.artifactShareModal.shares,
        loading: Boolean(state.artifactShareModal.loading),
        loadError: Boolean(state.artifactShareModal.loadError),
        draft: state.artifactShareModal.draft,
        flagged: state.artifactShareModal.flagged,
        busy: state.artifactShareBusy,
        confirmRevokeId: state.confirmRevokeShareId,
        showAllShares: Boolean(state.artifactShareModal.showAllShares),
        onDraftChange: (patch) => {
          if (!state.artifactShareModal) return;
          state.artifactShareModal.draft = { ...state.artifactShareModal.draft, ...patch };
          const flagged = state.artifactShareModal.flagged;
          state.artifactShareModal.flagged = null;
          if (flagged || 'includeAssets' in patch || 'excludedRelKeys' in patch) bumpDialog();
        },
        formatAgo: ago,
        formatDate: (ts) => new Date(ts).toLocaleDateString(localeTag()),
      }),
    };
  }
  if (state.dialog.type === 'provider') {
    const provider = state.settings.providers.find((entry) => entry.id === state.modelDraft.provider);
    return { title: provider?.info?.familyName || provider?.name || state.modelDraft.provider || t('modelCustomOption'), body: providerSection() };
  }
  if (state.dialog.type === 'directory') return { title: t('directoryPickerTitle'), body: directoryPicker() };
  if (state.dialog.type === 'machines') {
    const summary = summarize(snapshot);
    return {
      title: t('machines'),
      body: [
        h('p', { class: 'dialog-copy' }, t('machineSummary', { online: summary.machinesOnline, total: summary.machinesTotal, running: summary.running })),
        snapshot.machines.map(machineCard),
        pairingSection(),
      ],
    };
  }
  if (state.dialog.type === 'scope') {
    const scopeRoles = (snapshot.roles ?? []).filter((r) => r.status !== 'archived');
    return {
      title: t('scopeNotice'),
      body: [
        h('button', { type: 'button', class: `scope-option${!state.selected && !state.selectedRole ? ' selected' : ''}`, dataset: { select: 'all' } }, icon('route'), h('span', null, t('autoRoute'), h('small', null, t('routeHelp'))), !state.selected && !state.selectedRole ? icon('check') : null),
        scopeRoles.map((role) => h('button', { type: 'button', class: `scope-option${state.selectedRole === role.roleId ? ' selected' : ''}`, dataset: { selectRole: role.roleId } },
          icon('sparkle'), h('span', null, role.name, h('small', null, `@${role.slug}`)), state.selectedRole === role.roleId ? icon('check') : null)),
        snapshot.threads.map((entry) => h('button', { type: 'button', class: `scope-option${state.selected === entry.id ? ' selected' : ''}`, dataset: { select: entry.id } },
          icon('layers'), h('span', null, entry.title, h('small', null, `${entry.repos.join(', ')}${entry.repos.length ? ' · ' : ''}${stateLabel(entry.state)}`)), state.selected === entry.id ? icon('check') : null)),
      ],
    };
  }
  if (state.dialog.type === 'role-archive') {
    const role = roleById(state.roleArchiveDraft?.roleId);
    return {
      title: t('roleArchiveDialogTitle'),
      body: role && state.roleArchiveDraft
        ? renderRoleArchiveDialog({
          role,
          roles: snapshot?.roles ?? [],
          draft: state.roleArchiveDraft,
          onChange: (patch) => {
            Object.assign(state.roleArchiveDraft, patch);
            bumpDialog();
          },
          onConfirm: () => void confirmRoleArchive(),
          onCancel: () => {
            state.roleArchiveDraft = null;
            closeDialog();
          },
        })
        : null,
    };
  }
  if (state.dialog.type === 'archive-confirm') return { title: t('archiveConfirmTitle'), body: archiveConfirmSection() };
  if (state.dialog.type === 'artifact-preview') {
    const aid = state.dialog.artifactId;
    const cid = state.dialog.cardId ?? null;
    const matchedArt = (snapshot?.threads ?? []).flatMap((th) => th.artifacts ?? []).find((a) => a.id === aid) ?? null;
    const matchedMsg = cid
      ? (snapshot?.messages?.find((m) => m.id === cid) ?? snapshot?.attention?.find((a) => a.id === cid) ?? null)
      : null;
    const matchedCard = matchedMsg ? (matchedMsg.card ?? matchedMsg) : null;
    const title = matchedArt?.summary || (matchedCard ? cardTitle(matchedCard) : '') || aid;
    return {
      title: t('artifactDialogTitle', { title }),
      body: artifactFrames.renderSandboxedFrameBox({
        h,
        icon,
        artifactId: aid,
        cardId: cid,
        htmlDecision: matchedMsg?.htmlDecision ?? null,
        title,
        inDialog: true,
      }),
    };
  }
  if (state.dialog.type === 'control-plane') {
    return { title: t('controlPlaneTitle'), body: controlPlane.render(snapshot?.controlPlaneSummary) };
  }
  if (state.dialog.type === 'checkpoint') {
    return { title: checkpointModal.title(), body: checkpointModal.render() };
  }
  if (state.dialog.type === 'pr-diagnosis') {
    return { title: prDiagnosisModal.title(), body: prDiagnosisModal.render() };
  }
  if (state.dialog.type === 'search') {
    return { title: searchPalette.title(), body: searchPalette.render() };
  }
  return { title: t('accountTitle'), body: accountSection() };
}

function fillThreadComposer(threadId, promptText) {
  if (state.dialog) state.dialog.returnTo = null;
  closeDialog();
  select(threadId);
  const input = $('#message-input');
  input.value = promptText;
  state.drafts.set(scopeKey(), promptText);
  $('#send-button').disabled = !promptText.trim();
  resizeInput();
  input.focus();
}

function openPrDiagnosisDialog(watchId, opts = {}) {
  const returnTo = opts.fromControlPlane && state.dialog?.type === 'control-plane' ? 'control-plane' : null;
  state.dialog = { type: 'pr-diagnosis', rev: 0, pairing: null, confirm: null, passkeyAdd: null, ...(returnTo ? { returnTo } : {}) };
  drawn.delete('dialog');
  prDiagnosisModal.open(watchId, opts);
  renderDialog();
}

const prDiagnosisModal = createPrDiagnosisModal({
  isFrozen: id => threadById(id)?.frozen,
  request: (path, body) => request(path, body),
  uuid,
  toast,
  bump: () => bumpDialog(),
  fillContinuation: fillThreadComposer,
});

const controlPlane = createControlPlane({
  request: (path, body, method, signal) => request(path, body, method, signal),
  uuid,
  toast,
  bump: () => bumpDialog(),
  refreshWorkspace: () => refresh(),
  getMachines: () => state.snapshot?.machines ?? [],
  openThread: async (threadId, archived = false) => {
    if (archived && !state.showArchived) {
      state.showArchived = true;
      renderSidebar();
      await refresh();
    }
    closeDialog();
    select(threadId);
  },
  openRole: (roleId) => {
    closeDialog();
    go({ role: roleId });
  },
  openProjectLens: (slug) => {
    closeDialog();
    setProjectFilter(slug);
  },
  openPrDiagnosis: (watchId, opts) => openPrDiagnosisDialog(watchId, opts),
  getSnapshot: () => state.snapshot,
  fillInspectionDraft: (id, text) => {
    const prior = state.drafts.get(id ?? 'all');
    fillThreadComposer(id, prior?.trim() ? prior + '\n' + text : text);
  },
  prefillPrFix: (watchId, opts) => prDiagnosisModal.prefillQuickFix(watchId, opts),
  serverNow,
});

const accountSlots = createAccountSlotsController({
  request: (path, body, method, signal) => request(path, body, method, signal),
  uuid,
  toast,
  bumpDialog: () => bumpDialog(),
  renderContext: () => renderContext(),
  refresh: () => refresh(),
  serverNow: () => serverNow(),
});

const artifactFrames = createArtifactFrameController({
  request: (path, body, method, signal) => request(path, body, method, signal),
  state,
  t,
  getLocale,
  onWarning: (msg) => toast(msg),
  onFrameStateChange: (artifactId) => {
    if (state.snapshot) {
      renderFeed(false);
      renderContext();
    }
    if (state.dialog?.type === 'artifact-preview' && (!artifactId || state.dialog.artifactId === artifactId)) {
      bumpDialog();
    }
  },
  now: () => serverNow(),
});

const checkpointModal = createCheckpointModal({
  request: (path, body) => request(path, body),
  uuid,
  toast,
  bump: () => bumpDialog(),
  refreshWorkspace: () => refresh(),
  openSkillCatalog: (deviceId, repoId) => {
    state.dialog = { type: 'control-plane', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
    drawn.delete('dialog');
    controlPlane.open('skills', { deviceId, repoId });
    renderDialog();
  },
  fillContinuation: fillThreadComposer,
});

const searchPalette = createSearchPalette({
  fetchSearch: (path, signal) => fetchSearch(path, signal),
  getSnapshot: () => state.snapshot,
  getSelectedThread: () => (state.selected ? threadById(state.selected) : null),
  bump: () => bumpDialog(),
  activateHit: (hit) => void activateSearchHit(hit),
  close: () => closeDialog(),
  serverNow,
});

function openSearchPalette() {
  if (!state.snapshot || state.onboarding || state.fatal) return;
  if (isDialogBusy()) return;
  releaseDetailsOverlay({ restoreFocus: false });
  discardDialogDrafts();
  state.modelDraft = null;
  state.revealedApiToken = null;
  state.confirmRevokeApiTokenId = null;
  state.confirmRevokeShareId = null;
  state.artifactShareModal = null;
  state.autoShareDraft = null;
  state.autoShareShowAll = false;
  state.dialog = { type: 'search', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
  drawn.delete('dialog');
  searchPalette.open();
  renderDialog();
  searchPalette.focusInput();
}

function flashElement(target) {
  if (!target) return;
  target.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
  target.classList.remove('flash');
  void target.offsetWidth;
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 1600);
}

async function activateSearchHit(hit) {
  if (!hit || typeof hit !== 'object') return;
  if (hit.threadArchived && !state.showArchived) {
    state.showArchived = true;
    renderSidebar();
    await refresh();
  }
  if (hit.kind === 'thread') {
    const targetThreadId = hit.anchor?.threadId ?? hit.threadId;
    closeDialog();
    state.historySlice = null;
    if (targetThreadId) select(targetThreadId);
    return;
  }
  if (hit.kind === 'message') {
    const messageId = hit.anchor?.messageId;
    if (!messageId) return;
    const targetThreadId = hit.threadId ?? null;
    const inSnapshot = Boolean(state.snapshot?.messages?.some((entry) => entry.id === messageId));
    if (inSnapshot) {
      closeDialog();
      state.historySlice = null;
      go({ thread: targetThreadId });
      drawn.delete('feed');
      renderFeed(false);
      requestAnimationFrame(() => flashElement(document.getElementById(messageId)));
      return;
    }
    const params = new URLSearchParams({ messageId, limit: '30' });
    if (targetThreadId) params.set('threadId', targetThreadId);
    const { status, data } = await request(`/app/api/messages/around?${params.toString()}`);
    closeDialog();
    if (status === 200 && data && Array.isArray(data.messages) && data.messages.length > 0) {
      go({ thread: targetThreadId });
      state.historySlice = {
        anchorId: data.anchorId ?? messageId,
        threadId: targetThreadId,
        messages: data.messages,
        hasOlder: Boolean(data.hasOlder),
        hasNewer: Boolean(data.hasNewer),
      };
      drawn.delete('feed');
      renderFeed(false);
      requestAnimationFrame(() => flashElement(document.getElementById(data.anchorId ?? messageId)));
    } else {
      go({ thread: targetThreadId });
      toast(t('historySliceNotFound'));
    }
    return;
  }
  if (hit.kind === 'report') {
    closeDialog();
    state.historySlice = null;
    if (hit.threadId) go({ thread: hit.threadId });
    openDetails();
    drawn.delete('context');
    renderContext();
    requestAnimationFrame(() => {
      const panel = $('#context-panel');
      const target = (hit.anchor?.timelineId != null
        ? panel?.querySelector(`[data-timeline-id="${CSS.escape(String(hit.anchor.timelineId))}"]`)
        : null)
        ?? (hit.anchor?.workerId
          ? panel?.querySelector(`[data-worker-card="${CSS.escape(String(hit.anchor.workerId))}"]`)
          : null);
      flashElement(target);
    });
    return;
  }
  if (hit.kind === 'pr_watch') {
    if (!hit.anchor?.watchId) return;
    openPrDiagnosisDialog(hit.anchor.watchId, {
      head: hit.anchor.head ?? null,
      threadId: hit.threadId ?? null,
      url: hit.anchor.url ?? null,
    });
    return;
  }
  if (hit.kind === 'memory') {
    if (!hit.anchor?.noteId) return;
    state.dialog = { type: 'control-plane', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
    drawn.delete('dialog');
    controlPlane.open('memory', {
      noteId: hit.anchor.noteId,
      layer: hit.anchor.layer === 'archive' ? 'archive' : 'active',
      q: hit.query ?? '',
    });
    renderDialog();
  }
}

/** Rebuilds the open dialog only when what it shows changed, so a typed key or a selected command survives a refresh. */
function renderDialog() {
  if (!state.dialog) return;
  const { type, rev = 0, pairing = null, confirm = null } = state.dialog;
  const snapshot = state.snapshot;
  const signature = [type, rev, getLocale(), pairing, confirm,
    type === 'machines' ? [state.settings?.localAgentModels, state.savingAgentModel, state.refreshingAgentModels, state.agentModelNotice, accountSlots.dialogSignature(), snapshot.machines, snapshot.threads.map((entry) => [entry.id, entry.state, entry.workers.map((worker) => [worker.state, worker.machine])]), minuteBucket()] : null,
    type === 'directory' ? snapshot.machines : null,
    type === 'scope' ? [state.selected, state.selectedRole, (snapshot.roles ?? []).map((r) => [r.roleId, r.slug, r.name, r.status]), snapshot.threads.map((entry) => [entry.id, entry.title, entry.state, entry.repos])] : null,
    type === 'diff' ? [state.diffRev, state.dialog.workerId] : null,
    type === 'artifact-preview' ? [state.dialog.artifactId, state.artifactFrameRevs.get(state.dialog.artifactId) ?? 0] : null,
    type === 'control-plane' ? [controlPlane.signature(), snapshot?.intentWatches, snapshot?.ownerFindings, snapshot?.controlPlaneSummary, (snapshot?.machines ?? []).map((m) => [m.id, m.online, m.draining, m.slots, m.repoPolicies]), minuteBucket()] : null,
    type === 'checkpoint' ? [checkpointModal.signature()] : null,
    type === 'pr-diagnosis' ? [prDiagnosisModal.signature()] : null,
    type === 'search' ? [searchPalette.signature(), snapshot?.threads?.length ?? 0] : null,
    type === 'archive-confirm' ? [state.dialog.threadId, state.dialog.unmergedWorkers, [...state.archivingThreads]] : null,
    type === 'role-archive' ? [state.roleArchiveDraft?.roleId, state.roleArchiveDraft?.successorRoleId, state.roleArchiveDraft?.needsExpand, state.roleArchiveDraft?.expandScope, state.roleArchiveDraft?.saving, state.roleArchiveDraft?.error] : null,
    type === 'subtopic' ? [state.subtopicDraft?.mode, state.subtopicDraft?.threadId, state.subtopicDraft?.saving, state.subtopicDraft?.error, availableReposForPicker(snapshot?.machines)] : null,
    type === 'artifact-share' ? [state.artifactShareModal?.artifact?.id, state.artifactShareModal?.shares, state.artifactShareModal?.loading, state.artifactShareModal?.loadError, state.artifactShareModal?.showAllShares, state.artifactShareModal?.flagged, state.artifactShareBusy, state.confirmRevokeShareId] : null,
    type === 'account' ? [state.settingsTab, state.settings, state.apiTokens, state.apiTokenBusy, state.apiTokensLoadError, state.apiTokensShowInactive, state.confirmRevokeApiTokenId, state.revealedApiToken, state.autoSharePolicy, state.autoShareDraft, state.autoShareLoadError, state.autoShareShowAll, state.activeAutoShareCount, state.artifactShares, state.artifactShareBusy, state.confirmRevokeShareId, state.dialog.passkeyAdd, state.changingModel, working(), state.modelDraftNotice, state.savingAgentModel, state.refreshingAgentModels, state.agentModelNotice, state.autoHandoffPolicy, state.autoHandoffDraft, state.savingAutoHandoffPolicy, state.autoHandoffPolicyNotice, state.snapshot?.continuationPolicy, state.snapshot?.autoHandoffPolicy, state.snapshot?.machines.map(machine => [machine.id, machine.online, machine.draining])] : null];
  if (type !== 'account' && state.revealedApiToken) state.revealedApiToken = null;
  redraw('dialog', signature, () => {
    const bodyNode = $('#dialog-body');
    const sameType = state.dialog.renderedType === type;
    const bodyTop = sameType ? bodyNode.scrollTop : 0;
    const paneTop = sameType ? (bodyNode.querySelector('.cp-pane')?.scrollTop ?? 0) : 0;
    const { title, body } = dialogContent();
    $('#dialog').classList.toggle('settings-dialog', type === 'account');
    $('#dialog').classList.toggle('directory-dialog', type === 'directory');
    $('#dialog').classList.toggle('diff-dialog', type === 'diff' || type === 'artifact-preview');
    $('#dialog').classList.toggle('search-dialog', type === 'search');
    $('#dialog').classList.toggle('control-dialog', type === 'control-plane' || type === 'checkpoint' || type === 'pr-diagnosis');
    $('#dialog-title').replaceChildren(...(type === 'provider' ? [providerIcon(state.modelDraft.provider), document.createTextNode(title)] : [document.createTextNode(title)]));
    preservingFocus(bodyNode, () => bodyNode.replaceChildren(...[body].flat(Infinity).filter(Boolean)));
    state.dialog.renderedType = type;
    if (sameType) {
      bodyNode.scrollTop = bodyTop;
      const nextPane = bodyNode.querySelector('.cp-pane');
      if (nextPane) nextPane.scrollTop = paneTop;
    }
  });
  syncDialogDismissPolicy();
  if (!$('#dialog').open) {
    $('#dialog').showModal();
    syncToastTopLayer();
    if (type === 'search') searchPalette.focusInput();
    else if (type === 'control-plane') $('#dialog [role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
  }
}

/** A local change to the dialog's own state (a pairing command arrived, a confirmation opened). */
function bumpDialog() {
  renderOnboarding();
  if (!state.dialog) return;
  state.dialog.rev = (state.dialog.rev ?? 0) + 1;
  renderDialog();
}

function openDialog(type) {
  if (type === 'search') return openSearchPalette();
  state.dialog = { type, rev: 0, pairing: null, confirm: null, passkeyAdd: null };
  state.modelDraftNotice = null;
  state.pushNotice = null; // a fresh visit shows the current state, not the last attempt's result
  state.autoHandoffPolicyNotice = null;
  state.autoHandoffDraft = null;
  state.autoShareDraft = null;
  state.autoShareShowAll = false;
  state.revealedApiToken = null;
  state.confirmRevokeApiTokenId = null;
  state.confirmRevokeShareId = null;
  if (type !== 'artifact-share') state.artifactShareModal = null;
  drawn.delete('dialog');
  if (type === 'account' || type === 'machines') void loadSettings();
  if (type === 'control-plane') controlPlane.open();
  renderDialog();
  if (type === 'machines') {
    for (const [deviceId, form] of state.directoryForms) {
      if (form.state === 'pending') void runDirectoryRegistration(deviceId, form);
    }
  }
}

function isDialogBusy() {
  if (!state.dialog) return false;
  return Boolean(
    state.dialog.saving
    || state.dialog.testing
    || state.dialog.importing
    || securityState()?.passkeyAdd === 'creating'
    || state.savingAgentModel
    || state.refreshingAgentModels
    || state.savingAutoHandoffPolicy
    || state.apiTokenBusy
    || state.artifactShareBusy
    || (state.dialog.type === 'archive-confirm' && state.archivingThreads.has(state.dialog.threadId))
    || (state.dialog.type === 'role-archive' && Boolean(state.roleArchiveDraft?.saving))
    || (state.dialog.type === 'machines' && accountSlots.isBusy())
    || (state.dialog.type === 'control-plane' && controlPlane.isBusy())
    || (state.dialog.type === 'checkpoint' && checkpointModal.isBusy())
    || [...state.directoryForms.values()].some((form) => form.state === 'pending'),
  );
}

function hasUnsavedDialogDraft() {
  if (!state.dialog) return false;
  switch (state.dialog.type) {
    case 'provider':
      return hasModelDraftChanges(state.dialog.initialDraft, state.modelDraft);
    case 'account':
      return Boolean(state.passkeyLabelDraft.trim()) || Boolean(state.revealedApiToken);
    case 'directory': {
      if (!state.dialog.manual) return false;
      const form = state.directoryForms.get(state.dialog.deviceId);
      return Boolean(form?.path?.trim()) && form.path !== (state.dialog.initialManualPath ?? '');
    }
    case 'machines':
      return accountSlots.hasUnsavedDrafts()
        || [...state.directoryForms.values()].some((form) => (form.state === 'editing' || form.state === 'failed') && Boolean(form.path?.trim()));
    case 'control-plane':
      return controlPlane.hasUnsavedChanges();
    case 'checkpoint':
      return checkpointModal.hasUnsavedChanges();
    default:
      return false;
  }
}

function discardDialogDrafts() {
  if (!state.dialog) return;
  if (state.dialog.type === 'account') state.passkeyLabelDraft = '';
  if (state.dialog.type === 'machines') {
    accountSlots.discardDrafts();
    for (const [deviceId, form] of state.directoryForms) {
      if (form.state === 'editing' || form.state === 'failed') state.directoryForms.delete(deviceId);
    }
  }
  if (state.dialog.type === 'control-plane') controlPlane.discardUnsavedChanges();
  if (state.dialog.type === 'checkpoint') checkpointModal.discardUnsavedChanges();
}

function isDialogLightDismissBlocked() {
  if (!state.dialog) return true;
  return Boolean(
    isDialogBusy()
    || hasUnsavedDialogDraft()
    || state.dialog.type === 'archive-confirm'
    || state.dialog.type === 'role-archive'
    || state.dialog.returnTo
    || (state.dialog.type === 'control-plane' && controlPlane.isSubmodalOpen()),
  );
}

function syncDialogDismissPolicy() {
  const dialogEl = $('#dialog');
  if (!dialogEl) return;
  dialogEl.setAttribute('closedby', isDialogLightDismissBlocked() ? 'closerequest' : 'any');
}

function canSwitchDialog() {
  if (!state.dialog) return true;
  if (isDialogBusy()) return false;
  if (hasUnsavedDialogDraft()) {
    if (typeof window.confirm === 'function' && !window.confirm(t('unsavedChangesConfirm'))) return false;
  }
  if (state.dialog.type === 'search') searchPalette.abort();
  if (state.dialog.type === 'machines') accountSlots.onDialogClose();
  discardDialogDrafts();
  return true;
}

function closeDialog(options = {}) {
  const force = options?.force === true;
  const confirmDirty = options?.confirmDirty === true;
  if (!force && isDialogBusy()) return false;
  if (!force && state.dialog?.type === 'control-plane' && controlPlane.isSubmodalOpen()) {
    controlPlane.dismissSubmodal();
    syncDialogDismissPolicy();
    return false;
  }
  if (!force && confirmDirty && hasUnsavedDialogDraft()) {
    if (typeof window.confirm === 'function' && !window.confirm(t('unsavedChangesConfirm'))) return false;
  }
  if (state.dialog?.type === 'search') searchPalette.abort();
  if (state.dialog?.type === 'machines') accountSlots.onDialogClose();
  if (state.dialog?.type === 'directory' && state.directoryForms.get(state.dialog.deviceId)?.state === 'editing') state.directoryForms.delete(state.dialog.deviceId);
  if (confirmDirty) discardDialogDrafts();
  const returnTo = state.dialog?.returnTo;
  const returnFocus = state.dialog?.returnFocus;
  state.modelDraft = null;
  state.revealedApiToken = null;
  state.confirmRevokeApiTokenId = null;
  state.confirmRevokeShareId = null;
  state.artifactShareModal = null;
  state.autoShareDraft = null;
  state.autoShareShowAll = false;
  if (returnTo) {
    state.dialog = { type: returnTo, rev: 0, confirm: null, passkeyAdd: null };
    bumpDialog();
    const target = returnFocus ? document.querySelector(`[data-focus="${CSS.escape(returnFocus)}"]`) : null;
    const details = target?.closest('details');
    if (details) details.open = true;
    target?.focus();
    return true;
  }
  state.dialog = null;
  drawn.delete('dialog');
  if ($('#dialog').open) $('#dialog').close();
  return true;
}

// ---- full-screen states ------------------------------------------------------------------------------

function renderFatal() {
  const current = $('#fatal');
  if (!state.fatal) {
    current?.remove();
    return;
  }
  releaseDetailsOverlay({ restoreFocus: false });
  const [title, body] = FATAL_COPY[state.fatal];
  const next = h('div', { class: 'fatal', id: 'fatal', role: 'alertdialog', 'aria-labelledby': 'fatal-title' },
    h('div', { class: 'fatal-box' }, h('img', { src: '/brand/otto.svg', alt: '' }), h('h2', { id: 'fatal-title' }, t(title)), h('p', null, t(body))));
  if (current) current.replaceWith(next);
  else document.body.append(next);
}

// ---- rendering --------------------------------------------------------------------------------------------

function renderAll({ stick = false } = {}) {
  applyStatic();
  paintIcons();
  renderConnection();
  renderFatal();
  if (!state.snapshot) return;
  $('#workspace').dataset.ready = 'true';
  renderTop();
  renderSidebar();
  renderPane();
  renderTabs();
  renderSetup();
  renderFeed(stick);
  renderContext();
  renderComposer();
  renderDialog();
  syncDetailButton();
}

// ---- data ------------------------------------------------------------------------------------------------

async function request(path, body, method, signal) {
  const response = await fetch(path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    credentials: 'same-origin',
    cache: 'no-store',
    // A sign-in that is no longer valid is answered 401 by our own Worker; anything that
    // still manages to redirect is opaque, so treat it as "sign in again" either way.
    redirect: 'manual',
    headers: body === undefined ? {} : { 'content-type': 'application/json', 'x-csrf-token': state.csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (response.type === 'opaqueredirect') {
    if (state.fatal !== 'logged_out' && !reloadForSignIn()) {
      state.fatal = 'signed_out';
      renderFatal();
    }
    return { status: 401, data: null };
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    // A proxy error page is not JSON; the status is what matters.
  }
  if (response.status === 401 && state.fatal !== 'logged_out') {
    state.fatal = 'signed_out';
    renderFatal();
  }
  return { status: response.status, data };
}

async function fetchSearch(path, signal) {
  try {
    const response = await fetch(path, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
      signal,
    });
    if (response.type === 'opaqueredirect') {
      if (state.fatal !== 'logged_out' && !reloadForSignIn()) {
        state.fatal = 'signed_out';
        renderFatal();
      }
      return { status: 401, data: null };
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      // Proxy error pages are not JSON.
    }
    if (response.status === 401 && state.fatal !== 'logged_out') {
      state.fatal = 'signed_out';
      renderFatal();
    }
    return { status: response.status, data };
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      return { status: 0, data: null, aborted: true };
    }
    throw err;
  }
}

/**
 * Access wants a fresh sign-in. Reloading lets it re-issue the token silently when its own
 * session is still good (or shows its login page when not). Only with nothing to lose — no
 * draft, no message in flight — and at most once a minute, so a broken setup cannot loop.
 */
function reloadForSignIn() {
  if ($('#message-input').value.trim() || [...state.pending.values()].some((entry) => entry.status === 'sending')) return false;
  if ([...state.directoryForms.values()].some((form) => form.path || form.state === 'pending')) return false;
  try {
    if (Date.now() - Number(sessionStorage.getItem('pip.signin-reload') ?? 0) < 60_000) return false;
    sessionStorage.setItem('pip.signin-reload', String(Date.now()));
  } catch {
    return false; // no storage, no way to rate-limit: show the notice instead
  }
  location.reload();
  return true;
}

let refreshing = false;
let refreshAgain = false;
let retryDelay = 2000;

async function refresh() {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  try {
    do {
      refreshAgain = false;
      const { status, data } = await request(state.showArchived ? '/app/api/workspace?includeArchived=1' : '/app/api/workspace');
      if (status === 401) return;
      if (status !== 200 || !data) throw new Error(`workspace ${status}`);
      if (state.fatal === 'unreachable') state.fatal = null;
      retryDelay = 2000;
      accept(data);
    } while (refreshAgain);
    return true;
  } catch {
    // Unreachable: say so (once there is nothing else to show) and keep trying, gently.
    if (!state.snapshot && !state.fatal) state.fatal = 'unreachable';
    if (state.connection === 'live') state.connection = 'reconnecting';
    renderAll();
    setTimeout(refresh, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 20_000);
    return false;
  } finally {
    refreshing = false;
  }
}

function accept(data) {
  const first = state.snapshot === null;
  state.csrf = data.csrf;
  addTakeoverReminders(data);
  state.snapshot = data;
  state.skew = data.now - Date.now();
  for (const message of data.messages) {
    if (message.id.startsWith('user:web:')) state.pending.delete(message.id.slice('user:web:'.length));
  }
  if (state.projectSlug && !resolveActiveProjectLens(data.projects, state.projectSlug)) {
    state.projectSlug = null;
    state.visit = {};
    history.replaceState(null, '', state.activity ? activityHref(state.activity, null, state.activityRole) : urlFor(state.selected, state.session, state.selectedRole, null));
  }
  if (state.selectedRole && !roleById(state.selectedRole)) {
    state.selectedRole = null;
    history.replaceState(null, '', urlFor(null, null, null));
  } else if (state.selectedRole) {
    const snapRole = roleById(state.selectedRole);
    const cachedRole = state.rolesDetail?.roles?.find((r) => r.roleId === state.selectedRole) ?? null;
    const hasPendingSuggestions = (snapRole?.pendingSuggestions ?? 0) > 0;
    const roleChanged = !state.rolesDetail
      || !cachedRole
      || hasPendingSuggestions
      || cachedRole.pendingSuggestions !== snapRole?.pendingSuggestions
      || cachedRole.routeCount !== snapRole?.routeCount
      || cachedRole.routineCount !== snapRole?.routineCount
      || cachedRole.todayTokens !== snapRole?.todayTokens
      || cachedRole.todayWorkerTokens !== snapRole?.todayWorkerTokens
      || cachedRole.status !== snapRole?.status
      || cachedRole.updatedAt !== snapRole?.updatedAt;
    if (roleChanged) void loadRolesDetail();
  }
  if (state.selected && !threadById(state.selected)) {
    state.selected = null; // archived or gone: fall back to the whole conversation
    state.session = null;
    history.replaceState(null, '', urlFor(null, null, null));
  } else if (state.session && !threadById(state.selected)?.workers.some((worker) => worker.id === state.session)) {
    state.session = null; // that session is not part of this thread (any more)
    history.replaceState(null, '', urlFor(state.selected, null));
    toast(t('sessionMissing'));
  }
  const ids = new Set(data.attention.map((item) => item.id));
  if (!first && [...ids].some((id) => !state.knownAttention.has(id))) announce(t('newDecision'));
  state.knownAttention = ids;
  // The words being written give way to the finished message the moment the snapshot has it.
  if (state.live && (state.live.ending || !data.busy)) state.live = null;
  const activePageBeforeRender = getScopePage();
  const deferRoleLiveClear = Boolean(state.selectedRole && activePageBeforeRender.dirty);
  if (Array.isArray(data.busyScopes)) {
    const busySet = new Set(data.busyScopes);
    for (const [scope, entry] of state.liveByScope) {
      if (deferRoleLiveClear && scope === state.selectedRole) continue;
      if (entry.ending || !busySet.has(scope)) state.liveByScope.delete(scope);
    }
  } else if (!data.busy) {
    if (!deferRoleLiveClear) state.liveByScope.clear();
  }
  renderAll({ stick: first });
  const activePage = getScopePage();
  if (!activePage.initialized) {
    void ensureScopePage(false);
  } else if (activePage.dirty) {
    const roleToClear = deferRoleLiveClear ? state.selectedRole : null;
    void ensureScopePage(true).finally(() => {
      if (roleToClear && !(state.snapshot?.busyScopes ?? []).includes(roleToClear)) {
        state.liveByScope.delete(roleToClear);
        if (state.snapshot) renderFeed(false);
      }
    });
  } else if (activePage.messages.length > 0) {
    const serverBase = messagesFor(data.messages, state.selected, state.homeMode, state.selectedRole);
    if (serverBase.length > 0) {
      const pageIds = new Set(activePage.messages.map((msg) => msg.id));
      const overlaps = serverBase.some((msg) => pageIds.has(msg.id));
      const topId = serverBase[serverBase.length - 1].id;
      if (!overlaps && topId !== activePage.lastGapCheckId) {
        activePage.lastGapCheckId = topId;
        void ensureScopePage(true);
      }
    } else if (state.selected) {
      const currentThread = threadById(state.selected);
      const newestAt = activePage.messages[activePage.messages.length - 1]?.at ?? 0;
      if (currentThread && currentThread.lastActivity > Math.max(newestAt, activePage.lastActivitySeen ?? 0)) {
        activePage.lastActivitySeen = currentThread.lastActivity;
        void ensureScopePage(true);
      }
    }
  }
  markSelectedRead();
  if (!socket) connect();
  subscribeThread();
  if (first) {
    void loadSettings(true);
    const dialog = { '/app/machines': 'machines', '/app/settings': 'account' }[location.pathname];
    if (dialog) {
      history.replaceState(null, '', '/app');
      state.initialDialog = dialog;
    }
  }
}

let reading = false;
function markSelectedRead() {
  const thread = state.selected ? threadById(state.selected) : null;
  if (!thread?.unread || reading) return;
  reading = true;
  request(`/app/api/threads/${thread.id}/read`, {}).then(() => refresh()).catch(() => {}).finally(() => { reading = false; });
}

// ---- live updates ----------------------------------------------------------------------------------------

let socket = null;
let attempts = 0;
let reconnectTimer = null;

function connect() {
  clearTimeout(reconnectTimer);
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const current = new WebSocket(`${scheme}//${location.host}/app/ws?view=workspace`);
  socket = current;
  current.addEventListener('open', () => {
    attempts = 0;
    state.connection = 'live';
    renderConnection();
    markAllScopesStale();
    refresh(); // anything that changed while the socket was down
    if (state.snapshot && getScopePage().initialized) void ensureScopePage(true);
    if (state.setupChecked) void loadSettings();
  });
  current.addEventListener('message', (event) => {
    let frame;
    try {
      frame = JSON.parse(event.data);
    } catch {
      return; // not a frame of ours
    }
    if (frame.t === 'workspace_changed') {
      // Role feeds are omitted from snapshot.messages, so mark active Role scope dirty on workspace_changed.
      markAllScopesStale(state.selectedRole ? null : pageKeyFor(state.selected, state.homeMode));
      scheduleRefresh();
      scheduleBackgroundSettingsRefresh();
      if (state.dialog?.type === 'artifact-share' && state.artifactShareModal?.artifact?.id && !state.artifactShareBusy) {
        void loadSharesForModal(state.artifactShareModal.artifact.id, { silent: true });
      }
    } else if (frame.t === 'thread_events') showThreadRows(frame);
    else if (frame.t === 'thread_state') showThreadState(frame);
    else if (frame.t === 'model_changed') void loadSettings(false, { skipPush: true });
    else if (frame.t === 'stream') showLive(frame);
  });
  current.addEventListener('close', (event) => {
    if (socket !== current || state.fatal === 'signed_out' || state.fatal === 'logged_out') return;
    if (event?.code === 4401) {
      state.connection = 'disconnected';
      state.fatal = 'signed_out';
      renderConnection();
      renderFatal();
      return;
    }
    state.connection = attempts === 0 ? 'reconnecting' : 'disconnected';
    renderConnection();
    reconnectTimer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** attempts) + Math.random() * 400);
    attempts += 1;
  });
  current.addEventListener('error', () => current.close());
}

// ---- the open Thread, live (issues #1 and #4) -------------------------------------------------
// One subscription for whichever Thread the page has open, resumed from the newest row already on
// screen: `sh_timeline.id` is the cursor, so a reconnect asks for the gap and never repeats a row.
// The connection holds the cursor (§6.9), which is why the id we ask from is the one we last drew.

const subscription = { threadId: null, lastId: undefined };

function sendFrame(frame) {
  if (socket?.readyState !== 1) return false;
  socket.send(JSON.stringify(frame));
  return true;
}

/** Follow the open Thread (or stop following, on the whole-conversation view). Called whenever the
 *  socket opens, the page is refetched, or the reader moves to another Thread. */
function subscribeThread() {
  const thread = state.selected ? threadById(state.selected) : null;
  if (!thread) {
    if (subscription.threadId !== null) sendFrame({ t: 'unsubscribe_thread' });
    subscription.threadId = null;
    subscription.lastId = undefined;
    return;
  }
  const after = lastTimelineId(thread.timeline);
  if (!sendFrame({ t: 'subscribe_thread', threadId: thread.id, ...(after === undefined ? {} : { after }) })) return;
  subscription.threadId = thread.id;
  subscription.lastId = after;
}

const patchThread = (threadId, change) => {
  state.snapshot.threads = state.snapshot.threads.map((entry) => (entry.id === threadId ? change(entry) : entry));
};

/** `thread_events`: rows of the open Thread, oldest first — appended, never refetched. */
function showThreadRows(frame) {
  const thread = state.selected ? threadById(state.selected) : null;
  if (!thread || frame.threadId !== thread.id) return;
  const timeline = mergeTimeline(thread.timeline, frame.events);
  patchThread(thread.id, (entry) => ({ ...entry, timeline }));
  subscription.lastId = lastTimelineId(timeline) ?? subscription.lastId;
  if (state.snapshot) {
    renderContext();
    renderSidebar();
  }
}

/** `thread_state`: the chip, the workers' states, the open-question count. */
function showThreadState(frame) {
  const thread = state.selected ? threadById(state.selected) : null;
  if (!thread || frame.threadId !== thread.id) return;
  const next = applyThreadState(thread, frame);
  patchThread(thread.id, () => next.thread);
  if (!state.snapshot) return;
  renderFeed(false); // the state chip in the heading
  renderContext();
  renderSidebar();
  // A worker this page has never seen arrives only with a snapshot (agent, branch, machine…).
  if (next.unknownWorkers) void refresh();
}

/** `workspace_changed` while a Thread is subscribed: the frames above have already shown what is
 *  new, so the refetch waits a beat and coalesces a burst into one request (it still reconciles
 *  everything the frames do not carry: cards, other Threads, settings). Without a subscription
 *  nothing else is coming, so it refetches at once, exactly as before. */
let refreshTimer = null;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { refreshTimer = null; void refresh(); }, subscription.threadId ? 500 : 0);
}

let liveTimer;
const liveTimers = new Map();

/** A `stream` frame: the reply so far. An empty one means the run ended; the snapshot that carries the final message removes the words. */
function showLive(frame) {
  const hasExplicitScope = typeof frame.scope === 'string' && frame.scope.length > 0;
  const scope = frame.threadId ? frame.threadId : (hasExplicitScope ? frame.scope : 'home');
  clearTimeout(liveTimers.get(scope));
  liveTimers.delete(scope);
  if (frame.text) {
    state.liveByScope.set(scope, { text: frame.text, threadId: scope === 'home' ? null : scope, ending: false });
    if (!hasExplicitScope) {
      state.live = { text: frame.text, threadId: frame.threadId ?? null, ending: false };
    }
  } else {
    const existing = state.liveByScope.get(scope);
    if (existing) {
      existing.ending = true;
      liveTimers.set(scope, setTimeout(() => {
        state.liveByScope.delete(scope);
        liveTimers.delete(scope);
        if (state.snapshot) renderFeed(false);
      }, 4000));
    }
    if (!hasExplicitScope && state.live) {
      clearTimeout(liveTimer);
      state.live.ending = true;
      liveTimer = setTimeout(() => { state.live = null; if (state.snapshot) renderFeed(false); }, 4000);
    }
  }
  if (state.snapshot) renderFeed(false);
}

// ---- actions -----------------------------------------------------------------------------------------------

async function postMessage(entry) {
  entry.status = 'sending';
  renderFeed(true);
  renderComposer();
  try {
    const { status, data } = await request('/app/api/messages', {
      id: entry.id,
      text: entry.text,
      threadId: entry.threadId ?? undefined,
      roleId: entry.roleId ?? undefined,
      replyTo: entry.replyTo ?? undefined,
    });
    if (status === 202) {
      await refresh();
      if (entry.roleId && state.selectedRole === entry.roleId) await ensureScopePage(true);
      return;
    }
    if (status === 429) toast(t('queueFull'));
    else if (status === 400 || status === 413) toast(t('tooLong'));
    else if (status !== 401) toast(t('sendFailed'));
    if (data?.error === 'id_conflict') state.pending.delete(entry.id);
  } catch {
    toast(t('sendFailed'));
  }
  entry.status = 'failed';
  renderFeed(true);
  renderComposer();
}

function restoreSideAskDraft(rawText, draftScopeKey) {
  if (!draftScopeKey) return;
  if (!state.drafts.get(draftScopeKey)?.trim()) state.drafts.set(draftScopeKey, rawText);
  if (scopeKey() === draftScopeKey) {
    const input = $('#message-input');
    if (input && !input.value.trim()) {
      input.value = rawText;
      resizeInput();
    }
  }
}

async function postSideAsk(rawText, threadId, { draftScopeKey = null, roleId = null } = {}) {
  const question = rawText.replace(/^\/btw\s*/i, '').trim();
  if (!question) return;
  const scope = roleId ?? threadId ?? 'home';
  if (state.sideAskingScopes.has(scope)) return;
  const cachedRetry = state.sideAskRetryIds.get(scope);
  const reqId = cachedRetry && cachedRetry.text === rawText ? cachedRetry.id : uuid();
  state.sideAskRetryIds.set(scope, { text: rawText, id: reqId });
  state.sideAskingScopes.add(scope);
  renderFeed(true);
  renderComposer();
  try {
    const { status } = await request('/app/api/side-ask', {
      id: reqId,
      ...(roleId ? { roleId } : threadId ? { threadId } : {}),
      question,
    });
    if (status === 200 || status === 202) {
      if (state.sideAskRetryIds.get(scope)?.id === reqId) state.sideAskRetryIds.delete(scope);
      await refresh();
      await ensureScopePage(true);
      return;
    }
    restoreSideAskDraft(rawText, draftScopeKey);
    if (status !== 401) toast(t('sideAskFailed'));
  } catch {
    restoreSideAskDraft(rawText, draftScopeKey);
    toast(t('sideAskFailed'));
  } finally {
    state.sideAskingScopes.delete(scope);
    if (state.snapshot) {
      renderFeed(false);
      renderComposer();
    }
  }
}

function send() {
  const input = $('#message-input');
  const text = input.value;
  if (!canSubmitComposerText(text) || state.changingModel) return;
  if (state.selectedRole && roleById(state.selectedRole)?.status === 'archived') return;
  if (isSideAskInput(text)) {
    const sideQuestion = extractSideAskQuestion(text);
    const targetThread = state.selected;
    const targetRole = !targetThread ? state.selectedRole : null;
    const scope = targetRole ?? targetThread ?? 'home';
    if (!sideQuestion || state.sideAskingScopes.has(scope)) return;
    state.historySlice = null;
    const originScopeKey = scopeKey();
    input.value = '';
    state.drafts.delete(originScopeKey);
    $('#send-button').disabled = true;
    resizeInput();
    renderComposer();
    void postSideAsk(text, targetThread, { draftScopeKey: originScopeKey, roleId: targetRole });
    return;
  }
  if (isOwnerHandoff(text)) {
    const scope = scopeKey();
    openOwnerHandoff({
      text, requestId: uuid(), threads: state.snapshot.threads, selected: state.selected,
      repos: availableReposForPicker(state.snapshot.machines), request,
      opened: async thread => {
        state.drafts.delete(scope);
        if (scopeKey() === scope) {
          input.value = '';
          state.replyTo = null;
          resizeInput();
        }
        await refresh();
        if (threadById(thread)) go({ thread, project: null });
        else location.assign(urlFor(thread, null));
      },
    });
    return;
  }
  const mention = !state.selected && !state.selectedRole ? parseAtMentionRole(text, state.snapshot?.roles) : null;
  if (mention && !mention.strippedText) return;
  const targetRoleId = state.selectedRole ?? mention?.role.roleId ?? null;
  const outgoingText = mention ? mention.strippedText : text;
  const replyCard = state.replyTo ? state.snapshot?.attention?.find((item) => item.id === state.replyTo) : null;
  const safeReplyTo = targetRoleId
    ? (replyCard && replyCard.roleId === targetRoleId && !replyCard.threadId ? state.replyTo : null)
    : state.replyTo;
  state.historySlice = null;
  const entry = {
    id: uuid(),
    text: outgoingText,
    threadId: targetRoleId ? null : state.selected,
    roleId: targetRoleId,
    replyTo: safeReplyTo,
    at: Date.now(),
    status: 'sending',
  };
  state.pending.set(entry.id, entry);
  input.value = '';
  state.drafts.delete(scopeKey());
  state.replyTo = null;
  $('#send-button').disabled = true;
  resizeInput();
  if (mention && targetRoleId) {
    go({ role: targetRoleId });
  }
  void postMessage(entry);
}

/**
 * ADR-0003 / ADR-0009 / ADR-0010: stop the turn running in the current scope (Home, Thread, or Role).
 */
async function stopTurn() {
  const targetThread = state.selected ?? null;
  const targetRole = !targetThread ? (state.selectedRole ?? null) : null;
  const scope = targetRole ?? targetThread ?? 'home';
  if (state.stoppingScopes.has(scope)) return;
  state.stoppingScopes.add(scope);
  renderFeed(false);
  try {
    let { status, data } = await request('/app/api/turn/stop', {
      id: uuid(),
      ...(targetRole ? { roleId: targetRole } : { threadId: targetThread }),
    });
    if (status === 409 && data?.error === 'stop_scope_conflict') {
      if (typeof window.confirm === 'function' && window.confirm(t('stopScopeConflictConfirm'))) {
        ({ status, data } = await request('/app/api/turn/stop', {
          id: uuid(),
          threadId: targetThread,
          stopSharedHome: true,
        }));
      } else {
        toast(t('stopScopeConflictNotice'));
        await refresh();
        return;
      }
    }
    const copy = data?.stopped === 'none' ? 'stopTurnNone' : 'stopTurnDone';
    if (status !== 200) toast(t('stopTurnFailed'));
    else toast(t(copy));
    await refresh();
  } catch {
    toast(t('stopTurnFailed'));
  } finally {
    state.stoppingScopes.delete(scope);
    if (state.snapshot) renderFeed(false);
  }
}

async function act(cardId, action, extra = {}) {
  if (state.busyCards.has(cardId)) return;
  state.busyCards.add(cardId);
  drawActivity();
  renderFeed(false);
  renderContext();
  try {
    const payload = {
      id: uuid(), cardId, action,
      ...(extra.repoId ? { repoId: extra.repoId } : {}),
      ...(extra.targetMode ? { targetMode: extra.targetMode } : {}),
      ...(extra.targetToken ? { targetToken: extra.targetToken } : {}),
      ...(extra.note ? { note: extra.note } : {}),
    };
    const { status, data } = await request('/app/api/actions', payload);
    if (status === 202) artifactFrames.clearCardDraft(cardId);
    if (status === 409) toast(t(depReadyErrorI18nKey(data?.error) ?? 'cardAlreadyHandled'));
    else if (status !== 202 && status !== 401) toast(t('actionFailed'));
    await refresh();
  } catch {
    toast(t('actionFailed'));
  } finally {
    state.busyCards.delete(cardId);
    drawActivity();
    renderFeed(false);
    renderContext();
  }
}

async function signOut() {
  // Find the browser's subscription even when Settings was never opened in this session.
  let subscription = state.pushSubscription;
  if (!subscription && 'serviceWorker' in navigator) {
    try { subscription = await withPushTimeout((await withPushTimeout(navigator.serviceWorker.getRegistration('/app/')))?.pushManager?.getSubscription()); }
    catch { /* sign-out must still work */ }
  }
  if (subscription) {
    try { localStorage.setItem('otto.push.disabled', 'true'); } catch { /* private mode */ }
    try { await withPushTimeout(request('/app/api/push/unsubscribe', { endpoint: subscription.endpoint })); } catch { /* local unsubscribe still revokes the endpoint */ }
    try { await withPushTimeout(subscription.unsubscribe()); } catch { /* sign-out must not wait forever for the push service */ }
  }
  state.fatal = 'logged_out'; // set first: the logout response must not read as an expired session
  try {
    await request('/app/api/logout', {});
  } catch {
    // The cookie is what matters; if the request failed the session simply expires on its own.
  }
  socket?.close();
  unmountViewer();
  closeDialog();
  renderFatal();
  location.assign('/app'); // back to the shared password/passkey sign-in page (ADR-0001)
}

// ---- settings, pairing, revoking ---------------------------------------------------------------------------

function pushKeyBytes(value) {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

function pushKeyMatches(subscription, publicKey) {
  const existing = subscription.options?.applicationServerKey;
  if (!existing) return true; // older browsers do not expose subscription options
  const expected = pushKeyBytes(publicKey);
  const actual = new Uint8Array(existing);
  return actual.length === expected.length && actual.every((byte, index) => byte === expected[index]);
}

function pushDisabledLocally() {
  try { return localStorage.getItem('otto.push.disabled') === 'true'; } catch { return false; }
}

function withPushTimeout(promise, ms = 10000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('push_timeout')), ms);
  })]).finally(() => clearTimeout(timer));
}

async function refreshPushSubscription() {
  if (!state.settings?.push?.available || !('serviceWorker' in navigator)) return;
  try {
    const registration = await withPushTimeout(navigator.serviceWorker.getRegistration('/app/'));
    let subscription = await withPushTimeout(registration?.pushManager?.getSubscription());
    if (pushDisabledLocally()) {
      // A server-revoked endpoint is inert. Keep the browser subscription so a later
      // explicit opt-in can reuse it without waiting for FCM to unsubscribe first.
      // Never silently re-register a device the owner explicitly turned off.
      state.pushSubscription = null;
    } else {
      if (subscription && !pushKeyMatches(subscription, state.settings.push.publicKey)) {
        await withPushTimeout(request('/app/api/push/unsubscribe', { endpoint: subscription.endpoint }));
        await withPushTimeout(subscription.unsubscribe());
        subscription = null;
      }
      state.pushSubscription = subscription ?? null;
      if (subscription) await withPushTimeout(request('/app/api/push/subscribe', {
        subscription: subscription.toJSON(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', quiet: state.pushQuiet,
      }));
    }
  } catch { /* In-app inbox remains available without push. */ }
  if (state.dialog?.type === 'account') bumpDialog();
}

/** The result goes into the dialog (a toast paints under a modal backdrop) and out to the toast. */
function pushResult(key) {
  state.pushNotice = key;
  toast(t(key));
}

async function enablePush() {
  if (state.pushBusy || !state.settings?.push?.available || !isSecureContext) return;
  state.pushBusy = true;
  state.pushAction = 'push-enable';
  state.pushNotice = null;
  bumpDialog();
  try {
    // iOS requires permission in the direct tap gesture, before any async registration.
    if (await withPushTimeout(Notification.requestPermission(), 30000) !== 'granted') throw new Error('permission');
    const registration = await withPushTimeout(navigator.serviceWorker.register('/app/push-sw.js', { scope: '/app/' }));
    let subscription = await withPushTimeout(registration.pushManager.getSubscription());
    if (subscription && !pushKeyMatches(subscription, state.settings.push.publicKey)) {
      await withPushTimeout(request('/app/api/push/unsubscribe', { endpoint: subscription.endpoint }));
      await withPushTimeout(subscription.unsubscribe());
      subscription = null;
    }
    subscription ??= await withPushTimeout(registration.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: pushKeyBytes(state.settings.push.publicKey),
    }));
    const { status } = await withPushTimeout(request('/app/api/push/subscribe', {
      subscription: subscription.toJSON(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', quiet: state.pushQuiet,
    }));
    if (status !== 200) {
      void subscription.unsubscribe().catch(() => {});
      throw new Error('subscribe');
    }
    state.pushSubscription = subscription;
    try { localStorage.removeItem('otto.push.disabled'); } catch { /* private mode */ }
    pushResult('pushReady');
  } catch {
    pushResult(Notification.permission === 'denied' ? 'pushDenied' : 'pushFailed');
  }
  finally { state.pushBusy = false; state.pushAction = null; bumpDialog(); }
}

async function disablePush() {
  if (state.pushBusy || !state.pushSubscription) return;
  state.pushBusy = true;
  state.pushAction = 'push-disable';
  state.pushNotice = null;
  bumpDialog();
  try {
    const subscription = state.pushSubscription;
    const { status } = await withPushTimeout(request('/app/api/push/unsubscribe', { endpoint: subscription.endpoint }));
    if (status !== 200) throw new Error('unsubscribe');
    try { localStorage.setItem('otto.push.disabled', 'true'); } catch { /* private mode */ }
    state.pushSubscription = null;
    // The server has revoked this endpoint and local opt-out blocks auto-renewal.
    // Chrome can stall indefinitely on unsubscribe(); do not start it at all.
    // Re-enabling can reuse the browser subscription without contacting FCM.
    pushResult('pushOff');
  } catch { pushResult('pushFailed'); }
  finally { state.pushBusy = false; state.pushAction = null; bumpDialog(); }
}

async function testPush() {
  if (state.pushBusy || !state.pushSubscription) return;
  state.pushBusy = true;
  state.pushAction = 'push-test';
  state.pushNotice = null;
  bumpDialog();
  try {
    const subscription = state.pushSubscription;
    const { status } = await withPushTimeout(request('/app/api/push/test', { endpoint: subscription.endpoint }));
    // "Queued" is all the server can promise: the phone shows it only once its own push
    // service hands the notification over, which may take a retry.
    pushResult(status === 200 ? 'pushTestSent' : 'pushFailed');
  } catch { pushResult('pushFailed'); }
  finally { state.pushBusy = false; state.pushAction = null; bumpDialog(); }
}

async function setPushQuiet(quiet) {
  if (state.pushBusy || !state.pushSubscription) return;
  state.pushBusy = true;
  state.pushAction = 'push-quiet';
  state.pushNotice = null;
  bumpDialog();
  try {
    const { status } = await withPushTimeout(request('/app/api/push/subscribe', {
      subscription: state.pushSubscription.toJSON(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', quiet,
    }));
    if (status !== 200) throw new Error('quiet');
    state.pushQuiet = quiet;
    try { localStorage.setItem('otto.push.quiet', String(quiet)); } catch { /* private mode */ }
    pushResult('pushQuietSaved');
  } catch { pushResult('pushFailed'); }
  finally { state.pushBusy = false; state.pushAction = null; bumpDialog(); }
}

try { state.pushQuiet = localStorage.getItem('otto.push.quiet') !== 'false'; } catch { /* private mode */ }

const REAUTH_RESUME_KEY = 'otto.reauth.resume';

function saveReauthResume(payload) {
  try {
    sessionStorage.setItem(REAUTH_RESUME_KEY, JSON.stringify({ ...payload, at: Date.now() }));
  } catch { /* sessionStorage unavailable */ }
}

function consumeReauthResume() {
  try {
    const raw = sessionStorage.getItem(REAUTH_RESUME_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(REAUTH_RESUME_KEY);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Date.now() - Number(parsed.at ?? 0) > 15 * 60_000) return null;
    return parsed;
  } catch {
    return null;
  }
}

function selectElementText(el) {
  if (!el || typeof window.getSelection !== 'function' || typeof document.createRange !== 'function') return;
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  } catch { /* ignore selection error */ }
}

function restoreReauthResumeIfPending() {
  if (state.onboarding || state.fatal || state.dialog) return false;
  const resumed = consumeReauthResume();
  if (!resumed) return false;
  if (resumed.kind === 'api-token') {
    state.settingsTab = 'security';
    if (resumed.draft && typeof resumed.draft === 'object') {
      state.apiTokenDraft = { ...state.apiTokenDraft, ...resumed.draft };
    }
    openDialog('account');
    return true;
  }
  if (resumed.kind === 'auto-share') {
    state.settingsTab = 'sharing';
    openDialog('account');
    if (resumed.draft && typeof resumed.draft === 'object') {
      state.autoShareDraft = resumed.draft;
      bumpDialog();
    }
    return true;
  }
  if (resumed.kind === 'artifact-share' && typeof resumed.artifactId === 'string') {
    if (resumed.threadId && threadById(resumed.threadId) && state.selected !== resumed.threadId) {
      select(resumed.threadId, { push: false });
    }
    void openArtifactShareDialog(resumed.artifactId, {
      artifactKind: typeof resumed.artifactKind === 'string' ? resumed.artifactKind : null,
      artifactSummary: typeof resumed.artifactSummary === 'string' ? resumed.artifactSummary : null,
      draft: resumed.draft ?? null,
      flagged: resumed.flagged ? { ...resumed.flagged, requiresReauth: false } : null,
    });
    return true;
  }
  return false;
}

let settingsBgRefreshTimer = null;
function scheduleBackgroundSettingsRefresh() {
  if (state.dialog?.type !== 'account') return;
  if (state.settingsTab !== 'security' && state.settingsTab !== 'sharing') return;
  if (
    state.artifactShareBusy ||
    state.apiTokenBusy ||
    state.autoShareDraft ||
    state.revealedApiToken ||
    state.apiTokenDraft?.open ||
    state.confirmRevokeApiTokenId ||
    state.confirmRevokeShareId
  ) {
    return;
  }
  if (settingsBgRefreshTimer) return;
  settingsBgRefreshTimer = setTimeout(() => {
    settingsBgRefreshTimer = null;
    void refreshActiveSettingsTabSilent();
  }, 1500);
}

async function refreshActiveSettingsTabSilent() {
  if (state.dialog?.type !== 'account') return;
  const tab = state.settingsTab;
  if (tab === 'security') {
    if (state.apiTokenBusy || state.revealedApiToken || state.apiTokenDraft?.open || state.confirmRevokeApiTokenId) return;
    const tokRes = await request('/app/api/settings/api-tokens').catch(() => ({ status: 0, data: null }));
    if (state.dialog?.type !== 'account' || state.settingsTab !== 'security') return;
    if (tokRes.status === 200 && Array.isArray(tokRes.data?.tokens)) {
      state.apiTokens = tokRes.data.tokens;
      state.apiTokensLoadError = false;
      renderDialog();
    }
    return;
  }
  if (tab === 'sharing') {
    if (state.artifactShareBusy || state.autoShareDraft || state.confirmRevokeShareId) return;
    const [asRes, sharesRes] = await Promise.all([
      request('/app/api/settings/auto-share').catch(() => ({ status: 0, data: null })),
      request('/app/api/artifacts/shares').catch(() => ({ status: 0, data: null })),
    ]);
    if (state.dialog?.type !== 'account' || state.settingsTab !== 'sharing') return;
    let changed = false;
    if (asRes.status === 200 && asRes.data?.policy) {
      state.autoSharePolicy = asRes.data.policy;
      state.autoShareLoadError = false;
      changed = true;
    }
    if (sharesRes.status === 200 && Array.isArray(sharesRes.data?.shares)) {
      state.artifactShares = sharesRes.data.shares;
      state.activeAutoShareCount = Number(sharesRes.data.activeAutoCount ?? 0);
      state.maxAutoShares = Number(sharesRes.data.maxAutoActive ?? 20);
      changed = true;
    }
    if (changed) renderDialog();
  }
}

async function loadSettings(initial = false, { skipPush = false } = {}) {
  const seq = ++state.settingsFetchSeq;
  try {
    const [{ status, data }, sessRes, qpRes, ahRes, tokRes, asRes, sharesRes] = await Promise.all([
      request('/app/api/settings'),
      request('/app/api/sessions').catch(() => ({ status: 0, data: null })),
      request('/app/api/settings/quiet-policy').catch(() => ({ status: 0, data: null })),
      request('/app/api/settings/auto-handoff').catch(() => ({ status: 0, data: null })),
      request('/app/api/settings/api-tokens').catch(() => ({ status: 0, data: null })),
      request('/app/api/settings/auto-share').catch(() => ({ status: 0, data: null })),
      request('/app/api/artifacts/shares').catch(() => ({ status: 0, data: null })),
    ]);
    if (seq !== state.settingsFetchSeq) return false;
    if (status === 401) return;
    if (status !== 200 || !data) throw new Error('settings_failed');
    const sessions = sessRes.status === 200 && Array.isArray(sessRes.data?.sessions) ? sessRes.data.sessions : [];
    if (qpRes.status === 200 && qpRes.data?.policy) state.quietPolicy = qpRes.data.policy;
    if (ahRes.status === 200 && ahRes.data?.policy) state.autoHandoffPolicy = ahRes.data.policy;
    if (tokRes.status === 200 && Array.isArray(tokRes.data?.tokens)) {
      state.apiTokens = tokRes.data.tokens;
      state.apiTokensLoadError = false;
    } else {
      state.apiTokensLoadError = true;
    }
    if (asRes.status === 200 && asRes.data?.policy) {
      state.autoSharePolicy = asRes.data.policy;
      state.autoShareLoadError = false;
    } else {
      state.autoShareLoadError = true;
    }
    if (sharesRes.status === 200 && Array.isArray(sharesRes.data?.shares)) {
      state.artifactShares = sharesRes.data.shares;
      state.activeAutoShareCount = Number(sharesRes.data.activeAutoCount ?? 0);
      state.maxAutoShares = Number(sharesRes.data.maxAutoActive ?? 20);
    }
    state.settings = { ...data, sessions };
    renderComposerModels();
    state.settingsError = false;
    if (initial || !state.setupChecked) {
      state.setupChecked = true;
      let skipped = false;
      try { skipped = localStorage.getItem('otto.setup.securitySkipped') === 'true'; } catch { /* Storage may be unavailable. */ }
      const step = initialSetupStep(data, state.snapshot.messages.length > 0, skipped, true);
      if (step) setSetupStep(step);
      else if (state.initialDialog) {
        const type = state.initialDialog;
        state.initialDialog = null;
        openDialog(type);
      } else {
        restoreReauthResumeIfPending();
      }
    }
    renderSetup();
    renderOnboarding();
    if (state.dialog?.type === 'account' || state.dialog?.type === 'machines') renderDialog();
    if (!skipPush && state.dialog?.type === 'account') void refreshPushSubscription();
    return true;
  } catch {
    if (seq !== state.settingsFetchSeq) return false;
    state.settingsError = true;
    renderOnboarding();
    bumpDialog();
    return false;
  }
}

async function saveAutoHandoffPolicy(form) {
  if (state.savingAutoHandoffPolicy) return;
  // WF-4: capture the user's edited form values BEFORE `bumpDialog()` re-renders the dialog so
  // validation errors (400) or transient failures preserve their input instead of resetting it.
  const fd = new FormData(form);
  const enabled = fd.has('enabled');
  const rawMinWait = String(fd.get('minWaitMinutes') ?? '').trim();
  const rawMaxSwitches = String(fd.get('maxEngineSwitchesPer24h') ?? '').trim();
  const rawOrder = String(fd.get('agentOrder') ?? '').trim();
  state.autoHandoffDraft = {
    enabled,
    minWaitMinutes: rawMinWait,
    maxEngineSwitchesPer24h: rawMaxSwitches,
    agentOrderText: rawOrder,
  };
  state.savingAutoHandoffPolicy = true;
  state.autoHandoffPolicyNotice = null;
  bumpDialog();
  try {
    const agentOrder = rawOrder
      ? rawOrder.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
      : null;
    const body = {
      enabled,
      minWaitMinutes: Number(rawMinWait),
      maxEngineSwitchesPer24h: Number(rawMaxSwitches),
      agentOrder,
    };
    const { status, data } = await request('/app/api/settings/auto-handoff', body, 'PUT');
    if (status === 200 && data?.policy) {
      state.autoHandoffPolicy = data.policy;
      state.autoHandoffDraft = null;
      state.autoHandoffPolicyNotice = 'autoHandoffSaved';
    } else if (status === 400) {
      state.autoHandoffPolicyNotice = 'autoHandoffInvalid';
    } else if (status !== 401) {
      state.autoHandoffPolicyNotice = 'autoHandoffSaveFailed';
    }
  } catch {
    state.autoHandoffPolicyNotice = 'autoHandoffSaveFailed';
  } finally {
    state.savingAutoHandoffPolicy = false;
    bumpDialog();
  }
}

async function saveQuietPolicy(form) {
  if (state.savingQuietPolicy) return;
  state.savingQuietPolicy = true;
  state.quietPolicyNotice = null;
  bumpDialog();
  try {
    const fd = new FormData(form);
    const body = {
      enabled: fd.has('enabled'),
      timeZone: String(fd.get('timeZone') ?? '').trim(),
      startHour: Number(fd.get('startHour')),
      endHour: Number(fd.get('endHour')),
      allowCriticalPush: fd.has('allowCriticalPush'),
      allowCriticalWebhook: fd.has('allowCriticalWebhook'),
      morningDigestEnabled: fd.has('morningDigestEnabled'),
    };
    const { status, data } = await request('/app/api/settings/quiet-policy', body, 'PUT');
    if (status === 200 && data?.policy) {
      state.quietPolicy = data.policy;
      state.quietPolicyNotice = 'quietPolicySaved';
    } else if (status === 400 && data?.error === 'invalid_timezone') {
      state.quietPolicyNotice = 'quietPolicyInvalidTz';
    } else if (status !== 401) {
      state.quietPolicyNotice = 'quietPolicySaveFailed';
    }
  } catch {
    state.quietPolicyNotice = 'quietPolicySaveFailed';
  } finally {
    state.savingQuietPolicy = false;
    bumpDialog();
  }
}

async function rotateThreadSession(threadId) {
  const key = `t:${threadId}`;
  if (!threadId || state.rotatingSessions.has(key)) return;
  state.rotatingSessions.add(key);
  renderContext();
  try {
    const { status, data } = await request(`/app/api/threads/${encodeURIComponent(threadId)}/rotate-session`, { id: uuid() });
    if (status === 200 && data?.ok) {
      toast(t('rotateSessionDone', { gen: data.generation ?? 1 }));
      await refresh();
    } else if (status === 409 && data?.error === 'run_in_progress') {
      toast(t('rotateSessionBusyErr'));
    } else if (status !== 401) {
      toast(t('rotateSessionFailed'));
    }
  } catch {
    toast(t('rotateSessionFailed'));
  } finally {
    state.rotatingSessions.delete(key);
    renderContext();
  }
}

async function rotateRoleSession(roleId) {
  const key = `r:${roleId}`;
  if (!roleId || state.rotatingSessions.has(key)) return;
  state.rotatingSessions.add(key);
  state.roleBusyAction = `rotate:${roleId}`;
  renderFeed(false);
  try {
    const { status, data } = await request(`/app/api/roles/${encodeURIComponent(roleId)}/rotate-session`, { id: uuid() });
    if (status === 200 && data?.ok) {
      toast(t('rotateSessionDone', { gen: data.generation ?? 1 }));
      await Promise.all([refresh(), loadRolesDetail()]);
    } else if (status === 409 && data?.error === 'run_in_progress') {
      toast(t('rotateSessionBusyErr'));
    } else if (status !== 401) {
      toast(t('rotateSessionFailed'));
    }
  } catch {
    toast(t('rotateSessionFailed'));
  } finally {
    state.rotatingSessions.delete(key);
    if (state.roleBusyAction === `rotate:${roleId}`) state.roleBusyAction = null;
    renderFeed(false);
  }
}

/** Issues #70/#74: provider + modelId (+ optional baseUrl) switched without a redeploy.
 *  The API key is optional once the provider has a sealed one — switching back to a keyed
 *  provider is the whole point — and a pasted key reseals it. */
async function saveModel() {
  const draft = state.modelDraft;
  if (!draft || state.dialog?.saving || state.dialog?.testing) return;
  const provider = draft.provider.trim();
  const modelId = draft.modelId.trim();
  const baseUrl = draft.baseUrl.trim();
  const apiKey = draft.apiKey.trim();
  const headers = draftHeaders();
  if (headers === null) return;
  if (!provider || !modelId) return;
  if (!$('#model-form').reportValidity()) return;
  const catalog = state.settings.providers.find((entry) => entry.id === provider);
  if (catalog && !catalog.models.some((entry) => entry.id === modelId) && !baseUrl) { toast(t('modelChooseKnown')); return; }
  if (!apiKey && !(state.settings?.keyedProviders ?? []).includes(provider)) {
    toast(t('modelKeyMissing'));
    return;
  }
  const dialog = state.dialog;
  dialog.saving = true;
  dialog.saveError = false;
  bumpDialog();
  try {
    const declared = parseDeclaredLevels(draft.thinkingJson ?? '');
    if (declared === undefined) { toast(t('modelLevelsInvalid')); return; }
    const autoTest = dialog.autoTest !== false;
    const { status, data } = await request('/app/api/settings/model', { provider, modelId, ...(apiKey ? { apiKey } : {}), ...(baseUrl ? { baseUrl } : {}), ...(headers ? { headers } : {}), thinkingJson: draft.thinkingJson ?? '', autoTest, ...(dialog.importedModels?.length ? { importedModelIds: dialog.importedModels.map((entry) => entry.id) } : {}), thinkingLevel: draft.thinkingLevel ?? 'off' });
    if (status === 200 && data?.activated === true) {
      draft.apiKey = '';
      if (data?.acceptedThinkingLevels?.length) toast(t('modelAutoTested', { levels: data.acceptedThinkingLevels.map((level) => t(`thinking_${level}`)).join(' / ') }));
      else toast(t('modelSaved'));
      const loaded = await loadSettings();
      dialog.saving = false;
      if (!loaded) { dialog.saveError = true; return bumpDialog(); }
      closeDialog();
      if (state.onboarding) setSetupStep('security');
      await refresh();
    } else if (status === 200) {
      // The check runs before the commit, so nothing was written: keep the dialog, the typed
      // values and the key (fixing and retrying is one click) and say why it did not switch.
      draft.apiKey = ''; // persisted sealed in the candidate, never echoed back
      await loadSettings();
      dialog.saveError = { testError: typeof data.testError === 'string' ? data.testError : null, status: data.status };
    } else if (status !== 401) dialog.saveError = true;
  } catch {
    dialog.saveError = true;
  } finally {
    dialog.saving = false;
    bumpDialog();
  }
}

async function modelDraftAction(dataset) {
  if (state.changingModel) return;
  state.changingModel = true;
  state.modelDraftNotice = null;
  bumpDialog();
  try {
    const { status, data } = await request('/app/api/settings/model/draft', { id: dataset.id, revision: Number(dataset.revision), action: dataset.operation });
    if (status === 200) {
      await loadSettings();
      if (data.status === 'conflict' || data.status === 'busy') state.modelDraftNotice = `modelDraft_${data.status}`;
      if (data.activated && state.onboarding) setSetupStep('security');
    } else if (status !== 401) state.modelDraftNotice = status === 409 ? 'modelDraft_conflict' : 'modelSaveFailed';
  } catch { state.modelDraftNotice = 'modelSaveFailed'; }
  finally { state.changingModel = false; bumpDialog(); renderSetup(); renderComposerModels(); }
}

async function createPairing() {
  if (state.dialog?.type !== 'machines') return;
  state.dialog.pairing = 'creating';
  bumpDialog();
  let pairing = 'failed';
  try {
    const { status, data } = await request('/app/api/pairing', { id: uuid() });
    if (status === 200 && typeof data?.command === 'string') pairing = { command: data.command, expiresAt: data.expiresAt };
  } catch {
    // shown as a failure below
  }
  if (state.dialog?.type !== 'machines') return;
  state.dialog.pairing = pairing;
  bumpDialog();
}

const directoryRequests = new Set();

async function submitDirectory(deviceId, element) {
  const form = state.directoryForms.get(deviceId);
  if (!form || form.state === 'pending' || (element && !element.reportValidity())) return;
  const requestBody = form.state === 'retry' ? form.request : { id: uuid(), deviceId, path: form.path };
  const pending = { state: 'pending', path: form.path, request: requestBody, startedAt: Date.now() };
  state.directoryForms.set(deviceId, pending);
  bumpDialog();
  await runDirectoryRegistration(deviceId, pending);
}

async function runDirectoryRegistration(deviceId, pending) {
  if (directoryRequests.has(deviceId)) return;
  directoryRequests.add(deviceId);
  try {
    while (state.directoryForms.get(deviceId) === pending && (state.dialog?.type === 'machines' || (state.dialog?.type === 'directory' && state.dialog.deviceId === deviceId)) && !state.fatal) {
      let response;
      try {
        response = await request('/app/api/machines/directories', pending.request);
      } catch {
        state.directoryForms.set(deviceId, { ...pending, state: 'retry' });
        break;
      }
      if (state.directoryForms.get(deviceId) !== pending) return;
      const { status, data } = response;
      if (status === 200 && data?.state === 'done' && typeof data.repo?.path === 'string') {
        state.directoryForms.set(deviceId, { state: 'done', path: pending.path, repo: data.repo });
        await refresh();
        break;
      }
      if (status === 200 && data?.state === 'failed') {
        state.directoryForms.set(deviceId, { state: 'failed', path: pending.path, code: data.code });
        break;
      }
      if (status !== 202 || data?.state !== 'pending') {
        state.directoryForms.set(deviceId, status >= 500
          ? { ...pending, state: 'retry' }
          : { state: 'failed', path: pending.path, code: data?.error });
        break;
      }
      if (Date.now() - pending.startedAt > 125_000) {
        state.directoryForms.set(deviceId, { state: 'failed', path: pending.path, code: 'outcome_unknown' });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  } finally {
    directoryRequests.delete(deviceId);
    bumpDialog();
  }
}

async function copyPairing() {
  const pairing = state.dialog?.pairing;
  if (!pairing || typeof pairing !== 'object') return;
  try {
    await navigator.clipboard.writeText(pairing.command);
    toast(t('pairingCopied'));
  } catch {
    toast(t('pairingCopyFailed'));
  }
}

async function copyUpgradeCommand() {
  try {
    await navigator.clipboard.writeText('npx @isaac2ingrid/otto upgrade');
    toast(t('machineUpgradeCopied'));
  } catch {
    toast(t('pairingCopyFailed'));
  }
}

async function reconcileWorker(workerId) {
  if (!workerId) return;
  try {
    const { status, data } = await request(`/app/api/workers/${encodeURIComponent(workerId)}/reconcile`, {});
    if (status === 200 && data) {
      if (data.status === 'resync_sent') {
        toast(t('workerReconcileSent', { from: data.from ?? 1, applied: data.applied ?? 0 }));
      } else if (data.status === 'machine_offline') {
        toast(t('workerReconcileOffline'));
      } else {
        toast(t('workerReconcileFailed'));
      }
      await refresh();
      return;
    }
    if (status !== 401) toast(t('workerReconcileFailed'));
  } catch {
    toast(t('workerReconcileFailed'));
  }
}

async function revokeMachine(deviceId) {
  try {
    const { status } = await request('/app/api/machines/revoke', { deviceId });
    if (status !== 200 && status !== 401) toast(t('revokeFailed'));
  } catch {
    toast(t('revokeFailed'));
  }
  if (state.dialog) state.dialog.confirm = null;
  await refresh();
  bumpDialog();
}

// ---- passkeys --------------------------------------------------------------------------------------------

function b64urlToBuffer(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function bufferToB64url(buffer) {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A UA-sniffed fallback when the owner leaves the label field blank — a guess at the device's
 *  name, not interface copy, so it is not routed through t(). */
function defaultPasskeyLabel() {
  const ua = navigator.userAgent ?? '';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'Passkey';
}

// WebAuthn's RP ID must be a "valid domain string", and an IP literal is not one
// (w3c/webauthn#1358): over https://<ip> the API exists but every ceremony throws SecurityError.
// Local to this file because the workspace page loads exactly one script.
function isIpLiteralHost() {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(location.hostname) || location.hostname.includes(':');
}

/** addPasskey(): see candidate-2 design §Usage 1 for the full call sequence. */
async function addPasskey() {
  const security = securityState();
  if (!security || security.passkeyAdd === 'creating') return;
  if (!window.PublicKeyCredential || isIpLiteralHost()) {
    security.passkeyAdd = 'unsupported';
    return bumpDialog();
  }
  const label = state.passkeyLabelDraft.trim() || defaultPasskeyLabel();
  security.passkeyAdd = 'creating';
  bumpDialog();
  try {
    const { status, data } = await request('/app/api/settings/webauthn/register/options', {});
    if (status === 403) {
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if (status !== 200 || !data) throw new Error('options_failed');
    let credential;
    try {
      credential = await navigator.credentials.create({
        publicKey: {
          challenge: b64urlToBuffer(data.challenge),
          rp: { id: data.rpId, name: 'Otto' },
          user: { id: b64urlToBuffer(data.userId), name: 'owner', displayName: 'Otto' },
          pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }],
          authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
          excludeCredentials: data.excludeCredentials.map((entry) => ({ id: b64urlToBuffer(entry.id), type: 'public-key', transports: entry.transports })),
          attestation: 'none',
        },
      });
    } catch {
      // The user cancelled the platform prompt, or no compatible authenticator answered —
      // not a failure worth a toast, just back to the idle add-a-passkey state.
      security.passkeyAdd = null;
      return bumpDialog();
    }
    const { status: verifyStatus } = await request('/app/api/settings/webauthn/register/verify', {
      challengeToken: data.challengeToken,
      clientDataJSON: bufferToB64url(credential.response.clientDataJSON),
      attestationObject: bufferToB64url(credential.response.attestationObject),
      label,
    });
    if (verifyStatus === 403) {
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if (verifyStatus !== 200) throw new Error('verify_failed');
    state.passkeyLabelDraft = '';
    security.passkeyAdd = null;
    toast(t('passkeyAdded'));
    await loadSettings();
  } catch {
    security.passkeyAdd = 'failed';
    bumpDialog();
  }
}

/** removePasskey(credentialId): see candidate-2 design §Usage 3. */
async function removePasskey(credentialId) {
  try {
    const { status } = await request('/app/api/settings/webauthn/remove', { credentialId });
    if (status === 403) {
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if (status !== 200 && status !== 401) toast(t('passkeyRemoveFailed'));
  } catch {
    toast(t('passkeyRemoveFailed'));
  }
  if (securityState()) securityState().confirm = null;
  await loadSettings();
  bumpDialog();
}

async function revokeSessionById(sessionId) {
  try {
    const { status, data } = await request('/app/api/sessions/revoke', { sessionId });
    if (status === 403 && data?.error === 'reauth_required') {
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if (status === 200) {
      toast(t('sessionRevoked'));
      await loadSettings();
      bumpDialog();
      return;
    }
    if (status !== 401) toast(t('sessionRevokeFailed'));
  } catch {
    toast(t('sessionRevokeFailed'));
  }
}

async function revokeOtherSessions() {
  try {
    const { status, data } = await request('/app/api/sessions/revoke', { othersOnly: true });
    if (status === 403 && data?.error === 'reauth_required') {
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if (status === 200) {
      toast(t('sessionsRevokedOthers', { count: data?.revokedCount ?? 0 }));
      await loadSettings();
      bumpDialog();
      return;
    }
    if (status !== 401) toast(t('sessionRevokeFailed'));
  } catch {
    toast(t('sessionRevokeFailed'));
  }
}

async function createApiToken(payload, { resetDraft = false } = {}) {
  if (state.apiTokenBusy) return;
  state.apiTokenBusy = true;
  state.revealedApiToken = null;
  bumpDialog();
  try {
    const { status, data } = await request('/app/api/settings/api-tokens', { action: 'create', ...payload });
    if (status === 403 && data?.error === 'reauth_required') {
      saveReauthResume({ kind: 'api-token', draft: state.apiTokenDraft });
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if ((status === 200 || status === 201) && data?.ok && data?.token) {
      if (state.dialog?.type === 'account') {
        state.revealedApiToken = {
          tokenId: data.record?.tokenId ?? null,
          token: data.token,
          label: data.record?.label ?? payload.label ?? 'Token',
        };
      }
      if (resetDraft) {
        state.apiTokenDraft = { open: false, label: '', scopes: ['read:status'], expiresInDays: '90' };
      }
      toast(t('apiTokensCreatedToast'));
      await loadSettings();
      return;
    }
    if (status === 400 && data?.error === 'invalid_label') toast(t('apiTokensInvalidLabel'));
    else if (status === 400 && data?.error === 'invalid_scopes') toast(t('apiTokensInvalidScopes'));
    else if (status === 400 && data?.error === 'invalid_expiry') toast(t('apiTokensInvalidExpiry'));
    else if (status !== 401) toast(t('apiTokensCreateFailed'));
  } catch {
    toast(t('apiTokensCreateFailed'));
  } finally {
    state.apiTokenBusy = false;
    bumpDialog();
  }
}

async function createApiTokenFromForm(form) {
  const fd = new FormData(form);
  const label = String(fd.get('label') ?? '').trim();
  const scopes = fd.getAll('scope').map((s) => String(s));
  const rawExp = String(fd.get('expiresInDays') ?? '90').trim();
  const expiresInDays = rawExp === 'never' ? null : (/^\d+$/.test(rawExp) ? Number(rawExp) : NaN);
  state.apiTokenDraft = { open: true, label, scopes, expiresInDays: rawExp || '90' };
  if (!label || label.length > 80) {
    toast(t('apiTokensInvalidLabel'));
    return;
  }
  if (scopes.length === 0) {
    toast(t('apiTokensInvalidScopes'));
    return;
  }
  if (expiresInDays !== null && (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 3650)) {
    toast(t('apiTokensInvalidExpiry'));
    return;
  }
  await createApiToken({ label, scopes, expiresInDays }, { resetDraft: true });
}

async function revokeApiTokenById(tokenId) {
  if (!tokenId || state.apiTokenBusy) return;
  state.apiTokenBusy = true;
  bumpDialog();
  try {
    const { status, data } = await request('/app/api/settings/api-tokens', { action: 'revoke', tokenId });
    if (status === 403 && data?.error === 'reauth_required') {
      saveReauthResume({ kind: 'api-token', draft: state.apiTokenDraft });
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if (status === 200 && data?.ok) {
      if (state.revealedApiToken?.tokenId === tokenId) state.revealedApiToken = null;
      toast(t('apiTokensRevokedToast'));
      await loadSettings();
      return;
    }
    if (status !== 401) toast(t('apiTokensRevokeFailed'));
  } catch {
    toast(t('apiTokensRevokeFailed'));
  } finally {
    state.confirmRevokeApiTokenId = null;
    state.apiTokenBusy = false;
    bumpDialog();
  }
}

async function copyRevealedApiToken() {
  if (!state.revealedApiToken?.token) return;
  try {
    await navigator.clipboard.writeText(state.revealedApiToken.token);
    toast(t('apiTokensCopiedToast'));
  } catch {
    selectElementText(document.querySelector('.api-token-secret'));
    toast(t('apiTokensCopyFailed'));
  }
}

async function openArtifactShareDialog(artifactId, restored = null) {
  if (!artifactId) return;
  const thread = state.selected ? threadById(state.selected) : null;
  const art = (thread?.artifacts ?? []).find((a) => a.id === artifactId) ?? {
    id: artifactId,
    kind: restored?.artifactKind || 'blueprint',
    summary: restored?.artifactSummary || artifactId,
  };
  state.confirmRevokeShareId = null;
  state.artifactShareModal = {
    artifact: art,
    shares: [],
    loading: true,
    loadError: false,
    showAllShares: false,
    draft: restored?.draft ? { ttl: '7d', titleOverride: '', includeAssets: false, excludedRelKeys: [], ...restored.draft } : { ttl: '7d', titleOverride: '', includeAssets: false, excludedRelKeys: [] },
    flagged: restored?.flagged ?? null,
  };
  state.dialog = { type: 'artifact-share', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
  drawn.delete('dialog');
  renderDialog();
  await loadSharesForModal(artifactId);
}

async function loadSharesForModal(artifactId, { silent = false } = {}) {
  if (!artifactId) return;
  const seq = ++state.shareModalFetchSeq;
  if (!silent && state.artifactShareModal?.artifact?.id === artifactId) {
    state.artifactShareModal.loading = true;
    state.artifactShareModal.loadError = false;
    bumpDialog();
  }
  try {
    const { status, data } = await request(`/app/api/artifacts/shares?artifactId=${encodeURIComponent(artifactId)}`);
    if (seq !== state.shareModalFetchSeq || state.artifactShareModal?.artifact?.id !== artifactId) return;
    if (status === 200 && Array.isArray(data?.shares)) {
      state.artifactShareModal.shares = data.shares;
      state.artifactShareModal.artifact = { ...state.artifactShareModal.artifact,
        images: data.images ?? [], embeddedImages: data.embeddedImages };
      state.artifactShareModal.loadError = false;
    } else if (status !== 401) {
      state.artifactShareModal.loadError = true;
    }
  } catch {
    if (seq === state.shareModalFetchSeq && state.artifactShareModal?.artifact?.id === artifactId) {
      state.artifactShareModal.loadError = true;
    }
  } finally {
    if (seq === state.shareModalFetchSeq && state.artifactShareModal?.artifact?.id === artifactId) {
      state.artifactShareModal.loading = false;
      bumpDialog();
    }
  }
}

async function createArtifactShare({ confirmHighRiskRedaction = false } = {}) {
  const modal = state.artifactShareModal;
  if (!modal || state.artifactShareBusy) return;
  state.artifactShareBusy = true;
  bumpDialog();
  try {
    const { ttl, titleOverride, includeAssets } = modal.draft;
    const { status, data } = await request(`/app/api/artifacts/${encodeURIComponent(modal.artifact.id)}/share`, {
      ttl,
      ...(titleOverride?.trim() ? { titleOverride: titleOverride.trim() } : {}),
      includeAssets: includeAssets === true,
      excludedRelKeys: modal.draft.excludedRelKeys ?? [],
      copies: includeAssets ? Object.values(modal.draft.copies ?? {}).filter(c=>!modal.draft.excludedRelKeys.includes(c.relKey)) : [],
      ...(confirmHighRiskRedaction ? { confirmHighRiskRedaction: true } : {}),
    });
    if (status === 403 && data?.error === 'reauth_required') {
      saveReauthResume({
        kind: 'artifact-share',
        threadId: state.selected,
        artifactId: modal.artifact.id,
        artifactKind: modal.artifact.kind ?? null,
        artifactSummary: modal.artifact.summary ?? null,
        draft: modal.draft,
        flagged: modal.flagged,
      });
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if (status === 409 && data?.error === 'redaction_confirmation_required') {
      modal.flagged = {
        findings: data.findings ?? [],
        preview: data.preview ?? '',
        requiresReauth: Boolean(data.requiresReauth),
      };
      return;
    }
    if ((status === 200 || status === 201) && data?.ok) {
      modal.flagged = null;
      toast(t('artifactShareCreatedToast'));
      await loadSharesForModal(modal.artifact.id);
      return;
    }
    if (status !== 401) toast(t('artifactShareCreateFailed'));
  } catch {
    toast(t('artifactShareCreateFailed'));
  } finally {
    state.artifactShareBusy = false;
    bumpDialog();
  }
}

async function revokeArtifactShareById(shareId) {
  if (!shareId || state.artifactShareBusy) return;
  state.artifactShareBusy = true;
  bumpDialog();
  try {
    const { status, data } = await request(`/app/api/artifacts/shares/${encodeURIComponent(shareId)}/revoke`, {});
    if (status === 403 && data?.error === 'reauth_required') {
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if (status === 200 && data?.ok) {
      toast(t('artifactShareRevokedToast'));
      if (state.dialog?.type === 'artifact-share' && state.artifactShareModal?.artifact?.id) {
        await loadSharesForModal(state.artifactShareModal.artifact.id);
      }
      if (state.dialog?.type === 'account') {
        await loadSettings();
      }
      return;
    }
    if (status !== 401) toast(t('artifactShareRevokeFailed'));
  } catch {
    toast(t('artifactShareRevokeFailed'));
  } finally {
    state.confirmRevokeShareId = null;
    state.artifactShareBusy = false;
    bumpDialog();
  }
}

async function copyArtifactShareUrl(url, shareId = null) {
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    toast(t('artifactShareCopiedToast'));
  } catch {
    const box = shareId
      ? document.querySelector(`[data-share-url-box="${CSS.escape(shareId)}"]`)
      : document.querySelector('.artifact-share-url');
    selectElementText(box);
    toast(t('artifactShareCopyFailed'));
  }
}

async function saveAutoSharePolicy(form) {
  if (state.artifactShareBusy) return;
  const fd = new FormData(form);
  const enabled = fd.get('enabled') === 'on';
  const rawKinds = fd.getAll('kind').map((v) => String(v));
  const ttl = String(fd.get('ttl') ?? '7d');
  const rawTargets = fd.getAll('target').map((v) => String(v));
  if (enabled && (rawKinds.length === 0 || rawTargets.length === 0)) {
    state.autoShareDraft = { enabled, kinds: rawKinds, ttl, targets: rawTargets };
    toast(t('autoShareRequiresKindAndTarget'));
    return;
  }
  const kinds = rawKinds.length > 0 ? rawKinds : (state.autoSharePolicy?.kinds?.length ? state.autoSharePolicy.kinds : ['html_report', 'review_verdict']);
  const targets = rawTargets.length > 0 ? rawTargets : (state.autoSharePolicy?.targets?.length ? state.autoSharePolicy.targets : ['pr_comment', 'outbound_webhook']);
  state.autoShareDraft = { enabled, kinds, ttl, targets };
  state.artifactShareBusy = true;
  bumpDialog();
  try {
    const { status, data } = await request('/app/api/settings/auto-share', { enabled, kinds, ttl, targets }, 'PUT');
    if (status === 403 && data?.error === 'reauth_required') {
      saveReauthResume({ kind: 'auto-share', draft: { enabled, kinds, ttl, targets } });
      location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
      return;
    }
    if (status === 200 && data?.ok && data?.policy) {
      state.autoSharePolicy = data.policy;
      state.autoShareDraft = null;
      toast(t('autoShareSavedToast'));
      return;
    }
    if (status !== 401) toast(t('autoShareSaveFailed'));
  } catch {
    toast(t('autoShareSaveFailed'));
  } finally {
    state.artifactShareBusy = false;
    bumpDialog();
  }
}

// ---- navigation ------------------------------------------------------------------------------------------

const scopeKey = () => (state.selectedRole ? `role:${state.selectedRole}` : (state.selected ?? 'all'));

/** Where the address says we are: a role, a thread, within it one worker's recorded session, and an optional `?project=<slug>` lens. */
const routeFromLocation = () => {
  const project = parseProjectQuerySlug(location.search);
  const query = new URLSearchParams(location.search);
  if (query.get('view') === 'activity') return { activity: activityFilter(query.get('filter')), activityRole:query.get('roleId'), project };
  const roleMatch = /^\/app\/roles\/([\w-]+)\/?$/.exec(location.pathname);
  if (roleMatch) return { thread: null, worker: null, role: roleMatch[1], project };
  const match = /^\/app\/threads\/([\w-]+)(?:\/workers\/([\w.-]+))?\/?$/.exec(location.pathname);
  return { thread: match?.[1] ?? null, worker: match?.[2] ?? null, role: null, project };
};

function go({ thread = null, worker = null, role = null, project = undefined, activity = null, activityRole = activity ? state.activityRole : null } = {}, { push = true } = {}) {
  const nextRole = !thread && role && roleById(role) ? role : null;
  const next = !nextRole && thread && threadById(thread) ? thread : null;
  const nextWorker = next && worker && threadById(next).workers.some((entry) => entry.id === worker) ? worker : null;
  const nextProject = project === undefined
    ? state.projectSlug
    : (project
      ? (state.snapshot
        ? (resolveActiveProjectLens(state.snapshot.projects, project)?.slug ?? null)
        : parseProjectQuerySlug(`?project=${project}`))
      : null);
  const input = $('#message-input');
  state.drafts.set(scopeKey(), input.value);
  const changed = activityRole !== state.activityRole || activity !== state.activity || next !== state.selected || nextWorker !== state.session || nextRole !== state.selectedRole;
  const projectChanged = nextProject !== state.projectSlug;
  state.review = null;
  drawn.delete('review');
  state.activityRole=activityRole;
  state.activity = activity;
  if (changed || projectChanged) {
    state.visit = {};
    undoWindow.cancel();
    $('#activity-view .activity-list').replaceChildren();
  }
  if (changed) {
    state.replyTo = null;
    state.historySlice = null;
  }
  state.selectedRole = nextRole;
  state.selected = next;
  state.session = nextWorker;
  state.projectSlug = nextProject;
  input.value = state.drafts.get(scopeKey()) ?? '';
  const sideLocked = isSideAskInput(input.value) && state.sideAskingScopes.has(activeScopeId());
  $('#send-button').disabled = state.changingModel || sideLocked || !canSubmitComposerText(input.value);
  if (push && (changed || projectChanged)) history.pushState(null, '', activity ? activityHref(activity, nextProject, state.activityRole) : urlFor(next, nextWorker, nextRole, nextProject));
  setMobile(activity ? 'activity' : 'chat');
  releaseDetailsOverlay({ restoreFocus: false });
  resizeInput();
  renderAll({ stick: changed });
  if (nextRole && changed) void loadRolesDetail();
  if (changed) void ensureScopePage(true);
  markSelectedRead();
  subscribeThread();
}

const select = (threadId, options) => go({ thread: threadId }, options);

/** The session the thread's "Agent sessions" tab opens: the one working now, else the newest. */
function latestWorker(thread) {
  const newest = [...thread.workers].sort((a, b) => b.createdAt - a.createdAt);
  return newest.find(isActiveWorker) ?? newest[0] ?? null;
}

function setMobile(view) {
  $('#workspace').dataset.mobile = view;
  syncDetailButton();
  for (const button of document.querySelectorAll('[data-mobile-view]')) {
    const active = button.dataset.mobileView === view;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function sidebarOpen() {
  return matchMedia('(max-width: 650px)').matches ? $('#workspace').dataset.mobile === 'threads' : !$('#workspace').classList.contains('sidebar-hidden');
}

function toggleSidebar() {
  if (matchMedia('(max-width: 650px)').matches) return setMobile(sidebarOpen() ? 'chat' : 'threads');
  $('#workspace').classList.toggle('sidebar-hidden');
  try { localStorage.setItem('otto.sidebar.hidden', String(!sidebarOpen())); } catch { /* Storage may be unavailable. */ }
  syncDetailButton();
  resizeInput();
}

function detailsOpen() {
  const workspace = $('#workspace');
  return detailsMedia.matches ? detailsOverlay !== null : !workspace.classList.contains('context-hidden');
}

function syncDetailButton() {
  for (const button of document.querySelectorAll('.sidebar-toggle')) button.setAttribute('aria-expanded', String(sidebarOpen()));
  for (const button of document.querySelectorAll('.detail-toggle')) button.setAttribute('aria-expanded', String(detailsOpen()));
}

function detailControls() {
  return [...$('#context-panel').querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')]
    .filter((element) => element.tabIndex >= 0 && !element.disabled && !element.closest('[hidden], [inert]') && element.getClientRects().length);
}

function focusDetails() {
  (detailControls()[0] ?? $('#context-panel')).focus({ preventScroll: true });
}

function releaseDetailsOverlay({ restoreFocus = true } = {}) {
  if (!detailsOverlay) return;
  const { returnFocus, background } = detailsOverlay;
  detailsOverlay = null;
  $('#workspace').classList.remove('context-overlay');
  const panel = $('#context-panel');
  panel.removeAttribute('role');
  panel.removeAttribute('aria-modal');
  for (const element of background) element.inert = false;
  syncDetailButton();
  if (restoreFocus && returnFocus?.isConnected && returnFocus.getClientRects().length && !returnFocus.closest('[inert]')) returnFocus.focus({ preventScroll: true });
}

function openDetails() {
  if (detailsMedia.matches) {
    if (detailsOverlay) return;
    const panel = $('#context-panel');
    for (const popover of document.querySelectorAll(':popover-open')) if (!panel.contains(popover)) popover.hidePopover();
    const background = [...$('#workspace').children].filter((element) => element !== panel && !element.classList.contains('panel-scrim') && !element.inert);
    detailsOverlay = { returnFocus: document.activeElement, background };
    $('#workspace').classList.add('context-overlay');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    for (const element of background) element.inert = true;
    focusDetails();
  } else {
    $('#workspace').classList.remove('context-hidden');
    try { localStorage.setItem('otto.context.hidden', 'false'); } catch { /* Storage may be unavailable. */ }
  }
  syncDetailButton();
}

function closeDetails() {
  releaseDetailsOverlay();
  if (!detailsMedia.matches) {
    $('#workspace').classList.add('context-hidden');
    try { localStorage.setItem('otto.context.hidden', 'true'); } catch { /* Storage may be unavailable. */ }
  }
  syncDetailButton();
}

function changeLanguage(locale) {
  if (!setLocale(locale)) return;
  renderAll();
  state.viewer?.handle.relabel();
  resizeInput();
}

function jumpTo(messageId) {
  const message = state.snapshot.messages.find((entry) => entry.id === messageId);
  if (!message) return false;
  if (state.activity || (state.selected && message.threadId !== state.selected)) select(message.threadId);
  setMobile('chat');
  releaseDetailsOverlay({ restoreFocus: false });
  const target = document.getElementById(messageId);
  if (!target) return false;
  target.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 1600);
  return true;
}

// ---- events -----------------------------------------------------------------------------------------------

$('#composer-form').addEventListener('submit', (event) => {
  event.preventDefault();
  send();
});
$('#message-input').addEventListener('input', () => {
  const val = $('#message-input').value;
  const sideLocked = isSideAskInput(val) && state.sideAskingScopes.has(activeScopeId());
  $('#send-button').disabled = state.changingModel || sideLocked || !canSubmitComposerText(val);
  resizeInput();
  renderComposer();
});
$('#feed').addEventListener('scroll', () => {
  const feed = $('#feed');
  if (feed.scrollTop < 36 && !state.historySlice) {
    const page = state.threadPages.get(pageKeyFor(state.selected, state.homeMode, state.selectedRole));
    if (page?.initialized && page.hasOlder && !page.loading) void loadOlderMessages();
  }
}, { passive: true });
let lastImeEndAt = -Infinity;
document.addEventListener('compositionend', (event) => {
  lastImeEndAt = event.timeStamp;
}, true);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target?.tagName === 'INPUT' && event.target.form && isImeComposing(event, lastImeEndAt)) {
    event.preventDefault();
  }
}, true);
$('#message-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event, lastImeEndAt)) {
    event.preventDefault();
    $('#composer-form').requestSubmit();
  }
});
$('#thread-search').addEventListener('input', (event) => {
  state.filter = event.target.value;
  if (state.snapshot) renderSidebar();
});
window.addEventListener('popstate', () => go(routeFromLocation(), { push: false }));
window.addEventListener('message', (event) => { artifactFrames.handleWindowMessage(event); });
window.addEventListener('resize', () => {
  syncDetailButton();
  resizeInput();
});
detailsMedia.addEventListener('change', () => {
  releaseDetailsOverlay();
  syncDetailButton();
});
window.addEventListener('storage', (event) => {
  if (event.key === 'pip.locale') changeLanguage(event.newValue === 'zh' ? 'zh' : 'en');
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  void refresh();
  if (socket && socket.readyState > 1 && !state.fatal) connect();
});
let backdropPointerDownOutside = false;
$('#dialog').addEventListener('close', () => {
  if (!$('#dialog').open) {
    searchPalette.abort();
    accountSlots.onDialogClose();
    discardDialogDrafts();
    state.dialog = null;
    state.modelDraft = null;
    state.revealedApiToken = null;
    state.confirmRevokeApiTokenId = null;
    state.confirmRevokeShareId = null;
    state.artifactShareModal = null;
    state.autoShareDraft = null;
    state.autoShareShowAll = false;
    drawn.delete('dialog');
    backdropPointerDownOutside = false;
  }
});
$('#dialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  closeDialog({ confirmDirty: true });
});
$('#dialog').addEventListener('pointerdown', (event) => {
  backdropPointerDownOutside = event.button === 0
    && event.target === $('#dialog')
    && isPointOutsideRect(event, $('#dialog').getBoundingClientRect());
});
$('#dialog').addEventListener('pointerup', (event) => {
  const shouldDismiss = backdropPointerDownOutside
    && event.button === 0
    && event.target === $('#dialog')
    && isPointOutsideRect(event, $('#dialog').getBoundingClientRect());
  backdropPointerDownOutside = false;
  if (shouldDismiss && $('#dialog').open && !isDialogLightDismissBlocked()) closeDialog();
});
$('#dialog').addEventListener('pointercancel', () => {
  backdropPointerDownOutside = false;
});
document.addEventListener('keydown', (event) => {
  if ($('#owner-handoff')?.open) return;
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
    if (!state.onboarding && !state.fatal && !isDialogBusy()) {
      event.preventDefault();
      if ($('#dialog').open && state.dialog?.type === 'search') {
        closeDialog();
      } else {
        if ($('#dialog').open && hasUnsavedDialogDraft() && typeof window.confirm === 'function' && !window.confirm(t('unsavedChangesConfirm'))) return;
        openSearchPalette();
      }
    }
    return;
  }
  if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !$('#dialog').open && !state.onboarding && !state.fatal) {
    const active = document.activeElement;
    const inField = active && (active.matches?.('input, textarea, select, [contenteditable="true"]') || active.isContentEditable);
    if (!inField) {
      event.preventDefault();
      releaseDetailsOverlay({ restoreFocus: false });
      if (!matchMedia('(max-width: 650px)').matches && !sidebarOpen()) toggleSidebar();
      setMobile('threads');
      $('#thread-search').focus();
      return;
    }
  }
  if (!detailsOverlay || $('#dialog').open) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeDetails();
  } else if (event.key === 'Tab') {
    const controls = detailControls();
    const edge = event.shiftKey ? controls[0] : controls.at(-1);
    if (!controls.length || document.activeElement === edge || !$('#context-panel').contains(document.activeElement)) {
      event.preventDefault();
      ((event.shiftKey ? controls.at(-1) : controls[0]) ?? $('#context-panel')).focus();
    }
  }
});
document.addEventListener('focusin', (event) => {
  if (detailsOverlay && !$('#dialog').open && !$('#context-panel').contains(event.target)) focusDetails();
});

document.addEventListener('click', (event) => {
  const roleLink = event.target.closest('a[data-nav-role]');
  if (roleLink && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    closeDialog();
    go({ role: roleLink.dataset.navRole });
    return;
  }
  const link = event.target.closest('a[data-nav]');
  if (link && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    closeDialog();
    if (link.dataset.nav === 'activity') return go({ activity: state.activity ?? 'needs' });
    go(link.dataset.nav === 'all' ? {} : { thread: link.dataset.nav, worker: link.dataset.worker ?? null });
    return;
  }
  const button = event.target.closest('button');
  if (!button) return;
  const { dataset } = button;
  if (dataset.locale) return changeLanguage(dataset.locale);
  if (['cold-handoff-worker', 'handoff-worker'].includes(dataset.action) && dataset.warm !== 'true' &&
      !window.confirm(t('activityConfirm', { action: button.textContent + ' · ' + dataset.worker }))) return;
  if (dataset.mobileView === 'activity') return go({ activity: state.activity ?? 'needs' });
  if (dataset.mobileView === 'chat' && (state.review || state.activity)) return go({ thread: state.selected });
  if (dataset.mobileView) return setMobile(dataset.mobileView);
  if (dataset.cardFrameAction === 'toggle-card-frame') {
    const cardId = dataset.card;
    if (!cardId) return;
    if (state.openCardFrames.has(cardId)) state.openCardFrames.delete(cardId);
    else {
      state.openCardFrames.add(cardId);
      if (dataset.artifact) void artifactFrames.ensureArtifactFrameUrl(dataset.artifact);
    }
    renderFeed(false);
    renderContext();
    drawActivity();
    return;
  }
  if (dataset.cardFrameAction === 'reload-card-frame') {
    if (dataset.artifact) {
      void artifactFrames.ensureArtifactFrameUrl(dataset.artifact, { force: true });
    }
    return;
  }
  if (dataset.card && dataset.action && !['preview-skill-offer', 'open-artifact-dialog'].includes(dataset.action)) {
    if (dataset.action.startsWith('open_role:')) {
      const targetRoleId = dataset.action.slice('open_role:'.length);
      if (targetRoleId) {
        closeDialog();
        go({ role: targetRoleId });
      }
      return;
    }
    if (dataset.action.startsWith('open_thread:')) {
      const targetThreadId = dataset.action.slice('open_thread:'.length);
      if (targetThreadId) {
        closeDialog();
        go({ thread: targetThreadId });
      }
      return;
    }
    const cardNote = state.cardAnnotations.get(dataset.card);
    return void decideCard(button, {
      ...(dataset.repoId ? { repoId: dataset.repoId } : {}),
      ...(dataset.targetMode ? { targetMode: dataset.targetMode } : {}),
      ...(dataset.targetToken ? { targetToken: dataset.targetToken } : {}),
      ...(cardNote ? { note: cardNote } : {}),
    });
  }
  if (dataset.view) {
    const thread = state.selected ? threadById(state.selected) : null;
    if (!thread) return;
    if (dataset.view === 'conversation') return go({ thread: thread.id });
    const worker = latestWorker(thread);
    return worker ? go({ thread: thread.id, worker: worker.id }) : undefined;
  }
  if (dataset.reply) {
    if (state.activity) select(state.snapshot.attention.find(c => c.id === dataset.reply)?.threadId ?? null);
    releaseDetailsOverlay({ restoreFocus: false });
    setMobile('chat');
    state.replyTo = dataset.reply;
    renderComposer();
    $('#message-input').focus();
    return;
  }
  if (dataset.retry) {
    const entry = state.pending.get(dataset.retry);
    if (entry) void postMessage(entry);
    return;
  }
  if (dataset.selectRole) {
    closeDialog();
    return go({ role: dataset.selectRole });
  }
  if (dataset.select) {
    closeDialog();
    return select(dataset.select === 'all' ? null : dataset.select);
  }
  if (dataset.jump) return jumpTo(dataset.jump);
  switch (dataset.action) {
    case 'stop-turn': return void stopTurn();
    case 'provider': return openProvider(dataset.provider);
    case 'provider-variant': return selectProviderVariant(dataset.provider);
    case 'test-model': return void testModel();
    case 'model-draft': return void modelDraftAction(dataset);
    case 'toggle-key':
      state.dialog.showKey = !state.dialog.showKey;
      return bumpDialog();
    case 'retry-settings': return void loadSettings(!state.setupChecked);
    case 'setup-back': return setSetupStep('model');
    case 'setup-next': return setSetupStep('security');
    case 'setup-finish': return finishSetup();
    case 'global-search': return openSearchPalette();
    case 'exit-history-slice':
      state.historySlice = null;
      drawn.delete('feed');
      return renderFeed(true);
    case 'all': return select(null);
    case 'new': return openSubtopicDialog('create');
    case 'edit-thread': {
      const target = dataset.thread ? threadById(dataset.thread) : (state.selected ? threadById(state.selected) : null);
      if (target) openSubtopicDialog('edit', target);
      return;
    }
    case 'toggle-thread-workers': {
      const tid = dataset.thread;
      if (!tid) return;
      if (state.unfoldedThreads.has(tid)) state.unfoldedThreads.delete(tid);
      else state.unfoldedThreads.add(tid);
      return renderSidebar();
    }
    case 'set-home-mode': {
      const nextMode = dataset.mode === 'all' ? 'all' : 'focused';
      if (state.homeMode === nextMode) return;
      state.homeMode = nextMode;
      try { localStorage.setItem('otto.home.mode', nextMode); } catch { /* ignore */ }
      drawn.delete('feed');
      renderFeed(false);
      void ensureScopePage(true);
      return;
    }
    case 'load-older': return void loadOlderMessages();
    case 'control-plane': return openDialog('control-plane');
    case 'roles': return openControlPlaneTab('roles');
    case 'projects': return openControlPlaneTab('projects');
    case 'profiles':
      state.dialog = { type: 'control-plane', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
      drawn.delete('dialog');
      controlPlane.open('profiles');
      return renderDialog();
    case 'telemetry':
      state.dialog = { type: 'control-plane', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
      drawn.delete('dialog');
      controlPlane.open('telemetry');
      return renderDialog();
    case 'repo-skills':
      if (!canSwitchDialog()) return;
      state.dialog = { type: 'control-plane', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
      drawn.delete('dialog');
      controlPlane.open('skills');
      return renderDialog();
    case 'machine-skills':
      if (!canSwitchDialog()) return;
      state.dialog = { type: 'control-plane', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
      drawn.delete('dialog');
      controlPlane.open('skills', { deviceId: dataset.machine });
      return renderDialog();
    case 'worktree-audit':
      if (!canSwitchDialog()) return;
      state.dialog = { type: 'control-plane', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
      drawn.delete('dialog');
      controlPlane.open('worktrees');
      return renderDialog();
    case 'machine-worktrees':
      if (!canSwitchDialog()) return;
      state.dialog = { type: 'control-plane', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
      drawn.delete('dialog');
      controlPlane.open('worktrees', { deviceId: dataset.machine });
      return renderDialog();
    case 'machines': return openDialog('machines');
    case 'account': return openDialog('account');
    case 'scope': return openDialog('scope');
    case 'close-dialog': return closeDialog({ confirmDirty: true });
    case 'sidebar': return toggleSidebar();
    case 'details': return detailsOpen() ? closeDetails() : openDetails();
    case 'attention': return go({ activity: 'needs' });
    case 'review-changes': return openReview(dataset.thread || state.selected, dataset.worker, dataset.group);
    case 'undo-decision': return undoWindow.cancel();
    case 'close-details': return closeDetails();
    case 'clear-search':
      state.filter = '';
      $('#thread-search').value = '';
      renderSidebar();
      return $('#thread-search').focus();
    case 'clear-reply':
      state.replyTo = null;
      return renderComposer();
    case 'sign-out': return void signOut();
    case 'push-enable': return void enablePush();
    case 'push-disable': return void disablePush();
    case 'push-test': return void testPush();
    case 'push-quiet': return void setPushQuiet(!state.pushQuiet);
    case 'create-pairing': return void createPairing();
    case 'copy-pairing': return void copyPairing();
    case 'copy-upgrade-cmd': return void copyUpgradeCommand();
    case 'reconcile-worker': return void reconcileWorker(dataset.worker);
    case 'agent-model-refresh': return void refreshAgentModels(button);
    case 'directory-open': return openDirectoryPicker(dataset.machine);
    case 'directory-navigate': return void browseDirectory(dataset.path);
    case 'directory-manual': {
      const dialog = state.dialog;
      dialog.manual = !dialog.manual;
      const form = state.directoryForms.get(dialog.deviceId);
      if (form?.state === 'editing') form.path = dialog.browse.listing?.path ?? '';
      dialog.initialManualPath = form?.path ?? '';
      bumpDialog();
      if (dialog.manual) document.getElementById(`directory-path-${dialog.deviceId}`)?.focus();
      return;
    }
    case 'directory-add-current': {
      const dialog = state.dialog;
      const form = state.directoryForms.get(dialog.deviceId);
      if (form?.state !== 'retry') {
        if (dialog.browse.state !== 'ready') return;
        state.directoryForms.set(dialog.deviceId, { state: 'editing', path: dialog.browse.listing.path });
      }
      return void submitDirectory(dialog.deviceId);
    }
    case 'directory-close':
      if (state.dialog?.type === 'directory') return closeDialog({ confirmDirty: true });
      state.directoryForms.delete(dataset.machine);
      return bumpDialog();
    case 'revoke':
      state.dialog.confirm = dataset.machine;
      return bumpDialog();
    case 'import-models': return void importModels();
    case 'catalog-model': {
      const provider = state.settings.providers.find((entry) => entry.id === state.modelDraft?.provider);
      state.modelDraft.customModel = false;
      state.modelDraft.modelId = provider?.models[0]?.id ?? '';
      state.dialog.test = null;
      return bumpDialog();
    }
    case 'revoke-no':
      state.dialog.confirm = null;
      return bumpDialog();
    case 'revoke-yes': return void revokeMachine(dataset.machine);
    case 'passkey-remove':
      securityState().confirm = dataset.passkey;
      return bumpDialog();
    case 'passkey-remove-no':
      securityState().confirm = null;
      return bumpDialog();
    case 'passkey-remove-yes': return void removePasskey(dataset.passkey);
    case 'session-revoke': return void revokeSessionById(dataset.session);
    case 'session-revoke-others': return void revokeOtherSessions();
    case 'settings-tab':
      if (dataset.tab) {
        state.settingsTab = dataset.tab;
        state.confirmRevokeApiTokenId = null;
        state.confirmRevokeShareId = null;
        if (state.dialog) state.dialog.confirm = null;
        return bumpDialog();
      }
      return;
    case 'api-token-create-automation': return void createApiToken({ preset: 'automation' });
    case 'api-token-revoke':
      state.confirmRevokeApiTokenId = dataset.token ?? null;
      return bumpDialog();
    case 'api-token-revoke-confirm': return void revokeApiTokenById(dataset.token);
    case 'api-token-revoke-cancel':
      state.confirmRevokeApiTokenId = null;
      return bumpDialog();
    case 'api-token-toggle-inactive':
      state.apiTokensShowInactive = !state.apiTokensShowInactive;
      return bumpDialog();
    case 'api-token-copy': return void copyRevealedApiToken();
    case 'api-token-dismiss':
      state.revealedApiToken = null;
      return bumpDialog();
    case 'toggle-archived':
      state.showArchived = !state.showArchived;
      renderSidebar();
      return void refresh();
    case 'toggle-diff': return toggleWorkerDiff(dataset.worker);
    case 'refresh-diff': return void loadWorkerDiff(dataset.worker, true);
    case 'toggle-artifact': return void toggleThreadArtifact(dataset.artifact, dataset.artifactKind ?? '');
    case 'reload-artifact-frame':
      if (dataset.artifact) void artifactFrames.ensureArtifactFrameUrl(dataset.artifact, { force: true });
      return;
    case 'open-artifact-dialog': {
      const aid = dataset.artifact;
      if (!aid) return;
      state.dialog = { type: 'artifact-preview', rev: 0, artifactId: aid, cardId: dataset.card || null, returnFocus: dataset.focus ?? null };
      drawn.delete('dialog');
      renderDialog();
      void artifactFrames.ensureArtifactFrameUrl(aid);
      return;
    }
    case 'copy-artifact': return void copyThreadArtifact(dataset.artifact);
    case 'open-artifact-share': return void openArtifactShareDialog(dataset.artifact);
    case 'artifact-share-confirm-flagged': return void createArtifactShare({ confirmHighRiskRedaction: true });
    case 'artifact-share-copy': return void copyArtifactShareUrl(dataset.url, dataset.share ?? null);
    case 'artifact-share-revoke':
      state.confirmRevokeShareId = dataset.share ?? null;
      return bumpDialog();
    case 'artifact-share-revoke-confirm': return void revokeArtifactShareById(dataset.share);
    case 'artifact-share-revoke-cancel':
      state.confirmRevokeShareId = null;
      return bumpDialog();
    case 'artifact-share-retry-load':
      if (state.artifactShareModal?.artifact?.id) void loadSharesForModal(state.artifactShareModal.artifact.id);
      return;
    case 'artifact-share-modal-toggle-all':
      if (state.artifactShareModal) {
        state.artifactShareModal.showAllShares = !state.artifactShareModal.showAllShares;
        return bumpDialog();
      }
      return;
    case 'artifact-share-toggle-all':
      state.autoShareShowAll = !state.autoShareShowAll;
      return bumpDialog();
    case 'select-diff-file': return selectWorkerDiffFile(dataset.worker, dataset.path);
    case 'open-diff-dialog': return openReview(state.selected, dataset.worker);
    case 'open-checkpoint':
      state.dialog = { type: 'checkpoint', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
      drawn.delete('dialog');
      checkpointModal.open(dataset.worker, dataset.thread);
      return renderDialog();
    case 'preview-skill-offer': {
      const offer = state.snapshot?.messages.find((m) => m.id === dataset.card)?.skillOffer
        ?? state.snapshot?.attention.find((a) => a.id === dataset.card)?.skillOffer;
      if (!offer) return;
      state.dialog = { type: 'checkpoint', rev: 0, pairing: null, confirm: null, passkeyAdd: null };
      drawn.delete('dialog');
      checkpointModal.openSkillOffer(offer);
      return renderDialog();
    }
    case 'stop-worker': return void stopWorkerInline(dataset.worker, dataset.thread);
    case 'stop-thread-workers': return void stopThreadWorkers(dataset.thread);
    case 'cancel-thread-orchestration': return void cancelThreadOrchestration(dataset.thread);
    case 'cancel-thread-plans': return void cancelThreadPlans(dataset.thread);
    case 'cancel-thread-followup': return void mutateThreadPlanItem({ action: 'cancel_followup', followupId: dataset.followup }, `f:${dataset.followup}`);
    case 'cancel-thread-watch': return void mutateThreadPlanItem({ action: 'cancel_pr_watch', watchId: dataset.watch }, `w:${dataset.watch}`);
    case 'open-pr-diagnosis': return openPrDiagnosisDialog(dataset.watch, { head: dataset.head || null, threadId: dataset.thread || null, url: dataset.url || null });
    case 'prefill-pr-fix': return void prDiagnosisModal.prefillQuickFix(dataset.watch, { head: dataset.head || null, threadId: dataset.thread || null, url: dataset.url || null });
    case 'pause-thread-routine': return void mutateThreadPlanItem({ action: 'pause_routine', routineId: dataset.routine, paused: true }, `r:${dataset.routine}`);
    case 'archive-thread': return void archiveThread(dataset.thread, true, 'auto');
    case 'unarchive-thread': return void archiveThread(dataset.thread, false);
    case 'rotate-thread-session': return void rotateThreadSession(dataset.thread);
    case 'archive-confirm-keep': return void archiveThread(dataset.thread, true, 'keep');
    case 'archive-confirm-force': return void archiveThread(dataset.thread, true, 'force');
    default: if (dataset.action) accountSlots.handleAction(dataset.action, dataset);
  }
});

// Draft values stay outside redraw signatures so refreshes preserve typing and focus.
const MODEL_CUSTOM = '__custom';
const ALL_THINKING_LEVELS = ['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const DECLARABLE_THINKING_LEVELS = ALL_THINKING_LEVELS.filter((level) => level !== 'auto');

/** The owner's written-down level list for a gateway model: Pi reads this from its catalog,
 * a gateway has no catalog entry, so the JSON field takes its place. Returns null when empty,
 * undefined when unreadable (so the field can say so instead of quietly showing every level). */
function parseDeclaredLevels(text) {
  if (!text || !text.trim()) return null;
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  let listed;
  if (Array.isArray(raw)) listed = raw;
  else if (raw && typeof raw === 'object' && Array.isArray(raw.thinkingLevels)) listed = raw.thinkingLevels;
  else if (raw && typeof raw === 'object' && raw.thinkingLevelMap && typeof raw.thinkingLevelMap === 'object' && !Array.isArray(raw.thinkingLevelMap)) listed = Object.entries(raw.thinkingLevelMap).filter(([, value]) => value !== null).map(([name]) => name);
  else return undefined;
  if (!listed.length || listed.some((name) => !DECLARABLE_THINKING_LEVELS.includes(name))) return undefined;
  return DECLARABLE_THINKING_LEVELS.filter((name) => listed.includes(name));
}

function savedThinkingJson(provider, modelId) {
  return (state.settings?.savedModels ?? []).find((entry) => entry.provider === provider && entry.modelId === modelId)?.thinkingJson ?? '';
}

/** Measured (probe) levels for a saved gateway model; null when it was never successfully probed. */
function measuredThinkingLevels(provider, modelId) {
  return (state.settings?.thinkingProbes ?? []).find((entry) => entry.provider === provider && entry.modelId === modelId)?.acceptedLevels ?? null;
}

/** Compatible endpoints have no catalog entry, so the picker offers, in order: what a probe
 * measured, then the owner's own declaration, then every level (unverified) — never a dead stub. */
function compatibleThinkingLevels(provider, modelId) {
  const known = measuredThinkingLevels(provider, modelId)
    ?? (state.settings?.savedModels ?? []).find((entry) => entry.provider === provider && entry.modelId === modelId)?.thinkingLevels
    ?? null;
  return known?.length ? ['auto', ...known] : [...ALL_THINKING_LEVELS];
}

const MODEL_DRAFT_FIELDS = { 'model-provider-custom': 'provider', 'model-id-custom': 'modelId', 'model-base-url': 'baseUrl', 'model-headers': 'headersJson', 'model-levels-json': 'thinkingJson', 'model-key': 'apiKey' };
document.addEventListener('input', (event) => {
  if (event.target.id === 'directory-browse-path' && state.dialog?.type === 'directory') state.dialog.pathDraft = event.target.value;
  const directory = state.directoryForms.get(event.target.dataset?.directoryPath);
  if (directory && (directory.state === 'editing' || directory.state === 'failed')) directory.path = event.target.value;
  const field = MODEL_DRAFT_FIELDS[event.target.id];
  if (field && state.modelDraft) {
    state.dialog.test = null;
    state.dialog.saveError = false;
    $('#model-test-result')?.replaceChildren();
    const isSelect = event.target.tagName === 'SELECT';
    state.modelDraft[field] = isSelect && event.target.value === MODEL_CUSTOM ? '' : event.target.value;
    if (field === 'baseUrl' || field === 'apiKey' || field === 'headersJson') state.dialog.importedModels = null;
    if (field === 'modelId' || field === 'provider' || field === 'baseUrl' || field === 'apiKey' || field === 'headersJson') state.dialog.acceptedThinkingLevels = null;
    if (field === 'thinkingJson') {
      bumpDialog();
      return;
    }
    if (field === 'baseUrl') $('#provider-endpoint')?.replaceChildren(document.createTextNode(state.modelDraft.baseUrl.trim() || state.settings.providers.find((entry) => entry.id === state.modelDraft.provider)?.models.find((entry) => entry.id === state.modelDraft.modelId)?.baseUrl || t('providerEndpointUnknown')));
    if (isSelect) {
      bumpDialog();
      if (event.target.value === MODEL_CUSTOM) $('#model-id-custom')?.focus();
    }
  }
  if (event.target.id === 'passkey-label') state.passkeyLabelDraft = event.target.value;
  if ($('#dialog')?.open) syncDialogDismissPolicy();
});
document.addEventListener('change', (event) => {
  if (event.target.id === 'model-auto-test' && state.dialog) {
    state.dialog.autoTest = event.target.checked;
    return bumpDialog();
  }
  if (event.target.id !== 'model-api' || !state.modelDraft) {
    if ($('#dialog')?.open) syncDialogDismissPolicy();
    return;
  }
  state.modelDraft.provider = event.target.value;
  state.modelDraft.thinkingLevel = event.target.value === 'openai-compatible' ? 'auto' : 'off';
  state.dialog.importedModels = null;
  state.dialog.acceptedThinkingLevels = null;
  state.dialog.test = null;
  bumpDialog();
});
document.addEventListener('submit', (event) => {
  if (event.target.dataset.agentModel) {
    event.preventDefault();
    return void saveAgentModel(event.target);
  }
  if (event.target.id === 'directory-browse-form') {
    event.preventDefault();
    return void browseDirectory(state.dialog.pathDraft.trim());
  }
  if (event.target.dataset.directoryMachine) {
    event.preventDefault();
    return void submitDirectory(event.target.dataset.directoryMachine, event.target);
  }
  if (event.target.id === 'model-form') {
    event.preventDefault();
    return void saveModel();
  }
  if (event.target.id === 'passkey-form') {
    event.preventDefault();
    return void addPasskey();
  }
  if (event.target.id === 'quiet-policy-form') {
    event.preventDefault();
    return void saveQuietPolicy(event.target);
  }
  if (event.target.id === 'auto-handoff-form') {
    event.preventDefault();
    return void saveAutoHandoffPolicy(event.target);
  }
  if (event.target.id === 'api-token-form') {
    event.preventDefault();
    return void createApiTokenFromForm(event.target);
  }
  if (event.target.id === 'artifact-share-form') {
    event.preventDefault();
    return void createArtifactShare({ confirmHighRiskRedaction: false });
  }
  if (event.target.id === 'auto-share-form') {
    event.preventDefault();
    return void saveAutoSharePolicy(event.target);
  }
});

// ---- start ----------------------------------------------------------------------------------------------------

applyStatic();
paintIcons();
try {
  $('#workspace').classList.toggle('sidebar-hidden', localStorage.getItem('otto.sidebar.hidden') === 'true');
  $('#workspace').classList.toggle('context-hidden', localStorage.getItem('otto.context.hidden') === 'true');
} catch { /* Storage may be unavailable. */ }
{
  const route = routeFromLocation();
  state.activityRole=route.activityRole ?? null;
  state.activity = route.activity ?? null;
  if (state.activity) setMobile('activity');
  state.selected = route.thread ?? null;
  state.session = route.worker;
  state.selectedRole = route.role ?? null;
  state.projectSlug = route.project;
}
resizeInput();
renderConnection();
void refresh();
setInterval(() => { if (state.snapshot && document.visibilityState === 'visible') void refresh(); }, 60_000);
setInterval(() => { if (state.snapshot && document.visibilityState === 'visible') { renderSidebar(); renderContext(); renderFeed(false); } }, 30_000);
