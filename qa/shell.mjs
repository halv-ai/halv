// Drives the real Halv app on Windows through the WebView2 debugging port:
// a shell goes on after an ended agent, and the window changes its size.
// The size changes are changes of the real window (win.exe), not emulated ones.
// Usage: node shell.mjs <folder of the app> [case ...]
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const [build, ...only] = process.argv.slice(2);
const root = process.cwd(), out = path.join(root, "out", build), bin = path.join(root, "bin"), home = os.homedir();
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), t0 = Date.now();
const say = (...a) => { const l = `QA +${((Date.now() - t0) / 1000).toFixed(1)}s ${a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ")}`; console.log(l); fs.appendFileSync(path.join(out, "driver.log"), l + "\n"); };
const repo = path.join(root, "alpha");
fs.mkdirSync(repo, { recursive: true }); fs.writeFileSync(path.join(repo, "README.md"), "# alpha\n");
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
git("init", "-q", "-b", "main"); git("add", "."); git("-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "init");
fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "qa@halv-qa.invalid", organizationUuid: "00000000-0000-4000-8000-000000000000", organizationName: "Halv QA fixture" } }));
/** What the agent program logged: its starts and each byte it read. */
const agent = () => { try { return fs.readFileSync(path.join(bin, "agent.log"), "utf8").trim().split("\n").map((l) => { const [at, pid, ...s] = l.split("\t"); return { at: +at, pid, s: s.join("\t") }; }); } catch { return []; } };
const starts = (from) => agent().slice(from).filter((e) => e.s.startsWith("start"));
const keys = (from) => agent().slice(from).filter((e) => e.s.startsWith("keys ")).map((e) => JSON.parse(e.s.slice(5).replace(/\\u\{([0-9a-f]+)\}/g, (_, h) => "\\u" + h.padStart(4, "0")).replace(/\\0/g, "\\u0000").replace(/\\'/g, "'"))).join("");

let app, browser, page, n = 0;
const sent = [];
async function launch() {
  const log = fs.openSync(path.join(out, "app.log"), "a");
  app = spawn(path.join(root, build, "halv.exe"), [], { cwd: root, stdio: ["ignore", log, log], env: { ...process.env, HOME: home, PATH: bin + ";" + process.env.PATH, RUST_BACKTRACE: "1" } });
  const mine = app; mine.on("exit", (c, s) => { mine.gone = true; say("app exit", c, s); });
  browser = page = undefined;
  for (let i = 0; i < 120 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP("http://127.0.0.1:9222").catch(() => null); }
  if (!browser) throw new Error("GAP no debugging port");
  for (let i = 0; i < 60 && !page; i++) { page = browser.contexts()[0]?.pages().find((p) => /tauri|localhost/.test(p.url()) && !p.url().includes("tray")); if (!page) await sleep(500); }
  // The app's own writes to a terminal, to tell a typed key from an answer of the pane.
  page.on("request", (r) => { const m = r.url().match(/ipc\.localhost\/(terminal_(?:write|resize|continue_shell)|agent_terminal_create|terminal_open)$/); if (m) sent.push({ at: Date.now(), cmd: m[1], body: (r.postData() ?? "").slice(0, 300) }); });
  page.on("console", (m) => fs.appendFileSync(path.join(out, "console.log"), `${m.type()} ${m.text().slice(0, 500)}\n`));
  await page.waitForFunction(() => document.body?.innerText.trim().length > 0, null, { timeout: 60000 });
}
const shot = async (label) => { try { await page.screenshot({ path: path.join(out, `${String(++n).padStart(2, "0")}-${label}.png`), timeout: 10000 }); } catch (e) { say("shot failed", label, String(e).slice(0, 120)); } };
const invoke = (cmd, args = {}) => page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
async function dump(label) {
  await shot(label);
  const d = await page.evaluate(() => ({ text: document.body.innerText.slice(0, 4000), ctl: [...document.querySelectorAll("button,textarea,input,a,[role]")].filter((e) => e.offsetParent).map((e) => [e.tagName, e.getAttribute("role"), e.getAttribute("aria-label") || (e.innerText || "").slice(0, 60), e.getAttribute("data-tree-key")]) }));
  fs.writeFileSync(path.join(out, `dump-${label}.json`), JSON.stringify(d, null, 1));
}
const list = () => invoke("terminal_list");
const SAME = 800, LARGER = 1030, SMALLER = 640;
/** Moves the real window of the app, as the user does. */
const win = (...a) => { const [cmd, ...rest] = a; const r = execFileSync(path.join(bin, "win.exe"), [cmd, String(app.pid), ...rest.map(String)], { encoding: "utf8" }).trim(); say("win", cmd, rest, r); return r; };
const drag = (...a) => new Promise((ok, no) => { const p = spawn(path.join(bin, "win.exe"), ["drag", String(app.pid), ...a.map(String)], { stdio: "ignore" }); p.on("exit", (c) => c ? no(new Error("GAP drag " + c)) : ok()); });
const pane = (id) => page.locator(`.terminal-pane[data-terminal-session-id="${id}"]`).first();
const shows = (id) => pane(id).isVisible().catch(() => false);
/** The rows that the pane draws now. */
const screen = (id) => page.evaluate((id) => [...document.querySelectorAll(`.terminal-pane[data-terminal-session-id="${id}"] .xterm-rows > div`)].map((e) => e.textContent.replace(/\u00a0/g, " ").trimEnd()), id);
const raw = async (id) => (await invoke("terminal_attach", { sessionId: id })).scrollback;
const until = async (f, ms) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v || Date.now() > end) return v; await sleep(100); } };
const type = async (id, text) => { await pane(id).locator(".xterm-screen").click({ timeout: 6000 }); await page.keyboard.type(text, { delay: 25 }); await page.keyboard.press("Enter"); await sleep(1500); };
async function reload() { await page.reload(); await page.waitForSelector(".project-tree-root", { timeout: 30000 }); await sleep(3500); }
async function closeAll() { for (const s of await list().catch(() => [])) { await invoke("terminal_close", { sessionId: s.id }).catch(() => {}); await sleep(300); await invoke("terminal_forget", { sessionId: s.id }).catch(() => {}); } await sleep(500);
  const { rows = [] } = await invoke("workspace_tabs_snapshot").catch(() => ({}));
  if (rows.length) await invoke("workspace_tabs_apply", { ops: rows.map(({ key }) => ({ type: "deleteTab", key })) });
  win("size", 1180, SAME); await sleep(500); await reload(); }
async function newTab(item) {
  const before = new Set((await list()).map((s) => s.id));
  await page.getByRole("button", { name: "New tab", exact: true }).first().click({ timeout: 8000 });
  await page.getByRole("menuitem").filter({ hasText: item }).first().click({ timeout: 8000 });
  const id = await until(async () => (await list()).find((s) => !before.has(s.id))?.id, 10000);
  if (!id) throw new Error("GAP no terminal from the New tab menu");
  return id;
}

let project, created = 0;
async function conversation(title) {
  const model = "claude-sonnet-4-5";
  const c = await invoke("storage_set_conversation_goal", { conversationId: null, goal: null, model, projectId: project.id, workspaceId: null });
  await invoke("storage_set_conversation_mode", { conversationId: c.id, mode: "agent" });
  await invoke("storage_set_conversation_agent_backend", { conversationId: c.id, agentBackend: "claude_session", agentSessionModel: model });
  await invoke("storage_set_conversation_title", { conversationId: c.id, title });
  const now = Date.now();
  await invoke("workspace_tabs_apply", { ops: [{ type: "insertTab", row: { key: `conversation:${c.id}`, conversationId: c.id, shellWorkspaceId: null, customTitle: null, defaultTitle: null, position: created++, createdAt: now, activatedAt: now } }] });
  return c.id;
}
const openConversation = (title) => page.locator(".workspace-tab:visible").filter({ hasText: title }).first().click({ position: { x: 40, y: 10 }, timeout: 8000 });

const results = [];
/** The app's warnings of a refused console size. */
const resizeWarnings = () => ["app.log", "console.log"].flatMap((f) => { try { return fs.readFileSync(path.join(out, f), "utf8").split("\n").filter((l) => /failed to resize/i.test(l)).map((l) => l.slice(0, 300)); } catch { return []; } });
async function run(name, f) {
  const problems = [], row = {}, bad = (p) => problems.push(p), mark = sent.length, warned = resizeWarnings().length, at = Date.now();
  try { await f({ row, bad, name }); } catch (e) { bad((String(e.message ?? e).match(/^(GAP|BLOCKED)/) ? "" : "GAP ") + String(e.message ?? e).slice(0, 400)); await dump(`${name}-gap`).catch(() => {}); }
  row.resizeWarnings = resizeWarnings().slice(warned); if (row.resizeWarnings.length) say("resize warnings", name, row.resizeWarnings);
  row.sent = sent.slice(mark).map((x) => ({ ...x, at: x.at - at })); row.agent = agent().filter((e) => e.at >= at).map((e) => ({ ...e, at: e.at - at }));
  fs.writeFileSync(path.join(out, `case-${name}.json`), JSON.stringify({ name, problems, ...row }, null, 1));
  results.push({ name, problems }); say(problems.length ? "FAIL" : "PASS", name, problems, JSON.stringify({ ...row, sent: undefined, agent: undefined }).slice(0, 1500));
  await closeAll().catch(() => {});
}
/** The live agent shows its text, takes typed text, and reads no other byte. */
async function useAgent(id, from, text, { row, bad, name }) {
  const early = keys(from); if (early) bad("the agent read before any typing: " + JSON.stringify(early));
  const drawn = await screen(id); if (!drawn.some((l) => l.includes("QA-AGENT-READY"))) bad("the pane does not show the agent's text: " + JSON.stringify(drawn.filter(Boolean)));
  await type(id, text); await shot(`${name}-typed`);
  const got = keys(from); row.agentRead = got; if (got !== text + "\r") bad(`the agent read ${JSON.stringify(got)}`);
  row.screen = (await screen(id)).filter(Boolean); if (!row.screen.includes(`GOT LINE "${text}"`)) bad("the pane does not show the agent's answer");
}
/** cmd.exe shows its prompt, and the first typed command runs with nothing before it. */
async function useShell(id, tag, { row, bad, name }) {
  const drawn = await screen(id); row.before = drawn.filter(Boolean);
  if (!/^[A-Z]:\\[^>]*>$/.test(row.before.at(-1) ?? "")) bad("the last row before typing is not an empty prompt: " + JSON.stringify(row.before.at(-1)));
  await type(id, `echo ${tag}%OS%`); await shot(`${name}-typed`);
  row.screen = (await screen(id)).filter(Boolean);
  if (!row.screen.some((l) => l.endsWith(`>echo ${tag}%OS%`))) bad("the prompt row is not the typed command");
  if (!row.screen.includes(`${tag}Windows_NT`)) bad("the command gave no answer");
}
const agentStarted = async (from, c) => { const s = await until(() => starts(from)[0], 8000); if (!s) { c.bad("the agent did not start"); return false; } return true; };

async function main() {
  await launch();
  await page.evaluate(() => { for (const [k, v] of Object.entries({ "halv.connectGateDismissed": "1", "halv.welcomeSeen": "1", "halv.consentBannerShown": "1", "halv.cloudInfoSeen": "1", "halv.importSessions.offered.v1": "1", "halv.guidedFirstTask": "dismissed", "halv.agent-terminal-app": "built-in" })) localStorage.setItem(k, v); });
  win("size", 1180, SAME); await sleep(800);
  project = await invoke("project_add_local", { path: repo });
  await invoke("preferences_set_headroom_enabled", { headroomEnabled: false }).catch(() => {});
  await reload(); await dump("ready"); say("lanes", JSON.stringify(await invoke("agent_session_lane_options")).slice(0, 400));

  say("window", win("state"));
  const size = async (h, w = 1180) => { win("size", w, h); await sleep(2000); };
  const line = async (text) => { await page.keyboard.type(text, { delay: 10 }); await page.keyboard.press("Enter"); await sleep(400); };
  const sessionOf = async (id) => (await list()).find((s) => s.id === id);
  const MARKER = /^\[Claude Code exited \d · shell\]$/;
  /** The whole buffer of a pane, from the scrolled screens, without repeated rows. */
  async function buffer(id, label) {
    await pane(id).locator(".xterm-screen").hover();
    for (let k = 0; k < 6; k++) await page.mouse.wheel(0, 2000);
    await sleep(300);
    let last = await screen(id), all = [...last], gaps = 0;
    for (let k = 0, same = 0; k < 120 && same < 3; k++) {
      await page.mouse.wheel(0, -120); await sleep(110); const now = await screen(id);
      if (JSON.stringify(now) === JSON.stringify(last)) { same++; continue; } same = 0;
      let up = 1; while (up < now.length && !now.slice(up).every((l, x) => l === last[x])) up++;
      if (up >= now.length) gaps++;
      all = [...now.slice(0, up), ...all]; last = now;
    }
    if (label) await shot(label);
    for (let k = 0; k < 6; k++) await page.mouse.wheel(0, 2000);
    await sleep(200);
    return { all, gaps };
  }
  /** Each wanted text is there once, and in this order. */
  async function history(id, wanted, c, label) {
    const { all, gaps } = await buffer(id, `${c.name}-${label}-top`); (c.row.history ??= {})[label] = all; if (gaps) c.row.gaps = gaps;
    const text = all.join("\n"), flat = all.join("");
    const at = (w) => { const find = (t) => { const r = []; for (let p = t.indexOf(w); p >= 0; p = t.indexOf(w, p + 1)) r.push(p); return r; }; const r = find(flat); return r; };
    const lost = [], twice = [], order = []; let prev = -1;
    for (const w of wanted) { const p = at(w); if (!p.length) { lost.push(w); continue; } if (p.length > 1) twice.push(`${w} x${p.length}`); if (p[0] < prev) order.push(w); prev = p[0]; }
    if (lost.length) c.bad(`${label}: lost from the history: ${lost.join(", ")}`);
    if (twice.length) c.bad(`${label}: repeated in the history: ${twice.join(", ")}`);
    if (order.length) c.bad(`${label}: out of order: ${order.join(", ")}`);
    void text;
  }
  /** The console has the grid of its pane. */
  async function grid(id, c, label) {
    const s = await sessionOf(id), rows = (await screen(id)).length; (c.row.grid ??= {})[label] = [s?.rows, rows];
    if (s?.rows !== rows) c.bad(`${label}: the console has ${s?.rows} rows and the pane ${rows}`);
  }
  const firstRow = async (id, c) => { const d = await screen(id); c.row.start = d.filter(Boolean); if (!MARKER.test(d[0] ?? "")) c.bad("the first row of the pane is not the exited line: " + JSON.stringify(d[0])); };
  const command = async (id, tag) => { await pane(id).locator(".xterm-screen").click(); await line(`echo ${tag}%OS%`); await sleep(500); };
  const splitRight = async (id) => {
    const before = new Set((await list()).map((s) => s.id));
    await pane(id).locator('summary[aria-label="Split terminal right"]').click({ timeout: 6000 });
    await pane(id).getByRole("menuitem").filter({ hasText: /^Terminal/ }).first().click({ timeout: 6000 });
    const other = await until(async () => (await list()).find((s) => !before.has(s.id))?.id, 10000);
    if (!other || !await until(() => shows(other), 6000)) throw new Error("GAP no second pane"); await sleep(2000); return other;
  };
  const toTab = async (k) => { await page.locator(".workspace-tab:visible").nth(k).click({ position: { x: 40, y: 10 }, timeout: 6000 }); await sleep(2500); };
  /** What the shell shows and holds now, and that its next command works. */
  async function check(id, c, label, wanted) {
    await shot(`${c.name}-${label}`); await grid(id, c, label);
    const tag = `Z${label.replace(/[^a-z]/gi, "")}`; await command(id, tag);
    const now = (await screen(id)).filter(Boolean); if (!now.includes(`${tag}Windows_NT`)) c.bad(`${label}: the command gave no answer`);
    wanted.push(`${tag}Windows_NT`); await history(id, wanted, c, label);
  }
  /** An agent ends, the real window changes, and a shell goes on in its pane. */
  const goesOn = (o) => async (c) => {
    const from = agent().length, id = await newTab("Claude"); if (!await until(() => starts(from)[0], 8000)) return c.bad("BLOCKED the agent did not start");
    await until(() => shows(id), 5000); await sleep(1500);
    if (o.narrow) await splitRight(id);
    await pane(id).locator(".xterm-screen").click();
    const wanted = ["QA-AGENT-READY"];
    if (o.long) { await line(`${o.plain ? "lines" : "burst"} ${o.long}`); await sleep(2500); for (let k = 1; k <= o.long; k++) wanted.push(`answer ${k} of ${o.long}.`); if (!o.plain) wanted.push("W" + "0123456789".repeat(14) + "E");
      // What the agent's own pane lost before its end is not about the shell.
      const { all } = await buffer(id), flat = all.join(""), gone = wanted.filter((w) => !flat.includes(w)); c.row.lostBeforeTheEnd = gone; if (gone.length) say("lost before the end", c.name, gone.length);
      await pane(id).locator(".xterm-screen").click(); }
    else for (let k = 1; k <= 10; k++) { await line(`line${k}`); wanted.push(`GOT LINE "line${k}"`); }
    const agentPane = await screen(id); c.row.agentPaneRows = agentPane.length; c.row.agentPaneCols = (await sessionOf(id)).cols;
    let other; if (o.hidden) { other = await newTab("New Terminal"); await until(() => shows(other), 5000); await sleep(1500); if (await shows(id)) c.bad("GAP the agent pane still shows"); }
    if (o.beforeEnd) await size(...[o.beforeEnd].flat());
    let moving;
    if (o.dragAtEnd) moving = drag(1180, ...o.dragAtEnd);
    if (o.hidden) await invoke("terminal_write", { sessionId: id, data: o.end + "\r" }); else { await page.keyboard.type(o.end); await page.keyboard.press("Enter"); }
    if (o.atEnd) win("size", 1180, o.atEnd);
    await moving; await sleep(3000); if (!o.hidden) await shot(`${c.name}-ended`);
    if (o.afterEnd) { await size(...[o.afterEnd].flat()); if (!o.hidden) await shot(`${c.name}-resized`); }
    const next = async () => (await list()).find((s) => s.continuedFrom === id);
    let shell = await next(); c.row.automatic = Boolean(shell); if (c.row.automatic !== (o.end === "quit")) c.bad("GAP automatic is " + c.row.automatic);
    if (o.hidden) await toTab(0);
    if (!shell) {
      const button = pane(id).getByRole("button", { name: "Open shell here", exact: true });
      if (o.dragAtOpen) { moving = drag(1180, ...o.dragAtOpen); await sleep(o.dragLead ?? 150); }
      await button.click({ timeout: 6000 }); shell = await until(next, 8000); await moving;
    }
    if (!shell) throw new Error("GAP no shell after the agent");
    if (!await until(() => shows(shell.id), 6000)) throw new Error("GAP no pane for the shell");
    await sleep(3500); await shot(`${c.name}-shell`); await firstRow(shell.id, c); await grid(shell.id, c, "shell");
    await useShell(shell.id, "ON", c); wanted.push("[Claude Code exited ", "Microsoft Windows", "ONWindows_NT");
    await history(shell.id, wanted, c, "shell");
    if (o.long) c.row.prelude = (await invoke("terminal_attach", { sessionId: shell.id })).prelude;
    if (o.then) await o.then(shell.id, c, wanted);
  };
  /** A message starts the agent, which exits 0 after `ms` without any text. */
  const silent = (ms, atEnd) => async (c) => {
    const title = `Case ${c.name}.`, text = "write the report"; await conversation(title);
    await reload(); await openConversation(title); await sleep(2000);
    const box = page.locator('textarea[aria-label="Message"]:visible').first(), from = agent().length;
    fs.writeFileSync(path.join(bin, "silent.txt"), String(ms));
    try {
      await box.click({ timeout: 10000 }); await page.keyboard.type(text); await page.keyboard.press("Enter");
      if (atEnd) { await until(() => starts(from)[0], 12000); win("size", 1180, atEnd); }
      if (!await until(() => agent().slice(from).some((e) => e.s === "exit 0 without text"), 12000 + ms)) return c.bad("BLOCKED the agent did not start");
      const shell = await until(async () => (await list()).find((s) => s.continuedFrom), 10000);
      if (!shell) throw new Error("GAP no shell after the agent");
      if (!await until(() => shows(shell.id), 6000)) throw new Error("GAP no pane for the shell");
      await sleep(3500); await shot(`${c.name}-shell`); await firstRow(shell.id, c); await grid(shell.id, c, "shell");
      await useShell(shell.id, "ON", c); await history(shell.id, ["[Claude Code exited ", "Microsoft Windows", "ONWindows_NT"], c, "shell");
    } finally { fs.rmSync(path.join(bin, "silent.txt"), { force: true }); }
  };
  const afterReady = async (id, c, w) => { await size(LARGER); await check(id, c, "larger", w); await size(SMALLER); await check(id, c, "smaller", w); await size(SAME); await check(id, c, "back", w); };
  const cases = {
    // 1. Exit 0 and exit 1; same, larger and smaller window before the shell opens.
    "button-same": goesOn({ end: "fail" }),
    "button-larger": goesOn({ end: "fail", afterEnd: LARGER }),
    "button-smaller": goesOn({ end: "fail", afterEnd: SMALLER }),
    "button-larger-wider": goesOn({ end: "fail", afterEnd: [LARGER, 1700] }),
    "automatic-same": goesOn({ end: "quit" }),
    "automatic-larger-at-exit": goesOn({ end: "quit", atEnd: LARGER }),
    "automatic-smaller-at-exit": goesOn({ end: "quit", atEnd: SMALLER }),
    // 2. The window moves while the shell opens, and again when it is ready.
    "button-drag-larger-while-opening": goesOn({ end: "fail", dragAtOpen: [SAME, LARGER, 1500], then: afterReady }),
    "button-drag-smaller-while-opening": goesOn({ end: "fail", dragAtOpen: [SAME, SMALLER, 1500] }),
    "button-drag-late-larger": goesOn({ end: "fail", dragAtOpen: [SAME, LARGER, 300], dragLead: 0 }),
    "automatic-drag-larger-at-exit": goesOn({ end: "quit", dragAtEnd: [SAME, LARGER, 2500], then: afterReady }),
    "automatic-drag-smaller-at-exit": goesOn({ end: "quit", dragAtEnd: [SAME, SMALLER, 2500] }),
    // 3. The pane is hidden when the agent ends; the window changes; the pane shows.
    "automatic-hidden-then-larger": goesOn({ end: "quit", hidden: true, afterEnd: LARGER }),
    "automatic-hidden-then-smaller": goesOn({ end: "quit", hidden: true, afterEnd: SMALLER }),
    "button-hidden-then-larger": goesOn({ end: "fail", hidden: true, afterEnd: LARGER }),
    // 4. After some commands: reload, move, hide and show, also at another height.
    "used-shell-reload": goesOn({ end: "quit", then: async (id, c, w) => {
      await reload(); await check(id, c, "reload", w); await size(LARGER); await reload(); await check(id, c, "reload-larger", w); await size(SMALLER); await reload(); await check(id, c, "reload-smaller", w); } }),
    "used-shell-move": goesOn({ end: "fail", afterEnd: LARGER, then: async (id, c, w) => {
      await splitRight(id); await check(id, c, "split", w);
      await pane(id).getByRole("button", { name: /^Swap / }).click({ timeout: 6000 }); await sleep(2500); await check(id, c, "swap", w);
      await pane(id).getByRole("button", { name: /^Rotate / }).click({ timeout: 6000 }); await sleep(2500); await check(id, c, "rotate", w); } }),
    "used-shell-hide-show": goesOn({ end: "quit", then: async (id, c, w) => {
      await newTab("New Terminal"); await sleep(2000); await toTab(0); await check(id, c, "shown", w);
      await toTab(1); await size(LARGER); await toTab(0); await check(id, c, "shown-larger", w);
      await toTab(1); await size(SMALLER); await toTab(0); await check(id, c, "shown-smaller", w); } }),
    // 5. A narrow split and a conversation longer than the screen.
    ...Object.fromEntries([["button", "fail"], ["automatic", "quit"]].flatMap(([k, end]) => [["same"], ["larger", LARGER], ["smaller", SMALLER]].map(([n, h]) => [`narrow-long-${k}-${n}`, goesOn({ end, narrow: true, long: 90, ...(h ? (end === "fail" ? { afterEnd: h } : { atEnd: h }) : {}) })]))),
    "long-button-same": goesOn({ end: "fail", long: 90 }),
    "long-button-larger": goesOn({ end: "fail", long: 90, afterEnd: LARGER }),
    "long-button-smaller": goesOn({ end: "fail", long: 90, afterEnd: SMALLER }),
    "long-automatic-larger": goesOn({ end: "quit", long: 90, atEnd: LARGER }),
    // The same without a line that wraps, and in one pane that never had another width.
    "plain-long-button-same": goesOn({ end: "fail", long: 90, plain: true }),
    "plain-long-button-larger": goesOn({ end: "fail", long: 90, plain: true, afterEnd: LARGER }),
    "plain-long-button-smaller": goesOn({ end: "fail", long: 90, plain: true, afterEnd: SMALLER }),
    "narrow-plain-long-button-larger": goesOn({ end: "fail", narrow: true, long: 90, plain: true, afterEnd: LARGER }),
    // 7. The agent ends at once or after 2 s and writes nothing.
    "silent-at-once": silent(0), "silent-at-once-2": silent(0), "silent-at-once-larger": silent(0, LARGER), "silent-after-2s": silent(2000), "silent-after-2s-smaller": silent(2000, SMALLER),
    // Control for used-shell-move: a shell that follows no agent, through the same moves.
    "control-plain-shell-move": async (c) => {
      const id = await newTab("New Terminal"); await until(() => shows(id), 5000); await size(LARGER);
      const w = ["alpha'", "Microsoft Windows"]; await command(id, "ON"); w.push("ONWindows_NT"); await splitRight(id); await check(id, c, "split", w);
      await pane(id).getByRole("button", { name: /^Swap / }).click({ timeout: 6000 }); await sleep(2500); await check(id, c, "swap", w);
      await pane(id).getByRole("button", { name: /^Rotate / }).click({ timeout: 6000 }); await sleep(2500); await check(id, c, "rotate", w); },
    // Known: a full screen of a shell loses lines when the window grows. Here for the comparison only.
    "known-full-shell-then-larger": goesOn({ end: "quit", then: async (id, c, w) => { for (let k = 1; k <= 25; k++) { await line(`echo out${k}.`); } await sleep(800); for (let k = 1; k <= 25; k++) w.push(`>echo out${k}.`); await size(LARGER); await check(id, c, "larger", w); } }),
    // 6. Close the window and show it again; then end the app and start it again.
    "reopen": goesOn({ end: "quit", atEnd: LARGER, then: async (id, c, w) => {
      win("close"); await sleep(2500); c.row.hiddenAfterClose = win("state");
      execFileSync(path.join(root, build, "halv.exe"), [], { cwd: root, timeout: 20000, stdio: "ignore", env: { ...process.env, HOME: home } }); await sleep(3000); c.row.afterSecondStart = win("state");
      await check(id, c, "window-back", w);
      await sleep(3000); await invoke("plugin:process|exit", { code: 0 }).catch(() => {}); await until(() => app.gone, 10000); if (!app.gone) { c.row.killed = true; app.kill(); } await sleep(3000);
      await launch(); await page.waitForSelector(".project-tree-root", { timeout: 30000 }); await sleep(6000); await dump(`${c.name}-restarted`);
      const ids = await page.evaluate(() => [...document.querySelectorAll(".terminal-pane")].filter((e) => e.offsetParent).map((e) => e.dataset.terminalSessionId)); c.row.panesAfterRestart = ids; c.row.sessionsAfterRestart = (await list()).map((s) => [s.id, s.status, s.continuedFrom]);
      c.row.tabsAfterRestart = await page.locator(".workspace-tab:visible").allInnerTexts();
      if (ids[0]) { const { all } = await buffer(ids[0], `${c.name}-restarted-top`); c.row.restartedBuffer = all.filter(Boolean); }
    } }),
  };
  // `reopen` is last: it starts the app again.
  for (const [name, f] of Object.entries(cases)) if (!only.length || only.some((o) => name.startsWith(o))) await run(name, f);
}
let code = 0;
try { await main(); } catch (e) { code = 1; say("FAILED", String(e.stack ?? e).slice(0, 900)); await dump("failed").catch(() => {}); }
try { fs.copyFileSync(path.join(bin, "agent.log"), path.join(out, "agent.log")); } catch {}
say("SUMMARY", os.release()); for (const r of results) say(r.problems.length ? "FAIL" : "PASS", r.name, r.problems.join(" | "));
app?.kill(); await sleep(500); process.exit(code || (results.some((r) => r.problems.length) ? 1 : 0));
