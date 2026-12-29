import { confirmModal } from './ui-helpers.js';
import { h, svg } from './dom.js';
import { getLocale, t } from './i18n.js';

const button = (label, onclick, kind = 'quiet', disabled = false) =>
  h('button', { type: 'button', class: 'button ' + kind, onclick, disabled }, label);

function locationPreview(share, item) {
  if (!item.markJson) return h('small', null, t('feedbackNoMark'));
  let mark;
  try { mark = JSON.parse(item.markJson); } catch { return h('small', null, t('feedbackNoMark')); }
  const { relKey, shape } = mark;
  const labels = { pin: t('reviewPin'), rect: t('reviewRect'), arrow: t('reviewArrow') };
  const [x, y, w, height] = shape.region.map(n => n * 1000);
  const [a, b, c, d] = [shape.fromRight ? x + w : x, shape.fromBottom ? y + height : y,
    shape.fromRight ? x : x + w, shape.fromBottom ? y : y + height];
  const description = [labels[shape.kind], relKey, 'X ' + (x / 10).toFixed(1) + '%', 'Y ' + (y / 10).toFixed(1) + '%',
    shape.kind === 'pin' ? '' : (w / 10).toFixed(1) + '% × ' + (height / 10).toFixed(1) + '%'].filter(Boolean).join(' · ');
  const caption = h('small', null, description);
  if (!share.active || !share.url) return caption;
  const angle = Math.atan2(d - b, c - a);
  const tip = n => [c - 42 * Math.cos(angle + n), d - 42 * Math.sin(angle + n)].join(',');
  const marker = shape.kind === 'pin' ? svg('circle', { cx: x, cy: y, r: 24, fill: 'currentColor' }) :
    shape.kind === 'rect' ? svg('rect', { x, y, width: w, height, fill: 'currentColor', 'fill-opacity': .18 }) :
    svg('polyline', { points: [[a,b], [c,d], tip(.5), [c,d], tip(-.5)].join(' '), fill: 'none' });
  // Only the frozen raster can match a visitor's mark. Never fall back to a private original.
  const preview = h('div', { class: 'feedback-preview', hidden: true },
    h('img', { alt: relKey, referrerpolicy: 'no-referrer', onload: () => { preview.hidden = false; },
      src: new URL(share.url, location.origin).pathname + '/assets/' + encodeURIComponent(relKey) }),
    svg('svg', { viewBox: '0 0 1000 1000', preserveAspectRatio: 'none', 'aria-hidden': 'true',
      stroke: 'currentColor', 'stroke-width': 8 }, marker));
  return [preview, caption];
}

function chips(item) {
  return h('span', { class: 'feedback-chips' },
    [[t('feedbackReview'), item.reviewStatus], [t('feedbackVisibility'), item.visibility], [t('feedbackRepair'), item.repairStatus]]
      .map(([label, value]) => h('span', { dataset: { state: value } }, label, ' · ', t(`feedbackState_${value}`))));
}

export function feedbackInbox(share, request, inboxes) {
  const cached = inboxes.get(share.shareId);
  if (cached && cached.active === share.active && cached.locale === getLocale()) return cached.node;
  const prior = cached?.active === share.active ? cached : null;
  const selected = prior?.selected ?? new Map(), edits = prior?.edits ?? new Map();
  const panel = h('div');
  const status = h('p', { role: 'status' });
  const password = h('input', { type: 'password', placeholder: t('feedbackSecret'), 'aria-label': t('feedbackSecret'),
    maxlength: 128, autocomplete: 'new-password' });
  const ttl = h('select', { 'aria-label': t('feedbackExpiry') },
    ['24h','1h','7d','30d'].map(value => h('option', { value }, value)));
  if (prior) {
    password.value = prior.password.value;
    ttl.value = prior.ttl.value;
  }
  const controls = h('fieldset', { class: 'feedback-controls' },
    h('div', { class: 'dialog-actions' }, share.active ? [ttl, password,
      button(t('feedbackCreate'), () => manage('create', { ttl: ttl.value, ...(password.value ? { password: password.value } : {}) }), '')] : null,
      button(t('feedbackRefresh'), () => manage('list'))), status, panel);

  async function manage(action, fields = {}) {
    if (controls.disabled) return;
    controls.disabled = true;
    try {
      const { status: code, data } = await request('/app/api/artifacts/feedback', { action, shareId: share.shareId, ...fields });
      if (code !== 200) throw new Error();
      if (action === 'create') password.value = '';
      if (fields.visibility === 'published') {
        const draft = edits.get(fields.itemId);
        draft.merge.clear();
        delete draft.summary;
      }
      panel.replaceChildren(...data.links.map(linkView));
      status.textContent = data.links.length ? '' : t('feedbackEmpty');
    } catch { status.textContent = t('feedbackFailed'); }
    finally { controls.disabled = false; }
  }

  function linkView(link) {
    const { linkId, items } = link;
    const workbench = h('div', { class: 'feedback-workbench' });
    function choose(item) {
      selected.set(linkId, item.itemId);
      workbench.replaceChildren(h('div', { class: 'feedback-source' }, locationPreview(share, item),
        h('h3', null, t('feedbackQueue'), ' · ', items.length),
        h('div', { class: 'feedback-queue' }, items.map(row =>
          h('button', { type: 'button', 'aria-pressed': String(row === item), onclick: () => choose(row) },
            h('strong', null, row.nickname || t('feedbackAnonymous')), h('small', null, t('feedbackGuest')),
            h('span', { class: 'feedback-excerpt' }, row.note), chips(row))))), detail(link, item));
    }
    if (items.length) choose(items.find(row => row.itemId === selected.get(linkId)) ?? items[0]);
    return h('section', { class: 'feedback-link' },
      h('small', null, link.url ? (link.protected ? t('feedbackProtected') : '') + new Date(link.expiresAt).toLocaleString() : t('feedbackExpired')),
      link.url ? h('code', { class: 'pairing-command' }, link.url) : null,
      link.url ? button(t('feedbackRevoke'), () => manage('revoke', { linkId }), 'danger') : null,
      items.length ? workbench : h('p', null, t('feedbackNoSubmissions')));
  }

  function detail(link, item) {
    const { itemId } = item;
    const draft = edits.get(itemId) ?? { merge: new Set(), instruction: t('feedbackDefault') };
    edits.set(itemId, draft);
    const edit = fields => manage('edit', { itemId, ...fields });
    const accepted = item.reviewStatus === 'accepted';
    const summary = h('textarea', { maxlength: 1500, placeholder: t('feedbackSummary'), 'aria-label': t('feedbackSummary'),
      oninput: e => { draft.summary = e.target.value; } }, draft.summary ?? item.publicSummary ?? '');
    const others = link.items.filter(row => row !== item);
    const merge = others.length ? h('details', { class: 'feedback-merge' }, h('summary', null, t('feedbackMerge')),
      h('small', null, t('feedbackMergeHelp')),
      others.map(row => h('label', null, h('input', { type: 'checkbox', checked: draft.merge.has(row.itemId),
        onchange: e => e.target.checked ? draft.merge.add(row.itemId) : draft.merge.delete(row.itemId) }),
        row.nickname || t('feedbackAnonymous'), ' · ', row.note))) : null;
    const publish = async () => {
      const publicSummary = summary.value.trim();
      if (!publicSummary && draft.merge.size) { summary.required = true; summary.reportValidity(); return; }
      if (!publicSummary && !await confirmModal(t('feedbackPublishOriginal'), { danger: true })) return;
      edit({ visibility: 'published', publicSummary: publicSummary || null, merge: [...draft.merge] });
    };
    const confirmation = h('div');
    const instruction = h('textarea', { placeholder: t('feedbackInstruction'), 'aria-label': t('feedbackInstruction'), maxlength: 1500,
      disabled: !accepted, oninput: e => { draft.instruction = e.target.value; confirmation.replaceChildren(); } }, draft.instruction);
    const confirm = () => {
      if (!instruction.value.trim()) { instruction.focus(); return; }
      if (draft.confirmed !== instruction.value) {
        draft.confirmed = instruction.value;
        draft.requestId = crypto.randomUUID();
      }
      confirmation.replaceChildren(button(t('reviewSend'), async () => {
        controls.disabled = true;
        let sent = false;
        try {
          const res = await request('/app/api/artifacts/evidence-review', { requestId: draft.requestId, itemId, instruction: draft.confirmed });
          sent = res.status === 200;
        } catch { /* Keep the request ID for a retry. */ }
        finally { controls.disabled = false; }
        if (sent) {
          edits.delete(itemId);
          await manage('list');
        }
        status.textContent = sent ? t('feedbackSent') : t('feedbackUnavailable');
      }, 'primary'));
    };
    const block = (label, ...children) => h('div', { class: 'moderation-step' }, h('h3', null, label), children);
    const step = (key, label, value, ...content) => h('details', {
      class: 'moderation-row', open: !!draft[key],
      ontoggle: e => { draft[key] = e.currentTarget.open; },
    }, h('summary', null, t(label), ' · ', t('feedbackState_' + value)),
    h('div', { class: 'moderation-actions' }, content));
    return h('article', null,
      block(t('feedbackBoundary'), h('small', null, item.nickname || t('feedbackAnonymous'), ' · ', t('feedbackGuest'),
        ' · ', new Date(item.createdAt).toLocaleString()), h('p', null, item.note)),
      h('div', { class: 'moderation-review' },
        h('strong', null, t('feedbackReview'), ' · ', t('feedbackState_' + item.reviewStatus)),
        button(t('feedbackAccept'), () => edit({ reviewStatus: 'accepted' }), '', accepted),
        button(t('feedbackReject'), () => edit({ reviewStatus: 'rejected' }), 'danger', item.reviewStatus === 'rejected')),
      step('publicOpen', 'feedbackVisibility', item.visibility, h('small', null, t('feedbackPublicHelp')), summary, merge,
        h('div', { class: 'dialog-actions' }, button(t('feedbackPublish'), publish, '', !link.url),
          button(t('feedbackWithdraw'), () => edit({ visibility: 'withdrawn' }), 'quiet', item.visibility !== 'published'))),
      step('repairOpen', 'feedbackRepair', item.repairStatus, h('small', null, t('feedbackDraftHelp')),
        h('label', null, t('feedbackInstruction'), instruction),
        h('div', { class: 'dialog-actions' }, button(t('feedbackDraft'), confirm, 'primary', !accepted),
          button(t('feedbackResolve'), () => edit({ repairStatus: 'resolved' }), 'quiet', item.repairStatus === 'resolved')), confirmation));
  }

  const node = h('details', { class: 'feedback-inbox', open: prior?.node.open, ontoggle: e => { if (e.target.open) manage('list'); } },
    h('summary', null, t('feedbackInboxTitle')), controls);
  inboxes.set(share.shareId, { node, selected, edits, password, ttl, active: share.active, locale: getLocale() });
  return node;
}
