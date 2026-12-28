# Otto 本机多账号槽位（Local Agent Account Slots）实施计划

状态：已完成并验收（2026-12-15，Stage 1–4 已完成并通过 protocol / connector / steward workerd & node / Chromium Playwright 门禁；macOS Claude Code 凭据探测按 §8 暂缓）。
决策记录：[ADR-0014](../../adr/0014-local-agent-account-slots.md)（accepted）。
前置：[ADR-0007 本地 Agent 模型选择](../../adr/0007-local-agent-model-selection.md)、[多智能体编排与门禁](multi-agent-orchestration-and-gates.md)（`sh_agent_profile`）、[Agent Autoloop 吸收计划](agent-autoloop-adoptions.md)（`sh_agent_cooldown`）。

## 0. 设计收敛记录

### 0.1 `/grill-me` 决策树（2026-12-14）

| 设计维度 | 最终决策 |
| :--- | :--- |
| V1 覆盖引擎 | `codex`（`CODEX_HOME`）+ `claude-code`（`CLAUDE_CONFIG_DIR`）；协议与存储按 `agent` 泛化，后续低成本扩展 `pi` / `opencode` |
| 管理与登录边界 | 本机 CLI（`otto account ...`）全覆盖；Web 端支持在线机器的**托管槽位**新建/重登/启停/删除（均需 `session.recent` 强认证），放在最后一个阶段交付 |
| Web 远程登录范围 | V1 仅对原生支持 `codex login --device-auth` 的 `codex` 开放 Web 远程设备码登录（仅回传白名单公开验证 URL + 短码，令牌绝不经 Steward）；`claude-code` 在 UI 提供可复制本机 CLI 登录命令 |
| 磁盘删除边界 | 仅允许删除受管目录 `<ottoStateDir>/accounts/<agent>/<slot>/`（规范化路径包含校验）；系统 `default`（`~/.codex` / `~/.claude`）与 `--dir` 外部挂载目录只允许停用/解绑，绝不删磁盘文件 |
| 调度与画像模型 | `AgentProfile` 新增可选 `account?: string`（省略即 `"auto"`；也可显式绑定 `"default"` / `"work"` / `"plus-a"`），保留 `fallbackProfiles` 做跨引擎回退 |
| `auto` 选槽策略 | **顺序消耗 + 并行错开（空闲排头优先）**：候选池含 `default`，过滤 `enabled && !removed && !needsSignIn && ready && 未冷却`，优先 `activeWorkers === 0`，平手按最少在跑、`priority`（`default` = 0，新增槽位默认 100）、slug 排序 |
| 进行中会话撞限流 | 保持现有安全默认（挂起 `idle` 保留 worktree 与原账号会话，冷却到期零开销 `--resume` 续跑）；卡片/通知列出同机未冷却备用槽位，支持 Owner 触发换号冷接力（原子替换，见 §1 不变量 9） |
| 盲审与异构边界 | 同 `agent` 不同槽位仍属同一模型家族，不构成跨引擎盲审或跨家族 `advisor_consult` |
| 参考 `stablyai/orca` 实战加固 | 配置镜像 + 强制 `cli_auth_credentials_store = "file"` 防 Keyring 串号、重登前 `auth.json` 字节快照回滚 + `needsSignIn` 守卫、本机单向 `identityHash` 防同号重复绑定、15 分钟设备码超时与流式完备解析、删槽默认保留 `sessions/` 历史 + Windows 句柄重试、启动前 ≤1.5s 凭据就绪等待（不抄私有 OAuth 用量轮询） |

### 0.2 方案审查修订（2026-12-14）

| 审查发现 | 修订 |
| :--- | :--- |
| 冷却**清除**路径（`ledger-events.ts` 的 `started` / `settled: reported`）调用 `scopeFor()` 不带账号，`plus-b` 成功一次会误清 `default` 冷却、清不掉自己的 | `scopeFor()` 加 `account` 参数并改完全部 8 处调用（§4.3 列表），冷却文案带槽位名 |
| 账号操作若走持久化 outbox，离线排队或重连重放会在几小时后执行陈旧的删除/登录 | 只走在线 RPC（`repoSkillOp` 同款，`AbortSignal.timeout`），离线立即失败；登录结果经 `account_status` 帧按 `loginId` 异步回传 |
| 换号冷接力后原 Worker 仍在 `parkedWorkerIds`，冷却到期被唤醒 → 两个 Worker 写同一 worktree | 冷接力在单个事务里完成「标记原 Worker 已替代 + 移出 `parkedWorkerIds` + 插入新 Worker」；槽位缺失时续跑返回 `account_missing`，绝不回落 `default` |
| Codex 设备码需先在 ChatGPT Security 设置开启，否则登录卡住 | UI 发起前说明前置条件，超时未完成时明确提示该原因 |
| `auto` 会在用户新增槽位后悄悄改变旧画像行为；`default` 是否参与、优先级前后不一致 | 明确：省略即 `auto`，候选池含 `default`（优先级 0，新增槽位默认 100）；新增槽位时提示行为变化，每次启动在时间线记录实际槽位 |
| 选槽与写入 Worker 之间若有 `await`，并发派发可能抢到同一「空闲」槽位 | 选槽与插入 `sh_worker` 在同一同步事务内完成，批量派发额外传入已占用槽位 |
| 删槽保留了 `sessions/`，但物理删行后历史回看找不到目录；有在跑/挂起 Worker 时删槽无保护 | 软删除（`removed = 1` 墓碑行保留 `dirPath`）；有在跑或挂起 Worker 时拒绝删除/停用，除非 `--force` |
| 分阶段把风险最高的 Web 远程登录与增删放在中段 | 拆为 4 个阶段，Web 远程登录与槽位增删放最后（§2） |
| `quotaHint?` 尚无任何数据来源 | 移出 V1 协议，有来源后再加 |

## 1. 核心不变量

1. **凭据零出机**：任何 OAuth Token、Refresh Key、API Key、账号邮箱、`identityHash` 与 `auth.json` 原始文件均不得通过 WebSocket 帧、日志、审计记录或 Web API 离开本机 Connector。
2. **配置镜像零凭据污染**：
   - 受管目录先原子拷贝纯用户配置（`config.toml` / `settings.json`）并做共享资源链接（Windows 用免特权 `'junction'`；Codex 强制 `cli_auth_credentials_store = "file"` 防 Keyring 串号；源配置为空或不可读时保留上次镜像并告警），**绝不对 `auth.json` / `.credentials.json` 做拷贝、符号链接或硬链接**；
   - 必须在首次 `codex login` 之前完成目录预备，避免 CLI 自动生成 `skills/.system` 阻断后续链接。
3. **目录包含、软删除与历史保留**：
   - `remove` 仅能删除经 `realpath` / 前缀校验严格位于 `<ottoStateDir>/accounts/<agent>/<slot>/` 内的受管文件（Windows 带 `EPERM`/`EBUSY` 有限重试）；绝不触碰 `~/.codex`、`~/.claude` 或 `--dir` 外部路径；
   - 默认删除仅清凭据与镜像配置，**保留 `sessions/`、`archived_sessions/`、`history.jsonl`**；仅本机 CLI 显式 `--purge-history` 才删除整个目录；
   - 删除为软删除：`agent_account` 行保留为只读墓碑（`enabled = 0`、`removed = 1`、保留 `dirPath`），历史回看仍能定位目录；墓碑槽位永不参与调度；
   - 槽位上仍有在跑或挂起 Worker（`starting` / `running` / `recovering` / `queued`，或 `idle` 且 `lastOutcome = 'error:rate_limited'`）时，删除或停用一律拒绝，除非显式 `--force`（Web 端 `force: true`，同样需 `session.recent`）。
4. **远程设备码登录与重登回滚围栏**：
   - Web 触发必须校验 `session.recent`（10 分钟内强认证）、同源 `Origin`、`X-CSRF-Token` 与 `sh_web_request` 请求幂等键；
   - 同一 `(deviceId, agent, slot)` 最多 1 个活跃登录子进程，硬超时对齐 Codex 有效期 **15 分钟（`900_000 ms`）** 并自动 `kill` 进程树，支持随时取消；
   - Connector 剥离 ANSI 后仅按 `one-time code` 标记提取域名白名单内（`auth.openai.com` / `chatgpt.com`）的公开验证 URL 与带尾随空白确认完整的短码；
   - 未完成首次登录的槽位保持 `needsSignIn = true` 禁被调度；重登前拍 `auth.json` 字节快照，仅在字节真实变化且合法时判成功，取消/超时自动回滚原快照；
   - 发起前在 UI 提示 ChatGPT 账号须开启 "device code authorization for Codex"（Team/Enterprise 由管理员开启）；超时未完成时把它作为首要可能原因展示。
5. **同号本机去重**：登录完成后本机解析 `auth_mode` 并计算单向 `identityHash` 写入 `LocalStore`，阻止同一订阅账号重复绑定到两个槽位（含与 `default` 重复）。
6. **会话账号强粘性（Account Pinning）与失败即关闭**：
   - Worker 创建时持久化的 `account` 在 `send_to_worker` 重拉、`resume_worker`、失联恢复与 `history` / `raw_process` 读盘时严格保持一致，绝不拿账号 B 的目录去 `--resume` 账号 A 的 `sessionId`；
   - 目标槽位不存在、已墓碑或已停用时，Connector 返回 `account_missing`，Worker 可见地结算，**绝不回落到 `default` 或其他槽位**。
7. **账号操作只走在线通道**：Steward → Connector 的 `account_upsert` / `account_remove` / `account_login_start` / `account_login_cancel` 只走请求-响应式在线 RPC（同 `repoSkillOp`，有界 `AbortSignal.timeout`），**禁止**进入持久化 outbox 或 `sh_offline_dispatch`；机器离线立即失败，重连不可能重放陈旧操作。
8. **冷却按槽位记录、检查与清除**：`scopeFor()` 必须携带 Worker 的 `account`，记录、检查、**清除**三类调用全部改造；某槽位的成功运行只能清除自己槽位的冷却，绝不触碰 `default` 或其他槽位。
9. **冷接力原子且单写者**：换号冷接力在一个账本事务中同时完成「原 Worker 标记为已替代（不可再续跑或发消息）」「从冷却行 `parkedWorkerIds` 移除（`cooldown_due` 唤醒不会再恢复它）」「在备用槽位插入接续 Worker 并绑定同一 worktree」；任一步失败则全部不变，原 Worker 保持可恢复；任何时刻同一 worktree 至多一个可写 Worker。
10. **选槽原子占用**：选槽与插入携带 `account` 的 `sh_worker` 行在同一同步事务内完成，中间无 `await`；批量派发（`split` / 会诊）额外传入本批已占用槽位。
11. **向后兼容与门禁隔离不变**：未配置多槽位的机器 `auto` 解析为 `default`，行为不变；`sh_agent_cooldown` 对 `default` 仍写 `agent:<agent>`，仅非默认槽位写 `agent:<agent>:<slot>`；同引擎多槽位不能替代异构盲审或跨家族顾问；不做私有 OAuth 用量接口轮询。

## 2. 分阶段交付（风险最高的放最后）

- **Stage 1（Connector 本机多槽位与 CLI）**：
  - `LocalStore` 新增 `agent_account` 表（含软删除墓碑）与 `worker.account` 列；
  - 新增 `otto account add/login/list/enable/disable/remove` CLI；
  - 受管目录配置镜像；`CodexAdapter`、`ClaudeAdapter`、`full-session-history.ts`、`worker-manager.ts` 支持按 Worker 覆写 `CODEX_HOME` / `CLAUDE_CONFIG_DIR`，槽位缺失时 `account_missing` 失败即关闭；
  - `account-login.ts` 设备码登录引擎（白名单 URL 解析、**15 分钟**硬超时、取消、单槽互斥、快照回滚），本阶段仅供本机 CLI 使用。
- **Stage 2（Protocol、迁移 `075` 与 Steward 冷却 / 调度 / 冷接力）**：
  - `packages/protocol/src/accounts.ts` 定义槽位 Schema 与 `hello` 槽位摘要；
  - 迁移 `075_agent_account_slots`（`sh_machine.accountsJson`、`sh_worker.account`、`sh_agent_profile.account`）；
  - `scopeFor()` 携带账号并改造全部 8 处调用；`alternativesFor` 感知同引擎备用槽位；
  - `dispatch.ts` / `committee.ts` 落地 `auto` 原子选槽、显式槽位绑定、`fallbackProfiles` 联动、时间线记录实际槽位；
  - 限流通知列出备用槽位，冷接力走原子替换（不变量 9）。
- **Stage 3（Web 只读可观测 + 画像账号字段）**：
  - 控制面「机器」视图只读展示各 Agent 槽位状态（`ready` / `unauthenticated` / `needsSignIn` / `cooling` + 剩余时间）；
  - 「角色画像」编辑器新增可选 `account` 下拉（`auto` / `default` / 已上报槽位）；
  - 冷却卡片上的「用备用槽位冷接力」按钮。
- **Stage 4（Web 远程设备码登录与槽位增删）**：
  - 在线 RPC 账户操作指令与 `account_status` 异步回传帧；
  - Web 新增 Codex 槽位 + 设备码挑战卡（前置条件提示、链接、短码、倒计时、取消）、重登、启停、删除受管槽位；`claude-code` 显示本机登录命令；
  - Playwright 端到端冒烟（假 CLI / 假连接器，零真实外网登录）。

---

## 3. Stage 1：Connector 本机多槽位与 CLI

### 3.1 本地持久化（`apps/connector/src/store.ts`）

- 新增 `agent_account` 表：
  ```sql
  CREATE TABLE IF NOT EXISTS agent_account (
    agent TEXT NOT NULL,
    slot TEXT NOT NULL,
    dirPath TEXT NOT NULL,
    managed INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    removed INTEGER NOT NULL DEFAULT 0,
    needsSignIn INTEGER NOT NULL DEFAULT 1,
    priority INTEGER NOT NULL DEFAULT 100,
    authMode TEXT,
    identityHash TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (agent, slot)
  );
  ```
- `worker` 表增量列：`ALTER TABLE worker ADD COLUMN account TEXT;`（`NULL` 表示 `default`）。
- 槽位与优先级规则：
  - `ACCOUNT_SLOT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/`；
  - `"auto"` 禁止作为槽位名；`"default"` 仅用于系统默认目录（`~/.codex` / `~/.claude`）的 `enabled` / `priority` 覆写记录（`managed = 0`，`priority = 0`，`needsSignIn` 由实际登录状态决定）；
  - `otto account add` 新建槽位默认 `priority = 100`，可用 `--priority` 调整，数值越小越优先。
- 墓碑槽位（`removed = 1`）保留行与 `dirPath` 供历史回看，同名槽位重新 `add` 时复用该行并清除墓碑标记（`needsSignIn` 重新置 1）。

### 3.2 目录预备（配置镜像）与 Adapter 适配

- **改动文件**：
  - `apps/connector/src/agent.ts`（`StartSpec` 新增 `account?: string`）
  - `apps/connector/src/codex-adapter.ts`
  - `apps/connector/src/claude-adapter.ts`
  - `apps/connector/src/full-session-history.ts`
  - `apps/connector/src/worker-manager.ts`
- **关键改动**：
  1. **受管目录配置镜像（先镜像再首次登录 & 启动前刷新）**：
     - Codex：原子拷贝 `~/.codex/config.toml` 并强制注入/覆写 `cli_auth_credentials_store = "file"`，防止系统 Keyring 串号；拷贝 `AGENTS.md`，对 `skills` / `hooks` 等共享目录在 POSIX 用 `symlink('dir')`、Windows 用免特权 `symlink('junction')`；源配置缺失或为空时保留上次成功镜像并写日志告警；严禁拷贝或硬链接 `auth.json`、`sessions/`、`history.jsonl`、`*.sqlite*`。
     - Claude Code：原子拷贝 `~/.claude/settings.json` 并写入 `@~/.claude/CLAUDE.md` 导入，严格排除 `.claude.json`、`.credentials.json`、`projects/`、`history.jsonl`、`cache/`、`logs/` 等运行态与凭据条目。
  2. `CodexAdapter` / `ClaudeAdapter` 支持从 `StartSpec`（或按槽位解析出的 `accountDir`）覆写单次子进程环境变量 `CODEX_HOME` / `CLAUDE_CONFIG_DIR`，并在启动受管槽位前做短时凭据就绪等待（`<= 1_500 ms`，每 25ms 探测一次有效 `auth.json` 防止半写竞态）。
  3. Adapter 在 `WorkerRuntime` 中记录本次会话绑定的 `accountDir`，`resolveSessionPath` 优先查该 Worker 绑定的目录（重启后从 `LocalStore.worker.account` 恢复，墓碑槽位仍可用于只读历史）。
  4. **失败即关闭**：`send` / `resume` / 失联恢复时若 Worker 绑定的槽位不存在、已墓碑或已停用，`worker-manager.ts` 以 `account_missing` 拒绝并上报结算事件，绝不改用 `default`。
  5. 鉴权状态探测与本机去重：对每个已启用槽位低成本检查凭据就绪状态、解析 `auth_mode` 并计算单向 `identityHash` 写入 `LocalStore`（与同 `agent` 下其他未墓碑槽位含 `default` 比对，相同则拒绝绑定/告警），绝不向 Steward 上传密钥或邮箱。

### 3.3 本机 CLI 与设备码登录引擎

- **新增文件**：
  - `apps/connector/src/accounts.ts`（槽位 CRUD、托管目录 `0o700` 配置镜像、软删除与历史保留删盘守卫、在跑/挂起 Worker 删除保护、Windows 重试、状态汇总）
  - `apps/connector/src/account-login.ts`（受控 `codex login --device-auth` 子进程管理器与 `auth.json` 快照回滚）
- **CLI 命令（`apps/connector/src/cli.ts` / `commands.ts`）**：
  - `otto account list [agent]`
  - `otto account add <codex|claude-code> <slot> [--dir <path>] [--priority <n>]`（成功后打印一行提示：本机未固定 `account` 的画像将开始自动选槽）
  - `otto account login codex <slot> [--device-auth]` / `otto account login claude-code <slot>`（`--device-auth` 仅适用于 `codex`）
  - `otto account enable|disable <codex|claude-code> <slot> [--force]`
  - `otto account remove <codex|claude-code> <slot> [--purge-history] [--force]`（受管目录默认删凭据与镜像配置、保留 `sessions/` 与 `history.jsonl` 并留墓碑行；`--purge-history` 全删目录；外部 `--dir` 仅解绑记录；`default` 拒绝删除并提示改用 `disable`；有在跑或挂起 Worker 时须 `--force`）
- **设备码登录引擎（`account-login.ts`）**：
  - 登录前先拍一份 `auth.json` 字节快照；通过 `CODEX_HOME=<slotDir>` 启动 `codex login --device-auth`（不经 shell、`windowsHide: true`）；
  - 实时剥离 ANSI 控制符，定位 `one-time code` 标记：标记前匹配域名白名单 URL（`auth.openai.com` / `chatgpt.com`），标记下一行用 `/^\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+)\s/`（要求尾随空白确保流式输出完整）提取一次性设备短码；
  - 单槽互斥、**15 分钟（`900_000 ms`）**硬超时终止进程树（复用 `kill.ts` / `descendants.ts`）；仅当 `auth.json` 字节真实改变且通过身份校验（含去重检查）时将 `needsSignIn` 置 `0` 并推送能力刷新；取消/超时/失败时自动恢复登录前快照；超时文案附带「请确认 ChatGPT 已开启 Codex 设备码授权」提示。

---

## 4. Stage 2：Protocol、迁移 `075` 与 Steward 冷却 / 调度 / 冷接力

### 4.1 协议扩展（`packages/protocol/src/accounts.ts` 等）

- `AccountSlotSchema`（slug 校验）
- `AgentAccountSummarySchema`：`{ agent, slot, managed, enabled, needsSignIn, priority, authStatus: "ready" | "unauthenticated" | "unknown", loginActive?: boolean }`（墓碑槽位不上报；不含任何用量字段）
- `HelloMessage` 增加可选 `accounts?: AgentAccountSummary[]`（老 Connector 不传时向后兼容）
- `StartWorkerCommand` 增加可选 `account?: string`
- `AgentProfileSchema` 增加可选 `account?: string`（`"auto"`、`"default"` 或合法槽位名）
- 结算事件新增错误码 `account_missing`

### 4.2 Steward 迁移 `075_agent_account_slots`（`apps/steward/src/schema.ts`）

```sql
ALTER TABLE sh_machine ADD COLUMN accountsJson TEXT NOT NULL DEFAULT '[]';
ALTER TABLE sh_worker ADD COLUMN account TEXT;
ALTER TABLE sh_agent_profile ADD COLUMN account TEXT;
```

（同步更新 `apps/steward/src/prod-verify-manifest.ts`、`scripts/verify-prod.mjs` 与 `AGENTS.md` 到 `050`–`075`。）

### 4.3 按槽位冷却

- **`apps/steward/src/ledger-machines.ts`**：
  - `cooldowns.scopeFor({ agent, model, observedModelId, account })`：
    - `pi` 维持 `pi:<provider>`（若未来支持 `pi` 多槽位再扩为 `pi:<provider>:<slot>`）；
    - 其他引擎：`!account || account === "default"` → `agent:<agent>`；否则 `agent:<agent>:<account>`；
    - `label` 带槽位名（如 `codex (plus-a)`），用于冷却通知与时间线。
  - `cooldowns.alternativesFor(deviceId, scopeKey, nowMs)`：扫描 `sh_machine.accountsJson` 中同 `agent` 的其他可用且未冷却槽位，纳入备选列表。
- **必须同步改造的全部 `scopeFor()` 调用点**（记录 / 检查 / 清除三类，缺一处即串号）：

  | 位置 | 类型 | 说明 |
  | :--- | :--- | :--- |
  | `ledger-events.ts` 约 488–493 | 清除 | `started` 时只清该 Worker 自己槽位的冷却 |
  | `ledger-events.ts` 约 717–722 | 清除 | `settled: reported` 时只清自己槽位 |
  | `ledger-events.ts` 约 734–792 | 记录 | 撞限流登记冷却、通知、`cooldown_due` 唤醒键 |
  | `dispatch.ts` 约 767–769 | 检查 | 选机后冷却校验与备选 |
  | `dispatch.ts` 约 1888、2062 | 检查 | 按引擎批量检查冷却 |
  | `dispatch.ts` 约 2541 | 检查 | 候选机器过滤 |
  | `committee.ts` 约 479 | 检查 | 会诊成员选机过滤 |

  检查类调用的语义改为「该机器上该引擎**至少一个**可用槽位未冷却」，具体落到哪个槽位由 §4.4 决定。

### 4.4 `auto` 原子选槽

- **`apps/steward/src/dispatch.ts` & `apps/steward/src/committee.ts`**：
  - 落槽函数 `pickAccountSlot({ ledger, deviceId, agent, requestedAccount, claimedInBatch? })`：
    1. 显式槽位（非 `"auto"`）：仅当该槽位存在、`enabled`、未墓碑、`!needsSignIn`、`authStatus === "ready"` 且未冷却时返回；否则走 `fallbackProfiles` 或给出清晰拒因；
    2. `"auto"` 或省略：候选池为该机器该引擎的全部可用槽位（**含 `default`**），活跃数 = `sh_worker.state IN ('starting', 'running', 'recovering', 'queued')` 的数量加上 `claimedInBatch` 中的占用，按 `(activeCount === 0 ? 0 : 1, activeCount, priority, slot)` 升序取第一名；机器无具名槽位时直接返回 `default`。
  - **原子占用**：`pickAccountSlot` 与插入携带 `account` 的 `sh_worker` 行必须在同一个同步 `tx()` 内执行，中间不得出现 `await`；`split` / 会诊批量派发把已选槽位累积进 `claimedInBatch`。
  - 派发新 Worker 时把选定槽位随 `start_worker` 下发，并在 Thread 时间线记录「`codex @ plus-b`」；续跑/恢复时固定传回 `worker.account`。

### 4.5 撞限流与原子冷接力

- `ledger-events.ts` 收到 `rate_limit` 时按原 `worker.account` 对应 `scopeKey` 登记冷却并挂起原 Worker 为 `idle`（现有行为不变）。
- 若 `alternativesFor` 命中同机未冷却同引擎备用槽位，冷却通知/卡片列出备用槽位（如 `codex:plus-b`）。
- **冷接力（Owner 显式触发）**在单个 `tx()` 中完成：
  1. 原 Worker 标记为已替代（`lastOutcome = 'superseded:account_handoff'`，此后 `send_to_worker` / `resume_worker` 均拒绝）；
  2. 从对应 `sh_agent_cooldown.parkedWorkerIdsJson` 中移除原 Worker；
  3. 在备用槽位插入接续 Worker（绑定同一 worktree / 分支，`buildHandoffBrief` 注入交接简报），不跨号 `--resume`。
  - 任一步失败整体回滚；`cooldown_due` 唤醒只恢复仍在 `parkedWorkerIds` 中且未被替代的 Worker。

---

## 5. Stage 3：Web 只读可观测与画像账号字段

- **API**：`GET /app/api/machines/:deviceId/accounts`（读取已上报槽位与活跃冷却，只读），登记进 `workspace-api-routes.ts`。
- **UI（纯 `h()` DOM、零 HTML sink、中英 i18n 对称）**：
  - 机器卡片 / 详情面板：按 `codex` / `claude-code` 列出槽位徽章（`ready` / `unauthenticated` / `needsSignIn` / `cooling 剩余 Xm`）；
  - 角色画像面板（`profiles.js`）：可选 `account` 字段（`自动（空闲排头优先）` / `default` / 在线机器已上报槽位）；
  - 冷却卡片：「用备用槽位冷接力」按钮（调用 §4.5，`sh_web_request` 幂等）；
  - Worker 卡片与时间线显示实际槽位。

## 6. Stage 4：Web 远程设备码登录与槽位增删

### 6.1 在线 RPC 与异步回传

- 账户操作指令（仅 Owner 强认证 API 可触发，**只走在线 RPC**，同 `connectorProto.repoSkillOp` 的请求-响应模式与有界 `AbortSignal.timeout`；禁止进入 outbox / `sh_offline_dispatch`）：
  - `account_upsert`（在受管目录下建槽或修改 `enabled` / `priority`）
  - `account_remove`（软删除受管槽位或解绑外部槽位，支持 `force`）
  - `account_login_start`（仅 `codex`，立即返回 `{ loginId, verificationUrl, userCode, expiresAt }`）
  - `account_login_cancel`
- 新增 Connector → Steward 帧 `account_status`：按 `loginId` 回传 `completed` / `failed` / `cancelled` / `timed_out`（不含任何凭据内容），随后推送刷新后的槽位摘要。

### 6.2 Web API 与 UI

- `POST /app/api/machines/:deviceId/accounts`（`upsert` / `remove` / `login_start` / `login_cancel`）：全部强制 `session.recent` + CSRF + 同源 + `sh_web_request` 幂等，写 `audit` 日志且不记录敏感字段；机器离线时直接返回错误，不排队。
- UI：点「新增 Codex 槽位」→ 输入名称 → 先展示设备码前置条件说明 → 设备码挑战卡（白名单验证链接按钮、可复制短码、15 分钟倒计时、取消）；槽位行提供重登、启停、删除（有在跑/挂起 Worker 时需二次确认 `force`）；`claude-code` 显示可复制的 `otto account login claude-code <slot>`。

---

## 7. 验证门禁

| 阶段 | 必跑命令与重点断言 |
| :--- | :--- |
| Stage 1 | `node apps/connector/build.mjs` + `corepack pnpm -r typecheck`；Connector 单测：配置镜像（强制 `cli_auth_credentials_store = "file"`、源空文件保留上次镜像、Windows `junction`、严禁硬链接/复制 `auth.json`）、删盘包含校验、软删除墓碑与历史保留、在跑/挂起 Worker 删除保护与 `--force`、拒绝删 `default` 与 `--dir`、Adapter 隔离环境变量 + 就绪等待 + `resolveSessionPath`、槽位缺失时 `account_missing` 不回落 `default`、`identityHash` 同号去重（含 `default`）、假 `codex` 脚本测试设备码流式短码解析 / URL 白名单 / 15m 超时 / 取消 / 快照回滚 / 单槽互斥；`npm pack --dry-run` 校验零运行依赖 |
| Stage 2 | `corepack pnpm -r typecheck` + `typecheck:node-host`；`workerd` & `node` 双运行时单测：迁移 `075` 幂等；`plus-a` 冷却不挡 `plus-b`；**`plus-b` 的 `started` / `reported` 不清除 `default` 与 `plus-a` 冷却、能清除自身冷却**；`auto` 串行排头消耗、并行 `split`/会诊错开不同槽位、并发派发不抢同一槽位；无具名槽位机器行为与改动前一致；`resume` 账号强粘性；同引擎不同槽位仍被盲审异构规则拒绝；**冷接力后冷却到期只恢复未被替代的 Worker，同一 worktree 不出现两个可写 Worker**；`ops-gates-manifest.test.ts` 同步 `050`–`075` |
| Stage 3 | `node --check apps/steward/ui/*.js` + `test/ui-modules.test.ts` + `test/web-workspace.test.ts`；新只读路由进入 `ops-gates-manifest.test.ts` 路由契约 |
| Stage 4 | 在线 RPC 离线立即失败、重连不重放（断言账户指令从未写入 outbox / `sh_offline_dispatch`）；`account_status` 按 `loginId` 关联；Web 写操作 `session.recent` / CSRF / 幂等；Playwright 冒烟（假 CLI：新增 Codex 槽位 → 前置提示 → 链接与短码 → 完成后状态翻绿 → 画像绑定与派工）；所有改动文件零 CRLF |

## 8. 明确非目标与后续扩展

- **不做**云端令牌同步、跨机加密凭据分发或账号余额/剩余额度爬取；V1 协议不含用量字段。
- **不做** `claude-code` 网页端回调码中继（等上游 CLI 提供稳定无头 device-auth 后按同一接口接入）。
- **待实测后补充**：Claude Code 在 macOS 上的凭据存储与登录状态探测方式，单独实测确认后再写入本计划。
- **后续扩展**：按同一 `agent_account` 抽象接入 `pi`（`PI_CODING_AGENT_DIR`）与 `opencode` 时，仅需在 Connector 注册对应环境变量映射与 auth 状态探针，无需变更 Steward 表结构与调度协议。
