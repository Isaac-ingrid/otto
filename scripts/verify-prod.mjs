#!/usr/bin/env node
/**
 * Read-only production verification suite for Otto Steward (VPS) + Local Connector (`pnpm verify:prod`).
 *
 * Checks (zero secrets read or printed):
 * 1. Local Connector daemon status, approved zero-token probes (`otto probe list`), and desktop
 *    notification state (`otto notify status`).
 * 2. Local vs. remote `steward-node.mjs` SHA-256 bundle alignment.
 * 3. Remote VPS `/opt/otto/doctor.sh` health check (systemd services, TLS cert window, SQLite backup, outbox).
 * 4. Remote SQLite migrations (`050`–`090` tables, columns, and indexes) and connected machine snapshot (`sh_machine`).
 * 5. Zero-secret loopback route liveness & auth/HMAC/session gate checks (`PROD_LOOPBACK_PROBES`).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROD_LOOPBACK_PROBES,
  PROD_SCHEMA_EXPECTATIONS,
} from "../apps/steward/src/prod-verify-manifest.ts";

export { PROD_LOOPBACK_PROBES, PROD_SCHEMA_EXPECTATIONS };

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ottoCli = join(rootDir, "apps", "connector", "bin", "otto.js");
const stewardBundle = join(rootDir, "apps", "steward", "dist", "node", "steward-node.mjs");
const remoteSh = join(rootDir, "deploy", "remote.sh");
const aliyunEnvPath = join(rootDir, "deploy", "aliyun.env");

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function buildRemoteSchemaCheckScript(dbPath = "/var/lib/otto/steward.sqlite") {
  const { tables, columns, indexes } = PROD_SCHEMA_EXPECTATIONS;
  const quotedDbPath = shellQuote(dbPath);
  const tableInClause = tables.map((t) => `'${t}'`).join(",");
  const indexInClause = indexes.map((i) => `'${i}'`).join(",");

  const colsByTable = new Map();
  for (const { table, column } of columns) {
    if (!colsByTable.has(table)) colsByTable.set(table, []);
    colsByTable.get(table).push(column);
  }
  const colQueries = [];
  for (const [table, cols] of colsByTable.entries()) {
    const colIn = cols.map((c) => `'${c}'`).join(",");
    colQueries.push(
      `SELECT 'COL:${table}.' || name FROM pragma_table_info('${table}') WHERE name IN (${colIn}) ORDER BY name;`,
    );
  }

  const sqlBatch = [
    `SELECT 'MIGRATION:' || id FROM _migrations WHERE id='${PROD_SCHEMA_EXPECTATIONS.latestMigration}';`,
    `SELECT 'TABLE:' || name FROM sqlite_master WHERE type='table' AND name IN (${tableInClause}) ORDER BY name;`,
    ...colQueries,
    `SELECT 'IDX:' || name FROM sqlite_master WHERE type='index' AND name IN (${indexInClause}) ORDER BY name;`,
    "SELECT 'FTS:' || (SELECT COUNT(*) FROM sh_thread_fts) || '/' || (SELECT COUNT(*) FROM sh_thread);",
    "SELECT 'STORAGE:inbox=' || (SELECT COUNT(*) FROM event_inbox) || '|outbox=' || (SELECT COUNT(*) FROM outbox) || '|outbound=' || (SELECT COUNT(*) FROM sh_outbound);",
    "SELECT 'MACHINE:' || name || '|online=' || online || '|agents=' || COALESCE(agents,'[]') || '|probes=' || COALESCE(approvedProbes,'[]') FROM sh_machine;",
  ];

  return [
    "set -euo pipefail",
    `sudo -u otto sqlite3 -readonly -bail ${quotedDbPath} <<'SQL'`,
    ...sqlBatch,
    "SQL",
  ].join("\n");
}

export function runVerifyProdCli() {
  let failures = 0;

  const section = (title) => console.log(`\n=== ${title} ===`);
  const pass = (msg) => console.log(`  [OK]   ${msg}`);
  const warn = (msg) => console.log(`  [WARN] ${msg}`);
  const failCheck = (msg) => {
    console.error(`  [FAIL] ${msg}`);
    failures += 1;
  };

  // 1. Local Connector checks
  section("1/4 Local Connector Status & Stage 3/5 CLI");
  try {
    const statusOut = execFileSync(process.execPath, [ottoCli, "status"], {
      cwd: rootDir,
      encoding: "utf8",
    });
    for (const line of statusOut.trim().split("\n")) {
      console.log(`    ${line}`);
    }
    if (statusOut.includes("daemon:   running")) {
      pass("Local Connector daemon is running");
    } else {
      warn("Local Connector daemon is not running (`pnpm connector:restart` to start/reload)");
    }
    const probeOut = execFileSync(process.execPath, [ottoCli, "probe", "list"], {
      cwd: rootDir,
      encoding: "utf8",
    }).trim();
    console.log(`    ${probeOut}`);
    const notifyOut = execFileSync(process.execPath, [ottoCli, "notify", "status"], {
      cwd: rootDir,
      encoding: "utf8",
    }).trim();
    console.log(`    ${notifyOut}`);
    pass("`otto probe` and `otto notify` CLI commands operational");
  } catch (err) {
    failCheck(`Local Connector check failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!existsSync(aliyunEnvPath)) {
    failCheck("Missing deploy/aliyun.env — cannot verify remote VPS");
    process.exit(1);
  }

  // 2. Bundle hash & remote doctor.sh
  section("2/4 Cloud VPS Bundle Hash & doctor.sh Health Check");
  const localSha16 = existsSync(stewardBundle)
    ? createHash("sha256").update(readFileSync(stewardBundle)).digest("hex").slice(0, 16)
    : "not_built";

  try {
    const remoteScript = [
      "set -euo pipefail",
      "REMOTE_SHA=$(sha256sum /opt/otto/dist/node/steward-node.mjs | awk '{print substr($1,1,16)}')",
      'echo "REMOTE_SHA=$REMOTE_SHA"',
      "bash /opt/otto/doctor.sh",
    ].join("\n");
    const doctorOut = execFileSync("bash", [remoteSh, remoteScript], {
      cwd: rootDir,
      encoding: "utf8",
    });
    const m = /^REMOTE_SHA=([0-9a-f]+)/m.exec(doctorOut);
    const remoteSha16 = m ? m[1] : "unknown";
    console.log(`    local  steward-node.mjs: ${localSha16}`);
    console.log(`    remote steward-node.mjs: ${remoteSha16}`);
    if (localSha16 !== "not_built" && localSha16 === remoteSha16) {
      pass("Remote VPS Steward bundle matches latest local build");
    } else {
      warn("Remote Steward bundle differs from latest local build — run `pnpm deploy:vps` to sync latest code");
    }
    for (const line of doctorOut.trim().split("\n")) {
      if (!line.startsWith("REMOTE_SHA=")) console.log(`    ${line}`);
    }
    pass("Remote /opt/otto/doctor.sh passed");
  } catch (err) {
    failCheck(`Remote doctor.sh check failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. SQLite migrations (050–094) & machine state
  section(`3/4 Cloud SQLite Migrations (${PROD_SCHEMA_EXPECTATIONS.migrationRange}) & Machine Snapshot`);
  try {
    const sqlOut = execFileSync("bash", [remoteSh, buildRemoteSchemaCheckScript()], {
      cwd: rootDir,
      encoding: "utf8",
    });
    const foundTables = new Set();
    const foundCols = new Set();
    const foundIndexes = new Set();
    let ftsRatio = null;

    for (const line of sqlOut.split("\n").map((l) => l.trim()).filter(Boolean)) {
      if (line.startsWith("TABLE:")) {
        foundTables.add(line.slice("TABLE:".length));
      } else if (line.startsWith("COL:")) {
        foundCols.add(line.slice("COL:".length));
      } else if (line.startsWith("IDX:")) {
        foundIndexes.add(line.slice("IDX:".length));
      } else if (line.startsWith("FTS:")) {
        ftsRatio = line.slice("FTS:".length);
      } else if (line.startsWith("STORAGE:")) {
        console.log(`    storage ${line.slice("STORAGE:".length)}`);
      } else if (line.startsWith("MACHINE:")) {
        console.log(`    ${line.slice("MACHINE:".length)}`);
      }
    }

    const missingTables = PROD_SCHEMA_EXPECTATIONS.tables.filter((t) => !foundTables.has(t));
    const missingCols = PROD_SCHEMA_EXPECTATIONS.columns
      .map(({ table, column }) => `${table}.${column}`)
      .filter((key) => !foundCols.has(key));
    const missingIndexes = PROD_SCHEMA_EXPECTATIONS.indexes.filter((idx) => !foundIndexes.has(idx));
    const gaps = [...missingTables, ...missingCols, ...missingIndexes];
    if (!sqlOut.split(/\r?\n/).includes('MIGRATION:' + PROD_SCHEMA_EXPECTATIONS.latestMigration)) {
      gaps.push(PROD_SCHEMA_EXPECTATIONS.latestMigration);
    }

    if (gaps.length === 0) {
      pass(
        `All ${PROD_SCHEMA_EXPECTATIONS.tables.length} SQLite tables, ${PROD_SCHEMA_EXPECTATIONS.columns.length} columns, and ${PROD_SCHEMA_EXPECTATIONS.indexes.length} indexes (${PROD_SCHEMA_EXPECTATIONS.migrationRange}) present`,
      );
    } else {
      failCheck(
        `Missing SQLite schema items on VPS: ${gaps.join(", ")} (run \`pnpm deploy:vps\` to apply migrations ${PROD_SCHEMA_EXPECTATIONS.migrationRange})`,
      );
    }
    if (ftsRatio) {
      const [ftsCount, threadCount] = ftsRatio.split("/");
      if (ftsCount === threadCount) pass(`FTS5 thread index parity OK (${ftsRatio})`);
      else failCheck(`FTS5 thread index drift detected (${ftsRatio}) — run rebuild_fts in Ops control plane`);
    } else {
      failCheck("Missing FTS5 parity output from remote SQLite inspection");
    }
  } catch (err) {
    failCheck(`Remote SQLite inspection failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 4. Zero-secret loopback route gate verification via Node http.request
  section("4/4 Loopback Route Registration & Auth/HMAC/Session Gate Smoke Test");
  try {
    const probesJson = JSON.stringify(
      PROD_LOOPBACK_PROBES.map(({ method, path }) => [method, path]),
    );
    const probeJs = [
      "const http = require('node:http');",
      `const probes = ${probesJson};`,
      "const check = (method, path) => new Promise((res, rej) => {",
      "  const headers = method === 'POST' ? { 'content-type': 'application/json', 'content-length': 2 } : {};",
      "  const req = http.request({ host: 'localhost', port: 8787, method, path, headers, timeout: 5000 }, (r) => { r.resume(); res(r.statusCode); });",
      "  req.on('timeout', () => req.destroy(new Error('timeout (5000ms) on ' + method + ' ' + path)));",
      "  req.on('error', rej);",
      "  if (method === 'POST') req.write('{}');",
      "  req.end();",
      "});",
      "Promise.all(probes.map(([m, p]) => check(m, p))).then(s => console.log('STATUSES=' + s.join(',')));",
    ].join(" ");
    const smokeOut = execFileSync("bash", [remoteSh, `node -e '${probeJs.replaceAll("'", "'\\''")}'`], {
      cwd: rootDir,
      encoding: "utf8",
    });
    const m = /STATUSES=([0-9,]+)/.exec(smokeOut);
    if (!m) {
      failCheck(`Unexpected HTTP smoke output: ${smokeOut.trim()}`);
    } else {
      const codes = m[1].split(",").map((v) => Number(v));
      if (codes.length !== PROD_LOOPBACK_PROBES.length) {
        failCheck(`Expected ${PROD_LOOPBACK_PROBES.length} status codes, received ${codes.length}: ${smokeOut.trim()}`);
      } else {
        for (let i = 0; i < PROD_LOOPBACK_PROBES.length; i += 1) {
          const probe = PROD_LOOPBACK_PROBES[i];
          const actual = codes[i];
          if (actual === probe.expectedStatus) {
            pass(`${probe.method} ${probe.path} ${probe.gateDescription} (HTTP ${actual})`);
          } else {
            failCheck(
              `${probe.method} ${probe.path} -> HTTP ${actual} (expected ${probe.expectedStatus}; mismatch indicates stale or regressed Steward bundle)`,
            );
          }
        }
      }
    }
  } catch (err) {
    failCheck(`Remote HTTP smoke test failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  console.log(`\nVerification complete (${failures} failure${failures === 1 ? "" : "s"}).`);
  process.exit(failures === 0 ? 0 : 1);
}

function canonicalPathForCompare(p) {
  let resolved = resolve(p);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Fall back to resolved path when target is virtual or inaccessible.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isDirectInvocation(argvEntry = process.argv[1], moduleUrl = import.meta.url) {
  if (!argvEntry) return false;
  return canonicalPathForCompare(argvEntry) === canonicalPathForCompare(fileURLToPath(moduleUrl));
}

if (isDirectInvocation()) {
  runVerifyProdCli();
}
