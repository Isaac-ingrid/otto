import { draftChanged, trackDraft, helpButton } from './ui-helpers.js';
// ADR-0020 Decisions 2 & 3: Declarative Squad Recipes Control Plane tab (`recipes` tab).
// Built strictly with dom.js h() text nodes — zero HTML sinks, zero inline styles, stable dataset.focus keys.
import { h, icon } from './dom.js';
import { t } from './i18n.js';

const RECIPE_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

export const RECIPES_PANE_I18N_KEYS = [
  'cpTabRecipes',
  'cpRecipesTitle',
  'cpRecipesHint',
  'cpRecipesNewBtn',
  'cpRecipesBuiltInHeading',
  'cpRecipesCustomHeading',
  'cpRecipesCustomEmpty',
  'cpRecipesBuiltInBadge',
  'cpProfDisabledBadge',
  'cpRecipesBlindReviewBadge',
  'cpRecipesBlueprintBadge',
  'cpRecipesVisualBadge',
  'cpRecipesPriorityBadge',
  'cpRecipesAutoMatchPrefix',
  'cpRecipesIdLabel',
  'cpRecipesLabelField',
  'cpRecipesDescField',
  'cpRecipesPriorityLabel',
  'cpRecipesBlueprintEnable',
  'cpRecipesVerifyBlindReview',
  'cpRecipesRequireVisual',
  'cpRecipesMaxRepairLabel',
  'cpRecipesDoNotEditLabel',
  'cpRecipesVerifyCmdsLabel',
  'cpRecipesMatchReposLabel',
  'cpRecipesMatchLabelsLabel',
  'cpRecipesMatchScopesLabel',
  'cpRecipesSaveBtn',
  'cpRecipesSavedToast',
  'cpRecipesDeletedToast',
  'cpRecipesToggledToast',
  'cpRecipesInvalidId',
  'cpRecipesInvalidLabel',
  'cpRecipesDeleteConfirm',
  'cpRecipesDeleteConfirmYes',
  'cpRecipesDeleteConfirmNo',
];

function parseCsv(raw, max = 24) {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, max);
}

function parseLines(raw, max = 16) {
  return String(raw ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, max);
}

function emptyRecipeDraft() {
  return {
    isEdit: false,
    enabled: true,
    recipeId: '',
    label: '',
    description: '',
    priority: '100',
    blueprintEnabled: false,
    blindReview: true,
    requireVisualReport: false,
    maxRepairRounds: '2',
    doNotEditText: '',
    verifyCommandsText: '',
    matchReposText: '',
    matchLabelsText: '',
    matchScopesText: '',
    baseSpec: null,
    error: null,
  };
}

function draftFromRecipe(r) {
  const spec = r?.spec ?? {};
  const def = spec.buildStage?.defaultContract ?? {};
  const match = spec.match ?? {};
  return {
    isEdit: true,
    enabled: r?.enabled !== false,
    recipeId: r.recipeId,
    label: r.label ?? '',
    description: r.description ?? '',
    priority: String(spec.priority ?? 100),
    blueprintEnabled: Boolean(spec.blueprintStage?.enabled),
    blindReview: spec.verifyStage?.blindReview !== false,
    requireVisualReport: Boolean(spec.buildStage?.requireVisualReport),
    maxRepairRounds: String(def.maxRepairRounds ?? 2),
    doNotEditText: (def.doNotEdit ?? []).join(', '),
    verifyCommandsText: (def.verifyCommands ?? []).join('\n'),
    matchReposText: (match.repoPatterns ?? []).join(', '),
    matchLabelsText: (match.labels ?? []).join(', '),
    matchScopesText: (match.pathsTouched ?? []).join(', '),
    baseSpec: spec,
    error: null,
  };
}

export function createRecipesPane(deps) {
  const { request, uuid, toast, touch, refreshWorkspace } = deps;

  const st = {
    status: 'idle',
    recipes: [],
    editor: null,
    confirmDeleteId: null,
    busyKey: null,
  };

  let loadSeq = 0;

  async function load() {
    const seq = ++loadSeq;
    st.status = 'loading';
    touch();
    try {
      const { status, data } = await request('/app/api/recipes');
      if (seq !== loadSeq) return;
      if (status === 200 && data) {
        st.recipes = Array.isArray(data.recipes) ? data.recipes : [];
        st.status = 'ready';
      } else if (status !== 401) {
        st.status = 'error';
      }
    } catch {
      if (seq !== loadSeq) return;
      st.status = 'error';
    }
    if (seq === loadSeq) touch();
  }

  async function mutate(payload, busyKey, toastKey) {
    if (st.busyKey) return false;
    st.busyKey = busyKey;
    touch();
    try {
      const { status, data } = await request('/app/api/recipes', { id: uuid(), ...payload });
      if (status === 200) {
        st.confirmDeleteId = null;
        if (toastKey) toast(t(toastKey));
        await Promise.all([load(), refreshWorkspace()]);
        return true;
      }
      if (status === 403 && data?.error === 'reauth_required') {
        location.assign('/?reauth=1&next=/app');
        return false;
      }
      if (status !== 401) {
        const msg = typeof data?.message === 'string'
          ? data.message
          : typeof data?.error === 'string'
            ? data.error
            : t('cpActionFailed');
        if (st.editor && payload.action === 'upsert') st.editor.error = msg;
        else toast(msg);
      }
      return false;
    } catch {
      toast(t('cpActionFailed'));
      return false;
    } finally {
      st.busyKey = null;
      touch();
    }
  }

  async function submitEditor(e) {
    e.preventDefault();
    const ed = st.editor;
    if (!ed) return;
    const recipeId = String(ed.recipeId ?? '').trim().toLowerCase();
    const label = String(ed.label ?? '').trim();
    if (!RECIPE_ID_RE.test(recipeId)) {
      ed.error = t('cpRecipesInvalidId');
      touch();
      return;
    }
    if (!label || label.length > 80) {
      ed.error = t('cpRecipesInvalidLabel');
      touch();
      return;
    }
    ed.error = null;
    const rawPrio = String(ed.priority ?? '').trim();
    const parsedPrio = rawPrio === '' ? 100 : Number(rawPrio);
    const priority = Number.isFinite(parsedPrio) ? Math.max(0, Math.min(10_000, Math.trunc(parsedPrio))) : 100;
    const rawRepairs = String(ed.maxRepairRounds ?? '').trim();
    const parsedRepairs = rawRepairs === '' ? 2 : Number(rawRepairs);
    const maxRepairRounds = Number.isFinite(parsedRepairs) ? Math.max(0, Math.min(3, Math.trunc(parsedRepairs))) : 2;
    const doNotEdit = parseCsv(ed.doNotEditText, 32);
    const verifyCommands = parseLines(ed.verifyCommandsText, 8);
    const repoPatterns = parseCsv(ed.matchReposText, 16);
    const labels = parseCsv(ed.matchLabelsText, 24);
    const pathsTouched = parseCsv(ed.matchScopesText, 32);
    const prev = ed.baseSpec && typeof ed.baseSpec === 'object' ? ed.baseSpec : {};
    const prevDefaultContract = prev.buildStage?.defaultContract ?? {};
    const prevMatch = prev.match ?? {};
    const defaultContract = {
      maxRepairRounds,
      ...(doNotEdit.length ? { doNotEdit } : {}),
      ...(verifyCommands.length ? { verifyCommands } : {}),
      ...(Array.isArray(prevDefaultContract.acceptance) && prevDefaultContract.acceptance.length
        ? { acceptance: prevDefaultContract.acceptance }
        : {}),
    };
    const match =
      repoPatterns.length || labels.length || pathsTouched.length || prevMatch.externalRefPrefixes?.length
        ? {
            ...(repoPatterns.length ? { repoPatterns } : {}),
            ...(labels.length ? { labels } : {}),
            ...(pathsTouched.length ? { pathsTouched } : {}),
            ...(Array.isArray(prevMatch.externalRefPrefixes) && prevMatch.externalRefPrefixes.length
              ? { externalRefPrefixes: prevMatch.externalRefPrefixes }
              : {}),
          }
        : undefined;
    const prevBlueprint = prev.blueprintStage && typeof prev.blueprintStage === 'object' ? prev.blueprintStage : null;
    const blueprintStage = ed.blueprintEnabled
      ? {
          ...prevBlueprint,
          enabled: true,
        }
      : undefined;
    const prevVerify = prev.verifyStage && typeof prev.verifyStage === 'object' ? prev.verifyStage : {};
    const localVerify = verifyCommands.length > 0 ? true : (prevVerify.localVerify !== false);
    const spec = {
      priority,
      ...(blueprintStage ? { blueprintStage } : {}),
      buildStage: {
        ...(prev.buildStage?.builderProfileId !== undefined ? { builderProfileId: prev.buildStage.builderProfileId } : {}),
        ...(Array.isArray(prev.buildStage?.skillSlugs) ? { skillSlugs: prev.buildStage.skillSlugs } : {}),
        requireVisualReport: Boolean(ed.requireVisualReport),
        defaultContract,
      },
      verifyStage: {
        ...(prevVerify.verifierProfileId !== undefined ? { verifierProfileId: prevVerify.verifierProfileId } : {}),
        ...(prevVerify.rubricAddendum !== undefined ? { rubricAddendum: prevVerify.rubricAddendum } : {}),
        localVerify,
        blindReview: Boolean(ed.blindReview),
      },
      ...(match ? { match } : {}),
    };
    const ok = await mutate(
      {
        action: 'upsert',
        recipe: {
          recipeId,
          label,
          ...(ed.description.trim() ? { description: ed.description.trim() } : {}),
          enabled: ed.enabled !== false,
          spec,
        },
      },
      `upsert:${recipeId}`,
      'cpRecipesSavedToast',
    );
    if (ok) {
      st.editor = null;
      touch();
    }
  }

  function renderRecipeCard(r, busy) {
    const spec = r.spec ?? {};
    const confirming = st.confirmDeleteId === r.recipeId;
    const match = spec.match ?? null;
    const matchParts = [];
    if (match?.repoPatterns?.length) matchParts.push(`repo:${match.repoPatterns.join(',')}`);
    if (match?.labels?.length) matchParts.push(`label:${match.labels.join(',')}`);
    if (match?.pathsTouched?.length) matchParts.push(`scope:${match.pathsTouched.join(',')}`);
    if (match?.externalRefPrefixes?.length) matchParts.push(`ref:${match.externalRefPrefixes.join(',')}`);

    return h('div', { class: `cp-card${!r.builtIn && r.enabled === false ? ' muted' : ''}`, dataset: { recipeId: r.recipeId } },
      h('div', { class: 'cp-card-head' },
        h('div', { class: 'cp-badges' },
          h('strong', null, r.label || r.recipeId),
          h('code', null, r.recipeId),
          r.builtIn ? h('span', { class: 'cp-badge' }, t('cpRecipesBuiltInBadge')) : null,
          !r.builtIn && r.enabled === false ? h('span', { class: 'cp-badge warn' }, t('cpProfDisabledBadge')) : null,
          spec.blueprintStage?.enabled ? h('span', { class: 'cp-badge accent' }, t('cpRecipesBlueprintBadge')) : null,
          spec.verifyStage?.blindReview !== false ? h('span', { class: 'cp-badge accent' }, t('cpRecipesBlindReviewBadge')) : null,
          spec.buildStage?.requireVisualReport ? h('span', { class: 'cp-badge' }, t('cpRecipesVisualBadge')) : null,
          !r.builtIn && typeof spec.priority === 'number'
            ? h('span', { class: 'cp-badge' }, t('cpRecipesPriorityBadge', { priority: String(spec.priority) }))
            : null),
        !r.builtIn
          ? h('div', { class: 'cp-card-actions' },
              h('button', {
                type: 'button',
                class: 'cp-mini-btn',
                disabled: busy ? true : null,
                dataset: { focus: `recipe-edit:${r.recipeId}` },
                onclick: () => { st.editor = trackDraft(draftFromRecipe(r)); st.confirmDeleteId = null; touch(); },
              }, t('cpEdit')),
              h('button', {
                type: 'button',
                class: 'cp-mini-btn',
                disabled: busy ? true : null,
                dataset: { focus: `recipe-toggle:${r.recipeId}` },
                onclick: () => void mutate({ action: 'toggle_enabled', recipeId: r.recipeId, enabled: !r.enabled }, `tgl:${r.recipeId}`, 'cpRecipesToggledToast'),
              }, r.enabled ? t('cpProfDisableBtn') : t('cpProfEnableBtn')),
              confirming
                ? [
                    h('span', { class: 'dialog-hint' }, t('cpRecipesDeleteConfirm')),
                    h('button', {
                      type: 'button',
                      class: 'cp-mini-btn danger',
                      disabled: busy ? true : null,
                      dataset: { focus: `recipe-del-yes:${r.recipeId}` },
                      onclick: () => void mutate({ action: 'delete', recipeId: r.recipeId }, `del:${r.recipeId}`, 'cpRecipesDeletedToast'),
                    }, t('cpRecipesDeleteConfirmYes')),
                    h('button', {
                      type: 'button',
                      class: 'cp-mini-btn',
                      disabled: busy ? true : null,
                      dataset: { focus: `recipe-del-no:${r.recipeId}` },
                      onclick: () => { st.confirmDeleteId = null; touch(); },
                    }, t('cpRecipesDeleteConfirmNo')),
                  ]
                : h('button', {
                    type: 'button',
                    class: 'cp-mini-btn danger',
                    disabled: busy ? true : null,
                    dataset: { focus: `recipe-del:${r.recipeId}` },
                    onclick: () => { st.confirmDeleteId = r.recipeId; touch(); },
                  }, t('cpDelete')))
          : null),
      r.description ? h('p', { class: 'cp-note-text' }, r.description) : null,
      matchParts.length
        ? h('p', { class: 'dialog-hint' }, `${t('cpRecipesAutoMatchPrefix')} ${matchParts.join(' · ')}`)
        : null);
  }

  function renderEditor(busy) {
    const ed = st.editor;
    if (!ed) return null;
    return h('form', { class: 'cp-create-form', onsubmit: submitEditor },
      h('div', { class: 'cp-form-grid' },
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRecipesIdLabel')),
          h('input', {
            type: 'text',
            value: ed.recipeId,
            placeholder: 'frontend-visual-verified',
            disabled: busy || ed.isEdit ? true : null,
            dataset: { focus: 'recipe-ed-id' },
            oninput: (e) => { ed.recipeId = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRecipesLabelField')),
          h('input', {
            type: 'text',
            value: ed.label,
            placeholder: 'Frontend Visual Verified',
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-label' },
            oninput: (e) => { ed.label = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRecipesPriorityLabel')),
          h('input', {
            type: 'number',
            min: '0',
            max: '10000',
            value: ed.priority,
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-priority' },
            oninput: (e) => { ed.priority = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRecipesMaxRepairLabel')),
          h('input', {
            type: 'number',
            min: '0',
            max: '3',
            value: ed.maxRepairRounds,
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-repairs' },
            oninput: (e) => { ed.maxRepairRounds = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRecipesDescField')),
          h('input', {
            type: 'text',
            value: ed.description,
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-desc' },
            oninput: (e) => { ed.description = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRecipesDoNotEditLabel')),
          h('input', {
            type: 'text',
            value: ed.doNotEditText,
            placeholder: 'migrations/**, .github/**',
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-donotedit' },
            oninput: (e) => { ed.doNotEditText = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRecipesMatchReposLabel')),
          h('input', {
            type: 'text',
            value: ed.matchReposText,
            placeholder: 'org/web-*, *',
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-match-repos' },
            oninput: (e) => { ed.matchReposText = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRecipesMatchLabelsLabel')),
          h('input', {
            type: 'text',
            value: ed.matchLabelsText,
            placeholder: 'ui, security',
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-match-labels' },
            oninput: (e) => { ed.matchLabelsText = e.target.value; },
          })),
        h('label', { class: 'subtopic-field' },
          h('span', null, t('cpRecipesMatchScopesLabel')),
          h('input', {
            type: 'text',
            value: ed.matchScopesText,
            placeholder: 'apps/web/src/',
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-match-scopes' },
            oninput: (e) => { ed.matchScopesText = e.target.value; },
          }))),
      h('label', { class: 'subtopic-field' },
        h('span', null, t('cpRecipesVerifyCmdsLabel')),
        h('textarea', {
          class: 'cp-textarea',
          rows: '2',
          value: ed.verifyCommandsText,
          placeholder: 'pnpm test\npnpm typecheck',
          disabled: busy ? true : null,
          dataset: { focus: 'recipe-ed-cmds' },
          oninput: (e) => { ed.verifyCommandsText = e.target.value; },
        })),
      h('div', { class: 'api-token-scope-checks' },
        h('label', { class: 'api-token-scope-option' },
          h('input', {
            type: 'checkbox',
            checked: ed.blueprintEnabled ? true : null,
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-bp' },
            onchange: (e) => { ed.blueprintEnabled = Boolean(e.target.checked); touch(); },
          }),
          h('span', null, t('cpRecipesBlueprintEnable'))),
        h('label', { class: 'api-token-scope-option' },
          h('input', {
            type: 'checkbox',
            checked: ed.blindReview ? true : null,
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-blind' },
            onchange: (e) => { ed.blindReview = Boolean(e.target.checked); touch(); },
          }),
          h('span', null, t('cpRecipesVerifyBlindReview'))),
        h('label', { class: 'api-token-scope-option' },
          h('input', {
            type: 'checkbox',
            checked: ed.requireVisualReport ? true : null,
            disabled: busy ? true : null,
            dataset: { focus: 'recipe-ed-visual' },
            onchange: (e) => { ed.requireVisualReport = Boolean(e.target.checked); touch(); },
          }),
          h('span', null, t('cpRecipesRequireVisual')))),
      ed.error ? h('p', { class: 'cp-error', role: 'alert' }, ed.error) : null,
      h('div', { class: 'cp-form-actions' },
        h('button', { type: 'submit', class: 'cp-primary-btn', dataset: { focus: 'recipe-ed-save' }, disabled: busy ? true : null }, t('cpRecipesSaveBtn')),
        h('button', { type: 'button', class: 'cp-mini-btn', disabled: busy ? true : null, onclick: () => { st.editor = null; touch(); } }, t('cpCancelEdit'))));
  }

  return {
    ensureLoaded() { if (st.status === 'idle') void load(); },
    reload() { void load(); },
    open() { void load(); },
    isBusy() { return Boolean(st.busyKey); },
    hasUnsavedChanges() { return draftChanged(st.editor); },
    discardUnsavedChanges() { st.editor = null; st.confirmDeleteId = null; },
    render() {
      if (st.status === 'loading' && st.recipes.length === 0) {
        return h('p', { class: 'dialog-hint' }, t('cpLoading'));
      }
      if (st.status === 'error' && st.recipes.length === 0) {
        return h('p', { class: 'dialog-hint' }, t('cpLoadFailed'));
      }
      const busy = Boolean(st.busyKey);
      const builtIns = st.recipes.filter((r) => r.builtIn);
      const customs = st.recipes.filter((r) => !r.builtIn);
      return h('div', { class: 'cp-pane' },
        h('section', { class: 'cp-section' },
          h('div', { class: 'cp-section-head' },
            h('div', null,
              h('h4', null, icon('sparkle'), ' ', t('cpRecipesTitle')),
              h('span', { class: 'cp-meta' }, t('recipesReauth')), helpButton(t('cpRecipesHint'))),
            h('button', {
              type: 'button',
              class: 'cp-mini-btn',
              disabled: busy ? true : null,
              dataset: { focus: 'cp-recipes-new' },
              onclick: () => { st.editor = trackDraft(emptyRecipeDraft()); st.confirmDeleteId = null; touch(); },
            }, icon('plus'), t('cpRecipesNewBtn'))),
          renderEditor(busy)),
        h('section', { class: 'cp-section' },
          h('div', { class: 'cp-section-head' },
            h('h4', null, t('cpRecipesBuiltInHeading'))),
          h('div', { class: 'cp-list' }, builtIns.map((r) => renderRecipeCard(r, busy)))),
        h('section', { class: 'cp-section' },
          h('div', { class: 'cp-section-head' },
            h('h4', null, t('cpRecipesCustomHeading'))),
          customs.length === 0
            ? h('p', { class: 'dialog-hint' }, t('cpRecipesCustomEmpty'))
            : h('div', { class: 'cp-list' }, customs.map((r) => renderRecipeCard(r, busy)))));
    },
  };
}
