import assert from "node:assert/strict";
import { test } from "node:test";
import { diffCounts, diffRuns } from "../src/diffRuns.ts";

const DIFF = [
  "diff --git a/src/a.sql b/src/a.sql",
  "--- a/src/a.sql",
  "+++ b/src/a.sql",
  "@@ -1,4 +1,5 @@",
  " select 1;",
  "",
  "--- an old SQL comment",
  "-select 2;",
  "+++ counter;",
  "+select 3;",
  "+select 4;",
  " select 5;",
  "\\ No newline at end of file",
].join("\n");

test("lines of the same kind in a row make one run", () => {
  assert.deepEqual(
    diffRuns(DIFF).map(({ kind, text }) => [kind, text.split("\n").length]),
    [["meta", 3], ["hunk", 1], ["context", 2], ["delete", 2], ["add", 3], ["context", 1], ["meta", 1]],
  );
});

test("the runs keep the whole text", () => {
  for (const text of [DIFF, "", "no hunk\nat all", `${DIFF}\n`]) {
    assert.equal(diffRuns(text).map((run) => run.text).join("\n"), text);
  }
});

test("the counts include changed lines that look like file headers", () => {
  assert.deepEqual(diffCounts(diffRuns(DIFF)), { additions: 3, deletions: 2 });
});

test("a text with no hunk counts nothing", () => {
  assert.deepEqual(
    diffCounts(diffRuns("--- a/logo.png\n+++ b/logo.png\nBinary files differ")),
    { additions: 0, deletions: 0 },
  );
});
