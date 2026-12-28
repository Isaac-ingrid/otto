# Otto 岗位托管技能（Managed Role Skills）实施计划

状态：已完成并验收（2026-12-12；Stage 1–3 全部落地并通过 workerd / node 双运行时及 Playwright 浏览器端到端验证）。决策记录：[ADR-0012](../../adr/0012-managed-role-skills.md)（accepted）。
前置：[ADR-0010](../../adr/0010-resident-roles.md)（迁移 `070`–`071`）、[仓库技能目录](repo-skill-sync-and-catalog.md)、
[多智能体协同与质量门禁](multi-agent-orchestration-and-gates.md)（`054`–`057`）。
后续：[ADR-0013 有界岗位扇出](bounded-role-fanout.md) 依赖本计划 Stage 2 的注入接缝。

## 0. 评审结论落地（2026-12-12 方案审查）

| 审查问题 | 本计划处理 |
| :--- | :--- |
| 原方案把技能与蜂群合在一份 ADR | 拆为 ADR-0012（技能，先落地）与 ADR-0013（扇出） |
| 注入接缝不止一处，`buildRepoContextPrefix(repoId, deviceId)` 无 Role 上下文 | 6 处调用点统一传入技能上下文，逐处回归（§4.1） |
| `always_worker` 会污染盲审与顾问 | 门禁 `verifier`、PR 盲审、`advisor_consult` 一律不注入（§4.2） |
| 预算数字前后不一致（600/800 字、3×16 KiB > 24 KiB） | 统一：单份 `8 KiB`、单 Worker 最多 3 份且总计 `16 KiB`，超限拒派不截断；索引 `800` 字 |
| 普通派工建议未绑定技能版本 | 建议落库时记录 `{slug, sha256}`，批准时不一致返回 `skill_changed`（§4.4） |
| 成本数字未实测 | 改为 Stage 1 出口实测项（§6） |

## 1. 不变量

1. **仅 Owner 写**：技能库增删改与 Role 绑定只走控制面鉴权 + `sh_web_request` 幂等；不存在任何写/绑技能的模型工具。
2. **零磁盘写入**：托管技能只在 Steward SQLite；不写目标仓库，不碰机器全局技能目录；仓库技能语义不变。
3. **方法论不授权**：注入信封声明不能改变 `mode`、`inScope`、`doNotEdit`、provenance 或授权；`escapeMarkers` 过滤。
4. **门禁隔离不变**：盲审只看合同 + diff；顾问不继承岗位技能。
5. **不截断**：超出数量或字节上限直接拒绝派发并列出 slug。
6. **Home 零成本**：无绑定或非 Role 会话不渲染索引段落。

## 2. 阶段

- **Stage 1**：迁移 `073`、协议 schema、ledger、控制面 API、`otto-role-skills-index` 段落、`read_role_skill` 工具。行为：Role 能看能读，Worker 尚不注入。出口：段落成本实测。
- **Stage 2**：Worker 注入（6 处接缝）、`skillSlugs` 参数（`start_worker` / `spawn_committee` / `dispatch_plan` 分片）、建议版本绑定。
- **Stage 3**：控制面 `skills` 页签增加「托管技能」分区、Role 编辑器绑定列表、建议卡与时间线显示 `slug@sha` 徽章；Playwright 冒烟。

## 3. Stage 1：数据与 Role 侧

### 3.1 协议（`packages/protocol/src/role-skills.ts`）

- `MANAGED_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/`
- `MANAGED_SKILL_MAX_BYTES = 8 * 1024`，`MANAGED_SKILL_DESC_MAX = 160`
- `MAX_SKILLS_PER_ROLE = 12`，`ROLE_SKILL_INDEX_BUDGET = 800`
- `MAX_ATTACHED_SKILLS_PER_WORKER = 3`，`MAX_ATTACHED_SKILL_BYTES = 16 * 1024`
- `RoleSkillAttachModeSchema = z.enum(["always_worker", "on_demand", "role_only"])`
- `ManagedSkillUpsertSchema`（`strictObject`：`skillId?`、`slug`、`name`、`description`、`markdown`、`expectedSha256?`）
- `RoleSkillBindingSchema`（`roleId`、`skillId`、`attachMode`、`priority`）

### 3.2 迁移 `073_managed_role_skills`

```sql
CREATE TABLE IF NOT EXISTS sh_managed_skill (
  skillId TEXT PRIMARY KEY,                 -- 'skl_' + ulid()
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  markdown TEXT NOT NULL,                   -- LF 规范化，<= 8 KiB
  sha256 TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sh_role_skill_binding (
  roleId TEXT NOT NULL,
  skillId TEXT NOT NULL,
  attachMode TEXT NOT NULL DEFAULT 'on_demand',
  priority INTEGER NOT NULL DEFAULT 100,
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (roleId, skillId)
);
CREATE INDEX IF NOT EXISTS idx_sh_role_skill_role ON sh_role_skill_binding (roleId, priority);
```

按 `070`/`072` 写法：`hasTable` 守卫，幂等可重放。

### 3.3 Ledger（`apps/steward/src/ledger-role-skills.ts`）

- `skills.upsert / get / bySlug / list / remove(skillId, expectedSha256)`：写前跑与 Connector 同源的高置信密钥模式（`secret_detected`），CAS 不一致返回 `sha256_conflict`。
- 删除被绑定的技能：拒绝（`skill_in_use`，列出 Role），需先解绑；避免绑定悬空。
- `bindings.set(roleId, [{ skillId, attachMode, priority }])`：整组替换，校验 Role 存在且未归档、数量上限。
- `bindings.forRole(roleId)`：归档 Role 返回空。

### 3.4 控制面 API（`role-skills-api.ts`，挂在 `workspace-api.ts`）

| 接口 | 说明 |
| :--- | :--- |
| `GET /app/api/role-skills` | 技能库列表（不含正文）及各技能被哪些 Role 绑定 |
| `GET /app/api/role-skills/:skillId` | 单份正文 + `sha256` |
| `POST /app/api/role-skills` | `upsert` / `remove`（带 `expectedSha256`） |
| `POST /app/api/roles/:roleId/skills` | 整组设置绑定 |

全部会话鉴权 + 同源 + CSRF + `sh_web_request` 幂等。

### 3.5 段落与工具

- `otto-role-skills-index`：注册在 `ROLE_CHARTER_SECTION` 之后（`llm/extension.ts` sections 数组），复用 `resolveSessionRoleBinding`；缓存键为绑定集合 + `max(updatedAt)`。
- `read_role_skill(slug)`：`replay: "safe"`；`beforeTool` 从会话解析 `boundRole`，slug 未绑定即拒绝；加入 `isToolPermittedInRouteTurn` 白名单；`observer` 不屏蔽；Home 通过 `exposedToolRemovalNames` 移除。

## 4. Stage 2：Worker 注入与建议绑定

### 4.1 注入接缝（逐处改造）

`buildRepoContextPrefix(repoId, deviceId)` → `buildRepoContextPrefix(repoId, deviceId, skillCtx)`，`skillCtx = { roleId: string | null, explicitSlugs: string[], purpose }`：

| 调用点 | 路径 | `purpose` | 是否注入 |
| :--- | :--- | :--- | :--- |
| [`dispatch.ts`](../../../apps/steward/src/dispatch.ts) `startNewSession`（~1334） | 新 Worker / 跨会话接力 | `worker` | 是 |
| `dispatch.ts` `dispatchApprovedProposals`（~1452） | Worker 发起的 readonly proposal / `advisor_consult` | `proposal` / `advisor` | 否（由 Worker 发起，不属 Role 派工） |
| `dispatch.ts` `spawnCommittee`（~1685） | 会诊成员 | `committee` | 是 |
| `dispatch.ts` `runBuilderQualityGateInner`（~2146） | 质量门禁异构 `verifier` 盲审 | `gate_verifier` | **否**（保持「合同 + diff」隔离） |
| [`parallel-groups.ts`](../../../apps/steward/src/parallel-groups.ts)（~592） | `split` / `race` 分片 | `leg` | 是 |
| `parallel-groups.ts`（~842） | pipeline architect | `architect` | 是 |

门禁 `verifier` 虽然经过此接缝（继续拿仓库笔记与仓库技能路径），但 `purpose = 'gate_verifier'` 时跳过岗位技能；PR 盲审（`pr-blind-review.ts`）不经此接缝。新增测试断言两者 Prompt 均不含岗位技能信封。`purpose` 为必填参数，新增调用点不填即编译失败，避免日后漏判。

### 4.2 解析规则

1. Role 来源：Role 会话 → `boundRole`；Home 派往 Role 拥有的 Thread → `thread.ownerRoleId`（Role 为 `active | paused`）；否则无 Role。
2. 集合：`always_worker` 绑定 ∪ `explicitSlugs`，去重，按 `priority` 排序。`role_only` 出现在 `explicitSlugs` 中 → 拒绝。
3. 校验：Role 会话的显式 slug 必须已绑定；Home `user:` 可点名任意库内技能；超数量或字节上限 → 拒绝派发（`skill_limit_exceeded`，附 slug 与字节数）。
4. 渲染：放在仓库上下文块之后、任务正文之前；时间线 `dispatch` 条目的 meta 记录 `skills: [{slug, sha256}]`。
5. 续用同一会话（`action: "resume"`）不重复注入。

### 4.3 工具参数

`start_worker`、`spawn_committee`、`dispatch_plan.legs[]` 与 `architectProfile` 旁新增可选 `skillSlugs: string[]`（`maxItems: 3`）。工具描述写明：常驻 `always_worker` 自动附带，无需重复点名。

### 4.4 建议版本绑定

- `ProposedStartWorkerActionSchema` 增加 `skillSlugs?`。
- `suggest_role_action` 落库时按 §4.2 解析最终技能集合，把 `[{slug, sha256}]` 写进建议元数据；卡片展示。
- 批准（`role-suggestions-api.ts`）时重算；任一 hash 不同或技能被删 → `409 skill_changed`，提示刷新重建建议。

## 5. Stage 3：工作台

遵循 ADR-0002：只用 `dom.js` 的 `h()`，零 HTML sink、零内联样式、中英词条对称。

- 控制面 `skills` 页签：分为「托管技能（跨仓）」与「仓库技能（磁盘）」两区；托管区支持新建、编辑（`expectedSha256` 冲突提示）、删除（被绑定时显示占用的 Role）。
- Role 编辑器：技能多选 + `attachMode` + 拖拽或数字 `priority`；显示索引字符预估是否超 800。
- 建议卡、Thread 时间线派发条目：`slug@sha 前 7 位` 胶囊徽章。

## 6. 验证

| 阶段 | 必跑 | 新增测试 |
| :--- | :--- | :--- |
| Stage 1 | `corepack pnpm -r typecheck`、`typecheck:node-host`、`test/schema.test.ts` | 迁移幂等；slug 唯一；密钥拦截；CAS 冲突；删除被绑技能被拒；绑定上限；归档 Role 绑定失效、恢复后生效；API 鉴权/CSRF/幂等；索引段落只在有绑定的 Role 会话渲染、Home 与归档 Role 为 `undefined`；索引 ≤ 800 字截断与「另有 N 个」；`read_role_skill` 跨 Role 拒读、`route:` 与 `observer` 放行 |
| Stage 1 出口 | 段落成本实测 | 仿照 `roles-benchmark.test.ts` / `projects-benchmark.test.ts`：同一 Role 会话 0 / 6 / 12 个绑定的输入字符与近似 token，记入 §7 |
| Stage 2 | 上述 + `STEWARD_TEST_RUNTIME=node` | 6 处接缝逐一断言注入或不注入；盲审 / advisor 不含技能信封；超限拒派不截断；`role_only` 点名被拒；Home 派往 Role Thread 继承 `always_worker`；归档 Role 不注入；resume 不重复注入；时间线记录 `slug@sha`；建议 `skill_changed` |
| Stage 3 | `node --check apps/steward/ui/*.js`、`test/ui-modules.test.ts`、`test/web-workspace.test.ts`、Playwright | 零 HTML sink、i18n 对称；新建技能 → 绑定 Role → Role 派工 → Connector 实际收到的首轮 Prompt 含技能正文（检查命令内容，不看 toast） |

TLC：不涉及 `event_inbox` / `worker_ack` / `event_gap`，按 [`formal/README.md`](../../../formal/README.md) 不运行。

## 7. 成本实测记录

基于 `apps/steward/test/role-skills-benchmark.test.ts`（同一 Role 会话 0 / 6 / 12 份技能绑定及 Home 对照，含 `pi-durable` XML 段落标签 51 字符开销）：

| 场景 | `otto-role-skills-index` 字符数 | 暴露工具数 | 工具 Schema 字符 | 系统+工具+输入总字符 | 近似输入 Token（chars / 3.2） | 相对 0 技能增量 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `role_0_skills`（Role，0 绑定） | `0`（省略） | 40 | 27,883 | 34,243 | ~10,701 | 基线 |
| `role_6_skills_t1`（Role，6 绑定，首轮） | `584`（`<= 800`） | 40 | 27,883 | 34,827 | ~10,884 | **+1.7%** |
| `role_6_skills_t2`（Role，6 绑定，二轮缓存命中） | `584`（字节完全一致，`cacheHits=1`） | 40 | 27,883 | 35,228 | ~11,009 | 缓存命中 |
| `role_12_skills`（Role，12 绑定上限，含「另有 N 个」） | `739`（`<= 800`） | 40 | 27,883 | 34,985 | ~10,933 | **+2.2%** |
| `home_session`（Home 会话对照） | `0`（省略） | 39（移除 `read_role_skill`） | 26,907 | 32,762 | ~10,239 | 零额外税 |

结论：开启托管技能后，即使绑满 12 份技能，常驻提示增量也控制在 `+2.2%` 以内，且跨轮次字节稳定可命中提示词缓存；Home 与 0 绑定 Role 零额外开销。

## 8. 落地后同步

- `CONTEXT.md`：新增 **Managed skill（托管技能）** 词条，与 **Repository skill** 区分；**Resident Role** 词条补「may bind managed skills」。
- ADR-0012 状态改为 accepted 并注明实施进度。

## 9. 开放问题

1. Home 是否也需要一个只读的 `read_managed_skill`（读任意库内技能）？当前方案不给，Home 只能在派工时点名。
2. 技能是否需要版本历史（回滚）？V1 只保留当前版本 + 时间线中的 `sha256` 审计。
