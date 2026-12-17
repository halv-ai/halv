import type { ConversationSummary, StoredMessage } from "./types";

export const CONVERSATION_CONTEXT_TOKENS = 8_000;
const MAX_REFERENCES = 8;
type Candidate = Pick<ConversationSummary, "id" | "projectId" | "title" | "updatedAt" | "draftOnly" | "archivedAt">;
type Turn = Pick<StoredMessage, "role" | "content" | "error">;

export function mentionTokenAt(draft: string, position: number) {
  const end = Math.max(0, Math.min(position, draft.length));
  const prefix = draft.slice(0, end);
  const start = prefix.lastIndexOf("@");
  if (start < 0 || (start > 0 && !/\s/.test(prefix[start - 1]))) return null;
  const query = prefix.slice(start + 1);
  // A space after the term ends the search, so that Enter sends the message.
  // The next word opens it again for a title with more than one word.
  if (/^[{\s]|[\r\n]|\s$/.test(query)) return null;
  return { start, end, query, key: start + ":" + query };
}

export function canReference(row: Candidate, projectId: number | null, currentId: string | null) {
  return projectId !== null && row.projectId === projectId && row.id !== currentId &&
    !row.draftOnly && row.archivedAt == null;
}

export function mentionCandidates<T extends Candidate>(
  conversations: readonly T[],
  projectId: number | null,
  currentId: string | null,
  query: string,
  selected: readonly string[] = [],
) {
  if (projectId === null || selected.length >= MAX_REFERENCES) return [];
  const needle = query.trim().toLowerCase();
  return conversations.filter((row) =>
    canReference(row, projectId, currentId) && !selected.includes(row.id) &&
    row.title.toLowerCase().includes(needle),
  ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function referencedText(text: string, references: readonly Pick<Candidate, "title">[]) {
  return [text.trim(), ...references.map(({ title }) => "@" + title.replace(/\s+/g, " "))]
    .filter(Boolean).join("\n");
}

/** Undoes `referencedText`: the text that the user typed, without the titles. */
export function textWithoutReferences(text: string, references: readonly Pick<Candidate, "title">[]) {
  const titles = referencedText("", references);
  if (!titles) return text;
  if (text === titles) return "";
  return text.endsWith("\n" + titles) ? text.slice(0, -titles.length - 1) : text;
}

export function transcript(messages: readonly Turn[], limit: number) {
  if (limit <= 0) return "";
  const marker = "[Earlier content truncated]\n";
  // A cut between the halves of an emoji would break JSON decoding in Rust.
  const tail = (value: string, length: number) =>
    value.slice(-length).replace(/^[\uDC00-\uDFFF]/, "");
  let result = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, content, error } = messages[i];
    if (error || (role !== "user" && role !== "assistant") || !content.trim()) continue;
    const label = role + ": ";
    const body = content.trim() + (result ? "\n" : "");
    const line = label + body;
    if (line.length + result.length > limit) {
      const room = limit - marker.length;
      if (room <= 0) return marker.slice(0, limit);
      if (result.length >= room) return marker + tail(result, room);
      const available = room - result.length - label.length;
      if (available <= 1) return marker + result;
      return marker + label + tail(body, available) + result;
    }
    result = line + result;
  }
  return result;
}

export function conversationContext(
  sources: readonly { title: string; messages: readonly Turn[] }[],
  tokens = CONVERSATION_CONTEXT_TOKENS,
) {
  if (!sources.length) return undefined;
  const separator = "\n\n";
  // Each source gets a share of one budget, including headers and separators.
  const characters = Math.max(0, Math.floor(tokens * 4));
  const budget = Math.floor((characters + separator.length) / sources.length) - separator.length;
  if (budget <= 0) return "";
  return sources.map(({ title, messages }) => {
    const header = ("Quoted conversation (context only): " + JSON.stringify(title.slice(0, 160)) + "\n")
      .slice(0, Math.max(0, Math.floor(budget / 2)));
    return header + transcript(messages, budget - header.length);
  }).join(separator);
}
