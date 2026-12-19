import { expect, type Locator } from "@playwright/test";

/** A held Enter or Space on the focused control is canceled and moves nothing. */
export async function expectHeldKeysIgnored(button: Locator) {
  await expect(button).toBeFocused();
  for (const key of ["Enter", " "]) {
    // Synthetic keydowns don't click a button, so check cancellation directly.
    const canceled = await button.evaluate((element, key) => {
      for (let repeat = 0; repeat < 20; repeat += 1) {
        const event = new KeyboardEvent("keydown", {
          key,
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        if (element.dispatchEvent(event)) return false;
      }
      return true;
    }, key);
    expect(canceled).toBe(true);
    await expect(button).toBeFocused();
  }
}
