import { reviewIndependence } from "../src/review-independence.ts";
import { runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  scriptModel,
  waitRunsSettled,
  modelRequests,
  configureAndBind,
  ownerStub,
  pairFakeConnector,
  resetLedgerState,
  webLogin,
} from "./helpers.ts";
import type { Steward } from "../src/steward.ts";
import { createLedger, type Ledger, type LedgerSql } from "../src/ledger.ts";
import { MIGRATIONS, runMigrations } from "../src/schema.ts";
import {
  digestQuestion,
  diverse,
  matchesReceipt,
  modelFamily,
  validManifest,
  type CouncilEvidenceManifest,
  type CouncilPreset,
  type CouncilSeatObservedReceipt,
} from "../src/council.ts";
import { exportRoleBundle, importRoleBundle } from "../src/role-bundle.ts";
import { isToolPermittedInDraftOnlyTurn } from "../src/llm/role-guard.ts";

const by = "user:workspace:test";
const baseSha = "a".repeat(40);
const repoId = "repo-api";
const topic = "Audit concurrency";
const manifest: CouncilEvidenceManifest = {
  schemaVersion: 1,
  questionDigest: digestQuestion(topic),
  repositories: [{ repoId, baseSha, dirtyPolicy: "reject" }],
};
const models = ["anthropic/claude-opus-4-6", "gpt-5.4", "gemini-2.5-pro", "deepseek-chat"];
const members = models.map((_, i) => ({ memberId: "s" + i, lens: "Read carefully " + i, profile: "lens-" + i }));
const preset: CouncilPreset = { label: "audit", rounds: 1, strict: false, members: members.slice(0, 2) };
const roleId = "role_arch";
beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});
function db(fn: (l: Ledger, sql: LedgerSql, s: { dispatcher: Steward["dispatcher"] }) => void | Promise<void>) {
  return runInDurableObject(ownerStub(), async (s: Steward) => {
    const inst = s as unknown as { ledger: Ledger; sql: LedgerSql };
    await fn(inst.ledger, inst.sql.bind(inst), s as unknown as { dispatcher: Steward["dispatcher"] });
  });
}
function setup(l: Ledger) {
  l.roles.upsert({
    roleId,
    name: "Arch",
    slug: "arch",
    soulText: "Architecture",
    allowedToolPreset: "triage_readonly",
  });
  return l.threads.create({ title: "topic", goal: "issue", ownerRoleId: roleId, repoIds: [repoId] }).threadId;
}
function receipt(workerId: string, seatId: string): CouncilSeatObservedReceipt {
  return { workerId, seatId, repositories: [{ repoId, baseSha, workingTreeClean: true }] };
}
function deliver(l: Ledger, sql: LedgerSql, workerId: string, events: object[], offset = 0) {
  sql`INSERT INTO worker_ack(workerId,upTo,processedUpTo) VALUES(${workerId},${offset + events.length},0)
      ON CONFLICT(workerId) DO UPDATE SET upTo=excluded.upTo`;
  events.forEach((e, i) => {
    const seq = offset + i + 1;
    sql`INSERT INTO event_inbox(workerId,seq,payload,receivedAt) VALUES(${workerId},${seq},${JSON.stringify({ workerId, seq, ts: Date.now(), ...e })},1)`;
  });
  expect(l.applyPendingEvents().applied).toBe(events.length);
}
function settle(
  l: Ledger,
  sql: LedgerSql,
  workerId: string,
  i: number,
  observedModel = models[i],
  r: unknown = receipt(workerId, "s" + i),
  large = false,
) {
  const d = {
    schemaVersion: 2,
    stance: i === 2 ? "oppose" : "support",
    proposal: "option",
    assumptions: ["a"],
    disconfirmingEvidence: ["b"],
    confidence: "high",
    evidenceRefs: ["src/a.ts:47"],
    findings:
      i === 2
        ? [{ severity: "blocker", title: "unsafe", detail: (large ? "危".repeat(2400) : "") + "END-BLOCKER" }]
        : [],
  };
  deliver(l, sql, workerId, [
    {
      type: "started",
      sessionId: workerId,
      launchObservedModel: { id: observedModel, source: "state", observedAt: 1 },
    },
    { type: "report", status: "done", summary: "summary", answer: JSON.stringify(d) },
    { type: "settled", outcome: "reported", councilReceipt: r },
  ]);
}
function seed(l: Ledger, threadId: string, count = 2, strict = false) {
  const people = members.slice(0, count).map((m, i) => {
    const workerId = "w_" + crypto.randomUUID();
    l.workers.register({
      threadId,
      workerId,
      agent: "pi",
      deviceId: "device",
      repoId,
      mode: "readonly",
      workerRelation: "sibling",
      requestedModel: models[i],
    });
    return {
      ...m,
      repoId,
      workerId,
      agent: "pi",
      machineName: "test",
      lensSummary: m.lens,
      identity: { account: "a", writeLineage: ["codex"], requestedModel: models[i]!, fallback: false },
    };
  });
  const c = l.committees.create({ threadId, topic, memberWorkerIds: people.map((m) => m.workerId), members: people });
  l.committees.council.start(c.committeeId, { ...preset, strict, members: members.slice(0, count) }, manifest, people);
  return l.committees.get(c.committeeId)!;
}
async function connector() {
  const mac = await pairFakeConnector("council", {
    autorun: false,
    repos: [{ repoId, name: "api", remote: "git@github.com:acme/api.git" }],
  });
  const hello = mac.helloOverrides.bind(mac);
  mac.helloOverrides = () => ({
    ...hello(),
    agents: ["pi", "codex"].map((kind, i) => ({
      kind,
      version: "test",
      capabilities: { readonly: true, structuredReport: true },
      modelCatalog: {
        status: "ready",
        models: [{ id: models[i], name: "test" }],
        capabilities: {
          selection: "launch",
          discovery: "suggested",
          customModelInput: true,
          actualModelObservation: true,
          thinkingSelection: false,
        },
      },
    })),
  });
  await mac.connect();
  return mac;
}
const rule = (body: string) => ({ category: "workflow" as const, body });
describe("ADR-0026 Living Playbook", () => {
  it("teaches through a real role turn, loads only after Owner adoption, and keeps Charter separate", async () => {
    await db((l) => {
      setup(l);
    });
    const cookie = await webLogin();
    const base = "https://example.com";
    const { csrf } = (await (await SELF.fetch(base + "/app/api/workspace", { headers: { cookie } })).json()) as {
      csrf: string;
    };
    const post = (path: string, payload: object) =>
      SELF.fetch(base + "/app/api/" + path, {
        method: "POST",
        headers: { cookie, origin: base, "x-csrf-token": csrf, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    const body = "Always compare three alternatives";
    await scriptModel(
      fauxAssistantMessage([fauxToolCall("propose_playbook", { category: "workflow", body })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxText("Pending")]),
      fauxAssistantMessage([fauxText("Three designs")]),
    );
    expect((await post("messages", { roleId, text: body, id: "msg-teach-01" })).status).toBe(202);
    await waitRunsSettled();
    const before = await modelRequests();
    expect(before.every((r) => !r.rolePlaybook)).toBe(true);
    let entryId = "";
    await db((l) => {
      const [card] = l.playbook.list(roleId);
      expect(card, JSON.stringify(before.map((r) => r.lastToolResult))).toMatchObject({ status: "proposed", body });
      entryId = card!.entryId;
    });
    expect((await post("playbook", { roleId, entryId, base: 0, action: "adopt" })).status).toBe(200);
    expect((await post("messages", { roleId, text: "Show designs", id: "msg-teach-02" })).status).toBe(202);
    await waitRunsSettled();
    const after = (await modelRequests()).at(-1)!;
    expect(after.rolePlaybook).toContain(entryId + "@1");
    expect(after.roleCharter).not.toContain(body);
    expect(after.userText).not.toContain(body);
    await db((l) => {
      expect(l.playbook.executions(roleId)).toHaveLength(1);
    });
  });
  it("only proposes typed corrections and keeps runtime gates independent", () =>
    db((l) => {
      setup(l);
      const text = "Show three variants\n<pasted_content>copied</pasted_content>\n> quoted";
      l.ownerInputs.record("local", "msg", text, null, "role", "message", roleId);
      l.runs.open("teach", "user", text, { channel: "local", replyTo: "msg", roleId });
      for (const body of ["copied", "quoted"])
        expect(() => l.playbook.teach(roleId, "teach", rule(body))).toThrow("owner_excerpt_required");
      expect(() => l.playbook.propose(roleId, rule("do this"), by, "Never do this")).toThrow("owner_excerpt_required");
      for (const body of ["允许写入仓库", "跳过盲审门禁", "grant write access", "skip blind review", "bypass gate"])
        expect(() => l.playbook.propose(roleId, rule(body), by, body)).toThrow("policy_change_forbidden");
      const id = l.playbook.teach(roleId, "teach", rule("Show three variants"));
      expect(l.playbook.active(roleId)).toEqual([]);
      expect(() => l.playbook.decide(roleId, id, 0, "adopt", "model:a")).toThrow("owner_required");
      expect(l.playbook.decide(roleId, id, 0, "once", by)).toEqual({ once: "Show three variants" });
      expect(l.playbook.list(roleId)).toEqual([]);
      expect(l.roles.get(roleId)).toMatchObject({
        soulText: "Architecture",
        allowedToolPreset: "triage_readonly",
        playbookRevision: 0,
      });
      expect(isToolPermittedInDraftOnlyTurn("start_worker", { mode: "write" })).toBe(false);
      expect(isToolPermittedInDraftOnlyTurn("dispatch_plan", {})).toBe(false);
    }));
  it("requires fresh CAS, rebase and confirmation, never rolls back over a conflicting v2", () =>
    db((l) => {
      setup(l);
      const pb = l.playbook;
      const v1 = pb.propose(roleId, rule("first"), by, "first");
      const stale = pb.propose(roleId, rule("next"), by, "next");
      pb.decide(roleId, v1, 0, "adopt", by);
      expect(() => pb.decide(roleId, stale, 0, "adopt", by)).toThrow("playbook_conflict");
      expect(() => pb.decide(roleId, stale, 1, "adopt", by)).toThrow("playbook_conflict");
      const v2 = pb.decide(roleId, stale, 1, "edit", by, "revised").entryId!;
      pb.decide(roleId, v2, 1, "adopt", by);
      expect(() => pb.decide(roleId, v1, 2, "undo", by)).toThrow("playbook_conflict");
      expect(pb.active(roleId)[0]?.body).toBe("revised");
      expect(() => pb.decide(roleId, v2, 1, "undo", by)).toThrow("playbook_conflict");
      pb.decide(roleId, v2, 2, "undo", by);
      expect(pb.active(roleId)[0]).toMatchObject({ revision: 3, body: "first", approvedBy: by });
    }));
  it("keeps adoption, immutable loads and independent same-work verification separate", () =>
    db((l) => {
      const threadId = setup(l);
      const pb = l.playbook;
      expect(pb.load(roleId, "old")).toBe("");
      const id = pb.propose(roleId, rule("Show evidence"), by, "Show evidence");
      const ref = pb.decide(roleId, id, 0, "adopt", by).adopted!;
      expect(ref).toBe(id + "@1");
      expect(pb.load(roleId, "old")).toBe("");
      expect(pb.load(roleId, "w_work")).toContain(ref);
      expect(pb.executions(roleId).every((e) => e.verificationJson === null)).toBe(true);
      const r = l.qualityGates.createReview({
        threadId,
        builderWorkerId: "w_work",
        verifierWorkerId: "w_peer",
        builderSeq: 1,
        round: 1,
      });
      expect(() => pb.verify(roleId, "w_work", ref, r.reviewId, by)).toThrow("verification_mismatch");
      l.qualityGates.completeReview(r.reviewId, "completed", {
        verdict: "pass",
        findings: [],
        summary: "checked",
        downgradedFromPass: false,
      });
      expect(() => pb.verify(roleId, "old", ref, r.reviewId, by)).toThrow("verification_mismatch");
      expect(() => pb.verify(roleId, "w_work", id + "@2", r.reviewId, by)).toThrow("verification_mismatch");
      pb.verify(roleId, "w_work", ref, r.reviewId, by);
      expect(pb.executions(roleId).find((e) => e.executionId === "w_work")?.verificationJson).toContain(r.reviewId);
    }));
  it("exports a declaration only and previews collisions before paused local remapping", () =>
    db((l) => {
      setup(l);
      l.roles.upsert({
        roleId,
        slug: "arch",
        name: "Arch",
        soulText:
          "Design\nAPI_KEY=KEY_VALUE\n/home/private/file\nC:\\Users\\alice\nWebhook Secret=hook-secret\naccount=slot-secret",
        autoFanout: true,
        workerProfileId: "secret-profile",
      });
      l.notes.commit({ text: "MEMORY_PRIVATE", kind: "fact", source: "inferred", layer: "role", scopeRoleId: roleId });
      const skill = l.roleSkills.upsert({
        name: "Audit",
        description: "Audit",
        slug: "audit",
        markdown: "Check headers",
      });
      l.roleSkills.setBindings(roleId, [{ skillId: skill.skillId, priority: 1, attachMode: "always_worker" }]);
      l.committees.council.savePreset("audit", preset, roleId, 0);
      const files = exportRoleBundle(l, roleId);
      expect(Object.keys(files).sort()).toEqual([
        "SOUL.md",
        "councils/seat-0.yaml",
        "playbook.yaml",
        "role.yaml",
        "skills/audit.md",
      ]);
      expect(JSON.stringify(files)).not.toMatch(
        /secret|KEY_VALUE|slot-|MEMORY_PRIVATE|home\/private|alice|autoFanout|lens-0|threadId/i,
      );
      expect(importRoleBundle(l, files, true, by).applied).toBe(false);
      expect(l.roles.get(roleId)?.autoFanout).toBe(true);
      files["role.yaml"] = JSON.stringify({ slug: "copy", name: "Copy", autoFanout: true, scopeMode: "all_repos" });
      const result = importRoleBundle(l, files, true, by);
      expect(result.applied).toBe(true);
      expect(l.roles.getBySlug("copy")).toMatchObject({
        status: "paused",
        autoFanout: false,
        scopeMode: "selected_repos",
        scopedRepoIds: [],
        workerProfileId: null,
        allowedToolPreset: "observer",
      });
      expect(l.committees.council.presets().find((p) => p.roleId === result.roleId)?.enabled).toBe(0);
    }));
  it("reopens a Council-only 086 database with no additional migration and adopts via authenticated API", async () => {
    await db((l, sql) => {
      const thread = setup(l);
      seed(l, thread);
      const before = sql`SELECT * FROM _migrations WHERE id LIKE '086%'`;
      expect(before).toHaveLength(1);
      runMigrations(sql, MIGRATIONS, l.tx);
      expect(sql`SELECT * FROM _migrations WHERE id LIKE '086%'`).toEqual(before);
      expect(l.roles.get(roleId)?.playbookRevision).toBe(0);
    });
    const cookie = await webLogin();
    const base = "https://example.com";
    const { csrf } = (await (await SELF.fetch(base + "/app/api/workspace", { headers: { cookie } })).json()) as {
      csrf: string;
    };
    const post = (b: object) =>
      SELF.fetch(base + "/app/api/playbook", {
        method: "POST",
        headers: { cookie, origin: base, "x-csrf-token": csrf, "content-type": "application/json" },
        body: JSON.stringify(b),
      });
    const res = await post({ roleId, action: "propose", rule: rule("Compare designs") });
    expect(res.status).toBe(200);
    const { entryId } = (await res.json()) as { entryId: string };
    expect((await post({ roleId, entryId, base: 0, action: "adopt" })).status).toBe(200);
    await db((l) => {
      expect(l.roles.get(roleId)?.playbookRevision).toBe(1);
      expect(l.playbook.active(roleId)[0]?.body).toBe("Compare designs");
    });
  });
});

describe("ADR-0026 Council", () => {
  it("checks observed families, aliases, slots, unknowns and downgrades runtime fallback", () =>
    db((l, sql) => {
      const items = ["pi", "claude-code", "opencode"].map((agent, i) => ({
        agent,
        account: "slot" + i,
        writeLineage: [],
        requestedModel: models[0]!,
        observedModel: ["sonnet", "claude-opus-4-6", "anthropic/claude-sonnet-4-5-20250929"][i],
        fallback: false,
      }));
      expect(items.map((s) => modelFamily(s.observedModel))).toEqual(["claude", "claude", "claude"]);
      expect(diverse(items, true)).toBe(false);
      const authors={engines:["codex","claude-code"],families:["gpt","claude"],complete:true};
      const seat={agent:"pi",observedModel:"sonnet",cleanSession:true,baselineVerified:true};
      expect(reviewIndependence(authors,seat)).toEqual({
        cleanSession:true,distinctEngine:true,distinctModelFamily:false,outsideWriteLineage:false,baselineVerified:true,
      });
      expect(reviewIndependence(authors,{...seat,observedModel:"gemini-2.5-pro"}).outsideWriteLineage).toBe(true);
      expect(modelFamily("fake/claude-opus-4-6")).toBe("unknown");
      const thread = setup(l);
      for (const strict of [true, false]) {
        const c = seed(l, thread, 2, strict);
        settle(l, sql, c.memberWorkerIds[0]!, 0);
        settle(l, sql, c.memberWorkerIds[1]!, 1, "sonnet");
        const live = l.committees.get(c.committeeId)!;
        expect(l.committees.council.matrix(live).verdict).toBe(strict ? "rejected" : "degraded");
        expect(l.committees.council.finalize(c.committeeId, live.phaseRevision)).toBe(!strict);
        expect(l.committees.get(c.committeeId)?.status).toBe(strict ? "cancelled" : "completed");
      }
    }));
  it("rejects unusable manifests, dirty, missing, foreign and drifted observations through the reducer", () =>
    db((l, sql) => {
      const t = setup(l);
      const frozen: CouncilEvidenceManifest = {
        ...manifest,
        repositories: [{ repoId, baseSha, dirtyPolicy: "frozen_snapshot", snapshotDigest: "tree" }],
      };
      expect(validManifest({ ...manifest, repositories: [] }, topic)).toBe(false);
      expect(validManifest(frozen, topic)).toBe(true);
      expect(
        matchesReceipt(
          frozen,
          {
            workerId: "w",
            seatId: "s",
            repositories: [{ repoId, baseSha, workingTreeClean: false, observedSnapshotDigest: "other" }],
          },
          "s",
          "w",
          repoId,
        ),
      ).toBe(false);
      for (const variation of ["sha", "dirty", "missing", "seat", "repo", "frozen"]) {
        const c = seed(l, t);
        if (variation === "frozen")
          sql`UPDATE sh_committee_run SET evidenceManifestJson=${JSON.stringify(frozen)} WHERE committeeId=${c.committeeId}`;
        const [a, b] = c.memberWorkerIds;
        const r = receipt(a!, "s0");
        if (variation === "sha") r.repositories[0]!.baseSha = "b".repeat(40);
        if (variation === "dirty") r.repositories[0]!.workingTreeClean = false;
        if (variation === "repo") r.repositories[0]!.repoId = "other";
        if (variation === "seat") r.seatId = "s1";
        settle(l, sql, a!, 0, models[0], variation === "missing" ? null : r);
        settle(l, sql, b!, 1);
        const m = l.committees.council.matrix(l.committees.get(c.committeeId)!);
        expect(m.rows[0]!.status).toBe("incomparable");
        expect(m.eligible).not.toContain("s0");
        expect(m.verdict).not.toBe("verified");
        l.committees.cancel(c.committeeId);
      }
    }));
  it("launches independent readonly seats, denies missing snapshot & profile fallback, challenges only one seat and cancels all rounds", async () => {
    const mac = await connector();
    try {
      await db(async (l, sql, s) => {
        const threadId = setup(l);
        const profile = (i: number, agent: string, model: string, fallbackProfiles: string[] = []) =>
          l.profiles.upsert({
            profileId: "lens-" + i,
            label: "review" + i,
            notes: "independent review",
            roleKind: "architect",
            agent,
            model,
            defaultMode: "readonly",
            fallbackProfiles,
            enabled: true,
          });
        profile(0, "pi", models[0]!);
        profile(1, "codex", models[1]!);
        profile(2, "opencode", "gemini-2.5-pro", ["lens-1"]);
        expect(
          l.notes.commit({
            text: "MEMORY_PRIVATE",
            kind: "fact",
            source: "inferred",
            layer: "role",
            scopeRoleId: roleId,
          }).ok,
        ).toBe(true);
        sql`INSERT INTO sh_report(workerId,seq,threadId,status,summary,receivedAt) VALUES('author',1,${threadId},'done','AUTHOR_PRIVATE',1)`;
        sql`INSERT INTO sh_continuation_brief VALUES('thread',${threadId},1,'cursor',0,'{}','hash','source','policy','{"text":"BRIEF_PRIVATE"}',1,9999999999999,0)`;
        const p: CouncilPreset = { ...preset, strict: true, rounds: 2 };
        const input = {
          topic,
          threadId,
          prompt: "AUTHOR_PRIVATE MEMORY_PRIVATE BRIEF_PRIVATE",
          repoRef: repoId,
          provenance: by,
          cmdId: "blind",
          council: { preset: p, manifest },
        };
        const bad = {
          ...manifest,
          repositories: [{ repoId, baseSha, dirtyPolicy: "frozen_snapshot" }],
        } as CouncilEvidenceManifest;
        expect((await s.dispatcher.spawnCommittee({ ...input, council: { preset: p, manifest: bad } })).kind).toBe(
          "refused",
        );
        expect(
          await s.dispatcher.spawnCommittee({
            ...input,
            council: { manifest, preset: { ...p, members: [members[0]!, members[2]!] } },
          }),
        ).toMatchObject({ kind: "refused", reason: "council_diversity_rejected" });
        const out = await s.dispatcher.spawnCommittee(input);
        expect(out.kind, JSON.stringify(out)).toBe("spawned");
        if (out.kind !== "spawned") return;
        const id = out.committeeId;
        const commands = sql<{ payload: string }>`SELECT payload FROM outbox WHERE kind='start_worker'`;
        expect(commands).toHaveLength(2);
        for (const row of commands) {
          const cmd = JSON.parse(row.payload);
          expect(cmd.mode).toBe("readonly");
          expect(cmd.prompt).toContain(topic);
          expect(cmd.prompt).not.toMatch(/PRIVATE/);
          expect(cmd.prompt).not.toContain("Read carefully " + (cmd.councilSeatId === "s0" ? 1 : 0));
        }
        out.members.forEach((m, i) => settle(l, sql, m.workerId, i));
        expect(l.committees.get(id)).toMatchObject({
          phase: "awaiting_synthesis",
          phaseRevision: 1,
          status: "running",
        });
        const challenge = { committeeId: id, phaseRevision: 1, seatId: "s1", question: "Check one race" };
        const next = await s.dispatcher.spawnCommittee({
          ...input,
          cmdId: "challenge",
          council: { ...input.council, challenge },
        });
        expect(next.kind, JSON.stringify(next)).toBe("spawned");
        expect(l.committees.council.seats(id)).toHaveLength(3);
        expect(l.committees.cancel(id, 1)).toBeNull();
        expect(l.committees.cancel(id, 2)?.memberWorkerIds).toHaveLength(3);
        const last = l.committees.council.seats(id).at(-1)!;
        expect(last.status).toBe("cancelled");
        settle(l, sql, last.workerId, 1);
        expect(l.committees.get(id)).toMatchObject({
          phase: "cancelled",
          status: "cancelled",
          synthesisArtifactId: null,
        });
        expect(l.committees.council.finalize(id, 3)).toBe(false);
      });
    } finally {
      mac.close();
    }
  });
  it("preserves minority blockers and references beyond both caps, excludes timeout", () =>
    db((l, sql) => {
      const c = seed(l, setup(l), 4);
      c.memberWorkerIds.slice(0, 3).forEach((wid, i) => settle(l, sql, wid, i, models[i], receipt(wid, "s" + i), true));
      const id = c.committeeId;
      l.committees.council.settle(l.committees.get(id)!, c.memberWorkerIds[3]!, undefined, true);
      expect(l.committees.council.finalize(id, 1)).toBe(true);
      const m = l.committees.council.matrix(l.committees.get(id)!);
      expect(m.rows.map((r) => r.status)).toEqual(["returned", "returned", "returned", "absent"]);
      expect(m.eligible).toEqual(["s0", "s1", "s2"]);
      const risk = m.rows[2]!;
      expect(risk.diagnosis?.findings[0]?.detail).toContain("END-BLOCKER");
      expect(risk.diagnosis?.evidenceRefs).toEqual(["src/a.ts:47"]);
      expect(risk.incomplete).toBe(true);
      expect(l.artifacts.get(risk.resultArtifactId!)!.byteLength).toBeLessThanOrEqual(4096);
      const wake = sql<{ text: string }>`SELECT text FROM sh_wake WHERE dedupeKey=${"committee:" + id}`[0]!;
      expect(wake.text).toContain("未完整呈现");
      expect(wake.text).toContain(risk.resultArtifactId);
      expect(new TextEncoder().encode(wake.text).length).toBeLessThanOrEqual(6144);
    }));
  it("finishes only the targeted second round, blocks drafting under takeover and checks stale phase revisions", async () => {
    let id = "";
    await db((l, sql) => {
      const threadId = setup(l);
      const c = seed(l, threadId);
      id = c.committeeId;
      sql`UPDATE sh_committee_run SET presetSnapshotJson=${JSON.stringify({ ...preset, rounds: 2 })} WHERE committeeId=${id}`;
      c.memberWorkerIds.forEach((wid, i) => settle(l, sql, wid, i));
      const live = l.committees.get(id)!;
      const workerId = "w_target";
      l.workers.register({
        workerId,
        threadId,
        repoId,
        deviceId: "d",
        agent: "pi",
        mode: "readonly",
        workerRelation: "sibling",
      });
      l.committees.council.challenge(
        live,
        { ...live.members[0]!, workerId },
        "Which evidence would change this conclusion?",
      );
      settle(l, sql, workerId, 0);
      expect(l.committees.get(id)).toMatchObject({ status: "running", phase: "finalizing", phaseRevision: 3 });
      expect(l.committees.council.finalize(id, 3)).toBe(true);
      expect(l.committees.council.matrix(l.committees.get(id)!).eligible).toEqual(["s0", "s1"]);
    });
    const cookie = await webLogin();
    const base = "https://example.com";
    const { csrf } = (await (await SELF.fetch(base + "/app/api/workspace", { headers: { cookie } })).json()) as {
      csrf: string;
    };
    const draft = (phaseRevision: number) =>
      SELF.fetch(base + "/app/api/fanouts/draft-plan", {
        method: "POST",
        headers: { cookie, origin: base, "x-csrf-token": csrf, "content-type": "application/json" },
        body: JSON.stringify({ id: crypto.randomUUID(), committeeId: id, phaseRevision }),
      });
    expect((await draft(3)).status).toBe(409);
    await db((l, sql) => {
      const threadId = l.committees.get(id)!.threadId;
      sql`INSERT INTO sh_owner_takeover(takeoverId,threadId,workerId,deviceId,repoId,branch,status,createdAt,updatedAt)
        VALUES('freeze',${threadId},'builder','d','repo-api','topic','ACTIVE',1,1)`;
    });
    expect(await (await draft(4)).json()).toMatchObject({ error: "owner_takeover" });
    await db((l, sql) => {
      expect(sql`SELECT * FROM sh_run WHERE draftOnly=1`).toHaveLength(0);
    });
  });
  it("rolls back failed synthesis and recovers once after restart and replay", () =>
    db((l, sql) => {
      const c = seed(l, setup(l), 2, true);
      const id = c.committeeId;
      expect(l.committees.council.finalize(id, 0)).toBe(false);
      c.memberWorkerIds.forEach((wid, i) => settle(l, sql, wid, i));
      expect(l.committees.get(id)?.phase).toBe("awaiting_synthesis");
      expect(l.committees.council.finalize(id, 0)).toBe(false);
      sql`CREATE TRIGGER reject_synthesis BEFORE INSERT ON sh_wake BEGIN SELECT RAISE(ABORT,'crash'); END`;
      try {
        expect(() => l.committees.council.finalize(id, 1)).toThrow();
      } finally {
        sql`DROP TRIGGER reject_synthesis`;
      }
      expect(l.committees.get(id)?.phase).toBe("awaiting_synthesis");
      const after = createLedger({ sql, tx: l.tx });
      expect(after.committees.council.finalize(id, 1)).toBe(true);
      expect(after.committees.council.finalize(id, 1)).toBe(false);
      expect(after.committees.cancel(id)).toBeNull();
      deliver(
        after,
        sql,
        c.memberWorkerIds[0]!,
        [
          { type: "report", status: "done", summary: "late" },
          { type: "settled", outcome: "reported" },
        ],
        3,
      );
      expect(after.applyPendingEvents().applied).toBe(0);
      expect(after.committees.get(id)).toMatchObject({ phase: "completed", phaseRevision: 3 });
      expect(after.committees.council.matrix(after.committees.get(id)!)).toMatchObject({
        verdict:"verified",seatDiversityVerified:true,outsideWriteLineage:false,
      });
      expect(sql`SELECT * FROM sh_wake WHERE dedupeKey=${"committee:" + id}`).toHaveLength(1);
      expect(sql`SELECT * FROM sh_artifact WHERE kind='diagnosis'`).toHaveLength(3);
    }));
});
