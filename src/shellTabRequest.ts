// "Open in tab" of a terminal (ADR 0020) can wait a long time for a locked
// database. These rules say if the user still waits for the terminal then.

import type { TabKey } from "./workspaceTabs.ts";

/** What the user looks at. */
export type ShellTabRequestView = {
  /** The number of the last "Open in tab" request. */
  request: number;
  /** The chat visit. It changes when the user goes to another tab and also
   *  when they come back. */
  visit: number;
  /** Dot, Settings or the browser view hides the terminal panes. */
  covered: boolean;
};

/** True when the new tab can take the screen and the keyboard. */
export function shellTabMayShow(
  start: ShellTabRequestView,
  now: ShellTabRequestView & { shownKey: TabKey | null },
  key: TabKey,
) {
  if (now.request !== start.request) return false;
  if (now.covered && !start.covered) return false;
  return now.visit === start.visit || now.shownKey === key;
}
