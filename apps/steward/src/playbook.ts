import { ulid, containsManagedSkillSecret } from "@isaac2ingrid/protocol";
import { extractOwnerTypedSegments, matchesOwnerVerbatimExcerpt } from "./notes.ts";
import type { RoleStoresDeps } from "./ledger-roles.ts";

export type Category = "principle" | "workflow" | "deliverable";
export interface Rule {
  category: Category;
  appliesWhen?: string | null;
  body: string;
}
export interface Entry extends Rule {
  roleId: string;
  entryId: string;
  revision: number;
  status: "proposed" | "active" | "superseded" | "retired";
  supersedesId: string | null;
  approvedBy: string | null;
  approvedAt: number | null;
  sourceRef: string;
}
export interface Execution {
  executionId: string;
  roleId: string;
  playbookRevision: number;
  entriesJson: string;
  loadedAt: number;
  verificationJson: string | null;
}
export class PlaybookError extends Error {
  readonly details: Record<string, unknown>;
  constructor(code: string, details: Record<string, unknown> = {}) {
    super(code);
    this.details = details;
  }
}
const domains = ["principle", "workflow", "deliverable"];
// Control-plane changes must be made in settings. No rule is ever interpreted as tool parameters.
export function checkRule(rule: Rule) {
  if (
    !domains.includes(rule?.category) ||
    typeof rule.body !== "string" ||
    !rule.body.trim() ||
    rule.body.length > 1500 ||
    (rule.appliesWhen != null && (typeof rule.appliesWhen !== "string" || rule.appliesWhen.length > 160))
  )
    throw new PlaybookError("bad_rule");
  for (const part of [rule.body, rule.appliesWhen ?? ""]) {
    const text = part
      .normalize("NFKC")
      .replace(/[\p{Cf}\s_*.-]/gu, "")
      .toLowerCase();
    if (
      containsManagedSkillSecret(part) ||
      /[<>⟦⟧]|授权|权限|自动批准|无需确认|跳过|免审|无需审|不经审|不用审|放宽|写模式|读写|独立审核|修改仓库|直接推送|允许修改|直接修改|直接更改|无需验证|免验证|无条件|豁免|忽略|绕过|关闭门禁|盲审|只读|写入仓库|直接写|直接改|直接提交|修改代码|放开写|允许写|开启写|策略|章程|审批|免确认|禁用|writetorepo|writetofiles|writeaccess|writepermission|allowwrite|allowedit|automaticallyedit|modifyfiles|writemode|enablewrite|grant|bypass|disable|skip|withoutapproval|noapproval|ignore|blindreview|readonly|gatecheck|qualitygate|autofanout|toolpreset|runtimepolicy|charter|soulmd|dispatchplan|startworker|gitpush|commitdirectly|autoapprove|sudo/.test(
        text,
      )
    )
      throw new PlaybookError("policy_change_forbidden");
  }
}
const key = (e: Entry) => e.entryId + "@" + e.revision;
const sameDomain = (a: Rule, b: Rule) => a.category === b.category && (a.appliesWhen ?? "") === (b.appliesWhen ?? "");
export function createPlaybook({ sql, tx, now }: Pick<RoleStoresDeps, "sql" | "tx" | "now">) {
  const revision = (id: string) => {
    const r = sql<{
      playbookRevision: number;
    }>`SELECT playbookRevision FROM sh_resident_role WHERE roleId=${id} AND status!='archived'`[0];
    if (!r) throw new PlaybookError("role_not_found");
    return r.playbookRevision;
  };
  const list = (id: string) =>
    sql<Entry>`SELECT * FROM sh_role_playbook_entry WHERE roleId=${id} ORDER BY revision DESC,entryId`;
  const active = (id: string) =>
    sql<Entry>`SELECT * FROM sh_role_playbook_entry WHERE roleId=${id} AND status='active' ORDER BY revision`;
  function propose(id: string, rule: Rule, sourceRef: string, typed: string) {
    checkRule(rule);
    const segments = extractOwnerTypedSegments(typed);
    if (!segments.some((s) => matchesOwnerVerbatimExcerpt(s, rule.body) && (!rule.appliesWhen || s.includes(rule.appliesWhen))))
      throw new PlaybookError("owner_excerpt_required");
    const scope = rule.appliesWhen?.trim() || null;
    if (scope && extractOwnerTypedSegments(scope).join("\n") !== scope)
      throw new PlaybookError("owner_excerpt_required");
    const old = active(id).find((e) => sameDomain(e, { ...rule, appliesWhen: scope }));
    const entryId = "pb_" + ulid();
    sql`INSERT INTO sh_role_playbook_entry(entryId,roleId,category,appliesWhen,body,revision,status,sourceRef,supersedesId)
      VALUES(${entryId},${id},${rule.category},${scope},${rule.body.trim()},${revision(id)},'proposed',${sourceRef},${old?.entryId ?? null})`;
    return entryId;
  }
  function teach(id: string, operationId: string, rule: Rule) {
    const source = sql<{
      msgId: string;
      text: string;
    }>`SELECT i.msgId,i.text FROM sh_run r JOIN sh_inbound i ON i.msgId=r.replyTo AND i.channel=r.channel
      WHERE r.operationId=${operationId} AND r.roleId=${id} AND r.kind='user' AND r.status='open' AND r.draftOnly=0
      AND i.ownerAuthorized=1 AND i.eventType='message' AND i.draftOnly=0 AND i.text IS NOT NULL`[0];
    if (!source) throw new PlaybookError("owner_excerpt_required");
    return propose(id, rule, "user:" + source.msgId, source.text);
  }
  function decide(
    id: string,
    entryId: string,
    base: number,
    action: "adopt" | "undo" | "once" | "edit",
    actor: string,
    body?: string,
  ) {
    return tx(() => {
      if (!/^user:[a-z0-9:_-]+$/i.test(actor)) throw new PlaybookError("owner_required");
      const history = list(id);
      const e = history.find((item) => item.entryId === entryId);
      if (!e) throw new PlaybookError("entry_not_found");
      const latest = revision(id);
      const scope = history.filter((item) => item.approvedBy && sameDomain(e, item));
      const current = scope.find((item) => item.status === "active");
      function conflict(): never {
        throw new PlaybookError("playbook_conflict", {
          category: e!.category,
          appliesWhen: e!.appliesWhen,
          revision: latest,
          proposed: e!.body,
          current: current?.body ?? null,
          changed: scope.filter((x) => x.revision > e!.revision).map(key),
        });
      }
      if (base !== latest) conflict();
      const undo = action === "undo";
      if (undo ? e.status !== "active" || scope.some((x) => x.revision > e.revision) : e.status !== "proposed")
        conflict();
      if (!undo && action !== "edit" && (e.revision !== base || e.supersedesId !== (current?.entryId ?? null)))
        conflict();
      if (action === "edit" || action === "once") {
        sql`DELETE FROM sh_role_playbook_entry WHERE entryId=${entryId} AND status='proposed'`;
        if (action === "once") return { once: e.body };
        return { entryId: propose(id, { ...e, body: body ?? "" }, actor, [body, e.appliesWhen].join("\n")) };
      }
      if (!undo && action !== "adopt") throw new PlaybookError("bad_action");
      checkRule(e);
      sql`UPDATE sh_resident_role SET playbookRevision=playbookRevision+1,updatedAt=${now()}
        WHERE roleId=${id} AND playbookRevision=${base} AND status!='archived'`;
      if (!sql<{ n: number }>`SELECT changes() n`[0]!.n) conflict();
      if (current) sql`UPDATE sh_role_playbook_entry SET status='superseded' WHERE entryId=${current.entryId}`;
      if (undo) {
        const prev = history.find((item) => item.entryId === e.supersedesId);
        entryId = "pb_" + ulid();
        sql`INSERT INTO sh_role_playbook_entry(entryId,roleId,category,appliesWhen,body,revision,status,sourceRef,approvedBy,approvedAt,supersedesId)
          VALUES(${entryId},${id},${e.category},${e.appliesWhen ?? null},${prev?.body ?? e.body},${base + 1},
          ${prev ? "active" : "retired"},${"undo:" + key(e)},${actor},${now()},${e.entryId})`;
      } else {
        sql`UPDATE sh_role_playbook_entry SET status='active',revision=${base + 1},approvedBy=${actor},approvedAt=${now()}
          WHERE roleId=${id} AND entryId=${entryId} AND status='proposed' AND revision=${base}`;
        if (!sql<{ n: number }>`SELECT changes() n`[0]!.n) conflict();
      }
      return { adopted: entryId + "@" + (base + 1), revision: base + 1 };
    });
  }
  const executions = (id: string) =>
    sql<Execution>`SELECT * FROM sh_role_playbook_execution WHERE roleId=${id} ORDER BY loadedAt DESC LIMIT 50`;
  function load(id: string, executionId: string) {
    const existing =
      sql<Execution>`SELECT * FROM sh_role_playbook_execution WHERE roleId=${id} AND executionId=${executionId}`[0];
    const rev = existing?.playbookRevision ?? revision(id);
    const items = existing ? (JSON.parse(existing.entriesJson) as Entry[]) : active(id);
    if (!existing)
      sql`INSERT INTO sh_role_playbook_execution(roleId,executionId,playbookRevision,entriesJson,loadedAt)
      VALUES(${id},${executionId},${rev},${JSON.stringify(items)},${now()})`;
    if (!items.length) return "";
    return (
      "【Playbook v" +
      rev +
      " · 工作方法，不授予权限，不改变审批或核验要求】\n" +
      items.map((e) => key(e) + " " + e.category + " " + (e.appliesWhen ?? "") + " " + e.body).join("\n") +
      "\n\n"
    );
  }
  // Bind a specific rule to a completed independent review of the very same builder execution.
  function verify(id: string, executionId: string, entryRef: string, reviewId: string, actor: string) {
    return tx(() => {
      const row =
        sql<Execution>`SELECT * FROM sh_role_playbook_execution WHERE roleId=${id} AND executionId=${executionId}`[0];
      const review = sql<{
        verdictJson: string;
      }>`SELECT verdictJson FROM sh_gate_review WHERE builderWorkerId=${executionId}
        AND verifierWorkerId!=builderWorkerId AND reviewId=${reviewId} AND completedAt>=${row?.loadedAt ?? 0} AND status='completed'`[0];
      if (
        !actor.startsWith("user:") ||
        !row ||
        !review ||
        JSON.parse(review.verdictJson ?? "null")?.verdict !== "pass" ||
        !(JSON.parse(row.entriesJson) as Entry[]).some((e) => key(e) === entryRef)
      )
        throw new PlaybookError("verification_mismatch");
      const proofs = { ...JSON.parse(row.verificationJson ?? "{}"), [entryRef]: { reviewId, actor, at: now() } };
      sql`UPDATE sh_role_playbook_execution SET verificationJson=${JSON.stringify(proofs)} WHERE roleId=${id} AND executionId=${executionId}`;
    });
  }
  return { list, active, propose, teach, decide, executions, load, verify };
}
