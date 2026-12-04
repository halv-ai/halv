// The usage limit card of one Claude pane (#126). It sits in the pane
// header, under the toolbar. It names the limit and its reset, and it
// offers each target: another Claude account (the same session resumes in
// this pane) or Codex (a new session in this pane with a short context).
// Without a target, it shows only the limit and the reset time.
import { useEffect, useState, useSyncExternalStore } from "react";
import { autoContinueSetting } from "../agentAutoContinue";
import { formatDateTime, useT, type Translate } from "../i18n/runtime";
import {
  terminalLimitStore,
  type TerminalLimitTarget,
  type TerminalUsageLimit,
} from "../terminalLimitContinue";
import { currentTerminalLimitTargets } from "../useTerminalLimitRunner";
import { useWalletSnapshot } from "./AccountWallet";
import "./TerminalLimitCard.css";

/** "Claude hit its weekly limit · resets Dec 9, 12:00 PM" */
export function terminalLimitHeadline(
  limit: Pick<TerminalUsageLimit, "window" | "resetsAt">,
  t: Translate,
) {
  const date = formatDateTime(limit.resetsAt, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  if (limit.window === "weekly") return t("Claude hit its weekly limit · resets {date}", { date });
  if (limit.window === "session") return t("Claude hit its 5-hour limit · resets {date}", { date });
  return t("Claude hit its usage limit · resets {date}", { date });
}

export function terminalLimitTargetLabel(target: TerminalLimitTarget, t: Translate) {
  if (target.kind === "claudeAccount") {
    return t("Continue on {account}", { account: target.email });
  }
  return t("Continue in Codex");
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

/** The dim scrollback line of a pane that continued in Codex. */
export function terminalLimitAgentNote(window: TerminalUsageLimit["window"], t: Translate) {
  if (window === "weekly") return t("Claude hit its weekly limit · continued in Codex");
  if (window === "session") return t("Claude hit its 5-hour limit · continued in Codex");
  return t("Claude hit its usage limit · continued in Codex");
}

const MAX_ACCOUNT_BUTTONS = 3;

export function TerminalLimitCard({ sessionId }: { sessionId: string }) {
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
  // The targets follow the wallet.
  useWalletSnapshot();
  const [offered, setOffered] = useState(false);
  const targets = entry ? currentTerminalLimitTargets(sessionId) : [];
  const phase = entry?.phase ?? null;
  const showsTargets = phase === "card" || phase === "failed";
  // Halv offers the automatic continuation once, at the first limit with a
  // target. The same setting serves the Halv chat.
  useEffect(() => {
    if (showsTargets && targets.length > 0 && autoContinueSetting.claimOffer()) {
      setOffered(true);
    }
  }, [showsTargets, targets.length]);
  if (!entry) return null;

  const claudeTargets = targets
    .filter((target) => target.kind === "claudeAccount")
    .slice(0, MAX_ACCOUNT_BUTTONS);
  const agentTargets = targets.filter((target) => target.kind === "agent");
  const buttons = [...claudeTargets, ...agentTargets];
  const continueOn = (target: TerminalLimitTarget) => {
    if (!terminalLimitStore.requestContinue(sessionId, target)) {
      terminalLimitStore.setPhase(
        sessionId,
        "failed",
        t("Open this terminal to continue it."),
      );
    }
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
      {offered && !prefs.enabled && showsTargets ? (
        <div className="terminal-limit-card-offer" data-terminal-limit-offer>
          <p className="terminal-limit-card-body">
            {t(
              "Halv can send a shortened request, recent context, and any partial answer to another account or provider. It never falls back to a paid API. If the agent used tools, you must continue manually.",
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
                terminalLimitStore.setPhase(sessionId, "checking");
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
                  key={`${target.kind}:${target.accountId}`}
                  onClick={() => continueOn(target)}
                  title={terminalLimitTargetLabel(target, t)}
                  type="button"
                >
                  {terminalLimitTargetLabel(target, t)}
                </button>
              ))
            : null}
          <button onClick={() => terminalLimitStore.dismiss(sessionId)} type="button">
            {t("Dismiss")}
          </button>
        </div>
      )}
    </section>
  );
}
