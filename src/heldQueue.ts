import type { QueuedMessage } from "./types.ts";

/** The queued messages of one conversation as the JSON text that storage keeps. */
export function serializeHeldQueue(items: readonly QueuedMessage[]) {
  return JSON.stringify(items);
}

function isQueuedMessage(value: unknown, conversationId: string): value is QueuedMessage {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    typeof item.text === "string" &&
    item.conversationId === conversationId &&
    (item.attachments === undefined || Array.isArray(item.attachments))
  );
}

/**
 * The messages a saved held queue holds. Text that is damaged, or an item that
 * belongs to another conversation, gives no messages instead of an error.
 */
export function parseHeldQueue(conversationId: string, raw: string): QueuedMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is QueuedMessage => isQueuedMessage(item, conversationId));
}

/**
 * The queue text to save for each conversation that needs one. A queue is
 * saved only while its conversation is held, so a queue that is sending is not.
 */
export function heldQueuesToSave(
  queued: readonly QueuedMessage[],
  heldConversationIds: ReadonlySet<string>,
) {
  const byConversation = new Map<string, string>();
  for (const conversationId of heldConversationIds) {
    const items = queued.filter((item) => item.conversationId === conversationId);
    if (items.length > 0) byConversation.set(conversationId, serializeHeldQueue(items));
  }
  return byConversation;
}
