import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkDom } from "./check-dom-sinks.mjs";
import { inspectRepo } from "./repo-hygiene.mjs";

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "otto-gates-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, content) => {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  return { root, put };
}

test("AST discovers new scripts, ignores comments and permits listeners and plain text", t => {
  const { root, put } = fixture(t);
  put("scripts/tsconfig.dom.json", "");
  copyFileSync(new URL("./tsconfig.dom.json", import.meta.url), path.join(root, "scripts/tsconfig.dom.json"));
  put("apps/steward/ui/push-sw.js", "/* document.write(x) */ el.textContent = 'innerHTML'; el.onclick = () => {};");
  put("site/app.js", "a.setAttribute('title', 'hello');");
  assert.deepEqual(checkDom(root), { count: 2, errors: [] });
  const unsafe = [
    "el.innerHTML = x", "el['outer' + 'HTML'] = x", "el?.insertAdjacentHTML('beforeend', x)",
    "document.write(x)", "window.document['writeln'](x)", "frame.srcdoc = text",
    "(0, eval)(x)", "new window.Function(x)", "el.setAttribute('oNload', value)",
    "el.setAttributeNS(null, 'srcdoc', x)", "el.onclick = 'run()'", "h('a', { onfocus: 'x' })",
    "a.href = 'ja\\x00va\\x20script:x'", "a.href = 'java' + 'script:x'", "a.src = 'DATA:text/html,x'", "el.href = 'data:image/svg+xml,x'",
    "window.setTimeout('x', 1)", "el.setAttribute('style', css)", "el.addEventListener('focus','x')",
  ];
  unsafe.forEach((source, i) => put((i % 2 ? "site/" : "apps/steward/ui/") + "new-" + i + ".js", source));
  put("apps/steward/ui/push-sw.js", "eval(x)");
  const { count, errors } = checkDom(root);
  assert.equal(count, unsafe.length + 2);
  assert.ok(errors.some(e => e.includes("push-sw.js")));
  unsafe.forEach((source, i) => assert.ok(errors.some(e => e.includes("new-" + i + ".js:")), source));
});

test("repository contracts cover links, immutable migration pairs, imports, test names and script roots", t => {
  const { root, put } = fixture(t);
  put("README.md", "[ok](docs/plan/a.md#intro)\n[see][plan]\n[plan]: docs/plan/a.md#intro\n");
  put("docs/plan/a.md", "# Intro\n");
  put("apps/steward/src/schema.ts", "const ids = [{id:'009_web'}, {id:'009_history_relay'}]");
  put("apps/connector/package.json", JSON.stringify({ scripts: { build: "node build.mjs" } }));
  put("apps/connector/build.mjs", "");
  put(".github/workflows/test.yml", "steps:\n  - run: node build.mjs\n    working-directory: apps/connector\n");
  assert.deepEqual(inspectRepo(root).errors, []);
  put("README.md", "[miss](docs/plan/a.md#bad)\n[a](missing.md#h)\n[b]: docs/gone.md#h\n");
  put("docs/adr/0001-foo.md", "Status: Proposed (2020-01-01)");
  put("docs/adr/0001-bar.md", "");
  put("docs/plan/done.md", "状态：已完成");
  put("apps/steward/src/schema.ts", "const ids = [{id:'009_web'}, {id:'009_other'}]");
  put("apps/steward/src/nested/example.ts", "export { x } from '../../ui/model.js'");
  put("packages/protocol/src/index.ts", "import('../../../apps/connector/src/foo.ts')");
  put("apps/connector/package.json", JSON.stringify({ dependencies: { x: "*" } }));
  put("package.json", JSON.stringify({ scripts: { test: "node --test scripts/missing.mjs" } }));
  put(".github/workflows/test.yml", "steps:\n  - run: node scripts/broken.js\n");
  put("apps/steward/shared/review.js", "export const a = 1;");
  const names = ["pr-stage2", "round3", "regressions2", "misc", "auth-misc"];
  for (const name of names) put("apps/steward/test/" + name + ".test.ts", "");
  const { errors, warnings } = inspectRepo(root);
  for (const item of ["missing anchor", "missing.md", "gone.md", "Duplicate ADR", "Migration conflict", "model.js", "foo.ts",
    "dependencies", "missing.mjs", "broken.js", "Review module drift", ...names]) {
    assert.ok(errors.some(e => e.includes(item)), item);
  }
  assert.ok(warnings.some(w => w.includes("Proposed")));
  assert.ok(warnings.some(w => w.includes("archival")));
});
