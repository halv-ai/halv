import { test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";
const FL = process.env.QA_FLAGS ?? "projectTree,workspaceTabs,shellTabs,perProjectTheme,customThemes";
async function trace(page: Page, label: string) {
  const out: string[] = [];
  const d = () => page.evaluate(() => {
    const a = document.activeElement;
    const dlg = a?.closest('[role="dialog"]');
    return `${a?.tagName}${a?.id ? "#" + a.id : ""}[${(a?.getAttribute("aria-label") ?? a?.textContent ?? "").trim().slice(0, 18)}] in=${!!dlg} dialogs=${document.querySelectorAll('[role="dialog"]').length}`;
  });
  out.push("open: " + (await d()));
  for (let i = 0; i < 7; i++) { await page.keyboard.press("Tab"); out.push(`tab${i + 1}: ` + (await d())); }
  for (let i = 0; i < 3; i++) { await page.keyboard.press("Shift+Tab"); out.push(`stab${i + 1}: ` + (await d())); }
  test.info().annotations.push({ type: label, description: out.join("\n") });
  console.log(label + "\n" + out.join("\n"));
}
for (const which of ["Project settings…", "Remove project from Halv…", "New group…"]) {
  test(`focus ${which}`, async ({ page }) => {
    await openVisualState(page, "workspace-tabs-light", `flags=${FL}&sidebar=projects&ghostty=off`);
    await page.locator('main[data-workspace-tabs="ready"]').waitFor();
    await page.locator('[role="treeitem"][data-tree-key="project:1"] > .project-tree-row').click({ button: "right" });
    const menu = page.getByRole("menu").first();
    const items = await menu.getByRole("menuitem").allInnerTexts();
    console.log("menu: " + items.join(" | "));
    const mi = menu.getByRole("menuitem", { name: which });
    if (!(await mi.count())) { console.log("no item " + which); return; }
    await mi.first().click();
    await page.waitForTimeout(300);
    await trace(page, which);
  });
}
