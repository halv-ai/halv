import { memo, useSyncExternalStore } from "react";
import { useT } from "../i18n/runtime";
import {
  MAX_REVIEW_COMMENT_LENGTH, MAX_REVIEW_COMMENTS, reviewCommentStore, reviewLineNumber,
} from "../reviewComments";
import type { ReviewLine } from "../types";

export function ReviewCommentEditor({
  line, comment, onComment, split, autoFocus = true,
}: {
  line: ReviewLine;
  comment: string;
  onComment: (text: string) => void;
  split?: boolean;
  /** Focus the editor when it mounts. Off when a selected line only scrolls back into view. */
  autoFocus?: boolean;
}) {
  const t = useT();
  // A full store refuses a new draft. Say so instead of losing the text.
  const full = useSyncExternalStore(
    reviewCommentStore.subscribe,
    reviewCommentStore.isFull,
    () => false,
  );
  return (
    <div className={split ? "diff-split-comment" : undefined}>
      <textarea
        aria-label={t("Review comment for line {line}", { line: reviewLineNumber(line) ?? "" })}
        autoFocus={autoFocus}
        className="diff-line-comment"
        maxLength={MAX_REVIEW_COMMENT_LENGTH}
        onChange={(event) => onComment(event.target.value)}
        placeholder={t("Leave feedback for this line…")}
        value={comment}
      />
      {full && !comment ? (
        <p className="mx-2 mb-2 text-xs text-warning" role="status">
          {t("You have {count} draft comments, the most Halv keeps. Send or delete some to add another.", { count: MAX_REVIEW_COMMENTS })}
        </p>
      ) : null}
      {comment ? (
        <button className="diff-rail-button diff-rail-button-small mx-2 mb-2" onClick={() => onComment("")} type="button">
          {t("Delete comment")}
        </button>
      ) : null}
    </div>
  );
}

export function DiffReviewLine({
  line, selected, comment, onToggle, onComment, autoFocusEditor = true,
}: {
  line: ReviewLine;
  selected: boolean;
  comment: string;
  onToggle: () => void;
  onComment: (text: string) => void;
  autoFocusEditor?: boolean;
}) {
  return (
    <div className={`diff-line diff-line-${line.kind}`}>
      <button
        aria-expanded={line.kind === "meta" ? undefined : selected}
        className="focus-inset"
        disabled={line.kind === "meta"}
        onClick={onToggle}
        type="button"
      >
        <span>{line.oldLine ?? ""}</span>
        <span>{line.newLine ?? ""}</span>
        <span>{lineMarker(line)}</span>
        <code><LineContent line={line} /><ReviewCommentIndicator comment={comment} /></code>
      </button>
      {selected ? <ReviewCommentEditor autoFocus={autoFocusEditor} line={line} comment={comment} onComment={onComment} /> : null}
    </div>
  );
}

/**
 * A diff line whose callbacks take its key, so a list can pass the same two
 * functions to every line and only the line that changed renders again.
 */
export const KeyedDiffReviewLine = memo(function KeyedDiffReviewLine({
  commentKey, line, selected, comment, onToggle, onComment, autoFocusEditor,
}: {
  autoFocusEditor?: boolean;
  commentKey: string;
  line: ReviewLine;
  selected: boolean;
  comment: string;
  onToggle: (key: string) => void;
  onComment: (key: string, text: string) => void;
}) {
  return (
    <DiffReviewLine
      autoFocusEditor={autoFocusEditor}
      comment={comment}
      line={line}
      onComment={(text) => onComment(commentKey, text)}
      onToggle={() => onToggle(commentKey)}
      selected={selected}
    />
  );
});

export function ReviewCommentIndicator({ comment }: { comment: string }) {
  const t = useT();
  return comment.trim() ? <span className="ml-2 text-accent" title={t("Pending review comment")}>●<span className="sr-only"> {t("Pending review comment")}</span></span> : null;
}

export function lineMarker(line: ReviewLine) {
  return line.kind === "add" ? "+" : line.kind === "delete" ? "−" : "";
}

export function LineContent({ line }: { line: ReviewLine }) {
  if (!line.segments) return line.text;
  return line.segments.map((segment, index) =>
    segment.changed ? (
      <mark key={`${index}:${segment.text}`}>{segment.text}</mark>
    ) : (
      <span key={`${index}:${segment.text}`}>{segment.text}</span>
    ),
  );
}
