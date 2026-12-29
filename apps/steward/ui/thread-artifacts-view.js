import { h, icon } from './dom.js';
import { formatClock } from './format.js';
import { localeTag, t } from './i18n.js';
import { isHtmlArtifactKind } from './artifact-frame.js';
import { artifactDisplayName, isShareableArtifactKind } from './artifact-share-view.js';

export { artifactDisplayName };

export function groupThreadArtifacts(list) {
  const groups = new Map();
  for (const art of list) {
    const key = art.kind === 'blueprint'
      ? 'blueprint:' + (art.metadata?.blueprintSource || 'legacy')
      : 'artifact:' + art.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(art);
  }
  return Array.from(groups, ([key, versions]) => {
    // Stable sort after reversing makes the last received version win ties.
    const [latest, ...history] = versions.reverse().sort((a, b) => b.createdAt - a.createdAt);
    return { key, latest, history };
  });
}

function evidenceBadges(meta) {
  if (!meta) return null;
  const badges = [];
  if (meta.relKeys?.length) badges.push(h('span', { class: 'badge ok' }, t('artifactShotsCount', { count: meta.relKeys.length })));
  if (Array.isArray(meta.omitted) && meta.omitted.length) {
    const title = meta.omitted.map(o => `${o.path ?? ''} (${o.reason ?? ''})`).join('\n');
    badges.push(h('span', { class: 'badge warn', title }, t('artifactOmittedCount', { count: meta.omitted.length })));
  }
  if (Array.isArray(meta.missing) && meta.missing.length) {
    badges.push(h('span', { class: 'badge warn', title: meta.missing.join('\n') }, t('artifactMissingCount', { count: meta.missing.length })));
  }
  return badges.length ? h('div', { class: 'artifact-meta-pills' }, badges) : null;
}

export function threadArtifactsSection(thread, { artifacts, expanded, shares, frames }) {
  const list = thread.artifacts ?? [];
  if (!list.length) return null;
  const day = new Intl.DateTimeFormat(localeTag(), { month: 'short', day: 'numeric' });

  function version(art) {
    const entry = artifacts.get(art.id);
    const open = Boolean(entry?.open);
    const html = isHtmlArtifactKind(art.kind);
    const kb = Math.max(0.1, art.byteLength / 1024).toFixed(1);
    const actions = [
      h('button', {
        type: 'button', class: 'button artifact-preview', 'aria-expanded': String(open),
        dataset: { action: 'toggle-artifact', artifact: art.id, artifactKind: art.kind, focus: 'art-view:' + art.id },
      }, t(open ? 'artifactHideBtn' : 'artifactViewBtn')),
    ];
    if (!html) actions.push(h('button', {
      type: 'button', class: 'button artifact-copy',
      dataset: { action: 'copy-artifact', artifact: art.id, focus: 'art-copy:' + art.id },
    }, t('cpSkillCopy')));
    if (isShareableArtifactKind(art.kind)) actions.push(h('button', {
      type: 'button', class: 'button quiet',
      dataset: { action: 'open-artifact-share', artifact: art.id, focus: 'art-share:' + art.id },
    }, t('artifactShareBtn')));
    return [
      h('div', { class: 'artifact-meta' }, `${day.format(art.createdAt)} ${formatClock(art.createdAt)} · ${kb}\u00a0KB`),
      h('p', { class: 'artifact-summary' }, art.summary),
      html ? evidenceBadges(art.metadata) : null,
      h('div', { class: 'artifact-actions artifact-actions-' + actions.length }, actions),
      !open ? null : html
        ? frames.renderSandboxedFrameBox({ h, icon, artifactId: art.id, title: art.summary || artifactDisplayName(art) })
        : entry.loading || entry.error
          ? h('p', { class: 'muted-copy' }, t(entry.loading ? 'cpLoading' : 'cpLoadFailed'))
          : h('pre', { class: 'artifact-content' }, entry.content ?? ''),
    ];
  }

  return h('section', { class: 'context-section thread-artifacts' },
    h('h3', { class: 'section-title' }, t('inspectorArtifacts')),
    h('p', { class: 'artifact-counts' }, t('resumeArtifacts', { count: list.length }),
      ' · ', t('inspectorShares', { count: shares })),
    groupThreadArtifacts(list).map(({ key, latest, history }) => {
      const group = thread.id + ':' + key;
      const visible = expanded.has(group);
      const name = artifactDisplayName(latest);
      return h('article', { class: 'artifact-card' },
        h('header', { class: 'artifact-title' }, icon(latest.kind === 'patch' ? 'diff' : 'layers'),
          h('strong', { title: name }, name),
          history.length ? h('span', { class: 'artifact-latest' }, t('artifactLatest')) : null),
        version(latest),
        history.length ? h('button', {
          type: 'button', class: 'artifact-history', 'aria-expanded': String(visible),
          dataset: { action: 'toggle-artifact-history', group, focus: 'history:' + group },
        }, visible ? '▾ ' : '▸ ', t('artifactHistory', { count: history.length })) : null,
        visible ? history.map(art => h('div', { class: 'artifact-previous' }, version(art))) : null);
    }));
}
