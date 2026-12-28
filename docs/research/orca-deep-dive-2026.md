# Orca × Otto 源码级深度对照与演进调研（2026-12）

- **日期**：2026-12-27
- **文档定位**：多轮双模型联合架构研讨的完整结论与源码证据汇编（**Research Synthesis / Handoff Brief**），供后续 Agent 统一收敛内容、起草正式 ADR 或实施计划使用；本文档**不锁死实施排期，不包含代码修改或运行时测试结论**。
- **参与方**：Antigravity + GPT-6.3-Astra（medium，4 轮交叉查证与辩论收敛）。
- **核验基线**：
  - **Otto 本地工作区**：`d:\project\otto`（基于提交 `041dc46 feat: implement ADR-0015 governance and ADR-0016 in-place handoff` 及其当前未提交工作区；注意 [ADR-0016](../adr/0016-cross-engine-in-place-handoff.md)、[ADR-0017](../adr/0017-sandboxed-html-artifacts-and-visual-evidence.md)、[ADR-0020](../adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md) 文档头仍标 `proposed`，但相关迁移与大量运行时代码已落地于工作区，下游 Agent 不可仅凭 ADR 状态判断实现进度；[ADR-0022](../adr/0022-owner-takeover.md) 为新起草方案）。
  - **Orca 参照仓**：[`stablyai/orca`](https://github.com/stablyai/orca) `main` 分支真实源码与官方文档（2026-12-27 在线核对），结合用户提供的 Orca `UX Designer` Bot `SOUL.md` 真实截图。
  - **前置关联**：延续并扩展已立项的 [docs/plan/archive/orca-selective-adoptions.md](../plan/archive/orca-selective-adoptions.md)（ADR-0016 ~ ADR-0021）。

---

## 0. 核心总判断与统一工作语义

### 0.1 一句话总判断

> **Otto 目前赢在“执行与安全底座”（单文件 SQLite 双运行时、单 Owner 信任根、零静默写盘、受控并行与异构谱系）；Orca 赢在“注意力治理、工作流转与活岗位体验”。**  
> **Otto 已经很好地解决了「Agent 如何可靠地执行任务并记住项目踩坑」，眼下最值得补齐的是「让用户随时看得见执行、审得了结果、教得动岗位习惯、在真正需要自己时才被打断并能用手机解除阻塞」。**

### 0.2 串联全部七个模块的统一工作语义

无需照搬 Orca 的全部实体，也无需再造第二套收件箱或自由群聊运行时；下游方案应统一以下 9 个概念的边界（大部分已有账本承载，关键是语义不混用）：

| 语义概念 | 负责回答的核心问题 | Otto 当前承载 / 演化方向 |
| :--- | :--- | :--- |
| **Observation** | 我发现了什么？ | 账本事件、Webhook、Probe 结果（只读事实，不直接当指令） |
| **Suggestion** | 有什么值得主动启动的工作？ | `sh_role_suggestion`（非紧急，永不算 Needs you） |
| **Thread** | 我们在持续推进什么目标？ | `sh_thread`（吸收 `Done means / Waiting on / Next action` 正交语义） |
| **Worker** | 谁在具体执行？ | `sh_worker` + `sh_agent_profile` + Worktree 生命周期 |
| **Review Request** | 谁需要对指定版本提供独立判断？ | 拟补齐：带 `subjectRevision` 回执的跨 Role `Consult / Review` |
| **Wait** | 当前在等什么（Owner 还是外部）？ | 正交等待维度（`owner / external / dependency / machine / quota`） |
| **Decision** | 为什么必须由 Owner 拍板？ | 统一 `Needs you`（阻塞审批永不折叠） |
| **Artifact** | 有什么可检查的成果？ | 原生 `worker_diff` + `sh_artifact`（`diagnosis` / `html_report` / `html_decision`） |
| **Learning** | 下次如何做得更好？ | `sh_note`（事实/偏好）+ 拟补齐可演化 Role Playbook + `sh_managed_skill` |

---

## 1. P0 源码级硬发现（做任何上层产品前须先知悉或修复的真实断点）

以下均为本次双模型直接静态核验 `d:\project\otto` 源码确认的事实，供下游 Agent 优先处理：

### 1.1 【P0 Bug】多 Agent 编排层全线静默丢失 `AgentProfile.model`
- **Committee 路径**（[`apps/steward/src/dispatch.ts`](../../apps/steward/src/dispatch.ts)）：
  - `L2546–2557`：`ResolvedCommitteeMember` 类型无 `model` / `modelSource` 字段；
  - `L2675–2683`：`resolveForDispatch()` 虽返回 `res.model`，组装 `target` 时仅取 `agent`、`account`、`profileId`、`reasoningEffort`，丢弃了 `res.model`；
  - 事务内抢槽 `batch.pick()` 亦缺少模型维度；
  - `L2918–2930`：`workers.register()` 未持久化 `requestedModel`；
  - `L3037–3051`：`enqueueCommand(..., "start_worker", ...)` 未传 `model`（对比同文件普通 Worker 派发路径确实传递了 `model` / `modelSource`）。
- **Parallel Groups（`split` / `pipeline` / `race`）路径**（[`apps/steward/src/parallel-groups.ts`](../../apps/steward/src/parallel-groups.ts)）：
  - `L638–680`（`resolveSingleLeg`）：`L660` 用 `profRes.model` 校验了冷却槽位，但返回的 `StoredPendingPlanLeg`（`L101–118`）没有 `model` 字段；
  - `L803–843`（`dispatchResolvedLegs`）：派发写分片时仅读取 `deps.agentModelDefault?.(leg.deviceId, leg.agent)`，忽略 Profile 指定的 `model`（且 `pipeline` 延迟派发 Builder 时会重读可能已变化的机器默认模型）；
  - `L1325–1352`（`pipeline` architect 派发）：`workers.register()` 与 `start_worker` 命令同样未携带 `model`。
- **影响**：不修通「Profile 解析 → 冷却校验 → 事务抢槽 → 待执行分片持久化 → Worker 注册 → `start_worker` 下发」的模型一致性，所有多模型 Team Council 与 `race` 都可能退化为同引擎默认模型（伪多样性）。需先补获 `start_worker` 载荷的回归测试。

### 1.2 【UI 计数不一致】移动端底栏与顶栏 `Needs you` 口径打架
- [`apps/steward/ui/workspace.js`](../../apps/steward/ui/workspace.js) `L386–390`：移动端底部角标 `#mobile-count` 统计的是 `snapshot.threads.filter(t => t.state === 'waiting_you').length`（**Thread 数**）；
- [`apps/steward/ui/workspace.js`](../../apps/steward/ui/workspace.js) `L396` 及 `ui/model.js` `L170`：顶栏与页面标题统计的是 `snapshot.attention.length`（**决策卡数**）。
- 当单个 Thread 含多张决策卡或存在无 Thread 卡片时，顶栏与底栏数字会不一致；且顶栏点击 `attention`（`workspace.js:6019`）仅回到 Home 并打开右侧 Context Panel，移动端缺少一级工作入口。

### 1.3 【跨 Role 路由陷阱】内部 Thread Wake 会强行重解析回当前单写者
- [`apps/steward/src/roles-routing.ts`](../../apps/steward/src/roles-routing.ts) `L386–420`：非自动触发的内部 Thread Wake（非 `routine:` / `webhook:` / `route:`）会按 `Thread 专属 piSessionId → 当前 active/paused ownerRoleId → Home` 重解析目标。
- **影响**：未来实现跨 Role `Consult / Review` 时，不能直接复用普通 Thread Wake 并塞 `targetRoleId`，否则请求会弹回给发起 Role 自己，必须走独立接收方路由且不授予原 Thread 写入权。

### 1.4 【巡检权限过宽】`isToolPermittedInRouteTurn()` 不适合直接给主动巡检复用
- [`apps/steward/src/llm/role-guard.ts`](../../apps/steward/src/llm/role-guard.ts) `L88–126`：允许 `notify_user`、`ask_user`、`answer_worker`、`update_thread`、`suggest_role_action`、`handoff_to_role`、`relay_to_thread`、`spawn_committee`、`cancel_fanout`、只读 `start_worker` 以及写入低信任 `role/project` 笔记。
- 纯巡检（Inspection Turn）必须收窄为更小的独立权限集，仅允许只读查证与写入有限条数的非紧急建议。

### 1.5 【记忆与建议边界细节】
- **防复活缺口**：[`apps/steward/src/notes.ts`](../../apps/steward/src/notes.ts) `L565–578` 的 `findExact()` 仅查 `status = 'active'`；已被 `supersede` 进 archive 的旧事实可能被长寿旧会话或历史 Checkpoint 重新提出。
- **Role 记忆混注**：[`apps/steward/src/notes.ts`](../../apps/steward/src/notes.ts) `L1402–1421` 的 `renderRoleNotesSection()` 将所有 active `role` 层笔记（含 `confirmed = 0`）一起注入上下文，虽有文字标注但缺乏清晰的「观察 → 事实 → 工作法」晋升隔离。
- **建议已采纳防复读缺口**：[`apps/steward/src/ledger-role-suggestions.ts`](../../apps/steward/src/ledger-role-suggestions.ts) `L207–240` 对 `dismissed` 有 `quietUntil` 冷却，对 `pending/snoozed` 只刷新 `rationale`（极佳防偷换设计），但对 `accepted` 后的同 `dedupeKey` 建议会立即重开为 `pending`，且按 `roleId` 隔离无法消除跨 Role 重复发现。
- **无感学习偏向项目层**：[`apps/steward/src/steward.ts`](../../apps/steward/src/steward.ts) `L5073–5104` 的 `enqueueEventNoteConfirmCards()` 只拉取 `unconfirmedProjectSince()`，与 `wake-text.ts` / `distiller.ts` 一样偏向仓库工程踩坑，尚未覆盖岗位工作法演化。

---

## 2. 七大主题深度对比与架构收敛结论

### 主题 1：Home、Activity Center 与 Worktree 全局态势展示

- **现状核对**：
  - Otto Home 右栏（[`workspace.js:2145–2170`](../../apps/steward/ui/workspace.js)）已有 `Needs you`、`Running`（仅显示标题/引擎/机器）和 `Recent Activity`（硬截最后 5 条）；`Worktree Audit` 偏磁盘清理，藏在 Control Plane；[`apps/steward/src/workspace.ts:1148–1210`](../../apps/steward/src/workspace.ts) 实际已在 Snapshot 中暴露了丰富的 `requestedModel` / `observedModel`、`worktreeStatus`、`branch`、`git` 统计、近期 `committees` / `parallelGroups` 及 `diagnosis`。
  - **关键语义陷阱**：
    1. **`Worker ≠ Worktree ≠ Thread`**：存在只读 Worker、原地接力产生的新旧 Worker、已清理 Worktree、并行分片，绝不能压平成一张“活跃 Worktree 表”；正确展示层级为 **`Thread → 执行组（Committee / Race / Split / Pipeline）→ Worker / Worktree`**。
    2. **已完成 ≠ 目标已达成**：如 `parallel-groups.ts:1700–1715` 中 `race` 会先将 group 标为 `completed` 再创建选胜 question，只消费 Worker 结束事件会把最需 Owner 处理的事项误判为完成。
- **两轮辩论收敛结论**：
  - **一级宽屏 `Activity` 主视图**（不加第四栏，复用 [`workspace.html:59–85`](../../apps/steward/ui/workspace.html) 已有的多 `<main>` 路由切换）：左侧导航置于 `All messages` 正下方；进入 `Activity` 时**收起右侧 Context Panel** 换取宽屏展示；过滤器同步到 URL（如 `/app?view=activity&filter=review`，继承 Project 过滤）；顶部提供 `Needs you` / `Running` / `Waiting` / `Ready to review` / `Up next`（或 `All`）切换。
  - **Home 右栏保持精简**：仅保留紧凑 `Needs you` 与运行摘要，顶栏计数点击直达对应 `Activity` 过滤器。
  - **硬约束**：
    - 首版纯从现有 Workspace Snapshot 派生（例如新增 `ui/activity-view.js`），**不新加 SQLite 表、不造第二套待办/已读账本**，所有决策继续引用原 `cardMsgId` 与 Thread；
    - **禁止虚构进度百分比**，只展示可信离散进度（`2/3 席位已返回`、`等待选胜`、`限流冷却中`）；
    - **不加 Connector 定时 `git status/diff` 轮询**，明确区分实时执行态与最近一次报告的 Git 统计；
    - 普通 Role Suggestion 留在 Role 队列，Home 仅现紧急与阻塞项；`Ready to review` 须有清晰生命周期边界，避免陈年已完成 Worker 永驻列表。

---

### 主题 2：图形化 Diff 审阅、行级批注返修与 `race` / `split` 对比

- **现状核对**：
  - Otto 已具备按需中继、零 DO 落盘的 Unified Diff 查看器（[`workspace.js:1461–1515, 1915–1978`](../../apps/steward/ui/workspace.js)、[`docs/plan/archive/worktree-diff-and-archive-cleanup.md`](../plan/archive/worktree-diff-and-archive-cleanup.md)），多级预算定义于 `packages/protocol/src/git.ts:34–38`（上限：500 文件、50 commits、128 KiB 内联 patch、192 KiB 序列化 payload、10s 超时、UI 抽屉 1,000 行 / Dialog 2,500 行）。
  - 缺口：入口深藏在 Thread 右栏 Worker 折叠抽屉中；缺双栏 Split 视图；缺代码行级批注→打包返修闭环；缺 `race` / `split` 结构化横向对比。
- **收敛结论**：
  - **统一 Review Surface**：从 Thread 顶部 `Review changes`、`Activity` 的完成项、`Race` 对比卡和原 Worker 按钮统一进入全宽审阅界面；坚持 **vanilla JS + CSS Grid 实现 Unified / Split 切换**（扩展 `parseDiffLines()` 配对同 hunk 增删行；第一版不上 Monaco、不强求复杂语法高亮，优先稳妥处理 rename / 未跟踪文件 / 截断 / 大文件懒加载）。
  - **行级批注的核心难点是版本漂移与返修守卫**：
    - `worker_diff` 采集的是 `base` vs 当前工作目录（含未提交修改），`HEAD` 未变内容也可能已变；
    - 首版浏览器内存 Review Draft 每条批注须锚定 `(workerId, path, oldPath?, baseSha, headSha?, patchDigest, side, line, hunkHeader, quotedLines, comment)`，并显式处理现有 `workspace.js:1461` 的缓存失效；
    - 发送前重拉涉及文件 Diff 核验：Patch 未变直接打包；行号变但上下文唯一匹配提示已重定位；内容变或多重匹配标过期需重确认；截断片段禁止盲目批注；代码摘录按不可信内容包裹防 prompt injection。
    - **返修路由**：默认「交给 Otto 返修」，仅在完全通过 `dispatch.ts:1336–1385` `sendToWorker()` 守卫时允许「直发原 Agent」（只读成员、已被 Handoff 替代的 Worker、待选胜 Race Leg、已清理 Worktree 均禁直发；批注不能自动替代写入授权）。
  - **严格区分 `race` 与 `split`**：
    - **`race`（竞争方案）**：结构化对比表（基线 SHA、变更规模、门禁/测试结果、耗时、主要风险 + Diff 入口 + `racepick:` 采纳）；若两 leg 基线不同或跨机器，必须显式标明，不可假定能本地 `git diff A B`。
    - **`split`（互补分片）**：不做优劣排名，聚焦文件集合、意外重叠检测、依赖与集成验证结果。
  - **与 ADR-0017 的分工**：[ADR-0017](../adr/0017-sandboxed-html-artifacts-and-visual-evidence.md) 沙箱 HTML 产物负责 UI 截图、基准图、架构/Council 决策对比页；源码 Git Diff 与行级批注留在 Workspace 原生 UI。

---

### 主题 3：Slack 原生双向监听与 Pick Up 闭环

- **现状核对**：
  - Otto 出站已支持 Slack Incoming Webhook（[`apps/steward/src/channel/webhooks.ts:400–409`](../../apps/steward/src/channel/webhooks.ts)，仅 `JSON.stringify({ text })`）；入站支持 GitHub / GitLab / Linear / `generic:<slug>`（[`apps/steward/src/inbound-adapters.ts`](../../apps/steward/src/inbound-adapters.ts)、[ADR-0020](../adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md)），尚无原生 Slack 入站。
- **两轮交锋收敛结论**：
  - **安全铁律（明确反对 Slack Owner DM 自动提权）**：即便验签通过且 `slackUserId` 是 Owner，Slack 仍可能含外部转发/粘贴内容且账号生命周期独立。**所有 Slack 入站一律走 `route:<routeId>` 只读权限**（分诊、只读调查、Committee、产出 `launch_plan` 建议），**一切写操作与方案确认 100% 收口回 Otto Workspace（通过回帖内深链直达审批卡）**。
  - **通道分工（放弃单频道 Incoming Webhook 硬撑双向回帖）**：
    - 现有 Incoming Webhook：继续承担固定频道通知、日报、告警；
    - 原生 Slack 双向闭环：新增 `SlackInstallation (installationId, teamId, botUserId, sealedBotToken, enabled)`（`secretbox` 加密存储最小权限 Bot Token，App scope 仅需 `app_mentions:read`、`im:history`、`chat:write`，**不申请 `chat:write.public`**）+ `SlackReplyBinding (threadId, installationId, channelId, rootTs, routeId)`；
    - **禁止把 Bot Token 塞进通用任意 URL Webhook 发送器**：复用脱敏/重试底座，但用独立定向发送函数调用固定 `chat.postMessage`，并显式处理 HTTP 200 但响应体 `ok: false` 的业务失败。
  - **协议、去重与 Pick Up 分层**：
    - 严格分离 `eventKey = slack:${teamId}:${eventId}`（防 3 秒超时重试重复入队）与 `externalRef = slack:${teamId}:${channelId}:${threadTs ?? ts}`（`ts` 保字符串，用于同讨论串聚合并补充 non-Git 源路由支持）；
    - 短事务持久化去重与入队后立刻返回 HTTP 200，异步由现有 `drainWakes()` 驱动；忽略 Bot 自身/编辑/删除事件，首版不监听整频道普通聊天；
    - Slack 仅回三类克制消息（已接单 / 需负责人确认 + Workspace 深链 / 已完成 + 脱敏模板摘要），且不能仅凭单个 Worker 结束就宣称完工（需等 Race 选胜 / Split 集成 / Committee 汇总）；过程细节留在 `Activity`；
    - **Pick Up 三层拆分**：① Pick up conversation（入 Otto Thread）与 ② Pick up result（原帖回传）归首期；③ Pick up workspace（Owner 接管本地 Worktree 继续手改）归 [ADR-0022 Owner Takeover](../adr/0022-owner-takeover.md) 独立演进，不与 Slack 身份绑定授权。

---

### 主题 4：Bot 定义 vs Resident Roles & 多模型 Team Council

- **Bot 定义桥接（Role Bundle）**：
  - 保留 Otto 单身份、单信任根（[ADR-0010](../adr/0010-resident-roles.md) SQLite 账本为运行时唯一真相源），但吸收 Orca 文件化的可移植体验，支持 **Role Bundle 声明式导入/导出**（`role.yaml` + `SOUL.md` + `skills/*.md` + `councils/*.yaml`）。导入时默认 `paused`、关闭 `autoFanout`、Repo Scope 与 Profile 由本地 Owner 重新映射，默认不导出私有 Memory、凭据、Webhook 与历史 Thread。
- **Per-Role Steward Model**：**明确暂缓**。不为了 Team Council 重构 Steward 共享 Model Registry 与并发凭据切换；多模型协作留在 Worker 层最自然、收益最高。
- **多模型 Team Council 架构设计**：
  1. **四层解耦**：`Resident Role / Home`（主持与权限边界）→ **`Council Preset`**（议题类型、认知席位 `lens`、异构策略与轮次）→ `Agent Profile`（引擎/模型/账号槽位/机器）→ `Committee Run`（本次实际快照与证据）。
  2. **真·模型异构与代码基线一致性（反“伪多样性”）**：
     - P0 先修 `dispatch.ts` 与 `parallel-groups.ts` 的模型透传断点；
     - 区分「配置 Profile / 实际下发 `requestedModel` / 运行时观测 `observedModel`」，基于受控 Catalog 映射 **`modelFamily`**（不按 `agent` 名称充数，防止 `claude-code` + `pi` + `opencode` 全跑 Claude）；Fallback 后重检全体席位多样性（普通模式显式标降级，严格模式拒绝或要求 Owner 确认）；
     - 引入 **`CouncilEvidenceManifest`** 记录各席位读取的 `repoId`、`baseSha` 与脏目录策略，避免不同机器读了不同 commit 被误判成观点分歧。
  3. **执行形态定位**：
     - **V1 首发 100% Connector 只读 Worker（*Grounded Code & Architecture Council*）**，发挥多引擎各自查仓、核对调用链、复用本机 CLI 环境的差异化优势；
     - 未来如需纯思路快评或第二轮轻挑战，再作为显式区分的 **`Context-only Advisor`（API 席位）** 扩展，并在 Matrix 中硬性标注其“仅基于提供材料、未独立查仓”，绝不伪装成独立代码验证。
  4. **有界协议与原生 `Council Matrix`**：
     - **V1 把 Round 1 盲独立会诊做到极致**：扩展现有 `diagnosis` JSON（在 4 KiB 单报告 / 6 KiB 汇总预算内），增加 `stance`、`proposal`、`evidenceRefs`、`assumptions`（前提假设）、`disconfirmingEvidence`（何种条件会证伪本结论）与离散置信度（高/中/低，不做未校准百分比加权投票）；
     - **Chair Synthesis + 原生 `Council Matrix`**：在 [`fanout-view.js`](../../apps/steward/ui/fanout-view.js) 上呈现席位立场矩阵、共识项、核心分歧、**强制保留少数派高严重度预警**（两票赞成不可抹掉有证据的 Blocker 反例）、缺席不计共识、以及 Otto 自己的明确判断；复杂图表可挂 ADR-0017 决策页；闭环衔接 ADR-0013 的 `Draft build plan → launch_plan → Owner 审批 → dispatch_plan`（保留 Role 与 Home 工具差异）；
     - **V2 定向质询（不做全员互评）**：仅在 Round 1 出现关键冲突时，由 Chair 针对单一分歧点最多发起 1 轮定向质询；扩展 `sh_committee_run` 阶段字段（`running_round_1 → awaiting_synthesis → running_round_2 → finalizing → completed/cancelled`），确保 Round 1 未收口前不提前开放 `Draft build plan`、取消覆盖全部轮次、同行摘要用 `wrapPeerAgentMessage()` 隔离。

---

### 主题 5：Self-Learning + Living Soul + Memory 演化

- **用户截图的核心启发（见附录 C 全文转写）**：
  - 截图里 `(Jinjing 2026-11-27: agy neon medium instead of Opus medium; record the realized model; if agy cannot run as a worker, report the exact error, never fall back to Opus silently)` 一句话同时记录了规则制定人、日期、替代旧做法、留证要求与失败处理。
  - Agent 学习能力四级分类：**L1 事实记忆**、**L2 偏好记忆**（Otto 已强）、**L3 工作法学习**（如每次给 3–4 个并排 HTML 变体 + Mobbin 竞品表）、**L4 组织协作学习**（做完立刻请独立技术审查）。Otto 现有无感闭环（[ambient-memory-and-skill-loop.md](../plan/archive/ambient-memory-and-skill-loop.md)）聚焦的是“从仓库踩坑中学”，缺的是“从 Owner 日常指导中学怎么把岗位做好”。
- **Orca `soul-memory` 源码剖析（去伪存真）**：
  - **属于文件系统补丁（Otto SQLite 天然免疫，借鉴价值低）**：Turn 结束时自动补回整文件覆盖误删的行（`bot-memory-record.ts`）。
  - **具有跨架构普适价值（Otto 强烈建议吸收）**：
    1. **活会话热更新 + 可见生效提示**：`bot-turn-given.ts` 指纹同步 + `bot-context-note.ts` 显示 `Updated soul applied`，消除用户“不知道它到底记住没”的焦虑；
    2. **防粘贴污染（`ownerTypedSegments`）**：剥离 `<pasted_content>` 与 `>` 引用行——明确区分「用户提供的讨论材料」与「用户授权的长期规则」；
    3. **防旧知识跨时间复活（14 天 `readd-guard`）**：SQLite 也需要防止已被 `supersede` / 删除的旧偏好从长寿旧会话回流（但不能盲抄 0.8 词相似度做最终裁决）；
    4. **语用保护 + 无工具受限 JSON Ops 整理 + 冲突安全 Undo**：`bot-memory-line-kinds.ts`（`Rule/Prefers/Decided/Lesson/Fact` 保护）+ `bot-memory-ops.ts`（仅 `merge/retire/demote`，禁改措辞，单次移除上限 25%；注意 Orca 目前将该 Ops 模式与 14 天防回写放在 `.orca-memory-pilot` 试点标记下）+ 避开后续新改动的 Undo 历史。
  - **安全与工程隐患（Otto 明确拒绝）**：
    1. **不开放模型直接自改 `SOUL.md`**：存在外部内容持久化提示词污染风险；
    2. **不把系统硬约束写成自然语言**：`never fall back silently`、`never recursively request myself`、`get approval first` 必须由系统运行时代码硬强制。
- **Otto 演进蓝图（界面统一成一份“活岗位手册”，底层五层分权治理）**：
  1. **Charter（`sh_resident_role.soulText`）**：岗位职责与长期定位（控制面锁定，延续 ADR-0010 红线）；
  2. **Playbook（拟新增概念层：可演化岗位工作法）**：带 `category (principle|workflow|deliverable)`、`appliesWhen`、`revision`、`status (proposed|active|superseded|retired)`、`evidenceRefs`、`approvedBy/At`；对话中 Owner 明确纠偏时，Role 在聊天内弹极简 Diff 修订卡（`[采纳更新] [仅本次] [编辑]`，采纳前做基准版本校验，采纳后热生效并显示 `vN 已生效 · 撤销`）；涉及放宽授权的要求不进 Playbook，转正式权限设置；
  3. **Shared Skills（复用 ADR-0012 `sh_managed_skill`）**：产品化为跨岗位共享「团队规程」（如 `UX Review Standard`），并区分「可供参考 / 默认加载 / 执行前必须满足」；
  4. **Runtime Policies（Profile / Council Policy / Recipe / Gate）**：硬性执行约束（🔒 标记展示在岗位手册中）；
  5. **Memory（`sh_note` 四层 + 受限语义整理）**：在现有零 Token 确定性 Maintenance（`notes.ts:1601–1757`）之上，按需叠加低权限语义整理候选（合并近义偏好、移出已完工临时状态、提示新旧决策冲突）+ 面向用户的「近期学习历史与一键撤销」。
  - **四条核心原则**：① 对话即教学、长期改变必须有来源；② Soul 统一呈现、底层分权治理（`Memory` 解释为什么，`Playbook` 规定通常怎么做，`Policy` 决定系统允许怎么做）；③ 学习可逆、遗忘受保护；④ **以行为改变为完成标准**——严格区分 **已采纳 → 已加载 → 已验证**（借助 Gate Receipt、Artifact 与 Council 验证是否真遵守，避免“写进 Prompt 就当学会”）。

---

### 主题 6：`Look around`（主动巡检）

- **Orca 源码实证**：
  - `bot-look-around-policy.ts` 在 PreToolUse / Bash+PowerShell 双语法解析 / Connector 动词 / Orchestration 方法四层强制纯只读白名单，甚至禁止修改 `MEMORY.md`，并与零工具的 `reply-only` 模式区分；
  - `bot-look-around.ts` & `bot-look-around-state.ts`：默认工作日白天每 4 小时跑（8/12/16/20 点），产出严格进 **`Up next / Suggestions`（永不算 `Needs you`）**，每轮最多 5 条（默认显 3 条），提供 `DISMISSED_FOR_MS = 30 天` 与 `STARTED_RECALL_MS = 14 天` 防复读，规范化 PR/Issue URL 去重，支持预填第一人称 `ask`，并巡检 7 天无主 Worktree 与闲置 Item。
- **Otto 承接与超越思路**：
  - **L0 三源零 Token 预检 + L1 按需分析**：L0 必须覆盖 **`Event`（新事件）+ `Delta`（Probe/状态变化）+ `Time`（长期无变化跨过停滞阈值，如 PR 5 天未审、脏 Worktree 7 天未动，且跨过同一阈值不连环重唤）**；同时明确标注“机器离线 / 数据过期 / 未配置”，不把缺失证据误判成停滞；
  - **独立窄权限 `Inspection Turn`**：不复用过宽的 `route:` 权限集合；巡检回合禁用修改记忆、改 Thread 状态、直发通知、派 Worker/Committee、跨 Role 交接，唯一允许的业务写入是有限条数的非紧急建议（且 Otto 直接查 SQLite 账本 + 受控 Probe，无需维护庞大 Shell 白名单）；
  - **建议反馈闭环升级**：在 `ledger-role-suggestions.ts` 保留“Pending 仅刷新 rationale 不换动作”的优点，补齐 `accepted/started` 冷却窗口，并用 `subjectKey + issueKey + revision` 在 Owner 视图做跨 Role 聚合去重（不打破 Role 私有记忆隔离）；
  - **严分「预填草稿 `ask`」与「Owner 授权」**：`Start` 填入可编辑输入框不等于 `user:` 授权或 `user_said` 长期规则。

---

### 主题 7：跨 Bot 协作 & Mobile / `Needs You` / `Items` 交互

#### 7.1 跨 Bot / 跨 Role 协作
- **坚决绕开自由多 Bot 群聊执行协议**：Orca `src/main/bots/groups/` 多达 48 个文件来兜底自然语言 `@mention` 驱动的分布式调度（`rootRequestId`、`stoppedThroughSequence`、重放、截断保 mention、迟到回复等）；Otto 应继续坚持单协调者与结构化编排。
- **借壳吸收群聊的展示层价值**：在 Council / Review 界面按专业角色呈现观点碰撞、反对理由与单点追问，底层仍走受控席位与统一取消。
- **补齐结构化跨 Role 协作三态**：
  - **`Consult`**（专业咨询，不换 Owner）
  - **`Review`**（对确定版本 `subjectRevision` 做独立复核并返回 `resultArtifactId`，不换 Owner——**任何专业判断必须绑定它所审的那一版事实**，避免 Commit A 审过被当成 Commit B 也通过）
  - **`Handoff`**（移交责任，换 Owner——沿用现有 `handoff_to_role`）
- **三条工程红线**：
  1. 绕开 `roles-routing.ts:386–420` 内部 Thread Wake 重解析陷阱，给 `Consult / Review` 独立接收方路由，不授予 Reviewer 原 Thread 写入权；
  2. 不只限 1-hop，必须同时用 **嵌套深度 + 根任务累计复核轮次 + 现有 `autoHops`** 防“改完再审、审完再改”循环；要求真正独立审查时仍须叠加 ADR-0016 写入谱系与隔离只读 Worker；
  3. **将 `Status never wakes` 固化为事件层级**：状态流进 `Activity` 提供可见性，只有提阻塞问题、提交最终结论或需重决策时才 Wake 消耗 Token。

#### 7.2 Mobile、`Needs You` 与 `Items` 交互
- **吸收 `Items` 核心语义而不新造 `sh_item`**：把 **`Done means`（完成标准）、`Waiting on`（等待对象：`owner / external / dependency / machine / quota`）与 `Next action`（下一步责任人）** 作为正交维度融入 Thread 与 Activity（同一 Thread 可同时 Running + Waiting CI + 有审批卡 + 有建议，不塞进互斥 `ThreadState`）。
- **PWA 移动端一等入口与统一红点**：不维护双端原生 App，将 [`workspace.html:89`](../../apps/steward/ui/workspace.html) 移动端底栏升级为 **`Chat | Activity (Needs you 唯一红点) | Threads | Machines / More`**，修复 `workspace.js:386–396` 的 Thread 数 vs 卡片数角标不一致，不把 Running / 未读 / Suggestions 混进红点。
- **四条高价值决策防误触规则**：
  1. **阻塞审批与高风险决策永不折叠**（吸收 `needs-you-fold.ts` 排序与键盘焦点保护；但在 Otto 中按「是否需要授权 / 是否阻塞执行 / 是否立即打断」重新划分，不把非阻塞的 `skilloffer:` 混进顶部阻塞区）；
  2. **Visit-locked 防拇指误触排序**（吸收 `mobile/src/activity/activity-order.ts`）：在实时 Snapshot 推送期间锁定本次访问已读行的分组位置，防止手指点审批瞬间位移；批量新事件提示“有 N 条新活动”手动刷新；
  3. **分风险等级的提交前 Undo 窗口**（改良 `needs-you-held-answers.ts`）：忽略建议、稍后提醒、普通问题可用短暂延迟 Undo；**PR 合并、写入授权、Race 选胜必须显式确认提交，绝不在 PWA 切后台/锁屏时自动提交暂存答案**；
  4. **多问短选项合并决策卡（带推荐项）**：减少手机多轮往返打字，但严禁把高风险权限授权混进普通业务问题或由推荐项静默预选；与 ADR-0017 HTML 决策页结合时最终提交仍走原生控件。
- **通知与隐私**：坚持 Otto [`push.ts:197–199`](../../apps/steward/src/push.ts) 的 **Content-Free 无正文 Push**（不学 Orca 将业务文本暴露给 APNs/FCM 推送链路）；同时在 ADR-0015 静默治理基础上把“普通 Agent 正常完成”默认设为仅标未读不响 Push，仅在需要 Owner 介入、高风险审批或不可恢复异常时强推送。

---

## 3. 综合取舍矩阵（给下游 Agent 的硬边界清单）

| 方向 | 强烈建议吸收（Do） | 明确不做 / 避坑（Non-Goals） |
| :--- | :--- | :--- |
| **模型与编排一致性** | 统一修通 `spawnCommittee`、`resolveSingleLeg`、`dispatchResolvedLegs`、`pipeline` architect 的 `profile.model` 透传、抢槽与持久化 | 仅凭 Agent 名字宣称多模型异构；允许未声明的静默模型降级 |
| **Activity & Worktree** | 一级 `<main>` 宽屏 `Activity` 视图（收起右栏、URL 过滤）；按 `Thread → 执行组 → Worker/Worktree` 层级派生 | 平铺 Worktree 替代 Thread；建第二套待办/已读表；高频定时 Git 轮询；虚构进度百分比 |
| **Diff & Review** | 统一 `Review changes` 入口；vanilla JS Split/Unified Diff；带 `(baseSha, patchDigest, hunkHeader, quotedLines)` 的行级批注返修；`race`/`split` 分语义对比 | 内置 Monaco/IDE/远程 Shell；跳过 `sendToWorker` 守卫直发批注；把 HTML 沙箱桥当作通用执行 API |
| **Slack 闭环** | 原生 Events 验签快 ACK + 独立 `SlackInstallation` / `SlackReplyBinding` Bot Token `chat.postMessage`；`eventKey` / `externalRef` 分离；写授权收口 Workspace | 用单频道 Incoming Webhook 撑多频道/DM；允许 Slack（含 Owner DM）绕过 Workspace 触发写权限；把 Bot Token 塞进通用任意 URL Webhook |
| **Team Council** | 四层解耦；受控 `modelFamily` 异构与代码基线校验；V1 全 Connector Grounded 盲独立会诊 + `assumptions/disconfirmingEvidence`；原生 `Council Matrix` 保留少数派预警；V2 单分歧定向质询 | 多 Bot 自由 `@mention` 群聊；多数票自动执行写任务；现阶段为 Council 重构 Per-Role Steward 凭据热切换；将未查仓 API 席位包装成独立代码审阅 |
| **Soul / Memory / Learning** | 界面统一“活岗位手册”+ 底层五层分权；对话内 Diff 修订卡 + 生效提示 + 冲突安全 Undo；防粘贴污染与跨时间防复活；已采纳→已加载→已验证闭环 | 允许模型直接静默改 `SOUL.md`；把硬执行约束写成自然语言 Prompt；放任低信任观察演变成隐性 Charter |
| **Look around** | `Event + Delta + Time` 三源零 Token 预检；独立极窄 `Inspection Turn`；30d dismiss / 14d started 冷却 + 跨 Role 去重 | 无差别高频烧模型巡检；让巡检回合拥有发通知/派工/改记忆权限；把模型预填 `ask` 冒充 `user:` 授权 |
| **跨 Role & Mobile / Needs You** | 带 `subjectRevision` 回执的 `Consult / Review` + 独立路由 + 三重防循环 + `Status never wakes`；正交等待维度；移动端一级 `Activity` Tab + 阻塞审批不折叠 + Visit-locked 排序 + 多问点选卡 + 无正文 Push | 48 文件级自由群聊状态机；另造 `sh_item` 与双端原生 App；PWA 切后台自动提交高风险授权；推送网关泄露明文正文 |

---

## 4. 参考演进顺序（供下游统筹时按优先级裁剪，非锁死排期）

1. **Phase 0（前置修补）**：修通全编排层（`dispatch.ts` + `parallel-groups.ts`）的 `profile.model` 解析、抢槽、持久化与 `start_worker` 下发一致性，补回归测试。
2. **Phase 1（最快见效：Work Visibility & Review 基础）**：新增一级 `<main>` 视图 `Activity`（含移动端底栏升级、角标口径统一、Visit-locked 排序、阻塞审批不折叠）；统一 `Review changes` 入口；Diff 支持 Unified/Split 切换；升级 `Race` 结构化对比卡。
3. **Phase 2（核心差异化：Verified Team Council V1）**：`Council Preset`、`modelFamily` 异构与基线校验、结构化立场/假设/反证、原生 `Council Matrix` + 衔接 `Draft build plan`。
4. **Phase 3（Living Soul & Review 闭环）**：岗位 Playbook 修订提议卡（Diff + 版本校验 + 生效提示 + Undo）、防粘贴污染与跨时间防复活、源码 Diff 行级批注返修（版本漂移校验 + `sendToWorker` 守卫）与 `Race`/`Split` 深度对比。
5. **Phase 4（主动巡检、跨 Role 复核与 Slack 原生闭环）**：`Event + Delta + Time` 零 Token 预检 + `Inspection Turn` + 跨 Role 建议聚合；带 `subjectRevision` 回执的 `Consult / Review`；Slack Events + Bot Token 定向回帖（写授权 100% 收口 Workspace）；多问短选项合并决策卡。
6. **Phase 5（进阶扩展）**：Council 一轮定向 Cross-Critique、Role Bundle 声明式导入导出、受限语义 Memory Consolidation、按需评估 Context-only API 挑战席位与 Per-Role Steward Model。

---

## 5. 完整证据附录（Evidence Appendix）

### 5.1 Otto 本地仓库源码证据清单（`d:\project\otto`）

| 路径与行号 | 核验事实 |
| :--- | :--- |
| `CONTEXT.md:11-18, 81-84, 106-112` | 单身份 Steward、Resident Role、Fan-out、Needs you、Workspace 术语与反模式边界 |
| `docs/plan/archive/orca-selective-adoptions.md` | 既有 Orca 选择性采纳计划（ADR-0016 ~ 0021）及 3 项 Non-Goals（无 `node-pty`/无多租户/无内置编辑器与无头浏览器） |
| `docs/plan/archive/ambient-memory-and-skill-loop.md` | 既有三闭环（派发注入项目记忆+技能索引、收尾记项目观察+`noteconfirm`、高摩擦 `sh_skill_offer`） |
| `docs/plan/archive/worktree-diff-and-archive-cleanup.md` | `worker_diff` 按需中继设计、零 DO 落盘原则与 5 态归档清理矩阵 |
| `docs/adr/0010-resident-roles.md` | Resident Role 单写者表、`route:<id>` 只读授权、模型禁改 Charter 红线、延后 Per-Role Steward Model 的原因 |
| `docs/adr/0012-managed-role-skills.md` | `sh_managed_skill` 托管技能（`role_only`/`always_worker`/`on_demand`、800 字索引、`sha256` 绑定） |
| `docs/adr/0013-bounded-role-fanout.md` | 异构只读 `spawn_committee`（2–4 成员、4 KiB diagnosis / 6 KiB digest）、`launch_plan` 审批、`draftOnly`、`dailyTokenCap` 不含 Worker |
| `docs/adr/0015-always-on-governance-and-quiet-routing.md` | 统一静默时段、Critical 白名单、晨间汇总、会话轮换与 leased wake |
| `docs/adr/0016-cross-engine-in-place-handoff.md` | 同机跨引擎冷/温原地接力、L1 Checkpoint 注入、累计写谱系 `lineageEnginesJson` |
| `docs/adr/0017-sandboxed-html-artifacts-and-visual-evidence.md` | `html_report` / `html_decision`、独立 `artifact_upload` 帧、无 Cookie 沙箱 CSP、宿主确认桥接 |
| `docs/adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md` | Linear / `generic:<slug>` 入站源、non-Git `route.repoId` 绑定、固定三段式 `sh_squad_recipe` |
| `docs/adr/0022-owner-takeover.md` | Owner 人工接管独立 Git worktree 的生命周期与远端 SHA 交回验收协议（Proposed） |
| `apps/steward/src/dispatch.ts:2546-2557, 2675-2683, 2918-2950, 3037-3051` | **P0 断点**：`spawnCommittee()` 丢失 `profile.model`，未持久化也未在 `start_worker` 下发 |
| `apps/steward/src/parallel-groups.ts:638-680, 803-843, 1325-1352` | **P0 断点**：`resolveSingleLeg()` / `StoredPendingPlanLeg`、`dispatchResolvedLegs()`、`pipeline` architect 全线丢失 `profile.model`；另 `L1700-1715` 展示 `race` 先标 `completed` 再建选胜 question |
| `apps/steward/src/roles-routing.ts:386-420` | 非自动内部 Thread Wake 强行按 `piSessionId → ownerRoleId → Home` 重解析目标 |
| `apps/steward/src/llm/role-guard.ts:88-126` | `isToolPermittedInRouteTurn()` 允许工具集过宽，超出纯巡检所需 |
| `apps/steward/src/notes.ts:565-578, 1402-1421, 1601-1757` | `findExact()` 仅查 `active`；`renderRoleNotesSection()` 混注未确认笔记；已有确定性 Maintenance |
| `apps/steward/src/ledger-role-suggestions.ts:199-241` | 支持 `dismissed` 冷却与 `pending/snoozed` 仅刷新 `rationale`，但 `accepted` 后同 key 会立即重开且未跨 Role 聚合 |
| `apps/steward/src/steward.ts:5073-5104` | `enqueueEventNoteConfirmCards()` 仅扫描 `unconfirmedProjectSince()`（偏向项目层） |
| `apps/steward/src/workspace.ts:1148-1210` | Snapshot 已暴露 Worker 模型观测、worktree、Git 统计及近期 fanouts/diagnosis |
| `apps/steward/src/channel/webhooks.ts:400-409` | Slack 出站当前仅发送 `JSON.stringify({ text })` |
| `apps/steward/src/push.ts:1-5, 197-199` | Content-Free 无正文 Web Push（只传 `kind/tag/url`） |
| `apps/steward/ui/workspace.html:59-89` | 已有 `conversation` 与 `session-view` 双 `<main>`；移动端底栏仅 `Chat / Threads / Machines` 三格 |
| `apps/steward/ui/workspace.js:386-396, 1915-1978, 2145-2170` | 移动端 `#mobile-count`（Thread 数）与顶栏 `summary.needs`（卡片数）口径不一致；Unified Diff 渲染与 Home 右栏三段结构 |

### 5.2 Orca GitHub `main` 源码与文档证据清单（`stablyai/orca`）

| 仓库路径 | 核验事实与备注 |
| :--- | :--- |
| `src/shared/bot-soul.ts` & `src/main/bots/workspaces/bot-home.ts` | `SOUL.md` / `MEMORY.md` / `AGENTS.md` / `bot.json` 目录结构；指示 Bot 在 Owner 改变工作方式时同步更新 `SOUL.md` |
| `src/main/bots/turns/bot-preamble.ts` | Bot 系统前置规则、First-run 写 `SOUL.md`、`MEMORY.md` 标为不可信笔记（`fenceQuotedText`）、`Items` 多 `--ask/--option/--recommended`、`Status never wakes` 提示 |
| `src/shared/bots/turns/bot-context-note.ts` | 聊天内展示 `Updated soul applied` / `Memory edited outside this chat` 生效提示 |
| `src/main/bots/soul-memory/bot-turn-end-memory.ts` & `bot-memory-record.ts` | Turn 结束防误删自动补回、队列串行提交、避开后续改动的冲突安全 `Undo` |
| `src/main/bots/soul-memory/bot-memory-readd-guard.ts` | 14 天防僵尸重生（`READD_GUARD_MS`、相似度 >= 0.8 + 无数字冲突 + Owner 未要求恢复 → 转存 `archive.md`；**受 `.orca-memory-pilot` 控制**） |
| `src/main/bots/soul-memory/bot-memory-ops-pilot.ts` | `.orca-memory-pilot` 试点标记；`ownerTypedSegments()` 剥离 `<pasted_content>` 与 `>` 引用行防粘贴污染 |
| `src/shared/bot-memory-line-kinds.ts` | `Rule / Prefers / Decided / Lesson / Fact` 类型与祈使词保护（`isProtectedBotMemoryLine`） |
| `src/main/bots/soul-memory/bot-memory-tidy-up.ts`, `bot-memory-tidy-up-ops-prompt.ts`, `bot-memory-ops.ts` | 凌晨 3–8 点无工具 Tidy-up；Ops 模式带 `L<n>#<hash>` 快照，仅允许 `merge / retire / demote`，禁改措辞，单次移除上限 25%（试点模式；常规模式仍允许整文件草稿整理） |
| `src/main/bots/soul-memory/bot-memory-salvage.ts` | 零 LLM 正则抢救被移出的 Owner 决策并按精确编号回复恢复 |
| `src/main/bots/bot-look-around-policy.ts` | `ReadOnlySessionMode = 'look-around' | 'reply-only'`；PreToolUse / Bash+PowerShell 双语法解析 / Connector 动词 / Orchestration 四层硬只读白名单 |
| `src/shared/bots/look-around/bot-look-around.ts` & `src/main/bots/look-around/bot-look-around-prompt.ts` & `bot-look-around-state.ts` | 默认工作日 `every-4h`（8/12/16/20 点）；每轮最多 5 条（显 3 条）；`DISMISSED_FOR_MS = 30d` / `STARTED_RECALL_MS = 14d`；规范化链接去重；预填 `ask`；扫描 7 天无主 Worktree 与闲置 Item |
| `src/main/bots/groups/bot-group-mention-handoffs.ts` & `bot-group-peer-requests.ts`（及同目录共 48 文件） | 多 Bot 群聊 `@mention` 唤醒、`rootRequestId` / `rootSequence` / `stoppedThroughSequence`、截断保 mention 与迟到回复状态机 |
| `src/shared/bots/needs-you/bot-now.ts` & `needs-you-fold.ts` | `Needs you` 严格排除 `Up next`；`approvals` 置顶永不折叠（`Math.max(5, approvals.length)`）并保留键盘焦点行 |
| `src/shared/bots/items/bot-items.ts` | `planned | working | waiting | needs_you | done | canceled` 状态模型；派生 `snoozed` 与 `stale`（有活 Worker/Wait/Open PR 永不 stale） |
| `mobile/src/activity/activity-order.ts` & `mobile/src/bots/items/needs-you-held-answers.ts` | Visit-locked 防拇指误触排序；提交前短暂 Undo 窗口（注意 Orca 切后台会自动提交暂存答案，Otto PWA 应避免对高风险授权这么做） |
| `docs/site/content/docs/bots/{index,security}.mdx`, `docs/site/content/docs/cli/orchestration.mdx`, `docs/site/content/docs/{mobile,notifications}.mdx` | Bot 权限模型、Agent Mail/Orchestration 规则、结构化聊天完成静默与移动推送明文暴露说明 |

### 5.3 用户提供的参考素材转写（Orca `UX Designer` Bot 界面截图）

- **定位**：`I design Orca's UX and review user-visible engineering changes, including my own designs.`
- **How I work（完整要点）**：
  1. （截图高亮）设计或评审前先读共享规程 `/Users/jinjingliang/.orca/bots/company/ux-review.md`；结论基于用户目标、UX 原则与证据，区分客观缺陷与个人审美偏好；
  2. 独立完成工程 UX 评审与提案自审；在获取新鲜独立 `agy neon medium` 反馈前先记录自身判断；内嵌带日期与人物的纠偏记录：`(Jinjing 2026-11-27: agy neon medium instead of Opus medium; record the realized model; if agy cannot run as a worker, report the exact error, never fall back to Opus silently)`；披露分歧且绝不递归请求自己；
  3. 遵守共享 2–4 轮上限；核验交互与截图、诚实报告缺口、不收敛则升级；代码由 Author worker 修改，技术评审归 `Team Eng Reviewer`，PR 就绪或 Author worker 报完工时**主动立即向其请求官方 code review** 后再向 Owner 汇报；
  4. 启动修复 Worker 前先给 HTML mockup/设计稿并获 Owner 批准；
  5. 每个提案并排展示多个变体（通常 3–4 个，含当前现状），绝不只给单一选项；
  6. 深度对照同类成熟产品（如 Search 对照 Slack/Google，Settings 对照同类产品）；
  7. 提案前必查 Mobbin（优先 Mobbin MCP，不可用时用 `orca browser / orca goto` 打开 mobbin.com 搜索并截图；实在无法访问则如实说明已尝试手段再退回对照产品）；
  8. 每个提案及改设计的 UX 评审必须附竞品对比表（Mobbin 结果在前，其余对照产品在后）。

### 5.4 探讨边界声明
- 以上全部 Otto 与 Orca 判断均为静态源码与文档只读核验，未修改任何代码，未运行单元/集成测试或真实模型验证；进入实施阶段时，须按 `AGENTS.md` 与对应 ADR 要求补齐实机验证与回归测试（特别是 P0 模型透传回归测试、UI 模块/Playwright 检验、以及触及事件交付时的 `formal/EventDelivery.tla` 检查）。
