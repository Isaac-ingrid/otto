import {isToolPermittedInDraftOnlyTurn,isToolPermittedInRouteTurn} from "../src/llm/role-guard.ts";
import {SELF,runInDurableObject} from "cloudflare:test";
import {it,expect,beforeEach,afterEach} from "vitest";
import {backupConfig,saveBackup,recoveryInput,reserveRecovery,type Backup} from "../src/model-resilience.ts";
import type {ModelConfigStore} from "../src/model-config.ts";
import type {SqlExecutor} from "../src/schema.ts";
import {buildIsolatedModels} from "../src/llm/models.ts";
import {fauxAssistantMessage,fauxText,fauxToolCall} from "@earendil-works/pi-ai/providers/faux";
import {configureAndBind,postEvent,messageEvent,scriptModel,llmState,waitRunsSettled,ownerStub,resetLedgerState,webLogin} from "./helpers.ts";

const cfg:Backup={provider:"openai",modelId:"gpt-4o",baseUrl:null,thinkingLevel:"auto",
  dailyBudgetUsd:1,enabled:true,allowCrossProvider:false};
beforeEach(async()=>{await resetLedgerState();});
afterEach(async()=>{
  await runInDurableObject(ownerStub(),(_,state)=>{
    for (const table of ["sh_model","sh_model_backup","sh_provider_key","sh_saved_model","sh_verified_model"])
      state.storage.sql.exec("DELETE FROM "+table);
  });
});
const user={role:"user",content:"ask"};
const error=(errorMessage:string)=>({role:"assistant",provider:"openai",model:"other",content:[],stopReason:"error",errorMessage});
const call=(name:string)=>({role:"assistant",content:[{type:"toolCall",name,id:"tc"}]});
const result=(toolName:string)=>({role:"toolResult",content:"fact",toolName,toolCallId:"tc",isError:false});
it("keeps profile initialization outside read-only turns and R1",()=>{
  for (const seedDefaults of [false,true]) {
    const args = {seedDefaults};
    expect(isToolPermittedInDraftOnlyTurn("list_profiles",args)).toBe(!seedDefaults);
    expect(isToolPermittedInRouteTurn("list_profiles",args)).toBe(!seedDefaults);
    const tool = {role:"assistant",content:[{type:"toolCall",name:"list_profiles",id:"tc",arguments:args}]};
    expect(!!recoveryInput([{model:[user,tool,result("list_profiles"),error("429")]}],"ask",cfg)).toBe(!seedDefaults);
  }
});
it("admits only R0 and finished R1, including after repeated server failures",()=>{
  expect(recoveryInput([{model:[user,error("429")]}],"ask",cfg)?.level).toBe("R0");
  expect(recoveryInput([{model:[user,call("get_thread"),result("get_thread"),error("500"),error("503")]}],"ask",cfg)?.level).toBe("R1");
  for (const name of ["update_thread","notes_commit","start_worker","unknown"])
    expect(recoveryInput([{model:[user,call(name),result(name),error("429")]}],"ask",cfg)).toBeNull();
  expect(recoveryInput([{model:[user,call("get_thread"),error("429")]}],"ask",cfg)).toBeNull();
  for (const msg of ["500","401 quota","403 429","billing quota","余额不足 429"])
    expect(recoveryInput([{model:[user,error(msg)]}],"ask",cfg)).toBeNull();
  const other=[{model:[user,{...error("quota"),provider:"another"}]}];
  expect(recoveryInput(other,"ask",cfg)).toBeNull();
  expect(recoveryInput(other,"ask",{...cfg,allowCrossProvider:true})).toBeTruthy();
  expect(recoveryInput([{model:[user,...Array(4).fill(error("429"))]}],"ask",cfg)).toBeNull();
});
it("claims once per operation and never refills today's hard cap on reconfiguration",async()=>{
  await runInDurableObject(ownerStub(),raw=>{
    const sql=(raw as unknown as {sql:SqlExecutor}).sql.bind(raw);
    saveBackup(sql,cfg);
    expect(backupConfig(sql)).toEqual(cfg);
    expect(reserveRecovery(sql,"a",cfg,700000,1)).toBe(true);
    expect(reserveRecovery(sql,"a",cfg,1,2)).toBe(false);
    saveBackup(sql,null);
    expect(backupConfig(sql)).toBeNull();
    saveBackup(sql,cfg);
    expect(reserveRecovery(sql,"b",cfg,300001,3)).toBe(false);
    expect(reserveRecovery(sql,"b",cfg,300000,3)).toBe(true);
    expect(reserveRecovery(sql,"c",cfg,1000000,86400000)).toBe(true);
  });
});
it("Owner settings bind the endpoint and current credential without changing the primary",async()=>{
  const cookie=await webLogin();
  const get=(path:string)=>SELF.fetch("https://example.com/app/api/"+path,{headers:{cookie}});
  const {csrf}=await (await get("workspace")).json() as {csrf:string};
  const post=(config:unknown)=>SELF.fetch("https://example.com/app/api/settings/model/backup",{method:"POST",
    headers:{cookie,"x-csrf-token":csrf,"content-type":"application/json"},body:JSON.stringify({config})});
  await ownerStub().setModelConfig(cfg.provider,"fake-key",cfg.modelId);
  await runInDurableObject(ownerStub(),async(raw,state)=>{
    const hash=await (raw as unknown as {modelConfigStore:ModelConfigStore}).modelConfigStore.modelCredentialHash("fake-key");
    state.storage.sql.exec("INSERT OR REPLACE INTO sh_verified_model VALUES(?,?,?,?,?)",cfg.provider,cfg.modelId,"",hash,Date.now());
  });
  expect((await post({...cfg,baseUrl:"https://other.invalid"})).status).toBe(409);
  expect((await post(cfg)).status).toBe(200);
  expect(await (await get("settings")).json()).toMatchObject({backup:cfg});
  expect((await post({...cfg,enabled:false})).status).toBe(200);
  expect((await post(null)).status).toBe(200);
  expect(await (await get("settings")).json()).toMatchObject({backup:null});
  expect((await ownerStub().modelConfig())?.modelId).toBe(cfg.modelId);
});

it("recognizes the actual settled harness transcript after a successful read",async()=>{
  await configureAndBind("ou_owner");
  await scriptModel(fauxAssistantMessage([fauxToolCall("list_profiles",{})],{stopReason:"toolUse"}),
    fauxAssistantMessage([fauxText("failed")],{stopReason:"error",errorMessage:"quota exhausted"}));
  const response=await postEvent(messageEvent({msgId:"om_read_profiles",text:"list profiles"}));
  expect(response.ok,await response.text()).toBe(true);
  await waitRunsSettled();
  const {runs,raw}=await llmState();
  expect(runs[0]?.resultReason).toBe("model_error");
  expect(recoveryInput(raw as Parameters<typeof recoveryInput>[0],runs[0]!.text,{...cfg,allowCrossProvider:true})?.level).toBe("R1");
});

it.each(["normal","stop-before-poll","stop-in-flight"])("isolates recovery and respects cancellation: %s",async mode=>{
  await configureAndBind("ou_owner");
  await ownerStub().setModelConfig(cfg.provider,"fake-key",cfg.modelId);
  await ownerStub().setModelConfig("faux","primary-key","faux-1");
  const calls:unknown[]=[];
  let aborted = false;
  let restore = () => {};
  let stop: Promise<unknown> | undefined;
  await runInDurableObject(ownerStub(),async(raw,state)=>{
    const host=raw as unknown as {sql:SqlExecutor;modelConfigStore:ModelConfigStore;backupModels:typeof buildIsolatedModels};
    const hash=await host.modelConfigStore.modelCredentialHash("fake-key");
    state.storage.sql.exec("INSERT OR REPLACE INTO sh_verified_model VALUES(?,?,?,?,?)",cfg.provider,cfg.modelId,"",hash,Date.now());
    saveBackup(host.sql.bind(raw),{...cfg,allowCrossProvider:true});
    const target = raw as unknown as {finalizePolledRun:(...args:unknown[])=>Promise<void>};
    const finalize = target.finalizePolledRun;
    restore = () => {target.finalizePolledRun = finalize;};
    if (mode === "stop-before-poll") target.finalizePolledRun = async () => {
      restore();
      await (raw as unknown as import("../src/steward.ts").Steward).stopTurn({id:"stop-before-poll"});
    };
    host.backupModels=(config,key)=>{
      const registry=buildIsolatedModels(config,key);
      registry.completeSimple=async(_model,ctx,options)=>{
        calls.push({messages:ctx.messages.length,retries:options?.maxRetries,tools:ctx.tools});
        if (mode === "stop-in-flight") {
          const signal = options!.signal!;
          signal.addEventListener("abort",()=>{aborted=true;},{once:true});
          stop = (raw as unknown as import("../src/steward.ts").Steward).stopTurn({id:"stop-in-flight"});
          await stop;
        }
        return fauxAssistantMessage([fauxText("isolated answer")]);
      };
      return registry;
    };
  });
  try {
    await scriptModel(fauxAssistantMessage([fauxText("failed")],{stopReason:"error",errorMessage:"quota exhausted"}));
    await postEvent(messageEvent({msgId:"om_isolated_model",text:"explain"}));
    await waitRunsSettled();
    await stop;
    expect(calls).toEqual(mode === "stop-before-poll" ? [] : [{messages:1,retries:0,tools:undefined}]);
    expect(aborted).toBe(mode==="stop-in-flight");
    const run = (await llmState()).runs[0]!;
    if (mode==="normal") expect(run.resultText).toContain("isolated answer");
    else {
      expect(run.status).toBe("cancelled");
      expect(run.resultText ?? "").not.toContain("isolated answer");
      await runInDurableObject(ownerStub(),(_,state)=>{
        expect([...state.storage.sql.exec("SELECT * FROM sh_model_recovery WHERE operationId=?",run.operationId)])
          .toHaveLength(mode==="stop-before-poll"?0:1);
      });
    }
    expect((await ownerStub().modelConfig())?.provider).toBe("faux");
  } finally {
    await runInDurableObject(ownerStub(),raw=>{
      restore();
      (raw as unknown as {backupModels:typeof buildIsolatedModels}).backupModels=buildIsolatedModels;
    });
  }
});
