// ADR-0025 Stage 3 workspace & Control Plane integration tests (docs/plan/projects-and-thread-dependencies.md §6 & §7.1):
// - `?project=<slug>` URL synchronization, single-channel preservation, and sidebar / Needs you lens filtering.
// - Project repository prioritization for the new Thread modal.
// - Read-time `depStatus` (`none` / `blocked` / `ready`) & upstream/downstream projection on workspace snapshot Threads.
// - Live `#slug` badge derivation on Needs you cards, snapshot messages, and paginated feeds when a Thread moves between Projects.
// - Control Plane `/app/api/projects` DAG edges, 7-day spend, and `dailyTokenCap` skip alerts.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";
import { setLocale } from "../ui/i18n.js";
import { ACTION_KEYS, filterAttentionByProject, groupThreads, prioritizeProjectRepos, threadMatches } from "../ui/model.js";
import {
  draftFromProject,
  emptyEdgeDraft,
  specDraftFromProject,
  validateProjectDraft,
  validateProjectSpecDraft,
} from "../ui/projects-pane-forms.js";
import {
  buildWorkspaceHref,
  depErrorI18nKey,
  formatThreadDepTooltip,
  parseProjectQuerySlug,
  resolveActiveProjectLens,
} from "../ui/projects-view.js";
import { configureAndBind, ownerStub, pairFakeConnector, resetLedgerState, webLogin } from "./helpers.ts";

const BASE = `${"https"}://example.com`;

beforeEach(async () => {
  setLocale("en");
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

interface SnapshotThread {
  id: string;
  title: string;
  state: string;
  archived: boolean;
  projectId: string | null;
  projectSlug: string | null;
  projectName: string | null;
  depStatus: "none" | "blocked" | "ready";
  blocking: Array<{ edgeId: string; threadId: string; title: string; satisfyOn: string }>;
  dependsOn: Array<{ edgeId: string; threadId: string; status: string }>;
  dependents: Array<{ edgeId: string; threadId: string; status: string }>;
}

interface SnapshotCardOrMsg {
  id: string;
  threadId: string | null;
  projectId?: string | null;
  projectSlug?: string | null;
  projectName?: string | null;
}

interface WorkspaceSnapshotData {
  csrf: string;
  projects: Array<{
    projectId: string;
    slug: string;
    name: string;
    status: string;
    threadCounts: { total: number; blocked: number; ready: number; waiting_you: number; running: number; idle: number };
    cappedRoleIds: string[];
  }>;
  threads: SnapshotThread[];
  attention: SnapshotCardOrMsg[];
  messages: SnapshotCardOrMsg[];
}

async function browser() {
  const cookie = await webLogin();
  const getWorkspace = async (): Promise<WorkspaceSnapshotData> =>
    (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as WorkspaceSnapshotData;
  const { csrf } = await getWorkspace();
  const mutate = (method: "POST" | "PATCH", path: string, body: unknown) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method,
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(body),
    });
  const getJson = async <T>(path: string): Promise<T> =>
    (await (await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } })).json()) as T;
  return {
    getWorkspace,
    getJson,
    post: (path: string, body: unknown) => mutate("POST", path, body),
    patch: (path: string, body: unknown) => mutate("PATCH", path, body),
  };
}

describe("ADR-0025 Stage 3: workspace Project lens, dependency pills, dynamic #slug badges, and Projects Control Plane", () => {
  it("synchronizes ?project=<slug> URLs, filters Threads & Needs you without changing channel, prioritizes Project repos, and formats dep tooltips", () => {
    expect(parseProjectQuerySlug("?project=auth-v2")).toBe("auth-v2");
    expect(parseProjectQuerySlug("?project=%23Auth-V2&foo=1")).toBe("auth-v2");
    expect(parseProjectQuerySlug("?project=-bad")).toBeNull();
    expect(parseProjectQuerySlug("")).toBeNull();

    expect(buildWorkspaceHref({ projectSlug: "auth-v2" })).toBe("/app?project=auth-v2");
    expect(buildWorkspaceHref({ threadId: "t_stage_b", projectSlug: "auth-v2" })).toBe("/app/threads/t_stage_b?project=auth-v2");
    expect(buildWorkspaceHref({ threadId: "t_stage_b", workerId: "w_1", projectSlug: "auth-v2" })).toBe("/app/threads/t_stage_b/workers/w_1?project=auth-v2");
    expect(buildWorkspaceHref({ roleId: "role_pr", projectSlug: "auth-v2" })).toBe("/app/roles/role_pr?project=auth-v2");

    const projects = [
      { projectId: "prj_active", slug: "auth-v2", name: "Auth V2", status: "active" },
      { projectId: "prj_done", slug: "legacy-cutover", name: "Legacy Cutover", status: "completed" },
      { projectId: "prj_arch", slug: "retired", name: "Retired", status: "archived" },
    ];
    expect(resolveActiveProjectLens(projects, "#AUTH-V2")?.projectId).toBe("prj_active");
    expect(resolveActiveProjectLens(projects, "legacy-cutover")?.projectId).toBe("prj_done");
    expect(resolveActiveProjectLens(projects, "retired")).toBeNull();

    const threads = [
      { id: "t_a", title: "Protocol schema", goal: "", summary: null, state: "running", archived: false, projectId: "prj_active", projectSlug: "auth-v2", projectName: "Auth V2", repos: ["protocol"], workers: [] },
      { id: "t_b", title: "Steward handler", goal: "", summary: null, state: "waiting_you", archived: false, projectId: "prj_active", projectSlug: "auth-v2", projectName: "Auth V2", repos: ["steward"], workers: [] },
      { id: "t_other", title: "Unrelated fix", goal: "", summary: null, state: "idle", archived: false, projectId: null, projectSlug: null, projectName: null, repos: ["docs"], workers: [] },
    ];
    expect(threadMatches(threads[0], "#auth-v2")).toBe(true);
    expect(threadMatches(threads[2], "#auth-v2")).toBe(false);

    const filteredGroups = groupThreads(threads, "", "prj_active");
    expect(filteredGroups.map((g) => g.state)).toEqual(["waiting_you", "running"]);
    expect(filteredGroups.flatMap((g) => g.threads.map((th) => th.id))).toEqual(["t_b", "t_a"]);

    const attention = [
      { id: "depready:t_b:dep_1", threadId: "t_b", projectId: "prj_active", projectSlug: "auth-v2" },
      { id: "offer:r_1", threadId: "t_other", projectId: null },
      { id: "noteconfirm:n_1", threadId: null },
    ];
    expect(filterAttentionByProject(attention, null).map((a) => a.id)).toEqual(["depready:t_b:dep_1", "offer:r_1", "noteconfirm:n_1"]);
    expect(filterAttentionByProject(attention, "prj_active").map((a) => a.id)).toEqual(["depready:t_b:dep_1"]);

    const pickerRepos = [
      { repoId: "repo-docs", name: "docs", machine: "mac" },
      { repoId: "repo-web", name: "web", machine: "mac" },
      { repoId: "repo-api", name: "api", machine: "mac" },
    ];
    expect(prioritizeProjectRepos(pickerRepos, ["repo-api", "repo-web"]).map((r) => r.repoId)).toEqual([
      "repo-web",
      "repo-api",
      "repo-docs",
    ]);

    const blockedTip = formatThreadDepTooltip({
      depStatus: "blocked",
      blocking: [{ title: "Protocol PR", satisfyOn: "pr_merged" }],
    });
    expect(blockedTip).toContain("Blocked by:");
    expect(blockedTip).toContain("Protocol PR");
    setLocale("zh");
    expect(formatThreadDepTooltip({ depStatus: "ready", dependsOn: [{ title: "Protocol PR", satisfyOn: "report_done" }] })).toContain(
      "前置依赖已满足：Protocol PR",
    );
    setLocale("en");

    const projRow = {
      projectId: "prj_123456",
      slug: "auth-v2",
      name: "Auth V2",
      goal: "Zero-downtime cutover",
      specText: "## V1",
      repoIds: ["repo-api"],
      leadRoleId: "role_pr",
      defaultProfileId: null,
      updatedAt: 1765300000000,
    };
    expect(validateProjectDraft(draftFromProject(projRow))).toMatchObject({
      ok: true,
      payload: { action: "upsert", projectId: "prj_123456", expectedUpdatedAt: 1765300000000 },
    });
    const specEd = specDraftFromProject(projRow);
    specEd.specText = "## V2 Updated";
    expect(validateProjectSpecDraft(specEd)).toEqual({
      ok: true,
      payload: { action: "set_spec", projectId: "prj_123456", specText: "## V2 Updated", expectedUpdatedAt: 1765300000000 },
    });
    expect(depErrorI18nKey("dependency_cycle_detected")).toBe("depErr_dependency_cycle_detected");
    expect(emptyEdgeDraft("t_stage_b")).toMatchObject({ threadId: "t_stage_b", satisfyOn: "report_done" });
    expect(ACTION_KEYS["depready:start"]).toBe("actionDepReadyStart");
    expect(ACTION_KEYS["depstale:satisfy"]).toBe("actionDepStaleSatisfy");
    expect(ACTION_KEYS["depstale:remove"]).toBe("actionDepStaleRemove");
  });

  it("projects live depStatus, DAG edges, and dynamic #slug badges across /app/api/workspace, message pages, and /app/api/projects as a Thread moves Projects", async () => {
    const mac = await pairFakeConnector("mac-stage3", {
      autorun: false,
      repos: [
        { repoId: "repo-api", name: "api", remote: "git@github.com:acme/api.git" },
        { repoId: "repo-web", name: "web", remote: "git@github.com:acme/web.git" },
      ],
    });
    await mac.connect();
    const { getWorkspace, getJson, post, patch } = await browser();

    const pAlphaRes = await post("projects", {
      id: "s3-proj-alpha",
      action: "upsert",
      slug: "alpha-cutover",
      name: "Alpha Cutover",
      goal: "Ship API then Web",
      specText: "## Alpha Spec\nKeep v1 endpoints alive.",
      repoIds: ["repo-api", "repo-web"],
    });
    expect(pAlphaRes.status).toBe(200);
    const pAlphaId = ((await pAlphaRes.json()) as { project: { projectId: string } }).project.projectId;

    const pBetaRes = await post("projects", {
      id: "s3-proj-beta",
      action: "upsert",
      slug: "beta-cleanup",
      name: "Beta Cleanup",
      repoIds: ["repo-web"],
    });
    expect(pBetaRes.status).toBe(200);
    const pBetaId = ((await pBetaRes.json()) as { project: { projectId: string } }).project.projectId;

    const tARes = await post("threads", {
      id: "s3-thread-a",
      title: "Stage A API",
      goal: "Publish token endpoints",
      pinnedRepoId: "repo-api",
      projectId: pAlphaId,
    });
    expect(tARes.status).toBe(201);
    const tA = ((await tARes.json()) as { thread: { id: string } }).thread.id;

    const tBRes = await post("threads", {
      id: "s3-thread-b",
      title: "Stage B Web",
      goal: "Switch web client",
      pinnedRepoId: "repo-web",
      projectId: pAlphaId,
    });
    expect(tBRes.status).toBe(201);
    const tB = ((await tBRes.json()) as { thread: { id: string } }).thread.id;

    const addDepRes = await post("thread-deps", {
      id: "s3-dep-ba",
      action: "add",
      threadId: tB,
      dependsOnThreadId: tA,
      satisfyOn: "report_done",
    });
    expect(addDepRes.status).toBe(200);
    const edgeId = ((await addDepRes.json()) as { edge: { edgeId: string } }).edge.edgeId;

    const snapBlocked = await getWorkspace();
    expect(snapBlocked.projects.find((p) => p.projectId === pAlphaId)).toMatchObject({
      slug: "alpha-cutover",
      threadCounts: { total: 2, blocked: 1, ready: 0 },
    });
    const snapThreadB1 = snapBlocked.threads.find((th) => th.id === tB)!;
    expect(snapThreadB1).toMatchObject({ projectId: pAlphaId, projectSlug: "alpha-cutover", depStatus: "blocked" });
    expect(snapThreadB1.blocking[0]?.title).toBe("Stage A API");
    expect(snapBlocked.threads.find((th) => th.id === tA)?.dependents[0]?.threadId).toBe(tB);

    const cpData = await getJson<{
      edges: Array<{ edgeId: string; downstreamTitle: string; upstreamTitle: string; downstreamProjectId: string | null; status: string }>;
      repos: Array<{ repoId: string }>;
    }>("projects");
    expect(cpData.edges).toContainEqual(
      expect.objectContaining({
        edgeId,
        downstreamTitle: "Stage B Web",
        upstreamTitle: "Stage A API",
        downstreamProjectId: pAlphaId,
        status: "blocking",
      }),
    );
    expect(cpData.repos.map((r) => r.repoId)).toEqual(expect.arrayContaining(["repo-api", "repo-web"]));

    expect((await post("thread-deps", { id: "s3-sat-ba", action: "satisfy_manual", edgeId })).status).toBe(200);
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await instance.deliverOutbound();
    });

    const cardId = `depready:${tB}:${edgeId}`;
    const snapReadyAlpha = await getWorkspace();
    expect(snapReadyAlpha.threads.find((th) => th.id === tB)?.depStatus).toBe("ready");
    expect(snapReadyAlpha.projects.find((p) => p.projectId === pAlphaId)?.threadCounts).toMatchObject({ total: 2, blocked: 0, ready: 1 });
    expect(snapReadyAlpha.attention.find((a) => a.id === cardId)).toMatchObject({
      threadId: tB,
      projectId: pAlphaId,
      projectSlug: "alpha-cutover",
      projectName: "Alpha Cutover",
    });
    expect(snapReadyAlpha.messages.find((m) => m.id === cardId)).toMatchObject({ projectId: pAlphaId, projectSlug: "alpha-cutover" });

    // Move Stage B from #alpha-cutover to #beta-cleanup -> every card & message badge updates at read time!
    expect((await patch(`threads/${tB}`, { id: "s3-move-beta", projectId: pBetaId })).status).toBe(200);
    const snapMoved = await getWorkspace();
    expect(snapMoved.threads.find((th) => th.id === tB)).toMatchObject({ projectId: pBetaId, projectSlug: "beta-cleanup" });
    expect(snapMoved.attention.find((a) => a.id === cardId)).toMatchObject({
      projectId: pBetaId,
      projectSlug: "beta-cleanup",
      projectName: "Beta Cleanup",
    });
    expect(snapMoved.messages.find((m) => m.id === cardId)).toMatchObject({ projectId: pBetaId, projectSlug: "beta-cleanup" });

    const pagedHome = await getJson<{ messages: SnapshotCardOrMsg[] }>("messages/page?mode=focused&limit=30");
    expect(pagedHome.messages.find((m) => m.id === cardId)).toMatchObject({ projectId: pBetaId, projectSlug: "beta-cleanup" });

    // Detaching Stage B (`projectId: null`) removes project badge fields cleanly
    expect((await patch(`threads/${tB}`, { id: "s3-detach-b", projectId: null })).status).toBe(200);
    const snapDetached = await getWorkspace();
    const detachedCard = snapDetached.attention.find((a) => a.id === cardId)!;
    expect(detachedCard.projectId).toBeUndefined();
    expect(detachedCard.projectSlug).toBeUndefined();

    mac.close();
  });
});
