import { expect, test, type Page } from "@playwright/test";

// tests/shortcutSurfaces.test.ts covers every remap case. These specs send the
// keys to the real composer and terminal, so a rule of their own shows here.

type HarnessWindow = Window & { __harnessTerminalWrites?: { data: string }[] };

async function open(page: Page, state: string, shortcuts: Record<string, string>) {
  // The split chords exist only on macOS.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
  });
  const saved = encodeURIComponent(JSON.stringify(shortcuts));
  await page.goto(`/ux-audit.html?state=${state}&shortcuts=${saved}`);
}

async function openComposer(page: Page, chord: string) {
  await open(page, "chat-active", { "composer.toggle_plan": chord });
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.focus();
  return { composer, plan: page.getByText("Plan · read-only").first() };
}

async function openTerminal(page: Page, chord: string) {
  await open(page, "marketing-app-dark&ghostty=off", { "terminal.split_vertical": chord });
  const panes = page.locator('.terminal-pane[data-terminal-scene-complete="true"]');
  await expect(panes.first()).toBeVisible();
  await panes.first().locator(".xterm-helper-textarea").focus();
  return { panes, count: await panes.count() };
}

test("the composer follows a remapped Plan mode chord", async ({ page }) => {
  const { composer, plan } = await openComposer(page, "mod+alt+y");
  await composer.press("Shift+Tab");
  await expect(plan).toBeHidden();
  await composer.focus();
  await composer.press("Meta+Alt+KeyY");
  await expect(plan).toBeVisible();
});

test("the composer ignores a reserved Plan mode chord", async ({ page }) => {
  const { composer, plan } = await openComposer(page, "ctrl+e");
  await composer.press("Control+KeyE");
  await expect(plan).toBeHidden();
  await composer.press("Shift+Tab");
  await expect(plan).toBeVisible();
});

test("the terminal follows a remapped split chord", async ({ page }) => {
  const { panes, count } = await openTerminal(page, "mod+alt+y");
  await page.keyboard.press("Meta+KeyD");
  await page.keyboard.press("Meta+Alt+KeyY");
  await expect(panes).toHaveCount(count + 1);
});

test("the terminal ignores a reserved split chord", async ({ page }) => {
  const { panes, count } = await openTerminal(page, "ctrl+d");
  await page.evaluate(() => { (window as HarnessWindow).__harnessTerminalWrites = []; });
  await page.keyboard.press("Control+KeyD");
  await expect
    .poll(() => page.evaluate(() =>
      (window as HarnessWindow).__harnessTerminalWrites?.map((write) => write.data).join("")))
    .toBe("\u0004");
  await expect(panes).toHaveCount(count);
  await page.keyboard.press("Meta+KeyD");
  await expect(panes).toHaveCount(count + 1);
});
