import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

type RequestWindow = Window & { __harnessSettingsRequest?: boolean };

/** Does what Rust does for the Settings item of the macOS app menu. */
async function chooseSettingsInAppMenu(page: Page) {
  await page.evaluate(async () => {
    (window as RequestWindow).__harnessSettingsRequest = true;
    const modulePath = "/src/harness/mock-ipc.ts";
    const harness = (await import(modulePath)) as {
      emitHarnessEvent(event: string, payload: unknown): Promise<void>;
    };
    await harness.emitHarnessEvent("halv://menu/settings", null);
  });
}

const settingsPanel = (page: Page) => page.getByRole("dialog", { name: "Settings", exact: true });

test("the app menu opens Settings and a second request keeps it open", async ({ page }) => {
  await openVisualState(page, "chat-active");
  await chooseSettingsInAppMenu(page);
  await expect(settingsPanel(page)).toBeVisible();
  await chooseSettingsInAppMenu(page);
  await expect(settingsPanel(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settingsPanel(page)).toBeHidden();
});

test("a Settings request from before the page loads opens Settings one time", async ({ page }) => {
  await page.addInitScript(() => {
    (window as RequestWindow).__harnessSettingsRequest = true;
  });
  await openVisualState(page, "chat-active");
  await expect(settingsPanel(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settingsPanel(page)).toBeHidden();
});

test("the app menu replaces the keyboard shortcuts panel with Settings", async ({ page }) => {
  await openVisualState(page, "chat-active");
  await page.keyboard.press("ControlOrMeta+Shift+/");
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(shortcuts).toBeVisible();
  await chooseSettingsInAppMenu(page);
  await expect(settingsPanel(page)).toBeVisible();
  await expect(shortcuts).toBeHidden();
});
