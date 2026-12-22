import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

type RequestWindow = Window & {
  __harnessSettingsRequest?: boolean;
  __harnessSettingsShortcutPaused?: boolean;
};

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

test("a terminal that shows behind Settings does not take the focus", async ({ page }) => {
  await page.addInitScript(() => {
    (window as RequestWindow).__harnessSettingsRequest = true;
  });
  await page.goto("/ux-audit.html?state=marketing-app-dark&flags=projectTree,workspaceTabs,shellTabs&ghostty=off");
  await expect(
    page.locator('.conversation-mode-surface .terminal-pane[data-terminal-scene-complete="true"]'),
  ).toHaveCount(3, { timeout: 20_000 });
  await expect(settingsPanel(page)).toBeVisible();
  await expect(settingsPanel(page).locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(settingsPanel(page)).toBeHidden();
  await expect(page.locator(".terminal-pane :focus")).toHaveCount(1);
});

test("the Settings menu item has no key while the shortcuts panel records", async ({ page }) => {
  const paused = () =>
    page.evaluate(() => (window as RequestWindow).__harnessSettingsShortcutPaused ?? false);
  await openVisualState(page, "chat-active");
  expect(await paused()).toBe(false);
  await page.keyboard.press("ControlOrMeta+Shift+/");
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(shortcuts).toBeVisible();
  await expect.poll(paused).toBe(true);
  await page.keyboard.press("Escape");
  await expect(shortcuts).toBeHidden();
  await expect.poll(paused).toBe(false);
});
