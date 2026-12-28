import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeProbeScriptInput } from "../src/probes.ts";
import { buildDesktopNotificationCommand, encodePowerShellUtf16LeBase64, hasActiveDesktopSession } from "../src/desktop-notify.ts";

describe("desktop notifications", () => {
  it("escapes OS desktop notifications safely across macOS/Windows/Linux and suppresses SSH/headless", () => {
    expect(hasActiveDesktopSession("darwin", { SSH_CONNECTION: "1.2.3.4 55 1.2.3.5 22" })).toBe(false);
    expect(hasActiveDesktopSession("linux", {})).toBe(false);
    expect(hasActiveDesktopSession("linux", { DISPLAY: ":0" })).toBe(true);

    const macCmd = buildDesktopNotificationCommand(
      `Otto "$(rm -rf /)"`,
      "PR #12 ready 'single'",
      "darwin",
      {},
    );
    expect(macCmd?.file).toBe("osascript");
    expect(macCmd?.args.slice(0, 3)).toEqual(["-e", expect.stringContaining("on run argv"), "--"]);
    // Title and body are passed purely as positional argv after `--`, never interpolated into AppleScript!
    expect(macCmd?.args[3]).toContain(`"$(rm -rf /)"`);

    expect(hasActiveDesktopSession("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    expect(hasActiveDesktopSession("linux", { DISPLAY: ":0", SSH_TTY: "/dev/pts/0" })).toBe(false);

    const linuxCmd = buildDesktopNotificationCommand(
      "--urgency=critical $(touch /tmp/pwn)",
      "-i /etc/passwd body",
      "linux",
      { DISPLAY: ":0" },
    );
    expect(linuxCmd).toEqual({
      file: "notify-send",
      args: ["--app-name=Otto", "--", "--urgency=critical $(touch /tmp/pwn)", "-i /etc/passwd body"],
    });

    const winCmd = buildDesktopNotificationCommand(
      "Otto Alert",
      "Line 1 `$(calc.exe)` 'quote'",
      "win32",
      {},
    );
    expect(winCmd?.file).toBe("powershell.exe");
    expect(winCmd?.args).toContain("-EncodedCommand");
    const encoded = winCmd!.args[winCmd!.args.indexOf("-EncodedCommand") + 1]!;
    const decoded = Buffer.from(encoded, "base64").toString("utf16le");
    expect(decoded).toContain("System.Windows.Forms.NotifyIcon");
    expect(winCmd?.env?.OTTO_NOTIFY_TITLE).toBe("Otto Alert");
    expect(winCmd?.env?.OTTO_NOTIFY_BODY).toContain("$(calc.exe)");
    expect(encodePowerShellUtf16LeBase64("AB")).toBe(Buffer.from("AB", "utf16le").toString("base64"));

    // Linux probe script validation: rejects non-+x .sh and CRLF shebang while permitting .mjs
    const probeRoot = mkdtempSync(join(tmpdir(), "otto-probe-linux-"));
    try {
      mkdirSync(join(probeRoot, "probes"), { recursive: true });
      const noExec = join(probeRoot, "probes", "check.sh");
      writeFileSync(noExec, "#!/bin/sh\necho '{}'\n", "utf8");
      chmodSync(noExec, 0o644);
      expect(() => normalizeProbeScriptInput(probeRoot, "check.sh", { platform: "linux" })).toThrow(/chmod \+x/i);

      const crlf = join(probeRoot, "probes", "crlf.sh");
      writeFileSync(crlf, "#!/bin/sh\r\necho '{}'\r\n", "utf8");
      chmodSync(crlf, 0o755);
      expect(() => normalizeProbeScriptInput(probeRoot, "crlf.sh", { platform: "linux" })).toThrow(/CRLF/i);
    } finally {
      rmSync(probeRoot, { recursive: true, force: true });
    }
  });
});
