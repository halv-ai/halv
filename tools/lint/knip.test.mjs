import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { addedEntries } from "./baseline-guard.mjs";
import { knipEntries } from "./knip.mjs";
import { diffBaselines } from "./lint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

const issue = (file, findings) => ({ file, owners: [{ name: "@owner" }], exports: [], types: [], files: [], duplicates: [], ...findings });

test("knip findings become baseline entries by file, kind and name", () => {
  const report = { issues: [
    issue("src/a.ts", { exports: [{ name: "b", line: 3, col: 1 }, { name: "a", line: 1, col: 1 }], types: [{ name: "T", line: 9, col: 1 }] }),
    issue("src/gone.ts", { files: [{ name: "src/gone.ts" }] }),
    issue("src/dup.ts", { duplicates: [[{ name: "y", line: 2 }, { name: "x", line: 1 }]] }),
    issue("package.json", { dependencies: [{ name: "left-pad", line: 5, col: 5 }] }),
    issue("src/clean.ts", {}),
  ] };
  assert.deepEqual(knipEntries(report), { version: 1, entries: {
    "package.json": { "knip/dependencies": { "left-pad": 1 } },
    "src/a.ts": { "knip/exports": { a: 1, b: 1 }, "knip/types": { T: 1 } },
    "src/dup.ts": { "knip/duplicates": { "x = y": 1 } },
    "src/gone.ts": { "knip/files": { "src/gone.ts": 1 } },
  } });
});

test("a moved export keeps its entry, and a new unused export is a new entry", () => {
  const before = knipEntries({ issues: [issue("src/a.ts", { exports: [{ name: "a", line: 1, col: 1 }] })] });
  const moved = knipEntries({ issues: [issue("src/a.ts", { exports: [{ name: "a", line: 40, col: 8 }] })] });
  assert.deepEqual(diffBaselines(before, moved), { added: [], fixed: [] });
  const more = knipEntries({ issues: [issue("src/a.ts", { exports: [{ name: "a", line: 1 }, { name: "b", line: 2 }] })] });
  assert.equal(diffBaselines(before, more).added.length, 1);
  assert.equal(addedEntries(before, more).length, 1);
});

test("the knip baseline has the form that the lint baseline guard reads", () => {
  const recorded = JSON.parse(readFileSync(join(here, "knip-baseline.json"), "utf8"));
  assert.deepEqual(addedEntries(recorded, recorded), []);
});

test("CI runs knip and guards its baseline", () => {
  const workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  knip:\n"), workflow.indexOf("\n  lint-baseline:\n"));
  assert.match(job, /run: pnpm knip\n/);
  const guard = workflow.slice(workflow.indexOf("\n  lint-baseline:\n"), workflow.indexOf("\n  validate-release:\n"));
  assert.match(guard, /base\/tools\/lint\/baseline-guard\.mjs base\/tools\/lint\/knip-baseline\.json head\/tools\/lint\/knip-baseline\.json/);
});
