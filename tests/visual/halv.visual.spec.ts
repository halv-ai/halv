import { expect, test } from "@playwright/test";
import { VISUAL_STATE_NAMES } from "../../src/harness/states";
import { openVisualState } from "./capture";

// With the same layout, Chromium sometimes paints the usage bars of the
// open Claude popover one device pixel apart: about 700 pixels on the
// fills of the 5h and 7d bars. This state allows a little more than that.
const MAX_DIFF_PIXELS: Partial<Record<(typeof VISUAL_STATE_NAMES)[number], number>> = {
  "status-bar-wallet": 800,
};

// A first launch has no usage events answer yet (ADR 0021), so the welcome
// screen shows the consent card. Without the parameter the harness answers
// "on" for the welcome state, and the card is replaced by its status line.
const STATE_QUERY: Partial<Record<(typeof VISUAL_STATE_NAMES)[number], string>> = {
  welcome: "consent=unset",
};

for (const state of VISUAL_STATE_NAMES) {
  test(state, async ({ page }) => {
    await openVisualState(page, state, STATE_QUERY[state]);
    await expect(page).toHaveScreenshot(`${state}.png`, {
      maxDiffPixels: MAX_DIFF_PIXELS[state] ?? 0,
    });
  });
}
