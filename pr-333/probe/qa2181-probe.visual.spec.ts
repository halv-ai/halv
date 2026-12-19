import { expect, test } from "@playwright/test";
import { openVisualState } from "./capture";

test.use({ browserName: (process.env.QA_ENGINE as "webkit" | "chromium") || "chromium" });

const reflow = "<style>body{margin:0;font:16px/24px system-ui;color:#123}p{margin:8px 12px}</style><p>" +
  "Reflowing words wrap with the window width. ".repeat(14) + "</p>";

test("QA #2181 probe: frame follows content width both ways", async ({ page }) => {
  const reply = "Use a root HTML entry in development:\n\n```html\n" + reflow + "\n```";
  await page.route(/\/src\/harness\/fixtures\.ts(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    await route.fulfill({ response, body: body.replace(/function message\([^)]*\) \{/, (s) => `${s}
      if (id === "markdown-assistant-1") content = ${JSON.stringify(reply)};` ) });
  });
  await openVisualState(page, "chat-active", "flags=visualReplies");
  const frame = page.locator(".markdown-body iframe");
  await expect(frame.contentFrame().locator("p")).toBeVisible();
  const read = () => frame.evaluate((el: HTMLIFrameElement) => ({ w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height), content: el.contentDocument!.body.scrollHeight + 16 }));
  await page.waitForTimeout(800);
  const wide1 = await read();
  await page.setViewportSize({ width: 900, height: 800 });
  await page.waitForTimeout(1500);
  const narrow = await read();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(1500);
  const wide2 = await read();
  console.log("QA2181", process.env.QA_ENGINE, JSON.stringify({ wide1, narrow, wide2 }));
  expect(narrow.h).toBeGreaterThan(wide1.h);
  expect(wide2.h).toBe(wide1.h);
});
