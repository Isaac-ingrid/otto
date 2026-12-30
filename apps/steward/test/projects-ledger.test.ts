// Stage 1 Projects & Thread Dependency DAG ledger tests (ADR-0011 §4.1–§4.3 & §7.1–§7.2):
// active/completed slug uniqueness & archived slug reuse, expectedUpdatedAt concurrency guard,
// weak repoIds, derived associatedRoleIds & leadRoleId archive/successor behavior,
// blocking-only DFS cycle detection, MAX_DEPS_PER_THREAD quota, and 7-day spend roll-up.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_DEPS_PER_THREAD } from "@isaac2ingrid/protocol";
import { ThreadDeletion } from "../src/thread-deletion.ts";
import { cleanupImpact } from "../src/thread-cleanup.ts";
import { ProjectStoreError } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, resetLedgerState } from "./helpers.ts";

const httpsUrl = (host: string, path: string) => `${"https"}://${host}/${path}`;

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0011 Stage 1 ledger: sh_project lifecycle, leadRoleId archive rules, and spend7d", () => {
  it("enforces non-archived slug uniqueness, archived reuse, restore conflict, and expectedUpdatedAt optimistic locking", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;

      const p1 = ledger.projects.upsert({
        slug: "Otto-V12",
        name: "Otto v1.2",
        goal: "Ship project lens",
        specText: "Initial spec",
        repoIds: ["repo-offline-a", "repo-b", "repo-offline-a"],
      });
      expect(p1.projectId).toMatch(/^prj_/);
      expect(p1.slug).toBe("otto-v12");
      expect(p1.status).toBe("active");
      expect(p1.repoIds).toEqual(["repo-offline-a", "repo-b"]);
      expect(p1.specUpdatedAt).toBe(p1.createdAt);

      // Partial upsert omitting repoIds/goal/specText preserves existing fields & specUpdatedAt
      const p1Partial = ledger.projects.upsert({
        projectId: p1.projectId, slug: "otto-v12", name: "Otto v1.2 Renamed", expectedUpdatedAt: p1.updatedAt,
      });
      expect(p1Partial.repoIds).toEqual(["repo-offline-a", "repo-b"]);
      expect(p1Partial.goal).toBe("Ship project lens");
      expect(p1Partial.specText).toBe("Initial spec");
      expect(p1Partial.specUpdatedAt).toBe(p1.specUpdatedAt);

      // Identical specText does not advance specUpdatedAt; explicit repoIds replaces list
      const p1SameSpec = ledger.projects.upsert({
        projectId: p1.projectId, slug: "otto-v12", name: "Otto v1.2", specText: "Initial spec",
        repoIds: ["repo-c"], expectedUpdatedAt: p1Partial.updatedAt,
      });
      expect(p1SameSpec.specUpdatedAt).toBe(p1.specUpdatedAt);
      expect(p1SameSpec.repoIds).toEqual(["repo-c"]);

      // Reference validation for leadRoleId, defaultProfileId, and blueprintArtifactId
      expect(() => ledger.projects.upsert({ slug: "bad-role", name: "Bad", leadRoleId: "role_missing" })).toThrow(/role_not_found/);
      const tmpRole = ledger.roles.upsert({
        roleId: "role_tmp", slug: "tmp-role", name: "Tmp Role", soulText: "Tmp",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "observer",
      });
      ledger.roles.setStatus({ roleId: tmpRole.roleId, status: "paused" });
      expect(ledger.projects.upsert({ slug: "paused-lead", name: "Paused OK", leadRoleId: tmpRole.roleId }).leadRoleId).toBe(tmpRole.roleId);
      ledger.roles.setStatus({ roleId: tmpRole.roleId, status: "archived" });
      expect(() => ledger.projects.upsert({ slug: "arch-lead", name: "Arch", leadRoleId: tmpRole.roleId })).toThrow(/role_archived/);

      expect(() => ledger.projects.upsert({ slug: "bad-prof", name: "Bad", defaultProfileId: "builder-missing" })).toThrow(/profile_not_found/);
      ledger.profiles.upsert({
        profileId: "builder-fast", label: "Fast Builder", roleKind: "builder", notes: "Fast",
        deviceHint: null, agent: "codex", model: null, reasoningEffort: null, defaultMode: "write", fallbackProfiles: [], enabled: true,
      });

      expect(() => ledger.projects.upsert({ slug: "bad-art", name: "Bad", blueprintArtifactId: "art_missing" })).toThrow(/artifact_not_found/);
      const artThread = ledger.threads.create({ title: "Artifact Host", goal: "" });
      const patchArt = ledger.artifacts.store({ threadId: artThread.threadId, kind: "patch", summary: "Diff", content: "--- a/x\n+++ b/x\n" });
      const bpArt = ledger.artifacts.store({ threadId: artThread.threadId, kind: "blueprint", summary: "BP", content: "# Blueprint\n" });
      expect(() => ledger.projects.upsert({ slug: "patch-art", name: "Patch", blueprintArtifactId: patchArt.artifactId })).toThrow(/invalid_blueprint_artifact/);

      const p1Linked = ledger.projects.upsert({
        projectId: p1.projectId, slug: "otto-v12", name: "Otto v1.2",
        defaultProfileId: "builder-fast", blueprintArtifactId: bpArt.artifactId, expectedUpdatedAt: p1SameSpec.updatedAt,
      });
      expect(p1Linked.defaultProfileId).toBe("builder-fast");
      expect(p1Linked.blueprintArtifactId).toBe(bpArt.artifactId);

      // Duplicate active/completed slug fails
      expect(() => ledger.projects.upsert({ slug: "otto-v12", name: "Duplicate" })).toThrowError(ProjectStoreError);
      const completed = ledger.projects.setStatus({ projectId: p1.projectId, status: "completed", expectedUpdatedAt: p1Linked.updatedAt });
      expect(completed.status).toBe("completed");
      expect(() => ledger.projects.upsert({ slug: "otto-v12", name: "Dup Completed" })).toThrow(/slug_conflict/);

      // Stale expectedUpdatedAt or non-blueprint artifact on setSpec fails
      expect(() => ledger.projects.setSpec({ projectId: p1.projectId, specText: "Stale", expectedUpdatedAt: p1.updatedAt })).toThrow(/project_stale/);
      expect(() =>
        ledger.projects.setSpec({ projectId: p1.projectId, specText: "Bad BP", blueprintArtifactId: patchArt.artifactId, expectedUpdatedAt: completed.updatedAt }),
      ).toThrow(/invalid_blueprint_artifact/);

      const updatedSpec = ledger.projects.setSpec({
        projectId: p1.projectId, specText: "Spec v2", goal: "Updated goal", expectedUpdatedAt: completed.updatedAt,
      });
      expect(updatedSpec.specText).toBe("Spec v2");
      expect(updatedSpec.goal).toBe("Updated goal");
      expect(updatedSpec.specUpdatedAt).toBe(updatedSpec.updatedAt);

      // Upsert with expectedUpdatedAt against missing or omitted projectId never silently inserts
      expect(() =>
        ledger.projects.upsert({ projectId: "prj_missing999", slug: "ghost-proj", name: "Ghost", expectedUpdatedAt: updatedSpec.updatedAt }),
      ).toThrow(/project_not_found/);
      expect(ledger.projects.bySlug("ghost-proj", { includeArchived: true })).toBeNull();
      expect(() =>
        ledger.projects.upsert({ slug: "ghost-no-id", name: "Ghost No Id", expectedUpdatedAt: updatedSpec.updatedAt }),
      ).toThrow(/project_stale/);
      expect(ledger.projects.bySlug("ghost-no-id", { includeArchived: true })).toBeNull();

      // Archiving blocks upsert/setSpec on p1, releases slug for p2, and refuses p1 restore on collision
      const archived = ledger.projects.setStatus({ projectId: p1.projectId, status: "archived" });
      expect(archived.status).toBe("archived");
      expect(() => ledger.projects.upsert({ projectId: p1.projectId, slug: "otto-v12", name: "Edit Arch" })).toThrow(/project_archived/);
      expect(() =>
        ledger.projects.setSpec({ projectId: p1.projectId, specText: "Edit Arch", expectedUpdatedAt: archived.updatedAt }),
      ).toThrow(/project_archived/);

      const p2 = ledger.projects.upsert({ slug: "otto-v12", name: "Otto v1.2 Reboot" });
      expect(p2.projectId).not.toBe(p1.projectId);
      expect(ledger.projects.bySlug("otto-v12")?.projectId).toBe(p2.projectId);
      expect(() => ledger.projects.setStatus({ projectId: p1.projectId, status: "active" })).toThrow(/slug_conflict/);
    });
  });

  it("derives associatedRoleIds, migrates leadRoleId + global timeline on Role successor archive, and validates attach/detach", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);

      const lead = ledger.roles.upsert({
        roleId: "role_lead", slug: "tech-lead", name: "Tech Lead", soulText: "Coordinate milestones",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });
      const qa = ledger.roles.upsert({
        roleId: "role_qa", slug: "qa-guard", name: "QA Guard", soulText: "Verify regressions",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "observer",
      });
      const successor = ledger.roles.upsert({
        roleId: "role_lead_next", slug: "tech-lead-next", name: "Tech Lead Next", soulText: "Successor lead",
        scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });

      const proj = ledger.projects.upsert({ slug: "auth-revamp", name: "Auth Revamp", leadRoleId: lead.roleId, repoIds: [] });
      const projOther = ledger.projects.upsert({ slug: "billing-v2", name: "Billing v2", repoIds: [] });
      const tActive = ledger.threads.create({ title: "Passkey rollout", goal: "Verify WebAuthn", ownerRoleId: qa.roleId, projectId: proj.projectId });
      const tArchived = ledger.threads.create({ title: "Old spike", goal: "Archived thread", ownerRoleId: successor.roleId, projectId: proj.projectId });
      ledger.threads.setArchived(tArchived.threadId, true);

      expect(ledger.projects.associatedRoleIds(proj.projectId).sort()).toEqual([lead.roleId, qa.roleId].sort());

      // Archive qa WITHOUT successor: leadRoleId untouched, qa disappears from associatedRoleIds
      ledger.roles.setStatus({ roleId: qa.roleId, status: "archived" });
      expect(ledger.projects.associatedRoleIds(proj.projectId)).toEqual([lead.roleId]);

      // Already-archived project keeps historical leadRoleId, updatedAt, and emits no handover timeline note
      const frozenProj = ledger.projects.upsert({ slug: "legacy-frozen", name: "Legacy Frozen", leadRoleId: lead.roleId, repoIds: [] });
      const frozenArchived = ledger.projects.setStatus({ projectId: frozenProj.projectId, status: "archived" });

      // Archive lead WITH successor: non-archived leadRoleId migrates atomically + logs global timeline note
      ledger.roles.setStatus({ roleId: lead.roleId, status: "archived", successorRoleId: successor.roleId });
      expect(ledger.projects.get(proj.projectId)?.leadRoleId).toBe(successor.roleId);
      expect(ledger.projects.associatedRoleIds(proj.projectId)).toEqual([successor.roleId]);
      expect(ledger.projects.get(frozenProj.projectId)?.leadRoleId).toBe(lead.roleId);
      expect(ledger.projects.get(frozenProj.projectId)?.updatedAt).toBe(frozenArchived.updatedAt);

      const handoverNotes = sql<{ text: string; refs: string | null }>`
        SELECT text, refs FROM sh_timeline WHERE threadId IS NULL AND text LIKE '%主理岗位交接%' ORDER BY id
      `;
      expect(handoverNotes).toHaveLength(1);
      expect(handoverNotes[0]!.text).toContain("项目「Auth Revamp」（#auth-revamp）主理岗位交接给「Tech Lead Next」");
      expect(JSON.parse(handoverNotes[0]!.refs!)).toEqual({
        projectId: proj.projectId, fromRoleId: lead.roleId, toRoleId: successor.roleId,
      });

      // Archive successor WITHOUT successor: column retains historical id, read-time treats as unset; restore reactivates
      ledger.roles.setStatus({ roleId: successor.roleId, status: "archived" });
      expect(ledger.projects.get(proj.projectId)?.leadRoleId).toBe(successor.roleId);
      expect(ledger.projects.associatedRoleIds(proj.projectId)).toEqual([]);
      ledger.roles.setStatus({ roleId: successor.roleId, status: "active" });
      expect(ledger.projects.associatedRoleIds(proj.projectId)).toEqual([successor.roleId]);

      // attachThread / detachThread idempotency, cross-project previousProjectId ref, and mismatch guard
      const notesBeforeAttach = ledger.timeline.list(tActive.threadId).length;
      ledger.projects.attachThread(proj.projectId, tActive.threadId, "user:web:dup");
      expect(ledger.timeline.list(tActive.threadId)).toHaveLength(notesBeforeAttach);

      ledger.projects.attachThread(projOther.projectId, tActive.threadId, "user:web:move");
      const moveRow = sql<{ text: string; refs: string | null }>`
        SELECT text, refs FROM sh_timeline WHERE threadId = ${tActive.threadId} ORDER BY id DESC LIMIT 1
      `[0]!;
      expect(moveRow.text).toContain("归入项目「Billing v2」");
      expect(JSON.parse(moveRow.refs!)).toMatchObject({ projectId: projOther.projectId, previousProjectId: proj.projectId });

      expect(() => ledger.projects.detachThread(proj.projectId, tActive.threadId)).toThrow(/thread_project_mismatch/);
      expect(ledger.projects.detachThread(projOther.projectId, tActive.threadId, "user:web:det").projectId).toBeNull();
      const notesAfterDetach = ledger.timeline.list(tActive.threadId).length;
      expect(ledger.projects.detachThread(projOther.projectId, tActive.threadId).projectId).toBeNull();
      expect(ledger.timeline.list(tActive.threadId)).toHaveLength(notesAfterDetach);
    });
  });

  it("aggregates 7-day Steward (direct + sh_run.routedThreadId) and Worker spend by current projectId", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);

      const pA = ledger.projects.upsert({ slug: "proj-a", name: "Proj A", repoIds: [] });
      const pB = ledger.projects.upsert({ slug: "proj-b", name: "Proj B", repoIds: [] });
      const t1 = ledger.threads.create({ title: "T1", goal: "", projectId: pA.projectId });
      const t2 = ledger.threads.create({ title: "T2", goal: "", projectId: pA.projectId });

      const nowMs = Date.parse("2026-12-09T12:00:00Z");
      const today = "2026-12-09";
      sql`INSERT INTO sh_usage_event (day, at, category, kind, threadId, costUsd, tokens) VALUES (${today}, ${nowMs}, 'chat', 'user', ${t1.threadId}, 0.12, 1200)`;
      sql`INSERT INTO sh_run (operationId, kind, routedThreadId, text, status, createdAt) VALUES ('user:msg_routed', 'user', NULL, 'hi', 'done', ${nowMs})`;
      sql`INSERT INTO sh_usage_event (day, at, category, kind, operationId, threadId, costUsd, tokens) VALUES (${today}, ${nowMs}, 'chat', 'user', 'user:msg_routed', NULL, 0.08, 800)`;
      sql`INSERT INTO sh_usage_event (day, at, category, kind, threadId, costUsd, tokens) VALUES ('2026-11-20', ${nowMs - 20 * 86_400_000}, 'chat', 'user', ${t1.threadId}, 9.99, 99999)`;
      sql`INSERT INTO sh_worker_usage (workerId, seq, day, at, threadId, deviceId, agent, outcome, inputTokens, outputTokens, totalTokens, costUsd) VALUES ('w_1', 1, ${today}, ${nowMs}, ${t2.threadId}, 'dev_1', 'codex', 'reported', 3000, 1500, 4500, 0.35)`;

      expect(sql`SELECT projectId FROM sh_usage_event WHERE operationId='user:msg_routed'`).toEqual([{projectId:null}]);
      sql`UPDATE sh_run SET routedThreadId=${t2.threadId} WHERE operationId='user:msg_routed'`;
      expect(sql`SELECT projectId FROM sh_usage_event WHERE operationId='user:msg_routed'`).toEqual([{projectId:pA.projectId}]);
      const spendBeforeMove = ledger.projects.spend7dByProject(nowMs);
      expect(spendBeforeMove.get(pA.projectId)).toEqual({ stewardTokens: 2000, stewardCostUsd: 0.2, workerTokens: 4500, workerReportedCostUsd: 0.35 });
      expect(spendBeforeMove.get(pB.projectId)).toBeUndefined();

      ledger.projects.attachThread(pB.projectId, t2.threadId);
      const spendAfterMove = ledger.projects.spend7dByProject(nowMs);
      expect(spendAfterMove.get(pA.projectId)).toEqual({ stewardTokens: 1200, stewardCostUsd: 0.12, workerTokens: 0, workerReportedCostUsd: 0 });
      expect(spendAfterMove.get(pB.projectId)).toEqual({ stewardTokens: 800, stewardCostUsd: 0.08, workerTokens: 4500, workerReportedCostUsd: 0.35 });
      const service=new ThreadDeletion({ledger,online:()=>true,media:()=>null,notify:()=>{},
        enqueue:async()=>{},cancelFollowup:async()=>{},cancelWatch:()=>{},settleUsage:async()=>{}});
      const {revision}=cleanupImpact(ledger,ledger.threads.get(t2.threadId)!,Date.now());
      expect(await service.start(t2.threadId,"remove-moved",revision)).toMatchObject({status:"completed"});
      expect(ledger.projects.spend7dByProject(nowMs)).toEqual(spendAfterMove);
    });
  });
});

describe("ADR-0011 Stage 1 ledger: sh_thread_dep DAG cycle detection, PR ref validation, quotas, and statusOf", () => {
  it("refuses self-loops, multi-hop blocking cycles, archived upstreams, bad PR refs, duplicates, and >8 blocking deps", async () => {
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;

      const tA = ledger.threads.create({ title: "A: Protocol", goal: "" });
      const tB = ledger.threads.create({ title: "B: Steward", goal: "" });
      const tC = ledger.threads.create({ title: "C: UI", goal: "" });
      const tArch = ledger.threads.create({ title: "Archived Upstream", goal: "" });
      ledger.threads.setArchived(tArch.threadId, true);

      expect(ledger.deps.statusOf(tB.threadId)).toEqual({ depStatus: "none", blocking: [] });
      expect(() => ledger.deps.add({ threadId: tA.threadId, dependsOnThreadId: tA.threadId, createdBy: "user:m1" })).toThrow(/dependency_cycle_detected/);
      expect(() => ledger.deps.add({ threadId: tB.threadId, dependsOnThreadId: tArch.threadId, createdBy: "user:m1" })).toThrow(/upstream_thread_archived/);

      // PR URL / satisfyRef validation across satisfyOn modes
      expect(() =>
        ledger.deps.add({ threadId: tB.threadId, dependsOnThreadId: tA.threadId, satisfyOn: "pr_merged", createdBy: "user:m1" }),
      ).toThrow(/invalid_pr_url/);
      expect(() =>
        ledger.deps.add({ threadId: tB.threadId, dependsOnThreadId: tA.threadId, satisfyOn: "pr_merged", prUrl: "not-a-url", createdBy: "user:m1" }),
      ).toThrow(/invalid_pr_url/);
      expect(() =>
        ledger.deps.add({
          threadId: tB.threadId, dependsOnThreadId: tA.threadId, satisfyOn: "report_done",
          prUrl: httpsUrl("github.com", "Example-Org/Otto/pull/101"), createdBy: "user:m1",
        }),
      ).toThrow(/invalid_pr_url/);

      const eBA = ledger.deps.add({
        threadId: tB.threadId, dependsOnThreadId: tA.threadId, satisfyOn: "pr_merged",
        prUrl: httpsUrl("github.com", "Example-Org/Otto/pull/101"), createdBy: "user:m1",
      });
      expect(eBA.satisfyRef).toBe("github:example-org/otto#pr:101");
      expect(ledger.deps.statusOf(tB.threadId).depStatus).toBe("blocked");
      expect(() => ledger.deps.add({ threadId: tB.threadId, dependsOnThreadId: tA.threadId, createdBy: "user:m2" })).toThrow(/duplicate_dependency/);

      const eCB = ledger.deps.add({ threadId: tC.threadId, dependsOnThreadId: tB.threadId, createdBy: "user:m2" });
      expect(eCB.status).toBe("blocking");

      let caughtCycle: ProjectStoreError | null = null;
      try {
        ledger.deps.add({ threadId: tA.threadId, dependsOnThreadId: tC.threadId, createdBy: "user:m3" });
      } catch (err) {
        caughtCycle = err as ProjectStoreError;
      }
      expect(caughtCycle?.code).toBe("dependency_cycle_detected");
      expect(caughtCycle?.details?.cyclePath).toEqual([tA.threadId, tC.threadId, tB.threadId, tA.threadId]);

      // Idempotent satisfyManual + dep_not_found guards + batch statusByThreads
      expect(() => ledger.deps.satisfyManual("dep_missing123", "req_x")).toThrow(/dep_not_found/);
      expect(() => ledger.deps.remove("dep_missing123", "req_x")).toThrow(/dep_not_found/);

      const satBA = ledger.deps.satisfyManual(eBA.edgeId, "req_manual_1");
      expect(satBA.status).toBe("satisfied");
      expect(satBA.satisfiedReason).toBe("manual:req_manual_1");
      const notesAfterFirstSat = ledger.timeline.list(tB.threadId).length;
      const satBAAgain = ledger.deps.satisfyManual(eBA.edgeId, "req_manual_2");
      expect(satBAAgain.satisfiedAt).toBe(satBA.satisfiedAt);
      expect(satBAAgain.satisfiedReason).toBe("manual:req_manual_1");
      expect(ledger.timeline.list(tB.threadId)).toHaveLength(notesAfterFirstSat);

      expect(ledger.deps.statusOf(tB.threadId)).toEqual({ depStatus: "ready", blocking: [] });
      const batchStatuses = ledger.deps.statusByThreads();
      expect(batchStatuses.get(tB.threadId)).toBe("ready");
      expect(batchStatuses.get(tC.threadId)).toBe("blocked");
      expect(batchStatuses.has(tA.threadId)).toBe(false);

      // Satisfied eBA no longer blocks A -> C or counts against MAX_DEPS_PER_THREAD
      expect(ledger.deps.add({ threadId: tA.threadId, dependsOnThreadId: tC.threadId, createdBy: "user:m4" }).status).toBe("blocking");
      const upstreams = Array.from({ length: MAX_DEPS_PER_THREAD + 1 }, (_, idx) => ledger.threads.create({ title: `Up ${idx}`, goal: "" }));
      for (let i = 0; i < MAX_DEPS_PER_THREAD; i++) {
        ledger.deps.add({ threadId: tB.threadId, dependsOnThreadId: upstreams[i]!.threadId, createdBy: `user:q_${i}` });
      }
      expect(() =>
        ledger.deps.add({ threadId: tB.threadId, dependsOnThreadId: upstreams[MAX_DEPS_PER_THREAD]!.threadId, createdBy: "user:q_over" }),
      ).toThrow(/max_deps_exceeded/);
    });
  });
});
