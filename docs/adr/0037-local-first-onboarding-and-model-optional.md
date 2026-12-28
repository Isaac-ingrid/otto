# ADR-0037: Local-First Runtime, Model-Optional Delegation & Redacted Diagnostic Bundle

Status: Accepted (2026-12-28; implemented and verified across protocol, connector, steward workerd & node, and Chromium Playwright)
Wave: Wave 1 (P0)
Prerequisites: 现有 Node 24 同构运行时（[node-host.md](../design/node-host.md)）、[ADR-0010](0010-browser-password-authentication.md)、[ADR-0018](0018-native-windows-connector.md)、[ADR-0021](0021-local-agent-model-selection.md)、[ADR-0028](0028-local-agent-account-slots.md)
Related / Supersedes: [产品宪章](../product-charter.md)、[外部推广路线图](../plan/external-launch-roadmap.md)、[ADR-0036](0036-owner-takeover.md)（接入统一人工接管守卫）、[ADR-0043](0043-external-delegation-scoped-bots-and-slack-loop.md)（Part A `/to-otto` 本地交入入口）
Planned migration: 默认无 Steward SQLite 迁移（复用现有 Thread、Worker、入站消息与幂等命令模型；若实施期发现来源真实性无法无迁移保真，须显式升级迁移计划，来源真实性优先于编号整齐）

---

## Context

Otto 当前的对外起步路径面向熟悉自托管运维的作者本人：要么拉取源码执行开发联调脚本（`scripts/local-dev.mjs`，数据落入临时目录 `/tmp/otto-local-test`），要么走正式自托管部署路径（准备 Linux VPS / Cloudflare 账号、配置 HTTPS 反向代理与 15 位密码），并在首次进入工作台时额外配置独立的 Steward LLM 凭据（见 `apps/steward/src/owner-notices.ts`）。

对外部已经熟练使用 Claude Code、Codex CLI、pi 或 OpenCode 的独立开发者 / Owner-Builder 而言，正式自托管路径与额外模型凭据配置叠加了五重冷启动阻力：部署门槛、术语认知成本、额外模型凭据成本、本地信任成本与服务器维护成本。尤其在尚未获得任何产品价值之前，就被要求先完成正式自托管环境与独立模型凭据配置，转化损耗极高。

本 ADR 遵循 [产品宪章](../product-charter.md) 确立的 **Personal Engineering Steward** 边界与共享系统契约（**G1 身份/来源/授权/证据分离**、**G2 Thread 唯一主轴**、**G3 单写者与接管冻结**、**G4 双运行时一致**、**G5 协议能力声明与安全拒绝**），将单机本地模式正式产品化，并打通无额外 Steward API Key 的首次真实只读委托、可控云端迁移与零遥测脱敏诊断包。

---

## Decisions

### D1. 正式本地运行形态（`otto local`）与可信独立发行

1. **长期正式形态，而非临时试用沙箱**：提供 `npx @isaac2ingrid/otto local` / `otto local`（及对应的预构建 Docker Compose 自托管镜像路径），单机开发者可长期日常使用。电脑休眠后后台巡检与远程观察暂停的物理限制在界面与文档中诚实告知。
2. **保持 `@isaac2ingrid/otto` 零外部运行时依赖铁律**：不把完整 Steward 服务端与 `ws` 运行时塞进 Connector 常规 npm 包。本地 Steward 产物（预构建 `steward-node.mjs`、`dist/ui/` 与锁定依赖）按平台与版本独立发布，由 CLI 按兼容版本拉取并校验。
3. **可信校验链（Fail-Closed）**：不得仅从下载产物旁拉取一份未认证的散列文本作为唯一校验依据；校验基准须固定在已安装的受信任 CLI 版本清单中，或通过受验签的发布清单完成完整性与版本兼容性校验。校验失败、版本不匹配或半成品下载一律拒绝启动，且原子替换保证不覆盖已可工作的旧版本。
4. **本地隔离与安全默认**：
   - 使用独立持久化本地数据目录（与 `~/.otto` 已配对的远端生产 Connector 完全隔离，绝不覆盖现有配对身份）；
   - Steward 默认仅监听回环地址（`127.0.0.1`），默认不安装开机自启/系统后台服务；
   - 浏览器登录凭证、会话校验、Origin/CSRF 守卫与高风险操作近时强认证继续生效，绝不因回环运行而撤除鉴权边界。

### D2. 无额外 Steward API Key 的确定性委托（Model-Optional 两层能力）

将 Otto 的产品能力显式分为两层，使外部开发者在配置第二套模型 API Key 之前即可获得完整的 Thread 连续性与证据验收价值：

| 能力层 | 无额外 Steward API Key（确定性层） | 配置 Steward API Key 后解锁 |
| :--- | :--- | :--- |
| **事项与派工** | 结构化创建 Thread、显式选定本机已授权仓库与 Agent、固定模板只读委托 | 自然语言意图理解、自动路由与复杂任务拆解 |
| **监督与验收** | 确定性状态汇报、证据展示（严格区分自述 / Git 事实 / 校验结果 / 未验证项）、独立停止与人工接管 | 跨事项总结、历史约束冲突发现与主动重审建议 |
| **观察与巡检** | 既有确定性 PR 跟进、本地已审批 Probe 与账本摘要 | 基于自然语言意图的动态分析与归纳 |

1. **拒绝首次空白聊天框**：首次打开工作台直接从用户已有本机能力出发（仅探测已知安装/能力声明，不扫描全盘、不读取或搬运个人凭据、不发付费探测调用），引导选定 1 个本地仓库并推荐执行首次只读委托（首推「检查最近一次改动」，其次「跟进一条 PR」「检查仓库状态」「指定 Agent 执行具体任务」）。
2. **严守合规与只读边界**：
   - 无 Key 仅消除 Steward 自身 LLM 依赖，**不承诺零消费**（本地 Agent 自身仍按用户原有订阅或 API 计费）；
   - 绝不挪用个人订阅凭据充当通用 Steward API 代理，绝不绕过 Adapter 拼接任意 Shell 命令；
   - 若目标 Agent 未声明可靠 `readonly` 能力，必须明确拒绝或给出受控替代提示，禁止静默降级为 `write` 模式。

### D3. Local → Cloud 显式迁移与零 VPS 远程访问指引

1. **受控单活切换与持久化冻结协议**：本地数据迁往用户自有 VPS、Cloudflare Workers 或未来云端实例时，必须走显式阶段：
   `prepare → freeze → export → import → verify → rebind → activate`。
   - **持久化冻结状态**：源端与目标端均须持久化迁移控制记录（含 `migrationId`、`phase`、`generation`、`sourceInstanceId`、`targetInstanceId`、`snapshotDigest`、`activationReceipt`），确保源端冻结状态跨进程重启持久有效，不因进程重启而意外恢复自动调度；
   - **在途命令与唤醒栅栏**：`freeze` 阶段必须停止新派工与自动唤醒，并对快照中尚未结算的命令与待执行唤醒做显式停滞/栅栏标记（导入目标端后绝不盲目重放冻结前的旧在途写命令）；
   - **不可逆切换与响应丢失 Fail-Closed（防迟到 `activate` 双活）**：一旦源端进入 `activating` 阶段或发出 `activate` 请求，若网络中断导致响应丢失、目标是否已激活不确定，**严禁源端自动解冻或自行恢复调度**；仅检查目标端“此刻尚未激活”不足以安全解冻源端（此前在途的 `activate` 请求可能迟到目标端引发双活）。若需回滚解冻源端，**必须先在目标端针对该 `(migrationId, generation)` 原子提交不可逆的 `aborted` 终态（永久拒绝该代际后续迟到的 `activate` 请求）并签发持久化 `abortReceipt`，源端验真该终止回执后方可执行解冻**；目标端一旦写入 `activationReceipt`，源端永久保持停用并拒绝旧备份恢复或重复导入触发二次激活。
2. **凭据与身份显式重绑**：原有本地 API Token、设备配对凭据、加密密钥材料与服务绑定默认不视作可直接跨主机移植，迁移清单须显式列出需重绑或作废的项目，不承诺“单纯拷贝 `.sqlite` 文件即可无损迁移”。
3. **零 VPS 手机访问（V1 范围）**：在 `otto local` 内提供清晰指引，支持用户自行通过 Tailscale 或 Cloudflare Tunnel 访问本地工作台；远程隧道绝不取消 Otto 自身的登录密码/Passkey 与 CSRF 鉴权。无状态 E2EE Relay 与多实例托管云（Otto Cloud）明确不在本 ADR 范围内，留待后续独立 ADR 决策。

### D4. 一键可预览的脱敏诊断包

面向跨平台（macOS / Linux / Windows）与外部 Claude Code / Codex / OpenCode 真实排障需求，提供本地生成、可完整预览、由用户主动导出的结构化诊断包，不引入云端自动遥测：

- **严格字段白名单**：仅包含 Otto CLI/Steward/Node/OS 版本、Connector 能力声明与连接态、Agent 安装/认证状态枚举、脱敏后的错误码与失败阶段、迁移版本号及脱敏队列计数；
- **默认物理排除**：源码、Prompt、完整会话记录、环境变量、凭据/Token、本机绝对路径与未经白名单脱敏的原始报错堆栈；
- **所见即所得**：用户在工作台/CLI 预览的 JSON/文本与最终导出的文件内容按同一份渲染结果生成，字节一致，绝不后台静默上传。

---

## Data contracts

### 本地发行清单（拟议契约）

```ts
export interface LocalStewardReleaseManifest {
  version: string;
  platform: "darwin" | "linux" | "win32";
  arch: "arm64" | "x64";
  nodeRange: string;
  protocolCompatibility: string;
  artifactUrl: string;
  byteLength: number;
  sha256: string;
}
```

### 无 Steward Key 确定性只读委托请求（拟议契约）

```ts
export interface DirectReadonlyDelegation {
  requestId: string;
  threadId?: string;
  deviceId: string;
  repoId: string;
  agent: string;
  slotId?: string;
  templateId: "inspect_recent_changes" | "inspect_repo_status" | "custom_readonly";
  templateVersion: number;
  /** 仅允许在固定模板内作为有界任务补充，不得触发自然语言自动路由 */
  taskText?: string;
  mode: "readonly";
}
```

### 单活迁移持久化控制状态（拟议契约）

```ts
export interface LocalToCloudMigrationState {
  migrationId: string;
  generation: number;
  phase: "prepared" | "frozen" | "exported" | "imported" | "verified" | "rebound" | "activating" | "activated" | "aborted";
  sourceInstanceId: string;
  targetInstanceId?: string;
  snapshotDigest?: string;
  /** 目标端完成单活激活后签发的持久化证据；存在后源端不可逆停用 */
  activationReceipt?: {
    targetInstanceId: string;
    activatedAt: number;
    generation: number;
    receiptDigest: string;
  };
  /** 目标端原子提交不可逆 aborted 后签发的终止回执；源端仅凭此回执方可从 activating 安全解冻 */
  abortReceipt?: {
    targetInstanceId: string;
    abortedAt: number;
    generation: number;
    receiptDigest: string;
  };
  updatedAt: number;
}
```

---

## Authorization and provenance

- **Principal / Provenance**：`DirectReadonlyDelegation` 只能由已认证 Owner 在浏览器工作台发起，携带 `user:web:<requestId>` 来源与 CSRF 校验，并按 `requestId` 严格幂等。
- **Authority**：直接委托依然 100% 经过正式 `Dispatcher`、在线状态、仓库授权范围、Agent 只读能力、账号槽位、冷却、依赖闸门（ADR-0025）与人工接管冻结（ADR-0036）守卫；不因“无 Steward Key”开放任何捷径通道。
- **Evidence**：模板产出的首次汇报必须结构化标明执行者身份、只读边界、确定性 Git 事实与未验证项，避免用户把 Agent 自述误判为全量验证通过。

---

## State transitions and recovery

- **本地安装与升级**：下载至临时隔离目录 → 校验大小与受信任 `sha256` → 兼容性预检 → 原子切换活跃版本引用；中途失败回退至先前可用版本，不破坏持久化 SQLite 数据目录。
- **单机重启恢复**：重启 `otto local` 复用已有 SQLite 账本与本机配对凭据；未完成命令与中断的本地 Worker 沿用现有 Connector 崩溃恢复与对账机制。
- **迁移中断恢复**：源端 `frozen / activating` 状态持久化于本地控制状态中，跨越进程重启持续生效；导出快照内的未完成命令与未决唤醒统一打上迁移栅栏标记，导入端不会盲目补发冻结前遗留命令。若在 `prepare / freeze / export / import / verify` 阶段明确失败且从未发出 `activate`，源端保留经 Owner 显式确认的解冻回退路径；一旦进入 `activating` 且 `activate` 响应丢失或结果不确定，**源端必须 fail-closed 保持冻结，禁止自行恢复调度**——如需人工回滚，必须先由目标端原子提交不可逆 `aborted`（永久拒收该代际后续迟到 `activate`）并签发 `abortReceipt`，源端凭回执方可解冻；目标端凭 `(migrationId, generation)` 幂等拒收重复 `import`，并凭代际栅栏阻止旧备份恢复引发双活。

---

## Non-Goals

- 不在 `@isaac2ingrid/otto` 常规包中引入原生 C++ 依赖、Electron、`node-pty` 或无头浏览器。
- 不将个人订阅客户端（Antigravity、网页 Gemini、桌面客户端等）包装为未授权的通用模型 API 代理。
- 不在本 ADR 中设计或实现无状态 E2EE Relay 服务或托管多实例云（Otto Cloud）。
- 不建设云端自动埋点与后台错误上报遥测系统。
- 无 Key 首版不开放无模板约束的任意写任务自动派发。

---

## Implementation scope

以下为后续实施时须核对与触及的主要模块（`S/` 为 `apps/steward/src/`，`C/` 为 `apps/connector/src/`）：

- **发布与 CLI**：`scripts/local-dev.mjs`（参考隔离模式）、`C/cli.ts`、`apps/connector/package.json`（保持零运行时依赖校验）、新增本地 Steward 发行脚本与清单校验模块。
- **Steward 无 Key 委托与诊断**：`apps/steward/node-host/`、`S/deployment-auth.ts`、`S/workspace-api-routes.ts`、`S/dispatch.ts`、`S/owner-notices.ts`、`S/worktree-audit.ts`（脱敏诊断采集复用）。
- **工作台首次引导**：`apps/steward/ui/`（首次 3 步引导、无 Key 明确派工表单、诊断包预览导出视图）。

---

## Compatibility and rollout

- 对现有 VPS / Cloudflare 部署与已配对 `~/.otto` Connector 100% 零破坏、共存无冲突。
- 老版本 Connector 缺少新能力声明时，仅保留现有常规配对流程，不会误触发本地托管启动。
- 发布分两阶段：先交付 `otto local` 发行校验 + 无 Key 只读模板委托 + 脱敏诊断包，随后补齐 `export/import` 迁移工具链与官方预构建 Docker Compose。

---

## Verification

实施须在隔离本地环境与无凭据模拟夹具下验证以下可观察条件（不以模拟测试替代真实外部用户的 5 分钟冷启动实测）：

1. **无 Key 完整闭环**：未配置任何 Steward 模型 API Key 时，使用支持只读的模拟 Adapter 完成首次委托、结构化证据汇报、停止、进程重启与次日接续；全程 Steward LLM 调用次数为 `0`。
2. **能力缺失 Fail-Closed**：Agent 未登录、未声明 `readonly` 能力、仓库未授权或目标 Thread 处于 ADR-0036 接管冻结态时，请求明确拒绝且绝不静默降级为 `write`。
3. **发行完整性**：篡改发行产物字节、校验和不匹配、版本不兼容或下载中断时拒绝启动，且已有正常版本不受破坏。
4. **环境共存**：`otto local` 与同机已配对的远端生产 `~/.otto` Connector 同时存在时，互不覆盖配置、凭据或后台服务项。
5. **迁移防双活与不可逆切换**：覆盖以下全部故障与重放场景——① 在 `import` 与 `rebind` 之间注入崩溃；② 目标端完成 `activate` 后立即断线（源端未收到响应）；③ 断线后源端与目标端各自独立重启；④ **人工回滚解冻后，先前在途的 `activate` 请求迟到目标端**（验证目标端已原子提交不可逆 `aborted` 并签发 `abortReceipt`，永久拒绝该迟到 `activate`，绝不双活）；⑤ 使用冻结前旧本地备份恢复源端；⑥ 对同一迁移快照重复执行 `import`——验证源端冻结跨重启生效、激活结果未知时绝不自行解冻恢复调度、目标端不重放冻结前未完成写命令，且绝不出现本地与云端双实例同时唤醒同一 Thread 或重复派发同一 Routine。
6. **诊断包脱敏**：构造包含 API Key、源码片段、绝对路径与原始报错的夹具，验证预览文本与最终导出文件完全一致且不含任何敏感泄露。
7. **TLA+ 边界**：若仅复用现有派工命令与本地发行，通常不触及 `formal/EventDelivery.tla`；若修改 Connector 持久化命令/事件交付序，则须运行 `node scripts/verification/run-tla.mjs`（含 `AckBeforePersist` 与 `PoisonEvent` 两个负向对照）。

---

## Consequences

- 外部独立开发者得以以 **\$0 基础设施、\$0 第二套模型 Key** 在数分钟内体验 Otto 的核心价值（Thread 连续性、证据验收、可控停止），消除外部推广的最大冷启动断崖。
- 代价是需要维护一份与 CLI 版本严格对齐的本地 Steward 预构建发行清单及校验流程，并在工作台清晰区分“无 Key 确定性层”与“配置 Steward Key 后的自然语言管家层”，避免用户误以为无 Key 形态就是 Otto 的全部能力。
