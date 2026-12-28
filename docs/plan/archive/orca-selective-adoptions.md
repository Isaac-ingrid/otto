# Otto 从 Orca 选择性采纳的改进方案（Orca Selective Adoptions）

状态：六个阶段已实现（2026-12-28 核对）。[ADR 索引](../../adr/README.md) 分列决策、实现与验证依据，以下保留原设计与验收要求。
决策记录：
- [ADR-0016](../../adr/0016-cross-engine-in-place-handoff.md)（跨引擎冷/温原地接力与本机 L1 Checkpoint 自动注入，Accepted / Implemented）
- [ADR-0017](../../adr/0017-sandboxed-html-artifacts-and-visual-evidence.md)（零信任沙箱 HTML 决策/验收页、截图证据资产与宿主确认回传，Accepted / Implemented）
- [ADR-0018](../../adr/0018-scoped-owner-api-and-event-stream.md)（分级权限 Owner API Token 与休眠友好型增量状态流，Accepted / Implemented）
- [ADR-0019](../../adr/0019-redacted-artifact-share-links.md)（带时效、可撤销、二次脱敏的 Artifact 只读外链，Accepted / Implemented）
- [ADR-0020](../../adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md)（Linear / 通用 HMAC 入站源与账本化声明式 `SquadRecipe`，Accepted / Implemented）
- [ADR-0021](../../adr/0021-connector-graceful-drain-upgrade.md)（Connector `--drain` 优雅排空与无中断升级，Accepted / Implemented）

前置：[ADR-0001](../../adr/0001-otto-foundation-baseline.md)、[ADR-0004](../../adr/0004-native-windows-connector.md)、[ADR-0007](../../adr/0007-local-agent-model-selection.md)、[ADR-0008](../../adr/0008-report-labels-worktree-hooks-and-readonly-proposals.md)、[ADR-0010](../../adr/0010-resident-roles.md)、[ADR-0013](../../adr/0013-bounded-role-fanout.md)、[ADR-0014](../../adr/0014-local-agent-account-slots.md)、[ADR-0015](../../adr/0015-always-on-governance-and-quiet-routing.md)。

---

## 0. 设计收敛与源码核对记录

参考对照对象为 [`stablyai/orca`](https://github.com/stablyai/orca)（曾为 `ADR-0014` 账号槽位镜像与凭据隔离提供参考）。本计划提取其在**跨引擎原地接力、富交互 HTML 决策/视觉验收产物、对外可编程状态流与只读分享、工单入站扩展及无中断升级**上的高价值机制，并严格按 Otto 的**单文件 SQLite 双运行时（Cloudflare Workers DO + Node 24 VPS）**与**零运行时依赖 Connector** 约束完成架构重构。

### 0.1 对照真实代码库的 4 项关键架构修正

| 源码核对发现 | 位置 | 本方案架构修正 |
| :--- | :--- | :--- |
| Steward 必须同时运行在 Cloudflare Durable Object (`workerd`) 与 Node 24 (`node-host`) 上，无跨环境本地磁盘目录；现有产物统一走 `sh_artifact` SQLite 表并受 `ledger-retention.ts` 裁剪；且 WS 单帧上限为 `512 KiB`（`DEFAULT_CONNECTOR_MAX_MESSAGE_BYTES`），超限事件会被 `events.ts` 隔离为 `broken` | [`apps/steward/src/profiles-artifacts.ts`](../../../apps/steward/src/profiles-artifacts.ts)、[`packages/protocol/src/messages.ts`](../../../packages/protocol/src/messages.ts)、[`apps/connector/src/events.ts`](../../../apps/connector/src/events.ts) | **拒绝服务端静态目录落盘与事件流塞大图**：HTML 产物存入 `sh_artifact`（`<= 128 KiB`，自动脱敏）；配套位图截图存入受严格配额约束的 `sh_artifact_asset`（归档 7 天后清理，但跳过被活跃分享链接引用的资产）；Connector 通过独立于 `events` 的单资产 WS RPC 帧（`artifact_upload`）逐个上传，`report` 事件仅携带轻量化 `artifactManifest` |
| `workspaceShell()` 当前 CSP 为 `default-src 'none'; script-src 'self'; ... frame-ancestors 'none'`，未开放 `frame-src`；`/app/*` 默认经 `web.ts` 验 Cookie；且 `sandbox allow-scripts`（无 `allow-same-origin`）下文档源为不透明 `null`，CSP `img-src 'self'` 会误拦截同域截图 | [`apps/steward/src/index.ts`](../../../apps/steward/src/index.ts)、[`apps/steward/src/web.ts`](../../../apps/steward/src/web.ts) | 宿主补 `frame-src 'self'`；独立无 Cookie 预览端点迁出 `/app/*` 到 `/artifact-frame/:artifactId?exp=...&sig=...` 与 `/artifact-asset/:artifactId/:relKey?exp=...&sig=...`；服务端动态把 `./assets/<relKey>` 改写为带签名的绝对 URL，并下发显式路径前缀 `img-src <origin>/artifact-asset/<artifactId>/ data:` + `connect-src 'none'` 物理封死外联 |
| `worker-manager.ts` 的 `handoffFromWorkerId` 已支持停老进程、释放锁并原地接管 `worktree`；但 `cold-handoff.ts` 写死了 `error:rate_limited` + 同 `source.agent` + 透传 `source.requestedModel`，且 `ledger-events.ts` 缺少对 `superseded:*` 终态的乱序事件拦截 | [`apps/connector/src/worker-manager.ts`](../../../apps/connector/src/worker-manager.ts)、[`apps/steward/src/cold-handoff.ts`](../../../apps/steward/src/cold-handoff.ts)、[`apps/steward/src/ledger-events.ts`](../../../apps/steward/src/ledger-events.ts) | 扩围为通用同机原地接力（支持限流挂起、普通 `idle` 与已就绪 `running` 温切换，排除无 worktree 的 `starting`）；在 `ledger-events.ts` 为 `superseded:*` 增加终态事件护栏；跨引擎清空并重解 `model`；Connector 本地零 RTT 注入 `collectWorkerCheckpoint(prev)` |
| `ownerAuthorized()` 强依赖环境变量 `env.SERVER_KEY`；浏览器密码/Passkey 部署（`mode = 'generated'`）调 `/api/*` 恒返 `401`；且 `sh_worker`/`sh_agent_cooldown` 为原地更新表，不具备跨表单一单调游标 | [`apps/steward/src/deployment-auth.ts`](../../../apps/steward/src/deployment-auth.ts)、[`apps/steward/src/schema.ts`](../../../apps/steward/src/schema.ts) | 引入账本级分级 Token 表 `sh_api_token`（强认证签发，兼容 `SERVER_KEY`；edge 校验格式+总限流，DO 内做无效 hash 限流）与统一单调增量表 `sh_api_event`；`/api/v1/events` 支持 `?after=<seq>` 游标拉取（DO 休眠最优）与有界 SSE |

---

## 1. 核心不变量

1. **单文件 SQLite 与双运行时同构**：所有新增表（`sh_artifact_asset`、`sh_api_token`、`sh_api_event`、`sh_artifact_share`、`sh_squad_recipe`）与路由均在 `workerd` 与 Node 24 下语义完全一致，不引入外部对象存储、Redis 或本地静态文件目录依赖。
2. **Connector 零运行时依赖（Zero Runtime Dependencies）**：不引入 `node-pty`、无头浏览器或任何原生 C++ 模块，`npm pack` 自包含门禁与 Windows 原生支持（`ADR-0004`）保持不变。
3. **零静默写操作与宿主确认门禁**：沙箱 iframe 内的任何点击或批注仅通过 `postMessage` 更新宿主工作台确认栏草稿，必须由 Owner 点击宿主原生按钮后才提交 `/app/api/actions`；跨引擎接力遵循单写互斥事务。
4. **盲审异构引擎谱系诚实性**：跨引擎原地接力（如 `claude-code` → `codex`）必须在 Thread/Worker 谱系中记录所有参与过写操作的引擎家族；后续 `gated-standard` 盲审员不得复用任一已参与写码的引擎家族。
5. **凭据与隐私不出境**：机器本机账号凭据不出 Connector；进入 `sh_artifact` 与 `/s/:token` 分享页的文本一律经脱敏清洗，且沙箱 CSP 物理封死 `connect-src 'none'` 与外部图片域名。

---

## 2. 分阶段交付与 ADR / 迁移矩阵

> 迁移 `078` 至 `082` 已登记在 [schema.ts](../../../apps/steward/src/schema.ts)，排空升级沿用现有协议存储。

| 阶段 | ADR | 优先级 | 核心交付物 | 实际迁移 |
| :--- | :--- | :--- | :--- | :--- |
| **Stage 1** | [ADR-0016](../../adr/0016-cross-engine-in-place-handoff.md) | **P0** | 同机跨引擎冷/温原地接力（`claude-code` ⇄ `codex` ⇄ `pi` ⇄ ACP）、跨引擎模型安全解析、盲审谱系记录、Connector 本机 L1 Checkpoint 自动注入 | `078_in_place_engine_handoff` |
| **Stage 2** | [ADR-0017](../../adr/0017-sandboxed-html-artifacts-and-visual-evidence.md) | **P0** | `html_report` / `html_decision` 产物、`sh_artifact_asset` 位图表、先于 `report` 的单资产上传通道、`/artifact-frame` 沙箱、决策页复用现有报告问题卡、UI 改动默认自动附可视化报告 | `079_html_artifacts_and_assets` |
| **Stage 3** | [ADR-0018](../../adr/0018-scoped-owner-api-and-event-stream.md) | **P0.5** | `sh_api_token` 四级权限（含独立 `write:approvals`）、`sh_api_event` 单调事件表、`/api/v1/*`、游标拉取 + 有界 SSE、自动化专用 Token 预设 | `080_scoped_api_tokens` |
| **Stage 4** | [ADR-0019](../../adr/0019-redacted-artifact-share-links.md) | **P1** | `sh_artifact_share` 冻结快照外链 `/s/:token`、发布前扫描、强制 TTL 与一键撤销、可选 `autoShare`（扫描干净时自动分享到 PR / Webhook） | `081_artifact_share_links` |
| **Stage 5** | [ADR-0020](../../adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md) | **P1** | Linear / 通用签名入站源、非 Git 事件的路由修正（`filterJson` + `repoId` 作为绑定目标）、`issue_closed` 依赖信号、`sh_squad_recipe` 与按 `match` 自动选配方 | `082_inbound_adapters_and_recipes` |
| **Stage 6** | [ADR-0021](../../adr/0021-connector-graceful-drain-upgrade.md) | **P2** | `machine_status` 帧与排空态、`machine_draining` 置 `held` 而非 `broken`、`otto drain` / `otto upgrade --drain`、Connector 本地授权的 `autoUpgrade` | 无 SQLite 迁移（可选协议字段与帧） |

---

## 3. Stage 1（ADR-0016）：跨引擎冷/温原地接力与本机 L1 Checkpoint 注入

1. **泛化 `executeColdHandoffWorker` → `executeInPlaceHandoff`（`apps/steward/src/cold-handoff.ts`，仅同机，由 Otto 自主执行）**：
   - **三档触发**：A 档限流自动接力（距额度重置 > 20 分钟时由确定性代码触发，零 LLM）；B 档卡死/反复失败救援（Steward 新增 `handoff_worker` 工具）；C 档中途换引擎（仅当 Owner 在对话中明确要求，或在工作台 / API 操作）。
   - **目标顺序**：同引擎备用槽 → Profile 已有的 `fallbackProfiles` → 无 Profile 时的可选全局 `autoHandoff.agentOrder`。
   - **护栏**：同一事项 24 小时内自动跨引擎接力最多 2 次（超出发一张卡片）；不选仍在冷却的谱系内引擎（防来回切换）；每次自动接力计入 `autoHops`；结果走 ADR-0015 静默档通知；`autoHandoff.enabled = false` 可退回仅人工接力。
   - 允许源状态：限流挂起 `idle + error:rate_limited`；有会话且 worktree 完好的普通 `idle`；卡死结算的 `broken + error:stall`（进程已被杀、工作区完好）；`running` 且 `sessionId !== null` 的温接力（仅 C 档，需 Connector 声明 `inPlaceHandoff` 能力）。
   - 一律拒绝：`starting` / `queued` / `recovering` / `lost`、非 `error:stall` 的 `broken`、`sibling` 探针、运行中的门禁验收员、门禁预热中（`checking_local` / `pending_review` / `repairing`）的构建者、已取消扇出的并行腿。
   - 单事务内：CAS 复核 → 选槽 → 源标记 `superseded:account_handoff`（仅换槽）或 `superseded:engine_handoff`（换引擎/Profile）→ 关闭源的待决卡片 → 把发往源的未投递 `send` / `interrupt` / `resume` 结算为 `worker_superseded` → 注册继任行并替换并行腿引用。
   - **目标解析**：`targetProfileId` 走 `ledger.profiles.resolveForDispatch()` 并新增 `pinDeviceId` 防止换机；只读锁定角色不得接写任务；换引擎时绝不继承 `requestedModel`，显式 `targetModel` 用 `acceptsAgentModel(agentModelCatalogFor(machine.modelCatalogs, targetAgent), targetModel)` 校验，否则置 `agent-default`；`pickSlot` 仅在同引擎时排除源槽并传 `observedModelId`。
2. **Connector 侧（`apps/connector/src/worker-manager.ts`、`worker-checkpoint.ts`）**：
   - 以「接力停止」替代裸 adapter 停止：取消自动续跑、清理孤儿进程、`flushDeferredSends`、本地标记 `superseded:<reason>`，且**不**调用 `pumpQueuedWorkers()`（继任者已占串行槽）。
   - 写模式按「本地记录 → `git worktree list` 按分支查找 → 分支在但目录没了则从分支重建 → 都没了报 `handoff_source_missing`」的顺序接管；最后一种情况由 Otto 自动改走普通新会话续接并静默通知，全程无需人工，也不再静默丢掉脏改动。
   - 对本地 `superseded:*` 行拒绝 `send` / `interrupt` / `resume` / 直连会话指令（`worker_superseded`），防止 idle-cold 重启。
   - 接力停止后本地有界（`<= 3 s`、失败不阻断）执行 `collectWorkerCheckpoint()`（`pi` / `claude-code` / `codex` 读会话；ACP 与 `CommandAdapter` 仅 Git 事实），渲染为脱敏、`wrapPeerAgentMessage` 包裹、`<= 8 KiB` 的 `【本机交接检查点（L1）】`，替换 Steward 提示词中的防伪标记行 `⟦otto:l1-checkpoint⟧`；同步扩展 `stripHandoffPrefix()` 避免链式接力嵌套膨胀。
3. **Steward 事件护栏与守卫泛化**：`ledger-events.ts` 对 `superseded:*` 只推进 `worker_ack.processedUpTo`，不改状态、不开卡、不触发门禁/并行/通知钩子（例外：迟到 `report` 记入时间线备注，限流 `settled` 仍写入源槽冷却）；`dispatch.ts`、`cold-handoff.ts`、`history-subscriptions.ts` 的字面量判断统一改为 `startsWith("superseded:")`；`HelloMessageSchema.capabilities` 新增 `inPlaceHandoff`，老 Connector 仅保留 `ADR-0014` 同引擎换槽路径。改动 `ledger-events.ts` 后须跑事件投递回归与 `node scripts/verification/run-tla.mjs`（含两个负向对照）。
4. **写谱系**：迁移 `078` 为 `sh_worker` 增加 `lineageEnginesJson`（新写任务 `[agent]`，原地写接力与同分支续接取并集，旧 `NULL` 行读作 `[agent]`），`resolveBlindVerifierTarget()` / `pickHeterogeneousReadonlyTarget()` 排除谱系内全部 agent，无可用异构引擎时沿用现有同引擎干净会话降级并在门禁回执中标注。
5. **API 与工作台入口**：新增 `/app/api/workers/:id/handoff`（`/cold-handoff` 保留为同引擎换槽别名）；会话抽屉与限流挂起横幅提供同机「Profile / Agent / Slot」选择器（供想提前手动处理时使用），温接力需二次确认将被停止的进程；事项抽屉展示每次自动接力记录与 24 小时剩余额度。

---

## 4. Stage 2（ADR-0017）：沙箱 HTML 产物、截图证据与决策页

1. **产物与资产表（迁移 `079`）**：新增 `html_report` / `html_decision`（脱敏后 `<= 128 KiB`）；`sh_artifact_asset` 只收位图（魔数校验），单图 `<= 256 KiB`、单产物 `<= 6` 张、单事项 `<= 4 MiB`，超额只标 `omitted` 不让报告失败；归档 7 天后清理图片，被活跃分享引用的除外。
2. **Connector 上传**：`report` 新增 `htmlPath` / `htmlKind` / `screenshots` / `decisionOptions`；校验路径与魔数、脱敏、改写图片占位符后，用独立的 `artifact_upload` 帧**先于** `report` 逐个上传（单帧约 342 KiB，低于 512 KiB 上限），`report` 只带 `artifactManifest`；Steward 先入暂存区、报告归约时绑定，24 小时未绑定即清理；崩溃重放缺图标 `missing`。需新能力位 `artifactUpload`。
3. **预览路由**：宿主 CSP 加 `frame-src 'self'`；`/artifact-frame`、`/artifact-asset` 在 `/app/*` 之外、不读 Cookie，签名 URL 由会话接口 `GET /app/api/artifacts/:id/frame-url` 签发（`<= 15` 分钟）；资产改写为带签名绝对 URL，CSP 用显式 `img-src <origin>/artifact-asset/<artifactId>/ data:` 与 `connect-src 'none'`。
4. **决策复用现有卡片**：`html_decision` 只能出现在 `needs_decision` 报告上，按钮即 `decisionOptions`；页面内点击只**预选**原生按钮并附批注，发送仍是该卡片原有的卡片动作，不新增动作命名空间，页面无法触发其他卡片。
5. **Otto 自主**：涉及 UI 的改动或配方要求 `requireVisualReport` 时，构建者默认附可视化报告并在完成通知里给出链接；决策页仅用于真正需要拍板处，Steward 在提问窗口内能自行决定的先自己答；盲审员能看到报告清单，缺可视化证据即为门禁问题。

---

## 5. Stage 3（ADR-0018）：分级 Owner API Token 与休眠友好状态流

1. **Token（迁移 `080`）**：`sh_api_token` 四级权限——`read:status`、`write:control`（停止、原地接力、非审批类卡片动作）、`write:approvals`（与 ADR-0015 关键前缀共用同一份白名单：方案审批、PR 跟进审批、`launch_plan`、PR 推送同意等）、`write:conversations`；签发与吊销需强近时认证；`SERVER_KEY` 保持全权限兼容；`lastUsedAt` 每分钟最多写一次。
2. **鉴权分工**：edge 放行合法 `SERVER_KEY` 或格式正确的 `otk_` Token 并按 `api_v1:<ip>` 限流，格式错误直接 `401` 不唤醒 DO；DO 内常量时间校验哈希、吊销、过期与权限，并对无效 Token 按 IP 限流。
3. **接口**：`/api/v1/status`（含 24 小时自动接力次数）、machines、threads、workers、artifacts、handoff、stop、actions、messages；所有写操作按客户端 `id` 幂等；经 API 的温接力视为 Owner 明确请求（ADR-0016 C 档）。
4. **事件流**：`sh_api_event` 只在四个汇聚点同事务追加（`timeline.add()`、`ledger-events.ts` 状态迁移、冷却写入、出站结算），保留 14 天，过期游标返回 `410 cursor_expired`；默认游标拉取让 DO 可休眠，SSE 在 Cloudflare 上 300 秒轮换、Node 上最长 1 小时。
5. **Otto 自用**：工作台提供「自动化 Token」预设（`read:status` + `write:control`，90 天），供 Otto 编写的例行脚本与探针使用，自动化永远不需要审批权或根密钥。

---

## 6. Stage 4–6（ADR-0019 ~ ADR-0021）概要

- **Stage 4（[ADR-0019](../../adr/0019-redacted-artifact-share-links.md)，只读分享外链）**：`sh_artifact_share` 存冻结的脱敏快照与 `secretbox` 加密的令牌（可再次复制），TTL 必填（默认 7 天、最长 30 天），`patch` 不可分享；发布前扫描结果为 `flagged` 时需 Owner 确认预览并强认证；`/s/:token` 复用 `LOGIN_RATE_LIMITER` 的 `share:<ip>` 桶，未知/吊销/过期一律相同 `404`。可选 `autoShare`（默认关）：扫描干净时 Otto 自动为 `html_report` / `review_verdict` 生成链接并贴到 PR 评论或出站 Webhook，被标记的退回一张卡片，自动分享上限 20 个。
- **Stage 5（[ADR-0020](../../adr/0020-pluggable-inbound-adapters-and-declarative-recipes.md)，入站源扩展与声明式 Recipe）**：Linear（`Linear-Signature` + 5 分钟时间窗）与通用签名源（签名覆盖时间戳 + 正文）；放开三处 `github | gitlab` 硬编码；**修正非 Git 事件路由**——`sh_inbound_route` 加 `filterJson`，非 Git 源时 `route.repoId` 作为绑定目标而非匹配条件，否则现有 `routeMatchesRepo()` / `resolveRepoIdForEvent()` 会拒掉所有 Linear 事件；Linear 工单完成发出 `issue_closed` 依赖信号；岗位自治沿用 ADR-0013 的 `autoFanout`。`sh_squad_recipe` 固定三段式骨架，`requiresBlindVerifier()` 改读配方字段；配方可声明 `match`，未指定时 Steward 按仓库、标签、`externalRef`、改动路径确定性地自动选择并记入时间线。
- **Stage 6（[ADR-0021](../../adr/0021-connector-graceful-drain-upgrade.md)，排空与升级）**：心跳只有无负载的 `ping`，故新增 `machine_status` 帧（仅当 `welcome` 声明 `features.machineStatus` 时发送）；排空期间新任务避开该机（走 `fallbackProfiles` 或 `held`），重连重放跳过排空机器，`machine_draining` 置 `held` 而非 `markStartFailed()`；`otto upgrade --drain` 按「预检 → 排空 → 等在途归零 → 安装并重启」执行，超时默认取消且未安装任何东西。新增 Connector 本地设置 `autoUpgrade: off | notify | drain`（默认 `notify`，只能在本机修改，Steward 无法远程触发安装）：`drain` 模式下仅同主版本、空闲时、优先在静默时段自动排空升级，超时取消下次再试，主版本升级始终手动。

---

## 7. 明确不采纳项（Non-Goals）

1. **不引入 `node-pty` 驻留终端池或 Web 远程 Shell**：违背 `AGENTS.md` 中 Connector 零运行时依赖铁律，破坏跨平台（尤其 Windows `win32.ts`）免编译安装体验，且会把远程任意 Shell 暴露面引入中继通道。
2. **不做多租户 / 多用户协同工作台**：保持单 Owner 信任根（`Steward("owner")`），对外信息同步严格通过出站 Webhook 与 `ADR-0019` 单产物只读脱敏外链解决。
3. **不在 Connector 内捆绑无头浏览器或内置代码编辑器**：UI 自动化测试与截图由仓库自身的 Playwright/Vitest 工具链在 Worker 会话内执行，通过 `ADR-0017` 产物通道回传；重度手改代码留给本机 IDE。

---

## 8. 验证与门禁要求

每一阶段合入前均须通过仓库标准门禁：
- `pnpm --filter @isaac2ingrid/protocol test`
- `pnpm --filter @isaac2ingrid/otto test` 及 `npm pack` 零外部运行时依赖校验
- `pnpm --filter @isaac2ingrid/steward test`（`workerd`）与 `test:node`（Node 24 双运行时同构校验）
- `prod-verify-manifest.ts` 路由探针、迁移区间与 `pnpm verify:prod` 契约扫描
