import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useT } from "../i18n/runtime";
import { eventMatchesAction } from "../shortcuts";
import { TASK_FIND_MOVED_EVENT } from "../transcriptFollow";
import type { UiMessage } from "../types";

type TaskFindBarProps = {
  open: boolean;
  messages: UiMessage[];
  onClose: () => void;
};

function messageRow(id: string | undefined) {
  return id === undefined
    ? null
    : document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
}

export function TaskFindBar({ open, messages, onClose }: TaskFindBarProps) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  // Counts the times the reader asked for a match: a search, next or previous.
  const [goToMatch, setGoToMatch] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  // The browser submits the form for Enter with any modifier. That key stays
  // unhandled here, because the app can have an action on its chord.
  const submitMovesRef = useRef(false);
  const normalizedQuery = query.trim().toLowerCase();
  const matchIds = useMemo(
    () =>
      normalizedQuery
        ? messages
            .filter((message) =>
              message.content.toLowerCase().includes(normalizedQuery),
            )
            .map((message) => message.id)
        : [],
    [messages, normalizedQuery],
  );

  useEffect(() => {
    if (!open) return;
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    setSelectedIndex((current) =>
      matchIds.length === 0 ? 0 : Math.min(current, matchIds.length - 1),
    );
  }, [matchIds.length]);

  const selectedId = open ? matchIds[selectedIndex] : undefined;

  useEffect(() => {
    const nodes = document.querySelectorAll<HTMLElement>("[data-message-id]");
    nodes.forEach((node) => {
      delete node.dataset.taskFindMatch;
      delete node.dataset.taskFindCurrent;
    });
    if (!open || matchIds.length === 0) return;
    for (const id of matchIds) {
      const node = document.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(id)}"]`,
      );
      if (node) node.dataset.taskFindMatch = "true";
    }
    const selected = messageRow(selectedId);
    if (selected) selected.dataset.taskFindCurrent = "true";
    return () => {
      nodes.forEach((node) => {
        delete node.dataset.taskFindMatch;
        delete node.dataset.taskFindCurrent;
      });
    };
  }, [matchIds, open, selectedId]);

  // Each update of a reply gives a new match list. Only a request of the reader
  // moves the transcript, so that an update does not take them back here.
  const revealSelected = useEffectEvent(() => {
    const selected = messageRow(selectedId);
    if (!selected) return;
    selected.scrollIntoView({ behavior: "auto", block: "center" });
    selected.dispatchEvent(new Event(TASK_FIND_MOVED_EVENT, { bubbles: true }));
  });
  useEffect(() => {
    revealSelected();
  }, [goToMatch, open]);

  if (!open) return null;

  function move(delta: number) {
    if (matchIds.length === 0) return;
    setSelectedIndex(
      (current) => (current + delta + matchIds.length) % matchIds.length,
    );
    setGoToMatch((count) => count + 1);
  }

  return (
    <form
      className="flex items-center gap-2 border-b border-surface-border/25 bg-surface-panel px-4 py-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (submitMovesRef.current) move(1);
      }}
    >
      <span className="text-meta uppercase tracking-[0.14em] text-content-muted">
        {t("Find")}
      </span>
      <input
        aria-label={t("Find in task")}
        className="min-w-0 flex-1 rounded-md border border-line-strong bg-surface-base px-3 py-1.5 text-sm text-content-primary placeholder:text-content-muted"
        onChange={(event) => {
          setQuery(event.target.value);
          setSelectedIndex(0);
          setGoToMatch((count) => count + 1);
        }}
        onKeyDown={(event) => {
          submitMovesRef.current = eventMatchesAction(event, "task_find.next_match", {});
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          } else if (eventMatchesAction(event, "task_find.previous_match", {})) {
            event.preventDefault();
            move(-1);
          }
        }}
        placeholder={t("Text in this task")}
        ref={inputRef}
        value={query}
      />
      <span className="w-16 text-center font-mono text-meta text-content-muted">
        {matchIds.length ? `${selectedIndex + 1}/${matchIds.length}` : "0/0"}
      </span>
      <button
        aria-label={t("Previous match")}
        className="rounded px-2 py-1 text-content-muted hover:bg-surface-raised hover:text-content-primary disabled:opacity-40"
        disabled={matchIds.length === 0}
        onClick={() => move(-1)}
        type="button"
      >
        ↑
      </button>
      <button
        aria-label={t("Next match")}
        className="rounded px-2 py-1 text-content-muted hover:bg-surface-raised hover:text-content-primary disabled:opacity-40"
        disabled={matchIds.length === 0}
        onClick={() => move(1)}
        type="button"
      >
        ↓
      </button>
      <button
        aria-label={t("Close find in task")}
        className="rounded px-2 py-1 text-content-muted hover:bg-surface-raised hover:text-content-primary"
        onClick={onClose}
        type="button"
      >
        ×
      </button>
    </form>
  );
}
