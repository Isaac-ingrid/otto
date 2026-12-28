import type { Ledger, WakeRow } from "./ledger.ts";
import { inspectionTurn } from "./llm/extension.ts";
import { fingerprint, type Boundary, type Facts, type Finding } from "./inspection.ts";
import { inScope } from "./intent-watches.ts";

export interface InspectionReaders {
  pr: (url: string) => Promise<Facts>;
  probe: (deviceId: string, repoId: string, probe: string) => Promise<Facts>;
  live: (deviceId: string) => boolean;
}

// Keep external reads outside the transaction, but fence every write against
// the live authorization, machine, Role, takeover and wake generation.
export async function runInspection(l: Ledger, candidate: WakeRow, readers: InspectionReaders, now = Date.now()) {
  const store = l.intentWatches;
  const claim = l.wakes.claim(candidate.id, now, 120_000);
  if (!claim) return;
  const { row: wake, leaseToken } = claim;
  const watch = store.current(wake);
  if (!watch) return l.wakes.markSkipped(wake.id, leaseToken);
  const b: Boundary = JSON.parse(watch.boundaryJson);
  const available = () => !inScope(l, b) ? "unconfigured" :
    b.deviceId && !readers.live(b.deviceId) ? "offline" : null;
  // Only L0 may initiate a probe. The turn can read the single captured
  // result, never run the script again or change its arguments.
  let evidence: Facts = { state: "error" };
  let pending: Finding | null = null;
  const turn = inspectionTurn<Facts>(wake.relaySource!, {
    ...(b.intent === "repo" ? { read_approved_probe: async () => evidence }
      : { read_watch_evidence: async () => evidence }),
    record_finding() {
      if (!pending) throw new Error("missing_finding");
      store.record(watch, b, pending);
      pending = null;
    },
  });
  function settle(facts: Facts, hash: string | null) {
    l.tx(() => {
      if (!store.current(wake)) return l.wakes.markSkipped(wake.id, leaseToken);
      const missing = available();
      // Expired reads must not publish or strand the watch. A replacement
      // lease has a different token and was already filtered by current().
      const final: Facts = store.expired(wake) ? { state: "error" } : missing ? { state: missing } : facts;
      store.save(watch!, b, final, hash, finding => {
        pending = finding;
        turn.execute("record_finding");
      });
      store.finish(wake, watch!, b, final.state === "error");
    });
  }
  try {
    const missing = available();
    if (missing) return settle({ state: missing }, null);
    if (b.intent === "repo") evidence = await readers.probe(b.deviceId!, b.target, b.probe!);
    else if (b.intent === "pr") evidence = await readers.pr(b.target);
    else evidence = store.local(b, readers.live);
    const facts = await turn.execute(b.intent === "repo" ? "read_approved_probe" : "read_watch_evidence");
    if (!facts) throw new Error("missing_evidence");
    settle(facts, await fingerprint(facts));
  } catch {
    settle({ state: "error" }, null);
  }
}
