import { h, icon } from './dom.js';
import { t } from './i18n.js';
import { isPointOutsideRect, nextRovingItem } from './model.js';

// A second action must never inherit the first action's consent. Keep the
// lock through the native close event, including focus restoration.
let pendingModal;

function showPrompt(message, { title, confirmLabel, danger = false } = {}, notice = false) {
  const dialog = document.getElementById('confirm-dialog');
  const origin = document.activeElement;
  const owner = origin?.closest?.('dialog') ?? document;
  const key = origin?.dataset?.focus;
  const cancel = h('button', { type: 'button', class: 'button', dataset: { response: 'cancel' },
    onclick: () => dialog.close('cancel') }, t('modalCancel'));
  const accept = h('button', { type: 'button', class: danger ? 'button danger' : 'button primary',
    dataset: { response: 'accept' }, onclick: () => dialog.close('accept') },
    confirmLabel ?? t(notice ? 'modalOK' : 'modalConfirm'));
  dialog.replaceChildren(
    h('h2', { id: 'confirm-title' }, title ?? t(notice ? 'modalAlertTitle' : 'modalConfirmTitle')),
    h('p', { id: 'confirm-message' }, message),
    h('div', { class: 'confirm-actions' }, !notice && cancel, accept));
  dialog.returnValue = '';
  const events = new AbortController();
  const { signal } = events;
  const outside = event => event.target === dialog && event.button === 0 &&
    isPointOutsideRect(event, dialog.getBoundingClientRect());
  let startedOutside = false;
  dialog.addEventListener('pointerdown', event => { startedOutside = outside(event); }, { signal });
  dialog.addEventListener('click', event => {
    if (startedOutside && outside(event)) dialog.close('cancel');
    startedOutside = false;
  }, { signal });
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    dialog.close('cancel');
  }, { signal });
  pendingModal = new Promise(resolve => {
    dialog.addEventListener('close', () => {
      events.abort();
      const accepted = dialog.returnValue === 'accept';
      // Live workspace updates may have replaced the trigger while this was open.
      const target = origin?.isConnected ? origin :
        key ? owner.querySelector('[data-focus="' + CSS.escape(key) + '"]') :
        origin?.id ? document.getElementById(origin.id) : null;
      if (target && document.activeElement !== target) target.focus({ preventScroll: true });
      pendingModal = null;
      resolve(accepted);
    }, { signal });
  });
  dialog.showModal();
  (notice ? accept : cancel).focus({ preventScroll: true });
  return pendingModal;
}

export function confirmModal(message, options) {
  return pendingModal ? Promise.resolve(false) : showPrompt(message, options);
}

export async function alertModal(message, options) {
  while (pendingModal) await pendingModal;
  await showPrompt(message, options, true);
}

export function confirmDiscard() {
  return confirmModal(t('unsavedChangesConfirm'), {
    title: t('modalDiscardTitle'), confirmLabel: t('modalDiscard'), danger: true,
  });
}

// Keep the opening values separate from editable state and request payloads.
const initialDrafts = new WeakMap();

function draftSignature(draft) {
  return JSON.stringify(draft, function (key, value) {
    if (['error', 'conflicted', 'skillsDirty'].includes(key)) return undefined;
    if (key === 'priorityDraft' && value === String(this.priority)) return undefined;
    if (key === 'repoIds' || key === 'scopedRepoIds') return [...value].sort();
    if (key === 'skillBindings') return [...value].sort((a, b) => a.skillId.localeCompare(b.skillId));
    return value;
  });
}

export function trackDraft(draft) {
  initialDrafts.set(draft, draftSignature(draft));
  return draft;
}

export function draftChanged(draft) {
  return Boolean(draft && initialDrafts.get(draft) !== draftSignature(draft));
}

let helpId = 0;

// Native popovers participate in the top layer's close stack, ahead of the
// enclosing dialog. Their trigger also works with Space, Enter and touch.
export function helpButton(text, label = t('uiHelp')) {
  const id = 'help-' + ++helpId;
  return h('span', { class: 'ui-help' },
    h('button', { type: 'button', popovertarget: id, 'aria-label': label }, icon('help')),
    h('span', { id, class: 'help-copy', popover: 'auto' }, text));
}

export function inlineStatus(message, error = false) {
  return message ? h('p', { class: error ? 'dialog-error' : 'dialog-hint', role: error ? 'alert' : 'status' }, message) : null;
}

export function settingsGroup(key, title, summary, content, { error = false, open = false } = {}) {
  return h('details', { class: 'settings-group', open: error || open,
    dataset: { disclosure: key }, 'data-reveal': error },
    h('summary', { dataset: { focus: 'summary:' + key } },
      h('span', null, title), h('span', { class: 'group-summary' }, summary), icon('chevron-right')),
    h('div', { class: 'group-content' }, content));
}

// Snapshot the outgoing DOM, even when the selected tab has already changed.
// Keep only presentation state here. Drafts and credentials belong to their own views.
export function rememberPanel(owner, body) {
  if (!owner) return owner;
  const panel = body.querySelector('.settings-scroll');
  const positions = owner.positions ??= new Map();
  positions.set(panel?.id ?? owner.type, (panel ?? body).scrollTop);
  owner.tabsLeft = body.querySelector('.settings-tabs')?.scrollLeft ?? 0;
  const disclosures = owner.disclosures ??= new Map();
  for (const item of body.querySelectorAll('details[data-disclosure]')) {
    disclosures.set(item.dataset.disclosure, item.open);
  }
  return owner;
}

export function restorePanel(owner, body) {
  for (const item of body.querySelectorAll('details[data-disclosure]')) {
    if (!item.hasAttribute('data-reveal') && owner.disclosures?.has(item.dataset.disclosure)) {
      item.open = owner.disclosures.get(item.dataset.disclosure);
    }
  }
  const panel = body.querySelector('.settings-scroll');
  const tabs = body.querySelector('.settings-tabs');
  if (tabs) tabs.scrollLeft = owner.tabsLeft ?? 0;
  (panel ?? body).scrollTop = owner.positions?.get(panel?.id ?? owner.type) ?? 0;
}

export function settingsTabs(tabs, active, content) {
  const ids = tabs.map(tab => tab.id);
  function navigate(event) {
    const id = nextRovingItem(ids, active, event.key);
    if (!id) return;
    event.preventDefault();
    event.currentTarget.querySelector('#settings-tab-' + id).click();
  }
  return [
    h('div', { class: 'settings-tabs', role: 'tablist', 'aria-label': t('accountTitle'), onkeydown: navigate },
      tabs.map(({ id, labelKey, iconName }) => h('button', {
        type: 'button', role: 'tab', id: 'settings-tab-' + id, tabindex: active === id ? 0 : -1,
        class: 'cp-tab' + (active === id ? ' active' : ''),
        'aria-controls': 'settings-panel-' + id, 'aria-selected': String(active === id),
        dataset: { action: 'settings-tab', tab: id, focus: 'settings-tab:' + id },
      }, icon(iconName), t(labelKey)))),
    ids.map(id => h('div', { id: 'settings-panel-' + id, role: 'tabpanel', 'aria-labelledby': 'settings-tab-' + id,
      hidden: id !== active, class: id === active ? 'settings-scroll' : null, tabindex: 0 },
    id === active ? content : null)),
  ];
}
