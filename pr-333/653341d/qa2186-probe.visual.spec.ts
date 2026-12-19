import { expect, test } from "@playwright/test";
import { openVisualState } from "./capture";

test.use({ browserName: (process.env.QA_ENGINE as "webkit" | "chromium") || "chromium" });

const reflow = "<style>body{margin:0;font:16px/24px system-ui;color:#123}p{margin:8px 12px}</style><p>" +
  "Reflowing words wrap with the window width. ".repeat(14) + "</p>";

test("QA #2186 probe: frame follows content with width and height changes", async ({ page }) => {
  const reply = "Use a root HTML entry in development:\n\n```html\n" + reflow + "\n```";
  await page.route(/\/src\/harness\/fixtures\.ts(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    await route.fulfill({ response, body: body.replace(/function message\([^)]*\) \{/, (s) => `${s}
      if (id === "markdown-assistant-1") content = ${JSON.stringify(reply)};` ) });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await openVisualState(page, "chat-active", "flags=visualReplies");
  const frame = page.locator(".markdown-body iframe");
  await expect(frame.contentFrame().locator("p")).toBeVisible();
  const read = () => frame.evaluate((el: HTMLIFrameElement) => ({ w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height), style: el.style.height, content: el.contentDocument!.body.scrollHeight + 16, cap: Math.round(Math.min(innerHeight * 0.4, 480)) }));
  const out: Record<string, unknown> = {};
  const seq: [string, number, number][] = [["a0", 1280, 800], ["a1", 900, 640], ["a2", 1280, 800], ["b1", 900, 800], ["b2", 900, 640], ["b3", 1280, 800], ["c1", 1280, 500], ["c2", 1280, 800]];
  for (const [k, w, h] of seq) { await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(1500); out[`${k}-${w}x${h}`] = await read(); }
  console.log("QA2186", process.env.QA_ENGINE, JSON.stringify(out));
  for (const v of Object.values(out) as { h: number; content: number; cap: number }[]) expect(v.h).toBe(Math.min(Math.max(48, v.content), v.cap));
});
