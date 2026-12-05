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

// Convert the current conversation through an actual off→on toggle.
export async function enableAgentTerminalsForConversation(page: Page) {
  const toggle = await revealAgentTerminalsSwitch(page);
  if (await toggle.getAttribute("aria-checked") === "true") await toggle.click();
  await (await revealAgentTerminalsSwitch(page)).click();
}
