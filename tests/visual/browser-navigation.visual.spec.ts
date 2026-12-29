import { expect, test, type Page } from "@playwright/test";
import type {} from "./browserNavigationProbe";

const OLD = "https://old.example/";
const NEW = "https://new.example/";

async function openPanel(page: Page) {
  await page.goto("/ux-audit.html?state=workspace-tabs-dark&ghostty=off");
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "workspace-tabs-dark", { timeout: 20_000 });
  await page.addScriptTag({ type: "module", url: "/tests/visual/browserNavigationProbe.tsx" });
  // The clock stops the poll of the panel, which would hide what a late navigation writes.
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 60_000);
  await page.evaluate(() => { window.browserNavigationProbe.render(true); });
  const panel = page.locator("#browser-navigation-probe");
  const address = panel.getByRole("textbox", { name: "Browser address" });
  const go = panel.getByRole("button", { name: "Go", exact: true });
  const navigate = async (url: string) => {
    await expect(go).toBeEnabled();
    await address.fill(url);
    await go.click();
    await expect.poll(() => page.evaluate(() => window.browserNavigationProbe.pending())).toContain(url);
  };
  const reopen = () => page.evaluate(() => {
    window.browserNavigationProbe.render(false);
    window.browserNavigationProbe.render(true);
  });
  return { panel, address, go, navigate, reopen };
}

test("a navigation updates the browser panel when it ends", async ({ page }) => {
  const { panel, address, go, navigate } = await openPanel(page);
  await navigate(NEW);
  await expect(panel.getByRole("status")).toBeVisible();

  await page.evaluate((url) => window.browserNavigationProbe.finish(url), NEW);

  await expect(panel.getByRole("status")).toHaveCount(0);
  await expect(address).toHaveValue(NEW);
  await expect(go).toBeEnabled();
});

for (const outcome of ["finish", "fail"] as const) {
  test(`a navigation from before the panel closed cannot ${outcome} in the reopened panel`, async ({ page }) => {
    const { panel, address, navigate, reopen } = await openPanel(page);
    await navigate(OLD);
    await reopen();
    await expect(address).toHaveValue("");

    await page.evaluate(({ url, outcome }) => window.browserNavigationProbe[outcome](url), { url: OLD, outcome });

    await expect(address).toHaveValue("");
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(panel.getByRole("status")).toHaveCount(0);
  });

  test(`a navigation from before the panel closed cannot ${outcome} over the new one`, async ({ page }) => {
    const { panel, address, go, navigate, reopen } = await openPanel(page);
    await navigate(OLD);
    await reopen();
    await navigate(NEW);

    // The old navigation ends first: the new one still loads.
    await page.evaluate(({ url, outcome }) => window.browserNavigationProbe[outcome](url), { url: OLD, outcome });
    await expect(panel.getByRole("status")).toBeVisible();
    await expect(go).toBeDisabled();
    await expect(panel.getByRole("alert")).toHaveCount(0);

    await page.evaluate((url) => window.browserNavigationProbe.finish(url), NEW);
    await expect(address).toHaveValue(NEW);
    await expect(panel.getByRole("status")).toHaveCount(0);
  });

  test(`a navigation that ends last cannot ${outcome} over the result on screen`, async ({ page }) => {
    const { panel, address, navigate, reopen } = await openPanel(page);
    await navigate(OLD);
    await reopen();
    await navigate(NEW);
    await page.evaluate((url) => window.browserNavigationProbe.finish(url), NEW);
    await expect(address).toHaveValue(NEW);

    await page.evaluate(({ url, outcome }) => window.browserNavigationProbe[outcome](url), { url: OLD, outcome });

    await expect(address).toHaveValue(NEW);
    await expect(panel.getByRole("alert")).toHaveCount(0);
  });
}
