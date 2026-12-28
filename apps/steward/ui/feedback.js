// Public, credential-free client. Snapshot and visitor fields are always inert text.
import { h } from './dom.js';
import { t, localeTag, setLocale } from './i18n.js';
try {
  if (!localStorage.getItem('pip.locale') && navigator.language.startsWith('zh')) setLocale('zh');
} catch { /* Restricted storage keeps the default locale. */ }
document.documentElement.lang = localeTag();
document.title = 'Otto · ' + t('feedbackTitle');
document.querySelector('main small').textContent = document.title;
const root = document.querySelector('section');
const statusLine = document.querySelector('[role=status]');
const path = location.pathname;
const headers = { accept: 'application/json' };

const button = (label, onclick, props) => h('button', { type: 'button', onclick, ...props }, label);
const tools = { pin: t('reviewPin'), rect: t('reviewRect'), arrow: t('reviewArrow') };

async function read(suffix = '') {
  return fetch(path + suffix, { credentials: 'omit', headers });
}
function paint(canvas, img, marks) {
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const scale = Math.max(0.1, canvas.width / 250);
  ctx.lineWidth = scale;
  for (const { shape, temporary } of marks) {
    const [x, y, w, h] = shape.region.map((n, i) => n * (i % 2 ? canvas.height : canvas.width));
    ctx.fillStyle = ctx.strokeStyle = temporary ? '#168846' : '#c63e42';
    ctx.beginPath();
    if (shape.kind === 'pin') {
      ctx.arc(x, y, scale * 3, 0, 2 * Math.PI);
      ctx.fill();
    } else if (shape.kind === 'rect') ctx.strokeRect(x, y, w, h);
    else {
      const [a, b, u, v] = [
        shape.fromRight ? x + w : x,
        shape.fromBottom ? y + h : y,
        shape.fromRight ? x : x + w,
        shape.fromBottom ? y : y + h,
      ];
      const angle = Math.atan2(v - b, u - a);
      ctx.moveTo(a, b);
      ctx.lineTo(u, v);
      for (const d of [-0.5, 0.5]) {
        ctx.moveTo(u, v);
        ctx.lineTo(u - 6 * scale * Math.cos(angle + d), v - 6 * scale * Math.sin(angle + d));
      }
      ctx.stroke();
    }
  }
}

function coordinates({ relKey, shape }) {
  const [x, y, w, height] = shape.region.map(n => (n * 100).toFixed(1) + '%');
  return [tools[shape.kind], relKey, 'X ' + x, 'Y ' + y, w === '0.0%' && height === '0.0%' ? '' : w + ' × ' + height]
    .filter(Boolean).join(' · ');
}

async function show() {
  const response = await read();
  if (response.status === 401) {
    const password = h('input', { type: 'password', placeholder: t('feedbackPassword'), maxlength: 128 });
    root.replaceChildren(h('form', { class: 'unlock', onsubmit: event => {
      event.preventDefault();
      headers['x-feedback-password'] = encodeURIComponent(password.value);
      load();
    } }, h('label', null, t('feedbackPassword'), password), h('button', { class: 'submit' }, t('feedbackOpen'))));
    statusLine.textContent = headers['x-feedback-password'] ? t('feedbackInvalid') : '';
    return;
  }
  if (response.status === 404) {
    root.replaceChildren(h('h1', null, t('feedbackGone')));
    statusLine.textContent = '';
    return;
  }
  if (!response.ok) throw new Error();
  const { title, content, assets, items } = await response.json();
  const note = h('textarea', { maxlength: 1500, 'aria-label': t('feedbackBody'), placeholder: t('feedbackBody') });
  const nickname = h('input', { maxlength: 60, placeholder: t('feedbackNickname'), autocomplete: 'off' });
  const attached = h('div', { class: 'attachment' }, t('feedbackNoMark'));
  const stage = h('div', { class: 'stage' });
  const caption = h('span');
  const hint = h('small');
  let index = 0, generation = 0, kind = 'pin', mark, retry, redraw;
  const clear = button(t('feedbackClear'), () => select(), { disabled: true });
  function select(next) {
    mark = next;
    attached.textContent = mark ? t('feedbackAttachment') + ' · ' + coordinates(mark) : t('feedbackNoMark');
    attached.classList.toggle('active', !!mark);
    clear.disabled = !mark;
    redraw?.();
  }
  const modes = Object.entries(tools).map(([value, label]) => button(label, () => {
    kind = value;
    for (const mode of modes) mode.setAttribute('aria-pressed', String(mode.value === kind));
  }, { value, 'aria-pressed': String(kind === value) }));
  const previous = button('‹', () => display(index - 1), { 'aria-label': t('feedbackPrevious') });
  const next = button('›', () => display(index + 1), { 'aria-label': t('feedbackNext') });

  async function display(i) {
    index = i;
    const ticket = ++generation;
    const { relKey, sha256, caption: name } = assets[i];
    previous.disabled = i === 0;
    next.disabled = i === assets.length - 1;
    caption.textContent = (i + 1) + ' / ' + assets.length + ' · ' + (name || relKey);
    hint.textContent = '';
    stage.replaceChildren();
    redraw = null;
    const img = new Image();
    try {
      const result = await read('/assets/' + encodeURIComponent(relKey));
      if (!result.ok) throw new Error();
      img.src = URL.createObjectURL(await result.blob());
      await img.decode();
    } catch {
      if (ticket === generation) stage.replaceChildren(t('feedbackReadFailed'));
      return;
    } finally {
      if (img.src) URL.revokeObjectURL(img.src);
    }
    if (ticket !== generation) return;
    const marks = items.map(item => item.mark).filter(m => m?.relKey === relKey);
    const canvas = h('canvas', { 'aria-label': name || relKey });
    redraw = (selection = mark) => {
      const local = selection?.relKey === relKey ? selection : null;
      paint(canvas, img, local ? [...marks, { ...local, temporary: true }] : marks);
      hint.textContent = local ? coordinates(local) : relKey;
    };
    redraw();
    let start;
    const point = e => {
      const r = canvas.getBoundingClientRect();
      const clamp = v => Math.min(1, Math.max(0, v));
      return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
    };
    const selection = e => {
      const [x, y] = start;
      const [u, v] = kind === 'pin' ? start : point(e);
      return { relKey, assetSha256: sha256, shape: { kind, fromRight: u < x, fromBottom: v < y,
        region: [Math.min(x, u), Math.min(y, v), Math.abs(u - x), Math.abs(v - y)] } };
    };
    canvas.onpointerdown = e => {
      if (!e.isPrimary || e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      start = point(e);
    };
    canvas.onpointermove = e => { if (start && e.isPrimary) redraw(selection(e)); };
    canvas.onpointercancel = () => { start = null; redraw(); };
    canvas.onpointerup = e => {
      if (!start || !e.isPrimary) return;
      const value = selection(e);
      start = null;
      const [, , w, height] = value.shape.region;
      if (kind === 'rect' ? !w || !height : kind === 'arrow' && !w && !height) return redraw();
      select(value);
    };
    stage.append(canvas);
  }

  const send = button(t('feedbackSubmit'), async () => {
    if (!note.value.trim()) {
      statusLine.textContent = t('feedbackRequired');
      return;
    }
    send.disabled = true;
    try {
      const payload = { note: note.value, nickname: nickname.value, mark };
      const signature = JSON.stringify(payload);
      if (retry?.signature !== signature) retry = { signature, requestId: crypto.randomUUID() };
      const result = await fetch(path + '/feedback', {
        credentials: 'omit',
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, requestId: retry.requestId }),
      });
      if (result.status === 404) { statusLine.textContent = t('feedbackGone'); return; }
      if (!result.ok) throw new Error();
      retry = undefined;
      if (signature === JSON.stringify({ note: note.value, nickname: nickname.value, mark })) {
        note.value = '';
        select();
      }
      statusLine.textContent = t('feedbackReceived');
    } catch {
      statusLine.textContent = t('feedbackRetry');
    } finally {
      send.disabled = false;
    }
  });

  send.className = 'submit';
  statusLine.textContent = '';
  root.replaceChildren(h('h1', null, title), h('p', null, t('feedbackNotice')),
    h('div', { class: 'portal' },
      h('div', { class: 'snapshot' },
        h('details', { open: !assets.length }, h('summary', null, t('feedbackText')), h('pre', null, content)),
        assets.length ? [h('div', { class: 'tools' }, modes, clear, caption, previous, next), stage, hint] : null),
      h('aside', null,
        h('div', { class: 'card published' }, h('h2', null, t('feedbackPublished'), ' · ', items.length),
          !items.length ? h('p', null, t('feedbackNoItems')) : null,
          items.map((item, i) => h('article', null, h('small', null, '#', i + 1, ' · ',
            item.resolved ? t('feedbackResolved') : '', item.mark ? coordinates(item.mark) : t('feedbackNoMark')),
            h('p', null, item.note)))),
        h('div', { class: 'card' }, h('h2', null, t('feedbackPrivate')),
          h('label', null, t('feedbackNickname'), nickname), assets.length ? attached : null,
          note, h('small', null, t('feedbackPrivacy')), send, statusLine))));
  if (assets.length) await display(0);
}
function load() {
  show().catch(() => {
    statusLine.textContent = t('feedbackReadFailed');
  });
}
load();
