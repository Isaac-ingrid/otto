# ADR-0024: Activity Surface, Unified Diff Review & Decision Economy

Status: Accepted (2026-12-28; Parts A–C implemented and verified across protocol, connector, steward workerd & node, and Chromium Playwright)
Wave: Part A & B: Wave 1 (P0) · Part C: Wave 2 (P1)
Prerequisites: [ADR-0002](0002-dark-instrument-panel-theme.md)、[ADR-0009](0009-conversable-thread-subtopics.md)、[ADR-0013](0013-bounded-role-fanout.md)、[ADR-0015](0015-always-on-governance-and-quiet-routing.md)、[ADR-0017](0017-sandboxed-html-artifacts-and-visual-evidence.md)、[worktree-diff-and-archive-cleanup.md](../plan/archive/worktree-diff-and-archive-cleanup.md)
Related / Supersedes: 扩展 [ADR-0015](0015-always-on-governance-and-quiet-routing.md) 通知分类（普通完成默认安静）；引用 [ADR-0022](0022-owner-takeover.md) 人工接管冻结；与 [ADR-0025](0025-durable-thread-constraints-and-idle-context.md) 分权（0024 管呈现与交互，0025 管长期硬约束保真）；为 [ADR-0027](0027-intent-watches-and-look-around-inspection.md) 提供统一注意力语义
Planned migration: `084_thread_workflow_facets`（为 `sh_thread` 增量添加工作流展示字段；不新建第二套待办/已读表）

---

## Context

Otto 当前在后端已具备完整的 Worker 生命周期、并行执行组（`committee / split / pipeline / race`）、按需 `worker_diff` 中继与 `Needs you` 决策卡，但在日常工作台与移动端存在四个直接影响外部留存的体验断点（详见 [orca-deep-dive-2026.md](../research/orca-deep-dive-2026.md) 主题 1、2、7.2）：

1. **缺乏全局态势视图**：Home 右栏仅能窄幅展示有限条数，`Worktree Audit` 偏向磁盘清理并深藏在 Control Plane；用户无法一眼扫清“现在有哪些事需要我拍板、哪些在跑、哪些在等外部条件、哪些已可验收”。
2. **决策卡混杂与手机误触风险**：`Needs you` 同时承载阻塞审批、普通提问、技能/记忆建议等异质对象；实时 Snapshot 推送会重排行序，移动端拇指点击审批瞬间可能误触；缺少面向不同风险等级的撤销保护与多问短选项合并能力。
3. **代码审阅入口深且缺少双栏对比与返修闭环**：`worker_diff` 藏在 Thread 右栏折叠抽屉，仅支持单栏 Unified 视图，缺少 `race`（竞争方案选胜）与 `split`（互补分片重叠检查）的结构化对比，也缺少锚定代码版本的行级批注返修流程。
4. **等待与完成语义欠直观**：同一 Thread 可能同时处于“有 Worker 运行 + 等外部 CI + 有待决审批卡”，单靠互斥 `ThreadState` 无法清楚呈现“做到什么算完（`Done means`）、现在卡在谁（`Waiting on`）、下一步是谁（`Next action`）”。

本 ADR 遵循共享契约 **G1–G5**，在不新建第二套 `sh_item` / 待办状态机、不引入 Monaco 或远程 Shell 的前提下，分三部分重构可见性、决策经济学与原生代码审阅体验。

---

## Decisions

### Part A（Wave 1 · P0）：一级宽屏 `Activity` 视图与决策经济学（含移动端）

1. **一级宽屏 `<main>` `Activity` 视图**：
   - 复用 `apps/steward/ui/workspace.html` 现有的多 `<main>` 视图切换（不加第四栏），左侧导航置于 `All messages` 正下方；进入 `Activity` 时自动收起右侧 Context Panel 换取宽屏展示；
   - 过滤器同步到 URL（如 `/app?view=activity&filter=review`，继承 Project 透镜过滤），提供 `Needs you / Running / Waiting / Ready to review / All` 视图；
   - **严格派生自现有 Workspace Snapshot**：按 **`Thread → 执行组（Committee / Race / Split / Pipeline）→ Worker / Worktree`** 层级组织，绝不平铺为“活跃 Worktree 表”，绝不虚构进度百分比（仅显示可信离散态，如 `2/3 席位已返回`、`等待选胜`、`限流冷却中`），绝不新增 Connector 定时 `git status/diff` 轮询；
   - `Ready to review` 须具备明确的生命周期边界（如基于最近未验收报告/已结算待审状态），避免陈年已完成 Worker 永驻列表。
2. **正交工作维度（`Done means / Waiting on / Next action`）**：
   - `doneMeans` 与 `nextAction` 持久化在 `sh_thread`（见迁移 `084`）；其中 `nextAction` 为建议性说明，**绝不从该字段推导任何执行权限**；
   - **`waitingOn` 不作为无约束自由文本表列持久化，避免演化为第二套会漂移的任务状态机**：统一由服务端从真实账本事实确定性推导（未决 `sh_question`、阻塞依赖、待确认卡片、PR Watch 外部条件、额度冷却、机器离线、ADR-0022 人工接管、Race 选胜与质量门禁）。仅当确有系统无法观测的人类外部等待（如“等客户回复”）时，未来再增设带来源、解除确认与过期语义的显式人工等待项。
3. **权限维度 × 注意力维度分离与移动端防误触**：
   - **权限维度**决定动作能否执行（既有目标仓绑定、技能哈希校验、专用确认卡全部保留）；**注意力维度**决定展示顺位与打扰等级：
     - **阻塞审批与高风险决策永不折叠**，置顶于独立的固定展示区，且不被非阻塞的 `skilloffer:` / 普通记忆建议挤占；
     - **最小决策信息集**（反死板 3 条 3 按钮官僚）：每张决策卡必须答清 4 件事——① 发生了什么、② 为什么需要我、③ 依据是什么、④ 现在不处理会怎样；
     - **显式修订 ADR-0015 通知分类**：将“普通 Agent 正常完成”默认调整为“仅标未读、不响 Web Push”，仅在需 Owner 介入、高风险审批或不可恢复异常时强推送；同时坚持 `apps/steward/src/push.ts` 的 Content-Free 无正文推送原则；
     - **移动端底栏升级**：升级为 `Chat | Activity（统一 Needs you 决策卡唯一红点）| Threads | Machines / More`，红点排除普通未读、Running 与非紧急 Role Suggestions；
     - **Visit-locked 排序与固定阻塞审批区**：在实时 Snapshot 推送期间锁定本次访问已渲染行的分组位置，防止手指点击审批瞬间位移；普通新增活动汇总至“有 N 条新活动”提示条供手动刷新；**新增阻塞审批进入独立固定展示区（与 Visit-locked 列表容器解耦），既保证阻塞审批永不折叠、立即可见，又不推动用户当前正在点击的锁定卡片坐标**。**Visit-locked 只冻结排列位置，绝不冻结卡片新鲜度**——已在别处关闭、失效或版本漂移的卡片必须立即失效拒绝点击；
     - **分风险等级 Undo 窗口**：仅低风险操作（忽略建议、稍后提醒、不携带路由动作的普通只读问答）支持短暂提交前撤销窗口，且 PWA 切后台、锁屏、断线或页面销毁时不得偷偷补交暂存草稿；**高风险操作（写入授权、依赖解锁写启动、Race 选胜、Worktree 清理、接力/接管）以及携带 `deferredActionJson` 的 `ask:` 延迟路由确认卡（见 `apps/steward/src/steward-card-actions.ts:659`）严禁按普通问答进入延迟自动提交，必须显式确认**；
     - **多问短选项合并决策卡**：允许在单卡内合并多个低风险业务短问题（可标推荐项），但**严禁将高风险写授权混入普通业务问题，严禁由推荐项静默预选高风险动作**。

### Part B（Wave 1 · P0）：统一 `Review changes` 与 `race` / `split` 结构化对比

1. **统一审阅入口**：从 Thread 顶部 `Review changes`、`Activity` 的待审项、`Race` 对比卡和 Worker 抽屉统一进入全宽原生审阅界面。
2. **Vanilla JS + CSS Grid 双栏 Split / Unified Diff**：扩展现有 `parseDiffLines()` 配对同 hunk 增删行，优先稳妥处理重命名（`oldPath → path`）、未跟踪文件、二进制文件与大文件截断/按需展开；不上 Monaco 编辑器，不引入外联依赖。
3. **严分 `race` 与 `split` 语义**：
   - **`race`（竞争方案）**：结构化横向对比表（基线 SHA、变更规模、门禁/测试结果、耗时、风险摘要 + Diff 入口 + `racepick:` 采纳）；若不同 leg 基线不同或位于不同机器，必须显式标明，不得假定能直接本地 `git diff A B`；
   - **`split`（互补分片）**：不做优劣排名，聚焦文件集合、意外重叠告警、前置依赖与集成验证结论；
   - **与 ADR-0017 分工**：UI 截图、视觉验收页与复杂对比图由 [ADR-0017](0017-sandboxed-html-artifacts-and-visual-evidence.md) 沙箱 HTML 承担；源码 Git Diff 与代码批注留在 Workspace 原生 UI。

### Part C（Wave 2 · P1）：版本锚定行级批注与守卫返修

1. **完整版本锚点**：`worker_diff` 采集的是 `base` 相对当前工作目录（含未提交改动），`HEAD` 未变内容仍可能漂移。每条批注必须完整锚定版本化 `patchDigest` 与上下文摘录（见 Data contracts），禁止仅靠行号提交；二进制、已截断或无法确认完整性的文件禁止行级批注提交。
2. **双端漂移校验（客户端预检 + Steward/Connector 最终守卫）**：
   - 发送前客户端重拉涉及文件的实时 Diff（禁止信任浏览器缓存）：`patchDigest` 未变直接打包；行号移动但上下文唯一匹配时显式提示已重定位；内容变更、多重匹配、文件删除或工作现场变化时标记过期并要求重确认；
   - Steward 提交返修时在事务与执行前再次复核目标 Worker 状态、版本一致性、接管冻结（ADR-0022）与授权范围；若需强版本一致的直发路径，Connector 实际执行前复核期望摘要（旧 Connector 缺少能力时退回重新审阅或交 Otto 受控派工）。
3. **返修路由与防注入**：
   - 默认动作是「交给 Otto 返修」；仅在完全通过 `dispatch.ts` `sendToWorker()` 守卫时才允许「直发原 Agent」；
   - **一律禁止直发**：只读 Worker、已被 Handoff 替代（`superseded:*`）的 Worker、待选胜的 Race Leg、已清理 Worktree 及 ADR-0022 人工占用工作树；
   - 批注附带的代码摘录一律按不可信外部资料包裹隔离，防止源码注释触发提示词注入。

---

## Data contracts

### Steward 迁移 `084_thread_workflow_facets`（拟议）

```sql
ALTER TABLE sh_thread ADD COLUMN doneMeans TEXT;
ALTER TABLE sh_thread ADD COLUMN nextAction TEXT;
ALTER TABLE sh_thread ADD COLUMN workflowRevision INTEGER NOT NULL DEFAULT 0;
```

### Snapshot 派生的工作流视图（读契约）

```ts
export interface ThreadWaitingItem {
  kind: "owner_question" | "owner_approval" | "dependency" | "pr_external" | "quota_cooldown" | "machine_offline" | "owner_takeover" | "quality_gate" | "race_pick";
  sourceRef: string;
  observedAt: number;
}

export interface ThreadWorkflowView {
  doneMeans: string | null;
  waitingOn: ThreadWaitingItem[];
  nextAction: string | null;
  workflowRevision: number;
}
```

### 行级批注版本锚点（Part C）

```ts
export interface ReviewAnchor {
  workerId: string;
  path: string;
  oldPath?: string;
  baseSha: string;
  headSha?: string;
  /** 固定编码、上下文行数与 diff 选项计算出的版本化内容摘要 */
  patchDigest: string;
  patchDigestVersion: 1;
  side: "old" | "new";
  line: number;
  hunkHeader: string;
  quotedLines: string[];
  comment: string;
}
```

---

## Authorization and provenance

- **决策卡动作**：所有审批与高风险操作沿用现有 `user:web:<reqId>` 来源、CSRF 与目标绑定校验；`Activity` 视图内的操作按钮直接引用原 `cardMsgId`，不绕过原有验证链。
- **批注返修**：批注提交本身不赋予新的写入授权；对只读成果提出修改诉求必须回到正常写任务授权流程。
- **与 ADR-0025 归属边界**：当 [ADR-0025](0025-durable-thread-constraints-and-idle-context.md) 上线后，`sh_thread.doneMeans` 由已批准约束同事务投影更新，禁止 0024 与 0025 形成两套长期竞争的写入口；升级时旧的自由文本 `doneMeans` 不得自动升格为已验证的 Owner 硬承诺。

---

## State transitions and recovery

- **Visit-locked 快照合并**：客户端维护本次访问已渲染卡片的组内顺序锚点；收到新 Snapshot 时就地更新卡片新鲜度/失效状态，不重排已锁定项；普通新增卡片汇总到顶部提示条，点击刷新后解除旧锁定并重排；访问期间新到达的阻塞审批渲染在独立的固定置顶区（绝不挤压或位移下方已锁定列表的点击目标）。
- **行级批注草稿**：首版存放在浏览器内存/会话草稿中（不新加服务端草稿表）；提交时按 `requestId` 幂等提交，断网或切后台不会自动触发发送。
- **并发失效**：在用户审阅期间若发生人工接管（ADR-0022）、Handoff（ADR-0016）、Worktree 清理或工作区新改动，提交返修必须 fail-closed 返回明确冲突码与原因，保留用户已写批注草稿供重新核对。

---

## Non-Goals

- 不新建 `sh_item` 表或第二套独立收件箱/已读状态机。
- 不引入 Monaco、内置代码编辑器、远程 Shell 或原生 iOS/Android App（移动端继续以 PWA 一等体验承载）。
- 不增加高频定时 `git status/diff` 后台轮询。
- 不在 Web Push 中泄露明文业务正文。

---

## Implementation scope

- **Steward**：`apps/steward/src/schema.ts`（`084`）、`apps/steward/src/workspace.ts`（Snapshot 派生 `ThreadWorkflowView`）、`apps/steward/src/steward-card-actions.ts`、`apps/steward/src/quiet-policy.ts`、`apps/steward/src/push.ts`、`apps/steward/src/dispatch.ts`（返修守卫复核）。
- **Connector（Part C）**：`apps/connector/src/worker-diff.ts`（版本化 `patchDigest` 契约）、`apps/connector/src/worker-manager.ts`（可选期望版本校验与接管守卫）；`packages/protocol/src/git.ts`（新增可选字段）。
- **Workspace UI**：`apps/steward/ui/workspace.html`、`apps/steward/ui/workspace.js`、`apps/steward/ui/model.js`、`apps/steward/ui/fanout-view.js`、`apps/steward/ui/i18n.js`、`apps/steward/ui/workspace.css`，新增 `apps/steward/ui/activity-view.js`、`apps/steward/ui/diff-review-view.js`。

---

## Compatibility and rollout

- `084` 仅对 `sh_thread` 增加可空/默认值列，对旧历史 Thread 100% 向前兼容。
- Part A（Activity + 决策分层 + 移动端）与 Part B（Unified/Split Diff + `race/split` 对比）在 Wave 1 独立交付；Part C（版本绑定行级批注与返修）在 Wave 2 交付，且不要求旧 Connector 升级即可使用只读审阅，仅直发强版本一致返修要求新能力协商。

---

## Verification

1. **Activity 与角标一致性**：单 Thread 挂多张决策卡及无 Thread 决策卡共存时，顶栏、页面标题与移动端底栏红点严格一致；普通未读、Running 与非紧急 Suggestion 均不计入红点。
2. **Stale click 不执行与阻塞审批不位移**：Visit-locked 锁定排序期间，另一端关闭卡片或触发人工接管，锁定视图内卡片立即失效且点击返回明确拒绝；期间到达的新阻塞审批立即出现在独立固定区且不改变下方已锁定卡片的点击位置。
3. **Background 不提交与延迟路由动作保护**：低风险延迟 Undo 在页面 `visibilitychange` 隐藏/锁屏/断线后不会自动提交；高风险审批动作及携带 `deferredActionJson` 的 `ask:` 卡片不存在延迟自动提交路径。
4. **Diff 漂移与边界**：覆盖提交前文件修改、同文件重复代码片段、重命名、二进制与截断文件；验证 `stale diff` 拒绝返修、唯一行号漂移提示重定位、多重匹配拒绝盲发。
5. **返修守卫**：对只读 Worker、已替代 Worker、待选胜 Race Leg、已清理或人工占用工作树尝试直发批注返修，全部 fail-closed 拒绝；代码摘录含提示词注入文本时被严格隔离。
6. **UI 零注入门禁**：通过 `ui-modules.test.ts`（无 `innerHTML` 等 HTML sink、i18n 完备）、`web-workspace.test.ts`、`node --check apps/steward/ui/*.js` 及移动端/审阅路径 Playwright 冒烟测试。
7. **TLA+ 边界**：纯 UI 与读取派生不触及 `formal/EventDelivery.tla`；若 Part C 改变 Connector 持久化命令/报告事件序，须运行 `node scripts/verification/run-tla.mjs` 及全部负向对照。

---

## Consequences

- 外部用户获得一眼可控的全局态势与双栏代码审阅闭环，移动端审批误触率与通知噪音显著下降。
- 严格区分呈现层（0024）与长期硬事实层（0025），避免引入两套冲突的任务状态机；代价是 Part C 行级批注在脏工作区变动频繁时可能触发重确认，这是换取“绝不把过时批注发给错版代码”的必要成本。

## 增补（2026-12-28）

Activity 的 Role、项目和状态可组合并写入 URL。岗位归属完整展示，审核与扇出使用内联表单。截图标注先形成待确认草稿。
