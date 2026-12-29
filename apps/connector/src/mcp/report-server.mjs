#!/usr/bin/env node
// Otto's MCP server for Claude Code, Codex CLI, and ACP v1 workers (issue #17, ADR-0008):
// a minimal stdio MCP server exposing two tools — `report` (§7.2) and `propose` (`readonly_probe`).
// LF-delimited JSON-RPC 2.0; initialize → tools/list → tools/call.
//
// Out-of-band file separation (ADR-0008 Decision 8):
// - argv[2] (`AUDIT_FILE`): single-overwrite JSON for the closing `report` tool.
// - argv[3] (`PROPOSALS_FILE`): append-only JSONL (`proposals-<workerId>.jsonl`) for validated
//   `propose` calls so ACP servers that omit MCP `rawInput` in `session/update` preserve all
//   proposals without clobbering `report` (and vice versa).
//
// Like every agent child it gets no OTTO_* env and no connector credentials, and it
// touches nothing on disk except argv[2] and argv[3].
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const AUDIT_FILE = process.argv[2] ?? null;
const PROPOSALS_FILE = process.argv[3] ?? null;
const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "otto-report", version: "1.1.0" };

const PROPOSAL_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const ALLOWED_PROPOSAL_KEYS = new Set([
  "kind",
  "targetRepoRef",
  "prompt",
  "reason",
  "question",
  "triedAndRuledOut",
  "relevantFiles",
  "proposalKey",
]);

/** §7.2 (v1) — the same fields the pi extension's `report` tool takes. */
const REPORT_TOOL = {
  name: "report",
  description:
    "Report the outcome of this task to the user via Otto. This must be your LAST " +
    "action when the task is finished, blocked, or needs a user decision. Put questions " +
    "for the user in `question` (with status needs_decision); do not ask in plain text.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    properties: {
      status: {
        type: "string",
        enum: ["done", "blocked", "needs_decision"],
        description: "done: task complete. blocked: cannot proceed. needs_decision: the user must choose.",
      },
      summary: { type: "string", description: "One-line conclusion." },
      changes: { type: "array", items: { type: "string" }, description: "What was done, including locations." },
      decisions: { type: "array", items: { type: "string" }, description: "Key decisions and reasons (handoff-brief material)." },
      leftovers: { type: "array", items: { type: "string" }, description: "Leftover issues." },
      tests: {
        type: "object",
        properties: { ran: { type: "boolean" }, passed: { type: "boolean" }, note: { type: "string" } },
        required: ["ran"],
      },
      question: { type: "string", description: "Required when status is blocked or needs_decision." },
      next: { type: "string", description: "Suggested next step." },
      answer: {
        type: "string",
        description:
          "The full answer or finding, when this task was informational (a question, an explanation, an investigation) rather than a code change. Use this instead of `changes` when nothing was modified.",
      },
      labels: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional bounded outcome tags (max 3; allowed: blocked-by-env | needs-human-verify | flaky-test | needs-migration | scope-creep).",
      },
      htmlPath: {
        type: "string",
        description:
          "Optional worktree-relative path (e.g. 'report.html' or './report.html') to a self-contained HTML file (<= 128 KiB) for visual evidence or a trade-off decision page. Reference screenshots with normal `<img src='...'>` matching `screenshots[].path` (Otto auto-rewrites them; do NOT inline base64 images).",
      },
      htmlKind: {
        type: "string",
        enum: ["html_report", "html_decision"],
        description:
          "Optional HTML artifact kind (default 'html_report'; 'html_decision' requires status 'needs_decision' and 2..6 decisionOptions).",
      },
      video: {type:"object",required:["path","durationMs"],properties:{path:{type:"string"},durationMs:{type:"integer",minimum:1,maximum:15000}}},
      keyframes:{type:"array",maxItems:6,items:{type:"object",required:["path","timestampMs"],properties:{
        path:{type:"string"},caption:{type:"string"},timestampMs:{type:"integer",minimum:0,maximum:15000}}}},
      screenshots: {
        type: "array",
        maxItems: 6,
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            caption: { type: "string" },
          },
          required: ["path"],
        },
        description:
          "Optional worktree-relative raster screenshots (PNG/WebP/JPEG only — no SVG; <= 256 KiB each, max 6 per report, 4 MiB per Thread quota).",
      },
      decisionOptions: {
        type: "array",
        maxItems: 6,
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            label: { type: "string" },
            summary: { type: "string" },
          },
          required: ["id", "label"],
        },
        description:
          "Required when htmlKind is 'html_decision': 2..6 structured choices matching data-otto-option attributes in the HTML.",
      },
    },
    required: ["status", "summary"],
  },
};

/** ADR-0008 Stage 3 + Stage 2 (`readonly_probe` | `advisor_consult`): non-blocking read-only proposals. */
const PROPOSE_TOOL = {
  name: "propose",
  description:
    "Submit a bounded `readonly_probe` (inspect a registered repository read-only) or `advisor_consult` (request a cross-model read-only second opinion, max 2 per worker) to Otto Steward. Asynchronous and non-blocking: never fabricate results.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      kind: {
        type: "string",
        enum: ["readonly_probe", "advisor_consult"],
        description: "'readonly_probe' or 'advisor_consult'.",
      },
      targetRepoRef: {
        type: "string",
        description: "Required for 'readonly_probe': registered repository name, repoId, or path to inspect read-only.",
      },
      prompt: {
        type: "string",
        description: "Required for 'readonly_probe': self-contained read-only investigation instructions.",
      },
      reason: {
        type: "string",
        description: "Required for 'readonly_probe': concise reason why an isolated read-only probe is needed.",
      },
      question: {
        type: "string",
        description: "Required for 'advisor_consult': concrete root-cause or architectural question for the advisor.",
      },
      triedAndRuledOut: {
        type: "string",
        description: "Optional for 'advisor_consult': hypotheses or approaches already tried and ruled out.",
      },
      relevantFiles: {
        type: "array",
        items: { type: "string" },
        description: "Optional for 'advisor_consult': up to 20 repo-relative file paths for the advisor to inspect.",
      },
      proposalKey: {
        type: "string",
        description: "Idempotency key matching ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$.",
      },
    },
    required: ["kind", "proposalKey"],
  },
};

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

/** Mirrors the pi extension's execute() checks so all agents police the same contract. */
function validateReport(args) {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return "`arguments` must be an object.";
  if (args.status !== "done" && args.status !== "blocked" && args.status !== "needs_decision") {
    return "`status` must be one of done | blocked | needs_decision.";
  }
  if (typeof args.summary !== "string" || args.summary.trim().length === 0) {
    return "`summary` (a one-line conclusion) is required.";
  }
  if ((args.status === "blocked" || args.status === "needs_decision") && (typeof args.question !== "string" || args.question.trim().length === 0)) {
    return "`question` is required when status is blocked or needs_decision.";
  }
  if (args.htmlKind !== undefined && args.htmlKind !== "html_report" && args.htmlKind !== "html_decision") {
    return "`htmlKind` must be 'html_report' or 'html_decision'.";
  }
  if (args.htmlKind === "html_decision") {
    if (args.status !== "needs_decision") {
      return "`htmlKind: \"html_decision\"` is only valid when `status` is \"needs_decision\".";
    }
    if (typeof args.htmlPath !== "string" || args.htmlPath.trim().length === 0) {
      return "`htmlPath` is required when `htmlKind` is \"html_decision\".";
    }
    if (!Array.isArray(args.decisionOptions) || args.decisionOptions.length < 2 || args.decisionOptions.length > 6) {
      return "`decisionOptions` (2..6 items with `id` and `label`) is required when `htmlKind` is \"html_decision\".";
    }
    const seenIds = new Set();
    for (const opt of args.decisionOptions) {
      const id = typeof opt?.id === "string" ? opt.id.trim() : "";
      const label = typeof opt?.label === "string" ? opt.label.trim() : "";
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(id)) {
        return "Each `decisionOptions[].id` must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$.";
      }
      if (!label || label.length > 120) {
        return "Each `decisionOptions[].label` must be 1..120 non-whitespace characters.";
      }
      if (seenIds.has(id)) {
        return `Duplicate decision option id '${id}'.`;
      }
      if (typeof opt.summary === "string" && opt.summary.trim().length > 400) {
        return `decisionOptions['${id}'].summary must be at most 400 characters.`;
      }
      seenIds.add(id);
    }
  }
  // Review MF-3/MF-4: Pure lexical path/NUL syntax guard only — never read local disk via implicit
  // process.cwd() or hard-fail report on soft screenshot limits / pre-rewrite HTML size.
  const checkSafeRelativeSyntax = (rawPath, label) => {
    if (rawPath.includes("\0")) {
      return `${label} must not contain NUL bytes.`;
    }
    const clean = rawPath.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "");
    if (!clean || clean.startsWith("/") || /^[a-zA-Z]:/.test(clean) || clean.split("/").some((p) => !p || p === "." || p === "..")) {
      return `${label} '${rawPath}' must be a safe worktree-relative path.`;
    }
    return null;
  };
  if (typeof args.htmlPath === "string" && args.htmlPath.trim()) {
    const err = checkSafeRelativeSyntax(args.htmlPath, "htmlPath");
    if (err) return err;
  }
  if (Array.isArray(args.screenshots)) {
    for (const shot of args.screenshots) {
      if (typeof shot?.path === "string" && shot.path.trim()) {
        const err = checkSafeRelativeSyntax(shot.path, "screenshots[].path");
        if (err) return err;
      }
    }
  }
  return null;
}

function validateProposal(args) {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { error: "`arguments` must be an object." };
  }
  for (const key of Object.keys(args)) {
    if (!ALLOWED_PROPOSAL_KEYS.has(key)) {
      return { error: `unexpected field '${key}'.` };
    }
  }
  const proposalKey = typeof args.proposalKey === "string" ? args.proposalKey.trim() : "";
  if (!PROPOSAL_KEY_RE.test(proposalKey)) {
    return { error: "`proposalKey` must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$." };
  }
  if (args.kind === "readonly_probe") {
    const targetRepoRef = typeof args.targetRepoRef === "string" ? args.targetRepoRef.trim() : "";
    if (targetRepoRef.length === 0 || targetRepoRef.length > 256) {
      return { error: "`targetRepoRef` must be 1..256 non-whitespace characters." };
    }
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (prompt.length === 0 || prompt.length > 4000) {
      return { error: "`prompt` must be 1..4000 non-whitespace characters." };
    }
    const reason = typeof args.reason === "string" ? args.reason.trim() : "";
    if (reason.length === 0 || reason.length > 500) {
      return { error: "`reason` must be 1..500 non-whitespace characters." };
    }
    return {
      value: {
        kind: "readonly_probe",
        targetRepoRef,
        prompt,
        reason,
        proposalKey,
      },
    };
  }
  if (args.kind === "advisor_consult") {
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (question.length === 0 || question.length > 3000) {
      return { error: "`question` must be 1..3000 non-whitespace characters." };
    }
    const triedAndRuledOut = typeof args.triedAndRuledOut === "string" ? args.triedAndRuledOut.trim() : undefined;
    if (triedAndRuledOut !== undefined && triedAndRuledOut.length > 2000) {
      return { error: "`triedAndRuledOut` must be <= 2000 characters." };
    }
    let relevantFiles;
    if (args.relevantFiles !== undefined) {
      if (!Array.isArray(args.relevantFiles) || args.relevantFiles.length > 20) {
        return { error: "`relevantFiles` must be an array of <= 20 strings." };
      }
      relevantFiles = args.relevantFiles.map((f) => String(f).trim()).filter((f) => f.length > 0 && f.length <= 512);
    }
    return {
      value: {
        kind: "advisor_consult",
        question,
        ...(triedAndRuledOut ? { triedAndRuledOut } : {}),
        ...(relevantFiles && relevantFiles.length > 0 ? { relevantFiles } : {}),
        proposalKey,
      },
    };
  }
  return { error: "`kind` must be 'readonly_probe' or 'advisor_consult'." };
}

async function handle(request) {
  // Notifications (no id) — notifications/initialized and friends — get no response.
  if (request.id === undefined || request.id === null) return;
  switch (request.method) {
    case "initialize":
      reply(request.id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
      return;
    case "ping":
      reply(request.id, {});
      return;
    case "tools/list":
      reply(request.id, { tools: [REPORT_TOOL, PROPOSE_TOOL] });
      return;
    case "tools/call": {
      const params = request.params ?? {};
      if (params.name === "report") {
        const invalid = validateReport(params.arguments);
        if (invalid) {
          // A tool-level error (isError), not a protocol error: the model sees it and retries.
          reply(request.id, { content: [{ type: "text", text: `Invalid report: ${invalid} Call report again with the fix.` }], isError: true });
          return;
        }
        if (AUDIT_FILE) {
          try {
            mkdirSync(dirname(AUDIT_FILE), { recursive: true });
            writeFileSync(AUDIT_FILE, JSON.stringify(params.arguments) + "\n");
          } catch {
            // Audit trail only — never fail the tool call over it.
          }
        }
        reply(request.id, {
          content: [{ type: "text", text: `Report received (status: ${params.arguments.status}). You can end your turn now.` }],
          isError: false,
        });
        return;
      }
      if (params.name === "propose") {
        const checked = validateProposal(params.arguments);
        if (checked.error) {
          reply(request.id, {
            content: [{ type: "text", text: `Invalid proposal: ${checked.error}` }],
            isError: true,
          });
          return;
        }
        if (PROPOSALS_FILE) {
          try {
            mkdirSync(dirname(PROPOSALS_FILE), { recursive: true });
            appendFileSync(PROPOSALS_FILE, JSON.stringify(checked.value) + "\n");
          } catch {
            // Best-effort out-of-band JSONL recovery log.
          }
        }
        reply(request.id, {
          content: [
            {
              type: "text",
              text:
                `queued_for_steward_decision (proposalKey: ${checked.value.proposalKey}). ` +
                "Steward has NOT adjudicated or run this probe yet; do NOT wait for or fabricate probe results. Continue your task and call `report` when done.",
            },
          ],
          isError: false,
        });
        return;
      }
      replyError(request.id, -32602, `unknown tool: ${String(params.name)}`);
      return;
    }
    default:
      replyError(request.id, -32601, `method not found: ${String(request.method)}`);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    let line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line);
      void Promise.resolve(handle(parsed)).catch((err) => {
        if (parsed && typeof parsed === "object" && parsed.id !== undefined) {
          replyError(parsed.id, -32603, err instanceof Error ? err.message : "internal error");
        }
      });
    } catch {
      // An unparseable line is dropped, never fatal (§9.4 tolerance).
    }
  }
});
// The parent closing stdin ends the server.
process.stdin.on("end", () => process.exit(0));
