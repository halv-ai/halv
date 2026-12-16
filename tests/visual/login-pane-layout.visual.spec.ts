import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { openVisualState } from "./capture.ts";

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error(`No bounds for ${locator}`);
  return bounds;
}

async function captureLayout(page: Page, testInfo: TestInfo, name: string, geometry: object) {
  await testInfo.attach(`${name}.json`, {
    body: JSON.stringify(geometry, null, 2),
    contentType: "application/json",
  });
  await page.screenshot({
    animations: "disabled",
    scale: "css",
    path: testInfo.outputPath(`${name}.png`),
  });
  console.log(`${name}: ${JSON.stringify(geometry)}`);
}

for (const viewport of [
  { width: 1200, height: 800 },
  { width: 900, height: 640 },
  { width: 640, height: 640 },
]) {
  const size = `${viewport.width}x${viewport.height}`;

  test(`the onboarding login has room for CLI output at ${size}`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await openVisualState(page, "connect-gate-claude-signed-out");
    const heading = page.getByRole("heading", { name: "Bring the account you already use." });
    const before = await box(heading);
    await page.getByRole("button", { name: "Log in", exact: true }).click();
    const panel = page.getByRole("region", { name: "Terminal panel", exact: true });
    const pane = panel.locator('[data-terminal-session-id^="audit-claude-login-"]');
    await pane.scrollIntoViewIfNeeded();
    await expect(pane.locator(".xterm-rows")).toBeVisible();

    const headingBounds = await box(heading);
    const panelBounds = await box(panel);
    const paneBounds = await box(pane);
    await captureLayout(page, testInfo, `onboarding-${size}`, {
      viewport, headingBefore: before, heading: headingBounds, panel: panelBounds, pane: paneBounds,
    });

    expect(paneBounds.width, "Login pane leaves room for CLI output").toBeGreaterThanOrEqual(Math.min(740, viewport.width - 72));
    expect(panelBounds.x).toBeGreaterThanOrEqual(0);
    expect(panelBounds.x + panelBounds.width).toBeLessThanOrEqual(viewport.width);
    expect(Math.abs(panelBounds.x + panelBounds.width / 2 - (headingBounds.x + headingBounds.width / 2))).toBeLessThanOrEqual(1);
    expect(headingBounds.width).toBe(before.width);
  });

  test(`the Agent sessions login fills the terminal area at ${size}`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
    await openVisualState(page, "chat-chatgpt-only");
    await page.getByLabel("Workspace and application menu", { exact: true }).click();
    await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Agent sessions", exact: true });
    await dialog.getByRole("button", { name: "Open agent terminal" }).click();
    await dialog.locator(".agent-session-agent-card", { hasText: "Kimi" }).click();
    await dialog.getByText("Advanced options", { exact: true }).click();
    await dialog.getByLabel("Session connection").selectOption("kimiSubscription");
    await dialog.getByRole("button", { name: "Log in", exact: true }).click();

    const area = dialog.locator(".agent-sessions-main");
    const panel = area.getByRole("region", { name: "Terminal panel", exact: true });
    const pane = panel.locator('[data-terminal-session-id^="audit-kimi-login-"]');
    await expect(pane.locator(".xterm-rows")).toBeVisible();

    const areaBounds = await box(area);
    const panelBounds = await box(panel);
    const paneBounds = await box(pane);
    await captureLayout(page, testInfo, `agent-sessions-${size}`, {
      viewport, area: areaBounds, panel: panelBounds, pane: paneBounds,
    });

    expect(Math.abs(panelBounds.y - areaBounds.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(panelBounds.height - areaBounds.height), "Login panel fills the available height").toBeLessThanOrEqual(1);
    expect(paneBounds.height).toBeGreaterThan(areaBounds.height * 0.7);
    expect(paneBounds.y + paneBounds.height).toBeLessThanOrEqual(areaBounds.y + areaBounds.height);
  });
}
