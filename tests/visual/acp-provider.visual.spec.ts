import { expect, test } from "@playwright/test";
import { answerInAcpChat, checkComposerChoice, connections, openAcpChoice, showChoice } from "./acpHarness";

test("ACP is absent from New tab and AI connections with Labs off", async ({ page }) => {
  await expect(await openAcpChoice(page, false)).toHaveCount(0);
  await checkComposerChoice(page, false);
  await expect(await connections(page)).toHaveCount(0);
});

test("ACP points to Settings until configured, then streams an answer and declines permission", async ({ page }) => {
  const choice = await openAcpChoice(page, true);
  await expect(choice).toBeVisible();
  await checkComposerChoice(page, true);
  await (await showChoice(page)).click();
  await expect(page.getByText("Set the ACP agent command in Settings → AI connections.")).toBeVisible();
  await answerInAcpChat(page);
});
