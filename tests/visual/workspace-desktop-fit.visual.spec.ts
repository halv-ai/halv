import { expect, test, type Locator } from "@playwright/test";
import { activeTab, openWorkspaceTabsWithShells, strip } from "./workspaceTabsProbe";

async function expectTabsFit(tabs: Locator) {
  await expect.poll(() => tabs.evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect();
    const list = node.closest('[role="tablist"]')!.getBoundingClientRect();
    const left = Math.max(box.left, list.left, 0);
    const right = Math.min(box.right, list.right, innerWidth);
    const top = Math.max(box.top, list.top, 0);
    const bottom = Math.min(box.bottom, list.bottom, innerHeight);
    const hit = node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    const fits = right - left >= 132 && left === box.left && right === box.right &&
      top === box.top && bottom === box.bottom && hit;
    return fits ? null : { title: node.getAttribute("title"), width: right - left, hit };
  }).filter(Boolean))).toEqual([]);
}

async function expectTarget(target: Locator) {
  await expect.poll(() => target.evaluate((node) => {
    const { left, top, right, bottom, width, height } = node.getBoundingClientRect();
    const x = left + width / 2;
    const y = top + height / 2;
    const points = [[x, y], [left + 1, y], [right - 1, y], [x, top + 1], [x, bottom - 1]];
    return {
      size: width >= 24 && height >= 24,
      hit: points.every(([x, y]) => node.contains(document.elementFromPoint(x, y))),
    };
  })).toEqual({ size: true, hit: true });
}

const viewports = [
  { width: 1024, height: 768 },
  { width: 1023, height: 768 },
  { width: 1024, height: 768 },
  { width: 900, height: 640 },
  { width: 1200, height: 800 },
];

for (const theme of ["light", "dark"]) {
  for (const size of [13, 14, 20]) {
    test(`${theme}: desktop tabs stay clickable at ${size} px`, async ({ page }) => {
      // Leave storage empty at 14 px to test the default as well.
      if (size !== 14) {
        await page.addInitScript((size) => localStorage.setItem("halv.uiFontSize", String(size)), size);
      }
      await page.setViewportSize(viewports[0]);
      await page.goto(`/ux-audit.html?state=marketing-workspace-${theme}`);
      const tab = activeTab(page);
      const tabs = strip(page);
      const more = tabs.locator("[data-workspace-tab-more]");
      const plus = tabs.getByRole("button", { name: "New tab" });
      await expect(tab).toHaveText("Ship checkout v2");
      await expect(page.locator(".workspace-header-meter strong")).toHaveText(/saved/);
      await expect(page.locator(".workspace-header-meter summary")).toBeVisible();
      for (const viewport of viewports) {
        await test.step(`${viewport.width}×${viewport.height}`, async () => {
          await page.setViewportSize(viewport);
          await expect(tab).toHaveCount(1);
          await expectTabsFit(tab);
          await expectTabsFit(tabs.locator(".workspace-tab:not([data-overflow])"));
          await expectTarget(plus);
          await expectTarget(page.getByRole("button", { name: "Commands", exact: true }));
          await expectTarget(page.locator(".workspace-panel-toggle"));
          if (await more.isEnabled()) await expectTarget(more);
          if (viewport.width === 900 && size === 14) {
            const titles = tabs.getByRole("tab").locator(".workspace-tab-title");
            await expect(titles).toHaveText(["Ship checkout v2", "Fix flaky webhook test"]);
            for (const title of await titles.all()) {
              expect(await title.evaluate((node) => {
                const text = document.createRange();
                text.selectNodeContents(node);
                return text.getBoundingClientRect().width <= node.getBoundingClientRect().width;
              })).toBe(true);
            }
            await expectTarget(more);
          }
        });
      }
      await expect(page.locator("html")).toHaveCSS("font-size", `${size}px`);
      expect(await page.evaluate(() => localStorage.getItem("halv.uiFontSize"))).toBe(size === 14 ? null : String(size));

      await page.setViewportSize({ width: 900, height: 640 });
      const disclosure = page.locator('button.project-tree-disclosure[aria-hidden="true"]');
      const row = page.locator(".project-tree-row:visible").filter({ has: disclosure }).first();
      await expectTarget(row.locator(disclosure));
      await row.hover();
      await expectTarget(row.locator(".project-tree-row-actions button:visible").first());

      await tab.hover();
      await expectTarget(tab.locator(".workspace-tab-close"));
    });
  }
}

test("keyboard selection from overflow and closing a shell return focus to the surviving pane", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("halv.uiFontSize", "20"));
  await page.setViewportSize({ width: 900, height: 640 });
  // A workspace with a running conversation and shell tabs enabled.
  await openWorkspaceTabsWithShells(page);
  const tab = activeTab(page);
  for (const title of ["Terminal 1", "Terminal 2", "Terminal 3"]) {
    await page.keyboard.press("Meta+t");
    await expect(tab).toHaveAttribute("title", title);
    await expectTabsFit(tab);
  }
  const more = strip(page).locator("[data-workspace-tab-more]");
  await expectTarget(more);
  await more.press("Enter");
  const menu = strip(page).getByRole("menu");
  const entry = menu.getByRole("menuitem", { name: /Terminal 1$/ });
  await expectTarget(entry);
  await entry.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(tab).toHaveAttribute("title", "Terminal 1");
  const pane = page.locator('.conversation-mode-surface[data-active="true"] .xterm-helper-textarea:focus');
  await expect(pane).toHaveCount(1);
  for (const { width, height } of viewports) {
    await page.setViewportSize({ width, height });
    await expectTabsFit(tab);
    await expect(pane).toHaveCount(1);
  }
  await tab.hover();
  const close = tab.locator(".workspace-tab-close");
  await expectTarget(close);
  await close.click();
  await expect(strip(page).locator('.workspace-tab[title="Terminal 1"]')).toHaveCount(0);
  await expect(tab).toHaveAttribute("title", "Terminal 3");
  await expect(pane).toHaveCount(1);
  await page.keyboard.press("Meta+w");
  await expect(strip(page).locator('.workspace-tab[title="Terminal 3"]')).toHaveCount(0);
  await expect(tab).toHaveAttribute("title", "Terminal 2");
  await expectTabsFit(tab);
  await expect(pane).toHaveCount(1);
});
