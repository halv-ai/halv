import { NEW_THREAD, type QueuedMessage } from "./types.ts";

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

type QueueHolds = { held: ReadonlySet<string>; releasing: ReadonlySet<string> };

/**
 * True when storage keeps this message until it is accepted. A message for a
 * new conversation has no row to stay with. The goal queues its own messages
 * again, and a turn review keeps its own draft, so an ordinary queue does not
 * save them: a restart would give them twice.
 */
export function queuedMessageIsSaved(item: QueuedMessage, { held, releasing }: QueueHolds) {
  const id = item.conversationId;
  if (id === null || id === NEW_THREAD) return false;
  return held.has(id) || releasing.has(id) || (item.origin !== "goal" && !item.turnReview);
}

/** The queue text to save for each conversation that has queued messages. */
export function heldQueuesToSave(queued: readonly QueuedMessage[], holds: QueueHolds) {
  const items = new Map<string, QueuedMessage[]>();
  for (const item of queued) {
    if (item.conversationId === null || !queuedMessageIsSaved(item, holds)) continue;
    items.set(item.conversationId, [...items.get(item.conversationId) ?? [], item]);
  }
  return new Map([...items].map(([id, entries]) => [id, serializeHeldQueue(entries)]));
}

/** What the app knows about held queues besides the queue itself. */
export type HeldQueueState = {
  /** Conversations whose queue waits for the user to send again. */
  held: ReadonlySet<string>;
  /**
   * Conversations the user sent again, whose queue is going out message by
   * message. Storage keeps their queue until each message is accepted.
   */
  releasing: ReadonlySet<string>;
  /** The queue text each conversation has in storage, as last scheduled. */
  saved: ReadonlyMap<string, string>;
};

/** One change to make in storage: the queue text, or `null` to delete the row. */
export type HeldQueueWrite = { conversationId: string; queue: string | null; draftRevision?: number };

export type HeldQueueStep = { state: HeldQueueState; writes: HeldQueueWrite[] };

export const emptyHeldQueueState: HeldQueueState = { held: new Set(), releasing: new Set(), saved: new Map() };

/** The storage changes that make storage match `queued`. */
export function syncHeldQueues(
  state: HeldQueueState,
  queued: readonly QueuedMessage[],
): HeldQueueStep {
  const releasing = new Set(
    [...state.releasing].filter((id) => queued.some((item) => item.conversationId === id)),
  );
  const wanted = heldQueuesToSave(queued, { held: state.held, releasing });
  const saved = new Map(state.saved);
  const writes: HeldQueueWrite[] = [];
  for (const [conversationId, queue] of wanted) {
    if (saved.get(conversationId) !== queue) {
      writes.push({ conversationId, queue });
      saved.set(conversationId, queue);
    }
  }
  for (const conversationId of [...saved.keys()]) {
    if (wanted.has(conversationId)) continue;
    writes.push({ conversationId, queue: null });
    saved.delete(conversationId);
  }
  return { state: { held: state.held, releasing, saved }, writes };
}

/** Marks a conversation as held or released, then syncs storage. */
export function setConversationHeld(
  state: HeldQueueState,
  queued: readonly QueuedMessage[],
  conversationId: string,
  held: boolean,
): HeldQueueStep {
  if (state.held.has(conversationId) === held) return { state, writes: [] };
  const next = new Set(state.held);
  const releasing = new Set(state.releasing);
  if (held) {
    next.add(conversationId);
    releasing.delete(conversationId);
  } else {
    next.delete(conversationId);
    releasing.add(conversationId);
  }
  return syncHeldQueues({ held: next, releasing, saved: state.saved }, queued);
}

/** Why the queue below the composer does not move. */
export type QueueWait = "first-failed" | "held" | "route";

export function queueWaitReason({ firstMessageSent, held, routeHeld, running }: {
  firstMessageSent: boolean;
  held: boolean;
  routeHeld: boolean;
  running: boolean;
}): QueueWait | null {
  if (routeHeld && !running) return "route";
  if (!held) return null;
  // A held queue can also wait after the first message is in the history.
  return firstMessageSent || running ? "held" : "first-failed";
}

/**
 * Brings the saved queues back after a restart: held, so nothing sends them
 * until the user sends again. Rows with no usable messages are deleted.
 */
export function restoreHeldQueues(
  state: HeldQueueState,
  queued: readonly QueuedMessage[],
  rows: ReadonlyArray<{ conversationId: string; queue: string }>,
  conversationIds: ReadonlySet<string>,
): HeldQueueStep & { queued: readonly QueuedMessage[] } {
  const restored: QueuedMessage[] = [];
  const held = new Set(state.held);
  const saved = new Map(state.saved);
  const writes: HeldQueueWrite[] = [];
  for (const { conversationId, queue } of rows) {
    const items = conversationIds.has(conversationId) ? parseHeldQueue(conversationId, queue) : [];
    if (items.length === 0) {
      writes.push({ conversationId, queue: null });
      continue;
    }
    restored.push(...items);
    held.add(conversationId);
    saved.set(conversationId, queue);
  }
  if (restored.length === 0) return { state, writes, queued };
  const next = syncHeldQueues({ held, releasing: state.releasing, saved }, [...restored, ...queued]);
  return { state: next.state, writes: [...writes, ...next.writes], queued: [...restored, ...queued] };
}

/** The queue with a failed first message at its head. */
export function withFailedFirst(queued: readonly QueuedMessage[], item: QueuedMessage) {
  return [{ ...item, failedFirstSend: true }, ...queued];
}

/**
 * True when the next message goes to the end of a queue that came back after a
 * restart. The queue is older than that message, unless a first message failed:
 * then the next message replaces or follows it.
 */
export function restoredQueueAppends(items: readonly QueuedMessage[], draftOnly: boolean) {
  if (items.some((item) => item.failedFirstSend)) return false;
  return !draftOnly || items.some((item) => item.failedFirstSend === false);
}

/**
 * The queue after the user sends again while a conversation is held: the new
 * message follows the failed one. Without a failed item, send the new message
 * first. The failed one is no longer failed, so a later message does not go
 * between the two.
 */
export function withMessageAfterFailedFirst(
  queued: readonly QueuedMessage[],
  conversationId: string,
  item: QueuedMessage,
) {
  const index = queued.findIndex(
    (entry) => entry.conversationId === conversationId && entry.failedFirstSend,
  );
  if (index === -1 && !queued.some((entry) => entry.conversationId === conversationId)) return null;
  const next = queued.map((entry) => entry.conversationId === conversationId && entry.failedFirstSend
    ? { ...entry, failedFirstSend: false }
    : entry);
  next.splice(index + 1, 0, item);
  return next;
}

/**
 * The queue after the user sends while a stopped send ends: the new message
 * follows `sentAfterStop`, the messages that the user sent since Stop, and goes
 * before the older queue.
 */
export function withMessageAfterStop(
  queued: readonly QueuedMessage[],
  conversationId: string,
  item: QueuedMessage,
  sentAfterStop: readonly string[],
) {
  const last = Math.max(...queued.map((entry, index) => sentAfterStop.includes(entry.id) ? index : -1));
  if (last >= 0) return [...queued.slice(0, last + 1), item, ...queued.slice(last + 1)];
  return withMessageAfterFailedFirst(queued, conversationId, item) ?? [...queued, item];
}

/** Serialize writes per conversation. Keep failed snapshots for the next sync. */
export function createHeldQueueWriter(
  write: (change: HeldQueueWrite) => Promise<void>,
  read: () => Promise<readonly { conversationId: string; queue: string }[]>,
) {
  const pending = new Map<string, Promise<void>>();
  const failed = new Map<string, HeldQueueWrite>();
  // `submitted` is the text in transfer. It is empty after an edit that changes that text.
  const savingDraft = new Map<string, { edited: boolean; submitted: string; recheck?: () => void }>();

  async function confirm(id: string, submittedId: string) {
    const rows = await read().catch(() => null);
    if (!rows) return undefined;
    const row = rows.find((entry) => entry.conversationId === id);
    if (!row) return false;
    const items = parseHeldQueue(id, row.queue);
    if (!items.length) return undefined;
    return items.some((item) => item.id === submittedId);
  }

  function schedule(change: HeldQueueWrite) {
    const id = change.conversationId;
    failed.delete(id);
    const task = (pending.get(id) ?? Promise.resolve()).then(async () => {
      try {
        await write(change);
      } catch {
        // A newer snapshot supersedes this one. Otherwise retry once now.
        if (pending.get(id) !== task) return;
        try {
          await write(change);
        } catch {
          if (pending.get(id) === task) failed.set(id, change);
        }
      }
    }).finally(() => {
      if (pending.get(id) === task) pending.delete(id);
    });
    pending.set(id, task);
  }
  return {
    savingDraft,
    async transfer(id: string, submittedId: string, items: readonly QueuedMessage[], draftRevision: number | undefined) {
      const queue = serializeHeldQueue(items.filter((item) => item.conversationId === id));
      while (pending.has(id)) await pending.get(id);
      try {
        await write({ conversationId: id, queue, draftRevision });
      } catch {
        // A lost reply can hide a commit. Never replay the transfer or replace an unchecked row.
        let committed = await confirm(id, submittedId);
        while (committed === undefined) {
          const transfer = savingDraft.get(id);
          if (!transfer) return null;
          await new Promise<void>((resolve) => { transfer.recheck = resolve; });
          delete transfer.recheck;
          committed = await confirm(id, submittedId);
        }
        if (!committed) return null;
      }
      failed.delete(id);
      return queue;
    },
    apply(writes: readonly HeldQueueWrite[]) {
      const changes = new Map(failed);
      for (const change of writes) changes.set(change.conversationId, change);
      for (const change of changes.values()) {
        const transfer = savingDraft.get(change.conversationId);
        if (transfer) transfer.recheck?.();
        else schedule(change);
      }
    },
    async flush(id: string) {
      while (pending.has(id)) await pending.get(id);
      return !failed.has(id);
    },
  };
}

/** Keep the same payload and ID when a released message fails or stops. */
export function markFailedHead(queued: QueuedMessage[], item: QueuedMessage) {
  return queued.map((entry) => entry.id === item.id ? { ...entry, failedFirstSend: true } : entry);
}

/**
 * A saved message waits for the transport response. Other messages leave at
 * admission. A refused message leaves the queue only when nobody needs it back:
 * the goal and a turn review keep their own copy.
 */
export function queuedAdmission(
  { durable, keepsRefused }: { durable: boolean; keepsRefused: boolean },
  isCurrent: () => boolean,
  hide: () => void,
  consume: () => void,
  queueId?: string,
  conversationId?: string | null,
) {
  return {
    rejected: false,
    heldQueueId: durable ? queueId : undefined,
    /** The conversation whose queue holds the message. Another one can send it. */
    queueConversationId: durable ? conversationId : undefined,
    durable,
    isCurrent,
    reject() {
      this.rejected = true;
      if (!keepsRefused) consume();
    },
    admit: durable ? hide : consume,
    accept() {
      if (durable) consume();
    },
  };
}
