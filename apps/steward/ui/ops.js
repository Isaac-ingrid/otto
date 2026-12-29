// System & Ops control plane pane: Storage health, FTS5 integrity/rebuild, autoHops circuit breakers,
// and recent sh_run history (Features F3 + F7). Pure h() DOM builder — zero HTML sinks.
import { h, icon } from './dom.js';
import { formatClock } from './format.js';
import { t } from './i18n.js';

function metrics(...pairs) {
  return h('dl', { class: 'ops-metrics' }, pairs.map(([label, value]) =>
    h('div', null, h('dt', null, t(label)), h('dd', null, value))));
}

export const OPS_I18N_KEYS = [
  'cpTabOps',
  'opsLoading',
  'opsLoadFailed',
  'opsStorageTitle',
  'opsFtsHealthy',
  'opsFtsDegraded',
  'opsPruneDryRunBtn',
  'opsPruneBtn',
  'opsCheckFtsBtn',
  'opsRebuildFtsBtn',
  'opsPrunedToast',
  'opsPruneDryRunSummary',
  'opsFtsCheckedOk',
  'opsFtsCheckedErr',
  'opsFtsRebuiltToast',
  'opsActionFailed',
  'opsTableCol',
  'opsRowsCol',
  'opsBytesCol',
  'opsBreakersTitle',
  'opsBreakersEmpty',
  'opsBreakerTripped',
  'opsBreakerActive',
  'opsResetHopsBtn',
  'opsHopsResetToast',
  'opsRunsTitle',
  'opsRunsEmpty',
];

export function formatCompactBytes(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function createOpsPane(deps) {
  const { request, uuid, toast, touch, openThread, refreshWorkspace } = deps;
  const st = {
    status: 'idle',
    data: null,
    busyAction: null,
  };

  async function load() {
    st.status = 'loading';
    touch();
    try {
      const { status, data } = await request('/app/api/ops');
      if (status === 200 && data) {
        st.data = data;
        st.status = 'ready';
      } else {
        st.status = 'error';
      }
    } catch {
      st.status = 'error';
    }
    touch();
  }

  async function runAction(action, extra = {}) {
    if (st.busyAction) return;
    st.busyAction = `${action}:${extra.threadId ?? ''}`;
    touch();
    try {
      const { status, data } = await request('/app/api/ops', { id: uuid(), action, ...extra });
      if (status === 403 && data?.error === 'reauth_required') {
        location.assign(`/?reauth=1&next=${encodeURIComponent(location.pathname)}`);
        return;
      }
      if (status === 200 && data?.ok) {
        if (data.ops) st.data = data.ops;
        if (action === 'prune_retention') {
          const p = data.pruned ?? {};
          const total =
            (p.eventInbox ?? 0) +
            (p.outbox ?? 0) +
            (p.channelLog ?? 0) +
            (p.inbound ?? 0) +
            (p.outbound ?? 0) +
            (p.webRequests ?? 0) +
            (p.roleSuggestions ?? 0) +
            (p.skippedEvents ?? 0) +
            (p.archivedDiagnosisArtifacts ?? 0) +
            (p.archivedArtifactAssets ?? 0) +
            (p.expiredArtifactStaging ?? 0) +
            (p.apiEvents ?? 0) +
            (p.artifactShares ?? 0);
          st.lastPrune = {
            dryRun: Boolean(extra.dryRun),
            total,
            assets: p.archivedArtifactAssets ?? 0,
            staging: p.expiredArtifactStaging ?? 0,
            events: p.apiEvents ?? 0,
            shares: p.artifactShares ?? 0,
          };
          toast(
            extra.dryRun
              ? t('opsPruneDryRunSummary', st.lastPrune)
              : t('opsPrunedToast', { count: total }),
          );
        } else if (action === 'check_fts') {
          const errDetail = data.fts?.error || 'FTS';
          toast(data.fts?.ok ? t('opsFtsCheckedOk') : t('opsFtsCheckedErr', { error: errDetail }));
        } else if (action === 'rebuild_fts') {
          toast(t('opsFtsRebuiltToast', { count: data.rebuilt?.indexedThreads ?? 0 }));
        } else if (action === 'reset_auto_hops') {
          toast(t('opsHopsResetToast'));
          void refreshWorkspace?.();
        }
      } else {
        toast(t('opsActionFailed'));
      }
    } catch {
      toast(t('opsActionFailed'));
    } finally {
      st.busyAction = null;
      touch();
    }
  }

  function renderStorageSection(data) {
    const storage = data.storage ?? { tables: [], totalRows: 0, totalEstimatedBytes: 0, unprocessedInbox: 0 };
    const fts = data.fts ?? { ok: true, ftsRows: 0, threadRows: 0, error: null };
    return h('section', { class: 'cp-section' },
      h('div', { class: 'cp-section-head' },
        h('div', null,
          h('h4', null, icon('layers'), ' ', t('opsStorageTitle')),
          metrics(['opsRowsCol', storage.totalRows], ['opsBytesCol', formatCompactBytes(storage.totalEstimatedBytes)],
            ['opsPendingEvents', storage.unprocessedInbox])),
        h('span', { class: `badge ${fts.ok ? 'ok' : 'warn'}` },
          fts.ok
            ? t('opsFtsHealthy', { fts: fts.ftsRows, threads: fts.threadRows })
            : t('opsFtsDegraded', { fts: fts.ftsRows, threads: fts.threadRows }))),
      h('div', { class: 'cp-actions-row' },
        h('button', {
          type: 'button',
          class: 'cp-mini-btn',
          disabled: Boolean(st.busyAction),
          onclick: () => void runAction('prune_retention', { dryRun: true }),
        }, t('opsPruneDryRunBtn')),
        h('button', {
          type: 'button',
          class: 'cp-mini-btn',
          disabled: Boolean(st.busyAction),
          onclick: () => void runAction('prune_retention'),
        }, t('opsPruneBtn')),
        h('button', {
          type: 'button',
          class: 'cp-mini-btn',
          disabled: Boolean(st.busyAction),
          onclick: () => void runAction('check_fts'),
        }, t('opsCheckFtsBtn')),
        h('button', {
          type: 'button',
          class: 'cp-mini-btn',
          disabled: Boolean(st.busyAction),
          onclick: () => void runAction('rebuild_fts'),
        }, t('opsRebuildFtsBtn'))),
      st.lastPrune
        ? metrics([st.lastPrune.dryRun ? 'opsEligible' : 'opsPruned', st.lastPrune.total],
          ['opsArchived', st.lastPrune.assets], ['opsStaging', st.lastPrune.staging],
          ['opsEvents', st.lastPrune.events], ['opsLinks', st.lastPrune.shares])
        : null,
      h('div', { class: 'ops-table-wrap' },
        h('table', { class: 'ops-table' },
          h('thead', null,
            h('tr', null,
              h('th', null, t('opsTableCol')),
              h('th', null, t('opsRowsCol')),
              h('th', null, t('opsBytesCol')))),
          h('tbody', null,
            storage.tables.map((row) => h('tr', null,
              h('td', null, h('code', null, row.table)),
              h('td', { class: 'num' }, String(row.rows)),
              h('td', { class: 'num' }, formatCompactBytes(row.estimatedBytes))))))));
  }

  function renderBreakersSection(data) {
    const items = data.circuitBreakers ?? [];
    return h('section', { class: 'cp-section' },
      h('div', { class: 'cp-section-head' },
        h('h4', null, icon('shield'), ' ', t('opsBreakersTitle'))),
      items.length === 0
        ? h('p', { class: 'dialog-hint' }, t('opsBreakersEmpty'))
        : h('div', { class: 'cp-list' },
          items.map((item) => h('div', { class: 'cp-card' },
            h('div', { class: 'cp-card-head' },
              h('button', {
                type: 'button',
                class: 'link-btn',
                onclick: () => openThread?.(item.threadId),
              }, item.title || item.threadId),
              h('span', { class: `badge ${item.tripped ? 'danger' : 'warn'}` },
                item.tripped
                  ? t('opsBreakerTripped', { hops: item.autoHops, max: item.maxAutoHops })
                  : t('opsBreakerActive', { hops: item.autoHops, max: item.maxAutoHops })),
              h('button', {
                type: 'button',
                class: 'cp-mini-btn',
                disabled: Boolean(st.busyAction),
                onclick: () => void runAction('reset_auto_hops', { threadId: item.threadId }),
              }, t('opsResetHopsBtn')))))));
  }

  function renderRunsSection(data) {
    const runs = data.runs ?? [];
    return h('section', { class: 'cp-section' },
      h('div', { class: 'cp-section-head' },
        h('h4', null, icon('clock'), ' ', t('opsRunsTitle'))),
      runs.length === 0
        ? h('p', { class: 'dialog-hint' }, t('opsRunsEmpty'))
        : h('div', { class: 'cp-list' },
          runs.map((run) => h('div', { class: 'cp-card ops-run-card' },
            h('div', { class: 'cp-card-head' },
              h('code', null, run.operationId),
              h('span', { class: `badge ${run.status === 'open' ? 'warn' : run.resultStatus === 'ok' ? 'ok' : ''}` },
                `${run.kind} / ${run.status}${run.resultStatus ? `:${run.resultStatus}` : ''}`)),
            metrics(['opsDispatches', run.dispatchCount], ['opsHops', run.autoHops],
              ['opsTime', formatClock(run.createdAt)], ['opsReason', run.resultReason ?? '-']),
            run.routedThreadId
              ? h('button', {
                type: 'button',
                class: 'link-btn',
                onclick: () => openThread?.(run.routedThreadId),
              }, run.routedThreadId)
              : null))));
  }

  return {
    open() {
      void load();
    },
    ensureLoaded() {
      if (st.status === 'idle') void load();
    },
    reload() {
      void load();
    },
    isBusy() {
      return Boolean(st.busyAction);
    },
    render() {
      if (st.status === 'loading' && !st.data) {
        return h('p', { class: 'dialog-hint' }, t('opsLoading'));
      }
      if (st.status === 'error' && !st.data) {
        return h('p', { class: 'dialog-error', role: 'alert' }, t('opsLoadFailed'));
      }
      if (!st.data) return h('p', { class: 'dialog-hint' }, t('opsLoading'));
      return h('div', { class: 'cp-ops-root' },
        renderStorageSection(st.data),
        renderBreakersSection(st.data),
        renderRunsSection(st.data));
    },
  };
}
