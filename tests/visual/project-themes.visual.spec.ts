import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

// A palette for each project (#128): the project settings dialog and the
// switch between projects.

const FLAGS = "projectTree,workspaceTabs,shellTabs,perProjectTheme,customThemes";
const OCEAN = { id: "ocean", name: "Ocean", appearance: "dark", canvas: "#0f1d2b", accent: "#5fb3d9" };
// The contrast checks refuse it, so no project may use it.
const DIM = {
  id: "dim",
  name: "Dim",
  appearance: "dark",
  canvas: "#0f1d2b",
  accent: "#5fb3d9",
  colors: { "surface-base": "#777777", "surface-raised": "#ffffff", "surface-sunken": "#000000" },
};
// The folders of the fixture projects: the key of a project theme.
const HALV = "/Users/auditor/Projects/halv";
const DESIGN_SYSTEM = "/Users/auditor/Projects/design-system";
const FRESH = "/Users/auditor/Projects/fresh";

async function seed(page: Page, projectThemes: Record<string, string>) {
  await page.addInitScript(
    ({ palettes, themes }) => {
      // Only the first load seeds: a reload keeps what the test saved.
      if (localStorage.getItem("halv.project-themes.v1") !== null) return;
      localStorage.setItem("halv.custom-themes.v1", JSON.stringify({ activeId: null, themes: palettes }));
      localStorage.setItem("halv.project-themes.v1", JSON.stringify(themes));
    },
    { palettes: [OCEAN, DIM], themes: projectThemes },
  );
}

function storedThemes(page: Page) {
  return page.evaluate(
    () => JSON.parse(localStorage.getItem("halv.project-themes.v1") ?? "null") as unknown,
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

async function openSettings(page: Page, projectId = 1) {
  await item(page, `project:${projectId}`).locator(":scope > .project-tree-row").click({ button: "right" });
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

for (const [palette, why] of [
  ["custom:gone", "deleted"],
  ["custom:dim", "without contrast"],
] as const) {
  test(`a palette ${why} falls back to the app theme and says so`, async ({ page }) => {
    await seed(page, { [HALV]: palette });
    await openTree(page, "light");
    const root = page.locator("html");
    await expect(root).not.toHaveAttribute("data-custom-theme");
    await expect(root).toHaveAttribute("data-theme", "light");
    const dialog = await openSettings(page);
    const select = dialog.getByLabel("Theme", { exact: true });
    await expect(select).toHaveValue("app");
    // The picker offers only the palettes that a project can use.
    await expect(select.locator("option")).toHaveText(["Use the app theme", "Light", "Dark", "Ocean"]);
    await expect(dialog).toContainText("The palette of this project is not available. The project uses the app theme.");
  });
}

type ReuseWindow = typeof window & { failNextRemoval?: boolean };

// SQLite gives a removed project's ID to the next project (INTEGER PRIMARY
// KEY). Here a project of another folder takes ID 2 as Design System goes.
async function reuseRemovedId(page: Page, rootPath: string) {
  await page.evaluate(async (fresh) => {
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const list = ipc.project.list;
    const remove = ipc.project.remove;
    const reused = { id: 2, name: "Fresh", rootPath: fresh, trustLevel: null, approvalPolicy: "ask" as const };
    let removed = false;
    (window as ReuseWindow).failNextRemoval = true;
    ipc.project.remove = async (args) => {
      if ((window as ReuseWindow).failNextRemoval) {
        (window as ReuseWindow).failNextRemoval = false;
        throw new Error("The project is busy.");
      }
      await remove(args);
      removed = true;
    };
    ipc.project.list = async () => {
      const rows = await list();
      if (!removed || rows.some((row) => row.id === reused.id)) return rows;
      return [...rows, { ...reused, createdAt: new Date().toISOString() }];
    };
  }, rootPath);
}

async function removeProject(page: Page, projectId: number) {
  await item(page, `project:${projectId}`).locator(":scope > .project-tree-row").click({ button: "right" });
  await treeMenu(page).getByRole("menuitem", { name: "Remove project from Halv…" }).click();
  const dialog = page.getByRole("dialog", { name: "Remove project" });
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

for (const flags of [FLAGS, "projectTree,workspaceTabs,shellTabs,customThemes"]) {
  const flagOn = flags === FLAGS;
  test(`a project that takes a removed project's ID starts with the app theme (flag ${flagOn ? "on" : "off"})`, async ({
    page,
  }) => {
    await seed(page, { [HALV]: "custom:ocean", [DESIGN_SYSTEM]: "builtin:dark" });
    await openTree(page, "light", flags);
    const root = page.locator("html");
    if (flagOn) {
      await item(page, "workspace:primary-2").locator(":scope > .project-tree-row").click();
      await expect(root).toHaveAttribute("data-theme", "dark");
    }
    await reuseRemovedId(page, FRESH);

    // A failed removal keeps the theme.
    await removeProject(page, 2);
    await expect(page.getByRole("alert").filter({ hasText: "The project is busy." })).toBeVisible();
    expect(await storedThemes(page)).toEqual({ [HALV]: "custom:ocean", [DESIGN_SYSTEM]: "builtin:dark" });

    // The removal that works clears it, with the flag on or off.
    await removeProject(page, 2);
    await expect(item(page, "project:2")).toContainText("Fresh");
    expect(await storedThemes(page)).toEqual({ [HALV]: "custom:ocean" });
    if (!flagOn) return;

    await item(page, "workspace:primary-2").locator(":scope > .project-tree-row").click();
    await expect(item(page, "workspace:primary-2")).toHaveAttribute("aria-current", "page");
    await expect(root).toHaveAttribute("data-theme", "light");
    await expect(root).not.toHaveAttribute("data-custom-theme");
    const dialog = await openSettings(page, 2);
    await expect(dialog.getByLabel("Theme", { exact: true })).toHaveValue("app");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

    // After a reload the fixture adds Design System again, at ID 2 and in
    // its old folder: a new project, which starts with the app theme.
    await page.reload();
    await page.locator('main[data-workspace-tabs="ready"]').waitFor();
    await expect(item(page, "project:2")).toContainText("Design System");
    await item(page, "workspace:primary-2").locator(":scope > .project-tree-row").click();
    await expect(item(page, "workspace:primary-2")).toHaveAttribute("aria-current", "page");
    await expect(root).toHaveAttribute("data-theme", "light");
    await item(page, "workspace:primary-1").locator(":scope > .project-tree-row").click();
    await expect(root).toHaveAttribute("data-custom-theme", "ocean");
  });
}

test("an ID key from before the folder key applies to no project", async ({ page }) => {
  await seed(page, { "2": "builtin:dark" });
  await openTree(page, "light");
  await item(page, "workspace:primary-2").locator(":scope > .project-tree-row").click();
  await expect(item(page, "workspace:primary-2")).toHaveAttribute("aria-current", "page");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

test("with the flag off, the menu has no settings and the saved choice does nothing", async ({ page }) => {
  await seed(page, { [HALV]: "builtin:dark" });
  await openTree(page, "light", "projectTree,workspaceTabs,shellTabs,customThemes");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await item(page, "project:1").locator(":scope > .project-tree-row").click({ button: "right" });
  await expect(treeMenu(page)).toBeVisible();
  await expect(treeMenu(page).getByRole("menuitem", { name: "Project settings…", exact: true })).toHaveCount(0);
});
