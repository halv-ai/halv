import { expect, test, type Page } from "@playwright/test";

// Usage events are opt-in (ADR 0021). The welcome screen and the first-run
// card ask with two equal buttons and preselect no answer. After an answer
// they show one status line. Settings, Privacy changes the answer with one
// checkbox. All surfaces read and write the same saved preference.

const SETTINGS_LABEL = "Share pseudonymous usage events";
const YES = "Share usage events";
const NO = "No thanks";
const ON_STATUS = "Usage events are on. You can change this in Settings.";
const OFF_STATUS = "Usage events are off. You can change this in Settings.";

async function savedPreference(page: Page) {
  return page.evaluate(async () => {
    const { ipc } = await import("/src/ipc.ts");
    const preferences = await ipc.preferences.get();
    return {
      consent: preferences.analyticsConsent,
      enabled: preferences.analyticsEnabled,
    };
  });
}

function askCard(page: Page) {
  return page.getByRole("region", { name: "Help improve Halv", exact: true });
}

// Each save fails with "disk full" until restoreSaves.
async function failSaves(page: Page) {
  await page.evaluate(async () => {
    const { ipc } = await import("/src/ipc.ts");
    const original = ipc.preferences.setAnalyticsConsent;
    ipc.preferences.setAnalyticsConsent = async () => {
      throw new Error("disk full");
    };
    (window as any).__restoreAnalyticsPreference = () => {
      ipc.preferences.setAnalyticsConsent = original;
    };
  });
}

async function restoreSaves(page: Page) {
  await page.evaluate(() => (window as any).__restoreAnalyticsPreference());
}

for (const [answer, consent, status] of [
  [NO, "off", OFF_STATUS],
  [YES, "on", ON_STATUS],
] as const) {
  test(`welcome asks before it sends usage events and saves "${answer}"`, async ({
    page,
  }, testInfo) => {
    await page.goto("/ux-audit.html?state=welcome&consent=unset");
    const card = askCard(page);
    await expect(card).toBeVisible();
    expect(await savedPreference(page)).toEqual({
      consent: "unset",
      enabled: false,
    });
    // No checkbox on the welcome screen: nothing is on before an answer.
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    await expect(card.getByRole("button", { name: YES, exact: true })).toBeEnabled();
    await expect(card.getByRole("button", { name: NO, exact: true })).toBeEnabled();
    await card.getByText("What is sent", { exact: true }).click();
    await expect(card.getByText("Never sent", { exact: true })).toBeVisible();
    await expect(card.getByText("Your prompts", { exact: true })).toBeVisible();
    await expect(card.getByText("Your code", { exact: true })).toBeVisible();
    await expect(page.getByText(/No telemetry/)).toHaveCount(0);
    if (consent === "on") {
      await page.screenshot({
        path: testInfo.outputPath("welcome-analytics-ask.png"),
      });
    }

    await card.getByRole("button", { name: answer, exact: true }).click();
    await expect
      .poll(() => savedPreference(page))
      .toEqual({ consent, enabled: consent === "on" });
    await expect(card).toHaveCount(0);
    await expect(
      page.getByRole("status").filter({ hasText: status }),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(`welcome-analytics-${consent}.png`),
    });
  });
}

test("onboarding and Settings share the saved answer in both directions", async ({
  page,
}, testInfo) => {
  await page.goto("/ux-audit.html?state=first-run-codex&consent=unset");
  const card = askCard(page);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: YES, exact: true }).click();
  await expect
    .poll(() => savedPreference(page))
    .toEqual({ consent: "on", enabled: true });
  await expect(page.getByText(ON_STATUS, { exact: true })).toBeVisible();

  await page
    .getByRole("button", { name: "Privacy settings", exact: true })
    .click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  const settingsCheckbox = settings.getByRole("checkbox", {
    name: SETTINGS_LABEL,
  });
  await expect(settingsCheckbox).toBeChecked();
  await settingsCheckbox.uncheck();
  await expect
    .poll(() => savedPreference(page))
    .toEqual({ consent: "off", enabled: false });
  await expect(settingsCheckbox).not.toBeChecked();
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByText(OFF_STATUS, { exact: true })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("onboarding-analytics-off.png"),
  });

  await page
    .getByRole("button", { name: "Privacy settings", exact: true })
    .click();
  await expect(settingsCheckbox).not.toBeChecked();
  await settingsCheckbox.check();
  await expect
    .poll(() => savedPreference(page))
    .toEqual({ consent: "on", enabled: true });
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByText(ON_STATUS, { exact: true })).toBeVisible();
});

test("a failed save keeps the saved answer and can be retried", async ({
  page,
}) => {
  // The ask card stays open, and the error names the cause.
  await page.goto("/ux-audit.html?state=first-run-codex&consent=unset");
  const card = askCard(page);
  await expect(card).toBeVisible();
  await failSaves(page);
  await card.getByRole("button", { name: NO, exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not save the pseudonymous usage preference: disk full",
  );
  expect(await savedPreference(page)).toEqual({
    consent: "unset",
    enabled: false,
  });
  await expect(card.getByRole("button", { name: NO, exact: true })).toBeEnabled();
  await restoreSaves(page);
  await card.getByRole("button", { name: NO, exact: true }).click();
  await expect
    .poll(() => savedPreference(page))
    .toEqual({ consent: "off", enabled: false });
  await expect(page.getByRole("alert")).toHaveCount(0);

  // The Settings checkbox keeps the saved answer after a failed save.
  await page
    .getByRole("button", { name: "Privacy settings", exact: true })
    .click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  const checkbox = settings.getByRole("checkbox", { name: SETTINGS_LABEL });
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).not.toBeChecked();
  await failSaves(page);
  await checkbox.click();
  await expect(settings.getByRole("alert")).toContainText(
    "Could not save the pseudonymous usage preference: disk full",
  );
  await expect(checkbox).not.toBeChecked();
  expect(await savedPreference(page)).toEqual({
    consent: "off",
    enabled: false,
  });
  await restoreSaves(page);
  await checkbox.check();
  await expect
    .poll(() => savedPreference(page))
    .toEqual({ consent: "on", enabled: true });
  await expect(settings.getByRole("alert")).toHaveCount(0);
});
