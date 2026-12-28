import { runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { TakeoverRequest } from "@isaac2ingrid/protocol";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { renderOwnerBrief } from "../src/handoff.ts";
import { configureAndBind, connectAndHello, FULL_AGENT_CAPS, openBrowserSession, ownerStub, pairDevice,
  resetLedgerState, sendWorkerEvents, waitForCondition } from "./helpers.ts";

const path = "/app/api/threads/t_claim/takeover";
const prepare = {id:"prepare_1",workerId:"w_source",action:"prepare"};
const initialHead = "a".repeat(40), returnHead = "b".repeat(40);
function read<T>(fn:(ledger:Ledger)=>T) {
  return runInDurableObject(ownerStub(),(s:Steward)=>fn((s as unknown as {ledger:Ledger}).ledger));
}
beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});
async function fixture(capable=true) {
  const {deviceId,token} = await pairDevice("fixture");
  const hello = {
    agents:["pi","codex","claude-code"].map(kind=>({kind,version:"1",capabilities:FULL_AGENT_CAPS,authStatus:"ready"})),
    repos:[{repoId:"/local/repo",name:"repo",path:"/local/repo",defaultBranch:"main",remote:"https://github.com/test/repo.git"}],
    capabilities:capable ? {ownerTakeover:true} : {},
  };
  const {ws,reader} = await connectAndHello(deviceId,token,1,hello);
  await read(l=>{
    l.threads.create({threadId:"t_claim",title:"Test takeover",goal:"Check the branch"});
    l.workers.register({workerId:"w_source",threadId:"t_claim",deviceId,repoId:"/local/repo",agent:"pi",mode:"write",
      branch:"otto/foo",lineageEngines:["codex"]});
    l.takeovers.sql`UPDATE sh_worker SET state='idle',lastOutcome='reported:done' WHERE workerId='w_source'`;
    l.recomputeThreadState("t_claim");
  });
  return {ws,reader,deviceId,token,hello,...await openBrowserSession()};
}
type Frame = Record<string,unknown>;
function receipt(cmd:Frame,status:string,more:Frame={}) {
  return {cmdId:cmd.id,payloadDigest:createHash("sha256").update(JSON.stringify(TakeoverRequest.parse(cmd.args))).digest("hex"),
    status,stopped:true,initialHead,...more};
}
function reply(ws:WebSocket,cmd:Frame,data:Frame) {
  ws.send(JSON.stringify({t:"cmd_result",re:cmd.id,ok:true,data}));
}
const status = () => read(l=>l.takeovers.summary("t_claim"));
const wait = (value:string) => waitForCondition(status,row=>row?.status===value,value);
it("guards auth, Origin, CSRF and old connectors",async () => {
  const {ws,postJson} = await fixture(false);
  expect((await SELF.fetch("https://example.com"+path,{method:"POST"})).status).toBe(401);
  expect((await postJson(path,prepare,{csrf:"wrong"})).status).toBe(403);
  expect((await postJson(path,prepare,{origin:null})).status).toBe(403);
  expect((await postJson(path,prepare)).status).toBe(409);
  expect(await status()).toBeNull();
  ws.close();
});
it("refuses unsettled, cleaning, grouped, gated and ambiguous work, cancels only undelivered instructions",async () => {
  const {ws,deviceId,postJson} = await fixture();
  for (const [state,outcome,gate,group,wt] of [
    ["running","","none","","active"],["idle","error:unknown","none","","active"],["idle","","repairing","","active"],
    ["idle","","none","g","active"],["idle","","none","","cleaning"],["idle","superseded:engine_handoff","none","","active"],
  ] as const) {
    await read(l=>l.takeovers.sql`UPDATE sh_worker SET state=${state},lastOutcome=${outcome || null},
      gateStatus=${gate},groupId=${group || null},worktreeStatus=${wt} WHERE workerId='w_source'`);
    expect((await postJson(path,prepare)).status).toBe(409);
  }
  await read(l=>{
    const sql = l.takeovers.sql;
    sql`UPDATE sh_worker SET lastOutcome='error:stall',state='broken' WHERE workerId='w_source'`;
    l.takeovers.queue(deviceId,"w_source","uncertain","send","{}");
    sql`UPDATE outbox SET state='ambiguous' WHERE cmdId='uncertain'`;
  });
  expect((await postJson(path,prepare)).status).toBe(409);
  await read(l=>l.takeovers.sql`UPDATE outbox SET state='queued' WHERE cmdId='uncertain'`);
  expect((await postJson(path,prepare)).status).toBe(202);
  expect((await ownerStub().outboxRow("uncertain"))?.state).toBe("expired");
  ws.close();
});
it("freezes, fences late events and starts exactly one non-writer at the returned SHA after a lost release acknowledgement",async () => {
  const {ws,reader,postJson,deviceId,token,hello} = await fixture();
  const first = await postJson(path,prepare);
  expect(first.status,JSON.stringify(first)).toBe(202);
  expect(await postJson(path,prepare)).toEqual(first);
  expect((await postJson(path,{...prepare,workerId:"other"})).status).toBe(409);
  const cmd = await reader.nextWhere(m=>m.kind==="prepare_takeover");
  const {takeoverId} = TakeoverRequest.parse(cmd.args);
  expect((await postJson("/app/api/threads/t_claim/archive",{id:"archive_1",archived:true})).status).toBe(409);
  expect((await ownerStub().dispatchForTest({threadId:"t_claim",prompt:"conflict",repoRef:"repo"})).kind).toBe("refused");
  reply(ws,cmd,receipt(cmd,"ACTIVE",{payloadDigest:"0".repeat(64)}));
  expect((await status())?.status).toBe("PREPARING");
  reply(ws,cmd,receipt(cmd,"ACTIVE"));
  await wait("ACTIVE");
  sendWorkerEvents(ws,[{workerId:"w_source",seq:1,type:"started",ts:Date.now(),sessionId:"late"}]);
  await reader.nextWhere(m=>m.t==="events_ack");
  const w = await read(l=>l.workers.get("w_source"));
  expect(w?.lastOutcome).toBe("superseded:attended_handoff");
  expect(w?.lineageEngines).toEqual(["codex","pi","human"]);
  const back = {id:"return_1",action:"return",takeoverId,confirmed:true};
  expect((await postJson(path,{...back,confirmed:false})).status).toBe(409);
  expect((await postJson(path,back)).status).toBe(202);
  const verify = await reader.nextWhere(m=>m.kind==="release_takeover");
  reply(ws,verify,receipt(verify,"RETURNING",{returnHead}));
  const confirm = await reader.nextWhere(m=>m.kind==="release_takeover");
  expect(confirm.args).toMatchObject({expectedHead:returnHead});
  expect((await status())?.reviewPending).toBe(true);
  expect(reader.has(m=>m.kind==="start_worker")).toBe(false);
  ws.send(JSON.stringify({t:"cmd_ack",re:confirm.id,status:"accepted"}));
  ws.close();
  const next = await connectAndHello(deviceId,token,2,hello);
  const query = await next.reader.nextWhere(m=>m.kind==="takeover_status");
  const saved = receipt(confirm,"RELEASED",{returnHead});
  reply(next.ws,query,{...query.args as Frame,seq:3,pending:false,status:"RELEASED",initialHead,returnHead,receipt:saved});
  const review = await next.reader.nextWhere(m=>m.kind==="start_worker");
  expect(review.args).toMatchObject({agent:"claude-code",mode:"readonly",base:returnHead,reviewHead:returnHead});
  reply(next.ws,confirm,saved);
  await wait("RELEASED");
  expect(await read(l=>l.workers.listByThread("t_claim").length)).toBe(2);
  next.ws.close();
});
it("on definite failure returns to ACTIVE, then abandons without review or cleanup",async () => {
  const {ws,reader,postJson} = await fixture();
  await postJson(path,prepare);
  const cmd = await reader.nextWhere(m=>m.kind==="prepare_takeover");
  const {takeoverId} = TakeoverRequest.parse(cmd.args);
  reply(ws,cmd,receipt(cmd,"ACTIVE"));
  await wait("ACTIVE");
  ws.send(JSON.stringify({t:"ping",id:"quiet",takeovers:[{takeoverId,head:returnHead}]}));
  await reader.nextWhere(m=>m.t==="pong");
  expect((await status())?.reminder).toBe(returnHead);
  const choice = {takeoverId,head:returnHead};
  for (const action of ["disable","enable","later"]) {
    expect((await postJson(path,{...choice,id:"choice_"+action,action})).status).toBe(202);
    expect((await status())?.reminder).toBe(action === "enable" ? returnHead : null);
  }
  await read(l=>l.takeovers.sql`UPDATE sh_takeover_reminder SET remindAt=1 WHERE takeoverId=${takeoverId}`);
  ws.send(JSON.stringify({t:"ping",id:"later",takeovers:[choice]}));
  await reader.nextWhere(m=>m.t==="pong");
  expect((await status())?.reminder).toBe(returnHead);
  await postJson(path,{...choice,id:"dismiss_it",action:"continue"});
  ws.send(JSON.stringify({t:"ping",id:"dup",takeovers:[choice]}));
  await reader.nextWhere(m=>m.t==="pong");
  expect((await status())?.reminder).toBeNull();
  await postJson(path,{id:"return_2",action:"return",takeoverId,confirmed:true});
  const verify = await reader.nextWhere(m=>m.kind==="release_takeover");
  reply(ws,verify,receipt(verify,"ACTIVE",{error:"not_pushed"}));
  await wait("ACTIVE");
  await postJson(path,{id:"abandon_1",action:"abandon",takeoverId,confirmed:true});
  const abandon = await reader.nextWhere(m=>m.kind==="release_takeover");
  reply(ws,abandon,receipt(abandon,"ABANDONED"));
  await wait("ABANDONED");
  expect(reader.has(m=>m.t==="cmd")).toBe(false);
  ws.close();
});
it("keeps local paths and original instructions out of persisted handoff data and copied summaries",async()=>{
  const {ws,reader,postJson} = await fixture();
  await read(l=>l.timeline.add("t_claim","user_instruction","Check the branch",{}));
  await postJson(path,prepare);
  const cmd = await reader.nextWhere(m=>m.kind==="prepare_takeover");
  const {takeoverId,repoId} = TakeoverRequest.parse(cmd.args);
  expect(repoId).toBe("/local/repo");
  const saved = receipt(cmd,"ACTIVE",{files:["src/index.ts"]});
  reply(ws,cmd,saved);
  await wait("ACTIVE");
  const request = postJson(path,{id:"copy_detail",action:"detail",takeoverId});
  const query = await reader.nextWhere(m=>m.kind==="takeover_status");
  reply(ws,query,{...query.args as Frame,seq:1,pending:false,status:"ACTIVE",initialHead,receipt:saved,path:"/local/site"});
  const result = await request;
  expect(result.status).toBe(200);
  expect(JSON.stringify(result)).toContain("src/index.ts");
  expect(JSON.stringify(result)).toContain("/local/site");
  expect(JSON.stringify(result)).not.toContain("Check the branch");
  expect(await read(l=>JSON.stringify([l.takeovers.current("t_claim"),l.takeovers.phase(takeoverId)]))).not.toContain("/local/");
  ws.close();
});
it("skips a bound cron and probe, preserves one-shot followups and leaves unrelated threads free", async () => {
  const {ws,postJson} = await fixture();
  const threadId = "t_claim", dueAt = Date.now();
  await read(l => {
    l.threads.create({threadId:"t_other",title:"other",goal:"other"});
    const routine = {threadId,createdFromMsg:"message",instruction:"read status"};
    l.routines.create({...routine,routineId:"cron",kind:"instruction",scheduleKind:"cron",cron:"0 9 * * *"});
    l.routines.create({...routine,routineId:"once",kind:"probe",scheduleKind:"once",onceAt:dueAt});
    l.followups.create({threadId,followupId:"follow",dueAt,reason:"check",createdBy:"user",sourceRef:"user:message"});
  });
  expect((await postJson(path,prepare)).status).toBe(202);
  for (const routineId of ["cron","once"])
    await ownerStub().fireRoutine({routineId},{id:routineId,time:Math.floor(dueAt/1000)});
  await ownerStub().fireFollowup({followupId:"follow"});
  await read(l => {
    expect(l.routines.get("cron")).toMatchObject({status:"active",lastResult:"skipped:owner_takeover"});
    expect(l.routines.get("once")).toMatchObject({status:"active",lastResult:"deferred:owner_takeover"});
    expect(l.routines.get("once")?.onceAt).toBeGreaterThan(dueAt);
    expect(l.followups.get("follow")?.status).toBe("open");
    expect(l.takeovers.blocked("start_worker",null,{threadId},"device")).toBe(true);
    expect(l.takeovers.blocked("start_worker",null,{threadId:"t_other"},"device")).toBe(false);
    expect(l.takeovers.sql`SELECT 1 FROM sh_wake WHERE threadId=${threadId} AND status='pending'`).toHaveLength(0);
  });
  ws.close();
});
it("records a preflight refusal without abandoning or superseding the source",async()=>{
  const {ws,reader,postJson} = await fixture();
  await postJson(path,prepare);
  const cmd = await reader.nextWhere(m=>m.kind==="prepare_takeover");
  reply(ws,cmd,receipt(cmd,"REFUSED",{error:"no_remote",stopped:false,initialHead:undefined}));
  await wait("REFUSED");
  await read(l=>{
    expect(l.isThreadTakenOver("t_claim")).toBe(false);
    expect(l.workers.get("w_source")?.lastOutcome).toBe("reported:done");
    expect(l.takeovers.sql`SELECT status FROM sh_owner_takeover`).toHaveLength(0);
  });
  expect((await postJson(path,{...prepare,id:"retry_prepare"})).status).toBe(202);
  expect((await status())?.status).toBe("PREPARING");
  ws.close();
});
it("copies only whitelisted fields from the original source",()=>{
  const brief = renderOwnerBrief({threadId:"t",fromWorkerId:"w",fromAgent:"pi",goal:"fix token=private",
    state:"/Users/private/secret",decisions:[],leftovers:[],dropped:{decisions:0,leftovers:0},pointers:null,
    unreportedStop:{outcome:"reported",lastStep:"raw prompt"}},"repo","otto/test",initialHead,["src/test.ts"]);
  expect(brief).not.toMatch(/private|raw prompt/);
  expect(brief).toContain(initialHead);
});
