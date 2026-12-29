<p align="right">
  <a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="https://isaac-ingrid.github.io/otto/">项目主页</a> · <a href="#文档">文档</a>
</p>

# Otto

<p align="center">
  <img src="./assets/readme/zh-CN/hero.svg" width="100%" alt="Otto · 个人工程管家 · 一个人，做得更多，依然心中有数。">
</p>

**一个人，做得更多，依然心中有数。**

Otto 是为你一个人服务的自托管**个人工程管家**。编码交给本机的 Agent。每件没办完的事都有一个**事项（Thread）**，记下目标、决定、验证依据和下一步。换个 Agent，或是自己接手，都能接着做。

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#日常使用示例">工作流</a> ·
  <a href="#跨仓项目常驻岗位与托管技能">项目与岗位</a> ·
  <a href="#受限扇出多机编排与双层门禁">质量门禁</a> ·
  <a href="#本地多账号槽位">账号槽位</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#安全边界与控制面">安全边界</a> ·
  <a href="#文档">文档</a>
</p>

## 快速开始

### 优先在本机运行

准备 **Node 24**，支持 macOS、Linux 和 Windows（x64 或 arm64）。请选择带有**配套 Steward 归档**的 CLI 发行版。启动前，CLI 会按内置清单校验归档。

```sh
npx @isaac2ingrid/otto local
```

1. 保持终端开启。打开终端打印的本机地址，用 `~/.otto-local/login.json` 里的 `LOGIN_PASSWORD` 登录。请妥善保管整个文件。
2. 在「机器」中添加一个目录。打开「只读委托与诊断」，选择仓库、已登录且支持只读的 Agent、账号和检查任务。
3. 发起检查。这类结构化任务**无需 Steward API 密钥**。本地 Agent 仍按自己的订阅或 API 计费。要用自然语言规划或自动分派任务，再配置管家的模型密钥。

> **完成标志**　事项中能分别看到 Agent 的自述、Git 证据和待核实项。退出终端后服务停止。电脑休眠时，后台巡检和远程监控都会暂停。

在工作台预览脱敏诊断包。安装 CLI 后，`otto doctor --bundle` 可预览 JSON，`otto doctor --bundle report.json` 还会另存为新文件。默认检查常规连接器，要查看本地模式的队列，请将 `OTTO_HOME` 设为 `~/.otto-local/connector` 的绝对路径。两种预览都不会上传数据。

手机访问或迁往自己的 Node 云主机，请按[本地运行指南](docs/design/local-first.md)操作。先停止两端服务，再执行 `otto local migrate` 的各个步骤。迁移快照包含私密消息和报告，切勿当作诊断包分享。

### 本地开发环境

在源码目录用 [仓库锁定的 pnpm 版本](package.json) 启动隔离的测试管家和连接器。打开打印的登录链接，在「机器」中确认连接器在线。用 `pnpm local:down` 停止。

```sh
corepack pnpm install --frozen-lockfile
pnpm local:up
```

### 7×24 小时运行 · 自托管

让常在线的主机保存账本、运行服务端巡检。笔记本休眠时也能查看进度，需要本机执行的任务则要等连接器上线。

- **Linux VPS**　按 [Node 24 与 systemd 手册](docs/self-hosted.md)配置持久化 SQLite 和支持 WebSocket 转发的 HTTPS 反向代理。

- **Docker Compose**　在仓库根目录设置环境变量。`OTTO_VERSION` 填已发布的镜像标签，`OTTO_PUBLIC_ORIGIN` 填站点的 HTTPS 源，`LOGIN_PASSWORD` 使用至少 15 个字符的独立密码。[Compose](deploy/docker-compose.yml) 将服务映射到反向代理后的 `127.0.0.1:8787`，数据卷挂载在 `/data`。

```sh
docker compose -f deploy/docker-compose.yml up -d
```

- **[Cloudflare Workers](docs/deploy.md)**　在自己的账号中部署，使用 [SQLite 支持的 Durable Object](docs/design/node-host.md)。

托管版 Otto Cloud 和端到端加密中继（E2EE Relay）仍在[后续规划](docs/plan/external-launch-roadmap.md)中。

### 接入电脑

本地模式会在 `~/.otto-local` 下自动配对独立的连接器。避免它和 `~/.otto` 下的常规服务同时写入同一个目录。要把电脑接入自托管的管家，请安装 Node.js 22.18+ 并登录本地 Agent。在「机器 → 添加机器 → 生成配对命令」获取一次性配对码，用生成的值替换下方占位符。

```sh
npm install --global @isaac2ingrid/otto
otto connect <url> <code>
otto doctor
```

`otto connect` 会安装用户服务。加上 `--foreground` 可在终端前台运行。在「机器」里只添加需要授权的目录——Windows 端点击目录选择器中的「电脑」即可直接浏览各盘符（如 `C:\`、`D:\`）。**完成标志**是机器显示在线，且只读检查返回报告。

## 适用场景与运行环境

当一件事需要跨天跟进，就可以交给 Otto。每个事项有独立对话，临时问题可用 `/btw` 旁问。相互依赖的修改和测试交给同一个本地 Agent，能独立推进的工作再拆成多个事项。

支持 **pi**、**Claude Code**、**Codex CLI**、通过 ACP v1 接入的 **OpenCode** 和 **Agentica**，以及由本机白名单授权的 `dsh`、`zcode` 和 `command` 适配器。

## 日常使用示例

### 动态与变更审阅

<p align="center">
  <img src="./assets/readme/zh-CN/workspace-proof.svg" width="100%" alt="动态视图中的阻塞审批、双栏差异和绑定到具体版本的行级批注。">
</p>

「动态」从账本汇总待办（[ADR-0034](docs/adr/0034-workspace-ui-redesign-and-visual-system.md)）。阻塞审批始终留在固定高度的决策区，不能折叠；当管家针对同一失败补发追问卡时，较早的原始报错卡自动弱化为「已由下方追问接管」，并在「动态」中去重计为 1 项。手机上，本次浏览期间列表顺序固定，新到的阻塞项单独置顶，避免点错。部分低风险操作可在提交前撤销，高风险操作统一使用站内确认弹窗（不弹出浏览器原生告警框）。

打开「审阅变更」进入三栏 Review Studio，选「单栏」或「双栏」。在完整、带版本的差异中点击行号写批注。直发原 Agent 返修前，管家和连接器都会核对版本。补丁有变动时保留草稿，等你重新核对。批注不会授予新的写权限。

右侧面板默认将较长的**事项概览**（目标/现状/下一步）和**最近动态**折叠为 2 行摘要，按需点开全文（`Cmd/Ctrl+K` 搜索命中折叠动态会自动展开并高亮）。云端产物自动区分**架构蓝图**与**调研报告**，主卡突出最新版本并将同组旧版折叠到「历史报告」，旧版仍可独立预览、复制与分享。截图和 HTML 报告在沙箱中查看，决策仍由原审批卡处理；符合条件的证据经扫描、脱敏后可生成只读链接，支持到期失效和主动撤销。有效期内，拿到链接的人都能阅读。

### 请同事标注证据

分享截图前，拖出黑框遮住敏感信息，检查预览后再冻结。打码副本会永久覆盖框内像素，私有原图和旧分享不变。普通 `/s/` 链接只读。要收集意见，另建可撤销的 `/f/:token` 评审链接。访客批注默认只进团队标注收件箱，昵称未经核实。只有你能发布批注，或在采纳后确认生成返修草稿。写入仍需授权。

在工作台暂停私有视频，标出问题位置，再按时间戳回看。每段 WebM 或 MP4 最长 15 秒、最大 8 MiB。Node 使用私有目录，Workers 可绑定私有 R2 桶。上传不可用时，报告仍保留已附的带时间戳关键帧。两类公开链接都不含视频。

### 人工接管与外部委托

1. 写任务结束本轮工作后，点击「接管」，等状态变为「人工处理中」。接管需要受管的 Git 工作树和可用的远端。管家冻结事项的自动施工，连接器保护工作目录。复制路径后，用本机 IDE 或命令行打开。
2. 提交、推送并停止编辑，点击「交回验收」。连接器检查原分支、工作树是否干净，并实时核对远端 SHA。验收锁定该提交，核验失败则继续保护现场。
3. 从别的工具交入任务时，在工作台输入 `/to-otto`。命令后的内容只作不可信参考资料。另写自己的指令，预览目标后再确认。

**可选外部集成**（位于「设置 → 安全与令牌」）：如需让第三方脚本、CI 或 Slack 推送建议、查询进度，可签发受限的 `eb1.*` 凭据。它们不会继承所有者身份（`ownerAuthorized = 1`），凡涉及写入的审批都必须回到工作台由你亲自确认。

### 跨阶段保留约束

你确认过的目标、边界和验收条件单独记在 `sh_thread_constraint` 中，换会话也不会丢。用「替换」解除旧约束，历史记录仍会保留。「遗忘正文」会清除原文并使旧接续资料失效。已在运行的外部 Agent 仍可能保留这段文字。

到达里程碑后，接续简报记录已有结论和未决问题。空闲维护分两步。先准备带版本的简报，保留原会话，恢复工作时再核对版本。可选按需整理 `on_demand`、空闲时准备 `idle_prepare`（默认，不调用模型）或智能整理 `idle_smart`（实验性，可能额外计费）。

跨引擎接力可在同一台在线电脑的原工作树继续。旧执行者先退出，新执行者再接手。Otto 记录参与过写入的引擎，供盲审时排除。

### 意图巡检与有界咨询

在「调度与盯盘 → 主动巡检」中选择一种意图。可以盯住 GitHub PR、检查事项是否停滞、每天运行已授权的仓库探针，或每天汇总项目进展。确认前先核对范围和时间。

L0 预检只看事件、变化和时间阈值，不消耗模型 Token。证据不足时标为未知。受限的巡检回合只能提出建议，无权派工、重跑 CI 或合并。不同岗位的重复发现会合并展示，各岗位的私有记忆仍然隔离。

先查已有产物，仍缺信息才询问其他岗位。**Consult** 征求意见，**Review** 复核指定版本，盲审走独立通道。同一根请求受五项预算约束，分别限制深度、并发、请求总数、复核轮次，以及费用与有效期。查状态不会唤醒其他 Agent。

## 跨仓项目、常驻岗位与托管技能

项目把跨仓事项连成有向无环图（DAG）。前置条件满足后可解锁下游任务，写入前仍需确认目标仓库。常驻岗位各自维护上下文，按需使用带版本的托管技能。入站适配器支持 GitHub、GitLab、Linear 和通用签名来源。声明式配方沿用同一套审批门禁。

**岗位工作法（Living Playbook）** 把对话反馈整理成规则差异，供你审阅。采纳和撤销都用比较并交换（CAS）核对基准版本，避免旧卡片覆盖新修改。可导出岗位包（Role Bundle），导入前先预览。

## 受限扇出、多机编排与双层门禁

<p align="center">
  <img src="./assets/readme/zh-CN/orchestration.svg" width="100%" alt="会诊矩阵对照独立证据。方案获批后，依次经过本地检查、盲审和试合并。">
</p>

**异构会诊（Verified Team Council）** 按实测的 `modelFamily` 核实模型家族差异，逐席对照证据清单和实际读取的代码基线。多一个账号并不能证明模型异构。各席先独立盲评，列明假设和反证。「会诊矩阵」保留少数意见中的警告，会诊结论不能代替质量门禁。

批准 `split`、`pipeline` 或 `race` 方案后，执行者在指定范围内施工。本地门禁检查文件范围并运行白名单命令。独立盲审可把问题退回原处修复，合并前还可在独立工作树试合并。

## 本地多账号槽位

同一台电脑可以保留多个 Codex CLI 或 Claude Code 登录。一个槽位额度耗尽进入冷却，其他可用槽位仍能接单。可在角色画像中指定槽位，也可让 Otto 自动选择。

```sh
otto account add codex work
otto account login codex work
otto account list
```

### 模型限流与机器压力

管家主脑的备用模型默认关闭。你可以批准一个已验证的备用模型并设每日预算。遇到符合条件的限流或服务故障，只有没用过工具或白名单只读工具全部成功的回合，才可补答一次文本。跨供应商需要另行同意。Worker 的额度接力独立处理，支持原地接力时可按画像的 `fallbackModels` 在同一引擎内降档；Codex 连接器会自动从本机 `<CODEX_HOME>/models_cache.json` 与 `config.toml` 发现可选模型（零网络、零 Token、绝不读取 `auth.json`），并为只读任务自动放行 Otto 内置 `report`/`propose` MCP 工具。

在「机器」按需查看 CPU、内存、磁盘和 Worker 进程树用量。详细快照只留在内存里。自动新派工优先选择压力较低的合格机器，指定机器和原工作树接续优先。

## 系统架构

<p align="center">
  <img src="./assets/readme/zh-CN/architecture.svg" width="100%" alt="本机或常在线管家、SQLite 账本、工作台和本机连接器的出站连接。">
</p>

事项、决策、报告和唤醒计划保存在同一份 SQLite 账本。调度任务通过租约在中断后恢复。安静时段可推迟部分通知，阻塞审批仍在「动态」中可见。

连接器通过出站 WSS 连接远端管家，开发机无需开放入站端口。本地模式走回环地址。仓库和 Agent 凭据保存在开发机，报告、按需读取的差异和证据可能包含代码并传给管家。分享前请检查产物。

## 安全边界与控制面

「动态」是工作台的独立视图。手机底栏有「对话」「动态」「事项」「机器」。外部集成在「设置 → 安全与令牌 → 外部 Bot 与 Slack」。

**控制面有 10 个页签**，依次是三层记忆、常驻岗位、项目、角色画像、配方、调度与盯盘、预算与遥测、技能、机器与 Worktree、系统与运维。

- **可信自动化**　为每个 Owner API 客户端授予最小权限。`/api/v1/events` 支持游标轮询和可续读的限时 SSE。不要把所有者令牌交给第三方集成。

- **PR 检查**　跟进 PR 不会触发合并。经确认的盲审可直接读取 Git 对象，无需在当前工作目录检出 PR。

## 进阶运维与设计取舍

用 `otto notify on` 开启桌面通知。维护时，`otto upgrade --drain --timeout 15m` 先暂停接单，等在途工作结束再升级。等待超时默认中止升级。

对已配置的 VPS，取得所有者授权后才运行 `pnpm deploy:vps`。只读的 `pnpm verify:prod` 检查连接器状态、本地与远端部署包是否一致、远端健康状况、认证边界，以及 **050–093** 的 [SQLite 结构清单](apps/steward/src/prod-verify-manifest.ts)，最新为 `093_bounded_media_annotations`。

仓库检查可在根目录运行。用 `pnpm lint` 阻断 Oxlint 警告，用 `pnpm lint:dom` 扫描工作台和展示站脚本的 AST，检查危险 DOM 操作，用 `pnpm lint:hygiene` 核对文档链接、迁移和包边界。

## 文档

| 主题 | 参考资料 |
| --- | --- |
| 产品 | [产品宪章](docs/product-charter.md) · [对外发布路线图](docs/plan/external-launch-roadmap.md) |
| 安装与运维 | [本地运行指南](docs/design/local-first.md) · [VPS 运维手册](docs/self-hosted.md) · [连接器手册](docs/agent-connect.md) · [宿主架构](docs/design/node-host.md) · [Workers 部署](docs/deploy.md) |
| 使用 | [工作台与 API](docs/usage.md) · [PR 跟进](docs/pr-watches.md) |
| 已采纳 · 基础能力 | [ADR-0001 基础基线](docs/adr/0001-otto-foundation-baseline.md) · [ADR-0009 事项](docs/adr/0009-conversable-thread-subtopics.md) · [ADR-0010 岗位](docs/adr/0010-resident-roles.md) · [ADR-0011 项目依赖](docs/adr/0011-projects-and-thread-dependencies.md) · [ADR-0012 托管技能](docs/adr/0012-managed-role-skills.md) · [ADR-0013 扇出](docs/adr/0013-bounded-role-fanout.md) · [ADR-0014 槽位](docs/adr/0014-local-agent-account-slots.md) · [ADR-0015 安静时段](docs/adr/0015-always-on-governance-and-quiet-routing.md) |
| 接力与访问 | [ADR-0016 接力](docs/adr/0016-cross-engine-in-place-handoff.md) · [ADR-0018 API](docs/adr/0018-scoped-owner-api-and-event-stream.md) · [ADR-0020 配方](docs/adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md) |
| 证据与运维 | [ADR-0017 证据](docs/adr/0017-sandboxed-html-artifacts-and-visual-evidence.md) · [ADR-0019 分享](docs/adr/0019-redacted-artifact-share-links.md) · [ADR-0021 升级](docs/adr/0021-connector-graceful-drain-upgrade.md) |
| 已采纳 · 日常操作 | [ADR-0022 接管](docs/adr/0022-owner-takeover.md) · [ADR-0023 本地运行](docs/adr/0023-local-first-onboarding-and-model-optional.md) · [ADR-0024 动态](docs/adr/0024-activity-surface-diff-review-and-decision-economy.md) · [ADR-0025 约束](docs/adr/0025-durable-thread-constraints-and-idle-context.md) |
| 已采纳 · 协作 | [ADR-0026 会诊](docs/adr/0026-verified-team-council-and-living-playbook.md) · [ADR-0027 巡检](docs/adr/0027-intent-watches-and-look-around-inspection.md) · [ADR-0028 咨询](docs/adr/0028-bounded-inter-agent-consultation-and-cross-role-review.md) · [ADR-0029 委托](docs/adr/0029-external-delegation-scoped-bots-and-slack-loop.md) |
| 容灾与证据 | [ADR-0030 模型容灾](docs/adr/0030-steward-model-resilience-and-safe-recovery.md) · [ADR-0031 资源压力](docs/adr/0031-machine-resource-snapshots-and-pressure-dispatch.md) · [ADR-0032 团队标注](docs/adr/0032-moderated-external-artifact-feedback.md) · [ADR-0033 时间轴](docs/adr/0033-bounded-media-storage-and-temporal-annotations.md) · [ADR-0034 工作区视觉](docs/adr/0034-workspace-ui-redesign-and-visual-system.md) |
| 贡献者 | [架构](docs/design/steward.md) · [规格](docs/spec.md) · [质量门禁](docs/plan/archive/multi-agent-orchestration-and-gates.md) · [监督改进](docs/design/otto-improvement.md) · [路由评测](docs/routing-eval.md) · [记忆评测](docs/memory-eval.md) |

## 许可证

Otto 采用 [MIT License](LICENSE)。
