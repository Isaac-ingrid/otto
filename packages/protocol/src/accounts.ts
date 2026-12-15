// Named Local Agent Account Slots protocol schemas (ADR-0028).
// Credentials, emails, local filesystem paths, and identity fingerprints never cross the wire;
// Steward receives opaque slot metadata and device-code verification challenges only.
import { z } from "zod";

export const ACCOUNT_SLOT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const ACCOUNT_V1_AGENTS = ["codex", "claude-code"] as const;
export type AccountV1Agent = (typeof ACCOUNT_V1_AGENTS)[number];

export const ACCOUNT_LOGIN_TIMEOUT_MS = 15 * 60_000;
export const ACCOUNT_OP_TIMEOUT_MS = 15_000;

export const ALLOWED_DEVICE_AUTH_HOSTS: ReadonlySet<string> = new Set([
  "auth.openai.com",
  "chatgpt.com",
]);

export function isAllowedDeviceAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && ALLOWED_DEVICE_AUTH_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

export function isValidNamedAccountSlot(slot: string): boolean {
  return ACCOUNT_SLOT_RE.test(slot) && slot !== "auto" && slot !== "default";
}

export function isValidConcreteAccountSlot(slot: string): boolean {
  return slot === "default" || isValidNamedAccountSlot(slot);
}

export function isValidProfileAccountSelector(value: string): boolean {
  return value === "auto" || isValidConcreteAccountSlot(value);
}

/** Concrete slot identifier (`"default"` or a named slug; `"auto"` is forbidden). */
export const AccountSlotSchema = z
  .string()
  .trim()
  .regex(ACCOUNT_SLOT_RE)
  .refine(isValidConcreteAccountSlot, {
    message: "Account slot must be 'default' or a lowercase alphanumeric slug (excluding 'auto')",
  });
export type AccountSlot = z.infer<typeof AccountSlotSchema>;

/** Named non-default slot slug (`"default"` and `"auto"` are both forbidden). */
export const NamedAccountSlotSchema = z
  .string()
  .trim()
  .regex(ACCOUNT_SLOT_RE)
  .refine(isValidNamedAccountSlot, {
    message: "Named account slot cannot be 'default' or 'auto'",
  });
export type NamedAccountSlot = z.infer<typeof NamedAccountSlotSchema>;

/** Profile-level selector (`"auto"`, `"default"`, or a named slot slug). */
export const ProfileAccountSelectorSchema = z
  .string()
  .trim()
  .regex(ACCOUNT_SLOT_RE)
  .refine(isValidProfileAccountSelector, {
    message: "Profile account must be 'auto', 'default', or a valid slot slug",
  });
export type ProfileAccountSelector = z.infer<typeof ProfileAccountSelectorSchema>;

export const AgentAccountAuthStatusSchema = z.enum(["ready", "unauthenticated", "unknown"]);
export type AgentAccountAuthStatus = z.infer<typeof AgentAccountAuthStatusSchema>;

/** Opaque per-slot summary advertised in Connector `hello` (tombstoned slots excluded). */
export const AgentAccountSummarySchema = z.strictObject({
  agent: z.string().trim().min(1).max(64),
  slot: AccountSlotSchema,
  managed: z.boolean(),
  enabled: z.boolean(),
  needsSignIn: z.boolean(),
  priority: z.number().int().min(-1000).max(10000),
  authStatus: AgentAccountAuthStatusSchema,
  loginActive: z.boolean().optional(),
});
export type AgentAccountSummary = z.infer<typeof AgentAccountSummarySchema>;

// --- Online-only Account RPC & async login status frames (ADR-0028 Decision 2 / Stage 4) ---

export const AccountOpArgsSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("upsert"),
    agent: z.enum(ACCOUNT_V1_AGENTS),
    slot: AccountSlotSchema,
    enabled: z.boolean().optional(),
    priority: z.number().int().min(-1000).max(10000).optional(),
    force: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("remove"),
    agent: z.enum(ACCOUNT_V1_AGENTS),
    slot: NamedAccountSlotSchema,
    force: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("login_start"),
    agent: z.literal("codex"),
    slot: NamedAccountSlotSchema,
  }),
  z.strictObject({
    action: z.literal("login_cancel"),
    agent: z.literal("codex"),
    slot: NamedAccountSlotSchema,
    loginId: z.string().min(1).max(128).optional(),
  }),
]);
export type AccountOpArgs = z.infer<typeof AccountOpArgsSchema>;

export const AccountOpDataSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("upsert"),
    created: z.boolean(),
    account: AgentAccountSummarySchema,
    accounts: z.array(AgentAccountSummarySchema).max(64),
    autoSelectionNotice: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("remove"),
    removed: z.literal(true),
    accounts: z.array(AgentAccountSummarySchema).max(64),
  }),
  z.strictObject({
    action: z.literal("login_start"),
    loginId: z.string().min(1).max(128),
    verificationUrl: z.string().url().refine(isAllowedDeviceAuthUrl, {
      message: "Device auth verificationUrl must use an allowlisted HTTPS host",
    }),
    userCode: z.string().regex(/^[A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+$/),
    expiresAt: z.number().int().positive(),
    accounts: z.array(AgentAccountSummarySchema).max(64),
  }),
  z.strictObject({
    action: z.literal("login_cancel"),
    cancelled: z.boolean(),
    accounts: z.array(AgentAccountSummarySchema).max(64),
  }),
]);
export type AccountOpData = z.infer<typeof AccountOpDataSchema>;

export const AccountOpErrorCodeSchema = z.enum([
  "unsupported",
  "invalid_slot",
  "not_found",
  "cannot_remove_default",
  "slot_in_use",
  "login_already_active",
  "duplicate_account",
  "device_auth_parse_failed",
  "unsafe_path",
  "busy",
  "io_failed",
]);
export type AccountOpErrorCode = z.infer<typeof AccountOpErrorCodeSchema>;

export const AccountOpMessageSchema = z.strictObject({
  t: z.literal("account_op"),
  id: z.string().min(1).max(128),
  op: AccountOpArgsSchema,
});
export type AccountOpMessage = z.infer<typeof AccountOpMessageSchema>;

export const AccountOpResultMessageSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    t: z.literal("account_op_result"),
    re: z.string().min(1).max(128),
    ok: z.literal(true),
    data: AccountOpDataSchema,
  }),
  z.strictObject({
    t: z.literal("account_op_result"),
    re: z.string().min(1).max(128),
    ok: z.literal(false),
    code: AccountOpErrorCodeSchema,
    message: z.string().max(400).optional(),
  }),
]);
export type AccountOpResultMessage = z.infer<typeof AccountOpResultMessageSchema>;

export type AccountOpResult =
  | { ok: true; data: AccountOpData }
  | { ok: false; code: AccountOpErrorCode; message?: string };

export const AccountLoginOutcomeSchema = z.enum([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
]);
export type AccountLoginOutcome = z.infer<typeof AccountLoginOutcomeSchema>;

export const AccountStatusMessageSchema = z.strictObject({
  t: z.literal("account_status"),
  loginId: z.string().min(1).max(128),
  agent: z.string().trim().min(1).max(64),
  slot: AccountSlotSchema,
  status: AccountLoginOutcomeSchema,
  code: z.string().max(64).optional(),
  message: z.string().max(400).optional(),
  accounts: z.array(AgentAccountSummarySchema).max(64),
});
export type AccountStatusMessage = z.infer<typeof AccountStatusMessageSchema>;
