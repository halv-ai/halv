import { expect, test } from "@playwright/test";
import { openVisualState } from "./capture";

const key = "halv.uiFontSize";

test("a fresh profile uses the default without saving an override", async ({ page }) => {
  await openVisualState(page, "welcome");
  await expect(page.locator("html")).toHaveCSS("font-size", "14px");
  expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBeNull();
});

test("an explicit 13 px override survives startup and reload", async ({ page }) => {
  await page.addInitScript((key) => {
    if (sessionStorage.getItem("seeded") === null) {
      localStorage.setItem(key, "13");
      sessionStorage.setItem("seeded", "1");
    }
  }, key);
  await openVisualState(page, "welcome");
  await expect(page.locator("html")).toHaveCSS("font-size", "13px");
  await page.reload();
  await expect(page.locator("html")).toHaveCSS("font-size", "13px");
  expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBe("13");
});

test("a saved size survives reload and text follows the font shortcuts", async ({ page }) => {
  await page.addInitScript((key) => {
    if (localStorage.getItem(key) === null) localStorage.setItem(key, "16");
  }, key);
  await openVisualState(page, "welcome");
  const root = page.locator("html");
  const button = page.getByRole("button", { name: "Let's try it on my project", exact: true });
  await expect(root).toHaveCSS("font-size", "16px");
  const fontSize = () => button.evaluate((node) => parseFloat(getComputedStyle(node).fontSize));
  const before = await fontSize();
  const modifier = await page.evaluate(() => navigator.platform.includes("Mac") ? "Meta" : "Control");
  // The binding is "mod+plus": the + key, which is Shift+= on a US layout.
  await page.keyboard.press(`${modifier}+Shift+Equal`);
  await expect(root).toHaveCSS("font-size", "17px");
  expect(await fontSize()).toBeGreaterThan(before);
  await page.reload();
  await expect(root).toHaveCSS("font-size", "17px");
  await page.keyboard.press(`${modifier}+Minus`);
  await expect(root).toHaveCSS("font-size", "16px");
  expect(await fontSize()).toBeCloseTo(before);
});