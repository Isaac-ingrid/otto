/**
 * Entry point for running the steward on a plain Node process (VPS, home server, laptop).
 *
 * Everything above this file is the Worker as deployed to Cloudflare: `src/index.ts` routes,
 * `src/steward.ts` is the Durable Object, the Agents SDK and pi-durable run unchanged. This
 * file supplies the platform they expect — a SQLite-backed `ctx.storage`, an alarm timer, a
 * `WebSocketPair`, and an `env` with the same bindings `wrangler.jsonc` declares.
 *
 *   OTTO_DB_PATH   SQLite file (default ./data/steward.sqlite)
 *   PORT          listen port (default 8787)
 *   HOST          bind address (default 0.0.0.0)
 *   .dev.vars     SERVER_KEY / LOGIN_PASSWORD / STEWARD_MODEL / DAILY_BUDGET_USD ...
 */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { LocalMediaStore } from "./local-media-store.ts";
import { migrationGate } from "./migration.ts";
import { installGlobals } from "./globals.ts";
import { createAssets, createRateLimiter, loadVars, parsePublicOrigin } from "./env.ts";
import { createNamespace } from "./namespace.ts";
import { HostRuntime } from "./runtime.ts";
import { startServer } from "./server.ts";
import { NodeDurableObjectId, NodeDurableObjectState } from "./state.ts";
import { NodeDurableObjectStorage } from "./storage.ts";
import { configureTcpEgress } from "./tcp.ts";

installGlobals();
// Before any outbound request: the default 250 ms per-address budget is shorter than the
// connect to Cloudflare from a mainland-China host, which turns working calls into ETIMEDOUT.
configureTcpEgress();

const appDir = existsSync(resolve(import.meta.dirname, "../package.json"))
  ? resolve(import.meta.dirname, "..")
  : resolve(import.meta.dirname, "../..");
const cwd = process.env.OTTO_CONFIG_DIR ?? resolve(appDir, "../..");

const dbPath = resolve(process.env.OTTO_DB_PATH ?? resolve(appDir, "data/steward.sqlite"));
const port = Number(process.env.PORT ?? 8787);
const hostname = process.env.HOST ?? "0.0.0.0";

await mkdir(dirname(dbPath), { recursive: true });

const authority = migrationGate(dbPath, process.argv.slice(2), process.env.OTTO_LOCAL_CONTROL);
if (!authority) process.exit(0);

const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA synchronous = NORMAL");
db.exec("PRAGMA busy_timeout = 5000");
db.exec("PRAGMA foreign_keys = ON");

const storage = new NodeDurableObjectStorage(db);
const state = new NodeDurableObjectState(new NodeDurableObjectId("owner"), storage);

const vars = await loadVars({ cwd });
if (!vars.OTTO_PUBLIC_ORIGIN && process.env.NODE_ENV === "production") {
  throw new Error("Set OTTO_PUBLIC_ORIGIN to the canonical HTTPS address before starting the public Node host");
}
if (vars.OTTO_PUBLIC_ORIGIN) vars.OTTO_PUBLIC_ORIGIN = parsePublicOrigin(vars.OTTO_PUBLIC_ORIGIN);

// Dynamically imported so `installGlobals()` runs before the Agents SDK module graph loads.
const { default: worker } = await import("../src/index.ts");
const { Steward } = await import("../src/steward.ts");

const uiDir = existsSync(resolve(import.meta.dirname, "../ui/workspace.html"))
  ? resolve(import.meta.dirname, "../ui")
  : resolve(appDir, "ui");

const env: Record<string, unknown> = {
  ...vars,
  MEDIA_STORE: new LocalMediaStore(dbPath+".media"),
  ASSETS: createAssets(uiDir),
  LOGIN_RATE_LIMITER: createRateLimiter(),
  WEBHOOK_RATE_LIMITER: createRateLimiter({ limit: 120, periodMs: 60_000 }),
};

let steward: InstanceType<typeof Steward> | undefined;
env.Steward = createNamespace("Steward", () => {
  if (!steward) throw new Error("steward not constructed");
  return steward;
});

steward = new Steward(state as never, env as never);
const runtime = new HostRuntime(state, steward as never);
runtime.start();

const server = await startServer({
  runtime: runtime as never,
  handler: (request) => worker.fetch(request, env as never),
  port,
  hostname,
});

console.log(`[otto] steward listening on http://${hostname}:${port} (db ${dbPath})`);

process.send?.({ type: "listening" });
let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  console.log(`[otto] ${signal} — shutting down`);
  await runtime.stop();
  server.close();
  db.close();
  authority!.close();
  process.exit(0);
}

process.on("disconnect", () => void shutdown("disconnect"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
