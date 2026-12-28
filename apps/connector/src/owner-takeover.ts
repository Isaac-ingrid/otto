// ADR-0022. The phase journal is the command log for these operations. In particular
// a generic "accepted" ack is never evidence that a process stopped or a lock was released.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { promisify } from "node:util";
import {
  TakeoverHead, TakeoverRequest, TakeoverStatusQuery, settledWriter, takeoverCommandId,
  takeoverKind, type TakeoverIdentity, type TakeoverReceipt,
} from "@isaac2ingrid/protocol";
import type { LocalStore, WorkerRow } from "./store.ts";
import { WorktreeManager } from "./worktree.ts";
import { findLiveWorktreeOwner } from "./in-place-handoff.ts";
import { comparableProcessStartTime, pidAlive, processStartTime } from "./locks.ts";
import type { ProcRef } from "./descendants.ts";

type Claim = TakeoverIdentity & {
  updatedAt: number;
  worktreeKey: string; remoteName: string; remoteDigest: string; status: TakeoverReceipt["status"];
  initialHead: string | null; returnHead: string | null; releasedAt: number | null;
  observedHead: string | null; cleanSince: number | null; checkedAt: number | null;
};
type Phase = { cmdId: string; seq: number; payloadDigest: string; receipt: string | null; payload: string };
type Hooks = {
  store: LocalStore; stateDir: string; stop: (w: WorkerRow) => Promise<void>;
  busy: (w: WorkerRow) => boolean; running: (w: WorkerRow) => boolean;
  pids: (id: string) => number[];
  files: (workerId: string) => Promise<string[]>;
};
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
function fail(code: string): never { throw Object.assign(new Error(code), { code }); }
const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  const result = await exec("git", ["--no-optional-locks", ...args], {
    cwd, windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  });
  return result.stdout.trimEnd();
}

export function worktreeKey(path: string) {
  let key = resolve(path);
  try {
    key = realpathSync.native(key);
    // Also handle case-insensitive volumes on macOS, and case-sensitive Windows directories.
    const alternate = key.replace(/([a-zA-Z])([^a-zA-Z]*)$/, (_, c: string, tail: string) =>
      (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()) + tail);
    if (alternate !== key && existsSync(alternate)) {
      const a = statSync(key), b = statSync(alternate);
      if (a.dev === b.dev && a.ino === b.ino) return key.toLowerCase();
    }
    return key;
  } catch { return process.platform === "win32" ? key.toLowerCase() : key; }
}

function claims(store: LocalStore) {
  return store.database.prepare("SELECT * FROM owner_takeover WHERE releasedAt IS NULL").all() as unknown as Claim[];
}
type Target = { threadId?: string; workerId?: string; repoId?: string; branch?: string | null; worktree?: string | null };
export function protectedTarget(store: LocalStore, target: Target) {
  return claims(store).some(c => c.threadId === target.threadId || c.workerId === target.workerId ||
    (target.worktree && worktreeKey(target.worktree) === c.worktreeKey) ||
    (target.repoId === c.repoId && c.branch === target.branch));
}

// Single daemon. Reservations span async validation, hooks, queue launches and deletion.
// A competing preparation fails before stopping anything. Unrelated work can run concurrently.
const writers = new WeakMap<LocalStore, Set<Target>>();
export async function withWorkspaceMutation<T>(store: LocalStore, target: Target, fn: () => Promise<T>) {
  if (protectedTarget(store, target)) fail("owner_takeover");
  const active = writers.get(store) ?? new Set<Target>();
  writers.set(store, active);
  const token = { ...target };
  active.add(token);
  try { return await fn(); } finally { active.delete(token); }
}
function transaction<T>(store: LocalStore, fn: () => T) {
  store.database.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    store.database.exec("COMMIT");
    return result;
  } catch (e) { store.database.exec("ROLLBACK"); throw e; }
}
const same = (a: TakeoverIdentity, b: TakeoverIdentity) =>
  a.takeoverId === b.takeoverId && a.threadId === b.threadId && a.repoId === b.repoId &&
  a.deviceId === b.deviceId && a.workerId === b.workerId && a.branch === b.branch;

async function inspect(store: LocalStore, stateDir: string, r: TakeoverIdentity, claim?: Claim) {
  const w = store.getWorker(r.workerId), repo = store.getRepo(r.repoId);
  if (!w?.worktree || w.worktreeCleanedAt || w.branch !== r.branch || w.threadId !== r.threadId ||
      w.repoId !== r.repoId || !repo || repo.capability.kind !== "git" || repo.writePolicy.isolation !== "worktree")
    fail("invalid_worktree");
  const cwd = w.worktree, key = worktreeKey(cwd);
  const managed = await new WorktreeManager({ worktreesRoot: join(stateDir, "worktrees") })
    .findWorktreeByBranch(repo.path, r.branch);
  if (!managed || worktreeKey(managed) !== key || (claim && key !== claim.worktreeKey) ||
      worktreeKey(repo.path) === key || worktreeKey(await git(cwd, "rev-parse", "--show-toplevel")) !== key ||
      await git(cwd, "symbolic-ref", "HEAD") !== "refs/heads/" + r.branch) fail("wrong_branch");
  const head = TakeoverHead.parse(await git(cwd, "rev-parse", "--verify", "HEAD^{commit}"));
  return { w, cwd, key, repo: repo.path, head };
}

async function remoteUrl(repo: string, remote: string) {
  if (!/^[\w][\w.-]*$/.test(remote)) fail("no_remote");
  return git(repo, "remote", "get-url", remote);
}

async function verified(store: LocalStore, stateDir: string, c: Claim, pr?: string) {
  const { head, cwd, repo } = await inspect(store, stateDir, c, c);
  const url = await remoteUrl(repo, c.remoteName);
  if (hash(url) !== c.remoteDigest) fail("remote_changed");
  const ref = "refs/heads/" + c.branch;
  if (pr) {
    const slug = url.match(/^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/i)?.[1];
    if (!slug || !pr.toLowerCase().startsWith("https://github.com/" + slug.toLowerCase() + "/pull/"))
      fail("pr_mismatch");
    const prRef = "refs/pull/" + pr.split("/").at(-1) + "/head";
    if (await git(repo, "ls-remote", "--refs", c.remoteName, prRef) !== head + "\t" + prRef) fail("pr_mismatch");
  }
  if (await git(repo, "ls-remote", "--refs", c.remoteName, ref) !== head + "\t" + ref) fail("not_pushed");
  const dir = await git(cwd, "rev-parse", "--absolute-git-dir");
  if (["MERGE_HEAD", "rebase-apply", "rebase-merge", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"]
      .some(f => existsSync(join(dir, f))) ||
      await git(cwd, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"))
    fail("dirty_worktree");
  if ((await inspect(store, stateDir, c, c)).head !== head) fail("head_changed");
  return head;
}

const executing = new WeakMap<LocalStore, Set<string>>();
export async function handleTakeover(h: Hooks, cmdId: string, kind: string, args: unknown) {
  const { store } = h, db = store.database;
  const query = kind === "takeover_status" ? TakeoverStatusQuery.parse(args) : null;
  const r = query ?? TakeoverRequest.parse(args);
  if (store.getCredentials()?.deviceId !== r.deviceId) fail("wrong_device");
  const c = db.prepare("SELECT * FROM owner_takeover WHERE takeoverId=?").get(r.takeoverId) as Claim | undefined;
  if (c && !same(c,r)) fail("identity_conflict");
  const prior = db.prepare("SELECT * FROM takeover_phase WHERE takeoverId=? ORDER BY seq DESC LIMIT 1")
    .get(r.takeoverId) as Phase | undefined;
  const active = executing.get(store) ?? new Set<string>();
  if (query) {
    const exact = prior?.cmdId === query.cmdId && prior.payloadDigest === query.payloadDigest;
    if (prior && !same(TakeoverRequest.parse(JSON.parse(prior.payload)),query)) fail("identity_conflict");
    if (prior?.cmdId === query.cmdId && !exact) fail("payload_conflict");
    const valid = c && c.releasedAt === null && c.initialHead ? await inspect(store,h.stateDir,c,c) : null;
    if (c && (!prior || (c.status !== "PREPARING" && !c.initialHead && c.status !== "ABANDONED"))) fail("missing_phase");
    return {
      ...query, status: c?.status ?? null, initialHead: c?.initialHead, returnHead: c?.returnHead,
      seq: prior?.seq ?? 0, pending: active.has(r.takeoverId),
      receipt: exact && prior.receipt ? JSON.parse(prior.receipt) : null,
      ...(query.detail && valid && c?.status === "ACTIVE" ? { path: valid.cwd } : {}),
    };
  }
  const req = TakeoverRequest.parse(args);
  if (cmdId !== takeoverCommandId(req) || kind !== takeoverKind(req)) fail("invalid_phase");
  const payload = JSON.stringify(req), payloadDigest = hash(payload);
  const replay = prior?.cmdId === cmdId;
  if (replay && prior.payloadDigest !== payloadDigest) fail("payload_conflict");
  if (replay && prior.receipt) return savedReceipt(prior);
  if (active.has(r.takeoverId)) fail("phase_busy");
  if (!replay && ((prior?.seq ?? 0) + 1 !== req.seq || (prior && !prior.receipt))) fail("stale_phase");
  const cancelStopped = req.phase === "abandon" && c?.status === "PREPARING" && prior &&
    (replay || (prior.receipt && savedReceipt(prior).stopped));
  if (req.phase === "prepare" ? c && (!replay || c.status !== "PREPARING") :
      !c || c.releasedAt !== null || (req.phase === "confirm"
        ? c.status !== "RETURNING" || req.expectedHead !== c.returnHead || !prior ||
          (!replay && JSON.parse(prior.payload).pr !== req.pr)
        : c.status !== "ACTIVE" && !cancelStopped)) fail("stale_phase");
  active.add(r.takeoverId);
  executing.set(store, active);
  const log = () => db.prepare("INSERT INTO takeover_phase VALUES (?,?,?,?,?,NULL)")
    .run(cmdId,r.takeoverId,req.seq,payloadDigest,payload);
  const finish = (data: Omit<TakeoverReceipt,"cmdId"|"payloadDigest">) => {
    const receipt = { ...data,cmdId,payloadDigest };
    db.prepare("UPDATE takeover_phase SET receipt=? WHERE cmdId=?").run(JSON.stringify(receipt),cmdId);
    return receipt;
  };
  try {
    if (req.phase === "prepare") {
      if (!c) {
        try {
          const { w,repo,key } = await inspect(store,h.stateDir,r);
          const names = (await git(repo,"remote")).split("\n").filter(Boolean);
          const preferred = await git(repo,"config","--get","branch." + r.branch + ".remote").catch(() => "");
          const remote = preferred || (names.includes("origin") ? "origin" : names.length === 1 ? names[0]! : "");
          const url = await remoteUrl(repo,remote);
          await git(repo,"ls-remote",remote,"HEAD");
          const fresh = store.getWorker(w.workerId);
          if (!fresh || !settledWriter(fresh) || fresh.branch !== r.branch || fresh.worktree !== w.worktree ||
              fresh.threadId !== r.threadId || fresh.repoId !== r.repoId || !fresh.worktree ||
              worktreeKey(fresh.worktree) !== key || h.busy(fresh) || protectedTarget(store,fresh) ||
              [...(writers.get(store) ?? [])].some(t => t.repoId === r.repoId || t.threadId === r.threadId) ||
              store.listWorkers().some(x => x.threadId === r.threadId && x.workerId !== w.workerId &&
                !["idle","broken"].includes(x.state)) ||
              findLiveWorktreeOwner(store.listWorkers(),w.worktree!,new Set([w.workerId]),h.running)) fail("worker_busy");
          transaction(store, () => {
            log();
            db.prepare(`INSERT INTO owner_takeover(takeoverId,threadId,workerId,deviceId,repoId,branch,
              worktreeKey,remoteName,remoteDigest,status,createdAt,updatedAt)
              VALUES(?,?,?,?,?,?,?,?,?,'PREPARING',?,?)`)
              .run(r.takeoverId,r.threadId,r.workerId,r.deviceId,r.repoId,r.branch,key,remote,hash(url),Date.now(),Date.now());
            // Persist the parent identities in the same transaction as the fence.
            // After a crash, the new adapter no longer knows these processes.
            const refs = store.getOrphanSnapshot(w.workerId) ?? [];
            for (const pid of h.pids(w.workerId)) {
              const startTime = processStartTime(pid);
              if (pidAlive(pid) && !startTime) fail("process_unknown");
              if (startTime) refs.push({ pid, startTime });
            }
            store.setOrphanSnapshot(w.workerId, refs);
            store.setWorkerState(w.workerId,"idle","superseded:attended_handoff");
          });
        } catch (err) {
          // No reservation and no stop occurred. Persist a negative receipt (including for missing remotes).
          return transaction(store, () => { log(); return finish({status:"REFUSED",stopped:false,error:reason(err)}); });
        }
      }
      const claim = db.prepare("SELECT * FROM owner_takeover WHERE takeoverId=?").get(r.takeoverId) as Claim;
      const source = store.getWorker(r.workerId);
      if (!source || source.lastOutcome !== "superseded:attended_handoff") fail("source_unknown");
      await h.stop(source); // uncertain exit leaves the durable PREPARING fence in place
      if (h.running(source)) fail("stop_unknown");
      const files = await Promise.race([
        h.files(r.workerId).catch(() => []),
        new Promise<string[]>(resolve => setTimeout(() => resolve([]),3000).unref()),
      ]);
      let head:string;
      try { head = (await inspect(store,h.stateDir,r,claim)).head; }
      catch (err) {
        // Stop is proven but the directory drifted. Only explicit cancellation is safe.
        return finish({status:"PREPARING",stopped:true,error:reason(err)});
      }
      return transaction(store, () => {
        db.prepare("UPDATE owner_takeover SET status='ACTIVE',initialHead=?,updatedAt=? WHERE takeoverId=?")
          .run(head,Date.now(),r.takeoverId);
        return finish({ status:"ACTIVE",stopped:true,initialHead:head,files });
      });
    }
    if (!c || (!c.initialHead && !cancelStopped)) fail("missing_claim");
    if (!replay) log();
    let head: string | null = null;
    let error: string | undefined;
    if (req.phase !== "abandon") {
      try {
        head = await verified(store,h.stateDir,c,req.pr);
        if (req.expectedHead && req.expectedHead !== head) fail("head_changed");
      } catch (err) { error = reason(err); head = null; }
    }
    const status = error ? "ACTIVE" : req.phase === "verify" ? "RETURNING" :
      req.phase === "confirm" ? "RELEASED" : "ABANDONED";
    return transaction(store, () => {
      const now = Date.now();
      db.prepare(`UPDATE owner_takeover SET status=?,updatedAt=?,releasedAt=?,returnHead=?,
        cleanSince=NULL, observedHead=NULL WHERE takeoverId=?`)
        .run(status,now,["RELEASED","ABANDONED"].includes(status) ? now : null,head,r.takeoverId);
      return finish({status,stopped:true,...(c.initialHead ? {initialHead:c.initialHead} : {}),
        ...(head ? {returnHead:head} : {}),...(error ? {error} : {})});
    });
  } finally { active.delete(r.takeoverId); }
}

function savedReceipt(row: Phase): TakeoverReceipt { return JSON.parse(row.receipt!); }
function reason(err: unknown) {
  const code = (err as {code?: unknown})?.code;
  return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : "git_unavailable";
}

export async function stopTakeoverWriter(
  store: LocalStore, workerId: string, pids: number[],
  descendants: (pid: number) => Promise<ProcRef[]>,
  stop: () => Promise<void>, kill: (refs: ProcRef[]) => Promise<unknown>,
) {
  const refs = store.getOrphanSnapshot(workerId) ?? [];
  for (const pid of pids) refs.push(...await descendants(pid));
  store.setOrphanSnapshot(workerId, refs);
  await stop();
  // Never signal an unidentifiable process. A reused PID is not our writer.
  await kill(refs.filter(ref => !!ref.startTime));
  for (const ref of refs) {
    if (!pidAlive(ref.pid)) continue;
    const actual = comparableProcessStartTime(ref.pid, ref.startTime);
    if (!actual || !ref.startTime || actual === ref.startTime) fail("stop_unknown");
  }
  if (pids.some(pidAlive)) fail("stop_unknown");
  store.deleteOrphanSnapshot(workerId);
}

export async function assertReviewHead(cwd: string, expected: string) {
  if (!TakeoverHead.safeParse(expected).success || await git(cwd,"rev-parse","HEAD") !== expected)
    fail("head_changed");
}

export const HALF_HOUR = 30 * 60_000;
export function resetObservations(store: LocalStore) {
  if (store.isOpen) store.database.exec("UPDATE owner_takeover SET observedHead=NULL,cleanSince=NULL,checkedAt=NULL WHERE status='ACTIVE'");
}
export async function observeTakeovers(store: LocalStore, stateDir: string, enabled: Set<string>, now = Date.now(),
  connected = () => true) {
  const ready: Array<{takeoverId:string; head:string}> = [];
  for (const c of claims(store)) {
    if (c.status !== "ACTIVE" || !enabled.has(c.takeoverId)) continue;
    let head: string | null = null;
    try {
      const tip = await verified(store,stateDir,c);
      if (tip !== c.initialHead && c.initialHead &&
          await git(c.worktreeKey,"rev-list","--max-count=1",tip,"^" + c.initialHead)) head = tip;
    } catch { /* A missed observation breaks the entire quiet interval. */ }
    if (!connected() || !store.isOpen) break;
    const since = !head ? null : head === c.observedHead && c.checkedAt !== null &&
      now >= c.checkedAt && now - c.checkedAt <= HALF_HOUR + 60_000 ? c.cleanSince ?? now : now;
    const db = store.database;
    const changed = db.prepare(`UPDATE owner_takeover SET observedHead=?,cleanSince=?,checkedAt=?
      WHERE takeoverId=? AND status='ACTIVE' AND updatedAt=?`).run(head,since,now,c.takeoverId,
        c.updatedAt);
    if (!changed.changes || !head || since === null || now - since < 4 * HALF_HOUR) continue;
    if (db.prepare("INSERT OR IGNORE INTO takeover_notified VALUES (?,?)").run(c.takeoverId,head).changes) {
      db.prepare("UPDATE owner_takeover SET notifiedHead=? WHERE takeoverId=?").run(head,c.takeoverId);
      ready.push({takeoverId:c.takeoverId,head});
    }
  }
  return ready;
}
