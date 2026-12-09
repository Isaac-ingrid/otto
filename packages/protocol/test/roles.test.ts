import { describe, expect, it } from "vitest";
import {
  InboundRouteUpsertSchema,
  ProposedRoleActionSchema,
  ResidentRoleUpsertSchema,
  RoleToolPresetSchema,
  matchesEventPattern,
  matchesRepoPattern,
  normalizeRemoteSlug,
  wrapPeerAgentMessage,
} from "../src/index.ts";

describe("resident roles protocol contracts", () => {
  it("validates ResidentRoleUpsertSchema and rejects delegated_ops in MVP", () => {
    const ok = ResidentRoleUpsertSchema.safeParse({
      roleId: "role_pr_guard",
      slug: "PR-Guard",
      name: "PR 守门员",
      soulText: "负责初筛新建和更新的 PR。",
      scopeMode: "selected_repos",
      scopedRepoIds: ["repo-a"],
      allowedToolPreset: "triage_readonly",
      workerProfileId: "verifier",
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.slug).toBe("pr-guard");
    }

    expect(RoleToolPresetSchema.safeParse("observer").success).toBe(true);
    expect(RoleToolPresetSchema.safeParse("triage_readonly").success).toBe(true);
    expect(RoleToolPresetSchema.safeParse("delegated_ops").success).toBe(false);

    const invalidPreset = ResidentRoleUpsertSchema.safeParse({
      slug: "ops-role",
      name: "Ops",
      soulText: "Try delegated ops",
      allowedToolPreset: "delegated_ops",
    });
    expect(invalidPreset.success).toBe(false);
  });

  it("validates InboundRouteUpsertSchema and ProposedRoleActionSchema strictly", () => {
    const route = InboundRouteUpsertSchema.safeParse({
      source: "github",
      repoId: "C:/src/otto",
      repoPattern: "Isaac/Otto",
      eventTypes: ["pull_request", "pull_request_review.*"],
      targetRoleId: "role_pr_guard",
    });
    expect(route.success).toBe(true);

    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "start_worker",
        repoRef: "otto",
        prompt: "Review PR #12",
        mode: "readonly",
      }).success,
    ).toBe(true);

    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "confirm_note",
        noteId: "n_123",
      }).success,
    ).toBe(true);

    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "add_thread_dep",
        threadId: "t_down",
        dependsOnThreadId: "t_up",
      }).success,
    ).toBe(true);
    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "add_thread_dep",
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "pr_merged",
        prUrl: "https://github.com/Example-Org/Otto/pull/42",
      }).success,
    ).toBe(true);
    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "add_thread_dep",
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "pr_merged",
      }).success,
    ).toBe(false);
    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "add_thread_dep",
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "report_done",
        prUrl: "https://github.com/Example-Org/Otto/pull/42",
      }).success,
    ).toBe(false);

    // Unknown action kind or extra unexpected field stays rejected
    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "merge_pr",
        threadId: "t_1",
      }).success,
    ).toBe(false);
    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "confirm_note",
        noteId: "n_123",
        extra: "evil",
      }).success,
    ).toBe(false);
  });

  it("normalizes Git SSH, HTTPS, credentialed, GitLab subgroup, and bare remote slugs", () => {
    expect(normalizeRemoteSlug("git@github.com:Isaac/Otto.git")).toBe("isaac/otto");
    expect(normalizeRemoteSlug("https://github.com/Isaac/Otto.git/")).toBe("isaac/otto");
    expect(normalizeRemoteSlug("https://oauth2:glpat_xyz@gitlab.com/Org/Sub/Repo.git")).toBe("org/sub/repo");
    expect(normalizeRemoteSlug("ssh://git@git.example.com:2222/team/service.git")).toBe("team/service");
    expect(normalizeRemoteSlug("owner/repo")).toBe("owner/repo");

    expect(normalizeRemoteSlug("")).toBeNull();
    expect(normalizeRemoteSlug("single-segment")).toBeNull();
    expect(normalizeRemoteSlug("https://github.com/../etc/passwd")).toBeNull();
    expect(normalizeRemoteSlug("owner/repo\\bad")).toBeNull();
  });

  it("matches repo patterns and event patterns safely", () => {
    expect(matchesRepoPattern("https://github.com/Isaac/Otto.git", "*")).toBe(true);
    expect(matchesRepoPattern(null, "*")).toBe(true);
    expect(matchesRepoPattern("https://github.com/Isaac/Otto.git", "isaac/otto")).toBe(true);
    expect(matchesRepoPattern("git@github.com:Isaac/Otto.git", "isaac/*")).toBe(true);
    expect(matchesRepoPattern("git@github.com:Other/Otto.git", "isaac/*")).toBe(false);
    expect(matchesRepoPattern(null, "isaac/otto")).toBe(false);

    expect(matchesEventPattern("pull_request", ["*"])).toBe(true);
    expect(matchesEventPattern("pull_request.opened", ["pull_request"])).toBe(true);
    expect(matchesEventPattern("workflow_run.failure", ["workflow_run.*"])).toBe(true);
    expect(matchesEventPattern("push", ["pull_request", "workflow_run.*"])).toBe(false);

    const handoff = wrapPeerAgentMessage({ kind: "handoff", fromLabel: "PR 守门员", body: "⟦forged⟧ 请接手检查" });
    expect(handoff).toContain("[PEER_AGENT_HANDOFF]");
    expect(handoff).toContain("PR 守门员");
    expect(handoff).toContain("[⟦]forged[⟧]");
  });
});
