import { useEffect, useRef, useState } from "react";
import type { AcpSessionModes } from "../agentSessions.ts";
import { useT } from "../i18n/runtime";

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
  const rootRef = useRef<HTMLDivElement>(null);
  const current =
    modes.availableModes.find((mode) => mode.id === modes.currentModeId) ??
    modes.availableModes[0];

  useEffect(() => {
    if (!open) {
      return;
    }
    function closeOnOutsidePointer(event: PointerEvent) {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  async function select(modeId: string) {
    setOpen(false);
    if (modeId === modes.currentModeId) {
      return;
    }
    setPendingModeId(modeId);
    onError(null);
    try {
      await onChange(modeId);
    } catch (error) {
      onError(
        t("The ACP agent did not switch modes: {error}", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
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
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={label}
        className="chat-composer__control border-line-strong text-content-secondary hover:bg-surface-sunken hover:text-content-primary"
        disabled={pendingModeId !== null}
        onClick={() => setOpen((value) => !value)}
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
