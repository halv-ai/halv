import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

// QA #2447 (PR #376), extra cases by qa-halv. Not part of the PR.
const OUT = process.env.QA_OUT ?? "/tmp/qa-2447b";
const ON = "projectTree,workspaceTabs,shellTabs,perProjectTheme,customThemes";
const OFF = "projectTree,workspaceTabs,shellTabs,customThemes";
const OCEAN = { id: "ocean", name: "Ocean", appearance: "dark", canvas: "#0f1d2b", accent: "#5fb3d9" };
const HARBOR = { id: "harbor", name: "Harbor", appearance: "light", canvas: "#f4f1ea", accent: "#1f5f7a" };
const DIM = {
  id: "dim",
  name: "Dim",
  appearance: "dark",
  canvas: "#0f1d2b",
  accent: "#5fb3d9",
  colors: { "surface-base": "#777777", "surface-raised": "#ffffff", "surface-sunken": "#000000" },
};
const HALV = "/Users/auditor/Projects/halv";
const DS = "/Users/auditor/Projects/design-system";
const FRESH = "/Users/auditor/Projects/fresh";

async function seed(page: Page, themes: Record<string, string>, activeId: string | null = null) {
  await page.addInitScript(
    ({ palettes, themes, activeId }) => {
      if (localStorage.getItem("halv.project-themes.v1") !== null) return;
      localStorage.setItem("halv.custom-themes.v1", JSON.stringify({ activeId, themes: palettes }));
      localStorage.setItem("halv.project-themes.v1", JSON.stringify(themes));
    },
    { palettes: [OCEAN, HARBOR, DIM], themes, activeId },
  );
}
async function openTree(page: Page, theme: "dark" | "light", flags = ON) {
  await openVisualState(page, theme === "light" ? "workspace-tabs-light" : "workspace-tabs-dark", `flags=${flags}&sidebar=projects&ghostty=off`);
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
}
const item = (page: Page, key: string) => page.locator(`[role="treeitem"][data-tree-key="${key}"]`);
const row = (page: Page, key: string) => item(page, key).locator(":scope > .project-tree-row");
const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT}/${name}.png` });
const root = (page: Page) => page.locator("html");
const stored = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("halv.project-themes.v1") ?? "null") as unknown);
async function openSettings(page: Page, id = 1) {
  await row(page, `project:${id}`).click({ button: "right" });
  await page.getByRole("menu").first().getByRole("menuitem", { name: "Project settings…", exact: true }).click();
  return page.getByRole("dialog", { name: "Project settings", exact: true });
}
async function startFrames(page: Page) {
  await page.evaluate(() => {
    const frames: string[] = [];
    (window as unknown as { __f: string[] }).__f = frames;
    const sample = () => {
      const cur = document.querySelector('[role="treeitem"][aria-current="page"]');
      const d = document.documentElement.dataset;
      frames.push(`${cur?.getAttribute("data-tree-key") ?? ""}|${d.theme ?? ""}|${d.customTheme ?? ""}`);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}
const frames = (page: Page) => page.evaluate(() => [...new Set((window as unknown as { __f: string[] }).__f)]);
async function state(page: Page) {
  return page.evaluate(() => {
    const d = document.documentElement.dataset;
    return `${d.theme ?? ""}|${d.customTheme ?? ""}`;
  });
}

test("switching between themed projects never leaks, app palette comes back, reload keeps it", async ({ page }) => {
  // App theme = Harbor (custom, light). Project 1 = Dark, project 2 = Ocean.
  await seed(page, { [HALV]: "builtin:dark", [DS]: "custom:ocean" }, "harbor");
  await openTree(page, "light");
  await expect(item(page, "workspace:primary-1")).toHaveAttribute("aria-current", "page");
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await expect(root(page)).not.toHaveAttribute("data-custom-theme");
  await shot(page, "b-switch-1-project1-dark");
  await startFrames(page);
  const seen: string[] = [];
  for (let i = 0; i < 3; i++) {
    await row(page, "workspace:primary-2").click();
    await expect(item(page, "workspace:primary-2")).toHaveAttribute("aria-current", "page");
    await expect(root(page)).toHaveAttribute("data-custom-theme", "ocean");
    seen.push(await state(page));
    if (i === 0) await shot(page, "b-switch-2-project2-ocean");
    await row(page, "workspace:primary-1").click();
    await expect(item(page, "workspace:primary-1")).toHaveAttribute("aria-current", "page");
    await expect(root(page)).toHaveAttribute("data-theme", "dark");
    await expect(root(page)).not.toHaveAttribute("data-custom-theme");
    seen.push(await state(page));
  }
  const f = await frames(page);
  test.info().annotations.push({ type: "frames", description: f.join(" ; ") });
  expect(f.filter((x) => x.startsWith("workspace:primary-1|") && x !== "workspace:primary-1|dark|")).toEqual([]);
  expect(f.filter((x) => x.startsWith("workspace:primary-2|") && x !== "workspace:primary-2|dark|ocean")).toEqual([]);

  // Project 2 back to the app theme: Harbor (the app palette) shows there.
  let dialog = await openSettings(page, 2);
  await expect(dialog.getByLabel("Theme", { exact: true })).toHaveValue("custom:ocean");
  await dialog.getByLabel("Theme", { exact: true }).selectOption("app");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await row(page, "workspace:primary-2").click();
  await expect(root(page)).toHaveAttribute("data-custom-theme", "harbor");
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await shot(page, "b-switch-3-project2-app-harbor");
  expect(await stored(page)).toEqual({ [HALV]: "builtin:dark" });

  // Reload on project 2, then on project 1.
  await page.reload();
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  const afterReload = `${await page.locator('[role="treeitem"][aria-current="page"]').getAttribute("data-tree-key")}|${await state(page)}`;
  test.info().annotations.push({ type: "after-reload", description: afterReload });
  await row(page, "workspace:primary-1").click();
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await expect(root(page)).not.toHaveAttribute("data-custom-theme");
  await row(page, "workspace:primary-2").click();
  await expect(root(page)).toHaveAttribute("data-custom-theme", "harbor");
  await shot(page, "b-switch-4-after-reload-project2-harbor");
  dialog = await openSettings(page, 1);
  await expect(dialog.getByLabel("Theme", { exact: true })).toHaveValue("builtin:dark");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
});

type W = typeof window & { failNext?: boolean };
async function reuse(page: Page) {
  await page.evaluate(async (fresh) => {
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const list = ipc.project.list;
    const remove = ipc.project.remove;
    let removed = false;
    (window as W).failNext = true;
    ipc.project.remove = async (args) => {
      if ((window as W).failNext) {
        (window as W).failNext = false;
        throw new Error("The project is busy.");
      }
      await remove(args);
      removed = true;
    };
    ipc.project.list = async () => {
      const rows = await list();
      if (!removed || rows.some((r) => r.id === 2)) return rows;
      return [...rows, { id: 2, name: "Fresh", rootPath: fresh, trustLevel: null, approvalPolicy: "ask" as const, createdAt: new Date().toISOString() }];
    };
  }, FRESH);
}
async function remove(page: Page, id: number) {
  await row(page, `project:${id}`).click({ button: "right" });
  await page.getByRole("menu").first().getByRole("menuitem", { name: "Remove project from Halv…" }).click();
  const d = page.getByRole("dialog", { name: "Remove project" });
  await d.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(d).toHaveCount(0);
}

test("failed removal keeps the theme on screen and on reload; ID reuse starts on the app theme", async ({ page }) => {
  await seed(page, { [HALV]: "custom:ocean", [DS]: "builtin:dark" });
  await openTree(page, "light");
  await row(page, "workspace:primary-2").click();
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await reuse(page);
  await remove(page, 2);
  await expect(page.getByRole("alert").filter({ hasText: "The project is busy." })).toBeVisible();
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await shot(page, "b-remove-1-failed-keeps-dark");
  expect(await stored(page)).toEqual({ [HALV]: "custom:ocean", [DS]: "builtin:dark" });
  await remove(page, 2);
  await expect(item(page, "project:2")).toContainText("Fresh");
  expect(await stored(page)).toEqual({ [HALV]: "custom:ocean" });
  await row(page, "workspace:primary-2").click();
  await expect(item(page, "workspace:primary-2")).toHaveAttribute("aria-current", "page");
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await expect(root(page)).not.toHaveAttribute("data-custom-theme");
  await shot(page, "b-remove-2-reused-id2-fresh-app-theme");
  const dialog = await openSettings(page, 2);
  await expect(dialog.getByLabel("Theme", { exact: true })).toHaveValue("app");
  await expect(dialog).not.toContainText("not available");
  await shot(page, "b-remove-3-reused-id2-dialog");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.reload();
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  await row(page, "workspace:primary-2").click();
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await row(page, "workspace:primary-1").click();
  await expect(root(page)).toHaveAttribute("data-custom-theme", "ocean");
  await shot(page, "b-remove-4-reload-project1-ocean");
});

// Contrast of the picker's text against the painted background (canvas
// pixel read, so oklch/color-mix resolve the same way the page paints).
async function pickerContrast(page: Page) {
  return page.evaluate(() => {
    const dlg = document.querySelector('[role="dialog"]')!;
    const cv = document.createElement("canvas");
    cv.width = cv.height = 1;
    const ctx = cv.getContext("2d", { willReadFrequently: true })!;
    const rgba = (c: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    };
    const bgOf = (el: Element | null): number[] => {
      const layers: number[][] = [];
      for (let e = el; e; e = e.parentElement) {
        const c = rgba(getComputedStyle(e).backgroundColor);
        if (getComputedStyle(e).backgroundColor !== "rgba(0, 0, 0, 0)" && c[3] > 0) {
          layers.push(c);
          if (c[3] === 255) break;
        }
      }
      let out = [255, 255, 255];
      for (const l of layers.reverse()) {
        const a = l[3] / 255;
        out = out.map((v, i) => l[i] * a + v * (1 - a));
      }
      return out;
    };
    const lum = (c: number[]) => {
      const f = (v: number) => {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    const ratio = (a: number[], b: number[]) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100;
    };
    const res: Record<string, number> = {};
    const pick = (name: string, el: Element | null) => {
      if (!el) return;
      const fg = rgba(getComputedStyle(el).color);
      const bg = bgOf(el);
      const a = fg[3] / 255;
      res[name] = ratio(fg.slice(0, 3).map((v, i) => v * a + bg[i] * (1 - a)), bg);
    };
    pick("title", dlg.querySelector("h1,h2,h3,[id$='title']"));
    pick("description", dlg.querySelector("p"));
    pick("label", dlg.querySelector("label"));
    pick("select", dlg.querySelector("select"));
    pick("hint", dlg.querySelector("select + p, [id$='-hint']"));
    pick("warning", [...dlg.querySelectorAll("*")].find((e) => e.children.length === 0 && /not available/.test(e.textContent ?? "")) ?? null);
    const buttons = [...dlg.querySelectorAll("button")];
    pick("cancel", buttons.find((b) => b.textContent?.trim() === "Cancel") ?? null);
    pick("save", buttons.find((b) => b.textContent?.trim() === "Save") ?? null);
    return res;
  });
}

for (const [label, theme, themes] of [
  ["light", "light", {}],
  ["dark", "dark", {}],
  ["ocean-applied", "light", { [HALV]: "custom:ocean" }],
  ["missing-palette-light", "light", { [HALV]: "custom:dim" }],
  ["missing-palette-dark", "dark", { [HALV]: "custom:gone" }],
] as const) {
  test(`picker contrast and keyboard (${label})`, async ({ page }) => {
    await seed(page, themes as Record<string, string>);
    await openTree(page, theme);
    const dialog = await openSettings(page, 1);
    const select = dialog.getByLabel("Theme", { exact: true });
    // Dim fails the contrast checks: never offered.
    await expect(select.locator("option")).toHaveText(["Use the app theme", "Light", "Dark", "Ocean", "Harbor"]);
    const c = await pickerContrast(page);
    test.info().annotations.push({ type: "contrast", description: JSON.stringify(c) });
    await shot(page, `b-picker-${label}`);
    for (const [k, v] of Object.entries(c)) {
      if (k === "save") continue; // filled button: checked by eye in the print
      expect.soft(v, `${k} contrast`).toBeGreaterThanOrEqual(4.5);
    }
    // Keyboard: focus starts on the picker; Tab order is recorded (TreeDialog has
    // no Tab wrap, on main too); Escape cancels without saving.
    const inDialog = () => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));
    expect(await inDialog()).toBe(true);
    await expect(select).toBeFocused();
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("Tab");
      order.push((await inDialog() ? "in:" : "OUT:") + await page.evaluate(() => `${document.activeElement?.tagName}:${document.activeElement?.textContent?.trim().slice(0, 12) ?? ""}`));
    }
    test.info().annotations.push({ type: "tab-order", description: order.join(" > ") });
    await select.focus();
    await select.selectOption("builtin:light");
    const before = await stored(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(await stored(page)).toEqual(before);
  });
}

test("flag off: saved themes do nothing, menu has no settings, flag on again restores", async ({ page }) => {
  await seed(page, { [HALV]: "builtin:dark", [DS]: "custom:ocean" });
  await openTree(page, "light", OFF);
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await row(page, "workspace:primary-2").click();
  await expect(root(page)).toHaveAttribute("data-theme", "light");
  await expect(root(page)).not.toHaveAttribute("data-custom-theme");
  await shot(page, "b-flagoff-project2-app-theme");
  await openTree(page, "light", ON);
  await expect(root(page)).toHaveAttribute("data-theme", "dark");
  await row(page, "workspace:primary-2").click();
  await expect(root(page)).toHaveAttribute("data-custom-theme", "ocean");
});
