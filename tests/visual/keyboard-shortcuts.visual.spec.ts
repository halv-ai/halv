import { expect, test, type Page } from "@playwright/test";

async function openShortcuts(page: Page) {
  await page.goto("/ux-audit.html?state=marketing-app-dark");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: /^Preferences/ }).click();
  await settings.getByRole("button", { name: "Open keyboard shortcuts", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

// The macOS WKWebView does not focus a <button> on a mouse click. Clear the
// focus after each click, as there, so the recording cannot rely on it (#1065).
async function clickLikeWebKit(page: Page, target: ReturnType<Page["locator"]>) {
  await target.click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

function bindingRow(dialog: ReturnType<Page["locator"]>, label: string) {
  return dialog
    .locator("div.rounded-lg")
    .filter({ has: dialog.page().getByText(label, { exact: true }) });
}

test("a clicked shortcut records keys without button focus", async ({ page }) => {
  const dialog = await openShortcuts(page);
  const row = bindingRow(dialog, "Toggle sidebar");
  const recorder = row.locator("[data-shortcut-recorder]");

  await clickLikeWebKit(page, recorder);
  await expect(recorder).toHaveText("Press keys…");
  await page.keyboard.press("Alt+Shift+KeyY");
  await expect(recorder).not.toHaveText("Press keys…");
  await expect(row.getByText("custom", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("a clicked shortcut still refuses terminal keys and conflicts", async ({ page }) => {
  const dialog = await openShortcuts(page);
  const sidebar = bindingRow(dialog, "Toggle sidebar").locator("[data-shortcut-recorder]");
  const terminal = bindingRow(dialog, "Toggle terminal").locator("[data-shortcut-recorder]");

  await clickLikeWebKit(page, sidebar);
  await page.keyboard.press("Control+KeyC");
  await expect(dialog.getByRole("alert")).toContainText("stays with the terminal");
  await expect(sidebar).toHaveText("Press keys…");

  await page.keyboard.press("Alt+Shift+KeyY");
  await expect(sidebar).not.toHaveText("Press keys…");
  await clickLikeWebKit(page, terminal);
  await page.keyboard.press("Alt+Shift+KeyY");
  await expect(dialog.getByRole("alert")).toContainText("is already assigned to Toggle sidebar");
  await expect(terminal).toHaveText("Press keys…");
});

test("a click outside ends the recording", async ({ page }) => {
  const dialog = await openShortcuts(page);
  const recorder = bindingRow(dialog, "Toggle sidebar").locator("[data-shortcut-recorder]");

  await clickLikeWebKit(page, recorder);
  await expect(recorder).toHaveText("Press keys…");
  await dialog.getByRole("heading", { name: "Keyboard shortcuts", exact: true }).click();
  await expect(recorder).not.toHaveText("Press keys…");
  await page.keyboard.press("Alt+Shift+KeyY");
  await expect(dialog.getByText("custom", { exact: true })).toHaveCount(0);
});
