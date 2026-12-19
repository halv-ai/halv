import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

async function preferences(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^Preferences/ }).click();
  return dialog.getByRole("heading", { name: "Theme", exact: true }).locator("xpath=ancestor::section[1]");
}

test("disabled themes leave Preferences unchanged", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("halv.custom-themes.v1", JSON.stringify({
    activeId: "test", themes: [{ id: "test", name: "Test", appearance: "dark", canvas: "#123", accent: "#abc" }],
  })));
  await openVisualState(page, "agent-status-light");
  const section = await preferences(page);
  await expect(section.getByText("Custom themes")).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).not.toHaveAttribute("data-custom-theme");
  await expect(section).toHaveScreenshot("custom-themes-off.png");
});

test("save a dark palette and restore the built-in shell and terminal", async ({ page }) => {
  await openVisualState(page, "agent-status-light", "flags=customThemes");
  const root = page.locator("html");
  const terminal = page.locator(".terminal-stage:visible").first();
  const rows = terminal.locator(".xterm-rows");
  await expect(rows).toHaveCSS("color", "rgb(34, 32, 27)");
  await expect(terminal).toHaveCSS("background-color", "rgb(238, 235, 226)");
  const section = await preferences(page);
  await expect(section.getByText("Custom themes")).toBeVisible();
  await section.getByText("New theme").click();
  await section.getByLabel("Theme name").fill("Ocean");
  await section.getByLabel("Appearance").selectOption("dark");
  await section.getByLabel("Canvas", { exact: true }).fill("#102840");
  await section.getByLabel("Accent", { exact: true }).fill("#65e0cf");
  await expect(section).toHaveScreenshot("custom-themes-editor.png");
  await section.getByText("Save", { exact: true }).click();
  await expect(section.getByRole("button", { name: "Ocean" })).toHaveAttribute("aria-pressed", "true");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(16, 40, 64)");
  await expect(rows).toHaveCSS("color", "rgb(231, 234, 236)");
  await expect(terminal).toHaveCSS("background-color", "rgb(13, 32, 51)");
  await expect(section).toHaveScreenshot("custom-themes-active.png");
  await page.getByRole("dialog", { name: "Settings", exact: true })
    .getByRole("button", { name: "Close", exact: true }).click();
  await expect(section).toBeHidden();
  await expect(rows).toBeVisible();
  await test.info().attach("custom-themes-terminal.png", {
    body: await page.screenshot(), contentType: "image/png",
  });
  await (await preferences(page)).getByRole("button", { name: /^light$/i }).click();
  await expect(root).not.toHaveAttribute("data-custom-theme");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(245, 243, 237)");
  await expect(rows).toHaveCSS("color", "rgb(34, 32, 27)");
  await expect(terminal).toHaveCSS("background-color", "rgb(238, 235, 226)");
});

test("an imported palette with unreadable hand-set surfaces is flagged and cannot be saved", async ({ page }) => {
  await openVisualState(page, "agent-status-light", "flags=customThemes");
  const section = await preferences(page);
  await section.getByText("Import JSON").click();
  await section.getByLabel("Theme JSON").fill(JSON.stringify({
    id: "dim", name: "Dim", appearance: "dark", canvas: "#102840", accent: "#65e0cf",
    colors: { "content-muted": "#1a3550", "surface-base": "#777777", "surface-raised": "#ffffff", "surface-sunken": "#000000" },
  }));
  await section.getByText("Import", { exact: true }).click();
  await expect(section.getByLabel("Theme name")).toHaveValue("Dim");
  const alert = section.getByRole("alert");
  await expect(alert).toContainText("Some colors are below the WCAG AA contrast:");
  await expect(alert).toContainText("content-primary on surface-sunken");
  await expect(alert).toContainText("Save stays off until every pair passes.");
  await expect(section.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(section).toHaveScreenshot("custom-themes-contrast.png");
  await expect(section.getByRole("button", { name: "Dim" })).toHaveCount(0);
});

test("an imported palette with invisible text overrides opens legible and saves", async ({ page }) => {
  await openVisualState(page, "agent-status-light", "flags=customThemes");
  const section = await preferences(page);
  await section.getByText("Import JSON").click();
  await section.getByLabel("Theme JSON").fill(JSON.stringify({
    id: "ink", name: "Ink", appearance: "dark", canvas: "#102840", accent: "#65e0cf",
    colors: { "content-primary": "#102840", "accent-contrast": "#65e0cf" },
  }));
  await section.getByText("Import", { exact: true }).click();
  await expect(section.getByRole("alert")).toHaveCount(0);
  await section.getByRole("button", { name: "Save", exact: true }).click();
  await expect(section.getByRole("button", { name: "Ink" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).toHaveAttribute("data-custom-theme", /.+/);
  const primary = await page.locator("html").evaluate(root => getComputedStyle(root).getPropertyValue("--content-primary").trim());
  expect(primary).not.toBe("16 40 64");
});

test("the canvas note matches the adjusted preview and clears for an unchanged color", async ({ page }) => {
  await openVisualState(page, "agent-status-light", "flags=customThemes");
  const section = await preferences(page);
  await section.getByText("New theme").click();
  await section.getByLabel("Appearance").selectOption("dark");
  const canvas = section.getByLabel("Canvas", { exact: true });
  await canvas.fill("#777777");
  const note = section.getByText("Applied as #7e7e7e to keep text readable.");
  await expect(note).toBeVisible();
  await expect(canvas).toHaveValue("#777777");
  await expect(section.getByText(/^Preview/)).toHaveCSS("background-color", "rgb(126, 126, 126)");
  await canvas.fill("#102840");
  await expect(note).toHaveCount(0);
});

test("a full library refuses additions but still allows edits", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("halv.custom-themes.v1", JSON.stringify({
    activeId: null,
    themes: Array.from({ length: 50 }, (_, i) => ({
      id: String(i), name: "Theme " + i, appearance: "dark", canvas: "#102840", accent: "#65e0cf",
    })),
  })));
  await openVisualState(page, "agent-status-light", "flags=customThemes");
  const section = await preferences(page);
  for (const name of ["New theme", "Duplicate", "Import JSON"]) {
    await section.getByRole("button", { name, exact: true }).first().click();
    await expect(section.getByRole("status")).toContainText("You can save up to 50 themes.");
    await expect(section.getByLabel("Theme name")).toHaveCount(0);
    await expect(section.getByLabel("Theme JSON")).toHaveCount(0);
  }
  await section.getByRole("button", { name: "Edit", exact: true }).first().click();
  await expect(section.getByLabel("Theme name")).toHaveValue("Theme 0");
});

test("a failed write leaves the palette active with a restart warning", async ({ page }) => {
  await openVisualState(page, "agent-status-light", "flags=customThemes");
  const section = await preferences(page);
  await page.evaluate(() => {
    const write = localStorage.setItem.bind(localStorage);
    Object.defineProperty(localStorage, "setItem", {
      value(key: string, value: string) {
        if (key === "halv.custom-themes.v1") throw new DOMException("Full", "QuotaExceededError");
        write(key, value);
      },
    });
  });
  await section.getByText("New theme").click();
  await section.getByLabel("Theme name").fill("Temporary");
  await section.getByRole("button", { name: "Save", exact: true }).click();
  await expect(section.getByRole("button", { name: "Temporary" })).toHaveAttribute("aria-pressed", "true");
  await expect(section.getByRole("status")).toHaveText("The palette could not be saved and will be lost on restart.");
});
