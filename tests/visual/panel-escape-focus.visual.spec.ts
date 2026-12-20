import { expect, test } from "@playwright/test";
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

test("Run › More › Local environments returns focus to More actions on Escape", async ({ page }) => {
  await page.addInitScript((path) => {
    localStorage.setItem("halv.localEnvironment.v2.1", path);
  }, ENVIRONMENT_FILE);
  await openWorkspaceTabsWithShells(page, "dark", "environments=1");
  await page.keyboard.press("Meta+t");
  const more = strip(page).getByRole("button", { name: "More actions", exact: true });
  await more.press("Enter");
  await page.keyboard.press("ArrowUp");
  const configure = strip(page).getByRole("menuitem", { name: "Local environments…" });
  await expect(configure).toBeFocused();
  await configure.press("Enter");

  const dialog = page.getByRole("dialog", { name: "Local environments", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "+ Environment", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(more).toBeFocused();
});
