import { useEffect, useState, useSyncExternalStore } from "react";
import {
  agentSessionProModeStore,
  claimAgentSessionProModeHint,
  type GhosttyProbe,
} from "../agentSessions";
import { useT, type Translate } from "../i18n/runtime";

type AgentSessionProModeToggleProps = {
  ghostty: GhosttyProbe | null | undefined;
  /** The mode of the visible tab. */
  enabled: boolean;
  /** The conversation already runs in a terminal and cannot go back to chat. */
  locked: boolean;
  onChange: (enabled: boolean) => void;
  showIntroHint?: boolean;
  iconOnly?: boolean;
};

/** The terminal switch of the visible tab. It never changes another tab. */
export function AgentSessionProModeToggle({
  ghostty,
  enabled,
  locked,
  onChange,
  showIntroHint = true,
  iconOnly = false,
}: AgentSessionProModeToggleProps) {
  const t = useT();
  const caption = proModeCaptionLabel(ghostty, t);
  const tooltip = locked
    ? t("This conversation runs in a terminal. To use chat, start a text conversation.")
    : t("Run the agent of this tab in a real terminal. Other tabs do not change.");
  const title = `${t("Agent terminals")} · ${tooltip} ${caption}.`;
  const [hintOpen, setHintOpen] = useState(false);

  // Terminals are the default. The one-time hint explains the first one.
  useEffect(() => {
    if (enabled && claimAgentSessionProModeHint()) {
      setHintOpen(showIntroHint);
    }
  }, [enabled, showIntroHint]);

  const hint = hintOpen && showIntroHint ? (
    <div className="agent-session-pro-hint" role="status">
      <span>
        {t(
          "This conversation runs in a terminal with live token savings. To use chat, start a text conversation.",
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
        disabled={locked}
        onClick={() => onChange(!enabled)}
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

/** The default for new conversations, in the Agent sessions panel. */
export function NewConversationModeSwitch({
  ghostty,
}: Pick<AgentSessionProModeToggleProps, "ghostty">) {
  const t = useT();
  const enabled = useSyncExternalStore(
    agentSessionProModeStore.subscribe,
    agentSessionProModeStore.getSnapshot,
  );
  return (
    <div className="agent-session-header-pro-mode agent-session-pro-toggle-anchor">
      <button
        aria-checked={enabled}
        className="agent-session-pro-toggle"
        onClick={() => agentSessionProModeStore.toggle()}
        role="switch"
        title={t("The default for new conversations. Open conversations do not change.")}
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
      <p className="agent-session-pro-caption">{proModeCaptionLabel(ghostty, t)}</p>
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
