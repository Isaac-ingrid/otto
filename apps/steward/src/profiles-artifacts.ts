// Stage 1 (Migration 054): Agent Role Profiles (`sh_agent_profile`) & Cloud Artifacts (`sh_artifact`).
//
// - `profiles`: Natural-language `notes`-guided role profiles (`architect`, `builder`,
//   `verifier`, `advisor`, `general`), hard `readonly` lock for review/research roles,
//   automatic `fallbackProfiles` walk on quota cooldown / offline / unauthenticated CLI, and
//   idempotent default profile seeding from paired machines.
// - `artifacts`: Bounded cloud storage for `blueprint` (<= 64 KB) and cross-machine `patch`
//   (<= 256 KB Unified Diff + `baseSha` + SHA-256), automatic blueprint capture from completed
//   readonly architect/research reports, and 14-day archived patch pruning.
import { createHash } from "node:crypto";
import {
  acceptsAgentModel,
  agentModelCatalogFor,
  AgentProfileSchema,
  ARTIFACT_BLUEPRINT_MAX_BYTES,
  ARTIFACT_HTML_MAX_BYTES,
  ARTIFACT_PATCH_MAX_BYTES,
  FANOUT_FINDINGS_ARTIFACT_MAX_BYTES,
  parseFanoutFindings,
  READONLY_LOCKED_ROLE_KINDS,
  truncateUtf8,
  ulid,
  type AgentAccountSummary,
  type AgentModelCatalog,
  type AgentProfile,
  type AgentProfileRoleKind,
  type ArtifactFileSummary,
  type ArtifactKind,
  type ArtifactRecord,
  type FanoutFinding,
  type ReasoningEffort,
} from "@isaac2ingrid/protocol";
import { pickAccountSlot, type AccountSlotMachineLike } from "./account-slots.ts";
import {
  createHtmlArtifactsStore,
  type ArtifactAssetMeta,
  type StoredArtifactAsset,
} from "./html-artifacts-store.ts";
import type { SqlExecutor } from "./schema.ts";

export type { ArtifactAssetMeta, StoredArtifactAsset };

export interface ProfileMachineView {
  deviceId: string;
  name: string;
  online: boolean;
  agents: string[];
  agentCapabilities?: Record<string, Record<string, boolean>>;
  agentAuthStatus?: Record<string, string>;
  accounts?: AgentAccountSummary[];
  modelCatalogs?: Record<string, AgentModelCatalog>;
  maxWorkers: number;
}

export interface ProfileRepoView {
  repoId: string;
  deviceId: string;
  repoName?: string;
}

export interface FallbackHop {
  fromProfileId: string;
  toProfileId: string;
  reason: string;
}

export type ProfileResolutionFailureCode =
  | "profile_not_found"
  | "profile_disabled"
  | "profile_machine_mismatch"
  | "profile_readonly_locked"
  | "model_not_accepted"
  | "agent_unavailable"
  | "no_alternate_slot";

export type ProfileResolution =
  | {
      ok: true;
      requestedProfileId: string;
      profile: AgentProfile;
      deviceId: string;
      machineName: string;
      repoId: string;
      online: boolean;
      /** ADR-0021: true only when every healthy machine in the chain was unavailable and the fallback landed on a draining machine. */
      draining?: boolean;
      agent: string;
      account: string | null;
      model: string | null;
      reasoningEffort: ReasoningEffort | null;
      mode: "write" | "readonly";
      readonlyLocked: boolean;
      fallbackTrail: FallbackHop[];
    }
  | {
      ok: false;
      code?: ProfileResolutionFailureCode;
      reason: string;
    };

export interface StewardArtifactRecord extends ArtifactRecord {
  metadata?: Record<string, unknown> | null;
}

export interface StoredArtifact extends StewardArtifactRecord {
  content: string;
}

export interface StoreArtifactInput {
  artifactId?: string;
  threadId: string;
  workerId?: string | null;
  kind: ArtifactKind;
  baseSha?: string | null;
  headSha?: string | null;
  summary: string;
  files?: ArtifactFileSummary[];
  metadata?: Record<string, unknown> | null;
  content: string;
}

/** Shared high-risk credential rules consumed by both `redactSensitiveText()` and ADR-0019 share scanning (Review S16). */
export const SHARED_HIGH_RISK_CREDENTIAL_RULES: ReadonlyArray<{
  category: "pem_private_key" | "provider_token" | "auth_header" | "url_credentials";
  re: RegExp;
  label: string;
  preserveGroup1?: boolean;
}> = [
  {
    category: "pem_private_key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    label: "[REDACTED_PRIVATE_KEY]",
  },
  {
    category: "provider_token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    label: "[REDACTED_GH_TOKEN]",
  },
  {
    category: "provider_token",
    re: /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,})\b/g,
    label: "[REDACTED_API_KEY]",
  },
  {
    category: "provider_token",
    re: /\b(AIza[0-9A-Za-z_-]{30,})\b/g,
    label: "[REDACTED_GOOGLE_KEY]",
  },
  {
    category: "provider_token",
    re: /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
    label: "[REDACTED_AWS_KEY]",
  },
  {
    category: "provider_token",
    re: /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    label: "[REDACTED_SLACK_TOKEN]",
  },
  {
    category: "provider_token",
    re: /\botk_tok_[0-9A-HJKMNP-TV-Z]{26}\.[0-9a-f]{64}\b/g,
    label: "[REDACTED_OTTO_TOKEN]",
  },
  {
    category: "provider_token",
    re: /\b(?:sh1|fb1)_[A-Za-z0-9_-]{43}\b/g,
    label: "[REDACTED_SHARE_TOKEN]",
  },
  {
    category: "provider_token",
    re: /\bws1\.[0-9a-f]{64}\.[0-9a-f]{64}\b/g,
    label: "[REDACTED_SESSION]",
  },
  {
    category: "auth_header",
    re: /\b(Authorization["']?\s*:\s*["']?(?:Bearer|Basic|Token)\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
    label: "[REDACTED]",
    preserveGroup1: true,
  },
  {
    category: "auth_header",
    re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/g,
    label: "[REDACTED]",
    preserveGroup1: true,
  },
  {
    category: "auth_header",
    re: /\b((?:Set-)?Cookie["']?\s*:\s*["']?)[^\r\n"']{12,}/gi,
    label: "[REDACTED]",
    preserveGroup1: true,
  },
  {
    category: "url_credentials",
    re: /((?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|s?ftp|wss?):\/\/)[^\s/@"'<>\\,{}[\]:]*:[^\s/@"'<>\\,{}[\]]+@/gi,
    label: "[REDACTED]@",
    preserveGroup1: true,
  },
];

export const SENSITIVE_TEXT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  ...SHARED_HIGH_RISK_CREDENTIAL_RULES.map(
    (rule): readonly [RegExp, string] => [rule.re, rule.preserveGroup1 ? `$1${rule.label}` : rule.label],
  ),
  [/https?:\/\/[^/\s"'<>)\]]+\/link\/wl1\.[^\s"'<>)\]\u3000-\u303F\uFF00-\uFFEF]+/gi, "/link/[REDACTED]"],
  [/\/link\/wl1\.[^\s"'<>)\]\u3000-\u303F\uFF00-\uFFEF]+/g, "/link/[REDACTED]"],
  [/\bwl1\.(?:home|[tr]\/[\w-]+)\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}\b/gi, "[REDACTED_LOGIN_LINK]"],
  [/(\botto\s+connect\s+https?:\/\/\S+\s+)[A-Za-z0-9_-]{6,64}/gi, "$1[REDACTED_PAIRING_CODE]"],
];

const SENSITIVE_OBJECT_KEY_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|bearer[-_]?token|server[-_]?key|secret(?:[-_]?key)?|password|passwd|pairing[-_]?code)$/i;

export function redactSensitiveText(raw: string): string {
  let out = raw;
  for (const [re, replacement] of SENSITIVE_TEXT_PATTERNS) {
    out = out.replace(re, (...args) => {
      if (replacement.startsWith("$1")) {
        return `${String(args[1] ?? "")}${replacement.slice(2)}`;
      }
      return replacement;
    });
  }
  return out;
}

/** Cuts a string to at most `maxCodeUnits` UTF-16 code units without splitting a surrogate pair. */
export function clampUtf16Prefix(text: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return "";
  if (text.length <= maxCodeUnits) return text;
  let end = maxCodeUnits;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** Recursively redacts strings and sensitive keys in plain JSON-like values without corrupting JSON syntax. */
export function redactSensitiveData(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") return redactSensitiveText(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    const cleanKey = redactSensitiveText(rawKey);
    if (SENSITIVE_OBJECT_KEY_RE.test(cleanKey) && typeof rawVal === "string") {
      out[cleanKey] = "[REDACTED]";
    } else {
      out[cleanKey] = redactSensitiveData(rawVal, depth + 1);
    }
  }
  return out;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function truncateUtf8ToBytes(text: string, maxBytes: number, suffix = "\n…[已按容量上限截断]"): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const suffixBytes = utf8ByteLength(suffix);
  const target = Math.max(0, maxBytes - suffixBytes);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= target) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo)}${suffix}`;
}

function parseJsonOr<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function viewProfileRow(r: Record<string, unknown>): AgentProfile {
  const roleKind = (r.roleKind as AgentProfileRoleKind) ?? "general";
  const rawMode = r.defaultMode === "readonly" ? "readonly" : "write";
  return {
    profileId: String(r.profileId),
    label: String(r.label),
    roleKind,
    notes: String(r.notes),
    deviceHint: typeof r.deviceHint === "string" && r.deviceHint.length > 0 ? r.deviceHint : null,
    agent: String(r.agent),
    ...(typeof r.account === "string" && r.account.length > 0 ? { account: r.account } : {}),
    model: typeof r.model === "string" && r.model.length > 0 ? r.model : null,
    reasoningEffort:
      r.reasoningEffort === "low" || r.reasoningEffort === "medium" || r.reasoningEffort === "high" || r.reasoningEffort === "xhigh"
        ? r.reasoningEffort
        : null,
    defaultMode: READONLY_LOCKED_ROLE_KINDS.has(roleKind) ? "readonly" : rawMode,
    fallbackModels: parseJsonOr<string[]>(r.fallbackModelsJson, []),
    fallbackProfiles: parseJsonOr<string[]>(r.fallbackProfilesJson, []),
    enabled: Boolean(r.enabled),
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : undefined,
  };
}

function viewArtifactRow(r: Record<string, unknown>, includeContent: true): StoredArtifact;
function viewArtifactRow(r: Record<string, unknown>, includeContent: false): StewardArtifactRecord;
function viewArtifactRow(r: Record<string, unknown>, includeContent: boolean): StoredArtifact | StewardArtifactRecord {
  const metadata = parseJsonOr<Record<string, unknown> | null>(r.metadataJson, null);
  const base: StewardArtifactRecord = {
    artifactId: String(r.artifactId),
    threadId: String(r.threadId),
    workerId: typeof r.workerId === "string" && r.workerId.length > 0 ? r.workerId : null,
    kind: r.kind as ArtifactKind,
    baseSha: typeof r.baseSha === "string" && r.baseSha.length > 0 ? r.baseSha : null,
    headSha: typeof r.headSha === "string" && r.headSha.length > 0 ? r.headSha : null,
    summary: String(r.summary ?? ""),
    files: parseJsonOr<ArtifactFileSummary[]>(r.filesJson, []),
    byteLength: Number(r.byteLength ?? 0),
    sha256: String(r.sha256 ?? ""),
    createdAt: Number(r.createdAt ?? 0),
    ...(metadata ? { metadata } : {}),
  };
  if (!includeContent) return base;
  return { ...base, content: String(r.content ?? "") };
}

export function createProfilesAndArtifacts(deps: {
  sql: SqlExecutor;
  tx: <T>(fn: () => T) => T;
  now: () => number;
  machines: {
    get: (deviceId: string) => ProfileMachineView | null;
    list: () => ProfileMachineView[];
    runningCount: (deviceId: string) => number;
  };
  repos: {
    machinesHaving: (repoRef: string, opts?: { exactRepoId?: boolean }) => ProfileRepoView[];
  };
  cooldowns: {
    scopeFor: (args: {
      agent: string;
      model?: string | null;
      observedModelId?: string | null;
      account?: string | null;
    }) => { scopeKey: string; label: string };
    activeFor: (deviceId: string, scopeKey: string) => { limitedUntil: number } | null;
  };
  isDeviceDraining?: (deviceId: string) => boolean;
  onArtifactStored?: (artifact: StoredArtifact) => void;
}) {
  const { sql, tx, now, onArtifactStored } = deps;

  const profiles = {
    upsert(rawInput: AgentProfile): AgentProfile {
      const parsed = AgentProfileSchema.parse(rawInput);
      const effectiveMode: "readonly" | "write" = READONLY_LOCKED_ROLE_KINDS.has(parsed.roleKind)
        ? "readonly"
        : parsed.defaultMode;
      const ts = now();
      const fallbacks = [...new Set(parsed.fallbackProfiles.filter((id) => id !== parsed.profileId))].slice(0, 6);
      sql`
        INSERT INTO sh_agent_profile (
          profileId, label, roleKind, notes, deviceHint, agent, account, model, reasoningEffort,
          defaultMode, fallbackModelsJson, fallbackProfilesJson, enabled, updatedAt
        )
        VALUES (
          ${parsed.profileId}, ${parsed.label}, ${parsed.roleKind}, ${parsed.notes},
          ${parsed.deviceHint ?? null}, ${parsed.agent}, ${parsed.account ?? null}, ${parsed.model ?? null}, ${parsed.reasoningEffort ?? null},
          ${effectiveMode}, ${JSON.stringify([...new Set(parsed.fallbackModels)])}, ${JSON.stringify(fallbacks)}, ${parsed.enabled ? 1 : 0}, ${ts}
        )
        ON CONFLICT (profileId) DO UPDATE SET
          label = excluded.label,
          roleKind = excluded.roleKind,
          notes = excluded.notes,
          deviceHint = excluded.deviceHint,
          agent = excluded.agent,
          account = excluded.account,
          model = excluded.model,
          reasoningEffort = excluded.reasoningEffort,
          defaultMode = excluded.defaultMode,
          fallbackModelsJson = excluded.fallbackModelsJson,
          fallbackProfilesJson = excluded.fallbackProfilesJson,
          enabled = excluded.enabled,
          updatedAt = excluded.updatedAt
      `;
      return profiles.get(parsed.profileId)!;
    },

    get(profileId: string): AgentProfile | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_agent_profile WHERE profileId = ${profileId}
      `[0];
      return row ? viewProfileRow(row) : null;
    },

    list(opts?: { enabledOnly?: boolean; roleKind?: AgentProfileRoleKind }): AgentProfile[] {
      const rows = sql<Record<string, unknown>>`
        SELECT * FROM sh_agent_profile ORDER BY roleKind, profileId
      `.map(viewProfileRow);
      return rows.filter((p) => {
        if (opts?.enabledOnly && !p.enabled) return false;
        if (opts?.roleKind && p.roleKind !== opts.roleKind) return false;
        return true;
      });
    },

    remove(profileId: string): boolean {
      sql`DELETE FROM sh_agent_profile WHERE profileId = ${profileId}`;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes > 0;
    },

    /** Idempotently seeds out-of-the-box role profiles from currently registered machines
     *  without overwriting any existing user-edited profile row. */
    seedDefaultsFromMachines(): AgentProfile[] {
      const machineList = deps.machines.list();
      if (machineList.length === 0) return profiles.list();
      const sortedMachines = [...machineList].sort((a, b) => Number(b.online) - Number(a.online));
      const findMachineWith = (preferredAgents: string[]): { machine: ProfileMachineView; agent: string } | null => {
        for (const agent of preferredAgents) {
          const hit = sortedMachines.find(
            (m) =>
              m.agents.includes(agent) &&
              pickAccountSlot({
                machine: m,
                agent,
                availabilityOnly: true,
                scopeFor: (a) => deps.cooldowns.scopeFor(a),
                activeCooldown: () => null,
              }).ok,
          );
          if (hit) return { machine: hit, agent };
        }
        return null;
      };

      const deepChoice = findMachineWith(["codex", "claude-code", "pi"]);
      const altChoice = findMachineWith(["claude-code", "codex", "opencode", "pi"]);
      const fastChoice = findMachineWith(["dsh", "pi", "opencode", "zcode", "claude-code", "codex"]);

      const candidates: AgentProfile[] = [];
      if (altChoice) {
        candidates.push({
          profileId: "builder-deep",
          label: `深度实现 (${altChoice.agent})`,
          roleKind: "builder",
          notes: "适合跨模块复杂重构、并发状态机修复与多轮疑难返修",
          deviceHint: null,
          agent: altChoice.agent,
          model: null,
          reasoningEffort: altChoice.agent === "codex" ? "high" : null,
          defaultMode: "write",
          fallbackProfiles: fastChoice && fastChoice.agent !== altChoice.agent ? ["builder-fast"] : [],
          enabled: true,
        });
      }
      if (fastChoice) {
        candidates.push({
          profileId: "builder-fast",
          label: `快速施工 (${fastChoice.agent})`,
          roleKind: "builder",
          notes: "适合有明确蓝图或范围清晰的功能实现、常规改动与测试补齐",
          deviceHint: null,
          agent: fastChoice.agent,
          model: null,
          reasoningEffort: null,
          defaultMode: "write",
          fallbackProfiles: altChoice ? ["builder-deep"] : [],
          enabled: true,
        });
      }
      if (deepChoice) {
        candidates.push({
          profileId: "architect",
          label: `架构调研 (${deepChoice.agent})`,
          roleKind: "architect",
          notes: "只读全仓扫描、根因定位、接口边界设计与实施蓝图制定，严禁直接改码",
          deviceHint: null,
          agent: deepChoice.agent,
          model: null,
          reasoningEffort: deepChoice.agent === "codex" ? "high" : null,
          defaultMode: "readonly",
          fallbackProfiles: [],
          enabled: true,
        });
        candidates.push({
          profileId: "verifier",
          label: `独立盲审 (${deepChoice.agent})`,
          roleKind: "verifier",
          notes: "对代码补丁与测试做独立只读盲审，输出结构化通过/驳回结论",
          deviceHint: null,
          agent: deepChoice.agent,
          model: null,
          reasoningEffort: deepChoice.agent === "codex" ? "medium" : null,
          defaultMode: "readonly",
          fallbackProfiles: [],
          enabled: true,
        });
        candidates.push({
          profileId: "advisor",
          label: `二诊顾问 (${deepChoice.agent})`,
          roleKind: "advisor",
          notes: "针对施工卡壳问题提供跨模型只读第二意见，不触碰工作树",
          deviceHint: null,
          agent: deepChoice.agent,
          model: null,
          reasoningEffort: deepChoice.agent === "codex" ? "high" : null,
          defaultMode: "readonly",
          fallbackProfiles: [],
          enabled: true,
        });
      }

      return tx(() => {
        for (const item of candidates) {
          if (!profiles.get(item.profileId)) {
            profiles.upsert(item);
          }
        }
        return profiles.list();
      });
    },

    /** Resolves `profileId` against repo availability, login status, model catalog, online
     *  state, and quota cooldowns — walking `fallbackProfiles` automatically when blocked. */
    resolveForDispatch(args: {
      profileId: string;
      repoRef: string;
      exactRepoId?: boolean;
      requestedMode?: "write" | "readonly";
      machineHint?: string | null;
      lastMachine?: string | null;
      allowCooldownProbe?: boolean;
      pinDeviceId?: string | null;
      strictWriteMode?: boolean;
      excludeAgents?: ReadonlySet<string>;
      walkFallbacks?: boolean;
      pressureRank?:(id:string)=>number;
      isDeviceDraining?: (deviceId: string) => boolean;
    }): ProfileResolution {
      const checkDraining = (deviceId: string): boolean =>
        Boolean(args.isDeviceDraining ? args.isDeviceDraining(deviceId) : deps.isDeviceDraining?.(deviceId));
      const root = profiles.get(args.profileId);
      if (!root) {
        return {
          ok: false,
          code: "profile_not_found",
          reason: `角色画像「${args.profileId}」不存在。可先调 list_profiles 查看已配置的画像。`,
        };
      }
      if (!root.enabled) {
        return {
          ok: false,
          code: "profile_disabled",
          reason: `角色画像「${args.profileId}」当前已停用。`,
        };
      }
      if (args.strictWriteMode && args.requestedMode === "write" && READONLY_LOCKED_ROLE_KINDS.has(root.roleKind)) {
        return {
          ok: false,
          code: "profile_readonly_locked",
          reason: `角色画像「${args.profileId}」（${root.roleKind}）为只读锁定角色，不可用于写任务接力。`,
        };
      }
      const allRepoRows = deps.repos.machinesHaving(args.repoRef, args.exactRepoId ? { exactRepoId: true } : undefined);
      if (allRepoRows.length === 0) {
        return {
          ok: false,
          code: "agent_unavailable",
          reason: `没有机器登记过仓库「${args.repoRef}」。`,
        };
      }
      const repoRows = args.pinDeviceId
        ? allRepoRows.filter((r) => r.deviceId === args.pinDeviceId)
        : allRepoRows;
      if (repoRows.length === 0) {
        return {
          ok: false,
          code: "profile_machine_mismatch",
          reason: `目标机器「${args.pinDeviceId}」未登记仓库「${args.repoRef}」，原地接力禁止跨机。`,
        };
      }

      // ADR-0021 review SF-7: expand `fallbackProfiles` multi-hop (BFS with visited + 12-node cap)
      // so `A -> B -> C` chains can skip past two draining/offline profiles to reach healthy `C`.
      const MAX_FALLBACK_CHAIN = 12;
      const queue: string[] = [root.profileId];
      if (args.walkFallbacks !== false) {
        queue.push(...root.fallbackProfiles);
      }
      const queuedSet = new Set<string>(queue);
      const visited = new Set<string>();
      const skipReasons: string[] = [];
      let rootFailureCode: ProfileResolutionFailureCode | undefined;
      let firstDrainingCandidate:
        | {
            profile: AgentProfile;
            deviceId: string;
            machineName: string;
            repoId: string;
            mode: "write" | "readonly";
            readonlyLocked: boolean;
            fallbackTrail: FallbackHop[];
          }
        | undefined;
      let firstOfflineCandidate:
        | {
            profile: AgentProfile;
            deviceId: string;
            machineName: string;
            repoId: string;
            mode: "write" | "readonly";
            readonlyLocked: boolean;
            fallbackTrail: FallbackHop[];
          }
        | undefined;

      const trail: FallbackHop[] = [];
      let prevId = root.profileId;
      let prevSkipReason = "";

      for (let idx = 0; idx < queue.length && visited.size < MAX_FALLBACK_CHAIN; idx += 1) {
        const currentId = queue[idx]!;
        if (visited.has(currentId)) continue;
        visited.add(currentId);

        const profile = idx === 0 ? root : profiles.get(currentId);
        if (!profile || !profile.enabled) {
          skipReasons.push(`${currentId}: 画像不存在或未启用`);
          continue;
        }
        if (args.walkFallbacks !== false && idx > 0) {
          for (const nextId of profile.fallbackProfiles) {
            if (!queuedSet.has(nextId) && queue.length < MAX_FALLBACK_CHAIN) {
              queuedSet.add(nextId);
              queue.push(nextId);
            }
          }
        }
        if (idx > 0 && prevSkipReason) {
          trail.push({
            fromProfileId: prevId,
            toProfileId: profile.profileId,
            reason: prevSkipReason,
          });
        }

        const readonlyLocked = READONLY_LOCKED_ROLE_KINDS.has(profile.roleKind);
        if (args.strictWriteMode && args.requestedMode === "write" && readonlyLocked) {
          prevId = profile.profileId;
          prevSkipReason = `${profile.profileId} 为只读锁定角色（${profile.roleKind}）`;
          skipReasons.push(`${profile.profileId}: ${prevSkipReason}`);
          if (idx === 0) rootFailureCode = "profile_readonly_locked";
          continue;
        }
        if (args.excludeAgents?.has(profile.agent)) {
          prevId = profile.profileId;
          prevSkipReason = `${profile.agent} 在本次接力排除列表中`;
          skipReasons.push(`${profile.profileId}: ${prevSkipReason}`);
          if (idx === 0) rootFailureCode = "agent_unavailable";
          continue;
        }
        const effectiveMode: "write" | "readonly" = readonlyLocked
          ? "readonly"
          : (args.requestedMode ?? profile.defaultMode);

        const effectiveHint = args.machineHint ?? profile.deviceHint ?? null;
        const viableOnline: Array<{ machine: ProfileMachineView; repoId: string; freeSlots: number }> = [];
        const viableDraining: Array<{ machine: ProfileMachineView; repoId: string; freeSlots: number }> = [];
        const viableOffline: Array<{ machine: ProfileMachineView; repoId: string }> = [];
        const machineFailureNotes: string[] = [];
        let sawMachineMismatch = false;
        let sawModelRejected = false;
        let sawCooling = false;

        for (const repoRow of repoRows) {
          const machine = deps.machines.get(repoRow.deviceId);
          if (!machine) continue;
          if (effectiveHint) {
            const h = effectiveHint.toLowerCase();
            if (machine.deviceId.toLowerCase() !== h && machine.name.toLowerCase() !== h) {
              if (args.pinDeviceId) {
                sawMachineMismatch = true;
                machineFailureNotes.push(`画像绑定机器「${effectiveHint}」，与当前机器「${machine.name}」不匹配`);
              }
              continue;
            }
          }
          const installed = machine.agents.length > 0 ? machine.agents : ["pi"];
          if (!installed.includes(profile.agent)) {
            machineFailureNotes.push(`${machine.name} 未安装 ${profile.agent}`);
            continue;
          }
          const agentCaps = machine.agentCapabilities?.[profile.agent];
          if (agentCaps) {
            if (effectiveMode === "write" && agentCaps.write === false) {
              machineFailureNotes.push(`${machine.name}/${profile.agent} 不支持 write 模式`);
              continue;
            }
            if (effectiveMode === "readonly" && agentCaps.readonly === false) {
              machineFailureNotes.push(`${machine.name}/${profile.agent} 不支持 readonly 模式`);
              continue;
            }
          }
          if (!acceptsAgentModel(agentModelCatalogFor(machine.modelCatalogs, profile.agent), profile.model ?? null)) {
            sawModelRejected = true;
            machineFailureNotes.push(`${machine.name}/${profile.agent} 不支持模型 ${profile.model}`);
            continue;
          }
          const slotCheck = pickAccountSlot({
            machine: machine as AccountSlotMachineLike,
            agent: profile.agent,
            model: profile.model ?? null,
            requestedAccount: profile.account ?? "auto",
            allowCooldownProbe: args.allowCooldownProbe,
            availabilityOnly: true,
            scopeFor: (a) => deps.cooldowns.scopeFor(a),
            activeCooldown: (devId, sk) => deps.cooldowns.activeFor(devId, sk),
          });
          if (!slotCheck.ok) {
            if (slotCheck.code === "cooling") sawCooling = true;
            machineFailureNotes.push(slotCheck.reason);
            continue;
          }
          if (machine.online) {
            const freeSlots = Math.max(0, machine.maxWorkers - deps.machines.runningCount(machine.deviceId));
            if (checkDraining(machine.deviceId)) {
              viableDraining.push({ machine, repoId: repoRow.repoId, freeSlots });
            } else {
              viableOnline.push({ machine, repoId: repoRow.repoId, freeSlots });
            }
          } else {
            viableOffline.push({ machine, repoId: repoRow.repoId });
          }
        }

        if (viableOnline.length > 0) {
          viableOnline.sort((a, b) => {
            const aLast = args.lastMachine && a.machine.deviceId === args.lastMachine ? 1 : 0;
            const bLast = args.lastMachine && b.machine.deviceId === args.lastMachine ? 1 : 0;
            if (aLast !== bLast) return bLast - aLast;
            const rank=args.pressureRank;
            return (rank && rank(a.machine.deviceId)-rank(b.machine.deviceId)) || b.freeSlots - a.freeSlots;
          });
          const picked = viableOnline[0]!;
          return {
            ok: true,
            requestedProfileId: root.profileId,
            profile,
            deviceId: picked.machine.deviceId,
            machineName: picked.machine.name,
            repoId: picked.repoId,
            online: true,
            draining: false,
            agent: profile.agent,
            account: profile.account ?? null,
            model: profile.model ?? null,
            reasoningEffort: profile.reasoningEffort ?? null,
            mode: effectiveMode,
            readonlyLocked,
            fallbackTrail: [...trail],
          };
        }

        if (viableDraining.length > 0) {
          viableDraining.sort((a, b) => {
            const aLast = args.lastMachine && a.machine.deviceId === args.lastMachine ? 1 : 0;
            const bLast = args.lastMachine && b.machine.deviceId === args.lastMachine ? 1 : 0;
            if (aLast !== bLast) return bLast - aLast;
            return b.freeSlots - a.freeSlots;
          });
          const drainingHit = viableDraining[0]!;
          if (!firstDrainingCandidate) {
            firstDrainingCandidate = {
              profile,
              deviceId: drainingHit.machine.deviceId,
              machineName: drainingHit.machine.name,
              repoId: drainingHit.repoId,
              mode: effectiveMode,
              readonlyLocked,
              fallbackTrail: [...trail],
            };
          }
          prevId = profile.profileId;
          prevSkipReason = `${drainingHit.machine.name} 正在排水维护中`;
          skipReasons.push(`${profile.profileId}: ${prevSkipReason}`);
          continue;
        }

        if (viableOffline.length > 0 && !firstOfflineCandidate) {
          const off = viableOffline[0]!;
          firstOfflineCandidate = {
            profile,
            deviceId: off.machine.deviceId,
            machineName: off.machine.name,
            repoId: off.repoId,
            mode: effectiveMode,
            readonlyLocked,
            fallbackTrail: [...trail],
          };
          prevId = profile.profileId;
          prevSkipReason = `${off.machine.name} 当前离线`;
          skipReasons.push(`${profile.profileId}: ${prevSkipReason}`);
          continue;
        }

        if (idx === 0) {
          if (sawMachineMismatch) rootFailureCode = "profile_machine_mismatch";
          else if (sawModelRejected) rootFailureCode = "model_not_accepted";
          else if (sawCooling) rootFailureCode = "no_alternate_slot";
          else rootFailureCode = "agent_unavailable";
        }

        prevId = profile.profileId;
        prevSkipReason = machineFailureNotes.join("；") || (effectiveHint ? `未找到匹配机器「${effectiveHint}」` : "无可用机器");
        skipReasons.push(`${profile.profileId}: ${prevSkipReason}`);
      }

      if (firstDrainingCandidate) {
        return {
          ok: true,
          requestedProfileId: root.profileId,
          profile: firstDrainingCandidate.profile,
          deviceId: firstDrainingCandidate.deviceId,
          machineName: firstDrainingCandidate.machineName,
          repoId: firstDrainingCandidate.repoId,
          online: true,
          draining: true,
          agent: firstDrainingCandidate.profile.agent,
          account: firstDrainingCandidate.profile.account ?? null,
          model: firstDrainingCandidate.profile.model ?? null,
          reasoningEffort: firstDrainingCandidate.profile.reasoningEffort ?? null,
          mode: firstDrainingCandidate.mode,
          readonlyLocked: firstDrainingCandidate.readonlyLocked,
          fallbackTrail: firstDrainingCandidate.fallbackTrail,
        };
      }

      if (firstOfflineCandidate) {
        return {
          ok: true,
          requestedProfileId: root.profileId,
          profile: firstOfflineCandidate.profile,
          deviceId: firstOfflineCandidate.deviceId,
          machineName: firstOfflineCandidate.machineName,
          repoId: firstOfflineCandidate.repoId,
          online: false,
          agent: firstOfflineCandidate.profile.agent,
          account: firstOfflineCandidate.profile.account ?? null,
          model: firstOfflineCandidate.profile.model ?? null,
          reasoningEffort: firstOfflineCandidate.profile.reasoningEffort ?? null,
          mode: firstOfflineCandidate.mode,
          readonlyLocked: firstOfflineCandidate.readonlyLocked,
          fallbackTrail: firstOfflineCandidate.fallbackTrail,
        };
      }

      return {
        ok: false,
        code: rootFailureCode ?? "agent_unavailable",
        reason: `角色画像「${args.profileId}」及其备选链均不可用（${skipReasons.join(" -> ")}）。`,
      };
    },
  };

  const redactArtifactText = (raw: string): string => redactSensitiveText(raw);

  const artifacts = {
    store(input: StoreArtifactInput): StoredArtifact {
      const maxBytes =
        input.kind === "diagnosis"
          ? FANOUT_FINDINGS_ARTIFACT_MAX_BYTES
          : input.kind === "html_report" || input.kind === "html_decision"
            ? ARTIFACT_HTML_MAX_BYTES
            : input.kind === "blueprint"
              ? ARTIFACT_BLUEPRINT_MAX_BYTES
              : input.kind === "patch"
                ? ARTIFACT_PATCH_MAX_BYTES
                : ARTIFACT_BLUEPRINT_MAX_BYTES;
      const safeContent = redactArtifactText(input.content);
      const byteLength = utf8ByteLength(safeContent);
      if (byteLength > maxBytes) {
        throw new Error(`artifact '${input.kind}' (${byteLength} bytes) exceeds limit of ${maxBytes} bytes`);
      }
      const artifactId = input.artifactId ?? `art_${ulid()}`;
      const sha256 = sha256Hex(safeContent);
      const ts = now();
      const summary = clampUtf16Prefix(redactArtifactText(input.summary.trim()), 600) || input.kind;
      const files = (input.files ?? []).slice(0, 500);
      const metadataJson = input.metadata ? JSON.stringify(redactSensitiveData(input.metadata)) : null;

      sql`
        INSERT INTO sh_artifact (
          artifactId, threadId, workerId, kind, baseSha, headSha,
          summary, filesJson, metadataJson, content, byteLength, sha256, createdAt
        )
        VALUES (
          ${artifactId}, ${input.threadId}, ${input.workerId ?? null}, ${input.kind},
          ${input.baseSha ?? null}, ${input.headSha ?? null},
          ${summary}, ${JSON.stringify(files)}, ${metadataJson}, ${safeContent}, ${byteLength}, ${sha256}, ${ts}
        )
      `;
      const stored = artifacts.get(artifactId)!;
      onArtifactStored?.(stored);
      return stored;
    },

    get(artifactId: string): StoredArtifact | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_artifact WHERE artifactId = ${artifactId}
      `[0];
      return row ? viewArtifactRow(row, true) : null;
    },

    listByThread(threadId: string, kind?: ArtifactKind): StewardArtifactRecord[] {
      const rows = kind
        ? sql<Record<string, unknown>>`
            SELECT artifactId, threadId, workerId, kind, baseSha, headSha, summary, filesJson, metadataJson, byteLength, sha256, createdAt
            FROM sh_artifact
            WHERE threadId = ${threadId} AND kind = ${kind}
            ORDER BY createdAt ASC, artifactId ASC
          `
        : sql<Record<string, unknown>>`
            SELECT artifactId, threadId, workerId, kind, baseSha, headSha, summary, filesJson, metadataJson, byteLength, sha256, createdAt
            FROM sh_artifact
            WHERE threadId = ${threadId}
            ORDER BY createdAt ASC, artifactId ASC
          `;
      return rows.map((r) => viewArtifactRow(r, false));
    },

    /** Captures a structured `diagnosis` artifact (<= 4 KiB) from a fan-out member report (ADR-0013 §3.3). */
    captureDiagnosisFromReport(args: {
      threadId: string;
      workerId: string;
      committeeId?: string | null;
      groupId?: string | null;
      memberId?: string | null;
      repoId?: string | null;
      summary: string | null | undefined;
      answer: string | null | undefined;
    }): StoredArtifact {
      const existing = artifacts.latestForWorker(args.workerId, "diagnosis");
      if (existing) return existing;

      const parsed = parseFanoutFindings(args.answer, args.summary);
      let findings: FanoutFinding[] = parsed.findings.map((f) => ({
        title: redactArtifactText(f.title),
        severity: f.severity,
        detail: redactArtifactText(f.detail),
      }));

      // Fit serialized JSON (including JSON escape expansion & redaction) strictly inside 4 KiB.
      const encodeSafe = (list: FanoutFinding[]) =>
        redactArtifactText(JSON.stringify({ findings: list, parsedFromJson: parsed.parsedFromJson }));
      let content = encodeSafe(findings);
      if (utf8ByteLength(content) > FANOUT_FINDINGS_ARTIFACT_MAX_BYTES) {
        const perItemDetailBytes = Math.max(80, Math.floor((FANOUT_FINDINGS_ARTIFACT_MAX_BYTES - 512) / Math.max(1, findings.length)) - 140);
        findings = findings.map((f) => ({
          title: truncateUtf8(f.title, 120),
          severity: f.severity,
          detail: truncateUtf8(f.detail, perItemDetailBytes),
        }));
        content = encodeSafe(findings);
        while (findings.length > 1 && utf8ByteLength(content) > FANOUT_FINDINGS_ARTIFACT_MAX_BYTES) {
          findings = findings.slice(0, -1);
          content = encodeSafe(findings);
        }
        // Account for JSON escaping (\n, ", \, \u00xx) expansion by halving detail/title until strictly <= 4 KiB.
        let detailBudget = FANOUT_FINDINGS_ARTIFACT_MAX_BYTES - 300;
        let titleBudget = 120;
        while (utf8ByteLength(content) > FANOUT_FINDINGS_ARTIFACT_MAX_BYTES && detailBudget > 0) {
          findings = [
            {
              title: truncateUtf8(findings[0]!.title, titleBudget),
              severity: findings[0]!.severity,
              detail: truncateUtf8(findings[0]!.detail, detailBudget),
            },
          ];
          content = encodeSafe(findings);
          detailBudget = Math.floor(detailBudget / 2);
          if (detailBudget < 64 && titleBudget > 32) titleBudget = Math.floor(titleBudget / 2);
        }
        if (utf8ByteLength(content) > FANOUT_FINDINGS_ARTIFACT_MAX_BYTES) {
          findings = [{ title: "diagnosis", severity: findings[0]?.severity ?? "info", detail: "" }];
          content = encodeSafe(findings);
        }
      }

      const headline = findings[0]?.title || (args.summary ?? "").trim() || "diagnosis";
      return artifacts.store({
        threadId: args.threadId,
        workerId: args.workerId,
        kind: "diagnosis",
        summary: headline,
        metadata: {
          ...(args.committeeId ? { committeeId: args.committeeId } : {}),
          ...(args.groupId ? { groupId: args.groupId } : {}),
          ...(args.memberId ? { memberId: args.memberId } : {}),
          ...(args.repoId ? { repoId: args.repoId } : {}),
          parsedFromJson: parsed.parsedFromJson,
          findingCount: findings.length,
        },
        content,
      });
    },

    latestForWorker(workerId: string, kind?: ArtifactKind): StoredArtifact | null {
      const row = kind
        ? sql<Record<string, unknown>>`
            SELECT * FROM sh_artifact
            WHERE workerId = ${workerId} AND kind = ${kind}
            ORDER BY createdAt DESC, rowid DESC
            LIMIT 1
          `[0]
        : sql<Record<string, unknown>>`
            SELECT * FROM sh_artifact
            WHERE workerId = ${workerId}
            ORDER BY createdAt DESC, rowid DESC
            LIMIT 1
          `[0];
      return row ? viewArtifactRow(row, true) : null;
    },

    latestBlueprintForThread(threadId: string): StoredArtifact | null {
      const row = sql<Record<string, unknown>>`
        SELECT * FROM sh_artifact
        WHERE threadId = ${threadId} AND kind = 'blueprint'
        ORDER BY createdAt DESC, rowid DESC
        LIMIT 1
      `[0];
      return row ? viewArtifactRow(row, true) : null;
    },

    /** Auto-captures a structured `blueprint` artifact when a readonly `architect` profile
     *  (or a main-chain readonly worker with a substantive `answer`) reports `done`. */
    captureBlueprintFromReport(args: {
      worker: {
        workerId: string;
        threadId: string;
        mode: string;
        profileId?: string | null;
        legRole?: string | null;
        workerRelation?: string;
      };
      status: string;
      summary: string;
      answer?: string | null;
      decisions?: string[] | null;
      changes?: string[] | null;
      git?: { commit?: string } | null;
    }): StoredArtifact | null {
      if (args.status !== "done" || args.worker.mode !== "readonly") return null;
      const existing = artifacts.latestForWorker(args.worker.workerId, "blueprint");
      if (existing) return existing;

      const profile = args.worker.profileId ? profiles.get(args.worker.profileId) : null;
      const isArchitect = profile?.roleKind === "architect" || args.worker.legRole === "architect";
      const isRelayReadonlyWithAnswer =
        (args.worker.workerRelation ?? "relay") === "relay" && (args.answer?.trim().length ?? 0) >= 120;

      if (!isArchitect && !isRelayReadonlyWithAnswer) return null;

      const sections: string[] = [
        `# 实施蓝图（来源 Worker: ${args.worker.workerId}${profile ? ` · ${profile.profileId}` : ""}）`,
        `## 核心结论\n${args.summary.trim() || "（无摘要）"}`,
      ];
      if (args.decisions && args.decisions.length > 0) {
        sections.push(`## 关键架构与实现决策\n${args.decisions.map((d) => `- ${d}`).join("\n")}`);
      }
      if (args.changes && args.changes.length > 0) {
        sections.push(`## 涉及模块与要点\n${args.changes.map((c) => `- ${c}`).join("\n")}`);
      }
      if (args.answer && args.answer.trim().length > 0) {
        sections.push(`## 详细调研与设计说明\n${args.answer.trim()}`);
      }

      const rawBody = sections.join("\n\n");
      const bounded = truncateUtf8ToBytes(rawBody, ARTIFACT_BLUEPRINT_MAX_BYTES, "\n…[蓝图已按 64KB 上限截断]");
      return artifacts.store({
        threadId: args.worker.threadId,
        workerId: args.worker.workerId,
        kind: "blueprint",
        metadata: { blueprintSource: isArchitect ? "architect" : "research" },
        headSha: args.git?.commit ?? null,
        summary: args.summary.trim() || "架构与调研蓝图",
        content: bounded,
      });
    },

    /** Deletes expired `patch` artifacts belonging to archived threads (default > 14 days). */
    pruneArchivedPatches(maxAgeMs = 14 * 86_400_000): number {
      const cutoff = now() - Math.max(0, maxAgeMs);
      sql`
        DELETE FROM sh_artifact
        WHERE kind = 'patch'
          AND createdAt < ${cutoff}
          AND threadId IN (SELECT threadId FROM sh_thread WHERE archived = 1)
      `;
      return sql<{ changes: number }>`SELECT changes() AS changes`[0]!.changes;
    },
  };

  const htmlArtifacts = createHtmlArtifactsStore({
    sql,
    now,
    getArtifact: (artifactId) => artifacts.get(artifactId),
    storeArtifact: (input) => artifacts.store(input),
    redactArtifactText,
  });

  return { profiles, artifacts: { ...artifacts, ...htmlArtifacts } };
}
