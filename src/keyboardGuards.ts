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

/**
 * True for Tab, with or without Shift. WebKitGTK gives Shift+Tab the name
 * "Unidentified", because GTK has a different symbol for it. React corrects
 * the name for its own handlers. A native listener must use this function.
 */
export function isTabKey(event: Pick<KeyboardEvent, "key" | "code">): boolean {
  return event.key === "Tab" || (event.key === "Unidentified" && event.code === "Tab");
}

const dialogControls =
  ':is(a[href], button, input, select, textarea, summary, [tabindex]):not(:disabled, [hidden], [type="hidden"], [tabindex="-1"])';

export function wrapDialogTab(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "preventDefault">,
  container: HTMLElement,
): boolean {
  if (event.key !== "Tab") return false;
  const { activeElement, defaultView } = container.ownerDocument;
  const controls = Array.from(container.querySelectorAll<HTMLElement>(dialogControls)).filter(
    (control) =>
      !control.closest('[inert], [aria-hidden="true"], details:not([open]) > :not(summary)') &&
      control.getClientRects().length > 0 &&
      defaultView?.getComputedStyle(control).visibility === "visible",
  );
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (!first || (activeElement !== container && activeElement !== (event.shiftKey ? first : last))) {
    return false;
  }
  event.preventDefault();
  (event.shiftKey ? last : first).focus();
  return true;
}

/**
 * Call right after code moves the focus to a control. The Enter or Space that
 * caused the move can still be down, and its repeats would activate that
 * control. Drops them until the key comes up or a new key goes down.
 */
export function ignoreHeldActivationAfterFocusMove(): void {
  const stop = () => {
    document.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("keyup", stop, true);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (ignoreHeldActivation(event)) {
      event.stopPropagation();
    } else if (!event.repeat) {
      stop();
    }
  };
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("keyup", stop, true);
}

type FocusTarget = { disabled?: boolean; focus: () => void };

/** Focuses the first control that is not disabled, else `fallback`. A disabled
 *  button cannot take the focus, which would stay behind the dialog. */
export function focusFirstEnabled(
  controls: ReadonlyArray<FocusTarget | null>,
  fallback: FocusTarget | null,
): void {
  (controls.find((control) => control && !control.disabled) ?? fallback)?.focus();
}

type RestoreTarget = { isConnected: boolean; focus: () => void };

/** Focuses the first candidate that is still in the page and keeps the focus.
 *  The trigger of a dialog can leave the page while the dialog is open, and
 *  focus() on a detached, disabled or hidden node does nothing. */
export function focusFirstLive<T extends RestoreTarget>(
  candidates: ReadonlyArray<T | null | undefined>,
  active: () => unknown,
): T | null {
  for (const candidate of candidates) {
    if (!candidate?.isConnected) continue;
    candidate.focus();
    if (active() === candidate) return candidate;
  }
  return null;
}
