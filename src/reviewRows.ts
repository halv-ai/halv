import { reviewCommentKey } from "./reviewComments.ts";
import type { ReviewHunk, ReviewLine } from "./types.ts";

/** Height of one diff line row (20 px line + 4 px padding). */
export const REVIEW_ROW_HEIGHT = 24;
/** Height of a hunk header row (24 px plus its 1 px border). */
export const REVIEW_HUNK_HEIGHT = 25;
/** Rows kept above and below the visible part of the box, in pixels. */
export const REVIEW_OVERSCAN_PX = 20 * REVIEW_ROW_HEIGHT;

export type ReviewRow =
  | { kind: "hunk"; id: string; header: string }
  | { kind: "line"; key: string; line: ReviewLine };

export type ReviewRange = { start: number; end: number };

/** The hunk headers and lines of one file card, as one flat list of rows. */
export function reviewRows(
  scope: string,
  cardId: string,
  hunks: readonly Pick<ReviewHunk, "id" | "header" | "lines">[],
): ReviewRow[] {
  return hunks.flatMap((hunk): ReviewRow[] => [
    { kind: "hunk", id: hunk.id, header: hunk.header },
    ...hunk.lines.map((line): ReviewRow => ({
      kind: "line",
      key: reviewCommentKey(scope, JSON.stringify([cardId, line.id])),
      line,
    })),
  ]);
}

/**
 * The top of each row and, last, the total height. The selected row also
 * holds its comment editor, `selectedExtra` pixels taller than a line.
 */
export function reviewRowTops(
  rows: readonly ReviewRow[],
  selectedIndex: number,
  selectedExtra: number,
): Float64Array {
  const tops = new Float64Array(rows.length + 1);
  for (let index = 0; index < rows.length; index += 1) {
    const height = rows[index].kind === "hunk" ? REVIEW_HUNK_HEIGHT : REVIEW_ROW_HEIGHT;
    tops[index + 1] = tops[index] + height + (index === selectedIndex ? selectedExtra : 0);
  }
  return tops;
}

/** The rows from `start` up to `end` (excluded) that meet the viewport plus the overscan. */
export function visibleReviewRange(
  tops: Float64Array,
  scrollTop: number,
  viewportHeight: number,
  overscan = REVIEW_OVERSCAN_PX,
): ReviewRange {
  const count = tops.length - 1;
  const from = scrollTop - overscan;
  const to = scrollTop + viewportHeight + overscan;
  // The first row whose bottom is below `from`.
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (tops[middle + 1] > from) high = middle;
    else low = middle + 1;
  }
  const start = low;
  // The first row whose top is at or below `to`.
  high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (tops[middle] >= to) high = middle;
    else low = middle + 1;
  }
  return { start, end: Math.max(start, low) };
}

/** The widest line, in characters (a tab counts as 8). */
export function longestReviewLine(rows: readonly ReviewRow[]) {
  let longest = 0;
  for (const row of rows) {
    if (row.kind !== "line") continue;
    let width = 0;
    for (const character of row.line.text) width += character === "\t" ? 8 : 1;
    longest = Math.max(longest, width);
  }
  return longest;
}
