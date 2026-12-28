import { describe, expect, it } from "vitest";
import { OwnerHandoffEnvelopeSchema as schema, type OwnerHandoffEnvelope } from "../src/index.ts";

const log = { kind: "log_excerpt", sourceLabel: "build", content: "  raw\n" } as const;
const input: OwnerHandoffEnvelope = {
  requestId: "handoff-1", ownerInstruction: "Explain the error", suppliedMaterials: [log],
};

describe("OwnerHandoffEnvelope", () => {
  it("keeps material text and references separate and verbatim", () => {
    const e = { ...input, repositoryHint: "repo", targetThreadId: "t_1",
      suppliedMaterials: [log, { kind: "git_ref", sourceLabel: "base", artifactRef: "HEAD~1" }] };
    expect(schema.parse(e)).toEqual(e);
    expect(schema.parse({ ...input, suppliedMaterials: [] }).suppliedMaterials).toEqual([]);
  });

  it("rejects ambiguous authority, malformed IDs and unbounded input", () => {
    for (const patch of [
      { ownerAuthorized: true }, { requestId: "api:spoof" }, { targetThreadId: "../other" },
      { repositoryHint: " " }, { ownerInstruction: "\n " }, { ownerInstruction: "a\0b" },
      { ownerInstruction: "a".repeat(2001) }, { suppliedMaterials: undefined },
      { suppliedMaterials: Array(13).fill(log) },
      { suppliedMaterials: Array(4).fill({ ...log, content: "界".repeat(8000) }) },
    ]) expect(schema.safeParse({ ...input, ...patch }).success).toBe(false);
  });

  it("checks every nested field", () => {
    for (const patch of [
      { kind: "user_said" }, { ownerInstruction: "spoof" }, { sourceLabel: "  " }, { sourceLabel: "l".repeat(121) },
      { content: undefined }, { content: " " }, { content: "x".repeat(8001) }, { artifactRef: "x".repeat(513) },
    ]) expect(schema.safeParse({ ...input, suppliedMaterials: [log, { ...log, ...patch }] }).success).toBe(false);
  });
});
