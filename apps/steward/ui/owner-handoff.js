// ADR-0043 A. No clipboard reads or persistent draft storage. Text following the
// command may have come from a script, so it starts in a reference field.
import { h } from './dom.js';
import { t } from './i18n.js';

const command = /^\s*\/to-otto(?:\s+|$)/i;
export const isOwnerHandoff = text => command.test(text);

export function openOwnerHandoff({ text, requestId, threads, selected, repos, request, opened }) {
  const dialog = h('dialog', { id: 'owner-handoff', 'aria-labelledby': 'handoff-heading' });
  const button = (label, onclick, id, primary = false) =>
    h('button', { type: 'button', id, class: primary ? 'button primary' : 'button', onclick }, label);
  const field = (label, input) => h('label', { class: 'subtopic-field' }, label, input);
  const heading = title => h('h2', { id: 'handoff-heading', tabindex: -1 }, title);
  const cancel = () => button(t('cpCancelEdit'), () => dialog.close(), 'handoff-cancel');
  const error = h('p', { role: 'alert', class: 'dialog-error' });
  const instruction = h('textarea', { id: 'handoff-instruction', rows: 3, required: true, maxlength: 2000 });
  const thread = h('select', { id: 'handoff-thread' },
    h('option', { value: '' }, t('toOttoNew')),
    threads.filter(th => !th.archived && !th.archiving).map(th =>
      h('option', { value: th.id, selected: th.id === selected }, th.title, ' · ', th.id)));
  const repository = h('select', { id: 'handoff-repository' },
    h('option', { value: '' }, t('subtopicRepoNone')),
    repos.map(r => h('option', { value: r.repoId }, r.name, ' · ', r.machine)));
  function syncRepo() {
    const pinned = threads.find(th => th.id === thread.value)?.pinnedRepoId;
    repository.value = pinned || '';
    repository.disabled = Boolean(pinned);
  }
  thread.addEventListener('change', syncRepo);
  syncRepo();

  const types = {
    external_summary: t('toOttoSummary'), log_excerpt: t('toOttoLog'), file_ref: t('toOttoFile'),
    git_ref: t('toOttoGit'), note: t('toOttoNote'),
  };
  const list = h('div', { class: 'handoff-list' });
  const materials = new Map();
  const add = button(t('toOttoAdd'), () => addMaterial(), 'handoff-add');
  function addMaterial(initial = '') {
    const kind = h('select', { name: 'kind' }, Object.entries(types).map(([value, label]) =>
      h('option', { value, selected: Boolean(initial) && value === 'note' }, label)));
    const source = h('input', { name: 'sourceLabel', required: true, maxlength: 120, value: initial ? '/to-otto' : '' });
    const content = h('textarea', { name: 'content', rows: 3 }, initial);
    const ref = h('input', { name: 'artifactRef', maxlength: 512 });
    const row = h('fieldset', { class: 'handoff-material' },
      field(t('toOttoType'), kind), field(t('toOttoSource'), source),
      field(t('toOttoContent'), content), field(t('toOttoRef'), ref),
      button(t('toOttoRemove'), () => { row.remove(); materials.delete(row); add.disabled = false; }));
    materials.set(row, () => ({
      kind: kind.value, sourceLabel: source.value,
      ...(content.value ? { content: content.value } : {}),
      ...(ref.value ? { artifactRef: ref.value } : {}),
    }));
    list.append(row);
    add.disabled = materials.size >= 12;
    if (!initial) source.focus();
  }
  const tail = text.replace(command, '');
  if (tail) addMaterial(tail);

  const editor = h('div', { class: 'dialog-shell handoff-form' },
    heading(t('toOttoTitle')), field(t('toOttoInstruction'), instruction),
    field(t('toOttoThread'), thread), field(t('toOttoRepo'), repository),
    h('strong', null, t('toOttoMaterials')), h('p', null, t('toOttoBoundary')), list, add,
    h('div', { class: 'dialog-actions' }, cancel(), button(t('toOttoPreview'), preview, 'handoff-preview', true)));
  let confirming = false;
  async function submit(payload, view) {
    error.textContent = '';
    view.inert = true;
    try {
      const { status, data } = await request('/app/api/handoff', payload);
      if (status === 200 || status === 202) return data;
      error.textContent = data?.error === 'reauth_required' ? t('toOttoLogin')
        : status === 409 || status === 404 || status === 403 ? t('toOttoChanged')
        : status === 400 || status === 413 ? t('toOttoInvalid') : t('toOttoFailed');
    } catch {
      error.textContent = t('toOttoFailed');
    } finally {
      view.inert = false;
    }
  }
  function edit() {
    error.textContent = '';
    dialog.replaceChildren(editor, error);
    instruction.focus();
  }
  async function preview() {
    const draft = await submit({
      requestId, ownerInstruction: instruction.value,
      ...(thread.value ? { targetThreadId: thread.value } : {}),
      ...(repository.value ? { repositoryHint: repository.value } : {}),
      suppliedMaterials: [...materials.values()].map(read => read()),
    }, editor);
    if (!dialog.open || !draft?.previewToken) return;
    const { envelope, target, previewToken } = draft;
    const view = h('div', { class: 'dialog-shell handoff-form' },
      heading(t('toOttoPreview')), h('strong', null, t('toOttoThread')),
      h('p', null, target.title, ' · ', target.threadId ?? t('toOttoNew')),
      h('strong', null, t('toOttoRepo')),
      h('p', null, target.repoId ? [target.repoName, ' · ', target.repoId] : t('subtopicRepoNone')),
      h('strong', null, t('toOttoInstruction')), h('pre', null, envelope.ownerInstruction),
      h('strong', null, t('toOttoMaterials'), ' (', envelope.suppliedMaterials.length, ')'),
      h('p', null, t('toOttoBoundary')),
      envelope.suppliedMaterials.map(m => h('section', { class: 'handoff-material' },
        h('strong', null, types[m.kind], ' · ', h('bdi', null, m.sourceLabel)),
        m.content && h('pre', null, m.content),
        m.artifactRef && h('p', null, t('toOttoRef'), ' · ', h('bdi', null, m.artifactRef)))),
      h('div', { class: 'dialog-actions' }, cancel(), button(t('editSubtopicBtn'), edit, 'handoff-edit'),
        button(t('toOttoConfirm'), async () => {
          if (confirming) return;
          confirming = true;
          const result = await submit({ ...envelope, previewToken }, view);
          confirming = false;
          if (result?.accepted) { dialog.close(); await opened(result.threadId); }
        }, 'handoff-confirm', true)));
    dialog.replaceChildren(view, error);
    view.querySelector('h2').focus();
    dialog.scrollTop = 0;
  }
  dialog.addEventListener('cancel', event => { if (confirming) event.preventDefault(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  edit();
  dialog.showModal();
  instruction.focus();
}
