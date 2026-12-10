// ADR-0025 Owner Workflow Slice 2: shared PR/MR dependency observer status renderer and
// `watch_pr_until_merged` action helper for Thread Dependencies and Control Plane DAG views.
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { formatRelative, safeUrl } from './format.js';
import { localeTag, t, tOr } from './i18n.js';

export const DEP_OBSERVER_I18N_KEYS = [
  'depObsWatchMergedObserved',
  'depObsWatchMergedPending',
  'depObsWatchCiOnly',
  'depObsWatchInactive_expired',
  'depObsWatchInactive_cancelled',
  'depObsWatchInactive_completed',
  'depObsViewWatchBtn',
  'depObsWebhookObserved',
  'depObsWebhookUnconfirmed',
  'depObsWebhookPaused',
  'depObsNoObserverWarn',
  'depObsLegacyGitlabWarn',
  'depObsGitlabWebhookHint',
  'depObsWatchUntilMergedBtn',
  'depObsWatchingBusy',
  'depObsWatchStartedToast',
  'depObsWatchErr_active_watch_limit',
  'depObsWatchErr_failed',
];

export function prObserverWatchErrorKey(code) {
  if (code === 'active_watch_limit') return 'depObsWatchErr_active_watch_limit';
  return 'depObsWatchErr_failed';
}

export async function postWatchPrUntilMerged({ request, uuid, toast, threadId, prUrl, onSuccess }) {
  try {
    const { status, data } = await request('/app/api/schedules', {
      id: uuid(),
      action: 'watch_pr_until_merged',
      threadId,
      prUrl,
    });
    if (status === 200 && data?.ok) {
      toast(t('depObsWatchStartedToast'));
      await onSuccess?.();
      return true;
    }
    if (status !== 401) toast(t(prObserverWatchErrorKey(data?.error)));
    return false;
  } catch {
    toast(t('depObsWatchErr_failed'));
    return false;
  }
}

function formatAgo(ts, nowMs) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const refNow = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  return formatRelative(ts, refNow, localeTag(), t('justNow'));
}

export function renderPrEdgeObserverBlock({
  edge,
  nowMs,
  busy = false,
  watchBusy = false,
  onOpenWatch = null,
  onStartMergeWatch = null,
  onOpenManualManage = null,
}) {
  const obs = edge?.prObserver;
  if (!obs || edge?.status !== 'blocking' || edge?.satisfyOn !== 'pr_merged') return null;

  const href = obs.prUrl ? safeUrl(obs.prUrl) : null;
  const lines = [
    h('div', { class: 'dep-obs-target' },
      icon('branch'),
      ' ',
      href
        ? h('a', { class: 'cp-ext-link', href, target: '_blank', rel: 'noopener noreferrer' }, obs.displayRef, icon('external'))
        : h('code', null, obs.displayRef)),
  ];

  const watch = obs.watch;
  if (watch?.state === 'watching_merged') {
    const agoText = formatAgo(watch.checkedAt, nowMs);
    const copy = agoText ? t('depObsWatchMergedObserved', { ago: agoText }) : t('depObsWatchMergedPending');
    lines.push(h('div', { class: 'dep-obs-line' },
      h('span', { class: 'cp-badge accent' }, copy),
      onOpenWatch && watch.watchId
        ? [' ', h('button', {
          type: 'button',
          class: 'link-btn',
          dataset: { focus: `dep-obs-watch:${edge.edgeId}` },
          onclick: () => onOpenWatch(watch.watchId),
        }, t('depObsViewWatchBtn'))]
        : null));
  } else if (watch?.state === 'ci_only') {
    lines.push(h('div', { class: 'dep-obs-line' },
      h('span', { class: 'cp-badge warn' }, t('depObsWatchCiOnly')),
      onOpenWatch && watch.watchId
        ? [' ', h('button', {
          type: 'button',
          class: 'link-btn',
          dataset: { focus: `dep-obs-watch:${edge.edgeId}` },
          onclick: () => onOpenWatch(watch.watchId),
        }, t('depObsViewWatchBtn'))]
        : null));
  } else if (watch?.state === 'inactive' && watch.inactiveReason) {
    lines.push(h('div', { class: 'dep-obs-line' },
      h('span', { class: 'cp-badge warn' }, tOr(`depObsWatchInactive_${watch.inactiveReason}`, watch.inactiveReason))));
  }

  const wh = obs.webhook;
  if (wh?.state === 'observed') {
    const agoText = formatAgo(wh.lastObservedAt, nowMs) ?? t('justNow');
    lines.push(h('div', { class: 'dep-obs-line' },
      h('span', { class: 'cp-badge accent' }, t('depObsWebhookObserved', { ago: agoText }))));
  } else if (wh?.state === 'configured_unconfirmed' && !obs.isLegacyHostlessGitlab) {
    lines.push(h('div', { class: 'dep-obs-line' },
      h('span', { class: 'cp-badge' }, t('depObsWebhookUnconfirmed'))));
  } else if (wh?.state === 'paused') {
    lines.push(h('div', { class: 'dep-obs-line' },
      h('span', { class: 'cp-badge warn' }, t('depObsWebhookPaused'))));
  }

  if (obs.isLegacyHostlessGitlab) {
    lines.push(h('p', { class: 'dep-obs-hint is-warn' }, t('depObsLegacyGitlabWarn')));
  } else if (!obs.hasActiveObserver) {
    lines.push(h('p', { class: 'dep-obs-hint is-warn' }, t('depObsNoObserverWarn')));
  }
  if (obs.platform === 'gitlab' && !obs.isLegacyHostlessGitlab && wh?.state !== 'observed') {
    lines.push(h('p', { class: 'dep-obs-hint' }, t('depObsGitlabWebhookHint')));
  }

  const actions = [];
  if (obs.canWatchUntilMerged && onStartMergeWatch && obs.prUrl) {
    actions.push(h('button', {
      type: 'button',
      class: 'cp-mini-btn',
      disabled: busy || watchBusy ? true : null,
      dataset: { focus: `dep-obs-start-watch:${edge.edgeId}` },
      onclick: () => onStartMergeWatch({ edgeId: edge.edgeId, prUrl: obs.prUrl }),
    }, watchBusy ? t('depObsWatchingBusy') : t('depObsWatchUntilMergedBtn')));
  }
  if ((!obs.hasActiveObserver || obs.isLegacyHostlessGitlab || obs.platform === 'gitlab') && onOpenManualManage) {
    actions.push(h('button', {
      type: 'button',
      class: 'link-btn',
      disabled: busy ? true : null,
      dataset: { focus: `dep-obs-manage:${edge.edgeId}` },
      onclick: () => onOpenManualManage(edge),
    }, t('threadDepsManageInCpBtn')));
  }
  if (actions.length > 0) lines.push(h('div', { class: 'dep-obs-actions' }, actions));

  return h('div', { class: 'dep-observer-box', dataset: { edgeObserver: edge.edgeId } }, lines);
}
