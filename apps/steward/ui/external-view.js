import { confirmModal, settingsGroup } from './ui-helpers.js';
import { h } from './dom.js';
import { applyStatic, t } from './i18n.js';

const path = '/app/api/settings/external';
const button = (label, onclick, danger = false) =>
  h('button', { type: 'button', class: danger ? 'button danger' : 'button quiet', onclick }, label);
const field = (label, name, props = {}) => h('label', { class: 'model-form' }, label,
  h('input', { name, required: true, autocomplete: 'off', ...props }));
const select = (label, name, items) => h('label', { class: 'model-form' }, label,
  h('select', { name, required: true }, items.map(([value, text]) => h('option', { value }, text))));
const hint = text => h('p', { class: 'dialog-hint' }, text);

function incoming(message) {
  const { external, draft } = JSON.parse(message.text);
  return h('div', null, hint(copy('extTrust')), h('strong', null, t('extMaterial')), hint(external),
    draft ? [h('strong', null, t('extDraft')), hint(draft)] : null);
}
function diagnostic(d) {
  const kind = d.replyKind === 'ack' ? t('extAck') : d.replyKind === 'needs_owner' ? t('extOwner') : t('extSummary');
  const status = d.status === 'uncertain' ? t('extUncertain') : d.status === 'failed' ? t('extDeliveryFailed') : t('extCancelled');
  return hint([kind, status, d.lastError].filter(Boolean).join(' · '));
}

// Keep draft inputs and the single-use credential in their original nodes.
// Relabel static controls even when this tab was detached during a locale change.
const copy = key => h('span', { 'data-i18n': key }, t(key));

export function externalPanel(request, owner, syncDismiss) {
  if (owner.external) {
    applyStatic(owner.external);
    return owner.external;
  }
  const pane = h('div', { class: 'external-panel' });
  const notice = h('div', { role: 'status' });
  let busy = false;
  async function refresh(payload) {
    if (busy) return;
    busy = true;
    const buttons=[...panel.querySelectorAll('button:enabled')];
    for (const b of buttons) b.disabled=true;
    panel.setAttribute('aria-busy','true');
    syncDismiss();
    notice.replaceChildren();
    try {
      if (payload) {
        const res = await request(path, payload);
        if (res.status !== 200) {
          notice.append(res.status === 403 ? copy('extReauth') : copy('extFailed'));
          return;
        }
        if (res.data.credential) {
          notice.append(h('div', { class: 'api-token-reveal' }, hint(copy('extOnce')),
            h('code', null, res.data.credential), button(copy('extHide'), () => { notice.replaceChildren(); syncDismiss(); })));
        }
      }
      const res = await request(path);
      if (res.status !== 200) throw new Error();
      render(res.data);
    } catch {
      notice.append(copy('extFailed'));
    } finally {
      busy=false;
      panel.removeAttribute('aria-busy');
      syncDismiss();
      for (const b of buttons) b.disabled=false;
    }
  }
  function form(action, label, parts, extra = {}) {
    return h('form', { class: 'model-form', autocomplete: 'off', dataset: { external: action },
      onsubmit(event) {
        event.preventDefault();
        event.stopPropagation();
        const data = Object.fromEntries(new FormData(event.currentTarget));
        if (action.endsWith('_bot')) {
          data.threadId = data.threadId.trim() || null;
          data.dailyLimit = Number(data.dailyLimit);
          data.allowResults = data.allowResults === 'on';
        }
        void refresh({ ...data, action, ...extra });
      } }, parts, h('button', { type: 'submit', class: 'button primary' }, label));
  }
  function policy(bot) {
    const scope = bot ? JSON.parse(bot.scopeJson) : {};
    return [
      field(copy('extThread'), 'threadId', { required: false, value: scope.threadId ?? '' }),
      field(copy('extLimit'), 'dailyLimit', { type: 'number', min: 1, max: 1000,
        value: bot ? JSON.parse(bot.quotaPolicyJson).dailyLimit : 20 }),
      h('label', { class: 'api-token-scope-option' },
        h('input', { type: 'checkbox', name: 'allowResults', checked: scope.allowResults }), copy('extResults')),
    ];
  }
  function remove(label, payload) {
    return button(label, async () => { if (await confirmModal(t('extConfirm'), { danger: true })) await refresh(payload); }, true);
  }
  function render(data) {
    pane.replaceChildren(
      h('h4', null, copy('extBots')),
      settingsGroup('bot-create', copy('extCreate'), '', [
        hint(copy('extScope')), form('create_bot', copy('extCreate'), [field(copy('extLabel'), 'label', { maxlength: 80 }), ...policy()]),
      ]),
      ...data.bots.map(bot => h('details', null,
        h('summary', null, bot.label, ' · v', bot.revision, bot.revokedAt ? ' · ' + t('extRevoked') : ''),
        bot.revokedAt ? null : [form('update_bot', copy('extSave'), policy(bot), { botId: bot.botId }),
          remove(copy('extRevoke'), { action: 'revoke_bot', botId: bot.botId })])),
      h('h4', null, copy('extInbox')), hint(copy('extTrust')),
      ...data.requests.map(r => h('details', null, h('summary', null, r.label, ' · ', r.requestId),
        hint(JSON.parse(r.requestJson).text || t('extQuery') + ' · ' + JSON.parse(r.requestJson).threadId), r.resultReceivedAt ? hint(t('extDigest') + r.resultDigest) :
          button(copy('extDismiss'), () => refresh({ action: 'dismiss', botId: r.botId, requestId: r.requestId })))),
      settingsGroup('slack-install', copy('extSlack'), '', [hint(copy('extSlackHint')),
      data.repos.length && data.roles.length ? form('install_slack', copy('extInstall'), [
        field(copy('extTeam'), 'teamId'), field(copy('extApp'), 'appId'), field(copy('extUser'), 'botUserId'),
        field(copy('extChannel'), 'channelId'), select(copy('extRole'), 'roleId', data.roles.map(r => [r.id, r.name])),
        select(copy('extRepo'), 'repoId', data.repos.map(id => [id, id])),
        field(copy('extToken'), 'token', { type: 'password' }), field(copy('extSigning'), 'signingSecret', { type: 'password' }),
      ]) : hint(copy('extPrereq'))]),
      ...data.installations.map(i => h('div', null, h('strong', null, i.teamId, ' · ', i.channelId, ' · ', i.repoId),
        i.revokedAt ? hint(t('extRevoked')) : [hint(copy('extUrl')), h('code', null, location.origin + '/owner/in/slack/' + i.installationId),
          remove(copy('extRevoke'), { action: 'revoke_slack', installationId: i.installationId })])),
      ...data.bindings.map(b => h('details', null,
        h('summary', null, b.channelId, ' · ', b.rootTs, b.disabledAt ? ' · ' + t('extDisabled') : ''),
        h('a', { href: '/app/threads/' + encodeURIComponent(b.threadId) }, copy('extOpen')),
        b.disabledAt ? null : remove(copy('extDisable'), { action: 'disable_binding', bindingId: b.bindingId }),
        data.inbox.filter(m => m.threadId === b.threadId).map(incoming),
        data.deliveries.filter(d => d.bindingId === b.bindingId).map(diagnostic))));
  }
  const panel = settingsGroup('external', copy('extTitle'), '', [
    button(copy('extRefresh'), () => refresh()), notice, pane,
  ]);
  owner.external = panel;
  return panel;
}
