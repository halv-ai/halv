/**
 * Stashed composer drafts (#833): text the user set aside to write something
 * else, kept per conversation in local storage. Nothing here reaches the
 * agent, and sending, queueing and steering never read it.
 */

export const DRAFT_STASH_LIMIT = 20;

const STORAGE_KEY = "halv.composer.draftStash.v1";

export type StashedDraft = {
  id: string;
  text: string;
  /** Project paths of the file mentions in the text. */
  mentions: string[];
  referenceIds?: string[];
  /** Milliseconds since the epoch. */
  stashedAt: number;
};

type StashStorage = Pick<Storage, "getItem" | "setItem">;

type StashMap = Record<string, StashedDraft[]>;

/**
 * The stash a composer reads. A conversation with sent messages has its own.
 * A new conversation, or a draft row that clearing its text deletes, uses
 * the stash of its project, so a stash that empties the composer does not
 * lose its list with the row.
 */
export function draftStashScope(input: {
  conversationId: string | null;
  draftOnly: boolean;
  projectId: number | null;
}) {
  if (input.conversationId && !input.draftOnly) {
    return `conversation:${input.conversationId}`;
  }
  return `new:${input.projectId ?? "none"}`;
}

/** The conversation whose composer shows the references of a scope. */
export type ReferenceOwner = {
  id: string | null;
  /** Undefined while the conversation is not loaded. */
  draftOnly: boolean | undefined;
  scope: string;
};

export function sameReferenceOwner(a: ReferenceOwner, b: ReferenceOwner) {
  return a.id === b.id && a.draftOnly === b.draftOnly && a.scope === b.scope;
}

/** The first message changes the scope of a draft. References added after Send stay in its composer. */
export function referencesAfterFirstMessage(
  references: Map<string, string[]>,
  previous: ReferenceOwner,
  current: ReferenceOwner,
) {
  const kept = references.get(previous.scope);
  if (!kept || previous.id !== current.id || previous.draftOnly !== true || current.draftOnly !== false) {
    return references;
  }
  const next = new Map(references).set(current.scope, kept);
  next.delete(previous.scope);
  return next;
}

/** The paths of the `@{path}` file mentions in a text, in order, once each. */
export function mentionPathsInText(text: string) {
  const paths: string[] = [];
  for (const match of text.matchAll(/@\{([^{}\n]+)\}/gu)) {
    const path = match[1];
    if (path && !paths.includes(path)) paths.push(path);
  }
  return paths;
}

function isStashedDraft(value: unknown): value is StashedDraft {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    typeof item.text === "string" &&
    typeof item.stashedAt === "number" &&
    (item.referenceIds === undefined || (Array.isArray(item.referenceIds) &&
      item.referenceIds.every((id) => typeof id === "string"))) &&
    Array.isArray(item.mentions) &&
    item.mentions.every((path) => typeof path === "string")
  );
}

function readMap(storage: StashStorage | null): StashMap {
  if (!storage) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}");
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const map: StashMap = {};
  for (const [scope, list] of Object.entries(parsed as Record<string, unknown>)) {
    if (Array.isArray(list)) map[scope] = list.filter(isStashedDraft);
  }
  return map;
}

export function readDraftStash(storage: StashStorage | null, scope: string) {
  return readMap(storage)[scope] ?? [];
}

/** Writes one scope's list. An empty list removes the scope. */
export function writeDraftStash(
  storage: StashStorage | null,
  scope: string,
  list: readonly StashedDraft[],
) {
  if (!storage) return;
  const map = readMap(storage);
  if (list.length === 0) delete map[scope];
  else map[scope] = [...list];
  storage.setItem(STORAGE_KEY, JSON.stringify(map));
}

export type StashAddResult =
  | { ok: true; list: StashedDraft[] }
  | { ok: false; reason: "empty" | "full"; list: StashedDraft[] };

/**
 * Puts a draft at the top of the list. A full list refuses it: the caller
 * keeps the draft and says why, and no older draft is dropped.
 */
export function addStashedDraft(
  list: readonly StashedDraft[],
  draft: StashedDraft,
): StashAddResult {
  if (!draft.text.trim()) return { ok: false, reason: "empty", list: [...list] };
  if (list.length >= DRAFT_STASH_LIMIT) {
    return { ok: false, reason: "full", list: [...list] };
  }
  return { ok: true, list: [draft, ...list] };
}

export function removeStashedDraft(list: readonly StashedDraft[], id: string) {
  return list.filter((item) => item.id !== id);
}

export function browserDraftStashStorage(): StashStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
