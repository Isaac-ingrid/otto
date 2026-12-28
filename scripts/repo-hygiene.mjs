import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const ignored = new Set([".git", "node_modules", "dist", ".cache", ".verification", ".wrangler",
  ".workbuddy", "playwright-report", "test-results", "coverage"]);
function* walk(base, dir = "") {
  for (const item of readdirSync(path.join(base, dir), { withFileTypes: true })) {
    const file = dir ? dir + "/" + item.name : item.name;
    if (item.isDirectory() && !ignored.has(item.name)) yield* walk(base, file);
    if (item.isFile()) yield file;
  }
}

// Migration ledger keys are immutable full IDs. Only these four exact historical
// pairs share a prefix. A third ID or a repeat of either full ID still fails.
const historical = new Set([
  "009_history_relay 009_web", "010_history_relay_cursor 010_routing",
  "014_reap_reconcile 014_worker_questions", "021_model_switch 021_webauthn",
]);

function localLinks(source) {
  const prose = source.replace(/^ *(```+|~~~+).*?^ *\1 *$/gms, "").replace(/`[^`\n]+`/g, "");
  const links = [];
  for (const m of prose.matchAll(/(?:\]\(\s*|^ {0,3}\[[^\]\n]+\]:\s*)(?:<([^>]+)>|((?:[^\s()]|\([^()\n]*\))+))/gm)) {
    const target = m[1] ?? m[2];
    if (!/^(?:[a-z][\w+.-]*:|\/\/)/i.test(target)) links.push(target);
  }
  return links;
}

function scripts(command, check) {
  for (const line of command.split(/\n|&&|\|\||;/)) {
    const launch = line.match(/(?:^|\s)(?:node|tsx|bash|sh|python3?|pwsh)\s+(.+)/);
    if (!launch || /^-(?:e|p|c|eval|print)\b/.test(launch[1])) continue;
    for (const match of launch[1].matchAll(/(?:^|\s)["']?([./\w-]+\.(?:[cm]?[jt]s|py|sh|ps1))(?=["'\s]|$)/g)) {
      check(match[1]);
    }
  }
}

export function inspectRepo(root = path.resolve(import.meta.dirname, ".."), { allDocs = false } = {}) {
  const errors = [], warnings = [], adrs = new Set();
  const read = file => readFileSync(path.join(root, file), "utf8");
  const exists = file => existsSync(path.join(root, file));
  const checkEntry = (file, dir) => entry => {
    const target = path.resolve(root, dir, entry);
    // This is the generated output of scripts/build-node.mjs on a clean checkout.
    if (target === path.join(root, "apps/steward/dist/node/steward-node.mjs") &&
        exists("apps/steward/scripts/build-node.mjs")) return;
    if (!existsSync(target) || !statSync(target).isFile()) errors.push(file + " missing script " + entry);
  };
  for (const file of walk(root)) {
    const base = path.posix.basename(file);
    if (/\.(test|spec)\.[cm]?[jt]sx?$/i.test(base) &&
        /stage\d+|round\d+|regressions\d+|(?:^|[-_.])misc(?=[-_.])/i.test(base)) {
      errors.push("Timeline test " + file);
    }
    if (file === "apps/steward/src/schema.ts") {
      const ids = [...read(file).matchAll(/\bid\s*:\s*["'](\d{3,}_[^"']+)["']/g)].map(m => m[1]);
      for (const group of Object.values(Object.groupBy(ids, id => id.split("_")[0]))) {
        if (group.length > 1 && !historical.has(group.sort().join(" "))) errors.push("Migration conflict " + group.join(", "));
      }
    }
    if (/^(apps\/steward\/src|packages\/protocol\/src)\/.*\.[cm]?[jt]sx?$/.test(file)) {
      const app = file.startsWith("apps/");
      for (const m of read(file).matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']([^"']+)["']/g)) {
        const spec = m[1];
        const target = spec.startsWith(".") ? path.posix.join(path.posix.dirname(file), spec) : spec;
        if (app ? /^apps\/steward\/ui(?:\/|$)/.test(target) :
          /^(?:apps\/|@isaac2ingrid\/(?:otto|steward|preview-machine)(?:\/|$))/.test(target)) {
          errors.push(file + " forbidden import " + spec);
        }
      }
    }
    if (base === "package.json") {
      const pkg = JSON.parse(read(file));
      if (file === "apps/connector/package.json" && Object.hasOwn(pkg, "dependencies")) {
        errors.push(file + " must have zero runtime dependencies");
      }
      const check = checkEntry(file, path.posix.dirname(file));
      for (const command of Object.values(pkg.scripts ?? {})) scripts(command, check);
      for (const entry of typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {})) check(entry);
    }
    if (/^\.github\/workflows\/.*\.ya?ml$/.test(file)) {
      const yaml = read(file).replace(/^\s*#.*$/gm, "");
      for (const step of yaml.split(/^\s*-\s+(?=name:|uses:|run:|working-directory:)/m)) {
        const dir = step.match(/\bworking-directory:\s*["']?([./\w-]+)/)?.[1] ?? ".";
        scripts(step, checkEntry(file, dir));
      }
    }
    if (!file.endsWith(".md")) continue;
    const adr = file.match(/^docs\/adr\/(\d+)[-_.]/);
    const plan = /^docs\/plan\/(?!README)[^/]+\.md$/.test(file);
    if (!allDocs && !/^(?:AGENTS|CONTEXT|README[^/]*|docs\/(?:(?:adr|plan|plan\/archive)\/)?[^/]+)\.md$/.test(file)) continue;
    const source = read(file);
    const head = source.split("\n").slice(0, 8).join("\n");
    if (adr) {
      if (adrs.has(adr[1])) errors.push("Duplicate ADR " + adr[1]);
      adrs.add(adr[1]);
      if (/(?:Status|Decision)\W+proposed\b/i.test(head)) {
        const date = head.match(/\d{4}-\d\d-\d\d/g)?.sort().at(-1);
        if (!date || Date.now() - Date.parse(date) > 90 * 86400000) warnings.push(file + " stale Proposed ADR (90 days or undated)");
      }
    }
    if (plan && /(?:状态|Status)[*：:\s]*(?:已完成|已落地|已实施|已全部实施|completed|implemented)/i.test(head) &&
        !/冻结|frozen/i.test(head)) warnings.push(file + " completed plan needs archival");
    for (const link of localLinks(source)) {
      let dest;
      try { dest = decodeURIComponent(link.split(/[?#]/)[0]); }
      catch { errors.push(file + " invalid URL " + link); continue; }
      const target = !dest ? file : dest.startsWith("/") ? dest.slice(1) : path.posix.join(path.posix.dirname(file), dest);
      if (target.startsWith("../") || !exists(target)) {
        errors.push(file + " broken link " + link);
        continue;
      }
      const fragment = link.split("#")[1];
      if (fragment && target.endsWith(".md")) {
        const body = read(target);
        const anchors = new Set();
        for (const [, heading] of body.matchAll(/^#{1,6}[ \t]+(.+)$/gm)) {
          const slug = heading.trim().toLowerCase().replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
            .replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "").replaceAll(" ", "-");
          let unique = slug;
          for (let i = 1; anchors.has(unique); i++) unique = slug + "-" + i;
          anchors.add(unique);
        }
        for (const [, id] of body.matchAll(/<(?:a|h[1-6])\b[^>]*\b(?:id|name)=["']([^"']+)["']/gi)) anchors.add(id);
        let anchor;
        try { anchor = decodeURIComponent(fragment); } catch { anchor = null; }
        if (!anchors.has(anchor)) errors.push(file + " missing anchor " + link);
      }
    }
  }
  const canonical = "apps/steward/shared/review.js", asset = "apps/steward/ui/review.js";
  if (exists(canonical) || exists(asset)) {
    if (!exists(canonical) || !exists(asset) || read(canonical) !== read(asset)) errors.push("Review module drift: copy " + canonical + " to " + asset);
  }
  const git = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "--directory", "-z"], { cwd: root, encoding: "utf8" });
  for (const entry of (git.stdout ?? "").split("\0")) {
    if (/^(?:%[^%]+%|\$[{(]?\w+|[a-z]:|undefined|null|node_modules)(?:\/|$)/i.test(entry)) warnings.push("Suspicious untracked path " + entry);
  }
  return { errors, warnings };
}

if (import.meta.main) {
  const { errors, warnings } = inspectRepo(undefined, { allDocs: process.argv.includes("--all-docs") });
  for (const warning of warnings) console.warn("warning:", warning);
  for (const error of errors) console.error("error:", error);
  console.log("Repository hygiene: %d errors, %d warnings", errors.length, warnings.length);
  if (errors.length) process.exitCode = 1;
}
