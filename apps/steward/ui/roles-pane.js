import { draftChanged, trackDraft, alertModal, confirmModal, helpButton } from './ui-helpers.js';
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
  renderRouteEditorForm,
  routeDraftFromRow,
  validateRoleDraft,
  validateRouteDraft,
} from './roles-pane-forms.js';
import { renderRoleListCard } from './roles-pane-cards.js';

export const ROLES_PANE_I18N_KEYS = [
  'pbExport', 'pbImport', 'pbPreview', 'pbCollision',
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
  'cpRolesRouteSourceGeneric',
  'cpRolesRouteGenericSlugLabel',
  'cpRolesRouteTargetRepoLabel',
  'cpRolesRouteTargetRepoNone',
  'cpRolesRouteFilterTeamsLabel',
  'cpRolesRouteFilterProjectsLabel',
  'cpRolesRouteFilterLabelsLabel',
  'cpRolesRouteFilterStatesLabel',
  'cpRolesRoutePatternLabel',
  'cpRolesRouteEventsLabel',
  'cpRolesRouteTargetLabel',
  'cpRolesRouteStrategyLabel',
  'cpRolesRouteStrategyRef',
  'cpRolesRouteStrategyHome',
  'cpRolesRouteSavedToast',
  'cpRolesRouteDeletedToast',
  'cpRolesRouteDeleteConfirm',
  'cpRolesRouteDeleteConfirmYes',
  'cpRolesRouteDeleteConfirmNo',
  'cpRolesRouteErrSlug',
  'cpRolesRouteErrTarget',
  'cpRolesRouteErrEvents',
  'cpRolesRouteGenericPatternHint',
  'cpRolesFilterBadgeTeams',
  'cpRolesFilterBadgeProjects',
  'cpRolesFilterBadgeLabels',
  'cpRolesFilterBadgeStates',
  'cpInboundSourcesTitle',
  'cpInboundSourcesHint',
  'cpInboundSourcesNewBtn',
  'cpInboundSourcesEmpty',
  'cpInboundSourceSecretLabel',
  'cpInboundSourceSecretPlaceholder',
  'cpInboundSourceSaveBtn',
  'cpInboundSourceSavedToast',
  'cpInboundSourceInvalidSecret',
  'cpInboundSourceCopyUrlBtn',
  'cpInboundSourceCopiedToast',
  'cpInboundSourcePausedBadge',
  'cpInboundSourceActiveBadge',
  'cpInboundSourcePauseBtn',
  'cpInboundSourceResumeBtn',
  'cpInboundSourceReplayBtn',
  'cpInboundSourceReplayedToast',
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
    inboundSources: [],
    skippedPending: [],
    templates: [],
    repos: [],
    profiles: [],
    managedSkills: [],
    managedSkillsLoaded: false,
    editor: null,
    routeEditor: null,
    sourceEditor: null,
    confirmDeleteRouteId: null,
    dryRun: { roleId: '', sampleEvent: '', running: false, output: null, error: null },
    busyKey: null,
  };

  async function changePlaybook(payload) {
    if (st.busyKey) return;
    if (payload.action === 'once') return deps.onPlaybook(payload);
    st.busyKey = payload.entryId;
    touch();
    try {
      await deps.onPlaybook(payload);
    } finally {
      st.busyKey = null;
      touch();
    }
  }

  const collapsedProposals = new Set();
  let loadSeq = 0;
  let openGen = 0;
  let dryRunSeq = 0;
  let dryRunAbort = null;

  async function load() {
    const seq = ++loadSeq;
    st.status = 'loading';
    touch();
    try {
      const [rolesRes, sourcesRes] = await Promise.all([
        request('/app/api/roles'),
        request('/app/api/inbound-sources').catch(() => ({ status: 0, data: null })),
      ]);
      if (seq !== loadSeq) return;
      const { status, data } = rolesRes;
      if (status === 200 && data) {
        st.roles = Array.isArray(data.roles) ? data.roles : [];
        st.routes = Array.isArray(data.routes) ? data.routes : [];
        st.templates = Array.isArray(data.templates) ? data.templates : [];
        st.repos = Array.isArray(data.repos) ? data.repos : [];
        st.profiles = Array.isArray(data.profiles) ? data.profiles : [];
        st.managedSkills = Array.isArray(data.managedSkills) ? data.managedSkills : [];
        st.managedSkillsLoaded = true;
        if (sourcesRes.status === 200 && sourcesRes.data) {
          st.inboundSources = Array.isArray(sourcesRes.data.sources) ? sourcesRes.data.sources : [];
          st.skippedPending = Array.isArray(sourcesRes.data.skippedPending) ? sourcesRes.data.skippedPending : [];
        }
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

  async function transferBundle(roleId, file) {
    try {
      if (roleId) {
        const {status,data} = await request('/app/api/playbook',{action:'export',roleId});
        if (status!==200) throw new Error();
        const url = URL.createObjectURL(new Blob([JSON.stringify(data.files,null,2)],{type:'application/json'}));
        h('a',{href:url,download:roleId+'.bundle.json'}).click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
        return;
      }
      if (!file || file.size>512*1024) throw new Error();
      const files = JSON.parse(await file.text());
      const preview = await request('/app/api/playbook',{action:'preview',files});
      if (preview.status!==200) throw new Error();
      if (preview.data.conflicts.length) {
        await alertModal(t('pbCollision')+'\n'+JSON.stringify(preview.data.conflicts,null,2));
        return;
      }
      if (!await confirmModal(t('pbPreview')+'\n'+JSON.stringify(files,null,2))) return;
      const result = await request('/app/api/playbook',{action:'import',files});
      if (!result.data?.applied) throw new Error();
      await Promise.all([load(),refreshWorkspace()]);
    } catch { toast(t('cpActionFailed')); }
  }

  async function mutateRoles(payload, busyKey, toastKey) {
    if (st.busyKey) return false;
    st.busyKey = busyKey;
    touch();
    try {
      const { status, data } = await request('/app/api/roles', { id: uuid(), ...payload });
      if (status === 200) {
        st.confirmDeleteRouteId = null;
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
        st.confirmDeleteRouteId = null;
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

  async function mutateSources(payload, busyKey, toastKey) {
    if (st.busyKey) return false;
    st.busyKey = busyKey;
    touch();
    try {
      const { status, data } = await request('/app/api/inbound-sources', payload);
      if (status === 200) {
        if (toastKey) {
          toast(
            toastKey === 'cpInboundSourceReplayedToast'
              ? t(toastKey, { count: String(data?.replayed ?? 0) })
              : t(toastKey),
          );
        }
        await Promise.all([load(), refreshWorkspace()]);
        return true;
      }
      if (status === 403 && data?.error === 'reauth_required') {
        location.assign('/?reauth=1&next=/app');
        return false;
      }
      if (status !== 401) {
        const msg = typeof data?.error === 'string' ? data.error : t('cpActionFailed');
        if (st.sourceEditor && payload.action === 'configure') st.sourceEditor.error = msg;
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

  function webhookUrlForSource(source) {
    const origin = typeof location !== 'undefined' && location.origin ? location.origin : '';
    if (source.startsWith('generic:')) {
      return `${origin}/owner/in/generic/${encodeURIComponent(source.slice('generic:'.length))}`;
    }
    return `${origin}/owner/in/${encodeURIComponent(source)}`;
  }

  async function submitSourceEditor(e) {
    e.preventDefault();
    const ed = st.sourceEditor;
    if (!ed) return;
    const rawKind = String(ed.source ?? 'github').trim().toLowerCase();
    let source = rawKind;
    if (rawKind === 'generic') {
      const slug = String(ed.genericSlug ?? '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug)) {
        ed.error = t('cpRolesRouteErrSlug');
        touch();
        return;
      }
      source = `generic:${slug}`;
    }
    const secret = String(ed.secret ?? '').trim();
    if (secret.length < 8) {
      ed.error = t('cpInboundSourceInvalidSecret');
      touch();
      return;
    }
    ed.error = null;
    const ok = await mutateSources({ action: 'configure', source, secret }, `src:${source}`, 'cpInboundSourceSavedToast');
    if (ok) {
      st.sourceEditor = null;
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
            st.editor = trackDraft(draftFromRole(hit));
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
      return draftChanged(st.editor) || draftChanged(st.routeEditor) || draftChanged(st.sourceEditor);
    },
    discardUnsavedChanges() {
      collapsedProposals.clear();
      openGen += 1;
      dryRunSeq += 1;
      dryRunAbort?.abort();
      dryRunAbort = null;
      st.dryRun.running = false;
      st.editor = null;
      st.routeEditor = null;
      st.sourceEditor = null;
      st.confirmDeleteRouteId = null;
    },
    render() {
      const busy = Boolean(st.busyKey);
      const snapshots = new Map((deps.getSnapshot?.()?.roles ?? []).map(r => [r.roleId, r]));
      const activeRoles = st.roles.filter((r) => r.status !== 'archived');
      return h('div', { class: 'cp-pane cp-roles-root' },
        h('div', { class: 'cp-toolbar' },
          h('button', {
            type: 'button',
            class: 'cp-primary-btn',
            disabled: busy ? true : null,
            dataset: { focus: 'cp-roles-new' },
            onclick: () => { st.editor = trackDraft(emptyRoleDraft()); touch(); },
          }, icon('plus'), t('cpRolesNewBtn')),
          st.templates.map((tpl) => h('button', {
            type: 'button',
            class: 'cp-mini-btn',
            disabled: busy ? true : null,
            dataset: { templateId: tpl.templateId, focus: `cp-roles-tpl:${tpl.templateId}` },
            onclick: () => void mutateRoles({ action: 'seed_template', templateId: tpl.templateId, withRoute: true }, `seed:${tpl.templateId}`, 'cpRolesSeededToast'),
          }, icon('sparkle'), ' ', `${t('cpRolesSeedBtn')}: ${tpl.name}`))),
        h('details',{class:'cp-list'},h('summary',null,t('pbImport'),' / ',t('pbExport')),
          h('label',null,t('pbImport'),h('input',{type:'file',accept:'.json',onchange:e=>void transferBundle(null,e.target.files[0])})),
          activeRoles.map(r=>h('button',{type:'button',class:'cp-mini-btn',onclick:()=>void transferBundle(r.roleId)},t('pbExport'),' · ',r.name))),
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
                snapshot: snapshots.get(r.roleId),
                onPlaybook: changePlaybook,
                collapsedProposals,
                busy,
                onOpenRole: openRole,
                onEditRole: (target) => { st.editor = trackDraft(draftFromRole(target)); touch(); },
                onToggleStatus: (target, nextStatus) => {
                  const toastKey = target.status === 'archived'
                    ? 'roleRestoredToast'
                    : nextStatus === 'paused'
                      ? 'rolePausedToast'
                      : 'roleResumedToast';
                  void mutateRoles({ action: 'set_status', roleId: target.roleId, status: nextStatus }, `st:${target.roleId}`, toastKey);
                },
              }))),
        h('section', { class: 'cp-section', dataset: { roleSection: 'inbound-sources' } },
          h('div', { class: 'cp-section-head' },
            h('div', null,
              h('h4', null, icon('shield'), ' ', t('cpInboundSourcesTitle'))),
            h('div', { class: 'cp-card-actions' },
              st.skippedPending.length > 0
                ? h('button', {
                    type: 'button',
                    class: 'cp-mini-btn',
                    disabled: busy ? true : null,
                    dataset: { focus: 'cp-inb-replay-all' },
                    onclick: () => void mutateSources({ action: 'replay', limit: 50 }, 'replay:all', 'cpInboundSourceReplayedToast'),
                  }, t('cpInboundSourceReplayBtn', { count: String(st.skippedPending.length) }))
                : null,
              h('button', {
                type: 'button',
                class: 'cp-mini-btn',
                disabled: busy ? true : null,
                dataset: { focus: 'cp-inb-new-source' },
                onclick: () => { st.sourceEditor = trackDraft({ source: 'linear', genericSlug: '', secret: '', error: null }); touch(); },
              }, icon('plus'), t('cpInboundSourcesNewBtn')))),
          st.sourceEditor
            ? h('form', { class: 'cp-create-form', onsubmit: submitSourceEditor },
                h('p', { class: 'dialog-hint' }, t('cpInboundSourcesHint')),
                h('div', { class: 'cp-form-grid' },
                  h('label', { class: 'subtopic-field' },
                    h('span', null, t('cpRolesRouteSourceLabel')),
                    h('select', {
                      class: 'cp-select',
                      disabled: busy ? true : null,
                      dataset: { focus: 'inb-src-kind' },
                      onchange: (e) => { st.sourceEditor.source = e.target.value; touch(); },
                    },
                    h('option', { value: 'github', selected: st.sourceEditor.source === 'github' }, 'GitHub'),
                    h('option', { value: 'gitlab', selected: st.sourceEditor.source === 'gitlab' }, 'GitLab'),
                    h('option', { value: 'linear', selected: st.sourceEditor.source === 'linear' }, 'Linear'),
                    h('option', { value: 'generic', selected: st.sourceEditor.source === 'generic' }, t('cpRolesRouteSourceGeneric')))),
                  st.sourceEditor.source === 'generic'
                    ? h('label', { class: 'subtopic-field' },
                        h('span', null, t('cpRolesRouteGenericSlugLabel')),
                        h('input', {
                          type: 'text',
                          value: st.sourceEditor.genericSlug,
                          placeholder: 'pagerduty',
                          disabled: busy ? true : null,
                          dataset: { focus: 'inb-src-slug' },
                          oninput: (e) => { st.sourceEditor.genericSlug = e.target.value; },
                        }))
                    : null,
                  h('label', { class: 'subtopic-field' },
                    h('span', null, t('cpInboundSourceSecretLabel')),
                    h('input', {
                      type: 'password',
                      autocomplete: 'new-password',
                      value: st.sourceEditor.secret,
                      placeholder: t('cpInboundSourceSecretPlaceholder'),
                      disabled: busy ? true : null,
                      dataset: { focus: 'inb-src-secret' },
                      oninput: (e) => { st.sourceEditor.secret = e.target.value; },
                    }))),
                st.sourceEditor.error ? h('p', { class: 'cp-error', role: 'alert' }, st.sourceEditor.error) : null,
                h('div', { class: 'cp-form-actions' },
                  h('button', { type: 'submit', class: 'cp-primary-btn', dataset: { focus: 'inb-src-save' }, disabled: busy ? true : null }, t('cpInboundSourceSaveBtn')),
                  h('button', { type: 'button', class: 'cp-mini-btn', disabled: busy ? true : null, onclick: () => { st.sourceEditor = null; touch(); } }, t('cpCancelEdit'))))
            : null,
          st.inboundSources.length === 0
            ? h('p', { class: 'dialog-hint' }, t('cpInboundSourcesEmpty'))
            : h('div', { class: 'cp-list' },
                st.inboundSources.map((src) => {
                  const isPaused = Boolean(src.pausedUntil && src.pausedUntil > Date.now());
                  const endpoint = webhookUrlForSource(src.source);
                  return h('div', { class: 'cp-card' },
                    h('div', { class: 'cp-card-head' },
                      h('div', { class: 'cp-badges' },
                        h('strong', null, src.source),
                        h('span', { class: `cp-badge${isPaused ? '' : ' accent'}` }, t(isPaused ? 'cpInboundSourcePausedBadge' : 'cpInboundSourceActiveBadge')),
                        h('code', { dataset: { inboundEndpoint: src.source } }, endpoint)),
                      h('div', { class: 'cp-card-actions' },
                        h('button', {
                          type: 'button',
                          class: 'cp-mini-btn',
                          dataset: { focus: `inb-src-copy:${src.source}` },
                          onclick: async () => {
                            try {
                              await navigator.clipboard.writeText(endpoint);
                              toast(t('cpInboundSourceCopiedToast'));
                            } catch {
                              const el = document.querySelector(`[data-inbound-endpoint="${CSS.escape(src.source)}"]`);
                              if (el && window.getSelection && document.createRange) {
                                const range = document.createRange();
                                range.selectNodeContents(el);
                                const sel = window.getSelection();
                                sel?.removeAllRanges();
                                sel?.addRange(range);
                              }
                              toast(endpoint);
                            }
                          },
                        }, t('cpInboundSourceCopyUrlBtn')),
                        h('button', {
                          type: 'button',
                          class: 'cp-mini-btn',
                          disabled: busy ? true : null,
                          dataset: { focus: `inb-src-pause:${src.source}` },
                          onclick: () => void mutateSources(
                            { action: 'pause', source: src.source, pausedUntil: isPaused ? null : Date.now() + 3600_000 },
                            `pause:${src.source}`,
                            'cpInboundSourceSavedToast',
                          ),
                        }, t(isPaused ? 'cpInboundSourceResumeBtn' : 'cpInboundSourcePauseBtn')))));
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
                onclick: () => { st.routeEditor = trackDraft(emptyRouteDraft(activeRoles[0].roleId)); st.confirmDeleteRouteId = null; touch(); },
              }, icon('plus'), t('cpRolesNewRouteBtn'))
              : null),
          renderRouteEditorForm({
            ed: st.routeEditor,
            activeRoles,
            repos: st.repos,
            busy,
            onSubmit: submitRouteEditor,
            onCancel: () => { st.routeEditor = null; touch(); },
            onTouch: touch,
          }),
          st.routes.length === 0
            ? h('p', { class: 'dialog-hint' }, t('cpRolesRoutesEmpty'))
            : h('div', { class: 'cp-list' },
              st.routes.map((rt) => {
                const boundRepo = rt.repoId ? st.repos.find((r) => r.repoId === rt.repoId) : null;
                const filterParts = [];
                if (rt.filter?.teams?.length) filterParts.push(t('cpRolesFilterBadgeTeams', { values: rt.filter.teams.join(', ') }));
                if (rt.filter?.projects?.length) filterParts.push(t('cpRolesFilterBadgeProjects', { values: rt.filter.projects.join(', ') }));
                if (rt.filter?.labels?.length) filterParts.push(t('cpRolesFilterBadgeLabels', { values: rt.filter.labels.join(', ') }));
                if (rt.filter?.states?.length) filterParts.push(t('cpRolesFilterBadgeStates', { values: rt.filter.states.join(', ') }));
                const confirming = st.confirmDeleteRouteId === rt.routeId;
                return h('div', { class: 'cp-card' },
                  h('div', { class: 'cp-card-head' },
                    h('div', { class: 'cp-badges' },
                      h('span', { class: 'cp-badge' }, rt.source),
                      rt.repoId
                        ? h('code', null, boundRepo ? boundRepo.name : rt.repoId)
                        : h('code', null, rt.repoPattern),
                      h('span', { class: 'cp-badge' }, (rt.eventTypes ?? []).join(', ')),
                      ...filterParts.map((fp) => h('span', { class: 'cp-badge' }, fp)),
                      h('span', { class: `cp-badge${rt.enabled ? ' accent' : ''}` }, rt.targetRoleId)),
                    h('div', { class: 'cp-card-actions' },
                      h('button', {
                        type: 'button',
                        class: 'cp-mini-btn',
                        disabled: busy ? true : null,
                        dataset: { focus: `route-edit:${rt.routeId}` },
                        onclick: () => { st.routeEditor = trackDraft(routeDraftFromRow(rt)); st.confirmDeleteRouteId = null; touch(); },
                      }, t('cpEdit')),
                      h('button', {
                        type: 'button',
                        class: 'cp-mini-btn',
                        disabled: busy ? true : null,
                        dataset: { focus: `route-toggle:${rt.routeId}` },
                        onclick: () => void mutateRoutes({ action: 'toggle', routeId: rt.routeId, enabled: !rt.enabled }, `tgl:${rt.routeId}`),
                      }, rt.enabled ? t('cpProfDisableBtn') : t('cpProfEnableBtn')),
                      confirming
                        ? [
                            h('span', { class: 'dialog-hint' }, t('cpRolesRouteDeleteConfirm')),
                            h('button', {
                              type: 'button',
                              class: 'cp-mini-btn danger',
                              disabled: busy ? true : null,
                              dataset: { focus: `route-del-yes:${rt.routeId}` },
                              onclick: () => void mutateRoutes({ action: 'delete', routeId: rt.routeId }, `del:${rt.routeId}`, 'cpRolesRouteDeletedToast'),
                            }, t('cpRolesRouteDeleteConfirmYes')),
                            h('button', {
                              type: 'button',
                              class: 'cp-mini-btn',
                              disabled: busy ? true : null,
                              dataset: { focus: `route-del-no:${rt.routeId}` },
                              onclick: () => { st.confirmDeleteRouteId = null; touch(); },
                            }, t('cpRolesRouteDeleteConfirmNo')),
                          ]
                        : h('button', {
                            type: 'button',
                            class: 'cp-mini-btn danger',
                            disabled: busy ? true : null,
                            dataset: { focus: `route-del:${rt.routeId}` },
                            onclick: () => { st.confirmDeleteRouteId = rt.routeId; touch(); },
                          }, t('cpDelete')))));
              }))),
        h('section', { class: 'cp-section', dataset: { roleSection: 'dryrun' } },
          h('div', { class: 'cp-section-head' },
            h('h4', null, icon('sparkle'), ' ', t('cpRolesDryRunTitle')),
            helpButton(t('cpRolesDryRunHint'))),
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
