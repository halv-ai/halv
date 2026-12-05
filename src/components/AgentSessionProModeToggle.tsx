import { useEffect, useState, useSyncExternalStore } from "react";
import {
  agentSessionProModeStore,
  claimAgentSessionProModeHint,
  type GhosttyProbe,
} from "../agentSessions";
import { useT, type Translate } from "../i18n/runtime";

type AgentSessionProModeToggleProps = {
  ghostty: GhosttyProbe | null | undefined;
  variant?: "compact" | "panel";
  showIntroHint?: boolean;
  iconOnly?: boolean;
};

export function AgentSessionProModeToggle({
  ghostty,
  variant = "compact",
  showIntroHint = true,
  iconOnly = false,
}: AgentSessionProModeToggleProps) {
  const t = useT();
  const enabled = useSyncExternalStore(
    agentSessionProModeStore.subscribe,
    agentSessionProModeStore.getSnapshot,
  );
  const caption = proModeCaptionLabel(ghostty, t);
  const proModeTooltip = t(
    "Agent terminals open conversations in a real terminal. Turning them on also switches the current conversation.",
  );
  const title = `${t("Agent terminals")} · ${proModeTooltip} ${caption}.`;
  const [hintOpen, setHintOpen] = useState(false);

  // Pro is on by default; the one-time hint doubles as onboarding for
  // users who never touched the toggle.
  useEffect(() => {
    if (enabled && claimAgentSessionProModeHint()) {
      setHintOpen(showIntroHint);
    }
  }, [enabled, showIntroHint]);

  function toggleProMode() {
    const turningOn = !enabled;
    agentSessionProModeStore.toggle();
    if (turningOn && claimAgentSessionProModeHint()) {
      setHintOpen(showIntroHint);
    }
  }

  const hint = hintOpen && showIntroHint ? (
    <div className="agent-session-pro-hint" role="status">
      <span>
        {t(
          "Agent terminals are on. Conversations open in a terminal with live token savings. Turn them off to use chat.",
        )}
      </span>
      <button
        aria-label={t("Dismiss Agent terminals hint")}
        onClick={() => setHintOpen(false)}
        type="button"
      >
        ×
      </button>
    </div>
  ) : null;

  if (variant === "panel") {
    return (
      <div className="agent-session-header-pro-mode agent-session-pro-toggle-anchor">
        <button
          aria-checked={enabled}
          className="agent-session-pro-toggle"
          onClick={toggleProMode}
          role="switch"
          title={proModeTooltip}
          type="button"
        >
          <span className="agent-session-pro-toggle-copy">
            <strong>{t("New conversation mode")}</strong>
            <small>{proModeStateLabel(enabled, t)}</small>
          </span>
          <span className="agent-session-toggle-track" aria-hidden>
            <span />
          </span>
        </button>
        <p className="agent-session-pro-caption">{caption}</p>
        {hint}
      </div>
    );
  }

  return (
    <div
      className="agent-session-pro-toggle-anchor flex shrink-0 items-center gap-1.5"
      data-composer-pro-mode
      title={title}
    >
      <button
        aria-checked={enabled}
        aria-label={t("Agent terminals")}
        className="composer-pro-toggle"
        onClick={toggleProMode}
        role="switch"
        type="button"
      >
        {iconOnly ? (
          <svg aria-hidden className="composer-pro-toggle-icon" viewBox="0 0 18 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="m2 4 4 4-4 4m6 0h7" />
          </svg>
        ) : <span>{t("Agent terminals")}</span>}
        <span className="agent-session-toggle-track" aria-hidden>
          <span />
        </span>
      </button>
      {hint}
    </div>
  );
}

function proModeCaptionLabel(
  ghostty: GhosttyProbe | null | undefined,
  t: Translate,
) {
  return ghostty?.found && ghostty.applescriptReady
    ? t("New conversations open in Ghostty")
    : t("New conversations open in the built-in terminal");
}

function proModeStateLabel(enabled: boolean, t: Translate) {
  return enabled ? t("On") : t("Off");
}
