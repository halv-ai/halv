import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { AcpSessionModes } from "../agentSessions.ts";
import { useT } from "../i18n/runtime";
import { isTabKey } from "../keyboardGuards.ts";

function optionButtons(list: HTMLElement | null) {
  return Array.from(list?.querySelectorAll<HTMLButtonElement>("[role=option]") ?? []);
}

/**
 * The mode of the ACP agent itself (session/set_mode). It sits beside the
 * access Halv applies and never changes it.
 */
export function AcpModeControl({
  modes,
  onChange,
  onError,
}: {
  modes: AcpSessionModes;
  onChange: (modeId: string) => Promise<void>;
  onError: (message: string | null) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [pendingModeId, setPendingModeId] = useState<string | null>(null);
  // The mode the last failed request asked for. When the agent reports it
  // later (it accepted after the window stopped waiting), the notice goes.
  const [failedModeId, setFailedModeId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const currentModeIdRef = useRef(modes.currentModeId);
  currentModeIdRef.current = modes.currentModeId;
  const current =
    modes.availableModes.find((mode) => mode.id === modes.currentModeId) ??
    modes.availableModes[0];

  useEffect(() => {
    if (failedModeId !== null && modes.currentModeId === failedModeId) {
      setFailedModeId(null);
      onError(null);
    }
  }, [failedModeId, modes.currentModeId, onError]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const options = optionButtons(listRef.current);
    (options.find((option) => option.getAttribute("aria-selected") === "true") ?? options[0])?.focus();
    function closeOnOutsidePointer(event: PointerEvent) {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    }
    // Keys outside the list, e.g. with the focus moved back to the trigger.
    function closeOnKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      } else if (isTabKey(event)) {
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnKey);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnKey);
    };
  }, [open]);

  /** Closes the list and gives the focus back to the trigger. */
  function close() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  function onListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const options = optionButtons(listRef.current);
    const index = options.findIndex((option) => option === document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const offset = event.key === "ArrowDown" ? 1 : -1;
      options[(index + offset + options.length) % options.length]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      options[event.key === "Home" ? 0 : options.length - 1]?.focus();
    } else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.nativeEvent.stopImmediatePropagation();
      close();
    }
  }

  async function select(modeId: string) {
    close();
    if (modeId === modes.currentModeId) {
      return;
    }
    setPendingModeId(modeId);
    setFailedModeId(null);
    onError(null);
    try {
      await onChange(modeId);
    } catch (error) {
      // The agent may have switched while the window gave up waiting.
      if (currentModeIdRef.current !== modeId) {
        setFailedModeId(modeId);
        onError(
          t("The ACP agent did not switch modes: {error}", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } finally {
      setPendingModeId(null);
    }
  }

  if (!current) {
    return null;
  }
  const label = t("The agent's own mode: {mode}", { mode: current.name });
  return (
    <div className="relative min-w-0" data-acp-mode={current.id} ref={rootRef}>
      <button
        aria-busy={pendingModeId !== null}
        // Not `disabled`, so the focus can stay here while the agent answers.
        aria-disabled={pendingModeId !== null}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={label}
        className="chat-composer__control border-line-strong text-content-secondary hover:bg-surface-sunken hover:text-content-primary"
        onClick={() => {
          if (pendingModeId === null) {
            setOpen((value) => !value);
          }
        }}
        onKeyDown={(event) => {
          if (!open && pendingModeId === null && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        ref={triggerRef}
        title={current.description ? `${label}\n${current.description}` : label}
        type="button"
      >
        <span className="shrink-0 text-meta text-content-muted">{t("Agent's mode")}</span>
        <span className="truncate font-semibold">{current.name}</span>
        <span aria-hidden className="text-meta">
          {pendingModeId !== null ? "…" : "▾"}
        </span>
      </button>
      {open ? (
        <div
          aria-label={t("Modes of the ACP agent")}
          className="absolute bottom-full left-0 z-local-menu mb-2 w-80 max-w-[calc(100vw-3rem)] overflow-hidden rounded-xl border border-surface-border/35 bg-surface-panel p-1.5 text-xs text-content-secondary shadow-xl shadow-[rgb(var(--shadow-color)/0.24)]"
          onKeyDown={onListKeyDown}
          ref={listRef}
          role="listbox"
        >
          <p className="px-2.5 pb-1.5 pt-1 text-meta text-content-muted">
            {t("The ACP agent's own modes. Halv's access stays as you chose it.")}
          </p>
          {modes.availableModes.map((mode) => {
            const selected = mode.id === modes.currentModeId;
            return (
              <button
                aria-selected={selected}
                className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus:bg-surface-raised ${
                  selected
                    ? "bg-accent/10 text-accent"
                    : "hover:bg-surface-raised hover:text-content-primary"
                }`}
                key={mode.id}
                onClick={() => void select(mode.id)}
                role="option"
                tabIndex={-1}
                title={mode.description}
                type="button"
              >
                <span aria-hidden className="w-3 pt-0.5 text-center">
                  {selected ? "✓" : ""}
                </span>
                <span className="min-w-0">
                  <span className="block font-semibold">{mode.name}</span>
                  {mode.description ? (
                    <span className="mt-0.5 block text-meta text-content-muted">
                      {mode.description}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
