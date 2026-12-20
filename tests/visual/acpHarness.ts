import { expect, type Page } from "@playwright/test";
import { strip, treeRow } from "./workspaceTabsProbe";

export async function openAcpChoice(page: Page, enabled: boolean) {
  const flags = "projectTree,workspaceTabs,shellTabs" + (enabled ? ",acpProvider" : "");
  await page.goto(`/ux-audit.html?state=workspace-tabs-dark&flags=${flags}&sidebar=projects&ghostty=off`);
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  await treeRow(page, "workspace:primary-1").click();
  return showChoice(page);
}

export async function showChoice(page: Page) {
  await strip(page).getByRole("button", { name: "New tab" }).click();
  const menu = page.getByRole("menu", { name: "New tab" });
  await expect(menu).toBeVisible();
  return menu.getByRole("menuitem", { name: "ACP agent (experimental)" });
}

export async function connections(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^AI connections/ }).click();
  await expect(dialog.getByRole("region", { name: "Codex", exact: true })).toBeVisible();
  return dialog.getByRole("textbox", { name: "ACP agent command" });
}

export async function answerInAcpChat(page: Page) {
  const command = await connections(page);
  await expect(command).toBeVisible();
  await command.fill("gemini --experimental-acp");
  await command.press("Enter");
  await expect.poll(() => page.evaluate(async () => {
    const api = (window as typeof window & { __TAURI_INTERNALS__: { invoke(name: string): Promise<{ acpCommand: string }> } }).__TAURI_INTERNALS__;
    return (await api.invoke("preferences_get")).acpCommand;
  })).toBe("gemini --experimental-acp");
  await page.getByRole("dialog", { name: "Settings", exact: true }).getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByText("Set the ACP agent command in Settings → AI connections.")).toHaveCount(0);
  await (await showChoice(page)).click();
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(box).toHaveAttribute("placeholder", /^Describe a task for /);
  await box.fill("What languages does this project use? Run the tests if you can.");
  await box.press("Enter");
  await expect(page.getByText("The project uses TypeScript and Rust.")).toBeVisible();
  await expect(page.getByText(/The ACP agent asked for permission to run npm test.*request was declined/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" }).first()).toBeVisible();
  await expect.poll(() => page.evaluate(() =>
    (window as typeof window & { __harnessChatSends?: unknown[] }).__harnessChatSends?.at(-1),
  )).toMatchObject({ agentBackend: "acp_session", model: "acp" });
}

export async function checkComposerChoice(page: Page, enabled: boolean) {
  await page.getByRole("menuitem", { name: /Text conversation/ }).click();
  const options = page.getByRole("button", { name: /^Response options/ }).first();
  const dialog = page.getByRole("dialog", { name: "Response options" });
  await expect(async () => {
    await options.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 10000 });
  const acp = dialog.locator('option[value="acp"]');
  await expect(acp).toHaveCount(enabled ? 1 : 0);
  if (enabled) await expect(acp).toHaveText("ACP agent (experimental)");
  await page.keyboard.press("Escape");
}
