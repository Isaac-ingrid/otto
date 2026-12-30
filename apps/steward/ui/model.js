// Derived views over the workspace snapshot (see workspace.ts for its shape). Pure functions,
// no DOM: the controller asks these what to draw, and tests exercise them directly.

import { plainText } from './format.js';

export const THREAD_STATE_ORDER = ['waiting_you', 'running', 'recent', 'earlier', 'archived'];
const ACTIVE_WORKER_STATES = ['queued', 'starting', 'running', 'recovering'];

export const isActiveWorker = (worker) => ACTIVE_WORKER_STATES.includes(worker.state);

// Bound PR, quality-gate, and race decisions only accept their dedicated buttons, never a composer answer.
// Use the durable card identity so this also covers cards saved before the copy fix.
export const canAnswerCard = (card, cardId, open) =>
  open &&
  card.kind === 'question' &&
  !cardId.startsWith('prwatchapproval:') &&
  !cardId.startsWith('gate:') &&
  !cardId.startsWith('race:') &&
  !cardId.startsWith('depstale:');

export function threadMatches(thread, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (needle === '') return true;
  const haystack = [
    thread.title, thread.goal, thread.summary, thread.machine,
    thread.projectSlug ? `#${thread.projectSlug}` : null,
    thread.projectName,
    ...(thread.repos ?? []),
    ...(thread.workers ?? []).flatMap((worker) => [worker.agent, worker.profileId, worker.machine, worker.branch]),
  ];
  return haystack.filter(Boolean).join('\n').toLowerCase().includes(needle);
}

export function deletionEffects(impact) {
  const labels = { shares: 'revoke', feedback: 'feedbackLinks', downstream: 'unlink' };
  return ['messages', 'reports', 'artifacts', 'media', 'shares', 'feedback', 'feedbackItems', 'prWatches',
    'followups', 'downstream', 'questions', 'proposals', 'cleanWorktrees']
    .filter(key => impact[key] > 0).map(key => ({ key: labels[key] ?? key, count: impact[key] }));
}

export function threadActivity(thread, attention = [], busyScopes = []) {
  const waits = (thread.workflow?.waitingOn ?? []).map(item => item.kind);
  const workers = thread.workers ?? [];
  const card = attention.find(item => item.threadId === thread.id && item.kind !== 'memory' && !item.id?.startsWith('skilloffer:'));
  const decision = Boolean(card || thread.state === 'waiting_you' ||
    waits.some(kind => ['owner_question', 'owner_approval', 'race_pick'].includes(kind)) ||
    workers.some(w => w.gateStatus === 'escalated'));
  const orchestration = thread.orchestration ?? {};
  const escalated = workers.filter(w => w.gateStatus === 'escalated').length;
  const executing = thread.state === 'running' || busyScopes.includes(thread.id) || workers.some(isActiveWorker) ||
    orchestration.activeGates > escalated || orchestration.activeParallelGroups > 0 || orchestration.activeCommittees > 0;
  const external = waits.find(kind => ['pr_external', 'dependency', 'quota_cooldown', 'machine_offline', 'owner_takeover'].includes(kind));
  const latest = workers.reduce((last, w) => !last || w.createdAt > last.createdAt ? w : last, null);
  let label = workers.length ? 'sidebarReported' : 'sidebarChat';
  if (thread.archived) label = 'archived';
  else if (decision) label = waits.includes('owner_question') ||
    (card?.kind === 'question' && !waits.includes('owner_approval') && !waits.includes('race_pick') && !escalated && !card.id?.startsWith('notify:settled:'))
    ? 'sidebarAnswer' : 'sidebarConfirm';
  else if (thread.unread) label = 'sidebarNews';
  else if (external === 'machine_offline' || external === 'owner_takeover') label = 'sidebar_' + external;
  else if (executing) label = 'sidebarExecuting';
  else if (external) label = 'sidebar_' + external;
  else if (['stopped', 'cancelled'].includes(latest?.outcome)) label = 'sidebarStopped';
  return { decision, executing, external, label };
}

/** Stable within each priority. Never demote an open unread selection on its read receipt.
 * @template T
 * @param {T[]} threads
 * @param {string} query
 * @param {string | null} [projectId]
 * @param {{now?: number, attention?: object[], busyScopes?: string[], sticky?: string | null}} [options]
 * @returns {Array<{ state: string; threads: T[] }>}
 */
export function groupThreads(threads, query, projectId = null, { now = Date.now(), attention = [], busyScopes = [], sticky = null } = {}) {
  const decisions = [], unread = [], running = [], waiting = [], recent = [], earlier = [], archived = [];
  for (const thread of threads) {
    if ((projectId && thread.projectId !== projectId) || !threadMatches(thread, query)) continue;
    const { decision, executing, external } = threadActivity(thread, attention, busyScopes);
    if (thread.archived) archived.push(thread);
    else if (decision) decisions.push(thread);
    else if (thread.unread || thread.id === sticky) unread.push(thread);
    else if (executing && external !== 'machine_offline' && external !== 'owner_takeover') running.push(thread);
    else if (external) waiting.push(thread);
    else if (now - thread.lastActivityAt >= 7 * 86_400_000) earlier.push(thread);
    else recent.push(thread);
  }
  const buckets = [decisions.concat(unread), running.concat(waiting), recent, earlier, archived];
  return THREAD_STATE_ORDER.map((state, index) => ({ state, threads: buckets[index] })).filter(group => group.threads.length);
}

/**
 * Filters **Needs you** attention cards to a selected Project lens (`projectId === null` shows all).
 * @template {{ projectId?: string | null }} T
 * @param {T[]} attention
 * @param {string | null} [projectId]
 * @returns {T[]}
 */
export function filterAttentionByProject(attention, projectId = null) {
  const items = Array.isArray(attention) ? attention : [];
  if (!projectId) return items;
  return items.filter((item) => item?.projectId === projectId);
}

/** Prioritizes repositories belonging to `projectRepoIds` first while preserving relative order. */
export function prioritizeProjectRepos(repos, projectRepoIds) {
  const items = Array.isArray(repos) ? repos : [];
  const pinSet = new Set(Array.isArray(projectRepoIds) ? projectRepoIds.filter(Boolean) : []);
  if (pinSet.size === 0) return [...items];
  const preferred = [];
  const rest = [];
  for (const repo of items) {
    if (pinSet.has(repo.repoId)) preferred.push(repo);
    else rest.push(repo);
  }
  return [...preferred, ...rest];
}

/** Messages belonging to a Role, a Thread, or Home (filtered when `homeMode === 'focused'`). */
/**
 * @template {{ id: string; threadId?: string | null; roleId?: string | null; surfaceScope?: string }} T
 * @param {T[]} messages
 * @param {string | null} threadId
 * @param {'all' | 'focused'} [homeMode]
 * @param {string | null} [roleId]
 * @returns {T[]}
 */
export const messagesFor = (messages, threadId, homeMode = 'all', roleId = null) => {
  if (roleId) return messages.filter((message) => message.roleId === roleId && message.surfaceScope !== 'thread');
  if (threadId) return messages.filter((message) => message.threadId === threadId);
  if (homeMode === 'focused') {
    return messages.filter((message) => message.surfaceScope !== 'thread' && message.surfaceScope !== 'role');
  }
  return messages.filter((message) => message.surfaceScope !== 'role');
};

/** Merges paginated historical messages with live snapshot messages without duplicates, ordered chronologically. */
export function mergeMessages(olderOrPaged, newerSnapshot) {
  const byId = new Map();
  for (const msg of olderOrPaged ?? []) {
    if (msg?.id) byId.set(msg.id, msg);
  }
  for (const msg of newerSnapshot ?? []) {
    if (msg?.id) byId.set(msg.id, msg);
  }
  return [...byId.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Orders a thread's workers for the sidebar tree: active first, then gate-escalated, then newest. */
export function orderThreadWorkers(workers) {
  const rank = (w) => (isActiveWorker(w) ? 0 : w.gateStatus === 'escalated' || w.gateStatus === 'pending_review' ? 1 : 2);
  return [...(workers ?? [])].sort((a, b) => rank(a) - rank(b) || b.createdAt - a.createdAt);
}

export function workerRelationKey(relation) {
  if (relation === 'parallel_leg') return 'workerRelParallel';
  if (relation === 'sibling') return 'workerRelSibling';
  return 'workerRelRelay';
}

/**
 * The owner's sent-but-unconfirmed messages, shown right away. The server names a web message
 * `user:web:<request id>`, so once the snapshot contains it the pending copy disappears by id.
 * Pending messages are the newest by definition: they go last whatever the clocks say.
 */
export function withPending(messages, pending) {
  const known = new Set(messages.map((message) => message.id));
  const extra = [...pending.values()]
    .map((entry) => ({
      id: `user:web:${entry.id}`,
      role: 'user',
      channel: 'web',
      at: entry.at,
      threadId: entry.threadId ?? null,
      roleId: entry.roleId ?? null,
      surfaceScope: entry.roleId ? 'role' : entry.threadId ? 'thread' : 'both',
      text: entry.text,
      pending: entry.status,
    }))
    .filter((message) => !known.has(message.id));
  return [...messages, ...extra];
}

/** Messages grouped under one divider per local calendar day. */
export function groupByDay(messages, dayKeyOf) {
  const groups = [];
  for (const message of messages) {
    const key = dayKeyOf(message.at);
    const last = groups[groups.length - 1];
    if (last?.key === key) last.messages.push(message);
    else groups.push({ key, at: message.at, messages: [message] });
  }
  return groups;
}

export function workOn(snapshot, machine) {
  return snapshot.threads.filter((thread) => thread.workers.some((worker) => isActiveWorker(worker) && worker.machine === machine.name));
}

export function summarize(snapshot) {
  const machines = snapshot.machines.filter((machine) => !machine.revoked);
  return {
    machinesTotal: machines.length,
    machinesOnline: machines.filter((machine) => machine.online).length,
    running: snapshot.threads.filter((thread) => !thread.archived && thread.state === 'running').length,
    needs: snapshot.attention.length,
  };
}

// Only snapshot facts participate. Token deltas, clocks and read receipts are not changes of work.
export function resumeFacts(thread) {
  const { doneMeans, nextAction, waitingOn = [] } = thread.workflow ?? {};
  const latest = (thread.workers ?? []).reduce((last, worker) =>
    !last || (worker.lastEventAt ?? worker.createdAt) > (last.lastEventAt ?? last.createdAt) ? worker : last, null);
  const facts = {
    goal: thread.goal?.trim(), summary: thread.summary?.trim(),
    done: doneMeans?.trim(), next: nextAction?.trim(),
    waits: waitingOn.map(({ kind, sourceRef }) => ({ kind, sourceRef })),
    artifacts: (thread.artifacts ?? []).map(a => a.id),
    worker: latest && {
      id: latest.id, agent: latest.agent, state: latest.state, gateStatus: latest.gateStatus,
      outcome: latest.outcome, reportStatus: latest.reportStatus, changed: latest.git?.filesChanged,
    },
  };
  if (!facts.goal && !facts.summary && !facts.worker && !facts.done && !facts.next &&
      !facts.waits.length && !facts.artifacts.length) return null;
  return facts;
}

export function reportedDone(worker) {
  return worker.state === 'idle' && (worker.outcome === 'reported:done' ||
    (!worker.outcome && worker.reportStatus === 'done'));
}

// Keep a session-local comparison per visited Thread. A new visit consumes the change,
// while redraws of the same visit keep its card in place after the read acknowledgement.
export function createResumeTracker() {
  const seen = new Map();
  let current = null;
  let show = false;
  return (thread, facts, today, lastActivityDay) => {
    if (!thread) { current = null; return false; }
    const previous = seen.get(thread.id);
    const version = JSON.stringify([thread.state, thread.frozen, thread.depStatus, facts]);
    if (current !== thread.id) {
      current = thread.id;
      show = Boolean(thread.unread || (!previous && lastActivityDay && lastActivityDay !== today));
    }
    if (previous && (previous.day !== today || previous.version !== version)) show = true;
    seen.set(thread.id, { day: today, version });
    return show && !!facts;
  };
}

export const attentionFor = (snapshot, threadId) => snapshot.attention.filter((item) => item.threadId === threadId);

/** One line for the sidebar: the latest thing said in the thread, else its summary or goal. */
export function previewOf(thread, messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.threadId !== thread.id) continue;
    const text = message.text ?? message.card?.title ?? message.card?.body?.[0];
    if (text) return plainText(text);
  }
  return plainText(thread.summary ?? thread.goal ?? '');
}

/** Open messages that ask for a decision, newest last. */
export const openCards = (messages) => messages.filter((message) => message.card && message.open);

/** The model id the Settings draft should carry after its provider changed (issue #74): the
 *  current id when the new provider's catalog has it, else its first model. `null` means the
 *  provider is not in the catalog (custom free text) — leave the field as typed. */
export function modelAfterProviderChange(providers, provider, currentModelId) {
  const entry = (providers ?? []).find((candidate) => candidate.id === provider);
  if (!entry) return null;
  if (entry.models.some((model) => model.id === currentModelId)) return currentModelId;
  return entry.models[0]?.id ?? null;
}

/** Open worker requests the composer can answer: cards with something to reply to. */
export const replyTarget = (snapshot, cardId) => snapshot.attention.find((item) => item.id === cardId) ?? null;

// ---- copy tables: which interface string a piece of server data maps to ---------------------------

/** Card buttons whose meaning is fixed by the system (the template labels are Chinese). */
export const ACTION_KEYS = {
  pr_approve: 'actionApprove', pr_decline: 'actionDecline', wait_online: 'actionWait', switch_machine: 'actionSwitch', cancel: 'actionCancel',
  routine_accept: 'actionRoutineAccept', routine_decline: 'actionRoutineDecline', note_archive: 'actionArchive', note_keep: 'actionKeep',
  note_confirm: 'actionNoteConfirm', note_remove: 'actionNoteRemove',
  skill_offer_accept: 'actionSkillOfferAccept', skill_offer_decline: 'actionSkillOfferDecline',
  'depready:start': 'actionDepReadyStart', 'depstale:satisfy': 'actionDepStaleSatisfy', 'depstale:remove': 'actionDepStaleRemove',
};

/** Fixed titles of the system's own cards. */
export const KNOWN_TITLES = {
  '需要你拍板': 'titleDecision',
  '一条记忆很久没用了': 'titleMemory',
  '要把这个变成例行任务吗？': 'titleRoutine',
  '记住这条项目观察吗？': 'titleNoteConfirm',
  '要把这次排障套路存成仓库技能吗？': 'titleSkillOffer',
  '要更新这条仓库技能吗？': 'titleSkillOfferUpdate',
};

/** Full-screen states: [title, body]. */
export const FATAL_COPY = {
  signed_out: ['sessionExpiredTitle', 'sessionExpiredBody'],
  logged_out: ['signedOutTitle', 'signedOut'],
  unreachable: ['loadFailedTitle', 'loadFailedBody'],
};

/** Older shells offer model setup. The local panel can delegate immediately. */
export function initialSetupStep(settings, hasConversation, securitySkipped, localPanel = false) {
  if (!settings.model?.apiKey) return localPanel ? null : 'model';
  if (!settings.passkeys.length && !hasConversation && !securitySkipped) return 'security';
  return null;
}

/** Preserve a compatible choice; otherwise use the model's advertised default. */
export function thinkingAfterModelChange(model, current = 'off') {
  return model?.thinkingLevels?.includes(current) ? current : model?.defaultThinkingLevel ?? 'off';
}

/** Report only a server adjustment to the requested tier, not an intentional tier change. */
export function thinkingAdjusted(requested, next) {
  return Boolean(next) && requested?.thinkingLevel !== next.thinkingLevel;
}

/** The copy key for a reason a save did not activate (issue #70). The server reports the same
 *  vocabulary as the manual connection test, so the cause reads the same wherever it appears. */
export function modelRejectionKey(testError) {
  return `modelTest_${testError || 'provider_error'}`;
}

/** Only configured providers belong in the chat's model menu. */
export function availableChatModels(settings) {
  return (settings?.providers ?? []).filter((provider) => settings.keyedProviders.includes(provider.id));
}

export const DIFF_ERROR_KEYS = {
  machine_offline: 'diffErr_machine_offline',
  no_worktree: 'diffErr_no_worktree',
  not_git_repo: 'diffErr_not_git_repo',
  unsupported: 'diffErr_unsupported',
  diff_timeout: 'diffErr_diff_timeout',
  busy: 'diffErr_busy',
};

export const WORKTREE_STATUS_KEYS = {
  cleaning: 'worktreeCleaning',
  cleaned: 'worktreeCleaned',
  cleanup_blocked: 'worktreeBlocked',
};

export const GATE_STATUS_KEYS = {
  pending_review: 'gateStatusPendingReview',
  repairing: 'gateStatusRepairing',
  passed: 'gateStatusPassed',
  escalated: 'gateStatusEscalated',
};

export const ARTIFACT_KIND_KEYS = {
  blueprint: 'artifactKindBlueprint',
  diagnosis: 'artifactKindDiagnosis',
  patch: 'artifactKindPatch',
  review_verdict: 'artifactKindVerdict',
  html_report: 'artifactKindHtmlReport',
  html_decision: 'artifactKindHtmlDecision',
};

export function diffErrorKey(code) {
  return DIFF_ERROR_KEYS[code] ?? 'diffErr_failed';
}

export function canInspectWorkerDiff(worker) {
  return Boolean(worker?.branch || worker?.git || (worker?.worktreeStatus && worker.worktreeStatus !== 'none'));
}

function unquoteGitPath(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 3; continue; }
      const esc = { n: 10, t: 9, r: 13, '"': 34, '\\': 92 }[inner[i + 1]];
      bytes.push(esc ?? inner.charCodeAt(i + 1));
      i += 1;
    } else {
      for (const byte of new TextEncoder().encode(inner[i])) bytes.push(byte);
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Splits a multi-file unified git patch into a Map of file path -> file patch text. */
export function splitPatchByFile(patch) {
  const map = new Map();
  if (!patch) return map;
  for (const chunk of String(patch).split(/(?=^diff --git )/m)) {
    if (!chunk.startsWith('diff --git ')) continue;
    let aPath = null;
    let bPath = null;
    for (const line of chunk.split('\n')) {
      if (line.startsWith('@@ ')) break;
      if (line.startsWith('rename to ')) bPath = unquoteGitPath(line.slice(10));
      if (line.startsWith('--- ') && line !== '--- /dev/null') aPath = unquoteGitPath(line.slice(4)).replace(/^a\//, '');
      else if (line.startsWith('+++ ') && line !== '+++ /dev/null') bPath = unquoteGitPath(line.slice(4)).replace(/^b\//, '');
    }
    const headerMatch = !bPath && !aPath ? /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk) : null;
    const key = bPath ?? aPath ?? (headerMatch ? unquoteGitPath(headerMatch[2]) : null);
    if (key) map.set(key, chunk.replace(/\n$/, ''));
  }
  return map;
}

export { reviewLines, checkReviewAnchor, parseDiffLines } from './review.js';

/** True during active IME composition or within Safari's post-compositionend Enter window. */
export function isImeComposing(event, lastCompositionEndAt = -Infinity, windowMs = 50) {
  if (event?.isComposing || event?.keyCode === 229) return true;
  return Number.isFinite(lastCompositionEndAt)
    && typeof event?.timeStamp === 'number'
    && event.timeStamp >= lastCompositionEndAt
    && event.timeStamp - lastCompositionEndAt < windowMs;
}

/** True when a pointer event's viewport coordinates fall strictly outside an element's box. */
export function isPointOutsideRect(point, rect) {
  if (!point || !rect) return false;
  return point.clientX < rect.left
    || point.clientX > rect.right
    || point.clientY < rect.top
    || point.clientY > rect.bottom;
}

export function serializeModelDraft(draft) {
  if (!draft || typeof draft !== 'object') return '';
  return JSON.stringify({
    provider: String(draft.provider ?? ''),
    modelId: String(draft.modelId ?? ''),
    baseUrl: String(draft.baseUrl ?? ''),
    apiKey: String(draft.apiKey ?? ''),
    headersJson: String(draft.headersJson ?? ''),
    thinkingJson: String(draft.thinkingJson ?? ''),
    thinkingLevel: String(draft.thinkingLevel ?? ''),
    customModel: Boolean(draft.customModel),
  });
}

export function hasModelDraftChanges(initialSerialized, draft) {
  if (!initialSerialized || !draft) return false;
  return serializeModelDraft(draft) !== initialSerialized;
}

/** Computes the next active item for horizontal WAI-ARIA roving tabindex (`ArrowLeft`/`ArrowRight`/`Home`/`End`). */
export function nextRovingItem(items, current, key) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const idx = Math.max(0, items.indexOf(current));
  if (key === 'ArrowRight') return items[(idx + 1) % items.length];
  if (key === 'ArrowLeft') return items[(idx - 1 + items.length) % items.length];
  if (key === 'Home') return items[0];
  if (key === 'End') return items[items.length - 1];
  return null;
}
