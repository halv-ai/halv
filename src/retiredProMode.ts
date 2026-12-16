// The "Pro mode" toggle is gone: each tab has its own kind (ADR 0007). Its
// saved value still decides two start values, so that an update changes
// nothing for a viewer that had the toggle on or off:
//
// - the tools of a new text conversation, until the app saves the access of
//   new conversations for the first time;
// - the terminal app, until the viewer chooses one (agentTerminalApp.ts).
//
// Halv never writes or removes the old key. An older version reads it as
// before.

export const RETIRED_PRO_MODE_STORAGE_KEY = "halv.agent-session-pro-mode";
export const RETIRED_PRO_MODE_APPLIED_STORAGE_KEY =
  "halv.agent-session-pro-mode-applied";

type ReadStorage = Pick<Storage, "getItem">;
type WriteStorage = Pick<Storage, "setItem">;

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Null when the viewer never used the toggle. It was on then. */
export function readRetiredProMode(
  storage: ReadStorage | null = browserStorage(),
): boolean | null {
  try {
    const stored = storage?.getItem(RETIRED_PRO_MODE_STORAGE_KEY) ?? null;
    return stored === null ? null : stored === "true";
  } catch {
    return null;
  }
}

/**
 * True when a new text conversation starts with tools. The toggle decided
 * this before, and the saved preference had no effect on a new draft. So
 * the preference counts only after `settleNewConversationTools`.
 */
export function newConversationTools(
  saved: boolean | null | undefined,
  storage: ReadStorage | null = browserStorage(),
): boolean {
  try {
    if (storage?.getItem(RETIRED_PRO_MODE_APPLIED_STORAGE_KEY) === "true") {
      return saved ?? true;
    }
  } catch {
    return saved ?? true;
  }
  return readRetiredProMode(storage) ?? true;
}

/** The saved preference now holds the access of new conversations. */
export function settleNewConversationTools(
  storage: WriteStorage | null = browserStorage(),
) {
  try {
    storage?.setItem(RETIRED_PRO_MODE_APPLIED_STORAGE_KEY, "true");
  } catch {
    // Storage can be unavailable in private or restricted webviews.
  }
}
