import { opendir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import { posix, win32 } from "node:path";
import {
  DIRECTORY_COMPUTER_ROOT,
  DIRECTORY_MAX_BYTES,
  DIRECTORY_MAX_ENTRIES,
  type DirectoryBrowseArgs,
  type DirectoryBrowseResult,
  type DirectoryListing,
} from "@isaac2ingrid/protocol";

const MAX_SCANNED_ENTRIES = 10_000;

interface BrowseOptions {
  platform?: NodeJS.Platform;
  home?: string;
  canonicalize?: (path: string) => Promise<string>;
  openDirectory?: (path: string) => ReturnType<typeof opendir>;
  probeDrive?: (root: string) => Promise<boolean>;
}

async function listDrives(home: string, probe = async (root: string) => (await stat(root)).isDirectory()): Promise<DirectoryListing> {
  const roots = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", letter => letter + ":\\");
  const available = new Set<string>();
  const probes = roots.map(async root => {
    try {
      if (await probe(root)) available.add(root);
    } catch { /* Missing or inaccessible volume. */ }
  });
  // A disconnected mapped drive can outlive the browse RPC. Return the responsive drives.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), 2000); });
  const truncated = await Promise.race([Promise.all(probes).then(() => false), deadline]);
  clearTimeout(timer);
  return { path: DIRECTORY_COMPUTER_ROOT, virtualRoot: true, home, parent: null, truncated,
    directories: roots.filter(root => available.has(root)).map(path => ({ name: path, path })) };
}

export async function browseDirectory(args: DirectoryBrowseArgs, options: BrowseOptions = {}): Promise<DirectoryBrowseResult> {
  const windows = (options.platform ?? process.platform) === "win32";
  const { join, dirname, isAbsolute } = windows ? win32 : posix;
  const canonicalize = options.canonicalize ?? realpath;
  const home = options.home ?? os.homedir();
  let requested = args.path ?? "~";
  if (requested === DIRECTORY_COMPUTER_ROOT) {
    if (windows) {
      const canonicalHome = await canonicalize(home).catch(() => home);
      return { ok: true, listing: await listDrives(canonicalHome, options.probeDrive) };
    }
    requested = "/";
  }
  if (windows && /^[a-z]:$/i.test(requested)) requested = requested.toUpperCase() + "\\";
  const expanded = requested === "~" ? home : requested.startsWith("~/") ? join(home, requested.slice(2)) : requested;
  if (!isAbsolute(expanded)) return { ok: false, code: "invalid_directory" };
  try {
    const path = await canonicalize(expanded);
    const canonicalHome = await canonicalize(home).catch(() => home);
    const driveRoot = windows && /^[a-z]:[\\/]$/i.test(path);
    const listing: DirectoryListing = {
      path, home: canonicalHome, parent: driveRoot ? DIRECTORY_COMPUTER_ROOT : dirname(path) === path ? null : dirname(path),
      directories: [], truncated: false,
    };
    let bytes = Buffer.byteLength(JSON.stringify(listing));
    let scanned = 0;
    const directory = await (options.openDirectory ?? opendir)(path);
    for await (const entry of directory) {
      if (++scanned > MAX_SCANNED_ENTRIES) { listing.truncated = true; break; }
      if (!args.showHidden && entry.name.startsWith(".")) continue;
      const child = join(path, entry.name);
      const isDirectory = entry.isDirectory() || (entry.isSymbolicLink() && await stat(child).then((value) => value.isDirectory(), () => false));
      if (!isDirectory) continue;
      const item = { name: entry.name, path: child };
      const itemBytes = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (listing.directories.length === DIRECTORY_MAX_ENTRIES || bytes + itemBytes > DIRECTORY_MAX_BYTES || child.length > 4096) {
        listing.truncated = true;
        break;
      }
      listing.directories.push(item);
      bytes += itemBytes;
    }
    listing.directories.sort((a, b) => a.name.localeCompare(b.name));
    return { ok: true, listing };
  } catch (error) {
    const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return { ok: false, code: "not_found" };
    if (code === "EACCES" || code === "EPERM") return { ok: false, code: "forbidden" };
    if (code === "ENOTDIR" || code === "EINVAL" || code === "ENAMETOOLONG") return { ok: false, code: "invalid_directory" };
    return { ok: false, code: "browse_failed" };
  }
}
