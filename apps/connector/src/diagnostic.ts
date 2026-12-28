import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { release } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { renderDiagnosticBundle } from "@isaac2ingrid/protocol";
import { resolveExecutableLaunch, launchCheck, piCommandFromEnv } from "./pi-launch.ts";
import { claudeCommandFromEnv } from "./claude-adapter.ts";
import { codexCommandFromEnv } from "./codex-adapter.ts";
import { VERSION } from "./version.ts";

export function doctorBundle(dir: string, destination?: string) {
  const path = join(dir, "connector.sqlite");
  let commands: number | undefined;
  if (existsSync(path)) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      commands = Number(db.prepare("SELECT count(*) n FROM command WHERE state IN ('accepted','sending')").get()?.n);
    } finally { db.close(); }
  }
  // No agent execution or inspection of personal credentials. Authentication
  // and live connectivity are available from the workspace hello projection.
  const agents: string[] = [], missing: string[] = [];
  for (const [name, command] of Object.entries({
    pi: piCommandFromEnv() ?? ["pi"], codex: codexCommandFromEnv() ?? ["codex"],
    "claude-code": claudeCommandFromEnv() ?? ["claude"], opencode: ["opencode"], agentica: ["agentica"],
  })) {
    (launchCheck(resolveExecutableLaunch(command)).ok ? agents : missing).push(name);
  }
  const text = renderDiagnosticBundle({ cli: VERSION, node: process.versions.node, platform: process.platform,
    release: release().split("-")[0], commands, machines: [{ agents, missing }] });
  process.stdout.write(text);
  if (destination) writeFileSync(destination, text, { mode: 0o600, flag: "wx" });
}
