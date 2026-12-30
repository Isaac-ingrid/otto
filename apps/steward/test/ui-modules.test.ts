/// <reference types="vite/client" />
import { alertModal, confirmModal } from "../ui/ui-helpers.js";
import { WATCH_KEYS } from "../ui/intent-watches.js";
import { createResumeTracker, reportedDone, resumeFacts } from "../ui/model.js";
import { ACTIVITY_KEYS } from "../ui/activity-view.js";
import { workerOutcome, threadAutoHandoffSection, executionSections } from "../ui/thread-inspector-view.js";
import { createActivityTimeline } from "../ui/activity-timeline-view.js";
import { activityPreview } from "../ui/format.js";
import { h, svg, renderMobileCount } from "../ui/dom.js";
// The workspace's browser code, tested where it can be: the pure modules (format.js, model.js,
// i18n.js) run here directly, and the files that need a DOM are checked as shipped — through
// the same assets binding the Worker serves them from — for the properties that matter most:
// no inline script or style (the page's policy forbids both), and no missing interface copy.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { STRINGS, getLocale, setLocale, t, tOr } from "../ui/i18n.js";
import { dayKey, formatClock, formatDay, formatRelative, formatUsd, parseInline, parseMarkup, plainText, safeUrl, trimOpenMarkup } from "../ui/format.js";
import { ACTION_KEYS, ARTIFACT_KIND_KEYS, DIFF_ERROR_KEYS, FATAL_COPY, GATE_STATUS_KEYS, KNOWN_TITLES, WORKTREE_STATUS_KEYS, availableChatModels, canAnswerCard, canInspectWorkerDiff, deletionEffects, diffErrorKey, groupByDay, groupThreads, hasModelDraftChanges, initialSetupStep, isImeComposing, isPointOutsideRect, mergeMessages, messagesFor, modelAfterProviderChange, modelRejectionKey, nextRovingItem, orderThreadWorkers, parseDiffLines, previewOf, serializeModelDraft, splitPatchByFile, summarize, thinkingAdjusted, thinkingAfterModelChange, threadMatches, withPending, workOn } from "../ui/model.js";
import { createCheckpointModal, formatCheckpointPlainText } from "../ui/checkpoint.js";
import { CONTROL_PLANE_I18N_KEYS, CONTROL_PLANE_TABS, controlPlaneCounts, createControlPlane, skillErrorKey, skillTargetI18nKey } from "../ui/control-plane.js";
import { PR_DIAGNOSIS_I18N_KEYS, formatPrDiagnosisPlainText, prActionButtonKey, prDiagnosisCategoryKey, prDiagnosisSkipKey, prDiagnosisSourceKey, prReviewDecisionKey } from "../ui/pr-diagnosis.js";
import { PROFILES_I18N_KEYS, isReadonlyLockedRole, normalizeProfileDraft } from "../ui/profiles.js";
import { ROLES_PANE_I18N_KEYS } from "../ui/roles-pane.js";
import { MANAGED_SKILLS_I18N_KEYS, estimateRoleSkillIndexChars } from "../ui/managed-skills-pane.js";
import {
  DRAFT_PLAN_GRACE_MS,
  FANOUT_VIEW_I18N_KEYS,
  cancelFanoutErrorMessage,
  councilStatus,
  fanoutStoppedToastText,
  groupFindingsBySeverity,
  launchPlanErrorMessage,
  reconcileDraftRequestedCommittees,
  stopWriteGroupConfirmText,
} from "../ui/fanout-view.js";
import {
  ACCOUNT_SLOTS_I18N_KEYS,
  computeCoolingMinutes,
  formatWorkerAgentSlotLabel,
  isAllowedDeviceAuthUrl,
  slotStatusTone,
  slotSummaryStatusKey,
} from "../ui/account-slots-view.js";
import { API_TOKENS_I18N_KEYS, scopeI18nKey } from "../ui/api-tokens-view.js";
import { ARTIFACT_SHARE_I18N_KEYS, isShareableArtifactKind } from "../ui/artifact-share-view.js";
import { ROLE_SKILLS_INDEX_SECTION, renderRoleSkillsIndexSection } from "../src/llm/role-skill-tools.ts";
import { routeDraftFromRow, validateRoleDraft, validateRouteDraft } from "../ui/roles-pane-forms.js";
import { OPS_I18N_KEYS } from "../ui/ops.js";
import { RECIPES_PANE_I18N_KEYS } from "../ui/recipes-pane.js";
import { SquadRecipeUpsertSchema } from "@isaac2ingrid/protocol";
import { ROLE_VIEW_I18N_KEYS, formatSuggestionChange, parseAtMentionRole, roleDotColor } from "../ui/roles-view.js";
import { PROJECTS_PANE_I18N_KEYS } from "../ui/projects-pane.js";
import { validateProjectDraft, validateProjectSpecDraft } from "../ui/projects-pane-forms.js";
import { DEP_OBSERVER_I18N_KEYS } from "../ui/dep-observer-view.js";
import { DEP_READY_I18N_KEYS } from "../ui/dep-ready-view.js";
import { PROJECT_ACTION_PANEL_I18N_KEYS } from "../ui/project-action-panel.js";
import { PROJECT_VIEW_I18N_KEYS, renderThreadDependenciesSection, buildWorkspaceHref, parseProjectQuerySlug, resolveActiveProjectLens } from "../ui/projects-view.js";
import { SEARCH_PALETTE_I18N_KEYS, SEARCH_PALETTE_SCOPES, buildLocalSuggestions, highlightSegments, normalizeHighlightRanges } from "../ui/search-palette.js";
import { SUBTOPICS_I18N_KEYS, availableReposForPicker, canSubmitComposerText, createScopePager, extractSideAskQuestion, isSideAskInput, pageKeyFor } from "../ui/subtopics.js";
import { TELEMETRY_CATEGORIES, TELEMETRY_I18N_KEYS, classifyWorkerContext, computeStackedChartGeometry, formatCompactTokens } from "../ui/telemetry.js";
import { WORKTREE_AUDIT_I18N_KEYS, WORKTREE_CATEGORIES, buildWorktreeCleanupRequest, formatDiskBytes, selectSafeWorktreeKeys, summarizeSelectedWorktrees, worktreeCategoryI18nKey, worktreeErrorKey } from "../ui/worktree-audit.js";
import { applyThreadState, lastTimelineId, mergeTimeline, timelineEntry } from "../ui/thread-frames.js";
import { loginPage } from "../src/login-page.ts";
import { cardView } from "../src/workspace.ts";
import type { ReportRow, WorkerRow } from "../src/ledger.ts";
import { askUserCard, noteDecisionCard, offlineAskCard, reportCardFor, routineOfferCard, workerQuestionCard } from "../src/report-template.ts";

async function fetchAsset(name: string): Promise<Response> {
  const response = await env.ASSETS.fetch(new Request(`https://assets.invalid/${name}`));
  if (!response.ok) throw new Error(`asset ${name}: ${response.status}`);
  return response;
}

const asset = async (name: string): Promise<string> => (await fetchAsset(name)).text();

// Discover all shipped modules for the import and workspace copy checks.
const SCRIPTS = Object.keys(import.meta.glob("../ui/*.js")).map(path => path.split("/").pop()!).sort();

/** The text between the parentheses of every call to `fn(…)` (not `x.fn(…)`, not `prefixfn(…)`). */
function callArguments(source: string, fn: string): string[] {
  const calls: string[] = [];
  for (const match of source.matchAll(new RegExp(`(?<![\\w.$])${fn}\\(`, "g"))) {
    const start = match.index! + match[0].length;
    let depth = 1;
    let end = start;
    while (end < source.length && depth > 0) {
      if (source[end] === "(") depth += 1;
      else if (source[end] === ")") depth -= 1;
      end += 1;
    }
    calls.push(source.slice(start, end - 1));
  }
  return calls;
}

describe("HTML and SVG attribute safety", () => {
  for (const build of [h, svg]) {
    it(build.name + " rejects executable values and keeps typed listeners and ordinary links", () => {
      const original = (globalThis as { document?: unknown }).document;
      const attrs = new Map();
      const listeners = new Map();
      const create = () => ({ setAttribute: attrs.set.bind(attrs), addEventListener: listeners.set.bind(listeners) });
      (globalThis as { document: unknown }).document = { createElement: create, createElementNS: create };
      try {
        for (const props of [
          { onclick: "code()" }, { ONLOAD: "code()" }, { srcDoc: "<script>" },
          { HREF: " \njaVa\tScript:alert(1)" }, { src: "DATA:text/html;base64,AA" },
          { "xlink:href": "data:image/svg+xml,<svg>" }, { formaction: "javascript:alert(1)" },
        ]) expect(() => build("a", props)).toThrow(TypeError);
        expect(attrs.size + listeners.size).toBe(0);
        const fn = () => {};
        build("a", { onclick: fn, href: "/app", title: "javascript: is text" });
        expect(listeners.get("click")).toBe(fn);
        expect(attrs.get("href")).toBe("/app");
        expect(attrs.get("title")).toBe("javascript: is text");
      } finally {
        (globalThis as { document?: unknown }).document = original;
      }
    });
  }
});

describe("shipped files", () => {
  it("keep the page free of inline script, inline style and external resources", async () => {
    const html = await asset("workspace.html");
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/<style[\s>]/);
    expect(html).not.toMatch(/\sstyle\s*=/);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/(?:src|href)="https?:/i);
    const css = await asset("workspace.css");
    expect(css).not.toMatch(/@import/);
    expect(css).not.toMatch(/url\(\s*['"]?https?:/i);
  });

  it("refer only to files that ship", async () => {
    const html = await asset("workspace.html");
    const referenced = [...html.matchAll(/\/app\/assets\/([\w.-]+)/g)].map((match) => match[1]!);
    expect(referenced.length).toBeGreaterThanOrEqual(2); // workspace.css + workspace.js
    for (const name of new Set(referenced)) await fetchAsset(name);
    const script = await asset("workspace.js");
    for (const name of new Set([...script.matchAll(/\/app\/assets\/([\w.-]+)/g)].map((match) => match[1]!))) await fetchAsset(name);
  });

  // workspace.js and session.js touch the DOM and cannot be loaded here, so a name imported from a
  // sibling that does not export it would only fail when a browser first opens the page.
  it("import only names their sibling modules really export", async () => {
    const exported = async (name: string): Promise<Set<string>> => {
      const source = await asset(name);
      const names = new Set<string>();
      for (const match of source.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(match[1]!);
      for (const match of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
        for (const part of match[1]!.split(",")) {
          const alias = part.trim().split(/\s+as\s+/).pop();
          if (alias) names.add(alias);
        }
      }
      return names;
    };
    let checked = 0;
    for (const script of SCRIPTS) {
      for (const match of (await asset(script)).matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/([\w.-]+)'/g)) {
        const available = await exported(match[2]!);
        for (const part of match[1]!.split(",")) {
          const imported = part.trim().split(/\s+as\s+/)[0]!;
          if (!imported) continue;
          checked += 1;
          expect(available.has(imported), `${script} imports ${imported} from ${match[2]}`).toBe(true);
        }
      }
    }
    expect(checked).toBeGreaterThan(40);
  });
});

describe("the settings draft's provider switch (issue #74)", () => {
  const catalog = [
    { id: "deepseek", name: "DeepSeek", models: [{ id: "deepseek-flash", name: "DeepSeek Flash" }, { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }] },
    { id: "empty", name: "Empty", models: [] },
  ];

  it("keeps a modelId the new provider also has, else preselects its first model", () => {
    expect(modelAfterProviderChange(catalog, "deepseek", "deepseek-flash")).toBe("deepseek-flash");
    expect(modelAfterProviderChange(catalog, "deepseek", "gpt-4o")).toBe("deepseek-flash");
  });

  it("leaves the field alone for a catalog-unknown provider or a provider with no models", () => {
    expect(modelAfterProviderChange(catalog, "my-proxy", "gpt-4o")).toBeNull();
    expect(modelAfterProviderChange(catalog, "empty", "anything")).toBeNull();
    expect(modelAfterProviderChange(undefined, "deepseek", "deepseek-flash")).toBeNull();
  });
});

describe("interface copy", () => {
  it("keeps static controls free of trailing ellipses and preserves progress feedback", () => {
    for (const [key, pair] of Object.entries(STRINGS)) {
      if (/Placeholder$|^(modelCustomOption|wtOpenRiskModalBtn|directoryGoPath|modelSearch|cpSearchNotes)$/.test(key)) {
        for (const label of pair) expect(label, key).not.toMatch(/(?:…|\.\.\.)\s*$/);
      }
    }
    expect(STRINGS.threadDepSelectPlaceholder).toEqual(["Select an upstream thread", "选择上游事项"]);
    expect(STRINGS.cpProjectsDagDownstreamPlaceholder).toEqual(["Select downstream thread", "选择下游受阻事项"]);
    expect(STRINGS.depReadySelectPlaceholder).toEqual(["Choose a repository", "选择目标仓库"]);
    expect(STRINGS.modelCustomOption).toEqual(["Custom", "自定义"]);
    expect(STRINGS.settingsLoading[1]).toBe("加载中…");
  });

  it("is complete in both languages and keeps its placeholders", () => {
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    for (const [key, pair] of Object.entries(STRINGS) as Array<[string, [string, string]]>) {
      expect(pair, key).toHaveLength(2);
      expect(pair[0].trim(), `${key} (en)`).not.toBe("");
      expect(pair[1].trim(), `${key} (zh)`).not.toBe("");
      expect(placeholders(pair[0]), `${key} placeholders`).toEqual(placeholders(pair[1]));
    }
  });

  it("covers every string the page asks for, including the data-driven ones", async () => {
    const used = new Set<string>();
    for (const name of [...SCRIPTS, "workspace.html"]) {
      if (name === "login.js") continue; // The sign-in page carries its own dictionary.
      const source = await asset(name);
      for (const args of callArguments(source, "t")) {
        // Ignore a comparison operand or a dynamic prefix. Both branches of a ternary still count.
        for (const key of args.matchAll(/'([A-Za-z_:]+)'(?!\s*[?+])/g)) used.add(key[1]!);
      }
      for (const attribute of source.matchAll(/data-i18n(?:-[a-z]+)?="([A-Za-z_:]+)"/g)) used.add(attribute[1]!);
    }
    for (const status of ["PREPARING", "ACTIVE", "RETURNING", "RELEASED", "ABANDONED", "REFUSED"])
      used.add(`take${status}`);
    for (const state of ["pending","accepted","rejected","private","published","withdrawn","unassigned","dispatched","resolved"])
      used.add(`feedbackState_${state}`);
    // Keys built from data: card kinds, worker states, connection states, and the copy tables.
    for (const level of ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"]) used.add(`thinking_${level}`);
    for (const mode of ["always_worker", "on_demand", "role_only"]) used.add(`cpRoleSkillMode_${mode}`);
    for (const mode of ['on_demand', 'idle_prepare', 'idle_smart']) used.add(mode);
    for (const status of ['saved', 'verification_failed', 'verified', 'busy', 'conflict']) used.add(`modelDraft_${status}`);
    for (const kind of ["question", "consent", "offline", "offer", "memory"]) used.add(`kind${kind[0]!.toUpperCase()}${kind.slice(1)}`);
    for (const state of ["queued", "starting", "running", "recovering", "idle", "broken"]) used.add(`worker${state[0]!.toUpperCase()}${state.slice(1)}`);
    for (const state of ["connecting", "live", "reconnecting", "disconnected"]) used.add(state);
    // The session viewer labels the bookkeeping entries an agent writes by kind (session-model.js).
    for (const kind of ["session", "model", "thinking_level", "compaction", "branch_summary", "custom", "label", "session_info", "usage", "context_edit", "system", "summary", "info", "error"]) used.add(`svMeta_${kind}`);
    for (const key of [...WATCH_KEYS, ...ACTIVITY_KEYS, ...Object.values(ACTION_KEYS), ...Object.values(ARTIFACT_KIND_KEYS), ...Object.values(GATE_STATUS_KEYS), ...Object.values(KNOWN_TITLES), ...Object.values(FATAL_COPY).flat(), ...Object.values(DIFF_ERROR_KEYS), ...Object.values(WORKTREE_STATUS_KEYS), ...CONTROL_PLANE_I18N_KEYS, ...MANAGED_SKILLS_I18N_KEYS, ...FANOUT_VIEW_I18N_KEYS, ...ACCOUNT_SLOTS_I18N_KEYS, ...API_TOKENS_I18N_KEYS, ...ARTIFACT_SHARE_I18N_KEYS, ...OPS_I18N_KEYS, ...RECIPES_PANE_I18N_KEYS, ...PROFILES_I18N_KEYS, ...ROLE_VIEW_I18N_KEYS, ...ROLES_PANE_I18N_KEYS, ...PROJECT_VIEW_I18N_KEYS, ...PROJECTS_PANE_I18N_KEYS, ...DEP_OBSERVER_I18N_KEYS, ...DEP_READY_I18N_KEYS, ...PROJECT_ACTION_PANEL_I18N_KEYS, ...PR_DIAGNOSIS_I18N_KEYS, ...SEARCH_PALETTE_I18N_KEYS, ...SUBTOPICS_I18N_KEYS, ...TELEMETRY_I18N_KEYS, ...WORKTREE_AUDIT_I18N_KEYS]) used.add(key);
    expect(used.size).toBeGreaterThan(60);
    expect([...used].filter((key) => !(key in STRINGS))).toEqual([]);
  });

  it("names every timeline event the ledger writes", () => {
    for (const kind of ["user_instruction", "handoff_materials", "dispatch", "started", "progress", "report", "question", "settled", "lost", "resumed", "machine_status", "note", "stall", "routine", "followup", "session_rotated", "answer", "intervention"]) {
      expect(`kind_${kind}` in STRINGS, kind).toBe(true);
    }
  });

  it("starts in English, switches on request, and falls back gracefully", () => {
    expect(getLocale()).toBe("en");
    expect(t("needsYou")).toBe("Needs you");
    expect(t("slots", { used: 1, total: 4 })).toBe("1 / 4 slots");
    expect(setLocale("zh")).toBe(true);
    expect(t("needsYou")).toBe("待处理");
    expect(setLocale("zh")).toBe(false); // already there
    expect(setLocale("fr")).toBe(false); // only the two languages exist
    expect(tOr("kind_unheard_of", "raw value")).toBe("raw value");
    expect(t("no_such_key")).toBe("no_such_key"); // a missing string never takes the page down
    expect(setLocale("en")).toBe(true);
  });
});

describe("text with a little markup", () => {
  it("reads paragraphs, lists, code and emphasis, and nothing else", () => {
    const blocks = parseMarkup("Line one\nline two\n\n- first\n- second\n\n1. one\n2) two\n\n```ts\nconst a = 1;\n```\nAfter **bold** and `code`.");
    expect(blocks.map((block) => block.t)).toEqual(["p", "ul", "ol", "code", "p"]);
    expect(blocks[0]).toMatchObject({ t: "p", lines: [[{ t: "text", text: "Line one" }], [{ t: "text", text: "line two" }]] });
    expect(blocks[1]).toMatchObject({ t: "ul", items: [[{ text: "first" }], [{ text: "second" }]] });
    expect(blocks[3]).toEqual({ t: "code", text: "const a = 1;" });
    expect(blocks[4]).toMatchObject({ lines: [[{ t: "text", text: "After " }, { t: "strong", text: "bold" }, { t: "text", text: " and " }, { t: "code", text: "code" }, { t: "text", text: "." }]] });
  });

  it("reads the headings models actually write, bold-wrapped or plain", () => {
    const blocks = parseMarkup("Intro line\n\n## 1. 重启那一刻发生了什么\n\n**## 2. 重启后怎么重新连上**\n\ntext\n\n#### 四级标题\n\n###nospace and ## short stay text");
    expect(blocks.map((block) => block.t)).toEqual(["p", "h", "h", "p", "h", "p"]);
    expect(blocks[1]).toEqual({ t: "h", level: 2, lines: [[{ t: "text", text: "1. 重启那一刻发生了什么" }]] });
    expect(blocks[2]).toEqual({ t: "h", level: 2, lines: [[{ t: "text", text: "2. 重启后怎么重新连上" }]] });
    expect(blocks[4]).toMatchObject({ level: 4 });
    // `###` without a space after it is not a heading — it stays text, markers and all.
    expect(JSON.stringify(blocks[5])).toContain("###nospace and ## short stay text");
  });

  it("reads quotes, horizontal rules, italics and strikethrough", () => {
    const blocks = parseMarkup("> quoted line one\n> quoted **two**\n\nplain\n\n---\n\n* * *\n\nkeep ~~this~~ and *emphasis*");
    expect(blocks.map((block) => block.t)).toEqual(["quote", "p", "hr", "hr", "p"]);
    expect(blocks[0]).toEqual({ t: "quote", lines: [[{ t: "text", text: "quoted line one" }], [{ t: "text", text: "quoted " }, { t: "strong", text: "two" }]] });
    expect(blocks[4]).toMatchObject({ lines: [[{ t: "text", text: "keep " }, { t: "del", text: "this" }, { t: "text", text: " and " }, { t: "em", text: "emphasis" }]] });
  });

  it("flattens markup to one plain line for previews", () => {
    expect(plainText("## 标题\n\n**加粗** 和 ~~删除~~ 以及 `code`，见 [文档](https://example.com)。")).toBe("标题 加粗 和 删除 以及 code，见 文档。");
    expect(plainText("> 引用一行")).toBe("引用一行");
    expect(plainText(null)).toBe("");
  });

  it("does not italicize stray asterisks or snake-case underscores", () => {
    expect(parseInline("2 * 3 * 4 and a_b_c")).toEqual([{ t: "text", text: "2 * 3 * 4 and a_b_c" }]);
    expect(parseInline("**bold** stays bold")).toEqual([{ t: "text", text: "" }, { t: "strong", text: "bold" }, { t: "text", text: " stays bold" }].filter((part) => part.text !== ""));
  });

  it("keeps HTML as the plain text it is", () => {
    const [block] = parseMarkup('<img src=x onerror="alert(1)"> and <script>alert(1)</script>');
    expect(block).toEqual({ t: "p", lines: [[{ t: "text", text: '<img src=x onerror="alert(1)"> and <script>alert(1)</script>' }]] });
  });

  it("only links web addresses, and trims the punctuation that follows them", () => {
    expect(parseInline("see https://example.com/a?b=1, then [docs](https://example.com/docs).")).toEqual([
      { t: "text", text: "see " },
      { t: "link", href: "https://example.com/a?b=1", text: "https://example.com/a?b=1" },
      { t: "text", text: ", then " },
      { t: "link", href: "https://example.com/docs", text: "docs" },
      { t: "text", text: "." },
    ]);
    expect(parseInline("[x](javascript:alert(1)) and [y](data:text/html,hi)")).toEqual([{ t: "text", text: "[x](javascript:alert(1)) and [y](data:text/html,hi)" }]);
    expect(safeUrl("https://example.com/x")).toBe("https://example.com/x");
    for (const bad of ["javascript:alert(1)", "data:text/html,hi", "ftp://example.com", "not a url", "//example.com"]) expect(safeUrl(bad)).toBeNull();
  });
});

describe("text that is still being written", () => {
  it("holds back half-written markers until the rest arrives", () => {
    expect(trimOpenMarkup("Got it: **Tell me")).toBe("Got it: Tell me");
    expect(trimOpenMarkup("Got it: **Tell me** more")).toBe("Got it: **Tell me** more");
    expect(trimOpenMarkup("run `pnpm te")).toBe("run pnpm te");
    expect(trimOpenMarkup("run `pnpm test` now")).toBe("run `pnpm test` now");
    expect(trimOpenMarkup("see [the docs](https://exa")).toBe("see the docs");
    expect(trimOpenMarkup("see [the docs](https://example.com) now")).toBe("see [the docs](https://example.com) now");
    expect(trimOpenMarkup("```ts\nconst a = `x")).toBe("```ts\nconst a = `x"); // inside a code block everything is literal
    expect(trimOpenMarkup("")).toBe("");
  });
});

describe("times and money", () => {
  const now = Date.UTC(2026, 9, 17, 12, 0, 0);

  it("say how long ago in the viewer's language", () => {
    expect(formatRelative(now - 10_000, now, "en", "just now")).toBe("just now");
    expect(formatRelative(now - 5 * 60_000, now, "en", "just now")).toMatch(/5.*min/);
    expect(formatRelative(now - 5 * 60_000, now, "zh-CN", "刚刚")).toContain("5");
    expect(formatRelative(now - 5 * 60_000, now, "zh-CN", "刚刚")).toContain("分钟");
    expect(formatRelative(now - 3 * 3600_000, now, "en", "just now")).toMatch(/3.*hr/);
    expect(formatRelative(now - 2 * 86_400_000, now, "en", "just now")).toMatch(/2 days ago/);
    expect(formatRelative(now + 5000, now, "en", "just now")).toBe("just now"); // a slightly fast clock never reads as the future
  });

  it("label days as today, yesterday, or the date", () => {
    const labels = { today: "Today", yesterday: "Yesterday" };
    expect(formatDay(now - 60_000, now, "en", labels)).toBe("Today");
    expect(formatDay(now - 24 * 3600_000, now, "en", labels)).toBe("Yesterday");
    expect(formatDay(now - 10 * 86_400_000, now, "en", labels)).toMatch(/Oct|Sep/);
    expect(dayKey(now)).toMatch(/^2026-10-1[67]$/);
    expect(formatClock(now)).toMatch(/^\d\d:\d\d$/);
  });

  it("show cents, and fractions of a cent when that is all there is", () => {
    expect([formatUsd(0), formatUsd(0.18), formatUsd(1), formatUsd(0.004), formatUsd(Number.NaN)]).toEqual(["$0.00", "$0.18", "$1.00", "$0.004", "$0.00"]);
  });
});

describe("what the page derives from a snapshot", () => {
  const thread = (id: string, over: Record<string, unknown> = {}) => ({
    id, title: `Thread ${id}`, goal: null, summary: null, state: "idle", unread: false, machine: "mac-studio", repos: ["repo-a"],
    workers: [{ agent: "pi", machine: "mac-studio", branch: `otto/${id}`, state: "idle" }], timeline: [], ...over,
  });

  it("lists revocation, retained feedback removal and downstream unlinking distinctly from archive impacts", () => {
    expect(deletionEffects({messages:2, reports:0, shares:1, feedback:1, feedbackItems:3, downstream:4, cleanWorktrees:1}))
      .toEqual([{key:"messages",count:2},{key:"revoke",count:1},{key:"feedbackLinks",count:1},
        {key:"feedbackItems",count:3},{key:"unlink",count:4},{key:"cleanWorktrees",count:1}]);
  });

  it("keeps each decision ahead of unread and active work, including at the seven-day boundary", () => {
    const now = 7 * 86_400_000;
    const list = [
      thread("read", { lastActivityAt: 0 }), thread("new", { lastActivityAt: 1 }),
      thread("news", { lastActivityAt: 0, unread: true }),
      thread("ci", { workflow: { waitingOn: [{ kind: "pr_external" }] } }),
      thread("run", { orchestration: { activeCommittees: 1 } }),
      thread("gate", { state: "running", workers: [{ gateStatus: "escalated" }] }),
      thread("card", { state: "running" }), thread("gone", { archived: true, unread: true }),
    ];
    const attention = [{ threadId: "card", id: "race:1", kind: "question" }];
    const groups = groupThreads(list, "", null, { now, attention });
    expect(groups.map(g => [g.state, g.threads.map(t => t.id)])).toEqual([
      ["waiting_you", ["gate", "card", "news"]], ["running", ["run", "ci"]],
      ["recent", ["new"]], ["earlier", ["read"]], ["archived", ["gone"]],
    ]);
    expect(groupThreads(list, "Thread read", null, { now, sticky: "read" })[0]?.state).toBe("waiting_you");
  });

  it("groups threads by who is waiting on whom, and searches every field that identifies one", () => {
    const threads = [thread("a"), thread("b", { state: "running" }), thread("c", { state: "waiting_you", repos: ["billing"] }), thread("d", { machine: "mac-mini", workers: [{ agent: "claude", machine: "mac-mini", branch: null, state: "idle" }] })];
    expect(groupThreads(threads, "").map((group) => [group.state, group.threads.map((entry: { id: string }) => entry.id)])).toEqual([["waiting_you", ["c"]], ["running", ["b"]], ["recent", ["a", "d"]]]);
    expect(groupThreads(threads, "billing").flatMap((group) => group.threads.map((entry: { id: string }) => entry.id))).toEqual(["c"]);
    expect(groupThreads(threads, "CLAUDE").flatMap((group) => group.threads.map((entry: { id: string }) => entry.id))).toEqual(["d"]);
    expect(threadMatches(threads[0], "otto/a")).toBe(true); // by branch
    expect(groupThreads(threads, "nothing like this")).toEqual([]);
  });

  it("shows a message you just sent until the server has it, then only the server's", () => {
    const server = [{ id: "reply:1", role: "assistant", at: 1 }, { id: "user:web:abc-12345", role: "user", at: 2, text: "hi" }];
    const pending = new Map([
      ["abc-12345", { id: "abc-12345", text: "hi", at: 1, status: "sending" }],
      ["later-0001", { id: "later-0001", text: "next", at: 0, status: "failed", threadId: "t_1" }],
    ]);
    const merged = withPending(server, pending);
    expect(merged.map((message: { id: string }) => message.id)).toEqual(["reply:1", "user:web:abc-12345", "user:web:later-0001"]);
    expect(merged[2]).toMatchObject({ pending: "failed", threadId: "t_1", text: "next", channel: "web" }); // newest by definition, whatever the clocks say
    expect(messagesFor(merged, "t_1").map((message: { id: string }) => message.id)).toEqual(["user:web:later-0001"]);
    expect(messagesFor(merged, null)).toHaveLength(3);
  });

  it("puts messages under one divider per day", () => {
    const keyOf = (ts: number) => (ts < 100 ? "day-1" : "day-2");
    expect(groupByDay([{ at: 1 }, { at: 50 }, { at: 150 }, { at: 160 }], keyOf).map((group: { key: string; messages: unknown[] }) => [group.key, group.messages.length])).toEqual([["day-1", 2], ["day-2", 2]]);
  });

  it("derives resumption from facts without turning a report into verification", () => {
    expect(resumeFacts({ goal: "  ", state: "idle", workflow: { waitingOn: [] } })).toBeNull();
    const worker = { id: "b", state: "idle", outcome: "reported:done", lastEventAt: 7, gateStatus: "none" };
    const facts = resumeFacts({
      goal: " Verify ", workers: [worker, { id: "a", createdAt: 5, gateStatus: "passed" }],
      workflow: { waitingOn: [{ kind: "owner_question", sourceRef: "q" }], doneMeans: "Green", nextAction: "Ask" },
    });
    expect(facts).toMatchObject({ goal: "Verify", worker: { id: "b", gateStatus: "none" },
      waits: [{ kind: "owner_question", sourceRef: "q" }], done: "Green", next: "Ask" });
    expect(reportedDone(worker)).toBe(true);
    expect(reportedDone({ ...worker, state: "running" })).toBe(false);
  });

  it("shows changed facts across visits and days without treating streaming or a read receipt as a new visit", () => {
    const visit = createResumeTracker();
    const topic = { id: "a", state: "idle", goal: "Ship" };
    const facts = resumeFacts(topic);
    expect(visit(topic, facts, "today", "today")).toBe(false);
    expect(visit(topic, facts, "today", "today")).toBe(false);
    const update = { ...facts, summary: "Updated" };
    expect(visit(topic, update, "today", "today")).toBe(true);
    expect(visit(topic, update, "today", "today")).toBe(true);
    visit(null, null, "today", null);
    expect(visit(topic, update, "today", "today")).toBe(false);
    expect(visit(topic, update, "tomorrow", "today")).toBe(true);
    expect(visit({ id: "b" }, facts, "today", "yesterday")).toBe(true);
    expect(visit({ id: "c", unread: true }, facts, "today", "today")).toBe(true);
    expect(visit({ id: "d", unread: true }, null, "today", "today")).toBe(false);
  });

  it("counts what the header shows, ignoring revoked machines", () => {
    const snapshot = {
      machines: [{ online: true, revoked: false }, { online: false, revoked: false }, { online: true, revoked: true }],
      threads: [thread("a", { state: "running" }), thread("b")],
      attention: [{}, {}],
    };
    expect(summarize(snapshot)).toEqual({ machinesTotal: 2, machinesOnline: 1, running: 1, needs: 2 });
  });

  it("finds the work a machine is doing, and a one-line preview of a thread", () => {
    const busy = thread("a", { state: "running", workers: [{ agent: "pi", machine: "mac-studio", branch: null, state: "running" }] });
    const done = thread("b");
    expect(workOn({ threads: [busy, done] }, { name: "mac-studio" }).map((entry: { id: string }) => entry.id)).toEqual(["a"]);
    const messages = [{ threadId: "a", text: "first" }, { threadId: "b", text: "elsewhere" }, { threadId: "a", card: { title: "Login\n  fixed", body: [] } }];
    expect(previewOf(busy, messages)).toBe("Login fixed");
    expect(previewOf(thread("z", { summary: "A  summary" }), [])).toBe("A summary");
  });
});

describe("cards as the workspace reads them", () => {
  it("offers composer answers only for ordinary open questions, including legacy PR cards", async () => {
    const question = { kind: "question" };
    expect(canAnswerCard(question, "prwatchapproval:q_pwa_legacy", true)).toBe(false);
    expect(canAnswerCard(question, "ask:q_ordinary", true)).toBe(true);
    expect(canAnswerCard(question, "ask:q_closed", false)).toBe(false);
    expect(canAnswerCard({ kind: "consent" }, "notify:report:w:1", true)).toBe(false);
    expect(await asset("workspace.js")).toContain("const canAnswer = canAnswerCard(card, cardId, open)");
  });
  it("turns a flat question message into a title, answers and the Thread note (ADR-0001 shape)", () => {
    const view = cardView(askUserCard({ question: "Which approach?", threadTitle: "Fix login", buttons: [{ label: "A", action: "ask:q1:0" }, { label: "B", action: "ask:q1:1", primary: true }] }));
    expect(view).toMatchObject({ tone: "attention", title: "Which approach?", note: "Fix login" });
    expect(view.body).toEqual(["点按钮即可回答；也可以直接回复这条消息。"]); // the hint stays: it is the message's own copy
    expect(view.buttons).toEqual([{ label: "A", action: "ask:q1:0" }, { label: "B", action: "ask:q1:1", primary: true }]);
    expect(cardView(askUserCard({ question: "Open question", buttons: [] })).note).toBeNull();
  });

  it("keeps real links and drops one-time login links and anything that is not http(s)", () => {
    const view = cardView({ text: "✅ Done", buttons: [
      { label: "Open PR", url: "https://github.com/acme/repo/pull/7" },
      { label: "查看详情", url: "https://example.com/link/wl1.t/t_1.1792246301233.a01d.14ca" },
      { label: "Evil", url: "javascript:alert(1)" },
      { label: "Data", url: "data:text/html,x" },
      { label: "Approve", action: "pr_approve" },
      { label: "", action: "ghost" },
      {},
    ] });
    expect(view).toMatchObject({ tone: "success", title: "Done" });
    expect(view.buttons).toEqual([{ label: "Open PR", url: "https://github.com/acme/repo/pull/7" }, { label: "Approve", action: "pr_approve" }]);
  });

  it("keeps a report's markdown whole: blank lines, lists and code fences survive, the login link goes", () => {
    const answer = "## 结论\n\n1. 先装依赖\n2. 再启动\n\n```sh\npnpm i\n\npnpm dev\n```";
    const view = cardView(reportCardFor(
      { status: "done", summary: "调研完成", answer } as ReportRow, { mode: "read", agent: "claude" } as WorkerRow, "mac-studio", "调研",
      "https://example.com/link/wl1.t/t_1.1.a.b",
    ));
    expect(view.body).toHaveLength(1);
    expect(view.body[0]).toContain(answer);
    expect(view.body[0]).not.toContain("/link/wl1.");
    expect(parseMarkup(view.body[0]!).map((block) => block.t)).toEqual(expect.arrayContaining(["h", "ol", "code"]));
  });

  it("reads the system's own messages: offline, routine offer, memory, worker question", () => {
    expect(cardView(offlineAskCard("repo-a", "mac-studio", "Fix it", ["mac-mini"])).buttons.map((button) => button.action)).toEqual(["wait_online", "switch_machine", "cancel"]);
    expect(cardView(routineOfferCard({ schedule: "cron 0 17 * * 5", instruction: "Check dependencies" })).buttons.map((button) => button.action)).toEqual(["routine_accept", "routine_decline"]);
    expect(cardView(noteDecisionCard({ noteId: "n_1", text: "Keep reports short" })).buttons.map((button) => button.action)).toEqual(["note_archive", "note_keep"]);
    const question = cardView(workerQuestionCard({ question: "Drop the old index?", threadTitle: "Migrate", footer: "Thread「Migrate」", detailsUrl: "https://example.com/link/wl1.t/t_1.1.a.b" }));
    expect(question.buttons).toEqual([]); // answered by replying; the detail link rides the text, not a button
    expect(question.body.join("\n")).toContain("Drop the old index?");
    expect(cardView(null)).toMatchObject({ tone: "info", title: "", body: [], buttons: [], note: null }); // junk in, nothing out
  });
});


describe("first-run setup", () => {
  const configured = { model: { apiKey: true }, passkeys: [] };
  it("requires a model even when security was skipped or conversations exist", () => {
    expect(initialSetupStep({ model: { apiKey: false }, passkeys: [] }, true, true)).toBe("model");
  });
  it("offers passkeys after a preconfigured model on a new deployment", () => {
    expect(initialSetupStep(configured, false, false)).toBe("security");
  });
  it("opens the workspace for existing, secured, or explicitly skipped setups", () => {
    expect(initialSetupStep(configured, true, false)).toBeNull();
    expect(initialSetupStep(configured, false, true)).toBeNull();
    expect(initialSetupStep({ ...configured, passkeys: [{ credentialId: "saved" }] }, false, false)).toBeNull();
  });
});


describe("composer model choices", () => {
  it("offers only providers with saved keys", () => {
    expect(availableChatModels({ keyedProviders: ["ready"], providers: [{ id: "ready" }, { id: "unconfigured" }] })).toEqual([{ id: "ready" }]);
    expect(availableChatModels(null)).toEqual([]);
  });
  it("preserves supported thinking, and uses the advertised default otherwise", () => {
    const model = { thinkingLevels: ["off", "high", "max"], defaultThinkingLevel: "off" };
    expect(thinkingAfterModelChange(model, "max")).toBe("max");
    expect(thinkingAfterModelChange(model, "low")).toBe("off");
    expect(thinkingAfterModelChange({ thinkingLevels: ["high"], defaultThinkingLevel: "high" }, "off")).toBe("high");
  });
  it("notices a thinking level the switch changed, even for the same model (issue #70)", () => {
    const model = { provider: "deepseek", modelId: "deepseek-flash", thinkingLevel: "off" };
    // Compare the requested value, not the previous selection: an intentional change is not
    // an automatic adjustment. A provider changing the requested tier is.
    expect(thinkingAdjusted({ ...model, thinkingLevel: 'high' }, { ...model, thinkingLevel: 'high' })).toBe(false);
    expect(thinkingAdjusted(model, { ...model, thinkingLevel: "high" })).toBe(true);
    expect(thinkingAdjusted(model, { ...model, modelId: "deepseek-v4-pro" })).toBe(false);
    expect(thinkingAdjusted(model, null)).toBe(false);
  });
  it("explains a save that did not activate with the server's own reason", () => {
    // A save that never reached the endpoint and the manual test button share one vocabulary.
    expect(modelRejectionKey("authentication")).toBe("modelTest_authentication");
    expect(modelRejectionKey("busy")).toBe("modelTest_busy");
    expect(modelRejectionKey(null)).toBe("modelTest_provider_error");
    expect(modelRejectionKey(undefined)).toBe("modelTest_provider_error");
  });
});


// The open Thread's live rows (protocol §6.9, issue #4). The page holds a snapshot and the
// steward pushes what came after it; these are the merges that must never lose or repeat a row.
describe("thread frames", () => {
  const row = (id: number, kind = "note") => ({ id, ts: 1000 + id, kind, text: `row ${id}` });
  const rendered = (id: number) => ({ id, at: 1000 + id, kind: "note", text: `row ${id}` });

  it("maps a pushed row to the shape the snapshot uses", () => {
    expect(timelineEntry({ id: 7, ts: 1007, kind: "report", text: "done", refs: null })).toEqual({ id: 7, at: 1007, kind: "report", text: "done" });
  });

  it("resumes from the newest row on screen, or from nothing", () => {
    expect(lastTimelineId([rendered(3), rendered(9)])).toBe(9);
    expect(lastTimelineId([])).toBeUndefined();
    expect(lastTimelineId(undefined)).toBeUndefined();
  });

  it("appends pushed rows and never repeats one the snapshot already had", () => {
    const merged = mergeTimeline([rendered(1), rendered(2)], [row(2), row(3)]);
    expect(merged).toEqual([rendered(1), rendered(2), rendered(3)]);
  });

  it("keeps rows ordered by id however they arrive", () => {
    expect(mergeTimeline([rendered(5)], [row(6), row(7)])).toEqual([rendered(5), rendered(6), rendered(7)]);
    expect(mergeTimeline([rendered(5)], [])).toEqual([rendered(5)]);
    expect(mergeTimeline([], [row(2)])).toEqual([rendered(2)]);
  });

  it("renders each row exactly once across a reconnect", () => {
    // Snapshot after the drop, then the gap the reconnect asked for (which the snapshot may cover).
    const afterReconnect = mergeTimeline([rendered(1), rendered(2), rendered(3)], [row(3), row(4)]);
    expect(afterReconnect.map((entry) => entry.id)).toEqual([1, 2, 3, 4]);
    expect(mergeTimeline(afterReconnect, [row(4), row(5)]).map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5]);
  });

  it("applies a state frame to the chip, the workers it names and the question count", () => {
    const thread = { id: "t_1", state: "running", workers: [{ id: "w1", state: "running", agent: "pi" }, { id: "w2", state: "idle", agent: "claude-code" }] };
    const { thread: next, unknownWorkers } = applyThreadState(thread, { state: "waiting_you", openQuestions: 2, workers: [{ workerId: "w2", state: "reported" }] });
    expect(next.state).toBe("waiting_you");
    expect(next.openQuestions).toBe(2);
    expect(next.workers).toEqual([{ id: "w1", state: "running", agent: "pi" }, { id: "w2", state: "reported", agent: "claude-code" }]);
    expect(unknownWorkers).toBe(false);
    expect(thread.state).toBe("running"); // the caller decides what to replace, not this function
  });

  it("asks for a snapshot when a state frame names a worker the page has never seen", () => {
    const thread = { id: "t_1", state: "running", workers: [{ id: "w1", state: "running" }] };
    expect(applyThreadState(thread, { state: "running", openQuestions: 0, workers: [{ workerId: "w2", state: "running" }] }).unknownWorkers).toBe(true);
  });
});

describe("worker diff and thread archive views", () => {
  it("places archived threads in a trailing group and omits them from running counts", () => {
    const threads = [
      { id: "t_idle", title: "Idle", state: "idle", archived: false, repos: [], workers: [] },
      { id: "t_arch", title: "Old", state: "idle", archived: true, repos: [], workers: [] },
      { id: "t_run_arch", title: "Stale", state: "running", archived: true, repos: [], workers: [] },
    ];
    expect(groupThreads(threads, "").map((g) => [g.state, g.threads.map((t: { id: string }) => t.id)])).toEqual([
      ["recent", ["t_idle"]],
      ["archived", ["t_arch", "t_run_arch"]],
    ]);
    expect(summarize({ machines: [], threads, attention: [] }).running).toBe(0);
  });

  it("splits multi-file unified diffs including added, deleted and UTF-8 quoted paths", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1,2 @@",
      " const a = 1;",
      "+const b = 2;",
      "diff --git a/old.ts b/old.ts",
      "deleted file mode 100644",
      "--- a/old.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone",
      String.raw`diff --git "a/docs/\344\270\255\346\226\207.md" "b/docs/\344\270\255\346\226\207.md"`,
      '--- /dev/null',
      String.raw`+++ "b/docs/\344\270\255\346\226\207.md"`,
      "@@ -0,0 +1 @@",
      "+# 标题",
    ].join("\n");
    const byFile = splitPatchByFile(patch);
    expect([...byFile.keys()]).toEqual(["src/a.ts", "old.ts", "docs/中文.md"]);
    expect(byFile.get("docs/中文.md")).toContain("+# 标题");
  });

  it("parses diff line kinds and line numbers without misclassifying file headers", () => {
    const raw = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -10,2 +10,3 @@",
      " keep",
      "-old",
      "+new1",
      "+new2",
    ].join("\n");
    const parsed = parseDiffLines(raw, 100);
    expect(parsed.truncated).toBe(false);
    expect(parsed.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ["meta", null, null],
      ["meta", null, null],
      ["meta", null, null],
      ["hunk", null, null],
      ["context", 10, 10],
      ["del", 11, null],
      ["add", null, 11],
      ["add", null, 12],
    ]);
    expect(parseDiffLines(raw, 3)).toMatchObject({ truncated: true, totalLines: 8 });
    expect(canInspectWorkerDiff({ branch: "otto/w1", git: null, worktreeStatus: "active" })).toBe(true);
    expect(canInspectWorkerDiff({ branch: null, git: null, worktreeStatus: "none" })).toBe(false);
    expect(diffErrorKey("machine_offline")).toBe("diffErr_machine_offline");
    expect(diffErrorKey("unexpected")).toBe("diffErr_failed");
  });
});

describe("control plane counts", () => {
  it("aggregates active automations and pending memory attention counts safely", () => {
    expect(controlPlaneCounts(null)).toEqual({ activeAuto: 0, attentionCount: 0, residentUsed: 0, residentCap: 2400 });
    expect(
      controlPlaneCounts({
        residentUsedChars: 420,
        residentCapChars: 2400,
        unconfirmedNotes: 2,
        pressureCount: 1,
        activeRoutines: 2,
        pausedRoutines: 1,
        openFollowups: 3,
        activePrWatches: 1,
      }),
    ).toEqual({ activeAuto: 6, attentionCount: 3, residentUsed: 420, residentCap: 2400 });
    const plain = formatCheckpointPlainText({
      workerId: "w_1",
      agent: "claude-code",
      turnCount: 2,
      toolCallCount: 5,
      initialGoal: "Fix auth",
      lastStep: { tool: "Edit", args: "src/auth.ts" },
      touchedFiles: { modified: ["src/auth.ts"], read: [] },
      commandsRun: ["pnpm test"],
      recentNotes: ["Almost done"],
      git: null,
    });
    expect(plain).toContain("Stopped at: Edit src/auth.ts");
    expect(plain).toContain("pnpm test");
    expect(skillErrorKey("sha256_conflict")).toBe("skErr_sha256_conflict");
    expect(skillErrorKey("unknown_code")).toBe("skErr_failed");
    expect(skillTargetI18nKey("agents-skill")).toBe("cpSkillTarget_agents_skill");
    expect(skillTargetI18nKey("claude-skill")).toBe("cpSkillTarget_claude_skill");
    expect(skillTargetI18nKey("claude-command")).toBe("cpSkillTarget_claude_command");
    expect(prDiagnosisCategoryKey("test_failure")).toBe("prDiagCat_test_failure");
    expect(prDiagnosisCategoryKey("unexpected")).toBe("prDiagCat_unknown");
    expect(prDiagnosisSourceKey("actions_logs")).toBe("prDiagSource_actions_logs");
    expect(prDiagnosisSkipKey("skipped_over_budget")).toBe("prDiagSkip_over_budget");
    expect(prDiagnosisSkipKey("ready")).toBeNull();
    expect(prReviewDecisionKey("changes_requested")).toBe("prRev_changes_requested");
    expect(prReviewDecisionKey("none")).toBeNull();
    expect(prActionButtonKey("resolve_conflict")).toBe("prAct_resolve_conflict");
    expect(prActionButtonKey("address_review")).toBe("prAct_address_review");
    expect(prActionButtonKey("combined")).toBe("prAct_combined");
    expect(prActionButtonKey(null)).toBe("prDiagDispatchBtn");
    const diagPlain = formatPrDiagnosisPlainText({
      watch: { url: "https://github.com/acme/repo/pull/7" },
      snapshot: {
        head: "1".repeat(40),
        items: [{
          name: "unit-tests",
          conclusion: "failure",
          failedStep: "Run vitest",
          annotations: [{ path: "src/a.ts", line: 9, title: "Error", message: "boom" }],
          logExcerpt: "FAIL src/a.test.ts",
        }],
      },
      effectiveDiagnosis: { headline: "Unit test failed", rootCauses: ["boom at line 9"] },
      feedback: {
        head: "1".repeat(40),
        headRef: "feat/x",
        baseRef: "main",
        mergeState: "conflicted",
        reviewDecision: "changes_requested",
        effectiveTriage: { headline: "Guard null input", actionItems: ["src/b.ts:4"] },
        snapshot: {
          threads: [{ author: "alice", path: "src/b.ts", line: 4, body: "Check null" }],
        },
      },
    });
    expect(diagPlain).toContain("Run vitest");
    expect(diagPlain).toContain("src/a.ts:9");
    expect(diagPlain).toContain("Merge conflict: feat/x -> main");
    expect(diagPlain).toContain("@alice src/b.ts:4");
  });
});

describe("global search palette helpers", () => {
  it("exposes all six Command-K search scopes and normalizes UTF-16 highlight intervals", () => {
    expect(SEARCH_PALETTE_SCOPES).toEqual(["all", "threads", "messages", "reports", "pr", "memory"]);
    expect(normalizeHighlightRanges(10, [[-3, 2], [2, 5], [4, 7], [9, 15], [6, 6]])).toEqual([[0, 7], [9, 10]]);
    expect(normalizeHighlightRanges(0, [[0, 1]])).toEqual([]);
  });

  it("splits CJK, ASCII, and raw markup-like strings into plain and matched text segments safely", () => {
    const text = "排查 <img onerror=alert(1)> 死锁超时";
    const target = "死锁";
    const idx = text.indexOf(target);
    const segments = highlightSegments(text, [[idx, idx + target.length]]);
    expect(segments).toEqual([
      { text: "排查 <img onerror=alert(1)> ", match: false },
      { text: "死锁", match: true },
      { text: "超时", match: false },
    ]);
    expect(segments.map((s) => s.text).join("")).toBe(text);
  });

  it("ranks local suggestions by waiting_you, running, then recent active threads", () => {
    const suggestions = buildLocalSuggestions({
      now: 500,
      threads: [
        { id: "t-idle", title: "Refactor auth", state: "idle", archived: false, repos: ["otto"], machine: "m1", lastActivityAt: 300, summary: "done", workers: [] },
        { id: "t-run", title: "Build search", state: "running", archived: false, repos: ["otto"], machine: "m1", lastActivityAt: 100, summary: "indexing", workers: [] },
        { id: "t-wait", title: "Approve PR", state: "waiting_you", archived: false, repos: ["otto"], machine: "m1", lastActivityAt: 50, summary: "needs review", workers: [] },
        { id: "t-arch", title: "Old task", state: "archived", archived: true, repos: ["otto"], machine: "m1", lastActivityAt: 999, summary: "old", workers: [] },
      ],
    }, "", 8);
    expect(suggestions.map((s) => s.threadId)).toEqual(["t-wait", "t-run", "t-idle"]);
    expect(suggestions.map((s) => s.suggestGroup)).toEqual(["waiting", "running", "recent"]);
    const oneChar = buildLocalSuggestions({
      threads: [
        { id: "t-arch", title: "限流排查", state: "archived", archived: true, repos: ["otto"], machine: "m1", lastActivityAt: 999, summary: "修复限流", workers: [] },
      ],
    }, "限", 8);
    expect(oneChar).toHaveLength(1);
    expect(oneChar[0]?.titleHighlights).toEqual([[0, 1]]);
  });
});

describe("budget telemetry and worker context helpers", () => {
  it("formats token counts compactly across ones, thousands, and millions", () => {
    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(840)).toBe("840");
    expect(formatCompactTokens(12_400)).toBe("12.4k");
    expect(formatCompactTokens(200_000)).toBe("200k");
    expect(formatCompactTokens(1_250_000)).toBe("1.25M");
    expect(formatCompactTokens(Number.NaN)).toBe("0");
  });

  it("classifies worker context watermarks into normal, warn (80%+), high (90%+), and honest unknown", () => {
    expect(classifyWorkerContext(null)).toMatchObject({ hasTelemetry: false, level: "unknown", percent: null });
    expect(classifyWorkerContext({ contextPercent: 64, contextTokens: 128_000, contextWindow: 200_000, lastToolDurationMs: 900 })).toEqual({
      hasTelemetry: true,
      percent: 64,
      tokens: 128_000,
      window: 200_000,
      compactionCount: 0,
      slowToolMs: null,
      compacting: false,
      level: "normal",
    });
    expect(classifyWorkerContext({ contextPercent: 80, compactionCount: 1, lastToolDurationMs: 2450 })).toMatchObject({
      hasTelemetry: true,
      percent: 80,
      compactionCount: 1,
      slowToolMs: 2450,
      level: "warn",
    });
    expect(classifyWorkerContext({ contextPercent: 93, progress: { phase: "compacting" } })).toMatchObject({
      hasTelemetry: true,
      percent: 93,
      compacting: true,
      level: "high",
    });
    expect(classifyWorkerContext({ contextPercent: null, contextTokens: 54_000, contextWindow: null })).toMatchObject({
      hasTelemetry: true,
      percent: null,
      tokens: 54_000,
      window: null,
      level: "unknown",
    });
  });

  it("computes stacked SVG chart geometry, daily budget line, and $0 free-model token fallback", () => {
    expect(TELEMETRY_CATEGORIES).toEqual(["chat", "wake", "schedule", "pr_triage", "memory_skill", "unattributed"]);
    const usdSeries = [
      {
        day: "2026-11-21",
        totalCostUsd: 0.4,
        totalTokens: 20_000,
        overLimit: false,
        byCategory: {
          chat: { costUsd: 0.25, tokens: 12_000 },
          wake: { costUsd: 0, tokens: 0 },
          schedule: { costUsd: 0.15, tokens: 8_000 },
          pr_triage: { costUsd: 0, tokens: 0 },
          memory_skill: { costUsd: 0, tokens: 0 },
          unattributed: { costUsd: 0, tokens: 0 },
        },
        worker: { totalTokens: 90_000, settledRuns: 2 },
      },
      {
        day: "2026-11-22",
        totalCostUsd: 1.2,
        totalTokens: 55_000,
        overLimit: true,
        byCategory: {
          chat: { costUsd: 0.5, tokens: 20_000 },
          wake: { costUsd: 0, tokens: 0 },
          schedule: { costUsd: 0, tokens: 0 },
          pr_triage: { costUsd: 0.7, tokens: 35_000 },
          memory_skill: { costUsd: 0, tokens: 0 },
          unattributed: { costUsd: 0, tokens: 0 },
        },
        worker: { totalTokens: 140_000, settledRuns: 3 },
      },
    ];
    const usdGeom = computeStackedChartGeometry(usdSeries, { mode: "steward_usd", limitUsd: 1.0 });
    expect(usdGeom.unit).toBe("steward_usd");
    expect(usdGeom.limitLineY).not.toBeNull();
    expect(usdGeom.bars[0]?.segments.map((s: { category: string }) => s.category)).toEqual(["chat", "schedule"]);
    expect(usdGeom.bars[1]?.overLimit).toBe(true);

    const freeModelSeries = usdSeries.map((point) => ({
      ...point,
      totalCostUsd: 0,
      byCategory: Object.fromEntries(Object.entries(point.byCategory).map(([k, v]) => [k, { costUsd: 0, tokens: v.tokens }])) as typeof point.byCategory,
    }));
    const fallbackGeom = computeStackedChartGeometry(freeModelSeries, { mode: "steward_usd", limitUsd: 1.0 });
    expect(fallbackGeom.unit).toBe("steward_tokens");
    expect(fallbackGeom.limitLineY).toBeNull();
    expect(fallbackGeom.bars[0]?.segments.map((s: { category: string }) => s.category)).toEqual(["chat", "schedule"]);

    const workerGeom = computeStackedChartGeometry(usdSeries, { mode: "worker_tokens", limitUsd: 1.0 });
    expect(workerGeom.unit).toBe("worker_tokens");
    expect(workerGeom.limitLineY).toBeNull();
    expect(workerGeom.bars[1]?.segments[0]).toMatchObject({ category: "worker", value: 140_000 });
  });

  it("merges live worker context telemetry in applyThreadState frames", () => {
    const thread = {
      id: "t_ctx",
      state: "running",
      workers: [{ id: "w_ctx", state: "running", agent: "pi", contextPercent: null, contextTokens: null, contextWindow: null, compactionCount: 0, lastToolDurationMs: null }],
    };
    const { thread: updated, unknownWorkers } = applyThreadState(thread, {
      state: "running",
      openQuestions: 0,
      workers: [{
        workerId: "w_ctx",
        state: "running",
        contextPercent: 86,
        contextTokens: 172_000,
        contextWindow: 200_000,
        compactionCount: 2,
        lastToolDurationMs: 4120,
      }],
    });
    expect(unknownWorkers).toBe(false);
    expect(updated.workers[0]).toMatchObject({
      id: "w_ctx",
      contextPercent: 86,
      contextTokens: 172_000,
      contextWindow: 200_000,
      compactionCount: 2,
      lastToolDurationMs: 4120,
    });
  });
});

describe("worktree audit and two-tier cleanup helpers", () => {
  it("formats disk byte footprints and prefixes >= when bounded entry scans hit the safety cap", () => {
    expect(formatDiskBytes(0, true)).toBe("0 B");
    expect(formatDiskBytes(512, true)).toBe("512 B");
    expect(formatDiskBytes(15 * 1024, true)).toBe("15 KB");
    expect(formatDiskBytes(48.25 * 1024 * 1024, true)).toBe("48.3 MB");
    expect(formatDiskBytes(1.5 * 1024 * 1024 * 1024, false)).toBe(">= 1.5 GB");
    expect(worktreeCategoryI18nKey("orphaned")).toBe("wtCat_orphaned");
    expect(worktreeCategoryI18nKey("external_unmanaged")).toBe("wtCat_external_unmanaged");
    expect(worktreeErrorKey("risk_confirmation_required")).toBe("wtErr_risk_confirmation_required");
    expect(worktreeErrorKey("unknown")).toBe("wtErr_failed");
    expect(WORKTREE_CATEGORIES).toEqual(["all", "orphaned", "stale_unmerged", "recent_unmerged", "idle_clean", "active"]);
  });

  it("selects only clean orphaned/idle items for 1-click safe cleanup and forces secondary review on any dirty or unmerged selection", () => {
    const items = [
      {
        itemKey: "worker:w-clean-orphan",
        repoId: "r1",
        category: "orphaned",
        selectable: true,
        safeCleanable: true,
        highRisk: false,
        dirty: false,
        unmerged: false,
        requiresRiskConfirm: false,
        diskBytes: 10_000,
        diskComplete: true,
        cleanupTarget: { kind: "worker", repoId: "r1", workerId: "w-clean-orphan", expectedBranch: "otto/done-1" },
      },
      {
        itemKey: "wt:r1:otto-a1b2/crash-leftover",
        repoId: "r1",
        category: "orphaned",
        selectable: true,
        safeCleanable: false,
        highRisk: true,
        dirty: true,
        unmerged: false,
        requiresRiskConfirm: true,
        diskBytes: 25_000,
        diskComplete: false,
        cleanupTarget: { kind: "orphan_dir", repoId: "r1", worktreeKey: "otto-a1b2/crash-leftover", expectedBranch: "otto/wip-2" },
      },
      {
        itemKey: "worker:w-stale-unmerged",
        repoId: "r2",
        category: "stale_unmerged",
        selectable: true,
        safeCleanable: false,
        highRisk: true,
        dirty: false,
        unmerged: true,
        requiresRiskConfirm: true,
        diskBytes: 40_000,
        diskComplete: true,
        cleanupTarget: { kind: "worker", repoId: "r2", workerId: "w-stale-unmerged", expectedBranch: "otto/feat-3" },
      },
      {
        itemKey: "worker:w-active",
        repoId: "r1",
        category: "active",
        selectable: false,
        safeCleanable: false,
        highRisk: false,
        dirty: false,
        unmerged: false,
        requiresRiskConfirm: false,
        diskBytes: 50_000,
        diskComplete: true,
        cleanupTarget: null,
      },
    ];

    expect(selectSafeWorktreeKeys(items)).toEqual(["worker:w-clean-orphan"]);

    const safeOnly = summarizeSelectedWorktrees(items, new Set(["worker:w-clean-orphan", "worker:w-active"]));
    expect(safeOnly.totalCount).toBe(1);
    expect(safeOnly.canDirectBatchClean).toBe(true);
    expect(safeOnly.requiresRiskModal).toBe(false);
    expect(buildWorktreeCleanupRequest(safeOnly, false)).toEqual({
      targets: [{ kind: "worker", repoId: "r1", workerId: "w-clean-orphan", expectedBranch: "otto/done-1" }],
      pruneRepoIds: ["r1"],
    });

    const mixedSelection = summarizeSelectedWorktrees(
      items,
      new Set(["worker:w-clean-orphan", "wt:r1:otto-a1b2/crash-leftover", "worker:w-stale-unmerged"]),
    );
    expect(mixedSelection.totalCount).toBe(3);
    expect(mixedSelection.riskyCount).toBe(2);
    expect(mixedSelection.canDirectBatchClean).toBe(false);
    expect(mixedSelection.requiresRiskModal).toBe(true);
    expect(mixedSelection.diskComplete).toBe(false);
    expect(buildWorktreeCleanupRequest(mixedSelection, true)).toEqual({
      targets: [
        { kind: "worker", repoId: "r1", workerId: "w-clean-orphan", expectedBranch: "otto/done-1" },
        { kind: "orphan_dir", repoId: "r1", worktreeKey: "otto-a1b2/crash-leftover", expectedBranch: "otto/wip-2", force: true },
        { kind: "worker", repoId: "r2", workerId: "w-stale-unmerged", expectedBranch: "otto/feat-3", force: true },
      ],
      pruneRepoIds: ["r1", "r2"],
      confirmedRisks: true,
    });
  });
});

describe("Profile drafts", () => {
  it("locks permissions, normalizes account selection and deduplicates fallbacks", () => {
    // Profile draft normalization locks architect/verifier/advisor to readonly and deduplicates fallbacks
    expect(isReadonlyLockedRole("architect")).toBe(true);
    expect(isReadonlyLockedRole("builder")).toBe(false);
    expect(
      normalizeProfileDraft({
        profileId: "Architect-Main",
        label: " 主架构师 ",
        roleKind: "architect",
        agent: "Codex",
        defaultMode: "write",
        reasoningEffort: "xhigh",
        fallbackText: "builder-fast, architect-main, builder-fast",
        modelFallbackText: "medium， small",
        notes: " 负责复杂方案蓝图 ",
      }),
    ).toMatchObject({
      profileId: "architect-main",
      label: "主架构师",
      roleKind: "architect",
      agent: "codex",
      account: null,
      defaultMode: "readonly",
      reasoningEffort: "xhigh",
      fallbackProfiles: ["builder-fast"],
      fallbackModels: ["medium","small"],
      notes: "负责复杂方案蓝图",
    });
    expect(
      normalizeProfileDraft({
        profileId: "builder-plus",
        label: "Codex Plus-A",
        roleKind: "builder",
        agent: "codex",
        account: "Plus-A",
        notes: "Pinned slot",
      }).account,
    ).toBe("plus-a");
    expect(
      normalizeProfileDraft({
        profileId: "pi-builder",
        label: "Pi",
        roleKind: "builder",
        agent: "pi",
        account: "plus-a",
        notes: "Pi ignores named slot",
      }).account,
    ).toBeNull();
  });
});

describe("Resident Roles", () => {
  it("resolves mentions, status dots, routes and isolated feeds", () => {
    // Resident Roles UI pure helpers: @slug mention parsing, sidebar status dots, and Role feed filtering
    const sampleRoles = [
      { roleId: "pr_gatekeeper", slug: "pr-gate", name: "PR Gatekeeper", status: "active", pendingSuggestions: 0 },
      { roleId: "ci_sentinel", slug: "ci-watch", name: "CI Sentinel", status: "paused", pendingSuggestions: 2 },
      { roleId: "old_role", slug: "legacy", name: "Legacy", status: "archived", pendingSuggestions: 1 },
    ];
    expect(parseAtMentionRole("@pr-gate Check PR #42", sampleRoles)).toEqual({
      role: sampleRoles[0],
      strippedText: "Check PR #42",
    });
    expect(parseAtMentionRole("@pr-gate   ", sampleRoles)).toEqual({
      role: sampleRoles[0],
      strippedText: "",
    });
    expect(parseAtMentionRole("@legacy hi", sampleRoles)).toBeNull();
    expect(parseAtMentionRole("hello @pr-gate", sampleRoles)).toBeNull();
    expect(roleDotColor(sampleRoles[0], ["pr_gatekeeper"], [])).toBe("green pulse");
    expect(roleDotColor(sampleRoles[1], [], [])).toBe("amber");
    expect(roleDotColor(sampleRoles[0], [], [{ id: "card:1", roleId: "pr_gatekeeper" }])).toBe("amber");
    expect(roleDotColor(sampleRoles[0], [], [])).toBe("gray");
    expect(roleDotColor({ ...sampleRoles[0], runningAuto: true }, [], [])).toBe("green pulse");
    // Roles Control Plane draft validation matches ResidentRoleUpsertSchema (positive dailyTokenCap <= 100M)
    expect(validateRoleDraft({ roleId: "qa_bot", slug: "qa-bot", name: "QA", soulText: "Check PRs", dailyTokenCap: "0" }).ok).toBe(false);
    expect(validateRoleDraft({ roleId: "qa_bot", slug: "qa-bot", name: "QA", soulText: "Check PRs", dailyTokenCap: "100000001" }).ok).toBe(false);
    expect(validateRoleDraft({ roleId: "qa_bot", slug: "qa-bot", name: "QA", soulText: "Check PRs", dailyTokenCap: "50000" })).toMatchObject({
      ok: true,
      payload: { roleId: "qa_bot", slug: "qa-bot", dailyTokenCap: 50000 },
    });
    expect(validateRouteDraft({ targetRoleId: "qa_bot", eventTypesText: "pull_request.opened, pull_request.synchronize" })).toMatchObject({
      ok: true,
      payload: { targetRoleId: "qa_bot", eventTypes: ["pull_request.opened", "pull_request.synchronize"] },
    });
    expect(
      validateRouteDraft({
        source: "linear",
        repoId: "repo-core",
        targetRoleId: "qa_bot",
        eventTypesText: "issue.create, comment.create",
        filterTeamsText: "ENG, OPS",
        filterLabelsText: "bug",
      }),
    ).toMatchObject({
      ok: true,
      payload: {
        source: "linear",
        repoId: "repo-core",
        repoPattern: "*",
        filter: { teams: ["ENG", "OPS"], labels: ["bug"] },
      },
    });
    expect(
      validateRouteDraft({
        source: "generic",
        genericSlug: "pagerduty",
        targetRoleId: "qa_bot",
        eventTypesText: "incident.triggered",
      }),
    ).toMatchObject({
      ok: true,
      payload: { source: "generic:pagerduty", eventTypes: ["incident.triggered"] },
    });
    expect(validateRouteDraft({ source: "generic", genericSlug: "BAD_SLUG", targetRoleId: "qa_bot", eventTypesText: "x" }).ok).toBe(false);
    expect(validateRouteDraft({ source: "jira", targetRoleId: "qa_bot", eventTypesText: "x" }).ok).toBe(false);
    const mixedMessages = [
      { id: "m1", role: "user", threadId: null, surfaceScope: "both", text: "home" },
      { id: "m2", role: "user", threadId: null, roleId: "pr_gatekeeper", surfaceScope: "role", text: "role-only" },
      { id: "m3", role: "assistant", threadId: null, roleId: "ci_sentinel", surfaceScope: "role", text: "other-role" },
    ];
    expect(messagesFor(mixedMessages, null, "focused", null).map((m) => m.id)).toEqual(["m1"]);
    expect(messagesFor(mixedMessages, null, "all", null).map((m) => m.id)).toEqual(["m1"]);
    expect(messagesFor(mixedMessages, null, "focused", "pr_gatekeeper").map((m) => m.id)).toEqual(["m2"]);
    expect(pageKeyFor(null, "focused", "pr_gatekeeper")).toBe("role:pr_gatekeeper");
  });
});

describe("Project lens", () => {
  it("validates project drafts and resolves workspace links", () => {
    expect(parseProjectQuerySlug("?project=Auth-V2")).toBe("auth-v2");
    expect(parseProjectQuerySlug("?project=-bad")).toBeNull();
    expect(buildWorkspaceHref({ threadId: "t_1", projectSlug: "auth-v2" })).toBe("/app/threads/t_1?project=auth-v2");
    expect(
      resolveActiveProjectLens(
        [
          { projectId: "prj_1", slug: "auth-v2", status: "active" },
          { projectId: "prj_2", slug: "old-proj", status: "archived" },
        ],
        "old-proj",
      ),
    ).toBeNull();
    expect(validateProjectDraft({ isEdit: false, name: "Auth V2", slug: "#Auth-V2", goal: "Rollout", specText: "Spec", repoIds: ["r1", "r1"] })).toMatchObject({
      ok: true,
      payload: { action: "upsert", slug: "auth-v2", name: "Auth V2", repoIds: ["r1"] },
    });
    expect(validateProjectSpecDraft({ projectId: "prj_123456", specText: "Updated", expectedUpdatedAt: 100 })).toEqual({
      ok: true,
      payload: { action: "set_spec", projectId: "prj_123456", specText: "Updated", expectedUpdatedAt: 100 },
    });
  });
});

describe("Account slots and owner controls", () => {
  it("formats account states and checks token and artifact labels", () => {
    expect(ACCOUNT_SLOTS_I18N_KEYS.length).toBeGreaterThan(15);
    expect(API_TOKENS_I18N_KEYS.length).toBeGreaterThan(20);
    expect(ARTIFACT_SHARE_I18N_KEYS.length).toBeGreaterThan(30);
    expect(isShareableArtifactKind("html_report")).toBe(true);
    expect(isShareableArtifactKind("patch")).toBe(false);
    expect(scopeI18nKey("write:approvals")).toBe("apiTokenScope_write_approvals");
    expect(computeCoolingMinutes(1_000 + 125_000, 1_000)).toBe(3);
    expect(computeCoolingMinutes(1_000, 2_000)).toBeNull();
    expect(slotStatusTone("ready")).toBe("ok");
    expect(slotStatusTone("cooling")).toBe("warn");
    expect(slotStatusTone("disabled")).toBe("muted");
    expect(formatWorkerAgentSlotLabel("Codex", "plus-b")).toBe("Codex @ plus-b");
    expect(formatWorkerAgentSlotLabel("Codex", "default")).toBe("Codex");
    expect(formatWorkerAgentSlotLabel("Codex", null)).toBe("Codex");
    expect(isAllowedDeviceAuthUrl("https://auth.openai.com/codex/device")).toBe(true);
    expect(isAllowedDeviceAuthUrl("https://chatgpt.com/codex/device")).toBe(true);
    expect(isAllowedDeviceAuthUrl("https://evil.example/codex/device")).toBe(false);
    expect(isAllowedDeviceAuthUrl("http://auth.openai.com/codex/device")).toBe(false);
    expect(slotSummaryStatusKey({ enabled: false, needsSignIn: false, authStatus: "ready" })).toBe("acctStatus_disabled");
    expect(slotSummaryStatusKey({ enabled: true, needsSignIn: true, authStatus: "unauthenticated" })).toBe("acctStatus_needsSignIn");
    expect(slotSummaryStatusKey({ enabled: true, needsSignIn: false, authStatus: "unauthenticated" })).toBe("acctStatus_unauthenticated");
    expect(slotSummaryStatusKey({ enabled: true, needsSignIn: false, authStatus: "ready" })).toBeNull();
    expect("default" in STRINGS).toBe(false);
  });
});

describe("modern web UI P0 invariants (Top Layer, Dialog light-dismiss, IME Enter, CSS custom properties)", () => {
  it("uses in-app prompts across all shipped modules and sans-serif Chinese UI labels", async () => {
    for (const script of SCRIPTS) {
      expect(await asset(script), script).not.toMatch(/\bwindow\s*\??\.\s*(?:confirm|alert)\s*\(/);
    }
    for (const file of ["workspace.css", "feedback.css"]) {
      expect(await asset(file)).toMatch(/--mono:[^;}]*"PingFang SC",\s*"Microsoft YaHei",\s*monospace/);
    }
    expect(await asset("workspace.css")).toMatch(/\.section-title\s*\{[^}]*font:[^;]*var\(--font\)/);
  });

  it("promotes #toast via manual Popover and keeps a non-inert live announcer inside #dialog", async () => {
    const html = await asset("workspace.html");
    expect(html).toMatch(/<div[^>]*id="toast"[^>]*popover="manual"[^>]*>/);
    expect(html).toMatch(/<dialog[^>]*id="dialog"[^>]*>[\s\S]*id="dialog-announcer"[^>]*role="status"[^>]*aria-live="polite"[\s\S]*<\/dialog>/);
  });

  it("defines every referenced CSS custom property, contains dialog scroll, and consolidates reduced-motion", async () => {
    const css = await asset("workspace.css");
    const defined = new Set([...css.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)].map((m) => m[1]!));
    const referenced = new Set([...css.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)].map((m) => m[1]!));
    const missing = [...referenced].filter((name) => !defined.has(name));
    expect(missing).toEqual([]);

    const reducedMotionBlocks = [...css.matchAll(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/g)];
    expect(reducedMotionBlocks).toHaveLength(1);
    expect(css).not.toMatch(/transition-duration:\s*\.001ms\s*!important/);
    expect(css).toMatch(/dialog\s*\{[^}]*overscroll-behavior:\s*contain/);
    expect(css).toMatch(/\.toast\s*\{[^}]*inset:\s*auto/);
  });

  it("guards Enter during active IME composition, keyCode 229, and Safari's post-compositionend window", () => {
    expect(isImeComposing({ isComposing: true, timeStamp: 100 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 229, timeStamp: 100 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13, timeStamp: 220 }, 200)).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13, timeStamp: 260 }, 200)).toBe(false);
    // Synthetic events with timeStamp 0 must not be blocked when no composition has ended yet.
    expect(isImeComposing({ isComposing: false, keyCode: 13, timeStamp: 0 })).toBe(false);
  });

  it("checks outside-bounds pointer coordinates and model draft changes accurately", () => {
    const rect = { left: 100, right: 500, top: 80, bottom: 400 };
    expect(isPointOutsideRect({ clientX: 250, clientY: 200 }, rect)).toBe(false);
    expect(isPointOutsideRect({ clientX: 100, clientY: 80 }, rect)).toBe(false);
    expect(isPointOutsideRect({ clientX: 99, clientY: 200 }, rect)).toBe(true);
    expect(isPointOutsideRect({ clientX: 250, clientY: 401 }, rect)).toBe(true);

    const base = {
      provider: "openai",
      modelId: "gpt-5",
      baseUrl: "",
      apiKey: "",
      thinkingJson: "",
      thinkingLevel: "medium",
      customModel: false,
    };
    const snap = serializeModelDraft(base);
    expect(hasModelDraftChanges(snap, { ...base })).toBe(false);
    expect(hasModelDraftChanges(snap, { ...base, apiKey: "sk-test" })).toBe(true);
    expect(hasModelDraftChanges(snap, { ...base, thinkingLevel: "high" })).toBe(true);
  });

  it("tracks dirty skill drafts in checkpoint modal and keeps workspace.js free of single-phase dialog click-dismiss", async () => {
    const ck = createCheckpointModal({
      request: async () => ({ status: 200, data: { workerId: "w-1" } }),
      uuid: () => "id-1",
      toast: () => {},
      bump: () => {},
      fillContinuation: () => {},
      refreshWorkspace: async () => {},
      openSkillCatalog: () => {},
    });
    ck.open("w-1", "t-1");
    expect(ck.hasUnsavedChanges()).toBe(false);

    ck.openSkillOffer({
      workerId: "w-1",
      deviceId: "dev-1",
      repoId: "repo-1",
      slug: "ime-guard",
      name: "IME Guard",
      description: "Prevent premature Enter submit",
      markdown: "---\nname: ime-guard\n---\n",
    });
    expect(ck.hasUnsavedChanges()).toBe(true);
    ck.discardUnsavedChanges();
    expect(ck.hasUnsavedChanges()).toBe(false);

    const cp = createControlPlane({
      request: async () => ({ status: 200, data: { notes: [], repos: [], schedules: [], watches: [] } }),
      uuid: () => "id-2",
      toast: () => {},
      bump: () => {},
      getMachines: () => [],
      openThread: () => {},
      openPrDiagnosis: () => {},
      refreshWorkspace: async () => {},
      serverNow: () => Date.now(),
    });
    cp.open("worktrees");
    expect(cp.hasUnsavedChanges()).toBe(false);
    expect(cp.isSubmodalOpen()).toBe(false);
    expect(cp.isBusy()).toBe(false);

    const ws = await asset("workspace.js");
    expect(ws).not.toMatch(/\$\('#dialog'\)\.addEventListener\('click'/);
    expect(ws).toContain("syncDialogDismissPolicy");
    expect(ws).toContain("syncToastTopLayer");
    expect(ws).toContain("#dialog-announcer");
  });
});

describe("modern web UI P1 enhancements (ARIA roving tabs, mobile 16px & 44px targets, webauthn autofill, forced-colors)", () => {
  it("cycles WAI-ARIA roving tabindex items across ArrowRight, ArrowLeft, Home, and End", () => {
    expect(CONTROL_PLANE_TABS).toEqual(["memory", "roles", "projects", "profiles", "recipes", "schedules", "telemetry", "skills", "worktrees", "ops"]);
    expect(nextRovingItem(CONTROL_PLANE_TABS, "memory", "ArrowRight")).toBe("roles");
    expect(nextRovingItem(CONTROL_PLANE_TABS, "roles", "ArrowRight")).toBe("projects");
    expect(nextRovingItem(CONTROL_PLANE_TABS, "projects", "ArrowRight")).toBe("profiles");
    expect(nextRovingItem(CONTROL_PLANE_TABS, "profiles", "ArrowRight")).toBe("recipes");
    expect(nextRovingItem(CONTROL_PLANE_TABS, "recipes", "ArrowRight")).toBe("schedules");
    expect(nextRovingItem(CONTROL_PLANE_TABS, "memory", "ArrowLeft")).toBe("ops");
    expect(nextRovingItem(CONTROL_PLANE_TABS, "ops", "ArrowRight")).toBe("memory");
    expect(nextRovingItem(CONTROL_PLANE_TABS, "skills", "Home")).toBe("memory");
    expect(nextRovingItem(CONTROL_PLANE_TABS, "memory", "End")).toBe("ops");
    expect(nextRovingItem(CONTROL_PLANE_TABS, "memory", "Tab")).toBeNull();
  });

  it("wires ARIA tabpanel/aria-controls in control-plane & search-palette and viewport resize on model-picker", async () => {
    const acctViewSource = await asset("account-slots-view.js");
    expect(acctViewSource).toContain("acct-prereq-hint");
    const apiTokViewSource = await asset("api-tokens-view.js");
    expect(apiTokViewSource).toContain("apiTokensCopyFailed");
    expect(apiTokViewSource).toContain("badge api-token-status");
    const wsSource = await asset("workspace.js");
    expect(wsSource).toContain("toast(t('apiTokensCopyFailed'))");
    expect(wsSource).toContain("state.apiTokenBusy");
    expect(acctViewSource).toContain("duplicate_account");
    expect(acctViewSource).toContain("account-disable-ask");
    expect(acctViewSource).toContain("parkedWorkers");
    const acctCtrlSource = await asset("account-slots-controller.js");
    expect(acctCtrlSource).not.toMatch(/\bsetTimeout\b|\bsetInterval\b/);
    const cpSource = await asset("control-plane.js");
    expect(cpSource).toContain("role: 'tabpanel'");
    expect(cpSource).toContain("'aria-controls': `cp-panel-${id}`");
    expect(cpSource).toContain("'aria-labelledby': `cp-tab-${cp.tab}`");

    const spSource = await asset("search-palette.js");
    expect(spSource).toContain("'aria-controls': 'search-palette-results'");
    expect(spSource).toContain("nextRovingItem(SEARCH_PALETTE_SCOPES");

    const mpSource = await asset("model-picker.js");
    expect(mpSource).toContain("visualViewport");
    expect(mpSource).toContain("addEventListener('resize', positionPanel)");
  });

  it("enforces mobile >=16px inputs, 44px touch targets, select:focus-visible, :user-invalid, and forced-colors in CSS & login page", async () => {
    const css = await asset("workspace.css");
    expect(css).toContain("color-scheme: dark;");
    expect(css).toContain("select:focus-visible");
    expect(css).toContain("input:user-invalid");
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toContain("content-visibility: auto");
    expect(css).toMatch(/\.icon-button\s*\{\s*min-width:\s*44px;\s*min-height:\s*44px;/);
    expect(css).not.toContain(".directory-form input:focus");

    const loginHtml = await loginPage().text();
    expect(loginHtml).toContain('autocomplete="current-password webauthn"');
    expect(loginHtml).toContain('name="color-scheme" content="dark"');
    expect(loginHtml).toContain("viewport-fit=cover");
    expect(loginHtml).toContain("input:user-invalid");
    expect(loginHtml).toContain("min-height:44px");
    expect(loginHtml).toContain("accent-color:var(--green)");
    expect(loginHtml).toContain("text-wrap:balance");
  });

  it("applies P2 Top Layer @starting-style transitions, tabular-nums, field-sizing, and aria-pressed filter toggles", async () => {
    const css = await asset("workspace.css");
    expect(css).toContain("accent-color: var(--green);");
    expect(css).toContain("@starting-style");
    expect(css).toContain("allow-discrete");
    expect(css).toContain("font-variant-numeric: tabular-nums");
    expect(css).toContain("text-wrap: balance");
    expect(css).toContain("text-wrap: pretty");
    expect(css).toContain("@supports (field-sizing: content)");

    const tmSource = await asset("telemetry.js");
    expect(tmSource).toContain("'aria-pressed': String(tm.days === opt.days)");
    expect(tmSource).toContain("'aria-pressed': String(tm.mode === 'steward_usd')");

    const wtSource = await asset("worktree-audit.js");
    expect(wtSource).toContain("'aria-pressed': String(wt.staleDays === opt.days)");
    expect(wtSource).toContain("'aria-pressed': String(wt.category === cat)");

    const cpSource = await asset("control-plane.js");
    expect(cpSource).toContain("'aria-pressed': String(cp.memory.layer === layer)");
  });
});

describe("conversable sub-topics helpers (ADR-0009)", () => {
  it("guards bare /btw from submitting as a normal chat message while allowing valid questions", () => {
    expect(isSideAskInput("/btw")).toBe(true);
    expect(isSideAskInput("  /BTW   ")).toBe(true);
    expect(isSideAskInput("/btw what is the goal?")).toBe(true);
    expect(isSideAskInput("/btwnope")).toBe(false);
    expect(extractSideAskQuestion("/btw")).toBe("");
    expect(extractSideAskQuestion(" /btw   ")).toBe("");
    expect(extractSideAskQuestion("/btw check status")).toBe("check status");
    expect(extractSideAskQuestion("hello")).toBeNull();
    expect(canSubmitComposerText("")).toBe(false);
    expect(canSubmitComposerText("/btw")).toBe(false);
    expect(canSubmitComposerText("  /btw   ")).toBe(false);
    expect(canSubmitComposerText("/btw remind me")).toBe(true);
    expect(canSubmitComposerText("regular message")).toBe(true);
  });

  it("filters focused Home messages, deduplicates paged merges, and orders sidebar worker rows", () => {
    expect(pageKeyFor(null, "focused")).toBe("home:focused");
    expect(pageKeyFor("t_1", "focused")).toBe("thread:t_1");
    const msgs = [
      { id: "m1", at: 10, threadId: "t_1", surfaceScope: "thread", text: "subtopic" },
      { id: "m2", at: 20, threadId: "t_1", surfaceScope: "both", text: "report" },
      { id: "m3", at: 30, threadId: null, surfaceScope: "both", text: "home" },
    ];
    expect(messagesFor(msgs, null, "focused").map((m: { id: string }) => m.id)).toEqual(["m2", "m3"]);
    expect(messagesFor(msgs, null, "all").map((m: { id: string }) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(messagesFor(msgs, "t_1", "focused").map((m: { id: string }) => m.id)).toEqual(["m1", "m2"]);
    expect(mergeMessages([{ id: "m1", at: 10, v: 1 }], [{ id: "m1", at: 10, v: 2 }, { id: "m2", at: 20, v: 1 }])).toEqual([
      { id: "m1", at: 10, v: 2 },
      { id: "m2", at: 20, v: 1 },
    ]);
    expect(
      orderThreadWorkers([
        { id: "w_idle", state: "idle", gateStatus: "none", createdAt: 30 },
        { id: "w_gate", state: "idle", gateStatus: "escalated", createdAt: 10 },
        { id: "w_run", state: "running", gateStatus: "none", createdAt: 20 },
      ]).map((w) => w.id),
    ).toEqual(["w_run", "w_gate", "w_idle"]);
    expect(
      availableReposForPicker([
        { name: "m1", revoked: false, repoPolicies: [{ repoId: "r1", name: "otto" }] },
        { name: "m2", revoked: true, repoPolicies: [{ repoId: "r2", name: "revoked" }] },
      ]),
    ).toEqual([{ repoId: "r1", name: "otto", machine: "m1" }]);
  });

  it("refreshes stale/reconnected scope pages, resets cursors on non-overlapping heads, and rejects delayed stale responses (M6)", async () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    const threadPages = new Map();
    const state: {
      snapshot: { messages: unknown[] };
      selected: string | null;
      homeMode: string;
      historySlice: null;
      threadPages: Map<string, unknown>;
      pagesRev: number;
    } = { snapshot: { messages: [] }, selected: "t_1", homeMode: "focused", historySlice: null, threadPages, pagesRev: 0 };
    const feedNode = { scrollHeight: 400, scrollTop: 100 };
    const queue: Array<Promise<{ status: number; data: unknown }>> = [];
    const requestedPaths: string[] = [];
    const pager = createScopePager({
      state,
      request: (path: string) => {
        requestedPaths.push(path);
        const next = queue.shift();
        if (!next) throw new Error(`Unexpected request: ${path}`);
        return next;
      },
      renderFeed: () => {},
      clearFeedCache: () => {},
      getFeedNode: () => feedNode,
    });

    // 1. Overlapping head refresh preserves cached older history & cursor.
    queue.push(Promise.resolve({ status: 200, data: { messages: [{ id: "m2", at: 20 }, { id: "m3", at: 30 }], hasOlder: true, nextCursor: "20:m2" } }));
    await pager.ensureScopePage(false);
    expect(pager.getScopePage().messages.map((m: { id: string }) => m.id)).toEqual(["m2", "m3"]);

    queue.push(Promise.resolve({ status: 200, data: { messages: [{ id: "m1", at: 10 }], hasOlder: true, nextCursor: "10:m1" } }));
    await pager.loadOlderMessages();
    expect(pager.getScopePage().messages.map((m: { id: string }) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(pager.getScopePage().nextCursor).toBe("10:m1");

    // Reconnect / cross-scope traffic marks stale; overlapping forced refresh merges [m4] without wiping [m1..m3].
    pager.markAllScopesStale();
    expect(pager.getScopePage().dirty).toBe(true);
    queue.push(Promise.resolve({ status: 200, data: { messages: [{ id: "m3", at: 30 }, { id: "m4", at: 40 }], hasOlder: true, nextCursor: "30:m3" } }));
    await pager.ensureScopePage(false);
    expect(pager.getScopePage().messages.map((m: { id: string }) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(pager.getScopePage().nextCursor).toBe("10:m1");
    expect(pager.getScopePage().dirty).toBe(false);

    // 2. Non-overlapping head refresh resets window & nextCursor AND discards an in-flight delayed loadOlderMessages response.
    const delayedOlder = deferred<{ status: number; data: unknown }>();
    queue.push(delayedOlder.promise);
    const olderPromise = pager.loadOlderMessages();

    // Before older chunk returns, head jumps ahead with zero overlap [m90, m91] -> cursor resets & epoch increments.
    queue.push(Promise.resolve({ status: 200, data: { messages: [{ id: "m90", at: 900 }, { id: "m91", at: 910 }], hasOlder: true, nextCursor: "900:m90" } }));
    await pager.ensureScopePage(true);
    expect(pager.getScopePage().messages.map((m: { id: string }) => m.id)).toEqual(["m90", "m91"]);
    expect(pager.getScopePage().nextCursor).toBe("900:m90");

    // Now the delayed older response arrives for the old epoch — must be ignored cleanly.
    delayedOlder.resolve({ status: 200, data: { messages: [{ id: "m0", at: 5 }], hasOlder: false, nextCursor: null } });
    await olderPromise;
    expect(pager.getScopePage().messages.map((m: { id: string }) => m.id)).toEqual(["m90", "m91"]);
    expect(pager.getScopePage().nextCursor).toBe("900:m90");

    // 3. Delayed head response returning AFTER a forced reconnect head refresh is discarded via headSeq.
    state.selected = null;
    state.homeMode = "all";
    const delayedHead1 = deferred<{ status: number; data: unknown }>();
    const delayedHead2 = deferred<{ status: number; data: unknown }>();
    queue.push(delayedHead1.promise, delayedHead2.promise);
    const p1 = pager.ensureScopePage(false);
    const p2 = pager.ensureScopePage(true);
    delayedHead2.resolve({ status: 200, data: { messages: [{ id: "fresh_1", at: 100 }], hasOlder: false, nextCursor: null } });
    await p2;
    delayedHead1.resolve({ status: 200, data: { messages: [{ id: "stale_1", at: 50 }], hasOlder: true, nextCursor: "50:stale_1" } });
    await p1;
    expect(pager.getScopePage("home:all").messages.map((m: { id: string }) => m.id)).toEqual(["fresh_1"]);
    expect(pager.getScopePage("home:all").hasOlder).toBe(false);
    expect(requestedPaths.length).toBe(7);
  });
});

describe("ADR-0012 Stage 3 managed role skills UI helpers", () => {
  it("estimates Role skills index characters accurately against server renderer, passes skills on timelineEntry, and keeps CONTROL_PLANE_TABS at 10", async () => {
    expect(CONTROL_PLANE_TABS).toHaveLength(10);
    expect(CONTROL_PLANE_TABS).toContain("recipes");
    expect(CONTROL_PLANE_TABS).toContain("skills");
    expect(estimateRoleSkillIndexChars([], [])).toBe(0);
    const sampleBindings = [
      { skillId: "skl_1", attachMode: "always_worker", priority: 10 },
      { skillId: "skl_2", attachMode: "on_demand", priority: 20 },
    ];
    const sampleSkills = [
      { skillId: "skl_1", slug: "sec-audit", description: "Check auth and SQL boundaries", updatedAt: 1000 },
      { skillId: "skl_2", slug: "perf-check", description: "Check hot queries and loops", updatedAt: 1000 },
    ];
    const est = estimateRoleSkillIndexChars(sampleBindings, sampleSkills);
    const stubLedger = {
      roleSkills: {
        forRole: () =>
          sampleBindings.map((b) => {
            const s = sampleSkills.find((x) => x.skillId === b.skillId)!;
            return { ...b, slug: s.slug, description: s.description, updatedAt: s.updatedAt };
          }),
      },
    } as unknown as Parameters<typeof renderRoleSkillsIndexSection>[0];
    const serverBody = renderRoleSkillsIndexSection(stubLedger, {
      roleId: "role_est",
      status: "active",
    } as Parameters<typeof renderRoleSkillsIndexSection>[1]);
    expect(serverBody).toBeTruthy();
    const wrappedLen = `<${ROLE_SKILLS_INDEX_SECTION}>\n${serverBody}\n</${ROLE_SKILLS_INDEX_SECTION}>`.length;
    expect(est).toBe(wrappedLen);

    const { timelineEntry } = await import("../ui/thread-frames.js");
    const entry = timelineEntry({
      id: "tl_1",
      kind: "dispatch",
      text: "Started worker",
      at: 1000,
      skills: [{ slug: "sec-audit", sha256: "abcdef123456" }],
    });
    expect(entry.skills).toEqual([{ slug: "sec-audit", sha256: "abcdef123456" }]);
  });
});

describe("ADR-0013 Stage 4 fan-out & Role brakes UI helpers", () => {
  it("reconciles draftRequestedCommittees against bare roleId busyScopes and grace expiry (M2)", () => {
    const reqs = new Map([
      ["cmt_1", { roleId: "role_a", requestedAt: 1000, sawBusy: false }],
    ]);
    const committees = [{ committeeId: "cmt_1", canDraftPlan: true, pendingPlanSuggestionId: null, pendingPlanRoleId: "role_a" }];

    // 1. Server emits bare roleId in busyScopes -> marks sawBusy=true and holds lock even past 30s.
    const r1 = reconcileDraftRequestedCommittees(reqs, committees, ["role_a"], [], 1000 + DRAFT_PLAN_GRACE_MS + 5000);
    expect(r1.changed).toBe(false);
    expect(r1.nextDelayMs).toBeNull();
    expect(reqs.get("cmt_1")?.sawBusy).toBe(true);

    // 2. Role finishes drafting without creating a suggestion -> clears lock immediately.
    const r2 = reconcileDraftRequestedCommittees(reqs, committees, [], [], 1000 + DRAFT_PLAN_GRACE_MS + 6000);
    expect(r2.changed).toBe(true);
    expect(reqs.has("cmt_1")).toBe(false);

    // 3. Role never went busy -> returns remaining timer delay until 30s grace expires, then clears.
    const reqs2 = new Map([["cmt_2", { roleId: "role_b", requestedAt: 5000, sawBusy: false }]]);
    const c2 = [{ committeeId: "cmt_2", canDraftPlan: true, pendingPlanSuggestionId: null, pendingPlanRoleId: "role_b" }];
    const r3 = reconcileDraftRequestedCommittees(reqs2, c2, [], [], 15000);
    expect(r3.changed).toBe(false);
    expect(r3.nextDelayMs).toBe(20000);
    const r4 = reconcileDraftRequestedCommittees(reqs2, c2, [], [], 5000 + DRAFT_PLAN_GRACE_MS);
    expect(r4.changed).toBe(true);
    expect(reqs2.has("cmt_2")).toBe(false);

    // 4. Switching away to another Thread/Role view (committee absent from current list) must NOT
    // clear the lock at 30s while the owning Role is still busy in busyScopes.
    const reqsAway = new Map([["cmt_away", { roleId: "role_away", requestedAt: 1000, sawBusy: false }]]);
    const rAwayBusy = reconcileDraftRequestedCommittees(
      reqsAway,
      [],
      ["role_away"],
      [],
      1000 + DRAFT_PLAN_GRACE_MS + 10_000,
    );
    expect(rAwayBusy.changed).toBe(false);
    expect(rAwayBusy.nextDelayMs).toBeNull();
    expect(reqsAway.has("cmt_away")).toBe(true);
    expect(reqsAway.get("cmt_away")?.sawBusy).toBe(true);
    const rAwayDone = reconcileDraftRequestedCommittees(
      reqsAway,
      [],
      [],
      [],
      1000 + DRAFT_PLAN_GRACE_MS + 11_000,
    );
    expect(rAwayDone.changed).toBe(true);
    expect(reqsAway.has("cmt_away")).toBe(false);

    // S7: All LaunchPlanErrorCodes, skill refusal codes, and cancel errors localize in English without leaking Chinese.
    const prevLoc = getLocale();
    try {
      setLocale("en");
      for (const code of [
        "invalid_plan",
        "committee_not_found",
        "committee_thread_mismatch",
        "committee_repo_mismatch",
        "finding_not_found",
        "thread_not_found",
        "thread_archived",
        "thread_owner_mismatch",
        "repo_out_of_scope",
        "repo_not_found",
        "skill_invalid",
        "role_required",
        "dispatch_refused",
        "dispatch_unavailable",
        "invalid_skill_slug",
        "skill_not_found",
        "skill_not_bound",
        "skill_role_only",
        "skill_limit_exceeded",
        "member_limit_exceeded",
        "write_disallowed_in_auto_turn",
      ]) {
        const msg = launchPlanErrorMessage(code, "中文兜底");
        expect(msg).not.toBe("中文兜底");
        expect(/[\u4e00-\u9fff]/.test(msg)).toBe(false);
      }
      expect(/[\u4e00-\u9fff]/.test(cancelFanoutErrorMessage("not_found"))).toBe(false);
      expect(/[\u4e00-\u9fff]/.test(cancelFanoutErrorMessage("invalid_target"))).toBe(false);
    } finally {
      setLocale(prevLoc);
    }
  });

  it("formats suggestion drift changes for skills and per-leg targets (UX-3)", () => {
    const prevLoc = getLocale();
    try {
      setLocale("en");
      expect(formatSuggestionChange({ kind: "skill", scope: "leg", legId: "l1", slug: "sec", from: "a".repeat(64), to: "b".repeat(64) }))
        .toBe("Leg l1 · Skill sec: aaaaaaa → bbbbbbb");
      expect(formatSuggestionChange({ slug: "perf", from: null, to: "c".repeat(64) })).toBe("Skill perf added (ccccccc)");
      expect(formatSuggestionChange({ slug: "old", from: "d".repeat(64), to: null })).toBe("Skill old removed");
      expect(formatSuggestionChange({ kind: "target", scope: "leg", legId: "l2", field: "deviceId", from: "dev_b", to: "dev_a", fromLabel: "mac-b", toLabel: "mac-a" }))
        .toBe("Leg l2 · Machine: mac-b → mac-a");
      expect(formatSuggestionChange({ kind: "target", scope: "architect", field: "deviceId", from: "x", to: "y" }))
        .toBe("Blueprint · Machine: x → y");
      setLocale("zh");
      expect(formatSuggestionChange({ slug: "old", from: "d".repeat(64), to: null })).toBe("移除技能 old");
    } finally {
      setLocale(prevLoc);
    }
  });

  it("builds write-group stop confirmation and post-stop toast with interrupted counts (UX-4)", () => {
    const prevLoc = getLocale();
    try {
      setLocale("en");
      const confirmText = stopWriteGroupConfirmText({
        groupId: "pgrp_1",
        members: [
          { memberId: "leg-1", state: "running" },
          { memberId: "leg-2", state: "starting" },
          { memberId: "leg-3", state: "idle" },
        ],
      });
      expect(confirmText).toContain("2 running member");
      expect(confirmText).toContain("worktrees");
      expect(fanoutStoppedToastText({ ok: true, kind: "cancelled", interruptedWorkerIds: ["w1", "w2", "w3"] })).toContain("3");
      expect(fanoutStoppedToastText({ ok: true, kind: "already_terminal" })).toBe(t("fanoutAlreadyTerminalToast"));
      setLocale("zh");
      expect(stopWriteGroupConfirmText({ members: [{ state: "running" }] })).toContain("1 名");
    } finally {
      setLocale(prevLoc);
    }
  });

  it("separates council eligibility and incomplete outcomes in both locales", () => {
    const prev = getLocale();
    try {
      for (const lang of ["en","zh"] as const) {
        setLocale(lang);
        const keys = ["pending","absent","failed","returned","incomparable","rejected","degraded","verified","unknown"];
        expect(new Set(keys.map(k => councilStatus(k))).size).toBe(keys.length);
      }
    } finally { setLocale(prev); }
  });

  it("groups findings strictly by severity order and validates autoFanout / maxConcurrentWorkers", () => {
    const grouped = groupFindingsBySeverity([
      { severity: "info", title: "Note" },
      { severity: "blocker", title: "Critical" },
      { severity: "high", title: "Risk" },
      { severity: "blocker", title: "Critical 2" },
    ]);
    expect(grouped.map((g) => g.severity)).toEqual(["blocker", "high", "info"]);
    expect(grouped[0]!.items).toHaveLength(2);

    const okBlank = validateRoleDraft({
      roleId: "role_f1",
      slug: "f1",
      name: "Fanout Role",
      soulText: "Charter",
      autoFanout: true,
      maxConcurrentWorkers: "",
    });
    expect(okBlank.ok).toBe(true);
    if (okBlank.ok && okBlank.payload) {
      expect(okBlank.payload.autoFanout).toBe(true);
      expect(okBlank.payload.maxConcurrentWorkers).toBeNull();
    }

    const okBounded = validateRoleDraft({
      roleId: "role_f1",
      slug: "f1",
      name: "Fanout Role",
      soulText: "Charter",
      autoFanout: false,
      maxConcurrentWorkers: "6",
    });
    expect(okBounded.ok).toBe(true);
    if (okBounded.ok && okBounded.payload) {
      expect(okBounded.payload.maxConcurrentWorkers).toBe(6);
    }

    const badCap = validateRoleDraft({
      roleId: "role_f1",
      slug: "f1",
      name: "Fanout Role",
      soulText: "Charter",
      maxConcurrentWorkers: "65",
    });
    expect(badCap.ok).toBe(false);
  });
});

describe("ADR-0017 UI artifact-frame postMessage validation and zero-auto-submit controller", () => {
  it("ignores forged event.source, unknown options, mismatched artifactId, and >2 KiB UTF-8 notes; never calls /app/api/actions", async () => {
    const {
      createArtifactFrameController,
      validateArtifactFrameMessage,
    } = await import("../ui/artifact-frame.js");

    const realWin = { tag: "real-iframe" };
    const forgedWin = { tag: "other-iframe" };
    const allowed = new Set(["opt_a", "opt_b"]);

    // Forged event.source rejected
    expect(
      validateArtifactFrameMessage({
        eventSource: forgedWin,
        expectedContentWindow: realWin,
        data: { type: "otto:artifact-choice", artifactId: "art_01UI0001", optionId: "opt_a" },
        expectedArtifactId: "art_01UI0001",
        allowedOptionIds: allowed,
      }),
    ).toEqual({ ok: false, reason: "source_mismatch" });

    // Unknown optionId rejected
    expect(
      validateArtifactFrameMessage({
        eventSource: realWin,
        expectedContentWindow: realWin,
        data: { type: "otto:artifact-choice", artifactId: "art_01UI0001", optionId: "opt_forged" },
        expectedArtifactId: "art_01UI0001",
        allowedOptionIds: allowed,
      }),
    ).toEqual({ ok: false, reason: "unknown_option" });

    // Oversized UTF-8 CJK notes (> 2048 B) rejected
    expect(
      validateArtifactFrameMessage({
        eventSource: realWin,
        expectedContentWindow: realWin,
        data: {
          type: "otto:artifact-annotations",
          artifactId: "art_01UI0001",
          notes: [
            { selectorSummary: "div#a", comment: "汉".repeat(350) },
            { selectorSummary: "div#b", comment: "字".repeat(350) },
          ],
        },
        expectedArtifactId: "art_01UI0001",
        allowedOptionIds: allowed,
      }),
    ).toEqual({ ok: false, reason: "annotations_too_large" });

    // Controller updates local pre-selection & draft notes ONLY — never posts /app/api/actions.
    const calls: string[] = [];
    const uiState = {
      artifactFrameUrls: new Map(),
      artifactFrameRev: 0,
      cardSelections: new Map(),
      cardAnnotations: new Map(),
      openCardFrames: new Set(),
    };
    const ctrl = createArtifactFrameController({
      request: async (path: string) => {
        calls.push(path);
        return { status: 200, data: { artifactId: "art_01UI0001", url: "https://example.com/artifact-frame/art_01UI0001?exp=9999999999999&sig=" + "a".repeat(64), expiresAt: Date.now() + 600_000 } };
      },
      state: uiState,
      t: (k: string) => k,
      onFrameStateChange: () => {},
    });

    const fakeIframe = { contentWindow: realWin, isConnected: true };
    ctrl.registerDecisionIframe(fakeIframe, "card_1", {
      artifactId: "art_01UI0001",
      options: [
        { id: "opt_a", label: "A", action: "ask:q_1:0" },
        { id: "opt_b", label: "B", action: "ask:q_1:1" },
      ],
    });

    // Forged message from another window is ignored.
    expect(
      ctrl.handleWindowMessage({
        source: forgedWin,
        data: { type: "otto:artifact-choice", artifactId: "art_01UI0001", optionId: "opt_b" },
      }),
    ).toBeNull();
    expect(uiState.cardSelections.get("card_1")).toBeUndefined();

    // Valid choice & annotation update state only, with ZERO network calls.
    expect(
      ctrl.handleWindowMessage({
        source: realWin,
        data: { type: "otto:artifact-choice", artifactId: "art_01UI0001", optionId: "opt_b" },
      }),
    ).toMatchObject({ ok: true, kind: "choice", optionId: "opt_b" });
    expect(
      ctrl.handleWindowMessage({
        source: realWin,
        data: {
          type: "otto:artifact-annotations",
          artifactId: "art_01UI0001",
          notes: [{ selectorSummary: "button#opt_b", comment: "Keep sidebar compact" }],
        },
      }),
    ).toMatchObject({ ok: true, kind: "annotations", formattedNote: "- [button#opt_b] Keep sidebar compact" });

    expect(uiState.cardSelections.get("card_1")).toBe("opt_b");
    expect(uiState.cardAnnotations.get("card_1")).toBe("- [button#opt_b] Keep sidebar compact");
    expect(calls).toEqual([]); // Selecting inside frame NEVER submits /app/api/actions!

    // Signed URL fetch uses /app/api/artifacts/:id/frame-url and caches while fresh.
    const loaded = await ctrl.ensureArtifactFrameUrl("art_01UI0001");
    expect(loaded?.url).toContain("/artifact-frame/art_01UI0001");
    expect(calls).toEqual(["/app/api/artifacts/art_01UI0001/frame-url"]);
    await ctrl.ensureArtifactFrameUrl("art_01UI0001");
    expect(calls).toHaveLength(1);
    await ctrl.ensureArtifactFrameUrl("art_01UI0001", { force: true });
    expect(calls).toHaveLength(2);
  });

  function stubDom() {
    type StubEl = {
      tag: string;
      props: Record<string, unknown>;
      children: unknown[];
      dataset: Record<string, string>;
      listeners: Record<string, (...args: unknown[]) => unknown>;
      focus: () => void;
      setAttribute: (k: string, v: string) => void;
      append: (...args: unknown[]) => void;
      addEventListener: (type: string, fn: (...args: unknown[]) => unknown) => void;
    };
    const makeEl = (tag: string): StubEl => {
      const el: StubEl = {
        tag,
        props: {},
        children: [],
        dataset: {},
        listeners: {},
        focus() { doc.activeElement = el; },
        setAttribute(k, v) { el.props[k] = v; },
        append(...args) { el.children.push(...args); },
        addEventListener(type, fn) { el.listeners[type] = fn; },
      };
      return el;
    };
    const origDoc = (globalThis as { document?: unknown }).document;
    const doc = {
      activeElement: null as StubEl | null,
      createElement: (tag: string) => makeEl(tag),
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (text: string) => String(text),
    };
    const walk = (node: unknown, out: StubEl[] = []): StubEl[] => {
      if (node && typeof node === "object" && "tag" in node) {
        const el = node as StubEl;
        out.push(el);
        for (const ch of el.children) walk(ch, out);
      } else if (Array.isArray(node)) {
        for (const ch of node) walk(ch, out);
      }
      return out;
    };
    (globalThis as { document: unknown }).document = doc;
    return { walk, doc, restore: () => { (globalThis as { document?: unknown }).document = origDoc; } };
  }

  it("keeps report sources distinct and groups only blueprints, newest first with stable ties", async () => {
    const { groupThreadArtifacts, artifactDisplayName } = await import("../ui/thread-artifacts-view.js");
    const prev = getLocale();
    const report = (id: string, createdAt: number, blueprintSource?: string) => ({
      id, kind: "blueprint", createdAt, metadata: { blueprintSource },
    });
    try {
      const kinds = [report("a", 2, "architect"), report("b", 1, "research"), report("c", 3), { kind: "diagnosis" }];
      setLocale("en");
      expect(kinds.map(artifactDisplayName)).toEqual(["Blueprint", "Research report", "Research & design", "Diagnosis"]);
      setLocale("zh");
      expect(kinds.map(artifactDisplayName)).toEqual(["架构蓝图", "调研报告", "调研与设计报告", "诊断报告"]);
      const list = [...kinds.slice(0, 3), report("d", 4, "research"), report("e", 4, "research"), report("f", 2, "research")];
      const groups = groupThreadArtifacts(list);
      expect(groups).toHaveLength(3);
      expect(groups[1]).toMatchObject({ latest: { id: "e" }, history: [{ id: "d" }, { id: "f" }, { id: "b" }] });
      for (const kind of ["patch", "diagnosis", "review_verdict", "html_decision", "html_report"]) {
        expect(groupThreadArtifacts([{ kind, id: "one" }, { kind, id: "two" }])).toHaveLength(2);
      }
    } finally { setLocale(prev); }
  });

  it("retains separate current and previous previews through collapse and redraw, scoped to one thread", async () => {
    const { walk, restore } = stubDom();
    try {
      const { threadArtifactsSection } = await import("../ui/thread-artifacts-view.js");
      const expanded = new Set<string>();
      const artifacts = new Map();
      const list = ["old", "new"].map((id, createdAt) => ({ id, createdAt, kind: "blueprint", summary: id, byteLength: 3380 }));
      const render = (id = "one") => walk(threadArtifactsSection({ id, artifacts: list }, { artifacts, expanded, shares: 0, frames: {} }));
      const ids = () => render().flatMap(el => el.dataset.artifact ?? []);
      const disclosure = render().find(el => el.dataset.group)!;
      expect(disclosure.props["aria-expanded"]).toBe("false");
      expect(ids()).toEqual(["new", "new", "new"]);
      expanded.add(disclosure.dataset.group!);
      expect(ids()).toEqual(["new", "new", "new", "old", "old", "old"]);
      expect(render().filter(el => el.dataset.artifact === "old").map(el => el.dataset.action))
        .toEqual(["toggle-artifact", "copy-artifact", "open-artifact-share"]);
      for (const id of ["old", "new"]) artifacts.set(id, { open: true, content: "preview " + id });
      const previews = (id?: string) => render(id).filter(el => el.tag === "pre").flatMap(el => el.children);
      expect(previews()).toEqual(["preview new", "preview old"]);
      expect(previews("other")).toEqual(["preview new"]);
      expanded.clear();
      expect(previews()).toEqual(["preview new"]);
      expanded.add(disclosure.dataset.group!);
      expect(previews()).toEqual(["preview new", "preview old"]);
      expect(render().filter(el => el.children.some(c => String(c).includes("3.3\u00a0KB")))).toHaveLength(2);
    } finally { restore(); }
  });

  it("renders a superseded decision without actions and migrates a reply only to its live follow-up", async () => {
    const { walk, restore } = stubDom();
    try {
      const { supersededCard, migrateReply } = await import("../ui/activity-view.js");
      const source = { id: "notify:settled:w", at: 1, threadId: "t", questionId: "q" };
      const next = { ...source, at: 2, id: "ask:w" };
      const snapshot = { messages: [{ ...source, supersededBy: next.id }], attention: [next], threads: [{ id: "t" }] };
      expect(migrateReply(snapshot, source)).toBe(next.id);
      expect(migrateReply({ ...snapshot, messages: [] }, source)).toBe(next.id);
      for (const attention of [[], [{ ...next, threadId: "other" }], [{ ...next, questionId: "other" }]]) {
        expect(migrateReply({ ...snapshot, attention }, source)).toBeNull();
      }
      const jumps: string[] = [];
      const els = walk(supersededCard({ title: "Failure", body: ["Timeout\nstack"], buttons: [{ label: "retry" }] },
        source, next.id, (id: string) => jumps.push(id)));
      expect(els.find(el => el.tag === "summary")?.children).toContain(t("cardErrorDetails"));
      expect(els.some(el => el.children.includes(t("cardSuperseded")))).toBe(true);
      const buttons = els.filter(el => el.tag === "button");
      expect(buttons).toHaveLength(1);
      expect(buttons[0]!.children).toContain(t("cardViewFollowUp"));
      buttons[0]!.listeners.click!();
      expect(jumps).toEqual([next.id]);
    } finally { restore(); }
  });

  it("renders modal messages as text, isolates consent, handles Escape and restores focus", async () => {
    const { doc, walk, restore } = stubDom();
    try {
      const trigger = Object.assign(doc.createElement("button"), { isConnected: true });
      trigger.focus();
      const dialog = doc.createElement("dialog");
      Object.assign(doc, { getElementById: (id: string) => id === "confirm-dialog" ? dialog : null });
      Object.assign(dialog, {
        replaceChildren(...nodes: unknown[]) { dialog.children = nodes; },
        showModal() { dialog.props.open = true; },
        close(result: string) {
          Object.assign(dialog, { returnValue: result });
          dialog.props.open = false;
          dialog.listeners.close!();
        },
      });
      const buttons = () => walk(dialog).filter(el => el.tag === "button");
      const text = "<b>literal</b>\n{ data: 1 }";
      const first = confirmModal(text, { danger: true, title: "Discard?" });
      expect(dialog.props.open).toBe(true);
      expect(walk(dialog).find(el => el.tag === "h2")?.children).toEqual(["Discard?"]);
      expect(walk(dialog).find(el => el.tag === "p")?.children).toEqual([text]);
      expect(doc.activeElement).toBe(buttons()[0]);
      expect(await confirmModal("different action")).toBe(false);
      buttons()[1]!.listeners.click!();
      expect(await first).toBe(true);
      expect(doc.activeElement).toBe(trigger);
      const second = confirmModal(text);
      buttons()[0]!.listeners.click!();
      expect(await second).toBe(false);
      const escape = confirmModal(text);
      dialog.listeners.cancel!({ preventDefault() {} });
      expect(await escape).toBe(false);
      expect(doc.activeElement).toBe(trigger);
      const notice = alertModal(text);
      expect(buttons()).toHaveLength(1);
      expect(doc.activeElement).toBe(buttons()[0]);
      buttons()[0]!.listeners.click!();
      expect(await notice).toBeUndefined();
      expect(doc.activeElement).toBe(trigger);
    } finally { restore(); }
  });

  it("localizes unreported work and hides internal outcome codes", () => {
    const locale = getLocale();
    try {
      setLocale("en");
      expect(workerOutcome({ outcome: "unreported" })).toBe("Finished without structured report");
      setLocale("zh");
      expect(t("outcome_unreported")).toBe("未提交正式汇报");
      expect(workerOutcome({ outcome: "settled:unreported" })).toBe("未提交正式汇报");
      expect(workerOutcome({ outcome: "reported:needs_decision" })).toBe("待你拍板");
      expect(workerOutcome({ outcome: "resume_failed:some_reason" })).toBe("恢复失败");
      expect(workerOutcome({ outcome: "error:context" })).toBe("上下文已达上限");
      expect(workerOutcome({ outcome: "new_code" })).toBe("结果未知");
      expect(workerOutcome({ state: "idle", outcome: "reported:done" })).toBe("");
    } finally { setLocale(locale); }
  });

  it("keeps empty dependencies and unused quota off the inspector surface while retaining controls", () => {
    const { walk, restore } = stubDom();
    try {
      const thread = { id: "t", workers: [], dependsOn: [], dependents: [], autoHandoffs: [],
        autoHandoffBudget: { remaining24h: 2, limit24h: 2 } };
      const dependencies = renderThreadDependenciesSection({ thread, allThreads: [{ id: "u", title: "Upstream" }] } as never)!;
      expect(dependencies.summary).toBeNull();
      expect(threadAutoHandoffSection(thread, () => "")).toBeNull();
      const state = { archivingThreads: new Set(), stoppingThreadPlans: new Set(), rotatingSessions: new Set(),
        threadDepDrafts: new Map() };
      const render = () => executionSections({ thread, state, dependencies, workers: [] } as never);
      const [outputs, more] = render();
      expect(outputs).toBeNull();
      expect(walk(more)[0]?.props.open).toBeUndefined();
      expect(walk(more).some(n => n.dataset.focus === "dep-up:t")).toBe(true);
      expect(walk(more).some(n => n.children.includes(t("autoHandoffBudgetBadge", { remaining: 2, limit: 2 })))).toBe(true);
      state.threadDepDrafts.set("t", { dependsOnThreadId: "u" });
      expect(walk(render()[1])[0]?.props.open).toBe("");
      const edge = { title: "Upstream", threadId: "u", satisfyOn: "manual" };
      const linked = renderThreadDependenciesSection({ thread: { ...thread, dependsOn: [edge] },
        threadHrefFor: () => "/app/threads/u" } as never)!;
      expect(walk(linked.summary).filter(n => n.tag === "a").map(n => n.children)).toEqual([["Upstream"]]);
      expect(walk(linked.summary).flatMap(n => n.children)).not.toContain(t("threadDepsNoDownstream"));
    } finally { restore(); }
  });

  it("groups the latest three matching events and keeps skill details and expansion scoped", () => {
    const { walk, restore } = stubDom();
    const locale = getLocale();
    try {
      setLocale("zh");
      const view = createActivityTimeline({ ago: () => "刚刚", urlFor: () => "/app/threads/a" });
      const activity = [1, 2, 3, 4, 5, 6].map(id => ({
        id, text: "OK", kind: id === 4 ? "session_rotated" : "dispatch",
        projectId: id > 4 ? "other" : "p", threadId: "a",
        skills: id === 3 ? [{ slug: "audit", sha256: "123456789" }] : [],
      }));
      const thread = { id: "a", title: "Review", timeline: activity };
      const snapshot = { activity, threads: [thread] };
      const project = { projectId: "p" };
      const render = (id?: number) => walk(view.render(snapshot, null, project, null, id));
      const nodes = render();
      const items = nodes.filter(n => n.dataset.timelineId);
      expect(items.map(n => n.dataset.timelineId)).toEqual(["4", "3", "2", "1"]);
      const history = nodes.find(n => n.tag === "details" && n.children.includes(items[3]))!;
      expect(history.props.open).toBeUndefined();
      expect(walk(history).filter(n => n.dataset.timelineId)).toEqual([items[3]]);
      expect(walk(items[0]).some(n => n.children.includes("会话已轮换"))).toBe(true);
      expect(walk(items[0]).some(n => n.tag === "summary")).toBe(false);
      expect(walk(items[1]).some(n => n.children.includes("含 1 个技能"))).toBe(true);
      expect(walk(items[1]).find(n => n.tag === "code")?.children).toEqual(["audit@1234567"]);
      expect(nodes.filter(n => n.tag === "a")).toHaveLength(4);
      expect(nodes.some(n => n.children.includes("已加载 4 条"))).toBe(true);
      const open = (rows: typeof nodes) => rows.filter(n => n.tag === "details" && n.props.open !== undefined);
      expect(open(render(3))).toHaveLength(1);
      expect(open(walk(view.render(snapshot, thread, null, null, null)))).toHaveLength(0);
      expect(open(render())).toHaveLength(1);
      view.render({ ...snapshot, activity: [] }, null, null, null, null);
      expect(open(render())).toHaveLength(0);
    } finally {
      setLocale(locale);
      restore();
    }
  });

  it("links every Settings tab to its panel and reveals errors without opening other groups", async () => {
    const { walk, restore } = stubDom();
    try {
      const { settingsGroup, settingsTabs } = await import("../ui/ui-helpers.js");
      const groups = [
        settingsGroup("one", "First", "Off", "Details"),
        settingsGroup("two", "Second", "Error", "Invalid choice", { error: true }),
      ];
      const nodes = walk(settingsTabs(["models", "security"].map(id => ({ id, iconName: "shield", labelKey: "securityTitle" })), "security", groups));
      const tabs = nodes.filter(el => el.props.role === "tab");
      expect(tabs.map(tab => tab.props.tabindex)).toEqual(["-1", "0"]);
      for (const tab of tabs) {
        const panel = nodes.find(el => el.props.id === tab.props["aria-controls"]);
        expect(panel?.props["aria-labelledby"]).toBe(tab.props.id);
        expect(panel?.props.role).toBe("tabpanel");
        expect("hidden" in panel!.props).toBe(tab.props["aria-selected"] === "false");
      }
      expect(nodes.filter(el => el.tag === "details" && "open" in el.props).map(el => el.dataset.disclosure)).toEqual(["two"]);
    } finally { restore(); }
  });

  it("renders local Codex selection, refreshable fallback and legacy suggestions separately", async () => {
    const { walk, restore } = stubDom();
    try {
      const { agentModels } = await import("../ui/agent-models-view.js");
      const render = (agent: string, source?: string, refreshable?: boolean) => walk(agentModels([{
        agent, deviceId: "A", machineName: "Desktop", online: true,
        catalog: { source, refreshable, status: "ready", defaultModel: "local-default", discoveredAt: 100,
          capabilities: { selection: "launch", discovery: "suggested", customModelInput: true },
          models: [{ id: "local-one", name: "One" }] },
      }], [], new Map(), String));
      const local = render("codex", "local-codex", true);
      expect(local.some(el => el.tag === "select" && el.props.name === "model")).toBe(true);
      expect(local.some(el => el.props.name === "customModel")).toBe(true);
      expect(local.find(el => el.dataset.action === "agent-model-refresh")?.props).not.toHaveProperty("disabled");
      expect(local.flatMap(el => el.children)).toContain(t("agentModelDefault", { agent: "Codex", model: "local-default" }));
      for (const refreshable of [true, false]) {
        const legacy = render("codex", undefined, refreshable);
        expect(legacy.some(el => el.tag === "datalist")).toBe(true);
        expect(legacy.some(el => el.dataset.action === "agent-model-refresh")).toBe(refreshable);
      }
      expect(render("pi", "local-codex").some(el => el.props.value === "local-one")).toBe(false);
    } finally { restore(); }
  });

  it("disables save on local agent model rows until the draft changes", async () => {
    const { walk, restore } = stubDom();
    try {
      const { agentModels, agentRow } = await import("../ui/agent-models-view.js");
      const entry = (selection: string) => ({
        agent: "codex", deviceId: "A", machineName: "Desktop", online: true, model: "local-one",
        catalog: { source: "local-codex", status: "ready", capabilities: { selection, discovery: "enumerated", customModelInput: true },
          models: [{ id: "local-one", name: "One" }, { id: "local-two", name: "Two" }] },
      });
      const saveBtn = (els: ReturnType<typeof walk>) => els.find(el => el.tag === "button" && el.props.type === "submit");
      expect(saveBtn(walk(agentModels([entry("launch")], [], new Map(), String)))?.props).toHaveProperty("disabled");
      const dirty = new Map();
      agentRow(dirty, "A", "codex").draft = { model: "local-two" };
      expect(saveBtn(walk(agentModels([entry("launch")], [], dirty, String)))?.props).not.toHaveProperty("disabled");
      expect(saveBtn(walk(agentModels([entry("none")], [], new Map(), String)))?.props).not.toHaveProperty("disabled");

      const withOverride = walk(agentModels([entry("launch")], [], new Map(), String));
      expect(withOverride.some(el => el.dataset.action === "agent-model-reset")).toBe(true);
      const withoutOverride = walk(agentModels([{ ...entry("launch"), model: null }], [], new Map(), String));
      expect(withoutOverride.some(el => el.dataset.action === "agent-model-reset")).toBe(false);

      const { updateAgentModel } = await import("../ui/agent-models-view.js");
      const rows = new Map();
      let sent: { url: string; body: unknown } | null = null;
      let reloaded = 0;
      const fakeForm = { dataset: { deviceId: "A", agentModel: "codex" }, elements: { model: { value: "local-one", disabled: false } } };
      await updateAgentModel(
        fakeForm,
        "reset",
        rows,
        async (url: string, body: unknown) => { sent = { url, body }; return { status: 200, data: { ok: true } }; },
        async () => { reloaded += 1; },
        () => {},
      );
      expect(sent).toEqual({ url: "/app/api/settings/agent-model", body: { deviceId: "A", agent: "codex", model: null } });
      expect(reloaded).toBe(1);
      expect(agentRow(rows, "A", "codex").notice).toBe("agentModelResetDone");
    } finally { restore(); }
  });

  it("isolates model drafts and notices by both device and agent", async () => {
    const { agentRow } = await import("../ui/agent-models-view.js");
    const rows = new Map();
    Object.assign(agentRow(rows, "A", "pi"), { busy: "refresh", draft: { model: "local/a" } });
    expect(agentRow(rows, "A", "pi")).toMatchObject({ busy: "refresh", draft: { model: "local/a" } });
    expect(agentRow(rows, "A", "codex")).not.toHaveProperty("busy");
    expect(agentRow(rows, "B", "pi")).not.toHaveProperty("draft");
  });

  it("folds long inspector status fields behind a collapsible preview while keeping worker status visible and goal selector unique", async () => {
    const { walk, restore } = stubDom();
    const prevMatchMedia = globalThis.matchMedia;
    const doc = globalThis.document as unknown as { querySelector?: (s: string) => unknown };
    const prevQS = doc.querySelector;
    let openFold = false;
    (globalThis as unknown as { matchMedia: () => { matches: boolean } }).matchMedia = () => ({ matches: false });
    doc.querySelector = (sel: string) =>
      sel.includes('data-field="resumeCurrent"') ? { dataset: { threadId: "t_1" }, open: openFold } : null;
    try {
      const { createThreadResumeView } = await import("../ui/thread-resume-view.js");
      const view = createThreadResumeView({
        state: { snapshot: { attention: [] } },
        stateLabel: String,
        cap: (s: string) => s.slice(0, 1).toUpperCase() + s.slice(1),
        openDetails: () => {},
      });
      const longSummary = "tstock 自托管工作台只读核查完成：包含 Next.js 静态前端、FastAPI 后端、三条优先风险与依赖约束说明，超过六十字符应默认折叠为两行摘要，避免把右侧动态和产物挤出视野。";
      const render = () => walk(view.resumeNode({
        goal: "只读了解仓库：用途、技术栈、入口与结构，并完整核查前后端配置、依赖、启动脚本和风险清单，这段目标文案故意超过六十字符以验证目标折叠与现状折叠相互独立。",
        summary: longSummary,
        worker: { agent: "codex", state: "idle", lastOutcome: "reported:done", gateStatus: "none" },
        artifacts: [],
        waits: [],
        next: "下一步行动说明超过六十字符时同样默认折叠为两行摘要，避免把右侧最近动态和产物与分享卡片挤出可视区域之外，点开后再查看全文。",
        done: "简短已完成",
      }, "t_1", false));
      const closed = render();
      const cls = (el: unknown) => (el as { className?: string }).className;
      expect(closed.filter(el => el.tag === "details" && cls(el) === "resume-goal")).toHaveLength(1);
      const folds = closed.filter(el => el.tag === "details" && cls(el) === "resume-fold");
      expect(folds.map(el => el.dataset.field)).toEqual(["resumeCurrent", "activityNext"]);
      expect(folds[0]!.props).not.toHaveProperty("open");
      expect(closed.some(el => cls(el) === "resume-fold-meta" && el.children.join("").includes("Codex"))).toBe(true);
      openFold = true;
      const reopened = render();
      expect(reopened.find(el => el.dataset.field === "resumeCurrent")?.props).toHaveProperty("open");
    } finally {
      doc.querySelector = prevQS;
      (globalThis as unknown as { matchMedia?: typeof prevMatchMedia }).matchMedia = prevMatchMedia;
      restore();
    }
  });

  it("requires pixel opt-in, records exclusions and reuses the feedback inbox for a listed Account share", async () => {
    const { walk, restore } = stubDom();
    try {
      const { renderAutoShareSettingsPanel, renderArtifactShareDialog } = await import("../ui/artifact-share-view.js");
      const renderShareDialog = renderArtifactShareDialog as unknown as (opts: Record<string, unknown>) => unknown;
      let imageDraft: { includeAssets?: boolean; excludedRelKeys?: string[] } = {};
      const renderImages = () => walk(renderShareDialog({
        artifact: { kind: "html_report", images: [{ relKey: "private.png" }, { relKey: "public.png" }] },
        draft: imageDraft, flagged: { findings: [], preview: "Redacted" },
        onDraftChange: (patch: typeof imageDraft) => { imageDraft = { ...imageDraft, ...patch }; },
      }));
      const dialog = renderImages();
      expect(dialog.some(el => el.children.includes(t("artifactSharePixelWarning")))).toBe(true);
      expect(dialog.find(el => el.dataset.action === "artifact-share-confirm-flagged")?.children)
        .toContain(t("artifactShareConfirmRedactedBtn"));
      const include = dialog.find(el => el.dataset.focus === "share-include-assets")!;
      expect(include.props).not.toHaveProperty("checked");
      expect(dialog.find(el => el.props.name === "image")?.props).toHaveProperty("disabled");
      include.listeners.change!({ currentTarget: { checked: true } });
      const images = renderImages().filter(el => el.props.name === "image");
      expect(images.every(el => "checked" in el.props)).toBe(true);
      images[0]!.listeners.change!({ currentTarget: { checked: false } });
      expect(imageDraft).toEqual({ includeAssets: true, excludedRelKeys: ["private.png"] });
      expect(renderImages().filter(el => el.props.name === "image" && "checked" in el.props)
        .map(el => el.props.value)).toEqual(["public.png"]);

      const renderSharePanel = renderAutoShareSettingsPanel as unknown as (opts: Record<string, unknown>) => unknown;
      const inboxes = new Map();
      const populated = {
        shares: [{ shareId: "s1", active: true, title: "Report", expiresAt: Date.now() + 1000 }],
        request: async () => ({ status: 200, data: { links: [] } }), inboxes,
      };
      const rows = walk(renderSharePanel(populated));
      expect(rows.some(el => el.dataset.shareId === "s1")).toBe(true);
      const inbox = rows.find(el => el.tag === "details" && walk(el).some(child => child.tag === "summary" && el.children.includes(child) && child.children.includes(t("feedbackInboxTitle"))));
      expect(inbox).toBeDefined();
      expect(walk(renderSharePanel(populated)).some(el => el === inbox)).toBe(true);
    } finally {
      restore();
    }
  });

  it("keeps the stale diff warning until the last stale comment is removed", async () => {
    const { walk, restore } = stubDom();
    try {
      const { commentPanel } = await import("../ui/diff-review-view.js");
      const anchor = { path: "main.ts", side: "new", line: 1, quotedLines: ["line"], comment: "Check" };
      const draft = { items: [
        { anchor, status: "moved", next: { ...anchor, line: 3, hunkHeader: "@@" } },
        { anchor, status: "stale" }, { anchor, status: "stale" },
      ], error: t("reviewStale") };
      const buttons = (label: string) => walk(commentPanel(null, null, draft, () => {}, () => {}))
        .filter(el => el.tag === "button" && el.children.includes(label));
      buttons(t("anchorConfirm", { n: 3 }))[0]!.listeners.click!();
      expect(draft.error).toBe(t("reviewStale"));
      buttons(t("reviewRemove"))[1]!.listeners.click!();
      expect(draft.error).toBe(t("reviewStale"));
      buttons(t("reviewRemove"))[1]!.listeners.click!();
      expect(draft.error).toBe("");
    } finally {
      restore();
    }
  });

  it("validates MF-16 recipes-pane schema, MF-17 functional draft updaters, route draft preservation, and diagnosis artifact label", async () => {
    // Diagnosis artifact kind has i18n label
    expect(ARTIFACT_KIND_KEYS.diagnosis).toBe("artifactKindDiagnosis");

    // Route draft preserves disabled enabled/priority and clears hidden non-git repoId/filter when switching to github
    const disabledRoute = routeDraftFromRow({
      routeId: "rt_keep",
      source: "linear",
      repoId: "repo-1",
      repoPattern: "*",
      eventTypes: ["issue.create"],
      targetRoleId: "qa_bot",
      threadStrategy: "by_external_ref",
      priority: 42,
      enabled: false,
      filter: { teams: ["ENG"] },
    });
    const linearRes = validateRouteDraft(disabledRoute);
    expect(linearRes).toMatchObject({
      ok: true,
      payload: { routeId: "rt_keep", enabled: false, priority: 42, repoId: "repo-1", filter: { teams: ["ENG"] } },
    });
    const switchedToGitHub = validateRouteDraft({ ...disabledRoute, source: "github", repoPattern: "acme/app" });
    expect(switchedToGitHub).toMatchObject({
      ok: true,
      payload: { source: "github", repoId: null, enabled: false, priority: 42 },
    });
    expect(switchedToGitHub.ok && Boolean(switchedToGitHub.payload) && "filter" in switchedToGitHub.payload!).toBe(false);

    const { walk, restore } = stubDom();
    try {
      // MF-16: recipes-pane.js submits strict `spec.match` (`labels`, `pathsTouched`, `repoPatterns`),
      // preserves priority=0, enabled=false, and non-UI spec fields, and passes SquadRecipeUpsertSchema!
      const { createRecipesPane } = await import("../ui/recipes-pane.js");
      let submittedBody: Record<string, unknown> | null = null;
      const existingRecipe = {
        recipeId: "ui-sec-rcp",
        label: "UI Sec",
        description: "desc",
        enabled: false,
        builtIn: false,
        spec: {
          priority: 0,
          blueprintStage: { enabled: true, architectProfileId: "arch-1", promptAddendum: "Check auth" },
          buildStage: {
            builderProfileId: "bld-1",
            requireVisualReport: true,
            defaultContract: { maxRepairRounds: 1, doNotEdit: ["schema.sql"], verifyCommands: ["pnpm test"], acceptance: ["zero regressions"] },
          },
          verifyStage: { localVerify: true, blindReview: true, verifierProfileId: "ver-1", rubricAddendum: "Audit CSP" },
          match: { repoPatterns: ["org/web-*"], labels: ["security"], pathsTouched: ["apps/web/"], externalRefPrefixes: ["linear:SEC-"] },
        },
      };
      const pane = createRecipesPane({
        request: async (_url: string, body?: Record<string, unknown>) => {
          if (!body) return { status: 200, data: { recipes: [existingRecipe] } };
          submittedBody = body;
          return { status: 200, data: { ok: true } };
        },
        uuid: () => "req_rcp_mf16",
        toast: () => {},
        touch: () => {},
        refreshWorkspace: async () => {},
      });
      pane.reload();
      await Promise.resolve();
      await Promise.resolve();
      const tree1 = walk(pane.render());
      const editBtn = tree1.find((el) => el.dataset.focus === "recipe-edit:ui-sec-rcp");
      expect(editBtn).toBeDefined();
      editBtn?.listeners.click?.();
      const tree2 = walk(pane.render());
      const formEl = tree2.find((el) => el.tag === "form");
      expect(formEl).toBeDefined();
      await formEl?.listeners.submit?.({ preventDefault() {} });
      expect(submittedBody).not.toBeNull();
      const parsed = SquadRecipeUpsertSchema.safeParse((submittedBody as unknown as { recipe?: unknown }).recipe);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.enabled).toBe(false);
        expect(parsed.data.spec.priority).toBe(0);
        expect(parsed.data.spec.match).toEqual({
          repoPatterns: ["org/web-*"],
          labels: ["security"],
          pathsTouched: ["apps/web/"],
          externalRefPrefixes: ["linear:SEC-"],
        });
        expect(parsed.data.spec.blueprintStage?.architectProfileId).toBe("arch-1");
        expect(parsed.data.spec.verifyStage?.rubricAddendum).toBe("Audit CSP");
      }

      // MF-17: Consecutive checkbox toggles in auto-share & api-tokens views use functional updaters so neither overwrites the other!
      const { renderAutoShareSettingsPanel } = await import("../ui/artifact-share-view.js");
      let shareDraft = { enabled: false, kinds: ["html_report"], ttl: "7d", targets: ["pr_comment"] };
      const renderSharePanel = renderAutoShareSettingsPanel as unknown as (opts: Record<string, unknown>) => unknown;
      const shareNodes = walk(
        renderSharePanel({
          policy: shareDraft,
          draft: shareDraft,
          onDraftChange: (updater: unknown) => {
            shareDraft = typeof updater === "function" ? updater(shareDraft) : (updater as typeof shareDraft);
          },
        }),
      );
      const bpCheck = shareNodes.find((el) => el.dataset.focus === "auto-share-kind:blueprint");
      const rvCheck = shareNodes.find((el) => el.dataset.focus === "auto-share-kind:review_verdict");
      bpCheck?.listeners.change?.({ currentTarget: { checked: true } });
      rvCheck?.listeners.change?.({ currentTarget: { checked: true } });
      expect(shareDraft.kinds).toEqual(["html_report", "blueprint", "review_verdict"]);

      const { renderApiTokensPanel } = await import("../ui/api-tokens-view.js");
      let tokDraft = { open: true, label: "", scopes: ["read:status"], expiresInDays: "90" };
      const renderTokPanel = renderApiTokensPanel as unknown as (opts: Record<string, unknown>) => unknown;
      const tokNodes = walk(
        renderTokPanel({
          tokens: [],
          draft: tokDraft,
          onDraftChange: (updater: unknown) => {
            tokDraft = typeof updater === "function" ? updater(tokDraft) : { ...tokDraft, ...(updater as Partial<typeof tokDraft>) };
          },
        }),
      );
      const scCtrl = tokNodes.find((el) => el.dataset.focus === "api-token-scope:write:control");
      const scConv = tokNodes.find((el) => el.dataset.focus === "api-token-scope:write:conversations");
      scCtrl?.listeners.change?.({ currentTarget: { checked: true } });
      scConv?.listeners.change?.({ currentTarget: { checked: true } });
      expect(tokDraft.scopes).toEqual(["read:status", "write:control", "write:conversations"]);
    } finally {
      restore();
    }
  });

  it("renders mobile attention counts and localized labels independently of waiting threads", () => {
    const locale = getLocale();
    const attributes = new Map<string, string>();
    const mobile = {
      id: "mobile-count", textContent: "", hidden: true,
      parentElement: { setAttribute: (key: string, value: string) => attributes.set(key, value) },
    };
    try {
      for (const lang of ["en", "zh"]) {
        setLocale(lang);
        for (const count of [2, 0, 3]) {
          const snapshot = { machines: [], threads: [{ state: "waiting_you" }], attention: Array(count).fill({}) };
          const root = { querySelector: (selector: string) => selector === "#" + mobile.id ? mobile : null };
          renderMobileCount(root, summarize(snapshot), t);
          expect(mobile.textContent).toBe(String(count));
          expect(mobile.hidden).toBe(count === 0);
          expect(attributes.get("aria-label")).toBe(lang === "en" ? `Activity · ${count} pending` : `动态，${count} 个待处理`);
        }
      }
    } finally {
      setLocale(locale);
    }
  });
});

describe("activity excerpts", () => {
  it("reduces markup and fenced code to readable text without changing short events", () => {
    const preview = (text: string) => activityPreview({ kind: "note", text });
    expect(preview("Ready")).toBe("Ready");
    expect(preview("## Check\n- **Read**   [docs](https://example.test)\n1. *Verify*")).toBe("Check Read docs Verify");
    expect(preview("Build\n```js\nthrow 42;\n```")).toBe("Build [includes code]");
    expect(activityPreview({ kind: "user_instruction", text: "# 部署\n~~~sh\nsecret" }, "含代码片段")).toBe("部署 [含代码片段]");
    expect(preview("First step. Another step.")).toBe("First step.");
  });

  it("keeps dispatch actions, report outcomes and late blockers, cutting only at grapheme boundaries", () => {
    expect(activityPreview({ kind: "dispatch", text: "派发给 Windows-01（技能 audit）：检查登录。补充说明" })).toBe("检查登录。");
    expect(activityPreview({ kind: "report", text: "汇报（blocked）：**测试未通过**。更多" })).toBe("blocked · 测试未通过。");
    for (const issue of ["待确认", "失败", "阻塞", "failed", "pending review"]) {
      expect(activityPreview({ kind: "note", text: "Setup done! " + "x".repeat(100) + " " + issue })).toContain(issue);
    }
    const family = "👩‍👩‍👧‍👦";
    expect(activityPreview({ kind: "note", text: family.repeat(45) })).toBe(family.repeat(32) + "…");
    expect(activityPreview({ kind: "note", text: "文".repeat(23) + "，" + "字".repeat(30) })).toBe("文".repeat(23) + "…");
  });
});

it("composes role and project scope for threads and blocking decisions",async()=>{
  const {activityRows,activityHref}=await import("../ui/activity-view.js");
  const threads=["one","two","three"].map((id,i)=>({id,workers:[],ownerRoleId:i===2?"b":"a",projectId:i===1?"q":"p"}));
  const attention=threads.map(th=>({id:"card-"+th.id,threadId:th.id,kind:"approval"}));
  const result=activityRows({threads,attention},"all","p","a");
  expect(result.rows.map((r:{key:string})=>r.key)).toEqual(["thread:one"]);
  expect(result.pinned).toEqual([attention[0]]);
  const query=new URL(activityHref("all","p","a"),"https://example.test").searchParams;
  expect([query.get("project"),query.get("roleId")]).toEqual(["p","a"]);
});
it("normalizes reverse arrows and clips drags at the original raster edges",async()=>{
  const {screenshotMark}=await import("../ui/artifact-frame.js");
  expect(screenshotMark("arrow",{clientX:160,clientY:70},{clientX:-1,clientY:30},
    {left:10,top:20,width:200,height:100})).toEqual({kind:"arrow",region:[0,.1,.75,.4],fromRight:true,fromBottom:true});
});

describe("mobile Web Push service worker, login return-path, and push controller", () => {
  it("preserves safe /app deep links with query params and rejects open redirects in login.js", async () => {
    const { safeNextPath } = await import("../ui/login.js");
    const origin = "https://otto.example.com";
    expect(safeNextPath("/app/threads/t_123", origin)).toBe("/app/threads/t_123");
    expect(safeNextPath("/app/threads/t_123?project=otto&reauth=1&next=%2Fevil", origin)).toBe("/app/threads/t_123?project=otto");
    expect(safeNextPath("/app/roles/r_ops", origin)).toBe("/app/roles/r_ops");
    expect(safeNextPath("/app?activity=pending", origin)).toBe("/app?activity=pending");
    expect(safeNextPath("//evil.example/app", origin)).toBe("/app");
    expect(safeNextPath("https://evil.example/app/threads/t_1", origin)).toBe("/app");
    expect(safeNextPath("/app/../../etc/passwd", origin)).toBe("/app");
    expect(safeNextPath("/login", origin)).toBe("/app");
    expect(safeNextPath(null, origin)).toBe("/app");
  });

  it("handles locked screen, existing /app window, expired '/' login window, navigate rejection, and bad URLs in push-sw.js", async () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const notifications: Array<{ title: string; opts: Record<string, unknown> }> = [];
    let mockWindows: Array<{ url: string; navigate?: (u: string) => Promise<void>; focus: () => Promise<void> }> = [];
    const opened: string[] = [];

    const prevSelf = (globalThis as unknown as { self?: unknown }).self;
    (globalThis as unknown as { self: unknown }).self = {
      location: { origin: "https://otto.example.com" },
      addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
      registration: {
        showNotification: async (title: string, opts: Record<string, unknown>) => {
          notifications.push({ title, opts });
        },
      },
      clients: {
        matchAll: async () => mockWindows,
        openWindow: async (url: string) => { opened.push(url); },
      },
    };
    try {
      const swPath: string = "../ui/push-sw.js";
      await import(swPath);
      const fire = async (type: string, event: Record<string, unknown>) => {
        let pending: Promise<unknown> | undefined;
        listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => { pending = p; } });
        await pending;
      };

      // 1. Push payload sanitization: thread + role URLs pass, external URL falls back to /app.
      await fire("push", { data: { json: () => ({ kind: "attention", tag: "t1", url: "/app/threads/t_42" }) } });
      await fire("push", { data: { json: () => ({ kind: "attention", tag: "r1", url: "/app/roles/r_ops" }) } });
      await fire("push", { data: { json: () => ({ kind: "attention", tag: "bad", url: "https://evil.example/phish" }) } });
      expect(notifications.map((n) => (n.opts.data as { url: string }).url)).toEqual([
        "/app/threads/t_42",
        "/app/roles/r_ops",
        "/app",
      ]);

      // 2. Locked screen (no open windows) -> opens target thread window.
      mockWindows = [];
      await fire("notificationclick", { notification: { close: () => {}, data: { url: "/app/threads/t_42" } } });
      expect(opened).toEqual(["/app/threads/t_42"]);

      // 3. Existing /app window on another thread -> navigates and focuses.
      const navCalls: string[] = [];
      let focusCount = 0;
      mockWindows = [{
        url: "https://otto.example.com/app/threads/t_other",
        navigate: async (u) => { navCalls.push(u); },
        focus: async () => { focusCount += 1; },
      }];
      await fire("notificationclick", { notification: { close: () => {}, data: { url: "/app/threads/t_42" } } });
      expect(navCalls).toEqual(["/app/threads/t_42"]);
      expect(focusCount).toBe(1);

      // 4. Existing expired-session login window at '/' -> navigates it to target thread so login preserves nextPath.
      navCalls.length = 0;
      focusCount = 0;
      mockWindows = [{
        url: "https://otto.example.com/?reauth=1",
        navigate: async (u) => { navCalls.push(u); },
        focus: async () => { focusCount += 1; },
      }];
      await fire("notificationclick", { notification: { close: () => {}, data: { url: "/app/threads/t_42" } } });
      expect(navCalls).toEqual(["/app/threads/t_42"]);
      expect(focusCount).toBe(1);

      // 5. Mobile Safari fallback when navigate() rejects -> opens a fresh window instead of focusing stale tab.
      opened.length = 0;
      focusCount = 0;
      mockWindows = [{
        url: "https://otto.example.com/app",
        navigate: async () => { throw new Error("not allowed"); },
        focus: async () => { focusCount += 1; },
      }];
      await fire("notificationclick", { notification: { close: () => {}, data: { url: "/app/roles/r_ops" } } });
      expect(opened).toEqual(["/app/roles/r_ops"]);
      expect(focusCount).toBe(0);
    } finally {
      (globalThis as unknown as { self?: unknown }).self = prevSelf;
    }
  });

  it("manages Web Push opt-out, disable, test, and quiet preferences cleanly via push-client.js", async () => {
    const { createPushController } = await import("../ui/push-client.js");
    const store = new Map<string, string>();
    const prevStorage = (globalThis as unknown as { localStorage?: unknown }).localStorage;
    (globalThis as unknown as { localStorage: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    };
    try {
      const sub = {
        endpoint: "https://fcm.googleapis.com/fcm/send/demo",
        toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/demo", keys: { p256dh: "k", auth: "a" } }),
        unsubscribe: async () => true,
      };
      const calls: Array<{ url: string; body: unknown }> = [];
      const toasts: string[] = [];
      const state: Record<string, unknown> = {
        settings: { push: { available: true, publicKey: "AAAA" } },
        pushSubscription: sub,
        pushBusy: false,
        pushAction: null,
        pushNotice: null,
        pushQuiet: true,
        dialog: { type: "account" },
      };
      const ctrl = createPushController({
        state,
        request: async (url: string, body: unknown) => { calls.push({ url, body }); return { status: 200 }; },
        toast: (msg: string) => toasts.push(msg),
        t: (key: string) => key,
        bumpDialog: () => {},
      });

      await ctrl.testPush();
      expect(calls.at(-1)).toEqual({ url: "/app/api/push/test", body: { endpoint: sub.endpoint } });
      expect(state.pushNotice).toBe("pushTestSent");

      await ctrl.setPushQuiet(false);
      expect(state.pushQuiet).toBe(false);
      expect(store.get("otto.push.quiet")).toBe("false");
      expect(state.pushNotice).toBe("pushQuietSaved");

      await ctrl.disablePush();
      expect(calls.at(-1)).toEqual({ url: "/app/api/push/unsubscribe", body: { endpoint: sub.endpoint } });
      expect(state.pushSubscription).toBeNull();
      expect(store.get("otto.push.disabled")).toBe("true");
      expect(state.pushNotice).toBe("pushOff");
      expect(toasts).toEqual(["pushTestSent", "pushQuietSaved", "pushOff"]);
    } finally {
      (globalThis as unknown as { localStorage?: unknown }).localStorage = prevStorage;
    }
  });
});
