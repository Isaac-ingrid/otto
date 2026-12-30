import { EvidenceReviewSchema,type EvidenceReview,ScreenshotReviewSchema,type ScreenshotReview } from "@isaac2ingrid/protocol";
import { reviewBlock, reviewRevision } from "./review-repair.ts";
import { ReviewRepairSchema, type ReviewRepair, TakeoverAction } from "@isaac2ingrid/protocol";
import { type OwnerTakeovers } from "./owner-takeover.ts";
import { externalHandoffDraft, reviewHandoff, type HandoffService } from "./owner-handoff.ts";
// The workspace's HTTP API (ADR-0001): one read endpoint and four owner mutations, all
// behind the signed session cookie the Worker already verified. Mutations additionally need
// the session's CSRF token in a header, a same-origin Origin, and a JSON body — so a form
// post or a cross-site fetch can never act for the owner. Every mutation carries a client
// request id; the Durable Object makes retries of one id a single effect.
import { isThinkingLevel, parseThinkingDeclaration, type ComposerModelInput, type ModelSaveResult, type ModelSwitchInput } from "./llm/models.ts";
import type { ConnectionTestResult } from "./llm/connection-test.ts";
import type { BudgetState } from "./budget.ts";
import {
  DirectReadonlyDelegationSchema,
  AgentModelIdSchema,
  CancelFanoutInputSchema,
  DirectoryBrowseArgsSchema,
  DIRECTORY_COMPUTER_ROOT,
  isSafeRelativeGitPath,
  isValidInboundSource,
  isValidSkillSlug,
  ProfileAccountSelectorSchema,
  REPO_SKILL_MAX_BYTES,
  ROLE_ID_RE,
  RegisterRepoArgsSchema,
  RepoSkillOpArgsSchema,
  WorkerDiffArgsSchema,
  WorktreeCleanupArgsSchema,
  type AccountOpArgs,
  type AccountOpData,
  type DirectoryBrowseArgs,
  type DirectoryListing,
  type RegisterRepoResult,
  type RepoSkillData,
  type RepoSkillOpArgs,
  type WorkerCheckpointPayload,
  type WorkerDiffArgs,
  type WorkerDiffPayload,
  type WorktreeCleanupArgs,
} from "@isaac2ingrid/protocol";
import type {
  CancelFanoutOutcome,
  CancelFanoutRequest,
  ColdHandoffWorkerInput,
  ColdHandoffWorkerOutcome,
} from "./dispatch.ts";
import { readRecipesControlPlane, mutateRecipesControlPlane } from "./recipes-api.ts";
import type { InboundWebhookSource } from "./inbound-sources.ts";
import { hasEmbeddedImages } from "./artifact-share-scan.ts";
import type { ThreadDeletion } from "./thread-deletion.ts";
import { archiveScope, archiveSelection, archiveTargets, cleanupImpact } from "./thread-cleanup.ts";
import { checkReplay, saveReplay } from "./control-plane-replay.ts";
import type { DistillMode, DistillResult } from "./distiller.ts";
import {
  mutateMemoryControlPlane,
  mutateOpsControlPlane,
  mutateProfilesControlPlane,
  mutateSchedulesControlPlane,
  readMemoryControlPlane,
  readOpsControlPlane,
  readProfilesControlPlane,
  readSchedulesControlPlane,
  type ControlPlaneDeps,
} from "./control-plane.ts";
import type { Ledger } from "./ledger.ts";
import { parseTelemetryDays, type WorkspaceTelemetryResponse } from "./telemetry.ts";
import {
  parseAuditStaleDays,
  type MachineWorktreeAuditResponse,
  type ReconciledWorktreeCleanupResponse,
} from "./worktree-audit.ts";
import type { PrFailureSnapshot, PrFeedbackSnapshot, PrMergeState, PrReviewDecision } from "./pr-evidence.ts";
import type { PrActionKind, PrDiagnosisStatus, PrFailureDiagnosis, PrFeedbackTriage } from "./pr-failure-diagnoser.ts";
import type { PrWatchRow } from "./pr-watch.ts";
import {
  isWorkspaceSearchScope,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  type WorkspaceSearchResponse,
} from "./search.ts";
import {
  readMachineAccountsView,
  WorkspaceError,
  workspaceMessagesAround,
  workspaceSnapshot,
  type WorkspaceActionInput,
  type WorkspaceDevice,
  type WorkspaceInput,
  type WorkspaceMessagesAroundResult,
} from "./workspace.ts";
import {
  handleCreateThreadRequest,
  handlePatchThreadRequest,
  handleSideAskRequest,
  readWorkspaceMessagesPage,
} from "./workspace-subtopics-api.ts";
import {
  mutateInboundRoutesControlPlane,
  mutateRoleSuggestionControlPlane,
  mutateRolesControlPlane,
  readInboundRoutesControlPlane,
  readRoleMessagesPage,
  readRolesControlPlane,
  type RolesApiDeps,
} from "./roles-api.ts";
import {
  mutateProjectsControlPlane,
  mutateProjectThreadsControlPlane,
  mutateThreadDepsControlPlane,
  readProjectsControlPlane,
  readThreadDepsControlPlane,
  type ProjectsApiDeps,
} from "./projects-api.ts";
import {
  mutateRoleSkillBindingsControlPlane,
  mutateRoleSkillsControlPlane,
  readRoleSkillDetailControlPlane,
  readRoleSkillsControlPlane,
  type RoleSkillsApiDeps,
} from "./role-skills-api.ts";
export { isKnownWorkspaceApiRoute } from "./workspace-api-routes.ts";
import { validateQuietPolicyUpdate } from "./quiet-policy.ts";
import { validateAutoHandoffPolicyUpdate } from "./auto-handoff-policy.ts";
import { AUTO_SHARE_MAX_ACTIVE, validateAutoSharePolicyUpdate } from "./artifact-share-scan.ts";
import type { ArtifactShareView, CreateOwnerShareResult } from "./artifact-share-service.ts";
import {
  API_TOKEN_ID_RE,
  API_TOKEN_SCOPES,
  AUTOMATION_TOKEN_PRESET,
  ApiTokenInputError,
} from "./api-tokens.ts";
import {
  MAX_HANDOFF_INSTRUCTION_CHARS,
  type InPlaceHandoffInput,
  type InPlaceHandoffOutcome,
} from "./cold-handoff.ts";
import type { AccountLoginChallengeView } from "./account-ops.ts";
import { handleMachineAccountsMutation, type AccountOpInFlightMap } from "./account-ops-api.ts";
import { roleMethods } from "./role-skills-api.ts";
import { PlaybookError } from "./playbook.ts";
import { councilAction } from "./council-api.ts";
import { WatchError } from "./intent-watches.ts";
import { MAX_BODY_BYTES, readJson } from "./http-json.ts";
export { MAX_BODY_BYTES, readJson };

export interface MachineDirectoryInput {
  id: string;
  deviceId: string;
  path: string;
}

export type MachineDirectoryBrowseInput = DirectoryBrowseArgs & { deviceId: string };

export interface PrWatchDiagnosisInput {
  id?: string;
  watchId: string;
  head?: string;
  refreshDiagnosis?: boolean;
}

export interface PrWatchFeedbackView {
  head: string;
  baseRef: string | null;
  baseSha: string | null;
  headRef: string | null;
  mergeState: PrMergeState;
  reviewDecision: PrReviewDecision;
  reviewCursor: string;
  snapshot: PrFeedbackSnapshot;
  triage: PrFeedbackTriage | null;
  triageStatus: PrDiagnosisStatus;
  effectiveTriage: PrFeedbackTriage;
}

export interface PrWatchDiagnosisResponse {
  ok: true;
  watch: PrWatchRow;
  head: string | null;
  snapshot: PrFailureSnapshot | null;
  diagnosis: PrFailureDiagnosis | null;
  diagnosisStatus: PrDiagnosisStatus | null;
  effectiveDiagnosis: PrFailureDiagnosis | null;
  feedback: PrWatchFeedbackView | null;
  actionKind: PrActionKind | null;
  actionPrompt: string | null;
  repairPrompt: string | null;
}

export type MachineDirectoryResult =
  | { state: "pending"; id: string }
  | { state: "done"; id: string; repo: RegisterRepoResult["repo"] }
  | { state: "failed"; id: string; code: string };

export type WorkerDiffRequestInput = WorkerDiffArgs;

export type ThreadCleanupPolicy = "auto" | "force" | "keep";

export interface ThreadArchiveInput {
  id: string;
  threadId: string;
  archived: boolean;
  cleanupPolicy?: ThreadCleanupPolicy;
  revision?: string;
}

export interface ThreadArchiveResult {
  id: string;
  threadId: string;
  archived: boolean;
  cleanedWorkers: string[];
  queuedWorkers: string[];
  keptWorkers: string[];
  cancelledFollowups?: string[];
  cancelledPrWatches?: string[];
  expiredProposals?: string[];
}

export type WorkerStopOutcome =
  | "withdrawn"
  | "interrupt_sent"
  | "interrupt_queued_offline"
  | "already_stopped"
  | "unreachable";

export interface WorkerStopInput {
  id: string;
  workerId: string;
}

export interface WorkerStopResult {
  ok: true;
  id: string;
  workerId: string;
  threadId: string;
  outcome: WorkerStopOutcome;
}

export interface ThreadStopInput {
  id: string;
  threadId: string;
  stopWorkers?: boolean;
  cancelFollowups?: boolean;
  cancelPrWatches?: boolean;
  expireProposals?: boolean;
  pauseRoutines?: boolean;
  cancelOrchestration?: boolean;
}

export interface ThreadStopResult {
  ok: true;
  id: string;
  threadId: string;
  workers: Array<{ workerId: string; outcome: WorkerStopOutcome }>;
  cancelledFollowups: string[];
  cancelledPrWatches: string[];
  expiredProposals: string[];
  pausedRoutines: string[];
  cancelledGates?: string[];
  cancelledParallelGroups?: string[];
  cancelledCommittees?: string[];
}

export interface WorkspaceApiDeps {
  externalSettings?: (origin: string, body?: Record<string, unknown>) => Promise<Response>;
  delegateReadonly?(d: import("@isaac2ingrid/protocol").DirectReadonlyDelegation): Promise<{status: number; body: Record<string, unknown>}>;
  diagnosticBundle?(): string;
  ledger: Ledger;
  budget(): BudgetState;
  devices(): WorkspaceDevice[];
  now(): number;
  submitMessage(input: WorkspaceInput): Promise<void>;
  signHandoff?: HandoffService["sign"];
  submitHandoff?: HandoffService["submit"];
  submitAction(input: WorkspaceActionInput): Promise<void>;
  /** ADR-0003 / ADR-0009: stop the turn the owner is watching in the given scope (`null`/omitted = Home).
   *  Absent in deployments/test doubles that never open a model session. */
  stopTurn?(input: { id: string; threadId?: string | null; roleId?: string | null; stopSharedHome?: boolean }): Promise<{ stopped: "running" | "queued" | "none"; cancelled: string[] }>;
  /** ADR-0009 Stage 4: tool-less read-only `/btw` side-ask that never enters any pi session transcript. */
  sideAsk?(input: { id: string; threadId?: string | null; roleId?: string | null; question: string }, signal: AbortSignal): Promise<{ ok: true; id: string; answer: string; threadId: string | null; roleId?: string | null }>;
  endSession(sid: string): void;
  listSessions?(currentSid: string): Promise<Array<{
    id: string;
    authMethod: "password" | "passkey" | "link";
    createdAt: number;
    lastSeenAt: number;
    expiresAt: number;
    current: boolean;
  }>>;
  revokeSession?(publicId: string, currentSid: string): Promise<{ revoked: boolean; wasCurrent: boolean }>;
  revokeOtherSessions?(currentSid: string): number;
  audit(reason: string, detail: string): void;
  mintArtifactFrameUrl?(artifactId: string, origin: string): Promise<{ artifactId: string; url: string; expiresAt: number } | null>;
  requireOrigin?: boolean;
  settings?(): Promise<unknown>;
  /** Issues #70/#74: the Settings page's runtime model switch — provider + modelId (+
   *  optional baseUrl), with `apiKey` optional once the provider has a sealed key: switching
   * to a previously keyed provider needs no re-entry, while giving a key reseals it (the
   * "fix a rejected key" flow stays the same single form). */
  machineStats?(deviceId:string,signal:AbortSignal): Promise<unknown>;
  saveBackup?(config: unknown): Promise<unknown>;
  saveModel?(input: ModelSwitchInput): Promise<ModelSaveResult>;
  saveAgentModel?(deviceId: string, agent: string, model: string | null): void;
  refreshAgentModels?(input: { deviceId: string; agent: string }, signal: AbortSignal): Promise<{ ok: boolean; code?: string }>;
  modelDraftAction?(id: string, revision: number, action: 'verify' | 'activate' | 'delete'): Promise<ModelSaveResult>;
  selectModel?(input: ComposerModelInput): Promise<unknown>;
  testModel?(input: ModelSwitchInput): Promise<ConnectionTestResult>;
  importModels?(input: ModelSwitchInput): Promise<{ models: { id: string; name: string }[] }>; 
  pairing?(id: string): Promise<{ code: string; expiresAt: number }>;
  revoke?(deviceId: string): void;
  addDirectory?(input: MachineDirectoryInput): Promise<MachineDirectoryResult>;
  browseDirectory?(input: MachineDirectoryBrowseInput, signal: AbortSignal): Promise<DirectoryListing>;
  submitScreenshot?(input:ScreenshotReview|EvidenceReview,signal:AbortSignal):Promise<void>;
  submitReview?(input: ReviewRepair, signal: AbortSignal): Promise<void>;
  reviewCapable?(deviceId: string): boolean;
  diffWorker?(input: WorkerDiffRequestInput, signal: AbortSignal): Promise<WorkerDiffPayload>;
  checkpointWorker?(workerId: string, signal: AbortSignal): Promise<WorkerCheckpointPayload>;
  distillWorker?(input: { id: string; workerId: string; mode: DistillMode }, signal: AbortSignal): Promise<DistillResult>;
  reconcileWorker?(workerId: string): {
    ok: boolean;
    status: "resync_sent" | "machine_offline";
    workerId: string;
    from?: number;
    upTo: number;
    processedUpTo: number;
    applied?: number;
  };
  repoSkillOp?(input: { deviceId: string; op: RepoSkillOpArgs }, signal: AbortSignal): Promise<RepoSkillData>;
  /** ADR-0014 Stage 4: online-only account operation on a connected machine (never queued). */
  accountOp?(input: { deviceId: string; op: AccountOpArgs }, signal: AbortSignal): Promise<AccountOpData>;
  /** ADR-0014 Stage 4: device-code challenges for one machine (public URL + one-time code only). */
  accountLogins?(deviceId: string): AccountLoginChallengeView[];
  /** Per-DO-instance in-flight dedup table for `POST /app/api/machines/:id/accounts`. */
  accountOpInFlight?: AccountOpInFlightMap;
  auditWorktrees?(input: { deviceId: string; staleDays: number; repoId?: string }, signal: AbortSignal): Promise<MachineWorktreeAuditResponse>;
  cleanupWorktrees?(input: { id: string; deviceId: string; op: WorktreeCleanupArgs }, signal: AbortSignal): Promise<ReconciledWorktreeCleanupResponse>;
  stopWorker?(input: WorkerStopInput): Promise<WorkerStopResult>;
  coldHandoffWorker?(input: ColdHandoffWorkerInput): Promise<ColdHandoffWorkerOutcome>;
  handoffWorker?(input: InPlaceHandoffInput): Promise<InPlaceHandoffOutcome>;
  ownerTakeovers?: OwnerTakeovers;
  hasInPlaceHandoffCapability?(deviceId: string): boolean;
  getMachineDrainState?(deviceId: string): { draining: boolean; drainingSince: number | null };
  stopThread?(input: ThreadStopInput): Promise<ThreadStopResult>;
  rotateThreadSession?(
    threadId: string,
    reason: string,
  ): Promise<
    | { ok: true; sessionId: string; previousSessionId: string | null; generation: number }
    | { ok: false; status: 404 | 409; code: "thread_not_found" | "thread_archived" | "run_in_progress" }
  >;
  rotateRoleSession?(
    roleId: string,
    reason: string,
  ): Promise<
    | { ok: true; sessionId: string; previousSessionId: string | null; generation: number }
    | { ok: false; status: 404 | 409; code: "role_not_found" | "role_archived" | "run_in_progress" }
  >;
  onQuietPolicyChanged?(turnedOff: boolean): Promise<void> | void;
  onAutoHandoffPolicyChanged?(): Promise<void> | void;
  onAutoSharePolicyChanged?(): Promise<void> | void;
  onApiTokenRevoked?(tokenId: string): void;
  inboundSourcesApi?: {
    configure(source: InboundWebhookSource, secret: string, pausedUntil?: number | null): Promise<void> | void;
    pause(source: InboundWebhookSource, pausedUntil: number | null): boolean;
    replay(opts?: { source?: InboundWebhookSource; limit?: number }): Promise<{ replayed: number; eventKeys: string[] }>;
  };
  artifactShares?: {
    media?(artifactId:string):Promise<unknown[]>;
    feedback?(body:unknown,origin:string):Promise<unknown>;
    createOwnerShare(args: {
      artifactId: string;
      ttl?: unknown;
      titleOverride?: unknown;
      includeAssets?: unknown;
      excludedRelKeys?: unknown;
      copies?: unknown;
      confirmHighRiskRedaction?: unknown;
      recentAuth: boolean;
      requestOrigin: string;
    }): Promise<CreateOwnerShareResult>;
    listShares(args: {
      artifactId?: string;
      threadId?: string;
      requestOrigin: string;
    }): Promise<{ shares: ArtifactShareView[]; activeAutoCount: number; maxAutoActive: number }>;
    revokeShare(shareId: string, requestOrigin: string): Promise<{
      found: boolean;
      revoked: boolean;
      alreadyRevoked: boolean;
      share: ArtifactShareView | null;
    }>;
  };
  armInspections?: () => Promise<void>;
  onCouncilFinalized?: () => void;
  spawnCouncil?: Parameters<typeof councilAction>[1];
  cancelFanout?(input: CancelFanoutRequest): Promise<CancelFanoutOutcome>;
  draftPlanFromCommittee?(input: { id: string; committeeId: string; phaseRevision?:number }): Promise<Record<string, unknown>>;
  deletion?: ThreadDeletion;
  archiveThread?(input: ThreadArchiveInput): Promise<ThreadArchiveResult>;
  diagnosePrWatch?(input: PrWatchDiagnosisInput, signal: AbortSignal): Promise<PrWatchDiagnosisResponse>;
  githubToken?(): string | undefined;
  controlPlane?: Omit<ControlPlaneDeps, "ledger" | "budget" | "audit">;
  rolesApi?: Omit<RolesApiDeps, "ledger" | "tx" | "budget" | "audit" | "onChanged">;
  /** `attestation`/the WebAuthn wire fields stay `unknown` here on purpose (synthesis graft 1):
   *  only webauthn.ts's verifyRegistrationResponse/verifyAssertionResponse ever assert their
   *  shape — this layer validates only that the JSON body is an object with the right keys
   *  present as non-empty strings, same depth as every other branch below. */
  webauthnRegisterOptions?(sid: string, rpId: string): Promise<{
    challenge: string;
    challengeToken: string;
    rpId: string;
    userId: string;
    excludeCredentials: { id: string; transports: string[] }[];
  }>;
  webauthnRegisterVerify?(sid: string, rpId: string, origin: string, label: string, attestation: unknown): Promise<void>;
  webauthnRemove?(credentialId: string): void | Promise<void>;
  pushSubscribe?(subscription: unknown, timeZone: string, quiet: boolean): boolean | Promise<boolean>;
  pushUnsubscribe?(endpoint: string): void;
  pushTest?(endpoint: string): Promise<boolean>;
}

export interface ApiSession {
  sid: string;
  /** Non-reversible public identifier of this session (matches `/app/api/sessions` entries). */
  publicId?: string;
  csrf: string;
  strongAuth?: boolean;
  /** Passkey enrollment/removal, revoking other sessions, and high-risk ops mutations require a recent password or passkey ceremony. */
  recent: boolean;
}

/** A message may be long (pasted logs), but not unbounded: the model sees it verbatim. */
export const MAX_MESSAGE_CHARS = 16_000;
export const REQUEST_ID = /^[\w-]{8,128}$/;
export const THREAD_ID = /^[\w-]{1,128}$/;
export const CARD_ID = /^[\w:.-]{1,256}$/;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

/** Length-independent comparison, so the token check does not leak a matching prefix. */
function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function parseApiMessage(body: Record<string, unknown>): { id?: string; text: string; replyTo?: string; threadId?: string; roleId?: string } {
  if ("suppliedMaterials" in body || "ownerInstruction" in body) throw new WorkspaceError("bad_request");
  const { id, text, replyTo, threadId, roleId } = body;
  if (id !== undefined && (typeof id !== "string" || !REQUEST_ID.test(id))) throw new WorkspaceError("bad_request");
  if (typeof text !== "string" || text.trim() === "" || text.length > MAX_MESSAGE_CHARS) throw new WorkspaceError("bad_request");
  if (replyTo !== undefined && (typeof replyTo !== "string" || !CARD_ID.test(replyTo))) throw new WorkspaceError("bad_request");
  if (threadId !== undefined && (typeof threadId !== "string" || !THREAD_ID.test(threadId))) throw new WorkspaceError("bad_request");
  if (roleId !== undefined && (typeof roleId !== "string" || !ROLE_ID_RE.test(roleId))) throw new WorkspaceError("bad_request");
  if (threadId !== undefined && roleId !== undefined) throw new WorkspaceError("bad_request");
  return {
    ...(id !== undefined ? { id } : {}),
    text,
    ...(replyTo !== undefined ? { replyTo } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(roleId !== undefined ? { roleId } : {}),
  };
}

function parseMessage(body: Record<string, unknown>): WorkspaceInput {
  const { id, text, replyTo, threadId, roleId } = parseApiMessage(body);
  if (id === undefined) throw new WorkspaceError("bad_request");
  return { id, text, ...(threadId ? { threadId } : {}), ...(roleId ? { roleId } : {}), ...(replyTo ? { replyTo } : {}) };
}

function parseAction(body: Record<string, unknown>): WorkspaceActionInput {
  const { id, cardId, action, repoId, targetMode, targetToken, note } = body;
  if (typeof id !== "string" || !REQUEST_ID.test(id)) throw new WorkspaceError("bad_request");
  if (typeof cardId !== "string" || !CARD_ID.test(cardId)) throw new WorkspaceError("bad_request");
  if (typeof action !== "string" || action === "" || action.length > 256) throw new WorkspaceError("bad_request");
  let cleanNote: string | undefined;
  if (note !== undefined && note !== null && note !== "") {
    if (typeof note !== "string" || new TextEncoder().encode(note).byteLength > 2048) {
      throw new WorkspaceError("bad_request");
    }
    cleanNote = note.trim();
  }
  let cleanRepoId: string | undefined;
  if (repoId !== undefined && repoId !== null && repoId !== "") {
    if (typeof repoId !== "string" || !repoId.trim() || repoId.length > 512) {
      throw new WorkspaceError("bad_request");
    }
    cleanRepoId = repoId.trim();
  }
  let cleanTargetMode: "pinned" | "selected" | undefined;
  if (targetMode !== undefined && targetMode !== null && targetMode !== "") {
    if (targetMode !== "pinned" && targetMode !== "selected") {
      throw new WorkspaceError("bad_request");
    }
    cleanTargetMode = targetMode;
  }
  let cleanTargetToken: string | undefined;
  if (targetToken !== undefined && targetToken !== null && targetToken !== "") {
    if (typeof targetToken !== "string" || !targetToken.trim() || targetToken.length > 128) {
      throw new WorkspaceError("bad_request");
    }
    cleanTargetToken = targetToken.trim();
  }
  if ((cleanRepoId !== undefined) !== (cleanTargetMode !== undefined) || (cleanTargetToken !== undefined && cleanTargetMode === undefined)) {
    throw new WorkspaceError("bad_request");
  }
  return {
    id,
    cardId,
    action,
    ...(cleanRepoId ? { repoId: cleanRepoId } : {}),
    ...(cleanTargetMode ? { targetMode: cleanTargetMode } : {}),
    ...(cleanTargetToken ? { targetToken: cleanTargetToken } : {}),
    ...(cleanNote ? { note: cleanNote } : {}),
  };
}

/** Issue #70: provider + modelId (+ optional baseUrl) and the matching API key, all required
 *  together — switching provider always needs a new key, and re-submitting the same
 *  provider/modelId still reseals the key (the "fix a rejected key" flow is this same form). */
function parseModelSwitch(body: Record<string, unknown>): ModelSwitchInput {
  const { provider, modelId, apiKey, baseUrl, thinkingLevel, headers, importedModelIds, thinkingJson, autoTest } = body;
  if (thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel)) throw new WorkspaceError("bad_request");
  if (typeof provider !== "string" || !provider.trim() || provider.length > 128) throw new WorkspaceError("bad_request");
  if (typeof modelId !== "string" || !modelId.trim() || modelId.length > 256) throw new WorkspaceError("bad_request");
  if (apiKey !== undefined && (typeof apiKey !== "string" || apiKey.length > 8192)) throw new WorkspaceError("bad_request");
  if (baseUrl !== undefined && (typeof baseUrl !== "string" || baseUrl.length > 2048)) throw new WorkspaceError("bad_request");
  if (importedModelIds !== undefined && (!Array.isArray(importedModelIds) || importedModelIds.length > 500 || importedModelIds.some((id) => typeof id !== "string" || !id || id.length > 200) || !baseUrl)) throw new WorkspaceError("bad_request");
  if (headers !== undefined && (headers === null || typeof headers !== "object" || Array.isArray(headers) || Object.keys(headers).length > 12 || Object.entries(headers).some(([name, value]) => !/^[a-z0-9-]{1,64}$/i.test(name) || /^(authorization|host|content-length|connection|transfer-encoding|cookie)$/i.test(name) || typeof value !== "string" || value.length > 1024 || /[\r\n]/.test(value)))) throw new WorkspaceError("bad_request");
  if (autoTest !== undefined && typeof autoTest !== "boolean") throw new WorkspaceError("bad_request");
  // The declaration is stored as the canonical JSON this layer produced, so a stored row can
  // only ever carry levels that exist (an unknown name is rejected here, not silently widened).
  let declaration: string | null | undefined;
  if (thinkingJson !== undefined && thinkingJson !== null) {
    if (typeof thinkingJson !== "string" || thinkingJson.length > 4096) throw new WorkspaceError("bad_request");
    if (thinkingJson.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(thinkingJson);
      } catch {
        throw new WorkspaceError("thinking_levels_invalid", 400);
      }
      const canonical = parseThinkingDeclaration(parsed);
      if (!canonical) throw new WorkspaceError("thinking_levels_invalid", 400);
      declaration = JSON.stringify(canonical);
    } else declaration = null;
  } else if (thinkingJson === null) declaration = null;
  return {
    provider: provider.trim(),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    modelId: modelId.trim(),
    ...(typeof apiKey === "string" && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    ...(typeof baseUrl === "string" && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
    ...(headers !== undefined ? { headers: headers as Record<string, string> } : {}),
    ...(importedModelIds !== undefined ? { importedModelIds: importedModelIds as string[] } : {}),
    ...(declaration !== undefined ? { thinkingJson: declaration } : {}),
    ...(autoTest !== undefined ? { autoTest } : {}),
  };
}

const inFlightFanoutRequests = new Map<
  string,
  { fingerprint: string; promise: Promise<{ status: number; body: Record<string, unknown> }> }
>();

async function runIdempotentFanoutRequest(
  deps: WorkspaceApiDeps,
  reqKey: string,
  fingerprint: string,
  execute: () => Promise<{ status: number; body: Record<string, unknown> }>,
): Promise<Response> {
  const existingInFlight = inFlightFanoutRequests.get(reqKey);
  if (existingInFlight) {
    if (existingInFlight.fingerprint !== fingerprint) {
      throw new WorkspaceError("id_conflict", 409);
    }
    const res = await existingInFlight.promise;
    return json(res.body, res.status);
  }
  const replay = checkReplay<{ status: number; body: Record<string, unknown> }>(deps.ledger, reqKey, fingerprint);
  // Preserve the fingerprint while delivery is unknown. Also recover entries
  // written as done by older builds, without accepting a different payload.
  const unresolved = (res: { status: number; body: Record<string, unknown> }) =>
    res.status === 409 && typeof res.body.error === "string" && res.body.error.endsWith("_unconfirmed");
  if (replay && !unresolved(replay)) return json(replay.body, replay.status);

  deps.ledger.webRequests.start(reqKey, JSON.stringify({ req: fingerprint }));
  const work = (async () => {
    try {
      const res = await execute();
      if (!unresolved(res)) saveReplay(deps.ledger, reqKey, fingerprint, res);
      return res;
    } catch (err) {
      if (reqKey.startsWith("review:") && err instanceof WorkspaceError && err.status === 409) {
        const res = {status:409, body:{ok:false, error:err.code, ...err.details}};
        if (!unresolved(res)) saveReplay(deps.ledger, reqKey, fingerprint, res);
        return res;
      }
      deps.ledger.webRequests.abandon(reqKey);
      throw err;
    } finally {
      inFlightFanoutRequests.delete(reqKey);
    }
  })();
  inFlightFanoutRequests.set(reqKey, { fingerprint, promise: work });
  const res = await work;
  return json(res.body, res.status);
}

function parseBoundedIntParam(raw: string | null, min: number, max: number, fallback: number): number {
  if (raw === null || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new WorkspaceError("bad_request", 400);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new WorkspaceError("bad_request", 400);
  }
  return parsed;
}

function readWorkspaceSearch(
  ledger: Ledger,
  searchParams: URLSearchParams,
  githubToken?: string,
): WorkspaceSearchResponse {
  const rawQ = searchParams.get("q") ?? "";
  if ([...rawQ].length > 2_000) throw new WorkspaceError("bad_request", 400);

  const rawScope = searchParams.get("scope") ?? "all";
  if (!isWorkspaceSearchScope(rawScope)) throw new WorkspaceError("bad_request", 400);

  const rawThreadId = searchParams.get("threadId");
  let threadId: string | null = null;
  if (rawThreadId !== null && rawThreadId !== "") {
    if (!THREAD_ID.test(rawThreadId)) throw new WorkspaceError("bad_request", 400);
    threadId = rawThreadId;
  }

  const rawArchived = searchParams.get("includeArchived");
  let includeArchived = true;
  if (rawArchived !== null && rawArchived !== "") {
    if (rawArchived === "1" || rawArchived === "true") includeArchived = true;
    else if (rawArchived === "0" || rawArchived === "false") includeArchived = false;
    else throw new WorkspaceError("bad_request", 400);
  }

  const limit = parseBoundedIntParam(searchParams.get("limit"), 1, SEARCH_MAX_LIMIT, SEARCH_DEFAULT_LIMIT);

  return ledger.search.query({
    q: rawQ,
    scope: rawScope,
    threadId,
    includeArchived,
    limit,
    ...(githubToken ? { githubToken } : {}),
  });
}

function readWorkspaceMessagesAround(
  ledger: Ledger,
  searchParams: URLSearchParams,
): WorkspaceMessagesAroundResult {
  const messageId = searchParams.get("messageId") ?? "";
  if (!messageId || !CARD_ID.test(messageId)) throw new WorkspaceError("bad_request", 400);

  const rawThreadId = searchParams.get("threadId");
  let threadId: string | null | undefined;
  if (rawThreadId !== null && rawThreadId !== "") {
    if (!THREAD_ID.test(rawThreadId)) throw new WorkspaceError("bad_request", 400);
    threadId = rawThreadId;
  }

  const limit = parseBoundedIntParam(searchParams.get("limit"), 5, 60, 30);
  const result = workspaceMessagesAround({
    ledger,
    messageId,
    ...(threadId !== undefined ? { threadId } : {}),
    limit,
  });
  if (!result) throw new WorkspaceError("message_not_found", 404);
  return result;
}

function readWorkspaceTelemetry(
  ledger: Ledger,
  budgetState: BudgetState,
  searchParams: URLSearchParams,
  now: number,
): WorkspaceTelemetryResponse {
  const days = parseTelemetryDays(searchParams.get("days"));
  if (days === null) throw new WorkspaceError("invalid_days", 400);
  return ledger.telemetry.query({
    days,
    budgetState,
    at: now,
  });
}

export async function handleWorkspaceApi(request: Request, url: URL, session: ApiSession, deps: WorkspaceApiDeps): Promise<Response> {
  const job = /^\/app\/api\/thread-cleanups\/([\w-]{1,128})$/.exec(url.pathname);
  if (job && request.method === "GET" && deps.deletion) {
    try { return json(deps.deletion.status(job[1]!)); }
    catch (error) {
      if (error instanceof WorkspaceError) return json({error:error.code},error.status);
      throw error;
    }
  }
  const impactMatch = /^\/app\/api\/threads\/([\w-]{1,128})\/cleanup-impact$/.exec(url.pathname);
  if (impactMatch && request.method === "GET") {
    const thread = deps.ledger.threads.get(impactMatch[1]!);
    return thread ? json(cleanupImpact(deps.ledger, thread, deps.now(), deps.rolesApi?.isDeviceOnline)) : json({ error: "thread_not_found" }, 404);
  }
  const constraints = /^\/app\/api\/threads\/([\w-]{1,128})\/constraints$/.exec(url.pathname);
  if (constraints && request.method === "GET") {
    const thread = deps.ledger.threads.get(constraints[1]!);
    if (!thread) return json({error:"thread_not_found"},404);
    return json({revision:thread.constraintRevision, facts:deps.ledger.continuation.list(thread.threadId,true)});
  }
  if (url.pathname === "/app/api/settings/continuation" && request.method === "GET")
    return json({policy:deps.ledger.continuation.policy()});
  if (url.pathname === "/app/api/diagnostics/bundle" && request.method === "GET" && deps.diagnosticBundle) {
    return json({ preview: deps.diagnosticBundle() });
  }
  if (url.pathname === "/app/api/workspace") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const includeArchived = url.searchParams.get("includeArchived") === "1";
    return json({
      ...workspaceSnapshot({
        ledger: deps.ledger,
        budget: deps.budget(),
        devices: deps.devices(),
        now: deps.now(),
        includeArchived,
        isDeviceOnline: deps.rolesApi?.isDeviceOnline,
        getMachineDrainState: deps.getMachineDrainState,
        canTakeOver: id => deps.ownerTakeovers?.capable(id) === true,
        hasInPlaceHandoffCapability: deps.hasInPlaceHandoffCapability,
        accountLogins: deps.accountLogins,
      }),
      csrf: session.csrf,
    });
  }
  if (url.pathname === "/app/api/search") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    try {
      return json(readWorkspaceSearch(deps.ledger, url.searchParams, deps.githubToken?.()));
    } catch (error) {
      if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  }
  if (url.pathname === "/app/api/telemetry") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    try {
      return json(readWorkspaceTelemetry(deps.ledger, deps.budget(), url.searchParams, deps.now()));
    } catch (error) {
      if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  }
  if (url.pathname === "/app/api/messages/around") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    try {
      return json(readWorkspaceMessagesAround(deps.ledger, url.searchParams));
    } catch (error) {
      if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  }
  if (url.pathname === "/app/api/messages/page") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    try {
      return json(readWorkspaceMessagesPage(deps.ledger, url.searchParams, null, parseBoundedIntParam));
    } catch (error) {
      if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  }
  const threadMessagesMatch = /^\/app\/api\/threads\/([\w-]{1,128})\/messages$/.exec(url.pathname);
  if (threadMessagesMatch) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    try {
      return json(readWorkspaceMessagesPage(deps.ledger, url.searchParams, threadMessagesMatch[1]!, parseBoundedIntParam));
    } catch (error) {
      if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  }
  if (url.pathname === "/app/api/settings" && request.method === "GET" && deps.settings) return json(await deps.settings());
  if (url.pathname === "/app/api/settings/quiet-policy") {
    if (request.method === "GET") {
      return json({ policy: deps.ledger.quietPolicy.get() });
    }
    if (request.method !== "PUT") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/settings/auto-handoff") {
    if (request.method === "GET") {
      return json({ ok: true, policy: deps.ledger.autoHandoffPolicy.get() });
    }
    if (request.method !== "PUT") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/settings/auto-share") {
    if (request.method === "GET") {
      return json({
        ok: true,
        policy: deps.ledger.artifactShares.getAutoSharePolicy(),
        activeAutoCount: deps.ledger.artifactShares.countActiveAuto(deps.now()),
        maxAutoActive: AUTO_SHARE_MAX_ACTIVE,
      });
    }
    if (request.method !== "PUT") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/settings/external") {
    if (request.method === "GET" && deps.externalSettings) return deps.externalSettings(url.origin);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/settings/api-tokens") {
    if (request.method === "GET") {
      return json({
        tokens: deps.ledger.apiTokens.list(deps.now()),
        scopes: [...API_TOKEN_SCOPES],
        automationPreset: AUTOMATION_TOKEN_PRESET,
      });
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/sessions") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const sessions = deps.listSessions ? await deps.listSessions(session.sid) : [];
    return json({ sessions });
  }
  if (url.pathname === "/app/api/memory") {
    if (request.method === "GET") {
      try {
        return json(readMemoryControlPlane(deps.ledger, url.searchParams));
      } catch (error) {
        if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
        throw error;
      }
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/profiles") {
    if (request.method === "GET") {
      return json(
        readProfilesControlPlane(deps.ledger, {
          isDeviceDraining: (id) => Boolean(deps.getMachineDrainState?.(id)?.draining),
        }),
      );
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/recipes") {
    if (request.method === "GET") {
      return json(readRecipesControlPlane(deps.ledger));
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/roles") {
    if (request.method === "GET") {
      return json(readRolesControlPlane(deps.ledger, deps.rolesApi?.isDeviceOnline));
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  const roleMessagesMatch = /^\/app\/api\/roles\/([\w-]{1,128})\/messages$/.exec(url.pathname);
  if (roleMessagesMatch) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    try {
      return json(readRoleMessagesPage(deps.ledger, roleMessagesMatch[1]!, url.searchParams, parseBoundedIntParam));
    } catch (error) {
      if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  }
  if (/^\/app\/api\/roles\/[\w-]{1,128}\/skills$/.test(url.pathname)) {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/role-skills") {
    if (request.method === "GET") {
      return json(readRoleSkillsControlPlane(deps.ledger));
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  const roleSkillDetailMatch = /^\/app\/api\/role-skills\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname);
  if (roleSkillDetailMatch) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    try {
      return json(readRoleSkillDetailControlPlane(deps.ledger, roleSkillDetailMatch[1]!));
    } catch (error) {
      if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  }
  if (url.pathname === "/app/api/inbound-routes") {
    if (request.method === "GET") {
      return json(readInboundRoutesControlPlane(deps.ledger));
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/inbound-sources") {
    if (request.method === "GET") {
      return json({
        sources: deps.ledger.inboundSources.list(),
        skippedPending: deps.ledger.skippedEvents.listPending(undefined, 50).map(({ id, source, eventKey, summary, receivedAt }) => ({
          id,
          source,
          eventKey,
          summary,
          receivedAt,
        })),
      });
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/projects") {
    if (request.method === "GET") {
      try {
        return json(readProjectsControlPlane(deps.ledger, url.searchParams, deps.now()));
      } catch (error) {
        if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
        throw error;
      }
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (/^\/app\/api\/projects\/[\w-]{1,128}\/threads$/.test(url.pathname)) {
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/thread-deps") {
    if (request.method === "GET") {
      try {
        return json(readThreadDepsControlPlane(deps.ledger, url.searchParams));
      } catch (error) {
        if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
        throw error;
      }
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/ops") {
    if (request.method === "GET") {
      const limit = parseBoundedIntParam(url.searchParams.get("limit"), 1, 100, 30);
      return json(readOpsControlPlane(deps.ledger, limit));
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  if (url.pathname === "/app/api/machine-stats" && deps.machineStats) {
    const id=url.searchParams.get("deviceId");
    if (!id || id.length>128) return json({error:"bad_request"},400);
    const result=await deps.machineStats(id,request.signal);
    return result ? json(result) : json({error:"unavailable"},503);
  }
  if (url.pathname === "/app/api/runs") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const limit = parseBoundedIntParam(url.searchParams.get("limit"), 1, 100, 30);
    const ops = readOpsControlPlane(deps.ledger, limit);
    return json({ runs: ops.runs, circuitBreakers: ops.circuitBreakers, maxAutoHops: ops.maxAutoHops });
  }
  if (url.pathname === "/app/api/artifacts") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const artifactId = url.searchParams.get("artifactId")?.trim();
    if (artifactId) {
      const artifact = deps.ledger.artifacts.get(artifactId);
      if (!artifact) return json({ error: "not_found" }, 404);
      const key=url.searchParams.get("relKey");
      if (key) {
        const asset=deps.ledger.artifacts.getAsset(artifactId,key);
        if (!asset || asset.sha256!==url.searchParams.get("sha256") || !["image/jpeg","image/png","image/webp"].includes(asset.mimeType))
          return json({error:"not_found"},404);
        return new Response(new Uint8Array(asset.bytes),{headers:{"content-type":asset.mimeType,
          "cache-control":"private, no-store","x-content-type-options":"nosniff","content-security-policy":"default-src 'none'; sandbox"}});
      }
      const assets = deps.ledger.artifacts.listAssets(artifactId);
      return json({ artifact, assets, media:await deps.artifactShares?.media?.(artifactId)??[] });
    }
    const threadId = url.searchParams.get("threadId")?.trim();
    if (!threadId) return json({ error: "bad_request" }, 400);
    return json({ artifacts: deps.ledger.artifacts.listByThread(threadId) });
  }
  if (url.pathname === "/app/api/artifacts/shares" && deps.artifactShares) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const artifactId = url.searchParams.get("artifactId")?.trim() || undefined;
    const threadId = url.searchParams.get("threadId")?.trim() || undefined;
    const result = await deps.artifactShares.listShares({
      ...(artifactId ? { artifactId } : {}),
      ...(threadId ? { threadId } : {}),
      requestOrigin: url.origin,
    });
    const artifact = artifactId ? deps.ledger.artifacts.get(artifactId) : null;
    return json({ ok: true, ...result, ...(artifact ? {
      images: deps.ledger.artifacts.listAssets(artifact.artifactId).map(({relKey, caption, byteLength, sha256}) =>
        ({relKey, caption, byteLength, sha256})),
      embeddedImages: hasEmbeddedImages(artifact.content),
      pixelsRedacted: false,
    } : {}) });
  }
  const frameUrlMatch = /^\/app\/api\/artifacts\/([A-Za-z0-9_-]{1,128})\/frame-url$/.exec(url.pathname);
  if (frameUrlMatch && deps.mintArtifactFrameUrl) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const artifactId = frameUrlMatch[1]!;
    const artifact = deps.ledger.artifacts.get(artifactId);
    if (!artifact || (artifact.kind !== "html_report" && artifact.kind !== "html_decision")) {
      return json({ error: "not_found" }, 404);
    }
    const signed = await deps.mintArtifactFrameUrl(artifactId, url.origin);
    if (!signed) return json({ error: "unavailable" }, 503);
    return json(signed, 200);
  }
  if (url.pathname === "/app/api/schedules" && deps.controlPlane) {
    if (request.method === "GET") {
      return json(
        await readSchedulesControlPlane({
          ...deps.controlPlane,
          ledger: deps.ledger,
          budget: deps.budget,
          audit: deps.audit,
        }),
      );
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  }
  const worktreeAuditMatch = /^\/app\/api\/machines\/([\w-]{1,128})\/worktrees\/audit$/.exec(url.pathname);
  if (worktreeAuditMatch && deps.auditWorktrees) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    try {
      const staleDays = parseAuditStaleDays(url.searchParams.get("staleDays"));
      if (staleDays === null) throw new WorkspaceError("invalid_stale_days", 400);
      const rawRepoId = url.searchParams.get("repoId");
      const repoId = rawRepoId !== null && rawRepoId.trim() !== "" ? rawRepoId.trim() : undefined;
      if (repoId !== undefined && repoId.length > 1024) throw new WorkspaceError("bad_request", 400);
      return json(
        await deps.auditWorktrees(
          { deviceId: worktreeAuditMatch[1]!, staleDays, ...(repoId !== undefined ? { repoId } : {}) },
          request.signal,
        ),
      );
    } catch (error) {
      if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  }
  const machineAccountsMatch = /^\/app\/api\/machines\/([\w-]{1,128})\/accounts$/.exec(url.pathname);
  if (machineAccountsMatch && request.method !== "POST") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    try {
      const view = readMachineAccountsView(
        deps.ledger,
        deps.devices(),
        machineAccountsMatch[1]!,
        deps.now(),
        deps.rolesApi?.isDeviceOnline,
      );
      return json({ ...view, logins: view.revoked ? [] : (deps.accountLogins?.(view.deviceId) ?? []) });
    } catch (error) {
      if (error instanceof WorkspaceError) return json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  }
  if (request.method !== "POST" && request.method !== "PATCH" && request.method !== "PUT") return json({ error: "not_found" }, 404);

  const origin = request.headers.get("origin");
  const archiveCollection = url.pathname === "/app/api/threads/archive-preview" ||
    url.pathname === "/app/api/threads/archive-batch";
  const threadMutation = archiveCollection ? null : /^\/app\/api\/threads\/([\w-]{1,128})(?:\/(?:archive|delete|stop|read|rotate-session|takeover|workflow|constraints))?$/.exec(url.pathname);
  const threadAction = threadMutation?.[0].split("/")[5];
  const requireOrigin =
    deps.requireOrigin ||
    url.pathname === "/app/api/settings/external" ||
    url.pathname === "/app/api/handoff" ||
    url.pathname === "/app/api/delegations/readonly" ||
    url.pathname === "/app/api/settings/quiet-policy" ||
    url.pathname === "/app/api/settings/continuation" ||
    url.pathname === "/app/api/settings/auto-handoff" ||
    url.pathname === "/app/api/settings/auto-share" ||
    url.pathname === "/app/api/settings/api-tokens" ||
    url.pathname.startsWith("/app/api/artifacts/") ||
    url.pathname === "/app/api/memory" ||
    url.pathname === "/app/api/profiles" ||
    url.pathname === "/app/api/recipes" ||
    url.pathname === "/app/api/roles" ||
    /^\/app\/api\/roles\/[\w-]{1,128}\/(?:suggestions|skills|rotate-session)$/.test(url.pathname) ||
    url.pathname === "/app/api/role-skills" ||
    url.pathname === "/app/api/inbound-routes" ||
    url.pathname === "/app/api/inbound-sources" ||
    url.pathname === "/app/api/projects" ||
    /^\/app\/api\/projects\/[\w-]{1,128}\/threads$/.test(url.pathname) ||
    url.pathname === "/app/api/thread-deps" ||
    url.pathname === "/app/api/intent-watches" ||
    url.pathname === "/app/api/council" ||
    url.pathname === "/app/api/playbook" ||
    url.pathname === "/app/api/fanouts/cancel" ||
    url.pathname === "/app/api/fanouts/draft-plan" ||
    url.pathname === "/app/api/ops" ||
    url.pathname === "/app/api/schedules" ||
    url.pathname === "/app/api/threads" ||
    url.pathname === "/app/api/side-ask" ||
    url.pathname === "/app/api/settings/agent-model/refresh" ||
    url.pathname.startsWith("/app/api/machines/directories") ||
    /^\/app\/api\/machines\/[\w-]{1,128}\/worktrees\/cleanup$/.test(url.pathname) ||
    /^\/app\/api\/machines\/[\w-]{1,128}\/accounts$/.test(url.pathname) ||
    url.pathname.startsWith("/app/api/repos/skills/") ||
    url.pathname.startsWith("/app/api/workers/") ||
    /^\/app\/api\/pr-watches\/[A-Za-z0-9_-]{1,80}\/diagnosis$/.test(url.pathname) ||
    archiveCollection ||
    (threadMutation && threadAction !== "read") ||
    url.pathname === "/app/api/sessions/revoke" ||
    url.pathname.startsWith("/app/api/push/");
  if (!sameSecret(request.headers.get("x-csrf-token") ?? "", session.csrf) || (requireOrigin ? origin !== url.origin : origin !== null && origin !== url.origin)) {
    return json({ error: "forbidden" }, 403);
  }
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return json({ error: "json_required" }, 415);

  try {
    if (threadMutation && threadAction !== "delete" && deps.ledger.threads.get(threadMutation[1]!)?.deleting)
      throw new WorkspaceError("thread_deleting",409);
    if (url.pathname === "/app/api/delegations/readonly" && request.method === "POST" && deps.delegateReadonly) {
      const parsed = DirectReadonlyDelegationSchema.safeParse(await readJson(request));
      if (!parsed.success) return json({ error: "bad_request" }, 400);
      const d = parsed.data;
      return await runIdempotentFanoutRequest(deps, "readonly:" + d.requestId, JSON.stringify(d), async () => {
        if (!deps.devices().some(m => m.deviceId === d.deviceId && !m.revoked && m.online)) {
          return { status: 409, body: { error: "device_unavailable" } };
        }
        return deps.delegateReadonly!(d);
      });
    }
    if (constraints && request.method==="POST") {
      const body=await readJson(request);
      const by="user:workspace:"+(session.publicId ?? "owner");
      if (!deps.ledger.continuation.confirm(constraints[1]!,by,body))
        return json({error:"invalid_or_stale_confirmation"},409);
      deps.controlPlane?.onChanged?.();
      return json({ok:true});
    }
    if (request.method === "PUT") {
      if (url.pathname === "/app/api/settings/continuation") {
        const policy=deps.ledger.continuation.configure(await readJson(request));
        if (!policy) return json({error:"bad_request"},400);
        deps.controlPlane?.onChanged?.();
        return json({policy});
      }
      if (url.pathname === "/app/api/settings/quiet-policy") {
        const body = await readJson(request);
        const current = deps.ledger.quietPolicy.get();
        const validated = validateQuietPolicyUpdate(body, current);
        if (!validated.ok) return json({ error: validated.error }, 400);
        const { policy, turnedOff } = deps.ledger.quietPolicy.save(validated.next, deps.now());
        deps.audit(
          "quiet_policy_updated",
          `enabled=${policy.enabled} tz=${policy.timeZone} ${policy.startHour}-${policy.endHour} critPush=${policy.allowCriticalPush} critHook=${policy.allowCriticalWebhook} digest=${policy.morningDigestEnabled}`,
        );
        await deps.onQuietPolicyChanged?.(turnedOff);
        return json({ ok: true, policy });
      }
      if (url.pathname === "/app/api/settings/auto-handoff") {
        const body = await readJson(request);
        const validated = validateAutoHandoffPolicyUpdate(body);
        if (!validated.ok) return json({ error: validated.error }, 400);
        const policy = deps.ledger.autoHandoffPolicy.save(validated.next, deps.now());
        deps.audit(
          "auto_handoff_policy_updated",
          `enabled=${policy.enabled} minWait=${policy.minWaitMinutes} max24h=${policy.maxEngineSwitchesPer24h} order=${policy.agentOrder?.join(",") ?? "-"}`,
        );
        await deps.onAutoHandoffPolicyChanged?.();
        return json({ ok: true, policy });
      }
      if (url.pathname === "/app/api/settings/auto-share") {
        // Review M3: enabling or modifying auto-share publishes artifacts externally, so require recent strong auth.
        if (!session.recent) {
          return json({ error: "reauth_required" }, 403);
        }
        const body = await readJson(request);
        const validated = validateAutoSharePolicyUpdate(body);
        if (!validated.ok) return json({ error: validated.error }, 400);
        const policy = deps.ledger.artifactShares.saveAutoSharePolicy(validated.next, deps.now());
        deps.audit(
          "auto_share_policy_updated",
          `enabled=${policy.enabled} ttl=${policy.ttl} kinds=${policy.kinds.join(",")} targets=${policy.targets.join(",")}`,
        );
        await deps.onAutoSharePolicyChanged?.();
        return json({ ok: true, policy });
      }
      return json({ error: "method_not_allowed" }, 405);
    }
    const workflowMatch = /^\/app\/api\/threads\/([\w-]{1,128})\/workflow$/.exec(url.pathname);
    if (workflowMatch && request.method === "PATCH") {
      const body = await readJson(request);
      const { workflowRevision, doneMeans, nextAction } = body;
      const valid = (v: unknown): v is string | null => v === null ||
        (typeof v === "string" && v.length <= 1000 && !v.includes("\0"));
      const projection = deps.ledger.continuation.list(workflowMatch[1]!).filter(f => f.kind === "acceptance")
        .map(f => f.body).join("\n");
      if (Object.keys(body).length !== 3 || (!valid(doneMeans) && doneMeans !== projection) || !valid(nextAction) ||
          typeof workflowRevision !== "number" || !Number.isSafeInteger(workflowRevision) || workflowRevision < 0) {
        return json({ error: "bad_request" }, 400);
      }
      if (!deps.ledger.threads.updateWorkflow(workflowMatch[1]!, workflowRevision, doneMeans?.trim() || null, nextAction?.trim() || null)) {
        return json({ error: "workflow_conflict" }, 409);
      }
      deps.controlPlane?.onChanged?.();
      return json({ workflowRevision: workflowRevision + 1 });
    }
    if (request.method === "POST" && url.pathname === "/app/api/threads/archive-preview") {
      const scope = archiveScope(await readJson(request), false);
      return json(await archiveSelection(deps.ledger, scope, archiveTargets(deps.ledger, scope, deps.now()), deps.now));
    }
    if (request.method === "POST" && url.pathname === "/app/api/threads/archive-batch" && deps.archiveThread) {
      const body = await readJson(request);
      const id = body.id;
      if (typeof id !== "string" || !REQUEST_ID.test(id)) throw new WorkspaceError("bad_request", 400);
      const scope = archiveScope(body, true);
      const key = "archive-batch:" + id;
      const req = JSON.stringify(scope);
      // Freeze even an implicit selection across a restart. A retry cannot pick up new targets.
      if (!deps.ledger.webRequests.get(key)) {
        deps.ledger.webRequests.start(key, JSON.stringify({ req, targets: archiveTargets(deps.ledger, scope, deps.now()) }));
      }
      const archive = deps.archiveThread;
      return await runIdempotentFanoutRequest(deps, key, req, async () => {
        const { targets } = JSON.parse(deps.ledger.webRequests.get(key)!.payload) as { targets: string[] };
        const result = await archiveSelection(deps.ledger, scope, targets, deps.now, { id, archive });
        return { status: 200, body: result };
      });
    }
    const threadPatchMatch = /^\/app\/api\/threads\/([\w-]{1,128})$/.exec(url.pathname);
    if (request.method === "PATCH" && !threadPatchMatch) {
      return json({ error: "method_not_allowed" }, 405);
    }
    if (url.pathname === "/app/api/threads") {
      const out = await handleCreateThreadRequest(request, deps);
      return json(out.body, out.status);
    }
    if (threadPatchMatch) {
      const out = await handlePatchThreadRequest(request, threadPatchMatch[1]!, deps);
      return json(out.body, out.status);
    }
    if ((url.pathname === "/app/api/settings/webauthn/register/options" ||
         url.pathname === "/app/api/settings/webauthn/register/verify" ||
         url.pathname === "/app/api/settings/webauthn/remove" ||
         url.pathname === "/app/api/settings/api-tokens" ||
         url.pathname === "/app/api/settings/external" ||
         url.pathname === "/app/api/recipes" ||
         url.pathname === "/app/api/inbound-sources") && !session.recent) {
      return json({ error: "reauth_required" }, 403);
    }
    if (url.pathname === "/app/api/settings/external" && deps.externalSettings) {
      return await deps.externalSettings(url.origin, await readJson(request));
    }
    if (url.pathname === "/app/api/push/subscribe" && deps.pushSubscribe) {
      const { subscription, timeZone, quiet } = await readJson(request);
      if (typeof timeZone !== "string" || typeof quiet !== "boolean" || !(await deps.pushSubscribe(subscription, timeZone, quiet))) {
        return json({ error: "bad_subscription" }, 400);
      }
      return json({ ok: true });
    }
    if (url.pathname === "/app/api/push/unsubscribe" && deps.pushUnsubscribe) {
      const { endpoint } = await readJson(request);
      if (typeof endpoint !== "string" || endpoint.length > 2048) return json({ error: "bad_request" }, 400);
      deps.pushUnsubscribe(endpoint);
      return json({ ok: true });
    }
    if (url.pathname === "/app/api/push/test" && deps.pushTest) {
      const { endpoint } = await readJson(request);
      if (typeof endpoint !== "string" || !(await deps.pushTest(endpoint))) return json({ error: "not_subscribed" }, 400);
      return json({ ok: true });
    }
    if (url.pathname === "/app/api/pairing" && deps.pairing) {
      const { id } = await readJson(request);
      if (typeof id !== "string" || !REQUEST_ID.test(id)) return json({ error: "bad_request" }, 400);
      const pair = await deps.pairing(id);
      return json({ ...pair, command: `npx @isaac2ingrid/otto connect ${url.origin} ${pair.code}` });
    }
    if (url.pathname === "/app/api/settings/model/backup" && deps.saveBackup) {
      return json(await deps.saveBackup((await readJson(request)).config));
    }
    if (url.pathname === "/app/api/settings/model/selection" && deps.selectModel) {
      const rawBody = await readJson(request);
      const input = parseModelSwitch(rawBody);
      if (input.thinkingLevel === undefined) throw new WorkspaceError("bad_request");
      let threadId: string | null = null;
      if (rawBody.threadId !== undefined && rawBody.threadId !== null && rawBody.threadId !== "") {
        if (typeof rawBody.threadId !== "string" || !THREAD_ID.test(rawBody.threadId)) throw new WorkspaceError("bad_request");
        threadId = rawBody.threadId;
      }
      return json({
        model: await deps.selectModel({
          provider: input.provider,
          modelId: input.modelId,
          thinkingLevel: input.thinkingLevel,
          ...(threadId ? { threadId } : {}),
        }),
      });
    }
    if (url.pathname === "/app/api/settings/model/import" && deps.importModels) {
      return json(await deps.importModels(parseModelSwitch(await readJson(request))));
    }
    if (url.pathname === "/app/api/settings/model/test" && deps.testModel) {
      return json(await deps.testModel(parseModelSwitch(await readJson(request))));
    }
    if (url.pathname === '/app/api/settings/agent-model' && deps.saveAgentModel) {
      const { deviceId, agent, model } = await readJson(request);
      if (typeof deviceId !== 'string' || !deviceId || deviceId.length > 256 || typeof agent !== 'string' || !/^[a-z0-9-]{1,64}$/.test(agent) || (model !== null && !AgentModelIdSchema.safeParse(model).success)) throw new WorkspaceError('bad_request');
      deps.saveAgentModel(deviceId, agent, model as string | null);
      return json({ ok: true });
    }
    if (url.pathname === '/app/api/settings/agent-model/refresh' && deps.refreshAgentModels) {
      const { deviceId, agent } = await readJson(request);
      if (typeof deviceId !== 'string' || !/^[\w-]{1,128}$/.test(deviceId) || typeof agent !== 'string' || !/^[a-z0-9-]{1,64}$/.test(agent)) throw new WorkspaceError('bad_request');
      return json(await deps.refreshAgentModels({ deviceId, agent }, request.signal));
    }
    if (url.pathname === '/app/api/settings/model/draft' && deps.modelDraftAction) {
      const { id, revision, action } = await readJson(request);
      if (typeof id !== 'string' || id.length > 128 || !Number.isSafeInteger(revision) || (revision as number) < 1 || (action !== 'verify' && action !== 'activate' && action !== 'delete')) throw new WorkspaceError('bad_request');
      return json(await deps.modelDraftAction(id, revision as number, action));
    }
    if (url.pathname === "/app/api/settings/model" && deps.saveModel) {
      return json(await deps.saveModel(parseModelSwitch(await readJson(request))));
    }
    if (url.pathname === "/app/api/machines/revoke" && deps.revoke) {
      const { deviceId } = await readJson(request);
      if (typeof deviceId !== "string" || !deps.devices().some(d => d.deviceId === deviceId)) return json({ error: "not_found" }, 404);
      deps.revoke(deviceId);
      return json({ ok: true });
    }
    if (url.pathname === "/app/api/machines/directories" && deps.addDirectory) {
      const { id, deviceId, path } = await readJson(request);
      if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof deviceId !== "string" || !/^[\w-]{1,128}$/.test(deviceId)) {
        throw new WorkspaceError("bad_request");
      }
      if (path === DIRECTORY_COMPUTER_ROOT) throw new WorkspaceError("invalid_directory", 400);
      const args = RegisterRepoArgsSchema.safeParse({ path });
      if (!args.success) throw new WorkspaceError("bad_request");
      const result = await deps.addDirectory({ id, deviceId, path: args.data.path });
      return json(result, result.state === "pending" ? 202 : 200);
    }
    if (url.pathname === "/app/api/machines/directories/browse" && deps.browseDirectory) {
      const { deviceId, ...input } = await readJson(request);
      if (typeof deviceId !== "string" || !/^[\w-]{1,128}$/.test(deviceId)) throw new WorkspaceError("bad_request");
      const parsed = DirectoryBrowseArgsSchema.safeParse(input);
      if (!parsed.success) throw new WorkspaceError("bad_request");
      return json(await deps.browseDirectory({ deviceId, ...parsed.data }, request.signal));
    }
    if (url.pathname === "/app/api/settings/webauthn/register/options" && deps.webauthnRegisterOptions) {
      return json(await deps.webauthnRegisterOptions(session.sid, url.hostname));
    }
    if (url.pathname === "/app/api/settings/webauthn/register/verify" && deps.webauthnRegisterVerify) {
      const { challengeToken, clientDataJSON, attestationObject, label } = await readJson(request);
      if (typeof challengeToken !== "string" || typeof clientDataJSON !== "string" || typeof attestationObject !== "string") {
        return json({ error: "bad_request" }, 400);
      }
      if (typeof label !== "string" || !label.trim() || label.length > 80) return json({ error: "bad_request" }, 400);
      await deps.webauthnRegisterVerify(session.sid, url.hostname, url.origin, label.trim(), { challengeToken, clientDataJSON, attestationObject });
      return json({ ok: true });
    }
    if (url.pathname === "/app/api/settings/webauthn/remove" && deps.webauthnRemove) {
      const { credentialId } = await readJson(request);
      if (typeof credentialId !== "string" || !credentialId) return json({ error: "bad_request" }, 400);
      await deps.webauthnRemove(credentialId);
      return json({ ok: true });
    }
    if (url.pathname === "/app/api/settings/api-tokens") {
      const body = await readJson(request);
      if (body.action !== undefined && typeof body.action !== "string") {
        return json({ error: "bad_request" }, 400);
      }
      const action = body.action ?? "create";
      if (action === "revoke") {
        const tokenId = typeof body.tokenId === "string" ? body.tokenId.trim() : "";
        if (!API_TOKEN_ID_RE.test(tokenId)) {
          return json({ error: "bad_request" }, 400);
        }
        const outcome = deps.ledger.apiTokens.revoke(tokenId, deps.now());
        if (!outcome.found) return json({ error: "not_found" }, 404);
        deps.onApiTokenRevoked?.(tokenId);
        deps.audit("api_token_revoked", tokenId);
        return json({
          ok: true,
          revoked: outcome.revoked,
          alreadyRevoked: outcome.alreadyRevoked,
          record: outcome.record,
        });
      }
      if (action !== "create") {
        return json({ error: "bad_request" }, 400);
      }
      if (body.preset !== undefined && body.preset !== "automation") {
        return json({ error: "bad_request" }, 400);
      }
      const isAutomationPreset = body.preset === "automation";
      const label = isAutomationPreset
        ? (typeof body.label === "string" && body.label.trim() ? body.label.trim() : AUTOMATION_TOKEN_PRESET.defaultLabel)
        : (typeof body.label === "string" ? body.label : "");
      let scopes: string[];
      if (isAutomationPreset) {
        scopes = [...AUTOMATION_TOKEN_PRESET.scopes];
      } else {
        if (!Array.isArray(body.scopes) || body.scopes.some((s) => typeof s !== "string")) {
          return json({ error: "invalid_scopes" }, 400);
        }
        scopes = body.scopes as string[];
      }
      const expiresInDays = isAutomationPreset
        ? AUTOMATION_TOKEN_PRESET.expiresInDays
        : (body.expiresInDays === undefined ? undefined : (body.expiresInDays as number | null));
      try {
        const created = deps.ledger.apiTokens.create({ label, scopes, expiresInDays }, deps.now());
        deps.audit("api_token_created", `${created.record.tokenId} scopes=${created.record.scopes.join(",")}`);
        return json({ ok: true, token: created.token, record: created.record }, 201);
      } catch (err) {
        if (err instanceof ApiTokenInputError) {
          return json({ error: err.code }, 400);
        }
        throw err;
      }
    }
    if(url.pathname==="/app/api/artifacts/feedback" && request.method==="POST" && deps.artifactShares?.feedback) {
      return json(await deps.artifactShares.feedback(await readJson(request),url.origin));
    }
    const shareCreateMatch = /^\/app\/api\/artifacts\/([A-Za-z0-9_-]{1,128})\/share$/.exec(url.pathname);
    if (shareCreateMatch && deps.artifactShares) {
      const body = await readJson(request, 2200000);
      const outcome = await deps.artifactShares.createOwnerShare({
        artifactId: shareCreateMatch[1]!,
        ttl: body.ttl,
        titleOverride: body.titleOverride,
        includeAssets: body.includeAssets,
        excludedRelKeys: body.excludedRelKeys,
        copies: body.copies,
        confirmHighRiskRedaction: body.confirmHighRiskRedaction,
        recentAuth: session.recent,
        requestOrigin: url.origin,
      });
      if (!outcome.ok) {
        return json(
          {
            ok: false,
            error: "redaction_confirmation_required",
            status: outcome.status,
            requiresConfirmation: true,
            requiresReauth: outcome.requiresReauth,
            findings: outcome.findings,
            preview: outcome.preview,
          },
          409,
        );
      }
      return json(outcome, 201);
    }
    const shareRevokeMatch = /^\/app\/api\/artifacts\/shares\/([A-Za-z0-9_-]{1,128})\/revoke$/.exec(url.pathname);
    if (shareRevokeMatch && deps.artifactShares) {
      await readJson(request);
      const outcome = await deps.artifactShares.revokeShare(shareRevokeMatch[1]!, url.origin);
      if (!outcome.found) return json({ error: "not_found" }, 404);
      return json({
        ok: true,
        revoked: outcome.revoked,
        alreadyRevoked: outcome.alreadyRevoked,
        share: outcome.share,
      });
    }
    if (url.pathname === "/app/api/sessions/revoke" && (deps.revokeSession || deps.revokeOtherSessions)) {
      const body = await readJson(request);
      if (body.othersOnly === true) {
        // N6: revoking other browser sessions requires strong+recent authentication (never a one-time link session).
        if (!session.recent) return json({ error: "reauth_required" }, 403);
        if (!deps.revokeOtherSessions) return json({ error: "not_found" }, 404);
        const revokedCount = deps.revokeOtherSessions(session.sid);
        return json({ ok: true, revokedCount });
      }
      if (typeof body.sessionId !== "string" || !/^[a-f0-9]{16}$/.test(body.sessionId)) {
        return json({ error: "bad_request" }, 400);
      }
      // Self sign-out is always allowed; revoking any other session requires strong+recent auth (N6).
      const isSelf = typeof session.publicId === "string" && session.publicId === body.sessionId;
      if (!isSelf && !session.recent) return json({ error: "reauth_required" }, 403);
      if (!deps.revokeSession) return json({ error: "not_found" }, 404);
      const outcome = await deps.revokeSession(body.sessionId, session.sid);
      if (!outcome.revoked) return json({ error: "not_found" }, 404);
      return json({ ok: true, revoked: true, wasCurrent: outcome.wasCurrent });
    }
    if (url.pathname === "/app/api/handoff" && request.method === "POST" && deps.submitHandoff && deps.signHandoff) {
      const body = await readJson(request);
      // Owner API login links alone cannot establish the human confirmation boundary.
      if (body.previewToken !== undefined && !session.strongAuth) return json({ error: "reauth_required" }, 403);
      return await reviewHandoff(deps.ledger, { sign: deps.signHandoff, submit: deps.submitHandoff },
        session.sid, deps.now(), body, sameSecret);
    }
    if (url.pathname === "/app/api/messages") {
      const input = parseMessage(await readJson(request));
      const draft = externalHandoffDraft(input.text);
      if (draft) return draft;
      await deps.submitMessage(input);
      return json({ id: input.id, accepted: true }, 202);
    }
    if (url.pathname === "/app/api/actions") {
      const input = parseAction(await readJson(request));
      await deps.submitAction(input);
      return json({ id: input.id, accepted: true }, 202);
    }
    if (url.pathname === "/app/api/turn/stop" && deps.stopTurn) {
      const { id, threadId, roleId, stopSharedHome } = await readJson(request);
      if (typeof id !== "string" || !REQUEST_ID.test(id)) throw new WorkspaceError("bad_request");
      if (stopSharedHome !== undefined && typeof stopSharedHome !== "boolean") throw new WorkspaceError("bad_request");
      let cleanThreadId: string | null = null;
      if (threadId !== undefined && threadId !== null && threadId !== "") {
        if (typeof threadId !== "string" || !THREAD_ID.test(threadId)) throw new WorkspaceError("bad_request");
        cleanThreadId = threadId;
      }
      let cleanRoleId: string | null = null;
      if (roleId !== undefined && roleId !== null && roleId !== "") {
        if (typeof roleId !== "string" || !ROLE_ID_RE.test(roleId)) throw new WorkspaceError("bad_request");
        cleanRoleId = roleId;
      }
      if (cleanThreadId && cleanRoleId) throw new WorkspaceError("bad_request");
      // 200, not 202: the abort has already settled the run by the time this returns, and the
      // answer (what was stopped) is the point of the call.
      return json(
        await deps.stopTurn({
          id,
          threadId: cleanThreadId,
          ...(cleanRoleId ? { roleId: cleanRoleId } : {}),
          ...(stopSharedHome !== undefined ? { stopSharedHome } : {}),
        }),
        200,
      );
    }
    if (url.pathname === "/app/api/side-ask" && deps.sideAsk) {
      const out = await handleSideAskRequest(request, deps);
      return json(out.body, out.status);
    }
    if (url.pathname === "/app/api/logout") {
      deps.endSession(session.sid);
      const secure = url.protocol === "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1";
      const cookie = ["otto_session=", "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0", ...(secure ? ["Secure"] : [])].join("; ");
      return json({ ok: true }, 200, { "set-cookie": cookie });
    }
    if (["/app/api/screenshot-review","/app/api/artifacts/evidence-review"].includes(url.pathname) && request.method==="POST" && deps.submitScreenshot) {
      const schema=url.pathname==="/app/api/screenshot-review"?ScreenshotReviewSchema:EvidenceReviewSchema;
      const parsed=schema.safeParse(await readJson(request,schema===EvidenceReviewSchema?220000:MAX_BODY_BYTES));
      if (!parsed.success) throw new WorkspaceError("invalid_review");
      const input=parsed.data;
      return await runIdempotentFanoutRequest(deps,"review:"+input.requestId,JSON.stringify(input),async()=>{
        await deps.submitScreenshot!(input,request.signal);
        return {status:200,body:{ok:true,route:"otto"}};
      });
    }
    const reviewMatch = /^\/app\/api\/workers\/([\w.-]{1,128})\/review$/.exec(url.pathname);
    if (reviewMatch && request.method === "POST" && deps.submitReview) {
      const parsed = ReviewRepairSchema.safeParse(await readJson(request));
      if (!parsed.success || parsed.data.anchors.some(a => a.workerId !== reviewMatch[1]))
        throw new WorkspaceError("invalid_review");
      const input = parsed.data;
      return await runIdempotentFanoutRequest(deps, "review:" + input.requestId, JSON.stringify(input), async () => {
        await deps.submitReview!(input, request.signal);
        return { status: 200, body: { ok: true, route: input.route } };
      });
    }
    const workerDiffMatch = /^\/app\/api\/workers\/([\w.-]{1,128})\/diff$/.exec(url.pathname);
    if (workerDiffMatch && deps.diffWorker) {
      const body = await readJson(request);
      if (
        body.filePath !== undefined &&
        (typeof body.filePath !== "string" || !isSafeRelativeGitPath(body.filePath))
      ) {
        throw new WorkspaceError("invalid_path", 400);
      }
      const parsed = WorkerDiffArgsSchema.safeParse({ ...body, workerId: workerDiffMatch[1]! });
      if (!parsed.success) throw new WorkspaceError("bad_request", 400);
      const id = parsed.data.workerId;
      const revision = reviewRevision(deps.ledger, id);
      const diff = await deps.diffWorker(parsed.data, request.signal);
      const worker = deps.ledger.workers.get(id);
      if (!worker || !revision || revision !== reviewRevision(deps.ledger, id)) return json(diff);
      const target = { threadId: worker.threadId, branch: diff.branch, revision };
      return json({ ...diff, revision, reviewGuardV1: deps.reviewCapable?.(worker.deviceId) === true &&
        !reviewBlock(deps.ledger, id, target, true) });
    }
    const takeoverMatch = /^\/app\/api\/threads\/([\w-]{1,128})\/takeover$/.exec(url.pathname);
    if (takeoverMatch && request.method === "POST" && deps.ownerTakeovers) {
      const parsed = TakeoverAction.safeParse(await readJson(request));
      if (!parsed.success || !REQUEST_ID.test(parsed.data.id)) throw new WorkspaceError("bad_request");
      const body = parsed.data, threadId = takeoverMatch[1]!;
      // Detail contains a local path. It must never enter sh_web_request.
      if (body.action === "detail" || body.action === "reconcile") return json(await deps.ownerTakeovers.action(threadId,body));
      return json(await deps.ownerTakeovers.action(threadId,body),202);
    }
    const deleteMatch = /^\/app\/api\/threads\/([\w-]{1,128})\/delete$/.exec(url.pathname);
    if (deleteMatch && request.method === "POST" && deps.deletion) {
      const body = await readJson(request);
      const { id, expectedRevision, confirmPermanent, revokeShares } = body;
      if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof expectedRevision !== "string" ||
          !/^[a-f0-9]{64}$/.test(expectedRevision) || confirmPermanent !== true || (revokeShares !== undefined && typeof revokeShares !== "boolean") ||
          Object.keys(body).some(key => !["id","expectedRevision","confirmPermanent","revokeShares"].includes(key)))
        throw new WorkspaceError("bad_request",400);
      const result = await deps.deletion.start(deleteMatch[1]!, id, expectedRevision, revokeShares);
      return json(result, result.status === "completed" ? 200 : 202);
    }
    const archiveMatch = /^\/app\/api\/threads\/([\w-]{1,128})\/archive$/.exec(url.pathname);
    if (archiveMatch && deps.archiveThread) {
      const { id, archived, cleanupPolicy, revision } = await readJson(request);
      if (revision !== undefined && (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))) {
        throw new WorkspaceError("bad_request", 400);
      }
      if (typeof id !== "string" || !REQUEST_ID.test(id) || typeof archived !== "boolean") {
        throw new WorkspaceError("bad_request", 400);
      }
      if (
        cleanupPolicy !== undefined &&
        cleanupPolicy !== "auto" &&
        cleanupPolicy !== "force" &&
        cleanupPolicy !== "keep"
      ) {
        throw new WorkspaceError("bad_request", 400);
      }
      return json(
        await deps.archiveThread({
          id,
          threadId: archiveMatch[1]!,
          ...(revision !== undefined ? { revision } : {}),
          archived,
          ...(cleanupPolicy !== undefined ? { cleanupPolicy } : {}),
        }),
      );
    }
    const workerStopMatch = /^\/app\/api\/workers\/([\w.-]{1,128})\/stop$/.exec(url.pathname);
    if (workerStopMatch && deps.stopWorker) {
      const { id } = await readJson(request);
      if (typeof id !== "string" || !REQUEST_ID.test(id)) {
        throw new WorkspaceError("bad_request", 400);
      }
      return json(await deps.stopWorker({ id, workerId: workerStopMatch[1]! }));
    }
    const coldHandoffMatch = /^\/app\/api\/workers\/([\w.-]{1,128})\/cold-handoff$/.exec(url.pathname);
    if (coldHandoffMatch && deps.coldHandoffWorker) {
      const body = await readJson(request);
      const id = typeof body.id === "string" ? body.id : "";
      if (!REQUEST_ID.test(id)) {
        throw new WorkspaceError("bad_request", 400);
      }
      let targetAccount: string | undefined;
      if (body.targetAccount !== undefined && body.targetAccount !== null && body.targetAccount !== "") {
        const parsedSlot = ProfileAccountSelectorSchema.safeParse(body.targetAccount);
        if (!parsedSlot.success) {
          throw new WorkspaceError("invalid_account", 400);
        }
        if (parsedSlot.data !== "auto") {
          targetAccount = parsedSlot.data;
        }
      }
      const workerId = coldHandoffMatch[1]!;
      const reqKey = `worker:cold-handoff:${id}`;
      const fingerprint = JSON.stringify({ workerId, ...(targetAccount ? { targetAccount } : {}) });
      return await runIdempotentFanoutRequest(deps, reqKey, fingerprint, async () => {
        const outcome = await deps.coldHandoffWorker!({
          workerId,
          ...(targetAccount ? { targetAccount } : {}),
          provenance: `user:web:${id}`,
          cmdId: `web:cold-handoff:${id}`,
        });
        if (outcome.kind === "refused") {
          const status =
            outcome.code === "worker_not_found"
              ? 404
              : outcome.code === "already_superseded" ||
                  outcome.code === "worker_not_rate_limited" ||
                  outcome.code === "machine_offline" ||
                  outcome.code === "no_alternate_slot" ||
                  outcome.code === "thread_unavailable"
                ? 409
                : 400;
          return { status, body: { ok: false, error: outcome.code, message: outcome.reason } };
        }
        deps.audit(
          "web_worker_cold_handoff",
          `${outcome.deviceId}:${outcome.agent}:${outcome.supersededWorkerId}:${outcome.fromAccount}->${outcome.toAccount}:${outcome.workerId}`,
        );
        deps.controlPlane?.onChanged?.();
        return { status: 200, body: { ok: true, id, ...outcome } };
      });
    }
    const handoffMatch = /^\/app\/api\/workers\/([\w.-]{1,128})\/handoff$/.exec(url.pathname);
    if (handoffMatch && deps.handoffWorker) {
      const body = await readJson(request);
      const id = typeof body.id === "string" ? body.id : "";
      if (!REQUEST_ID.test(id)) {
        throw new WorkspaceError("bad_request", 400);
      }
      let targetProfileId: string | undefined;
      if (body.targetProfileId !== undefined && body.targetProfileId !== null && body.targetProfileId !== "") {
        if (typeof body.targetProfileId !== "string" || body.targetProfileId.trim().length === 0 || body.targetProfileId.trim().length > 64) {
          return json({ ok: false, error: "invalid_target", message: "targetProfileId 无效。" }, 400);
        }
        targetProfileId = body.targetProfileId.trim();
      }
      let targetAgent: string | undefined;
      if (body.targetAgent !== undefined && body.targetAgent !== null && body.targetAgent !== "") {
        if (typeof body.targetAgent !== "string" || body.targetAgent.trim().length === 0 || body.targetAgent.trim().length > 64) {
          return json({ ok: false, error: "invalid_target", message: "targetAgent 无效。" }, 400);
        }
        targetAgent = body.targetAgent.trim();
      }
      if (targetProfileId && targetAgent) {
        return json({ ok: false, error: "invalid_target", message: "targetProfileId 与 targetAgent 互斥，请仅指定其中一项。" }, 400);
      }
      let targetAccount: string | undefined;
      if (body.targetAccount !== undefined && body.targetAccount !== null && body.targetAccount !== "") {
        const parsedSlot = ProfileAccountSelectorSchema.safeParse(body.targetAccount);
        if (!parsedSlot.success) {
          throw new WorkspaceError("invalid_account", 400);
        }
        if (parsedSlot.data !== "auto") {
          targetAccount = parsedSlot.data;
        }
      }
      let targetModel: string | null | undefined;
      if (body.targetModel !== undefined) {
        if (body.targetModel === null) {
          targetModel = null;
        } else if (typeof body.targetModel === "string") {
          const trimmedModel = body.targetModel.trim();
          if (trimmedModel.length === 0) {
            targetModel = null;
          } else if (trimmedModel.length <= 160) {
            targetModel = trimmedModel;
          } else {
            return json({ ok: false, error: "invalid_target", message: "targetModel 无效。" }, 400);
          }
        } else {
          return json({ ok: false, error: "invalid_target", message: "targetModel 无效。" }, 400);
        }
      }
      let instruction: string | undefined;
      if (body.instruction !== undefined && body.instruction !== null) {
        if (typeof body.instruction !== "string") {
          return json({ ok: false, error: "invalid_instruction", message: "instruction 必须为字符串。" }, 400);
        }
        const trimmed = body.instruction.trim();
        if (trimmed.length > MAX_HANDOFF_INSTRUCTION_CHARS) {
          return json(
            { ok: false, error: "invalid_instruction", message: `instruction 超过 ${MAX_HANDOFF_INSTRUCTION_CHARS} 字符上限。` },
            400,
          );
        }
        if (trimmed.length > 0) instruction = trimmed;
      }
      let warm = false;
      if (body.warm !== undefined) {
        if (typeof body.warm !== "boolean") {
          throw new WorkspaceError("bad_request", 400);
        }
        warm = body.warm;
      }
      const workerId = handoffMatch[1]!;
      const reqKey = `worker:handoff:${id}`;
      const fingerprint = JSON.stringify({
        workerId,
        ...(targetProfileId ? { targetProfileId } : {}),
        ...(targetAgent ? { targetAgent } : {}),
        ...(targetAccount ? { targetAccount } : {}),
        ...(targetModel !== undefined ? { targetModel } : {}),
        ...(instruction ? { instruction } : {}),
        ...(warm ? { warm: true } : {}),
      });
      return await runIdempotentFanoutRequest(deps, reqKey, fingerprint, async () => {
        const outcome = await deps.handoffWorker!({
          workerId,
          ...(targetProfileId ? { targetProfileId } : {}),
          ...(targetAgent ? { targetAgent } : {}),
          ...(targetAccount ? { targetAccount } : {}),
          ...(targetModel !== undefined ? { targetModel } : {}),
          ...(instruction ? { instruction } : {}),
          ...(warm ? { warm: true } : {}),
          tier: warm ? "C" : "manual",
          auto: false,
          provenance: `user:web:${id}`,
          cmdId: `web:handoff:${id}`,
        });
        if (outcome.kind === "refused") {
          const status =
            outcome.code === "worker_not_found"
              ? 404
              : outcome.code === "invalid_target"
                ? 400
                : 409;
          return { status, body: { ok: false, error: outcome.code, message: outcome.reason } };
        }
        deps.audit(
          "web_worker_handoff",
          `${outcome.deviceId}:${outcome.fromAgent}@${outcome.fromAccount}->${outcome.agent}@${outcome.toAccount}:${outcome.supersededWorkerId}->${outcome.workerId}:${outcome.handoffReason}`,
        );
        deps.controlPlane?.onChanged?.();
        return { status: 200, body: { ok: true, id, ...outcome } };
      });
    }
    const workerReconcileMatch = /^\/app\/api\/workers\/([\w.-]{1,128})\/reconcile$/.exec(url.pathname);
    if (workerReconcileMatch && deps.reconcileWorker) {
      return json(deps.reconcileWorker(workerReconcileMatch[1]!));
    }
    const threadStopMatch = /^\/app\/api\/threads\/([\w-]{1,128})\/stop$/.exec(url.pathname);
    if (threadStopMatch && deps.stopThread) {
      const body = await readJson(request);
      const { id, stopWorkers, cancelFollowups, cancelPrWatches, expireProposals, pauseRoutines, cancelOrchestration } = body;
      if (typeof id !== "string" || !REQUEST_ID.test(id)) {
        throw new WorkspaceError("bad_request", 400);
      }
      for (const flag of [stopWorkers, cancelFollowups, cancelPrWatches, expireProposals, pauseRoutines, cancelOrchestration]) {
        if (flag !== undefined && typeof flag !== "boolean") {
          throw new WorkspaceError("bad_request", 400);
        }
      }
      return json(
        await deps.stopThread({
          id,
          threadId: threadStopMatch[1]!,
          ...(typeof stopWorkers === "boolean" ? { stopWorkers } : {}),
          ...(typeof cancelFollowups === "boolean" ? { cancelFollowups } : {}),
          ...(typeof cancelPrWatches === "boolean" ? { cancelPrWatches } : {}),
          ...(typeof expireProposals === "boolean" ? { expireProposals } : {}),
          ...(typeof pauseRoutines === "boolean" ? { pauseRoutines } : {}),
          ...(typeof cancelOrchestration === "boolean" ? { cancelOrchestration } : {}),
        }),
      );
    }
    const checkpointMatch = /^\/app\/api\/workers\/([\w.-]{1,128})\/checkpoint$/.exec(url.pathname);
    if (checkpointMatch && deps.checkpointWorker) {
      await readJson(request);
      return json(await deps.checkpointWorker(checkpointMatch[1]!, request.signal));
    }
    const distillMatch = /^\/app\/api\/workers\/([\w.-]{1,128})\/distill$/.exec(url.pathname);
    if (distillMatch && deps.distillWorker) {
      const { id, mode } = await readJson(request);
      if (typeof id !== "string" || !REQUEST_ID.test(id) || (mode !== "handoff" && mode !== "skill")) {
        throw new WorkspaceError("bad_request", 400);
      }
      return json(await deps.distillWorker({ id, workerId: distillMatch[1]!, mode }, request.signal));
    }
    const skillRouteMatch = /^\/app\/api\/repos\/skills\/(list|read|write|delete)$/.exec(url.pathname);
    if (skillRouteMatch && deps.repoSkillOp) {
      const action = skillRouteMatch[1]! as "list" | "read" | "write" | "delete";
      const body = await readJson(request);
      const { deviceId } = body;
      if (typeof deviceId !== "string" || !/^[\w-]{1,128}$/.test(deviceId)) {
        throw new WorkspaceError("bad_request", 400);
      }
      if (action !== "list") {
        if (typeof body.slug !== "string" || !isValidSkillSlug(body.slug)) {
          throw new WorkspaceError("invalid_slug", 400);
        }
      }
      if (action === "write") {
        if (typeof body.markdown !== "string" || body.markdown.trim().length === 0) {
          throw new WorkspaceError("bad_request", 400);
        }
        if (new TextEncoder().encode(body.markdown).byteLength > REPO_SKILL_MAX_BYTES) {
          throw new WorkspaceError("too_large", 413);
        }
      }
      if (action === "list" || action === "read") {
        const parsedOp = RepoSkillOpArgsSchema.safeParse(
          action === "list"
            ? { action: "list", scope: body.scope }
            : { action: "read", scope: body.scope, target: body.target, slug: body.slug },
        );
        if (!parsedOp.success) throw new WorkspaceError("bad_request", 400);
        const data = await deps.repoSkillOp({ deviceId, op: parsedOp.data }, request.signal);
        if (action === "list" && data.action === "list") {
          return json({
            skills: data.skills,
            ...(data.truncated ? { truncated: true } : {}),
            ...(data.projectApproved !== undefined ? { projectApproved: data.projectApproved } : {}),
          });
        }
        if (action === "read" && data.action === "read") {
          return json({ summary: data.summary, markdown: data.markdown });
        }
        throw new WorkspaceError("io_failed", 502);
      }
      const { id } = body;
      if (typeof id !== "string" || !REQUEST_ID.test(id)) {
        throw new WorkspaceError("bad_request", 400);
      }
      const parsedMutOp = RepoSkillOpArgsSchema.safeParse(
        action === "write"
          ? {
              action: "write",
              scope: body.scope,
              target: body.target,
              slug: body.slug,
              markdown: body.markdown,
              ...(body.overwrite !== undefined ? { overwrite: body.overwrite } : {}),
              ...(body.expectedSha256 !== undefined ? { expectedSha256: body.expectedSha256 } : {}),
            }
          : {
              action: "delete",
              scope: body.scope,
              target: body.target,
              slug: body.slug,
              expectedSha256: body.expectedSha256,
            },
      );
      if (!parsedMutOp.success) throw new WorkspaceError("bad_request", 400);
      const key = `skill-${action}:${id}`;
      const reqSig = JSON.stringify({ deviceId, op: parsedMutOp.data });
      const previous = deps.ledger.webRequests.get(key);
      if (previous) {
        const parsedPrev = JSON.parse(previous.payload) as { req?: string; res?: unknown };
        if (parsedPrev.req !== reqSig) throw new WorkspaceError("id_conflict", 409);
        if (previous.status === "done" && parsedPrev.res !== undefined) return json(parsedPrev.res);
      }
      const data = await deps.repoSkillOp({ deviceId, op: parsedMutOp.data }, request.signal);
      const tx = deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn());
      if (action === "write" && parsedMutOp.data.action === "write" && data.action === "write") {
        const res = {
          ok: true,
          id,
          summary: data.summary,
          ...(data.projectApproved !== undefined ? { projectApproved: data.projectApproved } : {}),
        };
        tx(() => {
          deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig, res }));
          deps.ledger.webRequests.complete(key);
        });
        deps.audit(
          "web_repo_skill_written",
          `${deviceId}:${parsedMutOp.data.scope.repoId}:${parsedMutOp.data.target}:${parsedMutOp.data.slug}:${data.summary.sha256.slice(0, 12)}`,
        );
        return json(res);
      }
      if (action === "delete" && parsedMutOp.data.action === "delete" && data.action === "delete") {
        const res = { ok: true, id, deleted: true, relativePath: data.relativePath };
        tx(() => {
          deps.ledger.webRequests.start(key, JSON.stringify({ req: reqSig, res }));
          deps.ledger.webRequests.complete(key);
        });
        deps.audit(
          "web_repo_skill_deleted",
          `${deviceId}:${parsedMutOp.data.scope.repoId}:${parsedMutOp.data.target}:${parsedMutOp.data.slug}`,
        );
        return json(res);
      }
      throw new WorkspaceError("io_failed", 502);
    }
    const prDiagMatch = /^\/app\/api\/pr-watches\/([A-Za-z0-9_-]{1,80})\/diagnosis$/.exec(url.pathname);
    if (prDiagMatch && deps.diagnosePrWatch) {
      const body = await readJson(request);
      const { id, head, refreshDiagnosis } = body;
      if (head !== undefined && (typeof head !== "string" || !/^[a-f0-9]{40}$/i.test(head))) {
        throw new WorkspaceError("bad_request", 400);
      }
      if (refreshDiagnosis !== undefined && typeof refreshDiagnosis !== "boolean") {
        throw new WorkspaceError("bad_request", 400);
      }
      if (refreshDiagnosis === true && (typeof id !== "string" || !REQUEST_ID.test(id))) {
        throw new WorkspaceError("bad_request", 400);
      }
      if (id !== undefined && (typeof id !== "string" || !REQUEST_ID.test(id))) {
        throw new WorkspaceError("bad_request", 400);
      }
      return json(
        await deps.diagnosePrWatch(
          {
            watchId: prDiagMatch[1]!,
            ...(typeof id === "string" ? { id } : {}),
            ...(typeof head === "string" ? { head: head.toLowerCase() } : {}),
            ...(typeof refreshDiagnosis === "boolean" ? { refreshDiagnosis } : {}),
          },
          request.signal,
        ),
      );
    }
    if (machineAccountsMatch && deps.accountOp) {
      const out = await handleMachineAccountsMutation(request, machineAccountsMatch[1]!, session, {
        ledger: deps.ledger,
        accountOp: deps.accountOp,
        audit: deps.audit,
        tx: deps.controlPlane?.tx,
        inFlight: deps.accountOpInFlight,
      });
      return json(out.body, out.status);
    }
    const worktreeCleanupMatch = /^\/app\/api\/machines\/([\w-]{1,128})\/worktrees\/cleanup$/.exec(url.pathname);
    if (worktreeCleanupMatch && deps.cleanupWorktrees) {
      const body = await readJson(request);
      const { id } = body;
      if (typeof id !== "string" || !REQUEST_ID.test(id)) {
        throw new WorkspaceError("bad_request", 400);
      }
      const parsedOp = WorktreeCleanupArgsSchema.safeParse({
        targets: body.targets ?? [],
        ...(body.pruneRepoIds !== undefined ? { pruneRepoIds: body.pruneRepoIds } : {}),
        ...(body.confirmedRisks !== undefined ? { confirmedRisks: body.confirmedRisks } : {}),
      });
      if (!parsedOp.success) throw new WorkspaceError("bad_request", 400);
      const op = parsedOp.data;
      if (op.targets.length === 0 && (!op.pruneRepoIds || op.pruneRepoIds.length === 0)) {
        throw new WorkspaceError("bad_request", 400);
      }
      if (op.targets.some((t) => t.force) && op.confirmedRisks !== true) {
        throw new WorkspaceError("risk_confirmation_required", 400);
      }
      return json(await deps.cleanupWorktrees({ id, deviceId: worktreeCleanupMatch[1]!, op }, request.signal));
    }
    if (url.pathname === "/app/api/memory") {
      const body = await readJson(request);
      return json(
        mutateMemoryControlPlane(
          {
            ledger: deps.ledger,
            tx: deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn()),
            ...(deps.controlPlane?.onChanged ? { onChanged: deps.controlPlane.onChanged } : {}),
            audit: deps.audit,
          },
          body,
        ),
      );
    }
    if (url.pathname === "/app/api/profiles") {
      const body = await readJson(request);
      return json(
        mutateProfilesControlPlane(
          {
            ledger: deps.ledger,
            tx: deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn()),
            ...(deps.controlPlane?.onChanged ? { onChanged: deps.controlPlane.onChanged } : {}),
            audit: deps.audit,
          },
          body,
        ),
      );
    }
    if (url.pathname === "/app/api/recipes") {
      const body = await readJson(request);
      return json(
        mutateRecipesControlPlane(
          {
            ledger: deps.ledger,
            tx: deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn()),
            ...(deps.controlPlane?.onChanged ? { onChanged: deps.controlPlane.onChanged } : {}),
            audit: deps.audit,
          },
          body,
        ),
      );
    }
    const buildRolesDeps = (): RolesApiDeps => ({
      ledger: deps.ledger,
      tx: deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn()),
      budget: deps.budget,
      ...(deps.controlPlane?.onChanged ? { onChanged: deps.controlPlane.onChanged } : {}),
      audit: deps.audit,
      ...deps.rolesApi,
    });
    if (url.pathname === "/app/api/roles") {
      const body = await readJson(request);
      return json(await mutateRolesControlPlane(buildRolesDeps(), body, request.signal));
    }
    const roleSuggestMatch = /^\/app\/api\/roles\/([\w-]{1,128})\/suggestions$/.exec(url.pathname);
    if (roleSuggestMatch) {
      const body = await readJson(request);
      return json(await mutateRoleSuggestionControlPlane(buildRolesDeps(), roleSuggestMatch[1]!, body));
    }
    const buildRoleSkillsDeps = (): RoleSkillsApiDeps => ({
      ledger: deps.ledger,
      tx: deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn()),
      ...(deps.controlPlane?.onChanged ? { onChanged: deps.controlPlane.onChanged } : {}),
      audit: deps.audit,
    });
    if (url.pathname === "/app/api/role-skills") {
      const body = await readJson(request);
      return json(mutateRoleSkillsControlPlane(buildRoleSkillsDeps(), body));
    }
    const roleSkillsBindMatch = /^\/app\/api\/roles\/([\w-]{1,128})\/skills$/.exec(url.pathname);
    if (roleSkillsBindMatch) {
      const body = await readJson(request);
      return json(mutateRoleSkillBindingsControlPlane(buildRoleSkillsDeps(), roleSkillsBindMatch[1]!, body));
    }
    if (url.pathname === "/app/api/inbound-routes") {
      const body = await readJson(request);
      return json(mutateInboundRoutesControlPlane(buildRolesDeps(), body));
    }
    if (url.pathname === "/app/api/inbound-sources") {
      if (!deps.inboundSourcesApi) return json({ error: "unsupported" }, 501);
      const body = await readJson(request);
      const action = typeof body.action === "string" ? body.action : "";
      const hasSourceInput = body.source !== undefined && body.source !== null && body.source !== "";
      const rawSource = typeof body.source === "string" ? body.source.trim().toLowerCase() : "";
      const source: InboundWebhookSource | undefined = isValidInboundSource(rawSource) && rawSource !== "slack" ? rawSource : undefined;
      if (action === "configure") {
        if (!source || typeof body.secret !== "string" || body.secret.trim().length < 8) {
          return json({ error: "invalid_source_or_secret" }, 400);
        }
        let pausedUntil: number | null | undefined;
        if (body.pausedUntil === null) {
          pausedUntil = null;
        } else if (body.pausedUntil !== undefined) {
          if (typeof body.pausedUntil !== "number" || !Number.isFinite(body.pausedUntil) || body.pausedUntil <= deps.now()) {
            return json({ error: "invalid_paused_until" }, 400);
          }
          pausedUntil = body.pausedUntil;
        }
        await deps.inboundSourcesApi.configure(source, body.secret, pausedUntil);
        deps.audit("web_inbound_source_configured", source);
        deps.controlPlane?.onChanged?.();
        return json({ ok: true, source });
      }
      if (action === "pause") {
        if (!source) return json({ error: "invalid_source" }, 400);
        const pausedUntil = body.pausedUntil === null ? null : typeof body.pausedUntil === "number" ? body.pausedUntil : NaN;
        if (pausedUntil !== null && (!Number.isFinite(pausedUntil) || pausedUntil <= deps.now())) {
          return json({ error: "invalid_paused_until" }, 400);
        }
        const ok = deps.inboundSourcesApi.pause(source, pausedUntil);
        if (!ok) return json({ error: "not_found" }, 404);
        deps.audit("web_inbound_source_paused", `${source}:${pausedUntil ?? "resumed"}`);
        deps.controlPlane?.onChanged?.();
        return json({ ok: true, source, pausedUntil });
      }
      if (action === "replay") {
        if (hasSourceInput && !source) {
          return json({ error: "invalid_source" }, 400);
        }
        const limit = typeof body.limit === "number" ? Math.max(1, Math.min(200, Math.trunc(body.limit))) : 50;
        const res = await deps.inboundSourcesApi.replay({ ...(source ? { source } : {}), limit });
        deps.audit("web_inbound_source_replayed", `${source ?? "all"}:${res.replayed}`);
        deps.controlPlane?.onChanged?.();
        return json({ ok: true, ...res });
      }
      return json({ error: "unknown_action" }, 400);
    }
    const buildProjectsDeps = (): ProjectsApiDeps => ({
      ledger: deps.ledger,
      tx: deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn()),
      now: () => deps.now(),
      ...(deps.controlPlane?.onChanged ? { onChanged: deps.controlPlane.onChanged } : {}),
      audit: deps.audit,
    });
    if (url.pathname === "/app/api/projects") {
      const body = await readJson(request);
      return json(mutateProjectsControlPlane(buildProjectsDeps(), body));
    }
    const projectThreadsMatch = /^\/app\/api\/projects\/([\w-]{1,128})\/threads$/.exec(url.pathname);
    if (projectThreadsMatch) {
      const body = await readJson(request);
      return json(mutateProjectThreadsControlPlane(buildProjectsDeps(), projectThreadsMatch[1]!, body));
    }
    if (url.pathname === "/app/api/thread-deps") {
      const body = await readJson(request);
      return json(mutateThreadDepsControlPlane(buildProjectsDeps(), body));
    }
    if (url.pathname === "/app/api/intent-watches") {
      const body = await readJson(request);
      try {
        if (body.action === "confirm") await deps.armInspections?.();
        const result = deps.ledger.intentWatches.action("user:workspace:" + (session.publicId ?? "owner"), body);
        deps.controlPlane?.onChanged?.();
        return json(result);
      } catch (err) {
        if (err instanceof WatchError) return json({ error: err.message }, 400);
        throw err;
      }
    }
    if (url.pathname === "/app/api/playbook" || url.pathname === "/app/api/council") {
      const body = await readJson(request,512*1024);
      const actor = "user:workspace:"+(session.publicId ?? "owner");
      if (url.pathname === "/app/api/playbook") {
        try {
          const result = roleMethods(deps.ledger,actor,body);
          deps.controlPlane?.onChanged?.();
          return json(result);
        } catch (err) {
          if (err instanceof PlaybookError) return json({error:err.message,...err.details},err.message==="playbook_conflict"?409:400);
          throw err;
        }
      }
      if (!deps.spawnCouncil || typeof body.id !== "string" || !REQUEST_ID.test(body.id)) throw new WorkspaceError("bad_request",400);
      return await runIdempotentFanoutRequest(deps,"council:"+body.id,JSON.stringify(body),async () => {
        const result = await councilAction(deps.ledger,deps.spawnCouncil!,body,actor);
        if (body.action === "finalize") deps.onCouncilFinalized?.();
        deps.controlPlane?.onChanged?.();
        return {status:200,body:result};
      });
    }
    if (url.pathname === "/app/api/fanouts/cancel" && deps.cancelFanout) {
      const body = await readJson(request);
      const id = typeof body.id === "string" ? body.id : "";
      if (!REQUEST_ID.test(id)) throw new WorkspaceError("bad_request", 400);
      const parsed = CancelFanoutInputSchema.safeParse({
        ...(body.committeeId !== undefined ? { committeeId: body.committeeId } : {}),
        ...(body.groupId !== undefined ? { groupId: body.groupId } : {}),
      });
      if (!parsed.success) throw new WorkspaceError("bad_request", 400);
      const reqKey = `fanout:cancel:${id}`;
      const fingerprint = JSON.stringify(parsed.data);
      return await runIdempotentFanoutRequest(deps, reqKey, fingerprint, async () => {
        const outcome = await deps.cancelFanout!({
          ...(parsed.data.committeeId ? { committeeId: parsed.data.committeeId } : {}),
          ...(parsed.data.groupId ? { groupId: parsed.data.groupId } : {}),
          provenance: `user:web:${id}`,
          cmdId: `web:fanout-cancel:${id}`,
        });
        if (outcome.kind === "refused") {
          const status = outcome.code === "not_found" ? 404 : 400;
          return { status, body: { ok: false, error: outcome.code ?? "refused", message: outcome.reason } };
        }
        deps.controlPlane?.onChanged?.();
        return { status: 200, body: { ok: true, ...outcome } };
      });
    }
    if (url.pathname === "/app/api/fanouts/draft-plan" && deps.draftPlanFromCommittee) {
      const body = await readJson(request);
      const id = typeof body.id === "string" ? body.id : "";
      const committeeId = typeof body.committeeId === "string" ? body.committeeId.trim() : "";
      if (!REQUEST_ID.test(id) || !committeeId || committeeId.length > 128) {
        throw new WorkspaceError("bad_request", 400);
      }
      const reqKey = `fanout:draft-plan:${id}`;
      const phaseRevision = typeof body.phaseRevision === "number" ? body.phaseRevision : undefined;
      const fingerprint = JSON.stringify({ committeeId,phaseRevision });
      return await runIdempotentFanoutRequest(deps, reqKey, fingerprint, async () => {
        const result = await deps.draftPlanFromCommittee!({ id, committeeId,phaseRevision });
        return { status: result.alreadyPending ? 200 : 202, body: result };
      });
    }
    if (url.pathname === "/app/api/ops") {
      const body = await readJson(request);
      // N6: mutating ops actions (retention prune, FTS rebuild, autoHops circuit-breaker reset)
      // require strong+recent auth; read-only FTS integrity checks remain allowed.
      if (body.action !== "check_fts" && !session.recent) {
        return json({ error: "reauth_required" }, 403);
      }
      return json(
        mutateOpsControlPlane(
          {
            ledger: deps.ledger,
            tx: deps.controlPlane?.tx ?? (<T>(fn: () => T) => fn()),
            ...(deps.controlPlane?.onChanged ? { onChanged: deps.controlPlane.onChanged } : {}),
            audit: deps.audit,
          },
          body,
        ),
      );
    }
    if (url.pathname === "/app/api/schedules" && deps.controlPlane) {
      const body = await readJson(request);
      return json(
        await mutateSchedulesControlPlane(
          {
            ...deps.controlPlane,
            ledger: deps.ledger,
            budget: deps.budget,
            audit: deps.audit,
          },
          body,
        ),
      );
    }
    const read = /^\/app\/api\/threads\/([\w-]{1,128})\/read$/.exec(url.pathname);
    if (read) {
      if (!deps.ledger.threads.get(read[1]!)) return json({ error: "thread_not_found" }, 404);
      deps.ledger.threads.markRead(read[1]!);
      return json({ ok: true });
    }
    const rotateThreadMatch = /^\/app\/api\/threads\/([\w-]{1,128})\/rotate-session$/.exec(url.pathname);
    if (rotateThreadMatch && deps.rotateThreadSession) {
      const body = await readJson(request);
      const reqId = typeof body.id === "string" ? body.id : "";
      if (!REQUEST_ID.test(reqId)) throw new WorkspaceError("bad_request", 400);
      const threadId = rotateThreadMatch[1]!;
      return await runIdempotentFanoutRequest(
        deps,
        `rot-thread:${threadId}:${reqId}`,
        JSON.stringify({ threadId }),
        async () => {
          const res = await deps.rotateThreadSession!(threadId, "manual_ui");
          if (!res.ok) return { status: res.status, body: { error: res.code } };
          return {
            status: 200,
            body: { ok: true, threadId, sessionId: res.sessionId, generation: res.generation },
          };
        },
      );
    }
    const rotateRoleMatch = /^\/app\/api\/roles\/([\w-]{1,128})\/rotate-session$/.exec(url.pathname);
    if (rotateRoleMatch && deps.rotateRoleSession) {
      const body = await readJson(request);
      const reqId = typeof body.id === "string" ? body.id : "";
      if (!REQUEST_ID.test(reqId)) throw new WorkspaceError("bad_request", 400);
      const roleId = rotateRoleMatch[1]!;
      return await runIdempotentFanoutRequest(
        deps,
        `rot-role:${roleId}:${reqId}`,
        JSON.stringify({ roleId }),
        async () => {
          const res = await deps.rotateRoleSession!(roleId, "manual_ui");
          if (!res.ok) return { status: res.status, body: { error: res.code } };
          return {
            status: 200,
            body: { ok: true, roleId, sessionId: res.sessionId, generation: res.generation },
          };
        },
      );
    }
    return json({ error: "not_found" }, 404);
  } catch (error) {
    if (error instanceof WorkspaceError) {
      return json({ error: error.code, ...error.details }, error.status);
    }
    if (error instanceof Error && error.message.includes("thread_deleting")) {
      return json({ error: "thread_deleting" }, 409);
    }
    // The mutation did not complete; the client retries with the same request id.
    deps.audit("web_api_failed", `${url.pathname} ${error instanceof Error ? error.message : String(error)}`);
    return json({ error: "retry" }, 503);
  }
}
