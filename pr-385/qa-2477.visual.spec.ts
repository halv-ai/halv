import { writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

const OUT = process.env.QA_OUT ?? "/tmp/qa-2477";
const SIDE = process.env.QA_SIDE ?? "pr";
const results: Record<string, unknown> = {};

async function setLocale(page: Page, locale: string) {
  await page.evaluate(async (locale) => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = (await import(path)) as { setActiveLocale: (l: string) => void };
    setActiveLocale(locale);
  }, locale);
}

async function openMobile(page: Page, theme: string) {
  await openVisualState(
    page,
    "savings-dashboard",
    `flags=mobileRemote,mobileAttention&remote=connected&theme=${theme}`,
  );
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: /^Mobile/ }).click();
}

async function focusInfo(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      role: el.getAttribute("role"),
      label: el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 40),
      checked: el.getAttribute("aria-checked"),
      inSection: Boolean(el.closest("[data-testid=phone-notification-kinds]")),
      focusVisible: el.matches(":focus-visible"),
      outline: `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}`,
      boxShadow: cs.boxShadow,
    };
  });
}

async function clipping(page: Page) {
  return page.evaluate(() => {
    const section = document.querySelector("[data-testid=phone-notification-kinds]");
    if (!section) return { present: false };
    const scroller = section.closest("[role=dialog]") as HTMLElement | null;
    const dialogBox = scroller?.getBoundingClientRect();
    const items = [...section.querySelectorAll("h4, p, li, button")].map((n) => {
      const el = n as HTMLElement;
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName,
        text: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 60),
        overflowX: el.scrollWidth > el.clientWidth + 1,
        overflowY: el.scrollHeight > el.clientHeight + 1,
        outsideDialog: dialogBox ? r.right > dialogBox.right + 0.5 || r.left < dialogBox.left - 0.5 : null,
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    });
    const switches = [...section.querySelectorAll("[role=switch]")].map((s) => {
      const r = s.getBoundingClientRect();
      return {
        label: s.getAttribute("aria-label"),
        checked: s.getAttribute("aria-checked"),
        disabled: (s as HTMLButtonElement).disabled,
        w: Math.round(r.width),
        h: Math.round(r.height),
      };
    });
    return { present: true, items, switches };
  });
}

for (const theme of ["dark", "light"] as const) {
  for (const locale of ["en", "pt-BR"] as const) {
    for (const width of [1200, 900] as const) {
      test(`${SIDE} ${theme} ${locale} ${width}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await openMobile(page, theme);
        await setLocale(page, locale);
        const key = `${SIDE}-${theme}-${locale}-${width}`;
        const section = page.getByTestId("phone-notification-kinds");
        if (SIDE === "main") {
          await expect(section).toHaveCount(0);
          const details = page.locator("[role=dialog] details").first();
          await details.scrollIntoViewIfNeeded();
          await page.screenshot({ path: `${OUT}/${key}.png` });
          results[key] = { present: false };
          return;
        }
        await expect(section.getByRole("switch")).toHaveCount(3);
        await expect(section.getByRole("switch").first()).toBeEnabled();
        await section.scrollIntoViewIfNeeded();
        const initial = await clipping(page);
        await page.screenshot({ path: `${OUT}/${key}.png` });
        await section.screenshot({ path: `${OUT}/${key}-section.png` });

        const steps: unknown[] = [];
        const sw = section.getByRole("switch");
        await sw.nth(0).focus();
        steps.push({ key: "focus first", ...(await focusInfo(page)) });
        for (const k of ["Tab", "Tab", "Shift+Tab", "Shift+Tab", "Tab", "Tab"]) {
          await page.keyboard.press(k);
          steps.push({ key: k, ...(await focusInfo(page)) });
        }
        // now on third switch: Space twice, Enter twice
        for (const k of ["Space", "Space", "Enter", "Enter"]) {
          await page.keyboard.press(k);
          await page.waitForTimeout(150);
          steps.push({ key: k, ...(await focusInfo(page)) });
          if (k === "Space" && steps.filter((s: any) => s.key === "Space").length === 1) {
            await page.screenshot({ path: `${OUT}/${key}-failed-off-focused.png` });
          }
        }
        const saved = await page.evaluate(async () => {
          const path = "/src/ipc.ts";
          const { ipc } = (await import(path)) as any;
          return (await ipc.preferences.get()).remoteAttentionKinds;
        });
        results[key] = { initial, steps, saved };
      });
    }
  }
}

test.afterAll(() => {
  writeFileSync(`${OUT}/results-${SIDE}.json`, JSON.stringify(results, null, 2));
});
