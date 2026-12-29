import { helpButton } from './ui-helpers.js';
// ADR-0012 Stage 3: Owner Control Plane Managed Role Skills library pane (rendered inside the
// existing `skills` tab alongside Repository Skills, keeping CONTROL_PLANE_TABS at 9).
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';

export const MANAGED_SKILL_INDEX_BUDGET = 800;
// Matches `INDEX_HEADER.length` in `apps/steward/src/llm/role-skill-tools.ts` (verified by unit test).
const INDEX_HEADER_LEN = 85;
const SECTION_TAG_OVERHEAD = 51;
const MANAGED_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export const MANAGED_SKILLS_I18N_KEYS = [
  'cpSkillsSectionManaged',
  'cpSkillsSectionRepo',
  'cpManagedSkillsHint',
  'cpManagedSkillsEmpty',
  'cpManagedSkillNewBtn',
  'cpManagedSkillNameLabel',
  'cpManagedSkillDescLabel',
  'cpManagedSkillDescPlaceholder',
  'cpManagedSkillBodyLabel',
  'cpManagedSkillBodyPlaceholder',
  'cpManagedSkillSaveBtn',
  'cpManagedSkillSavedToast',
  'cpManagedSkillDeletedToast',
  'cpManagedSkillInUseErr',
  'cpManagedSkillSlugConflictErr',
  'cpManagedSkillTooLargeErr',
  'cpManagedSkillShaConflictErr',
  'cpManagedSkillSecretErr',
  'cpManagedSkillSlugInvalidErr',
  'cpManagedSkillReloadBtn',
  'cpManagedSkillUnbound',
  'cpRoleSkillsTitle',
  'cpRoleSkillsEmptyLib',
  'cpRoleSkillsMaxErr',
  'cpRoleSkillNotFoundErr',
  'cpRoleSkillRoleArchivedErr',
  'cpRoleSkillConflictErr',
  'cpRoleSkillMode_always_worker',
  'cpRoleSkillMode_on_demand',
  'cpRoleSkillMode_role_only',
  'cpRoleSkillPriorityLabel',
  'cpRoleSkillIndexBudgetOk',
  'cpRoleSkillIndexBudgetOver',
  'cpRoleSkillBindingsSavedToast',
  'cpRoleSkillChangedErr',
];

/**
 * Estimates the rendered `otto-role-skills-index` character footprint (including pi-durable tag
 * wrapper) for the Role editor's live budget readout (ADR-0012 §5).
 */
export function estimateRoleSkillIndexChars(bindings, skillsById) {
  const list = Array.isArray(bindings) ? bindings : [];
  if (list.length === 0) return 0;
  const map = skillsById instanceof Map
    ? skillsById
    : new Map((Array.isArray(skillsById) ? skillsById : []).map((s) => [s.skillId, s]));
  const sorted = [...list]
    .map((b) => {
      const skill = map.get(b.skillId);
      return {
        slug: skill?.slug ?? b.slug ?? b.skillId,
        description: skill?.description ?? b.description ?? '',
        attachMode: b.attachMode ?? 'on_demand',
        priority: Number(b.priority ?? 100),
      };
    })
    .sort((a, b) => a.priority - b.priority || a.slug.localeCompare(b.slug));
  let total = SECTION_TAG_OVERHEAD + INDEX_HEADER_LEN;
  for (const item of sorted) {
    total += 1 + `- ${item.slug} [${item.attachMode}]: ${item.description.trim()}`.length;
  }
  return total;
}

function managedErrorText(code, data) {
  if (code === 'skill_in_use') {
    const rolesText = Array.isArray(data?.roles)
      ? data.roles.map((r) => `@${r.roleSlug ?? r.roleId}`).join(', ')
      : '';
    return t('cpManagedSkillInUseErr', { roles: rolesText });
  }
  if (code === 'slug_conflict') return t('cpManagedSkillSlugConflictErr');
  if (code === 'secret_detected') return t('cpManagedSkillSecretErr');
  if (code === 'sha256_conflict') return t('cpManagedSkillShaConflictErr');
  if (code === 'too_large') return t('cpManagedSkillTooLargeErr');
  if (code === 'bad_request' && typeof data?.detail === 'string' && data.detail.toLowerCase().includes('slug')) {
    return t('cpManagedSkillSlugInvalidErr');
  }
  return t('cpActionFailed');
}

export function createManagedSkillsPane(deps) {
  const { request, uuid, toast, touch, refreshWorkspace, onChanged } = deps;

  const st = {
    status: 'idle',
    items: [],
    editor: null,
    confirmDeleteId: null,
    busyKey: null,
    error: null,
  };

  let loadSeq = 0;
  let editSeq = 0;

  async function load() {
    const seq = ++loadSeq;
    st.status = 'loading';
    st.error = null;
    touch();
    try {
      const { status, data } = await request('/app/api/role-skills');
      if (seq !== loadSeq) return;
      if (status === 200 && data) {
        st.items = Array.isArray(data.skills) ? data.skills : [];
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

  function confirmDiscardIfDirty() {
    if (!hasUnsavedChanges()) return true;
    if (typeof deps.confirm === 'function') return Boolean(deps.confirm(t('unsavedChangesConfirm')));
    if (typeof globalThis.window?.confirm === 'function') return globalThis.window.confirm(t('unsavedChangesConfirm'));
    return true;
  }

  async function openEdit(skillId) {
    if (st.busyKey) return;
    if (st.editor?.isEdit && st.editor.skillId === skillId) return;
    if (!confirmDiscardIfDirty()) return;
    const seq = ++editSeq;
    st.busyKey = `load:${skillId}`;
    st.error = null;
    touch();
    try {
      const { status, data } = await request(`/app/api/role-skills/${encodeURIComponent(skillId)}`);
      if (seq !== editSeq) return;
      if (status === 200 && data?.skill) {
        const s = data.skill;
        st.editor = {
          isEdit: true,
          skillId: s.skillId,
          slug: s.slug,
          name: s.name,
          description: s.description,
          markdown: s.markdown,
          initialSlug: s.slug,
          initialName: s.name,
          initialDescription: s.description,
          initialMarkdown: s.markdown,
          expectedSha256: s.sha256,
          conflict: false,
          error: null,
        };
      } else if (status !== 401) {
        toast(t('cpActionFailed'));
      }
    } catch {
      if (seq === editSeq) toast(t('cpActionFailed'));
    } finally {
      if (seq === editSeq) {
        st.busyKey = null;
        touch();
      }
    }
  }

  async function submitEditor(e) {
    e.preventDefault();
    const ed = st.editor;
    if (!ed || st.busyKey) return;
    const slug = String(ed.slug ?? '').trim().toLowerCase();
    const name = String(ed.name ?? '').trim();
    const description = String(ed.description ?? '').trim();
    const markdown = String(ed.markdown ?? '');
    if (!slug || !name || !description || !markdown.trim()) {
      ed.error = t('cpRolesInvalidInput');
      touch();
      return;
    }
    if (!MANAGED_SKILL_SLUG_RE.test(slug)) {
      ed.error = t('cpManagedSkillSlugInvalidErr');
      touch();
      return;
    }
    if (new TextEncoder().encode(markdown.replace(/\r\n/g, '\n')).byteLength > 8192) {
      ed.error = t('cpManagedSkillTooLargeErr');
      touch();
      return;
    }
    st.busyKey = 'save';
    ed.error = null;
    ed.conflict = false;
    touch();
    try {
      const payload = {
        id: uuid(),
        action: 'upsert',
        ...(ed.isEdit ? { skillId: ed.skillId, expectedSha256: ed.expectedSha256 } : {}),
        slug,
        name,
        description,
        markdown,
      };
      const { status, data } = await request('/app/api/role-skills', payload);
      if (status === 200 && data?.skill) {
        toast(t('cpManagedSkillSavedToast', { slug: data.skill.slug }));
        st.editor = null;
        await Promise.all([load(), refreshWorkspace?.()]);
        onChanged?.();
      } else if (status !== 401) {
        ed.conflict = data?.error === 'sha256_conflict';
        ed.error = managedErrorText(data?.error, data);
      }
    } catch {
      ed.error = t('cpActionFailed');
    } finally {
      st.busyKey = null;
      touch();
    }
  }

  async function removeSkill(item) {
    if (st.busyKey) return;
    st.busyKey = `del:${item.skillId}`;
    st.error = null;
    touch();
    try {
      const { status, data } = await request('/app/api/role-skills', {
        id: uuid(),
        action: 'remove',
        skillId: item.skillId,
        expectedSha256: item.sha256,
      });
      if (status === 200) {
        st.confirmDeleteId = null;
        if (st.editor?.skillId === item.skillId) st.editor = null;
        toast(t('cpManagedSkillDeletedToast', { slug: item.slug }));
        await Promise.all([load(), refreshWorkspace?.()]);
        onChanged?.();
      } else if (status !== 401) {
        st.confirmDeleteId = null;
        const msg = managedErrorText(data?.error, data);
        if (data?.error === 'sha256_conflict') {
          await load();
        }
        st.error = msg;
      }
    } catch {
      st.error = t('cpActionFailed');
    } finally {
      st.busyKey = null;
      touch();
    }
  }

  function renderEditor() {
    const ed = st.editor;
    if (!ed) return null;
    const busy = Boolean(st.busyKey);
    return h('form', { class: 'cp-create-form', dataset: { managedSkillForm: '1' }, onsubmit: submitEditor },
      h('div', { class: 'cp-form-grid' },
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpSkillSlugLabel')),
          h('input', {
            type: 'text',
            value: ed.slug,
            maxlength: 48,
            disabled: busy ? true : null,
            placeholder: 'security-audit',
            dataset: { focus: 'ms-slug' },
            oninput: (e) => { ed.slug = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpManagedSkillNameLabel')),
          h('input', {
            type: 'text',
            value: ed.name,
            maxlength: 80,
            disabled: busy ? true : null,
            dataset: { focus: 'ms-name' },
            oninput: (e) => { ed.name = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpManagedSkillDescLabel')),
          h('input', {
            type: 'text',
            value: ed.description,
            maxlength: 160,
            placeholder: t('cpManagedSkillDescPlaceholder'),
            disabled: busy ? true : null,
            dataset: { focus: 'ms-desc' },
            oninput: (e) => { ed.description = e.target.value; },
          }))),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpManagedSkillBodyLabel')),
        h('textarea', {
          class: 'cp-textarea',
          rows: 6,
          placeholder: t('cpManagedSkillBodyPlaceholder'),
          disabled: busy ? true : null,
          dataset: { focus: 'ms-body' },
          oninput: (e) => { ed.markdown = e.target.value; },
        }, ed.markdown)),
      ed.error ? h('p', { class: 'cp-error', role: 'alert' }, ed.error) : null,
      h('div', { class: 'cp-form-actions' },
        h('button', { type: 'submit', class: 'cp-primary-btn', disabled: busy ? true : null, dataset: { focus: 'ms-save' } }, t('cpManagedSkillSaveBtn')),
        ed.conflict && ed.isEdit
          ? h('button', { type: 'button', class: 'cp-mini-btn', disabled: busy ? true : null, onclick: () => void openEdit(ed.skillId) }, t('cpManagedSkillReloadBtn'))
          : null,
        h('button', {
          type: 'button',
          class: 'cp-mini-btn',
          disabled: busy ? true : null,
          onclick: () => { st.editor = null; touch(); },
        }, t('cpCancelEdit'))));
  }

  function renderCard(item) {
    const busy = Boolean(st.busyKey);
    const confirming = st.confirmDeleteId === item.skillId;
    const bindings = Array.isArray(item.bindings) ? item.bindings : [];
    return h('article', { class: 'cp-card', dataset: { managedSkillId: item.skillId, managedSkillSlug: item.slug } },
      h('div', { class: 'cp-card-head' },
        h('div', { class: 'cp-badges' },
          h('strong', null, item.name),
          h('code', { class: 'skill-sha-pill' }, `${item.slug}@${String(item.sha256 ?? '').slice(0, 7)}`),
          h('span', { class: 'cp-meta' }, `${item.bytes ?? 0} B`)),
        h('div', { class: 'cp-badges' },
          bindings.length > 0
            ? bindings.map((b) =>
              h('span', { class: 'cp-badge' }, `@${b.roleSlug} · ${tOr(`cpRoleSkillMode_${b.attachMode}`, b.attachMode)}`))
            : h('span', { class: 'cp-meta' }, t('cpManagedSkillUnbound')))),
      h('p', { class: 'cp-note-text' }, item.description),
      h('div', { class: 'cp-card-actions' },
        h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          dataset: { focus: `ms-edit:${item.skillId}` },
          onclick: () => void openEdit(item.skillId),
        }, t('cpSkillEdit')),
        confirming
          ? [
            h('button', {
              type: 'button',
              class: 'cp-action-btn danger',
              disabled: busy ? true : null,
              dataset: { focus: `ms-del-confirm:${item.skillId}` },
              onclick: () => void removeSkill(item),
            }, t('cpSkillDeleteConfirm')),
            h('button', {
              type: 'button',
              class: 'cp-mini-btn',
              disabled: busy ? true : null,
              onclick: () => { st.confirmDeleteId = null; touch(); },
            }, t('cpCancelEdit')),
          ]
          : h('button', {
            type: 'button',
            class: 'cp-action-btn danger',
            disabled: busy ? true : null,
            dataset: { focus: `ms-del:${item.skillId}` },
            onclick: () => { st.confirmDeleteId = item.skillId; st.error = null; touch(); },
          }, t('actionNoteRemove'))));
  }

  function render() {
    const busy = Boolean(st.busyKey);
    return h('section', { class: 'cp-sub-section', dataset: { managedSkillsSection: '1' } },
      h('div', { class: 'cp-toolbar' },
        h('div', { class: 'cp-section-heading' },
          h('h4', null, t('cpSkillsSectionManaged')),
          helpButton(t('cpManagedSkillsHint'))),
        h('button', {
          type: 'button',
          class: 'cp-primary-btn',
          disabled: busy ? true : null,
          dataset: { focus: 'ms-new-btn' },
          onclick: () => {
            if (!confirmDiscardIfDirty()) return;
            st.editor = st.editor && !st.editor.isEdit
              ? null
              : { isEdit: false, skillId: '', slug: '', name: '', description: '', markdown: '', expectedSha256: '', conflict: false, error: null };
            st.error = null;
            touch();
          },
        }, icon('plus'), t('cpManagedSkillNewBtn'))),
      st.error ? h('p', { class: 'cp-error', role: 'alert' }, st.error) : null,
      renderEditor(),
      st.status === 'loading' && st.items.length === 0
        ? h('p', { class: 'cp-empty' }, t('cpLoading'))
        : st.items.length === 0
          ? h('p', { class: 'cp-empty' }, t('cpManagedSkillsEmpty'))
          : h('div', { class: 'cp-list' }, st.items.map(renderCard)));
  }

  function reset() {
    editSeq += 1;
    st.editor = null;
    st.confirmDeleteId = null;
    st.busyKey = null;
    st.error = null;
  }

  function isBusy() {
    return Boolean(st.busyKey);
  }

  function hasUnsavedChanges() {
    const ed = st.editor;
    if (!ed) return false;
    if (!ed.isEdit) {
      return Boolean(
        String(ed.slug ?? '').trim()
        || String(ed.name ?? '').trim()
        || String(ed.description ?? '').trim()
        || String(ed.markdown ?? '').trim(),
      );
    }
    return (
      ed.slug !== ed.initialSlug
      || ed.name !== ed.initialName
      || ed.description !== ed.initialDescription
      || ed.markdown !== ed.initialMarkdown
    );
  }

  return {
    load,
    render,
    reset,
    isBusy,
    hasUnsavedChanges,
    discardUnsavedChanges: reset,
  };
}
