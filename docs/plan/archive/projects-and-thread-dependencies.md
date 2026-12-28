# Otto 项目（Projects）与跨事项依赖实施计划

状态：已完成（2026-12-10，Stages 1–4 已全部落地并验收；第 2 版）。决策记录：[ADR-0011](../../adr/0011-projects-and-thread-dependencies.md)（accepted）。
前置：[ADR-0009](../../adr/0009-conversable-thread-subtopics.md)（迁移 `066`–`069`）、
[ADR-0010](../../adr/0010-resident-roles.md)（迁移 `070`–`071`，[实施计划](resident-roles.md)）、
[多智能体协同与质量门禁](multi-agent-orchestration-and-gates.md)（`054`–`057`）。

## 0. 评审结论落地（ADR-0011 第 1 次评审）

| 评审问题 | 本计划处理 |
| :--- | :--- |
| `report_done` 会被只读 Worker 或建边前的旧汇报误解锁 | 只认上游 Thread 上 `mode='write'`、非 `parallel_leg`、非 `sibling` 的 Worker，在建边之后到达「正式完成」点（§5.2.1） |
| `pr_merged` 没有指明是哪个 PR；`ci_pass` 目标的 watch 在 CI 通过后就停了 | 建边时必须填 `satisfyRef`（规范化 PR URL）；只有 `watchGoal='merged'` 的 watch 或验签 webhook 能触发（§5.2.2） |
| 谁能改依赖没写 | 收紧（建项目、挂 Thread、加边）可委托给 Steward 的 `user:` 回合；放宽（删边、手动满足、改 spec、改状态、移出项目）只能 Owner 在控制面操作 |
| `depEpoch` 未定义、解锁信号可能丢 | 去重键用 `dep-ready:<threadId>:<edgeId>`；边上记 `readySignalAt`，提交后投递，丢失由补投扫描兜底（§5.3） |
| `roleIdsJson`、`depStatus` 列会和事实表漂移 | 都不落库，读取时推导 |
| 上游归档后下游永久卡死 | 生成一张 `depstale:` **Needs you** 卡片，由 Owner 手动满足或删边 |
| `race` 组怎样算完成、Owner API 是否镜像、Role 能否加边（原 §9） | 选胜者即满足；Owner API 列为非目标；Role 只能经 `add_thread_dep` 建议加边（§5.2.1、§5.4、§9） |
| 第 2 次对照代码评审（2026-12-09）：没有不派工的建 Thread 工具；merge webhook 被 `!actionable` 提前丢弃，且大小写不一致；`sendToWorker` 一刀切会误拦在途问答，或漏拦 `web_direct`；`leadRoleId` 归档语义；用量表名 | `project_attach_thread(newTitle)` 与 `/app/api/threads` 的 `projectId`（§4.4、§5.4）；`depSignal` / `depOnly` 独立通道 + 小写匹配（§5.2.2）；在途三条判据 + 服务端核验的 `inFlight`（§5.1）；对齐 `ownerRoleId` 规则（§4.3）；`sh_worker_usage`（§7.2） |

## 1. 目标与现状

| 维度 | 现有 | 缺口 | 本方案 |
| :--- | :--- | :--- | :--- |
| 聚合 | Thread 可经 `sh_thread_repo` 关联多仓 | 多个 Thread 无法归到同一个举措下 | `sh_project` + `sh_thread.projectId` |
| 上下文 | `sh_note(layer='project')` 按单仓存记忆 | 跨仓举措没有共享目标与规格 | `otto-project-spec` 缓存段落 + `project_info` 只读工具 |
| 顺序 | `dispatch_plan` 只管单 Thread 内的并行分片 | 跨 Thread 先后关系全靠 Owner 记 | `sh_thread_dep` + `Dispatcher` 写派发闸门 |
| 解锁 | 无 | 上游完成后没人提醒 | 零 Token 归约 → Role 建议或带项目徽章的 **Needs you** |
| 视图 | 侧边栏按状态分组 | 多举措混在一起 | Project 筛选器、依赖状态标签、控制面 Projects 页签 |

## 2. 不变量

1. **会话层级不变**：Project 不拥有 `piSessionId`；仍只有 Home、Role、Thread 三类 `pi` 会话。
2. **写入方矩阵不变**：ADR-0010 决定 4 的四格表是唯一写权规则；依赖只额外拒绝写派发，从不授予写权。
3. **`sh_thread.state` 不变**：`running | waiting_you | idle` 仍由归约器推导；`depStatus` 是读时投影。
4. **`idle` 不等于完成**：边只因确定性触发（`report_done` / `pr_merged` / `manual`）而满足，且只看建边之后的事件；满足后不会再阻塞。
5. **收紧可委托，放宽仅 Owner**：模型永远不能删边、手动满足、改 spec 或改项目状态。
6. **解锁不派写**：解锁只产生建议或卡片；写派发仍需要 `user:` 授权或 Owner 点击。
7. **归属读时推导**：项目徽章、项目花费、关联 Role 都从 Thread 当前的 `projectId` 现算，不复制进卡片或用量行。
8. **零 Token**：建边、环检测、满足、解锁、补投都是确定性代码，不调用模型。

## 3. 阶段

- **Stage 1**：迁移 `072`、协议 schema、ledger 存储与环检测、控制面 API。行为不变：没有闸门，也不解锁。
- **Stage 2**：`Dispatcher` 闸门、三种满足触发、解锁投递与补投、`depstale` 卡片、Steward 工具与守卫、`otto-project-spec` 段落与简报。出口门槛：穷举决策表测试通过，并完成段落成本实测。
- **Stage 3**：工作台 Project 筛选器、横幅、依赖标签、新建 Thread 预填、控制面 Projects 页签、卡片徽章。
- **Stage 4**：Playwright E2E。

## 4. Stage 1：数据与控制面（迁移 `072_projects_and_thread_deps`）

### 4.1 协议（`packages/protocol/src/projects.ts`）

- `PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{6,48}$/`，`PROJECT_SLUG_RE` 与 `ROLE_SLUG_RE` 相同（`/^[a-z0-9][a-z0-9-]{0,23}$/`）
- `ProjectStatus = "active" | "completed" | "archived"`
- `DepSatisfyOn = "report_done" | "pr_merged" | "manual"`，`DepStatus = "blocking" | "satisfied"`
- `ThreadDepStatus = "none" | "blocked" | "ready"`（只出现在读模型里）
- `MAX_DEPS_PER_THREAD = 8`，`PROJECT_SPEC_MAX = 4000`，`PROJECT_GOAL_MAX = 500`
- `normalizePrUrl(url)`：将 GitHub PR / GitLab MR URL 规范为小写的 `github:<owner>/<repo>#pr:<n>` / `gitlab://<host[:port]>/<path>!<iid>`。GitLab 依赖使用 webhook 中 MR URL 的实例身份，不改变路由用的 `externalRef`。已有无主机名的阻塞边不自动解锁；Owner 可手动满足，或删除后用完整 MR URL 重建。

### 4.2 迁移

```sql
CREATE TABLE IF NOT EXISTS sh_project (
  projectId TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  goal TEXT,
  specText TEXT NOT NULL DEFAULT '',            -- <= 4000 字符
  specUpdatedAt INTEGER,                        -- 段落缓存键的一部分
  blueprintArtifactId TEXT,
  repoIdsJson TEXT NOT NULL DEFAULT '[]',       -- 弱引用 sh_repo.repoId
  leadRoleId TEXT,
  defaultProfileId TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_project_slug_active
  ON sh_project (slug) WHERE status != 'archived';

ALTER TABLE sh_thread ADD COLUMN projectId TEXT;
CREATE INDEX IF NOT EXISTS idx_sh_thread_project
  ON sh_thread (projectId, lastActivityAt DESC) WHERE projectId IS NOT NULL;

CREATE TABLE IF NOT EXISTS sh_thread_dep (
  edgeId TEXT PRIMARY KEY,
  threadId TEXT NOT NULL,                       -- 下游
  dependsOnThreadId TEXT NOT NULL,              -- 上游
  satisfyOn TEXT NOT NULL DEFAULT 'report_done',
  satisfyRef TEXT,                              -- pr_merged 时必填：normalizePrUrl 结果
  status TEXT NOT NULL DEFAULT 'blocking',
  createdAt INTEGER NOT NULL,
  createdBy TEXT NOT NULL,                      -- user:<msgId> | user:web:<reqId>
  satisfiedAt INTEGER,
  satisfiedReason TEXT,                         -- report:<workerId>:<seq> | group:<groupId> | pr:<watchId|eventKey> | manual:<reqId>
  readySignalAt INTEGER,                        -- 仅「最后一条满足的边」写入，用于补投
  UNIQUE (threadId, dependsOnThreadId)
);
CREATE INDEX IF NOT EXISTS idx_sh_thread_dep_down ON sh_thread_dep (threadId, status);
CREATE INDEX IF NOT EXISTS idx_sh_thread_dep_up ON sh_thread_dep (dependsOnThreadId, status);
CREATE INDEX IF NOT EXISTS idx_sh_thread_dep_pr ON sh_thread_dep (satisfyRef)
  WHERE satisfyRef IS NOT NULL AND status = 'blocking';
```

迁移按 `070` 的写法：先 `hasTable` 守卫，`ALTER` 包在 `ignoringDuplicateColumn` 里，保证幂等。

### 4.3 Ledger（`apps/steward/src/ledger-projects.ts`）

- `projects.upsert / get / bySlug / list({ status? }) / setStatus / setSpec`。
- `deps.add({ threadId, dependsOnThreadId, satisfyOn, satisfyRef?, createdBy })`，在一个事务内：
  1. 两端 Thread 存在；上游未归档；`threadId != dependsOnThreadId`；
  2. 下游未满足边数加上新边不超过 `MAX_DEPS_PER_THREAD`（已满足的边不计）；
  3. 从 `dependsOnThreadId` 出发沿「下游 → 上游」方向做 DFS，只走 `blocking` 边；能走到 `threadId` 就拒绝，返回 `dependency_cycle_detected` 和环路径。已满足的边不会再阻塞，所以不参与环检测；
  4. 写边，并在下游时间线记一条「新增依赖」。
- `deps.remove(edgeId, reqId)` / `deps.satisfyManual(edgeId, reqId)`：只给控制面调用，不暴露给工具层。
- `deps.statusOf(threadId): { depStatus, blocking: ThreadRef[] }`：读时投影；没有边时为 `none`，有 `blocking` 边时为 `blocked`，否则为 `ready`。
- `projects.associatedRoleIds(projectId)`：`leadRoleId` 与未归档 Thread 的 `ownerRoleId` 去重合并；已归档的 Role 不计入。
- **`leadRoleId` 与 Role 归档**（对齐 ADR-0010 决定 4 的 `ownerRoleId` 规则）：Role 归档时不清空 `sh_project.leadRoleId`。若归档指定了 `successorRoleId`，在 `set_status` 的同一事务内把指向它的 `leadRoleId` 改为接班 Role，并在项目上记一条变更。读取时（`associatedRoleIds`、§5.3 `deliverReadySignal`、简报）若 `leadRole` 已 `archived`，视同未设置。Role 恢复后自动重新生效。

### 4.4 控制面 API

沿用 `/app/api/*` 会话鉴权、同源 + CSRF、`sh_web_request` 幂等，在 `workspace-api.ts` 中与 `/app/api/roles` 并列。

| 接口 | 说明 |
| :--- | :--- |
| `GET /app/api/projects` | 项目列表：各状态 Thread 数、`blocked`/`ready` 数、关联 Role、近 7 天花费（§7.2） |
| `POST /app/api/projects` | `upsert` / `set_status` / `set_spec`（带 `expectedUpdatedAt` 防覆盖） |
| `POST /app/api/projects/:projectId/threads` | `attach` / `detach` |
| `GET /app/api/thread-deps?threadId=` | 某 Thread 的上下游边 |
| `POST /app/api/thread-deps` | `add` / `remove` / `satisfy_manual` |
| `POST /app/api/threads`（现有，`workspace-subtopics-api.ts`） | 扩展可选 `projectId`：校验项目存在且未归档，与 `title` / `goal` / `pinnedRepoId` 一起写入；`reqSig` 加入 `projectId` 以保持幂等签名一致 |
| `PATCH /app/api/threads/:id`（现有） | 扩展可选 `projectId`（`null` 表示移出项目，属于 Owner 的放宽操作） |

`set_status` 校验：从 `archived` 恢复时检查 `idx_sh_project_slug_active`；`leadRoleId` 必须是存在且未归档的 Role。

## 5. Stage 2：运行时

### 5.1 `Dispatcher` 写派发闸门（`dispatch.ts`）

在 `startWorker`、`sendToWorker`、`dispatchPlan` 入口统一调用 `assertNotBlocked(threadId, intent)`：

| 调用 | 被阻塞时 |
| :--- | :--- |
| `startWorker`，按 profile 解析后的最终 `mode === "write"` | 拒绝 `blocked_by_dependencies` |
| `startWorker`，`mode === "readonly"` | 放行 |
| `sendToWorker`，目标为只读 Worker | 放行 |
| `sendToWorker`，目标为写 Worker，且属于「在途收尾」（见下） | 放行 |
| `sendToWorker`，目标为写 Worker，其他情况（「冷起新一棒」） | 拒绝，不区分来自 Steward 工具、`web_direct` 还是卡片 |
| `dispatchPlan`（`split` / `pipeline` / `race`） | 拒绝 |
| `spawn_committee` | 放行（只读） |
| 闸门生效前已在跑的 Worker 的内部推进：report-salvage、并行组 barrier / premerge | 放行，视为在途工作 |

**`sendToWorker` 的在途判据。** 现有 16 处调用里，有的是在途收尾，有的是冷起新一棒。只看 `worker.state` 不够：写 Worker 汇报提问（`status != done`）后，其回合结束、`state` 已经是 `idle`。Owner 回答（`steward.ts` `answerWorkerQuestion`）和 `answer_worker` 代答都会按 `delivery = "prompt"` 送达，按状态一刀切会把它们误拦。因此在途收尾满足以下任一条即可：

1. `worker.state !== 'idle'`（`running` / `recovering` / `starting` / `lost`，即 `delivery` 为 `steer` / `follow_up` / `queued`）；
2. `worker.gateStatus IN ('checking_local', 'pending_review', 'repairing')`，覆盖门禁复审（`gate-verify:*`）、自动修复轮和 Owner 门禁卡片返修（`user:gate_card:*`）；
3. 调用方带了服务端可核验的 `inFlight` 标记，`Dispatcher` 会对照账本重新核验：
   - `{ kind: "answer", qid }`：`sh_question` 中该 `qid` 为 `open`，`kind = 'report'` 且 `workerId` 一致。只有 `answerWorkerQuestion` 与 `answer_worker` 传这个标记；
   - `{ kind: "advisor", consultId }`：`sh_proposal` 中 `id === consultId && kind === 'advisor_consult' && workerId === targetWorkerId`，`spawnedWorkerId` 已有 `done` 汇报且 `!commandExists('advisor-reply:' + consultId)`（二诊无独立表，以此防旧 `consultId` 复用）。只有 `dispatch.ts` 的 `relayCompletedAdvisor` 传这个标记；
   - `{ kind: "premerge", groupId }`：`sh_parallel_group` 中该 `groupId` 处于 `running | premerging` 且 `legWorkerIds` 包含目标 `workerId`（`parallel-groups.ts` 预合并冲突自动返修时，目标写分片已结算为 `idle` 且 `gateStatus` 为 `none | passed`，由此放行）。只有 `parallel-groups.ts` 的集成返修传这个标记。

`inFlight` 只能由上述内部调用点构造：Steward 的 `send_to_worker` 工具 schema 和 `history-subscriptions.ts` 的 `web_direct` 路径都不暴露这个字段。因此在 Session 视图直连发消息，或让模型 `send_to_worker` 唤醒一个已 `idle`、无未决提问的写 Worker，都会被拒，无法绕过依赖。

- 建议批准（`role-sug:*`）、proposal 批准、卡片「启动」都经过上面三个入口，不另开旁路；新增回归测试逐一覆盖。
- 错误体：`{ error: "blocked_by_dependencies", blocking: [{ threadId, title, satisfyOn, satisfyRef? }] }`；工具层把它渲染成中文提示，建议改为只读调研，或请 Owner 处理依赖。
- 建边时若下游已有非终态的写 Worker：允许建边，并在时间线记「依赖建立时已有写 Worker 在运行（workerId…）」。

### 5.2 满足触发

所有触发都在产生事件的**同一 SQLite 事务**内把匹配的 `blocking` 边改成 `satisfied`（条件：`createdAt < 事件时间`），然后调用 §5.3 的 `onEdgesSatisfied`。

#### 5.2.1 `report_done`

- **单 Worker**：挂在归约器排队 `done_report` 通知的两个位置，即 `ledger-events.ts`（无门禁或门禁直接通过）和 `ledger.ts` 中门禁裁决通过后补发 `done_report` 的位置。到这两处时 `gateStatus` 只会是 `none` 或 `passed`；`pending_review` / `repairing` 都还没走到。额外条件：`worker.mode === 'write'`、`legRole` 为空、不是 `sibling`。
- **并行组**：`parallel-groups.ts` 中 `split` / `pipeline` 组的 `premerge_verify` 通过、组进入成功终态时，按组所在 Thread 满足；`satisfiedReason = group:<groupId>`。
- **`race` 组**：Owner 点击 `racepick:<groupId>:<workerId>` 后，在 `parallelGroups.setWinner` 的同一事务内满足，条件是胜者 Worker 为 `mode='write'`、最后一份汇报为 `done`、`gateStatus IN ('none', 'passed')`；`satisfiedReason = group:<groupId>:winner:<workerId>`。不再追加 `premerge_verify`：赛马候选是同一基线上的独立完整方案，只采纳一个，没有合并；而选胜者本身就是 Owner 的确认。

#### 5.2.2 `pr_merged`

- **PR watch**：`pr-watch.ts` 观测到 `evidence.state === "merged"` 时，在写 `observedState` 的同一事务内，用 `normalizePrUrl(watch.url)` 匹配 `idx_sh_thread_dep_pr`。不要求该 watch 属于上游 Thread，只按 PR 匹配。
- **入站 webhook**：现状下 merge 事件根本到不了匹配逻辑。`inbound-sources.ts` 只把 GitHub `pull_request` 的 `opened / synchronize / reopened / ready_for_review` 和 GitLab MR 的 `open / update / reopen` 标为 `actionable`；`steward-owner-api.ts` 在 `pausedUntil` 暂存**之前**就对 `!actionable` 返回 `ignored`。改法如下：
  1. `NormalizedWebhookEvent` 新增 `depSignal: { kind: "pr_merged", ref } | null`，与 `actionable` 相互独立。GitHub 在 `action === "closed" && pull_request.merged === true` 时设置；GitLab 在 `object_attributes.action === "merge"` 或 `state === "merged"` 时设置。同时把 `merged: true` 写入 `payloadSummary`。`actionable` 不变，所以 merge 事件**不会**进入路由分诊或唤醒 Home。
  2. `steward-owner-api.ts`：验签之后、`!actionable` 早退之前处理 `depSignal`。暂停期间以 `{ ...payloadSummary, depOnly: true }` 记入 `sh_skipped_event`；未暂停时直接执行边满足。之后若 `!actionable` 照旧返回 `ignored`（响应附 `satisfiedEdges` 数）。
  3. `roles-routing.ts` 的 `replayPendingSkippedEvents`：遇到 `payloadSummary.depOnly === true` 的行，只执行边满足，然后 `continue`，不调用 `routeInboundWebhookEvent`，也不排 Home wake。现有逻辑会把未命中路由、非 `routeOnly` 的事件补放给 Home，不能让 merge 事件走那条路。满足判定里的「事件时间」用暂存行的原始接收时间，而不是重放时间。
  4. **大小写**：GitHub / GitLab 的仓库路径不区分大小写，但 `inbound-sources.ts` 拼出的 `externalRef` 保留原始大小写，而 `normalizeRemoteSlug` 是全小写。`normalizePrUrl` 产出全小写的 `satisfyRef`；匹配时对 webhook 的 `externalRef` 先做 `toLowerCase()` 再查 `idx_sh_thread_dep_pr`。**不改** `inbound-sources.ts` 写入的 `externalRef` 本身：`sh_thread.externalRef` 上有活跃唯一索引，改格式会让已有的 PR 聚合 Thread 对不上。
- 添加 `pr_merged` 边时，如果没有 `watchGoal='merged'` 的有效 watch，也没有对应仓库启用的 inbound source，API 和工具返回 `warning: "no_merge_observer"`，但不拒绝。

### 5.3 解锁投递（`steward-projects-runtime.ts`）

1. `onEdgesSatisfied(edgeIds)`（事务内）：对每个受影响的下游 `B`，如果 `B` 未归档且已无 `blocking` 边，就在 `B` 的时间线记「依赖已全部满足」，并把本次最后满足的边标记为待投递（`readySignalAt IS NULL`）。
2. 提交后 `deliverReadySignal(B, edgeId)`：
   - 目标 Role = `B.ownerRoleId ?? project.leadRoleId`；Role 为 `active` 且作用域覆盖 `B` 时（复用 `ledger-roles.ts` 已有的「`pinnedRepoId` ∪ `sh_thread_repo`」计算；无仓库的 Thread 只被 `all_repos` 覆盖），`roleSuggestions.upsert({ dedupeKey: 'dep-ready:<B>:<edgeId>', severity: 'info', provenance: 'event:dep-ready', proposedAction: { kind: 'start_worker', threadId: B, mode: 'write', ... } })`。prompt 由确定性模板拼出：上游 Thread 标题、最后一份 done 汇报摘要、`git` 字段，以及 `B.goal`；
   - 否则 `enqueueOutbound({ id: 'depready:<B>:<edgeId>', kind: 'card', threadId: B, surfaceScope: 'both' })`，按钮为「打开事项」和「确认启动」（启动走 §5.1 闸门，并重新校验 `depStatus`）；
   - 成功后写 `readySignalAt`。
3. **补投扫描**：Steward 启动时，以及现有周期 alarm 中，扫描 `readySignalAt IS NULL AND status='satisfied'` 且下游仍为 `ready` 的「最后一条边」重投。卡片 id 和建议 `dedupeKey` 都是确定性的，重投天然幂等。
4. **卡片自动关闭**：`depready:` 卡片在 `B` 出现新的 `blocking` 边、启动了写 Worker 或被归档时视为已处理；`workspace.ts` 的「是否仍待决」判定加上这一分支。
5. **`depstale:`**：`archiveThread` 事务内查 `idx_sh_thread_dep_up`；若被归档的 Thread 仍是某些边的上游且边仍 `blocking`，提交后为每个下游投一张 `depstale:<B>:<edgeId>` 卡片，按钮为「手动满足」和「删除依赖」，都走控制面 API。
6. `ledger.ts` 的 `decisionCards` 前缀白名单与 `workspace.ts` 的卡片分类加入 `depready:` / `depstale:`。

### 5.4 Steward 工具与守卫（`llm/extension.ts`、`llm/role-guard.ts`、`scope-guard.ts`）

| 工具 | 作用 | 允许的 provenance | 会话限制 |
| :--- | :--- | :--- | :--- |
| `project_info(projectId? \| slug?)` | 返回目标、仓库、spec、Thread 与依赖图摘要 | 任意（只读） | 无 |
| `project_create(name, slug, goal?, specText?, repoIds?, leadRoleId?)` | 新建项目，可带初始 spec | `user:` | Home，或 `triage_readonly` 的 Role 会话 |
| `project_attach_thread(projectId, threadId? \| { newTitle, goal?, pinnedRepoId? })` | 把已有 Thread 挂进项目；不传 `threadId` 而传 `newTitle` 时，新建一个 `kind = 'topic'` 的待命 Thread 并挂入（不派任何 Worker） | `user:` | 挂已有 Thread：必须是其当前写入方；新建：Home 或 `triage_readonly` 的 Role 会话（Role 新建时写入 `ownerRoleId = boundRole`，与 ADR-0010 一致） |
| `thread_dep_add(dependsOnThreadId, threadId?, satisfyOn?, prUrl?)` | 加边 | `user:` | 必须是下游 Thread 当前的写入方 |

- `route:` / `routine:` / 未路由 `webhook:` / `event` 回合：除 `project_info` 外全部拒绝。`observer` 预设只暴露 `project_info`。
- 不存在任何删边、手动满足、改 spec、改状态或移出项目的工具；`project_create` 只在新建时写 `specText`。
- **待命下游 Thread 的入口**：现有工具注册表（`extension.ts` `defineExtension.tools`）里没有独立的建 Thread 工具，模型只能借 `start_worker` / `spawn_committee` / `dispatch_plan` 的 `newTitle` 顺带创建。被阻塞的下游 Thread 恰好不能派写 Worker，所以由 `project_attach_thread` 的 `newTitle` 分支承担「先建后挂再加边」：典型流程是 `project_create` → 对阶段 A `start_worker(newTitle)` → `project_attach_thread(newTitle="阶段 B")` → `thread_dep_add(dependsOn=A, threadId=B)`。不单独新增通用的 `create_thread` 工具，以免模型在项目之外随意建空 Thread；创建复用 `workspace-subtopics-api.ts` 背后的同一个 ledger 方法，保证 `kind`、`pinnedRepoId` 校验和 `sh_thread_repo` 写入一致。
- **Role 经建议加边**：`ProposedRoleActionSchema` 白名单新增 `{ kind: "add_thread_dep", threadId, dependsOnThreadId, satisfyOn, prUrl? }`。Role 在任何 provenance 下（含 `route:`）都只能用 `suggest_role_action` 提出加边，不能直接调用 `thread_dep_add`：加边会挡住 Owner 的写工作，不能让 webhook 内容直接触发。服务端用 `formatRoleSuggestionSummary` 渲染「谁依赖谁、满足条件、PR」。Owner 批准后以 `user:web:<reqId>` 调用 `deps.add`，重新做环检测、数量上限和上游未归档校验；校验失败时建议标记为失败，并在卡片上回显原因。
- 工具描述写明两层调度规则（ADR-0011 决定 3）：同一交付物用 `dispatch_plan`，跨 PR 或跨发布步骤用依赖。

### 5.5 段落与简报

- `otto-project-spec`（与 `otto-role-charter` 同一机制，`PromptSection.render(input)` 按 `conversationId` 解析）：只对绑定 Thread 且该 Thread 所属项目为 `active | completed` 的 Thread 会话渲染；其他情况返回 `undefined`。缓存键为 `(projectId, specUpdatedAt, updatedAt)`。
- `buildSituationBrief` / `buildRoleSituationBrief`：Thread 行加 `[#slug]` 和 `[blocked]` 标记；有活跃项目时加一行项目摘要（最多 3 个项目，超出写「另有 N 个」），整体仍受 `SITUATION_BUDGET` / `ROLE_BRIEF_BUDGET` 约束，超额先截断项目行。
- `buildFocusedThreadBrief`：Thread 有 `projectId` 或有边时，把「其他 Thread 计数」替换为上游、下游与同项目兄弟 Thread（各最多 4 条），确认过的仓库笔记范围扩到项目 `repoIds`；仍受 `FOCUSED_BRIEF_BUDGET` 约束。

## 6. Stage 3：工作台

遵循 ADR-0002：只用 `dom.js` 的 `h()`，不写内联样式，中英词条保持对称。

- 侧边栏顶部：Project 筛选器（`All` + 活跃项目），与 `?project=<slug>` 双向同步；选中后只过滤 Thread 列表和 **Needs you**，不切换渠道。
- 选中项目时：顶部横幅显示目标、进度（Thread 按状态计数、`blocked`/`ready` 数）和 spec 折叠区（只读；编辑入口跳到控制面）。
- Thread 行：`blocked`（`--amber`）/ `ready`（`--green`）标签，悬停列出上游。
- Thread 详情：「依赖」区列出上下游与满足条件；Owner 可在此加边（走控制面 API）。
- 新建 Thread 对话框：当前选中了项目时，经 `POST /app/api/threads` 的 `projectId` 字段预填，仓库列表优先显示项目的 `repoIds`。
- **Needs you** 卡片与快照条目：Thread 带 `projectId` 时显示 mono `#slug` 徽章（读时 join）。
- 控制面：`CONTROL_PLANE_TABS` 在 `'roles'` 后加 `'projects'`。页签内容：项目列表、spec 编辑（带 `expectedUpdatedAt`）、状态切换、依赖图表格（删边、手动满足需二次确认）、近 7 天花费、`dailyTokenCap` 跳过提示。

## 7. 验证

### 7.1 验证矩阵

| 阶段 | 必跑 | 新增测试 |
| :--- | :--- | :--- |
| Stage 1 | `corepack pnpm -r typecheck`、`typecheck:node-host`、`test/schema.test.ts` | 迁移 `072` 幂等；活跃 slug 唯一与归档后复用；边的唯一约束、自环、多跳环、`MAX_DEPS_PER_THREAD`、上游已归档拒绝；已满足边不参与环检测；API 鉴权 / CSRF / 幂等 / `expectedUpdatedAt`；`normalizePrUrl` 单测 |
| Stage 2 | 上述 + `STEWARD_TEST_RUNTIME=node`；`node scripts/verification/verify-otto.mjs run conversation` | **穷举决策表**（§7.3）；闸门覆盖 `startWorker` / `sendToWorker` / `dispatchPlan` / 建议批准 / proposal 批准 / 卡片启动；`sendToWorker` 在途判据逐条覆盖：建边前在跑的写 Worker 提问后已 `idle`，Owner 回答与 `answer_worker` 代答放行；问题已关闭后再用同一 `qid` 被拒；顾问回填放行；门禁三态放行；`web_direct` 和 `send_to_worker` 工具唤醒 `idle` 写 Worker 被拒；工具 schema 中不暴露 `inFlight`；`project_attach_thread(newTitle)` 只建 `topic` Thread、不派工；`POST /app/api/threads` 带 `projectId` 幂等；`leadRole` 归档后回落 `depready` 卡片，指定接班时迁移；只读与 committee 放行；在途修复轮放行；`race` 选胜者满足（胜者门禁未过时不满足、未选时不满足）；`add_thread_dep` 建议批准后加边、批准时成环或超上限则失败回显、`route:` 回合直接调用 `thread_dep_add` 被拒；`pr_merged` 经 watch 与 webhook 两路触发且暂停重放可触发；webhook merge 事件不唤醒 Home（含重放），仓库名大小写不同仍能匹配，已有 `externalRef` 聚合不受影响；补投扫描幂等；`depstale` 卡片；工具 provenance 与会话限制；`otto-project-spec` 只在项目内 Thread 会话渲染、归档后卸载；简报预算不超 |
| Stage 2 出口 | 段落成本实测 | 仿照 `roles-benchmark.test.ts`，比较同一 Thread 会话挂与不挂项目时的输入字符和近似 token，记入 §7.4 |
| Stage 3 | `node --check apps/steward/ui/*.js`、`test/ui-modules.test.ts`、`test/web-workspace.test.ts` | 零 HTML sink；i18n 对称；`?project=` 同步；依赖标签；卡片徽章随 Thread 换项目而变 |
| Stage 4 | 上述 + Playwright 冒烟 | 建项目 → 两个 Thread 加边 → 上游 done → 下游出现 ready 卡片 → 确认启动 |

TLC：不涉及 `event_inbox` / `worker_ack` / `event_gap`，按 [`formal/README.md`](../../../formal/README.md) 不运行。如果 `pr_merged` 的 webhook 路径改动了入站事件的持久化或重放顺序，需要重新评估。

### 7.2 项目花费口径

`sh_usage_event`（Steward 用量）按 `COALESCE(sh_usage_event.threadId, sh_run.routedThreadId)`（后者经 `operationId` 关联 `sh_run`）、`sh_worker_usage`（本地编码代理用量，自带 `threadId` 列）按 `threadId` 归到 Thread，再 join `sh_thread.projectId`。不新增计数器；Thread 换项目后历史花费一并迁移（ADR-0011 Consequences 已接受）。

### 7.3 穷举决策表维度

`satisfyOn`（3）× 事件（write done / readonly done / parallel leg done / 门禁待审 / 门禁通过 / 组 premerge 通过 / race 选胜者且胜者门禁通过 / race 选胜者但胜者门禁未过 / watch merged / webhook merged / 无关 PR merged / 手动）× 事件早于或晚于建边（2）× 上游是否归档（2）× 下游是否归档（2）× 目标 Role（无 / active 覆盖 / active 不覆盖 / paused / archived）× 下游是否有在跑写 Worker（2）。另设一张闸门子表：写 Worker 的 `state`（`running` / `starting` / `lost` / `idle`）× `gateStatus`（`none` / `checking_local` / `pending_review` / `repairing` / `passed`）× `inFlight`（无 / 有效 answer / 已关闭 answer / 有效 advisor）× 来源（工具 / `web_direct` / 内部）。

断言：边状态、`depStatus`、投递目标（建议 / `depready` / 无）、闸门结果。每个组合都生成用例，不抽样。

### 7.4 Stage 2 出口成本实测记录（2026-12-09）

通过 [`apps/steward/test/projects-benchmark.test.ts`](../../../apps/steward/test/projects-benchmark.test.ts) 在同一多仓真实工作区账本（3 仓库 `core-api`/`web-app`/`infra-ops`、1 个关联 `blueprint` 产物与 3 条跨仓规范的活跃项目 `#auth-cutover`、项目内上下游依赖边与兄弟 Thread、8 条无关日常 Thread、5 条 `resident` 记忆及跨仓已确认/未确认仓库记忆）上，对比执行同一契约与依赖核对指令时发给模型的实际 system sections + 工具 JSON Schema + 对话上下文总字符数与近似输入 token（按 `ceil(chars / 3.2)` 估算）：

| 会话场景 | 态势简报 (`otto-situation`) | 项目规范 (`otto-project-spec`) | 暴露工具数 | 工具 Schema 字符 | 总输入字符 | 估算输入 Token | 相对独立 Thread 基线变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 独立子话题会话（未挂项目 `thread:unattached`） | 457 chars | 0 chars | 36 | 24,747 | 31,495 | ~9,843 | 基线 |
| 项目内子话题首轮（`thread:project_turn1`，`active`） | 928 chars | 630 chars | 36 | 24,747 | 32,594 | ~10,186 | **+3.5%**（+1,099 chars / +343 tokens） |
| 项目内子话题次轮（`thread:project_turn2_cached`） | 928 chars | 630 chars（缓存命中，0 delta） | 36 | 24,747 | 33,089 | ~10,341 | 段落字节恒等（`cacheHits=1`），不重发 spec 增量 |
| 项目归档后第 3 轮（`thread:project_archived`） | 664 chars | 0 chars（自动卸载） | 36 | 24,747 | 32,684 | ~10,214 | `otto-project-spec` 归零卸载，仅保留依赖边摘要 |
| 同账本 Home 主会话（`session "1"`） | 1,044 chars（≤1,200） | 0 chars | 39 | 26,907 | 33,984 | ~10,620 | Home 零 `otto-project-spec` 注入 |
| 同账本主理 Role 会话（`role_release_lead`） | 328 chars（≤1,800） | 0 chars | 39 | 27,542 | 34,328 | ~10,728 | Role 零 `otto-project-spec` 注入 |

结论：
1. `otto-project-spec` 严格限定在 `active | completed` 项目的子话题会话内渲染（含项目目标、关联仓库、蓝图摘要与共享 spec 共 630 chars，总输入仅增加 **+3.5%**），在连续轮次命中 `(projectId, specUpdatedAt, updatedAt)` 缓存保持字节级恒等，归档后立即卸载归零，Home 与常驻 Role 会话零泄漏、零提示词缓存污染；
2. 三类动态简报全部严格落在既有预算上限内（Home `1,044 <= 1,200`、Role `328 <= 1,800`、聚焦子话题 `928 <= 2,400`），且跨项目仓库仅扩展已确认（`confirmed === true`）仓库记忆、不注入其他仓库未确认推断；
3. 配合 [`apps/steward/test/projects-decision-grid.test.ts`](../../../apps/steward/test/projects-decision-grid.test.ts) 全组合穷举决策表（2,880 组满足与投递主表 + 240 组 `sendToWorker` 写闸门子表，零抽样双运行时全绿），达到 Stage 2 出口门槛，可进入 Stage 3。

## 8. 落地后同步

- `CONTEXT.md`（Stage 2 合入后，避免词汇表先于实现）：
  - 新增 **Project (项目)**：「A sessionless container that groups Threads of one initiative across repositories (`sh_project`, ADR-0011), carrying a goal, a shared spec rendered into its Threads' sessions, associated repositories and an optional lead Resident Role. It never has its own conversation. _Avoid_: workspace, repository, the `project` note layer.」
  - **Thread**：补「may belong to one Project (`projectId`) and depend on other Threads (`sh_thread_dep`); while any dependency is blocking, new write work on it is refused」。
  - **Note**：注明 `project` 层是「repository notes」，与 **Project** 无关。
  - **Needs you**：列表补 `depready` / `depstale`，并说明项目徽章。
  - **Workspace**：控制面改为 9 个页签（加 Projects），并写上 Project 筛选器。
- ADR-0011 已于 2026-12-09 改为 `accepted`；Stage 2 合入后在其状态行注明实施进度。

## 9. 开放问题

无。2026-12-09 已收敛：

- `race` 组：Owner 选定胜者即满足，不追加 `premerge_verify`（§5.2.1）。
- Role 加边：只能通过 `add_thread_dep` 建议，经 Owner 批准后执行（§5.4）。

### 9.1 非目标

- **Owner API（`SERVER_KEY`）不提供 projects / thread-deps 类型化操作。** 收紧类操作已经可以经 `/api/messages` 由 Steward 在 `user:` 回合完成，符合 ADR-0001 的同一渠道；ADR-0010 的 Roles 也只在控制面管理，没有进 Owner API。出现具体的脚本放宽需求（例如部署流水线完成后标记依赖已满足）时，再单独评估一个只支持 `satisfy_manual` 的接口。
