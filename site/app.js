// The static page is the Chinese translation, including the initial tab states.
const SCENARIO_ORDER = ['remote', 'resume', 'review', 'takeover'];
const QS_ORDER = ['local', 'host'];

const EN = {
  home: 'Otto home',
  nav: 'Main navigation',
  language: 'Language',
  stages: 'Login retry fix stages',
  setup: 'Setup options',
  workflow: 'Workflow',
  security: 'Security',
  start: 'Get started',
  docs: 'Docs',
  eyebrow: 'Open source · Self-hosted Personal Engineering Steward',
  headline: 'Build more. Keep control.',
  lead: 'Keep using Claude Code, Codex and your other local agents. Otto tracks each task and remembers what you’ve agreed on. Check progress from your phone and pick up where you left off tomorrow.',
  explore: 'Explore the demo →',
  try: 'Try locally',
  benefits: 'Across sessions · Across machines · Review & take over',

  demoTitle: 'One login bug, from discovery to review.',
  demoSub: 'See how Otto tracks progress, keeps your decisions and hands the code back to you.',
  remote: 'Check in remotely',
  resume: 'Pick up tomorrow',
  review: 'Review & revise',
  takeover: 'Take over in your IDE',
  machinesOnline: '2 machines online',
  running: '1 running',
  pending: '1 pending',
  sample: 'Sample data',
  thread: 'Current Thread',
  login: 'Login retry fix',
  machines: 'Online machines and agents',
  ci: 'Read-only check',
  confirmed: 'Confirmed requirements',
  compatible: 'Keep the public API compatible',
  remaining: 'Still to verify',
  legacy: 'Legacy client tests',

  failure: 'A new CI failure on the login PR',
  watch: 'A watch alerts you on your phone. Claude Code is checking the logs on linux-ci.',
  failedCheck: 'The client retries an incorrect password',
  requests: 'After a 401 response, the same login was submitted three times. Only one request was expected.',
  remotePrompt: 'Ask Codex on mac-studio to reproduce the failure in read-only mode?',
  remoteResult: 'Read-only check dispatched. Codex will reproduce the duplicate requests on mac-studio without changing the code.',
  dispatch: 'Dispatch read-only check',

  tomorrow: 'Pick up in a new session the next day',
  history: 'Codex reproduced the bug yesterday. Today Claude Code takes over in the same working tree on mac-studio.',
  keep: 'Yesterday you confirmed that older clients must still be able to sign in.',
  scope: 'The retry logic treats authentication failures as network errors. Legacy client tests are still missing.',
  resumePrompt: 'Allow Claude Code to change the retry logic while keeping the public API intact?',
  resumeResult: 'Scope confirmed. Claude Code will keep yesterday’s compatibility requirement and submit the changes for review.',
  approve: 'Approve the change',

  diffTitle: 'Review the login retry condition',
  comment: 'Line 42 · Retry only on network failures.',
  independent: 'An independent reviewer found that older clients still submit duplicate requests after a 403.',
  reviewPrompt: 'The revision matches. Send the line 42 comment back to the original agent?',
  reviewResult: 'Revision dispatched. Claude Code received your comment on line 42. Review the updated code when it’s ready.',
  revise: 'Send back for revision',
  shareHint: 'For a second opinion, redact sensitive details in the screenshot and send a separate review link.',

  ready: 'The current write task has finished',
  fixed: 'Authentication failures no longer trigger retries. You can add the legacy client tests yourself in your IDE.',
  passed: 'Both the 401 and 403 checks passed',
  handoff: 'Edit, commit and push before handing back for review. Otto will verify the working tree and pushed revision.',
  takeoverPrompt: 'Pause automated writes and take over the working tree on mac-studio?',
  takeoverResult: 'Automated writes are frozen. You can edit in your IDE until you hand the working tree back.',
  freeze: 'Take over the working tree',

  securityTitle: 'Delegate the work. Keep the final say.',
  machineTitle: 'Work runs on your machines',
  machineBody: 'Repositories and agent credentials stay on your computer. Reports, diffs and evidence may send code to your Steward.',
  writeTitle: 'You control write access',
  writeBody: 'Watches, integrations and reviewer comments cannot approve writes on your behalf. You confirm them in Workspace.',
  pauseTitle: 'Automation pauses during takeover',
  pauseBody: 'Take over once the current write task settles. Otto verifies the working tree and pushed revision when you return it.',
  shareTitle: 'Share only what you choose',
  shareBody: 'Redact screenshots and share expiring, revocable read-only copies. Separate review links collect private feedback.',
  boundaries: 'Explore security and architecture ↗',

  startTitle: 'Start with one computer.',
  startSub: 'Start with a read-only check. Self-host an always-on Steward when you need it.',
  local: 'Try locally',
  host: 'Self-host 24/7',
  localTitle: 'Start with one command and see how Otto reports its findings.',
  copy: 'Copy',
  needs: 'Node 24 · macOS / Linux / Windows · Matching Steward release archive required',
  billing: 'Structured read-only checks need no Steward API key. Local agents may incur charges.',
  loginStep: 'Open the address printed in your terminal. Sign in with LOGIN_PASSWORD from ~/.otto-local/login.json.',
  agentStep: 'In Machines, add your repository folder and select a signed-in agent that supports read-only checks.',
  reportStep: 'Run a read-only check. Review the report, Git evidence and anything still unverified.',
  finish: 'You’re ready when your first report appears in the Thread.',
  downloadTitle: 'Downloads and versions',
  download: 'Use Node 24 on x64 or arm64. Choose a CLI release with a matching Steward archive. The first launch downloads and verifies it.',
  phoneTitle: 'Secure phone access over HTTPS',
  phone: 'Local mode listens on loopback only. Forward HTTPS and WebSocket traffic with Tailscale Serve or an access-controlled Cloudflare Tunnel. Set OTTO_LOCAL_ORIGIN to the HTTPS origin, restart and sign in on your phone.',
  sleepTitle: 'Closing the terminal, sleep and background checks',
  sleep: 'Keep the terminal open. Closing it stops the local service. Background checks and remote monitoring pause while your computer sleeps.',
  modelsTitle: 'Models for conversational planning and routing',
  models: 'Configure a model and API key for Steward to use conversational planning or automatic routing. Sign in to your local agents separately.',
  hostTitle: 'Keep Steward online and connect your coding machines as needed.',
  config: 'For Docker Compose, set OTTO_VERSION to a published image tag, OTTO_PUBLIC_ORIGIN to your site’s HTTPS origin and LOGIN_PASSWORD to a unique password of at least 15 characters.',
  proxy: 'Configure an HTTPS reverse proxy with WebSocket support. Run this command from the repository root.',
  limits: 'Steward stays online. Local tasks still require an online coding machine and Connector.',
  connect: 'Connect your first coding machine →',
  guides: 'Guides',
  usage: 'Local setup and daily use',
  phoneGuide: 'Secure remote access from your phone',
  hosting: 'Self-hosting guide',
  decisions: 'All architecture decisions',
  reset: 'Reset demo',
  resolved: '0 pending',
  dispatched: '2 running',
  copied: 'Copied',
  manual: 'Copy manually',
};

const description = document.querySelector('meta[name="description"]');
const zhDescription = description.content;
const labels = document.querySelectorAll('[data-label]');
const texts = document.querySelectorAll('[data-i18n]');
const ZH = {
  reset: '还原演示',
  resolved: '0 项待处理',
  dispatched: '2 项运行中',
  copied: '已复制',
  manual: '请手动复制',
};
for (const node of labels) ZH[node.dataset.label] = node.getAttribute('aria-label');
for (const node of texts) ZH[node.dataset.i18n] = node.textContent;

function initialLanguage() {
  try {
    const saved = localStorage.getItem('otto.site.lang');
    if (saved === 'zh' || saved === 'en') return saved;
  } catch { /* Storage may be blocked. */ }
  return navigator.language.startsWith('zh') ? 'zh' : 'en';
}

let copy = ZH;
const languages = document.querySelectorAll('[data-lang]');
const feedback = document.getElementById('feedback');
const copyStatus = document.getElementById('copy-status');

function translate(node, key) {
  node.dataset.i18n = key;
  node.textContent = copy[key];
}

function applyLanguage(lang) {
  copy = lang === 'zh' ? ZH : EN;
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.title = 'Otto · ' + copy.headline;
  description.content = lang === 'zh' ? zhDescription : document.querySelector('meta[property="og:description"]').content;
  for (const button of languages) button.setAttribute('aria-pressed', String(button.dataset.lang === lang));
  for (const node of labels) node.setAttribute('aria-label', copy[node.dataset.label]);
  for (const node of texts) node.textContent = copy[node.dataset.i18n];
  feedback.textContent = '';
  copyStatus.textContent = '';
}

for (const button of languages) {
  button.addEventListener('click', () => {
    applyLanguage(button.dataset.lang);
    try {
      localStorage.setItem('otto.site.lang', button.dataset.lang);
    } catch { /* Switching still works without persistence. */ }
  });
}

// Both tablists use automatic activation and one keyboard stop per group.
function setupTabs(prefix, order, onSelect) {
  const tabs = order.map(id => document.getElementById(`${prefix}-tab-${id}`));
  const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')));

  function select(index) {
    tabs.forEach((tab, i) => {
      tab.tabIndex = i === index ? 0 : -1;
      tab.setAttribute('aria-selected', String(i === index));
      panels[i].hidden = i !== index;
    });
    onSelect?.(panels[index]);
    tabs[index].focus();
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => select(index));
    tab.addEventListener('keydown', event => {
      const count = tabs.length;
      let next;
      switch (event.key) {
        case 'ArrowRight': next = (index + 1) % count; break;
        case 'ArrowLeft': next = (index + count - 1) % count; break;
        case 'Home': next = 0; break;
        case 'End': next = count - 1; break;
        default: return;
      }
      event.preventDefault();
      select(next);
    });
  });
}

// Each stage is an independent preview. Resetting one never dispatches real work.
const running = document.querySelector('[data-i18n="running"]');
const pending = document.querySelector('.pending');
function updatePreview(panel) {
  const remote = panel.id === 'sc-panel-remote';
  const decided = panel.querySelector('.decision').classList.contains('decided');
  document.getElementById('worker').textContent = remote ? 'Codex CLI' : 'Claude Code';
  document.getElementById('checker').textContent = remote ? 'Claude Code' : 'Codex CLI';
  translate(running, decided && panel.id !== 'sc-panel-takeover' ? 'dispatched' : 'running');
  translate(pending, decided ? 'resolved' : 'pending');
  pending.classList.toggle('resolved', decided);
  feedback.textContent = '';
}

for (const card of document.querySelectorAll('.decision')) {
  const button = card.querySelector('button');
  const action = button.dataset.i18n;
  const [prompt, result] = card.querySelectorAll('p');
  button.addEventListener('click', () => {
    const decided = card.classList.toggle('decided');
    prompt.hidden = decided;
    result.hidden = !decided;
    translate(button, decided ? 'reset' : action);
    updatePreview(card.closest('.stage'));
    feedback.textContent = decided ? result.textContent : prompt.textContent;
  });
}

const compact = matchMedia('(max-width: 800px)');
function setSidebars() {
  for (const details of document.querySelectorAll('.workspace details')) details.open = !compact.matches;
}
compact.addEventListener('change', setSidebars);
setSidebars();

for (const button of document.querySelectorAll('.copy')) {
  const command = button.previousElementSibling;
  let timer;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command.textContent);
      translate(button, 'copied');
    } catch {
      const range = document.createRange();
      range.selectNodeContents(command);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      translate(button, 'manual');
    }
    copyStatus.textContent = button.textContent;
    clearTimeout(timer);
    timer = setTimeout(() => translate(button, 'copy'), 2200);
  });
}

setupTabs('sc', SCENARIO_ORDER, updatePreview);
setupTabs('qs', QS_ORDER);
applyLanguage(initialLanguage());
