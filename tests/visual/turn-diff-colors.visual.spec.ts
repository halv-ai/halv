import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

const LONG_LINE = `+export const list = [${'"a-long-value", '.repeat(14)}];`;
const DIFF = [
  "diff --git a/src/list.ts b/src/list.ts",
  "--- a/src/list.ts",
  "+++ b/src/list.ts",
  "@@ -1,6 +1,7 @@",
  ' import { open } from "./open";',
  " ",
  "-export const list = [];",
  "-export const size = 0;",
  LONG_LINE,
  "+",
  "+export const size = list.length;",
  " open(list);",
  "diff --git a/docs/list.md b/docs/list.md",
  "--- a/docs/list.md",
  "+++ b/docs/list.md",
  "@@ -1,2 +1 @@",
  " # List",
  "-The list is empty.",
].join("\n");

async function openTurnDiff(page: Page, query: string) {
  await page.addInitScript((diff) => {
    localStorage.setItem("halv.connectGateDismissed", "1");
    (window as typeof window & { __harnessStreamTurnDiff?: string })
      .__harnessStreamTurnDiff = diff;
  }, DIFF);
  await openVisualState(page, "chat-active", query);
  await page.getByRole("textbox", { name: "Message" }).fill("Fill the list");
  await page.getByRole("button", { name: "Send message" }).first().click();
  const turn = page.locator("details[data-turn-diff-id]", { hasText: "src/list.ts" });
  await expect(turn).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator(".streaming-caret")).toHaveCount(0);
  return turn;
}

for (const theme of ["light", "dark"] as const) {
  test(`a turn diff shows its changes in color in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 900 });
    const turn = await openTurnDiff(page, `theme=${theme}`);
    await expect(turn.locator("[data-diff-counts]")).toHaveText(["+3 −3", "+3 −2", "+0 −1"]);
    await turn.scrollIntoViewIfNeeded();
    await expect(turn).toHaveScreenshot(`turn-diff-colors-${theme}.png`);
  });
}

test("a changed line keeps its color to the end of the longest line", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  const turn = await openTurnDiff(page, "theme=light");
  const pre = turn.locator("pre.diff-runs").first();
  const sizes = await pre.evaluate((element) => {
    const runs = [...element.querySelectorAll<HTMLElement>("code > span")];
    return {
      scrolls: element.scrollWidth > element.clientWidth,
      widths: new Set(runs.map((run) => Math.round(run.getBoundingClientRect().width))).size,
      // Each run is as tall as its lines, also when a line is empty.
      heights: runs.every((run) => {
        const line = Number.parseFloat(getComputedStyle(run).lineHeight);
        const lines = run.textContent!.split("\n").length;
        return Math.abs(run.getBoundingClientRect().height - line * lines) < 1;
      }),
    };
  });
  expect(sizes).toEqual({ scrolls: true, widths: 1, heights: true });
});

test("the review view keeps the counts and its line colors", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  const turn = await openTurnDiff(page, "theme=light");
  await turn.getByRole("button", { name: "Comment on lines" }).click();
  await expect(turn.locator("pre.diff-runs")).toHaveCount(0);
  await expect(turn.locator(".diff-line-add").first()).toBeVisible();
  await expect(turn.locator("[data-diff-counts]")).toHaveText(["+3 −3", "+3 −2", "+0 −1"]);
});
