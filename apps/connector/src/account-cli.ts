// Local CLI handler for `otto account list|add|login|enable|disable|remove` (ADR-0028).
// Extracted from cli.ts to keep the main CLI entrypoint lean while preserving exact UX.
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { ACCOUNT_V1_AGENTS, type AccountV1Agent } from "@isaac2ingrid/protocol";
import { LocalStore } from "./store.ts";
import { claudeCommandFromEnv, probeClaudeAuthStatus } from "./claude-adapter.ts";
import { codexCommandFromEnv, MACOS_CODEX_APP_PATHS, probeCodexAuthStatus, resolveDefaultCodexCommand } from "./codex-adapter.ts";
import { launchCheck, resolveExecutableLaunch } from "./pi-launch.ts";
import {
  AccountError,
  addAccountSlot,
  isSupportedAccountAgent,
  removeAccountSlot,
  setAccountSlotEnabled,
  summarizeAgentAccounts,
} from "./accounts.ts";
import { AccountLoginManager, CODEX_DEVICE_CODE_PREREQ_HINT, runInteractiveAccountLogin } from "./account-login.ts";

export interface AccountCliDeps {
  stateDir: () => string;
  takeFlag: (argv: string[], flag: string) => { present: boolean; value?: string; rest: string[] };
  fail: (message: string) => never;
  usage: () => never;
  noteServiceRestart: () => Promise<void>;
}

/** Zero-subprocess installation check (matching `otto status`); avoids spawning 5 CLIs on `otto account list`. */
function resolveInstalledAgentArgv(agent: AccountV1Agent): string[] | null {
  const candidates: string[][] =
    agent === "codex"
      ? [codexCommandFromEnv() ?? ["codex"], ...(process.platform === "darwin" ? MACOS_CODEX_APP_PATHS.filter(existsSync).map((p) => [p]) : [])]
      : [claudeCommandFromEnv() ?? ["claude"]];
  const isExecFile = (p: string) => { try { accessSync(p, constants.X_OK); return !statSync(p).isDirectory(); } catch { return false; } };
  const posixDirs = (process.env.PATH ?? "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin").split(":").map((d) => d.trim()).filter(Boolean);
  for (const cmd of candidates) {
    const resolved = resolveExecutableLaunch(cmd);
    const head = resolved.argv[0];
    if (resolved.error || !head) continue;
    if (process.platform === "win32" ? launchCheck(resolved).ok : /[\\/]/.test(head) ? isExecFile(head) : posixDirs.some((d) => isExecFile(join(d, head)))) {
      return resolved.argv;
    }
  }
  return null;
}

function requireAgentSlot(rest: string[], usageText: string, fail: (msg: string) => never): [string, string] {
  const [agent, slot, ...extra] = rest;
  if (!agent || !slot || extra.length > 0) fail(`usage: ${usageText}`);
  return [agent, slot];
}

function parsePriorityFlag(present: boolean, value: string | undefined, fail: (msg: string) => never): number | undefined {
  if (!present) return undefined;
  if (!value || !/^-?\d+$/.test(value)) fail("--priority requires an integer");
  return Number.parseInt(value, 10);
}

export async function runAccountCommand(argv: string[], deps: AccountCliDeps): Promise<void> {
  const dir = deps.stateDir();
  const sub = argv[0] ?? "list";
  const store = new LocalStore(join(dir, "connector.sqlite"));
  try {
    if (sub === "list") {
      const filterAgent = argv[1];
      if (filterAgent !== undefined && !isSupportedAccountAgent(filterAgent)) {
        deps.fail(`unsupported agent '${filterAgent}' (expected codex or claude-code)`);
      }
      const targetAgents: readonly AccountV1Agent[] = filterAgent ? [filterAgent] : ACCOUNT_V1_AGENTS;
      const installed = targetAgents.flatMap((agent) => {
        const cliArgv = resolveInstalledAgentArgv(agent);
        if (!cliArgv) return [];
        return [{
          kind: agent,
          fallbackAuthProbe: () => (agent === "codex" ? probeCodexAuthStatus(cliArgv) : probeClaudeAuthStatus(cliArgv)),
        }];
      });
      const summaries = summarizeAgentAccounts({ store, installedAgents: installed }).filter(
        (s) => !filterAgent || s.agent === filterAgent,
      );
      if (summaries.length === 0) {
        console.log("accounts: none configured or detected");
        return;
      }
      const rowsByKey = new Map(
        store.listAccountRows(filterAgent, { includeRemoved: false }).map((r) => [`${r.agent}:${r.slot}`, r]),
      );
      for (const s of summaries) {
        const row = rowsByKey.get(`${s.agent}:${s.slot}`);
        const stateParts = [
          s.enabled ? "enabled" : "disabled",
          s.managed ? "managed" : "external",
          `priority=${s.priority}`,
          s.needsSignIn ? "needs-sign-in" : `auth=${s.authStatus}`,
          ...(row?.authMode ? [`mode=${row.authMode}`] : []),
        ];
        console.log(`${s.agent}:${s.slot} (${stateParts.join(", ")})`);
      }
      return;
    }

    if (sub === "add") {
      const { present: dirPresent, value: dirFlag, rest: afterDir } = deps.takeFlag(argv.slice(1), "--dir");
      const { present: prioPresent, value: prioFlag, rest } = deps.takeFlag(afterDir, "--priority");
      const [agent, slot] = requireAgentSlot(rest, "otto account add <codex|claude-code> <slot> [--dir <path>] [--priority <n>]", deps.fail);
      if (dirPresent && !dirFlag) deps.fail("--dir requires a directory path");
      const priority = parsePriorityFlag(prioPresent, prioFlag, deps.fail);
      const { row } = addAccountSlot({
        store,
        stateDir: dir,
        agent,
        slot,
        ...(dirFlag ? { dir: dirFlag } : {}),
        ...(priority !== undefined ? { priority } : {}),
        warn: (msg) => console.warn(`otto: warning: ${msg}`),
      });
      console.log(
        `account '${row.agent}:${row.slot}' added (${row.managed ? "managed" : "external"}, priority=${row.priority}, ${row.needsSignIn ? "needs sign-in — run `otto account login " + row.agent + " " + row.slot + "`" : "ready"})`,
      );
      console.log(
        'note: profiles on this machine without a pinned `account` will automatically spread across ready slots (including default); pin `account: "default"` on a profile to keep single-slot routing.',
      );
      await deps.noteServiceRestart();
      return;
    }

    if (sub === "login") {
      const deviceAuth = argv.includes("--device-auth");
      const [agent, slot] = requireAgentSlot(
        argv.slice(1).filter((a) => a !== "--device-auth"),
        "otto account login <codex|claude-code> <slot> [--device-auth]",
        deps.fail,
      );
      if (!isSupportedAccountAgent(agent)) deps.fail(`unsupported agent '${agent}' (expected codex or claude-code)`);
      if (slot === "default") {
        deps.fail(`use native '${agent === "codex" ? "codex login" : "claude auth login"}' for the system default slot`);
      }
      if (deviceAuth) {
        if (agent !== "codex") deps.fail("--device-auth is currently supported only for 'codex'");
        console.log(`note: ${CODEX_DEVICE_CODE_PREREQ_HINT}`);
        const mgr = new AccountLoginManager({ store, stateDir: dir, codexCommand: () => resolveDefaultCodexCommand() });
        const { challenge, completion } = await mgr.startCodexDeviceLogin(slot);
        console.log(`verification URL: ${challenge.verificationUrl}`);
        console.log(`one-time code:    ${challenge.userCode}`);
        console.log("waiting for browser authorization (up to 15m)...");
        const outcome = await completion;
        if (outcome.status !== "completed") deps.fail(outcome.message ?? `device-code login ended with status '${outcome.status}'`);
      } else {
        const command = agent === "codex" ? resolveDefaultCodexCommand() : (claudeCommandFromEnv() ?? ["claude"]);
        await runInteractiveAccountLogin({ store, stateDir: dir, agent, slot, command });
      }
      console.log(`account '${agent}:${slot}' signed in and ready`);
      await deps.noteServiceRestart();
      return;
    }

    if (sub === "enable" || sub === "disable") {
      const force = argv.includes("--force");
      const { present: prioPresent, value: prioFlag, rest } = deps.takeFlag(
        argv.slice(1).filter((a) => a !== "--force"),
        "--priority",
      );
      const [agent, slot] = requireAgentSlot(
        rest,
        `otto account ${sub} <codex|claude-code> <slot>${sub === "disable" ? " [--force]" : " [--priority <n>]"}`,
        deps.fail,
      );
      const priority = parsePriorityFlag(prioPresent, prioFlag, deps.fail);
      const row = setAccountSlotEnabled({
        store,
        agent,
        slot,
        enabled: sub === "enable",
        ...(priority !== undefined ? { priority } : {}),
        force,
      });
      console.log(`account '${row.agent}:${row.slot}': ${row.enabled ? "enabled" : "disabled"} (priority=${row.priority})`);
      await deps.noteServiceRestart();
      return;
    }

    if (sub === "remove") {
      const force = argv.includes("--force");
      const purgeHistory = argv.includes("--purge-history");
      const [agent, slot] = requireAgentSlot(
        argv.slice(1).filter((a) => a !== "--force" && a !== "--purge-history"),
        "otto account remove <codex|claude-code> <slot> [--purge-history] [--force]",
        deps.fail,
      );
      const res = await removeAccountSlot({ store, stateDir: dir, agent, slot, purgeHistory, force });
      const detail = res.tombstoned.managed
        ? purgeHistory
          ? "managed directory purged"
          : res.historyPreserved
            ? "credentials cleared, session transcripts preserved"
            : "credentials cleared"
        : "external directory unbound (files untouched)";
      console.log(`account '${agent}:${slot}' removed (${detail})`);
      await deps.noteServiceRestart();
      return;
    }

    deps.usage();
  } catch (err) {
    if (err instanceof AccountError) deps.fail(err.message);
    throw err;
  } finally {
    store.close();
  }
}
