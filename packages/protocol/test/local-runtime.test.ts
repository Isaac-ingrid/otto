import { expect, it } from "vitest";
import { DirectReadonlyDelegationSchema } from "../src/index.ts";

it("accepts only explicit bounded version-one owner templates", () => {
  const input = { requestId: "owner_request", deviceId: "dev", repoId: "D:\\project", agent: "codex",
    templateId: "inspect_repo_status", templateVersion: 1, mode: "readonly" };
  const accepts = (changes: object) => DirectReadonlyDelegationSchema.safeParse({ ...input, ...changes }).success;
  expect(accepts({})).toBe(true);
  expect(accepts({ templateId: "custom_readonly", taskText: "inspect", slotId: "one" })).toBe(true);
  for (const invalid of [{ templateVersion: 2 }, { cmd: "write" }, { mode: "write" }, { taskText: "write" },
    { templateId: "custom_readonly" }, { templateId: "custom_readonly", taskText: "x".repeat(1201) },
    { slotId: "auto" }, { requestId: "../wrong" }, { provenance: "route:1" }]) expect(accepts(invalid)).toBe(false);
});
