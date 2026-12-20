import { expect, type Page } from "@playwright/test";

/**
 * Opens the command menu with its shortcut and returns its search box.
 *
 * A focused terminal takes the same chord to clear itself, and a tab change
 * focuses its terminal pane a few frames later, so that focus can land after
 * the blur and take the chord. The chord is pressed again until the menu
 * shows. It is never pressed while the menu shows, because it toggles.
 */
export async function openCommandMenu(page: Page) {
  const search = page
    .getByRole("combobox", { name: "Search commands" })
    .or(page.getByRole("textbox", { name: "Search commands" }));
  await expect(async () => {
    if (!(await search.isVisible())) {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press("ControlOrMeta+k");
    }
    await expect(search).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  return search;
}
