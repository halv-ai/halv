import { expect, type Page } from "@playwright/test";

/** Moves the open text conversation to the terminal of its agent, from the
 *  "•••" menu of the header. The next send opens the terminal. */
export async function continueInTerminal(page: Page) {
  const header = page.locator("[data-app-header]");
  const action = header.getByRole("button", { name: "Continue in terminal", exact: true });
  if (!await action.isVisible()) {
    await header.getByLabel("Workspace and application menu").press("Enter");
  }
  await action.click();
  // The action leaves with the text conversation.
  await expect(action).toHaveCount(0);
}
