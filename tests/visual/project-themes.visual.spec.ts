import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

// A palette for each project (#128): the project settings dialog and the
// switch between projects.

const FLAGS = "projectTree,workspaceTabs,shellTabs,perProjectTheme,customThemes";
const OCEAN = { id: "ocean", name: "Ocean", appearance: "dark", canvas: "#0f1d2b", accent: "#5fb3d9" };

async function seed(page: Page, projectThemes: Record<string, string>) {
  await page.addInitScript(
    ({ ocean, themes }) => {
      // Only the first load seeds: a reload keeps what the test saved.
      if (localStorage.getItem("halv.project-themes.v1") !== null) return;
      localStorage.setItem("halv.custom-themes.v1", JSON.stringify({ activeId: null, themes: [ocean] }));
      localStorage.setItem("halv.project-themes.v1", JSON.stringify(themes));
    },
    { ocean: OCEAN, themes: projectThemes },
  );
}

async function openTree(page: Page, theme: "dark" | "light", flags = FLAGS) {
  await openVisualState(
    page,
    theme === "light" ? "workspace-tabs-light" : "workspace-tabs-dark",
    `flags=${flags}&sidebar=projects&ghostty=off`,
  );
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
}

function item(page: Page, key: string) {
  return page.locator(`[role="treeitem"][data-tree-key="${key}"]`);
}

function treeMenu(page: Page) {
  return page.getByRole("menu").first();
}

async function openSettings(page: Page) {
  await item(page, "project:1").locator(":scope > .project-tree-row").click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Project settings…", exact: true }).click();
  return page.getByRole("dialog", { name: "Project settings", exact: true });
}

for (const theme of ["light", "dark"] as const) {
  test(`the project settings show the theme choice (${theme})`, async ({ page }) => {
    await seed(page, {});
    await openTree(page, theme);
    const dialog = await openSettings(page);
    const select = dialog.getByLabel("Theme", { exact: true });
    await expect(select).toHaveValue("app");
    await expect(select.locator("option")).toHaveText(["Use the app theme", "Light", "Dark", "Ocean"]);
    // The native select arrow differs by about 75 px between a local Mac and
    // the macOS runner (custom-themes and tree-new-worktree show it too).
    await expect(dialog).toHaveScreenshot(`project-settings-${theme}.png`, { maxDiffPixels: 120 });
  });
}

test("a project palette applies on its own workspaces only, without a stale frame", async ({ page }) => {
  await seed(page, {});
  await openTree(page, "light");
  const root = page.locator("html");
  await expect(item(page, "workspace:primary-1")).toHaveAttribute("aria-current", "page");
  await expect(root).not.toHaveAttribute("data-custom-theme");

  const dialog = await openSettings(page);
  await dialog.getByLabel("Theme", { exact: true }).selectOption("custom:ocean");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(root).toHaveAttribute("data-custom-theme", "ocean");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await test.info().attach("project-theme-ocean.png", {
    body: await page.screenshot(),
    contentType: "image/png",
  });

  // Each frame records the current project row and the palette. No frame
  // may show the second project with the palette of the first.
  await page.evaluate(() => {
    const frames: string[] = [];
    (window as typeof window & { __themeFrames?: string[] }).__themeFrames = frames;
    const sample = () => {
      const current = document.querySelector('[role="treeitem"][aria-current="page"]');
      frames.push(`${current?.getAttribute("data-tree-key") ?? ""}|${document.documentElement.dataset.customTheme ?? ""}`);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await item(page, "workspace:primary-2").locator(":scope > .project-tree-row").click();
  await expect(item(page, "workspace:primary-2")).toHaveAttribute("aria-current", "page");
  await expect(root).not.toHaveAttribute("data-custom-theme");
  await expect(root).toHaveAttribute("data-theme", "light");
  const frames = await page.evaluate(
    () => (window as typeof window & { __themeFrames?: string[] }).__themeFrames ?? [],
  );
  expect(frames.filter((frame) => frame === "workspace:primary-2|ocean")).toEqual([]);

  await item(page, "workspace:primary-1").locator(":scope > .project-tree-row").click();
  await expect(root).toHaveAttribute("data-custom-theme", "ocean");

  // The choice stays after a reload.
  await page.reload();
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  await expect(root).toHaveAttribute("data-custom-theme", "ocean");
});

test("a missing palette falls back to the app theme and says so", async ({ page }) => {
  await seed(page, { "1": "custom:gone" });
  await openTree(page, "light");
  const root = page.locator("html");
  await expect(root).not.toHaveAttribute("data-custom-theme");
  await expect(root).toHaveAttribute("data-theme", "light");
  const dialog = await openSettings(page);
  await expect(dialog.getByLabel("Theme", { exact: true })).toHaveValue("app");
  await expect(dialog).toContainText("The palette of this project is not available. The project uses the app theme.");
});

test("with the flag off, the menu has no settings and the saved choice does nothing", async ({ page }) => {
  await seed(page, { "1": "builtin:dark" });
  await openTree(page, "light", "projectTree,workspaceTabs,shellTabs,customThemes");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await item(page, "project:1").locator(":scope > .project-tree-row").click({ button: "right" });
  await expect(treeMenu(page)).toBeVisible();
  await expect(treeMenu(page).getByRole("menuitem", { name: "Project settings…", exact: true })).toHaveCount(0);
});
