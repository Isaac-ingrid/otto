import { h, icon } from './dom.js';
import { t, tOr } from './i18n.js';
import { formatCompactTokens } from './telemetry.js';

function renderPlaybook(snapshot, busy, onPlaybook, collapsedProposals, onOpenRole) {
  const { roleId, playbook = [], playbookRevision: version = 0 } = snapshot;
  const active = playbook.filter(e => e.status === 'active');
  const categories = { workflow: 'pbWorkflow', principle: 'pbPrinciple', deliverable: 'pbDeliverable' };
  const scope = entry => [t(categories[entry.category]), entry.appliesWhen].filter(Boolean).join(' · ');
  const action = (entry, name, label, className, title) => h('button', {
    type: 'button', class: className, title, disabled: busy,
    onclick: () => onPlaybook({ action: name, roleId, entryId: entry.entryId,
      base: name === 'undo' ? version : entry.revision }),
  }, label);
  return h('section', { class: 'cp-playbook' },
    h('h4', null, t('pbTitle'), ' · v', version),
    active.length ? h('div', { class: 'cp-rules' }, active.map(entry =>
      h('article', null,
        h('div', { class: 'cp-card-head' }, h('strong', null, scope(entry)),
          action(entry, 'undo', t('pbUndo') + ' v' + entry.revision, 'cp-ghost')),
        h('p', { class: 'cp-note-text' }, entry.body)))) : null,
    playbook.filter(e => e.status === 'proposed').map(entry => {
      const before = active.find(e => e.category === entry.category && e.appliesWhen === entry.appliesWhen);
      const stale = entry.revision !== version;
      return h('details', {
        class: 'cp-proposal', open: !collapsedProposals.has(entry.entryId),
        ontoggle: e => {
          if (e.currentTarget.open) collapsedProposals.delete(entry.entryId);
          else collapsedProposals.add(entry.entryId);
        },
      },
        h('summary', null, t('cpDiff'), ' · ', scope(entry), ' · v', entry.revision, ' → v', entry.revision + 1),
        stale ? h('p', { class: 'dialog-error' }, t('pbConflict')) : null,
        before ? h('del', null, '− ', before.body) : null,
        h('ins', null, '+ ', entry.body),
        h('div', { class: 'cp-card-actions' },
          stale ? h('button', { type: 'button', class: 'cp-mini-btn', disabled: busy,
            onclick: () => onOpenRole?.(roleId) }, t('cpRolesOpenViewBtn')) : [
            action(entry, 'adopt', t('cpAccept'), 'cp-primary-btn'),
            action(entry, 'once', t('cpOnce'), 'cp-mini-btn', t('cpOnceHint')),
          ],
          h('button', {
            type: 'button', class: 'cp-ghost', title: t('cpDismissHint'),
            onclick: e => {
              const panel = e.currentTarget.closest('details');
              panel.open = false;
              panel.querySelector('summary').focus();
            },
          }, t('cpCollapseProposal'))));
    }));
}

function boundSkills(bindings = []) {
  return h('section', { class: 'cp-bound' }, h('h4', null, t('cpRoleSkillsTitle')),
    bindings.length ? h('table', null,
      h('thead', null, h('tr', null, [t('cpBindingName'), t('cpBindingMode'), 'SHA-256'].map(
        label => h('th', { scope: 'col' }, label)))),
      h('tbody', null, bindings.map(b => h('tr', null,
        h('th', { scope: 'row' }, b.slug),
        h('td', null, t(`cpRoleSkillMode_${b.attachMode}`)),
        h('td', null, h('code', { title: b.sha256 }, String(b.sha256 ?? '').slice(0, 12)))))))
      : h('span', { class: 'cp-meta' }, t('cpNoBindings')));
}

export function renderRoleListCard({ role, snapshot, onPlaybook, collapsedProposals, busy, onOpenRole, onEditRole, onToggleStatus }) {
  return h('article', { class: `cp-card cp-role${role.status === 'archived' ? ' muted' : ''}` },
    h('div', { class: 'cp-card-head' },
      h('div', { class: 'cp-badges' },
        h('h3', null, role.name),
        h('code', null, `@${role.slug}`),
        h('span', { class: `cp-badge status-${role.status}` }, tOr(`roleStatus_${role.status}`, role.status)),
        h('span', { class: 'cp-badge' }, tOr(`rolePreset_${role.allowedToolPreset}`, role.allowedToolPreset)),
        role.pendingSuggestions > 0 ? h('span', { class: 'cp-badge warn' }, String(role.pendingSuggestions)) : null),
      h('span', { class: 'cp-meta' },
        t('cpRolesTokensStewardWorker', {
          steward: role.dailyTokenCap != null
            ? `${formatCompactTokens(role.todayTokens ?? 0)} / ${formatCompactTokens(role.dailyTokenCap)}`
            : formatCompactTokens(role.todayTokens ?? 0),
          worker: formatCompactTokens(role.todayWorkerTokens ?? 0),
        }))),
    h('div', { class: 'cp-card-actions' },
      h('button', { type: 'button', class: 'cp-action-btn', onclick: () => onOpenRole?.(role.roleId) }, t('cpRolesOpenViewBtn')),
      role.status !== 'archived'
        ? h('button', { type: 'button', class: 'cp-action-btn', disabled: busy ? true : null, onclick: () => onEditRole(role) }, t('roleEditBtn'))
        : null,
      role.status !== 'archived'
        ? h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          onclick: () => onToggleStatus(role, role.status === 'paused' ? 'active' : 'paused'),
        }, role.status === 'paused' ? t('roleResumeBtn') : t('rolePauseBtn'))
        : h('button', {
          type: 'button',
          class: 'cp-action-btn',
          disabled: busy ? true : null,
          onclick: () => onToggleStatus(role, 'active'),
        }, t('roleRestoreBtn'))),
    h('section', { class: 'cp-charter' },
      h('div', { class: 'cp-card-head' }, h('h4', null, t('cpCharter')),
        h('span', null, icon('lock'), t('cpCharterLock'))),
      h('p', { class: 'cp-note-text' }, role.soulText)),
    role.status !== 'archived' && snapshot ? renderPlaybook(snapshot, busy, onPlaybook, collapsedProposals, onOpenRole) : null,
    boundSkills(role.skillBindings));
}
