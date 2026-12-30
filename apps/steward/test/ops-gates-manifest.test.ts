// Focused regression suite for Operational Gates, 050–094 Prod Verification Manifest,
// 070–082 Watermark-Safe Retention, and Bidirectional `/app/api/*` Route Registry parity.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Ledger } from "../src/ledger.ts";
import { createRetentionStore } from "../src/ledger-retention.ts";
import { PROD_LOOPBACK_PROBES, PROD_SCHEMA_EXPECTATIONS } from "../src/prod-verify-manifest.ts";
import { MIGRATIONS, runMigrations, type SqlExecutor } from "../src/schema.ts";
import type { Steward } from "../src/steward.ts";
import {
  WORKSPACE_API_ROUTE_PROBES,
  isKnownWorkspaceApiRoute,
} from "../src/workspace-api-routes.ts";
import { configureAndBind, ownerStub, resetLedgerState, webLogin } from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

const ORIGIN = "https://example.com";

const UI_API_CALLER_MODULES = Object.keys(import.meta.glob("../ui/*.js"))
  .map(path => path.split("/").pop()!).sort();

describe("Ops gates, 050–094 verify-prod manifest, 070–082 retention, and /app/api/* route parity", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("rolls back all five 089 tables with its migration record on a late DDL failure", async () => {
    const stub = env.Steward.get(env.Steward.idFromName("test-atomic-089-" + crypto.randomUUID()));
    await runInDurableObject(stub, async (instance: Steward) => {
      const sql = (instance as unknown as { sql: SqlExecutor }).sql.bind(instance);
      const tx = <T>(fn: () => T) => (instance as unknown as { ctx: DurableObjectState }).ctx.storage.transactionSync(fn);
      const last = MIGRATIONS.find(m => m.id === "089_external_delegation_and_slack")!;
      const fault = { id: last.id, up(db: SqlExecutor) { last.up(db); throw new Error("after_ddl"); } };
      expect(() => runMigrations(sql, [fault], tx)).toThrow("after_ddl");
      expect(sql`SELECT id FROM _migrations WHERE id=${last.id}`).toHaveLength(0);
      expect(sql`SELECT name FROM sqlite_master WHERE type='table' AND (name GLOB 'sh_external_*' OR name GLOB 'sh_slack_*')`).toHaveLength(0);
      runMigrations(sql, [last], tx);
      runMigrations(sql, [last], tx);
      expect(sql`SELECT id FROM _migrations WHERE id=${last.id}`).toHaveLength(1);
      expect(sql`SELECT name FROM sqlite_master WHERE type='table' AND (name GLOB 'sh_external_*' OR name GLOB 'sh_slack_*')`).toHaveLength(5);
    });
  });

  it("verify-prod manifest (050–094) stays in lockstep with fresh SQLite migrations and zero-credential loopback gates", async () => {
    const id = env.Steward.idFromName(`test-prod-manifest-${crypto.randomUUID()}`);
    const stub = env.Steward.get(id);
    await runInDurableObject(stub, async (instance: Steward) => {
      const sql = (instance as unknown as { sql: SqlExecutor }).sql.bind(instance);
      const tx = <T>(fn: () => T): T =>
        (instance as unknown as { ctx: DurableObjectState }).ctx.storage.transactionSync(fn);
      expect(MIGRATIONS.at(-2)?.id).toBe("093_bounded_media_annotations");
      expect(PROD_SCHEMA_EXPECTATIONS.migrationRange).toBe("050–094");
      expect(MIGRATIONS.at(-1)?.id).toBe("094_thread_deletion_and_usage_attribution");
      expect(PROD_SCHEMA_EXPECTATIONS.latestMigration).toBe(MIGRATIONS.at(-1)?.id);
      expect(PROD_SCHEMA_EXPECTATIONS.indexes).toContain("idx_role_suggestion_owner_dedup");
      expect(PROD_SCHEMA_EXPECTATIONS.tables).toEqual(expect.arrayContaining(["sh_watch_observation","sh_intent_watch"]));
      expect(isKnownWorkspaceApiRoute("POST","/app/api/intent-watches")).toBe(true);
      expect(PROD_SCHEMA_EXPECTATIONS.indexes).toContain("idx_consult_request_root");
      expect(PROD_SCHEMA_EXPECTATIONS.tables).toEqual(expect.arrayContaining(["sh_consult_root","sh_consult_request"]));
      expect(PROD_SCHEMA_EXPECTATIONS.indexes).toContain("idx_thread_constraint_active");
      expect(PROD_SCHEMA_EXPECTATIONS.indexes).toContain("idx_role_playbook_active");
      for (const path of ["/app/api/playbook","/app/api/council"]) expect(isKnownWorkspaceApiRoute("POST",path)).toBe(true);
      expect(MIGRATIONS.some(m => m.id === "084_thread_workflow_facets")).toBe(true);
      expect(isKnownWorkspaceApiRoute("PATCH", "/app/api/threads/t_probe/workflow")).toBe(true);
      runMigrations(sql, MIGRATIONS, tx);

      for (const table of ["sh_thread_deletion","sh_deleted_worker","sh_artifact_share_copy", "sh_artifact_feedback_link", "sh_artifact_feedback_item", "sh_artifact_media", "sh_model_backup", "sh_model_recovery", "sh_idle_maintenance", "sh_external_bot", "sh_external_request", "sh_slack_installation", "sh_slack_reply_binding", "sh_slack_reply_outbox", "sh_consult_root", "sh_consult_request"]) {
        const actual = sql<{ name: string }>`SELECT name FROM pragma_table_info(${table}) ORDER BY cid`;
        expect(PROD_SCHEMA_EXPECTATIONS.columns.filter(c => c.table === table).map(c => c.column))
          .toEqual(actual.map(c => c.name));
      }
      expect(sql<{name:string}>`SELECT name FROM pragma_index_info('idx_consult_request_root') ORDER BY seqno`)
        .toEqual([{name:"rootRequestId"}, {name:"status"}]);

      const tables = new Set(
        sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`.map((r) => r.name),
      );
      for (const table of PROD_SCHEMA_EXPECTATIONS.tables) {
        expect(tables.has(table), `missing expected prod table: ${table}`).toBe(true);
      }

      const colsCache = new Map<string, Set<string>>();
      for (const { table, column } of PROD_SCHEMA_EXPECTATIONS.columns) {
        let cols = colsCache.get(table);
        if (!cols) {
          cols = new Set(
            sql<{ name: string }>`SELECT name FROM pragma_table_info(${table})`.map((r) => r.name),
          );
          colsCache.set(table, cols);
        }
        expect(cols.has(column), `missing expected prod column: ${table}.${column}`).toBe(true);
      }

      const indexes = new Set(
        sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'index'`.map((r) => r.name),
      );
      for (const indexName of PROD_SCHEMA_EXPECTATIONS.indexes) {
        expect(indexes.has(indexName), `missing expected prod index: ${indexName}`).toBe(true);
      }
    });

    for (const probe of PROD_LOOPBACK_PROBES) {
      const res = await SELF.fetch(`${ORIGIN}${probe.path}`, {
        method: probe.method,
        ...(probe.method === "POST"
          ? { headers: { "content-type": "application/json" }, body: "{}" }
          : {}),
      });
      expect(res.status, `${probe.method} ${probe.path} (${probe.gateDescription})`).toBe(
        probe.expectedStatus,
      );
    }
  });

  it("retention.prune & storageHealth cover 070–074 tables with single-source dryRun parity and partial-schema resilience", async () => {
    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const now = Date.now();
      const old20d = now - 20 * 86_400_000;
      const old40d = now - 40 * 86_400_000;

      const tActive = instance.ledger.threads.create({ title: "活跃事项", goal: "keep active diagnosis" });
      const tArchClean = instance.ledger.threads.create({ title: "已归档事项（可清理）", goal: "prune old diagnosis" });
      const tArchOpenSug = instance.ledger.threads.create({ title: "已归档但仍有待处理建议", goal: "keep diagnosis" });
      instance.sql`UPDATE sh_thread SET archived = 1 WHERE threadId IN (${tArchClean.threadId}, ${tArchOpenSug.threadId})`;

      instance.sql`
        INSERT INTO sh_resident_role (roleId, slug, name, soulText, createdAt, updatedAt)
        VALUES ('role_ret_1', 'gatekeeper', 'PR Gatekeeper', 'Review every PR carefully', ${old40d}, ${now})
      `;
      instance.sql`
        INSERT INTO sh_managed_skill (skillId, slug, name, description, markdown, sha256, createdAt, updatedAt)
        VALUES ('skl_ret_1', 'sec-check', 'Security Check', 'Checklist', '# Security\n- check auth\n', ${"a".repeat(64)}, ${old40d}, ${now})
      `;
      instance.sql`
        INSERT INTO sh_usage_event (day, at, category, kind, operationId, threadId, provider, modelId, costUsd, tokens)
        VALUES ('2026-12-14', ${now}, 'chat', 'user', 'user:ret_1', ${tActive.threadId}, 'faux', 'faux-1', 0.01, 120)
      `;
      instance.sql`
        INSERT INTO sh_thread_dep (edgeId, threadId, dependsOnThreadId, satisfyOn, status, createdAt, createdBy)
        VALUES ('dep_ret_1', ${tActive.threadId}, ${tArchClean.threadId}, 'report_done', 'satisfied', ${old40d}, 'user:ret')
      `;

      const insertArt = (artifactId: string, threadId: string, kind: string, createdAt: number) => {
        instance.sql`
          INSERT INTO sh_artifact (artifactId, threadId, kind, summary, content, byteLength, sha256, createdAt)
          VALUES (${artifactId}, ${threadId}, ${kind}, 'diag summary', '{"findings":[]}', 15, ${"b".repeat(64)}, ${createdAt})
        `;
      };
      insertArt("art_diag_active_old", tActive.threadId, "diagnosis", old40d);
      insertArt("art_bp_arch_old", tArchClean.threadId, "blueprint", old40d);
      insertArt("art_patch_arch_old", tArchClean.threadId, "patch", old40d);
      insertArt("art_diag_proj_ref", tArchClean.threadId, "diagnosis", old40d);
      insertArt("art_diag_xthread_ref", tArchClean.threadId, "diagnosis", old40d);
      insertArt("art_diag_arch_recent", tArchClean.threadId, "diagnosis", old20d);
      insertArt("art_diag_arch_prune_1", tArchClean.threadId, "diagnosis", old40d);
      insertArt("art_diag_arch_prune_2", tArchClean.threadId, "diagnosis", old40d);
      insertArt("art_diag_same_thread_sug", tArchOpenSug.threadId, "diagnosis", old40d);

      instance.sql`
        INSERT INTO sh_project (projectId, slug, name, status, specText, blueprintArtifactId, createdAt, updatedAt)
        VALUES ('prj_ret_1', 'ret-proj', 'Retention Project', 'active', 'Shared spec', 'art_diag_proj_ref', ${old40d}, ${now})
      `;

      const insertSug = (
        id: string,
        status: string,
        threadId: string | null,
        createdAt: number,
        decidedAt: number | null,
        quietUntil: number | null,
        proposedActionJson: string | null = null,
      ) => {
        instance.sql`
          INSERT INTO sh_role_suggestion (
            suggestionId, roleId, dedupeKey, severity, title, rationale, threadId,
            proposedActionJson, provenance, status, quietUntil, createdAt, decidedAt
          )
          VALUES (
            ${id}, 'role_ret_1', ${`dk_${id}`}, 'info', 'Title', 'Rationale', ${threadId},
            ${proposedActionJson}, 'route:r1', ${status}, ${quietUntil}, ${createdAt}, ${decidedAt}
          )
        `;
      };
      insertSug("sug_pending_same_thread", "pending", tArchOpenSug.threadId, old40d, null, null);
      insertSug(
        "sug_pending_xthread_cite",
        "pending",
        tActive.threadId,
        old40d,
        null,
        null,
        JSON.stringify({ kind: "launch_plan", addressesFindings: ["art_diag_xthread_ref#0"] }),
      );
      insertSug("sug_snoozed_old", "snoozed", null, old40d, old40d, null);
      insertSug("sug_dismissed_quiet_active", "dismissed", null, old40d, old40d, now + 3_600_000);
      insertSug("sug_accepted_recent", "accepted", null, old20d, old20d, null);
      insertSug("sug_dismissed_quiet_expired", "dismissed", null, old40d, old40d, now - 60_000);
      insertSug("sug_accepted_old", "accepted", null, old40d, old40d, null);
      insertSug("sug_failed_old", "failed", null, old40d, old40d, null);

      instance.sql`
        INSERT INTO sh_skipped_event (id, source, eventKey, summary, payloadJson, receivedAt, replayedAt)
        VALUES
          ('skip_unreplayed_old', 'github', 'gh:1', 'unreplayed', '{}', ${old40d}, NULL),
          ('skip_replayed_recent', 'github', 'gh:2', 'recent replay', '{}', ${old40d}, ${old20d}),
          ('skip_replayed_old', 'github', 'gh:3', 'old replay', '{}', ${old40d}, ${old40d})
      `;

      instance.ledger.recipes.upsert({
        recipeId: "ret-storage-test",
        label: "Retention Storage Test",
        description: "Verify sh_squad_recipe storageHealth coverage",
        spec: { buildStage: {} },
      });

      const healthBefore = instance.ledger.retention.storageHealth();
      const byTable = new Map(healthBefore.tables.map((m) => [m.table, m]));
      for (const table of [
        "sh_usage_event",
        "sh_role_suggestion",
        "sh_skipped_event",
        "sh_resident_role",
        "sh_project",
        "sh_managed_skill",
        "sh_thread_dep",
        "sh_squad_recipe",
      ]) {
        const metric = byTable.get(table);
        expect(metric, `storageHealth missing ${table}`).toBeDefined();
        expect(metric!.rows, `${table} rows`).toBeGreaterThan(0);
        expect(metric!.estimatedBytes, `${table} estimatedBytes`).toBeGreaterThan(0);
      }

      const dry = instance.ledger.retention.prune({ nowMs: now, dryRun: true });
      expect(dry).toMatchObject({
        dryRun: true,
        roleSuggestions: 3,
        skippedEvents: 1,
        archivedDiagnosisArtifacts: 2,
      });

      const pruned = instance.ledger.retention.prune({ nowMs: now });
      expect(pruned).toMatchObject({
        dryRun: false,
        roleSuggestions: dry.roleSuggestions,
        skippedEvents: dry.skippedEvents,
        archivedDiagnosisArtifacts: dry.archivedDiagnosisArtifacts,
      });

      expect(
        instance.sql<{ suggestionId: string }>`SELECT suggestionId FROM sh_role_suggestion ORDER BY suggestionId`.map(
          (r) => r.suggestionId,
        ),
      ).toEqual([
        "sug_accepted_recent",
        "sug_dismissed_quiet_active",
        "sug_pending_same_thread",
        "sug_pending_xthread_cite",
        "sug_snoozed_old",
      ]);

      expect(
        instance.sql<{ id: string }>`SELECT id FROM sh_skipped_event ORDER BY id`.map((r) => r.id),
      ).toEqual(["skip_replayed_recent", "skip_unreplayed_old"]);

      expect(
        instance.sql<{ artifactId: string }>`SELECT artifactId FROM sh_artifact ORDER BY artifactId`.map(
          (r) => r.artifactId,
        ),
      ).toEqual([
        "art_bp_arch_old",
        "art_diag_active_old",
        "art_diag_arch_recent",
        "art_diag_proj_ref",
        "art_diag_same_thread_sug",
        "art_diag_xthread_ref",
        "art_patch_arch_old",
      ]);
    });

    // Partial-schema check (pre-070 DB with sh_artifact + sh_thread but without sh_project or sh_role_suggestion)
    const partialId = env.Steward.idFromName(`test-partial-ret-${crypto.randomUUID()}`);
    await runInDurableObject(env.Steward.get(partialId), async (instance: Steward) => {
      const sql = (instance as unknown as { sql: SqlExecutor }).sql.bind(instance);
      const tx = <T>(fn: () => T): T =>
        (instance as unknown as { ctx: DurableObjectState }).ctx.storage.transactionSync(fn);
      const pre070 = MIGRATIONS.filter((m) => Number(m.id.slice(0, 3)) < 70);
      runMigrations(sql, pre070, tx);
      const now = Date.now();
      const old40d = now - 40 * 86_400_000;
      sql`INSERT INTO sh_thread (threadId, title, goal, state, archived, createdAt, lastActivityAt) VALUES ('t_pre70', 'Old', '', 'idle', 1, ${old40d}, ${old40d})`;
      sql`INSERT INTO sh_artifact (artifactId, threadId, kind, summary, content, byteLength, sha256, createdAt) VALUES ('art_pre70', 't_pre70', 'diagnosis', 's', '{}', 2, ${"c".repeat(64)}, ${old40d})`;

      const store = createRetentionStore({ sql: sql as unknown as InternalSteward["sql"], tx, now: () => now });
      expect(store.prune({ nowMs: now, dryRun: true }).archivedDiagnosisArtifacts).toBe(1);
      expect(store.prune({ nowMs: now }).archivedDiagnosisArtifacts).toBe(1);
    });
  });

  it("keeps workspace-api-routes.ts in bidirectional lockstep with handleWorkspaceApi and shipped UI callers", async () => {
    for (const probe of [
      { method: "GET", path: "/app/api/threads/t_probe/cleanup-impact" },
      { method: "POST", path: "/app/api/threads/archive-preview" },
      { method: "POST", path: "/app/api/threads/archive-batch" },
    ]) {
      expect(WORKSPACE_API_ROUTE_PROBES).toContainEqual(probe);
      expect(PROD_LOOPBACK_PROBES).toContainEqual(expect.objectContaining({ ...probe, expectedStatus: 401 }));
    }
    expect(WORKSPACE_API_ROUTE_PROBES).toContainEqual({ method: "POST", path: "/app/api/handoff" });
    for (const method of ["GET","POST"]) expect(WORKSPACE_API_ROUTE_PROBES).toContainEqual({ method, path: "/app/api/settings/external" });
    expect(WORKSPACE_API_ROUTE_PROBES).toContainEqual({ method: "POST", path: "/app/api/workers/w_probe/review" });
    // 1. Forward contract: every probe in WORKSPACE_API_ROUTE_PROBES is recognized, 401s unauthenticated,
    //    and never hits method_not_allowed (405) or unknown-static-route 404 when authenticated.
    for (const probe of WORKSPACE_API_ROUTE_PROBES) {
      expect(isKnownWorkspaceApiRoute(probe.method, probe.path), `${probe.method} ${probe.path}`).toBe(true);
      const unauth = await SELF.fetch(`${ORIGIN}${probe.path}`, {
        method: probe.method,
        ...(probe.method !== "GET" ? { headers: { "content-type": "application/json" }, body: "{}" } : {}),
      });
      expect(unauth.status, `unauth ${probe.method} ${probe.path}`).toBe(401);
    }

    const cookie = await webLogin();
    const { csrf } = (await (
      await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } })
    ).json()) as { csrf: string };

    for (const probe of WORKSPACE_API_ROUTE_PROBES) {
      const res = await SELF.fetch(`${ORIGIN}${probe.path}`, {
        method: probe.method,
        headers: {
          cookie,
          ...(probe.method !== "GET"
            ? { origin: ORIGIN, "content-type": "application/json", "x-csrf-token": csrf }
            : {}),
        },
        ...(probe.method !== "GET" ? { body: "{}" } : {}),
      });
      expect(res.status, `auth ${probe.method} ${probe.path} should not 405`).not.toBe(405);
      if (probe.method === "GET" && !probe.path.includes("_probe")) {
        expect(res.status, `static GET ${probe.path} should not 404`).not.toBe(404);
      }
      // Static POST routes must never fall through to `workspace-api.ts:1430` (`404 not_found`).
      // `/app/api/machines/revoke` intentionally returns `404 not_found` when `deviceId` is absent.
      if (
        probe.method === "POST" &&
        !probe.path.includes("_probe") &&
        probe.path !== "/app/api/machines/revoke" &&
        res.status === 404
      ) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        expect(body?.error, `static POST ${probe.path} hit fallback 404 not_found`).not.toBe("not_found");
      }
    }

    // 2. Reverse contract A (both workerd & node): every concrete `/app/api/...` path referenced in shipped UI JS
    //    assets must be registered in `isKnownWorkspaceApiRoute`.
    const assertUiSourceRoutesRegistered = (scriptName: string, source: string) => {
      for (const m of source.matchAll(/(['"`])(\/app\/api\/[^'"`\s]+)\1/g)) {
        const rawExpr = m[2]!;
        if (rawExpr.startsWith("/app/api/${")) continue; // generic helper wrapper `/app/api/${path}`
        const samplePath = rawExpr
          .replace(/\$\{[^}]+\}/g, "probe_id")
          .split("?")[0]!;
        const matched = (["GET", "POST", "PATCH", "PUT"] as const).some((verb) =>
          isKnownWorkspaceApiRoute(verb, samplePath),
        );
        expect(matched, `UI module ${scriptName} calls unregistered route: ${rawExpr} -> ${samplePath}`).toBe(true);
      }
    };
    for (const scriptName of UI_API_CALLER_MODULES) {
      const assetRes = await env.ASSETS.fetch(new Request(`https://assets.invalid/${scriptName}`));
      expect(assetRes.ok, `asset ${scriptName}`).toBe(true);
      assertUiSourceRoutesRegistered(scriptName, await assetRes.text());
    }

    // 3. Reverse contract B & verify-prod.mjs live import (Node runtime where source tree is readable):
    //    - Auto-scan ALL `apps/steward/ui/*.js` so newly added UI modules cannot escape the allowlist.
    //    - Verify every static literal AND dynamic regex route in `src/workspace-api.ts` is registered.
    //    - Dynamically import `scripts/verify-prod.mjs` to ensure Node `.mjs -> .ts` compatibility,
    //      `dbPath` shell quoting, SQL generation completeness, and Windows case-insensitive `isDirectInvocation`.
    try {
      const fsMod = await import("node:fs");
      const urlMod = await import("node:url");
      const pathMod = await import("node:path");

      const uiDir = urlMod.fileURLToPath(new URL("../ui", import.meta.url));
      if (fsMod.existsSync(uiDir)) {
        const uiFiles = fsMod.readdirSync(uiDir).filter((f) => f.endsWith(".js"));
        expect(uiFiles.length).toBeGreaterThanOrEqual(UI_API_CALLER_MODULES.length);
        for (const file of uiFiles) {
          assertUiSourceRoutesRegistered(file, fsMod.readFileSync(pathMod.join(uiDir, file), "utf8"));
        }
      }

      const srcPath = urlMod.fileURLToPath(new URL("../src/workspace-api.ts", import.meta.url));
      if (fsMod.existsSync(srcPath)) {
        const apiSrc = fsMod.readFileSync(srcPath, "utf8");
        const literals = new Set(
          [...apiSrc.matchAll(/url\.pathname\s*===\s*["'](\/app\/api\/[^"']+)["']/g)].map((m) => m[1]!),
        );
        expect(literals.size).toBeGreaterThanOrEqual(35);
        for (const pathname of literals) {
          const matched = (["GET", "POST", "PATCH", "PUT"] as const).some((verb) =>
            isKnownWorkspaceApiRoute(verb, pathname),
          );
          expect(matched, `workspace-api.ts pathname missing from workspace-api-routes.ts: ${pathname}`).toBe(true);
        }

        // Also scan dynamic `/^\/app\/api\/...$/` route regexes in `workspace-api.ts`.
        const regexBodies = new Set(
          [...apiSrc.matchAll(/\/\^\\\/app\\\/api\\\/([^\n]+?)\$\//g)].map((m) => m[1]!),
        );
        expect(regexBodies.size).toBeGreaterThanOrEqual(10);
        for (const body of regexBodies) {
          // Expand simple alternations like `(list|read|write|delete)` or `(?:\/(?:archive|stop))?` into concrete sample paths.
          const unescaped = `/app/api/${body.replaceAll("\\/", "/")}`
            .replace(/\(\?:\\?\/\(\?:([^)]+)\)\)\?/g, "")
            .replace(/\(\[[^\]]+\]\{[^}]+\}\)/g, "probe_id")
            .replace(/\[[^\]]+\]\{[^}]+\}/g, "probe_id");
          const altMatch = /\((?:\?:)?([a-z-]+(?:\|[a-z-]+)+)\)/.exec(unescaped);
          const samples = altMatch
            ? altMatch[1]!.split("|").map((alt) => unescaped.replace(altMatch[0], alt))
            : [unescaped];
          for (const sample of samples) {
            const matched = (["GET", "POST", "PATCH", "PUT"] as const).some((verb) =>
              isKnownWorkspaceApiRoute(verb, sample),
            );
            expect(matched, `workspace-api.ts dynamic regex missing from workspace-api-routes.ts: ${body} -> ${sample}`).toBe(true);
          }
        }
      }

      const verifyProdPath = urlMod.fileURLToPath(new URL("../../../scripts/verify-prod.mjs", import.meta.url));
      if (fsMod.existsSync(verifyProdPath)) {
        const verifyProdUrl = urlMod.pathToFileURL(verifyProdPath).href;
        const verifyProd = (await import(verifyProdUrl)) as {
          buildRemoteSchemaCheckScript: (dbPath?: string) => string;
          isDirectInvocation: (argvEntry?: string, moduleUrl?: string) => boolean;
        };
        const quotedScript = verifyProd.buildRemoteSchemaCheckScript("/tmp/otto db's.sqlite");
        expect(quotedScript).toContain("'/tmp/otto db'\\''s.sqlite'");
        expect(quotedScript.match(/sqlite3 -readonly -bail/g)?.length).toBe(1);
        expect(quotedScript).toContain(PROD_SCHEMA_EXPECTATIONS.latestMigration);
        for (const table of PROD_SCHEMA_EXPECTATIONS.tables) {
          expect(quotedScript, `verify-prod SQL missing table ${table}`).toContain(`'${table}'`);
        }
        for (const { table, column } of PROD_SCHEMA_EXPECTATIONS.columns) {
          expect(quotedScript, `verify-prod SQL missing col table ${table}`).toContain(`'COL:${table}.'`);
          expect(quotedScript, `verify-prod SQL missing col ${table}.${column}`).toContain(`'${column}'`);
        }
        for (const indexName of PROD_SCHEMA_EXPECTATIONS.indexes) {
          expect(quotedScript, `verify-prod SQL missing index ${indexName}`).toContain(`'${indexName}'`);
        }
        expect(verifyProd.isDirectInvocation(verifyProdPath, verifyProdUrl)).toBe(true);
        expect(verifyProd.isDirectInvocation(undefined, verifyProdUrl)).toBe(false);
        if (process.platform === "win32") {
          expect(verifyProd.isDirectInvocation(verifyProdPath.toLowerCase(), verifyProdUrl)).toBe(true);
        }
      }
    } catch (err) {
      // Only ignore sandboxed workerd VFS lacking node:fs; never swallow real assertion failures on Node.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/node:fs|Cannot find module|not implemented|virtual/i.test(msg)) {
        throw err;
      }
    }
  });
});
