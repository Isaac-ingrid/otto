import { z } from "zod";

const id = z.string().min(1).max(160);
export const TakeoverHead = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const TakeoverIdentity = z.strictObject({
  takeoverId: id, threadId: id, workerId: id, deviceId: id,
  repoId: z.string().min(1).max(4096), branch: z.string().min(1).max(512),
});
export type TakeoverIdentity = z.infer<typeof TakeoverIdentity>;
export const TakeoverRequest = TakeoverIdentity.extend({
  // Ordinals never repeat, including after a definite verification failure.
  seq: z.number().int().positive(),
  phase: z.enum(["prepare", "verify", "confirm", "abandon"]),
  expectedHead: TakeoverHead.optional(),
  pr: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/).max(512).optional(),
}).refine(r => (r.phase === "prepare") === (r.seq === 1) &&
  (r.phase === "confirm") === !!r.expectedHead && (!r.pr || ["verify","confirm"].includes(r.phase)));
export type TakeoverRequest = z.infer<typeof TakeoverRequest>;
export const TakeoverReceipt = z.strictObject({
  cmdId: id, payloadDigest: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(["PREPARING", "ACTIVE", "RETURNING", "RELEASED", "ABANDONED", "REFUSED"]),
  stopped: z.boolean(), initialHead: TakeoverHead.optional(), returnHead: TakeoverHead.optional(),
  error: z.string().regex(/^[a-z_]{1,64}$/).optional(),
  files: z.array(z.string().max(256).regex(/^(?![\\/]|[a-zA-Z]:|.*(?:^|[\\/])\.\.(?:[\\/]|$))[^\r\n]+$/)).max(32).optional(),
});
export type TakeoverReceipt = z.infer<typeof TakeoverReceipt>;
export const TakeoverStatusQuery = TakeoverIdentity.extend({
  cmdId: id, payloadDigest: z.string().length(64), detail: z.boolean().optional(),
});
export const TakeoverStatus = TakeoverStatusQuery.extend({
  status: z.enum(["PREPARING","ACTIVE","RETURNING","RELEASED","ABANDONED"]).nullable(),
  seq:z.number().int().nonnegative(),pending:z.boolean(),
  initialHead:TakeoverHead.nullish(),returnHead:TakeoverHead.nullish(),
  receipt:TakeoverReceipt.nullable(),path:z.string().min(1).max(4096).optional(),
});
export type TakeoverStatus = z.infer<typeof TakeoverStatus>;
export const takeoverCommandId = (r: TakeoverRequest) => `takeover:${r.takeoverId}:${r.seq}:${r.phase}`;
export const takeoverKind = (r: TakeoverRequest) => r.phase === "prepare" ? "prepare_takeover" : "release_takeover";
export const isTakeoverCommand = (kind: string) =>
  kind === "prepare_takeover" || kind === "release_takeover" || kind === "takeover_status";

export function settledWriter(w: {state: string; mode: string; lastOutcome?: string | null}): boolean {
  return w.mode === "write" && ((w.state === "idle" &&
    [null, "done", "reported:done", "reported:blocked", "reported:needs_decision", "settled:reported", "settled:aborted", "reported", "unreported", "aborted", "stopped", "error:rate_limited"].includes(w.lastOutcome ?? null))
    || (w.state === "broken" && w.lastOutcome === "error:stall"));
}

export const TakeoverAction = z.strictObject({
  id:z.string(), action:z.enum(["prepare","return","abandon","detail","reconcile","later","continue","enable","disable"]),
  workerId:z.string().optional(), takeoverId:z.string().optional(), confirmed:z.boolean().optional(),
  pr:z.string().optional(), head:TakeoverHead.optional(),
});
export type TakeoverAction = z.infer<typeof TakeoverAction>;
