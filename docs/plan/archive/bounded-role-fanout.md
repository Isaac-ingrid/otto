# Otto 有界岗位扇出（Bounded Role Fan-out，蜂群式多子 Agent 派工）实施计划

状态：已完成并验收（2026-12-12；Stage 1–4 全部落地并通过 360 格守卫穷举、3,120 格 ADR-0011 扩展决策表、workerd / node 双运行时及 Playwright 浏览器端到端验证）。决策记录：[ADR-0013](../../adr/0013-bounded-role-fanout.md)（accepted）。
前置：[ADR-0012 岗位托管技能](managed-role-skills.md)（至少完成其 Stage 2 注入接缝）、
[ADR-0011](../../adr/0011-projects-and-thread-dependencies.md)、[多智能体协同与质量门禁](multi-agent-orchestration-and-gates.md)（`054`–`057`）。

## 0. 评审与 Owner 决定落地

### 0.1 方案审查（2026-12-12）

| 审查问题 | 本计划处理 |
| :--- | :--- |
| `route:` 自动拉起 4–6 个成员会放大成本 | `autoFanout` 默认关，开启后自动会诊最多 3 人（§4） |
| 「零 Connector 改动」与 report 新增 `findings` 字段矛盾 | 不改 report schema，Steward 侧从 `answer` 的 JSON 围栏块解析，失败回落 `summary`（§3.3） |
| 未对接 ADR-0011 依赖满足语义 | 只读会诊永不满足边；写扇出只经现有 `group:<groupId>` 事件；决策表补维度（§5.3） |
| 新建 `sh_swarm_*` 三张表与 committee / parallel group 重复 | 不建新编排表：扩展 `spawn_committee` 与 `dispatch_plan`，发现板复用 `sh_artifact(kind='diagnosis')` |
| 新增 `dispatch_swarm` 工具增加 Schema 成本 | 不新增；只扩展现有两个工具参数 |
| `cancel` 权限未定义 | `cancel_fanout` 属收紧操作，所有 provenance / 预设放行（§3.5） |
| Role 新配置未进迁移 | 迁移 `074_role_fanout_controls` + `ResidentRoleUpsertSchema` 扩展（§4.1） |
| 多仓只读成员会撑大 `sh_thread_repo` | 只读成员仓库不写入 `sh_thread_repo`（§3.2） |
| 三波写波次需要跨分片补丁接力，未设计 | V1 最多「1 只读波 + 1 写波」，即现有 pipeline |

### 0.2 Owner 决定（2026-12-12）

| 问题 | 决定 |
| :--- | :--- |
| 会诊成员占用 sibling 名额，挡住顾问二诊 | **方案 A**：会诊成员不计入 `MAX_IN_FLIGHT_SIBLINGS_PER_THREAD`，会诊自有上限（§3.4） |
| Role 并发上限 | **默认不限**，只受机器 `maxWorkers` 约束；Owner 可在 Role 上手动填上限（§4.3） |
| 每日 Worker token 上限 | **不做**。只在控制面显示 Role 今日 Worker token，不拦截任何派发；ADR-0010 的 `dailyTokenCap` 语义不变（§4.2） |
| 会诊结论转施工 | **加入 V1**：会诊结论一键起草 `launch_plan` 建议，仍需 Owner 批准（§5.4） |

## 1. 不变量

1. **不新增会话层与编排表**：协调者仍是 Role（或 Home / Thread）会话；成员都是 `sh_worker`；状态仍由 `sh_committee_run` / `sh_parallel_group` 承载。
2. **星型、零互发**：成员之间不传消息；中间结论经 `sh_artifact` + 屏障唤醒回到协调者，或经 pipeline 蓝图交给下一波。
3. **写授权不变**：`route:` / `routine:` / `event` 回合不能发起写扇出；Role 只能提 `launch_plan` 建议，Owner 批准后以 `user:web:<reqId>` 执行。
4. **依赖闸门不变**：写扇出与 `launch_plan` 批准在 Thread 被阻塞时拒绝；只读会诊放行。
5. **自动扇出需显式开启**：`autoFanout` 默认关；开启后人数受限；不按花费拦截。
6. **零 Connector 改动**：不改 worker `report` schema、不加协议帧，不涉及 `event_inbox` / `worker_ack` / `event_gap`。

## 2. 阶段

- **Stage 1**：异构只读会诊（`members[]`）、多仓成员、sibling 计数调整（方案 A）、发现板解析、`cancel_fanout`。
- **Stage 2**：Role 扇出控制：迁移 `074`、`autoFanout` 与可选 `maxConcurrentWorkers` 守卫、Worker token 只读展示。出口：穷举守卫决策表。
- **Stage 3**：写扇出：`dispatch_plan` 分片 `skillSlugs`（依赖 ADR-0012 Stage 2）、`launch_plan` 建议与目标绑定批准、会诊结论转施工快捷入口、ADR-0011 决策表扩展。
- **Stage 4**：工作台扇出指挥卡、建议审批清单、Role 扇出配置；Playwright E2E。

## 3. Stage 1：异构只读会诊

### 3.1 协议与工具参数

`spawn_committee` 新增可选 `members`（与旧 `prompt` + `profiles` 二选一，旧形态行为不变）：

```ts
members?: Array<{
  memberId: string;        // /^[a-z0-9][a-z0-9_-]{0,31}$/，组内唯一
  lens: string;            // 该成员自包含的只读视角指令，<= 4000 字
  profile?: string;        // 只读画像；写画像被拒
  repoRef?: string;        // 缺省用顶层 repoRef
  skillSlugs?: string[];   // ADR-0012，<= 3
}>; // minItems 2, maxItems 4
```

顶层 `topic` 与公共背景 `prompt` 保留，作为每个成员首轮的共同前缀。

### 3.2 派发规则（`dispatch.ts` `spawnCommittee`）

- 每个成员独立做 Role 作用域校验（`resolveStartWorkerRepoTarget`）；`route:` 回合每个成员都要过 `verifyRouteForRole`，即只能落在触发仓库。
- 成员之间优先异构家族（沿用 `selectBlindReviewerAgent` 逻辑），显式 `profile` 优先。
- 成员仓库**不写入** `sh_thread_repo`；只记在 `sh_worker.repoId` 与会诊行。
- `sh_committee_run` 新增 `membersJson`（`memberId → workerId, repoId, lens 摘要`），不新建表；迁移并入 `074`。
- 幂等沿用 `cmt_<cmdId>`。

### 3.3 发现板（`sh_artifact(kind='diagnosis')`）

- 成员结算时，在 Steward 侧从 `report.answer` 提取第一个 ```json 围栏块，按 `FanoutFindingsSchema = { findings: [{ title<=120, severity: blocker|high|medium|low|info, detail<=600 }] (<=8) }` 校验；失败则用 `summary` 生成一条 `info`。
- 每成员一行 `sh_artifact`（`<= 4 KiB`，脱敏 + `sha256`），`metadataJson` 记 `committeeId`、`memberId`。
- `committee_ready` 唤醒正文改为：每个成员一段 digest（`wrapPeerAgentMessage(kind="review")`），总上限 `6 KiB`；超时成员标「未返回」。
- Pipeline architect 与 plan 分片同样产出 diagnosis 行，供 Stage 4 展示；pipeline 交给 builder 的仍是原 blueprint 制品，不改。
- 成员 lens 末尾由 Steward 追加一段固定说明，提示可在 `answer` 末尾附 JSON 围栏块；不强制。

### 3.4 sibling 计数调整（方案 A）

现状：会诊成员是 `sibling` Worker，计入 `MAX_IN_FLIGHT_SIBLINGS_PER_THREAD = 2`（[`proposal.ts`](../../../packages/protocol/src/proposal.ts)）。该上限同时限制同一 Thread 的 advisor 二诊与 readonly proposal，计数点在 [`committee.ts`](../../../apps/steward/src/committee.ts)（~383）、`ledger-events.ts`（~1059）、`ledger.ts`（~1539）。所以 3 人会诊运行时，同一 Thread 上的二诊会被拒。

改法：

1. 三处 `activeThreadSiblings` 计数统一走一个 ledger 方法 `workers.activeAdvisorSiblings(threadId)`，排除属于活跃 `sh_committee_run` 的成员 workerId；不再各自手写 SQL。
2. 会诊自有上限：每次 `2..4` 人；每个 Thread 同时最多 `MAX_ACTIVE_COMMITTEES_PER_THREAD = 1` 个活跃会诊（第二个请求返回 `committee_in_progress`）。
3. advisor 与 readonly proposal 之间仍共享上限 2，行为不变。
4. 回归：会诊 3 人运行中，同 Thread 写 Worker 发起 advisor 二诊被放行；已有 2 个 advisor 在跑时第 3 个仍被拒；会诊结束后成员不再影响任何计数。

### 3.5 `cancel_fanout`

- 控制面：`POST /app/api/fanouts/cancel`，body `{ committeeId } | { groupId }`，`sh_web_request` 幂等。
- 工具：`cancel_fanout(committeeId? | groupId?)`，`replay: "safe"`；允许任何 provenance 与预设（含 `observer`、`route:`），前提是该会诊 / 组所在 Thread 是当前会话可写或 Role 拥有的 Thread。
- 实现：复用 `cancelActiveForThread` 的 CAS 写法，新增按 ID 的 `cancel(id)`；对运行中成员发 interrupt，跳过未启动分片；挂起的 `premerge_verify` 结果晚到时因 CAS 不能覆盖 `cancelled`。

## 4. Stage 2：Role 扇出控制

### 4.1 迁移 `074_role_fanout_controls`

```sql
ALTER TABLE sh_resident_role ADD COLUMN autoFanout INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sh_resident_role ADD COLUMN maxConcurrentWorkers INTEGER;   -- NULL = 不限，只受机器 maxWorkers 约束
ALTER TABLE sh_committee_run ADD COLUMN membersJson TEXT;               -- §3.2
ALTER TABLE sh_committee_run ADD COLUMN provenance TEXT;                -- §3.2/§5.4 外部来源溯源
ALTER TABLE sh_artifact ADD COLUMN metadataJson TEXT;                   -- §3.3 诊断制品关联 committeeId/groupId/memberId
ALTER TABLE sh_inbound ADD COLUMN draftOnly INTEGER NOT NULL DEFAULT 0;  -- §5.4 快捷入口
ALTER TABLE sh_run ADD COLUMN draftOnly INTEGER NOT NULL DEFAULT 0;      -- §5.4，随运行绑定传给 beforeTool
```

`ALTER` 包在 `ignoringDuplicateColumn` 里。`ResidentRoleUpsertSchema` 增加 `autoFanout?: boolean`、`maxConcurrentWorkers?: number | null`（`1..64`）。

### 4.2 Worker token 只读展示

`telemetry.ts` 新增 `roleWorkerTokensToday()`（按 Role 分组）：

```sql
SELECT t.ownerRoleId AS roleId, COALESCE(SUM(u.totalTokens), 0) AS tokens
FROM sh_worker_usage u JOIN sh_thread t ON t.threadId = u.threadId
WHERE u.day = ? AND t.ownerRoleId IS NOT NULL
GROUP BY t.ownerRoleId
```

口径与 ADR-0011 项目花费一致：归属跟随 Thread 当前 `ownerRoleId`，不新增计数器。控制面 Roles 页显示「今日 Steward / Worker token」两列。**不参与任何守卫判断。**

### 4.3 守卫（`llm/role-guard.ts` + `dispatch.ts`）

| 发起方式 | 需要 `autoFanout` | 会诊人数上限 | `maxConcurrentWorkers`（若已设置）超出 |
| :--- | :--- | :--- | :--- |
| `route:` / `routine:` 回合 `spawn_committee` | 是；未开启则拒绝并提示改用 `suggest_role_action` | 3 | 拒绝 |
| `route:` / `routine:` 回合单个 readonly `start_worker` | 否（行为同现状） | — | 拒绝 |
| `user:` 回合 `spawn_committee` | 否 | 4 | 拒绝 |
| `user:` 回合 `dispatch_plan` / `launch_plan` 批准 | 否 | 分片沿用 `MAX_PARALLEL_LEGS = 4` / `MAX_RACE_LEGS = 3` | 拒绝 |

- 并发计数：该 Role 拥有的 Thread 上非终态 Worker 数（`starting | running | recovering`，以及门禁持有中的 `pending_review | repairing`）。未设置上限时不计算。
- 机器层不变：每台机器 `maxWorkers` 满则按现有规则选别的机器或拒绝。
- ADR-0010 的 `dailyTokenCap`（Steward token，只拦自动唤醒）保持原样，不扩展到派发。

## 5. Stage 3：写扇出与建议审批

### 5.1 `dispatch_plan` 扩展

- `legs[].skillSlugs?`、顶层 `architectSkillSlugs?`，经 ADR-0012 接缝注入（`purpose = 'leg' | 'architect'`）。
- 拓扑与波次不变：`split` / `race` 单写波，`pipeline` = 只读 architect + 写波。

### 5.2 `launch_plan` 建议

- `ProposedRoleActionSchema` 新增 `ProposedLaunchPlanActionSchema`：`{ kind: "launch_plan", topology, repoRef, threadId?, newTitle?, goal?, architectPrompt?, architectProfile?, architectSkillSlugs?, legs[], verifyCommands?, keepBranchName?, sourceCommitteeId? }`（`legs[]` 可带 `addressesFindings?`，见 §5.4），复用 `dispatch_plan` 的校验（`inScope` 规范化、`detectInScopeOverlaps`、`isSafeOttoBranchName`）。
- 落库时解析并记录：每个分片的精确 `repoId`、候选机器、画像、模式、`inScope` / `doNotEdit`、技能 `{slug, sha256}`；生成 `planTargetToken`（对上述内容与 Thread 当前 `pinnedRepoId` 做 hash，沿用 [`dep-ready-target.ts`](../../../apps/steward/src/dep-ready-target.ts) 的 token 思路）。
- 批准（`role-suggestions-api.ts`）：客户端回传 token；服务端重算并逐项复验 Role 状态与作用域、Thread 未归档、`checkThreadWriteBlocked`、`inScope` 不重叠、机器在线与容量、技能 hash、§4.3 并发上限。任一失败 → 整体拒绝（`plan_target_changed` / `blocked_by_dependencies` / `skill_changed` / `capacity_exceeded` …），**不部分派发、不离线排队**。成功后以 `user:web:<reqId>` 调 `dispatchPlan`，幂等键为建议 ID。
- `formatRoleSuggestionSummary` 渲染完整编队清单。

### 5.3 ADR-0011 对接

- 只读会诊成员（`sibling`）不触发任何 `report_done` 满足（现状即如此，补回归）。
- 写扇出：只经现有 `group:<groupId>`（split / pipeline premerge 通过）与 `group:<groupId>:winner:<workerId>`（race 选胜者）满足。
- `launch_plan` 批准走 §5.2 复验中的依赖闸门；pipeline 扇出前复检已存在（`310e233`），补测试覆盖「建议生成后新增阻塞边」。

### 5.4 会诊结论转施工（快捷入口）

两条等价入口，结果都只是一条待批准的 `launch_plan` 建议，不会直接派发：

1. **Role 主动起草**：Role 在 `committee_ready` 回合（任意 provenance，含 `route:`）可调用 `suggest_role_action({ kind: "launch_plan", sourceCommitteeId, ... })`。会诊唤醒正文末尾附一句固定提示：「如结论需要改代码，可基于本次发现起草 launch_plan 建议」。
2. **Owner 一键触发**：会诊指挥卡的「起草施工方案」按钮 → `POST /app/api/fanouts/draft-plan { committeeId }`（`sh_web_request` 幂等）→ 服务端向**拥有该 Thread 的 Role 会话**投递一条模板化 owner 消息，引用 `committeeId` 与发现板 artifact id。
   - 该入站消息带 `draftOnly = true`（随 `sh_inbound` → `sh_run` 传递）；该回合 `beforeTool` 拒绝写模式 `start_worker`、`dispatch_plan`、`send_to_worker`，只能产出建议。
   - 按钮只在以下条件同时满足时显示：会诊所在 Thread 由 `active | paused` Role 拥有、会诊 `completed`、尚无同源待审建议。Home 发起的会诊不显示（`suggest_role_action` 只存在于 Role 会话；Owner 直接让 Home 规划即可，本就是 owner 回合）。

校验（落库与批准时各一次）：

- `sourceCommitteeId` 对应会诊存在、`completed`、与建议同一 Thread；建议的 `repoRef` 必须在会诊成员仓库集合内（写扇出仍限单仓）。
- 去重：`dedupeKey = fanout-plan:<committeeId>`，同一会诊同时只有一条待审；被驳回后按现有冷却规则。
- 分片可带 `addressesFindings: string[]`（发现条目引用，形如 `<artifactId>#<index>`），服务端校验引用存在。
- 分片 prompt 中引用的发现原文由服务端用 `wrapPeerAgentMessage(kind="handoff")` 包裹；会诊若由 `route:` 触发，审批卡标注「依据含外部 PR / 事件内容」。
- 批准流程与 §5.2 完全一致（目标 token、依赖闸门、容量、技能 hash、整体拒绝）。

## 6. Stage 4：工作台

遵循 ADR-0002（`dom.js` `h()`、零 HTML sink、零内联样式、中英对称）。

- **扇出指挥卡**（Thread 详情顶部，不把成员平铺进侧边栏）：主题、类型徽章（只读会诊 / 并行施工）、阶段（蓝图 / 施工 / 预合并）、「停止」按钮；成员行显示 `memberId`、状态、仓库、画像、技能徽章，点开看该成员输出；发现板按 severity 折叠展示 diagnosis 行。
- **`launch_plan` 审批卡**：编队表格 + 技能版本 + 依赖 / 容量状态；失效时显示原因并提供「刷新」。来自会诊的建议额外显示来源会诊链接、每个分片对应的发现条目，以及「依据含外部内容」标记（如适用）。
- **会诊完成后**：指挥卡显示「起草施工方案」按钮（条件见 §5.4）；已有同源待审建议时改为「查看施工建议」。
- **Role 编辑器**：`autoFanout` 开关（附说明：开启后 webhook 可自动拉起最多 3 个只读成员）、可选「最多同时运行 Worker 数」（留空 = 不限）；Roles 列表显示今日 Steward / Worker token。

## 7. 验证

| 阶段 | 必跑 | 新增测试 |
| :--- | :--- | :--- |
| Stage 1 | `corepack pnpm -r typecheck`、`typecheck:node-host`、steward 测试 | 旧 `spawn_committee` 形态回归；`members[]` 2–4 人、成员 lens 互不相同；多仓成员不写 `sh_thread_repo`；`route:` 下成员越出触发仓库被拒；同 Thread 第二个会诊被拒；**§3.4 方案 A 四条回归**；JSON 围栏解析成功 / 失败回落；digest ≤ 6 KiB；成员超时标「未返回」；`cancel_fanout` 在 `observer` / `route:` 放行、对无权 Thread 拒绝、premerge 晚到不覆盖 `cancelled` |
| Stage 2 | 上述 + `STEWARD_TEST_RUNTIME=node` | **穷举守卫决策表**：发起方式（route / routine / user / launch_plan accept）× `autoFanout`（2）× 会诊人数（1–5）× `maxConcurrentWorkers`（未设置 / 未超 / 超出）× Role 状态（active / paused / archived），断言放行或拒绝；`roleWorkerTokensToday` 随 Thread 换 Role 迁移，且不影响任何守卫结果 |
| Stage 3 | 上述 | `launch_plan`：批准前加阻塞边、换 `pinnedRepoId`、机器下线、技能被改、`inScope` 重叠、并发超限各自整体拒绝且零命令入队；重复批准不重复派发；ADR-0011 决策表补「只读会诊 done」「plan premerge 通过」「race 选胜」事件；`route:` 回合直接调 `dispatch_plan` 仍被拒；**快捷入口**：`committee_ready` 回合 Role 起草带 `sourceCommitteeId` 的建议成功；未完成会诊、跨 Thread、越出成员仓库集合被拒；同会诊第二条待审被去重；`addressesFindings` 悬空引用被拒；`draftOnly` 回合三类写派发工具被拒；Home 会诊不出按钮；`route:` 来源建议带外部内容标记 |
| Stage 4 | `node --check apps/steward/ui/*.js`、`test/ui-modules.test.ts`、`test/web-workspace.test.ts`、Playwright | Role 触发异构会诊 → 指挥卡显示成员与发现 → 点「起草施工方案」→ 出现 `launch_plan` 建议且没有任何写命令入队；另一会诊中途停止；Role 提 `launch_plan` → 审批卡核对编队 → 批准后 Connector 实际收到 N 条写启动命令（检查命令，不看 toast） |

TLC：不涉及 `event_inbox` / `worker_ack` / `event_gap`，按 [`formal/README.md`](../../../formal/README.md) 不运行。若后续改动 report 投递或重放顺序，重新评估。

## 8. 落地后同步

- `CONTEXT.md`：新增 **Fan-out（扇出）** 词条（"a Role-coordinated committee or parallel plan; members never message each other"）；**Resident Role** 补 `autoFanout` / `maxConcurrentWorkers`；**Needs you** 补 `launch_plan` 建议说明。
- ADR-0013 状态改为 accepted 并注明实施进度。

## 9. 开放问题

无。

## 10. 落地后体验补充（UX-1 至 UX-4）

在不放松任何守卫的前提下，减少“点了被拒、不知道为什么”的情况：

- **UX-1 技能变化开新会话说明原因**：`NewSessionReason` 新增 `skill_changed`。仅因托管技能集合或版本变化而强制新会话时，时间线写“原因：岗位技能已更新 slug old→new，新增 / 移除 …”。显式 `freshReview` 仍为 `fresh_review`。
- **UX-2 批准时沿用卡片上的机器**：`launch_plan` 盖章新增 `resolvedArchitectDeviceId`。卡片预检与批准时，把已盖章的 `resolvedPlanSummary[].deviceId` 和架构师机器作为首选：首选机器仍托管该仓库（及 agent）时直接沿用，不再按空闲度重排；首选机器离线时明确返回 `machine_offline`，满载时由容量检查返回 `capacity_exceeded`，**绝不静默换机**。首次起草盖章时不传首选，行为不变。
- **UX-3 变化清单与“按最新版本重新确认”**：
  - 卡片预检、批准 409 都附带 `changes`（技能 slug 的 sha 变化，以及逐分片的机器 / agent / 仓库 / 画像变化）；`start_worker` 建议在控制面返回 `skillDrift`。
  - 建议接口新增 `action: "restamp"`（Owner 显式动作，需要 CSRF 与 `expectedCreatedAt`）：只重新盖章服务端字段（`resolvedPlanSummary`、`resolvedArchitectDeviceId`、`resolved*Skills`、`planTargetToken`；`start_worker` 的 `skillVersions`），**不改**模型撰写的字段（prompt、范围、拓扑、标题）。优先沿用原机器，原机器离线或满载时在在线机器中重新挑选；解析失败不改动。成功后步进 `createdAt`（旧卡片批准得到 `suggestion_stale`），写审计 `role_suggestion_restamped`，**不派发**，Owner 需核对新卡片后再点批准。
  - 这与 ADR-0010 决策 7（模型刷新不得替换待批卡片的动作）不冲突：restamp 只能由 Owner 发起，且只重盖服务端盖章字段。dep-ready 建议不支持 restamp（返回 `restamp_unsupported`）。
- **UX-4 停止写入施工组前确认**：只读会诊仍一键停止；写入施工组（split / pipeline / race）弹确认，写明将中断的运行中成员数，且已产生的改动保留在各自 worktree（`cancel_fanout` 不触发 `cleanup_worktree`）。停止成功提示附带中断人数。
