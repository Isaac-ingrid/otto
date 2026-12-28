import type { Ledger } from "./ledger.ts";
import { validPreset, digestQuestion, type CouncilPreset, type CouncilEvidenceManifest } from "./council.ts";
import type { SpawnCommitteeInput, SpawnCommitteeOutcome } from "./dispatch.ts";
import { WorkspaceError } from "./workspace.ts";

export async function councilAction(
  ledger: Ledger,
  spawn: (input: SpawnCommitteeInput) => Promise<SpawnCommitteeOutcome>,
  b: Record<string, unknown>,
  actor: string,
) {
  const { council } = ledger.committees;
  const id = String(b.committeeId ?? "");
  const revision = Number(b.phaseRevision);
  if (b.action === "presets") return { presets: council.presets() };
  if (b.action === "savePreset") {
    const p = b.preset as CouncilPreset;
    const roleId = typeof b.roleId === "string" ? b.roleId : null;
    if (!validPreset(p) || (roleId && !ledger.roles.get(roleId)) || !p.presetId)
      throw new WorkspaceError("invalid_preset", 400);
    if (!council.savePreset(p.presetId, p, roleId, Number(p.revision ?? 0), b.enabled !== false))
      throw new WorkspaceError("preset_conflict", 409);
    return { saved: true };
  }
  const c = id ? ledger.committees.get(id) : null;
  if (b.action === "finalize") {
    if (!c?.phase || !council.finalize(id, revision)) throw new WorkspaceError("council_conflict", 409);
    return { completed: true };
  }
  const second = b.action === "challenge";
  if (!second && b.action !== "start") throw new WorkspaceError("bad_request", 400);
  if (second && (!c?.phase || c.phase !== "awaiting_synthesis" || c.phaseRevision !== revision))
    throw new WorkspaceError("council_conflict", 409);
  const threadId = second ? c!.threadId : String(b.threadId ?? "");
  const thread = ledger.threads.get(threadId);
  if (!thread || thread.archived || thread.archiving || ledger.isThreadTakenOver(threadId))
    throw new WorkspaceError("thread_unavailable", 409);
  if (thread.ownerRoleId && ledger.roles.get(thread.ownerRoleId)?.allowedToolPreset === "observer")
    throw new WorkspaceError("observer", 409);
  const topic = second ? c!.topic : String(b.topic ?? "").trim();
  const preset = second
    ? c!.preset
    : b.presetId
      ? council
          .presets()
          .find((p) => p.presetId === b.presetId && p.enabled && (!p.roleId || p.roleId === thread.ownerRoleId))
      : (b.preset as CouncilPreset);
  if (!preset || !validPreset(preset) || !topic || topic.length > 2000) throw new WorkspaceError("invalid_preset", 400);
  const manifest = second
    ? c!.manifest!
    : ((b.manifest as CouncilEvidenceManifest) ??
      ({
        schemaVersion: 1,
        repositories: b.repositories,
        questionDigest: digestQuestion(topic),
        constraintRevision: thread.constraintRevision ?? 0,
      } as CouncilEvidenceManifest));
  const out = await spawn({
    topic,
    threadId,
    prompt: topic,
    repoRef: manifest?.repositories?.[0]?.repoId ?? "",
    provenance: actor,
    cmdId: "council_" + b.id,
    council: {
      preset,
      manifest,
      ...(second
        ? {
            challenge: {
              committeeId: id,
              phaseRevision: revision,
              question: String(b.question ?? ""),
              seatId: String(b.seatId ?? ""),
            },
          }
        : {}),
    },
  });
  if (out.kind === "refused") throw new WorkspaceError("council_refused", 409, { reason: out.reason });
  return out;
}
