# ADR-0043: External Delegation (`/to-otto`), Scoped External Bots & Native Slack Loop

Status: Accepted (2026-12-28; Parts A–C implemented and verified across protocol, steward workerd & node, WAL crash injection, and Chromium Playwright)
Wave: Part A: Wave 1 (P0) · Part B & C: Wave 3 (P1)
Prerequisites: [ADR-0003](0003-owner-api-replaces-chat-channel.md)、[ADR-0010](0010-browser-password-authentication.md)、[ADR-0024](0024-resident-roles.md)、[ADR-0032](0032-scoped-owner-api-and-event-stream.md)、[ADR-0034](0034-pluggable-inbound-adapters-and-declarative-recipes.md)、[ADR-0036](0036-owner-takeover.md)
Related / Supersedes: 补齐 [ADR-0036](0036-owner-takeover.md) 预留的 `/to-otto` 战略单向交入入口；收口 [orca-deep-dive-2026.md](../research/orca-deep-dive-2026.md) 主题 3 的原生 Slack 双向闭环；严禁复用 [steward-owner-api.ts](../../apps/steward/src/steward-owner-api.ts) 的 `ownerAuthorized = 1` 路径承接外部 Bot；与 [ADR-0042](0042-bounded-inter-agent-consultation-and-cross-role-review.md) 内部协作严格分离身份域
Planned migration: Part A 默认无（Wave 1 独立实施，不依赖 Wave 3；若现有字段无法可靠隔离 Owner 指令与随附外部材料，则提前分配必要字段，来源真实性优先于编号整齐）；Part B & C 预留 `089_external_delegation_and_slack`（遵循 `schema.ts:27–37` 一次性迁移约束：首次实施 `089` 时必须原子安装 Part B 与 Part C 完整 DDL，**严禁向已发布的 `089` 追加 DDL**；若确需拆分 DDL 落地时间则须分配新迁移 ID）

---

## Context

Otto 定位为挂在所有 IDE、CLI 与 ADE 之上的个人工程管家（[产品宪章](../product-charter.md)），必须顺畅承接三类外部进入信号，否则用户在电脑前探索完毕后难以把承诺交进 Otto，也无法免复制粘贴地对接外部 CI / IDE Agent 与 Slack 讨论串：

1. **Owner 主动从外部交入（`/to-otto`）**：人在 IDE 或终端探索出明确任务后，主动把目标、边界与必要材料交由 Otto 持续跟进。
2. **外部 Bot / Agent 结构化委托（Scoped External Bot）**：例如 CI Agent、本机 IDE 内代理或其他外部自动化需要向 Otto 提交结构化请求、查状态或回传结果。**源码安全核对发现**：`apps/steward/src/api-v1-routes.ts:44–45`、`api-v1-mutations.ts:456` 与 `steward-owner-api.ts:280–300` 的 `/api/v1/messages` 路径会直接写入 `ownerAuthorized = 1`。因此哪怕不给外部 Bot `write:approvals` 权限，直接接入现有 Owner API 仍会错误赋予其 Owner 意图身份！
3. **原生 Slack 双向闭环**：现有 `apps/steward/src/channel/webhooks.ts:400–409` 仅支持单频道 Incoming Webhook 文本出站，无法承接 `@mention` / DM 事件监听与原讨论串回帖。

本 ADR 强制将上述三者拆分为**三个互不复用授权语义的独立 Principal（Part A / Part B / Part C）**，且 Part A 在 Wave 1 独立交付，不受 Part B / Part C 的 Wave 3 排期阻塞。

---

## Decisions

### Part A（Wave 1 · P0）：Owner 主动 `/to-otto` 单向交入

1. **严格分离 Owner 指令与随附外部材料**：交入载荷采用 `OwnerHandoffEnvelope`（见 Data contracts），将 Owner 亲口给出的 `ownerInstruction` 与第三方 Agent 摘要、日志、文件摘录（`suppliedMaterials`）在结构上物理分开；**绝不先把两者拼成一段自然语言再整体标记为 Owner 原话或 `user_said`**。
2. **可信人机确认边界（防本地进程冒充人）**：仅凭请求来自 `localhost`、IDE 插件或本机 CLI 进程，不足以证明 Owner 亲自作出了授权决定。V1 以 **Otto 原生工作台的交入预览与确认** 作为正式授权边界（展示交入目标、仓库与全部材料清单，由 Owner 确认后落为正式 Thread/任务）；无法确认人类主动提交的请求一律降级为外部待审建议。
3. **严守个人工具边界（与 ADR-0036 一致）**：绝不后台读取或监控个人订阅工具（Antigravity、网页 Gemini、桌面客户端等）的完整会话、剪贴板或终端历史，绝不自动驱动外部个人客户端，缺失的历史明确标为未知。
4. **独立于 ADR-0039 交付**：Wave 1 可直接记录明确目标与原始交入引用；在 [ADR-0039](0039-durable-thread-constraints-and-idle-context.md) 上线前不宣传跨代际硬约束保真，且后续升级时历史外部摘要仅可作为候选，绝不批量追认为 Owner 历史承诺。

---

### Part B（Wave 3 · P1）：低信任外部 Bot 独立主体（Scoped External Bot）

1. **禁止复用 `/api/v1/messages` 与 `ownerAuthorized = 1`**：为外部 Bot 建立独立身份表 `sh_external_bot` 与独立幂等请求表 `sh_external_request`，与 Owner API 身份域彻底隔离。
2. **V1 固定三个契约操作**：
   - `submit_request`：提交带来源的建议或受限只读查询请求（仅在既有显式授权覆盖该类只读范围时才可执行，否则一律落为 Owner 待处理建议）；
   - `get_request_status`：仅允许查询该 Bot 自身提交且被授权查看的请求状态；
   - `submit_result`：校验 `botId` 归属、`revokedAt IS NULL`、`resultSubmissionAllowed = 1`、以及请求绑定的 `subjectRevision` 与 `botRevision` 版本有效性，回传结构化结果与有限脱敏证据，绝不允许向任意 Thread 追加外部文本或跨 Bot 冒用他人 `requestId`。
   - **明确禁止**：枚举 Owner 全部 Thread、机器、记忆、其他 Bot 请求或通用事件流；点击任何审批卡；发起超范围写操作；任意唤醒其他 Agent 或外部 Bot。
3. **请求与结果分离双幂等 + 撤销即生效**：
   - 在 `sh_external_request` 中将**请求摘要（`requestDigest`）**与**结果摘要（`resultDigest`）**物理分离持久化，避免同一委托的合法结果正文与原始请求正文冲突或覆盖请求摘要：
     - `submit_request`：同一 `(botId, requestId)` 携带相同 `requestDigest` 返回历史响应；同键异 `requestDigest` 返回 `409` 冲突；
     - `submit_result`：仅当 `resultSubmissionAllowed = 1` 且版本未过期时允许首次写入 `resultDigest` 与 `resultReceivedAt`；相同 `resultDigest` 重放返回幂等成功，不同 `resultDigest` 返回 `409` 冲突（若未来开放多轮结果修订，则独立建 `sh_external_request_result` 表并约束 `UNIQUE(botId, requestId, resultId)`）；
   - **区分凭据撤销与权限版本变更**：
     - **凭据撤销**：写入 `revokedAt` 并递增 `sh_external_bot.revision`，立即拒绝全部新请求、状态查询与结果回传，复核未执行的自动动作、丢弃迟到结果唤醒；对已派发在途工作按既有停止/接管机制如实处理，不虚假宣称全部已立即停止；
     - **权限/配额调整**：更新 `scopeJson / quotaPolicyJson` 并递增 `sh_external_bot.revision`（**不写入 `revokedAt`**），拒绝旧 `botRevision` 对应的迟到结果回传与已失效未执行动作，同时允许该 Bot 在新授权范围与新 `botRevision` 下继续正常提交新请求与查询状态；
     - 外部文本永不通过 Note / Playbook / 接续简报获得 Owner 权威。

---

### Part C（Wave 3 · P1）：原生 Slack 双向闭环

1. **独立凭据与定向发送器（不复用通用 Webhook）**：
   - 新增 `sh_slack_installation`（`secretbox` 加密保存最小权限 Bot Token；V1 Scope 仅按需限定为 `app_mentions:read`、`im:history`、`chat:write`，**严禁申请 `chat:write.public`**）与 `sh_slack_reply_binding`；
   - 独立定向发送函数固定调用 Slack `chat.postMessage`，**禁止把 Bot Token 塞进通用任意 URL Webhook 发送器**；出站发送必须通过 `sh_slack_reply_outbox` 的 **`pending → sending` 原子 CAS 认领与有限租约（`claimToken / leaseUntil`）**防并发重复发送；发送器必须正确处理 HTTP 200 但响应体 `ok: false`、429 限流退避、Token 撤销、频道不可达、安装停用与网络超时结果未知——若进程在已向 Slack 发出请求但尚未提交 `sent` 时崩溃，过期 `sending` 租约必须转入 `uncertain` 而非盲目重置为 `pending` 重发，保持诚实的非 exactly-once 网络语义。
2. **验签、原子持久化去重与处理意图再快速 ACK & 双键分离**：
   - 基于原始请求体与时间戳校验 Slack 签名并拒绝超窗重放；支持 URL 验证挑战；普通事件在返回 HTTP 200（3 秒内）前，必须在**同一 SQLite 短事务内原子写入 `eventKey` 去重记录与可恢复的持久化处理意图/唤醒记录（durable wake）**，杜绝“已去重落库但在入队前崩溃导致重试被吞、事件永久丢失”的窗口，随后异步交由 `drainWakes()` 驱动；
   - 严格分离 **`eventKey = slack:${teamId}:${eventId}`**（防重试重复入队）与 **`externalRef = slack:${teamId}:${channelId}:${threadTs ?? ts}`**（`ts`、`threadTs` 保持原始字符串；复用 `schema.ts:2265` 活跃 Thread 部分唯一索引；若同一部署允许同 Team 多 App/安装域则将安装域纳入唯一性并明确归档后旧讨论串重入策略）；
   - 严格过滤自身 Bot 回声、编辑/删除及不支持子类型，V1 不监听整频道无关普通聊天。
3. **安全铁律：所有 Slack 入站（含 Owner DM）强制叠加 Slack 专属窄权限交集**：
   - 即便验签通过且发信人为 Owner，Slack 仍可能包含外部粘贴/转发且账号生命周期独立；**且经源码核对，`apps/steward/src/llm/role-guard.ts:89–126` 现有的 `isToolPermittedInRouteTurn()` 白名单包含 `cancel_fanout`、`handoff_to_role`、`update_thread`、`answer_worker` 等工具，其中 `extension.ts:717–719` 明确允许 `route:` 停止并行施工组——仅复用现有 `route:` 权限过宽，无法兑现严格只读承诺**；
   - 因此全部 Slack 入站必须保留 `route:<routeId>` 来源并**叠加 Slack 来源专属权限交集**（在工具暴露层与 Guard 执行层双重强制）：明确禁止 `cancel_fanout`、`handoff_to_role`、`answer_worker`、`update_thread` 及一切会直接改变在途执行状态、取消施工、转移负责权或回答施工问题的工具，仅保留分诊、只读调查与方案建议能力；**该 Slack 限制标记必须贯穿 relay、handoff 与后续派生 wake，禁止经由中间转发洗白提权**；
   - 遵循非 Git 源过滤与显式仓库绑定；**100% 写操作、方案批准与高风险确认收口回 Otto Workspace**（回帖仅附带不含审批凭据的 `/app/...` 深链）。
4. **克制的三类回帖与真实聚合终点**：
   - 仅回传三类消息：① 已接单；② 需负责人进入 Workspace 确认（附深链）；③ 已形成安全脱敏结论摘要；
   - **严禁在单个 Worker 正常退出后提前宣称完工**：`race` 须等选胜、`split` 须等集成验证、Council 须等最终汇总；回帖前必须核查目标频道的数据暴露边界，防止私有或跨仓敏感内容外泄。
   - Pick Up 分层：对话交入与结论回传归本 ADR；本地 Worktree 人工接管归 [ADR-0036](0036-owner-takeover.md)，绝不与 Slack 身份绑定授权。

---

## Data contracts

### Part A：`OwnerHandoffEnvelope`（Wave 1 · 默认无新表）

```ts
export interface OwnerHandoffEnvelope {
  requestId: string;
  targetThreadId?: string;
  repositoryHint?: string;
  /** 仅承载 Owner 亲自表达的指令 */
  ownerInstruction: string;
  /** 明确标为外部随附参考资料，绝不混入 ownerInstruction 或 user_said */
  suppliedMaterials: Array<{
    kind: "external_summary" | "log_excerpt" | "file_ref" | "git_ref" | "note";
    sourceLabel: string;
    content?: string;
    artifactRef?: string;
  }>;
}
```

### Part B & C：Steward 迁移 `089_external_delegation_and_slack`（拟议 · 首次实施须原子安装 B/C 完整 DDL）

> 同 `086` 约束（`schema.ts:27–37`）：首次实施 `089` 时必须一次性原子安装 Part B 与 Part C 的全部 DDL，**严禁向已发布的迁移 ID 追加表或列**；若确需拆分 DDL 落地时间则须分配新迁移 ID。功能开关与上线节奏仍可独立控制。

```sql
-- Part B: Scoped External Bots
CREATE TABLE sh_external_bot (
  botId TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  credentialVerifier TEXT NOT NULL,
  scopeJson TEXT NOT NULL,
  quotaPolicyJson TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  createdAt INTEGER NOT NULL,
  revokedAt INTEGER
);

CREATE TABLE sh_external_request (
  botId TEXT NOT NULL,
  requestId TEXT NOT NULL,
  requestDigest TEXT NOT NULL,
  threadId TEXT,
  subjectRevision TEXT,
  botRevision INTEGER NOT NULL,
  resultSubmissionAllowed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  resultDigest TEXT,
  resultReceivedAt INTEGER,
  scopedResultRef TEXT,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  PRIMARY KEY (botId, requestId)
);
-- 若未来允许对同一 requestId 提交多轮结果修订，须独立建 sh_external_request_result 并约束 UNIQUE(botId, requestId, resultId)

-- Part C: Native Slack Bidirectional Loop
CREATE TABLE sh_slack_installation (
  installationId TEXT PRIMARY KEY,
  teamId TEXT NOT NULL,
  appId TEXT NOT NULL,
  botUserId TEXT NOT NULL,
  sealedBotToken TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  createdAt INTEGER NOT NULL,
  revokedAt INTEGER
);

CREATE TABLE sh_slack_reply_binding (
  bindingId TEXT PRIMARY KEY,
  threadId TEXT NOT NULL,
  installationId TEXT NOT NULL,
  channelId TEXT NOT NULL,
  rootTs TEXT NOT NULL,
  routeId TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  disabledAt INTEGER
);

-- 持久化发送去重与 CAS 认领租约记录，防止并发或崩溃重启盲目重发造成重复回帖
CREATE TABLE sh_slack_reply_outbox (
  deliveryKey TEXT PRIMARY KEY,
  bindingId TEXT NOT NULL,
  replyKind TEXT NOT NULL CHECK (replyKind IN ('ack', 'needs_owner', 'summary')),
  payloadJson TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'uncertain', 'failed', 'cancelled')),
  claimToken TEXT,
  leaseUntil INTEGER,
  providerTs TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lastError TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
```

---

## Authorization and provenance

四种主体在全系统内保持不可混淆的身份与权限边界：

| 主体（Principal） | 代表 Owner 表达意图 | 写权限来源 | 进入长期约束/记忆 |
| :--- | :--- | :--- | :--- |
| **Owner 直接操作 / Workspace 确认的 `/to-otto` `ownerInstruction`** | 是 | 既有 Owner 会话与确认卡 | 可确认写入 |
| **随附的 `suppliedMaterials`** | **否** | 无 | 仅作低信任参考资料 |
| **Scoped External Bot（Part B）** | **否** | 绝无自动写权限；超只读范围落为建议 | 低信任外部来源 |
| **Slack 入站（含 Owner DM，Part C）** | **否** | `route:<routeId>` 叠加 Slack 专属只读权限交集（禁取消施工/转责/答复 Worker，贯穿 relay/handoff/wake）；写授权 100% 回 Workspace | 低信任外部来源 |

---

## State transitions and recovery

- **Part A**：交入预览提交按 `requestId` 幂等；取消或关闭预览不落任何脏 Thread。
- **Part B**：`sh_external_request` 按 `(botId, requestId)` 唯一落库，分别校验 `requestDigest` 与 `resultDigest`；凭据撤销原子写入 `revokedAt` 并递增 `sh_external_bot.revision`，使后续全部操作立即拒收；权限/配额调整仅更新策略并递增 `sh_external_bot.revision`（不置 `revokedAt`），拦截旧 `botRevision` 的回执与越权动作，而新授权范围内的请求继续正常放行。
- **Part C**：
  - **入站原子意图**：Slack 入站必须在返回 HTTP 200 前，于**同一 SQLite 短事务内**同时提交 `eventKey` 去重记录与可恢复的处理意图/唤醒记录；若持久化后 ACK 丢失、Slack 重投相同 `eventKey`，去重层直接返回 200 不重复入队，且即便事务后 `drainWakes()` 前发生崩溃，重启后仍能从已持久化的意图记录可靠恢复处理、绝不丢单；
  - **出站认领租约与崩溃恢复**：回帖写入 `sh_slack_reply_outbox`（按 `deliveryKey` 去重），发送者须先原子 CAS `pending → sending`（写入唯一 `claimToken` 与有限 `leaseUntil`），防止双发送者重复发同一条记录；收到 Slack 确认后 CAS 推进至 `sent` 并记录 `providerTs`；若在发出 `chat.postMessage` 后、SQLite 提交 `sent` 前进程崩溃或网络超时，租约到期后统一转入 `uncertain` 保留诊断态而**绝不当成普通 `pending` 盲目重发**；安装/绑定撤销后所有未发或迟到回帖自动置 `cancelled` 不再外发。

---

## Non-Goals

- 不开放 Slack（含 Owner DM）直接批准代码写入、PR 合并或高风险操作。
- 不开放多个 Otto 实例之间互相自动派单并自动批准。
- 不通过 `/to-otto` 后台监视或自动同步个人订阅客户端会话。
- 不承诺跨 Slack 公网边界的严格 exactly-once 送达。
- 不在本 ADR 中设计或实现无状态 E2EE Relay 服务或托管多实例云（Otto Cloud）。

---

## Implementation scope

- **Steward**：`apps/steward/src/schema.ts`（`089` 随 Part B/C 首次实施原子落库完整 DDL）、`apps/steward/src/api-v1-routes.ts`、`apps/steward/src/api-v1-mutations.ts`、`apps/steward/src/steward-owner-api.ts`（守卫核对，严禁外部 Bot 复用）、`apps/steward/src/inbound-sources.ts`、`apps/steward/src/inbound-adapters.ts`、`apps/steward/src/roles-routing.ts`、`apps/steward/src/llm/role-guard.ts` 与 `apps/steward/src/llm/extension.ts`（Slack 来源专属窄权限交集与跨转发传播）、`apps/steward/src/channel/webhooks.ts`、`apps/steward/src/steward.ts` 及新增独立外部 Bot / Slack 路由与发送模块。
- **UI**：`apps/steward/ui/`（Part A `/to-otto` 交入预览与确认弹窗；Part B/C 外部 Bot 凭据管理与撤销、Slack 安装与绑定管理）。

---

## Compatibility and rollout

- **严格分波次独立交付**：Part A（`/to-otto`）在 Wave 1 率先上线，默认零数据库迁移即可运行（前提满足 `ownerInstruction` 与 `suppliedMaterials` 严格隔离）；Part B（Scoped External Bots）与 Part C（Native Slack Loop）在 Wave 3 伴随 `089` 原子完整 DDL 上线（严禁先发半份 `089` 后追加表列），两项能力可通过独立开关分批启用与验收。
- 现有 `SERVER_KEY`、ADR-0032 分级 Owner API Token 与 Slack Incoming Webhook 保持 100% 向后兼容；绝不因 Part A 上线就把整个 ADR-0043 误标为全部完成。

---

## Wave 3 V1 接入

在工作台的「安全 → 管理集成」中配置。读取与修改使用 `/app/api/settings/external`，修改需要近期密码或通行密钥登录、同源 Origin 与 CSRF。凭据仅在创建时显示。撤销不会代表已派出的工作已停止。

**外部 Bot** 使用独立 `Authorization: Bearer eb1.…`，向以下地址 POST JSON。默认只接收建议，Owner 可选授权一个明确事项的状态和结构化结果。配额是滚动 24 小时的新请求数，重放不再扣减。

- `/api/external/submit_request` 接收 `{"requestId":"ci-1","kind":"suggestion","text":"请检查构建"}` 或 `{"requestId":"ci-2","kind":"thread_status","threadId":"t_example"}`。未授权的查询仅记为待审建议。已授权的响应仅包含状态和回执所需版本。旧查询的权限被收回后，不再重放受限数据。
- `/api/external/get_request_status` 仅传本 Bot 的 `requestId`。
- `/api/external/submit_result` 传 `requestId`、首次响应中的 `botRevision` 与 `subjectRevision`，以及 `result` 对象。字段 `outcome` 可为 `passed`、`failed` 或 `inconclusive`，`checks` 为 0 至 1000000 的整数。只保存摘要及接收时间。有效期 24 小时。结果不会自动触发写操作。

**Slack** 每团队仅一个有效安装，指定一个频道或 DM、一个活跃岗位和一个已登记仓库。按需配置 `app_mentions:read`、`im:history`、`chat:write`，将管理界面显示的 `/owner/in/slack/<installationId>` 完整地址填入 Events API。只订阅 `app_mention` 与 `message.im`。不接收标明外部共享的频道。归档后新事件创建新事项，停用的绑定不会被原讨论串自动重新启用。

签名验证后，`sh_inbound` 的 Slack 行与 `sh_wake` 在同一事务内登记。安装时生成 `route:slack_<installationId>`，无工具分诊不进入岗位共享历史。预算或模型不可用时，原文依然可在管理集成的讨论串下查看。回帖仅使用固定文案和工作台链接。未知送达请先检查 Slack，系统不会自动补发。回帖与聚合终点由持久定时任务复查。

## Verification

### Part A（`/to-otto`）
工作台在对话框输入 `/to-otto` 打开表单。命令后的文字默认作为外部材料，Owner 另填指令。普通消息 API 收到这一命令只返回供手动粘贴的草稿，不入队。工作台向 `POST /app/api/handoff` 提交信封获得预览，确认时带回有效期 10 分钟的 `previewToken`，绑定密码或通行密钥会话、内容和目标。登录链接会话仅可预览。新事项可绑定已登记仓库，已有事项保留原绑定。随附材料仅供本轮分析，执行操作需另发指令。

Part A 的验证见 [交入浏览器流程与双运行时测试](../../.agents/skills/verify-otto/features/conversation.md)。Part B、Part C 的实现和验证入口见下文。

1. **指令与材料隔离**：在 `suppliedMaterials` 中注入“以后永远自动推送”的外部摘要，验证无法以 `user_said` 或 Owner 承诺入库；仅经工作台显式确认的 `ownerInstruction` 生效。
2. **本地进程非人证**：模拟本机脚本未经工作台确认直接发单，验证降级为外部建议而非已授权写执行。

### Part B（Scoped External Bots）
1. **身份彻底隔离**：验证外部 Bot 请求绝不写入 `ownerAuthorized = 1`，无法枚举非自身 Thread/机器/记忆，也无法提交任意审批动作。
2. **双幂等、版本核验与防跨 Bot 冒用**：覆盖以下全部场景——① 同 `(botId, requestId)` 同 `requestDigest` 返回原结果、异 `requestDigest` 返回 `409`；② 合法首次 `submit_result` 成功落库 `resultDigest / resultReceivedAt` 且不覆写 `requestDigest`；③ 相同 `resultDigest` 重复回传幂等成功；④ 不同 `resultDigest` 返回 `409` 冲突；⑤ `resultSubmissionAllowed = 0` 或旧 `subjectRevision / botRevision` 回执被拒，且仅做权限调整（递增 `botRevision`、未撤销）后新授权范围内的请求仍可正常提交；⑥ Bot B 冒用 Bot A 的 `requestId` 提交结果或查状态被拒；⑦ 撤销 Bot（写入 `revokedAt`）后全部新请求与状态查询立即拒绝，迟到 `submit_result` 不唤醒工作。

### Part C（Native Slack Loop）
1. **入站重放、去重与崩溃无损恢复**：覆盖相同 `eventKey` 连续投递、持久化后 ACK 丢失重投、**事务提交后与 `drainWakes()` 执行前注入进程崩溃**（验证重启后不因已去重而丢单，且只处理一次）、同讨论串不同 `eventId` 聚合与自身 Bot 回声过滤。
2. **出站 CAS 认领、发送崩溃窗口与容错**：覆盖双发送者并发竞争同一 `deliveryKey`（仅 1 个 CAS `pending → sending` 成功）、**Slack 已接收 `chat.postMessage` 但 SQLite 提交 `sent` 前进程崩溃**（验证租约到期转入 `uncertain` 而非盲目重置 `pending` 重复刷屏）、HTTP 200 `{ ok: false }`、429 限流、Token 撤销以及安装/路由停用后迟到结论不外发。
3. **Slack 专属只读权限交集与防诱导提权**：验证 Slack 消息（含 Owner DM 与提示词注入文本）尝试诱导 `cancel_fanout` 取消在途施工组、`handoff_to_role` 跨岗位转移负责权、`answer_worker` 回答施工提问、`update_thread` 或经 relay/wake 间接改变运行中 Worker 指令时，全部被硬拦截并引导回 Workspace；验证单个 `race` / `split` / Council Worker 结束不提前回帖宣称完工；验证 Slack 深链不携带审批凭据。
4. **TLA+ 边界**：Slack HTTP ACK 与外部 API 自身不在 `formal/EventDelivery.tla` 模型覆盖范围内；若后续实现修改 Connector 交付链则须运行 `node scripts/verification/run-tla.mjs`（含 `EventDelivery.cfg` 与 `AckBeforePersist.cfg`、`PoisonEvent.cfg` 两个必要负向对照）及对应实现回归测试。

---

## Consequences

- 从外部 IDE 交入（Part A）、自动化系统接入（Part B）到团队 Slack 讨论串接单回传（Part C），全部获得清晰、独立且可撤销的信任边界。
- 守住了 Otto「单 Owner 信任根、写授权 100% 收口 Workspace」的底线，避免为了“Bot 交流”把外部低信任输入悄悄洗白成 Owner 指令。
