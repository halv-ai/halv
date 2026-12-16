import { mentionPathsInText } from "./draftStash.ts";
import type { StoredMessage } from "./types";

export type PromptHistoryEntry = {
  text: string;
  /** Project paths of the file mentions in the text. */
  mentions: string[];
};

export type PromptRecall = { index: number; text: string };

/** The messages the user sent, oldest first. Repeats in a row count once. */
export function promptHistory(
  messages: readonly Pick<StoredMessage, "role" | "content" | "mentions">[],
): PromptHistoryEntry[] {
  const entries: PromptHistoryEntry[] = [];
  for (const { role, content, mentions } of messages) {
    const text = content.trim();
    if (role !== "user" || !text || entries[entries.length - 1]?.text === text) continue;
    // The local copy of a message that was just sent has no mentions field.
    entries.push({ text, mentions: mentions ?? mentionPathsInText(text) });
  }
  return entries;
}

/**
 * The next text for an arrow key in the composer. "null" leaves the key to the
 * text field. Only an empty draft or a recalled text can change, so a key press
 * never replaces text that the user wrote.
 */
export function stepPromptRecall(
  entries: readonly PromptHistoryEntry[],
  recall: PromptRecall | null,
  draft: string,
  direction: "older" | "newer",
): { recall: PromptRecall | null; entry: PromptHistoryEntry } | null {
  let index: number;
  if (draft === "") {
    if (direction === "newer") return null;
    index = entries.length - 1;
  } else {
    if (recall?.text !== draft) return null;
    // A rewind or another conversation can move the text.
    const current =
      entries[recall.index]?.text === draft
        ? recall.index
        : entries.map(({ text }) => text).lastIndexOf(draft);
    if (current < 0) return null;
    index = current + (direction === "older" ? -1 : 1);
    if (index === entries.length) {
      return { recall: null, entry: { text: "", mentions: [] } };
    }
  }
  const entry = entries[index];
  return entry ? { recall: { index, text: entry.text }, entry } : null;
}
