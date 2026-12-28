// node --experimental-transform-types scripts/slack-crash.mjs
// Fresh processes share only the SQLite WAL and a fake provider's append-only receipt.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serverKey } from "@isaac2ingrid/protocol";
import { NodeDurableObjectStorage } from "../node-host/storage.ts";
import { createLedger } from "../src/ledger.ts";
import { MIGRATIONS, runMigrations } from "../src/schema.ts";
import { SlackLoop } from "../src/slack-loop.ts";

const [, , stage, dir] = process.argv;
if (!stage) {
  const root = mkdtempSync(join(tmpdir(), "otto-slack-"));
  try {
    for (const [name, expected] of [["admit", 71], ["post", 72], ["recover", 0]]) {
      const child = spawnSync(process.execPath,
        ["--experimental-transform-types", import.meta.filename, name, root], { encoding: "utf8", timeout: 30000 });
      assert.equal(child.status, expected, child.stderr);
      console.log(name, "exit", child.status);
    }
    console.log("PASS: one submitted wake, one provider receipt, uncertain after crash");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else {
  const db = new DatabaseSync(join(dir, "steward.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  const storage = new NodeDurableObjectStorage(db);
  const sql = (strings, ...values) => storage.sql.exec(strings.join("?"), ...values).toArray();
  const tx = fn => storage.transactionSync(fn);
  runMigrations(sql, MIGRATIONS, tx);
  const ledger = createLedger({ sql, tx });
  const provider = join(dir, "receipts");
  const loop = new SlackLoop(sql, ledger, async () => [await serverKey("fixture-deployment")], async url => {
    assert.equal(url, "https://slack.com/api/chat.postMessage");
    appendFileSync(provider, "accepted\n");
    process.exit(72); // no response reaches the local sent transaction
  });
  const signingSecret = "fixture-signing-secret";
  if (stage === "admit") {
    db.exec("INSERT INTO sh_repo(repoId,deviceId,name,path,updatedAt) VALUES('repo','dev','repo','/repo',1)");
    db.exec("INSERT INTO sh_resident_role(roleId,slug,name,soulText,createdAt,updatedAt) VALUES('role_one','one','R','scope',1,1)");
    const response = await loop.manage({ action: "install_slack", teamId: "T1", appId: "A1", botUserId: "U1",
      roleId: "role_one", repoId: "repo", channelId: "C1", signingSecret, token: "xoxb-fake-test" }, "https://example.com");
    assert.equal(response.status, 200);
  }
  const { installationId } = db.prepare("SELECT installationId FROM sh_slack_installation").get();
  const body = JSON.stringify({ type: "event_callback", team_id: "T1", api_app_id: "A1", event_id: "E1",
    event: { type: "app_mention", ts: "1765432100.000001", text: "review", user: "U2", channel: "C1" } });
  const ts = Math.floor(Date.now()/1000).toString();
  const signature = createHmac("sha256", signingSecret).update("v0:" + ts + ":" + body).digest("hex");
  const response = await loop.receive(new Request("https://example.com", { method: "POST", body,
    headers: { "x-slack-request-timestamp": ts, "x-slack-signature": "v0=" + signature } }), installationId);
  assert.equal(response.status, 200);
  if (stage === "admit") process.exit(71); // commit without ACK delivery or drain
  const due = ledger.wakes.due(Date.now());
  if (stage === "post") {
    assert.equal(due.length, 1);
    const claim = ledger.wakes.claim(due[0].id, Date.now());
    await loop.triage(claim.row, claim.leaseToken);
    await loop.sender.drain();
    assert.fail("provider was not invoked");
  }
  assert.equal(due.length, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM sh_run WHERE status='settled'").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM sh_wake WHERE attempts=1 AND status='submitted'").get().n, 1);
  const ack = db.prepare("SELECT * FROM sh_slack_reply_outbox WHERE replyKind='ack'").get();
  assert.equal(ack.status, "sending");
  db.exec("UPDATE sh_slack_reply_outbox SET leaseUntil=1 WHERE status='sending'");
  loop.sender.reconcile();
  await loop.sender.send(ack.deliveryKey);
  assert.equal(db.prepare("SELECT status FROM sh_slack_reply_outbox WHERE replyKind='ack'").get().status, "uncertain");
  assert.equal(readFileSync(provider, "utf8"), "accepted\n");
  db.close();
}
