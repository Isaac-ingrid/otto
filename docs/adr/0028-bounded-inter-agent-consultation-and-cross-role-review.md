# ADR-0028: Bounded Inter-Agent Consultation & Cross-Role Review

Status: Accepted (2026-12-28; implemented and verified across steward workerd & node)
Wave: Wave 3 (P1)
Prerequisites: [ADR-0010](0010-resident-roles.md)、[ADR-0013](0013-bounded-role-fanout.md)、[ADR-0016](0016-cross-engine-in-place-handoff.md)（写谱系 `lineageEnginesJson`）、[ADR-0022](0022-owner-takeover.md)（接管冻结）
Related / Supersedes: 扩展 [committee.ts](../../apps/steward/src/committee.ts)（`advisor_consult`）与 [steward-roles-runtime.ts](../../apps/steward/src/steward-roles-runtime.ts)（`handoffBetweenRoles`）；复用 [ADR-0026](0026-verified-team-council-and-living-playbook.md) Part A 的证据清单与盲审隔离原则；严格隔离于 [ADR-0029](0029-external-delegation-scoped-bots-and-slack-loop.md) 的外部 Bot 身份体系
Planned migration: `088_bounded_consultation_and_review`（新增根预算表 `sh_consult_root` 与受限协作请求表 `sh_consult_request`）

---

## Context

在真实跨仓与跨分工工程中（例如前端与后端 Worker 并行实现接口契约、或发布岗位向测试岗位确认候选版本阻断），如果执行者与岗位之间完全无法结构化交换事实，Owner 就会被迫充当“人肉复制粘贴传话筒”。

同时，[产品宪章](../product-charter.md) 与 [orca-deep-dive-2026.md](../research/orca-deep-dive-2026.md)（主题 7.1）明确指出了自由多 Bot 群聊的三大灾难：跨会话上下文磨损与过度防御叠加、扇出死循环烧爆额度、以及间接信息污染摧毁盲审独立性。此外，源码核对还发现两个具体工程耦合点：

1. **现有内部 Thread Wake 路由会弹回当前单写者**：`apps/steward/src/roles-routing.ts:386–420` 对非自动内部 Thread Wake 会强行按 `Thread 专属 piSessionId → 当前 ownerRoleId → Home` 重解析目标；若跨 Role 咨询复用普通 Thread Wake，请求会弹回给发起岗位自己。
2. **仅靠 `MAX_AUTO_HOPS = 8` 无法约束扇出总量**：深度有限不代表宽度、总量与成本有限（例如 1 个 Agent 并发问 5 个，各再问 5 个，2 跳即可扇出爆炸）。

本 ADR 将内部 Agent 与跨 Role 交流严格定位为**跨执行边界的结构化信息交换协议**——内层单仓紧耦合施工继续留在单一强 Harness 内部闭环完成，Otto 仅承接真正跨边界的受限信息查询、契约澄清与版本绑定复核。

---

## Decisions

### D1. 核心公理：信息可以流动，权力绝不随信息自动流动

1. **动作分类红线**：允许结构化的**事实询问、证据传递、契约澄清与独立复核**；**绝对禁止**任何 Agent 或岗位通过发送一条消息让接收方获得此前没有的写权限、审批权或额外仓库读取权。
2. **五重交集范围约束**：单次请求允许分享和读取的信息，严格受以下五项的交集限制——① 原始 Owner 授权；② 当前请求目的；③ 来源方允许分享范围；④ 接收方允许读取范围；⑤ 当前仓库、机器与工作现场态。**同一 Thread、同一 Project 或同一 Owner 均不自动授予跨仓库/跨机器的内部资料读取权**（只读阻止写入，却不能阻止信息泄露）。
3. **V1 拓扑上限**：一次请求对应唯一明确接收方；默认一问一答，接收方**禁止继续递归转问**其他 Agent 或外部 Bot。

### D2. 产物优先查找顺序（最好的协作甚至不唤醒第二个模型）

当执行者发起事实询问或契约澄清时，Steward 按以下严格顺序尝试满足：

```text
1. 已有可信版本化产物（Blueprint / Schema / 诊断单 / 测试产物）
       ↓ 找不到
2. 授权范围内的确定性账本/状态查询（零 LLM）
       ↓ 找不到
3. 已有相关执行者的 1 对 1 受限澄清（受预算约束）
       ↓ 找不到
4. 新的受控只读会诊（复用既有只读边界）
       ↓ 仍涉及范围扩大或价值取舍
5. 升级为方案变更 / 决策卡交给 Owner
```

- 任何返回均须区分生命周期（`status`）与六态业务结果（`resultKind: answered | insufficient_evidence | conflict | out_of_scope | unavailable | expired`），避免二元成功/失败诱导模型编造看似完整的答案。

### D3. 严分跨 Role 三态：`Consult` / `Review` / `Handoff`

| 协作语义 | 是否移交 Thread 负责权 | 是否强制绑定 `subjectRevision` | 路由与写权限 |
| :--- | :--- | :--- | :--- |
| **`Consult`**（专业咨询） | 否（原岗位继续负责） | 涉及具体代码/产物事实时必须 | 独立接收方路由，**不授予**原 Thread 写入权 |
| **`Review`**（版本绑定复核） | 否 | **强制必须**（回执绑定 `subjectRevision` + `resultArtifactId`） | 独立接收方路由，**不授予**原 Thread 写入权 |
| **`Handoff`**（移交责任） | 是（复用 `steward-roles-runtime.ts:262` `handoffBetweenRoles`） | 沿用既有交接规则 | 显式转移 `ownerRoleId` |

- **独立接收方路由**：为 `Consult / Review` 定义独立目标路由载荷，绕开 `roles-routing.ts:386–420` 的单写者重解析，确保请求精准抵达目标岗位而不弹回发起者。
- **版本绑定不可挪用**：Commit A 的 `Review` 回执严禁被后续 Commit B 复用或宣称为已通过复核。

### D4. 随 `rootRequestId` 原子继承的五维硬预算

在现有 `MAX_AUTO_HOPS = 8` 之上，对同一 `rootRequestId` 强制实施五维预算 + 根累计复核轮次上限：

- **深度（`depth`）**：嵌套转交层数上限（V1 默认禁止接收方再转发）；
- **并发宽度（`activeRequests`）**：同一根委托允许同时在途的请求上限；
- **总量（`usedRequests`）**：整项原始委托累计允许发起的请求总数；
- **复核轮次（`usedReviewRounds`）**：防止“改完再审、审完再改”无限乒乓；
- **成本与寿命（`reservedCost / settledCost / expiresAt`）**：在**同一 SQLite 事务内**原子完成请求去重、五维预算核查、保守上限预留与请求落库（绝不允许先启动模型再扣预算）；**同时在每条 `sh_consult_request` 上持久化单次预留金额 `reservedCost`、实际结算金额 `settledCost`、执行幂等键 `executionIdempotencyKey`、费用结算状态 `costSettlementState` 与费用凭证引用 `costReceiptRef`**，确保并发不同金额请求在任意崩点都能从单请求明细精确对账根累计值；成本无法可靠估算时按保守上限预留或拒绝自主付费动作；已派发但费用结果未知（`unknown_held`）时继续保留该请求预留额度，**严禁自动退款或再次派发**；换模型、换岗位、换 Thread 或重试均不得重置根预算；重复结算绝不重复释放额度。

### D5. 防间接污染的独立盲审通道 & `Status never wakes`

1. **盲审独立输入白名单**：复用 [ADR-0026](0026-verified-team-council-and-living-playbook.md) 证据清单与 [ADR-0016](0016-cross-engine-in-place-handoff.md) 写谱系，物理阻断全部四条间接污染路径：
   - `作者 → 顾问 → 共享摘要 → 盲审员`
   - `作者 → 岗位私有记忆 → 盲审员`
   - `作者 → 空闲智能整理简报 → 盲审员`
   - `作者 → Playbook 学习候选 → 当次盲审员`
   严格独立验收仍须使用隔离只读 Worker；高质量的普通 `Consult` 结论绝不可自动标称为独立验收。
2. **`Status never wakes` 与迟到回执拦截**：过程状态流仅进入 `Activity` 与账本提供可见性，绝不触发模型唤醒消耗 Token；仅在出现新阻塞问题、有效最终结论或需重判事实时才可触发有界 Wake。迟到结果必须核对 `rootRequestId`、`requestId`、`subjectRevision`、当前工作态与 `expiresAt`——对已取消、已人工接管（ADR-0022）、已过期或版本已变更的目标仅记历史，**绝不重新唤醒施工**。

---

## Data contracts

### Steward 迁移 `088_bounded_consultation_and_review`（拟议）

```sql
CREATE TABLE sh_consult_root (
  rootRequestId TEXT PRIMARY KEY,
  threadId TEXT NOT NULL,
  originRef TEXT NOT NULL,
  policySnapshotJson TEXT NOT NULL,
  usedRequests INTEGER NOT NULL DEFAULT 0,
  activeRequests INTEGER NOT NULL DEFAULT 0,
  usedReviewRounds INTEGER NOT NULL DEFAULT 0,
  reservedCost REAL NOT NULL DEFAULT 0,
  settledCost REAL NOT NULL DEFAULT 0,
  expiresAt INTEGER NOT NULL,
  stoppedAt INTEGER
);

CREATE TABLE sh_consult_request (
  requestId TEXT PRIMARY KEY,
  rootRequestId TEXT NOT NULL,
  parentRequestId TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('fact_query', 'contract_clarify', 'reproduce', 'consult', 'review')),
  sourceKind TEXT NOT NULL CHECK (sourceKind IN ('worker', 'role', 'steward')),
  sourceId TEXT NOT NULL,
  targetKind TEXT NOT NULL CHECK (targetKind IN ('artifact', 'worker', 'role', 'readonly_worker')),
  targetId TEXT NOT NULL,
  subjectRevision TEXT,
  scopeSnapshotJson TEXT NOT NULL,
  evidenceRefsJson TEXT,
  depth INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'settled', 'cancelled', 'expired')),
  /** 单次请求保守预留金额、实际结算金额与费用恢复状态，支撑崩溃后精确对账 */
  reservedCost REAL NOT NULL DEFAULT 0,
  settledCost REAL,
  executionIdempotencyKey TEXT NOT NULL UNIQUE,
  costSettlementState TEXT NOT NULL CHECK (
    costSettlementState IN ('reserved', 'settled', 'released', 'unknown_held')
  ),
  costReceiptRef TEXT,
  resultKind TEXT CHECK (
    resultKind IS NULL OR resultKind IN (
      'answered', 'insufficient_evidence', 'conflict', 'out_of_scope', 'unavailable', 'expired'
    )
  ),
  resultArtifactId TEXT,
  createdAt INTEGER NOT NULL,
  settledAt INTEGER
);

CREATE INDEX idx_consult_request_root
  ON sh_consult_request(rootRequestId, status);
```

---

## Authorization and provenance

- **仅限内部主体**：本 ADR 的 `sh_consult_request` 仅服务于 Otto 内部已授权 Worker、Resident Role 与 Steward；任何外部 Bot 均不得直接假冒内部主体进入本协议（外部主体归 [ADR-0029](0029-external-delegation-scoped-bots-and-slack-loop.md) Part B 独立授权）。
- **无权扩大范围**：若澄清回复指出需要新增数据库字段、修改未授权仓库或改动 Owner 已确认约束，结果必须以 `conflict / out_of_scope` 返回并升级为 Owner 决策卡，绝不直接派生写任务。

---

## State transitions and recovery

- **原子预留、单请求明细对账与未知费用保护**：同一 `requestId` 重放返回既有行，不重复扣减预算；每条请求均记录精确 `reservedCost / settledCost / executionIdempotencyKey / costSettlementState / costReceiptRef`。
  - 崩溃发生在派发离境前（确认未启动任何下游执行）或单请求被明确未执行取消时，仅释放该请求自身的 `reservedCost` 并置 `costSettlementState = 'released'`；
  - 崩溃发生在**已派发下游执行之后、结果或用量回执返回之前**时，仅凭 `status = 'running'` 无法判定是否已产生模型消费，恢复逻辑必须将其标记为 `costSettlementState = 'unknown_held'`，**继续扣留该请求的 `reservedCost` 不自动退款、也不自动重复派发**，直至收到带 `costReceiptRef` 的确切结算回执；
  - 乱序结算或重复结算按请求级 CAS 守卫执行，绝不双倍释放 `activeRequests` 或 `reservedCost`，且根表累计值始终可由单请求明细精确核算。
- **统一急停联动**：Owner 取消 Thread、停止 Fan-out 或触发 ADR-0022 人工接管时，立即写入 `sh_consult_root.stoppedAt` 并级联取消在途 `pending / running` 请求，迟到回复全部落入历史不唤醒。

---

## Non-Goals

- 不建设基于自然语言 `@mention` 驱动的自由多 Bot 群聊执行引擎。
- 不鼓励把单一强 Harness 内部可一气呵成完成的单仓开发拆成多个独立 Agent 互聊。
- 不在本 ADR 中处理外部 Bot 或 Slack 入站身份（见 ADR-0029）。

---

## Implementation scope

- **Steward**：`apps/steward/src/schema.ts`（`088`）、`apps/steward/src/committee.ts`、`apps/steward/src/dispatch.ts`、`apps/steward/src/dispatch-dep-gate.ts`、`apps/steward/src/roles-routing.ts`（独立 Consult/Review 目标路由）、`apps/steward/src/steward-roles-runtime.ts`、`apps/steward/src/ledger-events.ts`、`apps/steward/src/steward.ts`、`apps/steward/src/llm/role-guard.ts`。
- **协议**：若新增 Connector 侧受限查询载荷，同步校验 `packages/protocol/src/messages.ts` 与可选 capability。

---

## Compatibility and rollout

- 现有 `advisor_consult` 与 `handoffBetweenRoles` 保持向后兼容，逐步统一挂接到 `sh_consult_root` 预算与 `Status never wakes` 规则下。
- 普通用户无需配置复杂协作拓扑；当同一已批准计划内存在多仓/多腿施工或跨岗位复核时按需自动生效。

---

## Verification

1. **并发抢额度原子性**：两个并发请求竞争 `sh_consult_root` 的最后一个 `usedRequests` / `activeRequests` 名额，严格仅 1 个成功，另一个原子拒绝。
2. **崩溃、单请求取消与预算精确恢复**：覆盖以下五个故障与竞态场景——① 两个并发请求分别预留不同金额后中途崩溃；② 仅取消其中一条请求验证只释放其自身 `reservedCost`；③ 已派发下游执行但尚未确认回执时崩溃，验证转入 `unknown_held` 继续保留额度、不自动退款且不二次派发；④ 多个请求乱序结算与重复结算重放；⑤ 费用结果未知时的崩溃恢复与根表核算——验证不重复派工、不重复计费、不双倍释放 `activeRequests` / `reservedCost`。
3. **循环与跨边界防护**：验证 `A → B → A`、跨 Thread 重置预算、接收方递归转发、多轮改审乒乓、以及同 Project 未授权跨仓读取全部被阻断。
4. **版本绑定与路由正确性**：验证 Commit A 的 `Review` 回执不可用于 Commit B；当原负责人、Reviewer 与 Thread 独立会话并存时，Consult/Review 精准路由至 Reviewer 且不授予原 Thread 写入权。
5. **盲审四条间接污染路径全阻断**：在作者报告、顾问摘要、岗位私有记忆、空闲智能整理简报与 **Playbook 学习候选（`sh_role_playbook_entry` `proposed` 候选）** 中分别埋入特定标记，验证隔离盲审通道输入中全部零出现。
6. **`Status never wakes` 与迟到回执**：注入高频状态更新事件，验证额外模型 Wake 数为 `0`；对已取消/接管/过期的请求投递迟到回复，验证仅入历史且零恢复施工。
7. **TLA+ 边界**：因修改 `ledger-events.ts` 新增协作事件归约与重放逻辑，**高概率触及**事件交付路径，实施时须运行 `node scripts/verification/run-tla.mjs`（含 `EventDelivery.cfg`、`AckBeforePersist.cfg`、`PoisonEvent.cfg`）及完整实现回归（同时注意 TLC 现有模型不替代五维预算与跨 Role 状态机的专门测试）。

---

## Consequences

- 在坚决避免多 Bot 群聊灾难的同时，真正消灭跨仓接口对齐与跨岗位复核中的“人肉复制粘贴传话税”。
- 严格的五维根预算与盲审独立输入通道增加了少量账本与路由代码，但换来可控的费用天花板、可审计的证据链与不可穿透的权限边界。
