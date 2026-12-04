// The card of a stopped agent turn in a Halv chat (#126). It tells why the
// turn stopped and, after a usage limit, offers a manual continue in the
// same conversation. Each action is one click and sends one new message;
// nothing runs on its own.
import { type ReactNode, useEffect, useState } from "react";
import type {
  ClaudeAccountTarget,
  CodexTarget,
  HandoffTargets,
  TurnStop,
} from "../agentHandoff";
import { formatDateTime, useT } from "../i18n/runtime";

export type AgentStopTarget = ClaudeAccountTarget | CodexTarget;

type AgentStopCardProps = {
  stop: TurnStop;
  // The email of the account that ran the turn. Null when Halv does not know it.
  accountEmail: string | null;
  // The error text of the provider.
  errorText: string | null;
  targets: HandoffTargets | null;
  // The message that a continue sends. Null when the conversation has no
  // request to continue.
  contextPreview: string | null;
  pending: boolean;
  onContinue: (target: AgentStopTarget) => void;
  // Optional slots for a later increment of #126. `notice` shows under the
  // title (for example a mark that Halv continued on its own); `offer` shows
  // under the actions (for example an offer to turn on automatic continue).
  // Nothing fills them yet.
  notice?: ReactNode;
  offer?: ReactNode;
};

const actionClass =
  "flex min-h-[32px] w-full min-w-0 items-center justify-between gap-3 rounded-md border px-3 py-1.5 text-left transition-colors duration-150 focus:outline-none focus:ring-2 focus:ring-accent/40";
const enabledActionClass =
  "border-surface-border/40 bg-surface-panel/60 text-content-primary hover:border-accent/60 hover:bg-surface-panel";
const disabledActionClass =
  "cursor-not-allowed border-surface-border/25 bg-transparent text-content-muted";

function agentName(stop: TurnStop) {
  if (stop.agentKind === "claude") return "Claude Code";
  if (stop.agentKind === "codex") return "Codex";
  return stop.agentKind;
}

export function AgentStopCard({
  stop,
  accountEmail,
  errorText,
  targets,
  contextPreview,
  pending,
  onContinue,
  notice,
  offer,
}: AgentStopCardProps) {
  const t = useT();
  const [chosen, setChosen] = useState<string | null>(null);
  // A continue that could not start gives the choices back.
  useEffect(() => {
    if (!pending) setChosen(null);
  }, [pending]);
  const title =
    stop.reason === "usageLimit"
      ? stop.window === "weekly"
        ? t("Stopped: weekly limit")
        : stop.window === "session"
          ? t("Stopped: 5-hour limit")
          : t("Stopped: usage limit")
      : stop.reason === "error"
        ? t("Stopped: error")
        : t("Stopped: reason unavailable");
  const modality =
    stop.laneKind === "claudeSubscription"
      ? t("Claude subscription")
      : stop.laneKind === "codexChatGpt"
        ? t("ChatGPT subscription")
        : null;
  const details = [
    agentName(stop),
    accountEmail ?? (stop.accountId === null ? t("System default") : null),
    modality,
  ].filter((value): value is string => Boolean(value));
  const busy = pending || chosen !== null;
  const run = (key: string, target: AgentStopTarget) => {
    if (busy) return;
    setChosen(key);
    onContinue(target);
  };
  const warning = stop.reason === "usageLimit";

  return (
    <section
      aria-label={title}
      className={`min-w-0 rounded-lg border p-4 text-sm ${
        warning
          ? "border-warning/35 bg-warning-surface/40"
          : "border-danger/40 bg-danger-surface/55"
      }`}
      data-agent-stop-card={stop.reason}
    >
      <h3
        className={`font-semibold ${warning ? "text-warning" : "text-danger"}`}
      >
        {title}
      </h3>
      <p className="mt-1 truncate text-xs text-content-secondary" title={details.join(" · ")}>
        {details.join(" · ")}
      </p>
      {notice ? (
        <div className="mt-2 min-w-0" data-agent-stop-notice>
          {notice}
        </div>
      ) : null}
      {stop.resetsAt !== undefined ? (
        <p className="mt-1 text-xs text-content-secondary">
          {t("Resets {date}", {
            date: formatDateTime(stop.resetsAt, {
              weekday: "short",
              hour: "numeric",
              minute: "2-digit",
            }),
          })}
        </p>
      ) : null}
      {errorText ? (
        <p className="mt-2 break-words text-xs text-content-muted">{errorText}</p>
      ) : null}
      {stop.progress === "partialText" ? (
        <p className="mt-2 text-xs text-content-secondary" data-agent-stop-progress="partialText">
          {t("The partial answer stays in this conversation. Halv does not send the request again on its own.")}
        </p>
      ) : null}
      {stop.progress === "toolActivity" ? (
        <p className="mt-2 text-xs text-warning" data-agent-stop-progress="toolActivity">
          {t("The agent used tools before it stopped. Files can have changed. Review the changes before you continue. Halv does not send the request again on its own.")}
        </p>
      ) : null}

      {targets && contextPreview ? (
        <div className="mt-3 border-t border-surface-border/25 pt-3">
          <p className="text-xs font-medium text-content-primary">
            {t("Continue in this conversation")}
          </p>
          <div className="mt-2 grid min-w-0 gap-1.5" role="group" aria-label={t("Continue in this conversation")}>
            {targets.claudeAccounts.map((target) => {
              return (
                <button
                  className={`${actionClass} ${enabledActionClass}`}
                  data-agent-stop-target={`claude:${target.accountId}`}
                  disabled={busy}
                  key={target.accountId}
                  onClick={() => run(`claude:${target.accountId}`, target)}
                  type="button"
                >
                  <span className="min-w-0 truncate">
                    {t("Continue with Claude: {name}", { name: target.email })}
                  </span>
                  <span className="flex-none text-[11px] text-content-muted">
                    {chosen === `claude:${target.accountId}`
                      ? t("Starting…")
                      : (target.plan ?? t("New session"))}
                  </span>
                </button>
              );
            })}
            {targets.claudeBlocker ? (
              <div
                className={`${actionClass} ${disabledActionClass}`}
                data-agent-stop-target="claude:none"
              >
                <span className="min-w-0 truncate">{t("Another Claude account")}</span>
                <span className="min-w-0 truncate text-right text-[11px]">
                  {targets.claudeBlocker === "noOtherAccount"
                    ? t("Add one in Settings > AI connections")
                    : t("Loading accounts…")}
                </span>
              </div>
            ) : null}
            <button
              className={`${actionClass} ${targets.codex.blocker ? disabledActionClass : enabledActionClass}`}
              data-agent-stop-target="codex"
              disabled={busy || targets.codex.blocker !== null}
              onClick={() => run("codex", targets.codex)}
              type="button"
            >
              <span className="min-w-0 truncate">
                {targets.codex.label
                  ? t("Continue with Codex: {model}", { model: targets.codex.label })
                  : t("Continue with Codex")}
              </span>
              <span className="min-w-0 truncate text-right text-[11px] text-content-muted">
                {targets.codex.blocker === "codexMissing"
                  ? t("Codex is not installed")
                  : targets.codex.blocker === "codexSubscriptionRequired"
                    ? t("ChatGPT subscription required")
                    : targets.codex.blocker === "codexModelUnavailable"
                      ? t("No Codex model available")
                      : targets.codex.blocker === "codexLimited"
                        ? t("At a usage limit")
                        : chosen === "codex"
                          ? t("Starting…")
                          : (targets.codex.email ?? t("New session"))}
              </span>
            </button>
          </div>
          <p className="mt-2 text-[11px] text-content-muted">
            {t("Each choice starts a new session with the short context below. Your active accounts do not change.")}
          </p>
          <details className="mt-2 min-w-0 text-[11px] text-content-secondary">
            <summary className="cursor-pointer select-none font-medium focus:outline-none focus:ring-2 focus:ring-accent/30">
              {t("Context that Halv sends")}
            </summary>
            <pre
              className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-surface-border/25 bg-surface-panel/60 p-2 font-mono text-[11px] text-content-secondary"
              data-agent-stop-context
            >
              {contextPreview}
            </pre>
          </details>
        </div>
      ) : null}
      {offer ? (
        <div className="mt-3 min-w-0 border-t border-surface-border/25 pt-3" data-agent-stop-offer>
          {offer}
        </div>
      ) : null}
    </section>
  );
}
