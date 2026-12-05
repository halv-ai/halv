// The terminal limit, reset time, and confirmed destinations (Claude only).
import { useEffect, useState, useSyncExternalStore } from "react";
import { autoContinueSetting } from "../agentAutoContinue";
import { featureFlagStore } from "../featureFlags";
import { formatDateTime, useT, type Translate } from "../i18n/runtime";
import {
  terminalLimitLedger,
  terminalLimitStore,
  type TerminalLimitTarget,
  type TerminalUsageLimit,
} from "../terminalLimitContinue";
import "./TerminalLimitCard.css";

/** "Claude hit its weekly limit · resets Dec 9, 12:00 PM" */
export function terminalLimitHeadline(
  limit: Pick<TerminalUsageLimit, "agentKind" | "window" | "resetsAt">,
  t: Translate,
) {
  if (limit.resetsAt === null) return t("Codex hit its usage limit · reset not reported");
  const date = formatDateTime(limit.resetsAt, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  if (limit.agentKind === "codex") return t("Codex hit its usage limit · resets {date}", { date });
  if (limit.window === "weekly") return t("Claude hit its weekly limit · resets {date}", { date });
  if (limit.window === "session") return t("Claude hit its 5-hour limit · resets {date}", { date });
  return t("Claude hit its usage limit · resets {date}", { date });
}

export function terminalLimitTargetLabel(target: TerminalLimitTarget, t: Translate) {
  return t("Continue on {account}", { account: target.email });
}

/** The dim scrollback line of a pane that resumed on another account. */
export function terminalLimitAccountNote(
  window: TerminalUsageLimit["window"],
  account: string,
  previous: string,
  t: Translate,
) {
  if (window === "weekly") {
    return t("Continued on {account} · Claude weekly limit on {previous}", { account, previous });
  }
  if (window === "session") {
    return t("Continued on {account} · Claude 5-hour limit on {previous}", { account, previous });
  }
  return t("Continued on {account} · Claude usage limit on {previous}", { account, previous });
}

const MAX_ACCOUNT_BUTTONS = 3;

export function TerminalLimitCard({ sessionId, live }: { sessionId: string; live: boolean }) {
  const t = useT();
  const entry = useSyncExternalStore(
    terminalLimitStore.subscribe,
    () => terminalLimitStore.getSnapshot().entries[sessionId],
  );
  const prefs = useSyncExternalStore(
    autoContinueSetting.subscribe,
    autoContinueSetting.getSnapshot,
    autoContinueSetting.getSnapshot,
  );
  const codexEnabled = useSyncExternalStore(
    featureFlagStore.subscribe,
    () => featureFlagStore.getSnapshot().codexTerminalLimit,
  );
  const [offered, setOffered] = useState(false);
  const codex = entry?.limit.agentKind === "codex";
  const targets = entry?.targets ?? [];
  const phase = entry?.phase ?? null;
  const showsTargets = !codex && live && (phase === "card" || phase === "failed");
  // Halv offers the automatic continuation once, at the first limit with a
  // target. The same setting serves the Halv chat.
  useEffect(() => {
    if (showsTargets && targets.length > 0 && autoContinueSetting.claimOffer()) {
      setOffered(true);
    }
  }, [showsTargets, targets.length]);
  if (!entry || (codex && (!codexEnabled || !live))) return null;

  const buttons = targets.slice(0, MAX_ACCOUNT_BUTTONS);
  const continueOn = (target: TerminalLimitTarget) => {
    if (!terminalLimitStore.requestContinue(sessionId, target)) {
      terminalLimitStore.update(entry.limit, { phase: "failed", error: t("Open this terminal to continue it.") });
    }
  };
  const dismiss = () => {
    if (entry.paneId) terminalLimitLedger.hide(entry.paneId, entry.limit);
    terminalLimitStore.dismiss(entry.limit);
  };

  return (
    <section
      aria-label={t("Usage limit")}
      className="terminal-limit-card"
      data-terminal-limit={entry.phase}
    >
      <p className="terminal-limit-card-title">{terminalLimitHeadline(entry.limit, t)}</p>
      {entry.phase === "continuing" ? (
        <p className="terminal-limit-card-body" role="status">
          {t("Continuing…")}
        </p>
      ) : null}
      {entry.phase === "failed" && entry.error ? (
        <p className="terminal-limit-card-body" data-error role="alert">
          {entry.error}
        </p>
      ) : null}
      {codex ? (
        <p className="terminal-limit-card-body" role="status">
          {t("This session stays open. Continue in this terminal when you have quota again.")}
        </p>
      ) : null}
      {!codex && entry.phase === "card" && live && targets.length === 0 ? (
        <p className="terminal-limit-card-body" role="status">
          {t("No other Claude account is available. This session stays open.")}
        </p>
      ) : null}
      {offered && !prefs.enabled && showsTargets && targets.length > 0 ? (
        <div className="terminal-limit-card-offer" data-terminal-limit-offer>
          <p className="terminal-limit-card-body">
            {t(
              "Halv can resume this terminal on another eligible Claude subscription. If Claude used tools, you must continue manually.",
            )}
          </p>
          <p className="terminal-limit-card-body">
            {t(
              "Automatically switching accounts with the same provider may violate its terms of service. Enable this only where the provider allows it.",
            )}
          </p>
          <div className="terminal-limit-card-actions">
            <button
              onClick={() => {
                autoContinueSetting.setEnabled(true);
                setOffered(false);
                // The runner checks this limit again with the setting on.
                terminalLimitStore.update(entry.limit, { phase: "checking", targets: [] });
              }}
              type="button"
            >
              {t("Always continue automatically")}
            </button>
            <button onClick={() => setOffered(false)} type="button">
              {t("Not now")}
            </button>
          </div>
        </div>
      ) : null}
      {entry.phase === "continuing" || entry.phase === "checking" ? null : (
        <div className="terminal-limit-card-actions">
          {showsTargets
            ? buttons.map((target, index) => (
                <button
                  data-primary={index === 0 ? "" : undefined}
                  key={target.accountId}
                  onClick={() => continueOn(target)}
                  title={terminalLimitTargetLabel(target, t)}
                  type="button"
                >
                  {terminalLimitTargetLabel(target, t)}
                </button>
              ))
            : null}
          <button onClick={dismiss} type="button">
            {t("Dismiss")}
          </button>
        </div>
      )}
    </section>
  );
}
