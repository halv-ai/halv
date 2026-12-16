import type { AgentSessionMode, GhosttyProbe } from "./agentSessions";
import { readRetiredProMode } from "./retiredProMode.ts";

// Which terminal app opens an agent that has no tab of its own: an agent of
// the Agent sessions panel, and a text conversation that continues in a
// terminal (ADR 0007). An agent tab always uses the built-in terminal.
// The value lives in the localStorage of this viewer.

export type AgentTerminalApp = "ghostty" | "built-in";

export const AGENT_TERMINAL_APP_STORAGE_KEY = "halv.agent-terminal-app";

type AppStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): AppStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Without a choice, Ghostty opens when it is ready, as before the setting.
 * A viewer that had Pro mode off never saw Halv open a Ghostty window, so
 * the built-in terminal is the start value there.
 */
export function readAgentTerminalApp(
  storage: Pick<AppStorage, "getItem"> | null = browserStorage(),
): AgentTerminalApp {
  try {
    const stored = storage?.getItem(AGENT_TERMINAL_APP_STORAGE_KEY);
    if (stored === "ghostty" || stored === "built-in") return stored;
  } catch {
    // Storage can be unavailable in private or restricted webviews.
  }
  return readRetiredProMode(storage) === false ? "built-in" : "ghostty";
}

export function ghosttyIsReady(ghostty: GhosttyProbe | null | undefined) {
  return Boolean(ghostty?.found && ghostty.applescriptReady);
}

/** The terminal that opens now. Ghostty needs its automation (ADR 0007). */
export function agentTerminalMode(
  app: AgentTerminalApp,
  ghostty: GhosttyProbe | null | undefined,
): Exclude<AgentSessionMode, "gui"> {
  return app === "ghostty" && ghosttyIsReady(ghostty)
    ? "terminal_ghostty"
    : "terminal_embedded";
}

export function createAgentTerminalAppStore(
  storage: () => AppStorage | null = browserStorage,
) {
  const listeners = new Set<() => void>();
  let snapshot: AgentTerminalApp | null = null;
  return {
    getSnapshot: (): AgentTerminalApp => {
      snapshot ??= readAgentTerminalApp(storage());
      return snapshot;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    // The choice applies also when the storage refuses the write.
    set: (app: AgentTerminalApp) => {
      try {
        storage()?.setItem(AGENT_TERMINAL_APP_STORAGE_KEY, app);
      } catch {
        // Storage can be unavailable in private or restricted webviews.
      }
      if (snapshot === app) return;
      snapshot = app;
      for (const listener of listeners) listener();
    },
  };
}

export const agentTerminalAppStore = createAgentTerminalAppStore();
