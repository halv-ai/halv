import { expect, test, type Page } from "@playwright/test";
import { expectHeldKeysIgnored } from "./heldKeys";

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

test("a clicked shortcut refuses the terminal split chords on macOS", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
  });
  const dialog = await openShortcuts(page);
  const recorder = bindingRow(dialog, "Toggle sidebar").locator("[data-shortcut-recorder]");

  await clickLikeWebKit(page, recorder);
  await page.keyboard.press("Meta+KeyD");
  await expect(dialog.getByRole("alert")).toHaveText("⌘D is already assigned to Split terminal right.");
  await page.keyboard.press("Meta+Shift+KeyD");
  await expect(dialog.getByRole("alert")).toHaveText("⌘⇧D is already assigned to Split terminal down.");
  await expect(recorder).toHaveText("Press keys…");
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

// On macOS, Option composes another character in event.key: Option+Shift+Y
// gives "Á". Chromium on other systems does not, so the test sends the event
// the macOS WebKit view sends (#1086).
test("Option and a letter record the physical key", async ({ page }) => {
  const dialog = await openShortcuts(page);
  const row = bindingRow(dialog, "Toggle sidebar");
  const recorder = row.locator("[data-shortcut-recorder]");

  await clickLikeWebKit(page, recorder);
  await page.evaluate(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Á",
        code: "KeyY",
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(recorder).not.toHaveText("Press keys…");
  await expect(recorder).not.toContainText("Á");
  await expect(recorder).toContainText("Y");

  await dialog.getByRole("button", { name: "Save shortcuts", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Save shortcuts", exact: true })).toBeEnabled();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(row.getByText("custom", { exact: true })).toBeVisible();
  await expect(recorder).toContainText("Y");
});

test("a recording message goes away when the recording ends", async ({ page }) => {
  const dialog = await openShortcuts(page);
  const sidebar = bindingRow(dialog, "Toggle sidebar").locator("[data-shortcut-recorder]");
  const terminal = bindingRow(dialog, "Toggle terminal").locator("[data-shortcut-recorder]");

  await clickLikeWebKit(page, sidebar);
  await page.keyboard.press("Alt+Shift+KeyY");
  await clickLikeWebKit(page, terminal);
  await page.keyboard.press("Alt+Shift+KeyY");
  await expect(dialog.getByRole("alert")).toContainText("is already assigned to Toggle sidebar");
  await page.keyboard.press("Escape");
  await expect(terminal).not.toHaveText("Press keys…");
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  await clickLikeWebKit(page, terminal);
  await page.keyboard.press("Control+KeyC");
  await expect(dialog.getByRole("alert")).toContainText("stays with the terminal");
  await dialog.getByRole("heading", { name: "Keyboard shortcuts", exact: true }).click();
  await expect(terminal).not.toHaveText("Press keys…");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("held Enter and Space leave the shortcuts open, and Escape closes them", async ({ page }) => {
  const dialog = await openShortcuts(page);
  const close = dialog.getByRole("button", { name: "Close keyboard shortcuts", exact: true });
  await close.focus();
  await expectHeldKeysIgnored(close);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
