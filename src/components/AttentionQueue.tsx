import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { strongestGlyph } from "../agentPaneStatus.ts";
import {
  attentionFinished,
  dockRows,
  queueDockRowLimit,
  queuePopoverPosition,
  QUEUE_POPOVER_WIDTH_PX,
} from "../attentionQueue.ts";
import { useT } from "../i18n/runtime";
import { handleDialogKey } from "../keyboardGuards";
import { shortAge, shortAgeLabel } from "../shortAge.ts";
import type { AttentionQueueRow } from "../useAttentionQueue.ts";
import { AgentGlyph } from "./AgentGlyph";
import { AgentStateGlyph } from "./AgentStateGlyph";

// The attention queue UI. The "Needs you" section is the first section of
// the expanded sidebar (issue #128, direction A): a normal section, not a
// dock over the tree. A chip in the status bar takes its place while the
// sidebar is collapsed. Both show nothing for an empty queue.

const CLOCK_TICK_MS = 30_000;

type QueueActions = {
  onOpen: (row: AttentionQueueRow) => void;
  onMarkRead: (row: AttentionQueueRow) => void;
  onMarkAllRead: () => void;
};

type QueueProps = QueueActions & {
  rows: readonly AttentionQueueRow[];
};

function useClock(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(interval);
  }, [intervalMs]);
  return now;
}

function useWindowHeight() {
  const [height, setHeight] = useState(() => window.innerHeight);
  useEffect(() => {
    const onResize = () => setHeight(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return height;
}

function rowSummary(row: AttentionQueueRow) {
  return row.detail ?? row.heading;
}

function QueueRow({
  row,
  head,
  now,
  variant,
  onOpen,
  onMarkRead,
}: {
  row: AttentionQueueRow;
  head: boolean;
  now: number;
  variant: "dock" | "popover";
  onOpen: (row: AttentionQueueRow) => void;
  onMarkRead: (row: AttentionQueueRow) => void;
}) {
  const t = useT();
  const finished = attentionFinished(row.kind);
  const age = shortAgeLabel(shortAge(row.enteredAt, now), t);
  // The section shows the question of a waiting agent under its title. The
  // popover shows the state of every row.
  const subline = variant === "popover" ? rowSummary(row) : row.detail;
  const agentKind = row.agentKind && row.agentKind !== "chat" ? row.agentKind : null;
  return (
    <li
      className="group relative"
      data-attention-head={head ? "" : undefined}
      data-attention-kind={row.kind}
      data-attention-row={row.key}
    >
      <button
        aria-label={`${row.title} · ${row.heading}`}
        className={`attention-row focus-inset${subline ? " attention-row-two-lines" : ""}`}
        onClick={() => onOpen(row)}
        title={`${row.title} · ${rowSummary(row)}`}
        type="button"
      >
        <span aria-hidden className="attention-row-agent">
          {agentKind ? <AgentGlyph kind={agentKind} size={13} /> : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body leading-5 text-content-primary">
            {row.title}
          </span>
          {subline ? (
            <span className="block truncate text-meta leading-4 text-content-secondary">
              {subline}
            </span>
          ) : null}
        </span>
        {/* One status slot on the right: shape and color (issue #128). */}
        <AgentStateGlyph glyph={row.glyph} label={row.heading} size="sm" />
        <span
          className={`attention-row-age transition-opacity ${
            // The mark button takes the place of the age on a finished row.
            finished ? "group-focus-within:opacity-0 group-hover:opacity-0" : ""
          }`}
          data-attention-age=""
        >
          {age}
        </span>
      </button>
      {finished ? (
        <button
          aria-label={t("Mark as read")}
          className="attention-row-mark absolute right-0.5 top-1/2 flex h-[24px] w-[24px] -translate-y-1/2 items-center justify-center rounded text-meta text-content-muted opacity-0 transition-opacity hover:bg-surface-sunken hover:text-content-primary focus-visible:opacity-100 group-hover:opacity-100"
          data-attention-mark-read=""
          onClick={() => onMarkRead(row)}
          title={t("Mark as read")}
          type="button"
        >
          <span aria-hidden="true">{"✓"}</span>
        </button>
      ) : null}
    </li>
  );
}

function QueuePopover({
  anchor,
  id,
  now,
  onClose,
  popoverRef,
  rows,
  onOpen,
  onMarkRead,
  onMarkAllRead,
}: QueueActions & {
  anchor: ReturnType<typeof queuePopoverPosition>;
  id: string;
  now: number;
  onClose: () => void;
  popoverRef: RefObject<HTMLDivElement | null>;
  rows: readonly AttentionQueueRow[];
}) {
  const t = useT();
  const finishedCount = rows.filter((row) => attentionFinished(row.kind)).length;
  return createPortal(
    <div
      aria-label={t("{count} in queue", { count: rows.length })}
      className="fixed z-popover flex w-[360px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden whitespace-normal rounded-lg border border-surface-border/30 bg-surface-panel text-content-primary shadow-2xl shadow-black/25"
      data-attention-queue-popover=""
      id={id}
      ref={popoverRef}
      role="dialog"
      style={{
        left: anchor.left,
        bottom: anchor.bottom,
        top: anchor.top,
        maxHeight: anchor.maxHeight,
      }}
      tabIndex={-1}
    >
      <header className="flex items-baseline gap-2 border-b border-surface-border/25 px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-xs font-semibold">
          {t("{count} in queue", { count: rows.length })}
        </span>
        <span className="shrink-0 text-meta text-content-muted">
          {t("Oldest first")}
        </span>
      </header>
      <ul className="min-h-0 flex-1 overflow-y-auto p-1.5" data-attention-list="popover">
        {rows.map((row, index) => (
          <QueueRow
            head={index === 0}
            key={row.key}
            now={now}
            onMarkRead={onMarkRead}
            onOpen={(opened) => {
              onClose();
              onOpen(opened);
            }}
            row={row}
            variant="popover"
          />
        ))}
      </ul>
      {finishedCount >= 2 ? (
        <footer className="border-t border-surface-border/25 px-3 py-1.5">
          <button
            className="min-h-[24px] rounded px-1 py-0.5 text-meta text-content-secondary transition-colors hover:bg-surface-raised hover:text-content-primary"
            data-attention-mark-all=""
            onClick={() => {
              onMarkAllRead();
              onClose();
            }}
            type="button"
          >
            {t("Mark all as read")}
          </button>
        </footer>
      ) : null}
    </div>,
    document.body,
  );
}

// The popover opens above its trigger. Outside clicks and Escape close it; a
// held Enter or Space does nothing.
// A resize keeps it over the trigger.
function useQueuePopover(
  trigger: RefObject<HTMLElement | null>,
  placement: "above" | "below" = "above",
) {
  const id = useId();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<ReturnType<typeof queuePopoverPosition> | null>(
    null,
  );
  const open = anchor !== null;

  const measure = useCallback(() => {
    const element = trigger.current;
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return queuePopoverPosition(
      { left: rect.left, top: rect.top, bottom: rect.bottom },
      { width: window.innerWidth, height: window.innerHeight },
      QUEUE_POPOVER_WIDTH_PX,
      placement,
    );
  }, [placement, trigger]);

  const close = useCallback(
    (restoreFocus = false) => {
      setAnchor(null);
      if (restoreFocus) trigger.current?.focus();
    },
    [trigger],
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (trigger.current?.contains(target)) return;
      setAnchor(null);
    };
    const onKeyDown = (event: KeyboardEvent) => handleDialogKey(event, () => close(true));
    const onResize = () => setAnchor(measure());
    // The dock's nav scrolls under the fixed portal. Close without focusing
    // the trigger, which could scroll the sidebar back to it.
    const sidebar = placement === "below" ? trigger.current?.closest("nav") : null;
    const onSidebarScroll = () => close();
    sidebar?.addEventListener("scroll", onSidebarScroll);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      sidebar?.removeEventListener("scroll", onSidebarScroll);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [close, measure, open, placement, trigger]);

  useEffect(() => {
    if (open) popoverRef.current?.focus();
  }, [open]);

  return {
    id,
    popoverRef,
    anchor,
    open,
    close,
    toggle: () => setAnchor((current) => (current ? null : measure())),
  };
}

/** The "Needs you" section at the top of the expanded sidebar. */
export function AttentionQueueDock({
  rows,
  onOpen,
  onMarkRead,
  onMarkAllRead,
  nextShortcut = null,
}: QueueProps & {
  /** The chord of "Open next in queue", or null when it is disabled. */
  nextShortcut?: string | null;
}) {
  const t = useT();
  const titleId = useId();
  const now = useClock(CLOCK_TICK_MS);
  const height = useWindowHeight();
  const moreRef = useRef<HTMLButtonElement>(null);
  const popover = useQueuePopover(moreRef, "below");
  const { rows: shown, more } = dockRows(rows, queueDockRowLimit(height));
  // The queue can empty while its popover is open. Nothing stays on screen.
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby={titleId} data-attention-queue="dock">
      <div className="sidebar-section-title">
        <h2 data-attention-title="" id={titleId}>
          {t("Needs you")}
          <span className="sidebar-section-count">{` · ${rows.length}`}</span>
        </h2>
        {nextShortcut ? (
          <kbd
            className="sidebar-kbd sidebar-section-end"
            title={`${t("Open next in queue")} · ${nextShortcut}`}
          >
            {nextShortcut}
          </kbd>
        ) : null}
      </div>
      <ul className="space-y-px" data-attention-list="dock">
        {shown.map((row, index) => (
          <QueueRow
            head={index === 0}
            key={row.key}
            now={now}
            onMarkRead={onMarkRead}
            onOpen={onOpen}
            row={row}
            variant="dock"
          />
        ))}
      </ul>
      {more > 0 ? (
        <button
          aria-controls={popover.open ? popover.id : undefined}
          aria-expanded={popover.open}
          aria-haspopup="dialog"
          className="mt-px flex min-h-[24px] w-full items-center rounded-md px-1.5 text-left text-meta text-content-secondary transition-colors hover:bg-surface-raised hover:text-content-primary"
          data-attention-more=""
          onClick={popover.toggle}
          ref={moreRef}
          type="button"
        >
          {t("+{count} more", { count: more })}
        </button>
      ) : null}
      {popover.anchor ? (
        <QueuePopover
          anchor={popover.anchor}
          id={popover.id}
          now={now}
          onClose={() => popover.close()}
          onMarkAllRead={onMarkAllRead}
          onMarkRead={onMarkRead}
          onOpen={onOpen}
          popoverRef={popover.popoverRef}
          rows={rows}
        />
      ) : null}
    </section>
  );
}

/** The chip at the left of the status bar, for a collapsed sidebar. */
export function AttentionQueueChip({
  rows,
  onOpen,
  onMarkRead,
  onMarkAllRead,
}: QueueProps) {
  const t = useT();
  const now = useClock(CLOCK_TICK_MS);
  const chipRef = useRef<HTMLButtonElement>(null);
  const popover = useQueuePopover(chipRef);
  if (rows.length === 0) return null;
  const glyph = strongestGlyph(rows.map((row) => row.glyph));
  const label = t("{count} in queue", { count: rows.length });
  return (
    <>
      <button
        aria-controls={popover.open ? popover.id : undefined}
        aria-expanded={popover.open}
        aria-haspopup="dialog"
        className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded px-1 text-content-primary transition-colors hover:bg-surface-raised ${
          popover.open ? "bg-surface-raised" : ""
        }`}
        data-attention-queue="chip"
        onClick={popover.toggle}
        ref={chipRef}
        title={label}
        type="button"
      >
        <AgentStateGlyph glyph={glyph} label={label} size="sm" />
        {/* A narrow bar shows the count only, so the savings label still fits. */}
        <span aria-hidden className="font-medium tabular-nums sm:hidden">
          {rows.length}
        </span>
        <span className="hidden font-medium tabular-nums sm:inline">{label}</span>
      </button>
      {popover.anchor ? (
        <QueuePopover
          anchor={popover.anchor}
          id={popover.id}
          now={now}
          onClose={() => popover.close()}
          onMarkAllRead={onMarkAllRead}
          onMarkRead={onMarkRead}
          onOpen={onOpen}
          popoverRef={popover.popoverRef}
          rows={rows}
        />
      ) : null}
    </>
  );
}
