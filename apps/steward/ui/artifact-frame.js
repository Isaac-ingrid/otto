// ADR-0017 Decisions 3 & 4: Workspace sandboxed HTML iframe controller, signed frame-url
// loader, and strict `postMessage` bridge validation (never auto-submits card actions).

import { t } from './i18n.js';
import { svg } from './dom.js';

export const ARTIFACT_ANNOTATIONS_MAX_BYTES = 2048;
export const ARTIFACT_ID_RE = /^art_[A-Za-z0-9_-]{4,80}$/;
export const ARTIFACT_OPTION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const URL_REFRESH_SKEW_MS = 30_000;

const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

export function utf8ByteLength(text) {
  const str = String(text ?? '');
  if (utf8Encoder) return utf8Encoder.encode(str).byteLength;
  return unescape(encodeURIComponent(str)).length;
}

export function isHtmlArtifactKind(kind) {
  return kind === 'html_report' || kind === 'html_decision';
}

export function formatArtifactAnnotationsNote(notes) {
  if (!Array.isArray(notes) || notes.length === 0) return '';
  return notes.map((n) => `- [${n.selectorSummary}] ${n.comment}`).join('\n');
}

/**
 * Validates a `postMessage` received by the parent Workspace window from a sandboxed
 * `html_decision` iframe (ADR-0017 Decision 4).
 *
 * Security invariants enforced:
 * 1. `eventSource` MUST strictly equal `expectedContentWindow` (forged messages from other
 *    frames, popups, or the parent itself are rejected).
 * 2. `artifactId` MUST match the card's bound artifact.
 * 3. `otto:artifact-choice` MUST match one of that specific card's `allowedOptionIds`.
 * 4. `otto:artifact-annotations` MUST obey schema, item cap (<= 12), field length caps, and
 *    formatted UTF-8 byte ceiling (<= 2 KiB).
 */
export function validateArtifactFrameMessage({
  eventSource,
  expectedContentWindow,
  data,
  expectedArtifactId,
  allowedOptionIds,
}) {
  if (!eventSource || !expectedContentWindow || eventSource !== expectedContentWindow) {
    return { ok: false, reason: 'source_mismatch' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, reason: 'invalid_payload' };
  }
  if (
    typeof data.artifactId !== 'string' ||
    !ARTIFACT_ID_RE.test(data.artifactId) ||
    data.artifactId !== expectedArtifactId
  ) {
    return { ok: false, reason: 'artifact_mismatch' };
  }

  if (data.type === 'otto:artifact-choice') {
    if (typeof data.optionId !== 'string' || !ARTIFACT_OPTION_ID_RE.test(data.optionId)) {
      return { ok: false, reason: 'invalid_option' };
    }
    const allowed = allowedOptionIds instanceof Set ? allowedOptionIds : new Set(allowedOptionIds ?? []);
    if (!allowed.has(data.optionId)) {
      return { ok: false, reason: 'unknown_option' };
    }
    return {
      ok: true,
      kind: 'choice',
      artifactId: data.artifactId,
      optionId: data.optionId,
    };
  }

  if (data.type === 'otto:artifact-annotations') {
    if (!Array.isArray(data.notes) || data.notes.length > 12) {
      return { ok: false, reason: 'invalid_annotations' };
    }
    const normalized = [];
    for (const raw of data.notes) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, reason: 'invalid_annotations' };
      }
      const selectorSummary = typeof raw.selectorSummary === 'string'
        ? raw.selectorSummary.replace(/[\r\n\t]+/g, ' ').trim()
        : '';
      const comment = typeof raw.comment === 'string'
        ? raw.comment.replace(/[\r\n\t]+/g, ' ').trim()
        : '';
      if (!selectorSummary || selectorSummary.length > 80 || !comment || comment.length > 500) {
        return { ok: false, reason: 'invalid_annotations' };
      }
      normalized.push({ selectorSummary, comment });
    }
    const formattedNote = formatArtifactAnnotationsNote(normalized);
    if (utf8ByteLength(formattedNote) > ARTIFACT_ANNOTATIONS_MAX_BYTES) {
      return { ok: false, reason: 'annotations_too_large' };
    }
    return {
      ok: true,
      kind: 'annotations',
      artifactId: data.artifactId,
      notes: normalized,
      formattedNote,
    };
  }

  return { ok: false, reason: 'unknown_type' };
}

export function isFrameUrlFresh(entry, nowMs = Date.now()) {
  return Boolean(entry?.url && typeof entry.expiresAt === 'number' && entry.expiresAt - nowMs > URL_REFRESH_SKEW_MS);
}

/**
 * Syncs pre-selected native button visual state and annotation draft text in-place inside any
 * mounted card DOM node without recreating/reloading the embedded decision `<iframe>`.
 */
function syncCardDecisionDraftDom({ cardId, htmlDecision, selectedOptionId, draftNote, t }) {
  if (typeof document === 'undefined') return;
  const cards = document.querySelectorAll(`[data-decision-card="${CSS.escape(cardId)}"]`);
  for (const cardEl of cards) {
    const selectedOpt = selectedOptionId
      ? htmlDecision.options.find((o) => o.id === selectedOptionId) ?? null
      : null;
    for (const btn of cardEl.querySelectorAll('button[data-card][data-action]')) {
      const isSelected = Boolean(selectedOpt && btn.dataset.action === selectedOpt.action);
      btn.classList.toggle('is-preselected', isSelected);
      if (isSelected) btn.setAttribute('aria-pressed', 'true');
      else btn.removeAttribute('aria-pressed');
    }
    const draftBox = cardEl.querySelector('[data-artifact-draft-box]');
    if (!draftBox) continue;
    const selEl = draftBox.querySelector('[data-artifact-draft-selection]');
    const notesEl = draftBox.querySelector('[data-artifact-draft-notes]');
    if (selEl) {
      selEl.textContent = selectedOpt ? t('artifactSelectionDraft', { option: selectedOpt.label }) : '';
      selEl.hidden = !selectedOpt;
    }
    if (notesEl) {
      notesEl.textContent = draftNote ? t('artifactAnnotationsDraft', { notes: draftNote }) : '';
      notesEl.hidden = !draftNote;
    }
    draftBox.hidden = !selectedOpt && !draftNote;
  }
}

export function createArtifactFrameController({
  request,
  state,
  t,
  getLocale = () => 'en',
  onFrameStateChange,
  onWarning = undefined,
  now = () => Date.now(),
}) {
  /** Tracks live decision iframes so `handleWindowMessage` verifies `event.source === iframe.contentWindow`. */
  const decisionBindings = new Map(); // iframeEl -> { cardId, htmlDecision, allowedOptionIds }
  const inFlight = new Map(); // artifactId -> { seq, promise }
  let fetchSeq = 0;

  function bumpArtifactRev(artifactId) {
    if (!state.artifactFrameRevs) state.artifactFrameRevs = new Map();
    const next = (state.artifactFrameRevs.get(artifactId) ?? 0) + 1;
    state.artifactFrameRevs.set(artifactId, next);
    state.artifactFrameRev = (state.artifactFrameRev ?? 0) + 1;
  }

  function pruneDetachedBindings() {
    for (const iframe of decisionBindings.keys()) {
      if (iframe && typeof iframe.isConnected === 'boolean' && !iframe.isConnected) {
        decisionBindings.delete(iframe);
      }
    }
  }

  function registerDecisionIframe(iframe, cardId, htmlDecision) {
    pruneDetachedBindings();
    if (!iframe || !cardId || !htmlDecision) return;
    decisionBindings.set(iframe, {
      cardId,
      htmlDecision,
      allowedOptionIds: new Set((htmlDecision.options ?? []).map((o) => o.id)),
    });
    // Review UX #9: re-sync any parent-held annotations after reload so adding a new note
    // never overwrites prior notes.
    if (typeof iframe.addEventListener === 'function') {
      iframe.addEventListener('load', () => {
        const existingNotes = state.cardAnnotationItems?.get(cardId);
        if (!Array.isArray(existingNotes) || existingNotes.length === 0) return;
        try {
          iframe.contentWindow?.postMessage(
            {
              type: 'otto:artifact-sync-notes',
              artifactId: htmlDecision.artifactId,
              notes: existingNotes,
            },
            '*',
          );
        } catch {
          // Cross-origin opaque sandbox; ignore if detached.
        }
      });
    }
  }

  async function ensureArtifactFrameUrl(artifactId, { force = false } = {}) {
    if (!artifactId || !ARTIFACT_ID_RE.test(artifactId)) return null;
    const cur = state.artifactFrameUrls.get(artifactId);
    if (!force && isFrameUrlFresh(cur, now())) return cur;
    const active = inFlight.get(artifactId);
    if (!force && active) return active.promise;

    const seq = ++fetchSeq;
    state.artifactFrameUrls.set(artifactId, {
      loading: true,
      url: cur?.url ?? null,
      expiresAt: cur?.expiresAt ?? 0,
      error: false,
    });
    bumpArtifactRev(artifactId);
    onFrameStateChange?.(artifactId);

    const promise = (async () => {
      try {
        const { status, data } = await request(`/app/api/artifacts/${encodeURIComponent(artifactId)}/frame-url`);
        if (inFlight.get(artifactId)?.seq !== seq) return state.artifactFrameUrls.get(artifactId) ?? null;
        if (status === 200 && typeof data?.url === 'string' && typeof data?.expiresAt === 'number') {
          const entry = { loading: false, url: data.url, expiresAt: data.expiresAt, error: false };
          state.artifactFrameUrls.set(artifactId, entry);
          return entry;
        }
        const errEntry = { loading: false, url: null, expiresAt: 0, error: true };
        state.artifactFrameUrls.set(artifactId, errEntry);
        return errEntry;
      } catch {
        if (inFlight.get(artifactId)?.seq !== seq) return state.artifactFrameUrls.get(artifactId) ?? null;
        const errEntry = { loading: false, url: null, expiresAt: 0, error: true };
        state.artifactFrameUrls.set(artifactId, errEntry);
        return errEntry;
      } finally {
        if (inFlight.get(artifactId)?.seq === seq) {
          inFlight.delete(artifactId);
          bumpArtifactRev(artifactId);
          onFrameStateChange?.(artifactId);
        }
      }
    })();

    inFlight.set(artifactId, { seq, promise });
    return promise;
  }

  function handleWindowMessage(event) {
    pruneDetachedBindings();
    if (!event || !event.source) return null;
    let matchedBinding = null;
    let matchedIframe = null;
    for (const [iframe, binding] of decisionBindings.entries()) {
      if (iframe?.contentWindow && iframe.contentWindow === event.source) {
        matchedIframe = iframe;
        matchedBinding = binding;
        break;
      }
    }
    if (!matchedBinding || !matchedIframe) return null;

    const validated = validateArtifactFrameMessage({
      eventSource: event.source,
      expectedContentWindow: matchedIframe.contentWindow,
      data: event.data,
      expectedArtifactId: matchedBinding.htmlDecision.artifactId,
      allowedOptionIds: matchedBinding.allowedOptionIds,
    });
    if (!validated.ok) {
      if (validated.reason === 'annotations_too_large') {
        onWarning?.(t('artifactAnnotationsLimitToast'));
      }
      return null;
    }

    const { cardId, htmlDecision } = matchedBinding;
    if (validated.kind === 'choice') {
      state.cardSelections.set(cardId, validated.optionId);
    } else if (validated.kind === 'annotations') {
      if (!state.cardAnnotationItems) state.cardAnnotationItems = new Map();
      if (validated.formattedNote) {
        state.cardAnnotations.set(cardId, validated.formattedNote);
        state.cardAnnotationItems.set(cardId, validated.notes);
      } else {
        state.cardAnnotations.delete(cardId);
        state.cardAnnotationItems.delete(cardId);
      }
    }

    // Update the card's native pre-selection highlight and annotation draft IN PLACE so the
    // sandboxed iframe is never unmounted/reloaded mid-interaction. Never auto-submits!
    syncCardDecisionDraftDom({
      cardId,
      htmlDecision,
      selectedOptionId: state.cardSelections.get(cardId) ?? null,
      draftNote: state.cardAnnotations.get(cardId) ?? '',
      t,
    });
    return validated;
  }

  function renderSandboxedFrameBox({ h, icon, artifactId, cardId = null, htmlDecision = null, title = '', inDialog = false }) {
    const entry = state.artifactFrameUrls.get(artifactId) ?? null;
    const expired = Boolean(entry?.url && entry.expiresAt > 0 && entry.expiresAt <= now());
    const reloadDataset = cardId
      ? { cardFrameAction: 'reload-card-frame', card: cardId, artifact: artifactId, focus: `art-reload:${cardId}:${artifactId}` }
      : { action: 'reload-artifact-frame', artifact: artifactId, focus: `art-reload:${artifactId}` };
    const locale = getLocale() === 'zh' ? 'zh' : 'en';
    const frameSrc = entry?.url
      ? `${entry.url}${entry.url.includes('?') ? '&' : '?'}lang=${locale}`
      : null;

    let bodyNode = null;
    if (!entry || entry.loading) {
      bodyNode = h('p', { class: 'muted-copy artifact-frame-status' }, t('artifactLoadingFrame'));
    } else if (entry.error || !frameSrc) {
      bodyNode = h('p', { class: 'muted-copy artifact-frame-status' }, t('artifactFrameLoadFailed'));
    } else if (expired) {
      bodyNode = h('p', { class: 'muted-copy artifact-frame-status' }, t('artifactFrameExpiredHint'));
    } else {
      const iframe = h('iframe', {
        class: `artifact-sandbox-frame${inDialog ? ' is-dialog' : ''}`,
        sandbox: 'allow-scripts',
        referrerpolicy: 'no-referrer',
        title: title || artifactId,
        src: frameSrc,
        dataset: {
          artifactFrame: artifactId,
          ...(cardId ? { artifactCardFrame: cardId } : {}),
        },
      });
      if (cardId && htmlDecision) {
        registerDecisionIframe(iframe, cardId, htmlDecision);
      }
      bodyNode = iframe;
    }

    const displayLabel = title && title !== artifactId ? title : artifactId;
    return h('div', { class: `artifact-frame-wrap${inDialog ? ' is-dialog' : ''}`, dataset: { artifactFrameWrap: artifactId } },
      h('div', { class: 'artifact-frame-toolbar' },
        h('span', { class: 'artifact-frame-label', title: artifactId }, icon('shield'), ' ', displayLabel),
        h('div', { class: 'artifact-frame-actions' },
          !inDialog
            ? h('button', {
                type: 'button',
                class: 'button quiet artifact-frame-expand',
                dataset: {
                  action: 'open-artifact-dialog',
                  artifact: artifactId,
                  ...(cardId ? { card: cardId } : {}),
                  focus: `art-expand:${cardId ?? 'ctx'}:${artifactId}`,
                },
              }, t('artifactExpandFrameBtn'))
            : null,
          h('button', {
            type: 'button',
            class: 'button quiet artifact-frame-reload',
            dataset: reloadDataset,
            disabled: entry?.loading ? true : null,
          }, t('artifactReloadFrameBtn')))),
      bodyNode, frameSrc && !expired && !cardId ? screenshotPanel(h,artifactId,request) : null);
  }

  function clearCardDraft(cardId) {
    state.cardSelections.delete(cardId);
    state.cardAnnotations.delete(cardId);
    state.cardAnnotationItems?.delete(cardId);
    state.openCardFrames.delete(cardId);
  }

  return {
    ensureArtifactFrameUrl,
    handleWindowMessage,
    registerDecisionIframe,
    renderSandboxedFrameBox,
    clearCardDraft,
  };
}

export function screenshotMark(kind, start, end, bounds) {
  const ratio=(value,origin,span)=>Math.max(0,Math.min(1,(value-origin)/span));
  const point=p=>[ratio(p.clientX,bounds.left,bounds.width),ratio(p.clientY,bounds.top,bounds.height)];
  const [x,y]=point(start);
  const [u,v]=kind==='pin' ? [x,y] : point(end);
  const region=[Math.min(x,u),Math.min(y,v),Math.abs(x-u),Math.abs(y-v)].map(n=>Math.round(n*1e6)/1e6);
  return {kind,region,fromRight:u<x,fromBottom:v<y};
}

function screenshotPanel(h,artifactId,request) {
  const button=(label,onclick)=>h('button',{type:'button',class:'button quiet',onclick},label);
  const pane=h('div',{class:'shot-panel'});
  const load=button(t('reviewMedia'),async()=>{
    load.disabled=true;
    try {
      const {data}=await request('/app/api/artifacts?artifactId='+encodeURIComponent(artifactId));
      const assets=data.assets.filter(a=>['image/png','image/webp','image/jpeg'].includes(a.mimeType));
      pane.replaceChildren(...[...(data.media??[]),...assets].map(asset=>editor(asset)));
      if (!pane.childElementCount) pane.append(t('reviewEmpty'));
    } catch { pane.replaceChildren(t('reviewFailed'),load); load.disabled=false; }
  });
  pane.append(load);
  return pane;

  function editor({relKey,sha256,mediaId,url,durationMs,timestampMs,annotations=[]}) {
    let kind='pin', start, requestId, signature;
    const marks=annotations.map(({kind,geometry,fromRight,fromBottom,timestampMs,note})=>
      ({kind,region:geometry,fromRight,fromBottom,timestampMs,note}));
    const img=mediaId?h('video',{src:url,preload:'metadata',playsinline:true}):h('img',{alt:relKey,draggable:false,
      src:'/app/api/artifacts?'+new URLSearchParams({artifactId,relKey,sha256})});
    const overlay=svg('svg',{'aria-label':mediaId?t('reviewVideo'):t('reviewScreen'),viewBox:'0 0 1000 1000',preserveAspectRatio:'none'});
    const comment=h('textarea',{placeholder:t('reviewChange'),maxlength:1500,required:true});
    const preview=h('pre',{class:'shot-draft'});
    const status=h('p',{role:'status'});
    const timeline=h('div',{class:'media-timeline'});
    const seek=h('input',{type:'range',min:0,max:durationMs,step:1,value:0,'aria-label':t('reviewSeek')});
    const time=h('output');
    const play=button(t('reviewPlay'),()=>img.paused?img.play():img.pause());
    const stamp=()=>Math.min(durationMs,Math.round(img.currentTime*1000));
    let selected=-1;
    const jump=(ms,i=-1)=>{
      img.pause();
      img.currentTime=ms/1000;
      selected=i;
      comment.value=marks[i]?.note??'';
      draw();
    };
    const payload=()=>mediaId?{mediaId,sha256,marks:marks.map(({timestampMs,note,...shape})=>
      ({timestampMs,shape,note}))}:{artifactId,assetSha256:sha256,relKey,width:img.naturalWidth,height:img.naturalHeight,
      marks,comment:comment.value.trim()};
    const draw=()=>{
      if(mediaId) {
        time.textContent=stamp()+' ms / '+durationMs+' ms';
        seek.value=String(stamp());
        overlay.toggleAttribute('hidden',!img.paused);
        play.textContent=img.paused?t('reviewPlay'):t('reviewPause');
        timeline.replaceChildren(...marks.map((m,i)=>button((i+1)+' · '+m.timestampMs+' ms · '+m.note,
          ()=>jump(m.timestampMs,i))));
      }
      overlay.replaceChildren(...marks.flatMap(({kind,region,fromRight,fromBottom,timestampMs},i)=>{
        if(mediaId && Math.abs(timestampMs-stamp())>1) return [];
        const [x,y,w,height]=region.map(v=>v*1000);
        const [a,b,c,d]=[fromRight?x+w:x,fromBottom?y+height:y,fromRight?x:x+w,fromBottom?y:y+height];
        const angle=Math.atan2(d-b,c-a);
        const tip=n=>[c-32*Math.cos(angle+n),d-32*Math.sin(angle+n)].join(',');
        const shape=kind==='pin' ? svg('circle',{cx:x,cy:y,r:23,fill:'#bc234f'}) :
          kind==='rect' ? svg('rect',{x,y,width:w,height,fill:'none'}) :
          svg('polyline',{points:[a+','+b,c+','+d,tip(.5),c+','+d,tip(-.5)].join(' '),fill:'none'});
        return svg('g',{stroke:'#ef265b','stroke-width':6},shape,
          svg('text',{x:a,y:b+10,fill:'white',stroke:'#471323','stroke-width':1,'font-size':34,'text-anchor':'middle'},i+1));
      }));
      preview.textContent=marks.length?JSON.stringify(payload(),null,2):'';
      status.replaceChildren();
      send.disabled=!marks.length || (mediaId ? marks.some(m=>!m.note) : !comment.value.trim());
    };
    overlay.addEventListener('pointerdown',e=>{
      if ((mediaId ? !img.paused || img.seeking || !img.videoWidth : !img.naturalWidth) || marks.length>=32 || !e.isPrimary) return;
      overlay.setPointerCapture(e.pointerId);
      start=e;
    });
    overlay.addEventListener('pointercancel',()=>{start=null;});
    overlay.addEventListener('pointerup',e=>{
      if (!start || start.pointerId!==e.pointerId) return;
      const mark=screenshotMark(kind,start,e,overlay.getBoundingClientRect());
      start=null;
      const [, ,w,height]=mark.region;
      if (kind==='rect' ? !w||!height : kind==='arrow' && !w&&!height) return;
      if(mediaId) {
        if(!img.paused || img.seeking) return;
        mark.timestampMs=stamp();
        mark.note=selected<0?comment.value.trim():'';
        selected=marks.length;
        comment.value=mark.note;
      }
      marks.push(mark);
      draw();
    });
    comment.addEventListener('input',()=>{
      if(mediaId && marks[selected]) marks[selected].note=comment.value.trim();
      draw();
    });
    const send=button(t('reviewSend'),async()=>{
      if(mediaId) img.pause();
      const input=payload();
      const next=JSON.stringify(input);
      if (signature!==next) { signature=next; requestId=crypto.randomUUID(); }
      controls.disabled=true;
      try {
        const {status:code}=await request(mediaId?'/app/api/artifacts/evidence-review':'/app/api/screenshot-review',{...input,requestId});
        if (code!==200) throw new Error();
        status.textContent=t('reviewSubmitted');
      } catch { controls.disabled=false; status.textContent=t('reviewPending'); }
    });
    if(mediaId) {
      seek.oninput=()=>jump(Number(seek.value));
      for(const event of ['loadedmetadata','play','pause','seeked','timeupdate']) img.addEventListener(event,draw);
    }
    const controls=h('fieldset',null,h('legend',null,mediaId?t('reviewVideo'):relKey+(timestampMs==null?'':' · '+timestampMs+' ms')),
      mediaId?[play,seek,time]:null,
      h('select',{'aria-label':t('reviewTool'),onchange:e=>{kind=e.target.value;}},
        h('option',{value:'pin'},t('reviewPin')),h('option',{value:'rect'},t('reviewRect')),h('option',{value:'arrow'},t('reviewArrow'))),
      button(t('reviewUndo'),()=>{
        marks.pop();
        if(mediaId) {selected=-1;comment.value='';}
        draw();
      }),h('div',{class:'shot-canvas'},img,overlay),timeline,comment,
      h('details',null,h('summary',null,t('reviewPreview')),preview),send);
    draw();
    return h('div',null,controls,status);
  }
}
