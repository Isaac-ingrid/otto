# ADR-0026: Verified Team Council & Living Playbook

Status: Accepted (2026-12-28; Parts A & B implemented and verified across connector, steward workerd & node, and Chromium Playwright)
Wave: Wave 2 (P1 · 迁移 `086` 原子落库完整 DDL 后，Part A 与 Part B 的功能逻辑、开关与验收各自独立发布)
Prerequisites: Track 0 `AgentProfile.model` 全线透传修复、[ADR-0010](0010-resident-roles.md)、[ADR-0012](0012-managed-role-skills.md)、[ADR-0013](0013-bounded-role-fanout.md)、[ADR-0016](0016-cross-engine-in-place-handoff.md)（写谱系）、[ADR-0017](0017-sandboxed-html-artifacts-and-visual-evidence.md)（可选可视化决策页）
Related / Supersedes: 扩展 [ADR-0013](0013-bounded-role-fanout.md) 只读会诊为多模型 Verified Team Council；扩展 [ADR-0010](0010-resident-roles.md) 岗位工作法演化；可选引用 [ADR-0025](0025-durable-thread-constraints-and-idle-context.md) 约束版本（不构成硬阻塞）；为 [ADR-0028](0028-bounded-inter-agent-consultation-and-cross-role-review.md) 提供证据清单与独立审阅契约
Planned migration: `086_council_and_role_playbook`（遵循 `schema.ts:27–37` 一次性迁移登记约束：首次实施 `086` 时必须原子安装 Part A 与 Part B 的全部完整 DDL，**严禁向已发布的迁移 ID 追加 DDL**；功能可独立启用与验收；若确需拆分 DDL 落地时间则须分配新迁移 ID）

---

## Context

在 [orca-deep-dive-2026.md](../research/orca-deep-dive-2026.md)（主题 4、5）与 [产品宪章](../product-charter.md) 共创中，Otto 要真正实现“帮助人做正确的事”和“越用越懂你”，存在两项最核心的 Wave 2 护城河能力：

1. **Verified Team Council（多模型深度会诊）**：现有 `spawn_committee` 已具备 2–4 路只读并发与 `diagnosis` 汇总，但在做高风险方案决策时仍缺四块关键拼图——① 受控 `modelFamily` 真异构核验（防止不同引擎/别名实跑同一模型家族）；② 代码阅读现场一致校验（防止两台机器读了不同 commit 或不同脏目录而被误判为观点分歧）；③ 强制暴露前提假设（`assumptions`）、证伪条件（`disconfirmingEvidence`）与少数派高严重度预警；④ 在不破坏既有 `sh_committee_run.status = 'running'` 语义的前提下支持 V2 单分歧点定向质询。
2. **Living Playbook（对话即教学的活岗位工作法）**：Otto 现有无感记忆闭环偏向仓库工程踩坑（project 层），缺少从 Owner 日常纠偏中演化岗位工作法（L3 工作法学习，如“每次给 3–4 个并排变体并附竞品对照表”）的受控机制；同时绝不能照搬允许模型静默覆写 `SOUL.md` 或把硬约束写成自然语言 Prompt 的高危做法。

本 ADR 将上述两个独立决策域组织为 **Part A（Team Council）** 与 **Part B（Living Playbook）**：二者共享「身份/来源/授权/证据分离（G1）」与「可核实证据优先」，但 **Council 不依赖 Playbook，Playbook 不依赖 Council，允许按需分批上线与独立验收**。

---

## Decisions

### Part A · Verified Team Council（独立交付域）

#### A1. 四层解耦与可核实模型异构
- 明确解耦：`Resident Role / Home`（主持与权限边界）→ **`Council Preset`**（议题类型、认知席位 `lens`、异构策略与轮次）→ `Agent Profile`（引擎/模型/槽位/机器）→ `Committee Run`（本次实际快照与证据）。
- **受控 `modelFamily` 异构**：由受控模型目录映射到明确 `modelFamily`，联合记录配置 Profile、实际下发 `requestedModel`、运行时观测 `observedModel`、执行引擎、账号槽位与 ADR-0016 写谱系。**不同 Agent 名称（如 `pi` + `claude-code` + `opencode` 同跑 Claude）、不同账号槽位、不同模型别名均不得自动宣称异构**；无法确认实际家族时显示“未知”，禁止包装成已验证异构会诊；Fallback 后必须重检全体席位多样性——普通模式显式标降级，**严格模式一律拒绝**（Owner 可显式改选降级模式重新发起，但降级结果**绝不可标记为 Verified 异构会诊**）。

#### A2. 代码基线与工作现场一致性（`CouncilEvidenceManifest`）
- 仅比对 `baseSha` 不足以证明两台机器阅读了同一代码现场（相同 HEAD 下可能存在不同未提交脏改动）。每次 Council 必须记录 `CouncilEvidenceManifest`（含每个仓库的 `repoId`、`baseSha`、`dirtyPolicy: "reject" | "frozen_snapshot"`、`questionDigest` 与可选 `constraintRevision`；当 `dirtyPolicy = "frozen_snapshot"` 时 **`snapshotDigest` 为必填非空字段**）。
- **席位级实测基线回执**：除在 `sh_committee_run` 记录预期清单外，每个席位执行时必须在 `sh_council_round_member.observedBaselineJson` 回传其实际读取到的仓库 `repoId / baseSha / workingTreeClean / observedSnapshotDigest` 回执；Steward 逐席位核对实测回执与预期 `CouncilEvidenceManifest` 是否一致，避免仅记录“预期基线”而未核实“实际读了什么”。
- V1 默认优先使用干净、固定提交基线：**若预期 `CouncilEvidenceManifest` 自身缺少有效基线或 `dirtyPolicy = "frozen_snapshot"` 时缺失必填 `snapshotDigest`，直接拒绝启动 Council**；若启动后某个席位的实测回执缺失、读取失败或相对预期 `CouncilEvidenceManifest` 发生漂移，则将该席位降级标记为 `incomparable`，**绝不计入已验证共识**。

#### A3. V1 全 Connector 盲独立会诊 & 阶段状态机（不破坏 `status = 'running'`）
- **保留 `sh_committee_run.status` 生命周期契约**：经源码核对，`apps/steward/src/committee.ts` 与 `steward.ts` 多处直接依赖 `status IN ('running', 'completed', 'cancelled')`。严禁修改 `status` 枚举，而是新增正交 `phase` 与 `phaseRevision` 列：
  - V1 路径：`running_round_1 → awaiting_synthesis → finalizing → completed`（旧历史记录 `phase = NULL` 沿用原有语义）；
  - V2 路径（可选单分歧点定向质询，绝不扩成全员互评群聊）：`awaiting_synthesis → running_round_2 → finalizing → completed`；
  - 任意非终态均可取消（`status = 'cancelled'`、`phase = 'cancelled'`），终态不可逆；轮次推进与汇总严格走 `phaseRevision` 原子 CAS。
- **执行形态与预算**：V1 100% 采用 Connector 只读 Worker（*Grounded Code & Architecture Council*）；扩展 `diagnosis` JSON（带版本字段兼容旧格式，严守单份 `<= 4 KiB`、汇总 `<= 6 KiB` 预算）增加 `stance / proposal / evidenceRefs / assumptions / disconfirmingEvidence / confidence (high|medium|low)`（不做未校准百分比投票）；超限时严禁截断高严重度 Blocker 与证据引用，必须明标内容未完整呈现。
- **区分独立会诊与正式质量门禁**：首轮严禁席位互看推理，且不注入作者摘要、岗位私有记忆或其他间接转述；Council 验证判断依据，但不能自动替代既有写后质量门禁。

#### A4. 原生 `Council Matrix` 与少数派预警硬保护
- 在 `apps/steward/ui/fanout-view.js` 呈现原生 `Council Matrix`：清晰列出已返回/缺席/失败/不可比较席位、各席位假设/主张/证据/证伪条件，并**强制保留所有有依据的少数派高严重度预警（多数票绝不能抹掉 Blocker 反例，缺席不计共识）**。
- 仅在 Council 彻底达到 `completed` 后才开放 `Draft build plan`，且严格延续 ADR-0013 `draftOnly → launch_plan → Owner approval → dispatch_plan`。

---

### Part B · Living Playbook（独立交付域）

#### B1. 表面一份“活岗位手册”，底层五层分权治理（绝不折叠）

| 层级 | 权威与修改路径 | 能否放宽执行权限 |
| :--- | :--- | :--- |
| **1. Charter**（`sh_resident_role.soulText`） | 控制面锁定，Owner 显式设定岗位职责边界 | 否 |
| **2. Playbook**（`sh_role_playbook_entry`） | Owner 批准的可演化通常工作法（`principle / workflow / deliverable`） | **绝不能放宽任何 Runtime Policy** |
| **3. Shared Skills**（ADR-0012 `sh_managed_skill`） | 跨岗位共享团队规程，绑定精确 `{slug, sha256}` | 否 |
| **4. Runtime Policies**（Profile / Council Policy / Recipe / Gate） | 代码硬强制的权限、工具、预算、门禁与禁止静默降级 | 唯一执行权限权威 |
| **5. Memory**（`sh_note` 四层） | 有来源、可修正、可遗忘的事实与经验（解释为什么） | 否 |

#### B2. 对话即教学的受控修订卡与冲突安全 Undo
- 对话中 Owner 明确纠偏工作方式时，Role 仅可生成**修订候选 Diff 卡**（`[采纳更新] [仅本次] [编辑]`），展示具体 Diff 与基准 `playbookRevision`；`仅本次` 绝不写入永久 Playbook；涉及放宽授权边界的要求禁止进入 Playbook，须转入正式权限设置。
- 采纳前必须通过 `playbookRevision` CAS 核验，提交入库后方可热生效并展示 `vN 已生效 · 撤销`。
- **Undo 是受版本校验的新修订操作**：严禁无条件把整个岗位回滚到旧快照；若该条或同域已有后续用户修改，必须提示冲突范围并拒绝静默覆盖后续改动。

#### B3. 严格区分「已采纳 → 已加载 → 已验证」
- **Adopted**：Owner 批准的 `entryId@revision` 已入库；
- **Loaded**：具体某次 Worker/Role 执行快照明确记录加载了该 `playbookRevision`；
- **Verified**：存在针对该次工作与规则的客观核验记录（Gate Receipt、Artifact 或 Council/Review 证据）；
- 绝不把“写进 Prompt”等同于“已学会并遵守”，且旧执行绝不因后续采纳新规则而被追溯认定为合规。

#### B4. Role Bundle 声明式导入导出
- 支持将岗位声明打包导入/导出（`role.yaml` + `SOUL.md` + `skills/*.md` + `councils/*.yaml` + `playbook.yaml`）。
- **导入默认安全态**：`paused`、`autoFanout = false`，仓库范围、Profile 与策略由本地 Owner 重新映射，存在冲突时预览差异、禁止静默覆盖现有岗位；**导出物理禁止携带**任何密钥、账号槽位凭据、Webhook Secret、私有 Memory、历史 Thread、本机绝对路径及隐含 Owner 授权。

---

## Data contracts

### Steward 迁移 `086_council_and_role_playbook`（拟议 · 首次实施须原子安装 A/B 完整 DDL）

> `apps/steward/src/schema.ts:27–37` 按 migration `id` 登记已执行迁移并直接跳过重复 `id`；因此以下 Part A 与 Part B 的全部 DDL 必须在首次实施 `086` 时一次性原子落库，**绝不允许先发仅含 Part A 的 `086`、后续再往 `086` 追加 Part B DDL**。

```sql
-- Part A: Verified Team Council
CREATE TABLE sh_council_preset (
  presetId TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 1,
  label TEXT NOT NULL,
  specJson TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  updatedAt INTEGER NOT NULL
);

ALTER TABLE sh_committee_run ADD COLUMN phase TEXT;
ALTER TABLE sh_committee_run ADD COLUMN phaseRevision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sh_committee_run ADD COLUMN presetSnapshotJson TEXT;
ALTER TABLE sh_committee_run ADD COLUMN evidenceManifestJson TEXT;
ALTER TABLE sh_committee_run ADD COLUMN synthesisArtifactId TEXT;

CREATE TABLE sh_council_round_member (
  committeeId TEXT NOT NULL,
  round INTEGER NOT NULL,
  seatId TEXT NOT NULL,
  workerId TEXT NOT NULL,
  status TEXT NOT NULL,
  /** 该席位实际读取到的代码现场基线回执，用于对照 CouncilEvidenceManifest */
  observedBaselineJson TEXT,
  resultArtifactId TEXT,
  settledAt INTEGER,
  PRIMARY KEY (committeeId, round, seatId)
);

-- Part B: Living Playbook
ALTER TABLE sh_resident_role ADD COLUMN playbookRevision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE sh_role_playbook_entry (
  entryId TEXT PRIMARY KEY,
  roleId TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('principle', 'workflow', 'deliverable')),
  appliesWhen TEXT,
  body TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'active', 'superseded', 'retired')),
  sourceRef TEXT NOT NULL,
  evidenceRefsJson TEXT,
  approvedBy TEXT,
  approvedAt INTEGER,
  supersedesId TEXT
);

CREATE INDEX idx_role_playbook_active
  ON sh_role_playbook_entry(roleId, status, category);
```

### `CouncilEvidenceManifest`（Part A 契约）

```ts
export type CouncilRepoBaseline =
  | {
      repoId: string;
      baseSha: string;
      dirtyPolicy: "reject";
    }
  | {
      repoId: string;
      baseSha: string;
      dirtyPolicy: "frozen_snapshot";
      /** dirtyPolicy = frozen_snapshot 时严格必填，禁止为空 */
      snapshotDigest: string;
    };

export interface CouncilSeatObservedReceipt {
  seatId: string;
  workerId: string;
  repositories: Array<{
    repoId: string;
    baseSha: string;
    workingTreeClean: boolean;
    observedSnapshotDigest?: string;
  }>;
  evidenceArtifactRef?: string;
}

export interface CouncilEvidenceManifest {
  schemaVersion: 1;
  repositories: CouncilRepoBaseline[];
  questionDigest: string;
  constraintRevision?: number;
  seatReceipts?: CouncilSeatObservedReceipt[];
}
```

---

## Authorization and provenance

- **Council**：不授予任何写权限；自动触发继续受 ADR-0013 `autoFanout` 与成员上限约束；高置信度结论绝不自动转为写审批；受 ADR-0022 接管冻结的 Thread 禁止通过 Council 产物绕过冻结启动施工。
- **Playbook**：模型仅能提出 `proposed` 修订候选，绝不可自行 `active` 或改写 `Charter / Runtime Policy`；所有永久条目必须有 `user:*` 审批来源，粘贴/引用内容遵循防粘贴污染规则不得作为教学授权。

---

## State transitions and recovery

- **Part A 结算守卫**：`apps/steward/src/ledger-events.ts` 的 `onMemberSettled`、`committee.ts`、超时 sweep、取消与 `draftPlanFromCommittee` 必须共同遵守 `phase` 与 `phaseRevision` CAS；Round 1 结束不等于 Council 完成；重放、迟到成员报告或重启不得重复触发汇总或复活已取消的委员会；取消覆盖全部轮次。
- **Part B 并发修订**：同一岗位并发弹出多张修订卡时，后点击的一方若基准 `playbookRevision` 已过时，返回冲突并展示最新 Diff 重新确认；Undo 同样执行 CAS 校验。

---

## Non-Goals

- 不引入多 Bot 自由 `@mention` 群聊或多数票自动写代码。
- 现阶段不为 Team Council 重构 Per-Role Steward Model 凭据热切换（多模型协作继续立足 Worker 层）。
- V1 不将未查仓的纯 API `Context-only Advisor` 席位包装成独立代码审阅（若未来按需引入，必须在 Matrix 中硬性标注未独立查仓）。
- 不允许模型直接静默修改 `SOUL.md` 或将硬执行策略降级为自然语言规则。

---

## Implementation scope

- **Part A**：`apps/steward/src/schema.ts`、`apps/steward/src/committee.ts`、`apps/steward/src/ledger-events.ts`、`apps/steward/src/steward.ts`、`apps/steward/src/dispatch.ts`、`apps/steward/src/parallel-groups.ts`、`apps/steward/src/profiles-artifacts.ts`、`apps/steward/ui/fanout-view.js`。
- **Part B**：`apps/steward/src/schema.ts`、`apps/steward/src/ledger-roles.ts`、`apps/steward/src/role-skills-api.ts`、`apps/steward/src/notes.ts`、`apps/steward/src/steward-roles-runtime.ts`、`apps/steward/ui/roles-pane.js`、`apps/steward/ui/roles-view.js`。

---

## Compatibility and rollout

- **原子迁移 × 独立启用**：`086_council_and_role_playbook` 首次合入时原子安装 A/B 完整 DDL（严禁对已发布迁移 ID 追加列/表）；在此基础上，Part A 与 Part B 的运行时逻辑、UI 与开关可独立启用、独立验收与分批开放。旧 `sh_committee_run` 行 `phase = NULL` 沿用既有行为，旧岗位 `playbookRevision = 0` 默认无额外注入开销。
- 普通用户无需预先创建 `Council Preset`、`Playbook` 或 `Role Bundle`，所有高级能力从日常事项与纠偏中按需浮现。

---

## Verification

### Part A（Team Council）
1. **真异构核验**：配置不同 Agent 名但同 `modelFamily` 别名，验证不宣称异构；未知家族明标未知；Fallback 破坏异构时严格模式一律拒绝，Owner 显式改选降级模式后结果绝不标记为 Verified。
2. **现场一致性与席位实测回执**：验证预期 `CouncilEvidenceManifest` 在 `dirtyPolicy = "frozen_snapshot"` 缺失必填 `snapshotDigest` 时直接拒绝启动；验证两台机器席位实测回执为不同 SHA、相同 SHA 但存在不同未提交脏改动、或某席位实测回执缺失/相对预期清单漂移时，均拒绝算入已验证共识并标为 `incomparable`。
3. **已有间接污染路径盲审隔离（Wave 2 即刻验证，不等 ADR-0028）**：在作者报告摘要、岗位私有记忆与 ADR-0025 接续简报中埋入特定标记，验证 Council 首轮独立席位输入中零出现。
4. **少数派与缺席保护**：2 票赞成 + 1 票带证据高严重度 Blocker，以及 1 席位超时缺席时，Matrix 完整保留 Blocker 且不将缺席计入共识。
5. **阶段状态机与事件重放**：验证 Round 1 未收口前禁止 `Draft build plan`；取消覆盖所有轮次；迟到成员报告、重启与重放不会重复汇总或复活已取消委员会。
6. **TLA+ 边界**：因修改 `ledger-events.ts` 委员会结算与事件回放逻辑，**高概率触及**事件交付路径，实施时须运行 `node scripts/verification/run-tla.mjs`（验证 `EventDelivery.cfg`、`AckBeforePersist.cfg`、`PoisonEvent.cfg`）及完整实现回归（同时注意 TLC 现有模型不替代 Council 阶段状态机自身的状态转换与崩溃恢复测试）。

### Part B（Living Playbook）
1. **权限与防提权**：恶意/越权 Playbook 提案试图放宽写权限或跳过盲审门禁时，Runtime Policy 仍硬拦截且修订被拒。
2. **并发与 Undo 安全**：旧版修订卡点击返回版本冲突；连续采纳 v1 → v2 后撤销 v1，有冲突时提示范围绝不静默覆盖 v2。
3. **三态留证分离**：采纳新 Playbook 后，既有历史执行不被追溯标为已遵守；仅在加载该版本并产出独立校验记录后才显示 Verified。
4. **Role Bundle 卫生**：导出包校验零密钥/零记忆/零本机路径；导入后默认 `paused`、`autoFanout = false` 且冲突预览不覆盖现有岗位。
5. **迁移升级回归**：模拟从「已执行完整 `086`、仅启用 Council」的存量数据库实例升级并开启 Living Playbook，验证无需重跑或篡改 `086` 即可完整读写 `sh_role_playbook_entry` 与 `playbookRevision`。

---

## Consequences

- Otto 在高风险技术决策与长期岗位可教性上形成清晰代差，同时守住单信任根、代码硬门禁与非群聊编排底座。
- 维持同一编号下的 Part A / Part B 独立交付，既避免 ADR 编号过度碎片化，又防止两个独立功能域在排期上互相阻塞。
