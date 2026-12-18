import { expect, test, type Page } from "@playwright/test";
import { appendFileSync } from "node:fs";
import { openVisualState } from "./capture";

// QA probes for halv PR #287 (card #1940). Same file runs on head and base.
const SHOTS = process.env.QA_SHOTS ?? "/tmp/qa1940-shots";
const TAG = process.env.QA_TAG ?? "head";
const LOG: string[] = [];
const log = (line: string) => {
  LOG.push(line);
  appendFileSync(`${SHOTS}/${TAG}-log.txt`, line + "\n");
  console.log(`[qa1940:${TAG}] ${line}`);
};

async function seedShortcuts(page: Page, shortcuts: Record<string, string>) {
  await page.route(/\/src\/harness\/mock-ipc\.ts/, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const seeded = body.replace(/keyboardShortcuts:\s*\{\}/, `keyboardShortcuts: ${JSON.stringify(shortcuts)}`);
    if (seeded === body) throw new Error("mock-ipc seed point not found");
    await route.fulfill({ response, body: seeded });
  });
}

async function openShortcuts(page: Page, flags: string) {
  await page.goto(`/ux-audit.html?state=marketing-app-dark&flags=${flags}`);
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: /^Preferences/ }).click();
  await settings.getByRole("button", { name: "Open keyboard shortcuts", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

function rowFor(page: Page, dialog: ReturnType<Page["getByRole"]>, label: string) {
  return dialog.locator("div.rounded-lg").filter({ has: page.getByText(label, { exact: true }) });
}

async function record(page: Page, row: ReturnType<Page["locator"]>, key: string) {
  const recorder = row.locator("[data-shortcut-recorder]");
  await recorder.click();
  await expect(recorder).toHaveText("Press keys…");
  await page.keyboard.press(key);
  await page.waitForTimeout(250);
  const text = (await recorder.textContent())?.trim() ?? "";
  const dialogText = (await page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true }).innerText());
  const error = dialogText.includes("Use Command/Ctrl or Alt with another key.");
  const custom = await row.getByText("custom", { exact: true }).count();
  return { text, error, custom };
}

test.setTimeout(180_000);

test("recorder: bare F8 / Shift+F8 on New task, F8 on Focus next region", async ({ page }) => {
  const dialog = await openShortcuts(page, "paneKeyboardNav");
  const newTask = rowFor(page, dialog, "New task");
  const before = (await newTask.locator("[data-shortcut-recorder]").textContent())?.trim();
  log(`New task before: ${before}`);

  const f8 = await record(page, newTask, "F8");
  log(`New task <- F8: recorder="${f8.text}" error=${f8.error} custom=${f8.custom}`);
  await newTask.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOTS}/${TAG}-recorder-newtask-f8.png` });
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(200);

  const dialog2 = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  if (!(await dialog2.isVisible())) {
    log("dialog closed after Escape; reopening");
  }
  const d = (await dialog2.isVisible()) ? dialog2 : await openShortcuts(page, "paneKeyboardNav");
  const newTask2 = rowFor(page, d, "New task");
  const sf8 = await record(page, newTask2, "Shift+F8");
  log(`New task <- Shift+F8: recorder="${sf8.text}" error=${sf8.error} custom=${sf8.custom}`);
  await page.screenshot({ path: `${SHOTS}/${TAG}-recorder-newtask-shift-f8.png` });
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(200);

  const d3 = (await dialog2.isVisible()) ? dialog2 : await openShortcuts(page, "paneKeyboardNav");
  const modf8 = await record(page, rowFor(page, d3, "New task"), "Meta+F8");
  log(`New task <- Meta+F8: recorder="${modf8.text}" error=${modf8.error} custom=${modf8.custom}`);

  const next = rowFor(page, d3, "Focus next region");
  const nf8 = await record(page, next, "F8");
  log(`Focus next region <- F8: recorder="${nf8.text}" error=${nf8.error} custom=${nf8.custom}`);
  await next.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOTS}/${TAG}-recorder-next-region-f8.png` });

  const prev = rowFor(page, d3, "Focus previous region");
  const pf9 = await record(page, prev, "Shift+F9");
  log(`Focus previous region <- Shift+F9: recorder="${pf9.text}" error=${pf9.error} custom=${pf9.custom}`);
});

for (const flags of ["paneKeyboardNav", ""]) {
  test(`stale bare F8 override on New task, flags=[${flags}]`, async ({ page }) => {
    await seedShortcuts(page, { "task.new": "f8" });
    const dialog = await openShortcuts(page, flags);
    const row = rowFor(page, dialog, "New task");
    const shown = (await row.locator("[data-shortcut-recorder]").textContent())?.trim();
    const custom = await row.getByText("custom", { exact: true }).count();
    log(`[flags=${flags}] seeded f8 -> panel New task shows "${shown}" custom=${custom}`);
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/${TAG}-stale-panel-${flags || "off"}.png` });

    // Sidebar hint + F8 behavior in a normal window.
    await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
    await openVisualState(page, "chat-chatgpt-only", flags ? `flags=${flags}` : "");
    const kbd = await page.locator(".sidebar-kbd").allTextContents();
    const newTitle = await page.locator("[title^='New']").evaluateAll((els) => els.map((e) => e.getAttribute("title")));
    log(`[flags=${flags}] sidebar kbd=${JSON.stringify(kbd)} titles=${JSON.stringify(newTitle)}`);
    await page.screenshot({ path: `${SHOTS}/${TAG}-stale-sidebar-${flags || "off"}.png` });

    const snapshot = () => page.evaluate(() => {
      const main = document.querySelector("main");
      const current = document.querySelector('[aria-current="page"], [aria-selected="true"]');
      return `${location.search}|${current?.textContent?.slice(0, 60) ?? ""}|${(main?.innerText ?? "").slice(0, 200)}`;
    });
    await page.getByRole("searchbox", { name: "Search conversations" }).focus();
    await page.getByRole("searchbox", { name: "Search conversations" }).blur();
    await page.locator("body").focus();
    const s0 = await snapshot();
    await page.keyboard.press("F8");
    await page.waitForTimeout(600);
    const s1 = await snapshot();
    log(`[flags=${flags}] F8 changed view: ${s0 !== s1}`);
    await page.keyboard.press("Meta+n");
    await page.waitForTimeout(600);
    const s2 = await snapshot();
    log(`[flags=${flags}] Meta+N (positive control) changed view: ${s1 !== s2}`);
    await page.screenshot({ path: `${SHOTS}/${TAG}-stale-after-${flags || "off"}.png` });
  });
}

test("mod+F8 override on New task still applies", async ({ page }) => {
  await seedShortcuts(page, { "task.new": "mod+f8" });
  const dialog = await openShortcuts(page, "paneKeyboardNav");
  const row = rowFor(page, dialog, "New task");
  log(`seeded mod+f8 -> panel New task shows "${(await row.locator("[data-shortcut-recorder]").textContent())?.trim()}" custom=${await row.getByText("custom", { exact: true }).count()}`);
});

function tabindexSnapshot(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("[tabindex]")]
      .filter((el) => !el.closest(".xterm"))
      .map((el) => `${el.tagName.toLowerCase()}.${(el.getAttribute("class") ?? "").split(" ")[0]}[${el.getAttribute("aria-label") ?? ""}]=${el.getAttribute("tabindex")}`)
      .sort(),
  );
}

function markers(page: Page) {
  return page.evaluate(() => ({
    marked: [...document.querySelectorAll("[data-pane-region-tabindex]")].map((el) => (el.getAttribute("class") ?? "").split(" ")[0]),
    stack: document.querySelector(".conversation-mode-stack")?.getAttribute("tabindex") ?? null,
    regionsWithMinus1: [...document.querySelectorAll("[data-pane-region][tabindex='-1']")].map((el) => el.getAttribute("data-pane-region")),
  }));
}

async function toggleFlagFromPalette(page: Page) {
  await page.keyboard.press("Meta+k");
  const search = page.getByRole("combobox", { name: "Search commands" });
  await expect(search).toBeVisible();
  await search.fill("labs-pane-nav");
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
}

const STATES: Array<{ name: string; open: (page: Page, flags: string) => Promise<void>; start: (page: Page) => Promise<void> }> = [
  {
    name: "tabs",
    open: async (page, flags) => {
      await openVisualState(page, "workspace-tabs-dark", `flags=${flags}&sidebar=projects&ghostty=off`);
      await page.locator('main[data-workspace-tabs="ready"]').waitFor();
    },
    start: async (page) => {
      await page.locator('[role="treeitem"][tabindex="0"]').first().focus();
    },
  },
  {
    name: "chat",
    open: async (page, flags) => {
      await page.addInitScript(() => localStorage.setItem("halv.connectGateDismissed", "1"));
      await openVisualState(page, "chat-chatgpt-only", `flags=${flags}`);
    },
    start: async (page) => {
      await page.getByRole("searchbox", { name: "Search conversations" }).focus();
    },
  },
];

for (const state of STATES) {
  test(`tabindex cleanup when the flag turns off at runtime (${state.name})`, async ({ page }) => {
    const base = state.name === "tabs" ? "projectTree,workspaceTabs,shellTabs" : "";
    await state.open(page, base);
    const offBaseline = await tabindexSnapshot(page);

    await state.open(page, base ? `${base},paneKeyboardNav` : "paneKeyboardNav");
    const onBefore = await tabindexSnapshot(page);
    await state.start(page);
    const visited: string[] = [];
    for (let step = 0; step < 8; step++) {
      await page.keyboard.press("F6");
      await page.waitForTimeout(120);
      const info = await page.evaluate(() => {
        const a = document.activeElement as HTMLElement | null;
        const region = a?.closest<HTMLElement>("[data-pane-region]");
        return `${region?.dataset.paneRegion ?? "none"}:${region?.getAttribute("aria-label") ?? ""}${a === region ? " (region itself)" : ""}`;
      });
      visited.push(info);
    }
    const on = await markers(page);
    log(`[${state.name}] F6 visited ${JSON.stringify(visited)}`);
    log(`[${state.name}] flag on after F6 cycle: ${JSON.stringify(on)}`);

    // Put focus on a region container that got its tabindex from F6, if any,
    // then switch the flag off from the palette (review finding 2).
    await state.start(page);
    for (let step = 0; step < 8; step++) {
      const own = await page.evaluate(() => {
        const a = document.activeElement as HTMLElement | null;
        return Boolean(a?.hasAttribute("data-pane-region-tabindex") || (a?.matches("[data-pane-region]") && a.getAttribute("tabindex") === "-1"));
      });
      if (own) break;
      await page.keyboard.press("F6");
      await page.waitForTimeout(120);
    }
    const focusedBeforeOff = await page.evaluate(() => (document.activeElement?.getAttribute("class") ?? "").split(" ")[0]);
    await page.screenshot({ path: `${SHOTS}/${TAG}-tabindex-${state.name}-on.png` });
    // Toggle from the sidebar so ⌘K never lands in a terminal.
    await state.start(page);
    await toggleFlagFromPalette(page);
    await expect(page.locator("[data-pane-region]")).toHaveCount(0);
    const off = await markers(page);
    const offAfter = await tabindexSnapshot(page);
    const extra = offAfter.filter((x) => !offBaseline.includes(x));
    const missing = offBaseline.filter((x) => !offAfter.includes(x));
    log(`[${state.name}] focused container before off: ${focusedBeforeOff}`);
    log(`[${state.name}] after flag off: ${JSON.stringify(off)}; vs fresh flag-off page: extra=${JSON.stringify(extra)} missing=${JSON.stringify(missing)}`);
    log(`[${state.name}] flag-on page before F6 vs flag-off page: extra=${JSON.stringify(onBefore.filter((x) => !offBaseline.includes(x)))}`);
    await page.screenshot({ path: `${SHOTS}/${TAG}-tabindex-${state.name}-off.png` });

    // With the flag off, Tab still moves and F6 is not taken by the app.
    await page.keyboard.press("Tab");
    log(`[${state.name}] Tab after off -> ${await page.evaluate(() => document.activeElement?.tagName + "." + (document.activeElement?.getAttribute("class") ?? "").split(" ")[0])}`);

    // Flag back on: regions return and F6 works again.
    await state.start(page);
    await toggleFlagFromPalette(page);
    await expect.poll(() => page.locator("[data-pane-region]").count()).toBeGreaterThan(0);
    await state.start(page);
    await page.keyboard.press("F6");
    await page.waitForTimeout(150);
    log(`[${state.name}] flag back on, F6 -> ${await page.evaluate(() => document.activeElement?.closest("[data-pane-region]")?.getAttribute("data-pane-region") ?? "none")}`);
  });
}


function keyCanceled(page: Page, init: KeyboardEventInit) {
  return page.evaluate((init) => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    return !document.body.dispatchEvent(event);
  }, init);
}

for (const flags of ["paneKeyboardNav", ""]) {
  test(`stale f8 on New task: does the app take F8? flags=[${flags}]`, async ({ page }) => {
    await seedShortcuts(page, { "task.new": "f8" });
    await openVisualState(page, "chat-active", flags ? `flags=${flags}` : "");
    const view = () => page.evaluate(() => (document.querySelector("main")?.innerText ?? "").slice(0, 160).replace(/\s+/g, " "));
    const v0 = await view();
    const f8 = await keyCanceled(page, { key: "F8", code: "F8" });
    await page.waitForTimeout(500);
    const v1 = await view();
    log(`[chat-active flags=${flags}] synthetic F8 handled by app=${f8} view changed=${v0 !== v1}`);
    await page.screenshot({ path: `${SHOTS}/${TAG}-stale-f8-chat-active-${flags || "off"}.png` });
    const sf8 = await keyCanceled(page, { key: "F8", code: "F8", shiftKey: true });
    log(`[chat-active flags=${flags}] synthetic Shift+F8 handled by app=${sf8}`);
    const modN = await keyCanceled(page, { key: "n", code: "KeyN", metaKey: true });
    await page.waitForTimeout(500);
    const v2 = await view();
    log(`[chat-active flags=${flags}] synthetic Meta+N handled by app=${modN} view changed=${v1 !== v2}`);
    await page.screenshot({ path: `${SHOTS}/${TAG}-stale-metan-chat-active-${flags || "off"}.png` });
    // Real key presses too.
    await openVisualState(page, "chat-active", flags ? `flags=${flags}` : "");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    const r0 = await view();
    await page.keyboard.press("F8");
    await page.waitForTimeout(500);
    const r1 = await view();
    await page.keyboard.press("Meta+n");
    await page.waitForTimeout(500);
    const r2 = await view();
    log(`[chat-active flags=${flags}] real F8 view changed=${r0 !== r1}; real Meta+N view changed=${r1 !== r2}`);
  });
}

test("F8 recorded on Focus next region moves focus, F6 no longer does", async ({ page }) => {
  await seedShortcuts(page, { "workspace.focus_next_region": "f8" });
  await openVisualState(page, "workspace-tabs-dark", "flags=projectTree,workspaceTabs,shellTabs,paneKeyboardNav&sidebar=projects&ghostty=off");
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  await page.locator('[role="treeitem"][tabindex="0"]').first().focus();
  const region = () => page.evaluate(() => document.activeElement?.closest("[data-pane-region]")?.getAttribute("data-pane-region") ?? "none");
  await page.keyboard.press("F8");
  await page.waitForTimeout(200);
  const afterF8 = await region();
  await page.keyboard.press("F6");
  await page.waitForTimeout(200);
  log(`next region = f8: F8 -> ${afterF8}, then F6 -> ${await region()}`);
});
