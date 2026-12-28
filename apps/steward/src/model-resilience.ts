import {BackupSchema,type Backup} from "@isaac2ingrid/protocol";
export {BackupSchema,type Backup};
import type { SqlExecutor } from "./schema.ts";
import { recoveryLevel } from "./llm/extension.ts";


export function backupConfig(sql: SqlExecutor): Backup | null {
  const row = sql<{configJson:string}>`SELECT configJson FROM sh_model_backup WHERE id=0`[0];
  return row ? BackupSchema.parse(JSON.parse(row.configJson)) : null;
}
export function saveBackup(sql: SqlExecutor, config: Backup | null) {
  if (!config) sql`DELETE FROM sh_model_backup WHERE id=0`;
  else sql`INSERT OR REPLACE INTO sh_model_backup VALUES (0,${JSON.stringify(BackupSchema.parse(config))})`;
}

// One statement is the admission boundary, even when two sessions finish together.
export function reserveRecovery(sql: SqlExecutor, operationId:string, cfg:Backup, micros:number, now = Date.now()) {
  if (!cfg.enabled || !Number.isSafeInteger(micros) || micros <= 0) return false;
  const day = Math.floor(now / 86_400_000);
  const cap = Math.floor(cfg.dailyBudgetUsd * 1e6);
  sql`INSERT OR IGNORE INTO sh_model_recovery
      SELECT ${operationId}, ${day}, ${micros}, ${cfg.provider}, ${cfg.modelId}
      WHERE ${micros} + (SELECT COALESCE(sum(reservedMicros),0) FROM sh_model_recovery WHERE budgetDay=${day}) <= ${cap}
      AND EXISTS(SELECT 1 FROM sh_model_backup WHERE configJson=${JSON.stringify(BackupSchema.parse(cfg))})`;
  return sql<{n:number}>`SELECT changes() AS n`[0]?.n === 1;
}

type Message = {role:string; provider?:string; model?:string; stopReason?:string; errorMessage?:string;
  toolName?:string; toolCallId?:string; isError?:boolean;
  content:string | {type:string; text?:string; name?:string; id?:string; arguments?:Record<string, unknown>}[]};
const plain = (m:Message) => typeof m.content === "string" ? m.content :
  m.content.filter(b => b.type==="text").map(b => b.text).join("");

// The harness persists each failed attempt. Never borrow a previous turn's error or
// infer that a missing tool result succeeded. Use text only, with no tools attached.
export function recoveryInput(records: {model?: Message[]}[], input:string, cfg:Backup) {
  const messages = records.flatMap(r => r.model ?? []);
  const i = messages.map(m=>m.role).lastIndexOf("user");
  if (!cfg.enabled || i<0 || !input || plain(messages[i]!) !== input) return null;
  const pending = new Map<string,string>();
  const facts:string[] = [];
  const failures:string[] = [];
  for (const m of messages.slice(i+1)) {
    // Pi appends a system entry with tool declarations at each prompt boundary.
    // It carries no execution facts and must not be sent to the alternate provider.
    if (m.role==="system") continue;
    if (m.role==="assistant") {
      if (Array.isArray(m.content)) for (const part of m.content) {
        if (part.type!=="toolCall") continue;
        if (!part.id || !part.name || recoveryLevel(part.name, part.arguments)!=="R1" || pending.has(part.id)) return null;
        pending.set(part.id,part.name);
      }
      if (m.stopReason==="error") failures.push(m.errorMessage ?? "");
    } else if (m.role==="toolResult") {
      if (m.isError || !m.toolCallId || !m.toolName || pending.get(m.toolCallId)!==m.toolName) return null;
      pending.delete(m.toolCallId);
      facts.push(m.toolName+"\n"+plain(m));
    } else return null;
  }
  const tail = messages.at(-1)!;
  if (pending.size || tail.stopReason!=="error" || !tail.provider || !tail.model ||
      (tail.provider!==cfg.provider && !cfg.allowCrossProvider) ||
      (tail.provider===cfg.provider && tail.model===cfg.modelId)) return null;
  if (failures.length>3 || failures.some(e=>/\b40[123]\b|billing|payment|insufficient_quota|insufficient[_ ](?:balance|credit)|unauthori|forbidden|invalid.api.key|欠费|余额不足/i.test(e))) return null;
  if (!/\b429\b|rate.?limit|quota|usage.limit|额度耗尽/i.test(failures.at(-1) ?? "") &&
      !(failures.length>=2 && failures.slice(-2).every(e=>/\b5\d\d\b/.test(e)))) return null;
  return {level: facts.length ? "R1" : "R0", prompt: JSON.stringify({input, readOnlyResults:facts})};
}
