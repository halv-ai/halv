import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { ignoreHeldActivation } from "../keyboardGuards";
import { createPortal } from "react-dom";
import type { AgentPaneGlyph } from "../agentPaneStatus.ts";
import { useT } from "../i18n/runtime";
import type { PlusMenuItem } from "../workspaceTabs.ts";
import {
  dropBeforeKey,
  dropIndicatorEdge,
  dropTargetAt,
  fitWorkspaceTabs,
  hoverCardDelay,
  isDragDistance,
  naturalTabWidth,
  NO_TAB_FIT,
  sameTabFit,
  TAB_DROP_VERTICAL_SLACK_PX,
  TAB_MIN_WIDTH_PX,
  type DropSide,
  type TabFit,
  type TabSpan,
} from "../workspaceTabStrip.ts";
import { AgentGlyph } from "./AgentGlyph";
import { AgentStateGlyph } from "./AgentStateGlyph";
import { WorkspaceTabHoverCard } from "./WorkspaceTabHoverCard";
import {
  WorkspaceTabContextMenu,
  type WorkspaceTabMenuAction,
  type WorkspaceTabMenuShortcuts,
} from "./WorkspaceTabContextMenu";

// The tab strip of one workspace (ADR 0010). It sits in the app header row.
// Each tab is one open conversation. The draft tab is the new task that
// the user composes. A tab shows its title, then one slot at its end for
// the status glyph; the close button takes that slot on hover and on
// focus (issue #128, direction A). A shell tab (stage S5b) is a tab too,
// with its terminal icon. A double click renames a tab.
//
// Stage S7 copies Orca's gestures. A press activates its tab on release. A
// press that moves 12 px is a drag: the tabs stay in place, a bar shows
// where the tab goes, and the drop moves it. A right click opens the tab
// menu. A double click, the menu or Cmd+R renames. A pointer that rests on
// a tab for 500 ms opens its hover card; the next tab then shows its card
// at once.
//
// A tab is at least 132 px wide, so its title stays readable. When the
// tabs do not fit, the last ones go into the "› N more" menu. The active
// tab always stays in the strip.

export type WorkspaceStripTab = {
  key: string;
  title: string;
  /** The agent kind for an agent conversation, "chat" for a chat
   *  conversation, null for a terminal without an agent. */
  identity: string | null;
  /** The state glyph, with Orca's vocabulary. */
  glyph: AgentPaneGlyph | null;
  /** An unread finished turn. The title is bold until the user views it. */
  unread?: boolean;
  closing: boolean;
  /** A tab without a running process of its own. Only a hint for tests. */
  live: boolean;
  /** A double click, the tab menu or Cmd+R renames the tab: the title of
   *  a shell tab, or the conversation of a conversation tab. */
  renamable?: boolean;
  /** The tab has a terminal panel, so the tab menu can split its pane. */
  splittable?: boolean;
  /** The program line of the hover card: the agent, "Chat", or the shell. */
  program?: string;
  /** The running panes of the tab, for the hover card. */
  paneCount?: number;
};

type WorkspaceTabStripProps = {
  workspaceLabel: string;
  tabs: WorkspaceStripTab[];
  /** The tab that the body shows. Null while the draft tab shows. */
  activeKey: string | null;
  /** The draft tab ("New task") shows. */
  draft: boolean;
  /** The title of the draft tab. "New task" by default. */
  draftTitle?: string;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  onCloseDraft: () => void;
  plusItems: PlusMenuItem[];
  agentLabel: (agentKind: string) => string;
  onPlusAgent: (agentKind: string) => void;
  /** "Text conversation": the composer for a chat conversation (ADR 0020). */
  onPlusTextConversation: () => void;
  onPlusAgentSettings: () => void;
  /** An agent whose active account must sign in again: open that sign-in. */
  onPlusAgentSignIn?: (agentKind: string) => void;
  onPlusNewTerminal?: () => void;
  /** A new title for a tab. For a shell tab, an empty title restores the
   *  default. The strip calls it only when the title changed. */
  onRename?: (key: string, title: string) => void;
  /** Cmd+R: the tab whose title the user edits now. The nonce repeats a
   *  request for the same tab. */
  renameRequest?: { key: string; nonce: number } | null;
  /** An action of the tab menu. The strip handles "rename" itself. */
  onTabMenu?: (key: string, action: Exclude<WorkspaceTabMenuAction, "rename">) => void;
  menuShortcuts?: WorkspaceTabMenuShortcuts;
  onPlusReopen?: () => void;
  /** A drop moves the tab before `beforeKey`, or to the end for null. */
  onMove?: (key: string, beforeKey: string | null) => void;
  /** The controls at the right end of the strip, for example the Run
   *  button (Orca's Quick Commands, right of the tabs). */
  trailing?: ReactNode;
};

/** One press on a tab: a click, or a drag after 12 px. */
type TabPress = { dragging: boolean; cleanup: () => void };

type OverflowFocus = {
  source: Element;
  /** A menu item whose tab is coming back into the strip. */
  returningKey?: string;
};

type TabDrag = {
  key: string;
  title: string;
  icon: ReactNode;
  /** The ghost box at the start of the drag. Moves write its style. */
  box: { left: number; top: number; width: number; height: number };
  indicator: { key: string; side: DropSide } | null;
};

/** The key of the tab whose box holds the element, also its close button. */
function tabKeyAt(target: EventTarget | null) {
  if (!(target instanceof Element)) return null;
  const tab = target.closest(".workspace-tab-item")?.querySelector("[data-workspace-tab-key]");
  return tab?.getAttribute("data-workspace-tab-key") ?? null;
}

function stopMiddleButton(event: { button: number; preventDefault: () => void }) {
  if (event.button === 1) event.preventDefault();
}

export function WorkspaceTabStrip({
  workspaceLabel,
  tabs,
  activeKey,
  draft,
  draftTitle,
  onActivate,
  onClose,
  onCloseDraft,
  plusItems,
  agentLabel,
  onPlusAgent,
  onPlusTextConversation,
  onPlusAgentSettings,
  onPlusAgentSignIn,
  onPlusNewTerminal,
  onRename,
  onMove,
  renameRequest = null,
  onTabMenu,
  menuShortcuts = NO_MENU_SHORTCUTS,
  onPlusReopen,
  trailing = null,
}: WorkspaceTabStripProps) {
  const t = useT();
  const tabRowRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const overflowFocusRef = useRef<OverflowFocus | null>(null);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const draftKey = "draft";
  const draftLabel = draftTitle ?? t("New task");
  const selectedKey = draft && !activeKey ? draftKey : activeKey;
  const [fit, setFit] = useState<TabFit>(NO_TAB_FIT);
  const hiddenKeys = new Set(fit.hidden);
  const [drag, setDrag] = useState<TabDrag | null>(null);
  const pressRef = useRef<TabPress | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const tabKeys = tabs.map((tab) => tab.key);
  const tabKeysRef = useRef(tabKeys);
  tabKeysRef.current = tabKeys;
  const [menu, setMenu] = useState<{ key: string; x: number; y: number } | null>(null);
  const [hover, setHover] = useState<{
    key: string;
    anchor: { left: number; bottom: number };
  } | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const hoverClosedAtRef = useRef<number | null>(null);
  // A press on a tab hides its card until the pointer leaves the tab
  // (Orca's tooltip rule), so a click never leaves a card behind.
  const hoverPressedKeyRef = useRef<string | null>(null);
  // The tab under the pointer. In WebKit, :hover does not follow a drag: it
  // stays on the first tab, and the tab where the drag ends does not get it
  // until the pointer leaves that tab and comes back.
  const [pointedKey, setPointedKey] = useState<string | null>(null);

  const closeHover = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setHover((current) => {
      if (current) hoverClosedAtRef.current = performance.now();
      return null;
    });
  }, []);

  function onTabPointerEnter(key: string, element: HTMLElement) {
    if (drag || menu || renamingKey === key || hoverPressedKeyRef.current === key) return;
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    const open = () => {
      hoverTimerRef.current = null;
      if (!element.isConnected) return;
      const box = element.getBoundingClientRect();
      setHover({ key, anchor: { left: box.left, bottom: box.bottom } });
    };
    const delay = hoverCardDelay(hoverClosedAtRef.current, performance.now());
    if (delay === 0) open();
    else hoverTimerRef.current = window.setTimeout(open, delay);
  }

  function onTabPointerLeave(key: string) {
    if (hoverPressedKeyRef.current === key) hoverPressedKeyRef.current = null;
    closeHover();
  }

  // A drag, the tab menu, a rename and a window blur hide the card.
  useEffect(() => {
    if (drag || menu || renamingKey) closeHover();
  }, [closeHover, drag, menu, renamingKey]);
  useEffect(() => {
    window.addEventListener("blur", closeHover);
    return () => {
      window.removeEventListener("blur", closeHover);
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
    };
  }, [closeHover]);

  // Cmd+R renames the tab that the request names.
  useEffect(() => {
    if (!renameRequest) return;
    const tab = tabs.find((item) => item.key === renameRequest.key);
    if (tab?.renamable && onRename && !tab.closing) setRenamingKey(tab.key);
    // Only a new request starts a rename.
  }, [renameRequest?.key, renameRequest?.nonce]);

  function focusTab(key: string) {
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-workspace-tab-key="${CSS.escape(key)}"]`)
      ?.focus();
  }

  function onMenuAction(key: string, action: WorkspaceTabMenuAction) {
    setMenu(null);
    if (action === "rename") setRenamingKey(key);
    else onTabMenu?.(key, action);
  }

  // The fit reads the strip after each render: the full width of each tab,
  // and the room that the strip has for the tabs and the "more" button. A
  // drag holds the strip still. A resize and a font load measure again.
  const measureFit = useCallback(() => {
    const strip = tabRowRef.current;
    const list = scrollRef.current;
    if (!strip || !list || pressRef.current?.dragging) return;
    const entries = [...list.querySelectorAll<HTMLElement>("[data-workspace-tab-key]")].map(
      (node) => {
        const width = node.getBoundingClientRect().width;
        const title = node.querySelector<HTMLElement>(".workspace-tab-title");
        // A tab in the menu has no size from the strip: its box is its
        // full width.
        // The widths are fractional: clientWidth and scrollWidth round,
        // and a title short by a fraction of a pixel still ends with an
        // ellipsis. A range measures the laid-out text, clip or not.
        const natural =
          node.dataset.overflow !== undefined || !title
            ? width
            : naturalTabWidth({
                tabWidth: width,
                titleClientWidth: title.getBoundingClientRect().width,
                titleScrollWidth: textWidth(title),
              });
        return {
          key: node.dataset.workspaceTabKey ?? "",
          natural,
        };
      },
    );
    const styles = window.getComputedStyle(strip);
    const gap = Number.parseFloat(styles.columnGap) || 0;
    let others = 0;
    for (const child of strip.children) {
      if (child === list || child === moreRef.current) continue;
      const position = window.getComputedStyle(child).position;
      if (position !== "static" && position !== "relative") continue;
      others += child.getBoundingClientRect().width + gap;
    }
    const listGap = Number.parseFloat(window.getComputedStyle(list).columnGap) || 0;
    const more = moreRef.current;
    const moreWidth = (mode: "full" | "compact") =>
      (more?.querySelector(`[data-more-measure="${mode}"]`)?.getBoundingClientRect().width ?? 0) +
      gap - listGap;
    const fullMoreWidth = moreWidth("full");
    const compactMoreWidth = moreWidth("compact");
    const canOverflow = entries.length > 1;
    const rowBase = (entries.length ? TAB_MIN_WIDTH_PX : 0) + others + (canOverflow ? gap : 0);
    // Reserve the widest label for Run. On a narrower row, CSS caps the
    // live button at the space left over, even before the tab fit commits.
    const rowWidths = {
      "--tab-row-base": rowBase,
      "--tab-more-compact": compactMoreWidth + listGap - gap,
      "--tab-row-floor": rowBase + (canOverflow ? Math.max(fullMoreWidth, compactMoreWidth) + listGap - gap : 0),
    };
    for (const [name, width] of Object.entries(rowWidths)) {
      const value = `${width}px`;
      if (strip.style.getPropertyValue(name) !== value) strip.style.setProperty(name, value);
    }
    const next = fitWorkspaceTabs({
      tabs: entries,
      activeKey: selectedKey,
      // Keep the fractional width. Rounding up can clip the last tab.
      available: strip.getBoundingClientRect().width - others,
      gap: listGap,
      moreWidth: moreWidth("full"),
      compactMoreWidth,
    });

    // Capture focus before the commit hides the tab or removes the menu item.
    const source = document.activeElement;
    const tabKey = tabKeyAt(source);
    const entryKey = source?.closest<HTMLElement>("[data-more-tab-key]")?.dataset.moreTabKey;
    overflowFocusRef.current = null;
    if (source && more?.contains(source)) {
      if (entryKey && !next.hidden.includes(entryKey)) {
        overflowFocusRef.current = { source, returningKey: entryKey };
      } else if (source.matches("[data-workspace-tab-more]") && next.hidden.length === 0) {
        overflowFocusRef.current = { source };
      }
    } else if (source && list.contains(source) && tabKey && next.hidden.includes(tabKey)) {
      overflowFocusRef.current = { source };
    }
    setFit((current) => (sameTabFit(current, next) ? current : next));
  }, [selectedKey]);

  useLayoutEffect(() => {
    const handoff = overflowFocusRef.current;
    overflowFocusRef.current = null;
    if (!handoff) return;
    const { source, returningKey } = handoff;
    const lost = returningKey
      ? !source.isConnected
      : source.matches("[data-workspace-tab-more]")
        ? source.matches(":disabled")
        : source.closest("[data-overflow]") !== null;
    // Do not steal focus if the source is still visible or focus moved elsewhere.
    if (!lost || (document.activeElement !== source && document.activeElement !== document.body)) return;

    const visibleTab = (key: string) => scrollRef.current?.querySelector<HTMLElement>(
      `[data-workspace-tab-key="${CSS.escape(key)}"]:not([data-overflow])`,
    );
    const focus = (node: HTMLElement | null | undefined, preventScroll = true) => {
      node?.focus({ preventScroll });
      return node != null && document.activeElement === node;
    };
    const more = moreRef.current;
    if (returningKey && (
      focus(visibleTab(returningKey)) || focus(more?.querySelector('[role="menuitem"]'), false)
    )) return;
    if (focus(more?.querySelector("[data-workspace-tab-more]:not(:disabled)"))) return;
    if (selectedKey !== null) focus(visibleTab(selectedKey));
  }, [fit, selectedKey]);

  useLayoutEffect(() => {
    measureFit();
  });

  useEffect(() => {
    const strip = tabRowRef.current;
    if (!strip) return undefined;
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) measureFit();
    });
    if (typeof ResizeObserver === "undefined") {
      return () => {
        cancelled = true;
      };
    }
    const observer = new ResizeObserver(() => measureFit());
    observer.observe(strip);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [measureFit]);

  // A press that is still down when the strip unmounts drops its listeners.
  useEffect(() => () => pressRef.current?.cleanup(), []);

  function tabSpans(): TabSpan[] {
    const strip = scrollRef.current;
    if (!strip) return [];
    return [...strip.querySelectorAll<HTMLElement>("[data-workspace-tab-key]")]
      .filter(
        (node) =>
          node.dataset.workspaceTabKey !== draftKey && node.dataset.overflow === undefined,
      )
      .map((node) => {
        const box = node.getBoundingClientRect();
        return { key: node.dataset.workspaceTabKey ?? "", left: box.left, right: box.right };
      });
  }

  // Orca's press: the tab activates on release. A press that moves 12 px
  // becomes a drag, and its release drops the tab instead.
  function onTabPointerDown(
    event: ReactPointerEvent<HTMLElement>,
    tab: { key: string; title: string; icon: ReactNode; draggable: boolean },
    activate: () => void,
  ) {
    if (event.button !== 0) return;
    pressRef.current?.cleanup();
    const startX = event.clientX;
    const startY = event.clientY;
    const tabBox = event.currentTarget.getBoundingClientRect();
    let dragging = false;
    let target: { key: string; side: DropSide } | null = null;
    const previousCursor = document.body.style.cursor;
    const previousSelect = document.body.style.userSelect;
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("blur", cleanup);
      window.removeEventListener("keydown", escape, true);
      if (dragging) {
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousSelect;
        setDrag(null);
      }
      if (pressRef.current === press) pressRef.current = null;
    };
    const move = (moveEvent: PointerEvent) => {
      if (!dragging) {
        if (!tab.draggable || !onMove) return;
        if (!isDragDistance(moveEvent.clientX - startX, moveEvent.clientY - startY)) return;
        dragging = true;
        press.dragging = true;
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
        setDrag({
          key: tab.key,
          title: tab.title,
          icon: tab.icon,
          box: { left: tabBox.left, top: tabBox.top, width: tabBox.width, height: tabBox.height },
          indicator: null,
        });
      }
      const ghost = ghostRef.current;
      if (ghost) {
        ghost.style.left = `${tabBox.left + moveEvent.clientX - startX}px`;
        ghost.style.top = `${tabBox.top + moveEvent.clientY - startY}px`;
      }
      const stripBox = scrollRef.current?.getBoundingClientRect();
      const inside =
        stripBox !== undefined &&
        moveEvent.clientY >= stripBox.top - TAB_DROP_VERTICAL_SLACK_PX &&
        moveEvent.clientY <= stripBox.bottom + TAB_DROP_VERTICAL_SLACK_PX;
      const spans = inside ? tabSpans() : [];
      target = dropTargetAt(spans, tab.key, moveEvent.clientX);
      // A hidden neighbor can be the move destination, but cannot draw a bar.
      const indicator = dropIndicatorEdge(spans.map((span) => span.key), target);
      setDrag((current) =>
        current &&
        (current.indicator?.key !== indicator?.key || current.indicator?.side !== indicator?.side)
          ? { ...current, indicator }
          : current,
      );
    };
    const up = (upEvent: PointerEvent) => {
      const wasDrag = dragging;
      const dropped = target;
      cleanup();
      if (wasDrag) {
        const beforeKey = dropBeforeKey(tabKeysRef.current, tab.key, dropped);
        if (beforeKey !== undefined) onMove?.(tab.key, beforeKey);
        return;
      }
      if (!isDragDistance(upEvent.clientX - startX, upEvent.clientY - startY)) activate();
    };
    const escape = (keyEvent: KeyboardEvent) => {
      if (!dragging || keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      cleanup();
    };
    const press: TabPress = { dragging: false, cleanup };
    pressRef.current = press;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("blur", cleanup);
    window.addEventListener("keydown", escape, true);
  }

  const orderedKeys = [...tabKeys, ...(draft ? [draftKey] : [])].filter(
    (key) => !hiddenKeys.has(key),
  );

  function moveFocus(fromKey: string, offset: -1 | 1) {
    const index = orderedKeys.indexOf(fromKey);
    const next = orderedKeys[(index + offset + orderedKeys.length) % orderedKeys.length];
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-workspace-tab-key="${CSS.escape(next)}"]`)
      ?.focus();
  }

  function onTabKeyDown(event: ReactKeyboardEvent<HTMLElement>, key: string) {
    if (event.nativeEvent.isComposing) return;
    if (ignoreHeldActivation(event)) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      moveFocus(key, event.key === "ArrowLeft" ? -1 : 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (key !== draftKey) onActivate(key);
    } else if (event.key === "Delete") {
      event.preventDefault();
      if (key === draftKey) onCloseDraft();
      else onClose(key);
    }
  }

  const closeHint = menuShortcuts.close;
  const closeTitle = (title: string) => {
    const label = t("Close tab {title}", { title });
    return closeHint ? `${label} · ${closeHint}` : label;
  };
  const tabStyle = (key: string) => {
    const basis = fit.basis?.[key];
    if (basis === undefined) return undefined;
    const max = fit.max?.[key];
    return {
      flex: `1 1 ${basis}px`,
      // A squeezed tab in a very narrow window goes under its floor.
      ...(basis < TAB_MIN_WIDTH_PX ? { minWidth: basis } : {}),
      ...(max === undefined ? {} : { "--tab-fit-max": `${max}px` }),
    } as CSSProperties;
  };
  const hiddenTabs = [
    ...tabs.filter((tab) => hiddenKeys.has(tab.key)),
    ...(draft && hiddenKeys.has(draftKey)
      ? [{ key: draftKey, title: draftLabel, identity: null, glyph: null, closing: false }]
      : []),
  ];

  const tabRow = (
    <div className="workspace-tab-strip-main" ref={tabRowRef}>
      <div
        aria-label={t("Tabs in {workspace}", { workspace: workspaceLabel })}
        className="workspace-tab-scroll"
        onPointerLeave={() => setPointedKey(null)}
        onPointerOver={(event) => setPointedKey(tabKeyAt(event.target))}
        ref={scrollRef}
        role="tablist"
      >
        {tabs.map((tab) => {
          const selected = tab.key === selectedKey;
          const ghostIcon = <AgentGlyph kind={tab.identity} size={12} />;
          // Direction A: an agent or chat tab shows no agent icon. Its
          // status glyph stays. A shell tab keeps its terminal icon.
          const icon = tab.identity === null ? ghostIcon : null;
          const renaming = renamingKey === tab.key;
          return (
            <TabItem
              closeLabel={t("Close tab {title}", { title: tab.title })}
              closeTitle={closeTitle(tab.title)}
              closing={tab.closing}
              dragged={drag?.key === tab.key}
              dropSide={drag?.indicator?.key === tab.key ? drag.indicator.side : null}
              glyph={tab.glyph}
              icon={icon}
              kind={tab.identity ?? "terminal"}
              overflow={hiddenKeys.has(tab.key)}
              pointed={pointedKey === tab.key}
              shell={tab.identity === null}
              style={tabStyle(tab.key)}
              unread={tab.unread ?? false}
              key={tab.key}
              live={tab.live}
              onActivate={() => onActivate(tab.key)}
              onClose={() => onClose(tab.key)}
              onKeyDown={(event) => onTabKeyDown(event, tab.key)}
              onHoverStart={(element) => onTabPointerEnter(tab.key, element)}
              onHoverEnd={() => onTabPointerLeave(tab.key)}
              onPress={() => {
                hoverPressedKeyRef.current = tab.key;
                closeHover();
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                if (tab.closing || renaming || !onTabMenu) return;
                pressRef.current?.cleanup();
                setMenu({ key: tab.key, x: event.clientX, y: event.clientY });
              }}
              onPointerDown={(event) =>
                onTabPointerDown(
                  event,
                  {
                    key: tab.key,
                    title: tab.title,
                    icon: ghostIcon,
                    draggable: !tab.closing && !renaming,
                  },
                  () => {
                    if (!tab.closing) onActivate(tab.key);
                  },
                )
              }
              onRename={
                tab.renamable && onRename
                  ? {
                      active: renaming,
                      begin: () => setRenamingKey(tab.key),
                      commit: (title) => {
                        setRenamingKey(null);
                        onRename(tab.key, title);
                      },
                      cancel: () => setRenamingKey(null),
                      label: t("Rename {title}", { title: tab.title }),
                    }
                  : null
              }
              selected={selected}
              tabKey={tab.key}
              title={tab.title}
            />
          );
        })}
        {draft ? (
          <TabItem
            closeLabel={t("Close tab {title}", { title: draftLabel })}
            closeTitle={closeTitle(draftLabel)}
            closing={false}
            draft
            glyph={null}
            icon={<DraftIcon />}
            live={false}
            onActivate={() => undefined}
            onClose={onCloseDraft}
            onContextMenu={(event) => event.preventDefault()}
            onKeyDown={(event) => onTabKeyDown(event, draftKey)}
            onPointerDown={(event) =>
              onTabPointerDown(
                event,
                { key: draftKey, title: draftLabel, icon: <DraftIcon />, draggable: false },
                () => undefined,
              )
            }
            overflow={hiddenKeys.has(draftKey)}
            pointed={pointedKey === draftKey}
            selected={selectedKey === draftKey}
            style={tabStyle(draftKey)}
            tabKey={draftKey}
            title={draftLabel}
          />
        ) : null}
      </div>
      <MoreTabsMenu
        agentLabel={agentLabel}
        containerRef={moreRef}
        maxHiddenCount={tabs.length + Number(draft) - Number(selectedKey !== null)}
        onActivate={(key) => {
          if (key !== draftKey) onActivate(key);
        }}
        tabs={hiddenTabs}
      />
      {hover
        ? (() => {
            const tab = tabs.find((item) => item.key === hover.key);
            if (!tab) return null;
            return (
              <WorkspaceTabHoverCard
                anchor={hover.anchor}
                info={{
                  title: tab.title,
                  identity: tab.identity,
                  program: tab.program ?? "",
                  glyph: tab.glyph,
                  paneCount: tab.paneCount ?? 0,
                }}
              />
            );
          })()
        : null}
      {menu
        ? (() => {
            const index = tabKeys.indexOf(menu.key);
            const tab = tabs[index];
            if (!tab) return null;
            return (
              <WorkspaceTabContextMenu
                canCloseLeft={index > 0}
                canCloseOthers={tabs.length > 1}
                canCloseRight={index < tabs.length - 1}
                onAction={(action) => onMenuAction(tab.key, action)}
                onDismiss={(restoreFocus) => {
                  setMenu(null);
                  if (restoreFocus) focusTab(tab.key);
                }}
                position={{ x: menu.x, y: menu.y }}
                renamable={Boolean(tab.renamable && onRename)}
                shortcuts={menuShortcuts}
                splittable={tab.splittable ?? false}
                title={tab.title}
              />
            );
          })()
        : null}
      {drag
        ? createPortal(
            <div
              aria-hidden
              className="workspace-tab-drag-ghost"
              ref={ghostRef}
              style={{
                left: drag.box.left,
                top: drag.box.top,
                width: drag.box.width,
                height: drag.box.height,
              }}
            >
              {drag.icon}
              <span className="workspace-tab-title">{drag.title}</span>
            </div>,
            document.body,
          )
        : null}
      <PlusMenu
        agentLabel={agentLabel}
        items={plusItems}
        onAgent={onPlusAgent}
        onAgentSettings={onPlusAgentSettings}
        onAgentSignIn={onPlusAgentSignIn}
        onTextConversation={onPlusTextConversation}
        onNewTerminal={onPlusNewTerminal}
        onReopen={onPlusReopen}
      />
    </div>
  );

  return (
    <div
      className="workspace-tab-strip"
      data-tab-dragging={drag ? "true" : undefined}
      data-tab-overflow={fit.hidden.length > 0 ? "true" : undefined}
      data-tab-squeezed={fit.compactMore ? "true" : undefined}
      data-workspace-tab-strip
    >
      {tabRow}
      {trailing ? <div className="workspace-tab-strip-end">{trailing}</div> : null}
    </div>
  );
}

function DraftIcon() {
  return (
    <svg
      aria-hidden
      className="agent-glyph shrink-0 text-content-muted"
      fill="none"
      height={12}
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
      width={12}
    >
      <path d="M4 20h4L19 9l-4-4L4 16v4Z" />
    </svg>
  );
}

const NO_MENU_SHORTCUTS: WorkspaceTabMenuShortcuts = {
  splitRight: null,
  splitDown: null,
  close: null,
  rename: null,
};

type HiddenTab = Pick<WorkspaceStripTab, "key" | "title" | "identity" | "glyph" | "closing">;

// The "› N more" button and its menu (issue #128, direction A). It lists
// the tabs that do not fit in the strip. Its box stays in the strip while
// the menu is empty, so the strip can measure it, but nothing shows.
function MoreTabsMenu({
  tabs,
  agentLabel,
  containerRef,
  maxHiddenCount,
  onActivate,
}: {
  tabs: readonly HiddenTab[];
  agentLabel: (agentKind: string) => string;
  containerRef: { current: HTMLDivElement | null };
  maxHiddenCount: number;
  onActivate: (key: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const empty = tabs.length === 0;

  useEffect(() => {
    if (empty) setOpen(false);
  }, [empty]);

  useEffect(() => {
    if (!open) return undefined;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const closeOnPointer = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnBlur = () => setOpen(false);
    document.addEventListener("pointerdown", closeOnPointer);
    window.addEventListener("blur", closeOnBlur);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointer);
      window.removeEventListener("blur", closeOnBlur);
    };
  }, [containerRef, open]);

  function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    const entries = [
      ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
    ];
    const index = entries.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const offset = event.key === "ArrowDown" ? 1 : -1;
      entries[(index + offset + entries.length) % entries.length]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      entries[event.key === "Home" ? 0 : entries.length - 1]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  }

  const label = t("{count} more tabs", { count: tabs.length });
  const counts = Array.from({ length: maxHiddenCount }, (_, index) => index + 1);
  return (
    <div
      className="workspace-tab-more"
      data-empty={empty ? "true" : undefined}
      ref={containerRef}
    >
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        className="workspace-tab-more-button"
        data-workspace-tab-more
        disabled={empty}
        onClick={() => setOpen((current) => !current)}
        ref={buttonRef}
        tabIndex={empty ? -1 : undefined}
        title={label}
        type="button"
      >
        <span aria-hidden>{"\u203A"}</span>
        <span className="workspace-tab-more-label">{t("{count} more", { count: tabs.length })}</span>
        <span aria-hidden className="workspace-tab-more-count">{tabs.length}</span>
      </button>
      {/* Measure both labels with the button's chrome. Overlay the possible
          counts so a change in the number hidden cannot change the budget. */}
      <div aria-hidden className="pointer-events-none invisible absolute top-0 left-0 size-0 overflow-hidden">
        {(["full", "compact"] as const).map((mode) => (
          <span className="workspace-tab-more-button w-max" data-more-measure={mode} key={mode}>
            <span>{"\u203A"}</span>
            <span className="inline-grid">
              {counts.map((count) => (
                <span className="col-start-1 row-start-1" key={count}>
                  {mode === "full" ? t("{count} more", { count }) : count}
                </span>
              ))}
            </span>
          </span>
        ))}
      </div>
      {open && !empty ? (
        <div
          aria-label={label}
          className="workspace-tab-menu workspace-tab-more-menu"
          onKeyDown={onMenuKeyDown}
          ref={menuRef}
          role="menu"
        >
          {tabs.map((tab) => (
            <button
              className="workspace-tab-menu-item"
              data-more-tab-key={tab.key}
              key={tab.key}
              onClick={() => {
                setOpen(false);
                onActivate(tab.key);
              }}
              role="menuitem"
              title={tab.title}
              type="button"
            >
              {tab.identity === null ? <AgentGlyph kind={null} size={12} /> : null}
              <span className="workspace-tab-menu-label workspace-tab-more-title">{tab.title}</span>
              {tab.closing ? (
                <span aria-hidden className="workspace-tab-spinner conversation-spinner" />
              ) : tab.glyph ? (
                <AgentStateGlyph glyph={tab.glyph} size="sm" />
              ) : null}
              {tab.identity !== null && tab.identity !== "chat" ? (
                <span className="sr-only">{agentLabel(tab.identity)}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The laid-out width of the text of an element, which a clip does not
 *  cut. */
function textWidth(element: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect().width;
}

function TabItem({
  tabKey,
  title,
  kind = null,
  icon,
  glyph,
  unread = false,
  selected,
  closing,
  live,
  draft = false,
  shell = false,
  overflow = false,
  pointed,
  style,
  closeLabel,
  closeTitle,
  onActivate,
  onClose,
  onKeyDown,
  onPointerDown,
  onContextMenu,
  onHoverStart,
  onHoverEnd,
  onPress,
  onRename = null,
  dragged = false,
  dropSide = null,
}: {
  tabKey: string;
  title: string;
  /** The agent kind of the tab ("claude", "codex", "chat"), or "terminal"
   *  for a shell. Direction A shows no agent glyph in a tab (issue #128). */
  kind?: string | null;
  icon: ReactNode;
  glyph: AgentPaneGlyph | null;
  unread?: boolean;
  selected: boolean;
  closing: boolean;
  live: boolean;
  draft?: boolean;
  /** A shell tab keeps its terminal icon. */
  shell?: boolean;
  /** The tab is in the "› N more" menu. It keeps its box for the
   *  measure, but it does not show. */
  overflow?: boolean;
  /** The pointer is on the tab, so the close button shows. */
  pointed: boolean;
  style?: CSSProperties;
  closeLabel: string;
  closeTitle: string;
  onActivate: () => void;
  onClose: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onHoverStart?: (element: HTMLElement) => void;
  onHoverEnd?: () => void;
  /** Any press in the tab, also on its close button. */
  onPress?: () => void;
  dragged?: boolean;
  dropSide?: DropSide | null;
  onRename?: {
    active: boolean;
    begin: () => void;
    commit: (title: string) => void;
    cancel: () => void;
    label: string;
  } | null;
}) {
  return (
    // The close button is beside the tab, not in it. For AXPress on a tab,
    // WebKit clicks the first native button inside the tab.
    <div
      className="workspace-tab-item"
      data-active={selected}
      data-overflow={overflow || undefined}
      data-pointed={pointed || undefined}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        if (!closing && !onRename?.active) onClose();
      }}
      onDoubleClick={() => {
        if (!closing) onRename?.begin();
      }}
      onContextMenu={onContextMenu}
      onMouseDown={stopMiddleButton}
      onPointerDownCapture={() => onPress?.()}
      onPointerEnter={(event) => onHoverStart?.(event.currentTarget)}
      onPointerLeave={() => onHoverEnd?.()}
      onPointerDown={(event) => {
        if (onRename?.active) return;
        onPointerDown(event);
      }}
      role="presentation"
      style={style}
    >
      <div
        aria-busy={closing || undefined}
        aria-hidden={overflow || undefined}
        aria-label={title}
        aria-selected={selected}
        className="workspace-tab"
        data-active={selected}
        data-closing={closing || undefined}
        data-draft={draft || undefined}
        data-overflow={overflow || undefined}
        data-shell={shell || undefined}
        data-tab-kind={kind ?? undefined}
        data-dragged={dragged || undefined}
        data-drop-indicator={dropSide ?? undefined}
        data-live={live || undefined}
        data-unread={unread || undefined}
        data-workspace-tab-key={tabKey}
        onClick={(event) => {
          // A pointer click activates on release (onPointerDown). A click
          // without a pointer, such as from assistive technology, has no
          // detail count.
          if (event.detail === 0 && !closing) onActivate();
        }}
        onKeyDown={onKeyDown}
        role="tab"
        tabIndex={selected && !overflow ? 0 : -1}
        title={title}
      >
        {dropSide ? <span aria-hidden className="workspace-tab-drop" data-side={dropSide} /> : null}
        {icon}
        {onRename?.active ? (
          <TabRenameInput
            label={onRename.label}
            onCancel={onRename.cancel}
            onCommit={onRename.commit}
            title={title}
          />
        ) : (
          <span className="workspace-tab-title">{title}</span>
        )}
        {/* One slot at the end: the status glyph. The close button covers it
            on hover and on focus. */}
        <span className="workspace-tab-end">
          {closing ? (
            <span aria-hidden className="workspace-tab-spinner conversation-spinner" />
          ) : glyph ? (
            <AgentStateGlyph className="workspace-tab-status" glyph={glyph} size="sm" />
          ) : null}
        </span>
      </div>
      <button
        aria-label={closeLabel}
        className="workspace-tab-close"
        disabled={closing}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        onKeyDown={(event) => event.stopPropagation()}
        // The close button never starts a press on its tab.
        onPointerDown={(event) => {
          if (event.button === 0) event.stopPropagation();
        }}
        tabIndex={-1}
        title={closeTitle}
        type="button"
      >
        <svg aria-hidden fill="none" height="10" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 12 12" width="10">
          <path d="m3 3 6 6M9 3 3 9" />
        </svg>
      </button>
    </div>
  );
}

// The inline rename field of a tab. Enter or a blur saves, Escape cancels.
// The tab chords skip it (`data-tab-rename-input`).
function TabRenameInput({
  title,
  label,
  onCommit,
  onCancel,
}: {
  title: string;
  label: string;
  onCommit: (title: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(title);
  const doneRef = useRef(false);
  const finish = (save: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    // An unchanged title is no rename, so a conversation keeps its
    // automatic title and a shell tab keeps its live title.
    if (save && value.trim() !== title.trim()) onCommit(value.trim());
    else onCancel();
  };
  return (
    <input
      aria-label={label}
      autoFocus
      className="workspace-tab-rename"
      data-tab-rename-input="true"
      onBlur={() => finish(true)}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (ignoreHeldActivation(event)) return;
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(false);
        }
      }}
      value={value}
    />
  );
}

function PlusMenu({
  items,
  agentLabel,
  onAgent,
  onTextConversation,
  onAgentSettings,
  onAgentSignIn,
  onNewTerminal,
  onReopen,
}: {
  items: PlusMenuItem[];
  agentLabel: (agentKind: string) => string;
  onAgent: (agentKind: string) => void;
  onTextConversation: () => void;
  onAgentSettings: () => void;
  onAgentSignIn?: (agentKind: string) => void;
  onNewTerminal?: () => void;
  onReopen?: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    menuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')
      ?.focus();
    const closeOnPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnBlur = () => setOpen(false);
    document.addEventListener("pointerdown", closeOnPointer);
    window.addEventListener("blur", closeOnBlur);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointer);
      window.removeEventListener("blur", closeOnBlur);
    };
  }, [open]);

  function choose(action: () => void) {
    setOpen(false);
    action();
  }

  function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    const entries = [
      ...(menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not([disabled])',
      ) ?? []),
    ];
    const index = entries.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const offset = event.key === "ArrowDown" ? 1 : -1;
      entries[(index + offset + entries.length) % entries.length]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  }

  return (
    <div className="workspace-tab-plus" ref={rootRef}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("New tab")}
        className="workspace-tab-plus-button"
        onClick={() => setOpen((current) => !current)}
        ref={buttonRef}
        title={t("New tab")}
        type="button"
      >
        <svg aria-hidden fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 12 12" width="12">
          <path d="M6 2v8M2 6h8" />
        </svg>
      </button>
      {open ? (
        <div
          aria-label={t("New tab")}
          className="workspace-tab-menu"
          onKeyDown={onMenuKeyDown}
          ref={menuRef}
          role="menu"
        >
          {items.map((item, index) => {
            if (item.type === "separator") {
              return <div className="workspace-tab-menu-separator" key={`separator-${index}`} role="separator" />;
            }
            if (item.type === "agent") {
              return (
                <button
                  className="workspace-tab-menu-item"
                  key={`agent-${item.agentKind}`}
                  onClick={() => choose(() => onAgent(item.agentKind))}
                  role="menuitem"
                  type="button"
                >
                  <AgentGlyph kind={item.agentKind} size={12} />
                  <span className="workspace-tab-menu-label">{agentLabel(item.agentKind)}</span>
                  {item.shortcut ? <kbd>{item.shortcut}</kbd> : null}
                </button>
              );
            }
            if (item.type === "agent-sign-in") {
              return (
                <button
                  aria-label={t("{agent}: sign in again", { agent: agentLabel(item.agentKind) })}
                  className="workspace-tab-menu-item"
                  data-agent-sign-in={item.agentKind}
                  disabled={!onAgentSignIn}
                  key={`agent-sign-in-${item.agentKind}`}
                  onClick={() => {
                    if (onAgentSignIn) choose(() => onAgentSignIn(item.agentKind));
                  }}
                  role="menuitem"
                  type="button"
                >
                  <AgentGlyph kind={item.agentKind} size={12} />
                  <span className="workspace-tab-menu-label">{agentLabel(item.agentKind)}</span>
                  <span className="workspace-tab-menu-badge">{t("Sign in again")}</span>
                </button>
              );
            }
            const label =
              item.id === "no-agents"
                ? t("No agents ready")
                : item.id === "text-conversation"
                  ? t("Text conversation")
                  : item.id === "agent-settings"
                    ? t("Agent settings…")
                    : item.id === "new-terminal"
                      ? t("New Terminal")
                      : t("Reopen closed tab");
            const action =
              item.id === "text-conversation"
                ? onTextConversation
                : item.id === "agent-settings"
                  ? onAgentSettings
                  : item.id === "new-terminal"
                    ? (onNewTerminal ?? null)
                    : item.id === "reopen"
                      ? (onReopen ?? null)
                      : null;
            return (
              <button
                className="workspace-tab-menu-item"
                disabled={item.disabled || !action}
                key={item.id}
                onClick={() => {
                  if (action) choose(action);
                }}
                role="menuitem"
                type="button"
              >
                <span className="workspace-tab-menu-label">{label}</span>
                {item.shortcut ? <kbd>{item.shortcut}</kbd> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
