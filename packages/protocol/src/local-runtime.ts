import { z } from "zod";
import { AccountSlotSchema } from "./accounts.ts";

export interface LocalStewardReleaseManifest {
  version: string;
  platform: "darwin" | "linux" | "win32";
  arch: "arm64" | "x64";
  nodeRange: string;
  protocolCompatibility: string;
  artifactUrl: string;
  byteLength: number;
  sha256: string;
}

/** Pure checks shared with the host contract tests. The pin comes only from the CLI build. */
export function compatibleRelease(pin: LocalStewardReleaseManifest, env: {
  version: string; platform: string; arch: string; node: string; protocol: number;
}) {
  return pin.version === env.version && pin.platform === env.platform && pin.arch === env.arch &&
    pin.nodeRange === ">=24.0.0 <25.0.0" && /^24\.\d+\.\d+$/.test(env.node) &&
    pin.protocolCompatibility === String(env.protocol) &&
    Number.isSafeInteger(pin.byteLength) && pin.byteLength > 0 && pin.byteLength <= 128 * 1024 ** 2 &&
    /^[a-f0-9]{64}$/.test(pin.sha256) && new URL(pin.artifactUrl).protocol === "https:";
}

export async function verifyReleaseBytes(pin: LocalStewardReleaseManifest, bytes: Uint8Array) {
  if (bytes.length !== pin.byteLength) throw new Error("Incomplete local release");
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  if (Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("") !== pin.sha256) {
    throw new Error("Local release integrity failure");
  }
}

export const LOCAL_STATE_DIRECTORY = ".otto-local";

const id = z.string().regex(/^[\w.-]{1,128}$/);
export const DirectReadonlyDelegationSchema = z.strictObject({
  requestId: z.string().regex(/^[\w-]{8,128}$/),
  threadId: z.string().regex(/^[\w-]{1,128}$/).optional(),
  deviceId: id,
  repoId: z.string().min(1).max(256).regex(/^[\x20-\uffff]+$/),
  agent: id,
  slotId: AccountSlotSchema.optional(),
  templateId: z.enum(["inspect_recent_changes", "inspect_repo_status", "custom_readonly"]),
  templateVersion: z.literal(1),
  taskText: z.string().trim().min(1).max(1200).optional(),
  mode: z.literal("readonly"),
}).refine(d => (d.templateId === "custom_readonly") === (d.taskText !== undefined));
export type DirectReadonlyDelegation = z.infer<typeof DirectReadonlyDelegationSchema>;

export interface LocalToCloudMigrationState {
  migrationId: string;
  generation: number;
  phase: "prepared" | "frozen" | "exported" | "imported" | "verified" | "rebound" | "activating" | "activated" | "aborted";
  sourceInstanceId: string;
  targetInstanceId: string;
  snapshotDigest?: string;
  activationReceipt?: { targetInstanceId: string; activatedAt: number; generation: number; receiptDigest: string };
  abortReceipt?: { targetInstanceId: string; abortedAt: number; generation: number; receiptDigest: string };
  updatedAt: number;
}
