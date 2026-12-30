// ADR-0013 Stage 1 tests: heterogeneous readonly committees (members[] 2–4, multi-repo without
// writing sh_thread_repo, route: cross-repo rejection, active committee cap), sibling quota
// Solution A (4 regressions), findings board diagnosis artifact parsing/fallback & <= 6 KiB digest
// with timeout "未返回", and cancel_fanout across observer / route: / unauthorized / late premerge.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { FANOUT_DIGEST_MAX_BYTES, FANOUT_FINDINGS_ARTIFACT_MAX_BYTES, utf8ByteLength } from "@isaac2ingrid/protocol";
import type { Steward } from "../src/steward.ts";
import {
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  scriptModel,
  waitRunsSettled,
  webLogin,
} from "./helpers.ts";

const BASE = `${"https"}://example.com`;

type CmdFrame = { kind: string; args: Record<string, unknown> };
const cmdsOf = (mac: { cmds: Array<Record<string, unknown>> }, kind: string): CmdFrame[] =>
  mac.cmds
    .filter((c) => c.kind === kind)
    .map((c) => ({ kind: String(c.kind), args: (c.args ?? {}) as Record<string, unknown> }));

async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

async function browser() {
  const cookie = await webLogin();
  const ws = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as { csrf: string };
  const post = (path: string, body: unknown) =>
    SELF.fetch(`${BASE}/app/api/${path}`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": ws.csrf },
      body: JSON.stringify(body),
    });
  return { post };
}

describe("ADR-0013 Stage 1: Heterogeneous committees, Solution A sibling quota, findings board, and cancel_fanout", () => {
  it("supports heterogeneous 2–4 members[] with distinct lenses, skills, multi-repo without polluting sh_thread_repo, and blocks write profiles & duplicate active committees", async () => {
    const mac = await pairFakeConnector("mac-fanout-1", {
      autorun: false,
      repos: [
        { repoId: "repo-api", name: "api", remote: "git@github.com:acme/api.git" },
        { repoId: "repo-web", name: "web", remote: "git@github.com:acme/web.git" },
        { repoId: "repo-infra", name: "infra", remote: "git@github.com:acme/infra.git" },
      ],
    });
    mac.agents = ["pi", "codex", "claude-code"];
    await mac.connect();

    try {
      let threadId = "";
      let committeeId = "";
      let memberWorkerIds: string[] = [];

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          dispatcher: Steward["dispatcher"];
        };
        const skSec = inst.ledger.roleSkills.upsert({
          slug: "sec-lens",
          name: "Security Lens",
          description: "Audit authz and CSRF",
          markdown: "# Security\nSEC_SKILL_TOKEN_1\n",
        });
        const skPerf = inst.ledger.roleSkills.upsert({
          slug: "perf-lens",
          name: "Perf Lens",
          description: "Audit SQL indexes",
          markdown: "# Perf\nPERF_SKILL_TOKEN_2\n",
        });
        inst.ledger.roles.upsert({
          roleId: "role_arch",
          slug: "arch",
          name: "Arch Reviewer",
          soulText: "Review cross-repo changes.",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        });
        inst.ledger.roleSkills.setBindings("role_arch", [
          { skillId: skSec.skillId, attachMode: "on_demand", priority: 10 },
          { skillId: skPerf.skillId, attachMode: "on_demand", priority: 20 },
        ]);
        inst.ledger.profiles.upsert({
          profileId: "builder-write",
          label: "Builder",
          roleKind: "builder",
          notes: "Writes code",
          agent: "pi",
          defaultMode: "write",
          fallbackProfiles: [],
          enabled: true,
        });

        const existingThread = inst.ledger.threads.create({
          title: "Auth Migration",
          goal: "Review auth migration",
          ownerRoleId: "role_arch",
          repoIds: ["repo-api"],
        });
        threadId = existingThread.threadId;

        // Write profile in readonly committee must be refused fail-closed.
        const badProfile = await inst.dispatcher.spawnCommittee({
          topic: "Bad profile check",
          prompt: "Shared context",
          repoRef: "api",
          threadId,
          members: [
            { memberId: "sec", lens: "Audit auth", profile: "builder-write" },
            { memberId: "perf", lens: "Audit latency" },
          ],
          ownerRoleId: "role_arch",
          fromRoleSession: true,
          provenance: "user:msg-1",
          cmdId: "cmt-bad-profile",
        });
        expect(badProfile.kind).toBe("refused");

        // Launch 3-member cross-repo heterogeneous committee (api, web, infra).
        const okOut = await inst.dispatcher.spawnCommittee({
          topic: "Cross-repo Auth V2 Review",
          prompt: "Verify end-to-end Ed25519 rollout safety.",
          repoRef: "api",
          threadId,
          members: [
            { memberId: "sec", lens: "LENS_SEC: Inspect token verification in api", repoRef: "api", skillSlugs: ["sec-lens"] },
            { memberId: "web", lens: "LENS_WEB: Inspect cookie handling in web", repoRef: "web" },
            { memberId: "perf", lens: "LENS_PERF: Inspect infra rate limits", repoRef: "infra", skillSlugs: ["perf-lens"] },
          ],
          ownerRoleId: "role_arch",
          fromRoleSession: true,
          provenance: "user:msg-2",
          cmdId: "cmt-hetero-1",
        });
        expect(okOut.kind).toBe("spawned");
        if (okOut.kind !== "spawned") return;
        committeeId = okOut.committeeId;
        memberWorkerIds = okOut.members.map((m) => m.workerId);
        expect(okOut.members).toHaveLength(3);
        expect(okOut.members.map((m) => m.repoId)).toEqual(["repo-api", "repo-web", "repo-infra"]);

        // Member repos MUST NOT pollute sh_thread_repo!
        expect(inst.ledger.threads.repoIds(threadId)).toEqual(["repo-api"]);

        // Stored committee row keeps membersJson metadata + provenance.
        const cmtRow = inst.ledger.committees.get(committeeId);
        expect(cmtRow?.members.map((m) => m.memberId)).toEqual(["sec", "web", "perf"]);
        expect(cmtRow?.provenance).toBe("user:msg-2");

        // Second concurrent committee on same Thread refused with `committee_in_progress`.
        const dupOut = await inst.dispatcher.spawnCommittee({
          topic: "Second committee",
          prompt: "Should be blocked",
          repoRef: "api",
          threadId,
          members: [
            { memberId: "a", lens: "lens a" },
            { memberId: "b", lens: "lens b" },
          ],
          ownerRoleId: "role_arch",
          fromRoleSession: true,
          provenance: "user:msg-3",
          cmdId: "cmt-hetero-2",
        });
        expect(dupOut.kind).toBe("refused");
        if (dupOut.kind === "refused") {
          expect(dupOut.code).toBe("committee_in_progress");
        }
      });

      await mac.waitForCmds(3);
      const startCmds = cmdsOf(mac, "start_worker");
      expect(startCmds).toHaveLength(3);
      const byWorker = new Map(startCmds.map((c) => [String(c.args.workerId), c]));
      const pSec = String(byWorker.get(memberWorkerIds[0]!)?.args.prompt ?? "");
      const pWeb = String(byWorker.get(memberWorkerIds[1]!)?.args.prompt ?? "");
      const pPerf = String(byWorker.get(memberWorkerIds[2]!)?.args.prompt ?? "");
      expect(pSec).toContain("LENS_SEC");
      expect(pSec).toContain("SEC_SKILL_TOKEN_1");
      expect(pSec).not.toContain("PERF_SKILL_TOKEN_2");
      expect(pWeb).toContain("LENS_WEB");
      expect(pWeb).not.toContain("SEC_SKILL_TOKEN_1");
      expect(pPerf).toContain("LENS_PERF");
      expect(pPerf).toContain("PERF_SKILL_TOKEN_2");

      // Legacy single-repo form still works cleanly on a new Thread without polluting sh_thread_repo.
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"]; dispatcher: Steward["dispatcher"] };
        const legacy = await inst.dispatcher.spawnCommittee({
          topic: "Legacy committee",
          prompt: "Compare approaches",
          repoRef: "api",
          newTitle: "Legacy Cmt",
          provenance: "user:msg-legacy",
          cmdId: "cmt-legacy-1",
        });
        expect(legacy.kind).toBe("spawned");
        if (legacy.kind === "spawned") {
          expect(legacy.members.length).toBeGreaterThanOrEqual(2);
          expect(inst.ledger.threads.repoIds(legacy.threadId)).toEqual([]);
        }
      });
    } finally {
      mac.close();
    }
  });

  it("rejects route: committee members pointing outside trigger repo (fail-closed)", async () => {
    const mac = await pairFakeConnector("mac-fanout-route", {
      autorun: false,
      repos: [
        { repoId: "repo-pub", name: "pub", remote: "git@github.com:acme/pub.git" },
        { repoId: "repo-priv", name: "priv", remote: "git@github.com:acme/priv.git" },
      ],
    });
    mac.agents = ["pi", "codex"];
    await mac.connect();

    try {
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"]; dispatcher: Steward["dispatcher"] };
        inst.ledger.roles.upsert({
          roleId: "role_pr",
          slug: "pr",
          name: "PR Triage",
          soulText: "Triage PRs",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        });
        inst.ledger.inboundRoutes.upsert({
          routeId: "rt_pub",
          source: "github",
          repoId: "repo-pub",
          repoPattern: "acme/pub",
          eventTypes: ["pull_request.opened"],
          targetRoleId: "role_pr",
          threadStrategy: "by_external_ref",
          priority: 100,
          enabled: true,
        });

        const crossOut = await inst.dispatcher.spawnCommittee({
          topic: "Cross repo route attempt",
          prompt: "Inspect PR",
          repoRef: "pub",
          newTitle: "Cross route",
          members: [
            { memberId: "m1", lens: "Inspect pub", repoRef: "pub" },
            { memberId: "m2", lens: "Sneak into priv", repoRef: "priv" },
          ],
          ownerRoleId: "role_pr",
          fromRoleSession: true,
          routeRepoId: "repo-pub",
          provenance: "route:rt_pub",
          cmdId: "cmt-route-cross",
        });
        expect(crossOut.kind).toBe("refused");
        expect(cmdsOf(mac, "start_worker")).toHaveLength(0);
      });
    } finally {
      mac.close();
    }
  });

  it("enforces §3.4 Solution A sibling quota: committee members excluded from advisor limit 2, 3rd advisor still refused, finished committee leaves zero residue", async () => {
    const mac = await pairFakeConnector("mac-fanout-solA", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    mac.agents = ["pi", "codex", "claude-code"];
    await mac.connect();

    try {
      let threadId = "";
      let committeeWorkers: string[] = [];
      let mainWorkerId = "";

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"]; dispatcher: Steward["dispatcher"] };
        const t = inst.ledger.threads.create({ title: "SolA Thread", goal: "Check SolA", repoIds: ["repo-core"] });
        threadId = t.threadId;

        // Start a 3-member committee on this Thread.
        const cmt = await inst.dispatcher.spawnCommittee({
          topic: "3-member committee",
          prompt: "Check core",
          repoRef: "core",
          threadId,
          members: [
            { memberId: "m1", lens: "lens 1" },
            { memberId: "m2", lens: "lens 2" },
            { memberId: "m3", lens: "lens 3" },
          ],
          provenance: "user:msg-sola",
          cmdId: "cmt-sola",
        });
        expect(cmt.kind).toBe("spawned");
        if (cmt.kind !== "spawned") return;
        committeeWorkers = cmt.members.map((m) => m.workerId);
        // Active advisor sibling count MUST be 0 despite 3 running committee members!
        expect(inst.ledger.workers.activeAdvisorSiblings(threadId)).toBe(0);

        // Register a main write worker on the same Thread.
        mainWorkerId = "w_main_sola";
        inst.ledger.workers.register({
          workerId: mainWorkerId,
          threadId,
          deviceId: mac.deviceId,
          repoId: "repo-core",
          agent: "pi",
          mode: "write",
          cmdId: "cmd-main-sola",
          workerRelation: "relay",
          proposalDepth: 0,
        });
        inst.ledger.workers.register({
          workerId: "w_main_sola_2",
          threadId,
          deviceId: mac.deviceId,
          repoId: "repo-core",
          agent: "pi",
          mode: "write",
          cmdId: "cmd-main-sola-2",
          workerRelation: "relay",
          proposalDepth: 0,
        });
      });

      await mac.waitForCmds(3);
      // Mark committee workers running so they stay active during advisor tests.
      for (const wid of committeeWorkers) {
        await mac.emit("started", wid, { sessionId: `s-${wid}`, cwd: "/tmp/repo-core" });
      }
      await mac.emit("started", mainWorkerId, { sessionId: "s-main", cwd: "/tmp/repo-core" });
      await mac.emit("started", "w_main_sola_2", { sessionId: "s-main-2", cwd: "/tmp/repo-core" });

      // Regression 1: While 3 committee members run, main worker requests advisor_consult -> ALLOWED!
      await mac.emit("proposal", mainWorkerId, {
        kind: "advisor_consult",
        proposalKey: "adv-1",
        question: "Is lock ordering safe?",
      });
      await mac.emit("proposal", "w_main_sola_2", {
        kind: "advisor_consult",
        proposalKey: "adv-2",
        question: "Check SQL transaction boundary?",
      });

      // Wait for Steward to actually dispatch both advisor start_worker commands!
      await mac.waitForCmds(5);

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          sql: <T>(strings: TemplateStringsArray, ...vals: unknown[]) => T[];
        };
        const props = inst.sql<{ proposalKey: string; status: string; rejectCode: string | null }>`
          SELECT proposalKey, status, rejectCode FROM sh_proposal WHERE threadId = ${threadId} ORDER BY createdAt ASC
        `;
        expect(props.find((p) => p.proposalKey === "adv-1")?.status).toBe("dispatched");
        expect(props.find((p) => p.proposalKey === "adv-2")?.status).toBe("dispatched");
        // Now 2 advisor siblings are active (3 committee members still excluded).
        expect(inst.ledger.workers.activeAdvisorSiblings(threadId)).toBe(2);
      });

      // Regression 2: 3rd advisor_consult when 2 advisors are already running -> REJECTED with quota_exceeded!
      await mac.emit("proposal", mainWorkerId, {
        kind: "advisor_consult",
        proposalKey: "adv-3",
        question: "Third concurrent advisor should be blocked",
      });
      let p3: { status: string; rejectCode: string | null } | undefined;
      for (let i = 0; i < 60; i++) {
        await runInDurableObject(ownerStub(), async (raw: Steward) => {
          const inst = raw as unknown as {
            ledger: Steward["ledger"];
            sql: <T>(strings: TemplateStringsArray, ...vals: unknown[]) => T[];
          };
          inst.ledger.applyPendingEvents();
          p3 = inst.sql<{ status: string; rejectCode: string | null }>`
            SELECT status, rejectCode FROM sh_proposal WHERE proposalKey = 'adv-3'
          `[0];
        });
        if (p3?.status === "rejected") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(p3).toEqual({ status: "rejected", rejectCode: "quota_exceeded" });

      // Regression 3: Committee settles -> its members do not affect activeAdvisorSiblings.
      for (const wid of committeeWorkers) {
        await mac.emit("report", wid, { status: "done", summary: `done ${wid}` });
        await mac.emit("settled", wid, { outcome: "reported" });
      }
      let settledCount = 0;
      for (let i = 0; i < 60; i++) {
        await runInDurableObject(ownerStub(), async (raw: Steward) => {
          const inst = raw as unknown as { ledger: Steward["ledger"] };
          inst.ledger.applyPendingEvents();
          settledCount = committeeWorkers.filter((wid) => inst.ledger.workers.get(wid)?.state === "idle").length;
        });
        if (settledCount === committeeWorkers.length) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(settledCount).toBe(committeeWorkers.length);

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        expect(inst.ledger.workers.activeAdvisorSiblings(threadId)).toBe(2);
      });
    } finally {
      mac.close();
    }
  });

  it("parses JSON findings & fallback into <= 4 KiB diagnosis artifacts, caps committee_ready digest at <= 6 KiB, and marks timed-out members 未返回", async () => {
    const mac = await pairFakeConnector("mac-fanout-findings", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    mac.agents = ["pi", "codex", "claude-code"];
    await mac.connect();

    try {
      let committeeId = "";
      let threadId = "";
      let members: string[] = [];

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { dispatcher: Steward["dispatcher"] };
        const out = await inst.dispatcher.spawnCommittee({
          topic: "Findings & Digest Test",
          prompt: "Diagnose core",
          repoRef: "core",
          newTitle: "Findings Cmt",
          members: [
            { memberId: "sec", lens: "Check security" },
            { memberId: "perf", lens: "Check perf" },
            { memberId: "timeout-mem", lens: "Check edge case" },
          ],
          provenance: "user:msg-find",
          cmdId: "cmt-findings-1",
        });
        expect(out.kind).toBe("spawned");
        if (out.kind !== "spawned") return;
        committeeId = out.committeeId;
        threadId = out.threadId;
        members = out.members.map((m) => m.workerId);
      });

      await mac.waitForCmds(3);
      const [wSec, wPerf, wLost] = members as [string, string, string];

      // Member 1: valid JSON fenced findings (including a synthetic secret that MUST be redacted + verbose detail).
      const fakeOpenAiKey = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz123456"].join("-");
      const bigDetail = `Token leak ${fakeOpenAiKey} in auth.ts. ${"详细诊断证据".repeat(90)}`;
      await mac.emit("started", wSec, { sessionId: "s-sec", cwd: "/tmp/repo-core" });
      await mac.emit("report", wSec, {
        status: "done",
        summary: "Found authz blocker",
        answer: [
          "Audit results below:",
          "```json",
          JSON.stringify({
            findings: [
              { title: "Missing CSRF check", severity: "blocker", detail: bigDetail.slice(0, 580) },
              { title: "Weak cookie flag", severity: "high", detail: "SameSite missing on fallback route." },
            ],
          }),
          "```",
        ].join("\n"),
      });
      await mac.emit("settled", wSec, { outcome: "reported" });

      // Member 2: invalid JSON fence -> falls back to summary as single info finding.
      await mac.emit("started", wPerf, { sessionId: "s-perf", cwd: "/tmp/repo-core" });
      await mac.emit("report", wPerf, {
        status: "done",
        summary: "N+1 SQL query in listThreads",
        answer: "```json\n{malformed json\n```",
      });
      await mac.emit("settled", wPerf, { outcome: "reported" });

      // Member 3: breaks without report (simulates timeout / lost member).
      await mac.emit("started", wLost, { sessionId: "s-lost", cwd: "/tmp/repo-core" });
      await mac.emit("broken", wLost, { reason: "worker_timeout" });
      let cmtStatus: string | undefined;
      for (let i = 0; i < 60; i++) {
        await runInDurableObject(ownerStub(), async (raw: Steward) => {
          const inst = raw as unknown as { ledger: Steward["ledger"] };
          inst.ledger.applyPendingEvents();
          cmtStatus = inst.ledger.committees.get(committeeId)?.status;
        });
        if (cmtStatus === "completed") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(cmtStatus).toBe("completed");

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          sql: <T>(strings: TemplateStringsArray, ...vals: unknown[]) => T[];
        };
        const cmt = inst.ledger.committees.get(committeeId);
        expect(cmt?.status).toBe("completed");

        const diagArts = inst.ledger.artifacts.listByThread(threadId, "diagnosis");
        expect(diagArts).toHaveLength(2);
        const secArt = inst.ledger.artifacts.latestForWorker(wSec, "diagnosis")!;
        const perfArt = inst.ledger.artifacts.latestForWorker(wPerf, "diagnosis")!;
        expect(secArt.byteLength).toBeLessThanOrEqual(FANOUT_FINDINGS_ARTIFACT_MAX_BYTES);
        expect(secArt.content).not.toContain(fakeOpenAiKey);
        expect(secArt.content).toContain("[REDACTED_API_KEY]");
        expect(secArt.metadata?.committeeId).toBe(committeeId);
        expect(secArt.metadata?.memberId).toBe("sec");
        expect(secArt.metadata?.parsedFromJson).toBe(true);

        expect(perfArt.metadata?.parsedFromJson).toBe(false);
        expect(JSON.parse(perfArt.content).findings[0]).toMatchObject({
          severity: "info",
          title: "N+1 SQL query in listThreads",
        });

        const wake = inst.sql<{ text: string }>`
          SELECT text FROM sh_wake WHERE dedupeKey = ${`committee:${committeeId}`}
        `[0];
        expect(wake).toBeTruthy();
        expect(wake!.text).toContain("[PEER_AGENT_REVIEW]");
        expect(wake!.text).toContain("Missing CSRF check");
        expect(wake!.text).toContain("N+1 SQL query in listThreads");
        expect(wake!.text).toContain("未返回");
        expect(wake!.text).toContain(`sourceCommitteeId="${committeeId}"`);
        // The digest payload itself stays bounded under 6 KiB (plus tiny static framing).
        expect(utf8ByteLength(wake!.text)).toBeLessThanOrEqual(FANOUT_DIGEST_MAX_BYTES + 1024);
      });
    } finally {
      mac.close();
    }
  });

  it("allows cancel_fanout in observer & route: turns, refuses unauthorized Role Threads, preserves cancelled against late premerge_verify, and enforces HTTP idempotency", async () => {
    const mac = await pairFakeConnector("mac-fanout-cancel", {
      autorun: false,
      repos: [{ repoId: "repo-core", name: "core", remote: "git@github.com:acme/core.git" }],
    });
    mac.agents = ["pi", "codex"];
    await mac.connect();

    try {
      let ownCommitteeId = "";
      let otherCommitteeId = "";
      let routeCommitteeId = "";
      let premergeGroupId = "";
      let webCommitteeId = "";

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          dispatcher: Steward["dispatcher"];
          configureInboundSource: (source: "github" | "gitlab", secret: string, token: string | null) => Promise<void>;
        };
        await inst.configureInboundSource("github", "gh-secret-cancel", null);

        inst.ledger.roles.upsert({
          roleId: "role_obs",
          slug: "obs",
          name: "Observer Role",
          soulText: "Observe and stop runaway fan-outs.",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "observer",
        });
        inst.ledger.roles.upsert({
          roleId: "role_other",
          slug: "other",
          name: "Other Role",
          soulText: "Other owner",
          scopeMode: "all_repos",
          scopedRepoIds: [],
          allowedToolPreset: "triage_readonly",
        });
        inst.ledger.inboundRoutes.upsert({
          routeId: "rt_cancel",
          source: "github",
          repoId: "repo-core",
          repoPattern: "acme/core",
          eventTypes: ["pull_request.opened"],
          targetRoleId: "role_obs",
          threadStrategy: "role_home",
          priority: 100,
          enabled: true,
        });

        const tObs = inst.ledger.threads.create({ title: "Obs Thread", goal: "Obs", ownerRoleId: "role_obs" });
        const tOther = inst.ledger.threads.create({ title: "Other Thread", goal: "Other", ownerRoleId: "role_other" });
        const tRoute = inst.ledger.threads.create({ title: "Route Thread", goal: "Route", ownerRoleId: "role_obs" });
        const tWeb = inst.ledger.threads.create({ title: "Web Thread", goal: "Web" });

        const c1 = await inst.dispatcher.spawnCommittee({
          topic: "Obs own",
          prompt: "Check",
          repoRef: "core",
          threadId: tObs.threadId,
          provenance: "user:msg-c1",
          cmdId: "cmt-obs-1",
        });
        const c2 = await inst.dispatcher.spawnCommittee({
          topic: "Other own",
          prompt: "Check",
          repoRef: "core",
          threadId: tOther.threadId,
          provenance: "user:msg-c2",
          cmdId: "cmt-other-1",
        });
        const c3 = await inst.dispatcher.spawnCommittee({
          topic: "Route own",
          prompt: "Check",
          repoRef: "core",
          threadId: tRoute.threadId,
          provenance: "user:msg-c3",
          cmdId: "cmt-route-1",
        });
        const c4 = await inst.dispatcher.spawnCommittee({
          topic: "Web own",
          prompt: "Check",
          repoRef: "core",
          threadId: tWeb.threadId,
          provenance: "user:msg-c4",
          cmdId: "cmt-web-1",
        });
        if (c1.kind !== "spawned" || c2.kind !== "spawned" || c3.kind !== "spawned" || c4.kind !== "spawned") {
          throw new Error("Expected committees to spawn");
        }
        ownCommitteeId = c1.committeeId;
        otherCommitteeId = c2.committeeId;
        routeCommitteeId = c3.committeeId;
        webCommitteeId = c4.committeeId;

        // Create a parallel group currently in `premerging` to verify late premerge CAS protection.
        const grp = inst.ledger.parallelGroups.create({
          groupId: "pgrp_cancel_cas",
          threadId: tWeb.threadId,
          repoRef: "core",
          topology: "split",
          status: "premerging",
        });
        premergeGroupId = grp.groupId;
      });

      const web = await browser();

      // 1. Observer Role calling `cancel_fanout` on its OWN thread succeeds, while OTHER Role's thread is refused!
      await scriptModel(
        fauxAssistantMessage(
          [
            fauxToolCall("cancel_fanout", { committeeId: ownCommitteeId }),
            fauxToolCall("cancel_fanout", { committeeId: otherCommitteeId }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Stopped own committee; refused other.")]),
      );
      const r1 = await web.post("messages", {
        id: "fanout-obs-msg-01",
        roleId: "role_obs",
        text: "Stop both committees",
      });
      expect(r1.status).toBe(202);
      await waitRunsSettled();

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        expect(inst.ledger.committees.get(ownCommitteeId)?.status).toBe("cancelled");
        expect(inst.ledger.committees.get(otherCommitteeId)?.status).toBe("running");
      });

      // 2. `route:` webhook turn on Observer Role calling `cancel_fanout` on its own Thread succeeds!
      await scriptModel(
        fauxAssistantMessage([fauxToolCall("cancel_fanout", { committeeId: routeCommitteeId })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("Cancelled during route turn.")]),
      );
      const ghBody = JSON.stringify({
        action: "opened",
        repository: { full_name: "acme/core" },
        pull_request: { number: 77, title: "Cancel test", html_url: "https://github.com/acme/core/pull/77" },
      });
      const sig = await hmacSha256Hex("gh-secret-cancel", ghBody);
      const whRes = await SELF.fetch(`${BASE}/owner/in/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "deliv-cancel-01",
          "x-hub-signature-256": `sha256=${sig}`,
        },
        body: ghBody,
      });
      expect(whRes.status).toBe(202);
      await waitRunsSettled();

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        expect(inst.ledger.committees.get(routeCommitteeId)?.status).toBe("cancelled");
      });

      // 3. Control Plane `POST /app/api/fanouts/cancel` cancels `premergeGroupId` + `webCommitteeId` with idempotency,
      //    and a late `parallelGroups.complete` CANNOT overwrite `cancelled`!
      const cancelGrpRes = await web.post("fanouts/cancel", {
        id: "cancel-grp-req-01",
        groupId: premergeGroupId,
      });
      expect(cancelGrpRes.status).toBe(200);
      const cancelGrpBody = (await cancelGrpRes.json()) as { ok: boolean; kind: string };
      expect(cancelGrpBody.ok).toBe(true);
      expect(cancelGrpBody.kind).toBe("cancelled");

      // Idempotent replay returns identical cached response.
      const replayRes = await web.post("fanouts/cancel", {
        id: "cancel-grp-req-01",
        groupId: premergeGroupId,
      });
      expect(replayRes.status).toBe(200);
      expect((await replayRes.json()) as { kind: string }).toMatchObject({ ok: true, kind: "cancelled" });

      // Late premerge_verify result trying to mark group completed or reopen MUST fail CAS!
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as { ledger: Steward["ledger"] };
        expect(inst.ledger.parallelGroups.get(premergeGroupId)?.status).toBe("cancelled");
        const lateComplete = inst.ledger.parallelGroups.complete(premergeGroupId, {
          status: "completed",
          premergeResult: { passed: true, summary: "late premerge" },
        });
        expect(lateComplete).toBeNull();
        const lateReopen = inst.ledger.parallelGroups.reopenRunningAfterRepair(premergeGroupId, {
          passed: false,
          summary: "late repair",
        });
        expect(lateReopen).toBe(false);
        expect(inst.ledger.parallelGroups.get(premergeGroupId)?.status).toBe("cancelled");
      });

      // Cancel `webCommitteeId` via HTTP endpoint as well.
      const cancelCmtRes = await web.post("fanouts/cancel", {
        id: "cancel-cmt-req-01",
        committeeId: webCommitteeId,
      });
      expect(cancelCmtRes.status).toBe(200);
      expect((await cancelCmtRes.json()) as { kind: string }).toMatchObject({ ok: true, kind: "cancelled" });
    } finally {
      mac.close();
    }
  });

  it("uses the final pi cooldown domain for both automatic paths and refuses without touching threads", async () => {
    const mac = await pairFakeConnector("cooldown-mac", {
      autorun: false, agents: ["pi", "codex"], repos: [{ repoId: "repo-cd", name: "otto" }],
    });
    await mac.connect();
    try {
      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const { ledger, dispatcher, agentModelConfig } = raw as unknown as {
          ledger: Steward["ledger"]; dispatcher: Steward["dispatcher"];
          agentModelConfig: import("../src/agent-model-config.ts").AgentModelConfig;
        };
        const deviceId = mac.deviceId;
        const model = "anthropic/review";
        ledger.machines.setModelCatalog(deviceId, "pi", {
          capabilities: { selection: "launch", discovery: "suggested", customModelInput: false, actualModelObservation: true, thinkingSelection: false },
          models: [{ id: model, name: "Review" }], status: "ready",
        });
        agentModelConfig.set(deviceId, "pi", model);
        const cool = (scopeKey: string) => ledger.cooldowns.record({
          deviceId, agent: "pi", scopeKey, limitedUntil: Date.now() + 60000, reason: "full",
        });
        cool("pi:default");
        const base = { repoRef: "otto", prompt: "Review", topic: "Audit", provenance: "user:msg_cd" };
        const members = [{ memberId: "a", lens: "Performance" }, { memberId: "b", lens: "Quality" }];
        for (const modern of [true, false]) {
          const result = await dispatcher.spawnCommittee({
            ...base, newTitle: "Auto", cmdId: "tool:auto:" + modern, ...(modern ? { members } : {}),
          });
          expect(result.kind).toBe("spawned");
          if (result.kind !== "spawned") return;
          const pi = result.members.find(m => m.agent === "pi")!;
          expect(ledger.workers.get(pi.workerId)).toMatchObject({ requestedModel: model, modelSource: "task-default" });
        }
        ledger.cooldowns.clear(deviceId, "pi:default");
        cool("pi:anthropic");
        const machine = ledger.machines.get(deviceId)!;
        expect(ledger.cooldowns.pickSlot(machine, { agent: "pi" }).ok).toBe(true);
        expect(ledger.cooldowns.pickSlot(machine, { agent: "pi", model }).ok).toBe(false);
        expect((await dispatcher.spawnCommittee({ ...base, newTitle: "blocked", cmdId: "tool:auto:blocked" })).kind).toBe("refused");
        const archived = ledger.threads.create({ goal: "keep archived", title: "archived" });
        ledger.threads.setArchived(archived.threadId, true);
        const before = ledger.threads.list();
        for (const bad of [true, false]) {
          ledger.profiles.upsert({
            profileId: "pinned", label: "Pinned", roleKind: "verifier", agent: "pi", notes: "review",
            defaultMode: "readonly", fallbackProfiles: [], enabled: true, ...(bad ? { model: "missing/model" } : {}),
          });
          for (const threadId of [undefined, archived.threadId]) {
            const result = await dispatcher.spawnCommittee({
              ...base, threadId, newTitle: threadId ? undefined : "refused", cmdId: `tool:reject:${bad}:${threadId}`,
              members: members.map(m => ({ ...m, profile: "pinned" })),
            });
            expect(result.kind).toBe("refused");
            expect(result).toMatchObject({ reason: expect.stringContaining(threadId ? "thread_archived" : bad ? "不支持模型" : "冷却") });
            expect(ledger.threads.list()).toEqual(before);
            expect(ledger.threads.get(archived.threadId)?.archived).toBe(true);
          }
        }
      });
    } finally {
      mac.close();
    }
  });

  it("propagates AgentProfile.model & modelSource through spawnCommittee (members[] & legacy profiles[]), cooldown picking, sh_worker, and start_worker", async () => {
    const mac = await pairFakeConnector("mac-committee-model", {
      autorun: false,
      repos: [{ repoId: "repo-model", name: "model-repo", remote: "git@github.com:acme/model-repo.git" }],
    });
    mac.agents = ["pi", "codex"];
    const baseHello = mac.helloOverrides.bind(mac);
    mac.helloOverrides = () => ({
      ...baseHello(),
      agents: [
        {
          kind: "pi",
          version: "1.0.0-test",
          capabilities: { steer: true, followUp: true, interrupt: true, resume: true, history: true, images: true, structuredReport: true, readonly: true },
          modelCatalog: {
            capabilities: { selection: "launch", discovery: "suggested", customModelInput: true, actualModelObservation: true, thinkingSelection: false },
            models: [{ id: "anthropic/claude-opus-4-6", name: "Opus" }],
            status: "ready",
          },
        },
        {
          kind: "codex",
          version: "1.0.0-test",
          capabilities: { steer: false, followUp: false, interrupt: true, resume: true, history: true, images: true, structuredReport: true, readonly: true },
          modelCatalog: {
            capabilities: { selection: "launch", discovery: "suggested", customModelInput: true, actualModelObservation: true, thinkingSelection: false },
            models: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }],
            status: "ready",
          },
        },
      ],
    });
    await mac.connect();

    try {
      let membersWorkers: Array<{ workerId: string; agent: string }> = [];
      let legacyWorkers: Array<{ workerId: string; agent: string }> = [];

      await runInDurableObject(ownerStub(), async (raw: Steward) => {
        const inst = raw as unknown as {
          ledger: Steward["ledger"];
          dispatcher: Steward["dispatcher"];
        };
        inst.ledger.profiles.upsert({
          profileId: "arch-opus",
          label: "Arch Opus",
          roleKind: "architect",
          notes: "Pi Opus readonly reviewer",
          agent: "pi",
          model: "anthropic/claude-opus-4-6",
          defaultMode: "readonly",
          fallbackProfiles: [],
          enabled: true,
        });
        inst.ledger.profiles.upsert({
          profileId: "arch-astra",
          label: "Arch Astra",
          roleKind: "verifier",
          notes: "Codex Astra readonly reviewer",
          agent: "codex",
          model: "gpt-6.3-astra",
          reasoningEffort: "high",
          defaultMode: "readonly",
          fallbackProfiles: [],
          enabled: true,
        });

        // 1. Modern `members[]` path preserves distinct profile models end-to-end.
        const outMembers = await inst.dispatcher.spawnCommittee({
          repoRef: "model-repo",
          newTitle: "Multi-model committee members",
          topic: "Check auth invariants",
          prompt: "Inspect auth state transitions",
          members: [
            { memberId: "sec", lens: "Audit authz", profile: "arch-opus" },
            { memberId: "conc", lens: "Audit concurrency", profile: "arch-astra" },
          ],
          provenance: "user:msg_model_cmt_1",
          cmdId: "tool:model_cmt_1",
        });
        expect(outMembers.kind).toBe("spawned");
        if (outMembers.kind !== "spawned") return;
        membersWorkers = outMembers.members.map((m) => ({ workerId: m.workerId, agent: m.agent }));

        const wSec = inst.ledger.workers.get(outMembers.members[0]!.workerId)!;
        const wConc = inst.ledger.workers.get(outMembers.members[1]!.workerId)!;
        expect(wSec.requestedModel).toBe("anthropic/claude-opus-4-6");
        expect(wSec.modelSource).toBe("override");
        expect(wConc.requestedModel).toBe("gpt-6.3-astra");
        expect(wConc.modelSource).toBe("override");

        // 2. Legacy `profiles[]` path also preserves distinct profile models end-to-end.
        const outLegacy = await inst.dispatcher.spawnCommittee({
          repoRef: "model-repo",
          newTitle: "Multi-model committee legacy profiles",
          topic: "Check retry invariants",
          prompt: "Inspect retry boundaries",
          profiles: ["arch-opus", "arch-astra"],
          provenance: "user:msg_model_cmt_2",
          cmdId: "tool:model_cmt_2",
        });
        expect(outLegacy.kind).toBe("spawned");
        if (outLegacy.kind !== "spawned") return;
        legacyWorkers = outLegacy.members.map((m) => ({ workerId: m.workerId, agent: m.agent }));

        expect(inst.ledger.workers.get(outLegacy.members[0]!.workerId)!.requestedModel).toBe("anthropic/claude-opus-4-6");
        expect(inst.ledger.workers.get(outLegacy.members[0]!.workerId)!.modelSource).toBe("override");
        expect(inst.ledger.workers.get(outLegacy.members[1]!.workerId)!.requestedModel).toBe("gpt-6.3-astra");
        expect(inst.ledger.workers.get(outLegacy.members[1]!.workerId)!.modelSource).toBe("override");
      });

      await mac.waitForCmds(4);
      const starts = cmdsOf(mac, "start_worker");
      const byWorker = new Map(starts.map((c) => [String(c.args.workerId), c.args]));
      expect(byWorker.get(membersWorkers[0]!.workerId)).toMatchObject({
        model: "anthropic/claude-opus-4-6",
        modelSource: "override",
      });
      expect(byWorker.get(membersWorkers[1]!.workerId)).toMatchObject({
        agent: "codex",
        model: "gpt-6.3-astra",
        modelSource: "override",
        reasoningEffort: "high",
      });
      expect(byWorker.get(legacyWorkers[0]!.workerId)).toMatchObject({
        model: "anthropic/claude-opus-4-6",
        modelSource: "override",
      });
      expect(byWorker.get(legacyWorkers[1]!.workerId)).toMatchObject({
        agent: "codex",
        model: "gpt-6.3-astra",
        modelSource: "override",
      });
    } finally {
      mac.close();
    }
  });
});
