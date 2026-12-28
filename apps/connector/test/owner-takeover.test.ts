import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { takeoverCommandId, takeoverKind, type TakeoverRequest, type TakeoverReceipt } from "@isaac2ingrid/protocol";
import { WorkerManager } from "../src/worker-manager.ts";
import { LocalStore } from "../src/store.ts";
import { WorktreeManager } from "../src/worktree.ts";
import { HALF_HOUR, observeTakeovers, resetObservations, assertReviewHead } from "../src/owner-takeover.ts";

let root:string,repo:string,bare:string,dir:string,initial:string,store:LocalStore,manager:WorkerManager;
const base = { takeoverId:"claim",workerId:"w_source",threadId:"t",deviceId:"dev",repoId:"repo",branch:"otto/t-1" };
const prep:TakeoverRequest = {...base,phase:"prepare",seq:1};
const run = (r:TakeoverRequest) => manager.handleCommand(takeoverCommandId(r),takeoverKind(r),r) as Promise<TakeoverReceipt>;
function git(cwd:string,args:string[],input="") {
  return execFileSync("git",args,{cwd,input,encoding:"utf8",windowsHide:true}).trim();
}
// Write fixture objects directly. Only the bare fixture reads the branch from its local peer.
function revision(cwd:string,parent?:string) {
  const tree = git(cwd,["hash-object","-w","-t","tree","--stdin"]);
  const who = "Fixture <test@example.invalid> 1700000000 +0000";
  const data = "tree "+tree+"\n"+(parent ? "parent "+parent+"\n" : "")+"author "+who+"\ncommitter "+who+"\n\nfixture\n";
  const head = git(cwd,["hash-object","-w","-t","commit","--stdin"],data);
  git(cwd,["update-ref","HEAD",head]);
  return head;
}
function publishFixture() {
  const ref = "refs/heads/"+base.branch;
  git(bare,["fetch","--quiet",repo,ref+":"+ref]);
}
function boot() {
  store = new LocalStore(join(root,"local.db"));
  manager = new WorkerManager({store,stateDir:root,emit:()=>{}});
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(),"otto-claim-"));
  repo = join(root,"repo");
  bare = join(root,"bare.git");
  git(root,["init","-q","-b","main",repo]);
  git(root,["init","-q","--bare",bare]);
  initial = revision(repo);
  git(repo,["remote","add","upstream",bare]);
  const wt = await new WorktreeManager({worktreesRoot:join(root,"worktrees")}).create({repoPath:repo,threadId:"t",base:initial});
  expect(wt.branch).toBe(base.branch);
  dir = wt.path;
  boot();
  store.saveCredentials({deviceId:"dev",token:"fake",serverUrl:"http://localhost"});
  store.addRepo({repoId:"repo",name:"fixture",path:repo,capability:{kind:"git",gitRoot:repo,remote:bare,defaultBranch:"main"}});
  store.upsertWorker({...base,mode:"write",state:"idle",agent:"pi",worktree:dir,base:initial});
});
afterEach(() => {
  manager.stop();
  store.close();
  rmSync(root,{recursive:true,force:true,maxRetries:5});
});

it("persists protection before stopping, retains dirty work and blocks forced cleanup, orphan and direct commands after restart",async () => {
  const file = join(dir,"dirty");
  writeFileSync(file,"local");
  const first = await run(prep);
  expect(first).toMatchObject({initialHead:initial,status:"ACTIVE",stopped:true});
  manager.stop(); store.close(); boot();
  expect(await run(prep)).toEqual(first);
  expect(store.getWorker(base.workerId)?.lastOutcome).toBe("superseded:attended_handoff");
  await expect(manager.cleanupWorktree(base.workerId,true)).rejects.toThrow("owner_takeover");
  await expect(manager.handleCommand("direct","send",{workerId:base.workerId,text:"write"})).rejects.toThrow("owner_takeover");
  await expect(manager.startWorker("new",{...base,workerId:"w_new",mode:"write",prompt:"write"})).rejects.toThrow("owner_takeover");
  const audit = await manager.cleanupWorktrees({confirmedRisks:true,targets:[
    {kind:"orphan_dir",repoId:"repo",force:true,worktreeKey:relative(join(root,"worktrees"),dir).split(sep).join("/")},
    {kind:"worker",repoId:"repo",workerId:base.workerId,force:true}]});
  expect(audit.ok && audit.result.items.map(i=>i.status)).toEqual(["blocked_locked","blocked_locked"]);
  const abandon = {...base,phase:"abandon" as const,seq:2};
  expect((await run(abandon)).status).toBe("ABANDONED");
  expect(existsSync(file)).toBe(true);
  await expect(run(prep)).rejects.toThrow("stale_phase");
  await expect(manager.handleCommand("late","send",{workerId:base.workerId,text:"write"})).rejects.toThrow();
},20000);

it("rejects pure local repositories before stopping",async () => {
  git(repo,["remote","remove","upstream"]);
  expect(await run(prep)).toMatchObject({status:"REFUSED",error:"no_remote"});
  expect(store.getWorker(base.workerId)?.lastOutcome).toBeNull();
  expect(store.database.prepare("SELECT * FROM owner_takeover").all()).toHaveLength(0);
},20000);

it("an uncertain stop cannot activate and a retry uses the same reservation",async () => {
  const stop = vi.spyOn(manager as unknown as {stopProcessEverywhere(id:string):Promise<void>},"stopProcessEverywhere");
  stop.mockRejectedValueOnce(new Error("uncertain"));
  await expect(run(prep)).rejects.toThrow("uncertain");
  expect(store.database.prepare("SELECT status FROM owner_takeover").get()?.status).toBe("PREPARING");
  await expect(manager.cleanupWorktree(base.workerId,true)).rejects.toThrow();
  manager.stop(); store.close(); boot();
  await manager.reconcileStartup();
  expect((await run(prep)).status).toBe("ACTIVE");
},20000);

it("rejects stale tracking refs, PR mismatch, dirt and HEAD drift; releases only the twice-verified SHA",async () => {
  await run(prep);
  const verify = (seq:number):TakeoverRequest => ({...base,phase:"verify",seq});
  const head = revision(dir,initial);
  git(repo,["update-ref","refs/remotes/upstream/"+base.branch,head]);
  expect((await run(verify(2))).error).toBe("not_pushed");
  await expect(run({...verify(2),pr:"https://github.com/a/b/pull/1"})).rejects.toThrow("payload_conflict");
  await expect(run(verify(4))).rejects.toThrow("stale_phase");
  publishFixture();
  expect((await run({...verify(3),pr:"https://github.com/a/b/pull/1"})).error).toBe("pr_mismatch");
  writeFileSync(join(dir,"untracked"),"x");
  expect((await run(verify(4))).error).toBe("dirty_worktree");
  unlinkSync(join(dir,"untracked"));
  const merge = join(git(dir,["rev-parse","--absolute-git-dir"]),"MERGE_HEAD");
  writeFileSync(merge,head);
  expect((await run(verify(5))).error).toBe("dirty_worktree");
  unlinkSync(merge);
  expect((await run(verify(6))).returnHead).toBe(head);
  const newer = revision(dir,head);
  publishFixture();
  expect(await run({...base,phase:"confirm",seq:7,expectedHead:head})).toMatchObject({error:"head_changed",status:"ACTIVE"});
  expect((await run(verify(8))).returnHead).toBe(newer);
  const release = {...base,phase:"confirm" as const,seq:9,expectedHead:newer};
  const receipt = await run(release);
  expect(receipt.status).toBe("RELEASED");
  manager.stop(); store.close(); boot();
  expect(await run(release)).toEqual(receipt);
  await expect(assertReviewHead(dir,head)).rejects.toThrow("head_changed");
  await expect(assertReviewHead(dir,newer)).resolves.toBeUndefined();
},60000);

it("requires two uninterrupted hours of remote equality and deduplicates by takeover and HEAD",async () => {
  await run(prep);
  const tick = (n:number) => observeTakeovers(store,root,new Set(["claim"]),n*HALF_HOUR);
  const head = revision(dir,initial);
  publishFixture();
  for (const n of [0,1,2]) expect(await tick(n)).toEqual([]);
  resetObservations(store);
  for (const n of [3,4,6,7,8,9]) expect(await tick(n)).toEqual([]);
  expect(await tick(10)).toEqual([{takeoverId:"claim",head}]);
  expect(await tick(11)).toEqual([]);
  expect(store.database.prepare("SELECT status FROM owner_takeover").get()?.status).toBe("ACTIVE");
},60000);
