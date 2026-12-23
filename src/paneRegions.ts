// F6 focus navigation between the regions of the window (#283, flag
// paneKeyboardNav). A region is an element with data-pane-region. F6 moves
// focus to the next visible region in PANE_REGION_ORDER, Shift+F6 to the
// previous one, and each region gives focus back to the element that last
// had it.

export const PANE_REGION_ORDER = [
  "sidebar",
  "tabs",
  "main",
  "terminal",
  "composer",
  "side",
] as const;

export type PaneRegionKind = (typeof PANE_REGION_ORDER)[number];

export const PANE_REGION_SELECTOR = "[data-pane-region]";

export function isPaneRegionKind(value: string | null | undefined): value is PaneRegionKind {
  return (PANE_REGION_ORDER as readonly string[]).includes(value ?? "");
}

/** Regions in cycle order: by kind, then in document order within a kind. */
export function orderPaneRegions<T>(regions: readonly T[], kindOf: (region: T) => PaneRegionKind) {
  return regions
    .map((region, index) => ({ region, index, rank: PANE_REGION_ORDER.indexOf(kindOf(region)) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ region }) => region);
}

/**
 * The index of the region that takes focus. Outside every region, the
 * cycle starts at the first region, or at the last one going back.
 */
export function nextPaneRegionIndex(count: number, current: number, offset: 1 | -1) {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return offset > 0 ? 0 : count - 1;
  return (current + offset + count) % count;
}

const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(",");

// The element that a region focuses when it has no remembered focus.
const DEFAULT_TARGETS: Record<PaneRegionKind, string | null> = {
  sidebar: '[role="treeitem"][tabindex="0"], [aria-current="page"], [aria-current="true"]',
  tabs: '[role="tab"][aria-selected="true"]',
  main: ".xterm-helper-textarea",
  terminal: ".xterm-helper-textarea",
  composer: "textarea",
  side: null,
};

function hiddenByAncestor(element: Element) {
  return element.closest("[inert]") !== null || element.closest('[aria-hidden="true"]') !== null;
}

function hasBox(element: Element) {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(element);
  return style.visibility !== "hidden" && style.display !== "none";
}

export function isPaneRegionVisible(region: HTMLElement) {
  return !hiddenByAncestor(region) && hasBox(region);
}

function regionKind(region: Element): PaneRegionKind | null {
  const kind = region.getAttribute("data-pane-region");
  return isPaneRegionKind(kind) ? kind : null;
}

/** The visible regions under the root, in cycle order. */
export function visiblePaneRegions(root: ParentNode = document) {
  const regions = Array.from(root.querySelectorAll<HTMLElement>(PANE_REGION_SELECTOR)).filter(
    (region) => regionKind(region) !== null && isPaneRegionVisible(region),
  );
  return orderPaneRegions(regions, (region) => regionKind(region)!);
}

/** The innermost region of the element, among the given regions. */
export function paneRegionOf(element: Element | null, regions: readonly HTMLElement[]) {
  let current = element?.closest<HTMLElement>(PANE_REGION_SELECTOR) ?? null;
  while (current) {
    if (regions.includes(current)) return current;
    current = current.parentElement?.closest<HTMLElement>(PANE_REGION_SELECTOR) ?? null;
  }
  return null;
}

/** An element that focus can go back to: shown, enabled and in this region. */
function canTakeFocus(element: HTMLElement, region: HTMLElement) {
  if (!element.isConnected || !region.contains(element)) return false;
  if (element.closest(PANE_REGION_SELECTOR) !== region && element !== region) return false;
  if (hiddenByAncestor(element)) return false;
  if ((element as HTMLButtonElement).disabled) return false;
  // xterm keeps its helper textarea at 0 or 1 pixel, so a terminal counts
  // as shown when its screen is.
  const box = element.classList.contains("xterm-helper-textarea")
    ? element.closest(".xterm")
    : element;
  return box !== null && hasBox(box);
}

export function createPaneFocusMemory() {
  const lastFocus = new WeakMap<HTMLElement, HTMLElement>();
  return {
    /** Records the element that took focus as the last focus of its region.
     *  The keys pressed inside a frame do not reach the window, so F6 could not
     *  leave a frame that gets focus back. A frame clears the record instead. */
    remember(target: EventTarget | null) {
      if (!(target instanceof HTMLElement)) return;
      const region = target.closest<HTMLElement>(PANE_REGION_SELECTOR);
      if (!region || target === region) return;
      if (target.tagName === "IFRAME") lastFocus.delete(region);
      else lastFocus.set(region, target);
    },
    /** The element that focus goes to when the region takes it. */
    targetFor(region: HTMLElement): HTMLElement {
      const remembered = lastFocus.get(region);
      if (remembered && canTakeFocus(remembered, region)) return remembered;
      const kind = regionKind(region);
      const selector = kind ? DEFAULT_TARGETS[kind] : null;
      if (selector) {
        const preferred = Array.from(region.querySelectorAll<HTMLElement>(selector)).find(
          (element) => canTakeFocus(element, region),
        );
        if (preferred) return preferred;
      }
      // The chat of the main region has no single control to start from, so
      // the region itself takes focus.
      if (kind !== "main") {
        const first = Array.from(region.querySelectorAll<HTMLElement>(FOCUSABLE)).find(
          (element) => canTakeFocus(element, region),
        );
        if (first) return first;
      }
      return region;
    },
  };
}

export type PaneFocusMemory = ReturnType<typeof createPaneFocusMemory>;

/** The accessible name of a region, for the screen reader announcement. */
export function paneRegionLabel(region: HTMLElement) {
  const label = region.getAttribute("aria-label");
  if (label) return label;
  const labelledBy = region.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
      .filter(Boolean)
      .join(" ");
    if (text) return text;
  }
  return "";
}

/** Marks the element that shows the focus ring after F6 (focus.css). */
export const PANE_KEYBOARD_FOCUS_ATTRIBUTE = "data-pane-keyboard-focus";

/** Marks a region whose tabindex came from focusPaneRegion. */
const PANE_TABINDEX_ATTRIBUTE = "data-pane-region-tabindex";

/** Takes back the tabindex that focusPaneRegion gave to regions, so
 *  turning the feature off leaves no focus stop behind (#1932). */
export function clearPaneRegionTabIndexes(root: ParentNode = document) {
  for (const region of root.querySelectorAll(`[${PANE_TABINDEX_ATTRIBUTE}]`)) {
    region.removeAttribute("tabindex");
    region.removeAttribute(PANE_TABINDEX_ATTRIBUTE);
  }
}

/**
 * Moves focus to the next or previous visible region. Returns the region
 * that took focus, or null when the window has no visible region.
 */
export function focusPaneRegion(
  memory: PaneFocusMemory,
  offset: 1 | -1,
  root: ParentNode = document,
  active: Element | null = document.activeElement,
) {
  const regions = visiblePaneRegions(root);
  const current = paneRegionOf(active, regions);
  const index = nextPaneRegionIndex(
    regions.length,
    current ? regions.indexOf(current) : -1,
    offset,
  );
  if (index < 0) return null;
  const region = regions[index];
  const target = memory.targetFor(region);
  if (target === region && !region.hasAttribute("tabindex")) {
    region.tabIndex = -1;
    region.setAttribute(PANE_TABINDEX_ATTRIBUTE, "");
  }
  target.focus({ preventScroll: false });
  return region;
}
