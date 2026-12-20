import { expect, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

export async function openMobileSettings(page: Page, remote: "off" | "connected") {
  await openVisualState(page, "savings-dashboard", `flags=mobileRemote&remote=${remote}`);
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: /^Mobile/ }).click();
  return settings;
}

export async function answerPairing(page: Page, answer: "Allow" | "Deny") {
  const settings = await openMobileSettings(page, "connected");
  await settings.getByRole("button", { name: "Pair a phone", exact: true }).click();
  const cancel = settings.getByRole("button", { name: "Cancel pairing" });
  await expect(cancel).toBeEnabled();
  await cancel.focus();
  const approval = page.getByRole("alertdialog", { name: "Pair this phone?" });
  await expect(approval.getByRole("button", { name: "Deny pairing" })).toBeFocused();
  await approval.getByRole("button", { name: `${answer} pairing` }).click();
  await expect(approval).toBeHidden();
  const remote = settings.getByRole("switch", { name: "Mobile remote" });
  await expect(remote).toBeFocused();
  await expect(remote).toHaveCSS("outline-style", "solid");
  return settings;
}
