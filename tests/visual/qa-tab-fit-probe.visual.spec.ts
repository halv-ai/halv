import { test } from "@playwright/test";
import { activeTab, strip } from "./workspaceTabsProbe";

const viewports = [[1024, 768], [1023, 768], [1024, 768], [900, 640], [1200, 800]];

for (const rate of [1, 6]) {
  for (const theme of ["light", "dark"]) {
    test(`probe ${theme} cpu ${rate}`, async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("halv.uiFontSize", "13"));
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.goto(`/ux-audit.html?state=marketing-workspace-${theme}`);
      await activeTab(page).waitFor();
      await page.locator(".workspace-header-meter summary").waitFor();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate });
      await page.evaluate(() => {
        const log: unknown[] = [];
        let last = "";
        const read = () => {
          const row = document.querySelector("[data-workspace-tab-strip]")!;
          const more = row.querySelector<HTMLButtonElement>("[data-workspace-tab-more]")!;
          const meter = document.querySelector(".workspace-header-meter")!;
          const state = {
            viewport: innerWidth,
            strip: Math.round(row.getBoundingClientRect().width * 100) / 100,
            meter: Math.round(meter.getBoundingClientRect().width * 100) / 100,
            meterText: (meter as HTMLElement).innerText.replace(/\s+/g, " "),
            more: more.disabled ? "off" : "on",
            hidden: row.querySelectorAll(".workspace-tab[data-overflow]").length,
          };
          const text = JSON.stringify(state);
          if (text !== last) log.push({ t: Math.round(performance.now()), ...state });
          last = text;
          requestAnimationFrame(read);
        };
        read();
        (window as unknown as { probe: unknown }).probe = log;
      });
      const drain = () => page.evaluate(() => {
        const log = (window as unknown as { probe: unknown[] }).probe;
        return { now: Math.round(performance.now()), rows: log.splice(0) };
      });
      for (const [width, height] of viewports) {
        await page.setViewportSize({ width, height });
        const first = await strip(page).locator("[data-workspace-tab-more]").isEnabled();
        const start = Date.now();
        await page.waitForTimeout(2500);
        const { now, rows } = await drain();
        console.log(`PROBE ${theme} cpu${rate} ${width} firstEnabled=${first} waited=${Date.now() - start} now=${now}`);
        for (const row of rows) console.log(`PROBE   ${JSON.stringify(row)}`);
      }
    });
  }
}
