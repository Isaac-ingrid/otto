// Idempotent migration runner (spike bug 2: `CREATE TABLE IF NOT EXISTS` never adds columns
// to an existing table; a ledger of applied migration ids plus plain ALTER statements fixes it).
export interface SqlExecutor {
  <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: (string | number | boolean | null)[]): T[];
}

export interface Migration {
  id: string;
  /** Returning `false` signals missing out-of-order prerequisites so `_migrations` stays unrecorded until retry. */
  up: (sql: SqlExecutor) => boolean | void;
}

/**
 * Idempotent migration runner (spike bug 2: `CREATE TABLE IF NOT EXISTS` never adds columns
 * to an existing table; a ledger of applied migration ids plus plain ALTER statements fixes it).
 *
 * `tx` (when provided — the DO passes `ctx.storage.transactionSync`) wraps each migration's
 * `up()` AND its `_migrations` ledger-row write in one atomic transaction, so a
 * multi-statement rebuild can never persist half of itself. Reviews #47-2 and #48 finding 3
 * hit the same DROP→RENAME window from two sides (the 011 timeline rebuild, the 010_routing
 * question rebuild). The ledger write stays INSIDE the transaction deliberately: with it
 * outside, a crash after commit but before the row write re-runs the migration — safe only
 * when every `up()` is re-run-safe, and the copy-drop-rename shapes are not (a re-run
 * re-copies with candidates→NULL and wipes in-flight ask buttons).
 */
export function runMigrations(sql: SqlExecutor, migrations: readonly Migration[], tx?: <T>(fn: () => T) => T): void {
  sql`CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, appliedAt INTEGER)`;
  for (const migration of migrations) {
    const applied = sql<{ id: string }>`SELECT id FROM _migrations WHERE id = ${migration.id}`;
    if (applied.length > 0) continue;
    // The ledger row commits atomically with the migration (review #48 finding 3): the
    // copy-drop-rename migrations are not re-run-safe, so a crash-then-re-run would lose data.
    const apply = (): void => {
      const outcome = migration.up(sql);
      if (outcome !== false) {
        sql`INSERT INTO _migrations (id, appliedAt) VALUES (${migration.id}, ${Date.now()})`;
      }
    };
    if (tx === undefined) apply();
    else tx(apply);
  }
}

// SQLite has no "ADD COLUMN IF NOT EXISTS"; this tolerates re-applying an ALTER if the
// `_migrations` ledger and the schema ever drift (e.g. a crash right after `up()` runs but
// before the ledger row is written).
export function ignoringDuplicateColumn(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    if (!(err instanceof Error) || !/duplicate column/i.test(err.message)) throw err;
  }
}

function hasTable(sql: SqlExecutor, name: string): boolean {
  return sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}`.length > 0;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    id: "001_device_and_pairing",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS device (
        deviceId TEXT PRIMARY KEY, name TEXT, epoch INTEGER NOT NULL DEFAULT 1,
        revoked INTEGER NOT NULL DEFAULT 0, createdAt INTEGER
      )`;
      sql`CREATE TABLE IF NOT EXISTS pairing (
        code TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
      )`;
    },
  },
  {
    id: "002_outbox_and_event_inbox",
    up: (sql) => {
      // state machine: queued -> sent -> accepted -> done/failed/expired/ambiguous (protocol §4.2).
      // failReason distinguishes failed rows hello should redeliver (ack_timeout) from terminal
      // ones it should not (rejected by the connector, or idle-expired while the device was offline).
      sql`CREATE TABLE IF NOT EXISTS outbox (
        cmdId TEXT PRIMARY KEY, deviceId TEXT NOT NULL, workerId TEXT, cseq INTEGER NOT NULL,
        kind TEXT NOT NULL, payload TEXT NOT NULL, notAfter INTEGER,
        state TEXT NOT NULL DEFAULT 'queued', failReason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, sentAt INTEGER, ackDeadline INTEGER,
        result TEXT, createdAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS outbox_device_cseq ON outbox (deviceId, cseq)`;
      // unique on (workerId, seq): the DO's half of at-least-once delivery (protocol §4.3).
      sql`CREATE TABLE IF NOT EXISTS event_inbox (
        workerId TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL, receivedAt INTEGER NOT NULL,
        PRIMARY KEY (workerId, seq)
      )`;
      sql`CREATE TABLE IF NOT EXISTS worker_ack (workerId TEXT PRIMARY KEY, upTo INTEGER NOT NULL DEFAULT 0)`;
    },
  },
  {
    // Channel layer (steward.md §6.1, §9): the `sh_` names follow the design doc so the channel
    // queue is never confused with the connector protocol `outbox` above.
    id: "003_channel_feishu",
    up: (sql) => {
      // One row per channel once manual credentials are submitted (ADR-0001 decisions 8-9).
      // Secrets are AES-GCM sealed under the deployment key (secretbox.ts); `ownerOpenId` NULL means
      // "credentials configured, awaiting the owner's first DM". Once set, setup is closed
      // forever — the row is never unbound.
      sql`CREATE TABLE IF NOT EXISTS sh_channel (
        channel TEXT PRIMARY KEY,
        appId TEXT NOT NULL,
        appSecretEnc TEXT NOT NULL,
        verificationTokenEnc TEXT NOT NULL,
        ownerOpenId TEXT,
        configuredAt INTEGER NOT NULL,
        boundAt INTEGER
      )`;
      // Inbound dedup, the persist-before-200 row (steward.md §9.1 / §11): Feishu retries
      // events, so (channel, msgId) is the idempotency key.
      sql`CREATE TABLE IF NOT EXISTS sh_inbound (
        channel TEXT NOT NULL, msgId TEXT NOT NULL, eventId TEXT, eventType TEXT,
        receivedAt INTEGER NOT NULL,
        PRIMARY KEY (channel, msgId)
      )`;
      // Outbound queue state machine: queued -> sending -> sent | failed. `claimToken` +
      // `claimExpiresAt` are the double-send guard (spike bug 1); `nextAttemptAt` drives the
      // alarm-backed exponential backoff (spike bug 3: 10s send timeouts + retries).
      sql`CREATE TABLE IF NOT EXISTS sh_outbound (
        id TEXT PRIMARY KEY, channel TEXT NOT NULL DEFAULT 'feishu', kind TEXT NOT NULL,
        receiveId TEXT NOT NULL, threadId TEXT, payload TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'quiet', status TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0, claimToken TEXT, claimExpiresAt INTEGER,
        nextAttemptAt INTEGER NOT NULL, providerMsgId TEXT, lastError TEXT,
        createdAt INTEGER NOT NULL, sentAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_outbound_due ON sh_outbound (status, nextAttemptAt)`;
      // "Everything else is ignored and logged": the audit trail for skipped inbound traffic.
      sql`CREATE TABLE IF NOT EXISTS sh_channel_log (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
        channel TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT
      )`;
      // tenant_access_token cache (steward.md §9.2), refreshed ahead of expiry by an alarm.
      // The token is a Feishu bearer credential: sealed at rest (issue #27; the column is
      // renamed to tokenEnc by migration 004).
      sql`CREATE TABLE IF NOT EXISTS sh_channel_token (
        channel TEXT PRIMARY KEY, token TEXT NOT NULL, expiresAt INTEGER NOT NULL
      )`;
      // @deprecated (ADR-0015): legacy Feishu 5 QPS-per-receiver pacing table — unused since
      // ADR-0001; unified quiet-hours & notification pacing lives in `sh_quiet_policy` (077).
      sql`CREATE TABLE IF NOT EXISTS sh_channel_pace (
        channel TEXT NOT NULL, receiveId TEXT NOT NULL, lastSendAt INTEGER NOT NULL,
        PRIMARY KEY (channel, receiveId)
      )`;
    },
  },
  {
    // Ledger core (issue #5, steward.md §2.2 / §5): the sh_* tables the memory module owns.
    // Callers reach them only through ledger.ts — never with raw SQL.
    id: "004_ledger_core",
    up: (sql) => {
      // Machines. `online` derives from live connections, never asserted by anyone else.
      // `reliability` (online habits) is record-only in the MVP (steward.md §2.2).
      sql`CREATE TABLE IF NOT EXISTS sh_machine (
        deviceId TEXT PRIMARY KEY, name TEXT NOT NULL, online INTEGER NOT NULL DEFAULT 0,
        lastSeen INTEGER, agents TEXT, maxWorkers INTEGER NOT NULL DEFAULT 1,
        reliability TEXT
      )`;
      // Repositories reported by connectors at hello; one row per (repo, machine).
      sql`CREATE TABLE IF NOT EXISTS sh_repo (
        repoId TEXT NOT NULL, deviceId TEXT NOT NULL, name TEXT NOT NULL, path TEXT NOT NULL,
        defaultBranch TEXT, remote TEXT, updatedAt INTEGER NOT NULL,
        PRIMARY KEY (repoId, deviceId)
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_repo_name ON sh_repo (name)`;
      // Threads. `state` is derived (steward.md §5.2): recomputed by the reducer after every
      // change, never set directly by the LLM or the user. `lastMachine` is dispatch affinity
      // (spike bug 4): a continuation goes back to the same machine and queues while offline.
      sql`CREATE TABLE IF NOT EXISTS sh_thread (
        threadId TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT,
        state TEXT NOT NULL DEFAULT 'idle', unread INTEGER NOT NULL DEFAULT 0,
        lastMachine TEXT, lastActivityAt INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0, createdFromMsg TEXT, createdAt INTEGER NOT NULL
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_thread_repo (
        threadId TEXT NOT NULL, repoId TEXT NOT NULL, PRIMARY KEY (threadId, repoId)
      )`;
      // One row per worker session (steward.md §2.2; parentWorker — the relay relationship
      // — and contextPercent arrive with migration 013 / issue #8).
      sql`CREATE TABLE IF NOT EXISTS sh_worker (
        workerId TEXT PRIMARY KEY, threadId TEXT NOT NULL, deviceId TEXT NOT NULL, repoId TEXT,
        agent TEXT NOT NULL, mode TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'starting', sessionId TEXT, branch TEXT, cmdId TEXT,
        lastOutcome TEXT, lastEventAt INTEGER, lastProgress TEXT,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_worker_thread ON sh_worker (threadId)`;
      // A worker's structured closing report (the protocol `report` event); raw material for
      // handoff briefs and the deterministic done-report card. Keyed (workerId, seq): the
      // reducer only ever processes a seq once (worker_ack.processedUpTo).
      sql`CREATE TABLE IF NOT EXISTS sh_report (
        workerId TEXT NOT NULL, seq INTEGER NOT NULL, threadId TEXT NOT NULL,
        status TEXT NOT NULL, summary TEXT NOT NULL,
        changes TEXT, decisions TEXT, leftovers TEXT, tests TEXT, question TEXT, next TEXT, git TEXT,
        receivedAt INTEGER NOT NULL,
        PRIMARY KEY (workerId, seq)
      )`;
      // Summary-level timeline (L2): user instructions, dispatches, reports, questions,
      // system notes. No raw transcripts.
      sql`CREATE TABLE IF NOT EXISTS sh_timeline (
        id INTEGER PRIMARY KEY AUTOINCREMENT, threadId TEXT NOT NULL, ts INTEGER NOT NULL,
        kind TEXT NOT NULL, text TEXT NOT NULL, refs TEXT
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_timeline_thread ON sh_timeline (threadId, id)`;
      // Open questions; the basis of the "waiting for you" state (steward.md §5.2).
      sql`CREATE TABLE IF NOT EXISTS sh_question (
        qid TEXT PRIMARY KEY, threadId TEXT NOT NULL, workerId TEXT,
        text TEXT NOT NULL, options TEXT, status TEXT NOT NULL DEFAULT 'open',
        askedAt INTEGER NOT NULL, answeredAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_question_thread ON sh_question (threadId, status)`;
      // Notification intents: written inside the reducer's transaction, drained afterwards
      // into sh_outbound (steward.md §5.1 step 4). A crash between commit and send leaves the
      // row pending; the next wake drains it — done reports must not depend on in-memory state.
      sql`CREATE TABLE IF NOT EXISTS sh_notify (
        id INTEGER PRIMARY KEY AUTOINCREMENT, dedupeKey TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL, threadId TEXT NOT NULL, workerId TEXT,
        createdAt INTEGER NOT NULL, sentAt INTEGER
      )`;
      // Reducer watermark (protocol §4.3 "processing decoupled from persistence"): events are
      // persisted to event_inbox + acked by the transport, then applied to the ledger exactly
      // once per (workerId, seq), in order, stopping at gaps.
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE worker_ack ADD COLUMN processedUpTo INTEGER NOT NULL DEFAULT 0`;
      });
      // "Reply to this message → which Thread" (steward.md §3.1 signal 1).
      sql`CREATE INDEX IF NOT EXISTS sh_outbound_provider_msg ON sh_outbound (providerMsgId)`;
    },
  },
  {
    // QR-code onboarding (issue #24, steward.md §9.0): the device-flow state machine lives in
    // `sh_qr_setup` (one row — a deployment runs one onboarding); the resulting per-app facts
    // (brand, source, webhook-switch progress) extend the `sh_channel` row.
    id: "005_qr_onboarding",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        // `source` distinguishes the QR flow (owner bound at scan time; setup stays open until
        // webhook delivery is verified) from the manual flow (closed on the owner's first DM).
        // NULL reads as 'manual' — the pre-#24 rows and SERVER_KEY-rotation recoveries.
        sql`ALTER TABLE sh_channel ADD COLUMN source TEXT`;
        sql`ALTER TABLE sh_channel ADD COLUMN brand TEXT NOT NULL DEFAULT 'feishu'`;
        sql`ALTER TABLE sh_channel ADD COLUMN webhookStatus TEXT`;
        sql`ALTER TABLE sh_channel ADD COLUMN webhookPatchedAt INTEGER`;
        sql`ALTER TABLE sh_channel ADD COLUMN webhookVerifiedAt INTEGER`;
      });
      // phase: awaiting_scan (QR #1) -> awaiting_scope_scan (QR #2) -> scope_added (PATCH
      // pending/failed) -> webhook_patched (console republish + first event awaited) -> done;
      // failed is terminal for the create flow (restart offered), created = scan #1 done but
      // scan #2 not begun. `origin` is the setup page's origin — the source of the PATCH's
      // request_url and of the prefilled, deployment-distinguishing bot name.
      sql`CREATE TABLE IF NOT EXISTS sh_qr_setup (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        phase TEXT NOT NULL,
        flow TEXT NOT NULL,
        deviceCode TEXT NOT NULL,
        brand TEXT NOT NULL DEFAULT 'feishu',
        intervalS INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL,
        qrUrl TEXT NOT NULL,
        userCode TEXT,
        origin TEXT,
        lastError TEXT,
        updatedAt INTEGER NOT NULL
      )`;
    },
  },
  {
    // Security hardening (issue #27): /pair brute-force lockout + sealed credentials.
    id: "006_security_hardening",
    up: (sql) => {
      // Sliding failure windows for /pair (protocol doc §5.2): 5 failures lock the bucket for
      // 15 minutes. One row per source IP (`scope='ip'`) plus one global bucket (`scope='all'`)
      // so a distributed guesser cannot sidestep the per-IP lock.
      sql`CREATE TABLE IF NOT EXISTS pair_fail (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        fails INTEGER NOT NULL DEFAULT 0,
        windowStart INTEGER NOT NULL,
        lockedUntil INTEGER NOT NULL DEFAULT 0,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY (scope, key)
      )`;
      // Model provider credentials (spec §12.2 "model keys stored encrypted"): single row,
      // apiKey AES-GCM sealed under the deployment key exactly like the Feishu secrets. The LLM wiring
      // (M2) reads it back through Steward.modelConfig(); nothing stores the raw key.
      sql`CREATE TABLE IF NOT EXISTS sh_model (
        id INTEGER PRIMARY KEY CHECK (id = 0),
        provider TEXT NOT NULL,
        apiKeyEnc TEXT NOT NULL,
        updatedAt INTEGER NOT NULL
      )`;
      // The cached tenant_access_token is a Feishu bearer credential — seal it too. 003 always
      // ran before this (fresh and existing installs alike), so the rename never misses.
      sql`ALTER TABLE sh_channel_token RENAME COLUMN token TO tokenEnc`;
    },
  },
  {
    // Issue #12 (connector-pi.md §9.1 / protocol §6.1): hello.bootId distinguishes “reconnect
    // after a network blip” (same bootId) from “connector restart” (new bootId — every pi
    // process died in between). Stored per machine; the workers snapshot that rides the same
    // hello is reconciled against sh_worker in ledger.ts (workers.reconcileFromSnapshot).
    id: "007_machine_boot_id",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_machine ADD COLUMN bootId TEXT`;
      });
    },
  },
  {
    // The steward LLM (issue #6, steward.md §4-§6): thread summaries for bookkeeping, the
    // durable wake_request queue with its merge window (§5.1/§5.4), and sh_run — the run
    // bookkeeping that decides how a settled run's text is handled (reply vs discard, §6.2).
    // Numbered 008: upstream took 006 (security hardening) and 007 (machine boot id).
    id: "008_steward_llm",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN summary TEXT`;
        sql`ALTER TABLE sh_thread ADD COLUMN summaryAt INTEGER`;
      });
      // Wake_requests: written inside the reducer's transaction, submitted by the drain alarm
      // after the merge window. `operationId` is fixed at queue time — harness.submit
      // deduplicates on it, so replays/crash-restarts never create a second steward input.
      // `dedupeKey` makes the reducer's own queueing idempotent; `status='merged' rows were
      // folded into an earlier still-pending wake's text (§5.4).
      sql`CREATE TABLE IF NOT EXISTS sh_wake (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operationId TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        dedupeKey TEXT NOT NULL UNIQUE,
        text TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'pending',
        dueAt INTEGER NOT NULL,
        mergedInto INTEGER,
        createdAt INTEGER NOT NULL,
        submittedAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_wake_due ON sh_wake (status, dueAt)`;
      // One row per steward input (§6.3): kind=user runs reply with the settled final text;
      // event/routine/followup runs keep the text for audit and never send it (§6.2).
      // routedThreadId records the Thread this run belongs to (§3.1 signal 1 at submit time,
      // or the run's own dispatch backfilled); `notified` marks runs that already produced
      // user-facing output, so an empty final text is not mistaken for a failure (review #9).
      sql`CREATE TABLE IF NOT EXISTS sh_run (
        operationId TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        replyTo TEXT,
        channel TEXT,
        routedThreadId TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        resultStatus TEXT,
        resultReason TEXT,
        resultText TEXT,
        replyOutboundId TEXT,
        notified INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL,
        settledAt INTEGER
      )`;
    },
  },
  {
    // The browser web (issue #22; auth superseded by ADR-0001): card/login links, the shared
    // sessions they and password/passkey login open, and the deployment's public origin (links
    // and pairing commands need absolute URLs, and the DO only sees origin through requests).
    // These tables belong to web.ts. Numbered 009: #6's steward_llm took 008 first in the merge.
    id: "009_web",
    up: (sql) => {
      // Single-use enforcement for signed links: the token's HMAC covers target + expiry
      // statelessly; this row is the "already opened" bit. tokenHash = SHA-256(token).
      sql`CREATE TABLE IF NOT EXISTS sh_web_link (
        tokenHash TEXT PRIMARY KEY, target TEXT NOT NULL,
        expiresAt INTEGER NOT NULL, usedAt INTEGER, createdAt INTEGER NOT NULL
      )`;
      // Sessions are random ids in the DB (revocable by deletion), not self-signed claims;
      // the cookie carries `ws1.<sid>.<mac>` so the Worker layer can reject garbage probes
      // without waking the DO (ADR-0001 decision 7's stateless pre-check pattern).
      sql`CREATE TABLE IF NOT EXISTS sh_web_session (
        sid TEXT PRIMARY KEY, csrf TEXT NOT NULL,
        createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, lastSeenAt INTEGER NOT NULL
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_deploy (
        id INTEGER PRIMARY KEY CHECK (id = 1), origin TEXT NOT NULL, updatedAt INTEGER NOT NULL
      )`;
    },
  },
  {
    // History relay (issue #23, protocol §6.6): bookkeeping only — which browser connection
    // asked, which worker/machine, the byte meter, and the deadline. Chunk CONTENT never
    // reaches this table (or any other): it passes through DO memory between sockets.
    // (Number 009 collides with 009_web — ids are unique, which is what the ledger keys on.)
    id: "009_history_relay",
    up: (sql) => {
      // state lives in SQLite because the DO may sleep between chunks (§6.6). `cursor` is the
      // last entry id forwarded — an id, not content — so a DO-side cap cut can still tell
      // the browser where it stopped and how to continue. (Created here on fresh databases;
      // 010's ALTER adds it on ones that ran the pre-review 009.)
      sql`CREATE TABLE IF NOT EXISTS history_relay (
        reqId TEXT PRIMARY KEY,
        webConnId TEXT NOT NULL,
        workerId TEXT NOT NULL,
        deviceId TEXT NOT NULL,
        maxBytes INTEGER NOT NULL,
        sentBytes INTEGER NOT NULL DEFAULT 0,
        cursor TEXT,
        expiresAt INTEGER NOT NULL,
        createdAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS history_relay_conn ON history_relay (webConnId)`;
      sql`CREATE INDEX IF NOT EXISTS history_relay_device ON history_relay (deviceId)`;
    },
  },
  {
    // Issue #23 review: 009 originally shipped without `cursor` (head 1efaaf3) and was then
    // edited in place — but runMigrations skips by applied id, so any dev/preview DO that
    // already ran the old 009 would never see the new column and the relay's SELECT would
    // throw. This is the repo's spike-bug-2 pattern: the column is added by ALTER, and the
    // duplicate-column error on fresh databases (where 009's CREATE TABLE already made it)
    // is tolerated by ignoringDuplicateColumn.
    id: "010_history_relay_cursor",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE history_relay ADD COLUMN cursor TEXT`;
      });
    },
  },
  {
    // Proactive behavior (issue #20, steward.md §8, spec §8): routines (recurring or one-shot
    // prescriptions the owner made by conversation) and follow-ups (a Thread-scoped alarm the
    // steward sets itself). Every row traces back to something the owner said — createdFromMsg
    // / sourceRef are NOT NULL, the data-layer half of "proactive behavior must have
    // provenance" (spec §8.3). Suggestions (steward.md §8.5) send a button card only; the
    // offer row holds the spec until the owner taps it.
    // (Numbered 011: main's #23 took 009_history_relay/010_history_relay_cursor; ids are
    // unique, which is what the ledger keys on — the number just keeps the order readable.)
    id: "011_routines_followups",
    up: (sql) => {
      // kind: 'digest' (deterministic ledger summary, no LLM — spike-conclusions §2) or
      // 'instruction' (a ⟦routine⟧ steward input executes it).
      // status: active | paused | done (a once-routine that fired) | cancelled.
      // lastFireKey = the latest processed `routine:<id>:<fireTime>` — the SDK may re-dispatch
      // a job (retry after handler error); the key makes the whole fire idempotent.
      sql`CREATE TABLE IF NOT EXISTS sh_routine (
        routineId TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        createdFromMsg TEXT NOT NULL,
        scheduleKind TEXT NOT NULL,
        cron TEXT,
        onceAt INTEGER,
        instruction TEXT NOT NULL,
        repoId TEXT,
        threadId TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        scheduleId TEXT,
        lastRunAt INTEGER,
        lastFireKey TEXT,
        lastResult TEXT,
        outcomeRecorded INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL
      )`;
      if (sql<{ id: string }>`SELECT id FROM _migrations WHERE id = '051_probes_autohops_and_replay'`.length > 0) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_routine ADD COLUMN probeName TEXT`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_routine ADD COLUMN deviceId TEXT`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_routine ADD COLUMN pausedUntil INTEGER`;
        });
      }
      // A Thread-scoped "look at this again in two hours" (steward.md §8.3). createdBy=
      // 'steward' rows must carry a sourceRef pointing at the user message or routine that
      // authorized them (verified at creation — checkProvenanceRef).
      sql`CREATE TABLE IF NOT EXISTS sh_followup (
        followupId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        dueAt INTEGER NOT NULL,
        reason TEXT NOT NULL,
        createdBy TEXT NOT NULL,
        sourceRef TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        scheduleId TEXT,
        firedAt INTEGER,
        lastResult TEXT,
        outcomeRecorded INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL
      )`;
      // A suggestion sent as a button card (steward.md §8.5): the spec waits here until the
      // owner taps; the tap is the consent that create_routine would otherwise lack.
      sql`CREATE TABLE IF NOT EXISTS sh_routine_offer (
        offerId TEXT PRIMARY KEY,
        spec TEXT NOT NULL,
        sourceMsg TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'offered',
        outboundId TEXT,
        createdAt INTEGER NOT NULL
      )`;
      // Routine fires may be Thread-less (a digest scans everything); the timeline's
      // threadId becomes nullable so every fire still leaves an auditable entry (§8.6).
      // Table rebuild: SQLite cannot relax NOT NULL in place. Each interruption point must
      // be recoverable even without a wrapping transaction (review #47-2) — most critically
      // the DROP→RENAME window, where sh_timeline_new holds the ONLY copy: a rerun RENAMES
      // it instead of dropping it. The runner's per-migration transactionSync (steward.ts)
      // makes the window unreachable in production; this guard covers non-transactional
      // callers (tests) and is harmless on re-runs.
      const tables = sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sh_timeline', 'sh_timeline_new')
      `.map((r) => r.name);
      if (tables.includes("sh_timeline_new")) {
        if (tables.includes("sh_timeline")) {
          sql`DROP TABLE sh_timeline_new`; // stale partial copy; the original is intact — redo
        } else {
          sql`ALTER TABLE sh_timeline_new RENAME TO sh_timeline`; // the copy is the only copy
        }
      } else if (tables.includes("sh_timeline")) {
        sql`CREATE TABLE sh_timeline_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT, threadId TEXT, ts INTEGER NOT NULL,
          kind TEXT NOT NULL, text TEXT NOT NULL, refs TEXT
        )`;
        sql`INSERT INTO sh_timeline_new (id, threadId, ts, kind, text, refs) SELECT id, threadId, ts, kind, text, refs FROM sh_timeline`;
        sql`DROP TABLE sh_timeline`;
        sql`ALTER TABLE sh_timeline_new RENAME TO sh_timeline`;
      } else {
        // Neither exists (a ledger that skipped 004 — unreachable in the ordered list, but
        // the rebuild must not be what explodes): create the nullable shape directly.
        sql`CREATE TABLE sh_timeline (
          id INTEGER PRIMARY KEY AUTOINCREMENT, threadId TEXT, ts INTEGER NOT NULL,
          kind TEXT NOT NULL, text TEXT NOT NULL, refs TEXT
        )`;
      }
      sql`CREATE INDEX IF NOT EXISTS sh_timeline_thread ON sh_timeline (threadId, id)`;
    },
  },
  {
    // Routing (issue #7, steward.md §3): the FTS5 index behind threads.findCandidates, the
    // question shape ask_user's candidate buttons need, and the per-run dispatch counter the
    // settle-time verification compares against "dispatched" claims (spike-conclusions §2).
    // (Stays numbered 010 from the branch: the ledger keys on the full id string, so it does
    // not collide with main's 010_history_relay_cursor — same precedent as 009_web vs
    // 009_history_relay above. Renaming it would re-run the NOT re-runnable sh_question
    // rebuild on every DO that already applied this branch's 010.)
    id: "010_routing",
    up: (sql) => {
      // §2.2: full-text index over title + goal + summary + the latest report summary. The
      // trigram tokenizer gives substring matching for both CJK and latin text (verified in
      // workerd and node:sqlite — see docs/routing-eval.md); queries under 3 characters are
      // covered by findCandidates' bigram scorer, never by this index alone.
      sql`CREATE VIRTUAL TABLE IF NOT EXISTS sh_thread_fts USING fts5(threadId UNINDEXED, body, tokenize='trigram')`;
      // Trigger-synced (§13 lists this as unverified before #7): every write path keeps the
      // index current — insert, title/goal/summary updates, delete, and each new report
      // (whose summary joins the body as the thread's freshest facet).
      sql`CREATE TRIGGER IF NOT EXISTS sh_thread_fts_ai AFTER INSERT ON sh_thread BEGIN
        INSERT INTO sh_thread_fts (threadId, body) VALUES (
          new.threadId,
          COALESCE(new.title, '') || ' ' || COALESCE(new.goal, '') || ' ' || COALESCE(new.summary, '')
        );
      END`;
      sql`CREATE TRIGGER IF NOT EXISTS sh_thread_fts_au AFTER UPDATE OF title, goal, summary ON sh_thread BEGIN
        DELETE FROM sh_thread_fts WHERE threadId = new.threadId;
        INSERT INTO sh_thread_fts (threadId, body) VALUES (
          new.threadId,
          COALESCE(new.title, '') || ' ' || COALESCE(new.goal, '') || ' ' || COALESCE(new.summary, '') || ' ' ||
            COALESCE((SELECT r.summary FROM sh_report r WHERE r.threadId = new.threadId ORDER BY r.receivedAt DESC, r.seq DESC LIMIT 1), '')
        );
      END`;
      sql`CREATE TRIGGER IF NOT EXISTS sh_thread_fts_ad AFTER DELETE ON sh_thread BEGIN
        DELETE FROM sh_thread_fts WHERE threadId = old.threadId;
      END`;
      sql`CREATE TRIGGER IF NOT EXISTS sh_thread_fts_report AFTER INSERT ON sh_report BEGIN
        DELETE FROM sh_thread_fts WHERE threadId = new.threadId;
        INSERT INTO sh_thread_fts (threadId, body) SELECT
          new.threadId,
          COALESCE(t.title, '') || ' ' || COALESCE(t.goal, '') || ' ' || COALESCE(t.summary, '') || ' ' || COALESCE(new.summary, '')
          FROM sh_thread t WHERE t.threadId = new.threadId;
      END`;
      // Backfill for deployments that already have threads (idempotent guard: only rows the
      // index does not have yet — INSERT OR IGNORE cannot dedupe here because fts5 rows have
      // no unique constraint on the UNINDEXED column, so delete-then-insert per missing row).
      sql`INSERT INTO sh_thread_fts (threadId, body)
        SELECT th.threadId, COALESCE(th.title, '') || ' ' || COALESCE(th.goal, '') || ' ' || COALESCE(th.summary, '') || ' ' ||
          COALESCE((SELECT r.summary FROM sh_report r WHERE r.threadId = th.threadId ORDER BY r.receivedAt DESC, r.seq DESC LIMIT 1), '')
        FROM sh_thread th
        WHERE NOT EXISTS (SELECT 1 FROM sh_thread_fts f WHERE f.threadId = th.threadId)`;

      // ask_user's routing questions belong to no particular Thread (steward.md §3.3): the
      // question row is rebuilt with a nullable threadId, and `candidates` stores the button
      // mapping ({threadId, label}[] JSON) the card-action handler resolves clicks against.
      // The copy-drop-rename below is the one non-reentrant stretch in this migration — the
      // runner wraps each migration in the caller's transaction (storage.transactionSync in
      // the DO), so a crash rolls the whole rebuild back instead of stranding the deployment
      // between the DROP and the RENAME (review #48 finding 3).
      sql`CREATE TABLE IF NOT EXISTS sh_question_v2 (
        qid TEXT PRIMARY KEY, threadId TEXT, workerId TEXT,
        text TEXT NOT NULL, options TEXT, candidates TEXT,
        status TEXT NOT NULL DEFAULT 'open', askedAt INTEGER NOT NULL, answeredAt INTEGER
      )`;
      sql`INSERT INTO sh_question_v2 (qid, threadId, workerId, text, options, candidates, status, askedAt, answeredAt)
        SELECT qid, threadId, workerId, text, options, NULL, status, askedAt, answeredAt FROM sh_question`;
      sql`DROP TABLE sh_question`;
      sql`ALTER TABLE sh_question_v2 RENAME TO sh_question`;
      sql`CREATE INDEX IF NOT EXISTS sh_question_thread ON sh_question (threadId, status)`;

      // Settle-time dispatch verification (spike-conclusions §2): how many real dispatches
      // happened inside this run. 0 + a reply claiming "dispatched" triggers the corrective
      // follow-up (see steward.ts settleRun).
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_run ADD COLUMN dispatchCount INTEGER NOT NULL DEFAULT 0`;
      });
    },
  },
  {
    // Notes: the layered memory (issue #18, steward.md §2.3-§2.5, spec §10). resident =
    // always-loaded preferences/conventions (2,400-char hard cap); project = per-repo
    // conventions (1,500 per repo); archive = superseded/demoted/evicted entries — never
    // deleted, fetched on demand. Writes are two-phase (notes_propose → notes_commit with
    // `replaces`); every change lands in sh_note_log and is relayed to the user with the
    // next reply (spec §10.3: silent memory is unacceptable).
    id: "012_notes",
    up: (sql) => {
      // status: 'active' = current knowledge (any layer — an evicted/demoted entry stays
      // valid content in the archive); 'superseded' = replaced by a newer note; 'removed' =
      // deleted at the user's word (kept as a tombstone; the layer always reads 'archive').
      // `bytes` is the normalized text's character count — the unit of both layer caps.
      sql`CREATE TABLE IF NOT EXISTS sh_note (
        noteId TEXT PRIMARY KEY,
        layer TEXT NOT NULL,
        scope_repoId TEXT,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        source TEXT NOT NULL,
        evidence TEXT,
        -- The message that carried the owner's confirmation (notes_confirm); the
        -- promotion path inherits this so the row itself says who confirmed it (PR #44 R3).
        confirmedBy TEXT,
        confirmed INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL,
        lastUsedAt INTEGER,
        useCount INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        supersededBy TEXT
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_note_placement ON sh_note (layer, scope_repoId, status)`;
      // FTS5 trigram (verified against workerd for issue #18, incl. CJK substring matching
      // and trigger sync): substring search that works for Chinese text, where the default
      // unicode61 tokenizer would collapse whole sentences into single tokens. External
      // content table: the index can never drift from sh_note because only the triggers
      // below ever write it.
      sql`CREATE VIRTUAL TABLE IF NOT EXISTS sh_note_fts USING fts5(text, content = 'sh_note', content_rowid = 'rowid', tokenize = 'trigram')`;
      sql`CREATE TRIGGER IF NOT EXISTS sh_note_fts_ai AFTER INSERT ON sh_note BEGIN
            INSERT INTO sh_note_fts (rowid, text) VALUES (new.rowid, new.text);
          END`;
      sql`CREATE TRIGGER IF NOT EXISTS sh_note_fts_ad AFTER DELETE ON sh_note BEGIN
            INSERT INTO sh_note_fts (sh_note_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
          END`;
      sql`CREATE TRIGGER IF NOT EXISTS sh_note_fts_au AFTER UPDATE OF text ON sh_note BEGIN
            INSERT INTO sh_note_fts (sh_note_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
            INSERT INTO sh_note_fts (rowid, text) VALUES (new.rowid, new.text);
          END`;
      // Every change (noted/superseded/evicted/demoted/suggest_demote/pinned/unpinned/
      // removed/confirmed) with a text snapshot, so the relay renders even after the note
      // itself changes. `reportedAt` = already relayed to the user; the next user reply
      // drains pending rows (steward.md §2.1: the module reports, the steward relays).
      sql`CREATE TABLE IF NOT EXISTS sh_note_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        op TEXT NOT NULL,
        noteId TEXT NOT NULL,
        text TEXT NOT NULL,
        reason TEXT,
        reportedAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_note_log_pending ON sh_note_log (reportedAt, id)`;
      sql`CREATE INDEX IF NOT EXISTS sh_note_log_note ON sh_note_log (noteId, op, ts)`;
    },
  },
  {
    // Issue #13 review: when hello.workers reconciliation is gated behind undelivered events
    // (snap.lastSeq > processedUpTo), the DO remembers the pending verdict for a reaped
    // worker and applies it once the event stream catches up — otherwise a worker reaped
    // while its machine was offline stays `lost` forever even though it is alive (the events
    // that would prove it are exactly the ones that blocked the reconcile). Numbered 014:
    // main's #23 took 009/010, #20 took 011, #7 kept 010_routing, #18 took 012_notes, #19
    // took 013; ids are unique, which is what the ledger keys on — the number keeps the
    // order readable.
    id: "014_reap_reconcile",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_reap_pending (
        workerId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        snapState TEXT NOT NULL,
        lastSeq INTEGER NOT NULL,
        createdAt INTEGER NOT NULL
      )`;
    },
  },
  {
    id: "013_notes_maintenance",
    up: (sql) => {
      // A refused write must not break the hard cap. Remember the request for room instead
      // (one row per distinct request — PR #53 review finding 3); the daily pass frees it
      // even if the model gives up.
      sql`CREATE TABLE IF NOT EXISTS sh_note_pressure (
        layer TEXT NOT NULL, scope_repoId TEXT NOT NULL, text TEXT NOT NULL, chars INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'fact', evidence TEXT, replaces TEXT,
        PRIMARY KEY (layer, scope_repoId, text)
      )`;
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_note_log ADD COLUMN delivery TEXT NOT NULL DEFAULT 'reply'`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_note_log ADD COLUMN decision TEXT`;
      });
      // Lifecycle reports have their own durable delivery, including actionable resident
      // suggestions. Upgrade any unreported lifecycle rows left by #18 as well.
      sql`UPDATE sh_note_log SET delivery = 'maintenance'
          WHERE reportedAt IS NULL AND (op IN ('demoted', 'suggest_demote') OR reason = 'maintenance_cap')`;
    },
  },
  {
    // Worker questions (issue #10, steward.md §5.2-5.3): the durable 90-second window and
    // the question/message bindings the answer relay routes through. Numbered 014: main's
    // #53 took 013_notes_maintenance; ids are unique strings, which is what the migration
    // ledger keys on (same precedent as 009_web vs 009_history_relay) — the number just
    // keeps the order readable, and this one applies after the notes migration either way.
    id: "014_worker_questions",
    up: (sql) => {
      sql`ALTER TABLE sh_question ADD COLUMN kind TEXT NOT NULL DEFAULT 'steward'`;
      sql`ALTER TABLE sh_question ADD COLUMN fallbackDueAt INTEGER`;
      sql`ALTER TABLE sh_question ADD COLUMN handledAt INTEGER`;
      sql`ALTER TABLE sh_notify ADD COLUMN questionId TEXT`;
      sql`ALTER TABLE sh_outbound ADD COLUMN questionId TEXT`;
      sql`ALTER TABLE sh_inbound ADD COLUMN ownerAuthorized INTEGER NOT NULL DEFAULT 0`;
      sql`UPDATE sh_inbound SET ownerAuthorized = 1 WHERE EXISTS (
        SELECT 1 FROM sh_run r WHERE r.kind = 'user' AND r.operationId = 'user:' || sh_inbound.msgId
      )`;
      sql`CREATE INDEX sh_question_fallback ON sh_question (status, handledAt, fallbackDueAt)`;
      // Existing worker questions already had an immediate M1 push. Preserve their state
      // without issuing a second notification on upgrade.
      sql`UPDATE sh_question SET kind = CASE
        WHEN EXISTS (SELECT 1 FROM sh_report r WHERE r.workerId = sh_question.workerId
          AND sh_question.qid = 'q_' || r.workerId || '_' || r.seq) THEN 'report'
        ELSE 'failure' END, handledAt = askedAt WHERE workerId IS NOT NULL`;
    },
  },
  {
    // Daily budget soft cap (issue #28, steward.md §12, ADR-0001 decision 15): today's
    // counter and the cursor into pi's cumulative usage ledger. spend is an estimate derived
    // from token counts and catalog pricing — never a bill — and the day is the UTC calendar
    // date (the same clock as routine cron expressions). Numbered 015: main's #19 took
    // 013_notes_maintenance, #10 took 014_worker_questions, #13's review 014_reap_reconcile.
    id: "015_budget",
    up: (sql) => {
      // One row per UTC day that saw spend or a skip. costUsd accumulates pi.usage's
      // cost.total deltas; tokens its totalTokens deltas; skippedWakes counts the wakes the
      // cap kept from the model; overNotedAt marks the one reply the note rode that day.
      sql`CREATE TABLE IF NOT EXISTS sh_usage_day (
        day TEXT PRIMARY KEY,
        costUsd REAL NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0,
        skippedWakes INTEGER NOT NULL DEFAULT 0,
        overNotedAt INTEGER,
        updatedAt INTEGER NOT NULL
      )`;
      // The last cumulative pi.usage total observed (budget.ts observe()): one row, and the
      // growth against it is what lands in today's row.
      sql`CREATE TABLE IF NOT EXISTS sh_usage_cursor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        costUsd REAL NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0,
        updatedAt INTEGER NOT NULL
      )`;
    },
  },
  {
    // Relay: handoff briefs and continuing on the previous branch (issue #8, spec §5.3,
    // steward.md §2.6). The worker rows learn their relay parent and the last-reported
    // context usage; summary updates become versioned (last 5 kept; every 10th update is
    // prompted as a from-scratch rewrite — steward.md §2.6's anti-drift rule). Existing
    // threads keep their current summary: it enters history as version 1 on the next
    // update, so the cumulative counter never reads zero on a thread with a past.
    // Numbered 016: main's #46/#19/#10/#28 took 013×2, 014, and 015; ids are unique, which
    // is what the ledger keys on — the number keeps the order readable.
    id: "016_relay_handoff",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN parentWorker TEXT`;
        sql`ALTER TABLE sh_worker ADD COLUMN contextPercent INTEGER`;
      });
      sql`CREATE TABLE IF NOT EXISTS sh_thread_summary (
        threadId TEXT NOT NULL,
        version INTEGER NOT NULL,
        summary TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (threadId, version)
      )`;
    },
  },
  {
    // Offline dispatch (issue #14, protocol §7.3): the held-command ask. `outbox.held` parks
    // a start_worker (or resume send) written at an offline machine until the owner answers
    // (deliver refuses it); `sh_worker.unreachable` marks in-flight workers during a drop
    // (a flag — the connector's hello snapshot re-states the truth); `sh_machine.otherRunning`
    // counts worker slots the ledger does not track; `sh_offline_dispatch` binds each ask
    // card to exactly one command. `sh_notify.dueAt` carries the machine-status debounce:
    // 004's CREATE TABLE already has it on fresh databases, and the ALTER below adds it to
    // every deployment that ran the pre-#14 004 — the exact 010_history_relay_cursor hazard
    // this file documents (PR #51 review finding 1). Numbered 017: #13/#19 took the two
    // 013s, #10 took 014, #28 took 015_budget, #8 took 016_relay_handoff; ids are unique
    // strings, which is what the migration ledger keys on.
    id: "017_offline_dispatch",
    up: (sql) => {
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_notify ADD COLUMN dueAt INTEGER`; });
      ignoringDuplicateColumn(() => { sql`ALTER TABLE outbox ADD COLUMN held INTEGER NOT NULL DEFAULT 0`; });
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_worker ADD COLUMN unreachable INTEGER NOT NULL DEFAULT 0`; });
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_machine ADD COLUMN otherRunning INTEGER NOT NULL DEFAULT 0`; });
      sql`CREATE TABLE IF NOT EXISTS sh_offline_dispatch (
        cmdId TEXT PRIMARY KEY, threadId TEXT NOT NULL, deviceId TEXT NOT NULL,
        input TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'offered', choices TEXT
      )`;
    },
  },
  {
    // The PR consent gate (issue #21, spike-conclusions §2): one row per done report that
    // offered [同意]/[先不要]. The tap is recorded here; the machine work is the `pr_worker`
    // command (cmdId + attempts, so a retry click after a failure sends a fresh command);
    // the asynchronous result lands back on the same row (url / failure) so a repeated
    // click can answer honestly. sh_notify gains a payload column: pr cards render from
    // event data (url / stage / message) that belongs to the intent itself, not to whatever
    // ledger row a later renderer might still find. Numbered 018: #14's offline dispatch
    // took 017 on main; ids are unique strings, which is what the migration ledger keys on.
    id: "018_pr_consent",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_pr_consent (
        workerId TEXT NOT NULL,
        seq INTEGER NOT NULL,
        threadId TEXT NOT NULL,
        decision TEXT NOT NULL,
        cmdId TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        url TEXT,
        failure TEXT,
        decidedAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY (workerId, seq)
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_pr_consent_cmd ON sh_pr_consent (cmdId)`;
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_notify ADD COLUMN payload TEXT`;
      });
    },
  },
  {
    // The web workspace (ADR-0001): the conversation the browser draws is the owner's
    // inputs (sh_inbound keeps their text from now on) plus the outbound rows; web requests
    // are made idempotent by the client's request id (sh_web_request). Existing messages
    // reappear in the transcript from the runs they started — less the routing note the
    // steward prepended to the run text, which was never the owner's words.
    id: "019_web_workspace",
    up: (sql) => {
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_inbound ADD COLUMN text TEXT`; });
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_inbound ADD COLUMN threadId TEXT`; });
      for (const run of sql<{ operationId: string; text: string }>`SELECT operationId, text FROM sh_run WHERE kind = 'user'`) {
        const text = run.text.replace(/^（系统注：[^\n]*）\n/, "");
        sql`UPDATE sh_inbound SET text = ${text} WHERE msgId = ${run.operationId.slice("user:".length)} AND text IS NULL`;
      }
      if (sql<{ id: string }>`SELECT id FROM _migrations WHERE id = '066_thread_pages_and_surface'`.length > 0) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_inbound ADD COLUMN surfaceScope TEXT NOT NULL DEFAULT 'both'`;
        });
        sql`CREATE INDEX IF NOT EXISTS idx_sh_inbound_thread_page ON sh_inbound (threadId, receivedAt DESC, msgId DESC)`;
        sql`CREATE INDEX IF NOT EXISTS idx_sh_inbound_surface_thread ON sh_inbound (threadId, receivedAt DESC) WHERE surfaceScope = 'thread'`;
        if (hasTable(sql, "sh_run")) {
          const runCols = new Set(
            sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_run')`.map((r) => r.name),
          );
          if (runCols.has("routedThreadId")) {
            sql`
              UPDATE sh_inbound
              SET threadId = (
                SELECT r.routedThreadId FROM sh_run r WHERE r.operationId = 'user:' || sh_inbound.msgId
              )
              WHERE threadId IS NULL
                AND EXISTS (
                  SELECT 1 FROM sh_run r
                  WHERE r.operationId = 'user:' || sh_inbound.msgId
                    AND r.routedThreadId IS NOT NULL
                )
            `;
          }
        }
      }
      sql`CREATE TABLE IF NOT EXISTS sh_web_request (
        id TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', createdAt INTEGER NOT NULL
      )`;
    },
  },
  {
    // The workspace's idempotent pairing mints (ADR-0001): a retried "add machine" request
    // gets the same one-time code back instead of a second one. The owner needs no row; the
    // deployment has one browser authority under ADR-0001.
    id: "020_web_owner",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_web_session (
        sid TEXT PRIMARY KEY, csrf TEXT NOT NULL,
        createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, lastSeenAt INTEGER NOT NULL
      )`; // 009_web's table, restated so this migration never depends on running after it
      sql`CREATE TABLE IF NOT EXISTS sh_web_pairing (id TEXT PRIMARY KEY, code TEXT NOT NULL, expiresAt INTEGER NOT NULL)`;
    },
  },
  {
    // WebAuthn/passkey login (a second proof of the same owner, ADR-0001 — not multi-user):
    // registered credentials, and the single-use nonce for the WebAuthn challenge token's own
    // HMAC (mintWebauthnChallenge/verifyWebauthnChallenge, web.ts). Unlike sh_web_link, the
    // nonce row is written once, at verify time — the challenge token is fully self-describing
    // (purpose/sid/expiry/nonce, all HMAC'd), so nothing needs a pre-registered row to be
    // meaningful, only to be spent exactly once (web.ts's #consumeWebauthnNonce). `rpId` is
    // recorded per credential (not just trusted from the live request at verify time) purely
    // as a diagnostic: WebAuthn ties a credential to the RP ID it was registered under, so if
    // the deployment's effective hostname ever changes, every passkey stops working, and this
    // column is what tells the owner why.
    id: "021_webauthn",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_web_credential (
        credentialId TEXT PRIMARY KEY,
        publicKeyCose TEXT NOT NULL,
        signCount INTEGER NOT NULL DEFAULT 0,
        label TEXT NOT NULL,
        transports TEXT,
        rpId TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        lastUsedAt INTEGER
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_web_webauthn_nonce (
        nonce TEXT PRIMARY KEY,
        usedAt INTEGER NOT NULL
      )`;
    },
  },
  {
    // Runtime model switching (issue #70): the Settings page picks provider + modelId (and
    // optionally baseUrl) without a redeploy. Both columns are nullable — a row seeded only
    // from MODEL_KEY or an older setModelConfig(provider, apiKey) call keeps modelId/baseUrl
    // NULL, and the deploy-config vars.STEWARD_MODEL still supplies them (legacy precedence,
    // steward.ts ensureRootModel). An explicit switch fills both, and from then on wins over
    // vars entirely — that's the whole point of a runtime switch.
    id: "021_model_switch",
    up: (sql) => {
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_model ADD COLUMN modelId TEXT`; });
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_model ADD COLUMN baseUrl TEXT`; });
    },
  },
  {
    // Per-provider keys (issue #74): the credential registry lives in sh_provider_key, one
    // sealed row per provider, so switching back to a provider never re-asks for its key.
    // sh_model id=0 stays the active selection and keeps mirroring the selected provider's
    // key in apiKeyEnc — a reader on pre-074 code (rollback to an older worker) still sees a
    // consistent provider+key pair. An existing install's key moves over on migration.
    id: "022_provider_keys",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_provider_key (
        provider TEXT PRIMARY KEY,
        apiKeyEnc TEXT NOT NULL,
        updatedAt INTEGER NOT NULL
      )`;
      sql`INSERT OR IGNORE INTO sh_provider_key (provider, apiKeyEnc, updatedAt)
        SELECT provider, apiKeyEnc, updatedAt FROM sh_model WHERE id = 0`;
    },
  },
  {
    id: "023_model_thinking",
    up: (sql) => {
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_model ADD COLUMN thinkingLevel TEXT`; });
    },
  },
  {
    id: "024_report_answer",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_report ADD COLUMN answer TEXT`;
      });
    },
  },
  {
    id: "025_browser_login",
    up: (sql) => {
      sql`CREATE TABLE sh_auth_deployment (id INTEGER PRIMARY KEY CHECK(id = 0), mode TEXT NOT NULL, secret TEXT)`;
      sql`CREATE TABLE sh_auth_password (id INTEGER PRIMARY KEY CHECK(id = 0), salt TEXT NOT NULL, digest TEXT NOT NULL, revision TEXT NOT NULL)`;
      sql`CREATE TABLE sh_auth_limit (bucket TEXT PRIMARY KEY, windowStart INTEGER NOT NULL, attempts INTEGER NOT NULL, failures INTEGER NOT NULL, blockedUntil INTEGER NOT NULL, expiresAt INTEGER NOT NULL)`;
    },
  },
  {
    // Direct worker chat (issue #84, ADR-0001, protocol §6.8): bookkeeping only — which
    // browser connection issued a web-direct `worker_cmd`, so the real `cmd_ack`/`cmd_result`
    // (never fabricated) can be relayed back once the connector answers. Same shape and
    // lifetime idea as `history_relay` (009): short-lived, cleaned up on terminal settlement
    // or on the browser connection closing. (Numbered 026: 025_browser_login took 025 first —
    // same precedent as 009_web vs 009_history_relay above.)
    id: "026_web_cmd_relay",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS web_cmd_relay (
        cmdId TEXT PRIMARY KEY,
        webConnId TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS web_cmd_relay_conn ON web_cmd_relay (webConnId)`;
    },
  },
  {
    // Memory trust boundary (notes.ts): a parked ("pressure") write now carries TWO intents
    // instead of the single overloaded `replaces` — `supersedes` (the old fact is no longer
    // true) and `evicts` (still true, only making room). The old column's contents were the
    // old single-intent list, so every backfilled row reads as a supersession: that was the
    // exact meaning of `replaces` for the correction path, and the only rows that could have
    // been pure evictions are re-resolved by the daily pass on its next run (the parked write
    // is still written; only which logged op its predecessor gets could differ).
    id: "027_note_intent",
    up: (sql) => {
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_note_pressure ADD COLUMN supersedes TEXT`; });
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_note_pressure ADD COLUMN evicts TEXT`; });
      sql`UPDATE sh_note_pressure SET supersedes = replaces WHERE supersedes IS NULL AND replaces IS NOT NULL`;
    },
  },
  {
    id: "028_web_push",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_push_sub (
        endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
        timeZone TEXT NOT NULL, quiet INTEGER NOT NULL, createdAt INTEGER NOT NULL
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_push_job (
        outboundId TEXT NOT NULL, endpoint TEXT NOT NULL REFERENCES sh_push_sub(endpoint) ON DELETE CASCADE,
        kind TEXT NOT NULL, createdAt INTEGER NOT NULL, dueAt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        sentAt INTEGER, PRIMARY KEY (outboundId, endpoint)
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_push_due ON sh_push_job (dueAt)`;
    },
  },
  {
    id: "029_saved_models",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_saved_model (
        provider TEXT NOT NULL, modelId TEXT NOT NULL, baseUrl TEXT,
        updatedAt INTEGER NOT NULL, PRIMARY KEY (provider, modelId)
      )`;
      sql`INSERT OR IGNORE INTO sh_saved_model (provider, modelId, baseUrl, updatedAt)
        SELECT provider, modelId, baseUrl, updatedAt FROM sh_model WHERE id = 0 AND modelId IS NOT NULL`;
    },
  },
  {
    id: "030_model_headers",
    up: (sql) => { ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_saved_model ADD COLUMN headersEnc TEXT`; }); },
  },
  {
    id: "031_verified_models",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_verified_model (
        provider TEXT NOT NULL, modelId TEXT NOT NULL, baseUrl TEXT NOT NULL,
        credentialHash TEXT NOT NULL, verifiedAt INTEGER NOT NULL,
        PRIMARY KEY (provider, modelId, baseUrl)
      )`;
    },
  },
  {
    id: "032_model_thinking_probe",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_model_thinking_probe (
        provider TEXT NOT NULL, modelId TEXT NOT NULL, baseUrl TEXT NOT NULL,
        credentialHash TEXT NOT NULL, levelsJson TEXT NOT NULL, probedAt INTEGER NOT NULL,
        PRIMARY KEY (provider, modelId, baseUrl)
      )`;
    },
  },
  {
    id: "033_model_thinking_declaration",
    up: (sql) => {
      sql`ALTER TABLE sh_saved_model ADD COLUMN thinkingJson TEXT`;
    },
  },
  {
    // Explicit owner-API commissions; polling is read-only and notices share a transaction
    // with the observation. Leases/generations reject cancelled or superseded reads.
    id: "034_pr_watches",
    up: (sql) => {
      sql`CREATE TABLE sh_pr_watch (
        id TEXT PRIMARY KEY, threadId TEXT NOT NULL, url TEXT NOT NULL, status TEXT NOT NULL,
        createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, intervalMs INTEGER NOT NULL,
        nextCheckAt INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
        head TEXT, observedState TEXT, checkedAt INTEGER, lastError TEXT,
        checks INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0
      )`;
      sql`CREATE INDEX sh_pr_watch_due ON sh_pr_watch(status, nextCheckAt)`;
      sql`CREATE TABLE sh_pr_watch_notice (
        id TEXT PRIMARY KEY, watchId TEXT NOT NULL, threadId TEXT NOT NULL, text TEXT NOT NULL, deliveredAt INTEGER
      )`;
      sql`CREATE INDEX sh_pr_watch_notice_due ON sh_pr_watch_notice(deliveredAt, id)`;
    },
  },
  {
    id: "035_pr_watch_evidence_mode",
    up: (sql) => {
      // Existing commissions retain their original evidence requirement. No implicit
      // downgrade when a credential cannot read Checks.
      sql`ALTER TABLE sh_pr_watch ADD COLUMN evidenceMode TEXT NOT NULL DEFAULT 'checks-and-statuses'`;
    },
  },
  {
    id: '036_pr_watch_approvals',
    up: sql => {
      sql`CREATE TABLE sh_pr_watch_approval (
        id TEXT PRIMARY KEY, sourceRef TEXT NOT NULL UNIQUE, taskId TEXT NOT NULL,
        request TEXT NOT NULL, command TEXT NOT NULL, status TEXT NOT NULL,
        createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, decidedBy TEXT, decidedAt INTEGER
      )`;
    },
  },
  {
    id: '037_model_drafts',
    up: sql => {
      sql`CREATE TABLE sh_model_generation (id INTEGER PRIMARY KEY CHECK(id = 0), generation INTEGER NOT NULL)`;
      sql`INSERT INTO sh_model_generation VALUES (0, 0)`;
      sql`CREATE TABLE sh_model_draft (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, modelId TEXT NOT NULL,
        revision INTEGER NOT NULL, generation INTEGER NOT NULL, payloadEnc TEXT NOT NULL,
        status TEXT NOT NULL, testError TEXT, levelsJson TEXT, updatedAt INTEGER NOT NULL,
        UNIQUE(provider, modelId)
      )`;
    },
  },
  {
    id: '038_agent_model_selection',
    up: sql => {
      sql`ALTER TABLE sh_machine ADD COLUMN modelCatalogs TEXT`;
      sql`ALTER TABLE sh_worker ADD COLUMN requestedModel TEXT`;
      sql`ALTER TABLE sh_worker ADD COLUMN modelSource TEXT NOT NULL DEFAULT 'agent-default'`;
      sql`ALTER TABLE sh_worker ADD COLUMN launchObservedModel TEXT`;
      sql`ALTER TABLE sh_worker ADD COLUMN lastObservedModel TEXT`;
      sql`CREATE TABLE sh_agent_model_default (deviceId TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(deviceId, agent))`;
    },
  },
  {
    // ADR-0008 Stage 1 (Plan C): bounded categorical labels on worker closing reports.
    // NULL = omitted (`undefined`), `"[]"` = explicitly empty `labels: []`.
    id: "039_report_labels",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_report ADD COLUMN labels TEXT`;
      });
    },
  },
  {
    // ADR-0008 Stage 2 (Plan B): boolean-only capability summary for registered Directories.
    // Script contents and machine-local hook paths never leave the connector.
    id: "040_repo_hook_capabilities",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_repo ADD COLUMN capabilityKind TEXT NOT NULL DEFAULT 'git'`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_repo ADD COLUMN hasSetupHook INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_repo ADD COLUMN hasArchiveHook INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_repo ADD COLUMN approved INTEGER NOT NULL DEFAULT 0`;
      });
    },
  },
  {
    // ADR-0008 Stage 3 (Plan A v1): same-machine read-only worker proposals (`readonly_probe`),
    // `sibling` lineage isolation (`workerRelation`, `proposalDepth`), and explicit per-agent
    // capability maps (`agentCapabilities`) so Steward routes probes strictly to `readonly: true`.
    id: "041_readonly_proposals",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_machine ADD COLUMN agentCapabilities TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN workerRelation TEXT NOT NULL DEFAULT 'relay'`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN proposalDepth INTEGER NOT NULL DEFAULT 0`;
      });
      sql`CREATE TABLE IF NOT EXISTS sh_proposal (
        id TEXT PRIMARY KEY,
        workerId TEXT NOT NULL,
        seq INTEGER NOT NULL,
        threadId TEXT NOT NULL,
        kind TEXT NOT NULL,
        proposalKey TEXT NOT NULL,
        dedupeKey TEXT NOT NULL UNIQUE,
        targetRepoRef TEXT NOT NULL,
        targetRepoId TEXT,
        targetDeviceId TEXT,
        selectedAgent TEXT,
        prompt TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        rejectCode TEXT,
        spawnedWorkerId TEXT,
        cmdId TEXT,
        createdAt INTEGER NOT NULL,
        expiresAt INTEGER,
        decidedBy TEXT,
        decidedAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_proposal_thread ON sh_proposal (threadId, createdAt)`;
      sql`CREATE INDEX IF NOT EXISTS sh_proposal_worker ON sh_proposal (workerId, createdAt)`;
      sql`CREATE INDEX IF NOT EXISTS sh_proposal_pending ON sh_proposal (status, expiresAt)`;
    },
  },
  {
    // Worktree diff & Thread archive cleanup lifecycle: tracks whether each worker's isolated
    // Git worktree is active, cleaning, cleaned, cleanup_blocked, or none.
    id: "042_worktree_lifecycle",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN worktreeStatus TEXT NOT NULL DEFAULT 'active'`;
      });
    },
  },
  {
    // Ambient Memory & Skill Closed Loop: lightweight per-repo skill index + pi project trust
    // cached on sh_repo for deterministic dispatch injection, plus sh_skill_offer for
    // high-friction post-run skill proposals awaiting owner 1-tap consent.
    id: "043_ambient_memory_and_skill_loop",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_repo ADD COLUMN projectApproved INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_repo ADD COLUMN skillIndexJson TEXT NOT NULL DEFAULT '[]'`;
      });
      sql`CREATE TABLE IF NOT EXISTS sh_skill_offer (
        id TEXT PRIMARY KEY,
        workerId TEXT NOT NULL UNIQUE,
        threadId TEXT NOT NULL,
        deviceId TEXT NOT NULL,
        repoId TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT 'agents-skill',
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        summaryJson TEXT NOT NULL DEFAULT '[]',
        markdown TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'offered',
        savedPath TEXT,
        savedSha256 TEXT,
        failureReason TEXT,
        createdAt INTEGER NOT NULL,
        decidedAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_skill_offer_repo_created ON sh_skill_offer (repoId, createdAt DESC)`;
      sql`CREATE INDEX IF NOT EXISTS sh_skill_offer_thread ON sh_skill_offer (threadId)`;
      sql`CREATE INDEX IF NOT EXISTS sh_skill_offer_status ON sh_skill_offer (status)`;
    },
  },
  {
    // PR Watch Read-Only CI Failure Log Triage & Diagnosis (Direction A):
    // Standalone per-(watchId, head) diagnostic snapshot and optional zero-tool L2 root-cause
    // summary. Keeps sh_pr_watch columns untouched and preserves historical commit failures.
    id: "044_pr_watch_failure_diagnostics",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_pr_watch_diagnosis (
        watchId TEXT NOT NULL,
        head TEXT NOT NULL,
        snapshotJson TEXT NOT NULL,
        diagnosisJson TEXT,
        diagnosisStatus TEXT NOT NULL DEFAULT 'none',
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY (watchId, head)
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_pr_watch_diagnosis_watch ON sh_pr_watch_diagnosis (watchId, updatedAt DESC)`;
    },
  },
  {
    // PR Watch Read-Only Review Feedback & Merge Conflict Triage (Direction B):
    // Adds optional watchGoal ('ci_pass' | 'merged') on sh_pr_watch and standalone sh_pr_watch_feedback
    // storing latest mergeability, trusted review decision, monotonic cursor, and bounded triage.
    id: "045_pr_watch_review_and_conflict",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_pr_watch ADD COLUMN watchGoal TEXT NOT NULL DEFAULT 'ci_pass'`;
      });
      sql`CREATE TABLE IF NOT EXISTS sh_pr_watch_feedback (
        watchId TEXT PRIMARY KEY,
        head TEXT NOT NULL,
        baseRef TEXT,
        baseSha TEXT,
        headRef TEXT,
        mergeState TEXT NOT NULL DEFAULT 'unknown',
        reviewDecision TEXT NOT NULL DEFAULT 'none',
        reviewCursor TEXT NOT NULL DEFAULT '0:0',
        snapshotJson TEXT NOT NULL,
        triageJson TEXT,
        triageStatus TEXT NOT NULL DEFAULT 'none',
        updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_pr_watch_feedback_updated ON sh_pr_watch_feedback (updatedAt DESC)`;
    },
  },
  {
    // Web Workspace Global Search (Command-K, Stage 1):
    // Trigram FTS5 indexes over owner-authorized messages (`sh_message_fts`) and full worker
    // closing reports (`sh_report_fts`), trigger-synced with idempotent backfill. Private
    // outbound rows (`json_extract(payload, '$.private') != 0`) are physically excluded at
    // write/backfill time and re-checked in TypeScript at read time.
    id: "046_workspace_search_fts",
    up: (sql) => {
      sql`CREATE VIRTUAL TABLE IF NOT EXISTS sh_message_fts USING fts5(
        docKey UNINDEXED,
        role UNINDEXED,
        threadId UNINDEXED,
        ts UNINDEXED,
        body,
        tokenize='trigram'
      )`;

      const inboundCols = new Set(
        sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_inbound')`.map((r) => r.name),
      );
      if (inboundCols.has("ownerAuthorized") && inboundCols.has("text") && inboundCols.has("threadId")) {
        sql`CREATE TRIGGER IF NOT EXISTS sh_message_fts_in_ai AFTER INSERT ON sh_inbound
          WHEN new.ownerAuthorized = 1 AND new.text IS NOT NULL AND length(trim(new.text)) > 0
        BEGIN
          INSERT INTO sh_message_fts (docKey, role, threadId, ts, body)
          VALUES ('in:' || new.channel || ':' || new.msgId, 'user', new.threadId, new.receivedAt, new.text);
        END`;

        sql`CREATE TRIGGER IF NOT EXISTS sh_message_fts_in_au AFTER UPDATE OF text, ownerAuthorized, threadId ON sh_inbound BEGIN
          DELETE FROM sh_message_fts WHERE docKey = 'in:' || old.channel || ':' || old.msgId;
          INSERT INTO sh_message_fts (docKey, role, threadId, ts, body)
          SELECT 'in:' || new.channel || ':' || new.msgId, 'user', new.threadId, new.receivedAt, new.text
          WHERE new.ownerAuthorized = 1 AND new.text IS NOT NULL AND length(trim(new.text)) > 0;
        END`;

        sql`CREATE TRIGGER IF NOT EXISTS sh_message_fts_in_ad AFTER DELETE ON sh_inbound BEGIN
          DELETE FROM sh_message_fts WHERE docKey = 'in:' || old.channel || ':' || old.msgId;
        END`;
      }

      sql`CREATE TRIGGER IF NOT EXISTS sh_message_fts_out_ai AFTER INSERT ON sh_outbound
        WHEN json_valid(new.payload) AND COALESCE(json_extract(new.payload, '$.private'), 0) = 0
      BEGIN
        INSERT INTO sh_message_fts (docKey, role, threadId, ts, body)
        SELECT
          'out:' || new.id,
          'assistant',
          new.threadId,
          new.createdAt,
          trim(
            COALESCE(json_extract(new.payload, '$.text'), '') || char(10) ||
            COALESCE(json_extract(new.payload, '$.card.text'), '') || char(10) ||
            COALESCE(json_extract(new.payload, '$.card.title'), '') || char(10) ||
            COALESCE(json_extract(new.payload, '$.card'), '')
          )
        WHERE length(
          trim(
            COALESCE(json_extract(new.payload, '$.text'), '') ||
            COALESCE(json_extract(new.payload, '$.card.text'), '') ||
            COALESCE(json_extract(new.payload, '$.card.title'), '') ||
            COALESCE(json_extract(new.payload, '$.card'), '')
          )
        ) > 0;
      END`;

      sql`CREATE TRIGGER IF NOT EXISTS sh_message_fts_out_au AFTER UPDATE OF payload, threadId ON sh_outbound BEGIN
        DELETE FROM sh_message_fts WHERE docKey = 'out:' || old.id;
        INSERT INTO sh_message_fts (docKey, role, threadId, ts, body)
        SELECT
          'out:' || new.id,
          'assistant',
          new.threadId,
          new.createdAt,
          trim(
            COALESCE(json_extract(new.payload, '$.text'), '') || char(10) ||
            COALESCE(json_extract(new.payload, '$.card.text'), '') || char(10) ||
            COALESCE(json_extract(new.payload, '$.card.title'), '') || char(10) ||
            COALESCE(json_extract(new.payload, '$.card'), '')
          )
        WHERE json_valid(new.payload)
          AND COALESCE(json_extract(new.payload, '$.private'), 0) = 0
          AND length(
            trim(
              COALESCE(json_extract(new.payload, '$.text'), '') ||
              COALESCE(json_extract(new.payload, '$.card.text'), '') ||
              COALESCE(json_extract(new.payload, '$.card.title'), '') ||
              COALESCE(json_extract(new.payload, '$.card'), '')
            )
          ) > 0;
      END`;

      sql`CREATE TRIGGER IF NOT EXISTS sh_message_fts_out_ad AFTER DELETE ON sh_outbound BEGIN
        DELETE FROM sh_message_fts WHERE docKey = 'out:' || old.id;
      END`;

      if (inboundCols.has("ownerAuthorized") && inboundCols.has("text") && inboundCols.has("threadId")) {
        sql`INSERT INTO sh_message_fts (docKey, role, threadId, ts, body)
          SELECT 'in:' || i.channel || ':' || i.msgId, 'user', i.threadId, i.receivedAt, i.text
          FROM sh_inbound i
          WHERE i.ownerAuthorized = 1
            AND i.text IS NOT NULL
            AND length(trim(i.text)) > 0
            AND NOT EXISTS (
              SELECT 1 FROM sh_message_fts f WHERE f.docKey = 'in:' || i.channel || ':' || i.msgId
            )`;
      }

      sql`INSERT INTO sh_message_fts (docKey, role, threadId, ts, body)
        SELECT
          'out:' || o.id,
          'assistant',
          o.threadId,
          o.createdAt,
          trim(
            COALESCE(json_extract(o.payload, '$.text'), '') || char(10) ||
            COALESCE(json_extract(o.payload, '$.card.text'), '') || char(10) ||
            COALESCE(json_extract(o.payload, '$.card.title'), '') || char(10) ||
            COALESCE(json_extract(o.payload, '$.card'), '')
          )
        FROM sh_outbound o
        WHERE json_valid(o.payload)
          AND COALESCE(json_extract(o.payload, '$.private'), 0) = 0
          AND length(
            trim(
              COALESCE(json_extract(o.payload, '$.text'), '') ||
              COALESCE(json_extract(o.payload, '$.card.text'), '') ||
              COALESCE(json_extract(o.payload, '$.card.title'), '') ||
              COALESCE(json_extract(o.payload, '$.card'), '')
            )
          ) > 0
          AND NOT EXISTS (
            SELECT 1 FROM sh_message_fts f WHERE f.docKey = 'out:' || o.id
          )`;

      sql`CREATE VIRTUAL TABLE IF NOT EXISTS sh_report_fts USING fts5(
        workerId UNINDEXED,
        seq UNINDEXED,
        threadId UNINDEXED,
        ts UNINDEXED,
        body,
        tokenize='trigram'
      )`;

      sql`CREATE TRIGGER IF NOT EXISTS sh_report_fts_ai AFTER INSERT ON sh_report BEGIN
        INSERT INTO sh_report_fts (workerId, seq, threadId, ts, body)
        VALUES (
          new.workerId,
          new.seq,
          new.threadId,
          new.receivedAt,
          COALESCE(new.summary, '') || char(10) ||
          COALESCE(new.answer, '') || char(10) ||
          COALESCE(new.question, '') || char(10) ||
          COALESCE(new.decisions, '') || char(10) ||
          COALESCE(new.leftovers, '') || char(10) ||
          COALESCE(new.changes, '') || char(10) ||
          COALESCE(new.next, '')
        );
      END`;

      sql`CREATE TRIGGER IF NOT EXISTS sh_report_fts_au AFTER UPDATE OF summary, answer, question, decisions, leftovers, changes, next ON sh_report BEGIN
        DELETE FROM sh_report_fts WHERE workerId = old.workerId AND CAST(seq AS INTEGER) = old.seq;
        INSERT INTO sh_report_fts (workerId, seq, threadId, ts, body)
        VALUES (
          new.workerId,
          new.seq,
          new.threadId,
          new.receivedAt,
          COALESCE(new.summary, '') || char(10) ||
          COALESCE(new.answer, '') || char(10) ||
          COALESCE(new.question, '') || char(10) ||
          COALESCE(new.decisions, '') || char(10) ||
          COALESCE(new.leftovers, '') || char(10) ||
          COALESCE(new.changes, '') || char(10) ||
          COALESCE(new.next, '')
        );
      END`;

      sql`CREATE TRIGGER IF NOT EXISTS sh_report_fts_ad AFTER DELETE ON sh_report BEGIN
        DELETE FROM sh_report_fts WHERE workerId = old.workerId AND CAST(seq AS INTEGER) = old.seq;
      END`;

      sql`INSERT INTO sh_report_fts (workerId, seq, threadId, ts, body)
        SELECT
          r.workerId,
          r.seq,
          r.threadId,
          r.receivedAt,
          COALESCE(r.summary, '') || char(10) ||
          COALESCE(r.answer, '') || char(10) ||
          COALESCE(r.question, '') || char(10) ||
          COALESCE(r.decisions, '') || char(10) ||
          COALESCE(r.leftovers, '') || char(10) ||
          COALESCE(r.changes, '') || char(10) ||
          COALESCE(r.next, '')
        FROM sh_report r
        WHERE NOT EXISTS (
          SELECT 1 FROM sh_report_fts f WHERE f.workerId = r.workerId AND CAST(f.seq AS INTEGER) = r.seq
        )`;
    },
  },
  {
    // Direction D Stage 1: Fine-grained Steward spend attribution (`sh_usage_event`),
    // physically isolated Worker execution usage ledger (`sh_worker_usage`, keyed idempotently
    // on `(workerId, seq)` so replays never double-count and `resume` turns never overwrite
    // prior usage in `lastProgress`), plus live context-window & compaction columns on `sh_worker`.
    id: "047_telemetry_and_worker_context",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_usage_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        day TEXT NOT NULL,
        at INTEGER NOT NULL,
        category TEXT NOT NULL,
        kind TEXT NOT NULL,
        operationId TEXT,
        threadId TEXT,
        repoId TEXT,
        workerId TEXT,
        watchId TEXT,
        provider TEXT,
        modelId TEXT,
        costUsd REAL NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_usage_event_day ON sh_usage_event(day, category)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_usage_event_thread ON sh_usage_event(threadId, at DESC) WHERE threadId IS NOT NULL`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_usage_event_repo ON sh_usage_event(repoId, day) WHERE repoId IS NOT NULL`;

      sql`CREATE TABLE IF NOT EXISTS sh_worker_usage (
        workerId TEXT NOT NULL,
        seq INTEGER NOT NULL,
        day TEXT NOT NULL,
        at INTEGER NOT NULL,
        threadId TEXT NOT NULL,
        deviceId TEXT NOT NULL,
        repoId TEXT,
        agent TEXT NOT NULL,
        outcome TEXT NOT NULL,
        inputTokens INTEGER NOT NULL DEFAULT 0,
        outputTokens INTEGER NOT NULL DEFAULT 0,
        totalTokens INTEGER NOT NULL DEFAULT 0,
        costUsd REAL,
        PRIMARY KEY (workerId, seq)
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_worker_usage_day ON sh_worker_usage(day)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_worker_usage_thread ON sh_worker_usage(threadId, at DESC)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_worker_usage_repo ON sh_worker_usage(repoId, day) WHERE repoId IS NOT NULL`;

      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN contextTokens INTEGER`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN contextWindow INTEGER`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN compactionCount INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN lastToolDurationMs INTEGER`;
      });
    },
  },
  {
    // Direction E: Cache local repository write policy (`writeIsolation`, `writeConcurrency`)
    // on `sh_repo` so the Web Control Plane and Machines view can display repo isolation &
    // concurrency badges even when a machine is offline, while keeping mutations strictly
    // CLI-only (`otto repo-config`) per ADR-0008.
    id: "048_repo_policy_and_worktree_audit",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_repo ADD COLUMN writeIsolation TEXT NOT NULL DEFAULT 'worktree'`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_repo ADD COLUMN writeConcurrency TEXT NOT NULL DEFAULT 'parallel'`;
      });
      const repoCols = new Set(
        sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_repo')`.map((r) => r.name),
      );
      if (repoCols.has("capabilityKind")) {
        sql`
          UPDATE sh_repo
          SET writeIsolation = 'in-place', writeConcurrency = 'serial'
          WHERE capabilityKind = 'plain' AND writeIsolation = 'worktree'
        `;
      }
    },
  },
  {
    // Cross-session skill pattern mining & incremental skill update offers:
    // lets sh_skill_offer distinguish new skill creation ('create') from incremental revisions
    // to an existing .agents/skills/<slug>/SKILL.md ('update'), along with cross-session
    // evidence counts, summary, and baseSha256.
    id: "049_skill_offer_mode_and_evidence",
    up: (sql) => {
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_skill_offer ADD COLUMN offerKind TEXT NOT NULL DEFAULT 'create'`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_skill_offer ADD COLUMN evidenceCount INTEGER NOT NULL DEFAULT 1`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_skill_offer ADD COLUMN evidenceSummary TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_skill_offer ADD COLUMN baseSha256 TEXT`;
      });
    },
  },
  {
    // Agent Autoloop Adoptions Stage 1: Dual-granularity quota cooldown hold (`sh_agent_cooldown`),
    // keyed on `(deviceId, scopeKey)` (`pi:<provider>` for multi-provider `pi`, `agent:<kind>`
    // for standalone CLIs). Parks rate-limited workers in `idle` (`error:rate_limited`) without
    // burning auto-resume budgets or marking sessions `broken`, dedupes notifications per window,
    // and wakes/resumes parked sessions when `limitedUntil` expires.
    id: "050_quota_hold_and_cooldown",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_agent_cooldown (
        deviceId TEXT NOT NULL,
        scopeKey TEXT NOT NULL,
        agent TEXT NOT NULL,
        provider TEXT,
        limitedUntil INTEGER NOT NULL,
        reason TEXT,
        parkedWorkerIdsJson TEXT NOT NULL DEFAULT '[]',
        notifiedBucket INTEGER,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY (deviceId, scopeKey)
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_agent_cooldown_due ON sh_agent_cooldown (limitedUntil)`;
    },
  },
  {
    // Agent Autoloop Adoptions Stage 3: Zero-token local probes (`kind = 'probe'`, `probeName`,
    // `deviceId`, `pausedUntil` on `sh_routine`; `approvedProbes` on `sh_machine`), cross-turn
    // autonomous loop circuit breaker (`autoHops <= 8` on `sh_wake`, `sh_run`, `sh_thread`),
    // and synchronous HMAC webhook sources (`sh_inbound_source`) + paused `sh_skipped_event` replay.
    id: "051_probes_autohops_and_replay",
    up: (sql) => {
      if (hasTable(sql, "sh_machine")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_machine ADD COLUMN approvedProbes TEXT`;
        });
      }
      if (hasTable(sql, "sh_routine")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_routine ADD COLUMN probeName TEXT`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_routine ADD COLUMN deviceId TEXT`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_routine ADD COLUMN pausedUntil INTEGER`;
        });
      }
      if (hasTable(sql, "sh_wake")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_wake ADD COLUMN autoHops INTEGER NOT NULL DEFAULT 0`;
        });
      }
      if (hasTable(sql, "sh_run")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_run ADD COLUMN autoHops INTEGER NOT NULL DEFAULT 0`;
        });
      }
      if (hasTable(sql, "sh_thread")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_thread ADD COLUMN autoHops INTEGER NOT NULL DEFAULT 0`;
        });
      }
      sql`CREATE TABLE IF NOT EXISTS sh_inbound_source (
        source TEXT PRIMARY KEY,
        secretEnc TEXT NOT NULL,
        pausedUntil INTEGER,
        updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_skipped_event (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        eventKey TEXT NOT NULL UNIQUE,
        summary TEXT NOT NULL,
        payloadJson TEXT NOT NULL,
        receivedAt INTEGER NOT NULL,
        replayedAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS sh_skipped_event_replay ON sh_skipped_event (replayedAt, receivedAt)`;
    },
  },
  {
    // Agent Autoloop Adoptions Stage 4: PR Watch stuck detection (`stateSince`, `stuckNotifiedHead`,
    // `blindReviewStatus` on `sh_pr_watch`) and zero-checkout blind PR review ledger (`sh_pr_blind_review`).
    id: "052_pr_watch_stuck_and_review",
    up: (sql) => {
      if (hasTable(sql, "sh_pr_watch")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_pr_watch ADD COLUMN stateSince INTEGER`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_pr_watch ADD COLUMN stuckNotifiedHead TEXT`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_pr_watch ADD COLUMN blindReviewStatus TEXT`;
        });
      }
      sql`CREATE TABLE IF NOT EXISTS sh_pr_blind_review (
        watchId TEXT NOT NULL,
        head TEXT NOT NULL,
        reviewerAgent TEXT NOT NULL,
        authorAgent TEXT,
        diffStatJson TEXT NOT NULL,
        reviewJson TEXT,
        status TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY (watchId, head)
      )`;
    },
  },
  {
    // Agent Autoloop Adoptions Stage 5: Multi-channel signed outbound webhooks (`sh_outbound_webhook`).
    id: "053_outbound_webhooks",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_outbound_webhook (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        url TEXT NOT NULL,
        secretEnc TEXT,
        eventsJson TEXT NOT NULL DEFAULT '["*"]',
        enabled INTEGER NOT NULL DEFAULT 1,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      )`;
    },
  },
  {
    // Multi-Agent Orchestration Stage 1: Role profiles (`sh_agent_profile`) and cloud
    // blueprint / cross-machine patch artifacts (`sh_artifact`).
    id: "054_agent_profiles_and_artifacts",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_agent_profile (
        profileId TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        roleKind TEXT NOT NULL,
        notes TEXT NOT NULL,
        deviceHint TEXT,
        agent TEXT NOT NULL,
        model TEXT,
        reasoningEffort TEXT,
        defaultMode TEXT NOT NULL DEFAULT 'write',
        fallbackProfilesJson TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_artifact (
        artifactId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        workerId TEXT,
        kind TEXT NOT NULL,
        baseSha TEXT,
        headSha TEXT,
        summary TEXT NOT NULL,
        filesJson TEXT NOT NULL DEFAULT '[]',
        content TEXT NOT NULL,
        byteLength INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_artifact_thread ON sh_artifact (threadId, kind, createdAt)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_artifact_worker ON sh_artifact (workerId, kind, createdAt)`;
      if (hasTable(sql, "sh_machine")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_machine ADD COLUMN agentAuthStatus TEXT`;
        });
      }
      if (hasTable(sql, "sh_worker")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_worker ADD COLUMN profileId TEXT`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_worker ADD COLUMN blueprintArtifactId TEXT`;
        });
      }
    },
  },
  {
    // Multi-Agent Orchestration Stage 2: Peer advisor second-opinion metadata (`consultMetaJson`
    // on `sh_proposal`) and competitive blind committee runs (`sh_committee_run`).
    id: "055_advisor_and_committee",
    up: (sql) => {
      if (hasTable(sql, "sh_proposal")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_proposal ADD COLUMN consultMetaJson TEXT`;
        });
      }
      sql`CREATE TABLE IF NOT EXISTS sh_committee_run (
        committeeId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        repoId TEXT,
        topic TEXT NOT NULL,
        memberWorkerIdsJson TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        createdAt INTEGER NOT NULL,
        completedAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_committee_thread ON sh_committee_run (threadId, status)`;
    },
  },
  {
    // Multi-Agent Orchestration Stage 3: `pending_review` warm-hold, deterministic local gate
    // receipts (`gateReceiptJson`), and context-blind cross-engine `verifier` reviews (`sh_gate_review`).
    id: "056_quality_gates_and_warm_repair",
    up: (sql) => {
      if (hasTable(sql, "sh_worker")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_worker ADD COLUMN gateStatus TEXT NOT NULL DEFAULT 'none'`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_worker ADD COLUMN repairRound INTEGER NOT NULL DEFAULT 0`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_worker ADD COLUMN contractJson TEXT`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_worker ADD COLUMN recipe TEXT`;
        });
      }
      if (hasTable(sql, "sh_report")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_report ADD COLUMN gateReceiptJson TEXT`;
        });
      }
      sql`CREATE TABLE IF NOT EXISTS sh_gate_review (
        reviewId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        builderWorkerId TEXT NOT NULL,
        builderSeq INTEGER NOT NULL,
        verifierWorkerId TEXT NOT NULL UNIQUE,
        round INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        verdictJson TEXT,
        createdAt INTEGER NOT NULL,
        completedAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_gate_review_builder ON sh_gate_review (builderWorkerId, builderSeq)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_gate_review_thread ON sh_gate_review (threadId, status)`;
    },
  },
  {
    // Multi-Agent Orchestration Stage 4: Parallel fan-out (`split` / `pipeline` / `race`) and
    // cross-machine temporary integration worktree pre-merge trial (`sh_parallel_group`).
    id: "057_parallel_fanout_and_premerge",
    up: (sql) => {
      if (hasTable(sql, "sh_worker")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_worker ADD COLUMN groupId TEXT`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_worker ADD COLUMN legRole TEXT`;
        });
      }
      sql`CREATE TABLE IF NOT EXISTS sh_parallel_group (
        groupId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        repoRef TEXT NOT NULL,
        topology TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        architectWorkerId TEXT,
        legWorkerIdsJson TEXT NOT NULL DEFAULT '[]',
        pendingLegsJson TEXT,
        verifyCommandsJson TEXT,
        keepBranchName TEXT,
        integrationDeviceId TEXT,
        integrationRepoId TEXT,
        baseSha TEXT,
        premergeResultJson TEXT,
        winnerWorkerId TEXT,
        integrationAttempts INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL,
        completedAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_parallel_group_thread ON sh_parallel_group (threadId, status)`;
    },
  },
  {
    id: "058_session_auth_method",
    up(sql) {
      // S3: track how each browser session authenticated so one-time link exchanges
      // are never treated as recent password/passkey re-authentication for WebAuthn changes.
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_web_session ADD COLUMN authMethod TEXT NOT NULL DEFAULT 'link'`;
      });
    },
  },
  {
    id: "059_retention_and_search_perf",
    up(sql) {
      // Indexes for retention pruning and latest-report lookup by thread.
      if (hasTable(sql, "sh_report")) {
        sql`CREATE INDEX IF NOT EXISTS idx_sh_report_thread_received ON sh_report (threadId, receivedAt DESC, seq DESC)`;
      }
      if (hasTable(sql, "event_inbox")) {
        sql`CREATE INDEX IF NOT EXISTS idx_event_inbox_received ON event_inbox (receivedAt)`;
      }
      if (hasTable(sql, "outbox")) {
        sql`CREATE INDEX IF NOT EXISTS idx_outbox_state_created ON outbox (state, createdAt)`;
      }
      if (hasTable(sql, "sh_channel_log")) {
        sql`CREATE INDEX IF NOT EXISTS idx_sh_channel_log_ts ON sh_channel_log (ts)`;
      }
      // Rebuild sh_thread_fts triggers to key deletes/inserts on sh_thread.rowid so
      // updates and new reports delete in O(log N) instead of full-scanning UNINDEXED threadId.
      if (hasTable(sql, "sh_thread_fts") && hasTable(sql, "sh_thread") && hasTable(sql, "sh_report")) {
        sql`DROP TRIGGER IF EXISTS sh_thread_fts_ai`;
        sql`DROP TRIGGER IF EXISTS sh_thread_fts_au`;
        sql`DROP TRIGGER IF EXISTS sh_thread_fts_ad`;
        sql`DROP TRIGGER IF EXISTS sh_thread_fts_report`;
        sql`DELETE FROM sh_thread_fts`;
        sql`INSERT INTO sh_thread_fts (rowid, threadId, body)
          SELECT th.rowid, th.threadId,
            COALESCE(th.title, '') || ' ' || COALESCE(th.goal, '') || ' ' || COALESCE(th.summary, '') || ' ' ||
              COALESCE((SELECT r.summary FROM sh_report r WHERE r.threadId = th.threadId ORDER BY r.receivedAt DESC, r.seq DESC LIMIT 1), '')
          FROM sh_thread th`;
        sql`CREATE TRIGGER sh_thread_fts_ai AFTER INSERT ON sh_thread BEGIN
          INSERT INTO sh_thread_fts (rowid, threadId, body) VALUES (
            new.rowid,
            new.threadId,
            COALESCE(new.title, '') || ' ' || COALESCE(new.goal, '') || ' ' || COALESCE(new.summary, '')
          );
        END`;
        sql`CREATE TRIGGER sh_thread_fts_au AFTER UPDATE OF title, goal, summary ON sh_thread BEGIN
          DELETE FROM sh_thread_fts WHERE rowid = old.rowid;
          INSERT INTO sh_thread_fts (rowid, threadId, body) VALUES (
            new.rowid,
            new.threadId,
            COALESCE(new.title, '') || ' ' || COALESCE(new.goal, '') || ' ' || COALESCE(new.summary, '') || ' ' ||
              COALESCE((SELECT r.summary FROM sh_report r WHERE r.threadId = new.threadId ORDER BY r.receivedAt DESC, r.seq DESC LIMIT 1), '')
          );
        END`;
        sql`CREATE TRIGGER sh_thread_fts_ad AFTER DELETE ON sh_thread BEGIN
          DELETE FROM sh_thread_fts WHERE rowid = old.rowid;
        END`;
        sql`CREATE TRIGGER sh_thread_fts_report AFTER INSERT ON sh_report BEGIN
          DELETE FROM sh_thread_fts WHERE rowid = (SELECT rowid FROM sh_thread WHERE threadId = new.threadId);
          INSERT INTO sh_thread_fts (rowid, threadId, body) SELECT
            t.rowid,
            new.threadId,
            COALESCE(t.title, '') || ' ' || COALESCE(t.goal, '') || ' ' || COALESCE(t.summary, '') || ' ' || COALESCE(new.summary, '')
            FROM sh_thread t WHERE t.threadId = new.threadId;
        END`;
      }
    },
  },
  {
    id: "060_machine_and_worker_diagnostics",
    up(sql) {
      if (hasTable(sql, "sh_machine")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_machine ADD COLUMN lastDiagnosticJson TEXT`;
        });
      }
      if (hasTable(sql, "sh_worker")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_worker ADD COLUMN lastEventGapJson TEXT`;
        });
      }
    },
  },
  {
    id: "061_gate_review_verifier_reuse",
    up(sql) {
      // Allow a warm verifier worker session to conduct multiple incremental blind re-review rounds (Feature F8).
      if (!hasTable(sql, "sh_gate_review")) return;
      sql`CREATE TABLE sh_gate_review_v2 (
        reviewId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        builderWorkerId TEXT NOT NULL,
        builderSeq INTEGER NOT NULL,
        verifierWorkerId TEXT NOT NULL,
        round INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        verdictJson TEXT,
        createdAt INTEGER NOT NULL,
        completedAt INTEGER
      )`;
      sql`INSERT INTO sh_gate_review_v2 (
        reviewId, threadId, builderWorkerId, builderSeq, verifierWorkerId,
        round, status, verdictJson, createdAt, completedAt
      )
      SELECT reviewId, threadId, builderWorkerId, builderSeq, verifierWorkerId,
             round, status, verdictJson, createdAt, completedAt
      FROM sh_gate_review`;
      sql`DROP TABLE sh_gate_review`;
      sql`ALTER TABLE sh_gate_review_v2 RENAME TO sh_gate_review`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_gate_review_builder ON sh_gate_review (builderWorkerId, builderSeq)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_gate_review_thread ON sh_gate_review (threadId, status)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_gate_review_verifier ON sh_gate_review (verifierWorkerId, createdAt DESC)`;
    },
  },
  {
    id: "062_gate_review_base_seq",
    up(sql) {
      // N4: record the verifier's report seq floor when a gate review is opened so warm-reused
      // verifiers can never be adjudicated using a prior round's report.
      if (hasTable(sql, "sh_gate_review")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_gate_review ADD COLUMN verifierBaseSeq INTEGER NOT NULL DEFAULT 0`;
        });
      }
    },
  },
  {
    id: "063_device_outbox_cseq",
    up(sql) {
      // Persist per-device outbox cseq high-water mark so retention pruning old outbox rows
      // can never reset cseq back to 1 (which Connector drops as duplicate/stale).
      if (hasTable(sql, "device")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE device ADD COLUMN lastOutboxCseq INTEGER NOT NULL DEFAULT 0`;
        });
        if (hasTable(sql, "outbox")) {
          sql`
            UPDATE device
            SET lastOutboxCseq = MAX(
              COALESCE(lastOutboxCseq, 0),
              COALESCE((SELECT MAX(cseq) FROM outbox WHERE outbox.deviceId = device.deviceId), 0)
            )
          `;
        }
      }
    },
  },
  {
    id: "064_event_gap",
    up(sql) {
      // Durably persist accepted connector events_gap ranges alongside worker_ack.upTo BEFORE
      // sending events_ack so a transient failure on a buffered event inside [from..to] can
      // never lose the remaining evicted gap on later retries or DO restarts.
      sql`CREATE TABLE IF NOT EXISTS event_gap (
        workerId TEXT NOT NULL,
        fromSeq INTEGER NOT NULL,
        toSeq INTEGER NOT NULL,
        recordedAt INTEGER NOT NULL,
        PRIMARY KEY (workerId, fromSeq, toSeq)
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_event_gap_worker ON event_gap (workerId, fromSeq, toSeq)`;
    },
  },
  {
    id: "065_parallel_group_premerge_started_at",
    up(sql) {
      // Track when a parallel group actually entered `premerging` so long-running legs (>15m)
      // don't make a freshly started premerge look timed out while connectors are reconnecting.
      if (hasTable(sql, "sh_parallel_group")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_parallel_group ADD COLUMN premergeStartedAt INTEGER`;
        });
      }
    },
  },
  {
    id: "066_thread_pages_and_surface",
    up(sql) {
      let missingPrereq = false;
      if (hasTable(sql, "sh_thread")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_thread ADD COLUMN kind TEXT NOT NULL DEFAULT 'matter'`;
        });
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_thread ADD COLUMN pinnedRepoId TEXT`;
        });
      } else {
        missingPrereq = true;
      }
      if (hasTable(sql, "sh_outbound")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_outbound ADD COLUMN surfaceScope TEXT NOT NULL DEFAULT 'both'`;
        });
        sql`CREATE INDEX IF NOT EXISTS idx_sh_outbound_thread_page ON sh_outbound (threadId, createdAt DESC, id DESC)`;
        sql`CREATE INDEX IF NOT EXISTS idx_sh_outbound_surface_thread ON sh_outbound (threadId, createdAt DESC) WHERE surfaceScope = 'thread'`;
      } else {
        missingPrereq = true;
      }
      if (hasTable(sql, "sh_inbound")) {
        ignoringDuplicateColumn(() => {
          sql`ALTER TABLE sh_inbound ADD COLUMN surfaceScope TEXT NOT NULL DEFAULT 'both'`;
        });
        const inboundCols = new Set(
          sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_inbound')`.map((r) => r.name),
        );
        if (inboundCols.has("threadId") && inboundCols.has("ownerAuthorized") && inboundCols.has("text")) {
          sql`CREATE INDEX IF NOT EXISTS idx_sh_inbound_thread_page ON sh_inbound (threadId, receivedAt DESC, msgId DESC)`;
          sql`CREATE INDEX IF NOT EXISTS idx_sh_inbound_surface_thread ON sh_inbound (threadId, receivedAt DESC) WHERE surfaceScope = 'thread'`;
          if (hasTable(sql, "sh_run")) {
            const runCols = new Set(
              sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_run')`.map((r) => r.name),
            );
            if (runCols.has("routedThreadId")) {
              sql`
                UPDATE sh_inbound
                SET threadId = (
                  SELECT r.routedThreadId FROM sh_run r WHERE r.operationId = 'user:' || sh_inbound.msgId
                )
                WHERE threadId IS NULL
                  AND EXISTS (
                    SELECT 1 FROM sh_run r
                    WHERE r.operationId = 'user:' || sh_inbound.msgId
                      AND r.routedThreadId IS NOT NULL
                  )
              `;
            } else {
              missingPrereq = true;
            }
          } else {
            missingPrereq = true;
          }
        } else {
          missingPrereq = true;
        }
      } else {
        missingPrereq = true;
      }
      if (missingPrereq) return false;
    },
  },
  {
    id: "067_run_pi_session",
    up(sql) {
      if (!hasTable(sql, "sh_run")) return false;
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_run ADD COLUMN piSessionId TEXT NOT NULL DEFAULT '1'`;
      });
      sql`CREATE INDEX IF NOT EXISTS idx_sh_run_status_session ON sh_run (status, piSessionId, createdAt, operationId)`;
    },
  },
  {
    id: "068_thread_sessions",
    up(sql) {
      if (!hasTable(sql, "sh_thread") || !hasTable(sql, "sh_wake")) return false;
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN piSessionId TEXT`;
      });
      sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_thread_pi_session ON sh_thread (piSessionId) WHERE piSessionId IS NOT NULL`;
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN targetSession TEXT NOT NULL DEFAULT '1'`;
      });
      sql`CREATE INDEX IF NOT EXISTS idx_sh_wake_pending_target ON sh_wake (status, targetSession, kind, dueAt)`;
    },
  },
  {
    id: "069_subtopic_hardening",
    up(sql) {
      if (!hasTable(sql, "sh_thread") || !hasTable(sql, "sh_run") || !hasTable(sql, "sh_inbound") || !hasTable(sql, "sh_outbound")) {
        return false;
      }
      const inboundCols = new Set(sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_inbound')`.map((r) => r.name));
      const outboundCols = new Set(sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_outbound')`.map((r) => r.name));
      const runCols = new Set(sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_run')`.map((r) => r.name));
      if (!inboundCols.has("threadId") || !inboundCols.has("ownerAuthorized") || !inboundCols.has("text") || !inboundCols.has("surfaceScope") || !outboundCols.has("surfaceScope") || !runCols.has("routedThreadId")) {
        return false;
      }
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN archiving INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_run ADD COLUMN relaySource TEXT`;
      });
      sql`UPDATE sh_inbound SET surfaceScope = 'both' WHERE surfaceScope IS NULL OR surfaceScope != 'thread'`;
      sql`UPDATE sh_outbound SET surfaceScope = 'both' WHERE surfaceScope IS NULL OR surfaceScope != 'thread'`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_inbound_msg ON sh_inbound (msgId)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_inbound_home_all ON sh_inbound (receivedAt DESC, msgId DESC) WHERE ownerAuthorized = 1 AND text IS NOT NULL`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_inbound_home_focused ON sh_inbound (receivedAt DESC, msgId DESC) WHERE ownerAuthorized = 1 AND text IS NOT NULL AND surfaceScope = 'both'`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_outbound_home_all ON sh_outbound (createdAt DESC, id DESC)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_outbound_home_focused ON sh_outbound (createdAt DESC, id DESC) WHERE surfaceScope = 'both'`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_run_routed_thread ON sh_run (routedThreadId) WHERE routedThreadId IS NOT NULL`;
    },
  },
  {
    id: "070_resident_roles",
    up(sql) {
      if (
        !hasTable(sql, "sh_thread") ||
        !hasTable(sql, "sh_routine") ||
        !hasTable(sql, "sh_wake") ||
        !hasTable(sql, "sh_run") ||
        !hasTable(sql, "sh_inbound") ||
        !hasTable(sql, "sh_outbound") ||
        !hasTable(sql, "sh_note") ||
        !hasTable(sql, "sh_outbound_webhook")
      ) {
        return false;
      }
      const threadCols = new Set(sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_thread')`.map((r) => r.name));
      if (!threadCols.has("archived") || !threadCols.has("lastActivityAt")) {
        return false;
      }

      sql`CREATE TABLE IF NOT EXISTS sh_resident_role (
        roleId TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        soulText TEXT NOT NULL,
        piSessionId TEXT,
        scopeMode TEXT NOT NULL DEFAULT 'all_repos',
        scopedRepoIdsJson TEXT NOT NULL DEFAULT '[]',
        allowedToolPreset TEXT NOT NULL DEFAULT 'triage_readonly',
        workerProfileId TEXT,
        dailyTokenCap INTEGER,
        lastActiveAt INTEGER,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_role_slug_active ON sh_resident_role (slug) WHERE status != 'archived'`;
      sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_role_pi_session ON sh_resident_role (piSessionId) WHERE piSessionId IS NOT NULL`;

      sql`CREATE TABLE IF NOT EXISTS sh_role_suggestion (
        suggestionId TEXT PRIMARY KEY,
        roleId TEXT NOT NULL,
        dedupeKey TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        repoId TEXT,
        threadId TEXT,
        proposedActionJson TEXT,
        provenance TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        snoozedUntil INTEGER,
        quietUntil INTEGER,
        resolvedThreadId TEXT,
        createdAt INTEGER NOT NULL,
        decidedAt INTEGER
      )`;
      sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_role_suggestion_key ON sh_role_suggestion (roleId, dedupeKey)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_role_suggestion_list ON sh_role_suggestion (roleId, status, createdAt DESC)`;

      sql`CREATE TABLE IF NOT EXISTS sh_inbound_route (
        routeId TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        repoId TEXT,
        repoPattern TEXT NOT NULL DEFAULT '*',
        eventTypesJson TEXT NOT NULL DEFAULT '["*"]',
        targetRoleId TEXT NOT NULL,
        threadStrategy TEXT NOT NULL DEFAULT 'by_external_ref',
        priority INTEGER NOT NULL DEFAULT 100,
        enabled INTEGER NOT NULL DEFAULT 1,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_inbound_route_match ON sh_inbound_route (source, enabled, priority, routeId)`;

      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN ownerRoleId TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN externalRef TEXT`;
      });
      sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_thread_external_ref ON sh_thread (externalRef) WHERE externalRef IS NOT NULL AND archived = 0`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_thread_owner_role ON sh_thread (ownerRoleId, lastActivityAt DESC) WHERE ownerRoleId IS NOT NULL`;

      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_routine ADD COLUMN roleId TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN targetRoleId TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN relaySource TEXT`;
      });
      sql`CREATE INDEX IF NOT EXISTS idx_sh_wake_pending_role ON sh_wake (status, targetRoleId, dueAt) WHERE targetRoleId IS NOT NULL`;

      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_run ADD COLUMN roleId TEXT`;
      });
      sql`CREATE INDEX IF NOT EXISTS idx_sh_run_role ON sh_run (roleId, createdAt DESC) WHERE roleId IS NOT NULL`;

      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_inbound ADD COLUMN roleId TEXT`;
      });
      sql`CREATE INDEX IF NOT EXISTS idx_sh_inbound_role_page ON sh_inbound (roleId, receivedAt DESC, msgId DESC) WHERE roleId IS NOT NULL`;

      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_outbound ADD COLUMN roleId TEXT`;
      });
      sql`CREATE INDEX IF NOT EXISTS idx_sh_outbound_role_page ON sh_outbound (roleId, createdAt DESC, id DESC) WHERE roleId IS NOT NULL`;

      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_note ADD COLUMN scope_roleId TEXT`;
      });
      sql`CREATE INDEX IF NOT EXISTS idx_sh_note_role ON sh_note (scope_roleId, status) WHERE scope_roleId IS NOT NULL`;

      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_outbound_webhook ADD COLUMN roleFilterJson TEXT`;
      });
    },
  },
  {
    // ADR-0010 hardening: persist triggering threadId & event source repoId on sh_wake/sh_run
    // (binding wildcard route: provenance strictly to the triggering repository and preserving
    // routedThreadId for sessionless externalRef Threads), plus per-session usage cursors so
    // unattributed/concurrent syncUsage never drops or cross-attributes Role dailyTokenCap spend.
    id: "071_resident_roles_hardening",
    up: (sql) => {
      if (!hasTable(sql, "sh_wake") || !hasTable(sql, "sh_run") || !hasTable(sql, "sh_usage_cursor")) {
        return false;
      }
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN threadId TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN routeRepoId TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_run ADD COLUMN routeRepoId TEXT`;
      });
      sql`CREATE TABLE IF NOT EXISTS sh_session_usage_cursor (
        piSessionId TEXT PRIMARY KEY,
        costUsd REAL NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0,
        updatedAt INTEGER NOT NULL
      )`;
    },
  },
  {
    // ADR-0011 Stage 1: sessionless multi-repo Projects (`sh_project`), Thread project membership
    // (`sh_thread.projectId`), and deterministic Thread dependency DAG edges (`sh_thread_dep`).
    id: "072_projects_and_thread_deps",
    up: (sql) => {
      if (!hasTable(sql, "sh_thread")) return false;
      const threadCols = new Set(
        sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_thread')`.map((r) => r.name),
      );
      if (!threadCols.has("lastActivityAt")) return false;

      sql`CREATE TABLE IF NOT EXISTS sh_project (
        projectId TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        goal TEXT,
        specText TEXT NOT NULL DEFAULT '',
        specUpdatedAt INTEGER,
        blueprintArtifactId TEXT,
        repoIdsJson TEXT NOT NULL DEFAULT '[]',
        leadRoleId TEXT,
        defaultProfileId TEXT,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_sh_project_slug_active ON sh_project (slug) WHERE status != 'archived'`;

      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN projectId TEXT`;
      });
      sql`CREATE INDEX IF NOT EXISTS idx_sh_thread_project ON sh_thread (projectId, lastActivityAt DESC) WHERE projectId IS NOT NULL`;

      sql`CREATE TABLE IF NOT EXISTS sh_thread_dep (
        edgeId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        dependsOnThreadId TEXT NOT NULL,
        satisfyOn TEXT NOT NULL DEFAULT 'report_done',
        satisfyRef TEXT,
        status TEXT NOT NULL DEFAULT 'blocking',
        createdAt INTEGER NOT NULL,
        createdBy TEXT NOT NULL,
        satisfiedAt INTEGER,
        satisfiedReason TEXT,
        readySignalAt INTEGER,
        UNIQUE (threadId, dependsOnThreadId)
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_thread_dep_down ON sh_thread_dep (threadId, status)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_thread_dep_up ON sh_thread_dep (dependsOnThreadId, status)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_thread_dep_pr ON sh_thread_dep (satisfyRef) WHERE satisfyRef IS NOT NULL AND status = 'blocking'`;
    },
  },
  {
    // ADR-0012 Stage 1: owner-curated managed skill library (`sh_managed_skill`) and per-Role
    // bindings (`sh_role_skill_binding`) with attachMode & priority ordering.
    id: "073_managed_role_skills",
    up: (sql) => {
      if (!hasTable(sql, "sh_resident_role")) return false;
      sql`CREATE TABLE IF NOT EXISTS sh_managed_skill (
        skillId TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        markdown TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_role_skill_binding (
        roleId TEXT NOT NULL,
        skillId TEXT NOT NULL,
        attachMode TEXT NOT NULL DEFAULT 'on_demand',
        priority INTEGER NOT NULL DEFAULT 100,
        createdAt INTEGER NOT NULL,
        PRIMARY KEY (roleId, skillId)
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_role_skill_role ON sh_role_skill_binding (roleId, priority)`;
    },
  },
  {
    // ADR-0013: Role fan-out controls (`autoFanout`, optional `maxConcurrentWorkers`),
    // heterogeneous committee metadata (`membersJson`, `provenance`), diagnosis artifact metadata
    // (`sh_artifact.metadataJson`), and committee-to-plan draft-only turns (`draftOnly`).
    id: "074_role_fanout_controls",
    up: (sql) => {
      if (
        !hasTable(sql, "sh_resident_role") ||
        !hasTable(sql, "sh_committee_run") ||
        !hasTable(sql, "sh_artifact") ||
        !hasTable(sql, "sh_inbound") ||
        !hasTable(sql, "sh_run")
      ) {
        return false;
      }
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_resident_role ADD COLUMN autoFanout INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_resident_role ADD COLUMN maxConcurrentWorkers INTEGER`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_committee_run ADD COLUMN membersJson TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_committee_run ADD COLUMN provenance TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_artifact ADD COLUMN metadataJson TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_inbound ADD COLUMN draftOnly INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_run ADD COLUMN draftOnly INTEGER NOT NULL DEFAULT 0`;
      });
    },
  },
  {
    // ADR-0014 Stage 2: named local agent account slots (`sh_machine.accountsJson`,
    // `sh_worker.account`, and `sh_agent_profile.account`).
    id: "075_agent_account_slots",
    up: (sql) => {
      if (
        !hasTable(sql, "sh_machine") ||
        !hasTable(sql, "sh_worker") ||
        !hasTable(sql, "sh_agent_profile")
      ) {
        return false;
      }
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_machine ADD COLUMN accountsJson TEXT NOT NULL DEFAULT '[]'`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN account TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_agent_profile ADD COLUMN account TEXT`;
      });
    },
  },
  {
    // ADR-0014 perf: partial covering indexes on `sh_worker(deviceId, agent, account)` so active
    // and rate-limit-parked/lost slot counts scan only live/parked rows instead of full sh_worker.
    id: "076_agent_account_slot_indexes",
    up: (sql) => {
      if (!hasTable(sql, "sh_worker")) return false;
      const workerCols = new Set(
        sql<{ name: string }>`SELECT name FROM pragma_table_info('sh_worker')`.map((r) => r.name),
      );
      if (!workerCols.has("account") || !workerCols.has("lastOutcome")) return false;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_worker_active_slot ON sh_worker (deviceId, agent, account) WHERE state IN ('starting', 'running', 'recovering', 'queued')`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_worker_parked_slot ON sh_worker (deviceId, agent, account) WHERE state = 'lost' OR (state = 'idle' AND lastOutcome = 'error:rate_limited')`;
    },
  },
  {
    // ADR-0015: Always-on session rollover (`sessionGeneration`, `sessionRotatedAt`), leased
    // `sh_wake` retries (`leaseToken`, `leaseExpiresAt`, `attempts`, `nextAttemptAt`, `lastError`),
    // unified quiet-hours policy (`sh_quiet_policy`, `sh_outbound.holdReason`/`heldUntil`), and
    // deferred routing disambiguation actions (`sh_question.deferredActionJson`/`deferredExpiresAt`).
    id: "077_always_on_governance",
    up: (sql) => {
      if (
        !hasTable(sql, "sh_wake") ||
        !hasTable(sql, "sh_thread") ||
        !hasTable(sql, "sh_resident_role") ||
        !hasTable(sql, "sh_outbound") ||
        !hasTable(sql, "sh_question")
      ) {
        return false;
      }
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN leaseToken TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN leaseExpiresAt INTEGER`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN nextAttemptAt INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_wake ADD COLUMN lastError TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN sessionGeneration INTEGER NOT NULL DEFAULT 1`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN sessionRotatedAt INTEGER`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_resident_role ADD COLUMN sessionGeneration INTEGER NOT NULL DEFAULT 1`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_resident_role ADD COLUMN sessionRotatedAt INTEGER`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN sessionCompactions INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN sessionEntryCursor INTEGER`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_resident_role ADD COLUMN sessionCompactions INTEGER NOT NULL DEFAULT 0`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_resident_role ADD COLUMN sessionEntryCursor INTEGER`;
      });
      sql`CREATE TABLE IF NOT EXISTS sh_quiet_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0,
        timeZone TEXT NOT NULL DEFAULT 'UTC',
        startHour INTEGER NOT NULL DEFAULT 22,
        endHour INTEGER NOT NULL DEFAULT 8,
        allowCriticalPush INTEGER NOT NULL DEFAULT 1,
        allowCriticalWebhook INTEGER NOT NULL DEFAULT 1,
        morningDigestEnabled INTEGER NOT NULL DEFAULT 1,
        lastDigestFlushedAt INTEGER,
        updatedAt INTEGER NOT NULL
      )`;
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_outbound ADD COLUMN holdReason TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_outbound ADD COLUMN heldUntil INTEGER`;
      });
      sql`CREATE INDEX IF NOT EXISTS idx_sh_outbound_held ON sh_outbound (holdReason, heldUntil) WHERE holdReason IS NOT NULL`;
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_question ADD COLUMN deferredActionJson TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_question ADD COLUMN deferredExpiresAt INTEGER`;
      });
    },
  },
  {
    // ADR-0016: Cross-engine in-place handoff write lineage (`sh_worker.lineageEnginesJson`)
    // and persistent automatic handoff settings (`sh_auto_handoff_policy`).
    id: "078_in_place_engine_handoff",
    up: (sql) => {
      if (!hasTable(sql, "sh_worker")) {
        return false;
      }
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN lineageEnginesJson TEXT`;
      });
      sql`CREATE TABLE IF NOT EXISTS sh_auto_handoff_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 1,
        minWaitMinutes INTEGER NOT NULL DEFAULT 20,
        maxEngineSwitchesPer24h INTEGER NOT NULL DEFAULT 2,
        agentOrderJson TEXT,
        updatedAt INTEGER NOT NULL DEFAULT 0
      )`;
    },
  },
  {
    // ADR-0017: Sandboxed HTML artifacts (`html_report`, `html_decision`), immutable raster
    // visual evidence assets (`sh_artifact_asset`), pre-report upload staging
    // (`sh_artifact_upload_staging`), report manifest storage (`sh_report.artifactManifestJson`),
    // and `sh_thread.archivedAt` for 7-day archived asset retention.
    id: "079_html_artifacts_and_assets",
    up: (sql) => {
      if (!hasTable(sql, "sh_artifact") || !hasTable(sql, "sh_thread") || !hasTable(sql, "sh_report")) {
        return false;
      }
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN archivedAt INTEGER`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_report ADD COLUMN artifactManifestJson TEXT`;
      });
      sql`CREATE TABLE IF NOT EXISTS sh_artifact_asset (
        assetId TEXT PRIMARY KEY,
        artifactId TEXT NOT NULL,
        threadId TEXT NOT NULL,
        relKey TEXT NOT NULL,
        mimeType TEXT NOT NULL,
        caption TEXT,
        byteLength INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        contentBlob BLOB NOT NULL,
        createdAt INTEGER NOT NULL,
        UNIQUE (artifactId, relKey)
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_artifact_asset_thread ON sh_artifact_asset (threadId, createdAt)`;
      sql`CREATE TABLE IF NOT EXISTS sh_artifact_upload_staging (
        workerId TEXT NOT NULL,
        artifactId TEXT NOT NULL,
        itemKey TEXT NOT NULL,
        itemKind TEXT NOT NULL,
        relKey TEXT,
        mimeType TEXT NOT NULL,
        caption TEXT,
        byteLength INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        contentBlob BLOB NOT NULL,
        createdAt INTEGER NOT NULL,
        PRIMARY KEY (workerId, artifactId, itemKey)
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_artifact_staging_created ON sh_artifact_upload_staging (createdAt)`;
    },
  },
  {
    // ADR-0018: Ledger-backed least-privilege Owner API tokens (`sh_api_token`) and
    // hibernation-friendly append-only monotonic event feed (`sh_api_event`).
    id: "080_scoped_api_tokens",
    up: (sql) => {
      if (!hasTable(sql, "sh_timeline")) return false;
      sql`CREATE TABLE IF NOT EXISTS sh_api_token (
        tokenId TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        tokenPrefix TEXT NOT NULL,
        secretSha256 TEXT NOT NULL,
        scopesJson TEXT NOT NULL,
        expiresAt INTEGER,
        lastUsedAt INTEGER,
        lastUsedIp TEXT,
        revokedAt INTEGER,
        createdAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_api_token_active ON sh_api_token (revokedAt, expiresAt, createdAt DESC)`;
      sql`CREATE TABLE IF NOT EXISTS sh_api_event (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        threadId TEXT,
        workerId TEXT,
        roleId TEXT,
        isPrivate INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL,
        dataJson TEXT NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_api_event_ts ON sh_api_event (ts, seq)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_timeline_kind_ts ON sh_timeline (kind, ts)`;
    },
  },
  {
    // ADR-0019: Expiring, revocable, redacted read-only artifact share links (`sh_artifact_share`)
    // and opt-in auto-share settings (`sh_auto_share_policy`).
    id: "081_artifact_share_links",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_artifact_share (
        shareId TEXT PRIMARY KEY,
        artifactId TEXT NOT NULL,
        threadId TEXT NOT NULL,
        tokenSha256 TEXT NOT NULL UNIQUE,
        tokenEnc TEXT NOT NULL,
        titleOverride TEXT,
        frozenSnapshotJson TEXT NOT NULL,
        includeAssets INTEGER NOT NULL DEFAULT 1,
        origin TEXT NOT NULL,
        expiresAt INTEGER NOT NULL,
        viewCount INTEGER NOT NULL DEFAULT 0,
        lastViewedAt INTEGER,
        revokedAt INTEGER,
        createdAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_artifact_share_artifact ON sh_artifact_share (artifactId, revokedAt, expiresAt)`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_artifact_share_active_origin ON sh_artifact_share (origin, revokedAt, expiresAt)`;
      sql`CREATE TABLE IF NOT EXISTS sh_auto_share_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0,
        kindsJson TEXT NOT NULL DEFAULT '["html_report","review_verdict"]',
        ttl TEXT NOT NULL DEFAULT '7d',
        targetsJson TEXT NOT NULL DEFAULT '["pr_comment","outbound_webhook"]',
        updatedAt INTEGER NOT NULL DEFAULT 0
      )`;
    },
  },
  {
    // ADR-0020: Pluggable inbound route filters (`sh_inbound_route.filterJson`), thread labels
    // for deterministic recipe auto-selection (`sh_thread.labelsJson`), and ledger-backed
    // declarative SquadRecipes (`sh_squad_recipe`).
    id: "082_inbound_adapters_and_recipes",
    up: (sql) => {
      if (!hasTable(sql, "sh_inbound_route") || !hasTable(sql, "sh_thread") || !hasTable(sql, "sh_worker")) {
        return false;
      }
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_inbound_route ADD COLUMN filterJson TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_thread ADD COLUMN labelsJson TEXT`;
      });
      ignoringDuplicateColumn(() => {
        sql`ALTER TABLE sh_worker ADD COLUMN recipeSpecJson TEXT`;
      });
      sql`CREATE TABLE IF NOT EXISTS sh_squad_recipe (
        recipeId TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        specJson TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_sh_squad_recipe_enabled ON sh_squad_recipe (enabled, recipeId)`;
    },
  },
  {
    id: "083_owner_takeover",
    up: (sql) => {
      sql`CREATE TABLE IF NOT EXISTS sh_owner_takeover (
        takeoverId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        workerId TEXT NOT NULL,
        deviceId TEXT NOT NULL,
        repoId TEXT NOT NULL,
        branch TEXT NOT NULL,
        initialHead TEXT,
        status TEXT NOT NULL CHECK (status IN
          ('PREPARING','ACTIVE','RETURNING','RELEASED','ABANDONED')),
        returnHead TEXT,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        releasedAt INTEGER,
        CHECK ((releasedAt IS NULL) = (status IN ('PREPARING','ACTIVE','RETURNING')))
      )`;
      sql`CREATE UNIQUE INDEX IF NOT EXISTS sh_takeover_active_thread
        ON sh_owner_takeover(threadId) WHERE releasedAt IS NULL`;
      sql`CREATE UNIQUE INDEX IF NOT EXISTS sh_takeover_active_branch
        ON sh_owner_takeover(deviceId, repoId, branch) WHERE releasedAt IS NULL`;
      sql`CREATE TABLE IF NOT EXISTS sh_takeover_phase (
        cmdId TEXT PRIMARY KEY, takeoverId TEXT NOT NULL, seq INTEGER NOT NULL,
        payload TEXT NOT NULL, payloadDigest TEXT NOT NULL, receipt TEXT, syncError TEXT,
        refusedThread TEXT UNIQUE, UNIQUE(takeoverId, seq)
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_takeover_review (
        takeoverId TEXT PRIMARY KEY, head TEXT NOT NULL, workerId TEXT UNIQUE
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_takeover_reminder (
        takeoverId TEXT PRIMARY KEY, head TEXT, enabled INTEGER NOT NULL DEFAULT 1,
        remindAt INTEGER, dismissed INTEGER NOT NULL DEFAULT 0
      )`;
    },
  },
  {
    id: "084_thread_workflow_facets",
    up: (sql) => {
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_thread ADD COLUMN doneMeans TEXT`; });
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_thread ADD COLUMN nextAction TEXT`; });
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_thread ADD COLUMN workflowRevision INTEGER NOT NULL DEFAULT 0`; });
    },
  },
  {
    id: "085_thread_constraints_and_continuation",
    up: (sql) => {
      // A deferred 011 also defers 070. SQLite accepts dangling trigger columns here,
      // then rejects the next table rename while reparsing the schema.
      if (!hasTable(sql, "sh_thread") || !hasTable(sql, "sh_resident_role")) return false;
      ignoringDuplicateColumn(() => { sql`ALTER TABLE sh_thread ADD COLUMN constraintRevision INTEGER NOT NULL DEFAULT 0`; });
      sql`CREATE TABLE IF NOT EXISTS sh_thread_constraint (
        constraintId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('goal', 'acceptance', 'boundary', 'decision')),
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'removed')),
        body TEXT,
        sourceRef TEXT NOT NULL,
        approvedBy TEXT NOT NULL,
        approvedAt INTEGER NOT NULL,
        supersedesId TEXT,
        removedAt INTEGER
      )`;
      sql`CREATE INDEX IF NOT EXISTS idx_thread_constraint_active
        ON sh_thread_constraint(threadId, status, kind)`;
      sql`CREATE TABLE IF NOT EXISTS sh_continuation_brief (
        scopeKind TEXT NOT NULL CHECK (scopeKind IN ('thread', 'role')),
        scopeId TEXT NOT NULL,
        sessionGeneration INTEGER NOT NULL,
        sourceCursor TEXT NOT NULL,
        constraintRevision INTEGER NOT NULL,
        dependencyManifestJson TEXT NOT NULL,
        dependencyDigest TEXT NOT NULL,
        sourceRevision TEXT NOT NULL,
        policyRevision TEXT NOT NULL,
        briefJson TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL,
        PRIMARY KEY (scopeKind, scopeId)
      )`;
      // Operational metadata only. Retain attempt fingerprints across expiry and restarts.
      sql`CREATE TABLE IF NOT EXISTS sh_context_policy (
        id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, preferFresh INTEGER NOT NULL,
        revision INTEGER NOT NULL, budgetDay INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0
      )`;
      sql`CREATE TABLE IF NOT EXISTS sh_context_state (
        scopeKind TEXT NOT NULL, scopeId TEXT NOT NULL, staleSession TEXT, smartInput TEXT,
        PRIMARY KEY(scopeKind, scopeId)
      )`;
      sql`CREATE TRIGGER IF NOT EXISTS sh_context_member_insert AFTER INSERT ON sh_thread WHEN new.ownerRoleId IS NOT NULL BEGIN
        DELETE FROM sh_continuation_brief WHERE scopeKind='role' AND scopeId=new.ownerRoleId;
      END`;
      sql`CREATE TRIGGER IF NOT EXISTS sh_context_member_delete AFTER DELETE ON sh_thread BEGIN
        DELETE FROM sh_continuation_brief WHERE (scopeKind='role' AND scopeId=old.ownerRoleId)
          OR (scopeKind='thread' AND scopeId=old.threadId);
      END`;
      // A departed member must invalidate even the old Role's materialized context.
      sql`CREATE TRIGGER IF NOT EXISTS sh_context_membership AFTER UPDATE OF ownerRoleId, archived ON sh_thread
        WHEN old.ownerRoleId IS NOT new.ownerRoleId OR old.archived != new.archived BEGIN
        DELETE FROM sh_continuation_brief WHERE (scopeKind='role' AND scopeId IN (old.ownerRoleId,new.ownerRoleId))
          OR (scopeKind='thread' AND scopeId=new.threadId);
        INSERT INTO sh_context_state(scopeKind,scopeId,staleSession)
          SELECT 'role',roleId,piSessionId FROM sh_resident_role
          WHERE (roleId=old.ownerRoleId OR (roleId=new.ownerRoleId AND new.constraintRevision>0))
            AND piSessionId IS NOT NULL
          ON CONFLICT(scopeKind,scopeId) DO UPDATE SET staleSession=excluded.staleSession;
      END`;
    },
  },
  {
    id: "086_council_and_role_playbook",
    up(sql) {
      if (!hasTable(sql, "sh_committee_run") || !hasTable(sql, "sh_resident_role")) return false;
      sql`CREATE TABLE sh_council_preset (
        presetId TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 1,
        label TEXT NOT NULL,
        specJson TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        updatedAt INTEGER NOT NULL
      )`;
      sql`ALTER TABLE sh_committee_run ADD COLUMN phase TEXT`;
      sql`ALTER TABLE sh_committee_run ADD COLUMN phaseRevision INTEGER NOT NULL DEFAULT 0`;
      sql`ALTER TABLE sh_committee_run ADD COLUMN presetSnapshotJson TEXT`;
      sql`ALTER TABLE sh_committee_run ADD COLUMN evidenceManifestJson TEXT`;
      sql`ALTER TABLE sh_committee_run ADD COLUMN synthesisArtifactId TEXT`;
      sql`CREATE TABLE sh_council_round_member (
        committeeId TEXT NOT NULL,
        round INTEGER NOT NULL,
        seatId TEXT NOT NULL,
        workerId TEXT NOT NULL,
        status TEXT NOT NULL,
        observedBaselineJson TEXT,
        resultArtifactId TEXT,
        settledAt INTEGER,
        PRIMARY KEY (committeeId, round, seatId)
      )`;
      sql`ALTER TABLE sh_resident_role ADD COLUMN playbookRevision INTEGER NOT NULL DEFAULT 0`;
      sql`CREATE TABLE sh_role_playbook_entry (
        entryId TEXT PRIMARY KEY,
        roleId TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('principle', 'workflow', 'deliverable')),
        appliesWhen TEXT,
        body TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('proposed', 'active', 'superseded', 'retired')),
        sourceRef TEXT NOT NULL,
        evidenceRefsJson TEXT,
        approvedBy TEXT,
        approvedAt INTEGER,
        supersedesId TEXT
      )`;
      sql`CREATE INDEX idx_role_playbook_active
        ON sh_role_playbook_entry(roleId, status, category)`;
      sql`CREATE UNIQUE INDEX idx_council_worker ON sh_council_round_member(workerId)`;
      sql`CREATE TABLE sh_role_playbook_execution (
        roleId TEXT NOT NULL, executionId TEXT NOT NULL, playbookRevision INTEGER NOT NULL,
        entriesJson TEXT NOT NULL, loadedAt INTEGER NOT NULL, verificationJson TEXT,
        PRIMARY KEY(roleId, executionId)
      )`;
    },
  },
  {
    id: "087_intent_watches_and_inspection",
    up(sql) {
      if (!hasTable(sql, "sh_role_suggestion")) return false;
      sql`CREATE TABLE sh_watch_observation (
        watchId TEXT NOT NULL,
        subjectKey TEXT NOT NULL,
        revision TEXT NOT NULL,
        observationState TEXT NOT NULL CHECK (observationState IN ('observed','offline','stale','unconfigured','error')),
        fingerprint TEXT,
        observedSince INTEGER,
        observedAt INTEGER NOT NULL,
        lastSuccessfulAt INTEGER,
        lastThresholdKey TEXT,
        lastNotifiedFingerprint TEXT,
        PRIMARY KEY (watchId, subjectKey)
      )`;
      sql`ALTER TABLE sh_role_suggestion ADD COLUMN subjectKey TEXT`;
      sql`ALTER TABLE sh_role_suggestion ADD COLUMN issueKey TEXT`;
      sql`ALTER TABLE sh_role_suggestion ADD COLUMN subjectRevision TEXT`;
      sql`ALTER TABLE sh_role_suggestion ADD COLUMN startedAt INTEGER`;
      sql`CREATE INDEX idx_role_suggestion_owner_dedup
        ON sh_role_suggestion(subjectKey, issueKey, subjectRevision)`;
      sql`CREATE TABLE sh_intent_watch (
        watchId TEXT PRIMARY KEY, boundaryJson TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft','active','paused','revoked','dead')),
        createdAt INTEGER NOT NULL, owner TEXT NOT NULL, confirmedAt INTEGER,
        nextAt INTEGER, operationId TEXT, conclusion TEXT, reportJson TEXT
      )`;
      sql`CREATE INDEX idx_intent_watch_due ON sh_intent_watch(status, nextAt)`;
    },
  },
  {
    id: "088_bounded_consultation_and_review",
    up: (sql) => {
      sql`CREATE TABLE sh_consult_root (
        rootRequestId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        originRef TEXT NOT NULL,
        policySnapshotJson TEXT NOT NULL,
        usedRequests INTEGER NOT NULL DEFAULT 0,
        activeRequests INTEGER NOT NULL DEFAULT 0,
        usedReviewRounds INTEGER NOT NULL DEFAULT 0,
        reservedCost REAL NOT NULL DEFAULT 0,
        settledCost REAL NOT NULL DEFAULT 0,
        expiresAt INTEGER NOT NULL,
        stoppedAt INTEGER
      )`;
      sql`CREATE TABLE sh_consult_request (
        requestId TEXT PRIMARY KEY,
        rootRequestId TEXT NOT NULL,
        parentRequestId TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('fact_query', 'contract_clarify', 'reproduce', 'consult', 'review')),
        sourceKind TEXT NOT NULL CHECK (sourceKind IN ('worker', 'role', 'steward')),
        sourceId TEXT NOT NULL,
        targetKind TEXT NOT NULL CHECK (targetKind IN ('artifact', 'worker', 'role', 'readonly_worker')),
        targetId TEXT NOT NULL,
        subjectRevision TEXT,
        scopeSnapshotJson TEXT NOT NULL,
        evidenceRefsJson TEXT,
        depth INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'settled', 'cancelled', 'expired')),
        /** 单次请求保守预留金额、实际结算金额与费用恢复状态，支撑崩溃后精确对账 */
        reservedCost REAL NOT NULL DEFAULT 0,
        settledCost REAL,
        executionIdempotencyKey TEXT NOT NULL UNIQUE,
        costSettlementState TEXT NOT NULL CHECK (
          costSettlementState IN ('reserved', 'settled', 'released', 'unknown_held')
        ),
        costReceiptRef TEXT,
        resultKind TEXT CHECK (
          resultKind IS NULL OR resultKind IN (
            'answered', 'insufficient_evidence', 'conflict', 'out_of_scope', 'unavailable', 'expired'
          )
        ),
        resultArtifactId TEXT,
        createdAt INTEGER NOT NULL,
        settledAt INTEGER
      )`;
      sql`CREATE INDEX idx_consult_request_root
        ON sh_consult_request(rootRequestId, status)`;
    },
  },
  {
    id: "089_external_delegation_and_slack",
    up(sql) {
      sql`CREATE TABLE sh_external_bot (
        botId TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        credentialVerifier TEXT NOT NULL,
        scopeJson TEXT NOT NULL,
        quotaPolicyJson TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        createdAt INTEGER NOT NULL,
        revokedAt INTEGER
      )`;
      sql`CREATE TABLE sh_external_request (
        botId TEXT NOT NULL,
        requestId TEXT NOT NULL,
        requestDigest TEXT NOT NULL,
        threadId TEXT,
        subjectRevision TEXT,
        botRevision INTEGER NOT NULL,
        resultSubmissionAllowed INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        resultDigest TEXT,
        resultReceivedAt INTEGER,
        scopedResultRef TEXT,
        createdAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL,
        requestJson TEXT NOT NULL,
        responseJson TEXT NOT NULL,
        PRIMARY KEY (botId, requestId)
      )`;
      sql`CREATE TABLE sh_slack_installation (
        installationId TEXT PRIMARY KEY,
        teamId TEXT NOT NULL,
        appId TEXT NOT NULL,
        botUserId TEXT NOT NULL,
        sealedBotToken TEXT NOT NULL,
        sealedSigningSecret TEXT NOT NULL,
        channelId TEXT NOT NULL,
        routeId TEXT NOT NULL UNIQUE,
        repoId TEXT NOT NULL,
        roleId TEXT NOT NULL,
        workspaceOrigin TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        createdAt INTEGER NOT NULL,
        revokedAt INTEGER
      )`;
      sql`CREATE TABLE sh_slack_reply_binding (
        bindingId TEXT PRIMARY KEY,
        threadId TEXT NOT NULL,
        installationId TEXT NOT NULL,
        channelId TEXT NOT NULL,
        rootTs TEXT NOT NULL,
        routeId TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        disabledAt INTEGER
      )`;
      sql`CREATE TABLE sh_slack_reply_outbox (
        deliveryKey TEXT PRIMARY KEY,
        bindingId TEXT NOT NULL,
        replyKind TEXT NOT NULL CHECK (replyKind IN ('ack', 'needs_owner', 'summary')),
        payloadJson TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'uncertain', 'failed', 'cancelled')),
        claimToken TEXT,
        leaseUntil INTEGER,
        providerTs TEXT,
        nextAttemptAt INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        lastError TEXT,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      )`;
      sql`CREATE UNIQUE INDEX idx_slack_team ON sh_slack_installation(teamId) WHERE revokedAt IS NULL`;
      sql`CREATE UNIQUE INDEX idx_slack_thread ON sh_slack_reply_binding(threadId)`;
      sql`CREATE INDEX idx_slack_due ON sh_slack_reply_outbox(status,nextAttemptAt,leaseUntil)`;
      sql`CREATE INDEX idx_external_quota ON sh_external_request(botId,createdAt)`;
    },
  },
  {
    id: "090_idle_maintenance",
    up(sql) {
      if (!hasTable(sql, "sh_continuation_brief")) return false;
      sql`CREATE TABLE sh_idle_maintenance (
        id INTEGER PRIMARY KEY CHECK (id=1),
        budgetDay INTEGER NOT NULL DEFAULT 0, reservedMicros INTEGER NOT NULL DEFAULT 0,
        homeResetAt INTEGER NOT NULL DEFAULT 0,
        prepared INTEGER NOT NULL DEFAULT 0, consumed INTEGER NOT NULL DEFAULT 0,
        expired INTEGER NOT NULL DEFAULT 0, discarded INTEGER NOT NULL DEFAULT 0
      )`;
      sql`ALTER TABLE sh_continuation_brief ADD COLUMN consumed INTEGER NOT NULL DEFAULT 0`;
      sql`CREATE TRIGGER sh_idle_drop AFTER DELETE ON sh_continuation_brief WHEN old.consumed=0 BEGIN
        UPDATE sh_idle_maintenance SET expired=expired+(old.expiresAt<=unixepoch()*1000),
          discarded=discarded+(old.expiresAt>unixepoch()*1000) WHERE id=1;
      END`;
    },
  },
  {
    id: "091_steward_model_resilience",
    up(sql) {
      if (!hasTable(sql, "sh_agent_profile") || !hasTable(sql, "sh_agent_cooldown") || !hasTable(sql,"sh_routine")) return false;
      sql`CREATE TABLE sh_model_backup (id INTEGER PRIMARY KEY CHECK(id=0), configJson TEXT NOT NULL)`;
      sql`CREATE TABLE sh_model_recovery (operationId TEXT PRIMARY KEY, budgetDay INTEGER NOT NULL,
        reservedMicros INTEGER NOT NULL, provider TEXT NOT NULL, modelId TEXT NOT NULL)`;
      sql`CREATE INDEX idx_model_recovery_day ON sh_model_recovery(budgetDay)`;
      sql`ALTER TABLE sh_routine ADD COLUMN notifyOnly TEXT`;
      sql`ALTER TABLE sh_agent_profile ADD COLUMN fallbackModelsJson TEXT NOT NULL DEFAULT '[]'`;
      sql`ALTER TABLE sh_agent_cooldown ADD COLUMN probeWorkerId TEXT`;
      sql`ALTER TABLE sh_agent_cooldown ADD COLUMN limitedModel TEXT`;
    },
  },
  {
    id: "092_external_artifact_feedback",
    up(sql) {
      if (!hasTable(sql,"sh_artifact_share")) return false;
      sql`CREATE TABLE sh_artifact_share_copy (
        shareId TEXT NOT NULL REFERENCES sh_artifact_share(shareId) ON DELETE CASCADE,
        relKey TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(shareId,relKey))`;
      sql`CREATE TABLE sh_artifact_feedback_link (
        linkId TEXT PRIMARY KEY, shareId TEXT NOT NULL REFERENCES sh_artifact_share(shareId) ON DELETE CASCADE,
        artifactId TEXT NOT NULL, snapshotSha256 TEXT NOT NULL, tokenSha256 TEXT NOT NULL UNIQUE,
        tokenEnc TEXT NOT NULL, passwordHash TEXT, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
        revokedAt INTEGER, CHECK(expiresAt > createdAt))`;
      sql`CREATE INDEX idx_feedback_share ON sh_artifact_feedback_link(shareId,expiresAt)`;
      sql`CREATE TABLE sh_artifact_feedback_item (
        itemId TEXT PRIMARY KEY, linkId TEXT NOT NULL REFERENCES sh_artifact_feedback_link(linkId) ON DELETE CASCADE,
        note TEXT NOT NULL, nickname TEXT, markJson TEXT, createdAt INTEGER NOT NULL,
        reviewStatus TEXT NOT NULL DEFAULT 'pending' CHECK(reviewStatus IN ('pending','accepted','rejected')),
        visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','published','withdrawn')),
        repairStatus TEXT NOT NULL DEFAULT 'unassigned' CHECK(repairStatus IN ('unassigned','dispatched','resolved')),
        publicSummary TEXT, mergedInto TEXT)`;
      sql`CREATE INDEX idx_feedback_inbox ON sh_artifact_feedback_item(linkId,visibility,createdAt)`;
    },
  },
  {
    id: "093_bounded_media_annotations",
    up(sql) {
      if (!hasTable(sql,"sh_artifact_asset")) return false;
      sql`ALTER TABLE sh_artifact_asset ADD COLUMN timestampMs INTEGER`;
      sql`CREATE TABLE sh_artifact_media (
        mediaId TEXT PRIMARY KEY, artifactId TEXT NOT NULL, threadId TEXT NOT NULL, workerId TEXT NOT NULL,
        sha256 TEXT NOT NULL, mimeType TEXT NOT NULL CHECK(mimeType IN ('video/webm','video/mp4')),
        byteLength INTEGER NOT NULL CHECK(byteLength BETWEEN 1 AND 8388608),
        durationMs INTEGER NOT NULL CHECK(durationMs BETWEEN 1 AND 15000),
        createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'uploading',
        annotationsJson TEXT NOT NULL DEFAULT '[]', deleteAttempt INTEGER NOT NULL DEFAULT 0)`;
      sql`CREATE INDEX idx_media_expiry ON sh_artifact_media(expiresAt)`;
      sql`CREATE INDEX idx_media_artifact ON sh_artifact_media(artifactId,state)`;
    },
  },
  {
    id: "094_thread_deletion_and_usage_attribution",
    up(sql) {
      if (!hasTable(sql, "sh_artifact_media") || !hasTable(sql, "sh_model_recovery") ||
          !sql`SELECT 1 FROM pragma_table_info('sh_inbound') WHERE name='threadId'`.length) return false;
      sql`ALTER TABLE sh_thread ADD COLUMN deleting INTEGER NOT NULL DEFAULT 0`;
      sql`CREATE TABLE sh_thread_deletion (
        jobId TEXT PRIMARY KEY, requestId TEXT NOT NULL UNIQUE, threadId TEXT NOT NULL UNIQUE,
        reqSig TEXT NOT NULL, revision TEXT, status TEXT NOT NULL, step TEXT NOT NULL,
        pendingCleanupCmds TEXT NOT NULL, pendingMediaKeys TEXT NOT NULL, error TEXT,
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, completedAt INTEGER)`;
      sql`CREATE INDEX idx_thread_deletion_pending ON sh_thread_deletion(status,updatedAt)`;
      sql`CREATE TABLE sh_deleted_worker(workerId TEXT PRIMARY KEY, deviceId TEXT NOT NULL)`;
      sql`CREATE TRIGGER guard_deleting_thread BEFORE UPDATE OF title,goal,projectId,archived,piSessionId,ownerRoleId ON sh_thread
        WHEN old.deleting=1 BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_staging BEFORE INSERT ON sh_artifact_upload_staging
        WHEN EXISTS (SELECT 1 FROM sh_deleted_worker WHERE workerId=new.workerId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_project BEFORE INSERT ON sh_project
        WHEN EXISTS (SELECT 1 FROM sh_artifact a JOIN sh_thread_deletion d USING(threadId) WHERE a.artifactId=new.blueprintArtifactId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_dependency BEFORE INSERT ON sh_thread_dep
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId IN (new.threadId,new.dependsOnThreadId))
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_blueprint BEFORE UPDATE OF blueprintArtifactId ON sh_project
        WHEN EXISTS (SELECT 1 FROM sh_artifact a JOIN sh_thread_deletion d USING(threadId) WHERE a.artifactId=new.blueprintArtifactId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_thread BEFORE INSERT ON sh_thread
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_worker BEFORE INSERT ON sh_worker
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_artifact_share BEFORE INSERT ON sh_artifact_share
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_artifact_media BEFORE INSERT ON sh_artifact_media
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_artifact BEFORE INSERT ON sh_artifact
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_routine BEFORE INSERT ON sh_routine
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_followup BEFORE INSERT ON sh_followup
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_owner_takeover BEFORE INSERT ON sh_owner_takeover
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_inbound BEFORE INSERT ON sh_inbound
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_run BEFORE INSERT ON sh_run
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.routedThreadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_pr_watch BEFORE INSERT ON sh_pr_watch
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`CREATE TRIGGER guard_deleted_sh_wake BEFORE INSERT ON sh_wake
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(IGNORE); END`;
      sql`CREATE TRIGGER guard_deleted_sh_offline_dispatch BEFORE INSERT ON sh_offline_dispatch
        WHEN EXISTS (SELECT 1 FROM sh_thread_deletion WHERE threadId=new.threadId)
        BEGIN SELECT RAISE(ABORT,'thread_deleting'); END`;
      sql`ALTER TABLE sh_usage_event ADD COLUMN projectId TEXT`;
      sql`ALTER TABLE sh_usage_event ADD COLUMN roleId TEXT`;
      sql`UPDATE sh_usage_event SET
        projectId=(SELECT projectId FROM sh_thread WHERE threadId=COALESCE(sh_usage_event.threadId,
          (SELECT routedThreadId FROM sh_run WHERE operationId=sh_usage_event.operationId))),
        roleId=(SELECT roleId FROM sh_run WHERE operationId=sh_usage_event.operationId)`;
      sql`ALTER TABLE sh_worker_usage RENAME TO sh_worker_usage_old`;
      sql`CREATE TABLE sh_worker_usage (
        workerId TEXT NOT NULL, seq INTEGER NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL,
        threadId TEXT, deviceId TEXT NOT NULL, repoId TEXT, agent TEXT NOT NULL, outcome TEXT NOT NULL,
        inputTokens INTEGER NOT NULL DEFAULT 0, outputTokens INTEGER NOT NULL DEFAULT 0,
        totalTokens INTEGER NOT NULL DEFAULT 0, costUsd REAL, projectId TEXT, roleId TEXT,
        PRIMARY KEY (workerId, seq))`;
      sql`INSERT INTO sh_worker_usage SELECT w.*, t.projectId, t.ownerRoleId
        FROM sh_worker_usage_old w LEFT JOIN sh_thread t ON t.threadId=w.threadId`;
      sql`DROP TABLE sh_worker_usage_old`;
      sql`CREATE INDEX idx_sh_worker_usage_day ON sh_worker_usage(day)`;
      sql`CREATE INDEX idx_sh_worker_usage_thread ON sh_worker_usage(threadId, at DESC)`;
      sql`CREATE INDEX idx_sh_worker_usage_repo ON sh_worker_usage(repoId, day) WHERE repoId IS NOT NULL`;
      // Preserve live project moves and role changes until the thread is detached.
      sql`CREATE TRIGGER sh_usage_move AFTER UPDATE OF projectId,ownerRoleId ON sh_thread BEGIN
        UPDATE sh_worker_usage SET projectId=new.projectId,roleId=new.ownerRoleId WHERE threadId=new.threadId;
        UPDATE sh_usage_event SET projectId=new.projectId WHERE threadId=new.threadId OR
          (threadId IS NULL AND operationId IN (SELECT operationId FROM sh_run WHERE routedThreadId=new.threadId));
      END`;
      // Capture attribution in the same statement for every writer, including imported events.
      sql`CREATE INDEX idx_usage_unrouted_operation ON sh_usage_event(operationId)
        WHERE threadId IS NULL AND projectId IS NULL AND operationId IS NOT NULL`;
      sql`CREATE TRIGGER sh_usage_run_route AFTER UPDATE OF routedThreadId ON sh_run
        WHEN new.routedThreadId IS NOT NULL BEGIN
        UPDATE sh_usage_event SET projectId=(SELECT projectId FROM sh_thread WHERE threadId=new.routedThreadId)
          WHERE operationId=new.operationId AND threadId IS NULL AND projectId IS NULL;
      END`;
      sql`CREATE TRIGGER sh_usage_attribution AFTER INSERT ON sh_usage_event BEGIN
        UPDATE sh_usage_event SET projectId=COALESCE(new.projectId,
          (SELECT projectId FROM sh_thread WHERE threadId=COALESCE(new.threadId,
            (SELECT routedThreadId FROM sh_run WHERE operationId=new.operationId)))),
          roleId=COALESCE(new.roleId,(SELECT roleId FROM sh_run WHERE operationId=new.operationId))
        WHERE rowid=new.rowid;
      END`;
      sql`CREATE TRIGGER sh_worker_attribution AFTER INSERT ON sh_worker_usage BEGIN
        UPDATE sh_worker_usage SET projectId=COALESCE(new.projectId,(SELECT projectId FROM sh_thread WHERE threadId=new.threadId)),
          roleId=COALESCE(new.roleId,(SELECT ownerRoleId FROM sh_thread WHERE threadId=new.threadId))
        WHERE rowid=new.rowid;
      END`;
    },
  },
];
