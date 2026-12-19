// The one place that decides what a held key does in a dialog, a menu or a
// tree row. The lint rule `halv/held-activation-key` sends every other
// Enter/Space key handler here.

type GuardedKeyEvent = {
  key: string;
  repeat: boolean;
  preventDefault: () => void;
};

/**
 * True for the repeat of a held Enter or Space. The key that opened a dialog,
 * or moved the focus to a control, can still be down; only a new press may
 * activate anything. Drops the repeat, so the browser does not click either.
 */
export function ignoreHeldActivation(event: GuardedKeyEvent): boolean {
  if (!event.repeat || (event.key !== "Enter" && event.key !== " ")) {
    return false;
  }
  event.preventDefault();
  return true;
}

type DialogKeyEvent = GuardedKeyEvent & { stopPropagation: () => void };

/**
 * The keys every dialog form shares: Escape closes it, a held Enter or Space
 * does nothing. Returns true when it handled the key. Pair it with a frame
 * that gives the focus back (`AppDialogFrame restoreFocus`).
 */
export function handleDialogKey(event: DialogKeyEvent, onCancel: () => void): boolean {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    onCancel();
    return true;
  }
  return ignoreHeldActivation(event);
}
