import { expect, test, type Page } from "@playwright/test";
import { continueInTerminal } from "./continueInTerminal";

// The terminal of an agent without its own tab (ADR 0007): the "Agent
// terminal app" setting selects Ghostty or the built-in terminal. Ghostty is
// ready in this harness, so only the setting can select the built-in one.
const HARNESS_URL = "/ux-audit.html?scenario=normal";

async function openConversation(page: Page) {
  const row = page.locator(".group button", { hasText: "Audit agent refactor" }).first();
  await row.waitFor({ timeout: 30_000 });
  await row.click();
  return page.locator("[data-app-header]").getByLabel("Workspace and application menu");
}

async function openTerminalSetting(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^Preferences/ }).click();
  return {
    dialog,
    choice: dialog.getByRole("group", { name: "Agent terminal app", exact: true }),
  };
}

test("a text conversation continues in the terminal that the setting selects", async ({ page }) => {
  await page.goto(HARNESS_URL);
  const menu = await openConversation(page);
  const action = page.locator("[data-continue-in-terminal]");
  await menu.press("Enter");
  await expect(action).toHaveAttribute("title", "Opens in Ghostty");
  await page.keyboard.press("Escape");

  const { dialog, choice } = await openTerminalSetting(page);
  await expect(choice.getByRole("radio", { name: "Ghostty", exact: true })).toBeChecked();
  await choice.getByRole("radio", { name: "Built-in terminal", exact: true }).check();
  await dialog.getByRole("button", { name: "Close", exact: true }).click();

  // The choice stays after a restart of the app.
  await page.reload();
  const menuAfterReload = await openConversation(page);
  await menuAfterReload.press("Enter");
  await expect(action).toHaveAttribute("title", "Opens in the built-in terminal");
  await continueInTerminal(page);

  await page.getByPlaceholder(/describe a task|message/i).first().fill("Continue here");
  await page.getByRole("button", { name: "Send" }).first().click();
  await expect(page.locator(".terminal-pane")).toHaveCount(1, { timeout: 15_000 });
});

for (const [saved, app] of [["false", "Built-in terminal"], ["true", "Ghostty"]] as const) {
  test(`a viewer with the retired Pro mode "${saved}" starts with ${app}`, async ({ page }) => {
    await page.addInitScript((value) => {
      localStorage.setItem("halv.agent-session-pro-mode", value);
    }, saved);
    await page.goto(HARNESS_URL);
    await openConversation(page);
    const { choice } = await openTerminalSetting(page);
    await expect(choice.getByRole("radio", { name: app, exact: true })).toBeChecked();
  });
}

// Ghostty exists only on macOS, and elsewhere the built-in terminal always
// opens, so Settings offers the choice only on a Mac.
for (const platform of ["Win32", "Linux x86_64"] as const) {
  test(`Settings hides the agent terminal app on ${platform}`, async ({ page }) => {
    await page.addInitScript((value) => {
      Object.defineProperty(Navigator.prototype, "platform", { get: () => value });
    }, platform);
    await page.goto(HARNESS_URL);
    await openConversation(page);
    const { dialog, choice } = await openTerminalSetting(page);
    await expect(dialog.getByRole("heading", { name: "Theme" })).toBeVisible();
    await expect(choice).toHaveCount(0);
    await expect(dialog.locator("[data-agent-terminal-app]")).toBeHidden();
  });
}
