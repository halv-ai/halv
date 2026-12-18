import { expect, test, type Page } from "@playwright/test";
import * as fs from "node:fs";

// QA for PR #278: Stop must give the draft back without sending it again.
test.describe.configure({ timeout: 240_000 });
test.use({ video: { mode: "on", size: { width: 1280, height: 800 } } });

const OUT = process.env.QA_OUT ?? "/tmp/qa1878";
const LOG: string[] = [];
const log = (s: string) => { LOG.push(s); console.log(s); };

const composer = (p: Page) => p.getByRole("textbox", { name: "Message", exact: true });
const stopBtn = (p: Page) => p.getByRole("button", { name: "Stop response", exact: true });
const sendBtn = (p: Page) => p.getByRole("button", { name: "Send message", exact: true });
const sendTexts = (p: Page) => p.evaluate(() =>
  ((window as unknown as { __harnessChatSends?: Array<{ text: string }> }).__harnessChatSends ?? []).map((s) => s.text));
const hold = (p: Page, on: boolean) => p.evaluate((v) => Reflect.set(window, "__harnessHoldOrdinaryChat", v), on);
const userRows = (p: Page, text: string) => p.locator(".markdown-body-user").filter({ hasText: text });

async function open(page: Page) {
  await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
  await page.goto("/ux-audit.html?state=chat-active&theme=dark");
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "chat-active", { timeout: 90_000 });
}

async function shot(page: Page, name: string) {
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: `${OUT}/${name}.png` });
}

/** Sends `text`, presses Stop after `delay` ms, and checks it was sent exactly once. */
async function sendThenStop(page: Page, text: string, delay: number, how: "click" | "keyboard" = "click", via: "enter" | "button" = "enter") {
  const before = (await sendTexts(page)).length;
  await composer(page).fill(text);
  if (via === "enter") await composer(page).press("Enter");
  else await sendBtn(page).click();
  await expect(stopBtn(page)).toBeEnabled();
  if (delay > 0) await page.waitForTimeout(delay);
  if (how === "click") await stopBtn(page).click();
  else { await stopBtn(page).focus(); await page.keyboard.press("Enter"); }
  await expect(sendBtn(page)).toBeVisible();
  await expect(composer(page)).toHaveValue(text);
  // Give a duplicate submit time to happen before counting.
  await page.waitForTimeout(1_500);
  const after = await sendTexts(page);
  const added = after.slice(before);
  const rows = await userRows(page, text).count();
  log(`[${text}] delay=${delay} stop=${how} sendVia=${via} sendsAdded=${JSON.stringify(added)} userRows=${rows} composer=${JSON.stringify(await composer(page).inputValue())} stopVisible=${await stopBtn(page).count()}`);
  expect(added).toEqual([text]);
  await expect(stopBtn(page)).toHaveCount(0);
}

test.afterAll(() => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.appendFileSync(`${OUT}/log.txt`, LOG.join("\n") + "\n");
});

test("Stop during a held response restores the draft and sends nothing again", async ({ page }) => {
  await open(page);
  await hold(page, true);
  await composer(page).fill("QA 1878 held 0");
  await composer(page).press("Enter");
  await expect(stopBtn(page)).toBeEnabled();
  await shot(page, "01-running-stop-visible");
  await stopBtn(page).click();
  await expect(composer(page)).toHaveValue("QA 1878 held 0");
  await page.waitForTimeout(1_500);
  await shot(page, "02-after-stop-draft-restored");
  expect(await sendTexts(page)).toEqual(["QA 1878 held 0"]);
  for (const [i, delay] of [0, 0, 50, 200, 800, 2000, 0, 0].entries()) {
    await sendThenStop(page, `QA 1878 held ${i + 1}`, delay, "click", i % 2 ? "button" : "enter");
  }
  for (let i = 0; i < 3; i++) await sendThenStop(page, `QA 1878 keyboard stop ${i}`, i * 100, "keyboard");
  await shot(page, "03-after-repeated-stops");
});

test("Stop during a live streaming reply sends nothing again", async ({ page }) => {
  await open(page);
  await hold(page, false);
  for (const [i, delay] of [0, 0, 100, 300].entries()) {
    const text = `QA 1878 stream ${i}`;
    const before = (await sendTexts(page)).length;
    await composer(page).fill(text);
    await composer(page).press("Enter");
    await expect(stopBtn(page)).toBeEnabled();
    if (delay) await page.waitForTimeout(delay);
    await stopBtn(page).click().catch(() => {});
    await expect(sendBtn(page)).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(1_500);
    const added = (await sendTexts(page)).slice(before);
    log(`[${text}] stream delay=${delay} sendsAdded=${JSON.stringify(added)} composer=${JSON.stringify(await composer(page).inputValue())} userRows=${await userRows(page, text).count()}`);
    expect(added).toEqual([text]);
  }
  await shot(page, "04-stream-stops");
});

test("Stop right after a reload, then Send and Enter still send the restored draft", async ({ page }) => {
  await open(page);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "chat-active", { timeout: 90_000 });
  await hold(page, true);
  await sendThenStop(page, "QA 1878 after reload 0", 0);
  await sendThenStop(page, "QA 1878 after reload 1", 0);
  await sendThenStop(page, "QA 1878 after reload 2", 500);
  await shot(page, "05-after-reload-stop");

  // Send button sends the restored draft (once), then Stop again.
  await page.waitForTimeout(500);
  let before = (await sendTexts(page)).length;
  await sendBtn(page).click();
  await expect(stopBtn(page)).toBeEnabled();
  expect((await sendTexts(page)).slice(before)).toEqual(["QA 1878 after reload 2"]);
  await shot(page, "06-send-after-stop-running");
  await stopBtn(page).click();
  await expect(composer(page)).toHaveValue("QA 1878 after reload 2");
  await page.waitForTimeout(1_500);
  expect((await sendTexts(page)).slice(before)).toEqual(["QA 1878 after reload 2"]);

  // Enter sends the restored draft and the reply completes.
  await hold(page, false);
  await page.waitForTimeout(500);
  before = (await sendTexts(page)).length;
  await composer(page).press("Enter");
  await expect(stopBtn(page)).toBeVisible();
  await expect(sendBtn(page)).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  const added = (await sendTexts(page)).slice(before);
  log(`[Enter after Stop] sendsAdded=${JSON.stringify(added)} composer=${JSON.stringify(await composer(page).inputValue())}`);
  expect(added).toEqual(["QA 1878 after reload 2"]);
  await expect(composer(page)).toHaveValue("");
  await shot(page, "07-enter-after-stop-completed");
});

test("A queued message still runs after the current turn, once", async ({ page }) => {
  await open(page);
  const turn = await page.evaluateHandle(async () => {
    const path = "/src/ipc.ts";
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const send = ipc.chat.send;
    const state = { texts: [] as string[], release: () => {} };
    const gate = new Promise<void>((resolve) => { state.release = resolve; });
    ipc.chat.send = async (request) => { state.texts.push(request.text); await gate; return send(request); };
    return state;
  });
  await composer(page).fill("QA 1878 queue first");
  await composer(page).press("Enter");
  await expect(stopBtn(page)).toBeVisible();
  await composer(page).fill("QA 1878 queue second");
  await composer(page).press("Alt+Enter");
  await expect(composer(page)).toHaveValue("");
  await expect(page.getByRole("button", { name: "Edit queued message", exact: true })).toHaveCount(1);
  await shot(page, "08-queue-waiting");
  await turn.evaluate((s) => s.release());
  await expect(userRows(page, "QA 1878 queue second")).toBeVisible({ timeout: 30_000 });
  await expect(sendBtn(page)).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  const texts = await turn.evaluate((s) => s.texts);
  log(`[queue] ipc sends=${JSON.stringify(texts)} edits=${await page.getByRole("button", { name: "Edit queued message", exact: true }).count()}`);
  expect(texts).toEqual(["QA 1878 queue first", "QA 1878 queue second"]);
  await shot(page, "09-queue-drained");
});

test("Stop with a queued message: record what the queue does", async ({ page }) => {
  await open(page);
  await hold(page, true);
  await composer(page).fill("QA 1878 stopq first");
  await composer(page).press("Enter");
  await expect(stopBtn(page)).toBeEnabled();
  await composer(page).fill("QA 1878 stopq second");
  await composer(page).press("Alt+Enter");
  await expect(composer(page)).toHaveValue("");
  await stopBtn(page).click();
  await page.waitForTimeout(2_000);
  await shot(page, "10-stop-with-queue");
  log(`[stop with queue] sends=${JSON.stringify(await sendTexts(page))} composer=${JSON.stringify(await composer(page).inputValue())} queued=${await page.getByRole("button", { name: "Edit queued message", exact: true }).count()} stopVisible=${await stopBtn(page).count()}`);
});
