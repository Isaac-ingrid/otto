// ADR-0040. Only Connector observations are evidence. Never infer an execution model from the engine.
import { createHash } from "node:crypto";
import {
  CommitteeMembersArraySchema,
  FANOUT_DIGEST_MAX_BYTES,
  FANOUT_FINDINGS_ARTIFACT_MAX_BYTES,
  parseFanoutFindings,
  wrapPeerAgentMessage,
  type CommitteeMemberInput,
} from "@isaac2ingrid/protocol";
import { redactSensitiveData } from "./profiles-artifacts.ts";
import { escapeMarkers } from "./wake-text.ts";

export type CouncilRepoBaseline =
  | {
      repoId: string;
      baseSha: string;
      dirtyPolicy: "reject";
    }
  | {
      repoId: string;
      baseSha: string;
      dirtyPolicy: "frozen_snapshot";
      /** dirtyPolicy = frozen_snapshot 时严格必填，禁止为空 */
      snapshotDigest: string;
    };

export interface CouncilSeatObservedReceipt {
  seatId: string;
  workerId: string;
  repositories: Array<{
    repoId: string;
    baseSha: string;
    workingTreeClean: boolean;
    observedSnapshotDigest?: string;
  }>;
  evidenceArtifactRef?: string;
}

export interface CouncilEvidenceManifest {
  schemaVersion: 1;
  repositories: CouncilRepoBaseline[];
  questionDigest: string;
  constraintRevision?: number;
  seatReceipts?: CouncilSeatObservedReceipt[];
}

export type CouncilPhase =
  | "running_round_1"
  | "awaiting_synthesis"
  | "running_round_2"
  | "finalizing"
  | "completed"
  | "cancelled";
export interface CouncilPreset {
  presetId?: string;
  revision?: number;
  label: string;
  members: CommitteeMemberInput[];
  strict: boolean;
  rounds: 1 | 2;
}
export interface CouncilRequest {
  preset: CouncilPreset;
  manifest: CouncilEvidenceManifest;
  challenge?: { committeeId: string; phaseRevision: number; seatId: string; question: string };
}

const nonempty = (v: unknown): v is string => typeof v === "string" && !!v.trim();
export const digestQuestion = (text: string) => createHash("sha256").update(text.trim()).digest("hex");
export function validPreset(p: CouncilPreset) {
  return (
    nonempty(p?.label) &&
    typeof p.strict === "boolean" &&
    (p.rounds === 1 || p.rounds === 2) &&
    CommitteeMembersArraySchema.safeParse(p.members).success &&
    p.members.every((m) => !m.skillSlugs?.length)
  );
}
export function validManifest(m: CouncilEvidenceManifest, question: string): boolean {
  return (
    m?.schemaVersion === 1 &&
    m.questionDigest === digestQuestion(question) &&
    (m.constraintRevision === undefined || (Number.isSafeInteger(m.constraintRevision) && m.constraintRevision >= 0)) &&
    !m.seatReceipts &&
    Array.isArray(m.repositories) &&
    m.repositories.length > 0 &&
    m.repositories.length <= 4 &&
    m.repositories.every(
      (r) =>
        nonempty(r?.repoId) &&
        r.repoId.length <= 512 &&
        nonempty(r.baseSha) &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(r.baseSha) &&
        (r.dirtyPolicy === "reject" || (r.dirtyPolicy === "frozen_snapshot" && nonempty(r.snapshotDigest))),
    ) &&
    new Set(m.repositories.map((r) => r.repoId)).size === m.repositories.length
  );
}
export function matchesReceipt(
  m: CouncilEvidenceManifest,
  receipt: CouncilSeatObservedReceipt | null,
  seatId: string,
  workerId: string,
  repoId: string,
): boolean {
  const expected = m.repositories.find((r) => r.repoId === repoId);
  if (
    !expected ||
    receipt?.seatId !== seatId ||
    receipt.workerId !== workerId ||
    !Array.isArray(receipt.repositories) ||
    receipt.repositories.length !== 1
  )
    return false;
  const r = receipt.repositories[0];
  return (
    r?.repoId === repoId &&
    r.baseSha === expected.baseSha &&
    typeof r.workingTreeClean === "boolean" &&
    (expected.dirtyPolicy === "reject"
      ? r.workingTreeClean
      : nonempty(expected.snapshotDigest) && r.observedSnapshotDigest === expected.snapshotDigest)
  );
}

// Closed catalog. Unknown providers and arbitrary suffixes cannot opt into a family.
const catalog = new Map<string, string>();
for (const [family, providers, aliases] of [
  [
    "claude",
    ["anthropic"],
    [
      "claude",
      "sonnet",
      "opus",
      "haiku",
      "claude-3-5-sonnet",
      "claude-3-7-sonnet",
      "claude-sonnet-4",
      "claude-opus-4",
      "claude-sonnet-4-5",
      "claude-sonnet-4-6",
      "claude-opus-4-5",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-haiku-4-5",
    ],
  ],
  [
    "gpt",
    ["openai", "openai-codex"],
    [
      "gpt-4o",
      "gpt-4.1",
      "gpt-5",
      "gpt-5.1",
      "gpt-5.2",
      "gpt-5.4",
      "gpt-5.5",
      "gpt-5-codex",
      "gpt-5.1-codex",
      "gpt-5.2-codex",
      "gpt-5.3-codex",
    ],
  ],
  [
    "gemini",
    ["google"],
    ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-3-pro", "gemini-3-pro-preview", "gemini-3.1-pro-preview"],
  ],
  ["deepseek", ["deepseek"], ["deepseek-chat", "deepseek-reasoner", "deepseek-r1", "deepseek-v3"]],
] as const) {
  for (const id of aliases) {
    catalog.set(id, family);
    for (const provider of providers) catalog.set(provider + "/" + id, family);
  }
}
export function modelFamily(model?: string | null) {
  if (typeof model !== "string") return "unknown";
  const id = model
    .trim()
    .toLowerCase()
    .replace(/-20\d{6}$/, "")
    .replace(/^((?:anthropic\/)?claude-\w+-4)\./, "$1-");
  return (id && catalog.get(id)) || "unknown";
}
export interface SeatIdentity {
  requestedModel: string | null;
  observedModel?: string | null;
  configuredProfile?: string;
  account: string;
  writeLineage: string[];
  fallback: boolean;
}
export function diverse(seats: SeatIdentity[], observed: boolean) {
  const families = seats.map((s) => modelFamily(observed ? s.observedModel : s.requestedModel));
  return (
    seats.length >= 2 &&
    !families.includes("unknown") &&
    new Set(families).size === families.length &&
    seats.every((s, i) => !s.fallback && (!observed || modelFamily(s.requestedModel) === families[i]))
  );
}

export const councilHint =
  '独立只读查仓，不修改代码。调用 report(status="done", summary="判断", answer=以下 JSON 字符串，最多 4096 UTF-8 字节)，证据需含文件和行号。\n' +
  '{"schemaVersion":2,"stance":"support|oppose|abstain","proposal":"...","evidenceRefs":["..."],"assumptions":["..."],"disconfirmingEvidence":["..."],"confidence":"high|medium|low","findings":[{"severity":"blocker|high|medium|low|info","title":"...","detail":"..."}]}';
type Finding = { severity: string; title: string; detail: string; evidenceRefs?: string[] };
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(nonempty) : []);
export function diagnosis(answer: string | null, summary: string) {
  let data: Record<string, unknown> = {};
  const raw = answer?.trim() ?? "";
  try {
    const parsed = JSON.parse(/```json\s*([\s\S]*?)```/i.exec(raw)?.[1] ?? raw);
    if (parsed && typeof parsed === "object") data = parsed;
  } catch {
    /* Legacy plain report. */
  }
  const v2 = data.schemaVersion === 2 || data.version === 2;
  const findings: Finding[] = Array.isArray(data.findings)
    ? data.findings
        .filter((f) => nonempty(f?.severity) && nonempty(f?.title) && nonempty(f?.detail))
        .map((f) => ({
          severity: f.severity.toLowerCase(),
          title: f.title,
          detail: f.detail,
          evidenceRefs: strings(f.evidenceRefs),
        }))
    : parseFanoutFindings(answer, summary).findings;
  const result = {
    schemaVersion: v2 ? 2 : 1,
    stance: v2 && nonempty(data.stance) ? data.stance : "unknown",
    proposal: v2 && nonempty(data.proposal) ? data.proposal : summary,
    confidence: v2 && ["high", "medium", "low"].includes(String(data.confidence)) ? String(data.confidence) : "unknown",
    assumptions: strings(data.assumptions),
    disconfirmingEvidence: strings(data.disconfirmingEvidence),
    evidenceRefs: strings(data.evidenceRefs),
    findings,
    incomplete:
      (Array.isArray(data.findings) && findings.length !== data.findings.length) ||
      (!v2 && !Array.isArray(data.findings)),
  };
  return redactSensitiveData(result) as typeof result;
}
export const isWarning = (f: Finding) => f.severity === "blocker" || f.severity === "high";
const bytes = (s: string) => new TextEncoder().encode(s).length;
// Whole-item overflow only. The immutable report locator lets the matrix recover even a single >4KiB blocker.
export function packDiagnosis(d: ReturnType<typeof diagnosis>, reportRef: string) {
  for (const item of [
    d,
    {
      schemaVersion: d.schemaVersion,
      incomplete: true,
      reportRef,
      evidenceRefs: d.evidenceRefs,
      findings: d.findings.filter(isWarning),
    },
    { incomplete: true, reportRef, findings: [] },
  ]) {
    const json = JSON.stringify(item);
    if (bytes(json) <= FANOUT_FINDINGS_ARTIFACT_MAX_BYTES) return json;
  }
  throw new Error("invalid_report_ref");
}
export function councilDigest(
  id: string,
  verdict: string,
  seats: Array<{
    seatId: string;
    round: number;
    status: string;
    resultArtifactId: string | null;
    diagnosis: ReturnType<typeof diagnosis> | null;
  }>,
) {
  const header = `⟦event committee_ready committeeId=${id}⟧ ${verdict} · 请逐项核查反例，缺席和不可比较席位不计入共识。`;
  const render = (items: unknown[], incomplete: boolean) =>
    header +
    "\n" +
    (incomplete ? "未完整呈现，请查看 Council Matrix 和各席位原始报告。\n" : "") +
    wrapPeerAgentMessage({ kind: "review", body: escapeMarkers(JSON.stringify(items)) });
  const index = seats.map((s) => ({
    seat: s.seatId,
    round: s.round,
    status: s.status,
    ref: s.resultArtifactId,
    warnings: s.diagnosis?.findings.filter(isWarning).length ?? 0,
  }));
  const full = render(
    seats.map((s, i) => ({ ...index[i], diagnosis: s.diagnosis })),
    seats.some((s) => s.diagnosis?.incomplete),
  );
  if (bytes(full) <= FANOUT_DIGEST_MAX_BYTES) return full;
  const warnings = render(
    seats.map((s, i) => ({
      ...index[i],
      findings: s.diagnosis?.findings.filter(isWarning),
      evidenceRefs: s.diagnosis?.evidenceRefs,
    })),
    true,
  );
  return bytes(warnings) <= FANOUT_DIGEST_MAX_BYTES ? warnings : render(index, true);
}
