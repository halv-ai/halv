import { appendFile, writeFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import budget from "./budget.json" with { type: "json" };
import { median, p95 } from "./stats";

const RUNS = Number(process.env.HALV_PERF_RUNS ?? 5);
const KEYSTROKES = 30;
const FRAME_COUNT = 80;
const DENSE_TAB = "Streaming markdown polish";
type Run = Record<keyof typeof budget, number> & { longTasksMs: number[] | null };

async function measureStartup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("halv.connectGateDismissed", "1");
    function markReady() {
      const search = document.querySelector<HTMLInputElement>(
        'input[aria-label="Search conversations"]',
      );
      const header = document.querySelector("[data-app-header]");
      if (search && !search.disabled && search.checkVisibility() && header?.checkVisibility()) {
        performance.mark("halv:ready");
      } else {
        requestAnimationFrame(markReady);
      }
    }
    requestAnimationFrame(markReady);
  });
  await page.goto("/ux-audit.html?state=perf-chat&theme=dark", {
    waitUntil: "domcontentloaded",
  });
  await page.waitForFunction(() => performance.getEntriesByName("halv:ready").length > 0);
  return page.evaluate(() => performance.getEntriesByName("halv:ready")[0].startTime);
}

async function measureInput(page: Page, composer: Locator) {
  await expect(composer).toHaveValue("");
  await composer.focus();
  // Event Timing measures each keypress from the hardware timestamp to the
  // next paint after its handlers ran, like the INP web vital.
  await page.evaluate(() => {
    const scope = window as typeof window & { halvInputTimings?: Map<number, number> };
    const timings = new Map<number, number>();
    scope.halvInputTimings = timings;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as PerformanceEventTiming[]) {
        if (!entry.interactionId) continue;
        timings.set(entry.interactionId, Math.max(timings.get(entry.interactionId) ?? 0, entry.duration));
      }
    }).observe({ type: "event", durationThreshold: 16, buffered: false } as PerformanceObserverInit);
  });

  for (let index = 1; index <= KEYSTROKES; index++) {
    await page.keyboard.press("a");
    await expect(composer).toHaveValue("a".repeat(index));
  }
  // Event Timing reports an entry after the paint that follows it, and only
  // for events of at least 16 ms. Let the last entries arrive, then count each
  // unreported keypress as 16 ms.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
  const reported = await page.evaluate(() => [
    ...((window as typeof window & { halvInputTimings?: Map<number, number> })
      .halvInputTimings?.values() ?? []),
  ]);
  const samples = [
    ...reported,
    ...Array.from({ length: Math.max(0, KEYSTROKES - reported.length) }, () => 16),
  ];
  return p95(samples);
}

async function measureFrames(page: Page) {
  const tabs = page.getByRole("tablist", { name: "Tabs in main" }).getByRole("tab");
  const denseTab = tabs.filter({ hasText: DENSE_TAB });
  await expect(denseTab).toHaveAttribute("aria-selected", "true");
  // A second tab to switch to: a new, empty conversation tab.
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menu", { name: "New tab" }).getByRole("menuitem").filter({ hasText: "Text conversation" }).click();
  await expect(tabs).toHaveCount(2);
  const shortTab = tabs.filter({ hasNotText: DENSE_TAB });
  await expect(shortTab).toHaveAttribute("aria-selected", "true");
  // An empty draft closes when it loses focus; a typed draft stays open.
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Draft");
  await denseTab.click();
  await expect(tabs).toHaveCount(2);
  await expect(denseTab).toHaveAttribute("aria-selected", "true");
  const turns = page.locator(".chat-turn").filter({
    hasText: "Use a root HTML entry in development",
  });
  await expect(turns).toHaveCount(30);

  const denseHandle = await denseTab.elementHandle();
  const shortHandle = await shortTab.elementHandle();
  return page.evaluate(async ({ dense, short, frameCount }) => {
    if (!(dense instanceof HTMLElement) || !(short instanceof HTMLElement)) {
      throw new Error("Both chat tabs must be HTML elements");
    }
    const findScroller = () => {
      let ancestor = document.querySelector(".chat-turn")?.parentElement;
      while (ancestor && getComputedStyle(ancestor).overflowY !== "auto") {
        ancestor = ancestor.parentElement;
      }
      return ancestor;
    };
    const initialScroller = findScroller();
    if (!initialScroller || initialScroller.scrollHeight - initialScroller.clientHeight < 2_000) {
      throw new Error("The dense transcript must have at least 2000 pixels of scroll range");
    }

    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    const frames: number[] = [];
    const longTasks: number[] = [];
    const observer = PerformanceObserver.supportedEntryTypes.includes("longtask")
      ? new PerformanceObserver((list) => {
          longTasks.push(...list.getEntries().map((entry) => entry.duration));
        })
      : null;
    observer?.observe({ type: "longtask" });
    try {
      await frame();
      let previous = await frame();
      let scrolls = 0;
      for (let index = 0; index < frameCount; index++) {
        const phase = index % 16;
        if (phase === 7) short.click();
        else if (phase === 8 || phase === 9) {
          if (short.getAttribute("aria-selected") !== "true") {
            throw new Error("The short tab did not activate");
          }
          if (phase === 9) dense.click();
        } else {
          if (dense.getAttribute("aria-selected") !== "true") {
            throw new Error("The dense tab did not activate");
          }
          const scroller = findScroller();
          if (scroller && scroller.scrollHeight - scroller.clientHeight >= 2_000) {
            const before = scroller.scrollTop;
            const offset = 240 + (index % 20) * 120;
            scroller.scrollTop = Math.min(offset, scroller.scrollHeight - scroller.clientHeight);
            if (scroller.scrollTop !== before) scrolls++;
          }
        }
        const next = await frame();
        frames.push(next - previous);
        previous = next;
      }
      if (scrolls < frameCount / 2) throw new Error("Too few dense transcript scrolls");
      longTasks.push(...(observer?.takeRecords().map((entry) => entry.duration) ?? []));
      return { frames, longTasks: observer ? longTasks : null };
    } finally {
      observer?.disconnect();
    }
  }, { dense: denseHandle, short: shortHandle, frameCount: FRAME_COUNT });
}

test("chat startup, input and frame time stay within budget", async ({ browser }, testInfo) => {
  const runs: Run[] = [];
  for (let index = 0; index < RUNS; index++) {
    const { baseURL, viewport, deviceScaleFactor, colorScheme, locale, timezoneId, contextOptions } =
      testInfo.project.use;
    const context = await browser.newContext({
      baseURL, viewport, deviceScaleFactor, colorScheme, locale, timezoneId, ...contextOptions,
    });
    try {
      const page = await context.newPage();
      const startupMs = await measureStartup(page);
      const composer = page.getByRole("textbox", { name: "Message", exact: true });
      await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "perf-chat");
      const inputP95Ms = await measureInput(page, composer);
      const { frames, longTasks } = await measureFrames(page);
      runs.push({
        startupMs,
        inputP95Ms,
        frameP95Ms: p95(frames),
        framesOver50Ms: frames.filter((ms) => ms > 50).length,
        longTasksMs: longTasks,
      });
    } finally {
      await context.close();
    }
  }

  const metrics = (Object.keys(budget) as (keyof typeof budget)[]).map((metric) => {
    const value = median(runs.map((run) => run[metric]));
    return { metric, median: value, budget: budget[metric], pass: value <= budget[metric] };
  });
  const passed = metrics.every((metric) => metric.pass);
  const table = [
    "| Metric | Median | Budget | Result |",
    "| --- | ---: | ---: | --- |",
    ...metrics.map(({ metric, median, budget, pass }) =>
      `| ${metric} | ${median.toFixed(2)} | ${budget} | ${pass ? "PASS" : "FAIL"} |`),
  ].join("\n");
  console.log(`\n${table}\n`);
  await writeFile(testInfo.outputPath("results.json"), JSON.stringify({ passed, metrics, runs }, null, 2) + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Perf budget\n\n${table}\n\n`);
  }
  expect(metrics.filter(({ pass }) => !pass), "Performance budget exceeded").toEqual([]);
});
