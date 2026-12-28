import { expect, it, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, copyFileSync } from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fork, spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { installLocal, localPaths } from "../src/local-runtime.ts";
import { VERSION } from "../src/version.ts";
import type { LocalStewardReleaseManifest } from "@isaac2ingrid/protocol";

const dirs: string[] = [];
function temp() {
  const path = mkdtempSync(join(tmpdir(), "otto-37-"));
  dirs.push(path);
  return path;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function release(text: string, version = VERSION) {
  const files = Object.fromEntries(["node/steward-node.mjs", "ui/workspace.html", "ui/workspace.js"]
    .map(key => [key, Buffer.from(text).toString("base64")]));
  const bytes = gzipSync(JSON.stringify({ version, files }));
  const pin: LocalStewardReleaseManifest = {
    version: VERSION, platform: process.platform as "linux", arch: process.arch as "x64", nodeRange: ">=24.0.0 <25.0.0",
    protocolCompatibility: "1", artifactUrl: "https://example.invalid/archive", byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  return { bytes, pin };
}

it.runIf(process.versions.node.startsWith("24."))("stages a verified version without modifying the paired connector, rejects broken upgrades and modified cache", async () => {
  const home = temp(), remote = join(home, ".otto");
  mkdirSync(remote);
  const auth = join(remote, "connector.sqlite");
  writeFileSync(auth, "remote secrets");
  const { root, db, connector } = localPaths(home, remote);
  expect(() => localPaths(home, connector)).toThrow();
  expect(() => localPaths(home, root)).toThrow();
  mkdirSync(root);
  writeFileSync(db, "ledger");
  const file = join(home, "mirror");
  const v1 = release("previous");
  writeFileSync(file, v1.bytes);
  const old = await installLocal(root, v1.pin, file);
  expect(await installLocal(root, v1.pin)).toBe(old);
  const active = join(root, "runtime/active.json");
  const before = readFileSync(active);
  const { pin, bytes } = release("new version");
  for (const invalid of [bytes.subarray(0, 10), Buffer.alloc(bytes.byteLength)]) {
    writeFileSync(file, invalid);
    await expect(installLocal(root, pin, file)).rejects.toThrow();
  }
  writeFileSync(file, bytes);
  for (const diff of [{ nodeRange: "*" }, { sha256: "0".repeat(64) }, { version: "0.0.1" }, { protocolCompatibility: "2" }]) {
    await expect(installLocal(root, { ...pin, ...diff }, file)).rejects.toThrow();
  }
  const wrong = release("new", "0.1.0");
  writeFileSync(file, wrong.bytes);
  await expect(installLocal(root, wrong.pin, file)).rejects.toThrow();
  expect(readFileSync(active)).toEqual(before);
  expect(readFileSync(old, "utf8")).toBe("previous");
  expect(readFileSync(auth, "utf8")).toBe("remote secrets");
  expect(readFileSync(db, "utf8")).toBe("ledger");
  writeFileSync(old, "tampered");
  await expect(installLocal(root, v1.pin)).rejects.toThrow();
});

it.runIf(process.versions.node.startsWith("24."))("runs the packaged offline migration CLI across process crashes and refuses a pre-freeze ledger restore", async () => {
  const home = temp();
  const { root, db: source } = localPaths(home);
  const control = join(home, ".otto-local-control", "authority.sqlite");
  const target = join(home, "target.sqlite");
  const host = resolve("../steward/dist/local/node/steward-node.mjs");
  const run = (path: string, args: string[], fail = false, boot = false) => {
    const result = spawnSync(process.execPath, [host, ...(boot ? [] : ["migrate"]), ...args], {
      env: { OTTO_LOCAL_CONTROL: path === source ? control : undefined, OTTO_DB_PATH: path, OTTO_CONFIG_DIR: home, LOGIN_PASSWORD: "fixture-only-password", HOST: "127.0.0.1", PORT: "0" },
      encoding: "utf8", timeout: 10000, cwd: home,
    });
    if (fail) {
      expect(result.status, result.stderr).toBe(1);
      if (boot) expect(result.stderr).toContain("Migration fence");
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  const dist = resolve("../steward/dist/local");
  const pin = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"))[0];
  const remote = join(home, ".otto");
  mkdirSync(remote);
  writeFileSync(join(remote, "connector.sqlite"), "private");
  const start = async () => {
    const child = fork(resolve("dist/cli.js"), ["local"], {
      cwd: home, silent: true, execArgv: [],
      env: { PATH: "", HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        SystemRoot: process.env.SystemRoot, OTTO_HOME: remote,
        OTTO_LOCAL_ARTIFACT: join(dist, pin.artifactUrl.split("/").pop()) },
    });
    let logs = "";
    child.stdout!.on("data", data => { logs += data; });
    child.stderr!.on("data", data => { logs += data; });
    const exit = once(child, "exit");
    try {
      await expect.poll(() => {
        if (child.exitCode !== null) return logs;
        if (!logs.includes("Ctrl+C")) return false;
        const check = new DatabaseSync(source, { readOnly: true });
        try { return check.prepare("SELECT deviceId FROM sh_machine WHERE online=1").get()?.deviceId ?? false; }
        finally { check.close(); }
      }, { timeout: 15000 }).toBeTruthy();
      expect(child.exitCode, logs).toBeNull();
      const check = new DatabaseSync(source, { readOnly: true });
      try { return check.prepare("SELECT deviceId FROM sh_machine").get()?.deviceId; }
      finally { check.close(); }
    } finally {
      if (child.connected) child.disconnect();
      await exit;
      await delay(300);
    }
  };
  const id1 = await start();
  expect(id1).toBeTruthy();
  const history = new DatabaseSync(source);
  history.exec("INSERT INTO sh_thread(threadId,title,lastActivityAt,createdAt) VALUES ('old','yesterday',1,1)");
  history.close();
  const login = readFileSync(join(root, "login.json"));
  expect(await start()).toBe(id1);
  expect(readFileSync(join(root, "login.json"))).toEqual(login);
  expect(readFileSync(join(remote, "connector.sqlite"), "utf8")).toBe("private");
  const db = new DatabaseSync(source);
  try {
    expect(db.prepare("SELECT title FROM sh_thread WHERE threadId='old'").get()?.title).toBe("yesterday");
    db.exec(`
      INSERT INTO sh_thread(threadId,title,lastActivityAt,createdAt) VALUES ('t1','survives',1,1);
      INSERT INTO outbox(cmdId,deviceId,cseq,kind,payload,createdAt,state) VALUES('old-write','dev',1,'start_worker','SECRET_COMMAND',1,'accepted');
      INSERT INTO sh_wake(operationId,kind,dedupeKey,text,dueAt,createdAt) VALUES ('old-wake','event','evt','SECRET_WAKE',1,1);
      INSERT INTO sh_routine(routineId,kind,createdFromMsg,scheduleKind,instruction,createdAt) VALUES('daily','digest','user','cron','inspect',1);
      INSERT OR REPLACE INTO sh_auth_deployment VALUES (0,'generated','SECRET_KEY');
    `);
  } finally { db.close(); }
  const backup = join(home, "old.sqlite");
  copyFileSync(source, backup);
  const id = run(target, ["init-target"]).identity;
  const src = run(source, ["prepare", id]).sourceInstanceId;
  run(source, ["freeze"]);
  const file = join(home, "snapshot");
  run(source, ["export", file]);
  const snapshot = readFileSync(file, "utf8");
  expect(snapshot).not.toContain("SECRET");
  expect(JSON.parse(snapshot).snapshot.fences).toMatchObject({
    commands: [{ cmdId: "old-write", disposition: "fenced" }], wakes: [{ operationId: "old-wake", disposition: "fenced" }],
  });
  run(target, ["import", src, file]);
  run(target, ["import", src, file], true);
  run(target, [], true, true);
  run(target, ["verify"]);
  const ready = join(home, "ready"), request = join(home, "activate"), receipt = join(home, "receipt");
  run(target, ["rebind", "--confirm-revocation", ready]);
  run(source, ["activating", ready, request]);
  run(target, ["activate", request, receipt]);
  run(source, ["rollback", "--confirm"], true);
  copyFileSync(backup, source);
  run(source, [], true, true);
  run(source, ["finish", receipt]);
  run(source, [], true, true);
  run(target, ["abort", join(home, "aborted")], true);
  const migrated = new DatabaseSync(target, { readOnly: true });
  try {
    expect(migrated.prepare("SELECT title FROM sh_thread WHERE threadId='t1'").get()?.title).toBe("survives");
    expect(migrated.prepare("SELECT status FROM sh_routine").get()?.status).toBe("paused");
    for (const table of ["outbox", "sh_wake", "sh_auth_deployment"]) {
      expect(migrated.prepare("SELECT * FROM " + table).all()).toHaveLength(0);
    }
  } finally { migrated.close(); }
}, 90000);
