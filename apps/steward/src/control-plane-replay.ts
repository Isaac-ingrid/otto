// Shared idempotency and identifier helpers for web control-plane mutation handlers.
import type { Ledger } from "./ledger.ts";
import { WorkspaceError } from "./workspace.ts";

export const REQUEST_ID = /^[\w-]{8,128}$/;
export const ENTITY_ID = /^[\w:-]{1,128}$/;

export function checkReplay<T>(ledger: Ledger, key: string, reqSig: string): T | null {
  const previous = ledger.webRequests.get(key);
  if (!previous) return null;
  const parsed = JSON.parse(previous.payload) as { req?: string; res?: T };
  if (parsed.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
  if (previous.status === "done" && parsed.res !== undefined) return parsed.res;
  return null;
}

export function saveReplay(ledger: Ledger, key: string, reqSig: string, res: unknown): void {
  ledger.webRequests.finish(key, JSON.stringify({ req: reqSig, res }));
}
