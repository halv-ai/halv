import { appendFile, writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import budget from "./long-chat-budget.json" with { type: "json" };
import { median, p95 } from "./stats";

// 260 turns are 520 messages.
const TURNS = 260;
const RUNS = Number(process.env.HALV_PERF_RUNS ?? 5);
const DELTAS = 40;
const DENSE_TAB = "Streaming markdown polish";
type Run = Record<keyof typeof budget, number>;

const SECTION = [
  "## A part of the long reply",
  "The reply has **bold text**, `inline code` and a [link](https://example.com).",
  "- one item\n- a second item with `code`\n- a third item",
  "```ts\nexport const value = { one: 1, two: 2 };\n```",
  "| Name | Value |\n| --- | --- |\n| one | 1 |\n| two | 2 |",
].join("\n\n");

async function openLongChat(page: Page) {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await page.goto(`/ux-audit.html?state=perf-chat&theme=dark&chatTurns=${TURNS}`, {
    waitUntil: "domcontentloaded",
  });
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "perf-chat", {
    timeout: 60_000,
  });
}

// Script time changes less than frame times when the computer is busy.
async function scriptMs(page: Page, work: () => Promise<unknown>) {
  const client = await page.context().newCDPSession(page);
  await client.send("Performance.enable");
  const read = async () => {
    const { metrics } = await client.send("Performance.getMetrics");
    return metrics.find(({ name }) => name === "ScriptDuration")!.value * 1000;
  };
  const before = await read();
  await work();
  const total = (await read()) - before;
  await client.detach();
  return total;
}

// From the click on the tab to the second frame after the last turn shows.
async function measureOpen(page: Page) {
  const tabs = page.getByRole("tablist", { name: "Tabs in main" }).getByRole("tab");
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menu", { name: "New tab" }).getByRole("menuitem").filter({ hasText: "Text conversation" }).click();
  await expect(tabs).toHaveCount(2);
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Draft");
  const dense = await tabs.filter({ hasText: DENSE_TAB }).elementHandle();
  return page.evaluate(async (tab) => {
    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    const start = performance.now();
    (tab as HTMLElement).click();
    while (document.querySelectorAll(".chat-turn").length < 2) {
      if (performance.now() - start > 30_000) throw new Error("The long chat did not open");
      await frame();
    }
    await frame();
    await frame();
    return performance.now() - start;
  }, dense);
}

async function streamReply(page: Page) {
  await page.evaluate(
    ([section, count]) => {
      const fixture = window as typeof window & { __harnessChatStreamFailure?: unknown };
      fixture.__harnessChatStreamFailure = {
        // The first delta is already a long reply; each later one adds a line.
        deltas: Array.from({ length: count as number }, (_, index) =>
          index === 0 ? `${section}\n\n`.repeat(40) : `Streamed line ${index}. `,
        ),
        error: "The fixture ends this reply.",
      };
    },
    [SECTION, DELTAS] as const,
  );
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Explain the plan");
  await page.getByRole("button", { name: "Send message" }).first().click();
  // A Playwright locator searches the whole chat each time, and that script time
  // would count here.
  await page.evaluate(async (last) => {
    const turns = document.getElementsByClassName("chat-turn");
    const start = performance.now();
    while (!turns[turns.length - 1]?.textContent?.includes(last)) {
      if (performance.now() - start > 60_000) throw new Error("The reply did not end");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }, `Streamed line ${DELTAS - 1}.`);
}

async function measureScroll(page: Page) {
  return page.evaluate(async () => {
    let scroller = document.querySelector(".chat-turn")?.parentElement;
    while (scroller && getComputedStyle(scroller).overflowY !== "auto") {
      scroller = scroller.parentElement;
    }
    if (!scroller) throw new Error("The long chat has no scroller");
    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    const frames: number[] = [];
    let previous = await frame();
    for (let index = 0; index < 80; index++) {
      scroller.scrollTop -= 400;
      const next = await frame();
      frames.push(next - previous);
      previous = next;
    }
    return frames;
  });
}

test("a chat with 520 messages opens, streams and scrolls within budget", async ({ browser }, testInfo) => {
  test.setTimeout(600_000);
  const runs: Run[] = [];
  for (let index = 0; index < RUNS; index++) {
    const { baseURL, viewport, deviceScaleFactor, colorScheme, locale, timezoneId, contextOptions } =
      testInfo.project.use;
    const context = await browser.newContext({
      baseURL, viewport, deviceScaleFactor, colorScheme, locale, timezoneId, ...contextOptions,
    });
    try {
      const page = await context.newPage();
      await openLongChat(page);
      const longOpenMs = await measureOpen(page);
      const streamMs = await scriptMs(page, () => streamReply(page));
      const scroll = await measureScroll(page);
      runs.push({
        longOpenMs,
        longStreamScriptMsPerDelta: streamMs / DELTAS,
        longScrollFrameP95Ms: p95(scroll),
      });
    } finally {
      await context.close();
    }
  }
  const metrics = (Object.keys(budget) as (keyof typeof budget)[]).map((metric) => {
    const value = median(runs.map((run) => run[metric]));
    return { metric, median: value, budget: budget[metric], pass: value <= budget[metric] };
  });
  const table = [
    "| Metric | Median | Budget | Result |",
    "| --- | ---: | ---: | --- |",
    ...metrics.map(({ metric, median, budget, pass }) =>
      `| ${metric} | ${median.toFixed(2)} | ${budget} | ${pass ? "PASS" : "FAIL"} |`),
  ].join("\n");
  console.log(`\n${table}\n`);
  await writeFile(testInfo.outputPath("results.json"), JSON.stringify({ metrics, runs }, null, 2) + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Long chat perf budget\n\n${table}\n\n`);
  }
  expect(metrics.filter(({ pass }) => !pass), "Performance budget exceeded").toEqual([]);
});
