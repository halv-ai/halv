import { useT } from "../i18n/runtime";
import {
  visibleOutput,
  worktreeScriptNoticeTitle,
  type WorktreeScriptNotice as Notice,
} from "../localEnvironments";

// The result of a setup or cleanup script. A failure shows its output open.
export function WorktreeScriptNotice({
  notice,
  onDismiss,
  onStopUsingFile,
}: {
  notice: Notice;
  onDismiss: () => void;
  onStopUsingFile: (file: NonNullable<Notice["unusableFile"]>) => void;
}) {
  const t = useT();
  const { unusableFile } = notice;
  return (
    <div
      className={`mt-3 flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
        notice.succeeded
          ? "border-accent/25 bg-accent/10 text-content-secondary"
          : "border-danger/30 bg-danger/10 text-danger"
      }`}
      data-worktree-script-notice={notice.kind}
      role={notice.succeeded ? "status" : "alert"}
    >
      <div className="min-w-0 flex-1">
        <p>{worktreeScriptNoticeTitle(notice, t)}</p>
        {notice.output ? (
          <details className="mt-1" open={!notice.succeeded}>
            <summary className="cursor-pointer">{t("Output")}</summary>
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-meta text-content-secondary">
              {visibleOutput(notice.output)}
            </pre>
          </details>
        ) : null}
        {unusableFile ? (
          <button
            className="mt-1 underline underline-offset-2 hover:no-underline"
            onClick={() => onStopUsingFile(unusableFile)}
            type="button"
          >
            {t("Stop using this file")}
          </button>
        ) : null}
      </div>
      <button
        aria-label={t("Dismiss")}
        className="shrink-0 rounded px-1 opacity-80 hover:opacity-100"
        onClick={onDismiss}
        type="button"
      >
        ×
      </button>
    </div>
  );
}
