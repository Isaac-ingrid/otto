import {
  containsManagedSkillSecret,
  ManagedSkillUpsertSchema,
  ResidentRoleUpsertSchema,
  ulid,
} from "@isaac2ingrid/protocol";
import type { Ledger } from "./ledger.ts";
import { checkRule, PlaybookError, type Rule } from "./playbook.ts";
import { validPreset, type CouncilPreset } from "./council.ts";
import { redactSensitiveText } from "./profiles-artifacts.ts";

// Portable file map. YAML documents use the JSON subset of YAML 1.2 (no tags, aliases or executable directives).
export type RoleBundle = Record<string, string>;
const encode = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
function clean(text: string) {
  if (typeof text !== "string") throw new PlaybookError("invalid_bundle");
  return text
    .replace(/-----BEGIN [^-]*KEY-----[\s\S]*?(?:-----END [^-]*KEY-----|$)/gi, "[removed]")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) =>
      containsManagedSkillSecret(line) ||
      redactSensitiveText(line) !== line ||
      /(?:secret|api[ _-]?key|password|credential|bearer|token|webhook|account|private[ _-]?key|sk-[a-z0-9_-]{6,}|gh[pousr]_|github_pat_|xox[baprs]-|slot[:=]|user:|owner[ _-]?(?:approved|authorized)|密钥|密码|令牌|凭据|账号|私有记忆|授权|autoFanout|[a-z]:[\\/]|\\\\|(?:^|[\s"'=(:：])(?:~?\/|file:)|\bt_[a-z0-9_-]{6,}|-----BEGIN)/i.test(
        line,
      )
        ? "[removed]"
        : line,
    )
    .join("\n");
}
function portablePreset(p: CouncilPreset) {
  return {
    label: clean(p.label),
    strict: p.strict,
    rounds: p.rounds,
    members: p.members.map((m) => ({ memberId: clean(m.memberId), lens: clean(m.lens) })),
  };
}
export function exportRoleBundle(ledger: Ledger, id: string): RoleBundle {
  const role = ledger.roles.get(id);
  if (!role) throw new PlaybookError("role_not_found");
  const files: RoleBundle = {
    "role.yaml": encode({ slug: clean(role.slug), name: clean(role.name) }),
    "SOUL.md": clean(role.soulText),
    "playbook.yaml": encode(
      ledger.playbook
        .active(id)
        .map((e) => ({
          category: e.category,
          appliesWhen: e.appliesWhen ? clean(e.appliesWhen) : null,
          body: clean(e.body),
        })),
    ),
  };
  for (const s of ledger.roleSkills.forRole(id)) {
    if (clean(s.slug) === s.slug) files["skills/" + s.slug + ".md"] = clean(s.markdown);
  }
  for (const [i, p] of ledger.committees.council
    .presets()
    .filter((p) => p.roleId === id)
    .entries())
    files["councils/seat-" + i + ".yaml"] = encode(portablePreset(p));
  return files;
}
export function importRoleBundle(ledger: Ledger, files: RoleBundle, apply: boolean, actor: string) {
  return ledger.tx(() => {
    if (!actor.startsWith("user:") || !files || Object.keys(files).length > 64)
      throw new PlaybookError("invalid_bundle");
    const { slug, name } = JSON.parse(files["role.yaml"]!);
    const role = ResidentRoleUpsertSchema.parse({
      slug: clean(slug),
      name: clean(name),
      soulText: clean(files["SOUL.md"]!),
      scopeMode: "selected_repos",
      scopedRepoIds: [],
      allowedToolPreset: "observer",
      autoFanout: false,
      workerProfileId: null,
    });
    const rules: Rule[] = JSON.parse(files["playbook.yaml"]!);
    if (!Array.isArray(rules) || rules.length > 64) throw new PlaybookError("invalid_bundle");
    rules.forEach((r) => {
      checkRule(r);
      if (clean(r.body) !== r.body || (r.appliesWhen && clean(r.appliesWhen) !== r.appliesWhen))
        throw new PlaybookError("invalid_bundle");
    });
    const skills = [];
    const presets: CouncilPreset[] = [];
    const conflicts: Record<string, unknown>[] = [];
    const existing =
      ledger.roles.getBySlug(role.slug, { includeArchived: true }) ?? ledger.roles.get("role_" + role.slug);
    if (existing)
      conflicts.push({ path: "role.yaml", current: exportRoleBundle(ledger, existing.roleId), incoming: files });
    for (const [path, raw] of Object.entries(files)) {
      if (["role.yaml", "SOUL.md", "playbook.yaml"].includes(path)) continue;
      const match = /^skills\/([\w-]+)\.md$/.exec(path);
      if (match) {
        const slug = match[1]!;
        const skill = ManagedSkillUpsertSchema.parse({ slug, name: slug, description: slug, markdown: clean(raw) });
        const old = ledger.roleSkills.bySlug(slug);
        if (old && old.markdown.trim() !== skill.markdown.trim())
          conflicts.push({ path, current: clean(old.markdown), incoming: skill.markdown });
        skills.push(skill);
      } else if (/^councils\/[\w-]+\.yaml$/.test(path)) {
        const p = portablePreset(JSON.parse(raw));
        if (!validPreset(p)) throw new PlaybookError("invalid_preset");
        presets.push(p);
      } else throw new PlaybookError("invalid_bundle");
    }
    if (!apply || conflicts.length) return { applied: false, conflicts, slug: role.slug };
    const { roleId } = ledger.roles.upsert(role);
    ledger.roles.setStatus({ roleId, status: "paused" });
    ledger.roleSkills.setBindings(
      roleId,
      skills.map((s, i) => ({
        skillId: (ledger.roleSkills.bySlug(s.slug) ?? ledger.roleSkills.upsert(s)).skillId,
        priority: i + 1,
        attachMode: "on_demand",
      })),
    );
    for (const p of presets) ledger.committees.council.savePreset("preset_" + ulid(), p, roleId, 0, false);
    // Imported methods require a fresh local adoption. A bundle carries no foreign approvals.
    for (const rule of rules) ledger.playbook.propose(roleId, rule, actor, [rule.body, rule.appliesWhen].join("\n"));
    return { applied: true, conflicts, roleId };
  });
}
