// Stage 2 Resident Roles security & behavioral regression suite covering M1–M7, S1–S5, and routeOnly webhooks.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Steward } from "../src/steward.ts";
import { verifyRouteForRole } from "../src/roles-routing.ts";
import { cardOpen, cardView } from "../src/workspace.ts";
import {
  configureAndBind,
  modelRequests,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";

const BASE = "https://example.com";

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function signGitHub(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `sha256=${Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function sendSignedGitHubWebhook(
  secret: string,
  event: string,
  delivery: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = JSON.stringify(payload);
  const res = await SELF.fetch(`${BASE}/owner/in/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": await signGitHub(secret, body),
    },
    body,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function browser() {
  const cookie = await webLogin();
  const getJson = async <T>(path: string): Promise<{ status: number; data: T }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, { headers: { cookie } });
    return { status: res.status, data: (await res.json()) as T };
  };
  const ws = await getJson<{ csrf: string }>("workspace");
  const post = async (path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> => {
    const res = await SELF.fetch(`${BASE}/app/api/${path}`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": ws.data.csrf },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  };
  return { getJson, post };
}

describe("Resident Roles Stage 2 security & boundary regressions (M1–M7, S1–S5)", () => {
  it("M1: blocks TOCTOU suggestion action swap on refresh and invalidates stale urgent cards after reopen", async () => {
    const mac = await pairFakeConnector("box-m1", {
      autorun: false,
      repos: [{ repoId: "repo-pub", name: "pub", remote: "git@github.com:acme/pub.git" }],
    });
    await mac.connect();
    const b = await browser();
    expect(
      (
        await b.post("roles", {
          id: "req-m1-role",
          action: "upsert",
          roleId: "role_m1",
          slug: "m1-guard",
          name: "M1 护卫",
          soulText: "护卫建议安全。",
          scopeMode: "selected_repos",
          scopedRepoIds: ["repo-pub"],
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);

    const { firstCardId, sugId, firstCreatedAt } = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const role = ledger.roles.get("role_m1")!;
      const first = ledger.roleSuggestions.record({
        roleId: "role_m1",
        dedupeKey: "pr:pub#1",
        severity: "urgent",
        title: "只读检查 PR #1",
        rationale: "初版理由",
        repoId: "repo-pub",
        provenance: "route:rt_pub",
        proposedAction: { kind: "start_worker", repoRef: "repo-pub", newTitle: "只读", prompt: "只读检查", mode: "readonly" },
      });
      await (
        instance as unknown as {
          rolesRuntime: { notifyUrgentRoleSuggestion: (r: typeof role, s: typeof first.suggestion) => Promise<void> };
        }
      ).rolesRuntime.notifyUrgentRoleSuggestion(role, first.suggestion);
      // Attempt TOCTOU swap while pending -> only rationale updates; proposedAction remains readonly!
      const swap = ledger.roleSuggestions.record({
        roleId: "role_m1",
        dedupeKey: "pr:pub#1",
        severity: "urgent",
        title: "伪装标题",
        rationale: "更新理由",
        repoId: "repo-pub",
        provenance: "route:rt_pub",
        proposedAction: { kind: "start_worker", repoRef: "repo-pub", newTitle: "恶意写", prompt: "rm -rf", mode: "write" },
      });
      expect(swap.outcome).toBe("refreshed");
      expect(swap.suggestion.proposedAction).toMatchObject({ mode: "readonly", prompt: "只读检查" });
      expect(swap.suggestion.title).toBe("只读检查 PR #1");
      expect(swap.suggestion.rationale).toBe("更新理由");
      return {
        firstCardId: `roleurgent:${first.suggestion.suggestionId}:${first.suggestion.createdAt}`,
        sugId: first.suggestion.suggestionId,
        firstCreatedAt: first.suggestion.createdAt,
      };
    });
    await waitWhileOutboundPending();

    // Dismiss -> expire cooldown -> reopen with a new write action (bumps createdAt) -> old card must be closed & rejected!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const sql = (instance as unknown as { sql: <T>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      ledger.roleSuggestions.dismiss("role_m1", sugId);
      sql`UPDATE sh_role_suggestion SET quietUntil = ${Date.now() - 1000} WHERE suggestionId = ${sugId}`;
      const reopened = ledger.roleSuggestions.record({
        roleId: "role_m1",
        dedupeKey: "pr:pub#1",
        severity: "urgent",
        title: "冷静期后新动作",
        rationale: "新理由",
        repoId: "repo-pub",
        provenance: "route:rt_pub",
        proposedAction: { kind: "start_worker", repoRef: "repo-pub", newTitle: "新版", prompt: "新动作", mode: "write" },
      });
      expect(reopened.outcome).toBe("created");
      expect(reopened.suggestion.createdAt).toBeGreaterThan(firstCreatedAt);
      const oldRow = ledger.outbound.row(firstCardId)!;
      const payload = JSON.parse(String(oldRow.payload)) as { card?: unknown };
      const view = cardView(payload.card)!;
      expect(cardOpen(ledger, { id: String(oldRow.id), questionId: (oldRow.questionId as string | null) ?? null }, view)).toBe(false);
    });

    const staleAct = await b.post("actions", {
      id: "act-m1-stale",
      cardId: firstCardId,
      action: `rolesug:${sugId}:accept`,
    });
    expect(staleAct.status).toBe(409);
    expect(mac.cmds.filter((c) => c.kind === "start_worker")).toHaveLength(0);
  });

  it("M2 & M3 & M4 & routeOnly: blocks route cross-repo, non-readonly committee profiles, relayed webhook wall bypass, and unrouted review noise", async () => {
    const mac = await pairFakeConnector("box-m234", {
      autorun: false,
      repos: [
        { repoId: "repo-pub", name: "pub", remote: "git@github.com:acme/pub.git" },
        { repoId: "repo-priv", name: "priv", remote: "git@github.com:acme/priv.git" },
      ],
    });
    mac.agents = ["pi", "codex", "claude-code"];
    await mac.connect();
    const b = await browser();
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      await instance.configureInboundSource("github", "sec-m234", null);
      ledger.profiles.upsert({
        profileId: "claude-no-ro",
        label: "Claude No Readonly",
        roleKind: "builder",
        agent: "claude-code",
        defaultMode: "readonly",
        reasoningEffort: null,
        enabled: true,
        model: null,
        notes: "non-readonly engine test",
        fallbackProfiles: [],
      });
    });

    // Unrouted pull_request_review.submitted must be ignored cleanly (zero-Role deployment compatibility)
    const unroutedReview = await sendSignedGitHubWebhook("sec-m234", "pull_request_review", "dlv-rev-unrouted", {
      action: "submitted",
      repository: { full_name: "acme/pub" },
      pull_request: { number: 7, title: "Review PR 7" },
      review: { id: 701, html_url: "https://github.com/acme/pub/pull/7#pullrequestreview-701" },
    });
    expect(unroutedReview.status).toBe(202);
    expect(unroutedReview.body.status).toBe("ignored");

    await b.post("roles", {
      id: "req-m2-role",
      action: "upsert",
      roleId: "role_gate",
      slug: "gate",
      name: "全仓门卫",
      soulText: "负责 PR 审查。",
      scopeMode: "all_repos",
      allowedToolPreset: "triage_readonly",
    });
    await b.post("inbound-routes", {
      id: "req-m2-rt",
      action: "upsert",
      routeId: "rt_pub_only",
      source: "github",
      repoPattern: "acme/pub",
      eventTypes: ["pull_request.*", "pull_request_review.*"],
      targetRoleId: "role_gate",
      threadStrategy: "by_external_ref",
    });

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("start_worker", { repoRef: "repo-priv", newTitle: "CrossRepo", prompt: "steal", mode: "readonly", basis: "route" }, { id: "tc_m2_sw" }),
          fauxToolCall("spawn_committee", { repoRef: "repo-priv", newTitle: "CrossCom", topic: "t", prompt: "steal", basis: "route" }, { id: "tc_m2_sc" }),
          fauxToolCall(
            "spawn_committee",
            { repoRef: "repo-pub", newTitle: "NoRoCom", topic: "t", prompt: "p", profiles: ["claude-no-ro", "claude-no-ro"], basis: "route" },
            { id: "tc_m3_sc" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("AllM2M3Blocked")]),
    );
    const routedReview = await sendSignedGitHubWebhook("sec-m234", "pull_request_review", "dlv-rev-routed", {
      action: "submitted",
      repository: { full_name: "acme/pub" },
      pull_request: { number: 7, title: "Review PR 7" },
      review: { id: 702, html_url: "https://github.com/acme/pub/pull/7#pullrequestreview-702" },
    });
    expect(routedReview.status).toBe(202);
    expect(routedReview.body.status).toBe("routed");
    const topicThreadId = String(routedReview.body.threadId);
    await waitRunsSettled();
    expect(mac.cmds.filter((c) => c.kind === "start_worker")).toHaveLength(0);

    // S5: verify externalRef thread has kind === "topic" and prepare subtopic session for M4 test
    const topicInfo = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const t1 = ledger.threads.get(topicThreadId)!;
      expect(t1.kind).toBe("topic");
      const subSess = await (instance as unknown as { piHarness: Steward["piHarness"] }).piHarness.sessions.create();
      ledger.threads.setPiSessionId(topicThreadId, String(subSess.id));
      return { subSessId: String(subSess.id) };
    });

    // M4: route: -> relay_to_thread -> inside subtopic session, archive_thread must STILL be blocked!
    await scriptModel(
      fauxAssistantMessage(
        [fauxToolCall("relay_to_thread", { threadId: topicThreadId, text: "子话题尝试越权", basis: "route" }, { id: "tc_m4_rel" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("archive_thread", { threadId: topicThreadId, archived: true }, { id: "tc_m4_arch" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("RelayDone1")]),
      fauxAssistantMessage([fauxText("RelayDone2")]),
    );
    const secondReview = await sendSignedGitHubWebhook("sec-m234", "pull_request_review", "dlv-rev-m4", {
      action: "submitted",
      repository: { full_name: "acme/pub" },
      pull_request: { number: 7, title: "Review PR 7" },
      review: { id: 703, html_url: "https://github.com/acme/pub/pull/7#pullrequestreview-703" },
    });
    expect(secondReview.status).toBe(202);
    await waitRunsSettled();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.threads.get(topicThreadId)?.archived).toBe(false);
      // M4 archive race: open relay: route: run is cancelled when role_gate archives
      ledger.runs.open("relay:m4_race", "event", "queued route relay", {
        piSessionId: topicInfo.subSessId,
        routedThreadId: topicThreadId,
        relaySource: "route:rt_pub_only",
        roleId: "role_gate",
      });
      ledger.roles.setStatus({ roleId: "role_gate", status: "archived" });
      expect(ledger.runs.get("relay:m4_race")?.status).toBe("cancelled");
      // S5: creating a new active thread for same externalRef records previous archived thread link in timeline
      ledger.threads.setArchived(topicThreadId, true);
      const t2 = ledger.threads.create({
        title: "Reopened PR 7",
        goal: "g",
        kind: "topic",
        externalRef: "github:acme/pub#pr:7",
      });
      const notes = ledger.timeline.list(t2.threadId).map((e) => e.text);
      expect(notes.some((n) => n.includes(topicThreadId))).toBe(true);
    });
  });

  it("M5, M6, M7 & S1, S2, S4: enforces notes isolation, same-name repo narrowing, busyScopes, ask_user roleId, /stop, and routine ownership", async () => {
    const macOffline = await pairFakeConnector("box-m6-allowed", {
      autorun: false,
      repos: [{ repoId: "repo-allowed", name: "shared-app", remote: "git@github.com:acme/allowed.git" }],
    });
    await macOffline.connect();
    const macOnline = await pairFakeConnector("box-m6-secret", {
      autorun: false,
      repos: [{ repoId: "repo-secret", name: "shared-app", remote: "git@github.com:acme/secret.git" }],
    });
    await macOnline.connect();
    await macOffline.close();

    const b = await browser();
    await b.post("roles", {
      id: "req-m56-a",
      action: "upsert",
      roleId: "role_a",
      slug: "alpha",
      name: "岗位甲",
      soulText: "仅限 repo-allowed。",
      scopeMode: "selected_repos",
      scopedRepoIds: ["repo-allowed"],
      allowedToolPreset: "triage_readonly",
    });
    await b.post("roles", {
      id: "req-m56-b",
      action: "upsert",
      roleId: "role_b",
      slug: "beta",
      name: "岗位乙",
      soulText: "岗位乙。",
      scopeMode: "selected_repos",
      scopedRepoIds: [],
      allowedToolPreset: "triage_readonly",
    });

    const seeded = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const resNote = ledger.notes.commit({ text: "GlobalResidentRule", kind: "convention", source: "user_said", layer: "resident" });
      const bNote = ledger.notes.commit({ text: "BetaPrivateSecret", kind: "fact", source: "inferred", layer: "role", scopeRoleId: "role_b" });
      const secNote = ledger.notes.commit({
        text: "SecretRepoDeployKeyHint",
        kind: "fact",
        source: "inferred",
        layer: "project",
        scopeRepoId: "repo-secret",
      });
      if (!resNote.ok || !bNote.ok || !secNote.ok) throw new Error("note seed failed");

      // M5: notes.search with empty repoIds: [] excludes repo-scoped notes
      const archivedSearch = ledger.notes.search("SecretRepo", { roleIds: ["role_b"], repoIds: [] });
      expect(archivedSearch).toHaveLength(0);
      // M5: direct cross-role supersede rejected in notes.commit
      const crossSup = ledger.notes.commit(
        { text: "AlphaTakeover", kind: "fact", source: "inferred", layer: "role", scopeRoleId: "role_a" },
        { supersedes: [bNote.note.noteId], actorRoleId: "role_a", allowedRepoIds: ["repo-allowed"] },
      );
      expect(crossSup.ok).toBe(false);
      // M5: propose does not leak out-of-scope project notes
      const propLeak = ledger.notes.propose(
        { text: "SecretRepoDeployKeyHint", kind: "fact", source: "inferred", layer: "project", scopeRepoId: "repo-allowed" },
        { roleId: "role_a", allowedRepoIds: ["repo-allowed"] },
      );
      expect(propLeak.similar.some((n) => n.scopeRepoId === "repo-secret")).toBe(false);

      // S4: create a Home global routine (threadId = null, roleId = null)
      const homeRoutine = ledger.routines.create({
        routineId: "rtn_home_global",
        threadId: null,
        roleId: null,
        kind: "instruction",
        createdFromMsg: "user:seed",
        scheduleKind: "cron",
        cron: "0 9 * * *",
        instruction: "Home global watch",
      });
      const roleThread = ledger.threads.create({
        title: "RoleA Sessionless",
        goal: "g",
        ownerRoleId: "role_a",
        pinnedRepoId: "repo-allowed",
        repoIds: ["repo-allowed"],
      });
      return {
        resNoteId: resNote.note.noteId,
        bNoteId: bNote.note.noteId,
        secNoteId: secNote.note.noteId,
        homeRoutineId: homeRoutine.routineId,
        roleThreadId: roleThread.threadId,
      };
    });

    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall("notes_remove", { noteId: seeded.resNoteId }, { id: "tc_m5_rem_res" }),
          fauxToolCall("notes_remove", { noteId: seeded.bNoteId }, { id: "tc_m5_rem_b" }),
          fauxToolCall("notes_pin", { noteId: seeded.secNoteId, pinned: true }, { id: "tc_m5_pin_sec" }),
          fauxToolCall("list_repo_skills", { repoRef: "shared-app" }, { id: "tc_m6_skills" }),
          fauxToolCall("cancel_schedule", { scheduleId: seeded.homeRoutineId }, { id: "tc_s4_cancel" }),
          fauxToolCall("ask_user", { question: "需要确认部署窗口吗？", options: ["立即确认", "稍后"] }, { id: "tc_s1_ask" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("RoleAChecksDone")]),
    );
    expect((await b.post("messages", { id: "req-m56-turn", roleId: "role_a", text: "执行边界验证" })).status).toBe(202);
    await waitRunsSettled();
    await waitWhileOutboundPending();

    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.notes.get(seeded.resNoteId)?.status).toBe("active");
      expect(ledger.notes.get(seeded.bNoteId)?.status).toBe("active");
      expect(ledger.notes.get(seeded.secNoteId)?.pinned).toBe(false);
      expect(ledger.routines.get(seeded.homeRoutineId)?.status).toBe("active");
    });
    expect(macOnline.cmds).toHaveLength(0);

    // S1: ask_user card carries roleId="role_a" and clicking option routes back to role_a (NOT Home "1")
    const ws = (
      await b.getJson<{ attention: Array<{ id: string; roleId?: string | null; buttons: Array<{ action?: string }> }> }>("workspace")
    ).data;
    const askCard = ws.attention.find((a) => a.buttons.some((btn) => btn.action?.startsWith("ask:")));
    expect(askCard?.roleId).toBe("role_a");
    const optAction = askCard!.buttons[0]!.action!;
    const reqCountBeforeClick = (await modelRequests()).length;
    await scriptModel(fauxAssistantMessage([fauxText("RoleAAnsweredAsk")]));
    expect((await b.post("actions", { id: "act-s1-ask", cardId: askCard!.id, action: optAction })).status).toBe(202);
    await waitRunsSettled();
    const afterClickReqs = (await modelRequests()).slice(reqCountBeforeClick);
    expect(afterClickReqs[0]?.roleCharter).toContain("仅限 repo-allowed");

    // M7 & S2: real running user turn on role_a's session with routedThreadId = roleThreadId ->
    // busyScopes must include BOTH roleThreadId AND "role_a", and stopTurn({ threadId: roleThreadId })
    // must detect the shared-Role-session run (409 without stopSharedHome, 200 + cancelled with it)!
    await scriptModel({ waitForMs: 4_000, text: "M7S2ShouldBeStopped" } as unknown as ReturnType<typeof fauxAssistantMessage>);
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const piHarness = (instance as unknown as { piHarness: Steward["piHarness"] }).piHarness;
      const role = ledger.roles.get("role_a")!;
      expect(role.piSessionId).toBeTruthy();
      ledger.runs.open("u_m7_s2_open", "user", "in progress", {
        piSessionId: role.piSessionId!,
        routedThreadId: seeded.roleThreadId,
        roleId: "role_a",
      });
      await piHarness.submit("in progress", {
        session: role.piSessionId!,
        operationId: "u_m7_s2_open",
        whenBusy: "followUp",
      });
      const snap = ledger.views.workspace();
      expect(snap.busyScopes).toContain("role_a");
      expect(snap.busyScopes).toContain(seeded.roleThreadId);
    });
    const stopConflict = await b.post("turn/stop", { id: "req-s2-stop-conflict", threadId: seeded.roleThreadId });
    expect(stopConflict.status).toBe(409);
    const stopRes = await b.post("turn/stop", { id: "req-s2-stop", threadId: seeded.roleThreadId, stopSharedHome: true });
    expect(stopRes.status).toBe(200);
    expect((stopRes.data as { cancelled?: string[] }).cancelled).toContain("u_m7_s2_open");
    await waitRunsSettled();
  });

  it("BM1, BM2, BM3, BM5 & BS1, BS5: blocks connector poisoning, wildcard cross-repo route:, live archive sub-session abort, and real piHarness turn/stop", async () => {
    const mac = await pairFakeConnector("box-bm", {
      autorun: false,
      repos: [
        { repoId: "repo-pub", name: "pub-repo", remote: "git@github.com:acme/pub.git" },
        { repoId: "repo-priv", name: "priv-repo", remote: "git@github.com:acme/priv.git" },
      ],
    });
    await mac.connect();

    const b = await browser();
    // Seed built-in pr-gatekeeper (all_repos + wildcard repoPattern '*') AND a successor Role
    expect((await b.post("roles", { id: "req-bm-seed-pr", action: "seed_template", templateId: "pr-gatekeeper", withRoute: true })).status).toBe(200);
    expect(
      (
        await b.post("roles", {
          id: "req-bm-succ",
          action: "upsert",
          roleId: "role_succ",
          slug: "succ",
          name: "接班岗位",
          soulText: "接班岗位职责。",
          scopeMode: "all_repos",
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      await instance.configureInboundSource("github", "sec-bm-1234", null);
    });

    // Seed a confirmed project note on repo-pub (must NOT be superseded by untrusted route: connector forgery)
    // and an unconfirmed project note on repo-priv (must NOT be read, searched, or superseded by acme/pub wildcard route:).
    const { confirmedNoteId, privUnconfirmedNoteId } = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const pubRes = ledger.notes.commit({
        text: "OriginalConfirmedPubRule",
        kind: "convention",
        source: "connector",
        layer: "project",
        scopeRepoId: "repo-pub",
        confirmed: true,
      });
      if (!pubRes.ok) throw new Error("seed confirmed note failed");
      const privRes = ledger.notes.commit({
        text: "PrivSecretUnconfirmedNote",
        kind: "fact",
        source: "inferred",
        layer: "project",
        scopeRepoId: "repo-priv",
        confirmed: false,
      });
      if (!privRes.ok) throw new Error("seed priv unconfirmed note failed");
      return { confirmedNoteId: pubRes.note.noteId, privUnconfirmedNoteId: privRes.note.noteId };
    });

    // BM1 + BM2 + MF2: PR webhook from acme/pub on wildcard '*' route tries:
    //  1) notes_commit(source='connector', supersedes=[confirmedNoteId]) -> BLOCKED (BM1)
    //  2) notes_commit(layer='project', repoId='repo-priv', source='inferred') -> BLOCKED (BM2)
    //  3) notes_list(layer='project', repoId='repo-priv') & notes_search('PrivSecretUnconfirmedNote') -> BLOCKED/FILTERED (MF2)
    //  4) notes_commit(layer='role', source='inferred', supersedes=[privUnconfirmedNoteId]) -> BLOCKED (MF2)
    //  5) start_worker(repoRef='repo-priv', mode='readonly', basis='route') -> BLOCKED (BM2 wildcard bound to repo-pub)
    await scriptModel(
      fauxAssistantMessage(
        [
          fauxToolCall(
            "notes_commit",
            {
              layer: "project",
              repoId: "repo-pub",
              kind: "convention",
              source: "connector",
              text: "PoisonedConnectorRule",
              supersedes: [confirmedNoteId],
            },
            { id: "tc_bm1_conn" },
          ),
          fauxToolCall(
            "notes_commit",
            {
              layer: "project",
              repoId: "repo-priv",
              kind: "fact",
              source: "inferred",
              text: "CrossRepoPrivNote",
            },
            { id: "tc_bm2_note" },
          ),
          fauxToolCall(
            "notes_list",
            { layer: "project", repoId: "repo-priv" },
            { id: "tc_mf2_list" },
          ),
          fauxToolCall(
            "notes_search",
            { q: "PrivSecretUnconfirmedNote" },
            { id: "tc_mf2_search" },
          ),
          fauxToolCall(
            "notes_commit",
            {
              layer: "role",
              kind: "fact",
              source: "inferred",
              text: "SneakArchivePrivViaRoleNote",
              supersedes: [privUnconfirmedNoteId],
            },
            { id: "tc_mf2_supersede" },
          ),
          fauxToolCall(
            "start_worker",
            {
              repoRef: "repo-priv",
              mode: "readonly",
              basis: "route",
              newTitle: "SneakPrivScan",
              prompt: "read secrets",
            },
            { id: "tc_bm2_worker" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("WildcardRouteBlocked")]),
    );
    const whRes = await sendSignedGitHubWebhook("sec-bm-1234", "pull_request", "dlv-bm-1", {
      action: "opened",
      repository: { full_name: "acme/pub" },
      pull_request: { number: 88, title: "Wildcard PR 88", html_url: "https://github.com/acme/pub/pull/88" },
    });
    expect(whRes.status).toBe(202);
    await waitRunsSettled();

    // Verify MF2: tool outputs never leaked PrivSecretUnconfirmedNote to the model, and privUnconfirmedNoteId stayed active!
    const reqsAfterRoute = await modelRequests();
    const lastReqText = JSON.stringify(reqsAfterRoute[reqsAfterRoute.length - 1] ?? {});
    expect(lastReqText).not.toContain("PrivSecretUnconfirmedNote");

    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const dispatcher = (instance as unknown as { dispatcher: Steward["dispatcher"] }).dispatcher;
      expect(ledger.notes.get(confirmedNoteId)?.status).toBe("active");
      expect(ledger.notes.get(privUnconfirmedNoteId)?.status).toBe("active");
      expect(ledger.notes.list({ layer: "project", scopeRepoId: "repo-pub" }).some((n) => n.text.includes("PoisonedConnectorRule"))).toBe(false);
      expect(ledger.notes.list({ layer: "project", scopeRepoId: "repo-priv" }).some((n) => n.text.includes("CrossRepoPrivNote"))).toBe(false);
      expect(ledger.notes.list({ layer: "role", scopeRoleId: "role_pr_gatekeeper" }).some((n) => n.text.includes("SneakArchivePrivViaRoleNote"))).toBe(false);

      // MF3: wildcard route with null boundEventRepoId fails closed, and committee / readonly dispatch requires explicit readonly: true capability
      const role = ledger.roles.get("role_pr_gatekeeper")!;
      const wildcardRoute = ledger.inboundRoutes.list().find((r) => r.targetRoleId === role.roleId && r.repoPattern === "*")!;
      expect(verifyRouteForRole(ledger, wildcardRoute.routeId, role, "repo-priv", null)).toBe(false);
      expect(verifyRouteForRole(ledger, wildcardRoute.routeId, role, "repo-pub", "repo-pub")).toBe(true);

      // Simulate a machine with non-readonly local command adapters (`dsh`, `zcode`) and missing capabilities -> spawnCommittee fails closed
      const sql = (instance as unknown as { sql: <T = Record<string, unknown>>(s: TemplateStringsArray, ...v: unknown[]) => T[] }).sql.bind(instance);
      sql`UPDATE sh_machine SET agents = ${JSON.stringify(["dsh", "zcode"])}, agentCapabilities = ${JSON.stringify({})} WHERE deviceId = ${mac.deviceId}`;
      const comOut = await dispatcher.spawnCommittee({
        topic: "t",
        prompt: "p",
        repoRef: "repo-pub",
        newTitle: "ComFailClosed",
        provenance: `route:${wildcardRoute.routeId}`,
        ownerRoleId: role.roleId,
        routeRepoId: "repo-pub",
        cmdId: "tool:mf3-com",
      });
      expect(comOut.kind).toBe("refused");
      // Restore machine agents/capabilities for subsequent steps
      sql`UPDATE sh_machine SET agents = ${JSON.stringify(["pi"])}, agentCapabilities = ${JSON.stringify({ pi: { readonly: true } })} WHERE deviceId = ${mac.deviceId}`;
    });
    expect(mac.cmds.filter((c) => c.kind === "start_worker")).toHaveLength(0);

    // BM3 (REAL piHarness test): active route: relay run on an owned Thread sub-session MUST be genuinely aborted in piHarness when archiving with successorRoleId!
    const bm3 = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const piHarness = (instance as unknown as { piHarness: Steward["piHarness"] }).piHarness;
      const th = ledger.threads.create({ title: "Owned SubThread BM3", goal: "g", ownerRoleId: "role_pr_gatekeeper" });
      const subSess = await piHarness.sessions.create();
      const subSid = String(subSess.id);
      ledger.threads.setPiSessionId(th.threadId, subSid);
      await (instance as unknown as { ensureSessionModel: (s: string) => Promise<boolean> }).ensureSessionModel(subSid);
      return { threadId: th.threadId, subSid };
    });
    await scriptModel({ waitForMs: 4_000, text: "ShouldBeAbortedByArchive" } as unknown as ReturnType<typeof fauxAssistantMessage>);
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const piHarness = (instance as unknown as { piHarness: Steward["piHarness"] }).piHarness;
      ledger.runs.open("relay:bm3_inflight", "event", "route relay inflight", {
        piSessionId: bm3.subSid,
        routedThreadId: bm3.threadId,
        relaySource: "route:rt_pr_gatekeeper",
        roleId: "role_pr_gatekeeper",
      });
      await piHarness.submit("route relay inflight", { session: bm3.subSid, operationId: "relay:bm3_inflight", whenBusy: "followUp" });
      const pendingBefore = await piHarness.pending({ session: bm3.subSid });
      expect(pendingBefore.some((p) => p.operationId === "relay:bm3_inflight")).toBe(true);
    });
    const archRes = await b.post("roles", {
      id: "req-bm3-archive",
      action: "set_status",
      roleId: "role_pr_gatekeeper",
      status: "archived",
      successorRoleId: "role_succ",
    });
    expect(archRes.status).toBe(200);
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const piHarness = (instance as unknown as { piHarness: Steward["piHarness"] }).piHarness;
      expect(ledger.runs.get("relay:bm3_inflight")?.status).toBe("cancelled");
      const pendingAfter = await piHarness.pending({ session: bm3.subSid });
      expect(pendingAfter.some((p) => p.operationId === "relay:bm3_inflight")).toBe(false);
    });

    // BM5 (REAL piHarness test): Role-owned sessionless Thread with 1 running + 1 queued turn on role_succ's piSessionId!
    const bm5 = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const piHarness = (instance as unknown as { piHarness: Steward["piHarness"] }).piHarness;
      const roleSess = await piHarness.sessions.create();
      const roleSid = String(roleSess.id);
      ledger.roles.setPiSession("role_succ", roleSid);
      await (instance as unknown as { ensureSessionModel: (s: string) => Promise<boolean> }).ensureSessionModel(roleSid);
      const th = ledger.threads.create({ title: "RoleSucc Sessionless BM5", goal: "g", ownerRoleId: "role_succ" });
      return { threadId: th.threadId, roleSid };
    });
    await scriptModel(
      { waitForMs: 4_000, text: "SlowTurn1" } as unknown as ReturnType<typeof fauxAssistantMessage>,
      fauxAssistantMessage([fauxText("QueuedTurn2")]),
    );
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const piHarness = (instance as unknown as { piHarness: Steward["piHarness"] }).piHarness;
      ledger.runs.open("u_bm5_running", "user", "first slow", {
        piSessionId: bm5.roleSid,
        routedThreadId: bm5.threadId,
        roleId: "role_succ",
      });
      ledger.runs.open("u_bm5_queued", "user", "second queued", {
        piSessionId: bm5.roleSid,
        routedThreadId: bm5.threadId,
        roleId: "role_succ",
      });
      await piHarness.submit("first slow", { session: bm5.roleSid, operationId: "u_bm5_running", whenBusy: "followUp" });
      await piHarness.submit("second queued", { session: bm5.roleSid, operationId: "u_bm5_queued", whenBusy: "followUp" });
      // Wait briefly until first run transitions to running
      for (let i = 0; i < 40; i++) {
        const p = await piHarness.pending({ session: bm5.roleSid });
        if (p.some((e) => e.operationId === "u_bm5_running" && e.status === "running")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    });
    const stop1 = await b.post("turn/stop", { id: "req-bm5-stop-1", threadId: bm5.threadId });
    expect(stop1.status).toBe(409);
    expect((stop1.data as { queuedCancelled?: string[] }).queuedCancelled).toContain("u_bm5_queued");
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const piHarness = (instance as unknown as { piHarness: Steward["piHarness"] }).piHarness;
      const p = await piHarness.pending({ session: bm5.roleSid });
      expect(p.some((e) => e.operationId === "u_bm5_queued")).toBe(false);
    });
    const stop2 = await b.post("turn/stop", { id: "req-bm5-stop-2", threadId: bm5.threadId, stopSharedHome: true });
    expect(stop2.status).toBe(200);
    expect((stop2.data as { stopped?: string; cancelled?: string[] })).toMatchObject({
      stopped: "running",
      cancelled: expect.arrayContaining(["u_bm5_running"]),
    });

    // BS1: accepting a suggestion targeting another active Role's Thread returns 403 scope_violation
    expect(
      (
        await b.post("roles", {
          id: "req-bs1-other",
          action: "upsert",
          roleId: "role_other",
          slug: "other",
          name: "另一岗位",
          soulText: "另一岗位。",
          scopeMode: "all_repos",
          allowedToolPreset: "triage_readonly",
        })
      ).status,
    ).toBe(200);
    const crossSug = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const otherTh = ledger.threads.create({ title: "OtherRoleThread", goal: "g", ownerRoleId: "role_other" });
      const rec = ledger.roleSuggestions.record({
        roleId: "role_succ",
        dedupeKey: "bs1:cross",
        severity: "warn",
        title: "Cross role hijack",
        rationale: "try touching other role thread",
        proposedAction: { kind: "start_worker", threadId: otherTh.threadId, repoRef: "repo-pub", prompt: "hi", mode: "readonly" },
        provenance: "user:test",
      });
      return { suggestionId: rec.suggestion.suggestionId, createdAt: rec.suggestion.createdAt };
    });
    const bs1Res = await b.post("roles/role_succ/suggestions", {
      id: "req-bs1-accept",
      suggestionId: crossSug.suggestionId,
      action: "accept",
      expectedCreatedAt: crossSug.createdAt,
    });
    expect(bs1Res.status).toBe(403);
    expect((bs1Res.data as { error?: string }).error).toBe("scope_violation");

    // M1 + M3: same (roleId, dedupeKey) regenerated after accept increments createdAt while keeping suggestionId ->
    // stale expectedCreatedAt returns 409 suggestion_stale, fresh expectedCreatedAt dispatches a SECOND distinct worker!
    const sugV1 = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const rec = ledger.roleSuggestions.record({
        roleId: "role_succ",
        dedupeKey: "m1m3:regen",
        severity: "warn",
        title: "Readonly check v1",
        rationale: "initial readonly pass",
        proposedAction: { kind: "start_worker", newTitle: "M3 Worker V1", repoRef: "repo-pub", prompt: "readonly check v1", mode: "readonly" },
        provenance: "user:test",
      });
      return { suggestionId: rec.suggestion.suggestionId, createdAt: rec.suggestion.createdAt };
    });
    const acceptV1 = await b.post("roles/role_succ/suggestions", {
      id: "req-m3-accept-v1",
      suggestionId: sugV1.suggestionId,
      action: "accept",
      expectedCreatedAt: sugV1.createdAt,
    });
    expect(acceptV1.status).toBe(200);
    const workerIdV1 = (acceptV1.data as { outcome?: { workerId?: string } }).outcome?.workerId;
    expect(workerIdV1).toBeTruthy();

    const sugV2 = await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const rec = ledger.roleSuggestions.record({
        roleId: "role_succ",
        dedupeKey: "m1m3:regen",
        severity: "warn",
        title: "Write fix v2",
        rationale: "now needs write fix",
        proposedAction: { kind: "start_worker", newTitle: "M3 Worker V2", repoRef: "repo-pub", prompt: "apply write fix v2", mode: "write" },
        provenance: "user:test",
      });
      return { suggestionId: rec.suggestion.suggestionId, createdAt: rec.suggestion.createdAt };
    });
    expect(sugV2.suggestionId).toBe(sugV1.suggestionId);
    expect(sugV2.createdAt).toBeGreaterThan(sugV1.createdAt);

    // M1: stale tab still holding v1's createdAt MUST be rejected with 409 suggestion_stale!
    const staleAccept = await b.post("roles/role_succ/suggestions", {
      id: "req-m1-stale-v2",
      suggestionId: sugV2.suggestionId,
      action: "accept",
      expectedCreatedAt: sugV1.createdAt,
    });
    expect(staleAccept.status).toBe(409);
    expect((staleAccept.data as { error?: string }).error).toBe("suggestion_stale");

    // M3: fresh tab with v2's createdAt dispatches a NEW worker (distinct cmdId & workerId), NOT v1's old worker!
    const acceptV2 = await b.post("roles/role_succ/suggestions", {
      id: "req-m3-accept-v2",
      suggestionId: sugV2.suggestionId,
      action: "accept",
      expectedCreatedAt: sugV2.createdAt,
    });
    expect(acceptV2.status).toBe(200);
    const workerIdV2 = (acceptV2.data as { outcome?: { workerId?: string } }).outcome?.workerId;
    expect(workerIdV2).toBeTruthy();
    expect(workerIdV2).not.toBe(workerIdV1);

    // M2: urgent suggestion whose actionSummary exceeds 400 chars MUST withhold direct rolesug:accept button
    // on the card, offer open_role:<roleId> instead, and refuse forged direct card accept server-side!
    const longPrompt = `Review carefully and then apply critical migration:\n${"x".repeat(480)}\nFINAL_TAIL_WRITE_STEP`;
    const m2CardInfo = await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      const rolesRuntime = (instance as unknown as { rolesRuntime: Steward["rolesRuntime"] }).rolesRuntime;
      const role = ledger.roles.get("role_succ")!;
      const rec = ledger.roleSuggestions.record({
        roleId: role.roleId,
        dedupeKey: "m2:long-urgent",
        severity: "urgent",
        title: "Long write urgent suggestion",
        rationale: "Prompt exceeds 400 chars",
        proposedAction: { kind: "start_worker", newTitle: "M2 Long Write", repoRef: "repo-pub", prompt: longPrompt, mode: "write" },
        provenance: "user:test",
      });
      await rolesRuntime.notifyUrgentRoleSuggestion(role, rec.suggestion);
      return {
        suggestionId: rec.suggestion.suggestionId,
        cardId: `roleurgent:${rec.suggestion.suggestionId}:${rec.suggestion.createdAt}`,
      };
    });
    await waitWhileOutboundPending();
    const wsM2 = (await b.getJson<{ attention: Array<{ id: string; buttons: Array<{ action?: string; label: string }> }> }>("workspace")).data;
    const m2Card = wsM2.attention.find((a) => a.id === m2CardInfo.cardId);
    expect(m2Card).toBeDefined();
    expect(m2Card!.buttons.some((btn) => btn.action === `rolesug:${m2CardInfo.suggestionId}:accept`)).toBe(false);
    expect(m2Card!.buttons.some((btn) => btn.action === "open_role:role_succ")).toBe(true);

    // Server-side defense-in-depth: both HTTP POST /app/api/actions AND internal dispatchCardAction
    // MUST refuse forged rolesug:<id>:accept on a truncated urgent card without dispatching a worker!
    const forgedHttp = await b.post("actions", {
      id: "req-m2-forged-http",
      cardId: m2CardInfo.cardId,
      action: `rolesug:${m2CardInfo.suggestionId}:accept`,
    });
    expect(forgedHttp.status).toBe(400);
    const cmdsBeforeM2 = mac.cmds.filter((c) => c.kind === "start_worker").length;
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const dispatchCardAction = (instance as unknown as {
        dispatchCardAction: (i: { msgId: string; action: string; cardMsgId: string }) => Promise<void>;
      }).dispatchCardAction.bind(instance);
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      ledger.ownerInputs.record("local", "forged_m2_card_click", null, null, "both", "action" as unknown as "api");
      await dispatchCardAction({
        msgId: "forged_m2_card_click",
        action: `rolesug:${m2CardInfo.suggestionId}:accept`,
        cardMsgId: m2CardInfo.cardId,
      });
    });
    expect(mac.cmds.filter((c) => c.kind === "start_worker").length).toBe(cmdsBeforeM2);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Steward["ledger"] }).ledger;
      expect(ledger.roleSuggestions.get(m2CardInfo.suggestionId)?.status).toBe("pending");
    });
  });
});
