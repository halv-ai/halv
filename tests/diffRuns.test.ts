import assert from "node:assert/strict";
import { test } from "node:test";
import { diffCounts, diffRuns, turnDiffCounts } from "../src/diffRuns.ts";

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

const turnCounts = (...lines: string[]) =>
  turnDiffCounts(lines.join("\n"), diffRuns(lines.join("\n")));

test("a turn diff with line comparison has counts", () => {
  assert.deepEqual(turnCounts(...DIFF.split("\n")), { additions: 3, deletions: 2 });
});

test("a changed file of an old turn has no counts: its diff is the whole file two times", () => {
  assert.equal(
    turnCounts("--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,2 @@", "-one", "-two", "+one", "+2"),
    null,
  );
});

test("a new or deleted file of an old turn keeps its counts", () => {
  assert.deepEqual(
    turnCounts("--- /dev/null", "+++ b/a.ts", "@@ -1,0 +1,2 @@", "+one", "+two"),
    { additions: 2, deletions: 0 },
  );
  assert.deepEqual(
    turnCounts("--- a/a.ts", "+++ /dev/null", "@@ -1,1 +1,0 @@", "-one"),
    { additions: 0, deletions: 1 },
  );
});

test("a file with omitted lines has no counts", () => {
  const notice = "Halv omitted a binary or oversized file diff.";
  assert.equal(turnCounts("--- /dev/null", "+++ b/a.bin", "@@ -0,0 +0,0 @@", `+${notice}`), null);
  assert.equal(
    turnCounts("diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", notice),
    null,
  );
  // The same words in a changed line are text of the file.
  assert.deepEqual(
    turnCounts("diff --git a/a.md b/a.md", "--- /dev/null", "+++ b/a.md", "@@ -0,0 +1 @@", `+${notice}`),
    { additions: 1, deletions: 0 },
  );
});
