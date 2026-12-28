// ADR-0018: Scoped Owner API Tokens (`sh_api_token`) and Hibernation-Friendly Event Feed
// (`sh_api_event`, `/api/v1/*` polling + bounded SSE) dual-runtime (`workerd` + Node 24) regression suite.
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Ledger, LedgerSql } from "../src/ledger.ts";
import { isApprovalCardAction, CRITICAL_OUTBOUND_PREFIXES } from "../src/quiet-policy.ts";
import { API_TOKEN_WIRE_RE } from "../src/api-tokens.ts";
import type { Steward } from "../src/steward.ts";
import {
  FakeConnector,
  configureAndBind,
  mintLoginLink,
  ownerStub,
  pairDevice,
  resetLedgerState,
  scriptModel,
  waitWhileOutboundPending,
  webLogin,
} from "./helpers.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";

const BASE = "https://example.com";
const ROOT_KEY = "test-server-key-not-a-secret";
const PASSWORD = "correct horse battery staple 47!";

let ipCounter = 10;
function nextIp(): string {
  ipCounter += 1;
  const octet3 = Math.floor(ipCounter / 200) + 1;
  const octet4 = (ipCounter % 200) + 1;
  return `198.51.${octet3}.${octet4}`;
}

const sqlOf = (instance: Steward): LedgerSql =>
  (instance as unknown as { sql: LedgerSql }).sql.bind(instance) as LedgerSql;

async function passwordLogin(): Promise<{ cookie: string; csrf: string; sid: string }> {
  await ownerStub().configureBrowserPasswordForTests(PASSWORD);
  const res = await SELF.fetch(`${BASE}/auth/password`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", "CF-Connecting-IP": nextIp() },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const sid = cookie.split(".")[1]!;
  const ws = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie } })).json()) as {
    csrf: string;
  };
  return { cookie, csrf: ws.csrf, sid };
}

async function mintTokenViaLedger(input: {
  label: string;
  scopes: string[];
  expiresInDays?: number | null;
}): Promise<{ token: string; tokenId: string }> {
  let out: { token: string; tokenId: string } = { token: "", tokenId: "" };
  await runInDurableObject(ownerStub(), (instance: Steward) => {
    const ledger = (instance as unknown as { ledger: Ledger }).ledger;
    const created = ledger.apiTokens.create(input);
    out = { token: created.token, tokenId: created.record.tokenId };
  });
  return out;
}

function apiFetch(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (!headers.has("CF-Connecting-IP")) headers.set("CF-Connecting-IP", nextIp());
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return SELF.fetch(`${BASE}${path}`, { ...init, headers });
}

beforeEach(async () => {
  await resetLedgerState();
  await configureAndBind("ou_owner");
});

describe("ADR-0018: token lifecycle, strong-auth gate, edge rejection, and rate limiting", () => {
  it("enforces strong recent auth for create/revoke, supports automation preset, expiry, revocation, and 60s lastUsed throttle", async () => {
    // One-time link session cannot create API tokens (403 reauth_required).
    const linkCookie = await webLogin();
    const linkWs = (await (await SELF.fetch(`${BASE}/app/api/workspace`, { headers: { cookie: linkCookie } })).json()) as {
      csrf: string;
    };
    const linkDenied = await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, {
      method: "POST",
      headers: {
        cookie: linkCookie,
        origin: BASE,
        "content-type": "application/json",
        "x-csrf-token": linkWs.csrf,
      },
      body: JSON.stringify({ preset: "automation" }),
    });
    expect(linkDenied.status).toBe(403);
    expect(await linkDenied.json()).toEqual({ error: "reauth_required" });

    // Fresh password session can mint one-click automation preset (read:status + write:control, 90d).
    const { cookie, csrf, sid } = await passwordLogin();
    const autoRes = await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ preset: "automation" }),
    });
    expect(autoRes.status).toBe(201);
    const autoData = (await autoRes.json()) as {
      ok: boolean;
      token: string;
      record: { tokenId: string; label: string; tokenPrefix: string; scopes: string[]; expiresAt: number | null; active: boolean };
    };
    expect(autoData.ok).toBe(true);
    expect(autoData.token).toMatch(API_TOKEN_WIRE_RE);
    expect(autoData.record.scopes).toEqual(["read:status", "write:control"]);
    expect(autoData.record.expiresAt).not.toBeNull();
    expect(autoData.record.active).toBe(true);

    // Listing tokens never leaks plaintext secret or SHA-256 hash.
    const listRes = await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, { headers: { cookie } });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(autoData.token);
    expect(listText).not.toContain("secretSha256");

    // Non-expiring token when explicitly requested (`expiresInDays: null`).
    const neverRes = await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ label: "Permanent Status", scopes: ["read:status"], expiresInDays: null }),
    });
    expect(neverRes.status).toBe(201);
    const neverData = (await neverRes.json()) as { record: { expiresAt: number | null; tokenId: string } };
    expect(neverData.record.expiresAt).toBeNull();

    // First use records lastUsedAt + lastUsedIp; immediate second use from different IP is throttled (<60s).
    const ipA = nextIp();
    const ipB = nextIp();
    expect((await apiFetch("/api/v1/status", autoData.token, { headers: { "CF-Connecting-IP": ipA } })).status).toBe(200);
    let firstUsedAt = 0;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const tok = (instance as unknown as { ledger: Ledger }).ledger.apiTokens.get(autoData.record.tokenId)!;
      expect(tok.lastUsedAt).not.toBeNull();
      expect(tok.lastUsedIp).toBe(ipA);
      firstUsedAt = tok.lastUsedAt!;
    });

    expect((await apiFetch("/api/v1/status", autoData.token, { headers: { "CF-Connecting-IP": ipB } })).status).toBe(200);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const tok = (instance as unknown as { ledger: Ledger }).ledger.apiTokens.get(autoData.record.tokenId)!;
      expect(tok.lastUsedAt).toBe(firstUsedAt);
      expect(tok.lastUsedIp).toBe(ipA);
      // Backdate lastUsedAt > 60s ago; next request updates it.
      sqlOf(instance)`UPDATE sh_api_token SET lastUsedAt = ${Date.now() - 65_000} WHERE tokenId = ${autoData.record.tokenId}`;
    });
    expect((await apiFetch("/api/v1/status", autoData.token, { headers: { "CF-Connecting-IP": ipB } })).status).toBe(200);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const tok = (instance as unknown as { ledger: Ledger }).ledger.apiTokens.get(autoData.record.tokenId)!;
      expect(tok.lastUsedIp).toBe(ipB);
    });

    // Expired token gets 401 token_expired.
    const expTok = await mintTokenViaLedger({ label: "Short", scopes: ["read:status"], expiresInDays: 1 });
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      sqlOf(instance)`UPDATE sh_api_token SET expiresAt = ${Date.now() - 1000} WHERE tokenId = ${expTok.tokenId}`;
    });
    const expRes = await apiFetch("/api/v1/status", expTok.token);
    expect(expRes.status).toBe(401);
    expect(await expRes.json()).toEqual({ error: "token_expired" });

    // Stale password session (>10min) cannot revoke token (403 reauth_required).
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      sqlOf(instance)`UPDATE sh_web_session SET createdAt = ${Date.now() - 11 * 60_000} WHERE sid = ${sid}`;
    });
    const staleRevoke = await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ action: "revoke", tokenId: autoData.record.tokenId }),
    });
    expect(staleRevoke.status).toBe(403);
    expect(await staleRevoke.json()).toEqual({ error: "reauth_required" });

    // Fresh password session can revoke and token immediately stops working.
    const fresh = await passwordLogin();
    // S1: missing Origin header is rejected (403) and malformed scopes/preset fail closed (400).
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, {
          method: "POST",
          headers: { cookie: fresh.cookie, "content-type": "application/json", "x-csrf-token": fresh.csrf },
          body: JSON.stringify({ preset: "automation" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, {
          method: "POST",
          headers: { cookie: fresh.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": fresh.csrf },
          body: JSON.stringify({ label: "BadScopes", scopes: ["read:status", 123] }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, {
          method: "POST",
          headers: { cookie: fresh.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": fresh.csrf },
          body: JSON.stringify({ preset: "admin" }),
        })
      ).status,
    ).toBe(400);

    const revokeRes = await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, {
      method: "POST",
      headers: { cookie: fresh.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": fresh.csrf },
      body: JSON.stringify({ action: "revoke", tokenId: autoData.record.tokenId }),
    });
    expect(revokeRes.status).toBe(200);
    const afterRevoke = await apiFetch("/api/v1/status", autoData.token);
    expect(afterRevoke.status).toBe(401);
    expect(await afterRevoke.json()).toEqual({ error: "token_revoked" });
  });

  it("rejects malformed tokens at the edge, throttles bursts on api_v1:<ip>, and applies DO bad-token throttling", async () => {
    // Unknown /api/v1/* returns JSON 404 (D3); wrong method on known route returns JSON 405.
    const notFoundRes = await SELF.fetch(`${BASE}/api/v1/does-not-exist`);
    expect(notFoundRes.status).toBe(404);
    expect(await notFoundRes.json()).toEqual({ error: "not_found" });
    const wrongMethodRes = await SELF.fetch(`${BASE}/api/v1/status`, { method: "DELETE" });
    expect(wrongMethodRes.status).toBe(405);
    expect(await wrongMethodRes.json()).toEqual({ error: "method_not_allowed" });

    // Malformed tokens get 401 at edge.
    for (const badHeader of [undefined, "Bearer ", "Bearer not-a-token", "Bearer otk_tok_short.abc"]) {
      const res = await SELF.fetch(`${BASE}/api/v1/status`, {
        headers: badHeader ? { authorization: badHeader } : {},
      });
      expect(res.status).toBe(401);
    }

    // Tampered secret on a syntactically valid token gets 401 unauthorized (constant-time hash check).
    const { token } = await mintTokenViaLedger({ label: "Valid", scopes: ["read:status"] });
    const tampered = `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`;
    expect((await apiFetch("/api/v1/status", tampered)).status).toBe(401);

    // Review S9: Edge WEBHOOK_RATE_LIMITER (`api_v1:<ip>`, 120/60s) allows normal bursts (15 valid
    // requests never false-429), then throttles sustained >120/60s bursts from the same IP.
    const burstIp = nextIp();
    for (let i = 0; i < 15; i++) {
      const r = await apiFetch("/api/v1/status", token, { headers: { "CF-Connecting-IP": burstIp } });
      expect(r.status).toBe(200);
    }
    let throttled = 0;
    for (let i = 0; i < 115; i++) {
      const r = await apiFetch("/api/v1/status", token, { headers: { "CF-Connecting-IP": burstIp } });
      if (r.status === 429) {
        throttled += 1;
        break;
      }
      expect(r.status).toBe(200);
    }
    expect(throttled).toBeGreaterThanOrEqual(1);

    // DO per-IP bad-token throttling (verified directly against the DO, bypassing edge limiter).
    const badIp = nextIp();
    const bogusWire = `otk_tok_01ARZ3NDEKTSV4RRFFQ69G5FAV.${"f".repeat(64)}`;
    let doStatuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await ownerStub().fetch(
        new Request(`${BASE}/api/v1/status`, {
          headers: { authorization: `Bearer ${bogusWire}`, "CF-Connecting-IP": badIp },
        }),
      );
      doStatuses.push(res.status);
    }
    expect(doStatuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(doStatuses[10]).toBe(429);
  });
});

describe("ADR-0018: scope matrix and approval allowlist enforcement", () => {
  it("enforces per-route scopes and isolates write:approvals from write:control using shared CRITICAL_OUTBOUND_PREFIXES", async () => {
    // Pure allowlist verification: every ADR-0015 critical prefix + PR push consent + launch_plan requires write:approvals.
    for (const prefix of CRITICAL_OUTBOUND_PREFIXES) {
      expect(isApprovalCardAction({ cardId: `${prefix}id_1`, action: "any_btn" })).toBe(true);
    }
    expect(isApprovalCardAction({ cardId: "notify:report:w1:1", action: "pr_approve" })).toBe(true);
    expect(isApprovalCardAction({ cardId: "notify:report:w1:1", action: "pr_decline" })).toBe(true);
    expect(isApprovalCardAction({ cardId: "any_card", action: "rolesug:sug_1:accept" })).toBe(true);
    expect(isApprovalCardAction({ cardId: "any_card", action: "launch_plan:accept" })).toBe(true);
    expect(isApprovalCardAction({ cardId: "skilloffer:off_1", action: "skill_offer_accept" })).toBe(true);
    expect(isApprovalCardAction({ cardId: "gate:w_1", action: "gate:w_1:accept_as_is" })).toBe(true);
    expect(isApprovalCardAction({ cardId: "race:grp_1", action: "racepick:grp_1:w_1" })).toBe(true);
    expect(isApprovalCardAction({ cardId: "offer:off_2", action: "routine_accept" })).toBe(true);
    expect(isApprovalCardAction({ cardId: "noteask:n_1:1", action: "note_keep" })).toBe(false);
    expect(isApprovalCardAction({ cardId: "notify:attention:w1:1", action: "ask:q_w1_1:0" })).toBe(false);

    const readTok = (await mintTokenViaLedger({ label: "ReadOnly", scopes: ["read:status"] })).token;
    const ctrlTok = (await mintTokenViaLedger({ label: "ControlOnly", scopes: ["write:control"] })).token;
    const apprTok = (await mintTokenViaLedger({ label: "ApprovalOnly", scopes: ["write:approvals"] })).token;
    const convTok = (await mintTokenViaLedger({ label: "ConvOnly", scopes: ["write:conversations"] })).token;

    // Seed a Thread, note card (non-approval), and approval cards (proposalapproval:, prwatchapproval:, roleurgent:, notify:report: pr_approve).
    let threadId = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const t = ledger.threads.create({ title: "Scope Matrix Thread", goal: "verify scopes" });
      threadId = t.threadId;
      const noteId = "n_scope_keep_1";
      const now = Date.now();
      sqlOf(instance)`
        INSERT INTO sh_note (noteId, layer, kind, text, bytes, source, confirmed, pinned, createdAt, lastUsedAt, status)
        VALUES (${noteId}, 'resident', 'preference', 'Keep this memory', 16, 'owner', 1, 0, ${now}, ${now}, 'active')
      `;
      sqlOf(instance)`
        INSERT INTO sh_note_log (ts, op, noteId, text, reason, reportedAt)
        VALUES (${now}, 'suggest_demote', ${noteId}, 'Keep this memory', 'stale_check', ${now})
      `;
      const logId = Number(sqlOf(instance)<{ id: number }>`SELECT last_insert_rowid() AS id`[0]!.id);
      ledger.outbound.enqueue({
        id: `noteask:${noteId}:${logId}`,
        kind: "card",
        to: "owner",
        threadId,
        urgency: "push",
        card: {
          text: "保留这条常驻记忆吗？",
          buttons: [
            { label: "保留", action: "note_keep" },
            { label: "归档", action: "note_archive" },
          ],
        },
      });
      ledger.outbound.enqueue({
        id: "proposalapproval:prop_scope_1",
        kind: "card",
        to: "owner",
        threadId,
        urgency: "push",
        card: {
          text: "批准跨机探针",
          buttons: [
            { label: "批准", action: "proposal:prop_scope_1:approve" },
            { label: "拒绝", action: "proposal:prop_scope_1:decline" },
          ],
        },
      });
      ledger.outbound.enqueue({
        id: "notify:report:w_scope_1:1",
        kind: "card",
        to: "owner",
        threadId,
        urgency: "push",
        card: {
          text: "提交已完成，是否推送创建 PR？",
          buttons: [
            { label: "同意", action: "pr_approve" },
            { label: "先不要", action: "pr_decline" },
          ],
        },
      });
      ledger.outbound.enqueue({
        id: "roleurgent:sug_scope_1:1000",
        kind: "card",
        to: "owner",
        threadId,
        urgency: "push",
        card: {
          text: "岗位建议 launch_plan",
          buttons: [{ label: "批准", action: "rolesug:sug_scope_1:accept" }],
        },
      });
      ledger.outbound.enqueue({
        id: "prwatchapproval:q_pwa_11111111-1111-1111-1111-111111111111",
        kind: "card",
        to: "owner",
        threadId,
        urgency: "push",
        card: {
          text: "确认 PR 跟进",
          buttons: [{ label: "确认", action: "prwatch:q_pwa_11111111-1111-1111-1111-111111111111:confirm" }],
        },
      });
    });
    await waitWhileOutboundPending();

    // Find noteask card id.
    let noteCardId = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const row = sqlOf(instance)<{ id: string }>`SELECT id FROM sh_outbound WHERE id LIKE 'noteask:%'`[0]!;
      noteCardId = row.id;
    });

    // read:status token can read all GET endpoints, blocked on all POST endpoints.
    expect((await apiFetch("/api/v1/status", readTok)).status).toBe(200);
    expect((await apiFetch("/api/v1/machines", readTok)).status).toBe(200);
    expect((await apiFetch("/api/v1/threads", readTok)).status).toBe(200);
    expect((await apiFetch(`/api/v1/threads/${threadId}`, readTok)).status).toBe(200);
    expect((await apiFetch("/api/v1/workers", readTok)).status).toBe(200);
    expect((await apiFetch("/api/v1/events", readTok)).status).toBe(200);
    expect(
      (
        await apiFetch("/api/v1/messages", readTok, {
          method: "POST",
          body: JSON.stringify({ id: "req_read_msg_1", text: "hi" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiFetch(`/api/v1/threads/${threadId}/stop`, readTok, {
          method: "POST",
          body: JSON.stringify({ id: "req_read_stop_1" }),
        })
      ).status,
    ).toBe(403);

    // write:control token CANNOT read status or post messages or approve allowlisted cards, CAN execute note_keep & stop!
    expect((await apiFetch("/api/v1/status", ctrlTok)).status).toBe(403);
    expect(
      (
        await apiFetch("/api/v1/messages", ctrlTok, {
          method: "POST",
          body: JSON.stringify({ id: "req_ctrl_msg_1", text: "nope" }),
        })
      ).status,
    ).toBe(403);

    for (const [cardId, action] of [
      ["proposalapproval:prop_scope_1", "proposal:prop_scope_1:approve"],
      ["notify:report:w_scope_1:1", "pr_approve"],
      ["roleurgent:sug_scope_1:1000", "rolesug:sug_scope_1:accept"],
      ["prwatchapproval:q_pwa_11111111-1111-1111-1111-111111111111", "prwatch:q_pwa_11111111-1111-1111-1111-111111111111:confirm"],
    ]) {
      const denied = await apiFetch("/api/v1/actions", ctrlTok, {
        method: "POST",
        body: JSON.stringify({ id: `req_ctrl_deny_${Math.random().toString(36).slice(2, 10)}`, cardId, action }),
      });
      expect(denied.status, `write:control must be denied on ${cardId} ${action}`).toBe(403);
      expect(await denied.json()).toEqual({ error: "insufficient_scope", requiredScope: "write:approvals" });
    }

    // write:control CAN execute non-approval note_keep card action (and replay is idempotent).
    const noteOk = await apiFetch("/api/v1/actions", ctrlTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_ctrl_note_keep_1", cardId: noteCardId, action: "note_keep" }),
    });
    expect(noteOk.status).toBe(200);
    const noteReplay = await apiFetch("/api/v1/actions", ctrlTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_ctrl_note_keep_1", cardId: noteCardId, action: "note_keep" }),
    });
    expect(noteReplay.status).toBe(200);
    expect(await noteReplay.json()).toMatchObject({ ok: true, id: "req_ctrl_note_keep_1", deduped: true });

    // write:approvals token CANNOT run non-approval note_keep (requires write:control), CAN pass scope gate for approval action.
    const apprDeniedControl = await apiFetch("/api/v1/actions", apprTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_appr_note_1", cardId: noteCardId, action: "note_keep" }),
    });
    expect(apprDeniedControl.status).toBe(403);
    expect(await apprDeniedControl.json()).toEqual({ error: "insufficient_scope", requiredScope: "write:control" });

    // Seed an open proposal so write:approvals actually approves/declines it end-to-end.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      ledger.questions.insert({ qid: "prop_scope_1", threadId, text: "Approve probe?", kind: "steward" });
      sqlOf(instance)`
        INSERT INTO sh_proposal (
          id, threadId, workerId, seq, proposalKey, dedupeKey, kind, targetRepoRef, reason, prompt, status,
          targetDeviceId, targetRepoId, selectedAgent, expiresAt, createdAt
        )
        VALUES (
          'prop_scope_1', ${threadId}, 'w_src', 1, 'k1', 'w_src:k1', 'readonly_probe', 'repo-a', 'inspect', 'check logs', 'pending_owner',
          'dev_1', 'repo_1', 'pi', ${Date.now() + 600_000}, ${Date.now()}
        )
      `;
    });
    const apprOk = await apiFetch("/api/v1/actions", apprTok, {
      method: "POST",
      body: JSON.stringify({
        id: "req_appr_decline_1",
        cardId: "proposalapproval:prop_scope_1",
        action: "proposal:prop_scope_1:decline",
      }),
    });
    expect(apprOk.status).toBe(200);

    // write:conversations CAN create threads & send messages (and SERVER_KEY works everywhere).
    const convThread = await apiFetch("/api/v1/threads", convTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_conv_thread_1", title: "Created via API v1" }),
    });
    expect(convThread.status).toBe(201);
    const convReplay = await apiFetch("/api/v1/threads", convTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_conv_thread_1", title: "Created via API v1" }),
    });
    expect(convReplay.status).toBe(201);
    expect(await convReplay.json()).toMatchObject({ ok: true, deduped: true });
    const convConflict = await apiFetch("/api/v1/threads", convTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_conv_thread_1", title: "Different title" }),
    });
    expect(convConflict.status).toBe(409);

    // SERVER_KEY keeps full access across /api/v1/*.
    expect((await apiFetch("/api/v1/status", ROOT_KEY)).status).toBe(200);
  });
});

describe("ADR-0018: structured reads, zero-secret machines, idempotent mutations, and Tier C warm handoff", () => {
  it("projects status/machines/threads/workers/artifacts accurately and executes idempotent stop & warm Tier C handoff", async () => {
    const dev = await pairDevice("studio-v1");
    const conn = new FakeConnector({
      deviceId: dev.deviceId,
      token: dev.token,
      machineName: "studio-v1",
      repos: [{ repoId: "repo_v1", name: "otto-app" }],
      autorun: false,
    });
    conn.agents = ["claude-code", "codex"];
    await conn.connect();

    // Advertise inPlaceHandoff capability & named account slots (zero credentials/emails in ledger).
    let threadId = "";
    let projectId = "";
    let artifactId = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const proj = ledger.projects.upsert({ slug: "v1-proj", name: "V1 Project", goal: "test" });
      projectId = proj.projectId;
      const th = ledger.threads.create({ title: "V1 Work Thread", goal: "ship v1", projectId });
      threadId = th.threadId;

      // Update machine accounts & capabilities directly in ledger/connector state (include email/identityHash to prove stripping!).
      sqlOf(instance)`
        UPDATE sh_machine
        SET accountsJson = ${JSON.stringify([
          {
            agent: "codex",
            slot: "plus-a",
            managed: true,
            enabled: true,
            authStatus: "authenticated",
            priority: 10,
            email: "owner-secret@example.com",
            identityHash: "sha256_secret_identity_hash",
          },
        ])}
        WHERE deviceId = ${dev.deviceId}
      `;
      ledger.workers.register({
        workerId: "w_v1_run",
        threadId,
        deviceId: dev.deviceId,
        repoId: "repo_v1",
        agent: "claude-code",
        mode: "write",
        cmdId: "cmd_v1_1",
      });
      sqlOf(instance)`
        UPDATE sh_worker
        SET state = 'running', sessionId = 'sess_v1_1', branch = 'otto/v1-feat', worktreeStatus = 'active'
        WHERE workerId = 'w_v1_run'
      `;
      // Record an automatic handoff timeline entry within last 24h for status.autoHandoffsLast24h.
      ledger.timeline.add(threadId, "dispatch", "Auto handoff to codex", {
        auto: true,
        tier: "A",
        handoffReason: "engine_handoff",
        supersededWorkerId: "w_old",
        workerId: "w_v1_run",
        fromAgent: "claude-code",
        agent: "codex",
      });
      // Record an active cooldown.
      ledger.cooldowns.record({
        deviceId: dev.deviceId,
        agent: "claude-code",
        limitedUntil: Date.now() + 30 * 60_000,
        reason: "rate limit",
      });
      const art = ledger.artifacts.store({
        threadId,
        workerId: "w_v1_run",
        kind: "blueprint",
        summary: "V1 Blueprint",
        content: "# Blueprint\nDetails here",
      });
      artifactId = art.artifactId;
    });

    // Reconnect connector with inPlaceHandoff capability advertised in hello.
    conn.close();
    const { ws, reader } = await (async () => {
      const r = await SELF.fetch(`${BASE}/agents/steward/owner?role=connector`, {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${dev.token}` },
      });
      const sock = r.webSocket!;
      sock.accept();
      const mr = new (await import("./helpers.ts")).MessageReader(sock);
      sock.send(
        JSON.stringify({
          ...(conn.helloOverrides()),
          t: "hello",
          id: "hello-v1-cap",
          protocol: { min: 1, max: 1 },
          deviceId: dev.deviceId,
          connEpoch: 2,
          connector: { version: "0.1.0", os: "darwin", arch: "arm64", node: "22.13.0" },
          capabilities: { inPlaceHandoff: true },
          pendingAcks: [],
        }),
      );
      await mr.nextWhere((m) => m.t === "welcome");
      return { ws: sock, reader: mr };
    })();

    const fullTok = (await mintTokenViaLedger({ label: "Full", scopes: ["read:status", "write:control", "write:conversations"] })).token;

    // 1. GET /api/v1/status
    const stRes = await apiFetch("/api/v1/status", fullTok);
    expect(stRes.status).toBe(200);
    const st = (await stRes.json()) as {
      onlineMachines: number;
      totalMachines: number;
      activeWorkers: number;
      activeCooldowns: number;
      autoHandoffsLast24h: number;
      cursor: number;
    };
    expect(st.onlineMachines).toBe(1);
    expect(st.totalMachines).toBe(1);
    expect(st.activeWorkers).toBe(1);
    expect(st.activeCooldowns).toBe(1);
    expect(st.autoHandoffsLast24h).toBe(1);
    expect(st.cursor).toBeGreaterThan(0);

    // 2. GET /api/v1/machines (exposes slot names & states, zero emails/credentials)
    const mRes = await apiFetch("/api/v1/machines", fullTok);
    expect(mRes.status).toBe(200);
    const mBody = (await mRes.json()) as {
      machines: Array<{ deviceId: string; inPlaceHandoff: boolean; accountGroups: Array<{ agent: string; slots: Array<{ slot: string; status: string }> }> }>;
      cooldowns: Array<{ scopeKey: string }>;
    };
    expect(mBody.machines).toHaveLength(1);
    expect(mBody.machines[0]!.inPlaceHandoff).toBe(true);
    expect(JSON.stringify(mBody)).not.toContain("email");
    expect(JSON.stringify(mBody)).not.toContain("owner-secret@example.com");
    expect(JSON.stringify(mBody)).not.toContain("identityHash");
    expect(JSON.stringify(mBody)).not.toContain("sha256_secret_identity_hash");
    expect(mBody.cooldowns).toHaveLength(1);

    // 3. GET /api/v1/threads?project=v1-proj and GET /api/v1/threads/:id and /workers and /artifacts/:id
    const thList = (await (await apiFetch("/api/v1/threads?project=v1-proj", fullTok)).json()) as {
      threads: Array<{ threadId: string; projectSlug: string | null }>;
    };
    expect(thList.threads).toHaveLength(1);
    expect(thList.threads[0]!.threadId).toBe(threadId);
    expect(thList.threads[0]!.projectSlug).toBe("v1-proj");

    const thDetail = (await (await apiFetch(`/api/v1/threads/${threadId}`, fullTok)).json()) as {
      thread: { threadId: string };
      workers: Array<{ workerId: string }>;
      artifacts: Array<{ artifactId: string }>;
    };
    expect(thDetail.workers.map((w) => w.workerId)).toContain("w_v1_run");
    expect(thDetail.artifacts.map((a) => a.artifactId)).toContain(artifactId);

    const wList = (await (await apiFetch(`/api/v1/workers?threadId=${threadId}&activeOnly=1`, fullTok)).json()) as {
      workers: Array<{ workerId: string }>;
    };
    expect(wList.workers.map((w) => w.workerId)).toEqual(["w_v1_run"]);

    const artRes = await apiFetch(`/api/v1/artifacts/${artifactId}`, fullTok);
    expect(artRes.status).toBe(200);
    expect(((await artRes.json()) as { artifact: { content: string } }).artifact.content).toContain("# Blueprint");

    // 4. POST /api/v1/workers/:id/handoff (warm Tier C handoff over API counts as explicit owner request, idempotent!)
    const handoffRes = await apiFetch("/api/v1/workers/w_v1_run/handoff", fullTok, {
      method: "POST",
      body: JSON.stringify({
        id: "req_v1_warm_handoff_1",
        targetAgent: "codex",
        warm: true,
        instruction: "Finish tests",
      }),
    });
    expect(handoffRes.status).toBe(200);
    const handoffData = (await handoffRes.json()) as {
      ok: boolean;
      workerId: string;
      agent: string;
      handoffCase: string;
      handoffReason: string;
    };
    expect(handoffData.ok).toBe(true);
    expect(handoffData.agent).toBe("codex");
    expect(handoffData.handoffCase).toBe("warm");
    expect(handoffData.handoffReason).toBe("engine_handoff");

    // Idempotent replay returns same successor workerId; conflicting payload returns 409 id_conflict.
    const handoffReplay = await apiFetch("/api/v1/workers/w_v1_run/handoff", fullTok, {
      method: "POST",
      body: JSON.stringify({
        id: "req_v1_warm_handoff_1",
        targetAgent: "codex",
        warm: true,
        instruction: "Finish tests",
      }),
    });
    expect(handoffReplay.status).toBe(200);
    expect(await handoffReplay.json()).toMatchObject({ ok: true, workerId: handoffData.workerId, deduped: true });

    const handoffConflict = await apiFetch("/api/v1/workers/w_v1_run/handoff", fullTok, {
      method: "POST",
      body: JSON.stringify({
        id: "req_v1_warm_handoff_1",
        targetAgent: "codex",
        warm: true,
        instruction: "Different hint",
      }),
    });
    expect(handoffConflict.status).toBe(409);

    // 5. Idempotent worker stop, thread stop, turn stop, and message submission.
    const stopW = await apiFetch(`/api/v1/workers/${handoffData.workerId}/stop`, fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_wstop_1" }),
    });
    expect(stopW.status).toBe(200);
    const stopWConflict = await apiFetch(`/api/v1/workers/w_v1_run/stop`, fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_wstop_1" }),
    });
    expect(stopWConflict.status).toBe(409);

    // Empty flags on thread stop returns 400 (fail-closed, no silent no-op).
    expect(
      (
        await apiFetch(`/api/v1/threads/${threadId}/stop`, fullTok, {
          method: "POST",
          body: JSON.stringify({ id: "req_v1_tstop_empty" }),
        })
      ).status,
    ).toBe(400);

    const stopT = await apiFetch(`/api/v1/threads/${threadId}/stop`, fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_tstop_1", cancelFollowups: true }),
    });
    expect(stopT.status).toBe(200);

    // POST /api/v1/threads creation + replay after pinned repo is removed still replays 201 deduped.
    const createThreadRes = await apiFetch("/api/v1/threads", fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_cthread_1", title: "API Created", goal: "g", pinnedRepoId: "repo_v1" }),
    });
    expect(createThreadRes.status).toBe(201);
    const createdThreadBody = (await createThreadRes.json()) as { thread: { threadId: string } };
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      sqlOf(instance)`DELETE FROM sh_repo WHERE repoId = 'repo_v1'`;
    });
    const replayThreadRes = await apiFetch("/api/v1/threads", fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_cthread_1", title: "API Created", goal: "g", pinnedRepoId: "repo_v1" }),
    });
    expect(replayThreadRes.status).toBe(201);
    expect(await replayThreadRes.json()).toMatchObject({
      deduped: true,
      thread: { threadId: createdThreadBody.thread.threadId },
    });

    const stopTurnRes = await apiFetch("/api/v1/turn/stop", fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_turnstop_1", threadId }),
    });
    expect(stopTurnRes.status).toBe(200);

    // M2: non-root tokens cannot invoke `/add-machine` or `/login` via `/api/v1/messages`, and
    // `/stop` requires `write:control`. All `/api/v1/messages` responses carry `cache-control: no-store`.
    const convOnlyTok = (await mintTokenViaLedger({ label: "ConvOnlyMsg", scopes: ["write:conversations"] })).token;
    const addMachineDenied = await apiFetch("/api/v1/messages", fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_cmd_addm_1", text: "/add-machine" }),
    });
    expect(addMachineDenied.status).toBe(403);
    expect(addMachineDenied.headers.get("cache-control")).toBe("no-store");
    expect(await addMachineDenied.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "root_key" });

    const loginCmdDenied = await apiFetch("/api/v1/messages", fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_cmd_login_1", text: "/login" }),
    });
    expect(loginCmdDenied.status).toBe(403);

    const stopCmdDenied = await apiFetch("/api/v1/messages", convOnlyTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_cmd_stop_1", text: "/stop" }),
    });
    expect(stopCmdDenied.status).toBe(403);
    expect(await stopCmdDenied.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "write:control" });

    // POST /api/v1/messages requires explicit client `id` and is idempotent on it.
    expect(
      (await apiFetch("/api/v1/messages", fullTok, { method: "POST", body: JSON.stringify({ text: "missing id" }) })).status,
    ).toBe(400);
    await scriptModel(fauxAssistantMessage([fauxText("Acknowledged via v1.")]));
    const msg1 = await apiFetch("/api/v1/messages", fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_msg_001", text: "Hello from v1", threadId }),
    });
    expect(msg1.status).toBe(200);
    expect(msg1.headers.get("cache-control")).toBe("no-store");
    const msgReplay = await apiFetch("/api/v1/messages", fullTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_v1_msg_001", text: "Hello from v1", threadId }),
    });
    expect(msgReplay.status).toBe(200);
    expect(await msgReplay.json()).toMatchObject({ id: "req_v1_msg_001", deduped: true });

    ws.close();
    void reader;
  });
});

describe("ADR-0018: append-only event feed (4 choke points), redaction, privacy filtering, 410 expiry, and bounded SSE", () => {
  it("records all 4 choke points, redacts wl1.t/wl1.r/secrets/JSON safely, enforces privacy & credential fence, and handles partial + full-table prune 410", async () => {
    const readOnlyTok = (await mintTokenViaLedger({ label: "ReadOnly", scopes: ["read:status"] })).token;
    const convReadTok = (await mintTokenViaLedger({ label: "ReadAndConv", scopes: ["read:status", "write:conversations"] })).token;

    const loginLink = await mintLoginLink();
    expect(loginLink).toContain("/link/wl1.");
    const threadLoginLink = `${BASE}/link/wl1.t/t_secret_thread.1798000000000.${"a".repeat(32)}.${"b".repeat(64)}?next=/app#sec`;
    const roleLoginLink = `${BASE}/link/wl1.r/role_secret.1798000000000.${"c".repeat(32)}.${"d".repeat(64)}`;

    let rollbackListenerFired = false;
    let legacyArtId = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const sql = sqlOf(instance);
      const t = ledger.threads.create({ title: "Feed Thread", goal: "events" });
      ledger.workers.register({
        workerId: "w_ev_1",
        threadId: t.threadId,
        deviceId: "dev_ev_1",
        repoId: "repo_ev_1",
        agent: "codex",
        mode: "write",
        cmdId: "cmd_ev_1",
      });

      // S3: rolled-back transaction must NOT notify SSE listeners.
      const unsub = ledger.apiEvents.subscribe(() => {
        rollbackListenerFired = true;
      });
      expect(() =>
        ledger.tx(() => {
          ledger.apiEvents.append({ kind: "timeline.note", summary: "should rollback" });
          throw new Error("force rollback");
        }),
      ).toThrow("force rollback");
      unsub();

      // Choke point 1: timeline.add (with secret, wl1.t/wl1.r links, JSON Bearer, and url+worker@slot).
      ledger.timeline.add(
        t.threadId,
        "note",
        `Open ${loginLink} and ${threadLoginLink} and ${roleLoginLink} with key sk-ant-secretvalue12345678901234`,
        {
          workerId: "w_ev_1",
          url: "https://example.com",
          nested: { worker: "codex@plus-a" },
          Authorization: "Bearer supersecretbearer1234567890",
        },
      );

      // Choke point 2: ledger-events.ts worker state change (`started`) with skewed old connector clock
      // (M9: sh_api_event.ts must use DO local clock, keeping eventTs in data so 14d prune won't punch holes).
      sql`INSERT OR IGNORE INTO worker_ack (workerId, upTo, processedUpTo) VALUES ('w_ev_1', 1, 0)`;
      const skewedOldEventTs = Date.now() - 30 * 86_400_000;
      sql`
        INSERT INTO event_inbox (workerId, seq, payload, receivedAt)
        VALUES ('w_ev_1', 1, ${JSON.stringify({ type: "started", workerId: "w_ev_1", seq: 1, ts: skewedOldEventTs, sessionId: "s1", branch: "otto/ev" })}, ${Date.now()})
      `;
      ledger.applyPendingEvents();

      // Choke point 3: cooldown upsert
      ledger.cooldowns.record({
        deviceId: "dev_ev_1",
        agent: "codex",
        limitedUntil: Date.now() + 600_000,
        workerId: "w_ev_1",
      });

      // Choke point 4: outbound settlement
      // (a) public status card (`kind: "card"`) -> isPrivate: false (visible to read:status, thread link redacted)
      ledger.outbound.enqueue({
        id: "notify:report:w_ev_1:1",
        kind: "card",
        to: "owner",
        threadId: t.threadId,
        urgency: "push",
        card: { text: `Status report done — 详情：${threadLoginLink}` },
      });
      // (b) conversational reply (`kind: "text"`, `reply:*`) -> isPrivate: true (hidden from read:status, visible to write:conversations)
      ledger.outbound.enqueue({
        id: "reply:op_conv_1",
        kind: "text",
        to: "owner",
        threadId: t.threadId,
        urgency: "push",
        text: "Private conversational reply body",
      });
      // (c) credential row (`private: true`, e.g. `/add-machine`) -> NEVER projected into sh_api_event!
      ledger.outbound.enqueue({
        id: "out_cred_1",
        kind: "text",
        to: "owner",
        threadId: t.threadId,
        urgency: "push",
        text: "npx @isaac2ingrid/otto connect https://example.com PAIRING-SECRET-999",
        private: true,
      });

      // S4: pre-existing raw SQL artifact containing unredacted thread link & key -> redacted on GET /api/v1/artifacts/:id.
      legacyArtId = "art_legacy_unredacted";
      sql`
        INSERT INTO sh_artifact (artifactId, threadId, workerId, kind, summary, filesJson, metadataJson, content, byteLength, sha256, createdAt)
        VALUES (
          ${legacyArtId}, ${t.threadId}, 'w_ev_1', 'blueprint',
          ${`Legacy summary ${threadLoginLink}`}, '[]',
          ${JSON.stringify({ url: roleLoginLink })},
          ${`Legacy body sk-ant-legacysecret12345678901234 ${threadLoginLink}`},
          64, 'deadbeef', ${Date.now()}
        )
      `;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(rollbackListenerFired).toBe(false);
    await waitWhileOutboundPending();

    // S4: GET /api/v1/artifacts/:id redacts pre-existing rows on read.
    const legacyArtRes = await apiFetch(`/api/v1/artifacts/${legacyArtId}`, readOnlyTok);
    expect(legacyArtRes.status).toBe(200);
    const legacyArtStr = JSON.stringify(await legacyArtRes.json());
    expect(legacyArtStr).not.toContain("t_secret_thread");
    expect(legacyArtStr).not.toContain("role_secret");
    expect(legacyArtStr).not.toContain("sk-ant-legacysecret12345678901234");

    // Poll with read:status + write:conversations -> sees all 4 choke points + conversational reply,
    // NEVER sees credential row (`PAIRING-SECRET-999`), NEVER sees unredacted wl1.t / wl1.r / Bearer!
    const allRes = await apiFetch("/api/v1/events?after=0&limit=100", convReadTok);
    expect(allRes.status).toBe(200);
    expect(allRes.headers.get("x-otto-poll-interval-ms")).toBe("15000");
    const allData = (await allRes.json()) as {
      events: Array<{ seq: number; kind: string; isPrivate: boolean; summary: string; data: Record<string, unknown> }>;
      nextCursor: number;
      hasMore: boolean;
    };
    const kinds = new Set(allData.events.map((e) => e.kind));
    expect(kinds.has("timeline.note")).toBe(true);
    expect(kinds.has("worker.state_changed")).toBe(true);
    expect(kinds.has("cooldown.upserted")).toBe(true);
    expect(kinds.has("outbound.sent")).toBe(true);
    expect(allData.events.some((e) => e.isPrivate && e.summary.includes("Private conversational reply body"))).toBe(true);

    // M5: verify structured JSON fields (`url` + `nested.worker` with `@`) were NOT corrupted by redaction!
    const noteEv = allData.events.find((e) => e.kind === "timeline.note" && e.data.url === "https://example.com");
    expect(noteEv).toBeDefined();
    expect((noteEv!.data.nested as { worker: string }).worker).toBe("codex@plus-a");
    expect(noteEv!.data.Authorization).toBe("[REDACTED]");

    // M1 + M3 + M5: zero raw secrets, zero wl1.t/wl1.r HMACs, zero credential rows anywhere in event feed!
    const serialized = JSON.stringify(allData.events);
    expect(serialized).not.toContain("/link/wl1.");
    expect(serialized).not.toContain("t_secret_thread");
    expect(serialized).not.toContain("role_secret");
    expect(serialized).not.toContain("b".repeat(64));
    expect(serialized).not.toContain("sk-ant-secretvalue12345678901234");
    expect(serialized).not.toContain("supersecretbearer1234567890");
    expect(serialized).not.toContain("PAIRING-SECRET-999");
    expect(serialized).toContain("[REDACTED_API_KEY]");

    // M3 Privacy check: read:status-only token sees status card, NEVER sees conversational reply (`isPrivate: true`).
    const pubRes = await apiFetch("/api/v1/events?after=0&limit=100", readOnlyTok);
    expect(pubRes.status).toBe(200);
    const pubData = (await pubRes.json()) as {
      events: Array<{ seq: number; isPrivate: boolean; summary: string }>;
      nextCursor: number;
    };
    expect(pubData.events.every((e) => !e.isPrivate)).toBe(true);
    expect(JSON.stringify(pubData.events)).toContain("Status report done");
    expect(JSON.stringify(pubData.events)).not.toContain("Private conversational reply body");
    expect(pubData.nextCursor).toBe(allData.nextCursor);

    // M8: cursor ahead of headSeq (`after > headSeq`, e.g. after DB reset) returns 410 cursor_expired!
    const aheadRes = await apiFetch(`/api/v1/events?after=${allData.nextCursor + 50}&limit=10`, readOnlyTok);
    expect(aheadRes.status).toBe(410);
    expect(await aheadRes.json()).toMatchObject({ error: "cursor_expired", cursor: allData.nextCursor });

    // M9: immediate prune must NOT delete the skewed-clock connector worker.state_changed row!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      expect(ledger.retention.prune().apiEvents).toBe(0);
    });

    // Cursor pagination (`limit=2`) walks cleanly without duplicates or gaps.
    const p1 = (await (await apiFetch("/api/v1/events?after=0&limit=2", readOnlyTok)).json()) as {
      events: Array<{ seq: number }>;
      nextCursor: number;
      hasMore: boolean;
    };
    expect(p1.events).toHaveLength(2);
    expect(p1.hasMore).toBe(true);
    const p2 = (await (await apiFetch(`/api/v1/events?after=${p1.nextCursor}&limit=2`, readOnlyTok)).json()) as {
      events: Array<{ seq: number }>;
      nextCursor: number;
      hasMore: boolean;
    };
    expect(p2.events.length).toBeGreaterThan(0);
    expect(p2.events[0]!.seq).toBeGreaterThan(p1.events[1]!.seq);

    // 14-day retention prune (partial): polling with an older cursor returns 410 cursor_expired + head cursor!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = sqlOf(instance);
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const oldTs = Date.now() - 15 * 86_400_000;
      sql`UPDATE sh_api_event SET ts = ${oldTs} WHERE seq <= 2`;
      const dry = ledger.retention.prune({ dryRun: true });
      expect(dry.apiEvents).toBe(2);
      const pruned = ledger.retention.prune();
      expect(pruned.apiEvents).toBe(2);
    });

    const expiredRes = await apiFetch("/api/v1/events?after=1&limit=10", readOnlyTok);
    expect(expiredRes.status).toBe(410);
    const expiredBody = (await expiredRes.json()) as { error: string; cursor: number; oldestSeq: number };
    expect(expiredBody.error).toBe("cursor_expired");
    expect(expiredBody.cursor).toBe(allData.nextCursor);
    expect(expiredBody.oldestSeq).toBeGreaterThanOrEqual(3);

    // U1: FULL-TABLE PRUNE (table becomes 100% empty) — verify sqlite_sequence headCursor works on BOTH workerd & Node!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = sqlOf(instance);
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const oldTs = Date.now() - 15 * 86_400_000;
      sql`UPDATE sh_api_event SET ts = ${oldTs}`;
      ledger.retention.prune();
      expect(sql<{ n: number }>`SELECT COUNT(*) AS n FROM sh_api_event`[0]!.n).toBe(0);
    });
    const fullPruneExpired = await apiFetch("/api/v1/events?after=0&limit=10", readOnlyTok);
    expect(fullPruneExpired.status).toBe(410);
    expect(await fullPruneExpired.json()).toEqual({
      error: "cursor_expired",
      cursor: allData.nextCursor,
      oldestSeq: null,
    });
    const fullPruneAtHead = await apiFetch(`/api/v1/events?after=${allData.nextCursor}&limit=10`, readOnlyTok);
    expect(fullPruneAtHead.status).toBe(200);
    expect(await fullPruneAtHead.json()).toMatchObject({
      events: [],
      nextCursor: allData.nextCursor,
      hasMore: false,
    });
  });

  it("streams bounded SSE with Last-Event-ID precedence over ?after=, initial & stream_end id frames, live push, 410 expiry, and TTL close", async () => {
    const readTok = (await mintTokenViaLedger({ label: "SseReader", scopes: ["read:status"] })).token;

    // Seed 3 initial events.
    let seq1 = 0;
    let seq2 = 0;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      seq1 = ledger.apiEvents.append({ kind: "timeline.note", summary: "first event" })!;
      seq2 = ledger.apiEvents.append({ kind: "timeline.note", summary: "second event" })!;
      ledger.apiEvents.append({ kind: "outbound.sent", summary: "hidden private", isPrivate: true });
    });

    // Configure bounded TTL; read initial frames before pushing live event (no blind sleep race!).
    await ownerStub().setApiV1SseOptionsForTest({ ttlMs: 300, keepaliveMs: 80 });

    // M7: pass BOTH `?after=0` AND `Last-Event-ID: seq1` -> MUST resume from `seq1` (NOT `0`).
    const sseRes = await apiFetch("/api/v1/events?after=0", readTok, {
      headers: {
        accept: "text/event-stream",
        "last-event-id": String(seq1),
      },
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let rawStream = "";
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    rawStream += decoder.decode(firstChunk.value, { stream: true });

    // Push a live event deterministically after stream is confirmed open!
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      ledger.apiEvents.append({ kind: "timeline.note", summary: "live third event" });
    });
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      rawStream += decoder.decode(value, { stream: true });
    }
    rawStream += decoder.decode();

    expect(rawStream).toContain("retry: 3000");
    expect(rawStream).toContain(`id: ${seq1}`);
    expect(rawStream).not.toContain("first event");
    expect(rawStream).toContain(`id: ${seq2}`);
    expect(rawStream).toContain("second event");
    expect(rawStream).toContain("live third event");
    expect(rawStream).not.toContain("hidden private");
    expect(rawStream).toMatch(/id: \d+\nretry: 3000\nevent: stream_end/);
    expect(rawStream).toContain('"reason":"ttl"');

    // Active SSE stream counter returned cleanly to 0 after TTL close.
    expect(await ownerStub().activeApiV1SseStreamCountForTest()).toBe(0);

    // Expired Last-Event-ID returns HTTP 410 before opening SSE stream.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = sqlOf(instance);
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      sql`UPDATE sh_api_event SET ts = ${Date.now() - 15 * 86_400_000} WHERE seq <= ${seq2}`;
      ledger.retention.prune();
    });
    const expiredSse = await apiFetch("/api/v1/events", readTok, {
      headers: { accept: "text/event-stream", "last-event-id": "0" },
    });
    expect(expiredSse.status).toBe(410);
    expect(await expiredSse.json()).toMatchObject({ error: "cursor_expired" });
  });

  it("enforces expanded approval allowlist (skilloffer/gate/race/offer/ask+deferred/ask_user/cardMsgId alias)", async () => {
    const ctrlTok = (await mintTokenViaLedger({ label: "CtrlOnlyCheck", scopes: ["write:control"] })).token;
    const convTok = (await mintTokenViaLedger({ label: "ConvOnlyCheck", scopes: ["write:conversations"] })).token;

    let providerAlias = "";
    let deferredQid = "";
    let plainQid = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const t = ledger.threads.create({ title: "Approval Fence Thread", goal: "g" });
      ledger.outbound.enqueue({
        id: "proposalapproval:prop_alias_1",
        kind: "card",
        to: "owner",
        threadId: t.threadId,
        urgency: "push",
        card: { text: "Approve", buttons: [{ label: "OK", action: "proposal:prop_alias_1:approve" }] },
      });
      // Seed open questions: one with deferredActionJson, one plain ask_user.
      deferredQid = "q_deferred_v1";
      plainQid = "q_plain_v1";
      sqlOf(instance)`
        INSERT INTO sh_question (qid, threadId, workerId, kind, text, options, candidates, status, askedAt, deferredActionJson, deferredExpiresAt)
        VALUES (${deferredQid}, ${t.threadId}, NULL, 'steward', 'Pick thread', '["A"]', '[]', 'open', ${Date.now()}, '{"kind":"start_worker"}', ${Date.now() + 60_000})
      `;
      sqlOf(instance)`
        INSERT INTO sh_question (qid, threadId, workerId, kind, text, options, candidates, status, askedAt)
        VALUES (${plainQid}, ${t.threadId}, NULL, 'steward', 'Choose style', '["Fast"]', '[]', 'open', ${Date.now()})
      `;
    });
    await waitWhileOutboundPending();
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      providerAlias =
        sqlOf(instance)<{ providerMsgId: string }>`SELECT providerMsgId FROM sh_outbound WHERE id = 'proposalapproval:prop_alias_1'`[0]!
          .providerMsgId;
    });

    // `write:control` rejected with 403 write:approvals on skilloffer, gate, race, offer, providerMsgId alias, and deferred ask:
    for (const [idx, payload] of [
      { cardId: "skilloffer:off_1", action: "skill_offer_accept" },
      { cardId: "gate:w_gate_1", action: "gate:w_gate_1:accept_as_is" },
      { cardId: "race:grp_1", action: "racepick:grp_1:w_1" },
      { cardId: "offer:off_2", action: "routine_accept" },
      { cardMsgId: providerAlias, action: "custom_alias_bypass" },
      { cardId: "notify:ask:1", action: `ask:${deferredQid}:0` },
    ].entries()) {
      const r = await apiFetch("/api/v1/actions", ctrlTok, {
        method: "POST",
        body: JSON.stringify({ id: `req_fence_appr_${idx}`, ...payload }),
      });
      expect(r.status, JSON.stringify(payload)).toBe(403);
      expect(await r.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "write:approvals" });
    }

    // `write:control` rejected with 403 write:conversations on plain `ask:` and on non-approval action with free-text `note`:
    const plainAskDenied = await apiFetch("/api/v1/actions", ctrlTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_fence_plain_ask", cardId: "notify:ask:2", action: `ask:${plainQid}:0` }),
    });
    expect(plainAskDenied.status).toBe(403);
    expect(await plainAskDenied.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "write:conversations" });

    const noteDenied = await apiFetch("/api/v1/actions", ctrlTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_fence_note", cardId: "noteask:n1:1", action: "note_keep", note: "Injected text" }),
    });
    expect(noteDenied.status).toBe(403);
    expect(await noteDenied.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "write:conversations" });

    // `write:conversations` cannot approve deferred `ask:` (still requires `write:approvals`).
    const convDeferredDenied = await apiFetch("/api/v1/actions", convTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_fence_conv_def", cardId: "notify:ask:1", action: `ask:${deferredQid}:0` }),
    });
    expect(convDeferredDenied.status).toBe(403);
    expect(await convDeferredDenied.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "write:approvals" });
  });

  it("closes active SSE streams immediately on token revocation (M6), skips api_v1/handoff keys in web input recovery (M7), hides private prompts from read:status (S10), and exposes hasMore (D1)", async () => {
    const { token: sseTok, tokenId: sseTokenId } = await mintTokenViaLedger({
      label: "RevokeSSE",
      scopes: ["read:status"],
    });
    const convTok = (await mintTokenViaLedger({
      label: "ReadConv",
      scopes: ["read:status", "write:conversations"],
    })).token;

    let threadId = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const t1 = ledger.threads.create({ title: "Privacy Thread 1", goal: "g1" });
      ledger.threads.create({ title: "Privacy Thread 2", goal: "g2" });
      threadId = t1.threadId;
      ledger.timeline.add(threadId, "user_instruction", "Private user prompt: secret roadmap", {
        sourceId: "om_priv_1",
      });
      ledger.timeline.add(threadId, "note", "Public build milestone", null);
      // Seed pending sh_web_request rows with api_v1: and worker:handoff: prefixes to verify M7 recovery ignores them.
      const sql = sqlOf(instance);
      sql`INSERT INTO sh_web_request (id, payload, status, createdAt)
          VALUES ('api_v1:req_skip_1', '{"text":"do not replay"}', 'pending', ${Date.now()}),
                 ('worker:handoff:req_skip_2', '{}', 'pending', ${Date.now()})`;
    });

    // S10: read:status hides user_instruction from GET /api/v1/threads/:id; write:conversations sees it.
    const readThread = (await (await apiFetch(`/api/v1/threads/${threadId}`, sseTok)).json()) as {
      timeline: Array<{ kind: string; text: string }>;
    };
    expect(readThread.timeline.some((e) => e.kind === "user_instruction")).toBe(false);
    expect(readThread.timeline.some((e) => e.text === "Public build milestone")).toBe(true);

    const convThread = (await (await apiFetch(`/api/v1/threads/${threadId}`, convTok)).json()) as {
      timeline: Array<{ kind: string; summary: string }>;
    };
    expect(convThread.timeline.some((e) => e.kind === "user_instruction")).toBe(true);

    // D1: hasMore pagination flag on /api/v1/threads.
    const page1 = (await (await apiFetch("/api/v1/threads?limit=1", sseTok)).json()) as {
      threads: unknown[];
      hasMore: boolean;
    };
    expect(page1.threads).toHaveLength(1);
    expect(page1.hasMore).toBe(true);

    // M7: recoverWorkspaceInputs skips api_v1: and worker:handoff: rows (never converts them to web messages).
    await runInDurableObject(ownerStub(), async (instance: Steward) => {
      const beforeInbound = sqlOf(instance)<{ c: number }>`SELECT COUNT(*) AS c FROM sh_inbound`[0]!.c;
      await (instance as unknown as { recoverWorkspaceInputs: () => Promise<void> }).recoverWorkspaceInputs();
      const afterInbound = sqlOf(instance)<{ c: number }>`SELECT COUNT(*) AS c FROM sh_inbound`[0]!.c;
      expect(afterInbound).toBe(beforeInbound);
    });

    // M6: revoking a token immediately closes any open SSE stream owned by that token!
    const fresh = await passwordLogin();
    const sseRes = await SELF.fetch(`${BASE}/api/v1/events`, {
      headers: { authorization: `Bearer ${sseTok}`, accept: "text/event-stream" },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    const revokeRes = await SELF.fetch(`${BASE}/app/api/settings/api-tokens`, {
      method: "POST",
      headers: { cookie: fresh.cookie, origin: BASE, "content-type": "application/json", "x-csrf-token": fresh.csrf },
      body: JSON.stringify({ action: "revoke", tokenId: sseTokenId }),
    });
    expect(revokeRes.status).toBe(200);

    let tail = "";
    for (let i = 0; i < 6; i++) {
      const next = await reader.read();
      if (next.value) tail += decoder.decode(next.value, { stream: true });
      if (next.done) break;
    }
    expect(tail).toContain("event: stream_end");
    expect(tail).toContain('"reason":"revoked"');
  });

  it("enforces MF-7 scope boundaries (asknew:, expired deferred ask:, note on approvals) and MF-8 SSE backpressure page caching", async () => {
    const apprTok = (await mintTokenViaLedger({ label: "ApprOnly", scopes: ["write:approvals"] })).token;
    const convTok = (await mintTokenViaLedger({ label: "ConvOnly", scopes: ["write:conversations"] })).token;
    const readTok = (await mintTokenViaLedger({ label: "ReadSSE", scopes: ["read:status"] })).token;

    let liveDefQid = "";
    let expiredDefQid = "";
    let threadId = "";
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      const t = ledger.threads.create({ title: "MF7/MF8 Thread", goal: "scope & sse" });
      threadId = t.threadId;
      liveDefQid = "q_mf7_live";
      expiredDefQid = "q_mf7_expired";
      const now = Date.now();
      sqlOf(instance)`
        INSERT INTO sh_question (qid, threadId, workerId, kind, text, options, candidates, status, askedAt, deferredActionJson, deferredExpiresAt)
        VALUES
          (${liveDefQid}, ${threadId}, NULL, 'steward', 'Live deferred', '["A"]', '[]', 'open', ${now}, '{"kind":"start_worker"}', ${now + 60_000}),
          (${expiredDefQid}, ${threadId}, NULL, 'steward', 'Expired deferred', '["A"]', '[]', 'open', ${now - 120_000}, '{"kind":"start_worker"}', ${now - 60_000})
      `;
      // Seed 120 private timeline rows after 2 public notes to verify SQL-pushed private filtering.
      ledger.timeline.add(threadId, "note", "Public earliest milestone", null);
      for (let i = 0; i < 110; i++) {
        ledger.timeline.add(threadId, i % 2 === 0 ? "user_instruction" : "question", `Private entry ${i}`, null);
      }
      ledger.timeline.add(threadId, "note", "Public latest milestone", null);
    });

    // MF-7a: `asknew:` always requires `write:conversations`, even on a question with live deferredActionJson.
    const askNewDenied = await apiFetch("/api/v1/actions", apprTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_mf7_asknew", cardId: "notify:ask:live", action: `asknew:${liveDefQid}` }),
    });
    expect(askNewDenied.status).toBe(403);
    expect(await askNewDenied.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "write:conversations" });

    // MF-7b: expired deferred `ask:` falls back to conversation turn and requires `write:conversations`.
    const expiredAskDenied = await apiFetch("/api/v1/actions", apprTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_mf7_expired", cardId: "notify:ask:exp", action: `ask:${expiredDefQid}:0` }),
    });
    expect(expiredAskDenied.status).toBe(403);
    expect(await expiredAskDenied.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "write:conversations" });

    // MF-7c: `note` on a non-worker-report approval card (e.g. proposal or deferred routing ask) requires `write:conversations`.
    const noteOnApprDenied = await apiFetch("/api/v1/actions", apprTok, {
      method: "POST",
      body: JSON.stringify({
        id: "req_mf7_note_appr",
        cardId: "notify:ask:live",
        action: `ask:${liveDefQid}:0`,
        note: "sneaky prompt text",
      }),
    });
    expect(noteOnApprDenied.status).toBe(403);
    expect(await noteOnApprDenied.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "write:conversations" });

    // Sanity: `write:conversations` still cannot execute live deferred `ask:`.
    const convLiveDefDenied = await apiFetch("/api/v1/actions", convTok, {
      method: "POST",
      body: JSON.stringify({ id: "req_mf7_conv_live", cardId: "notify:ask:live", action: `ask:${liveDefQid}:0` }),
    });
    expect(convLiveDefDenied.status).toBe(403);
    expect(await convLiveDefDenied.json()).toMatchObject({ error: "insufficient_scope", requiredScope: "write:approvals" });

    // SQL-pushed private timeline filtering: 110 newer private rows must NOT crowd out public notes before LIMIT 100.
    const pubThread = (await (await apiFetch(`/api/v1/threads/${threadId}`, readTok)).json()) as {
      timeline: Array<{ kind: string; text: string }>;
    };
    expect(pubThread.timeline.some((e) => e.text === "Public earliest milestone")).toBe(true);
    expect(pubThread.timeline.some((e) => e.text === "Public latest milestone")).toBe(true);
    expect(pubThread.timeline.some((e) => e.kind === "user_instruction" || e.kind === "question")).toBe(false);

    // MF-8: Under >64 KiB backpressure, SSE drains its cached 100-row batch across multiple pull()s
    // without re-querying SQLite on every pull, AND does not miss live events appended during pause.
    let baseCursor = 0;
    let queryCount = 0;
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const ledger = (instance as unknown as { ledger: Ledger }).ledger;
      baseCursor = ledger.apiEvents.headSeq();
      const bigPad = "X".repeat(3_500);
      for (let i = 0; i < 45; i++) {
        ledger.apiEvents.append({
          kind: "test.backpressure",
          threadId,
          summary: `bp-${i}-${bigPad}`,
          data: { idx: i },
        });
      }
      const origQuery = ledger.apiEvents.query.bind(ledger.apiEvents);
      (ledger.apiEvents as unknown as { query: typeof origQuery }).query = (opts) => {
        if (opts.checkExpiry === false) queryCount += 1;
        return origQuery(opts);
      };
    });

    const sseRes = await SELF.fetch(`${BASE}/api/v1/events?after=${baseCursor}`, {
      headers: { authorization: `Bearer ${readTok}`, accept: "text/event-stream" },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    let liveInjected = false;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.value) collected += decoder.decode(chunk.value, { stream: true });
      if (!liveInjected && collected.includes("bp-0-")) {
        liveInjected = true;
        await runInDurableObject(ownerStub(), (instance: Steward) => {
          const ledger = (instance as unknown as { ledger: Ledger }).ledger;
          ledger.apiEvents.append({
            kind: "test.backpressure_live",
            threadId,
            summary: "live-during-backpressure",
            data: { live: true },
          });
        });
      }
      if (collected.includes("bp-44-") && collected.includes("live-during-backpressure")) break;
      if (chunk.done) break;
    }
    await reader.cancel();
    expect(collected).toContain("bp-44-");
    expect(collected).toContain("live-during-backpressure");
    // 45 events (~160 KiB > 64 KiB HWM) + 1 live event should query SQLite at most a few times, NEVER 45+ times.
    expect(queryCount).toBeLessThanOrEqual(4);
  });
});
