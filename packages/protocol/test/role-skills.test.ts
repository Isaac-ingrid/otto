import { describe, expect, it } from "vitest";
import {
  containsManagedSkillSecret,
  MANAGED_SKILL_MAX_BYTES,
  ManagedSkillRemoveSchema,
  ManagedSkillUpsertSchema,
  MAX_ATTACHED_SKILLS_PER_WORKER,
  MAX_SKILLS_PER_ROLE,
  normalizeManagedSkillMarkdown,
  RoleSkillBindingsSetSchema,
  WorkerSkillSlugsSchema,
} from "../src/index.ts";

describe("ADR-0026 managed role skills protocol", () => {
  it("normalizes CRLF/CR to LF with single trailing newline", () => {
    expect(normalizeManagedSkillMarkdown("# Checklist\r\n- item 1\r- item 2\r\n\r\n")).toBe(
      "# Checklist\n- item 1\n- item 2\n",
    );
    expect(normalizeManagedSkillMarkdown("   \r\n\t  ")).toBe("");
  });

  it("validates ManagedSkillUpsertSchema bounds and strictness", () => {
    const ok = ManagedSkillUpsertSchema.safeParse({
      slug: "Security-Audit",
      name: "Security Audit",
      description: "Check auth and SQL boundaries.",
      markdown: "# Security\n- Check auth",
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.slug).toBe("security-audit");

    const blank = ManagedSkillUpsertSchema.safeParse({
      slug: "sec",
      name: "Sec",
      description: "Desc",
      markdown: "   \n  ",
    });
    expect(blank.success).toBe(false);

    const tooLarge = ManagedSkillUpsertSchema.safeParse({
      slug: "sec",
      name: "Sec",
      description: "Desc",
      markdown: "a".repeat(MANAGED_SKILL_MAX_BYTES + 1),
    });
    expect(tooLarge.success).toBe(false);

    const extra = ManagedSkillUpsertSchema.safeParse({
      slug: "sec",
      name: "Sec",
      description: "Desc",
      markdown: "# ok",
      unknownField: true,
    });
    expect(extra.success).toBe(false);
  });

  it("detects high-confidence secrets in managed skill text", () => {
    const fakeOpenAi = ["sk", "proj", "abcdefghijklmnop1234"].join("-");
    const fakeGh = ["ghp", "1234567890abcdef1234"].join("_");
    const fakeAws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const fakePem = ["-----BEGIN", "RSA PRIVATE KEY-----\nabc\n-----END", "RSA PRIVATE KEY-----"].join(" ");
    expect(containsManagedSkillSecret(`Use ${fakeOpenAi}`)).toBe(true);
    expect(containsManagedSkillSecret(`Token ${fakeGh}`)).toBe(true);
    expect(containsManagedSkillSecret(fakeAws)).toBe(true);
    expect(containsManagedSkillSecret(fakePem)).toBe(true);
    expect(containsManagedSkillSecret("# Safe checklist\n- Verify CSRF token checks")).toBe(false);
  });

  it("enforces ManagedSkillRemoveSchema and RoleSkillBindingsSetSchema", () => {
    expect(
      ManagedSkillRemoveSchema.safeParse({
        skillId: "skl_abc12345",
        expectedSha256: "a".repeat(64),
      }).success,
    ).toBe(true);

    const dup = RoleSkillBindingsSetSchema.safeParse({
      bindings: [
        { skillId: "skl_abc12345", attachMode: "always_worker", priority: 10 },
        { skillId: "skl_abc12345", attachMode: "on_demand", priority: 20 },
      ],
    });
    expect(dup.success).toBe(false);

    const overCap = RoleSkillBindingsSetSchema.safeParse({
      bindings: Array.from({ length: MAX_SKILLS_PER_ROLE + 1 }, (_, i) => ({
        skillId: `skl_item_${String(i).padStart(4, "0")}`,
      })),
    });
    expect(overCap.success).toBe(false);

    const overWorker = WorkerSkillSlugsSchema.safeParse(
      Array.from({ length: MAX_ATTACHED_SKILLS_PER_WORKER + 1 }, (_, i) => `skill-${i}`),
    );
    expect(overWorker.success).toBe(false);
  });
});
