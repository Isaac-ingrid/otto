import { expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalStore } from "../src/store.ts";

it("doctor --bundle previews exactly the bytes saved, without reading credentials into the output", () => {
  const home = mkdtempSync(join(tmpdir(), "otto-diagnostic-"));
  try {
    const file = join(home, "report.json");
    const store = new LocalStore(join(home, "connector.sqlite"));
    store.saveCredentials({ serverUrl: "https://secret.invalid", deviceId: home, token: "sk-secret" });
    store.setLastConnectionError("raw stack source code prompt " + home);
    store.close();
    const preview = execFileSync(process.execPath, ["dist/cli.js", "doctor", "--bundle", file],
      { env: { ...process.env, OTTO_HOME: home, MODEL_KEY: "sk-secret" } });
    expect(readFileSync(file)).toEqual(preview);
    expect(preview.toString()).not.toMatch(/secret|stack|source|prompt|otto-diagnostic/);
    expect(JSON.parse(preview.toString()).queue.commands).toBe(0);
  } finally { rmSync(home, { force: true, recursive: true }); }
});
