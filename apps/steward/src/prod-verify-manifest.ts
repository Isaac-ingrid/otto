// Zero-dependency production verification manifest (`050`–`078`) shared between
// `scripts/verify-prod.mjs` and zero-credential drift tests in `test/ops-gates-manifest.test.ts`
// across both `workerd` and Node runtimes.

export interface ProdColumnExpectation {
  table: string;
  column: string;
}

export interface ProdSchemaExpectations {
  migrationRange: string;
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
  migrationRange: "050–078",
  tables: [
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
    // 070–073 (ADR-0024, ADR-0025, ADR-0026)
    "sh_resident_role",
    "sh_role_suggestion",
    "sh_inbound_route",
    "sh_session_usage_cursor",
    "sh_project",
    "sh_thread_dep",
    "sh_managed_skill",
    "sh_role_skill_binding",
    // 077 (ADR-0029)
    "sh_quiet_policy",
    // 078 (ADR-0030)
    "sh_auto_handoff_policy",
  ],
  columns: [
    // 058–065
    { table: "sh_web_session", column: "authMethod" },
    { table: "sh_machine", column: "lastDiagnosticJson" },
    { table: "sh_gate_review", column: "verifierBaseSeq" },
    { table: "device", column: "lastOutboxCseq" },
    { table: "sh_parallel_group", column: "premergeStartedAt" },
    // 066–074: sh_thread
    { table: "sh_thread", column: "kind" },
    { table: "sh_thread", column: "pinnedRepoId" },
    { table: "sh_thread", column: "piSessionId" },
    { table: "sh_thread", column: "archiving" },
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
    // 074: ADR-0027 fan-out controls & diagnosis metadata
    { table: "sh_resident_role", column: "autoFanout" },
    { table: "sh_resident_role", column: "maxConcurrentWorkers" },
    { table: "sh_committee_run", column: "membersJson" },
    { table: "sh_committee_run", column: "provenance" },
    { table: "sh_artifact", column: "metadataJson" },
    // 075: ADR-0028 local agent account slots
    { table: "sh_machine", column: "accountsJson" },
    { table: "sh_worker", column: "account" },
    { table: "sh_agent_profile", column: "account" },
    // 077: ADR-0029 always-on governance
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
    // 078: ADR-0030 cross-engine in-place handoff
    { table: "sh_worker", column: "lineageEnginesJson" },
  ],
  indexes: [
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
    // 076: ADR-0028 partial covering indexes on sh_worker
    "idx_sh_worker_active_slot",
    "idx_sh_worker_parked_slot",
    // 077: ADR-0029 quiet-hours held outbound rows
    "idx_sh_outbound_held",
  ],
};

export const PROD_LOOPBACK_PROBES: readonly ProdLoopbackProbe[] = [
  { method: "GET", path: "/api/inbound-sources", expectedStatus: 401, gateDescription: "registered & auth-gated" },
  { method: "GET", path: "/api/outbound-webhooks", expectedStatus: 401, gateDescription: "registered & auth-gated" },
  { method: "GET", path: "/api/profiles", expectedStatus: 401, gateDescription: "registered & auth-gated" },
  { method: "GET", path: "/api/artifacts", expectedStatus: 401, gateDescription: "registered & auth-gated" },
  { method: "POST", path: "/owner/in/github", expectedStatus: 401, gateDescription: "registered & HMAC-gated" },
  { method: "POST", path: "/owner/in/gitlab", expectedStatus: 401, gateDescription: "registered & token-gated" },
  { method: "GET", path: "/app/api/roles", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/projects", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/role-skills", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/machines/dev_probe/accounts", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/settings/quiet-policy", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/settings/auto-handoff", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "POST", path: "/app/api/workers/w_probe/handoff", expectedStatus: 401, gateDescription: "registered & session-gated" },
  { method: "GET", path: "/app/api/nonexistent", expectedStatus: 404, gateDescription: "unregistered route rejected with 404 (no false-positive 401)" },
];
