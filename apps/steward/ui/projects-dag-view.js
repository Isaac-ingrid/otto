// ADR-0025 Stage 3 & Slice 2: Control Plane Projects DAG table renderer with PR/MR observer
// blocks and two-step loosening confirmation (manual satisfaction & edge removal).
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { renderPrEdgeObserverBlock } from './dep-observer-view.js';
import { t, tOr } from './i18n.js';
import { emptyEdgeDraft, renderEdgeEditorForm } from './projects-pane-forms.js';

export function renderProjectsDagSection({
  st,
  busy,
  projectsById,
  touch,
  openThread,
  openSchedules,
  onSubmitEdgeEditor,
  onMutateDeps,
  onStartMergeWatch,
}) {
  const filteredEdges = st.dagProjectFilter === 'all'
    ? st.edges
    : st.edges.filter((edge) =>
      edge.downstreamProjectId === st.dagProjectFilter || edge.upstreamProjectId === st.dagProjectFilter);

  return h('section', { class: 'cp-section', dataset: { projectSection: 'dag' } },
    h('div', { class: 'cp-section-head' },
      h('h4', null, icon('branch'), ' ', t('cpProjectsDagTitle')),
      h('div', { class: 'cp-actions-row' },
        h('select', {
          class: 'cp-select',
          'aria-label': t('cpProjectsDagFilterLabel'),
          dataset: { focus: 'cp-dag-filter' },
          onchange: (e) => { st.dagProjectFilter = e.target.value; touch(); },
        },
        h('option', { value: 'all', selected: st.dagProjectFilter === 'all' }, t('cpProjectsDagFilterAll')),
        st.projects.map((p) => h('option', {
          value: p.projectId,
          selected: st.dagProjectFilter === p.projectId,
        }, `#${p.slug} — ${p.name}`))),
        st.threads.filter((th) => !th.archived).length >= 2
          ? h('button', {
            type: 'button',
            class: 'cp-mini-btn',
            disabled: busy ? true : null,
            dataset: { focus: 'cp-dag-new-btn' },
            onclick: () => { st.edgeEditor = emptyEdgeDraft(); touch(); },
          }, icon('plus'), t('cpProjectsDagNewEdgeBtn'))
          : null)),
    renderEdgeEditorForm({
      ed: st.edgeEditor,
      threads: st.threads,
      busy,
      onSubmit: onSubmitEdgeEditor,
      onCancel: () => { st.edgeEditor = null; touch(); },
      onTouch: touch,
    }),
    filteredEdges.length === 0
      ? h('p', { class: 'dialog-hint' }, t('cpProjectsDagEmpty'))
      : h('div', { class: 'ops-table-wrap' },
        h('table', { class: 'ops-table cp-dag-table' },
          h('thead', null,
            h('tr', null,
              h('th', null, t('cpProjectsDagColDownstream')),
              h('th', null, t('cpProjectsDagColUpstream')),
              h('th', null, t('cpProjectsDagColCondition')),
              h('th', null, t('cpProjectsDagColStatus')),
              h('th', null, t('cpProjectsDagColActions')))),
          h('tbody', null,
            filteredEdges.map((edge) => {
              const downProj = edge.downstreamProjectId ? projectsById.get(edge.downstreamProjectId) : null;
              const upProj = edge.upstreamProjectId ? projectsById.get(edge.upstreamProjectId) : null;
              const isBlocking = edge.status === 'blocking';
              const confirming = st.confirmEdgeAction?.edgeId === edge.edgeId ? st.confirmEdgeAction.kind : null;
              return h('tr', null,
                h('td', null,
                  downProj ? h('code', { class: 'project-slug-pill' }, `#${downProj.slug}`) : null,
                  ' ',
                  h('button', {
                    type: 'button',
                    class: 'link-btn',
                    onclick: () => openThread?.(edge.threadId, edge.downstreamArchived),
                  }, edge.downstreamTitle)),
                h('td', null,
                  upProj ? h('code', { class: 'project-slug-pill' }, `#${upProj.slug}`) : null,
                  ' ',
                  h('button', {
                    type: 'button',
                    class: 'link-btn',
                    onclick: () => openThread?.(edge.dependsOnThreadId, edge.upstreamArchived),
                  }, edge.upstreamTitle),
                  edge.upstreamArchived ? [' ', h('span', { class: 'cp-badge warn' }, t('archived'))] : null),
                h('td', null,
                  h('span', null, tOr(`depSatisfy_${edge.satisfyOn}`, edge.satisfyOn)),
                  isBlocking && edge.satisfyOn === 'pr_merged' && edge.prObserver
                    ? renderPrEdgeObserverBlock({
                      edge,
                      nowMs: st.now,
                      busy,
                      watchBusy: st.busyKey === `watch:${edge.edgeId}`,
                      onOpenWatch: openSchedules ? (watchId) => openSchedules(watchId) : null,
                      onStartMergeWatch: !edge.downstreamArchived
                        ? ({ prUrl }) => onStartMergeWatch(edge.threadId, edge.edgeId, prUrl)
                        : null,
                    })
                    : (edge.satisfyRef ? h('div', { class: 'cp-dag-sub' }, edge.satisfyRef) : null)),
                h('td', null,
                  h('span', {
                    class: `dep-status-pill ${isBlocking ? 'is-blocked' : 'is-ready'}`,
                  }, t(isBlocking ? 'depEdgeBlocking' : 'depEdgeSatisfied')),
                  edge.satisfiedReason ? h('div', { class: 'cp-dag-sub' }, edge.satisfiedReason) : null),
                h('td', null,
                  confirming
                    ? h('div', { class: 'cp-dag-actions' },
                      h('button', {
                        type: 'button',
                        class: confirming === 'remove' ? 'cp-action-btn danger' : 'cp-primary-btn',
                        disabled: busy ? true : null,
                        dataset: { focus: `cp-dag-confirm:${edge.edgeId}` },
                        onclick: () => onMutateDeps(
                          { action: confirming, edgeId: edge.edgeId },
                          `${confirming}:${edge.edgeId}`,
                          confirming === 'remove' ? 'cpProjectsDagRemovedToast' : 'cpProjectsDagSatisfiedToast',
                        ),
                      }, confirming === 'remove' ? t('cpProjectsDagConfirmRemoveBtn') : t('cpProjectsDagConfirmSatisfyBtn')),
                      h('button', {
                        type: 'button',
                        class: 'cp-mini-btn',
                        disabled: busy ? true : null,
                        onclick: () => { st.confirmEdgeAction = null; touch(); },
                      }, t('cpCancelEdit')))
                    : h('div', { class: 'cp-dag-actions' },
                      isBlocking
                        ? h('button', {
                          type: 'button',
                          class: 'cp-action-btn',
                          disabled: busy ? true : null,
                          dataset: { focus: `cp-dag-sat:${edge.edgeId}` },
                          onclick: () => { st.confirmEdgeAction = { edgeId: edge.edgeId, kind: 'satisfy_manual' }; touch(); },
                        }, t('cpProjectsDagSatisfyBtn'))
                        : null,
                      h('button', {
                        type: 'button',
                        class: 'cp-action-btn',
                        disabled: busy ? true : null,
                        dataset: { focus: `cp-dag-rem:${edge.edgeId}` },
                        onclick: () => { st.confirmEdgeAction = { edgeId: edge.edgeId, kind: 'remove' }; touch(); },
                      }, t('cpProjectsDagRemoveBtn')))));
            })))));
}
