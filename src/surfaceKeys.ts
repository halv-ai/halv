import {
  eventMatchesAction,
  isAssignedRecentTabChord,
  type KeyboardEventLike,
  type KeyboardShortcutOverrides,
} from "./shortcuts.ts";

// The chords that the composer and a terminal take before the app does. Both
// components run what these functions return. Plain keys such as Enter, the
// arrows and Escape stay in the components.

export type ComposerKeyAction = "toggle-plan";

export function composerKeyAction(
  event: KeyboardEventLike,
  overrides: KeyboardShortcutOverrides,
  platform?: string,
): ComposerKeyAction | null {
  return eventMatchesAction(event, "composer.toggle_plan", overrides, platform)
    ? "toggle-plan"
    : null;
}

export type TerminalKeyAction =
  | { type: "split"; direction: "vertical" | "horizontal" }
  | { type: "cycle"; offset: -1 | 1 }
  | { type: "clear" }
  /** The app listener takes the event. The program must not get it. */
  | { type: "leave-to-app" };

export function terminalKeyAction(
  event: KeyboardEventLike,
  overrides: KeyboardShortcutOverrides,
  platform?: string,
): TerminalKeyAction | null {
  const matches = (id: string) => eventMatchesAction(event, id, overrides, platform);
  if (matches("terminal.split_vertical")) return { type: "split", direction: "vertical" };
  if (matches("terminal.split_horizontal")) return { type: "split", direction: "horizontal" };
  if (matches("workspace.previous_terminal_tab")) return { type: "cycle", offset: -1 };
  if (matches("workspace.next_terminal_tab")) return { type: "cycle", offset: 1 };
  // The command menu shares this chord. The focused terminal keeps it.
  if (matches("workspace.clear_terminal")) return { type: "clear" };
  if (isAssignedRecentTabChord(event, overrides, platform)) return { type: "leave-to-app" };
  return null;
}
