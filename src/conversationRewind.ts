import type { ImageAttachment } from "./types";

// Rewind (#1027): a user turn goes back into the composer and the turns from
// it onward are shown as discarded. Nothing is deleted until the next send,
// which removes those messages from Halv's view of the conversation, the same
// way Edit does. Project files and the agent's own history on disk are never
// touched. Undo restores the draft that was in the composer before.
export type ConversationRewind = {
  conversationId: string;
  messageId: string;
  restoreDraft: string;
  restoreAttachments: ImageAttachment[];
  restoreReferenceIds?: string[];
};

export type ConversationRewinds = ReadonlyMap<string, ConversationRewind>;

type RewindMessage = { id: string; role: string; streaming?: boolean };

export function canRewindMessage(message: RewindMessage): boolean {
  return message.role === "user" && !message.streaming;
}

// The rewind of the conversation, while its anchor is still in the thread.
export function activeRewind(
  rewinds: ConversationRewinds,
  conversationId: string | null,
  messages: readonly Pick<RewindMessage, "id">[],
): ConversationRewind | null {
  if (!conversationId) return null;
  const rewind = rewinds.get(conversationId);
  if (!rewind) return null;
  return messages.some((message) => message.id === rewind.messageId)
    ? rewind
    : null;
}

// A second rewind in the same conversation moves the anchor but keeps the
// draft from before the first one, so Undo always goes back to it.
export function startRewind(
  rewinds: ConversationRewinds,
  next: ConversationRewind,
): ConversationRewinds {
  const current = rewinds.get(next.conversationId);
  const updated = new Map(rewinds);
  updated.set(
    next.conversationId,
    current
      ? {
          ...next,
          restoreDraft: current.restoreDraft,
          restoreAttachments: current.restoreAttachments,
          restoreReferenceIds: current.restoreReferenceIds,
        }
      : next,
  );
  return updated;
}

export function endRewind(
  rewinds: ConversationRewinds,
  conversationId: string,
): ConversationRewinds {
  if (!rewinds.has(conversationId)) return rewinds;
  const updated = new Map(rewinds);
  updated.delete(conversationId);
  return updated;
}

// How many messages leave the conversation when the rewound draft is sent:
// the anchor and every message after it.
export function rewindDiscardedCount(
  messages: readonly Pick<RewindMessage, "id">[],
  anchorId: string | null,
): number {
  if (!anchorId) return 0;
  const index = messages.findIndex((message) => message.id === anchorId);
  return index < 0 ? 0 : messages.length - index;
}
