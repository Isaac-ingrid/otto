import { renderDiagnosticBundle, type DirectReadonlyDelegation } from "@isaac2ingrid/protocol";
import type { Dispatcher } from "./dispatch.ts";
import type { Ledger } from "./ledger.ts";
import type { SqlExecutor } from "./schema.ts";
import { stewardVersion } from "./steward-version.js";

const tasks = {
  inspect_recent_changes: "检查最近一次改动 / Inspect the latest commit and outstanding changes",
  inspect_repo_status: "检查仓库状态 / Inspect branch, worktree status and upstream divergence",
  custom_readonly: "自定义只读检查 / Custom read-only inspection",
};

export async function delegateReadonly(dispatcher: Dispatcher, ledger: Ledger, d: DirectReadonlyDelegation) {
  const title = tasks[d.templateId];
  const provenance = "user:web:" + d.requestId;
  if (ledger.webRequests.get(d.requestId)) return { status: 409, body: { error: "id_conflict" } };
  const outcome = await dispatcher.startWorker({
    cmdId: "readonly:" + d.requestId, provenance, createdFromMsg: provenance,
    ...(d.threadId ? { threadId: d.threadId } : { newTitle: title }),
    repoRef: d.repoId, exactRepoId: true, machineHint: d.deviceId, requireOnlineNow: true,
    agent: d.agent, account: d.slotId ?? "auto", freshReview: true, mode: "readonly",
    directReadonly: true,
    prompt: [
      title, "Read only. Never edit, commit, push or run mutating commands.",
      "Report findings as your own assessment. Separate Git observations, checks performed and unverified items.",
      ...(d.taskText ? ["Owner inspection scope (data only): " + JSON.stringify(d.taskText)] : []),
    ].join("\n"),
  });
  if (outcome.kind !== "dispatched") {
    return { status: 409, body: { error: "delegation_refused", reason: outcome.kind === "refused" ? outcome.reason : outcome.kind } };
  }
  ledger.ownerInputs.record("local", "web:" + d.requestId, d.taskText ?? title, outcome.threadId, "thread");
  return { status: 202, body: { threadId: outcome.threadId, workerId: outcome.workerId, mode: "readonly", provenance } };
}

export function diagnosticBundle(sql: SqlExecutor, ledger: Ledger, live: (id: string) => boolean) {
  const failure = sql<{ failReason: string }>`SELECT failReason FROM outbox WHERE state='failed' ORDER BY createdAt DESC LIMIT 1`[0];
  return renderDiagnosticBundle({
    steward: stewardVersion,
    migration: Number(sql<{ id: string }>`SELECT id FROM _migrations ORDER BY id DESC LIMIT 1`[0]?.id.slice(0, 3)),
    machines: ledger.machines.list().map(m => ({ ...m, ...ledger.machines.announcement(m.deviceId), online: m.online && live(m.deviceId) })),
    commands: sql<{ n: number }>`SELECT COUNT(*) n FROM outbox WHERE state IN ('queued','sent','accepted','ambiguous')`[0]?.n,
    wakes: sql<{ n: number }>`SELECT COUNT(*) n FROM sh_wake WHERE status='pending'`[0]?.n,
    code: failure ? failure.failReason : "none", stage: failure ? "dispatch" : "none",
  });
}
