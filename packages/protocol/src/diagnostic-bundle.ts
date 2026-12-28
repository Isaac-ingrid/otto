// No recursive redaction. Every exported leaf must come from a closed enum, a
// bounded integer, a boolean or a version with an exact numeric grammar.
interface DiagnosticMachine {
  online?: boolean;
  connector?: { version?: string; os?: string; node?: string };
  capabilities?: Record<string, boolean | undefined>;
  missing?: string[];
  agents: string[];
  agentCapabilities?: Record<string, Record<string, unknown>>;
  agentAuthStatus?: Record<string, string>;
}
const version = (v?: string) => typeof v === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,6}$/.test(v) ? v : null;
const count = (n?: number) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
const allowed = (v: unknown, values: string[]) => typeof v === "string" && values.includes(v) ? v : "unknown";

export function renderDiagnosticBundle(input: {
  cli?: string; steward?: string; node?: string; platform?: string; release?: string;
  machines?: DiagnosticMachine[]; migration?: number; commands?: number; wakes?: number;
  code?: string; stage?: string;
}): string {
  return JSON.stringify({
    cli: version(input.cli), steward: version(input.steward), node: version(input.node),
    os: allowed(input.platform, ["linux", "win32", "darwin"]), release: version(input.release),
    connectors: (input.machines ?? []).map(m => ({
      cli: version(m.connector?.version),
      node: version(m.connector?.node?.replace(/^v/, "")),
      os: allowed(m.connector?.os, ["linux", "darwin", "win32"]),
      capabilities: ["directoryBrowse", "workerDiff", "workerCheckpoint", "repoSkills", "worktreeAudit",
        "localProbes", "gitPrDiff", "patchRelay", "qualityGates", "premergeVerify", "accountOps",
        "inPlaceHandoff", "ownerTakeover", "artifactUpload"].filter(key => m.capabilities?.[key] === true),
      connection: m.online === undefined ? "unknown" : m.online === true ? "online" : "offline",
      agents: [...m.agents, ...m.missing ?? []].map(agent => ({
        agent: allowed(agent, ["pi", "codex", "claude-code", "opencode", "agentica", "command", "dsh", "zcode"]),
        installed: m.agents.includes(agent),
        auth: allowed(m.agentAuthStatus?.[agent], ["ready", "unauthenticated"]),
        readonly: m.agentCapabilities ? m.agentCapabilities[agent]?.readonly === true : null,
      })),
    })),
    failure: {
      code: allowed(input.code, ["ack_timeout", "expired", "rejected", "offline", "quota", "unauthenticated", "none"]),
      stage: allowed(input.stage, ["dispatch", "connect", "pair", "install", "none"]),
    },
    migration: count(input.migration), queue: { commands: count(input.commands), wakes: count(input.wakes) },
  }, null, 2) + "\n";
}
