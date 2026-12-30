import { SELF, runInDurableObject } from "cloudflare:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it } from "vitest";
import { UsageDoc, type ConversationId } from "@earendil-works/pi-durable";
import { ThreadDeletion } from "../src/thread-deletion.ts";
import { cleanupImpact } from "../src/thread-cleanup.ts";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  messageEvent,
  ownerStub,
  pairFakeConnector,
  postEvent,
  resetLedgerState,
  scriptModel,
  waitForCondition,
  waitForWorkerState,
  waitRunsSettled,
  webLogin,
} from "./helpers.ts";

const ORIGIN = "https://example.com";

async function openSession() {
  const cookie = await webLogin();
  const getWorkspace = async (includeArchived = false) => {
    const url = `${ORIGIN}/app/api/workspace${includeArchived ? "?includeArchived=1" : ""}`;
    const res = await SELF.fetch(url, { headers: { cookie } });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      csrf: string;
      archivedCount: number;
      archivedCountsByProject: Record<string, number>;
      threads: Array<{
        id: string;
        archived: boolean;
        workers: Array<{ id: string; branch: string | null; worktreeStatus: string }>;
      }>;
    };
  };
  const snap = await getWorkspace();
  const archive = (threadId: string, body: Record<string, unknown>) =>
    SELF.fetch(`${ORIGIN}/app/api/threads/${threadId}/archive`, {
      method: "POST",
      headers: {
        cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-csrf-token": snap.csrf,
      },
      body: JSON.stringify(body),
    });
  const cleanup = (path: string, body?: Record<string, unknown>, origin = ORIGIN) =>
    SELF.fetch(ORIGIN + "/app/api/threads/" + path, {
      method: body ? "POST" : "GET",
      headers: { cookie, origin, "content-type": "application/json", "x-csrf-token": snap.csrf },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return { cookie, csrf: snap.csrf, getWorkspace, archive, cleanup };
}

describe("Thread 5-state archive & cleanup_worktree Outbox loop", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind();
  });

  it("charges the first Home usage after deleting an expensive dedicated conversation", async () => {
    const { cleanup } = await openSession();
    const spend = async (s: Steward, id: string, dollars: number, tokens: number) => {
      const pi = await s.piHarness.pi();
      await pi.commit(async tx => {
        const doc = await tx.doc(UsageDoc, Number(id) as ConversationId);
        doc.models.example = {
          input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens,
          cost: { input: dollars, output: 0, cacheRead: 0, cacheWrite: 0, total: dollars },
        };
      }, { abortSignal: undefined, value: () => undefined, toString: () => "test" });
    };
    const initial = await ownerStub().budgetStatus();
    await runInDurableObject(ownerStub(), async (s: Steward) => {
      const own = (await s.piHarness.sessions.create()).id;
      // @ts-expect-error isolated ledger fixture
      s.ledger.threads.create({ threadId: "costly", title: "Usage", goal: "" });
      s.sql`UPDATE sh_thread SET piSessionId=${own} WHERE threadId='costly'`;
      await spend(s, String(own), 12, 12000);
    });
    const before = await ownerStub().budgetStatus();
    expect(before.costUsd).toBe(initial.costUsd + 12);
    const { revision } = await (await cleanup("costly/cleanup-impact")).json() as {revision:string};
    expect(await (await cleanup("costly/delete", {id:"delete-costly", expectedRevision:revision, confirmPermanent:true})).json())
      .toMatchObject({status:"completed"});
    expect(await ownerStub().budgetStatus()).toMatchObject({costUsd:before.costUsd, tokens:before.tokens});
    await runInDurableObject(ownerStub(), (s: Steward) => spend(s, "1", 0.25, 90));
    expect(await ownerStub().budgetStatus()).toMatchObject({costUsd:before.costUsd + 0.25, tokens:before.tokens + 90});
  });

  it("purges a dedicated Pi conversation without touching Home or a role", async () => {
    const {cleanup}=await openSession();
    const ids=await runInDurableObject(ownerStub(),async (s:Steward)=>{
      const own=(await s.piHarness.sessions.create()).id;
      const role=(await s.piHarness.sessions.create()).id;
      // @ts-expect-error isolated ledger fixture
      const l=s.ledger;
      l.threads.create({threadId:"private-pi",title:"private",goal:""});
      s.sql`UPDATE sh_thread SET piSessionId=${own} WHERE threadId='private-pi'`;
      s.sql`INSERT INTO sh_resident_role(roleId,slug,name,soulText,piSessionId,createdAt,updatedAt)
        VALUES('role-pi','protected','Protected','',${role},1,1)`;
      s.sql`INSERT INTO sh_run(operationId,kind,routedThreadId,text,status,createdAt,piSessionId)
        VALUES('role-run','user','private-pi','','done',1,${role}),('home-run','user','private-pi','','done',1,'1')`;
      expect(s.sql`SELECT id FROM pi_conversations WHERE id IN (1,${role},${own})`).toHaveLength(3);
      return {own,role};
    });
    const data=await (await cleanup("private-pi/cleanup-impact")).json() as {revision:string};
    expect(await (await cleanup("private-pi/delete",{id:"delete-pi",expectedRevision:data.revision,confirmPermanent:true})).json())
      .toMatchObject({status:"completed"});
    await runInDurableObject(ownerStub(),(s:Steward)=>{
      expect(s.sql`SELECT id FROM pi_conversations WHERE id=${ids.own}`).toHaveLength(0);
      expect(s.sql`SELECT id FROM pi_documents WHERE owner_id=${ids.own} AND scope_kind='conversation'`).toHaveLength(0);
      expect(s.sql`SELECT id FROM pi_conversations WHERE id IN (1,${ids.role})`).toHaveLength(2);
    });
  });

  it("blocks running, taken-over, scheduled, blueprint-linked, dirty, unpushed and offline work",async()=>{
    const {cleanup}=await openSession();
    await runInDurableObject(ownerStub(),(s:Steward)=>{
      // @ts-expect-error isolated ledger fixture
      const l=s.ledger;
      l.threads.create({threadId:"deny",title:"deny",goal:""});
      for(const workerId of ["dirty","unpushed","active"]) {
        l.workers.register({workerId,threadId:"deny",deviceId:"offline",repoId:"repo",mode:"write",agent:"pi"});
        if(workerId==="active") continue;
        s.sql`UPDATE sh_worker SET state='idle',branch='topic',worktreeStatus='active' WHERE workerId=${workerId}`;
        const git=JSON.stringify({branch:"topic",base:"main",dirty:workerId==="dirty"?1:0,ahead:1,pushed:false,filesChanged:1,insertions:1,deletions:0});
        s.sql`INSERT INTO sh_report(workerId,threadId,seq,status,summary,git,receivedAt)
          VALUES(${workerId},'deny',1,'done','report',${git},1)`;
      }
      s.sql`INSERT INTO sh_owner_takeover(takeoverId,threadId,workerId,deviceId,repoId,branch,status,createdAt,updatedAt)
        VALUES('take','deny','dirty','offline','repo','topic','ACTIVE',1,1)`;
      s.sql`INSERT INTO sh_routine(routineId,kind,createdFromMsg,scheduleKind,instruction,threadId,createdAt)
        VALUES('routine','once','msg','once','check','deny',1)`;
      s.sql`INSERT INTO sh_artifact(artifactId,threadId,kind,summary,content,byteLength,sha256,createdAt)
        VALUES('bp','deny','blueprint','bp','x',1,'sha',1)`;
      s.sql`INSERT INTO sh_project(projectId,slug,name,blueprintArtifactId,createdAt,updatedAt)
        VALUES('other','other','Other','bp',1,1)`;
    });
    const data=await (await cleanup("deny/cleanup-impact")).json() as {revision:string};
    expect(data).toMatchObject({canDelete:false,deleteBlockers:expect.arrayContaining([
      "running","takeover","dirty","unpushed","offline","routine","blueprint"])});
    const rejected=await cleanup("deny/delete",{id:"delete-deny",expectedRevision:data.revision,confirmPermanent:true});
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({error:"delete_blocked"});
  });

  it("binds deletion to current impact, invalidates route slots, removes routed FTS documents and preserves confirmed notes", async () => {
    const { cleanup, archive } = await openSession();
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error isolated ledger fixture
      const l = instance.ledger;
      for (const threadId of ["erase","retain"]) l.threads.create({threadId,title:threadId,goal:""});
      l.ownerInputs.record("local","routed","private content",null);
      l.followups.create({threadId:"erase",followupId:"fu-delete",dueAt:Date.now()+600000,
        createdBy:"user",reason:"follow",sourceRef:"owner"});
      instance.sql`INSERT INTO sh_pr_watch(id,threadId,url,status,createdAt,expiresAt,intervalMs,nextCheckAt)
        VALUES ('watch-delete','erase','https://github.com/test/test/pull/2','active',1,${Date.now()+86400000},300000,${Date.now()+300000})`;
      l.deps.add({threadId:"retain",dependsOnThreadId:"erase",createdBy:"user:routed"});
      instance.sql`INSERT INTO sh_run(operationId,kind,routedThreadId,text,status,createdAt)
        VALUES ('user:routed','user','erase','private content','done',1)`;
      instance.sql`INSERT INTO sh_note(noteId,layer,kind,text,bytes,source,evidence,confirmed,createdAt)
        VALUES ('memory','global','rule','keep',4,'owner','thread:erase',1,0)`;
      instance.sql`INSERT INTO sh_question(qid,text,candidates,askedAt) VALUES ('route','choose',
        '[{"threadId":"erase","label":"secret title"},{"threadId":"retain","label":"retained"}]',1)`;
    });
    const impact = async (id:string) => await (await cleanup(id+"/cleanup-impact")).json() as {revision:string};
    const req = {id:"delete-erase",expectedRevision:(await impact("erase")).revision,confirmPermanent:true,revokeShares:true};
    expect((await cleanup("erase/delete",{...req,force:true})).status).toBe(400);
    expect((await cleanup("erase/delete",{...req,confirmPermanent:false})).status).toBe(400);
    expect((await cleanup("erase/delete",req,"https://other.example")).status).toBe(403);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      instance.sql`UPDATE sh_thread SET unread=1 WHERE threadId='erase'`;
    });
    const stale = await cleanup("erase/delete",req);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({error:"impact_changed",impact:{messages:1,followups:1,prWatches:1,downstream:1}});
    req.expectedRevision=(await impact("erase")).revision;
    const res=await cleanup("erase/delete",req);
    const result=await res.json();
    expect(result).toMatchObject({status:"completed",threadId:"erase"});
    expect(await (await cleanup("erase/delete",req)).json()).toEqual(result);
    expect(await (await cleanup("erase/delete",{...req,revokeShares:false})).json()).toEqual(result);
    expect((await cleanup("erase/delete",{...req,expectedRevision:"different"})).status).toBe(400);
    const conflict=await cleanup("erase/delete",{...req,expectedRevision:"0".repeat(64)});
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({error:"id_conflict"});
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      expect(instance.sql`SELECT * FROM sh_thread_fts WHERE threadId='erase'`).toEqual([]);
      expect(instance.sql`SELECT * FROM sh_message_fts WHERE body MATCH 'private'`).toEqual([]);
      expect(instance.sql`SELECT * FROM sh_run WHERE operationId='user:routed'`).toEqual([]);
      expect(instance.sql`SELECT * FROM sh_followup WHERE threadId='erase'`).toEqual([]);
      expect(instance.sql`SELECT * FROM sh_pr_watch WHERE threadId='erase'`).toEqual([]);
      expect(instance.sql`SELECT * FROM sh_thread_dep WHERE dependsOnThreadId='erase'`).toEqual([]);
      expect(instance.sql`SELECT text,evidence FROM sh_note WHERE noteId='memory'`).toEqual([{text:"keep",evidence:null}]);
      expect(instance.sql`SELECT json_extract(candidates,'$[0].label') a,json_extract(candidates,'$[1].threadId') b
        FROM sh_question WHERE qid='route'`).toEqual([{a:"已删除",b:"retain"}]);
    });
    expect((await archive("retain",{id:"archive-retain",archived:true})).status).toBe(200);
    expect(await (await cleanup("retain/delete",{...req,id:"delete-retain",expectedRevision:(await impact("retain")).revision})).json())
      .toMatchObject({status:"completed"});
  });

  it.each(["no_worktree", "not_found"])("accepts %s after ambiguous and idle-hot cleanup receipts", async code => {
    const c = await pairFakeConnector("hot-mac", {autorun:false});
    await c.connect();
    const {cleanup, cookie} = await openSession();
    const workerId = "hot-worker";
    await runInDurableObject(ownerStub(), (s: Steward) => {
      // @ts-expect-error isolated ledger fixture
      const ledger = s.ledger;
      ledger.threads.create({threadId:"hot", title:"Idle", goal:""});
      ledger.workers.register({workerId, threadId:"hot", deviceId:c.deviceId, repoId:"repo-a", agent:"pi", mode:"readonly"});
      s.sql`UPDATE sh_worker SET state='idle',sessionId='hot',worktreeStatus='active' WHERE workerId=${workerId}`;
      s.sql`UPDATE sh_thread SET state='idle' WHERE threadId='hot'`;
      s.sql`INSERT INTO sh_agent_cooldown(deviceId,scopeKey,agent,limitedUntil,updatedAt,parkedWorkerIdsJson,probeWorkerId)
        VALUES(${c.deviceId},'key','pi',1,1,'["keep","hot-worker","other"]',${workerId})`;
      s.sql`INSERT INTO sh_outbound(id,kind,receiveId,threadId,payload,status,nextAttemptAt,createdAt)
        VALUES('hot-outbound','card','owner','hot','{}','sent',1,1)`;
      s.sql`INSERT INTO sh_routine_offer(offerId,spec,sourceMsg,createdAt,outboundId)
        VALUES('offer','{"threadId":"hot"}','private',1,NULL),('offer2','{}','private',1,'hot-outbound'),
          ('keep','{}','unrelated',1,NULL)`;
    });
    const {revision} = await (await cleanup("hot/cleanup-impact")).json() as {revision:string};
    const req = {id:"delete-hot",expectedRevision:revision,confirmPermanent:true};
    const started = await (await cleanup("hot/delete",req)).json() as {jobId:string};
    expect(started).toMatchObject({status:"pending"});
    const {jobId} = started;
    const status = async () => (await (await SELF.fetch(ORIGIN+"/app/api/thread-cleanups/"+jobId,
      {headers:{cookie}})).json() as {status:string}).status;
    const [first] = await c.waitForCmds(1);
    c.send({t:"cmd_ack",re:first!.id,status:"ambiguous"});
    await waitForCondition(status, v=>v==="incomplete", "ambiguous receipt");
    expect(await (await cleanup("hot/delete",{...req,revokeShares:true})).json()).toMatchObject({jobId,status:"pending"});
    const second = (await c.waitForCmds(2))[1]!;
    expect(second.id).not.toBe(first!.id);
    c.send({t:"cmd_result",re:second.id,ok:false,error:{code:"worker_running",message:"stop_process first"}});
    const stop = (await c.waitForCmds(3))[2]!;
    expect(stop).toMatchObject({kind:"stop_process",args:{workerId}});
    expect(await status()).toBe("pending");
    c.send({t:"cmd_result",re:stop.id,ok:true,data:{}});
    const last = (await c.waitForCmds(4))[3]!;
    expect(last.kind).toBe("cleanup_worktree");
    expect(last.args).toEqual({workerId});
    if (code === "not_found") {
      c.send({t:"cmd_ack",re:last.id,status:"duplicate",result:{ok:false,error:{code,message:code}}});
    } else {
      c.send({t:"cmd_result",re:last.id,ok:false,error:{code,message:code}});
    }
    await waitForCondition(status,v=>v==="completed","idempotent cleanup");
    await runInDurableObject(ownerStub(), (s: Steward) => {
      expect(s.sql`SELECT parkedWorkerIdsJson,probeWorkerId FROM sh_agent_cooldown WHERE scopeKey='key'`)
        .toEqual([{parkedWorkerIdsJson:'["keep","other"]',probeWorkerId:null}]);
      expect(s.sql`SELECT offerId FROM sh_routine_offer`).toEqual([{offerId:'keep'}]);
    });
  });

  it("drains a receipt received while enqueueing the second worktree", async () => {
    await runInDurableObject(ownerStub(), async (s: Steward) => {
      // @ts-expect-error isolated ledger fixture
      const ledger = s.ledger;
      const threadId = "multi";
      ledger.threads.create({threadId,title:"Multiple",goal:""});
      for (const workerId of ["first","second","never","inplace"]) {
        ledger.workers.register({workerId,threadId,deviceId:"mac",repoId:workerId,agent:"pi",mode:"readonly"});
        s.sql`UPDATE sh_worker SET state='idle',worktreeStatus='active',sessionId=${workerId === "never" ? null : workerId}
          WHERE workerId=${workerId}`;
      }
      s.sql`INSERT INTO sh_repo(repoId,deviceId,name,path,writeIsolation,updatedAt) VALUES('inplace','mac','repo','/repo','in-place',1)`;
      s.sql`UPDATE sh_thread SET state='idle' WHERE threadId=${threadId}`;
      const pre = cleanupImpact(ledger,ledger.threads.get(threadId)!,Date.now(),()=>true);
      expect(pre.impact.worktrees.map(w=>w.workerId).sort()).toEqual(["first","second"]);
      let sent = 0;
      const service = new ThreadDeletion({ledger,online:()=>true,media:()=>null,notify:()=>{},
        cancelFollowup:async()=>{},cancelWatch:()=>{},settleUsage:async()=>{},
        enqueue:async ({workerId,cmdId,deviceId})=>{
          s.sql`INSERT INTO outbox(cmdId,deviceId,workerId,cseq,kind,payload,state,createdAt)
            VALUES(${cmdId},${deviceId},${workerId},${++sent},'cleanup_worktree','{}','sent',1)`;
          if (sent === 2) {
            s.sql`UPDATE outbox SET state='done' WHERE deviceId='mac'`;
            void service.recover();
          }
        }});
      expect(await service.start(threadId,"multi-job",pre.revision)).toMatchObject({status:"completed"});
      expect(sent).toBe(2);
    });
  });

  it("archives with the live preflight revision even if the persisted machine flag disagrees", async () => {
    const c = await pairFakeConnector("live-machine", {autorun:false});
    const {cleanup, archive} = await openSession();
    await runInDurableObject(ownerStub(), (s: Steward) => {
      // @ts-expect-error isolated ledger fixture
      const ledger = s.ledger;
      ledger.threads.create({threadId:"live",title:"Machine",goal:""});
      ledger.workers.register({workerId:"live-w",threadId:"live",deviceId:c.deviceId,repoId:"repo-a",agent:"pi",mode:"readonly"});
      s.sql`UPDATE sh_worker SET state='idle',sessionId='live',worktreeStatus='active' WHERE workerId='live-w'`;
      s.sql`UPDATE sh_thread SET state='idle' WHERE threadId='live'`;
      s.sql`INSERT OR REPLACE INTO sh_machine(deviceId,name,online) VALUES(${c.deviceId},'stale',1)`;
    });
    const pre = await (await cleanup("live/cleanup-impact")).json() as {revision:string;canDelete:boolean};
    expect(pre).toMatchObject({canArchive:true,canDelete:false,deleteBlockers:["offline"]});
    expect((await archive("live",{id:"archive-live",revision:pre.revision,archived:true,cleanupPolicy:"auto"})).status).toBe(200);
  });

  it("keeps workers until successful non-forced cleanup, retries failures and acknowledges late events without payloads", async () => {
    const c=await pairFakeConnector("mac-delete",{autorun:false});
    await c.connect();
    const {cleanup,cookie,archive}=await openSession();
    const threadId="tree-delete", workerId="w_delete";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error isolated ledger fixture
      const l=instance.ledger;
      l.threads.create({threadId,title:"tree",goal:""});
      l.workers.register({workerId,threadId,deviceId:c.deviceId,repoId:"repo-a",agent:"pi",mode:"readonly"});
      instance.sql`UPDATE sh_worker SET state='idle',sessionId='started',worktreeStatus='active' WHERE workerId=${workerId}`;
      instance.sql`UPDATE sh_thread SET state='idle' WHERE threadId=${threadId}`;
    });
    const impact=await (await cleanup(threadId+"/cleanup-impact")).json() as {revision:string};
    expect(impact).toMatchObject({canDelete:true,impact:{cleanWorktrees:1}});
    const req={id:"delete-worktree",expectedRevision:impact.revision,confirmPermanent:true};
    const post=()=>cleanup(threadId+"/delete",req);
    const start=await (await post()).json() as {jobId:string};
    expect(start).toMatchObject({status:"pending"});
    const progress=async()=>await (await SELF.fetch(ORIGIN+"/app/api/thread-cleanups/"+start.jobId,{headers:{cookie}})).json() as {status:string};
    const [first]=await c.waitForCmds(1);
    expect(first!.args).toEqual({workerId});
    c.send({t:"cmd_ack",re:first!.id,status:"accepted"});
    expect(await progress()).toMatchObject({status:"pending"});
    expect((await archive(threadId,{id:"restore-during",archived:false})).status).toBe(409);
    c.send({t:"cmd_result",re:first!.id,ok:false,error:{code:"dirty",message:"blocked"}});
    await waitForCondition(progress,r=>r.status==="incomplete","failed cleanup");
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      expect(instance.sql`SELECT workerId FROM sh_worker WHERE threadId=${threadId}`).toHaveLength(1);
    });
    expect(await (await post()).json()).toMatchObject({jobId:start.jobId,status:"pending"});
    const [,second]=await c.waitForCmds(2);
    expect(second!.args).toEqual({workerId});
    // The machine may know more than a stale idle projection. Never stop an active run.
    c.send({t:"cmd_result",re:second!.id,ok:false,error:{code:"worker_running",message:"worker is running; stop it and let it settle"}});
    await waitForCondition(progress,r=>r.status==="incomplete","running cleanup");
    expect(c.cmds.some(cmd=>cmd.kind==="stop_process")).toBe(false);
    expect(await (await post()).json()).toMatchObject({jobId:start.jobId,status:"pending"});
    const third = (await c.waitForCmds(3))[2]!;
    expect(third).toMatchObject({kind:"cleanup_worktree",args:{workerId}});
    c.send({t:"cmd_result",re:third.id,ok:true,data:{}});
    await waitForCondition(progress,r=>r.status==="completed","successful cleanup");
    await c.emit("settled",workerId,{seq:1,outcome:"reported"});
    await c.emit("settled",workerId,{seq:1,outcome:"reported"});
    c.send({t:"events",id:"out-of-order",batch:[{workerId,seq:4,ts:Date.now(),type:"settled",outcome:"reported"}]});
    await c.emit("settled",workerId,{seq:2,outcome:"reported"});
    c.send({t:"events_gap",workerId,from:3,to:3});
    await c.waitForEventsAck(workerId,4);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      expect(instance.sql`SELECT * FROM sh_worker WHERE workerId=${workerId}`).toEqual([]);
      expect(instance.sql`SELECT * FROM event_inbox WHERE workerId=${workerId}`).toEqual([]);
      expect(instance.sql`SELECT * FROM sh_worker_usage WHERE workerId=${workerId}`).toEqual([]);
      expect(instance.sql`SELECT upTo,processedUpTo FROM worker_ack WHERE workerId=${workerId}`).toEqual([{upTo:4,processedUpTo:4}]);
    });
  });

  it("allows deleting threads with terminal ambiguous outbox, scrubs worker context state, maps deleting trigger aborts to 409, and skips archive-batch recovery", async () => {
    const c = await pairFakeConnector("ambig-mac", { autorun: false });
    await c.connect();
    const { cleanup, cookie, csrf } = await openSession();
    const workerId = "ambig-worker";
    let projectId = "";
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error isolated ledger fixture
      const ledger = instance.ledger;
      ledger.threads.create({ threadId: "ambig", title: "Ambiguous history", goal: "" });
      ledger.workers.register({ workerId, threadId: "ambig", deviceId: c.deviceId, repoId: "repo-a", agent: "pi", mode: "readonly" });
      instance.sql`UPDATE sh_worker SET state='idle', worktreeStatus='cleaned' WHERE workerId=${workerId}`;
      instance.sql`UPDATE sh_thread SET state='idle' WHERE threadId='ambig'`;
      // Historical terminal ambiguous command must NOT block deletion for 30 days.
      instance.sql`INSERT INTO outbox(cseq,cmdId,deviceId,kind,workerId,payload,state,attempts,createdAt)
        VALUES(999,'cmd-ambig-old',${c.deviceId},'send',${workerId},'{}','ambiguous',1,1)`;
      instance.sql`INSERT INTO sh_context_state(scopeKind,scopeId,staleSession) VALUES('worker',${workerId},'9')`;
      // Pending archive-batch row must be skipped cleanly by recoverWorkspaceInputs().
      instance.sql`INSERT INTO sh_web_request(id,status,payload,createdAt)
        VALUES('archive-batch:interrupted','pending','{"req":"{}","targets":["ambig"]}',1)`;
      projectId = "prj_del_guard";
      instance.sql`INSERT INTO sh_project(projectId,slug,name,status,repoIdsJson,createdAt,updatedAt) VALUES(${projectId},'del-guard','DelGuard','active','["repo-a"]',1,1)`;
      // Verify recoverWorkspaceInputs does not throw on interrupted archive-batch rows.
      // @ts-expect-error internal recovery entry
      await instance.recoverWorkspaceInputs();
      expect(instance.sql`SELECT reason FROM sh_channel_log WHERE reason='web_recovery_failed'`).toEqual([]);
      // Cross-resource mutation targeting a deleting thread must return 409 thread_deleting, not 503.
      ledger.threads.create({ threadId: "mid-del", title: "Mid delete", goal: "" });
      instance.sql`UPDATE sh_thread SET deleting=1, archiving=1 WHERE threadId='mid-del'`;
    });

    const attachRes = await SELF.fetch(`https://example.com/app/api/projects/${projectId}/threads`, {
      method: "POST",
      headers: { cookie, origin: "https://example.com", "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ id: "attach-mid-del", action: "attach", threadId: "mid-del" }),
    });
    expect(attachRes.status).toBe(409);
    expect(await attachRes.json()).toMatchObject({ error: "thread_deleting" });

    const impact = await (await cleanup("ambig/cleanup-impact")).json() as { canDelete: boolean; deleteBlockers: string[]; revision: string };
    expect(impact).toMatchObject({ canDelete: true, deleteBlockers: [] });
    const delRes = await cleanup("ambig/delete", { id: "delete-ambig", expectedRevision: impact.revision, confirmPermanent: true });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({ status: "completed", threadId: "ambig" });
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      expect(instance.sql`SELECT * FROM sh_context_state WHERE scopeKind='worker' AND scopeId=${workerId}`).toEqual([]);
    });
    c.close();
  });

  it("wakes pending deletion on disconnect, hello pendingAcks reconnect, and concurrent owner retry", async () => {
    const c = await pairFakeConnector("wake-del-mac", { autorun: false });
    await c.connect();
    const { cleanup, cookie } = await openSession();
    const workerId = "wake-del-worker";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error isolated ledger fixture
      const ledger = instance.ledger;
      ledger.threads.create({ threadId: "wake-del", title: "Reconnect delete", goal: "" });
      ledger.workers.register({ workerId, threadId: "wake-del", deviceId: c.deviceId, repoId: "repo-a", agent: "pi", mode: "readonly" });
      instance.sql`UPDATE sh_worker SET state='idle', sessionId='s1', worktreeStatus='active' WHERE workerId=${workerId}`;
      instance.sql`UPDATE sh_thread SET state='idle' WHERE threadId='wake-del'`;
    });
    const impact = await (await cleanup("wake-del/cleanup-impact")).json() as { canDelete: boolean; revision: string };
    expect(impact.canDelete).toBe(true);
    const req = { id: "delete-wake", expectedRevision: impact.revision, confirmPermanent: true };
    const started = await (await cleanup("wake-del/delete", req)).json() as { jobId: string; status: string };
    expect(started.status).toBe("pending");
    const [cmd1] = await c.waitForCmds(1);
    expect(cmd1!.kind).toBe("cleanup_worktree");

    // 1. Disconnecting mid-deletion must immediately surface incomplete(offline), not wait 60s.
    c.close();
    const offlineState = await waitForCondition(
      async () => await (await SELF.fetch(`https://example.com/app/api/thread-cleanups/${started.jobId}`, { headers: { cookie } })).json() as { status: string; error: string | null },
      (st) => st.status === "incomplete" && st.error === "offline",
      "deletion marked offline on disconnect",
    );
    expect(offlineState).toMatchObject({ status: "incomplete", error: "offline" });

    // 2. Reconnect and settle cmd1 via hello.pendingAcks: first retry back to pending, then reconnect with done ack.
    await c.connect();
    const retried = await (await cleanup("wake-del/delete", req)).json() as { status: string };
    expect(retried.status).toBe("pending");
    const [, cmd2] = await c.waitForCmds(2);
    const cmd2Id = String(cmd2!.id);
    c.close();
    await waitForCondition(
      async () => await (await SELF.fetch(`https://example.com/app/api/thread-cleanups/${started.jobId}`, { headers: { cookie } })).json() as { status: string },
      (st) => st.status === "incomplete",
      "second disconnect marks incomplete",
    );
    // Reconnect and immediately settle cmd2 via hello.pendingAcks after re-entering pending.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      instance.sql`UPDATE sh_thread_deletion SET status='pending', error=NULL WHERE jobId=${started.jobId}`;
    });
    const baseHello = c.helloOverrides.bind(c);
    c.helloOverrides = () => ({ ...baseHello(), pendingAcks: [{ cmdId: cmd2Id, state: "done" }] });
    await c.connect();
    const settled = await waitForCondition(
      async () => await (await SELF.fetch(`https://example.com/app/api/thread-cleanups/${started.jobId}`, { headers: { cookie } })).json() as { status: string },
      (st) => st.status === "completed",
      "hello.pendingAcks wakes deletion to completed",
    );
    expect(settled.status).toBe("completed");
    c.close();

    // 3. Concurrent retry=true arriving while a non-retry resume(false) is active must NOT be dropped.
    const { ThreadDeletion } = await import("../src/thread-deletion.ts");
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error isolated ledger fixture
      const ledger = instance.ledger;
      ledger.threads.create({ threadId: "race-retry", title: "Concurrent retry", goal: "" });
      const rev = (await import("../src/thread-cleanup.ts")).cleanupImpact(ledger, ledger.threads.get("race-retry")!, Date.now()).revision;
      ledger.followups.create({ threadId: "race-retry", followupId: "f_race", dueAt: Date.now() + 60_000, createdBy: "user", reason: "r", sourceRef: "s" });
      let releaseFirst!: () => void;
      let cancelCalls = 0;
      const firstPaused = new Promise<void>((resolve) => { releaseFirst = resolve; });
      let enteredFirst!: () => void;
      const onFirstEnter = new Promise<void>((resolve) => { enteredFirst = resolve; });
      const deletion = new ThreadDeletion({
        ledger,
        online: () => true,
        enqueue: async () => {},
        cancelFollowup: async (fid: string) => {
          cancelCalls += 1;
          if (cancelCalls === 1) {
            enteredFirst();
            await firstPaused;
            // First non-retry pass leaves followup open -> advance() marks job incomplete!
            return;
          }
          instance.sql`UPDATE sh_followup SET status='cancelled' WHERE followupId=${fid}`;
        },
        cancelWatch: () => {},
        media: () => null,
        settleUsage: async (_s, purge) => purge(new Map()),
        notify: () => {},
      });
      const rev2 = (await import("../src/thread-cleanup.ts")).cleanupImpact(ledger, ledger.threads.get("race-retry")!, Date.now()).revision;
      expect(rev2).not.toBe(rev);
      const firstPromise = deletion.start("race-retry", "req-race-retry", rev2, false);
      await onFirstEnter;
      // While non-retry pass is paused, explicit owner retry arrives!
      const retryPromise = deletion.start("race-retry", "req-race-retry", rev2, false);
      releaseFirst();
      const [r1, r2] = await Promise.all([firstPromise, retryPromise]);
      expect(r1.status).toBe("completed");
      expect(r2.status).toBe("completed");
      expect(cancelCalls).toBe(2);
    });
  });

  it("previews by project, rechecks changed work, and replays a batch without widening its scope", async () => {
    const { cleanup, getWorkspace, archive } = await openSession();
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      // @ts-expect-error isolated ledger fixture
      const ledger = instance.ledger;
      for (const threadId of ["safe", "change", "later", "watch", "other", "active", "question"]) {
        ledger.threads.create({ threadId, title: threadId, goal: "", projectId: threadId === "other" ? "p2" : "p1" });
      }
      ledger.followups.create({ threadId: "later", followupId: "f_pending", dueAt: Date.now() + 60_000,
        createdBy: "user", reason: "check", sourceRef: "test" });
      instance.sql`INSERT INTO sh_pr_watch (id,threadId,url,status,createdAt,expiresAt,intervalMs,nextCheckAt)
        VALUES ('watch1','watch','https://github.com/test/test/pull/1','active',1,${Date.now()+86_400_000},300000,${Date.now()+300000})`;
      ledger.questions.insert({ qid: "q_owner", threadId: "question", workerId: null, text: "Proceed?" });
      instance.sql`UPDATE sh_thread SET state='running' WHERE threadId='active'`;
      instance.sql`UPDATE sh_thread SET lastActivityAt=${Date.now() - 15 * 86_400_000}`;
    });
    const scope = { olderThanDays: 14, projectId: "p1" };
    expect((await cleanup("archive-preview", scope, "https://elsewhere.example")).status).toBe(403);
    expect((await cleanup("archive-preview", { olderThanDays: 1 })).status).toBe(400);
    expect(await (await cleanup("archive-preview", { ...scope, olderThanDays: 30 })).json()).toEqual({ eligible: [], skipped: [] });
    const preview = await cleanup("archive-preview", scope);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      eligible: [{ threadId: "change" }, { threadId: "safe" }],
      skipped: [
        { threadId: "active", reasons: ["running"] }, { threadId: "later", reasons: ["followups"] },
        { threadId: "question", reasons: expect.arrayContaining(["questions"]) }, { threadId: "watch", reasons: ["prWatches"] },
      ],
    });
    const impact = await (await cleanup("change/cleanup-impact")).json() as { revision: string };
    expect(impact).toMatchObject({ canArchive: true, canDelete: true, impact: { unread: false } });
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      instance.sql`UPDATE sh_thread SET unread=1 WHERE threadId='change'`;
    });
    expect((await archive("change", { id: "stale-impact", archived: true, revision: impact.revision })).status).toBe(409);
    const batch = { ...scope, id: "batch-test-01", threadIds: ["safe", "change", "other", "safe"] };
    const result = await (await cleanup("archive-batch", batch)).json();
    expect(result).toMatchObject({ archived: [{ threadId: "safe" }], failed: [],
      skipped: [{ threadId: "change", reasons: ["unread"] }, { threadId: "other", reasons: ["outOfScope"] }] });
    expect((await getWorkspace()).archivedCountsByProject).toEqual({ p1: 1 });
    expect((await archive("safe", { id: "restore-safe", archived: false })).status).toBe(200);
    expect(await (await cleanup("archive-batch", batch)).json()).toEqual(result);
    expect((await getWorkspace()).archivedCount).toBe(0);
    expect((await cleanup("archive-batch", { ...batch, olderThanDays: 7 })).status).toBe(409);
  });

  it("resumes the original cleanup plan after only its first outbox row was committed", async () => {
    const { deviceId } = await pairFakeConnector("mac-archive-replay", { autorun: false });
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger access for deterministic crash fixture
      const ledger = instance.ledger;
      const threadId = ledger.threads.create({ title: "Archive replay", goal: "" }).threadId;
      const workers = ["archive-replay-a", "archive-replay-b", "archive-replay-c"];
      for (const workerId of workers) {
        ledger.workers.register({ workerId, threadId, deviceId, repoId: "repo-a", agent: "pi", mode: "write" });
        instance.sql`UPDATE sh_worker SET state = 'idle', branch = 'otto/unmerged' WHERE workerId = ${workerId}`;
      }
      const req = { id: "archive-replay", threadId, archived: true, cleanupPolicy: "force" } as const;
      const cmdId = (workerId: string) => `cleanup:${threadId}:${workerId}:${req.id}`;
      const enqueue = instance.enqueue;
      let calls = 0;
      instance.enqueue = async (...args: Parameters<typeof enqueue>) => {
        if (++calls === 2) throw new Error("interrupted cleanup");
        return enqueue.apply(instance, args);
      };
      try {
        await expect(instance.archiveThread(req)).rejects.toThrow("interrupted cleanup");
      } finally {
        instance.enqueue = enqueue;
      }
      const first = (await Promise.all(workers.map((id) => instance.outboxRow(cmdId(id))))).filter(Boolean);
      expect(first).toHaveLength(1);
      await expect(instance.archiveThread({ ...req, id: "competing-archive", cleanupPolicy: "keep" }))
        .rejects.toMatchObject({ code: "thread_archived", status: 409 });
      // @ts-expect-error internal recovery hook
      await instance.lifecycleSvc.recoverPendingArchives();
      const out = await Promise.all(workers.map((id) => instance.outboxRow(cmdId(id))));
      expect(out.every((row) => row?.state === "queued" && JSON.parse(row.payload).force === true)).toBe(true);
      expect(out.find((row) => row?.cmdId === first[0]?.cmdId)?.cseq).toBe(first[0]?.cseq);
      expect(await instance.archiveThread(req)).toMatchObject({ archived: true, queuedWorkers: expect.arrayContaining(workers) });
      expect(ledger.threads.get(threadId)).toMatchObject({ archived: true, archiving: false });
    });
  });

  it("rejects archiving active threads (409 thread_active) and auto-cleans pushed or zero-change write worktrees", async () => {
    const connector = await pairFakeConnector("mac-archive", { autorun: false });
    await connector.connect();
    const d1 = await ownerStub().dispatchForTest({
      prompt: "active task",
      repoRef: "repo-a",
      newTitle: "运行中任务",
    });
    expect(d1.kind).toBe("dispatched");
    const threadId = d1.kind === "dispatched" ? d1.threadId : "";
    const workerId = d1.kind === "dispatched" ? d1.workerId : "";
    const [startCmd] = await connector.waitForCmds(1);

    const { archive, getWorkspace } = await openSession();
    // State 1: active worker rejects with 409 thread_active
    const activeRes = await archive(threadId, { id: "req-active-01", archived: true });
    expect(activeRes.status).toBe(409);
    expect(await activeRes.json()).toMatchObject({ error: "thread_active", activeWorkers: [workerId] });

    // Finish worker as pushed & clean -> State 4 auto-cleans with force: false
    connector.send({ t: "cmd_ack", re: startCmd!.id, status: "accepted" });
    connector.send({ t: "cmd_result", re: startCmd!.id, ok: true, data: { sessionId: workerId, branch: "otto/clean-1" } });
    await connector.emit("started", workerId, { sessionId: workerId, branch: "otto/clean-1" });
    await connector.emit("report", workerId, {
      status: "done",
      summary: "已推送",
      git: { branch: "otto/clean-1", base: "main", ahead: 2, dirty: 0, filesChanged: 1, insertions: 4, deletions: 0, pushed: true },
    });
    await connector.emit("settled", workerId, { outcome: "reported" });
    await waitForWorkerState("idle");

    const okRes = await archive(threadId, { id: "req-clean-01", archived: true });
    expect(okRes.status).toBe(200);
    const archivedJson = await okRes.json();
    expect(archivedJson).toEqual({
      id: "req-clean-01",
      threadId,
      archived: true,
      cleanedWorkers: [workerId],
      queuedWorkers: [],
      keptWorkers: [],
    });
    // Idempotent retry returns exact same result without a second command
    expect(await (await archive(threadId, { id: "req-clean-01", archived: true })).json()).toEqual(archivedJson);

    const [, cleanupCmd] = await connector.waitForCmds(2);
    expect(cleanupCmd).toMatchObject({ kind: "cleanup_worktree", workerId, args: { workerId } });
    connector.send({ t: "cmd_ack", re: cleanupCmd!.id, status: "accepted" });
    connector.send({ t: "cmd_result", re: cleanupCmd!.id, ok: true, data: {} });
    await new Promise((r) => setTimeout(r, 30));

    const activeView = await getWorkspace(false);
    expect(activeView.threads).toHaveLength(0);
    expect(activeView.archivedCount).toBe(1);
    const allView = await getWorkspace(true);
    expect(allView.threads).toHaveLength(1);
    expect(allView.threads[0]).toMatchObject({ id: threadId, archived: true });
    expect(allView.threads[0]!.workers[0]!.worktreeStatus).toBe("cleaned");
  });

  it("blocks unmerged worktrees on auto (409 worktree_unmerged), supports keep/force, queues offline, and handles cmd_result secondary guard", async () => {
    const connector = await pairFakeConnector("mac-unmerged", { run: { pushed: false, ahead: 2, dirty: 1 } });
    await connector.connect();
    const d1 = await ownerStub().dispatchForTest({
      prompt: "unmerged work",
      repoRef: "repo-a",
      newTitle: "未合并分支",
    });
    expect(d1.kind).toBe("dispatched");
    const { threadId, workerId } = await waitForWorkerState("idle");
    const { archive, getWorkspace, cleanup } = await openSession();
    expect(await (await cleanup(threadId + "/cleanup-impact")).json()).toMatchObject({
      impact: { riskyWorktrees: 1, worktrees: [{ workerId, risk: "dirty" }] },
    });

    // State 5: auto rejects with 409 worktree_unmerged + structured unmergedWorkers
    const autoRes = await archive(threadId, { id: "req-unmerged-auto", archived: true });
    expect(autoRes.status).toBe(409);
    expect(await autoRes.json()).toMatchObject({
      error: "worktree_unmerged",
      unmergedWorkers: [{ workerId, ahead: 2, dirty: 1, cleanupBlocked: false }],
    });

    // Offline machine + force: queues cleanup_worktree(force: true) in Outbox, survives sweepIdle, delivers on reconnect
    connector.close();
    await new Promise((r) => setTimeout(r, 30));
    const forceOfflineRes = await archive(threadId, {
      id: "req-unmerged-force",
      archived: true,
      cleanupPolicy: "force",
    });
    expect(forceOfflineRes.status).toBe(200);
    expect(await forceOfflineRes.json()).toMatchObject({
      archived: true,
      cleanedWorkers: [],
      queuedWorkers: [workerId],
      keptWorkers: [],
    });
    await ownerStub().sweepIdle();
    const outboxBefore = await ownerStub().outboxRow(`cleanup:${threadId}:${workerId}:req-unmerged-force`);
    expect(outboxBefore?.state).toBe("queued");

    // Reconnect: hello redelivers cleanup_worktree while keeping worktreeStatus='cleaning'
    connector.workers = [
      { workerId, agent: "pi", state: "idle", lastSeq: 4, sessionId: workerId, lastOutcome: "reported:done", hasWorktree: true },
    ];
    await connector.connect();
    const [, forceCmd] = await connector.waitForCmds(2);
    expect(forceCmd).toMatchObject({
      kind: "cleanup_worktree",
      workerId,
      args: { workerId, force: true },
    });

    // Secondary guard: if archive_hook_failed or worktree_dirty comes back, worktreeStatus -> 'cleanup_blocked'
    connector.send({ t: "cmd_ack", re: forceCmd!.id, status: "accepted" });
    connector.send({
      t: "cmd_result",
      re: forceCmd!.id,
      ok: false,
      error: { code: "archive_hook_failed", message: "hook exited 1" },
    });
    await new Promise((r) => setTimeout(r, 30));
    const blockedView = await getWorkspace(true);
    expect(blockedView.threads[0]!.workers[0]!.worktreeStatus).toBe("cleanup_blocked");

    // Unarchive then re-archive with keep -> 0 new commands, keptWorkers=[workerId]
    expect((await archive(threadId, { id: "req-unarchive-01", archived: false })).status).toBe(200);
    const keepRes = await archive(threadId, { id: "req-keep-01", archived: true, cleanupPolicy: "keep" });
    expect(keepRes.status).toBe(200);
    expect(await keepRes.json()).toMatchObject({ archived: true, keptWorkers: [workerId], cleanedWorkers: [] });
  });

  it("opens a new session with handoff brief after unarchiving a cleaned worktree, and guards archive_thread tool", async () => {
    const connector = await pairFakeConnector("mac-relay", {
      run: { pushed: false, ahead: 1, dirty: 0, branch: "otto/discarded-1" },
    });
    connector.queueRun({ pushed: true, ahead: 1, dirty: 0, branch: "otto/fresh-2" });
    await connector.connect();

    await ownerStub().dispatchForTest({
      prompt: "first attempt",
      repoRef: "repo-a",
      newTitle: "归档后续派",
    });
    const { threadId, workerId } = await waitForWorkerState("idle");
    await runInDurableObject(ownerStub(), (inst) => {
      (inst as unknown as { ctx: { storage: { sql: { exec: (q: string) => void } } } }).ctx.storage.sql.exec("DELETE FROM sh_wake");
    });
    const { archive } = await openSession();

    // LLM archive_thread refuses force when owner message did NOT ask to discard/force
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("archive_thread", {
            threadId,
            archived: true,
            cleanupPolicy: "force",
            basis: "user_explicit",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("需要你先确认是否丢弃未合并变更。"),
    );
    await postEvent(messageEvent({ msgId: "om_arch_plain", text: `把 ${threadId} 归档吧` }));
    await waitRunsSettled();
    expect((await ownerStub().debugSnapshot()).threads).toHaveLength(1); // still NOT archived

    // Owner explicitly authorizes discarding unmerged changes -> archive_thread(force) succeeds
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("archive_thread", {
            threadId,
            archived: true,
            cleanupPolicy: "force",
            basis: "user_explicit",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("已按你的要求强制清理工作树并归档。"),
    );
    await postEvent(messageEvent({ msgId: "om_arch_force", text: `把 ${threadId} 强制清理丢弃未合并变更并归档` }));
    await waitRunsSettled();

    const [, cleanupCmd] = await connector.waitForCmds(2);
    connector.send({ t: "cmd_ack", re: cleanupCmd!.id, status: "accepted" });
    connector.send({ t: "cmd_result", re: cleanupCmd!.id, ok: true, data: {} });
    await new Promise((r) => setTimeout(r, 30));

    // Unarchive and continue on the same Thread: MUST start a new session (reason: worktree_cleaned)
    // and omit the force-deleted branch from `base` while still prefixing 【交接简报】
    await archive(threadId, { id: "req-reopen-02", archived: false });
    const cont = await ownerStub().dispatchForTest({
      prompt: "start fresh leg",
      repoRef: "repo-a",
      threadId,
    });
    expect(cont).toMatchObject({
      kind: "dispatched",
      threadId,
      continuation: {
        action: "new_session",
        reason: "worktree_cleaned",
        parentWorker: workerId,
        brief: true,
      },
    });
    const [, , secondStartCmd] = await connector.waitForCmds(3);
    expect(secondStartCmd!.kind).toBe("start_worker");
    expect((secondStartCmd!.args as Record<string, unknown>).base).toBeUndefined();
    expect(String((secondStartCmd!.args as Record<string, unknown>).prompt)).toContain("【交接简报】");
  });

  it("auto-cleans readonly relay worktrees and preserves pushed branches as base after unarchiving", async () => {
    const connector = await pairFakeConnector("mac-ro", {
      run: { pushed: true, ahead: 2, dirty: 0, branch: "otto/pushed-1" },
    });
    connector.queueRun({ noBranch: true, summary: "评审通过" }); // readonly review leg on base otto/pushed-1
    connector.queueRun({ pushed: false, ahead: 1, dirty: 0, branch: "otto/next-3" });
    await connector.connect();

    const w1 = await ownerStub().dispatchForTest({
      prompt: "write leg",
      repoRef: "repo-a",
      newTitle: "读写接力归档",
    });
    const threadId = w1.kind === "dispatched" ? w1.threadId : "";
    const writeWorkerId = w1.kind === "dispatched" ? w1.workerId : "";
    await waitForWorkerState("idle");

    const w2 = await ownerStub().dispatchForTest({
      prompt: "review leg",
      repoRef: "repo-a",
      threadId,
      mode: "readonly",
    });
    expect(w2.kind).toBe("dispatched");
    const roWorkerId = w2.kind === "dispatched" ? w2.workerId : "";
    await new Promise((r) => setTimeout(r, 80));

    const { archive } = await openSession();
    // Both pushed write leg and readonly detached-worktree leg auto-clean with force: false!
    const archRes = await archive(threadId, { id: "req-ro-clean", archived: true });
    expect(archRes.status).toBe(200);
    expect(await archRes.json()).toMatchObject({
      archived: true,
      cleanedWorkers: [writeWorkerId, roWorkerId],
      queuedWorkers: [],
      keptWorkers: [],
    });

    const cmds = await connector.waitForCmds(4);
    for (const c of cmds.slice(2)) {
      connector.send({ t: "cmd_ack", re: c.id, status: "accepted" });
      connector.send({ t: "cmd_result", re: c.id, ok: true, data: {} });
    }
    await new Promise((r) => setTimeout(r, 30));

    // Unarchive and continue write work: new session branches from surviving otto/pushed-1!
    await archive(threadId, { id: "req-ro-reopen", archived: false });
    const w3 = await ownerStub().dispatchForTest({
      prompt: "continue on pushed branch",
      repoRef: "repo-a",
      threadId,
      mode: "write",
    });
    expect(w3).toMatchObject({
      kind: "dispatched",
      continuation: {
        action: "new_session",
        base: "otto/pushed-1",
        brief: true,
      },
    });
  });

  it("blocks Home write tools and direct worker dispatch/send while thread.archiving cleanup is in flight", async () => {
    const connector = await pairFakeConnector("mac-arch-guard", {
      run: { pushed: true, ahead: 1, dirty: 0 },
    });
    await connector.connect();
    const d1 = await ownerStub().dispatchForTest({
      prompt: "pushed work before archive guard check",
      repoRef: "repo-a",
      newTitle: "归档期间禁止派发",
    });
    expect(d1.kind).toBe("dispatched");
    const { threadId, workerId } = await waitForWorkerState("idle");

    let notifyCleanupEntered!: () => void;
    const cleanupEntered = new Promise<void>((r) => {
      notifyCleanupEntered = r;
    });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((r) => {
      releaseCleanup = r;
    });

    let origEnqueue: Steward["enqueue"] | undefined;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      origEnqueue = instance.enqueue;
      const baseEnqueue = instance.enqueue;
      instance.enqueue = async (...args: Parameters<typeof baseEnqueue>) => {
        if (args[1] === "cleanup_worktree") {
          notifyCleanupEntered();
          await cleanupGate;
        }
        return baseEnqueue.apply(instance, args);
      };
    });

    const { cookie, csrf, getWorkspace } = await openSession();
    const archivePromise = runInDurableObject(ownerStub(), async (instance: Steward) =>
      instance.archiveThread({ id: "req-mid-arch-guard", threadId, archived: true }),
    );
    try {
      await cleanupEntered;

      // Home LLM run attempting `start_worker` onto an `archiving` Thread without a `piSessionId`
      // MUST be blocked by scope-guard (`!targetThread.archiving` bypass regression).
      await scriptModel(
        fauxAssistantMessage(
          [
            fauxToolCall(
              "start_worker",
              {
                threadId,
                prompt: "Sneak worker onto archiving thread from Home",
                repoRef: "repo-a",
                basis: "user_explicit",
              },
              { id: "tc_home_arch_start" },
            ),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("归档清理期间禁止继续派发新任务。"),
      );
      const msgRes = await SELF.fetch(`${ORIGIN}/app/api/messages`, {
        method: "POST",
        headers: {
          cookie,
          origin: ORIGIN,
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({ id: "msg-home-while-archiving", text: "给这个正在归档的事项加一个 worker" }),
      });
      expect(msgRes.status).toBe(202);
      await waitRunsSettled();

      const fauxReqs = await ownerStub().fauxRequests();
      expect(JSON.stringify(fauxReqs)).toContain("正在归档清理中");

      // Direct service entrypoints (dispatch.ts & parallel-groups.ts) MUST also refuse while archiving=true.
      const directChecks = await runInDurableObject(ownerStub(), async (instance: Steward) => {
        // @ts-expect-error inspect internal ledger & dispatcher during archiving pause
        const ledger = instance.ledger;
        // @ts-expect-error inspect internal dispatcher
        const dispatcher = instance.dispatcher;
        const startRes = await dispatcher.startWorker({
          threadId,
          prompt: "Direct start during archiving",
          repoRef: "repo-a",
          provenance: "user:web:msg-home-while-archiving",
          cmdId: "direct-start-archiving",
        });
        const sendRes = await dispatcher.sendToWorker({
          workerId,
          text: "Direct send during archiving",
          intent: "auto",
          provenance: "user:web:msg-home-while-archiving",
          cmdId: "direct-send-archiving",
        });
        const commRes = await dispatcher.spawnCommittee({
          threadId,
          topic: "archiving guard",
          prompt: "Direct committee during archiving",
          repoRef: "repo-a",
          provenance: "user:web:msg-home-while-archiving",
          cmdId: "direct-comm-archiving",
        });
        const planRes = await dispatcher.dispatchPlan({
          threadId,
          repoRef: "repo-a",
          topology: "split",
          legs: [
            { legId: "leg-1", prompt: "leg 1" },
            { legId: "leg-2", prompt: "leg 2" },
          ],
          provenance: "user:web:msg-home-while-archiving",
          cmdId: "direct-plan-archiving",
        });
        const workerCount = ledger.workers.listByThread(threadId).length;
        const threadState = ledger.threads.get(threadId);
        const blockedOutbox = await Promise.all([
          instance.outboxRow("direct-start-archiving"),
          instance.outboxRow("direct-send-archiving"),
          instance.outboxRow("direct-comm-archiving"),
          instance.outboxRow("direct-plan-archiving"),
        ]);
        return {
          startRes,
          sendRes,
          commRes,
          planRes,
          workerCount,
          archiving: threadState?.archiving,
          archived: threadState?.archived,
          blockedOutbox: blockedOutbox.filter(Boolean),
        };
      });

      expect(directChecks.archiving).toBe(true);
      expect(directChecks.archived).toBe(false);
      expect(directChecks.startRes).toMatchObject({ kind: "refused", reason: expect.stringContaining("正在归档清理中") });
      expect(directChecks.sendRes).toMatchObject({ kind: "refused", reason: expect.stringContaining("正在归档清理中") });
      expect(directChecks.commRes).toMatchObject({ kind: "refused", reason: expect.stringContaining("正在归档清理中") });
      expect(directChecks.planRes).toMatchObject({ kind: "refused", reason: expect.stringContaining("正在归档清理中") });
      expect(directChecks.workerCount).toBe(1);
      expect(directChecks.blockedOutbox).toHaveLength(0);
    } finally {
      releaseCleanup();
      if (origEnqueue) {
        await runInDurableObject(ownerStub(), async (instance: Steward) => {
          instance.enqueue = origEnqueue!;
        });
      }
    }

    const archResult = await archivePromise;
    expect(archResult).toMatchObject({
      archived: true,
      cleanedWorkers: [workerId],
    });

    const cmds = await connector.waitForCmds(2);
    expect(cmds).toHaveLength(2);
    expect(cmds[1]).toMatchObject({ kind: "cleanup_worktree", workerId });

    const settledState = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error inspect internal ledger after cleanup finishes
      return instance.ledger.threads.get(threadId);
    });
    expect(settledState).toMatchObject({ archived: true, archiving: false });
    const allView = await getWorkspace(true);
    expect(allView.threads.find((t) => t.id === threadId)).toMatchObject({ id: threadId, archived: true });
    connector.close();
  });

  it("refuses cross-machine startWorker when archive completes while export_worker_patch is in flight", async () => {
    const macSrc = await pairFakeConnector("mac-export-src", {
      run: { pushed: true, ahead: 1, dirty: 0 },
      repos: [{ repoId: "/srv/src/repo-a", name: "repo-a" }],
    });
    macSrc.patchRelay = true;
    await macSrc.connect();

    const macDst = await pairFakeConnector("mac-export-dst", {
      run: null,
      autorun: false,
      repos: [{ repoId: "/srv/dst/repo-a", name: "repo-a" }],
    });
    macDst.patchRelay = true;
    await macDst.connect();

    const d1 = await ownerStub().dispatchForTest({
      prompt: "initial pushed work on src machine",
      repoRef: "repo-a",
      machineHint: "mac-export-src",
      newTitle: "跨机导出与已完成归档竞争",
    });
    expect(d1.kind).toBe("dispatched");
    const { threadId, workerId } = await waitForWorkerState("idle");

    // Leave macSrc.exportPatchResponder unset so export_worker_patch suspends in flight.
    const crossCmdId = "cross-race-completed-arch";
    const crossDispatchPromise = ownerStub().dispatchForTest({
      threadId,
      prompt: "Relay to mac-export-dst while archiving completes",
      repoRef: "repo-a",
      machineHint: "mac-export-dst",
      cmdId: crossCmdId,
    });

    const deadline = Date.now() + 5_000;
    while (macSrc.exportPatchRequests.length === 0) {
      if (Date.now() > deadline) throw new Error("timed out waiting for export_worker_patch request");
      await new Promise((r) => setTimeout(r, 15));
    }
    const exportReq = macSrc.exportPatchRequests[0]!;
    expect(exportReq.workerId).toBe(workerId);

    // Archive starts and completes cleanup while startWorker is still awaiting export_worker_patch.
    const { archive } = await openSession();
    const archRes = await archive(threadId, { id: "req-arch-completed-mid-export", archived: true });
    expect(archRes.status).toBe(200);
    expect(await archRes.json()).toMatchObject({ archived: true, cleanedWorkers: [workerId] });

    const srcCmds = await macSrc.waitForCmds(2);
    expect(srcCmds[1]).toMatchObject({ kind: "cleanup_worktree", workerId });
    macSrc.send({ t: "cmd_ack", re: srcCmds[1]!.id, status: "accepted" });
    macSrc.send({ t: "cmd_result", re: srcCmds[1]!.id, ok: true, data: {} });
    await new Promise((r) => setTimeout(r, 30));

    // Now release the pending export_worker_patch with ok=true.
    const patch =
      "diff --git a/src/race.ts b/src/race.ts\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/src/race.ts\n@@ -0,0 +1 @@\n+export const race = 1;\n";
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(patch))))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    macSrc.send({
      t: "export_worker_patch_result",
      re: String(exportReq.id),
      ok: true,
      export: {
        workerId,
        baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        files: [{ path: "src/race.ts", status: "A", insertions: 1, deletions: 0 }],
        patch,
        byteLength: patch.length,
        sha256,
        truncated: false,
      },
    });

    const raceOutcome = await crossDispatchPromise;
    expect(raceOutcome).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("已完成归档"),
    });

    const dbChecks = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error inspect internal ledger after post-await refusal
      const ledger = instance.ledger;
      return {
        thread: ledger.threads.get(threadId),
        patchArtifacts: ledger.artifacts.listByThread(threadId, "patch"),
        workers: ledger.workers.listByThread(threadId),
        outbox: await instance.outboxRow(crossCmdId),
      };
    });
    expect(dbChecks.thread).toMatchObject({ archived: true, archiving: false });
    expect(dbChecks.patchArtifacts).toHaveLength(0);
    expect(dbChecks.workers).toHaveLength(1);
    expect(dbChecks.outbox).toBeNull();
    expect(macDst.cmds).toHaveLength(0);

    macSrc.close();
    macDst.close();
  });

  it("refuses cross-machine startWorker when archive enters archiving=true while export_worker_patch is in flight", async () => {
    const macSrc = await pairFakeConnector("mac-export-src-2", {
      run: { pushed: true, ahead: 1, dirty: 0 },
      repos: [{ repoId: "/srv/src2/repo-a", name: "repo-a" }],
    });
    macSrc.patchRelay = true;
    await macSrc.connect();

    const macDst = await pairFakeConnector("mac-export-dst-2", {
      run: null,
      autorun: false,
      repos: [{ repoId: "/srv/dst2/repo-a", name: "repo-a" }],
    });
    macDst.patchRelay = true;
    await macDst.connect();

    const d1 = await ownerStub().dispatchForTest({
      prompt: "initial pushed work on src2",
      repoRef: "repo-a",
      machineHint: "mac-export-src-2",
      newTitle: "跨机导出与归档中竞争",
    });
    expect(d1.kind).toBe("dispatched");
    const { threadId, workerId } = await waitForWorkerState("idle");

    const crossCmdId = "cross-race-inflight-arch";
    const crossDispatchPromise = ownerStub().dispatchForTest({
      threadId,
      prompt: "Relay to mac-export-dst-2 while archiving is in flight",
      repoRef: "repo-a",
      machineHint: "mac-export-dst-2",
      cmdId: crossCmdId,
    });

    const deadline = Date.now() + 5_000;
    while (macSrc.exportPatchRequests.length === 0) {
      if (Date.now() > deadline) throw new Error("timed out waiting for export_worker_patch request");
      await new Promise((r) => setTimeout(r, 15));
    }
    const exportReq = macSrc.exportPatchRequests[0]!;

    // Pause archive cleanup in flight so thread remains archiving=true, archived=false when export completes.
    let notifyCleanupEntered!: () => void;
    const cleanupEntered = new Promise<void>((r) => {
      notifyCleanupEntered = r;
    });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((r) => {
      releaseCleanup = r;
    });
    let origEnqueue: Steward["enqueue"] | undefined;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      origEnqueue = instance.enqueue;
      const baseEnqueue = instance.enqueue;
      instance.enqueue = async (...args: Parameters<typeof baseEnqueue>) => {
        if (args[1] === "cleanup_worktree") {
          notifyCleanupEntered();
          await cleanupGate;
        }
        return baseEnqueue.apply(instance, args);
      };
    });

    const archivePromise = runInDurableObject(ownerStub(), async (instance: Steward) =>
      instance.archiveThread({ id: "req-arch-inflight-mid-export", threadId, archived: true }),
    );
    try {
      await cleanupEntered;

      const patch =
        "diff --git a/src/inflight.ts b/src/inflight.ts\nnew file mode 100644\nindex 0000000..2222222\n--- /dev/null\n+++ b/src/inflight.ts\n@@ -0,0 +1 @@\n+export const inflight = true;\n";
      const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(patch))))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      macSrc.send({
        t: "export_worker_patch_result",
        re: String(exportReq.id),
        ok: true,
        export: {
          workerId,
          baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          headSha: "cccccccccccccccccccccccccccccccccccccccc",
          files: [{ path: "src/inflight.ts", status: "A", insertions: 1, deletions: 0 }],
          patch,
          byteLength: patch.length,
          sha256,
          truncated: false,
        },
      });

      const raceOutcome = await crossDispatchPromise;
      expect(raceOutcome).toMatchObject({
        kind: "refused",
        reason: expect.stringContaining("正在归档清理中"),
      });

      const midChecks = await runInDurableObject(ownerStub(), async (instance: Steward) => {
        // @ts-expect-error inspect internal ledger while archiving is paused
        const ledger = instance.ledger;
        return {
          thread: ledger.threads.get(threadId),
          patchArtifacts: ledger.artifacts.listByThread(threadId, "patch"),
          workers: ledger.workers.listByThread(threadId),
          outbox: await instance.outboxRow(crossCmdId),
        };
      });
      expect(midChecks.thread).toMatchObject({ archived: false, archiving: true });
      expect(midChecks.patchArtifacts).toHaveLength(0);
      expect(midChecks.workers).toHaveLength(1);
      expect(midChecks.outbox).toBeNull();
      expect(macDst.cmds).toHaveLength(0);
    } finally {
      releaseCleanup();
      if (origEnqueue) {
        await runInDurableObject(ownerStub(), async (instance: Steward) => {
          instance.enqueue = origEnqueue!;
        });
      }
    }

    expect(await archivePromise).toMatchObject({ archived: true, cleanedWorkers: [workerId] });
    macSrc.close();
    macDst.close();
  });

  it("allows unarchiving a thread stuck in archiving=true, resets unqueued cleaning worktrees, and clears stale archive requests", async () => {
    const { deviceId } = await pairFakeConnector("mac-unarchive-stuck", { autorun: false });
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      // @ts-expect-error internal ledger access for deterministic crash fixture
      const ledger = instance.ledger;
      const threadId = ledger.threads.create({ title: "Stuck archiving recovery", goal: "" }).threadId;
      const workers = ["stuck-w-1", "stuck-w-2", "stuck-w-3"];
      for (const workerId of workers) {
        ledger.workers.register({ workerId, threadId, deviceId, repoId: "repo-a", agent: "pi", mode: "write" });
        instance.sql`UPDATE sh_worker SET state = 'idle', branch = 'otto/unmerged' WHERE workerId = ${workerId}`;
      }
      const crashReq = { id: "archive-stuck-1", threadId, archived: true, cleanupPolicy: "force" } as const;
      const origEnqueue = instance.enqueue;
      let calls = 0;
      instance.enqueue = async (...args: Parameters<typeof origEnqueue>) => {
        if (++calls === 2) throw new Error("simulated crash before 2nd cleanup_worktree");
        return origEnqueue.apply(instance, args);
      };
      try {
        await expect(instance.archiveThread(crashReq)).rejects.toThrow("simulated crash before 2nd cleanup_worktree");
      } finally {
        instance.enqueue = origEnqueue;
      }

      // Competing `archived: true` request MUST still be refused while pending cleanupPlan exists.
      await expect(instance.archiveThread({ id: "competing-arch-2", threadId, archived: true, cleanupPolicy: "keep" }))
        .rejects.toMatchObject({ code: "thread_archived", status: 409 });

      // Explicit `archived: false` MUST rescue the stuck archiving thread cleanly.
      const unarchiveRes = await instance.archiveThread({ id: "unarchive-stuck-1", threadId, archived: false });
      expect(unarchiveRes).toMatchObject({ archived: false, threadId });
      expect(ledger.threads.get(threadId)).toMatchObject({ archived: false, archiving: false });

      // `stuck-w-1` already had a queued `cleanup_worktree` in outbox -> stays `cleaning`;
      // `stuck-w-2` & `stuck-w-3` had no outbox row -> reset back to `active`.
      expect(ledger.workers.get("stuck-w-1")?.worktreeStatus).toBe("cleaning");
      expect(ledger.workers.get("stuck-w-2")?.worktreeStatus).toBe("active");
      expect(ledger.workers.get("stuck-w-3")?.worktreeStatus).toBe("active");

      // Stale pending `archive:*` request was abandoned so reboot recovery never re-archives the thread.
      expect(ledger.webRequests.pending().some((r) => r.id === `archive:${crashReq.id}`)).toBe(false);
      // @ts-expect-error internal recovery hook
      await instance.lifecycleSvc.recoverPendingArchives();
      expect(ledger.threads.get(threadId)).toMatchObject({ archived: false, archiving: false });
      expect(await instance.outboxRow(`cleanup:${threadId}:stuck-w-2:${crashReq.id}`)).toBeNull();
      expect(await instance.outboxRow(`cleanup:${threadId}:stuck-w-3:${crashReq.id}`)).toBeNull();
    });
  });
});
