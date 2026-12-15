// Config mirroring, credential file inspection, readiness backoff, and one-way local
// duplicate-account fingerprinting for Local Agent Account Slots (ADR-0028 Stage 1).
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  ACCOUNT_V1_AGENTS,
  isValidNamedAccountSlot,
  type AccountV1Agent,
  type AgentAccountAuthStatus,
} from "@isaac2ingrid/protocol";
import { AdapterError, type AgentAuthStatus } from "./agent.ts";

export class AccountError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AccountError";
  }
}

export const isSupportedAccountAgent = (agent: string): agent is AccountV1Agent =>
  (ACCOUNT_V1_AGENTS as readonly string[]).includes(agent);

/** Normalizes `"default"` / empty / nullish slot values to `null` (implicit system home). */
export const normalizeAccountSlot = (slot: string | null | undefined): string | null =>
  slot && slot !== "default" ? slot : null;

export function defaultAgentHomeDir(agent: string, env: Record<string, string | undefined> = process.env): string {
  if (agent === "codex") return env.CODEX_HOME?.trim() ? resolve(env.CODEX_HOME.trim()) : join(homedir(), ".codex");
  if (agent === "claude-code") return env.CLAUDE_CONFIG_DIR?.trim() ? resolve(env.CLAUDE_CONFIG_DIR.trim()) : join(homedir(), ".claude");
  return join(homedir(), `.${agent}`);
}

export const managedAccountsRoot = (stateDir: string, agent?: string): string =>
  agent ? join(resolve(stateDir), "accounts", agent) : join(resolve(stateDir), "accounts");

export function managedAccountSlotDir(stateDir: string, agent: string, slot: string): string {
  if (!isValidNamedAccountSlot(slot)) throw new AccountError("invalid_slot", `Invalid named account slot '${slot}'`);
  return join(managedAccountsRoot(stateDir, agent), slot);
}

const MAX_STAT_CACHE_ENTRIES = 256;
const RACY_CLEAN_WINDOW_MS = 2_000;
const mirrorFileCache = new Map<string, string>();
const credInspectCache = new Map<string, { stamp: string; result: CredentialInspection | null }>();

function statFileStamp(filePath: string): { stamp: string; mtimeMs: number } | null {
  try {
    const st = statSync(filePath);
    return st.isFile() ? { stamp: `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V): void {
  if (!cache.has(key) && cache.size >= MAX_STAT_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function pathWithinDir(candidatePath: string, rootDir: string): boolean {
  const normCandidate = resolve(candidatePath);
  const normRoot = resolve(rootDir);
  if (process.platform === "win32") {
    const c = normCandidate.toLowerCase();
    const r = normRoot.toLowerCase();
    return c === r || c.startsWith(`${r}${sep}`);
  }
  return normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${sep}`);
}

/** Evicts stat-cache entries tied to `dirPath` (used on slot removal / recreation). */
export function invalidateAccountDirCaches(dirPath: string): void {
  for (const key of [...mirrorFileCache.keys()]) {
    const [srcPath, dstPath] = key.split("\0");
    if ((srcPath && pathWithinDir(srcPath, dirPath)) || (dstPath && pathWithinDir(dstPath, dirPath))) {
      mirrorFileCache.delete(key);
    }
  }
  for (const key of [...credInspectCache.keys()]) {
    const colon = key.indexOf(":");
    const filePath = colon >= 0 ? key.slice(colon + 1) : key;
    if (pathWithinDir(filePath, dirPath)) credInspectCache.delete(key);
  }
}

function atomicWriteUtf8(targetPath: string, content: string, mode = 0o600): void {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  renameSync(tmpPath, targetPath);
}

function writeIfChanged(dstPath: string, nextContent: string, dstExists: boolean, existingDst?: string | null): { stamp: string; mtimeMs: number } | null {
  const prev = existingDst !== undefined ? existingDst : (dstExists ? (() => { try { return readFileSync(dstPath, "utf8"); } catch { return null; } })() : null);
  if (dstExists && prev === nextContent) return statFileStamp(dstPath);
  atomicWriteUtf8(dstPath, nextContent);
  return statFileStamp(dstPath);
}

function ensurePrivateDir(dirPath: string): void {
  try {
    const st = statSync(dirPath);
    if (st.isDirectory()) {
      if (process.platform !== "win32" && (st.mode & 0o777) !== 0o700) {
        try { chmodSync(dirPath, 0o700); } catch { /* best-effort */ }
      }
      return;
    }
  } catch { /* create below */ }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try { chmodSync(dirPath, 0o700); } catch { /* best-effort on win32 */ }
}

/** Injects or overrides `cli_auth_credentials_store = "file"` in the TOML root table (before any `[section]`). */
export function enforceCodexFileCredentialsToml(rawToml: string): string {
  const lines = rawToml.length > 0 ? rawToml.replace(/\r\n/g, "\n").split("\n") : [];
  let firstSectionIdx = lines.findIndex((line) => /^\s*\[/.test(line));
  if (firstSectionIdx === -1) firstSectionIdx = lines.length;
  const keyRe = /^\s*cli_auth_credentials_store\s*=/;
  let replaced = false;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i < firstSectionIdx && keyRe.test(lines[i]!)) {
      if (!replaced) { out.push('cli_auth_credentials_store = "file"'); replaced = true; }
      continue;
    }
    out.push(lines[i]!);
  }
  if (!replaced) out.unshift('cli_auth_credentials_store = "file"');
  return `${out.join("\n").trimEnd()}\n`;
}

function linkSharedDirectory(srcDir: string, dstDir: string, platform: NodeJS.Platform): void {
  try { lstatSync(dstDir); return; } catch { /* dst absent */ }
  try {
    if (statSync(srcDir).isDirectory()) symlinkSync(srcDir, dstDir, platform === "win32" ? "junction" : "dir");
  } catch { /* non-fatal if source absent or OS blocks link */ }
}

function mirrorFileIfValid(options: {
  srcPath: string;
  dstPath: string;
  now: number;
  buildContent?: () => string;
  transform?: (raw: string) => string;
  canOverwrite?: (existingDst: string | null) => boolean;
  onEmpty?: () => void;
  onError?: (err: unknown) => void;
}): boolean {
  const { srcPath, dstPath, now } = options;
  const cacheKey = `${srcPath}\0${dstPath}`;
  const srcSt = statFileStamp(srcPath);
  if (!srcSt) { mirrorFileCache.delete(cacheKey); return false; }
  const dstSt = statFileStamp(dstPath);
  if (dstSt && now - srcSt.mtimeMs >= RACY_CLEAN_WINDOW_MS && now - dstSt.mtimeMs >= RACY_CLEAN_WINDOW_MS && mirrorFileCache.get(cacheKey) === `${srcSt.stamp}|${dstSt.stamp}`) {
    return true;
  }
  try {
    let nextContent: string;
    if (options.buildContent) {
      nextContent = options.buildContent();
    } else {
      const raw = readFileSync(srcPath, "utf8");
      if (raw.trim().length === 0) { mirrorFileCache.delete(cacheKey); options.onEmpty?.(); return false; }
      nextContent = options.transform ? options.transform(raw) : raw;
    }
    const existingDst = dstSt ? readFileSync(dstPath, "utf8") : null;
    if (options.canOverwrite && !options.canOverwrite(existingDst)) return true;
    const updatedDst = writeIfChanged(dstPath, nextContent, dstSt !== null, existingDst);
    if (updatedDst && now - srcSt.mtimeMs >= RACY_CLEAN_WINDOW_MS && now - updatedDst.mtimeMs >= RACY_CLEAN_WINDOW_MS) {
      setBoundedCache(mirrorFileCache, cacheKey, `${srcSt.stamp}|${updatedDst.stamp}`);
    } else {
      mirrorFileCache.delete(cacheKey);
    }
    return true;
  } catch (err) {
    mirrorFileCache.delete(cacheKey);
    options.onError?.(err);
    return false;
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
  const slotDir = options.slotDir ? resolve(options.slotDir) : managedAccountSlotDir(options.stateDir, options.agent, options.slot);
  const sourceHome = options.sourceHome ? resolve(options.sourceHome) : defaultAgentHomeDir(options.agent);
  const warnings: string[] = [];
  const emitWarn = (msg: string) => { warnings.push(msg); options.warn?.(msg); };
  const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));
  const now = Date.now();
  ensurePrivateDir(slotDir);

  if (options.agent === "codex") {
    const srcConfig = join(sourceHome, "config.toml");
    const dstConfig = join(slotDir, "config.toml");
    if (!mirrorFileIfValid({
      srcPath: srcConfig, dstPath: dstConfig, now, transform: enforceCodexFileCredentialsToml,
      onEmpty: () => emitWarn(`source Codex config '${srcConfig}' is empty; keeping previous mirror`),
      onError: (err) => emitWarn(`could not read source Codex config '${srcConfig}': ${errMsg(err)}`),
    })) {
      const dstSt = statFileStamp(dstConfig);
      let existing: string | null = null;
      try { if (dstSt) existing = readFileSync(dstConfig, "utf8"); } catch { existing = null; }
      writeIfChanged(dstConfig, existing !== null ? enforceCodexFileCredentialsToml(existing) : 'cli_auth_credentials_store = "file"\n', dstSt !== null, existing);
    }
    mirrorFileIfValid({ srcPath: join(sourceHome, "AGENTS.md"), dstPath: join(slotDir, "AGENTS.md"), now });
    for (const shared of ["skills", "hooks", "prompts"]) linkSharedDirectory(join(sourceHome, shared), join(slotDir, shared), platform);
  } else if (options.agent === "claude-code") {
    const srcSettings = join(sourceHome, "settings.json");
    mirrorFileIfValid({
      srcPath: srcSettings, dstPath: join(slotDir, "settings.json"), now,
      transform: (raw) => { JSON.parse(raw); return raw; },
      onEmpty: () => emitWarn(`source Claude settings '${srcSettings}' is empty; keeping previous mirror`),
      onError: (err) => emitWarn(`could not mirror Claude settings '${srcSettings}': ${errMsg(err)}`),
    });
    const srcClaudeMd = join(sourceHome, "CLAUDE.md");
    const dstClaudeMd = join(slotDir, "CLAUDE.md");
    mirrorFileIfValid({
      srcPath: srcClaudeMd, dstPath: dstClaudeMd, now,
      buildContent: () => `@${srcClaudeMd.replace(/\\/g, "/")}\n`,
      canOverwrite: (existing) => existing === null || existing.startsWith("@"),
      onError: (err) => emitWarn(`could not mirror Claude CLAUDE.md '${dstClaudeMd}': ${errMsg(err)}`),
    });
    for (const shared of ["commands", "agents", "hooks", "skills"]) linkSharedDirectory(join(sourceHome, shared), join(slotDir, shared), platform);
  }
  return { slotDir, warnings };
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const nonEmptyStr = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const hashIdentity = (agent: string, seed: string): string =>
  createHash("sha256").update(`otto-account-id:v1:${agent}:${seed}`, "utf8").digest("hex");

function decodeJwtClaims(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try { return asRecord(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))); } catch { return null; }
}

function readJsonObject(filePath: string): { raw: string; data: Record<string, unknown> } | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const data = raw.trim() ? asRecord(JSON.parse(raw)) : null;
    return data ? { raw, data } : null;
  } catch { return null; }
}

export interface CredentialInspection {
  authStatus: AgentAccountAuthStatus;
  authMode: string | null;
  identityHash: string | null;
}

const UNAUTHENTICATED: CredentialInspection = { authStatus: "unauthenticated", authMode: null, identityHash: null };

function inspectCachedFile(
  cacheKey: string,
  filePath: string,
  noCache: boolean,
  parse: (loaded: { raw: string; data: Record<string, unknown> }) => CredentialInspection | null,
): { exists: boolean; result: CredentialInspection | null } {
  const readStartNow = Date.now();
  const st = statFileStamp(filePath);
  if (!st) { credInspectCache.delete(cacheKey); return { exists: false, result: null }; }
  const cacheable = readStartNow - st.mtimeMs >= RACY_CLEAN_WINDOW_MS;
  if (!noCache && cacheable) {
    const cached = credInspectCache.get(cacheKey);
    if (cached && cached.stamp === st.stamp) return { exists: true, result: cached.result };
  }
  const loaded = readJsonObject(filePath);
  const result = loaded ? parse(loaded) : null;
  if (cacheable) {
    setBoundedCache(credInspectCache, cacheKey, { stamp: st.stamp, result });
  } else {
    credInspectCache.delete(cacheKey);
  }
  return { exists: true, result };
}

/** Low-cost local credential file check + one-way local identity fingerprint (never exported off-box). */
export function inspectAccountCredentials(
  agent: string,
  dirPath: string,
  opts?: { fallbackCliProbe?: () => AgentAuthStatus; noCache?: boolean },
): CredentialInspection {
  const noCache = opts?.noCache === true;
  if (agent === "codex") {
    const authPath = join(dirPath, "auth.json");
    const inspected = inspectCachedFile(`codex:${authPath}`, authPath, noCache, ({ raw, data }) => {
      const tokens = asRecord(data.tokens);
      const apiKey = nonEmptyStr(data.OPENAI_API_KEY) ?? nonEmptyStr(data.api_key);
      const idToken = nonEmptyStr(tokens?.id_token) ?? nonEmptyStr(data.id_token);
      const accessToken = nonEmptyStr(tokens?.access_token) ?? nonEmptyStr(data.access_token);
      const refreshToken = nonEmptyStr(tokens?.refresh_token) ?? nonEmptyStr(data.refresh_token);
      const directToken = nonEmptyStr(data.token);
      const claims = decodeJwtClaims(idToken) ?? decodeJwtClaims(accessToken);
      const oaiAuth = asRecord(claims?.["https://api.openai.com/auth"]);
      const accountId = nonEmptyStr(tokens?.account_id) ?? nonEmptyStr(data.account_id) ?? nonEmptyStr(oaiAuth?.chatgpt_account_id) ?? nonEmptyStr(claims?.chatgpt_account_id);
      const subject = nonEmptyStr(data.user_id) ?? nonEmptyStr(data.sub) ?? nonEmptyStr(data.email) ?? nonEmptyStr(oaiAuth?.user_id) ?? nonEmptyStr(claims?.sub) ?? nonEmptyStr(claims?.email);
      if (!apiKey && !idToken && !accessToken && !refreshToken && !directToken && !accountId && !subject) return null;
      const authMode = apiKey && !idToken && !accessToken && !refreshToken ? "api_key" : (nonEmptyStr(data.auth_mode) ?? "chatgpt");
      const seed = accountId || subject ? `acct:${accountId ?? ""}|sub:${subject ?? ""}` : apiKey ? `apikey:${apiKey}` : `tok:${refreshToken ?? idToken ?? accessToken ?? directToken ?? raw.trim()}`;
      return { authStatus: "ready", authMode, identityHash: hashIdentity("codex", seed) };
    });
    if (!inspected.exists) return { authStatus: opts?.fallbackCliProbe?.() ?? "unauthenticated", authMode: null, identityHash: null };
    return inspected.result ?? UNAUTHENTICATED;
  }
  if (agent === "claude-code") {
    for (const name of [".credentials.json", "auth.json", ".claude.json"]) {
      const p = join(dirPath, name);
      const inspected = inspectCachedFile(`claude-code:${p}`, p, noCache, ({ data }) => {
        const oauth = asRecord(data.claudeAiOauth);
        const acct = asRecord(data.oauthAccount);
        const apiKey = nonEmptyStr(data.primaryApiKey) ?? nonEmptyStr(data.apiKey) ?? nonEmptyStr(data.anthropicApiKey);
        const accessToken = nonEmptyStr(oauth?.accessToken) ?? nonEmptyStr(data.accessToken) ?? nonEmptyStr(data.token);
        const refreshToken = nonEmptyStr(oauth?.refreshToken) ?? nonEmptyStr(data.refreshToken);
        const accountUuid = nonEmptyStr(acct?.accountUuid) ?? nonEmptyStr(data.accountUuid) ?? nonEmptyStr(data.account_id);
        const email = nonEmptyStr(acct?.emailAddress) ?? nonEmptyStr(data.email);
        if (!apiKey && !accessToken && !refreshToken && !accountUuid && !email) return null;
        const authMode = apiKey && !accessToken && !refreshToken ? "api_key" : "oauth";
        const seed = accountUuid || email ? `acct:${accountUuid ?? ""}|email:${email ?? ""}` : apiKey ? `apikey:${apiKey}` : `tok:${refreshToken ?? accessToken ?? ""}`;
        return { authStatus: "ready", authMode, identityHash: hashIdentity("claude-code", seed) };
      });
      if (inspected.result) return inspected.result;
    }
    return { authStatus: opts?.fallbackCliProbe?.() ?? "unauthenticated", authMode: null, identityHash: null };
  }
  return { authStatus: opts?.fallbackCliProbe?.() ?? "unknown", authMode: null, identityHash: null };
}

/** Short readiness wait (<= 1,500 ms, exponential backoff 25..400 ms) avoiding mid-write credential reads. */
export async function waitForAccountCredentialReady(agent: string, dirPath: string, maxWaitMs = 1_500, initialIntervalMs = 25): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  let delay = Math.max(1, initialIntervalMs);
  for (;;) {
    if (inspectAccountCredentials(agent, dirPath, { noCache: true }).authStatus === "ready") return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise((r) => setTimeout(r, Math.min(delay, remaining)));
    delay = Math.min(delay * 2, 400);
  }
}

/** Shared adapter pre-launch gate for managed slots (fails closed with `account_missing`). */
export async function ensureManagedAccountReady(
  agent: AccountV1Agent,
  spec: { account?: string; accountDir?: string; managedAccount?: boolean },
): Promise<void> {
  if (!spec.accountDir || !spec.managedAccount) return;
  if (!(await waitForAccountCredentialReady(agent, spec.accountDir))) {
    const label = agent === "codex" ? "Codex" : "Claude Code";
    throw new AdapterError("account_missing", `Credentials in managed ${label} slot '${spec.account ?? "managed"}' are missing or not ready`);
  }
}
