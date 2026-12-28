import { h } from './dom.js';
import { t } from './i18n.js';
import { canInspectWorkerDiff, reviewLines, parseDiffLines, GATE_STATUS_KEYS } from './model.js';
import { reviewButton } from './activity-view.js';

export function reviewAllowed(thread, worker, direct) {
  if (!thread || thread.frozen !== false || thread.archived || thread.archiving ||
      worker?.state !== 'idle' || worker.worktreeStatus !== 'active' || !worker.branch ||
      worker.outcome?.startsWith('superseded:') || worker.unreachable) return false;
  if (!direct) return true;
  const groups = thread.fanouts?.parallelGroups;
  if (!groups || worker.mode !== 'write' || worker.machineDraining || worker.outcome === 'account_missing' ||
      ['checking_local', 'pending_review', 'repairing'].includes(worker.gateStatus)) return false;
  if ((worker.groupId || worker.workerRelation === 'parallel_leg') &&
      !groups.some(g => g.groupId === worker.groupId && g.members.some(m => m.workerId === worker.id))) return false;
  return !groups.some(g => (g.groupId === worker.groupId || g.members.some(m => m.workerId === worker.id)) &&
    (g.status === 'cancelled' || (g.topology === 'race' && g.winnerWorkerId !== worker.id)));
}

const sideLabel = side => side === 'old' ? t('reviewOld') : t('reviewNew');

export function hasDrift(draft) {
  return draft.items.some(item => item.status !== 'current');
}

export function commentPanel(thread, worker, draft, redraw, submit) {
  const blocked = hasDrift(draft);
  const disabled = draft.busy || !draft.items.length || !!draft.choosing || !reviewAllowed(thread, worker, false);
  const labels = { current: t('anchorCurrent'), moved: t('anchorMoved'), stale: t('anchorStale') };
  return h('section', { class: 'review-comments' },
    h('div', { class: 'review-totals' },
      h('h2', null, t('anchorNotes'), ' · ', draft.items.length, ' / 8'),
      Object.entries(labels).map(([status, label]) => h('span', { class: 'anchor-' + status },
        draft.items.filter(item => item.status === status).length, ' ', label))),
    h('div', { class: 'review-stack' }, !draft.items.length ? h('p', null, t('reviewHint')) : null,
    draft.items.map((item, i) => {
      const a = item.anchor;
      const input = h('textarea', { rows: 2, maxlength: 2000, disabled: draft.busy,
        'aria-label': t('reviewNote'), placeholder: t('reviewNote'), dataset: { focus: 'review-' + i },
        oninput: e => { a.comment = e.target.value; } });
      input.value = a.comment;
      return h('div', { class: 'review-comment', dataset: { status: item.status } },
        h('span', { class: 'anchor-' + item.status }, labels[item.status]),
        h('strong', null, a.path, ' · ', sideLabel(a.side), ' ', a.line, item.next ? ' → ' + item.next.line : ''),
        h('code', null, item.next ? item.next.hunkHeader + '\n' : '', (item.next ?? a).quotedLines.join('\n')), input,
        h('div', { class: 'diff-toolbar-actions' },
          item.next ? h('button', { class: 'button', disabled: draft.busy, onclick: () => {
            item.anchor = { ...item.next, comment: a.comment };
            item.next = null;
            item.status = 'current';
            draft.choosing = null;
            if (!draft.items.some(x => x.status === 'stale')) draft.error = '';
            redraw();
          } }, t('anchorConfirm', { n: item.next.line })) : null,
          h('button', { class: 'button quiet', disabled: draft.busy, onclick: () => {
            draft.choosing = draft.choosing === item ? null : item; redraw();
          } }, draft.choosing === item ? t('reviewChoosing') : t('reviewReattach')),
          h('button', { class: 'button quiet', disabled: draft.busy, onclick: () => {
            draft.items.splice(i, 1);
            draft.choosing = null;
            if (!draft.items.some(x => x.status === 'stale')) draft.error = '';
            redraw();
          } }, t('reviewRemove'))));
    })),
    h('footer', null,
      draft.error || blocked ? h('p', { class: 'diff-error', role: 'alert' }, draft.error, blocked ? ' ' + t('anchorBlocked') : '') : null,
      draft.items.length ? h('button', { class: 'button quiet', disabled, onclick: () => submit('check') }, t('anchorCheck')) : null,
      h('small', null, t('reviewAccess')),
      h('button', { class: 'button primary', disabled: disabled || blocked,
        onclick: () => submit('otto') }, draft.busy ? t('reviewChecking') : t('reviewOtto')),
      draft.items.every(d => d.direct) && reviewAllowed(thread, worker, true)
        ? h('button', { class: 'button', disabled: disabled || blocked,
          onclick: () => submit('direct') }, t('reviewDirect')) : null));
}

export function patchNodes(patch, truncated, limit, split, expand, review = null) {
  const parsed = parseDiffLines(patch, limit);
  const anchors = new Map();
  if (review?.data?.revision && !truncated && review.path) {
    for (const a of reviewLines(review.data, review.path, review.workerId)) anchors.set(a.side + a.line, a);
  }
  const number = (value, side) => {
    const a = anchors.get(side + value);
    if (!a) return h('span', { class: 'diff-ln' }, value ?? '');
    const label = t('reviewLine', { side: sideLabel(side), n: value });
    return h('button', { class: 'diff-ln review-line' + (review.items.some(item => {
      const active = item.next ?? item.anchor;
      return item.status !== 'stale' && active.path === a.path && active.line === value &&
        active.side === side && active.patchDigest === a.patchDigest;
    }) ? ' is-anchored' : ''), title: label, 'aria-label': label,
      onclick: () => review.add(a) }, value);
  };
  function cell(line, left) {
    return h('div', { class: 'diff-line diff-' + (line?.kind ?? 'blank') },
      number(left ? line?.oldLine : line?.newLine, left ? 'old' : 'new'), h('span', { class: 'diff-code' }, line?.text ?? ''));
  }
  return [
    review ? h('p', { class: 'diff-note' }, anchors.size ? t('reviewHint') :
      review.path ? t('reviewReadOnly') : t('reviewSelect')) : null,
    h('div', { class: 'diff-patch' + (split ? ' diff-split' : ''), tabindex: '0' },
      split ? parsed.pairs.map(pair => pair.header
        ? h('div', { class: 'diff-line diff-header diff-' + pair.header.kind }, pair.header.text)
        : h('div', { class: 'diff-pair' }, cell(pair.left, true), cell(pair.right, false)))
        : parsed.lines.map(line => h('div', { class: 'diff-line diff-' + line.kind },
          number(line.oldLine, 'old'), number(line.newLine, 'new'), h('span', { class: 'diff-code' }, line.text)))),
    parsed.truncated ? h('p', { class: 'diff-note' },
      t('diffLinesTruncated', { shown: parsed.lines.length, total: parsed.totalLines }),
      expand ? h('button', { class: 'button quiet', onclick: expand }, t('reviewMore')) : null) : null,
    truncated ? h('p', { class: 'diff-note' }, t('diffPatchTruncated')) : null,
  ];
}

export function comparison(thread, group) {
  const workers = new Map(thread.workers.map(w => [w.id, w]));
  const legs = group.members.map(m => {
    const worker = workers.get(m.workerId);
    const git = worker?.git;
    return { ...m, worker, git, files: git?.changedFiles,
      duration: worker?.state === 'idle' && worker.lastEventAt != null && worker.lastEventAt >= worker.createdAt
        ? worker.lastEventAt - worker.createdAt : null };
  });
  if (group.topology === 'race') {
    const bases = new Set(legs.map(l => l.git?.base).filter(Boolean));
    const machines = new Set(legs.map(l => l.worker?.deviceId ?? l.machineName));
    return { legs, differentBases: bases.size > 1, differentMachines: machines.size > 1 };
  }
  const seen = new Set(), overlap = new Set();
  for (const leg of legs) {
    for (const file of new Set(leg.files)) {
      if (seen.has(file)) overlap.add(file);
      seen.add(file);
    }
  }
  return { legs, overlap: [...overlap], incomplete: legs.some(l => !l.files || l.git.pointersTruncated),
    integration: group.integration, dependencies: thread.dependsOn ?? [] };
}

function result(value) {
  return value == null ? '—' : value ? t('reviewPass') : t('reviewFail');
}

export function comparisonNode(thread, group, decision) {
  const data = comparison(thread, group);
  const race = group.topology === 'race';
  const tests = leg => [
    leg.gateResult == null && GATE_STATUS_KEYS[leg.gateStatus] ? t(GATE_STATUS_KEYS[leg.gateStatus]) : result(leg.gateResult),
    leg.tests?.ran ? result(leg.tests.passed) : '—',
  ].join(' / ');
  const actions = leg => {
    const pick = decision?.buttons.find(b => b.action === `racepick:${group.groupId}:${leg.workerId}`);
    return [
      canInspectWorkerDiff(leg.worker) ? reviewButton(thread.id, leg.workerId) : null,
      race && pick && !thread.frozen && !group.winnerWorkerId
        ? h('button', { class: 'button', dataset: { card: decision.id, action: pick.action } }, t('reviewAdopt')) : null,
      race && group.winnerWorkerId === leg.workerId ? t('reviewWinner') : null,
    ];
  };
  const rows = [
    [t('reviewMachine'), leg => leg.machineName],
    [t('reviewBase'), leg => leg.git?.base],
    ...(race ? [
      [t('reviewSize'), leg => leg.git && `${leg.git.filesChanged} · +${leg.git.insertions} −${leg.git.deletions}`],
      [t('reviewChecks'), tests],
      [t('reviewDuration'), leg => leg.duration == null ? null : t('reviewSeconds', { n: (leg.duration / 1000).toFixed(1) })],
      [t('reviewRisks'), leg => [...(leg.risks ?? []), ...group.findings.filter(f => f.workerId === leg.workerId).map(f => f.title)].join(' · ') || leg.summary],
    ] : [
      [t('reviewFiles'), leg => leg.files?.join('\n')],
      [t('reviewChecks'), tests],
    ]),
    [t('reviewChanges'), actions],
  ];
  return h('section', { class: 'review-comparison' },
    h('h2', null, t(`fanoutTopo_${group.topology}`), ' · ', group.repoRef),
    data.differentBases ? h('p', { class: 'diff-error' }, t('reviewDifferentBases')) : null,
    data.differentMachines ? h('p', { class: 'diff-error' }, t('reviewDifferentMachines')) : null,
    !race && data.overlap.length ? h('p', { class: 'diff-error' }, t('reviewOverlap'), ' ', data.overlap.join(', ')) : null,
    !race && data.incomplete ? h('p', { class: 'diff-note' }, t('reviewIncomplete')) : null,
    !race ? h('p', null, t('reviewDepends'), ' · ', data.dependencies.map(d => d.title + ' (' + d.status + ')').join(', ') || '—') : null,
    !race ? h('p', null, t('reviewIntegration'), ' · ', result(data.integration?.passed), ' ',
      data.integration?.summary, ' ', data.integration?.conflictFiles?.join(', ')) : null,
    h('table', null,
      h('thead', null, h('tr', null, h('th', null, group.groupId),
        data.legs.map(l => h('th', { scope: 'col' }, l.memberId, ' · ', l.agent, ' · ', l.branch ?? l.workerId)))),
      h('tbody', null, rows.map(([label, value]) => h('tr', null, h('th', { scope: 'row' }, label),
        data.legs.map(leg => h('td', null, value(leg) ?? '—')))))));
}

export function reviewNode(thread, review, attention, diffBody, { setMode, close, back, select, evidence, base }) {
  const groups = thread.fanouts.parallelGroups.filter(g => ['race', 'split'].includes(g.topology));
  const workers = thread.workers.filter(canInspectWorkerDiff);
  const worker = thread.workers.find(w => w.id === review.worker);
  const group = groups.find(g => g.groupId === review.group);
  const mode = split => h('button', { class: 'button quiet', 'aria-pressed': String(review.split === split),
    onclick: () => setMode(split) }, split ? t('reviewSplit') : t('reviewUnified'));
  const compare = g => h('button', { class: 'button quiet', 'aria-pressed': String(group === g),
    dataset: { action: 'review-changes', thread: thread.id, group: g.groupId } }, t('studioCompare'), ' · ',
    t(`fanoutTopo_${g.topology}`), ' · ', g.groupId);
  const asset = (art, label) => h('button', { class: 'button quiet',
    dataset: { action: 'open-artifact-dialog', artifact: art.id } }, label || art.summary || art.id);
  const links = h('div', { class: 'studio-links' },
    evidence.length ? [h('h2', null, t('studioEvidence')), evidence.map(art => asset(art))] : null,
    groups.length ? [h('h2', null, t('studioCompare')), groups.map(compare)] : null);
  return h('div', { class: 'review-shell' },
    h('header', null,
      h('button', { class: 'button quiet studio-back', title: thread.title, onclick: back }, '← ', t('studioBack'), ' · ', thread.title),
      workers.length ? h('select', { 'aria-label': t('studioSource'), onchange: e => select(e.target.value) },
        !worker ? h('option', { disabled: true, selected: true }, t('studioSource')) : null,
        workers.map(w => h('option', { value: w.id, selected: w === worker },
          [w.agent, w.machine, w.branch || w.id, (w === worker && base || w.git?.base)?.slice(0, 8)].filter(Boolean).join(' · ')))) : null,
      h('nav', null, worker ? h('button', { class: 'button quiet', 'aria-pressed': 'true', onclick: () => select(worker.id) }, t('studioDiff')) :
        workers.map(w => h('button', { class: 'button quiet',
          dataset: { action: 'review-changes', thread: thread.id, worker: w.id } }, t('studioDiff'), ' · ', w.branch ?? w.id)),
        groups.map(compare), evidence.length ? asset(evidence[0], t('studioEvidence')) : null),
      worker ? h('div', { class: 'studio-layout' }, mode(true), mode(false)) : null,
      h('button', { class: 'button quiet', onclick: close }, t('studioClose'))),
    group ? comparisonNode(thread, group, attention.find(c => c.id === 'race:' + group.groupId)) :
      worker ? h('div', { class: 'studio-grid' }, diffBody(worker, links)) : h('p', null, t('activityStale')));
}
