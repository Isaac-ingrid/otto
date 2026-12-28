import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { collectZeroCheckoutPrDiff } from "../src/pr-diff.ts";

describe("pr diff", () => {
  it("collects zero-checkout PR diff without touching dirty working tree and refuses octopus merges", async () => {
    const root = mkdtempSync(join(tmpdir(), "otto-prdiff-test-"));
    try {
      const remoteBare = join(root, "remote.git");
      const localClone = join(root, "local");

      execFileSync("git", ["init", "--bare", "-b", "main", remoteBare]);
      // Seed both PR refs entirely inside the disposable bare fixture. No working
      // checkout, user Git identity, hooks or push transport are needed.
      const revision = (ref: string, id: number, parents: number[], file: string, body: string) => [
        "commit " + ref, "mark :" + id, "committer Dev <dev@example.com> 1700000000 +0000",
        "data 4", "test",
        ...parents.map((parent, i) => (i ? "merge :" : "from :") + parent),
        "M 100644 inline " + file, "data " + Buffer.byteLength(body), body, "",
      ].join("\n");
      const input = [
        revision("refs/heads/main", 1, [], "app.ts", "export const v = 1;\n"),
        revision("refs/pull/7/head", 2, [1], "app.ts", "export const v = 2;\nexport const added = true;\n"),
        revision("refs/heads/side-a", 3, [1], "a.txt", "a\n"),
        revision("refs/heads/side-b", 4, [1], "b.txt", "b\n"),
        revision("refs/pull/8/head", 5, [2, 3, 4], "a.txt", "a\n"),
        "done\n",
      ].join("\n");
      execFileSync("git", ["-C", remoteBare, "fast-import", "--quiet"], { input });
      const prHeadSha = execFileSync("git", ["-C", remoteBare, "rev-parse", "refs/pull/7/head"], { encoding: "utf8" }).trim();

      // Clone locally and dirty the working tree
      execFileSync("git", ["clone", remoteBare, localClone]);
      writeFileSync(join(localClone, "app.ts"), "// UNCOMMITTED LOCAL EDIT\n", "utf8");

      const diffRes = await collectZeroCheckoutPrDiff({
        repoPath: localClone,
        defaultBranch: "main",
        args: {
          repoId: "repo_test",
          prNumber: 7,
          headSha: prHeadSha,
        },
      });
      expect(diffRes.ok).toBe(true);
      if (diffRes.ok) {
        expect(diffRes.diff.headSha).toBe(prHeadSha);
        expect(diffRes.diff.patch).toContain("+export const added = true;");
        expect(diffRes.diff.changedFiles).toContain("app.ts");
      }
      // Local dirty working tree must be 100% untouched!
      const dirtyStatus = execFileSync("git", ["-C", localClone, "diff"], { encoding: "utf8" });
      expect(dirtyStatus).toContain("// UNCOMMITTED LOCAL EDIT");

      // PR #8 has three parents and must be refused.
      const octoRes = await collectZeroCheckoutPrDiff({
        repoPath: localClone,
        defaultBranch: "main",
        args: {
          repoId: "repo_test",
          prNumber: 8,
        },
      });
      expect(octoRes.ok).toBe(false);
      if (!octoRes.ok) {
        expect(octoRes.code).toBe("octopus_merge_refused");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
