import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
// Usage: node drive.mjs <pr|main|control>. APP: the checkout under test. OUT: results. BASE: its Vite server.
// The cases marked [guard] must fail on `control`, which is the PR without its isCurrent() checks.
const Q = resolve(process.env.OUT), W = resolve(process.env.APP), base = process.env.BASE;
mkdirSync(`${Q}/shots`, { recursive: true });
const side = process.argv[2];
const { chromium, expect } = createRequire(W + "/package.json")("@playwright/test");
const browser = await chromium.launch();
const judge = await browser.newPage();
const out = [], errors = [], snaps = {};
const OLD = "https://old.example/", NEW = "https://new.example/", BAD = "https://down.example/";
const ends = { finish: "finishes", fail: "fails" };
const soft = expect.configure({ timeout: 6000 });

/** Replaces the browser backend. A navigation ends only when the test says so. */
async function fakeBackend(page) {
  await page.evaluate(async () => {
    const { ipc } = await import("/src/ipc.ts");
    const color = (url) => (url.includes("old") ? "#b91c1c" : url.includes("new") ? "#15803d" : "#1d4ed8");
    const state = (url) => ({
      tabs: [{ id: "tab", title: url === "about:blank" ? "" : `Page ${url}`, url, active: true }],
      activeTabId: "tab", title: url === "about:blank" ? "" : `Page ${url}`, url,
      screenshotDataUrl: url === "about:blank" ? "" : `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="${color(url)}"/><text x="60" y="380" font-size="72" fill="#fff" font-family="monospace">${url}</text></svg>`)}`,
      viewportWidth: 1280, viewportHeight: 720,
    });
    const fb = (window.fb = { calls: [], pending: [], backend: "about:blank", holdState: false, states: [], polls: 0 });
    const hold = (key) => new Promise((ok, no) => { fb.calls.push(key); fb.pending.push({ key, ok, no }); });
    ipc.browser.uiState = () => { fb.polls++; return fb.holdState ? new Promise((ok) => fb.states.push(() => ok(state(fb.backend)))) : Promise.resolve(state(fb.backend)); };
    ipc.browser.uiNavigate = ({ url }) => hold(url);
    ipc.browser.uiHistory = ({ direction }) => hold(direction);
    ipc.browser.uiClick = () => hold("click");
    fb.settle = (key, how, url) => {
      const i = fb.pending.findIndex((p) => p.key === key);
      if (i < 0) throw new Error(`no pending ${key}`);
      const [p] = fb.pending.splice(i, 1);
      if (how === "finish") p.ok(state(url ?? key)); else p.no(new Error(`No answer from ${key}`));
    };
  });
}

async function open(mode, { theme = "dark", vp = { width: 1280, height: 800 }, holdState = false } = {}) {
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 1, colorScheme: theme, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text().slice(0, 200)}`));
  const t0 = new Date("2026-12-29T12:00:00Z").getTime();
  await page.clock.install({ time: t0 });
  const name = `workspace-tabs-${theme}`;
  await page.goto(`${base}/ux-audit.html?state=${name}&ghostty=off`);
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", name, { timeout: 60000 });
  // The pulse of the loading bar moves it to its own layer at random moments, which redraws the edge of the focus ring.
  await page.addStyleTag({ content: ".animate-pulse { animation: none !important; }" });
  await fakeBackend(page);
  if (holdState) await page.evaluate(() => { window.fb.holdState = true; });
  if (mode === "keep") await page.addScriptTag({ type: "module", url: "/tests/visual/qaPr479Probe.tsx" });
  const panel = page.getByRole("region", { name: "Shared browser" });
  const show = async () => {
    if (mode === "keep") await page.evaluate(() => window.qaRender(true));
    else { await page.evaluate(() => document.activeElement?.blur()); await page.keyboard.press("Control+Shift+KeyB"); }
    await soft(panel).toBeVisible();
  };
  const hide = async () => {
    if (mode === "keep") await page.evaluate(() => window.qaRender(false));
    else await panel.getByRole("button", { name: "×", exact: true }).click();
    await soft(panel).toHaveCount(0);
  };
  // The clock stops the poll of the panel, which would hide what a late navigation writes.
  await page.clock.pauseAt(t0 + 600_000);
  await show();
  const address = panel.getByRole("textbox", { name: "Browser address" });
  const go = panel.getByRole("button", { name: "Go", exact: true });
  const x = { ctx, page, panel, address, go, show, hide, mode, theme, vp,
    status: panel.getByRole("status"), alert: panel.getByRole("alert"), img: panel.locator("img"),
    calls: () => page.evaluate(() => window.fb.calls),
    settle: async (key, how = "finish", url) => { await page.evaluate(([k, h, u]) => window.fb.settle(k, h, u), [key, how, url]); await page.waitForTimeout(200); },
    go2: async (url) => { await soft(go).toBeEnabled(); await address.fill(url); await go.click(); await soft.poll(async () => (await x.calls()).at(-1)).toBe(url); },
    // The buttons are off during a navigation, so only the form itself can start a second one.
    force: async (url) => { const n = (await x.calls()).length; await address.fill(url); await address.evaluate((e) => e.form.requestSubmit()); await soft.poll(async () => (await x.calls()).length).toBe(n + 1); },
  };
  return x;
}
const look = (x) => x.panel.evaluate((p) => ({
  address: p.querySelector("input").value, loading: p.getAttribute("aria-busy"), status: p.querySelectorAll('[role="status"]').length,
  alert: [...p.querySelectorAll('[role="alert"]')].map((e) => e.innerText), image: p.querySelector("img")?.alt ?? null,
  off: [...p.querySelectorAll("button:disabled")].map((b) => b.getAttribute("aria-label") ?? b.textContent), text: p.innerText,
}));
async function shot(x, name) {
  await x.page.mouse.move(0, 0);
  await x.page.evaluate(() => Promise.all([...document.images].map((i) => i.decode().catch(() => {}))));
  snaps[name] = await look(x);
  return x.page.screenshot({ path: `${Q}/shots/${name}.png`, animations: "disabled" });
}
/** The late result must leave the text and every pixel as they were. A channel may round by 1 of 255. */
async function same(x, name, act) {
  const a = await shot(x, `${name}-before`), la = snaps[`${name}-before`];
  await act();
  const b = await shot(x, `${name}-after`), lb = snaps[`${name}-after`];
  expect(lb).toEqual(la);
  const d = await judge.evaluate(async (pngs) => {
    const [p, q] = await Promise.all(pngs.map(async (png) => {
      const i = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const c = new OffscreenCanvas(i.width, i.height).getContext("2d"); c.drawImage(i, 0, 0);
      return c.getImageData(0, 0, i.width, i.height);
    }));
    if (p.width !== q.width || p.height !== q.height) return { size: true };
    const found = []; let count = 0;
    for (let i = 0; i < p.data.length; i += 4) {
      const most = Math.max(...[0, 1, 2].map((k) => Math.abs(p.data[i + k] - q.data[i + k])));
      if (most > 1 && ++count <= 5) found.push([(i / 4) % p.width, Math.floor(i / 4 / p.width), most]);
    }
    return { count, found };
  }, [a.toString("base64"), b.toString("base64")]);
  if (d.size || d.count) throw new Error(`the text is the same but the pixels changed: ${JSON.stringify(d)}`);
}
async function step(name, opts, fn) {
  let x;
  try { x = await open(name.split(" ")[0], opts); const v = await fn(x); out.push({ name, ok: true, v }); console.log("PASS", name, v ?? ""); }
  catch (e) {
    const m = e.message.replace(/\u001b\[\d+m/g, "").split("\n").filter((l) => l.trim()).slice(0, 14).join(" | ").slice(0, 900);
    out.push({ name, ok: false, m }); console.log("FAIL", name, "::", m);
    await x?.page.screenshot({ path: `${Q}/shots/FAIL-${name.replace(/\W+/g, "-")}.png` }).catch(() => {});
  }
  await x?.ctx.close();
}
const loading = async (x, url) => {
  await soft(x.status).toHaveCount(1); await soft(x.go).toBeDisabled(); await soft(x.alert).toHaveCount(0);
  await soft(x.panel).toHaveAttribute("aria-busy", "true"); if (url) await soft(x.address).toHaveValue(url);
  const { off } = await look(x);
  for (const b of ["back", "forward", "reload", "New browser tab", "Go"]) if (!off.includes(b)) throw new Error(`${b} is on during a navigation`);
};
const shows = async (x, url) => {
  await soft(x.status).toHaveCount(0); await soft(x.alert).toHaveCount(0); await soft(x.go).toBeEnabled();
  await soft(x.address).toHaveValue(url); await soft(x.img).toHaveAttribute("alt", `Browser preview of Page ${url}`);
};
const failed = async (x, url, key = url) => {
  await soft(x.status).toHaveCount(0); await soft(x.go).toBeEnabled();
  await soft(x.alert).toHaveCount(1); await soft(x.alert).toContainText(`Could not load ${url}`); await soft(x.alert).toContainText(`No answer from ${key}`);
};
const blank = async (x) => {
  await soft(x.address).toHaveValue(""); await soft(x.status).toHaveCount(0); await soft(x.alert).toHaveCount(0);
  await soft(x.img).toHaveCount(0); await soft(x.panel).toContainText("No page loaded yet"); await soft(x.go).toBeEnabled();
};

{ const x = await open("app"); await x.ctx.close(); errors.length = 0; } // Vite compiles the page once before the cases.

// "app" is the panel inside the real workspace, where a close unmounts it. "keep" stays mounted with open=false.
for (const mode of ["app", "keep"]) {
  // 1. loads, ends, fails
  for (const [tag, opts] of [["dark", {}], ["light", { theme: "light" }], ["900", { vp: { width: 900, height: 640 } }]])
    await step(`${mode} 1 ${tag}: loads, ends, fails over a page, Retry`, opts, async (x) => {
      const n = `${mode}-1-${tag}`;
      await blank(x); await shot(x, `${n}-0-empty`);
      await x.go2(NEW); await loading(x, NEW); await shot(x, `${n}-1-loading`);
      await x.settle(NEW); await shows(x, NEW); await shot(x, `${n}-2-ended`);
      await x.go2(BAD); await loading(x, BAD); await soft(x.img).toHaveCount(1); await shot(x, `${n}-3-loading-over-page`);
      await x.settle(BAD, "fail"); await failed(x, BAD); await shot(x, `${n}-4-failed`);
      await x.alert.getByRole("button", { name: "Retry" }).click(); await loading(x); await shot(x, `${n}-5-retry`);
      await x.settle(BAD); await shows(x, BAD);
    });
  await step(`${mode} 1 first navigation fails`, {}, async (x) => {
    await x.go2(BAD); await x.settle(BAD, "fail"); await failed(x, BAD); await soft(x.img).toHaveCount(0); await shot(x, `${mode}-1-first-failed`);
  });
  await step(`${mode} 1 reload, back, forward and a click on the page`, {}, async (x) => {
    await x.go2(NEW); await x.settle(NEW);
    await x.panel.getByRole("button", { name: "reload" }).click(); await loading(x); await x.settle("reload", "finish", NEW); await shows(x, NEW);
    await x.panel.getByRole("button", { name: "back" }).click(); await loading(x); await x.settle("back", "fail"); await failed(x, NEW, "back"); await shot(x, `${mode}-1-back-failed`);
    await x.panel.getByRole("button", { name: "forward" }).click(); await loading(x); await x.settle("forward", "finish", BAD); await shows(x, BAD);
    await x.img.click(); await loading(x); await x.settle("click", "finish", NEW); await shows(x, NEW);
    return JSON.stringify(await x.calls());
  });
  // 2. two navigations in a row
  await step(`${mode} 2 the panel blocks a second navigation while one loads`, {}, async (x) => {
    await x.go2(OLD); await x.address.fill(NEW); await x.address.press("Enter"); await x.page.waitForTimeout(300);
    expect(await x.calls()).toEqual([OLD]); await loading(x, NEW);
    await x.settle(OLD); await shows(x, OLD);
  });
  for (const how of ["finish", "fail"]) {
    await step(`${mode} 2 [guard] first ${ends[how]} before the second ends`, {}, async (x) => {
      await x.go2(OLD); await x.force(NEW); await loading(x, NEW);
      await same(x, `${mode}-2-first-${how}-early`, () => x.settle(OLD, how));
      await loading(x, NEW); await x.settle(NEW); await shows(x, NEW);
    });
    await step(`${mode} 2 [guard] first ${ends[how]} after the second ended`, {}, async (x) => {
      await x.go2(OLD); await x.force(NEW); await x.settle(NEW); await shows(x, NEW);
      await same(x, `${mode}-2-first-${how}-late`, () => x.settle(OLD, how)); await shows(x, NEW);
    });
    await step(`${mode} 2 [guard] first ${ends[how]} after the second failed`, {}, async (x) => {
      await x.go2(OLD); await x.force(BAD); await x.settle(BAD, "fail"); await failed(x, BAD);
      await same(x, `${mode}-2-first-${how}-after-failure`, () => x.settle(OLD, how)); await failed(x, BAD);
    });
  }
  // 3. close and open again. In "app" a new panel mounts, so the control passes there too.
  const g = mode === "keep" ? "[guard] " : "";
  for (const how of ["finish", "fail"]) {
    await step(`${mode} 3 ${g}old ${ends[how]} after the reopen`, {}, async (x) => {
      await x.go2(OLD); await x.hide(); await x.show(); await blank(x);
      await same(x, `${mode}-3-reopened-old-${how}`, () => x.settle(OLD, how)); await blank(x);
    });
    await step(`${mode} 3 ${how === "fail" ? g : ""}old ${ends[how]} while closed`, {}, async (x) => {
      await x.go2(OLD); await x.hide(); await x.settle(OLD, how); await x.show(); await blank(x); await shot(x, `${mode}-3-closed-old-${how}`);
    });
    await step(`${mode} 3 ${g}old ${ends[how]} while a new one loads after the reopen`, {}, async (x) => {
      await x.go2(OLD); await x.hide(); await x.show(); await x.go2(NEW); await loading(x, NEW);
      await same(x, `${mode}-3-new-loading-old-${how}`, () => x.settle(OLD, how));
      await loading(x, NEW); await x.settle(NEW); await shows(x, NEW);
    });
    await step(`${mode} 3 ${g}old ${ends[how]} after the new one ended`, {}, async (x) => {
      await x.go2(OLD); await x.hide(); await x.show(); await x.go2(NEW); await x.settle(NEW); await shows(x, NEW);
      await same(x, `${mode}-3-new-ended-old-${how}`, () => x.settle(OLD, how)); await shows(x, NEW);
    });
  }
  await step(`${mode} 3 ${g}the poll works again after a late result`, {}, async (x) => {
    await x.go2(OLD); await x.hide(); await x.show(); await x.settle(OLD, "fail");
    const n = await x.page.evaluate(() => { window.fb.backend = "https://new.example/"; return window.fb.polls; });
    await x.address.evaluate((e) => e.blur()); await x.page.clock.runFor(2500);
    await soft.poll(() => x.page.evaluate(() => window.fb.polls)).toBeGreaterThan(n); await shows(x, NEW);
  });
}
// A user can start a second navigation without a forced submit here: the read from before the close turns the buttons on.
for (const how of ["finish", "fail"])
  await step(`keep 2 [guard] second navigation by the Go button, first ${ends[how]} late`, { holdState: true }, async (x) => {
    await x.hide(); await x.show(); await x.go2(OLD);
    await x.page.evaluate(() => { window.fb.holdState = false; window.fb.states.splice(0).forEach((f) => f()); });
    await x.go2(NEW); await loading(x, NEW);
    await same(x, `keep-2-button-first-${how}`, () => x.settle(OLD, how));
    await loading(x, NEW); await x.settle(NEW); await shows(x, NEW);
  });

const version = browser.version();
await browser.close();
writeFileSync(`${Q}/results.json`, JSON.stringify({ side, sha: process.env.SHA, browser: version, out, errors, snaps }, null, 1));
const bad = out.filter((r) => (side === "control" && r.name.includes("[guard]") ? r.ok : !r.ok));
console.log(`${side}: ${out.filter((r) => r.ok).length} pass, ${out.filter((r) => !r.ok).length} fail, ${bad.length} not as expected; chromium ${version}; page errors:`, [...new Set(errors)]);
if (side === "control") for (const r of bad) console.log("NOT AS EXPECTED", r.name);
process.exitCode = bad.length ? 1 : 0;
