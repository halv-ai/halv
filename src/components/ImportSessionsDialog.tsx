import { useEffect, useMemo, useRef, useState } from "react";
import { ipc, type ImportableSession, type ImportableSessionList } from "../ipc.ts";
import { formatDateTime, useT } from "../i18n/runtime";
import {
  filterImportableSessions,
  IMPORT_AGENT_LABELS,
  type ImportAgentFilter,
} from "../sessionImport.ts";

type ImportSessionsDialogProps = {
  open: boolean;
  /** The workspace folder whose sessions the list shows. */
  cwd: string | null;
  projectName: string | null;
  /** A first visit of the project opened the list on its own. */
  firstUse?: boolean;
  /** The list fetched before the dialog opened, if any. */
  initialList?: ImportableSessionList | null;
  onClose: () => void;
  onResume: (session: ImportableSession) => void;
  onOpenConversation: (conversationId: string) => void;
  load?: (cwd: string) => Promise<ImportableSessionList>;
};

type LoadState =
  | { status: "loading" }
  | { status: "ready"; list: ImportableSessionList }
  | { status: "error"; message: string };

const defaultLoad = (cwd: string) => ipc.agent.importSessionsList({ cwd });

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function sessionDate(value: string | null) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? null
    : formatDateTime(date, { dateStyle: "medium", timeStyle: "short" });
}

const filterButtonClass = (active: boolean) =>
  `rounded-md px-2.5 py-1 text-xs ${
    active
      ? "bg-surface-raised text-content-primary"
      : "text-content-muted hover:bg-surface-raised/60 hover:text-content-secondary"
  }`;

/** "Import sessions" (#834): the Claude Code and Codex sessions that ran in
 *  this project outside Halv. The list reads the CLI history only. */
export function ImportSessionsDialog({
  open,
  cwd,
  projectName,
  firstUse = false,
  initialList = null,
  onClose,
  onResume,
  onOpenConversation,
  load = defaultLoad,
}: ImportSessionsDialogProps) {
  const t = useT();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [agent, setAgent] = useState<ImportAgentFilter>("all");
  const [query, setQuery] = useState("");
  const [reloadSignal, setReloadSignal] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!open) return;
    setAgent("all");
    setQuery("");
  }, [open, cwd]);

  useEffect(() => {
    if (!open || !cwd) return;
    if (initialList && reloadSignal === 0) {
      setState({ status: "ready", list: initialList });
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    loadRef
      .current(cwd)
      .then((list) => {
        if (!cancelled) setState({ status: "ready", list });
      })
      .catch((error) => {
        if (!cancelled) setState({ status: "error", message: errorText(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [open, cwd, initialList, reloadSignal]);

  useEffect(() => {
    if (!open) return;
    // Capture phase: the first-use offer can open over a focused terminal,
    // and Escape must close the dialog instead of reaching the PTY.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose, open]);

  useEffect(() => {
    if (!open) return;
    // The dialog is modal: keys typed while it is open stay in it, even when
    // a terminal behind it takes focus as it mounts.
    const dialog = dialogRef.current;
    if (!dialog) return;
    const keepFocusInside = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.contains(event.target)) {
        (searchRef.current ?? dialog).focus();
      }
    };
    if (!dialog.contains(document.activeElement)) dialog.focus();
    document.addEventListener("focusin", keepFocusInside);
    return () => document.removeEventListener("focusin", keepFocusInside);
  }, [open]);

  useEffect(() => {
    if (open && state.status === "ready") searchRef.current?.focus();
  }, [open, state.status]);

  const sessions = state.status === "ready" ? state.list.sessions : [];
  const visible = useMemo(
    () => filterImportableSessions(sessions, agent, query),
    [sessions, agent, query],
  );
  const counts = useMemo(
    () => ({
      claude: sessions.filter((session) => session.agentKind === "claude").length,
      codex: sessions.filter((session) => session.agentKind === "codex").length,
    }),
    [sessions],
  );

  if (!open) return null;

  const skipped = state.status === "ready" ? state.list.skipped : 0;

  return (
    <div
      className="fixed inset-0 z-environments flex items-start justify-center bg-black/30 px-4 pt-[10vh] backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        aria-label={t("Import sessions")}
        aria-modal="true"
        className="flex max-h-[75vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl outline-none border border-surface-border/35 bg-surface-base shadow-2xl shadow-black/30"
        data-testid="import-sessions-dialog"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <div className="flex items-start gap-4 border-b border-surface-border/30 px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-content-primary">{t("Import sessions")}</h2>
            <p className="mt-1 text-xs text-content-muted">
              {firstUse
                ? t("Halv found Claude Code and Codex sessions you started in {project} before. Resume one in a terminal tab.", {
                    project: projectName ?? "",
                  })
                : t("Claude Code and Codex sessions started in {project} outside Halv. Halv only reads their history.", {
                    project: projectName ?? "",
                  })}
            </p>
          </div>
          <button
            aria-label={t("Close import sessions")}
            className="rounded-md px-2 py-1 text-xl text-content-muted hover:bg-surface-raised hover:text-content-primary"
            onClick={onClose}
            type="button"
          >
            ×
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-surface-border/20 px-5 py-2.5">
          <div aria-label={t("Agent")} className="flex items-center gap-1" role="group">
            <button
              aria-pressed={agent === "all"}
              className={filterButtonClass(agent === "all")}
              onClick={() => setAgent("all")}
              type="button"
            >
              {t("All · {count}", { count: sessions.length })}
            </button>
            <button
              aria-pressed={agent === "claude"}
              className={filterButtonClass(agent === "claude")}
              onClick={() => setAgent("claude")}
              type="button"
            >
              {`${IMPORT_AGENT_LABELS.claude} · ${counts.claude}`}
            </button>
            <button
              aria-pressed={agent === "codex"}
              className={filterButtonClass(agent === "codex")}
              onClick={() => setAgent("codex")}
              type="button"
            >
              {`${IMPORT_AGENT_LABELS.codex} · ${counts.codex}`}
            </button>
          </div>
          <input
            aria-label={t("Search sessions")}
            className="ml-auto min-w-40 flex-1 rounded-lg border border-line-strong bg-surface-base px-3 py-1.5 text-sm text-content-primary placeholder:text-content-muted"
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("Search sessions")}
            ref={searchRef}
            type="search"
            value={query}
          />
        </div>

        <div className="min-h-32 flex-1 overflow-y-auto px-2 py-2">
          {state.status === "loading" ? (
            <p className="px-3 py-6 text-center text-sm text-content-muted" role="status">
              {t("Looking for sessions…")}
            </p>
          ) : state.status === "error" ? (
            <div className="px-3 py-6 text-center" role="alert">
              <p className="text-sm text-danger">{t("Halv could not read the session history.")}</p>
              <p className="mt-1 break-words text-xs text-content-muted">{state.message}</p>
              <button
                className="mt-3 rounded-lg border border-line-strong px-3 py-1.5 text-xs text-content-secondary hover:bg-surface-raised"
                onClick={() => setReloadSignal((current) => current + 1)}
                type="button"
              >
                {t("Try again")}
              </button>
            </div>
          ) : visible.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-content-muted">
              {sessions.length === 0
                ? t("No Claude Code or Codex sessions found for this project.")
                : t("No sessions match this search.")}
            </p>
          ) : (
            <ul aria-label={t("Sessions")} className="space-y-1">
              {visible.map((session) => {
                const date = sessionDate(session.updatedAt) ?? sessionDate(session.startedAt);
                const openId = session.openConversationId;
                return (
                  <li
                    className="flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-surface-raised/50"
                    data-testid="import-session-row"
                    key={`${session.agentKind}:${session.cliSessionId}`}
                  >
                    <span
                      data-testid="import-session-agent"
                      className={`w-[calc(11ch+0.75rem)] shrink-0 truncate rounded-md px-1.5 py-0.5 text-center font-mono text-meta ${
                        session.agentKind === "claude"
                          ? "bg-accent/12 text-accent"
                          : "bg-surface-raised text-content-secondary"
                      }`}
                    >
                      {IMPORT_AGENT_LABELS[session.agentKind]}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm text-content-primary" title={session.title ?? undefined}>
                        {session.title ?? t("Untitled session")}
                      </p>
                      <p className="truncate text-xs text-content-muted">
                        {date}
                        {session.accountId === "system" ? ` · ${t("CLI account")}` : ""}
                      </p>
                    </div>
                    {openId ? (
                      <>
                        <span className="shrink-0 rounded-full border border-surface-border/40 px-2 py-0.5 text-meta text-content-muted">
                          {t("Open in Halv")}
                        </span>
                        <button
                          className="shrink-0 rounded-lg px-2.5 py-1.5 text-xs text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                          onClick={() => onOpenConversation(openId)}
                          type="button"
                        >
                          {t("Go to conversation")}
                        </button>
                      </>
                    ) : (
                      <button
                        className="shrink-0 rounded-lg border border-accent/40 px-2.5 py-1.5 text-xs text-accent hover:bg-accent/10"
                        onClick={() => onResume(session)}
                        type="button"
                      >
                        {t("Resume in terminal")}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {skipped > 0 ? (
          <p className="border-t border-surface-border/20 px-5 py-2.5 text-xs text-content-muted" role="note">
            {skipped === 1
              ? t("1 history file could not be read and was skipped.")
              : t("{count} history files could not be read and were skipped.", { count: skipped })}
          </p>
        ) : null}
      </section>
    </div>
  );
}
