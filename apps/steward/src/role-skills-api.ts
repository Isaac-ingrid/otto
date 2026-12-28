// ADR-0012 Stage 1: Managed Role Skills control-plane HTTP handlers behind /app/api/*
// (session + CSRF + same-origin + sh_web_request idempotency).
import {
  MANAGED_SKILL_ID_RE,
  MAX_SKILLS_PER_ROLE,
  ManagedSkillRemoveSchema,
  ManagedSkillUpsertSchema,
  ROLE_ID_RE,
  RoleSkillBindingsSetSchema,
} from "@isaac2ingrid/protocol";
import { checkReplay, REQUEST_ID, saveReplay } from "./control-plane-replay.ts";
import {
  RoleSkillStoreError,
  type Ledger,
  type ManagedSkillRow,
  type ManagedSkillSummaryRow,
  type RoleBoundSkillRow,
  type RoleSkillBindingUsageRow,
} from "./ledger.ts";
import { WorkspaceError } from "./workspace.ts";

import { exportRoleBundle, importRoleBundle, type RoleBundle } from "./role-bundle.ts";
import { PlaybookError, type Rule } from "./playbook.ts";

export function roleMethods(ledger: Ledger, actor:string, b:Record<string,unknown>) {
  const roleId = String(b.roleId ?? "");
  const action = b.action;
  if (action === "export") return {files:exportRoleBundle(ledger,roleId)};
  if (action === "preview" || action === "import") {
    try { return importRoleBundle(ledger,b.files as RoleBundle,action==="import",actor); }
    catch (e) { if (e instanceof PlaybookError) throw e; throw new PlaybookError("invalid_bundle"); }
  }
  if (action === "propose") {
    const rule = b.rule as Rule;
    return {entryId:ledger.playbook.propose(roleId,rule,actor,[rule?.body,rule?.appliesWhen].join("\n"))};
  }
  if (action === "verify") {
    ledger.playbook.verify(roleId,String(b.executionId),String(b.entryRef),String(b.reviewId),actor);
    return {verified:true};
  }
  if (!Number.isSafeInteger(b.base)) throw new PlaybookError("bad_revision");
  if (action!=="adopt" && action!=="undo" && action!=="edit" && action!=="once") throw new PlaybookError("bad_action");
  return ledger.playbook.decide(roleId,String(b.entryId),Number(b.base),action,actor,typeof b.body==="string"?b.body:undefined);
}

export interface RoleSkillsApiDeps {
  ledger: Ledger;
  tx: <T>(fn: () => T) => T;
  onChanged?: () => void;
  audit: (reason: string, detail: string) => void;
}

export interface ManagedSkillControlPlaneItem extends ManagedSkillSummaryRow {
  bindings: RoleSkillBindingUsageRow[];
}

export interface ManagedSkillDetailItem extends ManagedSkillRow {
  bindings: RoleSkillBindingUsageRow[];
}

export function mapRoleSkillStoreError(err: unknown): never {
  if (!(err instanceof RoleSkillStoreError)) throw err;
  switch (err.code) {
    case "skill_not_found":
    case "role_not_found":
      throw new WorkspaceError(err.code, 404, err.details);
    case "role_archived":
    case "slug_conflict":
    case "sha256_conflict":
    case "skill_in_use":
      throw new WorkspaceError(err.code, 409, err.details);
    case "secret_detected":
    case "max_skills_exceeded":
    case "too_large":
    case "invalid_input":
    default:
      throw new WorkspaceError(err.code, 400, err.details);
  }
}

export function readRoleSkillsControlPlane(ledger: Ledger): { skills: ManagedSkillControlPlaneItem[] } {
  const skills = ledger.roleSkills.list().map((summary) => ({
    ...summary,
    bindings: ledger.roleSkills.rolesUsingSkill(summary.skillId),
  }));
  return { skills };
}

export function readRoleSkillDetailControlPlane(ledger: Ledger, skillId: string): { skill: ManagedSkillDetailItem } {
  if (!MANAGED_SKILL_ID_RE.test(skillId)) {
    throw new WorkspaceError("bad_request", 400);
  }
  const row = ledger.roleSkills.get(skillId);
  if (!row) throw new WorkspaceError("skill_not_found", 404);
  return {
    skill: {
      ...row,
      bindings: ledger.roleSkills.rolesUsingSkill(row.skillId),
    },
  };
}

export function mutateRoleSkillsControlPlane(
  deps: RoleSkillsApiDeps,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!REQUEST_ID.test(id)) throw new WorkspaceError("bad_request", 400);
  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (action !== "upsert" && action !== "remove") throw new WorkspaceError("bad_request", 400);

  const key = `role-skills:${id}`;

  if (action === "upsert") {
    const raw: Record<string, unknown> = {
      slug: body.slug,
      name: body.name,
      description: body.description,
      markdown: body.markdown,
    };
    if (body.skillId !== undefined) raw.skillId = body.skillId;
    if (body.expectedSha256 !== undefined) raw.expectedSha256 = body.expectedSha256;
    const parsed = ManagedSkillUpsertSchema.safeParse(raw);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message ?? "bad_request";
      throw new WorkspaceError(msg.includes("bytes") ? "too_large" : "bad_request", 400, { detail: msg });
    }
    const reqSig = JSON.stringify({ action, data: parsed.data });
    const replayed = checkReplay<Record<string, unknown>>(deps.ledger, key, reqSig);
    if (replayed) return replayed;

    let saved: ManagedSkillRow;
    let res: Record<string, unknown>;
    try {
      const txOut = deps.tx(() => {
        const row = deps.ledger.roleSkills.upsert(parsed.data);
        const out = {
          ok: true,
          skill: {
            ...row,
            bindings: deps.ledger.roleSkills.rolesUsingSkill(row.skillId),
          },
        };
        saveReplay(deps.ledger, key, reqSig, out);
        return { row, out };
      });
      saved = txOut.row;
      res = txOut.out;
    } catch (err) {
      mapRoleSkillStoreError(err);
    }
    deps.audit("role_skill_upsert", `${saved.skillId}:${saved.slug}@${saved.sha256.slice(0, 8)}`);
    deps.onChanged?.();
    return res;
  }

  const parsed = ManagedSkillRemoveSchema.safeParse({
    skillId: body.skillId,
    expectedSha256: body.expectedSha256,
  });
  if (!parsed.success) throw new WorkspaceError("bad_request", 400);
  const reqSig = JSON.stringify({ action, data: parsed.data });
  const replayed = checkReplay<Record<string, unknown>>(deps.ledger, key, reqSig);
  if (replayed) return replayed;

  let deleted: { deleted: true; skillId: string; slug: string };
  let res: Record<string, unknown>;
  try {
    const txOut = deps.tx(() => {
      const removed = deps.ledger.roleSkills.remove(parsed.data.skillId, parsed.data.expectedSha256);
      const out = { ok: true, ...removed };
      saveReplay(deps.ledger, key, reqSig, out);
      return { removed, out };
    });
    deleted = txOut.removed;
    res = txOut.out;
  } catch (err) {
    mapRoleSkillStoreError(err);
  }
  deps.audit("role_skill_remove", `${deleted.skillId}:${deleted.slug}`);
  deps.onChanged?.();
  return res;
}

export function mutateRoleSkillBindingsControlPlane(
  deps: RoleSkillsApiDeps,
  roleId: string,
  body: Record<string, unknown>,
): { ok: true; roleId: string; bindings: Array<Omit<RoleBoundSkillRow, "markdown">> } {
  if (!ROLE_ID_RE.test(roleId)) throw new WorkspaceError("bad_request", 400);
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!REQUEST_ID.test(id)) throw new WorkspaceError("bad_request", 400);
  if (Array.isArray(body.bindings) && body.bindings.length > MAX_SKILLS_PER_ROLE) {
    throw new WorkspaceError("max_skills_exceeded", 400, { max: MAX_SKILLS_PER_ROLE });
  }
  const parsed = RoleSkillBindingsSetSchema.safeParse({ bindings: body.bindings });
  if (!parsed.success) {
    throw new WorkspaceError("bad_request", 400, {
      detail: parsed.error.issues[0]?.message ?? "invalid bindings",
    });
  }
  const key = `role-skill-bindings:${roleId}:${id}`;
  const reqSig = JSON.stringify({ roleId, bindings: parsed.data.bindings });
  const replayed = checkReplay<{ ok: true; roleId: string; bindings: Array<Omit<RoleBoundSkillRow, "markdown">> }>(
    deps.ledger,
    key,
    reqSig,
  );
  if (replayed) return replayed;

  let bound: RoleBoundSkillRow[];
  let res: { ok: true; roleId: string; bindings: Array<Omit<RoleBoundSkillRow, "markdown">> };
  try {
    const txOut = deps.tx(() => {
      const rows = deps.ledger.roleSkills.setBindings(roleId, parsed.data.bindings);
      const out = {
        ok: true as const,
        roleId,
        bindings: rows.map(({ markdown: _omit, ...rest }) => rest),
      };
      saveReplay(deps.ledger, key, reqSig, out);
      return { rows, out };
    });
    bound = txOut.rows;
    res = txOut.out;
  } catch (err) {
    mapRoleSkillStoreError(err);
  }
  deps.audit("role_skill_bindings_set", `${roleId}:count=${bound.length}`);
  deps.onChanged?.();
  return res;
}
