import { expect, test, type Locator } from "@playwright/test";
import { activeTab, openWorkspaceTabsWithShells, strip, tabClose } from "./workspaceTabsProbe";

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

/** The "more" button hides when every tab fits. A resize can change that between
 *  two reads, so each read finds the state and checks it. */
async function expectMoreButton(more: Locator) {
  await expect.poll(() => more.evaluate((node) => {
    const strip = node.closest("[data-workspace-tab-strip]")!;
    const hiddenTabs = strip.querySelectorAll(".workspace-tab[data-overflow]").length;
    if (node.matches(":disabled")) {
      const list = strip.querySelector('[role="tablist"]')!.getBoundingClientRect();
      const tabsFit = [...strip.querySelectorAll(".workspace-tab")].every((tab) => {
        const box = tab.getBoundingClientRect();
        return box.width > 0 && box.left >= list.left && box.right <= list.right;
      });
      return hiddenTabs === 0 && tabsFit && getComputedStyle(node).visibility === "hidden"
        ? "ready"
        : { button: "off", hiddenTabs, tabsFit };
    }
    const { left, top, right, bottom, width, height } = node.getBoundingClientRect();
    const x = left + width / 2;
    const y = top + height / 2;
    const points = [[x, y], [left + 1, y], [right - 1, y], [x, top + 1], [x, bottom - 1]];
    const size = width >= 24 && height >= 24;
    const hit = points.every(([x, y]) => node.contains(document.elementFromPoint(x, y)));
    return hiddenTabs > 0 && size && hit ? "ready" : { button: "on", hiddenTabs, size, hit };
  })).toBe("ready");
}

const viewports = [
  { width: 1024, height: 768 },
  { width: 1023, height: 768 },
  { width: 1024, height: 768 },
  { width: 900, height: 640 },
  { width: 1200, height: 800 },
];

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: Run leaves room for the active shell tab at 20 px`, async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("halv.uiFontSize", "20");
      localStorage.setItem(
        "halv.localEnvironment.v2.1",
        "/Users/auditor/Projects/halv/.codex/environments/environment.toml",
      );
    });
    await page.setViewportSize({ width: 900, height: 640 });
    await openWorkspaceTabsWithShells(page, theme, "environments=1");
    const tab = activeTab(page);
    const tabs = strip(page);
    const run = tabs.getByRole("button", { name: "Run Dev server", exact: true });
    const runMore = tabs.getByRole("button", { name: "More actions", exact: true });
    const more = tabs.locator("[data-workspace-tab-more]");
    const plus = tabs.getByRole("button", { name: "New tab", exact: true });
    await expect(run).toBeVisible();
    for (let i = 1; i <= 4; i++) {
      await page.keyboard.press("Meta+t");
      await expect(tab).toHaveAttribute("title", `Terminal ${i}`);
    }
    const narrow = { width: 900, height: 640 };
    const wide = viewports[viewports.length - 1];
    const activePane = page.locator('.conversation-mode-surface[data-active="true"] .xterm-helper-textarea');
    await expectTabsFit(tab);
    await expect(activePane).toBeFocused();
    const surface = page.locator('.conversation-mode-surface[data-active="true"]');
    await expect(surface.locator('[data-terminal-scene-complete="true"]')).toHaveCount(1);
    await runMore.focus();
    // Sample the rendered resize frames, not just the settled layout.
    const frames = await page.evaluateHandle(() => {
      const samples: { viewport: number; painted: number; hit: boolean }[] = [];
      window.addEventListener("resize", () => {
        requestAnimationFrame(() => setTimeout(() => {
          const active = document.querySelector('.workspace-tab[data-active="true"]');
          if (!active) return;
          const box = active.getBoundingClientRect();
          const tablist = active.closest('[role="tablist"]')!.getBoundingClientRect();
          const painted = Math.min(box.right, tablist.right, innerWidth) - Math.max(box.left, tablist.left, 0);
          const hit = active.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
          samples.push({ viewport: innerWidth, painted, hit });
        }, 0));
      });
      return samples;
    });
    for (const viewport of [...viewports, narrow]) {
      await test.step(`${viewport.width}×${viewport.height}`, async () => {
        await page.setViewportSize(viewport);
        await expect.poll(async () => (await frames.jsonValue()).at(-1)?.viewport).toBe(viewport.width);
        await expectTabsFit(tab);
        await expectTabsFit(tabs.locator(".workspace-tab:not([data-overflow])"));
        for (const target of [run, runMore, plus, more]) await expectTarget(target);
        await expectTarget(page.getByRole("button", { name: "Commands", exact: true }));
        await expectTarget(page.locator(".workspace-panel-toggle"));
        await expect(runMore).toBeFocused();
      });
    }
    await expect.poll(async () => (await frames.jsonValue()).map(({ viewport }) => viewport))
      .toEqual([...viewports, narrow].map(({ width }) => width));
    const samples = await frames.jsonValue();
    await frames.dispose();
    expect(samples.filter(({ painted, hit }) => painted < 132 || !hit)).toEqual([]);
    const narrowRun = (await run.boundingBox())!;
    const narrowTab = (await tab.boundingBox())!;
    expect(narrowRun.y).toBeGreaterThanOrEqual(narrowTab.y + narrowTab.height);
    await test.info().attach("resize-geometry", {
      body: JSON.stringify({ at900: narrowTab.width, samples }, null, 2),
      contentType: "application/json",
    });
    await expect(page.locator("html")).toHaveCSS("font-size", "20px");
    // Click the visible tab and select a hidden tab from the menu by keyboard.
    await tab.click();
    await expect(activePane).toBeFocused();
    await more.press("Enter");
    const overflow = tabs.getByRole("menu", { name: /more tabs$/ });
    const entry = overflow.getByRole("menuitem", { name: /Terminal 1$/ });
    await expectTarget(entry);
    await entry.press("Enter");
    await expect(overflow).toHaveCount(0);
    await expect(tab).toHaveAttribute("title", "Terminal 1");
    await expect(activePane).toBeFocused();
    await tab.hover();
    const close = tabClose(tab);
    await expectTarget(close);
    await close.click();
    await expect(tabs.locator('.workspace-tab[title="Terminal 1"]')).toHaveCount(0);
    await expect(tab).toHaveAttribute("title", "Terminal 4");
    await expect(activePane).toBeFocused();
    await page.keyboard.press("Meta+w");
    await expect(tabs.locator('.workspace-tab[title="Terminal 4"]')).toHaveCount(0);
    await expect(tab).toHaveAttribute("title", "Terminal 3");
    await expectTabsFit(tab);
    await expect(activePane).toBeFocused();

    // Keep the same open menu and focused item when Run returns to the first row.
    await runMore.click();
    const actions = tabs.getByRole("menu", { name: "Actions", exact: true });
    const configure = actions.getByRole("menuitem", { name: "Local environments…" });
    const primary = actions.getByRole("menuitem", { name: "Dev server", exact: true });
    await expect(primary).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(configure).toBeFocused();
    await page.setViewportSize(wide);
    await expect.poll(async () => Math.abs((await run.boundingBox())!.y - (await tab.boundingBox())!.y)).toBeLessThan(4);
    await expect(configure).toBeFocused();
    await expectTarget(configure);
    await page.setViewportSize(narrow);
    await expect(configure).toBeFocused();
    await expectTarget(configure);
    await page.keyboard.press("Escape");
    await expect(actions).toHaveCount(0);
    await expect(runMore).toBeFocused();
    await runMore.press("Enter");
    await expect(primary).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    const settings = page.getByRole("dialog", { name: "Local environments" });
    await expect(settings).toBeVisible();
    await settings.getByRole("button", { name: "Close local environments", exact: true }).click();

    if (theme === "light") await run.click();
    else await run.press("Enter");
    const approval = page.getByRole("dialog");
    await expect(approval).toContainText("pnpm dev");
    await expect(tab).toHaveAttribute("title", "Terminal 3");
    await approval.getByRole("button", { name: "Approve and run" }).click();
    await expect(tab).toHaveAttribute("title", "Dev server");
    await expectTabsFit(tab);
    await expect(activePane).toBeFocused();
  });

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
          await expectMoreButton(more);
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
      await expectTarget(tabClose(tab));
    });
  }
}

test("the check of the more button accepts that it hides after a resize", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 640 });
  await page.goto("/ux-audit.html?state=marketing-workspace-dark");
  const more = strip(page).locator("[data-workspace-tab-more]");
  await expectTarget(more);
  // The cover keeps the first read from passing. The resize then hides the button.
  const reads = await more.evaluateHandle((node) => {
    const cover = document.createElement("div");
    const { left, top, width, height } = node.getBoundingClientRect();
    cover.style.cssText =
      `position:fixed;z-index:9999;left:${left}px;top:${top}px;width:${width}px;height:${height}px`;
    document.body.append(cover);
    const reads = { covered: 0 };
    const elementFromPoint = document.elementFromPoint.bind(document);
    document.elementFromPoint = (x, y) => {
      const found = elementFromPoint(x, y);
      if (found === cover) reads.covered += 1;
      return found;
    };
    return reads;
  });
  const check = expectMoreButton(more);
  await expect.poll(() => reads.evaluate(({ covered }) => covered)).toBeGreaterThan(0);
  await page.setViewportSize({ width: 1600, height: 800 });
  await check;
  await expect(more).toBeDisabled();
});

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
  const close = tabClose(tab);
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
