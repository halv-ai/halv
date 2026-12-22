import { expect, test, type Page } from "@playwright/test";
import { openWorkspaceTabsWithShells, strip, stripTab, tabClose, tabKeys, tabTitles } from "./workspaceTabsProbe";

// QA only: what the strip shows and what :hover says after a drag from a close button.
async function look(page: Page, label: string) {
  const state = await strip(page).locator(".workspace-tab-item").evaluateAll((items) =>
    items.map((item) => [
      item.textContent,
      { hover: item.matches(":hover"), focus: item.matches(":focus-within"), close: getComputedStyle(item.querySelector(".workspace-tab-close")!).pointerEvents },
    ]),
  );
  console.log("LOOK", label, JSON.stringify(state));
}

test("qa after drag", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  for (let index = 0; index < 2; index += 1) {
    const before = (await tabKeys(page)).length;
    await page.keyboard.press("Meta+t");
    await expect.poll(async () => (await tabKeys(page)).length).toBe(before + 1);
  }
  const from = (await tabClose(stripTab(page, "Terminal 2")).boundingBox())!;
  const to = (await stripTab(page, "Terminal 1").boundingBox())!;
  const target = (await tabClose(stripTab(page, "Terminal 1")).boundingBox())!;
  await page.mouse.move(from.x - 40, from.y + 12);
  await page.mouse.move(from.x + 12, from.y + 12, { steps: 4 });
  await look(page, "pointer on the close button of Terminal 2");
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 6 });
  await look(page, "drag held on Terminal 1");
  await page.mouse.up();
  await look(page, "released on Terminal 1");
  await page.mouse.move(target.x + 12, target.y + 12, { steps: 4 });
  await look(page, "pointer on the close button of Terminal 1");
  const header = (await page.locator("[data-app-header]").boundingBox())!;
  await page.screenshot({ path: `${process.env.QA_SHOT}.png`, clip: { x: header.x, y: header.y, width: 900, height: header.height + 12 } });
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(500);
  console.log("LOOK after the click", JSON.stringify(await tabTitles(page)));
});
