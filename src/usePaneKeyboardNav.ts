import { useCallback, useEffect, useRef, useState } from "react";
import {
  PANE_KEYBOARD_FOCUS_ATTRIBUTE,
  clearPaneRegionTabIndexes,
  createPaneFocusMemory,
  focusPaneRegion,
  paneRegionLabel,
} from "./paneRegions";
import {
  shortcutForAction,
  shortcutMatchesEvent,
  type KeyboardShortcutOverrides,
} from "./shortcuts";

type PaneKeyboardNavOptions = {
  enabled: boolean;
  overrides: KeyboardShortcutOverrides;
  /** A dialog, the palette or the shortcuts panel owns the keyboard. */
  suspended: boolean;
  /** The command palette is open. A palette command waits for it to close. */
  paletteOpen: boolean;
};

/**
 * F6 / Shift+F6 between the regions of the window (#283). Returns the
 * announcement for the live region and the function that the palette
 * commands call.
 */
export function usePaneKeyboardNav({
  enabled,
  overrides,
  suspended,
  paletteOpen,
}: PaneKeyboardNavOptions) {
  const memoryRef = useRef(createPaneFocusMemory());
  const [announcement, setAnnouncement] = useState("");
  const announceTimer = useRef<number | null>(null);
  // The element that shows the focus ring after F6. WebKit hides
  // :focus-visible on script focus when a click gave the last focus, so this
  // mark draws the ring. xterm draws no ring, so its region takes the mark.
  const markedElement = useRef<HTMLElement | null>(null);
  const clearMark = useCallback(() => {
    markedElement.current?.removeAttribute(PANE_KEYBOARD_FOCUS_ATTRIBUTE);
    markedElement.current = null;
  }, []);
  const mark = useCallback((element: HTMLElement) => {
    clearMark();
    element.setAttribute(PANE_KEYBOARD_FOCUS_ATTRIBUTE, "");
    markedElement.current = element;
  }, [clearMark]);

  const focusRegion = useCallback((offset: 1 | -1) => {
    const region = focusPaneRegion(memoryRef.current, offset);
    clearMark();
    if (!region) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement) mark(active.closest(".xterm") ? region : active);
    // Clear first, so the same name twice in a row is read again.
    setAnnouncement("");
    if (announceTimer.current !== null) window.clearTimeout(announceTimer.current);
    const label = paneRegionLabel(region);
    announceTimer.current = window.setTimeout(() => {
      announceTimer.current = null;
      setAnnouncement(label);
    }, 50);
  }, [clearMark, mark]);

  // A command from the palette runs once the palette has closed and given
  // focus back, so the cycle starts from where the person was.
  const pendingOffset = useRef<1 | -1 | null>(null);
  const [request, setRequest] = useState(0);
  const requestFocusRegion = useCallback((offset: 1 | -1) => {
    pendingOffset.current = offset;
    setRequest((current) => current + 1);
  }, []);
  useEffect(() => {
    if (paletteOpen || pendingOffset.current === null) return;
    const frame = window.requestAnimationFrame(() => {
      const offset = pendingOffset.current;
      pendingOffset.current = null;
      if (offset !== null) focusRegion(offset);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusRegion, paletteOpen, request]);

  useEffect(() => {
    if (!enabled) return;
    const memory = memoryRef.current;
    const onFocusIn = (event: FocusEvent) => {
      memory.remember(event.target);
      const marked = markedElement.current;
      const target = event.target;
      if (!marked || !(target instanceof HTMLElement)) return;
      const inTerminal = target.closest(".xterm") !== null;
      if (inTerminal && marked.contains(target)) return;
      // The mark follows script focus, such as an arrow key in the tree. A
      // terminal takes the mark from F6 only.
      if (inTerminal) clearMark();
      else mark(target);
    };
    // A click in a frame fires no focusin here. The window loses focus to it.
    const onWindowBlur = () => memory.remember(document.activeElement);
    document.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("pointerdown", clearMark, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("pointerdown", clearMark, true);
      clearMark();
      clearPaneRegionTabIndexes();
    };
  }, [clearMark, enabled, mark]);

  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        suspended ||
        document.querySelector('[aria-modal="true"]') !== null ||
        (event.target instanceof Element && event.target.closest('[role="dialog"]'))
      ) {
        return;
      }
      const matches = (id: string) =>
        shortcutMatchesEvent(event, shortcutForAction(id, overrides));
      const offset = matches("workspace.focus_previous_region")
        ? -1
        : matches("workspace.focus_next_region")
          ? 1
          : null;
      if (offset === null) return;
      // Capture before xterm, like the other app chords: the key moves focus
      // and never becomes terminal input.
      event.preventDefault();
      event.stopImmediatePropagation();
      focusRegion(offset);
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, focusRegion, overrides, suspended]);

  useEffect(
    () => () => {
      if (announceTimer.current !== null) window.clearTimeout(announceTimer.current);
    },
    [],
  );

  return { announcement: enabled ? announcement : "", requestFocusRegion };
}
