import { useCallback, useEffect, useRef, useState } from "react";
import {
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
  // The region whose terminal took focus from F6. xterm draws no focus ring,
  // so the region shows one until the next click or focus change.
  const markedRegion = useRef<HTMLElement | null>(null);
  const clearMark = useCallback(() => {
    markedRegion.current?.removeAttribute("data-pane-keyboard-focus");
    markedRegion.current = null;
  }, []);

  const focusRegion = useCallback((offset: 1 | -1) => {
    const region = focusPaneRegion(memoryRef.current, offset);
    clearMark();
    if (!region) return;
    const active = document.activeElement;
    if (active instanceof Element && active.closest(".xterm")) {
      region.setAttribute("data-pane-keyboard-focus", "");
      markedRegion.current = region;
    }
    // Clear first, so the same name twice in a row is read again.
    setAnnouncement("");
    if (announceTimer.current !== null) window.clearTimeout(announceTimer.current);
    const label = paneRegionLabel(region);
    announceTimer.current = window.setTimeout(() => {
      announceTimer.current = null;
      setAnnouncement(label);
    }, 50);
  }, [clearMark]);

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
      const marked = markedRegion.current;
      const target = event.target;
      const inMarkedTerminal =
        target instanceof Element && target.closest(".xterm") !== null && marked?.contains(target);
      if (marked && !inMarkedTerminal) clearMark();
    };
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", clearMark, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", clearMark, true);
      clearMark();
      clearPaneRegionTabIndexes();
    };
  }, [clearMark, enabled]);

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
