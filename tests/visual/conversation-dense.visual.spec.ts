import { expect, test } from "@playwright/test";
import { openVisualState } from "./capture";

for (const theme of ["light", "dark"]) {
  for (const [width, height] of [[1200, 800], [900, 640]]) {
    test(`dense conversation at ${width}×${height} in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
      await openVisualState(page, "chat-active", `theme=${theme}`);
      const composer = page.locator(".chat-composer__input");
      await expect(composer).toBeVisible();
      await expect(page.locator("[data-app-header]")).toHaveCSS("height", "40px");
      await expect(page.locator(".chat-turn-gutter").first()).toHaveCSS("width", "120px");
      await expect(page.locator("[data-conversation-savings]")).toContainText("measured");
      await expect(page.locator(".chat-turn-receipt")).toContainText("↓ $0.08 saved · 2.9K tokens kept out");
      await expect(page.locator(".chat-turn-receipt .chat-turn-measured")).toBeVisible();
      await page.locator("main").evaluate((main) => {
        main.tabIndex = -1;
        main.focus();
        main.removeAttribute("tabindex");
      });
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "Skip to composer" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator(".chat-composer__project")).toBeFocused();
      let tabs = 1;
      while (!(await composer.evaluate((input) => input === document.activeElement)) && tabs < 10) {
        await page.keyboard.press("Tab");
        tabs++;
      }
      await expect(composer).toBeFocused();
      expect(tabs).toBeLessThanOrEqual(10);
      await expect(page.locator("[data-conversation-savings]")).toContainText("≈");
      if (width < 1024) {
        await expect(page.locator(".chat-console-savings-short")).toBeVisible();
        await expect(page.locator(".chat-console-savings-full")).toBeHidden();
      } else {
        await expect(page.locator(".chat-console-savings-full")).toBeVisible();
        await expect(page.locator(".chat-console-savings-short")).toBeHidden();
      }
      await composer.fill("/");
      await expect(page.getByRole("button", { name: /^\/goal/ }).first()).toBeVisible();
      await expect(page).toHaveScreenshot(`dense-chat-${theme}-${width}-slash.png`);
      await page.keyboard.press("Escape");
      // Hold Send at the fixture transport so the screenshot cannot race completion.
      await page.evaluate(async () => {
        const { ipc } = await import("/src/ipc.ts");
        const send = ipc.chat.send;
        let release!: () => void;
        const pending = new Promise<void>((resolve) => { release = resolve; });
        window.addEventListener("release-dense-capture", release, { once: true });
        ipc.chat.send = async (args: Parameters<typeof send>[0]) => {
          await pending;
          return send(args);
        };
      });
      await composer.fill("Summarize the current branch");
      await composer.press("Enter");
      await expect(page.getByRole("button", { name: /^Stop/ }).first()).toBeVisible();
      await expect(page).toHaveScreenshot(`dense-chat-${theme}-${width}-running.png`);
      await page.evaluate(() => window.dispatchEvent(new Event("release-dense-capture")));
      await expect(page.getByRole("button", { name: /^Stop/ }).first()).toBeHidden();
      await page.getByRole("button", { name: "New chat", exact: true }).click();
      await expect(composer).toHaveValue("");
      await expect(page).toHaveScreenshot(`dense-chat-${theme}-${width}-empty.png`);
    });
  }
}


test("project chat has a branch trail below the default workspace tabs", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await openVisualState(page, "chat-chatgpt-only", "flags=defaults");
  const search = page.getByRole("searchbox", { name: "Search conversations" });
  await search.fill("release verification");
  await page.getByText("Release checklist", { exact: true }).first().click();
  const header = page.locator("[data-chat-workspace-header]");
  await expect(header).toHaveCSS("height", "40px");
  await expect(header.locator("code")).toHaveText("main");
  await expect(header.getByText("Release checklist", { exact: true })).toBeVisible();
  await expect(header.getByRole("button")).toBeVisible();
  await expect(page.getByRole("button", { name: "New task", exact: true })).toBeVisible();
});

test("the Codex status pill and usage details use the same near-limit warning", async ({ page }) => {
  await openVisualState(page, "marketing-workspace-dark");
  const codex = page.locator('[data-status-provider="codex"]');
  const warning = "⚠ 97% used · Near limit";
  await expect(codex).toContainText(warning);
  await codex.click();
  await expect(page.locator('[data-status-popover="codex"]').getByText(warning, { exact: true })).toBeVisible();
});
