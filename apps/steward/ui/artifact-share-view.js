import { settingsGroup } from './ui-helpers.js';
import { maskEditor } from './share-redaction-editor.js';
import { feedbackInbox } from './feedback-inbox-view.js';
// ADR-0019 Decisions 1, 2 & 4: Pure h() DOM renderer for per-artifact read-only share modal
// (TTL, flagged-redaction preview confirmation, copy/revoke) and Settings Auto-Share panel.
// Zero HTML sinks.
import { h } from './dom.js';
import { t } from './i18n.js';
import { ARTIFACT_KIND_KEYS } from './model.js';

export const SHAREABLE_ARTIFACT_KINDS = [
  'blueprint',
  'diagnosis',
  'review_verdict',
  'html_report',
  'html_decision',
];

export const SHARE_TTL_OPTIONS = ['1h', '24h', '7d', '30d'];
export const AUTO_SHARE_TARGET_OPTIONS = ['pr_comment', 'outbound_webhook'];

export function isShareableArtifactKind(kind) {
  return SHAREABLE_ARTIFACT_KINDS.includes(kind);
}

const FINDING_CATEGORY_I18N_KEYS = {
  pem_private_key: 'artifactShareFinding_pem_private_key',
  provider_token: 'artifactShareFinding_provider_token',
  auth_header: 'artifactShareFinding_auth_header',
  url_credentials: 'artifactShareFinding_url_credentials',
  embedded_image: 'artifactShareEmbeddedImage',
  high_entropy_assignment: 'artifactShareFinding_high_entropy_assignment',
};

export function artifactDisplayName(art) {
  const { kind, metadata } = art;
  if (kind === 'blueprint') {
    if (metadata?.blueprintSource === 'research') return t('artifactKindResearch');
    if (metadata?.blueprintSource !== 'architect') return t('artifactKindLegacy');
  }
  const key = ARTIFACT_KIND_KEYS[kind];
  return key ? t(key) : kind;
}

function labelForFindingCategory(category) {
  const key = FINDING_CATEGORY_I18N_KEYS[category];
  return key ? t(key) : t('artifactShareFinding_generic');
}

export const ARTIFACT_SHARE_I18N_KEYS = [
  'artifactShareBtn',
  'artifactShareDialogTitle',
  'artifactShareDialogHelp',
  'artifactShareTtlField',
  'artifactShareTtl_1h',
  'artifactShareTtl_24h',
  'artifactShareTtl_7d',
  'artifactShareTtl_30d',
  'artifactShareTitleField',
  'artifactShareTitlePlaceholder',
  'artifactSharePixelWarning',
  'artifactShareEmbeddedImage',
  'artifactShareIncludeAssets',
  'artifactShareCreateBtn',
  'artifactShareCreatingBtn',
  'artifactShareCreatedToast',
  'artifactShareCreateFailed',
  'artifactShareCopyBtn',
  'artifactShareCopiedToast',
  'artifactShareCopyFailed',
  'artifactShareRevokeBtn',
  'artifactShareRevokeConfirm',
  'artifactShareRevokeConfirmYes',
  'artifactShareRevokeConfirmNo',
  'artifactShareRevokedToast',
  'artifactShareRevokeFailed',
  'artifactShareFlaggedTitle',
  'artifactShareFlaggedHelp',
  'artifactShareFlaggedReauthHint',
  'artifactShareConfirmRedactedBtn',
  'artifactShareFinding_pem_private_key',
  'artifactShareFinding_provider_token',
  'artifactShareFinding_auth_header',
  'artifactShareFinding_url_credentials',
  'artifactShareFinding_high_entropy_assignment',
  'artifactShareFinding_generic',
  'artifactShareListHeading',
  'artifactShareEmpty',
  'artifactShareLoading',
  'artifactShareLoadFailed',
  'artifactShareRetryBtn',
  'artifactShareOriginOwner',
  'artifactShareOriginAuto',
  'artifactShareStatusActive',
  'artifactShareStatusRevoked',
  'artifactShareStatusExpired',
  'artifactShareMeta',
  'artifactShareMetaWithLastView',
  'artifactShareViewThrottleTip',
  'autoShareTitle',
  'autoShareHelp',
  'autoShareEnableLabel',
  'autoShareKindsField',
  'autoShareTargetsField',
  'autoShareTarget_pr_comment',
  'autoShareTarget_outbound_webhook',
  'autoShareSaveBtn',
  'autoShareSavingBtn',
  'autoShareSavedToast',
  'autoShareSaveFailed',
  'autoShareRequiresKindAndTarget',
  'autoShareLoadFailed',
  'autoShareActiveCap',
  'artifactShareShowAllBtn',
  'artifactShareShowLessBtn',
];

function shareRow(share, { busy, confirmRevokeId, formatDate, formatAgo }) {
  const statusKey = share.revokedAt
    ? 'artifactShareStatusRevoked'
    : share.active
      ? 'artifactShareStatusActive'
      : 'artifactShareStatusExpired';
  const statusTone = share.revokedAt ? ' danger' : share.active ? ' ok' : ' warn';
  const originKey = share.origin === 'auto' ? 'artifactShareOriginAuto' : 'artifactShareOriginOwner';
  const confirming = confirmRevokeId === share.shareId;
  const metaText = share.lastViewedAt
    ? t('artifactShareMetaWithLastView', {
        views: String(share.viewCount ?? 0),
        lastViewed: formatAgo ? formatAgo(share.lastViewedAt) : formatDate(share.lastViewedAt),
        expires: formatDate(share.expiresAt),
      })
    : t('artifactShareMeta', {
        views: String(share.viewCount ?? 0),
        expires: formatDate(share.expiresAt),
      });
  return h(
    'div',
    { class: 'passkey-row artifact-share-row', dataset: { shareId: share.shareId } },
    h(
      'div',
      null,
      h(
        'strong',
        null,
        share.title || share.artifactId,
        h('span', { class: `badge api-token-status${statusTone}` }, t(statusKey)),
        h('span', { class: 'badge api-token-status' }, t(originKey)),
      ),
      share.url && share.active
        ? h('code', { class: 'pairing-command artifact-share-url', dataset: { shareUrlBox: share.shareId } }, share.url)
        : null,
      h(
        'p',
        { class: 'dialog-hint', title: t('artifactShareViewThrottleTip') },
        metaText,
      ),
    ),
    h(
      'div',
      { class: 'dialog-actions' },
      share.url && share.active
        ? h(
            'button',
            {
              type: 'button',
              class: 'button quiet',
              disabled: busy ? true : null,
              dataset: { action: 'artifact-share-copy', url: share.url, share: share.shareId, focus: `share-copy:${share.shareId}` },
            },
            t('artifactShareCopyBtn'),
          )
        : null,
      share.revokedAt
        ? null
        : confirming
          ? [
              h('span', { class: 'dialog-hint' }, t('artifactShareRevokeConfirm')),
              h(
                'button',
                {
                  type: 'button',
                  class: 'button danger',
                  disabled: busy ? true : null,
                  dataset: { action: 'artifact-share-revoke-confirm', share: share.shareId, focus: `share-revoke-yes:${share.shareId}` },
                },
                t('artifactShareRevokeConfirmYes'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: 'button quiet',
                  disabled: busy ? true : null,
                  dataset: { action: 'artifact-share-revoke-cancel', share: share.shareId, focus: `share-revoke-no:${share.shareId}` },
                },
                t('artifactShareRevokeConfirmNo'),
              ),
            ]
          : h(
              'button',
              {
                type: 'button',
                class: 'button danger',
                disabled: busy ? true : null,
                dataset: { action: 'artifact-share-revoke', share: share.shareId, focus: `share-revoke:${share.shareId}` },
              },
              t('artifactShareRevokeBtn'),
            ),
    ),
  );
}

export function renderArtifactShareDialog({
  artifact, request, inboxes = new Map(),
  shares = [],
  loading = false,
  loadError = false,
  draft = null,
  flagged = null,
  busy = false,
  confirmRevokeId = null,
  showAllShares = false,
  onDraftChange = null,
  formatDate = (ts) => new Date(ts).toLocaleDateString(),
  formatAgo = (ts) => new Date(ts).toLocaleString(),
}) {
  const isHtml = artifact?.kind === 'html_report' || artifact?.kind === 'html_decision';
  const activeDraft = {
    ttl: typeof draft?.ttl === 'string' ? draft.ttl : '7d',
    titleOverride: typeof draft?.titleOverride === 'string' ? draft.titleOverride : '',
    includeAssets: draft?.includeAssets === true,
  };
  const copies = {...draft?.copies};
  const excluded = new Set(draft?.excludedRelKeys ?? []);
  const findingSummary = Array.isArray(flagged?.findings)
    ? flagged.findings.map((f) => `${labelForFindingCategory(f.category)} × ${f.count}`).join(', ')
    : '';
  const findingsLabel = findingSummary || t('artifactShareFinding_generic');

  const sortedShares = [...shares].sort(
    (a, b) => (Number(Boolean(b.active)) - Number(Boolean(a.active))) || ((b.createdAt ?? 0) - (a.createdAt ?? 0)),
  );
  const visibleShares = showAllShares ? sortedShares : sortedShares.slice(0, 12);

  return h(
    'div',
    { class: 'artifact-share-dialog' },
    artifact?.kind ? h('strong', null, artifactDisplayName(artifact)) : null,
    h('p', { class: 'dialog-copy' }, t('artifactShareDialogHelp')),
    h('p', { class: 'share-boundary' }, t('shareBoundary')),
    h(
      'form',
      { id: 'artifact-share-form', class: 'model-form' },
      h('label', { for: 'artifact-share-ttl' }, t('artifactShareTtlField')),
      h(
        'select',
        {
          id: 'artifact-share-ttl',
          name: 'ttl',
          disabled: busy ? true : null,
          onchange: (ev) => onDraftChange?.({ ttl: String(ev.currentTarget?.value ?? '7d') }),
        },
        SHARE_TTL_OPTIONS.map((ttl) =>
          h(
            'option',
            { value: ttl, selected: activeDraft.ttl === ttl ? true : null },
            t(`artifactShareTtl_${ttl}`),
          ),
        ),
      ),
      h('label', { for: 'artifact-share-title' }, t('artifactShareTitleField')),
      h('input', {
        id: 'artifact-share-title',
        name: 'titleOverride',
        type: 'text',
        maxlength: '120',
        autocomplete: 'off',
        value: activeDraft.titleOverride,
        placeholder: artifact?.summary || t('artifactShareTitlePlaceholder'),
        disabled: busy ? true : null,
        oninput: (ev) => onDraftChange?.({ titleOverride: String(ev.currentTarget?.value ?? '') }),
      }),
      isHtml ? h('p', { class: 'dialog-hint', role: 'note' }, t('artifactSharePixelWarning')) : null,
      artifact?.embeddedImages ? h('p', { role: 'alert' }, t('artifactShareEmbeddedImage')) : null,
      isHtml
        ? h(
            'label',
            { class: 'api-token-scope-option' },
            h('input', {
              type: 'checkbox',
              name: 'includeAssets',
              dataset: { focus: 'share-include-assets' },
              checked: activeDraft.includeAssets ? true : null,
              disabled: busy || loading || loadError || !artifact?.images?.length ? true : null,
              onchange: (ev) => onDraftChange?.({ includeAssets: Boolean(ev.currentTarget?.checked) }),
            }),
            h('span', null, t('artifactShareIncludeAssets')),
          )
        : null,
      isHtml ? (artifact.images ?? []).map(({ relKey, caption, byteLength, sha256 }) =>
        h('div', null, h('label', { class: 'api-token-scope-option' },
          h('input', {
            type: 'checkbox', name: 'image', value: relKey,
            disabled: busy || !activeDraft.includeAssets ? true : null,
            checked: activeDraft.includeAssets && !excluded.has(relKey) ? true : null,
            onchange: ev => {
              if (ev.currentTarget.checked) excluded.delete(relKey);
              else excluded.add(relKey);
              onDraftChange?.({ excludedRelKeys: [...excluded] });
            },
          }),
          h('span', null, [relKey, caption, byteLength + ' B'].filter(Boolean).join(' · ')),
        ),activeDraft.includeAssets && !excluded.has(relKey) && sha256 ?
          maskEditor(artifact.id,relKey,sha256,copies,busy,onDraftChange) : null)) : null,
      h(
        'button',
        { type: 'submit', class: 'button primary', disabled: busy ? true : null, dataset: { focus: 'share-create-submit' } },
        busy ? t('artifactShareCreatingBtn') : t('artifactShareCreateBtn'),
      ),
    ),
    flagged
      ? h(
          'div',
          { class: 'api-token-reveal artifact-share-flagged', role: 'alert' },
          h('strong', null, t('artifactShareFlaggedTitle')),
          h('p', { class: 'dialog-hint' }, t('artifactShareFlaggedHelp', { findings: findingsLabel })),
          flagged.requiresReauth
            ? h('p', { class: 'dialog-hint' }, t('artifactShareFlaggedReauthHint'))
            : null,
          h('pre', { class: 'diff-patch artifact-share-preview' }, flagged.preview || ''),
          h(
            'div',
            { class: 'dialog-actions' },
            h(
              'button',
              {
                type: 'button',
                class: 'button primary',
                disabled: busy ? true : null,
                dataset: { action: 'artifact-share-confirm-flagged', focus: 'share-confirm-flagged' },
              },
              t('artifactShareConfirmRedactedBtn'),
            ),
          ),
        )
      : null,
    h(
      'div',
      { class: 'sessions-panel' },
      h('h3', null, t('artifactShareListHeading', { count: sortedShares.length })),
      loading
        ? h('p', { class: 'dialog-hint' }, t('artifactShareLoading'))
        : loadError
          ? h(
              'div',
              { class: 'dialog-actions' },
              h('span', { class: 'dialog-hint' }, t('artifactShareLoadFailed')),
              h(
                'button',
                {
                  type: 'button',
                  class: 'button quiet',
                  dataset: { action: 'artifact-share-retry-load', focus: 'share-retry-load' },
                },
                t('artifactShareRetryBtn'),
              ),
            )
          : sortedShares.length > 0
            ? [
                visibleShares.map(s=>[shareRow(s,{busy,confirmRevokeId,formatDate,formatAgo}),request ? feedbackInbox(s, request, inboxes) : null]),
                sortedShares.length > 12
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'link-btn artifact-share-toggle-all',
                        dataset: { action: 'artifact-share-modal-toggle-all', focus: 'share-modal-toggle-all' },
                      },
                      showAllShares
                        ? t('artifactShareShowLessBtn')
                        : t('artifactShareShowAllBtn', { count: sortedShares.length }),
                    )
                  : null,
              ]
            : h('p', { class: 'dialog-hint' }, t('artifactShareEmpty')),
    ),
  );
}

export function renderAutoShareSettingsPanel({
  request, inboxes = new Map(),
  policy,
  draft = null,
  shares = [],
  activeAutoCount = 0,
  maxAutoActive = 20,
  busy = false,
  confirmRevokeId = null,
  loadError = false,
  showAllShares = false,
  onDraftChange = null,
  formatDate = (ts) => new Date(ts).toLocaleDateString(),
  formatAgo = (ts) => new Date(ts).toLocaleString(),
}) {
  const base = policy ?? {
    enabled: false,
    kinds: ['html_report', 'review_verdict'],
    ttl: '7d',
    targets: ['pr_comment', 'outbound_webhook'],
  };
  const effective = {
    enabled: typeof draft?.enabled === 'boolean' ? draft.enabled : Boolean(base.enabled),
    kinds: Array.isArray(draft?.kinds) ? draft.kinds : (base.kinds ?? ['html_report', 'review_verdict']),
    ttl: typeof draft?.ttl === 'string' ? draft.ttl : (base.ttl ?? '7d'),
    targets: Array.isArray(draft?.targets) ? draft.targets : (base.targets ?? ['pr_comment', 'outbound_webhook']),
  };
  const selectedKinds = new Set(effective.kinds);
  const selectedTargets = new Set(effective.targets);
  const updateDraft = (updater) => {
    if (typeof updater === 'function') {
      onDraftChange?.((prev) => updater(prev ?? effective));
    } else {
      onDraftChange?.((prev) => ({ ...(prev ?? effective), ...updater }));
    }
  };

  // Sort active shares first (newest first) so active links occupying the 20-auto cap are always visible.
  const sortedShares = [...shares].sort(
    (a, b) => (Number(Boolean(b.active)) - Number(Boolean(a.active))) || ((b.createdAt ?? 0) - (a.createdAt ?? 0)),
  );
  const visibleShares = showAllShares ? sortedShares : sortedShares.slice(0, 12);

  const risk = h('p', { class: 'share-risk', role: 'status',
    hidden: !effective.enabled || !selectedTargets.has('pr_comment') }, t('autoShareRisk'));
  function showRisk(event) {
    const form = event.currentTarget;
    risk.hidden = !form.elements.enabled.checked || !form.querySelector('[value="pr_comment"]').checked;
  }
  return h('div', { class: 'auto-share-panel' },
    settingsGroup('auto-share', t('autoShareTitle'), [
      t(base.enabled ? 'uiEnabled' : 'uiDisabled'), ' · ', t('autoShareActiveCap', { used: activeAutoCount, max: maxAutoActive }),
    ], [
    h('p', { class: 'dialog-hint' }, t('autoShareHelp')),
    loadError ? h('p', { class: 'dialog-hint' }, t('autoShareLoadFailed')) : null,
    h(
      'form',
      { id: 'auto-share-form', class: 'model-form', onchange: showRisk },
      h(
        'label',
        { class: 'api-token-scope-option' },
        h('input', {
          type: 'checkbox',
          name: 'enabled',
          dataset: { focus: 'auto-share-enabled' },
          checked: effective.enabled ? true : null,
          disabled: busy ? true : null,
          onchange: (ev) => updateDraft({ enabled: Boolean(ev.currentTarget?.checked) }),
        }),
        h('span', null, t('autoShareEnableLabel')),
      ),
      h('label', null, t('autoShareKindsField')),
      h(
        'div',
        { class: 'api-token-scope-checks' },
        SHAREABLE_ARTIFACT_KINDS.map((kind) =>
          h(
            'label',
            { class: 'api-token-scope-option' },
            h('input', {
              type: 'checkbox',
              name: 'kind',
              value: kind,
              dataset: { focus: `auto-share-kind:${kind}` },
              checked: selectedKinds.has(kind) ? true : null,
              disabled: busy ? true : null,
              onchange: (ev) => {
                const checked = Boolean(ev.currentTarget?.checked);
                updateDraft((prev) => {
                  const next = new Set(Array.isArray(prev.kinds) ? prev.kinds : effective.kinds);
                  if (checked) next.add(kind);
                  else next.delete(kind);
                  return { ...prev, kinds: [...next] };
                });
              },
            }),
            h('span', null, t(ARTIFACT_KIND_KEYS[kind])),
          ),
        ),
      ),
      h('label', { for: 'auto-share-ttl' }, t('artifactShareTtlField')),
      h(
        'select',
        {
          id: 'auto-share-ttl',
          name: 'ttl',
          disabled: busy ? true : null,
          onchange: (ev) => updateDraft({ ttl: String(ev.currentTarget?.value ?? '7d') }),
        },
        SHARE_TTL_OPTIONS.map((ttl) =>
          h(
            'option',
            { value: ttl, selected: effective.ttl === ttl ? true : null },
            t(`artifactShareTtl_${ttl}`),
          ),
        ),
      ),
      h('label', null, t('autoShareTargetsField')),
      h(
        'div',
        { class: 'api-token-scope-checks' },
        AUTO_SHARE_TARGET_OPTIONS.map((target) =>
          h(
            'label',
            { class: 'api-token-scope-option' },
            h('input', {
              type: 'checkbox',
              name: 'target',
              value: target,
              dataset: { focus: `auto-share-target:${target}` },
              checked: selectedTargets.has(target) ? true : null,
              disabled: busy ? true : null,
              onchange: (ev) => {
                const checked = Boolean(ev.currentTarget?.checked);
                updateDraft((prev) => {
                  const next = new Set(Array.isArray(prev.targets) ? prev.targets : effective.targets);
                  if (checked) next.add(target);
                  else next.delete(target);
                  return { ...prev, targets: [...next] };
                });
              },
            }),
            h('span', null, t(`autoShareTarget_${target}`)),
          ),
        ),
      ),
      risk,
      h(
        'button',
        { type: 'submit', class: 'button', disabled: busy ? true : null, dataset: { focus: 'auto-share-save' } },
        busy ? t('autoShareSavingBtn') : t('autoShareSaveBtn'),
      ),
    ),
    ], { error: loadError }),
    settingsGroup('share-links', t('artifactShareListHeading', { count: sortedShares.length }),
      t('activeLinks', { count: sortedShares.filter(share => share.active).length }),
      sortedShares.length > 0 ? h('div', { class: 'artifact-share-list' },
          visibleShares.map(s=>[shareRow(s,{busy,confirmRevokeId,formatDate,formatAgo}),request ? feedbackInbox(s, request, inboxes) : null]),
          sortedShares.length > 12
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'link-btn artifact-share-toggle-all',
                  dataset: { action: 'artifact-share-toggle-all', focus: 'auto-share-toggle-all' },
                },
                showAllShares
                  ? t('artifactShareShowLessBtn')
                  : t('artifactShareShowAllBtn', { count: sortedShares.length }),
              )
            : null,
        )
      : t('noLinks')),
  );
}
