import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { useT } from "../i18n/runtime";
import { focusFirstLive, handleDialogKey, wrapDialogTab } from "../keyboardGuards";
import {
  acceptActiveDialog,
  cancelActiveDialog,
  getActiveDialog,
  subscribeDialogs,
  type AppDialogRequest,
} from "../dialogs";

export function AppDialogHost() {
  const dialog = useSyncExternalStore(
    subscribeDialogs,
    getActiveDialog,
    getActiveDialog,
  );
  useRestoreDialogFocus(dialog !== null);

  if (!dialog) {
    return null;
  }

  return <ActiveDialog dialog={dialog} key={dialog.id} />;
}

/** `openerRef` holds the trigger when the dialog opens after an async wait:
 *  by the time it renders, the focus may have moved elsewhere. The trigger can
 *  also leave the page while the dialog is open, so the focus at open time and
 *  then `fallback`, resolved when the dialog closes, take its place. */
export function useRestoreDialogFocus(
  open: boolean,
  openerRef?: RefObject<HTMLElement | null>,
  fallback?: () => HTMLElement | null,
) {
  const previousFocusRef = useRef<Array<HTMLElement | null>>([]);
  const dialogOpenRef = useRef(false);

  if (open && !dialogOpenRef.current) {
    previousFocusRef.current = [
      focusCandidate(openerRef?.current ?? null),
      focusCandidate(document.activeElement),
    ];
    if (openerRef) openerRef.current = null;
    dialogOpenRef.current = true;
  }

  useEffect(() => {
    if (open || !dialogOpenRef.current) {
      return;
    }
    dialogOpenRef.current = false;
    const previousFocus = previousFocusRef.current;
    previousFocusRef.current = [];
    restoreFocusAfterFrame(previousFocus, fallback);
  }, [open, fallback]);
}

// The body is where a lost focus ends up, not a place to give it back to:
// it already holds the focus when the dialog closes, so it would stop the
// search before the live fallback.
function focusCandidate(element: Element | null): HTMLElement | null {
  return element instanceof HTMLElement && element !== document.body
    ? element
    : null;
}

// A closed dialog gives the focus back one frame later. The action it confirmed
// can open the next dialog before that frame, such as a failed cleanup after
// Remove worktree. That dialog keeps its focus. An action can also move the
// focus on purpose, such as "Open in tab" of Agent sessions to its terminal,
// so only a focus that the closed dialog dropped on the body comes back.
function restoreFocusAfterFrame(
  previousFocus: ReadonlyArray<HTMLElement | null>,
  fallback?: () => HTMLElement | null,
) {
  window.requestAnimationFrame(() => {
    const active = document.activeElement;
    if (active?.closest('[role="dialog"][aria-modal="true"]')) return;
    if (active && active !== document.body && active.isConnected) return;
    focusFirstLive([...previousFocus, fallback?.()], () => document.activeElement);
  });
}

export function AppDialogFrame({
  children,
  labelledBy,
  onDismiss,
  restoreFocus,
}: {
  children: ReactNode;
  labelledBy: string;
  onDismiss: () => void;
  /** Required: a dialog either gives the focus back to its trigger or says
   *  that its host does. */
  restoreFocus: boolean;
}) {
  const previousFocusRef = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );

  useEffect(() => {
    if (!restoreFocus) {
      return;
    }
    const previousFocus = previousFocusRef.current;
    return () => restoreFocusAfterFrame([previousFocus]);
  }, [restoreFocus]);

  return (
    <div
      aria-labelledby={labelledBy}
      aria-modal="true"
      className="fixed inset-0 z-confirm flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          // The default action of the mouse-down would move the focus after
          // onDismiss, and undo a focus the dialog gives back at once.
          event.preventDefault();
          onDismiss();
        }
      }}
      role="dialog"
    >
      {children}
    </div>
  );
}

function ActiveDialog({ dialog }: { dialog: AppDialogRequest }) {
  const t = useT();
  const [promptValue, setPromptValue] = useState(
    dialog.kind === "prompt" ? (dialog.defaultValue ?? "") : "",
  );
  const heading =
    dialog.title ??
    dialog.message ??
    (dialog.kind === "confirm" ? t("Confirm") : t("Enter a value"));
  const hasMessageBody = Boolean(dialog.title && dialog.message);
  const details = dialog.kind === "confirm" ? (dialog.details ?? []) : [];
  // A review dialog focuses Cancel, so a stray Enter key does not approve it.
  const reviewDetails = details.length > 0;

  function handleKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (handleDialogKey(event, cancelActiveDialog)) {
      return;
    }
    wrapDialogTab(event, event.currentTarget);
  }

  return (
    <AppDialogFrame
      labelledBy="halv-app-dialog-title"
      onDismiss={cancelActiveDialog}
      restoreFocus={false}
    >
      <form
        className={`w-full ${reviewDetails ? "max-w-2xl" : "max-w-md"} overflow-hidden rounded-xl border border-surface-border/35 bg-surface-glass/95 shadow-2xl shadow-black/30`}
        onKeyDown={handleKeyDown}
        onSubmit={(event) => {
          event.preventDefault();
          acceptActiveDialog(
            dialog.kind === "prompt" ? promptValue : undefined,
          );
        }}
      >
        <div className="space-y-2 px-5 py-4">
          <h2
            className="text-sm font-semibold text-content-primary"
            id="halv-app-dialog-title"
          >
            {heading}
          </h2>
          {hasMessageBody ? (
            <p className="text-sm leading-5 text-content-secondary">
              {dialog.message}
            </p>
          ) : null}
          {reviewDetails ? (
            <div
              className="max-h-[50vh] space-y-3 overflow-y-auto pt-1"
              tabIndex={0}
            >
              {details.map((detail, index) => (
                <div key={index}>
                  <p className="mb-1 text-meta uppercase tracking-[0.12em] text-content-muted">
                    {detail.label}
                  </p>
                  <pre className="whitespace-pre-wrap break-words rounded-lg border border-surface-border/30 bg-surface-base px-3 py-2 font-mono text-xs leading-relaxed text-content-primary">
                    {detail.text}
                  </pre>
                </div>
              ))}
            </div>
          ) : null}
          {dialog.kind === "prompt" ? (
            <input
              aria-label={dialog.message ?? dialog.title ?? t("Dialog input")}
              autoFocus
              className="w-full rounded-lg border border-line-strong bg-surface-raised px-3 py-2 text-sm text-content-primary placeholder:text-content-muted"
              onChange={(event) => setPromptValue(event.target.value)}
              placeholder={dialog.placeholder}
              value={promptValue}
            />
          ) : null}
        </div>
        <div className="flex justify-end gap-2 border-t border-surface-border/25 bg-surface-raised/30 px-5 py-3">
          <button
            autoFocus={reviewDetails}
            className="rounded-md border border-surface-border/35 px-3 py-2 text-sm text-content-secondary transition-colors hover:bg-surface-raised hover:text-content-primary"
            onClick={cancelActiveDialog}
            type="button"
          >
            {dialog.kind === "confirm"
              ? (dialog.cancelLabel ?? t("Cancel"))
              : t("Cancel")}
          </button>
          <button
            autoFocus={dialog.kind === "confirm" && !reviewDetails}
            className={`rounded-md border px-3 py-2 text-sm font-medium transition-colors ${
              dialog.kind === "confirm" && dialog.danger
                ? "border-danger/35 bg-danger/10 text-danger hover:bg-danger/15"
                : "border-accent bg-accent text-accent-contrast hover:bg-accent-strong"
            }`}
            type="submit"
          >
            {dialog.confirmLabel ??
              (dialog.kind === "confirm" ? t("Confirm") : t("OK"))}
          </button>
        </div>
      </form>
    </AppDialogFrame>
  );
}
