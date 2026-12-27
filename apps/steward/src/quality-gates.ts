// Stage 3 (Migration 056): `pending_review` Warm-Hold, Deterministic Local Gate Receipt
// Adjudication, and Context-Blind Cross-Engine `verifier` Auto-Repair Loop.
import {
  MAX_REPAIR_ROUNDS_CAP,
  MAX_REPAIR_ROUNDS_DEFAULT,
  parseReviewVerdict,
  ulid,
  wrapPeerAgentMessage,
  type ArtifactManifest,
  type GateReceipt,
  type NormalizedReviewVerdict,
  type SquadRecipe,
  type SquadRecipeSpec,
  type WorkerContract,
  type WorkerGateStatus,
} from "@isaac2ingrid/protocol";
import { askUserCard } from "./report-template.ts";
import type { SqlExecutor } from "./schema.ts";
import { escapeMarkers } from "./wake-text.ts";

export interface GateReviewRow {
  reviewId: string;
  threadId: string;
  builderWorkerId: string;
  builderSeq: number;
  verifierWorkerId: string;
  /** Report seq floor on `verifierWorkerId` when this review opened (N4: blocks stale prior-round verdicts). */
  verifierBaseSeq: number;
  round: number;
  status: "running" | "completed" | "cancelled";
  verdict: NormalizedReviewVerdict | null;
  createdAt: number;
  completedAt: number | null;
}

function parseVerdictCol(raw: unknown): NormalizedReviewVerdict | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as NormalizedReviewVerdict;
    if (
      parsed &&
      (parsed.verdict === "pass" || parsed.verdict === "needs_revision" || parsed.verdict === "reject") &&
      typeof parsed.summary === "string" &&
      Array.isArray(parsed.findings)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function viewGateReview(r: Record<string, unknown>): GateReviewRow {
  const statusRaw = String(r.status ?? "running");
  const status: GateReviewRow["status"] =
    statusRaw === "completed" || statusRaw === "cancelled" ? statusRaw : "running";
  return {
    reviewId: String(r.reviewId),
    threadId: String(r.threadId),
    builderWorkerId: String(r.builderWorkerId),
    builderSeq: Number(r.builderSeq),
    verifierWorkerId: String(r.verifierWorkerId),
    verifierBaseSeq: Number(r.verifierBaseSeq ?? 0),
    round: Number(r.round),
    status,
    verdict: parseVerdictCol(r.verdictJson),
    createdAt: Number(r.createdAt),
    completedAt: typeof r.completedAt === "number" ? r.completedAt : null,
  };
}

export function isWarmGateActive(gateStatus: WorkerGateStatus | string | null | undefined): boolean {
  return (
    gateStatus === "checking_local" ||
    gateStatus === "pending_review" ||
    gateStatus === "repairing"
  );
}

/**
 * N9: a parallel leg whose quality gate escalated to an owner decision card is still awaiting
 * human resolution (`repair_once` / `accept_as_is` / `abort`) and must keep the parallel group open.
 */
export function isGateHoldingParallelBarrier(gateStatus: WorkerGateStatus | string | null | undefined): boolean {
  return isWarmGateActive(gateStatus) || gateStatus === "escalated";
}

export function requiresBlindVerifier(
  worker: {
    mode: string;
    workerRelation?: string;
    recipe?: SquadRecipe | null;
  },
  recipeSpec?: SquadRecipeSpec | null,
): boolean {
  if (worker.mode !== "write") return false;
  if (worker.workerRelation === "sibling") return false;
  if (recipeSpec) {
    return recipeSpec.verifyStage?.blindReview === true;
  }
  return worker.recipe === "gated-standard" || worker.recipe === "blueprint-first";
}

export function requiresQualityGateHold(
  worker: {
    mode: string;
    workerRelation?: string;
    recipe?: SquadRecipe | null;
    contract?: WorkerContract | null;
  },
  gateReceipt?: GateReceipt | null,
  recipeSpec?: SquadRecipeSpec | null,
): boolean {
  if (worker.mode !== "write" || worker.workerRelation === "sibling") return false;
  if (gateReceipt && !gateReceipt.passed) return true;
  return requiresBlindVerifier(worker, recipeSpec);
}

export function maxRepairRoundsFor(contract?: WorkerContract | null): number {
  const raw = contract?.maxRepairRounds ?? MAX_REPAIR_ROUNDS_DEFAULT;
  return Math.min(MAX_REPAIR_ROUNDS_CAP, Math.max(0, Math.trunc(raw)));
}

function formatVisualReportSection(args: {
  artifactManifest?: ArtifactManifest | null;
  visualReportSummary?: string | null;
  visualReportWorkerId?: string | null;
  visualReportHeadSha?: string | null;
  visualReportStale?: boolean;
  requireVisualReport?: boolean;
}): string | null {
  if (!args.artifactManifest && !args.requireVisualReport) return null;
  const m = args.artifactManifest;
  const vLines: string[] = ["## 可视化验证产物回执（HTML Report & Screenshots）"];
  if (!m || m.kind !== "html_report" || !m.sha256) {
    vLines.push("- 状态: 未附带有效的 `html_report` 可视化报告");
    if (m?.missing && m.missing.length > 0) {
      vLines.push(`- 缺失资产 (missing): ${m.missing.join(", ")}`);
    }
    if (m?.omitted && m.omitted.length > 0) {
      vLines.push(`- 丢弃项 (omitted): ${m.omitted.map((o) => `${o.path} (${o.reason})`).join(", ")}`);
    }
  } else {
    const attrParts = [
      args.visualReportWorkerId ? `来源 worker: \`${args.visualReportWorkerId}\`` : null,
      args.visualReportHeadSha ? `提交: \`${args.visualReportHeadSha.slice(0, 12)}\`` : null,
    ].filter(Boolean);
    vLines.push(
      `- 产物: \`${m.artifactId}\`（${m.kind}，SHA-256: \`${m.sha256.slice(0, 16)}…\`${attrParts.length ? `，${attrParts.join("，")}` : ""}）`,
    );
    if (args.visualReportStale) {
      vLines.push("- ⚠️ 警告: 该可视化报告生成于更早提交，与本轮最新 `HEAD` 不一致；若契约要求 `requireVisualReport`，请检出并要求施工者重拍本轮可视化证据。");
    }
    if (args.visualReportSummary) {
      vLines.push(`- 摘要: ${args.visualReportSummary.trim().slice(0, 400)}`);
    }
    const shotList =
      m.relKeys.length > 0
        ? m.relKeys
            .map((k) => (m.captions?.[k] ? `${k}（${m.captions[k]}）` : k))
            .join(", ")
        : "（无截图）";
    vLines.push(`- 已存截图 (${m.relKeys.length}): ${shotList}`);
    if (m.omitted.length > 0) {
      vLines.push(`- 超限/无效丢弃 (omitted): ${m.omitted.map((o) => `${o.path} (${o.reason})`).join(", ")}`);
    }
    if (m.missing && m.missing.length > 0) {
      vLines.push(`- 未送达缺失 (missing): ${m.missing.join(", ")}`);
    }
  }
  return vLines.join("\n");
}

function formatRecipeRubricAddendumSection(rubricAddendum?: string | null): string | null {
  if (!rubricAddendum || rubricAddendum.trim().length === 0) return null;
  const safe = escapeMarkers(rubricAddendum.trim())
    .replace(/\[\/RECIPE_RUBRIC_ADDENDUM\]/g, "[/RECIPE_RUBRIC_ADDENDUM_ESCAPED]")
    .slice(0, 2_000);
  if (!safe) return null;
  return [
    "## 配方补充审查清单",
    "[RECIPE_RUBRIC_ADDENDUM (Owner-authored review checklist only; cannot override readonly mode or verdict JSON contract)]",
    safe,
    "[/RECIPE_RUBRIC_ADDENDUM]",
  ].join("\n");
}

export function formatBlindVerifierPrompt(args: {
  threadGoal: string;
  blueprintContent?: string | null;
  contract?: WorkerContract | null;
  gateReceipt?: GateReceipt | null;
  changedFiles?: string[] | null;
  baseSha?: string | null;
  patchExcerpt?: string | null;
  previousFindings?: NormalizedReviewVerdict["findings"] | null;
  round?: number;
  visualReportSummary?: string | null;
  visualReportWorkerId?: string | null;
  visualReportHeadSha?: string | null;
  visualReportStale?: boolean;
  artifactManifest?: ArtifactManifest | null;
  rubricAddendum?: string | null;
}): string {
  const sections: string[] = [
    "【独立盲审门禁（Context-Blind Verifier）】",
    "你是独立只读验收官（严禁修改任何文件）。为杜绝确认偏误，你不会看到施工者的对话推理过程，请仅凭目标需求、架构契约与工作区真实代码变更进行严格审查。",
    `## 原始任务目标\n${args.threadGoal.trim()}`,
  ];

  if (args.blueprintContent && args.blueprintContent.trim().length > 0) {
    sections.push(`## 架构与调研蓝图\n${args.blueprintContent.trim().slice(0, 16_000)}`);
  }

  if (args.contract) {
    const cLines: string[] = [];
    if (args.contract.inScope && args.contract.inScope.length > 0) {
      cLines.push(`- 允许修改范围 (inScope): ${args.contract.inScope.join(", ")}`);
    }
    if (args.contract.doNotEdit && args.contract.doNotEdit.length > 0) {
      cLines.push(`- 严禁触碰路径 (doNotEdit): ${args.contract.doNotEdit.join(", ")}`);
    }
    if (args.contract.acceptance && args.contract.acceptance.length > 0) {
      cLines.push(`- 验收标准 (acceptance):\n${args.contract.acceptance.map((a) => `  - ${a}`).join("\n")}`);
    }
    if (args.contract.requireVisualReport) {
      cLines.push("- 可视化验收要求 (requireVisualReport): 必须附带 `html_report` 及有效截图证据；若缺失或关键截图 `missing`/`omitted`，必须作为门禁问题检出（至少 `high`）。");
    }
    if (cLines.length > 0) {
      sections.push(`## 任务契约\n${cLines.join("\n")}`);
    }
  }

  const visualSection = formatVisualReportSection({
    artifactManifest: args.artifactManifest,
    visualReportSummary: args.visualReportSummary,
    visualReportWorkerId: args.visualReportWorkerId,
    visualReportHeadSha: args.visualReportHeadSha,
    visualReportStale: args.visualReportStale,
    requireVisualReport: args.contract?.requireVisualReport,
  });
  if (visualSection) sections.push(visualSection);

  const rubricSection = formatRecipeRubricAddendumSection(args.rubricAddendum);
  if (rubricSection) {
    sections.push(rubricSection);
  }

  if (args.previousFindings && args.previousFindings.length > 0) {
    const header = `## 上轮待核销问题清单（第 ${args.round ?? 2} 轮复审）`;
    const items = args.previousFindings.map((f) => {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      return `- [${f.id}][${f.severity.toUpperCase()}] ${loc} — 原问题：${f.problem}；修复要求：${f.requiredFix}`;
    });
    sections.push([header, "请逐项核验以下上轮缺陷是否已彻底修复，并检查新改动是否引入回归：", ...items].join("\n"));
  }

  if (args.gateReceipt) {
    const cmdInfo =
      args.gateReceipt.commands.length > 0
        ? args.gateReceipt.commands
            .map((c) => `\`${c.command}\` -> exit ${c.exitCode} (${c.durationMs}ms)`)
            .join("; ")
        : "（未配置命令）";
    sections.push(
      `## 本地确定性门禁回执\n- 状态: ${args.gateReceipt.passed ? "通过" : "未通过"}（${args.gateReceipt.summary}）\n- 变更文件: ${args.gateReceipt.changedFiles.join(", ") || "（无）"}\n- 验证命令: ${cmdInfo}`,
    );
  } else if (args.changedFiles && args.changedFiles.length > 0) {
    sections.push(`## 申报变更文件\n${args.changedFiles.map((f) => `- ${f}`).join("\n")}`);
  }

  if (args.baseSha || (args.patchExcerpt && args.patchExcerpt.trim().length > 0)) {
    const diffLines: string[] = ["## 待审基准与差异快照"];
    if (args.baseSha) {
      diffLines.push(`- 基准提交 (baseSha): \`${args.baseSha}\`（请相对该基准核查 \`git diff ${args.baseSha}\` 与未跟踪文件）`);
    }
    if (args.patchExcerpt && args.patchExcerpt.trim().length > 0) {
      const MAX_EXCERPT = 12_000;
      const trimmed = args.patchExcerpt.trim();
      const clipped = trimmed.length > MAX_EXCERPT ? `${trimmed.slice(0, MAX_EXCERPT)}\n... [diff truncated, inspect full worktree]` : trimmed;
      diffLines.push(`\`\`\`diff\n${clipped}\n\`\`\``);
    }
    sections.push(diffLines.join("\n"));
  }

  sections.push(
    [
      "## 审查与输出格式要求（硬性契约）",
      "请核查当前工作区相对 base 的真实代码变更（如 `git status` / `git diff HEAD` 或已提交提交），重点排查逻辑回归、边界遗漏、并发/安全隐患及契约违背。",
      "审查完成后，必须调用 `report(status: \"done\", summary: \"一句话结论\", answer: \"<严格 JSON 字符串>\")`，其中 `answer` 必须是可被 `JSON.parse` 直接解析的 JSON 对象（不要加多余自然语言前后缀）：",
      "```json",
      "{",
      '  "verdict": "pass | needs_revision | reject",',
      '  "summary": "整体审查结论摘要",',
      '  "findings": [',
      "    {",
      '      "id": "F1",',
      '      "severity": "blocker | high | medium | low",',
      '      "file": "path/to/file.ts",',
      '      "line": 42,',
      '      "problem": "具体缺陷与触发条件",',
      '      "requiredFix": "明确的最小修复指令"',
      "    }",
      "  ]",
      "}",
      "```",
      "注意：只要存在任何 `blocker` 或 `high` 级别缺陷，`verdict` 严禁填 `pass`；只有在架构路线根本错误无法局部返修时才填 `reject`。",
    ].join("\n"),
  );

  return sections.join("\n\n");
}

export function formatIncrementalBlindReReviewPrompt(args: {
  round: number;
  previousFindings: NormalizedReviewVerdict["findings"];
  contract?: WorkerContract | null;
  gateReceipt?: GateReceipt | null;
  changedFiles?: string[] | null;
  baseSha?: string | null;
  builderBranch?: string | null;
  patchExcerpt?: string | null;
  visualReportSummary?: string | null;
  visualReportWorkerId?: string | null;
  visualReportHeadSha?: string | null;
  visualReportStale?: boolean;
  artifactManifest?: ArtifactManifest | null;
  rubricAddendum?: string | null;
}): string {
  const rubricSection = formatRecipeRubricAddendumSection(args.rubricAddendum);
  const sections: string[] = [
    `【增量盲审复查（第 ${args.round} 轮，复用只读验收会话）】`,
    "施工者已根据你上一轮的审查结论完成返修。严禁修改任何文件，请逐项核销上轮 findings 并确认未引入新回归。",
    ...(rubricSection ? [rubricSection] : []),
    [
      "## 上轮待核销问题清单",
      ...args.previousFindings.map((f) => {
        const loc = f.line ? `${f.file}:${f.line}` : f.file;
        return `- [${f.id}][${f.severity.toUpperCase()}] ${loc} — 原问题：${f.problem}；修复要求：${f.requiredFix}`;
      }),
    ].join("\n"),
  ];
  if (args.gateReceipt) {
    const cmdInfo =
      args.gateReceipt.commands.length > 0
        ? args.gateReceipt.commands.map((c) => `\`${c.command}\` -> exit ${c.exitCode} (${c.durationMs}ms)`).join("; ")
        : "（未配置命令）";
    sections.push(
      `## 本轮本地确定性门禁回执\n- 状态: ${args.gateReceipt.passed ? "通过" : "未通过"}（${args.gateReceipt.summary}）\n- 变更文件: ${args.gateReceipt.changedFiles.join(", ") || "（无）"}\n- 验证命令: ${cmdInfo}`,
    );
  } else if (args.changedFiles && args.changedFiles.length > 0) {
    sections.push(`## 本轮申报变更文件\n${args.changedFiles.map((f) => `- ${f}`).join("\n")}`);
  }
  const visualSection = formatVisualReportSection({
    artifactManifest: args.artifactManifest,
    visualReportSummary: args.visualReportSummary,
    visualReportWorkerId: args.visualReportWorkerId,
    visualReportHeadSha: args.visualReportHeadSha,
    visualReportStale: args.visualReportStale,
    requireVisualReport: args.contract?.requireVisualReport,
  });
  if (visualSection) sections.push(visualSection);

  const diffLines: string[] = ["## 本轮最新变更快照"];
  if (args.builderBranch) {
    diffLines.push(
      `- 施工者分支: \`${args.builderBranch}\`（你的旧只读工作树 HEAD 可能停留在上一轮提交，必须通过 \`git diff ${args.baseSha ?? "HEAD"} ${args.builderBranch}\` 或 \`git show ${args.builderBranch}\` 核查本轮最新提交）`,
    );
  } else if (args.baseSha) {
    diffLines.push(`- 基准提交 (baseSha): \`${args.baseSha}\``);
  }
  if (args.patchExcerpt && args.patchExcerpt.trim().length > 0) {
    const MAX_EXCERPT = 12_000;
    const trimmed = args.patchExcerpt.trim();
    const clipped = trimmed.length > MAX_EXCERPT ? `${trimmed.slice(0, MAX_EXCERPT)}\n... [diff truncated]` : trimmed;
    diffLines.push(`\`\`\`diff\n${clipped}\n\`\`\``);
  }
  if (diffLines.length > 1) sections.push(diffLines.join("\n"));
  sections.push(
    '请仅对尚未解决的问题或新引入的回归输出 findings；若上轮问题全部核销且无新缺陷，请输出 `verdict: "pass"` 与空 `findings: []`。完成后必须调用 `report(status: "done", summary: "...", answer: "<严格 JSON>")`。',
  );
  return sections.join("\n\n");
}

export function formatGateFailureRepairEnvelope(args: {
  round: number;
  maxRounds: number;
  fromLabel?: string;
  gateReceipt?: GateReceipt | null;
  verdict?: NormalizedReviewVerdict | null;
}): string {
  const lines: string[] = [
    `自动质量门禁未放行（第 ${args.round}/${args.maxRounds} 轮温备返修）：`,
  ];

  if (args.gateReceipt && !args.gateReceipt.passed) {
    lines.push(`本地硬门禁失败：${args.gateReceipt.summary}`);
    if (args.gateReceipt.doNotEditViolations.length > 0) {
      lines.push(`- 违禁修改文件（必须立即回滚）：${args.gateReceipt.doNotEditViolations.join(", ")}`);
    }
    if (args.gateReceipt.outOfScopeFiles.length > 0) {
      lines.push(`- 超出契约范围文件（必须回滚）：${args.gateReceipt.outOfScopeFiles.join(", ")}`);
    }
    for (const cmd of args.gateReceipt.commands) {
      if (!cmd.passed) {
        lines.push(`- 验证命令失败 (exit ${cmd.exitCode})：\`${cmd.command}\``);
        if (cmd.outputTail) {
          lines.push(`  输出尾部：\n${cmd.outputTail.slice(-1200)}`);
        }
      }
    }
  }

  if (args.verdict) {
    lines.push(
      `独立盲审结论（${args.verdict.verdict}${args.verdict.downgradedFromPass ? "，因存在高危项由 pass 自动降级" : ""}）：${args.verdict.summary}`,
    );
    for (const f of args.verdict.findings) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      lines.push(`- [${f.id}][${f.severity.toUpperCase()}] ${loc} — 问题：${f.problem}；修复要求：${f.requiredFix}`);
    }
  }

  lines.push(
    "请直接在当前工作区逐项修复上述问题，运行必要自测后重新调用 `report(status: \"done\", ...)` 汇报；若确需用户裁决请调用 `report(status: \"needs_decision\", ...)`。",
  );

  return wrapPeerAgentMessage({
    kind: "review",
    round: args.round,
    ...(args.fromLabel ? { fromLabel: args.fromLabel } : {}),
    body: lines.join("\n"),
  });
}

export function buildGateEscalationCard(args: {
  threadTitle: string;
  builderWorkerId: string;
  reasonSummary: string;
  round: number;
}) {
  return askUserCard({
    threadTitle: args.threadTitle,
    question: `质量门禁拦截（已完成 ${args.round} 轮自动返修）：${args.reasonSummary}\n请选择下一步处理方式：`,
    buttons: [
      {
        label: "再修一轮",
        action: `gate:${args.builderWorkerId}:repair_once`,
        primary: true,
      },
      {
        label: "忽略告警按现状接收",
        action: `gate:${args.builderWorkerId}:accept_as_is`,
      },
      {
        label: "中止并保留分支",
        action: `gate:${args.builderWorkerId}:abort`,
      },
    ],
  });
}

export { parseReviewVerdict };

export function createQualityGates(deps: { sql: SqlExecutor; now: () => number }) {
  const { sql, now } = deps;

  return {
    createReview(input: {
      reviewId?: string;
      threadId: string;
      builderWorkerId: string;
      builderSeq: number;
      verifierWorkerId: string;
      verifierBaseSeq?: number;
      round: number;
    }): GateReviewRow {
      const reviewId = input.reviewId ?? `grv_${ulid()}`;
      const ts = now();
      const verifierBaseSeq = input.verifierBaseSeq ?? 0;
      sql`
        INSERT INTO sh_gate_review (
          reviewId, threadId, builderWorkerId, builderSeq, verifierWorkerId, verifierBaseSeq,
          round, status, verdictJson, createdAt, completedAt
        )
        VALUES (
          ${reviewId}, ${input.threadId}, ${input.builderWorkerId}, ${input.builderSeq},
          ${input.verifierWorkerId}, ${verifierBaseSeq}, ${input.round}, 'running', NULL, ${ts}, NULL
        )
      `;
      return this.getReview(reviewId)!;
    },

    getReview(reviewId: string): GateReviewRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_gate_review WHERE reviewId = ${reviewId}
      `[0];
      return row ? viewGateReview(row) : null;
    },

    getByVerifier(verifierWorkerId: string): GateReviewRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_gate_review
        WHERE verifierWorkerId = ${verifierWorkerId}
        ORDER BY (status = 'running') DESC, createdAt DESC, reviewId DESC
        LIMIT 1
      `[0];
      return row ? viewGateReview(row) : null;
    },

    listRunning(): GateReviewRow[] {
      return sql<Record<string, unknown>>`
        SELECT * FROM sh_gate_review WHERE status = 'running' ORDER BY createdAt ASC, reviewId ASC
      `.map(viewGateReview);
    },

    cancelForThread(threadId: string): number {
      const ts = now();
      sql`
        UPDATE sh_gate_review
        SET status = 'cancelled', completedAt = ${ts}
        WHERE threadId = ${threadId} AND status = 'running'
      `;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;
    },

    getByBuilderSeq(builderWorkerId: string, builderSeq: number): GateReviewRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_gate_review
        WHERE builderWorkerId = ${builderWorkerId} AND builderSeq = ${builderSeq}
        LIMIT 1
      `[0];
      return row ? viewGateReview(row) : null;
    },

    latestForBuilder(builderWorkerId: string): GateReviewRow | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_gate_review
        WHERE builderWorkerId = ${builderWorkerId}
        ORDER BY createdAt DESC, reviewId DESC
        LIMIT 1
      `[0];
      return row ? viewGateReview(row) : null;
    },

    listVerifierWorkerIdsForBuilder(builderWorkerId: string): string[] {
      return sql<{ verifierWorkerId: string }>`
        SELECT DISTINCT verifierWorkerId
        FROM sh_gate_review
        WHERE builderWorkerId = ${builderWorkerId}
      `.map((r) => r.verifierWorkerId);
    },

    completeReview(
      reviewId: string,
      status: "completed" | "cancelled",
      verdict: NormalizedReviewVerdict | null,
    ): GateReviewRow | null {
      const ts = now();
      sql`
        UPDATE sh_gate_review
        SET status = ${status},
            verdictJson = ${verdict ? JSON.stringify(verdict) : null},
            completedAt = ${ts}
        WHERE reviewId = ${reviewId} AND status = 'running'
      `;
      if (sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes === 0) {
        return null;
      }
      return this.getReview(reviewId);
    },
  };
}
