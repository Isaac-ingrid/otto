// ADR-0025 Stage 3 Control Plane `projects` tab:
// Project list & creation, `expectedUpdatedAt`-guarded spec editing, status transitions,
// 7-day dual-ledger spend, `dailyTokenCap` skip alerts, and Thread dependency DAG table
// with two-step confirmation for loosening actions (manual satisfaction & edge removal).
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';
import { depErrorI18nKey } from './projects-view.js';
import {
  draftFromProject,
  emptyEdgeDraft,
  emptyProjectDraft,
  renderEdgeEditorForm,
  renderProjectEditorForm,
  renderProjectListCard,
  renderProjectSpecEditorForm,
  specDraftFromProject,
  validateProjectDraft,
  validateProjectSpecDraft,
} from './projects-pane-forms.js';

export const PROJECTS_PANE_I18N_KEYS = [
  'cpTabProjects',
  'cpProjectsNewBtn',
  'cpProjectsFilterStatusLabel',
  'cpProjectsFilterAllStatuses',
  'cpProjectsEmpty',
  'cpProjectsOpenLensBtn',
  'cpProjectsEditBtn',
  'cpProjectsEditSpecBtn',
  'cpProjectsCompleteBtn',
  'cpProjectsReopenBtn',
  'cpProjectsArchiveBtn',
  'cpProjectsRestoreBtn',
  'cpProjectsNameLabel',
  'cpProjectsNamePlaceholder',
  'cpProjectsSlugLabel',
  'cpProjectsSlugPlaceholder',
  'cpProjectsGoalLabel',
  'cpProjectsGoalPlaceholder',
  'cpProjectsLeadRoleLabel',
  'cpProjectsLeadRoleNone',
  'cpProjectsProfileLabel',
  'cpProjectsProfileNone',
  'cpProjectsReposLabel',
  'cpProjectsSpecLabel',
  'cpProjectsSpecPlaceholder',
  'cpProjectsSpecCharCount',
  'cpProjectsSaveBtn',
  'cpProjectsSaveSpecBtn',
  'cpProjectsSavedToast',
  'cpProjectsSpecSavedToast',
  'cpProjectsStatusToast',
  'cpProjectsInvalidInput',
  'cpProjectsStaleError',
  'cpProjectsSlugConflictError',
  'cpProjectsSpend7d',
  'cpProjectsCappedRolesNotice',
  'cpProjectsReposEmpty',
  'cpProjectsRolesLinked',
  'cpProjectsDagTitle',
  'cpProjectsDagFilterLabel',
  'cpProjectsDagFilterAll',
  'cpProjectsDagNewEdgeBtn',
  'cpProjectsDagDownstreamLabel',
  'cpProjectsDagDownstreamPlaceholder',
  'cpProjectsDagEmpty',
  'cpProjectsDagColDownstream',
  'cpProjectsDagColUpstream',
  'cpProjectsDagColCondition',
  'cpProjectsDagColStatus',
  'cpProjectsDagColActions',
  'cpProjectsDagSatisfyBtn',
  'cpProjectsDagRemoveBtn',
  'cpProjectsDagConfirmSatisfyBtn',
  'cpProjectsDagConfirmRemoveBtn',
  'cpProjectsDagSatisfiedToast',
  'cpProjectsDagRemovedToast',
];

export function createProjectsPane(deps) {
  const { request, uuid, toast, touch, refreshWorkspace, openThread, openProjectLens } = deps;

  const st = {
    status: 'idle',
    projects: [],
    edges: [],
    threads: [],
    repos: [],
    roles: [],
    profiles: [],
    statusFilter: 'all',
    dagProjectFilter: 'all',
    editor: null,
    specEditor: null,
    edgeEditor: null,
    confirmEdgeAction: null, // { edgeId: string, kind: 'satisfy_manual' | 'remove' }
    busyKey: null,
  };

  let loadSeq = 0;
  let openGen = 0;

  async function load() {
    const seq = ++loadSeq;
    st.status = 'loading';
    touch();
    try {
      const { status, data } = await request('/app/api/projects');
      if (seq !== loadSeq) return;
      if (status === 200 && data) {
        st.projects = Array.isArray(data.projects) ? data.projects : [];
        st.edges = Array.isArray(data.edges) ? data.edges : [];
        st.threads = Array.isArray(data.threads) ? data.threads : [];
        st.repos = Array.isArray(data.repos) ? data.repos : [];
        st.roles = Array.isArray(data.roles) ? data.roles : [];
        st.profiles = Array.isArray(data.profiles) ? data.profiles : [];
        st.status = 'ready';
      } else if (status !== 401) {
        st.status = 'error';
      }
    } catch {
      if (seq !== loadSeq) return;
      st.status = 'error';
    }
    if (seq === loadSeq) touch();
  }

  function mapProjectError(code) {
    if (code === 'project_stale') return t('cpProjectsStaleError');
    if (code === 'slug_conflict') return t('cpProjectsSlugConflictError');
    if (code === 'invalid_input' || code === 'bad_request') return t('cpProjectsInvalidInput');
    return typeof code === 'string' && code ? code : t('cpActionFailed');
  }

  async function mutateProjects(payload, busyKey, toastKey, errorTarget = null) {
    if (st.busyKey) return false;
    st.busyKey = busyKey;
    touch();
    try {
      const { status, data } = await request('/app/api/projects', { id: uuid(), ...payload });
      if (status === 200) {
        if (toastKey) toast(t(toastKey));
        await Promise.all([load(), refreshWorkspace()]);
        return true;
      }
      if (status !== 401) {
        const errCode = data?.error;
        const msg = mapProjectError(errCode);
        if (errCode === 'project_stale') {
          await load();
          if (errorTarget && payload.projectId) {
            const fresh = st.projects.find((p) => p.projectId === payload.projectId);
            if (fresh) {
              errorTarget.expectedUpdatedAt = fresh.updatedAt;
              if ('initialSpecText' in errorTarget) {
                errorTarget.specText = fresh.specText ?? '';
                errorTarget.initialSpecText = fresh.specText ?? '';
              }
            }
          }
        }
        if (errorTarget) errorTarget.error = msg;
        else toast(msg);
      }
      return false;
    } catch {
      if (errorTarget) errorTarget.error = t('cpActionFailed');
      else toast(t('cpActionFailed'));
      return false;
    } finally {
      st.busyKey = null;
      touch();
    }
  }

  async function mutateDeps(payload, busyKey, toastKey, errorTarget = null) {
    if (st.busyKey) return false;
    st.busyKey = busyKey;
    touch();
    try {
      const { status, data } = await request('/app/api/thread-deps', { id: uuid(), ...payload });
      if (status === 200) {
        if (payload.action === 'add' && data?.warning === 'no_merge_observer') {
          toast(t('threadDepNoObserverToast'));
        } else if (toastKey) {
          toast(t(toastKey));
        }
        st.confirmEdgeAction = null;
        await Promise.all([load(), refreshWorkspace()]);
        return true;
      }
      if (status !== 401) {
        const msg = t(depErrorI18nKey(data?.error));
        if (errorTarget) errorTarget.error = msg;
        else toast(msg);
      }
      return false;
    } catch {
      if (errorTarget) errorTarget.error = t('depErr_failed');
      else toast(t('depErr_failed'));
      return false;
    } finally {
      st.busyKey = null;
      touch();
    }
  }

  async function submitProjectEditor(e) {
    e.preventDefault();
    if (!st.editor || st.busyKey) return;
    const checked = validateProjectDraft(st.editor);
    if (!checked.ok) {
      st.editor.error = t(checked.errorKey);
      touch();
      return;
    }
    const ok = await mutateProjects(checked.payload, `proj:${checked.payload.slug}`, 'cpProjectsSavedToast', st.editor);
    if (ok) {
      st.editor = null;
      touch();
    }
  }

  async function submitSpecEditor(e) {
    e.preventDefault();
    if (!st.specEditor || st.busyKey) return;
    const checked = validateProjectSpecDraft(st.specEditor);
    if (!checked.ok) {
      st.specEditor.error = t(checked.errorKey);
      touch();
      return;
    }
    const ok = await mutateProjects(checked.payload, `spec:${checked.payload.projectId}`, 'cpProjectsSpecSavedToast', st.specEditor);
    if (ok) {
      st.specEditor = null;
      touch();
    }
  }

  async function submitEdgeEditor(e) {
    e.preventDefault();
    const ed = st.edgeEditor;
    if (!ed || st.busyKey || !ed.threadId || !ed.dependsOnThreadId) return;
    const payload = {
      action: 'add',
      threadId: ed.threadId,
      dependsOnThreadId: ed.dependsOnThreadId,
      satisfyOn: ed.satisfyOn || 'report_done',
      ...(ed.satisfyOn === 'pr_merged' ? { prUrl: String(ed.prUrl ?? '').trim() } : {}),
    };
    const ok = await mutateDeps(payload, `add-dep:${ed.threadId}`, 'threadDepAddedToast', ed);
    if (ok) {
      st.edgeEditor = null;
      touch();
    }
  }

  function renderDagSection(busy, projectsById) {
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
        onSubmit: submitEdgeEditor,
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
                    edge.satisfyRef ? h('div', { class: 'cp-dag-sub' }, edge.satisfyRef) : null),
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
                          onclick: () => void mutateDeps(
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

  return {
    open(opts = {}) {
      const myGen = ++openGen;
      if (opts?.projectId) st.dagProjectFilter = opts.projectId;
      void load().then(() => {
        if (myGen !== openGen) return;
        if (opts?.projectId && opts?.editSpec && !st.specEditor) {
          const hit = st.projects.find((p) => p.projectId === opts.projectId && p.status !== 'archived');
          if (hit) {
            st.specEditor = specDraftFromProject(hit);
            touch();
          }
        } else if (opts?.threadId && !st.edgeEditor) {
          const targetThread = st.threads.find((th) => th.id === opts.threadId && !th.archived);
          if (targetThread) {
            st.edgeEditor = emptyEdgeDraft(targetThread.id);
            touch();
          }
        }
      });
    },
    ensureLoaded() {
      if (st.status === 'idle') void load();
    },
    reload() {
      void load();
    },
    isBusy() {
      return Boolean(st.busyKey);
    },
    hasUnsavedChanges() {
      const specDirty = Boolean(st.specEditor && st.specEditor.specText !== st.specEditor.initialSpecText);
      const edDirty = Boolean(st.editor && (st.editor.name.trim() || st.editor.slug.trim() || st.editor.specText.trim()));
      return Boolean(specDirty || edDirty || st.edgeEditor);
    },
    discardUnsavedChanges() {
      openGen += 1;
      st.editor = null;
      st.specEditor = null;
      st.edgeEditor = null;
      st.confirmEdgeAction = null;
    },
    render() {
      const busy = Boolean(st.busyKey);
      const rolesById = new Map(st.roles.map((r) => [r.roleId, r]));
      const reposById = new Map(st.repos.map((r) => [r.repoId, r.name]));
      const projectsById = new Map(st.projects.map((p) => [p.projectId, p]));
      const shownProjects = st.statusFilter === 'all'
        ? st.projects
        : st.projects.filter((p) => p.status === st.statusFilter);

      return h('div', { class: 'cp-pane cp-projects-root' },
        h('div', { class: 'cp-toolbar' },
          h('button', {
            type: 'button',
            class: 'cp-primary-btn',
            disabled: busy ? true : null,
            dataset: { focus: 'cp-projects-new' },
            onclick: () => { st.editor = emptyProjectDraft(); st.specEditor = null; touch(); },
          }, icon('plus'), t('cpProjectsNewBtn')),
          h('select', {
            class: 'cp-select',
            'aria-label': t('cpProjectsFilterStatusLabel'),
            dataset: { focus: 'cp-projects-status-filter' },
            onchange: (e) => { st.statusFilter = e.target.value; touch(); },
          },
          h('option', { value: 'all', selected: st.statusFilter === 'all' }, t('cpProjectsFilterAllStatuses')),
          ['active', 'completed', 'archived'].map((s) =>
            h('option', { value: s, selected: st.statusFilter === s }, t(`projectStatus_${s}`))))),
        renderProjectEditorForm({
          ed: st.editor,
          repos: st.repos,
          roles: st.roles,
          profiles: st.profiles,
          busy,
          onSubmit: submitProjectEditor,
          onCancel: () => { st.editor = null; touch(); },
          onTouch: touch,
        }),
        renderProjectSpecEditorForm({
          specEd: st.specEditor,
          busy,
          onSubmit: submitSpecEditor,
          onCancel: () => { st.specEditor = null; touch(); },
          onTouch: touch,
        }),
        st.status === 'loading' && st.projects.length === 0
          ? h('p', { class: 'cp-empty' }, t('cpLoading'))
          : shownProjects.length === 0
            ? h('p', { class: 'cp-empty' }, t('cpProjectsEmpty'))
            : h('div', { class: 'cp-list' },
              shownProjects.map((proj) => renderProjectListCard({
                project: proj,
                rolesById,
                reposById,
                busy,
                onOpenLens: openProjectLens,
                onEditMeta: (target) => { st.editor = draftFromProject(target); st.specEditor = null; touch(); },
                onEditSpec: (target) => { st.specEditor = specDraftFromProject(target); st.editor = null; touch(); },
                onSetStatus: (target, nextStatus) => void mutateProjects(
                  { action: 'set_status', projectId: target.projectId, status: nextStatus, expectedUpdatedAt: target.updatedAt },
                  `proj-st:${target.projectId}`,
                  'cpProjectsStatusToast',
                ),
              }))),
        renderDagSection(busy, projectsById));
    },
  };
}
