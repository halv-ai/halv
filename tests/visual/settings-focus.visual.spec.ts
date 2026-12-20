import { expect, test } from "@playwright/test";
import { openVisualState } from "./capture";
import { answerPairing, openMobileSettings } from "./settingsFocus";

test("Settings wraps Tab between Close and Developer options", async ({ page }) => {
  const settings = await openMobileSettings(page, "off");
  const close = settings.getByRole("button", { name: "Close", exact: true });
  const last = settings.locator("summary").filter({ hasText: "Developer options" });
  await expect(last).toBeVisible();
  await close.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(last).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
});

test("Escape on the Settings section leaves Savings open until the next Escape", async ({ page }) => {
  await openVisualState(page, "chat-active");
  await page.getByRole("region", { name: "Status bar" }).getByRole("button", { name: /saved/ }).click();
  const drawer = page.locator("#savings-drawer");
  const trigger = drawer.getByRole("button", { name: "Close savings" });
  await trigger.focus();
  await page.keyboard.press("ControlOrMeta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.focus();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(drawer).toBeVisible();
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
});

test("Escape with focus outside Settings leaves Savings open under it", async ({ page }) => {
  await openVisualState(page, "chat-active");
  await page.getByRole("region", { name: "Status bar" }).getByRole("button", { name: /saved/ }).click();
  const drawer = page.locator("#savings-drawer");
  await drawer.getByRole("button", { name: "Close savings" }).focus();
  await page.keyboard.press("ControlOrMeta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator("body")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(settings).toBeVisible();
  await expect(drawer).toBeVisible();
});

test("Settings takes focus and returns it to the workspace menu on Escape", async ({ page }) => {
  await openVisualState(page, "chat-active");
  const menu = page.getByLabel("Workspace and application menu", { exact: true });
  await menu.click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings.getByRole("button", { name: "Close", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
});

for (const answer of ["Allow", "Deny"] as const) {
  test(`clicking ${answer} restores a visible ring on Mobile remote`, async ({ page }) => {
    const settings = await answerPairing(page, answer);
    await settings.getByRole("button", { name: /^Mobile/ }).click();
    await expect(settings.getByRole("switch", { name: "Mobile remote" })).not.toHaveAttribute("data-focus-restored");
  });
}
