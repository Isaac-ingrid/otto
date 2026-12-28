import { env, SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerKey } from "@isaac2ingrid/protocol";
import { computeGenericWebhookSignature, fanOutOutboundWebhooks, validateWebhookTargetUrl } from "../src/channel/webhooks.ts";
import type { Dispatcher } from "../src/dispatch.ts";
import type { Ledger } from "../src/ledger.ts";
import type { Steward } from "../src/steward.ts";
import { configureAndBind, ownerStub, resetLedgerState } from "./helpers.ts";

interface InternalSteward {
  ledger: Ledger;
  dispatcher: Dispatcher;
  serverKeys: () => Promise<ServerKey[]>;
  sql: <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]) => T[];
}

const ORIGIN = "https://example.com";

describe("webhook security", () => {
  beforeEach(async () => {
    await resetLedgerState();
    await configureAndBind("ou_owner");
  });

  it("S7: blocks IPv6 mapped/ULA/NAT64/6to4, single-label, credentialed URLs and 3xx redirects without false-positiving fcm.googleapis.com", async () => {
    const blocked = [
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:169.254.169.254]/latest/meta-data/",
      "https://[::]/hook",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[fd12:3456::1]/hook",
      "https://[fe80::1]/hook",
      "https://[64:ff9b::127.0.0.1]/hook",
      "https://[2002:7f00:1::1]/hook",
      "https://localhost./hook",
      "https://metadata/computeMetadata/v1/",
      "https://user:pass@hooks.public.example/hook",
    ];
    for (const url of blocked) {
      expect(validateWebhookTargetUrl(url).ok, `expected blocked: ${url}`).toBe(false);
    }

    const allowed = [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://fd-webhook.example.com/hook",
      "https://[2606:4700:4700::1111]/hook",
    ];
    for (const url of allowed) {
      expect(validateWebhookTargetUrl(url).ok, `expected allowed: ${url}`).toBe(true);
    }

    // fanOutOutboundWebhooks uses redirect: "manual" and rejects 302 redirects
    const logs: Array<[string, string]> = [];
    let observedRedirect: RequestRedirect | undefined;
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      observedRedirect = init?.redirect;
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
    });

    const out = await fanOutOutboundWebhooks({
      hooks: [
        {
          id: "wh_redir",
          kind: "generic",
          url: "https://hooks.public.example/redirect",
          secretEnc: null,
          eventsJson: '["*"]',
          enabled: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      event: { id: "o1", eventType: "worker_report", threadId: "t_1", card: { text: "hi" } },
      fetchImpl: mockFetch as typeof fetch,
      onLog: (reason, detail) => logs.push([reason, detail]),
    });
    expect(observedRedirect).toBe("manual");
    expect(out).toEqual({ delivered: 0, failed: 1 });
    expect(logs.some(([reason]) => reason === "outbound_webhook_redirect_blocked")).toBe(true);
  });

  it("S9: seals outbound webhook secrets with secretbox v2 at rest, verifies decrypted HMAC signature, and lazily seals legacy plaintext rows", async () => {
    const plaintextSecret = "webhook-super-secret-phrase-s9";
    const createRes = await SELF.fetch(`${ORIGIN}/api/outbound-webhooks`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-server-key-not-a-secret",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: "wh_s9_enc",
        kind: "generic",
        url: "https://hooks.public.example/s9-generic",
        secret: plaintextSecret,
        events: ["worker_report"],
      }),
    });
    expect(createRes.status).toBe(200);

    await runInDurableObject(ownerStub(), async (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      const row = instance.sql<{ secretEnc: string | null }>`
        SELECT secretEnc FROM sh_outbound_webhook WHERE id = ${"wh_s9_enc"}
      `[0]!;
      expect(row.secretEnc).toBeTruthy();
      expect(row.secretEnc!.startsWith("v2.")).toBe(true);
      expect(row.secretEnc).not.toContain(plaintextSecret);

      // Delivery decrypts v2 ciphertext and signs with the original plaintext secret!
      const keys = await instance.serverKeys();
      let capturedHeaders: Record<string, string> = {};
      let capturedBody = "";
      const delivery = await fanOutOutboundWebhooks({
        hooks: [
          {
            id: "wh_s9_enc",
            kind: "generic",
            url: "https://hooks.public.example/s9-generic",
            secretEnc: row.secretEnc,
            eventsJson: '["*"]',
            enabled: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
        event: {
          id: "out_s9_1",
          eventType: "worker_report",
          threadId: "t_s9",
          card: { text: "done" },
          timestampMs: 1_700_000_123_000,
        },
        secretKeys: keys,
        fetchImpl: (async (_u: RequestInfo | URL, init?: RequestInit) => {
          capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
          capturedBody = String(init?.body ?? "");
          return new Response("ok", { status: 200 });
        }) as typeof fetch,
      });
      expect(delivery).toEqual({ delivered: 1, failed: 0 });
      const expectedSig = await computeGenericWebhookSignature(1_700_000_123, plaintextSecret, capturedBody);
      expect(capturedHeaders["x-otto-signature-256"]).toBe(expectedSig);

      // Legacy plaintext row is lazily sealed in place on delivery
      const legacyPlain = "legacy-unsealed-secret-01";
      instance.sql`
        INSERT INTO sh_outbound_webhook (id, kind, url, secretEnc, eventsJson, enabled, createdAt, updatedAt)
        VALUES (${"wh_legacy"}, ${"generic"}, ${"https://hooks.public.example/legacy"}, ${legacyPlain}, ${'["*"]'}, 1, ${Date.now()}, ${Date.now()})
      `;
      let resealedValue = "";
      const legacyDelivery = await fanOutOutboundWebhooks({
        hooks: [
          {
            id: "wh_legacy",
            kind: "generic",
            url: "https://hooks.public.example/legacy",
            secretEnc: legacyPlain,
            eventsJson: '["*"]',
            enabled: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
        event: { id: "out_leg", eventType: "worker_report", threadId: "t_s9", card: { text: "legacy" } },
        secretKeys: keys,
        onReseal: (id, sealed) => {
          resealedValue = sealed;
          instance.sql`UPDATE sh_outbound_webhook SET secretEnc = ${sealed} WHERE id = ${id}`;
        },
        fetchImpl: (async () => new Response("ok", { status: 200 })) as typeof fetch,
      });
      expect(legacyDelivery).toEqual({ delivered: 1, failed: 0 });
      expect(resealedValue.startsWith("v2.")).toBe(true);
      const migrated = instance.sql<{ secretEnc: string | null }>`
        SELECT secretEnc FROM sh_outbound_webhook WHERE id = ${"wh_legacy"}
      `[0]!;
      expect(migrated.secretEnc?.startsWith("v2.")).toBe(true);
      expect(migrated.secretEnc).not.toContain(legacyPlain);
    });
  });

  it("S9 + N13: inbound webhook secrets are sealed at rest, valid bursts are decoupled from login limiter, bad signatures throttle per IP, legacy plaintext migrates, and outbound fails closed without keys", async () => {
    const authHeader = "Bearer test-server-key-not-a-secret";
    const ghSecret = "github-inbound-secret-phrase-s9";

    // 1. Configure GitHub inbound source via Owner API -> stored as v2. ciphertext in SQLite
    const cfgRes = await SELF.fetch(`${ORIGIN}/api/inbound-sources`, {
      method: "POST",
      headers: { authorization: authHeader, "content-type": "application/json" },
      body: JSON.stringify({ action: "configure", source: "github", secret: ghSecret }),
    });
    expect(cfgRes.status).toBe(200);

    const rawStored = await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      return instance.sql<{ secretEnc: string }>`SELECT secretEnc FROM sh_inbound_source WHERE source = 'github'`[0]?.secretEnc ?? "";
    });
    expect(rawStored.startsWith("v2.")).toBe(true);
    expect(rawStored).not.toContain(ghSecret);

    // Helper to sign GitHub payload with HMAC-SHA256
    const signGitHub = async (secret: string, body: string): Promise<string> => {
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
      return "sha256=" + Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
    };

    // 1b. Cloudflare Workers deployment manifest must bind WEBHOOK_RATE_LIMITER so edge throttling stays active
    expect((env as unknown as Record<string, unknown>).WEBHOOK_RATE_LIMITER).toBeDefined();

    // 2. N13: 15 valid signed ping webhooks in a burst from one IP must ALL succeed (not capped at 10/min LOGIN_RATE_LIMITER)
    const pingBody = JSON.stringify({ repository: { full_name: "acme/otto" } });
    const pingSig = await signGitHub(ghSecret, pingBody);
    for (let i = 0; i < 15; i++) {
      const res = await SELF.fetch(`${ORIGIN}/owner/in/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "CF-Connecting-IP": "198.51.100.10",
          "x-github-event": "ping",
          "x-github-delivery": `burst-${i}`,
          "x-hub-signature-256": pingSig,
        },
        body: pingBody,
      });
      expect(res.status, `valid webhook burst #${i}`).toBe(200);
    }

    // 3. Forged signatures from another IP get 401 up to 10 times, then 429 rate_limited on the 11th
    for (let i = 0; i < 10; i++) {
      const bad = await SELF.fetch(`${ORIGIN}/owner/in/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "CF-Connecting-IP": "198.51.100.99",
          "x-github-event": "ping",
          "x-hub-signature-256": "sha256=" + "00".repeat(32),
        },
        body: pingBody,
      });
      expect(bad.status).toBe(401);
    }
    const throttled = await SELF.fetch(`${ORIGIN}/owner/in/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "CF-Connecting-IP": "198.51.100.99",
        "x-github-event": "ping",
        "x-hub-signature-256": pingSig,
      },
      body: pingBody,
    });
    expect(throttled.status).toBe(429);

    // 4. Legacy plaintext GitLab row verifies cleanly and lazily re-seals to v2. in place
    const legacyGlSecret = "legacy-gitlab-token-plaintext";
    await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      instance.ledger.inboundSources.upsert("gitlab", legacyGlSecret, null);
    });
    const glRes = await SELF.fetch(`${ORIGIN}/owner/in/gitlab`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "CF-Connecting-IP": "198.51.100.12",
        "x-gitlab-event": "System Hook",
        "x-gitlab-token": legacyGlSecret,
      },
      body: JSON.stringify({ object_kind: "tag_push" }),
    });
    expect(glRes.status).toBe(200);
    const migratedGl = await runInDurableObject(ownerStub(), (raw: Steward) => {
      const instance = raw as unknown as InternalSteward;
      return instance.sql<{ secretEnc: string }>`SELECT secretEnc FROM sh_inbound_source WHERE source = 'gitlab'`[0]?.secretEnc ?? "";
    });
    expect(migratedGl.startsWith("v2.")).toBe(true);

    // 5. S9 outbound fail-closed: encrypted secretEnc with missing secretKeys must NOT sign with ciphertext
    const fetchSpy = vi.fn();
    const logs: string[] = [];
    const outRes = await fanOutOutboundWebhooks({
      hooks: [
        {
          id: "wh-s9-failclosed",
          kind: "generic",
          url: "https://hooks.example.com/otto",
          secretEnc: rawStored,
          eventsJson: '["*"]',
          enabled: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      event: {
        id: "ev-s9",
        eventType: "report.done",
        threadId: null,
        card: { text: "b" },
      },
      fetchImpl: fetchSpy as unknown as typeof fetch,
      onLog: (reason) => logs.push(reason),
    });
    expect(outRes).toEqual({ delivered: 0, failed: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logs).toContain("outbound_webhook_secret_unopenable");
  });
});
