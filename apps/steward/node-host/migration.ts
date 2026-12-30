// Offline node-to-node transfer. Both the daemon and the CLI take the same
// exclusive lock, before opening the ledger or starting any alarm/socket.
import { chmodSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { MIGRATIONS, runMigrations, type SqlExecutor } from "../src/schema.ts";
import { digest, newControl, rebind, runnable, transition, type Action, type Control, type Proof } from "../src/local-migration.ts";
import { SqlStore } from "./sqlite.ts";

const portable = [
  "sh_project", "sh_thread", "sh_thread_repo", "sh_thread_dep", "sh_thread_summary", "sh_worker",
  "sh_report", "sh_timeline", "sh_note", "sh_note_log", "sh_inbound", "sh_outbound", "sh_web_request",
  "sh_routine", "sh_followup", "sh_managed_skill", "sh_squad_recipe", "sh_agent_profile",
] as const;
const schema = MIGRATIONS.at(-1)!.id;
const rows = (db: DatabaseSync, query: string) => db.prepare(query).all();
function snapshot(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    if (!db.prepare("SELECT 1 FROM _migrations WHERE id=?").get(schema) ||
        db.prepare("SELECT 1 FROM sh_owner_takeover WHERE releasedAt IS NULL").get()) {
      throw new Error("Finish owner takeovers and upgrade before migrating");
    }
    if (db.prepare("SELECT 1 FROM sh_thread_deletion WHERE status!='completed' LIMIT 1").get()) {
      throw new Error("Finish pending or incomplete thread deletions before migrating");
    }
    const tables = Object.fromEntries(portable.map(table => [table, rows(db, "SELECT * FROM " + table + " ORDER BY rowid")]));
    // Never transfer replayable owner mutations, API token responses or queued deliveries.
    tables.sh_web_request = tables.sh_web_request!.filter(row => row.status === "done" && String(row.id).startsWith("readonly:"));
    tables.sh_outbound = tables.sh_outbound!.filter(row => row.status === "sent");
    const fences = {
      commands: rows(db, "SELECT cmdId, state, 'fenced' AS disposition FROM outbox WHERE state NOT IN ('done','expired') ORDER BY cmdId"),
      wakes: rows(db, "SELECT operationId, 'fenced' AS disposition FROM sh_wake WHERE status='pending' ORDER BY operationId"),
      routines: rows(db, "SELECT routineId, 'paused' AS disposition FROM sh_routine WHERE status='active' ORDER BY routineId"),
    };
    return { schema, tables, fences, rebind };
  } finally { db.close(); }
}
type Snapshot = ReturnType<typeof snapshot>;
type Envelope = { snapshot: Snapshot; proof: Proof };

function hydrate(path: string, data: Snapshot, hash: string) {
  if (data.schema !== schema || digest(data) !== hash) throw new Error("Snapshot mismatch");
  const db = new DatabaseSync(path);
  try {
    const store = new SqlStore(db);
    const sql = ((parts: TemplateStringsArray, ...args: unknown[]) => store.exec(parts.join("?"), ...args).toArray()) as SqlExecutor;
    db.exec("BEGIN EXCLUSIVE");
    const mark = parseInt(hash.slice(0, 7), 16) || 1;
    if (rows(db, "PRAGMA application_id")[0]?.application_id !== mark) {
      if (rows(db, "SELECT name FROM sqlite_master WHERE type='table'").length) throw new Error("Target must be empty");
      runMigrations(sql, MIGRATIONS);
      for (const table of portable) {
        const columns = rows(db, "PRAGMA table_info(" + table + ")").map(col => String(col.name));
        const insert = db.prepare("INSERT INTO " + table + " (" + columns.map(k => '"' + k + '"').join(",") +
          ") VALUES (" + columns.map(() => "?").join(",") + ")");
        for (const row of data.tables[table]!) {
          insert.run(...columns.map(k => row[k] as SQLInputValue));
        }
      }
      // No device, outbox, wake, SDK alarm, approval, access credential or
      // running session is imported. Historical rows cannot rearm execution.
      db.exec(`
        UPDATE sh_routine SET status='paused', scheduleId=NULL WHERE status='active';
        UPDATE sh_followup SET status='cancelled', scheduleId=NULL WHERE status='open';
        UPDATE sh_worker SET sessionId=NULL, gateStatus='none', worktreeStatus='archived';
        UPDATE sh_worker SET state='broken', lastOutcome='migration_fenced'
          WHERE state IN ('starting','running','queued','lost','recovering');
        UPDATE sh_thread SET piSessionId=NULL, lastMachine=NULL, ownerRoleId=NULL, archiving=0, state='idle';
        DELETE FROM sh_outbound WHERE status!='sent';
        PRAGMA application_id=${mark};
      `);
    }
    if (rows(db, "PRAGMA integrity_check")[0]?.integrity_check !== "ok" ||
        rows(db, "SELECT 1 FROM outbox UNION ALL SELECT 1 FROM sh_wake UNION ALL SELECT 1 FROM sh_routine WHERE status='active'").length) {
      throw new Error("Migration integrity or fence failure");
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}

function read(path?: string) {
  if (!path) throw new Error("Missing input file");
  return JSON.parse(readFileSync(path, "utf8"));
}

export function migrationGate(dbPath: string, args: string[], controlPath = dbPath + ".control") {
  mkdirSync(dirname(controlPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(controlPath);
  if (process.platform !== "win32") chmodSync(controlPath, 0o600);
  try {
    db.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS authority(id INTEGER PRIMARY KEY CHECK(id=1), record TEXT NOT NULL, snapshot TEXT, verified TEXT)");
    db.exec("BEGIN EXCLUSIVE");
    const record = rows(db, "SELECT * FROM authority")[0];
    if (!record) {
      if (process.env.OTTO_LOCAL_CONTROL && existsSync(dbPath)) throw new Error("Missing local migration authority");
      db.prepare("INSERT INTO authority (id,record) VALUES (1,?)").run(JSON.stringify(newControl(args[0] === "migrate" && args[1] === "init-target" && !existsSync(dbPath))));
      db.exec("COMMIT; BEGIN EXCLUSIVE");
    }
    const c: Control = JSON.parse(String(rows(db, "SELECT record FROM authority")[0]!.record));
    if (args[0] !== "migrate") {
      if (!runnable(c)) throw new Error("Migration fence: " + c.state?.phase);
      return db; // Keep the exclusive transaction for the lifetime of the host.
    }
    const [, cmd, arg, file] = args;
    const show = () => console.log(JSON.stringify({ identity: c.identity, state: c.state, rebind }, null, 2));
    if (cmd === "init-target" && !c.standby) throw new Error("Use a new empty target");
    if (cmd === "status" || cmd === "init-target") { show(); db.close(); return; }
    let action: Action;
    let data: Snapshot | undefined;
    let out: string | undefined;
    const checkTarget = () => {
      if (!record?.verified || digest(readFileSync(dbPath)) !== record.verified) throw new Error("Verified database changed");
    };
    switch (cmd) {
      case "prepare":
        if (!arg || !existsSync(dbPath)) throw new Error("Provide target identity and existing source");
        action = { kind: cmd, target: arg };
        break;
      case "export":
        data = snapshot(dbPath);
        action = { kind: cmd, hash: digest(data) };
        out = arg;
        break;
      case "import": {
        if (!arg || existsSync(dbPath)) throw new Error("Pin source identity and use an empty target");
        const input: Envelope = read(file);
        action = { kind: cmd, source: arg, proof: input.proof, hash: digest(input.snapshot) };
        db.prepare("UPDATE authority SET snapshot=?").run(JSON.stringify(input.snapshot));
        break;
      }
      case "verify":
        action = { kind: cmd };
        break;
      case "rebind":
        if (arg !== "--confirm-revocation" || (process.env.LOGIN_PASSWORD?.length ?? 0) < 15) {
          throw new Error("Supply a new LOGIN_PASSWORD and --confirm-revocation for " + rebind.join(", "));
        }
        checkTarget();
        action = { kind: cmd };
        out = file;
        break;
      case "activating":
      case "activate":
        if (cmd === "activate" && c.state?.phase === "rebound") checkTarget();
        action = { kind: cmd, proof: read(arg) };
        out = file;
        break;
      case "finish":
        action = { kind: cmd, proof: read(arg) };
        break;
      case "abort":
        out = arg;
        action = { kind: cmd };
        break;
      case "rollback":
        if (arg !== "--confirm") throw new Error("Explicit --confirm required");
        action = { kind: cmd };
        break;
      case "freeze": action = { kind: cmd }; break;
      default: throw new Error("Use migrate init-target|status|prepare|freeze|export|import|verify|rebind|activating|activate|abort|finish|rollback");
    }
    const next = transition(c, action);
    if (next.output && !out) throw new Error("Provide an output file");
    if (cmd === "verify") {
      hydrate(dbPath, JSON.parse(String(record?.snapshot)), c.state!.snapshotDigest!);
      db.prepare("UPDATE authority SET verified=?, snapshot=NULL").run(digest(readFileSync(dbPath)));
    }
    db.prepare("UPDATE authority SET record=?").run(JSON.stringify(next.control));
    // A lost response after this point can only be recovered by reissuing
    // the proof for the committed terminal state, never by rolling it back.
    db.exec("COMMIT");
    if (out) writeFileSync(out, JSON.stringify(data ? { snapshot: data, proof: next.output } : next.output),
      { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify(next.control.state));
    db.close();
  } catch (error) {
    db.close();
    throw error;
  }
}
