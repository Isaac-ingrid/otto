import { reviewIndependence } from "./review-independence.ts";
import type { CommitteeMemberMeta, CommitteeRunRow, createCommitteesAndAdvisor } from "./committee.ts";
import {
  councilDigest,
  diagnosis,
  diverse,
  matchesReceipt,
  modelFamily,
  packDiagnosis,
  validPreset,
  type CouncilEvidenceManifest,
  type CouncilPreset,
  type CouncilSeatObservedReceipt,
} from "./council.ts";

export interface Seat {
  committeeId: string;
  workerId: string;
  seatId: string;
  round: number;
  status: string;
  resultArtifactId: string | null;
  observedBaselineJson: string | null;
}
type Dependencies = Parameters<typeof createCommitteesAndAdvisor>[0];
export function createCouncilStore(deps: Dependencies, get: (id: string) => CommitteeRunRow | null) {
  const { sql, tx, now, artifacts } = deps;
  const changed = () => sql<{ n: number }>`SELECT changes() n`[0]!.n === 1;
  const seats = (id: string) =>
    sql<Seat>`SELECT * FROM sh_council_round_member WHERE committeeId=${id} ORDER BY round, seatId`;
  const report = (workerId: string) =>
    sql<{ seq: number; summary: string; answer: string | null; status: string }>`
    SELECT seq,summary,answer,status FROM sh_report WHERE workerId=${workerId} ORDER BY seq DESC LIMIT 1`[0];

  function register(id: string, round: number, members: CommitteeMemberMeta[]) {
    for (const m of members)
      sql`INSERT INTO sh_council_round_member(committeeId,round,seatId,workerId,status)
      VALUES(${id},${round},${m.memberId},${m.workerId},'pending')`;
  }
  function start(id: string, preset: CouncilPreset, manifest: CouncilEvidenceManifest, members: CommitteeMemberMeta[]) {
    sql`UPDATE sh_committee_run SET phase='running_round_1',presetSnapshotJson=${JSON.stringify(preset)},
      evidenceManifestJson=${JSON.stringify(manifest)} WHERE committeeId=${id} AND phase IS NULL AND status='running'`;
    if (!changed()) throw new Error("council_conflict");
    register(id, 1, members);
  }
  function challenge(c: CommitteeRunRow, member: CommitteeMemberMeta, question: string) {
    sql`UPDATE sh_committee_run SET phase='running_round_2',phaseRevision=phaseRevision+1,
      membersJson=${JSON.stringify([...c.members, { ...member, challenge: question }])},
      memberWorkerIdsJson=${JSON.stringify([...c.memberWorkerIds, member.workerId])}
      WHERE committeeId=${c.committeeId} AND status='running' AND phase='awaiting_synthesis' AND phaseRevision=${c.phaseRevision}`;
    if (!changed()) throw new Error("council_conflict");
    register(c.committeeId, 2, [member]);
    return get(c.committeeId)!;
  }
  function cancel(id: string, revision: number) {
    return tx(() => {
      sql`UPDATE sh_committee_run SET phase='cancelled',status='cancelled',phaseRevision=phaseRevision+1,completedAt=${now()}
        WHERE committeeId=${id} AND status='running' AND phase IS NOT NULL AND phaseRevision=${revision}`;
      if (!changed()) return null;
      sql`UPDATE sh_council_round_member SET status='cancelled',settledAt=${now()} WHERE committeeId=${id} AND status='pending'`;
      return get(id);
    });
  }
  function matrix(c: CommitteeRunRow) {
    const rows = seats(c.committeeId).map((s) => {
      const meta = c.members.find((m) => m.workerId === s.workerId)!;
      const r = s.resultArtifactId ? report(s.workerId) : undefined;
      const d = r ? diagnosis(r.answer, r.summary) : null;
      return {
        ...s,
        ...meta,
        modelFamily: modelFamily(meta.identity?.observedModel),
        independence: reviewIndependence({
          engines: meta.identity?.writeLineage ?? [],
          families: meta.identity?.writeFamilies ?? [],
          complete: meta.identity?.lineageComplete === true,
        }, {
          agent:meta.agent, observedModel:meta.identity?.fallback ? null : meta.identity?.observedModel,
          cleanSession:s.round === 1, baselineVerified:s.status === "returned",
        }),
        diagnosis: d,
        incomplete: !!d && (d.incomplete || packDiagnosis(d, s.workerId + "#" + r!.seq) !== JSON.stringify(d)),
      };
    });
    const first = rows.filter((s) => s.round === 1);
    const verified =
      first.length >= 2 &&
      diverse(
        first.map((s) => s.identity!),
        true,
      ) &&
      rows.every(
        (s) =>
          s.status === "returned" &&
          !s.identity?.fallback &&
          s.modelFamily !== "unknown" &&
          s.modelFamily === modelFamily(s.identity?.requestedModel),
      );
    const verdict =
      c.status === "cancelled" && (!c.preset?.strict || verified || rows.some((s) => s.status === "cancelled"))
        ? "cancelled"
        : verified
          ? "verified"
          : rows.some((s) => s.status === "pending")
            ? "pending"
            : c.preset?.strict
              ? "rejected"
              : "degraded";
    // Eligible describes returned evidence, never majority agreement. A challenge is not an extra vote.
    const eligible = first.filter(
      (s) =>
        s.status === "returned" &&
        !s.identity?.fallback &&
        s.modelFamily !== "unknown" &&
        modelFamily(s.identity?.requestedModel) === s.modelFamily &&
        s.diagnosis?.evidenceRefs.length &&
        ["support", "oppose"].includes(s.diagnosis.stance),
    );
    return {
      rows,
      seatDiversityVerified: verified,
      outsideWriteLineage: first.length > 0 && first.every(s => s.independence.outsideWriteLineage),
      verdict,
      eligible: verdict === "rejected" || c.status === "cancelled" ? [] : eligible.map((s) => s.seatId),
    };
  }
  // One durable settlement per seat. The watchdog can reconstruct missing reductions after a restart.
  function settle(snapshot: CommitteeRunRow, workerId: string, receipt?: unknown, timeout = false) {
    return tx(() => {
      // Earlier settlements in this phase update membersJson without advancing phaseRevision.
      const c = get(snapshot.committeeId);
      if (!c || c.phaseRevision !== snapshot.phaseRevision) return;
      if (c.phase !== "running_round_1" && c.phase !== "running_round_2") return;
      const seat = seats(c.committeeId).find((s) => s.workerId === workerId && s.status === "pending");
      if (!seat) return;
      const w = deps.workers.get(workerId);
      if (!timeout && (!w || !["idle", "broken", "lost"].includes(w.state))) return;
      const meta = c.members.find((m) => m.workerId === workerId)!;
      const identity = meta.identity!;
      identity.observedModel = w?.lastObservedModel?.id ?? w?.launchObservedModel?.id ?? null;
      identity.fallback ||=
        !!w?.launchObservedModel && modelFamily(w.launchObservedModel.id) !== modelFamily(identity.observedModel);
      identity.account = w?.account ?? identity.account;
      const r = report(workerId);
      const valid = matchesReceipt(
        c.manifest!,
        receipt as CouncilSeatObservedReceipt,
        seat.seatId,
        workerId,
        meta.repoId,
      );
      const status =
        timeout || w?.state === "lost"
          ? "absent"
          : w?.state === "broken" || w?.lastOutcome?.startsWith("error:") || (r && r.status !== "done")
            ? "failed"
            : !r
              ? "absent"
              : valid
                ? "returned"
                : "incomparable";
      const result = r
        ? artifacts.store({
            kind: "diagnosis",
            threadId: c.threadId,
            workerId,
            summary: r.summary,
            content: packDiagnosis(diagnosis(r.answer, r.summary), workerId + "#" + r.seq),
            metadata: {
              committeeId: c.committeeId,
              memberId: seat.seatId,
              round: seat.round,
              reportSeq: r.seq,
              repoId: meta.repoId,
            },
          })
        : null;
      sql`UPDATE sh_council_round_member SET status=${status},observedBaselineJson=${receipt ? JSON.stringify(receipt) : null},
        resultArtifactId=${result?.artifactId ?? null},settledAt=${now()} WHERE workerId=${workerId} AND status='pending'`;
      const done = !seats(c.committeeId).some((s) => s.status === "pending");
      const next = c.phase === "running_round_1" ? "awaiting_synthesis" : "finalizing";
      sql`UPDATE sh_committee_run SET membersJson=${JSON.stringify(c.members)},phase=${done ? next : c.phase},
        phaseRevision=phaseRevision+${done ? 1 : 0} WHERE committeeId=${c.committeeId}
        AND phase=${c.phase} AND phaseRevision=${c.phaseRevision} AND status='running'`;
      if (!changed()) throw new Error("council_conflict");
      if (done && c.preset!.strict && matrix(c).verdict !== "verified") cancel(c.committeeId, c.phaseRevision + 1);
    });
  }
  function finalize(id: string, revision: number) {
    return tx(() => {
      const c = get(id);
      if (
        !c ||
        c.status !== "running" ||
        revision !== c.phaseRevision ||
        (c.phase !== "awaiting_synthesis" && c.phase !== "finalizing")
      )
        return false;
      if (c.phase === "awaiting_synthesis") {
        sql`UPDATE sh_committee_run SET phase='finalizing',phaseRevision=phaseRevision+1 WHERE committeeId=${id}
          AND phase='awaiting_synthesis' AND phaseRevision=${revision} AND status='running'`;
        if (!changed()) return false;
        revision++;
      }
      const { rows, verdict, eligible, seatDiversityVerified, outsideWriteLineage } = matrix(c);
      if (c.preset!.strict && verdict !== "verified") {
        cancel(id, revision);
        return false;
      }
      const wake = councilDigest(id, verdict, rows);
      const synthesis = artifacts.store({
        threadId: c.threadId,
        kind: "diagnosis",
        summary: "Council · " + verdict,
        content: JSON.stringify({
          schemaVersion: 2,
          seatDiversityVerified, outsideWriteLineage,
          verdict,
          eligible,
          findings: [],
          seats: rows.map((s) => ({
            seatId: s.seatId,
            round: s.round,
            status: s.status,
            ref: s.resultArtifactId,
            independence: s.independence,
            incomplete: s.incomplete,
          })),
        }),
        metadata: { synthesisFor: id },
      });
      sql`UPDATE sh_committee_run SET phase='completed',status='completed',completedAt=${now()},phaseRevision=phaseRevision+1,
        synthesisArtifactId=${synthesis.artifactId} WHERE committeeId=${id} AND phaseRevision=${revision} AND phase='finalizing' AND status='running'`;
      if (!changed()) throw new Error("council_conflict");
      deps.queueCouncil(c.threadId, id, wake);
      return true;
    });
  }
  function savePreset(id: string, p: CouncilPreset, roleId: string | null, revision: number, enabled = true) {
    if (!validPreset(p) || !/^[\w-]{1,80}$/.test(id)) throw new Error("invalid_preset");
    const json = JSON.stringify({ label: p.label, members: p.members, strict: p.strict, rounds: p.rounds, roleId });
    if (revision === 0)
      sql`INSERT OR IGNORE INTO sh_council_preset(presetId,label,specJson,enabled,updatedAt)
      VALUES(${id},${p.label},${json},${+enabled},${now()})`;
    else
      sql`UPDATE sh_council_preset SET label=${p.label},specJson=${json},enabled=${+enabled},updatedAt=${now()},
      revision=revision+1 WHERE presetId=${id} AND revision=${revision}`;
    return changed();
  }
  function presets() {
    return sql<{
      presetId: string;
      revision: number;
      specJson: string;
      enabled: number;
    }>`SELECT * FROM sh_council_preset`.map(({ specJson, ...r }) => ({
      ...(JSON.parse(specJson) as CouncilPreset & { roleId: string | null }),
      ...r,
    }));
  }
  return { start, challenge, settle, finalize, cancel, matrix, seats, savePreset, presets };
}
