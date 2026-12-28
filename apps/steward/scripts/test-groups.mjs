// Parallel test-group runner (why: apps/steward's vitest config runs files one at a time —
// one workerd instance backs every file and the DO's SQLite plus the node-side Feishu mock
// are shared mutable state — so a serial pass took ~3.5 min while mostly waiting on
// real-time alarm cadence at ~50% CPU). Each group below is its own vitest *process*:
// it loads vitest.config.ts independently, so it gets its own workerd instance and its own
// Feishu mock state, and files inside the group still run one at a time exactly as before.
//
// Files are assigned greedily (longest measured cost into the lightest group) from the
// COST table below, so the slowest group bounds wall time. Unknown files default to
// DEFAULT_COST until the next successful full refresh (pnpm test:node --update-cost).
//
// - `node scripts/test-groups.mjs`                 → balanced parallel groups
// - `node scripts/test-groups.mjs <vitest args…>`  → one plain serial `vitest run` (single
//   process, same semantics as before this runner) — used for single-file debugging.
// - STEWARD_TEST_GROUPS=n                           → force the group count (default: scales
//   with CPUs; these tests wait on real-time alarms more than they burn CPU).
// - STEWARD_TEST_RUNTIME=node / --runtime=node      → run the same suite against the Node host
//   (vitest.node.config.ts + node-host/testing/) instead of workerd (cross-platform on Windows & macOS/Linux).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const testDir = path.join(root, "test");
// Spawn the JS entry with Node: Windows cannot exec pnpm's extensionless .bin shim.
const vitestBin = path.join(root, "node_modules", "vitest", "vitest.mjs");

// Seconds per main file from Vitest JSON (endTime - startTime, rounded to ms).
// Measured on Node 24 (6 groups, minimum 1 ms). Fresh-deploy runs separately.
const COST = {
  "account-ops.test.ts": 3.504,
  "account-slots.test.ts": 1.253,
  "account-views.test.ts": 1.769,
  "activity-review.test.ts": 0.837,
  "advisor-committee.test.ts": 0.854,
  "agent-model.test.ts": 4.765,
  "alarm.test.ts": 2.164,
  "ambient-loop.test.ts": 15.234,
  "api-v1.test.ts": 11.438,
  "artifact-sandbox.test.ts": 0.011,
  "artifact-shares.test.ts": 5.698,
  "autoloop-governance.test.ts": 1.062,
  "bounded-media.test.ts": 0.291,
  "budget.test.ts": 24.442,
  "card-actions-deferred.test.ts": 9.717,
  "card-snapshots.test.ts": 0.005,
  "composer-model.test.ts": 1.262,
  "consultations.test.ts": 3.787,
  "continuation.test.ts": 1.469,
  "continuous-hardening.test.ts": 1.111,
  "control-plane.test.ts": 2.663,
  "council-playbook.test.ts": 2.098,
  "crash-window.test.ts": 4.919,
  "deployment-auth.test.ts": 1.113,
  "directory-browse.test.ts": 2.593,
  "directory-registration.test.ts": 4.263,
  "dispatch.test.ts": 3.322,
  "e2e-loop.test.ts": 18.967,
  "event-ack-contract.test.ts": 0.338,
  "event-inbox-recovery.test.ts": 1.729,
  "events.test.ts": 1.079,
  "external-artifact-feedback.test.ts": 3.266,
  "external-bots.test.ts": 4.12,
  "fanout-committee.test.ts": 1.997,
  "fanout-guards-grid.test.ts": 1.23,
  "fanout-plan-approval.test.ts": 5.787,
  "handoff.test.ts": 0.006,
  "handshake.test.ts": 0.853,
  "heartbeat.test.ts": 0.32,
  "history-relay.test.ts": 15.629,
  "html-artifacts.test.ts": 1.453,
  "in-place-handoff-regressions.test.ts": 8.269,
  "in-place-handoff.test.ts": 4.244,
  "inbound-adapters-recipes.test.ts": 4.226,
  "intent-watches.test.ts": 1.499,
  "intervention.test.ts": 25.024,
  "ledger.test.ts": 4.156,
  "llm-reply.test.ts": 18.938,
  "local-first-delegation.test.ts": 4.608,
  "machine-drain.test.ts": 3.406,
  "machine-resources.test.ts": 0.603,
  "machine-status.test.ts": 2.35,
  "model-connection.test.ts": 0.539,
  "model-draft.test.ts": 1.314,
  "model-import.test.ts": 0.023,
  "model-key.test.ts": 0.208,
  "model-switch.test.ts": 6.257,
  "node-host-client-ip.test.ts": 0.002,
  "notes.test.ts": 26.435,
  "offline-dispatch.test.ts": 6.661,
  "ops-gates-manifest.test.ts": 12.77,
  "ops-storage-health.test.ts": 0.923,
  "orchestration-watchdog.test.ts": 2.098,
  "outbound-webhooks.test.ts": 6.999,
  "outbox.test.ts": 1.725,
  "owner-api-boundaries.test.ts": 2.416,
  "owner-handoff.test.ts": 3.385,
  "owner-notices.test.ts": 0.003,
  "owner-takeover.test.ts": 3.858,
  "pairing.test.ts": 6.395,
  "parallel-premerge.test.ts": 2.302,
  "pr-blind-review.test.ts": 0.703,
  "pr-consent.test.ts": 70.686,
  "pr-evidence.test.ts": 0.025,
  "pr-failure-detail.test.ts": 0.021,
  "pr-review-conflict.test.ts": 0.018,
  "pr-watch-api.test.ts": 1.401,
  "pr-watch-approval.test.ts": 1.763,
  "pr-watch-diagnosis.test.ts": 1.393,
  "pr-watch-feedback.test.ts": 1.402,
  "pr-watch-intent.test.ts": 0.005,
  "pr-watch-tools.test.ts": 9.687,
  "pr-watch.test.ts": 1.071,
  "profiles-artifacts.test.ts": 0.853,
  "projects-api.test.ts": 3.046,
  "projects-benchmark.test.ts": 1.699,
  "projects-brief.test.ts": 2.142,
  "projects-confirm-grid.test.ts": 1.038,
  "projects-decision-grid.test.ts": 6.793,
  "projects-dep-delivery.test.ts": 1.552,
  "projects-dep-gate.test.ts": 1.517,
  "projects-dep-satisfy.test.ts": 1.509,
  "projects-ledger.test.ts": 0.417,
  "projects-owner-workflow.test.ts": 1.824,
  "projects-tools.test.ts": 5.316,
  "projects-workspace.test.ts": 1.604,
  "proposals.test.ts": 4.466,
  "push-relay.test.ts": 0.017,
  "push.test.ts": 1.124,
  "quality-gates.test.ts": 0.878,
  "quiet-policy.test.ts": 1.215,
  "quota-cooldown.test.ts": 0.61,
  "race-and-verifier-reuse.test.ts": 1.617,
  "raw-process-page.test.ts": 1.012,
  "reconcile.test.ts": 1.956,
  "relay.test.ts": 4.625,
  "repo-skills.test.ts": 1.793,
  "report-merge.test.ts": 18.673,
  "report-template.test.ts": 0.006,
  "review-followup-local.test.ts": 0.515,
  "review-regressions.test.ts": 19.296,
  "review-repair.test.ts": 5.359,
  "role-skills-benchmark.test.ts": 1.614,
  "role-skills-injection.test.ts": 1.559,
  "role-skills-ledger.test.ts": 2.288,
  "roles-api.test.ts": 1.889,
  "roles-benchmark.test.ts": 1.897,
  "roles-ledger.test.ts": 0.351,
  "roles-messages.test.ts": 3.939,
  "roles-routing.test.ts": 9.315,
  "roles-runtime.test.ts": 3.707,
  "roles-security-regressions.test.ts": 15.326,
  "roles-workspace-and-limits.test.ts": 2.213,
  "rotation.test.ts": 0.577,
  "routes-audit.test.ts": 20.425,
  "routines.test.ts": 12.394,
  "routing.test.ts": 46.813,
  "schema.test.ts": 2.093,
  "search.test.ts": 3.245,
  "session-revocation.test.ts": 1.308,
  "slack-loop.test.ts": 4.009,
  "stall-reap.test.ts": 10.889,
  "steward-model-resilience.test.ts": 1.285,
  "telemetry.test.ts": 1.719,
  "thread-archive-cleanup.test.ts": 7.278,
  "thread-conversations.test.ts": 26.486,
  "thread-subscription.test.ts": 2.966,
  "thread-subtopics-api.test.ts": 4.658,
  "three-way-stop.test.ts": 3.163,
  "turn-stop.test.ts": 4.002,
  "ui-account-slots.test.ts": 0.203,
  "ui-modules.test.ts": 0.322,
  "ui-session.test.ts": 0.008,
  "verify-sweep-grid.test.ts": 4.024,
  "wake-lease.test.ts": 1.012,
  "watchdog-llm.test.ts": 2.765,
  "web-auth.test.ts": 2.128,
  "web-pages.test.ts": 2.589,
  "web-search.test.ts": 0.031,
  "web-webauthn.test.ts": 4.407,
  "web-workspace-cards.test.ts": 13.975,
  "web-workspace.test.ts": 15.368,
  "webauthn.test.ts": 0.018,
  "webhook-security.test.ts": 1.666,
  "worker-checkpoint.test.ts": 1.204,
  "worker-cmd.test.ts": 2.042,
  "worker-diff.test.ts": 1.495,
  "worker-questions.test.ts": 52.469,
  "worker-reconciliation.test.ts": 1.001,
  "workspace-orchestration.test.ts": 0.811,
  "workspace-stream.test.ts": 1.321,
  "worktree-audit.test.ts": 0.943
};
const DEFAULT_COST = 3;

const PALETTE = ["\x1b[36m", "\x1b[35m", "\x1b[33m", "\x1b[32m", "\x1b[34m", "\x1b[31m"];
const RESET = "\x1b[0m";
const DIM = "\x1b[2m";

function label(index, group) {
  const color = PALETTE[index % PALETTE.length];
  const names = group.map((f) => f.replace(".test.ts", "")).join(" ");
  return `${color}[g${index + 1}: ${names}]${RESET}`;
}

function pipe(tag, stream, out) {
  const rl = createInterface({ input: stream });
  rl.on("line", (line) => out.write(`${tag} ${line}\n`));
}

const rawArgs = process.argv.slice(2);
const refresh = rawArgs.indexOf("--update-cost");
const timingDir = refresh === -1 ? null : mkdtempSync(path.join(os.tmpdir(), "otto-cost-"));
if (timingDir) {
  rawArgs.splice(refresh, 1);
  console.log("Vitest timing reports in", timingDir);
}
const passthrough = [];
let cliRuntime;
let sawSeparator = false;
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (!sawSeparator && arg === "--") {
    // Strip the pnpm/npm script separator `--` so Vitest treats following paths/flags as real filters.
    sawSeparator = true;
    continue;
  }
  if (!sawSeparator && (arg === "--runtime=node" || arg === "--runtime=workerd")) {
    cliRuntime = arg.slice("--runtime=".length);
  } else if (!sawSeparator && arg === "--runtime" && (rawArgs[i + 1] === "node" || rawArgs[i + 1] === "workerd")) {
    cliRuntime = rawArgs[i + 1];
    i += 1;
  } else {
    passthrough.push(arg);
  }
}

const runtime = (cliRuntime ?? process.env.STEWARD_TEST_RUNTIME) === "node" ? "node" : "workerd";
// The Node host is not workerd: its suite answers `cloudflare:test` from node-host/testing/ and
// gets bindings per profile from OTTO_TEST_PROFILE (see node-host/testing/harness.ts).
const configArgs = runtime === "node" ? ["--config", "vitest.node.config.ts"] : [];
const generatedAuthConfig = runtime === "node" ? "vitest.node.config.ts" : "vitest.generated-auth.config.ts";

function runVitest(args, tag, env = {}) {
  const started = Date.now();
  const hasExplicitConfig = args.some((a) => a === "--config" || a.startsWith("--config="));
  const extra = hasExplicitConfig ? [] : configArgs;
  // Place `--config` right after the `run` subcommand (BEFORE any passthrough args or `--` separator)
  // so `pnpm test:node -- test/foo.test.ts` never treats `--config` as a positional filter (WF-6).
  const finalArgs =
    extra.length > 0 && args[0] === "run"
      ? [args[0], ...extra, ...args.slice(1)]
      : [...extra, ...args];
  const childEnv = { ...process.env, CI: "1", ...env };
  if (runtime === "node") {
    childEnv.STEWARD_TEST_RUNTIME = "node";
  } else {
    delete childEnv.STEWARD_TEST_RUNTIME;
  }
  const child = spawn(process.execPath, [vitestBin, ...finalArgs], {
    cwd: root,
    env: childEnv,
  });
  if (tag) {
    pipe(tag, child.stdout, process.stdout);
    pipe(tag, child.stderr, process.stderr);
  } else {
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
  }
  return new Promise((resolve) => {
    child.on("error", (err) => {
      console.error(`${tag ?? ""} failed to start vitest: ${err.message}`);
      resolve({ code: 1, seconds: (Date.now() - started) / 1000 });
    });
    child.on("exit", (code) => resolve({ code: code ?? 1, seconds: (Date.now() - started) / 1000 }));
  });
}

if (timingDir && (runtime !== "node" || passthrough.length)) throw new Error("Refresh requires the entire Node suite");
if (passthrough.length > 0) {
  // Single serial run — one process, one workerd, exactly the pre-group-runner behavior.
  const { code } = await runVitest(["run", ...passthrough]);
  process.exit(code);
}

// generated-auth.test.ts runs a no-SERVER_KEY workerd (vitest.generated-auth.config.ts). Every
// other file runs the explicit-key compatibility suite in vitest.config.ts.
const isGeneratedAuthTest = (f) => f === "generated-auth.test.ts";
const allTests = readdirSync(testDir).filter((f) => f.endsWith(".test.ts")).sort();
const files = allTests.filter((f) => !isGeneratedAuthTest(f));
const generatedAuthFiles = allTests.filter(isGeneratedAuthTest);
if (files.length === 0) {
  console.error(`no *.test.ts files under ${testDir}`);
  process.exit(1);
}

const missing = Object.keys(COST).filter((f) => !files.includes(f));
if (missing.length > 0) {
  console.warn(`${DIM}cost table lists files that no longer exist (rename? update COST): ${missing.join(", ")}${RESET}`);
}

const defaultCount = Math.min(6, Math.max(3, os.cpus().length));
const parsed = Number.parseInt(process.env.STEWARD_TEST_GROUPS ?? "", 10);
const groupCount = Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, files.length) : Math.min(defaultCount, files.length);

// Greedy longest-cost-first into the currently lightest group.
const groups = Array.from({ length: groupCount }, () => ({ files: [], cost: 0 }));
for (const file of [...files].sort((a, b) => (COST[b] ?? DEFAULT_COST) - (COST[a] ?? DEFAULT_COST))) {
  const lightest = groups.reduce((min, g) => (g.cost < min.cost ? g : min), groups[0]);
  lightest.files.push(file);
  lightest.cost += COST[file] ?? DEFAULT_COST;
}
for (const g of groups) g.files.sort();

console.log(
  `running ${files.length} test files in ${groupCount} parallel vitest processes on ${runtime} ` +
    `(groups: ${groups.map((g) => `~${g.cost}s/${g.files.length}f`).join("  ")}; per-process ${runtime}, serial within)`,
);

const generatedAuthRun = generatedAuthFiles.length === 0
  ? Promise.resolve({ code: 0, seconds: 0 })
  : runVitest(
      ["run", "--config", generatedAuthConfig, ...generatedAuthFiles.map((f) => path.join("test", f))],
      `${PALETTE[groups.length % PALETTE.length]}[fresh-deploy: ${generatedAuthFiles.map((f) => f.replace(".test.ts", "")).join(" ")}]${RESET}`,
      runtime === "node" ? { OTTO_TEST_PROFILE: "generated" } : {},
    );
const results = await Promise.all([
  ...groups.map((g, i) => {
    if (g.files.length === 0) return Promise.resolve({ code: 0, seconds: 0 });
    const report = timingDir ? ["--reporter=json", "--outputFile", path.join(timingDir, i + ".json")] : [];
    return runVitest(["run", ...report, ...g.files.map((f) => path.join("test", f))], label(i, g.files));
  }),
  generatedAuthRun,
]);

let failed = false;
if (generatedAuthFiles.length > 0) {
  const r = results[results.length - 1];
  console.log(`${r.code === 0 ? "✓" : "✗"} fresh-deploy: ${generatedAuthFiles.length} files in ${r.seconds.toFixed(1)}s`);
  if (r.code !== 0) failed = true;
}
for (const [i, r] of results.slice(0, groups.length).entries()) {
  if (groups[i].files.length === 0) continue;
  const mark = r.code === 0 ? "✓" : "✗";
  console.log(`${mark} group ${i + 1}: ${groups[i].files.length} files in ${r.seconds.toFixed(1)}s`);
  if (r.code !== 0) failed = true;
}
if (timingDir && !failed) {
  const seconds = new Map();
  for (const [i, group] of groups.entries()) {
    const report = JSON.parse(readFileSync(path.join(timingDir, i + ".json"), "utf8"));
    for (const { name, startTime, endTime } of report.testResults) {
      const file = path.basename(name);
      const ms = endTime - startTime;
      if (!group.files.includes(file) || seconds.has(file) || !Number.isFinite(ms) || ms < 0) throw new Error(name);
      seconds.set(file, Math.max(0.001, Math.round(ms) / 1000));
    }
  }
  if (seconds.size !== files.length) throw new Error("Incomplete timing data");
  const self = fileURLToPath(import.meta.url);
  const table = Object.fromEntries(files.map(file => [file, seconds.get(file)]));
  const source = readFileSync(self, "utf8");
  writeFileSync(self, source.replace(/const COST = \{[^}]*\};/, "const COST = " + JSON.stringify(table, null, 2) + ";"));
}
process.exit(failed ? 1 : 0);
