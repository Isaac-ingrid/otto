import { randomBytes, randomUUID } from "node:crypto";
import { fork, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { createServer } from "node:net";
import { once } from "node:events";
import { compatibleRelease, verifyReleaseBytes, LOCAL_STATE_DIRECTORY, PROTOCOL_VERSION, type LocalStewardReleaseManifest as Manifest } from "@isaac2ingrid/protocol";
import { LocalStore } from "./store.ts";
import { connect } from "./pairing.ts";
import { VERSION } from "./version.ts";

declare const __LOCAL_STEWARD_PINS__: Manifest[];
const entry = "node/steward-node.mjs";
const permissions = { mode: 0o600, flag: "wx" } as const;
const contains = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
};

export function localPaths(home = homedir(), remote = process.env.OTTO_HOME) {
  const root = resolve(home, LOCAL_STATE_DIRECTORY);
  const control = resolve(home, ".otto-local-control");
  const connector = join(root, "connector");
  const db = join(root, "steward.sqlite");
  const canonical = (p: string): string => existsSync(p) ? realpathSync.native(p)
    : dirname(p) === p ? p : resolve(canonical(dirname(p)), relative(dirname(p), p));
  for (const path of [join(home, ".otto"), ...(remote?.trim() ? [resolve(remote.trim())] : [])]) {
    if ([root, control].some(dir => contains(canonical(dir), canonical(path)) || contains(canonical(path), canonical(dir)))) {
      throw new Error("Local and remote Otto state overlap");
    }
  }
  for (const path of [root, control, join(control, "authority.sqlite"), connector, join(root, "runtime"), db, join(root, "login.json"), join(connector, "connector.sqlite")]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || stat.isFile() && stat.nlink !== 1)) throw new Error("Linked local state refused");
  }
  return { root, connector, db, control };
}

export function checkCompatibility(pin: Manifest) {
  if (!compatibleRelease(pin, { platform: process.platform, version: VERSION, arch: process.arch,
    node: process.versions.node, protocol: PROTOCOL_VERSION.max })) {
    throw new Error("Incompatible local release. Use Node 24 and matching Otto versions.");
  }
}

async function download(pin: Manifest) {
  const response = await fetch(pin.artifactUrl, { signal: AbortSignal.timeout(120000) });
  if (!response.ok || !response.body || !response.url.startsWith("https:")) throw new Error("Local release unavailable");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > pin.byteLength) throw new Error("Overlong local release");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Only the CLI's build-time pins reach this function. An offline mirror may
// supply bytes but cannot replace the manifest. Recheck cached code at each boot.
export async function installLocal(root: string, pin: Manifest, offline?: string) {
  checkCompatibility(pin);
  const runtime = join(root, "runtime");
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(runtime, ".stage-"));
  const name = pin.version + "-" + pin.sha256;
  const target = join(runtime, name);
  const cached = join(target, "archive.gz");
  const pointer = join(runtime, "active.json");
  try {
    const source = offline || (existsSync(cached) ? cached : null);
    const bytes = source ? readFileSync(source) : await download(pin);
    writeFileSync(join(stage, "archive.gz"), bytes, permissions);
    await verifyReleaseBytes(pin, bytes);
    const { version, files } = JSON.parse(gunzipSync(bytes, { maxOutputLength: 256 * 1024 ** 2 }).toString());
    if (version !== pin.version || !files[entry] || !files["ui/workspace.html"] || !files["ui/workspace.js"]) {
      throw new Error("Incomplete or incompatible local release");
    }
    const installed = existsSync(target);
    for (const [key, data] of Object.entries(files)) {
      if (typeof data !== "string" || key !== entry && !/^ui\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+$/.test(key)) {
        throw new Error("Invalid release path");
      }
      const content = Buffer.from(data, "base64");
      if (installed) {
        if (!readFileSync(join(target, key)).equals(content)) throw new Error("Local installation modified");
      } else {
        mkdirSync(dirname(join(stage, key)), { recursive: true });
        writeFileSync(join(stage, key), content, permissions);
      }
    }
    if (!installed) renameSync(stage, target);
    const tmp = pointer + "." + randomUUID();
    writeFileSync(tmp, JSON.stringify({ name }), permissions);
    renameSync(tmp, pointer);
    return join(target, entry);
  } finally {
    rmSync(stage, { force: true, recursive: true });
  }
}

async function availablePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  if (!address || typeof address === "string") throw new Error("No local port available");
  return address.port;
}

const guide = `Local checks and remote observation pause when this computer sleeps.
电脑休眠后后台巡检与远程观察暂停。
Phone: use Tailscale Serve or a Cloudflare Tunnel HTTPS hostname pointing at
the printed loopback address. Preserve Host and X-Forwarded-Proto. Set OTTO_LOCAL_ORIGIN
to that HTTPS origin. Keep password/passkey, CSRF and session checks enabled.`;

export async function localCommand(args: string[], daemon: (dir: string, name: string) => Promise<void>) {
  console.log(guide);
  if (args[0] === "--help") return;
  if (args.length && args[0] !== "migrate") throw new Error("Usage: otto local [migrate ...]");
  const paths = localPaths();
  const pin = __LOCAL_STEWARD_PINS__.find(p => p.platform === process.platform && p.arch === process.arch);
  if (!pin) throw new Error("Unsupported local platform");
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  const script = await installLocal(paths.root, pin, process.env.OTTO_LOCAL_ARTIFACT);

  const env = {
    OTTO_LOCAL_CONTROL: join(paths.control, "authority.sqlite"),
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: homedir(),
    ...(process.platform === "win32" && {
      USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP, TMP: process.env.TMP,
    }),
    HOST: "127.0.0.1", OTTO_DB_PATH: paths.db, OTTO_CONFIG_DIR: paths.root,
    NODE_ENV: "production",
  };
  if (args[0] === "migrate") {
    const result = spawnSync(process.execPath, [script, ...args], { stdio: "inherit", env });
    if (result.status !== 0) throw new Error("Migration failed");
    return;
  }
  const login = join(paths.root, "login.json");
  if (!existsSync(login)) {
    writeFileSync(login, JSON.stringify({ port: await availablePort(), SERVER_KEY: randomBytes(32).toString("hex"), LOGIN_PASSWORD: randomBytes(24).toString("base64url") }), permissions);
  }
  const { port, SERVER_KEY, LOGIN_PASSWORD } = JSON.parse(readFileSync(login, "utf8"));
  if (!/^[a-f0-9]{64}$/.test(SERVER_KEY) || !/^[\w-]{32}$/.test(LOGIN_PASSWORD)) throw new Error("Invalid local credentials");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid local port");
  const origin = "http://127.0.0.1:" + port;
  const publicOrigin = process.env.OTTO_LOCAL_ORIGIN || origin;
  const child = fork(script, [], { env: { ...env, PORT: String(port), OTTO_PUBLIC_ORIGIN: publicOrigin, SERVER_KEY, LOGIN_PASSWORD }, execArgv: [], cwd: paths.root });
  // Never send the deployment key to an unrelated process occupying our port.
  const exited = once(child, "exit").then(() => { throw new Error("Local Steward stopped"); });
  try {
    const [ready] = await Promise.race([once(child, "message", { signal: AbortSignal.timeout(30000) }), exited]);
    if (ready?.type !== "listening") throw new Error("Local host not ready");
    mkdirSync(paths.connector, { recursive: true, mode: 0o700 });
    const store = new LocalStore(join(paths.connector, "connector.sqlite"));
    const name = "Otto Local";
    try {
      store.setAutoUpgradeMode("off");
      const paired = store.getCredentials();
      if (paired && paired.serverUrl !== origin) throw new Error("Unexpected local pairing");
      if (!paired) {
        const res = await fetch(origin + "/api/pairing", { method: "POST", redirect: "error", headers: { authorization: "Bearer " + SERVER_KEY } });
        if (!res.ok) throw new Error("Local pairing unavailable");
        const { code } = await res.json() as { code: string };
        await connect(origin, code, name, { store });
      }
    } finally { store.close(); }
    console.log("Loopback " + origin + " · Open " + publicOrigin + " · LOGIN_PASSWORD in " + login + " · Ctrl+C to stop");
    process.env.OTTO_HOME = paths.connector;
    await Promise.race([daemon(paths.connector, name), exited]);
  } finally { if (child.connected) child.disconnect(); }
}
