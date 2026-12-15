// Role-based Agent Profiles control plane (Stage 1: Notes routing, readonly locks, and fallback chains).
// Built strictly with h() and icon() from dom.js — zero HTML sinks, zero inline styles, zero LLM calls.
import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';
import { nextRovingItem } from './model.js';

export const PROFILE_FILTER_ROLES = ['all', 'architect', 'builder', 'verifier', 'advisor', 'general'];
export const PROFILE_ROLES = ['architect', 'builder', 'verifier', 'advisor', 'general'];
export const PROFILE_REASONING_EFFORTS = ['', 'low', 'medium', 'high', 'xhigh'];
export const READONLY_LOCKED_ROLES = new Set(['architect', 'verifier', 'advisor']);
const COMMON_AGENTS = ['pi', 'codex', 'claude-code', 'opencode', 'dsh', 'zcode'];
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ACCOUNT_SLOT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MULTI_SLOT_AGENTS = new Set(['codex', 'claude-code']);

export const PROFILES_I18N_KEYS = [
  'cpTabProfiles',
  'cpProfFilter_all',
  'cpProfRole_architect',
  'cpProfRole_builder',
  'cpProfRole_verifier',
  'cpProfRole_advisor',
  'cpProfRole_general',
  'cpProfMode_write',
  'cpProfMode_readonly',
  'cpProfEffort_default',
  'cpProfEffort_low',
  'cpProfEffort_medium',
  'cpProfEffort_high',
  'cpProfEffort_xhigh',
  'cpProfSeedBtn',
  'cpProfSeededToast',
  'cpProfNewBtn',
  'cpProfEditBtn',
  'cpProfEnableBtn',
  'cpProfDisableBtn',
  'cpProfDisabledBadge',
  'cpProfReadonlyLockBadge',
  'cpProfAnyMachine',
  'cpProfFallbackLabel',
  'cpProfEmpty',
  'cpProfIdLabel',
  'cpProfIdPlaceholder',
  'cpProfLabelLabel',
  'cpProfLabelPlaceholder',
  'cpProfRoleLabel',
  'cpProfMachineLabel',
  'cpProfAgentLabel',
  'cpProfAccountLabel',
  'cpProfAccount_auto',
  'cpProfAccount_default',
  'cpProfAccountUnreported',
  'cpProfAccountBadge',
  'cpProfModelLabel',
  'cpProfModelPlaceholder',
  'cpProfEffortLabel',
  'cpProfModeLabel',
  'cpProfFallbackInputLabel',
  'cpProfFallbackPlaceholder',
  'cpProfNotesLabel',
  'cpProfNotesPlaceholder',
  'cpProfReadonlyLockHint',
  'cpProfSaveBtn',
  'cpProfSavedToast',
  'cpProfDeletedToast',
  'cpProfInvalidId',
  'cpProfInvalidRequired',
  'cpProfDeleteConfirm',
];

export function isReadonlyLockedRole(roleKind) {
  return READONLY_LOCKED_ROLES.has(roleKind);
}

export function normalizeProfileDraft(draft) {
  const profileId = String(draft.profileId ?? '').trim().toLowerCase();
  const label = String(draft.label ?? '').trim();
  const roleKind = PROFILE_ROLES.includes(draft.roleKind) ? draft.roleKind : 'builder';
  const agent = String(draft.agent ?? '').trim().toLowerCase();
  const rawAccount = String(draft.account ?? '').trim().toLowerCase();
  const account =
    !rawAccount ||
    rawAccount === 'auto' ||
    !ACCOUNT_SLOT_RE.test(rawAccount) ||
    (agent === 'pi' && rawAccount !== 'default')
      ? null
      : rawAccount;
  const notes = String(draft.notes ?? '').trim();
  const deviceHint = String(draft.deviceHint ?? '').trim() || null;
  const model = String(draft.model ?? '').trim() || null;
  const reasoningEffort = ['low', 'medium', 'high', 'xhigh'].includes(draft.reasoningEffort)
    ? draft.reasoningEffort
    : null;
  const defaultMode = isReadonlyLockedRole(roleKind)
    ? 'readonly'
    : draft.defaultMode === 'readonly'
      ? 'readonly'
      : 'write';
  const seen = new Set();
  const fallbackProfiles = String(draft.fallbackText ?? '')
    .split(/[\s,，]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => {
      if (!s || s === profileId || seen.has(s) || !PROFILE_ID_RE.test(s)) return false;
      seen.add(s);
      return true;
    })
    .slice(0, 6);

  return {
    profileId,
    label,
    roleKind,
    notes,
    deviceHint,
    agent,
    account,
    model,
    reasoningEffort,
    defaultMode,
    fallbackProfiles,
    enabled: draft.enabled !== false,
  };
}

function emptyDraft(defaultAgent = 'pi') {
  return {
    isEdit: false,
    profileId: '',
    label: '',
    roleKind: 'builder',
    notes: '',
    deviceHint: '',
    agent: defaultAgent,
    account: 'auto',
    model: '',
    reasoningEffort: '',
    defaultMode: 'write',
    fallbackText: '',
    enabled: true,
    errorText: null,
  };
}

function draftFromProfile(p) {
  return {
    isEdit: true,
    profileId: p.profileId,
    label: p.label,
    roleKind: p.roleKind,
    notes: p.notes ?? '',
    deviceHint: p.deviceHint ?? '',
    agent: p.agent,
    account: p.account || 'auto',
    model: p.model ?? '',
    reasoningEffort: p.reasoningEffort ?? '',
    defaultMode: isReadonlyLockedRole(p.roleKind) ? 'readonly' : p.defaultMode,
    fallbackText: Array.isArray(p.fallbackProfiles) ? p.fallbackProfiles.join(', ') : '',
    enabled: p.enabled !== false,
    errorText: null,
  };
}

export function createProfilesPane(deps) {
  const { request, uuid, toast, touch, refreshWorkspace } = deps;

  const state = {
    status: 'idle',
    profiles: [],
    machines: [],
    roleFilter: 'all',
    editor: null,
    initialDraftSig: null,
    confirmDeleteId: null,
    busyKey: null,
  };

  function availableAgents(deviceHint) {
    const set = new Set();
    const matchedMachine = deviceHint
      ? state.machines.find((m) => m.name === deviceHint || m.deviceId === deviceHint)
      : null;
    const sourceMachines = matchedMachine ? [matchedMachine] : state.machines;
    for (const m of sourceMachines) {
      for (const ag of m.agents ?? []) set.add(ag);
    }
    for (const ag of COMMON_AGENTS) set.add(ag);
    if (state.editor?.agent) set.add(state.editor.agent);
    return [...set];
  }

  function suggestedModels(deviceHint, agent) {
    if (!agent) return [];
    const seen = new Set();
    const out = [];
    const matchedMachine = deviceHint
      ? state.machines.find((m) => m.name === deviceHint || m.deviceId === deviceHint)
      : null;
    const sourceMachines = matchedMachine ? [matchedMachine] : state.machines;
    for (const m of sourceMachines) {
      const entries = m.modelsByAgent?.[agent] ?? [];
      for (const entry of entries) {
        if (!seen.has(entry.id)) {
          seen.add(entry.id);
          out.push(entry);
        }
      }
    }
    return out;
  }

  function availableAccountOptions(deviceHint, agent, currentAccount) {
    const base = [
      { value: 'auto', label: t('cpProfAccount_auto') },
      { value: 'default', label: t('cpProfAccount_default') },
    ];
    if (!agent || agent === 'pi') return base;
    const matchedMachine = deviceHint
      ? state.machines.find((m) => m.name === deviceHint || m.deviceId === deviceHint)
      : null;
    const onlineMachines = state.machines.filter((m) => m.online);
    const sourceMachines = matchedMachine
      ? [matchedMachine]
      : onlineMachines.length > 0
        ? onlineMachines
        : state.machines;
    const slots = new Map();
    for (const m of sourceMachines) {
      for (const entry of m.accountsByAgent?.[agent] ?? []) {
        if (!entry?.slot || entry.slot === 'default' || entry.slot === 'auto') continue;
        const prev = slots.get(entry.slot);
        if (!prev || (entry.enabled && !entry.needsSignIn)) {
          slots.set(entry.slot, entry);
        }
      }
    }
    if (!MULTI_SLOT_AGENTS.has(agent) && slots.size === 0 && (!currentAccount || currentAccount === 'auto' || currentAccount === 'default')) {
      return base;
    }
    const named = [...slots.values()].sort(
      (a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.slot.localeCompare(b.slot),
    );
    const out = [
      ...base,
      ...named.map((s) => ({
        value: s.slot,
        label: !s.enabled
          ? `${s.slot} (${t('acctStatus_disabled')})`
          : s.needsSignIn
            ? `${s.slot} (${t('acctStatus_needsSignIn')})`
            : s.authStatus === 'unauthenticated'
              ? `${s.slot} (${t('acctStatus_unauthenticated')})`
              : s.slot,
      })),
    ];
    if (
      currentAccount &&
      currentAccount !== 'auto' &&
      currentAccount !== 'default' &&
      !slots.has(currentAccount)
    ) {
      out.push({ value: currentAccount, label: `${currentAccount} (${t('cpProfAccountUnreported')})` });
    }
    return out;
  }

  async function load() {
    state.status = 'loading';
    touch();
    try {
      const { status, data } = await request('/app/api/profiles');
      if (status === 200 && data) {
        state.profiles = Array.isArray(data.profiles) ? data.profiles : [];
        state.machines = Array.isArray(data.machines) ? data.machines : [];
        state.status = 'ready';
      } else if (status !== 401) {
        state.status = 'error';
      }
    } catch {
      state.status = 'error';
    }
    touch();
  }

  async function mutate(payload, busyKey, successToastKey) {
    if (state.busyKey) return false;
    state.busyKey = busyKey;
    touch();
    try {
      const { status, data } = await request('/app/api/profiles', { id: uuid(), ...payload });
      if (status === 200) {
        if (successToastKey) toast(t(successToastKey));
        await Promise.all([load(), refreshWorkspace()]);
        return true;
      }
      if (status !== 401) {
        const msg = typeof data?.message === 'string' ? data.message : t('cpActionFailed');
        if (state.editor && payload.action === 'upsert') state.editor.errorText = msg;
        else toast(msg);
      }
      return false;
    } catch {
      toast(t('cpActionFailed'));
      return false;
    } finally {
      state.busyKey = null;
      touch();
    }
  }

  function openNewEditor() {
    const firstAgent = state.machines.flatMap((m) => m.agents ?? [])[0] ?? 'pi';
    state.editor = emptyDraft(firstAgent);
    state.initialDraftSig = JSON.stringify(normalizeProfileDraft(state.editor));
    state.confirmDeleteId = null;
    touch();
  }

  function openEdit(profile) {
    state.editor = draftFromProfile(profile);
    state.initialDraftSig = JSON.stringify(normalizeProfileDraft(state.editor));
    state.confirmDeleteId = null;
    touch();
  }

  async function submitEditor(e) {
    e.preventDefault();
    const ed = state.editor;
    if (!ed || state.busyKey) return;
    const normalized = normalizeProfileDraft(ed);
    if (!PROFILE_ID_RE.test(normalized.profileId)) {
      ed.errorText = t('cpProfInvalidId');
      touch();
      return;
    }
    if (!normalized.label || !normalized.agent) {
      ed.errorText = t('cpProfInvalidRequired');
      touch();
      return;
    }
    ed.errorText = null;
    const ok = await mutate({ action: 'upsert', profile: normalized }, `save:${normalized.profileId}`, 'cpProfSavedToast');
    if (ok) {
      state.editor = null;
      state.initialDraftSig = null;
      touch();
    }
  }

  function renderEditor() {
    const ed = state.editor;
    if (!ed) return null;
    const busy = Boolean(state.busyKey);
    const lockedReadonly = isReadonlyLockedRole(ed.roleKind);
    const agents = availableAgents(ed.deviceHint);
    const accountOptions = availableAccountOptions(ed.deviceHint, ed.agent, ed.account);
    const models = suggestedModels(ed.deviceHint, ed.agent);
    const datalistId = 'cp-profile-models-datalist';

    return h('form', { class: 'cp-create-form', onsubmit: submitEditor },
      h('div', { class: 'cp-form-grid' },
        h('input', {
          type: 'text',
          class: 'cp-input',
          maxlength: 48,
          disabled: ed.isEdit || busy,
          placeholder: t('cpProfIdPlaceholder'),
          'aria-label': t('cpProfIdLabel'),
          dataset: { focus: 'cp-prof-id' },
          value: ed.profileId,
          oninput: (e) => { ed.profileId = e.target.value; ed.errorText = null; },
        }),
        h('input', {
          type: 'text',
          class: 'cp-input',
          maxlength: 80,
          disabled: busy,
          placeholder: t('cpProfLabelPlaceholder'),
          'aria-label': t('cpProfLabelLabel'),
          dataset: { focus: 'cp-prof-label' },
          value: ed.label,
          oninput: (e) => { ed.label = e.target.value; ed.errorText = null; },
        }),
        h('select', {
          class: 'cp-select',
          disabled: busy,
          'aria-label': t('cpProfRoleLabel'),
          onchange: (e) => {
            ed.roleKind = e.target.value;
            if (isReadonlyLockedRole(ed.roleKind)) ed.defaultMode = 'readonly';
            touch();
          },
        }, PROFILE_ROLES.map((role) =>
          h('option', { value: role, selected: ed.roleKind === role }, t(`cpProfRole_${role}`)))),
        h('select', {
          class: 'cp-select',
          disabled: busy,
          'aria-label': t('cpProfMachineLabel'),
          onchange: (e) => { ed.deviceHint = e.target.value; touch(); },
        },
        h('option', { value: '', selected: ed.deviceHint === '' }, t('cpProfAnyMachine')),
        state.machines.map((m) =>
          h('option', { value: m.name, selected: ed.deviceHint === m.name || ed.deviceHint === m.deviceId },
            m.online ? m.name : `${m.name} · ${t('offline')}`)))),
      h('div', { class: 'cp-form-grid' },
        h('select', {
          class: 'cp-select',
          disabled: busy,
          'aria-label': t('cpProfAgentLabel'),
          onchange: (e) => {
            ed.agent = e.target.value;
            if (ed.agent === 'pi' && ed.account !== 'auto' && ed.account !== 'default') {
              ed.account = 'auto';
            }
            touch();
          },
        }, agents.map((ag) => h('option', { value: ag, selected: ed.agent === ag }, ag))),
        h('select', {
          class: 'cp-select',
          disabled: busy,
          'aria-label': t('cpProfAccountLabel'),
          dataset: { focus: 'cp-prof-account' },
          onchange: (e) => { ed.account = e.target.value; touch(); },
        }, accountOptions.map((opt) =>
          h('option', { value: opt.value, selected: (ed.account || 'auto') === opt.value }, opt.label))),
        h('input', {
          type: 'text',
          class: 'cp-input',
          maxlength: 256,
          disabled: busy,
          list: models.length > 0 ? datalistId : undefined,
          placeholder: t('cpProfModelPlaceholder'),
          'aria-label': t('cpProfModelLabel'),
          value: ed.model,
          oninput: (e) => { ed.model = e.target.value; },
        }),
        models.length > 0
          ? h('datalist', { id: datalistId }, models.map((m) => h('option', { value: m.id }, m.name)))
          : null,
        h('select', {
          class: 'cp-select',
          disabled: busy,
          'aria-label': t('cpProfEffortLabel'),
          onchange: (e) => { ed.reasoningEffort = e.target.value; touch(); },
        }, PROFILE_REASONING_EFFORTS.map((eff) =>
          h('option', { value: eff, selected: ed.reasoningEffort === eff },
            eff ? t(`cpProfEffort_${eff}`) : t('cpProfEffort_default')))),
        h('select', {
          class: 'cp-select',
          disabled: busy || lockedReadonly,
          'aria-label': t('cpProfModeLabel'),
          onchange: (e) => { ed.defaultMode = e.target.value; touch(); },
        }, ['write', 'readonly'].map((mode) =>
          h('option', { value: mode, selected: (lockedReadonly ? 'readonly' : ed.defaultMode) === mode }, t(`cpProfMode_${mode}`))))),
      h('input', {
        type: 'text',
        class: 'cp-input',
        maxlength: 240,
        disabled: busy,
        placeholder: t('cpProfFallbackPlaceholder'),
        'aria-label': t('cpProfFallbackInputLabel'),
        value: ed.fallbackText,
        oninput: (e) => { ed.fallbackText = e.target.value; },
      }),
      h('textarea', {
        class: 'cp-textarea',
        rows: 3,
        maxlength: 240,
        disabled: busy,
        placeholder: t('cpProfNotesPlaceholder'),
        'aria-label': t('cpProfNotesLabel'),
        dataset: { focus: 'cp-prof-notes' },
        value: ed.notes,
        oninput: (e) => { ed.notes = e.target.value; },
      }, ed.notes),
      lockedReadonly
        ? h('p', { class: 'cp-trust-note ok' }, icon('shield'), t('cpProfReadonlyLockHint'))
        : null,
      ed.errorText ? h('p', { class: 'cp-error' }, ed.errorText) : null,
      h('div', { class: 'cp-form-actions' },
        h('button', { type: 'submit', class: 'cp-primary-btn', disabled: busy },
          state.busyKey?.startsWith('save:') ? t('cpSaving') : t('cpProfSaveBtn')),
        h('button', {
          type: 'button',
          class: 'cp-mini-btn',
          disabled: busy,
          onclick: () => { state.editor = null; state.initialDraftSig = null; touch(); },
        }, t('cpCancelEdit'))));
  }

  function renderProfileCard(p) {
    const busy = Boolean(state.busyKey);
    const lockedReadonly = isReadonlyLockedRole(p.roleKind);
    const effectiveMode = lockedReadonly ? 'readonly' : p.defaultMode;
    const confirmingDelete = state.confirmDeleteId === p.profileId;
    const pinnedAccount = p.account && p.account !== 'auto' ? p.account : null;
    const engineSummary = [
      pinnedAccount ? `${p.agent}@${pinnedAccount}` : p.agent,
      p.model ? p.model : null,
      p.reasoningEffort ? `effort:${p.reasoningEffort}` : null,
    ].filter(Boolean).join(' · ');

    return h('article', { class: `cp-card${p.enabled === false ? ' muted' : ''}` },
      h('div', { class: 'cp-card-head' },
        h('div', { class: 'cp-badges' },
          h('code', { class: 'cp-skill-path' }, p.profileId),
          h('span', { class: 'cp-badge accent' }, tOr(`cpProfRole_${p.roleKind}`, p.roleKind)),
          pinnedAccount ? h('span', { class: 'cp-badge' }, t('cpProfAccountBadge', { slot: pinnedAccount })) : null,
          h('span', { class: `cp-badge${lockedReadonly ? ' ok' : ''}` },
            lockedReadonly ? t('cpProfReadonlyLockBadge') : tOr(`cpProfMode_${effectiveMode}`, effectiveMode)),
          p.enabled === false ? h('span', { class: 'cp-badge warn' }, t('cpProfDisabledBadge')) : null),
        h('span', { class: 'cp-meta' }, p.deviceHint ? p.deviceHint : t('cpProfAnyMachine'))),
      h('p', { class: 'cp-note-text' },
        h('strong', null, p.label),
        ` — ${engineSummary}`),
      p.notes ? h('p', { class: 'cp-note-text' }, p.notes) : null,
      Array.isArray(p.fallbackProfiles) && p.fallbackProfiles.length > 0
        ? h('div', { class: 'cp-submeta' },
          h('span', null, t('cpProfFallbackLabel', { chain: p.fallbackProfiles.join(' → ') })))
        : null,
      h('div', { class: 'cp-card-actions' },
        h('button', {
          type: 'button',
          class: 'cp-action-btn primary',
          disabled: busy,
          onclick: () => openEdit(p),
        }, t('cpProfEditBtn')),
        h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy,
          onclick: () => void mutate({ action: 'toggle_enabled', profileId: p.profileId, enabled: p.enabled === false }, `toggle:${p.profileId}`),
        }, p.enabled === false ? t('cpProfEnableBtn') : t('cpProfDisableBtn')),
        confirmingDelete
          ? [
            h('button', {
              type: 'button',
              class: 'cp-action-btn danger',
              disabled: busy,
              onclick: async () => {
                const ok = await mutate({ action: 'delete', profileId: p.profileId }, `del:${p.profileId}`, 'cpProfDeletedToast');
                if (ok) {
                  state.confirmDeleteId = null;
                  if (state.editor?.profileId === p.profileId) {
                    state.editor = null;
                    state.initialDraftSig = null;
                  }
                  touch();
                }
              },
            }, t('cpProfDeleteConfirm')),
            h('button', {
              type: 'button',
              class: 'cp-action-btn',
              disabled: busy,
              onclick: () => { state.confirmDeleteId = null; touch(); },
            }, t('cpCancelEdit')),
          ]
          : h('button', {
            type: 'button',
            class: 'cp-action-btn danger',
            disabled: busy,
            onclick: () => { state.confirmDeleteId = p.profileId; touch(); },
          }, t('cpDelete'))));
  }

  return {
    open() {
      state.confirmDeleteId = null;
      if (state.status === 'idle') void load();
    },
    ensureLoaded() {
      if (state.status === 'idle') void load();
    },
    reload() {
      void load();
    },
    isBusy() {
      return Boolean(state.busyKey);
    },
    hasUnsavedChanges() {
      if (!state.editor) return false;
      return JSON.stringify(normalizeProfileDraft(state.editor)) !== state.initialDraftSig;
    },
    discardUnsavedChanges() {
      state.editor = null;
      state.initialDraftSig = null;
      state.confirmDeleteId = null;
    },
    render() {
      const busy = Boolean(state.busyKey);
      const filtered = state.roleFilter === 'all'
        ? state.profiles
        : state.profiles.filter((p) => p.roleKind === state.roleFilter);

      return h('div', { class: 'cp-pane' },
        h('div', { class: 'cp-toolbar' },
          h('div', {
            class: 'cp-pills',
            role: 'group',
            'aria-label': t('cpTabProfiles'),
            onkeydown: (e) => {
              const next = nextRovingItem(PROFILE_FILTER_ROLES, state.roleFilter, e.key);
              if (!next) return;
              e.preventDefault();
              state.roleFilter = next;
              touch();
              document.getElementById(`cp-prof-role-${next}`)?.focus({ preventScroll: true });
            },
          }, PROFILE_FILTER_ROLES.map((role) =>
            h('button', {
              id: `cp-prof-role-${role}`,
              type: 'button',
              tabindex: state.roleFilter === role ? '0' : '-1',
              'aria-pressed': String(state.roleFilter === role),
              class: `cp-pill${state.roleFilter === role ? ' active' : ''}`,
              onclick: () => {
                state.roleFilter = role;
                touch();
                document.getElementById(`cp-prof-role-${role}`)?.focus({ preventScroll: true });
              },
            }, role === 'all' ? t('cpProfFilter_all') : t(`cpProfRole_${role}`)))),
          h('button', {
            type: 'button',
            class: 'cp-mini-btn',
            disabled: busy || state.machines.length === 0,
            onclick: () => void mutate({ action: 'seed_defaults' }, 'seed', 'cpProfSeededToast'),
          }, icon('sparkle'), t('cpProfSeedBtn')),
          h('button', {
            type: 'button',
            class: 'cp-primary-btn',
            disabled: busy,
            onclick: () => {
              if (state.editor && !state.editor.isEdit) {
                state.editor = null;
                state.initialDraftSig = null;
                touch();
              } else {
                openNewEditor();
              }
            },
          }, icon('plus'), t('cpProfNewBtn'))),
        renderEditor(),
        state.status === 'loading' && state.profiles.length === 0
          ? h('p', { class: 'cp-empty' }, t('cpLoading'))
          : state.status === 'error'
            ? h('p', { class: 'cp-error' }, t('cpLoadFailed'))
            : filtered.length === 0
              ? h('p', { class: 'cp-empty' }, t('cpProfEmpty'))
              : h('div', { class: 'cp-list' }, filtered.map(renderProfileCard)));
    },
  };
}
