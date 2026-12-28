// Deterministic L1 Worker Checkpoint collector (`worker_checkpoint` -> `worker_checkpoint_result`).
// Summarizes normalized session history (`pi`, `claude-code`, `codex`) plus live Git worktree
// facts into a compact, secret-redacted snapshot within WORKER_CHECKPOINT_MAX_BYTES (32 KiB).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { WorkerRow } from "./store.ts";
import {
  L1_CHECKPOINT_MARKER,
  WORKER_CHECKPOINT_MAX_BYTES,
  WORKER_CHECKPOINT_MAX_COMMANDS,
  WORKER_CHECKPOINT_MAX_FILES,
  WORKER_CHECKPOINT_MAX_NOTES,
  wrapPeerAgentMessage,
  type HistoryEntry,
  type WorkerCheckpointGit,
  type WorkerCheckpointPayload,
  type WorkerCheckpointResult,
  type WorkerCheckpointStep,
} from "@isaac2ingrid/protocol";
import { collectGitFacts } from "./git-facts.ts";
import { redactText } from "./redact.ts";

export const L1_HANDOFF_CHECKPOINT_MAX_BYTES = 8 * 1024;

const WRITE_TOOL_RE = /^(?:write|edit|multiedit|write_file|write_to_file|replace_file_content|multi_replace_file_content|create_file|patch|apply_patch|str_replace_editor|notebookedit)$/i;
const READ_TOOL_RE = /^(?:read|view|read_file|view_file|grep|grep_search|glob|find|find_by_name|ls|list_dir|search)$/i;
const CMD_TOOL_RE = /^(?:bash|sh|shell|exec|run_command|local_shell_call|execute_command|terminal)$/i;

function safeSliceChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = Math.max(0, maxChars);
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function cleanText(raw: string, maxChars: number, secrets: readonly string[]): string {
  const redacted = redactText(raw, secrets).replace(/\r\n/g, "\n").trim();
  if (redacted.length <= maxChars) return redacted;
  return `${safeSliceChars(redacted, Math.max(1, maxChars - 1))}…`;
}

/**
 * ADR-0016 Decision 6: strips Steward-injected context/brief/blueprint prefixes AND Connector-injected
 * wrapped L1 checkpoint blocks so chained handoffs (`A -> B -> C`) never recursively nest prior
 * checkpoints into `initialGoal` / `lastPrompt`.
 */
export function stripHandoffPrefix(prompt: string): string {
  const original = prompt;
  let current = prompt.replace(/\r\n/g, "\n").trim();

  for (let pass = 0; pass < 8; pass++) {
    const before = current;

    // 1. Strip any wrapped `[PEER_AGENT_HANDOFF]`, L1 checkpoint, marker, or `[MANAGED_ROLE_SKILL]` blocks.
    current = current
      .replace(
        /(?:^|\n)【同伴代理回执[^\n]*】[^\n]*\n\[PEER_AGENT_HANDOFF\][\s\S]*?\[\/PEER_AGENT_HANDOFF\]\n*/g,
        "\n",
      )
      .replace(/(?:^|\n)\[PEER_AGENT_HANDOFF\][\s\S]*?\[\/PEER_AGENT_HANDOFF\]\n*/g, "\n")
      .replace(/(?:^|\n)\[MANAGED_ROLE_SKILL[^\n]*\][\s\S]*?\[\/MANAGED_ROLE_SKILL\]\n*/g, "\n")
      .replace(/(?:^|\n)【本机交接检查点（L1）】[\s\S]*?(?:【\/本机交接检查点（L1）】|(?=\n\n|$))\n*/g, "\n")
      .replace(new RegExp(`(?:^|\\n)${L1_CHECKPOINT_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\n*`, "g"), "\n")
      .trim();

    // 2. Strip leading repo context block `【项目上下文（...）】...\n\n`.
    if (current.startsWith("【项目上下文（")) {
      const sepIdx = current.indexOf("\n\n");
      if (sepIdx !== -1) {
        current = current.slice(sepIdx + 2).trim();
      }
    }

    // 3. Strip leading `【交接简报】... 本次任务：` prefix.
    if (current.startsWith("【交接简报】")) {
      const markerNewline = "\n本次任务：\n";
      const markerInline = "\n本次任务：";
      const idxNl = current.indexOf(markerNewline);
      if (idxNl !== -1) {
        current = current.slice(idxNl + markerNewline.length).trim();
      } else {
        const idxIn = current.indexOf(markerInline);
        if (idxIn !== -1) {
          current = current.slice(idxIn + markerInline.length).trim();
        }
      }
    }

    // 4. Strip leading `本次任务：\n` header left after repo context strip.
    if (current.startsWith("本次任务：\n")) {
      current = current.slice("本次任务：\n".length).trim();
    } else if (current.startsWith("本次任务：")) {
      current = current.slice("本次任务：".length).trim();
    }

    // 5. Strip blueprint block `【前序架构与调研蓝图...】...【/前序架构与调研蓝图】`.
    current = current
      .replace(/(?:^|\n)【前序架构与调研蓝图[^】]*】[\s\S]*?【\/前序架构与调研蓝图】\n*/g, "\n")
      .trim();

    if (current === before) break;
  }

  return current.length > 0 ? current : original;
}

function truncateUtf8Bytes(text: string, maxBytes: number, suffix = "\n…[已截断]"): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= budget) lo = mid;
    else hi = mid - 1;
  }
  // Never slice a UTF-16 surrogate pair in half (CS-1).
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }
  return `${text.slice(0, lo)}${suffix}`;
}

/**
 * ADR-0016 Decision 6: renders a compact, secret-redacted `【本机交接检查点（L1）】` block wrapped
 * with `wrapPeerAgentMessage({ kind: "handoff" })` and strictly bounded to `<= maxBytes` (default 8 KiB).
 */
export function renderL1HandoffCheckpoint(
  checkpoint: WorkerCheckpointPayload,
  opts: { fromLabel: string; maxBytes?: number; extraSecrets?: readonly string[] },
): string {
  const maxBytes = Math.max(512, opts.maxBytes ?? L1_HANDOFF_CHECKPOINT_MAX_BYTES);
  const secrets = opts.extraSecrets ?? [];

  const lines: string[] = [
    "【本机交接检查点（L1）】",
    `来源：${checkpoint.agent} (${checkpoint.workerId}) · turns=${checkpoint.turnCount}, toolCalls=${checkpoint.toolCallCount}`,
  ];
  if (checkpoint.initialGoal) {
    lines.push(`初始目标：${checkpoint.initialGoal}`);
  }
  if (checkpoint.lastPrompt) {
    lines.push(`最后指令：${checkpoint.lastPrompt}`);
  }
  if (checkpoint.lastStep) {
    lines.push(
      `最后步骤：${checkpoint.lastStep.tool}${checkpoint.lastStep.args ? ` ${checkpoint.lastStep.args}` : ""}`,
    );
  }
  if (checkpoint.touchedFiles.modified.length > 0) {
    lines.push(`已修改文件：${checkpoint.touchedFiles.modified.slice(0, 30).join(", ")}`);
  }
  if (checkpoint.commandsRun.length > 0) {
    lines.push(`近期命令：\n${checkpoint.commandsRun.slice(-10).map((c) => `- ${c}`).join("\n")}`);
  }
  if (checkpoint.git) {
    const g = checkpoint.git;
    lines.push(
      `Git 状态：branch=${g.branch}, base=${g.base}, ahead=${g.ahead}, dirty=${g.dirty}, filesChanged=${g.filesChanged} (+${g.insertions}/-${g.deletions}), pushed=${g.pushed}`,
    );
    if (g.changedFiles && g.changedFiles.length > 0) {
      lines.push(`变更文件清单：${g.changedFiles.slice(0, 30).join(", ")}`);
    }
  }
  if (checkpoint.recentNotes.length > 0) {
    lines.push(
      `近期进展：\n${checkpoint.recentNotes.map((n) => `- ${safeSliceChars(n, 400)}`).join("\n")}`,
    );
  }
  lines.push("【/本机交接检查点（L1）】");

  const redactedBody = redactText(lines.join("\n"), secrets);
  const wrapped = wrapPeerAgentMessage({
    kind: "handoff",
    fromLabel: opts.fromLabel,
    body: redactedBody,
  });
  if (Buffer.byteLength(wrapped, "utf8") <= maxBytes) {
    return wrapped;
  }

  // Reserve exact byte overhead of the peer envelope + closing tag, then truncate body to fit strictly <= maxBytes.
  const emptyEnvelopeBytes = Buffer.byteLength(
    wrapPeerAgentMessage({ kind: "handoff", fromLabel: opts.fromLabel, body: "" }),
    "utf8",
  );
  const closingTag = "\n【/本机交接检查点（L1）】";
  const closingBytes = Buffer.byteLength(closingTag, "utf8");
  let bodyBudget = Math.max(64, maxBytes - emptyEnvelopeBytes - closingBytes - 16);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const trimmedBody = `${truncateUtf8Bytes(redactedBody, bodyBudget)}${closingTag}`;
    const candidate = wrapPeerAgentMessage({
      kind: "handoff",
      fromLabel: opts.fromLabel,
      body: trimmedBody,
    });
    const candidateBytes = Buffer.byteLength(candidate, "utf8");
    if (candidateBytes <= maxBytes || bodyBudget <= 32) {
      return candidate;
    }
    bodyBudget = Math.max(32, bodyBudget - (candidateBytes - maxBytes) - 24);
  }
  return wrapPeerAgentMessage({
    kind: "handoff",
    fromLabel: opts.fromLabel,
    body: `${truncateUtf8Bytes(redactedBody, 32)}${closingTag}`,
  });
}

/**
 * Replaces the Steward-placed `⟦otto:l1-checkpoint⟧` marker line (last occurrence, stripping any
 * earlier stray markers as defense-in-depth against spoofed content) with `block`, or prepends
 * `block` for legacy Steward prompts without a marker. When `block === null` (skipped/failed),
 * strips all marker lines cleanly without leaving literal markers behind.
 */
export function injectL1CheckpointIntoPrompt(prompt: string, block: string | null): string {
  const escaped = L1_CHECKPOINT_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const markerIdx = prompt.lastIndexOf(L1_CHECKPOINT_MARKER);
  if (block === null) {
    if (markerIdx === -1) return prompt;
    return prompt
      .replace(new RegExp(`^[ \\t]*${escaped}[ \\t]*\\r?\\n?`, "gm"), "")
      .replace(new RegExp(escaped, "g"), "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  if (markerIdx !== -1) {
    const before = prompt
      .slice(0, markerIdx)
      .replace(new RegExp(`^[ \\t]*${escaped}[ \\t]*\\r?\\n?`, "gm"), "")
      .replace(new RegExp(escaped, "g"), "");
    const after = prompt.slice(markerIdx + L1_CHECKPOINT_MARKER.length);
    return `${before}${block}${after}`;
  }
  return `${block}\n\n${prompt}`;
}

/** Project only repository-relative Git names, never touchedFiles (raw tool arguments). */
export function ownerCheckpointFiles(result:WorkerCheckpointResult,secrets:readonly string[]) {
  if (!result.ok) return [];
  return (result.checkpoint.git?.changedFiles ?? []).filter(f => f && !/^(?:[\\/]|\w:)|\.\.|[\r\n]/.test(f))
    .slice(0,32).map(f => cleanText(f,256,secrets)).filter(Boolean);
}

export interface CollectWorkerCheckpointOptions {
  workerId: string;
  agent: string;
  sessionId: string | null;
  entries: HistoryEntry[];
  workDir?: string | null;
  base?: string | null;
  extraSecrets?: readonly string[];
}

export async function collectWorkerCheckpoint(opts: CollectWorkerCheckpointOptions): Promise<WorkerCheckpointResult> {
  const secrets = opts.extraSecrets ?? [];
  let turnCount = 0;
  let toolCallCount = 0;
  let initialGoal: string | null = null;
  let lastPrompt: string | null = null;
  const assistantNotes: string[] = [];
  const readSet = new Set<string>();
  const modifiedSet = new Set<string>();
  const collapsedCmds: Array<{ cmd: string; count: number }> = [];
  let lastStep: WorkerCheckpointStep | null = null;

  for (const entry of opts.entries) {
    if (entry.role === "user") {
      const text = stripHandoffPrefix(entry.text ?? "").trim();
      if (text) {
        turnCount += 1;
        const cleaned = cleanText(text, 500, secrets);
        if (initialGoal === null) initialGoal = cleaned;
        lastPrompt = cleaned;
      }
      continue;
    }
    if (entry.role !== "assistant") continue;
    const msg = (entry.text ?? "").trim();
    if (msg && !msg.startsWith("+")) {
      assistantNotes.push(cleanText(msg, 800, secrets));
    }
    for (const t of entry.tools ?? []) {
      if (!t.name || t.name.startsWith("+")) continue;
      toolCallCount += 1;
      const argClean = t.args ? cleanText(t.args.replace(/[\r\n]+/g, " "), 200, secrets) : undefined;
      lastStep = { tool: t.name.slice(0, 128), ...(argClean ? { args: argClean } : {}) };

      if (CMD_TOOL_RE.test(t.name) && argClean) {
        const cmdText = argClean.slice(0, 150);
        const prev = collapsedCmds[collapsedCmds.length - 1];
        if (prev && prev.cmd === cmdText) prev.count += 1;
        else collapsedCmds.push({ cmd: cmdText, count: 1 });
      } else if (WRITE_TOOL_RE.test(t.name) && argClean) {
        modifiedSet.add(argClean.slice(0, 512));
      } else if (READ_TOOL_RE.test(t.name) && argClean) {
        readSet.add(argClean.slice(0, 512));
      }
    }
  }

  let git: WorkerCheckpointGit | null = null;
  if (opts.workDir && opts.base && existsSync(opts.workDir)) {
    const facts = await collectGitFacts(opts.workDir, opts.base);
    if (facts.branch !== "unknown" || facts.dirty > 0 || facts.ahead > 0) {
      git = {
        branch: facts.branch.slice(0, 256),
        base: facts.base.slice(0, 256),
        ...(facts.head ? { head: facts.head.slice(0, 64) } : {}),
        ahead: facts.ahead,
        dirty: facts.dirty,
        filesChanged: facts.filesChanged,
        insertions: facts.insertions,
        deletions: facts.deletions,
        pushed: facts.pushed,
        ...(facts.changedFiles ? { changedFiles: facts.changedFiles.map((f) => f.slice(0, 512)).slice(0, 100) } : {}),
      };
      for (const changed of facts.changedFiles ?? []) modifiedSet.add(changed.slice(0, 512));
    }
  }

  for (const mod of modifiedSet) readSet.delete(mod);

  const commandsRun = collapsedCmds
    .slice(-WORKER_CHECKPOINT_MAX_COMMANDS)
    .map((item) => (item.count > 1 ? `${item.cmd} (×${item.count})` : item.cmd));

  let payload: WorkerCheckpointPayload = {
    workerId: opts.workerId,
    agent: opts.agent,
    sessionId: opts.sessionId,
    turnCount,
    toolCallCount,
    initialGoal,
    lastPrompt: lastPrompt === initialGoal ? null : lastPrompt,
    recentNotes: assistantNotes.slice(-WORKER_CHECKPOINT_MAX_NOTES),
    touchedFiles: {
      read: [...readSet].slice(-WORKER_CHECKPOINT_MAX_FILES),
      modified: [...modifiedSet].slice(-WORKER_CHECKPOINT_MAX_FILES),
    },
    commandsRun,
    lastStep,
    git,
  };

  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > WORKER_CHECKPOINT_MAX_BYTES) {
    payload = {
      ...payload,
      recentNotes: payload.recentNotes.map((n) => n.slice(0, 300)),
      touchedFiles: {
        read: payload.touchedFiles.read.slice(-20),
        modified: payload.touchedFiles.modified.slice(-30),
      },
      commandsRun: payload.commandsRun.slice(-10),
    };
  }

  return { ok: true, checkpoint: payload };
}

export type CheckpointVersion = (
  workerId: string,
  threadId: string,
) => Promise<{ revision: number; prepare: boolean } | null>;
const execGit = promisify(execFile);

// ADR-0025: no prompts, transcript, command arguments, absolute paths or diff
// content are persisted. A dirty untracked file cannot be verified via git diff.
export async function idleGitSnapshot(w: WorkerRow, cwd: string, secrets: readonly string[], signal: AbortSignal) {
  const git = async (...args: string[]) =>
    (
      await execGit("git", ["--no-optional-locks", ...args], {
        cwd,
        signal,
        windowsHide: true,
        timeout: 1200,
        maxBuffer: 128 * 1024,
        encoding: "buffer",
      })
    ).stdout;
  const head = (await git("rev-parse", "--verify", "HEAD")).toString().trim();
  const [branch, status, diff, files] = await Promise.all([
    git("branch", "--show-current"),
    git("status", "--porcelain=v1", "-z"),
    git("diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD"),
    git("diff", "--no-ext-diff", "--name-only", "-z", w.base && /^[a-f0-9]{40,64}$/.test(w.base) ? w.base : "HEAD"),
  ]);
  if (!/^[a-f0-9]{40,64}$/.test(head) || head !== (await git("rev-parse", "HEAD")).toString().trim()) return null;
  const paths = files.toString().split("\0").filter(Boolean);
  const dirty = status.toString().split("\0").filter(Boolean);
  const repo = createHash("sha256")
    .update(JSON.stringify([w.repoId, cwd, w.sessionId, w.agent, w.account, w.base]))
    .digest("hex");
  const fingerprint = createHash("sha256")
    .update(repo)
    .update(head)
    .update(branch)
    .update(status)
    .update(diff)
    .digest("hex");
  const payload = JSON.stringify({
    repo,
    head,
    fingerprint,
    agent: w.agent,
    branch: cleanText(branch.toString(), 160, secrets),
    dirty: dirty.length,
    verifiable: !dirty.some((x) => x.startsWith("?? ")),
    verificationRef: w.contractJson ? "local_gate:" + w.workerId : null,
    changedFiles: paths.slice(0, 24).map((f) => cleanText(f, 160, secrets)),
  });
  return Buffer.byteLength(payload) <= 8192 ? payload : null;
}

export async function boundedIdle<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T | null> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<null>((resolve) => {
        timer = setTimeout(
          () => {
            controller.abort();
            resolve(null);
          },
          Math.min(ms, 2000),
        );
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function verifiedIdleBlock(
  saved: { workerId: string; threadId: string; revision: number; capturedAt: number; payload: string; failed?: number },
  w: WorkerRow,
  current: string | null,
  check: CheckpointVersion,
) {
  if (
    saved.failed ||
    !current ||
    saved.workerId !== w.workerId ||
    saved.threadId !== w.threadId ||
    current !== saved.payload ||
    Date.now() - saved.capturedAt > 86400000 ||
    saved.capturedAt > Date.now()
  )
    return null;
  const data = JSON.parse(current);
  if (!data.verifiable) return null;
  const version = await check(w.workerId, w.threadId).catch(() => null);
  if (!version?.prepare || version.revision !== saved.revision) return null;
  const block = wrapPeerAgentMessage({
    kind: "handoff",
    fromLabel: w.workerId,
    body: "Git L1 (historical) " + current,
  });
  return Buffer.byteLength(block) <= L1_HANDOFF_CHECKPOINT_MAX_BYTES ? block : null;
}
