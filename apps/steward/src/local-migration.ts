import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import type { LocalToCloudMigrationState as State } from "@isaac2ingrid/protocol";

// control is held in a separate, non-restored store. The caller serializes
// transitions and must commit the entire record before releasing ANY proof.
export interface Control {
  standby: boolean;
  identity: string;
  secret: string;
  state?: State;
}
export function newControl(standby = false): Control {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    standby,
    identity: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    secret: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const rebind = ["API tokens", "browser password, passkeys and sessions", "device pairing and repository grants",
  "SERVER_KEY and provider keys", "push, webhook and service bindings", "routines, follow-ups and PR watches"];

type Event = "export" | "rebound" | "activate" | "activated" | "aborted";
export interface Proof {
  event: Event;
  migrationId: string;
  generation: number;
  sourceInstanceId: string;
  targetInstanceId: string;
  snapshotDigest: string;
  at: number;
  signature: string;
}

function requireState(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid migration identity, proof or transition");
}

function message(s: State, event: Event, at: number) {
  return Buffer.from(JSON.stringify(["otto-migration-v1", event, s.migrationId, s.generation,
    s.sourceInstanceId, s.targetInstanceId, s.snapshotDigest, at]));
}

function proof(c: Control, event: Event): Proof {
  const s = c.state!;
  requireState(s.snapshotDigest);
  return {
    event, migrationId: s.migrationId, generation: s.generation, sourceInstanceId: s.sourceInstanceId,
    targetInstanceId: s.targetInstanceId, snapshotDigest: s.snapshotDigest, at: s.updatedAt,
    signature: sign(null, message(s, event, s.updatedAt), c.secret).toString("base64url"),
  };
}

function authenticate(s: State, event: Event, p: Proof) {
  const signer = event === "activate" || event === "export" ? s.sourceInstanceId : s.targetInstanceId;
  requireState(p.event === event && p.migrationId === s.migrationId && p.generation === s.generation &&
    p.sourceInstanceId === s.sourceInstanceId && p.targetInstanceId === s.targetInstanceId &&
    p.snapshotDigest === s.snapshotDigest && Number.isSafeInteger(p.at) &&
    verify(null, message(s, event, p.at), { key: Buffer.from(signer, "base64url"), type: "spki", format: "der" },
      Buffer.from(p.signature, "base64url")));
}

export function runnable(c: Control): boolean {
  const s = c.state;
  if (!s) return c.standby === false;
  if (s.sourceInstanceId === c.identity) return s.phase === "prepared" || s.phase === "aborted";
  return s.targetInstanceId === c.identity && s.phase === "activated" && !!s.activationReceipt;
}

export type Action =
  | { kind: "prepare"; target: string }
  | { kind: "freeze" | "rollback" | "verify" | "rebind" | "abort" }
  | { kind: "export"; hash: string }
  | { kind: "import"; source: string; proof: Proof; hash: string }
  | { kind: "activating" | "activate" | "finish"; proof: Proof };

// Pure state transition. A failed transition cannot alter the last committed record.
export function transition(control: Control, action: Action, now = Date.now()): { control: Control; output?: Proof } {
  const c = structuredClone(control);
  const prior = c.state;
  if (action.kind === "prepare") {
    requireState(!c.standby && (!prior || prior.sourceInstanceId === c.identity && prior.phase === "aborted"));
    requireState(action.target !== c.identity && /^[\w-]{59}$/.test(action.target));
    c.state = { sourceInstanceId: c.identity, targetInstanceId: action.target, migrationId: crypto.randomUUID(),
      generation: (prior?.generation ?? 0) + 1, updatedAt: now, phase: "prepared" };
    return { control: c };
  }
  if (action.kind === "import") {
    const p = action.proof;
    // A target is provisioned for one import. An aborted generation is a tombstone.
    requireState(c.standby && !prior && action.source !== c.identity && action.hash === p.snapshotDigest);
    c.state = { sourceInstanceId: action.source, targetInstanceId: c.identity, migrationId: p.migrationId,
      generation: p.generation, snapshotDigest: action.hash, phase: "imported", updatedAt: now };
    authenticate(c.state, "export", p);
    return { control: c };
  }
  requireState(prior);
  const s = prior;
  const source = s.sourceInstanceId === c.identity;
  requireState(source || s.targetInstanceId === c.identity);
  function advance(phase: State["phase"]) { s.phase = phase; s.updatedAt = now; }
  const emit = (event: Event) => ({ control: c, output: proof(c, event) });
  switch (action.kind) {
    case "freeze":
      requireState(source && s.phase === "prepared");
      advance("frozen");
      break;
    case "export":
      requireState(source && (s.phase === "frozen" || s.phase === "exported" && s.snapshotDigest === action.hash));
      s.snapshotDigest = action.hash;
      advance("exported");
      return emit("export");
    case "rollback":
      requireState(source && ["prepared", "frozen", "exported"].includes(s.phase));
      advance("aborted");
      break;
    case "verify":
      requireState(!source && s.phase === "imported");
      advance("verified");
      break;
    case "rebind":
      requireState(!source && ["verified", "rebound"].includes(s.phase));
      advance("rebound");
      return emit("rebound");
    case "activating":
      requireState(source && ["exported", "activating"].includes(s.phase));
      authenticate(s, "rebound", action.proof);
      advance("activating");
      return emit("activate");
    case "activate": {
      requireState(!source && ["rebound", "activated"].includes(s.phase));
      authenticate(s, "activate", action.proof);
      if (s.phase !== "activated") {
        advance("activated");
        s.activationReceipt = { targetInstanceId: c.identity, generation: s.generation,
          activatedAt: now, receiptDigest: proof(c, "activated").signature };
      }
      return emit("activated");
    }
    case "abort":
      requireState(!source && ["imported", "verified", "rebound", "aborted"].includes(s.phase));
      if (s.phase !== "aborted") {
        advance("aborted");
        s.abortReceipt = { targetInstanceId: c.identity, generation: s.generation,
          abortedAt: now, receiptDigest: proof(c, "aborted").signature };
      }
      return emit("aborted");
    case "finish": {
      requireState(source && s.phase === "activating");
      const p = action.proof;
      requireState(p.event === "activated" || p.event === "aborted");
      authenticate(s, p.event, p);
      const fields = { targetInstanceId: s.targetInstanceId, generation: s.generation, receiptDigest: p.signature };
      if (p.event === "activated") s.activationReceipt = { ...fields, activatedAt: p.at };
      else s.abortReceipt = { ...fields, abortedAt: p.at };
      advance(p.event);
      break;
    }
  }
  return { control: c };
}
