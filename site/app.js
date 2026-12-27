// Self-contained interactive controller for Otto's static showcase site.
// Zero dependencies, zero HTML sinks (pure DOM nodes & textContent), full keyboard roving tabs.

const REPO_BASE = ['https://github.com', 'Isaac-ingrid', 'otto'].join('/');
const NPM_PKG = '@isaac2ingrid/otto';

const COPY = {
  pageTitle: [
    'Otto · Build more. Keep control.',
    'Otto · 一个人，做得更多，依然心中有数',
  ],
  navPreview: ['Workflows', '界面示例'],
  navArch: ['Architecture', '系统结构'],
  navBoundaries: ['Design notes', '设计取舍'],
  navQuickstart: ['Setup', '安装运行'],
  navDocs: ['Docs', '文档'],
  heroEyebrow: ['Open Source · Personal Engineering Steward', '开源 · 个人工程管家'],
  heroTitle: [
    'Build more. Keep control.',
    '一个人，做得更多，依然心中有数。',
  ],
  heroLead: [
    'Otto is a self-hosted Personal Engineering Steward above the local coding agents you already use — not an IDE and not an ADE competing for your terminal. Let pi, Claude Code, Codex CLI, or OpenCode finish tightly coupled coding loops on your own hardware while Otto tracks every unfinished Thread across days and machines, guards your confirmed constraints, verifies outcomes through local gates and cross-engine blind review, and wakes you only when judgment is needed. Full repositories, local credentials, and raw sessions stay on local disk. No inbound ports are required. Only when you enable cross-machine patch relay or cloud blueprints does your self-hosted Steward receive bounded, redacted patches or blueprints.',
    'Otto 是挂在你已有 Coding Agent 之上的自托管个人工程管家（Personal Engineering Steward）——不是 IDE，也不是抢占终端的 ADE。把单次编码闭环交给本机的 pi、Claude Code、Codex CLI 或 OpenCode，由 Otto 以「未了结的事（Thread）」为中心跨天、跨仓、跨机器持续跟进、守住你定过的约束、用本地门禁与异构盲审核验结果，只在真正需要你判断时找你；完整代码仓库、本地凭据与原始会话留在本机磁盘，无需开放入站端口。仅在启用跨机补丁中继或云端蓝图时，才会向你自托管的 Steward 传输经过脱敏且大小受限的补丁或蓝图。',
  ],
  heroCtaStart: ['Setup guide', '安装与运行'],
  heroCtaPreview: ['See workflows', '查看典型场景'],
  copyBtn: ['Copy', '复制'],
  copiedBtn: ['Copied', '已复制'],
  factAgents: [
    'Local adapters: pi · Claude Code & Codex CLI (multi-account slots) · OpenCode / Agentica (ACP) · dsh / zcode',
    '本地适配器：pi · Claude Code 与 Codex CLI（支持同机多账号槽位）· OpenCode / Agentica（ACP）· dsh / zcode',
  ],
  factOS: [
    'Connectors: macOS · Linux · Windows (outbound WSS, local gate checks, 3-way pre-merge, blind PR diff & probes)',
    '连接器环境：macOS · Linux · Windows（纯出站 WSS，含本地硬门禁、三路预合并、零检出盲审与探针）',
  ],
  factHost: [
    'Steward host: Linux VPS (Node.js 24 + SQLite) or Cloudflare Workers (Projects · Roles · Managed Skills · Fan-out)',
    '服务端编排：Linux VPS（Node.js 24 + SQLite）或 Cloudflare Workers（项目 · 岗位 · 托管技能 · 有界扇出）',
  ],
  previewKicker: ['WORKFLOWS', '界面示例'],
  previewTitle: [
    'Six everyday workflows',
    '日常使用的六个典型场景',
  ],
  previewSub: [
    'Select a tab below (or press Left / Right arrow keys) to switch between workflows.',
    '点击下方标签（或按键盘 ← / → 方向键）切换不同工作流。',
  ],
  scTabThreads: ['Conversable Threads & /btw', '对话式事项与 /btw'],
  scTabRoles: ['Roles & Managed Skills', '常驻岗位与托管技能'],
  scTabProjects: ['Projects & DAG Gates', '跨仓项目与依赖门禁'],
  scTabFanout: ['Fan-out & Quality Gates', '异构会诊与质量门禁'],
  scTabPr: ['Account Slots, Blind PR & Probes', '多账号槽位、PR 盲审与探针'],
  scTabAudit: ['Dual-Ledger Spend & Ops', '双账本费用与运维清理'],
  mockThreadsLabel: ['Threads & Projects', '事项与项目'],
  mockMachinesLabel: ['Connected Machines', '已连接的电脑'],
  mockContextLabel: ['Current State', '当前状态'],
  archKicker: ['ARCHITECTURE', '系统结构'],
  archTitle: [
    'Architecture and responsibilities',
    '整体架构与职责划分',
  ],
  archSub: [
    'One SQLite ledger persists Projects, Resident Roles, cross-repo Managed Skills, cloud blueprints/patches, and gate states; your computers connect via outbound-only WebSockets with zero inbound ports.',
    '服务端用单个 SQLite 账本持久化项目、常驻岗位、跨仓托管技能、云端蓝图补丁与门禁状态；各台电脑经纯出站 WebSocket 接入，免开任何入站端口。',
  ],
  svgT1Title: ['Browsers & Channels', '浏览器与外部通知'],
  svgT1B1: ['• 9-tab Control Plane + @roles', '• 9 页签控制面 + 项目与岗位视图'],
  svgT1B2: ['• Cmd/Ctrl+K hybrid FTS5 search', '• Cmd/Ctrl+K 全文混合检索'],
  svgT1B3: ['• Passkey, Push & signed Webhooks', '• Passkey、Push 与多端签名卡'],
  svgLink1: ['Live sync', '实时同步'],
  svgT2Title: ['Linux VPS (or Workers)', '云服务器（或 Workers）'],
  svgT2B1: ['Gates: DAG / premerge / slot hold', '确定逻辑：依赖 / 预合并 / 槽位冷却'],
  svgT2B2: ['Model: Roles, Skills, Fan-out', '协调层：常驻岗位 / 技能 / 扇出'],
  svgT2B3: ['SQLite (Projects/Skills/FTS5)', 'SQLite（项目/技能/产物/FTS5）'],
  svgLink2Top: ['Outbound WS', '出站连接'],
  svgLink2Bot: ['No inbound port', '免开入站端口'],
  svgT3B1: ['• pi / Claude / Codex (multi-slot)', '• pi / Claude / Codex（多账号槽位）'],
  svgT3B2: ['• Local auth isolation, gates & probes', '• 本地凭据隔离、硬门禁与探针'],
  svgT3B3: ['• Local repos + desktop notify', '• 仓库留本机磁盘 + 系统桌面通知'],
  pillarATag: ['Offline-Tolerant', '离线可用'],
  pillarATitle: ['Plan projects and review role suggestions while machines sleep', '本地设备休眠时仍可规划项目与审阅建议'],
  pillarABody: [
    'While your laptop sleeps, the workspace stays ready to edit #slug project specs, review inbound Resident Role triage cards, curate Managed Skills, or inspect cloud blueprints. Unlocked write tasks dispatch only when the target machine is online and you confirm the repository.',
    '笔记本休眠期间，网页工作台依然可编辑 #slug 跨仓项目规范、审阅常驻岗位的入站分诊建议、管理托管技能或查看云端蓝图；依赖解锁后的写任务只在目标机器在线且经你确认目标仓后才下发。',
  ],
  pillarBTag: ['Networking & Keys', '网络与密钥'],
  pillarBTitle: ['Outbound-only connections, separate model keys', '纯出站连接，模型密钥各自独立'],
  pillarBBody: [
    'Home and office computers only need outbound HTTPS access to your server, with no inbound ports. The Steward process and local coding agents read separate configs — multi-account credentials and session transcripts stay isolated on local disk and never leave the machine.',
    '家庭或办公电脑只需能访问服务器的 HTTPS 地址即可接入，无需开通入站端口。服务端与本地 coding agent 各自读取独立配置，多账号凭据与会话记录始终留在本机隔离目录，绝不上传服务端。',
  ],
  pillarCTag: ['Deployment', '部署方式'],
  pillarCTitle: ['Runs on a standard Linux VPS', '常规 Linux VPS 即可独立运行'],
  pillarCBody: [
    'It compiles into a single Node.js bundle backed by SQLite under systemd. If you prefer not to maintain a VM, the same codebase also runs on Cloudflare Workers.',
    '服务端编译产物为单个 Node.js 文件配合 SQLite 数据库，通过 systemd 即可托管；如不想维护服务器，同一套代码也支持运行在 Cloudflare Workers 上。',
  ],
  boundKicker: ['DESIGN NOTES', '设计取舍'],
  boundTitle: [
    'Key engineering trade-offs',
    '关键工程取舍',
  ],
  boundSub: [
    'Hard architectural boundaries against lost context, wrong-repo writes, skill drift, self-review blind spots, quota stalls, and runaway loops across repositories and machines.',
    '针对跨仓多机开发中常见的上下文冲刷、目标错派、技能漂移、自审盲区、配额限流与无人值守死循环问题，系统在实现上做了以下硬边界。',
  ],
  bound1Tag: ['Structured Ledger & Scopes', '结构化账本与作用域'],
  bound1Title: ['Project specs, Thread sub-sessions, and notes live in SQLite', '项目规范、独立子会话与备注均落入 SQLite'],
  bound1Body: [
    'Shared Project specs (otto-project-spec), independent Thread sub-sessions, Role notes, and worker reports persist in structured SQLite tables. Focused Thread turns run in parallel without blocking Home or losing early constraints to compaction.',
    '跨仓项目的共享规范（otto-project-spec）、事项独立子会话、常驻岗位记忆与 worker 汇报全部持久化在 SQLite 结构化表中；各事项子会话并行不互锁，避免长对话压缩冲掉早期约束。',
  ],
  bound2Tag: ['Deterministic Code First', '确定性代码优先'],
  bound2Title: ['Dependency unlocks, PR observers, and probes use 0 LLM tokens', '依赖解锁、PR 观察与本地探针零模型开销'],
  bound2Body: [
    'DAG edge satisfaction (report_done / pr_merged / manual), PR polling, and SHA-256-approved scripts under ~/.otto/probes/ execute in deterministic code (0 tokens when untriggered). Clean runs missing a report run at most one read-only salvage pass.',
    'DAG 依赖边满足（report_done / pr_merged / manual）、PR 轮询及 ~/.otto/probes/ 下经 SHA-256 审批的巡检脚本均由确定性代码驱动（未触发消耗 0 Token）；worker 漏调 report 时最多做一次只读补报。',
  ],
  bound7Tag: ['Managed Skills & Patch Relay', '托管技能与云端补丁'],
  bound7Title: ['Zero-disk cross-repo Managed Skills and 3-way cloud patch relay', '跨仓托管技能零磁盘污染，补丁三路续接'],
  bound7Body: [
    'Managed Role Skills (<=8KiB) live in SQLite and inject verbatim at new Worker start (<=3 skills, <=16KiB, strictly excluded from blind verifiers and advisors) without writing to Git worktrees; <=64KB blueprints and <=256KB redacted patches relay across machines via git apply --3way.',
    '托管技能（≤8KiB）存于 SQLite 并按岗位绑定，仅在派发新会话时注入（≤3 份且 ≤16KiB，盲审与二诊严格隔离），不写目标仓库磁盘；≤64KB 蓝图与 ≤256KB 脱敏补丁支持跨机 git apply --3way 接力。',
  ],
  bound8Tag: ['Bounded Fan-out & Gates', '有界扇出与双层门禁'],
  bound8Title: ['Opt-in fan-out brakes, warm blind repair, and pre-merge trials', '异构会诊制动保护，温备盲审与预合并试跑'],
  bound8Body: [
    'Automatic inbound fan-out defaults off (autoFanout) with optional per-Role maxConcurrentWorkers (Worker tokens are visible, never a hard block). Committees draft launch_plan proposals via write-blocked draftOnly turns; builders pass fail-closed local gates, cross-engine blind repair, and detached-HEAD 3-way pre-merge.',
    '自动入站扇出默认关闭（autoFanout），支持岗位并发上限（maxConcurrentWorkers）且不按 Worker Token 硬拦派工；会诊经禁写回合起草 launch_plan，施工通过本地硬校验、异构盲审温备返修与临时分离头三路预合并。',
  ],
  bound3Tag: ['Target Tokens & Re-Confirm', '目标绑定与两步重确认'],
  bound3Title: ['Never guess a repository; drift triggers two-step re-stamping', '拒绝静默猜仓，变更差异须两步重新盖章'],
  bound3Body: [
    'Dependency-ready starts (targetToken) and parallel build squads (planTargetToken + sticky machines) bind to the exact displayed repo, machines, and skill hashes ({slug, sha256}). If a skill edits or a machine goes offline, the card lists diffs and re-stamps metadata first without auto-dispatching.',
    '依赖解锁启动（targetToken）与并行施工方案（planTargetToken + 粘性选机）均强绑定展示给你的仓库、机器与技能版本（{slug, sha256}）；若技能编辑或机器离线，卡片列出差异并仅重盖章、绝不直接派发。',
  ],
  bound4Tag: ['Independent Stop & Breakers', '独立停止与熔断'],
  bound4Title: ['3-way stop, fan-out halt, and 8-hop autonomous circuit breaker', '三路停止 + 扇出急停，8 跳自动推进熔断'],
  bound4Body: [
    'Stopping a reply turn, interrupting a worker, cancelling a PR watch, and halting one fan-out (cancel_fanout, preserving worktree edits for write groups) are independent; autonomous chains pause past 8 hops (autoHops), and retention pruning honors quietUntil cooldowns.',
    '停止当前回复轮次、中断本地 worker、取消 PR 跟进与停止单次扇出（cancel_fanout，写组保留各 worktree 改动）互不牵连；无人值守推进链超过 8 跳（autoHops）强制熔断，运维清理保留静默期防重弹。',
  ],
  bound5Tag: ['Account Slots & Cooldowns', '多账号槽位与限流恢复'],
  bound5Title: ['Isolated local account slots, slot-scoped holds, and one-click cold handoff', '同机多账号槽位隔离、按槽位冷却与一键冷交接'],
  bound5Body: [
    'Codex CLI and Claude Code support multiple isolated local account slots per machine (0o700 dirs, mirrored non-auth config, zero-polling Web device-code onboarding). Parallel work spreads across idle slots automatically; rate limits cool only the hit slot, auto-resuming at zero LLM cost or handing its dirty worktree atomically to a healthy alternate slot.',
    'Codex CLI 与 Claude Code 支持在同机隔离多个本地账号槽位（0o700 独立目录 + 纯配置镜像 + 网页端零轮询设备码登录），并行任务自动分摊到空闲槽位；单账号限流仅冷却该槽位，默认零开销到期续跑，也可一键将未提交 worktree 原子冷交接给同机健康槽位。',
  ],
  bound6Tag: ['Blind Review & Alerts', '零检出盲审与通知'],
  bound6Title: ['Zero-checkout git-object PR review and signed notifications', '裸 Git 对象盲审，多端通知不泄密'],
  bound6Body: [
    'PR blind review extracts diffs directly from git objects (hooks disabled, octopus merges refused, dirty local worktrees untouched) for an author-isolated cross-engine pass; supports desktop alerts and Role-filtered Feishu V2 / DingTalk / WeCom / Slack webhooks (stripping login tokens).',
    'PR 盲审直接从裸 Git 对象提取差异（禁用 hooks、拒绝章鱼合并、不触碰本地脏工作区），剥离原作者推理后交由异构只读引擎审查；支持桌面通知与按岗位过滤的飞书 V2 / 企微 / 钉钉 / Slack 签名推送（剥离登录令牌）。',
  ],
  qsKicker: ['SETUP', '上手步骤'],
  qsTitle: [
    'Install and run',
    '安装与运行',
  ],
  qsSub: [
    'Start a temporary local stack to evaluate the full workflow first, then deploy the Steward to a VPS for 24/7 operation.',
    '可以先在本地启动临时环境体验完整流程，确认符合需求后再部署到云服务器长期运行。',
  ],
  qsTabLocal: ['Local trial', '本地快速体验'],
  qsTabVps: ['Deploy to VPS', '部署至云服务器'],
  qsTabConnect: ['Connect machines', '接入工作电脑'],
  docsKicker: ['DOCS & ADRS', '文档'],
  docsTitle: ['Architecture decisions & guides', '架构决策与说明文档'],
  docsSub: [
    'Core ADRs (Conversable Threads, Resident Roles, Cross-Repo Projects, Managed Skills, Bounded Fan-out) and self-hosted runbooks live under docs/.',
    '核心 ADR（对话式事项、常驻岗位、跨仓项目依赖、托管技能、有界岗位扇出）及自托管运维指南均整理在仓库 docs/ 目录中。',
  ],
  footerCopy: [
    'Otto · MIT License',
    'Otto · MIT License',
  ],
};

const SCENARIOS = {
  threads: {
    stats: { machines: '2/3', running: '1', waiting: '1', spend: '$0.14' },
    activeThread: 0,
    threads: [
      { title: ['Debug concurrent state refresh', '排查并发状态刷新失败'], meta: 'pi · mac-studio · subtopic' },
      { title: ['#auth-v2 · Web login integration', '#auth-v2 · 登录页联调'], meta: 'depready · web-app' },
      { title: ['@pr-gatekeeper · PR #42 triage', '@pr-gatekeeper · PR #42 分诊'], meta: 'role · sec-audit@a41c92e' },
    ],
    paneTitle: ['Dedicated Thread Sub-Session, /btw & Isolated Worktree', '独立子会话对话、/btw 旁问与隔离 Worktree'],
    paneSub: 'ADR-0023 · Thread Session · otto/fix-state-race',
    userMsg: [
      '/btw Without changing Thread state: why did the refresh call bypass the debounce lock? Meanwhile keep pi reproducing it in an isolated worktree on mac-studio.',
      '/btw 先不改事项状态：为什么刚才刷新请求会绕过防抖锁？顺便让 mac-studio 在独立 worktree 里复现。',
    ],
    agentMeta: ['THREAD SUB-SESSION · JUST NOW', 'THREAD SUB-SESSION · 刚刚'],
    agentMsg: [
      'This Thread runs its own serial session without blocking Home: /btw answers read-only without mutating Thread state, while pi on mac-studio reproduced the race inside isolated worktree otto/fix-state-race leaving your dirty checkout untouched.',
      '此子会话与主对话并行不互锁：/btw 旁问不会改动事项状态；mac-studio 上的 pi 已在独立 worktree otto/fix-state-race 复现并发覆盖，原工作区未提交代码未受影响。',
    ],
    cardTone: 'warn',
    cardKind: ['QUESTION FROM WORKER', '待确认方案'],
    cardTitle: [
      'Serialize concurrent refreshes in memory, or keep a 10-second grace window?',
      '并发刷新改为进程内串行排队，还是保留 10 秒旧状态兼容窗口？',
    ],
    cardBody: [
      'pi reproduced the race locally and parked awaiting your choice before committing to otto/fix-state-race.',
      'pi 已在独立 worktree 复现该问题，确认方案后将继续提交修改。',
    ],
    actions: [
      ['Serialize in memory', '进程内串行排队'],
      ['10s grace window', '保留 10 秒兼容窗口'],
    ],
    facts: [
      {
        title: ['Non-blocking Thread scope + /btw', '独立会话作用域与 /btw'],
        body: [
          'Each Thread owns an independent pi conversation scope; /btw asks read-only side questions with zero dispatch or state mutation.',
          '每个事项可拥有独立对话会话，与 Home 互不排队；/btw 仅做只读旁问，绝不派工或改写事项状态。',
        ],
      },
      {
        title: 'mac-studio · pi (worktree)',
        body: [
          'Edits stay in an isolated Git worktree; clean exits missing a report run at most one read-only salvage pass.',
          '修改严格限制在独立 Git worktree 内；若正常退出漏调 report，连接器最多执行一次只读补报。',
        ],
        meter: 18,
        sub: ['Context: 182k / 1M tokens (18%)', '上下文用量：182k / 1M tokens（18%）'],
      },
    ],
    caption: [
      'Every Thread carries its own non-blocking conversation scope and /btw read-only side-ask, while connectors isolate edits in dedicated Git worktrees.',
      '每个事项拥有独立的对话作用域与 /btw 只读旁问能力，连接器按本地写入策略检出独立 Git worktree，互不阻塞。',
    ],
  },
  roles: {
    stats: { machines: '2/3', running: '0', waiting: '1', spend: '$0.17' },
    activeThread: 0,
    threads: [
      { title: ['@pr-gatekeeper · Suggestion Queue', '@pr-gatekeeper · 待审建议队列'], meta: 'triage_readonly · 2 skills' },
      { title: ['api#pr:42 · JWT rotation', 'api#pr:42 · JWT 轮换审查'], meta: 'github webhook · verified' },
      { title: ['Control Plane · Managed Skills', '控制面板 · 托管技能库'], meta: 'SQLite · <= 8 KiB · CAS' },
    ],
    paneTitle: ['Resident Role (@pr-gatekeeper), Inbound Triage & Managed Skills', '常驻岗位（@pr-gatekeeper）、入站分诊与跨仓托管技能'],
    paneSub: 'ADR-0024 + ADR-0026 · Role View · always_worker: sec-audit@a41c92e',
    userMsg: [
      '@pr-gatekeeper Bind managed skill sec-audit as always_worker and migration-check as on_demand across our 6 backend repositories without touching their Git trees.',
      '@pr-gatekeeper 将跨仓托管技能 sec-audit 设为 always_worker 常驻注入、migration-check 设为 on_demand 按需点名，覆盖全部 6 个后端仓库且不改动仓库 Git 文件。',
    ],
    agentMeta: ['VERIFIED WEBHOOK -> ROLE SUGGESTION', '签名入站分诊 -> 岗位待审建议'],
    agentMsg: [
      'Signed GitHub pull_request webhook routed to @pr-gatekeeper (route:gh-backend, read-only). Prepared a version-stamped audit suggestion carrying sec-audit@a41c92e and migration-check@7f03d1b — zero SKILL.md files written to any repo.',
      '经 HMAC 验签的 GitHub PR 事件已路由至 @pr-gatekeeper（只读 route: 权限，无自动写派发权）。已生成绑定精确技能哈希 sec-audit@a41c92e 与 migration-check@7f03d1b 的派工建议，目标仓库零磁盘写入。',
    ],
    cardTone: 'warn',
    cardKind: ['ROLE SUGGESTION · VERSION-BOUND', '岗位建议卡 · 精确技能版本绑定'],
    cardTitle: [
      'Dispatch read-only audit on api (attaching sec-audit@a41c92e + migration-check@7f03d1b)?',
      '批准在 api 派发只读审查（注入 sec-audit@a41c92e + migration-check@7f03d1b）？',
    ],
    cardBody: [
      'Approval verifies exact SHA-256 hashes (409 skill_changed on drift). Blind gate verifiers and advisor consults never inherit Role skills.',
      '批准时校验技能 SHA-256（若期间被编辑将返回 409 skill_changed 防偷换）；质量门禁盲审与顾问二诊严格隔离岗位技能。',
    ],
    actions: [
      ['Approve with 2 skills', '批准并注入 2 份技能'],
      ['Snooze / Dismiss (quiet)', '稍后提醒 / 静默忽略'],
    ],
    facts: [
      {
        title: ['Zero-disk SQLite skill library', '零磁盘污染的跨仓技能库'],
        body: [
          'Roles pay an <=800-char cached index (+2.2% max at 12 bindings); Workers inject <=3 skills (<=16KiB) server-side with secret preflight.',
          '岗位会话仅渲染 ≤800 字缓存索引（绑满 12 份仅 +2.2% 开销）；派发时服务端直注 ≤3 份（≤16KiB），绝不静默截断。',
        ],
      },
      {
        title: ['Read-only inbound provenance', '入站路由严控只读边界'],
        body: [
          'Signed GitHub/GitLab routes run under observer or triage_readonly presets and can only queue owner-reviewed suggestions.',
          'GitHub / GitLab 入站路由锁定只读预设，仅能向待处理队列提交建议卡，杜绝外部内容触发无人值守写代码。',
        ],
      },
    ],
    caption: [
      'Give standing Roles reusable methodology across 10+ repositories via SQLite-managed skills and version-pinned suggestion cards — without committing SKILL.md copies everywhere.',
      '通过 SQLite 托管技能让常驻岗位在十余个仓库间复用统一检查清单，并以精确哈希绑定每一次审批，无需往各个仓库提交重复的 SKILL.md。',
    ],
  },
  projects: {
    stats: { machines: '2/3', running: '1', waiting: '1', spend: '$0.22' },
    activeThread: 1,
    threads: [
      { title: ['#auth-v2 · JWT rotation endpoint (api)', '#auth-v2 · JWT 轮换接口（api）'], meta: 'pr_merged · pull/42 merged' },
      { title: ['#auth-v2 · Login refresh UI (web-app)', '#auth-v2 · 登录刷新界面（web-app）'], meta: 'depready · target-bound' },
      { title: ['#auth-v2 · Mobile SDK bump (ios-sdk)', '#auth-v2 · 移动端 SDK 升级'], meta: 'blocked · 1 upstream edge' },
    ],
    paneTitle: ['Cross-Repo Project (#auth-v2), DAG Gates & Target-Bound Start', '跨仓项目（#auth-v2）、DAG 依赖门禁与目标绑定确认'],
    paneSub: 'ADR-0025 · ?project=auth-v2 · Shared otto-project-spec',
    userMsg: [
      'Group api, web-app, and ios-sdk under #auth-v2 with our shared token spec, and block web-app writes until api PR #42 merges.',
      '创建 #auth-v2 项目关联 api、web-app 与 ios-sdk 并写入共享令牌规范；在 api 的 PR #42 合并前拦截 web-app 的写任务。',
    ],
    agentMeta: ['PR_MERGED SATISFIED -> DEPREADY CARD', '前置 PR 已合并 -> 目标仓库确认卡'],
    agentMsg: [
      'GitHub Watch + verified webhook observed api#42 merged. Downstream web-app Thread is now unlocked with otto-project-spec attached — confirm the target repository on mac-studio to start writing.',
      'PR 观察器与签名 Webhook 已确认 api#42 合并。下游 web-app 事项已解锁并自动挂载 otto-project-spec 共享规范，请确认目标机器与仓库后启动施工。',
    ],
    cardTone: 'ok',
    cardKind: ['DEPENDENCY READY · TARGETTOKEN BOUND', '依赖已满足 · 目标仓库强绑定确认'],
    cardTitle: [
      'Start write worker on web-app (mac-studio · pinned repo verified)?',
      '确认在目标仓库 web-app（mac-studio · 固定仓已校验）启动写任务？',
    ],
    cardBody: [
      'Confirmation binds to targetToken (refuses stale pin swaps with 409 pinned_repo_changed and never queues offline writes silently).',
      '启动按钮绑定展示的 targetToken（若固定仓被并发改动则返回 409 pinned_repo_changed，且绝不静默猜仓或离线盲排）。',
    ],
    actions: [
      ['Confirm & start on web-app', '确认并在 web-app 启动'],
      ['Inspect DAG & PR observers', '查看依赖 DAG 与观察状态'],
    ],
    facts: [
      {
        title: ['Sessionless Project + shared spec', '无额外会话税的跨仓容器'],
        body: [
          'Projects group cross-repo Threads under #slug, inject otto-project-spec into member sessions, and roll up 7-day Steward + Worker spend.',
          '#slug 项目不增加第四层聊天会话，自动向成员事项注入共享规范并汇总近 7 日双账本开销。',
        ],
      },
      {
        title: ['Honest PR observer attribution', '诚实的 PR 观察器归因'],
        body: [
          'Each blocking pr_merged edge shows live GitHub Watch polling and repo-matched GitHub/GitLab webhook delivery status.',
          '每条未满足的 pr_merged 边逐项展示真实 Watch 轮询与仓库级 Webhook 投递状态，不拿全局密钥配置冒充已接通。',
        ],
      },
    ],
    caption: [
      'Enforce deterministic cross-repository build order with DAG write gates, honest PR merge observers, and target-bound start confirmations.',
      '用确定性的 DAG 写闸门、真实的 PR 合并观察归因与目标强绑定确认卡，稳妥编排跨仓库多阶段交付。',
    ],
  },
  fanout: {
    stats: { machines: '2/3', running: '0', waiting: '1', spend: '$0.29' },
    activeThread: 0,
    threads: [
      { title: ['@pr-gatekeeper · 3-Lens Committee', '@pr-gatekeeper · 三视角异构会诊'], meta: 'completed · 3 diagnosis rows' },
      { title: ['Launch Plan · Split 2 Disjoint Legs', '并行施工方案 · 双机无重叠拆单'], meta: 'planTargetToken · gated' },
      { title: ['Pre-Merge Trial · export-v2', '三路预合并试跑 · export-v2'], meta: 'git apply --3way · green' },
    ],
    paneTitle: ['Heterogeneous Committee -> Draft Build Plan -> Gated Parallel Squad', '异构多仓会诊 -> 一键起草方案 -> 双层门禁并行施工'],
    paneSub: 'ADR-0027 · Committee (3 lenses) -> draftOnly -> launch_plan (split)',
    userMsg: [
      'Run a 3-lens read-only committee across api and web-app (security + concurrency + test-gap), then draft a parallel build plan from the findings.',
      '对 api 与 web-app 发起 3 视角异构只读会诊（安全 + 并发 + 测试缺口），会诊完成后基于发现板一键起草并行修复方案。',
    ],
    agentMeta: ['COMMITTEE_READY -> DRAFTONLY LAUNCH_PLAN', '会诊汇总完成 -> 禁写回合起草施工卡'],
    agentMsg: [
      '3 read-only members settled without mutating Thread repos or blocking advisor slots. Clicking Draft build plan ran a write-blocked draftOnly turn and stamped launch_plan across mac-studio (codex) and thinkpad-linux (pi).',
      '3 名异构只读成员已完成结构化诊断（不污染事项关联仓、不挤占二诊顾问名额）。点击「起草施工方案」经 draftOnly 禁写回合生成绑定 planTargetToken 的双机拆单建议。',
    ],
    cardTone: 'warn',
    cardKind: ['LAUNCH_PLAN · STICKY MACHINES & TWO-STEP RE-CONFIRM', '并行施工审批 · 粘性选机与两步重新确认'],
    cardTitle: [
      'Approve 2-leg split build (src/api/** on mac-studio, ui/** on thinkpad-linux · sec-audit@a41c92e)?',
      '批准双路 split 施工（src/api/** 派往 mac-studio，ui/** 派往 thinkpad-linux · sec-audit@a41c92e）？',
    ],
    cardBody: [
      'Checks disjoint inScope globs, DAG gates, machine slots, and skill hashes. Any drift offers Re-confirm with latest (re-stamping metadata only); post-build runs Tier 1 local gate, Tier 2 blind verifier, and detached 3-way pre-merge.',
      '前置校验目录零重叠、依赖闸门与技能哈希；若机器离线或技能更新则展示差异并提供「按最新重新确认」（仅重盖章不偷派）；完工后依次执行本地硬校验、异构盲审温备返修与临时分离头三路预合并。',
    ],
    actions: [
      ['Approve 2-leg squad', '批准双机并行施工'],
      ['Re-confirm / Stop fan-out', '按最新重盖章 / 停止扇出'],
    ],
    facts: [
      {
        title: ['Opt-in brakes & cancel_fanout', '扇出制动与一键急停'],
        body: [
          'Inbound autoFanout is off by default (max 3 when on) with optional maxConcurrentWorkers; cancel_fanout stops any committee or group cleanly.',
          '自动回合 autoFanout 默认关闭（开启上限 3 人），支持可选岗位并发上限；cancel_fanout 可随时急停任一会诊或施工组。',
        ],
      },
      {
        title: ['Warm Blind Gate & 3-Way Pre-Merge', '盲审隔离与三路预合并'],
        body: [
          'Builders stay warm in pending_review while an author-blind verifier (stripped of Role skills) checks diffs before git apply --3way --index.',
          '施工会话保持温备态，交由剥离岗位技能的异构引擎盲审原位返修，并在禁钩子临时工作树完成三路合并试跑。',
        ],
      },
    ],
    caption: [
      'Investigate in parallel across lenses and repos, convert findings into a target-pinned build proposal via a write-blocked turn, and verify every leg through two-tier gates.',
      '先跨视角多仓并行只读会诊，再经禁写回合将发现板转化为目标强绑定的并行施工卡，配合双层门禁与预合并闭环交付。',
    ],
  },
  pr: {
    stats: { machines: '2/3', running: '0', waiting: '1', spend: '$0.12' },
    activeThread: 1,
    threads: [
      { title: ['PR #42 watch & zero-checkout review', 'PR #42 跟进与零检出盲审'], meta: 'git_pr_diff · codex:plus-b' },
      { title: ['Sync cache worker (codex:plus-a hold)', '缓存同步重构（codex:plus-a 冷却）'], meta: 'plus-a -> plus-b ready · 14:00' },
      { title: ['Probe: dist bundle check', '本地探针：构建产物巡检'], meta: 'probe · sha256 · 0 tok' },
    ],
    paneTitle: ['Local Multi-Account Slots, Blind PR Review & Zero-Token Probes', '本地多账号槽位、PR 零检出盲审与零 Token 探针'],
    paneSub: 'ADR-0028 slots · git_pr_diff (hooks off) · Cold handoff · ~/.otto/probes/',
    userMsg: [
      'Keep codex:plus-a and codex:plus-b isolated on linux-box. Run a zero-checkout blind review on PR #42 and let me cold-handoff any rate-limited worker without losing its dirty worktree.',
      '在 linux-box 上隔离运行 codex:plus-a 与 codex:plus-b。对 PR #42 执行零检出盲审，若施工中途触发单个账号限流，让我把未提交 worktree 一键交接给健康槽位。',
    ],
    agentMeta: ['SLOT COOLDOWN + BLIND PR DIFF READY', '按槽位冷却隔离 · 裸对象盲审完成'],
    agentMsg: [
      'codex:plus-a hit its 5h window and parked w_01m89 in idle (worktree preserved, serial slot freed); codex:plus-b stayed healthy and completed the zero-checkout bare-git blind review of PR #42 without touching local dirty files.',
      'codex:plus-a 触及 5 小时限流窗口，会话 w_01m89 已挂起为 idle（保留未提交 worktree 并释放串行槽位）；同机健康的 codex:plus-b 未受牵连，已直接从裸 Git 对象完成 PR #42 零检出盲审。',
    ],
    cardTone: 'warn',
    cardKind: ['SLOT COLD HANDOFF & BLIND REVIEW', '跨槽位冷交接与盲审结论'],
    cardTitle: [
      'codex:plus-a resets at 14:00 — hand off w_01m89 dirty worktree atomically to codex:plus-b?',
      'codex:plus-a 预计 14:00 恢复 — 是否将 w_01m89 未提交 worktree 原子冷交接给 codex:plus-b？',
    ],
    cardBody: [
      'Atomic transaction marks w_01m89 superseded and adopts its exact worktree on plus-b (local credentials never leave disk; hourly SHA-256 probe ran at 0 LLM tokens).',
      '单事务将 w_01m89 标为已接管并在 plus-b 沿用原 worktree 续做（账号凭据绝不离开本机；每小时 SHA-256 本地探针以 0 Token 完成巡检）。',
    ],
    actions: [
      ['Cold handoff to plus-b', '一键冷交接给 plus-b'],
      ['Keep 14:00 auto-resume', '保持 14:00 零开销续跑'],
    ],
    facts: [
      {
        title: ['Local multi-account slots (ADR-0028)', '本地多账号槽位与冷交接（ADR-0028）'],
        body: [
          'Isolates Codex & Claude Code homes under ~/.otto/accounts/ with mirrored config, Web device-code onboarding (zero polling), idle-first auto spread, and slot-scoped cooldowns.',
          '在 ~/.otto/accounts/ 下隔离 Codex 与 Claude Code 独立目录并镜像纯配置，支持网页端设备码零轮询登录、空闲优先分摊与按槽位隔离冷却。',
        ],
      },
      {
        title: ['Zero-checkout PR diff & 0-token probes', '零检出盲审与零 Token 探针'],
        body: [
          'Reads bare git objects with hooks off (same model family never blind-reviews itself); ~/.otto/probes/ scripts consume 0 tokens until triggered (8-hop cap).',
          '直接基于裸 Git 对象计算差异（禁钩子、同家族账号仍禁止互审）；本地签名探针未触发时 0 Token 运行，自动链超 8 跳熔断。',
        ],
      },
    ],
    caption: [
      'Keep multiple local subscriptions isolated with slot-scoped cooldowns and atomic worktree cold handoff, while running zero-checkout PR reviews and local probes safely.',
      '在同一台机器上隔离运行多个订阅账号，按槽位冷却并支持保留 worktree 的一键冷交接，同时安全执行零检出 PR 盲审与零 Token 本地探针。',
    ],
  },
  audit: {
    stats: { machines: '2/3', running: '0', waiting: '0', spend: '$0.24' },
    activeThread: 2,
    threads: [
      { title: ['Control Plane · Budget & Telemetry', '控制面板 · 双账本预算与遥测'], meta: 'Steward USD + Worker tokens' },
      { title: ['Control Plane · Ops & Retention', '控制面板 · 存储健康与留存清理'], meta: '19 tables · FTS5 parity OK' },
      { title: ['Control Plane · Worktree Audit', '控制面板 · Worktree 目录体检'], meta: '4 merged · 1.84 GB' },
    ],
    paneTitle: ['Dual-Ledger Spend, Watermark-Safe Retention & Worktree Audit', '双账本费用归因、水位安全留存清理与工作树清理'],
    paneSub: '9-Tab Control Plane · Telemetry · Ops (reauth-gated) · Worktrees',
    userMsg: [
      'Inspect 7-day Steward vs. local Worker usage across Roles and Projects, dry-run operational retention, and prune merged Git worktrees on mac-studio.',
      '查看各项目与常驻岗位的双账本开销归因，预览水位安全留存清理，并回收 mac-studio 上已合并的旧 worktree 目录。',
    ],
    agentMeta: ['OPS & WORKTREE AUDIT · VERIFIED', '运维体检与目录扫描 · 校验通过'],
    agentMsg: [
      'Steward spend is $0.24/$1.00 today (Role Worker tokens tracked separately without blocking dispatch). Retention dry-run found 42 prunable operational rows (preserving active quietUntil cooldowns, unreplayed webhooks, and chat history); 4 clean merged worktrees (1.84 GB) ready to prune.',
      '今日服务端模型开销 $0.24/$1.00（各岗位本地 Worker Token 独立统计展示、不拦截派工）。留存预览命中 42 条过期运行记录（完整保留静默期去重记录、未重放事件与聊天历史）；扫描到 4 个干净已合并 worktree（1.84 GB）可安全回收。',
    ],
    cardTone: 'ok',
    cardKind: ['REAUTH-GATED OPS & CLEANUP READY', '强认证运维保护 · 可安全执行清理'],
    cardTitle: [
      'Prune 4 merged worktrees (1.84 GB) and 42 expired operational rows (FTS5 18/18 aligned)',
      '清理 4 个已合并 worktree（1.84 GB）与 42 条过期运行记录（FTS5 索引 18/18 对齐）',
    ],
    cardBody: [
      'Mutating Ops actions require recent password/passkey auth (403 reauth_required); connector re-verifies branch & clean status before deleting any worktree.',
      '执行留存清理或重建索引需近期密码/Passkey 强认证（403 reauth_required）；连接器在删除目录前二次核验分支与干净状态。',
    ],
    actions: [
      ['Prune clean worktrees', '清理已合并目录'],
      ['Run retention dry-run', '预览账本留存清理'],
    ],
    facts: [
      {
        title: ['Dual-ledger spend attribution', '双账本核算与岗位归因'],
        body: [
          'Separates Steward orchestrator USD budget from local coding-agent tokens across Threads, Repos, Projects, and Resident Roles.',
          '严格分离服务端协调预算与本地 coding agent 用量，支持按事项、仓库、跨仓项目与常驻岗位多维归因与上下文水位监控。',
        ],
        meter: 24,
        sub: ['Steward today: $0.24 / $1.00 · FTS5 OK', '今日服务端：$0.24 / $1.00 · FTS5 健康'],
      },
      {
        title: ['Watermark-safe retention & verify:prod', '水位安全留存与生产巡检'],
        body: [
          'Retention never touches unprocessed inbox rows, active suggestion cooldowns, or referenced artifacts; verify:prod locks 050–076 schema, slot indexes & auth gates.',
          '清理逻辑严格保护未消费事件、建议静默期及关联诊断产物；verify:prod 单次只读校验 050–076 全量表结构、槽位覆盖索引与路由门禁。',
        ],
      },
    ],
    caption: [
      'Keep long-running deployments fast and auditable with dual-ledger spend visibility, watermark-safe SQLite retention, FTS5 integrity checks, and verified worktree cleanup.',
      '通过双账本费用归因、水位安全的 SQLite 留存清理、FTS5 完整性自检与二次校验的 worktree 回收，让长期运行的自托管实例始终保持清晰可控。',
    ],
  },
};

const QUICKSTARTS = {
  local: {
    label: 'Local dev stack',
    desc: [
      'From a git checkout, one command builds and starts a local Steward (127.0.0.1:8787) and a test connector in a temp directory, then prints a sign-in link:',
      '拉下代码后执行一条命令，即可在临时目录启动本地服务端（127.0.0.1:8787）与测试连接器，并在终端输出登录链接：',
    ],
    lines: [
      `git clone ${REPO_BASE}.git`,
      'cd otto',
      'corepack pnpm install --frozen-lockfile',
      'pnpm local:up',
    ],
  },
  vps: {
    label: 'Linux VPS bundle & smoke check',
    desc: [
      'Build the single-file Node.js bundle on your dev machine, copy dist/node/steward-node.mjs and dist/ui/ to your Linux server behind an HTTPS reverse proxy, and verify health:',
      '在开发机编译单文件产物，将 dist/node/steward-node.mjs 与 dist/ui/ 部署至 Linux 服务器，后续支持一键备份升级与零密钥生产体检：',
    ],
    lines: [
      'corepack pnpm install --frozen-lockfile',
      'corepack pnpm --filter @isaac2ingrid/steward build:node',
      'mkdir -p apps/steward/dist/ui',
      'cp -R apps/steward/ui/. apps/steward/dist/ui/',
      '',
      '# Subsequent upgrades & read-only 050-076 smoke check (with your deploy/*.env):',
      'pnpm deploy:vps',
      'pnpm verify:prod',
    ],
  },
  connect: {
    label: 'macOS / Linux / Windows connector',
    desc: [
      'Install the CLI on any computer with Node.js 22.18+ and a local coding agent, then run the single-use pairing command generated in Workspace -> Machines:',
      '在已安装 Node.js 22.18+ 与本地 coding agent 的电脑上安装 CLI，随后在工作台的「机器 → 生成配对命令」复制一次性配对命令执行：',
    ],
    lines: [
      `npm i -g ${NPM_PKG}`,
      'otto --version',
      '',
      '# Run the single-use command generated in Workspace -> Machines:',
      'otto connect <your-otto-url> <pairing-code>',
      'otto doctor',
      '',
      '# Optional: add isolated local Codex / Claude Code account slots (ADR-0028):',
      'otto account add codex plus-b --priority 100',
      'otto account login codex plus-b --device-auth',
      'otto account list codex',
      '',
      'otto notify on   # optional: enable native OS desktop notifications',
      'otto upgrade     # later: update CLI and restart background service',
    ],
  },
};

const DOCS_ITEMS = [
  {
    path: 'docs/product-charter.md',
    title: ['Product Charter & Philosophy', '产品宪章与产品哲学'],
    desc: [
      'Why Otto is a Personal Engineering Steward above IDEs/ADEs/Harnesses, 8 constitutional principles, and the non-paternalistic 3-source decision loop.',
      'Otto 作为个人工程管家与 ADE 的分水岭、内层强 Harness × 外层管家分层、八条产品宪法与三源非说教决策闭环。',
    ],
  },
  {
    path: 'docs/plan/external-launch-roadmap.md',
    title: ['External Launch Roadmap', '外部推广产品化路线图'],
    desc: [
      'Local-first zero-cost onboarding plan, Track 0 bug fixes, Activity/Diff/Council waves, and external release readiness gates.',
      'Local-First 零成本破冰路径、Track 0 底座扫雷、Activity/Diff/Council 演进波次与面向外部开发者的 10 项验收门槛。',
    ],
  },
  {
    path: 'docs/adr/0028-local-agent-account-slots.md',
    title: ['ADR-0028 · Local Agent Account Slots', 'ADR-0028 · 本地多账号槽位'],
    desc: [
      'Isolated 0o700 Codex & Claude Code homes, mirrored non-auth config, Web device-code onboarding (zero HTTP polling), slot-scoped cooldowns, and atomic worktree cold handoff.',
      '同机隔离多个 Codex / Claude Code 凭据目录、纯配置镜像、网页端设备码零轮询登录、按槽位冷却与保留未提交 worktree 的一键冷交接。',
    ],
  },
  {
    path: 'docs/adr/0027-bounded-role-fanout.md',
    title: ['ADR-0027 · Bounded Role Fan-out', 'ADR-0027 · 有界岗位扇出'],
    desc: [
      '2-4 heterogeneous read-only committees, opt-in autoFanout & concurrency brakes, draftOnly committee-to-plan, and target-bound launch_plan.',
      '2–4 路异构多仓只读会诊、autoFanout 与并发上限保护、禁写回合一键转施工卡，以及 planTargetToken 两步重确认。',
    ],
  },
  {
    path: 'docs/adr/0026-managed-role-skills.md',
    title: ['ADR-0026 · Managed Role Skills', 'ADR-0026 · 岗位托管技能'],
    desc: [
      'SQLite-backed cross-repo Markdown skills (<=8KiB), cached Role index, verbatim Worker injection isolated from blind verifiers, and SHA-256 version binding.',
      '零磁盘污染的 SQLite 跨仓技能库（≤8KiB）、岗位缓存索引、与盲审隔离的服务端直注及建议卡 SHA-256 版本绑定。',
    ],
  },
  {
    path: 'docs/adr/0025-projects-and-thread-dependencies.md',
    title: ['ADR-0025 · Projects & DAG Gates', 'ADR-0025 · 跨仓项目与依赖门禁'],
    desc: [
      'Sessionless #slug cross-repo containers, shared otto-project-spec, deterministic report_done / pr_merged gates, and target-bound confirmations.',
      '无额外会话的 #slug 跨仓项目、共享规范注入、report_done / pr_merged 确定性写闸门与目标仓库强绑定启动确认。',
    ],
  },
  {
    path: 'docs/adr/0024-resident-roles.md',
    title: ['ADR-0024 · Resident Roles & Triage', 'ADR-0024 · 常驻岗位与入站分诊'],
    desc: [
      'Standing @slug responsibilities, scoped repositories, role-layer working notes, read-only webhook routes, and owner-reviewed suggestion queues.',
      '@slug 常驻岗位会话、仓库作用域、岗位层独立记忆、GitHub/GitLab 签名只读分诊路由与待审建议队列。',
    ],
  },
  {
    path: 'docs/adr/0023-conversable-thread-subtopics.md',
    title: ['ADR-0023 · Conversable Threads', 'ADR-0023 · 可对话事项子会话'],
    desc: [
      'Independent non-blocking Thread pi sessions alongside Home, topic-to-matter promotion, and /btw read-only side questions.',
      '与主对话并行不互锁的事项独立子会话、纯讨论话题自动晋升以及零状态改动的 /btw 只读旁问。',
    ],
  },
  {
    path: 'docs/self-hosted.md',
    title: ['Self-Hosted Server Guide', '服务器部署手册'],
    desc: [
      'Node.js 24 + systemd setup, HTTPS/WebSocket reverse proxy, online SQLite backups, deploy:vps / verify:prod (050), and Web Push.',
      'Node.js 24 + systemd 配置、HTTPS/WS 反向代理、SQLite 在线备份、deploy:vps 与 verify:prod（050）生产体检。',
    ],
  },
  {
    path: 'docs/agent-connect.md',
    title: ['Connector Setup & Local Controls', '连接器安装与本地控制'],
    desc: [
      'Native background service on macOS/Linux/Windows, local write policies, --allow-verify gate rules, SHA-256 probes, and desktop notifications.',
      'macOS/Linux/Windows 后台服务、本地写入策略、--allow-verify 硬门禁白名单、本地 SHA-256 探针与系统桌面通知。',
    ],
  },
  {
    path: 'docs/pr-watches.md',
    title: ['PR Watches & Blind Review', 'PR 跟进与零检出盲审'],
    desc: [
      'Confirmation cards, CI failure & conflict triage, 2-hour stalled-head alerts, and zero-checkout cross-engine blind PR review.',
      '确认卡机制、CI 失败与冲突分诊、2 小时停滞去重提醒，以及不触碰本地脏工作区的裸对象跨引擎盲审。',
    ],
  },
  {
    path: 'docs/usage.md',
    title: ['Usage, Webhooks & Owner API', '使用说明、Webhook 与接口'],
    desc: [
      'Everyday routing, 9-tab Control Plane, signed GitHub/GitLab inbound & Role-filtered Feishu/Slack/DingTalk/WeCom outbound webhooks, and Owner API.',
      '日常路由、9 页签控制面、GitHub/GitLab 验签入站与按岗位过滤的飞书 V2 等签名出站 Webhook 及 Owner API。',
    ],
  },
];

const SCENARIO_ORDER = ['threads', 'roles', 'projects', 'fanout', 'pr', 'audit'];
const QS_ORDER = ['local', 'vps', 'connect'];

function detectInitialLang() {
  try {
    const saved = localStorage.getItem('otto.site.lang');
    if (saved === 'zh' || saved === 'en') return saved;
  } catch { /* ignore */ }
  return navigator.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

let currentLang = detectInitialLang();
let currentScenario = 'threads';
let currentQs = 'local';

const pick = (pair) => (Array.isArray(pair) ? pair[currentLang === 'zh' ? 1 : 0] : pair);

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style' && typeof v === 'object') {
      for (const [sp, sv] of Object.entries(v)) node.style.setProperty(sp, sv);
    } else node.setAttribute(k, String(v));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'object' ? child : document.createTextNode(String(child)));
  }
  return node;
}

function nextRoving(list, current, key) {
  const idx = list.indexOf(current);
  if (idx < 0) return null;
  if (key === 'ArrowRight') return list[(idx + 1) % list.length];
  if (key === 'ArrowLeft') return list[(idx - 1 + list.length) % list.length];
  if (key === 'Home') return list[0];
  if (key === 'End') return list[list.length - 1];
  return null;
}

function announce(message) {
  const live = document.getElementById('live-announcer');
  if (!live) return;
  live.textContent = '';
  requestAnimationFrame(() => {
    live.textContent = message;
  });
}

function hydrateLinks() {
  const topLink = document.getElementById('repo-top-link');
  if (topLink) {
    topLink.href = REPO_BASE;
    topLink.target = '_blank';
  }
  const heroCmd = document.getElementById('hero-cmd');
  if (heroCmd) heroCmd.textContent = `npm i -g ${NPM_PKG}`;

  const footerLinks = document.getElementById('footer-links');
  const npmUrl = ['https://www.npmjs.com', 'package', NPM_PKG].join('/');
  footerLinks?.replaceChildren(
    el('a', { href: REPO_BASE, target: '_blank', rel: 'noopener noreferrer' }, 'GitHub'),
    el('a', { href: npmUrl, target: '_blank', rel: 'noopener noreferrer' }, 'npm'),
    el('a', { href: `${REPO_BASE}/blob/main/README.zh-CN.md`, target: '_blank', rel: 'noopener noreferrer' }, '中文 README'),
    el('a', { href: `${REPO_BASE}/blob/main/README.md`, target: '_blank', rel: 'noopener noreferrer' }, 'English README'),
    el('a', { href: `${REPO_BASE}/blob/main/LICENSE`, target: '_blank', rel: 'noopener noreferrer' }, 'MIT License'),
  );
}

function renderDocs() {
  const grid = document.getElementById('docs-grid');
  if (!grid) return;
  grid.replaceChildren(
    ...DOCS_ITEMS.map((doc) =>
      el(
        'a',
        {
          class: 'doc-card',
          href: `${REPO_BASE}/blob/main/${doc.path}`,
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        el(
          'div',
          null,
          el('h3', null, el('span', null, pick(doc.title)), el('span', null, '↗')),
          el('p', null, pick(doc.desc)),
        ),
        el('span', { class: 'doc-path' }, doc.path),
      )),
  );
}

function renderScenario() {
  const data = SCENARIOS[currentScenario];
  if (!data) return;

  for (const id of SCENARIO_ORDER) {
    const btn = document.getElementById(`sc-tab-${id}`);
    if (!btn) continue;
    const active = id === currentScenario;
    btn.setAttribute('aria-selected', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
  }

  document.getElementById('sc-panel')?.setAttribute('aria-labelledby', `sc-tab-${currentScenario}`);
  document.getElementById('mock-machines-stat').textContent = data.stats.machines;
  document.getElementById('mock-running-stat').textContent = data.stats.running;
  document.getElementById('mock-waiting-stat').textContent = data.stats.waiting;
  document.getElementById('mock-spend-stat').textContent = data.stats.spend;

  const threadsWrap = document.getElementById('mock-threads');
  threadsWrap.replaceChildren(
    ...data.threads.map((th, i) =>
      el(
        'div',
        { class: `mock-thread${i === data.activeThread ? ' active' : ''}` },
        el('div', null, pick(th.title)),
        el('small', null, th.meta),
      )),
  );

  document.getElementById('mock-pane-title').textContent = pick(data.paneTitle);
  document.getElementById('mock-pane-sub').textContent = data.paneSub;

  const feed = document.getElementById('mock-feed');
  feed.replaceChildren(
    el('div', { class: 'mock-msg-user' }, pick(data.userMsg)),
    el(
      'div',
      { class: 'mock-msg-agent' },
      el('span', { class: 'mock-msg-meta' }, pick(data.agentMeta)),
      el('div', null, pick(data.agentMsg)),
    ),
    el(
      'div',
      { class: `mock-card${data.cardTone === 'ok' ? ' ok' : ''}` },
      el('span', { class: 'mock-card-kind' }, pick(data.cardKind)),
      el('div', { class: 'mock-card-title' }, pick(data.cardTitle)),
      el('div', { class: 'mock-card-body' }, pick(data.cardBody)),
      el(
        'div',
        { class: 'mock-card-actions' },
        data.actions.map((act, idx) =>
          el('span', { class: `mock-pill-btn${idx === 0 ? ' primary' : ''}` }, pick(act))),
      ),
    ),
  );

  const contextPane = document.getElementById('mock-context-pane');
  contextPane.replaceChildren(
    el('span', { class: 'mock-label' }, pick(COPY.mockContextLabel)),
    ...data.facts.map((fact) =>
      el(
        'div',
        { class: 'mock-fact-box' },
        el('strong', null, pick(fact.title)),
        el('p', null, pick(fact.body)),
        typeof fact.meter === 'number'
          ? el('div', { class: 'mock-meter' }, el('span', { style: { width: `${fact.meter}%` } }))
          : null,
        fact.sub ? el('p', { class: 'tabular' }, pick(fact.sub)) : null,
      )),
  );

  document.getElementById('scenario-caption').textContent = pick(data.caption);
}

function renderQuickstart() {
  const data = QUICKSTARTS[currentQs];
  if (!data) return;

  for (const id of QS_ORDER) {
    const btn = document.getElementById(`qs-tab-${id}`);
    if (!btn) continue;
    const active = id === currentQs;
    btn.setAttribute('aria-selected', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
  }

  document.getElementById('qs-panel')?.setAttribute('aria-labelledby', `qs-tab-${currentQs}`);
  document.getElementById('qs-desc').textContent = pick(data.desc);
  document.getElementById('qs-code-label').textContent = data.label;
  document.getElementById('qs-code').textContent = data.lines.join('\n');
}

function applyLanguage(lang) {
  currentLang = lang === 'en' ? 'en' : 'zh';
  document.documentElement.lang = currentLang === 'zh' ? 'zh-CN' : 'en';
  document.title = pick(COPY.pageTitle);

  try {
    localStorage.setItem('otto.site.lang', currentLang);
  } catch { /* ignore */ }

  for (const btn of document.querySelectorAll('[data-lang]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.lang === currentLang));
  }

  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.dataset.i18n;
    if (key && COPY[key]) {
      if (node.dataset.copied === 'true') {
        node.textContent = pick(COPY.copiedBtn);
      } else {
        node.textContent = pick(COPY[key]);
      }
    }
  }

  renderScenario();
  renderQuickstart();
  renderDocs();
}

hydrateLinks();

for (const btn of document.querySelectorAll('[data-lang]')) {
  btn.addEventListener('click', () => applyLanguage(btn.dataset.lang));
}

const scenarioTablist = document.getElementById('scenario-tablist');
scenarioTablist?.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-scenario]');
  if (!btn) return;
  currentScenario = btn.dataset.scenario;
  renderScenario();
  btn.focus({ preventScroll: true });
});
scenarioTablist?.addEventListener('keydown', (event) => {
  const next = nextRoving(SCENARIO_ORDER, currentScenario, event.key);
  if (!next) return;
  event.preventDefault();
  currentScenario = next;
  renderScenario();
  document.getElementById(`sc-tab-${next}`)?.focus({ preventScroll: true });
});

const qsTablist = document.getElementById('qs-tablist');
qsTablist?.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-qs]');
  if (!btn) return;
  currentQs = btn.dataset.qs;
  renderQuickstart();
  btn.focus({ preventScroll: true });
});
qsTablist?.addEventListener('keydown', (event) => {
  const next = nextRoving(QS_ORDER, currentQs, event.key);
  if (!next) return;
  event.preventDefault();
  currentQs = next;
  renderQuickstart();
  document.getElementById(`qs-tab-${next}`)?.focus({ preventScroll: true });
});

for (const btn of document.querySelectorAll('[data-copy-target]')) {
  btn.addEventListener('click', async () => {
    const targetId = btn.dataset.copyTarget;
    const source = targetId ? document.getElementById(targetId) : null;
    const text = source?.textContent?.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      btn.dataset.copied = 'true';
      btn.textContent = pick(COPY.copiedBtn);
      announce(pick(COPY.copiedBtn));
      clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(() => {
        delete btn.dataset.copied;
        btn.textContent = pick(COPY.copyBtn);
      }, 1800);
    } catch { /* clipboard unavailable */ }
  });
}

applyLanguage(currentLang);
