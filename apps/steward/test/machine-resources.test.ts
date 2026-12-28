import type {Ledger} from "../src/ledger.ts";
import {SELF,runInDurableObject} from "cloudflare:test";
import {it,expect} from "vitest";
import {chooseMachine} from "../src/dispatch.ts";
import {ownerStub,pairDevice,connectAndHello,webLogin,resetLedgerState,configureAndBind} from "./helpers.ts";

it("avoids critical and high pressure only on eligible automatic starts",()=>{
  const candidates=(["critical","high","normal"] as const).map((pressure,i)=>({
    pressure,deviceId:pressure,online:true,name:pressure,freeSlots:5-i}));
  const opts={candidates,continuation:false,lastMachine:null,machineHint:null};
  expect(chooseMachine({...opts,candidates:candidates.map(c=>({...c,eligible:c.pressure==="critical"}))}))
    .toMatchObject({deviceId:"critical"});
  expect(chooseMachine(opts)).toMatchObject({deviceId:"normal"});
  expect(chooseMachine({...opts,candidates:candidates.slice(0,2)})).toMatchObject({deviceId:"high"});
  expect(chooseMachine({...opts,machineHint:"critical"})).toMatchObject({deviceId:"critical"});
  expect(chooseMachine({...opts,continuation:true,lastMachine:"high"})).toMatchObject({deviceId:"high"});
});
it("correlates one live request per machine, drops stale pressure and keeps stats out of snapshots",async()=>{
  await resetLedgerState();
  await configureAndBind("ou_owner");
  const cookie=await webLogin();
  const get=(path:string)=>SELF.fetch("https://example.com/app/api/"+path,{headers:{cookie}});
  const {deviceId,token}=await pairDevice("bench");
  const {ws,reader}=await connectAndHello(deviceId,token,1,{capabilities:{machineStats:true},
    pressure:"high",pressureAt:Date.now()-600000});
  const pressure=async()=>{
    const state=await (await get("workspace")).json() as {machines:{id:string;pressure:string}[]};
    return state.machines.find(m=>m.id===deviceId)?.pressure;
  };
  expect(await pressure()).toBe("unknown");
  ws.send(JSON.stringify({t:"machine_status",draining:false,pressure:"critical",pressureAt:Date.now()}));
  const path="machine-stats?deviceId="+deviceId;
  const pending=get(path);
  const req=await reader.nextWhere(m=>m.t==="machine_stats");
  expect((await get(path)).status).toBe(503);
  ws.send(JSON.stringify({t:"machine_stats_result",re:req.id,sampledAt:Date.now(),cpuPercent:25,
    memory:{totalMB:8000,availableMB:512},workers:[],disks:[]}));
  expect(await (await pending).json()).toMatchObject({cpuPercent:25});
  expect(await pressure()).toBe("critical");
  expect(await (await get("workspace")).text()).not.toContain("cpuPercent");
  ws.close();
});

it("ranks only machines that support the model and have a non-cooling slot",async()=>{
  await resetLedgerState();
  await configureAndBind("ou_owner");
  const connect = async (name:string,model:string,pressure:string)=>{
    const {deviceId,token}=await pairDevice(name);
    const {ws}=await connectAndHello(deviceId,token,1,{
      machine:{name,memTotalMB:8192,memFreeMB:2048},pressure,pressureAt:Date.now(),
      agents:[{kind:"pi",version:"1.3.0",capabilities:{steer:true,followUp:true,interrupt:true,resume:true,
        history:true,images:true,structuredReport:true,readonly:true},modelCatalog:{
          capabilities:{selection:"launch",discovery:"enumerated",customModelInput:false,
            actualModelObservation:true,thinkingSelection:false,idFormat:"qualified"},
          status:"ready",models:[{id:model,name:model}]}}],
      repos:[{repoId:"/repo-"+name,name:"shared",path:"/repo-"+name,defaultBranch:"main",remote:""}],
    });
    return {deviceId,ws};
  };
  const model="provider/large";
  const unsupported=await connect("unsupported","provider/small","normal");
  const cooling=await connect("cooling",model,"normal");
  const usable=await connect("usable",model,"critical");
  try {
    await runInDurableObject(ownerStub(),raw=>{
      (raw as unknown as {ledger:Ledger}).ledger.cooldowns.record({deviceId:cooling.deviceId,
        agent:"pi",provider:"provider",scopeKey:"pi:provider",limitedUntil:Date.now()+60000,reason:"quota"});
    });
    const input={prompt:"read this",newTitle:"select",repoRef:"shared",model,agent:"pi"};
    expect(await ownerStub().dispatchForTest({...input,machineHint:cooling.deviceId})).toMatchObject({kind:"refused"});
    expect(await ownerStub().dispatchForTest(input)).toMatchObject({kind:"dispatched",machineName:"usable"});
  } finally { for (const m of [unsupported,cooling,usable]) m.ws.close(); }
});
