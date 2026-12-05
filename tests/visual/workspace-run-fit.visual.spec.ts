import { expect, test } from "@playwright/test";
import { activeTab, openWorkspaceTabsWithShells, strip } from "./workspaceTabsProbe";

const longAction = "Start the development server and rebuild all project assets";

for (const theme of ["dark", "light"] as const) {
  for (const shells of [3, 4]) {
    test(`${theme}: ${shells} shells keep the active tab visible when Run changes rows`, async ({ page }, info) => {
      await page.addInitScript(() => {
        localStorage.setItem("halv.uiFontSize", "20");
        localStorage.setItem("halv.localEnvironment.v2.1", "/Users/auditor/Projects/halv/.codex/environments/environment.toml");
      });
      await page.setViewportSize({ width: 900, height: 640 });
      await openWorkspaceTabsWithShells(page, theme, "environments=1");
      const active = activeTab(page);
      for (let i = 1; i <= shells; i++) {
        await page.keyboard.press("Meta+t");
        await expect(active).toHaveAttribute("title", `Terminal ${i}`);
      }
      await expect(page.locator('.conversation-mode-surface[data-active="true"] [data-terminal-scene-complete="true"]')).toHaveCount(1);

      const tabs = strip(page);
      const actions = tabs.getByRole("button", { name: "More actions", exact: true });
      const configure = tabs.getByRole("menuitem", { name: "Local environments…" });
      const run = tabs.getByRole("button", { name: "Run Dev server", exact: true });
      const wrapped = () => run.evaluate((el) => el.getBoundingClientRect().top >=
        el.closest("[data-workspace-tab-strip]")!.querySelector('[role="tablist"]')!.getBoundingClientRect().bottom);
      const resize = (width: number) => page.setViewportSize({ width, height: width === 900 ? 640 : 768 });

      // Find the first inline width from the actual layout, not a CSS breakpoint.
      let below = 900;
      let inline = 1200;
      expect(await wrapped()).toBe(true);
      await resize(inline);
      expect(await wrapped()).toBe(false);
      while (inline - below > 1) {
        const middle = Math.floor((below + inline) / 2);
        await resize(middle);
        if (await wrapped()) below = middle;
        else inline = middle;
      }

      for (const menuOpen of [false, true]) {
        await resize(1045);
        if (menuOpen) {
          await actions.press("Enter");
          await page.keyboard.press("ArrowUp");
          await expect(configure).toBeFocused();
        } else {
          await actions.focus();
        }
        // Sample after paint until each resize has its own frames. Keep sampling
        // during the wait as fit can settle after the first frame.
        const probe = await (menuOpen ? configure : actions).evaluateHandle((focus) => {
          const read = (phase: "frame" | "rest") => {
            const tab = document.querySelector('.workspace-tab[data-active="true"]')!;
            const list = tab.closest('[role="tablist"]')!;
            const button = document.querySelector('.workspace-run-main')!;
            const more = document.querySelector('[data-workspace-tab-more]')!;
            const a = tab.getBoundingClientRect();
            const b = list.getBoundingClientRect();
            const left = Math.max(0, a.left, b.left);
            const right = Math.min(innerWidth, a.right, b.right);
            const y = (a.top + a.bottom) / 2;
            const paint = Math.max(0, right - left);
            const hit = [a.left + 1, a.left + a.width / 2, a.right - 1].every(
              (x) => x >= left && x < right && tab.contains(document.elementFromPoint(x, y)),
            );
            return {
              width: innerWidth, phase, paint, hit, focused: document.activeElement === focus,
              wrapped: button.getBoundingClientRect().top >= b.bottom,
              tabWidth: a.width, listWidth: b.width, moreWidth: more.getBoundingClientRect().width,
            };
          };
          const frames: ReturnType<typeof read>[] = [];
          let running = true;
          const frame = () => requestAnimationFrame(() => setTimeout(() => {
            if (!running) return;
            frames.push(read("frame"));
            frame();
          }, 0));
          frame();
          return { frames, rest: () => frames.push(read("rest")), stop: () => { running = false; return frames; } };
        });
        const steps = [
          1045, 1046, 1047, 1046, 1045, 1089, 1090, 1091, 1090, 1089,
          below, inline, inline + 1, inline, below, 900, below, 1200, 900, 1200,
        ];
        for (const width of steps) {
          const before = await probe.evaluate(({ frames }) => frames.length);
          await resize(width);
          await expect.poll(() => probe.evaluate(({ frames }, start) => frames.slice(start).at(-1)?.width, before)).toBe(width);
          await page.waitForTimeout(120);
          await probe.evaluate(({ rest }) => rest());
        }
        const frames = await probe.evaluate(({ stop }) => stop());
        await probe.dispose();
        await info.attach(`run-${menuOpen ? "open" : "closed"}.json`, {
          body: JSON.stringify({ inline, frames }, null, 2), contentType: "application/json",
        });
        expect.soft(frames.filter(({ paint, hit, focused }) => paint < 132 || !hit || !focused).slice(0, 8),
          `Active tab and focus at ${inline - 1}↔${inline}; Run menu ${menuOpen ? "open" : "closed"}`).toEqual([]);
        const resting = frames.filter(({ phase }) => phase === "rest");
        expect(resting.map(({ width }) => width)).toEqual(steps);
        expect(resting.filter(({ width }) => width === below || width === inline).map(({ width, wrapped }) => wrapped === (width === below))).not.toContain(false);
      }
      await page.keyboard.press("Escape");
      await expect(actions).toBeFocused();
      await expect(page.locator("html")).toHaveCSS("font-size", "20px");
    });
  }
}

test("a long Run label waits for space without covering the active tab", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("halv.uiFontSize", "20");
    localStorage.setItem("halv.localEnvironment.v2.1", "/Users/auditor/Projects/halv/.codex/environments/environment.toml");
  });
  await page.route("**/src/harness/mock-ipc.ts", async (route) => {
    const response = await route.fetch();
    const text = await response.text();
    await route.fulfill({ response, body: text.replace('name: "Dev server",', `name: "${longAction}",`) });
  });
  await page.setViewportSize({ width: 900, height: 640 });
  await openWorkspaceTabsWithShells(page, "dark", "environments=1");
  const active = activeTab(page);
  for (let i = 1; i <= 4; i++) {
    await page.keyboard.press("Meta+t");
    await expect(active).toHaveAttribute("title", `Terminal ${i}`);
  }
  const run = strip(page).getByRole("button", { name: `Run ${longAction}`, exact: true });
  const actions = strip(page).getByRole("button", { name: "More actions", exact: true });
  for (const [width, inline] of [[900, false], [1120, false], [1200, true], [900, false]] as const) {
    await page.setViewportSize({ width, height: width === 900 ? 640 : 768 });
    await expect.poll(() => active.evaluate((tab) => {
      const a = tab.getBoundingClientRect();
      const list = tab.closest('[role="tablist"]')!.getBoundingClientRect();
      const run = document.querySelector('.workspace-run-main')!.getBoundingClientRect();
      return {
        inline: run.top < list.bottom,
        fits: Math.min(a.right, list.right, innerWidth) - Math.max(0, a.left, list.left) >= 132,
        hit: tab.contains(document.elementFromPoint(a.right - 1, (a.top + a.bottom) / 2)),
      };
    })).toEqual({ inline, fits: true, hit: true });
    await run.click({ trial: true });
    await actions.click({ trial: true });
  }
});
