import { expect, test } from "@playwright/test";
import { openVisualState } from "./capture";

test("the status line sits under the whole window and the drawer leaves it visible", async ({ page }, testInfo) => {
  await openVisualState(page, "chat-active");
  const bar = page.getByRole("region", { name: "Status bar", exact: true });
  const box = await bar.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBe(24);
  expect(box!.x).toBe(0);
  expect(box!.width).toBe(1280);
  expect(box!.y + box!.height).toBe(800);

  const navigation = await page
    .getByRole("complementary", { name: "Conversation navigation" })
    .boundingBox();
  expect(navigation!.y + navigation!.height).toBeLessThanOrEqual(box!.y);

  await bar.getByRole("button", { name: /saved/ }).click();
  const drawer = page.locator("#savings-drawer");
  await expect(drawer).toBeVisible();
  const drawerBox = await drawer.boundingBox();
  expect(drawerBox!.y + drawerBox!.height).toBeLessThanOrEqual(box!.y);
  await expect(bar.getByRole("button", { name: /saved/ })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await page.screenshot({ path: testInfo.outputPath("status-bar-drawer.png") });
});

test("the native popover switches accounts, shows the pending state, and closes", async ({ page }, testInfo) => {
  await openVisualState(page, "status-bar-wallet");
  const pill = page.locator('[data-status-provider="claude"]');
  await expect(pill).toHaveAttribute("aria-expanded", "true");
  await expect(pill).toContainText("13% used 3h 54m");
  await expect(pill).toContainText("41% used 6d 7h");

  const popover = page.getByRole("dialog", { name: "Claude usage and accounts" });
  const active = popover.locator('button[aria-current="true"]');
  await expect(active).toContainText("dev@acme.example");
  await expect(active).toContainText("Active", { useInnerText: true });

  // Hold the native switch long enough to assert the pending state.
  await page.evaluate(async () => {
    // @ts-expect-error The dev server serves the source module.
    const { ipc } = await import("/src/ipc.ts");
    const select = ipc.wallet.select;
    ipc.wallet.select = async (args: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return select(args);
    };
  });
  const personal = popover.getByRole("button", { name: /auditor\.personal@example\.com/ });
  await personal.click();
  await expect(personal).toContainText("Switching…");
  await expect(personal).toHaveAttribute("aria-current", "true");
  await expect(pill).toContainText("8% used");
  await popover.screenshot({ path: testInfo.outputPath("status-bar-switched.png") });

  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(pill).toBeFocused();
  await expect(pill).toHaveAttribute("aria-expanded", "false");

  await pill.click();
  await expect(popover).toBeVisible();
  await page.mouse.click(640, 300);
  await expect(popover).toBeHidden();
});

test("a status bar account that needs sign-in opens targeted Settings sign-in", async ({ page }) => {
  await openVisualState(page, "wallet-legacy");
  await page.locator('[data-status-provider="claude"]').click();
  const popover = page.getByRole("dialog", { name: "Claude usage and accounts" });
  await popover.getByRole("button", { name: "Sign in as research@lab.example" }).click({ timeout: 4000 });
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  const signIn = settings.getByRole("region", { name: "Add Claude account" });
  await expect(signIn).toContainText("In the terminal, sign in to Claude as research@lab.example.");
  await signIn.getByRole("button", { name: "Save account" }).click();
  await expect(signIn).toHaveCount(0);
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await page.locator('[data-status-provider="claude"]').click();
  await expect(popover.getByRole("button", { name: /^research@lab\.example active/ })).toBeVisible();
});

test("popover links open Settings connections and start the add flow", async ({ page }) => {
  await openVisualState(page, "status-bar-wallet");
  const popover = page.getByRole("dialog", { name: "Claude usage and accounts" });
  await popover.getByRole("button", { name: "Manage accounts…", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings.getByRole("button", { name: /^AI connections/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(settings.getByRole("group", { name: "Claude accounts" })).toContainText("dev@acme.example");
  await settings.getByRole("button", { name: "Close", exact: true }).click();

  await page.locator('[data-status-provider="codex"]').click();
  await page
    .getByRole("dialog", { name: "Codex usage and accounts" })
    .getByRole("button", { name: "Add account…", exact: true })
    .click();
  await expect(
    settings.getByRole("region", { name: "Add Codex account", exact: true }),
  ).toBeVisible();
});

test("narrow windows step the pills down to compact and letter badges", async ({ page }, testInfo) => {
  await openVisualState(page, "status-bar-wallet");
  await page.keyboard.press("Escape");
  const pill = page.locator('[data-status-provider="claude"]');

  await page.setViewportSize({ width: 800, height: 700 });
  await expect(pill).toHaveText(/41% used 6d 7h/);
  await expect(pill).not.toContainText("13% used");
  await expect(pill.locator("[data-usage-bar]")).toHaveCount(0);

  await page.setViewportSize({ width: 450, height: 700 });
  await expect(pill).toHaveText(/C\s*41%/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("status-bar-minimal.png") });
});
