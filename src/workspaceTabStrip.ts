// Pure helpers of the workspace tab strip (ADR 0010, stage S7). They copy
// Orca's gestures: the drag threshold, the insertion bar, and the delays of
// the hover card. The overflow follows issue #128: readable tabs and a
// "› N more" menu. The strip component reads the DOM and calls these.

/** A press that moves this far is a drag. A shorter press is a click. */
export const TAB_DRAG_DISTANCE_PX = 12;
/** The hover card opens after this delay. */
export const TAB_HOVER_DELAY_MS = 500;
/** A card that closed less than this time ago lets the next card open at
 *  once, so the user can slide along the strip. */
export const TAB_HOVER_SKIP_DELAY_MS = 300;
/** A drag that leaves the strip by more than this distance drops nothing. */
export const TAB_DROP_VERTICAL_SLACK_PX = 48;

const OVERFLOW_EPSILON_PX = 1;

// ---------------------------------------------------------------- drag

export function isDragDistance(dx: number, dy: number) {
  return Math.hypot(dx, dy) >= TAB_DRAG_DISTANCE_PX;
}

export type TabSpan = { key: string; left: number; right: number };

export type DropSide = "left" | "right";

/** The tab under the pointer and its half. A pointer before the first tab
 *  or after the last tab counts as that tab. The dragged tab itself is no
 *  target. */
export function dropTargetAt(
  spans: readonly TabSpan[],
  draggedKey: string,
  x: number,
): { key: string; side: DropSide } | null {
  if (spans.length === 0) return null;
  const first = spans[0];
  const last = spans[spans.length - 1];
  const over =
    x < first.left
      ? first
      : x >= last.right
        ? last
        : spans.find((span) => x >= span.left && x < span.right) ??
          // A pointer in the gap between two tabs counts as the next tab.
          spans.find((span) => x < span.left) ??
          last;
  if (over.key === draggedKey) return null;
  const middle = over.left + (over.right - over.left) / 2;
  return { key: over.key, side: x < middle ? "left" : "right" };
}

/** Where the insertion bar shows: the left edge of the tab at the insertion
 *  point, else the right edge of the last tab (Orca). */
export function dropIndicatorEdge(
  keys: readonly string[],
  target: { key: string; side: DropSide } | null,
): { key: string; side: DropSide } | null {
  if (!target) return null;
  const index = keys.indexOf(target.key);
  if (index < 0) return null;
  const insertion = index + (target.side === "right" ? 1 : 0);
  if (insertion < keys.length) return { key: keys[insertion], side: "left" };
  return { key: keys[keys.length - 1], side: "right" };
}

/**
 * The result of a drop: the tab before which the dragged tab goes, null for
 * the end of the strip, or undefined when the order does not change.
 */
export function dropBeforeKey(
  keys: readonly string[],
  draggedKey: string,
  target: { key: string; side: DropSide } | null,
): string | null | undefined {
  if (!target) return undefined;
  const from = keys.indexOf(draggedKey);
  const over = keys.indexOf(target.key);
  if (from < 0 || over < 0) return undefined;
  const insertion = over + (target.side === "right" ? 1 : 0);
  if (insertion === from || insertion === from + 1) return undefined;
  return keys[insertion] ?? null;
}

/** The index for `moveTab`: the position among the other tabs of the
 *  strip. The strip can hide some rows, so the caller passes every key. */
export function moveIndexBefore(
  keys: readonly string[],
  draggedKey: string,
  beforeKey: string | null,
) {
  const others = keys.filter((key) => key !== draggedKey);
  if (beforeKey === null) return others.length;
  const index = others.indexOf(beforeKey);
  return index < 0 ? others.length : index;
}

// ---------------------------------------------------------------- overflow

// Issue #128, direction A: a tab is never narrower than 132 px, so its
// title stays readable. When the tabs do not fit, each tab first shrinks
// to a comfortable width (at most 160 px). The tabs that still do not fit
// go into the "› N more" menu. The active tab always stays in the strip.

/** The narrowest agent or conversation tab. */
export const TAB_MIN_WIDTH_PX = 132;
/** The width that an overflowing strip gives each tab before it hides one. */
export const TAB_COMFORT_WIDTH_PX = 160;
/** The widest tab. A longer title ends with an ellipsis. */
export const TAB_MAX_WIDTH_PX = 240;
/** The narrowest shell tab. A shell title is short, such as "zsh". */
export const SHELL_TAB_MIN_WIDTH_PX = 72;
/** The narrowest active tab in a window too narrow for one whole tab,
 *  such as 375 px: the title then ends with an ellipsis. */
export const TAB_SQUEEZED_MIN_WIDTH_PX = 48;

export type TabFitEntry = {
  key: string;
  /** The width of the tab with its full title, before the clamp. */
  natural: number;
  /** A shell tab keeps its own width. */
  shell?: boolean;
};

export type TabFit = {
  /** The tabs in the "› N more" menu, in strip order. */
  hidden: string[];
  /** Whether the button shows "› N" instead of "› N more". */
  compactMore: boolean;
  /** The flex basis of each shown tab while the strip overflows, else
   *  null: every tab then has its full width. */
  basis: Readonly<Record<string, number>> | null;
  /** The full width of each shown tab while the strip overflows. A tab
   *  grows into free room up to this width, never wider. */
  max: Readonly<Record<string, number>> | null;
};

export const NO_TAB_FIT: TabFit = { hidden: [], compactMore: false, basis: null, max: null };

function tabNaturalWidth(entry: TabFitEntry) {
  const min = entry.shell ? SHELL_TAB_MIN_WIDTH_PX : TAB_MIN_WIDTH_PX;
  return Math.min(TAB_MAX_WIDTH_PX, Math.max(min, Math.ceil(entry.natural)));
}

function tabComfortWidth(entry: TabFitEntry) {
  const natural = tabNaturalWidth(entry);
  return entry.shell ? natural : Math.min(natural, TAB_COMFORT_WIDTH_PX);
}

/**
 * Which tabs show and how wide they are. `available` is the width for the
 * tabs and the "more" button together. The two button widths must be
 * independent of which label is showing. The first tabs show, in order,
 * until the next one does not fit.
 * The active tab then takes the place of the last shown tabs.
 */
export function fitWorkspaceTabs(input: {
  tabs: readonly TabFitEntry[];
  activeKey: string | null;
  available: number;
  gap: number;
  moreWidth: number;
  compactMoreWidth?: number;
}): TabFit {
  const { tabs, activeKey, gap } = input;
  if (tabs.length === 0) return NO_TAB_FIT;
  const full = tabs.reduce(
    (sum, entry, index) => sum + tabNaturalWidth(entry) + (index > 0 ? gap : 0),
    0,
  );
  if (full <= input.available + OVERFLOW_EPSILON_PX) return NO_TAB_FIT;

  const total = (indices: readonly number[]) =>
    indices.reduce((sum, index) => sum + tabComfortWidth(tabs[index]), 0) +
    Math.max(0, indices.length - 1) * gap;
  // Every tab at its comfortable width fits: no tab goes into the menu.
  const all = tabs.map((_, index) => index);
  if (total(all) <= input.available + OVERFLOW_EPSILON_PX) return shownFit(tabs, all);

  const fullRoom = input.available - input.moreWidth - gap;
  const compactWidth = input.compactMoreWidth ?? input.moreWidth;
  // Test the threshold with the full label even when compact is showing.
  // Otherwise gaining room with the compact label can switch it back.
  const compactMore = fullRoom < SHELL_TAB_MIN_WIDTH_PX && compactWidth < input.moreWidth;
  const room = compactMore ? input.available - compactWidth - gap : fullRoom;
  const fits = (indices: readonly number[]) => total(indices) <= room + OVERFLOW_EPSILON_PX;
  const kept: number[] = [];
  for (let index = 0; index < tabs.length; index += 1) {
    if (!fits([...kept, index])) break;
    kept.push(index);
  }
  const activeIndex = activeKey === null ? -1 : tabs.findIndex((entry) => entry.key === activeKey);
  if (activeIndex >= 0 && !kept.includes(activeIndex)) {
    while (kept.length > 0 && !fits([...kept, activeIndex])) kept.pop();
    kept.push(activeIndex);
  }
  const fit = shownFit(tabs, kept, compactMore);
  // A window too narrow for one whole tab: the one shown tab takes the
  // room that there is, under its floor.
  if (kept.length === 1 && !fits(kept) && fit.basis) {
    const key = tabs[kept[0]].key;
    return {
      ...fit,
      basis: { [key]: Math.max(TAB_SQUEEZED_MIN_WIDTH_PX, Math.floor(room)) },
    };
  }
  return fit;
}

/** The fit that shows the tabs at `kept` at their comfortable width, each
 *  free to grow to its full width, and puts the others in the menu. */
function shownFit(tabs: readonly TabFitEntry[], kept: readonly number[], compactMore = false): TabFit {
  const shown = new Set(kept);
  const basis: Record<string, number> = {};
  const max: Record<string, number> = {};
  for (const index of kept) {
    basis[tabs[index].key] = tabComfortWidth(tabs[index]);
    max[tabs[index].key] = tabNaturalWidth(tabs[index]);
  }
  return {
    hidden: tabs.filter((_, index) => !shown.has(index)).map((entry) => entry.key),
    compactMore: compactMore && shown.size < tabs.length,
    basis,
    max,
  };
}

export function sameTabFit(left: TabFit, right: TabFit) {
  if (left.compactMore !== right.compactMore) return false;
  if (left.hidden.length !== right.hidden.length) return false;
  if (left.hidden.some((key, index) => key !== right.hidden[index])) return false;
  if (left.basis === null || right.basis === null) return left.basis === right.basis;
  const keys = Object.keys(left.basis);
  if (keys.length !== Object.keys(right.basis).length) return false;
  return keys.every(
    (key) => left.basis?.[key] === right.basis?.[key] && left.max?.[key] === right.max?.[key],
  );
}

/** The width of a tab with its full title: its box minus the clipped
 *  title, plus the whole title. */
export function naturalTabWidth(box: {
  tabWidth: number;
  titleClientWidth: number;
  titleScrollWidth: number;
}) {
  return box.tabWidth - box.titleClientWidth + box.titleScrollWidth;
}

// ---------------------------------------------------------------- hover card

/** The delay before a hover card opens: none while the strip is warm. */
export function hoverCardDelay(lastClosedAt: number | null, now: number) {
  return lastClosedAt !== null && now - lastClosedAt < TAB_HOVER_SKIP_DELAY_MS
    ? 0
    : TAB_HOVER_DELAY_MS;
}

/** The card sits below the tab, aligned to its left edge, and stays in the
 *  window with an 8 px margin. */
export function hoverCardPosition(
  tab: { left: number; bottom: number },
  card: { width: number },
  viewportWidth: number,
) {
  const margin = 8;
  const left = Math.max(margin, Math.min(tab.left, viewportWidth - card.width - margin));
  return { left, top: tab.bottom };
}
