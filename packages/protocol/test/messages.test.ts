import { describe, expect, it } from "vitest";
import {
  capabilityOf,
  ErrorMessageSchema,
  HelloMessageSchema,
  MACHINE_DRAINING_ERROR_CODE,
  MachineStatusMessageSchema,
  PROTOCOL_VERSION,
  RepoSchema,
  WelcomeMessageSchema,
} from "../src/messages.ts";
import { ProbeErrorCodeSchema } from "../src/probes.ts";
import { PremergeVerifyErrorCodeSchema } from "../src/orchestration.ts";
import { PROPOSAL_REJECT_CODES } from "../src/proposal.ts";

const validHello = {
  t: "hello",
  id: "01J0000000000000000000000",
  protocol: { min: 1, max: 1 },
  deviceId: "dev_abc123",
  bootId: "boot_1",
  connEpoch: 1,
  connector: { version: "0.1.0", os: "darwin", arch: "arm64", node: "22.13.0" },
  machine: { name: "mac-studio", memTotalMB: 65536, memFreeMB: 31000 },
  agents: [],
  repos: [],
  limits: { maxWorkers: 4, running: 0 },
  workers: [],
  pendingAcks: [],
};

describe("PROTOCOL_VERSION", () => {
  it("is {min: 1, max: 1} for the MVP", () => {
    expect(PROTOCOL_VERSION).toEqual({ min: 1, max: 1 });
  });
});

describe("HelloMessageSchema", () => {
  it("accepts a well-formed hello", () => {
    expect(HelloMessageSchema.safeParse(validHello).success).toBe(true);
  });

  it("rejects a hello missing required fields", () => {
    const { deviceId: _deviceId, ...withoutDeviceId } = validHello;
    expect(HelloMessageSchema.safeParse(withoutDeviceId).success).toBe(false);
  });

  it("rejects the wrong message type", () => {
    expect(HelloMessageSchema.safeParse({ ...validHello, t: "welcome" }).success).toBe(false);
  });

  it("accepts a recovered failure's error code on a pendingAck (issue #15)", () => {
    const parsed = HelloMessageSchema.safeParse({
      ...validHello,
      pendingAcks: [{ cmdId: "cmd_1", state: "failed", code: "not_delivered" }],
    });
    expect(parsed.success).toBe(true);
  });
});

describe("WelcomeMessageSchema", () => {
  const validWelcome = {
    t: "welcome",
    re: "01J0000000000000000000000",
    protocol: 1,
    serverTime: 1791965696285,
    sessionId: "sess_1",
    acks: {},
    limits: { maxMessageBytes: 262144, batchMs: 250, batchEvents: 50 },
  };

  it("accepts a well-formed welcome", () => {
    expect(WelcomeMessageSchema.safeParse(validWelcome).success).toBe(true);
  });

  it("accepts a non-empty acks map", () => {
    expect(WelcomeMessageSchema.safeParse({ ...validWelcome, acks: { w1: 126 } }).success).toBe(true);
  });

  it("rejects a missing re", () => {
    const { re: _re, ...withoutRe } = validWelcome;
    expect(WelcomeMessageSchema.safeParse(withoutRe).success).toBe(false);
  });
});

describe("RepoSchema / capabilityOf (issue #88: Git as a detected capability)", () => {
  const legacyRepo = { repoId: "/r", name: "r", path: "/r", defaultBranch: "main", remote: "git@x:r.git" };

  it("accepts a repo with no capability field (a pre-this-change connector's payload)", () => {
    expect(RepoSchema.safeParse(legacyRepo).success).toBe(true);
  });

  it("accepts a repo with a git capability", () => {
    const withCapability = { ...legacyRepo, capability: { kind: "git", gitRoot: "/r", defaultBranch: "main", remote: null } };
    expect(RepoSchema.safeParse(withCapability).success).toBe(true);
  });

  it("accepts a repo with a plain capability", () => {
    const withCapability = { ...legacyRepo, capability: { kind: "plain" } };
    expect(RepoSchema.safeParse(withCapability).success).toBe(true);
  });

  it("rejects an unknown capability kind", () => {
    const withCapability = { ...legacyRepo, capability: { kind: "svn" } };
    expect(RepoSchema.safeParse(withCapability).success).toBe(false);
  });

  it("capabilityOf bridges a legacy (capability-less) repo to the git shape it could only ever have been", () => {
    expect(capabilityOf(legacyRepo)).toEqual({ kind: "git", gitRoot: "/r", defaultBranch: "main", remote: "git@x:r.git" });
  });

  it("capabilityOf treats empty-string legacy fields as absent (null), not empty strings", () => {
    expect(capabilityOf({ ...legacyRepo, defaultBranch: "", remote: "" })).toEqual({ kind: "git", gitRoot: "/r", defaultBranch: null, remote: null });
  });

  it("capabilityOf prefers an explicit capability over the legacy fields", () => {
    const plain = { ...legacyRepo, capability: { kind: "plain" as const } };
    expect(capabilityOf(plain)).toEqual({ kind: "plain" });
  });

  it("accepts Stage 2 boolean hook capability summaries and strips any local script path fields (ADR-0008)", () => {
    const parsed = RepoSchema.safeParse({
      ...legacyRepo,
      capability: { kind: "git", gitRoot: "/r", defaultBranch: "main", remote: "git@x:r.git" },
      capabilityKind: "git",
      hasSetupHook: true,
      hasArchiveHook: false,
      approved: true,
      setupHook: "/Users/alice/.otto/hooks/setup.sh",
      archiveHook: "archive.sh",
      hookApprovedSha256: "a".repeat(64),
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toMatchObject({
      capabilityKind: "git",
      hasSetupHook: true,
      hasArchiveHook: false,
      approved: true,
    });
    expect("setupHook" in parsed.data).toBe(false);
    expect("archiveHook" in parsed.data).toBe(false);
    expect("hookApprovedSha256" in parsed.data).toBe(false);

    expect(
      HelloMessageSchema.safeParse({
        ...validHello,
        repos: [parsed.data],
      }).success,
    ).toBe(true);
  });
});

describe("ErrorMessageSchema", () => {
  it("accepts a known error code", () => {
    expect(
      ErrorMessageSchema.safeParse({ t: "error", re: "01J0000000000000000000000", code: "forbidden", message: "nope", retriable: false })
        .success,
    ).toBe(true);
  });

  it("rejects an unknown error code", () => {
    expect(
      ErrorMessageSchema.safeParse({ t: "error", re: "01J0000000000000000000000", code: "made_up", message: "nope", retriable: false })
        .success,
    ).toBe(false);
  });
});

describe("ADR-0021: machine drain protocol additions", () => {
  it("accepts optional draining fields on HelloMessageSchema", () => {
    expect(HelloMessageSchema.safeParse({ ...validHello, draining: true, drainingSince: 1791965696000 }).success).toBe(true);
    expect(HelloMessageSchema.safeParse({ ...validHello, draining: false }).success).toBe(true);
  });

  it("accepts optional features.machineStatus and features.quietHours on WelcomeMessageSchema", () => {
    const base = {
      t: "welcome",
      re: "01J0000000000000000000000",
      protocol: 1,
      serverTime: 1791965696285,
      sessionId: "sess_1",
      acks: {},
      limits: { maxMessageBytes: 262144, batchMs: 250, batchEvents: 50 },
    };
    expect(
      WelcomeMessageSchema.safeParse({
        ...base,
        features: {
          machineStatus: true,
          quietHours: { enabled: true, timeZone: "Asia/Shanghai", startHour: 23, endHour: 8 },
        },
      }).success,
    ).toBe(true);
    expect(
      WelcomeMessageSchema.safeParse({
        ...base,
        features: {
          machineStatus: true,
          quietHours: { enabled: true, timeZone: "UTC", startHour: 24, endHour: 8 },
        },
      }).success,
    ).toBe(false);
  });

  it("validates MachineStatusMessageSchema for drain transitions, updateAvailable, and upgradeReport", () => {
    expect(
      MachineStatusMessageSchema.safeParse({
        t: "machine_status",
        draining: true,
        drainingSince: 1791965696000,
        reason: "upgrade",
      }).success,
    ).toBe(true);
    const parsed = MachineStatusMessageSchema.safeParse({
      t: "machine_status",
      draining: false,
      updateAvailable: { current: "0.2.0", latest: "0.3.0" },
      upgradeReport: { from: "0.2.0", to: "0.3.0", durationMs: 4200, drainedWorkers: 2, automatic: true },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.updateAvailable).toEqual({ current: "0.2.0", latest: "0.3.0" });
      expect(parsed.data.upgradeReport).toMatchObject({ from: "0.2.0", to: "0.3.0", drainedWorkers: 2 });
    }
    expect(MachineStatusMessageSchema.safeParse({ t: "machine_status" }).success).toBe(false);
    expect(
      MachineStatusMessageSchema.safeParse({
        t: "machine_status",
        draining: false,
        upgradeReport: { from: "0.2.0", to: "0.3.0", durationMs: -1, drainedWorkers: 0, automatic: true },
      }).success,
    ).toBe(false);
    // SF-8: reject multiline / markdown / marker injection in version strings and reason.
    expect(
      MachineStatusMessageSchema.safeParse({
        t: "machine_status",
        draining: false,
        updateAvailable: { current: "0.2.0", latest: "0.3.0\n[evil](https://x)" },
      }).success,
    ).toBe(false);
    expect(
      MachineStatusMessageSchema.safeParse({
        t: "machine_status",
        draining: true,
        reason: "upgrade\ninjected",
      }).success,
    ).toBe(false);
  });

  it("exposes machine_draining across probe, premerge, and proposal error codes", () => {
    expect(MACHINE_DRAINING_ERROR_CODE).toBe("machine_draining");
    expect(ProbeErrorCodeSchema.safeParse("machine_draining").success).toBe(true);
    expect(PremergeVerifyErrorCodeSchema.safeParse("machine_draining").success).toBe(true);
    expect((PROPOSAL_REJECT_CODES as readonly string[]).includes("machine_draining")).toBe(true);
  });
});

it("rejects remote paths, invalid percentages and identifying process fields",async()=>{
  const {MachineStatsMessageSchema:req,MachineStatsResultMessageSchema:res}=await import("../src/messages.ts");
  expect(req.safeParse({t:"machine_stats",id:"one",path:"/tmp"}).success).toBe(false);
  const stats={t:"machine_stats_result",re:"one",sampledAt:1,cpuPercent:65,memory:{totalMB:32,availableMB:8},workers:[],disks:[]};
  expect(res.safeParse(stats).success).toBe(true);
  expect(res.safeParse({...stats,cpuPercent:101}).success).toBe(false);
  expect(res.safeParse({...stats,workers:[{workerId:"w",rssMB:1,cpuPercent:1,argv:"secret"}]}).success).toBe(false);
  expect(MachineStatusMessageSchema.safeParse({t:"machine_status",draining:false,pressure:"very-high"}).success).toBe(false);
});

import { inspectVideo,ArtifactManifestSchema,WelcomeFeaturesSchema,FeedbackSubmissionSchema } from "../src/index.ts";
import { clipBase64 } from "./clip.ts";

it("bounds video receipts, timestamped evidence and normalized marks",()=>{
  const clip=Uint8Array.from(atob(clipBase64),c=>c.charCodeAt(0));
  expect(inspectVideo(clip)).toEqual({mimeType:"video/webm",durationMs:1000});
  expect(inspectVideo(clip.subarray(0,80))).toBeNull();
  expect(WelcomeFeaturesSchema.parse({mediaUpload:true})).toMatchObject({mediaUpload:true});
  const manifest={artifactId:"art_clip",kind:"html_report",sha256:"a".repeat(64),relKeys:["a.png"],
    video:{mediaId:crypto.randomUUID(),sha256:"a".repeat(64),durationMs:15000,byteLength:8388608,mimeType:"video/mp4"},
    keyframes:{"a.png":0}};
  expect(ArtifactManifestSchema.safeParse(manifest).success).toBe(true);
  for(const patch of [{byteLength:8388609},{durationMs:15001},{bytes:"video"}])
    expect(ArtifactManifestSchema.safeParse({...manifest,video:{...manifest.video,...patch}}).success).toBe(false);
  expect(FeedbackSubmissionSchema.safeParse({note:"here",requestId:"retry-1"}).success).toBe(true);
  for (const requestId of ["", "a".repeat(129), "bad/key", 3])
    expect(FeedbackSubmissionSchema.safeParse({note:"here",requestId}).success).toBe(false);
  expect(FeedbackSubmissionSchema.safeParse({note:"here",mark:{relKey:"a.png",assetSha256:"a".repeat(64),
    shape:{kind:"rect",region:[0.9,0,0.3,1],fromRight:false,fromBottom:false}}}).success).toBe(false);
});
