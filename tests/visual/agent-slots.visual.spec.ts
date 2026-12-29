import { expect, test } from "@playwright/test";
import { AGENT_SLOTS_FULL } from "../../src/agentSlots";
import { openFromSearch, TABS_QUERY } from "./workspaceTabsProbe";

const PROMPT = "Fixture prompt with no free slot";
const TRANSLATED = "As 32 sessões de agentes estão em uso.";

test("a send with no free agent slot keeps the text and says what to do, translated", async ({ page }) => {
  await page.goto(`/ux-audit.html?${TABS_QUERY}`);
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  const composer = page.getByRole("textbox", { name: "Message" });
  await openFromSearch(page, "first-run checklist prioritize", "Onboarding copy ideas", {
    focusTarget: composer,
  });
  await page.evaluate((error) => {
    Object.assign(window, { __harnessChatStreamFailure: { error, deltas: [] } });
  }, AGENT_SLOTS_FULL);
  await composer.fill(PROMPT);
  await page.getByRole("button", { name: "Send message", exact: true }).first().click();
  const reply = page.locator("article[data-message-id]", { hasText: "All 32 agent sessions are in use." });
  await expect(reply).toBeVisible();
  await expect(composer).toHaveValue(PROMPT);
  await page.evaluate(async () => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = (await import(path)) as typeof import("../../src/i18n/runtime");
    setActiveLocale("pt-BR");
  });
  await expect(page.locator("article[data-message-id]", { hasText: TRANSLATED })).toBeVisible();
  await expect(page.getByText("All 32 agent sessions are in use.")).toHaveCount(0);
  await expect(page.locator("article[data-message-id]", { hasText: PROMPT })).toBeVisible();
});
