# ADR-0025: Durable Thread Constraints, Phase Rollover & Idle Context Maintenance

Status: Accepted (2026-12-28; implemented and verified across connector, steward workerd & node, and Chromium Playwright)
Wave: Wave 2 (P1 · Wave 2 共享事实基础)
Prerequisites: [ADR-0009](0009-conversable-thread-subtopics.md)、[ADR-0015](0015-always-on-governance-and-quiet-routing.md)（安全会话轮换与 `decideContinuation`）、[ADR-0016](0016-cross-engine-in-place-handoff.md)（L1 Checkpoint 采集）、[ADR-0022](0022-owner-takeover.md)（接管冻结）
Related / Supersedes: 扩展 [ADR-0015](0015-always-on-governance-and-quiet-routing.md) 会话种子与接续维护；承接 [ADR-0024](0024-activity-surface-diff-review-and-decision-economy.md) 的 `doneMeans` 投影；为 [ADR-0026](0026-verified-team-council-and-living-playbook.md)、[ADR-0027](0027-intent-watches-and-look-around-inspection.md)、[ADR-0028](0028-bounded-inter-agent-consultation-and-cross-role-review.md) 与 [ADR-0029](0029-external-delegation-scoped-bots-and-slack-loop.md) 提供可追溯、可撤销的跨代际约束基座
Planned migration: `085_thread_constraints_and_continuation`（Connector 本地检查点持久化演进归本地 `store.ts` 独立升级，不占用 Steward 迁移号）

---

## Context

Otto 在 [ADR-0015](0015-always-on-governance-and-quiet-routing.md) 已实现多日会话代际轮换与 `decideContinuation()` 漂移保护，但核对源码后仍存在三个深层缺口，导致长周期事项在跨天、换窗或主动压缩上下文时存在丢失核心意图的风险：

1. **会话种子截断可能丢掉早期硬约束**：`apps/steward/src/steward-subtopics.ts` 的 `buildThreadSessionSeed()` 对目标、摘要、未决问题与时间线均设有字符上限和整体 `2,000` 字截断；一项上周由 Owner 亲口确认的“本轮不可修改认证协议”完全可能在多轮摘要后被压没或截断，违背 [产品宪章](../product-charter.md) “记住昨天的你”的根基。
2. **缺少主动且受控的空闲上下文维护选项**：当前只有“下次提交或派工时被动轮换”；用户希望拥有“空闲时整理上下文”的可控选项，但盲目在空闲期调用大模型压缩或抢先切换 `piSessionId`，既可能撞上 Prompt Cache 失效后的全价重算悬崖，又会在期间发生 PR/Worker/多端变更时造成提前生成的种子过期及并发竞争。
3. **跨代际遗忘一致性**：一旦引入空闲接续简报和本地检查点预采集，必须保证已被 Owner 删除/遗忘的敏感或过时内容绝不会通过旧简报或旧检查点“僵尸复活”。

本 ADR 将“空闲压缩”重新定义为**三层上下文保真 + 里程碑/两阶段安全接续维护**，优先于任何提高主动压缩频率的功能落地。

---

## Decisions

### D1. 三层上下文保真模型（先定“什么绝不能靠摘要幸存”）

| 层级 | 内容范围 | 存储与保真规则 |
| :--- | :--- | :--- |
| **第一层 · 会话外长期保真事实** | Owner 明确确认的目标（`goal`）、验收条件（`acceptance`）、不可碰边界（`boundary`）、已决取舍（`decision`）及授权边界 | 独立存入 `sh_thread_constraint`（会话之外）；按 `constraintRevision` 版本化；**注入预算最高优先级**，绝不依赖 LLM 摘要幸存；权限类边界继续由确定性代码强制执行 |
| **第二层 · 可重新整理的工作认识** | 已尝试路径、已排除死路、当前假设、阻塞原因、带来源的已验证结论与自述区分 | 存入版本化 `sh_continuation_brief`，支持确定性聚合或用户显式授权的受控模型整理；严禁与盲审独立输入混用 |
| **第三层 · 按需回查原始过程** | 完整对话、工具调用、失败日志与历史 Worker 会话记录 | 默认不全部注入下次上下文，按既有留存与隐私策略按需检索 |

- **来源不可伪造**：只有 Owner 明确确认才能写入或变更具约束力的 `sh_thread_constraint`；模型推测、外部摘要、Slack 消息、Worker 报告或 Role 建议只能作为待确认候选。升级时，[ADR-0024](0024-activity-surface-diff-review-and-decision-economy.md) 的历史自由文本 `doneMeans` 不得自动升格为已确认约束；之后已批准的验收约束同事务投影至展示字段，杜绝双写竞争。
- **预算不足 Fail-Closed**：生成会话种子或接续简报时，活跃硬约束优先获得保真预算；若有效约束总量超出常规注入预算，系统必须明确要求按需读取、提示 Owner 整理归并或暂停依赖该约束的写派发，**绝不悄悄省略任何一条活跃硬约束**。

### D2. 区分「解除约束」与「遗忘正文」，杜绝借整理复活

- **解除约束（`superseded`）**：标记为历史版本并指向替代项，保留审计链但不再作为现行约束注入；
- **遗忘正文（`removed`）**：允许按遗忘语义清除 `body` 原文，仅保留必要的非正文失效记录（含关联来源引用与失效纪元）与递增 `constraintRevision`，**绝不通过保留完整敏感原文来实现防复活**；
- **全链路级联失效与派生源过滤**：任一约束被 `superseded` 或 `removed` 时，立即递增 `sh_thread.constraintRevision`（以及涉及该 Thread 的 Role 依赖集合版本），使所有基于旧版本的 `sh_continuation_brief`、缓存与待注入种子立即失效。同时，针对 `steward-subtopics.ts:54–74` 与 `steward-roles-runtime.ts:46–56` 重新组装上下文时会读取的 `thread.summary`、历史 Worker 报告摘录、时间线与检索派生内容，必须执行**遗忘过滤与派生清理规则**（按被遗忘约束的失效记录与来源引用对历史摘要/报告摘录/时间线及检索索引执行脱敏剔除或强制基于最新事实重算，绝不允许重新生成的简报从旧摘要或历史报告中把已遗忘正文重新带回）。对已经进入活跃外部 Agent 进程上下文的文本，诚实说明无法物理擦除，标记其失效并建议必要时开启新会话。

### D3. 阶段里程碑换窗 + 两阶段空闲接续准备（不抢先切换 `piSessionId`）

1. **两阶段维护协议**：
   - **空闲阶段（Prepare only）**：当 Thread / Role 进入空闲且无在途 `open run` 时，后台仅读取已结算记录，生成带完整版本戳（`sessionGeneration / sourceCursor / constraintRevision / dependencyManifestJson / dependencyDigest / sourceRevision / policyRevision`）的 `sh_continuation_brief`，**绝不在空闲期抢先切换 `sh_thread.piSessionId` 或 `sh_resident_role.piSessionId`**；其中 Role 简报（鉴于 `steward-roles-runtime.ts:46–56` 会读取多个归属 Thread）必须在 `dependencyManifestJson` 中记录完整依赖的 Thread 成员列表及每个 Thread 的 `constraintRevision / sourceCursor` 确定性摘要 `dependencyDigest`，成员增删或任一成员约束变更均令 Role 简报失效；
   - **续接阶段（Validate & Commit）**：下次用户回归或事件真正需要提交时，核对上述全部版本戳（含 Role 多 Thread `dependencyDigest`）、活跃 Worker、未决问题与依赖状态；仍有效则直接复用简报，已漂移则增量补齐或重算，并严格复用 [ADR-0015](0015-always-on-governance-and-quiet-routing.md) 的安全轮换路径（含 `open run` 拒换、pending wake 重定向与提交前二次会话复核）。异步准备结果绝不覆盖更晚到达的用户输入。
2. **里程碑主动换窗建议**：当一个明确阶段完成（如子目标验收通过、PR 合并、重要方案拍板）时，系统将成果沉淀进第一/二层事实，并在合适时机触发干净换窗条件（不在活跃事务或施工中途强切）。

### D4. Connector 空闲回收前顺手采集本地 L1 Checkpoint（不强行唤醒已休眠 CLI）

- 复用 `apps/connector/src/worker-manager.ts` 既有的 10 分钟空闲回收窗口（`DEFAULT_IDLE_RECLAIM_MS`）与 `worker-checkpoint.ts`：在确认 Worker 处于可回收空闲态且未受人工接管/活跃门禁占用时，在严格时间与体积上限内采集脱敏 L1 Checkpoint（仓库、分支、HEAD、工作树态、改动文件与验证引用）并绑定原执行者、工作现场与 **Steward 签发的失效版本（`threadId`、`constraintRevision` / 遗忘纪元）**。
- **离线 Connector 跨端失效核验（Fail-Closed）**：Connector 离线期间若 Owner 在 Steward 执行了约束修改或遗忘，离线端本地留存的旧 L1 Checkpoint 在重连或续接时必须先向 Steward 核实其绑定的 `constraintRevision` / 失效版本；**版本落后或无法核实当前版本时一律禁止注入旧检查点内容**。
- 采集失败绝不阻塞正常进程回收；**绝不为了压缩上下文而重新拉起已回收的外部 CLI 进程消耗额度**。
- 将「空闲时准备简报」与「下次优先用新会话轻量接续」解耦为独立偏好；下次续接前须重新核对工作现场是否变化，若现场已变则旧简报仅作历史参考，关键现场无法确认时拒绝凭过期摘要继续高风险写任务。

### D5. 三档直白用户选项与付费整理经济护栏

在设置中提供三档直白语言策略（不称“关闭压缩”，避免误导外部 CLI 自压缩或既有安全轮换被禁用）：

| 策略选项 | 行为说明 | 额外模型消耗 |
| :--- | :--- | :--- |
| **仅按需整理** | 保持 ADR-0015 既有必要轮换与常规续接 | `0` |
| **空闲时准备接续（推荐默认）** | 零模型增量整理账本事实与本地指针简报，预备下次接续 | `0`（仅本地计算与存储） |
| **空闲时智能整理（实验性，显式开启）** | 在明确预算上限内用模型精炼复杂第二层工作认识 | 可能额外计费或耗额度 |

付费智能整理必须满足全部护栏：归档/放弃/低续接概率事项默认不触发；设置单次与每日硬预算上限；有效输入未变化不重复整理；不写死供应商 Prompt Cache TTL、无真实测量数据时不宣传“必然省钱”（以 `预期续接概率 × 预计节省输入 − 整理成本 − 重载证据成本` 为评估依据）；用户回归时后台整理立即让路；失败不无限重试；严禁将整理材料混入盲审通道，不延长敏感原文留存期。

---

## Data contracts

### Steward 迁移 `085_thread_constraints_and_continuation`（拟议）

```sql
ALTER TABLE sh_thread ADD COLUMN constraintRevision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE sh_thread_constraint (
  constraintId TEXT PRIMARY KEY,
  threadId TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('goal', 'acceptance', 'boundary', 'decision')),
  revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'removed')),
  body TEXT,
  sourceRef TEXT NOT NULL,
  approvedBy TEXT NOT NULL,
  approvedAt INTEGER NOT NULL,
  supersedesId TEXT,
  removedAt INTEGER
);

CREATE INDEX idx_thread_constraint_active
  ON sh_thread_constraint(threadId, status, kind);

CREATE TABLE sh_continuation_brief (
  scopeKind TEXT NOT NULL CHECK (scopeKind IN ('thread', 'role')),
  scopeId TEXT NOT NULL,
  sessionGeneration INTEGER NOT NULL,
  sourceCursor TEXT NOT NULL,
  constraintRevision INTEGER NOT NULL,
  /** 覆盖单 Thread 或 Role 归属多 Thread 成员关系与各自 constraintRevision/sourceCursor 的依赖清单 */
  dependencyManifestJson TEXT NOT NULL,
  /** dependencyManifestJson 的确定性摘要，用于 O(1) 校验跨 Thread 依赖与成员增删 */
  dependencyDigest TEXT NOT NULL,
  sourceRevision TEXT NOT NULL,
  policyRevision TEXT NOT NULL,
  briefJson TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  PRIMARY KEY (scopeKind, scopeId)
);
```

---

## Authorization and provenance

- **写入/修改/移除约束**：仅 `user:*` 明确确认来源可执行，审计记录 `sourceRef`、`approvedBy`、`approvedAt` 及 `supersedesId`。
- **与记忆防粘贴污染联动**：延续 Track 0 在 `notes.ts` 与 `llm/extension.ts` 落地的 `extractOwnerTypedSegments()` 规则，任何粘贴块、代码块与引用行均不可作为约束确认原话。
- **接管守卫**：受 ADR-0022 人工接管冻结的 Thread，空闲准备与旧检查点一律不得重新激活自动施工。

---

## State transitions and recovery

- **并发修改冲突**：空闲准备异步生成简报期间，若 Owner 新增/删除约束或提交了新消息导致 `constraintRevision` / `sourceCursor` / `sourceRevision` 变化，简报提交或后续读取时的版本校验直接判失效，绝不覆盖更新状态。
- **双运行时一致**：全部状态存于 SQLite；DO 休眠淘汰或 Node 进程重启后，未过期的有效简报可继续校验复用，过期简报自动忽略重算。

---

## Non-Goals

- 不为了压缩上下文而唤醒已休眠的外部 CLI 进程。
- 不在空闲期提前强切活跃 `piSessionId` 或打断运行中的任务。
- 不在缺乏真实实测数据的情况下对付费自动整理作“必定降费”的承诺。
- 不在盲审输入链路中使用自动摘要或智能整理简报。

---

## Implementation scope

- **Steward**：`apps/steward/src/schema.ts`（`085`）、`apps/steward/src/steward-subtopics.ts`（保真约束优先注入与两阶段续接）、`apps/steward/src/steward-roles-runtime.ts`、`apps/steward/src/steward.ts`、`apps/steward/src/handoff.ts`、`apps/steward/src/notes.ts`、`apps/steward/src/ledger-retention.ts`、`apps/steward/src/llm/extension.ts`。
- **Connector**：`apps/connector/src/worker-checkpoint.ts`、`apps/connector/src/worker-manager.ts`（空闲回收前有界 L1 采集）、`apps/connector/src/store.ts`（本地检查点存储演进独立维护）。

---

## Compatibility and rollout

- 现有 Thread 默认 `constraintRevision = 0`，无约束行时退回兼容的种子组装逻辑，零破坏升级。
- 先上线第一层硬约束表 + 确定性两阶段「空闲时准备接续」+ 回收前 L1 采集；「空闲时智能整理」保持显式实验开关，在观测到真实续接率与费用数据后再决定是否扩大默认范围。

---

## Verification

1. **删除不复活（含跨 Thread、离线重连与旧摘要重算）**：移除一条约束后依次覆盖四个场景——① 常规触发空闲准备、旧会话恢复、付费整理与跨代际轮换；② **Role 跨 Thread 遗忘**：遗忘 Role 归属任一 Thread 的约束或变更 Role 归属 Thread 成员关系，验证 Role 简报的 `dependencyDigest` 立即失效；③ **离线 Connector 重连**：Connector 离线期间在 Steward 遗忘约束，重连后尝试续接旧 L1 Checkpoint，验证因版本不匹配或无法核实当前版本而被拒绝注入；④ **旧摘要重新生成简报**：遗忘后从已有 `thread.summary`、历史 Worker 报告与时间线重新生成简报，验证被遗忘正文零出现、零复活。
2. **并发版本失效**：简报生成期间新增或修改 Owner 约束，验证旧版本简报提交/读取均校验失败并自动重算，绝不覆盖新用户输入。
3. **硬约束不静默截断**：构造超长活跃约束集合超过常规 seed 预算，验证系统拒绝静默截断关键约束并进入显式提示/按需读取路径。
4. **轮换并发安全**：用户提交与自动轮换并发竞争时，复核 ADR-0015 语义确保回合仅落入当前唯一有效会话。
5. **零额外费用承诺**：在「仅按需整理」与「空闲时准备接续」模式下，空闲期新增 Steward LLM 调用次数恒为 `0`，且不会唤醒已回收的本地 Worker CLI。
6. **接管隔离**：Thread 处于 ADR-0022 接管期间，旧检查点与接续简报不会触发任何施工唤醒。
7. **TLA+ 边界**：纯简报准备不触及 `formal/EventDelivery.tla`；若修改 Connector 本地事件存储、回收重连或检查点事件交付序，须运行 `node scripts/verification/run-tla.mjs` 及两个负向对照。

---

## Consequences

- Otto 首次具备真正跨会话代际、跨引擎接力、跨天休眠的“工程意图与不可碰边界”硬保真层，支撑 [产品宪章](../product-charter.md) 「记住昨天的你」的核心差异化。
- 两阶段准备牺牲了“提前静默建好空会话”的微弱理论收益，但彻底规避了种子陈旧、并发轮换竞态与缓存悬崖浪费，工程稳定性与可预测性远高于急进后台压缩。

## 增补（2026-12-28）

按 [ADR-0030](0030-steward-model-resilience-and-safe-recovery.md) 补答仍需遵守会话约束与撤销边界。空闲整理不触发备用恢复。
