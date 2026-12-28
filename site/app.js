// Self-contained interactive controller for Otto's static showcase site.
// Zero dependencies, zero HTML sinks (pure DOM nodes & textContent), full keyboard roving tabs.

const REPO_BASE = ['https://github.com', 'Isaac-ingrid', 'otto'].join('/');
const NPM_PKG = '@isaac2ingrid/otto';

const COPY = {
  pageTitle: ["Otto · Build more. Keep control.", "Otto · 一个人，做得更多，依然心中有数。"],
  navPreview: ["Workflows", "工作流"],
  navArch: ["Architecture", "架构"],
  navBoundaries: ["Design notes", "设计取舍"],
  navQuickstart: ["Setup", "安装运行"],
  navDocs: ["Docs", "文档"],
  heroEyebrow: ["Open source · Personal Engineering Steward", "开源 · 个人工程管家"],
  heroTitle: ["Build more. Keep control.", "一个人，做得更多，依然心中有数。"],
  heroLead: ["Your local agent writes the code. Otto keeps the decisions, constraints and evidence in one Thread across sessions. Review the diff on your phone or take over in your IDE.", "本地 Agent 写代码，Otto 把决定、约束和验证依据留在同一个事项里。隔天换个会话也能接着做。你可以在手机上审阅变更，也可以回到 IDE 亲自接手。"],
  heroCtaStart: ["Start locally", "本机启动"],
  heroCtaPreview: ["Explore workflows", "浏览工作流"],
  copyBtn: ["Copy", "复制"],
  copiedBtn: ["Copied", "已复制"],
  heroNote: ["Node 24 · Requires a release with the matching Steward archive. No Steward API key for read-only checks. Agent charges may apply. Sleep pauses background checks and remote monitoring.", "Node 24 · 需使用带配套 Steward 归档的发行版。只读委托无需管家 API 密钥，本地 Agent 仍可能计费。电脑休眠时，后台巡检和远程监控暂停。"],
  factAgents: ["pi · Claude Code · Codex CLI · OpenCode · Agentica · dsh · zcode · command", "本地工具 · pi · Claude Code · Codex CLI · OpenCode · Agentica · dsh · zcode · command"],
  factOS: ["Connector · macOS / Linux / Windows", "连接器 · macOS / Linux / Windows"],
  factHost: ["Steward · Local / Docker / Linux VPS / Cloudflare Workers", "管家 · 本机 / Docker / Linux VPS / Cloudflare Workers"],
  previewKicker: ["Workspace", "工作台"],
  previewTitle: ["Six decisions in a release", "一次发布中的六个决定"],
  previewSub: ["Follow a login change from review to rollout. Select a tab or use ← and →. These examples use illustrative data and controls.", "从登录功能的审阅到上线。点击页签或按 ← 和 → 切换场景。面板中的数据和按钮仅供演示。"],
  scTabActivity: ["Activity & diff", "动态与审阅"],
  scTabTakeover: ["Takeover", "人工接管"],
  scTabCouncil: ["Council", "独立会诊"],
  scTabConstraints: ["Constraints", "跨天接力"],
  scTabWatches: ["Watches & Slack", "巡检与 Slack"],
  scTabSlots: ["Slots & ops", "槽位与运维"],
  mockThreadsLabel: ["Release threads", "发布事项"],
  mockMachinesLabel: ["Computers", "电脑"],
  mockContextLabel: ["What Otto checks", "核对项"],
  mockMachines: ["Machines", "机器"],
  mockRunning: ["Running", "运行中"],
  mockNeeds: ["Needs you", "待处理"],
  mockOffline: ["Offline", "离线"],
  archKicker: ["Architecture", "系统架构"],
  archTitle: ["One ledger, local execution", "一本账，分头执行"],
  archSub: ["Run otto local over loopback or keep Steward online with Docker, a Linux VPS or Cloudflare Workers. Remote Connectors open outbound WSS connections. A sleeping computer cannot run local tasks.", "otto local 使用本机回环地址。要让管家持续在线，可用 Docker、Linux VPS 或 Cloudflare Workers。远端连接由连接器通过 WSS 主动发起。电脑休眠期间无法执行本机任务。"],
  svgT1Title: ["Workspace", "工作台"],
  svgT1B1: ["Activity · Unified / Split diff", "动态 · 单栏与双栏审阅"],
  svgT1B2: ["Owner approval · /to-otto", "所有者审批 · /to-otto"],
  svgT1B3: ["Slack & bots · separate identities", "Slack 与外部 Bot 独立鉴权"],
  svgLink1: ["Sync", "同步"],
  svgT2Title: ["Local or self-hosted 24/7", "本机或全天自托管"],
  svgT2B1: ["Durable constraints · DAG", "持久约束 · 依赖图"],
  svgT2B2: ["Watches · bounded consults", "意图巡检 · 有界咨询"],
  svgT2B3: ["SQLite ledger · 050–093", "SQLite 账本 · 050–093"],
  svgLink2Top: ["WSS", "WSS"],
  svgLink2Bot: ["Outbound", "出站"],
  svgT3B1: ["Local agents · account slots", "本地 Agent · 账号槽位"],
  svgT3B2: ["Worktrees · takeover freeze", "独立工作树 · 接管冻结"],
  svgT3B3: ["Revision checks · local gates", "版本核验 · 本地门禁"],
  pillarATag: ["01 / Steward", "01 / 管家"],
  pillarATitle: ["Keep the next step visible", "记得下一步做什么"],
  pillarABody: ["Threads hold decisions across machines. Leased wakes resume scheduled work after an interruption. Quiet hours defer eligible alerts.", "事项跨机器保留决策。唤醒租约让调度任务在中断后恢复。安静时段内，部分提醒延后发送。"],
  pillarBTag: ["02 / Connector", "02 / 连接器"],
  pillarBTitle: ["Choose the working directory", "由你指定工作目录"],
  pillarBBody: ["Repositories and local agent credentials stay on the machine. Reports, requested diffs and evidence can send code to Steward. No inbound port is needed on a coding computer.", "仓库和本地 Agent 凭据留在开发机。报告、按需读取的差异和证据可能把代码传给管家。开发机无需开放入站端口。"],
  pillarCTag: ["03 / Workspace", "03 / 工作台"],
  pillarCTitle: ["Decide where authority begins", "分清谁能授权"],
  pillarCBody: ["Review a request in Activity. Manage watches under Automations and external bots and Slack under Settings → Security & API. The Control Plane has ten tabs, including Recipes.", "在「动态」中审阅请求，在「调度与盯盘」管理巡检，到「设置 → 安全与令牌」配置外部 Bot 和 Slack。控制面共十个页签，包含「配方」。"],
  boundKicker: ["Design notes", "设计取舍"],
  boundTitle: ["What happens at the boundaries?", "遇到边界时，谁来决定？"],
  boundSub: ["A stale patch, an unavailable machine or a message from outside can change what Otto may do next.", "补丁过期、机器离线或收到外部消息时，Otto 能做的事也随之改变。"],
  bound1Tag: ["Review", "审阅"],
  bound1Title: ["The patch changed after review", "审阅后补丁又变了"],
  bound1Body: ["Steward and Connector recheck the revision. Stale comments stay in draft until you verify the new lines. A comment grants no additional write access.", "管家与连接器复核版本，过期批注保留为草稿，等你重新核对行号。批注不会增加写权限。"],
  bound2Tag: ["Control", "控制权"],
  bound2Title: ["You need the keyboard", "你要亲自改几行"],
  bound2Body: ["Owner Takeover freezes automated writes at both ends. Return a clean worktree after pushing. Otto checks the remote SHA before review.", "人工接管在两端冻结自动写入。推送后交回干净的工作树。Otto 先核验远端 SHA，再验收。"],
  bound7Tag: ["Continuity", "接续"],
  bound7Title: ["A decision outlives the session", "会话结束，决定依然有效"],
  bound7Body: ["Confirmed constraints live outside the session. Forgetting text invalidates old briefs but cannot erase an external agent’s running context.", "已确认约束保存在会话之外。遗忘正文会使旧简报失效，但无法擦除正在运行的外部 Agent 已读到的内容。"],
  bound8Tag: ["Evidence", "证据"],
  bound8Title: ["Two agents share a model family", "两个 Agent 用了同一家族的模型"],
  bound8Body: ["Different account names do not establish diversity. Council checks observed model families and baselines. A separate blind gate evaluates the patch.", "不同账号不能证明模型异构。会诊核对实际模型家族和代码基线，补丁仍需经过独立的盲审门禁。"],
  bound3Tag: ["Sharing", "分享"],
  bound3Title: ["A report needs a second reader", "请别人看一份报告"],
  bound3Body: ["Black out sensitive pixels before freezing a screenshot copy. Earlier shares stay unchanged. Ordinary /s/ links remain read-only and revocable.", "分享前手动框选敏感区域，冻结不可逆打码的截图副本。旧分享不变，普通 /s/ 链接只读、可撤销。"],
  bound4Tag: ["Delegation", "委托"],
  bound4Title: ["A Slack message asks for a write", "Slack 消息要求写入"],
  bound4Body: ["Slack and scoped eb1.* bots cannot approve writes. Keep Owner API tokens private. Use the scoped event feed for trusted automation.", "Slack 和使用 eb1.* 凭据的外部 Bot 无权批准写入。妥善保管 Owner API 令牌，可信自动化可按权限订阅事件。"],
  bound5Tag: ["Consultation", "咨询"],
  bound5Title: ["Another role has the answer", "另一个岗位已有答案"],
  bound5Body: ["Check artifacts first. Consult and Review share a root budget. Review binds to one revision. Status never wakes another agent.", "先查产物。咨询和复核共享根请求预算，复核只对指定版本有效。查状态不会唤醒其他 Agent。"],
  bound6Tag: ["Automation", "自动化"],
  bound6Title: ["An event arrives during a rollout", "发布期间收到新事件"],
  bound6Body: ["Signed inbound adapters route GitHub, GitLab, Linear and generic events. Declarative recipes preserve approval gates. A draining Connector declines new work.", "入站适配器核验 GitHub、GitLab、Linear 或通用来源的签名。声明式配方保留审批门禁，排空中的连接器暂停接单。"],
  bound9Tag: ["Recovery", "容灾"],
  bound9Title: ["A model hits a limit", "模型遇到限流"],
  bound9Body: ["With your approval and a daily budget, one backup can finish a text answer after no tools or only successful approved reads. Workers can step down within the same engine using profile settings.", "经你批准并设定每日预算，管家在未用工具或只完成白名单读取时可用备用模型补答一次。Worker 可按画像在同一引擎内降档。"],
  bound10Tag: ["Machines", "机器"],
  bound10Title: ["A machine is low on memory", "一台电脑内存紧张"],
  bound10Body: ["Request a snapshot of CPU, memory and disk usage. It stays in memory. New automatic dispatches favor eligible machines under less pressure. Explicit choices come first.", "按需查看 CPU、内存和磁盘快照，详情只留在内存。自动新派工优先选择压力较低的合格机器，手动指定优先。"],
  bound11Tag: ["Feedback", "团队标注"],
  bound11Title: ["A reviewer spots a problem", "同事在截图上标出了问题"],
  bound11Body: ["Issue a separate /f/:token link. Comments start in your private inbox. Only you can publish them or confirm a repair draft. A comment grants no write access.", "单独签发 /f/:token 评审链接。批注默认只进你的团队标注收件箱。只有你能发布或确认生成返修草稿，批注不授予写权限。"],
  bound12Tag: ["Timeline", "时间轴"],
  bound12Title: ["A bug lasts a fraction of a second", "问题一闪而过"],
  bound12Body: ["Pause a private clip and mark a timestamp. Each clip is limited to 15 seconds and 8 MiB. If upload fails, supplied keyframes stay in the report. Public links omit video.", "暂停私有视频，在时间轴上定位并标注。每段最长 15 秒、最大 8 MiB。上传失败时保留随附关键帧，公开链接不含视频。"],
  qsKicker: ["Setup", "安装运行"],
  qsTitle: ["Start on one computer", "从一台电脑开始"],
  qsSub: ["Use a matching local release, host your own always-on Steward or pair another computer. Managed Otto Cloud and E2EE Relay are future plans.", "选用配套发行版在本机运行，也可自托管常在线的管家，再配对其他电脑。托管版 Otto Cloud 和端到端加密中继仍在规划中。"],
  qsTabLocal: ["Local-First", "本机优先"],
  qsTabVps: ["24/7 cloud", "全天自托管"],
  qsTabConnect: ["Connect computers", "接入电脑"],
  docsKicker: ["Reference", "参考资料"],
  docsTitle: ["Guides and design decisions", "操作指南与架构决策"],
  docsSub: ["Read the guides and decisions through ADR-0033. Repository checks block Oxlint warnings, scan the AST for unsafe DOM operations and run repo-hygiene on links, migrations and package boundaries.", "查阅指南和截至 ADR-0033 的架构决策。仓库门禁阻断 Oxlint 警告，用 AST 扫描危险 DOM 操作，并用 repo-hygiene 核对链接、迁移和包边界。"],
  footerCopy: ["Otto · MIT License", "Otto · MIT 许可证"]
};

const SCENARIOS = {
  activity: {
    paneTitle: ["Activity · Review changes", "动态 · 审阅变更"],
    paneSub: "session.ts · L42",
    diff: ["− retry(error)", "+ retry(networkError)"],
    userMsg: ["Why does a failed login retry twice?", "登录失败为什么重试了两次？"],
    agentMeta: ["Split diff · 84f1ac2", "双栏差异 · 84f1ac2"],
    agentMsg: ["The client retries every failure. Line 42 needs to distinguish an expired session from a network error.", "客户端对所有失败都重试了。第 42 行需要区分会话过期和网络错误。"],
    cardKind: ["Inline comment · new line 42", "行级批注 · 新版第 42 行"],
    cardTitle: ["Retry only on network failure.", "只在网络故障时重试。"],
    cardBody: ["Switch between Unified and Split. Both Steward and Connector check the reviewed revision before direct repair.", "可切换单栏和双栏。直发返修前，管家与连接器都要核对所审版本。"],
    actions: [
      ["Ask Otto to revise", "交给 Otto 返修"],
      ["Send to original Agent", "直发原 Agent"]
    ],
    facts: [
      {
        title: ["Needs you", "待处理"],
        body: ["Blocking approvals cannot collapse. New blockers appear separately while the mobile list keeps its order for this visit.", "阻塞审批不可折叠。手机列表在本次浏览期间顺序固定，新增阻塞项单独展示。"]
      },
      {
        title: ["Undo", "撤销"],
        body: ["Some low-risk actions wait briefly before submission. High-risk actions require confirmation.", "部分低风险操作延迟提交，允许撤销。高风险操作需要确认。"]
      }
    ],
    caption: ["Activity reads the ledger. Open sandboxed HTML evidence before deciding, or share a redacted, expiring read-only link.", "「动态」从账本汇总待办。可先看沙箱中的 HTML 证据，或分享有时限的脱敏只读链接。"]
  },
  takeover: {
    paneTitle: ["Owner Takeover", "人工接管"],
    paneSub: "mac-studio · otto/login",
    userMsg: ["I’ll reproduce this one in my IDE.", "我用自己的 IDE 复现这个问题。"],
    agentMeta: ["Owner in control", "人工处理中"],
    agentMsg: ["Automated writes are frozen on Steward and Connector. Open the managed worktree on mac-studio in your IDE or CLI.", "管家和连接器都已冻结自动写入。在 mac-studio 上用 IDE 或命令行打开受管工作树。"],
    cardKind: ["Return for review", "交回验收"],
    cardTitle: ["Push your fix and stop editing.", "推送修复并停止编辑。"],
    cardBody: ["Otto checks the original branch, clean worktree and remote SHA. A mismatch leaves the freeze in place.", "Otto 核对原分支、工作树是否干净以及远端 SHA。核验失败则继续冻结。"],
    actions: [
      ["Return for review", "交回验收"],
      ["Keep working manually", "继续人工处理"]
    ],
    facts: [
      {
        title: ["Take over", "接管"],
        body: ["Start in Workspace on a settled write task with a managed worktree and a remote.", "从工作台发起。写任务须已结算，使用受管工作树且配置了远端。"]
      },
      {
        title: ["/to-otto", "/to-otto"],
        body: ["Pasted text is untrusted reference material. Enter your own instruction, preview the target and confirm.", "粘贴内容仅作不可信参考。另写自己的指令，预览目标后再确认。"]
      }
    ],
    caption: ["Takeover gives you the worktree. Use /to-otto to bring a task from another tool into a Thread.", "人工接管让你接手工作树。要把别处的任务交进事项，用 /to-otto。"]
  },
  council: {
    paneTitle: ["Verified Team Council", "异构会诊"],
    paneSub: "auth · 84f1ac2",
    userMsg: ["Is one retry safe for older clients?", "旧版客户端可以安全地重试一次吗？"],
    agentMeta: ["Independent read-only seats", "只读席位 · 独立盲评"],
    agentMsg: ["Both seats read the same verified baseline. One assumes the request is idempotent. The other found a client that sends a second token.", "两席读取的基线一致且已核验。一席假设请求幂等，另一席找到了会发送第二个令牌的旧客户端。"],
    cardKind: ["Council Matrix", "会诊矩阵"],
    cardTitle: ["Keep the minority warning.", "保留少数意见中的警告。"],
    cardBody: ["Compare assumptions and disconfirming evidence. Run the legacy client test before approving rollout.", "对照两席的假设与反证。批准发布前，先补跑旧版客户端测试。"],
    actions: [
      ["Review evidence", "检查证据"],
      ["View assumptions", "查看假设"]
    ],
    facts: [
      {
        title: ["Evidence manifest", "证据清单"],
        body: ["Check observed modelFamily diversity and each seat’s actual baseline. Extra logins alone do not qualify.", "按实测 modelFamily 核对异构性，逐席核对基线。增加账号并不算异构。"]
      },
      {
        title: ["Living Playbook", "岗位工作法"],
        body: ["Turn “always test old clients” into a rule diff. Adoption and Undo check the base revision with CAS.", "把“每次都测旧客户端”整理成规则差异。采纳和撤销都用 CAS 检查基准版本。"]
      }
    ],
    caption: ["Export a Role Bundle or preview one before importing it. Independent advice remains separate from the blind quality gate.", "可导出岗位包，导入前先预览。独立会诊与盲审门禁分别执行。"]
  },
  constraints: {
    paneTitle: ["Durable constraints", "持久约束"],
    paneSub: "auth · v3",
    userMsg: ["Keep the public login API unchanged.", "保持登录接口对外兼容。"],
    agentMeta: ["Milestone · regression reproduced", "里程碑 · 已复现回归"],
    agentMsg: ["Your confirmed boundary lives in sh_thread_constraint. A continuation brief records the failing client and the remaining test.", "已确认的边界保存在 sh_thread_constraint 中。接续简报记下出错的客户端和待补的测试。"],
    cardKind: ["Cross-engine handoff", "跨引擎接力"],
    cardTitle: ["Continue on the same worktree.", "在原工作树继续。"],
    cardBody: ["The previous writer steps down first. The next engine receives current constraints and a checked continuation brief.", "原执行者先退出，新引擎收到现行约束和核对过的接续简报。"],
    actions: [
      ["Review brief", "查看简报"],
      ["View constraints", "查看约束"]
    ],
    facts: [
      {
        title: ["Release or forget", "解除或遗忘"],
        body: ["Replacing a rule preserves its history. Forget text clears its body and invalidates old briefs.", "替换后，旧规则保留在历史中。遗忘会清除正文，使旧简报失效。"]
      },
      {
        title: ["Idle preparation", "空闲准备"],
        body: ["Prepare without rotating the session. Recheck versions on resume. Smart preparation may incur charges.", "空闲时先准备，暂不换会话。恢复时再核对版本。智能整理可能计费。"]
      }
    ],
    caption: ["Choose on_demand, idle_prepare (default) or experimental idle_smart. A rollover preserves confirmed constraints.", "可选 on_demand、默认的 idle_prepare 或实验性的 idle_smart。切换会话后仍保留已确认约束。"]
  },
  watches: {
    paneTitle: ["Intent Watches · Look around", "意图巡检 · 主动巡检"],
    paneSub: "Slack · #release",
    userMsg: ["Watch the login PR and flag new failures.", "盯住登录 PR，有新失败再告诉我。"],
    agentMeta: ["L0 · Event + Delta + Time", "L0 · 事件、变化与时间"],
    agentMsg: ["A new check failed. The zero-token preflight detected a changed fingerprint. The restricted Inspection Turn can suggest a next step.", "检查出现新失败。零 Token 预检发现指纹变化，受限巡检回合可以提出下一步建议。"],
    cardKind: ["Slack · @mention / DM", "Slack · @提及或私信"],
    cardTitle: ["The author asked to rerun CI.", "作者想重跑 CI。"],
    cardBody: ["Otto acknowledges receipt promptly (fast ACK). A durable outbox routes replies to the original discussion. Write approvals stay in Workspace.", "快速确认收件后，通过持久化发件箱在原讨论串回复。写入审批留在工作台。"],
    actions: [
      ["Review in Workspace", "回工作台审阅"],
      ["Inspect evidence", "查看证据"]
    ],
    facts: [
      {
        title: ["Four watch types", "四类巡检"],
        body: ["Follow a PR, flag stalled work, run an approved probe or summarize project progress. Duplicate findings across roles appear once.", "跟进 PR、停滞事项、已授权探针或项目进展。跨岗位的重复发现合并展示。"]
      },
      {
        title: ["Consult / Review", "咨询与复核"],
        body: ["Read artifacts first. Isolate blind review. Limit depth, concurrency, requests, rounds and cost with expiry.", "先查产物，隔离盲审。限制深度、并发、请求量、轮次以及费用与有效期。"]
      }
    ],
    caption: ["Status never wakes another agent. External bots use scoped eb1.* credentials and cannot act as the owner.", "查状态不会唤醒其他 Agent。外部 Bot 使用限定权限的 eb1.* 凭据，不能冒充所有者。"]
  },
  slots: {
    paneTitle: ["Projects · Dependency graph", "项目 · 依赖图"],
    paneSub: "#login · api → web",
    userMsg: ["Can the web client update start now?", "现在可以更新网页端了吗？"],
    agentMeta: ["Prerequisite satisfied", "前置条件已满足"],
    agentMsg: ["The API change landed. The web Thread is ready. One Codex slot is cooling down and a second slot is available.", "接口变更已合入。网页端事项解除阻塞。一个 Codex 槽位正在冷却，另一个可用。"],
    cardKind: ["Write approval", "写入审批"],
    cardTitle: ["Confirm the target repository.", "确认目标仓库。"],
    cardBody: ["The project DAG unlocks the next step. Confirm web-app on mac-studio before starting the write.", "项目依赖图解锁下一步。写入前，请确认目标是 mac-studio 上的 web-app。"],
    actions: [
      ["Confirm target", "确认目标"],
      ["Review plan", "查看方案"]
    ],
    facts: [
      {
        title: ["Account slots", "账号槽位"],
        body: ["Codex CLI and Claude Code keep separate local logins. A draining Connector stops accepting new work.", "Codex CLI 和 Claude Code 可分别保留多个本机登录。排空期间连接器暂停接单。"]
      },
      {
        title: ["SQLite · 050–093", "SQLite · 050–093"],
        body: ["On a configured VPS, pnpm verify:prod checks schema, service health and bundle alignment.", "在已配置的 VPS 上，pnpm verify:prod 检查表结构、服务健康和部署包一致性。"]
      }
    ],
    caption: ["Trusted clients can read the scoped Owner API event feed. Signed inbound events and recipes keep their own permission boundaries.", "可信客户端可按权限读取 Owner API 事件流。签名入站事件和配方沿用各自的权限边界。"]
  }
};

const QUICKSTARTS = {
  local: {
    label: "Node 24 · Local-First",
    desc: ["Use a release with the matching Steward archive. Keep the terminal open, visit the printed URL and use LOGIN_PASSWORD from ~/.otto-local/login.json. Add a directory under Machines. Run a read-only check without a Steward API key. You’re done when the Thread shows a report and Git evidence.", "选择带配套 Steward 归档的发行版。保留终端，访问打印的地址，用 ~/.otto-local/login.json 中的 LOGIN_PASSWORD 登录。在「机器」添加目录，无需管家 API 密钥即可执行只读检查。事项中出现报告和 Git 证据即完成。"],
    lines: [
      "npx @isaac2ingrid/otto local"
    ],
    note: ["Local agents may charge. Sleep pauses background checks and remote monitoring. Preview diagnostics with otto doctor --bundle. For an isolated dev stack in a checkout, run corepack pnpm install --frozen-lockfile then pnpm local:up.", "本地 Agent 可能计费。电脑休眠会暂停后台巡检和远程监控。用 otto doctor --bundle 预览诊断包。需要隔离的开发环境，可在仓库执行 corepack pnpm install --frozen-lockfile，再运行 pnpm local:up。"]
  },
  vps: {
    label: "Docker Compose · 127.0.0.1:8787",
    desc: ["For Docker, set OTTO_VERSION to a published tag, OTTO_PUBLIC_ORIGIN to your HTTPS origin and LOGIN_PASSWORD to a unique password of 15+ characters. Run from the repo root behind a WebSocket-capable HTTPS proxy.", "使用 Docker 时，设置已发布的镜像标签 OTTO_VERSION、站点 HTTPS 源 OTTO_PUBLIC_ORIGIN 和至少 15 个字符的独立密码 LOGIN_PASSWORD。在仓库根目录运行，并配置支持 WebSocket 的 HTTPS 反向代理。"],
    lines: [
      "docker compose -f deploy/docker-compose.yml up -d"
    ],
    note: ["For a separate Node 24 / systemd VPS deployment, follow the runbook. On a configured target, pnpm deploy:vps needs owner authorization. Then pnpm verify:prod checks the bundle, health, authentication and SQLite schema 050–093.", "单独部署 Node 24 与 systemd 版 VPS 请参照运维手册。在已配置的目标上，经所有者授权才执行 pnpm deploy:vps，再用 pnpm verify:prod 核对部署包、健康状态、认证和 SQLite 结构 050–093。"]
  },
  connect: {
    label: "Node.js 22.18+ · Connector",
    desc: ["Local mode pairs automatically. For a remote Steward, sign in to a local coding agent. Open Machines → Add a machine → Create pairing command. Replace the placeholders with your URL and single-use code, then authorize a directory.", "本地模式自动配对。要接入远端管家，先登录本地 Agent。打开「机器 → 添加机器 → 生成配对命令」。用你的地址和一次性配对码替换占位符，配对后再授权目录。"],
    lines: [
      "npm install --global @isaac2ingrid/otto",
      "otto connect <url> <code>",
      "otto doctor",
      "otto account list"
    ],
    note: ["Check that the machine is online. Enable desktop alerts with otto notify on. For a planned upgrade, otto upgrade --drain waits for running work to finish.", "确认机器在线。用 otto notify on 开启桌面通知。计划升级时，otto upgrade --drain 会等待在途任务结束。"]
  }
};

const DOCS_ITEMS = [
  {
    path: "docs/product-charter.md",
    title: ["Product charter", "产品宪章"],
    desc: ["What belongs to the owner, Steward and coding agent.", "人、管家和本地编码工具各自负责什么。"]
  },
  {
    path: "docs/plan/external-launch-roadmap.md",
    title: ["Launch roadmap", "对外发布路线图"],
    desc: ["Self-hosting today and the boundaries of future hosting plans.", "当前的自托管方案与后续托管计划。"]
  },
  {
    path: "docs/design/local-first.md",
    title: ["Local-First guide", "本地运行指南"],
    desc: ["Release pairing, phone access, diagnostics and offline migration.", "配套发行物、手机访问、诊断与离线迁移。"]
  },
  {
    path: "docs/self-hosted.md",
    title: ["VPS runbook", "VPS 运维手册"],
    desc: ["HTTPS, systemd, backups and upgrades.", "HTTPS、systemd、备份与升级。"]
  },
  {
    path: "docs/agent-connect.md",
    title: ["Connector runbook", "连接器手册"],
    desc: ["Pair a computer and control directory access.", "配对电脑，限定可访问的目录。"]
  },
  {
    path: "docs/usage.md",
    title: ["Workspace & API", "工作台与 API"],
    desc: ["Authentication, tokens and webhook setup.", "身份验证、令牌和 Webhook 配置。"]
  },
  {
    path: "docs/pr-watches.md",
    title: ["PR follow-up", "PR 跟进"],
    desc: ["Check CI, review delays and inspect a PR without checkout.", "跟进 CI 和评审进度，零检出审阅 PR。"]
  },
  {
    path: "docs/design/node-host.md",
    title: ["Host architecture", "宿主架构"],
    desc: ["How Node and Cloudflare Workers run the same Steward.", "Node 和 Cloudflare Workers 如何运行同一套管家逻辑。"]
  },
  {
    path: "docs/adr/0023-local-first-onboarding-and-model-optional.md",
    title: ["ADR-0023 · Local runtime", "ADR-0023 · 本地运行"],
    desc: ["Delegate a read-only check without a Steward key.", "无需管家密钥即可发起只读检查。"]
  },
  {
    path: "docs/adr/0024-activity-surface-diff-review-and-decision-economy.md",
    title: ["ADR-0024 · Activity & review", "ADR-0024 · 动态与审阅"],
    desc: ["Keep approvals visible and anchor comments to a revision.", "保留阻塞审批，让行级批注绑定到所审版本。"]
  },
  {
    path: "docs/adr/0022-owner-takeover.md",
    title: ["ADR-0022 · Owner Takeover", "ADR-0022 · 人工接管"],
    desc: ["Freeze automation and return a pushed commit for review.", "冻结自动写入，按已推送的提交验收。"]
  },
  {
    path: "docs/adr/0029-external-delegation-scoped-bots-and-slack-loop.md",
    title: ["ADR-0029 · External delegation", "ADR-0029 · 外部委托"],
    desc: ["Separate /to-otto, scoped bots and Slack from owner approval.", "区分交入资料、外部 Bot 和 Slack 消息的权限。"]
  },
  {
    path: "docs/adr/0025-durable-thread-constraints-and-idle-context.md",
    title: ["ADR-0025 · Durable constraints", "ADR-0025 · 持久约束"],
    desc: ["Carry confirmed decisions into a fresh session.", "换会话后继续遵守已确认的决定。"]
  },
  {
    path: "docs/adr/0026-verified-team-council-and-living-playbook.md",
    title: ["ADR-0026 · Council & Playbook", "ADR-0026 · 会诊与岗位工作法"],
    desc: ["Verify independent evidence and revise role rules.", "核对会诊依据，修订岗位规则。"]
  },
  {
    path: "docs/adr/0027-intent-watches-and-look-around-inspection.md",
    title: ["ADR-0027 · Intent Watches", "ADR-0027 · 意图巡检"],
    desc: ["Decide when a change deserves attention.", "设定哪些变化值得提醒。"]
  },
  {
    path: "docs/adr/0028-bounded-inter-agent-consultation-and-cross-role-review.md",
    title: ["ADR-0028 · Bounded consultation", "ADR-0028 · 有界咨询"],
    desc: ["Limit requests, review rounds, cost and lifetime.", "限制请求数、复核轮次、费用和有效期。"]
  },
  {
    path: "docs/adr/0030-steward-model-resilience-and-safe-recovery.md",
    title: ["ADR-0030 · Model recovery", "ADR-0030 · 模型容灾"],
    desc: ["Limit fallback to a single budgeted text reply.", "限定备用模型的补答次数与每日预算。"]
  },
  {
    path: "docs/adr/0031-machine-resource-snapshots-and-pressure-dispatch.md",
    title: ["ADR-0031 · Machine pressure", "ADR-0031 · 机器压力"],
    desc: ["Request a snapshot and rank eligible machines.", "按需查看资源快照，按压力选机。"]
  },
  {
    path: "docs/adr/0032-moderated-external-artifact-feedback.md",
    title: ["ADR-0032 · Feedback inbox", "ADR-0032 · 团队标注收件箱"],
    desc: ["Review private comments on frozen evidence.", "审核针对冻结证据的私有批注。"]
  },
  {
    path: "docs/adr/0033-bounded-media-storage-and-temporal-annotations.md",
    title: ["ADR-0033 · Media timeline", "ADR-0033 · 媒体时间轴"],
    desc: ["Mark private clips and revisit a timestamp.", "标注私有视频，按时间戳回看。"]
  },
  {
    path: "docs/adr/0014-local-agent-account-slots.md",
    title: ["ADR-0014 · Account slots", "ADR-0014 · 账号槽位"],
    desc: ["Isolate local sign-ins and quota cooldowns.", "隔离本机登录状态与额度冷却。"]
  },
  {
    path: "docs/adr/0015-always-on-governance-and-quiet-routing.md",
    title: ["ADR-0015 · Quiet routing", "ADR-0015 · 安静时段"],
    desc: ["Route notifications and recover scheduled work.", "按时段分发通知，恢复定时任务。"]
  },
  {
    path: "docs/adr/0016-cross-engine-in-place-handoff.md",
    title: ["ADR-0016 · In-place handoff", "ADR-0016 · 原地接力"],
    desc: ["Switch engines on the same machine with a single writer.", "在同一台机器上更换引擎，保持单写者。"]
  },
  {
    path: "docs/adr/0017-sandboxed-html-artifacts-and-visual-evidence.md",
    title: ["ADR-0017 · HTML evidence", "ADR-0017 · HTML 证据"],
    desc: ["Inspect visual reports in a restricted frame.", "在沙箱中查看可视化报告。"]
  },
  {
    path: "docs/adr/0018-scoped-owner-api-and-event-stream.md",
    title: ["ADR-0018 · Scoped Owner API", "ADR-0018 · 分权 Owner API"],
    desc: ["Use scoped tokens and resume an event stream.", "按权限签发令牌，断线后续读事件。"]
  },
  {
    path: "docs/adr/0019-redacted-artifact-share-links.md",
    title: ["ADR-0019 · Share links", "ADR-0019 · 分享链接"],
    desc: ["Scan, redact, expire and revoke artifact links.", "扫描并脱敏产物，设置有效期或撤销链接。"]
  },
  {
    path: "docs/adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md",
    title: ["ADR-0020 · Adapters & recipes", "ADR-0020 · 适配器与配方"],
    desc: ["Route signed events to repeatable workflows.", "接收签名事件，复用声明式流程。"]
  },
  {
    path: "docs/adr/0021-connector-graceful-drain-upgrade.md",
    title: ["ADR-0021 · Drain upgrades", "ADR-0021 · 排空升级"],
    desc: ["Let active work finish before restarting a Connector.", "等在途任务结束后再重启连接器。"]
  }
];

const SCENARIO_ORDER = ["activity","takeover","council","constraints","watches","slots"];
const QS_ORDER = ["local","vps","connect"];

function detectInitialLang() {
  try {
    const saved = localStorage.getItem('otto.site.lang');
    if (saved === 'zh' || saved === 'en') return saved;
  } catch { /* ignore */ }
  return navigator.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

let currentLang = detectInitialLang();
let currentScenario = SCENARIO_ORDER[0];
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
  if (heroCmd) heroCmd.textContent = QUICKSTARTS.local.lines[0];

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
  const threads = document.getElementById('mock-threads');
  threads.replaceChildren(
    ...SCENARIO_ORDER.map(id => el(
      'div',
      { class: 'mock-thread' + (id === currentScenario ? ' active' : '') },
      pick(SCENARIOS[id].paneTitle),
      el('small', null, SCENARIOS[id].paneSub),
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
      data.diff ? el('div', { class: 'mock-diff' }, data.diff.map(line => el('code', null, line))) : null,
    ),
    el(
      'div',
      { class: 'mock-card' },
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
  document.getElementById('qs-note').textContent = pick(data.note);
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

// Stack the three diagram panels on narrow screens without shrinking the labels.
const diagram = document.querySelector('.arch-svg');
const compact = matchMedia('(max-width: 760px)');
function layoutDiagram() {
  diagram.setAttribute('viewBox', compact.matches ? '0 0 300 730' : '0 0 980 250');
  for (const group of diagram.querySelectorAll('[data-stack]')) {
    group.setAttribute('transform', compact.matches ? group.dataset.stack : 'translate(0 0)');
  }
}
compact.addEventListener('change', layoutDiagram);
layoutDiagram();
