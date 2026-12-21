import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

type Runtime = typeof import("../../src/i18n/runtime");
type Ipc = typeof import("../../src/ipc");

async function setLocale(page: Page, locale: Parameters<Runtime["setActiveLocale"]>[0]) {
  await page.evaluate(async (locale) => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = (await import(path)) as Runtime;
    setActiveLocale(locale);
  }, locale);
}

async function openMobile(page: Page, flags: string) {
  await openVisualState(page, "savings-dashboard", `flags=${flags}&remote=connected`);
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: /^Mobile/ }).click();
  return settings;
}

function savedKinds(page: Page) {
  return page.evaluate(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as Ipc;
    return (await ipc.preferences.get()).remoteAttentionKinds;
  });
}

test("phone notification kinds stay hidden without mobileAttention", async ({ page }) => {
  const settings = await openMobile(page, "mobileRemote");
  await expect(settings.getByRole("switch", { name: "Mobile remote" })).toBeVisible();
  await expect(settings.getByTestId("phone-notification-kinds")).toHaveCount(0);
});

test("the keyboard turns a phone notification kind off and on", async ({ page }) => {
  const settings = await openMobile(page, "mobileRemote,mobileAttention");
  const section = settings.getByRole("region", { name: "Phone notifications" });
  const switches = section.getByRole("switch");
  await expect(switches).toHaveCount(3);
  for (const name of ["Approvals and questions", "Finished turns", "Failed turns"]) {
    await expect(section.getByRole("switch", { name })).toHaveAttribute("aria-checked", "true");
  }
  const finished = section.getByRole("switch", { name: "Finished turns" });
  await expect(finished).toHaveAccessibleDescription("An agent finished its turn.");

  await section.getByRole("switch", { name: "Approvals and questions" }).focus();
  await page.keyboard.press("Tab");
  await expect(finished).toBeFocused();
  await page.keyboard.press("Space");
  await expect(finished).toHaveAttribute("aria-checked", "false");
  await expect(finished).toBeFocused();
  await expect.poll(() => savedKinds(page)).toEqual({
    approvalsAndQuestions: true,
    finishedTurns: false,
    failedTurns: true,
  });

  await page.keyboard.press("Enter");
  await expect(finished).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => savedKinds(page)).toEqual({
    approvalsAndQuestions: true,
    finishedTurns: true,
    failedTurns: true,
  });
});

for (const locale of ["en", "pt-BR"] as const) {
  test(`phone notification kinds (${locale})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await openMobile(page, "mobileRemote,mobileAttention");
    await setLocale(page, locale);
    // The dialog name follows the locale, so find the section on the page.
    const section = page.getByTestId("phone-notification-kinds");
    const failed = section.getByRole("switch").nth(2);
    await expect(failed).toBeEnabled();
    await failed.click();
    await expect(failed).toHaveAttribute("aria-checked", "false");
    await section.scrollIntoViewIfNeeded();
    for (const item of await section.getByRole("listitem").all()) {
      const fits = await item.evaluate((node) => node.scrollWidth <= node.clientWidth);
      expect(fits).toBe(true);
    }
    await testInfo.attach(`phone notifications ${locale}`, {
      body: await section.screenshot(),
      contentType: "image/png",
    });
    await page.screenshot({ path: testInfo.outputPath(`phone-notifications-${locale}.png`) });
  });
}
