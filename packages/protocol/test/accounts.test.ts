import { describe, expect, it } from "vitest";
import {
  AccountOpDataSchema,
  AccountSlotSchema,
  AgentAccountSummarySchema,
  AgentProfileSchema,
  HelloMessageSchema,
  isAllowedDeviceAuthUrl,
  NamedAccountSlotSchema,
  ProfileAccountSelectorSchema,
} from "../src/index.ts";

describe("ADR-0028 account slot protocol schemas", () => {
  it("validates slot slugs and enforces reserved keywords", () => {
    expect(AccountSlotSchema.safeParse("default").success).toBe(true);
    expect(AccountSlotSchema.safeParse("plus-a").success).toBe(true);
    expect(AccountSlotSchema.safeParse("auto").success).toBe(false);
    expect(AccountSlotSchema.safeParse("Plus-A").success).toBe(false);
    expect(AccountSlotSchema.safeParse("../escape").success).toBe(false);

    expect(NamedAccountSlotSchema.safeParse("work-2").success).toBe(true);
    expect(NamedAccountSlotSchema.safeParse("default").success).toBe(false);
    expect(NamedAccountSlotSchema.safeParse("auto").success).toBe(false);

    expect(ProfileAccountSelectorSchema.safeParse("auto").success).toBe(true);
    expect(ProfileAccountSelectorSchema.safeParse("default").success).toBe(true);
    expect(ProfileAccountSelectorSchema.safeParse("plus-b").success).toBe(true);
  });

  it("rejects sensitive or unexpected fields on AgentAccountSummarySchema", () => {
    const clean = {
      agent: "codex",
      slot: "plus-a",
      managed: true,
      enabled: true,
      needsSignIn: false,
      priority: 100,
      authStatus: "ready",
    };
    expect(AgentAccountSummarySchema.safeParse(clean).success).toBe(true);
    expect(
      AgentAccountSummarySchema.safeParse({
        ...clean,
        identityHash: "deadbeef",
      }).success,
    ).toBe(false);
    expect(
      AgentAccountSummarySchema.safeParse({
        ...clean,
        dirPath: "/home/user/.otto/accounts/codex/plus-a",
      }).success,
    ).toBe(false);
  });

  it("enforces device-auth URL host allowlist", () => {
    expect(isAllowedDeviceAuthUrl("https://auth.openai.com/codex/device")).toBe(true);
    expect(isAllowedDeviceAuthUrl("https://chatgpt.com/device")).toBe(true);
    expect(isAllowedDeviceAuthUrl("http://auth.openai.com/codex/device")).toBe(false);
    expect(isAllowedDeviceAuthUrl("https://evil.example.com/auth.openai.com")).toBe(false);

    expect(
      AccountOpDataSchema.safeParse({
        action: "login_start",
        loginId: "login_1",
        verificationUrl: "https://evil.example.com/device",
        userCode: "ABCD-1234",
        expiresAt: Date.now() + 900_000,
        accounts: [],
      }).success,
    ).toBe(false);
  });

  it("accepts optional accounts on HelloMessage and account on AgentProfile", () => {
    const profile = AgentProfileSchema.parse({
      profileId: "builder-codex",
      label: "Codex Builder",
      roleKind: "builder",
      notes: "Primary builder",
      agent: "codex",
      account: "plus-a",
    });
    expect(profile.account).toBe("plus-a");

    const baseHello = {
      t: "hello" as const,
      id: "h1",
      protocol: { min: 1, max: 1 },
      deviceId: "dev1",
      bootId: "boot1",
      connEpoch: 1,
      connector: { version: "1.0.0", os: "linux", arch: "x64", node: "v22.18.0" },
      machine: { name: "box", memTotalMB: 16000, memFreeMB: 8000 },
      agents: [],
      repos: [],
      limits: { maxWorkers: 4, running: 0 },
      workers: [],
      pendingAcks: [],
    };
    expect(HelloMessageSchema.safeParse(baseHello).success).toBe(true);
    expect(
      HelloMessageSchema.safeParse({
        ...baseHello,
        accounts: [
          {
            agent: "codex",
            slot: "default",
            managed: false,
            enabled: true,
            needsSignIn: false,
            priority: 0,
            authStatus: "ready",
          },
        ],
      }).success,
    ).toBe(true);
  });
});
