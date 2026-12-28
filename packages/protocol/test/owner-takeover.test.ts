import { expect, it } from "vitest";
import { TakeoverRequest, TakeoverReceipt, takeoverCommandId, settledWriter, HelloMessageSchema } from "../src/index.ts";

const source = {takeoverId:"a", workerId:"w",threadId:"t",deviceId:"d",repoId:"r",branch:"otto/fix"};
it("supports older peers without defaulting them into takeover", () => {
  const capabilities = HelloMessageSchema.shape.capabilities;
  expect(capabilities.parse({})?.ownerTakeover).toBeUndefined();
  expect(capabilities.parse({ownerTakeover:true})?.ownerTakeover).toBe(true);
  expect(capabilities.safeParse({ownerTakeover:1}).success).toBe(false);
});
it("uses distinct phase ids and rejects partial heads, credentials, and unapproved fields", () => {
  const verify = TakeoverRequest.parse({...source,seq:2,phase:"verify"});
  const confirm = {...source,seq:3,phase:"confirm",expectedHead:"a".repeat(40)} as const;
  expect(takeoverCommandId(verify)).not.toBe(takeoverCommandId(confirm));
  for (const value of [{...verify,seq:1},{...verify,pr:"https://secret@github.com/a/b/pull/1"},
    {...verify,path:"C:/secret"},{...confirm,expectedHead:"abc1234"}])
    expect(TakeoverRequest.safeParse(value).success).toBe(false);
  expect(TakeoverRequest.parse(confirm)).toEqual(confirm);
  expect(TakeoverReceipt.safeParse({status:"ACTIVE",stopped:true,cmdId:"x",payloadDigest:"a".repeat(64),
    files:["C:/users/secret"]}).success).toBe(false);
});
it("accepts only settled write sources", () => {
  for (const state of ["idle","starting","running","queued","recovering","lost","broken"]) {
    for (const mode of ["write","readonly"]) {
      for (const lastOutcome of [null,"reported:done","error:rate_limited","error:stall","error:unknown","superseded:attended_handoff"]) {
        const allowed = mode === "write" && (state === "idle" && [null,"reported:done","error:rate_limited"].includes(lastOutcome)
          || state === "broken" && lastOutcome === "error:stall");
        expect(settledWriter({state,mode,lastOutcome})).toBe(allowed);
      }
    }
  }
});
