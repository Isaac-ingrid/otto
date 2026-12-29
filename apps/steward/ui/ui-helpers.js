import { h, icon } from './dom.js';
import { t } from './i18n.js';
import { nextRovingItem } from './model.js';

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
