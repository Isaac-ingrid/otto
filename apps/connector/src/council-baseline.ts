import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// Measured in the adapter's real cwd, never echoed from Steward or parsed from model text.
// A frozen tree digest covers HEAD, binary changes against HEAD and untracked names + bytes.
export async function observeCouncilTree(cwd: string, repoId: string) {
  const git = async (...args: string[]) =>
    (
      await run("git", ["--no-optional-locks", ...args], {
        cwd,
        encoding: "buffer",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 10000,
        windowsHide: true,
      })
    ).stdout;
  try {
    if ((await git("rev-parse", "--show-prefix")).toString().trim()) return null;
    const baseSha = (await git("rev-parse", "HEAD")).toString().trim();
    const status = await git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none");
    const hash = createHash("sha256");
    const add = (v: Buffer | string) => hash.update(String(Buffer.byteLength(v)) + ":").update(v);
    add(baseSha);
    add(status);
    if (status.length) {
      if ((await git("ls-files", "--stage")).toString().match(/^160000 /m)) return null;
      add(await git("diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD", "--"));
      const names = new TextDecoder("utf-8", { fatal: true })
        .decode(await git("ls-files", "-z", "--others", "--exclude-standard"))
        .split("\0")
        .filter(Boolean);
      if (names.length > 512) return null;
      let budget = 16 * 1024 * 1024;
      for (const name of names) {
        const path = join(cwd, name);
        const stat = await lstat(path);
        if (!stat.isFile() || (budget -= stat.size) < 0) return null;
        add(name);
        add(String(stat.mode & 0o111));
        add(await readFile(path));
      }
    }
    return { repoId, baseSha, workingTreeClean: status.length === 0, observedSnapshotDigest: hash.digest("hex") };
  } catch {
    return null;
  }
}
