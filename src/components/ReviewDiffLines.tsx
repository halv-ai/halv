import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  longestReviewLine, REVIEW_ROW_HEIGHT, type ReviewRow, reviewRowTops, visibleReviewRange,
} from "../reviewRows";
import { KeyedDiffReviewLine } from "./DiffReviewLine";

/** The box is `max-h-80`: 20 rem at the 16 px root. */
const REVIEW_BOX_HEIGHT = 320;
/** Line numbers, marker and code padding beside the text, in pixels. */
const REVIEW_GUTTER_PX = 36 + 36 + 18 + 16;

/**
 * The lines of one file card opened for review. Only the rows in and near
 * the scroll box are in the DOM; spacers above and below keep the scroll
 * height. A turn of thousands of lines then adds a few dozen rows to the
 * page instead of thousands, so typing elsewhere does not lay out, layer and
 * garbage-collect all of them.
 */
export function ReviewDiffLines({
  comments,
  footer,
  onComment,
  onToggle,
  rows,
  selectedLine,
}: {
  comments: Readonly<Record<string, string>>;
  /** Shown under the rows, inside the scroll box. */
  footer?: ReactNode;
  onComment: (key: string, text: string) => void;
  onToggle: (key: string) => void;
  rows: readonly ReviewRow[];
  selectedLine: string | null;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [selectedExtra, setSelectedExtra] = useState(0);
  // A newly selected line focuses its editor. A line that only scrolls back
  // into the window mounts its editor again without taking the focus.
  const focusEditorKey = useRef<string | null>(null);
  const toggle = useCallback((key: string) => {
    focusEditorKey.current = key;
    onToggle(key);
  }, [onToggle]);
  const selectedIndex = useMemo(
    () => selectedLine === null ? -1 : rows.findIndex((row) => row.kind === "line" && row.key === selectedLine),
    [rows, selectedLine],
  );
  const tops = useMemo(
    () => reviewRowTops(rows, selectedIndex, selectedExtra),
    [rows, selectedIndex, selectedExtra],
  );
  const [view, setView] = useState({ top: 0, height: REVIEW_BOX_HEIGHT });
  const range = useMemo(
    () => visibleReviewRange(tops, view.top, view.height),
    [tops, view],
  );
  // At least the box, so short lines still tint, hover and head the hunk to
  // its edge; wider when the longest line needs it. The rows' code text is
  // `--type-label`, so the wrapper uses it too and `ch` matches their glyphs.
  const minWidth = useMemo(
    () => `max(100%, calc(${longestReviewLine(rows)}ch + ${REVIEW_GUTTER_PX}px))`,
    [rows],
  );

  const syncView = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const next = { top: scroller.scrollTop, height: scroller.clientHeight || REVIEW_BOX_HEIGHT };
    setView((current) => {
      if (current.height === next.height) {
        // Render again only when the window of rows changes.
        const before = visibleReviewRange(tops, current.top, current.height);
        const after = visibleReviewRange(tops, next.top, next.height);
        if (before.start === after.start && before.end === after.end) return current;
      }
      return next;
    });
  }, [tops]);

  useLayoutEffect(syncView, [syncView]);

  // The selected row holds its editor; keep its real height in the offsets.
  useLayoutEffect(() => {
    const row = scrollerRef.current
      ?.querySelector<HTMLElement>('.diff-line > button[aria-expanded="true"]')
      ?.parentElement;
    if (!row) return;
    const measure = () => setSelectedExtra(Math.max(0, row.offsetHeight - REVIEW_ROW_HEIGHT));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [selectedLine, range.start, range.end]);

  useEffect(() => {
    focusEditorKey.current = null;
  });

  const visible = rows.slice(range.start, range.end);
  return (
    <div
      className="max-h-80 overflow-auto bg-code-bg font-mono text-xs"
      data-review-lines=""
      onScroll={syncView}
      ref={scrollerRef}
    >
      <div className="diff-unified-lines" style={{ fontSize: "var(--type-label)", minWidth }}>
        <div aria-hidden="true" style={{ height: tops[range.start] }} />
        {visible.map((row) => row.kind === "hunk" ? (
          <div className="diff-hunk-header" key={row.id}><code>{row.header}</code></div>
        ) : (
          <KeyedDiffReviewLine
            autoFocusEditor={focusEditorKey.current === row.key}
            comment={comments[row.key] ?? ""}
            commentKey={row.key}
            key={row.key}
            line={row.line}
            onComment={onComment}
            onToggle={toggle}
            selected={selectedLine === row.key}
          />
        ))}
        <div aria-hidden="true" style={{ height: tops[rows.length] - tops[range.end] }} />
      </div>
      {footer}
    </div>
  );
}
