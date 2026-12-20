import { expect, test, type Locator, type Page } from "@playwright/test";
import { openWorkspaceTabsWithShells, strip } from "./workspaceTabsProbe";

type HeldWindow = typeof window & { releaseEnvironmentReads: () => void };

const ENVIRONMENT_FILE = "/Users/auditor/Projects/halv/.codex/environments/environment.toml";

for (const [item, title] of [
  ["Agent sessions", "Agent sessions"],
  ["Local environments", "Local environments"],
  ["Import sessions…", "Import sessions"],
]) {
  test(`${title} takes focus and returns it to the workspace menu on Escape`, async ({ page }) => {
    await openWorkspaceTabsWithShells(page);
    const menu = page.getByLabel("Workspace and application menu", { exact: true });
    await menu.press("Enter");
    await page.getByRole("button", { name: item, exact: true }).press("Enter");

    const dialog = page.getByRole("dialog", { name: title, exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(menu).toBeFocused();
  });
}

test("Escape from Keyboard shortcuts returns focus to Commands", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  const commands = page.getByRole("button", { name: "Commands", exact: true });
  await commands.press("Enter");
  const search = page.getByRole("combobox", { name: "Search commands" });
  await expect(search).toBeFocused();
  await search.fill("shortcuts");
  await search.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  await expect(dialog).toBeVisible();
  await expect(search).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(commands).toBeFocused();
});

test("Local environments returns focus to its trigger when focus moved during the read", async ({ page }) => {
  await openWorkspaceTabsWithShells(page);
  await page.evaluate(async () => {
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const list = ipc.local.environmentList;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    (window as HeldWindow).releaseEnvironmentReads = release;
    ipc.local.environmentList = async (args) => {
      await held;
      return list(args);
    };
  });
  const menu = page.getByLabel("Workspace and application menu", { exact: true });
  await menu.press("Enter");
  await page.getByRole("button", { name: "Local environments", exact: true }).press("Enter");
  const commands = page.getByRole("button", { name: "Commands", exact: true });
  await commands.focus();
  await page.evaluate(() => (window as HeldWindow).releaseEnvironmentReads());

  const dialog = page.getByRole("dialog", { name: "Local environments", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(menu).toBeFocused();
});

/** Opens the Run fixture with one shell tab, once the shell has taken the keys:
 *  a shell that attaches later pulls the focus out of the Run menu. */
async function openRunStrip(page: Page) {
  await page.addInitScript((path) => {
    localStorage.setItem("halv.localEnvironment.v2.1", path);
  }, ENVIRONMENT_FILE);
  await openWorkspaceTabsWithShells(page, "dark", "environments=1");
  await page.keyboard.press("Meta+t");
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.closest(".terminal-pane") !== null))
    .toBe(true);
  return strip(page).getByRole("button", { name: "More actions", exact: true });
}

async function openConfigureFromMore(page: Page, more: Locator) {
  await more.press("Enter");
  await page.keyboard.press("ArrowUp");
  const configure = strip(page).getByRole("menuitem", { name: "Local environments…" });
  await expect(configure).toBeFocused();
  await configure.press("Enter");
}

/** Holds the next environment reads until the test releases them with no
 *  environment, as when the selected file was deleted on disk. */
async function holdEnvironmentReadsEmpty(page: Page) {
  await page.evaluate(async () => {
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    (window as HeldWindow).releaseEnvironmentReads = release;
    ipc.local.environmentList = async () => {
      await held;
      return [];
    };
  });
}

test("Run › More › Local environments returns focus to More actions on Escape", async ({ page }) => {
  const more = await openRunStrip(page);
  await openConfigureFromMore(page, more);

  const dialog = page.getByRole("dialog", { name: "Local environments", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "+ Environment", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();
});

test("Escape falls back to the workspace menu when the read removes the last Run action", async ({ page }) => {
  const more = await openRunStrip(page);
  await holdEnvironmentReadsEmpty(page);
  await openConfigureFromMore(page, more);
  await page.evaluate(() => (window as HeldWindow).releaseEnvironmentReads());

  const dialog = page.getByRole("dialog", { name: "Local environments", exact: true });
  await expect(dialog).toBeVisible();
  await expect(more).toHaveCount(0);
  await expect(dialog.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByLabel("Workspace and application menu", { exact: true })).toBeFocused();
});

test("Escape falls back to the workspace menu when the focus was on the body as the read removed Run", async ({ page }) => {
  const more = await openRunStrip(page);
  await holdEnvironmentReadsEmpty(page);
  await openConfigureFromMore(page, more);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await page.evaluate(() => (window as HeldWindow).releaseEnvironmentReads());

  const dialog = page.getByRole("dialog", { name: "Local environments", exact: true });
  await expect(dialog).toBeVisible();
  await expect(more).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByLabel("Workspace and application menu", { exact: true })).toBeFocused();
});

test("Escape returns to Commands when focus moved there before the read removed Run", async ({ page }) => {
  const more = await openRunStrip(page);
  await holdEnvironmentReadsEmpty(page);
  await openConfigureFromMore(page, more);
  const commands = page.getByRole("button", { name: "Commands", exact: true });
  await commands.focus();
  await page.evaluate(() => (window as HeldWindow).releaseEnvironmentReads());

  const dialog = page.getByRole("dialog", { name: "Local environments", exact: true });
  await expect(dialog).toBeVisible();
  await expect(more).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(commands).toBeFocused();
});
