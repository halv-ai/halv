import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

// QA #2447 (PR #376). Not part of the PR.
const OUT = process.env.QA_OUT ?? "/tmp/qa-2447";
const SIDE = process.env.QA_SIDE ?? "head";
const ON = "projectTree,workspaceTabs,shellTabs,perProjectTheme,customThemes";
const OFF = "projectTree,workspaceTabs,shellTabs,customThemes";
const OCEAN = { id: "ocean", name: "Ocean", appearance: "dark", canvas: "#0f1d2b", accent: "#5fb3d9" };
const HALV = "/Users/auditor/Projects/halv";
const DS = "/Users/auditor/Projects/design-system";

async function seed(page: Page, themes: Record<string, string>, extra: Record<string, string> = {}) {
  await page.addInitScript(
    ({ palettes, themes, extra }) => {
      if (localStorage.getItem("halv.project-themes.v1") !== null) return;
      localStorage.setItem("halv.custom-themes.v1", JSON.stringify({ activeId: null, themes: palettes }));
      localStorage.setItem("halv.project-themes.v1", JSON.stringify(themes));
      for (const [k, v] of Object.entries(extra)) localStorage.setItem(k, v);
    },
    { palettes: [OCEAN], themes, extra },
  );
}

async function openTree(page: Page, theme: "dark" | "light", flags: string) {
  await openVisualState(page, theme === "light" ? "workspace-tabs-light" : "workspace-tabs-dark", `flags=${flags}&sidebar=projects&ghostty=off`);
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
}
const item = (page: Page, key: string) => page.locator(`[role="treeitem"][data-tree-key="${key}"]`);
const row = (page: Page, key: string) => item(page, key).locator(":scope > .project-tree-row");
const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT}/${SIDE}-${name}.png` });
const root = (page: Page) => page.locator("html");

async function openMenu(page: Page, id = 1) {
  await row(page, `project:${id}`).click({ button: "right" });
  const menu = page.getByRole("menu").first();
  await expect(menu).toBeVisible();
  return menu;
}

for (const theme of ["light", "dark"] as const) {
  for (const flag of ["on", "off"] as const) {
    test(`surface ${theme} flag ${flag}`, async ({ page }) => {
      const other = theme === "light" ? "builtin:dark" : "builtin:light";
      await seed(page, flag === "off" ? { [HALV]: other } : {});
      await openTree(page, theme, flag === "on" ? ON : OFF);
      await expect(root(page)).toHaveAttribute("data-theme", theme);
      await shot(page, `${theme}-flag-${flag}-1-tree`);
      const menu = await openMenu(page);
      await shot(page, `${theme}-flag-${flag}-2-menu`);
      const settingsItem = menu.getByRole("menuitem", { name: "Project settings…", exact: true });
      if (SIDE === "main" || flag === "off") {
        await expect(settingsItem).toHaveCount(0);
        return;
      }
      await settingsItem.click();
      const dialog = page.getByRole("dialog", { name: "Project settings", exact: true });
      await expect(dialog.getByLabel("Theme", { exact: true })).toHaveValue("app");
      await shot(page, `${theme}-flag-on-3-dialog`);
      await dialog.getByLabel("Theme", { exact: true }).selectOption(other);
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      const flipped = theme === "light" ? "dark" : "light";
      await expect(root(page)).toHaveAttribute("data-theme", flipped);
      await shot(page, `${theme}-flag-on-4-project1-${flipped}`);
      await row(page, "workspace:primary-2").click();
      await expect(item(page, "workspace:primary-2")).toHaveAttribute("aria-current", "page");
      await expect(root(page)).toHaveAttribute("data-theme", theme);
      await shot(page, `${theme}-flag-on-5-project2-app-theme`);
      if (theme === "dark") {
        // Ocean on project 2 in the dark app theme.
        await openMenu(page, 2);
        await page.getByRole("menu").first().getByRole("menuitem", { name: "Project settings…", exact: true }).click();
        await dialog.getByLabel("Theme", { exact: true }).selectOption("custom:ocean");
        await dialog.getByRole("button", { name: "Save", exact: true }).click();
        await expect(root(page)).toHaveAttribute("data-custom-theme", "ocean");
        await shot(page, `dark-flag-on-6-project2-ocean`);
      }
    });
  }
}

test("head only: rename keeps the theme", async ({ page }) => {
  test.skip(SIDE !== "head");
  await seed(page, { [HALV]: "custom:ocean" });
  await openTree(page, "light", ON);
  await expect(root(page)).toHaveAttribute("data-custom-theme", "ocean");
  // Rename = the same folder listed with another name (upsert_project).
  await page.evaluate(async () => {
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const list = ipc.project.list;
    ipc.project.list = async () =>
      (await list()).map((p) => (p.rootPath === "/Users/auditor/Projects/halv" ? { ...p, name: "Halv Renamed" } : p));
  });
  // A successful removal of project 2 reloads the list.
  await row(page, "project:2").click({ button: "right" });
  await page.getByRole("menu").first().getByRole("menuitem", { name: "Remove project from Halv…" }).click();
  const rm = page.getByRole("dialog", { name: "Remove project" });
  await rm.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(item(page, "project:1")).toContainText("Halv Renamed");
  await row(page, "workspace:primary-1").click();
  await expect(root(page)).toHaveAttribute("data-custom-theme", "ocean");
  const stored = await page.evaluate(() => localStorage.getItem("halv.project-themes.v1"));
  expect(JSON.parse(stored ?? "{}")).toEqual({ [HALV]: "custom:ocean" });
  await shot(page, "extra-rename-keeps-ocean");
});

test("head only: customThemes off falls back, on again restores", async ({ page }) => {
  test.skip(SIDE !== "head");
  await seed(page, { [HALV]: "custom:ocean" });
  await openTree(page, "light", "projectTree,workspaceTabs,shellTabs,perProjectTheme");
  await expect(root(page)).not.toHaveAttribute("data-custom-theme");
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  const menu = await openMenu(page);
  await menu.getByRole("menuitem", { name: "Project settings…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Project settings", exact: true });
  const select = dialog.getByLabel("Theme", { exact: true });
  await expect(select).toHaveValue("app");
  await expect(select.locator("option")).toHaveText(["Use the app theme", "Light", "Dark"]);
  await expect(dialog).toContainText("The palette of this project is not available.");
  await shot(page, "extra-customthemes-off-dialog");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem("halv.project-themes.v1"))) ?? "{}")).toEqual({
    [HALV]: "custom:ocean",
  });
  await openTree(page, "light", ON);
  await expect(root(page)).toHaveAttribute("data-custom-theme", "ocean");
});

test("head only: System keeps following the OS after leaving a themed project", async ({ page }) => {
  test.skip(SIDE !== "head");
  await seed(page, { [HALV]: "builtin:dark" });
  // The harness writes halv.theme on load: force System instead.
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      return set.call(this, key, key === "halv.theme" ? "system" : value);
    };
  });
  await page.emulateMedia({ colorScheme: "light" });
  await openTree(page, "light", ON);
  const pref = await root(page).getAttribute("data-theme-preference");
  expect(pref).toBe("system");
  await expect(root(page)).toHaveAttribute("data-theme", "dark"); // project 1 = Dark
  await page.emulateMedia({ colorScheme: "light" });
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await row(page, "workspace:primary-2").click();
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(root(page)).toHaveAttribute("data-theme", "light");
});

test("head only: pt-BR dialog", async ({ page }) => {
  test.skip(SIDE !== "head");
  await seed(page, {}, { "halv.language": "pt-BR" });
  await openTree(page, "dark", ON);
  await page.evaluate(async () => {
    const m = (await import("/src/i18n/runtime.tsx")) as { setActiveLocale?: (l: string) => void };
    m.setActiveLocale?.("pt-BR");
  });
  await row(page, "project:1").click({ button: "right" });
  const menu = page.getByRole("menu").first();
  await shot(page, "extra-ptbr-menu");
  await menu.getByRole("menuitem").filter({ hasText: /Configura/ }).first().click();
  await shot(page, "extra-ptbr-dialog");
});

test("head only: conversation view (workspaceTabs off) follows the conversation's project", async ({ page }) => {
  test.skip(SIDE !== "head");
  await seed(page, { [HALV]: "builtin:dark" });
  await openVisualState(page, "chat-active", "flags=perProjectTheme,customThemes&theme=light");
  const info = await page.evaluate(() => document.documentElement.dataset.theme);
  test.info().annotations.push({ type: "theme", description: String(info) });
  await shot(page, "extra-conversation-view");
  const results: string[] = [];
  for (const title of ["Audit agent refactor", "Streaming markdown polish", "Proxy restart investigation", "Release checklist"]) {
    await page.getByText(title, { exact: true }).first().click();
    await page.waitForTimeout(400);
    const crumb = (await page.locator("header, [class*=breadcrumb]").first().innerText().catch(() => "?")).slice(0, 60);
    const th = await page.evaluate(() => document.documentElement.dataset.theme);
    results.push(`${title} | ${crumb.replace(/\n/g, " ")} | ${th}`);
    if (th === "dark") await shot(page, "extra-conversation-project-dark");
  }
  test.info().annotations.push({ type: "convs", description: results.join(" || ") });
});
