import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import type { AgentModelCatalog } from "@isaac2ingrid/protocol";

export const CODEX_SUGGESTED_MODELS = [
  { id: "gpt-5.4", name: "gpt-5.4" },
  { id: "gpt-5.3-codex", name: "gpt-5.3-codex" },
  { id: "gpt-5.2-codex", name: "gpt-5.2-codex" },
  { id: "o3", name: "o3" },
] as const;

const capabilities: AgentModelCatalog["capabilities"] = {
  selection: "launch", discovery: "suggested", customModelInput: true,
  actualModelObservation: true, thinkingSelection: false, idFormat: "opaque",
};

function suggestions(): AgentModelCatalog {
  return { capabilities, status: "ready", refreshable: true, models: CODEX_SUGGESTED_MODELS.map(m => ({ ...m })) };
}

// Read only regular files, through a bounded buffer even if a file grows during refresh.
async function readMetadata(path: string, limit: number) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit) return null;
  const file = await open(path, "r");
  try {
    const { size, mtimeMs, dev, ino } = await file.stat();
    if (size > limit || ino !== info.ino || dev !== info.dev) return null;
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset <= size) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return offset === size ? { text: buffer.toString("utf8", 0, size), mtime: Math.max(0, Math.floor(mtimeMs)) } : null;
  } finally {
    await file.close();
  }
}

function configuredModel(text: string, validate: (id: string) => boolean): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    // Never interpret section settings or text embedded inside a multiline string as keys.
    if (line.startsWith("[")) break;
    const id = /^model\s*=\s*(["'])([^"']+)\1\s*(?:#.*)?$/.exec(line)?.[2];
    if (id) return validate(id) ? id : null;
    if (line.includes('"""') || line.includes("'''")) break;
  }
  return null;
}

function discoveryTime(value: unknown, fallback: number): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return fallback;
  const time = Date.parse(value);
  const day = value.slice(0, 10);
  return time >= 0 && new Date(day).toISOString().startsWith(day) ? time : fallback;
}

function visibleModels(entries: unknown[], validate: (id: string) => boolean) {
  const candidates = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const { slug, display_name, priority, visibility } = entry as Record<string, unknown>;
    if (visibility === "hide" || typeof slug !== "string" || !validate(slug)) continue;
    const name = typeof display_name === "string" ? display_name.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
    candidates.push({ id: slug, name: name && name.length <= 256 ? name : slug,
      priority: typeof priority === "number" && Number.isFinite(priority) ? priority : Infinity });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  const models: AgentModelCatalog["models"] = [];
  const seen = new Set<string>();
  for (const { id, name } of candidates) {
    if (seen.has(id)) continue;
    if (models.length === 100) return { models, truncated: true };
    seen.add(id);
    models.push({ id, name });
  }
  return { models, truncated: false };
}

export class CodexModelDiscovery {
  catalog = suggestions();
  private pending?: Promise<AgentModelCatalog>;

  refresh(home: string, validate: (id: string) => boolean): Promise<AgentModelCatalog> {
    return this.pending ??= this.discover(home, validate).finally(() => { this.pending = undefined; });
  }

  private async discover(home: string, validate: (id: string) => boolean): Promise<AgentModelCatalog> {
    const attemptedAt = Date.now();
    const config = await readMetadata(join(home, "config.toml"), 256 * 1024).catch(() => null);
    const defaultModel = configuredModel(config?.text ?? "", validate);
    try {
      const cache = await readMetadata(join(home, "models_cache.json"), 4 * 1024 * 1024);
      if (cache) {
        const data = JSON.parse(cache.text);
        if (Array.isArray(data?.models)) {
          const result = visibleModels(data.models, validate);
          if (result.models.length) {
            this.catalog = { capabilities, status: "ready", source: "local-codex", refreshable: true,
              ...result, defaultModel, discoveredAt: discoveryTime(data.fetched_at, cache.mtime), attemptedAt };
            return this.catalog;
          }
        }
      }
    } catch { /* Never forward filesystem or JSON errors containing private data. */ }
    this.catalog = this.catalog.source === "local-codex"
      ? { ...this.catalog, status: "unavailable", attemptedAt }
      : { ...suggestions(), defaultModel, attemptedAt };
    return this.catalog;
  }
}
