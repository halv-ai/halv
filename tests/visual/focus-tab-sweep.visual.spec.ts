import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

// Every Tab stop must show the one focus style: a solid 2 px accent outline
// on the element, or on its own row for a tree item (#128 T3).
async function tabStops(page: Page, count: number) {
  const stops: { name: string; outline: string; width: string; color: string }[] = [];
  for (let index = 0; index < count; index += 1) {
    await page.keyboard.press("Tab");
    stops.push(
      await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        if (!active || active === document.body) {
          return { name: "body", outline: "n/a", width: "", color: "" };
        }
        const target = active.matches(".project-tree-item")
          ? (active.querySelector(":scope > .project-tree-row") as HTMLElement)
          : active;
        const style = getComputedStyle(target);
        const name =
          active.getAttribute("aria-label") ||
          active.getAttribute("title") ||
          active.textContent?.trim().slice(0, 40) ||
          active.tagName;
        return {
          name: `${active.tagName.toLowerCase()} ${name}`,
          outline: style.outlineStyle,
          width: style.outlineWidth,
          color: style.outlineColor,
        };
      }),
    );
  }
  return stops;
}

const accents = {
  light: "rgb(168, 72, 47)",
  dark: "rgb(220, 114, 87)",
} as const;

for (const theme of ["light", "dark"] as const) {
  test(`every Tab stop in the chat shows the accent outline (${theme})`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
    await openVisualState(page, "chat-chatgpt-only", `theme=${theme}`);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const stops = (await tabStops(page, 60)).filter((stop) => stop.name !== "body");
    expect(stops.length).toBeGreaterThan(30);
    const missing = stops.filter(
      (stop) => stop.outline !== "solid" || stop.width !== "2px" || stop.color !== accents[theme],
    );
    expect(missing).toEqual([]);
  });
}
