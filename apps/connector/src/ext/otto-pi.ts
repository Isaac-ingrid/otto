// Otto's injected pi extension, docs/design/connector-pi.md §7.1 and ADR-0001.
//
// The connector writes this file into ~/.otto/ext/ with each version and loads it via
// `--extension`; it never references in-repo files, so project content cannot swap it out.
// It does exactly three things:
//
// 1. Register the `report` tool (§7.2 fields).
// 2. In `agent_before_settle`, when this run window completed without any `report` call and
//    has not been reminded yet, append a `otto.report-reminder` custom message with
//    `continue: true`, forcing one more model request. At most one reminder per window.
//    (Measured: 5/6 → 6/6 report call rate, no duplicate calls — research #11.)
// 3. Write the steward `commandId` into a `custom` session entry (ADR-0001), replacing the
//    old "last user message text matches" ambiguity heuristic (connector-pi.md §15.2).
//    The connector delivers prompts as `/otto <commandId>\n<text>`; this command records
//    the marker and re-sends the clean text as a normal user message. Steer/follow_up
//    deliveries cannot be extension commands, so they carry a `[otto:command <id>]`
//    preamble that the input handler below strips and persists as the same custom entry.

import { Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** `custom` entry customType for the command marker (ADR-0001). */
export const COMMAND_ENTRY_TYPE = "otto.command";
/** `custom_message` customType for the forced re-report reminder (§7.1). */
export const REMINDER_ENTRY_TYPE = "otto.report-reminder";
/** Extension command name; prompts are delivered as `/<name> <commandId>\n<text>`. */
export const COMMAND_NAME = "otto";

/** §6.3 steer/follow_up marker preamble: `[otto:command <commandId>]\n<text>`. */
export const MARKER_PREAMBLE = "[otto:command ";

function appendCommandEntry(pi: ExtensionAPI, commandId: string): void {
  pi.appendEntry(COMMAND_ENTRY_TYPE, { commandId, at: Date.now() });
}

const REMINDER_TEXT =
  "[Otto] You finished without calling the `report` tool. Call `report` now as your " +
  "final action: status (done | blocked | needs_decision), summary, changes " +
  "(or `answer` when nothing was modified), decisions, " +
  "leftovers, and — when blocked or needs_decision — the question for the user in `question`. " +
  "Do not answer this reminder in plain text.";

const reportParameters = Type.Object({
  status: Type.Union([Type.Literal("done"), Type.Literal("blocked"), Type.Literal("needs_decision")], {
    description: "done: task complete. blocked: cannot proceed. needs_decision: the user must choose.",
  }),
  summary: Type.String({ description: "One-line conclusion." }),
  changes: Type.Optional(Type.Array(Type.String(), { description: "What was done, including locations." })),
  decisions: Type.Optional(
    Type.Array(Type.String(), { description: "Key decisions and reasons (handoff-brief material)." }),
  ),
  leftovers: Type.Optional(Type.Array(Type.String(), { description: "Leftover issues." })),
  tests: Type.Optional(
    Type.Object({
      ran: Type.Boolean(),
      passed: Type.Optional(Type.Boolean()),
      note: Type.Optional(Type.String()),
    }),
  ),
  question: Type.Optional(Type.String({ description: "Required when status is blocked or needs_decision." })),
  next: Type.Optional(Type.String({ description: "Suggested next step." })),
  answer: Type.Optional(
    Type.String({
      description:
        "The full answer or finding, when this task was informational (a question, an explanation, an investigation) rather than a code change. Use this instead of `changes` when nothing was modified.",
    }),
  ),
  labels: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Optional bounded outcome tags (max 3; allowed: blocked-by-env | needs-human-verify | flaky-test | needs-migration | scope-creep).",
    }),
  ),
  htmlPath: Type.Optional(
    Type.String({
      description:
        "Optional worktree-relative path (e.g. 'report.html' or './report.html') to a self-contained HTML file (<= 128 KiB) for visual evidence or a trade-off decision page. Reference screenshots with normal `<img src='...'>` matching `screenshots[].path` (Otto auto-rewrites them; do NOT inline base64 images).",
    }),
  ),
  htmlKind: Type.Optional(
    Type.Union([Type.Literal("html_report"), Type.Literal("html_decision")], {
      description:
        "Optional HTML artifact kind (default 'html_report'; 'html_decision' requires status 'needs_decision' and 2..6 decisionOptions).",
    }),
  ),
  video: Type.Optional(Type.Object({path:Type.String(),durationMs:Type.Integer({minimum:1,maximum:15000})},
    {description:"Finalized local WebM/MP4 up to 8 MiB. Supply keyframes for fallback."})),
  keyframes: Type.Optional(Type.Array(Type.Object({path:Type.String(),caption:Type.Optional(Type.String()),
    timestampMs:Type.Integer({minimum:0,maximum:15000})}),{maxItems:6})),
  screenshots: Type.Optional(
    Type.Array(
      Type.Object({
        path: Type.String(),
        caption: Type.Optional(Type.String()),
      }),
      {
        description:
          "Optional worktree-relative raster screenshots (PNG/WebP/JPEG only — no SVG; <= 256 KiB each, max 6 per report, 4 MiB per Thread quota).",
      },
    ),
  ),
  decisionOptions: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.String(),
        label: Type.String(),
        summary: Type.Optional(Type.String()),
      }),
      {
        description:
          "Required when htmlKind is 'html_decision': 2..6 structured choices matching data-otto-option attributes in the HTML.",
      },
    ),
  ),
});

const PROPOSAL_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;

const proposeParameters = Type.Object({
  kind: Type.Union([Type.Literal("readonly_probe"), Type.Literal("advisor_consult")], {
    description:
      "'readonly_probe' inspects a registered repository read-only; 'advisor_consult' requests a cross-model read-only second opinion (max 2 per worker).",
  }),
  targetRepoRef: Type.Optional(
    Type.String({
      description: "Required for 'readonly_probe': registered repository name, repoId, or path to inspect read-only.",
    }),
  ),
  prompt: Type.Optional(
    Type.String({
      description: "Required for 'readonly_probe': self-contained read-only investigation instructions.",
    }),
  ),
  reason: Type.Optional(
    Type.String({
      description: "Required for 'readonly_probe': concise reason why an isolated read-only probe is needed.",
    }),
  ),
  question: Type.Optional(
    Type.String({
      description: "Required for 'advisor_consult': concrete root-cause or architectural question for the advisor.",
    }),
  ),
  triedAndRuledOut: Type.Optional(
    Type.String({
      description: "Optional for 'advisor_consult': hypotheses or approaches already tried and ruled out.",
    }),
  ),
  relevantFiles: Type.Optional(
    Type.Array(Type.String(), {
      description: "Optional for 'advisor_consult': up to 20 repo-relative file paths for the advisor to inspect.",
    }),
  ),
  proposalKey: Type.String({
    description: "Idempotency key matching ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$.",
  }),
});

interface WindowState {
  reportCalled: boolean;
  reminded: boolean;
}

export default function ottoExtension(pi: ExtensionAPI): void {
  // In-memory run-window state. A new user prompt opens a new window; the reminder's forced
  // continuation deliberately does not (it is part of the same window, so `reportCalled` and
  // `reminded` persist across it — that is what makes the reminder fire at most once).
  let window: WindowState = { reportCalled: false, reminded: false };

  pi.on("before_agent_start", (event) => {
    if (event.messageType === "user") window = { reportCalled: false, reminded: false };
    return undefined;
  });

  pi.registerTool({
    name: "report",
    label: "Report",
    description:
      "Report the outcome of this task to the user via Otto. This must be your LAST " +
      "action when the task is finished, blocked, or needs a user decision. Put questions " +
      "for the user in `question` (with status needs_decision); do not ask in plain text.",
    parameters: reportParameters,
    async execute(_toolCallId, params) {
      if ((params.status === "blocked" || params.status === "needs_decision") && (typeof params.question !== "string" || !params.question.trim())) {
        throw new Error("`question` is required when status is blocked or needs_decision");
      }
      if (params.htmlKind !== undefined && params.htmlKind !== "html_report" && params.htmlKind !== "html_decision") {
        throw new Error("`htmlKind` must be 'html_report' or 'html_decision'");
      }
      if (params.htmlKind === "html_decision") {
        if (params.status !== "needs_decision") {
          throw new Error("`htmlKind: 'html_decision'` requires `status: 'needs_decision'`");
        }
        if (typeof params.htmlPath !== "string" || !params.htmlPath.trim()) {
          throw new Error("`htmlPath` is required when `htmlKind` is 'html_decision'");
        }
        if (!Array.isArray(params.decisionOptions) || params.decisionOptions.length < 2 || params.decisionOptions.length > 6) {
          throw new Error("`decisionOptions` (2..6 items) is required when `htmlKind` is 'html_decision'");
        }
        const seenIds = new Set<string>();
        for (const opt of params.decisionOptions) {
          const id = typeof opt?.id === "string" ? opt.id.trim() : "";
          const label = typeof opt?.label === "string" ? opt.label.trim() : "";
          if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(id)) {
            throw new Error("Each `decisionOptions[].id` must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$");
          }
          if (!label || label.length > 120) {
            throw new Error("Each `decisionOptions[].label` must be 1..120 non-whitespace characters");
          }
          if (seenIds.has(id)) {
            throw new Error(`Duplicate decision option id '${id}'`);
          }
          if (typeof opt.summary === "string" && opt.summary.trim().length > 400) {
            throw new Error(`decisionOptions['${id}'].summary must be at most 400 characters`);
          }
          seenIds.add(id);
        }
      }
      // Review MF-3/MF-4: Perform pure lexical path/NUL validation only — NEVER touch local disk or
      // hard-reject on pre-rewrite HTML size or >6 screenshots here. Authoritative `realpathSync`
      // symlink containment, post-rewrite 128 KiB check, and soft screenshot omission run in
      // Connector's `artifact-ingest.ts` per ADR-0017 Decision 1.
      const checkSafeRelativeSyntax = (rawPath: string, label: string): void => {
        if (rawPath.includes("\0")) {
          throw new Error(`${label} must not contain NUL bytes`);
        }
        const clean = rawPath.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "");
        if (!clean || clean.startsWith("/") || /^[a-zA-Z]:/.test(clean) || clean.split("/").some((p) => !p || p === "." || p === "..")) {
          throw new Error(`${label} '${rawPath}' must be a safe worktree-relative path`);
        }
      };
      if (typeof params.htmlPath === "string" && params.htmlPath.trim()) {
        checkSafeRelativeSyntax(params.htmlPath, "htmlPath");
      }
      if (Array.isArray(params.screenshots)) {
        for (const shot of params.screenshots) {
          if (typeof shot?.path === "string" && shot.path.trim()) {
            checkSafeRelativeSyntax(shot.path, "screenshots[].path");
          }
        }
      }
      window.reportCalled = true;
      return {
        content: [{ type: "text", text: `Report received (status: ${params.status}). You can end your turn now.` }],
        details: { status: params.status },
      };
    },
  });

  pi.registerTool({
    name: "propose",
    label: "Propose Read-Only Probe or Advisor Consult",
    description:
      "Submit a bounded `readonly_probe` (inspect a registered repository read-only) or `advisor_consult` (request a cross-model read-only second opinion, max 2 per worker) to Otto Steward. Asynchronous and non-blocking: never fabricate results.",
    parameters: proposeParameters,
    async execute(_toolCallId, params) {
      const proposalKey = typeof params.proposalKey === "string" ? params.proposalKey.trim() : "";
      if (!PROPOSAL_KEY_PATTERN.test(proposalKey)) {
        throw new Error("`proposalKey` must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$");
      }
      if (params.kind === "readonly_probe") {
        const targetRepoRef = typeof params.targetRepoRef === "string" ? params.targetRepoRef.trim() : "";
        const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
        const reason = typeof params.reason === "string" ? params.reason.trim() : "";
        if (!targetRepoRef || targetRepoRef.length > 256) {
          throw new Error("`targetRepoRef` must be 1..256 characters");
        }
        if (!prompt || prompt.length > 4000) {
          throw new Error("`prompt` must be 1..4000 characters");
        }
        if (!reason || reason.length > 500) {
          throw new Error("`reason` must be 1..500 characters");
        }
      } else if (params.kind === "advisor_consult") {
        const question = typeof params.question === "string" ? params.question.trim() : "";
        if (!question || question.length > 3000) {
          throw new Error("`question` must be 1..3000 characters for advisor_consult");
        }
        if (typeof params.triedAndRuledOut === "string" && params.triedAndRuledOut.trim().length > 2000) {
          throw new Error("`triedAndRuledOut` must be <= 2000 characters");
        }
        if (Array.isArray(params.relevantFiles) && params.relevantFiles.length > 20) {
          throw new Error("`relevantFiles` must have at most 20 items");
        }
      } else {
        throw new Error("`kind` must be 'readonly_probe' or 'advisor_consult'");
      }
      return {
        content: [
          {
            type: "text",
            text:
              `queued_for_steward_decision (kind: ${params.kind}, proposalKey: ${proposalKey}). ` +
              "Steward runs this asynchronously; if `advisor_consult` is approved, the second opinion will arrive as a follow-up message after your current step/turn.",
          },
        ],
        details: { status: "queued_for_steward_decision", kind: params.kind, proposalKey },
      };
    },
  });

  pi.registerCommand(COMMAND_NAME, {
    description: "Internal: deliver a Otto-dispatched prompt with its command marker.",
    handler: async (args: string) => {
      const newline = args.indexOf("\n");
      const commandId = newline === -1 ? null : args.slice(0, newline).trim();
      const text = newline === -1 ? args : args.slice(newline + 1);
      if (commandId) appendCommandEntry(pi, commandId);
      pi.sendUserMessage(text, { expandPromptTemplates: false });
    },
  });

  // §6.3: steer/follow_up deliveries arrive with a marker preamble (extension commands are
  // not allowed there). The input handler runs before the message is queued or persisted, so
  // it strips the preamble and appends the commandId custom entry in the same synchronous
  // step — when the connector later crashes mid-`sending`, the presence of this entry in the
  // session tail means the queued message was delivered, and its absence is evidence too.
  pi.on("input", (event) => {
    const text = typeof event.text === "string" ? event.text : null;
    if (!text || !text.startsWith(MARKER_PREAMBLE)) return undefined;
    const newline = text.indexOf("\n");
    const commandId = newline === -1 ? null : text.slice(MARKER_PREAMBLE.length, newline).replace(/\]$/, "").trim();
    if (!commandId || /[\r\n]/.test(commandId)) return undefined;
    appendCommandEntry(pi, commandId);
    return { action: "transform" as const, text: newline === -1 ? "" : text.slice(newline + 1) };
  });

  pi.on("agent_before_settle", (event) => {
    // Fire at most once per window, and only for a run that completed without an error and
    // without a report call (§7.1: outcome == completed; `outcome` is provided by pi).
    if (event.outcome !== "completed" || window.reportCalled || window.reminded) return undefined;
    if (!event.context.canContinue) return undefined;
    window.reminded = true;
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType: REMINDER_ENTRY_TYPE, content: REMINDER_TEXT, display: false },
      ],
      continue: true,
    };
  });
}
