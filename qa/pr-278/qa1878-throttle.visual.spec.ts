import { expect, test, type Page } from "@playwright/test";
import * as fs from "node:fs";

// Same Stop check with the page CPU throttled, which is when the old race lost.
test.describe.configure({ timeout: 600_000 });
test.use({ video: { mode: "on", size: { width: 1280, height: 800 } } });
const OUT = process.env.QA_OUT ?? "/tmp/qa1878";
const RATE = Number(process.env.QA_CPU_RATE ?? 6);
const composer = (p: Page) => p.getByRole("textbox", { name: "Message", exact: true });
const stopBtn = (p: Page) => p.getByRole("button", { name: "Stop response", exact: true });
const sendBtn = (p: Page) => p.getByRole("button", { name: "Send message", exact: true });
const sendTexts = (p: Page) => p.evaluate(() =>
  ((window as unknown as { __harnessChatSends?: Array<{ text: string }> }).__harnessChatSends ?? []).map((s) => s.text));

test(`Stop under ${RATE}x CPU throttling sends the draft once`, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await page.goto("/ux-audit.html?state=chat-active&theme=dark");
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "chat-active", { timeout: 90_000 });
  await page.evaluate(() => Reflect.set(window, "__harnessHoldOrdinaryChat", true));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: RATE });
  const rows: string[] = [];
  let dupes = 0;
  for (let i = 0; i < 12; i++) {
    const text = `QA 1878 throttled ${i}`;
    // A duplicate from the previous round can still be running: stop it first.
    if (await stopBtn(page).count()) { await stopBtn(page).click(); await page.waitForTimeout(1_000); }
    const before = (await sendTexts(page)).length;
    await composer(page).fill(text);
    await composer(page).press("Enter");
    await expect(stopBtn(page)).toBeEnabled({ timeout: 30_000 });
    await page.waitForTimeout(i % 3 === 0 ? 0 : 400);
    await stopBtn(page).click();
    await page.waitForTimeout(2_000);
    const added = (await sendTexts(page)).slice(before);
    const value = await composer(page).inputValue();
    const running = await stopBtn(page).count();
    if (added.length !== 1) {
      dupes++;
      fs.mkdirSync(OUT, { recursive: true });
      await page.screenshot({ path: `${OUT}/dup-${i}.png` });
    }
    rows.push(`[${text}] rate=${RATE} sendsAdded=${JSON.stringify(added)} composer=${JSON.stringify(value)} stillRunning=${running}`);
    console.log(rows[rows.length - 1]);
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.appendFileSync(`${OUT}/throttle-log.txt`, rows.join("\n") + `\nduplicates=${dupes}/12\n`);
  expect(dupes).toBe(0);
});
