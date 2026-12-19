import { expect, test, type Locator } from "@playwright/test";
import { openVisualState } from "./capture";

async function expectHeldKeysIgnored(button: Locator) {
  await expect(button).toBeFocused();
  for (const key of ["Enter", " "]) {
    // Synthetic keydowns don't click a button, so check cancellation directly.
    const canceled = await button.evaluate((element, key) => {
      for (let repeat = 0; repeat < 20; repeat += 1) {
        const event = new KeyboardEvent("keydown", {
          key,
          repeat: true,
          bubbles: true,
          cancelable: true,
        });
        if (element.dispatchEvent(event)) return false;
      }
      return true;
    }, key);
    expect(canceled).toBe(true);
    await expect(button).toBeFocused();
  }
}

test("held Enter and Space leave the savings receipt open", async ({ page }) => {
  await openVisualState(page, "chat-active");
  const bar = page.getByRole("region", { name: "Status bar", exact: true });
  await bar.getByRole("button", { name: /saved/ }).click();
  await page.locator("#savings-drawer").getByRole("button", { name: "Share", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Share savings" });
  await expectHeldKeysIgnored(dialog.getByRole("button", { name: "Close", exact: true }).first());
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("held Enter and Space leave the command palette open", async ({ page }) => {
  await openVisualState(page, "chat-active");
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  // The search box takes the focus once the palette opens.
  await expect(palette.getByRole("combobox", { name: "Search commands" })).toBeFocused();
  const close = palette.getByRole("button", { name: "Close command palette" });
  await close.focus();
  await expectHeldKeysIgnored(close);
  await expect(palette).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(close).not.toBeFocused();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
});

test("held Enter and Space leave the brief sharing question unanswered", async ({ page }) => {
  // The prompt state's bootstrap often ends on the card, so ask again once the
  // card has settled.
  await openVisualState(page, "brief-sharing-card-dark");
  await page.evaluate(async () => {
    const { briefSharingGate } = (await import(
      // @ts-expect-error The dev server serves the source module.
      "/src/briefSharingGate.ts"
    )) as typeof import("../../src/briefSharingGate.ts");
    briefSharingGate.noteUserInput();
    void briefSharingGate.beforeLaunch("agent_terminal_create", { agentKind: "claude" });
  });
  const prompt = page.getByTestId("brief-sharing-prompt");
  await expect(prompt).toBeVisible();
  const allow = prompt.getByRole("button", { name: "Allow" });
  await expectHeldKeysIgnored(allow);
  await expect(prompt).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(prompt.getByRole("link", { name: "Learn more" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(allow).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
});
