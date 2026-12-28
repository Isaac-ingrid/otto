import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeProbeApprovalDigest, normalizeProbeScriptInput, parseProbeStdout, runApprovedProbe, verifyProbeApproval, type StoredProbeConfig } from "../src/probes.ts";

describe("local probes", () => {
  it("verifies SHA-256 approved local probes, rejects tampered scripts, and parses structured output", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "otto-probe-test-"));
    try {
      const probesDir = join(stateDir, "probes");
      mkdirSync(probesDir, { recursive: true });
      const scriptPath = join(probesDir, "check-site.mjs");
      writeFileSync(
        scriptPath,
        `#!/usr/bin/env node\nconsole.log(JSON.stringify({ triggered: false, summary: "no change" }));\n`,
        "utf8",
      );
      chmodSync(scriptPath, 0o755);

      const norm = normalizeProbeScriptInput(stateDir, "check-site.mjs");
      expect(norm.canonicalScript).toBe("check-site.mjs");
      expect(() => normalizeProbeScriptInput(stateDir, "../escape.mjs")).toThrow();

      const digest = computeProbeApprovalDigest(stateDir, "check-site", norm.canonicalScript);
      expect(digest.ok).toBe(true);
      if (!digest.ok) throw new Error("expected digest ok");
      const config: StoredProbeConfig = {
        probeName: "check-site",
        script: norm.canonicalScript,
        approvedSha256: digest.sha256,
        approvedAt: Date.now(),
      };
      expect(verifyProbeApproval(stateDir, config).approved).toBe(true);

      const silentRes = await runApprovedProbe({ stateDir, config });
      expect(silentRes.ok).toBe(true);
      if (silentRes.ok) {
        expect(silentRes.probeName).toBe("check-site");
        expect(silentRes.output).toEqual({ triggered: false, summary: "no change" });
      }

      // Tampering invalidates SHA-256 approval immediately
      writeFileSync(
        scriptPath,
        `#!/usr/bin/env node\nconsole.log(JSON.stringify({ triggered: true, summary: "changed!" }));\n`,
        "utf8",
      );
      const tamperedRes = await runApprovedProbe({ stateDir, config });
      expect(tamperedRes.ok).toBe(false);
      if (!tamperedRes.ok) expect(tamperedRes.code).toBe("unapproved");

      // Plain-text fallback parsing
      expect(parseProbeStdout("")).toEqual({ triggered: false });
      expect(parseProbeStdout("New release v2.4.0 found")).toEqual({
        triggered: true,
        summary: "New release v2.4.0 found",
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
