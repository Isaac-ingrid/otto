// Stage 3 Zero-Token Local Probes (`~/.otto/probes/<script>`).
//
// Security invariants (honoring ADR-0022 & `hooks.ts`):
// - Probe scripts must reside strictly inside `<stateDir>/probes` (verified lexically and via
//   `realpathSync` to reject `..` traversal and symlinks pointing into repositories/outside).
// - Registration and SHA-256 approval live exclusively in `LocalStore` (`connector.sqlite`),
//   mutable only via the machine-local CLI (`otto probe`), NEVER from Steward wire commands.
// - At execution time, `runApprovedProbe` re-hashes live script bytes on disk (`timingSafeEqual`)
//   before running `execFile(scriptPath, [])` (`shell: false`, stdin closed, `OTTO_*` stripped).
// - Stdout is parsed into `ProbeOutput` (`{ triggered: boolean, summary?, data? }`); when
//   `triggered === false`, Steward finishes the routine fire with zero LLM tokens.
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ProbeNameSchema, ProbeOutputSchema, type ProbeOutput, type ProbeResult } from "@isaac2ingrid/protocol";
import { redactValue, runBoundedChild } from "./bounded-child.ts";
import type { ProxyConfig } from "./proxy.ts";
import { redactText } from "./redact.ts";

export const DEFAULT_PROBE_TIMEOUT_MS = 25_000;
const MAX_PROBE_BUFFER_BYTES = 1024 * 1024;

export interface StoredProbeConfig {
  probeName: string;
  script: string;
  approvedSha256: string | null;
  approvedAt: number | null;
}

export class ProbeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProbeConfigError";
  }
}

export function probesRootDir(stateDir: string): string {
  return join(stateDir, "probes");
}

function isContainedRelative(rel: string): boolean {
  if (!rel || rel === "." || rel === "..") return false;
  if (isAbsolute(rel)) return false;
  if (rel.startsWith(`..${sep}`) || rel.startsWith("../") || rel.startsWith("..\\")) return false;
  return true;
}

function hasCrlfShebang(realPath: string): boolean {
  try {
    const head = readFileSync(realPath).subarray(0, 256);
    if (head.byteLength < 3 || head[0] !== 0x23 || head[1] !== 0x21) return false; // "#!"
    const nl = head.indexOf(0x0a);
    const firstLine = nl >= 0 ? head.subarray(0, nl) : head;
    return firstLine.byteLength > 0 && firstLine[firstLine.byteLength - 1] === 0x0d; // "\r"
  } catch {
    return false;
  }
}

export function normalizeProbeScriptInput(
  stateDir: string,
  rawScript: string,
  options: { platform?: NodeJS.Platform } = {},
): { canonicalScript: string; realPath: string } {
  if (typeof rawScript !== "string" || rawScript.includes("\0")) {
    throw new ProbeConfigError("probe script path must be non-empty without NUL bytes");
  }
  const trimmed = rawScript.trim();
  if (!trimmed) throw new ProbeConfigError("probe script path must not be empty");
  const rootDir = resolve(probesRootDir(stateDir));
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootDir, trimmed);
  const lexicalRel = relative(rootDir, candidate);
  if (!isContainedRelative(lexicalRel)) {
    throw new ProbeConfigError(`probe script '${trimmed}' must reside inside ${rootDir}`);
  }
  if (!existsSync(rootDir) || !existsSync(candidate)) {
    throw new ProbeConfigError(`probe script '${trimmed}' does not exist in ${rootDir}`);
  }
  let realRoot: string;
  let realCandidate: string;
  try {
    realRoot = realpathSync(rootDir);
    realCandidate = realpathSync(candidate);
  } catch {
    throw new ProbeConfigError(`probe script '${trimmed}' could not be resolved in ${rootDir}`);
  }
  const realRel = relative(realRoot, realCandidate);
  if (!isContainedRelative(realRel)) {
    throw new ProbeConfigError(`probe script '${trimmed}' resolves outside ${rootDir} via symlink (forbidden)`);
  }
  const st = statSync(realCandidate);
  if (!st.isFile()) {
    throw new ProbeConfigError(`probe script '${trimmed}' must be a regular file inside ${rootDir}`);
  }
  const canonicalScript = lexicalRel.split(sep).join("/");
  const platform = options.platform ?? process.platform;
  const isNodeScript = /\.(?:mjs|cjs|js)$/i.test(canonicalScript);
  if (platform !== "win32") {
    if (hasCrlfShebang(realCandidate)) {
      throw new ProbeConfigError(
        `probe script '${canonicalScript}' has CRLF (\\r\\n) line endings on its '#!' shebang line; convert to LF line endings so Linux/POSIX can execute it`,
      );
    }
    if (!isNodeScript && (st.mode & 0o111) === 0) {
      throw new ProbeConfigError(
        `probe script '${canonicalScript}' is not executable; run 'chmod +x ${realCandidate}' on this machine`,
      );
    }
  }
  return {
    canonicalScript,
    realPath: realCandidate,
  };
}

export function computeProbeApprovalDigest(
  stateDir: string,
  probeName: string,
  script: string,
): { ok: true; sha256: string; canonicalScript: string; realPath: string } | { ok: false; reason: string } {
  if (!ProbeNameSchema.safeParse(probeName).success) {
    return { ok: false, reason: `invalid probe name '${probeName}'` };
  }
  try {
    const resolved = normalizeProbeScriptInput(stateDir, script);
    const bytes = readFileSync(resolved.realPath);
    const header = JSON.stringify({
      probeName,
      script: resolved.canonicalScript,
      byteLength: bytes.byteLength,
    });
    const sha256 = createHash("sha256")
      .update(header, "utf8")
      .update("\0", "utf8")
      .update(bytes)
      .digest("hex");
    return { ok: true, sha256, canonicalScript: resolved.canonicalScript, realPath: resolved.realPath };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function digestsMatch(expectedHex: string, actualHex: string): boolean {
  if (expectedHex.length !== actualHex.length || !/^[0-9a-f]+$/i.test(expectedHex) || !/^[0-9a-f]+$/i.test(actualHex)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(expectedHex.toLowerCase(), "utf8"), Buffer.from(actualHex.toLowerCase(), "utf8"));
}

export function verifyProbeApproval(
  stateDir: string,
  config: StoredProbeConfig | null | undefined,
): { approved: true; realPath: string; sha256: string } | { approved: false; code: "not_found" | "unapproved"; reason: string } {
  if (!config) {
    return { approved: false, code: "not_found", reason: "probe is not registered on this machine" };
  }
  const digest = computeProbeApprovalDigest(stateDir, config.probeName, config.script);
  if (!digest.ok) {
    return { approved: false, code: "unapproved", reason: digest.reason };
  }
  if (!config.approvedSha256) {
    return { approved: false, code: "unapproved", reason: "probe has not been approved yet" };
  }
  if (!digestsMatch(config.approvedSha256, digest.sha256)) {
    return {
      approved: false,
      code: "unapproved",
      reason: "probe script bytes changed since approval (SHA-256 mismatch)",
    };
  }
  return { approved: true, realPath: digest.realPath, sha256: digest.sha256 };
}

export function parseProbeStdout(stdout: string): ProbeOutput {
  const trimmed = stdout.trim();
  if (!trimmed) return { triggered: false };
  // Try parsing full stdout or last non-empty JSON line (`website-watch` / shell probe friendly).
  const candidates = [trimmed];
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1) candidates.push(lines[lines.length - 1]!);

  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate);
      const checked = ProbeOutputSchema.safeParse(parsed);
      if (checked.success) return checked.data;
      if (typeof parsed === "object" && parsed !== null && "triggered" in parsed) {
        const p = parsed as Record<string, unknown>;
        return {
          triggered: Boolean(p.triggered),
          ...(typeof p.summary === "string" ? { summary: p.summary.slice(0, 1000) } : {}),
          ...("data" in p ? { data: p.data } : {}),
        };
      }
    } catch {
      // fall through
    }
  }
  // Plain-text convention: non-empty output without JSON triggers with trimmed text as summary.
  return { triggered: true, summary: trimmed.slice(0, 1000) };
}

export async function runApprovedProbe(options: {
  stateDir: string;
  config: StoredProbeConfig | null | undefined;
  cwd?: string;
  proxy?: ProxyConfig | null;
  secrets?: Iterable<string>;
  timeoutMs?: number;
}): Promise<ProbeResult> {
  const secrets = [...(options.secrets ?? [])];
  const verified = verifyProbeApproval(options.stateDir, options.config);
  if (!verified.approved) {
    return {
      ok: false,
      code: verified.code,
      message: redactText(verified.reason, secrets).slice(0, 320),
    };
  }

  const probeName = options.config!.probeName;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probeStateDir = join(options.stateDir, "probe-state", probeName);
  mkdirSync(probeStateDir, { recursive: true });
  const cwd = options.cwd ?? probeStateDir;

  const res = await runBoundedChild({
    command: verified.realPath,
    args: [],
    cwd,
    timeoutMs,
    maxOutputBytes: MAX_PROBE_BUFFER_BYTES,
    proxy: options.proxy,
    extraEnv: { PROBE_STATE_DIR: probeStateDir },
    ensureNodeInPath: true,
    extraSecrets: secrets,
  });

  if (res.timedOut) {
    return {
      ok: false,
      code: "probe_timeout",
      message: `probe '${probeName}' timed out after ${timeoutMs}ms`,
    };
  }
  if (!res.ok) {
    const detail = (res.stderr || res.stdout || res.errorMessage || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 300);
    return {
      ok: false,
      code: "probe_failed",
      message: detail || `probe '${probeName}' exited non-zero`,
    };
  }
  const output = parseProbeStdout(res.stdout);
  return {
    ok: true,
    probeName,
    output: {
      triggered: output.triggered,
      ...(output.summary !== undefined ? { summary: redactText(output.summary, secrets).slice(0, 1000) } : {}),
      ...(output.data !== undefined ? { data: redactValue(output.data, secrets) } : {}),
    },
    durationMs: res.durationMs,
  };
}
