import type { ReviewLine } from "./types";

export const REVIEW_COMMENTS_KEY = "halv.review-comments.v1";
export const MAX_REVIEW_COMMENT_LENGTH = 2_000;
export const MAX_REVIEW_COMMENTS = 200;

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

/**
 * The comments that have a target, in the order of the targets (file, then
 * line), not in the order they were written. Empty comments are skipped.
 */
export function pendingInTargetOrder<Target>(
  comments: Comments,
  targets: ReadonlyMap<string, Target>,
): [string, string][] {
  const pending: [string, string][] = [];
  for (const key of targets.keys()) {
    const text = comments[key];
    if (text?.trim()) pending.push([key, text]);
  }
  return pending;
}

function sameComments(left: Comments, right: Comments) {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => right[key] === left[key]);
}

function bounded(entries: [string, string][]): Comments {
  return Object.fromEntries(entries.slice(-MAX_REVIEW_COMMENTS));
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

export function createReviewCommentStore(
  storage: Storage | null,
  { writeDelayMs = 0 }: { writeDelayMs?: number } = {},
) {
  const empty: Comments = {};
  let comments = restore(storage);
  const listeners = new Set<() => void>();
  const scopes = new Map<string, { source: Comments; value: Comments }>();
  let writeTimer: ReturnType<typeof setTimeout> | null = null;

  function write() {
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    try {
      storage?.setItem(REVIEW_COMMENTS_KEY, JSON.stringify(comments));
    } catch {
      // Keep the current session usable if storage is unavailable.
    }
  }

  function commit(next: Comments, { typing = false } = {}) {
    comments = next;
    // Typing a comment changes the drafts on every key. Writing the whole
    // JSON each time is slow, so while typing a store with a delay writes at
    // most once per delay: the first change starts the timer, and later keys
    // ride along with it (and a flush writes at once, when the page hides).
    // Every other change (sent, pruned or deleted drafts) writes at once, so
    // a quit right after sending cannot bring sent drafts back.
    if (typing && writeDelayMs > 0) {
      if (writeTimer === null) writeTimer = setTimeout(write, writeDelayMs);
    } else {
      write();
    }
    for (const listener of listeners) listener();
  }

  function scopeSnapshot(scope: string) {
    const cached = scopes.get(scope);
    if (cached?.source === comments) return cached.value;
    const prefix = reviewCommentKey(scope, "");
    const value = Object.fromEntries(
      Object.entries(comments).filter(([key]) => key.startsWith(prefix)),
    );
    // Keep the same object while this scope's drafts are unchanged, so a
    // view of one scope does not render again when another scope changes.
    const next = cached && sameComments(cached.value, value) ? cached.value : value;
    scopes.set(scope, { source: comments, value: next });
    return next;
  }

  return {
    getSnapshot: () => comments,
    getServerSnapshot: () => empty,
    /** The drafts whose key starts with `scope`, as a stable object. */
    getScopeSnapshot: scopeSnapshot,
    hasScope(scope: string) {
      const prefix = reviewCommentKey(scope, "");
      return Object.keys(comments).some((key) => key.startsWith(prefix));
    },
    flush() {
      if (writeTimer !== null) write();
    },
    /** True when no new draft fits; editing an existing draft still works. */
    isFull: () => Object.keys(comments).length >= MAX_REVIEW_COMMENTS,
    /** Forget the cached snapshot of a scope that left the screen. */
    releaseScope(scope: string) {
      scopes.delete(scope);
    },
    /** How many scope snapshots are cached (for tests). */
    cachedScopeCount: () => scopes.size,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /**
     * Set or delete one draft. A new draft is refused (returns false) when
     * the store already holds the maximum, instead of dropping the oldest.
     */
    set(key: string, text: string) {
      if ((comments[key] ?? "") === text) return true;
      if (text && !(key in comments) && Object.keys(comments).length >= MAX_REVIEW_COMMENTS) return false;
      const entries = Object.entries(comments).filter(([existing]) => existing !== key);
      if (text) entries.push([key, text.slice(0, MAX_REVIEW_COMMENT_LENGTH)]);
      commit(Object.fromEntries(entries), { typing: Boolean(text) });
      return true;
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

export const reviewCommentStore = createReviewCommentStore(browserStorage(), {
  writeDelayMs: 300,
});

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => reviewCommentStore.flush());
  window.addEventListener("beforeunload", () => reviewCommentStore.flush());
}

/**
 * Send a review and tell whether the agent got it.
 *
 * A direct or queued send stores the user message before the provider call,
 * so a turn that then fails or is stopped still delivered the review. For
 * those sends `countStored` returns how many user messages of the thread hold
 * this exact review (a count query, not the transcript); a higher count after
 * a failed send means it went out, so the drafts clear and a retry does not
 * send it twice. A steer stores the message only once the agent took it, so
 * its own result is the answer and it passes no count.
 */
export async function deliverTurnReview({
  deliver,
  countStored,
}: {
  deliver: () => Promise<boolean | void | undefined>;
  countStored?: () => Promise<number>;
}): Promise<boolean> {
  const before = countStored ? await countStored().catch(() => null) : null;
  const sent = await deliver().then((result) => result === true, () => false);
  if (sent || before === null || !countStored) return sent;
  const after = await countStored().catch(() => null);
  return after !== null && after > before;
}
