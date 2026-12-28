<p align="right">
  <a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="https://isaac-ingrid.github.io/otto/">项目主页</a> · <a href="#文档">文档</a>
</p>

# Otto

<p align="center">
  <img src="./assets/readme/zh-CN/hero.svg" width="100%" alt="Otto — 在一个网页工作台里，持续调度你各台电脑上的 coding agent；服务端自托管，连接器纯出站，代码与凭据留在本机。">
</p>

**一个人，做得更多，依然心中有数。**

**Otto 是你的自托管个人工程管家（Personal Engineering Steward）**——不是 IDE，也不是抢占终端的 ADE，而是挂在你已有的 Coding Agent（`pi`、Claude Code、Codex CLI、OpenCode 等）之上的长周期事项中枢。它让本机强执行器专注完成单次编码闭环，由 Otto 持续跟进每一件未了结的事（Thread）、守住你定过的约束、用本地门禁与异构盲审核验结果，只在真正需要你判断时找你。完整代码仓库、本地凭据与原始会话留在本机磁盘，无需开放入站端口。仅在启用跨机补丁中继或云端蓝图时，才会向你自托管的 Steward 传输经过脱敏且大小受限的补丁或蓝图。

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#适用场景与运行环境">适用边界</a> ·
  <a href="#本地多账号槽位">多账号槽位</a> ·
  <a href="#跨仓项目常驻岗位与托管技能">项目与岗位</a> ·
  <a href="#受限扇出多机编排与双层门禁">扇出与门禁</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#安全边界与控制面">安全边界</a> ·
  <a href="#文档">文档</a>
</p>

<p align="center">
  <img src="./assets/readme/zh-CN/workspace-proof.svg" width="100%" alt="Otto 三栏暗色仪表盘工作台界面：左侧展示项目透镜、常驻岗位、事项列表与机器状态，中间为带托管技能徽章的显式目标仓库确认卡，右侧为独立 Git worktree 遥测、PR 观察归因与本地代码边界。">
</p>

<p align="center">
  <sub>可在 <a href="https://isaac-ingrid.github.io/otto/">Otto 项目主页</a> 交互浏览典型工作流示例。</sub>
</p>

## 快速开始

### 长期本地运行

使用 Node 24 和[配套发布本地 Steward 的版本](docs/design/local-first.md)，运行 `npx @isaac2ingrid/otto local`。根据终端提示打开回环地址，用私有登录文件里的密码登录。在「机器」里添加一个授权目录，选择只读 Agent，点击「检查最近一次改动」。无需 Steward 密钥，本地 Agent 可能计费。电脑休眠后后台巡检与远程观察暂停。

### 方式 A · 两条命令本地体验

在隔离的 `/tmp/otto-local-test` 目录启动本地 Steward（`http://127.0.0.1:8787`，需 Node.js 22.18+）与自动配对的测试连接器，不触碰日常的 `~/.otto` 服务：

```sh
corepack pnpm install --frozen-lockfile
pnpm local:up
```

`pnpm local:up` 会构建两端产物、初始化本地 `.dev.vars`、配对测试连接器并输出免输密码的登录链接。

> **完成标志：** 打开终端输出的 `http://127.0.0.1:8787` 登录链接进入工作台，**机器**列表中测试连接器显示在线。

### 方式 B · 部署 Steward 到云服务器（7×24 运行）

前提：一台具备 **Node.js 24**、systemd、持久磁盘及 HTTPS/WebSocket 反向代理的 Linux 云服务器（可在任意电脑上用 [`package.json`](package.json) 锁定的 pnpm 版本构建）：

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @isaac2ingrid/steward build:node
mkdir -p apps/steward/dist/ui
cp -R apps/steward/ui/. apps/steward/dist/ui/
```

按[云服务器自托管操作手册](docs/self-hosted.md)将 `apps/steward/dist/node/steward-node.mjs`、`dist/ui/` 与运行时依赖 `ws` 部署到服务器，在受保护的 `.dev.vars` 中设置 15 字符以上的 `LOGIN_PASSWORD`、`OTTO_PUBLIC_ORIGIN=https://<你的地址>`、`OTTO_CONFIG_DIR` 与 `OTTO_DB_PATH`。登录 HTTPS 工作台后，在**设置**中填写 Steward 模型 API key。

> **完成标志：** 工作台可通过 HTTPS 正常打开并收到 Otto 回复（接入电脑前即可先对话）。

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

- 配对码 10 分钟内有效且仅能兑换一次，请勿发进聊天或日志。
- `otto connect` 会注册后台服务（macOS `launchd`、Linux `systemd --user`、Windows 当前用户登录项 + `otto daemon --supervise`）。若当前会话无服务管理器权限，命令会在**兑换配对码前**提示；可改用 `--foreground`，或稍后执行 `otto install` 补装。
- 在**机器**页仅添加需要授权的本地目录。常用 CLI：`otto account`、`otto doctor`、`otto probe`、`otto notify on`、`otto upgrade`、`otto logs -n 50`（详见[连接器操作文档](docs/agent-connect.md)）。

> **完成标志：** 机器与所选目录显示在线，派发一条只读检查任务能正常回传结果。

## 适用场景与运行环境

- **适合使用 Otto：** 你已经把 coding agent 用进真实工程，希望把单次编码交给本机强执行器，同时用一个常驻管家替你跨天、跨仓或跨多台电脑管好每一件未了结的事（Thread）、守住历史约束与依赖门禁、带着独立证据汇报并在需要判断时找你（即使只有一台电脑、同时推进多件跨周事项同样适用）；完整代码仓库、本地凭据与原始会话留在本机磁盘，无需开放入站端口。仅在启用跨机补丁中继或云端蓝图时，才会向你自托管的 Steward 传输经过脱敏且大小受限的补丁或蓝图。
- **不适合使用 Otto：** 你需要替代编辑器的桌面 IDE / ADE 终端驾驶舱、多人共享的团队 SaaS（单实例仅服务一位所有者）、自由互相聊天的多 Bot 群聊、云端托管沙箱，或无人值守自动合并 PR 的机器人（依赖解锁写启动、并行施工方案、开启或取消 PR 跟进、零检出 PR 盲审均须通过确认卡，PR 跟进绝不自动合并）。

### 支持的本地 agent 与运行载体

| 层级 | 支持范围 | 说明 |
| --- | --- | --- |
| **本地 coding agent** | **pi**、**Claude Code**、**Codex CLI**、ACP v1（**OpenCode**、**Agentica**）、本机白名单 **`dsh`** / **`zcode`** / **`command`** | **Codex CLI** 与 **Claude Code** 支持同机命名多账号槽位；显式模型选择器当前面向 `pi` |
| **本机连接器** | **macOS**、**Linux**、**Windows**（Node.js 22.18+） | 纯出站 WebSocket（`@isaac2ingrid/otto`），自带三平台后台服务管理 |
| **Steward 服务端** | **Linux 云服务器**（Node.js 24 + SQLite）或 **[Cloudflare Workers](docs/design/node-host.md)**（SQLite Durable Object） | 两套运行载体复用同一核心代码与单文件 SQLite 账本 |

## 本地多账号槽位

在同一台电脑上隔离运行多个 **Codex CLI** 或 **Claude Code** 订阅账号（如个人号与工作号，或多个 Plus/Team 账号），无需手切环境变量，也不会因为单个 5 小时额度窗口耗尽就锁死整台机器的该类 agent（[ADR-0028](docs/adr/0028-local-agent-account-slots.md)）：

```sh
otto account add codex plus-b --priority 100
otto account login codex plus-b --device-auth
otto account list codex
```

> **完成标志：** `otto account list codex` 中 `codex:plus-b` 状态显示 `ready`，并在工作台**机器**弹窗中可见。

- **独立本地目录与纯配置镜像。** 每个命名槽位独享 `~/.otto/accounts/<agent>/<slot>/`（`0o700` 权限，也支持 `--dir` 挂载外部目录），自动镜像非凭据配置（Codex 强制文件凭据存储的 `config.toml`、`settings.json` 与共享技能/钩子目录），凭据文件、重复账号本地指纹与会话记录绝不离开本机。
- **网页端零密钥引导登录。** 在工作台**机器**页即可新增、启停、移除槽位，并直接发起 Codex 设备码登录（白名单 OpenAI 地址 + 一次性短码，经 WebSocket 实时推送完成态、零 HTTP 轮询）；Claude Code 槽位提供本机交互登录指引。
- **自动分摊与按槽位隔离冷却。** 未指定槽位的角色画像会在所有就绪槽位（含 `default`）间优先挑选空闲槽位分摊并发；单个账号触及限流时仅冷却该槽位，同机其余健康槽位继续承接新任务。
- **保留未提交 worktree 的一键冷交接。** 运行中遇限流的 worker 默认安全挂起为 `idle`，等待额度重置后零模型开销自动续跑；也可以在通知卡一键冷交接，将该 worker 未提交的 Git worktree 原子转交给同机另一健康槽位继续施工。同一模型家族的不同账号槽位仍禁止互审盲验。

## 跨仓项目、常驻岗位与托管技能

- **可对话事项子话题（[ADR-0023](docs/adr/0023-conversable-thread-subtopics.md)）。** 每个事项均可与 Home 并行运行独立聚焦对话而不阻塞其他会话；消息前加 `/btw` 可发起只读旁白提问，不改动事项状态也不触发派工。
- **常驻岗位与验签入站分诊（[ADR-0024](docs/adr/0024-resident-roles.md)）。** 用 `@slug` 或**常驻岗位**管理长期职责，绑定仓库范围、岗位备注与只读预设。验签后的 GitHub / GitLab 事件仅写入待审建议队列，不授予后台写权限。
- **托管岗位技能（[ADR-0026](docs/adr/0026-managed-role-skills.md)）。** 在 SQLite 集中维护跨仓 Markdown 检查清单（含密钥预检与 SHA-256 哈希，每岗位最多绑定 12 份、单次派工最多注入 3 份），不污染目标 Git 仓库、与盲审隔离，编辑后在时间线留存版本差异。
- **跨仓项目与 DAG 依赖闸门（[ADR-0025](docs/adr/0025-projects-and-thread-dependencies.md)）。** 用 `#slug` 归组跨仓事项，共享项目规范并汇总 7 日开销；前置依赖未满足时拦截写任务，并逐条展示 PR 边的 Watch 与 Webhook 状态。
- **目标仓库强绑定确认。** 依赖满足后绝不静默猜仓或离线排队：确认卡强绑定页面展示的目标仓库，若批准前目标仓已被改写则 fail-closed 拒绝启动。

## 受限扇出、多机编排与双层门禁

<p align="center">
  <img src="./assets/readme/zh-CN/orchestration.svg" width="100%" alt="受限扇出与双层质量门禁五阶段流水线：异构只读会诊或架构调研产出发现与蓝图、附带托管技能的多机并行施工、连接器本地硬校验、异构只读盲审触发温备返修，最后在临时分离工作树完成三路预合并试跑。">
</p>

- **只读会诊到待审施工方案（[ADR-0027](docs/adr/0027-bounded-role-fanout.md)）。** 并行派出 2–4 路异构只读审查视角（独立仓库与技能；自动触发需显式开启且上限 3 路）。合并后的发现呈现在扇出指挥卡中，一键起草禁写施工方案交你审批。
- **粘性选机与版本核验的编队审批。** 并行施工卡将目标机器、技能版本与写范围共同锁定；若批准前技能有修改或原机器离线，卡片逐条标出差异并要求两步重新确认，绝不拿旧方案暗中派发。
- **角色画像、岗位并发上限与冷却续跑。** 配置 `architect`、`builder`、`verifier`、`advisor`、`general` 画像、回退链、可选账号槽位绑定与岗位并发上限。遇限流时 worker 挂起为 `idle` 并按 `(机器, provider / agent / 账号槽位)` 冷却，额度重置后零模型开销自动续跑。
- **云端蓝图、跨机三路补丁与跨引擎二诊。** 蓝图（`<= 64 KB`）与脱敏统一补丁（`<= 256 KB`）存入云端 SQLite，跨机接力通过 `git apply --3way` 续接改动，无需推送半成品分支；施工遇阻可发起最多 2 次跨引擎只读二诊，不挤占会诊名额。

| 门禁与编排层 | 执行机制 |
| --- | --- |
| **一层 · 本地硬门禁** | 连接器以 `shell: false` 校验文件范围 glob 并运行本机白名单验证命令（默认 fail-closed，需本机 `otto repo-config <path> --allow-verify "<prefix>"` 授权）。 |
| **二层 · 异构只读盲审** | 施工会话保持温备待命，剥离原作者推理、岗位技能与同家族槽位交由异构只读审查员检验；发现问题直接在原 worktree 唤醒原会话就地返修。 |
| **并行拆单与预合并** | 已批准方案支持 `split`（前置拦截文件范围重叠）、`pipeline`（蓝图先行再并行施工）与 `race`（多路择优），完成后在禁钩子的分离头工作树执行 `git apply --3way --index` 试跑（[受限扇出方案](docs/plan/bounded-role-fanout.md)）。 |

## 系统架构

<p align="center">
  <img src="./assets/readme/zh-CN/architecture.svg" width="100%" alt="Otto 三层系统架构与信任边界：浏览器与通知渠道通过 HTTPS/WebSocket 连接自托管 Steward，本地多平台连接器主动出站接入并隔离多账号本地凭据，无需开放入站端口。">
</p>

- **用 SQLite 账本承载连续性，而非无限拉长提示词。** 项目、事项、常驻岗位、worker 汇报、云端蓝图/补丁以及带来源与确认状态的备注均存于 SQLite + FTS5 结构化表；每轮仅注入有界态势简报，避免对话压缩冲掉早期约束。
- **确定的事交给代码，判断交给模型。** 依赖解锁扫描、PR 轮询、槽位冷却唤醒、例行摘要与 `~/.otto/probes/` 下经 SHA-256 审批的本地探针均以零模型 Token 运行；模型不可用或超预算时，确定性卡片仍会呈现待决事项。
- **持久化、串行且可停止的轮次。** 用户消息先落库再按会话作用域串行执行，中途停止不会中断已派发的 worker（[ADR-0017](docs/adr/0017-turns-are-serial-and-cancellable.md)）。连接器主动发起出站 WSS 连接，家庭与办公电脑无需公网 IP 或入站端口。

## 日常使用示例

在工作台直接向 Otto 发送指令：

- **多账号槽位限流隔离与一键冷交接：**
  > 「给 `linux-box` 的 Codex 新增 `plus-b` 槽位并发起设备码登录；`builder` 保持 `auto` 自动把并行写任务分摊到空闲槽位，若 `plus-a` 中途触及 5 小时限流，发卡让我把未提交 worktree 一键交接给 `plus-b`。」
- **跨仓项目与 PR 合并依赖门禁：**
  > 「创建 `#auth-v2` 项目关联 `api` 和 `web-app`。先在 `api` 实现 JWT 接口，并把 `web-app` 登录页事项设为等待 `https://github.com/owner/api/pull/42` 合并后再提醒我确认启动。」
- **常驻岗位托管技能 + 异构会诊转施工：**
  > 「`@pr-gatekeeper` 对 `api` 发起 2 路只读会诊（安全视角附带 `sec-audit` + SQL 迁移视角），发现阻断问题后起草目录互不重叠的并行施工方案交我审批。」
- **独立 worktree 本地排障：**
  > 「在 `mac-studio` 上用 `pi` 排查 `my-app` 的刷新状态丢失，拉独立 worktree 运行，提交修改前先问我。」
- **只读 PR 跟进与零检出盲审：**
  > 「在这个事项下跟进 `https://github.com/owner/repo/pull/42`，检查 checks 与 statuses，每 15 分钟轮询直至合并；先发确认卡。」

## 安全边界与控制面

| 维度 | 机制与边界 |
| --- | --- |
| **显式确认卡** | 依赖解锁写启动、并行编队施工、开启/取消 PR 跟进（[ADR-0019](docs/adr/0019-pr-watch-owner-confirmation.md)）、零检出 PR 盲审、跨机只读探针、清理含未合并改动的 worktree 及写入仓库 `SKILL.md` 均须点击专用确认按钮。 |
| **独立停止与 8 跳熔断** | 停止回复轮次、中断 worker（5 态停止诊断）、取消 PR 跟进与停止扇出（只读会诊一键停止；写入施工组先弹确认并保留各 worktree 改动）相互独立；无人值守推进链超过 **8 跳**自动熔断。 |
| **本地凭据与零检出 PR 盲审** | 多账号凭据、重复指纹与完整会话记录绝不离开连接器；PR 盲审直接从裸 Git 对象提取差异（禁用钩子、拒绝章鱼合并、不碰本地脏工作树），PR 跟进绝不改代码、不重跑 CI、不合并 PR。 |
| **入站与出站 Webhook** | GitHub 与 GitLab 入站密钥加密落盘、限流坏签名并支持暂停重放；带 SSRF 防护的出站 Webhook（飞书、钉钉、企微、Slack、通用 HMAC）自动剥离一次性登录令牌。 |
| **受限网页搜索（可选）** | 默认关闭；配置 `TAVILY_API_KEY`（基础深度、`<= 5` 条摘要、不抓全文）或 `BRAVE_SEARCH_API_KEY` 后启用。每轮主动提问最多查询 1 次且与行动工具隔离（[搜索配置](docs/self-hosted.md#optional-web-search)）。 |
| **9 页签控制面** | **记忆**、**常驻岗位**（扇出上限与开销）、**项目**（依赖 DAG 与 PR 观察器）、**角色画像**（支持绑定账号槽位）、**排期**（例行任务与零 Token 探针）、**预算与遥测**（双账本核算）、**技能**（托管岗位技能 + 仓库 `SKILL.md`）、**Worktree 体检**与**运维**（二次强认证保护的 FTS、留存清理与熔断复位）。 |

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

在线备份 SQLite 请使用 `.backup` 而非 WAL 活跃时的普通文件拷贝；积累重要历史后建议配置异地加密备份与恢复演练（[备份说明](docs/self-hosted.md#backups)）。

</details>

<details>
<summary><strong>从 Super Agent 与 agent-autoloop 对照中做的取舍</strong></summary>

Otto 保持清晰的账本与审批边界，有选择地吸收具体工程机制（[Super Agent 取舍](docs/plan/self-hosted.md#p4--product-follow-ups-from-the-super-agent-comparison) · [agent-autoloop 采纳方案](docs/plan/agent-autoloop-adoptions.md)）：

- **停滞任务的模型复审（`WATCHDOG_LLM`）：** 默认关闭，可选开启辅助重规划，不推迟确定性超时判定。
- **实时事项流：** 工作台通过 WebSocket 配合时间线游标订阅 Thread 事件，而非单纯轮询。
- **不做推测式并行回答：** 按会话作用域持久化、串行、可停止的轮次避免上下文丢失与重复派发。
- **零 Token 本地探针：** `~/.otto/probes/` 下经本机 SHA-256 审批的定时脚本未触发时不唤醒大模型。

</details>

## 文档

| 文档 | 内容说明 |
| --- | --- |
| [项目介绍主页](https://isaac-ingrid.github.io/otto/) | 典型工作流交互演示、架构概览与快速上手命令 |
| [产品宪章（Product Charter）](docs/product-charter.md) | 个人工程管家品类定位、与 ADE 的分水岭、八条产品宪法与「帮助人做正确的事」机制 |
| [外部推广产品化路线图](docs/plan/external-launch-roadmap.md) | Local-First 上手路径、Track 0–Wave 3 合并演进计划与对外验收门槛 |
| [云服务器自托管操作手册](docs/self-hosted.md) | systemd 服务、HTTPS/WS 反向代理、TLS、可选搜索/Push、升级与备份 |
| [连接器操作文档](docs/agent-connect.md) | 配对、授权目录、多账号 CLI、仓库写入策略、本地探针、桌面通知与排错 |
| [使用说明与 Owner API](docs/usage.md) | Owner API、入站/出站 Webhook、本地 agent 模型配置、二次强认证与会话流 |
| [PR 跟进说明](docs/pr-watches.md) | 确认卡、CI/评审/冲突分诊、停滞提醒、零检出交叉盲审与证据范围 |
| [多账号槽位、项目、岗位、技能与扇出 ADR](docs/adr/0028-local-agent-account-slots.md) | [本地多账号槽位 (ADR-0028)](docs/adr/0028-local-agent-account-slots.md) · [多账号实施计划](docs/plan/local-agent-account-slots.md) · [常驻岗位受限扇出 (ADR-0027)](docs/adr/0027-bounded-role-fanout.md) · [扇出实施计划](docs/plan/bounded-role-fanout.md) · [托管岗位技能 (ADR-0026)](docs/adr/0026-managed-role-skills.md) · [技能实施计划](docs/plan/managed-role-skills.md) · [跨仓项目与依赖门禁 (ADR-0025)](docs/adr/0025-projects-and-thread-dependencies.md) · [常驻岗位 (ADR-0024)](docs/adr/0024-resident-roles.md) · [可对话事项子话题 (ADR-0023)](docs/adr/0023-conversable-thread-subtopics.md) |
| [多智能体编排与质量门禁方案](docs/plan/multi-agent-orchestration-and-gates.md) | 角色画像选路、云端蓝图与补丁中继、二诊/会诊、双层门禁温备返修与跨机预合并试跑 |
| 贡献者参考 | [架构设计](docs/design/steward.md) · [Node 与 Workers 适配](docs/design/node-host.md) · [产品规格](docs/spec.md) · [人工监督改进流程](docs/design/otto-improvement.md) · [路由评测](docs/routing-eval.md) · [记忆评测](docs/memory-eval.md) |

## 许可证

Otto 采用 [MIT License](LICENSE)。
