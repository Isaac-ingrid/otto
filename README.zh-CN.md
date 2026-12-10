<p align="right">
  <a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="https://isaac-ingrid.github.io/otto/">项目主页</a> · <a href="#文档">文档</a>
</p>

# Otto

<p align="center">
  <img src="./assets/readme/zh-CN/hero.svg" width="100%" alt="Otto — 在一个网页工作台里，持续调度你各台电脑上的 coding agent；服务端自托管，连接器纯出站，代码与密钥留在本机。">
</p>

**Otto 是协调你各台电脑上 coding agent 的自托管个人中枢。** 你只需在一个浏览器工作台里对话；Steward 在你自己的服务器上管理跨仓项目、常驻岗位、排期与质量门禁，把任务派发给 macOS、Linux、Windows 上的本地 agent。代码仓库、本地密钥与完整会话记录留在原机磁盘。

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#适用场景与运行环境">适用边界</a> ·
  <a href="#跨仓项目常驻岗位与独立事项会话">项目与岗位</a> ·
  <a href="#多智能体编排与双层质量门禁">多机编排与门禁</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#安全边界与控制面">安全边界</a> ·
  <a href="#文档">文档</a>
</p>

<p align="center">
  <img src="./assets/readme/zh-CN/workspace-proof.svg" width="100%" alt="Otto 三栏暗色仪表盘工作台界面：左侧展示项目透镜、常驻岗位、事项列表与机器状态，中间为前置依赖解锁后的显式目标仓库确认卡，右侧为独立 Git worktree 遥测与本地代码边界。">
</p>

<p align="center">
  <sub>可在 <a href="https://isaac-ingrid.github.io/otto/">Otto 项目主页</a> 交互浏览典型工作流示例。</sub>
</p>

## 快速开始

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
- 在**机器**页仅添加需要授权的本地目录。常用 CLI：`otto doctor`、`otto probe`、`otto notify on`、`otto upgrade`、`otto logs -n 50`（详见[连接器操作文档](docs/agent-connect.md)）。

> **完成标志：** 机器与所选目录显示在线，派发一个小范围只读任务能返回结果。

## 适用场景与运行环境

- **适合使用 Otto：** 你在多台电脑（如台式主力机、笔记本、Linux 主机）之间切换开发，希望用一个常驻网页工作台保留上下文、控制跨仓依赖顺序并调度本地 coding agent，同时不开放本机入站端口、不把代码库上传到第三方托管沙箱。
- **不适合使用 Otto：** 你需要多租户团队协作 SaaS（每个 Otto 实例面向单一 Owner）、云端容器代跑 IDE（Otto 在你自己的机器上运行本地 agent），或无人值守自动合入机器人（依赖解锁后的写任务启动与 PR 跟进都不会跳过确认卡或自动合并 PR）。

### 支持的本地 agent 与运行环境

| 层级 | 支持范围 | 说明 |
| --- | --- | --- |
| **本地 coding agent** | **pi**、**Claude Code**、**Codex CLI**、ACP v1（**OpenCode** / **Agentica**）、本机白名单 **`dsh`** / **`zcode`** / **`command`** | 各 agent 沿用本机配置与登录态；工作台显式模型选择器当前面向 `pi` 开放 |
| **连接器电脑** | **macOS**、**Linux**、**Windows**（Node.js 22.18+） | 纯出站 WebSocket（`@isaac2ingrid/otto`），安装当前用户后台服务 |
| **Steward 服务端** | **Linux 云服务器**（Node.js 24 + SQLite）或 **[Cloudflare Workers](docs/design/node-host.md)**（SQLite Durable Object） | 两端运行同一套协调逻辑，单文件 SQLite 持久化 |

## 跨仓项目、常驻岗位与独立事项会话

- **独立可对话事项子会话（[ADR-0023](docs/adr/0023-conversable-thread-subtopics.md)）。** 每个事项（Thread）可拥有独立的 `pi` 工作会话，与主对话互不阻塞；输入 `/btw` 可发起只读旁路快问，不改动事项状态也不触发派工。
- **常驻岗位与入站只读分诊（[ADR-0024](docs/adr/0024-resident-roles.md)）。** 可按职责配置常驻岗位（`/app/roles/:roleId` 或主对话 `@slug`），绑定仓库范围、岗位层备注与只读工具预设（`observer` / `triage_readonly`）。经签名校验的 GitHub / GitLab Webhook 事件可路由给对应岗位生成待审建议，不授予后台自动写派发权限。
- **跨仓项目与 DAG 依赖写闸门（[ADR-0025](docs/adr/0025-projects-and-thread-dependencies.md)）。** 用无独立会话的 `#slug` 项目（`?project=<slug>`）归组跨仓库事项，注入共享规范（`otto-project-spec`）并汇总 7 日开销。含未满足前置边（`report_done`、`pr_merged`、`manual`）的事项会拦截新写任务；项目首屏将「待确认启动」「需人工处理的阻塞」与全局「全部待办 N」清晰隔离。
- **目标仓库强绑定确认与 PR 观察归因。** 依赖解锁后绝不静默猜仓或离线排队：确认请求绑定展示给你的目标仓库令牌（`targetToken`），固定仓变更后未刷新即确认会返回 `409 pinned_repo_changed`。未满足的 `pr_merged` 边逐条展示 GitHub Watch 轮询与 GitHub/GitLab Webhook 真实归因状态，不拿平台密钥配置冒充仓库已接通。

## 多智能体编排与双层质量门禁

<p align="center">
  <img src="./assets/readme/zh-CN/orchestration.svg" width="100%" alt="多智能体五阶段编排与双层质量门禁流水线：只读架构调研产出云端蓝图、多机并行隔离施工、连接器本地硬校验、异构只读盲审触发温备返修，最后在临时分离工作树完成三路预合并试跑。">
</p>

- **角色画像选路与额度冷却续跑。** 支持 `architect`、`builder`、`verifier`、`advisor`、`general` 画像与 `fallbackProfiles` 回退链。遇到套餐配额限流时，会话挂起为 `idle` 并登记 `(机器, provider/agent)` 冷却窗口，重置后零模型开销自动续跑。
- **云端蓝图与跨机三路补丁中继。** 调研蓝图（`<= 64 KB`）与脱敏统一补丁（`<= 256 KB`）存入云端 SQLite，跨电脑接力时直接执行 `git apply --3way` 续接改动，无需把半成品分支推上远端。
- **跨引擎二诊与双盲委员会。** 施工遇阻可发起最多 2 次跨引擎只读二诊（`advisor_consult`），Steward 也可并发启动 2–3 路双盲只读会诊（`spawn_committee`）辅助关键方案拍板。

| 门禁与编排层 | 执行机制 |
| --- | --- |
| **一层 · 本地硬门禁** | 连接器以 `shell: false` 校验 `inScope` 路径范围并执行本机白名单测试命令（默认 fail-closed，需本机 `otto repo-config <path> --allow-verify "<prefix>"` 授权）。 |
| **二层 · 异构只读盲审** | 施工会话保持在 `pending_review` 温备态，剥离原作者推理交由异构只读 `verifier` 审查；发现问题直接在原 worktree 唤醒温备会话按 `maxRepairRounds` 返修。 |
| **并行拆单与预合并** | `dispatch_plan` 支持 `split`（前置拦截路径重叠）、`pipeline`（蓝图先行扇出）与 `race`（多路赛马择优），完成后在禁钩子的临时分离头工作树执行 `git apply --3way --index` 试跑（[编排方案](docs/plan/multi-agent-orchestration-and-gates.md)）。 |

## 系统架构

<p align="center">
  <img src="./assets/readme/zh-CN/architecture.svg" width="100%" alt="Otto 三层系统架构与信任边界：浏览器与通知渠道通过 HTTPS/WebSocket 连接自托管 Steward，本地多平台连接器主动出站接入，无需开放入站端口，代码与密钥留在本机。">
</p>

- **用 SQLite 账本承载连续性，而非无限拉长提示词。** 项目、事项、常驻岗位、worker 汇报、云端蓝图/补丁以及带来源与确认状态的备注均存于 SQLite + FTS5 结构化表；每轮仅注入有界态势简报，避免对话压缩冲掉早期约束。
- **确定的事交给代码，判断交给模型。** 依赖解锁扫描、PR 轮询、限流冷却唤醒、例行摘要与 `~/.otto/probes/` 下经 SHA-256 审批的本地探针均以零模型 Token 运行；模型不可用或超预算时，确定性卡片仍会呈现待决事项。
- **持久化、串行且可停止的轮次。** 用户消息先落库再按会话作用域串行执行，中途停止不会中断已派发的 worker（[ADR-0017](docs/adr/0017-turns-are-serial-and-cancellable.md)）。连接器主动发起出站 WSS 连接，家庭与办公电脑无需公网 IP 或入站端口。

## 日常使用示例

在工作台直接向 Otto 发送指令：

- **跨仓项目与 PR 合并依赖门禁：**
  > 「创建 `#auth-v2` 项目关联 `api` 和 `web-app`。先在 `api` 实现 JWT 接口，并把 `web-app` 登录页事项设为等待 `https://github.com/owner/api/pull/42` 合并后再提醒我确认启动。」
- **常驻岗位只读巡检：**
  > 「`@pr-gatekeeper` 检查 `api` 仓库当前打开的 PR 是否有数据库迁移风险，缺少回滚测试的生成待审建议。」
- **独立 worktree 本地排障：**
  > 「在 `mac-studio` 上用 `pi` 排查 `my-app` 的刷新状态丢失，拉独立 worktree 运行，提交修改前先问我。」
- **跨机蓝图拆单与盲审：**
  > 「先做只读调研定下导出接口蓝图，再把前后端拆单到两台在线电脑并行实现，开启异构盲审与预合并验证。」
- **只读 PR 跟进与零检出盲审：**
  > 「在这个事项下跟进 `https://github.com/owner/repo/pull/42`，检查 checks 与 statuses，每 15 分钟轮询直至合并；先发确认卡。」

## 安全边界与控制面

| 维度 | 机制与边界 |
| --- | --- |
| **显式确认卡** | 绑定目标仓库的 `depready:` 写任务启动、开启/取消 PR 跟进（[ADR-0019](docs/adr/0019-pr-watch-owner-confirmation.md)）、零检出 PR 盲审、跨机只读探针、清理含未合并改动的 worktree 及写入 `SKILL.md` 均须点击专用确认按钮。 |
| **三路独立停止与熔断** | 停止当前回复轮次、停止/中断 worker（含 5 态停止诊断）、取消 PR 跟进三路完全独立；事件与回看组成的无人值守推进链超过 **8 跳**（`autoHops`）自动熔断。 |
| **零检出 PR 盲审** | 直接从裸 Git 对象提取 `git_pr_diff`（禁用 `core.hooksPath`、拒绝章鱼合并、不触碰本地脏工作树）交由异构只读引擎审查。PR 跟进不改代码、不重跑 CI、不合并 PR。 |
| **入站与出站 Webhook** | 入站 `/owner/in/github` 与 `/owner/in/gitlab` 密钥加密落盘（`secretbox`）、限流坏签名、清洗唤醒标记并支持暂停重放；带 SSRF 防护的出站 Webhook（飞书、钉钉、企微、Slack、通用 HMAC）自动剥离一次性登录令牌。 |
| **受限网页搜索（可选）** | 默认关闭；配置 `TAVILY_API_KEY`（固定 basic、`<= 5` 条摘要、不抓全文）或 `BRAVE_SEARCH_API_KEY` 后启用。每轮主动提问最多查询 1 次且与行动工具隔离（[搜索配置](docs/self-hosted.md#optional-web-search)）。 |
| **9 页签控制面** | **记忆**（来源追踪与确认/取代）、**常驻岗位**、**项目**（依赖 DAG 与 PR 观察器）、**角色画像**、**排期**（例行任务与零 Token 探针）、**预算与遥测**（双账本核算）、**仓库技能**、**Worktree 体检**与**运维**（二次强认证保护的 FTS/清理/熔断复位）。 |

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
| [云服务器自托管操作手册](docs/self-hosted.md) | systemd 服务、HTTPS/WS 反向代理、TLS、可选搜索/Push、升级与备份 |
| [连接器操作文档](docs/agent-connect.md) | 配对、授权目录、仓库写入策略、本地探针、桌面通知、代理与排错 |
| [使用说明与 Owner API](docs/usage.md) | Owner API、入站/出站 Webhook、本地 agent 模型配置、二次强认证与会话流 |
| [PR 跟进说明](docs/pr-watches.md) | 确认卡、CI/评审/冲突分诊、停滞提醒、零检出交叉盲审与证据范围 |
| [项目、常驻岗位与子会话 ADR](docs/adr/0025-projects-and-thread-dependencies.md) | [跨仓项目与依赖门禁 (ADR-0025)](docs/adr/0025-projects-and-thread-dependencies.md) · [Owner 确认补充方案](docs/plan/projects-and-thread-dependencies-owner-workflow.md) · [常驻岗位 (ADR-0024)](docs/adr/0024-resident-roles.md) · [可对话事项子话题 (ADR-0023)](docs/adr/0023-conversable-thread-subtopics.md) |
| [多智能体编排与质量门禁方案](docs/plan/multi-agent-orchestration-and-gates.md) | 角色画像选路、云端蓝图与补丁中继、二诊/会诊、双层门禁温备返修与跨机预合并试跑 |
| 贡献者参考 | [架构设计](docs/design/steward.md) · [Node 与 Workers 适配](docs/design/node-host.md) · [产品规格](docs/spec.md) · [人工监督改进流程](docs/design/otto-improvement.md) · [路由评测](docs/routing-eval.md) · [记忆评测](docs/memory-eval.md) |

## 许可证

Otto 采用 [MIT License](LICENSE)。
