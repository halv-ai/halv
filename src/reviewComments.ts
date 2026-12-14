import type { ReviewLine } from "./types";

export const REVIEW_COMMENTS_KEY = "halv.review-comments.v1";
export const MAX_REVIEW_COMMENT_LENGTH = 2_000;
const MAX_COMMENTS = 200;

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;
type Comments = Record<string, string>;

export function turnReviewScope(conversationId: string, turnId: string) {
  return JSON.stringify([conversationId, turnId]);
}

export function isConversationReviewComment(key: string, conversationId: string) {
  return key.startsWith(`[${JSON.stringify(conversationId)},`);
}

export function reviewCommentKey(scope: string, lineId: string) {
  return `${scope}\0${lineId}`;
}

export function reviewLineNumber(line: ReviewLine) {
  return line.kind === "delete" ? line.oldLine : line.newLine;
}

export function reviewFeedback(path: string, line: ReviewLine, text: string) {
  const number = reviewLineNumber(line);
  if (number === undefined || !text.trim()) return [];
  const side = line.kind === "delete" ? "old" : "new";
  return [`- ${path}:${number} (${side}): ${text.trim()}`];
}

export function formatReviewMessage(
  subject: string,
  feedback: string[],
  t: (source: string, values: { subject: string }) => string =
    (source, values) => source.replace("{subject}", () => values.subject),
) {
  return [t("Address this code review feedback for {subject}:", { subject }), "", ...feedback].join("\n");
}

function bounded(entries: [string, string][]): Comments {
  return Object.fromEntries(entries.slice(-MAX_COMMENTS));
}

function restore(storage: Storage | null): Comments {
  try {
    const raw = storage?.getItem(REVIEW_COMMENTS_KEY);
    if (!raw || raw.length > 3_000_000) return {};
    const values: unknown = JSON.parse(raw);
    if (!values || typeof values !== "object" || Array.isArray(values)) return {};
    return bounded(Object.entries(values).filter(
      (entry): entry is [string, string] =>
        entry[0].includes("\0") && typeof entry[1] === "string" && Boolean(entry[1].trim()),
    ).map(([key, value]) => [key, value.slice(0, MAX_REVIEW_COMMENT_LENGTH)]));
  } catch {
    return {};
  }
}

export function createReviewCommentStore(storage: Storage | null) {
  const empty: Comments = {};
  let comments = restore(storage);
  const listeners = new Set<() => void>();

  function commit(next: Comments) {
    comments = next;
    try {
      storage?.setItem(REVIEW_COMMENTS_KEY, JSON.stringify(comments));
    } catch {
      // Keep the current session usable if storage is unavailable.
    }
    for (const listener of listeners) listener();
  }

  return {
    getSnapshot: () => comments,
    getServerSnapshot: () => empty,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(key: string, text: string) {
      if ((comments[key] ?? "") === text) return;
      const entries = Object.entries(comments).filter(([existing]) => existing !== key);
      if (text) entries.push([key, text.slice(0, MAX_REVIEW_COMMENT_LENGTH)]);
      commit(bounded(entries));
    },
    clearSent(sent: Comments) {
      const entries = Object.entries(comments).filter(([key, text]) => sent[key] !== text);
      if (entries.length !== Object.keys(comments).length) commit(Object.fromEntries(entries));
    },
    prune(removed: (key: string) => boolean) {
      const entries = Object.entries(comments).filter(([key]) => !removed(key));
      if (entries.length !== Object.keys(comments).length) commit(Object.fromEntries(entries));
    },
  };
}

function browserStorage() {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export const reviewCommentStore = createReviewCommentStore(browserStorage());
