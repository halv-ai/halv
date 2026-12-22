import type { Page } from "@playwright/test";

/**
 * Gives Shift+Tab the key name that WebKitGTK reports in the Linux app:
 * "Unidentified", with the code "Tab" and the key code 9. Call it before the
 * page opens.
 */
export async function useWebKitGtkShiftTab(page: Page) {
  await page.addInitScript(() => {
    const native = Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, "key")!;
    Object.defineProperty(KeyboardEvent.prototype, "key", {
      ...native,
      get(this: KeyboardEvent) {
        const name = native.get!.call(this) as string;
        return name === "Tab" && this.shiftKey ? "Unidentified" : name;
      },
    });
  });
}
