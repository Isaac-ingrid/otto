// Stage 1 HTTP control-plane tests for /app/api/projects, /app/api/projects/:projectId/threads,
// /app/api/thread-deps, and projectId support on /app/api/threads (ADR-0025 §4.4 & §7.1).
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, resetLedgerState, webLogin } from "./helpers.ts";

const BASE = `${"https"}://example.com`;
const EVIL_ORIGIN = `${"https"}://evil.example`;
const httpsUrl = (host: string, path: string) => `${"https"}://${host}/${path}`;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const getWorkspace = async () =>
    (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json() as Promise<
      Record<string, unknown>
    >;
  const { csrf } = (await getWorkspace()) as { csrf: string };
  const mutate = (
    method: "POST" | "PATCH",
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method,
      headers: {
        cookie,
        origin: BASE,
        "content-type": "application/json",
        "x-csrf-token": csrf,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const getJson = async <T>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  return {
    cookie,
    csrf,
    post: (path: string, body: unknown, headers?: Record<string, string>) =>
      mutate("POST", path, body, headers),
    patch: (path: string, body: unknown, headers?: Record<string, string>) =>
      mutate("PATCH", path, body, headers),
    getJson,
  };
}

describe("ADR-0025 Stage 1 HTTP control plane: /app/api/projects, /thread-deps, and /threads", () => {
  it("enforces session auth, CSRF, same-origin Origin, idempotency, and expectedUpdatedAt on project & dep endpoints", async () => {
    expect((await SELF.fetch(`${BASE}/app/api/projects`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/app/api/thread-deps?threadId=t_1`)).status).toBe(401);

    const { cookie, csrf, post, patch, getJson } = await browser();

    // Unsupported workspace API methods return 405 (and edge-disallowed verbs return 404)
    expect((await SELF.fetch(`${BASE}/app/api/projects`, { method: "PATCH", headers: { cookie } })).status).toBe(405);
    expect(
      (await SELF.fetch(`${BASE}/app/api/projects/prj_01JABCDEF123/threads`, { method: "GET", headers: { cookie } }))
        .status,
    ).toBe(405);
    expect((await SELF.fetch(`${BASE}/app/api/thread-deps`, { method: "PATCH", headers: { cookie } })).status).toBe(
      405,
    );
    expect((await SELF.fetch(`${BASE}/app/api/projects`, { method: "DELETE", headers: { cookie } })).status).toBe(404);

    // Cross-origin or missing CSRF is rejected with 403 on all new mutation routes
    for (const path of ["projects", "projects/prj_01JABCDEF123/threads", "thread-deps"]) {
      expect(
        (
          await SELF.fetch(`${BASE}/app/api/${path}`, {
            method: "POST",
            headers: { cookie, origin: EVIL_ORIGIN, "content-type": "application/json", "x-csrf-token": csrf },
            body: JSON.stringify({ id: "req-evil-origin", action: "upsert" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await SELF.fetch(`${BASE}/app/api/${path}`, {
            method: "POST",
            headers: { cookie, origin: BASE, "content-type": "application/json" },
            body: JSON.stringify({ id: "req-no-csrf", action: "upsert" }),
          })
        ).status,
      ).toBe(403);
    }

    const seedRoleRes = await post("roles", {
      id: "req-role-seed-1",
      action: "seed_template",
      templateId: "pr-gatekeeper",
    });
    expect(seedRoleRes.status).toBe(200);
    const { role } = (await seedRoleRes.json()) as { role: { roleId: string } };

    // Idempotent project creation
    const createProjBody = {
      id: "req-proj-upsert-1",
      action: "upsert",
      slug: "Cross-Repo-V2",
      name: "Cross Repo Initiative",
      goal: "Protocol -> Steward -> UI",
      specText: "# Contract\n- Deterministic DAG",
      repoIds: ["repo-proto", "repo-steward"],
      leadRoleId: role.roleId,
    };
    const [pRes1, pRes2] = await Promise.all([post("projects", createProjBody), post("projects", createProjBody)]);
    expect(pRes1.status).toBe(200);
    expect(pRes2.status).toBe(200);
    const projData = (await pRes1.json()) as {
      ok: boolean;
      project: { projectId: string; slug: string; updatedAt: number; specText: string; repoIds: string[] };
    };
    expect(projData.ok).toBe(true);
    expect(projData.project.slug).toBe("cross-repo-v2");
    const projectId = projData.project.projectId;

    // Reusing request id with different payload -> 409 id_conflict
    expect((await post("projects", { ...createProjBody, name: "Tampered Name" })).status).toBe(409);

    // set_spec enforces expectedUpdatedAt
    expect(
      (await post("projects", { id: "req-spec-no-ver", action: "set_spec", projectId, specText: "No ver" })).status,
    ).toBe(400);
    expect(
      (
        await post("projects", {
          id: "req-spec-stale",
          action: "set_spec",
          projectId,
          specText: "Stale",
          expectedUpdatedAt: projData.project.updatedAt - 1,
        })
      ).status,
    ).toBe(409);

    const specOk = await post("projects", {
      id: "req-proj-spec-ok",
      action: "set_spec",
      projectId,
      specText: "# Contract v2\n- Updated safely",
      expectedUpdatedAt: projData.project.updatedAt,
    });
    expect(specOk.status).toBe(200);
    const afterSpecVer = ((await specOk.json()) as { project: { updatedAt: number } }).project.updatedAt;

    // Nested { project: ... } partial upsert omitting repoIds preserves existing repoIds, specText, and leadRoleId
    const partialUpsertRes = await post("projects", {
      id: "req-proj-partial-nested",
      action: "upsert",
      project: { projectId, slug: "cross-repo-v2", name: "Cross Repo Initiative", expectedUpdatedAt: afterSpecVer },
    });
    expect(partialUpsertRes.status).toBe(200);
    const partialProj = ((await partialUpsertRes.json()) as {
      project: { repoIds: string[]; specText: string; leadRoleId: string | null; goal: string | null };
    }).project;
    expect(partialProj.repoIds).toEqual(["repo-proto", "repo-steward"]);
    expect(partialProj.specText).toBe("# Contract v2\n- Updated safely");
    expect(partialProj.leadRoleId).toBe(role.roleId);
    expect(partialProj.goal).toBe("Protocol -> Steward -> UI");

    // Second project transitioned to completed exercises GET /app/api/projects?status=... filters
    const p2CreateRes = await post("projects", {
      id: "req-proj-2",
      action: "upsert",
      slug: "docs-rollout",
      name: "Docs Rollout",
      repoIds: ["repo-docs"],
    });
    expect(p2CreateRes.status).toBe(200);
    const p2Id = ((await p2CreateRes.json()) as { project: { projectId: string } }).project.projectId;
    expect(
      (await post("projects", { id: "req-proj-2-done", action: "set_status", projectId: p2Id, status: "completed" }))
        .status,
    ).toBe(200);
    expect((await getJson("projects?status=invalid")).status).toBe(400);
    const activeOnly = await getJson<{ projects: Array<{ projectId: string }> }>("projects?status=active");
    expect(activeOnly.data.projects.map((p) => p.projectId)).toEqual([projectId]);
    const completedOnly = await getJson<{ projects: Array<{ projectId: string }> }>("projects?status=completed");
    expect(completedOnly.data.projects.map((p) => p.projectId)).toEqual([p2Id]);

    // Upsert with expectedUpdatedAt on non-existent projectId -> 404, omitted projectId -> 409
    const ghostWithIdRes = await post("projects", {
      id: "req-proj-upsert-ghost-id",
      action: "upsert",
      projectId: "prj_missing999",
      slug: "ghost-with-id",
      name: "Ghost With Id",
      expectedUpdatedAt: afterSpecVer,
    });
    expect(ghostWithIdRes.status).toBe(404);
    expect(((await ghostWithIdRes.json()) as { error: string }).error).toBe("project_not_found");

    const ghostNoIdRes = await post("projects", {
      id: "req-proj-upsert-ghost-noid",
      action: "upsert",
      slug: "ghost-no-id",
      name: "Ghost No Id",
      expectedUpdatedAt: afterSpecVer,
    });
    expect(ghostNoIdRes.status).toBe(409);
    expect(((await ghostNoIdRes.json()) as { error: string }).error).toBe("project_stale");

    // POST /app/api/threads with projectId + validation + idempotency reqSig covering projectId
    expect((await post("threads", { id: "req-th-bad-pid", title: "Bad", projectId: "bad_id" })).status).toBe(400);
    const tCreateBody = { id: "req-th-proj-1", title: "Milestone A: Protocol", goal: "Add schemas", projectId };
    const tARes = await post("threads", tCreateBody);
    expect(tARes.status).toBe(201);
    const tAJson = (await tARes.json()) as { thread: { id: string; projectId: string | null } };
    expect(tAJson.thread.projectId).toBe(projectId);
    expect((await post("threads", { ...tCreateBody, projectId: null })).status).toBe(409);
    expect((await post("threads", { id: "req-th-proj-missing", title: "Orphan", projectId: "prj_missing123" })).status)
      .toBe(404);

    // Standalone Thread B -> attach, cross-project replay conflict, wrong-project detach 409, detach & reattach
    const tBRes = await post("threads", { id: "req-th-standalone-b", title: "Milestone B: Steward" });
    expect(tBRes.status).toBe(201);
    const tBId = ((await tBRes.json()) as { thread: { id: string } }).thread.id;

    const attachRes = await post(`projects/${projectId}/threads`, {
      id: "req-attach-b-1",
      action: "attach",
      threadId: tBId,
    });
    expect(attachRes.status).toBe(200);
    expect(((await attachRes.json()) as { thread: { projectId: string } }).thread.projectId).toBe(projectId);
    // Same request id on a different :projectId path conflicts via reqSig
    expect((await post(`projects/${p2Id}/threads`, { id: "req-attach-b-1", action: "attach", threadId: tBId })).status)
      .toBe(409);
    // Detaching from a project the thread does not belong to returns 409 thread_project_mismatch
    const mismatchDetach = await post(`projects/${p2Id}/threads`, {
      id: "req-detach-mismatch",
      action: "detach",
      threadId: tBId,
    });
    expect(mismatchDetach.status).toBe(409);
    expect(((await mismatchDetach.json()) as { error: string }).error).toBe("thread_project_mismatch");

    const detachViaProjApi = await post(`projects/${projectId}/threads`, {
      id: "req-detach-b-via-proj",
      action: "detach",
      threadId: tBId,
    });
    expect(detachViaProjApi.status).toBe(200);
    expect(((await detachViaProjApi.json()) as { thread: { projectId: string | null } }).thread.projectId).toBeNull();
    expect(
      (await post(`projects/${projectId}/threads`, { id: "req-reattach-b-via-proj", action: "attach", threadId: tBId }))
        .status,
    ).toBe(200);

    // Thread-deps validation + B -> A dependency + cycle rejection
    expect((await getJson("thread-deps")).status).toBe(400);
    expect((await getJson("thread-deps?threadId=t_missing_999")).status).toBe(404);
    expect((await post("thread-deps", { id: "req-dep-bad-edge", action: "remove", edgeId: "bad" })).status).toBe(400);
    expect(
      (await post("thread-deps", { id: "req-dep-missing-edge", action: "remove", edgeId: "dep_missing999" })).status,
    ).toBe(404);

    // Add dependency B -> A via POST /app/api/thread-deps
    const addDepRes = await post("thread-deps", {
      id: "req-dep-add-ba", action: "add", threadId: tBId, dependsOnThreadId: tAJson.thread.id,
      satisfyOn: "pr_merged", prUrl: httpsUrl("github.com", "Example-Org/Otto/pull/55"),
    });
    expect(addDepRes.status).toBe(200);
    const depAdded = (await addDepRes.json()) as { edge: { edgeId: string; satisfyRef: string }; depStatus: string };
    expect(depAdded.depStatus).toBe("blocked");
    expect(depAdded.edge.satisfyRef).toBe("github:example-org/otto#pr:55");

    // Cycle A -> B refused with 409 dependency_cycle_detected
    const cycleRes = await post("thread-deps", {
      id: "req-dep-cycle-ab", action: "add", threadId: tAJson.thread.id, dependsOnThreadId: tBId,
    });
    expect(cycleRes.status).toBe(409);
    expect(((await cycleRes.json()) as { error: string }).error).toBe("dependency_cycle_detected");

    // GET /app/api/thread-deps?threadId=... reflects upstream & downstream
    const bDeps = await getJson<{ depStatus: string; dependsOn: Array<{ edgeId: string; threadId: string }> }>(`thread-deps?threadId=${tBId}`);
    expect(bDeps.status).toBe(200);
    expect(bDeps.data.depStatus).toBe("blocked");
    expect(bDeps.data.dependsOn).toHaveLength(1);
    const aDeps = await getJson<{ depStatus: string; dependents: Array<{ edgeId: string; threadId: string }> }>(`thread-deps?threadId=${tAJson.thread.id}`);
    expect(aDeps.status).toBe(200);
    expect(aDeps.data.dependents[0]?.threadId).toBe(tBId);

    // Configure dailyTokenCap on lead role, seed spend on tA + role run, and verify GET /app/api/projects
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      const cur = ledger.roles.get(role.roleId)!;
      ledger.roles.upsert({
        roleId: cur.roleId, slug: cur.slug, name: cur.name, soulText: cur.soulText,
        scopeMode: cur.scopeMode, scopedRepoIds: cur.scopedRepoIds, allowedToolPreset: cur.allowedToolPreset, dailyTokenCap: 1000,
      });
      const nowMs = Date.now();
      const day = new Date(nowMs).toISOString().slice(0, 10);
      sql`INSERT INTO sh_usage_event (day, at, category, kind, threadId, costUsd, tokens) VALUES (${day}, ${nowMs}, 'chat', 'user', ${tAJson.thread.id}, 0.25, 2500)`;
      sql`INSERT INTO sh_run (operationId, kind, roleId, text, status, createdAt) VALUES ('routine:cap_test', 'routine', ${role.roleId}, 'check', 'done', ${nowMs})`;
      sql`INSERT INTO sh_usage_event (day, at, category, kind, operationId, costUsd, tokens) VALUES (${day}, ${nowMs}, 'schedule', 'routine', 'routine:cap_test', 0.05, 1200)`;
    });

    const listBeforeSat = await getJson<{
      projects: Array<{
        projectId: string; associatedRoleIds: string[]; cappedRoleIds: string[];
        threadCounts: { total: number; blocked: number; ready: number };
        spend7d: { stewardTokens: number; stewardCostUsd: number };
      }>;
    }>("projects");
    expect(listBeforeSat.status).toBe(200);
    const summaryBefore = listBeforeSat.data.projects.find((p) => p.projectId === projectId)!;
    expect(summaryBefore.associatedRoleIds).toEqual([role.roleId]);
    expect(summaryBefore.cappedRoleIds).toEqual([role.roleId]);
    expect(summaryBefore.threadCounts).toMatchObject({ total: 2, blocked: 1, ready: 0 });
    expect(summaryBefore.spend7d).toMatchObject({ stewardTokens: 2500, stewardCostUsd: 0.25 });

    // Pausing the role clears it from cappedRoleIds (only active roles skip auto wakes via cap)
    expect((await post("roles", { id: "req-role-pause-cap", action: "set_status", roleId: role.roleId, status: "paused" })).status).toBe(200);
    const listWhilePaused = await getJson<{ projects: Array<{ projectId: string; associatedRoleIds: string[]; cappedRoleIds: string[] }> }>("projects");
    const summaryPaused = listWhilePaused.data.projects.find((p) => p.projectId === projectId)!;
    expect(summaryPaused.associatedRoleIds).toEqual([role.roleId]);
    expect(summaryPaused.cappedRoleIds).toEqual([]);
    expect((await post("roles", { id: "req-role-resume-cap", action: "set_status", roleId: role.roleId, status: "active" })).status).toBe(200);

    // Manual satisfaction flips B to ready; remove flips B back to none
    const satRes = await post("thread-deps", { id: "req-dep-sat-1", action: "satisfy_manual", edgeId: depAdded.edge.edgeId });
    expect(satRes.status).toBe(200);
    expect(((await satRes.json()) as { depStatus: string }).depStatus).toBe("ready");
    const rmRes = await post("thread-deps", { id: "req-dep-rm-1", action: "remove", edgeId: depAdded.edge.edgeId });
    expect(rmRes.status).toBe(200);
    expect(((await rmRes.json()) as { depStatus: string }).depStatus).toBe("none");

    // PATCH /app/api/threads/:id with projectId: null detaches B and records timeline audit note
    const detachPatch = await patch(`threads/${tBId}`, { id: "req-patch-detach-b", projectId: null });
    expect(detachPatch.status).toBe(200);
    expect(((await detachPatch.json()) as { thread: { projectId: string | null } }).thread.projectId).toBeNull();
    expect((await patch(`threads/${tBId}`, { id: "req-patch-reattach-b", projectId })).status).toBe(200);
    expect((await patch(`threads/${tBId}`, { id: "req-patch-detach-b-2", projectId: null })).status).toBe(200);

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const notes = ledger.timeline.list(tBId).map((e) => e.text);
      expect(notes.filter((t) => t.includes("归入项目「Cross Repo Initiative」"))).toHaveLength(3);
      expect(notes.filter((t) => t.includes("移出项目「Cross Repo Initiative」"))).toHaveLength(3);
    });

    // Archiving project orders after non-archived in GET /projects, refuses POST /threads & attach, and atomically rolls back combined PATCH
    expect((await post("projects", { id: "req-proj-archive-1", action: "set_status", projectId, status: "archived" })).status).toBe(200);
    const allList = await getJson<{ projects: Array<{ projectId: string; status: string }> }>("projects");
    expect(allList.data.projects.map((p) => p.projectId)).toEqual([p2Id, projectId]);
    const archivedOnly = await getJson<{ projects: Array<{ projectId: string }> }>("projects?status=archived");
    expect(archivedOnly.data.projects.map((p) => p.projectId)).toEqual([projectId]);

    expect((await post("threads", { id: "req-th-on-archived", title: "Blocked", projectId })).status).toBe(409);
    expect((await post(`projects/${projectId}/threads`, { id: "req-attach-after-arch", action: "attach", threadId: tBId })).status).toBe(409);
    expect((await patch(`threads/${tBId}`, { id: "req-patch-attach-arch", title: "Should Rollback", projectId })).status).toBe(409);
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.threads.get(tBId)?.title).toBe("Milestone B: Steward");
    });
  });
});
