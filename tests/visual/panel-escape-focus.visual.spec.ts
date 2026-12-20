import { expect, test } from "@playwright/test";
import { openWorkspaceTabsWithShells } from "./workspaceTabsProbe";

for (const [item, title] of [
  ["Agent sessions", "Agent sessions"],
  ["Local environments", "Local environments"],
  ["Import sessions…", "Import sessions"],
]) {
  test(`${title} takes focus and returns it to the workspace menu on Escape`, async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    const menu = page.getByLabel("Workspace and application menu", { exact: true });
    await menu.press("Enter");
    await page.getByRole("button", { name: item, exact: true }).press("Enter");

    const dialog = page.getByRole("dialog", { name: title, exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(menu).toBeFocused();
  });
}

test("Escape from Keyboard shortcuts returns focus to Commands", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  const commands = page.getByRole("button", { name: "Commands", exact: true });
  await commands.press("Enter");
  const search = page.getByRole("combobox", { name: "Search commands" });
  await expect(search).toBeFocused();
  await search.fill("shortcuts");
  await search.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  await expect(dialog).toBeVisible();
  await expect(search).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(commands).toBeFocused();
});
