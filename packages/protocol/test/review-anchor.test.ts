import { expect, it } from "vitest";
import { ReviewAnchorSchema, ReviewRepairSchema, WorkerDiffFileSchema } from "../src/git.ts";

const anchor = { workerId: "w", path: "源.ts", baseSha: "a".repeat(40), headSha: "b".repeat(40),
  patchDigest: "c".repeat(64), patchDigestVersion: 1, side: "new", line: 1,
  hunkHeader: "@@ -1 +1 @@", quotedLines: ["+ok"], comment: "check" };

it("accepts v1, defaults to Otto and keeps legacy diff files readable", () => {
  const file = { path: "x", status: "M", binary: false, insertions: 1, deletions: 0 };
  expect(WorkerDiffFileSchema.safeParse(file).success).toBe(true);
  expect(WorkerDiffFileSchema.safeParse({ ...file, patchDigest: anchor.patchDigest }).success).toBe(false);
  expect(ReviewRepairSchema.parse({ threadId: "t", branch: "branch", requestId: "abcdefgh",
    revision: anchor.patchDigest, anchors: [anchor] }).route).toBe("otto");
});

it("requires full version, valid path and bounded context, no extra fields", () => {
  for (const invalid of [{ patchDigest: undefined }, { patchDigestVersion: 2 }, { patchDigest: "abc" },
    { oldPath: "../x" }, { path: "/x" }, { baseSha: "main" }, { side: "left" }, { line: 0 },
    { hunkHeader: "fake" }, { quotedLines: [] }, { comment: "  " }, { mode: "write" }]) {
    expect(ReviewAnchorSchema.safeParse({ ...anchor, ...invalid }).success).toBe(false);
  }
});
