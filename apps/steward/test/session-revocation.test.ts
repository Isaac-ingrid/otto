import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, resetLedgerState, webLogin } from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

const ORIGIN = "https://example.com";

async function csrfFor(cookie: string): Promise<string> {
  const ws = await SELF.fetch(`${ORIGIN}/app/api/workspace`, { headers: { cookie } });
  expect(ws.status).toBe(200);
  const body = (await ws.json()) as { csrf: string };
  return body.csrf;
}

describe("session revocation", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("F2: lists opaque active sessions, revokes single & other sessions, and emits durable security alerts on passkey removal", async () => {
    await ownerStub().configureBrowserPasswordForTests("strong-pass-123456");

    // Session A via password (strong recent auth)
    const loginA = await SELF.fetch(`${ORIGIN}/auth/password`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ password: "strong-pass-123456" }),
    });
    expect(loginA.status).toBe(200);
    const cookieA = loginA.headers.get("set-cookie")!.split(";")[0]!;
    const csrfA = await csrfFor(cookieA);

    // Session B & C via one-time login link
    const cookieB = await webLogin();
    const cookieC = await webLogin();

    const settingsRes = await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieA } });
    expect(settingsRes.status).toBe(200);
    const settings = (await settingsRes.json()) as {
      sessions: Array<{ id: string; authMethod: string; current: boolean; createdAt: number; lastSeenAt: number; expiresAt: number }>;
    };
    expect(settings.sessions).toHaveLength(3);
    const currentSess = settings.sessions.find((s) => s.current)!;
    expect(currentSess.authMethod).toBe("password");
    expect(currentSess.id).toMatch(/^[a-f0-9]{16}$/);
    // Raw cookie token secret must never leak into public session id
    expect(cookieA).not.toContain(currentSess.id);

    const others = settings.sessions.filter((s) => !s.current);
    expect(others).toHaveLength(2);
    expect(others.every((s) => s.authMethod === "link")).toBe(true);

    // N6: a one-time link session MUST NOT be able to revoke other sessions (including the owner's password session)
    const csrfB = await csrfFor(cookieB);
    const linkRevokeOthers = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieB,
        "x-csrf-token": csrfB,
      },
      body: JSON.stringify({ othersOnly: true }),
    });
    expect(linkRevokeOthers.status).toBe(403);
    expect(await linkRevokeOthers.json()).toEqual({ error: "reauth_required" });

    const linkRevokeOwner = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieB,
        "x-csrf-token": csrfB,
      },
      body: JSON.stringify({ sessionId: currentSess.id }),
    });
    expect(linkRevokeOwner.status).toBe(403);
    expect(await linkRevokeOwner.json()).toEqual({ error: "reauth_required" });

    // Owner's password session A is still alive after link session's blocked attempts
    expect((await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieA } })).status).toBe(200);

    // A link session CAN still sign out itself (self-revoke)
    const cookieSelf = await webLogin();
    const csrfSelf = await csrfFor(cookieSelf);
    const selfList = (await (await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieSelf } })).json()) as {
      sessions: Array<{ id: string; current: boolean }>;
    };
    const selfId = selfList.sessions.find((s) => s.current)!.id;
    const selfRevoke = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieSelf,
        "x-csrf-token": csrfSelf,
      },
      body: JSON.stringify({ sessionId: selfId }),
    });
    expect(selfRevoke.status).toBe(200);
    expect(await selfRevoke.json()).toEqual({ ok: true, revoked: true, wasCurrent: true });

    // Revoke one specific non-current session (strong+recent session A succeeds)
    const revOne = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieA,
        "x-csrf-token": csrfA,
      },
      body: JSON.stringify({ sessionId: others[0]!.id }),
    });
    expect(revOne.status).toBe(200);
    const revOneJson = (await revOne.json()) as { ok: boolean; revoked: boolean; wasCurrent: boolean };
    expect(revOneJson).toMatchObject({ ok: true, revoked: true, wasCurrent: false });

    // Confirm remaining count dropped to 2
    const afterOne = await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieA } });
    expect(((await afterOne.json()) as { sessions: unknown[] }).sessions).toHaveLength(2);

    // Revoke all other sessions
    const revOthers = await SELF.fetch(`${ORIGIN}/app/api/sessions/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieA,
        "x-csrf-token": csrfA,
      },
      body: JSON.stringify({ othersOnly: true }),
    });
    expect(revOthers.status).toBe(200);
    expect(await revOthers.json()).toEqual({ ok: true, revokedCount: 1 });

    // Both B and C are now signed out; A stays authenticated
    expect((await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieB } })).status).toBe(401);
    expect((await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieC } })).status).toBe(401);
    expect((await SELF.fetch(`${ORIGIN}/app/api/sessions`, { headers: { cookie: cookieA } })).status).toBe(200);

    // Seed a passkey credential and remove it -> durable owner security alert card is enqueued
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.sql`
        INSERT INTO sh_web_credential (credentialId, publicKeyCose, signCount, label, transports, rpId, createdAt, lastUsedAt)
        VALUES ('cred_f2_1', 'cose', 0, 'MacBook TouchID', '["internal"]', 'example.com', ${Date.now()}, NULL)
      `;
    });
    const rmPasskey = await SELF.fetch(`${ORIGIN}/app/api/settings/webauthn/remove`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: cookieA,
        "x-csrf-token": csrfA,
      },
      body: JSON.stringify({ credentialId: "cred_f2_1" }),
    });
    expect(rmPasskey.status).toBe(200);

    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const alert = instance.sql<{ id: string; payload: string }>`
        SELECT id, payload FROM sh_outbound WHERE id LIKE 'security:passkey-remove:%'
      `[0];
      expect(alert).toBeDefined();
      expect(alert!.payload).toContain("MacBook TouchID");
    });
  });
});
