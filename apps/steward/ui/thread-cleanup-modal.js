import { h } from './dom.js';
import { t } from './i18n.js';
import { deletionEffects } from './model.js';
import { confirmModal } from './ui-helpers.js';

export function createThreadCleanupModal({
  state, threadById, request, toast, archiveThread, uuid, bumpDialog, closeDialog, go,
  resetHome, clearResults, subscribeThread, refresh, ensureScopePage,
}) {
  const cleanupLabel = (key, count) => t('cleanup_' + key, { count });

  async function quickArchive(threadId) {
    const thread = threadById(threadId);
    if (!thread || thread.archived || state.archivingThreads.has(threadId)) return;
    try {
      const { status, data } = await request(`/app/api/threads/${encodeURIComponent(threadId)}/cleanup-impact`);
      if (status !== 200 || !data) return toast(t('actionFailed'));
      if (!data.canArchive) return toast(data.blockers.map(key => cleanupLabel(key)).join(' · '));
      const { impact } = data;
      const effects = ['unread', 'questions', 'proposals', 'followups', 'prWatches', 'downstream',
        'dependencies', 'shares', 'feedback', 'riskyWorktrees'].filter(key => impact[key]);
      if (impact.pending && !impact.questions && !impact.proposals) effects.push('pending');
      const lines = effects.map(key => cleanupLabel(key, impact[key]));
      for (const tree of impact.worktrees) {
        if (tree.risk) lines.push((tree.branch || tree.workerId) + ' · ' + cleanupLabel(tree.risk));
      }
      if (lines.length && !await confirmModal(lines.join('\n'), {
        title: t('archiveThread') + ' · ' + thread.title,
        confirmLabel: t(impact.riskyWorktrees ? 'archiveKeepAction' : 'archiveThread'),
      })) return;
      await archiveThread(threadId, true, impact.riskyWorktrees ? 'keep' : 'auto', data.revision);
    } catch { toast(t('actionFailed')); }
  }

  async function openDeletion(threadId) {
    const thread = threadById(threadId);
    if (!thread) return;
    try {
      const { status, data } = await request(`/app/api/threads/${encodeURIComponent(threadId)}/cleanup-impact`);
      if (status !== 200 || !data) return toast(t('actionFailed'));
      const prior = thread.deletion;
      const dialog = state.dialog = { type: 'delete-thread', threadId, title: data.title ?? thread.title, data, wasSelected: state.selected === threadId,
        saving: false, polling: Boolean(prior), retry: false, token: prior?.requestId ?? uuid(), revision: prior?.revision ?? data.revision };
      bumpDialog();
      if (prior) await watchDeletion(dialog, { status: 'pending', jobId: prior.jobId }, true);
    } catch { toast(t('actionFailed')); }
  }

  function deletionSection() {
    const { data, title, saving, polling, changed, retry, error } = state.dialog;
    const busy = Boolean(saving || polling);
    const blocked = !busy && !retry && !data.canDelete;
    const details = deletionEffects(data.impact).map(({ key, count }) => cleanupLabel(key, count));
    return h('div', { class: 'archive-confirm' },
      h('strong', null, title),
      changed ? h('p', { role: 'alert' }, t('deleteChanged')) : null,
      h('p', { class: 'dialog-copy' }, t('deleteSummary')),
      details.length ? h('ul', { class: 'archive-worker-list' }, details.map(line => h('li', null, line))) : null,
      blocked ? h('div', { role: 'alert' }, h('p', null, t('deleteBlocked')),
        h('ul', null, data.deleteBlockers.map(key => h('li', null, cleanupLabel(key))))) : null,
      h('p', { class: 'delete-warning' }, t('deleteWarning')),
      busy || retry ? h('p', { role: 'status' }, t(busy ? 'deletePending' : 'deleteIncomplete'),
        error ? ' ' + cleanupLabel(error) : '') : null,
      h('div', { class: 'dialog-actions confirm-actions' },
        h('button', { type: 'button', class: 'button', disabled: saving, dataset: { action: 'close-dialog' } }, t('actionCancel')),
        h('button', { type: 'button', class: 'button danger', disabled: busy || blocked,
          dataset: { action: 'delete-thread-confirm' } }, t(retry ? 'retry' : 'deleteConfirm'))));
  }

  async function finishDeletion(threadId) {
    const wasSelected = state.dialog?.wasSelected;
    await closeDialog({ force: true });
    if (state.selected === threadId) go();
    else if (wasSelected && !state.selected && !state.selectedRole) {
      // A workspace_changed frame may have already removed the selected row.
      resetHome();
    }
    state.threadPages.clear();
    state.pagesRev++;
    state.historySlice = null;
    state.drafts.delete(threadId);
    state.threadDepDrafts.delete(threadId);
    state.liveByScope.delete(threadId);
    state.unfoldedThreads.delete(threadId);
    state.sideAskRetryIds.delete(threadId);
    for (const [id, entry] of state.pending) if (entry.threadId === threadId) state.pending.delete(id);
    clearResults();
    subscribeThread();
    toast(t('deleteDone'));
    await refresh();
    await ensureScopePage(true);
  }

  async function watchDeletion(dialog, data, immediate = false) {
    dialog.polling = true;
    dialog.saving = false;
    bumpDialog();
    try {
      while (data?.status === 'pending') {
        if (!immediate) await new Promise(resolve => setTimeout(resolve, 750));
        immediate = false;
        if (state.dialog !== dialog) return;
        ({ data } = await request(`/app/api/thread-cleanups/${encodeURIComponent(data.jobId)}`));
      }
      if (state.dialog !== dialog) return;
      if (data?.status === 'completed') return finishDeletion(dialog.threadId);
      dialog.error = data?.error || 'cleanup_failed';
    } catch {
      dialog.error = 'cleanup_failed';
    } finally {
      dialog.polling = false;
      if (state.dialog === dialog && dialog.error) {
        dialog.retry = true;
        dialog.saving = false;
        bumpDialog();
      }
    }
  }

  async function confirmDeletion() {
    const dialog = state.dialog;
    if (dialog?.type !== 'delete-thread' || dialog.saving || dialog.polling || (!dialog.retry && !dialog.data.canDelete)) return;
    const { threadId, revision, token } = dialog;
    dialog.saving = true;
    dialog.error = null;
    bumpDialog();
    try {
      let { status, data } = await request(`/app/api/threads/${encodeURIComponent(threadId)}/delete`, {
        id: token, expectedRevision: revision, confirmPermanent: true, revokeShares: true,
      });
      if (status === 409 && data?.revision) {
        Object.assign(dialog, { data, title: data.title ?? dialog.title, changed: true, retry: false, token: uuid(), revision: data.revision });
        return;
      }
      if (status !== 200 && status !== 202) throw new Error('delete');
      await watchDeletion(dialog, data);
    } catch {
      dialog.retry = true;
      dialog.error = 'cleanup_failed';
    } finally {
      dialog.saving = false;
      if (state.dialog === dialog) bumpDialog();
    }
  }

  async function previewArchive(days) {
    const dialog = state.dialog;
    if (dialog?.type !== 'archive-batch' || dialog.saving) return;
    dialog.days = days;
    dialog.preview = null;
    dialog.error = false;
    const token = dialog.token = uuid();
    bumpDialog();
    try {
      const { status, data } = await request('/app/api/threads/archive-preview', {
        olderThanDays: days, projectId: dialog.projectId,
      });
      if (status !== 200 || !data) throw new Error('archive-preview');
      if (dialog.token === token) dialog.preview = data;
    } catch {
      if (dialog.token === token) dialog.error = true;
    }
    if (state.dialog === dialog && dialog.token === token) bumpDialog();
  }

  function batchSection() {
    const { days, preview, error, saving, projectName } = state.dialog;
    return h('div', { class: 'archive-confirm' },
      h('p', { class: 'dialog-copy' }, projectName || t('batchAll')),
      h('div', { class: 'batch-days' }, [7, 14, 30].map(day => h('button', {
        type: 'button', class: 'button', disabled: saving, 'aria-pressed': String(day === days),
        dataset: { action: 'archive-days', days: day, focus: 'days:' + day },
      }, t('batchDays', { days: day })))),
      h('p', { role: 'status' }, preview ? t('batchCount', { count: preview.eligible.length, skipped: preview.skipped.length })
        : t(error ? 'actionFailed' : 'batchLoading')),
      preview?.skipped.length ? h('ul', { class: 'archive-worker-list' }, preview.skipped.map(item =>
        h('li', null, item.title + ' · ' + item.reasons.map(key => t('skip_' + key)).join(' · ')))) : null,
      h('div', { class: 'dialog-actions' },
        h('button', { type: 'button', class: 'button', disabled: saving, dataset: { action: 'close-dialog' } }, t('actionCancel')),
        h('button', { type: 'button', class: 'button primary', disabled: saving || !preview?.eligible.length,
          dataset: { action: 'archive-batch-confirm' } }, t('archiveThread'))));
  }

  async function executeArchiveBatch() {
    const dialog = state.dialog;
    if (dialog?.type !== 'archive-batch' || !dialog.preview?.eligible.length || dialog.saving) return;
    dialog.saving = true;
    bumpDialog();
    try {
      const ids = dialog.preview.eligible.map(item => item.threadId);
      let count = 0, skipped = dialog.preview.skipped.length, failed = 0;
      for (let i = 0; i < ids.length; i += 200) {
        const { status, data } = await request('/app/api/threads/archive-batch', {
          id: dialog.token + '-' + i, olderThanDays: dialog.days, projectId: dialog.projectId,
          threadIds: ids.slice(i, i + 200),
        });
        if (status !== 200 || !data) throw new Error('archive-batch');
        if (data.archived.some(item => item.threadId === state.selected)) go();
        count += data.archived.length;
        skipped += data.skipped.length;
        failed += data.failed.length;
      }
      await closeDialog({ force: true });
      toast(t('batchResult', { count, skipped, failed }));
      await refresh();
    } catch {
      dialog.saving = false;
      bumpDialog();
      toast(t('actionFailed'));
    }
  }

  return { quickArchive, openDeletion, confirmDeletion, deletionSection, previewArchive, batchSection, executeArchiveBatch };
}
