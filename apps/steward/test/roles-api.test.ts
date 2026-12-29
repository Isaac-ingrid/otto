// Stage 1 Resident Roles HTTP API integration tests: auth/CSRF/Origin, suggestion accept concurrency
// & repo target resolution, and inbound-route scope gates.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  webLogin,
} from "./helpers.ts";

const BASE = "https://example.com";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const getWorkspace = async () =>
    (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json() as Promise<Record<string, unknown>>;
  const { csrf } = (await getWorkspace()) as { csrf: string };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf, ...headers },
      body: JSON.stringify(body),
    });
  const getJson = async <T>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  return { cookie, csrf, getWorkspace, post, getJson };
}

describe("Stage 1 HTTP control plane, suggestion execution safety, and Role isolation", () => {
  it("gates /app/api/roles, /inbound-routes, and /app/api/memory on auth, CSRF, Origin, idempotency, and role state", async () => {
    expect((await SELF.fetch(`${BASE}/app/api/roles`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/app/api/inbound-routes`)).status).toBe(401);

    const { cookie, csrf, post, getJson } = await browser();

    expect(
      (
        await SELF.fetch(`${BASE}/app/api/roles`, {
          method: "POST",
          headers: { cookie, origin: "https://evil.example", "content-type": "application/json", "x-csrf-token": csrf },
          body: JSON.stringify({ id: "req-evil-1", action: "seed_template", templateId: "pr-gatekeeper" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/roles`, {
          method: "POST",
          headers: { cookie, origin: BASE, "content-type": "application/json" },
          body: JSON.stringify({ id: "req-evil-2", action: "seed_template", templateId: "pr-gatekeeper" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await post("roles", {
          id: "req-bad-preset",
          action: "upsert",
          slug: "bad-role",
          name: "Bad",
          soulText: "test",
          allowedToolPreset: "delegated_ops",
        })
      ).status,
    ).toBe(400);

    const seedBody = { id: "req-seed-001", action: "seed_template", templateId: "pr-gatekeeper" };
    const [s1, s2] = await Promise.all([post("roles", seedBody), post("roles", seedBody)]);
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    const seedJson = (await s1.json()) as { ok: boolean; role: { roleId: string; slug: string }; route: { routeId: string } };
    expect(seedJson.role.slug).toBe("pr-gatekeeper");
    expect(seedJson.route.routeId).toBeTruthy();
    expect((await post("roles", { ...seedBody, templateId: "ci-sentinel" })).status).toBe(409);

    const dryRes = await post("roles", {
      action: "dry_run",
      roleId: seedJson.role.roleId,
      sampleEvent: "PR #99 opened",
    });
    expect(dryRes.status).toBe(200);
    expect(((await dryRes.json()) as { readOnly: boolean }).readOnly).toBe(true);

    expect(
      (
        await post("memory", {
          id: "req-mem-role-1",
          action: "create",
          layer: "role",
          scopeRoleId: seedJson.role.roleId,
          kind: "convention",
          text: "只读 blind review 最多提 3 个阻塞问题",
        })
      ).status,
    ).toBe(200);

    // Search with layer=active&roleId=...&q=... preserves role-layer hits; layer=role refuses archived Role
    const memActiveSearch = await getJson<{ notes: Array<{ layer: string; scopeRoleId?: string }> }>(
      `memory?layer=active&roleId=${seedJson.role.roleId}&q=${encodeURIComponent("盲审 阻塞")}`,
    );
    expect(memActiveSearch.status).toBe(200);
    expect(memActiveSearch.data.notes.some((n) => n.layer === "role" && n.scopeRoleId === seedJson.role.roleId)).toBe(true);

    expect((await post("roles", { id: "req-arch-seed", action: "set_status", roleId: seedJson.role.roleId, status: "archived" })).status).toBe(200);
    expect(
      (
        await post("memory", {
          id: "req-mem-arch-role",
          action: "create",
          layer: "role",
          scopeRoleId: seedJson.role.roleId,
          kind: "fact",
          text: "归档岗位不应继续录入工作记忆",
        })
      ).status,
    ).toBe(409);

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.budget.add({ costUsd: 5, tokens: 100 }, Date.now(), { category: "chat", kind: "other" });
    });
    expect((await post("roles", { action: "dry_run", soulText: "test charter", sampleEvent: "PR #100" })).status).toBe(409);
  });

  it("re-validates accept concurrency, multi-machine repo targets, slug repoRef, asked_offline, create_pr_watch, and 403 route scope", async () => {
    const fake = await pairFakeConnector("mac-studio", { run: null, autorun: false });
    await fake.connect();
    const { post, getJson } = await browser();

    const setup = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const repoAllowed = ledger.repos.list()[0]!.repoId;
      ledger.machines.upsertFromHello({
        t: "hello",
        id: "hello_offline_second",
        protocol: { min: 1, max: 1 },
        deviceId: "dev_offline_second",
        machine: { name: "mac-mini", memTotalMB: 16384, memFreeMB: 8192 },
        bootId: "boot_2",
        connEpoch: 1,
        connector: { version: "1.0.0", os: "darwin", arch: "arm64", node: "v24.0.0" },
        limits: { maxWorkers: 2, running: 0 },
        agents: [{ kind: "pi", version: "1.0.0", capabilities: { readonly: true }, authStatus: "ready" }],
        repos: [
          {
            repoId: "repo-other-forbidden",
            name: "repo-a",
            path: "/Users/other/repo-a",
            defaultBranch: "main",
            remote: "git@github.com:org/repo-a.git",
            capability: { kind: "git", gitRoot: "/Users/other/repo-a", defaultBranch: "main", remote: "git@github.com:org/repo-a.git" },
          },
          {
            repoId: "repo-offline-allowed",
            name: "offline-repo",
            path: "/Users/other/offline-repo",
            defaultBranch: "main",
            remote: "git@github.com:org/offline-repo.git",
            capability: { kind: "git", gitRoot: "/Users/other/offline-repo", defaultBranch: "main", remote: "git@github.com:org/offline-repo.git" },
          },
        ],
        workers: [],
        pendingAcks: [],
      });
      ledger.machines.setOnline("dev_offline_second", false, "mac-mini");
      return { repoAllowed, repoForbidden: "repo-other-forbidden", repoOfflineAllowed: "repo-offline-allowed" };
    });

    expect(
      (
        await post("roles", {
          id: "req-role-scoped",
          action: "upsert",
          roleId: "role_scoped",
          slug: "scoped",
          name: "受限角色",
          soulText: "仅查看授权仓库。",
          scopeMode: "selected_repos",
          scopedRepoIds: [setup.repoAllowed, setup.repoOfflineAllowed],
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);

    const ids = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const archivedThread = ledger.threads.create({ title: "已归档 PR", goal: "", kind: "topic" });
      ledger.threads.setArchived(archivedThread.threadId, true);
      const liveThread = ledger.threads.create({ title: "活跃 PR", goal: "", kind: "topic", pinnedRepoId: setup.repoAllowed, ownerRoleId: "role_scoped" });

      const badThreadSug = ledger.roleSuggestions.record({
        roleId: "role_scoped",
        dedupeKey: "k_archived_thread",
        title: "接续已归档",
        rationale: "应拦截",
        provenance: "route:r1",
        proposedAction: { kind: "start_worker", threadId: archivedThread.threadId, repoRef: setup.repoAllowed, prompt: "Run", mode: "readonly" },
      });
      const outOfScopeSug = ledger.roleSuggestions.record({
        roleId: "role_scoped",
        dedupeKey: "k_other_repo",
        title: "越界仓库",
        rationale: "应拦截",
        provenance: "route:r1",
        proposedAction: { kind: "start_worker", newTitle: "Bad", repoRef: setup.repoForbidden, prompt: "Inspect", mode: "readonly" },
      });
      const ambiguousNameSug = ledger.roleSuggestions.record({
        roleId: "role_scoped",
        dedupeKey: "k_shared_name",
        title: "同名多机只选授权 repoId",
        rationale: "repo-a 同名但只有 mac-studio 在作用域内",
        provenance: "route:r1",
        proposedAction: { kind: "start_worker", newTitle: "PR #5 盲审", repoRef: "repo-a", prompt: "只读检查 repo-a 的路由变更", mode: "readonly" },
      });
      const offlineSlugSug = ledger.roleSuggestions.record({
        roleId: "role_scoped",
        dedupeKey: "k_offline_slug",
        title: "slug 离线建 Thread",
        rationale: "使用 owner/repo slug 且目标机器离线",
        provenance: "route:r1",
        proposedAction: { kind: "start_worker", newTitle: "离线巡检", repoRef: "org/offline-repo", prompt: "Offline check", mode: "readonly" },
      });
      const prWatchSug = ledger.roleSuggestions.record({
        roleId: "role_scoped",
        dedupeKey: "k_pr_watch",
        title: "创建 PR 跟进",
        rationale: "监控检查",
        provenance: "route:r1",
        proposedAction: { kind: "create_pr_watch", threadId: liveThread.threadId, url: "https://github.com/org/repo-a/pull/9" },
      });
      return {
        liveThreadId: liveThread.threadId,
        badThreadSugId: badThreadSug.suggestion.suggestionId,
        badThreadSugAt: badThreadSug.suggestion.createdAt,
        outOfScopeSugId: outOfScopeSug.suggestion.suggestionId,
        outOfScopeSugAt: outOfScopeSug.suggestion.createdAt,
        goodSugId: ambiguousNameSug.suggestion.suggestionId,
        goodSugAt: ambiguousNameSug.suggestion.createdAt,
        offlineSlugSugId: offlineSlugSug.suggestion.suggestionId,
        offlineSlugSugAt: offlineSlugSug.suggestion.createdAt,
        prWatchSugId: prWatchSug.suggestion.suggestionId,
        prWatchSugAt: prWatchSug.suggestion.createdAt,
      };
    });

    const rolesGet = await getJson<{ suggestionsByRole: Record<string, Array<{ suggestionId: string; actionSummary: { summary: string } | null }>> }>("roles");
    expect(rolesGet.data.suggestionsByRole["role_scoped"]!.find((s) => s.suggestionId === ids.goodSugId)?.actionSummary?.summary).toContain("只读检查 repo-a");

    // M1: accepting without expectedCreatedAt is rejected 400; stale version is rejected 409
    expect((await post("roles/role_scoped/suggestions", { id: "req-accept-nover", action: "accept", suggestionId: ids.goodSugId })).status).toBe(400);
    expect((await post("roles/role_scoped/suggestions", { id: "req-accept-stale", action: "accept", suggestionId: ids.goodSugId, expectedCreatedAt: ids.goodSugAt - 1 })).status).toBe(409);

    expect((await post("roles/role_scoped/suggestions", { id: "req-accept-arch", action: "accept", suggestionId: ids.badThreadSugId, expectedCreatedAt: ids.badThreadSugAt })).status).toBe(409);
    expect((await post("roles/role_scoped/suggestions", { id: "req-accept-scope", action: "accept", suggestionId: ids.outOfScopeSugId, expectedCreatedAt: ids.outOfScopeSugAt })).status).toBe(403);

    expect((await post("roles", { id: "req-pause-1", action: "set_status", roleId: "role_scoped", status: "paused" })).status).toBe(200);
    expect((await post("roles/role_scoped/suggestions", { id: "req-accept-paused", action: "accept", suggestionId: ids.goodSugId, expectedCreatedAt: ids.goodSugAt })).status).toBe(409);
    expect((await post("roles", { id: "req-resume-1", action: "set_status", roleId: "role_scoped", status: "active" })).status).toBe(200);

    // Concurrent same-id accept converges both callers without duplicate dispatch; the losing distinct id gets 409
    const [a1, a2, diffId] = await Promise.all([
      post("roles/role_scoped/suggestions", { id: "req-accept-good", action: "accept", suggestionId: ids.goodSugId, expectedCreatedAt: ids.goodSugAt }),
      post("roles/role_scoped/suggestions", { id: "req-accept-good", action: "accept", suggestionId: ids.goodSugId, expectedCreatedAt: ids.goodSugAt }),
      post("roles/role_scoped/suggestions", { id: "req-accept-race", action: "accept", suggestionId: ids.goodSugId, expectedCreatedAt: ids.goodSugAt }),
    ]);
    expect(a1.status).toBe(a2.status);
    expect([a1.status, diffId.status].sort((x, y) => x - y)).toEqual([200, 409]);
    const winner = a1.status === 200 ? a1 : diffId;
    const acceptedJson = (await winner.json()) as { outcome: { kind: string; threadId: string; repoId: string } };
    expect(acceptedJson.outcome.kind).toBe("dispatched");
    expect(acceptedJson.outcome.repoId).toBe(setup.repoAllowed);

    // Offline machine via canonical slug creates Thread with ownerRoleId bound
    const offlineRes = await post("roles/role_scoped/suggestions", { id: "req-accept-offline", action: "accept", suggestionId: ids.offlineSlugSugId, expectedCreatedAt: ids.offlineSlugSugAt });
    expect(offlineRes.status).toBe(200);
    const offlineJson = (await offlineRes.json()) as { outcome: { kind: string; threadId: string } };
    expect(offlineJson.outcome.kind).toBe("asked_offline");

    // create_pr_watch uses PrWatchService-valid id without colon
    const watchRes = await post("roles/role_scoped/suggestions", { id: "req-accept-watch", action: "accept", suggestionId: ids.prWatchSugId, expectedCreatedAt: ids.prWatchSugAt });
    expect(watchRes.status).toBe(200);

    // Pending role-sug:* entries must be skipped cleanly by recoverWorkspaceInputs
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const beforeRuns = ledger.runs.openRows("1").length;
      ledger.webRequests.start("role-sug:req-pending-sug", JSON.stringify({ req: "{\"roleId\":\"role_scoped\"}" }));
      await (instance as unknown as { recoverWorkspaceInputs(): Promise<void> }).recoverWorkspaceInputs();
      expect(ledger.runs.openRows("1").length).toBe(beforeRuns);
    });

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.threads.get(acceptedJson.outcome.threadId)?.ownerRoleId).toBe("role_scoped");
      expect(ledger.threads.get(offlineJson.outcome.threadId)?.ownerRoleId).toBe("role_scoped");
    });

    // Inbound Route CRUD rejects cross-repo repoId AND ambiguous multi-machine slug with 403
    expect(
      (
        await post("inbound-routes", {
          id: "req-route-forbidden-id",
          action: "upsert",
          source: "github",
          repoId: setup.repoForbidden,
          repoPattern: "org/repo-a",
          targetRoleId: "role_scoped",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post("inbound-routes", {
          id: "req-route-ambiguous-slug",
          action: "upsert",
          source: "github",
          repoPattern: "org/repo-a",
          targetRoleId: "role_scoped",
        })
      ).status,
    ).toBe(403);
    const okRoute = await post("inbound-routes", {
      id: "req-route-allowed",
      action: "upsert",
      source: "github",
      repoId: setup.repoAllowed,
      repoPattern: "org/repo-a",
      targetRoleId: "role_scoped",
    });
    expect(okRoute.status).toBe(200);
  });
});
