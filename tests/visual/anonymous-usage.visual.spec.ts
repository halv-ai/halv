import { expect, test, type Locator, type Page } from "@playwright/test";
import { UI_FONT_SIZE_STORAGE_KEY } from "../../src/uiFontSize";
import { openVisualState } from "./capture";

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

// The window has an Overlay title bar (tauri.conf.json), so macOS draws the
// window controls over the web view. They sit at the top left of a 28 px
// title bar. The main window keeps an h-9 strip for them (App.tsx), and the
// welcome screen keeps the same strip.
const WINDOW_CONTROLS = { left: 0, top: 0, right: 80, bottom: 28 };

function welcomeLogo(page: Page) {
  return page.getByRole("main").locator("section > div").first().locator("span").first();
}

// The logo is out of the window controls, and only the title bar strip is
// below them: no content of the page shows there at this scroll position.
async function expectWindowControlsClear(page: Page) {
  const logo = await welcomeLogo(page).boundingBox();
  expect(logo).not.toBeNull();
  const overlaps =
    logo!.x < WINDOW_CONTROLS.right &&
    logo!.x + logo!.width > WINDOW_CONTROLS.left &&
    logo!.y < WINDOW_CONTROLS.bottom &&
    logo!.y + logo!.height > WINDOW_CONTROLS.top;
  expect(overlaps, `logo at ${JSON.stringify(logo)}`).toBe(false);
  const hits = await page.evaluate(({ right, bottom }) => {
    const hits: string[] = [];
    for (let x = 1; x < right; x += 8) {
      for (let y = 1; y < bottom; y += 4) {
        const element = document.elementFromPoint(x, y);
        hits.push(element?.hasAttribute("data-welcome-titlebar") ? "strip" : element?.outerHTML.slice(0, 60) ?? "none");
      }
    }
    return [...new Set(hits)];
  }, WINDOW_CONTROLS);
  expect(hits).toEqual(["strip"]);
  await expect(page.locator("[data-welcome-titlebar]")).toHaveAttribute("data-tauri-drag-region");
}

async function setLocale(page: Page, locale: string) {
  await page.evaluate(async (locale) => {
    const { setActiveLocale } = await import("/src/i18n/runtime.tsx");
    setActiveLocale(locale as Parameters<typeof setActiveLocale>[0]);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, locale);
}

// At the default window size the whole card shows without a scroll, also in
// the locales with longer text. pt-BR and de are the tightest of the three.
for (const locale of ["en", "pt-BR", "de"]) {
  test(`the whole welcome consent card fits at 1200×800 (${locale})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await openVisualState(page, "welcome", "consent=unset");
    await setLocale(page, locale);
    const card = page.getByRole("main").locator("section.consent-card");
    await expect(card).toBeInViewport({ ratio: 1 });
    for (const button of await card.getByRole("button").all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    const layout = await page.getByRole("main").evaluate((main) => ({
      overflow: main.scrollHeight - main.clientHeight,
      gapBelowCard: window.innerHeight - main.querySelector("section.consent-card")!.getBoundingClientRect().bottom,
    }));
    expect(layout.overflow).toBe(0);
    testInfo.annotations.push({ type: "gap below card", description: `${locale}: ${Math.round(layout.gapBelowCard)} px` });
    await expectWindowControlsClear(page);
    await testInfo.attach(`welcome ${locale} 1200x800`, {
      body: await page.screenshot(), contentType: "image/png",
    });
  });
}

// Check the viewport before clicking. Locator clicks can scroll on their own.
for (const [width, height, answer, consent] of [
  [1200, 800, YES, "on"],
  [900, 640, NO, "off"],
] as const) {
  test(`welcome consent is reachable at ${width}×${height}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height });
    await openVisualState(page, "welcome", "consent=unset");
    const card = askCard(page);
    const buttons = [YES, NO].map((name) =>
      card.getByRole("button", { name, exact: true }),
    );
    await expect(card).toBeVisible();
    await expectWindowControlsClear(page);

    if (width === 900) {
      await page.mouse.move(width / 2, height / 2);
      await page.mouse.wheel(0, 2000);
    }
    await expect(card).toBeInViewport({ ratio: 1 });
    await expectWindowControlsClear(page);
    await testInfo.attach("welcome consent", {
      body: await page.screenshot(), contentType: "image/png",
    });

    await card.getByText("What is sent", { exact: true }).click();
    await expect(buttons[0]).not.toBeInViewport();
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(0, 3000);
    for (const button of buttons) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await expectWindowControlsClear(page);
    await testInfo.attach("expanded consent after wheel scroll", {
      body: await page.screenshot(), contentType: "image/png",
    });
    expect(await savedPreference(page)).toEqual({ consent: "unset", enabled: false });
    for (const button of buttons) {
      await button.click({ trial: true });
    }
    await card.getByRole("button", { name: answer, exact: true }).click();
    await expect.poll(() => savedPreference(page)).toEqual({ consent, enabled: consent === "on" });
  });
}

for (const [key, theme, savedSize] of [
  ["PageDown", "light", null],
  ["Space", "dark", null],
  ["PageDown", "dark", 20],
  ["Space", "light", 20],
] as const) {
  const size = savedSize === null ? "default font" : `${savedSize}px font`;
  test(`${key} scrolls the welcome screen at the minimum size (${theme}, ${size})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 900, height: 640 });
    if (savedSize !== null) {
      await page.addInitScript(({ key, size }) => localStorage.setItem(key, String(size)), {
        key: UI_FONT_SIZE_STORAGE_KEY, size: savedSize,
      });
    }
    await openVisualState(page, "welcome", `consent=unset&theme=${theme}`);
    if (savedSize !== null) {
      await expect(page.locator("html")).toHaveCSS("font-size", `${savedSize}px`);
    }
    const main = page.getByRole("main");
    const share = askCard(page).getByRole("button", { name: YES, exact: true });
    await page.keyboard.press("Tab");
    await expect(main).toBeFocused();
    const outline = await main.evaluate((element) => {
      const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(element);
      const { left, top, right, bottom } = element.getBoundingClientRect();
      const outset = parseFloat(outlineWidth) + parseFloat(outlineOffset);
      // The scroller touches both sides and the bottom of the viewport.
      const fits = left - outset >= 0 && top - outset >= 0
        && right + outset <= innerWidth && bottom + outset <= innerHeight;
      return { outlineStyle, outlineWidth, outlineOffset, fits };
    });
    expect(outline).toEqual({
      outlineStyle: "solid", outlineWidth: "2px", outlineOffset: "-2px", fits: true,
    });
    await testInfo.attach("welcome scroller focus", {
      body: await page.screenshot(), contentType: "image/png",
    });
    await expect(share).not.toBeInViewport();
    await page.keyboard.press(key);
    await expect(share).toBeInViewport({ ratio: 1 });
    await expect(main).toBeFocused();
    await expectWindowControlsClear(page);
  });
}

async function renderedChoiceStyle(button: Locator) {
  return button.evaluate((element) => {
    function rgba(value: string) {
      const match = /^rgba?\(([^)]+)\)$/.exec(value);
      if (!match) throw new Error(`Expected a computed sRGB color, got ${value}`);
      const [r, g, b, alpha = 1] = match[1].split(",").map(Number);
      return { rgb: [r, g, b], alpha };
    }
    function over(color: ReturnType<typeof rgba>, backdrop: number[]) {
      return color.rgb.map((channel, i) => color.alpha * channel + (1 - color.alpha) * backdrop[i]);
    }
    function luminance(rgb: number[]) {
      const weights = [0.2126, 0.7152, 0.0722];
      return rgb.reduce((sum, value, i) => {
        const channel = value / 255;
        const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        return sum + weights[i] * linear;
      }, 0);
    }
    function contrast(a: number[], b: number[]) {
      const [lo, hi] = [luminance(a), luminance(b)].sort((x, y) => x - y);
      return (hi + 0.05) / (lo + 0.05);
    }
    const style = getComputedStyle(element);
    const panel = rgba(getComputedStyle(element.closest(".consent-card")!).backgroundColor);
    if (panel.alpha !== 1) throw new Error("Expected an opaque consent panel");
    const fill = over(rgba(style.backgroundColor), panel.rgb);
    const backdrop = style.backgroundClip === "border-box" ? fill : panel.rgb;
    const border = over(rgba(style.borderTopColor), backdrop);
    return {
      againstPanel: contrast(border, panel.rgb),
      againstFill: contrast(border, fill),
      border: style.borderTop,
      fill: style.backgroundColor,
      text: style.color,
      weight: style.fontWeight,
    };
  });
}

for (const theme of ["light", "dark"]) {
  test(`both welcome consent choices have contrasting borders (${theme})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 900, height: 640 });
    await openVisualState(page, "welcome", `consent=unset&theme=${theme}`);
    const card = askCard(page);
    const measurements = [];
    for (const name of [YES, NO]) {
      const button = card.getByRole("button", { name, exact: true });
      await expect(button).toBeEnabled();
      await button.scrollIntoViewIfNeeded();
      await page.mouse.move(10, 10);
      const rest = await renderedChoiceStyle(button);
      await button.hover();
      const hover = await renderedChoiceStyle(button);
      measurements.push({ rest, hover });
      for (const [state, style] of Object.entries({ rest, hover })) {
        expect(style.border).toMatch(/^1px solid /);
        expect.soft(style.againstPanel, `${theme} ${name} ${state}: border against panel`).toBeGreaterThanOrEqual(3);
        expect.soft(style.againstFill, `${theme} ${name} ${state}: border against fill`).toBeGreaterThanOrEqual(3);
      }
    }
    expect(measurements[1]).toEqual(measurements[0]);
    await testInfo.attach("consent border measurements", {
      body: JSON.stringify(measurements, null, 2), contentType: "application/json",
    });
  });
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
