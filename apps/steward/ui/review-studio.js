import { h } from './dom.js';
import { getLocale, t } from './i18n.js';
import { canInspectWorkerDiff, checkReviewAnchor, diffErrorKey, reviewLines, splitPatchByFile } from './model.js';
import { hasDrift, reviewAllowed, commentPanel, patchNodes, reviewNode } from './diff-review-view.js';
import { isHtmlArtifactKind } from './artifact-frame.js';

export function createReviewStudio({
  state, threadById, findWorker, request, refresh, uuid, toast, go, renderContext, renderPane,
  releaseDetailsOverlay, redraw, drawn, preservingFocus,
}) {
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
    if (entry.draft.busy || entry.status === 'loading' || (!force && entry.status === 'ready')) return;
    entry.status = 'loading';
    entry.error = null;
    if (force) {
      entry.filePatches = new Map();
      if (state.review?.worker !== workerId) entry.selectedFile = null;
    }
    bumpDiff();
    try {
      const { status, data } = await request(`/app/api/workers/${encodeURIComponent(workerId)}/diff`, {});
      if (status === 200 && data && Array.isArray(data.files)) {
        entry.status = 'ready';
        entry.data = data;
        entry.byFile = splitPatchByFile(data.patch);
        if (entry.selectedFile && !data.files.some((f) => f.path === entry.selectedFile)) entry.selectedFile = null;
        const path = entry.selectedFile;
        const checking = state.review?.worker === workerId && entry.draft.items.length && !entry.draft.choosing;
        if (checking) {
          const check = submitComments(entry.draft, 'check');
          // A rejected or interrupted check may leave the selected file uncached.
          if (entry.draft.items.some(item => item.anchor.path === path)) await check;
        }
        if (path && path === entry.selectedFile && !entry.filePatches.has(path) && !data.files.find(f => f.path === path)?.binary) {
          void loadWorkerFileDiff(workerId, path);
        }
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
    if (draft.busy || !state.review) return;
    const others = draft.items.filter(item => item !== draft.choosing);
    if (others.length >= 8 || new Set([anchor.path, ...others.map(i => i.anchor.path)]).size > 4)
      return toast(t('reviewLimit'));
    const item = { status: 'current', anchor: { ...anchor, comment: draft.choosing?.anchor.comment ?? '' },
      revision: data.revision, branch: data.branch, direct: data.reviewGuardV1 === true };
    if (draft.choosing) draft.items.splice(draft.items.indexOf(draft.choosing), 1, item);
    else draft.items.push(item);
    draft.choosing = null;
    if (!draft.items.some(item => item.status === 'stale')) draft.error = '';
    bumpDiff();
    document.querySelector('#review-view').querySelectorAll('.review-comment textarea')[draft.items.indexOf(item)]?.focus();
  }

  async function submitComments(draft, route) {
    const review = state.review, epoch = reviewEpoch;
    if (!review || draft.busy || !draft.items.length || draft.choosing) return;
    const checking = route === 'check';
    if (!checking && hasDrift(draft)) return;
    const direct = route === 'direct';
    const available = () => state.review === review && epoch === reviewEpoch && !document.hidden &&
      navigator.onLine && state.connection === 'live' && !state.fatal &&
      reviewAllowed(threadById(review.thread), findWorker(review.worker), direct);
    if (!available()) return toast(t('reviewOffline'));
    if (!checking && draft.items.some(d => !d.anchor.comment.trim())) return toast(t('reviewMissing'));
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
        else if (available()) ensureDiffEntry(review.worker).filePatches.set(path, { status: 'error', error: data?.error ?? 'diff_failed' });
      }));
      if (!available()) { draft.error = t('reviewOffline'); return; }
      const entry = ensureDiffEntry(review.worker);
      for (const [path, { data }] of live) {
        entry.filePatches.set(path, { status: 'ready', data, patch: data.patch ?? '', truncated: !!data.patchTruncated });
      }
      for (const item of draft.items) {
        const current = live.get(item.anchor.path);
        const result = checkReviewAnchor(item.anchor, current?.lines ?? []);
        const valid = current && item.revision === current.data.revision && item.revision === draft.items[0].revision &&
          item.branch === current.data.branch && item.branch === findWorker(review.worker).branch &&
          (!direct || (item.direct && current.data.reviewGuardV1 === true));
        item.status = valid ? result.status : 'stale';
        item.next = item.status === 'moved' ? result.anchor : null;
      }
      if (draft.items.some(item => item.status === 'stale')) draft.error = t('reviewStale');
      if (checking || hasDrift(draft)) return;
      const anchors = draft.items.map(item => item.anchor);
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
        if (code === 'stale_diff') for (const item of draft.items) item.status = 'stale';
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
    redraw('review', [getLocale(), review, thread.title, thread.artifacts, thread.workers, thread.fanouts, thread.frozen, thread.dependsOn,
      state.snapshot.attention, state.diffRev], () => {
      const body = (worker, links) => {
        const { draft } = ensureDiffEntry(worker.id);
        const content = diffBodyNode(worker, true, links);
        return [Array.isArray(content) ? content : [h('aside', { class: 'studio-files' }, links), content],
          commentPanel(thread, worker, draft, bumpDiff, route => submitComments(draft, route))];
      };
      const root = document.querySelector('#review-view');
      const patchTop = root.querySelector('.studio-patch')?.scrollTop ?? 0;
      const notesTop = root.querySelector('.review-stack')?.scrollTop ?? 0;
      const filesTop = root.querySelector('.studio-files')?.scrollTop ?? 0;
      const current = review.worker && ensureDiffEntry(review.worker);
      const key = JSON.stringify([review.worker, current?.selectedFile]);
      preservingFocus(root, () => root.replaceChildren(reviewNode(thread, review, state.snapshot.attention, body, {
        base: current?.data?.base,
        evidence: (thread.artifacts ?? []).filter(art => isHtmlArtifactKind(art.kind)),
        select: id => openReview(thread.id, id),
        setMode: split => { review.split = split; renderPane(); },
        back: () => go({ thread: thread.id }),
        close: () => { state.review = null; drawn.delete('review'); renderPane(); },
      })));
      const patch = root.querySelector('.studio-patch');
      if (patch && root.dataset.source === key) patch.scrollTop = patchTop;
      const files = root.querySelector('.studio-files');
      if (files) files.scrollTop = filesTop;
      root.dataset.source = key;
      const stack = root.querySelector('.review-stack');
      if (stack) stack.scrollTop = notesTop;
    });
  }

  function diffPatchNode(patch, truncated, maxLines, wide, comments = null) {
    const review = wide && state.review;
    return patchNodes(patch, truncated, maxLines, review?.split,
      review ? () => { review.limit += 1200; renderPane(); } : null, comments);
  }

  function diffBodyNode(worker, inDialog = false, links = null) {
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
      items: entry.draft.items, workerId: worker.id, path: entry.selectedFile ?? (data.files.length === 1 ? data.files[0].path : null),
      data: source, add: a => addComment(entry.draft, a, source),
    } : null;
    let patchView = null;
    if (!data.files.length && !data.patch) patchView = h('p', { class: 'diff-note' }, t('diffEmpty', { base: data.base }));
    else if (!entry.selectedFile && !(inDialog && data.files.length === 1 && entry.filePatches.has(data.files[0].path))) {
      patchView = data.patchTruncated && !data.patch ? h('p', { class: 'diff-note' }, t('diffSelectFileHint')) : diffPatchNode(data.patch, data.patchTruncated, maxLines, inDialog, comments(data));
    } else {
      const path = entry.selectedFile ?? data.files[0].path;
      const meta = data.files.find(f => f.path === path);
      const cached = !data.patchTruncated && (!inDialog || data.files.length === 1) ? entry.byFile.get(entry.selectedFile) : null;
      const single = entry.filePatches.get(path);
      if (meta?.binary) patchView = h('p', { class: 'diff-note' }, t('diffBinaryFile'));
      else if (cached && !(inDialog && single)) patchView = diffPatchNode(cached, false, maxLines, inDialog, comments(data));
      else if (!single || single.status === 'loading') patchView = h('p', { class: 'diff-note', role: 'status' }, t('diffFileLoading'));
      else if (single.status === 'error') patchView = h('p', { class: 'diff-error', role: 'alert' }, t(diffErrorKey(single.error)));
      else patchView = single.patch ? diffPatchNode(single.patch, single.truncated, maxLines, inDialog, comments(single.data)) : h('p', { class: 'diff-note' }, t('diffNoFilePatch'));
    }
    const fileList = [
      data.commits.length ? h('ul', { class: 'diff-commits' }, data.commits.slice(0, 5).map((c) => h('li', null, h('code', null, c.sha), c.subject))) : null,
      data.files.length ? h('div', { class: 'diff-file-list', role: 'listbox' },
        !data.patchTruncated && data.files.length > 1 ? h('button', {
          type: 'button', class: 'diff-file-btn', role: 'option', 'aria-selected': String(!entry.selectedFile),
          dataset: { action: 'select-diff-file', worker: worker.id, path: '', focus: `diff-file:${worker.id}:all` },
        }, h('span', { class: 'diff-file-path' }, t('diffAllFiles', { count: data.files.length }))) : null,
        data.files.map((file) => h('button', {
          type: 'button', class: 'diff-file-btn', role: 'option', 'aria-selected': String(entry.selectedFile === file.path || (!entry.selectedFile && data.files.length === 1)),
          dataset: { action: 'select-diff-file', worker: worker.id, path: file.path, focus: `diff-file:${worker.id}:${file.path}` },
        },
        h('span', { class: `diff-file-status status-${file.status}` }, file.status),
        file.status === 'U' && !inDialog ? h('span', null, t('reviewUntracked')) : null,
        file.binary && !inDialog ? h('span', null, t('diffBinaryFile')) : null,
        h('span', { class: 'diff-file-path', title: file.oldPath ? `${file.oldPath} → ${file.path}` : file.path }, file.oldPath ? `${file.oldPath} → ${file.path}` : file.path),
        file.binary ? (inDialog ? h('small', { title: t('diffBinaryFile') }, t('studioBinary')) : null) : h('span', null, h('span', { class: 'git-stat-add' }, `+${file.insertions}`), ' ', h('span', { class: 'git-stat-del' }, `−${file.deletions}`))))) : null,
      data.filesTruncated ? h('p', { class: 'diff-note' }, t('diffFilesTruncated')) : null,
    ];
    if (inDialog) return [
      h('aside', { class: 'studio-files' }, h('h2', null, t('studioFiles'), ' · ', data.files.length), fileList, links),
      h('div', { class: 'studio-patch' },
        h('div', { class: 'diff-toolbar' },
          h('strong', null, entry.selectedFile ?? (data.files.length === 1 ? data.files[0].path : t('diffAllFiles', { count: data.files.length }))),
          h('button', { class: 'button quiet', disabled: entry.draft.busy, dataset: { action: 'refresh-diff', worker: worker.id } }, t('refreshDiff'))),
        patchView),
    ];
    return h('div', { class: 'worker-diff-drawer' },
      h('div', { class: 'diff-toolbar' },
        h('span', null, t('diffBaseBranch', { base: data.base, branch: data.branch })),
        h('div', { class: 'diff-toolbar-actions' },
          h('button', { type: 'button', class: 'button quiet', dataset: { action: 'refresh-diff', worker: worker.id, focus: `refresh-diff:${worker.id}` } }, t('refreshDiff')),
          h('button', { type: 'button', class: 'button quiet', dataset: { action: 'open-diff-dialog', worker: worker.id, focus: `expand-diff:${worker.id}` } }, t('expandDiff')))),
      fileList,
      patchView);
  }

  return { openReview, cancelReviewCheck, renderReview, diffBodyNode, toggleWorkerDiff, loadWorkerDiff, selectWorkerDiffFile };
}
