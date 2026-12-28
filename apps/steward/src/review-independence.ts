import { normalizeLineageEngines } from "./auto-handoff-policy.ts";
import type { WorkerRow } from "./ledger-types.ts";

// Closed catalog. Unknown providers and arbitrary suffixes cannot opt into a family.
const catalog = new Map<string, string>();
for (const [family, providers, aliases] of [
  [
    "claude",
    ["anthropic"],
    [
      "claude",
      "sonnet",
      "opus",
      "haiku",
      "claude-3-5-sonnet",
      "claude-3-7-sonnet",
      "claude-sonnet-4",
      "claude-opus-4",
      "claude-sonnet-4-5",
      "claude-sonnet-4-6",
      "claude-opus-4-5",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-haiku-4-5",
    ],
  ],
  [
    "gpt",
    ["openai", "openai-codex"],
    [
      "gpt-4o",
      "gpt-4.1",
      "gpt-5",
      "gpt-5.1",
      "gpt-5.2",
      "gpt-5.4",
      "gpt-5.5",
      "gpt-5-codex",
      "gpt-5.1-codex",
      "gpt-5.2-codex",
      "gpt-5.3-codex",
    ],
  ],
  [
    "gemini",
    ["google"],
    ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-3-pro", "gemini-3-pro-preview", "gemini-3.1-pro-preview"],
  ],
  ["deepseek", ["deepseek"], ["deepseek-chat", "deepseek-reasoner", "deepseek-r1", "deepseek-v3"]],
] as const) {
  for (const id of aliases) {
    catalog.set(id, family);
    for (const provider of providers) catalog.set(provider + "/" + id, family);
  }
}
export function modelFamily(model?: string | null) {
  if (typeof model !== "string") return "unknown";
  const id = model
    .trim()
    .toLowerCase()
    .replace(/-20\d{6}$/, "")
    .replace(/^((?:anthropic\/)?claude-\w+-4)\./, "$1-");
  return (id && catalog.get(id)) || "unknown";
}

export type WriteLineage = { engines: string[]; families: string[]; complete: boolean };
type Writer = Pick<WorkerRow, "mode" | "agent" | "lineageEngines" | "requestedModel" | "launchObservedModel" | "lastObservedModel">;

export function writeLineage(workers: readonly Writer[]): WriteLineage {
  const writers = workers.filter(w => w.mode === "write");
  const engines = [...new Set(writers.flatMap(w => normalizeLineageEngines(w.lineageEngines,w.agent)))];
  const families = new Set<string>();
  let complete = engines.length > 0 && engines.every(engine => writers.some(w => w.agent === engine));
  for (const w of writers) {
    const observations = [w.launchObservedModel?.id, w.lastObservedModel?.id].filter(Boolean);
    // Requested models can exclude a candidate, never prove actual independence.
    if (!observations.length) complete = false;
    for (const id of [...observations, w.requestedModel].filter(Boolean)) {
      const family = modelFamily(id);
      if (family === "unknown") complete = false;
      else families.add(family);
    }
  }
  return {engines, families:[...families], complete};
}

export function reviewIndependence(lineage: WriteLineage, reviewer: {
  agent: string; observedModel?: string | null; cleanSession: boolean; baselineVerified: boolean;
}) {
  const family = modelFamily(reviewer.observedModel);
  const distinctEngine = !!reviewer.agent && lineage.engines.length > 0 && !lineage.engines.includes(reviewer.agent);
  const distinctModelFamily = lineage.complete && lineage.families.length > 0 &&
    family !== "unknown" && !lineage.families.includes(family);
  return {
    cleanSession: reviewer.cleanSession,
    distinctEngine,
    distinctModelFamily,
    outsideWriteLineage: distinctEngine && distinctModelFamily,
    baselineVerified: reviewer.baselineVerified,
  };
}

// Planning only. Prefer known different families, then unknown external
// engines. A fresh session on a writer is always the last resort.
export function reviewerRank(lineage: WriteLineage, agent: string, requested?: string | null) {
  const family = modelFamily(requested);
  if (lineage.engines.includes(agent)) return 3;
  if (lineage.families.includes(family)) return 2;
  return family === "unknown" ? 1 : 0;
}
