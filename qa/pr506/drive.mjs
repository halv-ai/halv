import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
// Usage: node drive.mjs <head|base> <locale,...>. APP: the checkout under test. OUT: results. BASE: its Vite server.
// Every selector and expected text comes from the catalogs of the checkout under test.
const Q = resolve(process.env.OUT), W = resolve(process.env.APP);
mkdirSync(`${Q}/shots`, { recursive: true });
const side = process.argv[2], locales = process.argv[3].split(",");
const pw = createRequire(W + "/package.json")("@playwright/test");
const { expect } = pw;
const base = process.env.BASE, T = 6000;
const browser = await pw.chromium.launch();
const out = [], errors = [];
const P = { mac: "MacIntel", linux: "Linux x86_64" };
const cats = {};
const cat = (loc) => (cats[loc] ??= loc === "en" ? {} : JSON.parse(readFileSync(`${W}/src/i18n/catalogs/${loc}.json`, "utf8")));
const tr = (loc) => (key, v = {}) => (cat(loc)[key] ?? key).replace(/\{(\w+)\}/g, (m, k) => v[k] ?? m);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SB = "application.toggle_sidebar", F6 = "workspace.focus_next_region", SF6 = "workspace.focus_previous_region";
const WIDE = { width: 1280, height: 800 }, NARROW = { width: 760, height: 800 };

async function open(loc, { plat = "mac", shortcuts, vp = WIDE, stored = loc } = {}) {
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 2, colorScheme: "dark", locale: "en-US", reducedMotion: "reduce" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${loc}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${loc} console: ${m.text().slice(0, 200)}`));
  await page.addInitScript(([v, l]) => {
    Object.defineProperty(navigator, "platform", { get: () => v });
    localStorage.setItem("halv.language", l);
  }, [P[plat], stored]);
  const q = new URLSearchParams({ state: "marketing-app-dark", flags: "paneKeyboardNav" });
  if (shortcuts) q.set("shortcuts", JSON.stringify(shortcuts));
  const t = tr(stored);
  await page.goto(`${base}/ux-audit.html?${q}`);
  for (let n = 1; ; n++) {
    try { await page.getByLabel(t("Workspace and application menu"), { exact: true }).click({ timeout: 30000, trial: true }); break; }
    catch (e) { if (n === 3) throw e; console.log(`page load ${n} not ready (${stored}), loading again`); await page.goto(page.url()); }
  }
  return { page, ctx };
}
const dialog = (page) => page.getByRole("dialog").filter({ has: page.locator("#keyboard-shortcuts-title") });
async function settings(page, t) {
  await page.getByLabel(t("Workspace and application menu"), { exact: true }).click();
  await page.locator("details[open]").getByRole("button", { name: t("Settings"), exact: true }).click();
  const s = page.getByRole("dialog", { name: t("Settings"), exact: true });
  await s.getByRole("button", { name: new RegExp("^" + esc(t("Preferences"))) }).click();
  return s;
}
async function panel(page, t) {
  const s = await settings(page, t);
  await s.getByRole("button", { name: t("Open keyboard shortcuts"), exact: true }).click();
  const d = dialog(page); await expect(d).toBeVisible();
  return d;
}
const rec = (d, id) => d.locator(`[data-shortcut-recorder="${id}"]`);
const row = (d, id) => d.locator("div.rounded-lg").filter({ has: d.page().locator(`[data-shortcut-recorder="${id}"]`) });
const alert = (d) => d.getByRole("alert"), status = (d) => d.getByRole("status");
const btn = (l, name) => l.getByRole("button", { name, exact: true });
const txt = (l, s) => expect(l).toHaveText(s, { timeout: T });
const shot = (page, n) => page.screenshot({ path: `${Q}/shots/${side}-${n}.png` });
const closeAll = async (page, d, t) => { await btn(d, t("Close keyboard shortcuts")).click(); await expect(d).toHaveCount(0); await page.locator("#settings-close").click(); await expect(page.getByRole("dialog")).toHaveCount(0); };
async function check(name, fn) {
  try { const v = await fn(); out.push({ name, ok: true, v }); console.log("PASS", name, v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v)); }
  catch (e) { const m = e.message.replace(/\u001b\[\d+m/g, "").split("\n").filter(Boolean).slice(0, 8).join(" | "); out.push({ name, ok: false, m }); console.log("FAIL", name, "::", m); }
}
async function step(name, fn) { let c; await check(name, async () => fn(async (...a) => (c = await open(...a)))); await c?.ctx.close(); }
async function save(page, d, t) {
  // The panel resets when the stored shortcuts change, so the "saved" notice can go at once: watch for it.
  await d.evaluate((e) => { window.seen = new Set(); new MutationObserver(() => { for (const x of e.querySelectorAll('[role="status"], footer button:last-of-type')) window.seen.add(x.textContent); }).observe(e, { subtree: true, childList: true, characterData: true, attributes: true }); });
  await btn(d, t("Save shortcuts")).click(); await page.waitForTimeout(400);
  await expect(btn(d, t("Save shortcuts"))).toBeEnabled(); await expect(alert(d)).toHaveCount(0);
  const now = await status(d).count() ? await status(d).textContent() : "none";
  return `footer during the save: ${(await page.evaluate(() => [...window.seen])).join(" > ")}; notice after it: ${now}`;
}
const reopen = async (page, d, t) => { await closeAll(page, d, t); return panel(page, t); };

const readRows = (d) => d.locator("[data-shortcut-recorder]").evaluateAll((els) => els.map((e) => {
  const r = e.closest("div.rounded-lg"), p = r.querySelectorAll("p");
  return { id: e.dataset.shortcutRecorder, label: p[0].textContent, category: p[0].parentElement.querySelector("span").textContent, description: p[1].textContent, chord: e.textContent, unassign: r.querySelector("button:last-of-type").textContent };
}));
// Text that leaves its box or the panel, covers another text, or scrolls sideways. Wrapped buttons are only reported.
const fit = (d) => d.evaluate((root) => {
  const bad = [], wraps = new Set(), box = root.getBoundingClientRect(), items = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const s = n.textContent.trim(); if (!s) continue;
    const g = document.createRange(); g.selectNodeContents(n);
    const r = g.getBoundingClientRect(); if (!r.width) continue;
    const el = n.parentElement, zone = el.closest("div.rounded-lg, header, footer") ?? root;
    if (r.left < box.left - 0.5 || r.right > box.right + 0.5) bad.push(`outside the panel: ${s}`);
    const b = el.closest("button");
    if (b) {
      const c = b.getBoundingClientRect();
      if (r.left < c.left - 1 || r.right > c.right + 1 || r.top < c.top - 1 || r.bottom > c.bottom + 1) bad.push(`outside its button: ${s}`);
      if (new Set([...g.getClientRects()].map((q) => Math.round(q.top))).size > 1) wraps.add(s);
    }
    if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== "inline") bad.push(`wider than its box: ${s}`);
    if (el.closest("header, footer") && (r.top < box.top || r.bottom > box.bottom + 0.5 || r.bottom > innerHeight)) bad.push(`below the panel: ${s}`);
    items.push({ s, r, zone });
  }
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length && items[j].zone === items[i].zone; j++) {
    const a = items[i].r, b = items[j].r;
    if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) bad.push(`overlap: ${items[i].s} / ${items[j].s}`);
  }
  for (const e of [root, ...root.querySelectorAll(".overflow-y-auto, header, footer, div.rounded-lg")]) if (e.scrollWidth > e.clientWidth + 1) bad.push(`sideways overflow: ${e.className.slice(0, 40)}`);
  const f = root.querySelector("input"), cs = getComputedStyle(f), c = document.createElement("canvas").getContext("2d");
  c.font = cs.font; const pw = c.measureText(f.placeholder).width, room = f.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  if (pw > room) bad.push(`placeholder cut: ${f.placeholder}`);
  return { bad, wraps: [...wraps], texts: items.length };
});
async function fits(d, where) { const m = await fit(d); if (m.bad.length) throw new Error(`${where}: ${m.bad.join("; ")}`); return m; }
const press = (b) => b.split("+").map((k) => ({ mod: "Meta", ctrl: "Control", alt: "Alt", shift: "Shift", comma: "Comma", slash: "Slash", bracketleft: "BracketLeft", bracketright: "BracketRight", plus: "Equal", minus: "Minus", backquote: "Backquote", tab: "Tab", digit: "Digit1", arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft", arrowright: "ArrowRight" })[k] ?? (/^[a-z]$/.test(k) ? `Key${k.toUpperCase()}` : k.toUpperCase())).join("+");

// Reference: the same panel in English.
const en = {};
for (const plat of ["mac", "linux"]) { const o = await open("en", { plat }); en[plat] = await readRows(await panel(o.page, tr("en"))); await o.ctx.close(); }
console.log(`English panel: ${en.mac.length} rows on macOS, ${en.linux.length} on Linux`);
errors.length = 0;

// Each language has its own browser contexts, so up to three run at the same time.
const queue = [...locales];
await Promise.all([1, 2, 3].map(async () => { while (queue.length) await cases(queue.shift()); }));
async function cases(loc) {
  const t = tr(loc), n = (s) => `${loc} ${s}`;
  await step(n("1 whole panel: every text is the catalog text, none is English"), async (o) => {
    const { page } = await o(loc); await expect(page.locator("html")).toHaveAttribute("lang", loc);
    const d = await panel(page, t), rows = await readRows(d), wrong = [], english = new Set();
    expect(rows.map((r) => r.id)).toEqual(en.mac.map((r) => r.id));
    rows.forEach((r, i) => { for (const k of ["label", "category", "description", "unassign"]) {
      const e = en.mac[i][k]; if (r[k] !== t(e)) wrong.push(`${r.id}.${k}: ${r[k]}`);
      if (r[k] === e && e !== "Workspace") english.add(e);
    } if (r.chord !== en.mac[i].chord) wrong.push(`${r.id} chord ${r.chord}`); });
    const input = d.locator("input");
    for (const [l, k] of [[d.locator("h2"), "Keyboard shortcuts"], [d.locator("header p"), "Click a binding and press a new shortcut. Changes apply after saving."], [d.locator("header button"), "Close"], [btn(d, t("Search by keystroke")), "Search by keystroke"], [d.locator("footer button").nth(0), "Restore defaults"], [d.locator("footer button").nth(1), "Save shortcuts"]]) { await txt(l, t(k)); if (t(k) === k) english.add(k); }
    await expect(input).toHaveAttribute("placeholder", t("Search commands"));
    for (const k of ["Search commands", "Press keys…", "Saving…", "Reset", "custom", "Unassign", "Close keyboard shortcuts", "Keystroke search on", "Press a shortcut to find its command", "No shortcuts match this search.", "Keyboard shortcuts saved.", "Defaults restored locally. Save to apply.", "Use Command/Ctrl or Alt with another key.", "{binding} stays with the terminal. Choose a different shortcut.", "{binding} is already assigned to {command}.", "{binding} is assigned to {first} and {second}. Change one of them, then save."]) if ((cat(loc)[k] ?? k) === k) english.add(k);
    writeFileSync(`${Q}/rows-${side}-${loc}.json`, JSON.stringify(rows, null, 1));
    if (wrong.length || english.size) throw new Error(`${english.size} still English: ${[...english].join(" / ")}; not the catalog: ${wrong.join(" / ")}`);
    return `${rows.length} rows`;
  });
  for (const vp of [WIDE, NARROW]) await step(n(`1 whole panel fits at ${vp.width}`), async (o) => {
    const { page } = await o(loc, { vp }); const d = await panel(page, t);
    await shot(page, `${loc}-${vp.width}-1-panel`);
    const m = await fits(d, "normal height");
    await page.setViewportSize({ width: vp.width, height: 4400 }); await page.waitForTimeout(200);
    const b = await d.boundingBox();
    for (let y = 0, i = 1; y < b.height; y += 1100, i++) await page.screenshot({ path: `${Q}/shots/${side}-${loc}-${vp.width}-list-${i}.png`, clip: { x: b.x, y: b.y + y, width: b.width, height: Math.min(1100, b.height - y) } });
    await fits(d, "whole list");
    return `${m.texts} texts; buttons on two lines: ${m.wraps.join(", ") || "none"}`;
  });
  await step(n("2 recording: invalid key, reserved key, conflict with every command"), async (o) => {
    const { page } = await o(loc, { vp: NARROW }); const d = await panel(page, t); const r = rec(d, SB), was = await r.innerText();
    await r.click(); await txt(r, t("Press keys…")); await shot(page, `${loc}-760-2-recording`); await fits(d, "recording");
    await page.keyboard.press("KeyA"); await txt(alert(d), t("Use Command/Ctrl or Alt with another key.")); await fits(d, "invalid key");
    await page.keyboard.press("Control+KeyC"); await txt(alert(d), t("{binding} stays with the terminal. Choose a different shortcut.", { binding: "⌃C" }));
    await txt(r, t("Press keys…")); await fits(d, "reserved"); await shot(page, `${loc}-760-2-reserved`);
    await page.keyboard.press("Escape"); await txt(r, was); await expect(alert(d)).toHaveCount(0);
    const list = await page.evaluate(async ([sb, f6, sf6]) => {
      const s = await import("/src/shortcuts.ts"), defs = s.shortcutDefinitionsForFlags({ paneKeyboardNav: true });
      const all = [...defs.map((x) => s.defaultShortcut(x)), "mod+d", "mod+shift+d", "shift+f10"];
      return all.map((b) => {
        const on = b === "f6" ? sf6 : /f\d+$/.test(b) ? f6 : sb;
        const pressed = b.replace("digit", "1"), c = s.shortcutConflict(on, pressed, {}, undefined, defs);
        return { on, b, chord: s.formatShortcut(pressed), en: c && ({ "Open diff rail": "Open review tab", "Toggle diff rail": "Toggle review panel" }[c.label] ?? c.label), id: c?.id };
      });
    }, [SB, F6, SF6]);
    const seen = new Set(), bad = []; let longest = "";
    for (const c of list) {
      if (!c.id) continue; // its own chord
      const l = rec(d, c.on); await l.click(); await page.keyboard.press(press(c.b));
      const want = t("{binding} is already assigned to {command}.", { binding: c.chord, command: t(c.en) });
      try { await txt(alert(d), want); await txt(l, t("Press keys…")); const m = await fit(d); if (m.bad.length) bad.push(`${c.b}: ${m.bad.join()}`); } catch (e) { bad.push(`${c.b}: want "${want}", got "${await alert(d).textContent({ timeout: 500 }).catch(() => "nothing")}"`); }
      if (want.length > longest.length) { longest = want; await shot(page, `${loc}-760-2-conflict`); }
      seen.add(c.id); await page.keyboard.press("Escape"); await txt(l, /./);
    }
    if (bad.length) throw new Error(bad.join("; "));
    return `${seen.size} commands named; longest: ${longest}`;
  });
  await step(n("2 two saved commands on one chord: Save names both"), async (o) => {
    const { page } = await o(loc, { vp: NARROW, shortcuts: { [SB]: "mod+alt+arrowleft" } }); const d = await panel(page, t);
    await btn(d, t("Save shortcuts")).click();
    const want = t("{binding} is assigned to {first} and {second}. Change one of them, then save.", { binding: "⌘⌥←", first: t("Toggle sidebar"), second: t("Previous pinned conversation") });
    await txt(alert(d), want); await fits(d, "save conflict"); await shot(page, `${loc}-760-2-save-conflict`); return want;
  });
  await step(n("3 search by name, category, English name and keystroke; no result"), async (o) => {
    const { page } = await o(loc); const d = await panel(page, t), input = d.locator("input"), ids = async () => (await readRows(d)).map((r) => r.id), miss = [];
    for (const e of en.mac) { await input.fill(t(e.label)); if (!(await ids()).includes(e.id)) miss.push(t(e.label)); }
    if (miss.length) throw new Error(`not found by name: ${miss.join()}`);
    await input.fill(t("Toggle sidebar")); await shot(page, `${loc}-1280-3-by-name`); expect(await ids()).toContain(SB); const hits = (await ids()).length;
    await input.fill("toggle sidebar"); expect(await ids()).toEqual([SB]);
    await input.fill(t("Input")); expect(await ids()).toEqual(expect.arrayContaining(["input.dictation", "input.stash_draft"]));
    await input.fill("zzqq"); await txt(d.locator("p.text-center"), t("No shortcuts match this search.")); await shot(page, `${loc}-1280-3-none`);
    await btn(d, t("Search by keystroke")).click(); await expect(btn(d, t("Keystroke search on"))).toHaveAttribute("aria-pressed", "true");
    await expect(input).toHaveAttribute("placeholder", t("Press a shortcut to find its command")); await expect(input).toBeFocused(); await fits(d, "keystroke search");
    await page.setViewportSize(NARROW); await fits(d, "keystroke search 760"); await shot(page, `${loc}-760-3-keystroke`); await page.setViewportSize(WIDE);
    await page.keyboard.press("Meta+KeyG"); expect(await ids()).toEqual(["task.search"]); await shot(page, `${loc}-1280-3-by-keystroke`);
    await page.keyboard.press("Alt+Shift+KeyQ"); await txt(d.locator("p.text-center"), t("No shortcuts match this search."));
    await page.keyboard.press("Backspace"); expect((await ids()).length).toBe(en.mac.length);
    return `${hits} row(s) for ${t("Toggle sidebar")}`;
  });
  const wide = (page) => page.getByLabel(t("Collapse sidebar"), { exact: true }), thin = (page) => page.getByLabel(t("Expand sidebar"), { exact: true });
  // The app collapses the sidebar when the window gets narrower than 768 px: start the key checks from an expanded one.
  const expand = async (page) => { if (await thin(page).isVisible()) await thin(page).click(); await expect(wide(page), "sidebar expanded before the keys").toBeVisible(); };
  await step(n("4 save, reopen, the new shortcut works; Reset; Restore defaults"), async (o) => {
    const { page } = await o(loc); let d = await panel(page, t); await page.setViewportSize(NARROW);
    await rec(d, SB).click(); await page.keyboard.press("Alt+Shift+KeyY"); await txt(rec(d, SB), "⌥⇧Y");
    const chip = () => row(d, SB).getByText(t("custom"), { exact: true });
    await expect(chip()).toHaveCount(1); await fits(d, "customized row"); const saving = await save(page, d, t); await fits(d, "saved"); await shot(page, `${loc}-760-4-saved`);
    await page.setViewportSize(WIDE); d = await reopen(page, d, t); await txt(rec(d, SB), "⌥⇧Y"); await expect(chip()).toHaveCount(1);
    await row(d, SB).scrollIntoViewIfNeeded(); await shot(page, `${loc}-1280-4-reopened`);
    await closeAll(page, d, t); await expand(page);
    await page.keyboard.press("Meta+KeyB"); await page.waitForTimeout(400); await expect(wide(page), "old chord does nothing").toBeVisible(); // the old chord is free
    await page.keyboard.press("Alt+Shift+KeyY"); await expect(thin(page), "new chord collapses").toBeVisible({ timeout: T });
    await page.keyboard.press("Alt+Shift+KeyY"); await expect(wide(page), "new chord expands").toBeVisible({ timeout: T });
    d = await panel(page, t); await btn(row(d, SB), t("Reset")).click(); await txt(rec(d, SB), "⌘B"); await expect(chip()).toHaveCount(0);
    await btn(d, t("Restore defaults")).click(); await txt(status(d), t("Defaults restored locally. Save to apply.")); await fits(d, "restored"); await shot(page, `${loc}-1280-4-restored`);
    await save(page, d, t); d = await reopen(page, d, t); await txt(rec(d, SB), "⌘B"); await expect(d.getByText(t("custom"), { exact: true })).toHaveCount(0);
    await closeAll(page, d, t); await page.keyboard.press("Meta+KeyB"); await expect(thin(page), "default chord is back").toBeVisible({ timeout: T });
    return saving;
  });
  await step(n("4 Restore defaults brings back several changed rows"), async (o) => {
    const { page } = await o(loc, { shortcuts: { [SB]: "alt+shift+y", "task.new": "alt+shift+n" } }); let d = await panel(page, t);
    await txt(rec(d, SB), "⌥⇧Y"); await expect(d.getByText(t("custom"), { exact: true })).toHaveCount(2);
    await btn(d, t("Restore defaults")).click(); await txt(rec(d, SB), "⌘B"); await txt(rec(d, "task.new"), "⌘N");
    await save(page, d, t); d = await reopen(page, d, t); await txt(rec(d, "task.new"), "⌘N"); await expect(d.getByText(t("custom"), { exact: true })).toHaveCount(0);
  });
  await step(n("4 remove a shortcut, reopen: it stays removed and stops working"), async (o) => {
    const { page } = await o(loc); let d = await panel(page, t); await page.setViewportSize(NARROW);
    await btn(row(d, SB), t("Unassign")).click(); const shown = await rec(d, SB).innerText(); await fits(d, "unassigned"); await save(page, d, t);
    await page.setViewportSize(WIDE); d = await reopen(page, d, t); await txt(rec(d, SB), shown); await expect(row(d, SB).getByText(t("custom"), { exact: true })).toHaveCount(1);
    await row(d, SB).scrollIntoViewIfNeeded(); await shot(page, `${loc}-1280-4-unassigned`);
    await closeAll(page, d, t); await expand(page); await page.keyboard.press("Meta+KeyB"); await page.waitForTimeout(500); await expect(wide(page), "removed chord does nothing").toBeVisible();
    return `the button shows "${shown}"`;
  });
  await step(n("1 Linux panel: rows and reserved Ctrl+D"), async (o) => {
    const { page } = await o(loc, { plat: "linux", vp: NARROW }); const d = await panel(page, t), rows = await readRows(d);
    rows.forEach((r, i) => { expect(r.label).toBe(t(en.linux[i].label)); expect(r.description).toBe(t(en.linux[i].description)); });
    await fits(d, "linux"); await rec(d, SB).click(); await page.keyboard.press("Control+KeyD");
    await txt(alert(d), t("{binding} stays with the terminal. Choose a different shortcut.", { binding: "Ctrl+D" })); await shot(page, `${loc}-760-1-linux`);
    return `chords that are words: ${[...new Set(rows.map((r) => r.chord).filter((c) => /^[A-Z][a-z]+$/.test(c)))].join() || "none"}`;
  });
  await step(n("5 command palette: Input and Workspace"), async (o) => {
    const { page } = await o(loc, { vp: NARROW }); await page.getByLabel(t("Commands"), { exact: true }).click();
    const box = page.getByRole("combobox", { name: t("Search commands"), exact: true }); await expect(box).toBeVisible({ timeout: T });
    const all = await page.getByRole("option").evaluateAll((els) => els.map((e) => { const s = e.querySelectorAll("span span span"); const c = s[1].getBoundingClientRect(), nm = s[0].getBoundingClientRect(), b = e.getBoundingClientRect(); return { id: e.id.replace("halv-command-option-", ""), name: s[0].textContent, chip: s[1].textContent, bad: c.right > b.right || nm.right > c.left + 0.5 || c.height > 30 || s[0].scrollWidth > s[0].clientWidth + 1 }; }));
    const input = all.filter((a) => ["input.dictation", "input.stash"].includes(a.id)), ws = all.filter((a) => a.chip === t("Workspace"));
    expect(input.map((a) => a.chip)).toEqual(input.map(() => t("Input"))); expect(input.length).toBe(2); expect(ws.length).toBeGreaterThan(3);
    await page.getByRole("option").filter({ hasText: t("Input") }).first().scrollIntoViewIfNeeded(); await shot(page, `${loc}-760-5-palette`);
    await box.fill(t("Input")); await page.waitForTimeout(200); await shot(page, `${loc}-760-5-palette-input`);
    const bad = all.filter((a) => a.bad); if (bad.length) throw new Error(`cut: ${JSON.stringify(bad)}`);
    return { input, workspace: ws.length };
  });
  await step(n("5 header menu heading Workspace"), async (o) => {
    const { page } = await o(loc); await page.getByLabel(t("Workspace and application menu"), { exact: true }).click();
    const h = page.locator("details[open] div.uppercase").first(); const s = await h.textContent(); await shot(page, `${loc}-1280-5-menu`); expect(s).toBe(t("Workspace"));
    expect(await h.evaluate((e) => e.scrollWidth <= e.clientWidth && e.getBoundingClientRect().height < 40)).toBe(true); return s;
  });
  await step(n("6 language chosen in Settings changes the open panel texts"), async (o) => {
    const { page } = await o(loc, { stored: "en" }); const s = await settings(page, tr("en"));
    await s.locator("#settings-language").selectOption(loc); await expect(page.locator("html")).toHaveAttribute("lang", loc);
    await page.getByRole("button", { name: t("Open keyboard shortcuts"), exact: true }).click(); await txt(dialog(page).locator("h2"), t("Keyboard shortcuts"));
    expect((await readRows(dialog(page))).map((r) => r.label)).toEqual(en.mac.map((r) => t(r.label)));
  });
}
const version = browser.version(); await browser.close();
writeFileSync(`${Q}/results-${side}-${locales[0]}.json`, JSON.stringify({ sha: process.env.SHA, browser: version, out, errors }, null, 1));
console.log(`${side} ${locales}: ${out.filter((x) => x.ok).length} pass, ${out.filter((x) => !x.ok).length} fail; Chromium ${version}; page errors:`, [...new Set(errors)]);
process.exitCode = out.some((x) => !x.ok) ? 1 : 0;
