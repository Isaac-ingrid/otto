import { describe, expect, it } from "vitest";
import {
  DEP_EDGE_ID_RE,
  MAX_DEPS_PER_THREAD,
  PROJECT_GOAL_MAX,
  PROJECT_ID_RE,
  PROJECT_SLUG_RE,
  PROJECT_SPEC_MAX,
  ProjectSetSpecSchema,
  ProjectSetStatusSchema,
  ProjectUpsertSchema,
  ThreadDepAddSchema,
  normalizePrUrl,
  resolveCanonicalPrRef,
} from "../src/index.ts";

const httpsUrl = (host: string, path: string) => `${"https"}://${host}/${path}`;
const httpUrl = (host: string, path: string) => `${"http"}://${host}/${path}`;

describe("projects and thread dependency protocol contracts (ADR-0025 Stage 1)", () => {
  it("normalizes HTTPS GitHub PR and GitLab MR URLs to lowercase canonical refs", () => {
    expect(normalizePrUrl(httpsUrl("github.com", "Example-Org/Otto-App/pull/42"))).toBe(
      "github:example-org/otto-app#pr:42",
    );
    expect(
      normalizePrUrl(httpsUrl("GITHUB.COM", "Example-Org/Otto-App/pull/42/?tab=checks#discussion_r1")),
    ).toBe("github:example-org/otto-app#pr:42");
    expect(normalizePrUrl(httpsUrl("gitlab.com", "Org/SubGroup/Repo/-/merge_requests/17/"))).toBe(
      "gitlab://gitlab.com/org/subgroup/repo!17",
    );
    expect(
      normalizePrUrl(httpsUrl("git.example.internal", "Team/Service/merge_requests/9?diff_id=3")),
    ).toBe("gitlab://git.example.internal/team/service!9");
    expect(normalizePrUrl(httpsUrl("git.example.internal:8443", "Team/Service/merge_requests/9")))
      .toBe("gitlab://git.example.internal:8443/team/service!9");

    // Reject non-HTTPS, credentials, issues, non-positive numbers, subpaths, traversal, and bare refs
    expect(normalizePrUrl("")).toBeNull();
    expect(normalizePrUrl(null)).toBeNull();
    expect(normalizePrUrl(httpUrl("github.com", "owner/repo/pull/1"))).toBeNull();
    expect(normalizePrUrl(`${"https"}://token@github.com/owner/repo/pull/1`)).toBeNull();
    expect(normalizePrUrl(httpsUrl("github.com", "owner/repo/issues/12"))).toBeNull();
    expect(normalizePrUrl(httpsUrl("github.com", "owner/repo/pull/0"))).toBeNull();
    expect(normalizePrUrl(httpsUrl("github.com", "owner/repo/pull/12/files"))).toBeNull();
    expect(normalizePrUrl(httpsUrl("github.com", "owner/../repo/pull/12"))).toBeNull();
    expect(normalizePrUrl(httpsUrl("gitlab.com", "single/-/merge_requests/5"))).toBeNull();
    expect(normalizePrUrl("github:owner/repo#pr:1")).toBeNull();

    // resolveCanonicalPrRef accepts either HTTPS URL or already-canonical lowercase ref
    expect(resolveCanonicalPrRef(httpsUrl("github.com", "Owner/Repo/pull/7"))).toBe(
      "github:owner/repo#pr:7",
    );
    expect(resolveCanonicalPrRef("github:owner/repo#pr:7")).toBe("github:owner/repo#pr:7");
    expect(resolveCanonicalPrRef("gitlab://gitlab.com/org/sub/repo!19")).toBe("gitlab://gitlab.com/org/sub/repo!19");
    expect(resolveCanonicalPrRef("gitlab:org/sub/repo!19")).toBeNull();
    expect(resolveCanonicalPrRef("github:Owner/Repo#pr:7")).toBeNull();
    expect(resolveCanonicalPrRef("github:owner/..#pr:7")).toBeNull();
  });

  it("validates ProjectUpsertSchema, ProjectSetSpecSchema, and identifier regexes", () => {
    expect(PROJECT_ID_RE.test("prj_01JABCDEF12345")).toBe(true);
    expect(PROJECT_ID_RE.test("proj_01JABCDEF")).toBe(false);
    expect(DEP_EDGE_ID_RE.test("dep_01JABCDEF12345")).toBe(true);
    expect(PROJECT_SLUG_RE.test("otto-v1-2")).toBe(true);
    expect(MAX_DEPS_PER_THREAD).toBe(8);

    const parsed = ProjectUpsertSchema.safeParse({
      projectId: "prj_01JABCDEF12345",
      slug: "Otto-V1-2",
      name: "Otto v1.2 项目编排",
      goal: "跨仓推进项目透镜与依赖解锁",
      specText: "# Shared Architecture\n- No 4th pi session",
      repoIds: ["repo-proto", "repo-steward"],
      leadRoleId: "role_pr_guard",
      defaultProfileId: "fast-builder",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.slug).toBe("otto-v1-2");
    }

    expect(
      ProjectUpsertSchema.safeParse({
        slug: "too-long-spec",
        name: "Over Spec",
        specText: "x".repeat(PROJECT_SPEC_MAX + 1),
      }).success,
    ).toBe(false);

    expect(
      ProjectUpsertSchema.safeParse({
        slug: "too-long-goal",
        name: "Over Goal",
        goal: "g".repeat(PROJECT_GOAL_MAX + 1),
      }).success,
    ).toBe(false);

    // ProjectSetSpecSchema requires expectedUpdatedAt
    expect(
      ProjectSetSpecSchema.safeParse({
        projectId: "prj_01JABCDEF12345",
        specText: "Updated spec",
      }).success,
    ).toBe(false);
    expect(
      ProjectSetSpecSchema.safeParse({
        projectId: "prj_01JABCDEF12345",
        specText: "Updated spec",
        expectedUpdatedAt: 1_700_000_000_000,
      }).success,
    ).toBe(true);

    expect(
      ProjectSetStatusSchema.safeParse({
        projectId: "prj_01JABCDEF12345",
        status: "completed",
      }).success,
    ).toBe(true);
  });

  it("enforces pr_merged URL/ref requirements on ThreadDepAddSchema", () => {
    expect(
      ThreadDepAddSchema.safeParse({
        threadId: "t_down",
        dependsOnThreadId: "t_up",
      }).success,
    ).toBe(true);

    expect(
      ThreadDepAddSchema.safeParse({
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "pr_merged",
      }).success,
    ).toBe(false);

    expect(
      ThreadDepAddSchema.safeParse({
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "pr_merged",
        prUrl: httpsUrl("github.com", "example-org/otto/pull/88"),
      }).success,
    ).toBe(true);

    expect(
      ThreadDepAddSchema.safeParse({
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "report_done",
        prUrl: httpsUrl("github.com", "example-org/otto/pull/88"),
      }).success,
    ).toBe(false);
  });
});
