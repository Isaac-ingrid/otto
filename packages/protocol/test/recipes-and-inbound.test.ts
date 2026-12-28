import { describe, expect, it } from "vitest";
import {
  InboundRouteUpsertSchema,
  isBuiltInSquadRecipe,
  isNonGitInboundSource,
  isValidCustomRecipeId,
  isValidInboundSource,
  isValidRecipeId,
  MAX_REPAIR_ROUNDS_CAP,
  normalizeRecipeId,
  ProposedLaunchPlanLegSchema,
  ProposedRoleActionSchema,
  ProposedStartWorkerActionSchema,
  resolveCanonicalIssueRef,
  SquadRecipeSpecSchema,
  SquadRecipeUpsertSchema,
  ThreadDepAddSchema,
} from "../src/index.ts";

describe("ADR-0020 protocol schemas: declarative squad recipes & pluggable inbound sources", () => {
  it("validates custom SquadRecipeUpsertSchema and rejects built-in collisions, repair cap overflow, localVerify contradiction, and cyclic/arbitrary graph keys", () => {
    const valid = SquadRecipeUpsertSchema.safeParse({
      recipeId: "frontend-visual-verified",
      label: "Frontend Visual Verified",
      description: "Require visual HTML artifact + blind review on UI edits",
      enabled: true,
      spec: {
        blueprintStage: { enabled: false },
        buildStage: {
          builderProfileId: "builder-fast",
          skillSlugs: ["ui-checklist"],
          defaultContract: {
            verifyCommands: ["pnpm test"],
            doNotEdit: ["pnpm-lock.yaml"],
            acceptance: ["Desktop and mobile screenshots attached"],
            maxRepairRounds: MAX_REPAIR_ROUNDS_CAP,
          },
          requireVisualReport: true,
        },
        verifyStage: {
          localVerify: true,
          blindReview: true,
          verifierProfileId: "verifier",
          rubricAddendum: "Check dark-mode contrast and responsive wrapping.",
        },
        match: {
          repoPatterns: ["acme/web-*"],
          labels: ["frontend", "ui"],
          externalRefPrefixes: ["linear:ENG#"],
          pathsTouched: ["apps/web/**"],
        },
        priority: 200,
      },
    });
    expect(valid.success).toBe(true);
    expect(isBuiltInSquadRecipe("gated-standard")).toBe(true);
    expect(isValidCustomRecipeId("frontend-visual-verified")).toBe(true);
    expect(isValidCustomRecipeId("gated-standard")).toBe(false);
    expect(isValidRecipeId("gated-standard")).toBe(true);
    expect(normalizeRecipeId("  Frontend-Visual-Verified ")).toBe("frontend-visual-verified");

    // Built-in collision rejected (including uppercase!) with "built-in" message used for HTTP 409
    for (const builtIn of ["solo-fast", "gated-standard", "blueprint-first", "GATED-STANDARD"]) {
      const res = SquadRecipeUpsertSchema.safeParse({
        recipeId: builtIn,
        label: "Collision",
        spec: { buildStage: {} },
      });
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.issues.some((i) => i.message.includes("built-in"))).toBe(true);
      }
    }

    // CUSTOM_RECIPE_ID_RE boundaries: 1-char, 49-char, underscore rejected
    for (const badId of ["a", "a".repeat(49), "bad_id", "-leading"]) {
      const res = SquadRecipeUpsertSchema.safeParse({
        recipeId: badId,
        label: "Bad",
        spec: { buildStage: {} },
      });
      expect(res.success).toBe(false);
    }

    // Repair rounds outside 0..3 rejected
    expect(SquadRecipeSpecSchema.safeParse({ buildStage: { defaultContract: { maxRepairRounds: 4 } } }).success).toBe(false);
    expect(SquadRecipeSpecSchema.safeParse({ buildStage: { defaultContract: { maxRepairRounds: -1 } } }).success).toBe(false);

    // Semantics A: localVerify: false + non-empty defaultContract.verifyCommands rejected
    const contradictoryLocalVerify = SquadRecipeSpecSchema.safeParse({
      buildStage: { defaultContract: { verifyCommands: ["pnpm test"] } },
      verifyStage: { localVerify: false, blindReview: true },
    });
    expect(contradictoryLocalVerify.success).toBe(false);

    // Path traversal in doNotEdit rejected
    expect(
      SquadRecipeSpecSchema.safeParse({
        buildStage: { defaultContract: { doNotEdit: ["../outside"] } },
      }).success,
    ).toBe(false);

    // Arbitrary graph / cycle fields rejected by `.strict()`
    const cyclic = SquadRecipeSpecSchema.safeParse({
      buildStage: {},
      edges: [{ from: "verify", to: "blueprint" }],
      stages: ["a", "b", "a"],
    });
    expect(cyclic.success).toBe(false);

    // >3 skills rejected on both buildStage and blueprintStage
    expect(SquadRecipeSpecSchema.safeParse({ buildStage: { skillSlugs: ["a", "b", "c", "d"] } }).success).toBe(false);
    expect(
      SquadRecipeSpecSchema.safeParse({
        blueprintStage: { enabled: true, skillSlugs: ["a", "b", "c", "d"] },
        buildStage: {},
      }).success,
    ).toBe(false);
  });

  it("validates linear and generic:<slug> inbound sources, route filters, and custom recipes in launch plans & start_worker actions", () => {
    expect(isValidInboundSource("github")).toBe(true);
    expect(isValidInboundSource("gitlab")).toBe(true);
    expect(isValidInboundSource("linear")).toBe(true);
    expect(isValidInboundSource("generic:pagerduty")).toBe(true);
    expect(isValidInboundSource("generic:ci-alert-1")).toBe(true);
    expect(isValidInboundSource("generic:BAD_SLUG")).toBe(false);
    expect(isValidInboundSource("generic:-leading")).toBe(false);
    expect(isValidInboundSource("jira")).toBe(false);

    expect(isNonGitInboundSource("linear")).toBe(true);
    expect(isNonGitInboundSource("generic:alerts")).toBe(true);
    expect(isNonGitInboundSource("github")).toBe(false);

    const routeOk = InboundRouteUpsertSchema.safeParse({
      routeId: "rt_linear_eng",
      source: "linear",
      repoId: null,
      repoPattern: "*",
      eventTypes: ["issue.create", "issue.update"],
      targetRoleId: "role_triage",
      threadStrategy: "by_external_ref",
      filter: {
        teams: ["ENG"],
        projects: ["Core"],
        labels: ["bug", "urgent"],
        states: ["Triage", "In Progress"],
      },
      enabled: true,
    });
    expect(routeOk.success).toBe(true);

    const genericOk = InboundRouteUpsertSchema.safeParse({
      routeId: "rt_pd",
      source: "generic:pagerduty",
      repoPattern: "*",
      eventTypes: ["incident.triggered"],
      targetRoleId: "role_oncall",
    });
    expect(genericOk.success).toBe(true);

    const badFilter = InboundRouteUpsertSchema.safeParse({
      routeId: "rt_bad",
      source: "linear",
      repoPattern: "*",
      eventTypes: ["issue.create"],
      targetRoleId: "role_triage",
      filter: { unknownKey: ["x"] },
    });
    expect(badFilter.success).toBe(false);

    expect(
      ProposedLaunchPlanLegSchema.safeParse({
        legId: "ui",
        prompt: "Build responsive layout",
        recipe: "frontend-visual-verified",
      }).success,
    ).toBe(true);

    expect(
      ProposedStartWorkerActionSchema.safeParse({
        kind: "start_worker",
        repoRef: "otto",
        prompt: "Implement feature",
        mode: "write",
        recipe: "frontend-visual-verified",
      }).success,
    ).toBe(true);
    expect(
      ProposedStartWorkerActionSchema.safeParse({
        kind: "start_worker",
        repoRef: "otto",
        prompt: "Bad recipe",
        mode: "write",
        recipe: "INVALID_RECIPE!",
      }).success,
    ).toBe(false);
  });

  it("validates issue_closed dependencies and canonical issue refs (positive & negative)", () => {
    expect(resolveCanonicalIssueRef("linear:ENG#issue:ENG-142")).toBe("linear:eng#issue:eng-142");
    expect(resolveCanonicalIssueRef("github:Acme/Otto#issue:42")).toBe("github:acme/otto#issue:42");
    expect(resolveCanonicalIssueRef("generic:jira#issue:OPS-9")).toBe("generic:jira#issue:ops-9");
    expect(resolveCanonicalIssueRef("not-an-issue-ref")).toBeNull();

    expect(
      ThreadDepAddSchema.safeParse({
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "issue_closed",
        satisfyRef: "linear:ENG#issue:ENG-142",
      }).success,
    ).toBe(true);

    expect(
      ThreadDepAddSchema.safeParse({
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "issue_closed",
      }).success,
    ).toBe(false);

    expect(
      ThreadDepAddSchema.safeParse({
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "issue_closed",
        satisfyRef: "https://linear.app/eng/issue/ENG-142",
      }).success,
    ).toBe(false);

    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "add_thread_dep",
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "issue_closed",
        satisfyRef: "linear:ENG#issue:ENG-142",
      }).success,
    ).toBe(true);

    // Negative role actions: missing satisfyRef or mixing prUrl with issue_closed
    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "add_thread_dep",
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "issue_closed",
      }).success,
    ).toBe(false);
    expect(
      ProposedRoleActionSchema.safeParse({
        kind: "add_thread_dep",
        threadId: "t_down",
        dependsOnThreadId: "t_up",
        satisfyOn: "issue_closed",
        prUrl: "https://github.com/acme/otto/pull/1",
      }).success,
    ).toBe(false);
  });
});
