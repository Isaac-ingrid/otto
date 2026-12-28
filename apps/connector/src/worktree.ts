// Write-task worktrees, docs/design/connector-pi.md §8.2:
// - location ~/.otto/worktrees/<repoName>-<pathHash>/<branchSlug>;
// - branch otto/<threadSlug>-<n>; starting point is `base` (on relay, the previous
//   worker's branch), defaulting to the local tip of the repository's default branch
//   (no network access);
// - one worktree per write task; no automatic deletion (§8.2).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { RepoCapability } from "@isaac2ingrid/protocol";

const exec = promisify(execFile);

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr?: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await exec("git", args, { cwd, timeout: 30_000 });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    throw new GitError(`git ${args.join(" ")} failed: ${e.message ?? err}`, typeof e.stderr === "string" ? e.stderr : undefined);
  }
}

/** Resolves a path to the top level of the git repository containing it. */
export async function repoTopLevel(path: string): Promise<string> {
  return (await git(path, ["rev-parse", "--show-toplevel"])).trim();
}

/** The repository's default branch, detected purely locally (§8.2: no network access). */
export async function defaultBranch(repoPath: string): Promise<string> {
  // 1. origin/HEAD symbolic ref, when the clone recorded it.
  try {
    const ref = (await git(repoPath, ["symbolic-ref", "refs/remotes/origin/HEAD"])).trim();
    const branch = ref.replace(/^refs\/remotes\/origin\//, "");
    if (branch && branch !== ref) {
      // Prefer the local branch of the same name when it exists.
      if (await branchExists(repoPath, branch)) return branch;
      return ref; // fall back to the remote-tracking ref (still a local tip, no network)
    }
  } catch {
    // not recorded — continue
  }
  // 2. Conventional names.
  for (const candidate of ["main", "master"]) {
    if (await branchExists(repoPath, candidate)) return candidate;
  }
  // 3. Whatever is currently checked out.
  try {
    const current = (await git(repoPath, ["symbolic-ref", "--short", "HEAD"])).trim();
    if (current) return current;
  } catch {
    // detached HEAD — fall through to the commit itself
  }
  return "HEAD";
}

async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  try {
    await git(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** Canonicalizes a user-selected path into the identity Otto uses as `repoId`, plus whatever
 *  Git capability is detected there. Git-backed: identity = git top-level (byte-identical to
 *  what `repoTopLevel` alone returned before this change — every existing repo's `repoId` is
 *  unaffected). Not Git-backed: identity = realpath(path) — a plain workspace has no repo
 *  root to normalize to, so its own canonical filesystem path *is* its identity. */
export async function identifyWorkspace(path: string): Promise<{ repoId: string; capability: RepoCapability }> {
  try {
    const gitRoot = await repoTopLevel(path);
    const remote = await readOriginRemote(gitRoot);
    const branch = await defaultBranch(gitRoot).catch(() => null);
    return { repoId: gitRoot, capability: { kind: "git", gitRoot, defaultBranch: branch, remote } };
  } catch {
    const real = await realpath(path); // throws only if `path` itself doesn't resolve
    return { repoId: real, capability: { kind: "plain" } };
  }
}

async function readOriginRemote(repoPath: string): Promise<string | null> {
  try {
    const stdout = await git(repoPath, ["config", "--get", "remote.origin.url"]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export function slugify(input: string, fallback = "thread"): string {
  const slug = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42)
    .replace(/-+$/g, "");
  return slug || fallback;
}

export interface WorktreeSpec {
  repoPath: string;
  threadId: string;
  /** Starting point; defaults to the local default-branch tip. */
  base?: string;
  /** Overrides the thread slug used in the branch name (tests). */
  slug?: string;
}

export interface WorktreeResult {
  path: string;
  branch: string;
  /** The commit-ish the branch was created from. */
  base: string;
}

export class WorktreeManager {
  constructor(private readonly options: { worktreesRoot: string; maxBranchTries?: number }) {}

  /**
   * Creates a dedicated worktree for one write task. Branch: `otto/<threadSlug>-<n>`
   * with the smallest unused n; directory: `<root>/<repoName>-<pathHash>/<branchSlug>`.
   */
  async create(spec: WorktreeSpec): Promise<WorktreeResult> {
    const slug = spec.slug ?? slugify(spec.threadId);
    const base = spec.base ?? (await defaultBranch(spec.repoPath));
    if (base.startsWith("-") || /[\r\n\0]/.test(base)) {
      throw new GitError(`refused unsafe git base ref '${base}'`);
    }

    // Drop worktree registrations whose directories disappeared, so branch/dir picks
    // are not confused by debris from a cleaned-up worktree.
    await git(spec.repoPath, ["worktree", "prune"]).catch(() => {});

    const maxTries = this.options.maxBranchTries ?? 999;
    let branch = "";
    let dir = "";
    for (let n = 1; n <= maxTries; n++) {
      const candidate = `otto/${slug}-${n}`;
      if (!(await branchExists(spec.repoPath, candidate))) {
        branch = candidate;
        dir = joinDir(this.options.worktreesRoot, spec.repoPath, `${slug}-${n}`);
        break;
      }
    }
    if (!branch) throw new GitError(`no free otto/${slug}-<n> branch within ${maxTries} tries`);

    await git(spec.repoPath, ["worktree", "add", "-b", branch, dir, base]);
    return { path: dir, branch, base };
  }

  /**
   * ADR-0016 Decision 4 step 2: searches `git worktree list --porcelain` for an existing
   * worktree checked out on `branch` strictly inside Otto's managed `worktreesRoot`.
   */
  async findWorktreeByBranch(repoPath: string, branch: string): Promise<string | null> {
    if (!branch || branch.startsWith("-") || /[\r\n\0]/.test(branch)) return null;
    let stdout: string;
    try {
      stdout = await git(repoPath, ["worktree", "list", "--porcelain"]);
    } catch {
      return null;
    }
    const rootReal = await realpath(this.options.worktreesRoot).catch(() => null);
    if (!rootReal) return null;
    const normCase = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
    const isUnderRoot = async (candidatePath: string): Promise<boolean> => {
      const st = await lstat(candidatePath).catch(() => null);
      if (!st || !st.isDirectory() || st.isSymbolicLink()) return false;
      const candReal = await realpath(candidatePath).catch(() => null);
      if (!candReal) return false;
      const rel = relative(normCase(rootReal), normCase(candReal));
      return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    };

    const blocks = stdout.split(/\r?\n\r?\n/);
    const expectedRef = `refs/heads/${branch}`;
    for (const block of blocks) {
      let wtPath: string | null = null;
      let wtBranch: string | null = null;
      let skipBlock = false;
      for (const rawLine of block.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim();
        else if (line.startsWith("branch ")) wtBranch = line.slice("branch ".length).trim();
        else if (line === "bare" || line === "prunable" || line.startsWith("prunable ")) skipBlock = true;
      }
      if (!skipBlock && wtPath && wtBranch === expectedRef && (await isUnderRoot(wtPath))) {
        return normalize(wtPath);
      }
    }
    return null;
  }

  /**
   * ADR-0016 Decision 4 step 3: when the branch exists locally but its worktree directory was
   * removed, recreate a fresh worktree attached to the existing local `branch` (no `-b`).
   */
  async attachExistingBranch(repoPath: string, branch: string, threadId: string): Promise<WorktreeResult | null> {
    if (!branch || branch.startsWith("-") || /[\r\n\0]/.test(branch)) return null;
    await git(repoPath, ["worktree", "prune"]).catch(() => {});
    if (!(await branchExists(repoPath, branch))) return null;
    const slug = slugify(threadId);
    const maxTries = this.options.maxBranchTries ?? 999;
    let dir = "";
    for (let n = 1; n <= maxTries; n++) {
      const candidate = joinDir(this.options.worktreesRoot, repoPath, `${slug}-recreated-${n}`);
      if (!existsSync(candidate)) {
        dir = candidate;
        break;
      }
    }
    if (!dir) throw new GitError(`no free recreated worktree dir for ${branch} within ${maxTries} tries`);
    if (dir.startsWith("-")) throw new GitError(`refused unsafe worktree dir '${dir}'`);
    await git(repoPath, ["worktree", "add", "--", dir, branch]);
    const base = await defaultBranch(repoPath).catch(() => "HEAD");
    return { path: dir, branch, base };
  }

  /** Removes a worktree directory without deleting its branch (used when rolling back a failed recreated adoption). */
  async removeWorktreeKeepBranch(repoPath: string, worktreePath: string): Promise<void> {
    if (!worktreePath || worktreePath.startsWith("-")) {
      throw new GitError(`refused unsafe worktree path '${worktreePath}'`);
    }
    await git(repoPath, ["worktree", "remove", "--force", "--", worktreePath]);
  }

  /** cleanup_worktree (§6.1): refuses dirty or unpushed/unmerged worktrees unless force.
   *  `beforeRemove` (Stage 2 archive hook) runs only after clean/pushed checks pass and
   *  before `git worktree remove`, so a failing archive hook preserves the worktree. */
  async cleanup(
    repoPath: string,
    worktreePath: string,
    opts: {
      force?: boolean;
      base?: string;
      mode?: "write" | "readonly";
      branch?: string | null;
      defaultBranch?: string | null;
      beforeRemove?: () => Promise<void>;
    } = {},
  ): Promise<void> {
    const headSha = (await git(worktreePath, ["rev-parse", "HEAD"]).catch(() => "")).trim();
    let zeroAhead = false;
    let mergedIntoDefault = false;
    if (opts.base) {
      const countOut = await git(worktreePath, ["rev-list", "--count", `${opts.base}..HEAD`]).catch(() => null);
      zeroAhead = countOut?.trim() === "0";
    }
    if (headSha && opts.defaultBranch && opts.defaultBranch !== opts.branch) {
      mergedIntoDefault = await git(repoPath, ["merge-base", "--is-ancestor", headSha, `refs/heads/${opts.defaultBranch}`])
        .then(() => true)
        .catch(() => false);
    }

    if (!opts.force) {
      const dirty = (await git(worktreePath, ["status", "--porcelain"])).trim().length > 0;
      if (dirty) {
        throw new GitError("worktree has uncommitted changes; pass force");
      }
      if (opts.mode !== "readonly" && !zeroAhead && !mergedIntoDefault) {
        const remoteRefs = (await git(worktreePath, ["branch", "-r", "--contains", "HEAD"])).trim();
        if (remoteRefs.length === 0) {
          throw new GitError("worktree has uncommitted changes or unpushed commits; pass force");
        }
      }
    }
    if (opts.beforeRemove) {
      await opts.beforeRemove();
    }
    await git(repoPath, ["worktree", "remove", "--force", worktreePath]);

    if (opts.branch && opts.branch.startsWith("otto/") && (opts.force || zeroAhead || mergedIntoDefault)) {
      await git(repoPath, ["branch", "-D", opts.branch]).catch(() => undefined);
    }
  }
}

/** A detached, read-only checkout for readonly relay legs (issue #8): its branch starts at
 *  `base` and is never switched to (detached HEAD), so the repo's own checkout is untouched. */
export interface ReadonlyWorktreeResult {
  path: string;
  /** The commit the detached HEAD sits on. */
  head: string;
  base: string;
}

/**
 * Creates a worktree for a readonly continuation (issue #8, connector-pi.md §8.3): detached
 * HEAD at `base` — typically the previous write leg's branch — so a review/read task sees
 * that state without checking anything out in the owner's working directory. The detached
 * HEAD also means no branch is ever moved by a task that must not write.
 *
 * The directory is unique per invocation (`<slug>-ro-<n>`, smallest free n): a second
 * readonly leg on the same thread never collides with a live one's directory, and nothing
 * is ever removed here — stale registrations whose directories disappeared are pruned the
 * same way WorktreeManager.create does (PR #54 review finding 2: reusing a fixed path hit
 * git's "missing but already registered", and an unconditional rm could delete a running
 * leg's checkout). Explicit cleanup stays with cleanup_worktree.
 */
export async function createReadonlyWorktree(
  repoPath: string,
  opts: { worktreesRoot: string; base: string; threadId: string; maxTries?: number },
): Promise<ReadonlyWorktreeResult> {
  await git(repoPath, ["worktree", "prune"]).catch(() => {});
  const slugBase = `${slugify(opts.threadId)}-ro`;
  const pathHash = createHash("sha256").update(repoPath).digest("hex").slice(0, 8);
  const repoName = slugify(basename(repoPath), "repo");
  const root = join(opts.worktreesRoot, `${repoName}-${pathHash}`);
  const maxTries = opts.maxTries ?? 999;
  let dir = "";
  for (let n = 1; n <= maxTries; n++) {
    const candidate = join(root, `${slugBase}-${n}`);
    if (!existsSync(candidate)) {
      dir = candidate;
      break;
    }
  }
  if (!dir) throw new GitError(`no free ${slugBase}-<n> worktree within ${maxTries} tries`);
  await git(repoPath, ["worktree", "add", "--detach", dir, opts.base]);
  const head = (await git(dir, ["rev-parse", "HEAD"])).trim();
  return { path: dir, head, base: head };
}

export function managedRepoBucketName(repoPath: string): string {
  const repoName = slugify(basename(repoPath), "repo");
  const pathHash = createHash("sha256").update(repoPath).digest("hex").slice(0, 8);
  return `${repoName}-${pathHash}`;
}

function joinDir(root: string, repoPath: string, branchSlug: string): string {
  return join(root, managedRepoBucketName(repoPath), branchSlug);
}
