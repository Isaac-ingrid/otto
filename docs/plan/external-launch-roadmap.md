# Otto 外部推广产品化与演进路线图（External Launch Roadmap）

> **状态**：持续跟踪外部验收（2026-12-28）。Track 0 已落地，ADR-0017 至 0033 已采纳并实现。外部试用指标见第 4 节，不能从本地回归推定。
> **前置依据**：[产品宪章](../product-charter.md) · [Orca 源码深度对照](../research/orca-deep-dive-2026.md) · [Orca 选择性采纳方案](archive/orca-selective-adoptions.md) · [ADR-0022 人工接管](../adr/0022-owner-takeover.md)
> **目标受众**：面向外部已熟练使用 Coding Agent（Claude Code、Codex CLI、pi、OpenCode 等）的独立开发者与 Owner-Builder。

---

## 1. 产品化与托管形态节奏（阶段 1 → 阶段 2）

Otto 保持严格单 Owner、单租户信任根。面向外部推广绝不直接把外部用户接到作者个人 VPS，也不在早期重做多租户共享数据库 SaaS，而是走 **Local-First 开源破冰 → 自托管省心化 → 官方托管个人云** 的三阶段路径：

| 阶段 | 运行形态 | 作者云端成本 | 外部用户基础设施成本 | 核心目标 |
| :--- | :--- | :--- | :--- | :--- |
| **阶段 1（当前焦点）<br>Local-First + 预构建自托管** | **用户本机优先**（[ADR-0023](../adr/0023-local-first-onboarding-and-model-optional.md) `otto local`）<br>+ 用户自有 VPS（预构建 Docker）/ 自有 Cloudflare（一键部署） | **几乎 \$0**（GitHub / npm / GHCR） | 本机 **\$0**；Cloudflare Free **\$0**（重度 \$5/月，国内需自定义域名且网络受限）；自购 VPS ¥30–¥60/月（已有机器/NAS 为 \$0） | 5 分钟零摩擦上手；零托管隐私顾虑；高效回收外部 Claude Code 与多系统真实问题 |
| **阶段 2（留存验证后）<br>Otto Cloud（托管个人中枢）** | 官方托管云，复用现有 **Cloudflare Durable Objects / 独立 SQLite** 做到**一人一隔离实例** | 极低边际成本（WebSocket 休眠按活跃计费） | 个人订阅费（买 7×24 常驻、手机推送、自动备份与免运维省心，不加价转卖模型 Token） | 承接“合上笔记本也要 7×24 盯 PR / 巡检 / 跨多机同步，但懒得运维服务器”的付费转化 |
| **阶段 3（远期可选）<br>小团队 / 组织自托管** | 企业内网或独立实例 | 按客户覆盖 | 商业授权 | 仅在个人主线跑硬后再评估（当下明确 Non-Goal） |

> **范围界定**：**无状态 E2EE Relay（手机扫码零 VPS 直连）与 Otto Cloud（托管多实例云）** 涉及独立的云端网络与账号信任边界，**明确延期另立后续 ADR**，不包含在 ADR-0023 至 ADR-0033 的实施范围内。

---

## 2. 合并后的四步执行总图

将 [产品宪章](../product-charter.md)、[Orca 源码深度对照](../research/orca-deep-dive-2026.md) 与已对齐的十一份后续 ADR（[0023](../adr/0023-local-first-onboarding-and-model-optional.md) 至 [0033](../adr/0033-bounded-media-storage-and-temporal-annotations.md)）收敛为以下执行顺序：

已交付的前置能力包括 [ADR-0017 沙箱产物](../adr/0017-sandboxed-html-artifacts-and-visual-evidence.md)、[0018 Owner API 与事件流](../adr/0018-scoped-owner-api-and-event-stream.md)、[0019 脱敏分享](../adr/0019-redacted-artifact-share-links.md)、[0020 入站适配与配方](../adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md) 和 [0021 排空升级](../adr/0021-connector-graceful-drain-upgrade.md)。[决策索引](../adr/README.md) 列出实现和回归依据。

### Track 0 · 底座扫雷与门面定调（已实现，回归入口见下）
1. **产品宪章与首屏叙事定调**：已落盘 [product-charter.md](../product-charter.md) 与本路线图，同步更新 [README.zh-CN.md](../../README.zh-CN.md)、[README.md](../../README.md)、[site/index.html](../../site/index.html) 与 [site/app.js](../../site/app.js)。
2. **修复多 Agent 编排层 `AgentProfile.model` 静默丢失**：已打通 [dispatch.ts](../../apps/steward/src/dispatch.ts) 与 [parallel-groups.ts](../../apps/steward/src/parallel-groups.ts) 的模型透传、冷却抢槽与持久化，并补充 [fanout-committee.test.ts](../../apps/steward/test/fanout-committee.test.ts) 与 [parallel-premerge.test.ts](../../apps/steward/test/parallel-premerge.test.ts) 双运行时回归。
3. **统一 `Needs you` 顶栏与移动端角标口径**：已修复 [workspace.js](../../apps/steward/ui/workspace.js) 移动端 `#mobile-count` 口径并补 [ui-modules.test.ts](../../apps/steward/test/ui-modules.test.ts) 回归。
4. **修补记忆防复活与防粘贴污染**：已在 [notes.ts](../../apps/steward/src/notes.ts) 与 [extension.ts](../../apps/steward/src/llm/extension.ts) 落地 `extractOwnerTypedSegments()`、`matchesOwnerVerbatimExcerpt()` 与 14 天防复活护栏，并通过 [notes.test.ts](../../apps/steward/test/notes.test.ts) 与 `eval:memory`（10/10）。

### Wave 1 · 外部推广 MVP（0→1 破冰 + 看得清、审得动）
- **[ADR-0023](../adr/0023-local-first-onboarding-and-model-optional.md)（Local-First 上手 & 无额外 Key 确定性委托）**：正式长期可用本地模式（`otto local` + 可信校验独立发行物，保持 Connector 零运行时依赖）+ 预构建 Docker Compose；无额外 Steward API Key 跑通结构化 Thread 与只读模板首次委托；Local→Cloud 显式切换迁移契约；Tailscale/Tunnel 手机指引；**一键可预览脱敏诊断包**。
- **[ADR-0024 Part A & B](../adr/0024-activity-surface-diff-review-and-decision-economy.md)（一级宽屏 `Activity` + 决策经济学 + 统一 `Review changes`）**：
  - `Activity` 从现有 Snapshot 派生，不引入第二套待办与已读表；Thread 工作维度的必要字段（`doneMeans / nextAction / workflowRevision`）由迁移 `084` 扩展，`waitingOn` 由真实账本事实确定性推导；
  - 移动端底栏升级、阻塞审批永不折叠、Visit-locked 防拇指误触排序（冻结位置不冻结新鲜度）、分风险等级 Undo 与最小 4 要素决策卡；
  - 原生 vanilla JS Unified/Split Diff 切换与 `race` / `split` 分语义结构化对比。
- **[ADR-0029 Part A](../adr/0029-external-delegation-scoped-bots-and-slack-loop.md)（Owner 主动 `/to-otto` 单向交入，Accepted）** 与 **[ADR-0022](../adr/0022-owner-takeover.md)（Owner Takeover，Accepted）**：已在 Wave 1 独立落地（Part A 无独立迁移、不依赖 `089` 与 Wave 3），打通“外部探索 → 主动交入 → 满足接管条件后人工接管 → 交回固定 SHA 验收”。

### Wave 2 · 护城河深化（做正确的事 + 跨天保真 + 可教性）
- **[ADR-0025](../adr/0025-durable-thread-constraints-and-idle-context.md)（会话外硬约束保真、里程碑换窗与两阶段空闲维护 · 迁移 `085`）**：建立 `sh_thread_constraint` 与 `sh_continuation_brief`，消除 `buildThreadSessionSeed` 截断丢失早期约束的风险，区分解除与遗忘正文防复活，提供三档直白维护策略与 Connector 回收前 L1 顺手采集。
- **[ADR-0026 Part A](../adr/0026-verified-team-council-and-living-playbook.md)（Verified Team Council · 迁移 `086`）**：保留 `sh_committee_run.status = 'running'` 语义并新增正交 `phase / phaseRevision`，落地受控 `modelFamily` 真异构、`CouncilEvidenceManifest`（含席位实测基线回执）、盲独立 `assumptions / disconfirmingEvidence`、原生 `Council Matrix` 保留少数派预警与可选 V2 单分歧定向质询（注：`086` 首次实施时原子安装 A/B 完整 DDL，功能独立启用验收）。
- **[ADR-0026 Part B](../adr/0026-verified-team-council-and-living-playbook.md)（Living Playbook · 迁移 `086`，与 Part A 独立启用验收）**：界面统一“活岗位手册”× 底层五层分权、对话内 Diff 修订卡（基准版本 CAS + `vN 已生效·撤销` + 冲突安全 Undo）、已采纳→已加载→已验证三态留证与 Role Bundle 导入导出。
- **[ADR-0024 Part C](../adr/0024-activity-surface-diff-review-and-decision-economy.md)（版本锚定行级批注返修）**：完整 `ReviewAnchor`（含版本化 `patchDigest`）+ 发送前重拉核验 + Steward/Connector 终审守卫。
- **ADR-0030 与 ADR-0031** 已落地。管家仅在未使用工具或白名单只读工具全部成功时，才可在预算内使用一个经批准的备用模型补答。Worker 限流时可按画像在同一引擎内降档。机器面板按需读取资源快照，自动新派工用近期压力为合格机器排序。

### Wave 3 · 消灭日常行政税与生态扩展
- **[ADR-0027](../adr/0027-intent-watches-and-look-around-inspection.md)（意图巡检与 `Look around` 零 Token 预检 · 迁移 `087`）**：4 大高频直白巡检意图、一次确认具体边界、`Event + Delta + Time` L0 预检与五态 `ObservationState`、独立拒绝优先 `Inspection Turn`、`30d dismissed / 14d accepted+started` 冷却与 Owner 视图跨 Role 去重。
- **[ADR-0028](../adr/0028-bounded-inter-agent-consultation-and-cross-role-review.md)（有界 Agent 咨询与跨 Role `Consult / Review` · 迁移 `088`）**：产物优先查找、五维根预算原子继承、独立接收方路由（绕开 `roles-routing.ts` 单写者重解析）、`subjectRevision` 绑定、防四条间接污染路径的独立盲审通道与 `Status never wakes`。
- **[ADR-0029 Part B & C](../adr/0029-external-delegation-scoped-bots-and-slack-loop.md)（Scoped External Bots & 原生 Slack 双向闭环 · 迁移 `089`）**：独立低信任外部 Bot 主体（`submit_request / get_request_status / submit_result`，严禁复用 `ownerAuthorized = 1` 的 Owner API）与原生 Slack 双向闭环（验签快 ACK、独立发送器与出站去重、写授权 100% 收口 Workspace）。
- **ADR-0032 与 ADR-0033** 已落地。Owner 可冻结不可逆打码的截图副本，单独签发 `/f/:token` 收集批注。普通分享保持只读。访客反馈默认私有，采纳后仍需 Owner 确认才可请求返修草稿。私有视频支持时间轴标注，上传不可用时保留随报告提交的关键帧。
- **后续独立立项（不在 `0023–0033` 内）**：无状态 E2EE Relay（零 VPS 扫码连手机）与 Otto Cloud（一人一独立 DO/SQLite 托管云）。

---

## 3. 已实施 ADR 索引与跨 ADR 依赖图

> 当前 `apps/steward/src/schema.ts` 已落盘至 `093_bounded_media_annotations`（见 [迁移定义](../../apps/steward/src/schema.ts) 与 [校验清单](../../apps/steward/src/prod-verify-manifest.ts)）。遵循 `schema.ts:27–37` 一次性迁移登记约束，任何已发布迁移 ID（含 `086`、`089`）严禁事后追加 DDL——后续演进须分配新迁移 ID。

| ADR | 文件与链接 | 波次与分部状态 | Steward SQLite 迁移 | 核心职责 |
| :--- | :--- | :--- | :--- | :--- |
| **ADR-0022** | [0022-owner-takeover.md](../adr/0022-owner-takeover.md) | Wave 1（Accepted / Implemented） | `083_owner_takeover` | 人工接管独立 Worktree、双端冻结守卫与远端 SHA 交回验收 |
| **ADR-0023** | [0023-local-first-onboarding-and-model-optional.md](../adr/0023-local-first-onboarding-and-model-optional.md) | Wave 1（Accepted / Implemented） | 默认无 | `otto local` 正式形态、无额外 Key 首日只读委托、迁移切换与脱敏诊断包 |
| **ADR-0024** | [0024-activity-surface-diff-review-and-decision-economy.md](../adr/0024-activity-surface-diff-review-and-decision-economy.md) | Part A/B: Wave 1 · Part C: Wave 2（Accepted / Implemented） | `084_thread_workflow_facets` | `Activity` 宽屏视图、决策分层与移动端防误触、Split Diff 与版本锚定行级批注 |
| **ADR-0025** | [0025-durable-thread-constraints-and-idle-context.md](../adr/0025-durable-thread-constraints-and-idle-context.md) | Wave 2（Accepted / Implemented） | `085_thread_constraints_and_continuation`、`090_idle_maintenance` | 会话外硬约束保真、遗忘防复活、里程碑换窗与两阶段空闲接续准备 |
| **ADR-0026** | [0026-verified-team-council-and-living-playbook.md](../adr/0026-verified-team-council-and-living-playbook.md) | Wave 2 · 原子 DDL，Part A / B 独立启用（Accepted / Implemented） | `086_council_and_role_playbook`（A/B 完整 DDL 原子安装） | Part A 多模型 Verified Team Council；Part B 对话即教学 Living Playbook 与 Role Bundle |
| **ADR-0027** | [0027-intent-watches-and-look-around-inspection.md](../adr/0027-intent-watches-and-look-around-inspection.md) | Wave 3（Accepted / Implemented） | `087_intent_watches_and_inspection` | 4 类意图巡检、L0 三源零 Token 预检、窄权限 `Inspection Turn` 与变化/跨 Role 去重 |
| **ADR-0028** | [0028-bounded-inter-agent-consultation-and-cross-role-review.md](../adr/0028-bounded-inter-agent-consultation-and-cross-role-review.md) | Wave 3（Accepted / Implemented） | `088_bounded_consultation_and_review` | 产物优先协作、五维根预算与单请求成本恢复、跨 Role `Consult / Review`、防间接污染盲审与 `Status never wakes` |
| **ADR-0029** | [0029-external-delegation-scoped-bots-and-slack-loop.md](../adr/0029-external-delegation-scoped-bots-and-slack-loop.md) | Part A: Wave 1 · Part B/C: Wave 3（Accepted / Implemented） | Part A 无独立迁移；Part B/C `089_external_delegation_and_slack`（B/C 完整 DDL 原子安装） | Part A `/to-otto` 主动交入；Part B 低信任外部 Bot 主体；Part C 原生 Slack 双向闭环 |
| **ADR-0030** | [Steward 模型容灾](../adr/0030-steward-model-resilience-and-safe-recovery.md) | Wave 2（已实施） | `091_steward_model_resilience` | 单备用、只读恢复与每日预算 |
| **ADR-0031** | [资源快照与压力派工](../adr/0031-machine-resource-snapshots-and-pressure-dispatch.md) | Wave 2（已实施） | 无 | 按需采样、压力降权与纯通知 |
| **ADR-0032** | [受控反馈](../adr/0032-moderated-external-artifact-feedback.md) | Wave 3（已实施） | `092_external_artifact_feedback` | 手动截图打码副本、私有收件箱、审核发布、返修草稿 |
| **ADR-0033** | [有界媒体](../adr/0033-bounded-media-storage-and-temporal-annotations.md) | Wave 3（已实施） | `093_bounded_media_annotations` | HTTP 上传、私有分段播放、关键帧降级与时间轴批注 |

> **依赖图图例**：`──▶` 表示硬前置依赖（必须先落地或同步对齐）；`- - ▶` 表示可选复用（非硬阻塞，独立上线仍可用）；波次按 `Wave 1 → Wave 2 → Wave 3` 推荐交付。

```text
实施前的 082 基线
  ├── [Wave 1] ADR-0022  Owner Takeover（硬依赖：被 0023/0024/0025/0026/0027/0028/0029 冻结守卫引用）
  ├── [Wave 1] ADR-0023  Local-First / Model-Optional ──▶ ADR-0029-A（Owner 主动 /to-otto 交入）
  └── [Wave 1/2] ADR-0024  Activity / Decision / Diff Review
         │                                     │
         │ (doneMeans 投影承接)                 │ (注意力分层硬前置)
         ▼                                     ▼
  [Wave 2] ADR-0025  Durable Constraints   [Wave 3] ADR-0027  Intent Watches & Inspection
         │                                     ▲
         ├─ - - - - - - - - - - - - - - - - - -┘  (可选读取长期目标/约束，非硬阻塞)
         ├─ - ▶ [Wave 2] ADR-0026-A  Team Council（可选引用约束版本；不依赖 0026-B）
         └─ - ▶ [Wave 2] ADR-0026-B  Living Playbook（不依赖 0026-A；推荐同波次交付）
                        │               │
      (复用证据清单与盲审隔离)         │ (非硬依赖；0028 仅需防其 candidate 间接污染)
                        ▼               ┆
                 [Wave 3] ADR-0028  Bounded Consultation & Cross-Role Review
                        │
        (身份域显式隔离参考，非运行强耦合；推荐 0028 先行定清内部协作边界)
                        ┆
                        ▼
                 [Wave 3] ADR-0029-B/C  Scoped External Bots & Native Slack Loop

  [Wave 2] ADR-0030  Steward 模型容灾（091）    ADR-0031  资源快照与压力派工（内存）
  ADR-0019 冻结分享 ──▶ [Wave 3] ADR-0032  团队标注收件箱（092）
  ADR-0017 视觉证据 ──▶ [Wave 3] ADR-0033  私有视频与时间轴（093）
```

---

## 4. 分阶段外部验收门槛（避免 Wave 3 能力卡住 Wave 1 受邀内测）

真实供应商故障切换、不同主机上的资源指标、生产 R2 和跨公网播放仍需单独实测。团队标注沿用单 Owner 审核，未开放多租户工作台。

保留全部 10 项核心验收要求，并按发布波次分层验收（任何已有功能的安全不变量在任何阶段均不可延期）：

| 阶段 | 必过验收项（从下表编号对应） | 目标验证群体 |
| :--- | :--- | :--- |
| **Wave 1 · 受邀外部体验** | **#1、#2、#3、#4、#9（模型不可用 / 机器离线 / 死信 UI 联合验收）、#10** + 已开放功能（`/to-otto`、`Activity`、Diff、接管）授权边界 | 3–5 位不了解 Otto 术语的外部 Claude Code / Codex 开发者零培训实测 |
| **Wave 2 · 公开能力扩展** | **#7（在 `0026-A` 实施时即验证已有污染路径：作者摘要 / 岗位记忆 / 0025 简报，不等 Wave 3 的 `0028`）、#8** + Council 真异构/少数派预警 + Playbook 修订与行级批注漂移检验 | 扩展至更广泛独立开发者公开试用 |
| **Wave 3 · 自动化与生态开放** | **#5、#6** + `#7` 扩展补验（`0028` 顾问摘要与 Playbook 候选污染链）+ External Bot 身份/双幂等隔离 + Slack 崩溃恢复/窄只读安全门禁 | 高频自动化与跨工具生态用户 |

**十项核心验收清单**：
1. **无 Steward Key 首日通关**：已有本机 Agent 且未配额外 Key，5 分钟内跑通首次只读委托与证据汇报（分项记录安装耗时与模型等待耗时）。
2. **无 VPS 长期可用**：`otto local` 独立持久运行、诚实标明休眠边界并支持受控单活迁移。
3. **零术语门槛**：无需先理解 Role / Profile / Skill / Recipe，即可完成派工、看证据、停止与次日接续。
4. **多模型真实透传**：编排层指定不同 Profile 模型时，真实下发至 `start_worker` 且不静默降级（Track 0 已修并补测试）。
5. **巡检变化去重**：同一提交同一 CI 失败连续多日不重复打扰；原因改变或失去观测能力时准确告警。
6. **免人肉传话且权力不穿透**：受控协作内事实可互通，但 Agent 超范围提议不获新权限，外部 Bot 文本绝不被当成 Owner 承诺。
7. **盲审无间接污染**：异构审查员输入不包含作者辩护或经顾问/记忆/简报/Playbook 候选转述的作者推理（Wave 2 在 `0026-A` 落地时即先验证已有路径，Wave 3 在 `0028` 补全全部四条路径）。
8. **换窗/整理不丢底线**：空闲整理或跨代际切换后，Owner 确认的不可碰约束、遗忘状态与工作现场零失真。
9. **运行态诚实**：在 Wave 1 即联合验收模型不可用、机器离线与死信 UI 三类状态，绝不展示虚假绿色正常态。
10. **一键脱敏诊断包可用**：外部用户遇到跨平台/跨 Agent 异常时，能预览并导出零凭据、零源码、零完整会话的诊断包。
