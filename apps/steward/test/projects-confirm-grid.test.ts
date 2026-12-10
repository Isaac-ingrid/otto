// ADR-0025 Owner Workflow Slice 1 exhaustive decision-table test (`validateDepReadyConfirmation`):
// Sweeps 6,480 combinations across Thread state, dependency readiness, creation-time target binding,
// post-display repository mutations, display-version `targetToken` freshness, online/offline state,
// request payload shape, and Resident Role repository scope.
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { validateDepReadyConfirmation } from "../src/dep-ready-confirm.ts";
import { computeDepReadyTargetToken } from "../src/dep-ready-target.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, resetLedgerState } from "./helpers.ts";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

const THREAD_STATES = ["active", "archived"] as const;
const DEP_STATES = ["blocked", "none", "ready_open", "ready_started"] as const;
const CREATION_STATES = ["created_pinned_ready_A", "created_pinned_unavail_A", "created_unpinned"] as const;
const LIVE_REPO_STATES = [
  "pinned_A_online",
  "pinned_A_offline",
  "pinned_B_online",
  "unpinned_cand_B_online",
  "unpinned_cand_B_offline",
] as const;
const REQUEST_SHAPES = [
  "omitted",
  "partial_repo_only",
  "pinned_A",
  "pinned_B",
  "selected_B",
  "selected_unknown",
] as const;
const TOKEN_STATES = ["no_token", "stale_token", "fresh_token"] as const;
const ROLE_SCOPES = ["no_role", "role_all", "role_A_only"] as const;

type ExpectedOutcome =
  | { ok: true; repoId: string; targetMode: "pinned" | "selected" }
  | { ok: false; status: number; code: string };

function expectedDecision(p: {
  thState: (typeof THREAD_STATES)[number];
  depState: (typeof DEP_STATES)[number];
  created: (typeof CREATION_STATES)[number];
  live: (typeof LIVE_REPO_STATES)[number];
  req: (typeof REQUEST_SHAPES)[number];
  tokenState: (typeof TOKEN_STATES)[number];
  roleScope: (typeof ROLE_SCOPES)[number];
}): ExpectedOutcome {
  if (p.thState === "archived") return { ok: false, status: 409, code: "thread_archived" };
  if (p.depState === "blocked") return { ok: false, status: 409, code: "blocked_by_dependencies" };
  if (p.depState === "none" || p.depState === "ready_started") {
    return { ok: false, status: 409, code: "ready_signal_stale" };
  }
  if (p.req === "partial_repo_only" || (p.req === "omitted" && p.tokenState !== "no_token")) {
    return { ok: false, status: 400, code: "repo_target_invalid" };
  }

  const livePinned =
    p.live === "pinned_A_online" || p.live === "pinned_A_offline"
      ? "repo-a"
      : p.live === "pinned_B_online"
        ? "repo-b"
        : null;
  const boundPinned = p.created === "created_unpinned" ? null : "repo-a";
  const pinChanged = livePinned !== boundPinned;

  if (p.tokenState === "stale_token") {
    return { ok: false, status: 409, code: "pinned_repo_changed" };
  }
  if (pinChanged && p.tokenState !== "fresh_token") {
    return { ok: false, status: 409, code: "pinned_repo_changed" };
  }

  if (p.req === "pinned_A") {
    if (livePinned !== "repo-a") return { ok: false, status: 409, code: "pinned_repo_changed" };
  } else if (p.req === "pinned_B") {
    if (livePinned !== "repo-b") return { ok: false, status: 409, code: "pinned_repo_changed" };
  } else if (p.req === "selected_B" || p.req === "selected_unknown") {
    if (livePinned !== null) return { ok: false, status: 409, code: "pinned_repo_changed" };
  } else {
    const staticAllowed = p.created === "created_pinned_ready_A" && !pinChanged;
    if (!staticAllowed) {
      return { ok: false, status: 409, code: pinChanged ? "pinned_repo_changed" : "repo_selection_required" };
    }
  }

  if (livePinned !== null) {
    if (livePinned === "repo-b" && p.roleScope === "role_A_only") {
      return { ok: false, status: 409, code: "out_of_role_scope" };
    }
    if (p.live === "pinned_A_offline") return { ok: false, status: 409, code: "machine_offline" };
    return { ok: true, repoId: livePinned, targetMode: "pinned" };
  }

  const targetRepo = p.req === "selected_B" ? "repo-b" : "repo-unknown";
  if (targetRepo !== "repo-b" || p.roleScope === "role_A_only") {
    return { ok: false, status: 409, code: "repo_target_invalid" };
  }
  if (p.live === "unpinned_cand_B_offline") {
    return { ok: false, status: 409, code: "machine_offline" };
  }
  return { ok: true, repoId: "repo-b", targetMode: "selected" };
}

describe("ADR-0025 Slice 1: exhaustive 6,480-case validateDepReadyConfirmation decision grid", () => {
  it("matches expected confirmation verdict across all 6,480 combinations including unrefreshed pin-swap blocking", async () => {
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);

      ledger.machines.upsertFromHello({
        t: "hello", id: "h_a", protocol: { min: 1, max: 1 }, deviceId: "dev_a", bootId: "b1", connEpoch: 1,
        connector: { version: "1.0.0", os: "linux", arch: "x64", node: "v24" },
        machine: { name: "m-a", memTotalMB: 8192, memFreeMB: 4096 },
        agents: [{ kind: "pi", version: "1.0", capabilities: {} }],
        repos: [{ repoId: "repo-a", name: "repo-a", path: "/srv/a", capabilityKind: "git", defaultBranch: "main", remote: "git@github.com:acme/a.git" }],
        workers: [], pendingAcks: [], limits: { maxWorkers: 4, running: 0 },
      });
      ledger.machines.upsertFromHello({
        t: "hello", id: "h_b", protocol: { min: 1, max: 1 }, deviceId: "dev_b", bootId: "b2", connEpoch: 1,
        connector: { version: "1.0.0", os: "linux", arch: "x64", node: "v24" },
        machine: { name: "m-b", memTotalMB: 8192, memFreeMB: 4096 },
        agents: [{ kind: "pi", version: "1.0", capabilities: {} }],
        repos: [{ repoId: "repo-b", name: "repo-b", path: "/srv/b", capabilityKind: "git", defaultBranch: "main", remote: "git@github.com:acme/b.git" }],
        workers: [], pendingAcks: [], limits: { maxWorkers: 4, running: 0 },
      });

      const roleAll = ledger.roles.upsert({
        slug: "grid-all", name: "Grid All", soulText: "All", scopeMode: "all_repos", scopedRepoIds: [], allowedToolPreset: "triage_readonly",
      });
      const roleAOnly = ledger.roles.upsert({
        slug: "grid-a", name: "Grid A", soulText: "A only", scopeMode: "selected_repos", scopedRepoIds: ["repo-a"], allowedToolPreset: "triage_readonly",
      });
      const projB = ledger.projects.upsert({ slug: "grid-proj", name: "Grid Proj", repoIds: ["repo-b"] });
      const tUp = ledger.threads.create({ title: "Grid Up", goal: "" }).threadId;
      const tDown = ledger.threads.create({ title: "Grid Down", goal: "", projectId: projB.projectId }).threadId;

      let checked = 0;
      for (const thState of THREAD_STATES) {
        for (const depState of DEP_STATES) {
          sql`DELETE FROM sh_worker WHERE threadId = ${tDown}`;
          sql`DELETE FROM sh_thread_dep WHERE threadId = ${tDown}`;
          sql`DELETE FROM sh_timeline WHERE threadId = ${tDown}`;
          ledger.threads.setArchived(tDown, false);

          let edgeId: string | null = "dep_grid_edge";
          if (depState === "blocked") {
            edgeId = ledger.deps.add({ edgeId: "dep_grid_edge", threadId: tDown, dependsOnThreadId: tUp, createdBy: "user:g" }).edgeId;
          } else if (depState === "ready_open" || depState === "ready_started") {
            edgeId = ledger.deps.add({ edgeId: "dep_grid_edge", threadId: tDown, dependsOnThreadId: tUp, createdBy: "user:g" }).edgeId;
            ledger.deps.satisfyManual(edgeId, "grid-sat");
            if (depState === "ready_started") {
              ledger.workers.register({
                workerId: "w_grid_started", threadId: tDown, deviceId: "dev_a", repoId: "repo-a", agent: "pi", mode: "write", cmdId: "c_grid",
              });
            }
          }
          if (thState === "archived") ledger.threads.setArchived(tDown, true);

          for (const live of LIVE_REPO_STATES) {
            ledger.machines.setOnline("dev_a", live !== "pinned_A_offline");
            ledger.machines.setOnline("dev_b", live !== "unpinned_cand_B_offline");
            const nextPin =
              live === "pinned_A_online" || live === "pinned_A_offline"
                ? "repo-a"
                : live === "pinned_B_online"
                  ? "repo-b"
                  : null;
            sql`DELETE FROM sh_thread_repo WHERE threadId = ${tDown}`;
            sql`UPDATE sh_thread SET pinnedRepoId = ${nextPin} WHERE threadId = ${tDown}`;

            for (const created of CREATION_STATES) {
              const boundPinnedRepoId = created === "created_unpinned" ? null : "repo-a";
              const boundPinNonce = "nonce_initial";
              const livePinNonce = nextPin !== boundPinnedRepoId ? "nonce_changed" : "nonce_initial";
              sql`
                INSERT INTO sh_web_request (id, payload, status, createdAt)
                VALUES (${`meta:pinrev:${tDown}`}, ${livePinNonce}, 'meta', 1)
                ON CONFLICT (id) DO UPDATE SET payload = excluded.payload
              `;
              const freshRow = ledger.threads.get(tDown)!;
              const freshToken = computeDepReadyTargetToken(freshRow, livePinNonce, edgeId);
              const staticConfirmAllowed = created === "created_pinned_ready_A";

              for (const req of REQUEST_SHAPES) {
                const reqParams =
                  req === "omitted"
                    ? { requestedRepoId: null, requestedTargetMode: null }
                    : req === "partial_repo_only"
                      ? { requestedRepoId: "repo-b", requestedTargetMode: null }
                      : req === "pinned_A"
                        ? { requestedRepoId: "repo-a", requestedTargetMode: "pinned" as const }
                        : req === "pinned_B"
                          ? { requestedRepoId: "repo-b", requestedTargetMode: "pinned" as const }
                          : req === "selected_B"
                            ? { requestedRepoId: "repo-b", requestedTargetMode: "selected" as const }
                            : { requestedRepoId: "repo-unknown", requestedTargetMode: "selected" as const };

                for (const tokenState of TOKEN_STATES) {
                  const requestedTargetToken =
                    tokenState === "no_token" ? null : tokenState === "fresh_token" ? freshToken : "drt_stale_token";

                  for (const roleScope of ROLE_SCOPES) {
                    const role = roleScope === "no_role" ? null : roleScope === "role_all" ? roleAll : roleAOnly;
                    const actual = validateDepReadyConfirmation({
                      ledger,
                      threadId: tDown,
                      edgeId,
                      role,
                      ...reqParams,
                      requestedTargetToken,
                      boundPinnedRepoId,
                      boundPinNonce,
                      staticConfirmAllowed,
                    });
                    const exp = expectedDecision({ thState, depState, created, live, req, tokenState, roleScope });
                    const label = `${thState}/${depState}/${created}/${live}/${req}/${tokenState}/${roleScope}`;
                    if (exp.ok) {
                      expect(actual.ok, label).toBe(true);
                      if (actual.ok) {
                        expect(actual.repoId, label).toBe(exp.repoId);
                        expect(actual.targetMode, label).toBe(exp.targetMode);
                      }
                    } else {
                      expect(actual.ok, label).toBe(false);
                      if (!actual.ok) {
                        expect(actual.status, label).toBe(exp.status);
                        expect(actual.code, label).toBe(exp.code);
                      }
                    }
                    checked += 1;
                  }
                }
              }
            }
          }
        }
      }
      expect(checked).toBe(6_480);
    });
  });
});
