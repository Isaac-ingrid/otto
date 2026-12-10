// ADR-0025 Owner Workflow Slice 1: explicit target repository confirmation controls shared by
// Workspace `depready:` cards and Resident Role `dep-ready:` suggestions.
// Strictly built with dom.js h() text nodes — zero HTML sinks, zero inline styles.
import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';

export const DEP_READY_I18N_KEYS = [
  'depReadyPinnedTarget',
  'depReadySelectRepoLabel',
  'depReadySelectPlaceholder',
  'depReadyStartInRepo',
  'depReadySelectAndStart',
  'depReadyNoCandidatesHint',
  'depReadyPinnedUnavailable',
  'depReadyRepoUnavailableShort',
  'depReadyReason_machine_offline',
  'depReadyReason_repo_removed',
  'depReadyReason_out_of_role_scope',
  'depReadyReason_ambiguous_machine',
  'depReadyReason_not_dispatchable',
  'depReadyReconnectBtn',
  'depReadyChangeTargetBtn',
  'depReadyErr_blocked_by_dependencies',
  'depReadyErr_pinned_repo_changed',
  'depReadyErr_machine_offline',
  'depReadyErr_repo_removed',
  'depReadyErr_out_of_role_scope',
  'depReadyErr_repo_target_invalid',
  'depReadyErr_suggestion_stale',
];

export function depReadyErrorI18nKey(code) {
  if (code === 'already_handled') return 'cardAlreadyHandled';
  if (code === 'suggestion_stale' || code === 'suggestion_not_open' || code === 'ready_signal_stale') {
    return 'depReadyErr_suggestion_stale';
  }
  if (code === 'blocked_by_dependencies') return 'depReadyErr_blocked_by_dependencies';
  if (code === 'pinned_repo_changed') return 'depReadyErr_pinned_repo_changed';
  if (code === 'machine_offline') return 'depReadyErr_machine_offline';
  if (code === 'repo_removed') return 'depReadyErr_repo_removed';
  if (code === 'out_of_role_scope' || code === 'scope_violation') return 'depReadyErr_out_of_role_scope';
  if (code === 'repo_selection_required' || code === 'repo_target_invalid') return 'depReadyErr_repo_target_invalid';
  return null;
}

export function resolveEffectiveDepReadySelection(depReady, selectedRepoId) {
  if (!depReady || depReady.mode !== 'needs_selection') return '';
  if (selectedRepoId !== undefined) return String(selectedRepoId ?? '');
  return depReady.preselectedRepoId ? String(depReady.preselectedRepoId) : '';
}

export function resolveCardDepReadySlot({ card, cardId, open, depReady, busy, selections, onChange }) {
  if (!open || !depReady) {
    return { infoNode: null, leadingActions: [], buttons: card.buttons };
  }
  const ui = renderDepReadyTargetControls({
    key: cardId,
    depReady,
    selectedRepoId: selections.get(cardId),
    busy,
    cardId,
    onSelectRepo: (val) => {
      selections.set(cardId, val);
      onChange?.();
    },
  });
  return {
    infoNode: ui.infoNode,
    leadingActions: ui.actionNodes,
    buttons: card.buttons.filter((button) => button.action !== 'depready:start'),
  };
}

export function renderDepReadyTargetControls({
  key,
  depReady,
  selectedRepoId,
  busy = false,
  cardId = null,
  onSelectRepo = null,
  onConfirm = null,
  onOpenThread = null,
  onOpenMachines = null,
  onEditThread = null,
}) {
  if (!depReady) return { infoNode: null, actionNodes: [] };
  const targetToken = depReady.targetToken ?? '';

  if (depReady.mode === 'pinned_ready' && depReady.pinnedRepo) {
    const repo = depReady.pinnedRepo;
    const infoNode = h('div', { class: 'dep-ready-target-box' },
      h('span', { class: 'cp-badge accent' }, icon('folder'), ' ', t('depReadyPinnedTarget', { repo: repo.displayLabel })));
    const confirmBtn = cardId
      ? h('button', {
        type: 'button',
        class: 'button primary',
        dataset: {
          card: cardId,
          action: 'depready:start',
          repoId: repo.repoId,
          targetMode: 'pinned',
          targetToken,
          focus: `card:${cardId}:depready:start`,
        },
        'aria-busy': busy ? 'true' : null,
        disabled: busy ? true : null,
      }, t('depReadyStartInRepo', { repo: repo.displayLabel }))
      : h('button', {
        type: 'button',
        class: 'button primary',
        dataset: {
          repoId: repo.repoId,
          targetMode: 'pinned',
          targetToken,
          focus: `depready-confirm:${key}`,
        },
        disabled: busy ? true : null,
        onclick: () => onConfirm?.({ repoId: repo.repoId, targetMode: 'pinned', targetToken }),
      }, t('depReadyStartInRepo', { repo: repo.displayLabel }));
    return { infoNode, actionNodes: [confirmBtn] };
  }

  if (depReady.mode === 'pinned_unavailable') {
    const repoLabel = depReady.pinnedRepo?.displayLabel ?? depReady.pinnedRepo?.repoId ?? '';
    const reasonCode = depReady.unavailableReason ?? 'not_dispatchable';
    const reasonLabel = tOr(`depReadyReason_${reasonCode}`, depReady.unavailableDetail || reasonCode);
    const infoNode = h('div', { class: 'dep-ready-target-box is-unavailable', role: 'status' },
      h('p', { class: 'muted-copy' }, t('depReadyPinnedUnavailable', { repo: repoLabel, reason: reasonLabel })));
    const actionNodes = [];
    if (reasonCode === 'machine_offline' || reasonCode === 'repo_removed') {
      actionNodes.push(cardId
        ? h('button', {
          type: 'button',
          class: 'button',
          dataset: { action: 'machines', focus: `depready-machines:${key}` },
          disabled: busy ? true : null,
        }, t('depReadyReconnectBtn'))
        : h('button', {
          type: 'button',
          class: 'button',
          dataset: { focus: `depready-machines:${key}` },
          disabled: busy ? true : null,
          onclick: () => onOpenMachines?.(),
        }, t('depReadyReconnectBtn')));
    }
    actionNodes.push(cardId
      ? h('button', {
        type: 'button',
        class: 'button quiet',
        dataset: { action: 'edit-thread', thread: depReady.threadId, focus: `depready-edit:${key}` },
        disabled: busy ? true : null,
      }, t('depReadyChangeTargetBtn'))
      : h('button', {
        type: 'button',
        class: 'button quiet',
        dataset: { focus: `depready-edit:${key}` },
        disabled: busy ? true : null,
        onclick: () => onEditThread?.(depReady.threadId),
      }, t('depReadyChangeTargetBtn')));
    if (!cardId && onOpenThread) {
      actionNodes.push(h('button', {
        type: 'button',
        class: 'button quiet',
        dataset: { focus: `depready-open:${key}` },
        disabled: busy ? true : null,
        onclick: () => onOpenThread(depReady.threadId),
      }, t('actionOpenThread')));
    }
    return { infoNode, actionNodes };
  }

  const candidates = Array.isArray(depReady.candidates) ? depReady.candidates : [];
  if (candidates.length === 0) {
    const infoNode = h('div', { class: 'dep-ready-target-box' },
      h('p', { class: 'muted-copy' }, t('depReadyNoCandidatesHint')));
    const actionNodes = !cardId && onOpenThread
      ? [h('button', {
        type: 'button',
        class: 'button',
        dataset: { focus: `depready-open:${key}` },
        disabled: busy ? true : null,
        onclick: () => onOpenThread(depReady.threadId),
      }, t('actionOpenThread'))]
      : [];
    return { infoNode, actionNodes };
  }

  const effectiveRepoId = resolveEffectiveDepReadySelection(depReady, selectedRepoId);
  const chosen = candidates.find((c) => c.repoId === effectiveRepoId && c.dispatchable) ?? null;
  const selectId = `depready-select-${String(key).replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const showPlaceholder = candidates.length > 1 || !depReady.preselectedRepoId;

  const infoNode = h('div', { class: 'dep-ready-target-box' },
    h('label', { class: 'subtopic-field', for: selectId },
      h('span', null, t('depReadySelectRepoLabel')),
      h('select', {
        id: selectId,
        class: 'cp-select',
        disabled: busy ? true : null,
        dataset: { depReadyKey: String(key), focus: `depready-repo:${key}` },
        onchange: (e) => onSelectRepo?.(e.target.value),
      },
      showPlaceholder
        ? h('option', { value: '', selected: !effectiveRepoId ? true : null }, t('depReadySelectPlaceholder'))
        : null,
      candidates.map((cand) => h('option', {
        value: cand.repoId,
        disabled: !cand.dispatchable ? true : null,
        selected: effectiveRepoId === cand.repoId ? true : null,
      }, cand.dispatchable
        ? cand.displayLabel
        : `${cand.displayLabel} (${tOr(`depReadyReason_${cand.unavailableReason ?? ''}`, t('depReadyRepoUnavailableShort'))})`)))));

  const btnLabel = chosen
    ? t('depReadyStartInRepo', { repo: chosen.displayLabel })
    : t('depReadySelectAndStart');
  const confirmBtn = cardId
    ? h('button', {
      type: 'button',
      class: 'button primary',
      dataset: {
        card: cardId,
        action: 'depready:start',
        repoId: chosen?.repoId ?? '',
        targetMode: 'selected',
        targetToken,
        focus: `card:${cardId}:depready:start`,
      },
      'aria-busy': busy ? 'true' : null,
      disabled: busy || !chosen ? true : null,
    }, btnLabel)
    : h('button', {
      type: 'button',
      class: 'button primary',
      dataset: {
        repoId: chosen?.repoId ?? '',
        targetMode: 'selected',
        targetToken,
        focus: `depready-confirm:${key}`,
      },
      disabled: busy || !chosen ? true : null,
      onclick: () => {
        if (chosen) onConfirm?.({ repoId: chosen.repoId, targetMode: 'selected', targetToken });
      },
    }, btnLabel);
  const extraActions = !cardId && onOpenThread
    ? [h('button', {
      type: 'button',
      class: 'button quiet',
      dataset: { focus: `depready-open:${key}` },
      disabled: busy ? true : null,
      onclick: () => onOpenThread(depReady.threadId),
    }, t('actionOpenThread'))]
    : [];
  return { infoNode, actionNodes: [confirmBtn, ...extraActions] };
}
