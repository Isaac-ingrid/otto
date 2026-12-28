# Otto 运维门禁加固与文档/Showcase 同步实施计划

状态：已完成并验收（2026-12-14；Batch 1 运维/数据留存/CI 双运行时门禁与 Batch 2 双语文档/Showcase 同步全部落地并通过验证）。
前置：[ADR-0009](../../adr/0009-conversable-thread-subtopics.md)（`066`–`069`）、[ADR-0010](../../adr/0010-resident-roles.md)（`070`–`071`）、[ADR-0011](../../adr/0011-projects-and-thread-dependencies.md)（`072`）、[ADR-0012](../../adr/0012-managed-role-skills.md)（`073`）、[ADR-0013](../../adr/0013-bounded-role-fanout.md)（`074`）。
相关文档：[生产自托管设计](../../design/node-host.md)、[岗位托管技能计划](managed-role-skills.md)、[有界岗位扇出计划](bounded-role-fanout.md)。

## 0. 评审结论落地（2026-12-14 源码核对）

| 核对发现 / 审查问题 | 本计划处理 |
| :--- | :--- |
| ADR-0012 / ADR-0013 的 69 项代码改动已按 6 个原子提交（`76097a7..ab4b4eb`）合入 `main` | 本轮聚焦工作树剩余文档收尾、`site/` 同步与运维/CI 门禁加固，不再重复拆提交 |
| 当前工作树已有 10 个已改文件：`README.md`、`README.zh-CN.md` 与 `assets/readme/{en,zh-CN}/*.svg`（8 张图仅做标签文案替换，未改布局） | 保留并复核这 8 张 SVG 的文案对齐、XML 合法性与 LF 换行，不重绘布局、不误回滚 |
| `web.ts` 对 `/app/api/*` 前缀整体拦截，未登录请求任何不存在路径（如 `/app/api/nonexistent`）都会返回假阳性 `401`，导致旧包探活失真 | 在 `workspace-api.ts` 导出 `isKnownWorkspaceApiRoute(method, pathname)` 并在 `web.ts` 鉴权前拦截未知路径返 `404`；补负向测试锁定 |
| `sh_usage_event` 已在 `telemetry.ts` 的 `pruneOldTelemetryRows()` 按日自动清理；`sh_artifact` 已在 `storageHealth()` 中 | 不在 `ledger-retention.ts` 重复删 `sh_usage_event`（仅补入 `storageHealth()` 观测）；`sh_artifact` 只补安全的归档 `diagnosis` 清理 |
| 提前删除 `sh_role_suggestion` 会破坏 `dismissed` 的 `quietUntil` 静默去重；删除归档 Thread 的 `diagnosis` 可能让未决议建议的 `resolveFindingRef` 报 `finding_not_found` | `sh_role_suggestion` 仅清理终态且 `quietUntil` 已过期行；`diagnosis` 清理加蓝图引用保护 + 未决议建议（`pending`/`snoozed`）双保险 |
| `ci.yml` 继续手写 Node Host 白名单易随新 ADR 漂移；`ubuntu-latest`（4 vCPU）默认并发 5 个 Vitest 易抖动；`test/node-host-client-ip.test.ts` 已在 `test/` 下 | `node-24` 切为 `STEWARD_TEST_GROUPS=3` 全量 `test:node` + 4 个 `node-host/testing/*.test.ts`；Node 22 仅跑 4 个 `node-host/testing/*.test.ts` |
| 单体大文件拆分与产品体验扩展（维度 3 / 维度 4）会显著放大本轮回归面 | 明确移出本轮范围，沉淀在 §5 作为下一批待办基线 |

## 1. 范围与非目标

### 本轮范围（分两批推进）

- **Batch 1（运维、数据留存与 CI 门禁加固）**：
  1. `apps/steward/src/workspace-api-routes.ts`、`apps/steward/src/workspace-api.ts`、`apps/steward/src/web.ts`：补齐 `/app/api/*` 精确路由存在性校验与双向防漏登记探针，消除假阳性 `401`。
  2. `apps/steward/src/ledger-retention.ts`、`apps/steward/ui/ops.js`、`apps/steward/test/ops-gates-manifest.test.ts`：单源参数化谓词补齐新表水位安全清理、`storageHealth()` 观测与 Ops 汇总联动（避免既有超 500 行测试文件膨胀）。
  3. `apps/steward/src/prod-verify-manifest.ts`、`scripts/verify-prod.mjs`、`apps/steward/test/ops-gates-manifest.test.ts`、`AGENTS.md`：升级 `050`–`074` Schema 与带 5s 超时的 loopback 探活 Manifest，加本地零凭据防漂移回归。
  4. `.github/workflows/ci.yml`：`node-24` 切换全量 `test:node`（`STEWARD_TEST_GROUPS=3`），消除手工测试白名单；并顺手在 `apps/steward/test/helpers.ts` 与 `apps/steward/test/projects-dep-satisfy.test.ts` 新增 `FakeConnector.waitForEventsAck()` 消除 `test:node` 全量跑下的既有 WebSocket `emit` 竞态。
- **Batch 2（双语文档与静态 Showcase 同步）**：
  1. 复核工作树中 `README.md`、`README.zh-CN.md` 及 `assets/readme/{en,zh-CN}/*.svg`（8 张）。
  2. 同步 `site/index.html`、`site/app.js` 与 `site/og-card.svg` 至 ADR-0009 ~ ADR-0013。

### 明确非目标

- 不重绘 `assets/readme/{en,zh-CN}/*.svg` 图形布局。
- 不做核心单体文件拆分（`steward.ts`、`workspace.js`、`extension.ts`、`worker-manager.ts`、`dispatch.ts`、`i18n.js`、`schema.ts`）。
- 不做 Home 托管技能查阅工具、`Cmd/Ctrl+K` 扩展搜索或托管技能版本回滚（见 §5）。
- 未获显式授权前不执行 `git commit`、`git push` 或 `pnpm deploy:vps`。

## 2. 核心不变量

1. **未认证未知路由必返 `404`**：`/app/api/*` 未知路径或不支持的方法在无 Session Cookie 时必须返回 `404`，而非假阳性 `401`；所有现有合法 `/app/api/*` 路由在无 Cookie 时继续返回 `401 auth_required`。
2. **`dryRun` 与实删严格等价**：`ledger.retention.prune({ dryRun: true })` 与实际删除的 `WHERE` 谓词一一对应，同快照下预测删除数必须等于实删数。
3. **留存清理零语义破坏**：
   - 不删除 `pending` / `snoozed` 或 `quietUntil > nowMs` 的 `sh_role_suggestion`；
   - 不删除 `replayedAt IS NULL` 的 `sh_skipped_event`；
   - 不删除活跃 Thread 的任何产物、不删除 `blueprint` / `patch`、不删除被 `sh_project.blueprintArtifactId` 或活跃（`pending`/`snoozed`）建议引用的 `sh_artifact`；
   - 不与 `telemetry.ts` 重复清理 `sh_usage_event`。
4. **巡检清单零漂移**：`scripts/verify-prod.mjs` 的 Schema 与路由校验清单必须通过本地零凭据测试在全新迁移 SQLite 与 `SELF.fetch` 上逐项验证。
5. **静态站零依赖、零 HTML Sink、LF 规范**：`site/app.js` 维持纯 DOM / `textContent` 构建与完整键盘无障碍；所有文档与静态资产保持纯 LF 换行。

## 3. Batch 1：运维、数据留存与 CI 门禁加固

### 3.1 `/app/api/*` 精确路由存在性校验

- **改动文件**：
  - `apps/steward/src/workspace-api-routes.ts`
  - `apps/steward/src/workspace-api.ts`
  - `apps/steward/src/web.ts`
  - `apps/steward/test/routes-audit.test.ts`、`apps/steward/test/ops-gates-manifest.test.ts`
- **实现要点**：
  1. 在 `workspace-api-routes.ts` 维护并由 `workspace-api.ts` 导出 `isKnownWorkspaceApiRoute(method: string, pathname: string): boolean`，与 `handleWorkspaceApi` 支持的静态路径及正则动态路径（含 GET / POST / PATCH 各路由方法）严格保持一致。
  2. 在 `web.ts`（第 746–752 行 `if (!session) { if (api) { ... } }` 分支内）先校验：
     ```ts
     if (!isKnownWorkspaceApiRoute(request.method, url.pathname)) {
       return new Response("not found", { status: 404 });
     }
     ```
     既使未认证的未知 `/app/api/*` 路径或不支持动词直接返回 `404`（消除假阳性 `401`），又保证已认证请求继续进入 `handleWorkspaceApi` 保留既有 `405 method_not_allowed` 语义。
  3. 回归断言：
     - `GET /app/api/nonexistent` 与 `POST /app/api/nonexistent` 无 Cookie 必返 `404`；
     - `GET /app/api/roles`、`GET /app/api/projects`、`GET /app/api/role-skills` 及 `routes-audit.test.ts` 中全部既有合法 `/app/api/*` 路由无 Cookie 必返 `401`；
     - `ops-gates-manifest.test.ts` 双向校验 `WORKSPACE_API_ROUTE_PROBES`、全部 `ui/*.js` 调用方与 `workspace-api.ts` 静态/动态路由零漂移。

### 3.2 `ledger-retention.ts` 新表留存清理与存储观测

- **改动文件**：
  - `apps/steward/src/ledger-retention.ts`
  - `apps/steward/ui/ops.js`
  - `apps/steward/test/ops-gates-manifest.test.ts`
- **类型扩展**：
  `RetentionPruneResult` 新增三个数值字段：
  - `roleSuggestions: number`
  - `skippedEvents: number`
  - `archivedDiagnosisArtifacts: number`
- **清理规则（默认 `30 * DAY_MS` 窗口，`dryRun` 与实删共用同一判定语义）**：
  1. **`sh_role_suggestion`**：
     ```sql
     DELETE FROM sh_role_suggestion
     WHERE status IN ('accepted', 'dismissed', 'failed')
       AND COALESCE(decidedAt, createdAt) < ${cutoff30d}
       AND (quietUntil IS NULL OR quietUntil <= ${nowMs})
     ```
  2. **`sh_skipped_event`**：
     ```sql
     DELETE FROM sh_skipped_event
     WHERE replayedAt IS NOT NULL
       AND replayedAt < ${cutoff30d}
     ```
  3. **`sh_artifact`（仅已归档 Thread 的 `diagnosis`）**：
     ```sql
     DELETE FROM sh_artifact
     WHERE kind = 'diagnosis'
       AND createdAt < ${cutoff30d}
       AND threadId IN (SELECT threadId FROM sh_thread WHERE archived = 1)
       AND artifactId NOT IN (
         SELECT blueprintArtifactId FROM sh_project WHERE blueprintArtifactId IS NOT NULL
       )
       AND NOT EXISTS (
         SELECT 1 FROM sh_role_suggestion s
         WHERE s.status IN ('pending', 'snoozed')
           AND (
             s.threadId = sh_artifact.threadId
             OR instr(COALESCE(s.proposedActionJson, ''), sh_artifact.artifactId) > 0
           )
       )
     ```
  4. 兼容旧测试夹具：若某张新表在极简测试库中不存在，用 `hasTable` / 安全探测返回 `0`，避免破坏局部表测试。
- **`storageHealth()` 扩展**：
  在现有 12 张表基础上追加观测：
  - `sh_usage_event`
  - `sh_role_suggestion`
  - `sh_skipped_event`
  - `sh_resident_role`
  - `sh_project`
  - `sh_managed_skill`
  - `sh_thread_dep`
- **Ops UI 联动（`apps/steward/ui/ops.js` 第 84 行）**：
  将 `roleSuggestions`、`skippedEvents`、`archivedDiagnosisArtifacts` 加入 `prune_retention` 的 `total` 汇总计算。
- **单测覆盖（`apps/steward/test/ops-gates-manifest.test.ts`）**：
  - `dryRun` 计数与实删结果逐项一致；
  - `sh_role_suggestion`：`pending`、`snoozed`、以及 `dismissed` 但 `quietUntil > nowMs` 均保留；`accepted`/`failed` 及过静默期的 `dismissed` 超 30d 被删；
  - `sh_skipped_event`：`replayedAt IS NULL` 保留，已重放超 30d 被删；
  - `sh_artifact`：活跃 Thread 的 `diagnosis`、归档 Thread 的 `blueprint`/`patch`、被 `sh_project.blueprintArtifactId` 引用、以及被活跃 `sh_role_suggestion`（同 Thread 或跨 Thread `proposedActionJson`）引用的 `diagnosis` 均保留；其余归档超 30d 的 `diagnosis` 被删；
  - `storageHealth()` 完整返回新增表项及非负估算字节数。

### 3.3 `scripts/verify-prod.mjs` 升级与零凭据防漂移回归

- **改动文件**：
  - `apps/steward/src/prod-verify-manifest.ts`（共享 Manifest）
  - `scripts/verify-prod.mjs`（导出 `buildRemoteSchemaCheckScript` / `isDirectInvocation` 并对 `dbPath` 单引号转义，兼容 Windows 大小写盘符与符号链接）
  - `apps/steward/test/ops-gates-manifest.test.ts`
  - `AGENTS.md`（同步 `050`–`065` 描述为 `050`–`074`）
- **导出清单**：
  - `PROD_SCHEMA_EXPECTATIONS`：
    - `tables`：原有 `050`–`065` 11 张表 + 新增 8 张表（`sh_resident_role`、`sh_role_suggestion`、`sh_inbound_route`、`sh_session_usage_cursor`、`sh_project`、`sh_thread_dep`、`sh_managed_skill`、`sh_role_skill_binding`）。
    - `columns`（`Array<{ table: string; column: string }>`）：原有 5 列 + 新增 `066`–`074` 关键列：
      - `sh_thread`: `kind`, `pinnedRepoId`, `piSessionId`, `archiving`, `ownerRoleId`, `externalRef`, `projectId`
      - `sh_run`: `piSessionId`, `relaySource`, `roleId`, `routeRepoId`, `draftOnly`
      - `sh_inbound`: `surfaceScope`, `roleId`, `draftOnly`
      - `sh_outbound`: `surfaceScope`, `roleId`
      - `sh_wake`: `targetSession`, `targetRoleId`, `relaySource`, `threadId`, `routeRepoId`
      - `sh_routine`: `roleId`
      - `sh_note`: `scope_roleId`
      - `sh_outbound_webhook`: `roleFilterJson`
      - `sh_resident_role`: `autoFanout`, `maxConcurrentWorkers`
      - `sh_committee_run`: `membersJson`, `provenance`
      - `sh_artifact`: `metadataJson`
    - `indexes`：原有 3 个 + 新增 `068`–`073` 关键索引（`idx_sh_thread_pi_session`、`idx_sh_role_slug_active`、`idx_sh_role_suggestion_key`、`idx_sh_inbound_route_match`、`idx_sh_thread_external_ref`、`idx_sh_project_slug_active`、`idx_sh_thread_project`、`idx_sh_thread_dep_down`、`idx_sh_thread_dep_pr`、`idx_sh_role_skill_role`）。
  - `PROD_LOOPBACK_PROBES`：
    - 保留 `GET /api/inbound-sources`、`GET /api/outbound-webhooks`、`GET /api/profiles`、`GET /api/artifacts`、`POST /owner/in/github`（期望 `401`）；
    - 新增 `POST /owner/in/gitlab`、`GET /app/api/roles`、`GET /app/api/projects`、`GET /app/api/role-skills`（期望 `401`）；
    - 新增负向探针 `GET /app/api/nonexistent`（期望 `404`，防止路由预检回退为假阳性 `401`）。
- **防漂移回归（`apps/steward/test/ops-gates-manifest.test.ts`）**：
  - 导入 `PROD_SCHEMA_EXPECTATIONS` 与 `PROD_LOOPBACK_PROBES`；
  - 在全新迁移后的 SQLite 中逐项断言 `tables` / `columns` / `indexes` 全部存在；
  - 对 `PROD_LOOPBACK_PROBES` 逐项发无凭据 `SELF.fetch`，精确断言预期状态码（`401` / `404`）；
  - Node 运行时分支直接动态 `import` `scripts/verify-prod.mjs`，校验 `buildRemoteSchemaCheckScript()` 的单引号转义与完整表/列/索引输出，以及 `isDirectInvocation()` 跨平台匹配。

### 3.4 `.github/workflows/ci.yml` 双运行时覆盖升级

- **改动文件**：`.github/workflows/ci.yml`
- **具体变更**：
  1. `test` Job（Linux Node 22）：
     - 将第 45 行 Node Host 专项测试精简为 4 个位于 `node-host/testing/` 下的文件：
       ```sh
       pnpm --filter @isaac2ingrid/steward exec vitest run --config vitest.node.config.ts node-host/testing/public-origin.test.ts node-host/testing/tcp.test.ts node-host/testing/body-limit.test.ts node-host/testing/browser-network.test.ts
       ```
       （`test/node-host-client-ip.test.ts` 已在 `apps/steward/test/` 下，由 `pnpm -r test` 与 `node-24` 的 `test:node` 自动覆盖。）
  2. `node-24` Job（Linux Node 24）：
     - 显式设置 `STEWARD_TEST_GROUPS: "3"`（加 `generated-auth` 共 4 并发进程，匹配 `ubuntu-latest` 4 vCPU）运行全量 `pnpm --filter @isaac2ingrid/steward test:node`；
     - 紧接着执行 4 个 `node-host/testing/*.test.ts` 专项测试。

### 3.5 Batch 1 验收门禁

1. `corepack pnpm -r typecheck`
2. `corepack pnpm --filter @isaac2ingrid/steward typecheck:node-host`
3. `node --check apps/steward/ui/*.js`
4. `node --check scripts/verify-prod.mjs`
5. `workerd` 定向回归：`corepack pnpm --filter @isaac2ingrid/steward exec vitest run test/ops-gates-manifest.test.ts test/continuous-hardening.test.ts test/routes-audit.test.ts test/projects-dep-satisfy.test.ts test/ui-modules.test.ts test/web-workspace.test.ts`
6. `node` 运行时回归：上述测试文件 + `node-host/testing/*.test.ts`（`--config vitest.node.config.ts`）
7. 本地模拟 `node-24` 新 CI 策略：`STEWARD_TEST_GROUPS=3 corepack pnpm --filter @isaac2ingrid/steward test:node`

## 4. Batch 2：双语 README/SVG 复核与静态 Showcase 同步

### 4.1 工作树既有 README 与 8 张 SVG 复核

- **涉及文件**：
  - `README.md`、`README.zh-CN.md`
  - `assets/readme/en/{hero,architecture,workspace-proof,orchestration}.svg`
  - `assets/readme/zh-CN/{hero,architecture,workspace-proof,orchestration}.svg`
- **核对清单**：
  1. 复核中英 README 新增段落（ADR-0012 托管技能、ADR-0013 有界扇出与 `draftOnly` / `planTargetToken` 两步重确认）的事实数字、锚点链接与中英语义对称性。
  2. 保留 8 张 SVG 已做的标签文案同步（不重绘图形骨架），检查 XML 合法性（无未闭合标签/非法转义字符）与纯 LF 换行。

### 4.2 静态 Showcase 同步（`site/`）

- **改动文件**：
  - `site/index.html`
  - `site/app.js`
  - `site/og-card.svg`（核对底部摘要与副标题是否需微调）
- **同步内容（中英双语严格对称）**：
  1. **Hero、Meta 与 Facts**：覆盖对话式 Thread、常驻岗位、跨仓项目与 DAG 依赖、托管技能、有界异构会诊与 `launch_plan` 审批闭环。
  2. **6 个交互场景 Tab（维持 6 Tab 紧凑布局，零 HTML sink）**：
     - `01` 对话式 Thread + `/btw` 旁白与独立 Git worktree 派发
     - `02` 常驻岗位（`@slug`）、签名入站分诊与跨仓托管技能（`always_worker` / `on_demand` / `{slug, sha256}` 绑定）
     - `03` 跨仓项目（`#slug`、`otto-project-spec`）、DAG 依赖门禁与目标绑定确认（`targetToken`）
     - `04` 有界异构会诊（`spawn_committee`）、发现板一键起草（`draftOnly` → `launch_plan`）与双层质量门禁
     - `05` PR 零检出盲审、双粒度限流冷却续跑与零 Token 本地探针
     - `06` 双账本费用归因、水位安全留存清理与工作树审计清理
  3. **架构 SVG 与 8 张设计取舍卡**：核对控制面真实页签数（同步自 `apps/steward/ui/control-plane.js`）、SQLite 职责项、托管技能零磁盘污染与并发制动 / `planTargetToken` 两步重确认边界。
  4. **Docs 入口网格**：补充 ADR-0009 ~ ADR-0013 及最新核心文档链接。

### 4.3 Batch 2 验收门禁

1. `node --check site/app.js`
2. 8 张 `assets/readme/**/*.svg` 与 `site/og-card.svg` 的 XML 结构校验
3. 本地浏览器（Playwright / 静态预览）核对 `site/index.html`：中英切换、6 个场景 Tab 鼠标与键盘 `←/→` 切换、无控制台报错与布局溢出
4. `git diff --stat` 与 CRLF 扫描，确保零全文件换行污染

## 5. 延后批次备忘（本轮不做）

后续批次若推进维度 3 / 维度 4，沿用本次评审已收敛的约束：

- **Home 按需查阅托管技能**：合并为单个工具 `read_managed_skill(slug?)`（省略 `slug` 返回轻量目录，传入 `slug` 返回正文），节省一半常驻工具 Schema Token，且仅对 Home 会话暴露（Role 会话保持 `read_role_skill` 隔离）。
- **`Cmd/Ctrl+K` 搜索扩展（Projects / Roles / Managed Skills / `diagnosis`）**：低基数表走参数化 `LIKE` + `sanitizeSearchText` 脱敏与内存打分，不新建 FTS5 虚表与触发器。
- **托管技能回滚**：若未来确有强回滚诉求，回滚必须走正常 CAS 更新语义触发 `skill_changed` 与重盖章（避免静默绕过审批），优先评估轻量追加表（最近 `N=5` 版）而非易被二次保存顶掉的单列快照。
- **核心单体文件解耦**：按需借路拆分（Strangler）；若做低风险前置拆分，优先 `schema.ts`（按迁移号段）与 `extension.ts`（按工具域），不做无业务动因的集中大重构。
