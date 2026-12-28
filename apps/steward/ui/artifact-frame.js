// ADR-0017 Decisions 3 & 4: Workspace sandboxed HTML iframe controller, signed frame-url
// loader, and strict `postMessage` bridge validation (never auto-submits card actions).

import { screenshotPanel } from './evidence-annotator.js';
export { screenshotMark } from './evidence-annotator.js';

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
      bodyNode, frameSrc && !expired && !cardId ? screenshotPanel(h,artifactId,request,icon,inDialog ? bodyNode : null) : null);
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
