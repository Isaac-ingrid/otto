#!/usr/bin/env node
// Fake `codex` CLI for CodexAdapter and WorkerManager contract tests.
// Simulates `codex --version`, `codex exec --json`, and `codex exec resume --json`.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  process.stdout.write("codex-cli 0.170.0\n");
  process.exit(0);
}

if (argv[0] === "login" && argv[1] === "status") {
  const mode = process.env.FAKE_CODEX_AUTH_STATUS ?? "ready";
  if (mode === "unauthenticated") {
    process.stdout.write("Not logged in\n");
    process.exit(1);
  }
  if (mode === "unknown") {
    process.stdout.write("codex status unavailable\n");
    process.exit(0);
  }
  process.stdout.write("Logged in using ChatGPT\n");
  process.exit(0);
}

if (argv[0] === "login" && argv[1] === "--device-auth") {
  const cfgPath = process.env.FAKE_CODEX_DEVICE_AUTH;
  const cfg = cfgPath && existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
  const url = cfg.url ?? "https://auth.openai.com/codex/device";
  const code = cfg.code ?? "ABCD-EFGH";
  (async () => {
    if (cfg.chunked) {
      process.stdout.write(`\x1b[36mFollow steps to sign in:\x1b[0m\n1. Open ${url}\n2. Enter this one-time code\n   ${code.slice(0, 5)}`);
      await new Promise((r) => setTimeout(r, 30));
      process.stdout.write(`${code.slice(5)}\n`);
    } else {
      process.stdout.write(`Open ${url}\nEnter this one-time code (expires in 15 minutes)\n  ${code}\n`);
    }
    if (cfg.hangMs) {
      await new Promise((r) => setTimeout(r, cfg.hangMs));
    }
    if (typeof cfg.exitCode === "number" && cfg.exitCode !== 0) {
      if (cfg.corruptBeforeExit && process.env.CODEX_HOME) {
        writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "{\"corrupt\":true}");
      }
      process.exit(cfg.exitCode);
    }
    if (!cfg.skipWriteAuth && process.env.CODEX_HOME) {
      const authPayload = cfg.authJson ?? {
        auth_mode: "chatgpt",
        tokens: {
          account_id: cfg.accountId ?? "acct_plus_a",
          refresh_token: cfg.refreshToken ?? "rt_plus_a",
          access_token: cfg.accessToken ?? "at_plus_a",
        },
      };
      mkdirSync(process.env.CODEX_HOME, { recursive: true });
      writeFileSync(join(process.env.CODEX_HOME, "auth.json"), JSON.stringify(authPayload));
    }
    process.exit(0);
  })();
} else {

const argvLog = process.env.FAKE_CODEX_ARGV_LOG;
if (argvLog) {
  mkdirSync(dirname(argvLog), { recursive: true });
  appendFileSync(argvLog, JSON.stringify(argv) + "\n");
}

const scriptPath = process.env.FAKE_CODEX_SCRIPT;
const scenario = scriptPath ? JSON.parse(readFileSync(scriptPath, "utf8")) : { runs: [[]] };

let runIndex = 0;
if (scriptPath) {
  const counterPath = `${scriptPath}.run-idx`;
  if (existsSync(counterPath)) {
    runIndex = Number.parseInt(readFileSync(counterPath, "utf8"), 10) || 0;
  }
  writeFileSync(counterPath, String(runIndex + 1));
}

const isResume = argv[0] === "exec" && argv[1] === "resume";
let sessionId = "019a0000-0000-7000-8000-000000000001";
if (isResume) {
  // Resume session id sits right before trailing `-`
  const dashIdx = argv.lastIndexOf("-");
  if (dashIdx > 2 && argv[dashIdx - 1] && !argv[dashIdx - 1].startsWith("-")) {
    sessionId = argv[dashIdx - 1];
  }
} else if (scenario.startup?.threadId) {
  sessionId = scenario.startup.threadId;
}

const imagePaths = [];
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "-i" && argv[i + 1]) {
    imagePaths.push({ path: argv[i + 1], exists: existsSync(argv[i + 1]) });
  }
}

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});

process.stdin.on("end", async () => {
  const promptLog = process.env.FAKE_CODEX_LOG;
  if (promptLog) {
    mkdirSync(dirname(promptLog), { recursive: true });
    appendFileSync(
      promptLog,
      JSON.stringify({ prompt, argv, imagePaths, stdinEnded: true, codexHome: process.env.CODEX_HOME ?? null }) + "\n",
    );
  }

  const startup = scenario.startup ?? {};
  if (startup.delayMs) await new Promise((r) => setTimeout(r, startup.delayMs));
  if (typeof startup.exit === "number") {
    if (startup.stderr) process.stderr.write(String(startup.stderr) + "\n");
    process.exit(startup.exit);
  }
  if (startup.preInitError) {
    process.stdout.write(JSON.stringify({ type: "error", message: startup.preInitError }) + "\n");
    process.exit(1);
  }

  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: sessionId }) + "\n");
  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\n");

  const codexHome = process.env.CODEX_HOME;
  let rolloutFile = null;
  if (codexHome) {
    const dir = join(codexHome, "sessions", "2026", "11", "18");
    mkdirSync(dir, { recursive: true });
    rolloutFile = join(dir, `rollout-2026-11-18T00-00-00-${sessionId}.jsonl`);
    if (!existsSync(rolloutFile)) {
      appendFileSync(
        rolloutFile,
        JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd: process.cwd(), cli_version: "0.170.0" } }) + "\n",
      );
    }
    const rolloutModel = startup.rolloutModel ?? "gpt-5.4";
    appendFileSync(
      rolloutFile,
      JSON.stringify({ type: "turn_context", payload: { model: rolloutModel, approval_policy: "never" } }) + "\n" +
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/work</cwd>\n</environment_context>" }] },
        }) + "\n" +
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] },
        }) + "\n" +
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: prompt } }) + "\n",
    );
  }

  const runs = Array.isArray(scenario.runs) ? scenario.runs : [[]];
  const steps = runs[runIndex] ?? [];
  let customEnd = false;

  for (const step of steps) {
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    if (step.noTurnCompleted) customEnd = true;
    if (typeof step.exit === "number") {
      process.exit(step.exit);
    }
    if (step.emit) {
      process.stdout.write(JSON.stringify(step.emit) + "\n");
      if (rolloutFile && step.emit.type === "item.completed" && step.emit.item?.type === "agent_message") {
        appendFileSync(
          rolloutFile,
          JSON.stringify({
            type: "event_msg",
            payload: { type: "agent_message", message: step.emit.item.text },
          }) + "\n" +
            JSON.stringify({
              type: "response_item",
              payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: step.emit.item.text }] },
            }) + "\n",
        );
      }
      if (step.emit.type === "turn.completed" || step.emit.type === "turn.failed") {
        customEnd = true;
      }
    }
  }

  if (!customEnd) {
    process.stdout.write(
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 420, cached_input_tokens: 100, output_tokens: 80 },
      }) + "\n",
    );
  }
});
}
