// Root font size of the app (#128 audit T1). Every rem and type token
// scales from it, so ⌘+ and ⌘− scale the whole UI.

export const UI_FONT_SIZE_STORAGE_KEY = "halv.uiFontSize";
// The one default. A profile without a saved size uses it.
export const DEFAULT_UI_FONT_SIZE = 14;
export const MIN_UI_FONT_SIZE = 13;
export const MAX_UI_FONT_SIZE = 20;

type SizeStorage = Pick<Storage, "getItem" | "setItem">;
type SizeRoot = { style: { fontSize: string } };

function clampUiFontSize(value: number) {
  return Math.min(MAX_UI_FONT_SIZE, Math.max(MIN_UI_FONT_SIZE, value));
}

function defaultStorage(): SizeStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// A missing or empty value is "no choice", not 0. `Number(null)` is 0,
// which was clamped to the minimum, so the default never applied.
export function readUiFontSize(storage: SizeStorage | null = defaultStorage()) {
  try {
    const stored = storage?.getItem(UI_FONT_SIZE_STORAGE_KEY) ?? null;
    if (stored === null || stored.trim() === "") return DEFAULT_UI_FONT_SIZE;
    const value = Number(stored);
    return Number.isFinite(value) ? clampUiFontSize(value) : DEFAULT_UI_FONT_SIZE;
  } catch {
    return DEFAULT_UI_FONT_SIZE;
  }
}

// Only a user change saves the size. Startup applies it without saving,
// so a profile without a choice follows the default.
export function applyUiFontSize(
  value: number,
  {
    persist = true,
    root = document.documentElement,
    storage = defaultStorage(),
  }: { persist?: boolean; root?: SizeRoot; storage?: SizeStorage | null } = {},
) {
  const next = clampUiFontSize(value);
  root.style.fontSize = `${next}px`;
  if (!persist) return next;
  try {
    storage?.setItem(UI_FONT_SIZE_STORAGE_KEY, String(next));
  } catch {
    // UI scaling still applies for this session when storage is unavailable.
  }
  return next;
}
