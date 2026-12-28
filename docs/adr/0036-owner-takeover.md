# ADR-0036: Owner Takeover — 人工接管与工作区所有权移交

Status: Accepted (2026-12-28; implemented and verified across protocol, connector, and steward workerd & node)

Related: [ADR-0030](0030-cross-engine-in-place-handoff.md)（原地接力、事件栅栏与 L1 检查点）。

## Context

Owner 有时希望直接在 Otto 已施工的目录里继续修改，保留未提交的文件，再让 Otto 验收。
同一 Owner 可能同时在多台机器的不同 worktree 和 PR 上工作。本地路径只在源机器上有意义，
推送后的远端提交 SHA 才能让 Steward 和各 Connector 核对同一份成果。

ADR-0030 在两个无头引擎之间立即移交写权限。人工施工可能持续数天，期间没有继任 worker，
也没有可供 Otto 判断结束的会话事件。必须单独记录谁占用目录，持续保护现场，直到 Owner 明确交回或放弃。

Owner 自行选择和操作工具。为遵守个人订阅账号的使用边界，Otto 不启动、驱动或观察
Antigravity（含 agy CLI 和 App）、网页 Gemini 等个人工具。协议和调度器只认识 Owner。

## Decisions

### 1. V1 准入与单写者约束

仅允许已认证的 Owner 在 Thread 详情主动接管，使用现有会话鉴权、CSRF 防护和请求幂等机制。
Needs you 可以链接到详情。页面明确显示目标机器，远程点击不会在机器上打开窗口。

- 同一台在线 Connector 必须声明 `ownerTakeover: true`。源 worker 为已结算的 `write`，
  仅允许普通 `idle`、`idle + error:rate_limited` 或 `broken + error:stall`，且未被替代。
- 仅允许 Otto 管理的独立 Git worktree。Connector 核实目录存在、仓库归属、检出分支和实际 HEAD。
  保留未提交修改，禁止从 base 重建、换目录或跨机器接管。
- 由于交回必须已推送，准备阶段即核实受管仓库已配置可用的目标远端，并记录将用于交回核验的远端名称。
  无远端的纯本地仓库直接拒绝接管，避免进入只能放弃、无法交回的占用。
- 拒绝运行中或状态不明的 worker、并行组、活跃门禁、普通目录、in-place 仓库、归档中或已归档的 Thread、
  正在清理的现场、已有占用及同 Thread 的其他在途施工。已投递且执行结果不明的冲突命令须先对账。
- Steward 在事务内复核准入。Connector 在本地串行化占用、启动和删除操作，按规范化路径及仓库分支复核。
  `idle` 仍可能有驻留进程，只有收到停机和占用确认后，界面才能提示 Owner 开始写入。

### 2. 生命周期与交回

```text
PREPARING → ACTIVE → RETURNING → RELEASED
               └──→ RETURNING → ABANDONED
```

前三态均冻结整个 Thread 的自动施工。状态独立于 Thread 原有生命周期，界面显示「准备接管」「人工处理中」或「正在交回」。

1. **PREPARING** — Steward 在同一事务建立占用、移出额度恢复队列、结算未投递的冲突命令并记录准备意图。
   Connector 先持久化本地保护，再停止源进程、取消自恢复、处理延迟发送和孤儿进程，禁止顺带启动串行队列。
   必须确认 Otto 已退出写入，随后记录初始 HEAD，尽力采集原 worker 的 L1。检查点缺失可降级，停机不明不可降级。
2. **ACTIVE** — 双方确认原 worker 为 `idle + superseded:attended_handoff`，永久拒绝恢复、直发和再次接力。
   Connector 在等待停机前先设本地栅栏。Steward 收到准备结果后原子完成源终结与占用激活。
   保留现场关联，不能照搬引擎接力中清空源 worktree 并立即注册继任者的步骤。
   沿用 `ledger-events.ts` 的 `superseded:*` 栅栏，迟到事件继续推进 ACK，可记未采纳报告和额度冷却，不能重新派工。
3. **RETURNING** — Owner 点击「交回验收」并确认停止人工写入。Connector 重新核实原目录、原分支、
   工作区和暂存区干净（含未跟踪文件）、无未完成的 merge/rebase。必须已提交且已推送。
   从受管仓库的目标远端实时查询完整分支引用，要求本地 HEAD 与远端分支 HEAD 完全相同。
   不以缓存的远端跟踪引用代替查询，不自动提交或推送。PR 可选，提供时须核对仓库和 head SHA。
   远端不可达、分支不明或核验失败时保留占用，明确失败后可回到 ACTIVE 修正。
4. **RELEASED** — Steward 持久化远端 SHA，按 `takeoverId` 唯一登记待验收任务。
   Connector 在释放前复核预期 SHA 和现场，确认释放后 Steward 才解除冻结并启动新的验收 worker。
   验收固定到该 SHA，各 Connector 核对实际检出或 PR diff 的 SHA，不能随分支移动更换输入。
   验收失败另开修复流程，绝不复活源 worker。
5. **ABANDONED** — Owner 单独确认「放弃接管」并停止写入，走相同的释放确认流程，跳过推送和验收。
   此操作仅解除保护，保留分支和目录，不触发清理。准备失败时须先核清本地占用与源进程状态，再允许显式撤销。

人工阶段在写入历史中标记为 `human`（实际引擎未知）。保留此前全部已知引擎，验收选择仍须排除已知写入者。
`human` 只描述来源，不注册为可调度引擎，也不能证明人工阶段与验收引擎异构。需要该证明时明确报告无法确认。

### 3. 协议与故障恢复

在 Hello 增加可选能力 `ownerTakeover`，缺失时拒绝接管。复用持久化命令与结果通道，新增两种命令。

| 命令 | 请求与结果 |
| --- | --- |
| `prepare_takeover` | 携带 `takeoverId`、Thread、源 worker、设备、仓库和预期分支。返回本地占用状态、停机确认及初始 HEAD。 |
| `release_takeover` | 携带同一身份、交回或放弃意图及阶段。交回先核验并返回远端 SHA，确认阶段携带该预期 SHA。放弃只走显式确认。 |

- 每阶段使用独立稳定的命令 ID。双方按 `takeoverId`、阶段和请求内容幂等处理，重复请求返回持久化结果，
  同键异参或过期阶段拒绝。明确失败后的新尝试使用新命令 ID。保留终态记录，迟到的准备命令不能重新占用。
- 两端各自事务提交状态和待执行意图，跨端靠确认收敛。启动、重连及结果丢失时按 `takeoverId` 只读查询对端状态，
  比对设备、仓库、路径归属、分支、阶段与 SHA。只补做已确认意图中缺失的步骤，验收任务去重。
- 离线、崩溃、超时、记录缺失或双方矛盾均不推断已释放。先对账再允许冲突命令，无法核实时保持冻结并提示 Owner。
  已有明确释放回执时可重放回执完成收敛。禁止按占用时长自动解锁。

### 4. 持久化（Steward 迁移 `083_owner_takeover`）

`worktreeStatus` 记录目录生命周期，`outbox.held` 只挂起命令，`session-holders.ts` 只探测进程。
三者均不能代表跨重启的人工占用。Steward 在 `schema.ts` 的 082 后新增以下表和部分唯一索引。

```sql
CREATE TABLE sh_owner_takeover (
  takeoverId TEXT PRIMARY KEY,
  threadId TEXT NOT NULL,
  workerId TEXT NOT NULL,
  deviceId TEXT NOT NULL,
  repoId TEXT NOT NULL,
  branch TEXT NOT NULL,
  initialHead TEXT,
  status TEXT NOT NULL CHECK (status IN
    ('PREPARING','ACTIVE','RETURNING','RELEASED','ABANDONED')),
  returnHead TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  releasedAt INTEGER,
  CHECK ((releasedAt IS NULL) = (status IN ('PREPARING','ACTIVE','RETURNING')))
);

CREATE UNIQUE INDEX sh_takeover_active_thread
  ON sh_owner_takeover(threadId) WHERE releasedAt IS NULL;
CREATE UNIQUE INDEX sh_takeover_active_branch
  ON sh_owner_takeover(deviceId, repoId, branch) WHERE releasedAt IS NULL;
```

Connector 在 `store.ts` 的本地 SQLite 升级路径建立下表。设备由本地身份确定，路径键遵循实际文件系统的大小写和别名规则。

```sql
CREATE TABLE owner_takeover (
  takeoverId TEXT PRIMARY KEY,
  threadId TEXT NOT NULL,
  workerId TEXT NOT NULL,
  repoId TEXT NOT NULL,
  branch TEXT NOT NULL,
  worktreeKey TEXT NOT NULL,
  initialHead TEXT,
  status TEXT NOT NULL CHECK (status IN
    ('PREPARING','ACTIVE','RETURNING','RELEASED','ABANDONED')),
  returnHead TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  releasedAt INTEGER,
  CHECK ((releasedAt IS NULL) = (status IN ('PREPARING','ACTIVE','RETURNING')))
);

CREATE UNIQUE INDEX takeover_active_path
  ON owner_takeover(worktreeKey) WHERE releasedAt IS NULL;
CREATE UNIQUE INDEX takeover_active_branch
  ON owner_takeover(repoId, branch) WHERE releasedAt IS NULL;
```

`initialHead` 是接管时的提交，`returnHead` 是核验通过的远端提交。阶段请求、释放意图和结果随持久化命令记录保存，
对账完成前不得清除。Steward 表不存本机绝对路径或完整 L1。

### 5. 冻结范围与守卫

以下 `S/`、`C/` 分别指 `apps/steward/src/`、`apps/connector/src/`。
Steward 统一用 `isThreadTakenOver(threadId)` 查询未释放记录。入口、事务提交和命令投递均须校验，
防止异步等待期间发生接管。保留读取、通知、ACK、停止及接管管理操作，其他 Thread 照常工作。

| 路径 | 守卫位置与行为 |
| --- | --- |
| Tier A、缺源回退 | `S/auto-handoff.ts` 的 `runAutoRateLimitHandoff`、`runHandoffSourceMissingFallback` 跳过占用。 |
| Tier B/C、API 与人工切引擎 | `S/cold-handoff.ts` 的 `executeInPlaceHandoff` 在事务内复核，所有入口一致拒绝。 |
| 派工、恢复及门禁 | `S/dispatch.ts` 的 `dispatchPlan`、`resumeSession`、`dispatchApprovedProposals`、`runBuilderQualityGate` 禁止生成新施工。 |
| 冷却与唤醒 | `S/steward.ts` 的 `sweepExpiredCooldowns` 正常结算但不自动 send，`queueWatchdogWake`、`drainWakes` 拦截看门狗及已排队唤醒。 |
| 例行任务 | `S/routines.ts` 的 `fire`、`#fireProbe`、`fireFollowup` 跳过绑定事项的周期触发，保持下次调度，一次性回看留待处理。 |
| PR 跟进 | `S/pr-watch.ts` 的 `tick` 保留只读观察和通知。修复建议不得直接派工，`S/steward-pr-intelligence.ts` 的 `runBlindPrReviewForWatch` 禁止新派验收。 |
| 命令投递 | `S/steward.ts` 的 `enqueue`、`deliver`、`resendUnacked` 拦截冲突命令。全局任务选定目标后同样复核，释放后不补跑历史施工指令。 |
| 归档与体检 | `S/steward-lifecycle.ts` 的 `archiveThread`、`recoverPendingArchives` 阻止归档清理。`S/worktree-audit.ts` 的 `buildMachineWorktreeAuditResponse` 标为人工占用且不可选。 |
| 本地强制保护 | `C/worker-manager.ts` 的 `handleCommand`、`startWorker`、`cleanupWorktree`、`cleanupWorktrees` 及 `C/worktree-audit.ts` 的 `executeWorktreeCleanup` 在实际操作前检查本地占用。强制清理、孤儿目录、分支回查、串行队列和直接会话命令均不得绕过。 |

### 6. 接力说明与本机入口

仅在已认证的 Thread 详情按需展示「复制说明」「复制工作目录」。复用 `renderHandoffBrief` 和
`collectWorkerCheckpoint` 的结构与采集能力，先按字段白名单提取，再脱敏、限长、转义展示。

- 允许目标、已完成工作、下一步、Allowed Files、已知限制、待确认事项、验证命令及结果摘要。
- 允许仓库、分支、基准与接管 SHA、修改文件清单。机器名和绝对路径单独展示，复制说明默认不带路径。
- 排除原始对话、完整提示词、工具参数与输出、凭据和未筛选的近期命令。检查点只来自原 Otto worker。
- 不写入仓库或工作区，不生成 `.otto/handoff.md`，不把说明放入推送、公开链接或普通时间线。
  Owner 自行打开目录、选择工具、传递说明并决定何时交回。

### 7. V1.1 Git 静默提醒

默认开启，Owner 可关闭。Connector 每 30 分钟低优先级检查 ACTIVE 目录，只读 Git 事实。
在本地占用记录增加 `observedHead`、`cleanSince`、`notifiedHead`，同时满足以下条件才提示。

1. 仍在接管分支，HEAD 相对 `initialHead` 有新提交，且已推送，实时远端分支 HEAD 等于本地 HEAD。
2. 工作区与暂存区干净，无未跟踪文件、未完成的 merge/rebase。相同 HEAD 连续满足条件至少 2 小时。
3. 同一 `takeoverId + HEAD` 未提示过。断线、漏检、远端不可达或条件变化时重计稳定时间，不以提交时间代替观察时间。

Needs you 卡片显示「人工接管的分支已有新提交，已推送且工作区连续 2 小时保持干净。是否交回 Otto 验收？」
提供「交回验收」「稍后提醒」「继续人工处理」。仅 Owner 主动选择稍后提醒时允许同一 SHA 再提醒。
点击交回须重新核验。Git 静默不代表人工会话结束，卡片、超时和新提交均不释放占用。

## Non-Goals

- 不驱动个人订阅工具，不打开终端、IDE 或其他窗口，不启动 agy，不注入键盘或粘贴内容。
- 不监控人工会话，不抓取终端输出，不引入 PTY 池或远程 Shell。
- 不自动触发接管，不自动释放，不把人工接管加入 Tier A/B 候选。
- V1 不支持运行中接管、跨机器移交目录、未推送交回或自动提交推送。`/to-otto` 单向派单另行设计。

## Implementation scope

以下为拟改动清单，`+` 标记拟新增文件。第 5 节列出的守卫文件均在范围内。

| 层 | 文件 |
| --- | --- |
| Steward 领域与接口 | `S/+owner-takeover.ts`、`S/+ledger-takeovers.ts`、`schema.ts`、`ledger.ts`、`handoff.ts`、`connector-protocol.ts`、`workspace-api.ts`、`workspace-api-routes.ts` |
| Steward 调度与生命周期 | `steward.ts`、`dispatch.ts`、`auto-handoff.ts`、`cold-handoff.ts`、`routines.ts`、`pr-watch.ts`、`steward-pr-intelligence.ts`、`steward-lifecycle.ts`、`worktree-audit.ts` |
| Connector | `C/+owner-takeover.ts`、`store.ts`、`commands.ts`、`client.ts`、`worker-manager.ts`、`worktree.ts`、`worktree-audit.ts`、`worker-checkpoint.ts` |
| `packages/protocol/src/` | `+owner-takeover.ts`、`messages.ts`、`commands.ts`、`index.ts` |
| `apps/steward/ui/` | `+owner-takeover.js`、`workspace.js`、`session.js`、`worktree-audit.js`、`pr-diagnosis.js`、`i18n.js`、`workspace.css` |
| 测试 | Steward、Connector 的 `test/+owner-takeover.test.ts`，扩展协议、handoff、quota、routines、PR、audit、worker-manager、workspace 回归和 Playwright 场景。 |

## Verification

以下为实施时的验收门禁。使用隔离的本地 Git 远端、模拟时钟和无凭据夹具。

- 两端覆盖准入拒绝、旧 Connector、停机失败、双击、阶段乱序、重启、丢失确认、旧命令重放、迟到事件和验收去重。
  对每个持久化与确认边界注入故障，验证始终只有一个写入者，未确认释放时不得清理或重新分配。
- 覆盖冻结期间所有守卫、其他 Thread 正常运行、强制清理与孤儿目录、放弃保留成果、白名单脱敏和未知谱系。
  验证远端不可达、未推送、分支漂移、脏目录、操作未完成、PR 不匹配及验收固定 SHA。V1.1 增测提醒去重和观察中断。
- 运行 `corepack pnpm -r typecheck`、`corepack pnpm --filter @isaac2ingrid/steward typecheck:node-host`、
  `corepack pnpm -r test` 及 Steward Node host 相关回归。对改动的 UI JS 逐文件运行 `node --check`，
  运行 `ui-modules.test.ts`、`web-workspace.test.ts` 和接管、交回、放弃的 Playwright 冒烟测试。
- 运行 `node scripts/verification/verify-otto.mjs run all`，覆盖 conversation、pr-watch、event-delivery，
  在 `.verification/evidence/<run-id>/` 保留收据、日志和截图。
- 即使复用现有事件栅栏，双端持久化与重连仍触及[事件交付验证映射](../../formal/README.md)。
  运行实现回归及 `node scripts/verification/run-tla.mjs`。基线必须完整探索通过，`AckBeforePersist`
  必须产生 `AckAfterPersist` 反例，`PoisonEvent` 必须产生 `AllResolved` 反例。
  TLC 只验证有限事件交付模型，不能证明人工占用协议、TypeScript 实现或生产行为正确。

## Consequences

Owner 可保留本机未提交的施工现场，并通过远端 SHA 在不同机器间核对验收对象。
代价是占用期间目录持续消耗磁盘，Thread 暂停自动施工。离线或远端不可用可能延迟交回，
需要在工作台清楚显示阻塞原因和对账状态。Otto 只能约束自身写入，Owner 仍须在交回前停止外部工具写入。
