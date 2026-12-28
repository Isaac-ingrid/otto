// Public, credential-free client. All snapshot and visitor fields become text nodes.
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
function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}
function field(tag, placeholder, max) {
  const input = element(tag);
  input.placeholder = placeholder;
  input.maxLength = max;
  return input;
}
function button(label, handler) {
  const b = element('button', label);
  b.onclick = handler;
  return b;
}
async function read(suffix = '') {
  return fetch(path + suffix, { credentials: 'omit', headers });
}
function paint(canvas, img, marks) {
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const scale = Math.max(2, canvas.width / 180);
  ctx.lineWidth = scale;
  for (const { shape, temporary } of marks) {
    const [x, y, w, h] = shape.region.map((n, i) => n * (i % 2 ? canvas.height : canvas.width));
    ctx.fillStyle = ctx.strokeStyle = temporary ? '#176edb' : '#d62754';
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
async function show() {
  const response = await read();
  if (response.status === 401) {
    const password = field('input', t('feedbackPassword'), 128);
    password.type = 'password';
    root.replaceChildren(
      password,
      button(t('feedbackOpen'), () => {
        headers['x-feedback-password'] = encodeURIComponent(password.value);
        load();
      }),
    );
    statusLine.textContent = t('feedbackInvalid');
    return;
  }
  if (!response.ok) throw new Error();
  const { title, content, assets, items } = await response.json();
  const kind = element('select');
  for (const [value, label] of [
    ['pin', t('reviewPin')],
    ['rect', t('reviewBox')],
    ['arrow', t('reviewArrow')],
  ])
    kind.add(new Option(label, value));
  const gallery = element('div');
  const note = field('textarea', t('feedbackBody'), 1500);
  const nickname = field('input', t('feedbackNickname'), 60);
  let mark;
  const redraw = [];
  const select = (m) => {
    mark = m;
    for (const draw of redraw) draw();
  };
  let retry;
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
      if (!result.ok) throw new Error();
      retry = undefined;
      note.value = '';
      select();
      statusLine.textContent = t('feedbackReceived');
    } catch {
      statusLine.textContent = t('feedbackRetry');
    } finally {
      send.disabled = false;
    }
  });
  root.replaceChildren(element('h1', title), element('details'), element('h2', t('feedbackPublished')));
  root.querySelector('details').append(element('summary', t('feedbackText')), element('pre', content));
  for (const item of items)
    root.append(
      element('p', (item.resolved ? t('feedbackResolved') : '') + (item.mark ? item.mark.relKey + ' · ' : '') + item.note),
    );
  root.append(
    element('h2', t('feedbackAnnotate')),
    kind,
    button(t('feedbackClear'), () => select()),
    gallery,
    nickname,
    note,
    send,
  );
  statusLine.textContent = '';
  for (const { relKey, sha256, caption } of assets) {
    const result = await read('/assets/' + encodeURIComponent(relKey));
    if (!result.ok) continue;
    const img = new Image();
    img.src = URL.createObjectURL(await result.blob());
    try {
      await img.decode();
    } finally {
      URL.revokeObjectURL(img.src);
    }
    const canvas = element('canvas');
    const marks = items.map((i) => i.mark).filter((m) => m?.relKey === relKey);
    const draw = () => paint(canvas, img, mark?.relKey === relKey ? [...marks, { ...mark, temporary: true }] : marks);
    redraw.push(draw);
    draw();
    let start;
    const point = (e) => {
      const r = canvas.getBoundingClientRect();
      const clamp = (v) => Math.min(1, Math.max(0, v));
      return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
    };
    canvas.onpointerdown = (e) => {
      canvas.setPointerCapture(e.pointerId);
      start = point(e);
    };
    canvas.onpointercancel = () => {
      start = null;
    };
    canvas.onpointerup = (e) => {
      if (!start || !sha256) return;
      const [x, y] = start;
      const [u, v] = kind.value === 'pin' ? start : point(e);
      start = null;
      select({
        relKey,
        assetSha256: sha256,
        shape: {
          kind: kind.value,
          fromRight: u < x,
          fromBottom: v < y,
          region: [Math.min(x, u), Math.min(y, v), Math.abs(u - x), Math.abs(v - y)],
        },
      });
    };
    gallery.append(element('p', caption || relKey), canvas);
  }
}
function load() {
  show().catch(() => {
    statusLine.textContent = t('feedbackReadFailed');
  });
}
load();
