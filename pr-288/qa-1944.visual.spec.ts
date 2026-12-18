import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";
import { appendFileSync, mkdirSync } from "node:fs";

const OUT = process.env.QA_OUT ?? "/tmp/qa1944";
const SIDE = process.env.QA_SIDE ?? "pr";
test.setTimeout(180_000);
mkdirSync(OUT, { recursive: true });

const errors: string[] = [];
test.beforeEach(({ page }) => {
  page.on("pageerror", e => errors.push(`pageerror: ${e.message}`));
  page.on("console", m => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
});
test.afterEach(async ({}, info) => {
  appendFileSync(`${OUT}/console-${SIDE}.log`, `## ${info.title}\n${errors.join("\n")}\n`);
  errors.length = 0;
});

async function shot(page: Page, name: string) {
  await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  await page.screenshot({ path: `${OUT}/${SIDE}-${name}.png` });
}

async function settings(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: /^Preferences/ }).click();
  const section = dialog.getByRole("heading", { name: "Theme", exact: true }).locator("xpath=ancestor::section[1]");
  await section.scrollIntoViewIfNeeded();
  return { dialog, section };
}
async function closeSettings(page: Page) {
  await page.getByRole("dialog", { name: "Settings", exact: true }).getByRole("button", { name: "Close", exact: true }).click();
}

async function termColors(page: Page) {
  const t = page.locator(".terminal-stage:visible").first();
  return {
    termFg: await t.locator(".xterm-rows").evaluate(e => getComputedStyle(e).color),
    termBg: await t.evaluate(e => getComputedStyle(e).backgroundColor),
    body: await page.locator("body").evaluate(e => getComputedStyle(e).backgroundColor),
    theme: await page.locator("html").getAttribute("data-theme"),
    custom: await page.locator("html").getAttribute("data-custom-theme"),
  };
}
function log(line: unknown) {
  appendFileSync(`${OUT}/facts-${SIDE}.log`, JSON.stringify(line) + "\n");
}

const SAVED = JSON.stringify({ activeId: "test", themes: [{ id: "test", name: "Test", appearance: "dark", canvas: "#102840", accent: "#65e0cf" }] });

for (const state of ["agent-status-light", "agent-status-dark"] as const) {
  test(`flag off with saved palette ${state}`, async ({ page }) => {
    await page.addInitScript(s => localStorage.setItem("halv.custom-themes.v1", s), SAVED);
    await openVisualState(page, state);
    await shot(page, `off-app-${state}`);
    log({ case: `off ${state}`, ...(await termColors(page)) });
    const { section } = await settings(page);
    log({ case: `off ${state} customThemesText`, count: await section.getByText("Custom themes").count() });
    await shot(page, `off-prefs-${state}`);
  });
}

// Built-in reference values (also on main)
for (const state of ["agent-status-light", "agent-status-dark"] as const) {
  test(`builtin reference ${state}`, async ({ page }) => {
    await openVisualState(page, state);
    log({ case: `builtin ${state}`, ...(await termColors(page)) });
  });
}

test.describe("flag on", () => {
  test.skip(SIDE !== "pr", "PR only");

  test("create dark palette, save, back to Light and Dark", async ({ page }) => {
    await openVisualState(page, "agent-status-light", "flags=customThemes");
    let { section } = await settings(page);
    await section.getByText("New theme").click();
    await section.getByLabel("Theme name").fill("Ocean");
    await section.getByLabel("Appearance").selectOption("dark");
    await section.getByLabel("Canvas", { exact: true }).fill("#102840");
    await section.getByLabel("Accent", { exact: true }).fill("#65e0cf");
    await shot(page, "on-1-editor");
    await section.getByRole("button", { name: "Save", exact: true }).click();
    await expect(section.getByRole("button", { name: "Ocean" })).toHaveAttribute("aria-pressed", "true");
    await shot(page, "on-2-saved-prefs");
    log({ case: "ocean saved", storage: await page.evaluate(() => localStorage.getItem("halv.custom-themes.v1")) });
    await closeSettings(page);
    await shot(page, "on-3-ocean-app");
    log({ case: "ocean app", ...(await termColors(page)) });
    // focus ring: keyboard focus on the menu button
    await page.locator("body").click({ position: { x: 5, y: 5 } }).catch(() => {});
    const menu = page.getByLabel("Workspace and application menu", { exact: true });
    await menu.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    const ring = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      const cs = getComputedStyle(el);
      return { label: el.getAttribute("aria-label") ?? el.textContent?.slice(0, 40), outline: `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}`, boxShadow: cs.boxShadow,
        focusRingVar: getComputedStyle(document.documentElement).getPropertyValue("--focus-ring").trim() };
    });
    log({ case: "ocean focus", ...ring });
    await shot(page, "on-4-ocean-focus");
    ({ section } = await settings(page));
    await section.getByRole("button", { name: /^light$/i }).click();
    await closeSettings(page);
    await shot(page, "on-5-back-light-app");
    log({ case: "back light", ...(await termColors(page)), storage: await page.evaluate(() => localStorage.getItem("halv.custom-themes.v1")) });
    ({ section } = await settings(page));
    await section.getByRole("button", { name: "Ocean" }).click();
    log({ case: "reactivate ocean", ...(await termColors(page)) });
    await section.getByRole("button", { name: /^dark$/i }).click();
    await closeSettings(page);
    await shot(page, "on-6-back-dark-app");
    log({ case: "back dark", ...(await termColors(page)) });
    // reload persists dark built-in
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.visualReady);
    log({ case: "back dark after reload", ...(await termColors(page)) });
  });

  test("import Ink JSON from review", async ({ page }) => {
    await openVisualState(page, "agent-status-light", "flags=customThemes");
    const { section } = await settings(page);
    await section.getByText("Import JSON").click();
    await section.getByLabel("Theme JSON").fill('{"id":"ink","name":"Ink","appearance":"dark","canvas":"#102840","accent":"#65e0cf","colors":{"content-primary":"#102840","accent-contrast":"#65e0cf"}}');
    await section.getByText("Import", { exact: true }).click();
    await expect(section.getByLabel("Theme name")).toHaveValue("Ink");
    log({ case: "ink import", alerts: await section.getByRole("alert").count(), customBefore: await page.locator("html").getAttribute("data-custom-theme") });
    await shot(page, "imp-1-ink-editor");
    await section.getByRole("button", { name: "Save", exact: true }).click();
    await expect(section.getByRole("button", { name: "Ink" })).toHaveAttribute("aria-pressed", "true");
    await shot(page, "imp-2-ink-saved-prefs");
    await closeSettings(page);
    await shot(page, "imp-3-ink-app");
    const vars = await page.evaluate(() => {
      const s = getComputedStyle(document.documentElement);
      const g = (k: string) => s.getPropertyValue(`--${k}`).trim();
      return Object.fromEntries(["surface-base", "surface-panel", "surface-raised", "surface-sunken", "content-primary", "content-secondary", "content-muted", "accent", "accent-contrast", "focus-ring", "terminal-background", "terminal-foreground"].map(k => [k, g(k)]));
    });
    log({ case: "ink vars", vars, ...(await termColors(page)) });
  });

  test("import unreadable surfaces", async ({ page }) => {
    await openVisualState(page, "agent-status-light", "flags=customThemes");
    const { section } = await settings(page);
    await section.getByText("Import JSON").click();
    await section.getByLabel("Theme JSON").fill('{"id":"bad","name":"Bad","appearance":"dark","canvas":"#102840","accent":"#65e0cf","colors":{"surface-base":"#777777","surface-raised":"#ffffff","surface-sunken":"#000000"}}');
    await section.getByText("Import", { exact: true }).click();
    await expect(section.getByLabel("Theme name")).toHaveValue("Bad");
    const alert = section.getByRole("alert");
    log({ case: "bad import", alert: await alert.innerText().catch(() => "none"), saveDisabled: await section.getByRole("button", { name: "Save", exact: true }).isDisabled() });
    await shot(page, "imp-4-unreadable");
    await section.getByRole("button", { name: "Save", exact: true }).scrollIntoViewIfNeeded();
    await shot(page, "imp-4b-unreadable-save-off");
    await section.getByRole("button", { name: "Save", exact: true }).click({ force: true }).catch(() => {});
    log({ case: "bad after force save", storage: await page.evaluate(() => localStorage.getItem("halv.custom-themes.v1")), listed: await section.getByRole("button", { name: "Bad" }).count(), custom: await page.locator("html").getAttribute("data-custom-theme") });
  });

  for (const [name, json] of [
    ["broken", '{"id":"x","name":'],
    ["url", '{"id":"u","name":"U","appearance":"dark","canvas":"url(https://example.com/a.png)","accent":"#65e0cf"}'],
    ["url-override", '{"id":"u2","name":"U2","appearance":"dark","canvas":"#102840","accent":"#65e0cf","colors":{"surface-base":"url(javascript:alert(1))"}}'],
    ["array", '[1,2,3]'],
  ] as const) {
    test(`import invalid ${name}`, async ({ page }) => {
      await openVisualState(page, "agent-status-light", "flags=customThemes");
      const { section } = await settings(page);
      await section.getByText("Import JSON").click();
      await section.getByLabel("Theme JSON").fill(json);
      await section.getByText("Import", { exact: true }).click();
      await page.waitForTimeout(300);
      const msg = await section.getByText(/Invalid theme JSON/).count();
      log({ case: `invalid ${name}`, messageShown: msg, editorOpen: await section.getByLabel("Theme name").count(), storage: await page.evaluate(() => localStorage.getItem("halv.custom-themes.v1")), appAlive: await page.getByLabel("Workspace and application menu", { exact: true }).count() });
      await shot(page, `imp-5-invalid-${name}`);
    });
  }

  test("mid-tone canvas 777777", async ({ page }) => {
    await openVisualState(page, "agent-status-light", "flags=customThemes");
    let { section } = await settings(page);
    await section.getByText("New theme").click();
    await section.getByLabel("Theme name").fill("Mid");
    await section.getByLabel("Appearance").selectOption("dark");
    await section.getByLabel("Canvas", { exact: true }).fill("#777777");
    await section.getByLabel("Accent", { exact: true }).fill("#65e0cf");
    await shot(page, "mid-1-editor-dark");
    log({ case: "mid editor", fieldValue: await section.getByLabel("Canvas", { exact: true }).inputValue(), text: (await section.innerText()).slice(0, 1500) });
    await section.getByRole("button", { name: "Save", exact: true }).click();
    await expect(section.getByRole("button", { name: "Mid" })).toHaveAttribute("aria-pressed", "true");
    await shot(page, "mid-2-saved-prefs");
    log({ case: "mid saved", storage: await page.evaluate(() => localStorage.getItem("halv.custom-themes.v1")), ...(await termColors(page)), surfaceBase: await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--surface-base").trim()) });
    await closeSettings(page);
    await shot(page, "mid-3-app");
    ({ section } = await settings(page));
    await section.getByRole("button", { name: "Edit" }).first().click();
    log({ case: "mid re-edit", fieldValue: await section.getByLabel("Canvas", { exact: true }).inputValue() });
    await shot(page, "mid-4-reedit");
  });

  test("turn flag off from the command palette with active palette", async ({ page }) => {
    await page.addInitScript(s => localStorage.setItem("halv.custom-themes.v1", s), SAVED);
    await openVisualState(page, "agent-status-light", "flags=customThemes");
    log({ case: "palette before", ...(await termColors(page)) });
    await shot(page, "flag-1-before");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox", { name: "Search commands" }).fill("labs-custom-themes");
    await shot(page, "flag-2-palette");
    await page.getByRole("option", { name: /labs-custom-themes/ }).click();
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    log({ case: "palette after off", ...(await termColors(page)), storage: await page.evaluate(() => localStorage.getItem("halv.custom-themes.v1")) });
    await shot(page, "flag-3-after-off");
    const { section } = await settings(page);
    log({ case: "palette after off prefs", customThemesText: await section.getByText("Custom themes").count() });
    await shot(page, "flag-4-prefs-off");
    await closeSettings(page);
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("combobox", { name: "Search commands" }).fill("labs-custom-themes");
    await page.getByRole("option", { name: /labs-custom-themes/ }).click();
    await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    log({ case: "palette after on again", ...(await termColors(page)) });
    await shot(page, "flag-5-on-again");
  });
});
