// TypeScript 7 exposes the parser through its native project API. The compiler
// and oxlint are workspace dev tools only. Neither ships in a browser bundle.
import { readdirSync } from "node:fs";
import path from "node:path";
import { API } from "typescript/unstable/sync";
import { SyntaxKind as K } from "typescript/unstable/ast";

const markup = /^(?:innerHTML|outerHTML|insertAdjacentHTML|srcdoc)$/i;
const event = /^on[a-z]+$/i;

function literal(n) {
  if (!n) return;
  switch (n.kind) {
    case K.ParenthesizedExpression:
    case K.ComputedPropertyName: return literal(n.expression);
    case K.StringLiteral:
    case K.NoSubstitutionTemplateLiteral: return n.text;
    case K.TemplateExpression: return n.head.text + n.templateSpans.map(s =>
      (literal(s.expression) ?? "\uFFFD") + s.literal.text).join("");
    case K.BinaryExpression: {
      if (n.operatorToken.kind !== K.PlusToken) return;
      const a = literal(n.left), b = literal(n.right);
      if (a != null && b != null) return a + b;
    }
  }
}

function name(n) {
  if (!n) return;
  switch (n.kind) {
    case K.ParenthesizedExpression: return name(n.expression);
    case K.Identifier: return n.text;
    case K.PropertyAccessExpression: return n.name.text;
    case K.ElementAccessExpression: return literal(n.argumentExpression);
    case K.BinaryExpression: if (n.operatorToken.kind === K.CommaToken) return name(n.right);
  }
  return literal(n);
}

function inspect(file, report) {
  function visit(n) {
    const bad = reason => report(file.text.slice(0, n.pos).split("\n").length, reason);
    const key = name(n);
    if (n.kind === K.PropertyAccessExpression || n.kind === K.ElementAccessExpression) {
      if (markup.test(key)) bad(key);
      if (name(n.expression) === "document" && /^write(?:ln)?$/.test(key)) bad("document." + key);
    }
    if (n.kind === K.CallExpression || n.kind === K.NewExpression) {
      const fn = name(n.expression);
      if (fn === "eval" || fn === "Function") bad(fn);
      const args = n.arguments ?? [];
      if (fn === "setAttribute" || fn === "setAttributeNS") {
        const attr = literal(args[fn === "setAttribute" ? 0 : 1]);
        if (attr && (markup.test(attr) || event.test(attr) || /^style$/i.test(attr))) bad(fn + " " + attr);
      }
      if (/^set(?:Timeout|Interval)$/.test(fn) && literal(args[0]) != null) bad("string timer");
      if (fn === "addEventListener" && literal(args[1]) != null) bad("string listener");
    }
    if (n.kind === K.PropertyAssignment || n.kind === K.BindingElement) {
      const prop = name(n.propertyName ?? n.name);
      if (markup.test(prop)) bad(prop);
      if (event.test(prop) && literal(n.initializer) != null) bad("string handler " + prop);
    }
    if (n.kind === K.BinaryExpression && n.operatorToken.kind === K.EqualsToken &&
        event.test(name(n.left)) && literal(n.right) != null) bad("string handler " + name(n.left));
    if (/^(?:javascript:|vbscript:|data:(?:text\/html|image\/svg\+xml))/i.test(
      literal(n)?.replace(/[^\x21-\uffff]/g, "") ?? "")) bad("executable URL");
    n.forEachChild(visit);
  }
  visit(file);
}

export function checkDom(root = path.resolve(import.meta.dirname, "..")) {
  const errors = [];
  const api = new API();
  let count = 0;
  try {
    const config = path.join(root, "scripts/tsconfig.dom.json");
    const { program } = api.updateSnapshot({ openProjects: [config] }).getProjects()[0];
    if (program.getSyntacticDiagnostics().length) errors.push("JavaScript parse error. Run node --check.");
    // Walk independently so a config exclusion cannot silently remove a file.
    for (const dir of ["apps/steward/ui", "site"]) {
      const base = path.join(root, dir);
      for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
        const full = path.join(entry.parentPath, entry.name);
        const file = program.getSourceFile(full);
        if (!file) throw new Error("Missing AST for " + full);
        inspect(file, (line, reason) => errors.push(path.relative(root, full) + ":" + line + " " + reason));
        count++;
      }
    }
  } finally {
    api.close();
  }
  return { count, errors };
}

if (import.meta.main) {
  const { count, errors } = checkDom();
  for (const error of errors) console.error(error);
  console.log("DOM sinks checked across %d scripts, %d violations", count, errors.length);
  if (errors.length) process.exitCode = 1;
}
