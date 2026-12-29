import { rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentModelCatalogSchema } from "@isaac2ingrid/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_SUGGESTED_MODELS, CodexAdapter } from "../src/codex-adapter.ts";
import { ConnectorApp } from "../src/connector-app.ts";
import { LocalStore } from "../src/store.ts";
import { tmpDir, waitFor } from "./helpers.ts";
import { startMockSteward } from "./mock-steward.ts";

let home: string, cache: string, config: string, adapter: CodexAdapter;
beforeEach(() => {
  home = tmpDir("otto-codex-discovery");
  cache = join(home, "models_cache.json");
  config = join(home, "config.toml");
  adapter = new CodexAdapter({ stateDir: join(home, "state"), env: { CODEX_HOME: home } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("Codex local model metadata", () => {
  it("discovers on startup and serves a socket refresh without a worker or durable command", async () => {
    // The independent account summary in hello must also use a throwaway directory.
    vi.stubEnv("CODEX_HOME", join(home, "empty-account"));
    const store = new LocalStore(join(home, "connector.sqlite"));
    const mock = startMockSteward();
    const port = await mock.listen();
    store.saveCredentials({ serverUrl: "http://127.0.0.1:" + port, deviceId: mock.deviceId, token: mock.token });
    const app = new ConnectorApp({ stateDir: home, store, adapter });
    try {
      writeFileSync(cache, JSON.stringify({ models: [{ slug: "first" }] }));
      await app.start();
      await mock.waitHello();
      expect(mock.hellos()[0]?.agents).toMatchObject([{ kind: "codex", modelCatalog: {
        source: "local-codex", refreshable: true, models: [{ id: "first" }],
      } }]);
      writeFileSync(cache, JSON.stringify({ models: [{ slug: "second" }] }));
      mock.sendAgentModels("codex-refresh", "codex");
      expect(await waitFor(() => mock.modelsFor("codex-refresh"))).toMatchObject({
        ok: true, catalog: { source: "local-codex", models: [{ id: "second" }] },
      });
      expect(store.listWorkers()).toEqual([]);
      expect(store.database.prepare("SELECT COUNT(*) AS n FROM command").get()).toEqual({ n: 0 });
      expect(mock.events()).toEqual([]);
    } finally {
      app.stop();
      await mock.close();
      store.close();
    }
  });

  it("projects a large cache in priority order, hiding internal, invalid and duplicate models", async () => {
    const fetched_at = "2026-10-21T10:15:00.123456Z";
    writeFileSync(cache, JSON.stringify({ fetched_at, etag: "private-tag", models: [
      { slug: "last", display_name: "x".repeat(257) },
      { slug: "gpt-reserve", visibility: "hide", priority: 0 },
      { slug: "codex-auto-review", visibility: "hide" },
      { slug: "bad..id" }, { slug: "--unsafe" }, null,
      { slug: "beta", priority: 4, display_name: "Beta", base_instructions: "x".repeat(580_000) },
      { slug: "alpha", priority: 1, visibility: "list", display_name: " A\u0000lpha\n", api_key: "private-key" },
      { slug: "beta", priority: 4, display_name: "Duplicate" },
      { slug: "gamma", priority: 4 }, { slug: "tail", display_name: "\t" },
    ] }));
    writeFileSync(config, '# model = "ignored"\n model = "alpha" # default\n[profile]\nmodel = "private-model"\n');
    writeFileSync(join(home, "auth.json"), '{"token":"private-auth"}');
    const catalog = await adapter.refreshModels();
    expect(catalog).toEqual({ capabilities: adapter.modelCatalog.capabilities, status: "ready", source: "local-codex",
      defaultModel: "alpha", discoveredAt: Date.parse(fetched_at), attemptedAt: expect.any(Number), refreshable: true,
      truncated: false, models: [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" },
        { id: "gamma", name: "gamma" }, { id: "last", name: "last" }, { id: "tail", name: "tail" }] });
    expect(AgentModelCatalogSchema.parse(catalog)).toEqual(catalog);
    expect(JSON.stringify(catalog)).not.toContain("private-");
  });

  it("keeps suggestions refreshable, picks up a new cache, retains good metadata on failure, then recovers", async () => {
    expect(adapter.modelCatalog.refreshable).toBe(true);
    writeFileSync(config, "model = 'custom-id' # active");
    const fallback = await adapter.refreshModels();
    expect(fallback).toMatchObject({ status: "ready", refreshable: true, models: CODEX_SUGGESTED_MODELS, defaultModel: "custom-id" });
    expect(fallback.source).toBeUndefined();
    writeFileSync(cache, JSON.stringify({ models: [{ slug: "internal", visibility: "hide" }] }));
    expect((await adapter.refreshModels()).source).toBeUndefined();
    writeFileSync(cache, JSON.stringify({ fetched_at: "2026-02-30T00:00:00Z", models: [{ slug: "new" }] }));
    const good = await adapter.refreshModels();
    expect(good).toMatchObject({ source: "local-codex", discoveredAt: Math.floor(statSync(cache).mtimeMs), models: [{ id: "new" }] });
    writeFileSync(cache, '{"private-incomplete"');
    const failed = await adapter.refreshModels();
    expect(failed).toEqual({ ...good, status: "unavailable", attemptedAt: expect.any(Number) });
    expect(failed.attemptedAt).toBeGreaterThanOrEqual(good.attemptedAt!);
    rmSync(cache);
    expect((await adapter.refreshModels()).status).toBe("unavailable");
    writeFileSync(cache, JSON.stringify({ models: [{ slug: "next" }] }));
    expect(await adapter.refreshModels()).toMatchObject({ status: "ready", models: [{ id: "next" }] });
  });

  it("enforces both byte limits and truncates only after deduplication", async () => {
    writeFileSync(config, 'model = "secret"\n#' + "x".repeat(256 * 1024));
    writeFileSync(cache, JSON.stringify({ models: [{ slug: "secret" }], padding: "x".repeat(4 * 1024 * 1024) }));
    expect(await adapter.refreshModels()).toMatchObject({ defaultModel: null, models: CODEX_SUGGESTED_MODELS });
    const models = Array.from({ length: 100 }, (_, i) => ({ slug: "model-" + i }));
    writeFileSync(cache, JSON.stringify({ models: [models[0], ...models] }));
    expect((await adapter.refreshModels()).truncated).toBe(false);
    writeFileSync(cache, JSON.stringify({ models: [models[0], ...models, { slug: "extra" }] }));
    const catalog = await adapter.refreshModels();
    expect(catalog.truncated).toBe(true);
    expect(catalog.models.map(m => m.id)).toEqual(models.map(m => m.slug));
  });

  it.each(['[provider]\nmodel = "nested"', 'model = "../invalid"', 'notes = """\nmodel = "embedded"\n"""',
    'model = "not valid"', '# model = "comment"'])("ignores non-default TOML %s", async text => {
    writeFileSync(config, text);
    expect((await adapter.refreshModels()).defaultModel).toBeNull();
  });
});
