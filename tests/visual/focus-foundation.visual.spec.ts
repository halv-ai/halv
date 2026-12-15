import { expect, test, type Locator, type Page } from "@playwright/test";
import { openVisualState } from "./capture";
import { openWorkspaceTabsWithShells } from "./workspaceTabsProbe";

async function openChat(page: Page, theme: "light" | "dark") {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await openVisualState(page, "chat-chatgpt-only", `theme=${theme}`);
}

async function expectRing(target: Locator, accent: string, offset = "2px") {
  await expect(target).toHaveCSS("outline-style", "solid");
  await expect(target).toHaveCSS("outline-width", "2px");
  await expect(target).toHaveCSS("outline-color", accent);
  await expect(target).toHaveCSS("outline-offset", offset);
}

const accents = {
  light: "rgb(168, 72, 47)",
  dark: "rgb(220, 114, 87)",
} as const;

for (const theme of ["light", "dark"] as const) {
  test(`application menu trigger has a keyboard ring but no mouse ring (${theme})`, async ({ page }) => {
    await openChat(page, theme);
    const trigger = page.getByLabel("Workspace and application menu", { exact: true });
    const unfocusedShadow = await trigger.evaluate((node) => getComputedStyle(node).boxShadow);

    await trigger.click();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveCSS("outline-style", "none");
    await expect(trigger).toHaveCSS("box-shadow", unfocusedShadow);

    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(trigger).toBeFocused();
    await expectRing(trigger, accents[theme]);
    await expect(trigger).toHaveCSS("box-shadow", unfocusedShadow);
  });

  test(`composer shows one accent ring and still accepts native text input (${theme})`, async ({ page }) => {
    await openChat(page, theme);
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    // The textarea is inside a positioning wrapper inside the composer card.
    const card = composer.locator("xpath=../..");
    await page.getByRole("searchbox", { name: "Search conversations" }).focus();
    const unfocusedShadow = await card.evaluate((node) => getComputedStyle(node).boxShadow);

    // Editable fields can match :focus-visible even on click. Keep that
    // browser behavior; neither the field nor its card should gain a shadow ring.
    await composer.click();
    await expect(composer).toBeFocused();
    // The ring sits inside the field, so the composer card does not clip it.
    await expectRing(composer, accents[theme], "-2px");
    await expect(composer).toHaveCSS("box-shadow", "none");
    await expect(card).toHaveCSS("box-shadow", unfocusedShadow);
    await page.keyboard.type("focus probe");
    await expect(composer).toHaveValue("focus probe");
  });
}

test("keyboard focus outlines the tree row and its portal menu item, not the tree branch", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  const item = page.locator('[role="treeitem"][data-tree-key="workspace:audit-wt-login"]');
  const row = item.locator(":scope > .project-tree-row");
  await item.focus();
  await expect(item).toBeFocused();
  await expect(item).toHaveCSS("outline-style", "none");
  await expectRing(row, accents.dark, "-2px");
  await expect(row).toHaveCSS("box-shadow", "none");

  await page.keyboard.press("Shift+F10");
  const menu = page.getByRole("menu").first();
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  const entry = menu.getByRole("menuitem", { name: "New terminal here", exact: true });
  await page.keyboard.press("ArrowDown");
  await expect(entry).toBeFocused();
  await expectRing(entry, accents.dark, "-2px");
  await expect(entry).toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});

test("the terminal helper textbox does not pick up the app outline", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  const helper = page.locator('.conversation-mode-surface[data-active="true"] .xterm-helper-textarea');
  await helper.focus();
  await expect(helper).toBeFocused();
  expect(await helper.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
  // Chromium may expose its own outline for the hidden textarea. Only
  // the app's solid accent outline must be absent here.
  await expect(helper).not.toHaveCSS("outline-style", "solid");
});