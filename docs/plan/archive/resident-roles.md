# Otto 常驻 AI 员工 / 角色（Resident Roles）实施计划

状态：已实施（2026-12-07，Stage 1–4 全部落地并验收；第 2 次评审后第 3 版）。决策记录：[ADR-0010](../../adr/0010-resident-roles.md)（accepted）。
前置：[ADR-0009](../../adr/0009-conversable-thread-subtopics.md)（迁移 `066`–`069`）、
[多智能体协同与质量门禁](multi-agent-orchestration-and-gates.md)（`054`–`057`）、
[记忆与主动控制面](memory-and-proactive-control-plane.md)。

## 0. 第 2 版 → 第 3 版变更（第 2 次对照代码评审）

| 评审问题 | 第 3 版处理 |
| :--- | :--- |
| `extension.ts` 对 `webhook:` 有独立前置拦截、`runBindingOf` 只读 `relay:` 上的 `relaySource`、`sh_wake` 缺 `relaySource`、`basis` 缺 `"route"`、`dispatch_plan` 无只读模式 | `070` 给 `sh_wake` 加 `relaySource` 并由 `drainWakes` 透传到 `sh_run`；`runBindingOf` 识别 `webhook:` 上的 `route:` `relaySource`；精准放行 `route:` 下的 `start_worker(readonly)` / `spawn_committee` / `suggest_role_action` / 未确认 `role`/`project` 笔记（移除 `dispatch_plan`） |
| 删掉消息表 `roleId` 与 `surfaceScope='role'` 后，`/btw` 无 `sh_run`、`sh_outbound` 不关联 `sh_run`，Role 主对话既查不出也漏进 Home | 用量表仍通过 join 推导；`sh_inbound` / `sh_outbound` 恢复可空 `roleId` 与 `surfaceScope='role'`（Home focused 只看 `'both'`） |
| `idx_sh_thread_external_ref` 与“同 ref 已归档则建新 Thread”冲突，旧 Thread 手动恢复归档触发 `SQLITE_CONSTRAINT_UNIQUE` | 建新活跃 Thread 或恢复归档冲突时，清空旧已归档 Thread 的 `externalRef` 并在新时间线留链 |
| Role 名下无会话 Thread 的内部 wake / 用户回复会投给 `"1"` 卡死；`paused` 是否允许 Worker 回报进 Role 会话前后矛盾 | `wakes.queue` 与用户路由在 Thread 无会话时补 `targetRoleId`；明确 `paused` 只拒自动唤醒（`route`/`routine`），允许人工直聊与在途 Worker 回报 |
| `repoPattern`（`owner/repo`）与 `sh_repo.repoId` 缺少确定性映射 | `sh_inbound_route` 增加可选 `repoId`；补 `normalizeRemoteSlug` 确定性解析 |
| 归档 Role 时已排队的自动 `sh_wake` 会回落 `"1"` 误唤醒 Home；`successorRoleId` 未校验仓库作用域 | 归档时跳过挂起的 `route`/`routine` wake；指定接班时默认校验仓库作用域（不匹配拒绝或需显式 `expandScope`） |
| `sh_note` 列名约定（`scope_repoId` vs `scopeRoleId`）、`sh_note_pressure` 与 `loadedNotes` 跨 Role 隔离缺失 | SQL 列统一叫 `scope_roleId`；`sh_note_pressure` 按 `layer='role'` + `scopeRoleId` 存键；`loadedNotes`/`similarTo` 按 Role 严格隔离 |
| 归档后 `slug` 永久占坑、`delegate_to_role` 缺 `threadId?`、`observer` 预设缺硬边界 | `slug` 改部分唯一索引 `WHERE status != 'archived'`；`delegate_to_role` 加 `threadId?`；补齐预设边界表 |

<details>
<summary>第 1 版 → 第 2 版变更存档</summary>

- 新增 `route:<routeId>` 只读常备授权与 `accept` 服务端重校验；确立单写入方矩阵与 `relay_to_thread` 放开；Role 记忆改为 `sh_note` `layer='role'`；`sh_wake.targetRoleId` 参与合并键；`sh_role_suggestion` 全状态唯一键与 30 天冷静期；charter 后置不覆盖身份；补充 `/app/roles/:roleId` 白名单与 Stage 2 成本实测门槛；明确 Role 归档后保留 `ownerRoleId` 历史归属并支持可选接班。

</details>

## 1. 目标与现状

| 维度 | 现有 | 缺口 | 本方案 |
| :--- | :--- | :--- | :--- |
| 岗位 | `sh_agent_profile` 只管 Worker 用哪个 CLI / 模型 | 没有职责、作用域、独立对话 | `sh_resident_role` + 每个 Role 一个懒建 `pi` 会话 |
| 事件分诊 | 验签 webhook 一律唤醒 Home | 无法按岗位分流，同一 PR 反复推送没有聚合 | `sh_inbound_route` + `externalRef` 聚合成单一 Thread |
| 事件授权 | 事件回合与 `webhook:` 守卫禁止派发 | 无人值守时连只读盲审都起不来 | `route:<routeId>` 只读授权 |
| 巡检结果 | 只能发消息或沉默 | 刷屏或丢失 | `sh_role_suggestion` 岗位内建议队列 |
| 记忆 | `resident` / `project` / `archive` | 没有岗位私有工作记忆 | `layer='role'` + `scope_roleId` |

## 2. 不变量

1. **职责分层**：`sh_agent_profile` 管执行，`sh_resident_role` 管职责；派发始终走现有 `Dispatcher`。
2. **复用 ADR-0009 运行时**：Role 会话通过 `piHarness.sessions.create()` 创建，复用按会话划分的 guard、stream、`stopTurn`、模型同步和驱逐续跑。
3. **身份与策略不可自改**：始终以 Otto 身份说话；模型工具不能修改 charter、preset、scope 或上限。
4. **单写入方**：任一 Thread 在任一时刻只有一个可写会话（§5.2），且内部 wake / 回复不会错误回落到非写入方。
5. **授权来源闭合**：`user:` 允许写；`routine:` 维持现状；`route:` 只允许只读（不含 `dispatch_plan` 与写派发）；未命中路由的 `webhook:` 保持全盘封锁；`route:` 永远不会升级为 `user:`。全部计入 `MAX_AUTO_HOPS = 8`。
6. **一个渠道、一个 Needs you，消息流不串台**：建议是岗位内队列；授权和紧急事项进入统一的 **Needs you**；Role 主对话带 `surfaceScope = 'role'`，不泄漏进 Home focused。
7. **懒建与零 Token 优先**：从未触发的 Role 不建会话；巡检优先挂 `otto probe` 预检。

## 3. 阶段

- **Stage 1**：迁移 `070`、协议 schema、ledger 存储、控制面 API（`/app/api/roles`、`/app/api/roles/:roleId/suggestions`、`/app/api/inbound-routes`）。行为不变：Role 尚无运行时。
- **Stage 2**：Role 会话、charter / notes 段落与角色简报、写入方矩阵与预设边界、`route:` 授权贯通、入站分诊与 `externalRef` 唯一性维护、wake 合并与路由、三个新工具、`notes.ts` Role 层隔离。出口门槛是完成成本实测。
- **Stage 3**：侧边栏 Roles、`/app/roles/:roleId`、建议卡片、Home `@slug`、控制面 Roles 页签（两套模板起步）和 Dry-run。
- **Stage 4**：单 Role 日预算、出站 webhook 按 Role 分群、Playwright E2E。之后再单独评估 `delegated_ops` 与按 Role 选模型。

## 4. Stage 1：数据与控制面（迁移 `070_resident_roles`）

### 4.1 协议（`packages/protocol/src/roles.ts`）

- `ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/`，`ROLE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/`
- `RoleStatus = "active" | "paused" | "archived"`
- `RoleScopeMode = "all_repos" | "selected_repos"`
- `RoleToolPreset = "observer" | "triage_readonly"`（`delegated_ops` 预留但校验拒绝；预设硬能力见 §5.1）
- `SuggestionSeverity = "info" | "warn" | "urgent"`，`SuggestionStatus = "pending" | "accepted" | "dismissed" | "snoozed"`
- `InboundThreadStrategy = "by_external_ref" | "role_home"`
- `normalizeRemoteSlug(remote)`：确定性纯函数，从 SSH/HTTPS `remote` URL 提取标准 `<owner>/<repo>`（去 `.git`、协议与主机名、统一小写），供路由与 `pinnedRepoId` 匹配。
- `ProposedRoleActionSchema`（严格白名单）：
  - `{ kind: "start_worker", threadId?, newTitle?, repoRef, prompt, profileId?, mode: "readonly" | "write" }`
  - `{ kind: "create_pr_watch", threadId, url, evidenceMode? }`
  - `{ kind: "confirm_note", noteId }`
  - `{ kind: "create_thread", title, goal?, repoId? }`

### 4.2 迁移

```sql
CREATE TABLE IF NOT EXISTS sh_resident_role (
  roleId TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  soulText TEXT NOT NULL,                       -- <= 4000 字符
  piSessionId TEXT,
  scopeMode TEXT NOT NULL DEFAULT 'all_repos',
  scopedRepoIdsJson TEXT NOT NULL DEFAULT '[]',
  allowedToolPreset TEXT NOT NULL DEFAULT 'triage_readonly',
  workerProfileId TEXT,
  dailyTokenCap INTEGER,                        -- Stage 4 生效
  lastActiveAt INTEGER,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_role_slug_active
  ON sh_resident_role (slug) WHERE status != 'archived';
CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_role_pi_session
  ON sh_resident_role (piSessionId) WHERE piSessionId IS NOT NULL;

CREATE TABLE IF NOT EXISTS sh_role_suggestion (
  suggestionId TEXT PRIMARY KEY,
  roleId TEXT NOT NULL,
  dedupeKey TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  repoId TEXT,
  threadId TEXT,
  proposedActionJson TEXT,
  provenance TEXT NOT NULL,                     -- route:<id> | routine:<id> | user:<msgId> | event:<op>
  status TEXT NOT NULL DEFAULT 'pending',
  snoozedUntil INTEGER,
  quietUntil INTEGER,                           -- 忽略后的冷静期截止时间
  resolvedThreadId TEXT,
  createdAt INTEGER NOT NULL,
  decidedAt INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_role_suggestion_key ON sh_role_suggestion (roleId, dedupeKey);
CREATE INDEX IF NOT EXISTS idx_sh_role_suggestion_list ON sh_role_suggestion (roleId, status, createdAt DESC);

CREATE TABLE IF NOT EXISTS sh_inbound_route (
  routeId TEXT PRIMARY KEY,
  source TEXT NOT NULL,                         -- 'github' | 'gitlab'
  repoId TEXT,                                  -- 可选显式绑定 sh_repo.repoId；为空时按 repoPattern 匹配 remote slug
  repoPattern TEXT NOT NULL DEFAULT '*',
  eventTypesJson TEXT NOT NULL DEFAULT '["*"]',
  targetRoleId TEXT NOT NULL,
  threadStrategy TEXT NOT NULL DEFAULT 'by_external_ref',
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sh_inbound_route_match ON sh_inbound_route (source, enabled, priority, routeId);

ALTER TABLE sh_thread ADD COLUMN ownerRoleId TEXT;
ALTER TABLE sh_thread ADD COLUMN externalRef TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_thread_external_ref
  ON sh_thread (externalRef) WHERE externalRef IS NOT NULL AND archived = 0;
CREATE INDEX IF NOT EXISTS idx_sh_thread_owner_role
  ON sh_thread (ownerRoleId, lastActivityAt DESC) WHERE ownerRoleId IS NOT NULL;

ALTER TABLE sh_routine ADD COLUMN roleId TEXT;
ALTER TABLE sh_wake ADD COLUMN targetRoleId TEXT;
ALTER TABLE sh_wake ADD COLUMN relaySource TEXT;
ALTER TABLE sh_run ADD COLUMN roleId TEXT;

-- 消息流 Role 隔离（surfaceScope 约定扩展为 'both' | 'thread' | 'role'）
ALTER TABLE sh_inbound ADD COLUMN roleId TEXT;
CREATE INDEX IF NOT EXISTS idx_sh_inbound_role_page
  ON sh_inbound (roleId, receivedAt DESC, msgId DESC) WHERE roleId IS NOT NULL;
ALTER TABLE sh_outbound ADD COLUMN roleId TEXT;
CREATE INDEX IF NOT EXISTS idx_sh_outbound_role_page
  ON sh_outbound (roleId, createdAt DESC, id DESC) WHERE roleId IS NOT NULL;

-- 对齐 sh_note.scope_repoId 下划线命名
ALTER TABLE sh_note ADD COLUMN scope_roleId TEXT;         -- 仅 layer='role' 时非空
CREATE INDEX IF NOT EXISTS idx_sh_note_role ON sh_note (scope_roleId, status) WHERE scope_roleId IS NOT NULL;

ALTER TABLE sh_outbound_webhook ADD COLUMN roleFilterJson TEXT;   -- Stage 4 生效
```

建议去重规则：若 `(roleId, dedupeKey)` 已存在，`pending` / `snoozed` 时只刷新 `rationale`；`dismissed` 且当前时间早于 `quietUntil`（默认忽略后 30 天）时丢弃新建议；其余情况把原行重置为 `pending`。

用量与消息隔离分工：`sh_usage_event` 不加 `roleId` 列，Steward 用量经 `sh_usage_event.operationId → sh_run.roleId` 推导，Worker 用量经 `workerId → sh_thread.ownerRoleId` 推导；`sh_inbound` 与 `sh_outbound` 保留可空 `roleId` 与 `surfaceScope = 'role'`，使 Role 主对话与 `/btw` 不污染 Home focused 流且支持独立分页。

### 4.3 控制面 API

沿用 `/app/api/*` 会话鉴权、同源 + CSRF、`sh_web_request` 幂等。

| 接口 | 说明 |
| :--- | :--- |
| `GET /app/api/roles` | Role 列表、待审建议计数、关联路由 / 日程摘要、内置模板 |
| `POST /app/api/roles` | `upsert` / `seed_template` / `set_status`（归档可选 `successorRoleId` + `expandScope?`）/ `dry_run` |
| `GET /app/api/roles/:roleId/messages?before=&limit=` | Role 主会话消息分页（`WHERE roleId = :roleId AND surfaceScope = 'role'`） |
| `POST /app/api/roles/:roleId/suggestions` | `accept` / `snooze` / `dismiss` |
| `GET` / `POST /app/api/inbound-routes` | 列表、`upsert`（支持绑定 `repoId`）/ `toggle` / `delete` |
| `POST /app/api/messages` | 增加可选 `roleId`（与 `threadId` 互斥；发送与 Role 回执均写 `surfaceScope='role', roleId`） |
| `POST /api/messages`（Owner API） | 同步支持 `roleId`，保持两个视图同一渠道 |

`set_status` 补充校验：
- 归档指定 `successorRoleId` 时，先检查 `successorRoleId` 为另一个 `active` Role，并核对转移过去的未归档 Thread、启用路由、未完成日程涉及的 `repoId` 是否全部落入其作用域；若不覆盖，默认拒绝并返回缺失的 `repoIds` 列表，只有 Owner 在控制面确认并显式传入 `expandScope: true` 时才同步补入 `scopedRepoIdsJson` 并完成交接。
- 从 `archived` 恢复为 `active` 时校验 `idx_sh_role_slug_active`；若 `slug` 已被另一个非归档 Role 占用，拒绝恢复并提示先改名。

`accept` 的处理：
1. 重新校验：Role 为 `active`；动作涉及的仓库在作用域内；目标 Thread 存在且未归档、未在归档中；`proposedActionJson` 能通过 schema。
2. 前端卡片展示的确定性摘要（仓库、`mode`、`profileId`、完整 prompt）必须与服务端执行内容一致；摘要由服务端从 `proposedActionJson` 渲染，前端不自行拼接。
3. 执行时以 `user:web:<reqId>` 作为授权来源，因此也可以批准 `mode: "write"`（这是 Owner 本人的点击）；请求必须绑定 `expectedCreatedAt` 版本并原子校验防过期批准，派工幂等键为 `role-sug:<suggestionId>:<createdAt>`。

## 5. Stage 2：运行时

### 5.1 会话、提示词与预设边界

- `ensureRoleSession(roleId)`：与 `ensureThreadSession` 同构，包括 `status` 校验（放行 `active | paused`，拒绝 `archived`）、内存单飞锁、唯一索引兜底；首轮输入带上 charter 种子。**暂停**只阻止自动触发，保留会话供人工直聊和在途 Worker 收尾；**归档**时先 abort 会话、取消其 open runs，再停止路由。
- 会话 → 绑定关系：`byPiSessionId` 扩展为返回 `{ thread, role }`，其中 role 来自 `sh_resident_role.piSessionId`，或来自绑定 Thread 的 `ownerRoleId`（当该 Role 为 `active` 或 `paused` 时）。
- 段落（`PromptSection.render(input)`，按 `input.conversationId` 解析）：
  - `otto-role-charter`：排在 `otto-role` 之后，固定前缀写明「你仍是 Otto；以下是本岗位职责，不改变输入来源与授权规则」，再接 `soulText` 与 preset 说明；归档等场景下当不再绑定有效 Role 时返回 `undefined` 卸载段落。
  - `otto-role-notes`：`layer='role'` 且 `scope_roleId` 等于当前 Role 的笔记。
  - 两个段落只在 charter 或笔记变化时更新，以保持 prompt cache。
- `beforeRequest` 简报：新增 `buildRoleSituationBrief`，只列作用域内的机器与仓库、本 Role 的 Thread、未决问题和 `pending` 建议数。绑定到 Role 名下 Thread 会话时，沿用 `buildFocusedThreadBrief` 并附一行岗位说明。
- **预设硬边界**（同时在工具暴露过滤和 `guard.beforeTool` 执行）：

  | Preset | 允许工具与动作 | 硬禁止 |
  | :--- | :--- | :--- |
  | `observer` | 只读查询（`situation`/`find_threads`/`get_thread`/`list_*`/`notes_list`/`notes_search`）、`suggest_role_action`、写未确认 `role`/`project` 笔记、`notify_user`/`ask_user`/`answer_worker`、`handoff_to_role` | 任何 provenance 下均禁止 `start_worker`、`spawn_committee`、`dispatch_plan`、写/改代码、Thread 归档、提升 `resident` 笔记、`create_pr_watch` |
  | `triage_readonly` | 以上全部 + `route:` 下只读派发（`start_worker(mode="readonly")`、`spawn_committee`）；`user:` provenance 下允许常规派发与 Worker/Thread 管理（受仓库作用域约束） | `route:` / `event` 回合禁止写派发、`dispatch_plan`、`send_to_worker`、`interrupt_worker`、`archive_thread`、`create_pr_watch` 与提升 `resident` 笔记；`routine:` 维持现有守卫 |

### 5.2 单写入方矩阵与无会话 Thread 路由（`scope-guard.ts` / `ledger.ts` / `steward.ts`）

| Thread 状态 | 可写会话 | 其他会话的写工具 |
| :--- | :--- | :--- |
| 无 owner role、无会话 | Home | — |
| 无 owner role、有会话 | 该 Thread 会话 | Home → `relay_to_thread`（现状） |
| owner role R、无会话 | R 的 Role 会话 | Home → `delegate_to_role(roleId, text, basis, threadId?)`；其他 Role → `handoff_to_role` |
| owner role R、有会话 | 该 Thread 会话 | R 的 Role 会话与 Home → `relay_to_thread` |

改动点：
- `relay_to_thread` 去掉「只能在 `"1"` 调用」的限制，改为「调用方是 Home，或是目标 Thread 的当前有效 owner Role 会话」。
- `HOME_BLOCKED_ON_ACTIVE_THREAD_SESSION` 的判定扩展为「目标 Thread 有会话，或存在 `active | paused` 的 `ownerRoleId`」。
- Role 会话用 `newTitle` 新建 Thread 时，自动写入 `ownerRoleId = boundRole`。
- **`wakes.queue` 与 `submitUserMessage` 补齐路由**：当针对一个 `ownerRoleId = R`（且 `R` 为 `active | paused`）但 `piSessionId IS NULL` 的 Thread 触发内部 wake（Worker 汇报 / `question` / `gate` / `followup`）或用户在该 Thread 详情页发起消息/点按钮时，`wakes.queue` 自动填充 `targetRoleId = R`，`submitUserMessage` 也通过 `ensureRoleSession(R)` 投递给 `R` 的 Role 会话，绝不误落入 Home `"1"` 导致与单写入方锁死锁。
- **归属生效条件**：上表中的「owner role R」只在 R 为 `active` 或 `paused` 时成立；R 为 `archived` 时，该 Thread 按「无 owner role」处理（判定时读一次 `role.status`，不改数据）。

### 5.2.1 Role 生命周期与名下 Thread

| 操作 | 名下 Thread | 路由 / 日程 / 建议 / Wake / 会话 | 已派出的 Worker |
| :--- | :--- | :--- | :--- |
| `paused` | 归属保留且生效 | 路由与日程触发记 `skipped:role_paused`；挂起的自动 wake（`route`/`routine`）跳过；建议与会话保留，支持人工直聊 | 继续运行，汇报与 `question`/`gate` 照常送达 Role 会话 |
| `archived`（未指定接班） | `ownerRoleId` 保留作历史；写权回落 Home（有会话的仍由该 Thread 会话写，但不注入 charter） | 路由停用；日程与未执行自动 `sh_wake` 记 `skipped:role_archived`；`pending` / `snoozed` 建议关闭；会话 abort 并取消 open runs | 继续运行，汇报送达新的写入方（Home 或 Thread 会话） |
| `archived`（指定接班 Role S） | 未归档的 Thread 把 `ownerRoleId` 改为 S，各记一条时间线 | 路由改指向 S；日程 `roleId` 改为 S；未执行自动 wake 转或跳过；建议关闭；会话 abort | 同上（送达 S 或 Thread 会话） |
| 恢复为 `active` | 仍指向该 Role 的 Thread 自动重新生效（先过活跃 `slug` 唯一校验） | 已停用的路由不自动恢复，需在控制面手动重新启用 | — |

`set_status` 请求体：`{ id, action: "set_status", roleId, status, successorRoleId?, expandScope? }`。整个归档或改状态动作在一个事务内完成（会话 abort 在事务提交后执行，参照 `archiveThread` 写法）。
- 仓库作用域：`scopeMode = 'selected_repos'` 时，`start_worker` / `spawn_committee` / `dispatch_plan` / `list_repo_skills` / `notes_*` 的仓库必须在 `scopedRepoIdsJson` 内。读取 Thread 不受此限制（与 ADR-0009「读工具不受限」一致），但简报只展示作用域内容。

### 5.3 `route:` 授权

- 入站路由命中后，wake 带 `relaySource = 'route:<routeId>'`；`drainWakes` 创建 `sh_run` 时落库 `operationId = 'webhook:<eventKey>'`、`relaySource = 'route:<routeId>'`、`roleId = targetRoleId`；`steward.ts` 的 `runBindingOf` 扩展为同时识别 `row.operationId.startsWith("webhook:") && row.relaySource?.startsWith("route:")` 并产出 `provenance = row.relaySource`。
- `checkProvenanceRef('route:<id>')` 的校验：路由存在且 `enabled = 1`；`targetRoleId` 等于当前会话绑定的有效 Role；Role 为 `active`；事件仓库命中路由 `repoPattern`，且经显式 `route.repoId` 或 `normalizeRemoteSlug` 确定性映射到某个 `sh_repo.repoId` 后落入 Role 作用域内（`selected_repos` 下映射失败则 fail-closed）。
- `extension.ts` 工具层与 `guard.beforeTool` 守卫打通：
  - 为 `start_worker`、`spawn_committee` 的 `basis` 增加 `"route"`；`execute` 中当 `run.kind === "event" && run.provenance.startsWith("route:")` 时将其视作待验证 `route:` 授权并复核 `checkProvenanceRef`。
  - 修改 `extension.ts` 第 1703 行前置拦截：未命中路由的普通 `webhook:` **保持全盘拦截不变**；只有 `run.provenance.startsWith("route:")` 且已绑定活跃 Role 时，才从该拦截里精确放行：
    - `start_worker`：只放行终局 `mode === "readonly"`（`Dispatcher` 解析 profile 后再校验一次防止提权），且传入 Worker 的 prompt 外层带明确只读研判系统围栏；
    - `spawn_committee`：只读会诊（同样受仓库作用域与 `mode="readonly"` 约束）；
    - `suggest_role_action`（也加入 `externalActionTools` 防止同轮 `web_search` 后动作乱序）；
    - `notes_propose` / `notes_commit` 写入未确认 `role` / `project` 笔记（继续禁止提升 `resident`）。
  - `dispatch_plan`、`send_to_worker`、`interrupt_worker`、`archive_thread`、`create_pr_watch`、`notes_confirm`、`resident` 写入：在 `route:` 回合内一律拒绝，提示改用 `suggest_role_action` 或 `ask_user`。
- `route:` provenance 不能作为 `relay_to_thread` 或 `delegate_to_role` 的 `user` 来源；跨会话转交时 `originKind` 固定为 `event`。

### 5.4 入站分诊、`externalRef` 与 wake

- `NormalizedWebhookEvent` 增加 `externalRef`：
  - GitHub PR：`github:<repo>#pr:<n>`
  - GitHub issue / comment：`github:<repo>#issue:<n>`
  - GitLab MR：`gitlab:<repo>!<iid>`
- `handleInboundWebhook` 在验签、`pausedUntil` 检查、`escapeMarkers` 之后：
  1. 按 `(priority, routeId)` 匹配启用的路由；没有命中或目标 Role 不是 `active` 时，回落 Home（现状）。
  2. 若 `by_external_ref` 且事件带有 `externalRef`，事务内查找 `archived = 0` 的同 `externalRef` Thread：
     - 找不到时新建 `kind='topic'`、`ownerRoleId = targetRoleId`、并写入唯一解析的 `pinnedRepoId` 的 Thread；
     - 若存在已归档的同 `externalRef` 历史 Thread `T1`：在新建 `T2` 的**同一事务内清空 `T1.externalRef = NULL`**（并在 `T2` 时间线记录前序 `T1.threadId`），不自动取消归档；若用户后续手工在 UI 对 `T1` 取消归档，而 `externalRef` 已被 `T2` 占用，先清空 `T1.externalRef`（写时间线注明已解绑聚合）再取消归档，彻底消除 `idx_sh_thread_external_ref` 冲突；
     - 若命中的活跃 Thread 正在归档（`archiving = 1`），wake 改投 Role 会话并在时间线注明。
  3. 入队时 `wakes.queue(..., { threadId, targetRoleId, relaySource })`，载荷外包 `UNTRUSTED_EXTERNAL_WEBHOOK_DATA` 围栏。
- wake 合并键改为 `(kind, targetSession, targetRoleId)`；`drainWakes` 的目标解析顺序为：
  - 活跃 Thread 会话（`!archived && !archiving`）
  - 否则按 `targetRoleId`（自动触发类 wake 仅限 `active`，在途 Worker/Thread 定向 wake 允许 `active | paused`）通过 `ensureRoleSession` 获取/创建 Role 会话
  - 否则仅对**非自动触发或已指定降级的 Thread 汇报**回落 `"1"`（对 Role 已暂停/已归档的自动 `route`/`routine` wake 直接 `markSkipped`，不误唤醒 Home）；沿用「目标变更后重新 `ensureSessionModel`」逻辑。

### 5.5 日程与新工具

- `RoutineService`：`routine.roleId` 非空且 Role 不是 `active` 时，记 `skipped:role_paused` / `skipped:role_archived`；否则 wake 带上 `targetRoleId`。`digest` 仍零 LLM。
- `suggest_role_action`（只能在 Role 会话中调用，纳入 `externalActionTools`）：写入 `sh_role_suggestion`，`provenance` 取当前回合的授权来源。`severity = 'urgent'` 时同时生成一张带 Role 标签的 **Needs you** 卡片（带 `roleId`、`surfaceScope` 标记以便视图过滤）。
- `delegate_to_role(roleId, text, basis, threadId?)`（只能在 Home 调用）：参照 `relay_to_thread`，`user` 来源时保留 `replyTo`，其余来源固定为 `event`。传 `threadId` 时核验该 Thread 属于 `roleId` 且无活跃 Thread 会话，附 `routedThreadId` 并写入时间线。
- `handoff_to_role(targetRoleId, summary, threadId?)`（Role 之间调用，纳入 `externalActionTools`）：用 `wrapPeerAgentMessage` 包裹，目标回合固定为 `kind = 'event'` 且不带 `route:` 授权，累加 `autoHops`。若带 `threadId`，先校验归属与作用域兼容性后把 `ownerRoleId` 转给目标 Role，并写一条时间线。

### 5.6 Role 记忆（`notes.ts`）

- `NoteLayer` 增加 `'role'`；新增 `ROLE_CAP_PER_ROLE = 1_500`；`sh_note` 列名为 `scope_roleId`。
- `draft.layer === 'role'` 时必须带 `scopeRoleId`（TS 字段映射 SQL `scope_roleId`），且不能同时带 `scopeRepoId`。容量计算、查重、淘汰与 `recordPressure` 的 scope key 传 `scopeRoleId`（利用 `sh_note_pressure` 已有的复合主键 `(layer, scope_repoId, text)`，`('role', roleId, text)` 天然不会与 `'resident'`/`'project'` 混淆）。
- **按 Role 严格隔离检索与查重**：改造 `loadedNotes(scope?)` / `similarTo` / `notesSearch`——Home 只看 `resident` + `project`；Role `R` 会话只看 `resident` + 作用域内 `project` + `scope_roleId = R` 的 `role` 笔记，**绝不读取或查重其他 Role 的 `role` 笔记**；控制面 Memory 页签支持按 Role 筛选查看 `role` 层。
- 信任规则不变：Role 会话写入的推断条目使用 `inferred` / `worker_reported`，未确认前不能 supersede 或 evict 已确认条目。不新增 `NoteSource`。

## 6. Stage 3：工作台

遵循 ADR-0002：只用 `dom.js` 的 `h()`，不写内联样式，中英词条保持对称。

- `web.ts`：页面白名单加入 `^/app/roles/([\w-]+)$`。
- 侧边栏：在 All messages 下方加 Roles 区（只列 `active` / `paused`）。状态点：`--green` 运行中，灰色待命，`--amber` 有待审建议或 **Needs you**。Thread 行对 `ownerRoleId` 非空的显示 mono 岗位标签。
- `/app/roles/:roleId`：
  - Header：名称、`@slug`、preset 徽章、暂停 / 恢复、归档（可选接班 Role 与作用域确认）/ 恢复、编辑。
  - 建议条：有 `pending` 时展开，每张卡显示服务端渲染的动作摘要，三个按钮为批准 / 推迟 24h / 忽略。
  - Feed + composer：直接和 Role 会话对话（读 `roleId` + `surfaceScope='role'` 流，不进入 Home focused），支持 `/btw` 和局部 `/stop`。
  - 右栏：charter、作用域、路由与日程、role 层记忆、今日用量。
- Home：输入 `@<slug> ` 时 scope chip 切换为该 Role，发送时带 `roleId`。
- 控制面：`CONTROL_PLANE_TABS` 增加 `'roles'`。首批两套模板：`pr-gatekeeper`（`triage_readonly` + PR 路由 + 零检出盲审）和 `ci-sentinel`（`triage_readonly` + `workflow_run.failure` 路由 + 失败诊断）；`repo-watchman`、`release-lead` 在 Stage 4 之后补。Dry-run 走 `completeBackgroundText` 无工具调用，不写任何账本。

## 7. 验证矩阵

| 阶段 | 必跑 | 新增测试 |
| :--- | :--- | :--- |
| Stage 1 | `corepack pnpm -r typecheck`、`typecheck:node-host`、`test/schema.test.ts` | 迁移 `070` 幂等（含 `sh_wake.relaySource`、`sh_inbound/outbound.roleId`、`sh_note.scope_roleId`）；建议去重与冷静期；API 鉴权 / CSRF / 幂等；`accept` 重校验；`set_status` 接班作用域拒绝与 `expandScope`、活跃 `slug` 冲突与复用；`role` 层容量、`sh_note_pressure` 与跨 Role 查重隔离；`normalizeRemoteSlug` 单测 |
| Stage 2 | 上述 + `STEWARD_TEST_RUNTIME=node`；`node scripts/verification/verify-otto.mjs run conversation` | 写入方矩阵四种情况；`relay_to_thread` 从 Role 会话调用；Role 无会话 Thread 的内部 Worker wake 与用户回复路由到 `targetRoleId`；`route:` 通过 `webhook:` 前置墙只读放行（`start_worker(readonly)` / `spawn_committee`）与 `dispatch_plan`/`create_pr_watch`/`resident` 笔记拒绝、profile 解析成 write 时拒绝、路由禁用 / Role 暂停后失效；`observer` 预设禁派发；`externalRef` 归档后再新建并手工取消旧归档不炸约束；wake 按 `(kind, targetSession, targetRoleId)` 合并；`handoff_to_role` 与 `delegate_to_role(threadId?)` 熔断；charter 不覆盖身份、归档卸载段落；生命周期三场景：暂停（拒新自动触发，保留直聊与在途 Worker 回报）、归档无接班（跳过挂起自动 wake、在途 Worker 送达 Home）、归档指定接班与恢复；Role 直聊与 `/btw` 不泄漏到 Home focused |
| Stage 2 出口 | 成本实测 | 对比同一组脚本在 Home 单会话与 Role 会话下的 Steward token 用量，记录到计划；超出预期时先优化简报与段落，再进入 Stage 3 |
| Stage 3 | `node --check apps/steward/ui/*.js`、`test/ui-modules.test.ts`、`test/web-workspace.test.ts` | 零 HTML sink；i18n 对称；建议卡片批准 / 推迟 / 忽略幂等；`@slug` 路由；`/app/roles/:id` 白名单与消息过滤 |
| Stage 4 | 上述 + Playwright 冒烟 | 单 Role 日预算只跳过该 Role 的自动唤醒；`roleFilterJson` 分群；Role View 端到端 |

TLC：不涉及 `event_inbox` / `worker_ack` / `event_gap`，按 [`formal/README.md`](../../../formal/README.md) 不运行；如果实施中改到这三处，需要重新评估。

### 7.1 Stage 2 出口成本实测记录（2026-12-07）

通过 [`apps/steward/test/roles-benchmark.test.ts`](../../../apps/steward/test/roles-benchmark.test.ts) 在同一真实多仓账本（3 仓库 `core-api`/`web-app`/`infra-ops`、12 条活跃 Thread、5 条 resident 记忆、3 条 `role_pr` 工作记忆、Home 累计 4 轮无关历史对话）上，对比执行同一 PR 初筛请求时发给模型的实际 system sections + 工具 JSON Schema + 对话上下文总字符数与近似输入 token（按 `ceil(chars / 3.2)` 估算）：

| 会话模式 | 态势简报 (`otto-situation`) | Charter / Role Notes | 暴露工具数 | 工具 Schema 字符 | 总输入字符 | 估算输入 Token | 相对 Home 变化 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Home 单会话 (`session "1"`) | 901 chars | 0 / 0 | 35 | 23,761 | 33,020 | ~10,319 | 基线 |
| Role `triage_readonly` (`selected_repos: ["repo-core"]`) | 571 chars (-36.6%) | 297 / 208 | 36 | 25,057 | 32,278 | ~10,087 | **-2.2%**（4 轮后即持平略省，且 Home 历史继续增长时不拖累 Role） |
| Role `observer` (`selected_repos: ["repo-core"]`) | 197 chars (-78.1%) | 249 / 0 | 18 | 9,911 (-58.3%) | 16,494 | ~5,155 | **-50.0%** |

结论：`otto-role-charter` 与 `otto-role-notes` 保持缓存友好段落且增量极小（合计 ~505 chars）；作用域裁剪明显压缩简报体积，`observer` 通过 `conv.configure({ tools: { remove } })` 移除 18 个工具定义节省 58.3% 工具 Schema 占用，Role 会话隔离避免了随 Home 对话增长的上下文膨胀，达到 Stage 2 出口要求，可进入 Stage 3。

## 8. 落地后同步

- `CONTEXT.md`：新增 **Resident Role** 词条；修订 **Steward**（Roles 都以 Otto 身份运行）和 **Note**（新增 `role` 层）；**Thread** 词条补充 `ownerRoleId`。
- ADR-0010 在 Stage 2 合入后改为 `accepted`。

## 9. 开放问题

- 按 Role 选择 Steward 模型：需要先解决共享模型注册表在同一 provider、不同凭据下的切换互斥，另立 ADR。
- `delegated_ops`：等 `route:` 与建议批准在真实使用中稳定后再评估。
