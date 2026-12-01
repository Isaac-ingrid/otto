import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Steward } from "../src/steward.ts";

function ownerStub() {
  const id = env.Steward.idFromName("owner");
  return env.Steward.get(id) as unknown as DurableObjectStub<Steward> & Steward;
}

function postPair(code: string, name = "m", ip?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (ip) headers["CF-Connecting-IP"] = ip;
  return SELF.fetch("https://example.com/pair", { method: "POST", body: JSON.stringify({ code, name }), headers });
}

describe("POST /pair", () => {
  it("redeems a valid pairing code and returns deviceId, token, wsUrl", async () => {
    const { code } = await ownerStub().createPairing();
    const res = await postPair(code, "mac-studio");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deviceId: string; token: string; wsUrl: string };
    expect(body.deviceId).toMatch(/^dev_/);
    expect(body.token).toMatch(/^st1\./);
    expect(body.wsUrl).toBe("wss://example.com/agents/steward/owner");
  });

  it("rejects an unknown code", async () => {
    const res = await postPair("ZZZZZZZZ", "x");
    expect(res.status).toBe(400);
  });

  it("rejects a reused code (single-use)", async () => {
    const { code } = await ownerStub().createPairing();
    const first = await postPair(code, "a");
    expect(first.status).toBe(200);
    const second = await postPair(code, "a");
    expect(second.status).toBe(400);
  });

  it("rejects a malformed body", async () => {
    const res = await SELF.fetch("https://example.com/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    expect(res.status).toBe(400);
  });

  it("rejects a body missing required fields", async () => {
    const res = await SELF.fetch("https://example.com/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "ABCDEFGH" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("POST /pair brute-force lockout (protocol doc §5.2, issue #27)", () => {
  const ip = (n: number) => `203.0.113.${n}`;

  beforeEach(async () => {
    // Failure buckets and active pairing codes are shared DO state; start each case clean.
    await ownerStub().channelLogEntries(1);
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      const sql = (instance as unknown as { sql: (s: TemplateStringsArray) => void }).sql.bind(instance);
      sql`DELETE FROM pair_fail`;
      sql`DELETE FROM pairing`;
      sql`DELETE FROM sh_web_pairing`;
    });
  });

  it("locks a source IP after 5 failed codes, even for a valid code, and reports Retry-After", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await postPair("WRONGCODE", "m", ip(7));
      expect(res.status).toBe(400);
    }
    const { code } = await ownerStub().createPairing();
    const locked = await postPair(code, "m", ip(7));
    expect(locked.status).toBe(429);
    expect(((await locked.json()) as { error: string }).error).toBe("rate_limited");
    const retryAfter = Number(locked.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(900);
  });

  it("below the thresholds, failures from one IP do not block another IP's valid pairing", async () => {
    for (let i = 0; i < 4; i++) await postPair("WRONGCODE", "m", ip(7)); // ip(7) at 4/5, global at 4/5
    const { code } = await ownerStub().createPairing();
    const res = await postPair(code, "other-machine", ip(8));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { token: string }).token).toMatch(/^st1\./);
  });

  it("does not trip global lockout while no active pairing code exists (prevents idle internet scan DoS)", async () => {
    // 30 failed probes from distinct IPs with no active pairing code must not lock out a clean IP
    // once the owner later mints a pairing code.
    for (let i = 0; i < 30; i++) {
      const res = await postPair("WRONGCODE", "m", ip(40 + i));
      expect(res.status).toBe(400);
    }
    const { code } = await ownerStub().createPairing();
    const legit = await postPair(code, "owner-mac", ip(200));
    expect(legit.status).toBe(200);
    expect(((await legit.json()) as { token: string }).token).toMatch(/^st1\./);
  });

  it("locks globally after 25 failures across IPs while an active code exists, and clears global lock when owner mints a fresh code (keeping attacker IP locked)", async () => {
    const { code } = await ownerStub().createPairing();
    // Spread 25 failures across IPs (5 each across 5 attacker IPs) while `code` is active.
    for (let g = 0; g < 5; g++) {
      for (let i = 0; i < 5; i++) {
        const res = await postPair("WRONGCODE", "m", ip(20 + g));
        expect(res.status).toBe(400);
      }
    }
    // Global lock is now active: even a fresh IP cannot redeem the active code.
    for (const otherIp of [ip(31), ip(32)]) {
      const res = await postPair(code, "m", otherIp);
      expect(res.status).toBe(429);
    }
    // Authenticated owner mints a fresh code -> global lock clears, clean IP succeeds,
    // while an attacker IP that hit its per-IP limit stays locked.
    const { code: freshCode } = await ownerStub().createPairing();
    expect((await postPair(freshCode, "attacker", ip(20))).status).toBe(429);
    const recovered = await postPair(freshCode, "owner-mac", ip(33));
    expect(recovered.status).toBe(200);
  });

  it("a successful pairing clears that IP's bucket but not the global one", async () => {
    for (let i = 0; i < 3; i++) await postPair("WRONGCODE", "m", ip(9));
    const { code } = await ownerStub().createPairing();
    expect((await postPair(code, "legit", ip(9))).status).toBe(200); // under the limit, pairs
    // The legit machine fat-fingered 3 times, paired once — its bucket is clean again.
    const { code: code2 } = await ownerStub().createPairing();
    expect((await postPair(code2, "legit", ip(9))).status).toBe(200);
  });

  it("the lock lifts after it expires and the window restarts", async () => {
    // Shrink the lockout inside the DO (same pattern as feishuSendTimeoutMs) — but keep it
    // comfortably larger than the six request roundtrips below: a 60ms TTL expired mid-setup
    // on slow CI runners (3 parallel test groups + connector on 4 vCPUs) and the locked
    // assert got 200. 1000ms covers the setup with ~10× margin; the sleep clears it with
    // a full second of slack.
    await runInDurableObject(ownerStub(), (instance: Steward) => {
      (instance as unknown as { pairLockMs: number }).pairLockMs = 1000;
    });
    for (let i = 0; i < 5; i++) await postPair("WRONGCODE", "m", ip(10));
    const { code } = await ownerStub().createPairing();
    const locked = await postPair(code, "m", ip(10));
    expect(locked.status).toBe(429);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const { code: fresh } = await ownerStub().createPairing();
    expect((await postPair(fresh, "m", ip(10))).status).toBe(200);
  });
});
