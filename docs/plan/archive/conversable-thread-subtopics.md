# Otto Thread 升级为可对话子话题方案（v2）

状态：已实施 v2（2026-12-04，已完成 Stage 1–4 实施与审查闭环）。决策记录见
[ADR-0009](../../adr/0009-conversable-thread-subtopics.md)（accepted）。

参照对象：[`stablyai/orca`](https://github.com/stablyai/orca) 的 Bot 会话树（Home Chat + 子对话 +
Worker 挂接，`src/shared/bots/bot-chat-tree.ts`）与事项路由（`src/main/bots/bot-items-*`）。

## 0. v1 → v2 变更摘要

| v1 问题 | v2 处理 |
| :--- | :--- |
| 直接调用 pi-durable `Harness.createConversation()`，`piConversationId INTEGER` | 改用 `agents/harness/pi` 的 `piHarness.sessions.create()` + `submit(..., { session, operationId })`，列为 `piSessionId TEXT`。保留每会话 Lifecycle job（驱逐后 alarm 续跑）与 `operationId` 幂等 |
| 未提 `currentRunBinding()` / `pollRuns` / `stopTurn` 的单会话假设 | Stage 2 前置改造：所有 `pending / wait / abort` 显式带 session；run 绑定改为 `conversationId → session → run` |
| 未提 extension 闭包门禁状态是全局单例 | `dispatchedTarget` 等门禁状态按 `conversationId` 分区（Stage 2 第一项） |
| 作用域锁只锁子话题 | 增加“主对话写入已开会话 Thread”规则（转投或拒绝） |
| 只修订 ADR-0003 | ADR-0009 同时修订 ADR-0001 决策 1、ADR-0003 决策 1/3/5 与 `CONTEXT.md` 的 Thread 定义 |
| `sh_inbound(threadId)` 索引无效 | 回填 `routedThreadId` 时同步写 `sh_inbound.threadId` |
| 唤醒分流未处理 `sh_wake` 合并窗口 | 合并键加入目标会话 |
| 模型切换只配根会话 | 按会话 `setModel`，`model_busy` 按会话判断 |
| 旁路快问新建临时会话（无法删除） | 无工具单次模型调用，不创建 pi 会话 |
| 未提归档 | 归档先 abort 该会话并停止向其路由唤醒 |
| G6“休眠 Worker 不能直连续聊” | 撤回：`sendToWorker` 对 idle 已走 `prompt`，`session.js` 输入框仅在 busy/offline 时禁用。只保留侧边栏 Worker 树（纯 UI） |
| “显著节省 Token” | 改为“需实测”：每个子会话独立付系统提示 + 简报，且不共享提示缓存 |
| 验证计划缺 Node host / 并发 / 驱逐 | 见 §7 |

## 1. 现状断点（已核实）

| 编号 | 断点 | 证据 |
| :--- | :--- | :--- |
| G1 | 所有输入进同一根会话：跨 Thread 排队、上下文混杂、停止为全局 abort | `steward.ts` `submitUserMessage` → `piHarness.submit(text, { operationId })`（无 session）；`stopTurn` → `piHarness.session().abort()` |
| G2 | 快照只取全局最新 120 条消息，前端再按 Thread 过滤；老 Thread 可能显示为空 | `ledger-views.ts` `WORKSPACE_MESSAGES`；`ui/model.js` `messagesFor` |
| G3 | 无法显式新建 Thread 开聊，Thread 只能由派发/记账被动产生 | `workspace-api.ts` 无创建端点 |
| G4 | Thread 内细碎问答全量平铺在“全部消息” | `workspace.ts` `formatWorkspaceMessages` |
| G5 | 单路流式与全局 `busy` | `workspace-stream.ts`、`snapshot.busy` |
| G6 | 侧边栏无 Thread → Worker 树（Worker 藏在会话下拉中） | `ui/workspace.js` `renderSessionHeader` |

## 2. 分两期交付

- **第一期（Stage 1，无多会话）**：解决 G2、G3（仅创建，消息仍走根会话）、G4、G6。不碰 pi 会话模型，不需要 ADR-0009 被接受。
- **第二期（Stage 2–4，多会话）**：解决 G1、G5。前提是 ADR-0009 被接受。

## 3. 第一期：只读分页、Home 降噪、显式创建、Worker 树

### 3.1 迁移 `066_thread_pages_and_surface`

```sql
ALTER TABLE sh_thread ADD COLUMN kind TEXT NOT NULL DEFAULT 'matter';   -- 'matter' | 'topic'
ALTER TABLE sh_thread ADD COLUMN pinnedRepoId TEXT;
ALTER TABLE sh_outbound ADD COLUMN surfaceScope TEXT NOT NULL DEFAULT 'both'; -- 'both' | 'thread'
CREATE INDEX IF NOT EXISTS idx_sh_outbound_thread_page ON sh_outbound (threadId, createdAt DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sh_inbound_thread_page  ON sh_inbound  (threadId, receivedAt DESC, msgId DESC);
-- 历史回填：把已由 run 回填的归属写回 sh_inbound
UPDATE sh_inbound SET threadId = (
  SELECT r.routedThreadId FROM sh_run r WHERE r.operationId = 'user:' || sh_inbound.msgId
) WHERE threadId IS NULL AND EXISTS (
  SELECT 1 FROM sh_run r WHERE r.operationId = 'user:' || sh_inbound.msgId AND r.routedThreadId IS NOT NULL
);
```

并在 `recordRunDispatch` / `backfillRunThread` 回填 `sh_run.routedThreadId` 的同一处，同步
`UPDATE sh_inbound SET threadId = ? WHERE msgId = ? AND threadId IS NULL`，使 `sh_inbound.threadId`
成为可索引的归属列（`COALESCE` 查询保留作兜底）。

### 3.2 接口

| 接口 | 说明 |
| :--- | :--- |
| `GET /app/api/threads/:id/messages?before=<ts>:<id>&limit=50` | Thread 独立游标分页，返回 `hasOlder` |
| `GET /app/api/messages/page?mode=focused\|all&before=…` | `focused` 过滤 `surfaceScope='thread'` 并附 Thread 折叠计数（避开 `POST /app/api/messages` 的单方法路由契约） |
| `POST /app/api/threads` | `{ id, title, goal?, pinnedRepoId? }` 幂等（`sh_web_request`）创建 `kind='topic'`；首次派发后由归约器改为 `'matter'` |
| `PATCH /app/api/threads/:id` | 改标题/目标/默认仓库 |

`surfaceScope` 规则（在 `enqueueOutbound` 调用点决定，不由模型决定）：
- `reply:<operationId>` 且 run 带 `routedThreadId` 且为用户在该 Thread 视图中发出 → `'thread'`；
- 决策卡（question/consent/offline/offer/memory）、完成报告、失败通知、记账回执 → `'both'`；
- 其余维持 `'both'`。

### 3.3 前端

- 侧边栏顶部固定“主对话”，下列 Thread；Thread 行可展开 Worker 子行（复用快照 `thread.workers`，
  按 `workerRelation` 标注，`waiting_you`/`running` 高亮）。点 Worker 进入现有会话视图（`/app/threads/:id/workers/:wid`）。
- `state.threadPages: Map<threadId, { messages, hasOlder, loading }>`，进入 Thread 时补拉，上滑触顶续页。
- 主对话默认 `focused`，带“全量”切换；“+ 新建子话题”弹层。
- 草稿按 `'home' | threadId` 存。

## 4. 第二期前置改造（Stage 2a，单独 PR，行为不变）

目标：把“只有一个会话”的隐式假设全部显式化，此时仍只用根会话，测试应全绿。

1. **门禁状态按会话分区**：`buildStewardExtension` 中 `explicitFindThreadId / guardProvenance /
   dispatchedTarget / searchedOperationId / actionAttemptedOperationId / prWatchAttemptedOperationId /
   prAlternativeAttemptedOperationId` 改为 `Map<conversationId, GuardState>`；`syncRunScope` 接收
   `api.conversationId`。
2. **run 绑定按会话**：`sh_run` 增加 `piSessionId TEXT`（迁移 `067`，存量填 `'1'`）。
   `currentRunBinding(conversationId)`：先查该 session 的 `pending({ session })` 中 running 项，再退回该
   session 的最早 open run；不再跨会话取 `openRows()[0]`。`markRunNotified`、`backfillRunThread`、
   `recordRunDispatch` 全部改为带 conversationId 调用。
3. **轮询与停止按会话**：`pollRuns` 按 `piSessionId` 分组调用 `pending({ session })` / `wait(op, { session })`；
   `not_found` 重提带 `session`。`stopTurn({ id, threadId? })` 只处理对应 session 的 open run，并调用
   `piHarness.session(sessionId).abort()`。
4. **conversationId ↔ PiSessionId 映射**：钩子拿到的 `api.conversationId` 是数字，PiHarness 用字符串
   （根为 `"1"`）。在 DO 内维护一张只读映射（以 `sessions.list()` 与 `sh_thread.piSessionId` 为准），并为
   映射编写单测，不在代码中假设二者格式相同。

## 5. 第二期：多会话（Stage 2b）

### 5.1 迁移 `068_thread_sessions`

```sql
ALTER TABLE sh_thread ADD COLUMN piSessionId TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_thread_pi_session ON sh_thread (piSessionId) WHERE piSessionId IS NOT NULL;
ALTER TABLE sh_wake ADD COLUMN targetSession TEXT NOT NULL DEFAULT '1';
```

### 5.2 会话生命周期

- **创建**：Thread 视图中第一条用户消息到达时，`piHarness.sessions.create()`（复制根会话配置），在同一
  `transactionSync` 中写 `sh_thread.piSessionId`；首条输入前置该 Thread 的 goal / summary / 最近报告摘要。
  并发创建以唯一索引兜底：插入冲突时丢弃新会话 ID，使用已写入的那个。
- **提交**：`piHarness.submit(text, { session, operationId, whenBusy: "followUp" })`。
- **模型**：`ensureSessionModel(sessionId)` 按 `(sessionId, signature)` 缓存，调用 `session.setModel`；
  `model_busy` 只看被切换的会话是否 busy（全局切换时对忙碌会话延迟到其下一轮）。
- **归档**：`archiveThread` 先 `session(sid).abort()`、把该会话的 open run 记为 `cancelled`，再执行现有清理；
  归档 Thread 的唤醒回落到根会话。
- **不删除会话**：PiSessions 无删除接口；会话数量 = 开过对话的 Thread 数，可接受。

### 5.3 写入作用域规则

| 发起方 | 目标 Thread 状态 | 写工具行为 |
| :--- | :--- | :--- |
| 子话题会话（绑定 T） | T | 允许；`threadId` 缺省自动填 T |
| 子话题会话（绑定 T） | 其他 Thread U | 拒绝，提示回主对话或进入 U |
| 主对话 | U 无独立会话 | 允许（现状） |
| 主对话 | U 有独立会话 | 拒绝写操作；提供 `relay_to_thread(threadId, text)` 工具把指令作为一条带来源标记的输入投递进 U 的会话队列 |

读工具不受限。规则在 `beforeTool` 实施，绑定关系来自 §4.4 映射，不信任模型参数。

### 5.4 唤醒分流

- `sh_wake` 合并键加入 `targetSession`：只有同一目标会话的事件才合并。
- 单 Thread 事件（report / settled / question / gate / followup）且该 Thread 有 `piSessionId` → 目标为该会话；
  其余（例行任务、多 Thread 合并事件、无会话 Thread）→ 根会话。
- `autoHops` 熔断仍按 Thread 计数，不受会话影响。

### 5.5 聚焦简报

子话题会话的 `otto-situation` section：当前 Thread 全量（goal/summary/workers/最近 15 条时间线/项目笔记）+
其余 Thread 一行计数。驻留层记忆照常注入。成本影响以第二期上线前的对照测量为准（每会话独立系统提示、
不共享提示缓存）。

### 5.6 流式与忙碌态（Stage 3）

- `WorkspaceStream` 改为 `Map<sessionId, stream>`，仅为有观众的会话持有；帧为
  `{ t: "stream", scope: "home" | threadId, text }`。
- 快照 `busy` 保留（兼容），新增 `busyScopes: string[]`。
- 前端 `state.liveByScope`；停止按钮带当前 scope。

## 6. 旁路快问（Stage 4）

- `POST /app/api/side-ask { id, threadId, question }`，输入框 `/btw <问题>` 触发（解析器与 `/停止` 同处）。
- 实现：用当前全局模型配置做一次**无工具**的 pi-ai 调用，上下文为该 Thread 的只读简报 + 问题；不创建
  pi 会话、不写 `sh_run`，计入预算（走 `ledger.budget.observe` 的同一路径，需单独确认可行）。
- 结果作为 `surfaceScope='thread'`、带“旁路”标记的 outbound 行保存，不进入任何会话上下文。

## 7. 验证矩阵

依据 `AGENTS.md`“Autonomous verification selection”：

| 阶段 | 必跑 | 新增测试 |
| :--- | :--- | :--- |
| Stage 1 | `corepack pnpm -r typecheck`、steward 测试、`node --check apps/steward/ui/*.js`、`test/ui-modules.test.ts`、`test/web-workspace.test.ts` | 分页游标边界；120 条外的老 Thread 可加载；`surfaceScope` 落点；inbound 回填 |
| Stage 2a | 上述 + `typecheck:node-host` + `STEWARD_TEST_RUNTIME=node` | 行为不变回归；门禁状态按 conversationId 隔离的单测 |
| Stage 2b | 上述 + verify-otto 对话部分 | 两会话交错调工具时“一轮一目标”仍成立；主对话写有会话 Thread 被拦；局部停止不影响其他会话；DO 驱逐后子会话由 Lifecycle job 续跑；`not_found` 重提进入正确会话；唤醒按会话合并；预算为全部会话之和；归档中止会话 |
| Stage 3/4 | 上述 + Playwright 工作台冒烟 | 多 scope 流式互不干扰；旁路快问不写会话上下文 |

**TLC**：`formal/EventDelivery.tla` 只建模 connector → steward 事件投递（持久化、ack、重放、超大事件）。
本方案不改该链路，改的是投递之后的唤醒路由与回合调度，不在模型覆盖范围内，因此不运行 TLC；若实施中触及
`event_inbox` / `worker_ack` / `event_gap` 处理顺序，则按 `formal/README.md` 重新评估。

## 8. 已定取舍

1. 主对话默认聚合降噪，可切全量。
2. 有独立会话的 Thread，其单 Thread 唤醒进入该会话。
3. 旁路快问留 UI 记录、不进上下文。

## 9. 开放问题

- `api.conversationId`（数字）与 `PiSessionId`（字符串）的对应是否稳定公开——Stage 2a 先写探测测试确认，
  若无公开映射，改用 `piHarness.sessions.list()` 加会话创建时记录。
- 旁路快问的计费能否接入现有 `budget.observe`（其输入来自 Harness 的 `pi.usage`）；不能则需要单独记账。
- Owner API `/api/messages` 是否增加 `threadId` 参数（建议第二期一并加，保持“两个视图同一通道”）。
