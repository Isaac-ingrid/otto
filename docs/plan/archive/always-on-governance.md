# Otto 常驻长程治理与低噪路由（Always-On Governance & Quiet Routing）实施计划

状态：已落地（2026-12-15；Stage 1–3 已实现并通过双运行时与 eval 门禁）。
决策记录：[ADR-0015](../../adr/0015-always-on-governance-and-quiet-routing.md)（accepted）。
前置：[ADR-0001](../../adr/0001-otto-foundation-baseline.md)、[ADR-0003](../../adr/0003-turns-are-serial-and-cancellable.md)、[ADR-0005](../../adr/0005-pr-watch-owner-confirmation.md)、[ADR-0009](../../adr/0009-conversable-thread-subtopics.md)、[ADR-0010](../../adr/0010-resident-roles.md)、[ADR-0011](../../adr/0011-projects-and-thread-dependencies.md)、[ADR-0013](../../adr/0013-bounded-role-fanout.md)、[ADR-0014](../../adr/0014-local-agent-account-slots.md)。

## 0. 设计收敛记录

### 0.1 核心决策收敛

| 设计维度 | 最终决策 |
| :--- | :--- |
| Worker 跨日防腐化边界 | 保留 `handoff.ts` 既有检查与 `HIGH_CONTEXT_USAGE = 0.8`、指针式 brief；在 `context_high` 之后新增 `compactionCount >= 2`（`compaction_drift`）与 `空闲 >= 36h && (contextPercent >= 50 \|\| compactionCount >= 1)`（`stale_session`）；空闲时钟用 `lastEventAt ?? createdAt`；轻度隔夜会话继续 `resume` |
| Steward 长会话轮换 | 先 `await createPiSession()` 拿真实会话 ID，再在单个同步 `tx()` 内校验旧会话无 `open` 的 `sh_run`、替换 `piSessionId`、递增 `sessionGeneration`、**同事务改写挂在旧会话上的 pending `sh_wake.targetSession`**；首轮复用 `buildThreadSessionSeed()` / `buildRoleSessionSeed()`，零额外 LLM 摘要 |
| 自动轮换触发 | 仅在串行提交路径内（唤醒已认领后）、非根会话 `"1"`、目标空闲时检查，顺序为「解析目标 → 检查 → 必要时轮换 → 重新解析」：当前会话 `CompactionEntry`（`pi.compaction`）`>= 2` 条（经 `piHarness.pi().conversation(...)` 的 `conv.entries()` **增量**扫描，游标 `sessionEntryCursor` 与计数 `sessionCompactions` 落库；不能用 `piHarness.messages()`，它经 `conv.context()` 只从最新 `head` 起算，最多看到 1 次压缩），或 `会话龄 >= 5 天 && 当前会话已结算 run >= 25`；**不用** `sh_session_usage_cursor.tokens`（累计计费 token，不是上下文大小） |
| `sh_wake` 防毒丸与租约 | 租约做成**列**而非新状态：行在租约期间仍为 `pending`，现有所有 `WHERE status = 'pending'` 迁移不受影响；只新增终态 `dead`；认领时 `attempts + 1`；失败退避 15s → 30s → 60s，第 4 次进 `dead`；幂等靠 `sh_run.operationId` 主键 + `piHarness.submit()` 自带的 `operationId` 幂等 |
| `sh_followup` 自设闹钟 | `afterMinutes ∈ [2, 10_080]`；单 Thread 最多 3 条 `open`、全局 30 条；单 Thread 滚动 24h 内 Steward 自建最多 12 条（截断「回看里再设回看」的无限链）；±5 分钟同归一化 `reason` 幂等返回；`sourceRef` 回退链已存在，仅补 `routine:<id>` 并修正工具描述 |
| 免打扰与晨报聚合 | 新增单行 `sh_quiet_policy`（默认关闭）；关闭时保留现有按设备的 `sh_push_sub.quiet` 行为（仅把 +1h 步进改为一次性顺延到窗口结束）；开启后统一管 Web Push 与 webhook；`sh_outbound` 行照常本地 `sent`，只暂存**外部副作用**（`holdReason` + `heldUntil`）；窗口结束单次 Alarm，`>= 2` 条 quiet 汇报折叠为 1 次 Push + 每个 webhook 1 张卡 |
| 路由澄清卡 Deferred 执行 | `ask_user` 仅在 `user` 回合、带 `candidates` 时可附 `deferredAction`（`start_worker` / `send_to_worker`，参数不得含目标 ID），存入 `sh_question.deferredActionJson`（30 分钟有效）；卡片展示动作摘要；点击后复核通过即 0 LLM 派发，否则回退 `submitUserMessage()` |
| Harness 减负 | 会话级工具移除（`exposedToolRemovalNames()`）已存在，只在其上做会话级扩展；**不做**按 run kind 的逐回合工具过滤（同一会话内切换工具集会反复改写工具前缀、破坏缓存）；`ROLE_PROMPT` 瘦身以现有请求体量统计度量；**不削弱任何 `guard`** |

### 0.2 源码核对修订

| 源码核对发现 | 本计划修订 |
| :--- | :--- |
| `steward-subtopics.ts` 与 `steward-roles-runtime.ts` 均通过 `await createPiSession()`（即 `piHarness.sessions.create()`）获取真实 ID，不能手拼 | `rotatePiSession` 先拿新 `id` 再进 `tx()`；若期间抢入 open run 返回 `409`，新会话不绑定、无 run，闲置即可 |
| `roles-routing.ts` `resolveWakeExecutionTarget()` 对自动触发唤醒按 `threads.byPiSessionId(wake.targetSession)` 解析 | 轮换事务内必须把 `status = 'pending' AND targetSession = 旧ID` 的唤醒改写到新 ID，否则这些唤醒会丢失归属 |
| `piHarness.messages()` 底层走 `conv.context().entries`，会按最新 `head` 截断，最多只能看到 1 条 `pi.compaction`；`conv.entries()` 才返回完整历史，`CompactionEntry.is(entry)` 可识别压缩记录 | 自动轮换条件 A 改走 `(await this.piHarness.pi()).conversation(...)` 的 `conv.entries()`；为免每次提交都全量扫描长会话，按 `minEntryId = sessionEntryCursor + 1`、`order: "ascending"` 增量读取（entry ID 全局递增），累加到 `sessionCompactions`；每次轮换新建会话 ID 并清零两列，无需按时间过滤 |
| `sh_session_usage_cursor.tokens` 由 `budget.ts` `observeSessions()` 单调累加，是累计计费 token | 不作为轮换阈值；轮换看压缩次数或会话龄 + run 数 |
| `drainWakes()` 在 `submit()` 前已 `runs.open()`；`submit()` 抛错后行仍是 `pending` 且 `dueAt` 已过期，`earliestDue()` 1 秒后重排 Alarm → 每秒热重试；`ensureSessionModel()` 为 false 时同样 | 引入租约 + `nextAttemptAt` 退避；「暂未就绪」类出口释放租约、短延迟、不计失败 |
| `agents/harness/pi` 的 `submit()` 文档：同一 `operationId` 重复提交返回同一 receipt | 崩溃重认领后若 run 仍 `open` 则以同一 `operationId` 重提（harness 内为空操作）；若 run 已结算则 `markSkipped`（现有逻辑） |
| `markSubmitted` / `markSkipped`、`ledger-roles.ts` 的岗位归档跳过与改派、`reassignThreadWakes`、`dep-pr-observer.ts` 都以 `status = 'pending'` 为条件 | 租约不引入 `leased` 状态，避免逐处改条件 |
| `set_followup` 已按「显式 → user 回合消息 → Thread `createdFromMsg`」回退并逐个 `checkProvenanceRef()`；`setFollowup()` 只校验 `afterMinutes > 0` | Stage 1 只补上下界/条数/去重/链长；`sourceRef` 仅补 `routine:<id>` 回退与描述修正 |
| `push.ts` `quietNow()` 写死 22–08，但仅对 `sh_push_sub.quiet = 1` 的设备、按该设备 `timeZone` 生效；窗口内每次顺延 1h | 默认关闭时保留按设备语义（只改为一次顺延到位）；开启策略后由策略接管 |
| `deliverClaimed()` 先 `settleSent()` 本地落地，再 `queuePushForOutbound()` + `fanOutOutboundWebhookForRow()`；`PushService.reconcile()` 会为近 24h 已 `sent` 的提问卡/报告补建 push job | 暂存只作用于外部副作用，新增 `heldUntil`（不复用 `nextAttemptAt`）；`reconcile()` 必须排除 `holdReason IS NOT NULL` 的行 |
| `urgency: 'push'` 被大量用于回应 owner 点击的确认回执 | 关键级不以 `urgency` 判定，改为 `questionId IS NOT NULL` + 显式前缀白名单 |
| `digestCard()` 是例行任务 `DigestData` 的渲染器；outbound 合并渲染用 `mergeQuietOutbound()` + `sectionFromPayload()` | 晨报复用 `mergeQuietOutbound()`，外发再经 `sanitizeCardForExternalWebhook()` |
| `sh_question_v2` 只是 `010_routing` 重建时的临时表名，随后 `RENAME TO sh_question` | 新列加在 `sh_question` 上 |
| `sh_channel_pace` 仅在 `schema.ts` 建表、全仓零读写 | 保留空表不动历史迁移，代码中标 `@deprecated` |
| `llm/role-guard.ts` `exposedToolRemovalNames()` 已按会话移除 `delegate_to_role`、`relay_to_thread`、`project_create` 等 | 不重复实现；Stage 3 只在此函数上做会话级扩展 |
| `/网页`、`/加机器` 仍由 `dispatch.ts` 解析，`NO_MODEL_KEY_NOTICE` 仍在非 web 渠道使用 | 移出本计划范围，不作为死代码清理 |

## 1. 核心不变量

1. **单文件 SQLite 与双运行时同源**：不引入外部队列、Redis 或跨休眠内存定时器；租约过期、重试退避、免打扰释放时间全部持久化在 SQLite，Node 24 与 Cloudflare Workers DO 行为一致。
2. **会话轮换单写互斥**：`rotatePiSession` 在单个同步 `tx()` 内确认旧 `piSessionId` 上无 `sh_run.status = 'open'`，否则 `409`；提交路径在 `runs.open()` 前复核目标会话仍是当前绑定，防止跨 `await` 的轮换让 run 落到已退役会话。
3. **Wake 至少一次认领、至多一次提交**：租约过期即可重认领；`sh_run.operationId` 主键 + harness `operationId` 幂等保证崩溃窗口（`submit()` 与 `markSubmitted()` 之间）不会重复提交给 LLM。
4. **免打扰不丢消息、不外泄私密内容**：本地消息照常落地可见，仅暂存 Push 与 webhook；`private = true` 永不进入 Push、晨报或 webhook；Push 载荷继续不含消息正文；非法 `timeZone` 保存时 `400`，运行时按 `UTC` 计算并记录日志。
5. **Deferred Action 是知情同意**：卡片展示将执行的动作；点击时复核未过期、Thread 未归档、依赖门禁、（`send_to_worker`）唯一活跃 worker，不绕过 `depready` / `launch_plan` / `pr_consent`；任一不满足回退 `submitUserMessage()`，绝不静默丢单或错派。
6. **减负不降安**：工具移除只在会话级、只移除该会话内必被 `guard` 拒绝的工具；全部 `guard` 拦截保留作纵深防御。
7. **零 Connector 与协议破坏**：不修改 `apps/connector/src/worker-manager.ts`、`packages/protocol` 与 `formal/EventDelivery.tla`。

## 2. 分阶段交付

- **Stage 1（底层可靠性与双层会话软重置，P0）**：
  - 迁移 `077_always_on_governance`，同步 `prod-verify-manifest.ts` 与 `AGENTS.md`（`050–077`）；
  - `sh_wake` 租约、退避与 `dead` 终态；
  - `sh_followup` 上下界、条数上限、24h 链长上限、±5 分钟去重、`routine:` 回退与 `get_thread` 可见性；
  - Worker 侧 `handoff.ts` 补 `compaction_drift` / `stale_session`；
  - Steward 侧 `rotatePiSession` 原子轮换（含 pending 唤醒改写）与自动触发。
- **Stage 2（统一免打扰窗口与晨报聚合，P0）**：
  - `sh_quiet_policy` 读写 API（`workspace.ts` / `workspace-api-routes.ts`）；
  - `steward-notifications.ts` 与 `push.ts` 接入三级路由、外部副作用暂存、单次 Alarm 与晨报折叠；
  - Web UI：设置页免打扰面板、Thread/Role「新开干净会话」、Thread 抽屉「取消定时回看」。
- **Stage 3（Deferred Action 与 Harness 减负，P1）**：
  - `ask_user` 的 `deferredAction` 与 `handleAskCardAction` 零 LLM 直派发、过期回退；
  - `ROLE_PROMPT` 瘦身（以请求体量统计度量）与必要的会话级工具移除扩展；
  - `sh_channel_pace` 标注 `@deprecated`。

---

## 3. Stage 1：底层可靠性与双层会话软重置

### 3.1 迁移 `077_always_on_governance`（`apps/steward/src/schema.ts`）

所有 `ALTER TABLE` 均包裹在 `ignoringDuplicateColumn` 中，并按 `076` 的写法先 `hasTable()` 守卫，保证全新建库与存量升级幂等：

```sql
-- sh_wake 租约与退避（租约期间 status 仍为 'pending'；新增终态 'dead'）
ALTER TABLE sh_wake ADD COLUMN leaseToken TEXT;
ALTER TABLE sh_wake ADD COLUMN leaseExpiresAt INTEGER;
ALTER TABLE sh_wake ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sh_wake ADD COLUMN nextAttemptAt INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sh_wake ADD COLUMN lastError TEXT;
-- 现有 sh_wake_due (status, dueAt) 已覆盖 due() 的主过滤，不另建租约索引

-- Thread / Role 会话轮换代际
ALTER TABLE sh_thread ADD COLUMN sessionGeneration INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sh_thread ADD COLUMN sessionRotatedAt INTEGER;
ALTER TABLE sh_resident_role ADD COLUMN sessionGeneration INTEGER NOT NULL DEFAULT 1;
ALTER TABLE sh_resident_role ADD COLUMN sessionRotatedAt INTEGER;
-- 自动轮换条件 A 的增量扫描状态（轮换时清零）
ALTER TABLE sh_thread ADD COLUMN sessionCompactions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sh_thread ADD COLUMN sessionEntryCursor INTEGER;
ALTER TABLE sh_resident_role ADD COLUMN sessionCompactions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sh_resident_role ADD COLUMN sessionEntryCursor INTEGER;

-- 统一免打扰策略（单行配置表，默认关闭以保持现有行为）
CREATE TABLE IF NOT EXISTS sh_quiet_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  timeZone TEXT NOT NULL DEFAULT 'UTC',
  startHour INTEGER NOT NULL DEFAULT 22,
  endHour INTEGER NOT NULL DEFAULT 8,
  allowCriticalPush INTEGER NOT NULL DEFAULT 1,
  allowCriticalWebhook INTEGER NOT NULL DEFAULT 1,
  morningDigestEnabled INTEGER NOT NULL DEFAULT 1,
  lastDigestFlushedAt INTEGER,
  updatedAt INTEGER NOT NULL
);

-- Outbox 外部副作用暂存（本地消息照常 sent；nextAttemptAt 仍只管本地排队投递）
ALTER TABLE sh_outbound ADD COLUMN holdReason TEXT;
ALTER TABLE sh_outbound ADD COLUMN heldUntil INTEGER;
CREATE INDEX IF NOT EXISTS idx_sh_outbound_held ON sh_outbound (holdReason, heldUntil) WHERE holdReason IS NOT NULL;

-- 路由澄清卡 Deferred Action（表名是 sh_question，sh_question_v2 只存在于 010 的重建过程中）
ALTER TABLE sh_question ADD COLUMN deferredActionJson TEXT;
ALTER TABLE sh_question ADD COLUMN deferredExpiresAt INTEGER;
```

同步更新 `apps/steward/src/prod-verify-manifest.ts`（`migrationRange: "050–077"`，补 `sh_quiet_policy`、新增列与 `idx_sh_outbound_held`）、`scripts/verify-prod.mjs` 文案与 `AGENTS.md` 中的 `050`–`076`。

### 3.2 `sh_wake` 租约与防毒丸（`ledger.ts`、`steward.ts`）

- **`ledger.ts`（`wakes` 命名空间）**：
  - `due(nowMs)`：`status = 'pending' AND dueAt <= nowMs AND nextAttemptAt <= nowMs AND (leaseExpiresAt IS NULL OR leaseExpiresAt <= nowMs)`，排序不变。过期租约天然可重认领，无需单独回收步骤。
  - `claim(id, nowMs, leaseMs = 60_000)`：同上条件的 CAS，置 `leaseToken = ulid()`、`leaseExpiresAt = nowMs + leaseMs`、`attempts = attempts + 1`，返回 `{ row, leaseToken } | null`。必须在任何 `await` 之前完成。
  - `markSubmitted(id, leaseToken)` / `markSkipped(id, leaseToken?)`：沿用 `status = 'pending'` 条件，带租约时附加 `leaseToken` 校验并清空租约字段。现有不带租约的调用点（岗位归档、预算跳过等）保持可用。
  - `release(id, leaseToken, delayMs, refundAttempt)`：「暂未就绪」出口用——清租约、`nextAttemptAt = now + delayMs`，`refundAttempt` 时 `attempts = attempts - 1`。
  - `fail(id, leaseToken, errorText, nowMs, maxAttempts = 4)`：`attempts < maxAttempts` 则清租约、`nextAttemptAt = nowMs + 15_000 * 2 ** (attempts - 1)`；否则 `status = 'dead'`、`lastError = errorText.slice(0, 300)`，返回是否转 `dead`。
  - `earliestDue()`：`SELECT MIN(MAX(dueAt, nextAttemptAt, COALESCE(leaseExpiresAt, 0))) FROM sh_wake WHERE status = 'pending'`，保证退避到期与租约超时都能唤醒 Alarm。
  - `queue()` 的合并（folding）目标排除持有未过期租约的行，改为新建行。
- **`steward.ts` `drainWakes()`**：
  - 每条候选先 `claim()`，抢不到则跳过（另一并发 drain 持有）；
  - `submit()` 抛错 → `fail()`；转 `dead` 时写 `sh_timeline` 并 `logChannel("wake_dead", …)`；
  - `ensureSessionModel()` 为 false、目标会话暂不可提交等「暂未就绪」出口 → `release(…, 15_000, true)`，替代现在的每秒重试；
  - 已有 run 时：`open` → 以同一 `operationId` 重提（harness 幂等）；已结算 → `markSkipped`（现有逻辑）；
  - `cooldown:` 唤醒与预算跳过路径不变。

### 3.3 `sh_followup` 护栏（`routines.ts`、`ledger.ts`、`llm/extension.ts`）

- 常量：`MIN_FOLLOWUP_MINUTES = 2`、`MAX_FOLLOWUP_MINUTES = 10_080`、`MAX_OPEN_FOLLOWUPS_PER_THREAD = 3`、`MAX_OPEN_FOLLOWUPS_GLOBAL = 30`、`MAX_STEWARD_FOLLOWUPS_PER_THREAD_24H = 12`、`FOLLOWUP_DEDUP_WINDOW_MS = 5 * 60_000`。
- `routines.setFollowup()` 顺序：
  1. `afterMinutes` 落在 `[2, 10_080]`，否则返回明确拒因；
  2. 归一化 `reason`（`NFKC` + 小写 + 折叠空白），同 `threadId`、`status = 'open'`、`ABS(dueAt - targetDueAt) <= 5m` 且归一化相同 → 幂等返回已有行；
  3. 该 Thread `open` 数 `< 3`、全局 `< 30`、`createdBy = 'steward'` 的该 Thread 近 24h 创建数 `< 12`，超限返回拒因（引导 `cancel_schedule` 或合并）；
  4. 以上校验与插入放在同一 `tx()` 内，避免并发越限。
- `set_followup`：保留现有回退链，在 `createdFromMsg` 之后追加「routine 回合的 `routine:<id>`」（由 `run.operationId` 的 `routine:<id>:<n>` 解析），同样过 `checkProvenanceRef()`；修正工具描述——`sourceRef` 为可选，只有想声明不同授权来源时才填。
- `get_thread` 返回附加 `openFollowups: [{ followupId, dueAt, reason, createdBy }]`。

### 3.4 Worker 与 Steward 双层软重置

- **Worker 侧（`apps/steward/src/handoff.ts`）**：
  - `NewSessionReason` 新增 `"compaction_drift"`、`"stale_session"`；
  - `ContinuationInput` 新增可选 `now?: number`（默认 `Date.now()`，测试注入）；
  - `decideContinuation()` 在 `context_high` 检查之后、`resume` 之前追加：
    - `if ((previous.compactionCount ?? 0) >= 2) return { action: "new_session", from: previous, reason: "compaction_drift" };`
    - `const idleMs = now - (previous.lastEventAt ?? previous.createdAt);`
    - `if (idleMs >= 36 * 3_600_000 && ((previous.contextPercent ?? 0) >= 50 || (previous.compactionCount ?? 0) >= 1)) return { action: "new_session", from: previous, reason: "stale_session" };`
  - 核对 `dispatch.ts` 中直接构造 `NewSessionReason` 的分支（`fresh_review` / `skill_changed`）与 UI/时间线对 reason 的文案映射，补齐新 reason 的中英文案。
- **Steward 侧（`ledger.ts`、`ledger-roles.ts`、`steward-subtopics.ts`、`steward-roles-runtime.ts`、`steward.ts`）**：
  - `ledger.threads.rotatePiSession(threadId, nextSessionId, nowMs)` / `ledger.roles.rotatePiSession(roleId, nextSessionId, nowMs)`，单事务内：
    1. 目标存在、未归档，读出 `oldSessionId`；
    2. `SELECT 1 FROM sh_run WHERE piSessionId = oldSessionId AND status = 'open' LIMIT 1` 为空，否则返回冲突；
    3. `UPDATE … SET piSessionId = nextSessionId, sessionGeneration = sessionGeneration + 1, sessionRotatedAt = nowMs, sessionCompactions = 0, sessionEntryCursor = NULL`；
    4. `INSERT OR IGNORE INTO sh_session_usage_cursor (piSessionId, costUsd, tokens, updatedAt) VALUES (nextSessionId, 0, 0, nowMs)`；
    5. `UPDATE sh_wake SET targetSession = nextSessionId WHERE status = 'pending' AND targetSession = oldSessionId`。
  - `StewardSubtopicService.rotateThreadSession(threadId, reason)` / `StewardRolesRuntime.rotateRoleSession(roleId, reason)`：先 `await this.#deps.createPiSession()`，再执行上述事务；冲突返回 `{ ok: false, status: 409, code: "run_in_progress" }`；成功写 `sh_timeline`（`session_rotated`，含 `reason` 与新代际）。
  - `maybeAutoRotateSession(target)`：只在 `drainWakes()`（唤醒 `claim()` 之后）与用户消息提交路径内调用；跳过根会话 `"1"`；仅当目标无 open run。顺序：解析目标 → 检查条件 → 需要时 `rotate*Session()` → 重新解析目标：
    - 触发条件 A：`const conv = await (await this.piHarness.pi()).conversation(Number(sessionId) as ConversationId, BACKGROUND_CONTEXT)`，以 `conv.entries({ order: "ascending", minEntryId: sessionEntryCursor + 1 }, 100, cursor, BACKGROUND_CONTEXT)` 按 `page.next` 翻页读取新条目，`CompactionEntry.is(e)`（`kind === "pi.compaction"`）计入 `sessionCompactions`，读完把 `sessionEntryCursor` 推进到最后一条的 `id` 并落库；`sessionCompactions >= 2` 即触发。不可用 `piHarness.messages()`：它返回 `conv.context().entries`，从最新 `head` 起算，最多只能看到 1 次压缩。因每次轮换都建新会话 ID，计数天然只属于当前代际；
    - 触发条件 B：`now - (sessionRotatedAt ?? createdAt) >= 5 * 86_400_000` 且当前 `piSessionId` 上已结算 run `>= 25`。
  - 提交路径在 `runs.open()` 前复核 `target.targetSession` 仍等于 Thread/Role 当前 `piSessionId`，不等则重新解析。
  - 扩充 `buildThreadSessionSeed()` / `buildRoleSessionSeed()`：最新 `thread.summary`、未决 `sh_question`、活跃 Worker 分支指针、最近 5 条关键时间线（总长 `<= 2_000` 字）。

---

## 4. Stage 2：统一免打扰窗口与晨报聚合

### 4.1 策略读写与时间计算（`ledger.ts`、`push.ts`、`workspace.ts`）

- 纯函数（置于独立模块或 `push.ts` 导出，供 `steward-notifications.ts` 复用）：
  - `isInQuietWindow(policy, nowMs)`：处理跨午夜（`22..8`）与同日（`13..15`）窗口；`startHour === endHour` 视为关闭；
  - `nextQuietWindowEndMs(policy, nowMs)`：用 `Intl.DateTimeFormat` 按小时步进（最多 26 步）找到窗口结束对应的 UTC 毫秒，兼容 DST，零外部时区库；
  - 现有 `quietNow(timeZone, at)` 改为基于上述函数（22/8 固定参数），供关闭策略时的按设备兼容路径使用。
- 控制面 API（登记进 `workspace-api-routes.ts`，沿用 CSRF + 同源校验）：
  - `GET` / `PUT /app/api/settings/quiet-policy`：校验 IANA `timeZone` 与 `0..23` 整数小时；`enabled` 由 1 变 0 时立即执行一次 flush（见 4.2）并 `rearmDeliveryAlarm()`；
  - `POST /app/api/threads/:threadId/rotate-session`、`POST /app/api/roles/:roleId/rotate-session`（`sh_web_request` 幂等，冲突返回 `409`）；
  - Thread 抽屉取消回看：优先复用现有 `/app/api/schedules` 路由族与 `routines.cancel()`，仅在缺少单条取消入口时新增。

### 4.2 三级路由与晨报折叠（`steward-notifications.ts`、`push.ts`）

- **分级判定**：导出纯函数 `classifyOutboundTier(row, parsed): "critical" | "quiet" | "silent"`：
  - `parsed.private === true` → `silent`；
  - `row.questionId !== null`，或 `row.id` 前缀在导出常量 `CRITICAL_OUTBOUND_PREFIXES` 中（候选：`proposalapproval:`、`prwatchapproval:`、`prstuck:`、`roleurgent:`，Stage 2 逐个枚举 producer 后定稿并加测试防漂移）→ `critical`；
  - 其余 → `quiet`。`urgency` 不参与判定。
- **投递（`deliverClaimed()` / `deliverMergedGroup()`）**：本地 `settleSent()` 不变；之后：
  - 策略开启且在窗口内：
    - `critical`：Push / webhook 分别受 `allowCriticalPush` / `allowCriticalWebhook` 控制，允许的那一路立即发，不允许的那一路暂存：`holdReason` 取 `'quiet_hours'`（两路都暂存）、`'quiet_hours:push'` 或 `'quiet_hours:webhook'`，`heldUntil = endMs`，flush 只补发被暂存的那一路；
    - `quiet`：不入 `sh_push_job`、不发 webhook，打 `holdReason = 'quiet_hours'`、`heldUntil = endMs`；
    - 安排单次 Alarm 于 `endMs`（幂等 schedule，id 可追踪、可取消）。
  - 策略关闭：行为与现状一致，`push.ts` 仍按设备 `quiet` 顺延，但一次顺延到该设备窗口结束。
  - `PushService.reconcile()` 增加 `AND o.holdReason IS NULL`。
- **Flush（Alarm 到达或策略被关闭）**：
  1. 取 `holdReason IS NOT NULL AND heldUntil <= now`（含 `'quiet_hours'`、`'quiet_hours:push'`、`'quiet_hours:webhook'` 三种取值；策略关闭时不看 `heldUntil`）；
  2. 丢弃（清标记、不外发）：提问已不再 `open` 的行；`threadId` 对应 `sh_thread.unread = 0` 的 `quiet` 行；
  3. `critical` 行逐条补发；
  4. 剩余 `quiet` 行 `>= 2` 且 `morningDigestEnabled = 1`：
     - Push：入队 1 个 `kind = 'digest'` 的 push job（id 形如 `quietdigest:<endMs>`，载荷不含正文，沿用现有规则）；
     - Webhook：新事件类型 `quiet_digest`，按 hook 的角色过滤分组，每个 hook 1 张卡，正文用 `sectionFromPayload()` + `mergeQuietOutbound()` 渲染后经 `sanitizeCardForExternalWebhook()`；
     - 不足 2 条或晨报关闭：逐条补发；
  5. 清 `holdReason` 与入队 push job 在同一 `tx()` 内；webhook 外发保持现有的至多一次语义；更新 `lastDigestFlushedAt`。
- **`push.ts`**：去掉 `+ 60 * 60_000` 顺延；`kind` 增加 `digest`，service worker 文案同步。

### 4.3 Web UI 增量（`apps/steward/ui/`）

- 严格遵守纯 `h()` DOM、零 HTML sink、中英 i18n 对称：
  - 设置页「免打扰与晨报」卡片（开关、时区、开始/结束小时、关键事项穿透 Push / webhook、晨报合并），开启后注明「将接管各设备的免打扰开关」；
  - Thread / Role 操作菜单「新开干净会话」（展示 `Gen N`，`409` 时提示「当前回合进行中」）；
  - Thread 抽屉展示待触发 follow-up 与「取消」按钮。

---

## 5. Stage 3：Deferred Action 与 Harness 减负

### 5.1 路由澄清卡 Deferred 执行（`llm/extension.ts`、`steward-card-actions.ts`）

- 新增 `DeferredRoutingActionSchema`：`kind: "start_worker" | "send_to_worker"` + 各自参数白名单；**不含** `threadId`、`workerId` 或任何绕过门禁的标志。
- `ask_user` 新增可选 `deferredAction`：
  - 仅当 `candidates` 非空、当前 run `kind = 'user'` 且 provenance 为已验证的 `user:` 消息时接受；
  - 入库前按直接调用该工具时的同一组 guard 预检（`draftOnly`、PR 替代、会话作用域、fan-out 限额）；
  - 写入 `sh_question.deferredActionJson`、`deferredExpiresAt = now + 30 * 60_000`；
  - 卡片在候选按钮上方展示一行动作摘要（如「选定后将在该事项派发：<任务摘要>」）。
- `handleAskCardAction()` 命中 `candidate && chosenThread` 时：
  1. 解析 `deferredActionJson`，校验 `deferredExpiresAt > now`、`!chosenThread.archived && !chosenThread.archiving`、ADR-0011 依赖门禁；`send_to_worker` 要求所选 Thread 恰有一个活跃 worker；
  2. 通过 → 调用 dispatcher 对应入口（`basis: "user_reply_to"`，provenance 为本次点击的 `msgId`；dispatcher 自身的门禁照常生效），写 `sh_timeline`、回复卡片，**直接 `return`，零 Steward LLM 调用**；
  3. 任一校验失败或无 `deferredActionJson` → 原逻辑 `submitUserMessage()`，系统注里说明 deferred 未执行的原因。

### 5.2 工具与 Prompt 减负（`llm/role-guard.ts`、`llm/extension.ts`）

- **工具**：只扩展 `exposedToolRemovalNames()` 的会话级规则（例如对仅承接自动触发的会话移除确定不可用的写工具），每条新增规则须对应一条 `guard` 中已存在的无条件拒绝。按 `runKind` / `draftOnly` 的逐回合过滤不做，继续由 `guard` 拦截。
- **`ROLE_PROMPT`**：删除与 `guard`、工具 `description` 重复的防御性细则；用 `llm/models.ts` 现有请求统计（`toolSchemaChars`、section 字符数）记录前后体量，`eval:memory` 与路由测试零退化为准，不预设削减比例。
- `owner-notices.ts` 不动（见 0.2）。

---

## 6. 验证门禁

| 阶段 | 必跑命令与重点断言 |
| :--- | :--- |
| **Stage 1** | `corepack pnpm -r typecheck` + `corepack pnpm --filter @isaac2ingrid/steward typecheck:node-host`；`workerd` 与 `STEWARD_TEST_RUNTIME=node` 双运行时：`077` 迁移幂等（重复执行、存量库升级）与 `ops-gates-manifest.test.ts`（`050–077`）；`handoff.test.ts`（`compactionCount >= 2` → `compaction_drift`、36h+ 且高占比或已压缩 → `stale_session`、轻度隔夜仍 `resume`、`lastEventAt` 为空时用 `createdAt`）；新增 `wake-lease.test.ts`（submit 连续抛错 15s/30s/60s 退避、第 4 次进 `dead` 且不阻塞后续唤醒、租约未过期时并发 drain 不重复提交、租约过期后重认领、`submit` 成功但 `markSubmitted` 前崩溃 → 重认领后同 `operationId` 重提不产生第二个 run、`ensureSessionModel` false 不计失败也不每秒重试、合并不进入持租约行）；`routines.test.ts`（`afterMinutes` 边界、单 Thread 3 条/全局 30 条、24h 链长、±5m 同 reason 去重、routine 回合 `routine:` 回退）；`thread-subtopics-api.test.ts` / `roles-runtime.test.ts`（open run 时 `409`、空闲轮换递增代际并注入新 seed、pending 唤醒 `targetSession` 被改写、自动触发条件、跨 `await` 轮换后 run 不落旧会话、根会话 `"1"` 永不自动轮换）；压缩计数用真实 pi 会话写入两条 `pi.compaction` 条目后断言：`piHarness.messages()` 只含 1 条、增量扫描计为 2 并触发轮换、二次检查只扫描游标之后的新条目 |
| **Stage 2** | `corepack pnpm -r test`（含 `STEWARD_TEST_RUNTIME=node`）；新增 `quiet-policy.test.ts`（跨午夜窗口 quiet 行暂存 Push 与 webhook、critical 按开关穿透/暂存、本地消息立即可见、`reconcile()` 不为暂存行补建 push job、窗口结束单次 Alarm 把 5 条折叠为 1 次 Push + 每 hook 1 张卡、夜间已读与已答提问被剔除、`private` 永不外发、中途关闭立即 flush、非法 `timeZone` 返回 `400`、策略关闭时按设备语义不变且只顺延一次、DST 切换日窗口边界）；`CRITICAL_OUTBOUND_PREFIXES` 与 producer 一致性测试；`node --check apps/steward/ui/*.js` + `test/ui-modules.test.ts` + `test/web-workspace.test.ts`；新 API 路由补齐 `ops-gates-manifest.test.ts` 契约 |
| **Stage 3** | 新增 `card-actions-deferred.test.ts`（点击带 deferred 的候选卡时 faux 模型调用次数 = 0 且 worker 入队、卡片含动作摘要、过期/归档/依赖阻塞/`send_to_worker` 无唯一 worker 时回退 `submitUserMessage`、非 `user` 回合拒收 `deferredAction`）；`role-guard` 会话级移除规则测试（每条新规则对应一条 guard 拒绝）；`eval:memory` 与 `eval:pr-intent:selftest` 零退化；记录 `ROLE_PROMPT` 前后请求体量；`pnpm verify:prod`（核对 `077`，需 owner 授权访问生产时才跑） |

形式化说明：`formal/README.md` 当前映射只覆盖 Connector 事件投递（`EventDelivery.tla`），不覆盖 `sh_wake` 租约与 outbound 暂存，本计划不修改该模型；`sh_wake` 状态转移以上述回归测试做穷举式覆盖（submit 结果 × 崩溃点 × 租约是否过期 × run 状态），如后续需要再按 `otto-formal-verify` 单独建模。

## 7. 明确非目标与后续扩展

- **不做**外部消息队列、Redis 或独立后台守护进程；全部调度与状态留在单文件 SQLite。
- **不做**开放式 `ask_user` 的 Deferred 化，也不放开任何跳过确认卡的自动写操作或自动 PR 合并。
- **不做**按 run kind 的逐回合工具集切换。
- **不触碰** `apps/connector/src/worker-manager.ts`、`packages/protocol`、`formal/EventDelivery.tla`，以及 `/网页`、`/加机器` 命令与其提示文案。
- **P2 后续扩展**：Stage 1–3 稳定后，可在 `sh_artifact` 上扩展机器可核验的跨日任务进度清单（Progress Artifact），与轮换 seed 衔接。
