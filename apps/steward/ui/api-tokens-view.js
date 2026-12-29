import { settingsGroup } from './ui-helpers.js';
// ADR-0018 Decision 1 & 5: Pure h() DOM renderer for Settings → Security scoped Owner API tokens,
// including the one-click "Automation token" preset (`read:status` + `write:control`, 90 days) and
// one-time plaintext reveal banner. Zero HTML sinks.
import { h } from './dom.js';
import { t } from './i18n.js';

export const API_TOKEN_SCOPE_LIST = [
  'read:status',
  'write:control',
  'write:approvals',
  'write:conversations',
];

export const API_TOKENS_I18N_KEYS = [
  'apiTokensTitle',
  'apiTokensHelp',
  'apiTokensEmpty',
  'apiTokensAutomationBtn',
  'apiTokensAutomationHint',
  'apiTokensCreatingBtn',
  'apiTokensRevealTitle',
  'apiTokensRevealHint',
  'apiTokensCopyBtn',
  'apiTokensCopiedToast',
  'apiTokensCopyFailed',
  'apiTokensDismissBtn',
  'apiTokensFormSummary',
  'apiTokensLabelField',
  'apiTokensLabelPlaceholder',
  'apiTokensScopesField',
  'apiTokensExpiryField',
  'apiTokensExpiry30',
  'apiTokensExpiry90',
  'apiTokensExpiry365',
  'apiTokensExpiryNever',
  'apiTokensCreateBtn',
  'apiTokensRevokeBtn',
  'apiTokensRevokeConfirm',
  'apiTokensRevokeConfirmYes',
  'apiTokensRevokeConfirmNo',
  'apiTokensShowInactiveBtn',
  'apiTokensHideInactiveBtn',
  'apiTokensRevokedAtMeta',
  'apiTokensStatusActive',
  'apiTokensStatusRevoked',
  'apiTokensStatusExpired',
  'apiTokensMeta',
  'apiTokensNeverUsed',
  'apiTokensNoExpiry',
  'apiTokensCreatedToast',
  'apiTokensCreateFailed',
  'apiTokensInvalidLabel',
  'apiTokensInvalidScopes',
  'apiTokensInvalidExpiry',
  'apiTokensRevokedToast',
  'apiTokensRevokeFailed',
  'apiTokensLoadFailed',
  'apiTokenScope_read_status',
  'apiTokenScope_write_control',
  'apiTokenScope_write_approvals',
  'apiTokenScope_write_conversations',
];

export function scopeI18nKey(scope) {
  return `apiTokenScope_${String(scope).replace(':', '_')}`;
}

export function renderApiTokensPanel({
  tokens = [],
  revealed = null,
  busy = false,
  draft = null,
  confirmRevokeId = null,
  showInactive = false,
  loadError = false,
  onDraftChange = null,
  formatAgo = (ts) => new Date(ts).toLocaleString(),
  formatDate = (ts) => new Date(ts).toLocaleDateString(),
}) {
  const activeDraft = {
    open: Boolean(draft?.open),
    label: typeof draft?.label === 'string' ? draft.label : '',
    scopes: Array.isArray(draft?.scopes) ? draft.scopes : ['read:status'],
    expiresInDays: typeof draft?.expiresInDays === 'string' ? draft.expiresInDays : '90',
  };
  const selectedScopes = new Set(activeDraft.scopes);
  const activeTokens = tokens.filter((tok) => tok.active);
  const inactiveTokens = tokens.filter((tok) => !tok.active);
  const visibleTokens = showInactive ? [...activeTokens, ...inactiveTokens] : activeTokens;

  const tokenRow = (tok) => {
    const statusKey = tok.revokedAt
      ? 'apiTokensStatusRevoked'
      : tok.active
        ? 'apiTokensStatusActive'
        : 'apiTokensStatusExpired';
    const lastUsedText = tok.lastUsedAt
      ? `${formatAgo(tok.lastUsedAt)}${tok.lastUsedIp ? ` (${tok.lastUsedIp})` : ''}`
      : t('apiTokensNeverUsed');
    const expiryText = tok.expiresAt ? formatDate(tok.expiresAt) : t('apiTokensNoExpiry');
    const statusBadgeTone = tok.revokedAt ? ' danger' : tok.active ? ' ok' : ' warn';
    const confirming = confirmRevokeId === tok.tokenId;
    return h(
      'div',
      { class: 'passkey-row api-token-row', dataset: { tokenId: tok.tokenId } },
      h(
        'div',
        null,
        h(
          'strong',
          null,
          tok.label,
          h('span', { class: `badge api-token-status${statusBadgeTone}` }, t(statusKey)),
        ),
        h(
          'div',
          { class: 'api-token-scopes' },
          h('code', { class: 'api-token-prefix' }, `${tok.tokenPrefix}…`),
          ...(tok.scopes ?? []).map((sc) => h('span', { class: 'badge' }, sc)),
        ),
        h(
          'p',
          { class: 'dialog-hint' },
          tok.revokedAt
            ? t('apiTokensRevokedAtMeta', { revokedAt: formatDate(tok.revokedAt), lastUsed: lastUsedText })
            : t('apiTokensMeta', { lastUsed: lastUsedText, expires: expiryText }),
        ),
      ),
      tok.revokedAt
        ? null
        : confirming
          ? h(
              'div',
              { class: 'dialog-actions' },
              h('span', { class: 'dialog-hint' }, t('apiTokensRevokeConfirm')),
              h(
                'button',
                {
                  type: 'button',
                  class: 'button danger',
                  disabled: busy ? true : null,
                  dataset: {
                    action: 'api-token-revoke-confirm',
                    token: tok.tokenId,
                    focus: `api-token-revoke-yes:${tok.tokenId}`,
                  },
                },
                t('apiTokensRevokeConfirmYes'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: 'button quiet',
                  disabled: busy ? true : null,
                  dataset: {
                    action: 'api-token-revoke-cancel',
                    token: tok.tokenId,
                    focus: `api-token-revoke-no:${tok.tokenId}`,
                  },
                },
                t('apiTokensRevokeConfirmNo'),
              ),
            )
          : h(
              'div',
              { class: 'dialog-actions' },
              h(
                'button',
                {
                  type: 'button',
                  class: 'button danger',
                  disabled: busy ? true : null,
                  dataset: {
                    action: 'api-token-revoke',
                    token: tok.tokenId,
                    focus: `api-token-revoke:${tok.tokenId}`,
                  },
                },
                t('apiTokensRevokeBtn'),
              ),
            ),
    );
  };

  return settingsGroup('tokens', t('apiTokensTitle', { count: activeTokens.length }), '', h(
    'div',
    { class: 'api-tokens-panel' },
    h(
      'div',
      { class: 'sessions-header' },
      h(
        'div',
        null,
        h('p', { class: 'dialog-hint' }, t('apiTokensHelp')),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'button primary',
          disabled: busy || !!revealed,
          dataset: { action: 'api-token-create-automation', focus: 'api-token-create-automation' },
        },
        busy ? t('apiTokensCreatingBtn') : t('apiTokensAutomationBtn'),
      ),
    ),
    h('p', { class: 'dialog-hint' }, t('apiTokensAutomationHint')),
    loadError ? h('p', { class: 'dialog-hint' }, t('apiTokensLoadFailed')) : null,
    revealed
      ? h(
          'div',
          { class: 'api-token-reveal', role: 'status', 'aria-live': 'polite' },
          h('strong', null, t('apiTokensRevealTitle', { label: revealed.label })),
          h('p', { class: 'dialog-hint' }, t('apiTokensRevealHint')),
          h('code', { class: 'pairing-command api-token-secret' }, revealed.token),
          h(
            'div',
            { class: 'dialog-actions' },
            h(
              'button',
              { type: 'button', class: 'button primary', dataset: { action: 'api-token-copy', focus: 'api-token-copy' } },
              t('apiTokensCopyBtn'),
            ),
            h(
              'button',
              { type: 'button', class: 'button quiet', dataset: { action: 'api-token-dismiss', focus: 'api-token-dismiss' } },
              t('apiTokensDismissBtn'),
            ),
          ),
        )
      : null,
    visibleTokens.length > 0
      ? h('div', { class: 'api-token-list' }, visibleTokens.map(tokenRow))
      : !loadError
        ? h('p', { class: 'dialog-hint' }, t('apiTokensEmpty'))
        : null,
    inactiveTokens.length > 0
      ? h(
          'button',
          {
            type: 'button',
            class: 'button quiet',
            dataset: { action: 'api-token-toggle-inactive', focus: 'api-token-toggle-inactive' },
          },
          showInactive
            ? t('apiTokensHideInactiveBtn', { count: inactiveTokens.length })
            : t('apiTokensShowInactiveBtn', { count: inactiveTokens.length }),
        )
      : null,
    h(
      'details',
      {
        class: 'api-token-custom',
        open: activeDraft.open ? true : null,
        ontoggle: (event) => {
          onDraftChange?.({ open: Boolean(event.currentTarget?.open) });
        },
      },
      h('summary', { dataset: { focus: 'api-token-form-summary' } }, t('apiTokensFormSummary')),
      h(
        'form',
        { id: 'api-token-form', class: 'model-form' },
        h('label', { for: 'api-token-label' }, t('apiTokensLabelField')),
        h('input', {
          id: 'api-token-label',
          name: 'label',
          type: 'text',
          maxlength: '80',
          required: true,
          autocomplete: 'off',
          value: activeDraft.label,
          placeholder: t('apiTokensLabelPlaceholder'),
          disabled: busy ? true : null,
          oninput: (event) => {
            const label = String(event.currentTarget?.value ?? '');
            onDraftChange?.((prev) => ({ ...(prev ?? activeDraft), label }));
          },
        }),
        h('label', null, t('apiTokensScopesField')),
        h(
          'div',
          { class: 'api-token-scope-checks' },
          API_TOKEN_SCOPE_LIST.map((scope) =>
            h(
              'label',
              { class: 'api-token-scope-option' },
              h('input', {
                type: 'checkbox',
                name: 'scope',
                value: scope,
                dataset: { focus: `api-token-scope:${scope}` },
                checked: selectedScopes.has(scope) ? true : null,
                disabled: busy ? true : null,
                onchange: (event) => {
                  const checked = Boolean(event.currentTarget?.checked);
                  onDraftChange?.((prev) => {
                    const base = prev ?? activeDraft;
                    const next = new Set(Array.isArray(base.scopes) ? base.scopes : activeDraft.scopes);
                    if (checked) next.add(scope);
                    else next.delete(scope);
                    return { ...base, scopes: [...next] };
                  });
                },
              }),
              h('span', null, `${scope} — ${t(scopeI18nKey(scope))}`),
            ),
          ),
        ),
        h('label', { for: 'api-token-expiry' }, t('apiTokensExpiryField')),
        h(
          'select',
          {
            id: 'api-token-expiry',
            name: 'expiresInDays',
            disabled: busy ? true : null,
            onchange: (event) => {
              const expiresInDays = String(event.currentTarget?.value ?? '90');
              onDraftChange?.((prev) => ({ ...(prev ?? activeDraft), expiresInDays }));
            },
          },
          h('option', { value: '30', selected: activeDraft.expiresInDays === '30' ? true : null }, t('apiTokensExpiry30')),
          h('option', { value: '90', selected: activeDraft.expiresInDays === '90' ? true : null }, t('apiTokensExpiry90')),
          h('option', { value: '365', selected: activeDraft.expiresInDays === '365' ? true : null }, t('apiTokensExpiry365')),
          h('option', { value: 'never', selected: activeDraft.expiresInDays === 'never' ? true : null }, t('apiTokensExpiryNever')),
        ),
        h(
          'button',
          { type: 'submit', class: 'button', disabled: busy || !!revealed, dataset: { focus: 'api-token-submit' } },
          busy ? t('apiTokensCreatingBtn') : t('apiTokensCreateBtn'),
        ),
      ),
    ),
  ), { error: loadError || !!revealed });
}
