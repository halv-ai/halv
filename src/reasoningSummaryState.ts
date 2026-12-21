export const REASONING_SUMMARY_STORAGE_KEY = "halv.reasoning-summary-open";

export type ReasoningSummaryStorage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

// A choice the person made wins; with none, the caller's default holds.
export function readReasoningSummaryOpen(
  storage: ReasoningSummaryStorage | null,
  defaultOpen = true,
) {
  if (!storage) {
    return defaultOpen;
  }
  try {
    const stored = storage.getItem(REASONING_SUMMARY_STORAGE_KEY);
    if (stored === "false") return false;
    if (stored === "true") return true;
    return defaultOpen;
  } catch {
    return defaultOpen;
  }
}

export function writeReasoningSummaryOpen(
  storage: ReasoningSummaryStorage | null,
  open: boolean,
) {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(REASONING_SUMMARY_STORAGE_KEY, String(open));
  } catch {
    // Keep the local state when storage is unavailable.
  }
}
