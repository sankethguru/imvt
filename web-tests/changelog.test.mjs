import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseChangelog, inlineMd, itemsHtml } from "../imvt/web/js/changelog.js";

const root = new URL("../CHANGELOG.md", import.meta.url);
const copy = new URL("../imvt/web/CHANGELOG.md", import.meta.url);
const md = readFileSync(root, "utf8");
const version = /__version__ = "([^"]+)"/.exec(readFileSync(new URL("../imvt/__init__.py", import.meta.url), "utf8"))[1];
const cmp = (a, b) => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

test("the packaged copy equals the root changelog", () => {
  assert.equal(readFileSync(copy, "utf8"), md);
});

test("the real changelog parses: every release has items, versions descend, current version is present", () => {
  const rel = parseChangelog(md);
  assert.ok(rel.length >= 8);
  assert.ok(!rel.some((r) => /unreleased/i.test(r.version)));
  for (const r of rel) {
    assert.match(r.version, /^\d+\.\d+\.\d+$/);
    assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
    const n = r.sections.added.length + r.sections.changed.length + r.sections.fixed.length;
    assert.ok(n >= 1, `v${r.version} has no items`);
  }
  for (let i = 1; i < rel.length; i++) assert.ok(cmp(rel[i - 1].version, rel[i].version) > 0, `${rel[i - 1].version} before ${rel[i].version}`);
  assert.equal(rel[0].version, version);
});

test("groups, continuation lines and nested bullets", () => {
  const rel = parseChangelog(`# Changelog
## [Unreleased]
### Added
- ignored
## [1.2.3] - 2030-01-02

### Added
- First **bold**
  continued line
  - nested one
    - nested two
- Second
### Security
- ignored group
### Fixed
- A fix
## [1.0.0] - 2029-01-01
### Changed
- Only a change
`);
  assert.deepEqual(rel.map((r) => r.version), ["1.2.3", "1.0.0"]);
  assert.equal(rel[0].date, "2030-01-02");
  const a = rel[0].sections.added;
  assert.equal(a.length, 2);
  assert.equal(a[0].text, "First **bold** continued line");
  assert.equal(a[0].children[0].text, "nested one");
  assert.equal(a[0].children[0].children[0].text, "nested two");
  assert.equal(rel[0].sections.fixed.length, 1);
  assert.equal(rel[0].sections.changed.length, 0);
  assert.equal(rel[1].sections.changed[0].text, "Only a change");
});

test("inline markdown is escaped and limited to a safe subset", () => {
  assert.equal(inlineMd("a **b** `c<d>` *e*"), "a <strong>b</strong> <code>c&lt;d&gt;</code> <em>e</em>");
  assert.ok(inlineMd("[x](https://example.com/p)").includes('href="https://example.com/p"'));
  assert.ok(!inlineMd("[x](javascript:alert(1))").includes("<a"));
  assert.ok(!inlineMd("<script>alert(1)</script>").includes("<script"));
  assert.equal(itemsHtml([{ text: "a", children: [{ text: "b", children: [] }] }]), "<ul><li>a<ul><li>b</li></ul></li></ul>");
});
