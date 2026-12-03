<p align="right">
  <a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="https://isaac-ingrid.github.io/otto/">项目主页</a> · <a href="#文档">文档</a>
</p>

<p align="center">
  <img src="./assets/readme/zh-CN/hero.svg" width="100%" alt="Otto — 在一个网页工作台里，持续调度你各台电脑上的 coding agent；服务端自托管，连接器纯出站，代码与密钥留在本机。">
</p>

**Otto 是一个持续在线、协调你各台电脑上 coding agent 的自托管个人中枢。** 你只需在一个网页工作台里对话；Steward 在你自己的服务器上保留事项线程、记忆、排期与质量门禁，把编码任务派发给 macOS、Linux、Windows 上的本地 agent。代码仓库、本地模型密钥与完整会话记录始终留在你自己的电脑上。

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#多智能体编排与双层质量门禁">多机编排与门禁</a> ·
  <a href="#日常使用示例">使用示例</a> ·
  <a href="#安全边界与控制面">安全边界</a> ·
  <a href="#文档">文档</a>
</p>

<p align="center">
  <img src="./assets/readme/zh-CN/workspace-proof.svg" width="100%" alt="Otto 暗色仪表盘三栏工作台界面：左侧展示事项列表与多机在线状态，中间为实时对话流与琥珀色待你拍板确认卡，右侧为独立 Git worktree 隔离遥测与本地代码边界。">
</p>

<p align="center">
  <sub>可在 <a href="https://isaac-ingrid.github.io/otto/">Otto 项目主页</a> 交互体验 6 个日常典型场景。</sub>
</p>

## 为什么是 Otto

- **多台电脑，一处持续对话。** 在一个网页里集中追踪事项、待决问题、实时上下文/工具遥测与 `Cmd/Ctrl+K` 混合检索（FTS5）。即使笔记本休眠，云端 Steward 依然在线记录与排期，待本地连接器上线或按画像回退后继续执行。
- **代码、密钥与完整会话留在本机。** 连接器按仓库策略（`worktree` 或 `in-place` 隔离、`parallel` 或 `serial` 并发）调用你已配置好的本地 coding agent；Steward 不保存本地 agent 密钥，也不拷贝完整会话日志。
- **限流与异常可自动恢复。** 遇到套餐窗口或配额限流时，会话挂起为 `idle`（不判为 `broken`），按 `(机器, provider/agent)` 冷却表登记重置时间，到期后零模型开销自动续跑；无错结束但漏调 `report` 时最多执行一次只读补报抢救结论。
- **高风险操作有明确的人工确认边界。** 开启或取消 PR 跟进、触发零检出盲审、向仓库写入提炼出的 `SKILL.md` 技能、清理含未合并改动的 worktree，都必须点击专用确认按钮——聊天文本不能隐式授权外部副作用。

### 支持的本地 agent 与运行环境

| 层级 | 支持范围 | 说明 |
| --- | --- | --- |
| **本地 coding agent** | **pi**、**Claude Code**、**Codex CLI**、ACP v1（**OpenCode** / **Agentica**）、本机白名单 **`dsh`** / **`zcode`** / **`command`** | 各 agent 沿用本机配置与登录态；工作台显式模型选择器当前面向 `pi` 开放 |
| **连接器电脑** | **macOS**、**Linux**、**Windows**（Node.js 22.18+） | 纯出站 WebSocket（`@isaac2ingrid/otto`）；自动安装 launchd / systemd 用户服务 / Windows 登录自启 |
| **Steward 服务端** | **Linux 云服务器**（Node.js 24 + SQLite）或 **[Cloudflare Workers](docs/design/node-host.md)**（SQLite Durable Object） | 两端运行同一套协调逻辑，单文件 SQLite 持久化 |

## 系统架构

<p align="center">
  <img src="./assets/readme/zh-CN/architecture.svg" width="100%" alt="Otto 三层系统架构与信任边界：浏览器与通知渠道通过 HTTPS/WebSocket 连接自托管 Steward，本地多平台连接器主动出站接入，无需开放入站端口，代码与密钥留在本机。">
</p>

- **用 SQLite 账本承载连续性，而不是无限拉长提示词。** 事项（Thread）、worker 汇报、云端蓝图与补丁以及带来源和确认状态的备注均存在结构化表里；每轮只注入最新、限长的态势简报，避免对话压缩冲掉早期约定。
- **确定的事交给代码，判断交给模型。** 期限提醒、PR 轮询、限流冷却唤醒、常规完成通知与 `~/.otto/probes/` 下经 SHA-256 审批的本地零 Token 探针都由确定性代码驱动；模型不可用或超预算时，确定性兜底仍会把待决事项交给你。
- **持久化、串行且可停止的轮次。** 用户消息先落库再串行执行，中途停止不会中断已派发的 worker（[ADR-0017](docs/adr/0017-turns-are-serial-and-cancellable.md)）。连接器主动发起出站 WSS 连接，家庭与办公电脑无需公网 IP 或开放端口。

## 多智能体编排与双层质量门禁

<p align="center">
  <img src="./assets/readme/zh-CN/orchestration.svg" width="100%" alt="多智能体五阶段编排与双层质量门禁流水线：只读架构调研产出云端蓝图、多机并行隔离施工、连接器本地硬校验、异构只读盲审触发温备返修，最后在临时分离工作树完成三路预合并试跑。">
</p>

- **角色画像选路与冷却回退。** 支持配置 `architect`、`builder`、`verifier`、`advisor`、`general` 画像，附带 `notes` 选路说明、推理强度档位（`low`–`xhigh`）和 `fallbackProfiles` 自动回退链；非施工角色由系统强制锁定 `readonly`。
- **云端蓝图与跨机三路补丁中继。** 调研蓝图（`<=64 KB`）与脱敏统一补丁（`<=256 KB`）存入云端 SQLite，跨电脑接力时直接执行 `git apply --3way` 续接改动，无需先把半成品推上 GitHub。
- **跨引擎会诊与双层质量门禁。** 施工遇阻可发起最多 2 次跨引擎只读二诊（`advisor_consult`），Steward 也可并发启动 2–3 路双盲会诊（`spawn_committee`）。开启门禁的任务先在连接器完成无 Shell 注入风险的范围与本机白名单命令校验（远端命令默认 fail-closed，需本机 `otto repo-config <path> --allow-verify "<prefix>"` 放行），再将施工会话留在 `pending_review` 温备态等待异构只读 `verifier` 盲审，发现问题直接在原 worktree 内按 `maxRepairRounds` 定量返修。
- **并行编排与临时分离树预合并。** `dispatch_plan` 支持 `split`（前置拦截 `inScope` 路径重叠）、`pipeline`（蓝图先行自动扇出）与 `race`（多路候选赛马卡片择优）；并行分片完成后自动在禁用仓库钩子的临时分离头工作树执行 `git apply --3way --index` 试跑并生成干净的 `otto/*` 分支。详见[多智能体编排与质量门禁方案](docs/plan/multi-agent-orchestration-and-gates.md)。

## 快速开始

### 方式 A · 两条命令本地体验

在隔离的 `/tmp/otto-local-test` 目录下启动本地 Steward（`http://127.0.0.1:8787`）与自动配对的测试连接器，完全不触碰你日常的 `~/.otto` 服务：

```sh
corepack pnpm install --frozen-lockfile
pnpm local:up
```

`pnpm local:up` 会自动构建两端产物、初始化本地 `.dev.vars` 并打印免输密码的一键登录链接。

### 方式 B · 部署 Steward 到云服务器（7×24 运行）

前提：一台带 **Node.js 24**、systemd、持久磁盘和 HTTPS/WebSocket 反向代理的 Linux 云服务器（可在任意内存充足的电脑上使用 [`package.json`](package.json) 锁定的 pnpm 版本构建）：

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @isaac2ingrid/steward build:node
mkdir -p apps/steward/dist/ui
cp -R apps/steward/ui/. apps/steward/dist/ui/
```

按[云服务器自托管操作手册](docs/self-hosted.md)将 `apps/steward/dist/node/steward-node.mjs`、`dist/ui/` 与运行时依赖 `ws` 部署到服务器，在受保护的 `.dev.vars` 中设置至少 15 字符的独立 `LOGIN_PASSWORD`、`OTTO_PUBLIC_ORIGIN=https://<你的地址>`、`OTTO_CONFIG_DIR` 与 `OTTO_DB_PATH`。打开 HTTPS 地址登录并在**设置**中填写 Steward 模型 API key。

> **完成标志：** 工作台可通过 HTTPS 正常打开并收到 Otto 回复（未连接电脑前也可先对话）。

### 方式 C · 接入工作电脑（macOS / Linux / Windows）

在装有 **Node.js 22.18+** 且已完成本地 coding agent 登录的电脑上安装连接器：

```sh
npm install --global @isaac2ingrid/otto
otto --version
```

在工作台打开**机器 → 添加机器 → 生成配对命令**，并在目标电脑运行：

```sh
otto connect <你的-Otto-地址> <一次性配对码>
otto status
```

- 配对码十分钟过期且仅能使用一次，请勿发进聊天或日志。
- `otto connect` 会安装并启动后台服务（macOS `launchd`、Linux `systemd` 用户服务、Windows 当前用户登录项 + `otto daemon --supervise`）。若当前环境无法写入服务管理器，命令会在**兑换配对码之前**明确提示；可改用 `--foreground`，或事后用 `otto install` 补装而无需新码。
- 在工作台**机器**页仅添加需要授权的本地目录。常用 CLI：`otto doctor`、`otto probe`、`otto notify on`、`otto upgrade`、`otto logs -n 50`。代理与源码安装见[连接器操作文档](docs/agent-connect.md)。

> **完成标志：** 机器与所选目录显示在线，派发一个小范围只读任务能正常返回结果。

## 日常使用示例

在工作台直接向 Otto 提问：

- **独立 worktree 本地排障：**
  > 「在 mac-studio 上用 `pi` 检查一下 `my-app` 的登录流程，拉独立 worktree 运行，告诉我发现了什么问题。」
- **跨机蓝图拆单与盲审：**
  > 「先做只读调研定下导出接口蓝图，再把前后端拆单到两台在线电脑并行实现，开启异构盲审与预合并验证。」
- **只读 PR 跟进与零检出盲审：**
  > 「在这个事项下持续跟进 `https://github.com/owner/repo/pull/42`，仅看 commit statuses，每 15 分钟检查，期限 1 小时。先给确认卡，不要启动 worker。」
- **受限只读网页搜索（配置 `TAVILY_API_KEY` 或 `BRAVE_SEARCH_API_KEY` 后可用）：**
  > 「搜索 Node.js 最新安全公告，列出来源链接和检索时间。」

## 安全边界与控制面

| 维度 | 机制与边界 |
| --- | --- |
| **显式确认卡** | 开启/取消 PR 跟进（[ADR-0019](docs/adr/0019-pr-watch-owner-confirmation.md)）、触发零检出 PR 盲审、派发跨机只读探针、清理未合并 worktree、落盘 `SKILL.md` 均需点击专用确认按钮（10 分钟过期）。 |
| **独立停止与熔断** | 停止当前回复、停止/中断 worker（含 5 态停止诊断）、取消 PR 跟进三路完全独立；事件与回看组成的无人值守自动推进链超过 **8 跳**（`autoHops`）自动熔断暂停。 |
| **零检出 PR 盲审** | 直接从裸 Git 对象提取 `git_pr_diff`（禁用 `core.hooksPath`、拒绝章鱼合并、不触碰本地脏工作区），剥离原作者推理后交由异构只读引擎审查。PR 跟进永不改代码、不重跑 CI、不合并 PR，`statuses-only` 会明确披露未覆盖 Checks/Actions。 |
| **受限网页搜索（可选）** | 默认关闭；配置 `TAVILY_API_KEY`（优先，固定 basic、最多 5 条摘要、不抓取全文）或 `BRAVE_SEARCH_API_KEY` 后生效。每轮用户主动提问最多查询 1 次，且同一轮禁止与行动工具混用；请在供应商控制台设置费用上限（[搜索配置](docs/self-hosted.md#optional-web-search)）。 |
| **多端通知与 Webhook（可选）** | 支持 **Web Push**（仅推通用提示，默认 22:00–08:00 静默）、**本机桌面通知**（`otto notify on`，零依赖且自动跳过无图形 SSH）、以及带 SSRF 防护的**签名出站 Webhook**（飞书 Schema 2.0 卡片、钉钉、企微、Slack、通用 HMAC-SHA256；自动剥离一次性 `/link/wl1.*` 登录令牌，密钥加密落盘）。 |
| **7 页签控制面** | 记忆（区分来源与取代/归档）、角色画像、排期与零 Token 探针、双账本预算与遥测、仓库技能（证据充分才提议新增/更新）、只读 Worktree 体检回收、以及运维（Ops：存储与 FTS 体检、默认保留对话历史的清理 dry-run、`autoHops` 复位）。 |

## 进阶运维与设计取舍

<details>
<summary><strong>本地联调栈、源码连接器刷新与 VPS 自动化发布命令</strong></summary>

管理隔离的本地联调环境（`/tmp/otto-local-test`）：

```sh
pnpm local:up
pnpm local:restart [steward|connector]
pnpm local:status
pnpm local:logs
pnpm local:down
pnpm local:reset
```

源码安装的连接器刷新、自托管 VPS 发布与零密钥生产体检（读取本地未入库的 `deploy/` 环境配置）：

```sh
pnpm connector:restart       # 重新构建 apps/connector 并重启本机后台服务
pnpm deploy:vps              # SQLite 在线备份 + 原子上传 + 自动回滚 + doctor.sh 巡检
pnpm deploy:vps -- --apply-env
pnpm verify:prod             # 零密钥只读体检：连接器状态、产物 SHA-256、SQLite 迁移与鉴权门禁
```

在线备份 SQLite 请始终使用 `.backup` 而非 WAL 活跃时的普通文件拷贝，积累重要历史后建议补充异地加密备份与恢复演练（[备份说明](docs/self-hosted.md#backups)）。

</details>

<details>
<summary><strong>从 Super Agent 与 agent-autoloop 对照中做的取舍</strong></summary>

Otto 保留了清晰的账本与审批边界，并有选择地吸收具体工程机制（[Super Agent 取舍](docs/plan/self-hosted.md#p4--product-follow-ups-from-the-super-agent-comparison) · [agent-autoloop 采纳方案](docs/plan/agent-autoloop-adoptions.md)）：

- **卡住任务的模型复审（`WATCHDOG_LLM`）：** 默认关闭，可选开启辅助重规划，且不会推迟确定性超时判定。
- **实时事项流：** 工作台通过 WebSocket 配合时间线游标订阅 Thread 状态变化，而非单纯轮询。
- **不做推测式并行回答：** 持久化、串行、可停止的轮次避免上下文丢失与重复派发。
- **零 Token 本地探针：** `~/.otto/probes/` 下经本机 SHA-256 审批的定时巡检脚本未触发时不唤醒大模型。

</details>

## 文档

| 文档 | 内容说明 |
| --- | --- |
| [项目介绍主页](https://isaac-ingrid.github.io/otto/) | 6 个日常典型场景交互预览、架构图与快速上手命令 |
| [云服务器自托管操作手册](docs/self-hosted.md) | systemd 服务、HTTPS/WS 反向代理、TLS、可选搜索/Push、升级与备份 |
| [连接器操作文档](docs/agent-connect.md) | 配对、授权目录、仓库写入策略、本地探针、桌面通知、代理与排错 |
| [使用说明与 API](docs/usage.md) | Owner API、角色画像与云端产物接口、入站/出站 Webhook、本地 agent 模型配置与会话查看 |
| [PR 跟进说明](docs/pr-watches.md) | 确认卡、CI/评审/冲突分诊、停滞提醒、零检出交叉盲审与 GitHub 证据范围 |
| [多智能体编排与质量门禁方案](docs/plan/multi-agent-orchestration-and-gates.md) | 角色画像选路、云端蓝图与补丁中继、二诊/会诊、双层门禁温备返修与跨机预合并试跑 |
| [人工监督的改进流程](docs/design/otto-improvement.md) | 保留实验、评测门禁与人工接纳（非自主修改生产系统） |
| 贡献者参考 | [架构设计](docs/design/steward.md) · [Node 与 Workers 适配](docs/design/node-host.md) · [产品规格](docs/spec.md) · [路由评测](docs/routing-eval.md) · [记忆评测](docs/memory-eval.md) |

## 许可证

Otto 采用 [MIT License](LICENSE)。
