// Build in the same checkout as prepack. No hash is ever learned from a download.
// The JS + UI archive is platform-independent. Each supported target gets a pin.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const app = fileURLToPath(new URL("../apps/steward/", import.meta.url));
export function packageLocalSteward(version) {
  execFileSync(process.execPath, [join(app, "scripts/build-node.mjs"), "--local"], { stdio: "inherit" });
  const dist = join(app, "dist/local");
  const entry = "node/steward-node.mjs";
  const files = { [entry]: readFileSync(join(dist, entry)).toString("base64") };
  for (const item of readdirSync(join(app, "ui"), { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue;
    const path = join(item.parentPath, item.name);
    files[path.slice(app.length).replaceAll("\\", "/")] = readFileSync(path).toString("base64");
  }
  const archive = gzipSync(JSON.stringify({ version, files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a < b ? -1 : 1)) }));
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const name = "steward-" + version + "-" + sha256 + ".json.gz";
  writeFileSync(join(dist, name), archive);
  const manifests = ["win32", "linux", "darwin"].flatMap(platform => ["arm64", "x64"].map(arch => ({
    version, platform, arch, nodeRange: ">=24.0.0 <25.0.0", protocolCompatibility: "1",
    artifactUrl: "https://github.com/Isaac-ingrid/otto/releases/download/v" + version + "/" + name,
    byteLength: archive.byteLength, sha256,
  })));
  writeFileSync(join(dist, "manifest.json"), JSON.stringify(manifests, null, 2) + "\n");
  return manifests;
}
