import type { Translate } from "./i18n/runtime.tsx";

/** The refusal of the native side (`AGENT_SLOTS_FULL` in agent_sessions). */
export const AGENT_SLOTS_FULL =
  "All 32 agent sessions are in use. Wait for a chat to finish its reply, or close an agent terminal, then try again.";

/** Translates the refusal inside an error. Other errors stay as they came. */
export function agentErrorText(error: string, t: Translate): string {
  return error.replace(
    AGENT_SLOTS_FULL,
    () => t("All 32 agent sessions are in use. Wait for a chat to finish its reply, or close an agent terminal, then try again."),
  );
}
