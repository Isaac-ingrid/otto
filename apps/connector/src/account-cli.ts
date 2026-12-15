// Local CLI handler for `otto account list|add|login|enable|disable|remove` (ADR-0028).
// Extracted from cli.ts to keep the main CLI entrypoint lean while preserving exact UX.
import { join } from "node:path";
import { LocalStore } from "./store.ts";
import { claudeCommandFromEnv, detectClaude } from "./claude-adapter.ts";
import { detectCodex, resolveDefaultCodexCommand } from "./codex-adapter.ts";
import {
  AccountError,
  addAccountSlot,
  isSupportedAccountAgent,
  removeAccountSlot,
  setAccountSlotEnabled,
  summarizeAgentAccounts,
} from "./accounts.ts";
import {
  AccountLoginManager,
  CODEX_DEVICE_CODE_PREREQ_HINT,
  runInteractiveAccountLogin,
} from "./account-login.ts";

export interface AccountCliDeps {
  stateDir: () => string;
  takeFlag: (argv: string[], flag: string) => { present: boolean; value?: string; rest: string[] };
  fail: (message: string) => never;
  usage: () => never;
  noteServiceRestart: () => Promise<void>;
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
      const claude = detectClaude();
      const codex = detectCodex();
      const installed = [
        ...(codex.installed ? [{ kind: "codex", ...(codex.authStatus ? { authStatus: codex.authStatus } : {}) }] : []),
        ...(claude.installed ? [{ kind: "claude-code", ...(claude.authStatus ? { authStatus: claude.authStatus } : {}) }] : []),
      ];
      const summaries = summarizeAgentAccounts({ store, installedAgents: installed }).filter(
        (s) => !filterAgent || s.agent === filterAgent,
      );
      if (summaries.length === 0) {
        console.log("accounts: none configured or detected");
        return;
      }
      for (const s of summaries) {
        const row = store.getAccountRow(s.agent, s.slot);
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
      const [agent, slot, ...extra] = rest;
      if (!agent || !slot || extra.length > 0) {
        deps.fail("usage: otto account add <codex|claude-code> <slot> [--dir <path>] [--priority <n>]");
      }
      if (dirPresent && !dirFlag) deps.fail("--dir requires a directory path");
      let priority: number | undefined;
      if (prioPresent) {
        if (!prioFlag || !/^-?\d+$/.test(prioFlag)) deps.fail("--priority requires an integer");
        priority = Number.parseInt(prioFlag, 10);
      }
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
        "note: profiles on this machine without a pinned `account` will automatically spread across ready slots (including default); pin `account: \"default\"` on a profile to keep single-slot routing.",
      );
      await deps.noteServiceRestart();
      return;
    }

    if (sub === "login") {
      const deviceAuth = argv.includes("--device-auth");
      const rest = argv.slice(1).filter((a) => a !== "--device-auth");
      const [agent, slot, ...extra] = rest;
      if (!agent || !slot || extra.length > 0) {
        deps.fail("usage: otto account login <codex|claude-code> <slot> [--device-auth]");
      }
      if (!isSupportedAccountAgent(agent)) {
        deps.fail(`unsupported agent '${agent}' (expected codex or claude-code)`);
      }
      if (slot === "default") {
        deps.fail(`use native '${agent === "codex" ? "codex login" : "claude auth login"}' for the system default slot`);
      }
      if (deviceAuth) {
        if (agent !== "codex") {
          deps.fail("--device-auth is currently supported only for 'codex'");
        }
        console.log(`note: ${CODEX_DEVICE_CODE_PREREQ_HINT}`);
        const mgr = new AccountLoginManager({
          store,
          stateDir: dir,
          codexCommand: () => resolveDefaultCodexCommand(),
        });
        const { challenge, completion } = await mgr.startCodexDeviceLogin(slot);
        console.log(`verification URL: ${challenge.verificationUrl}`);
        console.log(`one-time code:    ${challenge.userCode}`);
        console.log("waiting for browser authorization (up to 15m)...");
        const outcome = await completion;
        if (outcome.status !== "completed") {
          deps.fail(outcome.message ?? `device-code login ended with status '${outcome.status}'`);
        }
        console.log(`account 'codex:${slot}' signed in and ready`);
        await deps.noteServiceRestart();
        return;
      }
      const command = agent === "codex" ? resolveDefaultCodexCommand() : (claudeCommandFromEnv() ?? ["claude"]);
      await runInteractiveAccountLogin({
        store,
        stateDir: dir,
        agent,
        slot,
        command,
      });
      console.log(`account '${agent}:${slot}' signed in and ready`);
      await deps.noteServiceRestart();
      return;
    }

    if (sub === "enable" || sub === "disable") {
      const force = argv.includes("--force");
      const withoutForce = argv.slice(1).filter((a) => a !== "--force");
      const { present: prioPresent, value: prioFlag, rest } = deps.takeFlag(withoutForce, "--priority");
      const [agent, slot, ...extra] = rest;
      if (!agent || !slot || extra.length > 0) {
        deps.fail(`usage: otto account ${sub} <codex|claude-code> <slot>${sub === "disable" ? " [--force]" : " [--priority <n>]"}`);
      }
      let priority: number | undefined;
      if (prioPresent) {
        if (!prioFlag || !/^-?\d+$/.test(prioFlag)) deps.fail("--priority requires an integer");
        priority = Number.parseInt(prioFlag, 10);
      }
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
      const rest = argv.slice(1).filter((a) => a !== "--force" && a !== "--purge-history");
      const [agent, slot, ...extra] = rest;
      if (!agent || !slot || extra.length > 0) {
        deps.fail("usage: otto account remove <codex|claude-code> <slot> [--purge-history] [--force]");
      }
      const res = removeAccountSlot({
        store,
        stateDir: dir,
        agent,
        slot,
        purgeHistory,
        force,
      });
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
