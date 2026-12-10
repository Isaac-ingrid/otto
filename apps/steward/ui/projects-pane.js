// ADR-0025 Stage 3 Control Plane `projects` tab:
// Project list & creation, `expectedUpdatedAt`-guarded spec editing, status transitions,
// 7-day dual-ledger spend, `dailyTokenCap` skip alerts, and Thread dependency DAG table
// with two-step confirmation for loosening actions (manual satisfaction & edge removal).
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { postWatchPrUntilMerged } from './dep-observer-view.js';
import { t } from './i18n.js';
import { renderProjectsDagSection } from './projects-dag-view.js';
import { depErrorI18nKey } from './projects-view.js';
import {
  draftFromProject,
  emptyEdgeDraft,
  emptyProjectDraft,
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
  const { request, uuid, toast, touch, refreshWorkspace, openThread, openProjectLens, openSchedules } = deps;

  const st = {
    status: 'idle',
    now: Date.now(),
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
        st.now = typeof data.now === 'number' ? data.now : Date.now();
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
          if (errorTarget) errorTarget.conflicted = true;
          await load();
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
    if (!st.editor || st.editor.conflicted || st.busyKey) return;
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
    if (!st.specEditor || st.specEditor.conflicted || st.busyKey) return;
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

  async function startEdgeMergeWatch(threadId, edgeId, prUrl) {
    if (st.busyKey || !threadId || !prUrl) return;
    st.busyKey = `watch:${edgeId}`;
    touch();
    try {
      await postWatchPrUntilMerged({
        request,
        uuid,
        toast,
        threadId,
        prUrl,
        onSuccess: () => Promise.all([load(), refreshWorkspace()]),
      });
    } finally {
      st.busyKey = null;
      touch();
    }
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
        renderProjectsDagSection({
          st,
          busy,
          projectsById,
          touch,
          openThread,
          openSchedules,
          onSubmitEdgeEditor: submitEdgeEditor,
          onMutateDeps: (p, k, tk) => void mutateDeps(p, k, tk),
          onStartMergeWatch: (tid, eid, url) => void startEdgeMergeWatch(tid, eid, url),
        }));
    },
  };
}
