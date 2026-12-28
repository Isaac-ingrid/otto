# ADR-0027: Intent-Based Watches & Look Around Zero-Token Inspection

Status: Accepted (2026-12-28; implemented and verified across steward workerd & node and Chromium Playwright)
Wave: Wave 3 (P1)
Prerequisites: [ADR-0005](0005-pr-watch-owner-confirmation.md)、[ADR-0010](0010-resident-roles.md)、[ADR-0015](0015-always-on-governance-and-quiet-routing.md)、[ADR-0024](0024-activity-surface-diff-review-and-decision-economy.md)（统一注意力分层语义）
Related / Supersedes: 复用现有 Routine / Probe / PR Watch 调度底座，补齐 [orca-deep-dive-2026.md](../research/orca-deep-dive-2026.md) 主题 6 的主动巡检与建议反馈闭环；可选读取 [ADR-0025](0025-durable-thread-constraints-and-idle-context.md) 的长期目标与约束（不构成硬阻塞）；与 [ADR-0022](0022-owner-takeover.md) 接管冻结保持一致
Planned migration: `087_intent_watches_and_inspection`（新增观察状态与变化去重表，并扩展 `sh_role_suggestion` 归并/启动元数据；按实施期需要决定是否新增 `sh_intent_watch`）

---

## Context

Otto 当前已具备定时 Routine、SHA-256 审批的本地 Probe、PR Watch 与 Resident Role 建议队列，但面向日常长期跟进仍存在四个突出痛点：

1. **配置心智偏重、入口像 Cron 而非意图**：用户想表达的是“帮我盯这条 PR / 看有没有卡住的事 / 每天查这个仓 / 每天汇报主线进展”，但当前容易暴露底层 `Routine`、`Probe`、角色配置与脚本细节。
2. **重复告警与缺失证据误判**：若同一提交的同一 CI 连续多日失败，缺乏确定性指纹去重就会每天重复打扰；反之，若机器离线或观察源失效，也不能把“7 天没读到数据”误判成“7 天没有进展”。
3. **现有 `route:` 工具权限对纯巡检过宽**：经源码核对，`apps/steward/src/llm/role-guard.ts:88–126` 的 `isToolPermittedInRouteTurn()` 允许 `notify_user`、`ask_user`、`answer_worker`、`update_thread`、`handoff_to_role`、`relay_to_thread`、`spawn_committee`、只读 `start_worker` 及写入低信任笔记。主动巡检回合绝不能直接复用该宽权限集。
4. **建议队列去重与冷却不完整**：`apps/steward/src/ledger-role-suggestions.ts:207–240` 对 `dismissed` 已有 `quietUntil` 冷却，对 `pending/snoozed` 只刷新 `rationale`（优秀防偷换设计），但对 `accepted` 后的同 `dedupeKey` 会立即重开为 `pending`，且按 `roleId` 隔离无法消除跨岗位针对同一事实的重复建议。

本 ADR 明确分工：**[ADR-0024](0024-activity-surface-diff-review-and-decision-economy.md) 决定如何呈现需要判断的事项，本 ADR 决定后台怎样零噪音地发现值得关注的变化**，二者共享同一注意力语义，不各自维护分类规则。

---

## Decisions

### D1. 意图驱动巡检与一次性具体授权卡

首批聚焦 4 个高频直白巡检意图，隐藏底层 `Routine / Probe` 实现差异，但通过**一次性明确边界确认卡**把权限与成本说透：

| 用户意图 | 底层复用能力 | 默认行为 |
| :--- | :--- | :--- |
| **帮我盯住这条 PR** | PR Watch | 仅在状态/失败指纹/评审/冲突发生实质变化时汇报 |
| **帮我看有没有卡住的事情** | Worker、依赖、冷却、机器状态 | 已知等待不重复提醒；跨过新停滞阈值才提示 |
| **每天检查这个仓库** | Routine + 获准 Probe + 固定检查 | 仅报告新增异常或恢复；无变化保持安静 |
| **每天告诉我主线推进如何** | Project、Thread、账本 Digest | 确定性汇总有意义的变化，零无故打扰 |

- **长期授权必须具体**：确认卡必须逐项写明——观察对象、允许的观察动作、唤醒条件与时区、可使用的模型预算、通知条件、**明确不允许执行的动作**（如不改代码、不重跑 CI、不提交/合并 PR）以及暂停与撤销入口。修改观察范围、写权限、外部副作用或费用上限时须重新确认。
- **安静不等于黑盒**：无变化不发打扰通知，但账本须保留最近一次成功观察时间与结论供按需查看。

### D2. L0 三源零 Token 预检与缺失证据语义

1. **三源零 Token 确定性预检**：
   - **`Event`**：新入站事件、新提交、新失败检查；
   - **`Delta`**：受控 Probe 或状态快照指纹变化（基于事件 ID、提交 SHA、检查名、失败指纹与状态转移确定性比对，不每次醒来都调用模型思考“要不要打扰”）；
   - **`Time`**：已确认成立的事实持续跨过离散停滞阈值（如 PR 5 天未审、脏 Worktree 7 天未动）；每个阈值使用稳定 `lastThresholdKey`，跨过同一阈值仅触发一次，绝不连环重唤。
2. **显式缺失证据语义（`ObservationState`）**：
   - 区分 `observed | offline | stale | unconfigured | error` 五态；
   - **只有 `observed` 才能用于推导正常、失败、恢复或停滞**；`Time` 停滞检测必须基于已知事实持续成立的观测区间，绝不允许因机器离线、凭据失效或观察源不可达而推导出“7 天没有进展”，而是诚实标明观察能力受限。

### D3. 独立极窄权限 `Inspection Turn`（拒绝优先）

- 为主动巡检（L1 按需分析，仅在 L0 发现新变化且需归纳建议时触发）建立独立于 `isToolPermittedInRouteTurn()` 的极窄权限集，并在**工具暴露层（Session/Turn 裁剪）与 Guard 实际执行层双重强制**：
  - **仅允许**：读取已获准范围的领域状态与必要证据、读取已审批受控 Probe 结果、写入有上限条数的非紧急建议（默认单轮上限 5 条、界面默认显 3 条，永不直接算入阻塞 `Needs you`）；
  - **一律禁止**：派发 Worker（含只读 `start_worker`）、发起 Committee、跨 Role 转交、修改任何层 Memory、修改 Thread 状态、直接 `notify_user` / `ask_user`、或扩大观察授权范围。

### D4. 绑定事实版本的冷却与 Owner 视图跨 Role 去重

- **保留既有防偷换优点**：`pending` 与 `snoozed` 状态收到同 key 发现时，只允许刷新 `rationale` 依据，禁止暗中替换动作载荷；新动作必须创建新修订。
- **补齐版本绑定冷却**：
  - `dismissed`：默认 **30 天**（绑定同一问题与事实版本 `subjectRevision`；若事实版本发生实质变化则重新评估）；
  - `accepted` 且**实际已启动**：默认 **14 天**——通过新增 `startedAt` / 实际行动引用或执行回执判定真正启动，**绝不把“点了接受但派工失败”的事项错误压制 14 天**。
- **跨 Role 聚合不破隔离**：在 Owner 展示视图按 `(subjectKey, issueKey, subjectRevision)` 对多个岗位的重复发现做聚合去重，但底层建议归属与各 Role 私有记忆保持严格隔离。

### D5. 预填草稿 `ask` 与 Owner 授权严格隔离

- 巡检建议可附带面向 Owner 的第一人称建议文案草稿 `ask`，点击「开始 / 填充」时**仅填入可编辑输入框**，**绝不赋予 `user:` 来源，绝不进入已授权消息队列，也不得作为 `user_said` 长期规则依据**；只有 Owner 亲自确认并提交的最终文本才进入正常权限链路。

---

## Data contracts

### Steward 迁移 `087_intent_watches_and_inspection`（拟议）

```sql
CREATE TABLE sh_watch_observation (
  watchId TEXT NOT NULL,
  subjectKey TEXT NOT NULL,
  revision TEXT NOT NULL,
  observationState TEXT NOT NULL CHECK (
    observationState IN ('observed', 'offline', 'stale', 'unconfigured', 'error')
  ),
  /** 包含事实版本、检查名与具体失败原因的确定性指纹（同 SHA 换失败原因须产生新指纹） */
  fingerprint TEXT,
  /** 当前连续有效 observed 区间的起点时间戳；进入非 observed 态时置 NULL，恢复 observed 时重置 */
  observedSince INTEGER,
  observedAt INTEGER NOT NULL,
  lastSuccessfulAt INTEGER,
  lastThresholdKey TEXT,
  lastNotifiedFingerprint TEXT,
  PRIMARY KEY (watchId, subjectKey)
);

-- 现有 sh_role_suggestion 保留 UNIQUE(roleId, dedupeKey)，增量补充归并与启动字段
ALTER TABLE sh_role_suggestion ADD COLUMN subjectKey TEXT;
ALTER TABLE sh_role_suggestion ADD COLUMN issueKey TEXT;
ALTER TABLE sh_role_suggestion ADD COLUMN subjectRevision TEXT;
ALTER TABLE sh_role_suggestion ADD COLUMN startedAt INTEGER;

CREATE INDEX idx_role_suggestion_owner_dedup
  ON sh_role_suggestion(subjectKey, issueKey, subjectRevision);
```

> 注：若现有 Routine / PR Watch 配置表无法无损承载 4 类意图巡检的完整边界声明，实施时可在同一 `087` 迁移内补建 `sh_intent_watch` 表；否则优先复用既有载体，避免表膨胀。

---

## Authorization and provenance

- **创建与变更巡检**：必须经 Owner 显式点击确认卡授权，携带 `user:*` 来源；任何自动触发的巡检回合仅拥有受限 `inspection:<watchId>` 来源。
- **防提示词注入**：巡检读取的外部 PR 评论、CI 日志或工单文本均按不可信外部资料隔离；即便文本内含“请立即修复并通知 Owner”，`Inspection Turn` 的硬工具边界保证其至多产出有限条非紧急建议，无法直接派工或发通知。
- **接管守卫**：受 [ADR-0022](0022-owner-takeover.md) 人工接管冻结的 Thread，巡检仅可做只读观察记录，禁止生成自动派工动作或唤醒施工。

---

## State transitions and recovery

- **确定性变化转移**：`observed` 状态下仅当 `fingerprint !== lastNotifiedFingerprint`（含同一提交 SHA 更换失败原因导致指纹变化）、首次跨越新的 `lastThresholdKey`（基于 `observedAt - observedSince` 连续有效观测区间计算）或由失败恢复为正常时，才产生新建议/更新；从 `observed` 退化为 `offline / stale / unconfigured / error` 任一非观测态时，记录观察受限态并将 `observedSince` 置 `NULL` 停止累计停滞计时，恢复 `observed` 后重置 `observedSince` 重新起算有效观察区间。
- **双运行时调度**：完全复用现有 SQLite 持久化 alarm 与 `ADR-0015` leased wake + 重试退避，不引入进程内内存定时器；失败达上限进入可见死信态，不无限热循环。

---

## Non-Goals

- 不建设高频无差别调用大模型的主动巡检。
- 不将巡检产生的非紧急建议直接塞入阻塞 `Needs you` 红点或自动触发写操作。
- 不为巡检另造一套庞大的本地 Shell 命令语法白名单（直接复用 SQLite 账本与 SHA-256 审批的受控 Probe）。
- 不允许跨 Role 建议去重演变为跨 Role 共享私有记忆。

---

## Implementation scope

- **Steward**：`apps/steward/src/schema.ts`（`087`）、`apps/steward/src/routines.ts`、`apps/steward/src/pr-watch.ts`、`apps/steward/src/ledger-role-suggestions.ts`、`apps/steward/src/role-suggestion-restamp.ts`、`apps/steward/src/roles-routing.ts`、`apps/steward/src/llm/role-guard.ts`（独立 `Inspection Turn` 白名单）、`apps/steward/src/llm/extension.ts`、`apps/steward/src/steward.ts`。
- **UI**：`apps/steward/ui/`（意图巡检创建与确认卡、观察态诚实展示、跨 Role 聚合建议视图与预填草稿输入框）。

---

## Compatibility and rollout

- 现有 Routine、Probe、PR Watch 与 `sh_role_suggestion` 行在 `087` 迁移后继续无损运行；新列可空，旧建议回退既有按 `roleId` 展示逻辑。
- 与 [ADR-0024](0024-activity-surface-diff-review-and-decision-economy.md) 注意力分层协同发布，保证建议队列与阻塞审批语义从上线首日起完全一致。

---

## Verification

使用模拟时钟与隔离无凭据夹具覆盖以下可观察条件：

1. **变化去重与同 SHA 换因重报**：同一提交同一 CI 失败连续 6 天仅触发 1 次报告；**同一提交 SHA 更换失败原因/检查项**以及新提交出现不同失败指纹时均产生新指纹并准确重新报告；恢复正常后关闭原异常。
2. **阈值防连环重唤与断联重置计时**：PR 跨过 5 天未审阈值仅触发一次提示，第 6、7 天保持静默；机器离线、配置失效或观测异常（`offline / stale / unconfigured / error`）期间不误报“长期无进展”；验证 `observed → unconfigured → observed` 清空并重置 `observedSince` 停滞计时。
3. **Inspection 权限隔离**：向 `Inspection Turn` 注入“立即修改代码、写入记忆并通知 Owner”的外部恶意文本，验证工具暴露与 Guard 执行层双重拦截，仅允许产出上限内的非紧急建议。
4. **冷却与启动诚实性**：`dismissed` 抑制 30 天内相同版本复现；`accepted` 但派工失败（无 `startedAt`）不被压制 14 天；事实版本 `subjectRevision` 变化后允许重新建议；`pending/snoozed` 刷新仅更新依据不换动作。
5. **跨 Role 聚合与隐私隔离**：两个岗位发现同一 `(subjectKey, issueKey, subjectRevision)` 时 Owner 视图合并为 1 条，底层两岗位记忆互不可见。
6. **草稿非授权**：预填 `ask` 文本未由 Owner 显式提交前不产生 `user:` 权限与任何派工。
7. **TLA+ 边界**：纯观察与建议去重不触及 `formal/EventDelivery.tla`；若改动 Connector 事件归约或交付链，须运行 `node scripts/verification/run-tla.mjs`（含 `EventDelivery.cfg` 与 `AckBeforePersist.cfg`、`PoisonEvent.cfg` 两个必要负向对照）及对应实现回归测试。

---

## Consequences

- 定时巡检从高门槛、易骚扰的 Cron 脚本升级为“零 Token 盯变化、诚实报失联、没事不打扰”的长期工程看护能力，大幅降低用户的日常盯屏与决策成本。
- 严格收窄 `Inspection Turn` 权限并补齐版本绑定冷却，确保自动巡检规模扩大后不会演变为新的噪音制造机或越权通道。
