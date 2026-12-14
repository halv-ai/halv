import assert from "node:assert/strict";
import test from "node:test";
import { reviewCommentKey } from "../src/reviewComments.ts";
import {
  longestReviewLine, REVIEW_HUNK_HEIGHT, REVIEW_OVERSCAN_PX, REVIEW_ROW_HEIGHT, reviewRows, reviewRowTops,
  visibleReviewRange,
} from "../src/reviewRows.ts";
import type { ReviewLine } from "../src/types.ts";

function line(id: string, text = id): ReviewLine {
  return { id, kind: "context", oldLine: 1, newLine: 1, text };
}

function hunk(id: string, count: number) {
  return { id, header: `@@ ${id} @@`, lines: Array.from({ length: count }, (_, index) => line(`${id}-${index}`)) };
}

test("review rows flatten each hunk header and its lines with the comment keys", () => {
  const rows = reviewRows("scope", "card", [hunk("a", 2), hunk("b", 1)]);
  assert.deepEqual(rows.map((row) => row.kind === "hunk" ? row.header : row.line.id), [
    "@@ a @@", "a-0", "a-1", "@@ b @@", "b-0",
  ]);
  const first = rows[1];
  assert.equal(first.kind, "line");
  assert.equal(first.kind === "line" && first.key, reviewCommentKey("scope", JSON.stringify(["card", "a-0"])));
});

test("row tops add the selected row's editor height", () => {
  const rows = reviewRows("scope", "card", [hunk("a", 3)]);
  assert.deepEqual([...reviewRowTops(rows, -1, 100)], [
    0, REVIEW_HUNK_HEIGHT, REVIEW_HUNK_HEIGHT + 24, REVIEW_HUNK_HEIGHT + 48, REVIEW_HUNK_HEIGHT + 72,
  ]);
  const tops = reviewRowTops(rows, 2, 100);
  assert.equal(tops[2], REVIEW_HUNK_HEIGHT + REVIEW_ROW_HEIGHT);
  assert.equal(tops[3], REVIEW_HUNK_HEIGHT + 2 * REVIEW_ROW_HEIGHT + 100);
  assert.equal(tops[4], REVIEW_HUNK_HEIGHT + 3 * REVIEW_ROW_HEIGHT + 100);
});

test("a long file keeps only the rows near the scroll box", () => {
  const rows = reviewRows("scope", "card", [hunk("a", 1_500), hunk("b", 1_500)]);
  const tops = reviewRowTops(rows, -1, 0);
  const atTop = visibleReviewRange(tops, 0, 320);
  assert.equal(atTop.start, 0);
  assert.ok(atTop.end - atTop.start < 40, `${atTop.end - atTop.start} rows at the top`);
  assert.ok(tops[atTop.end] >= 320 + REVIEW_OVERSCAN_PX);

  const scrollTop = tops[2_000];
  const middle = visibleReviewRange(tops, scrollTop, 320);
  assert.ok(tops[middle.start] <= scrollTop - REVIEW_OVERSCAN_PX);
  assert.ok(tops[middle.start + 1] > scrollTop - REVIEW_OVERSCAN_PX);
  assert.ok(tops[middle.end] >= scrollTop + 320 + REVIEW_OVERSCAN_PX);
  assert.ok(tops[middle.end - 1] < scrollTop + 320 + REVIEW_OVERSCAN_PX);

  const bottom = visibleReviewRange(tops, tops[rows.length] - 320, 320);
  assert.equal(bottom.end, rows.length);
});

test("the range stays sane for an empty file and a scroll past the end", () => {
  assert.deepEqual(visibleReviewRange(reviewRowTops([], -1, 0), 0, 320), { start: 0, end: 0 });
  const rows = reviewRows("scope", "card", [hunk("a", 5)]);
  const tops = reviewRowTops(rows, -1, 0);
  assert.deepEqual(visibleReviewRange(tops, 0, 320), { start: 0, end: rows.length });
  const past = visibleReviewRange(tops, 10_000, 320);
  assert.ok(past.start <= past.end && past.end === rows.length);
});

test("the widest line counts a tab as 8 columns", () => {
  const rows = reviewRows("scope", "card", [{
    id: "a", header: "@@ a @@", lines: [line("1", "short"), line("2", "\tx"), line("3", "1234567")],
  }]);
  assert.equal(longestReviewLine(rows), 9);
});
