// Zero-dependency production verification manifest (`050`–`094`) shared between
// `scripts/verify-prod.mjs` and zero-credential drift tests in `test/ops-gates-manifest.test.ts`
// across both `workerd` and Node runtimes.

export interface ProdColumnExpectation {
  table: string;
  column: string;
}

export interface ProdSchemaExpectations {
  migrationRange: string;
  latestMigration: string;
  tables: readonly string[];
  columns: readonly ProdColumnExpectation[];
  indexes: readonly string[];
}

export interface ProdLoopbackProbe {
  method: "GET" | "POST";
  path: string;
  expectedStatus: number;
  gateDescription: string;
}

export const PROD_SCHEMA_EXPECTATIONS: ProdSchemaExpectations = {
  migrationRange: "050–094",
  latestMigration: "094_thread_deletion_and_usage_attribution",
  tables: [
    "sh_thread_deletion", "sh_deleted_worker",
    "sh_model_backup", "sh_model_recovery",
    "sh_external_bot", "sh_external_request", "sh_slack_installation", "sh_slack_reply_binding", "sh_slack_reply_outbox",
    "sh_consult_root", "sh_consult_request",
    "sh_watch_observation", "sh_intent_watch",
    "sh_council_preset", "sh_council_round_member", "sh_role_playbook_entry", "sh_role_playbook_execution",
    // 050–065
    "event_gap",
    "sh_agent_cooldown",
    "sh_agent_profile",
    "sh_artifact",
    "sh_committee_run",
    "sh_gate_review",
    "sh_inbound_source",
    "sh_outbound_webhook",
    "sh_parallel_group",
    "sh_pr_blind_review",
    "sh_skipped_event",
    // 070–073 (ADR-0010, ADR-0011, ADR-0012)
    "sh_resident_role",
    "sh_role_suggestion",
    "sh_inbound_route",
    "sh_session_usage_cursor",
    "sh_project",
    "sh_thread_dep",
    "sh_managed_skill",
    "sh_role_skill_binding",
    // 077 (ADR-0015)
    "sh_quiet_policy",
    // 078 (ADR-0016)
    "sh_auto_handoff_policy",
    // 079 (ADR-0017)
    "sh_artifact_asset",
    "sh_artifact_upload_staging",
    // 080 (ADR-0018)
    "sh_api_token",
    "sh_api_event",
    // 081 (ADR-0019)
    "sh_artifact_share", "sh_artifact_share_copy", "sh_artifact_feedback_link", "sh_artifact_feedback_item", "sh_artifact_media",
    "sh_auto_share_policy",
    // 082 (ADR-0020)
    "sh_squad_recipe",
    "sh_idle_maintenance", "sh_thread_constraint", "sh_continuation_brief", "sh_context_policy", "sh_context_state",
    "sh_owner_takeover", "sh_takeover_phase", "sh_takeover_review", "sh_takeover_reminder",
  ],
  columns: [
    { table:"sh_artifact_asset",column:"timestampMs" },
    ...["shareId", "relKey", "data"].map(column => ({table:"sh_artifact_share_copy",column})),
    ...["linkId", "shareId", "artifactId", "snapshotSha256", "tokenSha256", "tokenEnc", "passwordHash", "createdAt", "expiresAt", "revokedAt"].map(column => ({table:"sh_artifact_feedback_link",column})),
    ...["itemId", "linkId", "note", "nickname", "markJson", "createdAt", "reviewStatus", "visibility", "repairStatus", "publicSummary", "mergedInto"].map(column => ({table:"sh_artifact_feedback_item",column})),
    ...["mediaId", "artifactId", "threadId", "workerId", "sha256", "mimeType", "byteLength", "durationMs", "createdAt", "expiresAt", "state", "annotationsJson", "deleteAttempt"].map(column => ({table:"sh_artifact_media",column})),
    ...["id","configJson"].map(column => ({table:"sh_model_backup",column})),
    ...["operationId","budgetDay","reservedMicros","provider","modelId"].map(column => ({table:"sh_model_recovery",column})),
    { table:"sh_routine",column:"notifyOnly" },
    { table:"sh_agent_profile", column:"fallbackModelsJson" },
    ...["probeWorkerId","limitedModel"].map(column => ({table:"sh_agent_cooldown",column})),
    ...["id","budgetDay","reservedMicros","homeResetAt","prepared","consumed","expired","discarded"].map(column => ({ table: "sh_idle_maintenance", column })),
    { table:"sh_continuation_brief", column:"consumed" },
    ...["botId","label","credentialVerifier","scopeJson","quotaPolicyJson","enabled","revision","createdAt","revokedAt"].map(column => ({ table: "sh_external_bot", column })),
    ...["botId","requestId","requestDigest","threadId","subjectRevision","botRevision","resultSubmissionAllowed","status","resultDigest","resultReceivedAt","scopedResultRef","createdAt","expiresAt","requestJson","responseJson"].map(column => ({ table: "sh_external_request", column })),
    ...["installationId","teamId","appId","botUserId","sealedBotToken","sealedSigningSecret","channelId","routeId","repoId","roleId","workspaceOrigin","enabled","revision","createdAt","revokedAt"].map(column => ({ table: "sh_slack_installation", column })),
    ...["bindingId","threadId","installationId","channelId","rootTs","routeId","createdAt","disabledAt"].map(column => ({ table: "sh_slack_reply_binding", column })),
    ...["deliveryKey","bindingId","replyKind","payloadJson","status","claimToken","leaseUntil","providerTs","nextAttemptAt","attempts","lastError","createdAt","updatedAt"].map(column => ({ table: "sh_slack_reply_outbox", column })),
    ...["rootRequestId","threadId","originRef","policySnapshotJson","usedRequests","activeRequests","usedReviewRounds","reservedCost","settledCost","expiresAt","stoppedAt"].map(column => ({ table: "sh_consult_root", column })),
    ...["requestId","rootRequestId","parentRequestId","kind","sourceKind","sourceId","targetKind","targetId","subjectRevision","scopeSnapshotJson","evidenceRefsJson","depth","status","reservedCost","settledCost","executionIdempotencyKey","costSettlementState","costReceiptRef","resultKind","resultArtifactId","createdAt","settledAt"].map(column => ({ table: "sh_consult_request", column })),
    ...["watchId","subjectKey","revision","observationState","fingerprint","observedSince","observedAt","lastSuccessfulAt","lastThresholdKey","lastNotifiedFingerprint"].map(column => ({ table: "sh_watch_observation", column })),
    ...["watchId","boundaryJson","status","createdAt","owner","confirmedAt","nextAt","operationId","conclusion","reportJson"].map(column => ({ table: "sh_intent_watch", column })),
    ...["subjectKey","issueKey","subjectRevision","startedAt"].map(column => ({ table: "sh_role_suggestion", column })),
    ...["phase","phaseRevision","presetSnapshotJson","evidenceManifestJson","synthesisArtifactId"].map(column => ({ table: "sh_committee_run", column })),
    ...["presetId","revision","label","specJson","enabled","updatedAt"].map(column => ({ table: "sh_council_preset", column })),
    ...["committeeId","round","seatId","workerId","status","observedBaselineJson","resultArtifactId","settledAt"].map(column => ({ table: "sh_council_round_member", column })),
    { table: "sh_resident_role", column: "playbookRevision" },
    ...["entryId","roleId","category","appliesWhen","body","revision","status","sourceRef","evidenceRefsJson","approvedBy","approvedAt","supersedesId"].map(column => ({ table: "sh_role_playbook_entry", column })),
    ...["roleId","executionId","playbookRevision","entriesJson","loadedAt","verificationJson"].map(column => ({ table: "sh_role_playbook_execution", column })),
    // 058–065
    { table: "sh_web_session", column: "authMethod" },
    { table: "sh_machine", column: "lastDiagnosticJson" },
    { table: "sh_gate_review", column: "verifierBaseSeq" },
    { table: "device", column: "lastOutboxCseq" },
    { table: "sh_parallel_group", column: "premergeStartedAt" },
    { table: "sh_thread", column: "constraintRevision" },
    ...["constraintId","threadId","kind","revision","status","body","sourceRef","approvedBy","approvedAt","supersedesId","removedAt"]
      .map(column => ({ table: "sh_thread_constraint", column })),
    ...["scopeKind","scopeId","sessionGeneration","sourceCursor","constraintRevision","dependencyManifestJson",
      "dependencyDigest","sourceRevision","policyRevision","briefJson","createdAt","expiresAt"]
      .map(column => ({ table: "sh_continuation_brief", column })),
    // 084: ADR-0024 workflow display fields
    { table: "sh_thread", column: "doneMeans" },
    { table: "sh_thread", column: "nextAction" },
    { table: "sh_thread", column: "workflowRevision" },
    // 066–074: sh_thread
    { table: "sh_thread", column: "kind" },
    { table: "sh_thread", column: "pinnedRepoId" },
    { table: "sh_thread", column: "piSessionId" },
    { table: "sh_thread", column: "archiving" },
    { table: "sh_thread", column: "deleting" },
    ...["sh_usage_event","sh_worker_usage"].flatMap(table => ["projectId","roleId"].map(column => ({ table, column }))),
    ...["jobId","requestId","threadId","reqSig","revision","status","step","pendingCleanupCmds","pendingMediaKeys","error","createdAt","updatedAt","completedAt"]
      .map(column => ({table:"sh_thread_deletion", column})),
    ...["workerId","deviceId"].map(column => ({table:"sh_deleted_worker", column})),
    { table: "sh_thread", column: "ownerRoleId" },
    { table: "sh_thread", column: "externalRef" },
    { table: "sh_thread", column: "projectId" },
    // 067–074: sh_run
    { table: "sh_run", column: "piSessionId" },
    { table: "sh_run", column: "relaySource" },
    { table: "sh_run", column: "roleId" },
    { table: "sh_run", column: "routeRepoId" },
    { table: "sh_run", column: "draftOnly" },
    // 066–074: sh_inbound & sh_outbound
    { table: "sh_inbound", column: "surfaceScope" },
    { table: "sh_inbound", column: "roleId" },
    { table: "sh_inbound", column: "draftOnly" },
    { table: "sh_outbound", column: "surfaceScope" },
    { table: "sh_outbound", column: "roleId" },
    // 068–071: sh_wake, sh_routine, sh_note, sh_outbound_webhook
    { table: "sh_wake", column: "targetSession" },
    { table: "sh_wake", column: "targetRoleId" },
    { table: "sh_wake", column: "relaySource" },
    { table: "sh_wake", column: "threadId" },
    { table: "sh_wake", column: "routeRepoId" },
    { table: "sh_routine", column: "roleId" },
    { table: "sh_note", column: "scope_roleId" },
    { table: "sh_outbound_webhook", column: "roleFilterJson" },
    // 074: ADR-0013 fan-out controls & diagnosis metadata
    { table: "sh_resident_role", column: "autoFanout" },
    { table: "sh_resident_role", column: "maxConcurrentWorkers" },
    { table: "sh_committee_run", column: "membersJson" },
    { table: "sh_committee_run", column: "provenance" },
    { table: "sh_artifact", column: "metadataJson" },
    // 075: ADR-0014 local agent account slots
    { table: "sh_machine", column: "accountsJson" },
    { table: "sh_worker", column: "account" },
    { table: "sh_agent_profile", column: "account" },
    // 077: ADR-0015 always-on governance
    { table: "sh_wake", column: "leaseToken" },
    { table: "sh_wake", column: "leaseExpiresAt" },
    { table: "sh_wake", column: "attempts" },
    { table: "sh_wake", column: "nextAttemptAt" },
    { table: "sh_wake", column: "lastError" },
    { table: "sh_thread", column: "sessionGeneration" },
    { table: "sh_thread", column: "sessionRotatedAt" },
    { table: "sh_thread", column: "sessionCompactions" },
    { table: "sh_thread", column: "sessionEntryCursor" },
    { table: "sh_resident_role", column: "sessionGeneration" },
    { table: "sh_resident_role", column: "sessionRotatedAt" },
    { table: "sh_resident_role", column: "sessionCompactions" },
    { table: "sh_resident_role", column: "sessionEntryCursor" },
    { table: "sh_outbound", column: "holdReason" },
    { table: "sh_outbound", column: "heldUntil" },
    { table: "sh_question", column: "deferredActionJson" },
    { table: "sh_question", column: "deferredExpiresAt" },
    // 078: ADR-0016 cross-engine in-place handoff
    { table: "sh_worker", column: "lineageEnginesJson" },
    // 079: ADR-0017 HTML artifacts, raster assets, and archived Thread timestamp
    { table: "sh_thread", column: "archivedAt" },
    { table: "sh_report", column: "artifactManifestJson" },
    // 082: ADR-0020 pluggable inbound adapters, thread labels, and frozen worker recipe snapshots
    { table: "sh_inbound_route", column: "filterJson" },
    { table: "sh_thread", column: "labelsJson" },
    { table: "sh_worker", column: "recipeSpecJson" },
  ],
  indexes: [
    "idx_model_recovery_day",
    "idx_slack_team", "idx_slack_thread", "idx_slack_due", "idx_external_quota",
    "idx_role_suggestion_owner_dedup", "idx_intent_watch_due", "idx_consult_request_root",
    "idx_role_playbook_active", "idx_council_worker",
    "idx_thread_constraint_active",
    // 059–065
    "idx_sh_report_thread_received",
    "idx_sh_gate_review_verifier",
    "idx_event_gap_worker",
    // 068–073
    "idx_sh_thread_pi_session",
    "idx_sh_role_slug_active",
    "idx_sh_role_suggestion_key",
    "idx_sh_inbound_route_match",
    "idx_sh_thread_external_ref",
    "idx_sh_project_slug_active",
    "idx_sh_thread_project",
    "idx_sh_thread_dep_down",
    "idx_sh_thread_dep_pr",
    "idx_sh_role_skill_role",
    // 076: ADR-0014 partial covering indexes on sh_worker
    "idx_sh_worker_active_slot",
    "idx_sh_worker_parked_slot",
    // 077: ADR-0015 quiet-hours held outbound rows
    "idx_sh_outbound_held",
    // 079: ADR-0017 artifact asset & staging indexes
    "idx_sh_artifact_asset_thread",
    "idx_sh_artifact_staging_created",
    // 080: ADR-0018 scoped API token & event feed indexes
    "idx_sh_api_token_active",
    "idx_sh_api_event_ts",
    "idx_sh_timeline_kind_ts",
    // 081: ADR-0019 artifact share indexes
    "idx_feedback_share", "idx_feedback_inbox", "idx_thread_deletion_pending", "idx_usage_unrouted_operation", "idx_media_expiry", "idx_media_artifact",
    "idx_sh_artifact_share_artifact",
    "idx_sh_artifact_share_active_origin",
    // 082: ADR-0020 declarative squad recipe index
    "idx_sh_squad_recipe_enabled",
    "sh_takeover_active_thread", "sh_takeover_active_branch",
  ],
};

export const PROD_LOOPBACK_PROBES: readonly ProdLoopbackProbe[] = [
  { method: "GET", path: "/app/api/thread-cleanups/job_probe", expectedStatus: 401, gateDescription: "workspace session required" },
  { method: "POST", path: "/app/api/threads/t_probe/delete", expectedStatus: 401, gateDescription: "workspace session required" },
  { method: "GET", path: "/app/api/threads/t_probe/cleanup-impact", expectedStatus: 401, gateDescription: "workspace session required" },
  { method: "POST", path: "/app/api/threads/archive-preview", expectedStatus: 401, gateDescription: "workspace session required" },
  { method: "POST", path: "/app/api/threads/archive-batch", expectedStatus: 401, gateDescription: "workspace session required" },
  { method: "POST", path: "/api/external/submit_request", expectedStatus: 401, gateDescription: "external Bot only" },
  { method: "POST", path: "/owner/in/slack/probe", expectedStatus: 401, gateDescription: "Slack signature required" },
  { method: "GET", path: "/app/api/settings/external", expectedStatus: 401, gateDescription: "workspace session required" },
  { method: "GET", path: "/api/inbound-sources", expectedStatus: 401, gateDescription: "registered & auth-gated" },
  { method: "GET", path: "/api/outbound-webhooks", expectedStatus: 401, gateDescription: "registered & auth-gated" },
  { method: "GET", path: "/api/profiles", expectedStatus: 401, gateDescription: "registered & auth-gated" },
  { method: "GET", path: "/api/recipes", expectedStatus: 401, gateDescription: "registered & auth-gated" },
  { method: "GET", path: "/api/artifacts", expectedStatus: 401, gateDescription: "registered & auth-gated" },
  { method: "GET", path: "/api/v1/status", expectedStatus: 401, gateDescription: "registered & token/key-gated" },
  { method: "GET", path: "/api/v1/machines", expectedStatus: 401, gateDescription: "registered & token/key-gated" },
  { method: "GET", path: "/api/v1/threads", expectedStatus: 401, gateDescription: "registered & token/key-gated" },
  { method: "GET", path: "/api/v1/workers", expectedStatus: 401, gateDescription: "registered & token/key-gated" },
  { method: "GET", path: "/api/v1/events", expectedStatus: 401, gateDescription: "registered & token/key-gated" },
  { method: "POST", path: "/api/v1/messages", expectedStatus: 401, gateDescription: "registered & token/key-gated" },
  { method: "GET", path: "/api/v1/nonexistent", expectedStatus: 404, gateDescription: "unregistered v1 route rejected with 404" },
  { method: "POST", path: "/owner/in/github", expectedStatus: 401, gateDescription: "registered & HMAC-gated" },
  { method: "POST", path: "/owner/in/gitlab", expectedStatus: 401, gateDescription: "registered & token-gated" },
  { method: "POST", path: "/owner/in/linear", expectedStatus: 401, gateDescription: "registered & HMAC-gated" },
  { method: "POST", path: "/owner/in/generic/probe-hook", expectedStatus: 401, gateDescription: "registered & signed-timestamp-gated" },
  { method: "POST", path: "/owner/in/generic/INVALID_SLUG", expectedStatus: 404, gateDescription: "malformed generic inbound slug rejected with 404" },
  { method: "GET", path: "/app/api/recipes", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "POST", path: "/app/api/recipes", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/inbound-sources", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "POST", path: "/app/api/inbound-sources", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/roles", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/projects", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/role-skills", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/machines/dev_probe/accounts", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/settings/quiet-policy", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/settings/auto-handoff", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/settings/api-tokens", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/settings/auto-share", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/artifacts/shares", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "POST", path: "/app/api/workers/w_probe/handoff", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/artifacts/art_probe/frame-url", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method:"POST", path:"/app/api/artifacts/feedback", expectedStatus:401, gateDescription:"owner-only feedback management" },
  { method:"POST", path:"/app/api/artifacts/evidence-review", expectedStatus:401, gateDescription:"owner-only evidence review" },
  { method:"GET", path:"/f/malformed-token", expectedStatus:404, gateDescription:"invalid feedback token rejected at edge" },
  { method:"POST", path:"/s/sh1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", expectedStatus:404, gateDescription:"share stays GET-only" },
  { method:"GET", path:"/media/invalid", expectedStatus:404, gateDescription:"unsigned media is private" },
  { method: "GET", path: "/s/malformed-token", expectedStatus: 404, gateDescription: "malformed share token rejected at edge with generic 404" },
  { method: "GET", path: "/s/sh1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", expectedStatus: 404, gateDescription: "unknown well-formed share token returns generic 404" },
  { method: "GET", path: "/artifact-frame/art_probe", expectedStatus: 403, gateDescription: "cookie-blind & HMAC-gated" },
  { method: "GET", path: "/artifact-asset/art_probe/shot-1.png", expectedStatus: 403, gateDescription: "cookie-blind & HMAC-gated" },
  { method: "GET", path: "/app/api/nonexistent", expectedStatus: 404, gateDescription: "unregistered route rejected with 404 (no false-positive 401)" },
];
