import { expect, test } from "@playwright/test";
import { openVisualState } from "./capture";
import { strip, stripTab, tabClose } from "./workspaceTabsProbe";

test("qa capture: focus after a resize hides the tab", async ({ page }, info) => {
  const label = `${process.env.QA_LABEL}-${info.project.name || info.project.use.browserName}`;
  await page.setViewportSize({ width: 1600, height: 760 });
  await openVisualState(page, "marketing-workspace-dark");
  const close = tabClose(stripTab(page, "Review payment migration"));
  await page.keyboard.press("Shift");
  await close.focus();
  await expect(close).toBeFocused();
  await page.screenshot({ path: `qa-shots/${label}-1-wide.png`, clip: { x: 0, y: 0, width: 1600, height: 120 } });
  await page.setViewportSize({ width: 900, height: 760 });
  await expect(close).toBeHidden();
  await page.waitForTimeout(500);
  const active = await page.evaluate(() => {
    const node = document.activeElement;
    return `${node?.tagName} more=${node?.hasAttribute("data-workspace-tab-more")} text=${node === document.body ? "" : node?.textContent}`;
  });
  console.log(`QA_ACTIVE ${label}: ${active}`);
  await page.screenshot({ path: `qa-shots/${label}-2-narrow.png`, clip: { x: 0, y: 0, width: 900, height: 120 } });
  await strip(page).screenshot({ path: `qa-shots/${label}-3-strip.png` });
});
