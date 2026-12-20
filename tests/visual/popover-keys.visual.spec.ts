import { expect, test } from "@playwright/test";
import { AGENT_STATUS_SESSION_IDS as IDS } from "../../src/harness/agent-status.ts";
import { openVisualState } from "./capture";
import { expectHeldKeysIgnored } from "./heldKeys";

// These popovers are dialogs that close on Escape from a document listener
// outside the component that draws them, so the guard has to hold there.

test("held Enter and Space leave the attention queue popover open", async ({ page }) => {
  await openVisualState(page, "agent-status-dark");
  // The focused pane is left out of the queue; look at the working one so
  // the dock has more rows than it shows.
  const working = page.locator(`.terminal-pane[data-terminal-session-id="${IDS.working}"]`);
  await working.locator(".terminal-pane-header").click();
  const more = page.locator('[data-attention-queue="dock"] [data-attention-more]');
  await more.click();
  const popover = page.locator("[data-attention-queue-popover]");
  await expect(popover).toBeVisible();
  const row = popover.locator("[data-attention-row] button").first();
  await row.focus();
  await expectHeldKeysIgnored(row);
  await expect(popover).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(more).toBeFocused();
});

test("held Enter and Space leave the project switcher open", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await openVisualState(page, "chat-active");
  const trigger = page
    .getByRole("complementary", { name: "Conversation navigation" })
    .getByRole("button", { name: / Project / });
  await trigger.click();
  const switcher = page.getByRole("dialog", { name: "Project switcher" });
  // The key that opened the switcher can still be down on its trigger.
  await expectHeldKeysIgnored(trigger);
  await expect(switcher).toBeVisible();
  const noProject = switcher.getByRole("button", { name: /No project Plain chat/ });
  await noProject.focus();
  await expectHeldKeysIgnored(noProject);
  await expect(switcher).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(switcher).toHaveCount(0);
});

test("held Enter and Space leave the plan usage popover open", async ({ page }) => {
  await openVisualState(page, "account-restart-dark");
  const pill = page.locator('[data-status-provider="codex"]');
  await pill.click();
  const popover = page.getByRole("dialog", { name: "Codex usage and accounts" });
  const restart = popover.getByRole("button", { name: "Restart session", exact: true });
  await restart.focus();
  await expectHeldKeysIgnored(restart);
  await expect(popover).toBeVisible();
  await expect(restart).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(pill).toBeFocused();
});
