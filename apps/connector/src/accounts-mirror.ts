// Config mirroring, credential file inspection, readiness polling, and one-way local
// duplicate-account fingerprinting for Local Agent Account Slots (ADR-0028 Stage 1).
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  ACCOUNT_V1_AGENTS,
  isValidNamedAccountSlot,
  type AccountV1Agent,
  type AgentAccountAuthStatus,
} from "@isaac2ingrid/protocol";
import type { AgentAuthStatus } from "./agent.ts";

export class AccountError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AccountError";
  }
}

export function isSupportedAccountAgent(agent: string): agent is AccountV1Agent {
  return (ACCOUNT_V1_AGENTS as readonly string[]).includes(agent);
}

export function defaultAgentHomeDir(
  agent: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (agent === "codex") {
    const fromEnv = env.CODEX_HOME?.trim();
    return fromEnv ? resolve(fromEnv) : join(homedir(), ".codex");
  }
  if (agent === "claude-code") {
    const fromEnv = env.CLAUDE_CONFIG_DIR?.trim();
    return fromEnv ? resolve(fromEnv) : join(homedir(), ".claude");
  }
  return join(homedir(), `.${agent}`);
}

export function managedAccountsRoot(stateDir: string, agent?: string): string {
  return agent ? join(resolve(stateDir), "accounts", agent) : join(resolve(stateDir), "accounts");
}

export function managedAccountSlotDir(stateDir: string, agent: string, slot: string): string {
  if (!isValidNamedAccountSlot(slot)) {
    throw new AccountError("invalid_slot", `Invalid named account slot '${slot}'`);
  }
  return join(managedAccountsRoot(stateDir, agent), slot);
}

function atomicWriteUtf8(targetPath: string, content: string, mode = 0o600): void {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  renameSync(tmpPath, targetPath);
}

function lstatExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Injects or overrides `cli_auth_credentials_store = "file"` in the TOML root table (before any `[section]`). */
export function enforceCodexFileCredentialsToml(rawToml: string): string {
  const normalized = rawToml.replace(/\r\n/g, "\n");
  const lines = normalized.length > 0 ? normalized.split("\n") : [];
  let firstSectionIdx = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstSectionIdx === -1) firstSectionIdx = lines.length;
  const keyRe = /^\s*cli_auth_credentials_store\s*=/;
  let replacedInRoot = false;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (i < firstSectionIdx && keyRe.test(line)) {
      if (!replacedInRoot) {
        out.push('cli_auth_credentials_store = "file"');
        replacedInRoot = true;
      }
      continue;
    }
    out.push(line);
  }
  if (!replacedInRoot) out.unshift('cli_auth_credentials_store = "file"');
  return `${out.join("\n").trimEnd()}\n`;
}

function linkSharedDirectory(srcDir: string, dstDir: string, platform: NodeJS.Platform): void {
  if (!existsSync(srcDir) || lstatExists(dstDir)) return;
  try {
    if (!statSync(srcDir).isDirectory()) return;
    symlinkSync(srcDir, dstDir, platform === "win32" ? "junction" : "dir");
  } catch {
    // Non-fatal if source disappeared or OS policy blocks link creation.
  }
}

/**
 * Prepares/refreshes a managed account home (`0o700`), mirroring pure user config and linking
 * non-auth shared directories while NEVER copying or linking credentials or session history.
 */
export function mirrorManagedAccountDir(options: {
  stateDir: string;
  agent: AccountV1Agent;
  slot: string;
  slotDir?: string;
  sourceHome?: string;
  platform?: NodeJS.Platform;
  warn?: (message: string) => void;
}): { slotDir: string; warnings: string[] } {
  const platform = options.platform ?? process.platform;
  const slotDir = options.slotDir
    ? resolve(options.slotDir)
    : managedAccountSlotDir(options.stateDir, options.agent, options.slot);
  const sourceHome = options.sourceHome ? resolve(options.sourceHome) : defaultAgentHomeDir(options.agent);
  const warnings: string[] = [];
  const emitWarn = (msg: string) => {
    warnings.push(msg);
    options.warn?.(msg);
  };

  mkdirSync(slotDir, { recursive: true, mode: 0o700 });
  try { chmodSync(slotDir, 0o700); } catch { /* best-effort on win32 */ }

  if (options.agent === "codex") {
    const srcConfig = join(sourceHome, "config.toml");
    const dstConfig = join(slotDir, "config.toml");
    let sourceToml: string | null = null;
    if (existsSync(srcConfig)) {
      try {
        const raw = readFileSync(srcConfig, "utf8");
        if (raw.trim().length === 0) emitWarn(`source Codex config '${srcConfig}' is empty; keeping previous mirror`);
        else sourceToml = raw;
      } catch (err) {
        emitWarn(`could not read source Codex config '${srcConfig}': ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (sourceToml !== null) {
      atomicWriteUtf8(dstConfig, enforceCodexFileCredentialsToml(sourceToml));
    } else if (existsSync(dstConfig)) {
      try {
        atomicWriteUtf8(dstConfig, enforceCodexFileCredentialsToml(readFileSync(dstConfig, "utf8")));
      } catch {
        atomicWriteUtf8(dstConfig, 'cli_auth_credentials_store = "file"\n');
      }
    } else {
      atomicWriteUtf8(dstConfig, 'cli_auth_credentials_store = "file"\n');
    }
    const srcAgentsMd = join(sourceHome, "AGENTS.md");
    if (existsSync(srcAgentsMd)) {
      try {
        const rawMd = readFileSync(srcAgentsMd, "utf8");
        if (rawMd.trim().length > 0) atomicWriteUtf8(join(slotDir, "AGENTS.md"), rawMd);
      } catch { /* keep existing */ }
    }
    for (const shared of ["skills", "hooks", "prompts"]) {
      linkSharedDirectory(join(sourceHome, shared), join(slotDir, shared), platform);
    }
  } else if (options.agent === "claude-code") {
    const srcSettings = join(sourceHome, "settings.json");
    const dstSettings = join(slotDir, "settings.json");
    if (existsSync(srcSettings)) {
      try {
        const raw = readFileSync(srcSettings, "utf8");
        if (raw.trim().length === 0) emitWarn(`source Claude settings '${srcSettings}' is empty; keeping previous mirror`);
        else { JSON.parse(raw); atomicWriteUtf8(dstSettings, raw); }
      } catch (err) {
        emitWarn(`could not mirror Claude settings '${srcSettings}': ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const srcClaudeMd = join(sourceHome, "CLAUDE.md");
    const dstClaudeMd = join(slotDir, "CLAUDE.md");
    if (existsSync(srcClaudeMd)) {
      const importLine = `@${srcClaudeMd.replace(/\\/g, "/")}\n`;
      try {
        if (!existsSync(dstClaudeMd) || readFileSync(dstClaudeMd, "utf8").startsWith("@")) {
          atomicWriteUtf8(dstClaudeMd, importLine);
        }
      } catch (err) {
        emitWarn(`could not mirror Claude CLAUDE.md '${dstClaudeMd}': ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const shared of ["commands", "agents", "hooks", "skills"]) {
      linkSharedDirectory(join(sourceHome, shared), join(slotDir, shared), platform);
    }
  }
  return { slotDir, warnings };
}

function decodeJwtClaims(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const nonEmptyStr = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const hashIdentity = (agent: string, seed: string): string =>
  createHash("sha256").update(`otto-account-id:v1:${agent}:${seed}`, "utf8").digest("hex");

export interface CredentialInspection {
  authStatus: AgentAccountAuthStatus;
  authMode: string | null;
  identityHash: string | null;
}

/** Low-cost local credential file check + one-way local identity fingerprint (never exported off-box). */
export function inspectAccountCredentials(
  agent: string,
  dirPath: string,
  opts?: { fallbackCliProbe?: () => AgentAuthStatus },
): CredentialInspection {
  if (agent === "codex") {
    const authPath = join(dirPath, "auth.json");
    if (!existsSync(authPath)) {
      return { authStatus: opts?.fallbackCliProbe?.() ?? "unauthenticated", authMode: null, identityHash: null };
    }
    try {
      const raw = readFileSync(authPath, "utf8");
      if (!raw.trim()) return { authStatus: "unauthenticated", authMode: null, identityHash: null };
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { authStatus: "unauthenticated", authMode: null, identityHash: null };
      }
      const tokens = typeof parsed.tokens === "object" && parsed.tokens !== null ? (parsed.tokens as Record<string, unknown>) : null;
      const apiKey = nonEmptyStr(parsed.OPENAI_API_KEY) ?? nonEmptyStr(parsed.api_key);
      const idToken = nonEmptyStr(tokens?.id_token) ?? nonEmptyStr(parsed.id_token);
      const accessToken = nonEmptyStr(tokens?.access_token) ?? nonEmptyStr(parsed.access_token);
      const refreshToken = nonEmptyStr(tokens?.refresh_token) ?? nonEmptyStr(parsed.refresh_token);
      const directToken = nonEmptyStr(parsed.token);
      const claims = decodeJwtClaims(idToken) ?? decodeJwtClaims(accessToken);
      const oaiAuth =
        claims && typeof claims["https://api.openai.com/auth"] === "object" && claims["https://api.openai.com/auth"] !== null
          ? (claims["https://api.openai.com/auth"] as Record<string, unknown>)
          : null;
      const accountId =
        nonEmptyStr(tokens?.account_id) ?? nonEmptyStr(parsed.account_id) ?? nonEmptyStr(oaiAuth?.chatgpt_account_id) ?? nonEmptyStr(claims?.chatgpt_account_id);
      const subject =
        nonEmptyStr(parsed.user_id) ?? nonEmptyStr(parsed.sub) ?? nonEmptyStr(parsed.email) ?? nonEmptyStr(oaiAuth?.user_id) ?? nonEmptyStr(claims?.sub) ?? nonEmptyStr(claims?.email);
      if (!apiKey && !idToken && !accessToken && !refreshToken && !directToken && !accountId && !subject) {
        return { authStatus: "unauthenticated", authMode: null, identityHash: null };
      }
      const authMode = apiKey && !idToken && !accessToken && !refreshToken ? "api_key" : (nonEmptyStr(parsed.auth_mode) ?? "chatgpt");
      const seed =
        accountId || subject ? `acct:${accountId ?? ""}|sub:${subject ?? ""}` : apiKey ? `apikey:${apiKey}` : `tok:${refreshToken ?? idToken ?? accessToken ?? directToken ?? raw.trim()}`;
      return { authStatus: "ready", authMode, identityHash: hashIdentity("codex", seed) };
    } catch {
      return { authStatus: "unauthenticated", authMode: null, identityHash: null };
    }
  }
  if (agent === "claude-code") {
    for (const name of [".credentials.json", "auth.json", ".claude.json"]) {
      const p = join(dirPath, name);
      if (!existsSync(p)) continue;
      try {
        const raw = readFileSync(p, "utf8");
        if (!raw.trim()) continue;
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
        const oauth = typeof parsed.claudeAiOauth === "object" && parsed.claudeAiOauth !== null ? (parsed.claudeAiOauth as Record<string, unknown>) : null;
        const acct = typeof parsed.oauthAccount === "object" && parsed.oauthAccount !== null ? (parsed.oauthAccount as Record<string, unknown>) : null;
        const apiKey = nonEmptyStr(parsed.primaryApiKey) ?? nonEmptyStr(parsed.apiKey) ?? nonEmptyStr(parsed.anthropicApiKey);
        const accessToken = nonEmptyStr(oauth?.accessToken) ?? nonEmptyStr(parsed.accessToken) ?? nonEmptyStr(parsed.token);
        const refreshToken = nonEmptyStr(oauth?.refreshToken) ?? nonEmptyStr(parsed.refreshToken);
        const accountUuid = nonEmptyStr(acct?.accountUuid) ?? nonEmptyStr(parsed.accountUuid) ?? nonEmptyStr(parsed.account_id);
        const email = nonEmptyStr(acct?.emailAddress) ?? nonEmptyStr(parsed.email);
        if (!apiKey && !accessToken && !refreshToken && !accountUuid && !email) continue;
        const authMode = apiKey && !accessToken && !refreshToken ? "api_key" : "oauth";
        const seed = accountUuid || email ? `acct:${accountUuid ?? ""}|email:${email ?? ""}` : apiKey ? `apikey:${apiKey}` : `tok:${refreshToken ?? accessToken ?? ""}`;
        return { authStatus: "ready", authMode, identityHash: hashIdentity("claude-code", seed) };
      } catch {
        continue;
      }
    }
    return { authStatus: opts?.fallbackCliProbe?.() ?? "unauthenticated", authMode: null, identityHash: null };
  }
  return { authStatus: opts?.fallbackCliProbe?.() ?? "unknown", authMode: null, identityHash: null };
}

/** Short readiness poll (<= 1,500 ms, 25 ms step) avoiding mid-write credential reads on managed slots. */
export async function waitForAccountCredentialReady(agent: string, dirPath: string, maxWaitMs = 1_500, intervalMs = 25): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  for (;;) {
    if (inspectAccountCredentials(agent, dirPath).authStatus === "ready") return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
