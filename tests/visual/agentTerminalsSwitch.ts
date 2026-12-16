import { expect, type Page } from "@playwright/test";

export async function revealAgentTerminalsSwitch(page: Page) {
  const header = page.locator("[data-app-header]");
  const toggle = header.getByRole("switch", { name: "Agent terminals", exact: true });
  if (!await toggle.isVisible()) {
    await header.locator("summary").first().press("Enter");
  }
  await expect(toggle).toBeVisible();
  return toggle;
}

// Move the open chat conversation to a terminal.
export async function enableAgentTerminalsForConversation(page: Page) {
  const toggle = await revealAgentTerminalsSwitch(page);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
}

// The default for new conversations. The user sets it in the Agent sessions
// panel. An open conversation keeps its mode.
export async function setTerminalDefault(page: Page, enabled: boolean) {
  await page.evaluate(async (enabled) => {
    const { agentSessionProModeStore } = await import("/src/agentSessions.ts");
    agentSessionProModeStore.set(enabled);
  }, enabled);
}
