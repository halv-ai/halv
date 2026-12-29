import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
// Usage: node drive.mjs <pr|main> [chromium]. APP: the checkout under test. OUT: results. BASE: its Vite server.
const Q = resolve(process.env.OUT), W = resolve(process.env.APP);
mkdirSync(`${Q}/shots`, { recursive: true });
const [side, engine = "chromium"] = process.argv.slice(2);
const pw = createRequire(W + "/package.json")("@playwright/test");
const { expect } = pw;
const base = process.env.BASE;
const browser = await pw[engine].launch();
const out = [], errors = [], loads = [];
const P = { mac: "MacIntel", win: "Win32", linux: "Linux x86_64" };
const T = 6000;
async function open(plat, { shortcuts, flags, vp = { width: 1200, height: 800 } } = {}) {
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 2, colorScheme: "dark", locale: "en-US", reducedMotion: "reduce" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${plat}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${plat} console: ${m.text().slice(0, 200)}`));
  await page.addInitScript((v) => Object.defineProperty(navigator, "platform", { get: () => v }), P[plat]);
  const q = new URLSearchParams({ state: "marketing-app-dark" });
  if (flags !== undefined) q.set("flags", flags);
  if (shortcuts) q.set("shortcuts", JSON.stringify(shortcuts));
  const url = `${base}/ux-audit.html?${q}`;
  await page.goto(url);
  // Only the page load is repeated, never a step of a case.
  for (let n = 1; ; n++) {
    try { await page.getByLabel("Workspace and application menu", { exact: true }).click({ timeout: 30000, trial: true }); break; }
    catch (e) { if (n === 3) throw e; loads.push(plat); console.log(`page load ${n} not ready, loading again`); await page.goto(url); }
  }
  const d = await panel(page);
  return { page, d, ctx };
}
async function panel(page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click({ timeout: 60000 });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const s = page.getByRole("dialog", { name: "Settings", exact: true });
  await s.getByRole("button", { name: /^Preferences/ }).click();
  await s.getByRole("button", { name: "Open keyboard shortcuts", exact: true }).click();
  const d = page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true });
  await expect(d).toBeVisible();
  return d;
}
const rec = (d, id) => d.locator(`[data-shortcut-recorder="${id}"]`);
const row = (d, id) => d.locator("div.rounded-lg").filter({ has: d.page().locator(`[data-shortcut-recorder="${id}"]`) });
const SB = "application.toggle_sidebar", TT = "workspace.toggle_terminal", F6 = "workspace.focus_next_region", SF6 = "workspace.focus_previous_region";
const alert = (d) => d.getByRole("alert");
const shot = (page, n) => page.screenshot({ path: `${Q}/shots/${side}-${engine}-${n}.png` });
async function check(name, fn) {
  try { const v = await fn(); out.push({ name, ok: true, v }); console.log("PASS", name, v ?? ""); }
  catch (e) { const m = e.message.replace(/\u001b\[\d+m/g, "").split("\n").filter(Boolean).slice(0, 6).join(" | "); out.push({ name, ok: false, m }); console.log("FAIL", name, "::", m); }
}
const txt = (l, s) => expect(l).toHaveText(s, { timeout: T });
async function step(name, fn) { let c; await check(name, async () => fn(async (...a) => (c = await open(...a)))); await c?.ctx.close(); }

// Save, then close and open the panel again: the bindings then come from the stored preferences.
async function save(page, d) {
  await d.getByRole("button", { name: "Save shortcuts" }).click();
  await expect(d.getByRole("button", { name: "Save shortcuts" })).toBeEnabled();
  await page.waitForTimeout(300); await expect(alert(d)).toHaveCount(0);
  notices.push(await d.getByRole("status").count());
  await d.getByRole("button", { name: "Close keyboard shortcuts" }).click(); await expect(d).toHaveCount(0);
  await page.keyboard.press("Escape"); await panel(page);
}
const notices = [];
await (await open("mac")).ctx.close(); // Vite compiles the page once before the cases.
errors.length = loads.length = 0;
// 1. macOS
for (const [key, label, cmd] of [["Meta+KeyD", "⌘D", "Split terminal right"], ["Meta+Shift+KeyD", "⌘⇧D", "Split terminal down"]])
  await step(`1 mac ${label} refused, recording goes on, free chord saved`, async (o) => {
    const { page, d } = await o("mac"); const r = rec(d, SB);
    const before = await r.innerText();
    await r.click(); await page.keyboard.press(key);
    await shot(page, `1-mac-${label === "⌘D" ? "cmd-d" : "cmd-shift-d"}`);
    await txt(alert(d), `${label} is already assigned to ${cmd}.`);
    await txt(r, "Press keys…");
    await expect(row(d, SB).getByText("custom", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Alt+Shift+KeyY");
    await txt(r, "⌥⇧Y"); await expect(alert(d)).toHaveCount(0);
    await save(page, d);
    if (label === "⌘D") await shot(page, "1-mac-free-saved");
    await txt(rec(d, SB), "⌥⇧Y"); await expect(row(d, SB).getByText("custom", { exact: true })).toHaveCount(1);
    return `was ${before}, now ⌥⇧Y after reopening`;
  });
await step("1b mac refused chord is not stored by Save", async (o) => {
  const { page, d } = await o("mac"); const r = rec(d, SB); const was = await r.innerText();
  await r.click(); await page.keyboard.press("Meta+KeyD"); await txt(alert(d), /already assigned/);
  await save(page, d); await txt(r, was);
  await expect(d.getByText("custom", { exact: true })).toHaveCount(0);
});
// 2. Shift+F10
for (const plat of Object.keys(P)) for (const id of [F6, SF6])
  await step(`2 ${plat} Shift+F10 refused on ${id}`, async (o) => {
    const { page, d } = await o(plat, { flags: "paneKeyboardNav" }); const r = rec(d, id);
    await r.click(); await page.keyboard.press("Shift+F10");
    if (id === F6) { await r.scrollIntoViewIfNeeded(); await shot(page, `2-${plat}-shift-f10`); }
    const lab = plat === "mac" ? "⇧F10" : "Shift+F10";
    await txt(alert(d), `${lab} is already assigned to Open sidebar item menu.`); await txt(r, "Press keys…");
    await page.keyboard.press("F7"); await txt(r, "F7"); await expect(alert(d)).toHaveCount(0);
  });
await step("2b mac Shift+F10 on a row without function keys keeps the old message", async (o) => {
  const { page, d } = await o("mac", { flags: "paneKeyboardNav" }); await rec(d, SB).click();
  await page.keyboard.press("Shift+F10"); await txt(alert(d), "Use Command/Ctrl or Alt with another key.");
});
// 3. Windows, Linux
for (const plat of ["win", "linux"]) {
  await step(`3 ${plat} Ctrl+Shift+D free and saved`, async (o) => {
    const { page, d } = await o(plat); const r = rec(d, SB);
    await r.click(); await page.keyboard.press("Control+Shift+KeyD");
    await txt(r, "Ctrl+Shift+D"); await expect(alert(d)).toHaveCount(0);
    await save(page, d); await txt(rec(d, SB), "Ctrl+Shift+D"); await shot(page, `3-${plat}-ctrl-shift-d`);
  });
  await step(`3 ${plat} Ctrl+D stays with the terminal`, async (o) => {
    const { page, d } = await o(plat); const r = rec(d, SB);
    await r.click(); await page.keyboard.press("Control+KeyD"); await shot(page, `3-${plat}-ctrl-d`);
    await txt(alert(d), "Ctrl+D stays with the terminal. Choose a different shortcut."); await txt(r, "Press keys…");
  });
}
// 4. saved before the PR
await step("4 mac saved ⌘D: another action saves, ⌘D is kept", async (o) => {
  const { page, d } = await o("mac", { shortcuts: { [SB]: "mod+d" } });
  await txt(rec(d, SB), "⌘D"); const r = rec(d, TT);
  await r.click(); await page.keyboard.press("Alt+Shift+KeyY"); await txt(r, "⌥⇧Y");
  await save(page, d); await txt(rec(d, SB), "⌘D"); await txt(r, "⌥⇧Y");
  await shot(page, "4-saved-cmd-d");
});
await step("4 mac saved ⌘D: Restore defaults, Save, reopen", async (o) => {
  const { page, d } = await o("mac", { shortcuts: { [SB]: "mod+d", [TT]: "mod+shift+d" } });
  await d.getByRole("button", { name: "Restore defaults" }).click(); await txt(rec(d, SB), "⌘B");
  await txt(d.getByRole("status"), "Defaults restored locally. Save to apply.");
  await save(page, d);
  const d2 = d; await txt(rec(d2, SB), "⌘B"); await txt(rec(d2, TT), "⌃`");
  await expect(d2.getByText("custom", { exact: true })).toHaveCount(0);
});
await step("4b mac saved ⌘D: Reset on the row, Save", async (o) => {
  const { page, d } = await o("mac", { shortcuts: { [SB]: "mod+d" } });
  await row(d, SB).getByRole("button", { name: "Reset", exact: true }).click(); await txt(rec(d, SB), "⌘B");
  await save(page, d); await txt(rec(d, SB), "⌘B");
});
// 5. Escape
await step("5 Esc ends the recording, keeps focus and the panel", async (o) => {
  const { page, d } = await o("mac"); const r = rec(d, SB); const was = await r.innerText();
  await r.click(); await page.keyboard.press("Meta+KeyD"); await txt(alert(d), /⌘D is already assigned/);
  await page.keyboard.press("Escape"); await txt(r, was); await expect(alert(d)).toHaveCount(0);
  await expect(d).toBeVisible(); await expect(r).toBeFocused({ timeout: T }); await shot(page, "5-after-esc");
  await page.keyboard.press("Enter"); await txt(r, "Press keys…");
  await page.keyboard.press("Escape"); await txt(r, was); await expect(d).toBeVisible();
  await page.keyboard.press("Escape"); await expect(d).toHaveCount(0);
  return "Enter records again from the same button; a later Esc closes the panel";
});
// 6. languages
for (const loc of ["pt-BR", "de"]) for (const vp of [{ width: 1200, height: 800 }, { width: 900, height: 640 }, { width: 600, height: 400 }])
  await step(`6 ${loc} ${vp.width}x${vp.height} warnings fit`, async (o) => {
    const { page, d: d0 } = await o("mac", { flags: "paneKeyboardNav", vp: { width: 1200, height: 800 } });
    await page.evaluate(async (l) => (await import("/src/i18n/runtime.tsx")).setActiveLocale(l), loc);
    await page.setViewportSize(vp);
    const d = page.getByRole("dialog").filter({ has: page.locator("#keyboard-shortcuts-title") });
    const res = [];
    for (const [id, key, n] of [[SB, "Meta+KeyD", "cmd-d"], [SB, "Meta+Shift+KeyD", "cmd-shift-d"], [F6, "Shift+F10", "shift-f10"]]) {
      await rec(d, id).click(); await page.keyboard.press(key); await alert(d).waitFor({ timeout: T });
      await shot(page, `6-${loc}-${vp.width}-${n}`);
      const m = await alert(d).evaluate((e) => {
        const b = e.getBoundingClientRect(), s = e.closest('[role="dialog"]').getBoundingClientRect(), f = e.parentElement;
        const rg = document.createRange(); rg.selectNodeContents(e); const t = rg.getBoundingClientRect();
        const over = [...f.querySelectorAll("button")].some((x) => { const c = x.getBoundingClientRect(); return t.left < c.right - .5 && t.right > c.left + .5 && t.top < c.bottom - .5 && t.bottom > c.top + .5; });
        return { text: e.textContent, clipped: e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1, outside: t.left < s.left || t.right > s.right + .5 || t.bottom > s.bottom + .5 || t.bottom > innerHeight, over, footer: f.scrollWidth > f.clientWidth + 1, w: Math.round(b.width), h: Math.round(b.height) };
      });
      res.push(m); await page.keyboard.press("Escape");
    }
    if (res.some((m) => m.clipped || m.outside || m.over || m.footer)) throw new Error(JSON.stringify(res));
    return JSON.stringify(res.map((m) => [m.text, `${m.w}x${m.h}`]));
  });
const version = browser.version();
await browser.close();
writeFileSync(`${Q}/results-${side}-${engine}.json`, JSON.stringify({ sha: process.env.SHA, browser: version, out, errors, loads }, null, 1));
console.log(`${side} ${engine}: ${out.filter((x) => x.ok).length} pass, ${out.filter((x) => !x.ok).length} fail; "saved" notice visible after Save: ${notices.join()}; page errors:`, [...new Set(errors)]);
if (loads.length) console.log("page loads repeated:", loads.join());
process.exitCode = out.some((x) => !x.ok) ? 1 : 0;
