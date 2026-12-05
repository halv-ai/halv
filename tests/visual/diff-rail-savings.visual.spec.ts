import { expect, test, type Locator, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

const measuredSavings = /\$0\.12 saved (?:this session|in this conversation)/;
const activePane = (page: Page) => page.locator(
  '.conversation-terminal-handoff-surface:visible .terminal-pane-active',
);
const paneSavings = (page: Page) => page.locator(".terminal-pane-savings:visible");
const diffRail = (page: Page) => page.getByRole("complementary", { name: "Diff rail", exact: true });

async function measureActivePane(page: Page, savingsSource: "measured" | "unmeasured" = "measured") {
  const pane = activePane(page);
  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
  const terminalId = await pane.getAttribute("data-terminal-session-id");
  expect(terminalId).toBeTruthy();
  await page.evaluate(async ({ terminalId, savingsSource }) => {
    // @ts-expect-error Served by the harness dev server.
    const { emitHarnessEvent } = await import("/src/harness/mock-ipc.ts");
    await emitHarnessEvent("agent-session-event", { sessionId: terminalId, event: {
      type: "savingsSourcesChanged",
      savingsSources: { proxy: false, rtk: "present", crux: "missing" },
    } });
    await emitHarnessEvent("agent-session-event", { sessionId: terminalId, event: {
      type: "savingsSample",
      savingsTokens: 5230,
      savingsUsd: 0.12,
      dollarsUsd: 0.12,
      savingsSource,
      rtkTokensSaved: 5230,
      rtkIncludedInTotal: true,
      turnBoundary: true,
    } });
    // @ts-expect-error Served by the harness dev server.
    const { agentSessionStore } = await import("/src/agentSessions.ts");
    const entry = agentSessionStore.getSnapshot().entries.find(
      (row: { session: { id: string } }) => row.session.id === terminalId,
    );
    if (entry?.turns.at(-1)?.savingsSource !== savingsSource) {
      throw new Error(`The sample did not reach session ${terminalId}`);
    }
  }, { terminalId, savingsSource });
}

async function openDefaultTabsWithDiff(page: Page, theme: "dark" | "light") {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.addInitScript(() => localStorage.setItem(
    "halv.localEnvironment.v2.1", "/Users/auditor/Projects/halv/.codex/environments/environment.toml",
  ));
  await openVisualState(page, `workspace-tabs-${theme}`, "flags=defaults&ghostty=off&environments=1");
  await expect(page.locator('main[data-workspace-tabs="ready"]')).toBeVisible();
  const strip = page.locator("[data-workspace-tab-strip]");
  await strip.getByRole("button", { name: "New tab" }).click();
  await page.getByRole("menuitem", { name: "Claude Code", exact: true }).click();
  await expect(strip.getByRole("tab", { selected: true, name: /New audit conversation/ })).toBeVisible();
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(diffRail(page).getByRole("button", { name: "Close diff rail", exact: true })).toBeVisible();
  return strip;
}

async function assertPaintedSavings(label: Locator) {
  const { contrast, fullyHit } = await label.evaluate((node) => {
    function luminance(rgb: string) {
      const channels = rgb.match(/[\d.]+/g)!.slice(0, 3).map((value) => {
        const s = Number(value) / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    }
    const style = getComputedStyle(node);
    const foreground = luminance(style.color);
    const background = luminance(style.backgroundColor);
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()];
    const fullyHit = rects.length > 0 && rects.every((rect) =>
      [rect.left + 0.5, rect.right - 0.5].every((x) =>
        document.elementFromPoint(x, rect.top + rect.height / 2) === node,
      ),
    );
    return {
      contrast: (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05),
      fullyHit,
    };
  });
  expect(fullyHit, "both ends of each text line are on screen and unobstructed").toBe(true);
  expect(contrast).toBeGreaterThanOrEqual(4.5);
  // Compare pixels, not only a layout box. The control leaves the box in place.
  const painted = await label.screenshot();
  const withoutText = await label.screenshot({ style: ".terminal-pane-savings { color: transparent !important; }" });
  expect(painted.equals(withoutText), "the savings text paints pixels").toBe(false);
  return contrast;
}

for (const theme of ["dark", "light"] as const) {
  test(`measured savings stay visible with default tabs and Diff open (${theme})`, async ({ page }, testInfo) => {
    const strip = await openDefaultTabsWithDiff(page, theme);
    await measureActivePane(page);
    const header = page.locator(".workspace-header-meter");
    await expect(header.getByText(measuredSavings)).toBeVisible();
    await expect(paneSavings(page)).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`${theme}-1200.png`) });

    await page.setViewportSize({ width: 900, height: 640 });
    const label = activePane(page).getByText(measuredSavings);
    await expect(label).toBeVisible();
    await expect(header).toBeHidden();
    await expect(paneSavings(page)).toHaveCount(1);
    const contrast = await assertPaintedSavings(label);
    testInfo.annotations.push({ type: "savings contrast", description: contrast.toFixed(2) });
    const rail = (await diffRail(page).boundingBox())!;
    const pane = (await activePane(page).boundingBox())!;
    const amount = (await label.boundingBox())!;
    const stage = (await activePane(page).locator(".terminal-stage").boundingBox())!;
    expect(pane.x + pane.width).toBeLessThanOrEqual(rail.x + 0.5);
    expect(amount.y + amount.height).toBeLessThanOrEqual(stage.y + 0.5);
    await expect(page.locator(".terminal-panel-fill:visible .terminal-header")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`${theme}-900.png`) });
    // Run can already clip the tab strip with the sidebar open. Check that
    // savings does not change the header boxes, then test pointer access.
    const headerGeometry = () => strip.evaluate((node) =>
      [...node.querySelectorAll("[role=tab], button")].map((control) => {
        const { x, y, width, height } = control.getBoundingClientRect();
        return { x, y, width, height };
      }),
    );
    const withSavings = await headerGeometry();
    await label.evaluate((node) => { node.style.display = "none"; });
    expect(await headerGeometry()).toEqual(withSavings);
    await label.evaluate((node) => { node.style.removeProperty("display"); });
    await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
    await strip.getByRole("tab", { selected: true }).click({ trial: true, timeout: 3000 });
    await strip.getByRole("button", { name: "New tab" }).click({ trial: true, timeout: 3000 });
    await strip.getByRole("button", { name: "Run Dev server" }).click({ trial: true, timeout: 3000 });

    for (const width of [1023, 1024, 1023]) {
      await page.setViewportSize({ width, height: 640 });
      if (width === 1023) {
        await expect(header).toBeHidden();
        await expect(label).toBeVisible();
      } else {
        await expect(header.getByText(measuredSavings)).toBeVisible();
        await expect(label).toBeHidden();
      }
    }
    await diffRail(page).getByRole("button", { name: "Close diff rail", exact: true }).click();
    await expect(paneSavings(page)).toHaveCount(0);
  });

  test(`the no-tabs pane header still shows measured savings with Diff open (${theme})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 900, height: 640 });
    await openVisualState(page, `agent-status-${theme}`, "ghostty=off");
    await expect(page.locator("main[data-workspace-tabs]")).toHaveCount(0);
    await diffRail(page).getByRole("button", { name: "Open diff rail", exact: true }).click();
    await measureActivePane(page);
    await expect(page.locator(".terminal-header:visible").getByText(measuredSavings)).toBeVisible();
    await expect(paneSavings(page)).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`${theme}-no-tabs-900.png`) });
  });
}

test("the narrow savings headline follows the active measured session only", async ({ page }) => {
  await openDefaultTabsWithDiff(page, "dark");
  await page.setViewportSize({ width: 900, height: 640 });
  const originalId = await activePane(page).getAttribute("data-terminal-session-id");
  await expect(paneSavings(page)).toHaveCount(0);
  await measureActivePane(page);
  await expect(paneSavings(page)).toHaveText(measuredSavings);

  // Split within the same conversation. Conversation totals would leak here.
  await page.setViewportSize({ width: 1200, height: 800 });
  await activePane(page).getByLabel("Split terminal down", { exact: true }).click();
  await page.getByRole("menuitem", { name: /^Duplicate/ }).click({ timeout: 3000 });
  await expect(activePane(page)).not.toHaveAttribute("data-terminal-session-id", originalId!);
  await page.setViewportSize({ width: 900, height: 640 });
  await expect(paneSavings(page)).toHaveCount(0);
  await measureActivePane(page, "unmeasured");
  await expect(paneSavings(page)).toHaveCount(0);
  const originalPane = page.locator(`.terminal-pane[data-terminal-session-id="${originalId}"]`);
  await originalPane.locator(".terminal-pane-title").click();
  await expect(paneSavings(page)).toHaveText(measuredSavings);
  await expect(originalPane.getByText(measuredSavings)).toBeVisible();
});
