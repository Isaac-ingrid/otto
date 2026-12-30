// Stage 1 Resident Roles ledger unit & SQLite isolation tests: suggestion cooldown/snooze expiry,
// lifecycle guards, successor pattern-route scope checks, externalRef unarchive safety, and role-layer notes.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";
import { ROLE_CAP_PER_ROLE } from "../src/notes.ts";
import { configureAndBind, ownerStub, resetLedgerState } from "./helpers.ts";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("Stage 1 ledger: Role lifecycle, suggestions cooldown/snooze, and notes isolation", () => {
  it("handles suggestion dedupe refresh, automatic snooze expiry reopen, and 30d dismissal cooldown", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);

      ledger.roles.upsert({
        roleId: "role_pr",
        slug: "pr-guard",
        name: "PR 守门员",
        soulText: "负责筛选 PR。",
        scopeMode: "all_repos",
        scopedRepoIds: [],
        allowedToolPreset: "triage_readonly",
      });

      const first = ledger.roleSuggestions.record({
        roleId: "role_pr",
        dedupeKey: "pr:otto#1",
        severity: "warn",
        title: "检查 PR #1",
        rationale: "初版理由",
        provenance: "route:rt_1",
        proposedAction: { kind: "create_thread", title: "审查 PR #1" },
      });
      expect(first.outcome).toBe("created");

      const refreshed = ledger.roleSuggestions.record({
        roleId: "role_pr",
        dedupeKey: "pr:otto#1",
        severity: "urgent",
        title: "检查 PR #1（更新）",
        rationale: "补充理由",
        provenance: "route:rt_1",
        proposedAction: { kind: "create_thread", title: "审查 PR #1" },
      });
      expect(refreshed.outcome).toBe("refreshed");
      expect(refreshed.suggestion.suggestionId).toBe(first.suggestion.suggestionId);
      expect(refreshed.suggestion.rationale).toBe("补充理由");
      // Plan §4.2 / ADR-0010 Decision 7 (M1): pending/snoozed refresh updates ONLY rationale, keeping action & severity immutable.
      expect(refreshed.suggestion.severity).toBe("warn");
      expect(refreshed.suggestion.title).toBe("检查 PR #1");
      expect(refreshed.suggestion.createdAt).toBe(first.suggestion.createdAt);

      // Snooze hides pending count, then automatically reopens once snoozedUntil expires
      const snoozed = ledger.roleSuggestions.snooze("role_pr", first.suggestion.suggestionId);
      expect(snoozed.status).toBe("snoozed");
      expect(ledger.roleSuggestions.pendingCountsByRole().get("role_pr") ?? 0).toBe(0);

      sql`UPDATE sh_role_suggestion SET snoozedUntil = ${Date.now() - 1000} WHERE suggestionId = ${first.suggestion.suggestionId}`;
      expect(ledger.roleSuggestions.pendingCountsByRole().get("role_pr")).toBe(1);
      expect(ledger.roleSuggestions.get(first.suggestion.suggestionId)?.status).toBe("pending");
      expect(ledger.roleSuggestions.list("role_pr", "pending")).toHaveLength(1);

      const dismissed = ledger.roleSuggestions.dismiss("role_pr", first.suggestion.suggestionId);
      expect(dismissed.status).toBe("dismissed");
      expect(dismissed.quietUntil).toBeGreaterThan(Date.now());

      const suppressed = ledger.roleSuggestions.record({
        roleId: "role_pr",
        dedupeKey: "pr:otto#1",
        title: "再次触发",
        rationale: "不应冒出",
        provenance: "route:rt_1",
      });
      expect(suppressed.outcome).toBe("suppressed_cooldown");
      expect(suppressed.suggestion.status).toBe("dismissed");

      // Once quietUntil has passed, the same key resets to pending.
      sql`UPDATE sh_role_suggestion SET quietUntil = ${Date.now() - 1000} WHERE suggestionId = ${first.suggestion.suggestionId}`;
      const reopened = ledger.roleSuggestions.record({
        roleId: "role_pr",
        dedupeKey: "pr:otto#1",
        title: "冷静期后重开",
        rationale: "恢复建议",
        provenance: "route:rt_1",
      });
      expect(reopened.outcome).toBe("created");
      expect(reopened.suggestion.suggestionId).toBe(first.suggestion.suggestionId);
      expect(reopened.suggestion.status).toBe("pending");
      expect(reopened.suggestion.createdAt).toBeGreaterThan(first.suggestion.createdAt);
    });
  });

  it("enforces role-layer note caps, pressure tracking, trust guards, and strict cross-role/list isolation", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      const { notes } = ledger;

      expect(notes.commit({ text: "missing role", kind: "fact", source: "user_said", layer: "role" }).ok).toBe(false);
      expect(
        notes.commit({
          text: "mixed scopes",
          kind: "fact",
          source: "user_said",
          layer: "role",
          scopeRoleId: "role_a",
          scopeRepoId: "repo-a",
        }).ok,
      ).toBe(false);
      expect(
        notes.commit({
          text: "project with role",
          kind: "fact",
          source: "user_said",
          layer: "project",
          scopeRepoId: "repo-a",
          scopeRoleId: "role_a",
        }).ok,
      ).toBe(false);

      const p1 = notes.commit({
        text: "Repo-A 工程基线",
        kind: "convention",
        source: "user_said",
        layer: "project",
        scopeRepoId: "repo-a",
      });
      const a1 = notes.commit({
        text: "Role Alpha 专用发布检查表，注意数据库迁移安全",
        kind: "convention",
        source: "user_said",
        layer: "role",
        scopeRoleId: "role_a",
        confirmed: true,
      });
      const b1 = notes.commit({
        text: "Role Beta 专用流水线配置说明，只看单元测试",
        kind: "convention",
        source: "user_said",
        layer: "role",
        scopeRoleId: "role_b",
      });
      expect(p1.ok && a1.ok && b1.ok).toBe(true);
      if (!a1.ok || !b1.ok) throw new Error("setup failed");

      expect(notes.renderResidentSection()).not.toContain("Alpha");
      expect(notes.renderRoleNotesSection("role_a")).toContain("Alpha");
      expect(notes.renderRoleNotesSection("role_a")).not.toContain("Beta");
      // Reply change-report relay never leaks role-layer notes into Home or other Roles
      const homeRelay = notes.renderPendingForReply();
      expect(homeRelay.text).not.toContain("Alpha");
      expect(homeRelay.text).not.toContain("Beta");
      notes.markPendingReported(homeRelay.upTo);
      expect(notes.renderPendingForReply("role_a").text).toContain("Alpha");
      expect(notes.renderPendingForReply("role_a").text).not.toContain("Beta");
      expect(notes.list().some((n) => n.layer === "role")).toBe(false);
      expect(notes.list({ layer: "all", scopeRepoId: "repo-a" }).some((n) => n.layer === "role")).toBe(false);
      expect(notes.list({ layer: "role", scopeRoleId: "role_a" })).toHaveLength(1);
      expect(notes.search("专用", { roleIds: ["role_a"] }).map((n) => n.noteId)).toEqual([a1.note.noteId]);
      expect(notes.search("专用").some((n) => n.layer === "role")).toBe(false);
      expect(notes.search("专用", { repoIds: ["repo-a"], includeAllRoles: true }).some((n) => n.layer === "role")).toBe(false);
      expect(ledger.search.query({ q: "Alpha", scope: "memory" }).items).toHaveLength(0);

      const propB = notes.propose({
        text: "Role Alpha 专用发布检查表，注意数据库迁移细节",
        kind: "convention",
        source: "user_said",
        layer: "role",
        scopeRoleId: "role_b",
      });
      expect(propB.similar.some((n) => n.scopeRoleId === "role_a")).toBe(false);

      const blocked = notes.commit(
        {
          text: "未经证实的覆盖尝试",
          kind: "convention",
          source: "inferred",
          layer: "role",
          scopeRoleId: "role_a",
        },
        { supersedes: [a1.note.noteId] },
      );
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.code).toBe("trust");

      const fill = notes.commit({
        text: "填".repeat(ROLE_CAP_PER_ROLE - b1.note.bytes),
        kind: "fact",
        source: "user_said",
        layer: "role",
        scopeRoleId: "role_b",
      });
      expect(fill.ok).toBe(true);
      const overflow = notes.commit({
        text: "角色记忆超限后的延后写入请求",
        kind: "fact",
        source: "user_said",
        layer: "role",
        scopeRoleId: "role_b",
        evidence: "user:om_role_b",
      });
      expect(overflow.ok).toBe(false);
      if (!overflow.ok) expect(overflow.code).toBe("capacity");
      const pressureRows = sql<{ layer: string; scope_repoId: string }>`SELECT layer, scope_repoId FROM sh_note_pressure`;
      expect(pressureRows).toEqual([{ layer: "role", scope_repoId: "role_b" }]);
      expect(notes.usage().roles?.find((r) => r.scopeRoleId === "role_b")?.usedChars).toBe(ROLE_CAP_PER_ROLE);

      const changes = notes.maintenance(Date.now());
      expect(changes.some((c) => c.op === "noted" && c.text === "角色记忆超限后的延后写入请求")).toBe(true);
      expect(sql`SELECT COUNT(*) AS n FROM sh_note_pressure`[0]).toEqual({ n: 0 });
    });
  });

  it("enforces upsert/seedTemplate/paused guards, successor pattern-route scope checks, wake cleanup, and externalRef safety", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);

      ledger.repos.recordRegistration("d_1", {
        repoId: "repo-1",
        name: "app1",
        path: "/repos/app1",
        defaultBranch: "main",
        remote: "git@github.com:org/app1.git",
        capability: { kind: "git", gitRoot: "/repos/app1", defaultBranch: "main", remote: "git@github.com:org/app1.git" },
      });
      ledger.repos.recordRegistration("d_1", {
        repoId: "repo-2",
        name: "app2",
        path: "/repos/app2",
        defaultBranch: "main",
        remote: "https://github.com/org/app2.git",
        capability: { kind: "git", gitRoot: "/repos/app2", defaultBranch: "main", remote: "https://github.com/org/app2.git" },
      });

      // seedTemplate never clobbers a customized active template role whose slug was renamed
      const seeded = ledger.roles.seedTemplate("pr-gatekeeper", { withRoute: false });
      const renamed = ledger.roles.upsert({
        roleId: seeded.role.roleId,
        slug: "custom-pr",
        name: "定制 PR 守门员",
        soulText: "保留自定义策略",
        scopeMode: "selected_repos",
        scopedRepoIds: ["repo-1"],
        allowedToolPreset: "observer",
      });
      const seededAgain = ledger.roles.seedTemplate("pr-gatekeeper", { withRoute: false });
      expect(seededAgain.role.roleId).not.toBe(renamed.roleId);
      expect(ledger.roles.get(renamed.roleId)?.slug).toBe("custom-pr");
      expect(ledger.roles.get(renamed.roleId)?.scopedRepoIds).toEqual(["repo-1"]);

      ledger.roles.upsert({
        roleId: "role_a",
        slug: "gatekeeper",
        name: "守门员",
        soulText: "PR 巡检",
        scopeMode: "selected_repos",
        scopedRepoIds: ["repo-1", "repo-2"],
        allowedToolPreset: "triage_readonly",
      });
      ledger.roles.upsert({
        roleId: "role_b",
        slug: "sentinel",
        name: "值班员",
        soulText: "CI 巡检",
        scopeMode: "selected_repos",
        scopedRepoIds: ["repo-1"],
        allowedToolPreset: "triage_readonly",
      });

      // Pattern-only inbound route (no explicit repoId) still enforces successor scope check
      ledger.inboundRoutes.upsert({
        routeId: "rt_pattern_app2",
        source: "github",
        repoId: null,
        repoPattern: "org/app2",
        eventTypes: ["pull_request"],
        targetRoleId: "role_a",
        threadStrategy: "by_external_ref",
        priority: 100,
        enabled: true,
      });
      expect(() =>
        ledger.roles.setStatus({ roleId: "role_a", status: "archived", successorRoleId: "role_b" }),
      ).toThrow(/successor_scope_mismatch/);

      const t1 = ledger.threads.create({
        title: "PR #7 审查",
        goal: "",
        kind: "topic",
        ownerRoleId: "role_a",
        pinnedRepoId: "repo-2",
        externalRef: "github:org/app2#pr:7",
      });
      const r1 = ledger.routines.create({
        routineId: "rt_role_a",
        kind: "instruction",
        createdFromMsg: "om_1",
        scheduleKind: "cron",
        cron: "0 9 * * *",
        instruction: "巡检",
        repoId: "repo-2",
        roleId: "role_a",
      });
      expect(r1.roleId).toBe("role_a");

      ledger.wakes.queue("event", "route:ev1", "auto webhook wake", {
        operationId: "webhook:ev1",
        targetRoleId: "role_a",
        relaySource: "route:r1",
      });
      ledger.wakes.queue("event", "report:w_1:1", "worker report on t1", {
        threadId: t1.threadId,
      });

      ledger.roles.setStatus({ roleId: "role_a", status: "paused" });
      expect(sql<{ dedupeKey: string; status: string }>`SELECT dedupeKey, status FROM sh_wake ORDER BY id`).toEqual([
        { dedupeKey: "route:ev1", status: "skipped" },
        { dedupeKey: "report:w_1:1", status: "pending" },
      ]);

      const deleting = ledger.threads.create({title:"Deleting",goal:"",ownerRoleId:"role_a"});
      sql`UPDATE sh_thread SET deleting=1,archiving=1 WHERE threadId=${deleting.threadId}`;
      const archived = ledger.roles.setStatus({
        roleId: "role_a",
        status: "archived",
        successorRoleId: "role_b",
        expandScope: true,
      });
      expect(ledger.threads.get(deleting.threadId)?.ownerRoleId).toBe("role_a");
      expect(archived.transferredThreadIds).toEqual([t1.threadId]);
      expect(ledger.threads.get(t1.threadId)?.ownerRoleId).toBe("role_b");
      expect(ledger.roles.get("role_b")?.scopedRepoIds).toContain("repo-2");
      expect(ledger.routines.get("rt_role_a")?.roleId).toBe("role_b");

      // Archived Role cannot be paused directly or overwritten via explicit upsert
      expect(() => ledger.roles.setStatus({ roleId: "role_a", status: "paused" })).toThrow(/role_archived/);
      expect(() =>
        ledger.roles.upsert({
          roleId: "role_a",
          slug: "gatekeeper-edit",
          name: "篡改归档角色",
          soulText: "x",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "observer",
        }),
      ).toThrow(/role_archived/);

      // Active slug reuse is allowed while role_a is archived (even omitting roleId allocates a fresh row)
      const replacement = ledger.roles.upsert({
        slug: "gatekeeper",
        name: "新守门员",
        soulText: "接管同名 slug",
        scopeMode: "all_repos",
        scopedRepoIds: [],
        allowedToolPreset: "observer",
      });
      expect(replacement.status).toBe("active");
      expect(() => ledger.roles.setStatus({ roleId: "role_a", status: "active" })).toThrow(/slug_conflict/);

      // externalRef collision safety on manual unarchive
      ledger.threads.setArchived(t1.threadId, true);
      const t2 = ledger.threads.create({
        title: "PR #7 重开审查",
        goal: "",
        kind: "topic",
        ownerRoleId: "role_b",
        externalRef: "github:org/app2#pr:7",
      });
      expect(ledger.threads.get(t1.threadId)?.externalRef ?? null).toBeNull();
      sql`UPDATE sh_thread SET externalRef = 'github:org/app2#pr:7' WHERE threadId = ${t1.threadId}`;
      expect(() => ledger.threads.setArchived(t1.threadId, false)).not.toThrow();
      expect(ledger.threads.get(t1.threadId)?.archived).toBe(false);
      expect(ledger.threads.get(t1.threadId)?.externalRef ?? null).toBeNull();
      expect(ledger.threads.get(t2.threadId)?.externalRef).toBe("github:org/app2#pr:7");
    });
  });
});
