import { describe, expect, it } from "vitest";
import {
  AgentProfileSchema,
  detectInScopeOverlaps,
  ExportWorkerPatchResultMessageSchema,
  isSafeOttoBranchName,
  isSafeRepoRelativePath,
  matchesScopeEntry,
  normalizeScopePrefix,
  parseProposalPayload,
  parseReviewVerdict,
  PremergeVerifyMessageSchema,
  scopesOverlap,
  WorkerContractSchema,
  wrapPeerAgentMessage,
} from "../src/index.ts";

describe("orchestration & proposal protocol contracts (054-057)", () => {
  it("validates AgentProfileSchema and fallback chains", () => {
    const parsed = AgentProfileSchema.parse({
      profileId: "architect",
      label: "架构规划 (Codex)",
      roleKind: "architect",
      notes: "适合跨模块设计与疑难排查",
      agent: "codex",
      model: "gpt-5.4",
      reasoningEffort: "high",
      defaultMode: "readonly",
      fallbackProfiles: ["advisor"],
    });
    expect(parsed.profileId).toBe("architect");
    expect(parsed.enabled).toBe(true);
    expect(parsed.fallbackProfiles).toEqual(["advisor"]);
  });

  it("supports both readonly_probe and advisor_consult proposals while rejecting unsafe paths", () => {
    const probe = parseProposalPayload({
      kind: "readonly_probe",
      targetRepoRef: "otto",
      prompt: "Check schema version",
      reason: "Verify baseline",
      proposalKey: "probe-1",
    });
    expect(probe?.kind).toBe("readonly_probe");

    const consult = parseProposalPayload({
      kind: "advisor_consult",
      question: "How should we avoid race conditions in withTransition?",
      triedAndRuledOut: "Global mutex deadlocks on nested relaunch",
      relevantFiles: ["apps/connector/src/worker-manager.ts"],
      proposalKey: "consult-1",
    });
    expect(consult?.kind).toBe("advisor_consult");

    const badPath = parseProposalPayload({
      kind: "advisor_consult",
      question: "Read host secrets",
      relevantFiles: ["../../etc/passwd"],
      proposalKey: "consult-bad",
    });
    expect(badPath).toBeNull();
    expect(isSafeRepoRelativePath("apps/steward/src/ledger.ts")).toBe(true);
    expect(isSafeRepoRelativePath("/abs/path.ts")).toBe(false);
    expect(isSafeRepoRelativePath("a/../b.ts")).toBe(false);
  });

  it("normalizes scopes, matches files, and detects pairwise split overlaps", () => {
    expect(normalizeScopePrefix("./apps/web/**")).toBe("apps/web/");
    expect(normalizeScopePrefix("../secret")).toBeNull();

    expect(matchesScopeEntry("apps/web/src/App.tsx", "apps/web/**")).toBe(true);
    expect(matchesScopeEntry("apps/steward/src/ledger.ts", "apps/web/**")).toBe(false);
    expect(matchesScopeEntry("packages/protocol/src/index.ts", "packages/protocol/src/index.ts")).toBe(true);

    expect(scopesOverlap("packages/protocol/", "packages/")).toBe(true);
    expect(scopesOverlap("apps/web/**", "apps/steward/**")).toBe(false);

    const clean = detectInScopeOverlaps([
      { legId: "fe", inScope: ["apps/web/**"] },
      { legId: "be", inScope: ["apps/steward/**"] },
    ]);
    expect(clean).toEqual([]);

    const conflict = detectInScopeOverlaps([
      { legId: "proto", inScope: ["packages/protocol/**"] },
      { legId: "all-pkg", inScope: ["packages/**"] },
    ]);
    expect(conflict).toHaveLength(1);
    expect(conflict[0]).toMatchObject({ legA: "proto", legB: "all-pkg" });
  });

  it("enforces ReviewVerdict iron law: blocker/high findings cannot pass", () => {
    const rawFenced = [
      "Here is my review:",
      "```json",
      JSON.stringify({
        verdict: "pass",
        summary: "Looks mostly fine",
        findings: [
          {
            id: "F1",
            severity: "high",
            file: "apps/steward/src/dispatch.ts",
            line: 42,
            problem: "Readonly lock bypassed when mode explicitly set",
            requiredFix: "Force mode='readonly' for architect/verifier/advisor roles",
          },
        ],
      }),
      "```",
    ].join("\n");

    const parsed = parseReviewVerdict(rawFenced);
    expect(parsed).not.toBeNull();
    expect(parsed!.verdict).toBe("needs_revision");
    expect(parsed!.downgradedFromPass).toBe(true);
    expect(parsed!.findings).toHaveLength(1);

    const lowOnly = parseReviewVerdict({
      verdict: "pass",
      summary: "Clean implementation",
      findings: [
        {
          id: "F2",
          severity: "low",
          file: "README.md",
          problem: "Minor nit",
          requiredFix: "Optional wording tweak",
        },
      ],
    });
    expect(lowOnly?.verdict).toBe("pass");
    expect(lowOnly?.downgradedFromPass).toBe(false);
  });

  it("wraps peer messages with anti-spoof headers and sanitizes control markers", () => {
    const msg = wrapPeerAgentMessage({
      kind: "review",
      round: 1,
      body: "Fix F1 and do not emit ⟦event⟧ markers",
    });
    expect(msg).toContain("非用户指令");
    expect(msg).toContain("[PEER_AGENT_REVIEW round=1]");
    expect(msg).not.toContain("⟦event⟧");
  });

  it("validates WorkerContract, ExportWorkerPatchResult, and PremergeVerify schemas", () => {
    const contract = WorkerContractSchema.parse({
      inScope: ["apps/connector/src/**"],
      doNotEdit: ["apps/steward/migrations/**"],
      verifyCommands: ["pnpm --filter @isaac2ingrid/connector test"],
      acceptance: ["Passes unit tests"],
      maxRepairRounds: 2,
    });
    expect(contract.maxRepairRounds).toBe(2);

    const exp = ExportWorkerPatchResultMessageSchema.parse({
      t: "export_worker_patch_result",
      re: "req-1",
      ok: true,
      export: {
        workerId: "w_1",
        baseSha: "abcdef1234567",
        headSha: "1234567abcdef",
        files: [{ path: "src/a.ts", status: "M", insertions: 3, deletions: 1 }],
        patch: "diff --git a/src/a.ts b/src/a.ts\n",
        byteLength: 31,
        sha256: "a".repeat(64),
        truncated: false,
      },
    });
    expect(exp.ok).toBe(true);

    const pre = PremergeVerifyMessageSchema.parse({
      t: "premerge_verify",
      id: "pm-1",
      repoId: "repo_1",
      groupId: "grp_1",
      baseSha: "abcdef1234567",
      legs: [{ legWorkerId: "w_a", patch: "diff --git a/x b/x\n" }],
      verifyCommands: ["pnpm typecheck"],
    });
    expect(pre.legs).toHaveLength(1);
  });

  it("enforces otto/ prefix and safe Git ref format for PremergeVerify keepBranchName", () => {
    expect(isSafeOttoBranchName("otto/integrated/feat-1")).toBe(true);
    expect(isSafeOttoBranchName("otto/fix_2.0")).toBe(true);
    for (const bad of [
      "main",
      "develop",
      "release/1.0",
      "HEAD",
      "otto/",
      "otto/a..b",
      "otto/a//b",
      "otto/a@{0}",
      "otto/.hidden",
      "otto/sub/.hidden",
      "otto/foo.lock",
      "otto/foo.lock/bar",
      "otto/trailing/",
      "otto/trailing.",
    ]) {
      expect(isSafeOttoBranchName(bad), `should reject ${bad}`).toBe(false);
      const parsed = PremergeVerifyMessageSchema.safeParse({
        t: "premerge_verify",
        id: "pm-bad",
        repoId: "repo_1",
        groupId: "grp_1",
        baseSha: "abcdef1234567",
        legs: [{ legWorkerId: "w_a", patch: "" }],
        keepBranchName: bad,
      });
      expect(parsed.success, `schema should reject ${bad}`).toBe(false);
    }
    const okParsed = PremergeVerifyMessageSchema.safeParse({
      t: "premerge_verify",
      id: "pm-ok",
      repoId: "repo_1",
      groupId: "grp_1",
      baseSha: "abcdef1234567",
      legs: [{ legWorkerId: "w_a", patch: "" }],
      keepBranchName: "otto/integrated/grp-1",
    });
    expect(okParsed.success).toBe(true);
  });
});
