import { expect, test } from "@playwright/test";
// The rail with the real style sheet. Old and new markup are compared on the same page.
const old = `<button class="diff-rail-edge-button" type="button"><span aria-hidden="true">◧</span><span>DIFF</span></button>`;
const oldCss = `.old .diff-rail-edge-button{gap:.45rem;text-orientation:mixed;writing-mode:vertical-rl}`;
const neu = `<button class="diff-rail-edge-button" type="button"><span class="diff-rail-edge-label"><span aria-hidden="true">◧</span><span>DIFF</span></span></button>`;
for (const theme of ["dark", "light"])
  test("rail " + theme, async ({ page, browserName }) => {
    test.setTimeout(60_000);
    await page.goto("/ux-audit.html?state=marketing-pro-" + theme);
    await page.waitForSelector("#root *");
    const shots: Buffer[] = [];
    for (const [cls, html] of [["old", old], ["new", neu]]) {
      await page.evaluate(([cls, html, css]) => {
        document.getElementById("t3049")?.remove();
        const d = document.createElement("div");
        d.id = "t3049"; d.className = cls;
        d.style.cssText = "position:fixed;inset:0;z-index:99999;display:flex;justify-content:flex-end;background:rgb(var(--surface-panel))";
        d.innerHTML = `<style>${css}</style><aside class="diff-rail diff-rail-collapsed">${html}</aside>`;
        document.body.append(d);
      }, [cls, html, oldCss]);
      await page.waitForTimeout(500);
      const spans = await page.locator("#t3049 button span").evaluateAll((e) => e.filter((x) => !x.children.length).map((x) => { const r = x.getBoundingClientRect(); return [x.textContent, r.x, r.y, r.width, r.height]; }));
      console.log("RAIL", browserName, theme, cls, JSON.stringify(spans));
      shots.push(await page.locator("#t3049 aside").screenshot({ path: `/Volumes/SSD/dev-estalo/s3049/mac/${browserName}-${theme}-${cls}.png` }));
    }
    console.log("RAIL", browserName, theme, "identical bytes:", shots[0].equals(shots[1]));
    expect(shots[0].equals(shots[1])).toBe(true);
  });
