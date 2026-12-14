// Stage 3 Resident Roles Control Plane tab (`roles` tab):
// Starter templates (`pr-gatekeeper`, `ci-sentinel`), Role CRUD, Inbound Routes CRUD, and read-only Dry-run.
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { t } from './i18n.js';
import {
  draftFromRole,
  emptyRoleDraft,
  emptyRouteDraft,
  renderRoleEditorForm,
  renderRoleListCard,
  renderRouteEditorForm,
  validateRoleDraft,
  validateRouteDraft,
} from './roles-pane-forms.js';

export const ROLES_PANE_I18N_KEYS = [
  'cpTabRoles',
  'cpRolesTemplatesTitle',
  'cpRolesSeedBtn',
  'cpRolesSeededToast',
  'cpRolesNewBtn',
  'cpRolesOpenViewBtn',
  'cpRolesEmpty',
  'cpRolesIdLabel',
  'cpRolesSlugLabel',
  'cpRolesNameLabel',
  'cpRolesPresetLabel',
  'cpRolesScopeLabel',
  'cpRolesScopeAll',
  'cpRolesScopeSelected',
  'cpRolesCharterLabel',
  'cpRolesCharterPlaceholder',
  'cpRolesDailyCapLabel',
  'cpRolesDailyCapPlaceholder',
  'cpRolesSaveBtn',
  'cpRolesSavedToast',
  'cpRolesInvalidInput',
  'cpRolesRoutesTitle',
  'cpRolesNewRouteBtn',
  'cpRolesRoutesEmpty',
  'cpRolesRouteSourceLabel',
  'cpRolesRoutePatternLabel',
  'cpRolesRouteEventsLabel',
  'cpRolesRouteTargetLabel',
  'cpRolesRouteStrategyLabel',
  'cpRolesRouteStrategyRef',
  'cpRolesRouteStrategyHome',
  'cpRolesRouteSavedToast',
  'cpRolesRouteDeletedToast',
  'cpRolesDryRunTitle',
  'cpRolesDryRunSampleLabel',
  'cpRolesDryRunPlaceholder',
  'cpRolesDryRunBtn',
  'cpRolesDryRunRunning',
  'cpRolesDryRunHint',
];

export function createRolesPane(deps) {
  const { request, uuid, toast, touch, refreshWorkspace, openRole } = deps;

  const st = {
    status: 'idle',
    roles: [],
    routes: [],
    templates: [],
    repos: [],
    profiles: [],
    managedSkills: [],
    managedSkillsLoaded: false,
    editor: null,
    routeEditor: null,
    dryRun: { roleId: '', sampleEvent: '', running: false, output: null, error: null },
    busyKey: null,
  };

  let loadSeq = 0;
  let openGen = 0;
  let dryRunSeq = 0;
  let dryRunAbort = null;

  async function load() {
    const seq = ++loadSeq;
    st.status = 'loading';
    touch();
    try {
      const { status, data } = await request('/app/api/roles');
      if (seq !== loadSeq) return;
      if (status === 200 && data) {
        st.roles = Array.isArray(data.roles) ? data.roles : [];
        st.routes = Array.isArray(data.routes) ? data.routes : [];
        st.templates = Array.isArray(data.templates) ? data.templates : [];
        st.repos = Array.isArray(data.repos) ? data.repos : [];
        st.profiles = Array.isArray(data.profiles) ? data.profiles : [];
        st.managedSkills = Array.isArray(data.managedSkills) ? data.managedSkills : [];
        st.managedSkillsLoaded = true;
        if ((!st.dryRun.roleId || !st.roles.some((r) => r.roleId === st.dryRun.roleId)) && st.roles[0]) {
          st.dryRun.roleId = st.roles[0].roleId;
        }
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

  async function mutateRoles(payload, busyKey, toastKey) {
    if (st.busyKey) return false;
    st.busyKey = busyKey;
    touch();
    try {
      const { status, data } = await request('/app/api/roles', { id: uuid(), ...payload });
      if (status === 200) {
        if (toastKey) toast(t(toastKey));
        await Promise.all([load(), refreshWorkspace()]);
        return true;
      }
      if (status !== 401) {
        const msg = typeof data?.error === 'string' ? data.error : t('cpActionFailed');
        if (st.editor && payload.action === 'upsert') st.editor.error = msg;
        else toast(msg);
      }
      return false;
    } catch {
      toast(t('cpActionFailed'));
      return false;
    } finally {
      st.busyKey = null;
      touch();
    }
  }

  async function mutateRoutes(payload, busyKey, toastKey) {
    if (st.busyKey) return false;
    st.busyKey = busyKey;
    touch();
    try {
      const { status, data } = await request('/app/api/inbound-routes', { id: uuid(), ...payload });
      if (status === 200) {
        if (toastKey) toast(t(toastKey));
        await Promise.all([load(), refreshWorkspace()]);
        return true;
      }
      if (status !== 401) {
        const msg = typeof data?.error === 'string' ? data.error : t('cpActionFailed');
        if (st.routeEditor && payload.action === 'upsert') st.routeEditor.error = msg;
        else toast(msg);
      }
      return false;
    } catch {
      toast(t('cpActionFailed'));
      return false;
    } finally {
      st.busyKey = null;
      touch();
    }
  }

  async function runDryRun(e) {
    e.preventDefault();
    const sample = st.dryRun.sampleEvent.trim();
    if (!sample || st.dryRun.running) return;
    const useEditorDraft = Boolean(st.editor?.soulText?.trim());
    const role = !useEditorDraft ? st.roles.find((r) => r.roleId === st.dryRun.roleId) : null;
    const charter = useEditorDraft ? st.editor.soulText.trim() : (role?.soulText ?? '');
    if (!charter) {
      st.dryRun.error = t('cpRolesInvalidInput');
      touch();
      return;
    }
    dryRunAbort?.abort();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    dryRunAbort = controller;
    const seq = ++dryRunSeq;
    st.dryRun.running = true;
    st.dryRun.error = null;
    st.dryRun.output = null;
    touch();
    try {
      const payload = useEditorDraft
        ? { action: 'dry_run', name: st.editor.name.trim() || 'Otto Role', soulText: charter, sampleEvent: sample }
        : { action: 'dry_run', roleId: role.roleId, sampleEvent: sample };
      const { status, data } = await request('/app/api/roles', payload, undefined, controller?.signal);
      if (seq !== dryRunSeq) return;
      if (status === 200 && data) {
        st.dryRun.output = String(data.output ?? '');
      } else if (status !== 401) {
        st.dryRun.error = typeof data?.error === 'string' ? data.error : t('cpActionFailed');
      }
    } catch {
      if (seq !== dryRunSeq) return;
      st.dryRun.error = t('cpActionFailed');
    } finally {
      if (seq === dryRunSeq) {
        st.dryRun.running = false;
        dryRunAbort = null;
        touch();
      }
    }
  }

  async function submitRoleEditor(e) {
    e.preventDefault();
    const ed = st.editor;
    if (!ed || st.busyKey) return;
    const checked = validateRoleDraft(ed);
    if (!checked.ok) {
      ed.error = t(checked.errorKey);
      touch();
      return;
    }
    const ok = await mutateRoles(checked.payload, `save:${checked.payload.roleId}`, 'cpRolesSavedToast');
    if (ok) {
      // Lock roleId immediately after Step 1 succeeds so a Step 2 retry never creates a duplicate Role.
      ed.isEdit = true;
      ed.roleId = checked.payload.roleId;
      if (Array.isArray(ed.skillBindings) && ed.skillsDirty) {
        st.busyKey = `skills:${checked.payload.roleId}`;
        touch();
        try {
          const validIds = new Set((st.managedSkills ?? []).map((s) => s.skillId));
          const cleanBindings = ed.skillBindings
            .filter((b) => !st.managedSkillsLoaded || validIds.has(b.skillId))
            .map((b) => {
              const rawPrio = b.priorityDraft !== undefined ? b.priorityDraft : b.priority;
              const numPrio = rawPrio === '' || rawPrio === null || rawPrio === undefined ? 100 : Number(rawPrio);
              return {
                skillId: b.skillId,
                attachMode: b.attachMode || 'on_demand',
                priority: Number.isFinite(numPrio) ? Math.max(0, Math.min(10000, Math.trunc(numPrio))) : 100,
              };
            });
          const { status, data } = await request(`/app/api/roles/${encodeURIComponent(checked.payload.roleId)}/skills`, {
            id: uuid(),
            bindings: cleanBindings,
          });
          if (status === 200) {
            toast(t('cpRoleSkillBindingsSavedToast'));
            await Promise.all([load(), refreshWorkspace()]);
          } else if (status === 401) {
            return;
          } else {
            const bindErrKey = {
              max_skills_exceeded: 'cpRoleSkillsMaxErr',
              skill_not_found: 'cpRoleSkillNotFoundErr',
              role_archived: 'cpRoleSkillRoleArchivedErr',
              id_conflict: 'cpRoleSkillConflictErr',
            }[data?.error];
            ed.error = t(bindErrKey ?? 'cpActionFailed');
            return;
          }
        } catch {
          ed.error = t('cpActionFailed');
          return;
        } finally {
          st.busyKey = null;
          touch();
        }
      }
      st.editor = null;
      touch();
    }
  }

  async function submitRouteEditor(e) {
    e.preventDefault();
    const ed = st.routeEditor;
    if (!ed || st.busyKey) return;
    const checked = validateRouteDraft(ed);
    if (!checked.ok) {
      ed.error = t(checked.errorKey);
      touch();
      return;
    }
    const ok = await mutateRoutes(checked.payload, `rt:${checked.payload.routeId}`, 'cpRolesRouteSavedToast');
    if (ok) {
      st.routeEditor = null;
      touch();
    }
  }

  return {
    open(opts = {}) {
      const myGen = ++openGen;
      void load().then(() => {
        if (myGen !== openGen || st.editor) return;
        if (opts.editRoleId) {
          const hit = st.roles.find((r) => r.roleId === opts.editRoleId && r.status !== 'archived');
          if (hit) {
            st.editor = draftFromRole(hit);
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
      return Boolean(st.busyKey || st.dryRun.running);
    },
    hasUnsavedChanges() {
      return Boolean(st.editor || st.routeEditor);
    },
    discardUnsavedChanges() {
      openGen += 1;
      dryRunSeq += 1;
      dryRunAbort?.abort();
      dryRunAbort = null;
      st.dryRun.running = false;
      st.editor = null;
      st.routeEditor = null;
    },
    render() {
      const busy = Boolean(st.busyKey);
      const activeRoles = st.roles.filter((r) => r.status !== 'archived');
      return h('div', { class: 'cp-pane cp-roles-root' },
        h('div', { class: 'cp-toolbar' },
          h('button', {
            type: 'button',
            class: 'cp-primary-btn',
            disabled: busy ? true : null,
            dataset: { focus: 'cp-roles-new' },
            onclick: () => { st.editor = emptyRoleDraft(); touch(); },
          }, icon('plus'), t('cpRolesNewBtn')),
          st.templates.map((tpl) => h('button', {
            type: 'button',
            class: 'cp-mini-btn',
            disabled: busy ? true : null,
            dataset: { templateId: tpl.templateId, focus: `cp-roles-tpl:${tpl.templateId}` },
            onclick: () => void mutateRoles({ action: 'seed_template', templateId: tpl.templateId, withRoute: true }, `seed:${tpl.templateId}`, 'cpRolesSeededToast'),
          }, icon('sparkle'), ' ', `${t('cpRolesSeedBtn')}: ${tpl.name}`))),
        renderRoleEditorForm({
          ed: st.editor,
          repos: st.repos,
          managedSkills: st.managedSkills,
          busy,
          onSubmit: submitRoleEditor,
          onCancel: () => { st.editor = null; touch(); },
          onTouch: touch,
        }),
        st.status === 'loading' && st.roles.length === 0
          ? h('p', { class: 'cp-empty' }, t('cpLoading'))
          : st.roles.length === 0
            ? h('p', { class: 'cp-empty' }, t('cpRolesEmpty'))
            : h('div', { class: 'cp-list' },
              st.roles.map((r) => renderRoleListCard({
                role: r,
                busy,
                onOpenRole: openRole,
                onEditRole: (target) => { st.editor = draftFromRole(target); touch(); },
                onToggleStatus: (target, nextStatus) => {
                  const toastKey = target.status === 'archived'
                    ? 'roleRestoredToast'
                    : nextStatus === 'paused'
                      ? 'rolePausedToast'
                      : 'roleResumedToast';
                  void mutateRoles({ action: 'set_status', roleId: target.roleId, status: nextStatus }, `st:${target.roleId}`, toastKey);
                },
              }))),
        h('section', { class: 'cp-section', dataset: { roleSection: 'routes' } },
          h('div', { class: 'cp-section-head' },
            h('h4', null, icon('route'), ' ', t('cpRolesRoutesTitle')),
            activeRoles.length > 0
              ? h('button', {
                type: 'button',
                class: 'cp-mini-btn',
                disabled: busy ? true : null,
                dataset: { focus: 'cp-roles-new-route' },
                onclick: () => { st.routeEditor = emptyRouteDraft(activeRoles[0].roleId); touch(); },
              }, icon('plus'), t('cpRolesNewRouteBtn'))
              : null),
          renderRouteEditorForm({
            ed: st.routeEditor,
            activeRoles,
            busy,
            onSubmit: submitRouteEditor,
            onCancel: () => { st.routeEditor = null; touch(); },
            onTouch: touch,
          }),
          st.routes.length === 0
            ? h('p', { class: 'dialog-hint' }, t('cpRolesRoutesEmpty'))
            : h('div', { class: 'cp-list' },
              st.routes.map((rt) => h('div', { class: 'cp-card' },
                h('div', { class: 'cp-card-head' },
                  h('div', { class: 'cp-badges' },
                    h('span', { class: 'cp-badge' }, rt.source),
                    h('code', null, rt.repoPattern),
                    h('span', { class: 'cp-badge' }, (rt.eventTypes ?? []).join(', ')),
                    h('span', { class: `cp-badge${rt.enabled ? ' accent' : ''}` }, rt.targetRoleId)),
                  h('div', { class: 'cp-card-actions' },
                    h('button', {
                      type: 'button',
                      class: 'cp-mini-btn',
                      disabled: busy ? true : null,
                      onclick: () => void mutateRoutes({ action: 'toggle', routeId: rt.routeId, enabled: !rt.enabled }, `tgl:${rt.routeId}`),
                    }, rt.enabled ? t('cpProfDisableBtn') : t('cpProfEnableBtn')),
                    h('button', {
                      type: 'button',
                      class: 'cp-mini-btn danger',
                      disabled: busy ? true : null,
                      onclick: () => void mutateRoutes({ action: 'delete', routeId: rt.routeId }, `del:${rt.routeId}`, 'cpRolesRouteDeletedToast'),
                    }, t('cpDelete')))))))),
        h('section', { class: 'cp-section', dataset: { roleSection: 'dryrun' } },
          h('div', { class: 'cp-section-head' },
            h('h4', null, icon('sparkle'), ' ', t('cpRolesDryRunTitle')),
            h('span', { class: 'dialog-hint' }, t('cpRolesDryRunHint'))),
          h('form', { class: 'cp-create-form', onsubmit: runDryRun },
            st.roles.length > 0
              ? h('select', {
                class: 'cp-select',
                'aria-label': t('cpRolesRouteTargetLabel'),
                disabled: st.dryRun.running ? true : null,
                dataset: { focus: 'role-dryrun-select' },
                onchange: (e) => {
                  dryRunSeq += 1;
                  dryRunAbort?.abort();
                  dryRunAbort = null;
                  st.dryRun.roleId = e.target.value;
                  st.dryRun.output = null;
                  st.dryRun.error = null;
                  touch();
                },
              }, st.roles.map((r) => h('option', { value: r.roleId, selected: st.dryRun.roleId === r.roleId }, `${r.name} (@${r.slug})`)))
              : null,
            h('textarea', {
              class: 'cp-textarea',
              rows: 2,
              maxlength: 8000,
              placeholder: t('cpRolesDryRunPlaceholder'),
              'aria-label': t('cpRolesDryRunSampleLabel'),
              disabled: st.dryRun.running ? true : null,
              dataset: { focus: 'role-dryrun-sample' },
              oninput: (e) => { st.dryRun.sampleEvent = e.target.value; },
            }, st.dryRun.sampleEvent),
            h('div', { class: 'cp-form-actions' },
              h('button', { type: 'submit', class: 'cp-primary-btn', disabled: st.dryRun.running ? true : null },
                st.dryRun.running ? t('cpRolesDryRunRunning') : t('cpRolesDryRunBtn'))),
            st.dryRun.error ? h('p', { class: 'cp-error', role: 'alert' }, st.dryRun.error) : null,
            st.dryRun.output !== null ? h('pre', { class: 'role-dryrun-output' }, st.dryRun.output) : null)));
    },
  };
}
