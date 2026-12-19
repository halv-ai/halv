import { expect, test } from "@playwright/test";
import { openVisualState } from "./capture";
import { expectHeldKeysIgnored } from "./heldKeys";
import { openWorkspaceTabs, treeRow } from "./workspaceTabsProbe";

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

test("receipt sharing wraps Tab in both directions", async ({ page }) => {
  await openVisualState(page, "chat-active");
  await page
    .getByRole("region", { name: "Status bar" })
    .getByRole("button", { name: /saved/ })
    .click();
  await page.locator("#savings-drawer").getByRole("button", { name: "Share" }).click();

  const dialog = page.getByRole("dialog", { name: "Share savings" });
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  const save = dialog.getByRole("button", { name: /Save image/ });
  const link = dialog.getByRole("button", { name: /Copy link|Sign in to get a link/ });
  await expect(close.first()).toBeFocused();
  for (const target of [save, link, close.last(), close.first()]) {
    await page.keyboard.press("Tab");
    await expect(target).toBeFocused();
  }
  await page.keyboard.press("Shift+Tab");
  await expect(close.last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

for (const { action, removed } of [
  { action: "Escape", removed: false },
  { action: "Deny pairing", removed: false },
  { action: "Allow pairing", removed: false },
  { action: "Allow pairing", removed: true },
]) {
  const target = removed ? "the Mobile switch" : "the previous control";
  test(`pairing returns focus to ${target} after ${action}`, async ({ page }) => {
    await openVisualState(page, "savings-dashboard", "flags=mobileRemote&remote=connected");
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    const mobile = settings.getByRole("button", { name: /^Mobile/ });
    await mobile.click();
    await settings.getByRole("button", { name: "Pair a phone", exact: true }).click();

    // The fixture phone scans the offer after a delay. Cancel disappears on approval.
    const cancel = settings.getByRole("button", { name: "Cancel pairing" });
    await expect(cancel).toBeEnabled();
    const previous = removed ? cancel : mobile;
    await previous.focus();
    await expect(previous).toBeFocused();
    const approval = page.getByRole("alertdialog", { name: "Pair this phone?" });
    await expect(approval.getByRole("button", { name: "Deny pairing" })).toBeFocused();
    if (action === "Escape") {
      await page.keyboard.press("Escape");
    } else {
      await approval.getByRole("button", { name: action }).click();
    }
    await expect(approval).toBeHidden();
    const restored = removed ? settings.getByRole("switch", { name: "Mobile remote" }) : mobile;
    await expect(restored).toBeFocused();
  });
}

for (const answer of ["Deny pairing", "Allow pairing"]) {
  test(`held Enter on ${answer} leaves Mobile remote on`, async ({ page }) => {
    await openVisualState(page, "savings-dashboard", "flags=mobileRemote&remote=connected");
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    await settings.getByRole("button", { name: /^Mobile/ }).click();
    await settings.getByRole("button", { name: "Pair a phone", exact: true }).click();
    const cancel = settings.getByRole("button", { name: "Cancel pairing" });
    await expect(cancel).toBeEnabled();
    await cancel.focus();
    const approval = page.getByRole("alertdialog", { name: "Pair this phone?" });
    await expect(approval.getByRole("button", { name: "Deny pairing" })).toBeFocused();
    await approval.getByRole("button", { name: answer }).focus();

    // Cancel pairing is gone after the answer, so the focus lands on the switch.
    const remote = settings.getByRole("switch", { name: "Mobile remote" });
    await page.keyboard.down("Enter");
    await expect(approval).toBeHidden();
    await expect(remote).toBeFocused();
    for (let repeat = 0; repeat < 5; repeat += 1) {
      await page.keyboard.down("Enter");
    }
    await page.keyboard.up("Enter");
    await expect(remote).toBeFocused();
    await expect(remote).toHaveAttribute("aria-checked", "true");
  });
}

// These panels close on Escape from a document or window listener, so the
// guard has to hold there too, whatever control has the focus.
test("held Enter and Space leave Agent sessions open", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await openVisualState(page, "chat-chatgpt-only");
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Agent sessions", exact: true });
  const close = dialog.getByRole("button", { name: "Close agent sessions" });
  await close.focus();
  await expectHeldKeysIgnored(close);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("held Enter and Space leave Local environments open", async ({ page }) => {
  await openWorkspaceTabs(page, "dark", "environments=1");
  await treeRow(page, "conversation:audit-proxy").click();
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Local environments", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Local environments" });
  const close = dialog.getByRole("button", { name: "Close local environments" });
  await close.focus();
  await expectHeldKeysIgnored(close);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
