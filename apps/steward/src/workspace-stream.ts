// Live replies (ADR-0004 / ADR-0023 Stage 3): while the agent is writing an answer, an open
// workspace shows the words as they arrive, scoped to `"home"` or the bound `threadId`.
// This is the only place that touches pi's experimental agent-event stream (`session.events()`,
// pinned at 1.3.0): everything else in the workspace is plain ledger data that a "something changed"
// nudge tells the page to refetch.
import type { AgentEvent, AgentEventStream } from "@earendil-works/pi-durable";

/** What a block of an assistant message contributes: its text, when it is text. */
function textOf(block: unknown): string {
  const candidate = block as { type?: unknown; text?: unknown } | null;
  return candidate?.type === "text" && typeof candidate.text === "string" ? candidate.text : "";
}

/**
 * The text of the assistant message being written, rebuilt from event batches. A message is a
 * list of blocks (text, thinking, tool calls); only the text blocks are the reply, so deltas of
 * the others are ignored, and a block pi finishes replaces whatever was accumulated for it.
 */
export class LiveReply {
  #blocks = new Map<number, string>();
  #writing = false;

  get text(): string {
    return [...this.#blocks.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join("");
  }

  /**
   * Feeds one batch; returns every distinct text the reply passed through, in order ("" = nothing
   * being written). A run's last words and the end of the run can arrive in one batch, so the
   * intermediate states matter: the final text must be seen before the clear.
   */
  apply(events: readonly AgentEvent[]): string[] {
    const seen: string[] = [];
    let previous = this.text;
    for (const event of events) {
      switch (event.type) {
        case "snapshot":
          this.#reset();
          if (event.generation?.message) this.#begin(event.generation.message.content);
          break;
        case "message_start":
          this.#reset();
          if (event.message.role === "assistant") this.#begin(event.message.content);
          break;
        case "message_update":
          if (!this.#writing) break;
          for (const change of event.changes) {
            if (change.type === "text_start" || change.type === "block") this.#blocks.set(change.contentIndex, textOf(change.block));
            else if (change.type === "text_delta") this.#blocks.set(change.contentIndex, (this.#blocks.get(change.contentIndex) ?? "") + change.delta);
            else if (change.type === "message") this.#begin(change.message.content);
          }
          break;
        case "message_end": {
          const finished = (event.entry as { model?: Array<{ role?: string; content?: unknown }> }).model?.[0];
          if (finished?.role === "assistant" && Array.isArray(finished.content)) this.#begin(finished.content);
          this.#writing = false;
          break;
        }
        case "run_end":
          this.#reset();
          break;
        default:
          break;
      }
      const now = this.text;
      if (now !== previous) seen.push(now);
      previous = now;
    }
    return seen;
  }

  #begin(content: readonly unknown[]): void {
    this.#writing = true;
    this.#blocks.clear();
    content.forEach((block, index) => {
      const text = textOf(block);
      if (text !== "") this.#blocks.set(index, text);
    });
  }

  #reset(): void {
    this.#writing = false;
    this.#blocks.clear();
  }
}

export interface WorkspaceStreamDeps {
  /** Opens pi's event stream for `session` (`"1"` when omitted). */
  open(session?: string): Promise<AgentEventStream>;
  /** Active sessions that currently warrant a live watcher; defaults to `["1"]`. */
  sessions?(): string[];
  /** Optional scope label for a session (`"home"` or `threadId`); when omitted, frames keep legacy 3-field shape. */
  scopeFor?(session: string): string;
  /** How many workspaces are connected; streams are held only while someone is watching. */
  audience(): number;
  /** Whether what is being written reaches the owner (their conversation) or is bookkeeping that never will. */
  forOwner(session?: string): Promise<{ threadId: string | null } | null>;
  /** A run just finished: settle it now instead of waiting for the next poll, so its reply follows its last word at once. */
  onRunEnd(): void;
  send(frame: string): void;
  log(reason: string, detail: string): void;
}

class SessionStreamChannel {
  readonly #session: string;
  readonly #deps: WorkspaceStreamDeps;
  readonly #onIdle?: (session: string) => void;
  readonly #reply = new LiveReply();
  #stream: AgentEventStream | null = null;
  #attaching = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #waiting: string[] = [];
  #owner: { value: { threadId: string | null } | null } | undefined;
  #lastSent = "";

  constructor(session: string, deps: WorkspaceStreamDeps, onIdle?: (session: string) => void) {
    this.#session = session;
    this.#deps = deps;
    this.#onIdle = onIdle;
  }

  get active(): boolean {
    return this.#stream !== null || this.#attaching;
  }

  get idle(): boolean {
    return this.#lastSent === "" && this.#timer === undefined && this.#waiting.length === 0 && !this.#attaching;
  }

  ensure(): void {
    if (this.#stream !== null || this.#attaching || this.#deps.audience() === 0) return;
    this.#attaching = true;
    void this.#attach()
      .catch((error) => this.#deps.log("workspace_stream_failed", error instanceof Error ? error.message : String(error)))
      .finally(() => {
        this.#attaching = false;
      });
  }

  async stop(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#waiting = [];
    this.#owner = undefined;
    const stream = this.#stream;
    this.#stream = null;
    this.#lastSent = "";
    if (stream !== null) await stream.stop().catch(() => undefined);
  }

  async #attach(): Promise<void> {
    const stream = this.#deps.sessions ? await this.#deps.open(this.#session) : await this.#deps.open();
    if (this.#deps.audience() === 0) {
      await stream.stop().catch(() => undefined);
      return;
    }
    this.#stream = stream;
    this.#apply([stream.snapshot]);
    stream.start(async (events) => this.#apply(events));
    void stream.closed.then(() => {
      if (this.#stream === stream) this.#stream = null;
    });
  }

  #apply(events: readonly AgentEvent[]): void {
    if (events.some((event) => event.type === "run_end")) this.#deps.onRunEnd();
    const texts = this.#reply.apply(events);
    if (texts.length === 0) return;
    this.#waiting.push(...texts);
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#flush();
    }, 90);
  }

  async #flush(): Promise<void> {
    const texts = this.#waiting.splice(0);
    const newest = [...texts].reverse().find((text) => text !== "");
    const cleared = texts.at(-1) === "";
    const scopeField = this.#deps.scopeFor ? { scope: this.#deps.scopeFor(this.#session) } : {};
    if (newest !== undefined && newest !== this.#lastSent) {
      this.#owner ??= {
        value: await (this.#deps.sessions ? this.#deps.forOwner(this.#session) : this.#deps.forOwner()).catch(() => null),
      };
      if (this.#owner.value !== null) {
        this.#lastSent = newest;
        this.#deps.send(JSON.stringify({ t: "stream", ...scopeField, text: newest, threadId: this.#owner.value.threadId }));
      }
    }
    if (cleared) {
      this.#owner = undefined;
      if (this.#lastSent !== "") {
        this.#lastSent = "";
        this.#deps.send(JSON.stringify({ t: "stream", ...scopeField, text: "", threadId: null }));
      }
      if (this.#session !== "1") this.#onIdle?.(this.#session);
    }
  }
}

/** Holds per-session subscriptions for active conversations and turns their events into `stream` frames. */
export class WorkspaceStream {
  readonly #deps: WorkspaceStreamDeps;
  readonly #channels = new Map<string, SessionStreamChannel>();

  constructor(deps: WorkspaceStreamDeps) {
    this.#deps = deps;
  }

  #pruneIfInactive(session: string): void {
    if (session === "1") return;
    const channel = this.#channels.get(session);
    if (!channel || !channel.idle) return;
    const wanted = this.#deps.sessions ? this.#deps.sessions() : ["1"];
    if (wanted.includes(session)) return;
    this.#channels.delete(session);
    void channel.stop();
  }

  /** Subscribes active sessions while someone is watching; cheap enough to call on every connection and nudge. */
  ensure(): void {
    if (this.#deps.audience() === 0) return;
    const wanted = this.#deps.sessions ? this.#deps.sessions() : ["1"];
    const wantedSet = new Set(wanted);
    for (const [session, channel] of this.#channels) {
      if (session !== "1" && !wantedSet.has(session) && channel.idle) {
        this.#channels.delete(session);
        void channel.stop();
      }
    }
    for (const session of wanted) {
      let channel = this.#channels.get(session);
      if (!channel) {
        channel = new SessionStreamChannel(session, this.#deps, (sid) => this.#pruneIfInactive(sid));
        this.#channels.set(session, channel);
      }
      channel.ensure();
    }
  }

  /** Drops all subscriptions; the next `ensure()` opens fresh ones. */
  async stop(): Promise<void> {
    const all = [...this.#channels.values()];
    this.#channels.clear();
    await Promise.allSettled(all.map((channel) => channel.stop()));
  }
}
