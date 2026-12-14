// ADR-0025 Stage 2 §7.3 Exhaustive Decision Table Verification:
// 1. Main table (2,880 combinations, zero sampling):
//    satisfyOn (3) × triggerEvent (12) × timing (2: before_edge | after_edge) ×
//    upstreamArchived (2) × downstreamArchived (2) ×
//    targetRole (5: none | active_covered | active_uncovered | paused | archived) ×
//    downstreamHasRunningWriteWorker (2).
// 2. sendToWorker Gate sub-table (240 combinations, zero sampling):
//    worker.state (4: running | starting | lost | idle) ×
//    gateStatus (5: none | checking_local | pending_review | repairing | passed) ×
//    inFlight (4: none | valid_answer | closed_answer | valid_advisor) ×
//    source (3: tool | web_direct | internal).
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { normalizePrUrl, type DepSatisfyOn } from "@isaac2ingrid/protocol";
import { checkThreadWriteBlocked, type SendToWorkerInFlight } from "../src/dispatch-dep-gate.ts";
import { normalizeGitHubWebhook } from "../src/inbound-sources.ts";
import type { Steward } from "../src/steward.ts";
import type { StewardProjectsRuntime } from "../src/steward-projects-runtime.ts";
import { configureAndBind, ownerStub, resetLedgerState } from "./helpers.ts";

const TARGET_PR_URL = `${"https"}://github.com/acme/api/pull/42`;
const MIXED_CASE_PR_URL = `${"https"}://github.com/Acme/API/pull/42`;
const OTHER_PR_URL = `${"https"}://github.com/acme/api/pull/999`;
const TARGET_PR_REF = normalizePrUrl(TARGET_PR_URL)!;

type TriggerEvent =
  | "write_done" | "readonly_done" | "committee_readonly_done" | "parallel_leg_done" | "gate_pending_review"
  | "gate_passed" | "group_premerge_passed" | "race_winner_gate_ok" | "race_winner_gate_unpassed"
  | "watch_merged" | "webhook_merged" | "unrelated_pr_merged" | "manual";
type RoleCase = "none" | "active_covered" | "active_uncovered" | "paused" | "archived";
type WorkerStateCase = "running" | "starting" | "lost" | "idle";
type GateStatusCase = "none" | "checking_local" | "pending_review" | "repairing" | "passed";
type InFlightCase = "none" | "valid_answer" | "closed_answer" | "valid_advisor";
type CallerSource = "tool" | "web_direct" | "internal";

const SATISFY_ONS: readonly DepSatisfyOn[] = ["report_done", "pr_merged", "manual"];
const EVENTS: readonly TriggerEvent[] = [
  "write_done", "readonly_done", "committee_readonly_done", "parallel_leg_done", "gate_pending_review",
  "gate_passed", "group_premerge_passed", "race_winner_gate_ok", "race_winner_gate_unpassed",
  "watch_merged", "webhook_merged", "unrelated_pr_merged", "manual",
];
const TIMINGS = ["before_edge", "after_edge"] as const;
const BOOLS = [false, true] as const;
const ROLES: readonly RoleCase[] = ["none", "active_covered", "active_uncovered", "paused", "archived"];

function expectedEdgeSatisfied(satisfyOn: DepSatisfyOn, ev: TriggerEvent, timing: "before_edge" | "after_edge"): boolean {
  if (ev === "manual") return true;
  if (timing === "before_edge") return false;
  if (satisfyOn === "report_done") {
    return ev === "write_done" || ev === "gate_passed" || ev === "group_premerge_passed" || ev === "race_winner_gate_ok";
  }
  return satisfyOn === "pr_merged" && (ev === "watch_merged" || ev === "webhook_merged");
}

function expectedSendAllowed(wState: WorkerStateCase, gateStatus: GateStatusCase, inFlight: InFlightCase, source: CallerSource): boolean {
  if (wState !== "idle") return true;
  if (gateStatus === "checking_local" || gateStatus === "pending_review" || gateStatus === "repairing") return true;
  if (source !== "internal") return false;
  return inFlight === "valid_answer" || inFlight === "valid_advisor";
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0025 Stage 2 §7.3 exhaustive decision tables", () => {
  it("verifies all 2,880 combinations of satisfaction × edge timing × archive × Role × running write Worker", async () => {
    const summary = await runInDurableObject(ownerStub(), async (instance: Steward, state: DurableObjectState) => {
      const exec = (q: string) => state.storage.sql.exec(q);
      const internals = instance as unknown as {
        ledger: Steward["ledger"];
        projectsRuntime: StewardProjectsRuntime;
        drainNotifications: () => Promise<void>;
        drainWakes: () => Promise<void>;
      };
      const { ledger, projectsRuntime } = internals;
      const realDrainNotif = internals.drainNotifications;
      const realDrainWakes = internals.drainWakes;
      internals.drainNotifications = async () => {};
      internals.drainWakes = async () => {};

      try {
        const baseTs = 1_760_000_000_000;
        exec(`INSERT INTO sh_machine (deviceId, name, online, maxWorkers, lastSeen) VALUES ('dev_g', 'grid-mac', 1, 8, ${baseTs})`);
        exec(`INSERT INTO sh_repo (repoId, deviceId, name, path, remote, updatedAt) VALUES ('repo-a', 'dev_g', 'api', '/api', 'git@github.com:acme/api.git', ${baseTs})`);
        exec(`INSERT INTO sh_repo (repoId, deviceId, name, path, remote, updatedAt) VALUES ('repo-b', 'dev_g', 'other', '/other', 'git@github.com:acme/other.git', ${baseTs})`);

        ledger.roles.upsert({
          roleId: "role_cov", slug: "cov", name: "Covered", soulText: "Covers repo-a",
          scopeMode: "selected_repos", scopedRepoIds: ["repo-a"], allowedToolPreset: "triage_readonly",
        });
        ledger.roles.upsert({
          roleId: "role_uncov", slug: "uncov", name: "Uncovered", soulText: "Covers repo-b only",
          scopeMode: "selected_repos", scopedRepoIds: ["repo-b"], allowedToolPreset: "triage_readonly",
        });
        ledger.roles.upsert({
          roleId: "role_paused", slug: "paused-r", name: "Paused", soulText: "Paused",
          scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
        });
        ledger.roles.setStatus({ roleId: "role_paused", status: "paused" });
        ledger.roles.upsert({
          roleId: "role_arch", slug: "arch-r", name: "Archived", soulText: "Archived",
          scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
        });
        ledger.roles.setStatus({ roleId: "role_arch", status: "archived" });

        const roleIdOf: Record<RoleCase, string | null> = {
          none: null, active_covered: "role_cov", active_uncovered: "role_uncov",
          paused: "role_paused", archived: "role_arch",
        };

        const fireTrigger = (ev: TriggerEvent, upId: string, edgeId: string | null, eventAt: number, idx: number) => {
          const wId = `w_up_${idx}`;
          const insertWorkerAndReport = (mode: "write" | "readonly", rel: "relay" | "parallel_leg" | "sibling", legRole: string | null, gated: boolean) => {
            const recipe = gated ? "'gated-standard'" : "null";
            const contract = gated ? `'{"verifyCommands":["pnpm test"]}'` : "null";
            const gateSt = gated ? "'checking_local'" : "'none'";
            exec(
              `INSERT INTO sh_worker (workerId, threadId, deviceId, repoId, agent, mode, state, workerRelation, legRole, gateStatus, recipe, contractJson, createdAt, updatedAt)
               VALUES ('${wId}', '${upId}', 'dev_g', 'repo-a', 'pi', '${mode}', 'running', '${rel}', ${legRole ? `'${legRole}'` : "null"}, ${gateSt}, ${recipe}, ${contract}, ${eventAt - 50}, ${eventAt - 10})`,
            );
            const payload = JSON.stringify({
              type: "report", workerId: wId, seq: 1, ts: eventAt, status: "done", summary: "Done",
              ...(gated ? { gateReceipt: { passed: true, summary: "ok", commands: [{ command: "pnpm test", exitCode: 0, durationMs: 5 }] } } : {}),
            }).replace(/'/g, "''");
            exec(`INSERT INTO event_inbox (workerId, seq, payload, receivedAt) VALUES ('${wId}', 1, '${payload}', ${eventAt})`);
            exec(`INSERT INTO worker_ack (workerId, upTo, processedUpTo) VALUES ('${wId}', 1, 0)`);
            ledger.applyPendingEvents();
          };

          switch (ev) {
            case "write_done": return insertWorkerAndReport("write", "relay", null, false);
            case "readonly_done": return insertWorkerAndReport("readonly", "relay", null, false);
            case "committee_readonly_done": {
              const cId = `cmt_g_${idx}`;
              ledger.committees.create({ committeeId: cId, threadId: upId, repoId: "repo-a", topic: "Grid", memberWorkerIds: [wId] });
              insertWorkerAndReport("readonly", "sibling", null, false);
              exec(`UPDATE sh_worker SET state = 'idle' WHERE workerId = '${wId}'`);
              ledger.committees.onMemberSettled(wId);
              return;
            }
            case "parallel_leg_done": return insertWorkerAndReport("write", "parallel_leg", "leg", false);
            case "gate_pending_review": return insertWorkerAndReport("write", "relay", null, true);
            case "gate_passed":
              insertWorkerAndReport("write", "relay", null, true);
              ledger.workers.releaseGatedDoneReport(wId);
              return;
            case "group_premerge_passed": {
              const gId = `grp_s_${idx}`;
              ledger.parallelGroups.create({ groupId: gId, threadId: upId, repoRef: "repo-a", topology: "split", status: "running" });
              ledger.tx(() => {
                ledger.parallelGroups.complete(gId, { status: "completed", baseSha: "abc1234" });
                ledger.deps.satisfyByReportDone({ upstreamThreadId: upId, eventAt, satisfiedReason: `group:${gId}`, inTx: true });
              });
              return;
            }
            case "race_winner_gate_ok":
            case "race_winner_gate_unpassed": {
              const gId = `grp_r_${idx}`;
              const gSt = ev === "race_winner_gate_ok" ? "passed" : "pending_review";
              exec(
                `INSERT INTO sh_worker (workerId, threadId, deviceId, repoId, agent, mode, state, workerRelation, legRole, gateStatus, createdAt, updatedAt)
                 VALUES ('${wId}', '${upId}', 'dev_g', 'repo-a', 'pi', 'write', 'idle', 'parallel_leg', 'leg', '${gSt}', ${eventAt - 50}, ${eventAt})`,
              );
              exec(
                `INSERT INTO sh_report (workerId, seq, threadId, status, summary, receivedAt) VALUES ('${wId}', 1, '${upId}', 'done', 'Race candidate', ${eventAt})`,
              );
              ledger.parallelGroups.create({ groupId: gId, threadId: upId, repoRef: "repo-a", topology: "race", status: "running", legWorkerIds: [wId] });
              ledger.parallelGroups.setWinner(gId, wId);
              return;
            }
            case "watch_merged":
              ledger.deps.satisfyByPrMerged({ canonicalPrRef: TARGET_PR_REF, eventAt, satisfiedReason: `pr:watch_${idx}` });
              return;
            case "webhook_merged": {
              const norm = normalizeGitHubWebhook("pull_request", `deliv_${idx}`, {
                action: "closed", number: 42, repository: { full_name: "Acme/API" },
                pull_request: { number: 42, title: "Merge", merged: true, head: { sha: "1111111" }, html_url: MIXED_CASE_PR_URL },
              });
              if (norm.depSignal?.kind === "pr_merged") {
                ledger.deps.satisfyByPrMerged({ canonicalPrRef: norm.depSignal.ref, eventAt, satisfiedReason: `pr:${norm.eventKey}` });
              }
              return;
            }
            case "unrelated_pr_merged":
              ledger.deps.satisfyByPrMerged({ canonicalPrRef: normalizePrUrl(OTHER_PR_URL)!, eventAt, satisfiedReason: `pr:other_${idx}` });
              return;
            case "manual":
              if (edgeId) ledger.deps.satisfyManual(edgeId, `req_man_${idx}`);
              return;
          }
        };

        let total = 0;
        let satisfiedCount = 0;
        let roleSugCount = 0;
        let cardCount = 0;

        for (const satisfyOn of SATISFY_ONS) {
          for (const ev of EVENTS) {
            for (const timing of TIMINGS) {
              for (const upArch of BOOLS) {
                for (const downArch of BOOLS) {
                  for (const roleCase of ROLES) {
                    for (const downRunning of BOOLS) {
                      total += 1;
                      for (const tbl of [
                        "sh_thread_dep", "sh_thread_repo", "sh_thread", "sh_worker", "sh_report",
                        "sh_parallel_group", "sh_timeline", "sh_notify", "sh_wake", "sh_outbound",
                        "sh_role_suggestion", "event_inbox", "worker_ack",
                      ]) {
                        exec(`DELETE FROM ${tbl}`);
                      }

                      const tUp = `t_up_${total}`;
                      const tDown = `t_dn_${total}`;
                      ledger.threads.create({ threadId: tUp, title: "Up", goal: "Ship up", pinnedRepoId: "repo-a" });
                      ledger.threads.create({
                        threadId: tDown, title: "Down", goal: "Ship down",
                        pinnedRepoId: "repo-a", ownerRoleId: roleIdOf[roleCase],
                      });

                      if (downRunning) {
                        exec(
                          `INSERT INTO sh_worker (workerId, threadId, deviceId, repoId, agent, mode, state, createdAt, updatedAt)
                           VALUES ('w_dn_${total}', '${tDown}', 'dev_g', 'repo-a', 'pi', 'write', 'running', ${baseTs}, ${baseTs})`,
                        );
                      }

                      if (timing === "before_edge" && ev !== "manual") {
                        fireTrigger(ev, tUp, null, Date.now() - 10_000, total);
                      }

                      const edge = ledger.deps.add({
                        threadId: tDown, dependsOnThreadId: tUp, satisfyOn,
                        ...(satisfyOn === "pr_merged" ? { prUrl: TARGET_PR_URL } : {}),
                        createdBy: "user:grid",
                      });
                      expect(checkThreadWriteBlocked(ledger, tDown).blocked).toBe(true);

                      if (upArch) ledger.threads.setArchived(tUp, true);
                      if (downArch) ledger.threads.setArchived(tDown, true);

                      if (timing === "before_edge") {
                        if (ev === "manual") {
                          fireTrigger("manual", tUp, edge.edgeId, Date.now() + 1_000, total);
                        } else if (ev === "watch_merged" || ev === "webhook_merged") {
                          ledger.deps.satisfyByPrMerged({ canonicalPrRef: TARGET_PR_REF, eventAt: edge.createdAt - 1, satisfiedReason: `pr:replay_${total}` });
                        } else if (ev === "write_done" || ev === "gate_passed" || ev === "group_premerge_passed" || ev === "race_winner_gate_ok") {
                          ledger.deps.satisfyByReportDone({ upstreamThreadId: tUp, eventAt: edge.createdAt - 1, satisfiedReason: `report:replay:${total}` });
                        }
                      } else {
                        fireTrigger(ev, tUp, edge.edgeId, edge.createdAt + 1_000, total);
                      }

                      await projectsRuntime.scanAndDeliverPendingReadySignals();

                      const shouldSatisfy = expectedEdgeSatisfied(satisfyOn, ev, timing);
                      const edgeAfter = ledger.deps.get(edge.edgeId)!;
                      const depStatus = ledger.deps.statusOf(tDown).depStatus;
                      const sugs = ledger.roleSuggestions.list("role_cov");
                      const cards = state.storage.sql
                        .exec<{ id: string }>(`SELECT id FROM sh_outbound WHERE id = 'depready:${tDown}:${edge.edgeId}'`)
                        .toArray();

                      const label = `${satisfyOn}|${ev}|${timing}|upArch=${upArch}|dnArch=${downArch}|role=${roleCase}|dnRun=${downRunning}`;
                      expect(edgeAfter.status, label).toBe(shouldSatisfy ? "satisfied" : "blocking");
                      expect(depStatus, label).toBe(shouldSatisfy ? "ready" : "blocked");
                      expect(checkThreadWriteBlocked(ledger, tDown).blocked, label).toBe(!shouldSatisfy);

                      if (!shouldSatisfy || downArch) {
                        expect(sugs.length, label).toBe(0);
                        expect(cards.length, label).toBe(0);
                      } else if (roleCase === "active_covered") {
                        satisfiedCount += 1;
                        roleSugCount += 1;
                        expect(sugs.length, label).toBe(1);
                        expect(cards.length, label).toBe(0);
                        expect(edgeAfter.readySignalAt, label).not.toBeNull();
                      } else {
                        satisfiedCount += 1;
                        cardCount += 1;
                        expect(sugs.length, label).toBe(0);
                        expect(cards.length, label).toBe(1);
                        expect(edgeAfter.readySignalAt, label).not.toBeNull();
                        expect(ledger.deps.isReadyCardOpen(tDown, edge.edgeId), label).toBe(!downRunning);
                      }
                    }
                  }
                }
              }
            }
          }
        }
        return { total, satisfiedCount, roleSugCount, cardCount };
      } finally {
        internals.drainNotifications = realDrainNotif;
        internals.drainWakes = realDrainWakes;
      }
    });

    expect(summary.total).toBe(3_120);
    expect(summary.satisfiedCount).toBeGreaterThan(0);
    expect(summary.roleSugCount).toBeGreaterThan(0);
    expect(summary.cardCount).toBeGreaterThan(0);
  }, 120_000);

  it("verifies all 240 combinations of the sendToWorker write-gate sub-table (state × gateStatus × inFlight × source)", async () => {
    const checked = await runInDurableObject(ownerStub(), async (instance: Steward, state: DurableObjectState) => {
      const exec = (q: string) => state.storage.sql.exec(q);
      const { ledger, dispatcher } = instance as unknown as { ledger: Steward["ledger"]; dispatcher: Steward["dispatcher"] };
      const now = Date.now();
      exec(`INSERT INTO sh_machine (deviceId, name, online, maxWorkers, lastSeen) VALUES ('dev_s', 'send-mac', 1, 8, ${now})`);
      exec(`INSERT INTO sh_repo (repoId, deviceId, name, path, remote, updatedAt) VALUES ('repo-s', 'dev_s', 'svc', '/svc', 'git@github.com:acme/svc.git', ${now})`);

      const tUp = ledger.threads.create({ title: "Gate Up", goal: "" }).threadId;
      const tBlocked = ledger.threads.create({ title: "Gate Down", goal: "" }).threadId;
      ledger.deps.add({ threadId: tBlocked, dependsOnThreadId: tUp, satisfyOn: "manual", createdBy: "user:gate" });

      const states: readonly WorkerStateCase[] = ["running", "starting", "lost", "idle"];
      const gateStatuses: readonly GateStatusCase[] = ["none", "checking_local", "pending_review", "repairing", "passed"];
      const inFlights: readonly InFlightCase[] = ["none", "valid_answer", "closed_answer", "valid_advisor"];
      const sources: readonly CallerSource[] = ["tool", "web_direct", "internal"];

      let count = 0;
      for (const wState of states) {
        for (const gStatus of gateStatuses) {
          for (const inf of inFlights) {
            for (const source of sources) {
              count += 1;
              for (const tbl of ["outbox", "sh_question", "sh_proposal", "sh_report", "sh_worker"]) {
                exec(`DELETE FROM ${tbl}`);
              }

              const wId = `w_gate_${count}`;
              exec(
                `INSERT INTO sh_worker (workerId, threadId, deviceId, repoId, agent, mode, state, gateStatus, createdAt, updatedAt)
                 VALUES ('${wId}', '${tBlocked}', 'dev_s', 'repo-s', 'pi', 'write', '${wState}', '${gStatus}', ${now}, ${now})`,
              );

              let internalToken: SendToWorkerInFlight | undefined;
              if (inf === "valid_answer" || inf === "closed_answer") {
                const qid = `q_${count}`;
                ledger.questions.insert({ qid, threadId: tBlocked, workerId: wId, text: "Need decision", kind: "report" });
                if (inf === "closed_answer") ledger.questions.close(qid, "done");
                internalToken = { kind: "answer", qid };
              } else if (inf === "valid_advisor") {
                const consultId = `adv_${count}`;
                const advWorkerId = `w_adv_${count}`;
                exec(
                  `INSERT INTO sh_worker (workerId, threadId, deviceId, repoId, agent, mode, state, createdAt, updatedAt)
                   VALUES ('${advWorkerId}', '${tBlocked}', 'dev_s', 'repo-s', 'pi', 'readonly', 'idle', ${now}, ${now})`,
                );
                exec(
                  `INSERT INTO sh_report (workerId, seq, threadId, status, summary, receivedAt)
                   VALUES ('${advWorkerId}', 1, '${tBlocked}', 'done', 'Advisor done', ${now})`,
                );
                exec(
                  `INSERT INTO sh_proposal (id, workerId, seq, threadId, kind, proposalKey, dedupeKey, targetRepoRef, prompt, reason, status, spawnedWorkerId, createdAt)
                   VALUES ('${consultId}', '${wId}', 1, '${tBlocked}', 'advisor_consult', 'pk_${count}', 'dk_${count}', 'repo-s', 'Consult', 'Check', 'approved', '${advWorkerId}', ${now})`,
                );
                internalToken = { kind: "advisor", consultId };
              }

              const outcome = await dispatcher.sendToWorker({
                workerId: wId,
                text: "Continue task",
                intent: "auto",
                provenance: source === "web_direct" ? "web_direct" : "user:test",
                cmdId: `cmd_sub_${count}`,
                ...(source === "internal" && internalToken ? { inFlight: internalToken } : {}),
              });

              const tag = `${wState}|${gStatus}|${inf}|${source}`;
              if (expectedSendAllowed(wState, gStatus, inf, source)) {
                expect(outcome.kind, tag).toBe("sent");
              } else {
                expect(outcome, tag).toMatchObject({ kind: "refused", error: "blocked_by_dependencies" });
              }
            }
          }
        }
      }
      return count;
    });

    expect(checked).toBe(240);
  }, 60_000);
});
