// ADR-0019 Decisions 1, 2 & 4: Shareable artifact policy, mandatory TTL bounds, pre-share
// baseline stripping + high-risk secret scanner, frozen snapshot creation, and autoShare policy.
import { createHash, randomBytes } from "node:crypto";
import { findHtml5CommentEnd, findHtml5TagEnd } from "./artifact-sandbox.ts";
import type { ArtifactAssetMeta } from "./html-artifacts-store.ts";
import { clampUtf16Prefix, SHARED_HIGH_RISK_CREDENTIAL_RULES, type StoredArtifact } from "./profiles-artifacts.ts";

export const SHAREABLE_ARTIFACT_KINDS = [
  "blueprint",
  "diagnosis",
  "review_verdict",
  "html_report",
  "html_decision",
] as const;

export type ShareableArtifactKind = (typeof SHAREABLE_ARTIFACT_KINDS)[number];

const SHAREABLE_KIND_SET = new Set<string>(SHAREABLE_ARTIFACT_KINDS);

export function isShareableArtifactKind(kind: unknown): kind is ShareableArtifactKind {
  return typeof kind === "string" && SHAREABLE_KIND_SET.has(kind);
}

export const SHARE_TTL_KEYS = ["1h", "24h", "7d", "30d"] as const;
export type ShareTtlKey = (typeof SHARE_TTL_KEYS)[number];

export const SHARE_TTL_MS: Readonly<Record<ShareTtlKey, number>> = Object.freeze({
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
});

export const DEFAULT_SHARE_TTL: ShareTtlKey = "7d";
export const SHARE_TOKEN_RE = /^sh1_[A-Za-z0-9_-]{43}$/;
export const SHARE_ID_RE = /^shr_[0-9A-HJKMNP-TV-Z]{26}$/;
export const AUTO_SHARE_MAX_ACTIVE = 20;
export const ARTIFACT_SHARE_RETENTION_DAYS = 14;

export const AUTO_SHARE_TARGETS = ["pr_comment", "outbound_webhook"] as const;
export type AutoShareTarget = (typeof AUTO_SHARE_TARGETS)[number];
const AUTO_SHARE_TARGET_SET = new Set<string>(AUTO_SHARE_TARGETS);

export interface AutoSharePolicy {
  enabled: boolean;
  kinds: ShareableArtifactKind[];
  ttl: ShareTtlKey;
  targets: AutoShareTarget[];
  updatedAt: number;
}

export interface AutoSharePolicyUpdateInput {
  enabled?: boolean;
  kinds?: ShareableArtifactKind[];
  ttl?: ShareTtlKey;
  targets?: AutoShareTarget[];
}

export const DEFAULT_AUTO_SHARE_POLICY: Readonly<AutoSharePolicy> = Object.freeze<AutoSharePolicy>({
  enabled: false,
  kinds: ["html_report", "review_verdict"],
  ttl: "7d",
  targets: ["pr_comment", "outbound_webhook"],
  updatedAt: 0,
});

export function isShareTtlKey(value: unknown): value is ShareTtlKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(SHARE_TTL_MS, value);
}

export function validateAutoSharePolicyUpdate(
  raw: Record<string, unknown>,
): { ok: true; next: AutoSharePolicyUpdateInput } | { ok: false; error: string } {
  const next: AutoSharePolicyUpdateInput = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") return { ok: false, error: "invalid_enabled" };
    next.enabled = raw.enabled;
  }
  if (raw.kinds !== undefined) {
    if (!Array.isArray(raw.kinds)) return { ok: false, error: "invalid_kinds" };
    const clean: ShareableArtifactKind[] = [];
    for (const item of raw.kinds) {
      if (!isShareableArtifactKind(item)) return { ok: false, error: "invalid_kinds" };
      if (!clean.includes(item)) clean.push(item);
    }
    if (clean.length === 0) return { ok: false, error: "invalid_kinds" };
    next.kinds = clean;
  }
  if (raw.ttl !== undefined) {
    if (!isShareTtlKey(raw.ttl)) return { ok: false, error: "invalid_ttl" };
    next.ttl = raw.ttl;
  }
  if (raw.targets !== undefined) {
    if (!Array.isArray(raw.targets)) return { ok: false, error: "invalid_targets" };
    const clean: AutoShareTarget[] = [];
    for (const item of raw.targets) {
      if (typeof item !== "string" || !AUTO_SHARE_TARGET_SET.has(item)) {
        return { ok: false, error: "invalid_targets" };
      }
      const typed = item as AutoShareTarget;
      if (!clean.includes(typed)) clean.push(typed);
    }
    if (clean.length === 0) return { ok: false, error: "invalid_targets" };
    next.targets = clean;
  }
  return { ok: true, next };
}

export function generateShareToken(): string {
  return `sh1_${randomBytes(32).toString("base64url")}`;
}

export function sha256ShareTokenHex(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isWellFormedShareToken(token: string | null | undefined): token is string {
  return typeof token === "string" && SHARE_TOKEN_RE.test(token);
}

export interface FrozenArtifactShareAsset {
  sha256?: string;
  masked?: boolean;
  relKey: string;
  mimeType: string;
  caption: string | null;
  byteLength: number;
}

export interface FrozenArtifactShareSnapshot {
  version: 1;
  artifactId: string;
  kind: ShareableArtifactKind;
  title: string;
  summary: string;
  content: string;
  baseSha: string | null;
  headSha: string | null;
  files: Array<{ path: string; insertions?: number; deletions?: number }>;
  assets: FrozenArtifactShareAsset[];
  artifactCreatedAt: number;
  frozenAt: number;
  redactedHighRisk: boolean;
}

export type ShareScanFindingCategory =
  | "embedded_image"
  | "pem_private_key"
  | "provider_token"
  | "auth_header"
  | "url_credentials"
  | "high_entropy_assignment";

export interface ShareScanFinding {
  category: ShareScanFindingCategory;
  count: number;
}

export interface ShareScanResult {
  status: "clean" | "flagged";
  findings: ShareScanFinding[];
  ambiguousMedia?: boolean;
  snapshot: FrozenArtifactShareSnapshot;
  previewText: string;
}

const HIGH_RISK_PATTERNS: ReadonlyArray<{
  category: ShareScanFindingCategory;
  re: RegExp;
  replacement: string;
  preserveGroup1?: boolean;
}> = [
  ...SHARED_HIGH_RISK_CREDENTIAL_RULES.map((rule) => ({
    category: rule.category,
    re: rule.re,
    replacement: rule.category === "url_credentials" ? "[REDACTED]@" : "[REDACTED]",
    preserveGroup1: rule.preserveGroup1,
  })),
  {
    // Raw JWTs (header.payload.signature) outside `Bearer ...` headers (Review S11).
    category: "provider_token",
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED]",
  },
  {
    // Signed / credentialed URL query parameters (`?sig=...`, `&amp;X-Amz-Signature=...`, `?token=...`).
    category: "url_credentials",
    re: /((?:[?&]|&amp;|&#0*38;|&#x0*26;)(?:sig|signature|token|access_token|api_key|apikey|X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential)=)[^&\s"'<>#]{12,}/gi,
    replacement: "[REDACTED]",
    preserveGroup1: true,
  },
];

// Matches unquoted assignments (`SECRET=...`), JSON/quoted keys (`"DATABASE_PASSWORD": "..."`), and hyphenated headers (`"x-api-key": "..."`).
const HIGH_ENTROPY_ASSIGNMENT_RE =
  /\b((?:[A-Za-z_][A-Za-z0-9_-]{0,40})?(?:SECRET|TOKEN|PASSWORD|PASSWD|API[-_]?KEY|APIKEY|PRIVATE[-_]?KEY|ACCESS[-_]?KEY|AUTH[-_]?KEY|CLIENT[-_]?SECRET|DB[-_]?PASS|SIGNING[-_]?KEY|WEBHOOK[-_]?SECRET)[A-Za-z0-9_-]{0,20})(["']?\s*[:=]\s*["']?)([^\s"'`;,<>]{16,})(["']?)/gi;

// Review M1: Strictly anchored full-value placeholder matcher so real high-entropy secrets that
// happen to contain substrings like `example` or `dummy` are NEVER skipped as placeholders.
const STRICT_PLACEHOLDER_VALUE_RE =
  /^(?:REDACTED(?:_[A-Z0-9_]{1,24})?|EXAMPLE(?:_[A-Z0-9_-]{1,32})?|PLACEHOLDER(?:_[A-Z0-9_-]{1,32})?|CHANGEME(?:_[A-Z0-9_-]{1,24})?|DUMMY(?:_[A-Z0-9_-]{1,24})?|YOUR_[A-Z0-9_-]{2,40}|TEST_KEY(?:_[A-Z0-9_-]{1,24})?|FAKE_[A-Z0-9_-]{2,40}|x{16,}|0{16,}|\*{16,})$/i;

function isStrictPlaceholderValue(value: string): boolean {
  const unwrapped = value.replace(/^[[<{]+|[\]>}]+$/g, "");
  if (!STRICT_PLACEHOLDER_VALUE_RE.test(unwrapped)) return false;
  // Exact system redaction tags (`REDACTED`, `REDACTED_*`) and uniform masks (`xxxx...`, `0000...`, `****...`).
  if (/^(?:REDACTED(?:_[A-Z0-9_]{1,24})?|x{16,}|0{16,}|\*{16,})$/i.test(unwrapped)) {
    return true;
  }
  // Reject real single-case hex or high-entropy alphanumeric secrets that merely start with a
  // placeholder prefix (e.g. `example_9f8e7d6c5b4a3210` or `dummy_k7m2p9q4w8x3v6n1`).
  const sepIdx = unwrapped.search(/[_-]/);
  const tail = sepIdx >= 0 ? unwrapped.slice(sepIdx + 1) : unwrapped;
  if (/[0-9a-f]{12,}/i.test(tail) && /\d/.test(tail) && /[a-f]/i.test(tail)) {
    return false;
  }
  const hasLower = /[a-z]/.test(unwrapped);
  const hasUpper = /[A-Z]/.test(unwrapped);
  const hasDigit = /\d/.test(unwrapped);
  const hasSymbol = /[^A-Za-z0-9_-]/.test(unwrapped);
  if (hasDigit && /[a-z]/i.test(tail) && shannonEntropy(tail) >= 3.4) {
    return false;
  }
  if (hasLower && hasUpper && hasDigit && (hasSymbol || shannonEntropy(unwrapped) >= 4.0)) {
    return false;
  }
  return true;
}

function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const c of counts.values()) {
    const p = c / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const BASELINE_STRIP_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/https?:\/\/[^/\s"'<>)\]]+\/link\/wl1\.[^\s"'<>)\]\u3000-\u303F\uFF00-\uFFEF]+/gi, "/link/[REDACTED]"],
  [/\/link\/wl1\.[^\s"'<>)\]\u3000-\u303F\uFF00-\uFFEF]+/gi, "/link/[REDACTED]"],
  [/\bwl1\.(?:home|[tr]\/[\w-]+)\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}\b/gi, "[REDACTED]"],
  [/(\botto\s+connect\s+https?:\/\/\S+\s+)[A-Za-z0-9_-]{6,64}/gi, "$1[REDACTED]"],
  [/(?:\/Users\/|\/home\/|\/var\/folders\/|\/root\/|\/tmp\/|\/opt\/|\/srv\/|\/etc\/|\/private\/|~\/)[^\s"'<>)\],;]+/g, "[REDACTED_PATH]"],
  [/\b[A-Za-z]:[\\/](?:[^\s"'<>)\],;]+)/g, "[REDACTED_PATH]"],
  // Internal hostnames & localhost ports (ADR-0019 Context line 17, Review S11, MF-9 linear-time bounded labels).
  [/(?<![a-z0-9.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}(?:internal|local|corp|lan|home\.arpa)(?::\d{2,5})?(?![a-z0-9.-])/gi, "[REDACTED_HOST]"],
  [/\blocalhost:\d{2,5}\b/gi, "[REDACTED_HOST]"],
  // Private / reserved IPv4 (RFC1918, loopback, link-local, CGNAT 100.64–127.x.x) & IPv6 ULA/link-local.
  [/(?<![.\d])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?::\d{2,5})?(?![.\d])/g, "[REDACTED_IP]"],
  [/(?<![0-9a-f:])(?:fc[0-9a-f]{2}|fd[0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]{2,35}(?![0-9a-f:])/gi, "[REDACTED_IP]"],
  // Linear-time bounded email matcher (no `\b` before non-word chars -> zero quadratic backtracking).
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g, "[REDACTED_EMAIL]"],
];

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildDynamicStripPatterns(
  machineNames: readonly string[],
  deviceIds: readonly string[],
): { devicePatterns: Array<readonly [RegExp, string]>; machinePatterns: Array<readonly [RegExp, string]> } {
  const devicePatterns: Array<readonly [RegExp, string]> = [];
  const uniqueDevs = [...new Set(deviceIds.map((raw) => raw.trim()).filter((c) => c.length >= 4))].sort(
    (a, b) => b.length - a.length,
  );
  for (const clean of uniqueDevs) {
    devicePatterns.push([new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(clean)}(?![A-Za-z0-9_-])`, "g"), "[REDACTED_DEVICE]"]);
  }
  const machinePatterns: Array<readonly [RegExp, string]> = [];
  const seenMachine = new Set<string>();
  const sortedMachines = [...machineNames]
    .map((raw) => raw.trim())
    .filter((c) => c.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const clean of sortedMachines) {
    const key = clean.toLowerCase();
    if (seenMachine.has(key)) continue;
    seenMachine.add(key);
    machinePatterns.push([new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(clean)}(?![A-Za-z0-9_-])`, "gi"), "[REDACTED_MACHINE]"]);
  }
  return { devicePatterns, machinePatterns };
}

// Whitespace (including newlines) is legal inside Base64. Never use it as a
// payload boundary. Also reject obfuscated schemes at the frozen snapshot boundary.
const DATA_SCHEME = /\bdata(?:\s*:|&colon;|&#0*58;?|&#x0*3a;?)/i;
// A scheme in a URL position is enough to reject even a malformed URI.
// Elsewhere require a MIME type or data-URL delimiter: prose and JS often
// use "Data: 42" and "{data:[...]}" without referring to a resource.
const URL_PREFIX = /\b(?:(?:src|srcset|href|poster|data|background|action|formaction)\s*=|url\s*\()\s*(?:["']\s*)?/i;
const DATA_HEADER = /(?=\s*(?:[a-z][\w.+-]*\/|[;,]))/i;
const DATA_URI = new RegExp(
  "(?:(" + URL_PREFIX.source + ")" + DATA_SCHEME.source + "|" + DATA_SCHEME.source + DATA_HEADER.source + ")", "i",
);
export const hasEmbeddedImages = (content: string) => DATA_URI.test(content);
export function unsafeFrozenContent(content: string) {
  const decoded = content.replace(/&#(x[\da-f]{1,6}|\d{1,7});?|\\([\da-f]{1,6})\s?/gi,
    (_, entity: string, css: string) => {
      const n = css ? parseInt(css,16) : /^x/i.test(entity) ? parseInt(entity.slice(1),16) : Number(entity);
      return n < 128 ? String.fromCharCode(n) : "_";
    }).replace(/&(?:tab|newline);|[\t\r\n]/gi, "");
  return hasEmbeddedImages(decoded) || content.includes("[embedded image removed]");
}

function stripEmbeddedMedia(text: string) {
  // Consume through the enclosing delimiter, including folded unquoted values.
  // Keep scanning adjacent nodes for secrets. Ambiguity blocks the whole freeze in the service.
  const uri = new RegExp(DATA_URI.source + `[^"'<>)]*`, "gi");
  let ambiguous = false;
  const clean = text.replace(uri, (match: string, prefix = "", offset: number) => {
    const value = match.slice(prefix.length);
    // A parenthesis inside a quoted src (or a stray quote inside url())
    // cannot safely terminate that value. Reject the freeze even if the
    // prefix alone looks like valid Base64.
    let before = offset + prefix.length - 1;
    while (before >= 0 && /\s/.test(text[before]!)) before--;
    const open = text[before];
    const close = text[offset + match.length];
    if ((open === '"' || open === "'") && close !== open ||
        open === "(" && close !== ")" ||
        close === ")" && open !== "(") ambiguous = true;
    if (!/^[^,]*;base64\s*,[\sa-z0-9+/=_%-]*$/i.test(value))
      ambiguous = true;
    return prefix + "[embedded-media-removed]";
  });
  return { ambiguous, clean };
}

const HTML_ASSET_PLACEHOLDER_RE = /\.\/assets\/[a-z0-9][a-z0-9_-]{0,47}\.(?:png|webp|jpg)/g;
const HTML_RAW_TEXT_SKIP_TAGS = new Set(["script", "style"]);
const HTML_HUMAN_ATTR_RE =
  /\b((?:alt|title|aria-label|placeholder|href|data-[a-z0-9_-]+)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi;

/**
 * Review M2: HTML5-aware machine-name stripper:
 * - Strips machine names from text nodes AND human-visible attributes (`alt`, `title`, `aria-label`, `placeholder`, `href`, `data-*`).
 * - Skips `<script>` and `<style>` raw-text bodies so short machine names (`app`, `dev`, `var`, `row`) never break JS/CSS.
 * - Treats bare `<` not followed by `[A-Za-z/!?]` (e.g. `a < b && c > d`) as plain text instead of swallowing until `>`/EOF.
 */
function applyMachinePatternsOutsideHtmlTags(
  html: string,
  patterns: ReadonlyArray<readonly [RegExp, string]>,
): string {
  if (patterns.length === 0) return html;
  let out = "";
  let i = 0;
  const len = html.length;
  const replaceSegment = (seg: string): string => {
    let next = seg;
    for (const [re, replacement] of patterns) next = next.replace(re, replacement);
    return next;
  };
  const redactTagAttributes = (tagText: string): string =>
    tagText.replace(HTML_HUMAN_ATTR_RE, (_full, lead: string, dbl?: string, sgl?: string) => {
      if (dbl !== undefined) return `${lead}"${replaceSegment(dbl)}"`;
      if (sgl !== undefined) return `${lead}'${replaceSegment(sgl)}'`;
      return _full;
    });

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += replaceSegment(html.slice(i));
      break;
    }
    if (lt > i) out += replaceSegment(html.slice(i, lt));

    // HTML5 comment (`<!-->`, `<!--->`, `-->`, `--!>`) -> preserve markup comments against machine-name collisions
    // (high-risk credentials inside comments are already scrubbed in Pass 1).
    if (html.startsWith("<!--", lt)) {
      const nextIdx = findHtml5CommentEnd(html, lt);
      out += html.slice(lt, nextIdx);
      i = nextIdx;
      continue;
    }

    // Bare `<` (not a tag start like `<div`, `</div>`, `<!DOCTYPE`, `<?xml`) -> treat as text.
    const nextCh = html[lt + 1] ?? "";
    if (!/[A-Za-z/!?]/.test(nextCh)) {
      out += "<";
      i = lt + 1;
      continue;
    }

    // Locate tag end with HTML5 attribute-state quoting (MF-10: `<div x=a">` closes at its first `>`).
    const j = findHtml5TagEnd(html, lt + 1);
    const tagText = html.slice(lt, j);
    const openTagMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/.exec(tagText);
    const tagName = openTagMatch ? openTagMatch[1]!.toLowerCase() : null;
    out += redactTagAttributes(tagText);
    i = j;

    // Skip `<script>` and `<style>` bodies intact (HTML5 raw-text elements are NEVER self-closing
    // even when written `<script/>`, and closing tags allow trailing attributes/spaces).
    if (tagName && HTML_RAW_TEXT_SKIP_TAGS.has(tagName)) {
      const closeRe = new RegExp(`<\\/${tagName}(?=[\\s/>])[^>]*>`, "gi");
      closeRe.lastIndex = i;
      const closeMatch = closeRe.exec(html);
      if (closeMatch) {
        const rawEnd = closeMatch.index + closeMatch[0].length;
        out += html.slice(i, rawEnd);
        i = rawEnd;
      } else {
        out += html.slice(i);
        i = len;
      }
    }
  }
  return out;
}

export function scanAndFreezeArtifactForShare(input: {
  artifact: StoredArtifact;
  titleOverride?: string | null;
  includeAssets?: boolean;
  excludedRelKeys?: readonly string[];
  assetMetas?: readonly ArtifactAssetMeta[];
  machineNames?: readonly string[];
  deviceIds?: readonly string[];
  nowMs?: number;
}): ShareScanResult {
  if (!isShareableArtifactKind(input.artifact.kind)) {
    throw new Error(`artifact_not_shareable:${input.artifact.kind}`);
  }
  const kind: ShareableArtifactKind = input.artifact.kind;
  const isHtmlKind = kind === "html_report" || kind === "html_decision";
  const nowMs = input.nowMs ?? Date.now();
  const includeAssets = input.includeAssets !== false;
  const excluded = new Set(input.excludedRelKeys);
  const permitted = (key: string) => includeAssets && !excluded.has(key);
  const { devicePatterns, machinePatterns } = buildDynamicStripPatterns(
    input.machineNames ?? [],
    input.deviceIds ?? [],
  );
  const findingCounts = new Map<ShareScanFindingCategory, number>();
  let totalHighRiskHits = 0;
  let ambiguousMedia = false;

  const bumpFinding = (category: ShareScanFindingCategory, delta = 1) => {
    findingCounts.set(category, (findingCounts.get(category) ?? 0) + delta);
    totalHighRiskHits += delta;
  };

  const scanAndRedactField = (raw: string, opts?: { htmlSafe?: boolean }): string => {
    let text = raw;
    if (hasEmbeddedImages(raw)) {
      bumpFinding("embedded_image");
      const stripped = stripEmbeddedMedia(raw);
      ambiguousMedia ||= stripped.ambiguous;
      text = stripped.clean;
    }
    // 1. High-risk pattern scan & replacement (`flagged`) runs across the full raw string.
    for (const rule of HIGH_RISK_PATTERNS) {
      let matched = 0;
      text = text.replace(rule.re, (...args) => {
        matched += 1;
        if (rule.preserveGroup1) {
          return `${String(args[1] ?? "")}${rule.replacement}`;
        }
        return rule.replacement;
      });
      if (matched > 0) bumpFinding(rule.category, matched);
    }
    text = text.replace(
      HIGH_ENTROPY_ASSIGNMENT_RE,
      (full, key: string, sep: string, value: string, quote: string) => {
        if (isStrictPlaceholderValue(value)) return full;
        if (shannonEntropy(value) < 3.3) return full;
        bumpFinding("high_entropy_assignment", 1);
        return `${key}${sep}[REDACTED]${quote}`;
      },
    );
    // 2. Baseline stripping (machine names, device IDs, absolute local paths, internal hosts/IPs, /link/wl1.*, emails).
    // For HTML artifacts, preserve `./assets/<relKey>` placeholders and tag structure against machine-name stripping.
    const savedPlaceholders: string[] = [];
    if (opts?.htmlSafe) {
      text = text.replace(HTML_ASSET_PLACEHOLDER_RE, (m) => {
        if (!permitted(m.slice("./assets/".length))) return "[image omitted]";
        const token = `\u0000OTTO_ASSET_${savedPlaceholders.length}\u0000`;
        savedPlaceholders.push(m);
        return token;
      });
    }
    for (const [re, replacement] of BASELINE_STRIP_PATTERNS) {
      text = text.replace(re, (...args) => {
        if (replacement.startsWith("$1")) {
          return `${String(args[1] ?? "")}${replacement.slice(2)}`;
        }
        return replacement;
      });
    }
    for (const [re, replacement] of devicePatterns) {
      text = text.replace(re, replacement);
    }
    if (opts?.htmlSafe) {
      text = applyMachinePatternsOutsideHtmlTags(text, machinePatterns);
      for (let idx = 0; idx < savedPlaceholders.length; idx++) {
        text = text.replaceAll(`\u0000OTTO_ASSET_${idx}\u0000`, savedPlaceholders[idx]!);
      }
    } else {
      for (const [re, replacement] of machinePatterns) {
        text = text.replace(re, replacement);
      }
    }
    return text;
  };

  // Scan FULL summary/titleOverride BEFORE clamping to 120 UTF-16 code units (prevents boundary
  // secret leakage, double-counting findings, and split UTF-16 surrogate pairs).
  const hitsBeforeSummary = totalHighRiskHits;
  const summary = scanAndRedactField(input.artifact.summary);
  const summaryHadHits = totalHighRiskHits > hitsBeforeSummary;

  const hasTitleOverride = typeof input.titleOverride === "string" && input.titleOverride.trim().length > 0;
  const hitsBeforeTitle = totalHighRiskHits;
  const title = hasTitleOverride
    ? clampUtf16Prefix(scanAndRedactField(input.titleOverride!.trim()), 120)
    : clampUtf16Prefix(summary.trim(), 120) || input.artifact.kind;
  const titleHadHits = hasTitleOverride && totalHighRiskHits > hitsBeforeTitle;

  const content = scanAndRedactField(input.artifact.content, { htmlSafe: isHtmlKind });
  const hitsBeforeFiles = totalHighRiskHits;
  const files = (input.artifact.files ?? []).slice(0, 200).map((f) => ({
    path: scanAndRedactField(f.path),
    ...(typeof f.insertions === "number" ? { insertions: f.insertions } : {}),
    ...(typeof f.deletions === "number" ? { deletions: f.deletions } : {}),
  }));
  const filesHadHits = totalHighRiskHits > hitsBeforeFiles;

  const hitsBeforeAssets = totalHighRiskHits;
  const assets: FrozenArtifactShareAsset[] = includeAssets
    ? (input.assetMetas ?? []).filter(a => permitted(a.relKey)).map((a) => ({
        relKey: a.relKey,
        mimeType: a.mimeType,
        caption: a.caption ? scanAndRedactField(a.caption) : null,
        byteLength: a.byteLength,
        sha256: a.sha256,
      }))
    : [];
  const captionHadHits = totalHighRiskHits > hitsBeforeAssets;

  const findings: ShareScanFinding[] = [...findingCounts.entries()]
    .filter(([, count]) => count > 0)
    .map(([category, count]) => ({ category, count }));
  const status: "clean" | "flagged" = findings.length > 0 ? "flagged" : "clean";

  const snapshot: FrozenArtifactShareSnapshot = {
    version: 1,
    artifactId: input.artifact.artifactId,
    kind,
    title,
    summary,
    content,
    baseSha: input.artifact.baseSha,
    headSha: input.artifact.headSha,
    files,
    assets,
    artifactCreatedAt: input.artifact.createdAt,
    frozenAt: nowMs,
    redactedHighRisk: status === "flagged",
  };

  // Review S13: include redacted title/summary/files/captions in owner confirmation preview, and
  // append an explicit truncation notice whenever `previewRaw` exceeds the 4,000-char cap.
  const previewHeader: string[] = [];
  if (isHtmlKind) {
    previewHeader.push("仅扫描文本，截图像素未自动脱敏。", "图片 " + (assets.map(a => a.relKey).join(", ") || "无"));
    if (findingCounts.has("embedded_image")) previewHeader.push("已移除内嵌媒体，请核对内容。");
  }
  if (titleHadHits) previewHeader.push(`Title: ${title}`);
  if (summaryHadHits) previewHeader.push(`Summary: ${summary}`);
  if ((filesHadHits || status === "flagged") && files.length > 0) {
    const shownFiles = files.slice(0, 20).map((f) => f.path);
    const extraFiles = files.length > 20 ? ` (+${files.length - 20} more)` : "";
    previewHeader.push(`Files: ${shownFiles.join(", ")}${extraFiles}`);
  }
  if (captionHadHits) {
    const caps = assets.filter((a) => a.caption).map((a) => `${a.relKey}: ${a.caption}`);
    if (caps.length > 0) previewHeader.push(`Captions: ${caps.join(" | ")}`);
  }
  const previewRaw = previewHeader.length > 0 ? `${previewHeader.join("\n")}\n\n${content}` : content;
  const PREVIEW_LIMIT = 4_000;
  const previewText =
    previewRaw.length > PREVIEW_LIMIT
      ? `${clampUtf16Prefix(previewRaw, PREVIEW_LIMIT)}\n\n… [Preview truncated: showing first ${PREVIEW_LIMIT.toLocaleString("en-US")} of ${previewRaw.length.toLocaleString("en-US")} chars / 预览已截断]`
      : previewRaw;
  return { status, findings, snapshot, previewText, ...(ambiguousMedia ? {ambiguousMedia:true} : {}) };
}
