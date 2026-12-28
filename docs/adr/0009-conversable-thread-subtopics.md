# ADR-0009: Threads become conversable sub-topics with their own pi session

Status: accepted (2026-12-04). Amends ADR-0001 decision 1, ADR-0003 decisions 1, 3 and 5, and the
**Thread** entry in `CONTEXT.md`. Plan and staging: [docs/plan/archive/conversable-thread-subtopics.md](../plan/archive/conversable-thread-subtopics.md).
Stage 1 of that plan (paging, Home focus, explicit Thread creation, worker tree) does not depend on this ADR.

## Context

Every owner message, card answer and wake goes into the steward's single root pi session. ADR-0003 kept
that session serial because a forked session's transcript never comes back and two concurrent turns can
dispatch the same work. That choice now costs the owner directly:

- A message in one Thread queues behind a long turn in another.
- Unrelated matters share one transcript and compact together.
- Stopping a turn aborts the whole root session, including queued inputs for other Threads.

The ledger, not the transcript, is the steward's memory (steward.md §0.1): Thread summaries, timeline,
reports, workers and notes are all in SQLite and re-read every turn through the situation brief. So a
separate working transcript per Thread loses no memory, as long as every fact still lands in the ledger.

`agents/harness/pi` already hosts several pi sessions in one Durable Object: `sessions.create()`,
`submit/wait/pending/abort` with a `session` option, idempotency by `operationId`, and one Lifecycle job per
session that resumes it after eviction. Harness-wide usage (`pi.usage()`) already sums every session.

## Decisions

1. **A Thread may own one pi session.** It is created lazily, by `piHarness.sessions.create()`, when the owner
   sends the first message from that Thread's view, and recorded in `sh_thread.piSessionId` (unique).
   Sessions are never created through pi-durable's `Harness` directly, so they keep PiHarness's eviction
   wake and `operationId` idempotency. The root session remains the Home conversation.
2. **Each session is serial; sessions do not wait for each other.** ADR-0003's invariants hold per session:
   one run per intent, a cancelled turn is never resubmitted, a cancelled turn consumes no reply-side relay.
   No session is a fork; nothing needs to flow back except through the ledger.
3. **Writes to a Thread come from one session.** A Thread session may write only to its own Thread
   (`threadId` defaults to it; any other is refused). Home may write to a Thread that has no session; for a
   Thread that has one, Home's write tools are refused and Home relays the instruction into that Thread's
   queue instead. Enforced in `beforeTool` from the session binding, never from model arguments. This keeps
   ADR-0003's "never dispatch the same work twice" with more than one session.
4. **Per-turn guard state is per session.** Every piece of state the steward extension keeps for "this run"
   (dispatch target, explicit routing hit, provenance) is keyed by conversation. The run a tool call belongs
   to is resolved from its conversation, not from the oldest open run.
5. **Stop is per scope.** Stopping Home, stopping one Thread's session, interrupting a worker and cancelling a
   PR watch are four independent actions; none implies another. (Extends ADR-0003 decision 3 and the
   three-way stop.)
6. **Model selection is per session.** A model switch applies to each session at its next idle point; the
   `model_busy` refusal is per session. (Amends ADR-0003 decision 5.)
7. **Wakes go to the session that owns the matter.** A single-Thread wake for a Thread with a session is
   queued to that session; everything else goes to Home. Wake merging only combines wakes with the same
   target session.
8. **Home shows decisions, Threads show conversation.** Ordinary replies to messages sent from a Thread view
   are shown in that Thread; decision cards, done reports, failures and memory relays are shown in both.
   Home can switch to the full stream. It remains one channel (ADR-0001): the same rows back the workspace
   and the owner API.

## What changes in existing records

- ADR-0001 decision 1, "selecting one never starts another conversation": a Thread with a session is a
  separate working conversation over the same ledger and the same channel.
- `CONTEXT.md` **Thread**: drop "_Avoid_: A separate chat" and define a Thread as an ongoing matter that may
  have its own conversation with Otto.

## Consequences

- Each session pays for its own system prompt and brief and does not share Home's prompt cache; whether the
  focused brief offsets this is measured before rollout, not assumed.
- Sessions are never deleted (PiSessions has no delete); their number is bounded by Threads the owner chose
  to talk in. Archiving a Thread aborts its session and routes its wakes back to Home.
- Side questions (`/btw`) do not create sessions; they are a tool-less single model call whose answer is
  shown but not added to any transcript.
- `formal/EventDelivery.tla` does not cover turn scheduling or wake routing; this ADR does not change event
  delivery and adds no model obligation.

## Rejected

- **Forking turns from the root session** (ADR-0003's rejected option): forks do not return their transcript.
- **Raw pi-durable conversations**: lose PiHarness's per-session eviction wake and idempotent resubmission.
- **One session per worker or per message**: multiplies cost and splits a matter's context.
